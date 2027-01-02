// Local daemon for warm CLI start: one NDJSON request per connection over a Unix
// domain socket (POSIX) or a named pipe (Windows). Authentication is a random token
// stored in a 0600 file next to the socket; the socket directory is 0700.
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const DAEMON_PROTOCOL_VERSION = 1;
export const DAEMON_MAX_REQUEST_BYTES = 1024 * 1024;
export const DAEMON_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
export const DAEMON_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
export const DAEMON_MAX_QUEUE = 16;
export const DAEMON_MAX_ENV_BYTES = 131072;
export const DAEMON_CONNECTION_TIMEOUT_MS = 30000;
export const DAEMON_SHUTDOWN_WAIT_MS = 5000;
export const DAEMON_DEFAULT_IDLE_MS = 300000;
export const DAEMON_TOKEN_BYTES = 32;
export const DAEMON_SOCKET_ENV = 'CODEMODE_DAEMON_SOCKET';
export const DAEMON_DEFAULT_TIMEOUT_MS = 15000;
export const DAEMON_DEFAULT_CONNECT_TIMEOUT_MS = 5000;
export const DAEMON_STARTUP_LOCK_TIMEOUT_MS = 5000;
export const DAEMON_STARTUP_LOCK_STALE_MS = 15000;

export const DAEMON_CODES = Object.freeze({
  UNAUTHORIZED: 'DAEMON_UNAUTHORIZED',
  BAD_REQUEST: 'DAEMON_BAD_REQUEST',
  BUSY: 'DAEMON_BUSY',
  FORWARD_REJECTED: 'DAEMON_FORWARD_REJECTED',
  NOT_RUNNING: 'DAEMON_NOT_RUNNING',
  ALREADY_RUNNING: 'DAEMON_ALREADY_RUNNING',
  BAD_DIR: 'DAEMON_BAD_DIR',
  BAD_PATH: 'DAEMON_BAD_PATH',
  TIMEOUT: 'DAEMON_TIMEOUT',
  CLIENT_ERROR: 'DAEMON_CLIENT_ERROR',
});

// Subcommands that must never run inside the daemon: they nest a server, touch the
// user's environment, or would block the single job runner.
export const DAEMON_FORBIDDEN_FORWARD = Object.freeze([
  'daemon', '--serve-mcp', '--http', 'hook-eval', 'print-hook',
  'init', 'setup', 'migrate', 'install-skill', '--plugin-dir', '--stdin',
]);

function hasPluginDirEnv(env) {
  if (!env || typeof env !== 'object') return null;
  for (const key of ['CODEMODE_PLUGIN_DIR', 'MCP_CODE_MODE_PLUGIN_DIRS']) {
    if (typeof env[key] === 'string' && env[key].trim().length > 0) return key;
  }
  return null;
}

const DAEMON_FORBIDDEN_COMMANDS = new Set([
  'daemon', 'hook-eval', 'print-hook', 'init', 'setup', 'migrate', 'install-skill',
]);

// Fallback server-side validator used when the caller does not pass a parser-backed validateArgv.
function defaultValidateDaemonArgv(argv, env) {
  const blockedEnv = hasPluginDirEnv(env);
  if (blockedEnv) return blockedEnv;
  const stop = argv.indexOf('--');
  const head = stop === -1 ? argv : argv.slice(0, stop);
  for (const token of head) {
    if (token === '-') return '-';
    if (!token.startsWith('--')) continue;
    const name = token.slice(2).split('=')[0];
    if (name === 'serve-mcp' || name === 'http' || name === 'plugin-dir' || name === 'stdin') {
      return `--${name}`;
    }
  }
  const firstPositional = head.find((token) => !token.startsWith('-'));
  if (firstPositional && DAEMON_FORBIDDEN_COMMANDS.has(firstPositional)) return firstPositional;
  return null;
}

export function daemonError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// ---------------------------------------------------------------------------
// Paths and filesystem guards
// ---------------------------------------------------------------------------

function userKey(env, platform) {
  if (platform !== 'win32' && typeof process.getuid === 'function') return String(process.getuid());
  const raw = env.USERNAME || env.USER || 'user';
  return String(raw).replace(/[^A-Za-z0-9_.-]/g, '_') || 'user';
}

export function isPipePath(socketPath, platform = process.platform) {
  return platform === 'win32' || /^\\\\\.\\pipe\\/i.test(String(socketPath));
}

export function defaultDaemonDir({ env = process.env, tmpdir = os.tmpdir(), platform = process.platform } = {}) {
  return path.join(tmpdir, `mcp-code-mode-daemon-${userKey(env, platform)}`);
}

