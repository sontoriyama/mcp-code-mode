// M6 · library API. Contract: odd/tasks/sprint-3-final.md, S3.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { runProgram } from '../src/lib.mjs';

const RUNNER = resolve('src/run.mjs');
const MOCK = resolve('test/fixtures/mock-mcp-server.mjs');

const PROGRAM = 'const r = await tools.mcp.mock.echo_item({ id: 7, tag: "a" }); console.log("ran"); return { id: r.id, tag: r.tag };';
const MCP_SERVERS = { mock: { command: process.execPath, args: [MOCK] } };

function runCli(args) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [RUNNER, ...args], {
      env: { ...process.env, CODEMODE_QUIET: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.stdin.end();
    child.on('close', (code) => resolveRun({ code, stdout, stderr }));
  });
}

// The envelope carries wall-clock stamps and a measured duration; those are the only
// fields allowed to differ between two runs of the same program.
function stable(envelope) {
  const copy = JSON.parse(JSON.stringify(envelope));
  delete copy.startedAt;
  delete copy.finishedAt;
  if (copy.stats) {
    delete copy.stats.durationMs;
    // B5: call durations are wall-clock too; everything else in stats.calls is deterministic.
    if (Array.isArray(copy.stats.calls)) {
      for (const row of copy.stats.calls) delete row.durationMs;
      if (copy.stats.callsSummary) delete copy.stats.callsSummary.durationMs;
    }
    // `stats.context` y `stats.tokens` miden el propio sobre, y el sobre lleva `durationMs`, cuyos
    // dígitos cambian entre dos corridas del mismo programa. Un char de diferencia ahí es
    // comportamiento correcto: compararlo exigiría que dos ejecuciones durasen lo mismo.
    delete copy.stats.context;
    delete copy.stats.tokens;
    if (copy.stats.session) {
      delete copy.stats.session.context;
      delete copy.stats.session.tokens;
    }
  }
  return copy;
}

test('M6: runProgram returns { envelope } and writes nothing to stdout or stderr', { timeout: 120000 }, async () => {
  // The program runs in a worker, so the call now waits on real I/O; capture the streams in a
  // child process where the node:test reporter cannot write into them while we await.
  const libUrl = pathToFileURL(resolve('src/lib.mjs')).href;
  const script = [
    `import { runProgram } from ${JSON.stringify(libUrl)};`,
    "let out = ''; let err = '';",
    'const origOut = process.stdout.write.bind(process.stdout);',
    'const origErr = process.stderr.write.bind(process.stderr);',
    'process.stdout.write = (c) => { out += String(c); return true; };',
    'process.stderr.write = (c) => { err += String(c); return true; };',
    'const result = await runProgram({ code: `console.log("inside"); return 1;` });',
    'process.stdout.write = origOut;',
    'process.stderr.write = origErr;',
    'origOut(JSON.stringify({ out, err, result }));',
  ].join('\n');
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.deepEqual(parsed.out, '');
  assert.deepEqual(parsed.err, '');
  assert.ok(parsed.result && parsed.result.envelope, 'must return { envelope }');
  assert.equal(parsed.result.envelope.ok, true);
  assert.equal(parsed.result.envelope.result, 1);
  assert.deepEqual(parsed.result.envelope.logs, ['inside']);
});

test('M6: the library envelope matches the CLI envelope for the same program and mock', { timeout: 120000 }, async () => {
  const cli = await runCli(['-e', PROGRAM, '--mcp', `mock=${process.execPath} "${MOCK}"`]);
  assert.equal(cli.code, 0, cli.stderr);
  const cliEnvelope = JSON.parse(cli.stdout.trim());

  const { envelope } = await runProgram({ code: PROGRAM, config: { mcpServers: MCP_SERVERS } });

  assert.deepEqual(stable(envelope), stable(cliEnvelope));
});

test('M6: code and file are mutually exclusive and one of them is required', { timeout: 120000 }, async () => {
  await assert.rejects(() => runProgram({}), /one of `code` or `file` is required/);
  await assert.rejects(
    () => runProgram({ code: 'return 1;', file: RUNNER }),
    /pass either `code` or `file`, not both/,
  );
});

test('M6: a program file runs like inline code and args reach the program', { timeout: 120000 }, async () => {
  const { envelope } = await runProgram({
    file: resolve('test/fixtures/lib-program-fixture.mjs'),
    args: { who: 'world' },
  });
  assert.equal(envelope.ok, true);
  assert.equal(envelope.result, 'hello world');
  assert.equal(envelope.program, 'lib-program-fixture.mjs');
});

test('M6: a throwing program resolves with ok:false instead of rejecting', { timeout: 120000 }, async () => {
  const { envelope } = await runProgram({ code: 'throw new Error("boom-lib");' });
  assert.equal(envelope.ok, false);
  assert.equal(envelope.error.message, 'boom-lib');
});

test('M6: config.outDir is honoured for spilled output', { timeout: 120000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-lib-outdir-'));
  const spills = join(dir, 'spills');
  try {
    const { envelope } = await runProgram({
      code: 'return "y".repeat(5000);',
      config: { outDir: spills, maxChars: 500, alwaysSpill: true },
    });
    assert.ok(envelope.spill?.path, 'must spill');
    // Ask where the file is, never compare path strings: on the Windows runner tmpdir()
    // is a junction (D:\a\_temp) and on macOS a symlink (/var -> /private/var), so the
    // same directory has several spellings and realpath is not symmetric across them.
    assert.deepEqual(
      readdirSync(spills),
      [basename(envelope.spill.path)],
      `the spill must be the only file in config.outDir, got ${envelope.spill.path}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M6: config.signal aborts an in-flight MCP call instead of waiting it out', { timeout: 120000 }, async () => {
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort(new Error('caller cancelled')), 150);
  const { envelope } = await runProgram({
    code: 'return await tools.mcp.mock.slow_op({ ms: 5000 });',
    config: { mcpServers: MCP_SERVERS, signal: controller.signal },
  });
  const elapsed = Date.now() - started;
  assert.equal(envelope.ok, false);
  assert.equal(envelope.cancelled, true);
  assert.ok(elapsed < 3000, `abort must not wait for the upstream; took ${elapsed}ms`);
});

test('D2: lib runProgram listTools() includes compact TS signatures from outputSchema and inferred JSON text', { timeout: 120000 }, async () => {
  const TYPED_MOCK = resolve('test/fixtures/typed-mcp-server.mjs');
  const CACHE_MOCK = resolve('test/fixtures/cache-mock-mcp-server.mjs');
  const { envelope } = await runProgram({
    code: [
      'await tools.mcp.cache.read_item({ id: 3 });',
      'const items = await listTools();',
      'return Object.fromEntries(items.map((t) => [t.name, t.signature]));',
    ].join('\n'),
    config: {
      mcpServers: {
        typed: { command: process.execPath, args: [TYPED_MOCK] },
        cache: { command: process.execPath, args: [CACHE_MOCK] },
      },
    },
  });
  assert.equal(envelope.ok, true);
  assert.equal(
    envelope.result['mcp.typed.typed_echo'],
    'mcp.typed.typed_echo(id: number, tag?: a|b|c): { echoed: number; tag: string }',
  );
  assert.equal(
    envelope.result['mcp.cache.read_item'],
    'mcp.cache.read_item(id: number): { tool: string; args: { id: number }; seq: number } [inferred]',
  );
});
