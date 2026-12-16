// Tool registry and public exports for mcp-code-mode.
// Built-in plugins (gh, engram) are decoupled into src/plugins/ and can be
// selectively enabled or replaced via declarative CLI manifests.
import {
  assertFields,
  assertPositiveInt,
  assertRepo,
  clampConcurrency,
  execJson,
  execTool,
  findClosestMatch,
  mapBounded,
  MAX_CONCURRENCY,
  mergeSignals,
  REPO_RE,
  SAFE_TOKEN_RE,
  ToolCallError,
} from './core.mjs';
import { createManifestTools, loadManifest } from './manifest.mjs';
import { engram, engramCatalog } from './plugins/engram.mjs';
import { gh, ghCatalog, ISSUE_FIELDS, PR_FIELDS } from './plugins/gh.mjs';
import { moli, moliCatalog } from './plugins/moli.mjs';
import { obscura, obscuraCatalog } from './plugins/obscura.mjs';

const BUILTIN_PLUGINS = {
  gh: { namespace: 'gh', api: gh, catalog: ghCatalog },
  engram: { namespace: 'engram', api: engram, catalog: engramCatalog },
  moli: { namespace: 'moli', api: moli, catalog: moliCatalog },
  obscura: { namespace: 'obscura', api: obscura, catalog: obscuraCatalog },
};

export const BUILTIN_PLUGIN_NAMES = Object.freeze(Object.keys(BUILTIN_PLUGINS));

function setNested(root, dottedName, fn) {
  const parts = dottedName.split('.');
  let cursor = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    if (!Object.prototype.hasOwnProperty.call(cursor, seg) || typeof cursor[seg] !== 'object' || cursor[seg] === null) {
      cursor[seg] = Object.create(null);
    }
    cursor = cursor[seg];
  }
  cursor[parts.at(-1)] = fn;
}

function deepFreeze(obj) {
  if (!obj || typeof obj !== 'object' || Object.isFrozen(obj)) return obj;
  for (const key of Object.keys(obj)) {
    deepFreeze(obj[key]);
  }
  return Object.freeze(obj);
}

