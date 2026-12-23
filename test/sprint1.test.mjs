import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createSpillHelper,
  executeProgram,
  grepSpill,
  listSpills,
  resolveOutDirConfig,
} from '../src/executor.mjs';
import { tokenEstimate } from '../src/core.mjs';
import { parseCliArgs } from '../src/run.mjs';
import { createRegistry } from '../src/tools.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN_PATH = resolve(REPO_ROOT, 'src/run.mjs');

function makeTempDir(prefix = 'codemode-s1-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function hasBinary(cmd) {
  try {
    execFileSync(cmd, ['--version'], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function startMcpServer(extraArgs = [], env = {}) {
  const proc = spawn(process.execPath, [RUN_PATH, '--serve-mcp', ...extraArgs], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  let nextId = 1;
  const pending = new Map();
  proc.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve: res } = pending.get(msg.id);
        pending.delete(msg.id);
        res(msg);
      }
    }
  });
  const request = (method, params) => {
    const id = nextId++;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rej(new Error(`MCP timeout for ${method}`));
      }, 10000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          res(msg);
        },
      });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  };
  const close = () => new Promise((res) => {
    proc.once('exit', () => res());
    proc.kill();
  });
  return { request, close };
}

test('M1: spill.list orders newest-first, parses program, and filters by limit and sinceMs', () => {
  const dir = makeTempDir();
  try {
    const f1 = join(dir, 'alpha-2026-12-11T10-00-00-000Z-100-aaaaaaaa.json');
    const f2 = join(dir, 'beta-2026-12-11T10-01-00-000Z-101-bbbbbbbb.json');
    const f3 = join(dir, 'gamma-2026-12-11T10-02-00-000Z-102-cccccccc.json');
    writeFileSync(f1, '{"ok":true,"result":"one"}');
    writeFileSync(f2, '{"ok":true,"result":"two-payload"}');
    writeFileSync(f3, '{"ok":true,"result":"three"}');
    utimesSync(f1, new Date(1_700_000_001_000), new Date(1_700_000_001_000));
    utimesSync(f2, new Date(1_700_000_002_000), new Date(1_700_000_002_000));
    utimesSync(f3, new Date(1_700_000_003_000), new Date(1_700_000_003_000));

    const helper = createSpillHelper(dir);
    const all = helper.list();
    assert.equal(all.length, 3);
    assert.deepEqual(all.map((x) => x.program), ['gamma', 'beta', 'alpha']);
    assert.equal(all[1].bytes, Buffer.byteLength('{"ok":true,"result":"two-payload"}'));

    const limited = helper.list({ limit: 2 });
    assert.deepEqual(limited.map((x) => x.program), ['gamma', 'beta']);

    const since = helper.list({ sinceMs: 1_700_000_002_000 });
    assert.deepEqual(since.map((x) => x.program), ['gamma', 'beta']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M1: spill.grep({ all: true }) searches across files with global maxMatches and per-file offsets', () => {
  const dir = makeTempDir();
  try {
    const f1 = join(dir, 'older-2026-12-11T10-00-00-000Z-100-aaaaaaaa.json');
    const f2 = join(dir, 'newer-2026-12-11T10-01-00-000Z-101-bbbbbbbb.json');
    const c1 = 'prefix NEEDLE_1 middle NEEDLE_2 suffix';
    const c2 = 'start NEEDLE_3 end NEEDLE_4';
    writeFileSync(f1, c1);
    writeFileSync(f2, c2);
    utimesSync(f1, new Date(1_700_000_001_000), new Date(1_700_000_001_000));
    utimesSync(f2, new Date(1_700_000_002_000), new Date(1_700_000_002_000));

    const resAll = grepSpill(dir, { pattern: 'NEEDLE_\\d', all: true, maxMatches: 3 });
    assert.equal(resAll.all, true);
    assert.equal(resAll.returned, 3);
    assert.equal(resAll.truncated, true);
    assert.equal(resAll.matches[0].file, 'newer-2026-12-11T10-01-00-000Z-101-bbbbbbbb.json');
    assert.equal(resAll.matches[0].offset, c2.indexOf('NEEDLE_3'));
    assert.equal(resAll.matches[1].offset, c2.indexOf('NEEDLE_4'));
    assert.equal(resAll.matches[2].file, 'older-2026-12-11T10-00-00-000Z-100-aaaaaaaa.json');
    assert.equal(resAll.matches[2].offset, c1.indexOf('NEEDLE_1'));

    assert.throws(
      () => grepSpill(dir, { pattern: 'NEEDLE', all: true, name: 'x.json' }),
      /cannot combine all: true with name or path/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M1: spill.grep({ all: true }) scans 100 x 1KB spills in < 300ms and ignores outside files', () => {
  const dir = makeTempDir();
  const outsideDir = makeTempDir('codemode-outside-');
  try {
    const outsideFile = join(outsideDir, 'secret.json');
    writeFileSync(outsideFile, '{"secret":"OUTSIDE_SECRET_MARKER"}');
    try {
      symlinkSync(outsideFile, join(dir, 'escape.json'));
    } catch {
      // Symlinks may require elevated privileges on Windows; non-symlink test still runs.
    }
    writeFileSync(join(dir, '.tmp.123.abcdef012345'), 'OUTSIDE_SECRET_MARKER');
    writeFileSync(join(dir, 'notes.txt'), 'OUTSIDE_SECRET_MARKER');

    const pad = 'x'.repeat(950);
    for (let i = 0; i < 100; i++) {
      const name = `prog-2026-12-11T10-00-${String(i % 60).padStart(2, '0')}-000Z-${1000 + i}-abcdef01.json`;
      const body = i === 95
        ? `{"data":"${pad}","needle":"HIT_95"}`
        : `{"data":"${pad}","idx":${i}}`;
      writeFileSync(join(dir, name), body);
    }

    const t0 = performance.now();
    const res = grepSpill(dir, { pattern: 'HIT_95|OUTSIDE_SECRET_MARKER', all: true });
    const elapsedMs = performance.now() - t0;

    assert.equal(res.returned, 1);
    assert.equal(res.matches[0].match, 'HIT_95');
    assert.ok(elapsedMs < 300, `expected < 300ms for 100x1KB spills, got ${elapsedMs.toFixed(1)}ms`);
    assert.equal(listSpills(dir).length, 100);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('M1: --spill-dir and CODEMODE_SPILL_DIR precedence + --serve-mcp --spill-index gating', async () => {
  const spillDir = makeTempDir();
  try {
    const parsed = parseCliArgs(['--spill-dir', spillDir, '-e', 'return 1']);
    assert.equal(parsed.spillDir, spillDir);
    const resolved = resolveOutDirConfig(
      { CODEMODE_SPILL_DIR: '/env-spill', CODEMODE_OUT_DIR: '/env-out' },
      REPO_ROOT,
      parsed.spillDir,
    );
    assert.equal(resolved.outDir, resolve(REPO_ROOT, spillDir));
    const envOnly = resolveOutDirConfig({ CODEMODE_SPILL_DIR: spillDir, CODEMODE_OUT_DIR: '/env-out' }, REPO_ROOT);
    assert.equal(envOnly.outDir, resolve(REPO_ROOT, spillDir));

    writeFileSync(join(spillDir, 'prev-2026-12-11T10-00-00-000Z-100-aaaaaaaa.json'), '{"ok":true,"needle":"FROM_PREV_SESSION"}');

    // Default --serve-mcp must NOT expose list_spills, but read_spill({ query, all: true }) works
    const srvDefault = startMcpServer(['--spill-dir', spillDir]);
    try {
      await srvDefault.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } });
      const listed = await srvDefault.request('tools/list', {});
      assert.equal(listed.result.tools.some((t) => t.name === 'list_spills'), false);
      const readAll = await srvDefault.request('tools/call', {
        name: 'read_spill',
        arguments: { query: 'FROM_PREV_SESSION', all: true },
      });
      const payload = JSON.parse(readAll.result.content[0].text);
      assert.equal(payload.returned, 1);
      assert.equal(payload.matches[0].file, 'prev-2026-12-11T10-00-00-000Z-100-aaaaaaaa.json');
    } finally {
      await srvDefault.close();
    }

    // With --spill-index, list_spills IS exposed
    const srvIdx = startMcpServer(['--spill-dir', spillDir, '--spill-index']);
    try {
      await srvIdx.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } });
      const listed = await srvIdx.request('tools/list', {});
      assert.equal(listed.result.tools.some((t) => t.name === 'list_spills'), true);
      const res = await srvIdx.request('tools/call', { name: 'list_spills', arguments: { limit: 5 } });
      const data = JSON.parse(res.result.content[0].text);
      assert.equal(data.spills.length, 1);
      assert.equal(data.spills[0].program, 'prev');
    } finally {
      await srvIdx.close();
    }
  } finally {
    rmSync(spillDir, { recursive: true, force: true });
  }
});

test('M4: moli and obscura plugins validate inputs and fetch/spill local HTTP HTML', {
  skip: !hasBinary('moli') || !hasBinary('obscura') ? 'moli or obscura binary not in PATH' : false,
}, async () => {
  const reg = createRegistry({ plugins: ['moli', 'obscura'] });
  await assert.rejects(() => reg.moli.fetch({ url: 'file:///etc/passwd' }), /http/i);
  await assert.rejects(() => reg.obscura.fetch({ url: '--evil' }), /http/i);
  await assert.rejects(() => reg.obscura.scrape({ urls: [] }), /non-empty array/);

  const srv = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><body><h1>Sprint1 Marker</h1><p>UNIQUEMOLIOBSCURATOKEN42</p></body></html>');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  const url = `http://127.0.0.1:${port}/`;
  const spillDir = makeTempDir();
  try {
    const mdMoli = await reg.moli.fetch({ url, dump: 'markdown' });
    assert.match(mdMoli, /UNIQUEMOLIOBSCURATOKEN42/);

    const mdObscura = await reg.obscura.fetch({ url, dump: 'markdown', allowPrivateNetwork: true });
    assert.match(mdObscura, /UNIQUEMOLIOBSCURATOKEN42/);

    const outcome = await executeProgram({
      mode: 'code',
      source: `const md = await tools.moli.fetch({ url: args.url, dump: 'markdown' }); return md + ' ' + 'x'.repeat(25000);`,
      args: { url },
      registry: reg,
      outDir: spillDir,
      maxChars: 500,
      version: '0.10.16',
    });
    assert.ok(outcome.spillPath);
    const found = grepSpill(spillDir, { pattern: 'UNIQUEMOLIOBSCURATOKEN42', all: true });
    assert.equal(found.returned, 1);
  } finally {
    srv.close();
    rmSync(spillDir, { recursive: true, force: true });
  }
});

test('M8: stats.context is measured, stats.tokens is a declared estimate and no raw token count is published', async () => {
  const bigPayload = 'A'.repeat(40000);
  const reg = {
    mock: {
      big: async () => bigPayload,
      tiny: async () => 'ok',
    },
  };
  let upstreamChars = 0;
  let calls = 0;
  const scoped = {
    mock: {
      big: async () => {
        calls += 1;
        const v = await reg.mock.big();
        upstreamChars += v.length;
        return v;
      },
      tiny: async () => {
        calls += 1;
        const v = await reg.mock.tiny();
        upstreamChars += v.length;
        return v;
      },
    },
  };

  // Filtered case: 40000 upstream chars -> small envelope
  const filtered = await executeProgram({
    mode: 'code',
    source: 'const x = await tools.mock.big(); return x.slice(0, 10);',
    registry: scoped,
    getToolCallCount: () => calls,
    getUpstreamChars: () => upstreamChars,
    version: '0.10.16',
    maxChars: 32000,
  });
  // The exact numbers are chars actually moved, never a token count.
  const ctx = filtered.envelope.stats.context;
  assert.ok(ctx, 'stats.context must be present when upstream payloads were read');
  assert.equal(ctx.upstreamChars, 40000);
  assert.equal(ctx.returnedChars, filtered.text.length, 'returnedChars must describe the envelope that was written');
  assert.equal(ctx.avoidedChars, 40000 - filtered.text.length);
  assert.equal(ctx.returnedCharsBound, undefined);
  assert.equal(filtered.envelope.stats.tokensSaved, undefined, 'no field may publish a raw token count');
  assert.deepEqual(filtered.envelope.stats.tokens, {
    estimate: Math.round(ctx.avoidedChars / 4),
    charsPerToken: 4,
    method: 'chars/4',
  });
  assert.ok(ctx.avoidedChars > 36000);

  // Spill case: upstreamChars=40000, maxChars=1000 -> truncated to maxChars
  upstreamChars = 0;
  calls = 0;
  const spillDir = makeTempDir();
  try {
    const spilled = await executeProgram({
      mode: 'code',
      source: 'return await tools.mock.big();',
      registry: scoped,
      outDir: spillDir,
      getToolCallCount: () => calls,
      getUpstreamChars: () => upstreamChars,
      version: '0.10.16',
      maxChars: 1000,
    });
    assert.equal(spilled.truncated, true);
    // Truncated stdout is a hard bound: report it as such instead of implying an exact count.
    assert.equal(spilled.envelope.stats.context.returnedChars, 1000);
    assert.equal(spilled.envelope.stats.context.returnedCharsBound, 'max');
    assert.equal(spilled.envelope.stats.context.avoidedChars, 39000);
    assert.deepEqual(spilled.envelope.stats.tokens, { estimate: 9750, charsPerToken: 4, method: 'chars/4', bound: 'min' });
  } finally {
    rmSync(spillDir, { recursive: true, force: true });
  }

  // No-savings case: tiny payload, envelope larger than upstream -> savings fields omitted
  upstreamChars = 0;
  calls = 0;
  const noSave = await executeProgram({
    mode: 'code',
    source: 'return await tools.mock.tiny();',
    registry: scoped,
    getToolCallCount: () => calls,
    getUpstreamChars: () => upstreamChars,
    version: '0.10.16',
    maxChars: 32000,
  });
  // El bloque va siempre que se midió contexto: `estimate: 0` es la verdad, no una omisión.
  assert.deepEqual(noSave.envelope.stats.tokens, { estimate: 0, charsPerToken: 4, method: 'chars/4' });
  assert.equal(noSave.envelope.stats.context.avoidedChars, 0);
  // Eliminado el campo de tokens, el sobre igual cambió: el texto entregado debe llevarlo.
  assert.deepEqual(JSON.parse(noSave.text).stats.context, noSave.envelope.stats.context);

  // Session accumulation via --serve-mcp
  const srv = startMcpServer(['--catalog-limit', '0']);
  try {
    await srv.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    const mockDir = makeTempDir();
    try {
      const f = join(mockDir, 'big-2026-12-11T10-00-00-000Z-100-aaaaaaaa.json');
      writeFileSync(f, 'x'.repeat(20000));
      // Use execTool via node -e to simulate a 20KB upstream payload in run_code
      const r1 = await srv.request('tools/call', {
        name: 'run_code',
        arguments: { code: 'const s = await execTool("t.big", process.execPath, ["-e", "process.stdout.write(\\"x\\".repeat(20000))"]); return s.length;', verbose: true },
      });
      const env1 = JSON.parse(r1.result.content[0].text);
      assert.ok(env1.stats.tokens.estimate > 4500);
      assert.deepEqual(env1.stats.tokens, tokenEstimate(env1.stats.context.avoidedChars));
      assert.deepEqual(env1.stats.session.tokens, tokenEstimate(env1.stats.session.context.avoidedChars));
      assert.equal(env1.stats.session.tokens.estimate, env1.stats.tokens.estimate);
      assert.equal(env1.stats.session.context.avoidedChars, env1.stats.context.avoidedChars);

      const r2 = await srv.request('tools/call', {
        name: 'run_code',
        arguments: { code: 'const s = await execTool("t.big2", process.execPath, ["-e", "process.stdout.write(\\"y\\".repeat(20000))"]); return s.length;', verbose: true },
      });
      const env2 = JSON.parse(r2.result.content[0].text);
      assert.equal(
        env2.stats.session.context.avoidedChars,
        env1.stats.context.avoidedChars + env2.stats.context.avoidedChars,
      );
      assert.equal(env2.stats.session.tokens.estimate, Math.round(env2.stats.session.context.avoidedChars / 4));
    } finally {
      rmSync(mockDir, { recursive: true, force: true });
    }
  } finally {
    await srv.close();
  }
});

test('M8b: the reported returnedChars always equals the envelope that is written', async () => {
  // Barrido alrededor del tamaño del sobre: ahí se disparaba la oscilación del punto fijo.
  for (const size of [360, 400, 440, 480, 520, 600]) {
    let upstreamChars = 0;
    let calls = 0;
    const registry = {
      mock: {
        payload: async () => {
          calls += 1;
          const value = 'y'.repeat(size);
          upstreamChars += value.length;
          return value;
        },
      },
    };
    const out = await executeProgram({
      mode: 'code',
      source: 'const s = await tools.mock.payload(); return s.slice(0, 5);',
      registry,
      getToolCallCount: () => calls,
      getUpstreamChars: () => upstreamChars,
      version: '0.10.16',
      maxChars: 32000,
    });
    assert.equal(
      out.envelope.stats.context.returnedChars,
      out.text.length,
      `size ${size}: returnedChars must describe the envelope that was written`,
    );
    assert.equal(JSON.parse(out.text).stats.context.returnedChars, out.text.length);
    assert.equal(
      out.envelope.stats.context.avoidedChars,
      Math.max(0, upstreamChars - out.text.length),
      `size ${size}: avoidedChars must derive from the real length`,
    );
  }
});

test('M8c: with alwaysSpill the measured envelope includes the spill path it delivers', async () => {
  const spillDir = makeTempDir();
  try {
    let upstreamChars = 0;
    let calls = 0;
    const registry = {
      mock: {
        small: async () => {
          calls += 1;
          const value = 'z'.repeat(300);
          upstreamChars += value.length;
          return value;
        },
      },
    };
    const out = await executeProgram({
      mode: 'code',
      source: 'const s = await tools.mock.small(); return s.slice(0, 3);',
      registry,
      outDir: spillDir,
      alwaysSpill: true,
      getToolCallCount: () => calls,
      getUpstreamChars: () => upstreamChars,
      version: '0.10.16',
      maxChars: 32000,
    });
    assert.ok(out.envelope.spill?.path, 'the delivered envelope carries the spill path');
    assert.equal(
      out.envelope.stats.context.returnedChars,
      out.text.length,
      'returnedChars must include the spill path it delivers',
    );
    assert.equal(JSON.parse(out.text).stats.context.returnedChars, out.text.length);
    assert.equal(out.envelope.stats.context.avoidedChars, Math.max(0, upstreamChars - out.text.length));
  } finally {
    rmSync(spillDir, { recursive: true, force: true });
  }
});
