// Level A declarative JSON packs (zero-code, zero deps, safe under --sandbox quickjs).
// Packs declare wrap presets, wrap auto rules, guard rules, MCP payload projection profiles,
// and optional CLI manifests. No import(), no arbitrary code execution.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path';
import { isUnsafeRegexSource } from './plugin-loader.mjs';
import { cliOptionConsumesNextValue, isImplicitRecipeBoundary } from './cli-flags.mjs';
import { WRAP_PRESETS } from './recipes.mjs';

export const PACKS_ENV = 'MCP_CODE_MODE_PACKS';
export const MAX_PACK_BYTES = 512 * 1024;

const PACK_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const ALLOWED_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'name',
  'description',
  'wrapPresets',
  'wrapAutoRules',
  'guardRules',
  'projections',
  'manifest',
]);
const ALLOWED_PRESET_KEYS = new Set([
  'thresholdBytes',
  'headLines',
  'tailLines',
  'maxLineChars',
  'grep',
]);
const ALLOWED_AUTO_RULE_KEYS = new Set(['preset', 'tokens']);
const ALLOWED_GUARD_KEYS = new Set(['recipe', 'pattern', 'flags', 'canRewrite', 'suggestedCommand']);
const ALLOWED_GUARD_RECIPES = new Set(['test', 'build', 'wrap']);
const ALLOWED_PROJECTION_KEYS = new Set([
  'name',
  'match',
  'keepFields',
  'dropFields',
  'maxArrayItems',
  'maxStringChars',
  'maxDepth',
]);
const ALLOWED_MATCH_KEYS = new Set(['tool', 'server', 'keys']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function createPackError(message, code = 'PACK_INVALID') {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertNoForbiddenKeys(value, pathLabel) {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoForbiddenKeys(value[i], `${pathLabel}[${i}]`);
    }
    return;
  }
  if (!isPlainObject(value)) return;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw createPackError(`${pathLabel}: forbidden key "${key}"`);
    }
    assertNoForbiddenKeys(value[key], `${pathLabel}.${key}`);
  }
}

function assertAllowedKeys(obj, allowed, pathLabel) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw createPackError(`${pathLabel}: unknown field "${key}"`);
    }
  }
}