export function createRegistry({ plugins = [], manifestPath, manifest, mcpBridge } = {}) {
  const registry = Object.create(null);
  const flat = new Map();
  const catalog = [];

  const seen = new Set();
  for (const name of plugins) {
    const key = String(name).trim();
    if (!key || key === 'none' || seen.has(key)) continue;
    seen.add(key);
    const plugin = Object.hasOwn(BUILTIN_PLUGINS, key) ? BUILTIN_PLUGINS[key] : null;
    if (!plugin) {
      const parts = key.split(/\s+/).filter(Boolean);
      const splitCsv = parts.length > 1 && parts.every((part) => Object.hasOwn(BUILTIN_PLUGINS, part));
      const hint = splitCsv
        ? `looks like your shell split the CSV; quote it: --plugins "${parts.join(',')}" or repeat: ${parts.map((p) => `--plugins ${p}`).join(' ')}`
        : `available: ${Object.keys(BUILTIN_PLUGINS).join(', ')}`;
      throw new Error(`unknown plugin: ${key} (${hint})`);
    }
    registry[plugin.namespace] = Object.assign(Object.create(null), plugin.api);
    for (const [fnName, fn] of Object.entries(plugin.api)) {
      flat.set(`${plugin.namespace}.${fnName}`, fn);
    }
    catalog.push(...plugin.catalog);
  }

  const loadedManifest = manifest
    ? createManifestTools(manifest, 'manifest:inline')
    : manifestPath
      ? loadManifest(manifestPath)
      : null;

  if (loadedManifest) {
    for (const [dottedName, fn] of loadedManifest.flat.entries()) {
      setNested(registry, dottedName, fn);
      flat.set(dottedName, fn);
    }
    catalog.push(...loadedManifest.catalog);
  }

  if (mcpBridge) {
    registry.mcp = mcpBridge.namespace;
  }

  registry.describe = (filter) => {
    if (!filter) return catalog.map((item) => ({ ...item }));
    const needle = String(filter).toLowerCase();
    return catalog
      .filter((item) =>
        item.name.toLowerCase().includes(needle)
        || item.description.toLowerCase().includes(needle)
        || item.source.toLowerCase().includes(needle),
      )
      .map((item) => ({ ...item }));
  };

  registry.call = async (toolName, input = {}, opts) => {
    const fn = flat.get(toolName);
    if (fn) {
      return opts == null ? fn(input) : fn(input, opts);
    }
    if (mcpBridge && typeof toolName === 'string' && toolName.startsWith('mcp.')) {
      const rest = toolName.slice(4);
      const dot = rest.indexOf('.');
      if (dot > 0 && dot < rest.length - 1) {
        const alias = rest.slice(0, dot);
        const rawTool = rest.slice(dot + 1);
        // Goes through the bridge's public surface so the call cache (M5) sees it; an
        // unknown alias keeps the original ToolCallError from getClient().
        if (Object.hasOwn(mcpBridge.namespace, alias)) {
          return mcpBridge.namespace[alias].call(rawTool, input, opts ?? undefined);
        }
        return mcpBridge.getClient(alias).callTool(rawTool, input, opts ?? undefined);
      }
    }
    const rawName = String(toolName);
    const dot = rawName.indexOf('.');
    const prefix = dot > 0 ? rawName.slice(0, dot) : rawName;
    if (Object.hasOwn(BUILTIN_PLUGINS, prefix) && !Object.hasOwn(registry, prefix)) {
      throw new ToolCallError(
        rawName,
        `unknown tool: ${rawName} (built-in plugin "${prefix}" is disabled; pass --plugins ${prefix} or set CODEMODE_PLUGINS=${prefix})`,
      );
    }
    if (prefix === 'mcp' && !mcpBridge) {
      throw new ToolCallError(
        rawName,
        `unknown tool: ${rawName} (no MCP upstreams configured; pass --mcp-config or --mcp)`,
      );
    }
    const activeNamespaces = Object.keys(registry).filter((k) => k !== 'describe' && k !== 'call');
    if (dot > 0 && prefix !== 'mcp' && Object.hasOwn(registry, prefix) && typeof registry[prefix] === 'object' && registry[prefix] !== null) {
      const prop = rawName.slice(dot + 1);
      const api = registry[prefix];
      const keys = Object.keys(api).filter((k) => typeof api[k] === 'function');
      if (keys.length > 0 && !keys.includes(prop)) {
        const shown = keys.slice(0, 12).join(', ');
        const more = keys.length > 12 ? ` (+${keys.length - 12} more)` : '';
        const closest = findClosestMatch(prop, keys);
        const didYouMean = closest ? `; did you mean ${prefix}.${closest}?` : '';
        throw new ToolCallError(
          rawName,
          `unknown tool: ${rawName} (available namespaces: ${activeNamespaces.join(', ')}; available in ${prefix}: ${shown}${more}${didYouMean})`,
        );
      }
    }
    if (activeNamespaces.length > 0) {
      throw new ToolCallError(
        rawName,
        `unknown tool: ${rawName} (available namespaces: ${activeNamespaces.join(', ')})`,
      );
    }
    throw new ToolCallError(
      rawName,
      `unknown tool: ${rawName} (no tools loaded; pass --plugins, --mcp-config, --mcp, or --manifest)`,
    );
  };

  return deepFreeze(registry);
}

export function makeAllowMatcher(allowTools) {
  if (allowTools === null || allowTools === undefined) return () => true;
  const entries = Array.isArray(allowTools) ? allowTools.map((e) => String(e).trim()).filter(Boolean) : [];
  // An explicit but empty allow-list means "allow nothing", never "allow all".
  // Only an absent flag (null/undefined) keeps the filter disabled.
  if (entries.length === 0) return () => false;
  const exact = new Set();
  const prefixes = [];
  for (const entry of entries) {
    if (entry.endsWith('*')) prefixes.push(entry.slice(0, -1));
    else exact.add(entry);
  }
  return (name) => exact.has(name) || prefixes.some((prefix) => name.startsWith(prefix));
}

