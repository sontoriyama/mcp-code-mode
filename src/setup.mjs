// MCP entry installation (--setup): write the server entry into each known agent's config file.
//
// Zero dependencies, strictly local, never spawns anything, and never touches a file it cannot
// parse or a definition it did not write. Only its own `codemode` entry is created or updated:
// foreign servers, foreign keys and (for JSON) the file's own indentation and line endings are
// preserved, and an existing entry that differs is a conflict unless --force is passed.
import { randomBytes, randomUUID } from 'node:crypto';
import { accessSync, constants as fsConstants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PI_EXTENSION_TARGETS, setupGuardExtensions } from './pi-extension.mjs';

// A caller mistake (bad --agents) must not be reported as an internal failure, and the reverse.
export class SetupUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SetupUsageError';
    this.code = 'SETUP_USAGE';
  }
}

export const SERVER_NAME = 'codemode';
export const DEFAULT_COMMAND = 'mcp-code-mode';
export const DEFAULT_ARGS = Object.freeze(['--serve-mcp']);
export const SANDBOX_QUICKJS_ARGS = Object.freeze(['--serve-mcp', '--sandbox', 'quickjs']);
export const DEFAULT_RUN_SCRIPT = resolve(fileURLToPath(new URL('./run.mjs', import.meta.url)));
const OWN_SRC_DIR = realPathOr(dirname(fileURLToPath(import.meta.url)));

const SETUP_PASSTHROUGH_FLAGS = new Set([
  '--sandbox',
  '--mcp-config',
  '--catalog-limit',
  '--policy',
  '--plugins',
  '--allow-tools',
  '--deny-tools',
  '--readonly-tools',
  '--allow-exec',
  '--deny-exec',
  '--call-trace-limit',
]);

function normalizeCsvList(value, flagName) {
  if (value === null || value === undefined) return [];
  const raw = Array.isArray(value) ? value : String(value).split(',');
  const items = [...new Set(raw.map((s) => String(s).trim()).filter(Boolean))];
  if (items.length === 0 && value !== '' && !(Array.isArray(value) && value.length === 0)) {
    throw new SetupUsageError(`${flagName} requires a non-empty comma-separated list`);
  }
  return items;
}

export function buildServerArgs({
  sandbox = 'none',
  mcpConfig = null,
  catalogLimit = null,
  policy = 'default',
  plugins = null,
  allowTools = null,
  denyTools = null,
  readOnlyTools = null,
  allowExec = null,
  denyExec = null,
  callTraceLimit = null,
} = {}) {
  const args = ['--serve-mcp'];
  if (sandbox === 'quickjs') {
    args.push('--sandbox', 'quickjs');
  } else if (sandbox !== 'none' && sandbox !== null && sandbox !== undefined) {
    throw new SetupUsageError(`invalid --sandbox value: ${sandbox} (supported: none, quickjs)`);
  }
  if (mcpConfig !== null && mcpConfig !== undefined) {
    const trimmed = String(mcpConfig).trim();
    if (!trimmed) throw new SetupUsageError('--mcp-config requires a non-empty file path');
    args.push('--mcp-config', resolve(trimmed));
  }
  if (catalogLimit !== null && catalogLimit !== undefined) {
    const n = Number(catalogLimit);
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new SetupUsageError(`--catalog-limit requires a non-negative integer, got: ${catalogLimit}`);
    }
    args.push('--catalog-limit', String(n));
  }
  if (policy !== null && policy !== undefined && policy !== 'default') {
    if (policy !== 'readonly') {
      throw new SetupUsageError(`invalid --policy value: ${policy} (supported: default, readonly)`);
    }
    args.push('--policy', 'readonly');
  }
  const pluginList = normalizeCsvList(plugins, '--plugins');
  if (pluginList.length > 0) {
    args.push('--plugins', pluginList.join(','));
  }
  const allowList = normalizeCsvList(allowTools, '--allow-tools');
  if (allowList.length > 0) {
    args.push('--allow-tools', allowList.join(','));
  }
  const denyList = normalizeCsvList(denyTools, '--deny-tools');
  if (denyList.length > 0) {
    args.push('--deny-tools', denyList.join(','));
  }
  // readOnlyTools specs carry their own commas ("alias:tool1,tool2"), so each spec keeps its own flag.
  const readOnlySpecs = Array.isArray(readOnlyTools) ? readOnlyTools : (readOnlyTools ? [readOnlyTools] : []);
  for (const spec of readOnlySpecs) {
    const trimmed = String(spec ?? '').trim();
    if (!trimmed) continue;
    args.push('--readonly-tools', trimmed);
  }
  const allowExecList = normalizeCsvList(allowExec, '--allow-exec');
  if (allowExecList.length > 0) args.push('--allow-exec', allowExecList.join(','));
  const denyExecList = normalizeCsvList(denyExec, '--deny-exec');
  if (denyExecList.length > 0) args.push('--deny-exec', denyExecList.join(','));
  if (callTraceLimit !== null && callTraceLimit !== undefined) {
    const n = Number(callTraceLimit);
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new SetupUsageError(`--call-trace-limit requires a non-negative integer, got: ${callTraceLimit}`);
    }
    args.push('--call-trace-limit', String(n));
  }
  return args;
}

function quoteFixArg(value) {
  const s = String(value);
  return /[\s"']/.test(s) ? JSON.stringify(s) : s;
}

function formatSetupFixCommand(specId, { directNode = false, serverArgs = DEFAULT_ARGS, force = false } = {}) {
  const parts = ['mcp-code-mode', '--setup', '--agents', specId];
  for (let i = 1; i < serverArgs.length; i++) {
    parts.push(quoteFixArg(serverArgs[i]));
  }
  if (directNode) parts.push('--direct-node');
  if (force) parts.push('--force');
  return parts.join(' ');
}

function parsePackagedServerArgs(args) {
  if (!Array.isArray(args) || args.length === 0 || args[0] !== '--serve-mcp') return null;
  const seen = new Set();
  let sandbox = null;
  for (let i = 1; i < args.length; i++) {
    const flag = args[i];
    if (typeof flag !== 'string' || !SETUP_PASSTHROUGH_FLAGS.has(flag)) return null;
    // --readonly-tools may repeat (one spec per flag); the other pass-through flags are single.
    if (flag !== '--readonly-tools' && seen.has(flag)) return null;
    if (i + 1 >= args.length || typeof args[i + 1] !== 'string') return null;
    const val = args[++i];
    seen.add(flag);
    if (flag === '--readonly-tools' || flag === '--allow-exec' || flag === '--deny-exec') {
      if (!val.trim()) return null;
    } else if (flag === '--sandbox') {
      if (val !== 'quickjs') return null;
      sandbox = 'quickjs';
    } else if (flag === '--mcp-config') {
      if (!val.trim()) return null;
    } else if (flag === '--catalog-limit' || flag === '--call-trace-limit') {
      if (!/^(0|[1-9]\d*)$/.test(val) || !Number.isSafeInteger(Number(val))) return null;
    } else if (flag === '--policy') {
      if (val !== 'default' && val !== 'readonly') return null;
    } else if (flag === '--plugins' || flag === '--allow-tools' || flag === '--deny-tools') {
      if (!val.trim()) return null;
    }
  }
  return { sandbox };
}

function matchPackagedCommandAndArgs({ storedCommand, storedArgs, defaultCommand, directResolved }) {
  if (typeof storedCommand !== 'string' || !Array.isArray(storedArgs)) return null;
  if (storedCommand === defaultCommand) {
    const parsed = parsePackagedServerArgs(storedArgs);
    if (parsed) return { mode: null, sandbox: parsed.sandbox, command: storedCommand };
  }
  if (
    directResolved
    && storedCommand === directResolved.command
    && storedArgs.length >= 2
    && storedArgs[0] === directResolved.args[0]
  ) {
    const parsed = parsePackagedServerArgs(storedArgs.slice(1));
    if (parsed) return { mode: 'direct-node', sandbox: parsed.sandbox, command: storedCommand };
  }
  return null;
}

const UPSTREAM_FLAGS = ['--mcp-config', '--mcp', '--plugins', '--manifest'];

const NPX_BOOL_FLAGS = new Set(['-y', '--yes', '-q', '--quiet', '--no', '--no-install', '--prefer-offline']);

// A `node <script>` entry is only ours when the script really belongs to this package: another
// tool may also ship a `cli.mjs` that happens to take `--serve-mcp`, and deleting its entry would
// be destroying a config we never wrote.
function realPathOr(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

function isOwnServerScript(script) {
  if (typeof script !== 'string' || !script.trim()) return false;
  const raw = script.trim();
  // A relative script path would be resolved against this process's cwd, not the host's, so it
  // cannot prove ownership: never claim (and never delete) an entry on a guess.
  if (!isAbsolute(raw)) return false;
  const base = raw.split(/[\\/]/).pop().toLowerCase();
  if (base !== 'cli.mjs' && base !== 'run.mjs') return false;
  // Follow symlinks so a package installed through a link (pnpm, npm link) still matches.
  const resolved = realPathOr(resolve(raw));
  const dir = dirname(resolved);
  const sameDir = process.platform === 'win32' ? dir.toLowerCase() === OWN_SRC_DIR.toLowerCase() : dir === OWN_SRC_DIR;
  if (sameDir) return true;
  // Another copy of the same package: its package.json must name mcp-code-mode AND the script
  // must sit in that package's own src/ directory (a tool nested under a directory whose
  // package.json happens to carry our name is not our cli.mjs/run.mjs).
  let current = dir;
  for (;;) {
    let raw = null;
    try {
      raw = readFileSync(join(current, 'package.json'), 'utf8');
    } catch {
      // ENOENT means "no package here"; EACCES/ENOTDIR on a parent must not hide a real package
      // further up, so keep climbing either way.
    }
    if (raw !== null) {
      let name = null;
      try {
        name = JSON.parse(raw)?.name;
      } catch {
        return false;
      }
      if (name !== 'mcp-code-mode' && name !== '@sontoriyama/mcp-code-mode') return false;
      const expected = resolve(realPathOr(current), 'src', base);
      return process.platform === 'win32' ? resolved.toLowerCase() === expected.toLowerCase() : resolved === expected;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

// Only an entry that really launches mcp-code-mode can be missing upstreams or duplicate our
// canonical server key. A different server or a user wrapper is none of this diagnostic's business.
function selfServerArgs(command, args) {
  if (!Array.isArray(args)) return null;
  const strings = args.filter((a) => typeof a === 'string');
  const base = typeof command === 'string' ? (command.trim().split(/[\\/]/).pop() ?? '').toLowerCase() : '';
  if (/^mcp-code-mode(\.(cmd|exe|bat|ps1|mjs))?$/.test(base)) return strings;
  const first = strings[0] ? (strings[0].split(/[\\/]/).pop() ?? '').toLowerCase() : '';
  if (/^node(\.exe)?$/.test(base) && (first === 'run.mjs' || first === 'cli.mjs') && isOwnServerScript(strings[0])) {
    return strings.slice(1);
  }
  if (/^(npx|bunx)(\.(cmd|exe|bat|ps1))?$/.test(base)) {
    let idx = 0;
    while (idx < strings.length && NPX_BOOL_FLAGS.has(strings[idx])) idx++;
    if (idx < strings.length && /^(@sontoriyama\/)?mcp-code-mode(@[^\s]+)?$/i.test(strings[idx])) {
      return strings.slice(idx + 1);
    }
  }
  return null;
}

function isSelfServeMcpEntry(command, args) {
  const strings = selfServerArgs(command, args);
  return Boolean(strings && strings[0] === '--serve-mcp');
}

function isDisabledMcpEntry(spec, record) {
  if (!isPlainObject(record)) return false;
  if (record.disabled === true || record.enabled === false) return true;
  // Jan runs every entry unless it says `active: false`; its file has no `disabled` switch.
  return spec?.id === 'jan' && record.active === false;
}

// Duplicate discovery reads the argument vector independently of optional settings (Kilo stores it
// in `command` as an argv array and may carry `environment`, `enabled`, ... next to it).
function duplicateEntryCommandAndArgs(spec, stored) {
  if (isPlainObject(stored) && spec?.argv && Array.isArray(stored.command)) {
    return { command: typeof stored.command[0] === 'string' ? stored.command[0] : null, args: stored.command.slice(1) };
  }
  return { command: entryCommandOf(stored, null), args: storedArgsOf(spec, stored) };
}

function findDuplicateJsonEntries(spec, servers, serverName) {
  const duplicates = [];
  for (const [key, value] of Object.entries(servers)) {
    if (key === serverName || isDisabledMcpEntry(spec, value)) continue;
    const { command: cmd, args } = duplicateEntryCommandAndArgs(spec, value);
    if (isSelfServeMcpEntry(cmd, args)) {
      duplicates.push({ key, command: cmd, args });
    }
  }
  return duplicates;
}

function findDuplicateChatboxEntries(spec, servers, serverName) {
  const duplicates = [];
  for (let i = 0; i < servers.length; i++) {
    const s = servers[i];
    if (!isPlainObject(s) || s.name === serverName || isDisabledMcpEntry(spec, s)) continue;
    const { command: cmd, args } = duplicateEntryCommandAndArgs(spec, s);
    if (isSelfServeMcpEntry(cmd, args)) {
      duplicates.push({ index: i, key: typeof s.name === 'string' && s.name ? s.name : `#${i}`, command: cmd, args });
    }
  }
  return duplicates;
}

function findDuplicateTomlEntries(text, serverName) {
  const src = String(text ?? '');
  const tables = scanTomlTables(src);
  const duplicates = [];
  const duplicateKeys = new Set();
  for (const table of tables) {
    if (!Array.isArray(table.path) || table.path.length !== 2 || table.path[0] !== 'mcp_servers') continue;
    const name = table.path[1];
    if (!name || name === serverName) continue;
    const parsed = parseTomlTableCommandAndArgs(src.slice(table.start, table.end), { allowExtraKeys: true });
    if (!parsed || !isSelfServeMcpEntry(parsed.command, parsed.args)) continue;
    duplicateKeys.add(name);
    duplicates.push({ key: name, start: table.start, end: table.end, command: parsed.command, args: parsed.args });
  }
  if (duplicateKeys.size > 0) {
    // A duplicate server's subtables (`[mcp_servers.old.env]`) belong to it: leaving them behind
    // would keep a table for a server that no longer exists.
    for (const table of tables) {
      if (!Array.isArray(table.path) || table.path.length < 3 || table.path[0] !== 'mcp_servers') continue;
      if (!duplicateKeys.has(table.path[1])) continue;
      duplicates.push({ key: table.path[1], start: table.start, end: table.end });
    }
  }
  return duplicates;
}

function removeExactSpans(text, spans) {
  if (spans.length === 0) return text;
  const ordered = [...spans].sort((a, b) => b.start - a.start);
  let out = text;
  for (const { start, end } of ordered) {
    out = out.slice(0, start) + out.slice(end);
  }
  return out;
}

function duplicateUpstreamGap(duplicates) {
  return duplicates.some((d) => upstreamGap(d.command, d.args).noUpstreams === true) ? { noUpstreams: true } : {};
}

// Entries that start --serve-mcp with no upstream flag expose an empty tools.* inside run_code.
// --doctor surfaces that cause instead of folding the config silently into agentsDrift. Like
// parsePackagedServerArgs, the serve flag must lead the command: anything else is a config this
// diagnostic does not claim to understand (no false alarms on hand-written guesses).
function upstreamGap(command, args) {
  const strings = selfServerArgs(command, args);
  if (!strings || strings[0] !== '--serve-mcp') return {};
  const flagged = new Set(strings.slice(1).map((token) => (token.includes('=') ? token.slice(0, token.indexOf('=')) : token)));
  return UPSTREAM_FLAGS.some((flag) => flagged.has(flag)) ? {} : { noUpstreams: true };
}

function storedArgsOf(spec, stored) {
  const extracted = extractEntryCommandAndArgs(spec, stored);
  if (extracted && Array.isArray(extracted.args)) return extracted.args;
  if (!isPlainObject(stored)) return null;
  if (Array.isArray(stored.args)) return stored.args;
  if (isPlainObject(stored.transport) && Array.isArray(stored.transport.args)) return stored.transport.args;
  return null;
}

function extractEntryCommandAndArgs(spec, stored) {
  if (!isPlainObject(stored)) return null;
  if (spec?.argv) {
    const keys = Object.keys(stored);
    if (keys.some((k) => k !== 'type' && k !== 'command')) return null;
    if (stored.type !== (spec.entryType ?? 'local')) return null;
    if (!Array.isArray(stored.command) || stored.command.length < 2) return null;
    return { command: stored.command[0], args: stored.command.slice(1) };
  }
  if (spec.nest) {
    const inner = isPlainObject(stored[spec.nest]) ? stored[spec.nest] : stored;
    const keys = Object.keys(inner);
    if (keys.some((k) => k !== 'type' && k !== 'command' && k !== 'args')) return null;
    return { command: inner.command, args: inner.args };
  }
  const keys = Object.keys(stored);
  const allowedEnv = Boolean(spec.defaultEnv) && Object.hasOwn(stored, 'env') && sameJson(stored.env, spec.defaultEnv);
  if (keys.some((k) => k !== 'type' && k !== 'command' && k !== 'args' && !(k === 'env' && allowedEnv))) return null;
  if (spec.entryType && stored.type !== undefined && stored.type !== spec.entryType) return null;
  return { command: stored.command, args: stored.args };
}

// --- Minimal TOML scanning ----------------------------------------------------------------
// Multiline strings (basic `"""` or literal `'''`) can contain text that looks like TOML: a
// `[mcp_servers.fake]` inside `developer_instructions = '''…'''` is not a table and must never be
// discovered, selected or removed. The helpers below track string/comment boundaries.

function skipTomlString(src, start) {
  const quote = src[start];
  if (quote !== '"' && quote !== "'") return start + 1;
  const triple = src.startsWith(quote.repeat(3), start);
  let i = start + (triple ? 3 : 1);
  while (i < src.length) {
    if (triple && src.startsWith(quote.repeat(3), i)) return i + 3;
    const ch = src[i];
    if (!triple && ch === '\n') return i;
    if (quote === '"' && ch === '\\') {
      i += 2;
      continue;
    }
    if (!triple && ch === quote) return i + 1;
    i++;
  }
  return src.length;
}

const TOML_SIMPLE_ESCAPES = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };

function decodeTomlBasicEscape(src, index) {
  const esc = src[index];
  if (esc === undefined) return null;
  if (Object.hasOwn(TOML_SIMPLE_ESCAPES, esc)) return { text: TOML_SIMPLE_ESCAPES[esc], next: index + 1 };
  if (esc === 'u' || esc === 'U') {
    const width = esc === 'u' ? 4 : 8;
    const hex = src.slice(index + 1, index + 1 + width);
    if (hex.length !== width || !/^[0-9A-Fa-f]+$/.test(hex)) return null;
    const code = parseInt(hex, 16);
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return null;
    return { text: String.fromCodePoint(code), next: index + 1 + width };
  }
  return null;
}

function parseTomlKeyPath(inner) {
  const s = inner.trim();
  const parts = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    let part;
    if (s[i] === '"' || s[i] === "'") {
      const quote = s[i++];
      let value = '';
      let closed = false;
      while (i < s.length) {
        const ch = s[i++];
        if (quote === '"' && ch === '\\') {
          const decoded = decodeTomlBasicEscape(s, i);
          if (!decoded) return null;
          value += decoded.text;
          i = decoded.next;
          continue;
        }
        if (ch === quote) {
          closed = true;
          break;
        }
        value += ch;
      }
      if (!closed) return null;
      part = value;
    } else {
      const m = /^[A-Za-z0-9_-]+/.exec(s.slice(i));
      if (!m) return null;
      part = m[0];
      i += m[0].length;
    }
    parts.push(part);
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i < s.length) {
      if (s[i] !== '.') return null;
      i++;
    }
  }
  return parts.length > 0 ? parts : null;
}

function parseTomlTableHeaderLine(src, bracketIndex, lineStart) {
  const isArray = src[bracketIndex + 1] === '[';
  let i = bracketIndex + (isArray ? 2 : 1);
  const innerStart = i;
  let closeAt = -1;
  let afterClose = -1;
  while (i < src.length && src[i] !== '\n') {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      i = skipTomlString(src, i);
      continue;
    }
    if (ch === ']') {
      if (isArray) {
        if (src[i + 1] !== ']') return null;
        closeAt = i;
        afterClose = i + 2;
      } else {
        closeAt = i;
        afterClose = i + 1;
      }
      break;
    }
    if (ch === '[') return null;
    i++;
  }
  if (closeAt < 0) return null;
  let j = afterClose;
  while (j < src.length && (src[j] === ' ' || src[j] === '\t' || src[j] === '\r')) j++;
  if (j < src.length && src[j] === '#') {
    while (j < src.length && src[j] !== '\n') j++;
  }
  if (j < src.length && src[j] !== '\n') return null;
  const lineEnd = j < src.length ? j + 1 : j;
  return {
    lineStart,
    lineEnd,
    path: isArray ? null : parseTomlKeyPath(src.slice(innerStart, closeAt)),
  };
}

function scanTomlTables(text) {
  const src = String(text ?? '');
  const found = [];
  let i = 0;
  let lineStart = 0;
  let onlyWs = true;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\n') {
      i++;
      lineStart = i;
      onlyWs = true;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '#') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (onlyWs && ch === '[') {
      const parsed = parseTomlTableHeaderLine(src, i, lineStart);
      if (parsed) {
        found.push(parsed);
        i = parsed.lineEnd;
        lineStart = i;
        onlyWs = true;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      i = skipTomlString(src, i);
      onlyWs = false;
      continue;
    }
    onlyWs = false;
    i++;
  }
  return found.map((table, idx) => ({
    ...table,
    start: table.lineStart,
    end: idx + 1 < found.length ? found[idx + 1].lineStart : src.length,
  }));
}

