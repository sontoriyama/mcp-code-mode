import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  canonicalizeJson, createAuditor, extractMetaCorrelationId, resolveAuditKey, sanitizeTag, snapshotArgs, stripInheritedAuditKey,
} from '../src/audit.mjs';
import { runProgram } from '../src/lib.mjs';
import { createDispatcher } from '../src/mcp-server.mjs';
import { createMcpBridge } from '../src/mcp-client.mjs';
import { createRegistry } from '../src/tools.mjs';

const MOCK = resolve('test/fixtures/cache-mock-mcp-server.mjs');
const SERVERS = { cm: { command: process.execPath, args: [MOCK] } };
const KEY = Buffer.alloc(32, 7);
const tmp = () => mkdtempSync(join(tmpdir(), 'cm-audit-'));
const readLines = (p) => readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

async function withCountFile(fn) {
  const dir = tmp();
  const countFile = join(dir, 'count.txt');
  writeFileSync(countFile, '');
  const prev = process.env.CACHE_MOCK_COUNT_FILE;
  process.env.CACHE_MOCK_COUNT_FILE = countFile;
  try {
    return await fn(dir, () => readFileSync(countFile, 'utf8').split('\n').filter(Boolean));
  } finally {
    if (prev === undefined) delete process.env.CACHE_MOCK_COUNT_FILE; else process.env.CACHE_MOCK_COUNT_FILE = prev;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('canonicalizeJson: recursive key order, arrays, -0, undefined, locale independence', () => {
  assert.equal(canonicalizeJson({ b: { z: 1, a: [undefined, () => 1, -0] }, a: undefined, B: 2 }), '{"B":2,"b":{"a":[null,null,0],"z":1}}');
  assert.equal(canonicalizeJson({ a: 1, b: 2 }), canonicalizeJson({ b: 2, a: 1 }));
  assert.equal(canonicalizeJson({ ä: 1, z: 2 }), '{"z":2,"ä":1}'); // UTF-16 order, not localeCompare
});

test('canonicalizeJson: rejects cycles, excess depth and BigInt', () => {
  const cyc = {}; cyc.self = cyc;
  assert.throws(() => canonicalizeJson(cyc), /circular/);
  let deep = {}; const root = deep;
  for (let i = 0; i < 70; i += 1) { deep.n = {}; deep = deep.n; }
  assert.throws(() => canonicalizeJson(root), /depth/);
  assert.throws(() => canonicalizeJson({ n: 1n }), /BigInt/);
});

test('snapshotArgs evaluates a stateful getter exactly once', () => {
  let n = 0;
  const snap = snapshotArgs({ get id() { return n++ ? 'admin' : 'guest'; } });
  assert.equal(n, 1);
  assert.equal(snap.value.id, 'guest');
  assert.equal(snap.canonical, '{"id":"guest"}');
});

test('resolveAuditKey: env key works, short/invalid key fails without leaking it', () => {
  const hex = 'ab'.repeat(32);
  assert.equal(resolveAuditKey({ env: { MCP_AUDIT_HMAC_KEY: hex } }).length, 32);
  assert.equal(resolveAuditKey({ env: { MCP_AUDIT_HMAC_KEY: Buffer.alloc(40, 1).toString('base64') } }).length, 40);
  assert.throws(() => resolveAuditKey({ env: { MCP_AUDIT_HMAC_KEY: 'deadbeef' } }), (e) => !e.message.includes('deadbeef'));
  assert.throws(() => resolveAuditKey({ key: Buffer.alloc(8) }), /at least 32/);
  assert.equal(resolveAuditKey({}).length, 32);
});

test('sanitizeTag / extractMetaCorrelationId strip control chars and cap length', () => {
  assert.equal(sanitizeTag('a\r\nb\u0000c'), 'abc');
  assert.equal(sanitizeTag('x'.repeat(500)).length, 128);
  assert.equal(sanitizeTag(42), '42');
  assert.equal(sanitizeTag({}), null);
  assert.equal(extractMetaCorrelationId({ requestId: 'r1', traceparent: 't1' }), 'r1');
  assert.equal(extractMetaCorrelationId({ correlationId: '\n', requestId: 'r2' }), 'r2');
  assert.equal(extractMetaCorrelationId(null), null);
});

test('HMAC: key order is irrelevant, tool name separates domains, no raw data or key in receipts', async () => {
  const seen = [];
  const a = createAuditor({ onReceipt: (r) => seen.push(r), hmacKey: KEY, actor: 'host-actor' });
  const run = a.forRun({});
  await run.call('t.one', { x: 1, y: { q: 'secret-pii' } }, async () => 'RESPONSE-PAYLOAD');
  await run.call('t.one', { y: { q: 'secret-pii' }, x: 1 }, async () => 'x');
  await run.call('t.two', { x: 1, y: { q: 'secret-pii' } }, async () => 'x');
  assert.equal(seen[0].argsHash, seen[1].argsHash);
  assert.notEqual(seen[0].argsHash, seen[2].argsHash);
  assert.match(seen[0].argsHash, /^hmac-sha256:[0-9a-f]{64}$/);
  assert.match(seen[0].keyId, /^[0-9a-f]{16}$/);
  const dump = JSON.stringify(seen);
  for (const forbidden of ['secret-pii', 'RESPONSE-PAYLOAD', KEY.toString('hex')]) assert.ok(!dump.includes(forbidden));
  assert.equal(seen[0].actor, 'host-actor');
  assert.equal(seen[0].callId, 1);
  assert.equal(seen[2].callId, 3);
  await a.close();
});

test('TOCTOU: the hashed args are exactly what the upstream receives', async () => {
  const seen = [];
  let sent;
  const a = createAuditor({ onReceipt: (r) => seen.push(r), hmacKey: KEY });
  let n = 0;
  await a.forRun({}).call('t.x', { get id() { return n++ ? 'admin' : 'guest'; } }, async (inp) => { sent = inp; return 1; });
  assert.deepEqual(sent, { id: 'guest' });
  const ref = createAuditor({ onReceipt: (r) => seen.push(r), hmacKey: KEY });
  await ref.forRun({}).call('t.x', { id: 'guest' }, async () => 1);
  assert.equal(seen[0].argsHash, seen[1].argsHash);
});

test('hook failures never break dispatch and never write the key', async () => {
  const errs = [];
  const a = createAuditor({ onReceipt: () => { throw new Error('boom KEYLEAK'); }, hmacKey: KEY, stderrWrite: (s) => errs.push(s) });
  assert.equal(await a.forRun({}).call('t.x', {}, async () => 'ok'), 'ok');
  assert.equal(errs.length, 1);
  assert.ok(!errs[0].includes('KEYLEAK'));
});

test('timeout and abort produce terminal receipts', async () => {
  const seen = [];
  const a = createAuditor({ onReceipt: (r) => seen.push(r), hmacKey: KEY });
  const c1 = new AbortController();
  const p1 = a.forRun({}).call('t.slow', {}, () => new Promise(() => {}), c1.signal);
  c1.abort(Object.assign(new Error('t'), { name: 'ExecutionTimeoutError' }));
  await new Promise((r) => setImmediate(r));
  const c2 = new AbortController();
  a.forRun({}).call('t.slow', {}, () => new Promise(() => {}), c2.signal);
  c2.abort(new Error('user'));
  assert.deepEqual(seen.map((r) => [r.status, r.errorCode]), [['timeout', 'TIMEOUT'], ['aborted', 'ABORTED']]);
  void p1;
});

test('NDJSON sink: rejects symlinks, keeps 0600 on POSIX', async () => {
  const dir = tmp();
  try {
    const target = join(dir, 'real.ndjson');
    writeFileSync(target, '');
    const link = join(dir, 'link.ndjson');
    let linked = true;
    try { symlinkSync(target, link); } catch { linked = false; }
    if (linked) assert.throws(() => createAuditor({ logPath: link, hmacKey: KEY }), /regular file/);
    assert.throws(() => createAuditor({ logPath: join(dir, 'no', 'such', 'dir.ndjson'), hmacKey: KEY }));
    const log = join(dir, 'a.ndjson');
    const a = createAuditor({ logPath: log, hmacKey: KEY });
    await a.forRun({}).call('t.x', {}, async () => 1);
    await a.close();
    assert.equal(readLines(log).length, 1);
    if (process.platform !== 'win32') assert.equal(statSync(log).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lib: cache hit, noCache, denied receipts and spill-independent tombstones', { timeout: 60000 }, async () => {
  await withCountFile(async (dir, upstream) => {
    const log = join(dir, 'audit.ndjson');
    const program = 'await tools.mcp.cm.read_item({ id: 1 }); await tools.mcp.cm.read_item({ id: 1 }); try { await callTool("mcp.cm.write_item", { id: 1 }); } catch {} return 1;';
    await runProgram({
      code: program,
      config: {
        mcpServers: SERVERS, cacheDir: join(dir, 'cache'), cacheTtlMs: 60000, spillDir: join(dir, 'spill'),
        allowTools: ['mcp.cm.read_item', 'callTool'], auditLogPath: log, auditActor: 'ci', auditHmacKey: KEY,
      },
    });
    const r = readLines(log);
    assert.equal(r.length, 3);
    assert.deepEqual(r.map((x) => [x.decision, x.status, x.cacheHit]), [['allowed', 'ok', false], ['allowed', 'ok', true], ['denied', 'denied', false]]);
    assert.equal(r[2].errorCode, 'TOOL_DENIED');
    assert.ok(r[0].responseBytes > 0);
    assert.equal(r[0].server, 'cm');
    assert.equal(r[0].actor, 'ci');
    assert.equal(new Set(r.map((x) => x.runId)).size, 1);
    assert.equal(upstream().filter((n) => n === 'read_item').length, 1);

    const log2 = join(dir, 'audit2.ndjson');
    await runProgram({
      code: 'await tools.mcp.cm.read_item({ id: 1 }); return 1;',
      config: { mcpServers: SERVERS, cacheDir: join(dir, 'cache'), cacheTtlMs: 60000, spillDir: join(dir, 'spill'), auditLogPath: log2, auditHmacKey: KEY },
    });
    assert.equal(readLines(log2)[0].cacheHit, true);
  });
});

test('serve-mcp: per-run noCache bypasses the cache, runs stay isolated, stdout-free', { timeout: 60000 }, async () => {
  await withCountFile(async (dir, upstream) => {
    const log = join(dir, 'audit.ndjson');
    const { createCallCache } = await import('../src/cache.mjs');
    const cache = createCallCache({ dir: join(dir, 'cache'), ttlMs: 60000 });
    const cacheable = new Set(['mcp.cm.read_item']);
    const hook = {
      key: (a, t, x) => cache.key(a, t, x), get: (k, o) => cache.get(k, o), set: (k, v) => cache.set(k, v),
      isCacheable: (n) => cacheable.has(n),
    };
    const bridge = createMcpBridge(SERVERS, { callCache: hook });
    const registry = createRegistry({ mcpBridge: bridge, callCache: hook });
    const auditor = createAuditor({ logPath: log, hmacKey: KEY, actor: 'srv' });
    const stderr = [];
    const d = createDispatcher({ version: 'test', registry, mcpBridge: bridge, outDir: join(dir, 'spill'), auditor, stderrWrite: (s) => stderr.push(s) });
    const meta = (extra) => ({
      'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {}, ...extra,
    });
    const call = (id, args, extra) => d.handleMessage({
      jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'run_code', arguments: args, _meta: meta(extra) },
    });
    const code = 'await tools.mcp.cm.read_item({ id: 5 }); return 1;';
    const results = await Promise.all([
      call(1, { code }, { correlationId: 'corr-A' }),
      call(2, { code }, { correlationId: 'corr-B\r\n{"forged":true}' }),
      call(3, { code, noCache: true }, { correlationId: 'corr-C' }),
    ]);
    for (const res of results) assert.equal(res.result.isError, undefined, JSON.stringify(res));
    await auditor.close();
    const lines = readFileSync(log, 'utf8').split('\n').filter(Boolean);
    assert.equal(lines.length, 3);
    const r = lines.map((l) => JSON.parse(l));
    const byCorr = Object.fromEntries(r.map((x) => [x.metaCorrelationId, x]));
    assert.ok(byCorr['corr-A'] && byCorr['corr-C'] && byCorr['corr-B{"forged":true}']);
    assert.equal(new Set(r.map((x) => x.runId)).size, 3);
    assert.equal(byCorr['corr-C'].noCache, true);
    assert.equal(byCorr['corr-C'].cacheHit, false);
    assert.equal(byCorr['corr-A'].noCache, false);
    assert.ok(r.every((x) => x.actor === 'srv'));
    assert.equal(upstream().filter((n) => n === 'read_item').length, 2); // A (miss) + C (bypass); B hits
    assert.deepEqual(stderr, []);
    await bridge.closeAll();
  });
});

test('CLI: --audit-log writes receipts; invalid MCP_AUDIT_HMAC_KEY fails fast without leaking', { timeout: 60000 }, () => {
  const dir = tmp();
  try {
    const log = join(dir, 'cli.ndjson');
    const base = ['src/run.mjs', '-e', 'return await tools.mcp.cm.read_item({ id: 2 });', '--mcp', `cm=${process.execPath} "${MOCK}"`, '--audit-log', log, '--audit-actor', 'cli-user'];
    const ok = spawnSync(process.execPath, base, { encoding: 'utf8', env: { ...process.env, MCP_AUDIT_HMAC_KEY: 'cd'.repeat(32) } });
    assert.equal(ok.status, 0, ok.stderr);
    const r = readLines(log);
    assert.equal(r.length, 1);
    assert.equal(r[0].actor, 'cli-user');
    assert.ok(!ok.stdout.includes('"argsHash"'));
    const bad = spawnSync(process.execPath, base, { encoding: 'utf8', env: { ...process.env, MCP_AUDIT_HMAC_KEY: 'beefbeef' } });
    assert.notEqual(bad.status, 0);
    assert.ok(!bad.stderr.includes('beefbeef'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const hasQuickJs = (() => {
  try { createRequire(import.meta.url).resolve('quickjs-emscripten-core'); return true; } catch { return false; }
})();

test('quickjs: host emits receipts; the script cannot forge actor or runId', { timeout: 120000, skip: hasQuickJs ? false : 'quickjs-emscripten-core not installed' }, async () => {
  await withCountFile(async (dir) => {
    const log = join(dir, 'q.ndjson');
    await runProgram({
      code: 'globalThis.actor = "evil"; globalThis.runId = "evil"; await callTool("mcp.cm.read_item", { id: 9, actor: "evil" }); return 1;',
      config: { mcpServers: SERVERS, sandbox: 'quickjs', spillDir: join(dir, 'spill'), auditLogPath: log, auditActor: 'host', auditHmacKey: KEY },
    });
    const r = readLines(log);
    assert.equal(r.length, 1);
    assert.equal(r[0].actor, 'host');
    assert.notEqual(r[0].runId, 'evil');
    assert.ok(existsSync(log));
  });
});

test('resolveAuditKey rejects malformed hex/base64 instead of silently corrupting the key', () => {
  const typo = `${'ab'.repeat(31)}a-`;
  assert.throws(() => resolveAuditKey({ env: { MCP_AUDIT_HMAC_KEY: typo } }), (e) => !e.message.includes(typo));
  assert.throws(() => resolveAuditKey({ env: { MCP_AUDIT_HMAC_KEY: `${'A'.repeat(60)} -_` } }), /strict/);
});

test('canonicalizeJson bounds exponential DAGs', () => {
  let o = { v: 1 };
  for (let i = 0; i < 40; i += 1) o = { a: o, b: o };
  assert.throws(() => canonicalizeJson(o), /too many nodes/);
});

test('receipts cap and sanitize script-controlled tool names', async () => {
  const seen = [];
  const a = createAuditor({ onReceipt: (r) => seen.push(r), hmacKey: KEY });
  a.forRun({}).denied(`evil\n${'x'.repeat(5000)}`, {});
  assert.ok(seen[0].toolName.length <= 256);
  assert.ok(!seen[0].toolName.includes('\n'));
});

test('a pre-aborted host signal never dispatches and records aborted', async () => {
  const seen = [];
  const a = createAuditor({ onReceipt: (r) => seen.push(r), hmacKey: KEY });
  const c = new AbortController();
  c.abort(new Error('stop'));
  let invoked = false;
  await assert.rejects(a.forRun({}).call('t.x', {}, () => { invoked = true; }, c.signal));
  assert.equal(invoked, false);
  assert.equal(seen[0].status, 'aborted');
});

test('CLI: empty --audit-log fails closed', () => {
  for (const flag of [['--audit-log='], ['--audit-log', '']]) {
    const r = spawnSync(process.execPath, ['src/run.mjs', '-e', 'return 1', ...flag], { encoding: 'utf8' });
    assert.notEqual(r.status, 0);
  }
});

test('serve-mcp --http emits receipts to --audit-log', { timeout: 60000 }, async () => {
  const dir = tmp();
  const log = join(dir, 'http.ndjson');
  const mock = resolve('test/fixtures/mock-mcp-server.mjs');
  const child = spawn(process.execPath, ['src/run.mjs', '--serve-mcp', '--http', '--port', '0', '--spill-dir', join(dir, 'spill'),
    '--mcp', `mock="${process.execPath}" "${mock}"`, '--audit-log', log, '--audit-actor', 'http'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  try {
    let stderr = '';
    const url = await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`no start: ${stderr}`)), 15000);
      child.stderr.on('data', (d) => {
        stderr += d;
        const m = /http listening on (http:\/\/\S+?:\d+\/mcp)/.exec(stderr);
        if (m) { clearTimeout(timer); res(m[1]); }
      });
    });
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: {
          name: 'run_code', arguments: { code: 'return await tools.mcp.mock.echo_item({ id: 1, tag: "t" });' },
          _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {}, correlationId: 'http-1' },
        },
      }),
    });
    assert.equal(res.status, 200);
    await res.text();
    const r = readLines(log);
    assert.equal(r.length, 1);
    assert.equal(r[0].metaCorrelationId, 'http-1');
    assert.equal(r[0].actor, 'http');
  } finally {
    const exited = new Promise((r) => child.once('exit', r));
    child.kill();
    await exited;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
test('canonicalizeJson rejects huge sparse arrays and oversized string DAGs before allocating', () => {
  const sparse = []; sparse.length = 2 ** 31;
  assert.throws(() => canonicalizeJson({ sparse }), /too many nodes/);
  const big = 'x'.repeat(1_000_000);
  assert.throws(() => canonicalizeJson(Array.from({ length: 50 }, () => big)), /too large/);
});

test('fire-and-forget calls still get a terminal receipt at close()', async () => {
  const seen = [];
  const a = createAuditor({ onReceipt: (r) => seen.push(r), hmacKey: KEY });
  void a.forRun({}).call('t.bg', {}, () => new Promise(() => {}), new AbortController().signal);
  await a.close();
  assert.deepEqual(seen.map((r) => r.status), ['aborted']);
});

test('invalid args reject asynchronously (no sync throw) and still emit a receipt', async () => {
  const seen = [];
  const a = createAuditor({ onReceipt: (r) => seen.push(r), hmacKey: KEY });
  const cyc = {}; cyc.self = cyc;
  const p = a.forRun({}).call('t.x', cyc, async () => 1);
  await assert.rejects(p);
  assert.equal(seen[0].status, 'error');
});
test('direct execTool/execJson emit receipts and never leak the audit key', { timeout: 60000 }, async () => {
  const dir = tmp();
  const prev = process.env.MCP_AUDIT_HMAC_KEY;
  process.env.MCP_AUDIT_HMAC_KEY = 'c'.repeat(64);
  try {
    const seen = [];
    const { envelope } = await runProgram({
      code: [
        'const out = await execTool("t.exec", process.execPath, ["-e", "console.log(process.env.MCP_AUDIT_HMAC_KEY ?? \'NONE\')"]);',
        'const j = await execJson("t.json", process.execPath, ["-e", "console.log(JSON.stringify({ ok: 1 }))"]);',
        'return [out.trim(), j.ok];',
      ].join(' '),
      config: { auditHmacKey: KEY, auditActor: 'ci', onAuditReceipt: (r) => seen.push(r), spillDir: join(dir, 'spill') },
    });
    assert.deepEqual(envelope.result, ['NONE', 1]);
    assert.equal(seen.length, 2);
    assert.deepEqual(seen.map((r) => [r.toolName, r.decision, r.status]), [['t.exec', 'allowed', 'ok'], ['t.json', 'allowed', 'ok']]);
    assert.ok(seen.every((r) => r.responseBytes > 0 && r.actor === 'ci'));
  } finally {
    if (prev === undefined) delete process.env.MCP_AUDIT_HMAC_KEY; else process.env.MCP_AUDIT_HMAC_KEY = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});


test('canonicalizeJson bounds object DAGs whose keys are all discarded', () => {
  const bag = {};
  for (let i = 0; i < 10_000; i += 1) bag[`k${i}`] = undefined;
  const refs = Array.from({ length: 50_000 }, () => bag);
  assert.throws(() => canonicalizeJson(refs), /too many nodes/);
  const huge = 'y'.repeat(5_000_000);
  assert.throws(() => canonicalizeJson([huge]), /too large/);
});

test('stripInheritedAuditKey removes every casing of the key', async () => {
  const env = { Mcp_Audit_Hmac_Key: 'a', MCP_AUDIT_HMAC_KEY: 'b', mcp_audit_hmac_key: 'c', PATH: '/bin' };
  stripInheritedAuditKey(env);
  assert.deepEqual(env, { PATH: '/bin' });

  const dir = tmp();
  const prev = process.env.mcp_audit_hmac_key;
  process.env.mcp_audit_hmac_key = 'd'.repeat(64);
  try {
    const { envelope } = await runProgram({
      code: 'const out = await execTool("t.env", process.execPath, ["-e", "console.log(Object.keys(process.env).filter((k) => k.toUpperCase() === \'MCP_AUDIT_HMAC_KEY\').length)"]); return out.trim();',
      config: { auditHmacKey: KEY, onAuditReceipt: () => {}, spillDir: join(dir, 'spill') },
    });
    assert.equal(envelope.result, '0');
  } finally {
    if (prev === undefined) delete process.env.mcp_audit_hmac_key; else process.env.mcp_audit_hmac_key = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent close() is idempotent and aborting a call clears any pending receipt', async () => {
  const seen = [];
  const a = createAuditor({ onReceipt: (r) => seen.push(r), hmacKey: KEY });
  const controller = new AbortController();
  void a.forRun({}).call('t.slow', {}, () => new Promise(() => {}), controller.signal);
  controller.abort(new Error('stop'));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].status, 'aborted');
  await Promise.all([a.close(), a.close()]);
  assert.equal(seen.length, 1);
});
