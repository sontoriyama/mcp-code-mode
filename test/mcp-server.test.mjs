import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import test from 'node:test';
import { tokenEstimate } from '../src/core.mjs';
import { ERROR_NEXT } from '../src/error-next.mjs';
import { createMcpBridge } from '../src/mcp-client.mjs';

import { createDispatcher, DEFAULT_CATALOG_TIMEOUT_MS, parseCatalogTimeoutMs } from '../src/mcp-server.mjs';
import { createRegistry } from '../src/tools.mjs';

const RUNNER = resolve('src/run.mjs');
const MOCK = resolve('test/fixtures/mock-mcp-server.mjs');
const MODERN_MOCK = resolve('test/fixtures/modern-only-mcp-server.mjs');
const BIG_CATALOG = resolve('test/fixtures/big-catalog-mcp-server.mjs');
const SEARCH_CATALOG = resolve('test/fixtures/search-catalog-mcp-server.mjs');
const TYPED_MOCK = resolve('test/fixtures/typed-mcp-server.mjs');
const DYNAMIC_MOCK = resolve('test/fixtures/dynamic-catalog-mcp-server.mjs');

function dynamicSpec(alias = 'dyn') {
  return `${alias}="${process.execPath}" "${DYNAMIC_MOCK}"`;
}

function searchSpec(count) {
  return `search="${process.execPath}" "${SEARCH_CATALOG}"${count === undefined ? '' : ` "${count}"`}`;
}

function meta(version = '2026-07-28') {
  return {
    'io.modelcontextprotocol/protocolVersion': version,
    'io.modelcontextprotocol/clientCapabilities': {},
    'io.modelcontextprotocol/clientInfo': { name: 'raw-test-client', version: '0.0.0' },
  };
}

function mockSpec(extra = []) {
  return `mock="${process.execPath}" "${MOCK}"${extra.map((arg) => ` "${arg}"`).join('')}`;
}

// Deliberately raw: no McpStdioClient, so the server wire format is validated
// independently of the client implementation it ships with.
function startServer(extraArgs = [], env = {}) {
  const child = spawn(process.execPath, [RUNNER, '--serve-mcp', ...extraArgs], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const pending = new Map();
  const stderrChunks = [];
  const stdoutLines = [];
  const serverNotifications = [];
  let nextId = 1;
  let closed = false;

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    stdoutLines.push(line);
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof msg.method === 'string' && (msg.id === undefined || msg.id === null)) {
      serverNotifications.push(msg);
      return;
    }
    const entry = pending.get(msg.id);
    if (entry) {
      pending.delete(msg.id);
      entry.resolve(msg);
    }
  });
  child.stderr.on('data', (chunk) => stderrChunks.push(String(chunk)));
  child.on('close', (code) => {
    closed = true;
    for (const entry of pending.values()) {
      entry.reject(new Error(`server exited (code ${code}): ${stderrChunks.join('')}`));
    }
    pending.clear();
  });

  function expect(id, timeoutMs = 20000) {
    const promise = new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) rejectCall(new Error(`timeout waiting for response ${id}: ${stderrChunks.join('')}`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, {
        resolve: (msg) => { clearTimeout(timer); resolveCall(msg); },
        reject: (err) => { clearTimeout(timer); rejectCall(err); },
      });
    });
    return promise;
  }

  function call(method, params, timeoutMs = 20000) {
    const id = nextId++;
    const promise = expect(id, timeoutMs);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return { id, promise };
  }

  return {
    child,
    call,
    expect,
    // One stdin chunk is how a cold server sees pending input: readline emits
    // every buffered line in the same tick, before any async handler
    // continuation can run. Used to pin ordering guarantees.
    batch(messages) {
      const payload = messages
        .map((message) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
        .join('');
      child.stdin.write(payload);
    },
    notify(method, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    },
    stderr: () => stderrChunks.join(''),
    stdout: () => stdoutLines.join('\n'),
    notifications: () => [...serverNotifications],
    async close() {
      if (closed) return 0;
      child.stdin.end();
      return new Promise((resolveClose) => child.on('close', resolveClose));
    },
  };
}

