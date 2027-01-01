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
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { BUILTIN_PLUGIN_NAMES } from './builtin-plugins.mjs';
import { listSpills } from './spill.mjs';

export const TELEMETRY_SCHEMA_VERSION = 3;
export const TELEMETRY_FILENAME = 'savings-summary.json';
// Additive per-run ledger bound: the aggregate counters stay authoritative and unbounded,
// while windowed views (`stats --since`) only see the most recent runs kept here.
export const TELEMETRY_RUNS_LOG_MAX = 500;
export const TELEMETRY_MAX_SOURCES = 64;
export const TELEMETRY_MAX_FAILURES = 100;
const LAST_24H_MS = 86_400_000;

const BUILTIN_PLUGIN_SET = new Set(BUILTIN_PLUGIN_NAMES);
const SAFE_SOURCE_ID_RE = /[^a-zA-Z0-9._-]/g;
const SAFE_ERROR_CODE_RE = /^[A-Z0-9_]{1,64}$/;
// Credential shapes kept out of telemetry identifiers: legacy leading prefixes plus the
// glpat-/GitHub/Slack/package/cloud prefixes redacted by src/redact.mjs.
const CREDENTIAL_LEADING_RE = /^(?:sk-|ghp_|gho_|tvly-|gsk_|hf_|token=)/i;
const CREDENTIAL_EMBEDDED_RE = /(?:^|[^A-Za-z0-9])(?:github_pat_|gh[pousr]_|glpat-|xox[baprs]-|npm_|pypi-|(?:sk|rk)_(?:live|test)_|tvly-|gsk_|hf_|token=)/i;
const CREDENTIAL_OPAQUE_RE = /(?:^|[^A-Za-z0-9])(?:AIza[0-9A-Za-z_-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{8,}|BSA[A-Za-z0-9_-]{8,})/;

function isCredentialSource(text) {
  return CREDENTIAL_LEADING_RE.test(text) || CREDENTIAL_EMBEDDED_RE.test(text) || CREDENTIAL_OPAQUE_RE.test(text);
}

export function sanitizeSourceId(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return 'unknown';
  // Never store URL hostnames, paths, or query tokens in telemetry.
  if (/[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text) || text.includes('?')) return 'external';
  // Check the whole identifier before truncation so a credential inside a long or
  // composed label maps to `external` instead of persisting a truncated token.
  if (isCredentialSource(text)) return 'external';
  const hIdx = text.indexOf('#');
  if (hIdx !== -1) text = text.slice(0, hIdx);
  if (text.includes('/') || text.includes('\\')) {
    const parts = text.split(/[\\/]+/).filter(Boolean);
    text = parts[parts.length - 1] ?? 'unknown';
    if (isCredentialSource(text) || text.length > 32) {
      return 'external';
    }
  }
  const scrubbed = text.replace(SAFE_SOURCE_ID_RE, '');
  // Re-check after scrubbing: removing separators can join a credential in the output.
  if (!scrubbed || isCredentialSource(scrubbed)) return 'external';
  return scrubbed.slice(0, 48);
}

export function classifyCallSource(name, { alias = '' } = {}) {
  const rawName = String(name ?? '').trim();
  const rawAlias = String(alias ?? '').trim();
  const full = rawAlias ? `${rawAlias}.${rawName}` : rawName;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(full) || full.includes('?')) {
    return { sourceKind: 'cli', sourceId: sanitizeSourceId(full) };
  }
  const parts = full.split('.').filter(Boolean);
  if (parts[0] === 'mcp' && parts.length >= 2) {
    return { sourceKind: 'mcp-upstream', sourceId: sanitizeSourceId(parts[1]) };
  }
  if (parts.length >= 1 && BUILTIN_PLUGIN_SET.has(parts[0])) {
    return { sourceKind: 'plugin', sourceId: sanitizeSourceId(parts[0]) };
  }
  return { sourceKind: 'cli', sourceId: sanitizeSourceId(parts[0] || rawAlias || rawName || 'unknown') };
}

