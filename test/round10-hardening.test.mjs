import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { executeRecipe, spawnRecipeCommand } from '../src/recipes.mjs';
import { pruneSpillDir, createSpillStreamWriter } from '../src/spill.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN = join(ROOT, 'src', 'run.mjs');

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'cmc-r10-'));
}

function cliResult(args) {
  const res = spawnSync(process.execPath, [RUN, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 10000,
  });
  return { code: res.status, stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

async function waitForExit(pid, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isAlive(pid);
}

test('round10 TOCTOU: mcp-batch rejects directories and symlinks as non-regular files', () => {
  const dir = tempDir();
  const dirRes = cliResult(['mcp-batch', 'engram', 'search', dir]);
  assert.equal(dirRes.code, 2);
  assert.match(dirRes.stderr, /regular file/);

  const target = join(dir, 'real.jsonl');
  writeFileSync(target, '{"query":"alpha"}\n');
  const link = join(dir, 'link.jsonl');
  try {
    symlinkSync(target, link);
  } catch {
    return; // Windows without symlink privileges
  }
  const symRes = cliResult(['mcp-batch', 'engram', 'search', link]);
  assert.equal(symRes.code, 2);
  assert.match(symRes.stderr, /regular file/);
});

test('round10 TOCTOU: mcp-batch rejects a FIFO without blocking on POSIX', { skip: process.platform === 'win32' }, async () => {
  const dir = tempDir();
  const fifoPath = join(dir, 'input.fifo');
  const mk = spawnSync('mkfifo', [fifoPath], { encoding: 'utf8' });
  assert.equal(mk.status, 0, `mkfifo failed: ${mk.stderr}`);
  const start = Date.now();
  await assert.rejects(
    () => executeRecipe({
      name: 'mcp-batch',
      operands: ['engram', 'search', fifoPath],
      spillDir: dir,
      runtime: { registry: { call: async () => ({ ok: true }) } },
    }),
    /regular file/,
  );
  assert.ok(Date.now() - start < 2000, 'FIFO open must fail promptly with O_NONBLOCK');
});

test('round10 backpressure: spawnRecipeCommand kills infinite emitter on truncation and marks outputTruncated', async () => {
  const dir = tempDir();
  const pidFile = join(dir, 'child.pid');
  const start = Date.now();
  const script = `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); while (true) { process.stdout.write('x'.repeat(4096)); }`;
  const out = await spawnRecipeCommand(process.execPath, ['-e', script], { maxOutputBytes: 1024 });
  const elapsed = Date.now() - start;

  assert.ok(elapsed < 5000, `expected prompt termination, took ${elapsed}ms`);
  assert.equal(out.truncated, true);
  assert.equal(out.outputTruncated, true);
  assert.notEqual(out.exitCode, 0);
  assert.ok(out.stdout.length < 4096, 'retained stdout must stay bounded');
  const childPid = Number(readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isInteger(childPid) && childPid > 0);
  assert.equal(await waitForExit(childPid, 500), true, `child process ${childPid} must not remain alive`);
});

test('round10 backpressure: executeRecipe propagates outputTruncated and non-zero exit for test and wrap', async () => {
  const dir = tempDir();
  const script = "while (true) { process.stdout.write('y'.repeat(4096)); }";
  for (const name of ['test', 'wrap']) {
    const start = Date.now();
    const outcome = await executeRecipe({
      name,
      command: [process.execPath, '-e', script],
      spillDir: dir,
      spawnFn: (cmd, args, opts) => spawnRecipeCommand(cmd, args, { ...opts, maxOutputBytes: 1024 }),
    });
    assert.ok(Date.now() - start < 5000, `${name} should finish promptly`);
    assert.equal(outcome.payload.outputTruncated, true, `${name} must report outputTruncated: true`);
    assert.notEqual(outcome.exitCode, 0, `${name} must exit non-zero when truncated`);
  }
});

test('round10 orphan cleanup: pruneSpillDir keeps live-writer temps, bounds the pid grace, and prunes dead ones', async () => {
  const dir = tempDir();
  const oldTime = new Date(Date.now() - 120_000);
  const freshTmp = join(dir, `.tmp.${process.pid}.ffeeddccbbaa`);
  writeFileSync(freshTmp, '{"fresh":true', 'utf8');
  const liveTmp = join(dir, `.tmp.${process.pid}.aabbccddeeff`);
  writeFileSync(liveTmp, '{"streaming":true', 'utf8');
  utimesSync(liveTmp, oldTime, oldTime);
  const beyondGrace = new Date(Date.now() - 2 * 60 * 60_000);
  const staleLiveTmp = join(dir, `.tmp.${process.pid}.112233445566`);
  writeFileSync(staleLiveTmp, '{"stale":true', 'utf8');
  utimesSync(staleLiveTmp, beyondGrace, beyondGrace);

  const deadPid = await new Promise((resolveExit) => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    child.on('exit', () => resolveExit(child.pid));
  });
  const deadTmp = join(dir, `.tmp.${deadPid}.0123456789ab`);
  writeFileSync(deadTmp, '{"orphan":true', 'utf8');
  utimesSync(deadTmp, oldTime, oldTime);

  pruneSpillDir(dir, { ttlMs: 1, minAgeMs: 0, now: Date.now() });

  assert.equal(existsSync(freshTmp), true, 'a temp file inside the orphan window must never be pruned');
  assert.equal(existsSync(liveTmp), true, 'a temp file owned by a live pid must survive the pid grace');
  assert.equal(existsSync(staleLiveTmp), false, 'past the hard grace bound even a live-pid temp must be pruned');
  assert.equal(existsSync(deadTmp), false, 'an orphaned temp file whose writer is gone must be pruned');
});

test('round10 orphan cleanup: a live streaming writer keeps its temp mtime fresh and is never pruned as an orphan', async () => {
  const dir = tempDir();
  const writer = createSpillStreamWriter(dir, { label: 'hb', heartbeatMs: 25 });
  writer.write('{"a":1');
  const temps = readdirSync(dir).filter((f) => f.startsWith('.tmp.'));
  assert.equal(temps.length, 1, 'the streaming writer must own one temp file');
  const tmpPath = join(dir, temps[0]);
  const oldTime = new Date(Date.now() - 120_000);
  utimesSync(tmpPath, oldTime, oldTime);
  const before = statSync(tmpPath).mtimeMs;
  let refreshed = false;
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
    if (statSync(tmpPath).mtimeMs > before) { refreshed = true; break; }
  }
  assert.equal(refreshed, true, 'the heartbeat must refresh the temp mtime while the writer is alive');
  pruneSpillDir(dir, { ttlMs: 1, minAgeMs: 0, now: Date.now() });
  assert.equal(existsSync(tmpPath), true, 'a live writer must survive the orphan sweep');
  writer.abort();
  assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith('.tmp.')), []);
});

