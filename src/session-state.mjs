// Bounded in-RAM session scratchpad (zero dependencies, memory-only, never persisted to disk).
// Values are stored as serialized JSON strings so reads/writes always clone safely and
// byte budgets are enforced deterministically on UTF-8 serialized size.

export const DEFAULT_MAX_STATE_KEYS = 64;
export const DEFAULT_MAX_STATE_BYTES = 2 * 1024 * 1024;
export const MAX_STATE_KEY_CHARS = 256;
export const STATE_LIMIT_EXCEEDED = 'STATE_LIMIT_EXCEEDED';

export class SessionStateLimitError extends RangeError {
  constructor(message) {
    super(message);
    this.name = 'SessionStateLimitError';
    this.code = STATE_LIMIT_EXCEEDED;
  }
}

export function isStateLimitErrorCode(code) {
  return code === STATE_LIMIT_EXCEEDED;
}

const SESSION_STATE_RPC_SYM = Symbol('codemode.sessionStateRpc');

function assertStateKey(op, key) {
  if (typeof key !== 'string' || key.length === 0) {
    throw new TypeError(`state.${op}: key must be a non-empty string`);
  }
  if (key.length > MAX_STATE_KEY_CHARS) {
    throw new SessionStateLimitError(`state.${op}: key length exceeds ${MAX_STATE_KEY_CHARS} chars`);
  }
}

export function createSessionState({
  maxKeys = DEFAULT_MAX_STATE_KEYS,
  maxTotalBytes = DEFAULT_MAX_STATE_BYTES,
} = {}) {
  if (!Number.isSafeInteger(maxKeys) || maxKeys < 1) {
    throw new RangeError('createSessionState: maxKeys must be a positive integer');
  }
  if (!Number.isSafeInteger(maxTotalBytes) || maxTotalBytes < 1) {
    throw new RangeError('createSessionState: maxTotalBytes must be a positive integer');
  }

  const entries = new Map();
  let totalBytes = 0;

  function checkCapacity(key, json) {
    const prev = entries.get(key);
    if (prev === undefined && entries.size >= maxKeys) {
      throw new SessionStateLimitError(`state.set: maxKeys limit (${maxKeys}) exceeded`);
    }
    const bytes = Buffer.byteLength(key, 'utf8') + Buffer.byteLength(json, 'utf8');
    const nextTotalBytes = totalBytes - (prev ? prev.bytes : 0) + bytes;
    if (nextTotalBytes > maxTotalBytes) {
      throw new SessionStateLimitError(`state.set: maxTotalBytes limit (${maxTotalBytes} bytes) exceeded`);
    }
    return { bytes, nextTotalBytes };
  }

  const state = {
    get(key) {
      assertStateKey('get', key);
      const entry = entries.get(key);
      return entry === undefined ? undefined : JSON.parse(entry.json);
    },
    set(key, value) {
      assertStateKey('set', key);
      let json;
      try {
        json = JSON.stringify(value);
      } catch (err) {
        throw new TypeError(`state.set: value must be JSON-serializable: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (json === undefined) {
        throw new TypeError('state.set: value must be JSON-serializable (use state.delete(key) to remove a key)');
      }
      const { bytes, nextTotalBytes } = checkCapacity(key, json);
      entries.set(key, { json, bytes });
      totalBytes = nextTotalBytes;
    },
    delete(key) {
      assertStateKey('delete', key);
      const prev = entries.get(key);
      if (prev === undefined) return false;
      entries.delete(key);
      totalBytes -= prev.bytes;
      return true;
    },
    keys() {
      return [...entries.keys()];
    },
    clear() {
      entries.clear();
      totalBytes = 0;
    },
  };

  Object.defineProperty(state, SESSION_STATE_RPC_SYM, {
    value: (req) => {
      switch (req.op) {
        case 'get': {
          assertStateKey('get', req.key);
          const entry = entries.get(req.key);
          return entry === undefined ? { found: false } : { found: true, valueJson: entry.json };
        }
        case 'set': {
          assertStateKey('set', req.key);
          if (typeof req.valueJson !== 'string' || req.valueJson.length === 0) {
            throw new TypeError('state.set: value must be JSON-serializable (use state.delete(key) to remove a key)');
          }
          // Enforce key/byte caps before JSON.parse so an oversized RPC cannot spend CPU parsing.
          const { bytes, nextTotalBytes } = checkCapacity(req.key, req.valueJson);
          try {
            JSON.parse(req.valueJson);
          } catch (err) {
            throw new TypeError(`state.set: value must be JSON-serializable: ${err instanceof Error ? err.message : String(err)}`);
          }
          entries.set(req.key, { json: req.valueJson, bytes });
          totalBytes = nextTotalBytes;
          return {};
        }
        case 'delete':
          return { deleted: state.delete(req.key) };
        case 'keys':
          return { keys: state.keys() };
        case 'clear':
          state.clear();
          return {};
        default:
          throw new TypeError(`state: unsupported operation "${String(req.op)}"`);
      }
    },
    enumerable: false,
    configurable: false,
    writable: false,
  });

  return Object.freeze(state);
}

export function applySessionStateRpc(state, req) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('state is not available in this execution');
  }
  if (!req || typeof req !== 'object') {
    throw new TypeError('state RPC request must be an object');
  }
  if (typeof state[SESSION_STATE_RPC_SYM] === 'function') {
    return state[SESSION_STATE_RPC_SYM](req);
  }
  switch (req.op) {
    case 'get': {
      const value = state.get(req.key);
      return value === undefined ? { found: false } : { found: true, valueJson: JSON.stringify(value) };
    }
    case 'set': {
      if (typeof req.valueJson !== 'string' || req.valueJson.length === 0) {
        throw new TypeError('state.set: value must be JSON-serializable (use state.delete(key) to remove a key)');
      }
      state.set(req.key, JSON.parse(req.valueJson));
      return {};
    }
    case 'delete':
      return { deleted: Boolean(state.delete(req.key)) };
    case 'keys':
      return { keys: state.keys() };
    case 'clear':
      state.clear();
      return {};
    default:
      throw new TypeError(`state: unsupported operation "${String(req.op)}"`);
  }
}