export function createCallSourceCounter() {
  const counts = new Map();
  return {
    record(name, { alias = '' } = {}) {
      const { sourceKind, sourceId } = classifyCallSource(name, { alias });
      const key = `${sourceKind}\0${sourceId}`;
      const prev = counts.get(key);
      if (prev) prev.calls += 1;
      else counts.set(key, { sourceKind, sourceId, calls: 1 });
    },
    entries() {
      return [...counts.values()]
        .sort((a, b) => b.calls - a.calls || (a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0))
        .slice(0, TELEMETRY_MAX_SOURCES);
    },
  };
}

export function summarizeCallSources(calls = []) {
  if (!Array.isArray(calls) || calls.length === 0) return [];
  const counter = createCallSourceCounter();
  for (const call of calls) {
    if (!call || typeof call !== 'object') continue;
    counter.record(call.tool ?? call.name ?? '', { alias: call.alias ?? '' });
  }
  return counter.entries();
}

// Wraps a call trace so completed calls are attributed to their source even when the
// trace drops the row (--call-trace-limit 0 or a call outside the retained slowest set).
export function trackCallSources(trace, counter = createCallSourceCounter()) {
  return {
    counter,
    begin(name, input) { return trace.begin(name, input); },
    end(name, ...rest) {
      counter.record(name);
      return trace.end(name, ...rest);
    },
    cancel(name, token) { return trace.cancel(name, token); },
    snapshot() { return trace.snapshot(); },
  };
}

function sanitizeSourceEntries(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const kind = item.sourceKind === 'mcp-upstream' || item.sourceKind === 'plugin' || item.sourceKind === 'cli'
      ? item.sourceKind
      : 'cli';
    const sourceId = sanitizeSourceId(item.sourceId);
    const calls = nonNegInt(item.calls);
    if (calls > 0) out.push({ sourceKind: kind, sourceId, calls });
    if (out.length >= TELEMETRY_MAX_SOURCES) break;
  }
  return out;
}

export function sanitizeFailureEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const codeRaw = String(raw.code ?? raw.errorCode ?? raw.kind ?? '').trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  const code = SAFE_ERROR_CODE_RE.test(codeRaw) ? codeRaw : 'ERROR';
  const sourceKind = raw.sourceKind === 'mcp-upstream' || raw.sourceKind === 'plugin' || raw.sourceKind === 'cli'
    ? raw.sourceKind
    : null;
  const sourceId = raw.sourceId ? sanitizeSourceId(raw.sourceId) : null;
  return {
    code,
    ...(sourceKind ? { sourceKind } : {}),
    ...(sourceId ? { sourceId } : {}),
  };
}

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
    startedAt: null,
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
    filteredRuns: 0,
    avoidedChars: 0,
    runsLogged: 0,
    runsLog: [],
    sources: [],
    failures: [],
    failureEvents: {},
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
  const sources = sanitizeSourceEntries(raw.sources);
  const failure = sanitizeFailureEntry(raw.failure);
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
    avoidedChars: nonNegInt(raw.avoidedChars),
    ...(sources.length > 0 ? { sources } : {}),
    ...(failure ? { failure } : {}),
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

function mergeSources(existing = [], added = []) {
  const map = new Map();
  for (const item of [...existing, ...added]) {
    if (!item || typeof item !== 'object') continue;
    const calls = nonNegInt(item.calls);
    if (calls <= 0) continue;
    const kind = item.sourceKind === 'mcp-upstream' || item.sourceKind === 'plugin' || item.sourceKind === 'cli'
      ? item.sourceKind
      : 'cli';
    const sourceId = sanitizeSourceId(item.sourceId);
    const key = `${kind}\0${sourceId}`;
    const prev = map.get(key);
    if (prev) prev.calls += calls;
    else map.set(key, { sourceKind: kind, sourceId, calls });
  }
  return [...map.values()]
    .sort((a, b) => b.calls - a.calls || (a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0))
    .slice(0, TELEMETRY_MAX_SOURCES);
}