function findTomlTable(text, serverName) {
  return scanTomlTables(text).find(
    (table) => Array.isArray(table.path) && table.path.length === 2 && table.path[0] === 'mcp_servers' && table.path[1] === serverName,
  ) ?? null;
}

function tomlReadString(src, start) {
  const quote = src[start];
  if (quote !== '"' && quote !== "'") return null;
  const triple = src.startsWith(quote.repeat(3), start);
  let i = start + (triple ? 3 : 1);
  let value = '';
  while (i < src.length) {
    if (triple && src.startsWith(quote.repeat(3), i)) return { value, next: i + 3 };
    const ch = src[i];
    if (!triple && ch === '\n') return null;
    if (quote === '"' && ch === '\\') {
      if (i + 1 >= src.length) return null;
      const esc = src[i + 1];
      if (triple && (esc === '\n' || esc === '\r')) {
        let j = i + 1;
        while (j < src.length && /\s/.test(src[j])) j++;
        i = j;
        continue;
      }
      const decoded = decodeTomlBasicEscape(src, i + 1);
      if (!decoded) return null;
      value += decoded.text;
      i = decoded.next;
      continue;
    }
    if (!triple && ch === quote) return { value, next: i + 1 };
    value += ch;
    i++;
  }
  return null;
}

function skipTomlValueSpace(src, start) {
  let i = start;
  while (i < src.length) {
    if (/\s/.test(src[i])) {
      i++;
      continue;
    }
    if (src[i] === '#') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    break;
  }
  return i;
}

function tomlReadArray(src, start) {
  let i = start + 1;
  const items = [];
  for (;;) {
    i = skipTomlValueSpace(src, i);
    if (i >= src.length) return null;
    if (src[i] === ']') return { value: items, next: i + 1 };
    const item = tomlReadString(src, i);
    if (!item) return null;
    items.push(item.value);
    i = skipTomlValueSpace(src, item.next);
    if (i >= src.length) return null;
    if (src[i] === ',') {
      i++;
      continue;
    }
    if (src[i] === ']') return { value: items, next: i + 1 };
    return null;
  }
}

function readTomlValue(src, start) {
  let i = start;
  while (i < src.length && (src[i] === ' ' || src[i] === '\t')) i++;
  if (i >= src.length || src[i] === '\n') return null;
  const ch = src[i];
  let type;
  let value = null;
  let next;
  if (ch === '"' || ch === "'") {
    const s = tomlReadString(src, i);
    if (!s) return null;
    type = 'string';
    value = s.value;
    next = s.next;
  } else if (ch === '[') {
    const a = tomlReadArray(src, i);
    if (!a) return null;
    type = 'array';
    value = a.value;
    next = a.next;
  } else if (ch === '{') {
    let depth = 0;
    let j = i;
    let closed = false;
    while (j < src.length) {
      const c = src[j];
      if (c === '"' || c === "'") {
        const s = tomlReadString(src, j);
        if (!s) return null;
        j = s.next;
        continue;
      }
      if (c === '\n') return null;
      if (c === '{') depth++;
      if (c === '}') {
        depth--;
        if (depth === 0) {
          j++;
          closed = true;
          break;
        }
      }
      j++;
    }
    if (!closed) return null;
    type = 'other';
    next = j;
  } else {
    let j = i;
    while (j < src.length && src[j] !== '\n' && src[j] !== '#') j++;
    type = 'other';
    value = src.slice(i, j).trim();
    next = j;
  }
  let k = next;
  while (k < src.length && (src[k] === ' ' || src[k] === '\t' || src[k] === '\r')) k++;
  if (k < src.length && src[k] === '#') {
    while (k < src.length && src[k] !== '\n') k++;
  }
  if (k < src.length && src[k] !== '\n') return null;
  return { type, value, next: k < src.length ? k + 1 : k };
}

// Reads command/args out of a `[mcp_servers.<name>]` table body. `allowExtraKeys` is used only by
// duplicate discovery (an entry with `env`/`timeout` is still ours); the packaged-entry comparison
// keeps rejecting extra settings.
function parseTomlTableCommandAndArgs(tableText, { allowExtraKeys = false } = {}) {
  const src = normalizeEol(String(tableText ?? ''));
  const firstNl = src.indexOf('\n');
  if (firstNl === -1) return null;
  let i = firstNl + 1;
  let command = null;
  let args = null;
  while (i < src.length) {
    i = skipTomlValueSpace(src, i);
    if (i >= src.length) break;
    const eq = src.indexOf('=', i);
    const lineEnd = src.indexOf('\n', i);
    if (eq === -1 || (lineEnd !== -1 && eq > lineEnd)) return null;
    const key = src.slice(i, eq).trim();
    if (!key || /[\n\r]/.test(key)) return null;
    const value = readTomlValue(src, eq + 1);
    if (!value) return null;
    if (key === 'command') {
      if (command !== null || value.type !== 'string') return null;
      command = value.value;
    } else if (key === 'args') {
      if (args !== null || value.type !== 'array') return null;
      args = value.value;
    } else if (!allowExtraKeys) {
      return null;
    }
    i = value.next;
  }
  if (command === null || args === null) return null;
  return { command, args };
}

export function resolveDirectNodeEntry({ args = DEFAULT_ARGS, execPath = process.execPath, scriptPath = DEFAULT_RUN_SCRIPT } = {}) {
  if (!existsSync(scriptPath)) {
    throw new SetupUsageError('--direct-node requires the npm package (src/run.mjs not found on disk); a standalone binary is already an executable image');
  }
  return { command: execPath, args: [scriptPath, ...args] };
}

// A target is one agent's config file. Fields:
//   relPath    home-relative path (POSIX layout; overridden by `paths` where the OS decides)
//   paths      { win32, darwin, linux } segment arrays for configs that do not live under one name
//   container  the JSON key holding the server map; `mcpServers` unless the agent invented its own
//   entryType  a `type` field the agent requires inside each entry (`stdio` for VS Code)
//   detect     directories (home-relative) whose presence means "this agent is installed here"
//   optIn      when true, excluded from auto-detection (`--setup` without `--agents`) even if its config file exists
function target(id, label, parts, form, extra = {}) {
  return Object.freeze({ id, label, relPath: join(...parts), form, ...extra });
}