export function defaultDaemonSocketPath({ env = process.env, tmpdir = os.tmpdir(), platform = process.platform } = {}) {
  const dir = defaultDaemonDir({ env, tmpdir, platform });
  const socketFile = path.join(dir, 'daemon.sock');
  if (platform === 'win32') {
    const hash = crypto.createHash('sha256').update(socketFile).digest('hex').slice(0, 16);
    return `\\\\.\\pipe\\mcp-code-mode-daemon-${hash}`;
  }
  return socketFile;
}

function pipeNameFor(socketPath) {
  const hash = crypto.createHash('sha256').update(String(socketPath)).digest('hex').slice(0, 16);
  return `\\\\.\\pipe\\mcp-code-mode-daemon-${hash}`;
}

export function resolveDaemonPaths({ socketPath = null, env = process.env, tmpdir = os.tmpdir(), platform = process.platform } = {}) {
  const fromEnv = env && typeof env[DAEMON_SOCKET_ENV] === 'string' ? env[DAEMON_SOCKET_ENV].trim() : '';
  const rawExplicit = typeof socketPath === 'string' && socketPath.trim() ? socketPath.trim() : (fromEnv || null);
  // Canonicalize filesystem paths so start / stop / status / --daemon and the Windows pipe
  // name derived from the path all agree regardless of the caller's cwd.
  const explicit = rawExplicit && !/^\\\\\.\\pipe\\/i.test(rawExplicit) ? path.resolve(rawExplicit) : rawExplicit;
  const baseDir = defaultDaemonDir({ env, tmpdir, platform });
  let endpoint;
  let dir;
  if (platform === 'win32') {
    if (explicit && /^\\\\\.\\pipe\\/i.test(explicit)) {
      endpoint = explicit;
      dir = baseDir;
    } else if (explicit) {
      // Windows cannot listen on a filesystem path: map it to a stable pipe name
      // and keep the token directory next to the requested path.
      endpoint = pipeNameFor(explicit);
      dir = path.dirname(explicit);
    } else {
      endpoint = defaultDaemonSocketPath({ env, tmpdir, platform });
      dir = baseDir;
    }
  } else if (explicit && /^\\\\\.\\pipe\\/i.test(explicit)) {
    endpoint = explicit;
    dir = baseDir;
  } else {
    endpoint = explicit || defaultDaemonSocketPath({ env, tmpdir, platform });
    dir = path.dirname(endpoint);
  }
  const pipe = isPipePath(endpoint, platform);
  const normalizedEndpoint = pipe ? endpoint.toLowerCase() : path.resolve(endpoint);
  const tokenHash = crypto.createHash('sha256').update(normalizedEndpoint).digest('hex').slice(0, 16);
  return {
    socket: endpoint,
    requested: explicit,
    dir,
    isPipe: pipe,
    tokenFile: path.join(dir, `daemon-${tokenHash}.token`),
  };
}

export function ensureDaemonDir(dir, platform = process.platform) {
  let st = null;
  try {
    st = fs.lstatSync(dir);
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e;
  }
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw daemonError(DAEMON_CODES.BAD_DIR, `daemon directory is not a real directory: ${dir}`);
    }
    if (platform !== 'win32' && typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw daemonError(DAEMON_CODES.BAD_DIR, `daemon directory is owned by uid ${st.uid}, expected ${process.getuid()}: ${dir}`);
    }
    if (platform !== 'win32' && (st.mode & 0o077) !== 0) {
      throw daemonError(DAEMON_CODES.BAD_DIR, `daemon directory must be 0700: ${dir} (is ${(st.mode & 0o777).toString(8)})`);
    }
    return;
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (platform !== 'win32') fs.chmodSync(dir, 0o700);
}

function sameFileIdentity(a, b) {
  if (!a || !b) return false;
  const devA = typeof a.dev === 'bigint' ? a.dev : BigInt(Math.trunc(a.dev ?? 0));
  const devB = typeof b.dev === 'bigint' ? b.dev : BigInt(Math.trunc(b.dev ?? 0));
  if (devA !== devB) return false;
  const inoA = typeof a.ino === 'bigint' ? a.ino : BigInt(Math.trunc(a.ino ?? 0));
  const inoB = typeof b.ino === 'bigint' ? b.ino : BigInt(Math.trunc(b.ino ?? 0));
  if (inoA !== 0n && inoB !== 0n) return inoA === inoB;
  const mA = typeof a.mtimeNs === 'bigint' ? a.mtimeNs : BigInt(Math.trunc((a.mtimeMs ?? 0) * 1e6));
  const mB = typeof b.mtimeNs === 'bigint' ? b.mtimeNs : BigInt(Math.trunc((b.mtimeMs ?? 0) * 1e6));
  const sA = typeof a.size === 'bigint' ? a.size : BigInt(Math.trunc(a.size ?? 0));
  const sB = typeof b.size === 'bigint' ? b.size : BigInt(Math.trunc(b.size ?? 0));
  return mA === mB && sA === sB;
}

