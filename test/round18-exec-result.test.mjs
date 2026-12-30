import test from 'node:test';
import assert from 'node:assert/strict';
import { execResult, execTool, ToolCallError } from '../src/core.mjs';
import { createCallTrace } from '../src/call-trace.mjs';
import { executeProgram } from '../src/executor.mjs';
import { runProgram } from '../src/lib.mjs';

const EXPECTED_KEYS = ['ok', 'exitCode', 'signal', 'stdout', 'stderr', 'durationMs', 'truncated'];

function hasQuickJS() {
  return import('quickjs-emscripten-core').then(() => true, () => false);
}

test('execResult returns monomorphic shape on exit 0', async () => {
  const res = await execResult('node.ok', process.execPath, ['-e', 'process.stdout.write("hello world")']);
  assert.deepEqual(Object.keys(res), EXPECTED_KEYS);
  assert.equal(res.ok, true);
  assert.equal(res.exitCode, 0);
  assert.equal(res.signal, null);
  assert.equal(res.stdout, 'hello world');
  assert.equal(res.stderr, '');
  assert.equal(typeof res.durationMs, 'number');
  assert.ok(res.durationMs >= 0);
  assert.equal(res.truncated, false);
});

test('execResult returns ok: false without throwing on non-zero exit with stdout and stderr', async () => {
  const res = await execResult(
    'node.fail',
    process.execPath,
    ['-e', 'process.stdout.write("out-line"); process.stderr.write("err-line"); process.exit(2);'],
  );
  assert.deepEqual(Object.keys(res), EXPECTED_KEYS);
  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 2);
  assert.equal(res.signal, null);
  assert.equal(res.stdout, 'out-line');
  assert.equal(res.stderr, 'err-line');
  assert.equal(typeof res.durationMs, 'number');
  assert.equal(res.truncated, false);
});

test('execResult truncates combined stdout/stderr at opts.maxBytes without splitting UTF-8 sequences', async () => {
  const res = await execResult(
    'node.big',
    process.execPath,
    ['-e', 'process.stdout.write("A".repeat(400)); process.stderr.write("B".repeat(400));'],
    { maxBytes: 120 },
  );
  assert.deepEqual(Object.keys(res), EXPECTED_KEYS);
  assert.equal(res.ok, true);
  assert.equal(res.exitCode, 0);
  assert.equal(res.truncated, true);
  assert.ok(Buffer.byteLength(res.stdout, 'utf8') + Buffer.byteLength(res.stderr, 'utf8') <= 120);

  // 4-byte emoji repeated; maxBytes=10 falls inside the 3rd emoji and must not emit U+FFFD.
  const utf8 = await execResult(
    'node.utf8',
    process.execPath,
    ['-e', 'process.stdout.write("\\u{1F680}".repeat(10));'],
    { maxBytes: 10 },
  );
  assert.equal(utf8.truncated, true);
  assert.equal(utf8.stdout.includes('\uFFFD'), false);
  assert.equal(utf8.stdout, '\u{1F680}\u{1F680}');
});

test('execResult rejects invalid opts.maxBytes', async () => {
  for (const bad of [0, -5, 1.5, NaN, Infinity, '100']) {
    await assert.rejects(
      () => execResult('node.bad', process.execPath, ['-e', ''], { maxBytes: bad }),
      (err) => err instanceof TypeError && /maxBytes/.test(err.message),
    );
  }
});

test('execResult throws ToolCallError on timeout', async () => {
  await assert.rejects(
    () => execResult('node.timeout', process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeout: 100 }),
    (err) => err instanceof ToolCallError && err.cause?.code === 'ETIMEDOUT',
  );
});

test('execResult throws ToolCallError on AbortSignal cancellation', async () => {
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(new Error('caller cancelled')), 80);
  await assert.rejects(
    () => execResult('node.abort', process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { signal: ctrl.signal }),
    (err) => err instanceof ToolCallError && err.cause?.code === 'ABORT_ERR',
  );
});

test('execResult throws ToolCallError on spawn ENOENT', async () => {
  await assert.rejects(
    () => execResult('missing.bin', 'definitely-nonexistent-binary-e2-b3-xyz', []),
    (err) => err instanceof ToolCallError && err.cause?.code === 'ENOENT',
  );
});

test('execTool has no regression on exit 0 and non-zero exit', async () => {
  const out = await execTool('node.ok', process.execPath, ['-e', 'process.stdout.write("hi")']);
  assert.equal(out, 'hi');

  await assert.rejects(
    () => execTool('node.fail', process.execPath, ['-e', 'process.stdout.write("o"); process.stderr.write("e"); process.exit(3);']),
    (err) => err instanceof ToolCallError
      && err.exitCode === 3
      && err.stdout === 'o'
      && err.stderr === 'e',
  );
});

