// Core runtime primitives for local code-mode programs.
import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { stripInheritedAuditKey } from './audit.mjs';

export const RESOLVED_EXEC_SYM = Symbol('codemode.resolvedExec');

function isRegularFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function tryRealpath(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    return null;
  }
}

function isExecutableOnPosix(filePath) {
  if (!isRegularFile(filePath)) return false;
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getEnvVar(env, name) {
  if (!env) return undefined;
  if (env[name] !== undefined) return env[name];
  const upper = name.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper) return v;
  }
  return undefined;
}

export function resolveExecutable(command, { env = process.env, cwd = process.cwd(), platform = process.platform } = {}) {
  if (typeof command !== 'string' || !command.trim()) return null;
  const cmd = command.trim();
  const pathSep = platform === 'win32' ? ';' : ':';
  const effectiveCwd = (typeof cwd === 'string' && cwd.trim()) ? cwd : process.cwd();

  if (platform === 'win32') {
    const rawPathext = getEnvVar(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD';
    const pathext = rawPathext
      .split(';')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
    const pathextSet = new Set(pathext);
    const rawPath = getEnvVar(env, 'PATH') || '';
    const pathDirs = rawPath
      .split(pathSep)
      .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
      .filter(Boolean);
    const cmdExt = extname(cmd).toLowerCase();
    const hasExt = cmdExt.length > 0;
    const hasPathSep = cmd.includes('\\') || cmd.includes('/') || /^[A-Za-z]:/.test(cmd);

    let resolvedPath = null;
    if (hasPathSep) {
      const base = resolve(effectiveCwd, cmd);
      if (hasExt && isRegularFile(base)) {
        resolvedPath = base;
      } else if (!hasExt || !pathextSet.has(cmdExt)) {
        for (const candidateExt of pathext) {
          const full = `${base}${candidateExt}`;
          if (isRegularFile(full)) {
            resolvedPath = full;
            break;
          }
        }
      }
    } else {
      // Search the effective working directory first: a shell-less `execFile('tool')` resolves
      // `cwd\tool.exe` before PATH, so a PATH `tool.cmd` must not win over it.
      const dirs = [effectiveCwd];
      for (const dir of pathDirs) {
        const resolvedDir = isAbsolute(dir) ? dir : resolve(effectiveCwd, dir);
        dirs.push(resolvedDir);
      }
      outer: for (const dir of dirs) {
        if (hasExt) {
          const direct = join(dir, cmd);
          if (isRegularFile(direct)) {
            resolvedPath = direct;
            break outer;
          }
        }
        if (!hasExt || !pathextSet.has(cmdExt)) {
          for (const candidateExt of pathext) {
            const full = join(dir, `${cmd}${candidateExt}`);
            if (isRegularFile(full)) {
              resolvedPath = full;
              break outer;
            }
          }
        }
      }
    }

    if (!resolvedPath) return null;
    const canonicalPath = tryRealpath(resolvedPath);
    if (!canonicalPath || !isRegularFile(canonicalPath)) return null;
    const canonExt = extname(canonicalPath).toLowerCase();
    const isBatch = canonExt === '.cmd' || canonExt === '.bat';
    return { rawCmd: cmd, resolvedPath, canonicalPath, isBatch };
  }

  // POSIX resolution
  let resolvedPath = null;
  if (cmd.includes('/')) {
    const full = resolve(effectiveCwd, cmd);
    if (!isRegularFile(full)) return null;
    resolvedPath = full;
  } else {
    const pathEnv = getEnvVar(env, 'PATH') || '';
    for (const dir of pathEnv.split(pathSep)) {
      if (!dir) continue;
      const resolvedDir = isAbsolute(dir) ? dir : resolve(effectiveCwd, dir);
      const full = join(resolvedDir, cmd);
      if (isExecutableOnPosix(full)) {
        resolvedPath = full;
        break;
      }
    }
  }
  if (!resolvedPath) return null;
  const canonicalPath = tryRealpath(resolvedPath);
  if (!canonicalPath || !isRegularFile(canonicalPath)) return null;
  return { rawCmd: cmd, resolvedPath, canonicalPath, isBatch: false };
}

export function resolveWindowsBatchTarget(command, env, cwd) {
  const resolved = resolveExecutable(command, { env, cwd, platform: 'win32' });
  return resolved && resolved.isBatch ? resolved.canonicalPath : null;
}

export function quoteCmdArg(arg) {
  const str = String(arg);
  if (/[\r\n\0"%]/.test(str)) {
    throw new Error('Windows .cmd/.bat argument contains forbidden character (newline, NUL, quote, or %)');
  }
  if (str.length === 0) return '""';
  if (/[\s&|<>^!(),;=]/.test(str)) {
    return `"${str.replace(/\\+$/, '$&$&')}"`;
  }
  return str;
}

export function buildSpawnSpec(command, args, env, cwd, platform = process.platform, resolvedExec = null) {
  const resolved = resolvedExec ?? resolveExecutable(command, { env, cwd, platform });
  if (platform === 'win32' && resolved?.isBatch) {
    const comspec = getEnvVar(env, 'ComSpec') || process.env.ComSpec || 'cmd.exe';
    const cmdLine = [quoteCmdArg(resolved.canonicalPath), ...args.map(quoteCmdArg)].join(' ');
    return {
      cmd: comspec,
      args: ['/d', '/s', '/c', `"${cmdLine}"`],
      windowsVerbatimArguments: true,
      batch: true,
    };
  }
  return {
    cmd: resolved?.canonicalPath ?? command,
    args,
    ...(resolved?.resolvedPath ? { argv0: resolved.resolvedPath } : {}),
    windowsVerbatimArguments: false,
  };
}

export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const SAFE_TOKEN_RE = /^(?!-)[A-Za-z0-9_.-]+$/;

export class ToolCallError extends Error {
  constructor(toolName, message, options = undefined) {
    super(message, options);
    this.name = 'ToolCallError';
    this.toolName = toolName;
  }
}

const SIGNAL_HINT = 'opts.signal must be an AbortSignal (note: mapBounded passes 3 arguments: (item, index, signal) => ...)';

function isAbortSignal(value) {
  if (!value || typeof value !== 'object') return false;
  if (typeof AbortSignal === 'function' && value instanceof AbortSignal) return true;
  return typeof value.aborted === 'boolean'
    && typeof value.addEventListener === 'function'
    && typeof value.removeEventListener === 'function';
}

export function assertValidSignal(value) {
  if (value === undefined || value === null) return undefined;
  if (!isAbortSignal(value)) {
    const detail = typeof value === 'number'
      ? `got number (${value})`
      : `got ${typeof value}`;
    throw new TypeError(`${SIGNAL_HINT}; ${detail}`);
  }
  return value;
}

// A per-call signal (e.g. mapBounded's item signal) must not shadow the run's
// signal, or a timeout would stop cancelling that call.
export function mergeSignals(primary, secondary) {
  const a = assertValidSignal(primary);
  const b = assertValidSignal(secondary);
  if (!a) return b;
  if (!b || a === b) return a;
  if (
    typeof AbortSignal === 'function'
    && typeof AbortSignal.any === 'function'
    && a instanceof AbortSignal
    && b instanceof AbortSignal
  ) {
    return AbortSignal.any([a, b]);
  }
  const controller = new AbortController();
  const abort = () => controller.abort(a.aborted ? a.reason : b.reason);
  if (a.aborted || b.aborted) {
    abort();
    return controller.signal;
  }
  a.addEventListener('abort', abort, { once: true });
  b.addEventListener('abort', abort, { once: true });
  return controller.signal;
}

// The token figure is never measured, so it is never published as a bare count: it is one declared
// rule (`chars/4`) computed from characters. It lives here because two envelopes publish it — the
// per-run one built by the executor and the session projection built in --serve-mcp — and a second
// copy of a rule is a number that can quietly start lying on one side only.
export const CHARS_PER_TOKEN = 4;

export function tokenEstimate(avoidedChars, { bound = false } = {}) {
  const chars = Math.max(0, Number(avoidedChars) || 0);
  return {
    estimate: Math.round(chars / CHARS_PER_TOKEN),
    charsPerToken: CHARS_PER_TOKEN,
    method: `chars/${CHARS_PER_TOKEN}`,
    ...(bound ? { bound: 'min' } : {}),
  };
}

export function assertPositiveInt(toolName, field, value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new ToolCallError(toolName, `${field} must be a positive integer`);
  }
  return n;
}

export function assertRepo(toolName, repo) {
  if (typeof repo !== 'string' || !REPO_RE.test(repo) || repo.startsWith('-')) {
    throw new ToolCallError(toolName, 'repo must be a valid owner/name string');
  }
  return repo;
}

export function assertFields(toolName, fields) {
  if (
    !Array.isArray(fields)
    || fields.length === 0
    || !fields.every((f) => typeof f === 'string' && SAFE_TOKEN_RE.test(f))
  ) {
    throw new ToolCallError(toolName, 'fields must be a non-empty array of field names');
  }
  return fields;
}

export function assertHttpUrl(toolName, url) {
  if (typeof url !== 'string' || url.trim().length === 0 || url !== url.trim() || url.startsWith('-') || /[\r\n\0]/.test(url)) {
    throw new ToolCallError(toolName, 'url must be a valid http(s) URL');
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new ToolCallError(toolName, 'url must be a valid http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ToolCallError(toolName, 'url protocol must be http: or https:');
  }
  return url;
}

const MAX_ERROR_LINE_CHARS = 200;

function streamErrorLines(value) {
  if (typeof value !== 'string' || value.trim().length === 0) return [];
  return value.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

function clipErrorLine(line) {
  return line.length > MAX_ERROR_LINE_CHARS ? `${line.slice(0, MAX_ERROR_LINE_CHARS - 1)}…` : line;
}

// Transport/subcall timers are controlled by the upstream timeoutMs config or request opts.timeout;
// --subcall-timeout-ms is a separate quota deadline and does not raise them.
export const MCP_TIMEOUT_HINT = 'set timeoutMs on the upstream config or request opts.timeout; the upstream may ignore notifications/cancelled and stay busy';

export function formatMcpTimeoutMessage(method, ms, label = '') {
  const kind = label ? `MCP ${label} request` : 'MCP request';
  return `${kind} "${method}" timed out after ${ms}ms (hint: ${MCP_TIMEOUT_HINT})`;
}

export function formatExecErrorDetail(err, cmd, platform = process.platform) {
  const stderrLines = streamErrorLines(err?.stderr);
  const stdoutLines = streamErrorLines(err?.stdout);
  // A failing command usually writes its own cause to stdout and the diagnostic detail to stderr;
  // dropping stdout whenever stderr is non-empty would hide the cause. Keep the stdout cause, the
  // first stderr line (usually the error kind) and the last stderr line, so mixed-stream summaries
  // stay bounded at three lines.
  let lines;
  if (stderrLines.length > 0 && stdoutLines.length > 0) {
    const combined = [stdoutLines[0], stderrLines[0], stderrLines[stderrLines.length - 1]];
    lines = [...new Set(combined)];
  } else {
    // Single-stream failures keep first-and-last selection so a huge log never inflates the message.
    const single = stderrLines.length > 0
      ? stderrLines
      : (stdoutLines.length > 0 ? stdoutLines : streamErrorLines(err?.message));
    if (single.length === 0) lines = [];
    else {
      const first = single[0];
      const last = single[single.length - 1];
      lines = first === last ? [first] : [first, last];
    }
  }
  const detail = lines.map(clipErrorLine).join(' — ');
  const meta = [];
  if (err?.killed && err?.signal) meta.push(`killed:${err.signal}`);
  if (err?.code !== undefined && err?.code !== null) meta.push(`code:${err.code}`);
  const suffix = meta.length > 0 ? ` (${meta.join(', ')})` : '';
  let message = (detail || `${cmd} failed`) + suffix;
  if (platform === 'win32' && err?.code === 'ENOENT' && typeof cmd === 'string') {
    const trimmed = cmd.trim();
    const base = trimmed.split(/[\\/]/).pop() || '';
    if (base && !base.endsWith('.') && extname(base) === '') {
      message += `. Hint: on Windows, execFile does not resolve .cmd/.bat shims automatically; try "${trimmed}.cmd" or pass an explicit executable path`;
    }
  }
  return message;
}

// A .cmd/.bat runs under cmd.exe, so killing the immediate child (cmd.exe) leaves the batch's
// own CLI descendants alive. Terminate the tree, best effort and without blocking.
function terminateProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      detached: true,
    });
    if (typeof killer.unref === 'function') killer.unref();
    killer.on?.('error', () => {});
  } catch {
    // taskkill unavailable: the direct child was already terminated by Node.
  }
}

