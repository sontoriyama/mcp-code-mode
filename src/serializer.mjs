// Result/log serializer for mcp-code-mode (v2.12.0, round 3).
// JSON.stringify turns Map/Set/Error into {} and throws on circular structures or BigInt.
// This serializer keeps a stable, documented shape instead:
//   Map   -> { "$type": "Map", entries: [[key, value], ...] }
//   Set   -> { "$type": "Set", values: [value, ...] }
//   Error -> { name, message, stack }
//   BigInt -> decimal string with the existing "42n" notation
//   circular references -> "[Circular]" (shared non-circular refs stay duplicated).

const CIRCULAR = '[Circular]';
const MAX_DEPTH = 256;

function toJsonValue(value, active, key, depth = 0) {
  if (value === null) return null;
  const kind = typeof value;
  if (kind === 'bigint') return `${value.toString()}n`;
  if (kind !== 'object') return value;

  if (active.has(value)) return CIRCULAR;
  if (depth > MAX_DEPTH) return '[MaxDepth]';

  const isMap = value instanceof Map;
  const isSet = value instanceof Set;
  const isError = value instanceof Error;

  let hasToJSON = false;
  if (!isMap && !isSet && !isError) {
    try {
      hasToJSON = typeof value.toJSON === 'function';
    } catch {
      hasToJSON = false;
    }
  }
  if (hasToJSON) {
    // Register the holder before calling user toJSON() so recursive calls through it see
    // a cycle; a throwing toJSON is a documented serialization error (v093 contract).
    active.add(value);
    let converted;
    try {
      converted = value.toJSON(key);
    } catch (err) {
      throw err;
    } finally {
      active.delete(value);
    }
    if (converted !== value) return toJsonValue(converted, active, key, depth + 1);
  }

  // Boxed primitives keep their native JSON representation: new Number(3) -> 3,
  // new Boolean(false) -> false, new String('hi') -> "hi".
  if (value instanceof Number || value instanceof Boolean || value instanceof String) {
    return value.valueOf();
  }

  if (isError) {
    // Field reads are guarded: a throwing getter on an Error must not abort serialization.
    let name = 'Error';
    try {
      if (typeof value.name === 'string' && value.name) name = value.name;
    } catch {
      // Keep the default name.
    }
    let message = '';
    try {
      const rawMessage = value.message;
      if (typeof rawMessage === 'string') message = rawMessage;
      else if (rawMessage !== undefined && rawMessage !== null) {
        try {
          message = String(rawMessage);
        } catch {
          message = '';
        }
      }
    } catch {
      // Keep the empty message.
    }
    let stack;
    try {
      stack = typeof value.stack === 'string' ? value.stack : `${name}: ${message}`;
    } catch {
      stack = `${name}: ${message}`;
    }
    return { name, message, stack };
  }

  active.add(value);
  try {
    if (isMap) {
      const entries = [];
      for (const [entryKey, entryValue] of value.entries()) {
        let keyLabel = '';
        try {
          keyLabel = typeof entryKey === 'string' ? entryKey : String(entryKey);
        } catch {
          keyLabel = '[UnserializableKey]';
        }
        entries.push([
          toJsonValue(entryKey, active, keyLabel, depth + 1),
          toJsonValue(entryValue, active, keyLabel, depth + 1),
        ]);
      }
      return { $type: 'Map', entries };
    }

    if (isSet) {
      const values = [];
      for (const item of value.values()) {
        const converted = toJsonValue(item, active, key, depth + 1);
        if (converted === undefined || typeof converted === 'function' || typeof converted === 'symbol') continue;
        values.push(converted);
      }
      return { $type: 'Set', values };
    }

    if (Array.isArray(value)) {
      const out = [];
      for (let i = 0; i < value.length; i += 1) {
        let item;
        try {
          item = value[i];
        } catch {
          out.push(null);
          continue;
        }
        const converted = toJsonValue(item, active, String(i), depth + 1);
        out.push(
          converted === undefined || typeof converted === 'function' || typeof converted === 'symbol'
            ? null
            : converted,
        );
      }
      return out;
    }

    const out = {};
    let keys;
    try {
      keys = Object.keys(value);
    } catch {
      return out;
    }
    for (const prop of keys) {
      let propValue;
      try {
        propValue = value[prop];
      } catch {
        continue;
      }
      const converted = toJsonValue(propValue, active, prop, depth + 1);
      if (converted === undefined || typeof converted === 'function' || typeof converted === 'symbol') continue;
      // defineProperty keeps own data properties such as "__proto__" instead of
      // invoking Object.prototype's setter and dropping the entry.
      Object.defineProperty(out, prop, { value: converted, enumerable: true, configurable: true, writable: true });
    }
    return out;
  } finally {
    active.delete(value);
  }
}

export function serializeJsonSafe(value, key = '') {
  return toJsonValue(value, new Set(), key);
}

export function safeJsonStringify(value, space = 0) {
  return JSON.stringify(serializeJsonSafe(value), null, space);
}