function assertIntInRange(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw createPackError(`${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function assertStringArray(value, { minItems = 1, maxItems = 64, maxLen = 64, label }) {
  if (!Array.isArray(value) || value.length < minItems || value.length > maxItems) {
    throw createPackError(`${label} must be an array of ${minItems}..${maxItems} strings`);
  }
  const out = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== 'string' || item.length === 0 || item.length > maxLen) {
      throw createPackError(`${label}[${i}] must be a non-empty string (max ${maxLen} chars)`);
    }
    out.push(item);
  }
  return Object.freeze(out);
}

function isInsideRoot(canonicalTarget, canonicalRoot) {
  const rel = relative(canonicalRoot, canonicalTarget);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function parsePackPathList(raw) {
  if (raw === undefined || raw === null) return [];
  return String(raw)
    .split(new RegExp(`[${delimiter === ';' ? ';' : ':'},]`))
    .map((entry) => entry.trim())
    .filter(Boolean);
}

// Collects pack paths from env and argv (does not touch the filesystem).
export function collectRequestedPackPaths(argv = [], env = process.env) {
  const paths = parsePackPathList(env?.[PACKS_ENV] ?? '');
  const args = Array.isArray(argv) ? argv : [];
  const recipeState = { recipe: null };
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (arg === '--' || isImplicitRecipeBoundary(args, i, recipeState)) break;
    if (arg === '--pack') {
      const value = args[i + 1];
      if (value === undefined || String(value).trim() === '' || String(value).startsWith('-')) {
        throw new Error('--pack requires a path to a pack.json file or directory');
      }
      paths.push(String(value).trim());
      i += 1;
    } else if (arg.startsWith('--pack=')) {
      const value = arg.slice('--pack='.length);
      if (value.trim() === '') throw new Error('--pack requires a path to a pack.json file or directory');
      paths.push(value.trim());
    } else if (!arg.includes('=') && cliOptionConsumesNextValue(arg, args[i + 1]) && i + 1 < args.length && String(args[i + 1]) !== '--') {
      i += 1;
    }
  }
  return paths;
}

export function validatePackObject(raw, {
  sourcePath = '<pack>',
  allowManifest = true,
  existingPresetNames = new Set(Object.keys(WRAP_PRESETS)),
  // Trusted packs (CLI flags, env, user/explicit config) may author command rewrites.
  // Repo-scoped packs are untrusted: their guard rules can suggest nothing and never rewrite.
  allowRewrite = true,
} = {}) {
  if (!isPlainObject(raw)) {
    throw createPackError(`${sourcePath}: pack must be a JSON object`);
  }
  assertNoForbiddenKeys(raw, sourcePath);
  assertAllowedKeys(raw, ALLOWED_TOP_KEYS, sourcePath);

  if (raw.schemaVersion !== 1) {
    throw createPackError(`${sourcePath}: schemaVersion must be 1`);
  }
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!PACK_NAME_RE.test(name)) {
    throw createPackError(`${sourcePath}: invalid pack name "${name}" (expected ^[a-z][a-z0-9_-]{0,63}$)`);
  }
  if (raw.description !== undefined) {
    if (typeof raw.description !== 'string' || raw.description.length > 300) {
      throw createPackError(`${sourcePath}: description must be a string (max 300 chars)`);
    }
  }
  if (raw.manifest !== undefined && allowManifest === false) {
    throw createPackError(
      `${sourcePath}: pack "${name}" declares a CLI "manifest", which is forbidden from this source`,
      'PACK_MANIFEST_FORBIDDEN',
    );
  }

  // wrapPresets
  const wrapPresets = Object.create(null);
  const localPresetNames = new Set();
  if (raw.wrapPresets !== undefined) {
    if (!isPlainObject(raw.wrapPresets)) {
      throw createPackError(`${sourcePath}: wrapPresets must be an object map`);
    }
    for (const [presetName, spec] of Object.entries(raw.wrapPresets)) {
      if (!PACK_NAME_RE.test(presetName)) {
        throw createPackError(`${sourcePath}: invalid wrapPreset name "${presetName}"`);
      }
      if (Object.hasOwn(WRAP_PRESETS, presetName) || existingPresetNames.has(presetName) || localPresetNames.has(presetName)) {
        throw createPackError(`${sourcePath}: wrapPreset "${presetName}" collides with an existing preset`, 'PACK_PRESET_COLLISION');
      }
      if (!isPlainObject(spec)) {
        throw createPackError(`${sourcePath}: wrapPresets.${presetName} must be an object`);
      }
      assertAllowedKeys(spec, ALLOWED_PRESET_KEYS, `${sourcePath}: wrapPresets.${presetName}`);
      const normalized = {};
      if (spec.thresholdBytes !== undefined) {
        normalized.thresholdBytes = assertIntInRange(spec.thresholdBytes, 1, 1048576, `${sourcePath}: wrapPresets.${presetName}.thresholdBytes`);
      }
      if (spec.headLines !== undefined) {
        normalized.headLines = assertIntInRange(spec.headLines, 0, 200, `${sourcePath}: wrapPresets.${presetName}.headLines`);
      }
      if (spec.tailLines !== undefined) {
        normalized.tailLines = assertIntInRange(spec.tailLines, 0, 200, `${sourcePath}: wrapPresets.${presetName}.tailLines`);
      }
      if (spec.maxLineChars !== undefined) {
        normalized.maxLineChars = assertIntInRange(spec.maxLineChars, 16, 4000, `${sourcePath}: wrapPresets.${presetName}.maxLineChars`);
      }
      if (spec.grep !== undefined) {
        if (typeof spec.grep !== 'string' || spec.grep.length === 0 || spec.grep.length > 200) {
          throw createPackError(`${sourcePath}: wrapPresets.${presetName}.grep must be a non-empty string (max 200 chars)`);
        }
        try {
          new RegExp(spec.grep);
        } catch (e) {
          throw createPackError(`${sourcePath}: wrapPresets.${presetName}.grep invalid regex: ${e instanceof Error ? e.message : String(e)}`);
        }
        if (isUnsafeRegexSource(spec.grep)) {
          throw createPackError(`${sourcePath}: wrapPresets.${presetName}.grep uses an unsafe nested quantifier pattern`);
        }
        normalized.grep = spec.grep;
      }
      localPresetNames.add(presetName);
      wrapPresets[presetName] = Object.freeze(normalized);
    }
  }

  // wrapAutoRules
  const wrapAutoRules = [];
  if (raw.wrapAutoRules !== undefined) {
    if (!Array.isArray(raw.wrapAutoRules) || raw.wrapAutoRules.length > 100) {
      throw createPackError(`${sourcePath}: wrapAutoRules must be an array (max 100 items)`);
    }
    for (let i = 0; i < raw.wrapAutoRules.length; i += 1) {
      const rule = raw.wrapAutoRules[i];
      if (!isPlainObject(rule)) {
        throw createPackError(`${sourcePath}: wrapAutoRules[${i}] must be an object`);
      }
      assertAllowedKeys(rule, ALLOWED_AUTO_RULE_KEYS, `${sourcePath}: wrapAutoRules[${i}]`);
      const preset = typeof rule.preset === 'string' ? rule.preset.trim() : '';
      if (!PACK_NAME_RE.test(preset)) {
        throw createPackError(`${sourcePath}: wrapAutoRules[${i}].preset "${preset}" is invalid`);
      }
      if (!Object.hasOwn(WRAP_PRESETS, preset) && !localPresetNames.has(preset)) {
        throw createPackError(
          `${sourcePath}: wrapAutoRules[${i}].preset "${preset}" does not match any built-in preset or preset declared in this pack`,
        );
      }
      const tokens = assertStringArray(rule.tokens, {
        minItems: 1,
        maxItems: 8,
        maxLen: 64,
        label: `${sourcePath}: wrapAutoRules[${i}].tokens`,
      });
      wrapAutoRules.push(Object.freeze({ preset, tokens }));
    }
  }

  // guardRules
  const guardRules = [];
  if (raw.guardRules !== undefined) {
    if (!Array.isArray(raw.guardRules) || raw.guardRules.length > 100) {
      throw createPackError(`${sourcePath}: guardRules must be an array (max 100 items)`);
    }
    for (let i = 0; i < raw.guardRules.length; i += 1) {
      const rule = raw.guardRules[i];
      if (!isPlainObject(rule)) {
        throw createPackError(`${sourcePath}: guardRules[${i}] must be an object`);
      }
      assertAllowedKeys(rule, ALLOWED_GUARD_KEYS, `${sourcePath}: guardRules[${i}]`);
      if (typeof rule.recipe !== 'string' || !ALLOWED_GUARD_RECIPES.has(rule.recipe)) {
        throw createPackError(`${sourcePath}: guardRules[${i}].recipe must be one of test, build, wrap`);
      }
      if (typeof rule.pattern !== 'string' || rule.pattern.length === 0 || rule.pattern.length > 1000) {
        throw createPackError(`${sourcePath}: guardRules[${i}].pattern must be a non-empty string (max 1000 chars)`);
      }
      const rawFlags = rule.flags === undefined ? '' : rule.flags;
      if (typeof rawFlags !== 'string') {
        throw createPackError(`${sourcePath}: guardRules[${i}].flags must be a string`);
      }
      const flags = rawFlags.replace(/[gy]/g, '');
      let re;
      try {
        re = new RegExp(rule.pattern, flags);
      } catch (e) {
        throw createPackError(`${sourcePath}: guardRules[${i}].pattern invalid regex: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (isUnsafeRegexSource(rule.pattern)) {
        throw createPackError(`${sourcePath}: guardRules[${i}].pattern uses an unsafe nested quantifier pattern`);
      }
      if (rule.canRewrite !== undefined && typeof rule.canRewrite !== 'boolean') {
        throw createPackError(`${sourcePath}: guardRules[${i}].canRewrite must be a boolean`);
      }
      if (rule.suggestedCommand !== undefined && (typeof rule.suggestedCommand !== 'string' || rule.suggestedCommand.length > 300)) {
        throw createPackError(`${sourcePath}: guardRules[${i}].suggestedCommand must be a string (max 300 chars)`);
      }
      const rewriteAllowed = allowRewrite !== false;
      guardRules.push(Object.freeze({
        recipe: rule.recipe,
        pattern: rule.pattern,
        flags,
        re,
        canRewrite: rewriteAllowed && rule.canRewrite !== false,
        ...(rewriteAllowed && rule.suggestedCommand !== undefined ? { suggestedCommand: rule.suggestedCommand } : {}),
        source: `pack:${name}`,
      }));
    }
  }

  // projections
  const projections = [];
  if (raw.projections !== undefined) {
    if (!Array.isArray(raw.projections) || raw.projections.length > 50) {
      throw createPackError(`${sourcePath}: projections must be an array (max 50 items)`);
    }
    for (let i = 0; i < raw.projections.length; i += 1) {
      const p = raw.projections[i];
      if (!isPlainObject(p)) {
        throw createPackError(`${sourcePath}: projections[${i}] must be an object`);
      }
      assertAllowedKeys(p, ALLOWED_PROJECTION_KEYS, `${sourcePath}: projections[${i}]`);
      const pName = typeof p.name === 'string' ? p.name.trim() : '';
      if (!PACK_NAME_RE.test(pName)) {
        throw createPackError(`${sourcePath}: projections[${i}].name "${pName}" is invalid`);
      }
      if (p.keepFields !== undefined && p.dropFields !== undefined) {
        throw createPackError(`${sourcePath}: projections[${i}] cannot specify both keepFields and dropFields`);
      }
      let match;
      if (p.match !== undefined) {
        if (!isPlainObject(p.match)) {
          throw createPackError(`${sourcePath}: projections[${i}].match must be an object`);
        }
        assertAllowedKeys(p.match, ALLOWED_MATCH_KEYS, `${sourcePath}: projections[${i}].match`);
        const m = {};
        if (p.match.tool !== undefined) {
          if (typeof p.match.tool !== 'string' || p.match.tool.length === 0 || p.match.tool.length > 128) {
            throw createPackError(`${sourcePath}: projections[${i}].match.tool must be a non-empty string`);
          }
          m.tool = p.match.tool;
        }
        if (p.match.server !== undefined) {
          if (typeof p.match.server !== 'string' || p.match.server.length === 0 || p.match.server.length > 64) {
            throw createPackError(`${sourcePath}: projections[${i}].match.server must be a non-empty string`);
          }
          m.server = p.match.server;
        }
        if (p.match.keys !== undefined) {
          m.keys = assertStringArray(p.match.keys, {
            minItems: 1,
            maxItems: 20,
            maxLen: 64,
            label: `${sourcePath}: projections[${i}].match.keys`,
          });
        }
        match = Object.freeze(m);
      }
      const normalized = {
        name: pName,
        ...(match ? { match } : {}),
        ...(p.keepFields !== undefined ? { keepFields: assertStringArray(p.keepFields, { minItems: 1, maxItems: 64, maxLen: 64, label: `${sourcePath}: projections[${i}].keepFields` }) } : {}),
        ...(p.dropFields !== undefined ? { dropFields: assertStringArray(p.dropFields, { minItems: 1, maxItems: 64, maxLen: 64, label: `${sourcePath}: projections[${i}].dropFields` }) } : {}),
        ...(p.maxArrayItems !== undefined ? { maxArrayItems: assertIntInRange(p.maxArrayItems, 1, 500, `${sourcePath}: projections[${i}].maxArrayItems`) } : {}),
        ...(p.maxStringChars !== undefined ? { maxStringChars: assertIntInRange(p.maxStringChars, 16, 20000, `${sourcePath}: projections[${i}].maxStringChars`) } : {}),
        ...(p.maxDepth !== undefined ? { maxDepth: assertIntInRange(p.maxDepth, 1, 12, `${sourcePath}: projections[${i}].maxDepth`) } : {}),
        source: `pack:${name}`,
      };
      projections.push(Object.freeze(normalized));
    }
  }

  // manifest (structural check; full validation happens in createManifestTools)
  let manifest = null;
  if (raw.manifest !== undefined) {
    if (!isPlainObject(raw.manifest) || !isPlainObject(raw.manifest.tools)) {
      throw createPackError(`${sourcePath}: manifest must be an object with a "tools" map`);
    }
    manifest = raw.manifest;
  }

  return Object.freeze({
    schemaVersion: 1,
    name,
    description: raw.description ?? '',
    sourcePath,
    wrapPresets: Object.freeze(wrapPresets),
    wrapAutoRules: Object.freeze(wrapAutoRules),
    guardRules: Object.freeze(guardRules),
    projections: Object.freeze(projections),
    manifest,
  });
}

