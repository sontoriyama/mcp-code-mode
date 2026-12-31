// Safe configuration loader for codemode.config.json (user, explicit, and repo-scoped).
// Enforces hard anti-repo-hijacking: a config inside a working repo can NEVER relax
// sandbox, policy, redaction, plugin dirs, manifests, MCP upstreams, or audit settings.
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const CONFIG_FILENAME = 'codemode.config.json';
export const CONFIG_ENV = 'CODEMODE_CONFIG';
export const NO_CONFIG_ENV = 'CODEMODE_NO_CONFIG';
export const MAX_CONFIG_BYTES = 256 * 1024;

// Keys permitted in a repo-local <cwd>/codemode.config.json (safe display/pack subset only).
export const REPO_CONFIG_ALLOWED_KEYS = Object.freeze([
  'schemaVersion',
  'packs',
  'catalogLimit',
  'compact',
  'project',
  'maxOutputChars',
  'wrapPreset',
]);

// Security and execution keys blocked in repo configs (and stripped from group/world-writable user configs on POSIX).
export const SECURITY_AND_EXEC_KEYS = Object.freeze([
  'profile',
  'sandbox',
  'sandboxMemoryMb',
  'sandboxStackKb',
  'policy',
  'allowCliPlugins',
  'allowDestructive',
  'allowExec',
  'allowRemote',
  'allowTools',
  'denyTools',
  'denyServers',
  'denyExec',
  'pluginDirs',
  'mcpConfig',
  'upstreamsFile',
  'auditLog',
  'redact',
  'redactPatterns',
  'quotas',
  'manifest',
  'readOnlyTools',
]);

const REPO_ALLOWED_SET = new Set(['$schema', ...REPO_CONFIG_ALLOWED_KEYS]);
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isTruthyEnv(raw) {
  if (raw === undefined || raw === null) return false;
  const norm = String(raw).trim().toLowerCase();
  return norm === '1' || norm === 'true' || norm === 'yes';
}

function assertNoForbiddenKeys(value, label) {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) assertNoForbiddenKeys(value[i], `${label}[${i}]`);
    return;
  }
  if (!isPlainObject(value)) return;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(`${label}: forbidden key "${key}"`);
    }
    assertNoForbiddenKeys(value[key], `${label}.${key}`);
  }
}

export function resolveUserConfigPath(env = process.env) {
  if (process.platform !== 'win32' && env?.XDG_CONFIG_HOME && String(env.XDG_CONFIG_HOME).trim() !== '') {
    return join(String(env.XDG_CONFIG_HOME).trim(), 'mcp-code-mode', CONFIG_FILENAME);
  }
  const home = env?.HOME || env?.USERPROFILE || homedir();
  return join(home, '.config', 'mcp-code-mode', CONFIG_FILENAME);
}

/**
 * Loads one config JSON file under the specified trust scope:
 *   - 'explicit': passed via --config or CODEMODE_CONFIG (full trust, caller-provided)
 *   - 'user': ~/.config/mcp-code-mode/codemode.config.json (strips relaxing keys if group/world-writable on POSIX)
 *   - 'repo': <cwd>/codemode.config.json (allowlist only; blocks hijacking & confines packs without manifests)
 */
