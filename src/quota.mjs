// Opt-in host-side per-run quotas (v1.10.0).
//
// A quota gate lives inside one run's closure (created by createRunDispatch); there
// are no module-level counters. With no limits configured the dispatch stays
// byte-for-byte identical to v1.9.1, because no gate is created at all.

import { mergeSignals } from './core.mjs';

export const QUOTA_CODES = Object.freeze({
  TOOL_CALLS: 'QUOTA_TOOL_CALLS',
  UPSTREAM_BYTES: 'QUOTA_UPSTREAM_BYTES',
  INFLIGHT: 'QUOTA_INFLIGHT',
  SUBCALL_TIMEOUT: 'SUBCALL_TIMEOUT',
});

export const QUOTA_FIELDS = Object.freeze(['maxToolCalls', 'maxUpstreamBytes', 'maxInflight', 'subcallTimeoutMs']);

// Internal per-call option key. Carries the remaining upstream byte budget to
// transports that read chunked responses; symbol keys survive object spread.
export const QUOTA_BUDGET = Symbol('codemode.quotaBudget');

export class QuotaError extends Error {
  constructor(code, message, { toolName = null, limit = null } = {}) {
    super(message);
    this.name = 'QuotaError';
    this.code = code;
    if (toolName !== null) this.toolName = toolName;
    if (limit !== null) this.limit = limit;
  }
}

export class SubcallTimeoutError extends Error {
  constructor(timeoutMs, toolName = null, options = undefined) {
    super(
      `sub-call${toolName ? ` "${toolName}"` : ''} exceeded subcallTimeoutMs (${timeoutMs}ms)`,
      options,
    );
    this.name = 'SubcallTimeoutError';
    this.code = QUOTA_CODES.SUBCALL_TIMEOUT;
    this.timeoutMs = timeoutMs;
    if (toolName !== null) this.toolName = toolName;
  }
}

// When the per-call timeout signal aborted this sub-call, transport layers often
// reject with a generic ToolCallError("... aborted") or AbortError. Preserve the
// stable SUBCALL_TIMEOUT code and actionable message while keeping the original
// transport error as `cause`.
export function normalizeSubcallTimeoutError(err, callSignal) {
  if (!callSignal?.aborted) return err;
  const reason = callSignal.reason;
  if (!(reason instanceof SubcallTimeoutError)) return err;
  if (err instanceof SubcallTimeoutError && err.code === QUOTA_CODES.SUBCALL_TIMEOUT) return err;
  return new SubcallTimeoutError(
    reason.timeoutMs,
    reason.toolName ?? null,
    err !== undefined && err !== null ? { cause: err } : undefined,
  );
}

export function isQuotaErrorCode(code) {
  return code === QUOTA_CODES.TOOL_CALLS
    || code === QUOTA_CODES.UPSTREAM_BYTES
    || code === QUOTA_CODES.INFLIGHT
    || code === QUOTA_CODES.SUBCALL_TIMEOUT;
}

export function normalizeQuotaLimits(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('quota limits must be an object');
  }
  const limits = {};
  for (const field of QUOTA_FIELDS) {
    const value = raw[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
      throw new RangeError(`${field} must be a positive integer`);
    }
    limits[field] = value;
  }
  return Object.keys(limits).length > 0 ? Object.freeze(limits) : null;
}

const MAX_NAME_CHARS = 256;
function safeToolName(name) {
  // eslint-disable-next-line no-control-regex
  return String(name).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').slice(0, MAX_NAME_CHARS);
}

export function measureBytes(value) {
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return text === undefined ? 0 : Buffer.byteLength(text, 'utf8');
  } catch {
    return 0;
  }
}