function resolvePackFile(entryPath, cwd, confinedRoot) {
  const target = resolve(cwd, entryPath);
  let stat;
  try {
    stat = statSync(target);
  } catch {
    throw createPackError(`pack path not found: ${entryPath}`, 'PACK_NOT_FOUND');
  }
  let filePath;
  if (stat.isDirectory()) {
    filePath = join(target, 'pack.json');
    let innerStat;
    try {
      innerStat = statSync(filePath);
    } catch {
      throw createPackError(`pack directory has no pack.json: ${entryPath}`, 'PACK_NOT_FOUND');
    }
    if (!innerStat.isFile()) {
      throw createPackError(`pack.json is not a regular file: ${entryPath}`, 'PACK_INVALID');
    }
  } else if (stat.isFile()) {
    if (!/\.json$/i.test(target)) {
      throw createPackError(`pack file must be a .json file: ${entryPath}`, 'PACK_INVALID');
    }
    filePath = target;
  } else {
    throw createPackError(`pack path is neither a file nor a directory: ${entryPath}`, 'PACK_INVALID');
  }

  let canonical;
  try {
    canonical = (realpathSync.native ?? realpathSync)(filePath);
  } catch (e) {
    throw createPackError(`pack path cannot be resolved: ${entryPath} (${e instanceof Error ? e.message : String(e)})`, 'PACK_INVALID');
  }

  if (confinedRoot) {
    let canonicalRoot;
    try {
      canonicalRoot = (realpathSync.native ?? realpathSync)(resolve(confinedRoot));
    } catch (e) {
      throw createPackError(`confined root cannot be resolved: ${confinedRoot} (${e instanceof Error ? e.message : String(e)})`, 'PACK_CONFINEMENT');
    }
    if (!isInsideRoot(canonical, canonicalRoot)) {
      throw createPackError(
        `pack path escapes confined root "${confinedRoot}": ${entryPath}`,
        'PACK_CONFINEMENT',
      );
    }
  }

  const fileStat = statSync(canonical);
  if (fileStat.size > MAX_PACK_BYTES) {
    throw createPackError(`pack file exceeds ${MAX_PACK_BYTES} bytes: ${entryPath}`, 'PACK_TOO_LARGE');
  }
  return canonical;
}

