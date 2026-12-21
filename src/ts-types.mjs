// Compact TypeScript rendering for upstream MCP output schemas plus a session-scoped
// in-memory LRU of return types inferred from real `structuredContent` payloads.
// Never persisted to disk.
export const MAX_INFERRED_TYPE_ENTRIES = 200;
const MAX_TYPE_DEPTH = 4;
const MAX_OBJECT_KEYS = 12;
const MAX_UNION_MEMBERS = 4;
const literal = (v) => (typeof v === 'string' ? JSON.stringify(v) : String(v));
const safeKey = (k) => (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k));
const typeName = (t) => ({
  integer: 'number', number: 'number', string: 'string', boolean: 'boolean',
  null: 'null', array: 'unknown[]', object: 'Record<string, unknown>',
}[t] ?? 'unknown');

function unionOf(list, depth, render) {
  const types = [...new Set(list.slice(0, MAX_UNION_MEMBERS).map((m) => render(m, depth + 1)))];
  return types.join(' | ') + (list.length > MAX_UNION_MEMBERS ? ' | ...' : '');
}

export function compactJsonSchemaType(schema, depth = 0) {
  if (!schema || typeof schema !== 'object' || depth > MAX_TYPE_DEPTH) return 'unknown';
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const shown = schema.enum.slice(0, MAX_UNION_MEMBERS).map(literal);
    return shown.join(' | ') + (schema.enum.length > MAX_UNION_MEMBERS ? ' | ...' : '');
  }
  if (schema.const !== undefined) return literal(schema.const);
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) return unionOf(schema.anyOf, depth, compactJsonSchemaType);
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) return unionOf(schema.oneOf, depth, compactJsonSchemaType);
  if (Array.isArray(schema.type) && schema.type.length > 0) return [...new Set(schema.type.slice(0, MAX_UNION_MEMBERS).map(typeName))].join(' | ');
  const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
  if (properties || schema.type === 'object') {
    if (!properties) {
      const extra = schema.additionalProperties;
      return extra && typeof extra === 'object'
        ? `Record<string, ${compactJsonSchemaType(extra, depth + 1)}>`
        : 'Record<string, unknown>';
    }
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const keys = Object.keys(properties);
    const parts = keys.slice(0, MAX_OBJECT_KEYS).map((key) => (
      `${safeKey(key)}${required.has(key) ? '' : '?'}: ${compactJsonSchemaType(properties[key], depth + 1)}`
    ));
    if (keys.length > MAX_OBJECT_KEYS) parts.push('...');
    return parts.length === 0 ? '{}' : `{ ${parts.join('; ')} }`;
  }
  if (schema.type === 'array') return `${compactJsonSchemaType(schema.items, depth + 1)}[]`;
  return typeName(schema.type);
}

export function inferTypeFromValue(value, depth = 0) {
  // Depth-capped so cyclic or deeply nested payloads render as `unknown` instead of recursing forever.
  if (value === null) return 'null';
  if (depth > MAX_TYPE_DEPTH) return 'unknown';
  if (Array.isArray(value)) {
    if (value.length === 0) return 'unknown[]';
    const itemTypes = [...new Set(value.slice(0, MAX_OBJECT_KEYS).map((item) => inferTypeFromValue(item, depth + 1)))];
    const shown = itemTypes.slice(0, MAX_UNION_MEMBERS).join(' | ');
    return itemTypes.length > 1 ? `(${shown})[]` : `${shown}[]`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    const parts = keys.slice(0, MAX_OBJECT_KEYS).map((key) => `${safeKey(key)}: ${inferTypeFromValue(value[key], depth + 1)}`);
    if (keys.length > MAX_OBJECT_KEYS) parts.push('...');
    return parts.length === 0 ? '{}' : `{ ${parts.join('; ')} }`;
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return typeof value;
  return 'unknown';
}

// Record the last real payload for (alias, tool) when the response is not an error:
// prefers `structuredContent`, and falls back to a parsed JSON object/array from a single
// `content[0].text` block (reusing an already-unwrapped value when provided to avoid double parsing).
export function recordInferredType(cache, alias, tool, res, unwrapped) {
  if (!cache || typeof cache.set !== 'function') return;
  if (!res || typeof res !== 'object' || res.isError) return;
  if (res.structuredContent !== undefined) {
    cache.set(alias, tool, inferTypeFromValue(res.structuredContent));
    return;
  }
  if (!Array.isArray(res.content) || res.content.length !== 1 || res.content[0]?.type !== 'text') return;
  const text = res.content[0].text;
  if (typeof text !== 'string') return;
  if (unwrapped !== undefined) {
    if (unwrapped !== null && typeof unwrapped === 'object') {
      cache.set(alias, tool, inferTypeFromValue(unwrapped));
    }
    return;
  }
  const trimmed = text.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === 'object') {
        cache.set(alias, tool, inferTypeFromValue(parsed));
      }
    } catch {
      // Non-JSON text stays unknown.
    }
  }
}