// VS Code keeps its user config under the platform's application-data directory, so a single
// home-relative path cannot describe it. On Windows that directory is APPDATA, which a roaming
// profile or a OneDrive redirect can move outside the profile, so it is read from the environment —
// but only when the caller did not inject its own home. Segments, not strings: they are joined with
// the platform's own separator when resolved.
const VSCODE_USER = {
  win32: {
    env: 'APPDATA',
    under: ['Code', 'User', 'mcp.json'],
    fallback: ['AppData', 'Roaming', 'Code', 'User', 'mcp.json'],
  },
  darwin: { under: ['Library', 'Application Support', 'Code', 'User', 'mcp.json'] },
  linux: { under: ['.config', 'Code', 'User', 'mcp.json'] },
};
const VSCODE_INSTALL = {
  win32: { env: 'APPDATA', under: ['Code'], fallback: ['AppData', 'Roaming', 'Code'] },
  darwin: { under: ['Library', 'Application Support', 'Code'] },
  linux: { under: ['.config', 'Code'] },
};

// A VS Code extension keeps its own data under the editor's globalStorage, not in the `mcp.json`
// VS Code itself reads: one directory per extension id, then whatever layout the extension chose.
const VSCODE_GLOBAL_STORAGE = {
  win32: { env: 'APPDATA', under: ['Code', 'User', 'globalStorage'], fallback: ['AppData', 'Roaming', 'Code', 'User', 'globalStorage'] },
  darwin: { under: ['Library', 'Application Support', 'Code', 'User', 'globalStorage'] },
  linux: { under: ['.config', 'Code', 'User', 'globalStorage'] },
};

// Zed keeps its user settings per platform: `%APPDATA%\Zed\settings.json` on Windows (read from the
// environment for the same reason as VS Code) and `~/.config/zed/settings.json` on macOS and Linux,
// where XDG_CONFIG_HOME wins when it is set. `settings.json` is JSONC, so it is only rewritten when it
// is plain JSON: a `//` comment would be lost otherwise, exactly as with Kilo Code.
// macOS deliberately carries no `env`: `config_dir()` in `crates/paths/src/paths.rs` reads
// XDG_CONFIG_HOME only for Linux/FreeBSD and otherwise hardcodes `home_dir/.config/zed`, so honouring
// XDG on macOS would write a file Zed never opens.
const ZED_USER = {
  win32: { env: 'APPDATA', under: ['Zed', 'settings.json'], fallback: ['AppData', 'Roaming', 'Zed', 'settings.json'] },
  darwin: { under: ['.config', 'zed', 'settings.json'] },
  linux: { env: 'XDG_CONFIG_HOME', under: ['zed', 'settings.json'], fallback: ['.config', 'zed', 'settings.json'] },
};
const ZED_INSTALL = {
  win32: { env: 'APPDATA', under: ['Zed'], fallback: ['AppData', 'Roaming', 'Zed'] },
  darwin: { under: ['.config', 'zed'] },
  linux: { env: 'XDG_CONFIG_HOME', under: ['zed'], fallback: ['.config', 'zed'] },
};

// Devin Desktop (the product Windsurf became) keeps its MCP config in the Devin configuration
// directory: `%APPDATA%\devin` on Windows and `~/.config/devin`, or `$XDG_CONFIG_HOME/devin`, on macOS
// and Linux. Environment-read for the same reason as VS Code and Zed.
const DEVIN_USER = {
  win32: { env: 'APPDATA', under: ['devin', 'mcp_config.json'], fallback: ['AppData', 'Roaming', 'devin', 'mcp_config.json'] },
  darwin: { env: 'XDG_CONFIG_HOME', under: ['devin', 'mcp_config.json'], fallback: ['.config', 'devin', 'mcp_config.json'] },
  linux: { env: 'XDG_CONFIG_HOME', under: ['devin', 'mcp_config.json'], fallback: ['.config', 'devin', 'mcp_config.json'] },
};

// Copilot — the harness in VS Code and the GitHub Copilot CLI — reads one user-level file on every
// platform: `$COPILOT_HOME/mcp-config.json`, or `~/.copilot/mcp-config.json` when the variable is
// unset. The three platforms share the same layout, so one frozen entry serves all three keys.
const COPILOT_LAYOUT = Object.freeze({
  env: 'COPILOT_HOME',
  under: ['mcp-config.json'],
  fallback: ['.copilot', 'mcp-config.json'],
});
const COPILOT_USER = Object.freeze({
  win32: COPILOT_LAYOUT,
  darwin: COPILOT_LAYOUT,
  linux: COPILOT_LAYOUT,
});

// Jan (janhq/jan) reads its MCP servers from `mcp_config.json` inside its data folder: `%APPDATA%\Jan\data`
// on Windows, `~/Library/Application Support/Jan/data` on macOS and `~/.local/share/Jan/data` on Linux,
// where `XDG_DATA_HOME` moves the base.
//
// Jan resolves that folder itself, in this order (`resolve_jan_data_folder()` and `resolve_config_file_path()`
// in `src-tauri/src/core/app/commands.rs`, constants in `core/app/constants.rs`):
//   1. `$JAN_DATA_FOLDER` when it is set and not empty — the folder itself, every platform;
//   2. `data_folder` inside `settings.json`, the app configuration file that sits beside the default data
//      folder (`%APPDATA%\Jan\settings.json` on Windows) and that Settings > General > Jan Data Folder
//      rewrites. No environment variable can see it;
//   3. `dirs::data_dir()/<APP_NAME>/data`, the default below.
// The three `bases` are that order, so a relocated install is written where its Jan actually reads, and the
// default is only the answer when the app recorded nothing.
const JAN_SETTINGS = {
  win32: { env: 'APPDATA', under: ['Jan', 'settings.json'], fallback: ['AppData', 'Roaming', 'Jan', 'settings.json'] },
  darwin: { under: ['Library', 'Application Support', 'Jan', 'settings.json'] },
  linux: { env: 'XDG_DATA_HOME', under: ['Jan', 'settings.json'], fallback: ['.local', 'share', 'Jan', 'settings.json'] },
};
const JAN_DATA = {
  win32: {
    bases: [
      { env: 'JAN_DATA_FOLDER', under: ['mcp_config.json'] },
      { record: { layout: JAN_SETTINGS.win32, key: 'data_folder' }, under: ['mcp_config.json'] },
      // `%APPDATA%` moves with a roaming profile or a OneDrive redirect, and the data folder moves with it.
      { env: 'APPDATA', under: ['Jan', 'data', 'mcp_config.json'] },
    ],
    fallback: ['AppData', 'Roaming', 'Jan', 'data', 'mcp_config.json'],
  },
  darwin: {
    bases: [
      { env: 'JAN_DATA_FOLDER', under: ['mcp_config.json'] },
      { record: { layout: JAN_SETTINGS.darwin, key: 'data_folder' }, under: ['mcp_config.json'] },
    ],
    fallback: ['Library', 'Application Support', 'Jan', 'data', 'mcp_config.json'],
  },
  // Linux has two: the data folder itself, and the data directory base it is derived from. They are not
  // interchangeable — `$XDG_DATA_HOME/Jan/data` is where `dirs::data_dir()` puts it — so the order here is
  // the order Jan itself resolves them in.
  linux: {
    bases: [
      { env: 'JAN_DATA_FOLDER', under: ['mcp_config.json'] },
      { record: { layout: JAN_SETTINGS.linux, key: 'data_folder' }, under: ['mcp_config.json'] },
      { env: 'XDG_DATA_HOME', under: ['Jan', 'data', 'mcp_config.json'] },
    ],
    fallback: ['.local', 'share', 'Jan', 'data', 'mcp_config.json'],
  },
};

// Cherry Studio has no configuration file to merge an entry into: v1.x persisted its server list in the
// renderer's Redux store (localStorage under the Electron userData directory) and v2.x moved it into the
// `mcp_server` table of `<userData>/Data/cherrystudio.sqlite`. This target's path is that database, the
// place the servers actually live, and it exists so `--agents cherry-studio` explains the situation instead
// of failing as an unknown value and so `--agents all` reports it honestly.
const CHERRY_STUDIO_DATA = {
  win32: { env: 'APPDATA', under: ['CherryStudio', 'Data', 'cherrystudio.sqlite'], fallback: ['AppData', 'Roaming', 'CherryStudio', 'Data', 'cherrystudio.sqlite'] },
  darwin: { under: ['Library', 'Application Support', 'CherryStudio', 'Data', 'cherrystudio.sqlite'] },
  linux: { env: 'XDG_CONFIG_HOME', under: ['CherryStudio', 'Data', 'cherrystudio.sqlite'], fallback: ['.config', 'CherryStudio', 'Data', 'cherrystudio.sqlite'] },
};

function globalStorageLayout(...parts) {
  const layout = {};
  for (const [platform, entry] of Object.entries(VSCODE_GLOBAL_STORAGE)) {
    layout[platform] = {
      ...entry,
      under: [...entry.under, ...parts],
      // The fallback is the path used when the caller injected its own home: it needs the same tail.
      ...(entry.fallback ? { fallback: [...entry.fallback, ...parts] } : {}),
    };
  }
  return layout;
}

// Claude Desktop keeps its MCP config in `claude_desktop_config.json` under the platform's
// application-data directory: `%APPDATA%\Claude\claude_desktop_config.json` on Windows,
// `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS, and
// `$XDG_CONFIG_HOME/Claude/claude_desktop_config.json` (`~/.config/Claude/...`) on Linux.
const CLAUDE_DESKTOP_USER = {
  win32: { env: 'APPDATA', under: ['Claude', 'claude_desktop_config.json'], fallback: ['AppData', 'Roaming', 'Claude', 'claude_desktop_config.json'] },
  darwin: { under: ['Library', 'Application Support', 'Claude', 'claude_desktop_config.json'] },
  linux: { env: 'XDG_CONFIG_HOME', under: ['Claude', 'claude_desktop_config.json'], fallback: ['.config', 'Claude', 'claude_desktop_config.json'] },
};
const CLAUDE_DESKTOP_INSTALL = {
  win32: { env: 'APPDATA', under: ['Claude'], fallback: ['AppData', 'Roaming', 'Claude'] },
  darwin: { under: ['Library', 'Application Support', 'Claude'] },
  linux: { env: 'XDG_CONFIG_HOME', under: ['Claude'], fallback: ['.config', 'Claude'] },
};

// AnythingLLM Desktop stores its MCP server definitions in
// `storage/plugins/anythingllm_mcp_servers.json` inside its Electron userData directory
// (verified against Mintplex-Labs/anything-llm `server/utils/MCP/hypervisor/index.js` and
// AnythingLLM Desktop 1.11.1): top-level `mcpServers`, flat `{command, args, env?}` entries.
const ANYTHINGLLM_USER = {
  win32: { env: 'APPDATA', under: ['anythingllm-desktop', 'storage', 'plugins', 'anythingllm_mcp_servers.json'], fallback: ['AppData', 'Roaming', 'anythingllm-desktop', 'storage', 'plugins', 'anythingllm_mcp_servers.json'] },
  darwin: { under: ['Library', 'Application Support', 'anythingllm-desktop', 'storage', 'plugins', 'anythingllm_mcp_servers.json'] },
  linux: { env: 'XDG_CONFIG_HOME', under: ['anythingllm-desktop', 'storage', 'plugins', 'anythingllm_mcp_servers.json'], fallback: ['.config', 'anythingllm-desktop', 'storage', 'plugins', 'anythingllm_mcp_servers.json'] },
};
const ANYTHINGLLM_INSTALL = {
  win32: { env: 'APPDATA', under: ['anythingllm-desktop'], fallback: ['AppData', 'Roaming', 'anythingllm-desktop'] },
  darwin: { under: ['Library', 'Application Support', 'anythingllm-desktop'] },
  linux: { env: 'XDG_CONFIG_HOME', under: ['anythingllm-desktop'], fallback: ['.config', 'anythingllm-desktop'] },
};

// Chatbox (chatboxai/chatbox) keeps every setting in one `config.json` under its Electron userData
// directory (`%APPDATA%\xyz.chatboxapp.app`, `~/Library/Application Support/xyz.chatboxapp.app`, or
// `$XDG_CONFIG_HOME/xyz.chatboxapp.app`). MCP arrived in 1.14 and lives in `settings.mcp.servers`, an
// ARRAY of `{id, name, enabled, transport}` rather than a server map; a stdio transport is
// `{type: 'stdio', command, args, env?}`. The app's main process creates it with
// `spawn(command, args)` and no shell, so on Windows an npm `.cmd` shim is not runnable there.
const CHATBOX_USER = {
  win32: { env: 'APPDATA', under: ['xyz.chatboxapp.app', 'config.json'], fallback: ['AppData', 'Roaming', 'xyz.chatboxapp.app', 'config.json'] },
  darwin: { under: ['Library', 'Application Support', 'xyz.chatboxapp.app', 'config.json'] },
  linux: { env: 'XDG_CONFIG_HOME', under: ['xyz.chatboxapp.app', 'config.json'], fallback: ['.config', 'xyz.chatboxapp.app', 'config.json'] },
};
const CHATBOX_INSTALL = {
  win32: { env: 'APPDATA', under: ['xyz.chatboxapp.app'], fallback: ['AppData', 'Roaming', 'xyz.chatboxapp.app'] },
  darwin: { under: ['Library', 'Application Support', 'xyz.chatboxapp.app'] },
  linux: { env: 'XDG_CONFIG_HOME', under: ['xyz.chatboxapp.app'], fallback: ['.config', 'xyz.chatboxapp.app'] },
};

