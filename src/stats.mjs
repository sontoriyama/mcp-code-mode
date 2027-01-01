// Read-only savings summary for `mcp-code-mode stats` (alias `gain`).
// Reads the local telemetry store written by src/telemetry.mjs; never mutates anything
// and never touches the network.
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  FAILURE_EVENT_COUNTS,
  classifyCallSource,
  failureEventKey,
  parseSinceEpochMs,
  readLocalSavingsSummary,
  sanitizeFailureEntry,
} from './telemetry.mjs';
import { CODEMODE_CATALOG_LIMIT_0_TOKENS, estimateConfigCost } from './estimate-cost.mjs';
import { MIGRATE_HARNESSES } from './migrate.mjs';
import { resolveOutDirConfig } from './spill.mjs';

export const BYTES_PER_TOKEN = 4;
export const USD_PER_MILLION_TOKENS = 3;
export const MAX_AUDIT_FAILURES_BYTES = 16 * 1024 * 1024;
const SAVINGS_HONESTY_NOTE = 'Estimates bytes kept out of context (upper bound at 4 B/tok), not actual provider billing or harness truncation deductions.';
const LARGE_SERVER_TOOLS_THRESHOLD = 15;
const AUDIT_FAILURE_EVENT_COUNTS = Symbol.for('mcp-code-mode.auditFailureEventCounts');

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
    note: SAVINGS_HONESTY_NOTE,
    estimatedTokens: tokens,
    estimatedUsd: usd,
    usdPerMillionTokens: USD_PER_MILLION_TOKENS,
  };
}

/**
 * Estimates per-turn schema tokens saved (est. chars/4) by comparing direct harness
 * MCP configs against absorbed `upstreams.json`. Strictly read-only, never spawns upstreams.
 */
export function scanSchemaSavings({
  cwd = process.cwd(),
  env = process.env,
  homeDir = null,
  configPaths = null,
} = {}) {
  const baseHome = homeDir || env?.HOME || env?.USERPROFILE || homedir();
  const directCandidates = Array.isArray(configPaths?.direct)
    ? configPaths.direct
    : Object.values(MIGRATE_HARNESSES).map((h) => ({
      harness: h.id,
      path: join(baseHome, ...h.relPath),
    }));
  const upstreamCandidates = Array.isArray(configPaths?.upstreams)
    ? configPaths.upstreams
    : [
      join(cwd, 'upstreams.json'),
      join(baseHome, '.config', 'mcp-code-mode', 'upstreams.json'),
    ];

  const directServers = [];
  const seenDirect = new Set();
  for (const item of directCandidates) {
    const filePath = typeof item === 'string' ? item : item?.path;
    const harness = typeof item === 'object' && item?.harness ? item.harness : 'custom';
    if (!filePath || !existsSync(filePath)) continue;
    try {
      const est = estimateConfigCost(filePath);
      for (const s of est.servers ?? []) {
        const key = `${harness}:${s.alias}`;
        if (seenDirect.has(key)) continue;
        seenDirect.add(key);
        directServers.push({
          harness,
          alias: s.alias,
          estimatedTools: s.estimatedTools,
          estimatedTokensPerTurn: s.estimatedTokensPerTurn,
          source: s.source,
        });
      }
    } catch {
      // Unreadable or non-MCP harness config; ignore cleanly.
    }
  }

  const upstreamsServers = [];
  const seenUpstreams = new Set();
  for (const filePath of upstreamCandidates) {
    if (!filePath || !existsSync(filePath)) continue;
    try {
      const est = estimateConfigCost(filePath);
      for (const s of est.servers ?? []) {
        if (seenUpstreams.has(s.alias)) continue;
        seenUpstreams.add(s.alias);
        upstreamsServers.push({
          alias: s.alias,
          estimatedTools: s.estimatedTools,
          estimatedTokensPerTurn: s.estimatedTokensPerTurn,
          source: s.source,
        });
      }
    } catch {
      // Ignore unreadable or unsupported files.
    }
  }

  const directTokensPerTurn = directServers.reduce((acc, s) => acc + s.estimatedTokensPerTurn, 0);
  const absorbedTokensPerTurn = upstreamsServers.reduce((acc, s) => acc + s.estimatedTokensPerTurn, 0);
  const codeModeTokensPerTurn = CODEMODE_CATALOG_LIMIT_0_TOKENS;
  const estimatedSavedTokensPerTurn = upstreamsServers.length > 0
    ? Math.max(0, absorbedTokensPerTurn - codeModeTokensPerTurn)
    : 0;
  const potentialAdditionalSavingsPerTurn = directTokensPerTurn > 0
    ? Math.max(0, directTokensPerTurn - (upstreamsServers.length > 0 ? 0 : codeModeTokensPerTurn))
    : 0;

  return {
    method: 'est. (chars/4)',
    directServers,
    upstreamsServers,
    directTokensPerTurn,
    absorbedTokensPerTurn,
    codeModeTokensPerTurn,
    estimatedSavedTokensPerTurn,
    potentialAdditionalSavingsPerTurn,
  };
}

