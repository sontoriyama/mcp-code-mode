// Spill directory resolution, POSIX ownership/permission hardening, and
// canonical containment checks for spill.read() / read_spill.
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  futimesSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';
import { DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT, searchSpillText } from './spill-search.mjs';

export function safeRealpath(targetPath, { realpathNative = realpathSync.native, realpathFallback = realpathSync } = {}) {
  if (typeof realpathNative === 'function') {
    try {
      return realpathNative(targetPath);
    } catch (err) {
      // On Windows (restricted sandboxes / AppContainer / certain reparse points),
      // realpathSync.native (GetFinalPathNameByHandleW) can throw UNKNOWN or other
      // non-missing-path errors where JS realpathSync (lstat + readlink) still resolves.
      if (
        err?.code === 'ENOENT'
        || err?.code === 'ENOTDIR'
        || typeof realpathFallback !== 'function'
        || realpathFallback === realpathNative
      ) {
        throw err;
      }
      return realpathFallback(targetPath);
    }
  }
  return realpathFallback(targetPath);
}

const realpath = (targetPath) => safeRealpath(targetPath);

export const DEFAULT_SPILL_MAX_FILES = 50;
export const DEFAULT_SPILL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_SPILL_MIN_AGE_MS = 15 * 60 * 1000;
const SPILL_FILENAME_RE = /-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-\d+-[0-9a-f]{8}\.json$/;
const TMP_ORPHAN_RE = /^\.tmp\.\d+\.[0-9a-f]{12}$/;
// Refresh the streaming temp file's mtime well inside the 60 s orphan window.
const STREAM_HEARTBEAT_MS = 20_000;

// A .tmp.<pid>.<12hex> file can belong to a live streaming writer. The heartbeat keeps its mtime
// fresh; this probe is the belt-and-braces check for when the heartbeat could not run. Only
// ESRCH proves the owner is gone; any other answer (including EPERM) is treated as alive, and
// TMP_ORPHAN_MAX_AGE_MS caps how long that exemption can last.
function isWriterPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

export function parseSpillMaxFiles(raw = process.env.CODEMODE_SPILL_MAX_FILES) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_SPILL_MAX_FILES;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_SPILL_MAX_FILES;
}

export function parseSpillTtlMs(raw = process.env.CODEMODE_SPILL_TTL_MS) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_SPILL_TTL_MS;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_SPILL_TTL_MS;
}

export function parseSpillMinAgeMs(raw = process.env.CODEMODE_SPILL_MIN_AGE_MS) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_SPILL_MIN_AGE_MS;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_SPILL_MIN_AGE_MS;
}

export class SpillSecurityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SpillSecurityError';
    this.code = 'SPILL_OUTSIDE';
  }
}

// Preserves the pre-2.44 Error name while still carrying the stable runner code on spill
// confinement failures raised by resolveSpillTarget.
function spillOutsideError(message) {
  const err = new SpillSecurityError(message);
  err.name = 'Error';
  return err;
}