// Ordered by how likely a user has it installed; `detect` is the directory whose presence means
// "this agent exists on this machine" (`.claude.json` also counts, it is the file itself).
export const KNOWN_MCP_TARGETS = Object.freeze([
  target('claude', 'Claude Code', ['.claude.json'], 'json', { detect: ['.claude'] }),
  target('claude-desktop', 'Claude Desktop', ['.config', 'Claude', 'claude_desktop_config.json'], 'json', {
    paths: CLAUDE_DESKTOP_USER,
    detect: [],
    pathsToDetect: CLAUDE_DESKTOP_INSTALL,
  }),
  target('codex', 'Codex CLI', ['.codex', 'config.toml'], 'toml', { detect: ['.codex'] }),
  target('cursor', 'Cursor', ['.cursor', 'mcp.json'], 'json', { detect: ['.cursor'] }),
  target('gemini', 'Gemini CLI', ['.gemini', 'settings.json'], 'json', { detect: ['.gemini'] }),
  target('antigravity', 'Antigravity', ['.gemini', 'antigravity', 'mcp_config.json'], 'json', { detect: [join('.gemini', 'antigravity')], defaultEnv: Object.freeze({ CODEMODE_MAX_OUTPUT_CHARS: '7500' }) }),
  // `antigravity-cli` / `agy` reads its MCP servers from `~/.gemini/config/mcp_config.json`, not
  // from the `~/.gemini/antigravity-cli/mcp_config.json` path the IDE-style layout suggests.
  target('antigravity-cli', 'Antigravity CLI', ['.gemini', 'config', 'mcp_config.json'], 'json', { detect: [join('.gemini', 'antigravity-cli'), join('.gemini', 'config')], defaultEnv: Object.freeze({ CODEMODE_MAX_OUTPUT_CHARS: '7500' }) }),
  target('pi', 'Pi', ['.pi', 'agent', 'mcp.json'], 'json', { detect: ['.pi'] }),
  // Gentle Shell keeps its own isolated home (`~/.gentle-shell/agent/`), so it does not read `~/.pi/agent/mcp.json`.
  target('gentle-shell', 'Gentle Shell', ['.gentle-shell', 'agent', 'mcp.json'], 'json', { detect: ['.gentle-shell'] }),
  // Command Code ships its own native codemode, so this target is opt-in only (`--agents commandcode`):
  // `optIn: true` keeps it out of auto-detection (`--setup` without `--agents`) even when `~/.commandcode/mcp.json` exists.
  target('commandcode', 'Command Code', ['.commandcode', 'mcp.json'], 'json', { detect: [], optIn: true }),
  // VS Code calls the server map `servers`, not `mcpServers`, and its profile file is
  // `{ servers, inputs, sandbox }` where every stdio entry carries `type: 'stdio'` (read from the file
  // VS Code writes on this machine). A workspace `.vscode/mcp.json` takes the same shape.
  // Upstream now calls this the deprecated Local harness's editor-managed format: the Copilot harness
  // does not read these files directly, it only forwards eligible definitions from them, and its
  // native destination is the `copilot` target below.
  target('vscode', 'VS Code', ['.config', 'Code', 'User', 'mcp.json'], 'json', {
    paths: VSCODE_USER,
    container: 'servers',
    entryType: 'stdio',
    detect: [],
    pathsToDetect: VSCODE_INSTALL,
  }),
  // Copilot's own destination, per VS Code's MCP configuration reference: `$COPILOT_HOME/mcp-config.json`
  // (`~/.copilot/mcp-config.json` when the variable is unset), with a top-level `mcpServers` object.
  // The page is explicit that new configurations belong here and not in `.vscode/mcp.json` or a profile
  // `mcp.json`: those hold the deprecated Local harness's editor-managed `servers` format, and
  // definitions are only forwarded from them when they are eligible. The GitHub Copilot CLI reads the
  // same file, so one entry serves both.
  //
  // The two upstream references disagree on the discriminator for a command server: VS Code's page
  // documents `type: 'stdio'`, and GitHub's Copilot CLI page documents `type: 'local'` in the same
  // file, which is also the value a live `~/.copilot/mcp-config.json` on this machine carries for its
  // other server. `local` is written, because the CLI documents it as part of the local-server shape
  // and it is the only form observed in a real file; both pages are cited in `docs/setup.md`.
  target('copilot', 'GitHub Copilot', ['.copilot', 'mcp-config.json'], 'json', {
    paths: COPILOT_USER,
    entryType: 'local',
    detect: ['.copilot'],
  }),
  // Windsurf became Devin Desktop, and the MCP config moved with it: Cascade opens the Cortex-managed
  // file in the Devin configuration directory (`~/.config/devin/mcp_config.json`, `%APPDATA%\devin\
  // mcp_config.json` on Windows), and `~/.codeium/windsurf/mcp_config.json` is only a discovery source
  // the editor feeds into VS Code. A machine that still has the old file keeps it: that is the file
  // its build reads, and moving it is the user's call. Deliberately no `type` field: like every other
  // `mcp_config.json`, the transport comes from `command`.
  target('windsurf', 'Windsurf (Devin Desktop)', ['.config', 'devin', 'mcp_config.json'], 'json', {
    paths: DEVIN_USER,
    altPaths: [['.codeium', 'windsurf', 'mcp_config.json']],
    detect: [join('.codeium', 'windsurf'), join('.config', 'devin'), join('AppData', 'Roaming', 'devin')],
  }),
  // Roo Code 3.54.0 (the last release; upstream announced the shutdown on 2026-05-15) keeps the
  // global server list in the extension's global storage, and a project `.roo/mcp.json` overrides it.
  // `alwaysAllow` is deliberately absent: auto-approving MCP tools is the user's decision, not ours.
  target('roo-code', 'Roo Code', ['.config', 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'settings', 'mcp_settings.json'], 'json', {
    paths: globalStorageLayout('rooveterinaryinc.roo-cline', 'settings', 'mcp_settings.json'),
    detect: [],
    detectExtension: { dir: ['.vscode', 'extensions'], prefix: 'rooveterinaryinc.roo-cline-' },
  }),
  // Cline 4.x moved its MCP settings out of the editor's global storage: since 4.0.0 the file lives in
  // the shared Cline data directory, which the VS Code extension, the CLI and the JetBrains plugin all
  // read. The old globalStorage copy is imported once and never read again, so writing it would be
  // writing where Cline no longer looks. `autoApprove` is left empty for the same reason Roo gets no
  // `alwaysAllow`.
  target('cline', 'Cline', ['.cline', 'data', 'settings', 'cline_mcp_settings.json'], 'json', {
    nest: 'transport',
    entryType: 'stdio',
    detect: ['.cline'],
    detectExtension: { dir: ['.vscode', 'extensions'], prefix: 'saoudrizwan.claude-dev-' },
  }),
  // Kilo Code 7.x moved its servers out of the extension store into one shared config file the CLI
  // and the extension both read (`~/.config/kilo/kilo.jsonc`, top-level `mcp` key). The file is
  // JSONC, so it is only rewritten when it is plain JSON: a comment would be lost otherwise.
  target('kilo-code', 'Kilo Code', ['.config', 'kilo', 'kilo.jsonc'], 'json', {
    container: 'mcp',
    argv: true,
    entryType: 'local',
    jsonc: true,
    altPaths: [['.config', 'kilo', 'kilo.json']],
    detect: [join('.config', 'kilo')],
    detectExtension: { dir: ['.vscode', 'extensions'], prefix: 'kilocode.kilo-code-' },
  }),
  // Zed calls its server map `context_servers`, not `mcpServers`, and each entry is a flat
  // `{command, args, env}` with no transport field: the nested `{source: "custom", command: {path,
  // args}}` form was replaced by the standard one in zed-industries/zed#33539.
  // Its settings file is JSONC and is the same file that holds every other Zed setting, so foreign
  // keys must survive byte for byte.
  target('zed', 'Zed', ['.config', 'zed', 'settings.json'], 'json', {
    paths: ZED_USER,
    container: 'context_servers',
    jsonc: true,
    detect: [],
    pathsToDetect: ZED_INSTALL,
  }),
  // Kiro (the AWS agentic IDE and its CLI) reads one user-level file on every platform,
  // `~/.kiro/settings/mcp.json`, and a project `.kiro/settings/mcp.json` overrides it. Entries live
  // under `mcpServers` as `{command, args, env}`; `type` and `disabled` are optional (Kiro's own file
  // carries both forms), so the entry stays minimal. `autoApprove` is never written: approving an MCP
  // tool automatically is the user's decision, not ours. A signed-in Kiro CLI 3.10.2 lists this file as
  // its `default` scope (`kiro-cli mcp list`); its `global` and `workspace` scopes are other stores, so
  // `mcp list global` says nothing about this file.
  target('kiro', 'Kiro', ['.kiro', 'settings', 'mcp.json'], 'json', { detect: ['.kiro'] }),
  // Jan reads one `mcp_config.json` inside its data folder: a top-level `mcpServers` object, and a flat
  // `{command, args, env?}` entry. Its loader branches on `type` only for `http`/`sse`, so a stdio server
  // carries no transport field, and `active: false` is what disables a server at boot — an entry without the
  // field runs, so nothing is written to enable it. `command` and `args` are separate and both required
  // (either one missing makes the entry unreadable). The file is parsed with `serde_json`, so it is plain
  // JSON: a created file is `{"mcpServers": {…}}` and nothing else, and an existing file keeps its
  // `mcpSettings` and every server it already had.
  target('jan', 'Jan', ['.local', 'share', 'Jan', 'data', 'mcp_config.json'], 'json', {
    paths: JAN_DATA,
    detect: [join('AppData', 'Roaming', 'Jan'), join('Library', 'Application Support', 'Jan'), join('.local', 'share', 'Jan')],
  }),
  // LM Studio documents one `mcp.json` at the root of its home directory, `~/.lmstudio/mcp.json` on macOS
  // and Linux and `%USERPROFILE%\.lmstudio\mcp.json` on Windows, with a top-level `mcpServers` object; the
  // vendor's own post says it "currently follows Cursor's `mcp.json` notation", which is a flat
  // `{command, args, env?}` with no transport field. The layout is the same on every platform because the
  // path is built from the user's home, not from an application-data directory. That home can be moved, and
  // a moved installation records where it went in `~/.lmstudio-home-pointer`, one line holding an absolute
  // path: on this machine it names `%USERPROFILE%\.cache\lm-studio`, and the `mcp.json` LM Studio reads is
  // there while `~/.lmstudio` does not exist at all. The pointer therefore decides the path when it
  // resolves, and the default directory is only the answer when it does not.
  target('lm-studio', 'LM Studio', ['.lmstudio', 'mcp.json'], 'json', {
    pointer: { file: ['.lmstudio-home-pointer'], under: ['mcp.json'] },
    // The pointer counts as a trace of its own: a moved installation that has never written `mcp.json` has
    // neither `~/.lmstudio` nor, on macOS and Linux, an application-data directory to notice it by.
    detect: ['.lmstudio', '.lmstudio-home-pointer', join('AppData', 'Roaming', 'LM Studio'), join('Library', 'Application Support', 'LM Studio'), join('.config', 'LM Studio')],
  }),
  // AnythingLLM Desktop reads `storage/plugins/anythingllm_mcp_servers.json` under its Electron
  // userData directory (`%APPDATA%\anythingllm-desktop`, `~/Library/Application Support/anythingllm-desktop`,
  // or `$XDG_CONFIG_HOME/anythingllm-desktop`). Plain JSON, top-level `mcpServers`, flat `{command, args, env?}`.
  target('anythingllm', 'AnythingLLM Desktop', ['.config', 'anythingllm-desktop', 'storage', 'plugins', 'anythingllm_mcp_servers.json'], 'json', {
    paths: ANYTHINGLLM_USER,
    detect: [],
    pathsToDetect: ANYTHINGLLM_INSTALL,
  }),
  // Chatbox (MCP since 1.14) keeps its servers in `settings.mcp.servers`, an ARRAY rather than a map, so it
  // is written by the dedicated array writer below; the entry carries an `id`, a `name`, an `enabled`
  // switch and a nested `transport`. See CHATBOX_USER for the storage details.
  target('chatbox', 'Chatbox', ['.config', 'xyz.chatboxapp.app', 'config.json'], 'json', {
    paths: CHATBOX_USER,
    arrayContainer: ['settings', 'mcp', 'servers'],
    detect: [],
    pathsToDetect: CHATBOX_INSTALL,
  }),
  // Cherry Studio stores its MCP servers in its own database rather than in a configuration file, so there
  // is nothing for `--setup` to write: the entry has to come in through the app's own import. Reported as
  // `unsupported` (never as a failure of the run), exactly like opencode's comment-carrying config.
  target('cherry-studio', 'Cherry Studio', ['.config', 'CherryStudio', 'Data', 'cherrystudio.sqlite'], 'json', {
    paths: CHERRY_STUDIO_DATA,
    unsupported: 'Cherry Studio keeps its MCP servers in its own database, not in a JSON file (v2.x: the mcp_server table of cherrystudio.sqlite; v1.x: its renderer store), so there is nothing to merge an entry into; add the server in Cherry Studio, or use its Import from JSON',
    detect: [join('AppData', 'Roaming', 'CherryStudio'), join('AppData', 'Roaming', 'CherryStudioDev'), join('Library', 'Application Support', 'CherryStudio'), join('.config', 'CherryStudio')],
  }),
  target('opencode', 'opencode', ['.config', 'opencode', 'opencode.jsonc'], 'jsonc', {
    detect: [join('.config', 'opencode')],
    unsupported: 'opencode.jsonc may contain comments, and rewriting it would drop them; add the entry by hand',
  }),
]);

const TARGET_BY_ID = new Map(KNOWN_MCP_TARGETS.map((t) => [t.id, t]));

export function buildServerEntry({ command = DEFAULT_COMMAND, args = DEFAULT_ARGS } = {}) {
  return { command, args: [...args] };
}

