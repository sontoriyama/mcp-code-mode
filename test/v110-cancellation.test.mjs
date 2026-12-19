import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { ToolCallError } from '../src/core.mjs';
import { McpHttpClient } from '../src/mcp-http-client.mjs';
import { QUOTA_BUDGET, QUOTA_CODES } from '../src/quota.mjs';
import { SandboxUnavailableError, loadQuickJSModule } from '../src/sandbox/index.mjs';
import { createQuickJSWorkerPool } from '../src/sandbox/quickjs-worker-host.mjs';

function withDeadline(promise, ms, label) {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error(`timed out after ${ms}ms waiting for ${label}`)), ms);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolvePromise({ status: 'fulfilled', value });
      },
      (reason) => {
        clearTimeout(timer);
        resolvePromise({ status: 'rejected', reason });
      },
    );
  });
}

function listen(server) {
  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolvePromise({ url: `http://127.0.0.1:${port}` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolvePromise) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolvePromise();
    };
    const timer = setTimeout(() => {
      try { server.closeAllConnections?.(); } catch {}
      finish();
    }, 2000);
    timer.unref?.();
    server.close(() => finish());
    server.closeAllConnections?.();
  });
}

// The child runs a real .mjs file: `node --input-type=module -e` would leak
// `--input-type` into the worker thread's execArgv and the worker would not boot.
async function runChild(source, env = {}, timeoutMs = 15000) {
  const dir = mkdtempSync(join(tmpdir(), 'cm-pool-close-'));
  const file = join(dir, 'child.mjs');
  writeFileSync(file, source, 'utf8');
  try {
    return await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [file], {
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
        const hard = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1000);
        hard.unref?.();
      }, timeoutMs);
      child.once('error', (err) => {
        clearTimeout(timer);
        rejectPromise(err);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        if (timedOut) {
          rejectPromise(new Error(`child did not exit on its own within ${timeoutMs}ms; stderr: ${stderr}`));
          return;
        }
        resolvePromise({ code, stdout, stderr });
      });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Optional QuickJS-WASM peers may be absent (0 dependencies, CI without peers): skip pool tests
// the same way test/sandbox-quickjs.test.mjs does instead of failing on SandboxUnavailableError.
let quickJsAvailable = null;
try {
  quickJsAvailable = await loadQuickJSModule();
} catch (err) {
  // Skip only when the optional QuickJS-WASM peer packages are genuinely absent; any other
  // import or initialization failure must surface instead of silently skipping the pool tests.
  if (!(err instanceof SandboxUnavailableError) || !/optional peer packages are not installed/.test(err.message)) {
    throw err;
  }
  quickJsAvailable = null;
}
const poolTestOpts = (extra = {}) => (quickJsAvailable
  ? { timeout: 40000, ...extra }
  : { skip: 'optional QuickJS-WASM peers not installed (npm install quickjs-emscripten-core @jitl/quickjs-ng-wasmfile-release-sync)' });

