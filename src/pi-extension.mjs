// Pi / Gentle Shell recipe-guard extension generator.
//
// Pi and Gentle Shell load extensions from `~/.pi/agent/extensions/` and
// `~/.gentle-shell/agent/extensions/`. An extension subscribes to the
// `tool_call` event and may mutate `event.input` (rewrite) or return
// `{ block: true, reason }`. This module generates that extension source from
// the shared detection rules (`recipe-rules.mjs`), so the installed file is
// self-contained (no imports from this package) while the rules stay a single
// source of truth at generation time.
//
// Zero external dependencies; Node.js >=20 ESM.

import { createHash } from 'node:crypto';
import { isUnsafeRegexSource } from './plugin-loader.mjs';
import { existsSync, mkdirSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  ALREADY_WRAPPED_RE,
  NOISY_RULES,
  VALID_ENFORCE_MODES,
  VERSION_OR_HELP_ONLY_RE,
  isEnforceBypassed,
} from './recipe-rules.mjs';

export const GUARD_EXTENSION_FILENAME = 'mcp-code-mode-guard.js';

/** Harnesses that read Pi-style extensions, with their extension directory. */
export const PI_EXTENSION_TARGETS = Object.freeze({
  pi: Object.freeze(['.pi', 'agent', 'extensions']),
  'gentle-shell': Object.freeze(['.gentle-shell', 'agent', 'extensions']),
});

const CONFIG_MARKER_PREFIX = '// codemode-guard-config ';
const HASH_MARKER_PREFIX = '// codemode-guard-hash ';

const GH_PRE_VALUE_FLAGS = ['-R', '--repo', '--hostname'];
const GH_VIEW_VALUE_FLAGS = [
  '-R', '--repo', '--hostname', '--template', '-t', '--jq', '-q', '--job', '-j', '--json', '--attempt',
];

export function guardExtensionDir(targetId, homeDir = homedir()) {
  const parts = PI_EXTENSION_TARGETS[targetId];
  if (!parts) throw new Error(`unknown Pi extension target: ${targetId} (supported: ${Object.keys(PI_EXTENSION_TARGETS).join(', ')})`);
  return join(homeDir, ...parts);
}

export function guardExtensionPath(targetId, homeDir = homedir()) {
  return join(guardExtensionDir(targetId, homeDir), GUARD_EXTENSION_FILENAME);
}