// Idempotent, best-effort removal of the socket file and the token file (never a pipe).
// When expected identity stats or token content are supplied, refuses to unlink replacements.
export function removeDaemonFiles({
  socketPath,
  tokenFile,
  expectedToken = null,
  expectedTokenStat = null,
  expectedSocketStat = null,
  platform = process.platform,
} = {}) {
  if (socketPath && !isPipePath(socketPath, platform)) {
    try {
      const st = fs.lstatSync(socketPath, { bigint: true });
      if (st.isSocket() && (!expectedSocketStat || sameFileIdentity(st, expectedSocketStat))) {
        fs.unlinkSync(socketPath);
      }
    } catch { /* already gone or replaced */ }
  }
  if (tokenFile) {
    try {
      const st = fs.lstatSync(tokenFile, { bigint: true });
      if (st.isSymbolicLink() || !st.isFile()) return;
      if (expectedTokenStat && !sameFileIdentity(st, expectedTokenStat)) return;
      if (typeof expectedToken === 'string' && expectedToken.length > 0) {
        const openFlags = fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);
        let fd = null;
        let current = '';
        let fdStat = null;
        try {
          fd = fs.openSync(tokenFile, openFlags);
          fdStat = fs.fstatSync(fd, { bigint: true });
          if (!fdStat.isFile() || !sameFileIdentity(fdStat, st)) return;
          if (expectedTokenStat && !sameFileIdentity(fdStat, expectedTokenStat)) return;
          current = fs.readFileSync(fd, 'utf8').trim();
        } finally {
          // Always close the handle before unlinkSync (mandatory on Windows).
          if (fd !== null) {
            try { fs.closeSync(fd); } catch { /* ignore */ }
          }
        }
        if (!tokensEqual(current, expectedToken)) return;
        const after = fs.lstatSync(tokenFile, { bigint: true });
        if (after.isSymbolicLink() || !after.isFile() || !sameFileIdentity(after, st)) return;
      }
      fs.unlinkSync(tokenFile);
    } catch { /* already gone or replaced */ }
  }
}

