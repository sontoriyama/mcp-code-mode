import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  computeRunSavings,
  formatRunSavingsLine,
  isSavingsSummaryRequested,
  isTelemetryDisabled,
  readLocalSavingsSummary,
  recordLocalSavings,
  resolveTelemetryPath,
  TELEMETRY_FILENAME,
} from '../src/telemetry.mjs';
import { COMPACT_DOCTOR_MAX_CHARS, projectCompactDoctor, runDoctor } from '../src/doctor.mjs';
import { parseCliArgs } from '../src/run.mjs';

const ENABLED_ENV = {};

const execFileAsync = promisify(execFile);
const HERE = fileURLToPath(new URL('.', import.meta.url));
const RUN_MJS = resolve(HERE, '../src/run.mjs');
const TELEMETRY_MJS_URL = pathToFileURL(resolve(HERE, '../src/telemetry.mjs')).href;
const CACHE_MOCK_SERVER = resolve(HERE, 'fixtures/cache-mock-mcp-server.mjs');

function runCli(args, env = {}) {
  const mergedEnv = { ...process.env, ...env };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete mergedEnv[k];
  }
  try {
    const stdout = execFileSync(process.execPath, [RUN_MJS, ...args], {
      encoding: 'utf8',
      env: mergedEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (e) {
    return {
      status: e.status ?? 1,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? ''),
    };
  }
}

function runCliWithStderr(args, env = {}) {
  const mergedEnv = { ...process.env, ...env };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete mergedEnv[k];
  }
  const res = spawnSync(process.execPath, [RUN_MJS, ...args], {
    encoding: 'utf8',
    env: mergedEnv,
  });
  return {
    status: res.status ?? 1,
    stdout: String(res.stdout ?? ''),
    stderr: String(res.stderr ?? ''),
  };
}

test('telemetry helpers: env opt-out, run savings computation, and formatting', () => {
  assert.equal(isTelemetryDisabled({}), false);
  assert.equal(isTelemetryDisabled({ CODEMODE_NO_TELEMETRY: '1' }), true);
  assert.equal(isTelemetryDisabled({ CODEMODE_TELEMETRY: '0' }), true);
  assert.equal(isTelemetryDisabled({ CODEMODE_TELEMETRY: 'off' }), true);
  assert.equal(isTelemetryDisabled({}, true), true);

  assert.equal(isSavingsSummaryRequested({}), false);
  assert.equal(isSavingsSummaryRequested({ CODEMODE_SAVINGS_SUMMARY: '1' }), true);
  assert.equal(isSavingsSummaryRequested({}, true), true);

  const s = computeRunSavings({
    toolCalls: 10,
    compact: true,
    fullBytes: 3000,
    shownBytes: 1200,
    cacheStats: { hits: 3, misses: 1 },
    spillBytes: 3000,
  });
  assert.equal(s.toolCalls, 10);
  assert.equal(s.collapsedCalls, 9);
  assert.equal(s.compactBytesBefore, 3000);
  assert.equal(s.compactBytesAfter, 1200);
  assert.equal(s.compactBytesSaved, 1800);
  assert.equal(s.compactSavingsPct, 60);
  assert.equal(s.cacheHits, 3);
  assert.equal(s.cacheMisses, 1);
  assert.equal(s.cacheHitRatePct, 75);
  assert.equal(s.spillBytes, 3000);

  const line = formatRunSavingsLine(s);
  assert.match(line, /^\[codemode\] savings: calls=10 \(collapsed=9\)/);
  assert.match(line, /compact=3000B->1200B \(-60\.0%\)/);
  assert.match(line, /cache=3\/4 \(75\.0%\)/);
  assert.match(line, /spill=3000B/);
});

