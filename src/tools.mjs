// Tool registry and public exports for mcp-code-mode.
// Built-in plugins (gh, engram) are decoupled into src/plugins/ and can be
// selectively enabled or replaced via declarative CLI manifests.
import { gateUpstreamTool, mcpAliasOf } from './policy.mjs';
import { BUILTIN_PLUGIN_NAMES } from './builtin-plugins.mjs';
import { RESERVED_PLUGIN_NAMES } from './plugin-loader.mjs';
import {
  assertFields,
  assertPositiveInt,
  assertRepo,
  clampConcurrency,
  execJson,
  execResult,
  execTool,
  findClosestMatch,
  mapBounded,
  MAX_CONCURRENCY,
  mergeSignals,
  REPO_RE,
  SAFE_TOKEN_RE,
  ToolCallError,
} from './core.mjs';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULT_PLUGIN_CACHE_TTL_MS } from './cache.mjs';
import { createManifestTools, loadManifest } from './manifest.mjs';
import { engram, engramCatalog } from './plugins/engram.mjs';
import { gh, ghCatalog, ISSUE_FIELDS, PR_FIELDS } from './plugins/gh.mjs';
import { moli, moliCatalog } from './plugins/moli.mjs';
import { obscura, obscuraCatalog } from './plugins/obscura.mjs';
import { QUOTA_BUDGET } from './quota.mjs';

const BUILTIN_PLUGINS = {
  gh: { namespace: 'gh', api: gh, catalog: ghCatalog },
  engram: { namespace: 'engram', api: engram, catalog: engramCatalog },
  moli: { namespace: 'moli', api: moli, catalog: moliCatalog },
  obscura: { namespace: 'obscura', api: obscura, catalog: obscuraCatalog },
};

export { BUILTIN_PLUGIN_NAMES };
if (Object.keys(BUILTIN_PLUGINS).join(',') !== BUILTIN_PLUGIN_NAMES.join(',')) {
  throw new Error('built-in plugin table is out of sync with src/builtin-plugins.mjs');
}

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

