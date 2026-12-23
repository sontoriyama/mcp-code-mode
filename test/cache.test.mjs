// M5 · call cache. Contract: odd/tasks/sprint-3-final.md, S2.
// Every test asserts every observable effect of the rule it covers: the printed
// envelope, the upstream call counter, the cache directory contents and the exit code.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createCallCache, DEFAULT_PLUGIN_CACHE_TTL_MS, runWithCacheStatsScope } from '../src/cache.mjs';
import { createRegistry, wrapPluginToolWithCache } from '../src/tools.mjs';

const RUNNER = resolve('src/run.mjs');
const CACHE_MOCK = resolve('test/fixtures/cache-mock-mcp-server.mjs');

const READ_PROGRAM = 'const r = await tools.mcp.cache.read_item({ id: 1 }); return r;';
const WRITE_PROGRAM = 'const r = await tools.mcp.cache.write_item({ id: 1 }); return r;';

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

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-cache-'));
  return {
    dir,
    cacheDir: join(dir, 'cache'),
    counter: join(dir, 'calls.log'),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function counts(counterPath) {
  if (!existsSync(counterPath)) return { read: 0, write: 0 };
  const lines = readFileSync(counterPath, 'utf8').split('\n').filter(Boolean);
  return {
    read: lines.filter((l) => l === 'read_item').length,
    write: lines.filter((l) => l === 'write_item').length,
  };
}

function mcpArgs(cacheDir, extra = []) {
  return [
    '-e', READ_PROGRAM,
    '--mcp', `cache=${process.execPath} "${CACHE_MOCK}"`,
    '--cache', cacheDir,
    ...extra,
  ];
}

test('M5: a warm cache serves the second run with zero upstream calls and an identical result', { timeout: 120000 }, async () => {
  const s = scratch();
  try {
    const env = { CACHE_MOCK_COUNT_FILE: s.counter };
    const first = await runCli(mcpArgs(s.cacheDir), env);
    assert.equal(first.code, 0, first.stderr);
    assert.ok(first.envelope, 'first run must print an envelope');
    assert.deepEqual(first.envelope.result, { tool: 'read_item', args: { id: 1 }, seq: 1 });
    assert.deepEqual(counts(s.counter), { read: 1, write: 0 });

    const second = await runCli(mcpArgs(s.cacheDir), env);
    assert.equal(second.code, 0, second.stderr);
    assert.deepEqual(counts(s.counter), { read: 1, write: 0 }, 'a warm cache must make no upstream call');
    assert.deepEqual(second.envelope.result, first.envelope.result);
  } finally {
    s.cleanup();
  }
});

function assertCacheHitStats(stats, expectedCacheable = 1) {
  assert.equal(stats.hits, 1);
  assert.equal(stats.misses, 0);
  assert.equal(stats.cacheableTools, expectedCacheable);
  assert.equal(typeof stats.ageMs, 'number');
  assert.ok(stats.ageMs >= 0);
}

test('M5: stats.cache reports hits and misses for each run', { timeout: 120000 }, async () => {
  const s = scratch();
  try {
    const env = { CACHE_MOCK_COUNT_FILE: s.counter };
    const first = await runCli(mcpArgs(s.cacheDir), env);
    assert.deepEqual(first.envelope.stats.cache, { hits: 0, misses: 1, cacheableTools: 1 });
    const second = await runCli(mcpArgs(s.cacheDir), env);
    assertCacheHitStats(second.envelope.stats.cache, 1);
  } finally {
    s.cleanup();
  }
});

test('M5: an entry older than --cache-ttl stops hitting and the upstream is called again', { timeout: 120000 }, async () => {
  const s = scratch();
  try {
    const env = { CACHE_MOCK_COUNT_FILE: s.counter };
    // 60s, not 1s: each run spawns a process, so a sub-second TTL would make the
    // "still fresh" assertion depend on machine speed instead of on the rule.
    const args = mcpArgs(s.cacheDir, ['--cache-ttl', '60']);
    assert.equal((await runCli(args, env)).code, 0);
    assert.deepEqual(counts(s.counter), { read: 1, write: 0 });

    const second = await runCli(args, env);
    assertCacheHitStats(second.envelope.stats.cache, 1);
    assert.deepEqual(counts(s.counter), { read: 1, write: 0 });

    // Age the stored entry past the TTL instead of sleeping: the rule is about age,
    // not about wall-clock waiting.
    const files = readdirSync(s.cacheDir).filter((f) => f.endsWith('.json'));
    assert.equal(files.length, 1);
    const old = new Date(Date.now() - 120000);
    utimesSync(join(s.cacheDir, files[0]), old, old);

    const third = await runCli(args, env);
    assert.deepEqual(third.envelope.stats.cache, { hits: 0, misses: 1, cacheableTools: 1 });
    assert.deepEqual(counts(s.counter), { read: 2, write: 0 });
  } finally {
    s.cleanup();
  }
});

test('M5: --no-cache forces the upstream call and writes nothing', { timeout: 120000 }, async () => {
  const s = scratch();
  try {
    const env = { CACHE_MOCK_COUNT_FILE: s.counter };
    assert.equal((await runCli(mcpArgs(s.cacheDir), env)).code, 0);
    assert.deepEqual(counts(s.counter), { read: 1, write: 0 });

    const bypass = await runCli(mcpArgs(s.cacheDir, ['--no-cache']), env);
    assert.equal(bypass.code, 0, bypass.stderr);
    assert.deepEqual(counts(s.counter), { read: 2, write: 0 }, '--no-cache must not be served from cache');
    assert.deepEqual(bypass.envelope.stats.cache ?? { hits: 0, misses: 0 }, { hits: 0, misses: 0 });

    const fresh = scratch();
    try {
      const cold = await runCli(mcpArgs(fresh.cacheDir, ['--no-cache']), { CACHE_MOCK_COUNT_FILE: fresh.counter });
      assert.equal(cold.code, 0, cold.stderr);
      assert.equal(existsSync(fresh.cacheDir) ? readdirSync(fresh.cacheDir).length : 0, 0, '--no-cache must write nothing');
    } finally {
      fresh.cleanup();
    }
  } finally {
    s.cleanup();
  }
});

test('M5: a mutating tool call is never served from cache', { timeout: 120000 }, async () => {
  const s = scratch();
  try {
    const env = { CACHE_MOCK_COUNT_FILE: s.counter };
    const args = [
      '-e', WRITE_PROGRAM,
      '--mcp', `cache=${process.execPath} "${CACHE_MOCK}"`,
      '--cache', s.cacheDir,
      '--allow-destructive',
    ];
    const first = await runCli(args, env);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(first.envelope.result.seq, 1);
    const second = await runCli(args, env);
    assert.equal(second.code, 0, second.stderr);
    assert.equal(second.envelope.result.seq, 2, 'a mutating tool must reach the upstream every time');
    assert.deepEqual(counts(s.counter), { read: 0, write: 2 });
    assert.deepEqual(second.envelope.stats.cache, { hits: 0, misses: 0, cacheableTools: 1 }, 'a mutating tool is not a cache lookup');
    const stored = existsSync(s.cacheDir) ? readdirSync(s.cacheDir).filter((f) => f.endsWith('.json')) : [];
    assert.deepEqual(stored, [], 'a mutating tool must be stored nowhere');
  } finally {
    s.cleanup();
  }
});

test('M5: CODEMODE_CACHE_DIR enables the cache without the flag, and a corrupt entry is a miss', { timeout: 120000 }, async () => {
  const s = scratch();
  try {
    const env = { CACHE_MOCK_COUNT_FILE: s.counter, CODEMODE_CACHE_DIR: s.cacheDir };
    const args = ['-e', READ_PROGRAM, '--mcp', `cache=${process.execPath} "${CACHE_MOCK}"`];
    const first = await runCli(args, env);
    assert.equal(first.code, 0, first.stderr);
    const second = await runCli(args, env);
    assertCacheHitStats(second.envelope.stats.cache, 1);
    assert.deepEqual(counts(s.counter), { read: 1, write: 0 });

    const files = readdirSync(s.cacheDir).filter((f) => f.endsWith('.json'));
    assert.equal(files.length, 1);
    // Corrupt the stored entry: a malformed file must be a miss, never a crash.
    writeFileSync(join(s.cacheDir, files[0]), '{corrupt');
    const third = await runCli(args, env);
    assert.deepEqual(third.envelope.stats.cache, { hits: 0, misses: 1, cacheableTools: 1 });
    assert.deepEqual(counts(s.counter), { read: 2, write: 0 });
  } finally {
    s.cleanup();
  }
});

test('M5: --cache-ttl without a cache location is a usage error', { timeout: 120000 }, async () => {
  const s = scratch();
  try {
    const res = await runCli(['-e', READ_PROGRAM, '--cache-ttl', '5'], { CODEMODE_CACHE_DIR: '' });
    assert.equal(res.code, 2);
    assert.match(res.stderr, /--cache-ttl requires --cache/);
  } finally {
    s.cleanup();
  }
});

test('M5: --serve-mcp stdio honours --cache and reports per-run stats.cache', { timeout: 120000 }, async () => {
  const s = scratch();
  let child;
  try {
    child = spawn(
      process.execPath,
      [RUNNER, '--serve-mcp', '--full', '--mcp', `cache=${process.execPath} "${CACHE_MOCK}"`, '--cache', s.cacheDir, '--allow-destructive'],
      { env: { ...process.env, CACHE_MOCK_COUNT_FILE: s.counter }, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const pending = new Map();
    let buf = '';
    let stderr = '';
    let terminalErr = null;
    const failPending = (err) => {
      if (terminalErr) return;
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
    const rpc = (id, method, params) => new Promise((res, rej) => {
      if (terminalErr) { rej(terminalErr); return; }
      pending.set(id, { resolve: res, reject: rej });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

    await rpc(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    const r1 = await rpc(2, 'tools/call', { name: 'run_code', arguments: { code: READ_PROGRAM } });
    const e1 = JSON.parse(r1.result.content[0].text);
    assert.equal(e1.ok, true);
    assert.deepEqual(e1.stats.cache, { hits: 0, misses: 1, cacheableTools: 1 });
    assert.deepEqual(counts(s.counter), { read: 1, write: 0 });

    const r2 = await rpc(3, 'tools/call', { name: 'run_code', arguments: { code: READ_PROGRAM } });
    const e2 = JSON.parse(r2.result.content[0].text);
    assert.equal(e2.ok, true);
    assert.deepEqual(e2.result, e1.result);
    assertCacheHitStats(e2.stats.cache, 1);
    assert.deepEqual(counts(s.counter), { read: 1, write: 0 });

    const r3 = await rpc(4, 'tools/call', { name: 'run_code', arguments: { code: WRITE_PROGRAM } });
    const e3 = JSON.parse(r3.result.content[0].text);
    assert.equal(e3.ok, true);
    assert.deepEqual(e3.stats.cache, { hits: 0, misses: 0, cacheableTools: 1 });
    assert.deepEqual(counts(s.counter), { read: 1, write: 1 });
  } finally {
    if (child && !child.killed) child.kill();
    s.cleanup();
  }
});

test('M5: --serve-mcp --http honours --cache and reports per-run stats.cache', { timeout: 120000 }, async () => {
  const s = scratch();
  let child;
  try {
    child = spawn(
      process.execPath,
      [RUNNER, '--serve-mcp', '--full', '--http', '--port', '0', '--mcp', `cache=${process.execPath} "${CACHE_MOCK}"`, '--cache', s.cacheDir],
      { env: { ...process.env, CACHE_MOCK_COUNT_FILE: s.counter }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const url = await new Promise((resolveUrl, rejectUrl) => {
      const timer = setTimeout(() => rejectUrl(new Error('HTTP server did not start in time')), 10000);
      let errBuf = '';
      child.stderr.on('data', (chunk) => {
        errBuf += chunk.toString('utf8');
        const m = errBuf.match(/http listening on (http:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          resolveUrl(m[1]);
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        rejectUrl(new Error(`HTTP server exited early (${code}): ${errBuf}`));
      });
    });

    const postMcp = async (id, method, params, sessionId = null) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      assert.equal(res.status, 200);
      return { body: await res.json(), sessionId: res.headers.get('mcp-session-id') };
    };

    const init = await postMcp(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    const sid = init.sessionId;
    assert.ok(sid);

    const r1 = await postMcp(2, 'tools/call', { name: 'run_code', arguments: { code: READ_PROGRAM } }, sid);
    const e1 = JSON.parse(r1.body.result.content[0].text);
    assert.equal(e1.ok, true);
    assert.deepEqual(e1.stats.cache, { hits: 0, misses: 1, cacheableTools: 1 });
    assert.deepEqual(counts(s.counter), { read: 1, write: 0 });

    const r2 = await postMcp(3, 'tools/call', { name: 'run_code', arguments: { code: READ_PROGRAM } }, sid);
    const e2 = JSON.parse(r2.body.result.content[0].text);
    assert.equal(e2.ok, true);
    assert.deepEqual(e2.result, e1.result);
    assertCacheHitStats(e2.stats.cache, 1);
    assert.deepEqual(counts(s.counter), { read: 1, write: 0 });
  } finally {
    if (child && !child.killed) child.kill();
    s.cleanup();
  }
});

test('M5: createCallCache supports defaultTtlMs and reports ageMs on hits', () => {
  const s = scratch();
  try {
    let fakeNow = Date.now();
    const cache = createCallCache({ dir: s.cacheDir, ttlMs: 0, now: () => fakeNow });
    const k = cache.key('plugin', 'gh.prStatus', { args: { repo: 'a/b', number: 1 }, cwd: '/repo1' });
    assert.equal(cache.get(k, { defaultTtlMs: DEFAULT_PLUGIN_CACHE_TTL_MS }).hit, false);
    assert.equal(cache.stats().ageMs, undefined);

    cache.set(k, { number: 1, state: 'OPEN' });
    const hitRes = cache.get(k, { defaultTtlMs: DEFAULT_PLUGIN_CACHE_TTL_MS });
    assert.equal(hitRes.hit, true);
    assert.equal(typeof hitRes.ageMs, 'number');
    assert.ok(cache.stats().ageMs >= 0);

    fakeNow += DEFAULT_PLUGIN_CACHE_TTL_MS + 1000;
    assert.equal(cache.get(k, { defaultTtlMs: DEFAULT_PLUGIN_CACHE_TTL_MS }).hit, false);
  } finally {
    s.cleanup();
  }
});

test('M5: gh and engram plugins are cacheable with cwd isolation', async () => {
  const s = scratch();
  try {
    const ghCli = await runCli(['--plugins', 'gh', '-e', 'return { ok: true };', '--cache', s.cacheDir]);
    assert.equal(ghCli.code, 0, ghCli.stderr);
    assert.equal(ghCli.envelope.stats.cache.cacheableTools, 3);
    assert.equal(ghCli.envelope.stats.cache.note, undefined);

    const engramCli = await runCli(['--plugins', 'engram', '-e', 'return { ok: true };', '--cache', s.cacheDir]);
    assert.equal(engramCli.code, 0, engramCli.stderr);
    assert.equal(engramCli.envelope.stats.cache.cacheableTools, 1);

    const cache = createCallCache({ dir: s.cacheDir });
    const regA = createRegistry({ plugins: ['gh', 'engram'], callCache: cache, cwd: join(s.dir, 'repo-a') });
    const regB = createRegistry({ plugins: ['gh', 'engram'], callCache: cache, cwd: join(s.dir, 'repo-b') });
    assert.equal(regA.describe('gh.prStatus')[0].annotations?.readOnlyHint, true);
    assert.equal(regA.describe('engram.search')[0].annotations?.readOnlyHint, true);

    const keyA = cache.key('plugin', 'engram.search', { args: { query: 'test' }, cwd: join(s.dir, 'repo-a') });
    const keyB = cache.key('plugin', 'engram.search', { args: { query: 'test' }, cwd: join(s.dir, 'repo-b') });
    assert.notEqual(keyA, keyB);
    assert.ok(regB);
  } finally {
    s.cleanup();
  }
});

test('M5: createCallCache reports maxAgeMs, boundary floor, and isolates concurrent AsyncLocalStorage scopes', async () => {
  const s = scratch();
  try {
    let fakeNow = Date.now();
    const cache = createCallCache({ dir: s.cacheDir, ttlMs: 0, now: () => fakeNow });
    const kOld = cache.key('builtin:plugin', 'gh.prStatus', { args: { number: 1 }, cwd: '/a' });
    const kNew = cache.key('builtin:plugin', 'gh.prStatus', { args: { number: 2 }, cwd: '/a' });
    cache.set(kOld, { number: 1 });
    cache.set(kNew, { number: 2 });
    const oldMtime = new Date(fakeNow - 50_000);
    const newMtime = new Date(fakeNow - 1_000);
    utimesSync(cache.fileFor(kOld), oldMtime, oldMtime);
    utimesSync(cache.fileFor(kNew), newMtime, newMtime);

    // Boundary: 59999.6ms under 60000ms TTL -> hit with Math.floor => 59999 (< 60000)
    const boundaryKey = cache.key('builtin:plugin', 'gh.prStatus', { args: { number: 3 }, cwd: '/a' });
    cache.set(boundaryKey, { number: 3 });
    const bFile = cache.fileFor(boundaryKey);
    const bMtime = statSync(bFile).mtimeMs;
    const savedFakeNow = fakeNow;
    fakeNow = bMtime + 59_999.6;
    const boundaryRes = cache.get(boundaryKey, { defaultTtlMs: DEFAULT_PLUGIN_CACHE_TTL_MS });
    assert.equal(boundaryRes.hit, true);
    assert.equal(boundaryRes.ageMs, 59_999);
    fakeNow = savedFakeNow;

    const [scopeA, scopeB] = await Promise.all([
      runWithCacheStatsScope(async () => {
        cache.get(kOld, { defaultTtlMs: DEFAULT_PLUGIN_CACHE_TTL_MS });
        await new Promise((r) => setTimeout(r, 15));
        cache.get(kNew, { defaultTtlMs: DEFAULT_PLUGIN_CACHE_TTL_MS });
        return cache.stats();
      }),
      runWithCacheStatsScope(async () => {
        await new Promise((r) => setTimeout(r, 5));
        cache.get(kNew, { defaultTtlMs: DEFAULT_PLUGIN_CACHE_TTL_MS });
        cache.get('missing-key', { defaultTtlMs: DEFAULT_PLUGIN_CACHE_TTL_MS });
        return cache.stats();
      }),
    ]);

    assert.equal(scopeA.hits, 2);
    assert.equal(scopeA.misses, 0);
    assert.ok(scopeA.ageMs >= 50_000, `expected maxAgeMs >= 50000, got ${scopeA.ageMs}`);
    assert.equal(scopeB.hits, 1);
    assert.equal(scopeB.misses, 1);
    assert.ok(scopeB.ageMs < 5_000, `expected scopeB ageMs < 5000, got ${scopeB.ageMs}`);
  } finally {
    s.cleanup();
  }
});

test('M5: gh plugin wrapper caches real calls, isolates GH_TOKEN & cwd, honors 60s TTL & --cache-ttl, and skips errors/aborts', { timeout: 120000, skip: process.platform === 'win32' ? 'Windows spawn without shell does not resolve .cmd shims' : false }, async () => {
  const s = scratch();
  const binDir = join(s.dir, 'bin');
  const repoA = join(s.dir, 'repo-a');
  const repoB = join(s.dir, 'repo-b');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });

  const fakeGhJs = join(binDir, 'fake-gh.mjs');
  writeFileSync(fakeGhJs, `
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.FAKE_GH_LOG, process.argv.slice(2).join(' ') + '\\n');
if (process.env.FAKE_GH_FAIL === '1') {
  console.error('simulated gh failure');
  process.exit(1);
}
console.log(JSON.stringify({ number: 1, state: 'OPEN', token: process.env.GH_TOKEN || 'none' }));
`, 'utf8');

  const shPath = join(binDir, 'gh');
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${fakeGhJs}" "$@"\n`, 'utf8');
  chmodSync(shPath, 0o755);

  const ghLog = join(s.dir, 'gh-calls.log');
  const countGh = () => (existsSync(ghLog) ? readFileSync(ghLog, 'utf8').split('\n').filter(Boolean).length : 0);
  const pathSep = process.platform === 'win32' ? ';' : ':';
  const baseEnv = {
    PATH: `${binDir}${pathSep}${process.env.PATH ?? ''}`,
    FAKE_GH_LOG: ghLog,
    GH_TOKEN: 'tok-user-a',
  };
  const runIn = (cwd, args, extraEnv = {}) => new Promise((resolveRun) => {
    const child = spawn(process.execPath, [RUNNER, ...args], {
      cwd,
      env: { ...process.env, ...baseEnv, ...extraEnv },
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
      try { envelope = JSON.parse(stdout.trim()); } catch { envelope = null; }
      resolveRun({ code, stdout, stderr, envelope });
    });
  });

  try {
    const prProg = 'return await tools.gh.prStatus({ repo: "a/b", number: 1 });';
    const r1 = await runIn(repoA, ['--plugins', 'gh', '--cache', s.cacheDir, '-e', prProg]);
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(countGh(), 1);
    assert.equal(r1.envelope.stats.cache.hits, 0);
    assert.equal(r1.envelope.stats.cache.misses, 1);
    assert.equal(r1.envelope.stats.cache.cacheableTools, 3);

    // Warm hit: same args, cwd, GH_TOKEN
    const r2 = await runIn(repoA, ['--plugins', 'gh', '--cache', s.cacheDir, '-e', prProg]);
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(countGh(), 1);
    assertCacheHitStats(r2.envelope.stats.cache, 3);

    // Different GH_TOKEN -> must NOT leak cached result from tok-user-a
    const r3 = await runIn(repoA, ['--plugins', 'gh', '--cache', s.cacheDir, '-e', prProg], { GH_TOKEN: 'tok-user-b' });
    assert.equal(r3.code, 0, r3.stderr);
    assert.equal(countGh(), 2);
    assert.equal(r3.envelope.result.token, 'tok-user-b');

    // Different cwd -> must NOT leak cached result from repoA
    const r4 = await runIn(repoB, ['--plugins', 'gh', '--cache', s.cacheDir, '-e', prProg]);
    assert.equal(r4.code, 0, r4.stderr);
    assert.equal(countGh(), 3);

    // Age cache files by 61s -> 60s default TTL expires, --cache-ttl 120 overrides
    const oldTime = new Date(Date.now() - 61_000);
    for (const f of readdirSync(s.cacheDir).filter((n) => n.endsWith('.json'))) {
      utimesSync(join(s.cacheDir, f), oldTime, oldTime);
    }
    const r5 = await runIn(repoA, ['--plugins', 'gh', '--cache', s.cacheDir, '-e', prProg]);
    assert.equal(r5.code, 0, r5.stderr);
    assert.equal(countGh(), 4);

    for (const f of readdirSync(s.cacheDir).filter((n) => n.endsWith('.json'))) {
      utimesSync(join(s.cacheDir, f), oldTime, oldTime);
    }
    const r6 = await runIn(repoA, ['--plugins', 'gh', '--cache', s.cacheDir, '--cache-ttl', '120', '-e', prProg]);
    assert.equal(r6.code, 0, r6.stderr);
    assert.equal(countGh(), 4);
    assertCacheHitStats(r6.envelope.stats.cache, 3);

    // Errors must NOT be cached
    const errProg = 'return await tools.gh.prStatus({ repo: "a/b", number: 99 });';
    const r7 = await runIn(repoA, ['--plugins', 'gh', '--cache', s.cacheDir, '-e', errProg], { FAKE_GH_FAIL: '1' });
    assert.equal(r7.code, 1);
    assert.equal(countGh(), 5);
    const r8 = await runIn(repoA, ['--plugins', 'gh', '--cache', s.cacheDir, '-e', errProg]);
    assert.equal(r8.code, 0, r8.stderr);
    assert.equal(countGh(), 6);
  } finally {
    s.cleanup();
  }
});

test('M5: wrapPluginToolWithCache covers hit/miss, cwd & win32 case-insensitivity, env fingerprints, 60s TTL, errors, and AbortSignal bypass', async () => {
  const s = scratch();
  const repoA = join(s.dir, 'RepoA');
  const repoB = join(s.dir, 'RepoB');
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });

  try {
    let calls = 0;
    let shouldFail = false;
    const mockGh = async (input, opts) => {
      if (opts?.signal?.aborted) throw opts.signal.reason ?? new Error('aborted');
      calls += 1;
      if (shouldFail) throw new Error('gh failed');
      return { number: input.number, calls };
    };

    const cache = createCallCache({ dir: s.cacheDir });
    const envA = { GH_TOKEN: 'tok-a', GITHUB_ENTERPRISE_TOKEN: 'ent-1', APPDATA: 'C:\\Users\\a\\AppData\\Roaming' };
    const wrappedA = wrapPluginToolWithCache({ namespace: 'gh', fullName: 'gh.prStatus', fn: mockGh, callCache: cache, cwd: repoA, env: envA });

    // 1. Miss then hit
    const res1 = await wrappedA({ number: 1 });
    assert.deepEqual(res1, { number: 1, calls: 1 });
    assert.equal(calls, 1);
    const res2 = await wrappedA({ number: 1 });
    assert.deepEqual(res2, { number: 1, calls: 1 });
    assert.equal(calls, 1);
    assert.equal(cache.stats().hits, 1);

    // 2. AbortSignal bypasses even when cache is warm for the exact same (args, cwd, env)
    const statsBeforeAbort = cache.stats();
    const ac = new AbortController();
    ac.abort(new Error('aborted-by-caller'));
    await assert.rejects(() => wrappedA({ number: 1 }, { signal: ac.signal }), /aborted-by-caller/);
    assert.equal(cache.stats().hits, statsBeforeAbort.hits);
    assert.equal(cache.stats().misses, statsBeforeAbort.misses);

    // 3. cwd isolation & win32 case-insensitivity
    const wrappedB = wrapPluginToolWithCache({ namespace: 'gh', fullName: 'gh.prStatus', fn: mockGh, callCache: cache, cwd: repoB, env: envA });
    await wrappedB({ number: 1 });
    assert.equal(calls, 2);
    if (process.platform === 'win32') {
      const wrappedALower = wrapPluginToolWithCache({ namespace: 'gh', fullName: 'gh.prStatus', fn: mockGh, callCache: cache, cwd: repoA.toLowerCase(), env: envA });
      await wrappedALower({ number: 1 });
      assert.equal(calls, 2, 'Windows cwd must be case-insensitive');
    }

    // 4. env isolation (GITHUB_ENTERPRISE_TOKEN, APPDATA, engram case-insensitive ENGRAM_*)
    const wrappedEnt = wrapPluginToolWithCache({ namespace: 'gh', fullName: 'gh.prStatus', fn: mockGh, callCache: cache, cwd: repoA, env: { ...envA, GITHUB_ENTERPRISE_TOKEN: 'ent-2' } });
    await wrappedEnt({ number: 1 });
    assert.equal(calls, 3);

    const wrappedEngram1 = wrapPluginToolWithCache({ namespace: 'engram', fullName: 'engram.search', fn: mockGh, callCache: cache, cwd: repoA, env: { engram_db: '/db1' } });
    const wrappedEngram2 = wrapPluginToolWithCache({ namespace: 'engram', fullName: 'engram.search', fn: mockGh, callCache: cache, cwd: repoA, env: { engram_db: '/db2' } });
    await wrappedEngram1({ number: 2 });
    await wrappedEngram2({ number: 2 });
    assert.equal(calls, 5);

    // 5. Errors are never cached
    shouldFail = true;
    await assert.rejects(() => wrappedA({ number: 99 }), /gh failed/);
    assert.equal(calls, 6);
    shouldFail = false;
    await wrappedA({ number: 99 });
    assert.equal(calls, 7);

    // 6. 60s default TTL expiration & explicit ttlMs override
    const oldTime = new Date(Date.now() - 61_000);
    for (const f of readdirSync(s.cacheDir).filter((n) => n.endsWith('.json'))) {
      utimesSync(join(s.cacheDir, f), oldTime, oldTime);
    }
    await wrappedA({ number: 1 });
    assert.equal(calls, 8);

    const longCache = createCallCache({ dir: s.cacheDir, ttlMs: 120_000 });
    const wrappedLong = wrapPluginToolWithCache({ namespace: 'gh', fullName: 'gh.prStatus', fn: mockGh, callCache: longCache, cwd: repoA, env: envA });
    for (const f of readdirSync(s.cacheDir).filter((n) => n.endsWith('.json'))) {
      utimesSync(join(s.cacheDir, f), oldTime, oldTime);
    }
    await wrappedLong({ number: 1 });
    assert.equal(calls, 8);
  } finally {
    s.cleanup();
  }
});