export function readDaemonToken(tokenFile, platform = process.platform) {
  let fd = null;
  try {
    const dir = path.dirname(tokenFile);
    const dirStat = fs.lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
    if (platform !== 'win32' && typeof process.getuid === 'function' && dirStat.uid !== process.getuid()) return null;
    if (platform !== 'win32' && (dirStat.mode & 0o077) !== 0) return null;
    const openFlags = fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);
    fd = fs.openSync(tokenFile, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    if (platform !== 'win32' && typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
    if (platform !== 'win32' && (st.mode & 0o077) !== 0) return null;
    const token = fs.readFileSync(fd, 'utf8').trim();
    return token.length > 0 ? token : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function resolveWindowsCurrentPrincipal() {
  try {
    const out = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], {
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const match = out.match(/S-1-\d+(?:-\d+)+/);
    if (match) return `*${match[0]}`;
  } catch {
    /* fall back to username below */
  }
  return os.userInfo().username;
}

function restrictWindowsTokenAcl(tokenFile) {
  const principal = resolveWindowsCurrentPrincipal();
  try {
    execFileSync('icacls', [tokenFile, '/inheritance:r', '/grant:r', `${principal}:(F)`], {
      windowsHide: true,
      stdio: 'pipe',
    });
  } catch (e) {
    const stderr = e && e.stderr ? Buffer.from(e.stderr).toString('utf8').trim() : '';
    const detail = stderr || (e instanceof Error ? e.message : String(e));
    try { fs.unlinkSync(tokenFile); } catch { /* best effort */ }
    throw daemonError(DAEMON_CODES.BAD_PATH, `failed to restrict Windows ACL on token file ${tokenFile}: ${detail}`);
  }
}

function writeDaemonTokenWithStat(tokenFile, { platform = process.platform } = {}) {
  const token = crypto.randomBytes(DAEMON_TOKEN_BYTES).toString('hex');
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
  let fd = null;
  for (let attempt = 0; attempt < 2 && fd === null; attempt += 1) {
    // Never follow a symlink and never write through a pre-existing entry.
    let existing = null;
    try {
      existing = fs.lstatSync(tokenFile);
    } catch (e) {
      if (!e || e.code !== 'ENOENT') throw e;
    }
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw daemonError(DAEMON_CODES.BAD_PATH, `refusing to replace a token file that is not a regular file: ${tokenFile}`);
      }
      // A leftover regular token file from a crashed run is removed so the new token is always
      // created fresh under O_EXCL, never written through an existing inode.
      try { fs.unlinkSync(tokenFile); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
    }
    try {
      fd = fs.openSync(tokenFile, flags, 0o600);
    } catch (e) {
      if (e && e.code === 'EEXIST' && attempt === 0) continue;
      throw e;
    }
  }
  if (fd === null) {
    throw daemonError(DAEMON_CODES.BAD_PATH, `cannot create token file: ${tokenFile}`);
  }
  try {
    fs.writeSync(fd, token);
    try { fs.fsyncSync(fd); } catch { /* best effort on filesystems without fsync */ }
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
  try { fs.chmodSync(tokenFile, 0o600); } catch { /* best effort on filesystems without chmod */ }
  if (platform === 'win32') {
    restrictWindowsTokenAcl(tokenFile);
  }
  let stat = null;
  try {
    stat = fs.lstatSync(tokenFile, { bigint: true });
  } catch {
    stat = null;
  }
  return { token, stat };
}

export function writeDaemonToken(tokenFile, options = {}) {
  return writeDaemonTokenWithStat(tokenFile, options).token;
}

export function tokensEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0) return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// ---------------------------------------------------------------------------
// Output capping
// ---------------------------------------------------------------------------

// Returns the longest prefix of buf that ends on a complete UTF-8 character.
export function trimUtf8Tail(buf) {
  const len = buf.length;
  if (len === 0) return 0;
  const floor = Math.max(0, len - 4);
  for (let i = len - 1; i >= floor; i -= 1) {
    const b = buf[i];
    if ((b & 0xc0) === 0x80) continue;
    let need = 1;
    if ((b & 0x80) === 0) need = 1;
    else if ((b & 0xf8) === 0xf0) need = 4;
    else if ((b & 0xf0) === 0xe0) need = 3;
    else if ((b & 0xe0) === 0xc0) need = 2;
    return (len - i) >= need ? len : i;
  }
  return floor;
}

export function capOutput(text, maxBytes = DAEMON_MAX_OUTPUT_BYTES) {
  if (typeof text !== 'string' || text.length === 0) return { text: '', truncated: false };
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, truncated: false };
  const end = trimUtf8Tail(buf.subarray(0, maxBytes));
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

// Encodes a captured stream buffer or string for NDJSON framing with an explicit encoding.
// Uses 'utf8' only when decode->encode is byte-for-byte identical (handles legitimate U+FFFD
// without misclassifying it as binary); otherwise uses lossless 'base64'.
export function encodeStreamPayload(value, maxBytes = DAEMON_MAX_OUTPUT_BYTES) {
  if (Buffer.isBuffer(value)) {
    const truncated = value.length > maxBytes;
    const full = truncated ? value.subarray(0, maxBytes) : value;
    if (full.length === 0) return { data: '', encoding: 'utf8', truncated };
    const utf8Text = full.toString('utf8');
    if (Buffer.compare(Buffer.from(utf8Text, 'utf8'), full) === 0) {
      return { data: utf8Text, encoding: 'utf8', truncated };
    }
    return { data: full.toString('base64'), encoding: 'base64', truncated };
  }
  const capped = capOutput(value, maxBytes);
  return { data: capped.text, encoding: 'utf8', truncated: capped.truncated };
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export function probeDaemon(socketPath, timeoutMs = 500) {
  return new Promise((resolve) => {
    const socket = net.connect(socketPath);
    let done = false;
    const finish = (alive) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(alive);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

export function daemonRequest({
  socketPath,
  request,
  timeoutMs = DAEMON_DEFAULT_TIMEOUT_MS,
  connectTimeoutMs = DAEMON_DEFAULT_CONNECT_TIMEOUT_MS,
  maxResponseBytes = DAEMON_MAX_RESPONSE_BYTES,
}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    let buf = '';
    let bytes = 0;
    let settled = false;
    let connectTimer = null;
    let jobTimer = null;
    const clearTimers = () => {
      if (connectTimer !== null) { clearTimeout(connectTimer); connectTimer = null; }
      if (jobTimer !== null) { clearTimeout(jobTimer); jobTimer = null; }
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimers();
      socket.destroy();
      fn(value);
    };
    socket.setEncoding('utf8');
    // Separate connect timeout (cleared on 'connect') from wall-clock job wait timeout
    // (never reset by incoming data or empty frames).
    if (connectTimeoutMs > 0) {
      connectTimer = setTimeout(() => finish(reject, daemonError(DAEMON_CODES.TIMEOUT, 'daemon connection timed out')), connectTimeoutMs);
    }
    if (timeoutMs > 0) {
      jobTimer = setTimeout(() => finish(reject, daemonError(DAEMON_CODES.TIMEOUT, 'daemon request timed out')), timeoutMs);
    }
    socket.on('error', (e) => {
      clearTimers();
      finish(reject, e);
    });
    socket.on('connect', () => {
      if (connectTimer !== null) { clearTimeout(connectTimer); connectTimer = null; }
      try {
        socket.write(`${JSON.stringify(request)}\n`);
      } catch (e) {
        finish(reject, e);
      }
    });
    socket.on('data', (chunk) => {
      buf += chunk;
      bytes += Buffer.byteLength(chunk, 'utf8');
      if (bytes > maxResponseBytes) {
        finish(reject, daemonError(DAEMON_CODES.CLIENT_ERROR, 'daemon response exceeded the size cap'));
        return;
      }
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      try {
        finish(resolve, JSON.parse(buf.slice(0, nl)));
      } catch {
        finish(reject, daemonError(DAEMON_CODES.CLIENT_ERROR, 'daemon returned a malformed response'));
      }
    });
    socket.on('end', () => {
      clearTimers();
      finish(reject, daemonError(DAEMON_CODES.CLIENT_ERROR, 'daemon closed the connection without a response'));
    });
    socket.on('close', () => {
      clearTimers();
      finish(reject, daemonError(DAEMON_CODES.CLIENT_ERROR, 'daemon closed the connection without a response'));
    });
  });
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

// Writes one NDJSON line and ends the socket. Resolves once the write callback fired (or the
// socket closed/errored, or a 1 s safety bound passed) so callers can flush before destroying.
function sendLine(socket, payload) {
  return new Promise((resolve) => {
    if (!socket || socket.destroyed || socket.writableEnded) {
      resolve();
      return;
    }
    let settled = false;
    const timer = setTimeout(() => done(), 1000);
    if (typeof timer.unref === 'function') timer.unref();
    function done() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    }
    socket.once('close', done);
    socket.once('error', done);
    try {
      socket.write(`${JSON.stringify(payload)}\n`, () => {
        try { socket.end(); } catch { /* ignore */ }
        done();
      });
    } catch {
      socket.destroy();
      done();
    }
  });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === 'EPERM');
  }
}

async function acquireStartupLock(lockFile, {
  timeoutMs = DAEMON_STARTUP_LOCK_TIMEOUT_MS,
  staleMs = DAEMON_STARTUP_LOCK_STALE_MS,
  sleepMs = 25,
} = {}) {
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      const fd = fs.openSync(lockFile, flags, 0o600);
      let ownStat = null;
      try {
        fs.writeSync(fd, `${process.pid}\n`);
        try { fs.fsyncSync(fd); } catch { /* best effort */ }
        try { ownStat = fs.fstatSync(fd); } catch { ownStat = null; }
      } finally {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          const st = fs.lstatSync(lockFile);
          if (st.isSymbolicLink() || !st.isFile()) return;
          if (ownStat && (st.ino !== ownStat.ino || st.dev !== ownStat.dev || st.mtimeMs !== ownStat.mtimeMs)) return;
          fs.unlinkSync(lockFile);
        } catch { /* already gone */ }
      };
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      let st = null;
      try {
        st = fs.lstatSync(lockFile);
      } catch (statErr) {
        if (statErr && statErr.code === 'ENOENT') continue;
        throw statErr;
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        throw daemonError(DAEMON_CODES.BAD_PATH, `refusing to use a startup lockfile that is not a regular file: ${lockFile}`);
      }
      let rawPid = '';
      try { rawPid = fs.readFileSync(lockFile, 'utf8').trim(); } catch { rawPid = ''; }
      const pid = /^\d+$/.test(rawPid) ? Number(rawPid) : null;
      const ageMs = Date.now() - st.mtimeMs;
      const stale = (pid !== null && !isPidAlive(pid)) || ageMs > staleMs;
      if (stale) {
        try {
          const check = fs.lstatSync(lockFile);
          if (check.isSymbolicLink() || !check.isFile()) continue;
          if (check.ino !== st.ino || check.dev !== st.dev || check.mtimeMs !== st.mtimeMs || check.size !== st.size) {
            continue;
          }
          let checkPid = '';
          try { checkPid = fs.readFileSync(lockFile, 'utf8').trim(); } catch { continue; }
          if (checkPid !== rawPid) continue;
          fs.unlinkSync(lockFile);
        } catch { /* removed by another starter */ }
        continue;
      }
      if (Date.now() >= deadline) {
        throw daemonError(DAEMON_CODES.ALREADY_RUNNING, `timed out waiting for daemon startup lock: ${lockFile}`);
      }
      await new Promise((resolve) => setTimeout(resolve, sleepMs));
    }
  }
}

