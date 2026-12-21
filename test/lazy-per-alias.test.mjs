// Session 1 regression tests: lazy per-alias catalog, fail-closed policy, and --cache isolation.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { runProgram } from '../src/lib.mjs';
import { createDispatcher } from '../src/mcp-server.mjs';
import { DESTRUCTIVE_POLICY_UNVERIFIED, READONLY_POLICY_BLOCKED } from '../src/policy.mjs';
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

function makeFakeBridge({ aTools, aFail = false, onList }) {
  const knownAnnotations = new Map();
  const listeners = new Set();
  const listCounts = { a: 0, b: 0 };
  const callCounts = { a: 0, b: 0 };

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
    async listTools(alias) {
      listCounts[alias] = (listCounts[alias] ?? 0) + 1;
      if (typeof onList === 'function') await onList(alias, listCounts[alias]);
      if (alias === 'b') {
        throw new Error('server b must never be queried');
      }
      if (aFail) {
        clearAlias('a');
        throw new Error('upstream a list failed');
      }
      clearAlias('a');
      for (const t of aTools) {
        knownAnnotations.set(t.name, t.annotations ?? null);
      }
      return aTools;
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
    const child = spawn(
      process.execPath,
      [
        RUNNER, '--serve-mcp', '--catalog-limit', '0',
        '--mcp', `a=${process.execPath} "${CACHE_MOCK}"`,
        '--mcp', `b=${process.execPath} "${hangServer}"`,
      ],
      {
        env: { ...process.env, CACHE_MOCK_COUNT_FILE: aCounter, HANG_SPAWN_LOG: hangLog },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    try {
      const pending = new Map();
      let buf = '';
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          const resolver = pending.get(msg.id);
          if (resolver) {
            pending.delete(msg.id);
            resolver(msg);
          }
        }
      });
      const rpc = (id, method, params) => new Promise((res) => {
        pending.set(id, res);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

      await rpc(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
      const r1 = await rpc(2, 'tools/call', {
        name: 'run_code',
        arguments: { code: 'return await tools.mcp.a.read_item({ id: 9 });' },
      });
      const env = JSON.parse(r1.result.content[0].text);
      assert.equal(env.ok, true);
      assert.deepEqual(env.result, { tool: 'read_item', args: { id: 9 }, seq: 3 });
      assert.equal(spawnCount(hangLog), 0, 'MCP server must never spawn server b');
    } finally {
      if (!child.killed) child.kill();
    }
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
    const child = spawn(
      process.execPath,
      [
        RUNNER, '--serve-mcp', '--catalog-limit', '0',
        '--mcp', `a=${process.execPath} "${CACHE_MOCK}"`,
        '--mcp', `b=${process.execPath} "${hangServer}"`,
        '--cache', cacheDir,
      ],
      {
        env: { ...process.env, CACHE_MOCK_COUNT_FILE: aCounter, HANG_SPAWN_LOG: hangLog },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    try {
      const pending = new Map();
      let buf = '';
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          const resolver = pending.get(msg.id);
          if (resolver) {
            pending.delete(msg.id);
            resolver(msg);
          }
        }
      });
      const rpc = (id, method, params) => new Promise((res) => {
        pending.set(id, res);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

      await rpc(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
      const m1 = await rpc(2, 'tools/call', {
        name: 'run_code',
        arguments: { code: 'return await tools.mcp.a.read_item({ id: 99 });' },
      });
      const e1 = JSON.parse(m1.result.content[0].text);
      assert.equal(e1.ok, true);
      assert.deepEqual(e1.stats.cache, { hits: 0, misses: 1, cacheableTools: 1 });
      assert.equal(spawnCount(hangLog), 0, 'MCP server --cache run 1 must not spawn b');

      const m2 = await rpc(3, 'tools/call', {
        name: 'run_code',
        arguments: { code: 'return await tools.mcp.a.read_item({ id: 99 });' },
      });
      const e2 = JSON.parse(m2.result.content[0].text);
      assert.equal(e2.ok, true);
      assert.equal(e2.stats.cache.hits, 1);
      assert.equal(e2.stats.cache.misses, 0);
      assert.deepEqual(e2.result, e1.result);
      assert.equal(spawnCount(hangLog), 0, 'MCP server --cache run 2 must not spawn b');
    } finally {
      if (!child.killed) child.kill();
    }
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