/**
 * Reads aggregated, sanitized failure counts from an NDJSON audit log file.
 * Rejects symlinks, non-regular files, and files exceeding MAX_AUDIT_FAILURES_BYTES.
 * Never returns raw args, messages, or argsHash.
 */
export function readAuditFailures(auditLogPath, { sinceMs = null } = {}) {
  const fullPath = resolve(auditLogPath);
  const st = lstatSync(fullPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`audit log must be a regular file (symlinks rejected): ${fullPath}`);
  }
  if (st.size > MAX_AUDIT_FAILURES_BYTES) {
    throw new Error(`audit log exceeds maximum size (${MAX_AUDIT_FAILURES_BYTES} bytes): ${fullPath}`);
  }
  const fd = openSync(fullPath, 'r');
  let raw = '';
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error(`audit log must be a regular file: ${fullPath}`);
    }
    if (fst.size > MAX_AUDIT_FAILURES_BYTES) {
      throw new Error(`audit log exceeds maximum size (${MAX_AUDIT_FAILURES_BYTES} bytes): ${fullPath}`);
    }
    // Bounded read so a concurrently growing log cannot exceed MAX_AUDIT_FAILURES_BYTES.
    const chunks = [];
    const buf = Buffer.allocUnsafe(64 * 1024);
    let totalBytes = 0;
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      totalBytes += n;
      if (totalBytes > MAX_AUDIT_FAILURES_BYTES) {
        throw new Error(`audit log exceeds maximum size (${MAX_AUDIT_FAILURES_BYTES} bytes): ${fullPath}`);
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    raw = Buffer.concat(chunks, totalBytes).toString('utf8');
  } finally {
    closeSync(fd);
  }

  const byCode = {};
  const bySource = {};
  const auditEvents = {};
  let total = 0;
  let malformedAuditLines = 0;
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      malformedAuditLines += 1;
      continue;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      malformedAuditLines += 1;
      continue;
    }
    if (sinceMs !== null) {
      const ts = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN;
      if (!Number.isFinite(ts) || ts < sinceMs) continue;
    }
    const isFailure = obj.decision === 'denied' || (typeof obj.status === 'string' && obj.status !== 'ok');
    if (!isFailure) continue;
    const { sourceKind, sourceId } = classifyCallSource(obj.toolName ?? '');
    const sanitized = sanitizeFailureEntry({
      code: obj.errorCode || obj.status || 'ERROR',
      sourceKind,
      sourceId,
    });
    if (!sanitized) continue;
    total += 1;
    byCode[sanitized.code] = (byCode[sanitized.code] ?? 0) + 1;
    if (sanitized.sourceKind && sanitized.sourceId) {
      const sk = `${sanitized.sourceKind}:${sanitized.sourceId}`;
      bySource[sk] = (bySource[sk] ?? 0) + 1;
    }
    const eventKey = failureEventKey(sanitized);
    auditEvents[eventKey] = (auditEvents[eventKey] ?? 0) + 1;
  }
  const summary = { total, byCode, bySource, malformedAuditLines };
  Object.defineProperty(summary, AUDIT_FAILURE_EVENT_COUNTS, { value: auditEvents, enumerable: false });
  return summary;
}

function eventsFromFailureSummary(summary) {
  const events = {};
  for (const [code, rawCount] of Object.entries(summary?.byCode ?? {})) {
    const count = Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
    if (count > 0) events[`${code}\0`] = count;
  }
  return events;
}

function mergeFailureSummaries(telemetry, telemetryEvents, audit, auditEvents) {
  if (!telemetry && !audit) return null;
  const byEvent = new Map();
  const ingest = (events, summary) => {
    const source = events && Object.keys(events).length > 0 ? events : eventsFromFailureSummary(summary);
    for (const [key, rawCount] of Object.entries(source)) {
      const count = Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
      if (count <= 0) continue;
      // Telemetry records one failure per run and the audit log one receipt per call:
      // an overlapping (code, source) event seen by both is counted once (max), while
      // audit failures that telemetry never recorded are still included.
      const prev = byEvent.get(key) ?? 0;
      if (count > prev) byEvent.set(key, count);
    }
  };
  ingest(telemetryEvents, telemetry);
  ingest(auditEvents, audit);
  const byCode = {};
  const bySource = {};
  let total = 0;
  for (const [key, count] of byEvent) {
    const sep = key.indexOf('\0');
    const code = sep === -1 ? key : key.slice(0, sep);
    const sourceKey = sep === -1 ? '' : key.slice(sep + 1);
    total += count;
    byCode[code] = (byCode[code] ?? 0) + count;
    if (sourceKey) bySource[sourceKey] = (bySource[sourceKey] ?? 0) + count;
  }
  const malformedAuditLines = audit?.malformedAuditLines ?? 0;
  return {
    total,
    byCode,
    bySource,
    ...(malformedAuditLines > 0 ? { malformedAuditLines } : {}),
  };
}

