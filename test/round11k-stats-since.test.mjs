import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseSinceEpochMs,
  computeRunSavings,
  readLocalSavingsSummary,
  recordLocalSavings,
  resolveTelemetryPath,
} from '../src/telemetry.mjs';
import { buildStatsReport, formatStatsHuman, formatStatsJson } from '../src/stats.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN_MJS = join(REPO_ROOT, 'src', 'run.mjs');

const RUN_A_AT = '2026-12-27T01:00:00.000Z';
const RUN_B_AT = '2026-12-27T01:05:00.000Z';
const BETWEEN_AT = '2026-12-27T01:02:00.000Z';

function runNode(args, { cwd, env, input } = {}) {
  const res = spawnSync(process.execPath, [RUN_MJS, ...args], {
    cwd,
    env,
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 30000,
  });
  const spawnFailure = res.error
    ? `\n[runNode error] ${res.error.message}`
    : (res.signal ? `\n[runNode signal] ${res.signal}` : '');
  return {
    status: res.status ?? 1,
    stdout: String(res.stdout ?? ''),
    stderr: `${String(res.stderr ?? '')}${spawnFailure}`,
  };
}

function cliEnv(extra = {}) {
  const env = { ...process.env };
  delete env.CODEMODE_TELEMETRY_FILE;
  delete env.CODEMODE_TELEMETRY_DIR;
  delete env.CODEMODE_NO_TELEMETRY;
  delete env.CODEMODE_TELEMETRY;
  delete env.CODEMODE_OUT_DIR;
  delete env.CODEMODE_QUIET;
  delete env.CODEMODE_SAVINGS_SUMMARY;
  return { ...env, ...extra };
}

function seedTwoRuns(env, cwd) {
  recordLocalSavings(computeRunSavings({
    toolCalls: 5,
    compact: true,
    fullBytes: 10000,
    shownBytes: 2000,
    cacheStats: { hits: 3, misses: 1 },
    spillBytes: 4096,
  }), { cwd, env, now: () => RUN_A_AT });
  recordLocalSavings(computeRunSavings({
    toolCalls: 3,
    compact: false,
    fullBytes: 5000,
    shownBytes: 5000,
    cacheStats: { hits: 0, misses: 2 },
    spillBytes: 0,
  }), { cwd, env, now: () => RUN_B_AT });
}

