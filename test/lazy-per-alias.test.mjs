// Session 1 & 2 regression tests: lazy per-alias catalog, fail-closed policy, --cache isolation,
// selective list_tools / listTools / describe_tool, mid-flight list_changed, and backoff isolation.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createCallCache } from '../src/cache.mjs';
import { runProgram } from '../src/lib.mjs';
import { createMcpBridge } from '../src/mcp-client.mjs';
import { createDispatcher } from '../src/mcp-server.mjs';
import {
  DESTRUCTIVE_POLICY_UNVERIFIED,
  isReadOnlyAnnotations,
  mcpAliasOf,
  READONLY_POLICY_BLOCKED,
} from '../src/policy.mjs';
import { createRegistry } from '../src/tools.mjs';

const RUNNER = resolve('src/run.mjs');
const CACHE_MOCK = resolve('test/fixtures/cache-mock-mcp-server.mjs');

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'codemode-lazy-alias-'));
}

function writeHangingMockServer(dir) {
  const file = join(dir, 'hanging-mcp-server.mjs');
  const script = [
    "import { appendFileSync } from 'node:fs';",
    "const logFile = process.env.HANG_SPAWN_LOG || '';",
    "if (logFile) appendFileSync(logFile, 'spawn\\n');",
    "// Intentionally hang without replying to initialize or tools/list.",
    "const timer = setInterval(() => {}, 60000);",
    "process.stdin.resume();",
    "process.on('SIGTERM', () => { clearInterval(timer); process.exit(0); });",
  ].join('\n');
  writeFileSync(file, script, 'utf8');
  return file;
}

function writeFailingListMockServer(dir) {
  const file = join(dir, 'failing-list-mcp-server.mjs');
  const script = [
    "import { appendFileSync } from 'node:fs';",
    "import { createInterface } from 'node:readline';",
    "const logFile = process.env.FAIL_LIST_LOG || '';",
    "const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });",
    "rl.on('line', (line) => {",
    "  if (!line.trim()) return;",
    "  const msg = JSON.parse(line);",
    "  if (msg.id === undefined) return;",
    "  if (msg.method === 'initialize') {",
    "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'failing', version: '1.0.0' } } }) + '\\n');",
    "    return;",
    "  }",
    "  if (msg.method === 'tools/list') {",
    "    if (logFile) appendFileSync(logFile, 'list\\n');",
    "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'upstream b list failed' } }) + '\\n');",
    "    return;",
    "  }",
    "  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } }) + '\\n');",
    "});",
  ].join('\n');
  writeFileSync(file, script, 'utf8');
  return file;
}

async function withMcpServer(args, env, fn) {
  const child = spawn(process.execPath, [RUNNER, '--serve-mcp', ...args], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const pending = new Map();
  let buf = '';
  let stderr = '';
  let closing = false;
  let terminalErr = null;
  const failPending = (err) => {
    if (closing || terminalErr) return;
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
      if (entry) {
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    }
  });
  const rpc = (id, method, params) => new Promise((resolveRpc, rejectRpc) => {
    if (terminalErr) { rejectRpc(terminalErr); return; }
    pending.set(id, { resolve: resolveRpc, reject: rejectRpc });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  try {
    await rpc(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    return await fn(rpc);
  } finally {
    closing = true;
    try { child.stdin.end(); } catch {}
    if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise((resolveClose) => {
        const done = () => { clearTimeout(timer); resolveClose(); };
        const timer = setTimeout(() => { child.off('close', done); resolveClose(); }, 2000);
        timer.unref?.();
        child.once('close', done);
      });
      if (!child.killed) child.kill();
      await closed;
    }
  }
}

function startHttpServer(args, env = {}) {
  const child = spawn(process.execPath, [RUNNER, '--serve-mcp', '--http', '--port', '0', ...args], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  const ready = new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`http server did not start: ${stderr}`)), 15000);
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
      const m = /http listening on (http:\/\/\S+?:(\d+)\/mcp)/.exec(stderr);
      if (m) { clearTimeout(timer); res({ url: m[1], port: Number(m[2]) }); }
    });
    child.once('error', (err) => { clearTimeout(timer); rej(err); });
    child.once('exit', (code, signal) => { clearTimeout(timer); rej(new Error(`http server exited early (code=${code}, signal=${signal}): ${stderr}`)); });
  });
  return {
    ready,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((r) => {
          const done = () => { clearTimeout(timer); r(); };
          const timer = setTimeout(() => { child.off('exit', done); r(); }, 2000);
          timer.unref?.();
          child.once('exit', done);
        });
        if (!child.killed) child.kill();
        await exited;
      }
    },
  };
}

async function postHttpRpc(url, body, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

function spawnCount(logFile) {
  if (!existsSync(logFile)) return 0;
  return readFileSync(logFile, 'utf8').split('\n').filter(Boolean).length;
}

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
      try {
        envelope = JSON.parse(stdout.trim());
      } catch {
        envelope = null;
      }
      resolveRun({ code, stdout, stderr, envelope });
    });
  });
}