export function createQuotaGate(limits) {
  if (!limits) return null;
  const used = { toolCalls: 0, upstreamBytes: 0 };
  const rejected = { toolCalls: 0, upstreamBytes: 0, inflight: 0, timeouts: 0 };
  let inflight = 0;
  let inflightPeak = 0;

  return {
    limits,
    // Deterministic pre-dispatch admission. On rejection neither counter moves, so
    // an over-quota attempt can be retried once the run grows or never dispatched at all.
    beforeCall(toolName) {
      const name = safeToolName(toolName);
      if (limits.maxToolCalls !== undefined && used.toolCalls >= limits.maxToolCalls) {
        rejected.toolCalls += 1;
        return new QuotaError(
          QUOTA_CODES.TOOL_CALLS,
          `quota exceeded: maxToolCalls ${limits.maxToolCalls} reached before dispatching "${name}"`,
          { toolName: name, limit: limits.maxToolCalls },
        );
      }
      if (limits.maxUpstreamBytes !== undefined && used.upstreamBytes >= limits.maxUpstreamBytes) {
        rejected.upstreamBytes += 1;
        return new QuotaError(
          QUOTA_CODES.UPSTREAM_BYTES,
          `quota exceeded: maxUpstreamBytes ${limits.maxUpstreamBytes} reached before dispatching "${name}"`,
          { toolName: name, limit: limits.maxUpstreamBytes },
        );
      }
      if (limits.maxInflight !== undefined && inflight >= limits.maxInflight) {
        rejected.inflight += 1;
        return new QuotaError(
          QUOTA_CODES.INFLIGHT,
          `quota exceeded: maxInflight ${limits.maxInflight} concurrent sub-calls reached before dispatching "${name}"`,
          { toolName: name, limit: limits.maxInflight },
        );
      }
      used.toolCalls += 1;
      inflight += 1;
      if (inflight > inflightPeak) inflightPeak = inflight;
      return null;
    },
    // Per-call timeout controller. Its signal is merged with the run's signal by the
    // dispatch, so only this sub-call aborts and the transport sees the abort.
    beginCall(toolName) {
      const ms = limits.subcallTimeoutMs;
      if (ms === undefined) return { signal: null, cleanup() {} };
      const controller = new AbortController();
      const name = safeToolName(toolName);
      const timer = setTimeout(() => {
        rejected.timeouts += 1;
        controller.abort(new SubcallTimeoutError(ms, name));
      }, ms);
      return {
        signal: controller.signal,
        cleanup() { clearTimeout(timer); },
      };
    },
    byteBudget() {
      if (limits.maxUpstreamBytes === undefined) return null;
      return Math.max(0, limits.maxUpstreamBytes - used.upstreamBytes);
    },
    chargeUpstream(bytes) {
      const n = Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : 0;
      used.upstreamBytes += n;
      if (limits.maxUpstreamBytes !== undefined && used.upstreamBytes > limits.maxUpstreamBytes) {
        rejected.upstreamBytes += 1;
        return new QuotaError(
          QUOTA_CODES.UPSTREAM_BYTES,
          `quota exceeded: response pushed upstream bytes past maxUpstreamBytes ${limits.maxUpstreamBytes}`,
          { limit: limits.maxUpstreamBytes },
        );
      }
      return null;
    },
    // A chunked transport (MCP HTTP) aborted mid-stream once the budget was crossed:
    // the gate records the cap as consumed instead of the unknown final size.
    noteStreamExceeded() {
      const max = limits.maxUpstreamBytes;
      if (max !== undefined) used.upstreamBytes = Math.max(used.upstreamBytes, max);
      rejected.upstreamBytes += 1;
    },
    release() {
      if (inflight > 0) inflight -= 1;
    },
    snapshot() {
      return {
        limits: { ...limits },
        used: { toolCalls: used.toolCalls, upstreamBytes: used.upstreamBytes },
        inflightPeak,
        rejected: { ...rejected },
      };
    },
  };
}

// Quota-only dispatch (no auditor, no noCache): same enforcement, no receipts.
export function createQuotaDispatch(limits, { wrapInvoke = null } = {}) {
  const gate = createQuotaGate(limits);
  if (!gate) return null;
  return {
    quotaStats() { return gate.snapshot(); },
    denied() {},
    call(toolName, input, invoke, signal) {
      const rejected = gate.beforeCall(toolName);
      if (rejected) return Promise.reject(rejected);
      const call = gate.beginCall(toolName);
      const effectiveSignal = call.signal ? mergeSignals(signal, call.signal) : signal;
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        effectiveSignal?.removeEventListener?.('abort', cleanup);
        call.cleanup();
        gate.release();
      };
      effectiveSignal?.addEventListener('abort', cleanup, { once: true });
      const budget = gate.byteBudget();
      const dispatchInvoke = () => invoke(input, call.signal ?? undefined, budget);
      let result;
      try {
        result = wrapInvoke ? wrapInvoke(dispatchInvoke) : dispatchInvoke();
      } catch (e) {
        const finalErr = normalizeSubcallTimeoutError(e, call.signal);
        cleanup();
        throw finalErr;
      }
      if (!result || typeof result.then !== 'function') {
        if (call.signal?.aborted && call.signal.reason instanceof SubcallTimeoutError) {
          cleanup();
          return Promise.reject(call.signal.reason);
        }
        const over = settled ? null : gate.chargeUpstream(measureBytes(result));
        cleanup();
        if (over) return Promise.reject(over);
        return result;
      }
      return result.then(
        (value) => {
          if (call.signal?.aborted && call.signal.reason instanceof SubcallTimeoutError) {
            cleanup();
            throw call.signal.reason;
          }
          // A late promise after an abort/timeout must not mutate the settled snapshot.
          const over = settled ? null : gate.chargeUpstream(measureBytes(value));
          cleanup();
          if (over) throw over;
          return value;
        },
        (e) => {
          if (!settled && e instanceof QuotaError && e.code === QUOTA_CODES.UPSTREAM_BYTES) gate.noteStreamExceeded();
          const finalErr = normalizeSubcallTimeoutError(e, call.signal);
          cleanup();
          throw finalErr;
        },
      );
    },
  };
}