// The engine below is emitted verbatim into the extension file. It mirrors
// `recipe-rules.mjs`; the parity test keeps both answers identical.
const ENGINE_SOURCE = String.raw`
// Compiled once at load time: tool_call runs on the hot path and must not rebuild regexes.
const COMPILED_RULES = RULES.map(function (r) {
  // Stateful flags would advance lastIndex between tool calls on a compiled regex.
  return {
    recipe: r.recipe,
    preset: r.preset || null,
    re: new RegExp(r.source, String(r.flags || '').replace(/[gy]/g, '')),
  };
});
const BYPASS_VALUES = new Set(['0', 'off', 'false', 'no']);
const PI_RULES_ENV = 'MCP_CODE_MODE_PI_RULES_FILE';
const PI_RULES_MAX_BYTES = 1024 * 1024;
let guardLocalRulesCache = { key: null, rules: [] };

function guardLoadLocalPiRules() {
  const env = typeof process !== 'undefined' ? process.env : null;
  const configured = env && typeof env[PI_RULES_ENV] === 'string' ? env[PI_RULES_ENV].trim() : '';
  if (!configured) {
    guardLocalRulesCache = { key: null, rules: [] };
    return [];
  }
  let fd = null;
  let stat;
  try {
    fd = guardOpenSync(configured, 'r');
    stat = guardFstatSync(fd);
    if (!stat.isFile() || stat.size > PI_RULES_MAX_BYTES) return [];
    const cacheKey = [configured, stat.mtimeMs, stat.size, stat.ino, stat.ctimeMs].join(':');
    if (guardLocalRulesCache.key === cacheKey) return guardLocalRulesCache.rules;
    let text;
    try {
      text = guardReadFileSync(fd, 'utf8');
    } catch (e) {
      // Do not cache a transient read failure under a still-valid cache key.
      return [];
    }
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.rules) ? parsed.rules : []);
    const rules = [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const recipe = typeof entry.recipe === 'string' ? entry.recipe.trim() : '';
      const pattern = typeof entry.pattern === 'string' ? entry.pattern : (typeof entry.source === 'string' ? entry.source : '');
      if (!/^[a-z][a-z0-9-]*$/i.test(recipe) || !pattern || pattern.length > 1000) continue;
      if (guardIsUnsafePattern(pattern)) continue;
      let re;
      try {
        re = new RegExp(pattern, String(entry.flags || '').replace(/[gy]/g, ''));
      } catch (e) {
        continue;
      }
      rules.push({
        recipe: recipe,
        re: re,
        suggestedCommand: typeof entry.suggestedCommand === 'string' && entry.suggestedCommand
          ? entry.suggestedCommand
          : 'mcp-code-mode ' + recipe,
      });
    }
    guardLocalRulesCache = { key: cacheKey, rules: rules };
    return rules;
  } catch (e) {
    return [];
  } finally {
    if (fd !== null) {
      try { guardCloseSync(fd); } catch (e) {}
    }
  }
}

function guardTokenize(command) {
  const tokens = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        const next = command[i + 1];
        if (next === '"' || next === '\\') { current += next; i += 1; continue; }
      }
      if (ch === quote) quote = null; else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) { if (current.length > 0) { tokens.push(current); current = ''; } continue; }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function guardFindCompound(str) {
  let quote = null;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < str.length) { i += 1; continue; }
      if (ch === '"') { quote = null; continue; }
      if (ch === '\u0060' || (ch === '$' && str[i + 1] === '(')) return i;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '\\' && i + 1 < str.length) { i += 1; continue; }
    if (ch === ';' || ch === '<' || ch === '>' || ch === '\u0060' || ch === '\r' || ch === '\n'
      || ch === '|' || ch === '&' || (ch === '$' && str[i + 1] === '(')) return i;
  }
  return -1;
}

function guardMatchGhRunLog(segment) {
  const tokens = guardTokenize(segment);
  if (tokens[0] !== 'gh') return false;
  let i = 1;
  while (i < tokens.length && tokens[i] !== 'run') {
    const tok = tokens[i];
    if (tok.startsWith('--repo=') || tok.startsWith('-R=')) { i += 1; continue; }
    if (GH_PRE_VALUE_FLAGS.includes(tok)) { i += 2; continue; }
    return false;
  }
  if (tokens[i] !== 'run' || tokens[i + 1] !== 'view') return false;
  for (let j = i + 2; j < tokens.length; j += 1) {
    const tok = tokens[j];
    if (tok === '--log' || tok === '--log-failed') return true;
    if (tok.startsWith('--repo=') || tok.startsWith('-R=')) continue;
    if (GH_VIEW_VALUE_FLAGS.includes(tok)) j += 1;
  }
  return false;
}

function guardExtractRepo(segment) {
  const tokens = guardTokenize(segment);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    let candidate = null;
    if ((tok === '-R' || tok === '--repo') && i + 1 < tokens.length) candidate = tokens[i + 1];
    else if (tok.startsWith('--repo=')) candidate = tok.slice('--repo='.length);
    else if (tok.startsWith('-R=')) candidate = tok.slice('-R='.length);
    if (candidate && REPO_RE.test(candidate)) return candidate;
  }
  return null;
}

/** Classify a raw shell command. Returns null when it is not a noisy command. */
export function classifyGuardCommand(rawCommand, extraRules) {
  if (typeof rawCommand !== 'string') return null;
  const trimmed = rawCommand.trim();
  if (!trimmed) return null;
  if (ALREADY_WRAPPED_RE.test(trimmed)) return null;
  if (NO_FLAG_RE.test(trimmed)) return null;

  const compoundIdx = guardFindCompound(trimmed);
  const canRewrite = compoundIdx === -1;
  const firstSegment = (compoundIdx === -1 ? trimmed : trimmed.slice(0, compoundIdx)).trim();
  if (!firstSegment) return null;
  if (VERSION_OR_HELP_RE.test(firstSegment)) return null;
  const localRules = extraRules === undefined ? guardLoadLocalPiRules() : extraRules;

  if (guardMatchGhRunLog(firstSegment)) {
    const repo = guardExtractRepo(firstSegment);
    return { recipe: 'gh-ci', suggestedCommand: repo ? 'mcp-code-mode gh-ci ' + repo : 'mcp-code-mode gh-ci', canRewrite: false };
  }

  for (const rule of COMPILED_RULES) {
    if (rule.re.test(firstSegment)) {
      const suggestedCommand = (rule.preset && rule.recipe === 'wrap')
        ? 'mcp-code-mode wrap --preset ' + rule.preset + ' -- ' + trimmed
        : 'mcp-code-mode ' + rule.recipe + ' -- ' + trimmed;
      return {
        recipe: rule.recipe,
        suggestedCommand: suggestedCommand,
        canRewrite: rule.canRewrite === false ? false : canRewrite,
      };
    }
  }

  for (const rule of localRules || []) {
    if (!rule || !(rule.re instanceof RegExp)) continue;
    const match = rule.re.exec(firstSegment);
    if (!match) continue;
    const template = String(rule.suggestedCommand || ('mcp-code-mode ' + rule.recipe));
    const suggestion = template.replace(/\$(\$|[1-9])/g, function (whole, digit) {
      if (digit === '$') return '$';
      const captured = match[Number(digit)];
      return captured === undefined ? '' : captured;
    });
    return { recipe: rule.recipe, suggestedCommand: suggestion, canRewrite: false };
  }
  return null;
}

export function isGuardBypassed(env) {
  const raw = env && env.CODEMODE_ENFORCE;
  if (raw === undefined || raw === null) return false;
  return BYPASS_VALUES.has(String(raw).trim().toLowerCase());
}

export default function registerMcpCodeModeGuard(pi) {
  if (!CONFIG.enforce) return;
  try {
    pi.on('tool_call', (event) => {
      try {
        if (!event || event.toolName !== 'bash') return;
        const input = event.input;
        if (!input || typeof input.command !== 'string') return;
        if (isGuardBypassed(typeof process !== 'undefined' ? process.env : null)) return;
        const match = classifyGuardCommand(input.command);
        if (!match) return;
        if (CONFIG.enforceMode === 'rewrite' && match.canRewrite) {
          input.command = match.suggestedCommand;
          return;
        }
        return {
          block: true,
          reason: 'mcp-code-mode guard: run \'' + match.suggestedCommand + '\' instead (bypass: CODEMODE_ENFORCE=0)',
        };
      } catch {
        return;
      }
    });
  } catch {
    // fail-open: never break a tool call because the guard could not register
  }
}
`;