async function waitFor(predicate, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

// structuredContent must satisfy the tool's own outputSchema. No JSON Schema
// validator on purpose (0 deps): check required keys and the declared types.
function assertStructuredMatches(outputSchema, structured) {
  assert.equal(outputSchema.type, 'object');
  assert.ok(structured && typeof structured === 'object' && !Array.isArray(structured), 'structuredContent must be an object');
  for (const key of outputSchema.required ?? []) {
    assert.ok(Object.hasOwn(structured, key), `structuredContent is missing required "${key}"`);
  }
  for (const [key, spec] of Object.entries(outputSchema.properties ?? {})) {
    if (!Object.hasOwn(structured, key) || !spec || !spec.type) continue;
    const value = structured[key];
    if (spec.type === 'integer') assert.ok(Number.isInteger(value), `${key} must be an integer`);
    else if (spec.type === 'array') assert.ok(Array.isArray(value), `${key} must be an array`);
    else assert.equal(typeof value, spec.type, `${key} must be a ${spec.type}`);
    if (spec.type === 'object' && spec.properties) {
      for (const nested of spec.required ?? []) {
        assert.ok(Object.hasOwn(value, nested), `${key}.${nested} is required by outputSchema`);
      }
    }
  }
}

test('serve-mcp exposes dual-era discovery and rejects era-less or version-less requests', async () => {
  const srv = startServer();
  try {
    const discover = await srv.call('server/discover', { _meta: meta() }).promise;
    assert.deepEqual(discover.result.supportedVersions, ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
    assert.equal(discover.result.capabilities.tools !== undefined, true);
    assert.equal(discover.result._meta['io.modelcontextprotocol/serverInfo'].name, 'mcp-code-mode');
    assert.match(discover.result.instructions, /run_code/);
    assert.match(discover.result.instructions, /mcp-code-mode test -- <cmd>, build -- <cmd>, wrap --preset <p> -- <cmd>, or run_code \+ spill\.grep\(\)/);
    assert.match(discover.result.instructions, /read_spill/);
    assert.match(discover.result.instructions, /query/);
    assert.match(discover.result.instructions, /all: true/);

    // Discovery without _meta (empty params, omitted params, or null params) also succeeds
    // and returns the exact same payload; invalid/unsupported _meta is still rejected.
    const discoverNoMeta = await srv.call('server/discover', {}).promise;
    assert.deepEqual(discoverNoMeta.result, discover.result);

    const discoverOmittedParams = await srv.call('server/discover', undefined).promise;
    assert.deepEqual(discoverOmittedParams.result, discover.result);

    const discoverNullParams = await srv.call('server/discover', null).promise;
    assert.deepEqual(discoverNullParams.result, discover.result);

    const discoverBadVersion = await srv.call('server/discover', { _meta: meta('1999-01-01') }).promise;
    assert.equal(discoverBadVersion.error.code, -32022);
    assert.deepEqual(discoverBadVersion.error.data, { supported: ['2026-07-28'], requested: '1999-01-01' });

    // Partial/foreign _meta (a client that attaches unrelated metadata instead of the
    // modern era markers) is tolerated, not rejected: Kilo and qwen-code send it.
    const discoverPartialMeta = await srv.call('server/discover', {
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
    }).promise;
    assert.deepEqual(discoverPartialMeta.result, discover.result);

    const listed = await srv.call('tools/list', { _meta: meta() }).promise;
    assert.deepEqual(listed.result.tools.map((t) => t.name), ['run_code', 'read_spill']);
    assert.match(listed.result.tools[0].description, /NOT a sandbox/);
    assert.equal(listed.result.tools[0].inputSchema.required[0], 'code');

    const noMeta = await srv.call('tools/list', {}).promise;
    assert.equal(noMeta.error.code, -32602);
    assert.match(noMeta.error.message, /params\._meta/);

    const partialMeta = await srv.call('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } }).promise;
    assert.deepEqual(partialMeta.result.tools.map((t) => t.name), ['run_code', 'read_spill']);

    const badVersion = await srv.call('tools/list', { _meta: meta('1999-01-01') }).promise;
    assert.equal(badVersion.error.code, -32022);
    assert.deepEqual(badVersion.error.data, { supported: ['2026-07-28'], requested: '1999-01-01' });

    const unknown = await srv.call('tools/call', { _meta: meta(), name: 'nope', arguments: {} }).promise;
    assert.equal(unknown.error.code, -32602);

    // A tools/call carrying an incomplete or unrelated _meta must still run
    // (Kilo sends only extra keys; qwen-code sends no modern markers).
    const partialCall = await srv.call('tools/call', {
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', progressToken: 'p1' },
      name: 'run_code',
      arguments: { code: 'return 2;' },
    }).promise;
    assert.equal(partialCall.error, undefined);
    assert.match(partialCall.result.content[0].text, /2/);

    const foreignMetaCall = await srv.call('tools/call', {
      _meta: { progressToken: 'p2', custom: true },
      name: 'run_code',
      arguments: { code: 'return 3;' },
    }).promise;
    assert.equal(foreignMetaCall.error, undefined);
    assert.match(foreignMetaCall.result.content[0].text, /3/);
  } finally {
    await srv.close();
  }
});

test('legacy initialize echoes the requested version and keeps the connection usable without _meta', async () => {
  const srv = startServer();
  try {
    const init = await srv.call('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'legacy-client', version: '0.0.0' },
    }).promise;
    assert.equal(init.result.protocolVersion, '2024-11-05');
    assert.equal(init.result.serverInfo.name, 'mcp-code-mode');

    const listed = await srv.call('tools/list', {}).promise;
    assert.deepEqual(listed.result.tools.map((t) => t.name), ['run_code', 'read_spill']);

    const ran = await srv.call('tools/call', {
      name: 'run_code',
      arguments: { code: 'console.log("legacy"); return args.n * 2;', args: { n: 21 } },
    }).promise;
    const envelope = JSON.parse(ran.result.content[0].text);
    assert.equal(envelope.ok, true);
    assert.deepEqual(envelope.logs, ['legacy']);
    assert.equal(envelope.result, 42);
  } finally {
    await srv.close();
  }
});

test('legacy initialize echoes each supported legacy protocol version and falls back to 2025-11-25 for unknown versions', async () => {
  const srv = startServer();
  try {
    for (const requested of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) {
      const init = await srv.call('initialize', {
        protocolVersion: requested,
        capabilities: {},
        clientInfo: { name: 'legacy-client', version: '0.0.0' },
      }).promise;
      assert.equal(init.result.protocolVersion, requested);
    }

    const fallback = await srv.call('initialize', {
      protocolVersion: '2099-01-01',
      capabilities: {},
      clientInfo: { name: 'future-client', version: '0.0.0' },
    }).promise;
    assert.equal(fallback.result.protocolVersion, '2025-11-25');
  } finally {
    await srv.close();
  }
});

test('run_code batches upstream calls in one turn through tools, listTools and callTool', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-'));
  const srv = startServer(['--mcp', mockSpec()], { CODEMODE_OUT_DIR: join(dir, 'out') });
  try {
    const listed = await srv.call('tools/list', { _meta: meta() }).promise;
    assert.match(listed.result.tools[0].description, /mcp\.mock\.echo_item/);
    assert.match(listed.result.tools[0].description, /mcp\.mock\.slow_op/);

    const ran = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: {
        code: [
          'const discovered = (await listTools("mock")).map((t) => t.name);',
          'const direct = await callTool("mcp.mock.echo_item", { id: args.ids[0] });',
          'const batched = await mapBounded(args.ids, 2, (id, _i, signal) => tools.mcp.mock.echo_item({ id }, { signal }));',
          'console.log("batched", batched.length);',
          'return { discovered, direct, batched };',
        ].join('\n'),
        args: { ids: [1, 2, 3] },
      },
    }).promise;
    assert.notEqual(ran.result.isError, true);
    const envelope = JSON.parse(ran.result.content[0].text);
    assert.equal(envelope.ok, true);
    assert.deepEqual(envelope.logs, ['batched 3']);
    assert.equal(envelope.result.discovered.includes('mcp.mock.echo_item'), true);
    assert.deepEqual(envelope.result.direct, { echoed: 1, tag: 'a' });
    assert.deepEqual(envelope.result.batched, [
      { echoed: 1, tag: 'a' },
      { echoed: 2, tag: 'a' },
      { echoed: 3, tag: 'a' },
    ]);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run_code reports tool errors as isError and unknown tools as protocol errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-err-'));
  const srv = startServer(['--mcp', mockSpec()], { CODEMODE_OUT_DIR: join(dir, 'out') });
  try {
    const failed = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'return await tools.mcp.mock.fail_op({});' },
    }).promise;
    assert.equal(failed.result.isError, true);
    const envelope = JSON.parse(failed.result.content[0].text);
    assert.equal(envelope.ok, false);
    assert.match(envelope.error.message, /boom from mock mcp/);

    const empty = await srv.call('tools/call', { _meta: meta(), name: 'run_code', arguments: { code: '   ' } }).promise;
    assert.equal(empty.result.isError, true);
    assert.match(empty.result.content[0].text, /non-empty/);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('large run_code output spills and read_spill pages it to the end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-spill-'));
  const outDir = join(dir, 'out');
  const srv = startServer([], { CODEMODE_OUT_DIR: outDir, CODEMODE_MAX_OUTPUT_CHARS: '300' });
  try {
    const ran = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'return { payload: "X".repeat(900) };' },
    }).promise;
    const text = ran.result.content[0].text;
    assert.ok(text.length <= 300, `run_code text must be bounded to maxChars, got ${text.length}`);
    const envelope = JSON.parse(text);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.truncated, true);
    assert.ok(envelope.spill?.path, 'oversized envelope must carry spill.path');
    const full = readFileSync(envelope.spill.path, 'utf8');

    const pages = [];
    let offset = 0;
    let total = null;
    for (let i = 0; i < 20; i++) {
      const pageMsg = await srv.call('tools/call', {
        _meta: meta(),
        name: 'read_spill',
        arguments: { path: envelope.spill.path, offset, maxChars: 120 },
      }).promise;
      const page = JSON.parse(pageMsg.result.content[0].text);
      if (total === null) total = page.totalChars;
      assert.equal(page.totalChars, full.length);
      assert.equal(page.offset, offset);
      pages.push(page.text);
      if (page.nextOffset === null) {
        assert.equal(page.truncated, false);
        break;
      }
      assert.equal(page.truncated, true);
      assert.equal(page.nextOffset, offset + page.text.length);
      offset = page.nextOffset;
    }
    assert.ok(total >= full.length - 1);
    assert.equal(pages.join(''), full.slice(0, pages.join('').length));
    assert.ok(pages.join('').length > 300);

    const escaped = await srv.call('tools/call', {
      _meta: meta(),
      name: 'read_spill',
      arguments: { path: '../escape.json' },
    }).promise;
    assert.equal(escaped.result.isError, true);
    assert.match(escaped.result.content[0].text, /must stay inside/);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a run_code timeout aborts in-flight upstream calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-timeout-'));
  const cancelLog = join(dir, 'cancelled.log');
  const srv = startServer(['--mcp', mockSpec([join(dir, 'mock.pid'), cancelLog])], {
    CODEMODE_OUT_DIR: join(dir, 'out'),
  });
  try {
    // Warm up the upstream child so the 600ms run_code timeout hits slow_op (5000ms), not cold Node spawn.
    await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'return await tools.mcp.mock.echo_item({ id: 0 });' },
    }).promise;

    const ran = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: {
        code: 'return await mapBounded([1, 2], 2, (_id, _i, signal) => tools.mcp.mock.slow_op({ ms: 5000 }, { signal }));',
        timeoutMs: 600,
      },
    }).promise;
    assert.equal(ran.result.isError, true);
    const envelope = JSON.parse(ran.result.content[0].text);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.timedOut, true);
    assert.equal(envelope.cancelled, undefined);
    assert.match(envelope.error.message, /timed out after 600ms/);

    const cancelled = await waitFor(
      () => existsSync(cancelLog)
        && readFileSync(cancelLog, 'utf8').split('\n').filter((line) => line.includes('aborted')).length >= 2,
      3000,
    );
    assert.equal(cancelled, true, 'an in-flight upstream call must receive notifications/cancelled');
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cancelling a queued run_code frees the queue without affecting the next execution', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-cancel-'));
  const srv = startServer([], { CODEMODE_OUT_DIR: join(dir, 'out') });
  try {
    const slow = srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'await new Promise((r) => setTimeout(r, 5000)); return "slow";' },
    });
    const fast = srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'return "fast";' },
    });

    await waitFor(() => srv.child.exitCode === null, 1000);
    await new Promise((r) => setTimeout(r, 100));
    srv.notify('notifications/cancelled', { requestId: slow.id, reason: 'test' });

    const slowMsg = await slow.promise;
    assert.equal(slowMsg.result.isError, true);
    assert.match(slowMsg.result.content[0].text, /cancelled/);
    const slowEnv = JSON.parse(slowMsg.result.content[0].text);
    assert.equal(slowEnv.ok, false);
    assert.equal(slowEnv.cancelled, true);
    assert.equal(slowEnv.error?.kind, 'exception');

    const fastMsg = await fast.promise;
    assert.notEqual(fastMsg.result.isError, true);
    const envelope = JSON.parse(fastMsg.result.content[0].text);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.result, 'fast');
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a cancellation delivered in the same stdin chunk as its request still aborts the run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-cancel-tick-'));
  const srv = startServer([], { CODEMODE_OUT_DIR: join(dir, 'out') });
  try {
    const slowId = 101;
    const fastId = 102;
    const slowPromise = srv.expect(slowId);
    const fastPromise = srv.expect(fastId);
    srv.batch([
      {
        id: slowId,
        method: 'tools/call',
        params: { _meta: meta(), name: 'run_code', arguments: { code: 'await new Promise((r) => setTimeout(r, 1000)); return "slow";', verbose: true } },
      },
      {
        id: fastId,
        method: 'tools/call',
        params: { _meta: meta(), name: 'run_code', arguments: { code: 'return "fast";' } },
      },
      { method: 'notifications/cancelled', params: { requestId: slowId, reason: 'same-chunk' } },
    ]);

    const slowMsg = await slowPromise;
    assert.equal(slowMsg.result.isError, true);
    assert.match(slowMsg.result.content[0].text, /cancelled/);
    const slowEnv = JSON.parse(slowMsg.result.content[0].text);
    assert.equal(slowEnv.ok, false);
    assert.equal(slowEnv.cancelled, true);
    assert.equal(slowEnv.error?.kind, 'exception');
    assert.equal(slowEnv.error?.message, 'run_code was cancelled before it started');
    assert.equal(typeof slowEnv.startedAt, 'string');
    assert.equal(typeof slowEnv.finishedAt, 'string');
    assert.deepEqual(slowEnv.logs, []);
    assert.deepEqual(slowEnv.stats, { toolCalls: 0, turnsSaved: 0, durationMs: 0 });

    const fastMsg = await fastPromise;
    assert.notEqual(fastMsg.result.isError, true);
    const envelope = JSON.parse(fastMsg.result.content[0].text);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.result, 'fast');
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cancelling an in-flight run_code emits cancelled: true from executeProgram', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-cancel-inflight-'));
  const startedMarker = join(dir, 'started.txt');
  const srv = startServer([], { CODEMODE_OUT_DIR: join(dir, 'out') });
  try {
    const running = srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: {
        code: 'const { writeFileSync } = await import("node:fs"); writeFileSync(args.marker, "go"); await new Promise((r) => setTimeout(r, 5000)); return "done";',
        args: { marker: startedMarker },
      },
    });
    const started = await waitFor(() => existsSync(startedMarker), 5000);
    assert.equal(started, true, 'run_code should have started executing before cancellation');
    srv.notify('notifications/cancelled', { requestId: running.id, reason: 'in-flight-test' });

    const msg = await running.promise;
    assert.equal(msg.result.isError, true);
    const env = JSON.parse(msg.result.content[0].text);
    assert.equal(env.ok, false);
    assert.equal(env.cancelled, true);
    assert.equal(env.timedOut, undefined);
    assert.equal(env.error?.kind, 'exception');
    assert.equal(env.error?.message, 'run_code cancelled by client');
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--allow-tools filters the catalog and blocks denied tools at execution time', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-allow-'));
  const srv = startServer(
    ['--allow-tools', 'run_code,read_spill,mcp.mock.echo_item', '--mcp', mockSpec()],
    { CODEMODE_OUT_DIR: join(dir, 'out') },
  );
  try {
    const listed = await srv.call('tools/list', { _meta: meta() }).promise;
    const description = listed.result.tools[0].description;
    assert.match(description, /mcp\.mock\.echo_item/);
    assert.doesNotMatch(description, /mcp\.mock\.slow_op/);
    assert.doesNotMatch(description, /mcp\.mock\.fail_op/);

    const throughNamespace = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'return await tools.mcp.mock.slow_op({ ms: 5 });' },
    }).promise;
    const namespaceEnvelope = JSON.parse(throughNamespace.result.content[0].text);
    assert.equal(namespaceEnvelope.ok, false);
    assert.match(namespaceEnvelope.error.message, /not allowed by --allow-tools/);

    const throughCallTool = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'return await callTool("mcp.mock.fail_op", {});' },
    }).promise;
    const callToolEnvelope = JSON.parse(throughCallTool.result.content[0].text);
    assert.equal(callToolEnvelope.ok, false);
    assert.match(callToolEnvelope.error.message, /not allowed by --allow-tools/);

    const allowed = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'return await tools.mcp.mock.echo_item({ id: 9 });' },
    }).promise;
    const allowedEnvelope = JSON.parse(allowed.result.content[0].text);
    assert.equal(allowedEnvelope.ok, true);
    assert.deepEqual(allowedEnvelope.result, { echoed: 9, tag: 'a' });
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('serve-mcp survives while(true) and a crashing timer, then serves the next call (v2.10 round 1)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-isolated-'));
  const srv = startServer([], { CODEMODE_OUT_DIR: join(dir, 'out') });
  try {
    const started = Date.now();
    const looped = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'while (true) {}', timeoutMs: 1000 },
    }).promise;
    const loopEnvelope = JSON.parse(looped.result.content[0].text);
    assert.equal(loopEnvelope.ok, false);
    assert.equal(loopEnvelope.error.kind, 'timeout');
    assert.ok(Date.now() - started < 8000);

    const crashed = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'setTimeout(() => { throw new Error("x") }, 0)' },
    }).promise;
    const crashEnvelope = JSON.parse(crashed.result.content[0].text);
    assert.equal(crashEnvelope.ok, false);
    assert.equal(crashEnvelope.error.message, 'x');

    const next = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'return 1 + 1' },
    }).promise;
    assert.equal(JSON.parse(next.result.content[0].text).result, 2);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('serve-mcp drops post-run writes with the worker so the transport stays clean', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-leak-'));
  const srv = startServer([], { CODEMODE_OUT_DIR: join(dir, 'out') });
  try {
    const ran = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: {
        code: [
          'setTimeout(() => {',
          '  console.log("LEAK_LOG");',
          '  console.info("LEAK_INFO");',
          '  process.stdout.write("LEAK_RAW");',
          '}, 40);',
          'return "ok";',
        ].join('\n'),
      },
    }).promise;
    const envelope = JSON.parse(ran.result.content[0].text);
    assert.equal(envelope.ok, true);

    // Since v2.10 the program runs in a worker that ends with the run, so late timers never fire.
    await new Promise((r) => setTimeout(r, 200));
    assert.doesNotMatch(srv.stdout(), /LEAK_LOG|LEAK_INFO|LEAK_RAW/);

    // The transport is still usable and every stdout line still parses as JSON-RPC.
    const listed = await srv.call('tools/list', { _meta: meta() }).promise;
    assert.deepEqual(listed.result.tools.map((t) => t.name), ['run_code', 'read_spill']);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--allow-tools "" denies every tool instead of allowing all', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-allow-empty-'));
  const srv = startServer(
    ['--allow-tools', '', '--mcp', mockSpec()],
    { CODEMODE_OUT_DIR: join(dir, 'out') },
  );
  try {
    const listed = await srv.call('tools/list', { _meta: meta() }).promise;
    assert.doesNotMatch(listed.result.tools[0].description, /mcp\.mock\.echo_item/);

    const ran = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'return await tools.mcp.mock.echo_item({ id: 1 });' },
    }).promise;
    const envelope = JSON.parse(ran.result.content[0].text);
    assert.equal(envelope.ok, false);
    assert.match(envelope.error.message, /not allowed by --allow-tools/);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('read_spill rejects non-regular files and symlinks that escape CODEMODE_OUT_DIR', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-spill-guard-'));
  const outDir = join(dir, 'out');
  const srv = startServer([], { CODEMODE_OUT_DIR: outDir });
  try {
    // One run forces the server to create outDir.
    await srv.call('tools/call', { _meta: meta(), name: 'run_code', arguments: { code: 'return 1;' } }).promise;

    const sub = join(outDir, 'sub');
    mkdirSync(sub, { recursive: true });
    const asDir = await srv.call('tools/call', {
      _meta: meta(),
      name: 'read_spill',
      arguments: { path: sub },
    }).promise;
    assert.equal(asDir.result.isError, true);
    assert.match(asDir.result.content[0].text, /regular file/);

    const secret = join(dir, 'secret.json');
    writeFileSync(secret, JSON.stringify({ ok: true }));
    const link = join(outDir, 'escape.json');
    try {
      symlinkSync(secret, link, 'file');
    } catch (err) {
      t.skip(`symlinks unavailable: ${err.code || err.message}`);
      return;
    }
    const escaped = await srv.call('tools/call', {
      _meta: meta(),
      name: 'read_spill',
      arguments: { path: link },
    }).promise;
    assert.equal(escaped.result.isError, true);
    assert.match(escaped.result.content[0].text, /must stay inside/);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('read_spill works when CODEMODE_OUT_DIR is reached through a symlinked prefix', async (t) => {
  // Mirrors macOS, where os.tmpdir() lives under /var (a symlink to
  // /private/var): the envelope carries the configured path while realpath
  // rewrites it, and read_spill must accept the path it just handed out.
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-spill-link-'));
  const realDir = join(dir, 'real');
  const linkDir = join(dir, 'link');
  mkdirSync(realDir, { recursive: true });
  try {
    symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    realpathSync(linkDir);
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    t.skip(`directory symlinks unavailable: ${err.code || err.message}`);
    return;
  }
  const outDir = join(linkDir, 'out');
  const srv = startServer([], { CODEMODE_OUT_DIR: outDir, CODEMODE_MAX_OUTPUT_CHARS: '300' });
  try {
    const ran = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'return { payload: "Y".repeat(900) };' },
    }).promise;
    const envelope = JSON.parse(ran.result.content[0].text);
    assert.equal(envelope.ok, true);
    assert.ok(envelope.spill?.path, 'oversized envelope must carry spill.path');
    const full = readFileSync(envelope.spill.path, 'utf8');

    const pageMsg = await srv.call('tools/call', {
      _meta: meta(),
      name: 'read_spill',
      arguments: { path: envelope.spill.path, offset: 0, maxChars: 200 },
    }).promise;
    assert.notEqual(pageMsg.result.isError, true, pageMsg.result.content[0].text);
    const page = JSON.parse(pageMsg.result.content[0].text);
    assert.equal(page.totalChars, full.length);
    assert.equal(page.text, full.slice(0, 200));
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an oversized catalog is truncated and list_tools is exposed as the escape hatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-big-'));
  const srv = startServer(
    ['--mcp', `big="${process.execPath}" "${BIG_CATALOG}" 120`],
    { CODEMODE_OUT_DIR: join(dir, 'out') },
  );
  try {
    const listed = await srv.call('tools/list', { _meta: meta() }).promise;
    const names = listed.result.tools.map((t) => t.name);
    assert.equal(names.includes('list_tools'), true);
    const runCode = listed.result.tools.find((t) => t.name === 'run_code');
    assert.ok(runCode.description.length <= 6000, `description was ${runCode.description.length} chars`);

    const all = await srv.call('tools/call', { _meta: meta(), name: 'list_tools', arguments: {} }).promise;
    const rawText = all.result.content[0].text;
    assert.ok(rawText.length < 20_000, `expected bounded list_tools({}) < 20 KB, got ${rawText.length}`);
    const catalog = JSON.parse(rawText);
    assert.equal(catalog.total, 120);
    assert.equal(catalog.offset, 0);
    assert.equal(catalog.truncated, true);
    assert.ok(catalog.tools.length > 0 && catalog.tools.length <= 50);
    assert.equal(catalog.nextOffset, catalog.tools.length);
    assert.match(catalog.hint, /search_tools/);
    assert.equal(catalog.tools[0].name, 'mcp.big.tool_0');

    // Paginating from nextOffset reaches all 120 tools without duplicates.
    const seen = [...catalog.tools.map((t) => t.name)];
    let offset = catalog.nextOffset;
    while (offset !== undefined) {
      const pageRes = await srv.call('tools/call', { _meta: meta(), name: 'list_tools', arguments: { offset } }).promise;
      const page = JSON.parse(pageRes.result.content[0].text);
      assert.equal(page.total, 120);
      assert.equal(page.offset, offset);
      seen.push(...page.tools.map((t) => t.name));
      offset = page.truncated ? page.nextOffset : undefined;
    }
    assert.equal(new Set(seen).size, 120);
    assert.equal(seen.length, 120);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('client detects modern-only and legacy-only upstreams and negotiates each era', async () => {
  const modern = createMcpBridge({ modern: { command: process.execPath, args: [MODERN_MOCK] } });
  try {
    const tools = await modern.listAll();
    assert.deepEqual(tools.map((t) => t.name), ['mcp.modern.modern_echo']);
    assert.equal(modern.getClient('modern').era, 'modern');
    assert.equal(modern.getClient('modern').protocolVersion, '2026-07-28');
    const echoed = await modern.namespace.modern.modern_echo({ value: 'hi' });
    assert.deepEqual(echoed, { value: 'hi' });
  } finally {
    await modern.closeAll();
  }

  const legacy = createMcpBridge({ legacy: { command: process.execPath, args: [MOCK] } });
  try {
    const tools = await legacy.listAll();
    assert.equal(tools.length, 3);
    assert.equal(legacy.getClient('legacy').era, 'legacy');
    assert.equal(legacy.getClient('legacy').protocolVersion, '2024-11-05');
  } finally {
    await legacy.closeAll();
  }
});

test('shutdown closes upstream children without leaving orphans', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-orphan-'));
  const pidFile = join(dir, 'upstream.pid');
  const srv = startServer(
    ['--mcp', mockSpec([pidFile])],
    { CODEMODE_OUT_DIR: join(dir, 'out') },
  );
  let upstreamPid = null;
  try {
    await srv.call('tools/list', { _meta: meta() }).promise;
    upstreamPid = Number(readFileSync(pidFile, 'utf8'));
    assert.ok(Number.isInteger(upstreamPid) && upstreamPid > 0);
    const code = await srv.close();
    assert.equal(code, 0);
    const gone = await waitFor(() => {
      try {
        process.kill(upstreamPid, 0);
        return false;
      } catch {
        return true;
      }
    }, 5000);
    assert.equal(gone, true, `upstream pid ${upstreamPid} is still alive`);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('end-to-end against a real MCP upstream', { skip: process.env.CODEMODE_MCP_E2E !== '1' ? 'set CODEMODE_MCP_E2E=1 to run' : false }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-e2e-'));
  const spec = process.env.CODEMODE_MCP_E2E_SPEC || mockSpec();
  const srv = startServer(['--mcp', spec], { CODEMODE_OUT_DIR: join(dir, 'out') });
  try {
    const listed = await srv.call('tools/list', { _meta: meta() }).promise;
    assert.ok(listed.result.tools.length >= 2);
    const alias = spec.slice(0, spec.indexOf('='));
    const ran = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: `return (await listTools("${alias}")).length;` },
    }).promise;
    const envelope = JSON.parse(ran.result.content[0].text);
    assert.equal(envelope.ok, true);
    assert.ok(envelope.result >= 1);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--catalog-limit 0 exposes the static set without spawning upstreams and supports concurrent cold-start calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-lazy-'));
  const pidFile = join(dir, 'upstream.pid');
  const srv = startServer(
    ['--catalog-limit', '0', '--mcp', mockSpec([pidFile])],
    { CODEMODE_OUT_DIR: join(dir, 'out') },
  );
  try {
    // Modern stateless server/discover + tools/list
    const discovered = await srv.call('server/discover', { _meta: meta() }).promise;
    assert.ok(Array.isArray(discovered.result.supportedVersions));

    const listedModern = await srv.call('tools/list', { _meta: meta() }).promise;
    const modernNames = listedModern.result.tools.map((t) => t.name);
    assert.deepEqual(modernNames, ['run_code', 'read_spill', 'list_tools', 'search_tools', 'describe_tool']);
    const runCodeDesc = listedModern.result.tools[0].description;
    assert.match(runCodeDesc, /--catalog-limit 0/);
    assert.doesNotMatch(runCodeDesc, /echo_item/);
    // Pure lazy mode must NOT spawn the upstream during tools/list
    assert.equal(existsSync(pidFile), false, 'upstream must not spawn during tools/list when --catalog-limit 0');

    // Legacy initialize + tools/list returns identical static schema
    const init = await srv.call('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } }).promise;
    assert.equal(init.result.protocolVersion, '2025-11-25');
    const listedLegacy = await srv.call('tools/list', {}).promise;
    assert.deepEqual(listedLegacy.result.tools, listedModern.result.tools);

    // Cold-start concurrent list_tools + run_code should both succeed cleanly
    const pList = srv.call('tools/call', { _meta: meta(), name: 'list_tools', arguments: { filter: 'echo' } }).promise;
    const pRun = srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'return await tools.mcp.mock.echo_item({ id: 7, tag: "ok" });' },
    }).promise;
    const [resList, resRun] = await Promise.all([pList, pRun]);
    const listPayload = JSON.parse(resList.result.content[0].text);
    assert.equal(listPayload.tools.length, 1);
    assert.equal(listPayload.tools[0].name, 'mcp.mock.echo_item');
    const runPayload = JSON.parse(resRun.result.content[0].text);
    assert.equal(runPayload.ok, true);
    assert.equal(runPayload.result.echoed, 7);
    assert.equal(existsSync(pidFile), true, 'upstream should have spawned on demand');
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--catalog-limit 0 with zero upstreams still exposes the invariant static set, and tiny non-zero limit omits catalog cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-limit-edge-'));
  const srvEmpty = startServer(['--catalog-limit', '0'], { CODEMODE_OUT_DIR: join(dir, 'out-empty') });
  const srvTiny = startServer(
    ['--catalog-limit', '100', '--mcp', mockSpec()],
    { CODEMODE_OUT_DIR: join(dir, 'out-tiny') },
  );
  try {
    const emptyListed = await srvEmpty.call('tools/list', { _meta: meta() }).promise;
    assert.deepEqual(emptyListed.result.tools.map((t) => t.name), ['run_code', 'read_spill', 'list_tools', 'search_tools', 'describe_tool']);

    const tinyListed = await srvTiny.call('tools/list', { _meta: meta() }).promise;
    assert.deepEqual(tinyListed.result.tools.map((t) => t.name), ['run_code', 'read_spill', 'list_tools', 'search_tools', 'describe_tool']);
    const tinyDesc = tinyListed.result.tools[0].description;
    assert.match(tinyDesc, /Catalog omitted/);
    assert.doesNotMatch(tinyDesc, /echo_item/);
  } finally {
    await srvEmpty.close();
    await srvTiny.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--catalog-limit 0 supports sole cold-start run_code without any prior list_tools call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-sole-run-'));
  const pidFile = join(dir, 'upstream.pid');
  const srv = startServer(
    ['--catalog-limit', '0', '--mcp', mockSpec([pidFile])],
    { CODEMODE_OUT_DIR: join(dir, 'out') },
  );
  try {
    const listed = await srv.call('tools/list', { _meta: meta() }).promise;
    assert.deepEqual(listed.result.tools.map((t) => t.name), ['run_code', 'read_spill', 'list_tools', 'search_tools', 'describe_tool']);
    assert.equal(existsSync(pidFile), false, 'upstream must not spawn on tools/list');

    // First and only tools/call is run_code (no prior or concurrent list_tools)
    const runRes = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'return await tools.mcp.mock.echo_item({ id: 42, tag: "solo" });' },
    }).promise;
    const payload = JSON.parse(runRes.result.content[0].text);
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.result, { echoed: 42, tag: 'solo' });
    assert.equal(existsSync(pidFile), true, 'upstream should spawn lazily on first run_code');
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ensureCatalog returns deterministic binary-sorted order regardless of upstream declaration order', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-order-'));
  const alphaSpec = `alpha="${process.execPath}" "${MOCK}"`;
  const zetaSpec = `Zeta="${process.execPath}" "${MOCK}"`;
  let srvZetaFirst;
  let srvAlphaFirst;
  try {
    srvZetaFirst = startServer(
      ['--mcp', zetaSpec, '--mcp', alphaSpec],
      { CODEMODE_OUT_DIR: join(dir, 'out-za') },
    );
    srvAlphaFirst = startServer(
      ['--mcp', alphaSpec, '--mcp', zetaSpec],
      { CODEMODE_OUT_DIR: join(dir, 'out-az') },
    );
    const [listedZA, listedAZ] = await Promise.all([
      srvZetaFirst.call('tools/list', { _meta: meta() }).promise,
      srvAlphaFirst.call('tools/list', { _meta: meta() }).promise,
    ]);
    assert.equal(
      listedZA.result.tools[0].description,
      listedAZ.result.tools[0].description,
      'run_code description must be byte-identical regardless of upstream declaration order',
    );

    const [catalogZA, catalogAZ] = await Promise.all([
      srvZetaFirst.call('tools/call', { _meta: meta(), name: 'list_tools', arguments: {} }).promise,
      srvAlphaFirst.call('tools/call', { _meta: meta(), name: 'list_tools', arguments: {} }).promise,
    ]);
    const namesZA = JSON.parse(catalogZA.result.content[0].text).tools.map((t) => t.name);
    const namesAZ = JSON.parse(catalogAZ.result.content[0].text).tools.map((t) => t.name);
    const expectedSorted = [...namesZA].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    // Binary UTF-16 order places 'Z' (0x5A) before 'a' (0x61), unlike localeCompare()
    assert.ok(namesZA[0].startsWith('mcp.Zeta.'), `expected binary sort (Zeta before alpha), got: ${namesZA[0]}`);
    assert.ok(namesZA.some((n) => n.startsWith('mcp.alpha.')));
    assert.deepEqual(namesZA, expectedSorted);
    assert.deepEqual(namesAZ, expectedSorted);
  } finally {
    await Promise.allSettled([srvZetaFirst?.close(), srvAlphaFirst?.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseCatalogTimeoutMs validates positive integers and falls back to default', () => {
  assert.equal(parseCatalogTimeoutMs(undefined), DEFAULT_CATALOG_TIMEOUT_MS);
  assert.equal(parseCatalogTimeoutMs(''), DEFAULT_CATALOG_TIMEOUT_MS);
  assert.equal(parseCatalogTimeoutMs('   '), DEFAULT_CATALOG_TIMEOUT_MS);
  assert.equal(parseCatalogTimeoutMs('2500'), 2500);
  assert.equal(parseCatalogTimeoutMs('0'), DEFAULT_CATALOG_TIMEOUT_MS);
  assert.equal(parseCatalogTimeoutMs('-10'), DEFAULT_CATALOG_TIMEOUT_MS);
  assert.equal(parseCatalogTimeoutMs('12.5'), DEFAULT_CATALOG_TIMEOUT_MS);
  assert.equal(parseCatalogTimeoutMs('abc'), DEFAULT_CATALOG_TIMEOUT_MS);
  assert.equal(parseCatalogTimeoutMs('9999999'), DEFAULT_CATALOG_TIMEOUT_MS);
});

test('serve-mcp clarifies await listTools() and cuts off hanging upstreams via CODEMODE_CATALOG_TIMEOUT_MS', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-unavail-'));
  const hungSpec = `hung="${process.execPath}" -e "setInterval(() => {}, 10000)"`;
  const srv = startServer(
    ['--catalog-limit', '0', '--mcp', hungSpec],
    { CODEMODE_OUT_DIR: join(dir, 'out'), CODEMODE_CATALOG_TIMEOUT_MS: '300' },
  );
  try {
    const listed = await srv.call('tools/list', { _meta: meta() }).promise;
    const runCodeDesc = listed.result.tools[0].description;
    assert.match(runCodeDesc, /await listTools\(/);

    const started = Date.now();
    const res = await srv.call('tools/call', {
      _meta: meta(),
      name: 'list_tools',
      arguments: {},
    }).promise;
    const elapsed = Date.now() - started;
    const payload = JSON.parse(res.result.content[0].text);
    assert.deepEqual(payload.tools, []);
    assert.deepEqual(payload.unavailable, ['hung']);
    assert.ok(elapsed < 4000, `expected catalog timeout near 300ms, took ${elapsed}ms`);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('read_spill with query searches the spilled payload instead of paging it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-grep-'));
  const outDir = join(dir, 'out');
  const srv = startServer([], { CODEMODE_OUT_DIR: outDir, CODEMODE_MAX_OUTPUT_CHARS: '300' });
  try {
    const ran = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      // `\\n` so the generated program joins on a newline escape, not a raw line break.
      arguments: { code: "const rows = Array.from({ length: 500 }, (_, i) => `r${i} ${i % 100 === 0 ? 'NEEDLE' : 'noise'}`); return { text: rows.join('\\n') };" },
    }).promise;
    const envelope = JSON.parse(ran.result.content[0].text);
    assert.ok(envelope.spill?.path, 'expected a spill path');

    const searched = await srv.call('tools/call', {
      _meta: meta(),
      name: 'read_spill',
      arguments: { path: envelope.spill.path, query: 'NEEDLE', maxMatches: 3, contextChars: 6 },
    }).promise;
    const found = JSON.parse(searched.result.content[0].text);
    assert.equal(found.returned, 3);
    assert.equal(found.truncated, true);
    assert.ok(found.matches.every((m) => m.match === 'NEEDLE'));
    assert.match(found.matches[0].before, /r0 $/);
    // The spill is JSON, so the row separator arrives escaped; context is capped at 6 chars.
    assert.equal(found.matches[0].after.length, 6);
    assert.match(found.matches[0].after, /^\\nr1 n$/);

    // The reported offset is usable as a page offset on the same spill.
    const pageMsg = await srv.call('tools/call', {
      _meta: meta(),
      name: 'read_spill',
      arguments: { path: envelope.spill.path, offset: found.matches[0].offset, maxChars: 6 },
    }).promise;
    assert.equal(JSON.parse(pageMsg.result.content[0].text).text, 'NEEDLE');

    const badQuery = await srv.call('tools/call', {
      _meta: meta(),
      name: 'read_spill',
      arguments: { path: envelope.spill.path, query: '(' },
    }).promise;
    assert.equal(badQuery.result.isError, true);
    assert.match(badQuery.result.content[0].text, /not a valid regular expression/);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('read_spill multi-word query with zero matches hints spill.search BM25, single-word and matching queries stay quiet', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-grep-hint-'));
  const outDir = join(dir, 'out');
  const srv = startServer([], { CODEMODE_OUT_DIR: outDir, CODEMODE_MAX_OUTPUT_CHARS: '300' });
  try {
    const ran = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: "const rows = Array.from({ length: 200 }, (_, i) => `row ${i} quick brown fox`); return { text: rows.join('\\n') };" },
    }).promise;
    const envelope = JSON.parse(ran.result.content[0].text);
    assert.ok(envelope.spill?.path, 'expected a spill path');

    // Regex with adjacent words finds nothing, but both words are present: point at BM25 search.
    const missed = await srv.call('tools/call', {
      _meta: meta(),
      name: 'read_spill',
      arguments: { path: envelope.spill.path, query: 'quick fox' },
    }).promise;
    const missedPayload = JSON.parse(missed.result.content[0].text);
    assert.equal(missedPayload.returned, 0);
    assert.match(missedPayload.hint, /read_spill\(\{ query: "quick fox", mode: "bm25" \}\)/);
    assert.match(missedPayload.hint, /BM25/);
    assert.match(missedPayload.hint, /"quick fox"/);

    // Single-word zero-match query is plain regex territory: no search hint.
    const single = await srv.call('tools/call', {
      _meta: meta(),
      name: 'read_spill',
      arguments: { path: envelope.spill.path, query: 'zebra' },
    }).promise;
    const singlePayload = JSON.parse(single.result.content[0].text);
    assert.equal(singlePayload.returned, 0);
    assert.doesNotMatch(singlePayload.hint ?? '', /spill\.search/);

    // A multi-word regex that does match stays quiet: nothing was lost.
    const matched = await srv.call('tools/call', {
      _meta: meta(),
      name: 'read_spill',
      arguments: { path: envelope.spill.path, query: 'quick brown' },
    }).promise;
    const matchedPayload = JSON.parse(matched.result.content[0].text);
    assert.ok(matchedPayload.returned > 0);
    assert.doesNotMatch(matchedPayload.hint ?? '', /mode: "bm25"/);

    // all: true behaves the same across spills.
    const allMissed = await srv.call('tools/call', {
      _meta: meta(),
      name: 'read_spill',
      arguments: { all: true, query: 'quick fox' },
    }).promise;
    const allPayload = JSON.parse(allMissed.result.content[0].text);
    assert.equal(allPayload.returned, 0);
    assert.match(allPayload.hint, /mode: "bm25"/);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('read_spill with query never exceeds MAX_GREP_PAYLOAD_CHARS, hint fields included', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-grep-cap-'));
  const outDir = join(dir, 'out');
  const srv = startServer([], { CODEMODE_OUT_DIR: outDir, CODEMODE_MAX_OUTPUT_CHARS: '300' });
  try {
    // Every row matches and carries long context, so the payload has to be trimmed and the
    // bookkeeping fields (payloadTruncated/droppedMatches/hint) are serialized too. When those
    // were appended after the size check, the final payload overshot the cap.
    const ran = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: {
        code: "const rows = Array.from({ length: 400 }, (_, i) => `${'p'.repeat(60)}NEEDLE${'q'.repeat(60)}${i}`); return { text: rows.join('\\n') };",
      },
    }).promise;
    const envelope = JSON.parse(ran.result.content[0].text);
    assert.ok(envelope.spill?.path, 'expected a spill path');

    const searched = await srv.call('tools/call', {
      _meta: meta(),
      name: 'read_spill',
      arguments: { path: envelope.spill.path, query: 'NEEDLE', contextChars: 200 },
    }).promise;
    const text = searched.result.content[0].text;
    const found = JSON.parse(text);
    assert.equal(found.returned, found.matches.length);
    assert.ok(found.payloadTruncated === true, 'the payload must report that it was capped');
    assert.ok(found.droppedMatches > 0, 'and how many matches were dropped');
    assert.ok(
      text.length <= 20000,
      `the serialized payload must stay under MAX_GREP_PAYLOAD_CHARS, got ${text.length}`,
    );
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('read_spill with query keeps every match when the payload already fits the cap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-grep-fit-'));
  const outDir = join(dir, 'out');
  const srv = startServer([], { CODEMODE_OUT_DIR: outDir, CODEMODE_MAX_OUTPUT_CHARS: '300' });
  try {
    const ran = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: "const rows = Array.from({ length: 400 }, (_, i) => `NEEDLE${i}`); return { text: rows.join('\\n') };" },
    }).promise;
    const envelope = JSON.parse(ran.result.content[0].text);

    // 355 matches serialize to 19 945 chars: under the 20 000 cap, so nothing has to be dropped. The
    // reserve for the bookkeeping fields (~150 chars) used to be subtracted unconditionally, and the
    // while loop then dropped a match from a payload that was never going to grow.
    const searched = await srv.call('tools/call', {
      _meta: meta(),
      name: 'read_spill',
      arguments: { path: envelope.spill.path, query: 'NEEDLE', contextChars: 0, maxMatches: 355 },
    }).promise;
    const text = searched.result.content[0].text;
    const found = JSON.parse(text);
    assert.ok(text.length <= 20000, `the payload fits the cap, got ${text.length}`);
    assert.equal(found.returned, 355, 'a payload that fits must not lose a match');
    assert.equal(found.payloadTruncated, undefined, 'and must not be flagged as capped');
    assert.equal(found.droppedMatches, undefined);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function hasLoneSurrogate(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

test('read_spill with query never splits a surrogate pair at the 500-char match cap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-grep-surrogate-'));
  const outDir = join(dir, 'out');
  const srv = startServer([], { CODEMODE_OUT_DIR: outDir, CODEMODE_MAX_OUTPUT_CHARS: '300' });
  try {
    // The match is 499 ASCII chars plus an emoji: the 500-unit cut lands between the emoji's halves.
    const ran = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: "return { text: 'x'.repeat(499) + '😀' + 'y'.repeat(10) };" },
    }).promise;
    const envelope = JSON.parse(ran.result.content[0].text);
    const searched = await srv.call('tools/call', {
      _meta: meta(),
      name: 'read_spill',
      arguments: { path: envelope.spill.path, query: 'x+😀y+', contextChars: 0 },
    }).promise;
    const found = JSON.parse(searched.result.content[0].text);
    assert.equal(found.returned, 1);
    const match = found.matches[0].match;
    assert.ok(match.endsWith('…[truncated]'), 'the long match is still trimmed');
    assert.equal(hasLoneSurrogate(match), false, `a lone surrogate leaked into the match: ${JSON.stringify(match.slice(-4))}`);
    assert.equal(match.slice(0, -'…[truncated]'.length), 'x'.repeat(499), 'the cut moves back to the pair start');
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('read_spill with query never splits a surrogate pair at the context boundary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-grep-context-surrogate-'));
  const outDir = join(dir, 'out');
  const srv = startServer([], { CODEMODE_OUT_DIR: outDir, CODEMODE_MAX_OUTPUT_CHARS: '300' });
  try {
    // Odd contextChars on a text made of emoji: both the left and the right cut land mid-pair.
    const ran = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: "return { text: '😀'.repeat(100) + 'NEEDLE' + '😀'.repeat(100) };" },
    }).promise;
    const envelope = JSON.parse(ran.result.content[0].text);
    const searched = await srv.call('tools/call', {
      _meta: meta(),
      name: 'read_spill',
      arguments: { path: envelope.spill.path, query: 'NEEDLE', contextChars: 5 },
    }).promise;
    const found = JSON.parse(searched.result.content[0].text);
    assert.equal(found.returned, 1);
    const { before, after } = found.matches[0];
    assert.equal(hasLoneSurrogate(before), false, `before-context holds a lone surrogate: ${JSON.stringify(before)}`);
    assert.equal(hasLoneSurrogate(after), false, `after-context holds a lone surrogate: ${JSON.stringify(after)}`);
    // Extending left to keep the pair costs one extra unit; shrinking right loses one.
    assert.ok(before.length >= 5 && before.length <= 6, `before=${before.length}`);
    assert.ok(after.length >= 4 && after.length <= 5, `after=${after.length}`);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run_code: stats.context.returnedChars equals the envelope text the client receives (S1)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-stats-'));
  const srv = startServer(['--mcp', mockSpec()], { CODEMODE_OUT_DIR: join(dir, 'out') });
  try {
    const code = 'const r = await callTool("mcp.mock.echo_item", { id: 1 }); return { echoed: r.echoed };';
    for (const round of [1, 2]) {
      const ran = await srv.call('tools/call', { _meta: meta(), name: 'run_code', arguments: { code, verbose: true } }).promise;
      const text = ran.result.content[0].text;
      const envelope = JSON.parse(text);
      assert.equal(
        envelope.stats.context.returnedChars,
        text.length,
        `round ${round}: returnedChars must equal the length of the envelope actually written`,
      );
      assert.equal(
        envelope.stats.context.avoidedChars,
        Math.max(0, envelope.stats.context.upstreamChars - text.length),
      );
      // Session totals mirror the per-run figure when this run actually avoided anything; on a
      // tiny payload there is no saving to accumulate and `context` is omitted on purpose.
      if (envelope.stats.context.avoidedChars > 0) {
        assert.equal(envelope.stats.session.context.avoidedChars, envelope.stats.context.avoidedChars);
      }
    }
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run_code: once a run is capped, the session saving reports itself as a lower bound (S1)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-bound-'));
  const srv = startServer(['--mcp', mockSpec()], { CODEMODE_OUT_DIR: join(dir, 'out') });
  try {
    // Un upstream mayor que CODEMODE_MAX_OUTPUT_CHARS (32000 por defecto) fuerza el tope.
    const big = 'const s = await execTool("t.big", process.execPath, ["-e", "process.stdout.write(\\"x\\".repeat(40000))"]); return s.slice(0, 35000);';
    const first = await srv.call('tools/call', { _meta: meta(), name: 'run_code', arguments: { code: big } }).promise;
    const firstEnvelope = JSON.parse(first.result.content[0].text);
    assert.equal(firstEnvelope.truncated, true, 'this run must hit the stdout cap');
    const second = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'return 1 + 1;', verbose: true },
    }).promise;
    const envelope = JSON.parse(second.result.content[0].text);
    assert.equal(envelope.stats.session.tokens.bound, 'min', 'a capped run makes the session figure a lower bound');
    // El bloque de tokens lo emite `projectSessionStats`, no el ejecutor: si las dos copias de la
    // regla divergen, esto lo dice.
    assert.deepEqual(envelope.stats.session.tokens, tokenEstimate(envelope.stats.session.context.avoidedChars, { bound: true }));
    // Cuando la estimación redondea a 0, `context` es el único campo que puede declarar la cota.
    assert.equal(envelope.stats.session.context.bound, 'min', 'session context declares its own bound');
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('list_tools and run_code listTools expose compact TS signatures from outputSchema and inferred structuredContent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-typed-'));
  const typedSpec = `typed="${process.execPath}" "${resolve('test/fixtures/typed-mcp-server.mjs')}"`;
  const srv = startServer(['--mcp', typedSpec], { CODEMODE_OUT_DIR: join(dir, 'out') });
  try {
    const listed = await srv.call('tools/list', { _meta: meta() }).promise;
    const runCode = listed.result.tools.find((t) => t.name === 'run_code');
    assert.match(
      runCode.description,
      /mcp\.typed\.typed_echo\(id: number, tag\?: a\|b\|c\): \{ echoed: number; tag: string \}/,
    );

    const before = await srv.call('tools/call', { _meta: meta(), name: 'list_tools', arguments: {} }).promise;
    const catalogBefore = JSON.parse(before.result.content[0].text);
    const typed = catalogBefore.tools.find((t) => t.name === 'mcp.typed.typed_echo');
    assert.equal(
      typed.signature,
      'mcp.typed.typed_echo(id: number, tag?: a|b|c): { echoed: number; tag: string }',
    );
    const untypedBefore = catalogBefore.tools.find((t) => t.name === 'mcp.typed.untyped_echo');
    assert.equal(
      untypedBefore.signature,
      'mcp.typed.untyped_echo(query: string): unknown',
    );

    const ran = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: {
        code: [
          'const direct = await callTool("mcp.typed.untyped_echo", { query: "x" });',
          'const entries = await listTools("typed");',
          'return { direct, entries: entries.map((t) => ({ name: t.name, signature: t.signature })) };',
        ].join('\n'),
      },
    }).promise;
    assert.notEqual(ran.result.isError, true);
    const envelope = JSON.parse(ran.result.content[0].text);
    assert.equal(envelope.ok, true);
    assert.deepEqual(envelope.result.direct, { ok: true, items: ['x'] });
    const inferred = envelope.result.entries.find((t) => t.name === 'mcp.typed.untyped_echo');
    assert.equal(
      inferred.signature,
      'mcp.typed.untyped_echo(query: string): { ok: boolean; items: string[] } [inferred]',
    );

    const after = await srv.call('tools/call', { _meta: meta(), name: 'list_tools', arguments: { filter: 'untyped' } }).promise;
    const catalogAfter = JSON.parse(after.result.content[0].text);
    assert.equal(
      catalogAfter.tools[0].signature,
      'mcp.typed.untyped_echo(query: string): { ok: boolean; items: string[] } [inferred]',
    );
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inferred return-type cache is a bounded in-memory LRU capped at 200 entries', async () => {
  const { createInferredTypeCache, MAX_INFERRED_TYPE_ENTRIES } = await import('../src/ts-types.mjs');
  assert.equal(MAX_INFERRED_TYPE_ENTRIES, 200);
  const cache = createInferredTypeCache();
  assert.equal(cache.limit, 200);
  for (let i = 0; i < 200; i++) cache.set('a', `tool_${i}`, `{ n: ${i} }`);
  assert.equal(cache.size, 200);
  assert.equal(cache.get('a', 'tool_0'), '{ n: 0 }');
  cache.set('a', 'tool_200', '{ n: 200 }');
  assert.equal(cache.size, 200);
  assert.equal(cache.get('a', 'tool_0'), '{ n: 0 }', 'touched entry survives eviction');
  assert.equal(cache.get('a', 'tool_1'), undefined, 'least recently used entry is evicted');
  const tight = createInferredTypeCache(2);
  tight.set('a', 'x', 'string');
  tight.set('a', 'y', 'number');
  tight.set('a', 'z', 'boolean');
  assert.equal(tight.size, 2);
  assert.equal(tight.get('a', 'x'), undefined);
  assert.equal(createInferredTypeCache(1000).limit, 200, 'explicit cap never exceeds 200');
});