function resolveCanonicalCwd(explicitCwd) {
  const raw = explicitCwd ?? process.cwd();
  let resolved;
  try {
    resolved = (realpathSync.native ?? realpathSync)(raw);
  } catch {
    resolved = resolve(raw);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function pluginEnvFingerprint(namespace, env = process.env) {
  let pairs;
  if (namespace === 'gh') {
    const keys = [
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'GH_ENTERPRISE_TOKEN',
      'GITHUB_ENTERPRISE_TOKEN',
      'GH_HOST',
      'GH_CONFIG_DIR',
      'HOME',
      'USERPROFILE',
      'APPDATA',
      'XDG_CONFIG_HOME',
    ];
    pairs = keys.map((k) => [k, env?.[k] ?? null]);
  } else if (namespace === 'engram') {
    const engramEntries = Object.entries(env ?? {})
      .filter(([k]) => k.toUpperCase().startsWith('ENGRAM_'))
      .map(([k, v]) => [process.platform === 'win32' ? k.toUpperCase() : k, v ?? null])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const baseKeys = ['HOME', 'USERPROFILE', 'XDG_DATA_HOME', 'LOCALAPPDATA'];
    pairs = [...engramEntries, ...baseKeys.map((k) => [k, env?.[k] ?? null])];
  } else {
    pairs = ['HOME', 'USERPROFILE'].map((k) => [k, env?.[k] ?? null]);
  }
  return createHash('sha256').update(JSON.stringify(pairs)).digest('hex');
}

export function wrapPluginToolWithCache({ namespace, fullName, fn, callCache, cwd, env } = {}) {
  return async (input, opts) => {
    if (opts?.signal?.aborted) {
      return fn(input, opts);
    }
    const cacheKey = callCache.key('builtin:plugin', fullName, {
      args: input === undefined ? {} : input,
      cwd: resolveCanonicalCwd(cwd),
      env: pluginEnvFingerprint(namespace, env ?? process.env),
    });
    const cached = callCache.get(cacheKey, { defaultTtlMs: DEFAULT_PLUGIN_CACHE_TTL_MS });
    if (cached.hit) return cached.value;
    const result = opts == null ? await fn(input) : await fn(input, opts);
    callCache.set(cacheKey, result);
    return result;
  };
}

export const CACHEABLE_TOOLS_SYM = Symbol.for('mcp-code-mode.cacheableTools');

export function createRegistry({ plugins = [], externalPlugins = [], manifestPath, manifest, extraManifests = [], mcpBridge, callCache, cwd } = {}) {
  const registry = Object.create(null);
  const flat = new Map();
  const catalog = [];
  const wrappedCacheableTools = [];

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
    const readOnlyNames = new Set(
      (plugin.catalog ?? [])
        .filter((entry) => entry?.annotations?.readOnlyHint === true)
        .map((entry) => entry.name),
    );
    const apiCopy = Object.create(null);
    for (const [fnName, fn] of Object.entries(plugin.api)) {
      const fullName = `${plugin.namespace}.${fnName}`;
      const isWrapped = Boolean(callCache && readOnlyNames.has(fullName));
      if (isWrapped) wrappedCacheableTools.push(fullName);
      const wrapped = isWrapped
        ? wrapPluginToolWithCache({ namespace: plugin.namespace, fullName, fn, callCache, cwd })
        : fn;
      apiCopy[fnName] = wrapped;
      flat.set(fullName, wrapped);
    }
    registry[plugin.namespace] = apiCopy;
    catalog.push(...plugin.catalog);
  }

  for (const external of Array.isArray(externalPlugins) ? externalPlugins : []) {
    const namespace = external?.name;
    if (typeof namespace !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(namespace)) {
      throw new Error(`cannot register external plugin namespace: ${String(namespace)}`);
    }
    if (RESERVED_PLUGIN_NAMES.has(namespace)
      || Object.hasOwn(BUILTIN_PLUGINS, namespace) || Object.hasOwn(registry, namespace)) {
      throw new Error(`cannot register external plugin namespace: ${String(namespace)}`);
    }
    const extCatalog = Array.isArray(external?.tools?.catalog) ? external.tools.catalog : [];
    const extApi = external?.tools?.api ?? {};
    const apiNames = new Set(Object.keys(extApi));
    const readOnlyNames = new Set(
      extCatalog.filter((entry) => entry?.annotations?.readOnlyHint === true).map((entry) => entry.name),
    );
    const catalogNames = new Set();
    for (const entry of extCatalog) {
      if (!entry || typeof entry.name !== 'string' || !entry.name.startsWith(`${namespace}.`)) {
        throw new Error(`external plugin ${namespace}: catalog entries must be named ${namespace}.<tool>`);
      }
      const fnName = entry.name.slice(namespace.length + 1);
      if (!fnName || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(fnName)) {
        throw new Error(`external plugin ${namespace}: catalog entry ${entry.name} has an invalid tool name`);
      }
      if (!apiNames.has(fnName)) {
        throw new Error(`external plugin ${namespace}: catalog entry ${entry.name} has no matching api function`);
      }
      if (catalogNames.has(entry.name)) {
        throw new Error(`external plugin ${namespace}: duplicate catalog entry: ${entry.name}`);
      }
      catalogNames.add(entry.name);
    }
    for (const fnName of apiNames) {
      if (!catalogNames.has(`${namespace}.${fnName}`)) {
        throw new Error(`external plugin ${namespace}: api function ${fnName} has no matching catalog entry`);
      }
    }
    const apiCopy = Object.create(null);
    for (const [fnName, fn] of Object.entries(extApi)) {
      const fullName = `${namespace}.${fnName}`;
      if (typeof fn !== 'function') throw new Error(`external plugin tool ${fullName} must be a function`);
      if (flat.has(fullName)) throw new Error(`duplicate tool registration: ${fullName}`);
      const isWrapped = Boolean(callCache && readOnlyNames.has(fullName));
      if (isWrapped) wrappedCacheableTools.push(fullName);
      const wrapped = isWrapped
        ? wrapPluginToolWithCache({ namespace, fullName, fn, callCache, cwd })
        : fn;
      apiCopy[fnName] = wrapped;
      flat.set(fullName, wrapped);
    }
    registry[namespace] = apiCopy;
    catalog.push(...extCatalog.map((entry) => ({
      ...entry,
      params: entry.params && typeof entry.params === 'object' && !Array.isArray(entry.params) ? { ...entry.params } : {},
      annotations: entry.annotations && typeof entry.annotations === 'object' && !Array.isArray(entry.annotations) ? { ...entry.annotations } : {},
    })));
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

  for (const extra of Array.isArray(extraManifests) ? extraManifests : []) {
    if (!extra || !extra.manifest) continue;
    const loadedExtra = createManifestTools(extra.manifest, extra.packName ? `pack:${extra.packName}` : 'pack:manifest');
    for (const [dottedName, fn] of loadedExtra.flat.entries()) {
      if (flat.has(dottedName)) throw new Error(`duplicate tool registration from pack ${extra.packName ?? 'manifest'}: ${dottedName}`);
      setNested(registry, dottedName, fn);
      flat.set(dottedName, fn);
    }
    catalog.push(...loadedExtra.catalog);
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
    if (dot > 0 && dot < rawName.length - 1 && prefix !== 'mcp' && mcpBridge && Object.hasOwn(mcpBridge.namespace, prefix)) {
      const rest = rawName.slice(dot + 1);
      const seg = (s) => (/^[A-Za-z_$][\w$]*$/.test(s) ? `.${s}` : `[${JSON.stringify(s)}]`);
      const suggestedPath = `tools.mcp${seg(prefix)}${seg(rest)}`;
      throw new ToolCallError(
        rawName,
        `unknown tool: ${rawName} (MCP server "${prefix}" lives under ${suggestedPath}; did you mean mcp.${prefix}.${rest}?)`,
      );
    }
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
          `unknown tool: ${rawName} (available namespaces: ${activeNamespaces.join(', ')}; available in ${prefix}: ${shown}${more}${didYouMean}; await listTools(...) to find tool names)`,
        );
      }
    }
    if (activeNamespaces.length > 0) {
      throw new ToolCallError(
        rawName,
        `unknown tool: ${rawName} (available namespaces: ${activeNamespaces.join(', ')}; await listTools(...) to find tool names)`,
      );
    }
    throw new ToolCallError(
      rawName,
      `unknown tool: ${rawName} (no tools loaded; pass --plugins, --mcp-config, --mcp, or --manifest)`,
    );
  };

  registry[CACHEABLE_TOOLS_SYM] = Object.freeze(wrappedCacheableTools);
  return deepFreeze(registry);
}