export function loadConfigFile(filePath, { scope = 'user', cwd = process.cwd() } = {}) {
  const resolved = resolve(cwd, filePath);
  const warnings = [];
  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = openSync(resolved, openFlags);
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) {
      if (scope === 'explicit') {
        throw new Error(`config file not found: ${filePath}`);
      }
      return { exists: false, path: resolved, scope, data: {}, packRequests: [], warnings };
    }
    if (e && e.code === 'ELOOP') {
      throw new Error(`config file must not be a symlink: ${filePath}`);
    }
    throw e;
  }
  let stat;
  let content;
  try {
    stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`config path is not a regular file: ${filePath}`);
    }
    if (stat.size > MAX_CONFIG_BYTES) {
      throw new Error(`config file exceeds ${MAX_CONFIG_BYTES} bytes: ${filePath}`);
    }
    const buf = Buffer.allocUnsafe(MAX_CONFIG_BYTES + 1);
    let total = 0;
    while (total <= MAX_CONFIG_BYTES) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total > MAX_CONFIG_BYTES) {
      throw new Error(`config file exceeds ${MAX_CONFIG_BYTES} bytes: ${filePath}`);
    }
    content = buf.toString('utf8', 0, total);
  } finally {
    closeSync(fd);
  }
  let raw;
  try {
    raw = JSON.parse(content.replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new Error(`config JSON parse error in ${filePath}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!isPlainObject(raw)) {
    throw new Error(`config file must be a JSON object: ${filePath}`);
  }
  assertNoForbiddenKeys(raw, filePath);
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) {
    throw new Error(`${filePath}: unsupported schemaVersion ${String(raw.schemaVersion)} (expected 1)`);
  }

  const data = {};
  if (scope === 'repo') {
    const blocked = [];
    for (const [key, value] of Object.entries(raw)) {
      if (!REPO_ALLOWED_SET.has(key)) {
        blocked.push(key);
        continue;
      }
      if (key === '$schema') continue;
      data[key] = value;
    }
    if (blocked.length > 0) {
      warnings.push(
        `[codemode] CONFIG_REPO_HIJACK_BLOCKED: ignored disallowed key(s) in repo config ${resolved}: ${blocked.join(', ')}`,
      );
    }
  } else {
    for (const [key, value] of Object.entries(raw)) {
      if (key === '$schema') continue;
      data[key] = value;
    }
    if (scope === 'user' && process.platform !== 'win32' && (stat.mode & 0o022) !== 0) {
      // Fail closed: a group/world-writable file is untrusted, so it can neither relax
      // protections (sandbox, policy, allowCliPlugins, manifests, MCP upstreams, ...) nor
      // be trusted to tighten them. The whole layer is dropped, packs included.
      for (const key of Object.keys(data)) delete data[key];
      warnings.push(
        `[codemode] CONFIG_INSECURE_PERMISSIONS: ${resolved} is group/world-writable (mode ${(stat.mode & 0o777).toString(8)}); ignored the whole file — run chmod 600`,
      );
    }
  }

  // Normalize pack entries into descriptors; repo packs are ALWAYS confined and manifest-free.
  const packRequests = [];
  if (data.packs !== undefined) {
    if (!Array.isArray(data.packs) || data.packs.some((p) => typeof p !== 'string' || p.trim() === '')) {
      throw new Error(`${filePath}: "packs" must be an array of non-empty path strings`);
    }
    const canonicalCwd = scope === 'repo'
      ? (() => { try { return (realpathSync.native ?? realpathSync)(resolve(cwd)); } catch { return resolve(cwd); } })()
      : null;
    const configDir = dirname(resolved);
    for (const p of data.packs) {
      packRequests.push({
        path: resolve(configDir, p.trim()),
        allowManifest: scope !== 'repo',
        confinedRoot: canonicalCwd,
        scope,
      });
    }
  }

  return { exists: true, path: resolved, scope, data, packRequests, warnings };
}

/**
 * Resolves effective configuration with strict precedence:
 *   explicit (--config / CODEMODE_CONFIG) > user (~/.config/...) > repo (<cwd>/codemode.config.json)
 * CLI flags and env vars are applied on top by the caller (src/run.mjs).
 */
export function resolveEffectiveConfig({
  explicitPath = null,
  noConfig = false,
  cwd = process.cwd(),
  env = process.env,
} = {}) {
  const warnings = [];
  if (noConfig || isTruthyEnv(env?.[NO_CONFIG_ENV])) {
    return { disabled: true, config: {}, packRequests: [], sources: [], warnings };
  }

  const effectiveExplicit = explicitPath || (env?.[CONFIG_ENV] && String(env[CONFIG_ENV]).trim() !== '' ? String(env[CONFIG_ENV]).trim() : null);
  const sources = [];
  const layers = [];

  // Lowest priority: repo config (strictly allowlisted, anti-repo-hijacking).
  const repoLoaded = loadConfigFile(join(cwd, CONFIG_FILENAME), { scope: 'repo', cwd });
  warnings.push(...repoLoaded.warnings);
  if (repoLoaded.exists) {
    sources.push({ scope: 'repo', path: repoLoaded.path });
    layers.push(repoLoaded);
  }

  // Middle priority: user config.
  const userPath = resolveUserConfigPath(env);
  const userLoaded = loadConfigFile(userPath, { scope: 'user', cwd });
  warnings.push(...userLoaded.warnings);
  if (userLoaded.exists) {
    sources.push({ scope: 'user', path: userLoaded.path });
    layers.push(userLoaded);
  }

  // Highest file priority: explicit --config / CODEMODE_CONFIG.
  if (effectiveExplicit) {
    const explicitLoaded = loadConfigFile(effectiveExplicit, { scope: 'explicit', cwd });
    warnings.push(...explicitLoaded.warnings);
    if (explicitLoaded.exists) {
      sources.push({ scope: 'explicit', path: explicitLoaded.path });
      layers.push(explicitLoaded);
    }
  }

  const config = {};
  const packRequests = [];
  for (const layer of layers) {
    for (const [key, value] of Object.entries(layer.data)) {
      if (key === 'packs' || key === 'schemaVersion') continue;
      config[key] = value;
    }
    packRequests.push(...layer.packRequests);
  }

  return { disabled: false, config, packRequests, sources, warnings };
}