test('round10 backpressure: truncation still SIGKILLs a descendant that ignores SIGTERM after the parent exits', { skip: process.platform === 'win32' }, async () => {
  const dir = tempDir();
  const pidFile = join(dir, 'descendant.pid');
  const descendant = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
  const parent = `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: 'ignore' });
    const wait = () => {
      if (fs.existsSync(${JSON.stringify(pidFile)})) { while (true) process.stdout.write('z'.repeat(4096)); }
      setTimeout(wait, 10);
    };
    wait();
  `;
  const out = await spawnRecipeCommand(process.execPath, ['-e', parent], { maxOutputBytes: 1024 });
  assert.equal(out.outputTruncated, true);

  const deadline = Date.now() + 3000;
  while (!existsSync(pidFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  const descendantPid = Number(readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isInteger(descendantPid) && descendantPid > 0, 'descendant must have started');
  assert.equal(await waitForExit(descendantPid, 5000), true, `descendant ${descendantPid} must not survive the parent's exit`);
});

test('round10 backpressure: a clean exit never arms the force-kill timer', async () => {
  const start = Date.now();
  const out = await spawnRecipeCommand(process.execPath, ['-e', 'process.exit(0)'], { maxOutputBytes: 1024 });
  const elapsed = Date.now() - start;
  assert.equal(out.exitCode, 0);
  assert.equal(out.outputTruncated, false);
  assert.ok(elapsed < 1500, `a clean exit must not wait for ABORT_KILL_GRACE_MS, took ${elapsed}ms`);
});

test('round10 backpressure: truncation does not hold the process to the grace deadline and the exit hook still kills the group', { skip: process.platform === 'win32' }, async () => {
  const dir = tempDir();
  const pidFile = join(dir, 'descendant.pid');
  const descendant = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
  const parent = `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: 'ignore' });
    const wait = () => {
      if (fs.existsSync(${JSON.stringify(pidFile)})) { while (true) process.stdout.write('z'.repeat(4096)); }
      setTimeout(wait, 10);
    };
    wait();
  `;
  const runner = join(dir, 'runner.mjs');
  writeFileSync(runner, `import { spawnRecipeCommand } from ${JSON.stringify(pathToFileURL(join(ROOT, 'src', 'recipes.mjs')).href)};\nconst out = await spawnRecipeCommand(process.execPath, ['-e', ${JSON.stringify(parent)}], { maxOutputBytes: 1024 });\nconsole.log(JSON.stringify({ exitCode: out.exitCode, outputTruncated: out.outputTruncated }));\n`, 'utf8');

  const start = Date.now();
  const res = spawnSync(process.execPath, [runner], { encoding: 'utf8', timeout: 20000 });
  const elapsed = Date.now() - start;
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(String(res.stdout).trim().split('\n').pop());
  assert.equal(parsed.outputTruncated, true);
  assert.ok(elapsed < 1800, `truncation must not hold the process to ABORT_KILL_GRACE_MS, took ${elapsed}ms`);
  const descendantPid = Number(readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isInteger(descendantPid) && descendantPid > 0, 'descendant must have started');
  assert.equal(await waitForExit(descendantPid, 3000), true, `the exit hook must SIGKILL descendant ${descendantPid}`);
});

test('round10 streaming: mcp-batch flushes redacted chunk results to disk before batch finishes', async () => {
  const dir = tempDir();
  const argsFile = join(dir, 'batch.jsonl');
  const secret = 'ghp_FAKEround10Secret0123456789';
  const lines = Array.from({ length: 8 }, (_, i) => JSON.stringify({ i }));
  writeFileSync(argsFile, lines.join('\n'));

  let sawTempWithChunk1 = false;
  let tempSecretLeaked = false;

  const outcome = await executeRecipe({
    name: 'mcp-batch',
    operands: ['engram', 'search', argsFile],
    spillDir: dir,
    runtime: {
      registry: {
        call: async (_tool, input) => {
          if (input.i === 4) {
            const temps = readdirSync(dir).filter((f) => f.startsWith('.tmp.'));
            if (temps.length > 0) {
              const content = readFileSync(join(dir, temps[0]), 'utf8');
              if (content.includes('"line":1') && content.includes('"line":4')) {
                sawTempWithChunk1 = true;
              }
              if (content.includes(secret)) {
                tempSecretLeaked = true;
              }
            }
          }
          return { item: input.i, token: `${secret}-${input.i}` };
        },
      },
    },
  });

  assert.equal(outcome.exitCode, 0);
  assert.equal(sawTempWithChunk1, true, 'chunk 1 must already be flushed to a .tmp.* file when chunk 2 starts');
  assert.equal(tempSecretLeaked, false, 'secrets must be redacted before streaming to disk');
  assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith('.tmp.')), [], 'no orphan .tmp.* files remain');
  assert.ok(outcome.payload.spill.path && existsSync(outcome.payload.spill.path));
  const spilledRaw = readFileSync(outcome.payload.spill.path, 'utf8');
  assert.doesNotMatch(spilledRaw, /ghp_FAKEround10Secret0123456789/);
  const spilled = JSON.parse(spilledRaw);
  assert.equal(spilled.length, 8);
});

