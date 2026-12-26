// B6/D4: host tool policies ("lo destructivo no va en código" + strict readonly):
// - default: blocks tools whose upstream catalog declares annotations.destructiveHint: true
//   with DESTRUCTIVE_TOOL_BLOCKED (or DESTRUCTIVE_POLICY_UNVERIFIED when tools/list fails)
//   unless the host opted in with --allow-destructive.
// - readonly (--policy readonly): allows ONLY tools declaring annotations.readOnlyHint: true
//   (and not destructiveHint: true); every other call fails before dispatch with
//   READONLY_POLICY_BLOCKED. Incompatible with --allow-destructive.
import { realpathSync } from 'node:fs';
import { basename, extname, posix, win32 } from 'node:path';
import { resolveExecutable, ToolCallError } from './core.mjs';

const COMPILED_READONLY_REGEXES = Symbol('codemode.compiledReadOnlyRegexes');
const COMPILED_EXEC_MATCHER = Symbol('codemode.compiledExecMatcher');

export const VALID_POLICIES = Object.freeze(['default', 'readonly']);
export const DESTRUCTIVE_TOOL_BLOCKED = 'DESTRUCTIVE_TOOL_BLOCKED';
export const DESTRUCTIVE_POLICY_UNVERIFIED = 'DESTRUCTIVE_POLICY_UNVERIFIED';
export const READONLY_POLICY_BLOCKED = 'READONLY_POLICY_BLOCKED';
export const EXEC_POLICY_DENIED = 'EXEC_POLICY_DENIED';

export function parsePolicyMode(raw, source = '--policy') {
  if (raw === undefined || raw === null) return 'default';
  if (typeof raw !== 'string') {
    throw new Error(`${source} requires one of: ${VALID_POLICIES.join(', ')}`);
  }
  const norm = raw.trim();
  if (!VALID_POLICIES.includes(norm)) {
    throw new Error(`invalid ${source} value: ${raw} (expected: ${VALID_POLICIES.join(', ')})`);
  }
  return norm;
}

export function validatePolicyConfig({
  policy = 'default',
  allowDestructive = false,
  policySource = '--policy',
  allowDestructiveSource = '--allow-destructive',
} = {}) {
  const mode = parsePolicyMode(policy, policySource);
  if (mode === 'readonly' && allowDestructive === true) {
    throw new Error(`${policySource} readonly cannot be combined with ${allowDestructiveSource}`);
  }
  return mode;
}

export class DestructiveToolBlockedError extends ToolCallError {
  constructor(toolName) {
    super(
      toolName,
      `tool "${toolName}" is declared destructive (annotations.destructiveHint: true) and is blocked inside code-mode programs by default; call it as a native MCP tool, or start the CLI/server with --allow-destructive to compose it in code`,
    );
    this.name = 'DestructiveToolBlockedError';
    this.code = DESTRUCTIVE_TOOL_BLOCKED;
  }
}

// Fail-closed: when the upstream catalog is unreachable we cannot know whether a
// tool is destructive, so an upstream call is rejected instead of assumed safe.
export class DestructivePolicyUnverifiedError extends ToolCallError {
  constructor(toolName) {
    super(
      toolName,
      `cannot verify annotations for tool "${toolName}" because the upstream catalog (tools/list) is unavailable; call it as a native MCP tool, retry when the upstream responds, or start with --allow-destructive`,
    );
    this.name = 'DestructivePolicyUnverifiedError';
    this.code = DESTRUCTIVE_POLICY_UNVERIFIED;
  }
}

export class ReadOnlyPolicyBlockedError extends ToolCallError {
  constructor(toolName, message) {
    super(
      toolName,
      message ?? `tool "${toolName}" is blocked under --policy readonly because it does not declare annotations.readOnlyHint: true; invoke it outside readonly mode or as a native MCP tool`,
    );
    this.name = 'ReadOnlyPolicyBlockedError';
    this.code = READONLY_POLICY_BLOCKED;
  }
}

export class ExecPolicyDeniedError extends ToolCallError {
  constructor(toolName, cmd, reason) {
    super(
      toolName,
      reason ?? `executable "${cmd}" is denied by exec policy (--allow-exec/--deny-exec)`,
    );
    this.name = 'ExecPolicyDeniedError';
    this.code = EXEC_POLICY_DENIED;
  }
}

