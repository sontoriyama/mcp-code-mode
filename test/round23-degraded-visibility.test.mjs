import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfigFile } from '../src/config.mjs';
import { formatBoundedEnvelope } from '../src/executor.mjs';
import { createDispatcher } from '../src/mcp-server.mjs';
import { startHttpServer } from '../src/http-server.mjs';
import { loadDeclarativePacks } from '../src/pack-loader.mjs';
import { projectDeclarativeProfile } from '../src/project.mjs';
import { assertKnownMcpAlias, createRegistry } from '../src/tools.mjs';

function makeTmpDir(prefix = 'mcm-r23-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeRegistry(mcpBridge = undefined) {
  return createRegistry({ plugins: ['gh'], mcpBridge });
}

async function initDispatcher(dispatcher) {
  await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
  });
}

test('Hueco 1: unknown MCP alias in callTool returns UNKNOWN_MCP_ALIAS with suggestion and keeps denied alias as TOOL_DENIED', async () => {
  const outDir = makeTmpDir();
  try {
    const mcpBridge = {
      aliases: ['engram', 'secret'],
      annotationsFor: () => undefined,
      listTools: async () => [],
      call: async () => ({ ok: true }),
      closeAll: async () => {},
    };
    const dispatcher = createDispatcher({
      version: '0.0.0',
      registry: makeRegistry(mcpBridge),
      mcpBridge,
      outDir,
      denyTools: ['mcp.secret.*'],
      catalogLimit: 0,
      stderrWrite: () => {},
    });
    await initDispatcher(dispatcher);

    const unknownRes = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'run_code',
        arguments: { code: "return await callTool('mcp.engrsm.search', {});" },
      },
    });
    const env = unknownRes.result.structuredContent;
    assert.equal(env.ok, false);
    assert.equal(env.error.code, 'UNKNOWN_MCP_ALIAS');
    assert.match(env.error.message, /engram/);
    assert.equal(env.error.message.includes('tools/list'), false);
    assert.equal(env.error.message.includes('secret'), false);

    const deniedRes = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'run_code',
        arguments: { code: "return await callTool('mcp.secret.read', {});" },
      },
    });
    const deniedEnv = deniedRes.result.structuredContent;
    assert.equal(deniedEnv.ok, false);
    assert.equal(deniedEnv.error.code, 'TOOL_DENIED');

    dispatcher.close('test');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('Hueco 2: --allow-tools violation returns code TOOL_DENIED for both callTool and tools.<ns>.<tool>', async () => {
  const outDir = makeTmpDir();
  try {
    const dispatcher = createDispatcher({
      version: '0.0.0',
      registry: makeRegistry(),
      outDir,
      allowTools: ['gh.prStatus'],
      catalogLimit: 0,
      stderrWrite: () => {},
    });
    await initDispatcher(dispatcher);

    const viaCallTool = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'run_code',
        arguments: { code: "return await callTool('gh.issueStatus', {});" },
      },
    });
    assert.equal(viaCallTool.result.structuredContent.error.code, 'TOOL_DENIED');
    assert.match(viaCallTool.result.structuredContent.error.message, /--allow-tools/);

    const viaDirect = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'run_code',
        arguments: { code: 'return await tools.gh.issueStatus({});' },
      },
    });
    assert.equal(viaDirect.result.structuredContent.error.code, 'TOOL_DENIED');
    assert.match(viaDirect.result.structuredContent.error.message, /--allow-tools/);

    dispatcher.close('test');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('Hueco 3: list_tools does not spawn fully denied servers and reports deniedServers / filteredByPolicy', async () => {
  const outDir = makeTmpDir();
  try {
    let secretSpawned = false;
    const mcpBridge = {
      aliases: ['secret', 'demo'],
      annotationsFor: () => ({ readOnlyHint: true }),
      listTools: async (alias) => {
        if (alias === 'secret') {
          secretSpawned = true;
          return [{ name: 'mcp.secret.dump', description: 'dump', params: [] }];
        }
        return [
          { name: 'mcp.demo.keep', description: 'keep', params: [] },
          { name: 'mcp.demo.drop', description: 'drop', params: [] },
        ];
      },
      call: async () => ({ ok: true }),
      closeAll: async () => {},
    };
    const dispatcher = createDispatcher({
      version: '0.0.0',
      registry: createRegistry({ plugins: [], mcpBridge }),
      mcpBridge,
      outDir,
      denyTools: ['mcp.secret.*', 'mcp.demo.drop'],
      catalogLimit: 0,
      stderrWrite: () => {},
    });
    await initDispatcher(dispatcher);

    const res = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_tools', arguments: {} },
    });
    const sc = res.result.structuredContent;
    assert.equal(secretSpawned, false, 'fully denied server must never be spawned');
    assert.deepEqual(sc.deniedServers, ['secret']);
    assert.equal(sc.filteredByPolicy, 1);
    assert.deepEqual(sc.tools.map((t) => t.name), ['mcp.demo.keep']);

    dispatcher.close('test');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('Hueco 4: list_tools honors --readonly-tools overrides when labeling policy flags', async () => {
  const outDir = makeTmpDir();
  try {
    const mcpBridge = {
      aliases: ['demo'],
      annotationsFor: () => ({}),
      listTools: async () => [{ name: 'mcp.demo.ping', description: 'ping', params: [] }],
      call: async () => ({ ok: true }),
      closeAll: async () => {},
    };
    const dispatcher = createDispatcher({
      version: '0.0.0',
      registry: createRegistry({ plugins: [], mcpBridge }),
      mcpBridge,
      outDir,
      policy: 'readonly',
      readOnlyTools: ['demo:ping'],
      catalogLimit: 0,
      stderrWrite: () => {},
    });
    await initDispatcher(dispatcher);

    const res = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_tools', arguments: {} },
    });
    const ping = res.result.structuredContent.tools.find((t) => t.name === 'mcp.demo.ping');
    assert.ok(ping, 'mcp.demo.ping should be listed');
    assert.notEqual(ping.policy, 'blocked');

    dispatcher.close('test');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('Hueco 5: global search_tools without alias reports unavailable upstreams and reasons', async () => {
  const outDir = makeTmpDir();
  try {
    const mcpBridge = {
      aliases: ['broken'],
      annotationsFor: () => undefined,
      listTools: async () => { throw new Error('ECONNREFUSED upstream down'); },
      call: async () => ({ ok: true }),
      closeAll: async () => {},
    };
    const dispatcher = createDispatcher({
      version: '0.0.0',
      registry: createRegistry({ plugins: [], mcpBridge }),
      mcpBridge,
      outDir,
      catalogLimit: 0,
      stderrWrite: () => {},
    });
    await initDispatcher(dispatcher);

    const res = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'search_tools', arguments: { query: 'anything' } },
    });
    const sc = res.result.structuredContent;
    assert.ok(sc, `expected structuredContent, got: ${JSON.stringify(res)}`);
    assert.deepEqual(sc.unavailable, ['broken']);
    assert.match(sc.unavailableReasons.broken, /ECONNREFUSED/);

    dispatcher.close('test');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('Hueco 6: startHttpServer forwards projectionProfiles to run_code dispatcher', async () => {
  const outDir = makeTmpDir();
  const handle = await startHttpServer({
    host: '127.0.0.1',
    port: 0,
    version: '0.0.0',
    registry: createRegistry({ plugins: [] }),
    outDir,
    catalogLimit: 0,
    projectionProfiles: [
      { name: 'trim', match: { keys: ['dropMe'] }, dropFields: ['dropMe'] },
    ],
    stderrWrite: () => {},
  });
  try {
    const init = await fetch(handle.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
      }),
    });
    const sid = init.headers.get('mcp-session-id');
    assert.ok(sid);

    const run = await fetch(handle.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'mcp-session-id': sid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'run_code',
          arguments: { code: "return { keep: 1, dropMe: 'secret-noise-'.repeat(6) };" },
        },
      }),
    });
    const json = await run.json();
    assert.deepEqual(json.result.structuredContent.result, { keep: 1, _projected: 'declarative:trim' });
  } finally {
    await handle.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('cmdc 1: UTF-8 BOM in config and pack JSON files parses cleanly', () => {
  const dir = makeTmpDir('mcm-bom-');
  try {
    const cfgPath = join(dir, 'codemode.config.json');
    const packPath = join(dir, 'bom-pack.json');
    writeFileSync(packPath, `\uFEFF${JSON.stringify({ schemaVersion: 1, name: 'bom-pack' })}`, 'utf8');
    writeFileSync(cfgPath, `\uFEFF${JSON.stringify({ schemaVersion: 1, compact: true, packs: ['./bom-pack.json'] })}`, 'utf8');

    const cfg = loadConfigFile(cfgPath, { scope: 'explicit', cwd: dir });
    assert.equal(cfg.exists, true);
    assert.equal(cfg.data.compact, true);
    const loaded = loadDeclarativePacks({ packPaths: cfg.packRequests, cwd: dir });
    assert.equal(loaded.packs.length, 1);
    assert.equal(loaded.packs[0].name, 'bom-pack');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cmdc 2: relative pack paths in config resolve against the config directory, not cwd', () => {
  const root = makeTmpDir('mcm-cfg-rel-');
  try {
    const cfgDir = join(root, 'cfg');
    const otherCwd = join(root, 'other');
    mkdirSync(cfgDir, { recursive: true });
    mkdirSync(otherCwd, { recursive: true });
    writeFileSync(join(cfgDir, 'local-pack.json'), JSON.stringify({ schemaVersion: 1, name: 'local-pack' }));
    const cfgPath = join(cfgDir, 'codemode.config.json');
    writeFileSync(cfgPath, JSON.stringify({ schemaVersion: 1, packs: ['./local-pack.json'] }));

    const cfg = loadConfigFile(cfgPath, { scope: 'explicit', cwd: otherCwd });
    const loaded = loadDeclarativePacks({ packPaths: cfg.packRequests, cwd: otherCwd });
    assert.equal(loaded.packs.length, 1);
    assert.equal(loaded.packs[0].name, 'local-pack');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cmdc 3: projectDeclarativeProfile does not apply when output would be larger than input', () => {
  const small = { a: 1, b: 2 };
  const res = projectDeclarativeProfile(small, {
    name: 'long-profile-name',
    keepFields: ['a'],
  });
  assert.equal(res.changed, false);
  assert.deepEqual(res.value, small);
  assert.equal('_projected' in res.value, false);
});

test('cmdc 4: formatBoundedEnvelope preserves projection metadata when truncated', () => {
  const projection = { kind: 'declarative', beforeChars: 5000, afterChars: 1200, foldedNodes: 10 };
  const outcome = {
    ok: true,
    maxChars: 320,
    maxBytes: null,
    text: 'x'.repeat(2000),
    spillPath: 'C:\\tmp\\spill.json',
    envelope: {
      ok: true,
      result: { data: 'x'.repeat(1800) },
      projection,
    },
  };
  const bounded = formatBoundedEnvelope(outcome, { compact: true });
  assert.equal(bounded.truncated, true);
  const parsed = JSON.parse(bounded.text);
  assert.deepEqual(parsed.projection, projection);
});

test('static registry tool named mcp.local.ping skips upstream alias validation', () => {
  assert.doesNotThrow(() => {
    assertKnownMcpAlias('mcp.local.ping', null, null, (name) => name === 'mcp.local.ping');
  });
});