test('S8 pool close: concurrent close shares one shutdown promise, in-flight runs settle, close after close is a no-op', poolTestOpts(), async () => {
  const pool = createQuickJSWorkerPool({ maxWorkers: 1 });
  let startedResolve;
  const started = new Promise((r) => { startedResolve = r; });
  // The run blocks on a host call, so 'started' is event-driven: no polling, and a
  // worker that dies before starting rejects the race with its real error.
  const hang = pool.run({
    source: 'await tools.mock.hang({});',
    callTool: () => {
      startedResolve();
      return new Promise(() => {});
    },
    label: 'hang',
    timeoutMs: 60000,
    sandboxOptions: { memoryMb: 8 },
  });
  hang.catch(() => {});
  const queued = pool.run({ source: 'return 2;', label: 'queued', sandboxOptions: { memoryMb: 8 } });
  queued.catch(() => {});
  const race = await withDeadline(Promise.race([started, hang]), 15000, 'run start');
  assert.equal(race.status, 'fulfilled', race.reason ? String(race.reason) : '');

  const first = pool.close();
  const second = pool.close();
  assert.equal(second, first, 'concurrent close() calls must share the same shutdown promise');

  const shutdown = await withDeadline(first, 5000, 'pool.close()');
  assert.equal(shutdown.status, 'fulfilled');

  const hangOutcome = await withDeadline(hang, 5000, 'in-flight run settlement');
  assert.equal(hangOutcome.status, 'rejected');
  assert.ok(hangOutcome.reason instanceof Error);
  assert.match(hangOutcome.reason.message, /closed/i, 'in-flight run must reject with a close error');

  const queuedOutcome = await withDeadline(queued, 5000, 'queued run settlement');
  assert.equal(queuedOutcome.status, 'rejected');
  assert.ok(queuedOutcome.reason instanceof Error);
  assert.match(queuedOutcome.reason.message, /closed/i);

  assert.equal(pool.close(), first, 'close() after completion returns the memoized shutdown promise');
  const after = await withDeadline(pool.close(), 2000, 'no-op close after completion');
  assert.equal(after.status, 'fulfilled');
  const stats = pool.stats();
  assert.equal(stats.closed, true);
  assert.equal(stats.active, 0);
  assert.equal(stats.idle, 0);
  assert.equal(stats.queued, 0);
});

test('S8 pool close leaves no handles or timers keeping the event loop alive', poolTestOpts({ timeout: 45000 }), async () => {
  const poolUrl = pathToFileURL(resolve('src/sandbox/quickjs-worker-host.mjs')).href;
  const script = `
    const { createQuickJSWorkerPool } = await import(process.env.POOL_MODULE_URL);
    const pool = createQuickJSWorkerPool({ maxWorkers: 1 });
    let startedResolve;
    const started = new Promise((r) => { startedResolve = r; });
    const hang = pool.run({
      source: 'await tools.mock.hang({});',
      callTool: () => {
        startedResolve();
        return new Promise(() => {});
      },
      label: 'hang',
      timeoutMs: 60000,
      sandboxOptions: { memoryMb: 8 },
    });
    hang.catch(() => {});
    const queued = pool.run({ source: 'return 2;', label: 'queued', sandboxOptions: { memoryMb: 8 } });
    queued.catch(() => {});
    await started;
    const closed = pool.close();
    const same = closed === pool.close();
    const outcomes = await Promise.allSettled([hang, queued, closed]);
    process.stdout.write(JSON.stringify({ same, outcomes: outcomes.map((o) => o.status) }));
  `;
  const result = await runChild(script, { POOL_MODULE_URL: poolUrl }, 30000);
  assert.equal(result.code, 0, `child exited with ${result.code}: ${result.stderr}`);
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (e) {
    throw new Error(`child stdout was not JSON (${String(e)}): stdout=${result.stdout} stderr=${result.stderr}`);
  }
  assert.equal(parsed.same, true);
  assert.deepEqual(parsed.outcomes, ['rejected', 'rejected', 'fulfilled']);
});

