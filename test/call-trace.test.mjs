// Session 5/7 — B5 nested call trace (stats.calls / stats.callsSummary).
// Observed through the public CLI and MCP interfaces: exit code, envelope JSON
// and the upstream call counter.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { startHttpServer } from '../src/http-server.mjs';
import { runProgram } from '../src/lib.mjs';
import { createMcpBridge } from '../src/mcp-client.mjs';
import { createRegistry } from '../src/tools.mjs';

const RUNNER = resolve('src/run.mjs');
const CACHE_MOCK = resolve('test/fixtures/cache-mock-mcp-server.mjs');
const READ3 = 'const out = []; for (const id of [1, 2, 3]) out.push(await tools.mcp.cache.read_item({ id })); return out;';

function runCli(args, env = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [RUNNER, ...args], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.stdin.end();
    child.on('close', (code) => {
      let envelope = null;
      try { envelope = JSON.parse(stdout.trim()); } catch { envelope = null; }
      resolveRun({ code, stdout, stderr, envelope });
    });
  });
}

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-trace-'));
  return { counter: join(dir, 'calls.log'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function counts(counterPath) {
  if (!existsSync(counterPath)) return { read: 0, write: 0 };
  const lines = readFileSync(counterPath, 'utf8').split('\n').filter(Boolean);
  return { read: lines.filter((l) => l === 'read_item').length, write: lines.filter((l) => l === 'write_item').length };
}

function mcpArgs(program, extra = []) {
  return ['-e', program, '--mcp', `cache=${process.execPath} "${CACHE_MOCK}"`, ...extra];
}

function bytes(value) {
  return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

function resultBytes(envelope) {
  return envelope.result.map((row) => bytes(row));
}

test('B5: stats.calls lists each nested call with duration, payload sizes and a summary', { timeout: 120000 }, async () => {
  const s = scratch();
  try {
    const res = await runCli(mcpArgs(READ3), { CACHE_MOCK_COUNT_FILE: s.counter });
    assert.equal(res.code, 0, res.stderr);
    const { stats } = res.envelope;
    assert.equal(stats.calls.length, 3);
    for (const [i, row] of stats.calls.entries()) {
      assert.deepEqual(Object.keys(row).sort(), ['alias', 'bytesIn', 'bytesOut', 'durationMs', 'spilled', 'tool']);
      assert.equal(row.alias, 'mcp.cache');
      assert.equal(row.tool, 'read_item');
      assert.ok(row.durationMs > 0, 'durationMs must be positive');
      assert.equal(row.bytesIn, bytes({ id: i + 1 }));
      assert.equal(row.spilled, false);
    }
    assert.deepEqual(stats.calls.map((row) => row.bytesOut).sort((a, b) => a - b), resultBytes(res.envelope).sort((a, b) => a - b));
    for (let i = 1; i < stats.calls.length; i += 1) {
      assert.ok(stats.calls[i - 1].durationMs >= stats.calls[i].durationMs, 'rows are ordered by durationMs desc');
    }
    assert.equal(stats.callsSummary.total, 3);
    assert.equal(stats.callsSummary.omitted, 0);
    assert.equal(stats.callsSummary.limit, 20);
    assert.equal(stats.callsSummary.bytesIn, bytes({ id: 1 }) + bytes({ id: 2 }) + bytes({ id: 3 }));
    assert.equal(stats.callsSummary.bytesOut, resultBytes(res.envelope).reduce((a, b) => a + b, 0));
    assert.equal(stats.callsSummary.spilled, 0);
    assert.ok(stats.callsSummary.durationMs > 0);
    assert.deepEqual(counts(s.counter), { read: 3, write: 0 });
  } finally {
    s.cleanup();
  }
});

test('B5: --call-trace-limit caps stats.calls and still aggregates every call', { timeout: 120000 }, async () => {
  const s = scratch();
  try {
    const res = await runCli(mcpArgs(READ3, ['--call-trace-limit', '2']), { CACHE_MOCK_COUNT_FILE: s.counter });
    assert.equal(res.code, 0, res.stderr);
    const { stats } = res.envelope;
    assert.equal(stats.calls.length, 2, 'only top-N rows are kept');
    assert.equal(stats.callsSummary.total, 3);
    assert.equal(stats.callsSummary.omitted, 1);
    assert.equal(stats.callsSummary.limit, 2);
    assert.equal(stats.callsSummary.bytesIn, bytes({ id: 1 }) + bytes({ id: 2 }) + bytes({ id: 3 }));
    assert.equal(stats.callsSummary.bytesOut, resultBytes(res.envelope).reduce((a, b) => a + b, 0));
  } finally {
    s.cleanup();
  }
});

test('B5: --call-trace-limit 0 disables stats.calls and stats.callsSummary across CLI, MCP and lib', { timeout: 120000 }, async () => {
  const s = scratch();
  let child;
  try {
    // CLI
    const cli = await runCli(mcpArgs(READ3, ['--call-trace-limit', '0']), { CACHE_MOCK_COUNT_FILE: s.counter });
    assert.equal(cli.code, 0, cli.stderr);
    assert.equal(cli.envelope.ok, true);
    assert.equal(cli.envelope.stats.toolCalls, 3);
    assert.equal(Object.hasOwn(cli.envelope.stats, 'calls'), false);
    assert.equal(Object.hasOwn(cli.envelope.stats, 'callsSummary'), false);
    assert.deepEqual(counts(s.counter), { read: 3, write: 0 });

    // Library
    const lib = await runProgram({
      code: READ3,
      config: {
        callTraceLimit: 0,
        mcpServers: {
          cache: {
            command: process.execPath,
            args: [CACHE_MOCK],
            env: { CACHE_MOCK_COUNT_FILE: s.counter },
          },
        },
      },
    });
    assert.equal(lib.envelope.ok, true);
    assert.equal(lib.envelope.stats.toolCalls, 3);
    assert.equal(Object.hasOwn(lib.envelope.stats, 'calls'), false);
    assert.equal(Object.hasOwn(lib.envelope.stats, 'callsSummary'), false);

    // MCP --serve-mcp
    child = spawn(
      process.execPath,
      [RUNNER, '--serve-mcp', '--call-trace-limit', '0', '--mcp', `cache=${process.execPath} "${CACHE_MOCK}"`],
      { env: { ...process.env, CACHE_MOCK_COUNT_FILE: s.counter }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    const pending = new Map();
    let buf = '';
    let stderr = '';
    let terminalErr = null;
    const failPending = (err) => {
      if (terminalErr) return;
      terminalErr = err;
      for (const entry of pending.values()) entry.reject(err);
      pending.clear();
    };
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.once('error', (err) => failPending(new Error(`serve-mcp spawn error: ${err.message}`)));
    child.once('exit', (code, signal) => failPending(new Error(`serve-mcp exited early (code=${code}, signal=${signal}): ${stderr.trim()}`)));
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const entry = pending.get(msg.id);
        if (entry) { pending.delete(msg.id); entry.resolve(msg); }
      }
    });
    const rpc = (id, method, params) => new Promise((res, rej) => {
      if (terminalErr) { rej(terminalErr); return; }
      pending.set(id, { resolve: res, reject: rej });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
    await rpc(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    const ran = await rpc(2, 'tools/call', { name: 'run_code', arguments: { code: READ3, verbose: true, callTraceLimit: 5 } });
    assert.notEqual(ran.result.isError, true);
    const env = JSON.parse(ran.result.content[0].text);
    assert.equal(env.ok, true);
    assert.equal(env.stats.toolCalls, 3);
    assert.equal(Object.hasOwn(env.stats, 'calls'), false);
    assert.equal(Object.hasOwn(env.stats, 'callsSummary'), false);

    // Invalid opts.signal on callTool fails before counting or tracing in MCP --serve-mcp.
    const badMcp = await rpc(3, 'tools/call', {
      name: 'run_code',
      arguments: { code: 'return await callTool("mcp.cache.read_item", { id: 1 }, { signal: 0 });', verbose: true },
    });
    const badMcpEnv = JSON.parse(badMcp.result.content[0].text);
    assert.equal(badMcpEnv.ok, false);
    assert.equal(badMcpEnv.error.name, 'TypeError');
    assert.equal(badMcpEnv.stats.toolCalls, 0);
    assert.equal(Object.hasOwn(badMcpEnv.stats, 'calls'), false);

    // HTTP transport (--http) with callTraceLimit: 0 also omits stats.calls/stats.callsSummary.
    const bridge = createMcpBridge({
      cache: { command: process.execPath, args: [CACHE_MOCK], env: { CACHE_MOCK_COUNT_FILE: s.counter } },
    });
    const registry = createRegistry({ mcpBridge: bridge });
    const httpHandle = await startHttpServer({
      host: '127.0.0.1',
      port: 0,
      version: '2.1.0-test',
      registry,
      mcpBridge: bridge,
      callTraceLimit: 0,
      stderrWrite: () => {},
    });
    try {
      const httpResp = await fetch(httpHandle.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'run_code',
            arguments: { code: READ3, verbose: true },
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        }),
      });
      assert.equal(httpResp.status, 200);
      const httpPayload = await httpResp.json();
      assert.notEqual(httpPayload.result.isError, true);
      const httpEnv = JSON.parse(httpPayload.result.content[0].text);
      assert.equal(httpEnv.ok, true);
      assert.equal(httpEnv.stats.toolCalls, 3);
      assert.equal(Object.hasOwn(httpEnv.stats, 'calls'), false);
      assert.equal(Object.hasOwn(httpEnv.stats, 'callsSummary'), false);
    } finally {
      await httpHandle.close();
      await bridge.closeAll();
    }
  } finally {
    if (child && !child.killed) child.kill();
    s.cleanup();
  }
});

test('B5: --call-trace-limit rejects negative, empty, non-integer, or unsafe integer values before touching upstreams', { timeout: 120000 }, async () => {
  const s = scratch();
  try {
    for (const bad of ['-1', '1.5', 'abc', '9007199254740992']) {
      const res = await runCli(mcpArgs(READ3, ['--call-trace-limit', bad]), { CACHE_MOCK_COUNT_FILE: s.counter });
      assert.equal(res.code, 2, `expected exit 2 for ${bad}`);
      assert.match(res.stderr, /--call-trace-limit requires a non-negative integer/);
    }
    const emptyEq = await runCli(mcpArgs(READ3, ['--call-trace-limit=']), { CACHE_MOCK_COUNT_FILE: s.counter });
    assert.equal(emptyEq.code, 2, 'expected exit 2 for empty --call-trace-limit=');
    assert.match(emptyEq.stderr, /--call-trace-limit requires a non-negative integer/);
    assert.equal(existsSync(s.counter), false, 'a rejected flag must reach no upstream');

    for (const bad of [-1, 1.5, '2', Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(
        () => runProgram({
          code: READ3,
          config: {
            callTraceLimit: bad,
            mcpServers: {
              cache: { command: process.execPath, args: [CACHE_MOCK], env: { CACHE_MOCK_COUNT_FILE: s.counter } },
            },
          },
        }),
        RangeError,
      );
    }
    assert.equal(existsSync(s.counter), false, 'invalid config.callTraceLimit must reach no upstream');

    // Invalid opts.signal on callTool rejects before incrementing toolCalls or leaving a trace entry.
    const badCli = await runCli(
      mcpArgs('return await callTool("mcp.cache.read_item", { id: 1 }, { signal: 0 });'),
      { CACHE_MOCK_COUNT_FILE: s.counter },
    );
    assert.equal(badCli.code, 1);
    assert.equal(badCli.envelope.error.name, 'TypeError');
    assert.equal(badCli.envelope.stats.toolCalls, 0);
    assert.equal(Object.hasOwn(badCli.envelope.stats, 'calls'), false);

    const badLib = await runProgram({
      code: 'return await callTool("mcp.cache.read_item", { id: 1 }, { signal: 0 });',
      config: {
        mcpServers: {
          cache: { command: process.execPath, args: [CACHE_MOCK], env: { CACHE_MOCK_COUNT_FILE: s.counter } },
        },
      },
    });
    assert.equal(badLib.envelope.ok, false);
    assert.equal(badLib.envelope.error.name, 'TypeError');
    assert.equal(badLib.envelope.stats.toolCalls, 0);
    assert.equal(Object.hasOwn(badLib.envelope.stats, 'calls'), false);
    assert.equal(existsSync(s.counter), false, 'invalid opts.signal on callTool must reach no upstream');
  } finally {
    s.cleanup();
  }
});

test('B5: run_code reports stats.calls through the MCP wire', { timeout: 120000 }, async () => {
  const s = scratch();
  let child;
  try {
    child = spawn(
      process.execPath,
      [RUNNER, '--serve-mcp', '--mcp', `cache=${process.execPath} "${CACHE_MOCK}"`],
      { env: { ...process.env, CACHE_MOCK_COUNT_FILE: s.counter }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    const pending = new Map();
    let buf = '';
    let stderr = '';
    let terminalErr = null;
    const failPending = (err) => {
      if (terminalErr) return;
      terminalErr = err;
      for (const entry of pending.values()) entry.reject(err);
      pending.clear();
    };
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.once('error', (err) => failPending(new Error(`serve-mcp spawn error: ${err.message}`)));
    child.once('exit', (code, signal) => failPending(new Error(`serve-mcp exited early (code=${code}, signal=${signal}): ${stderr.trim()}`)));
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const entry = pending.get(msg.id);
        if (entry) { pending.delete(msg.id); entry.resolve(msg); }
      }
    });
    const rpc = (id, method, params) => new Promise((res, rej) => {
      if (terminalErr) { rej(terminalErr); return; }
      pending.set(id, { resolve: res, reject: rej });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
    await rpc(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    // callTraceLimit is host-owned: a run_code argument must not change the cap.
    const ran = await rpc(2, 'tools/call', { name: 'run_code', arguments: { code: READ3, verbose: true, callTraceLimit: 1 } });
    const env = JSON.parse(ran.result.content[0].text);
    assert.equal(env.ok, true);
    assert.equal(env.stats.calls.length, 3, 'run_code arguments cannot override --call-trace-limit');
    assert.equal(env.stats.callsSummary.limit, 20);
    assert.deepEqual(env.stats.calls.map((row) => row.bytesOut).sort((a, b) => a - b), resultBytes(env).sort((a, b) => a - b));
    assert.equal(env.stats.callsSummary.total, 3);
  } finally {
    if (child && !child.killed) child.kill();
    s.cleanup();
  }
});