const FAILURE_EVENT_SEP = '\0';
// Non-enumerable hand-off so stats can correlate telemetry run failures with audit
// call failures by (code, source) without changing the public summary JSON shape.
export const FAILURE_EVENT_COUNTS = Symbol.for('mcp-code-mode.failureEventCounts');

export function failureEventKey(failure) {
  const sourceKey = failure?.sourceKind && failure?.sourceId ? `${failure.sourceKind}:${failure.sourceId}` : '';
  return `${failure?.code ?? 'ERROR'}${FAILURE_EVENT_SEP}${sourceKey}`;
}

function addFailureEvent(events, failure) {
  const key = failureEventKey(failure);
  events[key] = (events[key] ?? 0) + 1;
  return events;
}

export function summarizeFailureEvents(events = {}) {
  const byCode = {};
  const bySource = {};
  let total = 0;
  for (const [key, rawCount] of Object.entries(events ?? {})) {
    const count = nonNegInt(rawCount);
    if (count <= 0) continue;
    const sep = key.indexOf(FAILURE_EVENT_SEP);
    const code = sep === -1 ? key : key.slice(0, sep);
    const sourceKey = sep === -1 ? '' : key.slice(sep + 1);
    total += count;
    byCode[code] = (byCode[code] ?? 0) + count;
    if (sourceKey) bySource[sourceKey] = (bySource[sourceKey] ?? 0) + count;
  }
  return { total, byCode, bySource };
}

function aggregateFailures(entries = []) {
  const events = {};
  for (const raw of entries) {
    const f = sanitizeFailureEntry(raw);
    if (!f) continue;
    addFailureEvent(events, f);
  }
  return summarizeFailureEvents(events);
}

function sanitizeFailureEvents(raw) {
  const events = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return events;
  for (const [key, rawCount] of Object.entries(raw)) {
    const count = nonNegInt(rawCount);
    if (count <= 0) continue;
    const sep = key.indexOf(FAILURE_EVENT_SEP);
    const codePart = sep === -1 ? key : key.slice(0, sep);
    const sourcePart = sep === -1 ? '' : key.slice(sep + 1);
    const colon = sourcePart.indexOf(':');
    const entry = sanitizeFailureEntry({
      code: codePart,
      ...(colon === -1 ? {} : { sourceKind: sourcePart.slice(0, colon), sourceId: sourcePart.slice(colon + 1) }),
    });
    if (!entry) continue;
    const safeKey = failureEventKey(entry);
    events[safeKey] = (events[safeKey] ?? 0) + count;
  }
  return events;
}