function canonicalCwd(cwd = process.cwd()) {
  let resolved;
  try {
    resolved = realpath(cwd);
  } catch {
    resolved = resolve(cwd);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;

export function resolveOutDirConfig(env = process.env, cwd = process.cwd(), explicitDir = null, platform = process.platform) {
  const explicitRaw = (typeof explicitDir === 'string' ? explicitDir.trim() : '')
    || env?.CODEMODE_SPILL_DIR?.trim()
    || env?.CODEMODE_OUT_DIR?.trim();
  if (explicitRaw) {
    const resolvePath = platform === 'win32' ? win32.resolve : posix.resolve;
    return {
      outDir: resolvePath(cwd, explicitRaw),
      isManagedTemp: false,
      rootDir: null,
    };
  }

  const cwdHash = createHash('sha256')
    .update(canonicalCwd(cwd))
    .digest('hex')
    .slice(0, 12);

  if (platform === 'win32') {
    const localAppData = env?.LOCALAPPDATA?.trim();
    if (localAppData && WIN_DRIVE_ABS_RE.test(localAppData)) {
      let baseLocal = null;
      if (process.platform === 'win32') {
        try {
          baseLocal = realpath(localAppData);
        } catch {
          baseLocal = null;
        }
      } else {
        baseLocal = win32.resolve(localAppData);
      }
      if (baseLocal) {
        const rootDir = win32.join(baseLocal, 'mcp-code-mode', 'spills');
        return {
          outDir: win32.join(rootDir, cwdHash),
          isManagedTemp: true,
          rootDir,
        };
      }
    }
  }

  let baseTmp;
  try {
    baseTmp = realpath(tmpdir());
  } catch {
    baseTmp = resolve(tmpdir());
  }

  const rootName = typeof process.getuid === 'function'
    ? `mcp-code-mode-${process.getuid()}`
    : 'mcp-code-mode';

  const rootDir = join(baseTmp, rootName);
  return {
    outDir: join(rootDir, cwdHash),
    isManagedTemp: true,
    rootDir,
  };
}

export function normalizeOutConfig(outDirOrConfig) {
  if (!outDirOrConfig) return resolveOutDirConfig();
  if (typeof outDirOrConfig === 'string') {
    return {
      outDir: resolve(outDirOrConfig),
      isManagedTemp: false,
      rootDir: null,
    };
  }
  return {
    outDir: resolve(outDirOrConfig.outDir),
    isManagedTemp: Boolean(outDirOrConfig.isManagedTemp),
    rootDir: outDirOrConfig.rootDir ? resolve(outDirOrConfig.rootDir) : null,
  };
}

export function assertOwnedPrivateDir(dirPath, { repairPermissions = true } = {}) {
  const st = lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new SpillSecurityError(`Refusing to use non-directory or symlink spill path: ${dirPath}`);
  }
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    const uid = process.getuid();
    if (st.uid !== uid) {
      throw new SpillSecurityError(`Refusing to use spill directory owned by uid ${st.uid} (expected ${uid}): ${dirPath}`);
    }
    if ((st.mode & 0o077) !== 0 && repairPermissions) {
      chmodSync(dirPath, 0o700);
    }
  }
}