test('execResult works in inline worker mode via runProgram and redacts secrets', async () => {
  const secret = 'ghp_' + 'a1B2c3D4'.repeat(5);
  const { envelope } = await runProgram({
    code: `
      const r = await execResult('node.worker', args.node, ['-e', 'process.stdout.write(process.argv[1]); process.stderr.write("warn"); process.exit(4);', args.secret]);
      return r;
    `,
    args: { node: process.execPath, secret },
    config: { verbose: true },
  });
  assert.equal(envelope.ok, true, JSON.stringify(envelope.error));
  assert.deepEqual(Object.keys(envelope.result), EXPECTED_KEYS);
  assert.equal(envelope.result.ok, false);
  assert.equal(envelope.result.exitCode, 4);
  assert.equal(envelope.result.stderr, 'warn');
  assert.ok(!envelope.result.stdout.includes(secret));
  assert.equal(envelope.result.stdout, '[redacted]');
  assert.ok(envelope.stats.redaction?.count >= 1);
  assert.ok(Array.isArray(envelope.stats.calls));
  assert.ok(envelope.stats.calls.some((c) => c.alias === 'node' && c.tool === 'worker'));
});

test('execResult respects --policy readonly, --allow-exec, --deny-exec, and quotas', async () => {
  const ro = await runProgram({
    code: `return await execResult('node.ro', args.node, ['-e', 'console.log(1)']);`,
    args: { node: process.execPath },
    config: { policy: 'readonly', verbose: true },
  });
  assert.equal(ro.envelope.ok, false);
  assert.equal(ro.envelope.error.code, 'READONLY_POLICY_BLOCKED');

  const denied = await runProgram({
    code: `return await execResult('node.deny', args.node, ['-e', 'console.log(1)']);`,
    args: { node: process.execPath },
    config: { allowExec: [process.execPath], denyExec: [process.execPath], verbose: true },
  });
  assert.equal(denied.envelope.ok, false);
  assert.equal(denied.envelope.error.code, 'EXEC_POLICY_DENIED');

  const allowed = await runProgram({
    code: `return await execResult('node.allow', args.node, ['-e', 'process.stdout.write("allowed")']);`,
    args: { node: process.execPath },
    config: { allowExec: [process.execPath], verbose: true },
  });
  assert.equal(allowed.envelope.ok, true, JSON.stringify(allowed.envelope.error));
  assert.equal(allowed.envelope.result.stdout, 'allowed');

  const quota = await runProgram({
    code: `
      await execResult('node.q1', args.node, ['-e', '']);
      return await execResult('node.q2', args.node, ['-e', '']);
    `,
    args: { node: process.execPath },
    config: { maxToolCalls: 1, verbose: true },
  });
  assert.equal(quota.envelope.ok, false);
  assert.equal(quota.envelope.error.code, 'QUOTA_TOOL_CALLS');
});

test('execResult records stats.calls in-process when callTrace is passed to executeProgram', async () => {
  const callTrace = createCallTrace();
  const outcome = await executeProgram({
    mode: 'code',
    source: `return await execResult('node.trace', args.node, ['-e', 'process.stdout.write("traced")']);`,
    args: { node: process.execPath },
    inlineWorker: false,
    callTrace,
    getCallTrace: () => callTrace.snapshot(),
    version: '0.0.0',
  });
  assert.equal(outcome.ok, true, JSON.stringify(outcome.envelope.error));
  assert.equal(outcome.envelope.result.stdout, 'traced');
  assert.ok(outcome.envelope.stats.calls?.some((c) => c.alias === 'node' && c.tool === 'trace'));
});

test('execResult in QuickJS sandbox is blocked by default and works with allowExec', async (t) => {
  if (!(await hasQuickJS())) {
    t.skip('quickjs-emscripten-core not installed');
    return;
  }
  const blocked = await runProgram({
    code: `return await execResult('node.qjs', args.node, ['-e', 'console.log(1)']);`,
    args: { node: process.execPath },
    config: { sandbox: 'quickjs', verbose: true },
  });
  assert.equal(blocked.envelope.ok, false);
  assert.equal(blocked.envelope.error.code, 'SANDBOX_ESCAPE_BLOCKED');

  const allowed = await runProgram({
    code: `return await execResult('node.qjs', args.node, ['-e', 'process.stdout.write("qjs-ok"); process.stderr.write("qjs-err"); process.exit(5);'], { maxBytes: 64 });`,
    args: { node: process.execPath },
    config: { sandbox: 'quickjs', allowExec: [process.execPath], verbose: true },
  });
  assert.equal(allowed.envelope.ok, true, JSON.stringify(allowed.envelope.error));
  assert.deepEqual(Object.keys(allowed.envelope.result), EXPECTED_KEYS);
  assert.equal(allowed.envelope.result.ok, false);
  assert.equal(allowed.envelope.result.exitCode, 5);
  assert.equal(allowed.envelope.result.stdout, 'qjs-ok');
  assert.equal(allowed.envelope.result.stderr, 'qjs-err');
});