test('search_tools ranks a 200-tool catalog and describe_tool returns one TS declaration', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-search-'));
  const srv = startServer(
    ['--catalog-limit', '0', '--mcp', searchSpec()],
    { CODEMODE_OUT_DIR: join(dir, 'out') },
  );
  const call = async (name, args) => {
    const res = await srv.call('tools/call', { _meta: meta(), name, arguments: args }).promise;
    return res.result;
  };
  try {
    const listed = await srv.call('tools/list', { _meta: meta() }).promise;
    assert.deepEqual(listed.result.tools.map((t) => t.name), ['run_code', 'read_spill', 'list_tools', 'search_tools', 'describe_tool']);

    const res = await call('search_tools', { query: 'github pull request' });
    assert.notEqual(res.isError, true);
    const payload = JSON.parse(res.content[0].text);
    assert.equal(payload.query, 'github pull request');
    assert.equal(payload.total, 200);
    assert.equal(payload.tools.length, 5);
    const names = payload.tools.map((t) => t.name);
    assert.deepEqual(names.slice().sort(), [
      'mcp.search.create_pull_request',
      'mcp.search.get_pull_request',
      'mcp.search.list_pull_requests',
      'mcp.search.merge_pull_request',
      'mcp.search.review_pull_request',
    ]);
    assert.equal(names.includes('mcp.search.list_issues'), false, 'a GitHub-only weak match must not enter the top 5');
    for (const hit of payload.tools) {
      assert.match(hit.signature, /^mcp\.search\.\w+\(repo: string/);
      assert.ok(hit.description.includes('pull request'), `unexpected description for ${hit.name}`);
    }
    const again = JSON.parse((await call('search_tools', { query: 'github pull request' })).content[0].text);
    assert.deepEqual(again.tools.map((t) => t.name), names, 'ranking must be deterministic');

    const limited = JSON.parse((await call('search_tools', { query: 'github pull request', limit: 3 })).content[0].text);
    assert.deepEqual(limited.tools.map((t) => t.name), names.slice(0, 3), 'limit caps the ranked hits');

    const empty = JSON.parse((await call('search_tools', { query: 'kubernetes cluster' })).content[0].text);
    assert.equal(empty.total, 200);
    assert.deepEqual(empty.tools, [], 'no lexical match yields no hits');

    const singularIssue = JSON.parse((await call('search_tools', { query: 'issue' })).content[0].text);
    assert.equal(singularIssue.tools[0]?.name, 'mcp.search.list_issues', 'singular query matches plural list_issues');

    const desc = JSON.parse((await call('describe_tool', { name: 'mcp.search.get_pull_request' })).content[0].text);
    assert.deepEqual(Object.keys(desc).sort(), ['description', 'name', 'signature']);
    assert.match(desc.description, /pull request/i);
    const rawDesc = JSON.parse((await call('describe_tool', { name: 'get_pull_request' })).content[0].text);
    assert.deepEqual(rawDesc, desc, 'unique rawName resolves identically to the full prefixed name');
    const listedTool = JSON.parse((await call('list_tools', { filter: 'get_pull_request' })).content[0].text).tools[0];
    assert.equal(desc.signature, listedTool.signature, 'describe_tool reuses the list_tools signature renderer');
    assert.equal(desc.signature, 'mcp.search.get_pull_request(repo: string, number: number): unknown');

    const unknown = await call('describe_tool', { name: 'mcp.search.nope' });
    assert.equal(unknown.isError, true);
    assert.match(unknown.content[0].text, /describe_tool: unknown tool "mcp\.search\.nope"/);
    assert.match(unknown.content[0].text, /search_tools or list_tools/);

    const badQuery = await call('search_tools', { query: '   ' });
    assert.equal(badQuery.isError, true);
    assert.match(badQuery.content[0].text, /search_tools: query must be a non-empty string/);
    const badLimit = await call('search_tools', { query: 'github', limit: 0 });
    assert.equal(badLimit.isError, true);
    assert.match(badLimit.content[0].text, /search_tools: limit must be a positive integer/);

    // list_tools stays as a bounded, paginated escape hatch and redirects to search_tools
    const listToolDef = listed.result.tools.find((t) => t.name === 'list_tools');
    assert.match(listToolDef.description, /search_tools/);
    assert.equal(listToolDef.inputSchema.properties.limit.type, 'integer');
    assert.equal(listToolDef.inputSchema.properties.offset.type, 'integer');

    const compatRaw = (await call('list_tools', {})).content[0].text;
    assert.ok(compatRaw.length < 20_000, `expected bounded list_tools({}) < 20 KB, got ${compatRaw.length}`);
    const compat = JSON.parse(compatRaw);
    assert.equal(compat.total, 200);
    assert.equal(compat.offset, 0);
    assert.equal(compat.truncated, true);
    assert.ok(compat.tools.length > 0 && compat.tools.length <= 50);
    assert.equal(compat.nextOffset, compat.tools.length);
    assert.match(compat.hint, /search_tools/);

    const slice = JSON.parse((await call('list_tools', { limit: 10, offset: 5 })).content[0].text);
    assert.equal(slice.tools.length, 10);
    assert.equal(slice.total, 200);
    assert.equal(slice.offset, 5);
    assert.equal(slice.truncated, true);
    assert.equal(slice.nextOffset, 15);

    const pastEnd = JSON.parse((await call('list_tools', { offset: 500 })).content[0].text);
    assert.deepEqual(pastEnd.tools, []);
    assert.equal(pastEnd.total, 200);
    assert.equal(pastEnd.offset, 500);
    assert.equal(pastEnd.truncated, false);
    assert.equal('nextOffset' in pastEnd, false);

    const badListLimit = await call('list_tools', { limit: 0 });
    assert.equal(badListLimit.isError, true);
    assert.match(badListLimit.content[0].text, /list_tools: limit must be a positive integer/);

    const badListOffset = await call('list_tools', { offset: -1 });
    assert.equal(badListOffset.isError, true);
    assert.match(badListOffset.content[0].text, /list_tools: offset must be a non-negative integer/);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('describe_tool renders the outputSchema return type from B1 without a second renderer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-describe-'));
  const typedSpec = `typed="${process.execPath}" "${TYPED_MOCK}"`;
  const srv = startServer(['--catalog-limit', '0', '--mcp', typedSpec], { CODEMODE_OUT_DIR: join(dir, 'out') });
  try {
    const res = await srv.call('tools/call', {
      _meta: meta(),
      name: 'describe_tool',
      arguments: { name: 'mcp.typed.typed_echo' },
    }).promise;
    assert.notEqual(res.result.isError, true);
    const desc = JSON.parse(res.result.content[0].text);
    assert.equal(desc.name, 'mcp.typed.typed_echo');
    assert.equal(desc.signature, 'mcp.typed.typed_echo(id: number, tag?: a|b|c): { echoed: number; tag: string }');
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('search_tools returns the whole catalog when it is smaller than the ranking threshold', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-search-small-'));
  const srv = startServer(
    ['--catalog-limit', '0', '--mcp', searchSpec(3)],
    { CODEMODE_OUT_DIR: join(dir, 'out') },
  );
  try {
    const res = await srv.call('tools/call', {
      _meta: meta(),
      name: 'search_tools',
      arguments: { query: 'kubernetes cluster' },
    }).promise;
    assert.notEqual(res.result.isError, true);
    const payload = JSON.parse(res.result.content[0].text);
    assert.equal(payload.smallCatalog, true);
    assert.equal(payload.total, 3);
    assert.deepEqual(payload.tools.map((t) => t.name), [
      'mcp.search.create_pull_request',
      'mcp.search.get_pull_request',
      'mcp.search.list_pull_requests',
    ], 'a small catalog skips the ranking detour and returns everything');
    const capped = JSON.parse((await srv.call('tools/call', {
      _meta: meta(),
      name: 'search_tools',
      arguments: { query: 'kubernetes cluster', limit: 2 },
    }).promise).result.content[0].text);
    assert.equal(capped.smallCatalog, true);
    assert.equal(capped.tools.length, 2, 'an explicit limit still caps a small catalog');
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }});

test('modern stateless tools/list declares a JSON Schema 2020-12 outputSchema on every own tool', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-out-schema-'));
  const srv = startServer(['--catalog-limit', '0', '--spill-index', '--mcp', mockSpec()], { CODEMODE_OUT_DIR: join(dir, 'out') });
  try {
    // No initialize at all: the era travels in params._meta (protocolVersion 2026-07-28).
    const listed = await srv.call('tools/list', { _meta: meta() }).promise;
    assert.deepEqual(listed.result.tools.map((t) => t.name), [
      'run_code', 'read_spill', 'list_tools', 'search_tools', 'describe_tool', 'list_spills',
    ]);
    for (const tool of listed.result.tools) {
      assert.equal(tool.outputSchema?.$schema, 'https://json-schema.org/draft/2020-12/schema', `${tool.name} declares a 2020-12 outputSchema`);
      assert.equal(tool.outputSchema.type, 'object', `${tool.name} outputSchema is an object shape`);
    }
    const byName = Object.fromEntries(listed.result.tools.map((t) => [t.name, t]));
    assert.deepEqual(byName.run_code.outputSchema.required, ['ok']);
    assert.ok(byName.run_code.outputSchema.properties.spill.properties.path.type === 'string');
    assert.deepEqual(byName.list_tools.outputSchema.required, ['tools']);
    assert.deepEqual(byName.search_tools.outputSchema.required, ['query', 'total', 'tools']);
    assert.deepEqual(byName.describe_tool.outputSchema.required, ['name', 'signature']);
    assert.deepEqual(byName.list_spills.outputSchema.required, ['spills']);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('modern stateless tools/call returns structuredContent next to the serialized text, legacy untouched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-structured-'));
  const srv = startServer([], { CODEMODE_OUT_DIR: join(dir, 'out'), CODEMODE_MAX_OUTPUT_CHARS: '1200' });
  try {
    const listed = await srv.call('tools/list', { _meta: meta() }).promise;
    const byName = Object.fromEntries(listed.result.tools.map((t) => [t.name, t]));

    const ran = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'console.log("hi"); return { n: 42 };' },
    }).promise;
    assert.notEqual(ran.result.isError, true);
    assert.deepEqual(JSON.parse(ran.result.content[0].text), ran.result.structuredContent, 'text and structuredContent carry the same envelope');
    assertStructuredMatches(byName.run_code.outputSchema, ran.result.structuredContent);
    assert.equal(ran.result.structuredContent.ok, true);
    assert.deepEqual(ran.result.structuredContent.result, { n: 42 });
    assert.deepEqual(ran.result.structuredContent.logs, ['hi']);

    const big = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'return "x".repeat(80000);' },
    }).promise;
    const spillName = basename(big.result.structuredContent.spill.path);
    const page = await srv.call('tools/call', {
      _meta: meta(),
      name: 'read_spill',
      arguments: { name: spillName, maxChars: 50 },
    }).promise;
    assert.deepEqual(JSON.parse(page.result.content[0].text), page.result.structuredContent, 'read_spill text and structuredContent match');
    assertStructuredMatches(byName.read_spill.outputSchema, page.result.structuredContent);
    assert.equal(page.result.structuredContent.text.length, 50);
    assert.equal(page.result.structuredContent.truncated, true);

    const bad = await srv.call('tools/call', { _meta: meta(), name: 'run_code', arguments: { code: '   ' } }).promise;
    assert.equal(bad.result.isError, true);
    assert.equal(bad.result.structuredContent, undefined, 'errors stay plain text without structuredContent');
    assert.equal(bad.result.content[0].text, 'run_code requires a non-empty "code" string');

    // Legacy handshake: same tool definitions, same structured results.
    const init = await srv.call('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'legacy-client', version: '0.0.0' },
    }).promise;
    assert.equal(init.result.protocolVersion, '2024-11-05');
    const legacyListed = await srv.call('tools/list', {}).promise;
    assert.deepEqual(legacyListed.result.tools, listed.result.tools, 'legacy tools/list keeps the same definitions');
    const legacyRun = await srv.call('tools/call', { name: 'run_code', arguments: { code: 'return 7;' } }).promise;
    assert.equal(legacyRun.result.structuredContent.ok, true);
    assert.equal(legacyRun.result.structuredContent.result, 7);
    assert.deepEqual(JSON.parse(legacyRun.result.content[0].text), legacyRun.result.structuredContent);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run_code with --no-spill keeps the schema-valid { ok, text } fallback when the text is cut mid-envelope', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-nospill-structured-'));
  const srv = startServer(['--no-spill'], { CODEMODE_OUT_DIR: join(dir, 'out'), CODEMODE_MAX_OUTPUT_CHARS: '1200' });
  try {
    const listed = await srv.call('tools/list', { _meta: meta() }).promise;
    const runCodeSchema = listed.result.tools.find((t) => t.name === 'run_code').outputSchema;
    const ran = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'return "z".repeat(80000);', verbose: true },
    }).promise;
    const text = ran.result.content[0].text;
    assert.throws(() => JSON.parse(text), 'without a spill the bounded text is cut mid-envelope');
    assert.match(text, /code mode output truncated/);
    assert.deepEqual(Object.keys(ran.result.structuredContent).sort(), ['ok', 'text']);
    assert.equal(ran.result.structuredContent.ok, true);
    assert.equal(ran.result.structuredContent.text, text, 'the fallback carries the exact bounded text');
    assertStructuredMatches(runCodeSchema, ran.result.structuredContent);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('discovery and spill-index tools answer with structuredContent matching their outputSchema', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-serve-discovery-structured-'));
  const srv = startServer(['--catalog-limit', '0', '--spill-index', '--mcp', mockSpec()], {
    CODEMODE_OUT_DIR: join(dir, 'out'),
    CODEMODE_MAX_OUTPUT_CHARS: '1200',
  });
  try {
    const listed = await srv.call('tools/list', { _meta: meta() }).promise;
    const byName = Object.fromEntries(listed.result.tools.map((t) => [t.name, t]));
    await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'return "y".repeat(80000);' },
    }).promise;

    const listTools = await srv.call('tools/call', { _meta: meta(), name: 'list_tools', arguments: { filter: 'echo' } }).promise;
    const lt = listTools.result.structuredContent;
    assert.ok(Array.isArray(lt.tools) && lt.tools.length > 0);
    assert.deepEqual(JSON.parse(listTools.result.content[0].text), lt);
    assertStructuredMatches(byName.list_tools.outputSchema, lt);

    const searched = await srv.call('tools/call', { _meta: meta(), name: 'search_tools', arguments: { query: 'echo' } }).promise;
    const st = searched.result.structuredContent;
    assertStructuredMatches(byName.search_tools.outputSchema, st);
    assert.deepEqual(JSON.parse(searched.result.content[0].text), st);

    const described = await srv.call('tools/call', { _meta: meta(), name: 'describe_tool', arguments: { name: st.tools[0].name } }).promise;
    const dt = described.result.structuredContent;
    assertStructuredMatches(byName.describe_tool.outputSchema, dt);
    assert.equal(dt.name, st.tools[0].name);
    assert.match(dt.signature, /^mcp\.mock\.echo_item\(/);
    assert.deepEqual(JSON.parse(described.result.content[0].text), dt);

    const spills = await srv.call('tools/call', { _meta: meta(), name: 'list_spills', arguments: { limit: 5 } }).promise;
    const sp = spills.result.structuredContent;
    assertStructuredMatches(byName.list_spills.outputSchema, sp);
    assert.ok(sp.spills.length >= 1, 'the spilled run_code output is indexed');
    assert.deepEqual(JSON.parse(spills.result.content[0].text), sp);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D2: list_tools({}) stays under 20 KB even on a 200-tool typed catalog and paginates losslessly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-d2-typed-list-'));
  const typedSearchSpec = `search="${process.execPath}" "${SEARCH_CATALOG}" 200 --typed`;
  const srv = startServer(['--catalog-limit', '0', '--mcp', typedSearchSpec], { CODEMODE_OUT_DIR: join(dir, 'out') });
  try {
    const firstRes = await srv.call('tools/call', { _meta: meta(), name: 'list_tools', arguments: {} }).promise;
    assert.notEqual(firstRes.result.isError, true);
    const firstText = firstRes.result.content[0].text;
    assert.ok(firstText.length < 20_000, `expected typed list_tools({}) < 20 KB, got ${firstText.length}`);
    const first = firstRes.result.structuredContent;
    assert.equal(first.total, 200);
    assert.equal(first.truncated, true);
    assert.equal(first.nextOffset, first.tools.length);
    assert.match(first.hint, /search_tools/);

    // Unbounded broad filter (matches all 200 tools) without explicit limit is also bounded safely.
    const broadRes = await srv.call('tools/call', { _meta: meta(), name: 'list_tools', arguments: { filter: 'mcp.search.' } }).promise;
    assert.ok(broadRes.result.content[0].text.length < 20_000, `expected broad filtered list_tools < 20 KB, got ${broadRes.result.content[0].text.length}`);
    assert.equal(broadRes.result.structuredContent.truncated, true);
    assert.equal(broadRes.result.structuredContent.total, 200);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function assertAllArraysHaveItems(schema, path) {
  if (!schema || typeof schema !== 'object') return;
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.includes('array')) {
    assert.ok(
      schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items),
      `${path}: array schema must declare a valid items object`,
    );
    assert.equal(
      typeof schema.items.type,
      'string',
      `${path}.items: items schema must declare a concrete type`,
    );
  }
  if (schema.items && typeof schema.items === 'object') {
    assertAllArraysHaveItems(schema.items, `${path}.items`);
  }
  if (schema.properties && typeof schema.properties === 'object') {
    for (const [prop, sub] of Object.entries(schema.properties)) {
      assertAllArraysHaveItems(sub, `${path}.properties.${prop}`);
    }
  }
  if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
    assertAllArraysHaveItems(schema.additionalProperties, `${path}.additionalProperties`);
  }
  for (const branchKey of ['anyOf', 'oneOf', 'allOf']) {
    if (Array.isArray(schema[branchKey])) {
      schema[branchKey].forEach((sub, idx) => assertAllArraysHaveItems(sub, `${path}.${branchKey}[${idx}]`));
    }
  }
}