function rulesJson() {
  return JSON.stringify(
    NOISY_RULES.map((r) => ({
      recipe: r.recipe,
      ...(r.preset ? { preset: r.preset } : {}),
      source: r.re.source,
      flags: r.re.flags,
    })),
    null,
    2,
  );
}

/**
 * Render the self-contained Pi/Gentle Shell extension source.
 * @param {{enforce?: boolean, enforceMode?: string}} options
 */
export function renderGuardExtensionSource({ enforce = true, enforceMode = 'rewrite' } = {}) {
  const mode = VALID_ENFORCE_MODES.includes(enforceMode) ? enforceMode : 'rewrite';
  const config = { enforce: Boolean(enforce), enforceMode: mode };
  const head = `// Generated by mcp-code-mode setup. Do not edit by hand.
// Pi / Gentle Shell recipe guard: rewrites or blocks noisy shell commands
// (test runners, builds, verbose log dumps) to their mcp-code-mode recipe.
// Bypass: set CODEMODE_ENFORCE=0 in the environment.
// codemode-guard-config ${JSON.stringify(config)}
`;
  // The generated extension is an ESM module: these node: imports feed guardLoadLocalPiRules.
  const body = `\nimport { closeSync as guardCloseSync, fstatSync as guardFstatSync, openSync as guardOpenSync, readFileSync as guardReadFileSync } from 'node:fs';\nconst CONFIG = ${JSON.stringify(config)};
const RULES = ${rulesJson()};
const ALREADY_WRAPPED_RE = ${ALREADY_WRAPPED_RE.toString()};
const VERSION_OR_HELP_RE = ${VERSION_OR_HELP_ONLY_RE.toString()};
const NO_FLAG_RE = ${'/(?:^|\\s)--no-[A-Za-z0-9-]/'};
const GH_PRE_VALUE_FLAGS = ${JSON.stringify(GH_PRE_VALUE_FLAGS)};
const GH_VIEW_VALUE_FLAGS = ${JSON.stringify(GH_VIEW_VALUE_FLAGS)};
const REPO_RE = ${'/^(?:[A-Za-z0-9_.-]+\\/)?[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+$/'};
const guardIsUnsafePattern = ${isUnsafeRegexSource.toString()};
${ENGINE_SOURCE}`;
  // The hash covers the configuration marker AND the body, so neither can be edited unnoticed.
  const hash = createHash('sha256').update(head + body).digest('hex');
  return `${head}// codemode-guard-hash ${hash}\n${body}`;
}

