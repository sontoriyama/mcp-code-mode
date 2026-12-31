// Out-of-band audit receipts for tool sub-calls (v1.9.0).
//
// Receipts are produced ONLY by the host, at the single point where a sub-call is
// dispatched (after the --allow-tools check, around cache + transport). Programs and
// the QuickJS sandbox never see the sink, the HMAC key or the receipt object, and a
// receipt never carries raw arguments, payloads, error messages or the key: only an
// HMAC of the canonical arguments, sizes, timings and short sanitized codes.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, constants as fsConstants, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, writeSync } from 'node:fs';
import { resolve } from 'node:path';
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
export const DEFAULT_MAX_AUDIT_VERIFY_BYTES = 256 * 1024 * 1024;

export const AUDIT_VERIFY_CODES = Object.freeze({
  KEY_REQUIRED: 'AUDIT_KEY_REQUIRED',
  KEY_INVALID: 'AUDIT_KEY_INVALID',
  FILE_ERROR: 'AUDIT_FILE_ERROR',
  INVALID_JSON: 'AUDIT_INVALID_JSON',
  INVALID_SCHEMA: 'AUDIT_INVALID_SCHEMA',
  UNSIGNED_RECEIPT: 'AUDIT_UNSIGNED_RECEIPT',
  KEY_ID_MISMATCH: 'AUDIT_KEY_ID_MISMATCH',
  HMAC_MISMATCH: 'AUDIT_HMAC_MISMATCH',
  DUPLICATE_CALL_ID: 'AUDIT_DUPLICATE_CALL_ID',
  MISSING_CALL_ID: 'AUDIT_MISSING_CALL_ID',
});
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
// of the host audit key(s) before handing an inherited env to a child process.
export function stripInheritedAuditKey(env) {
  if (!env || typeof env !== 'object') return env;
  for (const k of Object.keys(env)) {
    const upper = k.toUpperCase();
    if (upper === 'MCP_AUDIT_HMAC_KEY' || upper === 'MCP_AUDIT_HMAC_KEYS') delete env[k];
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

function decodeStrictAuditKeyText(raw, label = 'MCP_AUDIT_HMAC_KEY') {
  const text = String(raw).trim();
  // Strict formats only: Buffer.from silently drops invalid characters, which would yield a corrupt key.
  let decoded;
  if (text.length > 0 && /^[0-9a-fA-F]+$/.test(text) && text.length % 2 === 0) {
    decoded = Buffer.from(text, 'hex');
  } else if (text.length > 0 && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) {
    decoded = Buffer.from(text, 'base64');
  } else {
    const err = new RangeError(`${label} must be strict hex or base64`);
    err.code = AUDIT_VERIFY_CODES.KEY_INVALID;
    throw err;
  }
  if (decoded.length < MIN_HMAC_KEY_BYTES) {
    const err = new RangeError(`${label} must decode (hex or base64) to at least ${MIN_HMAC_KEY_BYTES} bytes`);
    err.code = AUDIT_VERIFY_CODES.KEY_INVALID;
    throw err;
  }
  return decoded;
}

function normalizeBinaryAuditKey(key, label = 'auditHmacKey') {
  if (!(key instanceof Uint8Array)) {
    const err = new TypeError(`${label} must be a Buffer or Uint8Array`);
    err.code = AUDIT_VERIFY_CODES.KEY_INVALID;
    throw err;
  }
  if (key.length < MIN_HMAC_KEY_BYTES) {
    const err = new RangeError(`${label} must be at least ${MIN_HMAC_KEY_BYTES} bytes`);
    err.code = AUDIT_VERIFY_CODES.KEY_INVALID;
    throw err;
  }
  return Buffer.from(key);
}

export function resolveAuditKey({ key, env = process.env } = {}) {
  if (key !== undefined && key !== null) {
    return normalizeBinaryAuditKey(key, 'auditHmacKey');
  }
  const raw = env?.MCP_AUDIT_HMAC_KEY;
  if (raw !== undefined && raw !== '') {
    return decodeStrictAuditKeyText(raw, 'MCP_AUDIT_HMAC_KEY');
  }
  return randomBytes(MIN_HMAC_KEY_BYTES);
}

export function computeAuditKeyId(key) {
  const buf = normalizeBinaryAuditKey(key, 'auditHmacKey');
  return createHash('sha256')
    .update('mcp-code-mode:audit-key-id:v1\0')
    .update(buf)
    .digest('hex')
    .slice(0, 16);
}

function computeReceiptMacBuffer(key, receipt) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    throw new TypeError('audit receipt must be a plain object');
  }
  const { receiptMac: _ignored, ...payload } = receipt;
  const canonical = canonicalizeJson(payload);
  return createHmac('sha256', key)
    .update('mcp-code-mode:receipt:v1\0')
    .update(canonical, 'utf8')
    .digest();
}

