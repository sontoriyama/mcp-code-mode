import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { executeProgram } from '../src/executor.mjs';
import { createDispatcher } from '../src/mcp-server.mjs';
import { probeQuickJSSandbox } from '../src/sandbox/index.mjs';
import {
  applySessionStateRpc,
  createSessionState,
  DEFAULT_MAX_STATE_BYTES,
  DEFAULT_MAX_STATE_KEYS,
  SessionStateLimitError,
  STATE_LIMIT_EXCEEDED,
} from '../src/session-state.mjs';
import { createRegistry } from '../src/tools.mjs';

const RUNNER = resolve('src/run.mjs');
const HAS_QUICKJS = probeQuickJSSandbox().quickjs.status === 'available';
const quickjsOpts = HAS_QUICKJS ? {} : { skip: 'optional QuickJS-WASM peer packages not installed' };

function startStdioMcp(extraArgs = []) {
  const spillDir = mkdtempSync(join(tmpdir(), 'mcm-state-stdio-'));
  const child = spawn(process.execPath, [RUNNER, '--serve-mcp', '--spill-dir', spillDir, ...extraArgs], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let buf = '';
  let stderr = '';
  const pending = new Map();
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdout.on('data', (d) => {
    buf += d;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    }
  });
  let nextId = 1;
  return {
    spillDir,
    getStderr: () => stderr,
    call(method, params = {}) {
      const id = nextId++;
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rej(new Error(`stdio timeout on ${method}: ${stderr}`));
        }, 15000);
        pending.set(id, {
          resolve: (msg) => { clearTimeout(timer); res(msg); },
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    async stop() {
      const exited = new Promise((r) => child.once('exit', r));
      child.stdin.end();
      const killTimer = setTimeout(() => { try { child.kill(); } catch {} }, 4000);
      await exited;
      clearTimeout(killTimer);
      rmSync(spillDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}

function startHttpMcp(extraArgs = []) {
  const spillDir = mkdtempSync(join(tmpdir(), 'mcm-state-http-'));
  const child = spawn(process.execPath, [
    RUNNER, '--serve-mcp', '--http', '--port', '0', '--spill-dir', spillDir, ...extraArgs,
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  const ready = new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`http server did not start: ${stderr}`)), 15000);
    child.stderr.on('data', (d) => {
      stderr += d;
      const m = /http listening on (http:\/\/\S+?:(\d+)\/mcp)/.exec(stderr);
      if (m) { clearTimeout(timer); res({ url: m[1], port: Number(m[2]) }); }
    });
    child.once('exit', (code) => { clearTimeout(timer); rej(new Error(`http server exited (${code}): ${stderr}`)); });
  });
  return {
    spillDir,
    ready,
    async stop() {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill();
      await exited;
      rmSync(spillDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}

async function postJson(url, body, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null };
}

async function initHttpSession(url) {
  const res = await postJson(url, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
  });
  return res.headers.get('mcp-session-id');
}

test('createSessionState enforces JSON-safe cloning, prototype safety, key validation, and deterministic RAM limits', () => {
  assert.equal(DEFAULT_MAX_STATE_KEYS, 64);
  assert.equal(DEFAULT_MAX_STATE_BYTES, 2 * 1024 * 1024);

  const state = createSessionState({ maxKeys: 3, maxTotalBytes: 64 });
  assert.equal(Object.isFrozen(state), true);
  assert.deepEqual(Object.keys(state).sort(), ['clear', 'delete', 'get', 'keys', 'set']);

  // Cloning prevents mutation aliasing in both directions.
  const input = { nested: [1, 2] };
  state.set('a', input);
  input.nested.push(999);
  const firstRead = state.get('a');
  assert.deepEqual(firstRead, { nested: [1, 2] });
  firstRead.nested.push(888);
  assert.deepEqual(state.get('a'), { nested: [1, 2] });

  // Prototype-special keys work without polluting Object.prototype.
  state.set('__proto__', { safe: true });
  assert.deepEqual(state.get('__proto__'), { safe: true });
  assert.equal(({}).safe, undefined);
  assert.deepEqual(state.keys(), ['a', '__proto__']);

  // Missing key returns undefined; delete returns boolean.
  assert.equal(state.get('missing'), undefined);
  assert.equal(state.delete('missing'), false);

  // maxKeys limit: 3rd key fits, 4th rejects deterministically; overwriting existing key succeeds.
  state.set('c', 1);
  assert.throws(
    () => state.set('d', 2),
    (err) => err instanceof SessionStateLimitError
      && err instanceof RangeError
      && err.code === STATE_LIMIT_EXCEEDED
      && /maxKeys/.test(err.message),
  );
  state.set('c', 2);
  assert.equal(state.get('c'), 2);

  // maxTotalBytes limit preserves existing value on failed overwrite and frees bytes on delete.
  assert.throws(
    () => state.set('c', 'x'.repeat(100)),
    (err) => err instanceof SessionStateLimitError && err.code === STATE_LIMIT_EXCEEDED && /maxTotalBytes/.test(err.message),
  );
  assert.equal(state.get('c'), 2, 'failed overwrite must leave previous value intact');

  assert.equal(state.delete('a'), true);
  assert.equal(state.get('a'), undefined);
  state.set('d', 'ok');
  assert.equal(state.get('d'), 'ok');

  // Invalid keys and non-JSON-serializable values fail with TypeError.
  assert.throws(() => state.get(''), TypeError);
  assert.throws(() => state.get(123), TypeError);
  assert.throws(() => state.set('', 1), TypeError);
  assert.throws(() => state.delete(null), TypeError);
  assert.throws(() => state.set('u', undefined), TypeError);
  assert.throws(() => state.set('fn', () => {}), TypeError);
  assert.throws(() => state.set('bi', 1n), TypeError);
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => state.set('cyc', cyclic), TypeError);

  // Bounded RPC adapter enforces identical limits and rejects unsupported ops / invalid JSON.
  applySessionStateRpc(state, { op: 'clear' });
  assert.deepEqual(applySessionStateRpc(state, { op: 'keys' }), { keys: [] });
  assert.deepEqual(applySessionStateRpc(state, { op: 'get', key: 'x' }), { found: false });
  applySessionStateRpc(state, { op: 'set', key: 'x', valueJson: '{"n":7}' });
  assert.deepEqual(applySessionStateRpc(state, { op: 'get', key: 'x' }), { found: true, valueJson: '{"n":7}' });
  assert.throws(() => applySessionStateRpc(state, { op: 'set', key: 'bad', valueJson: '{' }), TypeError);
  assert.throws(
    () => applySessionStateRpc(state, { op: 'set', key: 'big', valueJson: '{'.repeat(100) }),
    SessionStateLimitError,
  );
  assert.throws(() => applySessionStateRpc(state, { op: 'eval' }), TypeError);
  assert.deepEqual(applySessionStateRpc(state, { op: 'delete', key: 'x' }), { deleted: true });

  state.clear();
  assert.deepEqual(state.keys(), []);
  assert.equal(state.get('d'), undefined);
});

test('stdio --serve-mcp persists bounded RAM state across run_code turns without writing to disk and documents state/settle', async () => {
  const srv = startStdioMcp();
  try {
    const init = await srv.call('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'state-test', version: '1.0' },
    });
    assert.match(init.result.instructions, /\bstate\.get\b|\bstate\b/);
    assert.match(init.result.instructions, /settle/);

    const listed = await srv.call('tools/list', {});
    const runCode = listed.result.tools.find((t) => t.name === 'run_code');
    assert.match(runCode.description, /\bstate\b/);

    // Turn 1: write values to session state.
    const r1 = await srv.call('tools/call', {
      name: 'run_code',
      arguments: { code: 'state.set("ids", [1, 2]); state.set("cursor", "p2"); return state.keys();' },
    });
    const env1 = JSON.parse(r1.result.content[0].text);
    assert.equal(env1.ok, true, JSON.stringify(env1.error));
    assert.deepEqual(env1.result, ['ids', 'cursor']);

    // Turn 2: read persisted state, mutate local copy, delete one key, confirm clone isolation.
    const r2 = await srv.call('tools/call', {
      name: 'run_code',
      arguments: {
        code: `
          const ids = state.get("ids");
          ids.push(999);
          const fresh = state.get("ids");
          const deleted = state.delete("cursor");
          return { fresh, deleted, keys: state.keys() };
        `,
      },
    });
    const env2 = JSON.parse(r2.result.content[0].text);
    assert.equal(env2.ok, true, JSON.stringify(env2.error));
    assert.deepEqual(env2.result, { fresh: [1, 2], deleted: true, keys: ['ids'] });

    // RAM only: nothing written to spill directory.
    assert.deepEqual(readdirSync(srv.spillDir), []);

    // Exceeding default maxKeys (64) fails deterministically with STATE_LIMIT_EXCEEDED.
    const rLimit = await srv.call('tools/call', {
      name: 'run_code',
      arguments: {
        code: `
          state.clear();
          for (let i = 0; i < 65; i += 1) state.set("k" + i, i);
          return "unexpected";
        `,
      },
    });
    const envLimit = JSON.parse(rLimit.result.content[0].text);
    assert.equal(envLimit.ok, false);
    assert.equal(envLimit.error.code, STATE_LIMIT_EXCEEDED);
    assert.match(envLimit.error.message, /maxKeys/);

    // Exceeding default maxTotalBytes (2 MiB) fails deterministically.
    const rBytes = await srv.call('tools/call', {
      name: 'run_code',
      arguments: {
        code: 'state.clear(); state.set("huge", "a".repeat(2 * 1024 * 1024 + 16)); return "unexpected";',
      },
    });
    const envBytes = JSON.parse(rBytes.result.content[0].text);
    assert.equal(envBytes.ok, false);
    assert.equal(envBytes.error.code, STATE_LIMIT_EXCEEDED);
    assert.match(envBytes.error.message, /maxTotalBytes/);
  } finally {
    await srv.stop();
  }
});