function makeFakeBridge({ aTools, bTools = null, aFail = false, bFail = false, onList }) {
  const knownAnnotations = new Map();
  const aliasListGen = new Map();
  const listeners = new Set();
  const listCounts = { a: 0, b: 0 };
  const callCounts = { a: 0, b: 0 };
  let currentATools = aTools;
  let currentAFail = aFail;
  let currentBFail = bFail;

  function clearAlias(alias) {
    const prefix = `mcp.${alias}.`;
    for (const k of [...knownAnnotations.keys()]) {
      if (k.startsWith(prefix)) knownAnnotations.delete(k);
    }
  }

  const bridge = {
    aliases: ['a', 'b'],
    namespace: {
      a: {
        ping: async (args) => {
          callCounts.a += 1;
          return { server: 'a', ok: true, args };
        },
        read_item: async (args) => {
          callCounts.a += 1;
          return { server: 'a', read: true, seq: callCounts.a, args };
        },
      },
      b: {
        ping: async (args) => {
          callCounts.b += 1;
          return { server: 'b', ok: true, args };
        },
      },
    },
    setATools(nextTools) {
      currentATools = nextTools;
    },
    setAFail(flag) {
      currentAFail = flag;
    },
    setBFail(flag) {
      currentBFail = flag;
    },
    async listTools(alias) {
      const gen = aliasListGen.get(alias) ?? 0;
      listCounts[alias] = (listCounts[alias] ?? 0) + 1;
      if (typeof onList === 'function') await onList(alias, listCounts[alias]);
      if (alias === 'b') {
        if (currentBFail) {
          if ((aliasListGen.get('b') ?? 0) === gen) clearAlias('b');
          throw new Error('upstream b list failed');
        }
        if (bTools === null) {
          throw new Error('server b must never be queried');
        }
        if ((aliasListGen.get('b') ?? 0) === gen) {
          clearAlias('b');
          for (const t of bTools) {
            knownAnnotations.set(t.name, t.annotations ?? null);
          }
        }
        return bTools;
      }
      if (currentAFail) {
        if ((aliasListGen.get('a') ?? 0) === gen) clearAlias('a');
        throw new Error('upstream a list failed');
      }
      if ((aliasListGen.get('a') ?? 0) === gen) {
        clearAlias('a');
        for (const t of currentATools) {
          knownAnnotations.set(t.name, t.annotations ?? null);
        }
      }
      return currentATools;
    },
    annotationsFor(fullName) {
      return knownAnnotations.has(fullName) ? (knownAnnotations.get(fullName) ?? null) : undefined;
    },
    countReadOnlyTools() {
      let n = 0;
      for (const ann of knownAnnotations.values()) {
        if (ann && typeof ann === 'object' && ann.readOnlyHint === true && ann.destructiveHint !== true) n += 1;
      }
      return n;
    },
    onToolsListChanged(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emitListChanged(alias) {
      aliasListGen.set(alias, (aliasListGen.get(alias) ?? 0) + 1);
      clearAlias(alias);
      for (const fn of listeners) fn(alias);
    },
  };

  return { bridge, listCounts, callCounts };
}

test('Session 1: mcp.a.read_item succeeds fast while server b hangs, with 0 spawns of b (MCP server, CLI, lib)', { timeout: 60000 }, async () => {
  const dir = makeTempDir();
  try {
    const hangServer = writeHangingMockServer(dir);
    const hangLog = join(dir, 'hang-spawns.log');
    const aCounter = join(dir, 'a-calls.log');

    // 1. CLI (run.mjs)
    const t0 = Date.now();
    const cliRes = await runCli(
      [
        '-e', 'return await tools.mcp.a.read_item({ id: 7 });',
        '--mcp', `a=${process.execPath} "${CACHE_MOCK}"`,
        '--mcp', `b=${process.execPath} "${hangServer}"`,
      ],
      { CACHE_MOCK_COUNT_FILE: aCounter, HANG_SPAWN_LOG: hangLog, CODEMODE_CATALOG_TIMEOUT_MS: '15000' },
    );
    const cliElapsed = Date.now() - t0;
    assert.equal(cliRes.code, 0, cliRes.stderr);
    assert.deepEqual(cliRes.envelope.result, { tool: 'read_item', args: { id: 7 }, seq: 1 });
    assert.equal(spawnCount(hangLog), 0, 'CLI must never spawn server b');
    assert.ok(cliElapsed < 10000, `CLI should not wait on hanging server b (took ${cliElapsed}ms)`);

    // 2. Library API (lib.mjs)
    const libRes = await runProgram({
      code: 'return await tools.mcp.a.read_item({ id: 8 });',
      config: {
        mcpServers: {
          a: { command: process.execPath, args: [CACHE_MOCK], env: { CACHE_MOCK_COUNT_FILE: aCounter } },
          b: { command: process.execPath, args: [hangServer], env: { HANG_SPAWN_LOG: hangLog } },
        },
      },
    });
    assert.equal(libRes.envelope.ok, true);
    assert.deepEqual(libRes.envelope.result, { tool: 'read_item', args: { id: 8 }, seq: 2 });
    assert.equal(spawnCount(hangLog), 0, 'runCode must never spawn server b');

    // 3. MCP server (--serve-mcp --catalog-limit 0)
    await withMcpServer(
      [
        '--catalog-limit', '0',
        '--mcp', `a=${process.execPath} "${CACHE_MOCK}"`,
        '--mcp', `b=${process.execPath} "${hangServer}"`,
      ],
      { CACHE_MOCK_COUNT_FILE: aCounter, HANG_SPAWN_LOG: hangLog },
      async (rpc) => {
        const r1 = await rpc(2, 'tools/call', {
          name: 'run_code',
          arguments: { code: 'return await tools.mcp.a.read_item({ id: 9 });' },
        });
        const env = JSON.parse(r1.result.content[0].text);
        assert.equal(env.ok, true);
        assert.deepEqual(env.result, { tool: 'read_item', args: { id: 9 }, seq: 3 });
        assert.equal(spawnCount(hangLog), 0, 'MCP server must never spawn server b');
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Session 1: policy (default & readonly) fails closed on unknown alias and denied alias with 0 spawns of a and b', async () => {
  const aTools = [
    { name: 'mcp.a.ping', rawName: 'ping', description: 'ping', params: [], annotations: { readOnlyHint: true } },
  ];

  for (const policyMode of ['default', 'readonly']) {
    const { bridge, listCounts, callCounts } = makeFakeBridge({ aTools });
    const registry = createRegistry({ plugins: [], mcpBridge: bridge });
    const disp = createDispatcher({
      version: '2.4.0-test',
      registry,
      mcpBridge: bridge,
      catalogLimit: 0,
      policy: policyMode,
      denyTools: ['mcp.a.*'],
      stderrWrite: () => {},
    });

    try {
      await disp.handleMessage({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
      });
      // Denied alias via tools.mcp.a.ping() and callTool('mcp.a.ping'): 0 spawns of a and b.
      const deniedRes = await disp.handleMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'run_code',
          arguments: {
            code: `
              const errs = [];
              try { await tools.mcp.a.ping({}); } catch (e) { errs.push(e.name); }
              try { await callTool('mcp.a.ping', {}); } catch (e) { errs.push(e.name); }
              return errs;
            `,
          },
        },
      });
      const deniedEnv = JSON.parse(deniedRes.result.content[0].text);
      assert.equal(deniedEnv.ok, true);
      assert.deepEqual(deniedEnv.result, ['ToolDeniedError', 'ToolDeniedError']);
      assert.equal(listCounts.a, 0, `denied alias must not list a (${policyMode})`);
      assert.equal(listCounts.b, 0, `denied alias must not list b (${policyMode})`);
      assert.equal(callCounts.a, 0);

      // Unknown alias mcp.ghost.ping: fails closed, 0 spawns of a and b.
      const ghostRes = await disp.handleMessage({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'run_code',
          arguments: { code: "return await callTool('mcp.ghost.ping', {});" },
        },
      });
      const ghostEnv = JSON.parse(ghostRes.result.content[0].text);
      assert.equal(ghostEnv.ok, false);
      const expectedCode = policyMode === 'readonly' ? READONLY_POLICY_BLOCKED : DESTRUCTIVE_POLICY_UNVERIFIED;
      assert.equal(ghostEnv.error.code, expectedCode, `unknown alias must fail closed in ${policyMode}`);
      assert.equal(listCounts.a, 0, `unknown alias must not trigger global listing of a (${policyMode})`);
      assert.equal(listCounts.b, 0, `unknown alias must not trigger global listing of b (${policyMode})`);
    } finally {
      disp.close();
    }
  }
});

