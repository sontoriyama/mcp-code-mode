// Read-only savings summary for `mcp-code-mode stats` (alias `gain`).
// Reads the local telemetry store written by src/telemetry.mjs; never mutates anything
// and never touches the network.
import { parseSinceEpochMs, readLocalSavingsSummary } from './telemetry.mjs';
import { resolveOutDirConfig } from './spill.mjs';

export const BYTES_PER_TOKEN = 4;
export const USD_PER_MILLION_TOKENS = 3;

function roundPct(numerator, denominator) {
  if (!Number.isFinite(denominator) || denominator <= 0) return null;
  return Math.round((numerator / denominator) * 1000) / 10;
}

export function formatCount(n) {
  const value = Number(n);
  const safe = Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  return String(safe).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function formatBytes(n) {
  const value = Math.max(0, Number(n) || 0);
  if (value < 1024) return `${Math.round(value)} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatPct(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'n/a';
  return `${Number(value).toFixed(1)}%`;
}

export function estimateSavings({ compactBytesSaved = 0, spillBytes = 0 } = {}) {
  const compact = Math.max(0, Math.round(Number(compactBytesSaved) || 0));
  const spill = Math.max(0, Math.round(Number(spillBytes) || 0));
  const bytes = compact + spill;
  const tokens = Math.round(bytes / BYTES_PER_TOKEN);
  const usd = Math.round(((bytes / BYTES_PER_TOKEN) / 1_000_000) * USD_PER_MILLION_TOKENS * 100) / 100;
  return {
    compactBytesSaved: compact,
    spillBytes: spill,
    // The aggregate store cannot tell which runs both compacted and spilled, so the combined
    // figure is published as an explicit upper bound instead of claiming a net saving.
    bytesUpperBound: bytes,
    basis: 'compact.bytesSaved + spill.totalBytesWritten: upper bound (a run that both compacted and spilled counts in both)',
    estimatedTokens: tokens,
    estimatedUsd: usd,
    usdPerMillionTokens: USD_PER_MILLION_TOKENS,
  };
}

export function buildStatsReport({
  cwd = process.cwd(),
  env = process.env,
  disabled = false,
  outDir = null,
  sinceMs = null,
} = {}) {
  const sinceEpochMs = sinceMs === null || sinceMs === undefined ? null : parseSinceEpochMs(sinceMs);
  const summary = readLocalSavingsSummary({
    cwd,
    env,
    disabled,
    outDir: outDir ?? resolveOutDirConfig(env, cwd),
    ...(sinceEpochMs === null ? {} : { sinceMs: sinceEpochMs }),
  });
  if (!summary.enabled) {
    return {
      enabled: false,
      scope: 'local',
      workspace: cwd,
      // A requested window stays visible even when telemetry is off, so the caller can tell
      // "no data because disabled" apart from "the flag was dropped".
      ...(sinceEpochMs === null ? {} : {
        sinceMs: sinceEpochMs,
        since: new Date(sinceEpochMs).toISOString(),
        samples: 0,
        note: 'telemetry is disabled (--no-telemetry / CODEMODE_NO_TELEMETRY=1); no runs are recorded',
      }),
    };
  }
  const compact = {
    runs: summary.compact?.runs ?? 0,
    bytesBefore: summary.compact?.bytesBefore ?? 0,
    bytesAfter: summary.compact?.bytesAfter ?? 0,
    bytesSaved: summary.compact?.bytesSaved ?? 0,
    savingsPct: summary.compact?.savingsPct ?? null,
  };
  const cache = {
    hits: summary.cache?.hits ?? 0,
    misses: summary.cache?.misses ?? 0,
    total: summary.cache?.total ?? 0,
    hitRatePct: summary.cache?.hitRatePct ?? null,
  };
  const spill = {
    runsSpilled: summary.spill?.runsSpilled ?? 0,
    totalBytesWritten: summary.spill?.totalBytesWritten ?? 0,
    currentFiles: summary.spill?.currentFiles ?? 0,
    currentBytes: summary.spill?.currentBytes ?? 0,
    ...(summary.spill?.truncated ? { truncated: true } : {}),
  };
  return {
    enabled: true,
    scope: summary.scope,
    workspace: cwd,
    ...(summary.file ? { file: summary.file } : {}),
    // Window metadata only exists when a --since cutoff was requested, so the default
    // (unwindowed) report keeps its exact pre-change key set and human/JSON bytes.
    ...(sinceEpochMs === null ? {} : {
      sinceMs: summary.sinceMs,
      since: summary.since,
      samples: summary.samples,
      note: summary.note,
    }),
    updatedAt: summary.updatedAt,
    runs: summary.runs ?? 0,
    toolCalls: summary.toolCalls ?? 0,
    collapsedCalls: summary.collapsedCalls ?? 0,
    collapsedPct: roundPct(summary.collapsedCalls ?? 0, summary.toolCalls ?? 0),
    compact,
    cache,
    spill,
    savings: estimateSavings({
      compactBytesSaved: compact.bytesSaved,
      spillBytes: spill.totalBytesWritten,
    }),
  };
}

export function formatStatsHuman(report) {
  const lines = ['mcp-code-mode stats - local savings summary'];
  if (!report || !report.enabled) {
    lines.push('');
    lines.push('Savings telemetry is disabled (scope: local).');
    lines.push('Nothing is recorded or displayed while CODEMODE_NO_TELEMETRY is set, CODEMODE_TELEMETRY is off, or --no-telemetry is passed.');
    lines.push('Unset CODEMODE_NO_TELEMETRY (or pass no --no-telemetry) and keep CODEMODE_TELEMETRY unset/1 to track local savings.');
    return lines.join('\n');
  }
  const compact = report.compact ?? {};
  const spill = report.spill ?? {};
  const cache = report.cache ?? {};
  const savings = report.savings ?? estimateSavings({});
  lines.push('');
  const hasWindow = report.sinceMs !== undefined && report.sinceMs !== null;
  lines.push(`Workspace  ${report.workspace ?? ''}`);
  lines.push(`Scope      ${report.scope ?? 'local'}`);
  if (hasWindow) {
    const sinceIso = report.since ?? new Date(report.sinceMs).toISOString();
    lines.push(`Since      ${sinceIso}`);
    lines.push(`Samples    ${formatCount(report.samples ?? 0)} runs recorded since then`);
  }
  lines.push(`Updated    ${report.updatedAt ?? 'never'}`);
  lines.push('');
  lines.push(`Runs           ${formatCount(report.runs)}`);
  lines.push(`Tool calls     ${formatCount(report.toolCalls)}`);
  lines.push(`Collapsed      ${formatCount(report.collapsedCalls)} of ${formatCount(report.toolCalls)} (${formatPct(report.collapsedPct)}) calls batched into fewer turns`);
  lines.push('');
  lines.push(`Compact        ${formatBytes(compact.bytesBefore)} -> ${formatBytes(compact.bytesAfter)} | saved ${formatBytes(compact.bytesSaved)} (${formatPct(compact.savingsPct)}) | runs ${formatCount(compact.runs)}`);
  const liveLowerBound = spill.truncated ? ' (lower bound: spill scan capped at 500 files)' : '';
  lines.push(`Spill          ${formatBytes(spill.totalBytesWritten)} moved to disk | runs ${formatCount(spill.runsSpilled)} | ${formatCount(spill.currentFiles)} files, ${formatBytes(spill.currentBytes)} live${liveLowerBound}`);
  lines.push(`Cache          ${cache.total > 0 ? `${formatCount(cache.hits)}/${formatCount(cache.total)} hits (${formatPct(cache.hitRatePct)})` : 'no cache lookups yet'}`);
  lines.push('');
  const usd = savings.estimatedTokens > 0
    ? ` (~${formatCount(savings.estimatedTokens)} tokens, ~$${savings.estimatedUsd.toFixed(2)} est. at $${savings.usdPerMillionTokens.toFixed(2)}/1M input tokens; compact + spill)`
    : '';
  lines.push(`Tracked savings (upper bound)  ${formatBytes(savings.bytesUpperBound)}${usd}`);
  if (hasWindow && report.note) {
    lines.push('');
    lines.push(`Note  ${report.note}`);
  }
  return lines.join('\n');
}

export function formatStatsJson(report) {
  return JSON.stringify(report, null, 2);
}
