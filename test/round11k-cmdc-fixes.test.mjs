import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import * as core from '../src/core.mjs';
import { execTool } from '../src/core.mjs';
import { createMcpBridge } from '../src/mcp-client.mjs';

const execFileAsync = promisify(execFile);
const RUNNER = resolve('src/run.mjs');
const MOCK_SERVER = resolve('test/fixtures/mock-mcp-server.mjs');


async function runCli(args) {
  try {
    const out = await execFileAsync(process.execPath, [RUNNER, ...args]);
    return { code: 0, stdout: out.stdout, stderr: out.stderr };
  } catch (err) {
    return { code: err.code, stdout: err.stdout, stderr: err.stderr };
  }
}

test('formatExecErrorDetail keeps the stdout cause when stderr also has output', () => {
  const err = Object.assign(new Error('command failed'), {
    stdout: 'LINE1 stdout cause\n',
    stderr: 'LINE2 stderr detail\n',
    code: 3,
  });
  const detail = core.formatExecErrorDetail(err, 'node', 'linux');
  assert.match(detail, /LINE1 stdout cause/);
  assert.match(detail, /LINE2 stderr detail/);
  assert.match(detail, /\(code:3\)/);
  assert.ok(
    detail.indexOf('LINE1 stdout cause') < detail.indexOf('LINE2 stderr detail'),
    `expected stdout cause first: ${detail}`,
  );
});

test('formatExecErrorDetail composes the stdout cause with the first and last stderr lines', () => {
  const err = Object.assign(new Error('command failed'), {
    stdout: 'CAUSE first\nnoise middle\nmore noise\n',
    stderr: 'detail one\nFINAL detail\n',
    code: 2,
  });
  const detail = core.formatExecErrorDetail(err, 'node', 'linux');
  assert.match(detail, /^CAUSE first — detail one — FINAL detail \(code:2\)$/);
  assert.doesNotMatch(detail, /noise middle/);
  assert.doesNotMatch(detail, /more noise/);
});

test('formatExecErrorDetail keeps single-stream behavior unchanged', () => {
  const stderrOnly = Object.assign(new Error('command failed'), {
    stderr: 'first stderr\nlast stderr\n',
    code: 1,
  });
  assert.equal(
    core.formatExecErrorDetail(stderrOnly, 'node', 'linux'),
    'first stderr — last stderr (code:1)',
  );

  const stdoutOnly = Object.assign(new Error('command failed'), {
    stdout: 'first stdout\nlast stdout\n',
    code: 1,
  });
  assert.equal(
    core.formatExecErrorDetail(stdoutOnly, 'node', 'linux'),
    'first stdout — last stdout (code:1)',
  );

  const messageOnly = Object.assign(new Error('spawn nope ENOENT'), { code: 'ENOENT' });
  assert.equal(core.formatExecErrorDetail(messageOnly, 'nope', 'linux'), 'spawn nope ENOENT (code:ENOENT)');
});

test('formatExecErrorDetail keeps single-stream summaries bounded for huge logs', () => {
  const manyLines = Array.from({ length: 10000 }, (_, i) => `stderr line ${i} ${'x'.repeat(40)}`).join('\n');
  const err = Object.assign(new Error('command failed'), { stderr: manyLines, code: 1 });
  const detail = core.formatExecErrorDetail(err, 'node', 'linux');
  assert.ok(detail.length < 600, `single-stream summary must stay bounded, got ${detail.length}`);
  assert.match(detail, /^stderr line 0 /);
  assert.match(detail, /stderr line 9999 /);
});

test('execTool surfaces both the stdout cause and the stderr detail on failure', async () => {
  const script = `
    process.stdout.write('LINE1 stdout cause\\n');
    process.stderr.write('LINE2 stderr detail\\n');
    process.exit(3);
  `;
  await assert.rejects(
    () => execTool('t1', process.execPath, ['-e', script]),
    (err) => {
      assert.equal(err.name, 'ToolCallError');
      assert.match(err.message, /LINE1 stdout cause/);
      assert.match(err.message, /LINE2 stderr detail/);
      assert.match(err.message, /\(code:3\)/);
      assert.equal(err.exitCode, 3);
      assert.match(String(err.stdout), /LINE1 stdout cause/);
      assert.match(String(err.stderr), /LINE2 stderr detail/);
      return true;
    },
  );
});

test('MCP subcall timeout message names the transport timer setting and sets timedOut', async () => {
  const bridge = createMcpBridge({ mock: { command: process.execPath, args: [MOCK_SERVER] } });
  try {
    await assert.rejects(
      () => bridge.namespace.mock.slow_op({ ms: 5000 }, { timeout: 400 }),
      (err) => {
        assert.match(err.message, /MCP request "tools\/call" timed out after \d+ms/);
        assert.match(err.message, /timeoutMs/);
        assert.match(err.message, /opts\.timeout/);
        assert.doesNotMatch(err.message, /--subcall-timeout-ms/);
        assert.match(err.message, /notifications\/cancelled/);
        assert.equal(err.timedOut, true);
        return true;
      },
    );
  } finally {
    await bridge.closeAll();
  }
});

test('formatMcpTimeoutMessage keeps the transport label and appends the shared hint', () => {
  for (const [label, prefix] of [['', 'MCP request'], ['HTTP', 'MCP HTTP request'], ['SSE', 'MCP SSE request']]) {
    const message = core.formatMcpTimeoutMessage('tools/call', 60000, label);
    assert.ok(message.startsWith(`${prefix} "tools/call" timed out after 60000ms`), message);
    assert.match(message, /timeoutMs/);
    assert.match(message, /opts\.timeout/);
    assert.match(message, /notifications\/cancelled/);
  }
});

test('unknown tool hint points at await listTools(...)', async () => {
  const run = await runCli(['--plugins', 'gh', '-e', 'return await tools.gh.bogus()']);
  assert.equal(run.code, 1);
  const envelope = JSON.parse(run.stdout);
  assert.match(envelope.error.message, /does not exist/);
  assert.match(envelope.error.message, /await listTools\(\.\.\.\)/);
  assert.doesNotMatch(envelope.error.message, /search_tools/);
});

test('recipe without command and invalid jsonArgs both point at the PowerShell -- quirk', async () => {
  const missing = await runCli(['wrap', 'node', 'x.mjs']);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /wrap takes its command after "--"/);
  assert.match(missing.stderr, /PowerShell/);
  assert.match(missing.stderr, /'--'/);
  assert.match(missing.stderr, /mcp-code-mode\.cmd/);

  const invalid = await runCli(['-e', 'return 1', '{bad']);
  assert.equal(invalid.code, 2);
  assert.match(invalid.stderr, /invalid jsonArgs/);
  assert.match(invalid.stderr, /PowerShell/);
});

