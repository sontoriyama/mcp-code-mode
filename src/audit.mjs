// Out-of-band audit receipts for tool sub-calls (v1.9.0).
//
// Receipts are produced ONLY by the host, at the single point where a sub-call is
// dispatched (after the --allow-tools check, around cache + transport). Programs and
// the QuickJS sandbox never see the sink, the HMAC key or the receipt object, and a
// receipt never carries raw arguments, payloads, error messages or the key: only an
// HMAC of the canonical arguments, sizes, timings and short sanitized codes.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants as fsConstants, fchmodSync, fstatSync, lstatSync, openSync, writeSync } from 'node:fs';
import { mergeSignals } from './core.mjs';
import {
  QUOTA_CODES,
  QuotaError,
  SubcallTimeoutError,
  createQuotaDispatch,
  createQuotaGate,
  isQuotaErrorCode,
  measureBytes,
  normalizeQuotaLimits,
  normalizeSubcallTimeoutError,
} from './quota.mjs';

export const AUDIT_SCHEMA_VERSION = 1;
export const MIN_HMAC_KEY_BYTES = 32;
const MAX_TAG_CHARS = 128;
const DEFAULT_MAX_DEPTH = 64;
const MAX_CANONICAL_NODES = 100_000;
const MAX_CANONICAL_CHARS = 4_000_000;
const META_CORRELATION_KEYS = ['correlationId', 'requestId', 'traceparent', 'progressToken'];

const compareUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ---------------------------------------------------------------------------
// Canonical JSON (deterministic, getter/Proxy-safe: every property is read once)
// ---------------------------------------------------------------------------

export function canonicalizeJson(value, maxDepth = DEFAULT_MAX_DEPTH) {
  const inPath = new WeakSet();
  let nodes = 0;
  let chars = 0;
  const spend = (text) => {
    chars += text.length;
    if (chars > MAX_CANONICAL_CHARS) throw new RangeError('canonicalizeJson: output too large');
    return text;
  };
  const walk = (input, depth) => {
    if ((nodes += 1) > MAX_CANONICAL_NODES) throw new RangeError('canonicalizeJson: too many nodes');
    if (depth > maxDepth) throw new RangeError(`canonicalizeJson: depth exceeds ${maxDepth}`);
    if (input === null) return 'null';
    let current = input;
    const toJson = typeof current === 'object' ? current.toJSON : undefined;
    if (typeof toJson === 'function') {
      current = toJson.call(current);
      if (current === null) return 'null';
    }
    switch (typeof current) {
      case 'string':
        // Check the budget before JSON.stringify allocates a copy of a huge string.
        if (current.length > MAX_CANONICAL_CHARS - chars) throw new RangeError('canonicalizeJson: output too large');
        return spend(JSON.stringify(current));
      case 'boolean': return current ? 'true' : 'false';
      case 'number': return Number.isFinite(current) ? JSON.stringify(Object.is(current, -0) ? 0 : current) : 'null';
      case 'bigint': throw new TypeError('canonicalizeJson: BigInt is not serializable');
      case 'undefined':
      case 'function':
      case 'symbol': return 'null';
      default: break;
    }
    if (inPath.has(current)) throw new TypeError('canonicalizeJson: circular structure');
    inPath.add(current);
    try {
      if (Array.isArray(current)) {
        const length = current.length;
        if (length > MAX_CANONICAL_NODES - nodes) throw new RangeError('canonicalizeJson: too many nodes');
        const parts = new Array(length);
        for (let i = 0; i < length; i += 1) parts[i] = walk(current[i], depth + 1);
        return `[${parts.join(',')}]`;
      }
      const keys = Object.keys(current);
      // Key work is bounded too: a DAG of objects whose properties are all discarded
      // cannot burn quadratic sort time without spending the node budget.
      if (keys.length > MAX_CANONICAL_NODES - nodes) throw new RangeError('canonicalizeJson: too many nodes');
      const parts = [];
      for (const key of keys.sort(compareUnits)) {
        const child = current[key];
        const kind = typeof child;
        if (kind === 'undefined' || kind === 'function' || kind === 'symbol') {
          if ((nodes += 1) > MAX_CANONICAL_NODES) throw new RangeError('canonicalizeJson: too many nodes');
          continue;
        }
        parts.push(`${spend(JSON.stringify(key))}:${walk(child, depth + 1)}`);
      }
      return `{${parts.join(',')}}`;
    } finally {
      inPath.delete(current);
    }
  };
  return walk(value, 0);
}

