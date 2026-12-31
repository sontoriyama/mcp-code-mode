import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeRunSavings, recordLocalSavings } from '../src/telemetry.mjs';
import { writeSpillArtifact } from '../src/spill.mjs';
import {
  buildStatsReport,
  formatCount,
  formatStatsHuman,
  formatStatsJson,
} from '../src/stats.mjs';

function seedTwoRuns(env, cwd, nows = ['2026-12-27T01:00:00.000Z', '2026-12-27T01:05:00.000Z']) {
  recordLocalSavings(computeRunSavings({
    toolCalls: 5,
    compact: true,
    fullBytes: 10000,
    shownBytes: 2000,
    cacheStats: { hits: 3, misses: 1 },
    spillBytes: 4096,
  }), { cwd, env, now: () => nows[0] });
  recordLocalSavings(computeRunSavings({
    toolCalls: 3,
    compact: false,
    fullBytes: 5000,
    shownBytes: 5000,
    cacheStats: { hits: 0, misses: 2 },
    spillBytes: 0,
  }), { cwd, env, now: () => nows[1] });
}

test('R11e S1: stats report pins exact human format, derived savings, and --json shape', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r11e-stats-'));
  try {
    const workspace = join(root, 'workspace');
    const telemetryDir = join(root, 'telemetry');
    const spillDir = join(root, 'spills');
    mkdirSync(workspace, { recursive: true });
    const env = { CODEMODE_TELEMETRY_DIR: telemetryDir };
    seedTwoRuns(env, workspace);

    const report = buildStatsReport({ cwd: workspace, env, outDir: spillDir });
    assert.equal(report.enabled, true);
    assert.equal(report.scope, 'local');
    assert.equal(report.workspace, workspace);
    assert.equal(report.runs, 2);
    assert.equal(report.toolCalls, 8);
    assert.equal(report.collapsedCalls, 6);
    assert.equal(report.collapsedPct, 75);
    assert.equal(report.compact.bytesSaved, 8000);
    assert.equal(report.compact.savingsPct, 80);
    assert.equal(report.compact.runs, 1);
    assert.equal(report.cache.hits, 3);
    assert.equal(report.cache.total, 6);
    assert.equal(report.cache.hitRatePct, 50);
    assert.equal(report.spill.runsSpilled, 1);
    assert.equal(report.spill.totalBytesWritten, 4096);
    assert.equal(report.spill.currentFiles, 0);
    assert.deepEqual(report.savings, {
      compactBytesSaved: 8000,
      spillBytes: 4096,
      bytesUpperBound: 12096,
      basis: 'compact.bytesSaved + spill.totalBytesWritten: upper bound (a run that both compacted and spilled counts in both)',
      note: 'Estimates bytes kept out of context (upper bound at 4 B/tok), not actual provider billing or harness truncation deductions.',
      estimatedTokens: 3024,
      estimatedUsd: 0.01,
      usdPerMillionTokens: 3,
    });
    assert.equal(report.startedAt, '2026-12-27T01:00:00.000Z');
    assert.equal(report.global, undefined);

    const expectedHuman = [
      'mcp-code-mode stats - local savings summary',
      '',
      `Workspace  ${workspace}`,
      'Scope      local',
      'Started    2026-12-27T01:00:00.000Z',
      'Updated    2026-12-27T01:05:00.000Z',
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

    const json = formatStatsJson(report);
    assert.deepEqual(JSON.parse(json), report);
    assert.equal(JSON.stringify(JSON.parse(json), null, 2), json);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R11e S1: stats reports live spill files from the spill dir and never invents a cross-workspace total', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r11e-spills-'));
  try {
    const workspace = join(root, 'workspace');
    const telemetryDir = join(root, 'telemetry');
    const spillDir = join(root, 'spills');
    mkdirSync(workspace, { recursive: true });
    const env = { CODEMODE_TELEMETRY_DIR: telemetryDir };
    seedTwoRuns(env, workspace);
    writeSpillArtifact(spillDir, { label: 'demo', text: 'x'.repeat(2048) });

    const report = buildStatsReport({ cwd: workspace, env, outDir: spillDir });
    assert.equal(report.scope, 'local');
    assert.equal(report.global, undefined);
    assert.equal(report.spill.currentFiles, 1);
    assert.ok(report.spill.currentBytes >= 2048);
    assert.match(formatStatsHuman(report), /Spill          4\.0 KB moved to disk \| runs 1 \| 1 files, [\d.]+ KB live/);

    // The report only describes this workspace's store; no global key is emitted.
    const parsed = JSON.parse(formatStatsJson(report));
    assert.equal(Object.hasOwn(parsed, 'global'), false);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R11e S1: stats reports enabled:false when telemetry is disabled', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r11e-disabled-'));
  try {
    const workspace = join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    // A minimal partial report must still render instead of throwing.
    assert.match(formatStatsHuman({ enabled: true }), /Runs           0/);
    assert.equal(formatCount(Infinity), '0');
    assert.equal(formatCount(1234567), '1,234,567');
    const env = { CODEMODE_NO_TELEMETRY: '1' };
    const report = buildStatsReport({ cwd: workspace, env });
    assert.deepEqual(report, { enabled: false, scope: 'local', workspace });
    const human = formatStatsHuman(report);
    assert.match(human, /^mcp-code-mode stats - local savings summary\n\nSavings telemetry is disabled \(scope: local\)\./);
    assert.deepEqual(JSON.parse(formatStatsJson(report)), report);

    const legacyHuman = formatStatsHuman({ enabled: true, startedAt: null, updatedAt: null });
    assert.match(legacyHuman, /Started    unknown/);
    assert.match(legacyHuman, /Estimates bytes kept out of context/);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