/**
 * Generates deterministic, actionable recommendations based on local config scan and failures.
 */
export function buildRecommendations({ schemaSavings = null, failures = null } = {}) {
  const recs = [];
  if (schemaSavings && Array.isArray(schemaSavings.directServers) && schemaSavings.directServers.length > 0) {
    const largeServers = schemaSavings.directServers
      .filter((s) => s.estimatedTokensPerTurn > CODEMODE_CATALOG_LIMIT_0_TOKENS || s.estimatedTools >= LARGE_SERVER_TOOLS_THRESHOLD)
      .sort((a, b) => b.estimatedTokensPerTurn - a.estimatedTokensPerTurn);
    if (largeServers.length > 0) {
      const top = largeServers[0];
      recs.push({
        kind: 'migrate-direct-server',
        server: top.alias,
        message: `Server "${top.alias}" (~${top.estimatedTools} tools, ~${formatCount(top.estimatedTokensPerTurn)} est. tok/turn) is configured directly in ${top.harness}; run \`mcp-code-mode migrate --absorb-mcps --dry-run\` to absorb it into upstreams.json.`,
      });
    } else if (schemaSavings.directTokensPerTurn > CODEMODE_CATALOG_LIMIT_0_TOKENS) {
      recs.push({
        kind: 'migrate-direct-configs',
        message: `Direct MCP servers total ~${formatCount(schemaSavings.directTokensPerTurn)} est. tok/turn (> ~${formatCount(CODEMODE_CATALOG_LIMIT_0_TOKENS)}); run \`mcp-code-mode migrate --absorb-mcps --dry-run\` to move them behind --catalog-limit 0.`,
      });
    }
  }
  const byCode = failures?.byCode ?? {};
  if (byCode.DESTRUCTIVE_TOOL_BLOCKED > 0) {
    recs.push({
      kind: 'failure-hint',
      code: 'DESTRUCTIVE_TOOL_BLOCKED',
      message: `${byCode.DESTRUCTIVE_TOOL_BLOCKED} call(s) blocked by destructiveHint guard; invoke mutating tools natively or opt in explicitly with --allow-destructive.`,
    });
  }
  if (byCode.TOOL_DENIED > 0) {
    recs.push({
      kind: 'failure-hint',
      code: 'TOOL_DENIED',
      message: `${byCode.TOOL_DENIED} call(s) denied by --deny-tools/--allow-tools policy; review policy rules if those calls are expected.`,
    });
  }
  const quotaCount = Object.entries(byCode)
    .filter(([code]) => code.startsWith('QUOTA_'))
    .reduce((acc, [, n]) => acc + n, 0);
  if (quotaCount > 0) {
    recs.push({
      kind: 'failure-hint',
      code: 'QUOTA',
      message: `${quotaCount} call(s) hit quota limits; reduce fan-out concurrency or raise --max-tool-calls / --max-upstream-bytes / --max-inflight.`,
    });
  }
  const timeoutCount = (byCode.TIMEOUT ?? 0) + (byCode.SUBCALL_TIMEOUT ?? 0);
  if (timeoutCount > 0) {
    recs.push({
      kind: 'failure-hint',
      code: 'TIMEOUT',
      message: `${timeoutCount} call(s) timed out; paginate large queries or adjust --timeout-ms / --subcall-timeout-ms.`,
    });
  }
  return recs;
}

