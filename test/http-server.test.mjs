import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { McpHttpClient } from '../src/mcp-http-client.mjs';

const RUNNER = resolve('src/run.mjs');
const MOCK = resolve('test/fixtures/mock-mcp-server.mjs');

function startHttp(extraArgs = []) {
  const spillDir = mkdtempSync(join(tmpdir(), 'mcm-http-'));
  const child = spawn(process.execPath, [
    RUNNER, '--serve-mcp', '--http', '--port', '0', '--spill-dir', spillDir,
    '--mcp', `mock="${process.execPath}" "${MOCK}"`, ...extraArgs,
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  const ready = new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`server did not start: ${stderr}`)), 15000);
    child.stderr.on('data', (d) => {
      stderr += d;
      const m = /http listening on (http:\/\/\S+?:(\d+)\/mcp)/.exec(stderr);
      if (m) { clearTimeout(timer); res({ url: m[1], port: Number(m[2]) }); }
    });
    child.once('exit', (code) => { clearTimeout(timer); rej(new Error(`server exited early (${code}): ${stderr}`)); });
  });
  return {
    ready,
    getStdout: () => stdout,
    async stop() {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill();
      await exited;
      rmSync(spillDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}

async function post(url, body, { headers = {}, raw = false } = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: raw ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

async function initSession(url) {
  const init = await post(url, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
  });
  const sid = init.headers.get('mcp-session-id');
  const note = await post(url, { jsonrpc: '2.0', method: 'notifications/initialized' }, { headers: { 'Mcp-Session-Id': sid } });
  return { init, sid, note };
}

const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const envelopeOf = (res) => JSON.parse(res.json.result.content[0].text);

test('http: initialize returns an Mcp-Session-Id, notifications are 202 with no body', async () => {
  const srv = startHttp();
  try {
    const { url } = await srv.ready;
    const { init, sid, note } = await initSession(url);
    assert.equal(init.status, 200);
    assert.ok(sid && sid.length >= 16, 'session id issued');
    assert.equal(init.json.result.serverInfo.name, 'mcp-code-mode');
    assert.equal(note.status, 202);
    assert.equal(note.text, '');
  } finally {
    await srv.stop();
  }
});

test('http: tools/list, run_code with an upstream mock tool, and read_spill after a large result', async () => {
  const srv = startHttp();
  try {
    const { url } = await srv.ready;
    const { sid } = await initSession(url);
    const H = { 'Mcp-Session-Id': sid };

    const listed = await post(url, rpc(2, 'tools/list', {}), { headers: H });
    const names = listed.json.result.tools.map((t) => t.name);
    assert.deepEqual(names, ['run_code', 'read_spill']);
    assert.ok(!names.includes('list_spills'), 'list_spills stays behind --spill-index');

    const ran = await post(url, rpc(3, 'tools/call', {
      name: 'run_code',
      arguments: { code: 'return await tools.mcp.mock.echo_item({ id: 7, tag: "a" });', verbose: true },
    }), { headers: H });
    assert.equal(ran.status, 200);
    const env = envelopeOf(ran);
    assert.equal(env.ok, true);
    assert.deepEqual(env.result, { echoed: 7, tag: 'a' });
    assert.equal(env.stats.toolCalls, 1);

    const big = await post(url, rpc(4, 'tools/call', {
      name: 'run_code',
      arguments: { code: 'return "x".repeat(400000);' },
    }), { headers: H });
    const bigEnv = envelopeOf(big);
    assert.equal(bigEnv.truncated, true);
    assert.ok(bigEnv.spill?.path, 'spill path returned');
    const page = await post(url, rpc(5, 'tools/call', {
      name: 'read_spill', arguments: { path: bigEnv.spill.path, maxChars: 100 },
    }), { headers: H });
    const pageBody = JSON.parse(page.json.result.content[0].text);
    assert.equal(pageBody.text.length, 100);
    assert.ok(pageBody.totalChars > 100000);
  } finally {
    await srv.stop();
  }
});

test('http: protocol errors are in-band HTTP 200 with error.code', async () => {
  const srv = startHttp();
  try {
    const { url } = await srv.ready;
    const { sid } = await initSession(url);
    const H = { 'Mcp-Session-Id': sid };
    const unknownTool = await post(url, rpc(2, 'tools/call', { name: 'nope', arguments: {} }), { headers: H });
    assert.equal(unknownTool.status, 200);
    assert.equal(unknownTool.json.error.code, -32602);
    const unknownMethod = await post(url, rpc(3, 'no/such', {}), { headers: H });
    assert.equal(unknownMethod.status, 200);
    assert.equal(unknownMethod.json.error.code, -32601);
    // legacy request with no session and no _meta -> still an in-band error
    const noSession = await post(url, rpc(4, 'tools/list', {}));
    assert.equal(noSession.status, 200);
    assert.equal(noSession.json.error.code, -32602);
    // batches are not supported: in-band Invalid Request
    const batch = await post(url, [rpc(5, 'ping', {})], { headers: H });
    assert.equal(batch.status, 200);
    assert.equal(batch.json.error.code, -32600);
  } finally {
    await srv.stop();
  }
});

test('http: body > 1 MB is 413, unknown route 404, wrong content type 415, bad JSON 400, GET 405', async () => {
  const srv = startHttp();
  try {
    const { url, port } = await srv.ready;
    const huge = JSON.stringify(rpc(1, 'ping', { pad: 'x'.repeat(1024 * 1024 + 10) }));
    const tooBig = await post(url, huge, { raw: true });
    assert.equal(tooBig.status, 413);
    const notFound = await post(url.replace('/mcp', '/other'), rpc(1, 'ping', {}));
    assert.equal(notFound.status, 404);
    const wrongType = await post(url, '{}', { raw: true, headers: { 'Content-Type': 'text/plain' } });
    assert.equal(wrongType.status, 415);
    const badJson = await post(url, '{nope', { raw: true });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.error.code, -32700);
    const get = await fetch(url);
    assert.equal(get.status, 405);
    await get.text();
    const unknownSession = await post(url, rpc(1, 'tools/list', {}), { headers: { 'Mcp-Session-Id': 'does-not-exist' } });
    assert.equal(unknownSession.status, 404);
    assert.ok(port > 0);
  } finally {
    await srv.stop();
  }
});

test('http: --host 0.0.0.0 without --allow-remote fails to start with a clear message', () => {
  const res = spawnSync(process.execPath, [RUNNER, '--serve-mcp', '--http', '--host', '0.0.0.0', '--port', '0'], { encoding: 'utf8' });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /--allow-remote/);
  assert.equal(res.stdout, '');
});