function escapeRegexLiteral(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function globToRegExpSource(pattern) {
  return pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
}

function globToRegExp(pattern, { caseInsensitive = false } = {}) {
  return new RegExp(`^${globToRegExpSource(pattern)}$`, caseInsensitive ? 'i' : '');
}

export function parseReadOnlyToolSpecs(raw, source = '--readonly-tools') {
  if (raw === undefined || raw === null) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const expanded = [];
  for (const item of items) {
    if (typeof item !== 'string') {
      throw new TypeError(`${source} expects string specs (e.g. "alias:tool1,tool2", "alias:*", or "mcp.alias.tool")`);
    }
    const trimmed = item.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(':');
    if (colon >= 0) {
      const alias = trimmed.slice(0, colon).trim();
      const rest = trimmed.slice(colon + 1).trim();
      if (!alias || !rest) {
        throw new Error(`invalid ${source} spec: ${item} (expected "alias:tool1,tool2" or "alias:*")`);
      }
      const prefix = alias.startsWith('mcp.') ? alias : `mcp.${alias}`;
      for (const part of rest.split(',')) {
        const tool = part.trim();
        if (!tool) continue;
        expanded.push(`${prefix}.${tool}`);
      }
    } else {
      for (const part of trimmed.split(',')) {
        const token = part.trim();
        if (!token) continue;
        expanded.push(token);
      }
    }
  }
  return expanded;
}

export function makeReadOnlyToolMatcher(raw, source = '--readonly-tools') {
  if (typeof raw === 'function' && Array.isArray(raw[COMPILED_READONLY_REGEXES])) {
    return raw;
  }
  let regexes;
  if (Array.isArray(raw)) {
    const precompiled = [];
    const rawStrings = [];
    for (const item of raw) {
      if (typeof item === 'function' && Array.isArray(item[COMPILED_READONLY_REGEXES])) {
        precompiled.push(item);
      } else {
        rawStrings.push(item);
      }
    }
    const specs = rawStrings.length > 0 ? parseReadOnlyToolSpecs(rawStrings, source) : [];
    if (precompiled.length === 1 && specs.length === 0) {
      return precompiled[0];
    }
    regexes = [];
    for (const fn of precompiled) {
      for (const re of fn[COMPILED_READONLY_REGEXES]) regexes.push(re);
    }
    for (const spec of specs) {
      regexes.push(globToRegExp(spec));
    }
  } else {
    const specs = parseReadOnlyToolSpecs(raw, source);
    regexes = specs.map((spec) => globToRegExp(spec));
  }
  const matcher = regexes.length === 0
    ? () => false
    : (toolName) => {
      const name = String(toolName ?? '');
      return regexes.some((re) => re.test(name));
    };
  matcher[COMPILED_READONLY_REGEXES] = Object.freeze(regexes);
  return matcher;
}

export function parseExecPolicyList(raw, source = '--allow-exec') {
  if (raw === undefined || raw === null) return null;
  // An explicitly empty array means "no restriction"; a supplied string that parses to nothing
  // is malformed and must not silently disable the allowlist.
  if (Array.isArray(raw) && raw.length === 0) return null;
  const rawItems = Array.isArray(raw) ? raw : [raw];
  const entries = [];
  for (const item of rawItems) {
    if (typeof item !== 'string') {
      throw new TypeError(`${source} expects a comma-separated string or array of executable names/patterns`);
    }
    for (const part of item.split(',')) {
      const token = part.trim();
      if (token) entries.push(token);
    }
  }
  if (entries.length === 0) {
    throw new Error(`invalid ${source} spec: ${JSON.stringify(Array.isArray(raw) ? raw : String(raw))} (expected executable names or a comma-separated list)`);
  }
  return entries;
}

const WIN_EXEC_EXTS = new Set(['.exe', '.cmd', '.bat', '.com']);

function normalizeExecName(rawCmd, platform = process.platform) {
  const str = String(rawCmd ?? '').trim();
  const win = platform === 'win32';
  // Path rules are matched against a normalized path so `/bin/./node`,
  // `/bin/../bin/node`, and `C:\bin\..\bin\node.exe` cannot slip past a deny rule.
  const normalizedPath = win
    ? (str ? win32.normalize(str).toLowerCase() : str)
    : (str ? posix.normalize(str) : str);
  const baseRaw = win
    ? (str.split(/[\\/]/).pop() || '')
    : basename(str);
  const baseLower = win ? baseRaw.toLowerCase() : baseRaw;
  const ext = extname(baseLower).toLowerCase();
  const bare = win && WIN_EXEC_EXTS.has(ext)
    ? baseLower.slice(0, -ext.length)
    : baseLower;
  return { normalizedPath, base: baseLower, bare };
}

function splitPathGlob(pattern, win) {
  const segs = pattern.split(/[\\/]/);
  const firstWild = segs.findIndex((s) => s.includes('*'));
  if (firstWild === -1) return null;
  const prefixSegs = segs.slice(0, firstWild);
  const suffixSegs = segs.slice(firstWild);
  const sepChar = win ? '\\' : '/';
  let literalPrefix;
  if (prefixSegs.length === 0) {
    literalPrefix = '.';
  } else if (prefixSegs.length === 1 && prefixSegs[0] === '') {
    literalPrefix = sepChar;
  } else if (win && prefixSegs.length === 1 && /^[A-Za-z]:$/.test(prefixSegs[0])) {
    literalPrefix = `${prefixSegs[0]}\\`;
  } else {
    literalPrefix = prefixSegs.join(sepChar);
  }
  return { literalPrefix, globSuffix: suffixSegs.join(sepChar) };
}

export function makeExecMatcher(raw, source = '--allow-exec', platform = process.platform) {
  if (typeof raw === 'function' && raw[COMPILED_EXEC_MATCHER]) {
    if (raw[COMPILED_EXEC_MATCHER].platform === platform) return raw;
    raw = raw[COMPILED_EXEC_MATCHER].list;
  }
  const list = parseExecPolicyList(raw, source);
  if (!list) return null;
  const win = platform === 'win32';
  const pathMod = win ? win32 : posix;
  const rules = list.map((pattern) => {
    const hasSep = pattern.includes('/') || pattern.includes('\\');
    if (hasSep) {
      const norm = win ? win32.normalize(pattern).toLowerCase() : posix.normalize(pattern);
      const isAbs = pathMod.isAbsolute(pattern);
      const hasWild = pattern.includes('*');
      // Never compile a raw relative glob (e.g. `./*` normalizes to `*`, which matches every path).
      const regexes = (hasWild && !isAbs) ? [] : [globToRegExp(norm, { caseInsensitive: win })];
      // Resolve exact absolute symlinks and relative paths/globs lazily per call so reused
      // gateway matchers track symlink rotation and effective call cwd without recompilation.
      const absPathRule = (!hasWild && isAbs && platform === process.platform) ? pattern : null;
      const relativePattern = (!hasWild && !isAbs && platform === process.platform) ? pattern : null;
      const pathGlob = hasWild ? { ...splitPathGlob(pattern, win), isAbsolute: isAbs } : null;
      return { kind: 'path', regexes, absPathRule, relativePattern, pathGlob };
    }
    const norm = win ? pattern.toLowerCase() : pattern;
    const ext = extname(norm).toLowerCase();
    const stripped = win && WIN_EXEC_EXTS.has(ext) ? norm.slice(0, -ext.length) : norm;
    return {
      kind: 'name',
      reExact: globToRegExp(norm, { caseInsensitive: win }),
      reBare: globToRegExp(stripped, { caseInsensitive: win }),
    };
  });
  const matcher = (cmd, callCwd = process.cwd()) => {
    const { normalizedPath, base, bare } = normalizeExecName(cmd, platform);
    if (!base) return false;
    return rules.some((rule) => {
      if (rule.kind === 'path') {
        if (rule.regexes.some((re) => re.test(normalizedPath))) return true;
        if (rule.absPathRule) {
          try {
            const real = realpathSync(rule.absPathRule);
            const canonNorm = win ? win32.normalize(real).toLowerCase() : posix.normalize(real);
            if (canonNorm === normalizedPath) return true;
          } catch {
            // Missing or dangling symlink target: fail closed.
          }
        }
        if (rule.relativePattern) {
          const effectiveBase = typeof callCwd === 'string' && callCwd.trim() ? callCwd : process.cwd();
          const abs = pathMod.resolve(effectiveBase, rule.relativePattern);
          try {
            const real = realpathSync(abs);
            const canonNorm = win ? win32.normalize(real).toLowerCase() : posix.normalize(real);
            if (canonNorm === normalizedPath) return true;
          } catch {
            // Non-existent relative target at callCwd: no match.
          }
        }
        if (rule.pathGlob) {
          const effectiveBase = typeof callCwd === 'string' && callCwd.trim() ? callCwd : process.cwd();
          const absPrefix = rule.pathGlob.isAbsolute
            ? pathMod.resolve(rule.pathGlob.literalPrefix)
            : pathMod.resolve(effectiveBase, rule.pathGlob.literalPrefix);
          let resolvedPrefix = absPrefix;
          if (platform === process.platform) {
            try {
              resolvedPrefix = realpathSync(absPrefix);
            } catch {
              return false;
            }
          }
          const canonPrefix = win ? win32.normalize(resolvedPrefix).toLowerCase() : posix.normalize(resolvedPrefix);
          const sepChar = win ? '\\' : '/';
          const suffix = win ? rule.pathGlob.globSuffix.toLowerCase() : rule.pathGlob.globSuffix;
          // The resolved prefix is filesystem-derived and may contain glob metacharacters
          // (e.g. a symlink target with a literal `*`); keep it literal so it cannot widen the grant.
          const prefixSource = escapeRegexLiteral(canonPrefix.endsWith(sepChar) ? canonPrefix : `${canonPrefix}${sepChar}`);
          if (new RegExp(`^${prefixSource}${globToRegExpSource(suffix)}$`, win ? 'i' : '').test(normalizedPath)) return true;
        }
        return false;
      }
      return rule.reExact.test(base) || rule.reBare.test(bare);
    });
  };
  matcher[COMPILED_EXEC_MATCHER] = { platform, list };
  return matcher;
}

export function isDestructiveAnnotations(annotations) {
  return Boolean(annotations && typeof annotations === 'object' && annotations.destructiveHint === true);
}

export function isReadOnlyAnnotations(annotations) {
  return Boolean(
    annotations
    && typeof annotations === 'object'
    && annotations.readOnlyHint === true
    && annotations.destructiveHint !== true,
  );
}

// Per-run state shared by the scoped tools and the callTool helper: it gates the
// call, records what happened and feeds `stats.policy` (absent when no gated
// event occurred, so other envelopes stay unchanged).
export function createPolicyState({
  allowDestructive = false,
  policy = 'default',
  readOnlyTools = null,
  allowExec = null,
  denyExec = null,
} = {}) {
  const mode = validatePolicyConfig({ policy, allowDestructive });
  const isReadOnlyOverride = makeReadOnlyToolMatcher(readOnlyTools, '--readonly-tools');
  const allowExecMatcher = makeExecMatcher(allowExec, '--allow-exec');
  const denyExecMatcher = makeExecMatcher(denyExec, '--deny-exec');
  const blocked = [];
  const unverified = [];
  const execDenied = [];
  let destructiveCalls = 0;
  const allowed = mode === 'default' && Boolean(allowDestructive);
  return {
    mode,
    allowDestructive: allowed,
    hasAllowExec: Boolean(allowExecMatcher),
    isReadOnlyOverride,
    check(toolName, annotations) {
      if (mode === 'readonly') {
        if (isReadOnlyAnnotations(annotations)) return;
        if (!isDestructiveAnnotations(annotations) && isReadOnlyOverride(toolName)) return;
        blocked.push(toolName);
        throw new ReadOnlyPolicyBlockedError(toolName);
      }
      if (!isDestructiveAnnotations(annotations)) return;
      if (!allowed) {
        blocked.push(toolName);
        throw new DestructiveToolBlockedError(toolName);
      }
      destructiveCalls += 1;
    },
    checkExec(toolName, cmd, { env = process.env, cwd = process.cwd(), platform = process.platform } = {}) {
      // Deterministic precedence: deny-exec > allow-exec > --policy.
      // Matches by canonical resolved executable (realpath + PATH/PATHEXT + regular file),
      // never by toolName/label, and returns that exact resolution for spawn/execFile.
      if (mode === 'readonly' && !denyExecMatcher && !allowExecMatcher) {
        blocked.push(toolName);
        throw new ReadOnlyPolicyBlockedError(toolName);
      }
      const validCmd = typeof cmd === 'string' && cmd.trim().length > 0;
      const resolved = validCmd ? resolveExecutable(cmd, { env, cwd, platform }) : null;
      if (denyExecMatcher) {
        const denyHit = (resolved?.canonicalPath && denyExecMatcher(resolved.canonicalPath, cwd))
          || (resolved?.resolvedPath && denyExecMatcher(resolved.resolvedPath, cwd))
          || (validCmd && denyExecMatcher(cmd, cwd));
        if (denyHit) {
          execDenied.push(String(cmd));
          const detail = resolved?.canonicalPath && resolved.canonicalPath !== cmd
            ? `executable "${cmd}" (resolved to "${resolved.canonicalPath}") is blocked by --deny-exec`
            : `executable "${cmd}" is blocked by --deny-exec`;
          throw new ExecPolicyDeniedError(toolName, cmd, detail);
        }
      }
      if (allowExecMatcher) {
        if (!resolved?.canonicalPath) {
          execDenied.push(String(cmd));
          throw new ExecPolicyDeniedError(
            toolName,
            cmd,
            `executable "${cmd}" could not be resolved to an existing regular file permitted by --allow-exec`,
          );
        }
        if (allowExecMatcher(resolved.canonicalPath, cwd)) return resolved;
        execDenied.push(String(cmd));
        throw new ExecPolicyDeniedError(
          toolName,
          cmd,
          `executable "${cmd}" (resolved to "${resolved.canonicalPath}") is not permitted by --allow-exec`,
        );
      }
      if (mode === 'readonly') {
        blocked.push(toolName);
        throw new ReadOnlyPolicyBlockedError(toolName);
      }
      return resolved;
    },
    unverified(toolName) {
      if (mode === 'readonly') {
        unverified.push(toolName);
        throw new ReadOnlyPolicyBlockedError(
          toolName,
          `tool "${toolName}" is blocked under --policy readonly because its upstream catalog (tools/list) is unavailable and annotations.readOnlyHint: true cannot be verified`,
        );
      }
      if (allowed) return;
      unverified.push(toolName);
      throw new DestructivePolicyUnverifiedError(toolName);
    },
    stats() {
      if (blocked.length === 0 && unverified.length === 0 && execDenied.length === 0 && destructiveCalls === 0) return null;
      return {
        ...(mode !== 'default' ? { mode } : {}),
        allowDestructive: allowed,
        ...(destructiveCalls > 0 ? { destructiveCalls } : {}),
        ...(blocked.length > 0 ? { blocked: [...blocked] } : {}),
        ...(unverified.length > 0 ? { unverified: [...unverified] } : {}),
        ...(execDenied.length > 0 ? { execDenied: [...execDenied] } : {}),
      };
    },
  };
}

// One resolution rule for every call path: static/known annotations are checked
// synchronously; an upstream tool never listed triggers one lazy catalog listing,
// and if that listing failed for its alias the call fails closed.
// Alias of an upstream tool name (`mcp.<alias>.<tool>`), or null for other names.
export function mcpAliasOf(toolName) {
  const name = String(toolName);
  if (!name.startsWith('mcp.')) return null;
  const rest = name.slice(4);
  const dot = rest.indexOf('.');
  const alias = dot >= 0 ? rest.slice(0, dot) : rest;
  return alias.length > 0 ? alias : null;
}

export async function gateUpstreamTool({ policy, name, annotationsFor, ensureAnnotations }) {
  if (!policy) return;
  let annotations = typeof annotationsFor === 'function' ? annotationsFor(name) : undefined;
  const alias = mcpAliasOf(name);
  if (annotations === undefined && typeof ensureAnnotations === 'function' && alias !== null) {
    const failedAliases = await ensureAnnotations(alias);
    annotations = annotationsFor(name);
    if (annotations === undefined && failedAliases && failedAliases.has(alias)) {
      policy.unverified(name);
    }
  }
  policy.check(name, annotations ?? null);
}

// Per-tool flag exposed by list_tools/search_tools/describe_tool for tools the policy cares about.
export function policyFlagsFor(annotations, { allowDestructive = false, policy = 'default', toolName = null, isReadOnlyOverride = null } = {}) {
  const mode = parsePolicyMode(policy);
  if (isDestructiveAnnotations(annotations)) {
    return { destructive: true, policy: (mode === 'readonly' || !allowDestructive) ? 'blocked' : 'allowed' };
  }
  if (mode === 'readonly' && !isReadOnlyAnnotations(annotations)) {
    if (toolName && typeof isReadOnlyOverride === 'function' && isReadOnlyOverride(toolName)) {
      return null;
    }
    return { policy: 'blocked' };
  }
  return null;
}