export const TOOL_DENIED = 'TOOL_DENIED';
export const UNKNOWN_MCP_ALIAS = 'UNKNOWN_MCP_ALIAS';
export const NOT_AVAILABLE = 'NOT_AVAILABLE';

export class ToolDeniedError extends ToolCallError {
  constructor(toolName, message = `tool denied by --deny-tools: ${toolName}`) {
    super(toolName, message);
    this.name = 'ToolDeniedError';
    this.code = TOOL_DENIED;
  }
}

export class NotAvailableError extends ToolCallError {
  constructor(toolName, alias, reason = null) {
    const suffix = reason ? ` (${reason})` : '';
    super(toolName, `upstream MCP server "${alias}" is not available${suffix}`);
    this.name = 'NotAvailableError';
    this.code = NOT_AVAILABLE;
    this.alias = alias;
    if (reason) this.reason = reason;
  }
}

export function assertKnownMcpAlias(toolName, mcpBridge, denyTools = null, isStaticTool = null) {
  if (typeof isStaticTool === 'function' && isStaticTool(toolName)) return;
  const alias = mcpAliasOf(toolName);
  if (alias === null) return;
  const allAliases = Array.isArray(mcpBridge?.aliases) ? mcpBridge.aliases : [];
  if (allAliases.includes(alias)) return;
  const visibleAliases = allAliases.filter((a) => !isAliasFullyDenied(a, denyTools));
  const closest = findClosestMatch(alias, visibleAliases);
  const didYouMean = closest ? ` (did you mean "${closest}"?)` : '';
  const available = visibleAliases.length > 0
    ? ` (available: ${visibleAliases.join(', ')})`
    : ' (no MCP servers configured)';
  const err = new ToolCallError(
    toolName,
    `unknown MCP alias "${alias}" in "${toolName}"${didYouMean}${available}`,
  );
  err.code = UNKNOWN_MCP_ALIAS;
  throw err;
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

function matchGlobParts(name, parts) {
  let cursor = 0;
  const head = parts[0];
  if (head) {
    if (!name.startsWith(head)) return false;
    cursor = head.length;
  }
  const tail = parts[parts.length - 1];
  let endLimit = name.length;
  if (tail) {
    if (!name.endsWith(tail) || name.length - tail.length < cursor) return false;
    endLimit = name.length - tail.length;
  }
  for (let i = 1; i < parts.length - 1; i += 1) {
    const seg = parts[i];
    if (!seg) continue;
    const idx = name.indexOf(seg, cursor);
    if (idx === -1 || idx + seg.length > endLimit) return false;
    cursor = idx + seg.length;
  }
  return true;
}

export function makeDenyMatcher(denyTools) {
  if (denyTools === null || denyTools === undefined) return () => false;
  if (!Array.isArray(denyTools)) {
    throw new TypeError('denyTools must be an array of pattern strings or null');
  }
  const entries = denyTools.map((e) => String(e).trim()).filter(Boolean);
  if (entries.length === 0) return () => false;
  const exactFull = new Set();
  const globsFull = [];
  const exactShort = new Set();
  const globsShort = [];
  for (const entry of entries) {
    const normalized = entry.replace(/\*+/g, '*');
    if (normalized === '*') return () => true;
    const hasDot = normalized.includes('.');
    if (!normalized.includes('*')) {
      exactFull.add(normalized);
      if (!hasDot) exactShort.add(normalized);
    } else {
      const parts = normalized.split('*');
      globsFull.push(parts);
      if (!hasDot) globsShort.push(parts);
    }
  }
  return (name) => {
    const str = String(name);
    if (exactFull.has(str) || globsFull.some((parts) => matchGlobParts(str, parts))) {
      return true;
    }
    if (exactShort.size === 0 && globsShort.length === 0) return false;
    const dotIdx = str.lastIndexOf('.');
    if (dotIdx === -1) return false;
    const rawName = str.slice(dotIdx + 1);
    return exactShort.has(rawName) || globsShort.some((parts) => matchGlobParts(rawName, parts));
  };
}

export function isAliasFullyDenied(alias, denyTools) {
  if (denyTools === null || denyTools === undefined) return false;
  if (!Array.isArray(denyTools)) {
    throw new TypeError('denyTools must be an array of pattern strings or null');
  }
  const aliasPrefix = `mcp.${String(alias)}.`;
  for (const entry of denyTools) {
    const normalized = String(entry).trim().replace(/\*+/g, '*');
    if (!normalized) continue;
    if (normalized === '*') return true;
    if (!normalized.endsWith('*')) continue;
    const parts = normalized.split('*');
    if (matchGlobParts(aliasPrefix, parts)) return true;
  }
  return false;
}

export function createScopedTools(registry, {
  signal,
  isAllowed = () => true,
  isDenied = () => false,
  onToolCall,
  onToolResult,
  dispatch = null,
  policy = null,
  annotationsFor = null,
  ensureAnnotations = null,
  checkAvailable = null,
} = {}) {
  const checkAccess = (name, input, countable = true) => {
    if (isDenied(name)) {
      if (countable && dispatch) dispatch.denied(name, input);
      throw new ToolDeniedError(name);
    }
    if (!isAllowed(name)) {
      if (countable && dispatch) dispatch.denied(name, input);
      throw new ToolDeniedError(name, `tool not allowed by --allow-tools: ${name}`);
    }
  };
  // B6: the destructive policy gates every call before it reaches dispatch, so a
  // blocked tool leaves no audit receipt and no upstream request. Annotations for
  // upstream MCP tools are resolved lazily (one catalog listing on first use)
  // because the lookup is async only when the tool was never listed.
  // checkAvailable runs right after policy gating so TOOL_DENIED, READONLY_POLICY_BLOCKED,
  // and DESTRUCTIVE_UNVERIFIED retain exact precedence over NOT_AVAILABLE.
  const gate = (name, run) => {
    const runChecked = () => {
      if (typeof checkAvailable === 'function') checkAvailable(name);
      return run();
    };
    if (!policy) return runChecked();
    const annotations = typeof annotationsFor === 'function' ? annotationsFor(name) : undefined;
    if (annotations !== undefined || !name.startsWith('mcp.') || typeof ensureAnnotations !== 'function') {
      policy.check(name, annotations ?? null);
      return runChecked();
    }
    return gateUpstreamTool({ policy, name, annotationsFor, ensureAnnotations }).then(runChecked);
  };
  const track = typeof onToolCall === 'function' ? onToolCall : null;
  const trackResult = typeof onToolResult === 'function' ? onToolResult : null;
  const withResult = (name, res, tokenRef) => {
    if (!trackResult) return res;
    const token = () => (typeof tokenRef === 'function' ? tokenRef() : tokenRef);
    if (res && typeof res.then === 'function') {
      return res.then((val) => {
        trackResult(name, val, token());
        return val;
      });
    }
    trackResult(name, res, token());
    return res;
  };
  const withSignal = (opts) => {
    const mergedSignal = mergeSignals(signal, opts?.signal);
    if (!mergedSignal) return opts;
    return { ...(opts ?? {}), signal: mergedSignal };
  };
  // Dispatch forwards the per-call timeout signal and the remaining upstream byte
  // budget (v1.10.0) as extra invoke arguments; with both absent this is identity.
  const withDispatchArgs = (opts, extraSignal, budget) => {
    let next = opts;
    if (extraSignal) next = { ...(next ?? {}), signal: mergeSignals(next?.signal, extraSignal) };
    if (budget !== null && budget !== undefined) next = { ...(next ?? {}), [QUOTA_BUDGET]: budget };
    return next;
  };
  const bind = (name, fn, { countable = true, localControl = null } = {}) => (input = {}, opts) => {
    checkAccess(name, input, countable);
    const run = () => {
      const nextOpts = withSignal(opts);
      let traceToken;
      const invoke = (inp, extraSignal, budget) => {
        if (countable && track) traceToken = track(name, inp);
        const merged = withDispatchArgs(nextOpts, extraSignal, budget);
        return merged === undefined ? fn(inp) : fn(inp, merged);
      };
      const res = countable && dispatch ? dispatch.call(name, input, invoke, signal) : invoke(input);
      return countable ? withResult(name, res, () => traceToken) : res;
    };
    if (localControl === 'readonly') return run();
    if (localControl === 'mutating') {
      // Local control method (e.g. tools.mcp.<alias>.close()): gate directly without
      // consulting upstream tool annotations or spawning a lazy tools/list.
      policy?.check(name, null);
      return run();
    }
    return gate(name, run);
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
            return (filter) => value(filter).filter((entry) => !isDenied(entry.name) && isAllowed(entry.name));
          }
          if (prop === 'call' && (prefix === '' || prefix.startsWith('mcp.'))) {
            return (toolName, input, opts) => {
              const raw = String(toolName);
              const full = prefix ? `${prefix}.${raw}` : raw;
              checkAccess(full, input, true);
              return gate(full, () => {
                const nextOpts = withSignal(opts);
                let traceToken;
                const invoke = (inp, extraSignal, budget) => {
                  if (track) traceToken = track(full, inp);
                  const merged = withDispatchArgs(nextOpts, extraSignal, budget);
                  return merged === undefined ? value(raw, inp) : value(raw, inp, merged);
                };
                const res = dispatch ? dispatch.call(full, input, invoke, signal) : invoke(input);
                return withResult(full, res, () => traceToken);
              });
            };
          }
          const isMcpControl = (prefix === 'mcp' || prefix.startsWith('mcp.'))
            && (prop === 'list' || prop === 'close' || prop === 'describe');
          if (isMcpControl && prop === 'list' && prefix.startsWith('mcp.')) {
            return (callOpts) => {
              checkAccess(name, callOpts, false);
              const nextOpts = withSignal(callOpts);
              const out = nextOpts === undefined ? value() : value(nextOpts);
              const filterEntries = (list) => (Array.isArray(list)
                ? list.filter((entry) => entry && !isDenied(entry.name) && isAllowed(entry.name))
                : list);
              return out && typeof out.then === 'function' ? out.then(filterEntries) : filterEntries(out);
            };
          }
          return bind(name, value, {
            countable: !isMcpControl,
            localControl: isMcpControl
              ? (prop === 'close' ? 'mutating' : 'readonly')
              : null,
          });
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
  execResult,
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