function ensureOwnedPrivateDir(dirPath) {
  let exists = false;
  try {
    lstatSync(dirPath);
    exists = true;
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (!exists) {
    try {
      mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }
  }
  assertOwnedPrivateDir(dirPath);
}

// Validate the `raw/` subdirectory before writing or pruning through it: an existing
// symlink (or a path resolving outside the spill directory) must never redirect raw
// writes or raw sibling unlinks outside the spill dir.
function ensureSafeRawDir(baseReal) {
  const rawDir = resolve(baseReal, 'raw');
  let exists = false;
  try {
    const st = lstatSync(rawDir);
    exists = true;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new SpillSecurityError(`Refusing to use non-directory or symlink spill raw path: ${rawDir}`);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (!exists) {
    mkdirSync(rawDir, { recursive: true, mode: 0o700 });
  }
  const st = lstatSync(rawDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new SpillSecurityError(`Refusing to use non-directory or symlink spill raw path: ${rawDir}`);
  }
  let rawReal;
  try {
    rawReal = safeRealpath(rawDir);
  } catch {
    throw new SpillSecurityError(`Refusing to use unresolvable spill raw path: ${rawDir}`);
  }
  if (!isInsideDir(baseReal, rawReal)) {
    throw new SpillSecurityError(`Refusing to use spill raw path outside spill directory: ${rawDir}`);
  }
  return rawReal;
}

function existingSafeRawDir(baseReal) {
  const rawDir = resolve(baseReal, 'raw');
  try {
    const st = lstatSync(rawDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    const rawReal = safeRealpath(rawDir);
    return isInsideDir(baseReal, rawReal) ? rawReal : null;
  } catch {
    return null;
  }
}

export function ensureOutDir(outDirOrConfig) {
  const config = normalizeOutConfig(outDirOrConfig);
  if (config.isManagedTemp) {
    ensureOwnedPrivateDir(config.rootDir);
    ensureOwnedPrivateDir(config.outDir);
  } else {
    mkdirSync(config.outDir, { recursive: true, mode: 0o700 });
  }
  return realpath(config.outDir);
}

export function isInsideDir(baseReal, candidateReal) {
  const base = process.platform === 'win32' ? baseReal.toLowerCase() : baseReal;
  const candidate = process.platform === 'win32' ? candidateReal.toLowerCase() : candidateReal;
  const rel = relative(base, candidate);
  return rel !== ''
    && rel !== '.'
    && rel !== '..'
    && !rel.startsWith(`..${sep}`)
    && !isAbsolute(rel);
}

function isFailedSpillHeader(filePath) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    if (!fstatSync(fd).isFile()) return true;
    const buf = Buffer.allocUnsafe(1024);
    const bytes = readSync(fd, buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytes).toString('utf8');
    return /"ok"\s*:\s*false\b/.test(head);
  } catch {
    return true;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

const CROSS_CWD_DIR_RE = /^[0-9a-f]{12}$/;

// The user-wide spill root that holds one 12-hex cwd-hash directory per working directory. Explicit
// CODEMODE_OUT_DIR/CODEMODE_SPILL_DIR overrides never widen this root; they only define the active
// output directory. Returns null when the managed root cannot be derived.
function defaultSpillRootDir(config) {
  if (config.isManagedTemp && config.rootDir) return config.rootDir;
  try {
    const clearedEnv = { ...process.env, CODEMODE_OUT_DIR: '', CODEMODE_SPILL_DIR: '' };
    const base = resolveOutDirConfig(clearedEnv, process.cwd(), null, process.platform);
    return base.isManagedTemp && base.rootDir ? base.rootDir : null;
  } catch {
    return null;
  }
}

// Cross-cwd read: an absolute path to an existing spill file inside the same user's spill root
// (<root>/<12-hex cwd hash>/<name matching SPILL_FILENAME_RE>) is readable even when the active
// CODEMODE_OUT_DIR belongs to a different working directory. Relative paths, other directories,
// symlink redirections and non-spill filenames keep failing closed.
function resolveCrossCwdSpillTarget(config, nameOrPath, realpathFn, lstatFn) {
  const raw = String(nameOrPath);
  if (!isAbsolute(raw)) return null;
  const lexical = resolve(raw);
  const lexicalDir = dirname(lexical);
  const lexicalName = basename(lexical);
  if (!SPILL_FILENAME_RE.test(lexicalName)) return null;
  if (!CROSS_CWD_DIR_RE.test(basename(lexicalDir))) return null;
  const rootDir = defaultSpillRootDir(config);
  if (!rootDir) return null;
  // Managed directories are accepted only when lstat sees a real directory owned by this user with
  // no group/other bits. A read never repairs permissions, so a permissive directory is rejected
  // instead of being chmodded, and a symlinked root or hash directory is never followed.
  const isPrivateOwnedDir = (st) => {
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (process.platform === 'win32' || typeof process.getuid !== 'function') return true;
    return st.uid === process.getuid() && (st.mode & 0o077) === 0;
  };
  const fold = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
  let rootReal;
  let dirReal;
  let fileReal;
  try {
    if (!isPrivateOwnedDir(lstatFn(rootDir))) return null;
    rootReal = realpathFn(rootDir);
    // The root itself must not be redirected through a symlinked root path either.
    if (fold(rootReal) !== fold(resolve(rootDir))) return null;
    dirReal = realpathFn(lexicalDir);
    fileReal = realpathFn(lexical);
  } catch {
    return null;
  }
  if (!isInsideDir(rootReal, dirReal)) return null;
  // The spill directory must be a direct child of the user spill root, and the file must live
  // directly inside it under its own name (a symlink or reparse point would break either check).
  if (fold(dirname(dirReal)) !== fold(rootReal)) return null;
  if (fold(dirname(fileReal)) !== fold(dirReal)) return null;
  if (fold(basename(fileReal)) !== fold(lexicalName)) return null;
  try {
    if (!isPrivateOwnedDir(lstatFn(dirReal))) return null;
    if (!lstatFn(fileReal).isFile()) return null;
  } catch {
    return null;
  }
  return fileReal;
}

export function resolveSpillTarget(outDirOrConfig, nameOrPath, { realpathFn = realpath, lstatFn = lstatSync } = {}) {
  const config = normalizeOutConfig(outDirOrConfig);
  const outDirHint = `spill.read path must stay inside CODEMODE_OUT_DIR (${config.outDir}); set CODEMODE_OUT_DIR to read spills generated from another working directory, or pass the absolute spill.path of an existing spill under the user spill root (mcp-code-mode/spills/<12-hex cwd hash>/<spill>.json)`;

  if (!existsSync(config.outDir)) {
    if (nameOrPath) {
      const cross = resolveCrossCwdSpillTarget(config, nameOrPath, realpathFn, lstatFn);
      if (cross) return cross;
      const baseLexical = resolve(config.outDir);
      const lexical = isAbsolute(String(nameOrPath))
        ? resolve(String(nameOrPath))
        : resolve(baseLexical, String(nameOrPath));
      if (!isInsideDir(baseLexical, lexical)) {
        throw spillOutsideError(outDirHint);
      }
    }
    throw new Error(
      `no spill files found in output directory ${config.outDir} (outputs only spill when truncated or with --always-spill)`,
    );
  }

  if (config.isManagedTemp) {
    assertOwnedPrivateDir(config.rootDir);
    assertOwnedPrivateDir(config.outDir);
  }

  let baseReal;
  try {
    baseReal = realpath(config.outDir);
  } catch (err) {
    if ((err?.code === 'ENOENT' || err?.code === 'ENOTDIR') && !nameOrPath) {
      throw new Error(
        `no spill files found in output directory ${config.outDir} (outputs only spill when truncated or with --always-spill)`,
      );
    }
    throw err;
  }

  if (!nameOrPath) {
    let entries;
    try {
      entries = readdirSync(baseReal);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        throw new Error(
          `no spill files found in output directory ${config.outDir} (outputs only spill when truncated or with --always-spill)`,
        );
      }
      throw err;
    }
    const files = [];
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      try {
        const real = realpath(resolve(baseReal, entry));
        if (!isInsideDir(baseReal, real)) continue;
        const st = lstatSync(real);
        if (!st.isFile()) continue;
        files.push({ name: entry, path: real, mtime: st.mtimeMs });
      } catch {
        continue;
      }
    }
    files.sort((a, b) => (b.mtime - a.mtime) || (b.name > a.name ? 1 : b.name < a.name ? -1 : 0));
    if (files.length === 0) {
      throw new Error(
        `no spill files found in output directory ${config.outDir} (outputs only spill when truncated or with --always-spill)`,
      );
    }
    for (const file of files) {
      if (!isFailedSpillHeader(file.path)) return file.path;
    }
    return files[0].path;
  }

  const baseLexical = resolve(config.outDir);
  const lexical = isAbsolute(String(nameOrPath))
    ? resolve(String(nameOrPath))
    : resolve(baseLexical, String(nameOrPath));
  if (!isInsideDir(baseLexical, lexical) && !isInsideDir(baseReal, lexical)) {
    const cross = resolveCrossCwdSpillTarget(config, nameOrPath, realpathFn, lstatFn);
    if (cross) return cross;
    throw spillOutsideError(outDirHint);
  }
  let real;
  try {
    real = realpathFn(lexical);
  } catch (err) {
    // Fail closed with the containment contract message when a symlink cannot be resolved
    // (e.g. Windows sandbox realpath UNKNOWN/EACCES/EPERM or dangling symlink escape).
    let isSymlink = false;
    try {
      isSymlink = lstatFn(lexical).isSymbolicLink();
    } catch {
      isSymlink = false;
    }
    if (isSymlink) {
      throw spillOutsideError(outDirHint);
    }
    throw err;
  }
  if (!isInsideDir(baseReal, real)) {
    throw spillOutsideError(outDirHint);
  }
  if (!lstatFn(real).isFile()) {
    throw new Error('spill.read target must be a regular file');
  }
  return real;
}

function parseSpillProgram(name) {
  const match = SPILL_FILENAME_RE.exec(name);
  return match ? name.slice(0, match.index) : name.replace(/\.json$/i, '');
}

export function listSpills(outDirOrConfig, { limit, sinceMs } = {}) {
  if (limit !== undefined && limit !== null) {
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) {
      throw new TypeError('spill.list({ limit }) expects a positive integer');
    }
  }
  if (sinceMs !== undefined && sinceMs !== null) {
    if (typeof sinceMs !== 'number' || !Number.isFinite(sinceMs)) {
      throw new TypeError('spill.list({ sinceMs }) expects a finite number (epoch ms)');
    }
  }

  const config = normalizeOutConfig(outDirOrConfig);
  if (!existsSync(config.outDir)) return [];
  if (config.isManagedTemp) {
    // Listing spills is a read path: validate ownership without repairing permissions.
    assertOwnedPrivateDir(config.rootDir, { repairPermissions: false });
    assertOwnedPrivateDir(config.outDir, { repairPermissions: false });
  }

  let baseReal;
  let entries;
  try {
    baseReal = realpath(config.outDir);
    entries = readdirSync(baseReal);
  } catch {
    return [];
  }

  const files = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json') || entry.startsWith('.tmp.')) continue;
    try {
      const candidate = resolve(baseReal, entry);
      const lst = lstatSync(candidate);
      if (lst.isSymbolicLink() || !lst.isFile()) continue;
      const real = realpath(candidate);
      if (!isInsideDir(baseReal, real)) continue;
      if (sinceMs !== undefined && sinceMs !== null && lst.mtimeMs < sinceMs) continue;
      files.push({
        name: entry,
        path: real,
        bytes: lst.size,
        mtimeMs: lst.mtimeMs,
        program: parseSpillProgram(entry),
      });
    } catch {
      continue;
    }
  }

  files.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (b.name > a.name ? 1 : b.name < a.name ? -1 : 0));
  return limit !== undefined && limit !== null ? files.slice(0, limit) : files;
}