/**
 * Install the guard extension for the given Pi-style targets.
 * @param {{targets?: string[], homeDir?: string, force?: boolean, dryRun?: boolean, enforce?: boolean, enforceMode?: string}} options
 */
export function setupGuardExtensions({
  targets = ['pi', 'gentle-shell'],
  homeDir = homedir(),
  force = false,
  dryRun = false,
  enforce = true,
  enforceMode = 'rewrite',
} = {}) {
  const source = renderGuardExtensionSource({ enforce, enforceMode });
  const results = targets
    .filter((id) => Object.hasOwn(PI_EXTENSION_TARGETS, id))
    .map((targetId) => {
      const filePath = guardExtensionPath(targetId, homeDir);
      const existing = existsSync(filePath) ? readFileSync(filePath, 'utf8') : null;
      if (existing === source) {
        return { ok: true, target: targetId, path: filePath, status: 'ok', written: false };
      }
      if (existing !== null && !force) {
        // Same contract as an MCP entry: never overwrite a file we did not write without --force.
        return {
          ok: true,
          target: targetId,
          path: filePath,
          status: dryRun ? 'would-update' : 'differs',
          written: false,
          ...(dryRun ? {} : { fix: 'mcp-code-mode --setup --agents ' + targetId + ' --force' }),
        };
      }
      if (dryRun) {
        return {
          ok: true,
          target: targetId,
          path: filePath,
          status: existing === null ? 'would-add' : 'would-update',
          written: false,
        };
      }
      try {
        if (lstatSync(filePath).isSymbolicLink()) {
          return {
            ok: false,
            target: targetId,
            path: filePath,
            status: 'symlink',
            written: false,
            message: 'refusing to write ' + filePath + ': it is a symbolic link (dotfile managers own the real file)',
          };
        }
      } catch (e) {
        if (e?.code !== 'ENOENT') {
          return { ok: false, target: targetId, path: filePath, status: 'unreadable', written: false, message: e instanceof Error ? e.message : String(e) };
        }
      }
      mkdirSync(join(filePath, '..'), { recursive: true });
      const tmp = filePath + '.' + process.pid + '.tmp';
      try {
        writeFileSync(tmp, source, 'utf8');
        renameSync(tmp, filePath);
      } catch (e) {
        try { unlinkSync(tmp); } catch { /* nothing to clean */ }
        return { ok: false, target: targetId, path: filePath, status: 'failed', written: false, message: e instanceof Error ? e.message : String(e) };
      }
      return {
        ok: true,
        target: targetId,
        path: filePath,
        status: existing === null ? 'added' : 'updated',
        written: true,
      };
    });
  return { ok: true, enforce: Boolean(enforce), enforceMode, results };
}