test('Session 1: failing alias a fails closed in default & readonly without waking b', async () => {
  for (const policyMode of ['default', 'readonly']) {
    const { bridge, listCounts, callCounts } = makeFakeBridge({ aTools: [], aFail: true });
    const registry = createRegistry({ plugins: [], mcpBridge: bridge });
    const disp = createDispatcher({
      version: '2.4.0-test',
      registry,
      mcpBridge: bridge,
      catalogLimit: 0,
      policy: policyMode,
      stderrWrite: () => {},
    });

    try {
      await disp.handleMessage({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
      });
      const res = await disp.handleMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'run_code',
          arguments: { code: 'return await tools.mcp.a.ping({});' },
        },
      });
      const env = JSON.parse(res.result.content[0].text);
      assert.equal(env.ok, false);
      const expectedCode = policyMode === 'readonly' ? READONLY_POLICY_BLOCKED : DESTRUCTIVE_POLICY_UNVERIFIED;
      assert.equal(env.error.code, expectedCode);
      assert.equal(listCounts.a, 1);
      assert.equal(listCounts.b, 0, 'failing a must never wake b');
      assert.equal(callCounts.a, 0);
    } finally {
      disp.close();
    }
  }
});

test('Session 1: --cache caches mcp.a.read_item without ever spawning hanging server b (CLI, lib, MCP server)', { timeout: 60000 }, async () => {
  const dir = makeTempDir();
  try {
    const hangServer = writeHangingMockServer(dir);
    const hangLog = join(dir, 'hang-spawns.log');
    const aCounter = join(dir, 'a-calls.log');
    const cacheDir = join(dir, 'cache');

    // 1. CLI --cache: miss then hit, 0 spawns of b.
    const cliArgs = [
      '-e', 'return await tools.mcp.a.read_item({ id: 42 });',
      '--mcp', `a=${process.execPath} "${CACHE_MOCK}"`,
      '--mcp', `b=${process.execPath} "${hangServer}"`,
      '--cache', cacheDir,
    ];
    const cliEnv = { CACHE_MOCK_COUNT_FILE: aCounter, HANG_SPAWN_LOG: hangLog };
    const r1 = await runCli(cliArgs, cliEnv);
    assert.equal(r1.code, 0, r1.stderr);
    assert.deepEqual(r1.envelope.stats.cache, { hits: 0, misses: 1, cacheableTools: 1 });
    assert.equal(spawnCount(hangLog), 0, 'CLI --cache run 1 must not spawn b');

    const r2 = await runCli(cliArgs, cliEnv);
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(r2.envelope.stats.cache.hits, 1);
    assert.equal(r2.envelope.stats.cache.misses, 0);
    assert.equal(r2.envelope.stats.cache.cacheableTools, 1);
    assert.deepEqual(r2.envelope.result, r1.envelope.result);
    assert.equal(spawnCount(hangLog), 0, 'CLI --cache run 2 must not spawn b');

    // 2. lib.mjs runProgram with cacheDir: hits the warm cache, 0 spawns of b.
    const libRes = await runProgram({
      code: 'return await tools.mcp.a.read_item({ id: 42 });',
      config: {
        cacheDir,
        mcpServers: {
          a: { command: process.execPath, args: [CACHE_MOCK], env: { CACHE_MOCK_COUNT_FILE: aCounter } },
          b: { command: process.execPath, args: [hangServer], env: { HANG_SPAWN_LOG: hangLog } },
        },
      },
    });
    assert.equal(libRes.envelope.ok, true);
    assert.equal(libRes.envelope.stats.cache.hits, 1);
    assert.equal(libRes.envelope.stats.cache.misses, 0);
    assert.equal(spawnCount(hangLog), 0, 'lib runCode --cache must not spawn b');

    // 3. MCP server --serve-mcp --cache --catalog-limit 0: miss on new id then hit, 0 spawns of b.
    await withMcpServer(
      [
        '--catalog-limit', '0',
        '--mcp', `a=${process.execPath} "${CACHE_MOCK}"`,
        '--mcp', `b=${process.execPath} "${hangServer}"`,
        '--cache', cacheDir,
      ],
      { CACHE_MOCK_COUNT_FILE: aCounter, HANG_SPAWN_LOG: hangLog },
      async (rpc) => {
        const m1 = await rpc(2, 'tools/call', {
          name: 'run_code',
          arguments: { code: 'return await tools.mcp.a.read_item({ id: 99 });', verbose: true },
        });
        const e1 = JSON.parse(m1.result.content[0].text);
        assert.equal(e1.ok, true);
        assert.deepEqual(e1.stats.cache, { hits: 0, misses: 1, cacheableTools: 1 });
        assert.equal(spawnCount(hangLog), 0, 'MCP server --cache run 1 must not spawn b');

        const m2 = await rpc(3, 'tools/call', {
          name: 'run_code',
          arguments: { code: 'return await tools.mcp.a.read_item({ id: 99 });', verbose: true },
        });
        const e2 = JSON.parse(m2.result.content[0].text);
        assert.equal(e2.ok, true);
        assert.equal(e2.stats.cache.hits, 1);
        assert.equal(e2.stats.cache.misses, 0);
        assert.deepEqual(e2.result, e1.result);
        assert.equal(spawnCount(hangLog), 0, 'MCP server --cache run 2 must not spawn b');
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Session 1: notifications/tools/list_changed invalidates and re-fetches only alias a, never waking b', async () => {
  const aTools = [
    { name: 'mcp.a.ping', rawName: 'ping', description: 'ping', params: [], annotations: { readOnlyHint: true } },
  ];
  const { bridge, listCounts } = makeFakeBridge({ aTools });
  const registry = createRegistry({ plugins: [], mcpBridge: bridge });
  const disp = createDispatcher({
    version: '2.4.0-test',
    registry,
    mcpBridge: bridge,
    catalogLimit: 0,
    stderrWrite: () => {},
  });

  try {
    await disp.handleMessage({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });
    const r1 = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'run_code', arguments: { code: 'return await tools.mcp.a.ping({});' } },
    });
    assert.equal(JSON.parse(r1.result.content[0].text).ok, true);
    assert.equal(listCounts.a, 1);
    assert.equal(listCounts.b, 0);

    // Emit list_changed for a only.
    bridge.emitListChanged('a');

    const r2 = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'run_code', arguments: { code: 'return await tools.mcp.a.ping({});' } },
    });
    assert.equal(JSON.parse(r2.result.content[0].text).ok, true);
    assert.equal(listCounts.a, 2, 'only alias a should re-list after list_changed');
    assert.equal(listCounts.b, 0, 'alias b must remain untouched');
  } finally {
    disp.close();
  }
});