const DEFAULT_MAX_EXEC_BUFFER = 64 * 1024 * 1024;

function sliceUtf8Safe(buf, maxBytes) {
  if (maxBytes <= 0) return buf.subarray(0, 0);
  if (buf.length <= maxBytes) return buf;
  let end = maxBytes;
  // Walk back past any trailing UTF-8 continuation bytes to find the lead byte.
  let lead = end - 1;
  while (lead >= 0 && (buf[lead] & 0xc0) === 0x80) lead -= 1;
  if (lead >= 0) {
    const first = buf[lead];
    let seqLen = 1;
    if ((first & 0xe0) === 0xc0) seqLen = 2;
    else if ((first & 0xf0) === 0xe0) seqLen = 3;
    else if ((first & 0xf8) === 0xf0) seqLen = 4;
    if (lead + seqLen > end) end = lead;
  }
  return buf.subarray(0, end);
}

// Drop an incomplete trailing UTF-8 sequence from a captured stream before decoding,
// so a chunk boundary in the middle of a multibyte character never turns into U+FFFD
// (which is wider than the bytes it replaced and could exceed maxBytes).
function trimIncompleteUtf8Tail(buf) {
  if (buf.length === 0) return buf;
  let lead = buf.length - 1;
  let continuations = 0;
  while (lead >= 0 && (buf[lead] & 0xc0) === 0x80 && continuations < 3) {
    lead -= 1;
    continuations += 1;
  }
  if (lead < 0) return buf.subarray(0, 0);
  const first = buf[lead];
  let seqLen = 1;
  if ((first & 0x80) === 0) seqLen = 1;
  else if ((first & 0xe0) === 0xc0) seqLen = 2;
  else if ((first & 0xf0) === 0xe0) seqLen = 3;
  else if ((first & 0xf8) === 0xf0) seqLen = 4;
  else return buf;
  if (lead + seqLen > buf.length) return buf.subarray(0, lead);
  return buf;
}