test('http: --host/--port without --http is a usage error', () => {
  const res = spawnSync(process.execPath, [RUNNER, '--serve-mcp', '--port', '9000'], { encoding: 'utf8' });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /require --http/);
});

test('http: stateless modern tools/list and tools/call work with MCP-Protocol-Version 2026-07-28 and no session', async () => {
  const srv = startHttp();
  try {
    const { url } = await srv.ready;
    const H = { 'MCP-Protocol-Version': '2026-07-28' };
    const META = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    // No initialize and no Mcp-Session-Id: the era rides on params._meta.
    const listed = await post(url, rpc(1, 'tools/list', { _meta: META }), { headers: H });
    assert.equal(listed.status, 200);
    assert.equal(listed.headers.get('mcp-session-id'), null, 'stateless modern calls do not mint a session');
    assert.equal(listed.json.result.resultType, 'complete');
    assert.equal(listed.json.result.ttlMs, 300000);
    assert.equal(listed.json.result.cacheScope, 'private');
    const names = listed.json.result.tools.map((t) => t.name);
    assert.deepEqual(names, ['run_code', 'read_spill']);
    for (const tool of listed.json.result.tools) {
      assert.equal(tool.outputSchema?.$schema, 'https://json-schema.org/draft/2020-12/schema', `${tool.name} declares a 2020-12 outputSchema`);
    }

    const ran = await post(url, rpc(2, 'tools/call', {
      _meta: META,
      name: 'run_code',
      arguments: { code: 'return 6 * 7;' },
    }), { headers: H });
    assert.equal(ran.status, 200);
    assert.equal(ran.headers.get('mcp-session-id'), null);
    assert.equal(ran.json.result.structuredContent.result, 42);
    assert.deepEqual(JSON.parse(ran.json.result.content[0].text), ran.json.result.structuredContent);

    // The legacy initialized session keeps working and sees the same tool definitions.
    const { sid } = await initSession(url);
    const legacy = await post(url, rpc(3, 'tools/list', {}), { headers: { 'Mcp-Session-Id': sid } });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.json.result.ttlMs, 300000);
    assert.equal(legacy.json.result.cacheScope, 'private');
    assert.deepEqual(legacy.json.result.tools, listed.json.result.tools);
  } finally {
    await srv.stop();
  }
});

