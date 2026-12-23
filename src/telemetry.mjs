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

export const TELEMETRY_SCHEMA_VERSION = 1;
export const TELEMETRY_FILENAME = 'savings-summary.json';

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
  };
}

function sanitizeStore(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyStore();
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

function withAdvisoryLock(targetPath, fn) {
  const dir = dirname(targetPath);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return fn();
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
  try {
    return fn();
  } finally {
    if (lockFd !== null) {
      try { closeSync(lockFd); } catch { /* ignore */ }
      try { unlinkSync(lockPath); } catch { /* ignore */ }
    }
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
    const next = {
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      updatedAt: now(),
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
} = {}) {
  if (isTelemetryDisabled(env, disabled)) {
    return {
      enabled: false,
      scope: 'local',
    };
  }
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

  const compactSaved = Math.max(0, store.compactBytesBefore - store.compactBytesAfter);
  const cacheTotal = store.cacheHits + store.cacheMisses;

  return {
    enabled: true,
    scope: 'local',
    ...(target ? { file: target } : {}),
    updatedAt: store.updatedAt,
    runs: store.runs,
    toolCalls: store.toolCalls,
    collapsedCalls: store.collapsedCalls,
    compact: {
      runs: store.compactRuns,
      bytesBefore: store.compactBytesBefore,
      bytesAfter: store.compactBytesAfter,
      bytesSaved: compactSaved,
      savingsPct: roundPct(compactSaved, store.compactBytesBefore),
    },
    cache: {
      hits: store.cacheHits,
      misses: store.cacheMisses,
      total: cacheTotal,
      hitRatePct: roundPct(store.cacheHits, cacheTotal),
    },
    spill: {
      runsSpilled: store.spillsWritten,
      totalBytesWritten: store.spillBytesWritten,
      currentFiles: currentSpillFiles,
      currentBytes: currentSpillBytes,
      ...(currentSpillsTruncated ? { truncated: true } : {}),
    },
  };
}
