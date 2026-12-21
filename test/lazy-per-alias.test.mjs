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
      listCounts[alias] = (listCounts[alias] ?? 0) + 1;
      if (typeof onList === 'function') await onList(alias, listCounts[alias]);
      if (alias === 'b') {
        if (currentBFail) {
          clearAlias('b');
          throw new Error('upstream b list failed');
        }
        if (bTools === null) {
          throw new Error('server b must never be queried');
        }
        clearAlias('b');
        for (const t of bTools) {
          knownAnnotations.set(t.name, t.annotations ?? null);
        }
        return bTools;
      }
      if (currentAFail) {
        clearAlias('a');
        throw new Error('upstream a list failed');
      }
      clearAlias('a');
      for (const t of currentATools) {
        knownAnnotations.set(t.name, t.annotations ?? null);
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

      const listed = await rpc(2, 'tools/call', { name: 'list_tools', arguments: { filter: 'mcp.a' } });
      const listedNames = listed.result.structuredContent.tools.map((t) => t.name);
      assert.ok(listedNames.includes('mcp.a.read_item'));
      assert.equal(spawnCount(hangLog), 0, 'list_tools(mcp.a) must never spawn b');

      const described = await rpc(3, 'tools/call', { name: 'describe_tool', arguments: { name: 'mcp.a.read_item' } });
      assert.equal(described.result.structuredContent.name, 'mcp.a.read_item');
      assert.equal(spawnCount(hangLog), 0, 'describe_tool(mcp.a.read_item) must never spawn b');
    } finally {
      if (!child.killed) child.kill();
    }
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