function normalizeParamType(rawType) {
  const trimmed = String(rawType ?? '').trim();
  if (!trimmed) return 'unknown';
  return trimmed
    .split('|')
    .map((part) => {
      const p = part.trim();
      if (p === 'integer') return 'number';
      if (p === 'integer[]') return 'number[]';
      return p;
    })
    .join('|');
}

function formatParamLabel(key, label) {
  let raw = String(label ?? '').trim();
  const dashIdx = raw.indexOf(' — ');
  if (dashIdx !== -1) raw = raw.slice(0, dashIdx).trim();

  let optional = false;
  if (raw.endsWith(' (required)')) {
    raw = raw.slice(0, -' (required)'.length).trim();
  } else if (raw.endsWith(' (optional)')) {
    optional = true;
    raw = raw.slice(0, -' (optional)'.length).trim();
  } else if (raw.endsWith(')')) {
    const optSemiIdx = raw.lastIndexOf(' (optional; ');
    const defIdx = raw.lastIndexOf(' (default: ');
    const cutIdx = Math.max(optSemiIdx, defIdx);
    if (cutIdx !== -1) {
      optional = true;
      raw = raw.slice(0, cutIdx).trim();
    }
  }

  return `${safeKey(key)}${optional ? '?' : ''}: ${normalizeParamType(raw)}`;
}

export function formatEntryParams(params) {
  if (!params || typeof params !== 'object') return '';
  return Object.entries(params).map(([key, label]) => formatParamLabel(key, label)).join(', ');
}

export function resolveEntryReturnType(entry, { getInferredType } = {}) {
  if (entry?.outputSchema && typeof entry.outputSchema === 'object') {
    return { type: compactJsonSchemaType(entry.outputSchema), inferred: false };
  }
  const alias = entry?.alias
    ?? (typeof entry?.source === 'string' && entry.source.startsWith('mcp:') ? entry.source.slice(4) : null);
  if (alias && entry?.rawName && typeof getInferredType === 'function') {
    const inferred = getInferredType(alias, entry.rawName);
    if (inferred) return { type: inferred, inferred: true };
  }
  return { type: 'unknown', inferred: false };
}

export function formatEntrySignature(entry, opts) {
  const { type, inferred } = resolveEntryReturnType(entry, opts);
  return `${entry.name}(${formatEntryParams(entry.params)}): ${type}${inferred ? ' [inferred]' : ''}`;
}

// In-memory LRU keyed by (alias, tool), explicit cap <= 200, no persistence.
export function createInferredTypeCache(limit = MAX_INFERRED_TYPE_ENTRIES) {
  const cap = Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_INFERRED_TYPE_ENTRIES) : MAX_INFERRED_TYPE_ENTRIES;
  const entries = new Map();
  const keyOf = (alias, tool) => `${alias}\u0000${tool}`;
  return {
    limit: cap,
    get size() { return entries.size; },
    get(alias, tool) {
      const key = keyOf(alias, tool);
      if (!entries.has(key)) return undefined;
      const value = entries.get(key);
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set(alias, tool, type) {
      const key = keyOf(alias, tool);
      if (entries.has(key)) entries.delete(key);
      entries.set(key, type);
      while (entries.size > cap) entries.delete(entries.keys().next().value);
    },
  };
}