test('round10 streaming: mcp-batch enforces maxResultChars and maxSpillChars with valid JSON', async () => {
  const dir = tempDir();
  const argsFile = join(dir, 'big.jsonl');
  const secret = 'ghp_FAKEround10BoundarySecret1234';
  writeFileSync(argsFile, Array.from({ length: 6 }, (_, i) => JSON.stringify({ i })).join('\n'));

  const outcome = await executeRecipe({
    name: 'mcp-batch',
    operands: ['engram', 'search', argsFile],
    spillDir: dir,
    maxResultChars: 120,
    maxSpillChars: 350,
    runtime: {
      registry: {
        call: async (_tool, input) => ({
          data: `${'a'.repeat(70)} ${secret} ${'b'.repeat(200)}-${input.i}`,
        }),
      },
    },
  });

  assert.equal(outcome.exitCode, 0);
  const spilledRaw = readFileSync(outcome.payload.spill.path, 'utf8');
  assert.doesNotMatch(spilledRaw, /ghp_FAKEround10BoundarySecret1234/);
  const spilled = JSON.parse(spilledRaw);
  const truncatedEntry = spilled.find((entry) => entry.line === 1);
  assert.equal(truncatedEntry.truncated, true);
  assert.equal(truncatedEntry.ok, true);
  assert.equal(typeof truncatedEntry.preview, 'string');
  assert.match(truncatedEntry.preview, /\[redacted\]/);
  const footer = spilled[spilled.length - 1];
  assert.equal(footer.truncated, true);
  assert.ok(footer.omittedEntries > 0, 'expected omittedEntries when exceeding maxSpillChars');
});

