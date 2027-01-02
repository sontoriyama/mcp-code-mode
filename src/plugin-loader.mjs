// Optional external plugin loader (round 11n).
// Plugins are loaded only from explicit existing paths (MCP_CODE_MODE_PLUGIN_DIRS or
// --plugin-dir) via import(pathToFileURL). Built-in plugins stay in BUILTIN_PLUGINS.
// Zero external dependencies; Node.js >=20 ESM. Importing this module stays side-effect free.
import { realpathSync, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BUILTIN_PLUGIN_NAMES, BUILTIN_RECIPE_NAMES } from './builtin-plugins.mjs';
import { cliOptionConsumesNextValue, isImplicitRecipeBoundary } from './cli-flags.mjs';

export const PLUGIN_DIRS_ENV = 'MCP_CODE_MODE_PLUGIN_DIRS';
export const PI_RULES_FILE_ENV = 'MCP_CODE_MODE_PI_RULES_FILE';
export const SUPPORTED_PLUGIN_API_VERSION = 1;

// Names that cannot be used by an external plugin: built-ins (passed by the caller) plus
// registry members the MCP surface owns.
export const RESERVED_PLUGIN_NAMES = new Set(['describe', 'call', 'mcp', 'tools']);
const PLUGIN_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const PROJECTOR_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const RECIPE_NAME_RE = /^[a-z][a-z0-9-]*$/i;
const TOOL_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const ALLOWED_CAPABILITY_KEYS = new Set(['requiresExec', 'requiresNetwork']);
const MAX_PLUGIN_PROJECTORS = 32;

// Rejects the classic catastrophic-backtracking shapes: a greedy unbounded quantifier applied
// to a group that already contains an unbounded quantifier (e.g. (a+)+, (\w+)*), and chained
// quantifiers (a++, a*+). Lazy outer quantifiers (e.g. (?:\S+\s+)*?) stay allowed; callers
// still cap pattern length.
export function isUnsafeRegexSource(source) {
  if (typeof source !== 'string') return false;
  const stack = [{ unbounded: false }];
  let lastQuant = false;
  let i = 0;
  const readBrace = (at) => {
    const m = /^\{(\d*)(,?)(\d*)\}/.exec(source.slice(at));
    if (!m) return null;
    return { len: m[0].length, unbounded: m[2] === ',' && m[3] === '' };
  };
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') { i += 2; lastQuant = false; continue; }
    if (ch === '[') {
      i += 1;
      while (i < source.length && source[i] !== ']') {
        if (source[i] === '\\') i += 1;
        i += 1;
      }
      i += 1;
      lastQuant = false;
      continue;
    }
    if (ch === '(') { stack.push({ unbounded: false }); i += 1; lastQuant = false; continue; }
    if (ch === ')') {
      const frame = stack.length > 1 ? stack.pop() : stack[0];
      i += 1;
      lastQuant = false;
      let outerUnbounded = false;
      if (i < source.length && (source[i] === '*' || source[i] === '+')) {
        const lazy = source[i + 1] === '?';
        if (frame.unbounded && !lazy) return true;
        outerUnbounded = true;
        i += 1 + (lazy ? 1 : 0);
        lastQuant = true;
      } else if (source[i] === '{') {
        const brace = readBrace(i);
        if (brace) {
          const lazy = source[i + brace.len] === '?';
          if (brace.unbounded && frame.unbounded && !lazy) return true;
          outerUnbounded = brace.unbounded;
          i += brace.len + (lazy ? 1 : 0);
          lastQuant = true;
        }
      }
      if (frame.unbounded || outerUnbounded) stack[stack.length - 1].unbounded = true;
      continue;
    }
    if (ch === '*' || ch === '+') {
      if (lastQuant) return true;
      const lazy = source[i + 1] === '?';
      stack[stack.length - 1].unbounded = true;
      i += 1 + (lazy ? 1 : 0);
      lastQuant = true;
      continue;
    }
    if (ch === '{') {
      const brace = readBrace(i);
      if (brace) {
        if (lastQuant) return true;
        const lazy = source[i + brace.len] === '?';
        if (brace.unbounded) stack[stack.length - 1].unbounded = true;
        i += brace.len + (lazy ? 1 : 0);
        lastQuant = true;
        continue;
      }
    }
    lastQuant = false;
    i += 1;
  }
  return false;
}