// One evaluation of the caller's value: the canonical text feeds the HMAC and its
// parse is the exact object sent upstream, so a stateful getter cannot make the
// receipt certify something different from what the server executed.
export function snapshotArgs(input, maxDepth = DEFAULT_MAX_DEPTH) {
  const canonical = canonicalizeJson(input ?? {}, maxDepth);
  return { canonical, value: JSON.parse(canonical) };
}

// ---------------------------------------------------------------------------
// Sanitizers and key handling
// ---------------------------------------------------------------------------

// Windows process.env is case-insensitive, but a plain copy is not: strip every casing
// of the host audit key before handing an inherited env to a child process.
export function stripInheritedAuditKey(env) {
  if (!env || typeof env !== 'object') return env;
  for (const k of Object.keys(env)) {
    if (k.toUpperCase() === 'MCP_AUDIT_HMAC_KEY') delete env[k];
  }
  return env;
}

export function sanitizeTag(value) {
  if (typeof value === 'number' && Number.isFinite(value)) value = String(value);
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').slice(0, MAX_TAG_CHARS);
  return clean.length > 0 ? clean : null;
}

export function extractMetaCorrelationId(meta) {
  if (!meta || typeof meta !== 'object') return null;
  for (const key of META_CORRELATION_KEYS) {
    const tag = sanitizeTag(meta[key]);
    if (tag) return tag;
  }
  return null;
}

export function resolveAuditKey({ key, env = process.env } = {}) {
  if (key !== undefined && key !== null) {
    if (!(key instanceof Uint8Array)) throw new TypeError('auditHmacKey must be a Buffer or Uint8Array');
    if (key.length < MIN_HMAC_KEY_BYTES) throw new RangeError(`auditHmacKey must be at least ${MIN_HMAC_KEY_BYTES} bytes`);
    return Buffer.from(key);
  }
  const raw = env?.MCP_AUDIT_HMAC_KEY;
  if (raw !== undefined && raw !== '') {
    const text = String(raw).trim();
    // Strict formats only: Buffer.from silently drops invalid characters, which would yield a corrupt key.
    let decoded;
    if (/^[0-9a-fA-F]+$/.test(text) && text.length % 2 === 0) decoded = Buffer.from(text, 'hex');
    else if (/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) decoded = Buffer.from(text, 'base64');
    else throw new RangeError('MCP_AUDIT_HMAC_KEY must be strict hex or base64');
    if (decoded.length < MIN_HMAC_KEY_BYTES) {
      throw new RangeError(`MCP_AUDIT_HMAC_KEY must decode (hex or base64) to at least ${MIN_HMAC_KEY_BYTES} bytes`);
    }
    return decoded;
  }
  return randomBytes(MIN_HMAC_KEY_BYTES);
}

// ---------------------------------------------------------------------------
// Per-call scope: carries noCache and the cache-hit signal across the cache layers
// ---------------------------------------------------------------------------

const callScope = new AsyncLocalStorage();

export function currentCallScope() {
  return callScope.getStore() ?? null;
}

export function runWithNoCache(fn) {
  return callScope.run({ noCache: true, cacheHit: false }, fn);
}

export function noteCacheHit() {
  const store = callScope.getStore();
  if (store) store.cacheHit = true;
}

// ---------------------------------------------------------------------------
// NDJSON sink (synchronous appends: one write per receipt, no interleaving)
// ---------------------------------------------------------------------------

function openPrivateAppend(path) {
  if (typeof path !== 'string' || path.trim() === '') throw new Error('--audit-log requires a file path');
  let existing = null;
  try {
    existing = lstatSync(path);
  } catch (e) {
    if (e?.code !== 'ENOENT') throw e;
  }
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error('audit log path must be a regular file (symlinks and special files are rejected)');
  }
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const fd = openSync(path, flags, 0o600);
  try {
    if (!fstatSync(fd).isFile()) throw new Error('audit log path must be a regular file');
    // Windows maps 0o600 to the read-only bit only: real NTFS ACLs are inherited from the folder.
    if (process.platform !== 'win32') fchmodSync(fd, 0o600);
  } catch (e) {
    closeSync(fd);
    throw e;
  }
  return fd;
}