// The entry an agent actually accepts: identical everywhere except the transport field a few
// schemas carry. VS Code writes `type` in every stdio entry it creates and infers it from `command`
// when it is absent, so writing it explicitly costs nothing and matches what VS Code itself produces.
// Windsurf's shipped schema sets `additionalProperties: false`, so it must not gain one.
// Kilo (and the config dialect it inherited) takes one argv array instead of a command plus an
// argument list, and requires the transport to be named.
function entryFor(spec, { command = DEFAULT_COMMAND, args = DEFAULT_ARGS } = {}) {
  if (spec.argv) return { type: spec.entryType ?? 'local', command: [command, ...args] };
  const entry = buildServerEntry({ command, args });
  // Some clients moved to a wrapped entry — Cline 4.x reads `{transport: {type, command, args}}` and
  // its own migration rewrites entries into that shape — while still accepting the flat one.
  if (spec.nest) return { [spec.nest]: { type: spec.entryType ?? 'stdio', ...entry } };
  const out = spec.entryType ? { ...entry, type: spec.entryType } : entry;
  return spec.defaultEnv ? { ...out, env: { ...spec.defaultEnv } } : out;
}

// Both shapes name the same server, so neither is a conflict. Targets that carry `nest` are compared
// on the command and its arguments only, which is what every accepted shape has in common.
function comparableEntry(spec, value) {
  if (!isPlainObject(value)) return value;
  if (spec.nest) {
    const inner = isPlainObject(value.transport) ? value.transport : value;
    return { command: inner.command, args: inner.args };
  }
  if (!spec.defaultEnv) return value;
  // Entries written before the default env existed (or carrying exactly the default env) are the
  // same server: comparing the env too would report a false conflict on repeated --setup.
  const rest = { ...value };
  if (rest.env === undefined || sameJson(rest.env, spec.defaultEnv)) delete rest.env;
  return rest;
}

function sameEntry(spec, stored, expected) {
  return sameJson(comparableEntry(spec, stored), comparableEntry(spec, expected));
}

// Chatbox's server list is an array, not a map, so it has its own reader/writer. The path is fixed:
// `settings.mcp.servers`. `id` is the app's key and `enabled` is the user's on/off switch: neither says
// which server an entry names, so neither turns a correct entry into a conflict, and a server the user
// switched off stays off when the entry is refreshed.
const CHATBOX_MCP_PATH = Object.freeze(['settings', 'mcp', 'servers']);

function sameChatboxTransport(stored, command, args) {
  const transport = isPlainObject(stored) && isPlainObject(stored.transport) ? stored.transport : null;
  if (!transport || transport.type !== 'stdio' || !Array.isArray(transport.args)) return false;
  return sameJson(
    { command: transport.command, args: transport.args },
    { command, args: [...args] },
  );
}

function sameChatboxServer(stored, { name, command, args }) {
  return isPlainObject(stored) && stored.name === name && sameChatboxTransport(stored, command, args);
}

// Returns the array, says which part of the path is absent, or refuses a path that is not what it must be.
function readChatboxServers(root, keys = CHATBOX_MCP_PATH) {
  let node = root;
  for (let i = 0; i < keys.length; i++) {
    if (!Object.hasOwn(node, keys[i])) return { servers: [] };
    if (i === keys.length - 1) {
      if (!Array.isArray(node[keys[i]])) return { error: `${keys.join('.')} is not an array` };
      return { servers: node[keys[i]] };
    }
    if (!isPlainObject(node[keys[i]])) return { error: `${keys.slice(0, i + 1).join('.')} is not an object` };
    node = node[keys[i]];
  }
  return { servers: [] };
}

// Copies the document, creating only the containers the path needs and leaving every other key alone.
function withChatboxServers(root, servers, keys = CHATBOX_MCP_PATH) {
  const next = { ...root };
  let node = next;
  for (let i = 0; i < keys.length - 1; i++) {
    const child = isPlainObject(node[keys[i]]) ? { ...node[keys[i]] } : {};
    node[keys[i]] = child;
    node = child;
  }
  node[keys[keys.length - 1]] = servers;
  return next;
}