export function listRecentSpillSiblings(
  outDirOrConfig,
  excludeBasename,
  { windowMs = 10_000, limit = 3, now = Date.now() } = {},
) {
  const config = normalizeOutConfig(outDirOrConfig);
  if (!existsSync(config.outDir)) return [];
  let baseReal;
  let entries;
  try {
    baseReal = realpath(config.outDir);
    entries = readdirSync(baseReal);
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json') || entry.startsWith('.tmp.')) continue;
    if (excludeBasename && samePath(entry, excludeBasename)) continue;
    try {
      const candidate = resolve(baseReal, entry);
      const lst = lstatSync(candidate);
      if (lst.isSymbolicLink() || !lst.isFile()) continue;
      const real = realpath(candidate);
      if (!isInsideDir(baseReal, real)) continue;
      if (windowMs > 0 && (now - lst.mtimeMs) > windowMs) continue;
      files.push({ name: entry, mtime: lst.mtimeMs });
    } catch {
      continue;
    }
  }
  files.sort((a, b) => (b.mtime - a.mtime) || (b.name > a.name ? 1 : b.name < a.name ? -1 : 0));
  return files.slice(0, Math.max(0, limit)).map((f) => f.name);
}

function samePath(a, b) {
  if (!a || !b) return false;
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export const DEFAULT_SPILL_SAVE_MAX_BYTES = 8 * 1024 * 1024;

export function parseSpillSaveMaxBytes(raw = process.env.CODEMODE_SPILL_SAVE_MAX_BYTES) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_SPILL_SAVE_MAX_BYTES;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_SPILL_SAVE_MAX_BYTES;
}

