import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHttpServer } from '../src/http-server.mjs';
import { createDispatcher } from '../src/mcp-server.mjs';
import { createRegistry, NOT_AVAILABLE } from '../src/tools.mjs';

function makeTmpDir(prefix = 'mcm-r24-gw-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function initDispatcher(dispatcher) {
  await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
  });
}

test('HTTP gateway: --http-token auto enforces Bearer auth and returns 401 when missing/wrong', async () => {
  const outDir = makeTmpDir();
  let handle = null;
  try {
    handle = await startHttpServer({
      host: '127.0.0.1',
      port: 0,
      authToken: 'auto',
      version: '0.0.0',
      registry: createRegistry({ plugins: [] }),
      outDir,
      stderrWrite: () => {},
    });
    assert.ok(typeof handle.token === 'string' && handle.token.length >= 32);

    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
    });
    const unauth = await fetch(handle.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers.get('www-authenticate'), 'Bearer');

    const wrong = await fetch(handle.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token' },
      body,
    });
    assert.equal(wrong.status, 401);

    const okRes = await fetch(handle.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${handle.token}` },
      body,
    });
    assert.equal(okRes.status, 200);
    const json = await okRes.json();
    assert.equal(json.result.protocolVersion, '2025-06-18');
  } finally {
    await handle?.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('HTTP gateway: lockFile creates 0600 PID/token lock, blocks live duplicate, recovers stale lock, and cleans up', async () => {
  const outDir = makeTmpDir();
  const lockPath = join(outDir, 'gateway.lock');
  let handle = null;
  try {
    handle = await startHttpServer({
      host: '127.0.0.1',
      port: 0,
      authToken: 'auto',
      lockFile: lockPath,
      version: '0.0.0',
      registry: createRegistry({ plugins: [] }),
      outDir,
      stderrWrite: () => {},
    });
    assert.equal(existsSync(lockPath), true);
    const lockData = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.equal(lockData.pid, process.pid);
    assert.equal(lockData.url, handle.url);
    assert.equal(lockData.token, handle.token);
    if (process.platform !== 'win32') {
      assert.equal(statSync(lockPath).mode & 0o777, 0o600);
    }

    // Second start while first is alive must fail with GATEWAY_ALREADY_RUNNING
    await assert.rejects(
      () => startHttpServer({
        host: '127.0.0.1',
        port: 0,
        lockFile: lockPath,
        version: '0.0.0',
        registry: createRegistry({ plugins: [] }),
        outDir,
        stderrWrite: () => {},
      }),
      (err) => err?.code === 'GATEWAY_ALREADY_RUNNING',
    );

    await handle.close();
    handle = null;
    assert.equal(existsSync(lockPath), false, 'lock file must be removed on close()');

    // Stale PID recovery
    writeFileSync(lockPath, JSON.stringify({ pid: 99999999, url: 'http://127.0.0.1:1/mcp' }));
    handle = await startHttpServer({
      host: '127.0.0.1',
      port: 0,
      lockFile: lockPath,
      version: '0.0.0',
      registry: createRegistry({ plugins: [] }),
      outDir,
      stderrWrite: () => {},
    });
    const recovered = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.equal(recovered.pid, process.pid);
  } finally {
    await handle?.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('NOT_AVAILABLE: list_tools, search_tools, describe_tool, and run_code expose deterministic code', async () => {
  const outDir = makeTmpDir();
  try {
    const mcpBridge = {
      aliases: ['broken', 'secret'],
      annotationsFor: () => undefined,
      listTools: async () => { throw new Error('ECONNREFUSED down'); },
      call: async () => ({ ok: true }),
      closeAll: async () => {},
    };
    const dispatcher = createDispatcher({
      version: '0.0.0',
      registry: createRegistry({ plugins: [], mcpBridge }),
      mcpBridge,
      outDir,
      denyTools: ['mcp.secret.*'],
      catalogLimit: 0,
      stderrWrite: () => {},
    });
    await initDispatcher(dispatcher);

    const listRes = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_tools', arguments: {} },
    });
    assert.deepEqual(listRes.result.structuredContent.unavailable, ['broken']);
    assert.equal(listRes.result.structuredContent.unavailableCodes.broken, NOT_AVAILABLE);

    const searchRes = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'search_tools', arguments: { query: 'anything' } },
    });
    assert.equal(searchRes.result.structuredContent.unavailableCodes.broken, NOT_AVAILABLE);

    const describeRes = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'describe_tool', arguments: { name: 'mcp.broken.ping' } },
    });
    assert.equal(describeRes.result.isError, true);
    assert.equal(describeRes.result.structuredContent.ok, false);
    assert.equal(describeRes.result.structuredContent.error.code, NOT_AVAILABLE);
    assert.equal(describeRes.result.structuredContent.error.alias, 'broken');

    // Precedence check: denied alias stays TOOL_DENIED, unknown alias stays UNKNOWN_MCP_ALIAS
    const deniedRes = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'run_code', arguments: { code: "return await callTool('mcp.secret.dump', {});" } },
    });
    assert.equal(deniedRes.result.structuredContent.error.code, 'TOOL_DENIED');

    const unknownRes = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'run_code', arguments: { code: "return await callTool('mcp.missing.ping', {});" } },
    });
    assert.equal(unknownRes.result.structuredContent.error.code, 'UNKNOWN_MCP_ALIAS');

    // When allowDestructive is true (policy does not block unverified), backoff throws NOT_AVAILABLE
    const openDispatcher = createDispatcher({
      version: '0.0.0',
      registry: createRegistry({ plugins: [], mcpBridge }),
      mcpBridge,
      outDir,
      allowDestructive: true,
      catalogLimit: 0,
      stderrWrite: () => {},
    });
    await initDispatcher(openDispatcher);
    const runRes = await openDispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'run_code', arguments: { code: "return await callTool('mcp.broken.ping', {});" } },
    });
    assert.equal(runRes.result.structuredContent.ok, false);
    assert.equal(runRes.result.structuredContent.error.code, NOT_AVAILABLE);

    openDispatcher.close('test');
    dispatcher.close('test');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