function appendLine(fd, line) {
  const buf = Buffer.from(line, 'utf8');
  let offset = 0;
  while (offset < buf.length) {
    const n = writeSync(fd, buf, offset);
    if (n <= 0) throw new Error('short write');
    offset += n;
  }
}

// ---------------------------------------------------------------------------
// Auditor
// ---------------------------------------------------------------------------

function classifyError(err, signal) {
  if (err instanceof QuotaError || (err && typeof err.code === 'string' && isQuotaErrorCode(err.code))) {
    return err.code === QUOTA_CODES.SUBCALL_TIMEOUT
      ? { status: 'timeout', errorCode: QUOTA_CODES.SUBCALL_TIMEOUT }
      : { status: 'error', errorCode: err.code };
  }
  if (signal?.aborted) {
    const name = signal.reason?.name;
    if (name === 'ExecutionTimeoutError') return { status: 'timeout', errorCode: 'TIMEOUT' };
    if (name === 'SubcallTimeoutError') return { status: 'timeout', errorCode: QUOTA_CODES.SUBCALL_TIMEOUT };
    return { status: 'aborted', errorCode: 'ABORTED' };
  }
  if (typeof err?.code === 'number') return { status: 'error', errorCode: String(err.code) };
  const name = typeof err?.name === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(err.name) ? err.name : 'Error';
  return { status: 'error', errorCode: name === 'ToolCallError' || name === 'Error' ? 'MCP_ERROR' : name };
}

const MAX_NAME_CHARS = 256;
function safeToolName(name) {
  // eslint-disable-next-line no-control-regex
  return String(name).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').slice(0, MAX_NAME_CHARS);
}

function serverOf(toolName) {
  const parts = String(toolName).split('.');
  if (parts[0] === 'mcp') return parts[1] || null;
  return parts.length > 1 ? (parts[0] || null) : null;
}