export function parsePluginDirList(raw) {
  if (raw === undefined || raw === null) return [];
  return String(raw)
    .split(new RegExp(`[${delimiter === ';' ? ';' : ':'},]`))
    .map((entry) => entry.trim())
    .filter(Boolean);
}

// Collects plugin dirs from env and argv without importing anything, so the CLI can load
// plugins before parseCliArgs decides whether a positional argument is an external recipe.
export function collectRequestedPluginDirs(argv = [], env = process.env) {
  const dirs = parsePluginDirList(env?.[PLUGIN_DIRS_ENV] ?? '');
  const args = Array.isArray(argv) ? argv : [];
  const recipeState = { recipe: null };
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (arg === '--' || isImplicitRecipeBoundary(args, i, recipeState)) break;
    if (arg === '--plugin-dir') {
      const value = args[i + 1];
      if (value === undefined || String(value).trim() === '' || String(value).startsWith('-')) {
        throw new Error('--plugin-dir requires a directory path');
      }
      dirs.push(String(value).trim());
      i += 1;
    } else if (arg.startsWith('--plugin-dir=')) {
      const value = arg.slice('--plugin-dir='.length);
      if (value.trim() === '') throw new Error('--plugin-dir requires a directory path');
      dirs.push(value.trim());
    } else if (!arg.includes('=') && cliOptionConsumesNextValue(arg, args[i + 1]) && i + 1 < args.length && String(args[i + 1]) !== '--') {
      i += 1;
    }
  }
  return dirs;
}

export function resolvePluginEntries({ pluginDirs = [], env = null, cwd = process.cwd() } = {}) {
  const requested = [
    ...(env ? parsePluginDirList(env?.[PLUGIN_DIRS_ENV] ?? '') : []),
    ...(Array.isArray(pluginDirs) ? pluginDirs : []),
  ];
  const files = [];
  for (const raw of requested) {
    if (raw === undefined || raw === null) continue;
    const text = String(raw).trim();
    if (!text) continue;
    const target = resolve(cwd, text);
    let stat;
    try {
      stat = statSync(target);
    } catch {
      throw new Error(`plugin path not found: ${text}`);
    }
    let entry;
    if (stat.isDirectory()) {
      entry = join(target, 'index.mjs');
      let entryStat;
      try {
        entryStat = statSync(entry);
      } catch {
        throw new Error(`plugin directory has no index.mjs: ${text}`);
      }
      if (!entryStat.isFile()) throw new Error(`plugin index.mjs is not a file: ${text}`);
    } else if (stat.isFile()) {
      if (!/\.m?js$/i.test(target)) {
        throw new Error(`plugin path must be a directory or a .mjs/.js file: ${text}`);
      }
      entry = target;
    } else {
      throw new Error(`plugin path is neither a directory nor a file: ${text}`);
    }
    let canonical;
    try {
      canonical = (realpathSync.native ?? realpathSync)(entry);
    } catch (e) {
      throw new Error(`plugin path cannot be resolved: ${text} (${e instanceof Error ? e.message : String(e)})`);
    }
    if (!files.includes(canonical)) files.push(canonical);
  }
  return files;
}