test('S9 inbound notifications/cancelled on legacy SSE rejects one pending call without disturbing another', { timeout: 20000 }, async () => {
  const sseClients = new Set();
  const seenIds = {};
  let sentCancellation = false;

  const writeSse = (chunk) => {
    for (const client of sseClients) {
      if (client.writableEnded || client.destroyed) continue;
      try { client.write(chunk); } catch {}
    }
  };
  const sendSse = (payload) => {
    writeSse(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
  };
  const sendRawSse = (text) => {
    writeSse(text);
  };
  const maybeDeliverCancellation = () => {
    if (sentCancellation || seenIds.slow_a === undefined || seenIds.other_b === undefined) return;
    sentCancellation = true;
    // Malformed/unknown frames must be ignored without breaking the SSE read loop.
    sendRawSse(
      ': keepalive\n\n'
      + 'event: message\ndata: {not json\n\n'
      + `event: message\ndata: ${JSON.stringify(null)}\n\n`
      + `event: message\ndata: ${JSON.stringify(42)}\n\n`
      + `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled' })}\n\n`
      + `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: 'bad' })}\n\n`
      + `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 987654 } })}\n\n`,
    );
    sendSse({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: seenIds.slow_a, reason: 'server-side cancel' },
    });
    sendSse({
      jsonrpc: '2.0',
      id: seenIds.other_b,
      result: { content: [{ type: 'text', text: JSON.stringify({ ok: 'b' }) }] },
    });
  };

  const server = createServer((req, res) => {
    if (req.url === '/sse' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      sseClients.add(res);
      res.write('event: endpoint\ndata: /messages\n\n');
      req.on('close', () => sseClients.delete(res));
      return;
    }
    if (req.url === '/messages' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        let msg;
        try { msg = JSON.parse(body); } catch { res.writeHead(400); res.end(); return; }
        res.writeHead(202);
        res.end();
        if (msg.id === undefined) return;
        if (msg.method === 'initialize') {
          sendSse({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'legacy-sse', version: '1.0.0' },
            },
          });
        } else if (msg.method === 'tools/list') {
          sendSse({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [
                { name: 'slow_a', description: 'A', inputSchema: { type: 'object', properties: {} } },
                { name: 'other_b', description: 'B', inputSchema: { type: 'object', properties: {} } },
                { name: 'quick', description: 'Q', inputSchema: { type: 'object', properties: {} } },
              ],
            },
          });
        } else if (msg.method === 'tools/call') {
          const name = msg.params?.name;
          if (name === 'slow_a') {
            seenIds.slow_a = msg.id;
            maybeDeliverCancellation();
          } else if (name === 'other_b') {
            seenIds.other_b = msg.id;
            maybeDeliverCancellation();
          } else if (name === 'quick') {
            sendSse({
              jsonrpc: '2.0',
              id: msg.id,
              result: { content: [{ type: 'text', text: JSON.stringify({ ok: 'quick' }) }] },
            });
          }
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const { url } = await listen(server);
  const client = new McpHttpClient('legacy', { url: `${url}/sse`, transport: 'sse', timeout: 8000 });
  try {
    const tools = await client.listTools();
    assert.equal(tools.length, 3);

    const pendingA = client.callTool('slow_a', {});
    const pendingB = client.callTool('other_b', {});
    pendingA.catch(() => {});
    pendingB.catch(() => {});

    const outcomeA = await withDeadline(pendingA, 5000, 'cancelled pending call');
    assert.equal(outcomeA.status, 'rejected');
    assert.ok(outcomeA.reason instanceof ToolCallError, 'must reject with ToolCallError');
    assert.equal(outcomeA.reason.toolName, 'mcp.legacy.slow_a');
    assert.match(outcomeA.reason.message, /cancelled/i);
    assert.doesNotMatch(outcomeA.reason.message, /\\|\/[A-Za-z]:|at /);

    const outcomeB = await withDeadline(pendingB, 5000, 'unrelated pending call');
    assert.equal(outcomeB.status, 'fulfilled');
    assert.equal(outcomeB.value.content[0].text, JSON.stringify({ ok: 'b' }));

    const followUp = await withDeadline(client.callTool('quick', {}), 5000, 'follow-up call');
    assert.equal(followUp.status, 'fulfilled');
    assert.equal(followUp.value.content[0].text, JSON.stringify({ ok: 'quick' }));
  } finally {
    try { await client.close(); } catch {}
    for (const res of sseClients) { try { if (!res.writableEnded) res.end(); } catch {} }
    await closeServer(server);
  }
});

test('S9 inbound notification frames in a streamable HTTP JSON array are ignored safely and do not block the response', { timeout: 15000 }, async () => {
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/mcp') { res.writeHead(404); res.end(); return; }
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      let msg;
      try { msg = JSON.parse(body); } catch { res.writeHead(400); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (msg.method === 'server/discover') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
        return;
      }
      if (msg.method === 'tools/list') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: [{ name: 'echo', description: 'E', inputSchema: { type: 'object', properties: {} } }] },
        }));
        return;
      }
      if (msg.method === 'tools/call') {
        res.end(JSON.stringify([
          { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 123456 } },
          { jsonrpc: '2.0', method: 'notifications/cancelled' },
          { jsonrpc: '2.0', method: 'notifications/cancelled', params: 'bad' },
          null,
          { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: 'array' }) }] } },
        ]));
        return;
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
    });
  });
  const { url } = await listen(server);
  const client = new McpHttpClient('stream', { url: `${url}/mcp`, transport: 'http', timeout: 8000 });
  try {
    const tools = await withDeadline(client.listTools(), 5000, 'streamable listTools');
    assert.equal(tools.status, 'fulfilled');
    assert.equal(tools.value.length, 1);
    const called = await withDeadline(client.callTool('echo', {}), 5000, 'streamable callTool');
    assert.equal(called.status, 'fulfilled');
    assert.equal(called.value.content[0].text, JSON.stringify({ ok: 'array' }));
  } finally {
    try { await client.close(); } catch {}
    await closeServer(server);
  }
});