export function createAuditor({
  logPath,
  onReceipt,
  actor,
  hmacKey,
  env = process.env,
  stderrWrite = (text) => process.stderr.write(text),
} = {}) {
  const hasHook = typeof onReceipt === 'function';
  if (!logPath && !hasHook) return null;
  const key = resolveAuditKey({ key: hmacKey, env });
  const keyId = createHash('sha256').update('mcp-code-mode:audit-key-id:v1\0').update(key).digest('hex').slice(0, 16);
  const hostActor = sanitizeTag(actor);
  let fd = logPath ? openPrivateAppend(logPath) : null;
  const pending = new Set();
  const inflight = new Set(); // settle-as-aborted callbacks for calls still running at close()
  let closed = false;

  const warn = (what, err) => {
    try {
      stderrWrite(`[codemode] audit-${what}-failed: ${typeof err?.name === 'string' ? err.name : 'Error'}\n`);
    } catch { /* diagnostics must never break dispatch */ }
  };

  const emit = (receipt) => {
    if (closed) return;
    if (fd !== null) {
      try {
        appendLine(fd, `${JSON.stringify(receipt)}\n`);
      } catch (e) {
        warn('write', e);
      }
    }
    if (hasHook) {
      try {
        const out = onReceipt({ ...receipt });
        if (out && typeof out.then === 'function') {
          const p = Promise.resolve(out).then(() => {}, (e) => warn('hook', e)).finally(() => pending.delete(p));
          pending.add(p);
        }
      } catch (e) {
        warn('hook', e);
      }
    }
  };

  const hashArgs = (toolName, canonical) => `hmac-sha256:${createHmac('sha256', key)
    .update('mcp-code-mode:args:v1\0').update(String(toolName)).update('\0').update(canonical).digest('hex')}`;

  function forRun({ runId = randomUUID(), metaCorrelationId = null, noCache = false, quota = null } = {}) {
    let callId = 0;
    const base = (toolName) => ({
      schemaVersion: AUDIT_SCHEMA_VERSION,
      timestamp: new Date().toISOString(),
      runId,
      callId: (callId += 1),
      metaCorrelationId,
      actor: hostActor,
      server: serverOf(toolName),
      toolName: String(toolName),
    });
    return {
      runId,
      quotaStats() {
        return quota ? quota.snapshot() : null;
      },
      denied(rawName, input) {
        const toolName = safeToolName(rawName);
        const safeName = toolName;
        let argsHash = null;
        try { argsHash = hashArgs(safeName, canonicalizeJson(input ?? {})); } catch { /* unhashable args */ }
        emit({
          ...base(toolName), decision: 'denied', argsHash, keyId, cacheHit: false, noCache,
          status: 'denied', errorCode: 'TOOL_DENIED', durationMs: 0, responseBytes: 0,
        });
      },
      planEvent({
        toolName: rawName,
        planId,
        planSha256,
        canonicalArgs,
        decision = 'allowed',
        status = 'ok',
        errorCode = null,
        preconditionStatus = null,
        preconditionsChecked = 0,
      } = {}) {
        const toolName = safeToolName(rawName);
        let argsHash = null;
        if (typeof canonicalArgs === 'string') {
          try { argsHash = hashArgs(toolName, canonicalArgs); } catch { /* ignore */ }
        }
        emit({
          ...base(toolName),
          decision,
          argsHash,
          keyId,
          cacheHit: false,
          noCache: true,
          status,
          errorCode,
          durationMs: 0,
          responseBytes: 0,
          planId: sanitizeTag(planId),
          planSha256: typeof planSha256 === 'string' ? planSha256 : null,
          preconditionStatus,
          preconditionsChecked,
        });
      },
      call(rawName, input, invoke, signal) {
        const toolName = safeToolName(rawName);
        const head = base(toolName);
        const startedAt = Date.now();
        let argsHash = null;
        let snapshot;
        const scope = { noCache, cacheHit: false };
        let settled = false;
        const finish = (outcome) => {
          if (settled) return;
          settled = true;
          emit({
            ...head, decision: outcome.decision ?? 'allowed', argsHash, keyId, cacheHit: scope.cacheHit, noCache,
            status: outcome.status, errorCode: outcome.errorCode ?? null,
            durationMs: Date.now() - startedAt, responseBytes: outcome.responseBytes ?? 0,
          });
        };
        try {
          const snap = snapshotArgs(input);
          snapshot = snap.value;
          argsHash = hashArgs(toolName, snap.canonical);
        } catch (e) {
          finish({ status: 'error', errorCode: e instanceof RangeError ? 'ARGS_TOO_DEEP' : 'ARGS_INVALID' });
          // Same shape as an upstream failure: a rejected promise, never a sync throw.
          return Promise.reject(e);
        }
        if (signal?.aborted) {
          // Host already aborted: never dispatch, so the receipt cannot disagree with what ran.
          finish(classifyError(null, signal));
          return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
        }
        // Opt-in quota admission (v1.10.0): rejection happens before the in-flight
        // registration and before any counter moves, so nothing reaches upstream.
        let quotaCall = null;
        if (quota) {
          const rejected = quota.beforeCall(toolName);
          if (rejected) {
            finish({ decision: 'denied', status: 'error', errorCode: rejected.code, responseBytes: 0 });
            return Promise.reject(rejected);
          }
          quotaCall = quota.beginCall(toolName);
        }
        const effectiveSignal = quotaCall?.signal ? mergeSignals(signal, quotaCall.signal) : signal;
        let done = () => {};
        let released = false;
        const onAbort = () => { finish(classifyError(null, effectiveSignal)); done(); };
        const abortNow = () => {
          // A run that already timed out keeps its timeout classification even when close()
          // settles the in-flight set first; an untouched run keeps the plain aborted code.
          finish(effectiveSignal?.aborted ? classifyError(null, effectiveSignal) : { status: 'aborted', errorCode: 'ABORTED' });
          done();
        };
        inflight.add(abortNow);
        effectiveSignal?.addEventListener('abort', onAbort, { once: true });
        // Release exactly once: onAbort fires synchronously while the transport rejection
        // arrives later, and a second release would free another call's in-flight slot.
        done = () => {
          if (released) return;
          released = true;
          inflight.delete(abortNow);
          effectiveSignal?.removeEventListener?.('abort', onAbort);
          quotaCall?.cleanup();
          if (quota) quota.release();
        };
        const extraSignal = quotaCall?.signal ?? undefined;
        const budget = quota ? quota.byteBudget() : null;
        const settleUpstream = (value) => {
          const bytes = measureBytes(value);
          return { bytes, over: quota ? quota.chargeUpstream(bytes) : null };
        };
        let result;
        try {
          result = callScope.run(scope, () => invoke(snapshot, extraSignal, budget));
        } catch (e) {
          const finalErr = normalizeSubcallTimeoutError(e, quotaCall?.signal);
          done();
          finish(classifyError(finalErr, effectiveSignal));
          throw finalErr;
        }
        if (!result || typeof result.then !== 'function') {
          if (quotaCall?.signal?.aborted && quotaCall.signal.reason instanceof SubcallTimeoutError) {
            done();
            finish(classifyError(quotaCall.signal.reason, effectiveSignal));
            return Promise.reject(quotaCall.signal.reason);
          }
          const { bytes, over } = settled ? { bytes: 0, over: null } : settleUpstream(result);
          done();
          if (over) {
            finish({ status: 'error', errorCode: over.code, responseBytes: bytes });
            return Promise.reject(over);
          }
          finish({ status: 'ok', responseBytes: bytes });
          return result;
        }
        return result.then(
          (value) => {
            if (quotaCall?.signal?.aborted && quotaCall.signal.reason instanceof SubcallTimeoutError) {
              done();
              finish(classifyError(quotaCall.signal.reason, effectiveSignal));
              throw quotaCall.signal.reason;
            }
            const { bytes, over } = settled ? { bytes: 0, over: null } : settleUpstream(value);
            done();
            if (over !== null && over !== undefined) {
              finish({ status: 'error', errorCode: over.code, responseBytes: bytes });
              throw over;
            }
            finish({ status: 'ok', responseBytes: bytes });
            return value;
          },
          (e) => {
            // A rejection that arrives after the receipt closed must not touch the snapshot.
            if (!settled && quota && e && e.code === QUOTA_CODES.UPSTREAM_BYTES) quota.noteStreamExceeded();
            const finalErr = normalizeSubcallTimeoutError(e, quotaCall?.signal);
            done();
            finish(classifyError(finalErr, effectiveSignal));
            throw finalErr;
          },
        );
      },
    };
  }

  const flush = async () => { while (pending.size > 0) await Promise.allSettled([...pending]); };
  let closing = null;

  return {
    keyId,
    forRun,
    flush,
    close() {
      // Memoized: overlapping close() calls share one shutdown and close the fd once.
      if (closing) return closing;
      closing = (async () => {
        await flush();
        // Fire-and-forget calls still running: record a terminal receipt before the sink closes.
        for (const abortNow of [...inflight]) abortNow();
        inflight.clear();
        await flush();
        closed = true;
        const handle = fd;
        fd = null;
        if (handle !== null) { try { closeSync(handle); } catch { /* already closed */ } }
      })();
      return closing;
    },
  };
}

// Builds the per-run dispatch used by every front-end. Returns null when neither
// auditing nor noCache is requested, so the default path is byte-for-byte unchanged.
export function createRunDispatch({ auditor = null, runId, metaCorrelationId = null, noCache = false, quotas = null } = {}) {
  // Opt-in per-run quota limits (v1.10.0). Absent limits keep the v1.9.1 path untouched.
  const limits = normalizeQuotaLimits(quotas);
  if (!auditor && !noCache && !limits) return null;
  if (auditor) {
    return auditor.forRun({ runId, metaCorrelationId, noCache, quota: limits ? createQuotaGate(limits) : null });
  }
  if (limits) {
    return createQuotaDispatch(limits, {
      wrapInvoke: (fn) => callScope.run({ noCache, cacheHit: false }, fn),
    });
  }
  return {
    denied() {},
    call(_toolName, input, invoke) {
      return callScope.run({ noCache, cacheHit: false }, () => invoke(input));
    },
  };
}