test('round10 streaming: mcp-batch handles cancellation, degraded spillDir, and --no-spill', async () => {
  const dir = tempDir();
  const argsFile = join(dir, 'cancel.jsonl');
  writeFileSync(argsFile, Array.from({ length: 8 }, (_, i) => JSON.stringify({ i })).join('\n'));

  const cancelOutcome = await executeRecipe({
    name: 'mcp-batch',
    operands: ['engram', 'search', argsFile],
    spillDir: dir,
    timeoutMs: 80,
    runtime: {
      registry: {
        call: async (_tool, input) => {
          await new Promise((r) => setTimeout(r, 120));
          return { i: input.i };
        },
      },
    },
  });
  assert.equal(cancelOutcome.exitCode, 1);
  assert.equal(cancelOutcome.payload.cancelled, true);
  const cancelSpill = JSON.parse(readFileSync(cancelOutcome.payload.spill.path, 'utf8'));
  const note = cancelSpill[cancelSpill.length - 1];
  assert.equal(note.cancelled, true);
  assert.equal(note.total, 8);
  assert.equal(note.reason, 'timeout');

  // Degraded spillDir (regular file instead of directory)
  const fileAsDir = join(dir, 'not-a-dir');
  writeFileSync(fileAsDir, 'x');
  const degOutcome = await executeRecipe({
    name: 'mcp-batch',
    operands: ['engram', 'search', argsFile],
    spillDir: fileAsDir,
    runtime: { registry: { call: async (_t, inp) => ({ i: inp.i }) } },
  });
  assert.equal(degOutcome.exitCode, 0);
  assert.equal(degOutcome.payload.spillDegraded, true);
  assert.equal(degOutcome.payload.spill.path, null);

  // --no-spill
  const noSpillDir = tempDir();
  const noSpillOutcome = await executeRecipe({
    name: 'mcp-batch',
    operands: ['engram', 'search', argsFile],
    spillDir: noSpillDir,
    noSpill: true,
    runtime: { registry: { call: async (_t, inp) => ({ i: inp.i }) } },
  });
  assert.equal(noSpillOutcome.exitCode, 0);
  assert.deepEqual(noSpillOutcome.payload.spill, { path: null, skipped: true });
  assert.deepEqual(readdirSync(noSpillDir), []);
  assert.equal(noSpillOutcome.payload.counts.ok, 8);
});

test('round10 streaming: mcp-batch truncates cleanly when UTF-8 bytes hit CODEMODE_SPILL_SAVE_MAX_BYTES before maxSpillChars', async () => {
  const dir = tempDir();
  const argsFile = join(dir, 'multibyte.jsonl');
  writeFileSync(argsFile, Array.from({ length: 6 }, (_, i) => JSON.stringify({ i })).join('\n'));
  const prevMax = process.env.CODEMODE_SPILL_SAVE_MAX_BYTES;
  process.env.CODEMODE_SPILL_SAVE_MAX_BYTES = '600';
  try {
    const outcome = await executeRecipe({
      name: 'mcp-batch',
      operands: ['engram', 'search', argsFile],
      spillDir: dir,
      maxResultChars: 500,
      maxSpillChars: 10000,
      runtime: {
        registry: {
          call: async (_t, inp) => ({ text: `${'€'.repeat(50)}-${inp.i}` }),
        },
      },
    });
    assert.equal(outcome.exitCode, 0);
    assert.equal(outcome.payload.spillDegraded, undefined, 'must truncate cleanly instead of degrading the spill');
    assert.ok(outcome.payload.spill.path && existsSync(outcome.payload.spill.path));
    const parsed = JSON.parse(readFileSync(outcome.payload.spill.path, 'utf8'));
    const footer = parsed[parsed.length - 1];
    assert.equal(footer.truncated, true);
    assert.ok(footer.omittedEntries > 0, 'expected omittedEntries when UTF-8 byte cap is reached');
  } finally {
    if (prevMax === undefined) delete process.env.CODEMODE_SPILL_SAVE_MAX_BYTES;
    else process.env.CODEMODE_SPILL_SAVE_MAX_BYTES = prevMax;
  }
});