test('R11k T7: sinceMs windows the per-run ledger and ignores older runs', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r11k-since-window-'));
  try {
    const workspace = join(root, 'workspace');
    const telemetryDir = join(root, 'telemetry');
    mkdirSync(workspace, { recursive: true });
    const env = { CODEMODE_TELEMETRY_DIR: telemetryDir };
    seedTwoRuns(env, workspace);

    const sinceMs = Date.parse(BETWEEN_AT);
    const windowed = readLocalSavingsSummary({ dir: telemetryDir, env, sinceMs });
    assert.equal(windowed.sinceMs, sinceMs);
    assert.equal(windowed.since, BETWEEN_AT);
    assert.equal(windowed.samples, 1);
    assert.equal(windowed.runs, 1);
    assert.equal(windowed.toolCalls, 3);
    assert.equal(windowed.collapsedCalls, 2);
    assert.equal(windowed.compact.runs, 0);
    assert.equal(windowed.compact.bytesBefore, 0);
    assert.equal(windowed.compact.bytesAfter, 0);
    assert.equal(windowed.compact.bytesSaved, 0);
    assert.equal(windowed.compact.savingsPct, null);
    assert.equal(windowed.cache.hits, 0);
    assert.equal(windowed.cache.misses, 2);
    assert.equal(windowed.cache.total, 2);
    assert.equal(windowed.cache.hitRatePct, 0);
    assert.equal(windowed.spill.runsSpilled, 0);
    assert.equal(windowed.spill.totalBytesWritten, 0);
    assert.equal(windowed.note, null);
    // updatedAt stays the store-wide timestamp; the window is the new information.
    assert.equal(windowed.updatedAt, RUN_B_AT);

    // The whole store is still visible without a window.
    assert.equal(readLocalSavingsSummary({ dir: telemetryDir, env }).runs, 2);

    // A window that starts before every recorded run sums exactly to the aggregate.
    const all = readLocalSavingsSummary({ dir: telemetryDir, env, sinceMs: 0 });
    assert.equal(all.samples, 2);
    assert.equal(all.runs, 2);
    assert.equal(all.toolCalls, 8);
    assert.equal(all.collapsedCalls, 6);
    assert.equal(all.compact.runs, 1);
    assert.equal(all.compact.bytesSaved, 8000);
    assert.equal(all.cache.hits, 3);
    assert.equal(all.cache.misses, 3);
    assert.equal(all.spill.runsSpilled, 1);
    assert.equal(all.spill.totalBytesWritten, 4096);
    assert.equal(all.note, null);

    // A cut-off after every recorded run is an explicit zero delta, not missing data.
    const empty = readLocalSavingsSummary({ dir: telemetryDir, env, sinceMs: Date.parse('2026-12-28T00:00:00.000Z') });
    assert.equal(empty.samples, 0);
    assert.equal(empty.runs, 0);
    assert.equal(empty.toolCalls, 0);
    assert.equal(empty.compact.bytesSaved, 0);
    assert.equal(empty.cache.total, 0);
    assert.equal(empty.spill.totalBytesWritten, 0);
    assert.equal(typeof empty.note, 'string');
    assert.match(empty.note, /no runs recorded since 2026-12-28T00:00:00\.000Z/);
    assert.doesNotMatch(JSON.stringify(empty), /NaN/);

    // buildStatsReport threads the window through and derives savings from it only.
    const spillDir = join(root, 'spills');
    const report = buildStatsReport({ cwd: workspace, env, outDir: spillDir, sinceMs });
    assert.equal(report.sinceMs, sinceMs);
    assert.equal(report.since, BETWEEN_AT);
    assert.equal(report.samples, 1);
    assert.equal(report.runs, 1);
    assert.equal(report.toolCalls, 3);
    assert.equal(report.collapsedCalls, 2);
    assert.equal(report.collapsedPct, 66.7);
    assert.equal(report.compact.bytesSaved, 0);
    assert.equal(report.cache.total, 2);
    assert.equal(report.spill.totalBytesWritten, 0);
    assert.equal(report.savings.bytesUpperBound, 0);
    assert.equal(report.savings.estimatedTokens, 0);
    assert.equal(report.note, null);

    const human = formatStatsHuman(report);
    assert.match(human, /^mcp-code-mode stats - local savings summary/);
    assert.match(human, /Since      2026-12-27T01:02:00\.000Z/);
    assert.match(human, /Samples    1/);
    assert.match(human, /Runs           1/);
    assert.match(human, /Tool calls     3/);
    assert.match(human, /Tracked savings \(upper bound\)  0 B/);
    assert.doesNotMatch(human, /NaN/);

    const parsed = JSON.parse(formatStatsJson(report));
    assert.deepEqual(parsed, report);
    assert.equal(parsed.sinceMs, sinceMs);
    assert.equal(parsed.since, BETWEEN_AT);
    assert.equal(parsed.samples, 1);
    assert.equal(parsed.note, null);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R11k T7: stats without --since keeps the pre-change aggregate shape byte-for-byte', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r11k-since-shape-'));
  try {
    const workspace = join(root, 'workspace');
    const telemetryDir = join(root, 'telemetry');
    const spillDir = join(root, 'spills');
    mkdirSync(workspace, { recursive: true });
    const env = { CODEMODE_TELEMETRY_DIR: telemetryDir };
    seedTwoRuns(env, workspace);

    const summary = readLocalSavingsSummary({ dir: telemetryDir, env });
    assert.deepEqual(Object.keys(summary), [
      'enabled', 'scope', 'file', 'startedAt', 'updatedAt', 'runs', 'toolCalls', 'collapsedCalls',
      'compact', 'cache', 'spill', 'last24h',
    ]);
    assert.deepEqual(Object.keys(summary.compact), ['runs', 'bytesBefore', 'bytesAfter', 'bytesSaved', 'savingsPct']);
    assert.deepEqual(Object.keys(summary.cache), ['hits', 'misses', 'total', 'hitRatePct']);
    assert.deepEqual(Object.keys(summary.spill), ['runsSpilled', 'totalBytesWritten', 'currentFiles', 'currentBytes']);
    assert.deepEqual(Object.keys(summary.last24h), ['runs', 'collapsedCalls', 'compactBytesSaved', 'windowTruncated']);
    assert.equal('sinceMs' in summary, false);
    assert.equal('samples' in summary, false);
    assert.equal('note' in summary, false);

    const report = buildStatsReport({ cwd: workspace, env, outDir: spillDir });
    assert.deepEqual(Object.keys(report), [
      'enabled', 'scope', 'workspace', 'file', 'startedAt', 'updatedAt', 'runs', 'toolCalls', 'collapsedCalls',
      'collapsedPct', 'compact', 'cache', 'spill', 'savings',
    ]);

    const expectedHuman = [
      'mcp-code-mode stats - local savings summary',
      '',
      `Workspace  ${workspace}`,
      'Scope      local',
      `Started    ${RUN_A_AT}`,
      `Updated    ${RUN_B_AT}`,
      '',
      'Runs           2',
      'Tool calls     8',
      'Collapsed      6 of 8 (75.0%) calls batched into fewer turns',
      '',
      'Compact        9.8 KB -> 2.0 KB | saved 7.8 KB (80.0%) | runs 1',
      'Spill          4.0 KB moved to disk | runs 1 | 0 files, 0 B live',
      'Cache          3/6 hits (50.0%)',
      '',
      'Tracked savings (upper bound)  11.8 KB (~3,024 tokens, ~$0.01 est. at $3.00/1M input tokens; compact + spill)',
      '  Note: Estimates bytes kept out of context (upper bound at 4 B/tok), not actual provider billing or harness truncation deductions.',
    ].join('\n');
    assert.equal(formatStatsHuman(report), expectedHuman);
    assert.deepEqual(JSON.parse(formatStatsJson(report)), report);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R11k T7: a pre-existing v1 store without a ledger loads cleanly and reports samples 0 with a note', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r11k-since-v1-'));
  try {
    const workspace = join(root, 'workspace');
    const telemetryDir = join(root, 'telemetry');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(telemetryDir, { recursive: true });
    const storePath = join(telemetryDir, 'savings-summary.json');
    writeFileSync(storePath, `${JSON.stringify({
      schemaVersion: 1,
      updatedAt: '2026-12-20T10:00:00.000Z',
      runs: 5,
      toolCalls: 20,
      collapsedCalls: 15,
      compactRuns: 2,
      compactBytesBefore: 1000,
      compactBytesAfter: 400,
      cacheHits: 3,
      cacheMisses: 1,
      spillsWritten: 1,
      spillBytesWritten: 500,
    }, null, 2)}\n`, 'utf8');
    const env = { CODEMODE_TELEMETRY_DIR: telemetryDir };

    // Without a window the v1 aggregate is fully readable, and carries no ledger metadata.
    const aggregate = readLocalSavingsSummary({ dir: telemetryDir, env });
    assert.equal(aggregate.runs, 5);
    assert.equal(aggregate.toolCalls, 20);
    assert.equal(aggregate.compact.bytesSaved, 600);
    assert.equal(aggregate.cache.total, 4);
    assert.equal(aggregate.spill.totalBytesWritten, 500);
    assert.equal('sinceMs' in aggregate, false);

    // A window cannot attribute pre-change runs: explicit samples 0 + note, never NaN/throw.
    const sinceMs = Date.parse('2026-12-21T00:00:00.000Z');
    const windowed = readLocalSavingsSummary({ dir: telemetryDir, env, sinceMs });
    assert.equal(windowed.samples, 0);
    assert.equal(windowed.runs, 0);
    assert.equal(windowed.toolCalls, 0);
    assert.equal(windowed.collapsedCalls, 0);
    assert.equal(windowed.compact.runs, 0);
    assert.equal(windowed.compact.bytesSaved, 0);
    assert.equal(windowed.compact.savingsPct, null);
    assert.equal(windowed.cache.total, 0);
    assert.equal(windowed.cache.hitRatePct, null);
    assert.equal(windowed.spill.runsSpilled, 0);
    assert.equal(windowed.spill.totalBytesWritten, 0);
    assert.equal(windowed.sinceMs, sinceMs);
    assert.equal(windowed.since, '2026-12-21T00:00:00.000Z');
    assert.equal(typeof windowed.note, 'string');
    assert.match(windowed.note, /no runs recorded since 2026-12-21T00:00:00\.000Z/);
    assert.match(windowed.note, /5 earlier run\(s\) predate per-run timestamps/);
    assert.doesNotMatch(JSON.stringify(windowed), /NaN/);

    const report = buildStatsReport({ cwd: workspace, env, sinceMs });
    assert.equal(report.samples, 0);
    assert.equal(report.runs, 0);
    assert.equal(report.savings.bytesUpperBound, 0);
    assert.equal(report.note, windowed.note);
    const human = formatStatsHuman(report);
    assert.match(human, /Since      2026-12-21T00:00:00\.000Z/);
    assert.match(human, /Samples    0/);
    assert.match(human, /Note  .*predate per-run timestamps/);
    assert.doesNotMatch(human, /NaN/);

    // Recording on top of a v1 store upgrades it additively: aggregate keeps counting, ledger starts.
    recordLocalSavings(computeRunSavings({
      toolCalls: 4,
      compact: true,
      fullBytes: 800,
      shownBytes: 200,
      cacheStats: { hits: 1, misses: 0 },
      spillBytes: 0,
    }), { dir: telemetryDir, env, now: () => '2026-12-22T00:00:00.000Z' });
    const raw = JSON.parse(readFileSync(resolveTelemetryPath({ dir: telemetryDir, env }), 'utf8'));
    assert.equal(raw.schemaVersion, 3);
    assert.equal(raw.runs, 6);
    assert.equal(raw.toolCalls, 24);
    assert.equal(raw.compactBytesBefore, 1800);
    assert.equal(raw.compactBytesAfter, 600);
    assert.equal(raw.cacheHits, 4);
    assert.equal(raw.cacheMisses, 1);
    assert.equal(raw.runsLog.length, 1);
    assert.equal(raw.runsLog[0].at, Date.parse('2026-12-22T00:00:00.000Z'));
    assert.equal(raw.runsLog[0].toolCalls, 4);

    const afterUpgrade = readLocalSavingsSummary({ dir: telemetryDir, env, sinceMs: Date.parse('2026-12-22T00:00:00.000Z') });
    assert.equal(afterUpgrade.samples, 1);
    assert.equal(afterUpgrade.runs, 1);
    assert.equal(afterUpgrade.toolCalls, 4);
    assert.equal(afterUpgrade.compact.bytesSaved, 600);
    assert.match(afterUpgrade.note, /5 earlier run\(s\) predate per-run timestamps/);

    // A malformed runsLog field never crashes the reader and never invents samples.
    writeFileSync(storePath, `${JSON.stringify({
      schemaVersion: 2,
      updatedAt: '2026-12-22T00:00:00.000Z',
      runs: 4,
      toolCalls: 9,
      runsLog: [null, 'junk', { at: 'not-a-time', toolCalls: 1 }, { at: 5, toolCalls: 'x' }, {
        at: Date.parse('2026-12-22T00:00:00.000Z'), toolCalls: 2, collapsedCalls: 1,
        compactBytesBefore: 0, compactBytesAfter: 0, cacheHits: 0, cacheMisses: 0,
        spillsWritten: 0, spillBytes: 0,
      }],
    }, null, 2)}\n`, 'utf8');
    const tolerant = readLocalSavingsSummary({ dir: telemetryDir, env, sinceMs: 0 });
    assert.equal(tolerant.samples, 2);
    assert.equal(tolerant.toolCalls, 2);

    writeFileSync(storePath, `${JSON.stringify({
      schemaVersion: 2, updatedAt: '2026-12-22T00:00:00.000Z', runs: 1, runsLog: 'garbage',
    })}\n`, 'utf8');
    const nonArray = readLocalSavingsSummary({ dir: telemetryDir, env, sinceMs: 0 });
    assert.equal(nonArray.samples, 0);
    assert.equal(typeof nonArray.note, 'string');
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R11k T7: CLI stats --since <iso|epochMs> reports the window and rejects invalid values with exit 2', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r11k-since-cli-'));
  try {
    const workspace = join(root, 'workspace');
    const telemetryDir = join(root, 'telemetry');
    mkdirSync(workspace, { recursive: true });
    const env = cliEnv({ CODEMODE_TELEMETRY_DIR: telemetryDir });
    seedTwoRuns(env, workspace);
    const sinceMs = Date.parse(BETWEEN_AT);

    const human = runNode(['stats', '--since', BETWEEN_AT], { cwd: workspace, env });
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /^mcp-code-mode stats - local savings summary/);
    assert.match(human.stdout, /Since      2026-12-27T01:02:00\.000Z/);
    assert.match(human.stdout, /Samples    1/);
    assert.match(human.stdout, /Runs           1/);
    assert.match(human.stdout, /Tool calls     3/);
    assert.doesNotMatch(human.stdout, /NaN/);

    const json = runNode(['stats', '--json', '--since', String(sinceMs)], { cwd: workspace, env });
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.sinceMs, sinceMs);
    assert.equal(parsed.since, BETWEEN_AT);
    assert.equal(parsed.samples, 1);
    assert.equal(parsed.runs, 1);
    assert.equal(parsed.toolCalls, 3);
    assert.equal(parsed.note, null);

    // --since=<value> form and the gain alias produce byte-identical output.
    const equalsForm = runNode(['stats', '--since', BETWEEN_AT], { cwd: workspace, env });
    const inlineForm = runNode(['stats', `--since=${BETWEEN_AT}`], { cwd: workspace, env });
    assert.equal(inlineForm.status, 0, inlineForm.stderr);
    assert.equal(inlineForm.stdout, equalsForm.stdout);
    const gain = runNode(['gain', '--since', BETWEEN_AT], { cwd: workspace, env });
    assert.equal(gain.status, 0, gain.stderr);
    assert.equal(gain.stdout, equalsForm.stdout);

    // A fresh store with --since is a zero delta with a note, still exit 0.
    const freshEnv = cliEnv({ CODEMODE_TELEMETRY_DIR: join(root, 'telemetry-empty') });
    const fresh = runNode(['stats', '--since', BETWEEN_AT], { cwd: workspace, env: freshEnv });
    assert.equal(fresh.status, 0, fresh.stderr);
    assert.match(fresh.stdout, /Samples    0/);
    assert.match(fresh.stdout, /Note  .*no runs recorded since/);
    assert.doesNotMatch(fresh.stdout, /NaN/);

    // Invalid values are usage errors (exit 2) before reading anything.
    const badSince = [
      ['stats', '--since'],
      ['stats', '--since', ''],
      ['stats', '--since', 'garbage'],
      ['stats', '--since', 'yesterday'],
      ['stats', '--since', '2026-13-45T99:00:00Z'],
      ['stats', '--since', '-5'],
      ['stats', '--since=-5'],
      ['stats', '--since', '12.5'],
    ];
    for (const args of badSince) {
      const res = runNode(args, { cwd: workspace, env });
      assert.equal(res.status, 2, args.join(' '));
      assert.match(res.stderr, /--since/, args.join(' '));
    }

    // --since is stats-only: other modes/commands are rejected instead of silently ignoring it.
    for (const args of [
      ['--since', BETWEEN_AT, '-e', 'return 1;'],
      ['--since', BETWEEN_AT, '--doctor'],
      ['--since', BETWEEN_AT, '--version'],
      ['--since', BETWEEN_AT, '--setup', '--dry-run'],
    ]) {
      const res = runNode(args, { cwd: workspace, env });
      assert.equal(res.status, 2, args.join(' '));
      assert.match(res.stderr, /--since requires the stats\|gain command/, args.join(' '));
    }

    // Help documents the flag in both stats help and --help-all.
    const statsHelp = runNode(['--help', 'stats'], { cwd: workspace, env });
    assert.equal(statsHelp.status, 0, statsHelp.stderr);
    assert.match(statsHelp.stdout, /--since <epochMs\|ISO>/);
    assert.match(statsHelp.stdout, /predate per-run timestamps|no per-run timestamps|without per-run timestamps|not attributable/i);
    const helpAll = runNode(['--help-all'], { cwd: workspace, env });
    assert.equal(helpAll.status, 0, helpAll.stderr);
    assert.match(helpAll.stdout, /mcp-code-mode stats\|gain \[--json\] \[--since <epochMs\|ISO>\]/);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R11k T7: the per-run ledger is capped at 500 entries while the aggregate keeps counting', { timeout: 120000 }, () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r11k-since-cap-'));
  try {
    const telemetryDir = join(root, 'telemetry');
    const env = { CODEMODE_TELEMETRY_DIR: telemetryDir };
    const base = Date.parse('2026-12-27T00:00:00.000Z');
    const total = 505;
    for (let i = 0; i < total; i += 1) {
      recordLocalSavings(computeRunSavings({ toolCalls: 1 }), {
        dir: telemetryDir,
        env,
        now: () => new Date(base + i * 1000).toISOString(),
      });
    }
    const storePath = resolveTelemetryPath({ dir: telemetryDir, env });
    const raw = JSON.parse(readFileSync(storePath, 'utf8'));
    assert.equal(raw.schemaVersion, 3);
    assert.equal(raw.runs, total);
    assert.equal(raw.toolCalls, total);
    assert.equal(raw.runsLog.length, 500);
    // Oldest entries are dropped, newest are kept in order.
    assert.equal(raw.runsLog[0].at, base + 5 * 1000);
    assert.equal(raw.runsLog[499].at, base + 504 * 1000);
    assert.ok(raw.runsLog.every((entry, i) => entry.at === base + (i + 5) * 1000));

    const windowed = readLocalSavingsSummary({ dir: telemetryDir, env, sinceMs: 0 });
    assert.equal(windowed.samples, 500);
    assert.equal(windowed.runs, 500);
    // The aggregate (unwindowed) still reports every run.
    assert.equal(readLocalSavingsSummary({ dir: telemetryDir, env }).runs, total);

    // An oversized ledger in a hand-edited store is trimmed on read instead of growing without bound.
    const entries = Array.from({ length: 520 }, (_, i) => ({
      at: base + i * 1000,
      toolCalls: 1,
      collapsedCalls: 0,
      compactBytesBefore: 0,
      compactBytesAfter: 0,
      cacheHits: 0,
      cacheMisses: 0,
      spillsWritten: 0,
      spillBytes: 0,
    }));
    writeFileSync(storePath, `${JSON.stringify({
      schemaVersion: 2,
      updatedAt: new Date(base + 519 * 1000).toISOString(),
      runs: 520,
      toolCalls: 520,
      runsLog: entries,
    }, null, 2)}\n`, 'utf8');
    const trimmed = readLocalSavingsSummary({ dir: telemetryDir, env, sinceMs: 0 });
    assert.equal(trimmed.samples, 500);
    assert.equal(trimmed.runs, 500);
    recordLocalSavings(computeRunSavings({ toolCalls: 1 }), {
      dir: telemetryDir,
      env,
      now: () => new Date(base + 900 * 1000).toISOString(),
    });
    const afterWrite = JSON.parse(readFileSync(storePath, 'utf8'));
    assert.equal(afterWrite.runsLog.length, 500);
    assert.equal(afterWrite.runsLog[499].at, base + 900 * 1000);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R11k T7 review: evicted-by-cap runs and pre-ledger runs are reported apart in the note', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r11k-since-evict-'));
  try {
    const telemetryDir = join(root, 'telemetry');
    const env = { CODEMODE_TELEMETRY_DIR: telemetryDir };
    const base = Date.parse('2026-12-27T00:00:00.000Z');
    for (let i = 0; i < 505; i += 1) {
      recordLocalSavings(computeRunSavings({ toolCalls: 1 }), {
        dir: telemetryDir,
        env,
        now: () => new Date(base + i * 1000).toISOString(),
      });
    }
    const windowed = readLocalSavingsSummary({ dir: telemetryDir, env, sinceMs: base + 504 * 1000 });
    assert.equal(windowed.samples, 1);
    assert.match(windowed.note, /5 run\(s\) were evicted by the 500-run ledger cap/);
    assert.doesNotMatch(windowed.note, /predate per-run timestamps/);

    // A hand-written v2 store with runs beyond runsLogged reports the pre-ledger bucket instead.
    const storePath = resolveTelemetryPath({ dir: telemetryDir, env });
    writeFileSync(storePath, `${JSON.stringify({
      schemaVersion: 2,
      updatedAt: new Date(base).toISOString(),
      runs: 10,
      toolCalls: 10,
      runsLogged: 1,
      runsLog: [{ at: base, toolCalls: 1, collapsedCalls: 0, compactBytesBefore: 0, compactBytesAfter: 0, cacheHits: 0, cacheMisses: 0, spillsWritten: 0, spillBytes: 0 }],
    }, null, 2)}\n`, 'utf8');
    const mixed = readLocalSavingsSummary({ dir: telemetryDir, env, sinceMs: base + 60_000 });
    assert.equal(mixed.samples, 0);
    assert.match(mixed.note, /9 earlier run\(s\) predate per-run timestamps/);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R11k T7 review: a --since window stays visible when telemetry is disabled', () => {
  const since = Date.parse('2026-12-27T01:00:00.000Z');
  const report = buildStatsReport({ cwd: tmpdir(), env: { CODEMODE_NO_TELEMETRY: '1' }, sinceMs: since });
  assert.equal(report.enabled, false);
  assert.equal(report.sinceMs, since);
  assert.equal(report.since, '2026-12-27T01:00:00.000Z');
  assert.equal(report.samples, 0);
  assert.equal('sinceMs' in buildStatsReport({ cwd: tmpdir(), env: { CODEMODE_NO_TELEMETRY: '1' } }), false);
});


