// Round 1 (v2.10.0): non-sandbox programs run in a killable worker thread.
// S1/S8: a synchronous infinite loop is stopped by the host timeout.
// S2/S9/S10: an uncaught throw inside a timer becomes a normal error envelope with a JSON body.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { EXIT_CODES } from '../src/run.mjs';
import { executeProgram } from '../src/executor.mjs';

const RUNNER = resolve('src/run.mjs');
const HARD_KILL_MS = 15_000;

function runCli(args, env = {}) {
  return new Promise((resolveRun) => {
    const started = Date.now();
    const child = spawn(process.execPath, [RUNNER, ...args], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let killed = false;
    const guard = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, HARD_KILL_MS);
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.stdin.end();
    child.on('close', (code) => {
      clearTimeout(guard);
      resolveRun({ code, stdout, stderr, killed, elapsedMs: Date.now() - started });
    });
  });
}

function withOutDir(fn) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-isolated-'));
    try {
      await fn({ CODEMODE_OUT_DIR: join(dir, 'out') });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('CLI: while(true){} with --timeout-ms 1000 returns a TIMEOUT JSON envelope', withOutDir(async (env) => {
  const res = await runCli(['--timeout-ms', '1000', '-e', 'while (true) {}'], env);
  assert.equal(res.killed, false, 'the runner must stop the loop itself');
  assert.equal(res.code, EXIT_CODES.TIMEOUT, res.stderr);
  assert.ok(res.elapsedMs < 8000, `took ${res.elapsedMs}ms`);
  const json = JSON.parse(res.stdout);
  assert.equal(json.ok, false);
  assert.equal(json.error.kind, 'timeout');
  assert.equal(json.error.name, 'ExecutionTimeoutError');
}));

test('CLI: throw inside setTimeout returns an error envelope with the thrown message', withOutDir(async (env) => {
  const res = await runCli(['-e', 'setTimeout(() => { throw new Error("x") }, 0)'], env);
  assert.equal(res.killed, false);
  assert.notEqual(res.code, 0);
  assert.equal(res.code, EXIT_CODES.PROGRAM_ERROR, res.stderr);
  const json = JSON.parse(res.stdout);
  assert.equal(json.ok, false);
  assert.equal(json.error.message, 'x');
  assert.equal(json.error.name, 'Error');
}));

test('CLI: an unhandled rejection returns an error envelope', withOutDir(async (env) => {
  const res = await runCli([
    '-e',
    'Promise.reject(new RangeError("y")); await new Promise((r) => setTimeout(r, 50)); return "late";',
  ], env);
  assert.equal(res.killed, false);
  assert.equal(res.code, EXIT_CODES.PROGRAM_ERROR, res.stderr);
  const json = JSON.parse(res.stdout);
  assert.equal(json.ok, false);
  assert.equal(json.error.message, 'y');
  assert.equal(json.error.name, 'RangeError');
}));

test('CLI: worker path keeps console capture, state, spill, execTool and process.exit blocking', withOutDir(async (env) => {
  const res = await runCli([
    '-e',
    [
      'console.log("hello", { a: 1 });',
      'process.stdout.write("raw");',
      'state.set("k", { v: 2 });',
      'const saved = spill.save("artifact body", "isolated");',
      'const out = await execTool("execTool", process.execPath, ["-e", "process.stdout.write(\\"child\\")"]);',
      'return { state: state.get("k"), keys: state.keys(), savedIsString: typeof saved === "object" || typeof saved === "string", out: String(out).trim(), argsSeen: args };',
    ].join('\n'),
    '{"n":1}',
  ], env);
  assert.equal(res.code, EXIT_CODES.OK, res.stderr + res.stdout);
  const json = JSON.parse(res.stdout);
  assert.equal(json.ok, true);
  assert.deepEqual(json.result.state, { v: 2 });
  assert.deepEqual(json.result.keys, ['k']);
  assert.equal(json.result.out, 'child');
  assert.deepEqual(json.result.argsSeen, { n: 1 });
  assert.deepEqual(json.logs, ['hello {"a":1}', 'raw']);

  const exitRes = await runCli(['-e', 'process.exit(3);'], env);
  assert.equal(exitRes.code, EXIT_CODES.EXIT_BLOCKED, exitRes.stderr);
  const exitJson = JSON.parse(exitRes.stdout);
  assert.equal(exitJson.error.kind, 'process-exit');
  assert.equal(exitJson.error.exitCode, 3);
}));

test('CLI: missing tool keeps the not-a-function message', withOutDir(async (env) => {
  const res = await runCli(['-e', 'return await tools.nope.missing({});'], env);
  assert.equal(res.code, EXIT_CODES.PROGRAM_ERROR, res.stderr);
  const json = JSON.parse(res.stdout);
  assert.equal(json.ok, false);
  assert.match(json.error.message, /is not a function|Cannot read properties of undefined/);
}));

// The worker collects spill methods along the helper's prototype chain: a library caller may
// pass a helper built with Object.create, and --no-spill wraps it that way on the host.
test('worker: spill methods inherited from the prototype reach the program and keep --no-spill', async () => {
  const proto = {
    probe(tag) { return `proto:${tag}`; },
    save() { return 'host proto save'; },
  };
  const helper = Object.create(proto);
  const base = {
    mode: 'code',
    registry: {},
    spill: helper,
    noSpill: true,
    isolateProcess: true,
    outDir: mkdtempSync(join(tmpdir(), 'maxicodemode-spill-proto-')),
  };
  try {
    const ok = await executeProgram({ ...base, source: 'return { probe: spill.probe("a"), saveType: typeof spill.save };' });
    assert.equal(ok.ok, true, ok.envelope?.error?.message);
    assert.deepEqual(ok.envelope.result, { probe: 'proto:a', saveType: 'function' });

    const blocked = await executeProgram({ ...base, source: 'spill.save("x"); return 1;' });
    assert.equal(blocked.ok, false);
    assert.match(blocked.envelope.error.message, /spill\.save is disabled by --no-spill/);
  } finally {
    rmSync(base.outDir, { recursive: true, force: true });
  }
});