test('telemetry store: records, aggregates, recovers from corrupt JSON, and rejects symlinks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-telemetry-unit-'));
  try {
    const r1 = recordLocalSavings(computeRunSavings({
      toolCalls: 4,
      compact: true,
      fullBytes: 1000,
      shownBytes: 400,
      cacheStats: { hits: 2, misses: 2 },
      spillBytes: 1000,
    }), { dir, env: ENABLED_ENV });
    assert.equal(r1.recorded, true);
    assert.equal(existsSync(resolveTelemetryPath({ dir, env: ENABLED_ENV })), true);

    const r2 = recordLocalSavings(computeRunSavings({
      toolCalls: 2,
      compact: false,
      fullBytes: 500,
      shownBytes: 500,
      cacheStats: { hits: 2, misses: 0 },
      spillBytes: 0,
    }), { dir, env: ENABLED_ENV });
    assert.equal(r2.recorded, true);

    const summary = readLocalSavingsSummary({ dir, env: ENABLED_ENV });
    assert.equal(summary.enabled, true);
    assert.equal(summary.scope, 'local');
    assert.equal(summary.runs, 2);
    assert.equal(summary.toolCalls, 6);
    assert.equal(summary.collapsedCalls, 4); // (4-1) + (2-1)
    assert.equal(summary.compact.runs, 1);
    assert.equal(summary.compact.bytesBefore, 1000);
    assert.equal(summary.compact.bytesAfter, 400);
    assert.equal(summary.compact.bytesSaved, 600);
    assert.equal(summary.compact.savingsPct, 60);
    assert.equal(summary.cache.hits, 4);
    assert.equal(summary.cache.misses, 2);
    assert.equal(summary.cache.total, 6);
    assert.equal(summary.cache.hitRatePct, 66.7);
    assert.equal(summary.spill.runsSpilled, 1);
    assert.equal(summary.spill.totalBytesWritten, 1000);

    // Disabled mode reports enabled: false and never writes
    const disabledSummary = readLocalSavingsSummary({ dir, env: ENABLED_ENV, disabled: true });
    assert.deepEqual(disabledSummary, { enabled: false, scope: 'local' });
    const skipped = recordLocalSavings(computeRunSavings({ toolCalls: 5 }), { dir, env: ENABLED_ENV, disabled: true });
    assert.equal(skipped.recorded, false);

    // Corrupt file recovers gracefully on read/write
    writeFileSync(resolveTelemetryPath({ dir, env: ENABLED_ENV }), '{not-valid-json', 'utf8');
    const recovered = readLocalSavingsSummary({ dir, env: ENABLED_ENV });
    assert.equal(recovered.runs, 0);
    const r3 = recordLocalSavings(computeRunSavings({ toolCalls: 3 }), { dir, env: ENABLED_ENV });
    assert.equal(r3.recorded, true);
    assert.equal(readLocalSavingsSummary({ dir, env: ENABLED_ENV }).runs, 1);

    // Symlink target is rejected
    const symDir = mkdtempSync(join(tmpdir(), 'cm-telemetry-sym-'));
    try {
      const target = join(symDir, 'target.json');
      writeFileSync(target, '{"runs":99}', 'utf8');
      const linkPath = join(symDir, TELEMETRY_FILENAME);
      try {
        symlinkSync(target, linkPath);
      } catch {
        // Windows without Developer Mode / symlink privilege: skip symlink sub-check
        return;
      }
      const res = recordLocalSavings(computeRunSavings({ toolCalls: 2 }), { dir: symDir, env: ENABLED_ENV });
      assert.equal(res.recorded, false);
      assert.equal(readFileSync(target, 'utf8'), '{"runs":99}');
    } finally {
      rmSync(symDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseCliArgs: supports --savings and --no-telemetry / --no-savings flags and env', () => {
  const def = parseCliArgs(['-e', 'return 1'], {});
  assert.equal(def.showSavings, false);
  assert.equal(def.noTelemetry, false);

  const withSavings = parseCliArgs(['--savings', '-e', 'return 1'], {});
  assert.equal(withSavings.showSavings, true);
  assert.equal(withSavings.noTelemetry, false);

  const disabled = parseCliArgs(['--savings', '--no-telemetry', '-e', 'return 1'], {});
  assert.equal(disabled.noTelemetry, true);
  assert.equal(disabled.showSavings, false);

  const envDisabled = parseCliArgs(['-e', 'return 1'], { CODEMODE_NO_TELEMETRY: '1' });
  assert.equal(envDisabled.noTelemetry, true);

  const docDisabled = parseCliArgs(['--doctor', '--no-telemetry'], {});
  assert.equal(docDisabled.mode, 'doctor');
  assert.equal(docDisabled.noTelemetry, true);
});

test('CLI E2E: pure JSON stdout, silent by default, --savings on stderr, --doctor aggregation & opt-out', { timeout: 30000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-telemetry-e2e-'));
  const spillDir = join(dir, 'spills');
  const telemetryDir = join(dir, 'telemetry');
  const cacheDir = join(dir, 'cache');
  const mcpConfigPath = join(dir, 'mcp.json');
  writeFileSync(mcpConfigPath, JSON.stringify({
    mcpServers: {
      cm: { command: process.execPath, args: [CACHE_MOCK_SERVER] },
    },
  }), 'utf8');

  try {
    // 1. Default run: pure JSON stdout, NO savings line on stderr, spill dir never polluted by telemetry
    const run1 = runCliWithStderr(
      [
        '--mcp-config', mcpConfigPath,
        '--spill-dir', spillDir,
        '--cache', cacheDir,
        '--compact',
        '--always-spill',
        '-e', 'const a = await tools.mcp.cm.read_item({ id: 1 }); const b = await tools.mcp.cm.read_item({ id: 2 }); return { a, b };',
      ],
      { CODEMODE_TELEMETRY_DIR: telemetryDir, CODEMODE_NO_TELEMETRY: undefined, CODEMODE_TELEMETRY: undefined, CODEMODE_QUIET: undefined },
    );
    assert.equal(run1.status, 0, run1.stderr);
    const parsed1 = JSON.parse(run1.stdout);
    assert.equal(parsed1.ok, true);
    assert.doesNotMatch(run1.stderr, /\[codemode\] savings:/);
    assert.equal(existsSync(join(spillDir, TELEMETRY_FILENAME)), false);

    // 2. Second run with --savings: hits readOnlyHint cache, prints savings on stderr, stdout stays pure JSON
    const run2 = runCliWithStderr(
      [
        '--mcp-config', mcpConfigPath,
        '--spill-dir', spillDir,
        '--cache', cacheDir,
        '--compact',
        '--always-spill',
        '--savings',
        '-e', 'const a = await tools.mcp.cm.read_item({ id: 1 }); const b = await tools.mcp.cm.read_item({ id: 2 }); return { a, b };',
      ],
      { CODEMODE_TELEMETRY_DIR: telemetryDir, CODEMODE_NO_TELEMETRY: undefined, CODEMODE_TELEMETRY: undefined, CODEMODE_QUIET: undefined },
    );
    assert.equal(run2.status, 0, run2.stderr);
    const parsed2 = JSON.parse(run2.stdout);
    assert.equal(parsed2.ok, true);
    assert.match(run2.stderr, /\[codemode\] savings: calls=2 \(collapsed=1\)/);
    assert.match(run2.stderr, /compact=\d+B->\d+B \(-\d+\.\d+%\)/);
    assert.match(run2.stderr, /cache=2\/2 \(100\.0%\)/);
    assert.match(run2.stderr, /spill=\d+B/);

    // 3. --doctor surfaces aggregated local savings + live spill count/bytes right after outDir
    const doc = runCli(
      ['--doctor', '--spill-dir', spillDir, '--skills', 'off'],
      { CODEMODE_TELEMETRY_DIR: telemetryDir, CODEMODE_NO_TELEMETRY: undefined, CODEMODE_TELEMETRY: undefined },
    );
    assert.equal(doc.status, 0, doc.stderr);
    const report = JSON.parse(doc.stdout);
    const reportKeys = Object.keys(report);
    assert.equal(reportKeys.indexOf('savings'), reportKeys.indexOf('outDir') + 1);
    assert.equal(report.savings.enabled, true);
    assert.equal(report.savings.scope, 'local');
    assert.equal(report.savings.runs, 2);
    assert.equal(report.savings.toolCalls, 4);
    assert.equal(report.savings.collapsedCalls, 2);
    assert.equal(report.savings.compact.runs, 2);
    assert.ok(report.savings.compact.bytesBefore > report.savings.compact.bytesAfter);
    assert.ok(report.savings.compact.savingsPct > 0);
    assert.equal(report.savings.cache.hits, 2);
    assert.equal(report.savings.cache.misses, 2);
    assert.equal(report.savings.cache.hitRatePct, 50);
    assert.equal(report.savings.spill.runsSpilled, 2);
    assert.ok(report.savings.spill.totalBytesWritten > 0);
    assert.equal(report.savings.spill.currentFiles, 2);
    assert.ok(report.savings.spill.currentBytes > 0);

    // 4. --no-telemetry suppresses recording and --doctor reports enabled: false
    const telemetryDirDisabled = join(dir, 'telemetry-disabled');
    const runDisabled = runCliWithStderr(
      ['--spill-dir', spillDir, '--savings', '--no-telemetry', '-e', 'return { ok: 1 };'],
      { CODEMODE_TELEMETRY_DIR: telemetryDirDisabled, CODEMODE_NO_TELEMETRY: undefined, CODEMODE_TELEMETRY: undefined },
    );
    assert.equal(runDisabled.status, 0, runDisabled.stderr);
    assert.equal(JSON.parse(runDisabled.stdout).ok, true);
    assert.doesNotMatch(runDisabled.stderr, /\[codemode\] savings:/);
    assert.equal(existsSync(join(telemetryDirDisabled, TELEMETRY_FILENAME)), false);

    const docDisabled = runDoctor({
      version: '2.8.2',
      outDir: { outDir: spillDir, isManagedTemp: false, rootDir: null },
      skillsPolicy: 'off',
      telemetryDisabled: true,
    });
    assert.deepEqual(docDisabled.savings, { enabled: false, scope: 'local' });

    // 5. --no-spill keeps spillDir completely untouched while still recording local savings metrics
    const spillDirNoSpill = join(dir, 'spills-nospill');
    const telemetryDirNoSpill = join(dir, 'telemetry-nospill');
    const runNoSpill = runCliWithStderr(
      ['--spill-dir', spillDirNoSpill, '--no-spill', '--compact', '-e', 'return { ok: 1 };'],
      { CODEMODE_TELEMETRY_DIR: telemetryDirNoSpill, CODEMODE_NO_TELEMETRY: undefined, CODEMODE_TELEMETRY: undefined },
    );
    assert.equal(runNoSpill.status, 0, runNoSpill.stderr);
    assert.equal(existsSync(spillDirNoSpill), false);
    const noSpillSummary = readLocalSavingsSummary({ dir: telemetryDirNoSpill, env: ENABLED_ENV });
    assert.equal(noSpillSummary.runs, 1);
    assert.equal(noSpillSummary.compact.runs, 1);
    assert.equal(noSpillSummary.spill.runsSpilled, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('telemetry store: advisory lockfile preserves all updates under real multi-process concurrency', { timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-telemetry-conc-'));
  const workers = 8;
  const workerScript = `
    import { computeRunSavings, recordLocalSavings } from ${JSON.stringify(TELEMETRY_MJS_URL)};
    const res = recordLocalSavings(computeRunSavings({
      toolCalls: 3,
      compact: true,
      fullBytes: 1000,
      shownBytes: 400,
      cacheStats: { hits: 1, misses: 2 },
      spillBytes: 1000,
    }), { dir: process.argv[1] });
    if (!res.recorded) process.exit(1);
  `;
  try {
    const childEnv = { ...process.env };
    delete childEnv.CODEMODE_NO_TELEMETRY;
    delete childEnv.CODEMODE_TELEMETRY;
    const runs = Array.from({ length: workers }, () => execFileAsync(
      process.execPath,
      ['--input-type=module', '-e', workerScript, dir],
      { env: childEnv },
    ));
    await Promise.all(runs);

    const target = resolveTelemetryPath({ dir, env: ENABLED_ENV });
    assert.equal(existsSync(`${target}.lock`), false, 'advisory lockfile should be cleaned up');

    const summary = readLocalSavingsSummary({ dir, env: ENABLED_ENV });
    assert.equal(summary.runs, workers);
    assert.equal(summary.toolCalls, workers * 3);
    assert.equal(summary.collapsedCalls, workers * 2);
    assert.equal(summary.compact.runs, workers);
    assert.equal(summary.compact.bytesBefore, workers * 1000);
    assert.equal(summary.compact.bytesAfter, workers * 400);
    assert.equal(summary.cache.hits, workers);
    assert.equal(summary.cache.misses, workers * 2);
    assert.equal(summary.spill.runsSpilled, workers);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readLocalSavingsSummary: sets spill.truncated: true when outDir exceeds 500 spill files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-telemetry-trunc-'));
  const outDir = join(dir, 'spills');
  mkdirSync(outDir, { recursive: true });
  try {
    for (let i = 0; i < 505; i += 1) {
      writeFileSync(join(outDir, `run-2026-12-23T00-00-00-000Z-${String(i).padStart(4, '0')}.json`), '{"ok":true}\n', 'utf8');
    }
    const summary = readLocalSavingsSummary({ outDir, dir, env: ENABLED_ENV });
    assert.equal(summary.enabled, true);
    assert.equal(summary.spill.currentFiles, 500);
    assert.equal(summary.spill.truncated, true);
    assert.ok(summary.spill.currentBytes >= 500 * 12);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('telemetry store: startedAt is created once, preserved across rewrites, and stays null on legacy v3 stores', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-telemetry-started-'));
  try {
    const t1 = '2026-12-30T01:00:00.000Z';
    const t2 = '2026-12-30T02:00:00.000Z';
    const t3 = '2026-12-30T03:00:00.000Z';

    const r1 = recordLocalSavings(computeRunSavings({ toolCalls: 2 }), { dir, env: ENABLED_ENV, now: () => t1 });
    assert.equal(r1.recorded, true);
    assert.equal(r1.store.startedAt, t1);
    assert.equal(r1.store.updatedAt, t1);

    const r2 = recordLocalSavings(computeRunSavings({ toolCalls: 3 }), { dir, env: ENABLED_ENV, now: () => t2 });
    assert.equal(r2.recorded, true);
    assert.equal(r2.store.startedAt, t1);
    assert.equal(r2.store.updatedAt, t2);

    const r3 = recordLocalSavings(computeRunSavings({ toolCalls: 1 }), { dir, env: ENABLED_ENV, now: () => t3 });
    assert.equal(r3.recorded, true);
    assert.equal(r3.store.startedAt, t1);
    assert.equal(r3.store.updatedAt, t3);

    const onDisk = JSON.parse(readFileSync(resolveTelemetryPath({ dir, env: ENABLED_ENV }), 'utf8'));
    assert.equal(onDisk.schemaVersion, 3);
    assert.equal(onDisk.startedAt, t1);
    assert.equal(onDisk.updatedAt, t3);
    assert.equal(onDisk.runs, 3);

    const legacyDir = mkdtempSync(join(tmpdir(), 'cm-telemetry-legacy-v3-'));
    try {
      const legacyPath = resolveTelemetryPath({ dir: legacyDir, env: ENABLED_ENV });
      writeFileSync(legacyPath, `${JSON.stringify({
        schemaVersion: 3,
        updatedAt: '2026-12-20T00:00:00.000Z',
        runs: 7,
        toolCalls: 21,
        collapsedCalls: 14,
        compactRuns: 2,
        compactBytesBefore: 4000,
        compactBytesAfter: 1000,
        cacheHits: 5,
        cacheMisses: 1,
        spillsWritten: 1,
        spillBytesWritten: 512,
        runsLogged: 0,
        runsLog: [],
        sources: [],
        failures: [],
        failureEvents: {},
      }, null, 2)}\n`, 'utf8');

      const beforeWrite = readLocalSavingsSummary({ dir: legacyDir, env: ENABLED_ENV });
      assert.equal(beforeWrite.startedAt, null);
      assert.equal(beforeWrite.runs, 7);
      assert.equal(beforeWrite.toolCalls, 21);
      assert.equal(beforeWrite.collapsedCalls, 14);
      assert.equal(beforeWrite.compact.bytesSaved, 3000);

      const afterWrite = recordLocalSavings(computeRunSavings({ toolCalls: 2 }), {
        dir: legacyDir,
        env: ENABLED_ENV,
        now: () => t3,
      });
      assert.equal(afterWrite.recorded, true);
      assert.equal(afterWrite.store.startedAt, null);
      assert.equal(afterWrite.store.runs, 8);
      assert.equal(afterWrite.store.updatedAt, t3);
    } finally {
      rmSync(legacyDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor --compact: exposes startedAt and last24h with accurate windowTruncated flag', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-telemetry-24h-'));
  const spillDir = join(dir, 'spills');
  mkdirSync(spillDir, { recursive: true });
  try {
    const nowMs = Date.parse('2026-12-31T12:00:00.000Z');
    const oldAt = nowMs - 25 * 3600_000;
    const recent1 = nowMs - 2 * 3600_000;
    const recent2 = nowMs - 30 * 60_000;
    const env = { CODEMODE_TELEMETRY_DIR: dir };

    recordLocalSavings(computeRunSavings({
      toolCalls: 10,
      compact: true,
      fullBytes: 5000,
      shownBytes: 1000,
    }), { dir, env, now: () => new Date(oldAt).toISOString() });
    recordLocalSavings(computeRunSavings({
      toolCalls: 4,
      compact: true,
      fullBytes: 2000,
      shownBytes: 500,
    }), { dir, env, now: () => new Date(recent1).toISOString() });
    recordLocalSavings(computeRunSavings({
      toolCalls: 3,
      compact: true,
      fullBytes: 1000,
      shownBytes: 200,
    }), { dir, env, now: () => new Date(recent2).toISOString() });

    const doc = runDoctor({
      version: '2.39.1',
      outDir: { outDir: spillDir, isManagedDefault: false, rootDir: null },
      skillsPolicy: 'off',
      env,
      telemetryDisabled: false,
      nowMs,
    });
    assert.equal(doc.savings.startedAt, new Date(oldAt).toISOString());
    assert.deepEqual(doc.savings.last24h, {
      runs: 2,
      collapsedCalls: 5,
      compactBytesSaved: 2300,
      windowTruncated: false,
    });

    const compact = projectCompactDoctor(doc);
    assert.ok(JSON.stringify(compact).length <= COMPACT_DOCTOR_MAX_CHARS);
    assert.deepEqual(compact.savings, {
      startedAt: new Date(oldAt).toISOString(),
      runs: 3,
      collapsedCalls: 14,
      compactBytesSaved: 6300,
      last24h: {
        runs: 2,
        collapsedCalls: 5,
        compactBytesSaved: 2300,
        windowTruncated: false,
      },
    });

    // Overflow buffer (> 500 runs) all within the last 24h -> windowTruncated: true.
    const truncDir = mkdtempSync(join(tmpdir(), 'cm-telemetry-24h-trunc-'));
    try {
      const truncPath = resolveTelemetryPath({ dir: truncDir, env: ENABLED_ENV });
      const base = nowMs - 10 * 3600_000;
      const runsLog = Array.from({ length: 500 }, (_, i) => ({
        at: base + i * 1000,
        compact: true,
        toolCalls: 2,
        collapsedCalls: 1,
        compactBytesBefore: 100,
        compactBytesAfter: 40,
        cacheHits: 0,
        cacheMisses: 0,
        spillsWritten: 0,
        spillBytes: 0,
      }));
      writeFileSync(truncPath, `${JSON.stringify({
        schemaVersion: 3,
        startedAt: new Date(base - 100_000).toISOString(),
        updatedAt: new Date(base + 499_000).toISOString(),
        runs: 505,
        toolCalls: 1010,
        collapsedCalls: 505,
        compactRuns: 505,
        compactBytesBefore: 50500,
        compactBytesAfter: 20200,
        cacheHits: 0,
        cacheMisses: 0,
        spillsWritten: 0,
        spillBytesWritten: 0,
        runsLogged: 505,
        runsLog,
        sources: [],
        failures: [],
        failureEvents: {},
      }, null, 2)}\n`, 'utf8');

      const truncDoc = runDoctor({
        version: '2.39.1',
        outDir: { outDir: spillDir, isManagedDefault: false, rootDir: null },
        skillsPolicy: 'off',
        env: { CODEMODE_TELEMETRY_DIR: truncDir },
        telemetryDisabled: false,
        nowMs,
      });
      const truncCompact = projectCompactDoctor(truncDoc);
      assert.equal(truncCompact.savings.last24h.runs, 500);
      assert.equal(truncCompact.savings.last24h.windowTruncated, true);

      // Same 505 logged runs, but oldest retained entry is older than 24h -> windowTruncated: false.
      runsLog[0].at = nowMs - 26 * 3600_000;
      writeFileSync(truncPath, `${JSON.stringify({
        schemaVersion: 3,
        startedAt: new Date(nowMs - 30 * 3600_000).toISOString(),
        updatedAt: new Date(base + 499_000).toISOString(),
        runs: 505,
        toolCalls: 1010,
        collapsedCalls: 505,
        compactRuns: 505,
        compactBytesBefore: 50500,
        compactBytesAfter: 20200,
        cacheHits: 0,
        cacheMisses: 0,
        spillsWritten: 0,
        spillBytesWritten: 0,
        runsLogged: 505,
        runsLog,
        sources: [],
        failures: [],
        failureEvents: {},
      }, null, 2)}\n`, 'utf8');

      const covered = readLocalSavingsSummary({ dir: truncDir, env: ENABLED_ENV, nowMs });
      assert.equal(covered.last24h.runs, 499);
      assert.equal(covered.last24h.windowTruncated, false);
    } finally {
      rmSync(truncDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('setup-env: disables telemetry by default so npm test does not pollute local store', () => {
  assert.equal(process.env.CODEMODE_NO_TELEMETRY, '1');
  const dir = mkdtempSync(join(tmpdir(), 'cm-telemetry-setup-env-'));
  try {
    const res = recordLocalSavings(computeRunSavings({ toolCalls: 4 }), { dir });
    assert.deepEqual(res, { recorded: false, reason: 'disabled' });
    assert.equal(existsSync(resolveTelemetryPath({ dir })), false);

    const cliRes = runCliWithStderr(['-e', 'return { ok: 1 };'], { CODEMODE_TELEMETRY_DIR: dir });
    assert.equal(cliRes.status, 0, cliRes.stderr);
    assert.equal(existsSync(resolveTelemetryPath({ dir })), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