function decodeCapturedUtf8(chunks) {
  return trimIncompleteUtf8Tail(Buffer.concat(chunks)).toString('utf8');
}

function parseExecMaxBytes(raw, callerName = 'execResult') {
  if (raw === undefined || raw === null) return DEFAULT_MAX_EXEC_BUFFER;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw <= 0) {
    throw new TypeError(`${callerName}: opts.maxBytes must be a positive integer`);
  }
  return Math.min(raw, DEFAULT_MAX_EXEC_BUFFER);
}

async function runExecProcess(toolName, cmd, args, opts, { callerName = 'execTool', throwOnMaxBuffer = true } = {}) {
  const safeToolName = typeof toolName === 'string' && toolName.trim() ? toolName : callerName;
  if (
    typeof toolName !== 'string'
    || !toolName.trim()
    || typeof cmd !== 'string'
    || !cmd.trim()
    || !Array.isArray(args)
    || !args.every((a) => typeof a === 'string')
    || (opts !== undefined && opts !== null && (typeof opts !== 'object' || Array.isArray(opts)))
  ) {
    throw new ToolCallError(
      safeToolName,
      `expected signature: ${callerName}(toolName, cmd, args: string[], opts?) — e.g. execJson("gh.repo", "gh", ["api", "repos/owner/name"], { signal })`,
    );
  }
  const { timeout = 180000 } = opts ?? {};
  const signal = assertValidSignal(opts?.signal);
  let cwd;
  if (opts?.cwd !== undefined) {
    if (typeof opts.cwd !== 'string' || opts.cwd.trim() === '') {
      throw new TypeError(`${callerName}: opts.cwd must be a non-empty string`);
    }
    cwd = opts.cwd;
  }
  const maxBytes = throwOnMaxBuffer
    ? DEFAULT_MAX_EXEC_BUFFER
    : parseExecMaxBytes(opts?.maxBytes, callerName);
  // The audit HMAC key is host-only: never hand it to a spawned CLI (any casing).
  const preResolved = opts?.[RESOLVED_EXEC_SYM] ?? null;
  const env = preResolved?.env ? preResolved.env : stripInheritedAuditKey({ ...process.env });
  let spec;
  try {
    spec = buildSpawnSpec(cmd, args, env, cwd ?? process.cwd(), process.platform, preResolved);
  } catch (e) {
    throw new ToolCallError(toolName, e instanceof Error ? e.message : String(e), { cause: e });
  }
  const startedAt = Date.now();
  let childPid;
  try {
    const outcome = await new Promise((resolvePromise, rejectPromise) => {
      if (signal?.aborted) {
        const abortErr = new Error('The operation was aborted');
        abortErr.name = 'AbortError';
        abortErr.code = 'ABORT_ERR';
        abortErr.cause = signal.reason;
        abortErr.stdout = '';
        abortErr.stderr = '';
        rejectPromise(abortErr);
        return;
      }
      let settled = false;
      let timedOut = false;
      let maxBufferErr = null;
      let truncated = false;
      let stdoutLen = 0;
      let stderrLen = 0;
      const stdoutChunks = [];
      const stderrChunks = [];
      let timeoutTimer = null;
      let child = null;

      const collectOut = () => decodeCapturedUtf8(stdoutChunks);
      const collectErr = () => decodeCapturedUtf8(stderrChunks);

      const stopChild = () => {
        try { child?.kill('SIGTERM'); } catch {}
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        if (spec.batch && process.platform === 'win32') {
          terminateProcessTree(childPid);
        }
      };

      const onAbort = () => {
        stopChild();
      };

      const cleanup = () => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const settleResolve = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise(value);
      };

      const settleReject = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        err.stdout = collectOut();
        err.stderr = collectErr();
        rejectPromise(err);
      };

      const appendChunk = (streamChunks, buf, isStdout) => {
        if (throwOnMaxBuffer) {
          if (isStdout) {
            stdoutLen += buf.length;
            if (stdoutLen > DEFAULT_MAX_EXEC_BUFFER) {
              if (!maxBufferErr) {
                maxBufferErr = new RangeError('stdout maxBuffer length exceeded');
                maxBufferErr.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
                maxBufferErr.killed = true;
                stopChild();
              }
              return;
            }
          } else {
            stderrLen += buf.length;
            if (stderrLen > DEFAULT_MAX_EXEC_BUFFER) {
              if (!maxBufferErr) {
                maxBufferErr = new RangeError('stderr maxBuffer length exceeded');
                maxBufferErr.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
                maxBufferErr.killed = true;
                stopChild();
              }
              return;
            }
          }
          streamChunks.push(buf);
          return;
        }
        const remaining = maxBytes - (stdoutLen + stderrLen);
        if (remaining <= 0) {
          truncated = true;
          return;
        }
        if (buf.length > remaining) {
          truncated = true;
          const slice = sliceUtf8Safe(buf, remaining);
          if (slice.length > 0) {
            streamChunks.push(slice);
            if (isStdout) stdoutLen += slice.length;
            else stderrLen += slice.length;
          }
          return;
        }
        streamChunks.push(buf);
        if (isStdout) stdoutLen += buf.length;
        else stderrLen += buf.length;
      };

      const isNativeSignal = typeof AbortSignal === 'function' && signal instanceof AbortSignal;
      try {
        // Use spawn directly: Node's execFile silently drops options.argv0.
        child = spawn(spec.cmd, spec.args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          env,
          ...(cwd !== undefined ? { cwd } : {}),
          ...(spec.argv0 && spec.argv0 !== spec.cmd ? { argv0: spec.argv0 } : {}),
          windowsHide: true,
          ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          ...(isNativeSignal ? { signal } : {}),
        });
      } catch (spawnErr) {
        settleReject(spawnErr);
        return;
      }
      childPid = child.pid;

      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      if (Number.isFinite(timeout) && timeout > 0) {
        timeoutTimer = setTimeout(() => {
          timedOut = true;
          stopChild();
        }, timeout);
        timeoutTimer.unref?.();
      }

      child.stdout?.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        appendChunk(stdoutChunks, buf, true);
      });

      child.stderr?.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        appendChunk(stderrChunks, buf, false);
      });

      child.on('error', (err) => {
        if (maxBufferErr) {
          settleReject(maxBufferErr);
          return;
        }
        settleReject(err);
      });

      child.on('close', (code, childSignal) => {
        if (maxBufferErr) {
          settleReject(maxBufferErr);
          return;
        }
        if (signal?.aborted) {
          const abortErr = new Error('The operation was aborted');
          abortErr.name = 'AbortError';
          abortErr.code = 'ABORT_ERR';
          abortErr.cause = signal.reason;
          abortErr.killed = true;
          if (childSignal) abortErr.signal = childSignal;
          settleReject(abortErr);
          return;
        }
        if (timedOut) {
          const toErr = new Error(`Command failed: ${spec.cmd}`);
          toErr.code = 'ETIMEDOUT';
          toErr.killed = true;
          if (childSignal) toErr.signal = childSignal;
          settleReject(toErr);
          return;
        }
        const exitCode = Number.isInteger(code) ? code : null;
        const normalizedSignal = childSignal || null;
        settleResolve({
          ok: exitCode === 0 && normalizedSignal === null,
          exitCode,
          signal: normalizedSignal,
          stdout: collectOut(),
          stderr: collectErr(),
          durationMs: Math.max(0, Date.now() - startedAt),
          truncated,
        });
      });
    });
    return { result: outcome, spec };
  } catch (e) {
    // Timeout and AbortSignal only stop the immediate child: on Windows that is cmd.exe for a
    // batch target, so its descendants must be terminated explicitly.
    const stoppedByCaller = Boolean(signal?.aborted)
      || e?.killed === true
      || e?.code === 'ETIMEDOUT'
      || Boolean(e?.signal);
    if (spec.batch && process.platform === 'win32' && stoppedByCaller) {
      terminateProcessTree(childPid);
    }
    const err = new ToolCallError(toolName, formatExecErrorDetail(e, cmd), { cause: e });
    // The streams are captured before being discarded: expose them whole, so a structured payload
    // (JSON, traces) is never truncated. They are already reachable through err.cause.
    if (typeof e?.stdout === 'string') err.stdout = e.stdout;
    if (typeof e?.stderr === 'string') err.stderr = e.stderr;
    // A signal-terminated child has no integer exit code, so err.exitCode stays undefined:
    // consumers that need to tell signals apart branch on err.cause?.signal.
    const exitCode = Number.isInteger(e?.exitCode)
      ? e.exitCode
      : (typeof e?.code === 'number' && Number.isInteger(e.code) ? e.code : undefined);
    if (exitCode !== undefined) err.exitCode = exitCode;
    throw err;
  }
}