/** Read-only probe for --doctor: is the guard extension present and enforcing? */
export function probeGuardExtension({ targetId, homeDir = homedir() } = {}) {
  const filePath = guardExtensionPath(targetId, homeDir);
  if (!existsSync(filePath)) {
    return { status: 'not-installed', path: filePath, fix: 'mcp-code-mode --setup --agents ' + targetId };
  }
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (e) {
    return { status: 'unreadable', path: filePath, message: e instanceof Error ? e.message : String(e) };
  }
  // Parse the single-line marker written by renderGuardExtensionSource; never guess from code shape.
  const lines = text.split(/\r?\n/);
  const markerLine = lines.find((line) => line.startsWith(CONFIG_MARKER_PREFIX));
  if (!markerLine) {
    return { status: 'modified', path: filePath, message: 'guard extension has no config marker; reinstall with --setup --force' };
  }
  let parsed;
  try {
    parsed = JSON.parse(markerLine.slice(CONFIG_MARKER_PREFIX.length));
  } catch {
    return { status: 'modified', path: filePath, message: 'guard extension config marker is not valid JSON; reinstall with --setup --force' };
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.enforce !== 'boolean'
    || (parsed.enforceMode !== 'deny' && parsed.enforceMode !== 'rewrite')) {
    return { status: 'modified', path: filePath, message: 'guard extension config marker has an invalid shape; reinstall with --setup --force' };
  }
  const enforce = parsed.enforce;
  const enforceMode = parsed.enforceMode;
  const hashIndex = lines.findIndex((line) => line.startsWith(HASH_MARKER_PREFIX));
  if (hashIndex === -1) {
    return { status: 'modified', path: filePath, message: 'guard extension has no integrity hash; reinstall with --setup --force' };
  }
  const withoutHash = lines.filter((_line, index) => index !== hashIndex).join('\n');
  const actualHash = createHash('sha256').update(withoutHash).digest('hex');
  if (actualHash !== lines[hashIndex].slice(HASH_MARKER_PREFIX.length).trim()) {
    return { status: 'modified', path: filePath, message: 'guard extension body does not match its integrity hash; reinstall with --setup --force' };
  }
  const expected = renderGuardExtensionSource({ enforce, enforceMode });
  if (text !== expected) {
    // Intact generated file from another package version: rules changed, not tampered.
    return { status: 'outdated', path: filePath, enforce, enforceMode, fix: 'mcp-code-mode --setup --agents ' + targetId + ' --force' };
  }
  return {
    status: enforce ? 'verified' : 'advisory-only',
    path: filePath,
    enforce,
    enforceMode,
  };
}

/**
 * Probe the guard for every Pi-style harness present on this machine.
 * Harnesses that are not installed are omitted (null).
 */
export function probeHarnessGuards({ homeDir = homedir() } = {}) {
  const out = {};
  for (const targetId of Object.keys(PI_EXTENSION_TARGETS)) {
    const home = join(homeDir, PI_EXTENSION_TARGETS[targetId][0]);
    if (!existsSync(home)) {
      out[targetId] = null;
      continue;
    }
    out[targetId] = probeGuardExtension({ targetId, homeDir });
  }
  return out;
}

export { isEnforceBypassed };
