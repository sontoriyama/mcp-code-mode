// Per-cwd + command history persistence and diffing for CLI recipes (wrap --diff, test --rerun-failed).
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { ensureOutDir, safeRealpath } from './spill.mjs';
import { withAdvisoryLock } from './telemetry.mjs';
import { normalizeOutput } from './wrap-normalize.mjs';

export const RECIPE_HISTORY_MAX_BYTES = 512 * 1024;
export const RECIPE_HISTORY_VERSION = 2;
const OUTCOME_WINDOW = 5;

function normalizeHistoryItem(item) {
  const normalized = normalizeOutput(String(item ?? ''), { dedupe: false, foldVendorFrames: false }).text;
  return normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
}

function migrateHistoryRecord(prev) {
  if (!prev || typeof prev !== 'object') return prev;
  const version = Number.isInteger(prev.version) ? prev.version : 1;
  if (version >= RECIPE_HISTORY_VERSION) return prev;
  const failingItems = [...new Set((Array.isArray(prev.failingItems) ? prev.failingItems : []).map(normalizeHistoryItem))];
  const seenItems = [...new Set((Array.isArray(prev.seenItems) ? prev.seenItems : []).map(normalizeHistoryItem))];
  const streaks = {};
  if (prev.streaks && typeof prev.streaks === 'object') {
    for (const [rawKey, value] of Object.entries(prev.streaks)) {
      const key = normalizeHistoryItem(rawKey);
      const count = Number.isInteger(value) ? value : 1;
      streaks[key] = streaks[key] !== undefined ? Math.max(streaks[key], count) : count;
    }
  }
  const outcomes = {};
  if (prev.outcomes && typeof prev.outcomes === 'object') {
    for (const [rawKey, value] of Object.entries(prev.outcomes)) {
      if (!Array.isArray(value)) continue;
      const key = normalizeHistoryItem(rawKey);
      outcomes[key] = value.slice(-OUTCOME_WINDOW);
    }
  }
  return { ...prev, version: RECIPE_HISTORY_VERSION, failingItems, seenItems, streaks, outcomes };
}

function canonicalizeCwd(cwd = process.cwd()) {
  let resolved;
  try {
    resolved = safeRealpath(cwd);
  } catch {
    resolved = String(cwd ?? '');
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function historyKey(cwd, recipeName, command) {
  const material = `${canonicalizeCwd(cwd)}\0${recipeName}\0${JSON.stringify(command)}`;
  return createHash('sha256').update(material).digest('hex').slice(0, 32);
}

export function lastTestKey(cwd) {
  const material = `${canonicalizeCwd(cwd)}\0__last-test__`;
  return createHash('sha256').update(material).digest('hex').slice(0, 32);
}

function ensureHistoryDir(spillDir) {
  const outDir = ensureOutDir(spillDir ?? undefined);
  const historyDir = join(outDir, 'history');
  let exists = false;
  try {
    const st = lstatSync(historyDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`refusing to use non-directory or symlink history path: ${historyDir}`);
    }
    exists = true;
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (!exists) {
    try {
      mkdirSync(historyDir, { recursive: true, mode: 0o700 });
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }
    const st = lstatSync(historyDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`refusing to use non-directory or symlink history path: ${historyDir}`);
    }
  }
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    const st = lstatSync(historyDir);
    if (st.uid !== process.getuid()) {
      throw new Error(`refusing to use history directory owned by uid ${st.uid}`);
    }
    if ((st.mode & 0o077) !== 0) chmodSync(historyDir, 0o700);
  }
  return historyDir;
}