/**
 * Loads and validates Level A declarative JSON packs.
 * Accepts an array of path strings OR `{ path, allowManifest?, confinedRoot?, scope? }` descriptors.
 * A `scope: 'repo'` descriptor is untrusted: manifests are forbidden, command rewrites are
 * disabled, and custom suggested commands are dropped from its guard rules.
 */
export function loadDeclarativePacks({
  packPaths = [],
  env = null,
  cwd = process.cwd(),
  allowManifest = true,
} = {}) {
  const requests = [];
  if (env) {
    for (const p of parsePackPathList(env?.[PACKS_ENV] ?? '')) {
      requests.push({ path: p, allowManifest, confinedRoot: null, allowRewrite: true });
    }
  }
  for (const item of Array.isArray(packPaths) ? packPaths : []) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) requests.push({ path: trimmed, allowManifest, confinedRoot: null, allowRewrite: true });
    } else if (isPlainObject(item) && typeof item.path === 'string' && item.path.trim() !== '') {
      const isRepoScope = item.scope === 'repo';
      requests.push({
        path: item.path.trim(),
        allowManifest: !isRepoScope && item.allowManifest !== false && allowManifest !== false,
        confinedRoot: item.confinedRoot ?? null,
        allowRewrite: !isRepoScope,
      });
    }
  }

  const seenPaths = new Set();
  const existingPresetNames = new Set(Object.keys(WRAP_PRESETS));
  const packs = [];
  const wrapPresets = Object.create(null);
  const wrapAutoRules = [];
  const guardRules = [];
  const projections = [];
  const manifests = [];

  for (const req of requests) {
    const canonical = resolvePackFile(req.path, cwd, req.confinedRoot);
    if (seenPaths.has(canonical)) continue;
    seenPaths.add(canonical);

    let parsed;
    try {
      parsed = JSON.parse(readFileSync(canonical, 'utf8').replace(/^\uFEFF/, ''));
    } catch (e) {
      throw createPackError(`pack JSON parse error in ${req.path}: ${e instanceof Error ? e.message : String(e)}`, 'PACK_INVALID');
    }
    const pack = validatePackObject(parsed, {
      sourcePath: canonical,
      allowManifest: req.allowManifest,
      existingPresetNames,
      allowRewrite: req.allowRewrite,
    });
    for (const presetName of Object.keys(pack.wrapPresets)) {
      existingPresetNames.add(presetName);
      wrapPresets[presetName] = pack.wrapPresets[presetName];
    }
    wrapAutoRules.push(...pack.wrapAutoRules);
    guardRules.push(...pack.guardRules);
    projections.push(...pack.projections);
    if (pack.manifest) {
      manifests.push(Object.freeze({ packName: pack.name, sourcePath: canonical, manifest: pack.manifest }));
    }
    packs.push(pack);
  }

  return Object.freeze({
    packs: Object.freeze(packs),
    wrapPresets: Object.freeze(wrapPresets),
    wrapAutoRules: Object.freeze(wrapAutoRules),
    guardRules: Object.freeze(guardRules),
    projections: Object.freeze(projections),
    manifests: Object.freeze(manifests),
  });
}
