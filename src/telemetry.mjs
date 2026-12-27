import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { listSpills } from './spill.mjs';

export const TELEMETRY_SCHEMA_VERSION = 2;
export const TELEMETRY_FILENAME = 'savings-summary.json';
// Additive per-run ledger bound: the aggregate counters stay authoritative and unbounded,
// while windowed views (`stats --since`) only see the most recent runs kept here.
export const TELEMETRY_RUNS_LOG_MAX = 500;

const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;

function parseBoolEnv(raw) {
  if (raw === undefined || raw === null) return null;
  const v = String(raw).trim().toLowerCase();
  if (v === '') return null;
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true;
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false;
  return null;
}

export function isTelemetryDisabled(env = process.env, flagDisabled = false) {
  if (flagDisabled) return true;
  if (parseBoolEnv(env?.CODEMODE_NO_TELEMETRY) === true) return true;
  if (parseBoolEnv(env?.CODEMODE_TELEMETRY) === false) return true;
  return false;
}

export function isSavingsSummaryRequested(env = process.env, flagEnabled = false) {
  if (flagEnabled) return true;
  return parseBoolEnv(env?.CODEMODE_SAVINGS_SUMMARY) === true;
}

function canonicalCwd(cwd) {
  let resolved;
  try {
    resolved = realpathSync(cwd);
  } catch {
    resolved = resolve(cwd);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// Stored completely outside the spill directory so spill invariants (zero files on non-spilled
// runs, exact spill counts, never creating unused spill dirs) remain strictly untouched.
export function resolveTelemetryPath({
  env = process.env,
  cwd = process.cwd(),
  filePath = null,
  dir = null,
} = {}) {
  if (typeof filePath === 'string' && filePath.trim() !== '') {
    return resolve(cwd, filePath.trim());
  }
  const envFile = env?.CODEMODE_TELEMETRY_FILE?.trim();
  if (envFile) return resolve(cwd, envFile);

  if (typeof dir === 'string' && dir.trim() !== '') {
    return join(resolve(cwd, dir.trim()), TELEMETRY_FILENAME);
  }
  const envDir = env?.CODEMODE_TELEMETRY_DIR?.trim();
  if (envDir) return join(resolve(cwd, envDir), TELEMETRY_FILENAME);

  const cwdHash = createHash('sha256')
    .update(canonicalCwd(cwd))
    .digest('hex')
    .slice(0, 12);

  if (process.platform === 'win32') {
    const localAppData = env?.LOCALAPPDATA?.trim();
    if (localAppData && WIN_DRIVE_ABS_RE.test(localAppData)) {
      let baseLocal = null;
      try {
        baseLocal = realpathSync(localAppData);
      } catch {
        baseLocal = null;
      }
      if (baseLocal) {
        return join(baseLocal, 'mcp-code-mode', 'telemetry', `${cwdHash}.json`);
      }
    }
  }

  let baseTmp;
  try {
    baseTmp = realpathSync(tmpdir());
  } catch {
    baseTmp = resolve(tmpdir());
  }
  const rootName = typeof process.getuid === 'function'
    ? `mcp-code-mode-${process.getuid()}-telemetry`
    : 'mcp-code-mode-telemetry';
  return join(baseTmp, rootName, `${cwdHash}.json`);
}

function nonNegInt(n) {
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

const EPOCH_MS_RE = /^\d+$/;
const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const MAX_DATE_MS = 8640000000000000;

function isRepresentableDateMs(ms) {
  return Number.isSafeInteger(ms) && ms >= 0 && ms <= MAX_DATE_MS;
}

function isValidCalendarDate(year, month, day) {
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return day <= days;
}

// Parses a `--since` value: epoch milliseconds (number or digit string) or an ISO-8601 timestamp.
// Anything else is a usage error instead of silently defaulting to "now" or to the whole store.
export function parseSinceEpochMs(raw) {
  const fail = () => new Error(
    `expected epoch milliseconds or an ISO-8601 timestamp (e.g. 1798246800000 or 2026-12-27T01:00:00Z), got: ${raw}`,
  );
  if (typeof raw === 'number') {
    if (!isRepresentableDateMs(raw)) throw fail();
    return raw;
  }
  if (typeof raw !== 'string') throw fail();
  const s = raw.trim();
  if (s === '') throw fail();
  if (EPOCH_MS_RE.test(s)) {
    const n = Number(s);
    if (!isRepresentableDateMs(n)) {
      throw new Error(`epoch milliseconds out of range (valid: 0..${MAX_DATE_MS}): ${raw}`);
    }
    return n;
  }
  if (!ISO_8601_RE.test(s)) throw fail();
  // Reject impossible calendar dates (Date.parse would silently normalize 2026-02-30 to March).
  const datePart = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (!isValidCalendarDate(Number(datePart[1]), Number(datePart[2]), Number(datePart[3]))) throw fail();
  // Date.parse only guarantees millisecond precision: keep up to 3 fractional digits so an ISO
  // timestamp with nanoseconds (accepted by the regex) still parses deterministically.
  const ms = Date.parse(s.replace(/(\.\d{3})\d+/, '$1'));
  if (!isRepresentableDateMs(ms)) throw fail();
  return ms;
}

function emptyStore() {
  return {
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    updatedAt: null,
    runs: 0,
    toolCalls: 0,
    collapsedCalls: 0,
    compactRuns: 0,
    compactBytesBefore: 0,
    compactBytesAfter: 0,
    cacheHits: 0,
    cacheMisses: 0,
    spillsWritten: 0,
    spillBytesWritten: 0,
    runsLogged: 0,
    runsLog: [],
  };
}

function sanitizeRunEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  // Accept only numbers or timestamp strings; null, booleans, arrays and objects are dropped
  // before any coercion (Number({ valueOf: null }) throws and would discard the whole store).
  let parsedAt;
  if (typeof raw.at === 'number') parsedAt = raw.at;
  else if (typeof raw.at === 'string') parsedAt = Date.parse(raw.at);
  else return null;
  // An entry without a usable timestamp can never be attributed to a window, so drop it.
  if (!Number.isFinite(parsedAt) || parsedAt < 0) return null;
  const at = Math.floor(parsedAt);
  if (!isRepresentableDateMs(at)) return null;
  return {
    at,
    // Explicit flag when present; older entries fall back to "moved some bytes" inference.
    compact: typeof raw.compact === 'boolean'
      ? raw.compact
      : (nonNegInt(raw.compactBytesBefore) > 0 || nonNegInt(raw.compactBytesAfter) > 0),
    toolCalls: nonNegInt(raw.toolCalls),
    collapsedCalls: nonNegInt(raw.collapsedCalls),
    compactBytesBefore: nonNegInt(raw.compactBytesBefore),
    compactBytesAfter: nonNegInt(raw.compactBytesAfter),
    cacheHits: nonNegInt(raw.cacheHits),
    cacheMisses: nonNegInt(raw.cacheMisses),
    spillsWritten: nonNegInt(raw.spillsWritten),
    spillBytes: nonNegInt(raw.spillBytes),
  };
}

function sanitizeRunsLog(raw) {
  if (!Array.isArray(raw)) return [];
  const entries = [];
  for (const item of raw) {
    const entry = sanitizeRunEntry(item);
    if (entry) entries.push(entry);
  }
  return entries.length > TELEMETRY_RUNS_LOG_MAX ? entries.slice(-TELEMETRY_RUNS_LOG_MAX) : entries;
}

function sanitizeStore(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyStore();
  // v1 stores have no runsLog: they load cleanly with an empty ledger (pre-change runs
  // keep counting in the aggregate but cannot be attributed to any time window).
  const runsLog = sanitizeRunsLog(raw.runsLog);
  return {
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    runs: nonNegInt(raw.runs),
    toolCalls: nonNegInt(raw.toolCalls),
    collapsedCalls: nonNegInt(raw.collapsedCalls),
    compactRuns: nonNegInt(raw.compactRuns),
    compactBytesBefore: nonNegInt(raw.compactBytesBefore),
    compactBytesAfter: nonNegInt(raw.compactBytesAfter),
    cacheHits: nonNegInt(raw.cacheHits),
    cacheMisses: nonNegInt(raw.cacheMisses),
    spillsWritten: nonNegInt(raw.spillsWritten),
    spillBytesWritten: nonNegInt(raw.spillBytesWritten),
    // Cumulative count of runs ever appended to the ledger (survives the 500-entry cap), so a
    // window note can tell pre-v2 runs apart from runs evicted by the cap.
    runsLogged: Math.max(nonNegInt(raw.runsLogged), runsLog.length),
    runsLog,
  };
}

function readStoreFile(filePath) {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const text = readFileSync(filePath, 'utf8');
    return sanitizeStore(JSON.parse(text));
  } catch {
    return null;
  }
}

function writeStoreFileAtomic(filePath, store) {
  const dir = dirname(filePath);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return false;
  }
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
  } catch (e) {
    if (e?.code !== 'ENOENT') return false;
  }
  const tmpPath = join(dir, `.savings-${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(store, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      try { chmodSync(tmpPath, 0o600); } catch { /* ignore */ }
    }
    let renamed = false;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        renameSync(tmpPath, filePath);
        renamed = true;
        break;
      } catch (err) {
        if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EACCES') && attempt < 4) {
          const waitUntil = Date.now() + 5 + attempt * 5;
          while (Date.now() < waitUntil) { /* spin */ }
          continue;
        }
        throw err;
      }
    }
    return renamed;
  } catch {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    return false;
  }
}

function roundPct(numerator, denominator) {
  if (!Number.isFinite(denominator) || denominator <= 0) return null;
  return Math.round((numerator / denominator) * 1000) / 10;
}

export function computeRunSavings({
  toolCalls = 0,
  compact = false,
  fullBytes = 0,
  shownBytes = 0,
  cacheStats = null,
  spillBytes = 0,
} = {}) {
  const calls = nonNegInt(toolCalls);
  const collapsedCalls = Math.max(0, calls - 1);
  const full = nonNegInt(fullBytes);
  const shown = nonNegInt(shownBytes);
  const isCompact = Boolean(compact);
  const compactBefore = isCompact ? full : 0;
  const compactAfter = isCompact ? shown : 0;
  const compactSaved = isCompact ? Math.max(0, compactBefore - compactAfter) : 0;
  const compactSavingsPct = isCompact ? roundPct(compactSaved, compactBefore) : null;

  const cacheHits = nonNegInt(cacheStats?.hits);
  const cacheMisses = nonNegInt(cacheStats?.misses);
  const cacheTotal = cacheHits + cacheMisses;
  const cacheHitRatePct = roundPct(cacheHits, cacheTotal);

  const spilledBytes = nonNegInt(spillBytes);

  return {
    toolCalls: calls,
    collapsedCalls,
    compact: isCompact,
    compactBytesBefore: compactBefore,
    compactBytesAfter: compactAfter,
    compactBytesSaved: compactSaved,
    compactSavingsPct,
    cacheHits,
    cacheMisses,
    cacheTotal,
    cacheHitRatePct,
    spillBytes: spilledBytes,
  };
}

export function formatRunSavingsLine(runSavings) {
  if (!runSavings || typeof runSavings !== 'object') return '';
  const parts = [];
  parts.push(`calls=${runSavings.toolCalls} (collapsed=${runSavings.collapsedCalls})`);
  if (runSavings.compact && runSavings.compactBytesBefore > 0) {
    const pct = runSavings.compactSavingsPct !== null ? ` (-${runSavings.compactSavingsPct.toFixed(1)}%)` : '';
    parts.push(`compact=${runSavings.compactBytesBefore}B->${runSavings.compactBytesAfter}B${pct}`);
  }
  if (runSavings.cacheTotal > 0) {
    const pct = runSavings.cacheHitRatePct !== null ? ` (${runSavings.cacheHitRatePct.toFixed(1)}%)` : '';
    parts.push(`cache=${runSavings.cacheHits}/${runSavings.cacheTotal}${pct}`);
  }
  if (runSavings.spillBytes > 0) {
    parts.push(`spill=${runSavings.spillBytes}B`);
  }
  return `[codemode] savings: ${parts.join(' | ')}\n`;
}

const LOCK_STALE_MS = 5000;
const LOCK_MAX_ATTEMPTS = 24;
const MAX_SPILL_SCAN = 500;

export function withAdvisoryLock(targetPath, fn, { onLockFailed } = {}) {
  const fallbackOnFailure = () => (typeof onLockFailed === 'function' ? onLockFailed() : fn());
  const dir = dirname(targetPath);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return fallbackOnFailure();
  }
  const lockPath = `${targetPath}.lock`;
  let lockFd = null;
  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt += 1) {
    try {
      const flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0);
      lockFd = openSync(lockPath, flags, 0o600);
      break;
    } catch (err) {
      const retryable = err?.code === 'EEXIST'
        || (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EACCES'));
      if (!retryable) break;
      if (err?.code === 'EEXIST') {
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
            try { unlinkSync(lockPath); } catch { /* ignore */ }
            continue;
          }
        } catch {
          continue;
        }
      }
      // Brief bounded spin-wait with small jitter (non-blocking across short atomic writes)
      const waitUntil = Date.now() + 10 + attempt * 5 + Math.floor(Math.random() * 8);
      while (Date.now() < waitUntil) { /* spin */ }
    }
  }
  if (lockFd === null) return fallbackOnFailure();
  try {
    return fn();
  } finally {
    try { closeSync(lockFd); } catch { /* ignore */ }
    try { unlinkSync(lockPath); } catch { /* ignore */ }
  }
}

export function recordLocalSavings(runSavings, {
  env = process.env,
  cwd = process.cwd(),
  filePath = null,
  dir = null,
  disabled = false,
  now = () => new Date().toISOString(),
} = {}) {
  if (isTelemetryDisabled(env, disabled)) return { recorded: false, reason: 'disabled' };
  const target = resolveTelemetryPath({ env, cwd, filePath, dir });
  if (!target || !runSavings) return { recorded: false, reason: 'no-path' };

  return withAdvisoryLock(target, () => {
    const prev = readStoreFile(target) ?? emptyStore();
    const updatedAt = now();
    const parsedAt = Date.parse(updatedAt);
    // Keep the ledger chronological even if the clock jumps backwards (NTP, injected now()).
    // Take the maximum, not just the last entry, so an externally edited ledger stays ordered.
    const lastLoggedAt = prev.runsLog.reduce((acc, entry) => Math.max(acc, entry.at), 0);
    const entry = {
      at: Math.max(Number.isFinite(parsedAt) ? parsedAt : Date.now(), lastLoggedAt),
      compact: Boolean(runSavings.compact),
      toolCalls: nonNegInt(runSavings.toolCalls),
      collapsedCalls: nonNegInt(runSavings.collapsedCalls),
      compactBytesBefore: runSavings.compact ? nonNegInt(runSavings.compactBytesBefore) : 0,
      compactBytesAfter: runSavings.compact ? nonNegInt(runSavings.compactBytesAfter) : 0,
      cacheHits: nonNegInt(runSavings.cacheHits),
      cacheMisses: nonNegInt(runSavings.cacheMisses),
      spillsWritten: nonNegInt(runSavings.spillBytes) > 0 ? 1 : 0,
      spillBytes: nonNegInt(runSavings.spillBytes),
    };
    const runsLog = [...prev.runsLog, entry];
    if (runsLog.length > TELEMETRY_RUNS_LOG_MAX) runsLog.splice(0, runsLog.length - TELEMETRY_RUNS_LOG_MAX);
    const next = {
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      updatedAt,
      runs: prev.runs + 1,
      toolCalls: prev.toolCalls + nonNegInt(runSavings.toolCalls),
      collapsedCalls: prev.collapsedCalls + nonNegInt(runSavings.collapsedCalls),
      compactRuns: prev.compactRuns + (runSavings.compact ? 1 : 0),
      compactBytesBefore: prev.compactBytesBefore + (runSavings.compact ? nonNegInt(runSavings.compactBytesBefore) : 0),
      compactBytesAfter: prev.compactBytesAfter + (runSavings.compact ? nonNegInt(runSavings.compactBytesAfter) : 0),
      cacheHits: prev.cacheHits + nonNegInt(runSavings.cacheHits),
      cacheMisses: prev.cacheMisses + nonNegInt(runSavings.cacheMisses),
      spillsWritten: prev.spillsWritten + (nonNegInt(runSavings.spillBytes) > 0 ? 1 : 0),
      spillBytesWritten: prev.spillBytesWritten + nonNegInt(runSavings.spillBytes),
      runsLogged: prev.runsLogged + 1,
      runsLog,
    };

    const ok = writeStoreFileAtomic(target, next);
    return ok ? { recorded: true, file: target, store: next } : { recorded: false, reason: 'write-failed' };
  });
}

export function readLocalSavingsSummary({
  outDir = null,
  env = process.env,
  cwd = process.cwd(),
  filePath = null,
  dir = null,
  disabled = false,
  sinceMs = null,
} = {}) {
  if (isTelemetryDisabled(env, disabled)) {
    return {
      enabled: false,
      scope: 'local',
    };
  }
  const sinceEpochMs = sinceMs === null || sinceMs === undefined ? null : parseSinceEpochMs(sinceMs);
  const target = resolveTelemetryPath({ env, cwd, filePath, dir });
  const store = (target ? readStoreFile(target) : null) ?? emptyStore();

  let currentSpillFiles = 0;
  let currentSpillBytes = 0;
  let currentSpillsTruncated = false;
  if (outDir) {
    try {
      const spills = listSpills(outDir, { limit: MAX_SPILL_SCAN + 1 });
      if (spills.length > MAX_SPILL_SCAN) {
        currentSpillsTruncated = true;
      }
      const counted = currentSpillsTruncated ? spills.slice(0, MAX_SPILL_SCAN) : spills;
      currentSpillFiles = counted.length;
      for (const s of counted) {
        currentSpillBytes += nonNegInt(s.bytes);
      }
    } catch {
      // Ignore unreadable or non-existent spill directory; doctor outDir check reports issues separately.
    }
  }

  // Without `sinceMs` the store aggregate is reported verbatim (byte-for-byte unchanged shape).
  // With it, only per-run ledger entries at or after that instant are summed.
  let totals;
  let windowMeta = null;
  if (sinceEpochMs === null) {
    totals = {
      runs: store.runs,
      toolCalls: store.toolCalls,
      collapsedCalls: store.collapsedCalls,
      compactRuns: store.compactRuns,
      compactBytesBefore: store.compactBytesBefore,
      compactBytesAfter: store.compactBytesAfter,
      cacheHits: store.cacheHits,
      cacheMisses: store.cacheMisses,
      spillsWritten: store.spillsWritten,
      spillBytesWritten: store.spillBytesWritten,
    };
  } else {
    totals = {
      runs: 0,
      toolCalls: 0,
      collapsedCalls: 0,
      compactRuns: 0,
      compactBytesBefore: 0,
      compactBytesAfter: 0,
      cacheHits: 0,
      cacheMisses: 0,
      spillsWritten: 0,
      spillBytesWritten: 0,
    };
    let samples = 0;
    for (const entry of store.runsLog) {
      if (entry.at < sinceEpochMs) continue;
      samples += 1;
      totals.runs += 1;
      totals.toolCalls += entry.toolCalls;
      totals.collapsedCalls += entry.collapsedCalls;
      totals.compactBytesBefore += entry.compactBytesBefore;
      totals.compactBytesAfter += entry.compactBytesAfter;
      if (entry.compact) totals.compactRuns += 1;
      totals.cacheHits += entry.cacheHits;
      totals.cacheMisses += entry.cacheMisses;
      totals.spillsWritten += entry.spillsWritten;
      totals.spillBytesWritten += entry.spillBytes;
    }
    const sinceIso = new Date(sinceEpochMs).toISOString();
    // Runs recorded before the ledger existed and runs evicted past the 500-entry cap both stay
    // in the aggregate without a timestamp, but they are different facts and are reported apart.
    const preLedger = Math.max(0, store.runs - nonNegInt(store.runsLogged));
    const evicted = Math.max(0, nonNegInt(store.runsLogged) - store.runsLog.length);
    const unattributed = [];
    if (preLedger > 0) unattributed.push(`${preLedger} earlier run(s) predate per-run timestamps`);
    if (evicted > 0) unattributed.push(`${evicted} run(s) were evicted by the ${TELEMETRY_RUNS_LOG_MAX}-run ledger cap`);
    const unattributedText = unattributed.length > 0
      ? `${unattributed.join(' and ')} and cannot be attributed to a window`
      : '';
    let note = null;
    if (samples === 0) {
      if (unattributedText) {
        note = `no runs recorded since ${sinceIso}; ${unattributedText}`;
      } else if (store.runs > 0) {
        note = `no runs recorded since ${sinceIso}; ${store.runs} earlier run(s) in the store are before this window`;
      } else {
        note = `no runs recorded since ${sinceIso}; the store has no recorded runs yet`;
      }
    } else if (unattributedText) {
      note = `${samples} of ${store.runs} recorded run(s) fall in this window; ${unattributedText}`;
    }
    windowMeta = { sinceMs: sinceEpochMs, since: sinceIso, samples, note };
  }

  const compactSaved = Math.max(0, totals.compactBytesBefore - totals.compactBytesAfter);
  const cacheTotal = totals.cacheHits + totals.cacheMisses;

  return {
    enabled: true,
    scope: 'local',
    ...(target ? { file: target } : {}),
    ...(windowMeta ?? {}),
    updatedAt: store.updatedAt,
    runs: totals.runs,
    toolCalls: totals.toolCalls,
    collapsedCalls: totals.collapsedCalls,
    compact: {
      runs: totals.compactRuns,
      bytesBefore: totals.compactBytesBefore,
      bytesAfter: totals.compactBytesAfter,
      bytesSaved: compactSaved,
      savingsPct: roundPct(compactSaved, totals.compactBytesBefore),
    },
    cache: {
      hits: totals.cacheHits,
      misses: totals.cacheMisses,
      total: cacheTotal,
      hitRatePct: roundPct(totals.cacheHits, cacheTotal),
    },
    spill: {
      runsSpilled: totals.spillsWritten,
      totalBytesWritten: totals.spillBytesWritten,
      currentFiles: currentSpillFiles,
      currentBytes: currentSpillBytes,
      ...(currentSpillsTruncated ? { truncated: true } : {}),
    },
  };
}