export async function execResult(toolName, cmd, args, opts) {
  const { result } = await runExecProcess(toolName, cmd, args, opts, {
    callerName: 'execResult',
    throwOnMaxBuffer: false,
  });
  return result;
}

export async function execTool(toolName, cmd, args, opts) {
  const { result, spec } = await runExecProcess(toolName, cmd, args, opts, {
    callerName: 'execTool',
    throwOnMaxBuffer: true,
  });
  if (result.ok) return result.stdout;
  const failErr = new Error(`Command failed: ${spec.cmd}`);
  if (result.exitCode !== null) {
    failErr.code = result.exitCode;
    failErr.exitCode = result.exitCode;
  }
  if (result.signal !== null) {
    failErr.signal = result.signal;
    failErr.killed = true;
  }
  failErr.stdout = result.stdout;
  failErr.stderr = result.stderr;
  const err = new ToolCallError(toolName, formatExecErrorDetail(failErr, cmd), { cause: failErr });
  err.stdout = result.stdout;
  err.stderr = result.stderr;
  if (result.exitCode !== null) err.exitCode = result.exitCode;
  throw err;
}

export async function execJson(toolName, cmd, args, opts) {
  const out = await execTool(toolName, cmd, args, opts);
  try {
    return JSON.parse(out);
  } catch {
    const trimmed = String(out ?? '').replace(/\s+/g, ' ').trim();
    const excerpt = trimmed.length === 0
      ? '<empty output>'
      : (trimmed.length > 80 ? `${trimmed.slice(0, 77)}...` : trimmed);
    throw new ToolCallError(
      toolName,
      `invalid JSON from ${cmd} (got: ${JSON.stringify(excerpt)}). Hint: use execTool() for plain-text output or pass a JSON flag such as --json`,
    );
  }
}