function sanitizeStore(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyStore();
  // v1/v2 stores load cleanly with empty v3 arrays (pre-change runs keep counting in the
  // aggregate and cannot invent source/failure attribution).
  const runsLog = sanitizeRunsLog(raw.runsLog);
  const sources = sanitizeSourceEntries(raw.sources);
  const failures = Array.isArray(raw.failures)
    ? raw.failures.map(sanitizeFailureEntry).filter(Boolean).slice(-TELEMETRY_MAX_FAILURES)
    : [];
  const failureEvents = sanitizeFailureEvents(raw.failureEvents);
  // Older v3 stores only kept the retained failure entries; derive the cumulative
  // counters from them until the next recorded run starts a full counter.
  if (Object.keys(failureEvents).length === 0 && failures.length > 0) {
    for (const failure of failures) addFailureEvent(failureEvents, failure);
  }
  const startedAt = typeof raw.startedAt === 'string' && raw.startedAt.trim() !== '' && Number.isFinite(Date.parse(raw.startedAt))
    ? raw.startedAt
    : null;
  return {
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    startedAt,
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
    filteredRuns: nonNegInt(raw.filteredRuns),
    avoidedChars: nonNegInt(raw.avoidedChars),
    // Cumulative count of runs ever appended to the ledger (survives the 500-entry cap), so a
    // window note can tell pre-v2 runs apart from runs evicted by the cap.
    runsLogged: Math.max(nonNegInt(raw.runsLogged), runsLog.length),
    runsLog,
    sources,
    failures,
    failureEvents,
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
  avoidedChars = 0,
  sources = null,
  failure = null,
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
  const filteredChars = nonNegInt(avoidedChars);
  const cleanSources = sanitizeSourceEntries(sources);
  const cleanFailure = sanitizeFailureEntry(failure);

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
    avoidedChars: filteredChars,
    ...(cleanSources.length > 0 ? { sources: cleanSources } : {}),
    ...(cleanFailure ? { failure: cleanFailure } : {}),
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
  if (runSavings.avoidedChars > 0) {
    parts.push(`filtered=${runSavings.avoidedChars}ch`);
  }
  return `[codemode] savings: ${parts.join(' | ')}\n`;
}

const LOCK_STALE_MS = 5000;
const LOCK_MAX_ATTEMPTS = 24;
const MAX_SPILL_SCAN = 500;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readLockOwner(lockPath) {
  try {
    const meta = JSON.parse(readFileSync(lockPath, 'utf8'));
    if (meta && typeof meta === 'object') {
      return {
        legacy: false,
        pid: Number.isInteger(meta.pid) ? meta.pid : null,
        nonce: typeof meta.nonce === 'string' ? meta.nonce : null,
      };
    }
  } catch { /* unreadable or legacy lock */ }
  return { legacy: true, pid: null, nonce: null };
}

export function withAdvisoryLock(targetPath, fn, { onLockFailed } = {}) {
  const fallbackOnFailure = () => (typeof onLockFailed === 'function' ? onLockFailed() : undefined);
  const dir = dirname(targetPath);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return fallbackOnFailure();
  }
  const lockPath = `${targetPath}.lock`;
  const nonce = randomBytes(12).toString('hex');
  let lockFd = null;
  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt += 1) {
    try {
      const flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0);
      lockFd = openSync(lockPath, flags, 0o600);
      try {
        writeSync(lockFd, JSON.stringify({ pid: process.pid, nonce, createdAt: Date.now() }));
      } catch (writeErr) {
        try { closeSync(lockFd); } catch { /* ignore */ }
        lockFd = null;
        try { unlinkSync(lockPath); } catch { /* ignore */ }
        throw writeErr;
      }
      break;
    } catch (err) {
      const retryable = err?.code === 'EEXIST'
        || (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EACCES'));
      if (!retryable) break;
      if (err?.code === 'EEXIST') {
        try {
          const owner = readLockOwner(lockPath);
          const stale = owner.pid !== null
            ? !isPidAlive(owner.pid)
            : Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS;
          if (stale) {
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
    try {
      const owner = readLockOwner(lockPath);
      if (!owner.legacy && owner.nonce === nonce) unlinkSync(lockPath);
    } catch { /* ignore */ }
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
    const existing = readStoreFile(target);
    const prev = existing ?? emptyStore();
    const updatedAt = now();
    const startedAt = existing ? prev.startedAt : updatedAt;
    const parsedAt = Date.parse(updatedAt);
    // Keep the ledger chronological even if the clock jumps backwards (NTP, injected now()).
    // Take the maximum, not just the last entry, so an externally edited ledger stays ordered.
    const lastLoggedAt = prev.runsLog.reduce((acc, entry) => Math.max(acc, entry.at), 0);
    const runSources = sanitizeSourceEntries(runSavings.sources);
    const runFailure = sanitizeFailureEntry(runSavings.failure);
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
      avoidedChars: nonNegInt(runSavings.avoidedChars),
      ...(runSources.length > 0 ? { sources: runSources } : {}),
      ...(runFailure ? { failure: runFailure } : {}),
    };
    const runsLog = [...prev.runsLog, entry];
    if (runsLog.length > TELEMETRY_RUNS_LOG_MAX) runsLog.splice(0, runsLog.length - TELEMETRY_RUNS_LOG_MAX);
    const nextSources = mergeSources(prev.sources, runSources);
    const nextFailures = runFailure
      ? [...prev.failures, runFailure].slice(-TELEMETRY_MAX_FAILURES)
      : prev.failures;
    const nextFailureEvents = runFailure
      ? addFailureEvent({ ...prev.failureEvents }, runFailure)
      : prev.failureEvents;
    const next = {
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      startedAt,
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
      filteredRuns: prev.filteredRuns + (nonNegInt(runSavings.avoidedChars) > 0 ? 1 : 0),
      avoidedChars: prev.avoidedChars + nonNegInt(runSavings.avoidedChars),
      runsLogged: prev.runsLogged + 1,
      runsLog,
      sources: nextSources,
      failures: nextFailures,
      failureEvents: nextFailureEvents,
    };

    const ok = writeStoreFileAtomic(target, next);
    return ok ? { recorded: true, file: target, store: next } : { recorded: false, reason: 'write-failed' };
  }, {
    onLockFailed: () => ({ recorded: false, reason: 'lock-timeout' }),
  });
}

function computeLast24hSummary(store, nowMs = Date.now()) {
  const resolvedNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const cutoff = resolvedNow - LAST_24H_MS;
  let runs = 0;
  let collapsedCalls = 0;
  let compactBytesBefore = 0;
  let compactBytesAfter = 0;
  let oldestAt = Infinity;
  for (const entry of store.runsLog) {
    if (entry.at < oldestAt) oldestAt = entry.at;
    if (entry.at < cutoff) continue;
    runs += 1;
    collapsedCalls += entry.collapsedCalls;
    compactBytesBefore += entry.compactBytesBefore;
    compactBytesAfter += entry.compactBytesAfter;
  }
  const compactBytesSaved = Math.max(0, compactBytesBefore - compactBytesAfter);
  const evicted = nonNegInt(store.runsLogged) > store.runsLog.length;
  const windowTruncated = Boolean(evicted && (store.runsLog.length === 0 || oldestAt > cutoff));
  return {
    runs,
    collapsedCalls,
    compactBytesSaved,
    windowTruncated,
  };
}

export function readLocalSavingsSummary({
  outDir = null,
  env = process.env,
  cwd = process.cwd(),
  filePath = null,
  dir = null,
  disabled = false,
  sinceMs = null,
  nowMs = Date.now(),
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
  let resolvedSources = [];
  let resolvedFailureEvents = {};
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
      filteredRuns: store.filteredRuns,
      avoidedChars: store.avoidedChars,
    };
    resolvedSources = store.sources;
    resolvedFailureEvents = store.failureEvents;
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
      filteredRuns: 0,
      avoidedChars: 0,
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
      if (entry.avoidedChars > 0) {
        totals.filteredRuns += 1;
        totals.avoidedChars += entry.avoidedChars;
      }
      if (entry.sources) resolvedSources = mergeSources(resolvedSources, entry.sources);
      if (entry.failure) addFailureEvent(resolvedFailureEvents, entry.failure);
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
  const failureSummaryRaw = summarizeFailureEvents(resolvedFailureEvents);
  const failureSummary = failureSummaryRaw.total > 0 ? failureSummaryRaw : null;

  const summary = {
    enabled: true,
    scope: 'local',
    ...(target ? { file: target } : {}),
    ...(windowMeta ?? {}),
    startedAt: store.startedAt,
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
    ...(totals.avoidedChars > 0 ? {
      filtered: {
        runs: totals.filteredRuns,
        avoidedChars: totals.avoidedChars,
      },
    } : {}),
    last24h: computeLast24hSummary(store, nowMs),
    ...(resolvedSources.length > 0 ? { sources: resolvedSources } : {}),
    ...(failureSummary ? { failures: failureSummary } : {}),
  };
  if (failureSummary) {
    Object.defineProperty(summary, FAILURE_EVENT_COUNTS, { value: resolvedFailureEvents, enumerable: false });
  }
  return summary;
}
