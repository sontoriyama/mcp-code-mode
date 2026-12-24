// Error payloads crossing the inline worker boundary (v2.10.0, round 1).
// Errors are not structured-cloneable with their class, cause or extra fields, so both sides
// serialize them into a plain payload and revive them on the other side.

const CORE_FIELDS = new Set(['name', 'message', 'stack', 'code', 'exitCode', 'toolName', 'cause', 'isToolCallError']);
const MAX_CAUSE_DEPTH = 3;
const MAX_EXTRA_FIELDS = 16;

function cloneOrString(value) {
  try {
    structuredClone(value);
    return value;
  } catch {
    return String(value);
  }
}

/**
 * @param {unknown} err
 * @param {(err: Error) => boolean} isToolCall host or worker test for tool-call errors
 */
export function serializeErrorPayload(err, isToolCall, depth = 0) {
  if (!(err instanceof Error) && (err === null || typeof err !== 'object' || typeof err.message !== 'string')) {
    return { nonError: true, value: cloneOrString(err) };
  }
  const extra = {};
  let extraCount = 0;
  for (const key of Object.keys(err)) {
    if (CORE_FIELDS.has(key) || extraCount >= MAX_EXTRA_FIELDS) continue;
    const value = err[key];
    if (typeof value === 'function' || typeof value === 'symbol') continue;
    try {
      structuredClone(value);
      extra[key] = value;
      extraCount += 1;
    } catch {
      // Not cloneable (sockets, streams, class instances with functions): dropped.
    }
  }
  const hasCause = err.cause !== undefined && depth < MAX_CAUSE_DEPTH;
  return {
    name: typeof err.name === 'string' && err.name ? err.name : 'Error',
    message: typeof err.message === 'string' ? err.message : String(err),
    ...(typeof err.stack === 'string' ? { stack: err.stack } : {}),
    ...(err.code !== undefined ? { code: cloneOrString(err.code) } : {}),
    ...(err.exitCode !== undefined ? { exitCode: err.exitCode } : {}),
    ...(err.toolName !== undefined ? { toolName: String(err.toolName) } : {}),
    ...(isToolCall(err) ? { isToolCallError: true } : {}),
    ...(extraCount > 0 ? { extra } : {}),
    ...(hasCause ? { cause: serializeErrorPayload(err.cause, isToolCall, depth + 1) } : {}),
  };
}

/** Prototype-chain keys are never copied from a payload (prototype pollution). */
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Copy `extra` fields and the revived `cause` from a payload onto a revived error. */
export function applyErrorExtras(err, payload, revive) {
  if (!err || typeof err !== 'object') return err;
  if (payload.extra) {
    for (const [key, value] of Object.entries(payload.extra)) {
      if (DANGEROUS_KEYS.has(key)) continue;
      if (err[key] === undefined) err[key] = value;
    }
  }
  if (payload.cause !== undefined) {
    Object.defineProperty(err, 'cause', { value: revive(payload.cause), configurable: true, writable: true });
  }
  return err;
}