export const MAX_CONCURRENCY = 16;

export function clampConcurrency(concurrency, fallback = 4) {
  if (concurrency === undefined || concurrency === null) return fallback;
  const n = Number(concurrency);
  if (n === Infinity) return MAX_CONCURRENCY;
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(Math.floor(n), MAX_CONCURRENCY);
}

function serializeSettledError(err) {
  if (err && typeof err === 'object') {
    let name = 'Error';
    let message = '';
    let code;
    let toolName;
    try {
      if (typeof err.name === 'string' && err.name) name = err.name;
    } catch {}
    try {
      message = typeof err.message === 'string' ? err.message : String(err);
    } catch {
      message = 'Error';
    }
    try {
      if (
        (typeof err.code === 'string' && err.code)
        || (typeof err.code === 'number' && Number.isFinite(err.code))
      ) {
        code = err.code;
      }
    } catch {}
    try {
      if (typeof err.toolName === 'string' && err.toolName) {
        toolName = err.toolName;
      }
    } catch {}
    return {
      name,
      message,
      ...(code !== undefined ? { code } : {}),
      ...(toolName !== undefined ? { toolName } : {}),
    };
  }
  return {
    name: 'Error',
    message: typeof err === 'string' ? err : String(err),
  };
}

export async function mapBounded(items, concurrency, fn, opts) {
  if (!Array.isArray(items)) {
    throw new TypeError('mapBounded: items must be an array');
  }
  if (typeof fn !== 'function') {
    throw new TypeError('mapBounded: fn must be a function');
  }
  if (opts !== undefined && opts !== null && (typeof opts !== 'object' || Array.isArray(opts))) {
    throw new TypeError('mapBounded: opts must be an object');
  }
  if (opts?.settle !== undefined && typeof opts.settle !== 'boolean') {
    throw new TypeError('mapBounded: opts.settle must be a boolean');
  }
  const settle = opts?.settle === true;
  const limit = clampConcurrency(concurrency, 4);
  const results = new Array(items.length);
  const controller = new AbortController();
  const parentSignal = assertValidSignal(opts?.signal);
  if (parentSignal?.aborted) {
    const reason = parentSignal.reason ?? new Error('aborted');
    controller.abort(reason);
    throw controller.signal.reason;
  }
  let rejectOnParentAbort = null;
  const parentAbortPromise = parentSignal
    ? new Promise((_resolve, reject) => { rejectOnParentAbort = reject; })
    : null;
  parentAbortPromise?.catch(() => {});
  const onParentAbort = () => {
    const reason = parentSignal.reason ?? new Error('aborted');
    if (!controller.signal.aborted) {
      controller.abort(reason);
    }
    rejectOnParentAbort?.(reason);
  };
  if (parentSignal) {
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  let next = 0;

  async function worker() {
    while (next < items.length && !controller.signal.aborted) {
      const idx = next++;
      try {
        const value = await fn(items[idx], idx, controller.signal);
        if (parentSignal?.aborted) {
          throw controller.signal.reason ?? parentSignal.reason ?? new Error('aborted');
        }
        results[idx] = settle ? { ok: true, value } : value;
      } catch (err) {
        if (settle) {
          if (parentSignal?.aborted) {
            throw controller.signal.reason ?? parentSignal.reason ?? new Error('aborted');
          }
          results[idx] = { ok: false, error: serializeSettledError(err) };
        } else {
          if (!controller.signal.aborted) controller.abort(err);
          throw err;
        }
      }
    }
  }

  try {
    const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
    const allDone = Promise.all(workers);
    if (parentAbortPromise) {
      allDone.catch(() => {});
      await Promise.race([allDone, parentAbortPromise]);
    } else {
      await allDone;
    }
    if (parentSignal?.aborted) {
      throw controller.signal.reason ?? parentSignal.reason ?? new Error('aborted');
    }
    return results;
  } finally {
    if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
  }
}

function splitNameTokens(name) {
  return String(name ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const prev = new Array(b.length + 1);
  const curr = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) prev[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j += 1) prev[j] = curr[j];
  }
  return prev[b.length];
}

