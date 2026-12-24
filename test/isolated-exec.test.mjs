// Round 1 (v2.10.0): non-sandbox programs run in a killable worker thread.
// S1/S8: a synchronous infinite loop is stopped by the host timeout.
// S2/S9/S10: an uncaught throw inside a timer becomes a normal error envelope with a JSON body.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { EXIT_CODES } from '../src/run.mjs';
import { executeProgram } from '../src/executor.mjs';
import { runProgram } from '../src/lib.mjs';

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
  // V8 and JavaScriptCore (Bun) word the missing-receiver TypeError differently.
  assert.match(json.error.message, /is not a function|Cannot read properties of undefined|is not an object/);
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

// T2: file mode and the library API (runProgram) join the worker path.
test('T2: file mode and library runProgram execute in a worker thread', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-file-worker-'));
  const file = join(dir, 'program.mjs');
  writeFileSync(file, 'export default async function run({ args }) {\n  const { isMainThread } = await import("node:worker_threads");\n  return { isMainThread, n: args.n ?? null, fromFile: true };\n}\n');
  try {
    const env = { CODEMODE_QUIET: '1', CODEMODE_OUT_DIR: join(dir, 'out') };
    const cli = await runCli([file], env);
    assert.equal(cli.code, EXIT_CODES.OK, cli.stderr + cli.stdout);
    const cliJson = JSON.parse(cli.stdout);
    assert.equal(cliJson.ok, true);
    assert.deepEqual(cliJson.result, { isMainThread: false, n: null, fromFile: true });

    const { envelope: libCode } = await runProgram({ code: 'const { isMainThread } = await import("node:worker_threads"); return isMainThread;' });
    assert.equal(libCode.ok, true, JSON.stringify(libCode.error));
    assert.equal(libCode.result, false, 'library runProgram({ code }) must run in the worker');

    const { envelope: libFile } = await runProgram({ file, args: { n: 5 } });
    assert.equal(libFile.ok, true, JSON.stringify(libFile.error));
    assert.deepEqual(libFile.result, { isMainThread: false, n: 5, fromFile: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// S11: quotas and audit log keep behaving as in 2.9.1 on the worker path.
const IN_WORKER = 'const { isMainThread } = await import("node:worker_threads");';

test('S11: --max-tool-calls is enforced on the worker path', withOutDir(async (env) => {
  const res = await runCli([
    '--max-tool-calls', '1',
    '-e', `
      ${IN_WORKER}
      const first = await execTool('node.ok', process.execPath, ['-e', 'process.stdout.write("ok")']);
      let rejectedCode = null;
      try { await execTool('node.blocked', process.execPath, ['-e', 'process.stdout.write("no")']); } catch (e) { rejectedCode = e.code; }
      return { inWorker: !isMainThread, first, rejectedCode };
    `,
  ], { ...env, CODEMODE_QUIET: '1' });
  assert.equal(res.code, EXIT_CODES.OK, res.stderr + res.stdout);
  const json = JSON.parse(res.stdout);
  assert.equal(json.ok, true);
  assert.deepEqual(json.result, { inWorker: true, first: 'ok', rejectedCode: 'QUOTA_TOOL_CALLS' });
  assert.equal(json.quota.used.toolCalls, 1);
  assert.equal(json.quota.rejected.toolCalls, 1);
}));

test('S11: --max-inflight is enforced on the worker path', withOutDir(async (env) => {
  const res = await runCli([
    '--max-inflight', '1',
    '-e', `
      ${IN_WORKER}
      const slow = () => execJson('node.slow', process.execPath, ['-e', 'setTimeout(() => process.stdout.write(JSON.stringify({ ok: 1 })), 120)']);
      const [a, b] = await Promise.allSettled([slow(), slow()]);
      return {
        inWorker: !isMainThread,
        fulfilled: [a, b].filter((r) => r.status === 'fulfilled').length,
        rejectedCodes: [a, b].filter((r) => r.status === 'rejected').map((r) => r.reason?.code),
      };
    `,
  ], { ...env, CODEMODE_QUIET: '1' });
  assert.equal(res.code, EXIT_CODES.OK, res.stderr + res.stdout);
  const json = JSON.parse(res.stdout);
  assert.equal(json.ok, true, JSON.stringify(json.error));
  assert.deepEqual(json.result, { inWorker: true, fulfilled: 1, rejectedCodes: ['QUOTA_INFLIGHT'] });
  assert.equal(json.quota.used.toolCalls, 1);
  assert.equal(json.quota.rejected.inflight, 1);
}));

test('S11: --subcall-timeout-ms is enforced on the worker path', withOutDir(async (env) => {
  const mock = resolve('test/fixtures/mock-mcp-server.mjs');
  const res = await runCli([
    '--subcall-timeout-ms=120',
    '--mcp', `mock=${process.execPath} "${mock}"`,
    '-e', `
      ${IN_WORKER}
      try {
        await tools.mcp.mock.slow_op({ ms: 5000 });
        return { inWorker: !isMainThread, outcome: 'resolved' };
      } catch (e) {
        return { inWorker: !isMainThread, code: e.code, message: e.message };
      }
    `,
  ], { ...env, CODEMODE_QUIET: '1' });
  assert.equal(res.code, EXIT_CODES.OK, res.stderr + res.stdout);
  const json = JSON.parse(res.stdout);
  assert.equal(json.ok, true, JSON.stringify(json.error));
  assert.equal(json.result.inWorker, true);
  assert.equal(json.result.code, 'SUBCALL_TIMEOUT');
  assert.match(json.result.message, /exceeded subcallTimeoutMs \(120ms\)/);
}));

test('S11: --audit-log receipts are written for worker-path calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-worker-audit-'));
  const log = join(dir, 'audit.ndjson');
  const mock = resolve('test/fixtures/mock-mcp-server.mjs');
  try {
    const res = await runCli([
      '--audit-log', log, '--audit-actor', 'worker-aud',
      '--mcp', `mock=${process.execPath} "${mock}"`,
      '-e', `${IN_WORKER} const r = await tools.mcp.mock.echo_item({ id: 3 }); return { inWorker: !isMainThread, echoed: r.echoed };`,
    ], { CODEMODE_QUIET: '1', CODEMODE_OUT_DIR: join(dir, 'out') });
    assert.equal(res.code, EXIT_CODES.OK, res.stderr + res.stdout);
    const json = JSON.parse(res.stdout);
    assert.equal(json.ok, true, JSON.stringify(json.error));
    assert.deepEqual(json.result, { inWorker: true, echoed: 3 });
    const receipts = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].actor, 'worker-aud');
    assert.match(receipts[0].toolName, /echo_item/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S5: applyErrorExtras never copies prototype-chain keys from an error payload', async () => {
  const { applyErrorExtras } = await import('../src/inline-worker-errors.mjs');
  const payload = { extra: JSON.parse('{"__proto__":{"polluted":true},"constructor":{"x":1},"prototype":{"y":1},"safe":7}') };
  const err = applyErrorExtras(new Error('x'), payload, (p) => p);
  assert.equal(Object.getPrototypeOf(err), Error.prototype);
  assert.equal(err.polluted, undefined);
  assert.equal(err.safe, 7);
});

test('S6: two concurrent worker runs stay isolated when one loops and times out (runs >= 2)', withOutDir(async (env) => {
  const started = Date.now();
  const [slow, fast] = await Promise.all([
    runCli(['--timeout-ms', '800', '-e', 'while (true) {}'], env),
    runCli(['-e', 'return { ok: true }'], env),
  ]);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 10_000, `took ${elapsed}ms`);
  assert.equal(slow.code, EXIT_CODES.TIMEOUT, slow.stderr);
  assert.equal(JSON.parse(slow.stdout).error.kind, 'timeout');
  assert.equal(fast.code, EXIT_CODES.OK, fast.stderr + fast.stdout);
  assert.deepEqual(JSON.parse(fast.stdout).result, { ok: true });
}));
