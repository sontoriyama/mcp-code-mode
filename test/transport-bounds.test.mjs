import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { executeProgram } from '../src/executor.mjs';
import { pruneSpillDir } from '../src/spill.mjs';

const RUN_MJS = fileURLToPath(new URL('../src/run.mjs', import.meta.url));

function runCli(args, { env = {} } = {}) {
  const stdout = execFileSync(process.execPath, [RUN_MJS, ...args], {
    encoding: 'utf8',
    env: { ...process.env, CODEMODE_QUIET: '1', ...env },
  });
  return { stdout, parsed: JSON.parse(stdout) };
}

test('CLI 0-4 KB band: inline with zero spill files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-band04-'));
  try {
    const { parsed } = runCli(['--spill-dir', dir, '-e', 'return "x".repeat(500);']);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.spill, undefined);
    assert.equal(readdirSync(dir).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI 4-8 KB band: inline full JSON + proactive spill + spill is first key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-band48-'));
  try {
    const { stdout, parsed } = runCli(['--spill-dir', dir, '-e', 'return "a".repeat(5000);']);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.truncated, undefined);
    assert.equal(parsed.result.length, 5000);
    assert.ok(parsed.spill?.path);
    assert.equal(Object.keys(parsed)[0], 'spill');
    assert.ok(stdout.indexOf('"spill"') < 300);
    assert.equal(readdirSync(dir).filter((f) => f.endsWith('.json')).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI >8 KB band: valid truncated JSON + spill first key + spill.read() recovers full payload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-band8p-'));
  try {
    const { stdout, parsed } = runCli(['--spill-dir', dir, '-e', 'return "b".repeat(12000);']);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.truncated, true);
    assert.ok(parsed.spill?.path);
    assert.equal(Object.keys(parsed)[0], 'spill');
    assert.ok(stdout.indexOf('"spill"') < 300);

    const recovered = runCli(['--spill-dir', dir, '-e', 'return spill.read().result.length;']);
    assert.equal(recovered.parsed.ok, true);
    assert.equal(recovered.parsed.result, 12000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI multi-byte UTF-8: ~4500 CJK chars (<8000 chars, >8192 bytes) triggers truncation + spill', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-utf8-'));
  try {
    const { parsed } = runCli(['--spill-dir', dir, '-e', 'return "\\u4e2d".repeat(4500);']);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.truncated, true);
    assert.ok(parsed.spill?.path);
    assert.equal(Object.keys(parsed)[0], 'spill');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI escape hatches: CODEMODE_MAX_OUTPUT_CHARS=32000 and --no-spill / CODEMODE_NO_SPILL=1', () => {
  const dir1 = mkdtempSync(join(tmpdir(), 'cm-esc1-'));
  const dir2 = mkdtempSync(join(tmpdir(), 'cm-esc2-'));
  const dir3 = mkdtempSync(join(tmpdir(), 'cm-esc3-'));
  try {
    const max32 = runCli(['--spill-dir', dir1, '-e', 'return "c".repeat(12000);'], {
      env: { CODEMODE_MAX_OUTPUT_CHARS: '32000' },
    });
    assert.equal(max32.parsed.truncated, undefined);
    assert.equal(max32.parsed.result.length, 12000);

    const noSpillFlagRaw = execFileSync(process.execPath, [RUN_MJS, '--spill-dir', dir2, '--no-spill', '-e', 'return "d".repeat(12000);'], {
      encoding: 'utf8',
      env: { ...process.env, CODEMODE_QUIET: '1' },
    });
    assert.ok(noSpillFlagRaw.includes('code mode output truncated'));
    assert.equal(readdirSync(dir2).length, 0);

    const noSpillEnvRaw = execFileSync(process.execPath, [RUN_MJS, '--spill-dir', dir3, '-e', 'return "e".repeat(12000);'], {
      encoding: 'utf8',
      env: { ...process.env, CODEMODE_QUIET: '1', CODEMODE_NO_SPILL: '1' },
    });
    assert.ok(noSpillEnvRaw.includes('code mode output truncated'));
    assert.equal(readdirSync(dir3).length, 0);
  } finally {
    rmSync(dir1, { recursive: true, force: true });
    rmSync(dir2, { recursive: true, force: true });
    rmSync(dir3, { recursive: true, force: true });
  }
});