test('HTTP --serve-mcp isolates session state per Mcp-Session-Id and across stateless requests', async () => {
  const srv = startHttpMcp();
  try {
    const { url } = await srv.ready;
    const sidA = await initHttpSession(url);
    const sidB = await initHttpSession(url);
    assert.notEqual(sidA, sidB);

    const setA = await postJson(url, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'run_code', arguments: { code: 'state.set("owner", "session-A"); return state.get("owner");' } },
    }, { 'Mcp-Session-Id': sidA });
    assert.equal(JSON.parse(setA.json.result.content[0].text).result, 'session-A');

    const readB = await postJson(url, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'run_code', arguments: { code: 'const fromA = state.get("owner") ?? null; state.set("owner", "session-B"); return { fromA, own: state.get("owner") };' } },
    }, { 'Mcp-Session-Id': sidB });
    assert.deepEqual(JSON.parse(readB.json.result.content[0].text).result, { fromA: null, own: 'session-B' });

    const readA = await postJson(url, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'run_code', arguments: { code: 'return state.get("owner");' } },
    }, { 'Mcp-Session-Id': sidA });
    assert.equal(JSON.parse(readA.json.result.content[0].text).result, 'session-A');

    // Stateless requests never leak state across calls.
    const modernMeta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const s1 = await postJson(url, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { _meta: modernMeta, name: 'run_code', arguments: { code: 'state.set("ephemeral", 42); return state.get("ephemeral");' } },
    });
    assert.equal(JSON.parse(s1.json.result.content[0].text).result, 42);
    const s2 = await postJson(url, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { _meta: modernMeta, name: 'run_code', arguments: { code: 'return state.get("ephemeral") ?? null;' } },
    });
    assert.equal(JSON.parse(s2.json.result.content[0].text).result, null);
  } finally {
    await srv.stop();
  }
});