// True when a history record already exists for this key. Only ENOENT means "no history": any
// other error (EIO, EPERM, ...) propagates so callers skip seeding instead of overwriting a
// record whose existence could not be established.
export function hasRecipeHistory(spillDir, key) {
  let historyDir;
  try {
    historyDir = ensureHistoryDir(spillDir);
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
  try {
    const st = lstatSync(join(historyDir, `${key}.json`));
    return st.isFile() && !st.isSymbolicLink();
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

// Serializes a read-compute-write cycle for one history key so two concurrent runs of the same
// recipe/cwd/command cannot interleave and lose streaks. Exclusive contract: the callback runs
// only when the lock was acquired, and returns { acquired, value } so callers can report the
// failure without hiding the wrapped command's result.
export function withRecipeHistoryLock(spillDir, key, fn, { onLockFailed } = {}) {
  const fail = () => {
    onLockFailed?.();
    return { acquired: false, value: undefined };
  };
  let historyDir;
  try {
    historyDir = ensureHistoryDir(spillDir);
  } catch {
    return fail();
  }
  return withAdvisoryLock(
    join(historyDir, `${key}.json`),
    () => ({ acquired: true, value: fn() }),
    { onLockFailed: fail },
  );
}

export function loadRecipeHistory(spillDir, key) {
  let historyDir;
  try {
    historyDir = ensureHistoryDir(spillDir);
  } catch {
    return null;
  }
  const filePath = join(historyDir, `${key}.json`);
  const flags = constants.O_RDONLY
    | (typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0)
    | (typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0);
  let fd;
  try {
    if (typeof constants.O_NOFOLLOW !== 'number') {
      const st = lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile()) return null;
    }
    fd = openSync(filePath, flags);
    if (!fstatSync(fd).isFile()) return null;
    const buf = Buffer.alloc(RECIPE_HISTORY_MAX_BYTES + 1);
    let total = 0;
    let n = 0;
    while (total < buf.length && (n = readSync(fd, buf, total, buf.length - total, null)) > 0) total += n;
    if (total > RECIPE_HISTORY_MAX_BYTES) return null;
    const parsed = JSON.parse(buf.subarray(0, total).toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function saveRecipeHistory(spillDir, key, record) {
  const historyDir = ensureHistoryDir(spillDir);
  const target = join(historyDir, `${key}.json`);
  const tmp = join(historyDir, `.tmp.${process.pid}.${randomBytes(6).toString('hex')}`);
  const payload = JSON.stringify(record);
  if (Buffer.byteLength(payload, 'utf8') > RECIPE_HISTORY_MAX_BYTES) {
    throw new Error(`history record exceeds ${RECIPE_HISTORY_MAX_BYTES} bytes`);
  }
  try {
    writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, target);
    return target;
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function countStateFlips(history) {
  let flips = 0;
  for (let i = 1; i < history.length; i += 1) {
    if (history[i] !== history[i - 1]) flips += 1;
  }
  return flips;
}

export function computeWrapDiff(rawPrev, { exitCode, failingItems = [], seenItems = [] }) {
  const prev = migrateHistoryRecord(rawPrev);
  const currFailSet = new Set(failingItems);
  const currSeenSet = new Set(seenItems);
  const prevFailList = Array.isArray(prev?.failingItems) ? prev.failingItems : [];
  const prevFailSet = new Set(prevFailList);
  const prevSeenSet = new Set(Array.isArray(prev?.seenItems) ? prev.seenItems : []);
  const prevStreaks = prev?.streaks && typeof prev.streaks === 'object' ? prev.streaks : {};
  const prevOutcomes = prev?.outcomes && typeof prev.outcomes === 'object' ? prev.outcomes : {};

  const newItems = failingItems.filter((item) => !prevFailSet.has(item));
  const fixedItems = prevFailList.filter((item) => !currFailSet.has(item));
  const stillFailing = failingItems
    .filter((item) => prevFailSet.has(item))
    .map((item) => ({
      item,
      runs: (Number.isInteger(prevStreaks[item]) ? prevStreaks[item] : 1) + 1,
    }));

  const notRun = prev
    ? [...prevSeenSet].filter((item) => !currSeenSet.has(item) && !currFailSet.has(item))
    : [];

  const streaks = {};
  for (const item of failingItems) {
    streaks[item] = prevFailSet.has(item)
      ? (Number.isInteger(prevStreaks[item]) ? prevStreaks[item] : 1) + 1
      : 1;
  }

  const outcomes = {};
  const trackedKeys = new Set([...Object.keys(prevOutcomes), ...failingItems, ...seenItems]);
  const flaky = [];
  for (const item of trackedKeys) {
    const prior = Array.isArray(prevOutcomes[item]) ? prevOutcomes[item] : [];
    const next = [...prior];
    if (currFailSet.has(item)) next.push(false);
    else if (currSeenSet.has(item) || prevFailSet.has(item)) next.push(true);
    const trimmed = next.slice(-OUTCOME_WINDOW);
    if (trimmed.length > 0) outcomes[item] = trimmed;
    if (countStateFlips(trimmed) >= 2) flaky.push(item);
  }

  const hasPrevious = Boolean(prev);
  const identical = hasPrevious
    && exitCode === prev.exitCode
    && newItems.length === 0
    && fixedItems.length === 0
    && (stillFailing.length > 0 || failingItems.length === 0);

  const summary = identical
    ? (stillFailing.length > 0
      ? `identical to previous run: same ${stillFailing.length} ${stillFailing.length === 1 ? 'failure' : 'failures'}`
      : 'identical to previous run: no failures')
    : null;

  return {
    diff: {
      hasPrevious,
      identical,
      new: newItems,
      fixed: fixedItems,
      stillFailing,
      notRun,
      flaky,
    },
    identical,
    summary,
    nextRecord: {
      version: RECIPE_HISTORY_VERSION,
      updatedAt: new Date().toISOString(),
      exitCode,
      failingItems: [...currFailSet],
      seenItems: [...currSeenSet],
      streaks,
      outcomes,
    },
  };
}