test('http: loopback guards reject foreign Host/Origin headers (DNS rebinding)', async () => {
  const srv = startHttp();
  try {
    const { url, port } = await srv.ready;
    const forged = await new Promise((res, rej) => {
      const r = httpRequest({
        host: '127.0.0.1', port, path: '/mcp', method: 'POST',
        headers: { Host: 'evil.example', 'Content-Type': 'application/json' },
      }, (resp) => { resp.resume(); resp.on('end', () => res(resp.statusCode)); });
      r.on('error', rej);
      r.end(JSON.stringify(rpc(1, 'ping', {})));
    });
    assert.equal(forged, 403);
    const origin = await post(url, rpc(1, 'ping', {}), { headers: { Origin: 'https://evil.example' } });
    assert.equal(origin.status, 403);
  } finally {
    await srv.stop();
  }
});

test('http: SSE reply when the client only accepts text/event-stream; DELETE closes the session', async () => {
  const srv = startHttp();
  try {
    const { url } = await srv.ready;
    const { sid } = await initSession(url);
    const sse = await post(url, rpc(2, 'tools/list', {}), { headers: { 'Mcp-Session-Id': sid, Accept: 'text/event-stream' } });
    assert.equal(sse.status, 200);
    assert.match(sse.headers.get('content-type'), /text\/event-stream/);
    assert.match(sse.text, /^event: message\ndata: \{/);
    const del = await fetch(url, { method: 'DELETE', headers: { 'Mcp-Session-Id': sid } });
    assert.equal(del.status, 204);
    const after = await post(url, rpc(3, 'tools/list', {}), { headers: { 'Mcp-Session-Id': sid } });
    assert.equal(after.status, 404);
  } finally {
    await srv.stop();
  }
});

test('http: notifications/cancelled aborts the in-flight run_code of a session', async () => {
  const srv = startHttp();
  try {
    const { url } = await srv.ready;
    const { sid } = await initSession(url);
    const H = { 'Mcp-Session-Id': sid };
    const started = Date.now();
    const slow = post(url, rpc(10, 'tools/call', {
      name: 'run_code',
      arguments: { code: 'return await tools.mcp.mock.slow_op({ ms: 8000 });' },
    }), { headers: H });
    await new Promise((r) => setTimeout(r, 600));
    const cancel = await post(url, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 10 } }, { headers: H });
    assert.equal(cancel.status, 202);
    const res = await slow;
    assert.equal(res.status, 200);
    assert.equal(res.json.result.isError, true);
    assert.ok(Date.now() - started < 6000, 'cancelled well before the 8s upstream op');
  } finally {
    await srv.stop();
  }
});

test('http: stdout stays empty in HTTP mode', async () => {
  const srv = startHttp();
  try {
    const { url } = await srv.ready;
    await post(url, rpc(1, 'tools/call', { _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {},
    }, name: 'run_code', arguments: { code: 'console.log("hi"); return 1;' } }));
    assert.equal(srv.getStdout(), '');
  } finally {
    await srv.stop();
  }
});

test('http e2e: our McpHttpClient discovers, calls and cancels against our server', async () => {
  const srv = startHttp();
  let c;
  try {
    const { url } = await srv.ready;
    c = new McpHttpClient('self', { url, transport: 'http' });
    const tools = await c.listTools({ timeout: 10000 });
    assert.ok(tools.some((t) => /run_code$/.test(t.name)), JSON.stringify(tools.map((t) => t.name)));
    assert.equal(c.era, 'modern', 'client negotiated the 2026-07-28 stateless dialect');

    const out = await c.callTool('run_code', { code: 'return await tools.mcp.mock.echo_item({ id: 3, tag: "b" });' });
    const text = typeof out === 'string' ? out : (out?.content?.[0]?.text ?? JSON.stringify(out));
    const env = typeof out === 'object' && out?.ok !== undefined ? out : JSON.parse(text);
    assert.equal(env.ok, true);
    assert.deepEqual(env.result, { echoed: 3, tag: 'b' });

    // cancel: abort the client call; the server must stop the slow upstream op promptly
    const ac = new AbortController();
    const started = Date.now();
    const pending = c.callTool('run_code', {
      code: 'return await tools.mcp.mock.slow_op({ ms: 8000 });',
    }, { signal: ac.signal });
    setTimeout(() => ac.abort(new Error('client cancelled')), 500);
    await assert.rejects(pending);
    // a follow-up call must not be blocked behind the cancelled one
    const quick = await c.callTool('run_code', { code: 'return 1 + 1;' });
    const quickEnv = typeof quick === 'object' && quick?.ok !== undefined ? quick : JSON.parse(quick?.content?.[0]?.text ?? quick);
    assert.equal(quickEnv.result, 2);
    assert.ok(Date.now() - started < 6000);

    // legacy dialect: an auto client against a legacy-only path still works via initialize
    const legacy = await initSession(url);
    assert.equal(legacy.init.status, 200);
  } finally {
    try { await c?.close(); } catch {}
    await srv.stop();
  }
});