export function sanitizeSpillLabel(label) {
  if (label === undefined || label === null) return 'save';
  if (typeof label !== 'string') throw new TypeError('spill.save: label must be a string');
  const clean = label.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 48).replace(/[-.]+$/g, '');
  return clean || 'save';
}

// Writes one program-chosen artifact into the spill directory with the same naming,
// 0600 atomic write and retention as run spills, so spill.read/grep/list and pruning
// treat it like any other spill. Synchronous on purpose: the QuickJS bridge is sync.
// When `rawText` is provided, a line-oriented sibling file is written under `<outDir>/raw/`
// with mode 0600 so line-based readers can inspect multi-line logs/JSON without escaping.
export function writeSpillArtifact(outDirOrConfig, { label, text, buildText, rawText, rawExt = 'txt', maxBytes = parseSpillSaveMaxBytes(), now = new Date() } = {}) {
  const hasRaw = typeof rawText === 'string';
  const safeRawExt = rawExt === 'json' ? 'json' : 'txt';
  if (hasRaw) {
    const rawBytes = Buffer.byteLength(rawText, 'utf8');
    if (rawBytes > maxBytes) {
      throw new RangeError(`spill.save: raw payload is ${rawBytes} bytes, over the ${maxBytes}-byte limit (CODEMODE_SPILL_SAVE_MAX_BYTES)`);
    }
  }
  const initialText = typeof buildText === 'function' ? buildText(null) : text;
  const initialBytes = Buffer.byteLength(initialText, 'utf8');
  if (initialBytes > maxBytes) {
    throw new RangeError(`spill.save: payload is ${initialBytes} bytes, over the ${maxBytes}-byte limit (CODEMODE_SPILL_SAVE_MAX_BYTES)`);
  }
  const config = normalizeOutConfig(outDirOrConfig);
  const realOutDir = ensureOutDir(config);
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const stem = `save-${label}-${stamp}-${process.pid}-${randomBytes(4).toString('hex')}`;
  const name = `${stem}.json`;
  const outPath = resolve(realOutDir, name);
  const tmpPath = resolve(realOutDir, `.tmp.${process.pid}.${randomBytes(6).toString('hex')}`);
  let rawPath = null;
  let rawTmpPath = null;
  let rawCreated = false;
  let finalText = initialText;
  let bytes = initialBytes;
  try {
    if (hasRaw) {
      const rawDir = resolve(realOutDir, 'raw');
      let rawBase;
      if (config.isManagedTemp) {
        ensureOwnedPrivateDir(rawDir);
        rawBase = safeRealpath(rawDir);
        if (!isInsideDir(realOutDir, rawBase)) {
          throw new SpillSecurityError(`Refusing to use spill raw path outside spill directory: ${rawDir}`);
        }
      } else {
        rawBase = ensureSafeRawDir(realOutDir);
      }
      rawPath = resolve(rawBase, `${stem}.${safeRawExt}`);
      if (typeof buildText === 'function') {
        finalText = buildText(rawPath);
        bytes = Buffer.byteLength(finalText, 'utf8');
        if (bytes > maxBytes) {
          throw new RangeError(`spill.save: payload is ${bytes} bytes, over the ${maxBytes}-byte limit (CODEMODE_SPILL_SAVE_MAX_BYTES)`);
        }
      }
      rawTmpPath = resolve(rawBase, `.tmp.${process.pid}.${randomBytes(6).toString('hex')}`);
      writeFileSync(rawTmpPath, rawText, { mode: 0o600, flag: 'wx' });
      renameSync(rawTmpPath, rawPath);
      rawTmpPath = null;
      rawCreated = true;
    }
    writeFileSync(tmpPath, finalText, { mode: 0o600, flag: 'wx' });
    renameSync(tmpPath, outPath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch {}
    if (rawTmpPath) { try { unlinkSync(rawTmpPath); } catch {} }
    if (rawCreated && rawPath) { try { unlinkSync(rawPath); } catch {} }
    throw err;
  }
  try {
    pruneSpillDir(config, { keepPath: outPath });
  } catch {
    // Best-effort retention cleanup; never fail a completed save.
  }
  return { path: outPath, name, bytes, ...(rawPath ? { rawPath } : {}) };
}

// Streaming variant of writeSpillArtifact for bounded-memory writers such as mcp-batch.
// Opens a private 0600 temp file exclusively, flushes chunks synchronously, and renames
// atomically on finish() (or unlinks on abort()).
export function createSpillStreamWriter(outDirOrConfig, { label, maxBytes = parseSpillSaveMaxBytes(), now = new Date(), heartbeatMs = STREAM_HEARTBEAT_MS } = {}) {
  const config = normalizeOutConfig(outDirOrConfig);
  const realOutDir = ensureOutDir(config);
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const name = `save-${label}-${stamp}-${process.pid}-${randomBytes(4).toString('hex')}.json`;
  const outPath = resolve(realOutDir, name);
  const tmpPath = resolve(realOutDir, `.tmp.${process.pid}.${randomBytes(6).toString('hex')}`);
  const fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  let bytes = 0;
  let closed = false;
  // A streaming writer can wait minutes between chunks (mcp-batch across upstream tool calls).
  // Refresh the temp file's mtime on a heartbeat so the orphan sweep (pruneSpillDir, 60 s idle)
  // never unlinks a file a live writer still owns; the pid probe in pruneSpillDir is the
  // fallback when a refresh fails, and failures stay observable instead of vanishing silently.
  let heartbeat = null;
  let heartbeatErrors = 0;
  const stopHeartbeat = () => {
    if (!heartbeat) return;
    clearInterval(heartbeat);
    heartbeat = null;
  };
  if (heartbeatMs > 0) {
    heartbeat = setInterval(() => {
      const at = new Date();
      try { futimesSync(fd, at, at); return; } catch { /* fall through to the path-based touch */ }
      try { utimesSync(tmpPath, at, at); } catch { heartbeatErrors += 1; }
    }, heartbeatMs);
    heartbeat.unref?.();
  }

  const closeQuietly = () => {
    if (closed) return;
    closed = true;
    stopHeartbeat();
    try { closeSync(fd); } catch {}
  };

  const abort = () => {
    if (closed) return;
    closeQuietly();
    try { unlinkSync(tmpPath); } catch {}
  };

  return {
    write(chunk) {
      if (closed) throw new Error('spill stream writer is already closed');
      const buf = Buffer.from(String(chunk), 'utf8');
      if (bytes + buf.length > maxBytes) {
        abort();
        throw new RangeError(`spill.save: payload is ${bytes + buf.length} bytes, over the ${maxBytes}-byte limit (CODEMODE_SPILL_SAVE_MAX_BYTES)`);
      }
      let offset = 0;
      while (offset < buf.length) {
        offset += writeSync(fd, buf, offset, buf.length - offset);
      }
      bytes += buf.length;
    },
    finish() {
      if (closed) throw new Error('spill stream writer is already closed');
      closeQuietly();
      try {
        renameSync(tmpPath, outPath);
      } catch (err) {
        try { unlinkSync(tmpPath); } catch {}
        throw err;
      }
      try {
        pruneSpillDir(config, { keepPath: outPath });
      } catch {
        // Best-effort retention cleanup; never fail a completed save.
      }
      return { path: outPath, name, bytes };
    },
    abort,
    bytes: () => bytes,
    heartbeatErrors: () => heartbeatErrors,
    maxBytes,
  };
}

export function pruneSpillDir(outDirOrConfig, { maxFiles, ttlMs, minAgeMs, hardMaxFiles, now = Date.now(), keepPath } = {}) {
  const limit = maxFiles === undefined ? parseSpillMaxFiles() : parseSpillMaxFiles(maxFiles);
  const ttl = ttlMs === undefined ? parseSpillTtlMs() : parseSpillTtlMs(ttlMs);
  const minAge = minAgeMs === undefined ? parseSpillMinAgeMs() : parseSpillMinAgeMs(minAgeMs);
  const parsedHard = hardMaxFiles !== undefined
    ? parseSpillMaxFiles(hardMaxFiles)
    : (limit > 0 ? Math.max(limit * 4, 200) : 0);
  const hardLimit = limit > 0 && parsedHard > 0 ? Math.max(parsedHard, limit) : parsedHard;
  if (limit === 0 && ttl === 0 && hardLimit === 0) return { removed: 0 };

  const config = normalizeOutConfig(outDirOrConfig);
  if (!existsSync(config.outDir)) return { removed: 0 };
  if (config.isManagedTemp) {
    assertOwnedPrivateDir(config.rootDir);
    assertOwnedPrivateDir(config.outDir);
  }

  let baseReal;
  try {
    baseReal = realpath(config.outDir);
  } catch {
    return { removed: 0 };
  }

  let keepReal = null;
  if (keepPath) {
    try {
      keepReal = realpath(keepPath);
    } catch {
      keepReal = resolve(keepPath);
    }
  }

  let entries;
  try {
    entries = readdirSync(baseReal);
  } catch {
    return { removed: 0 };
  }

  const rawBase = existingSafeRawDir(baseReal);

  const TMP_ORPHAN_AGE_MS = 60_000;
  // Hard bound: a live-looking owner pid (or a heartbeat that could not run) must not exempt a
  // leftover temp from retention forever.
  const TMP_ORPHAN_MAX_AGE_MS = 60 * 60_000;
  const files = [];
  for (const entry of entries) {
    if (TMP_ORPHAN_RE.test(entry)) {
      const tmpCandidate = resolve(baseReal, entry);
      if (!isInsideDir(baseReal, tmpCandidate)) continue;
      try {
        const st = lstatSync(tmpCandidate);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const ageMs = now - st.mtimeMs;
        if (ageMs <= TMP_ORPHAN_AGE_MS) continue;
        // A live streaming writer keeps its mtime fresh on a heartbeat and, as a fallback, owns
        // a live pid: both postpone pruning, but only up to the hard bound above.
        const ownerPid = Number(entry.split('.')[2]);
        if (ageMs <= TMP_ORPHAN_MAX_AGE_MS && isWriterPidAlive(ownerPid)) continue;
        unlinkSync(tmpCandidate);
      } catch {
        // Best-effort cleanup of stale orphaned atomic-write temps.
      }
      continue;
    }
    if (!SPILL_FILENAME_RE.test(entry)) continue;
    const candidate = resolve(baseReal, entry);
    if (!isInsideDir(baseReal, candidate)) continue;
    try {
      const st = lstatSync(candidate);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      files.push({ name: entry, path: candidate, mtime: st.mtimeMs });
    } catch {
      continue;
    }
  }

  files.sort((a, b) => (b.mtime - a.mtime) || (b.name > a.name ? 1 : b.name < a.name ? -1 : 0));

  const hasKeep = keepReal !== null && files.some((file) => samePath(file.path, keepReal));
  let kept = hasKeep ? 1 : 0;
  let removed = 0;
  for (const file of files) {
    if (samePath(file.path, keepReal)) {
      continue;
    }
    const expired = ttl > 0 && (now - file.mtime) > ttl;
    const overLimit = limit > 0 && kept >= limit;
    const overHardLimit = hardLimit > 0 && kept >= hardLimit;
    const eligibleForCountEviction = minAge === 0 || (now - file.mtime) >= minAge;
    if (expired || ((overHardLimit || overLimit) && eligibleForCountEviction)) {
      try {
        unlinkSync(file.path);
        removed += 1;
        if (rawBase && file.name.startsWith('save-') && file.name.endsWith('.json')) {
          const stem = file.name.slice(0, -5);
          for (const ext of ['txt', 'json']) {
            try { unlinkSync(resolve(rawBase, `${stem}.${ext}`)); } catch { /* ignore */ }
          }
        }
      } catch {
        // Ignore concurrent removal or transient unlink failures.
      }
    } else {
      kept += 1;
    }
  }

  return { removed };
}

// A spill search reads and ranks the file synchronously like spill.read/grep (same helper contract,
// including the QuickJS sync bridge; the spill helper API is synchronous by design). Cap the input
// at 4 MiB (~130 ms worst case on a laptop) so a long-lived --serve-mcp/--http process never blocks
// the event loop or allocates unbounded memory on an enormous artifact; larger spills must be
// narrowed with spill.grep or split with spill.save. Offsets in the returned matches are UTF-16
// string indices (String.prototype.slice units) of the decoded UTF-8 text.
export const MAX_SEARCH_SPILL_BYTES = 4 * 1024 * 1024;

// Decodes UTF-8 without fabricating a trailing U+FFFD: a complete sequence is decoded normally,
// while an incomplete trailing multibyte sequence (file grew or shrank mid-read) stays buffered and
// is dropped, so offsets always point into the decoded prefix.
function decodeUtf8Bounded(bytes) {
  return new TextDecoder('utf-8').decode(bytes, { stream: true });
}

// BM25-ranked search over one spill file. Same containment/redaction-free contract as grepSpill:
// the caller supplies a name/path or the latest spill is resolved by resolveSpillTarget (unchanged:
// it rejects anything outside the spill directory and symlink escapes, exactly as spill.read/grep),
// and the file itself is never modified.
export function searchSpill(outDirOrConfig, { query, name, path, limit, offset = 0, maxLimit, onImplicitRead } = {}) {
  if (typeof query !== 'string' || query.trim().length === 0) {
    throw new TypeError('spill.search expects a non-empty string query');
  }
  if (name !== undefined && name !== null && path !== undefined && path !== null) {
    throw new TypeError('spill.search: pass either name or path, not both');
  }
  if (limit !== undefined && limit !== null && (!Number.isInteger(limit) || limit < 1)) {
    throw new TypeError('spill.search expects a positive integer limit');
  }
  if (offset !== undefined && offset !== null && (!Number.isInteger(offset) || offset < 0)) {
    throw new TypeError('spill.search expects a non-negative integer offset');
  }
  const targetArg = name ?? path;
  const target = resolveSpillTarget(outDirOrConfig, targetArg);
  const result = searchSpillFile(target, query, { limit, offset: offset ?? 0, maxLimit });
  // Record the implicit read only after the spill was actually opened, bracketed and ranked.
  // null/undefined/'' all resolve to the latest spill, so all of them count as implicit here.
  const isImplicit = targetArg === undefined || targetArg === null || targetArg === '';
  if (isImplicit && typeof onImplicitRead === 'function') {
    onImplicitRead({ path: target, name: basename(target), op: 'search' });
  }
  return result;
}

// Bounded single-open read: one fd for fstat + read (no TOCTOU growth window), regular files only
// (a FIFO or device would make readSync block the event loop), and never more than the cap.
function searchSpillFile(target, query, { limit, offset = 0, maxLimit } = {}) {
  const safeOffset = offset ?? 0;
  const fd = openSync(target, 'r');
  let text;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error('spill.search: spill path is not a regular file');
    }
    if (st.size > MAX_SEARCH_SPILL_BYTES) {
      throw new RangeError(`spill.search: spill file is ${st.size} bytes, over the ${MAX_SEARCH_SPILL_BYTES}-byte search limit`);
    }
    const cap = MAX_SEARCH_SPILL_BYTES + 1;
    const buf = Buffer.allocUnsafe(Math.min(st.size + 1, cap));
    let total = 0;
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, total);
      if (n <= 0) break;
      total += n;
    }
    if (total > MAX_SEARCH_SPILL_BYTES) {
      throw new RangeError(`spill.search: spill file exceeds the ${MAX_SEARCH_SPILL_BYTES}-byte search limit`);
    }
    if (total < st.size) {
      throw new Error('spill.search: spill file changed while being read');
    }
    text = decodeUtf8Bounded(buf.subarray(0, total));
  } finally {
    closeSync(fd);
  }
  const cappedMax = Number.isInteger(maxLimit) && maxLimit > 0 ? maxLimit : MAX_SEARCH_LIMIT;
  const effectiveLimit = limit === undefined || limit === null
    ? DEFAULT_SEARCH_LIMIT
    : Math.min(limit, cappedMax);
  return searchSpillText(text, query, { limit: effectiveLimit, offset: safeOffset, maxLimit: cappedMax });
}