test('D3: tools/list declares standard MCP annotations on all 6 own tools and reflects --allow-destructive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-d3-annotations-'));
  const expectedReadOnly = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  const srvLazy = startServer(
    ['--catalog-limit', '0', '--spill-index', '--mcp', mockSpec()],
    { CODEMODE_OUT_DIR: join(dir, 'out-lazy') },
  );
  const srvAllowDestructive = startServer(
    ['--allow-destructive', '--mcp', mockSpec()],
    { CODEMODE_OUT_DIR: join(dir, 'out-destructive') },
  );
  try {
    const listedModern = await srvLazy.call('tools/list', { _meta: meta() }).promise;
    const byName = Object.fromEntries(listedModern.result.tools.map((t) => [t.name, t]));
    assert.deepEqual(Object.keys(byName), ['run_code', 'read_spill', 'list_tools', 'search_tools', 'describe_tool', 'list_spills']);
    assert.deepEqual(byName.run_code.annotations, {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    for (const roName of ['read_spill', 'list_tools', 'search_tools', 'describe_tool', 'list_spills']) {
      assert.deepEqual(byName[roName].annotations, expectedReadOnly, `${roName} annotations`);
    }

    // Legacy initialize path emits identical annotations.
    await srvLazy.call('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'legacy', version: '0.0.0' },
    }).promise;
    const listedLegacy = await srvLazy.call('tools/list', {}).promise;
    assert.deepEqual(listedLegacy.result.tools, listedModern.result.tools);

    // Embedded default catalog + --allow-destructive flips run_code.annotations.destructiveHint to true.
    const listedDestructive = await srvAllowDestructive.call('tools/list', { _meta: meta() }).promise;
    const destByName = Object.fromEntries(listedDestructive.result.tools.map((t) => [t.name, t]));
    assert.deepEqual(destByName.run_code.annotations, {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    assert.deepEqual(destByName.read_spill.annotations, expectedReadOnly);
  } finally {
    await Promise.allSettled([srvLazy.close(), srvAllowDestructive.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D3: every array in own inputSchema/outputSchema declares valid items and tools/list shrinks below baseline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-d3-schemas-'));
  const srv5 = startServer(['--catalog-limit', '0', '--mcp', mockSpec()], { CODEMODE_OUT_DIR: join(dir, 'out-5') });
  const srv6 = startServer(['--catalog-limit', '0', '--spill-index', '--mcp', mockSpec()], { CODEMODE_OUT_DIR: join(dir, 'out-6') });
  try {
    const listed5 = await srv5.call('tools/list', { _meta: meta() }).promise;
    const listed6 = await srv6.call('tools/list', { _meta: meta() }).promise;
    const byName = Object.fromEntries(listed6.result.tools.map((t) => [t.name, t]));

    for (const tool of listed6.result.tools) {
      assertAllArraysHaveItems(tool.inputSchema, `${tool.name}.inputSchema`);
      assertAllArraysHaveItems(tool.outputSchema, `${tool.name}.outputSchema`);
    }

    assert.equal(byName.run_code.outputSchema.properties.logs.items.type, 'string');
    assert.equal(byName.read_spill.outputSchema.properties.matches.items.type, 'object');
    assert.equal(byName.list_tools.outputSchema.properties.tools.items.type, 'object');
    assert.equal(byName.list_tools.outputSchema.properties.unavailable.items.type, 'string');
    assert.equal(byName.search_tools.outputSchema.properties.tools.items.type, 'object');
    assert.equal(byName.list_spills.outputSchema.properties.spills.items.type, 'object');

    // Baseline on 73557a4 before D3: 9056 B (5 tools) and 9727 B (6 tools).
    // Even after adding annotations, array items, MCP 2026-07-28 ttlMs/cacheScope (+40 B),
    // and degraded-visibility fields (deniedServers, filteredByPolicy, unavailableReasons),
    // compacting outputSchema descriptions saves ~1 KB net.
    const bytes5 = Buffer.byteLength(JSON.stringify(listed5.result), 'utf8');
    const bytes6 = Buffer.byteLength(JSON.stringify(listed6.result), 'utf8');
    assert.ok(bytes5 < 8150, `expected 5-tool tools/list < 8150 B (baseline 9056 B), got ${bytes5} B`);
    assert.ok(bytes6 < 8900, `expected 6-tool tools/list < 8900 B (baseline 9727 B), got ${bytes6} B`);
  } finally {
    await Promise.allSettled([srv5.close(), srv6.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D3: notifications/tools/list_changed refreshes search_tools/list_tools/describe_tool in --catalog-limit 0 without emitting downstream list_changed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-d3-list-changed-lazy-'));
  const srv = startServer(
    ['--catalog-limit', '0', '--mcp', dynamicSpec('dyn'), '--mcp', mockSpec()],
    { CODEMODE_OUT_DIR: join(dir, 'out') },
  );
  const callTool = async (name, args) => {
    const res = await srv.call('tools/call', { _meta: meta(), name, arguments: args }).promise;
    return res.result;
  };
  try {
    const discover = await srv.call('server/discover', { _meta: meta() }).promise;
    assert.equal(discover.result.capabilities.tools?.listChanged, undefined, '--catalog-limit 0 keeps static capabilities');

    const beforeList = JSON.parse((await callTool('list_tools', { filter: 'dyn' })).content[0].text);
    assert.deepEqual(beforeList.tools.map((t) => t.name), ['mcp.dyn.mutate_catalog', 'mcp.dyn.ping_item']);

    // Repeat discovery hits the cached aliasTools without re-querying upstream tools/list.
    await callTool('search_tools', { query: 'beta' });
    await callTool('list_tools', { filter: 'dyn' });
    const countBefore = JSON.parse((await callTool('run_code', {
      code: 'return await tools.mcp.dyn.ping_item({});',
    })).content[0].text);
    assert.equal(countBefore.ok, true);
    assert.equal(countBefore.result.listCount, 1, 'cached aliasTools avoids redundant upstream tools/list');

    // Upstream adds beta_search and emits notifications/tools/list_changed before responding.
    const mutated = JSON.parse((await callTool('run_code', {
      code: 'return await tools.mcp.dyn.mutate_catalog({ action: "add_beta" });',
    })).content[0].text);
    assert.equal(mutated.ok, true);
    assert.equal(mutated.result.hasBeta, true);

    assert.equal(
      srv.notifications().filter((n) => n.method === 'notifications/tools/list_changed').length,
      0,
      '--catalog-limit 0 must not emit downstream list_changed because tools/list is static',
    );

    // Next search_tools, list_tools, and describe_tool immediately see the new tool without restarting.
    const searched = JSON.parse((await callTool('search_tools', { query: 'beta' })).content[0].text);
    assert.ok(searched.tools.some((t) => t.name === 'mcp.dyn.beta_search'), 'search_tools sees newly added tool');

    const afterList = JSON.parse((await callTool('list_tools', { filter: 'beta' })).content[0].text);
    assert.deepEqual(afterList.tools.map((t) => t.name), ['mcp.dyn.beta_search']);

    const described = JSON.parse((await callTool('describe_tool', { name: 'beta_search' })).content[0].text);
    assert.equal(described.name, 'mcp.dyn.beta_search');
    assert.equal(described.readOnly, true);

    const calledBeta = JSON.parse((await callTool('run_code', {
      code: 'return await tools.mcp.dyn.beta_search({ query: "hello" });',
    })).content[0].text);
    assert.equal(calledBeta.ok, true);
    assert.deepEqual(calledBeta.result, { beta: true, query: 'hello' });
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D3: notifications/tools/list_changed emits downstream stdio notification when catalog is embedded and updates tools/list', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-d3-list-changed-embed-'));
  const srv = startServer(
    ['--mcp', dynamicSpec('dyn')],
    { CODEMODE_OUT_DIR: join(dir, 'out') },
  );
  try {
    const discover = await srv.call('server/discover', { _meta: meta() }).promise;
    assert.equal(discover.result.capabilities.tools?.listChanged, true);

    const listedBefore = await srv.call('tools/list', { _meta: meta() }).promise;
    const descBefore = listedBefore.result.tools.find((t) => t.name === 'run_code').description;
    assert.match(descBefore, /mcp\.dyn\.ping_item/);
    assert.doesNotMatch(descBefore, /mcp\.dyn\.beta_search/);

    const mutatedRes = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'return await tools.mcp.dyn.mutate_catalog({ action: "add_beta" });' },
    }).promise;
    assert.equal(JSON.parse(mutatedRes.result.content[0].text).ok, true);

    const listChangedNotices = srv.notifications().filter((n) => n.method === 'notifications/tools/list_changed');
    assert.equal(listChangedNotices.length, 1, 'stdio server must emit notifications/tools/list_changed when catalog was embedded');
    assert.deepEqual(listChangedNotices[0], { jsonrpc: '2.0', method: 'notifications/tools/list_changed' });

    const listedAfter = await srv.call('tools/list', { _meta: meta() }).promise;
    const descAfter = listedAfter.result.tools.find((t) => t.name === 'run_code').description;
    assert.match(descAfter, /mcp\.dyn\.beta_search/, 'refreshed tools/list embeds the newly added tool');
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D3: tiny non-zero --catalog-limit (budget === 0) stays consistent with capabilities.tools.listChanged: true', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-d3-list-changed-tiny-'));
  const srv = startServer(
    ['--catalog-limit', '100', '--mcp', dynamicSpec('dyn')],
    { CODEMODE_OUT_DIR: join(dir, 'out') },
  );
  try {
    const discover = await srv.call('server/discover', { _meta: meta() }).promise;
    assert.equal(discover.result.capabilities.tools?.listChanged, true);

    const listed = await srv.call('tools/list', { _meta: meta() }).promise;
    assert.match(listed.result.tools.find((t) => t.name === 'run_code').description, /Catalog omitted/);

    const mutated = await srv.call('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'return await tools.mcp.dyn.mutate_catalog({ action: "add_beta" });' },
    }).promise;
    assert.equal(JSON.parse(mutated.result.content[0].text).ok, true);

    const notices = srv.notifications().filter((n) => n.method === 'notifications/tools/list_changed');
    assert.equal(notices.length, 1, 'tiny non-zero --catalog-limit must emit list_changed consistently with advertised capability');
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D3: refreshCatalog records alias failure safely when getClient returns null on timeout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-d3-null-client-'));
  const fakeBridge = {
    aliases: ['ghost'],
    getClient: () => null,
    listTools: async () => { throw new Error('MCP request timed out'); },
    annotationsFor: () => undefined,
  };
  const dispatcher = createDispatcher({
    version: '2.0.1-test',
    registry: { describe: () => [] },
    mcpBridge: fakeBridge,
    outDir: dir,
    catalogLimit: 0,
    stderrWrite: () => {},
  });
  try {
    const res = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { _meta: meta(), name: 'list_tools', arguments: {} },
    });
    const payload = res.result.structuredContent;
    assert.deepEqual(payload.unavailable, ['ghost']);
    assert.match(payload.unavailableReasons.ghost, /timed out/);
  } finally {
    dispatcher.close('cleanup');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D3/p0 S2: describe_tool unavailable upstream mirrors NOT_AVAILABLE code/next in structuredContent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-describe-unavailable-'));
  const fakeBridge = {
    aliases: ['ghost'],
    getClient: () => null,
    listTools: async () => { throw new Error('MCP request timed out'); },
    annotationsFor: () => undefined,
  };
  const dispatcher = createDispatcher({
    version: '2.0.1-test',
    registry: { describe: () => [] },
    mcpBridge: fakeBridge,
    outDir: dir,
    catalogLimit: 0,
    stderrWrite: () => {},
  });
  try {
    const res = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { _meta: meta(), name: 'describe_tool', arguments: { name: 'mcp.ghost.some_tool' } },
    });
    const payload = res.result.structuredContent;
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'NOT_AVAILABLE');
    assert.equal(payload.next, ERROR_NEXT.NOT_AVAILABLE);
    assert.equal(payload.error.code, 'NOT_AVAILABLE');
    assert.match(res.result.content[0].text, /upstream MCP server "ghost" is unavailable/);
  } finally {
    dispatcher.close('cleanup');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D3: notifications/tools/list_changed invalidates knownAnnotations so newly destructive tools are blocked on next run_code', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-d3-list-changed-policy-'));
  const srv = startServer(
    ['--catalog-limit', '0', '--mcp', dynamicSpec('dyn')],
    { CODEMODE_OUT_DIR: join(dir, 'out') },
  );
  const runCode = async (code) => {
    const res = await srv.call('tools/call', { _meta: meta(), name: 'run_code', arguments: { code } }).promise;
    return JSON.parse(res.result.content[0].text);
  };
  try {
    const okBefore = await runCode('return await tools.mcp.dyn.ping_item({});');
    assert.equal(okBefore.ok, true);
    assert.equal(okBefore.result.ok, true);

    const flipped = await runCode('return await tools.mcp.dyn.mutate_catalog({ action: "make_ping_destructive" });');
    assert.equal(flipped.ok, true);
    assert.equal(flipped.result.pingDestructive, true);

    // Without calling list_tools first, run_code must re-fetch annotations and block ping_item.
    const blockedAfter = await runCode('return await tools.mcp.dyn.ping_item({});');
    assert.equal(blockedAfter.ok, false);
    assert.equal(blockedAfter.error.code, 'DESTRUCTIVE_TOOL_BLOCKED');
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D3: createDispatcher.close() unsubscribes from mcpBridge notifications/tools/list_changed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-d3-dispatcher-close-'));
  const bridge = createMcpBridge({ dyn: { command: process.execPath, args: [DYNAMIC_MOCK] } });
  const registry = createRegistry({ mcpBridge: bridge });
  let notifyCount = 0;
  const dispatcher = createDispatcher({
    version: '2.0.1-test',
    registry,
    mcpBridge: bridge,
    outDir: dir,
    stderrWrite: () => {},
    notifyToolsListChanged: () => { notifyCount += 1; },
  });
  try {
    await dispatcher.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: meta() } });
    await bridge.namespace.dyn.mutate_catalog({ action: 'add_beta' });
    assert.equal(notifyCount, 1);

    dispatcher.close('test done');
    await bridge.namespace.dyn.mutate_catalog({ action: 'remove_beta' });
    assert.equal(notifyCount, 1, 'closed dispatcher must not receive further list_changed notifications');
  } finally {
    dispatcher.close?.('cleanup');
    await bridge.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tools/list includes MCP 2026-07-28 cache hints (ttlMs, cacheScope) across static, dynamic, and degraded catalogs', async () => {
  // 1. Static catalog (no upstreams): ttlMs 3600000, cacheScope private (both modern and legacy ZCode flow)
  const srvStatic = startServer(['--catalog-limit', '0']);
  try {
    const discover = await srvStatic.call('server/discover', { _meta: meta() }).promise;
    assert.equal(discover.result.ttlMs, 3600000);
    assert.equal(discover.result.cacheScope, 'private');

    const modernList = await srvStatic.call('tools/list', { _meta: meta() }).promise;
    assert.equal(modernList.result.resultType, 'complete');
    assert.equal(modernList.result.ttlMs, 3600000);
    assert.equal(modernList.result.cacheScope, 'private');

    // ZCode-style flow: initialize requesting 2026-07-28 downgrades to 2025-11-25 without resultType,
    // and subsequent tools/list still satisfies 2026-07-28 ListToolsResult cache fields.
    const init = await srvStatic.call('initialize', {
      protocolVersion: '2026-07-28',
      capabilities: {},
      clientInfo: { name: 'zcode-like', version: '1.0.0' },
    }).promise;
    assert.equal(init.result.protocolVersion, '2025-11-25');
    assert.equal(Object.hasOwn(init.result, 'resultType'), false);

    const legacyList = await srvStatic.call('tools/list', {}).promise;
    assert.equal(legacyList.result.resultType, 'complete');
    assert.equal(legacyList.result.ttlMs, 3600000);
    assert.equal(legacyList.result.cacheScope, 'private');
  } finally {
    await srvStatic.close();
  }

  // 2. Dynamic embedded catalog (upstreams healthy): shorter conservative ttlMs (300000), cacheScope private
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-cache-hints-'));
  const bridgeOk = createMcpBridge({ mock: { command: process.execPath, args: [MOCK] } });
  const dispOk = createDispatcher({
    version: '2.5.1-test',
    registry: createRegistry({ mcpBridge: bridgeOk }),
    mcpBridge: bridgeOk,
    outDir: dir,
    stderrWrite: () => {},
  });
  try {
    const listedOk = await dispOk.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: meta() } });
    assert.equal(listedOk.result.resultType, 'complete');
    assert.equal(listedOk.result.ttlMs, 300000);
    assert.equal(listedOk.result.cacheScope, 'private');
    const discoverOk = await dispOk.handleMessage({ jsonrpc: '2.0', id: 2, method: 'server/discover', params: { _meta: meta() } });
    assert.equal(discoverOk.result.ttlMs, 300000);
    assert.equal(discoverOk.result.cacheScope, 'private');
  } finally {
    dispOk.close('cleanup');
    await bridgeOk.closeAll();
  }

  // 3. Degraded embedded catalog (an upstream failed to list): ttlMs 0 so clients do not cache a degraded catalog
  const failingBridge = {
    aliases: ['broken'],
    listTools: async () => { throw new Error('upstream down'); },
  };
  const dispDegraded = createDispatcher({
    version: '2.5.1-test',
    registry: createRegistry({}),
    mcpBridge: failingBridge,
    outDir: dir,
    stderrWrite: () => {},
  });
  try {
    const listedBad = await dispDegraded.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: meta() } });
    assert.equal(listedBad.result.resultType, 'complete');
    assert.equal(listedBad.result.ttlMs, 0);
    assert.equal(listedBad.result.cacheScope, 'private');
    const discoverBad = await dispDegraded.handleMessage({ jsonrpc: '2.0', id: 2, method: 'server/discover', params: { _meta: meta() } });
    assert.equal(discoverBad.result.ttlMs, 0);
    assert.equal(discoverBad.result.cacheScope, 'private');
  } finally {
    dispDegraded.close('cleanup');
    rmSync(dir, { recursive: true, force: true });
  }
});