// ---------------------------------------------------------------------------
// Session 2 regression tests + Gate S1 coverage
// ---------------------------------------------------------------------------

test('Session 2: list_tools and run_code listTools filter by alias prefix (a, mcp.a, a., mcp.a.) without waking b', async () => {
  const aTools = [
    { name: 'mcp.a.ping', rawName: 'ping', description: 'ping a', params: [], annotations: { readOnlyHint: true } },
    { name: 'mcp.a.search_docs', rawName: 'search_docs', description: 'search docs on a', params: [], annotations: { readOnlyHint: true } },
  ];
  const bTools = [
    { name: 'mcp.b.search_issues', rawName: 'search_issues', description: 'search issues on b', params: [], annotations: { readOnlyHint: true } },
  ];
  const { bridge, listCounts } = makeFakeBridge({ aTools, bTools });
  const registry = createRegistry({ plugins: [], mcpBridge: bridge });
  const disp = createDispatcher({
    version: '2.4.0-test',
    registry,
    mcpBridge: bridge,
    catalogLimit: 0,
    stderrWrite: () => {},
  });

  try {
    await disp.handleMessage({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });

    for (const [idx, filter] of ['a', 'mcp.a', 'a.', 'mcp.a.'].entries()) {
      const res = await disp.handleMessage({
        jsonrpc: '2.0',
        id: idx + 1,
        method: 'tools/call',
        params: { name: 'list_tools', arguments: { filter } },
      });
      const payload = res.result.structuredContent;
      const names = payload.tools.map((t) => t.name);
      assert.deepEqual(names, ['mcp.a.ping', 'mcp.a.search_docs'], `list_tools({ filter: ${JSON.stringify(filter)} })`);
      assert.equal(listCounts.b, 0, `filter ${JSON.stringify(filter)} must never wake b`);
    }
    assert.equal(listCounts.a, 1, 'alias a should only be listed once and cached');

    // Inside run_code: await listTools("mcp.a") also stays scoped to a.
    const runRes = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'run_code',
        arguments: { code: 'return (await listTools("mcp.a")).map(t => t.name);' },
      },
    });
    const runEnv = JSON.parse(runRes.result.content[0].text);
    assert.equal(runEnv.ok, true);
    assert.deepEqual(runEnv.result, ['mcp.a.ping', 'mcp.a.search_docs']);
    assert.equal(listCounts.b, 0, 'listTools("mcp.a") inside run_code must never wake b');

    // Generic substring filter ("search") maintains global compatibility and queries b too.
    const globalRes = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'list_tools', arguments: { filter: 'search' } },
    });
    const globalNames = globalRes.result.structuredContent.tools.map((t) => t.name);
    assert.deepEqual(globalNames, ['mcp.a.search_docs', 'mcp.b.search_issues']);
    assert.equal(listCounts.b, 1, 'generic substring filter must still query global catalog');
  } finally {
    disp.close();
  }
});

test('Session 2: describe_tool skips MCP for static tools, scopes to alias for mcp.a.*, and falls back globally for short names', async () => {
  const aTools = [
    { name: 'mcp.a.ping', rawName: 'ping', description: 'ping a', params: [], annotations: { readOnlyHint: true } },
  ];
  const bTools = [
    { name: 'mcp.b.ping', rawName: 'ping', description: 'ping b', params: [], annotations: { readOnlyHint: true } },
    { name: 'mcp.b.only_on_b', rawName: 'only_on_b', description: 'exclusive b tool', params: [], annotations: { readOnlyHint: true } },
  ];
  const { bridge, listCounts } = makeFakeBridge({ aTools, bTools });
  const registry = createRegistry({ plugins: ['gh'], mcpBridge: bridge });
  const staticToolName = registry.describe()[0]?.name;
  assert.ok(staticToolName, 'expected at least one static gh plugin tool');

  const disp = createDispatcher({
    version: '2.4.0-test',
    registry,
    mcpBridge: bridge,
    catalogLimit: 0,
    stderrWrite: () => {},
  });

  try {
    await disp.handleMessage({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });

    // 1. Static tool: 0 spawns of a and b.
    const staticRes = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'describe_tool', arguments: { name: staticToolName } },
    });
    assert.equal(staticRes.result.isError, undefined);
    assert.equal(staticRes.result.structuredContent.name, staticToolName);
    assert.equal(listCounts.a, 0, 'static describe_tool must not touch a');
    assert.equal(listCounts.b, 0, 'static describe_tool must not touch b');

    // 2. Prefixed MCP tool mcp.a.ping: lists only a, 0 spawns of b.
    const aRes = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'describe_tool', arguments: { name: 'mcp.a.ping' } },
    });
    assert.equal(aRes.result.isError, undefined);
    assert.equal(aRes.result.structuredContent.name, 'mcp.a.ping');
    assert.equal(aRes.result.structuredContent.readOnly, true);
    assert.equal(listCounts.a, 1);
    assert.equal(listCounts.b, 0, 'describe_tool("mcp.a.ping") must never wake b');

    // 3. Unknown tool on known alias mcp.a.typo: stays scoped to a (0 spawns of b) and suggests mcp.a.ping.
    const typoRes = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'describe_tool', arguments: { name: 'mcp.a.pong' } },
    });
    assert.equal(typoRes.result.isError, true);
    assert.match(typoRes.result.content[0].text, /mcp\.a\.ping/);
    assert.equal(listCounts.b, 0, 'typo under known alias a must not wake b');

    // 4. Short unprefixed name only_on_b: falls back globally and resolves mcp.b.only_on_b.
    const shortRes = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'describe_tool', arguments: { name: 'only_on_b' } },
    });
    assert.equal(shortRes.result.isError, undefined);
    assert.equal(shortRes.result.structuredContent.name, 'mcp.b.only_on_b');
    assert.equal(listCounts.b, 1, 'short unprefixed name must fall back to global catalog');

    // 5. Shared short unprefixed name ("ping" on both a and b): reports ambiguous tool name.
    const ambigRes = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'describe_tool', arguments: { name: 'ping' } },
    });
    assert.equal(ambigRes.result.isError, true);
    assert.match(ambigRes.result.content[0].text, /ambiguous tool name "ping"/);
    assert.match(ambigRes.result.content[0].text, /mcp\.a\.ping/);
    assert.match(ambigRes.result.content[0].text, /mcp\.b\.ping/);
  } finally {
    disp.close();
  }
});