export function computeReceiptMac(key, receipt) {
  const buf = normalizeBinaryAuditKey(key, 'auditHmacKey');
  return `hmac-sha256:${computeReceiptMacBuffer(buf, receipt).toString('hex')}`;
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

// Capture the active call scope so a deferred host callback (a worker RPC) keeps the
// run's noCache/cacheHit flags even when the runtime drops the async context.
export function captureCallScope() {
  const store = callScope.getStore();
  return (fn) => (store ? callScope.run(store, fn) : fn());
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
  const keyId = computeAuditKeyId(key);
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

  const emit = (rawReceipt) => {
    if (closed) return;
    const receipt = {
      ...rawReceipt,
      receiptMac: `hmac-sha256:${computeReceiptMacBuffer(key, rawReceipt).toString('hex')}`,
    };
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

// ---------------------------------------------------------------------------
// Offline HMAC verification (verify-audit / --verify-audit)
// ---------------------------------------------------------------------------

const VALID_DECISIONS = new Set(['allowed', 'denied']);
const VALID_STATUSES = new Set(['ok', 'denied', 'error', 'timeout', 'aborted']);
const HMAC_PREFIX = 'hmac-sha256:';
const HMAC_RE = /^hmac-sha256:[0-9a-f]{64}$/;
const KEY_ID_RE = /^[0-9a-f]{16}$/;

function resolveVerifyAuditKeyring({ hmacKey, hmacKeys, env = process.env } = {}) {
  const keyring = new Map();
  const addBuf = (buf) => {
    const id = computeAuditKeyId(buf);
    if (!keyring.has(id)) keyring.set(id, buf);
  };
  if (hmacKey !== undefined && hmacKey !== null) {
    addBuf(normalizeBinaryAuditKey(hmacKey, 'hmacKey'));
  }
  if (hmacKeys !== undefined && hmacKeys !== null) {
    if (!Array.isArray(hmacKeys)) {
      const err = new TypeError('hmacKeys must be an array of Buffers or Uint8Arrays');
      err.code = AUDIT_VERIFY_CODES.KEY_INVALID;
      throw err;
    }
    for (let i = 0; i < hmacKeys.length; i += 1) {
      addBuf(normalizeBinaryAuditKey(hmacKeys[i], `hmacKeys[${i}]`));
    }
  }
  const rawSingle = env?.MCP_AUDIT_HMAC_KEY;
  if (rawSingle !== undefined && rawSingle !== '') {
    addBuf(decodeStrictAuditKeyText(rawSingle, 'MCP_AUDIT_HMAC_KEY'));
  }
  const rawMulti = env?.MCP_AUDIT_HMAC_KEYS;
  if (rawMulti !== undefined && rawMulti !== '') {
    const items = String(rawMulti).split(',').map((s) => s.trim()).filter(Boolean);
    if (items.length === 0) {
      const err = new RangeError('MCP_AUDIT_HMAC_KEYS must contain at least one strict hex or base64 key');
      err.code = AUDIT_VERIFY_CODES.KEY_INVALID;
      throw err;
    }
    for (let i = 0; i < items.length; i += 1) {
      addBuf(decodeStrictAuditKeyText(items[i], `MCP_AUDIT_HMAC_KEYS[${i}]`));
    }
  }
  if (keyring.size === 0) {
    const err = new Error('MCP_AUDIT_HMAC_KEY (or MCP_AUDIT_HMAC_KEYS) is required for offline audit verification');
    err.code = AUDIT_VERIFY_CODES.KEY_REQUIRED;
    throw err;
  }
  return keyring;
}

function validateReceiptSchema(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return 'receipt must be a JSON object';
  }
  if (obj.schemaVersion !== AUDIT_SCHEMA_VERSION) {
    return `unsupported schemaVersion (expected ${AUDIT_SCHEMA_VERSION})`;
  }
  if (typeof obj.timestamp !== 'string' || obj.timestamp.length === 0 || !Number.isFinite(Date.parse(obj.timestamp))) {
    return 'timestamp must be a valid ISO-8601 string';
  }
  if (typeof obj.runId !== 'string' || obj.runId.length === 0 || obj.runId.length > MAX_TAG_CHARS) {
    return 'runId must be a non-empty string';
  }
  if (!Number.isSafeInteger(obj.callId) || obj.callId < 1) {
    return 'callId must be a positive integer';
  }
  if (obj.metaCorrelationId !== null && typeof obj.metaCorrelationId !== 'string') {
    return 'metaCorrelationId must be string or null';
  }
  if (obj.actor !== null && typeof obj.actor !== 'string') {
    return 'actor must be string or null';
  }
  if (obj.server !== null && typeof obj.server !== 'string') {
    return 'server must be string or null';
  }
  if (typeof obj.toolName !== 'string' || obj.toolName.length > MAX_NAME_CHARS) {
    return 'toolName must be a string up to 256 chars';
  }
  if (!VALID_DECISIONS.has(obj.decision)) {
    return 'decision must be "allowed" or "denied"';
  }
  if (obj.argsHash !== null && (typeof obj.argsHash !== 'string' || !HMAC_RE.test(obj.argsHash))) {
    return 'argsHash must be null or "hmac-sha256:<64-hex>"';
  }
  if (typeof obj.keyId !== 'string' || !KEY_ID_RE.test(obj.keyId)) {
    return 'keyId must be a 16-char lowercase hex digest';
  }
  if (typeof obj.cacheHit !== 'boolean' || typeof obj.noCache !== 'boolean') {
    return 'cacheHit and noCache must be booleans';
  }
  if (!VALID_STATUSES.has(obj.status)) {
    return 'status must be one of: ok, denied, error, timeout, aborted';
  }
  if (obj.errorCode !== null && typeof obj.errorCode !== 'string') {
    return 'errorCode must be string or null';
  }
  if (typeof obj.durationMs !== 'number' || !Number.isFinite(obj.durationMs) || obj.durationMs < 0) {
    return 'durationMs must be a non-negative finite number';
  }
  if (!Number.isSafeInteger(obj.responseBytes) || obj.responseBytes < 0) {
    return 'responseBytes must be a non-negative safe integer';
  }
  if (obj.planId !== undefined && obj.planId !== null && typeof obj.planId !== 'string') {
    return 'planId must be string or null';
  }
  if (obj.planSha256 !== undefined && obj.planSha256 !== null && typeof obj.planSha256 !== 'string') {
    return 'planSha256 must be string or null';
  }
  if (obj.preconditionStatus !== undefined && obj.preconditionStatus !== null && typeof obj.preconditionStatus !== 'string') {
    return 'preconditionStatus must be string or null';
  }
  if (obj.preconditionsChecked !== undefined && (!Number.isSafeInteger(obj.preconditionsChecked) || obj.preconditionsChecked < 0)) {
    return 'preconditionsChecked must be a non-negative integer';
  }
  return null;
}

function verifyAuditContentWithKeyring(ndjsonText, keyring, { summary = false } = {}) {
  if (typeof ndjsonText !== 'string') {
    throw new TypeError('verifyAuditContent requires an NDJSON string');
  }
  if (ndjsonText === '') {
    const empty = {
      ok: true,
      schemaVersion: AUDIT_SCHEMA_VERSION,
      receipts: 0,
      runs: 0,
      keyIds: [],
    };
    if (summary) {
      empty.summary = {
        receipts: 0,
        runs: 0,
        byStatus: {},
        byDecision: {},
        byServer: {},
        totalResponseBytes: 0,
        maxCallsPerRun: 0,
        maxBytesPerRun: 0,
        deniedCount: 0,
        deniedTools: [],
      };
    }
    return empty;
  }
  const rawLines = ndjsonText.split(/\r?\n/);
  if (rawLines[rawLines.length - 1] === '') rawLines.pop();

  const runs = new Map();
  const usedKeyIds = [];
  const usedKeyIdSet = new Set();
  const byStatus = Object.create(null);
  const byDecision = Object.create(null);
  const byServer = Object.create(null);
  const deniedToolSet = new Set();
  let deniedToolsTruncated = false;
  let totalResponseBytes = 0;
  let deniedCount = 0;
  let verifiedReceipts = 0;

  const fail = (code, line, message, extra = {}) => ({
    ok: false,
    schemaVersion: AUDIT_SCHEMA_VERSION,
    verifiedReceipts,
    error: { code, line, message, ...extra },
  });

  for (let i = 0; i < rawLines.length; i += 1) {
    const lineNo = i + 1;
    const rawLine = rawLines[i];
    if (rawLine.trim() === '') {
      return fail(AUDIT_VERIFY_CODES.INVALID_JSON, lineNo, `Empty NDJSON line at line ${lineNo}`);
    }
    let obj;
    try {
      obj = JSON.parse(rawLine);
    } catch {
      return fail(AUDIT_VERIFY_CODES.INVALID_JSON, lineNo, `Malformed JSON at line ${lineNo}`);
    }

    const schemaErr = validateReceiptSchema(obj);
    if (schemaErr !== null) {
      return fail(AUDIT_VERIFY_CODES.INVALID_SCHEMA, lineNo, `Invalid audit receipt at line ${lineNo}: ${schemaErr}`);
    }

    if (obj.receiptMac === undefined || obj.receiptMac === null) {
      return fail(
        AUDIT_VERIFY_CODES.UNSIGNED_RECEIPT,
        lineNo,
        `Receipt at line ${lineNo} is missing receiptMac (unsigned or downgraded record)`,
      );
    }
    if (typeof obj.receiptMac !== 'string' || !HMAC_RE.test(obj.receiptMac)) {
      return fail(
        AUDIT_VERIFY_CODES.INVALID_SCHEMA,
        lineNo,
        `Invalid receiptMac format at line ${lineNo} (expected "hmac-sha256:<64-hex>")`,
      );
    }

    const matchedKey = keyring.get(obj.keyId);
    if (!matchedKey) {
      return fail(
        AUDIT_VERIFY_CODES.KEY_ID_MISMATCH,
        lineNo,
        `Receipt keyId "${obj.keyId}" at line ${lineNo} does not match any provided HMAC key (wrong key, rotated key omitted from MCP_AUDIT_HMAC_KEYS, or log recorded with an ephemeral key)`,
        { receiptKeyId: obj.keyId, configuredKeyIds: [...keyring.keys()] },
      );
    }

    let expectedBuf;
    try {
      expectedBuf = computeReceiptMacBuffer(matchedKey, obj);
    } catch {
      return fail(AUDIT_VERIFY_CODES.INVALID_SCHEMA, lineNo, `Receipt at line ${lineNo} could not be canonicalized`);
    }
    const actualBuf = Buffer.from(obj.receiptMac.slice(HMAC_PREFIX.length), 'hex');
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
      return fail(
        AUDIT_VERIFY_CODES.HMAC_MISMATCH,
        lineNo,
        `HMAC verification failed at line ${lineNo} (runId="${obj.runId}", callId=${obj.callId})`,
        { runId: obj.runId, callId: obj.callId },
      );
    }

    let runState = runs.get(obj.runId);
    if (!runState) {
      runState = { seen: new Map(), maxCallId: 0, firstLine: lineNo, calls: 0, bytes: 0, denied: 0 };
      runs.set(obj.runId, runState);
    }
    if (runState.seen.has(obj.callId)) {
      return fail(
        AUDIT_VERIFY_CODES.DUPLICATE_CALL_ID,
        lineNo,
        `Duplicate callId ${obj.callId} for runId "${obj.runId}" at line ${lineNo} (first seen at line ${runState.seen.get(obj.callId)})`,
        { runId: obj.runId, callId: obj.callId, previousLine: runState.seen.get(obj.callId) },
      );
    }
    runState.seen.set(obj.callId, lineNo);
    runState.calls += 1;
    runState.bytes += obj.responseBytes;
    if (obj.callId > runState.maxCallId) runState.maxCallId = obj.callId;

    if (summary) {
      byStatus[obj.status] = (byStatus[obj.status] ?? 0) + 1;
      byDecision[obj.decision] = (byDecision[obj.decision] ?? 0) + 1;
      const srvKey = obj.server ?? '_local';
      byServer[srvKey] = (byServer[srvKey] ?? 0) + 1;
      totalResponseBytes += obj.responseBytes;
      if (obj.decision === 'denied' || obj.status === 'denied') {
        deniedCount += 1;
        runState.denied += 1;
        if (deniedToolSet.has(obj.toolName)) {
          // already recorded
        } else if (deniedToolSet.size < 64) {
          deniedToolSet.add(obj.toolName);
        } else {
          deniedToolsTruncated = true;
        }
      }
    }

    if (!usedKeyIdSet.has(obj.keyId)) {
      usedKeyIdSet.add(obj.keyId);
      usedKeyIds.push(obj.keyId);
    }
    verifiedReceipts += 1;
  }

  let maxCallsPerRun = 0;
  let maxBytesPerRun = 0;
  let maxDeniedPerRun = 0;
  for (const [runId, state] of runs.entries()) {
    for (let c = 1; c <= state.maxCallId; c += 1) {
      if (!state.seen.has(c)) {
        return fail(
          AUDIT_VERIFY_CODES.MISSING_CALL_ID,
          state.firstLine,
          `Missing callId ${c} (of 1..${state.maxCallId}) for runId "${runId}" starting near line ${state.firstLine}`,
          { runId, missingCallId: c, maxCallId: state.maxCallId },
        );
      }
    }
    if (state.calls > maxCallsPerRun) maxCallsPerRun = state.calls;
    if (state.bytes > maxBytesPerRun) maxBytesPerRun = state.bytes;
    if (state.denied > maxDeniedPerRun) maxDeniedPerRun = state.denied;
  }

  const out = {
    ok: true,
    schemaVersion: AUDIT_SCHEMA_VERSION,
    receipts: verifiedReceipts,
    runs: runs.size,
    keyIds: usedKeyIds,
  };
  if (summary) {
    out.summary = {
      receipts: verifiedReceipts,
      runs: runs.size,
      byStatus: { ...byStatus },
      byDecision: { ...byDecision },
      byServer: { ...byServer },
      totalResponseBytes,
      maxCallsPerRun,
      maxBytesPerRun,
      maxDeniedPerRun,
      deniedCount,
      deniedTools: [...deniedToolSet],
      ...(deniedToolsTruncated ? { deniedToolsTruncated: true } : {}),
    };
  }
  return out;
}

function readPrivateAuditFile(filePath, maxBytes = DEFAULT_MAX_AUDIT_VERIFY_BYTES) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    const err = new Error('verify-audit requires a file path');
    err.code = AUDIT_VERIFY_CODES.FILE_ERROR;
    throw err;
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    const err = new RangeError('maxBytes must be a positive safe integer');
    err.code = AUDIT_VERIFY_CODES.FILE_ERROR;
    throw err;
  }
  const resolved = resolve(filePath);
  let st;
  try {
    st = lstatSync(resolved);
  } catch (e) {
    const err = new Error(`cannot access audit log "${filePath}": ${e instanceof Error ? e.message : String(e)}`);
    err.code = AUDIT_VERIFY_CODES.FILE_ERROR;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    const err = new Error('audit log path must be a regular file (symlinks and special files are rejected)');
    err.code = AUDIT_VERIFY_CODES.FILE_ERROR;
    throw err;
  }
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = openSync(resolved, flags);
  } catch (e) {
    const err = new Error(`cannot open audit log "${filePath}": ${e instanceof Error ? e.message : String(e)}`);
    err.code = AUDIT_VERIFY_CODES.FILE_ERROR;
    throw err;
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      const err = new Error('audit log path must be a regular file');
      err.code = AUDIT_VERIFY_CODES.FILE_ERROR;
      throw err;
    }
    if (fst.size > maxBytes) {
      const err = new RangeError(`audit log exceeds maximum verification size (${maxBytes} bytes)`);
      err.code = AUDIT_VERIFY_CODES.FILE_ERROR;
      throw err;
    }
    return { resolved, text: readFileSync(fd, 'utf8') };
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

export function verifyAuditContent(ndjsonText, options = {}) {
  if (typeof ndjsonText !== 'string') {
    throw new TypeError('verifyAuditContent requires an NDJSON string');
  }
  const keyring = resolveVerifyAuditKeyring(options);
  return verifyAuditContentWithKeyring(ndjsonText, keyring, { summary: Boolean(options?.summary) });
}

export function verifyAuditLog(filePath, options = {}) {
  // Validate HMAC key(s) once so missing/invalid key configuration fails fast before file I/O.
  const keyring = resolveVerifyAuditKeyring(options);
  const { maxBytes = DEFAULT_MAX_AUDIT_VERIFY_BYTES, summary = false } = options ?? {};
  const { resolved, text } = readPrivateAuditFile(filePath, maxBytes);
  const res = verifyAuditContentWithKeyring(text, keyring, { summary: Boolean(summary) });
  return { file: resolved, ...res };
}