test('Programmatic executeProgram() default preserves 32 KB MCP inline behavior', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-mcp32-'));
  try {
    const outcome = await executeProgram({
      mode: 'code',
      source: 'return "m".repeat(12000);',
      outDir: dir,
      registry: { describe: () => [] },
    });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.truncated, false);
    assert.equal(outcome.spillPath, null);
    assert.equal(readdirSync(dir).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pruneSpillDir minAgeMs grace window protects brand-new files from count eviction', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-grace-'));
  try {
    const now = Date.now();
    const fresh1 = join(dir, 'inline-2026-12-15T22-00-00-001Z-100-aaaaaaaa.json');
    const fresh2 = join(dir, 'inline-2026-12-15T22-00-00-002Z-100-bbbbbbbb.json');
    const oldFile = join(dir, 'inline-2026-12-15T21-00-00-003Z-100-cccccccc.json');
    writeFileSync(fresh1, '{"ok":true}');
    writeFileSync(fresh2, '{"ok":true}');
    writeFileSync(oldFile, '{"ok":true}');
    utimesSync(fresh1, new Date(now - 1000), new Date(now - 1000));
    utimesSync(fresh2, new Date(now - 2000), new Date(now - 2000));
    utimesSync(oldFile, new Date(now - 20 * 60 * 1000), new Date(now - 20 * 60 * 1000));

    const res = pruneSpillDir(dir, { maxFiles: 1, ttlMs: 0, minAgeMs: 15 * 60 * 1000, now });
    assert.equal(res.removed, 1);
    const remaining = readdirSync(dir);
    assert.equal(remaining.length, 2);
    assert.equal(remaining.includes('inline-2026-12-15T21-00-00-003Z-100-cccccccc.json'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --no-spill + multi-byte UTF-8 enforces 8192 byte cap in boundOutput', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-nospill-utf8-'));
  try {
    const raw = execFileSync(process.execPath, [RUN_MJS, '--spill-dir', dir, '--no-spill', '-e', 'return "\\u4e2d".repeat(4500);'], {
      encoding: 'utf8',
      env: { ...process.env, CODEMODE_QUIET: '1' },
    });
    assert.ok(raw.includes('code mode output truncated'));
    assert.ok(Buffer.byteLength(raw.trimEnd(), 'utf8') <= 8192);
    assert.equal(readdirSync(dir).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI invalid CODEMODE_MAX_OUTPUT_CHARS keeps maxBytes=8192 active', () => {
  const dir1 = mkdtempSync(join(tmpdir(), 'cm-invenv1-'));
  const dir2 = mkdtempSync(join(tmpdir(), 'cm-invenv2-'));
  try {
    for (const [dir, val] of [[dir1, 'auto'], [dir2, '-1']]) {
      const { parsed } = runCli(['--spill-dir', dir, '-e', 'return "\\u4e2d".repeat(4500);'], {
        env: { CODEMODE_MAX_OUTPUT_CHARS: val },
      });
      assert.equal(parsed.truncated, true);
      assert.ok(parsed.spill?.path);
      assert.equal(parsed.maxBytes, 8192);
    }
  } finally {
    rmSync(dir1, { recursive: true, force: true });
    rmSync(dir2, { recursive: true, force: true });
  }
});

test('CLI CODEMODE_MAX_OUTPUT_CHARS=32000 disables 4 KB proactive spill', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-legacy32-'));
  try {
    const { parsed } = runCli(['--spill-dir', dir, '-e', 'return "z".repeat(6000);'], {
      env: { CODEMODE_MAX_OUTPUT_CHARS: '32000' },
    });
    assert.equal(parsed.ok, true);
    assert.equal(parsed.spill, undefined);
    assert.equal(readdirSync(dir).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI bidirectional flag precedence: --no-spill vs --always-spill', () => {
  const dir1 = mkdtempSync(join(tmpdir(), 'cm-prec1-'));
  const dir2 = mkdtempSync(join(tmpdir(), 'cm-prec2-'));
  const dir3 = mkdtempSync(join(tmpdir(), 'cm-prec3-'));
  try {
    const a = runCli(['--spill-dir', dir1, '--no-spill', '--always-spill', '-e', 'return "x".repeat(200);']);
    assert.ok(a.parsed.spill?.path);

    const b = runCli(['--spill-dir', dir2, '--always-spill', '--no-spill', '-e', 'return "x".repeat(200);']);
    assert.equal(b.parsed.spill, undefined);

    const c = runCli(['--spill-dir', dir3, '--always-spill', '-e', 'return "x".repeat(200);'], {
      env: { CODEMODE_NO_SPILL: '1' },
    });
    assert.ok(c.parsed.spill?.path);
  } finally {
    rmSync(dir1, { recursive: true, force: true });
    rmSync(dir2, { recursive: true, force: true });
    rmSync(dir3, { recursive: true, force: true });
  }
});

test('pruneSpillDir hardMaxFiles keeps fresh (<15m) files even when the hard cap is exceeded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-hardcap-'));
  try {
    const now = Date.now();
    for (let i = 0; i < 4; i += 1) {
      const f = join(dir, `inline-2026-12-15T22-00-00-00${i}Z-100-aaaa000${i}.json`);
      writeFileSync(f, '{"ok":true}');
      utimesSync(f, new Date(now - (4 - i) * 1000), new Date(now - (4 - i) * 1000));
    }
    const res = pruneSpillDir(dir, { maxFiles: 1, hardMaxFiles: 2, ttlMs: 0, minAgeMs: 15 * 60 * 1000, now });
    assert.equal(res.removed, 0);
    assert.equal(readdirSync(dir).length, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI 4-8 KB degraded spill write error returns inline JSON without aborting', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-degrade-'));
  const fileAsDir = join(dir, 'not-a-dir');
  writeFileSync(fileAsDir, 'blocker');
  try {
    const { parsed } = runCli(['--spill-dir', fileAsDir, '-e', 'return "k".repeat(5000);']);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.result.length, 5000);
    assert.equal(parsed.spill, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --no-spill + mixed ASCII/CJK (>8000 chars and >8192 bytes) emits single truncation marker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-mixed-'));
  try {
    const raw = execFileSync(
      process.execPath,
      [RUN_MJS, '--spill-dir', dir, '--no-spill', '-e', 'return "a".repeat(4000) + "\\u4e2d".repeat(4500);'],
      { encoding: 'utf8', env: { ...process.env, CODEMODE_QUIET: '1' } },
    );
    const matches = raw.match(/code mode output truncated/g) ?? [];
    assert.equal(matches.length, 1);
    assert.ok(Buffer.byteLength(raw.trimEnd(), 'utf8') <= 8192);
    assert.equal(readdirSync(dir).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI 12 parallel processes on same spill-dir produce 12 distinct valid spill files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-parallel12-'));
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  try {
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, idx) => execFileAsync(
        process.execPath,
        [RUN_MJS, '--spill-dir', dir, '-e', `return { idx: ${idx}, pad: "p".repeat(5000) };`],
        { encoding: 'utf8', env: { ...process.env, CODEMODE_QUIET: '1' } },
      )),
    );
    const paths = new Set();
    for (const { stdout } of results) {
      const parsed = JSON.parse(stdout);
      assert.equal(parsed.ok, true);
      assert.ok(parsed.spill?.path);
      paths.add(parsed.spill.path);
    }
    assert.equal(paths.size, 12);
    assert.equal(readdirSync(dir).length, 12);
    assert.equal(readdirSync(dir).filter((f) => f.endsWith('.json')).length, 12);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createDispatcher respects noSpill=true on >32 KB payloads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-mcp-nospill-'));
  const { createDispatcher } = await import('../src/mcp-server.mjs');
  const { createRegistry } = await import('../src/tools.mjs');
  try {
    const dispatcher = createDispatcher({
      version: '1.4.0',
      registry: createRegistry({ plugins: [] }),
      outDir: dir,
      noSpill: true,
    });
    await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    });
    const res = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'run_code', arguments: { code: 'return "s".repeat(35000);' } },
    });
    assert.equal(res.error, undefined);
    assert.notEqual(res.result?.isError, true);
    const compactBounded = JSON.parse(res.result?.content?.[0]?.text);
    assert.equal(compactBounded.truncated, true);
    assert.equal(compactBounded.spill, undefined);

    const fullRes = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'run_code', arguments: { code: 'return "s".repeat(35000);', verbose: true } },
    });
    assert.ok(fullRes.result?.content?.[0]?.text?.includes('code mode output truncated'));
    assert.equal(readdirSync(dir).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