test('pool run releases its listener on the caller signal when the run finishes', poolTestOpts(), async () => {
  const { getEventListeners } = await import('node:events');
  const pool = createQuickJSWorkerPool({ maxWorkers: 1 });
  const controller = new AbortController();
  try {
    for (let i = 0; i < 3; i += 1) {
      const value = await pool.run({
        source: 'return 1;',
        logs: [],
        label: `run-${i}`,
        timeoutMs: 10000,
        sandboxOptions: { memoryMb: 8 },
        signal: controller.signal,
      });
      assert.equal(value, 1);
    }
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0, 'no listener left on the caller signal');
  } finally {
    await pool.close();
  }
});

test('HTTP client: byteBudget 0 cuts a response on the first non-empty chunk with QUOTA_UPSTREAM_BYTES', { timeout: 15000 }, async () => {
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/mcp') { res.writeHead(404); res.end(); return; }
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      let msg;
      try { msg = JSON.parse(body); } catch { res.writeHead(400); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (msg.method === 'server/discover') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
        return;
      }
      if (msg.method === 'tools/call') {
        // Two chunks: the client must cut on the first non-empty chunk instead of
        // waiting for the whole body.
        const full = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'payload' }] } });
        res.write(full.slice(0, 20));
        res.end(full.slice(20));
        return;
      }
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { tools: [{ name: 'echo', description: 'E', inputSchema: { type: 'object', properties: {} } }] },
      }));
    });
  });
  const { url } = await listen(server);
  const client = new McpHttpClient('budget', { url: `${url}/mcp`, transport: 'http', timeout: 8000 });
  try {
    const called = await withDeadline(client.callTool('echo', {}, { [QUOTA_BUDGET]: 0 }), 5000, 'budgeted call');
    assert.equal(called.status, 'rejected');
    assert.equal(called.reason?.code, QUOTA_CODES.UPSTREAM_BYTES);
  } finally {
    try { await client.close(); } catch {}
    await closeServer(server);
  }
});

test('HTTP client: string requestId in inbound notifications/cancelled never cancels a numeric pending id', { timeout: 15000 }, async () => {
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/mcp') { res.writeHead(404); res.end(); return; }
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      let msg;
      try { msg = JSON.parse(body); } catch { res.writeHead(400); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (msg.method === 'server/discover') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
        return;
      }
      if (msg.method === 'tools/list') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: [{ name: 'echo', description: 'E', inputSchema: { type: 'object', properties: {} } }] },
        }));
        return;
      }
      if (msg.method === 'tools/call') {
        // String form of the id must NOT cancel the numeric pending id.
        res.end(JSON.stringify([
          { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: String(msg.id) } },
          { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'unknown-id' } },
          { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: 'string-id' }) }] } },
        ]));
        return;
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
    });
  });
  const { url } = await listen(server);
  const client = new McpHttpClient('ids', { url: `${url}/mcp`, transport: 'http', timeout: 8000 });
  try {
    const echo = await withDeadline(client.callTool('echo', {}), 5000, 'string id ignored');
    assert.equal(echo.status, 'fulfilled');
    assert.equal(echo.value.content[0].text, JSON.stringify({ ok: 'string-id' }));
  } finally {
    try { await client.close(); } catch {}
    await closeServer(server);
  }
});