export function createScopedTools(registry, { signal, isAllowed = () => true, onToolCall, onToolResult } = {}) {
  const denied = (name) => new ToolCallError(name, `tool not allowed by --allow-tools: ${name}`);
  const track = typeof onToolCall === 'function' ? onToolCall : null;
  const trackResult = typeof onToolResult === 'function' ? onToolResult : null;
  const withResult = (name, res) => {
    if (!trackResult) return res;
    if (res && typeof res.then === 'function') {
      return res.then((val) => {
        trackResult(name, val);
        return val;
      });
    }
    trackResult(name, res);
    return res;
  };
  const withSignal = (opts) => {
    const mergedSignal = mergeSignals(signal, opts?.signal);
    if (!mergedSignal) return opts;
    return { ...(opts ?? {}), signal: mergedSignal };
  };
  const bind = (name, fn, { countable = true } = {}) => (input = {}, opts) => {
    if (!isAllowed(name)) throw denied(name);
    if (countable && track) track(name);
    const nextOpts = withSignal(opts);
    const res = nextOpts === undefined ? fn(input) : fn(input, nextOpts);
    return countable ? withResult(name, res) : res;
  };
  // Wrap over a fresh, extensible target: the real registry is frozen, and a
  // Proxy over non-configurable properties must return the exact same value.
  const walk = (source, prefix) => {
    const target = Object.create(null);
    return new Proxy(target, {
      get(_target, prop) {
        if (typeof prop !== 'string') return undefined;
        if (prop === 'then' || prop === 'toJSON' || prop === '$$typeof') return undefined;
        const value = source[prop];
        const name = prefix ? `${prefix}.${prop}` : prop;
        if (typeof value === 'function') {
          if (prop === 'describe' && prefix === '') {
            return (filter) => value(filter).filter((entry) => isAllowed(entry.name));
          }
          if (prop === 'call' && (prefix === '' || prefix.startsWith('mcp.'))) {
            return (toolName, input, opts) => {
              const raw = String(toolName);
              const full = prefix ? `${prefix}.${raw}` : raw;
              if (!isAllowed(full)) throw denied(full);
              if (track) track(full);
              const nextOpts = withSignal(opts);
              const res = nextOpts === undefined ? value(raw, input) : value(raw, input, nextOpts);
              return withResult(full, res);
            };
          }
          const isMcpControl = (prefix === 'mcp' || prefix.startsWith('mcp.'))
            && (prop === 'list' || prop === 'close' || prop === 'describe');
          return bind(name, value, { countable: !isMcpControl });
        }
        if (value && typeof value === 'object') return walk(value, name);
        return value;
      },
      has(_target, prop) {
        return typeof prop === 'string' && source[prop] !== undefined;
      },
      ownKeys() {
        return Reflect.ownKeys(source).filter((key) => typeof key === 'string');
      },
      getOwnPropertyDescriptor(_target, prop) {
        if (typeof prop !== 'string' || source[prop] === undefined) return undefined;
        return { enumerable: true, configurable: true };
      },
    });
  };
  return walk(registry, '');
}

/** @deprecated Use `createRegistry()` instead; scheduled for removal in v1.0.0. */
export const tools = createRegistry({ plugins: ['gh', 'engram'] });

export {
  assertFields,
  assertPositiveInt,
  assertRepo,
  clampConcurrency,
  createManifestTools,
  engram,
  execJson,
  execTool,
  gh,
  ISSUE_FIELDS,
  loadManifest,
  mapBounded,
  MAX_CONCURRENCY,
  moli,
  obscura,
  PR_FIELDS,
  REPO_RE,
  SAFE_TOKEN_RE,
  ToolCallError,
};