test('Session 2 (E2E): --serve-mcp --catalog-limit 0 list_tools(a) and describe_tool(mcp.a.*) never spawn hanging server b', { timeout: 60000 }, async () => {
  const dir = makeTempDir();
  try {
    const hangServer = writeHangingMockServer(dir);
    const hangLog = join(dir, 'hang-spawns.log');
    const aCounter = join(dir, 'a-calls.log');

    await withMcpServer(
      [
        '--catalog-limit', '0',
        '--mcp', `a=${process.execPath} "${CACHE_MOCK}"`,
        '--mcp', `b=${process.execPath} "${hangServer}"`,
      ],
      { CACHE_MOCK_COUNT_FILE: aCounter, HANG_SPAWN_LOG: hangLog },
      async (rpc) => {
        const listed = await rpc(2, 'tools/call', { name: 'list_tools', arguments: { filter: 'mcp.a' } });
        const listedNames = listed.result.structuredContent.tools.map((t) => t.name);
        assert.ok(listedNames.includes('mcp.a.read_item'));
        assert.equal(spawnCount(hangLog), 0, 'list_tools(mcp.a) must never spawn b');

        const described = await rpc(3, 'tools/call', { name: 'describe_tool', arguments: { name: 'mcp.a.read_item' } });
        assert.equal(described.result.structuredContent.name, 'mcp.a.read_item');
        assert.equal(spawnCount(hangLog), 0, 'describe_tool(mcp.a.read_item) must never spawn b');
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Session 2 (Gate S1): mid-flight notifications/tools/list_changed retries only alias a (max 1 retry) and FAILURE_BACKOFF_MS is isolated per alias', async () => {
  // Part 1: mid-flight list_changed during attempt 1 triggers 1 bounded retry for a and picks up fresh catalog; b stays at 0.
  const staleTools = [
    { name: 'mcp.a.old_tool', rawName: 'old_tool', description: 'stale', params: [], annotations: { readOnlyHint: true } },
  ];
  const freshTools = [
    { name: 'mcp.a.fresh_tool', rawName: 'fresh_tool', description: 'fresh', params: [], annotations: { readOnlyHint: true } },
  ];
  let bridgeRef = null;
  const { bridge, listCounts } = makeFakeBridge({
    aTools: staleTools,
    bFail: true,
    onList: async (alias, count) => {
      if (alias === 'a' && count === 1) {
        bridgeRef.setATools(freshTools);
        bridgeRef.emitListChanged('a');
      }
    },
  });
  bridgeRef = bridge;

  const registry = createRegistry({ plugins: [], mcpBridge: bridge });
  const disp = createDispatcher({
    version: '2.4.0-test',
    registry,
    mcpBridge: bridge,
    catalogLimit: 0,
    stderrWrite: () => {},
  });

  try {
    await disp.handleMessage({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });

    const resA = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_tools', arguments: { filter: 'mcp.a' } },
    });
    assert.deepEqual(resA.result.structuredContent.tools.map((t) => t.name), ['mcp.a.fresh_tool']);
    assert.equal(listCounts.a, 2, 'mid-flight list_changed should trigger exactly 1 retry for a');
    assert.equal(listCounts.b, 0, 'mid-flight list_changed on a must never wake b');

    // Part 2: b fails and enters FAILURE_BACKOFF_MS; immediate retry on b stays in backoff, while a stays unaffected.
    const resB1 = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'list_tools', arguments: { filter: 'b' } },
    });
    assert.deepEqual(resB1.result.structuredContent.unavailable, ['b']);
    assert.equal(resB1.result.structuredContent.unavailableReasons?.b, 'upstream b list failed');
    assert.equal(listCounts.b, 1);

    const resB2 = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'list_tools', arguments: { filter: 'b' } },
    });
    assert.deepEqual(resB2.result.structuredContent.unavailable, ['b']);
    assert.equal(resB2.result.structuredContent.unavailableReasons?.b, 'upstream b list failed');
    assert.equal(listCounts.b, 1, 'b must stay in FAILURE_BACKOFF_MS on immediate retry');

    // describe_tool on unavailable alias b reports upstream unavailability (not unknown tool) and respects backoff.
    const descB = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 30,
      method: 'tools/call',
      params: { name: 'describe_tool', arguments: { name: 'mcp.b.ping' } },
    });
    assert.equal(descB.result.isError, true);
    assert.match(descB.result.content[0].text, /upstream MCP server "b" is unavailable.*upstream b list failed/);
    assert.equal(listCounts.b, 1, 'describe_tool on backed-off alias b must not bypass FAILURE_BACKOFF_MS');

    // run_code calling mcp.b.ping while b is in backoff fails closed (DESTRUCTIVE_POLICY_UNVERIFIED).
    const runB = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 31,
      method: 'tools/call',
      params: { name: 'run_code', arguments: { code: 'return await tools.mcp.b.ping({});' } },
    });
    const runBEnv = JSON.parse(runB.result.content[0].text);
    assert.equal(runBEnv.ok, false);
    assert.equal(runBEnv.error?.code, 'DESTRUCTIVE_POLICY_UNVERIFIED');
    assert.equal(listCounts.b, 1, 'run_code on backed-off alias b must stay fail-closed without re-listing');

    // a is unaffected by b's backoff (no unavailable leaked into filter: "a").
    bridge.emitListChanged('a');
    const resA2 = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'list_tools', arguments: { filter: 'a' } },
    });
    assert.deepEqual(resA2.result.structuredContent.tools.map((t) => t.name), ['mcp.a.fresh_tool']);
    assert.equal(resA2.result.structuredContent.unavailable, undefined);
    assert.equal(listCounts.a, 3, 'a must still be able to refresh while b is in backoff');
    assert.equal(listCounts.b, 1);
  } finally {
    disp.close();
  }

  // Part 3: bounded retry cap (max 1 retry = 2 total attempts) even if list_changed fires on every attempt.
  let stormBridgeRef = null;
  const { bridge: stormBridge, listCounts: stormCounts } = makeFakeBridge({
    aTools: staleTools,
    onList: async (alias) => {
      if (alias === 'a') stormBridgeRef.emitListChanged('a');
    },
  });
  stormBridgeRef = stormBridge;
  const stormDisp = createDispatcher({
    version: '2.4.0-test',
    registry: createRegistry({ plugins: [], mcpBridge: stormBridge }),
    mcpBridge: stormBridge,
    catalogLimit: 0,
    stderrWrite: () => {},
  });
  try {
    await stormDisp.handleMessage({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });
    const stormRes = await stormDisp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_tools', arguments: { filter: 'a' } },
    });
    assert.equal(stormCounts.a, 2, 'refreshAlias must cap mid-flight retries at 2 total attempts');
    assert.equal(stormCounts.b, 0);
    assert.deepEqual(stormRes.result.structuredContent.tools, [], 'stale tools must not be cached when every attempt is invalidated mid-flight');
  } finally {
    stormDisp.close();
  }
});