function containerOf(spec) {
  return spec.container ?? 'mcpServers';
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function readText(filePath) {
  try {
    return readFileSync(filePath, 'utf8');
  } catch (e) {
    if (e?.code === 'ENOENT') return null;
    throw e;
  }
}

function writeAtomic(filePath, text, mode) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.mcp-setup.tmp.${process.pid}.${randomBytes(8).toString('hex')}`);
  try {
    writeFileSync(tmpPath, text, { encoding: 'utf8', flag: 'wx', mode });
    renameSync(tmpPath, filePath);
  } catch (e) {
    try { unlinkSync(tmpPath); } catch {}
    throw e;
  }
}

function commit({ filePath, next, previous }) {
  let backup = null;
  let mode = 0o644;
  if (previous !== null) {
    mode = statSync(filePath).mode & 0o777;
    // A second-granular stamp collides when the same file is written twice in one second.
    backup = `${filePath}.bak-${stamp()}-${randomBytes(3).toString('hex')}`;
    copyFileSync(filePath, backup);
  }
  writeAtomic(filePath, next, mode);
  return backup;
}

function detectIndent(text) {
  const match = /^([\t ]+)"/m.exec(text);
  return match ? match[1] : '  ';
}

// Key order is not part of a JSON entry's meaning: `{command,args}` and `{args,command}` are the
// same server, and comparing their serialisation would report a false conflict.
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function sameJson(a, b) {
  return canonicalJson(a) === canonicalJson(b);
}

// The file names a bare command may have on Windows: the name as given (it may already carry
// `.exe` or `.cmd`) plus every PATHEXT extension. Never drop the as-given form.
export function commandCandidates(command, { platform = process.platform, pathext = process.env.PATHEXT } = {}) {
  if (platform !== 'win32') return [command];
  const exts = String(pathext ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean);
  const lower = String(command).toLowerCase();
  // A name that already carries a PATHEXT extension is used exactly as given.
  if (exts.some((ext) => lower.endsWith(ext.toLowerCase()))) return [command];
  return [command, ...exts.map((ext) => `${command}${ext}`)];
}

function isRegularFile(target) {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

// On POSIX a file on PATH that is not executable will fail the moment the host spawns it. The platform is a
// parameter because the check follows the platform being resolved, not the one running it: asking about a
// Windows path from POSIX must not require a POSIX execute bit.
function isRunnableFile(target, platform = process.platform) {
  if (!isRegularFile(target)) return false;
  if (platform === 'win32') return true;
  try {
    accessSync(target, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// An MCP entry that points at a missing binary is a lie, so --setup checks the command first.
// Absolute paths must exist and be files; bare names must resolve to a file on PATH (a directory
// with the same name is not a command).
export function commandResolves(command, env = process.env) {
  if (!command) return false;
  if (isAbsoluteCommand(command)) {
    return isRunnableFile(command);
  }
  return resolvedCommandPath(command, env) !== null;
}

function isAbsoluteCommand(command) {
  return command.includes('/') || command.includes('\\') || /^[A-Za-z]:/.test(command);
}

// The first file on PATH that the name resolves to, in the order the platform's own loader tries them, so
// `mcp-code-mode` answers with `.EXE` before `.CMD` exactly as Windows does. On Windows a name with no
// extension at all is resolved by appending one of `PATHEXT`, so a file that has none is not something the
// loader can run — npm installs one anyway, a POSIX shell script next to the `.cmd` — while a name the caller
// wrote with an extension of its own (`.ps1`, say) is taken as it is.
function resolvedCommandPath(command, env, platform = process.platform) {
  const pathVar = env.PATH ?? env.Path ?? '';
  // The separator belongs to the platform being resolved, not to the host running the check: a test that
  // asks about Windows from POSIX hands over a `;`-separated PATH.
  const separator = platform === 'win32' ? ';' : ':';
  for (const dir of String(pathVar).split(separator).filter(Boolean)) {
    for (const name of commandCandidates(command, { platform, pathext: env.PATHEXT })) {
      if (platform === 'win32' && !extname(name)) continue;
      const candidate = join(dir, name);
      try {
        if (isRunnableFile(candidate, platform)) return candidate;
      } catch {
        // An unreadable PATH entry is simply not a match.
      }
    }
  }
  return null;
}

// npm installs a bin on Windows as `<name>.cmd` (and a POSIX shell script with no extension), and neither is
// an executable image: a host that spawns the command without a shell cannot start it. Jan 0.8.8 answers
// `Failed to run command codemode: program not found` for exactly that entry, while the same server started
// from `node.exe` and the script path. Reported, never rewritten: which form an agent accepts is that
// agent's business, so the entry the user asked for is written as asked.
const SCRIPT_WRAPPERS = Object.freeze(['.cmd', '.bat', '.ps1']);

export function scriptWrapperCommand(command, env = process.env, { platform = process.platform } = {}) {
  if (!command || platform !== 'win32') return null;
  const resolved = isAbsoluteCommand(command) ? (isRunnableFile(command, platform) ? command : null) : resolvedCommandPath(command, env, platform);
  if (!resolved) return null;
  const lower = resolved.toLowerCase();
  const ext = SCRIPT_WRAPPERS.find((candidate) => lower.endsWith(candidate));
  return ext ? { path: resolved, ext } : null;
}

function wrapperWarning(command, wrapper) {
  return `${command} resolves to ${wrapper.path}, a batch or PowerShell wrapper rather than an executable image: an agent that spawns the command without a shell cannot start it (Jan 0.8.8 on Windows reports "program not found"). The entry is written as asked; where an agent needs it, re-run with --setup --direct-node (points command at node.exe with the absolute path to this package's script), or install an .exe shim.`;
}

function commandWarningFor(command, env = process.env) {
  const wrapper = scriptWrapperCommand(command, env);
  return wrapper ? wrapperWarning(command, wrapper) : null;
}

// The command an existing entry names, whatever shape that agent nests it in — Copilot and Cline keep it
// under `transport`, and Kilo Code states it as an argv array (`["mcp-code-mode", "--serve-mcp"]`) — so a
// warning describes the file `--doctor` is reading instead of the default command it was called with. A file
// that names none falls back to that default, which is what `--setup` would write.
function entryCommandOf(record, fallback) {
  const raw = record?.command ?? record?.transport?.command;
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value ? value : fallback;
}

// Codex's TOML may hold the command as a basic (double-quoted) string, where a backslash escapes the next
// character — a Windows path is written `"C:\\tools\\node.exe"` — or as a literal (single-quoted) one, where
// it does not. Reading it back exactly as TOML does keeps the reported path the path the app would run.
const TOML_COMMAND_LINE = /^\s*command\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/m;

function tomlEntryCommand(text, fallback) {
  const match = TOML_COMMAND_LINE.exec(text);
  if (!match) return fallback;
  const value = match[1] === undefined ? match[2] : match[1].replace(/\\(["\\])/g, '$1');
  return value ? value : fallback;
}

function setupJsonTarget({ spec, filePath, text, entry, serverName, force, dryRun, directNode = false, serverArgs = DEFAULT_ARGS, container = 'mcpServers' }) {
  let root;
  if (text === null) {
    root = {};
  } else {
    try {
      root = JSON.parse(text);
    } catch (e) {
      if (spec.jsonc) {
        return {
          ok: false,
          status: 'unsupported',
          written: false,
          target: spec.id,
          label: spec.label,
          path: filePath,
          message: `refusing to modify ${filePath}: it is not plain JSON (it may hold comments), and rewriting it would drop them; add the entry by hand`,
        };
      }
      return {
        ok: false,
        status: 'unparseable',
        target: spec.id,
        label: spec.label,
        path: filePath,
        message: `refusing to modify ${filePath}: not valid JSON (${e instanceof Error ? e.message : String(e)})`,
      };
    }
    if (!isPlainObject(root)) {
      return {
        ok: false,
        status: 'unparseable',
        target: spec.id,
        label: spec.label,
        path: filePath,
        message: `refusing to modify ${filePath}: the document root is not a JSON object`,
      };
    }
    if (root[container] !== undefined && !isPlainObject(root[container])) {
      return {
        ok: false,
        status: 'unparseable',
        target: spec.id,
        label: spec.label,
        path: filePath,
        message: `refusing to modify ${filePath}: ${container} is not an object`,
      };
    }
  }

  const servers = isPlainObject(root[container]) ? root[container] : {};
  const before = Object.hasOwn(servers, serverName) ? servers[serverName] : undefined;
  const duplicateKeys = findDuplicateJsonEntries(spec, servers, serverName).map((d) => d.key);
  const duplicateSet = new Set(duplicateKeys);
  const base = { target: spec.id, label: spec.label, path: filePath, serverName, entry };

  if (before !== undefined && sameEntry(spec, before, entry) && duplicateKeys.length === 0) {
    return { ok: true, status: 'up-to-date', written: false, ...base };
  }

  if ((before !== undefined || duplicateKeys.length > 0) && !force) {
    const dupMessage = duplicateKeys.length > 0
      ? `found duplicate mcp-code-mode entry under key(s) ${duplicateKeys.map((k) => `"${k}"`).join(', ')} in ${filePath}; re-run with --force to replace and deduplicate into "${serverName}"`
      : `an existing "${serverName}" entry in ${filePath} differs from the packaged one; re-run with --force to replace it`;
    return {
      ok: false,
      status: 'conflict',
      written: false,
      ...base,
      ...(duplicateKeys.length > 0 ? { duplicateEntries: duplicateKeys } : {}),
      message: dupMessage,
      fix: formatSetupFixCommand(spec.id, { directNode, serverArgs, force: true }),
    };
  }

  // Object.fromEntries defines own properties: plain assignment would route an own `__proto__`
  // server key through the prototype setter and silently drop it from the file.
  const nextServers = Object.fromEntries([
    ...Object.entries(servers).filter(([key]) => !duplicateSet.has(key)),
    [serverName, entry],
  ]);
  const nextRoot = { ...root, [container]: nextServers };
  const eol = text !== null && text.includes('\r\n') ? '\r\n' : '\n';
  let serialized = JSON.stringify(nextRoot, null, text === null ? '  ' : detectIndent(text));
  if (eol === '\r\n') serialized = serialized.replace(/\n/g, '\r\n');
  serialized += eol;

  // Verify before writing: the output parses back to exactly the intended object, and every
  // foreign key and foreign server still holds the value it had.
  const verifyFailed = (why) => ({
    ok: false,
    status: 'verify-failed',
    ...base,
    message: `refusing to write ${filePath}: ${why}`,
  });
  let verify;
  try {
    verify = JSON.parse(serialized);
  } catch {
    return verifyFailed('the serialized config does not parse back as JSON');
  }
  if (!sameJson(verify, nextRoot)) return verifyFailed('the serialized config is not the object it should be');
  for (const key of Object.keys(root)) {
    if (key === container) continue;
    if (!sameJson(verify[key], root[key])) return verifyFailed(`top-level key "${key}" would change`);
  }
  for (const key of Object.keys(servers)) {
    if (key === serverName || duplicateSet.has(key)) continue;
    if (!sameJson(verify[container][key], servers[key])) return verifyFailed(`server "${key}" would change`);
  }
  for (const dupKey of duplicateKeys) {
    if (Object.hasOwn(verify[container], dupKey)) return verifyFailed(`duplicate server "${dupKey}" was not removed`);
  }

  const status = (before !== undefined || duplicateKeys.length > 0) ? 'updated' : (text === null ? 'created' : 'added');
  const preview = {
    bytesBefore: text === null ? 0 : Buffer.byteLength(text, 'utf8'),
    bytesAfter: Buffer.byteLength(serialized, 'utf8'),
  };
  const removedMeta = duplicateKeys.length > 0 ? { removedDuplicates: duplicateKeys } : {};
  if (dryRun) {
    return { ok: true, status, written: false, dryRun: true, preview, ...removedMeta, ...base };
  }
  let backup;
  try {
    backup = commit({ filePath, next: serialized, previous: text });
  } catch (e) {
    return {
      ok: false,
      status: 'error',
      written: false,
      ...base,
      message: `could not write ${filePath}: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  return { ok: true, status, written: true, preview, ...(backup ? { backup } : {}), ...removedMeta, ...base };
}

// Chatbox's writer: same guarantees as the map targets (atomic write, backup, idempotent, --force for a
// different entry, verification before writing), but over an array element at `settings.mcp.servers`.
function setupChatboxTarget({ spec, filePath, text, serverName, command, args, force, dryRun, directNode = false, serverArgs = DEFAULT_ARGS }) {
  const refuse = (status, message) => ({ ok: false, status, written: false, target: spec.id, label: spec.label, path: filePath, message });
  let root;
  if (text === null) {
    root = {};
  } else {
    try {
      root = JSON.parse(text);
    } catch (e) {
      return refuse('unparseable', `refusing to modify ${filePath}: not valid JSON (${e instanceof Error ? e.message : String(e)})`);
    }
    if (!isPlainObject(root)) return refuse('unparseable', `refusing to modify ${filePath}: the document root is not a JSON object`);
  }
  const arrayPath = spec.arrayContainer ?? CHATBOX_MCP_PATH;
  const read = readChatboxServers(root, arrayPath);
  if (read.error) return refuse('unparseable', `refusing to modify ${filePath}: ${read.error}`);

  const servers = read.servers;
  const index = servers.findIndex((s) => isPlainObject(s) && s.name === serverName);
  const existing = index === -1 ? undefined : servers[index];
  const duplicates = findDuplicateChatboxEntries(spec, servers, serverName);
  const duplicateKeys = duplicates.map((d) => d.key);
  const duplicateIndices = new Set(duplicates.map((d) => d.index));
  const id = typeof existing?.id === 'string' && existing.id ? existing.id : randomUUID();
  const enabled = typeof existing?.enabled === 'boolean' ? existing.enabled : true;
  const entry = { id, name: serverName, enabled, transport: { type: 'stdio', command, args: [...args] } };
  const base = { target: spec.id, label: spec.label, path: filePath, serverName, entry };

  if (existing !== undefined && sameChatboxServer(existing, { name: serverName, command, args }) && duplicateKeys.length === 0) {
    return { ok: true, status: 'up-to-date', written: false, ...base, entry: existing };
  }
  if ((existing !== undefined || duplicateKeys.length > 0) && !force) {
    const dupMessage = duplicateKeys.length > 0
      ? `found duplicate mcp-code-mode entry under key(s) ${duplicateKeys.map((k) => `"${k}"`).join(', ')} in ${filePath}; re-run with --force to replace and deduplicate into "${serverName}"`
      : `an existing "${serverName}" entry in ${filePath} differs from the packaged one; re-run with --force to replace it`;
    return {
      ok: false,
      status: 'conflict',
      written: false,
      ...base,
      ...(duplicateKeys.length > 0 ? { duplicateEntries: duplicateKeys } : {}),
      message: dupMessage,
      fix: formatSetupFixCommand(spec.id, { directNode, serverArgs, force: true }),
    };
  }

  const filtered = servers.filter((_, i) => !duplicateIndices.has(i));
  const filteredIndex = filtered.findIndex((s) => isPlainObject(s) && s.name === serverName);
  const nextServers = filteredIndex === -1 ? [...filtered, entry] : filtered.map((s, i) => (i === filteredIndex ? entry : s));
  const nextRoot = withChatboxServers(root, nextServers, arrayPath);
  const eol = text !== null && text.includes('\r\n') ? '\r\n' : '\n';
  let serialized = JSON.stringify(nextRoot, null, text === null ? '  ' : detectIndent(text));
  if (eol === '\r\n') serialized = serialized.replace(/\n/g, '\r\n');
  serialized += eol;

  // Verify before writing: the output parses back to the intended object, and removing our own element
  // (and any deduplicated entries) from both sides leaves two identical documents.
  const verifyFailed = (why) => ({ ok: false, status: 'verify-failed', written: false, ...base, message: `refusing to write ${filePath}: ${why}` });
  let verify;
  try {
    verify = JSON.parse(serialized);
  } catch {
    return verifyFailed('the serialized config does not parse back as JSON');
  }
  if (!sameJson(verify, nextRoot)) return verifyFailed('the serialized config is not the object it should be');
  const newIndex = filteredIndex === -1 ? filtered.length : filteredIndex;
  const beforeDoc = withChatboxServers(root, servers.filter((_, i) => i !== index && !duplicateIndices.has(i)), arrayPath);
  const verified = readChatboxServers(verify, arrayPath);
  if (verified.error) return verifyFailed('the serialized config lost its server array');
  const afterDoc = withChatboxServers(verify, verified.servers.filter((_, i) => i !== newIndex), arrayPath);
  if (!sameJson(beforeDoc, afterDoc)) return verifyFailed('the edit would change another part of the configuration');
  if (duplicateKeys.length > 0 && findDuplicateChatboxEntries(spec, verified.servers, serverName).length > 0) {
    return verifyFailed('duplicate server entry was not removed');
  }

  const status = (index !== -1 || duplicateKeys.length > 0) ? 'updated' : (text === null ? 'created' : 'added');
  const preview = {
    bytesBefore: text === null ? 0 : Buffer.byteLength(text, 'utf8'),
    bytesAfter: Buffer.byteLength(serialized, 'utf8'),
  };
  const removedMeta = duplicateKeys.length > 0 ? { removedDuplicates: duplicateKeys } : {};
  if (dryRun) return { ok: true, status, written: false, dryRun: true, preview, ...removedMeta, ...base };
  let backup;
  try {
    backup = commit({ filePath, next: serialized, previous: text });
  } catch (e) {
    return { ok: false, status: 'error', written: false, ...base, message: `could not write ${filePath}: ${e instanceof Error ? e.message : String(e)}` };
  }
  return { ok: true, status, written: true, preview, ...(backup ? { backup } : {}), ...removedMeta, ...base };
}

function tomlString(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

// The same table written with CRLF and read back with LF is the same table.
function normalizeEol(text) {
  return String(text).replace(/\r\n/g, '\n');
}

// A comment on the header line belongs to the user: it is ignored when comparing, so a table is
// never rewritten (and the comment never lost) because of something that does not change the TOML.
function withoutHeaderComment(table) {
  return normalizeEol(table).replace(/^(\s*\[mcp_servers\.[^\]]+\])[ \t]*#.*$/m, '$1');
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Removes our own `[mcp_servers.<name>]` table, so the rest of a file can be compared before and
// after an edit: if anything else moved, the write is refused.
function removeOwnTable(text, serverName) {
  const table = findTomlTable(text, serverName);
  if (!table) return text;
  return text.slice(0, table.start) + text.slice(table.end);
}

function setupTomlTarget({ spec, filePath, text, entry, serverName, force, dryRun, directNode = false, serverArgs = DEFAULT_ARGS }) {
  const base = { target: spec.id, label: spec.label, path: filePath, serverName, entry };
  const src = text ?? '';
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const block = [
    `[mcp_servers.${serverName}]`,
    `command = ${tomlString(entry.command)}`,
    `args = [${entry.args.map(tomlString).join(', ')}]`,
  ].join(eol) + eol;

  const dotted = new RegExp(`^\\s*mcp_servers\\.${escapeRegExp(serverName)}\\.`, 'm');
  if (dotted.test(src)) {
    return {
      ok: false,
      status: 'conflict',
      written: false,
      ...base,
      message: `"${serverName}" is defined with dotted keys in ${filePath}; --setup does not rewrite that form, edit it by hand`,
    };
  }

  const duplicateTables = findDuplicateTomlEntries(src, serverName);
  const duplicateKeys = [...new Set(duplicateTables.map((d) => d.key))];
  const ownTable = findTomlTable(src, serverName);
  let next;
  let status;
  let ownSpan = null;
  if (!ownTable) {
    if (duplicateKeys.length > 0 && !force) {
      return {
        ok: false,
        status: 'conflict',
        written: false,
        ...base,
        duplicateEntries: duplicateKeys,
        message: `found duplicate mcp-code-mode table(s) ${duplicateKeys.map((k) => `[mcp_servers.${k}]`).join(', ')} in ${filePath}; re-run with --force to replace and deduplicate into [mcp_servers.${serverName}]`,
        fix: formatSetupFixCommand(spec.id, { directNode, serverArgs, force: true }),
      };
    }
    const cleaned = removeExactSpans(src, duplicateTables);
    // Keep a blank line between the previous table and ours: TOML does not need it, readers do.
    const lead = cleaned === '' ? '' : (cleaned.endsWith('\n') ? eol : eol + eol);
    next = cleaned + lead + block;
    status = duplicateKeys.length > 0 ? 'updated' : (text === null ? 'created' : 'added');
  } else {
    ownSpan = { start: ownTable.start, end: ownTable.end };
    const current = src.slice(ownTable.start, ownTable.end);
    if (withoutHeaderComment(current).trim() === withoutHeaderComment(block).trim() && duplicateKeys.length === 0) {
      return { ok: true, status: 'up-to-date', written: false, ...base };
    }
    if (!force) {
      const dupMessage = duplicateKeys.length > 0
        ? `found duplicate mcp-code-mode table(s) ${duplicateKeys.map((k) => `[mcp_servers.${k}]`).join(', ')} in ${filePath}; re-run with --force to replace and deduplicate into [mcp_servers.${serverName}]`
        : `an existing [mcp_servers.${serverName}] table in ${filePath} differs from the packaged one; re-run with --force to replace it`;
      return {
        ok: false,
        status: 'conflict',
        written: false,
        ...base,
        ...(duplicateKeys.length > 0 ? { duplicateEntries: duplicateKeys } : {}),
        message: dupMessage,
        fix: formatSetupFixCommand(spec.id, { directNode, serverArgs, force: true }),
      };
    }
    // Apply exact span edits in reverse offset order so offsets never shift across tables.
    const editsAsc = [
      { start: ownTable.start, end: ownTable.end, replacement: block },
      ...duplicateTables.map((d) => ({ start: d.start, end: d.end, replacement: '' })),
    ].sort((a, b) => a.start - b.start);
    for (let i = 1; i < editsAsc.length; i++) {
      if (editsAsc[i].start < editsAsc[i - 1].end) {
        return {
          ok: false,
          status: 'verify-failed',
          ...base,
          message: `refusing to write ${filePath}: overlapping TOML table spans detected`,
        };
      }
    }
    next = src;
    for (let i = editsAsc.length - 1; i >= 0; i--) {
      const edit = editsAsc[i];
      next = next.slice(0, edit.start) + edit.replacement + next.slice(edit.end);
    }
    status = 'updated';
  }

  // Verify: outside our table (and the exact deduplicated spans in src), the file must be
  // byte-identical, and no duplicate mcp-code-mode tables may remain in `next`.
  const expectedOutside = removeExactSpans(src, ownSpan ? [ownSpan, ...duplicateTables] : duplicateTables);
  const squashEnd = (value) => value.replace(/(\r?\n[ \t]*)+$/, '');
  if (squashEnd(removeOwnTable(next, serverName)) !== squashEnd(expectedOutside)) {
    return {
      ok: false,
      status: 'verify-failed',
      ...base,
      message: `refusing to write ${filePath}: the edit would change lines outside the [mcp_servers.${serverName}] table`,
    };
  }
  if (duplicateTables.length > 0 && findDuplicateTomlEntries(next, serverName).length > 0) {
    return {
      ok: false,
      status: 'verify-failed',
      ...base,
      message: `refusing to write ${filePath}: duplicate mcp-code-mode table(s) were not removed`,
    };
  }

  const preview = {
    bytesBefore: text === null ? 0 : Buffer.byteLength(text, 'utf8'),
    bytesAfter: Buffer.byteLength(next, 'utf8'),
  };
  const removedMeta = duplicateKeys.length > 0 ? { removedDuplicates: duplicateKeys } : {};
  if (dryRun) {
    return { ok: true, status, written: false, dryRun: true, preview, ...removedMeta, ...base };
  }
  let backup;
  try {
    backup = commit({ filePath, next, previous: text });
  } catch (e) {
    return {
      ok: false,
      status: 'error',
      written: false,
      ...base,
      message: `could not write ${filePath}: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  return { ok: true, status, written: true, preview, ...(backup ? { backup } : {}), ...removedMeta, ...base };
}

// The folder a program recorded in a settings file of its own, rather than in an environment variable: a
// `record` base names the layout of that file and the field holding the folder. Only an absolute path is
// followed — a relative one would resolve against the working directory — and a missing, unreadable or
// unparsable file, or a field that is empty or not a string, records nothing.
function recordedFolder(record, homeDir) {
  let text;
  try {
    text = readText(resolveLayout(record.layout, homeDir));
  } catch {
    return null;
  }
  if (text === null) return null;
  let parsed;
  try {
    // A byte-order mark is not part of the JSON and would hide the whole file from JSON.parse.
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  const dir = typeof parsed?.[record.key] === 'string' ? parsed[record.key].trim() : '';
  return dir && isAbsolute(dir) ? dir : null;
}

// A layout is either a plain segment list or `{ env, under, fallback }`: `env` names the variable that
// holds the real base (Windows APPDATA), `fallback` is the path used when it is unset or when the caller
// injected its own home directory.
// Some targets need more than one variable, each with its own tail: Jan's data folder is the value of
// `$JAN_DATA_FOLDER` as given, while `$XDG_DATA_HOME` gets `Jan/data` appended, so a single `under` shared
// by both would be wrong for one of them. Those targets list the candidates in `bases`, in the order the
// program itself resolves them; every other target keeps the single `{ env, under }` shape.
// A base may also be a `record` (see `recordedFolder`), which reads the folder from the program's own
// settings file. Environment variables are only consulted for the real home directory, so an injected home
// can never escape itself, but a recorded folder is read from inside that home and stays testable.
function resolveLayout(layout, homeDir) {
  const under = layout.under ?? layout;
  const bases = layout.bases ?? (layout.env ? [{ env: layout.env, under }] : []);
  for (const base of bases) {
    if (base.record) {
      const dir = recordedFolder(base.record, homeDir);
      if (dir) return join(dir, ...base.under);
      continue;
    }
    if (homeDir !== homedir()) continue;
    const value = process.env[base.env];
    if (value) return join(value, ...base.under);
  }
  return join(homeDir, ...(layout.fallback ?? under));
}

// A target that can sit inside a moved home directory names the file that records where it went.
// Nothing else is guessed from it: an empty or unreadable pointer leaves the default path in charge, and
// so does anything that is not an absolute path — `join('relative/dir', 'mcp.json')` is still relative, so
// following it would write wherever the command happened to be run from instead of into the app's home.
function pointerPath(target, homeDir) {
  const pointer = target.pointer;
  if (!pointer) return null;
  let text;
  try {
    text = readText(join(homeDir, ...pointer.file));
  } catch {
    return null;
  }
  const dir = text === null ? '' : text.trim().split(/\r?\n/)[0].trim();
  return dir && isAbsolute(dir) ? join(dir, ...pointer.under) : null;
}

// `platform` is injectable so the layout of every OS is testable from any OS.
// Kilo documents two global filenames (`kilo.json` is the one its CLI recommends, `kilo.jsonc` is
// what an existing install may already have). The file the user already has wins over the default.
export function targetPath(target, homeDir = homedir(), platform = process.platform) {
  if (target.explicitPath) return target.explicitPath;
  const aimed = pointerPath(target, homeDir);
  if (aimed) return aimed;
  const layout = target.paths?.[platform];
  const primary = layout ? resolveLayout(layout, homeDir) : join(homeDir, target.relPath);
  for (const alt of target.altPaths ?? []) {
    const altPath = join(homeDir, ...alt);
    if (existsSync(altPath) && !existsSync(primary)) return altPath;
  }
  return primary;
}

// An extension is installed but may never have written its settings directory, so the install
// directory (`.vscode/extensions/<id>-<version>`) is the thing that says "this agent is here".
function extensionInstalled({ dir, prefix }, homeDir) {
  try {
    return readdirSync(join(homeDir, ...dir)).some((name) => name.startsWith(prefix));
  } catch {
    return false;
  }
}

export function detectedTargets(homeDir = homedir(), platform = process.platform) {
  return KNOWN_MCP_TARGETS.filter((t) => {
    if (t.optIn) return false;
    if (existsSync(targetPath(t, homeDir, platform))) return true;
    const byPlatform = t.pathsToDetect?.[platform];
    if (byPlatform) return existsSync(resolveLayout(byPlatform, homeDir));
    if (t.detectExtension && extensionInstalled(t.detectExtension, homeDir)) return true;
    return (t.detect ?? []).some((rel) => existsSync(join(homeDir, rel)));
  });
}

export function resolveSetupTargets({ agents = null, dir = null, homeDir = homedir() } = {}) {
  if (agents === null || agents === undefined || agents.length === 0) {
    if (dir) {
      throw new SetupUsageError('--dir is only supported with --setup --target generic (or --agents generic)');
    }
    return { targets: detectedTargets(homeDir), detected: true };
  }
  const list = Array.isArray(agents) ? agents : String(agents).split(',');
  const ids = list.map((a) => String(a).trim()).filter(Boolean);
  if (ids.includes('generic')) {
    if (ids.length > 1) {
      throw new SetupUsageError('generic target cannot be combined with other --agents');
    }
    if (!dir || String(dir).trim() === '') {
      throw new SetupUsageError('--setup --target generic requires --dir <dir>');
    }
    const genericSpec = Object.freeze({
      id: 'generic',
      label: 'Generic MCP Host',
      form: 'json',
      container: 'mcpServers',
      explicitPath: join(resolve(String(dir)), 'mcp.json'),
    });
    return { targets: [genericSpec], detected: false };
  }
  if (dir) {
    throw new SetupUsageError('--dir is only supported with --setup --target generic (or --agents generic)');
  }
  if (ids.length === 1 && ids[0] === 'all') {
    return { targets: [...KNOWN_MCP_TARGETS], detected: false };
  }
  const unknown = ids.filter((id) => !TARGET_BY_ID.has(id));
  if (unknown.length > 0) {
    throw new SetupUsageError(`unknown --agents value: ${unknown.join(', ')} (supported: all, generic, ${KNOWN_MCP_TARGETS.map((t) => t.id).join(', ')})`);
  }
  return { targets: ids.map((id) => TARGET_BY_ID.get(id)), detected: false };
}

export function setupMcpEntries({
  agents = null,
  dir = null,
  homeDir = homedir(),
  serverName = SERVER_NAME,
  command = DEFAULT_COMMAND,
  args = DEFAULT_ARGS,
  sandbox = 'none',
  mcpConfig = null,
  catalogLimit = null,
  policy = 'default',
  plugins = null,
  allowTools = null,
  denyTools = null,
  readOnlyTools = null,
  allowExec = null,
  denyExec = null,
  callTraceLimit = null,
  directNode = undefined,
  force = false,
  dryRun = false,
  guardsOnly = false,
  guardTargets = null,
  guardEnforce = true,
  guardEnforceMode = 'rewrite',
} = {}) {
  const { targets, detected } = resolveSetupTargets({ agents, dir, homeDir });
  if (guardsOnly) {
    if (dir) {
      throw new SetupUsageError('--dir cannot be combined with --guards-only');
    }
    const targetIds = Array.isArray(guardTargets)
      ? guardTargets.filter((id) => Object.hasOwn(PI_EXTENSION_TARGETS, id))
      : targets.map((t) => t.id).filter((id) => Object.hasOwn(PI_EXTENSION_TARGETS, id));
    const guard = targetIds.length > 0
      ? setupGuardExtensions({
          targets: targetIds,
          homeDir,
          force,
          dryRun,
          enforce: guardEnforce,
          enforceMode: guardEnforceMode,
        })
      : null;
    const guardResults = guard ? guard.results : [];
    return {
      ok: guardResults.every((g) => g.ok),
      guardsOnly: true,
      dryRun,
      detected,
      ...(guard ? { guard: { enforce: guard.enforce, enforceMode: guard.enforceMode, results: guardResults } } : {}),
      ...(guardResults.length === 0
        ? { message: 'no Pi-style guard target was detected or requested (supported: pi, gentle-shell)' }
        : {}),
      results: guardResults,
    };
  }
  const hasPassthrough = mcpConfig !== null
    || catalogLimit !== null
    || (policy !== null && policy !== undefined && policy !== 'default')
    || (Array.isArray(plugins) ? plugins.length > 0 : Boolean(plugins))
    || (Array.isArray(allowTools) ? allowTools.length > 0 : Boolean(allowTools))
    || (Array.isArray(denyTools) ? denyTools.length > 0 : Boolean(denyTools))
    || (Array.isArray(readOnlyTools) ? readOnlyTools.length > 0 : Boolean(readOnlyTools))
    || (Array.isArray(allowExec) ? allowExec.length > 0 : Boolean(allowExec))
    || (Array.isArray(denyExec) ? denyExec.length > 0 : Boolean(denyExec))
    || callTraceLimit !== null;
  const sandboxApplied = sandbox === 'quickjs' && args === DEFAULT_ARGS;
  const baseArgs = args === DEFAULT_ARGS
    ? (sandboxApplied || hasPassthrough
      ? buildServerArgs({ sandbox, mcpConfig, catalogLimit, policy, plugins, allowTools, denyTools, readOnlyTools, allowExec, denyExec, callTraceLimit })
      : args)
    : args;
  const effectiveDirectNode = directNode === undefined
    ? (process.platform === 'win32' && command === DEFAULT_COMMAND && existsSync(DEFAULT_RUN_SCRIPT))
    : Boolean(directNode);
  const resolved = effectiveDirectNode ? resolveDirectNodeEntry({ args: baseArgs }) : { command, args: baseArgs };
  const effectiveCommand = resolved.command;
  const effectiveArgs = resolved.args;
  const entry = buildServerEntry({ command: effectiveCommand, args: effectiveArgs });
  const commandResolved = commandResolves(effectiveCommand);
  const commandWarning = commandWarningFor(effectiveCommand);
  const header = {
    serverName,
    entry,
    dryRun,
    detected,
    ...(sandboxApplied ? { sandbox: 'quickjs' } : {}),
    ...(effectiveDirectNode ? { directNode: true } : {}),
    commandResolved,
    ...(commandWarning ? { commandWarning } : {}),
  };
  if (!commandResolved && !force) {
    const message = `command "${effectiveCommand}" does not resolve on PATH; nothing was written. Install it (npm i -g @sontoriyama/mcp-code-mode) or pass an absolute path, and use --force to write the entry anyway.`;
    return {
      ok: false,
      ...header,
      message,
      results: targets.map((spec) => ({
        ok: false,
        status: spec.unsupported ? 'unsupported' : 'command-not-found',
        written: false,
        target: spec.id,
        label: spec.label,
        path: targetPath(spec, homeDir),
        ...(spec.unsupported ? { message: spec.unsupported } : {}),
      })),
    };
  }
  const results = targets.map((spec) => {
    const filePath = targetPath(spec, homeDir);
    if (spec.unsupported) {
      return {
        ok: false,
        status: 'unsupported',
        written: false,
        target: spec.id,
        label: spec.label,
        path: filePath,
        message: spec.unsupported,
      };
    }
    try {
      if (lstatSync(filePath).isSymbolicLink()) {
        return {
          ok: false,
          status: 'symlink',
          written: false,
          target: spec.id,
          label: spec.label,
          path: filePath,
          message: `refusing to write ${filePath}: it is a symbolic link (dotfile managers such as stow or chezmoi own the real file)`,
        };
      }
    } catch (e) {
      if (e?.code !== 'ENOENT') {
        return {
          ok: false,
          status: 'unreadable',
          written: false,
          target: spec.id,
          label: spec.label,
          path: filePath,
          message: `could not inspect ${filePath}: ${e instanceof Error ? e.message : String(e)}`,
        };
      }
    }
    let text;
    try {
      text = readText(filePath);
    } catch (e) {
      return {
        ok: false,
        status: 'unreadable',
        written: false,
        target: spec.id,
        label: spec.label,
        path: filePath,
        message: `could not read ${filePath}: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
    if (spec.arrayContainer) {
      return setupChatboxTarget({ spec, filePath, text, serverName, command: effectiveCommand, args: effectiveArgs, force, dryRun, directNode: effectiveDirectNode, serverArgs: baseArgs });
    }
    const common = {
      spec,
      filePath,
      text,
      entry: entryFor(spec, { command: effectiveCommand, args: effectiveArgs }),
      serverName,
      force,
      dryRun,
      directNode: effectiveDirectNode,
      serverArgs: baseArgs,
      container: containerOf(spec),
    };
    return spec.form === 'toml' ? setupTomlTarget(common) : setupJsonTarget(common);
  });
  // Pi and Gentle Shell read Pi-style extensions: install the recipe guard alongside the MCP entry.
  const resolvedGuardTargets = Array.isArray(guardTargets)
    ? guardTargets.filter((id) => Object.hasOwn(PI_EXTENSION_TARGETS, id))
    : targets.map((t) => t.id).filter((id) => Object.hasOwn(PI_EXTENSION_TARGETS, id));
  const guard = resolvedGuardTargets.length > 0
    ? setupGuardExtensions({
        targets: resolvedGuardTargets,
        homeDir,
        force,
        dryRun,
        enforce: guardEnforce,
        enforceMode: guardEnforceMode,
      })
    : null;
  const resultsWithGuard = guard
    ? results.map((r) => {
        const g = guard.results.find((x) => x.target === r.target);
        return g ? { ...r, guard: g } : r;
      })
    : results;
  // Un agente no soportado se informa, pero no convierte en fallo una corrida correcta.
  return {
    ok: resultsWithGuard.every((r) => r.ok || r.status === 'unsupported')
      && (guard === null || guard.results.every((g) => g.ok)),
    ...header,
    ...(guard ? { guard: { enforce: guard.enforce, enforceMode: guard.enforceMode, results: guard.results } } : {}),
    ...(resultsWithGuard.length === 0 ? { message: 'no known agent configuration was detected; pass --agents <csv> or --agents all' } : {}),
    results: resultsWithGuard,
  };
}

// Read-only probe for Chatbox: finds our element in `settings.mcp.servers` by name and says whether its
// transport matches, without writing anything.
function describeChatboxEntry({ spec, filePath, text, serverName, command, args, directResolved, directSandboxResolved }) {
  const base = { id: spec.id, label: spec.label, path: filePath };
  const warn = (cmd) => {
    const warning = commandWarningFor(cmd);
    return warning ? { commandWarning: warning } : {};
  };
  if (text === null) return { ...base, status: 'missing-file', fix: `mcp-code-mode --setup --agents ${spec.id}` };
  let root;
  try {
    root = JSON.parse(text);
  } catch {
    return { ...base, status: 'unparseable' };
  }
  if (!isPlainObject(root)) return { ...base, status: 'unparseable' };
  const read = readChatboxServers(root, spec.arrayContainer ?? CHATBOX_MCP_PATH);
  if (read.error) return { ...base, status: 'unparseable' };
  const existing = read.servers.find((s) => isPlainObject(s) && s.name === serverName);
  const duplicates = findDuplicateChatboxEntries(spec, read.servers, serverName);
  const dupMeta = duplicates.length > 0 ? { duplicateEntries: duplicates.map((d) => d.key) } : {};
  if (existing === undefined) {
    return {
      ...base,
      ...dupMeta,
      ...duplicateUpstreamGap(duplicates),
      status: 'missing',
      commandResolved: commandResolves(command),
      fix: duplicates.length > 0 ? `mcp-code-mode --setup --agents ${spec.id} --force` : `mcp-code-mode --setup --agents ${spec.id}`,
    };
  }
  const present = { ...warn(entryCommandOf(existing, command)), ...dupMeta, ...upstreamGap(entryCommandOf(existing, command), storedArgsOf(spec, existing)), ...duplicateUpstreamGap(duplicates) };
  if (sameChatboxServer(existing, { name: serverName, command, args })) {
    return { ...base, ...present, status: 'ok', entry: existing, commandResolved: commandResolves(command) };
  }
  if (args === DEFAULT_ARGS && sameChatboxServer(existing, { name: serverName, command, args: SANDBOX_QUICKJS_ARGS })) {
    return { ...base, ...present, status: 'ok', sandbox: 'quickjs', entry: existing, commandResolved: commandResolves(command) };
  }
  if (directResolved && sameChatboxServer(existing, { name: serverName, command: directResolved.command, args: directResolved.args })) {
    return { ...base, ...present, status: 'ok', mode: 'direct-node', entry: existing, commandResolved: commandResolves(directResolved.command) };
  }
  if (directSandboxResolved && sameChatboxServer(existing, { name: serverName, command: directSandboxResolved.command, args: directSandboxResolved.args })) {
    return { ...base, ...present, status: 'ok', mode: 'direct-node', sandbox: 'quickjs', entry: existing, commandResolved: commandResolves(directSandboxResolved.command) };
  }
  if (args === DEFAULT_ARGS && isPlainObject(existing.transport) && existing.transport.type === 'stdio') {
    const matched = matchPackagedCommandAndArgs({
      storedCommand: existing.transport.command,
      storedArgs: existing.transport.args,
      defaultCommand: command,
      directResolved,
    });
    if (matched) {
      return {
        ...base,
        ...present,
        status: 'ok',
        ...(matched.mode ? { mode: matched.mode } : {}),
        ...(matched.sandbox ? { sandbox: matched.sandbox } : {}),
        entry: existing,
        commandResolved: commandResolves(matched.command),
      };
    }
  }
  return { ...base, ...present, status: 'differs', fix: `mcp-code-mode --setup --agents ${spec.id} --force` };
}

// Read-only probe used by --doctor: says what the entry looks like without writing anything.
export function describeMcpEntry({
  targetId,
  homeDir = homedir(),
  serverName = SERVER_NAME,
  command = DEFAULT_COMMAND,
  args = DEFAULT_ARGS,
} = {}) {
  const spec = TARGET_BY_ID.get(targetId);
  if (!spec) throw new Error(`unknown agent: ${targetId}`);
  const entry = entryFor(spec, { command, args });
  const sandboxEntry = args === DEFAULT_ARGS ? entryFor(spec, { command, args: SANDBOX_QUICKJS_ARGS }) : null;
  const directResolved = command === DEFAULT_COMMAND && existsSync(DEFAULT_RUN_SCRIPT)
    ? resolveDirectNodeEntry({ args })
    : null;
  const directSandboxResolved = args === DEFAULT_ARGS && command === DEFAULT_COMMAND && existsSync(DEFAULT_RUN_SCRIPT)
    ? resolveDirectNodeEntry({ args: SANDBOX_QUICKJS_ARGS })
    : null;
  const directEntry = directResolved ? entryFor(spec, directResolved) : null;
  const directSandboxEntry = directSandboxResolved ? entryFor(spec, directSandboxResolved) : null;
  const container = containerOf(spec);
  const filePath = targetPath(spec, homeDir);
  const base = { id: spec.id, label: spec.label, path: filePath };
  // `unsupported` targets are never written, so a warning about the command says nothing about them.
  const warn = (cmd) => {
    const warning = spec.unsupported ? null : commandWarningFor(cmd);
    return warning ? { commandWarning: warning } : {};
  };
  if (spec.unsupported) return { ...base, status: 'unsupported', message: spec.unsupported };
  if (spec.arrayContainer) {
    return describeChatboxEntry({ spec, filePath, text: readText(filePath), serverName, command, args, directResolved, directSandboxResolved });
  }
  const text = readText(filePath);
  if (text === null) return { ...base, status: 'missing-file', fix: `mcp-code-mode --setup --agents ${spec.id}` };
  if (spec.form === 'toml') {
    const duplicates = findDuplicateTomlEntries(text, serverName);
    // Subtables are extra removal spans for the same duplicate server, so the reported keys are
    // unique: one entry per duplicated [mcp_servers.<key>] table.
    const dupMeta = duplicates.length > 0 ? { duplicateEntries: [...new Set(duplicates.map((d) => d.key))] } : {};
    const ownTable = findTomlTable(text, serverName);
    if (!ownTable) {
      const dotted = new RegExp(`^\\s*mcp_servers\\.${escapeRegExp(serverName)}\\.`, 'm').test(text);
      if (dotted) {
        return {
          ...base,
          ...dupMeta,
          status: 'differs',
          message: `"${serverName}" is defined with dotted keys in ${filePath}; --setup does not rewrite that form, edit it by hand`,
        };
      }
      return {
        ...base,
        ...dupMeta,
        ...duplicateUpstreamGap(duplicates),
        status: 'missing',
        commandResolved: commandResolves(command),
        fix: duplicates.length > 0 ? `mcp-code-mode --setup --agents ${spec.id} --force` : `mcp-code-mode --setup --agents ${spec.id}`,
      };
    }
    const current = text.slice(ownTable.start, ownTable.end);
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const expected = [
      `[mcp_servers.${serverName}]`,
      `command = ${tomlString(entry.command)}`,
      `args = [${entry.args.map(tomlString).join(', ')}]`,
    ].join(eol);
    const parsedTomlEntry = parseTomlTableCommandAndArgs(current);
    const recorded = { ...warn(tomlEntryCommand(current, command)), ...dupMeta, ...upstreamGap(parsedTomlEntry?.command, parsedTomlEntry?.args), ...duplicateUpstreamGap(duplicates) };
    if (withoutHeaderComment(current).trim() === withoutHeaderComment(expected).trim()) {
      return { ...base, ...recorded, status: 'ok', entry, commandResolved: commandResolves(command) };
    }
    if (sandboxEntry) {
      const sandboxExpected = [
        `[mcp_servers.${serverName}]`,
        `command = ${tomlString(sandboxEntry.command)}`,
        `args = [${sandboxEntry.args.map(tomlString).join(', ')}]`,
      ].join(eol);
      if (withoutHeaderComment(current).trim() === withoutHeaderComment(sandboxExpected).trim()) {
        return { ...base, ...recorded, status: 'ok', sandbox: 'quickjs', entry: sandboxEntry, commandResolved: commandResolves(command) };
      }
    }
    if (directEntry) {
      const directExpected = [
        `[mcp_servers.${serverName}]`,
        `command = ${tomlString(directEntry.command)}`,
        `args = [${directEntry.args.map(tomlString).join(', ')}]`,
      ].join(eol);
      if (withoutHeaderComment(current).trim() === withoutHeaderComment(directExpected).trim()) {
        return { ...base, ...recorded, status: 'ok', mode: 'direct-node', entry: directEntry, commandResolved: commandResolves(directResolved.command) };
      }
    }
    if (directSandboxEntry) {
      const directSandboxExpected = [
        `[mcp_servers.${serverName}]`,
        `command = ${tomlString(directSandboxEntry.command)}`,
        `args = [${directSandboxEntry.args.map(tomlString).join(', ')}]`,
      ].join(eol);
      if (withoutHeaderComment(current).trim() === withoutHeaderComment(directSandboxExpected).trim()) {
        return { ...base, ...recorded, status: 'ok', mode: 'direct-node', sandbox: 'quickjs', entry: directSandboxEntry, commandResolved: commandResolves(directSandboxResolved.command) };
      }
    }
    if (args === DEFAULT_ARGS) {
      const parsedToml = parsedTomlEntry;
      if (parsedToml) {
        const matched = matchPackagedCommandAndArgs({
          storedCommand: parsedToml.command,
          storedArgs: parsedToml.args,
          defaultCommand: command,
          directResolved,
        });
        if (matched) {
          return {
            ...base,
            ...recorded,
            status: 'ok',
            ...(matched.mode ? { mode: matched.mode } : {}),
            ...(matched.sandbox ? { sandbox: matched.sandbox } : {}),
            entry: buildServerEntry({ command: parsedToml.command, args: parsedToml.args }),
            commandResolved: commandResolves(matched.command),
          };
        }
      }
    }
    return { ...base, ...recorded, status: 'differs', entry, commandResolved: commandResolves(command), fix: `mcp-code-mode --setup --agents ${spec.id} --force` };
  }
  let root;
  try {
    root = JSON.parse(text);
  } catch {
    if (spec.jsonc) {
      return { ...base, status: 'unsupported', message: `${filePath} is not plain JSON (it may hold comments); add the entry by hand` };
    }
    return { ...base, status: 'unparseable' };
  }
  // A config we cannot read is not an empty config: reporting `missing` would invite --setup to
  // overwrite a file it does not understand.
  if (!isPlainObject(root) || (root[container] !== undefined && !isPlainObject(root[container]))) {
    return { ...base, status: 'unparseable' };
  }
  const servers = isPlainObject(root[container]) ? root[container] : {};
  const duplicates = findDuplicateJsonEntries(spec, servers, serverName);
  const dupMeta = duplicates.length > 0 ? { duplicateEntries: duplicates.map((d) => d.key) } : {};
  if (!Object.hasOwn(servers, serverName)) {
    return {
      ...base,
      ...dupMeta,
      ...duplicateUpstreamGap(duplicates),
      status: 'missing',
      commandResolved: commandResolves(command),
      fix: duplicates.length > 0 ? `mcp-code-mode --setup --agents ${spec.id} --force` : `mcp-code-mode --setup --agents ${spec.id}`,
    };
  }
  // Cline's own migration rewrites an entry as `{transport: {type: 'stdio', command, args}}`, and a
  // real installation ends up holding both shapes side by side. An entry that says the same thing in
  // either shape is not a conflict: calling it one would push the user to rewrite a config that
  // already works. `sameEntry` is a plain comparison for every target that does not wrap its entry.
  const storedCommand = entryCommandOf(servers[serverName], command);
  const present = { ...warn(storedCommand), ...dupMeta, ...upstreamGap(storedCommand, storedArgsOf(spec, servers[serverName])), ...duplicateUpstreamGap(duplicates) };
  if (sameEntry(spec, servers[serverName], entry)) {
    return { ...base, ...present, status: 'ok', entry, commandResolved: commandResolves(command) };
  }
  if (sandboxEntry && sameEntry(spec, servers[serverName], sandboxEntry)) {
    return { ...base, ...present, status: 'ok', sandbox: 'quickjs', entry: sandboxEntry, commandResolved: commandResolves(command) };
  }
  if (directEntry && sameEntry(spec, servers[serverName], directEntry)) {
    return { ...base, ...present, status: 'ok', mode: 'direct-node', entry: directEntry, commandResolved: commandResolves(directResolved.command) };
  }
  if (directSandboxEntry && sameEntry(spec, servers[serverName], directSandboxEntry)) {
    return { ...base, ...present, status: 'ok', mode: 'direct-node', sandbox: 'quickjs', entry: directSandboxEntry, commandResolved: commandResolves(directSandboxResolved.command) };
  }
  if (args === DEFAULT_ARGS) {
    const extracted = extractEntryCommandAndArgs(spec, servers[serverName]);
    if (extracted) {
      const matched = matchPackagedCommandAndArgs({
        storedCommand: extracted.command,
        storedArgs: extracted.args,
        defaultCommand: command,
        directResolved,
      });
      if (matched) {
        return {
          ...base,
          ...present,
          status: 'ok',
          ...(matched.mode ? { mode: matched.mode } : {}),
          ...(matched.sandbox ? { sandbox: matched.sandbox } : {}),
          entry: servers[serverName],
          commandResolved: commandResolves(matched.command),
        };
      }
    }
  }
  return { ...base, ...present, status: 'differs', entry, commandResolved: commandResolves(command), fix: `mcp-code-mode --setup --agents ${spec.id} --force` };
}