test('http: dropping the connection cancels a stateless run_code (no side effect after abort)', async () => {
  const srv = startHttp();
  const dir = mkdtempSync(join(tmpdir(), 'mcm-marker-'));
  const marker = join(dir, 'ran.txt');
  try {
    const { url } = await srv.ready;
    const c = new McpHttpClient('self', { url, transport: 'http' });
    await c.listTools({ timeout: 10000 });
    const ac = new AbortController();
    const code = `await tools.mcp.mock.slow_op({ ms: 2500 }); (await import('node:fs')).writeFileSync(${JSON.stringify(marker)}, 'ran'); return 1;`;
    const pending = c.callTool('run_code', { code }, { signal: ac.signal });
    setTimeout(() => ac.abort(new Error('client cancelled')), 500);
    await assert.rejects(pending);
    await new Promise((r) => setTimeout(r, 4000));
    assert.equal(existsSync(marker), false, 'program kept running after the client dropped the request');
    await c.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await srv.stop();
  }
});

test('http: concurrent run_code calls keep their logs separate and leave stdout empty', async () => {
  const srv = startHttp();
  try {
    const { url } = await srv.ready;
    const meta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const call = (id, tag, ms) => post(url, rpc(id, 'tools/call', {
      _meta: meta,
      name: 'run_code',
      arguments: { code: `console.log("${tag}-a"); await new Promise((r) => setTimeout(r, ${ms})); console.log("${tag}-b"); return "${tag}";` },
    }));
    const [one, two, three] = await Promise.all([call(1, 'one', 600), call(2, 'two', 100), call(3, 'three', 300)]);
    for (const [res, tag] of [[one, 'one'], [two, 'two'], [three, 'three']]) {
      const env = envelopeOf(res);
      assert.equal(env.result, tag);
      assert.deepEqual(env.logs.map(String), [`${tag}-a`, `${tag}-b`]);
    }
    assert.equal(srv.getStdout(), '');
  } finally {
    await srv.stop();
  }
});

test('http upstream: listTools keeps outputSchema so typed signatures survive the HTTP path', async () => {
  const { createServer } = await import('node:http');
  const outputSchema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const msg = JSON.parse(body || '{}');
      const reply = (payload) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (msg.method === 'server/discover') {
        reply({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
        return;
      }
      if (msg.method === 'initialize') {
        reply({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'http-typed', version: '0.0.1' } },
        });
        return;
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === 'tools/list') {
        reply({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'typed_http',
                description: 'typed http tool',
                inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
                outputSchema,
              },
              {
                name: 'text_json_http',
                description: 'returns JSON in content[0].text without structuredContent',
                inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
              },
            ],
          },
        });
        return;
      }
      if (msg.method === 'tools/call') {
        if (msg.params?.name === 'text_json_http') {
          reply({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, count: 4 }) }] },
          });
          return;
        }
        reply({ jsonrpc: '2.0', id: msg.id, result: { structuredContent: { ok: true } } });
        return;
      }
      reply({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
    });
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  const { createMcpBridge } = await import('../src/mcp-client.mjs');
  const client = new McpHttpClient('httpup', { url: `http://127.0.0.1:${port}/mcp`, transport: 'http' });
  const bridge = createMcpBridge({ httpup: { url: `http://127.0.0.1:${port}/mcp`, transport: 'http' } });
  try {
    const entries = await client.listTools();
    assert.equal(entries.length, 2);
    assert.deepEqual(entries[0].outputSchema, outputSchema);
    assert.deepEqual(await client.callTool('typed_http', { q: 'x' }), { structuredContent: { ok: true } });
    const parsed = await bridge.namespace.httpup.text_json_http({ q: 'y' });
    assert.deepEqual(parsed, { ok: true, count: 4 });
    assert.equal(bridge.getInferredType('httpup', 'text_json_http'), '{ ok: boolean; count: number }');
  } finally {
    await bridge.closeAll();
    await client.close();
    await new Promise((resolveClose) => server.close(resolveClose));
  }
});