function normalizeRules(pluginName, rules) {
  if (rules === undefined || rules === null) return [];
  if (!Array.isArray(rules)) throw new Error(`plugin ${pluginName}: rules must be an array`);
  return rules.map((rule, index) => {
    if (!rule || typeof rule !== 'object') {
      throw new Error(`plugin ${pluginName}: rule ${index} must be an object { recipe, re }`);
    }
    const recipe = typeof rule.recipe === 'string' ? rule.recipe.trim() : '';
    if (!RECIPE_NAME_RE.test(recipe)) {
      throw new Error(`plugin ${pluginName}: rule ${index} has an invalid recipe name`);
    }
    const normalized = { recipe };
    if (typeof rule.match === 'function') normalized.match = rule.match;
    const patternSource = rule.re instanceof RegExp ? rule.re.source : (typeof rule.re === 'string' ? rule.re : null);
    if (patternSource !== null && patternSource.length > 1000) {
      throw new Error(`plugin ${pluginName}: rule ${index} pattern is too long (max 1000 chars)`);
    }
    if (rule.re instanceof RegExp) {
      normalized.re = new RegExp(rule.re.source, rule.re.flags.replace(/[gy]/g, ''));
    } else if (typeof rule.re === 'string') {
      try {
        normalized.re = new RegExp(rule.re, String(rule.flags ?? '').replace(/[gy]/g, ''));
      } catch (e) {
        throw new Error(`plugin ${pluginName}: rule ${index} has an invalid pattern: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else if (typeof rule.match !== 'function') {
      throw new Error(`plugin ${pluginName}: rule ${index} needs re as a RegExp or string, or a match function`);
    }
    if (normalized.re && isUnsafeRegexSource(normalized.re.source)) {
      throw new Error(`plugin ${pluginName}: rule ${index} uses a nested greedy quantifier pattern`);
    }
    if (typeof rule.suggest === 'function') normalized.suggest = rule.suggest;
    if (rule.canRewrite === false) normalized.canRewrite = false;
    return normalized;
  });
}

function normalizePiRules(pluginName, piRules) {
  if (piRules === undefined || piRules === null) return [];
  if (!Array.isArray(piRules)) throw new Error(`plugin ${pluginName}: piRules must be an array`);
  return piRules.map((entry, index) => {
    if (!entry || typeof entry !== 'object') {
      throw new Error(`plugin ${pluginName}: piRules entry ${index} must be an object`);
    }
    const recipe = typeof entry.recipe === 'string' ? entry.recipe.trim() : '';
    if (!RECIPE_NAME_RE.test(recipe)) {
      throw new Error(`plugin ${pluginName}: piRules entry ${index} has an invalid recipe name`);
    }
    const pattern = typeof entry.pattern === 'string'
      ? entry.pattern
      : (typeof entry.source === 'string' ? entry.source : '');
    if (!pattern) throw new Error(`plugin ${pluginName}: piRules entry ${index} needs a pattern`);
    if (pattern.length > 1000) throw new Error(`plugin ${pluginName}: piRules entry ${index} pattern is too long (max 1000 chars)`);
    const flags = typeof entry.flags === 'string' ? entry.flags.replace(/[gy]/g, '') : '';
    try {
      new RegExp(pattern, flags);
    } catch (e) {
      throw new Error(`plugin ${pluginName}: piRules entry ${index} has an invalid pattern: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (isUnsafeRegexSource(pattern)) {
      throw new Error(`plugin ${pluginName}: piRules entry ${index} uses a nested greedy quantifier pattern`);
    }
    if (entry.suggestedCommand !== undefined && typeof entry.suggestedCommand !== 'string') {
      throw new Error(`plugin ${pluginName}: piRules entry ${index} suggestedCommand must be a string`);
    }
    return {
      recipe,
      pattern,
      flags,
      ...(typeof entry.suggestedCommand === 'string' ? { suggestedCommand: entry.suggestedCommand } : {}),
    };
  });
}

function normalizeTools(pluginName, tools) {
  const api = Object.create(null);
  const catalog = [];
  if (tools === undefined || tools === null) return { api, catalog };
  if (typeof tools !== 'object' || Array.isArray(tools)) {
    throw new Error(`plugin ${pluginName}: tools must be an object map`);
  }
  for (const [toolName, entry] of Object.entries(tools)) {
    if (!TOOL_NAME_RE.test(toolName)) {
      throw new Error(`plugin ${pluginName}: invalid tool name: ${toolName}`);
    }
    let handler;
    let meta = {};
    if (typeof entry === 'function') {
      handler = entry;
    } else if (entry && typeof entry === 'object' && typeof entry.handler === 'function') {
      handler = entry.handler;
      meta = entry;
    } else {
      throw new Error(`plugin ${pluginName}: tool ${toolName} must be a function or { handler, ... }`);
    }
    const fullName = `${pluginName}.${toolName}`;
    api[toolName] = handler;
    catalog.push({
      name: fullName,
      source: `plugin:${pluginName}`,
      description: typeof meta.description === 'string' && meta.description
        ? meta.description
        : `External plugin tool ${fullName}`,
      params: meta.params && typeof meta.params === 'object' && !Array.isArray(meta.params) ? { ...meta.params } : {},
      parse: 'json',
      annotations: meta.annotations && typeof meta.annotations === 'object' && !Array.isArray(meta.annotations)
        ? { ...meta.annotations }
        : {},
    });
  }
  return { api, catalog };
}

function normalizeRecipes(pluginName, recipes, reservedRecipeNames) {
  const out = Object.create(null);
  if (recipes === undefined || recipes === null) return out;
  if (typeof recipes !== 'object' || Array.isArray(recipes)) {
    throw new Error(`plugin ${pluginName}: recipes must be an object map`);
  }
  const reserved = new Set(reservedRecipeNames);
  for (const [recipeName, def] of Object.entries(recipes)) {
    if (!RECIPE_NAME_RE.test(recipeName)) {
      throw new Error(`plugin ${pluginName}: invalid recipe name: ${recipeName}`);
    }
    if (reserved.has(recipeName)) {
      throw new Error(`plugin ${pluginName}: recipe ${recipeName} collides with a built-in recipe`);
    }
    if (!def || typeof def !== 'object' || typeof def.run !== 'function') {
      throw new Error(`plugin ${pluginName}: recipe ${recipeName} must export { help, run }`);
    }
    out[recipeName] = {
      help: typeof def.help === 'string' && def.help ? def.help : `usage: mcp-code-mode ${recipeName}`,
      run: def.run,
    };
  }
  return out;
}

function createPluginError(message, code = 'PLUGIN_INVALID') {
  const err = new Error(message);
  err.code = code;
  return err;
}

function normalizeApiVersion(pluginName, rawVersion) {
  if (rawVersion === undefined) return SUPPORTED_PLUGIN_API_VERSION;
  if (!Number.isInteger(rawVersion) || rawVersion !== SUPPORTED_PLUGIN_API_VERSION) {
    throw createPluginError(
      `plugin ${pluginName}: unsupported apiVersion "${String(rawVersion)}" (supported: ${SUPPORTED_PLUGIN_API_VERSION})`,
      'PLUGIN_API_VERSION_UNSUPPORTED',
    );
  }
  return rawVersion;
}

function normalizeCapabilities(pluginName, rawCaps) {
  if (rawCaps === undefined || rawCaps === null) {
    return Object.freeze({ requiresExec: false, requiresNetwork: false });
  }
  if (typeof rawCaps !== 'object' || Array.isArray(rawCaps)) {
    throw createPluginError(
      `plugin ${pluginName}: capabilities must be a plain object`,
      'PLUGIN_INVALID_CAPABILITIES',
    );
  }
  for (const key of Object.keys(rawCaps)) {
    if (!ALLOWED_CAPABILITY_KEYS.has(key)) {
      throw createPluginError(
        `plugin ${pluginName}: unknown capability "${key}" (allowed: requiresExec, requiresNetwork)`,
        'PLUGIN_INVALID_CAPABILITIES',
      );
    }
    if (typeof rawCaps[key] !== 'boolean') {
      throw createPluginError(
        `plugin ${pluginName}: capability "${key}" must be a boolean`,
        'PLUGIN_INVALID_CAPABILITIES',
      );
    }
  }
  return Object.freeze({
    requiresExec: rawCaps.requiresExec === true,
    requiresNetwork: rawCaps.requiresNetwork === true,
  });
}

function normalizeProjectors(pluginName, rawProjectors) {
  if (rawProjectors === undefined || rawProjectors === null) return Object.freeze([]);
  if (!Array.isArray(rawProjectors)) {
    throw createPluginError(`plugin ${pluginName}: projectors must be an array`);
  }
  if (rawProjectors.length > MAX_PLUGIN_PROJECTORS) {
    throw createPluginError(`plugin ${pluginName}: too many projectors (max ${MAX_PLUGIN_PROJECTORS})`);
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < rawProjectors.length; i += 1) {
    const entry = rawProjectors[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw createPluginError(`plugin ${pluginName}: projector ${i} must be an object { name, match, project }`);
    }
    const pName = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!PROJECTOR_NAME_RE.test(pName)) {
      throw createPluginError(`plugin ${pluginName}: projector ${i} has invalid name "${pName}"`);
    }
    if (seen.has(pName)) {
      throw createPluginError(`plugin ${pluginName}: duplicate projector name "${pName}"`);
    }
    if (typeof entry.match !== 'function') {
      throw createPluginError(`plugin ${pluginName}: projector "${pName}" must define a match() function`);
    }
    if (typeof entry.project !== 'function') {
      throw createPluginError(`plugin ${pluginName}: projector "${pName}" must define a project() function`);
    }
    seen.add(pName);
    out.push(Object.freeze({
      name: pName,
      plugin: pluginName,
      match: entry.match,
      project: entry.project,
    }));
  }
  return Object.freeze(out);
}

function resolveContract(mod) {
  if (mod && typeof mod.default === 'object' && mod.default !== null
    && (typeof mod.default.name === 'string'
      || mod.default.tools !== undefined
      || mod.default.recipes !== undefined
      || mod.default.projectors !== undefined
      || mod.default.capabilities !== undefined
      || mod.default.apiVersion !== undefined)) {
    return mod.default;
  }
  return mod ?? {};
}

export function normalizeExternalPlugin(mod, {
  sourcePath = '<plugin>',
  builtinNames = BUILTIN_PLUGIN_NAMES,
  reservedRecipeNames = BUILTIN_RECIPE_NAMES,
} = {}) {
  const contract = resolveContract(mod);
  const name = typeof contract.name === 'string' ? contract.name.trim() : '';
  if (!PLUGIN_NAME_RE.test(name)) {
    throw new Error(`plugin at ${sourcePath} must export a valid name (letters, digits, _ or -)`);
  }
  if (RESERVED_PLUGIN_NAMES.has(name) || builtinNames.includes(name)) {
    throw new Error(`plugin name "${name}" is reserved (built-in or MCP namespace)`);
  }
  const apiVersion = normalizeApiVersion(name, contract.apiVersion);
  const capabilities = normalizeCapabilities(name, contract.capabilities);
  const projectors = normalizeProjectors(name, contract.projectors);
  return {
    apiVersion,
    name,
    path: sourcePath,
    capabilities,
    tools: normalizeTools(name, contract.tools),
    recipes: normalizeRecipes(name, contract.recipes, reservedRecipeNames),
    rules: normalizeRules(name, contract.rules),
    piRules: normalizePiRules(name, contract.piRules),
    projectors,
  };
}

export function validatePluginContract(mod, opts = {}) {
  const plugin = normalizeExternalPlugin(mod, opts);
  return { ok: true, plugin };
}

export async function loadExternalPlugins({
  pluginDirs = [],
  env = null,
  cwd = process.cwd(),
  builtinNames = BUILTIN_PLUGIN_NAMES,
  reservedRecipeNames = BUILTIN_RECIPE_NAMES,
} = {}) {
  const entries = resolvePluginEntries({ pluginDirs, env, cwd });
  const plugins = [];
  const seenNames = new Set();
  const seenRecipes = new Map();
  for (const entry of entries) {
    let mod;
    try {
      mod = await import(pathToFileURL(entry).href);
    } catch (e) {
      throw new Error(`plugin load failed (${entry}): ${e instanceof Error ? e.message : String(e)}`);
    }
    const plugin = normalizeExternalPlugin(mod, {
      sourcePath: entry,
      builtinNames,
      reservedRecipeNames,
    });
    if (seenNames.has(plugin.name)) {
      throw new Error(`duplicate plugin name "${plugin.name}" (${entry})`);
    }
    seenNames.add(plugin.name);
    for (const recipeName of Object.keys(plugin.recipes)) {
      if (seenRecipes.has(recipeName)) {
        throw new Error(`duplicate recipe name "${recipeName}" (${entry} and ${seenRecipes.get(recipeName)})`);
      }
      seenRecipes.set(recipeName, entry);
    }
    plugins.push(plugin);
  }
  return plugins;
}

export function pluginRecipeNames(plugins = []) {
  const names = [];
  for (const plugin of Array.isArray(plugins) ? plugins : []) {
    for (const name of Object.keys(plugin?.recipes ?? {})) names.push(name);
  }
  return names;
}

export function findPluginRecipe(plugins = [], name) {
  for (const plugin of Array.isArray(plugins) ? plugins : []) {
    const recipes = plugin?.recipes;
    if (recipes && Object.hasOwn(recipes, name)) return recipes[name];
  }
  return null;
}

export function collectExtraRules(plugins = []) {
  const rules = [];
  for (const plugin of Array.isArray(plugins) ? plugins : []) {
    if (Array.isArray(plugin?.rules)) rules.push(...plugin.rules.map((rule) => ({ ...rule })));
  }
  return rules;
}

export function collectPiRules(plugins = []) {
  const rules = [];
  for (const plugin of Array.isArray(plugins) ? plugins : []) {
    if (Array.isArray(plugin?.piRules)) rules.push(...plugin.piRules.map((rule) => ({ ...rule })));
  }
  return rules;
}

export function collectPluginProjectors(plugins = []) {
  const projectors = [];
  for (const plugin of Array.isArray(plugins) ? plugins : []) {
    if (Array.isArray(plugin?.projectors)) {
      for (const proj of plugin.projectors) {
        if (proj && typeof proj.match === 'function' && typeof proj.project === 'function') {
          projectors.push(proj);
        }
      }
    }
  }
  return Object.freeze(projectors);
}