test('Session 2 (Gate S1): real createMcpBridge clears knownAnnotations and disables cacheability when listTools(a) fails after a previous success', { timeout: 30000 }, async () => {
  const dir = makeTempDir();
  try {
    const serverFile = join(dir, 'flaky-list-mcp-server.mjs');
    const failFlag = join(dir, 'fail-list.flag');
    const script = [
      "import { existsSync } from 'node:fs';",
      "import { createInterface } from 'node:readline';",
      `const failFlag = ${JSON.stringify(failFlag)};`,
      'let callSeq = 0;',
      'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.id === undefined) return;',
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "flaky", version: "1.0.0" } } }) + "\\n");',
      '    return;',
      '  }',
      '  if (msg.method === "tools/list") {',
      '    if (existsSync(failFlag)) {',
      '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "simulated list failure" } }) + "\\n");',
      '      return;',
      '    }',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "read_item", description: "read", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] } }) + "\\n");',
      '    return;',
      '  }',
      '  if (msg.method === "tools/call") {',
      '    callSeq += 1;',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ seq: callSeq }) }] } }) + "\\n");',
      '  }',
      '});',
    ].join('\n');
    writeFileSync(serverFile, script, 'utf8');

    const cacheDir = join(dir, 'cache');
    const cache = createCallCache({ dir: cacheDir });
    let bridge = null;
    const callCache = {
      key: (alias, tool, callArgs) => cache.key(alias, tool, callArgs),
      get: (key, getOpts) => cache.get(key, getOpts),
      set: (key, value) => cache.set(key, value),
      isCacheable: (fullName) => isReadOnlyAnnotations(bridge?.annotationsFor(fullName)),
    };
    bridge = createMcpBridge(
      { a: { command: process.execPath, args: [serverFile] } },
      { callCache },
    );

    try {
      // 1. Initial successful listing populates knownAnnotations and enables caching.
      const listed = await bridge.listTools('a');
      assert.equal(listed.length, 1);
      assert.deepEqual(bridge.annotationsFor('mcp.a.read_item'), { readOnlyHint: true });
      assert.equal(bridge.countReadOnlyTools(), 1);
      assert.equal(callCache.isCacheable('mcp.a.read_item'), true);

      const first = await bridge.namespace.a.read_item({ id: 1 });
      const cached = await bridge.namespace.a.read_item({ id: 1 });
      assert.deepEqual(first, { seq: 1 });
      assert.deepEqual(cached, { seq: 1 }, 'second call should hit cache while annotations are verified');

      // 2. Subsequent failed listTools('a') clears knownAnnotations and disables cacheability.
      writeFileSync(failFlag, '1', 'utf8');
      await assert.rejects(() => bridge.listTools('a'), /simulated list failure/);
      assert.equal(bridge.annotationsFor('mcp.a.read_item'), undefined, 'knownAnnotations for alias a must be cleared');
      assert.equal(bridge.countReadOnlyTools(), 0, 'countReadOnlyTools must drop to 0 after failed listing');
      assert.equal(callCache.isCacheable('mcp.a.read_item'), false, 'isCacheable must be false after failed listing');

      const uncached = await bridge.namespace.a.read_item({ id: 1 });
      assert.deepEqual(uncached, { seq: 2 }, 'call must bypass cache once annotations are cleared');
    } finally {
      await bridge.closeAll();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Session 2 (Gate S1): mcpAliasOf handles valid and malformed tool names', () => {
  assert.equal(mcpAliasOf('mcp.a.ping'), 'a');
  assert.equal(mcpAliasOf('mcp.a.nested.tool'), 'a');
  assert.equal(mcpAliasOf('mcp.'), null);
  assert.equal(mcpAliasOf('mcp..foo'), null);
  assert.equal(mcpAliasOf('mcp.foo'), 'foo');
  assert.equal(mcpAliasOf('gh.search'), null);
  assert.equal(mcpAliasOf(''), null);
});

// ---------------------------------------------------------------------------
// Session 3 regression tests: concurrency hardening, stdio/HTTP backoff
// isolation, fail-closed list_changed storm, and optional search_tools alias
// ---------------------------------------------------------------------------

test('Session 3: 10 concurrent mcp.a.* calls + mid-flight notifications/tools/list_changed deduplicate in aliasCatalogInFlight and never wake b', async () => {
  const staleTools = [
    { name: 'mcp.a.ping', rawName: 'ping', description: 'stale ping', params: [], annotations: { readOnlyHint: true } },
  ];
  const freshTools = [
    { name: 'mcp.a.ping', rawName: 'ping', description: 'fresh ping', params: [], annotations: { readOnlyHint: true } },
    { name: 'mcp.a.fresh_tool', rawName: 'fresh_tool', description: 'fresh tool', params: [], annotations: { readOnlyHint: true } },
  ];

  // Part 1: Promise.all of 10 concurrent calls inside run_code + list_changed mid-flight during attempt 1.
  let bridgeRef = null;
  const { bridge, listCounts, callCounts } = makeFakeBridge({
    aTools: staleTools,
    onList: async (alias, count) => {
      if (alias === 'a' && count === 1) {
        await new Promise((r) => setTimeout(r, 25));
        bridgeRef.setATools(freshTools);
        bridgeRef.emitListChanged('a');
      }
    },
  });
  bridgeRef = bridge;
  const disp = createDispatcher({
    version: '2.5.0-test',
    registry: createRegistry({ plugins: [], mcpBridge: bridge }),
    mcpBridge: bridge,
    catalogLimit: 0,
    policy: 'readonly',
    stderrWrite: () => {},
  });

  try {
    await disp.handleMessage({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });

    const runRes = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'run_code',
        arguments: {
          code: 'return await Promise.all(Array.from({ length: 10 }, (_, i) => tools.mcp.a.ping({ i })));',
        },
      },
    });
    const env = JSON.parse(runRes.result.content[0].text);
    assert.equal(env.ok, true);
    assert.equal(env.result.length, 10);
    assert.equal(callCounts.a, 10);
    assert.equal(listCounts.a, 2, '10 concurrent calls must deduplicate into 1 initial list + 1 mid-flight revalidation');
    assert.equal(listCounts.b, 0, 'b must never be touched');

    // Part 2: 10 concurrent external JSON-RPC list_tools/describe_tool calls on a + mid-flight list_changed.
    const v3Tools = [
      { name: 'mcp.a.ping', rawName: 'ping', description: 'v3 ping', params: [], annotations: { readOnlyHint: true } },
      { name: 'mcp.a.v3_tool', rawName: 'v3_tool', description: 'v3 tool', params: [], annotations: { readOnlyHint: true } },
    ];
    let secondWaveTriggered = false;
    const origListTools = bridge.listTools.bind(bridge);
    bridge.listTools = async (alias) => {
      if (alias === 'a' && !secondWaveTriggered) {
        secondWaveTriggered = true;
        const p = origListTools(alias);
        await new Promise((r) => setTimeout(r, 25));
        bridge.setATools(v3Tools);
        bridge.emitListChanged('a');
        return p;
      }
      return origListTools(alias);
    };
    bridge.emitListChanged('a');

    const concurrent = await Promise.all(
      Array.from({ length: 10 }, (_, i) => disp.handleMessage({
        jsonrpc: '2.0',
        id: 100 + i,
        method: 'tools/call',
        params: i % 2 === 0
          ? { name: 'list_tools', arguments: { filter: 'mcp.a' } }
          : { name: 'describe_tool', arguments: { name: 'mcp.a.v3_tool' } },
      })),
    );
    for (let i = 0; i < concurrent.length; i += 1) {
      if (i % 2 === 0) {
        const names = concurrent[i].result.structuredContent.tools.map((t) => t.name);
        assert.deepEqual(names, ['mcp.a.ping', 'mcp.a.v3_tool']);
      } else {
        assert.equal(concurrent[i].result.structuredContent.name, 'mcp.a.v3_tool');
      }
    }
    assert.equal(listCounts.a, 4, 'second wave of 10 concurrent RPCs must also deduplicate into 2 list calls');
    assert.equal(listCounts.b, 0, 'b must still remain at 0 spawns');
  } finally {
    disp.close();
  }
});