test('R11k T7 review: ISO timestamps with nanoseconds parse to milliseconds deterministically', () => {
  assert.equal(parseSinceEpochMs('2026-12-27T01:00:00.123456789Z'), Date.parse('2026-12-27T01:00:00.123Z'));
  assert.equal(parseSinceEpochMs('2026-12-27T01:00:00Z'), Date.parse('2026-12-27T01:00:00Z'));
  assert.throws(() => parseSinceEpochMs('99999999999999999999'), /out of range/);
});

test('R11k T7 review: parseSinceEpochMs rejects impossible dates and epochs outside the Date range', () => {
  for (const bad of [8640000000000001, -1, null, true, {}, []]) {
    assert.throws(() => parseSinceEpochMs(bad), /expected epoch milliseconds|out of range/, `must reject ${JSON.stringify(bad)}`);
  }
  for (const bad of ['8640000000000001', '2026-02-30T00:00:00Z', '2025-02-29', '2026-13-01T00:00:00Z', '2026-00-10', '2026-01-00']) {
    assert.throws(() => parseSinceEpochMs(bad), /expected epoch milliseconds|out of range/, `must reject ${bad}`);
  }
  assert.equal(parseSinceEpochMs(8640000000000000), 8640000000000000);
  assert.equal(parseSinceEpochMs('8640000000000000'), 8640000000000000);
  assert.ok(Number.isFinite(parseSinceEpochMs('2024-02-29T00:00:00Z')));
  assert.ok(Number.isFinite(parseSinceEpochMs('2026-02-28T00:00:00Z')));
});

test('R11k T7 review: ledger entries with non-numeric/non-string timestamps are dropped without discarding aggregates', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r11k-ledger-types-'));
  try {
    const file = join(root, 'store.json');
    writeFileSync(file, JSON.stringify({
      schemaVersion: 2,
      runs: 20,
      toolCalls: 7,
      runsLogged: 20,
      runsLog: [
        { at: null },
        { at: true },
        { at: [1] },
        { at: { valueOf: null, toString: null } },
        { at: 'not-a-date' },
        { at: 1798246800000, toolCalls: 2 },
        { at: '2026-12-27T01:00:00.000Z', toolCalls: 1 },
      ],
    }));
    const res = recordLocalSavings(computeRunSavings({ toolCalls: 1 }), {
      filePath: file,
      env: {},
      now: () => '2026-12-27T02:00:00.000Z',
    });
    assert.equal(res.recorded, true);
    assert.equal(res.store.runs, 21, 'aggregate counters must survive malformed ledger entries');
    assert.equal(res.store.runsLog.length, 3, 'only numeric/ISO entries plus the new run remain');
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