test('dispatcher.close() clears session state from RAM', async () => {
  const sessionState = createSessionState();
  const dispatcher = createDispatcher({
    version: '2.1.0',
    registry: createRegistry(),
    sessionState,
  });
  await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
  });
  await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'run_code', arguments: { code: 'state.set("k", "v"); return true;' } },
  });
  assert.equal(sessionState.get('k'), 'v');
  dispatcher.close('done');
  assert.deepEqual(sessionState.keys(), []);
  assert.equal(sessionState.get('k'), undefined);
});

test('QuickJS-WASM: session state works across inProcess and worker modes via bounded RPC', quickjsOpts, async () => {
  for (const inProcess of [true, false]) {
    const sessionState = createSessionState({ maxKeys: 3, maxTotalBytes: 256 });

    const r1 = await executeProgram({
      mode: 'code',
      source: `
        const hookDeleted = typeof globalThis.__host_state === 'undefined';
        const frozen = Object.isFrozen(state);
        state.set('ids', [1, 2]);
        state.set('__proto__', { ok: true });
        return { hookDeleted, frozen, keys: state.keys() };
      `,
      sessionState,
      version: '2.1.0',
      sandbox: 'quickjs',
      sandboxOptions: { inProcess },
    });
    assert.equal(r1.ok, true, `r1 inProcess=${inProcess}: ${JSON.stringify(r1.envelope.error)}`);
    assert.deepEqual(r1.envelope.result, { hookDeleted: true, frozen: true, keys: ['ids', '__proto__'] });

    const r2 = await executeProgram({
      mode: 'code',
      source: `
        const ids = state.get('ids');
        ids.push(99);
        const fresh = state.get('ids');
        const protoVal = state.get('__proto__');
        const del = state.delete('__proto__');
        return { fresh, protoVal, del, missing: state.get('nope') === undefined, keys: state.keys() };
      `,
      sessionState,
      version: '2.1.0',
      sandbox: 'quickjs',
      sandboxOptions: { inProcess },
    });
    assert.equal(r2.ok, true, `r2 inProcess=${inProcess}: ${JSON.stringify(r2.envelope.error)}`);
    assert.deepEqual(r2.envelope.result, {
      fresh: [1, 2],
      protoVal: { ok: true },
      del: true,
      missing: true,
      keys: ['ids'],
    });

    // Limit errors propagate with deterministic STATE_LIMIT_EXCEEDED code.
    const rLimit = await executeProgram({
      mode: 'code',
      source: `
        state.set('k2', 2);
        state.set('k3', 3);
        state.set('k4', 4);
      `,
      sessionState,
      version: '2.1.0',
      sandbox: 'quickjs',
      sandboxOptions: { inProcess },
    });
    assert.equal(rLimit.ok, false, `rLimit inProcess=${inProcess}`);
    assert.equal(rLimit.envelope.error.code, STATE_LIMIT_EXCEEDED, `inProcess=${inProcess}`);
    assert.match(rLimit.envelope.error.message, /maxKeys/);

    // Invalid keys and undefined values reject with TypeError.
    const rBadKey = await executeProgram({
      mode: 'code',
      source: 'return state.get(123);',
      sessionState,
      version: '2.1.0',
      sandbox: 'quickjs',
      sandboxOptions: { inProcess },
    });
    assert.equal(rBadKey.ok, false);
    assert.equal(rBadKey.envelope.error.name, 'TypeError');

    const rUndef = await executeProgram({
      mode: 'code',
      source: 'state.set("u", undefined);',
      sessionState,
      version: '2.1.0',
      sandbox: 'quickjs',
      sandboxOptions: { inProcess },
    });
    assert.equal(rUndef.ok, false);
    assert.equal(rUndef.envelope.error.name, 'TypeError');

    // Oversized keys on get/delete/set and oversized payloads fail deterministically with STATE_LIMIT_EXCEEDED.
    for (const src of [
      'return state.get("k".repeat(300));',
      'return state.delete("k".repeat(300));',
      'state.set("k".repeat(300), 1);',
      'state.set("big", "a".repeat(3 * 1024 * 1024));',
    ]) {
      const rOver = await executeProgram({
        mode: 'code',
        source: src,
        sessionState,
        version: '2.1.0',
        sandbox: 'quickjs',
        sandboxOptions: { inProcess },
      });
      assert.equal(rOver.ok, false, `oversized inProcess=${inProcess}: ${src}`);
      assert.equal(rOver.envelope.error.code, STATE_LIMIT_EXCEEDED, `code inProcess=${inProcess}: ${src}`);
    }
  }

  // Cancelled worker run must not mutate sessionState after cancellation is triggered.
  const cancelState = createSessionState();
  cancelState.set('keep', 'initial');
  const ac = new AbortController();
  const rCancel = await executeProgram({
    mode: 'code',
    source: `
      await tools.mcp.cat.wait({});
      state.set('keep', 'mutated-after-cancel');
      return 'done';
    `,
    callTool: async (_name, _input, opts) => new Promise((res) => {
      const t = setTimeout(() => res('late'), 50);
      opts?.signal?.addEventListener('abort', () => { clearTimeout(t); res('aborted-ignored'); }, { once: true });
      setTimeout(() => ac.abort(new Error('cancel-now')), 10);
    }),
    signal: ac.signal,
    sessionState: cancelState,
    version: '2.1.0',
    sandbox: 'quickjs',
    sandboxOptions: { inProcess: false },
  });
  assert.equal(rCancel.ok, false);
  assert.equal(cancelState.get('keep'), 'initial');
});