export function findClosestMatch(needle, candidates) {
  const rawNeedle = String(needle ?? '').trim();
  if (!rawNeedle || !Array.isArray(candidates) || candidates.length === 0) return null;
  const normNeedle = rawNeedle.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!normNeedle || normNeedle.length > 128) return null;
  const needleTokens = splitNameTokens(rawNeedle);
  const firstNeedleToken = needleTokens[0] ?? '';

  let best = null;
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate) continue;
    const normCand = candidate.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!normCand) continue;
    const maxLen = Math.max(normNeedle.length, normCand.length);
    const maxDist = maxLen <= 1 ? 0 : maxLen === 2 ? 1 : Math.max(2, Math.floor(maxLen * 0.45));
    const candTokens = splitNameTokens(candidate);
    const sharedFirst = firstNeedleToken.length >= 2 && candTokens[0] === firstNeedleToken;
    const allowed = sharedFirst ? maxDist + 2 : maxDist;
    if (Math.abs(normNeedle.length - normCand.length) > allowed) continue;
    const dist = levenshtein(normNeedle, normCand);
    if (dist > allowed) continue;
    const score = { dist, sharedFirst: sharedFirst ? 0 : 1, len: candidate.length, candidate };
    if (
      !best
      || score.dist < best.dist
      || (score.dist === best.dist && score.sharedFirst < best.sharedFirst)
      || (score.dist === best.dist && score.sharedFirst === best.sharedFirst && score.len < best.len)
    ) {
      best = score;
    }
  }
  return best ? best.candidate : null;
}