test('Session 3: mid-flight list_changed storm fails closed in run_code (default & readonly) without waking b', async () => {
  const aTools = [
    { name: 'mcp.a.ping', rawName: 'ping', description: 'ping', params: [], annotations: { destructiveHint: true } },
  ];
  for (const policyMode of ['default', 'readonly']) {
    let stormRef = null;
    const { bridge, listCounts, callCounts } = makeFakeBridge({
      aTools,
      onList: async (alias) => {
        if (alias === 'a') stormRef.emitListChanged('a');
      },
    });
    stormRef = bridge;
    const disp = createDispatcher({
      version: '2.5.0-test',
      registry: createRegistry({ plugins: [], mcpBridge: bridge }),
      mcpBridge: bridge,
      catalogLimit: 0,
      policy: policyMode,
      stderrWrite: () => {},
    });
    try {
      await disp.handleMessage({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
      });
      const res = await disp.handleMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'run_code', arguments: { code: 'return await tools.mcp.a.ping({});' } },
      });
      const env = JSON.parse(res.result.content[0].text);
      assert.equal(env.ok, false, `storm must fail closed in ${policyMode}`);
      const expectedCode = policyMode === 'readonly' ? READONLY_POLICY_BLOCKED : DESTRUCTIVE_POLICY_UNVERIFIED;
      assert.equal(env.error.code, expectedCode);
      assert.equal(callCounts.a, 0, 'tool must never execute when catalog verification was invalidated');
      assert.equal(listCounts.a, 2, 'bounded retry cap of 2 attempts');
      assert.equal(listCounts.b, 0, 'b must never be touched');
    } finally {
      disp.close();
    }
  }
});

test('Session 3: search_tools optional alias parameter scopes lazily without waking b and preserves global contract', async () => {
  const aTools = [
    { name: 'mcp.a.ping', rawName: 'ping', description: 'ping server a', params: [], annotations: { readOnlyHint: true } },
    { name: 'mcp.a.read_doc', rawName: 'read_doc', description: 'read document on a', params: [], annotations: { readOnlyHint: true } },
  ];
  const bTools = [
    { name: 'mcp.b.ping', rawName: 'ping', description: 'ping server b', params: [], annotations: { readOnlyHint: true } },
  ];
  const { bridge, listCounts } = makeFakeBridge({ aTools, bTools });
  const registry = createRegistry({ plugins: ['gh'], mcpBridge: bridge });
  const disp = createDispatcher({
    version: '2.5.0-test',
    registry,
    mcpBridge: bridge,
    catalogLimit: 0,
    stderrWrite: () => {},
  });

  try {
    await disp.handleMessage({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });

    // 1. Scoped search with alias: "a" and alias: "mcp.a" -> only mcp.a.* tools, 0 spawns of b.
    for (const [idx, aliasArg] of ['a', 'mcp.a'].entries()) {
      const res = await disp.handleMessage({
        jsonrpc: '2.0',
        id: idx + 1,
        method: 'tools/call',
        params: { name: 'search_tools', arguments: { query: 'ping', alias: aliasArg } },
      });
      assert.equal(res.result.isError, undefined);
      const st = res.result.structuredContent;
      assert.equal(st.alias, 'a');
      assert.deepEqual(st.tools.map((t) => t.name), ['mcp.a.ping', 'mcp.a.read_doc']);
      assert.equal(listCounts.b, 0, `search_tools with alias=${aliasArg} must never wake b`);
    }
    assert.equal(listCounts.a, 1);

    // 2. Invalid/unknown alias -> actionable error, 0 spawns of b.
    const badAlias = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'search_tools', arguments: { query: 'ping', alias: '   ' } },
    });
    assert.equal(badAlias.result.isError, true);
    assert.match(badAlias.result.content[0].text, /alias must be a non-empty string/);

    const unknownAlias = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'search_tools', arguments: { query: 'ping', alias: 'ghost' } },
    });
    assert.equal(unknownAlias.result.isError, true);
    assert.match(unknownAlias.result.content[0].text, /unknown MCP alias "ghost".*available: a, b/);
    assert.equal(listCounts.b, 0);

    // 3. Global search (no alias) preserves existing behavior and queries b too.
    const globalRes = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'search_tools', arguments: { query: 'ping' } },
    });
    const globalSt = globalRes.result.structuredContent;
    assert.equal('alias' in globalSt, false);
    assert.ok(globalSt.tools.some((t) => t.name === 'mcp.a.ping'));
    assert.ok(globalSt.tools.some((t) => t.name === 'mcp.b.ping'));
    assert.equal(listCounts.b, 1);
  } finally {
    disp.close();
  }
});