async function prepareSocketPath(socketPath, platform) {
  if (isPipePath(socketPath, platform)) return;
  let st = null;
  try {
    st = fs.lstatSync(socketPath);
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e;
  }
  if (!st) return;
  if (!st.isSocket()) {
    throw daemonError(DAEMON_CODES.BAD_PATH, `refusing to replace a path that is not a socket: ${socketPath}`);
  }
  if (await probeDaemon(socketPath, 500)) {
    throw daemonError(DAEMON_CODES.ALREADY_RUNNING, `daemon already running at ${socketPath}`);
  }
  fs.unlinkSync(socketPath);
}

export function createDaemonServer(options = {}) {
  const {
    socketPath,
    tokenFile,
    idleMs = DAEMON_DEFAULT_IDLE_MS,
    connectionTimeoutMs = DAEMON_CONNECTION_TIMEOUT_MS,
    version = null,
    runJob,
    validateArgv = null,
    platform = process.platform,
    now = () => Date.now(),
    onLog = () => {},
    onShutdown = null,
    idle = true,
  } = options;

  if (typeof runJob !== 'function') throw new Error('createDaemonServer requires a runJob function');

  const state = {
    pid: process.pid,
    startedAt: new Date(now()).toISOString(),
    jobs: 0,
    lastActivityAt: now(),
    running: null,
    queue: [],
    idleTimer: null,
    closing: null,
    shuttingDown: false,
    pendingReply: null,
  };

  let token = null;
  let tokenStat = null;
  let socketStat = null;
  let server = null;
  let closed = false;
  const connections = new Set();

  function cleanupFiles() {
    removeDaemonFiles({
      socketPath,
      tokenFile,
      expectedToken: token,
      expectedTokenStat: tokenStat,
      expectedSocketStat: socketStat,
      platform,
    });
  }

  function statusPayload() {
    return {
      ok: true,
      pid: state.pid,
      startedAt: state.startedAt,
      version,
      socket: socketPath,
      jobs: state.jobs,
      queue: state.queue.length,
      running: state.running !== null,
      lastActivityAt: state.lastActivityAt,
      idleMs,
    };
  }

  function clearIdle() {
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
  }

  function armIdle() {
    if (!idle || !idleMs || idleMs <= 0) return;
    if (state.idleTimer || closed || state.running || state.queue.length > 0) return;
    state.idleTimer = setTimeout(() => {
      state.idleTimer = null;
      onLog(`idle for ${idleMs} ms, shutting down`);
      void close();
    }, idleMs);
    if (typeof state.idleTimer.unref === 'function') state.idleTimer.unref();
  }

  async function pump() {
    if (state.running !== null || closed) return;
    const job = state.queue.shift();
    if (!job) {
      armIdle();
      return;
    }
    clearIdle();
    state.running = job;
    state.jobs += 1;
    state.lastActivityAt = now();
    let result;
    try {
      result = await runJob({ argv: job.argv, cwd: job.cwd, env: job.env });
      if (!result || typeof result !== 'object') result = { exitCode: 1, stdout: '', stderr: 'daemon job returned no result\n' };
    } catch (e) {
      result = { exitCode: 1, stdout: '', stderr: `${e instanceof Error ? e.message : String(e)}\n` };
    }
    state.running = null;
    state.lastActivityAt = now();
    const stdout = encodeStreamPayload(result.stdout);
    const stderr = encodeStreamPayload(result.stderr);
    state.pendingReply = sendLine(job.socket, {
      ok: true,
      exitCode: Number.isInteger(result.exitCode) ? result.exitCode : 1,
      stdout: stdout.data,
      stdoutEncoding: stdout.encoding,
      stderr: stderr.data,
      stderrEncoding: stderr.encoding,
      stdoutTruncated: stdout.truncated || result.stdoutTruncated === true,
      stderrTruncated: stderr.truncated || result.stderrTruncated === true,
    });
    void pump();
  }

  function badRequest(socket, message) {
    sendLine(socket, { ok: false, code: DAEMON_CODES.BAD_REQUEST, error: message });
  }

  // Reply, then destroy after the write callback (do not rely on socket.end() alone).
  function replyAndDestroy(socket, payload) {
    if (!socket || socket.destroyed) return;
    try {
      socket.write(`${JSON.stringify(payload)}\n`, () => { socket.destroy(); });
    } catch {
      socket.destroy();
    }
  }

  function route(socket, request) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) return badRequest(socket, 'request must be a JSON object');
    if (request.v !== DAEMON_PROTOCOL_VERSION) return badRequest(socket, `unsupported protocol version: ${request.v}`);
    if (!tokensEqual(request.token, token)) {
      onLog('rejected a request with a bad token');
      return sendLine(socket, { ok: false, code: DAEMON_CODES.UNAUTHORIZED, error: 'daemon token mismatch' });
    }
    const method = request.method === undefined ? 'run' : request.method;
    if (method === 'status') {
      state.lastActivityAt = now();
      return sendLine(socket, statusPayload());
    }
    if (method === 'shutdown') {
      // Flip the flag before answering so any `run` that arrives after this gets rejected
      // instead of being queued while the server is already closing.
      state.shuttingDown = true;
      sendLine(socket, { ok: true, shuttingDown: true });
      setTimeout(() => {
        void close().finally(() => {
          if (typeof onShutdown === 'function') onShutdown();
        });
      }, 10);
      return undefined;
    }
    if (method !== 'run') return badRequest(socket, `unknown method: ${method}`);
    if (!Array.isArray(request.argv) || request.argv.some((a) => typeof a !== 'string')) return badRequest(socket, 'argv must be an array of strings');
    if (typeof request.cwd !== 'string' || request.cwd.length === 0) return badRequest(socket, 'cwd must be a non-empty string');
    const env = request.env && typeof request.env === 'object' && !Array.isArray(request.env) ? request.env : {};
    if (Object.values(env).some((v) => typeof v !== 'string')) return badRequest(socket, 'env must be an object of strings');
    if (Buffer.byteLength(JSON.stringify(env), 'utf8') > DAEMON_MAX_ENV_BYTES) {
      return badRequest(socket, `env exceeds ${DAEMON_MAX_ENV_BYTES} bytes`);
    }
    if (state.shuttingDown || closed) {
      return sendLine(socket, { ok: false, code: DAEMON_CODES.CLIENT_ERROR, error: 'daemon is shutting down' });
    }
    const blocked = typeof validateArgv === 'function'
      ? validateArgv(request.argv, env)
      : defaultValidateDaemonArgv(request.argv, env);
    if (blocked) {
      return sendLine(socket, {
        ok: false,
        code: DAEMON_CODES.FORWARD_REJECTED,
        error: `cannot forward ${blocked} through --daemon; run it directly without --daemon`,
      });
    }
    if (state.queue.length >= DAEMON_MAX_QUEUE) {
      onLog('rejected a request: queue full');
      return sendLine(socket, { ok: false, code: DAEMON_CODES.BUSY, error: `daemon queue is full (${DAEMON_MAX_QUEUE})` });
    }
    state.queue.push({ socket, argv: request.argv, cwd: request.cwd, env });
    if (state.running === null) void pump();
    else armIdle();
    return undefined;
  }

  function handleConnection(socket) {
    let buf = '';
    let bytes = 0;
    let handled = false;
    connections.add(socket);
    // A connection that never finishes its request line must not sit in the queue forever.
    const idleTimer = setTimeout(() => {
      if (handled) return;
      handled = true;
      socket.destroy();
    }, connectionTimeoutMs);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
    const clearIdleTimer = () => clearTimeout(idleTimer);
    socket.on('error', () => { clearIdleTimer(); socket.destroy(); });
    socket.on('close', () => { clearIdleTimer(); connections.delete(socket); });
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      if (handled) return;
      bytes += Buffer.byteLength(chunk, 'utf8');
      if (bytes > DAEMON_MAX_REQUEST_BYTES) {
        handled = true;
        clearIdleTimer();
        replyAndDestroy(socket, { ok: false, code: DAEMON_CODES.BAD_REQUEST, error: `request exceeds ${DAEMON_MAX_REQUEST_BYTES} bytes` });
        return;
      }
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      handled = true;
      clearIdleTimer();
      if (buf.indexOf('\n', nl + 1) !== -1) {
        replyAndDestroy(socket, { ok: false, code: DAEMON_CODES.BAD_REQUEST, error: 'pipelined requests are not supported: one request per connection' });
        return;
      }
      let request;
      try {
        request = JSON.parse(buf.slice(0, nl));
      } catch {
        badRequest(socket, 'request is not valid JSON');
        return;
      }
      route(socket, request);
    });
  }

  async function close() {
    if (state.closing) return state.closing;
    state.closing = (async () => {
      closed = true;
      state.shuttingDown = true;
      clearIdle();
      if (state.running === null) {
        // Give an in-flight job a moment to drain; a job already started sends its own reply.
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 0);
          if (typeof timer.unref === 'function') timer.unref();
        });
      } else {
        // Bounded wait: a stuck job must never make SIGTERM/SIGINT/daemon stop hang forever.
        await new Promise((resolve) => {
          const deadline = now() + DAEMON_SHUTDOWN_WAIT_MS;
          const tick = () => {
            if (state.running === null || now() >= deadline) {
              resolve();
              return;
            }
            const timer = setTimeout(tick, 5);
            if (typeof timer.unref === 'function') timer.unref();
          };
          tick();
        });
      }
      const replies = [];
      while (state.queue.length > 0) {
        const job = state.queue.shift();
        replies.push(sendLine(job.socket, { ok: false, code: DAEMON_CODES.CLIENT_ERROR, error: 'daemon is shutting down' }));
      }
      if (state.pendingReply) replies.push(state.pendingReply);
      if (replies.length > 0) {
        // Let in-flight replies (the running job's result and the queue rejections) flush before
        // any socket is destroyed; bounded so an unresponsive client cannot hang shutdown.
        await new Promise((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(finish, DAEMON_SHUTDOWN_WAIT_MS);
          if (typeof timer.unref === 'function') timer.unref();
          Promise.all(replies).then(finish, finish);
        });
      }
      if (server) {
        // Drop any still-open connection (e.g. a stuck job's socket) so server.close() cannot hang.
        for (const socket of [...connections]) {
          try { socket.destroy(); } catch { /* ignore */ }
        }
        await new Promise((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            resolve();
          };
          const timer = setTimeout(finish, 1000);
          if (typeof timer.unref === 'function') timer.unref();
          try {
            server.close(() => { clearTimeout(timer); finish(); });
          } catch {
            clearTimeout(timer);
            finish();
          }
        });
      }
      cleanupFiles();
    })();
    return state.closing;
  }

  const ready = (async () => {
    ensureDaemonDir(path.dirname(tokenFile), platform);
    const releaseLock = await acquireStartupLock(`${tokenFile}.lock`);
    try {
      // Re-run probe-and-unlink AFTER acquiring the startup lock to close the TOCTOU race.
      await prepareSocketPath(socketPath, platform);
      server = net.createServer(handleConnection);
      // Create the socket under a restrictive umask so it is never briefly group/world accessible
      // between listen() creating it and the explicit chmod below.
      const prevUmask = platform !== 'win32' ? process.umask(0o077) : null;
      try {
        await new Promise((resolve, reject) => {
          const onError = (e) => {
            if (e && e.code === 'EADDRINUSE') {
              reject(daemonError(DAEMON_CODES.ALREADY_RUNNING, `daemon already running at ${socketPath}`));
              return;
            }
            reject(e);
          };
          server.once('error', onError);
          server.listen(socketPath, () => {
            server.removeListener('error', onError);
            resolve();
          });
        });
      } finally {
        if (prevUmask !== null) {
          try { process.umask(prevUmask); } catch { /* ignore */ }
        }
      }
      if (!isPipePath(socketPath, platform)) {
        try { fs.chmodSync(socketPath, 0o600); } catch { /* best effort */ }
        try { socketStat = fs.lstatSync(socketPath, { bigint: true }); } catch { socketStat = null; }
      }
      // Write the token only once the socket is ours: a concurrent `daemon start` that fails
      // to listen must never overwrite the live daemon's token file. If token creation fails,
      // close the listener and unlink only the socket we created, leaving the rejected tokenFile intact.
      try {
        const written = writeDaemonTokenWithStat(tokenFile, { platform });
        token = written.token;
        tokenStat = written.stat;
      } catch (e) {
        await new Promise((resolveClose) => {
          let done = false;
          const finish = () => { if (!done) { done = true; clearTimeout(t); resolveClose(); } };
          const t = setTimeout(finish, 1000);
          if (typeof t.unref === 'function') t.unref();
          try { server.close(finish); } catch { finish(); }
        });
        removeDaemonFiles({ socketPath, tokenFile: null, expectedSocketStat: socketStat, platform });
        closed = true;
        throw e;
      }
    } finally {
      releaseLock();
    }
    armIdle();
    return statusPayload();
  })();

  return {
    ready,
    close,
    cleanupFiles,
    status: statusPayload,
    get server() { return server; },
    get token() { return token; },
    get tokenStat() { return tokenStat; },
  };
}