export function buildStatsReport({
  cwd = process.cwd(),
  env = process.env,
  disabled = false,
  outDir = null,
  sinceMs = null,
  scanConfigs = false,
  homeDir = null,
  configPaths = null,
  failures = false,
  auditLogPath = null,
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

  const schemaSavings = scanConfigs
    ? scanSchemaSavings({ cwd, env, homeDir, configPaths })
    : null;
  const includeSchema = Boolean(
    schemaSavings && (schemaSavings.directServers.length > 0 || schemaSavings.upstreamsServers.length > 0),
  );

  let auditFailureSummary = null;
  if (failures && auditLogPath) {
    auditFailureSummary = readAuditFailures(auditLogPath, { sinceMs: sinceEpochMs });
  }
  const mergedFailures = failures
    ? (mergeFailureSummaries(
      summary.failures ?? null,
      summary[FAILURE_EVENT_COUNTS] ?? null,
      auditFailureSummary,
      auditFailureSummary?.[AUDIT_FAILURE_EVENT_COUNTS] ?? null,
    ) ?? { total: 0, byCode: {}, bySource: {} })
    : summary.failures ?? null;
  const includeFailures = Boolean(failures || (mergedFailures && mergedFailures.total > 0));

  const recommendations = buildRecommendations({
    schemaSavings: includeSchema ? schemaSavings : null,
    failures: includeFailures ? mergedFailures : null,
  });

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
    startedAt: summary.startedAt ?? null,
    updatedAt: summary.updatedAt,
    runs: summary.runs ?? 0,
    toolCalls: summary.toolCalls ?? 0,
    collapsedCalls: summary.collapsedCalls ?? 0,
    collapsedPct: roundPct(summary.collapsedCalls ?? 0, summary.toolCalls ?? 0),
    compact,
    cache,
    spill,
    ...(summary.filtered && summary.filtered.avoidedChars > 0 ? {
      filtered: {
        runs: summary.filtered.runs,
        avoidedChars: summary.filtered.avoidedChars,
        estimatedTokens: Math.round(summary.filtered.avoidedChars / BYTES_PER_TOKEN),
      },
    } : {}),
    savings: estimateSavings({
      compactBytesSaved: compact.bytesSaved,
      spillBytes: spill.totalBytesWritten,
    }),
    ...(summary.sources && summary.sources.length > 0 ? { sources: summary.sources } : {}),
    ...(includeSchema ? { schemaSavings } : {}),
    ...(includeFailures ? { failures: mergedFailures } : {}),
    ...(recommendations.length > 0 ? { recommendations } : {}),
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
  lines.push(`Started    ${report.startedAt ?? 'unknown'}`);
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
  if (report.filtered && report.filtered.avoidedChars > 0) {
    lines.push(`Filtered       ${formatCount(report.filtered.avoidedChars)} chars avoided in-program (~${formatCount(report.filtered.estimatedTokens)} tokens est.) | runs ${formatCount(report.filtered.runs)}`);
  }
  lines.push('');
  const usd = savings.estimatedTokens > 0
    ? ` (~${formatCount(savings.estimatedTokens)} tokens, ~$${savings.estimatedUsd.toFixed(2)} est. at $${savings.usdPerMillionTokens.toFixed(2)}/1M input tokens; compact + spill)`
    : '';
  lines.push(`Tracked savings (upper bound)  ${formatBytes(savings.bytesUpperBound)}${usd}`);
  lines.push(`  Note: ${savings.note ?? SAVINGS_HONESTY_NOTE}`);

  if (Array.isArray(report.sources) && report.sources.length > 0) {
    lines.push('');
    lines.push('Sources');
    for (const s of report.sources) {
      lines.push(`  ${s.sourceKind}:${s.sourceId}  ${formatCount(s.calls)} calls`);
    }
  }
  if (report.schemaSavings) {
    const ss = report.schemaSavings;
    lines.push('');
    lines.push(`Schema tokens (${ss.method})`);
    lines.push(`  Direct configs   ${formatCount(ss.directServers.length)} server(s), ~${formatCount(ss.directTokensPerTurn)} tok/turn`);
    lines.push(`  upstreams.json   ${formatCount(ss.upstreamsServers.length)} server(s), ~${formatCount(ss.absorbedTokensPerTurn)} tok/turn (~${formatCount(ss.estimatedSavedTokensPerTurn)} saved/turn vs ~${formatCount(ss.codeModeTokensPerTurn)})`);
  }
  if (report.failures) {
    lines.push('');
    lines.push(`Failures       ${formatCount(report.failures.total ?? 0)}`);
    for (const [code, count] of Object.entries(report.failures.byCode ?? {})) {
      lines.push(`  ${code}  ${formatCount(count)}`);
    }
    if (report.failures.malformedAuditLines > 0) {
      lines.push(`  (skipped ${formatCount(report.failures.malformedAuditLines)} malformed audit line(s))`);
    }
  }
  if (Array.isArray(report.recommendations) && report.recommendations.length > 0) {
    lines.push('');
    lines.push('Recommendations');
    for (const r of report.recommendations) {
      lines.push(`  - ${r.message}`);
    }
  }
  if (hasWindow && report.note) {
    lines.push('');
    lines.push(`Note  ${report.note}`);
  }
  return lines.join('\n');
}

export function formatStatsJson(report) {
  return JSON.stringify(report, null, 2);
}