test('QuickJS-WASM: stdio --serve-mcp persists state across turns and HTTP --serve-mcp isolates sessions', quickjsOpts, async () => {
  const stdio = startStdioMcp(['--sandbox', 'quickjs']);
  try {
    await stdio.call('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'qjs-state', version: '1.0' },
    });
    const t1 = await stdio.call('tools/call', {
      name: 'run_code',
      arguments: { code: 'state.set("ids", [1, 2]); return state.keys();' },
    });
    assert.deepEqual(JSON.parse(t1.result.content[0].text).result, ['ids']);

    const t2 = await stdio.call('tools/call', {
      name: 'run_code',
      arguments: { code: 'const ids = state.get("ids"); state.clear(); return { ids, after: state.keys() };' },
    });
    assert.deepEqual(JSON.parse(t2.result.content[0].text).result, { ids: [1, 2], after: [] });
    assert.deepEqual(readdirSync(stdio.spillDir), []);
  } finally {
    await stdio.stop();
  }

  const http = startHttpMcp(['--sandbox', 'quickjs']);
  try {
    const { url } = await http.ready;
    const sidA = await initHttpSession(url);
    const sidB = await initHttpSession(url);

    await postJson(url, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'run_code', arguments: { code: 'state.set("tag", "qjs-A"); return true;' } },
    }, { 'Mcp-Session-Id': sidA });

    const bRes = await postJson(url, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'run_code', arguments: { code: 'const saw = state.get("tag") ?? null; state.set("tag", "qjs-B"); return saw;' } },
    }, { 'Mcp-Session-Id': sidB });
    assert.equal(JSON.parse(bRes.json.result.content[0].text).result, null);

    const aRes = await postJson(url, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'run_code', arguments: { code: 'return state.get("tag");' } },
    }, { 'Mcp-Session-Id': sidA });
    assert.equal(JSON.parse(aRes.json.result.content[0].text).result, 'qjs-A');
  } finally {
    await http.stop();
  }
});