test('Session 3 (E2E stdio): FAILURE_BACKOFF_MS on failing b never blocks or degrades a, list_tools(a), or search_tools(alias: a)', { timeout: 60000 }, async () => {
  const dir = makeTempDir();
  try {
    const failServer = writeFailingListMockServer(dir);
    const failLog = join(dir, 'fail-b-list.log');
    const aCounter = join(dir, 'a-calls.log');

    await withMcpServer(
      [
        '--catalog-limit', '0',
        '--mcp', `a=${process.execPath} "${CACHE_MOCK}"`,
        '--mcp', `b=${process.execPath} "${failServer}"`,
      ],
      { CACHE_MOCK_COUNT_FILE: aCounter, FAIL_LIST_LOG: failLog },
      async (rpc) => {
        // 1. Trigger b failure -> enters FAILURE_BACKOFF_MS.
        const b1 = await rpc(2, 'tools/call', { name: 'list_tools', arguments: { filter: 'b' } });
        assert.deepEqual(b1.result.structuredContent.unavailable, ['b']);
        assert.equal(spawnCount(failLog), 1);

        // 2. Immediate retry on b stays in backoff (still 1 list attempt).
        const b2 = await rpc(3, 'tools/call', { name: 'list_tools', arguments: { filter: 'b' } });
        assert.deepEqual(b2.result.structuredContent.unavailable, ['b']);
        assert.equal(spawnCount(failLog), 1, 'b must stay in FAILURE_BACKOFF_MS');

        // 3. list_tools({ filter: "a" }) succeeds with no unavailable leakage.
        const aList = await rpc(4, 'tools/call', { name: 'list_tools', arguments: { filter: 'a' } });
        assert.ok(aList.result.structuredContent.tools.some((t) => t.name === 'mcp.a.read_item'));
        assert.equal(aList.result.structuredContent.unavailable, undefined);
        assert.equal(spawnCount(failLog), 1);

        // 4. search_tools({ query: "read", alias: "a" }) succeeds without touching b.
        const aSearch = await rpc(5, 'tools/call', { name: 'search_tools', arguments: { query: 'read', alias: 'a' } });
        assert.equal(aSearch.result.structuredContent.alias, 'a');
        assert.ok(aSearch.result.structuredContent.tools.some((t) => t.name === 'mcp.a.read_item'));
        assert.equal(spawnCount(failLog), 1);

        // 5. search_tools({ query: "ping", alias: "b" }) reports b unavailable and respects backoff.
        const bSearch = await rpc(6, 'tools/call', { name: 'search_tools', arguments: { query: 'ping', alias: 'b' } });
        assert.deepEqual(bSearch.result.structuredContent.unavailable, ['b']);
        assert.equal(spawnCount(failLog), 1);

        // 6. run_code calling 10 concurrent mcp.a.read_item calls succeeds cleanly while b is in backoff.
        const aRun = await rpc(7, 'tools/call', {
          name: 'run_code',
          arguments: {
            code: 'return await Promise.all(Array.from({ length: 10 }, (_, id) => tools.mcp.a.read_item({ id })));',
          },
        });
        const env = JSON.parse(aRun.result.content[0].text);
        assert.equal(env.ok, true);
        assert.equal(env.result.length, 10);
        assert.equal(spawnCount(failLog), 1);
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Session 3 (E2E HTTP): FAILURE_BACKOFF_MS on failing b never blocks a, list_tools(a), search_tools(alias: a), or 10 concurrent calls', { timeout: 60000 }, async () => {
  const dir = makeTempDir();
  const spillDir = join(dir, 'spills');
  const failServer = writeFailingListMockServer(dir);
  const failLog = join(dir, 'fail-b-http.log');
  const aCounter = join(dir, 'a-http-calls.log');

  const srv = startHttpServer(
    [
      '--catalog-limit', '0',
      '--spill-dir', spillDir,
      '--mcp', `a="${process.execPath}" "${CACHE_MOCK}"`,
      '--mcp', `b="${process.execPath}" "${failServer}"`,
    ],
    { CACHE_MOCK_COUNT_FILE: aCounter, FAIL_LIST_LOG: failLog },
  );

  try {
    const { url } = await srv.ready;
    const init = await postHttpRpc(url, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });
    assert.equal(init.status, 200);
    const sid = init.headers.get('mcp-session-id');
    assert.ok(sid);
    const H = { 'Mcp-Session-Id': sid };
    await postHttpRpc(url, { jsonrpc: '2.0', method: 'notifications/initialized' }, H);

    // 1. Trigger b failure over HTTP -> enters FAILURE_BACKOFF_MS.
    const b1 = await postHttpRpc(url, {
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_tools', arguments: { filter: 'b' } },
    }, H);
    assert.equal(b1.status, 200);
    assert.deepEqual(b1.json.result.structuredContent.unavailable, ['b']);
    assert.equal(spawnCount(failLog), 1);

    // 2. Immediate retry on b stays in backoff.
    const b2 = await postHttpRpc(url, {
      jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_tools', arguments: { filter: 'b' } },
    }, H);
    assert.deepEqual(b2.json.result.structuredContent.unavailable, ['b']);
    assert.equal(spawnCount(failLog), 1, 'HTTP b must stay in FAILURE_BACKOFF_MS');

    // 3. list_tools({ filter: "a" }) succeeds with no unavailable leakage.
    const aList = await postHttpRpc(url, {
      jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_tools', arguments: { filter: 'a' } },
    }, H);
    assert.ok(aList.json.result.structuredContent.tools.some((t) => t.name === 'mcp.a.read_item'));
    assert.equal(aList.json.result.structuredContent.unavailable, undefined);
    assert.equal(spawnCount(failLog), 1);

    // 4. search_tools({ query: "read", alias: "a" }) succeeds over HTTP.
    const aSearch = await postHttpRpc(url, {
      jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'search_tools', arguments: { query: 'read', alias: 'a' } },
    }, H);
    assert.equal(aSearch.json.result.structuredContent.alias, 'a');
    assert.ok(aSearch.json.result.structuredContent.tools.some((t) => t.name === 'mcp.a.read_item'));
    assert.equal(spawnCount(failLog), 1);

    // 5. 10 concurrent mcp.a.read_item calls inside run_code over HTTP succeed cleanly.
    const aRun = await postHttpRpc(url, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'run_code',
        arguments: {
          code: 'return await Promise.all(Array.from({ length: 10 }, (_, id) => tools.mcp.a.read_item({ id })));',
        },
      },
    }, H);
    const env = JSON.parse(aRun.json.result.content[0].text);
    assert.equal(env.ok, true);
    assert.equal(env.result.length, 10);
    assert.equal(spawnCount(failLog), 1);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
