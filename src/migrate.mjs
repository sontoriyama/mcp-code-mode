// Transactional MCP upstream absorption (`migrate --absorb-mcps`) and rollback (`migrate --restore`).
// Zero dependencies, strictly local, dry-run by default, immutable 0600 backups outside the repo,
// triple anti-loop defense, literal secret detection without materializing process.env,
// atomic writes with automatic rollback on failure, and hard denylist for OAuth/bidirectional MCPs.
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isSensitiveFieldName, redactText } from './redact.mjs';
import { loadMcpConfig, validateMcpAlias } from './mcp-client.mjs';
import { PKG_NAME } from './version.mjs';

export const SELF_ENV_KEY = 'MCP_CODE_MODE_SELF';
export const HOP_COUNT_ENV_KEY = 'MCP_CODE_MODE_HOP_COUNT';
export const DEFAULT_SERVER_NAME = 'codemode';

export const MIGRATE_HARNESSES = Object.freeze({
  claude: Object.freeze({
    id: 'claude',
    label: 'Claude Code',
    format: 'json',
    container: 'mcpServers',
    relPath: ['.claude.json'],
  }),
  codex: Object.freeze({
    id: 'codex',
    label: 'Codex CLI',
    format: 'toml',
    container: 'mcp_servers',
    relPath: ['.codex', 'config.toml'],
  }),
  cursor: Object.freeze({
    id: 'cursor',
    label: 'Cursor',
    format: 'json',
    container: 'mcpServers',
    relPath: ['.cursor', 'mcp.json'],
  }),
  gemini: Object.freeze({
    id: 'gemini',
    label: 'Gemini CLI',
    format: 'json',
    container: 'mcpServers',
    relPath: ['.gemini', 'settings.json'],
  }),
});

const HARNESS_ALIASES = Object.freeze({
  claude: 'claude',
  'claude-code': 'claude',
  codex: 'codex',
  'codex-cli': 'codex',
  cursor: 'cursor',
  gemini: 'gemini',
  'gemini-cli': 'gemini',
});

const ENV_REF_RE = /^(?:\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*)$/;
const NPX_BOOL_FLAGS = new Set(['-y', '--yes', '-q', '--quiet', '--no', '--no-install', '--prefer-offline']);

export class MigrateUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MigrateUsageError';
    this.code = 'MIGRATE_USAGE';
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function safeChmod(filePath, mode) {
  if (process.platform === 'win32') return;
  try {
    chmodSync(filePath, mode);
  } catch {
    // Best-effort on filesystems without POSIX mode bits.
  }
}

function ensureDir(dirPath, mode = 0o700) {
  mkdirSync(dirPath, { recursive: true, mode });
  safeChmod(dirPath, mode);
}

function writeFileAtomic(targetPath, content, mode = 0o600) {
  const dir = dirname(targetPath);
  ensureDir(dir, 0o700);
  const tmpPath = join(dir, `.tmp-migrate-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    safeChmod(tmpPath, mode);
    renameSync(tmpPath, targetPath);
    safeChmod(targetPath, mode);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

export function resolveHarnessId(raw) {
  const key = String(raw ?? '').trim().toLowerCase();
  const id = HARNESS_ALIASES[key];
  if (!id) {
    throw new MigrateUsageError(
      `unsupported harness: ${raw} (supported: ${Object.keys(MIGRATE_HARNESSES).join(', ')})`,
    );
  }
  return id;
}

export function resolveMigratePaths({ homeDir = homedir(), backupDir = null, upstreamsPath = null } = {}) {
  const configRoot = join(homeDir, '.config', 'mcp-code-mode');
  return {
    configRoot,
    backupDir: backupDir ? resolve(backupDir) : join(configRoot, 'backups'),
    upstreamsPath: upstreamsPath ? resolve(upstreamsPath) : join(configRoot, 'upstreams.json'),
  };
}

export function harnessConfigPath(harnessId, homeDir = homedir()) {
  const spec = MIGRATE_HARNESSES[resolveHarnessId(harnessId)];
  return join(homeDir, ...spec.relPath);
}

export function detectMigrateHarnesses(homeDir = homedir()) {
  const found = [];
  for (const spec of Object.values(MIGRATE_HARNESSES)) {
    const p = join(homeDir, ...spec.relPath);
    if (existsSync(p)) found.push(spec.id);
  }
  return found;
}

function packageNameForScript(scriptPath) {
  if (typeof scriptPath !== 'string' || !scriptPath.trim()) return null;
  let dir;
  try {
    dir = dirname(resolve(scriptPath));
  } catch {
    return null;
  }
  for (let depth = 0; depth < 6; depth++) {
    const pkgPath = join(dir, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, 'utf8'));
        return typeof parsed?.name === 'string' ? parsed.name : null;
      } catch {
        return null;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

// Triple anti-loop defense (static layer 1 & 2): command fingerprint + env.MCP_CODE_MODE_SELF=1.
export function isSelfMcpEntry(alias, entry) {
  if (!isPlainObject(entry)) return false;
  if (isPlainObject(entry.env)) {
    const selfFlag = entry.env[SELF_ENV_KEY];
    if (selfFlag === '1' || selfFlag === 1 || selfFlag === true || String(selfFlag ?? '').toLowerCase() === 'true') {
      return true;
    }
  }
  const cmd = typeof entry.command === 'string' ? entry.command.trim() : '';
  const args = Array.isArray(entry.args) ? entry.args.filter((a) => typeof a === 'string') : [];
  const base = cmd ? (cmd.split(/[\\/]/).pop() ?? '').toLowerCase() : '';
  if (/^mcp-code-mode(\.(cmd|exe|bat|ps1|mjs))?$/.test(base)) return true;
  if (/^(node|bun)(\.exe)?$/.test(base) && args.length > 0) {
    const first = (args[0].split(/[\\/]/).pop() ?? '').toLowerCase();
    if ((first === 'cli.mjs' || first === 'run.mjs') && args.includes('--serve-mcp')) {
      if (packageNameForScript(args[0]) === PKG_NAME) return true;
    }
  }
  if (/^(npx|bunx)(\.(cmd|exe|bat|ps1))?$/.test(base)) {
    let idx = 0;
    while (idx < args.length && NPX_BOOL_FLAGS.has(args[idx])) idx++;
    if (idx < args.length && /^(@sontoriyama\/)?mcp-code-mode(@[^\s]+)?$/i.test(args[idx])) {
      return true;
    }
  }
  return false;
}

// Hard denylist: never absorb interactive OAuth or bidirectional host-capability MCPs.
export function checkHardDenylist(alias, entry) {
  if (!isPlainObject(entry)) return 'invalid-entry';
  if (entry.disabled === true || entry.enabled === false) return 'disabled';
  if (isSelfMcpEntry(alias, entry)) return 'self-mcp-code-mode';

  // Interactive OAuth indicators
  if (entry.oauth === true || isPlainObject(entry.oauth)) return 'denylist:interactive-oauth';
  if (isPlainObject(entry.auth) && String(entry.auth.type ?? '').toLowerCase().includes('oauth')) {
    return 'denylist:interactive-oauth';
  }
  if (typeof entry.authorizationUrl === 'string' || typeof entry.oauthClientId === 'string') {
    return 'denylist:interactive-oauth';
  }
  const args = Array.isArray(entry.args) ? entry.args.filter((a) => typeof a === 'string') : [];
  if (args.some((a) => /^--?oauth\b/i.test(a) || /^--?interactive-auth\b/i.test(a))) {
    return 'denylist:interactive-oauth';
  }

  // Bidirectional host capabilities: Sampling / Roots / Elicitation
  const capObj = isPlainObject(entry.capabilities) ? entry.capabilities : null;
  if (
    entry.sampling === true || isPlainObject(entry.sampling)
    || entry.requiresSampling === true || entry.supportsSampling === true
    || (capObj && (capObj.sampling === true || isPlainObject(capObj.sampling)))
  ) {
    return 'denylist:bidirectional-sampling';
  }
  if (
    entry.roots === true || isPlainObject(entry.roots)
    || entry.requiresRoots === true || entry.supportsRoots === true
    || (capObj && (capObj.roots === true || isPlainObject(capObj.roots)))
  ) {
    return 'denylist:bidirectional-roots';
  }
  if (
    entry.elicitation === true || isPlainObject(entry.elicitation)
    || entry.requiresElicitation === true || entry.supportsElicitation === true
    || (capObj && (capObj.elicitation === true || isPlainObject(capObj.elicitation)))
  ) {
    return 'denylist:bidirectional-elicitation';
  }

  return null;
}

export function isEnvReference(value) {
  if (typeof value !== 'string') return false;
  return ENV_REF_RE.test(value.trim());
}

// Detect literal secrets in env, headers, or URL userinfo without ever logging secret values.
export function scanEntryLiteralSecrets(alias, entry) {
  const warnings = [];
  if (!isPlainObject(entry)) return warnings;

  const checkMap = (map, location) => {
    if (!isPlainObject(map)) return;
    for (const [key, rawVal] of Object.entries(map)) {
      if (typeof rawVal !== 'string') continue;
      const val = rawVal.trim();
      if (!val || isEnvReference(val)) continue;
      const sensitiveKey = isSensitiveFieldName(key);
      const redacted = redactText(val);
      if (sensitiveKey || redacted.count > 0) {
        warnings.push({
          code: 'SECRET_LITERAL_DETECTED',
          server: alias,
          location,
          field: key,
          message: `Literal secret detected in ${alias}.${location}.${key}; replace with \${env:${key}} or \${${key}}`,
        });
      }
    }
  };

  checkMap(entry.env, 'env');
  checkMap(entry.headers, 'headers');

  for (const urlKey of ['url', 'serverUrl', 'httpUrl']) {
    if (typeof entry[urlKey] === 'string' && !isEnvReference(entry[urlKey])) {
      const redacted = redactText(entry[urlKey]);
      if (redacted.count > 0) {
        warnings.push({
          code: 'SECRET_LITERAL_DETECTED',
          server: alias,
          location: urlKey,
          field: urlKey,
          message: `Literal credential detected in ${alias}.${urlKey}; use environment variable reference instead`,
        });
      }
    }
  }

  return warnings;
}

// Minimal, strict TOML helpers for Codex `[mcp_servers.<name>]` and `[mcp_servers.<name>.env]`.
function unquoteTomlString(raw) {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }
  return s;
}

function splitTomlTopLevel(text) {
  const parts = [];
  let cur = '';
  let quote = null;
  let esc = false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (esc) {
      cur += ch;
      esc = false;
      continue;
    }
    if (quote === '"' && ch === '\\') {
      cur += ch;
      esc = true;
      continue;
    }
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '[' || ch === '{') {
      depth += 1;
      cur += ch;
      continue;
    }
    if (ch === ']' || ch === '}') {
      if (depth > 0) depth -= 1;
      cur += ch;
      continue;
    }
    if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}

function findTomlTopLevelEquals(text) {
  let quote = null;
  let esc = false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (quote === '"' && ch === '\\') {
      esc = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '[' || ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === ']' || ch === '}') {
      if (depth > 0) depth -= 1;
      continue;
    }
    if (ch === '=' && depth === 0) return i;
  }
  return -1;
}

function parseTomlValue(raw) {
  const s = raw.trim();
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+$/.test(s)) return Number(s);
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return unquoteTomlString(s);
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    const items = [];
    for (const part of splitTomlTopLevel(inner)) {
      if (part.trim()) items.push(parseTomlValue(part));
    }
    return items;
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim();
    const obj = {};
    if (!inner) return obj;
    for (const part of splitTomlTopLevel(inner)) {
      const entry = part.trim();
      if (!entry) continue;
      const eq = findTomlTopLevelEquals(entry);
      if (eq <= 0) continue;
      const key = unquoteTomlString(entry.slice(0, eq).trim());
      obj[key] = parseTomlValue(entry.slice(eq + 1).trim());
    }
    return obj;
  }
  return s;
}

function stripTomlComment(line) {
  let quote = null;
  let esc = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (quote === '"' && ch === '\\') {
      esc = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function parseTomlHeaderPath(headerInner) {
  const parts = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < headerInner.length; i++) {
    const ch = headerInner[i];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '.') {
      parts.push(unquoteTomlString(cur));
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(unquoteTomlString(cur));
  return parts;
}

export function parseCodexTomlServers(text) {
  const src = String(text ?? '');
  const lines = src.split(/\r?\n/);
  const sections = [];
  let offset = 0;
  let current = null;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const lineLen = rawLine.length + (src[offset + rawLine.length] === '\r' ? 2 : (offset + rawLine.length < src.length ? 1 : 0));
    const trimmed = stripTomlComment(rawLine).trim();
    if (trimmed.startsWith('[[') && trimmed.endsWith(']]')) {
      if (current) current.end = offset;
      current = null;
    } else if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      if (current) current.end = offset;
      const path = parseTomlHeaderPath(trimmed.slice(1, -1));
      current = { path, start: offset, end: src.length, lines: [] };
      sections.push(current);
    } else if (current) {
      current.lines.push(rawLine);
    }
    offset += lineLen;
  }
  if (current) current.end = src.length;

  const servers = Object.create(null);
  const spansByAlias = new Map();

  for (const sec of sections) {
    if (sec.path[0] !== 'mcp_servers' || sec.path.length < 2) continue;
    const alias = sec.path[1];
    if (!servers[alias]) servers[alias] = {};
    if (!spansByAlias.has(alias)) spansByAlias.set(alias, []);
    spansByAlias.get(alias).push({ start: sec.start, end: sec.end });

    const targetObj = sec.path.length === 2
      ? servers[alias]
      : (sec.path[2] === 'env' ? (servers[alias].env ??= {}) : (servers[alias][sec.path[2]] ??= {}));

    for (let li = 0; li < sec.lines.length; li++) {
      const clean = stripTomlComment(sec.lines[li]).trim();
      if (!clean) continue;
      const eq = clean.indexOf('=');
      if (eq <= 0) continue;
      const key = unquoteTomlString(clean.slice(0, eq));
      let rawVal = clean.slice(eq + 1).trim();
      // Support multiline TOML arrays and inline tables: accumulate until the closing bracket.
      const openChar = rawVal[0];
      if ((openChar === '[' && !rawVal.endsWith(']')) || (openChar === '{' && !rawVal.endsWith('}'))) {
        const closeChar = openChar === '[' ? ']' : '}';
        while (li + 1 < sec.lines.length && !rawVal.endsWith(closeChar)) {
          li += 1;
          const nextClean = stripTomlComment(sec.lines[li]).trim();
          if (nextClean) rawVal += ` ${nextClean}`;
        }
      }
      const val = parseTomlValue(rawVal);
      targetObj[key] = val;
    }
  }

  return { servers, spansByAlias };
}

function formatTomlString(s) {
  return JSON.stringify(String(s));
}

function buildCodexSelfTomlBlock(upstreamsPath, eol = '\n') {
  const args = ['--serve-mcp', '--mcp-config', upstreamsPath, '--catalog-limit', '0'];
  const lines = [
    `[mcp_servers.${DEFAULT_SERVER_NAME}]`,
    `command = ${formatTomlString('mcp-code-mode')}`,
    `args = [${args.map(formatTomlString).join(', ')}]`,
    '',
    `[mcp_servers.${DEFAULT_SERVER_NAME}.env]`,
    `${SELF_ENV_KEY} = "1"`,
    '',
  ];
  return lines.join(eol);
}

function buildJsonSelfEntry(upstreamsPath, existingEntry = null) {
  const prevEnv = {};
  if (isPlainObject(existingEntry?.env)) {
    for (const [k, v] of Object.entries(existingEntry.env)) {
      if (typeof v === 'string') prevEnv[k] = v;
    }
  }
  prevEnv[SELF_ENV_KEY] = '1';
  return {
    command: 'mcp-code-mode',
    args: ['--serve-mcp', '--mcp-config', upstreamsPath, '--catalog-limit', '0'],
    env: prevEnv,
  };
}

function detectJsonStyle(rawText) {
  const eol = rawText.includes('\r\n') ? '\r\n' : '\n';
  const match = rawText.match(/\n([ \t]+)"/);
  const indent = match ? match[1] : '  ';
  return { eol, indent };
}

function readExistingUpstreams(upstreamsPath) {
  if (!existsSync(upstreamsPath)) {
    return { existed: false, raw: null, data: { mcpServers: {} } };
  }
  const raw = readFileSync(upstreamsPath, 'utf8');
  const parsed = JSON.parse(raw);
  if (!isPlainObject(parsed)) {
    throw new Error(`existing upstreams file is not a JSON object: ${upstreamsPath}`);
  }
  const servers = isPlainObject(parsed.mcpServers) ? { ...parsed.mcpServers } : {};
  return { existed: true, raw, data: { ...parsed, mcpServers: servers } };
}

function isValidMcpAlias(alias) {
  try {
    validateMcpAlias(alias);
    return true;
  } catch {
    return false;
  }
}

function normalizeUpstreamAlias(rawAlias) {
  const raw = String(rawAlias ?? '');
  let normalized = raw.replace(/[^A-Za-z0-9_-]/g, '_');
  if (!normalized) normalized = 'server';
  if (!/^[A-Za-z]/.test(normalized)) normalized = `mcp_${normalized}`;
  if (!isValidMcpAlias(normalized)) {
    const base = `mcp_${normalized}`;
    let candidate = base;
    let suffix = 2;
    while (!isValidMcpAlias(candidate)) {
      candidate = `${base}_${suffix++}`;
    }
    normalized = candidate;
  }
  return normalized;
}

function resolveDesiredAlias(alias) {
  return isValidMcpAlias(alias) ? alias : normalizeUpstreamAlias(alias);
}

function validateUpstreamsFile(filePath) {
  loadMcpConfig(filePath, { onSkip: () => {} });
}

function validateUpstreamsCandidate(text, upstreamsPath) {
  const dir = dirname(upstreamsPath);
  ensureDir(dir, 0o700);
  const tmpPath = join(dir, `.tmp-migrate-validate-${process.pid}-${randomBytes(6).toString('hex')}.json`);
  try {
    writeFileSync(tmpPath, text, { encoding: 'utf8', mode: 0o600 });
    safeChmod(tmpPath, 0o600);
    validateUpstreamsFile(tmpPath);
  } finally {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {}
  }
}

function parseHarnessConfig(spec, rawText) {
  if (spec.format === 'json') {
    const parsed = JSON.parse(rawText);
    if (!isPlainObject(parsed)) {
      throw new Error(`${spec.label} config must be a JSON object`);
    }
    const container = isPlainObject(parsed[spec.container]) ? parsed[spec.container] : {};
    return { parsed, servers: container };
  }
  const { servers, spansByAlias } = parseCodexTomlServers(rawText);
  return { parsed: null, servers, spansByAlias };
}

function validateWrittenConfig(spec, configPath) {
  const raw = readFileSync(configPath, 'utf8');
  if (spec.format === 'json') {
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed) || !isPlainObject(parsed[spec.container])) {
      throw new Error(`post-write validation failed for ${spec.label}: missing ${spec.container}`);
    }
    return;
  }
  const { servers } = parseCodexTomlServers(raw);
  if (!isPlainObject(servers[DEFAULT_SERVER_NAME])) {
    throw new Error(`post-write validation failed for ${spec.label}: missing [mcp_servers.${DEFAULT_SERVER_NAME}]`);
  }
  for (const rawLine of raw.split(/\r?\n/)) {
    const clean = stripTomlComment(rawLine).trim();
    if (clean.startsWith('[') && !clean.endsWith(']')) {
      throw new Error(`post-write validation failed for ${spec.label}: unterminated TOML table header`);
    }
  }
}

function makeBackupId(harnessId) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const rand = randomBytes(6).toString('hex');
  return `${stamp}-${rand}-${harnessId}`;
}

function createUniqueBackupDir(backupDir, harnessId) {
  ensureDir(backupDir, 0o700);
  for (let attempt = 0; attempt < 8; attempt++) {
    const backupId = makeBackupId(harnessId);
    const backupPath = join(backupDir, backupId);
    try {
      mkdirSync(backupPath, { recursive: false, mode: 0o700 });
      safeChmod(backupPath, 0o700);
      return { backupId, backupPath };
    } catch (err) {
      if (err?.code === 'EEXIST') continue;
      throw err;
    }
  }
  throw new Error(`unable to allocate unique backup directory in ${backupDir}`);
}

export function absorbMcps({
  harnesses = null,
  apply = false,
  keepDirect = [],
  homeDir = homedir(),
  backupDir = null,
  upstreamsPath = null,
  onAfterWriteBeforeValidate = null,
} = {}) {
  const paths = resolveMigratePaths({ homeDir, backupDir, upstreamsPath });
  const keepSet = new Set(
    (Array.isArray(keepDirect) ? keepDirect : String(keepDirect ?? '').split(','))
      .map((s) => s.trim())
      .filter(Boolean),
  );

  const requestedIds = harnesses && harnesses.length > 0
    ? [...new Set(harnesses.map(resolveHarnessId))]
    : detectMigrateHarnesses(homeDir);

  if (requestedIds.length === 0) {
    return {
      ok: true,
      mode: apply ? 'apply' : 'dry-run',
      upstreamsPath: paths.upstreamsPath,
      backupDir: paths.backupDir,
      harnesses: [],
      warnings: [],
      message: 'No supported harness config files found.',
    };
  }

  // Preflight every requested harness before any write so a malformed config aborts cleanly.
  const plans = [];
  for (const harnessId of requestedIds) {
    const spec = MIGRATE_HARNESSES[harnessId];
    const configPath = harnessConfigPath(harnessId, homeDir);
    if (!existsSync(configPath)) {
      plans.push({ harnessId, spec, configPath, missing: true });
      continue;
    }

    const originalRaw = readFileSync(configPath, 'utf8');
    const parsedHarness = parseHarnessConfig(spec, originalRaw);
    const entries = parsedHarness.servers;

    const absorbed = [];
    const keptDirect = [];
    const warnings = [];
    const absorbedMap = Object.create(null);

    for (const [alias, entry] of Object.entries(entries)) {
      const keepReason = keepSet.has(alias) ? 'keep-direct' : null;
      const denyReason = keepReason ?? checkHardDenylist(alias, entry);
      if (denyReason) {
        if (alias === DEFAULT_SERVER_NAME) {
          if (denyReason === 'self-mcp-code-mode' && !keepReason) {
            keptDirect.push({ alias, reason: 'self-mcp-code-mode' });
            continue;
          }
          const remedy = keepReason
            ? `remove "${DEFAULT_SERVER_NAME}" from --keep-direct and retry`
            : `rename or remove the conflicting "${DEFAULT_SERVER_NAME}" entry (${denyReason}) in ${configPath} and retry`;
          const conflict = new Error(
            `cannot migrate ${spec.label}: harness entry "${DEFAULT_SERVER_NAME}" is kept direct (${denyReason}) and would be overwritten by the generated mcp-code-mode entry; ${remedy}`,
          );
          conflict.code = 'MIGRATE_CONFLICT';
          throw conflict;
        }
        keptDirect.push({ alias, reason: denyReason });
        continue;
      }
      const entryWarnings = scanEntryLiteralSecrets(alias, entry);
      warnings.push(...entryWarnings);
      absorbed.push(alias);
      // Clone raw entry verbatim so ${env:VAR} / ${VAR} are never resolved against process.env.
      absorbedMap[alias] = JSON.parse(JSON.stringify(entry));
    }

    plans.push({
      harnessId,
      spec,
      configPath,
      missing: false,
      originalRaw,
      parsedHarness,
      entries,
      absorbed,
      keptDirect,
      warnings,
      absorbedMap,
    });
  }

  const results = [];
  const allWarnings = [];
  const initialUpstreams = apply ? readExistingUpstreams(paths.upstreamsPath) : null;
  const appliedSnapshots = [];

  for (const plan of plans) {
    const { harnessId, spec, configPath } = plan;
    if (plan.missing) {
      results.push({
        harness: harnessId,
        label: spec.label,
        configPath,
        status: 'missing',
        absorbed: [],
        keptDirect: [],
        warnings: [],
      });
      continue;
    }

    const { originalRaw, parsedHarness, entries, absorbed, keptDirect, warnings, absorbedMap } = plan;
    allWarnings.push(...warnings);

    if (!apply) {
      results.push({
        harness: harnessId,
        label: spec.label,
        configPath,
        status: absorbed.length > 0 ? 'would-migrate' : 'noop',
        absorbed,
        keptDirect,
        warnings,
        backupId: null,
        backupPath: null,
      });
      continue;
    }

    if (absorbed.length === 0) {
      results.push({
        harness: harnessId,
        label: spec.label,
        configPath,
        status: 'noop',
        absorbed: [],
        keptDirect,
        warnings,
        backupId: null,
        backupPath: null,
      });
      continue;
    }

    let backupId = null;
    let backupPath = null;
    let renamed = [];
    try {
      const existingUpstreams = readExistingUpstreams(paths.upstreamsPath);

      // Prepare new upstreams.json without silently overwriting differing aliases,
      // normalizing any alias the runtime loader would reject.
      const mergedUpstreams = { ...existingUpstreams.data.mcpServers };
      const createdUpstreams = [];
      renamed = [];
      for (const [alias, entry] of Object.entries(absorbedMap)) {
        const desiredAlias = resolveDesiredAlias(alias);
        const entryJson = JSON.stringify(entry);
        if (Object.prototype.hasOwnProperty.call(mergedUpstreams, desiredAlias)) {
          if (JSON.stringify(mergedUpstreams[desiredAlias]) === entryJson) {
            if (desiredAlias !== alias) renamed.push({ from: alias, to: desiredAlias });
            continue;
          }
          let targetAlias = `${harnessId}_${desiredAlias}`;
          let suffix = 2;
          while (Object.prototype.hasOwnProperty.call(mergedUpstreams, targetAlias)) {
            targetAlias = `${harnessId}_${desiredAlias}_${suffix++}`;
          }
          mergedUpstreams[targetAlias] = entry;
          createdUpstreams.push(targetAlias);
          renamed.push({ from: alias, to: targetAlias });
        } else {
          mergedUpstreams[desiredAlias] = entry;
          createdUpstreams.push(desiredAlias);
          if (desiredAlias !== alias) renamed.push({ from: alias, to: desiredAlias });
        }
      }
      const nextUpstreams = {
        ...existingUpstreams.data,
        mcpServers: mergedUpstreams,
      };
      const nextUpstreamsText = `${JSON.stringify(nextUpstreams, null, 2)}\n`;

      // Create immutable 0600 backup before any write (exclusive directory creation prevents collisions).
      const backup = createUniqueBackupDir(paths.backupDir, harnessId);
      backupId = backup.backupId;
      backupPath = backup.backupPath;

      const originalConfigBackupPath = join(backupPath, 'original.config');
      writeFileAtomic(originalConfigBackupPath, originalRaw, 0o600);

      const originalUpstreamsBackupPath = join(backupPath, 'original.upstreams.json');
      if (existingUpstreams.existed) {
        writeFileAtomic(originalUpstreamsBackupPath, existingUpstreams.raw, 0o600);
      }

      const manifest = {
        version: 1,
        id: backupId,
        timestamp: new Date().toISOString(),
        harness: harnessId,
        configPath,
        upstreamsPath: paths.upstreamsPath,
        upstreamsExisted: existingUpstreams.existed,
        absorbed,
        renamed,
        createdUpstreams,
        keptDirect,
        sha256Original: sha256Hex(originalRaw),
      };
      writeFileAtomic(join(backupPath, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 0o600);

      let nextHarnessText;
      if (spec.format === 'json') {
        const { eol, indent } = detectJsonStyle(originalRaw);
        const nextServers = {};
        for (const [alias, entry] of Object.entries(entries)) {
          if (!Object.prototype.hasOwnProperty.call(absorbedMap, alias)) {
            nextServers[alias] = entry;
          }
        }
        nextServers[DEFAULT_SERVER_NAME] = buildJsonSelfEntry(paths.upstreamsPath, nextServers[DEFAULT_SERVER_NAME]);
        const nextDoc = { ...parsedHarness.parsed, [spec.container]: nextServers };
        nextHarnessText = `${JSON.stringify(nextDoc, null, indent).replace(/\n/g, eol)}${eol}`;
      } else {
        const eol = originalRaw.includes('\r\n') ? '\r\n' : '\n';
        const spansToRemove = [];
        const seenSpans = new Set();
        const addSpans = (spans) => {
          for (const span of spans) {
            const key = `${span.start}:${span.end}`;
            if (seenSpans.has(key)) continue;
            seenSpans.add(key);
            spansToRemove.push(span);
          }
        };
        for (const alias of absorbed) {
          addSpans(parsedHarness.spansByAlias.get(alias) ?? []);
        }
        addSpans(parsedHarness.spansByAlias.get(DEFAULT_SERVER_NAME) ?? []);
        spansToRemove.sort((a, b) => b.start - a.start);
        let out = originalRaw;
        for (const span of spansToRemove) {
          out = out.slice(0, span.start) + out.slice(span.end);
        }
        out = out.replace(/(\r?\n){3,}$/g, `${eol}${eol}`);
        if (out.length > 0 && !out.endsWith(eol)) out += eol;
        if (out.length > 0 && !out.endsWith(`${eol}${eol}`)) out += eol;
        nextHarnessText = out + buildCodexSelfTomlBlock(paths.upstreamsPath, eol);
      }

      // Validate the generated upstreams through the runtime loader before and after writing.
      validateUpstreamsCandidate(nextUpstreamsText, paths.upstreamsPath);
      writeFileAtomic(paths.upstreamsPath, nextUpstreamsText, 0o600);
      writeFileAtomic(configPath, nextHarnessText, 0o600);
      if (typeof onAfterWriteBeforeValidate === 'function') {
        onAfterWriteBeforeValidate({ harness: harnessId, configPath, upstreamsPath: paths.upstreamsPath });
      }
      validateWrittenConfig(spec, configPath);
      validateUpstreamsFile(paths.upstreamsPath);
      appliedSnapshots.push({ configPath, originalRaw });
    } catch (err) {
      // Automatic rollback of current harness, all previously applied harnesses in this run,
      // and the initial upstreams.json snapshot so no split-brain state can remain.
      let rolledBack = true;
      const rollbackErrors = [];
      try {
        writeFileAtomic(configPath, originalRaw, 0o600);
      } catch (rbErr) {
        rolledBack = false;
        rollbackErrors.push(rbErr instanceof Error ? rbErr.message : String(rbErr));
      }
      for (let idx = appliedSnapshots.length - 1; idx >= 0; idx--) {
        try {
          writeFileAtomic(appliedSnapshots[idx].configPath, appliedSnapshots[idx].originalRaw, 0o600);
        } catch (rbErr) {
          rolledBack = false;
          rollbackErrors.push(rbErr instanceof Error ? rbErr.message : String(rbErr));
        }
      }
      try {
        if (initialUpstreams?.existed) {
          writeFileAtomic(paths.upstreamsPath, initialUpstreams.raw, 0o600);
        } else if (existsSync(paths.upstreamsPath)) {
          unlinkSync(paths.upstreamsPath);
        }
      } catch (rbErr) {
        rolledBack = false;
        rollbackErrors.push(rbErr instanceof Error ? rbErr.message : String(rbErr));
      }
      const wrapped = new Error(
        `migration failed for ${spec.label} (${rolledBack ? 'rolled back automatically' : `rollback incomplete: ${rollbackErrors.join('; ')}`}): ${err instanceof Error ? err.message : String(err)}`,
      );
      wrapped.code = rolledBack ? 'MIGRATE_ROLLED_BACK' : 'MIGRATE_ROLLBACK_FAILED';
      wrapped.rolledBack = rolledBack;
      wrapped.rollbackErrors = rollbackErrors;
      wrapped.backupId = backupId;
      throw wrapped;
    }

    results.push({
      harness: harnessId,
      label: spec.label,
      configPath,
      status: 'migrated',
      absorbed,
      renamed,
      keptDirect,
      warnings,
      backupId,
      backupPath,
    });
  }

  return {
    ok: true,
    mode: apply ? 'apply' : 'dry-run',
    upstreamsPath: paths.upstreamsPath,
    backupDir: paths.backupDir,
    harnesses: results,
    warnings: allWarnings,
  };
}

export function listBackups({ homeDir = homedir(), backupDir = null, harness = null } = {}) {
  const paths = resolveMigratePaths({ homeDir, backupDir });
  if (!existsSync(paths.backupDir)) return [];
  const filterId = harness ? resolveHarnessId(harness) : null;
  const entries = [];
  for (const name of readdirSync(paths.backupDir)) {
    const dir = join(paths.backupDir, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
      const manifestPath = join(dir, 'manifest.json');
      if (!existsSync(manifestPath)) continue;
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (filterId && manifest.harness !== filterId) continue;
      entries.push({ ...manifest, backupPath: dir });
    } catch {
      // Skip malformed backup directories.
    }
  }
  entries.sort((a, b) => String(b.timestamp ?? '').localeCompare(String(a.timestamp ?? '')));
  return entries;
}

export function restoreBackup({
  backupId = null,
  harness = null,
  apply = false,
  homeDir = homedir(),
  backupDir = null,
  onBeforeUpstreamsWrite = null,
} = {}) {
  const paths = resolveMigratePaths({ homeDir, backupDir });
  const backups = listBackups({ homeDir, backupDir, harness });

  let chosen = null;
  if (backupId) {
    chosen = backups.find((b) => b.id === backupId) ?? null;
    if (!chosen) {
      throw new MigrateUsageError(`backup not found: ${backupId} (in ${paths.backupDir})`);
    }
  } else {
    chosen = backups[0] ?? null;
    if (!chosen) {
      throw new MigrateUsageError(`no backups found in ${paths.backupDir}`);
    }
  }

  const originalConfigPath = join(chosen.backupPath, 'original.config');
  if (!existsSync(originalConfigPath)) {
    throw new Error(`backup ${chosen.id} is corrupted: missing original.config`);
  }
  const originalConfigRaw = readFileSync(originalConfigPath, 'utf8');
  if (chosen.sha256Original && sha256Hex(originalConfigRaw) !== chosen.sha256Original) {
    throw new Error(`backup ${chosen.id} integrity check failed (sha256 mismatch)`);
  }

  const originalUpstreamsBackupPath = join(chosen.backupPath, 'original.upstreams.json');
  const hasUpstreamsBackup = chosen.upstreamsExisted === true && existsSync(originalUpstreamsBackupPath);

  if (!apply) {
    return {
      ok: true,
      mode: 'dry-run',
      backupId: chosen.id,
      harness: chosen.harness,
      configPath: chosen.configPath,
      upstreamsPath: chosen.upstreamsPath,
      willRestoreUpstreams: hasUpstreamsBackup,
      willRemoveUpstreams: chosen.upstreamsExisted === false && existsSync(chosen.upstreamsPath),
    };
  }

  writeFileAtomic(chosen.configPath, originalConfigRaw, 0o600);
  // Test seam (same pattern as absorbMcps's onAfterWriteBeforeValidate): lets a caller exercise
  // the upstream write-failure path without relying on OS-specific permission semantics.
  if (typeof onBeforeUpstreamsWrite === 'function') {
    onBeforeUpstreamsWrite({ backupId: chosen.id, configPath: chosen.configPath, upstreamsPath: chosen.upstreamsPath });
  }
  if (existsSync(chosen.upstreamsPath)) {
    const currentRaw = readFileSync(chosen.upstreamsPath, 'utf8');
    let currentUpstreams = null;
    let parseFailed = false;
    try {
      currentUpstreams = JSON.parse(currentRaw);
    } catch {
      parseFailed = true;
    }
    if (parseFailed) {
      if (hasUpstreamsBackup) {
        writeFileAtomic(chosen.upstreamsPath, readFileSync(originalUpstreamsBackupPath, 'utf8'), 0o600);
      }
    } else if (isPlainObject(currentUpstreams) && isPlainObject(currentUpstreams.mcpServers)) {
      const ownedAliases = new Set(
        Array.isArray(chosen.createdUpstreams)
          ? chosen.createdUpstreams
          : [
              ...(Array.isArray(chosen.absorbed) ? chosen.absorbed : []),
              ...(Array.isArray(chosen.renamed) ? chosen.renamed.map((r) => r.to) : []),
            ],
      );
      for (const alias of ownedAliases) {
        delete currentUpstreams.mcpServers[alias];
      }
      const remaining = Object.keys(currentUpstreams.mcpServers).length;
      if (remaining === 0 && chosen.upstreamsExisted === false) {
        unlinkSync(chosen.upstreamsPath);
      } else if (remaining > 0) {
        writeFileAtomic(chosen.upstreamsPath, `${JSON.stringify(currentUpstreams, null, 2)}\n`, 0o600);
      } else if (hasUpstreamsBackup) {
        writeFileAtomic(chosen.upstreamsPath, readFileSync(originalUpstreamsBackupPath, 'utf8'), 0o600);
      }
    }
  } else if (hasUpstreamsBackup) {
    writeFileAtomic(chosen.upstreamsPath, readFileSync(originalUpstreamsBackupPath, 'utf8'), 0o600);
  }

  return {
    ok: true,
    mode: 'apply',
    restored: true,
    backupId: chosen.id,
    harness: chosen.harness,
    configPath: chosen.configPath,
    upstreamsPath: chosen.upstreamsPath,
  };
}

export function formatMigrateSummary(report) {
  const lines = [];
  if (report.restored !== undefined || report.willRestoreUpstreams !== undefined) {
    lines.push(`[codemode] migrate --restore (${report.mode})`);
    lines.push(`  backup:  ${report.backupId} (${report.harness})`);
    lines.push(`  config:  ${report.configPath}`);
    if (report.mode === 'dry-run') {
      lines.push('  Dry-run only. Re-run with --apply to restore.');
    } else {
      lines.push('  Restored successfully.');
    }
    return lines.join('\n');
  }

  lines.push(`[codemode] migrate --absorb-mcps (${report.mode})`);
  lines.push(`  upstreams: ${report.upstreamsPath}`);
  for (const h of report.harnesses) {
    lines.push(`  - ${h.label} (${h.configPath}): ${h.status}`);
    if (h.absorbed.length > 0) {
      lines.push(`      absorb (${h.absorbed.length}): ${h.absorbed.join(', ')}`);
    }
    if (Array.isArray(h.renamed) && h.renamed.length > 0) {
      const ren = h.renamed.map((r) => `${r.from} -> ${r.to}`).join(', ');
      lines.push(`      renamed (${h.renamed.length}): ${ren}`);
    }
    if (h.keptDirect.length > 0) {
      const kept = h.keptDirect.map((k) => `${k.alias} [${k.reason}]`).join(', ');
      lines.push(`      keep-direct (${h.keptDirect.length}): ${kept}`);
    }
    if (h.backupId) {
      lines.push(`      backup: ${h.backupId}`);
    }
  }
  for (const w of report.warnings) {
    lines.push(`  WARNING [${w.code}] ${w.message}`);
  }
  if (report.mode === 'dry-run') {
    lines.push('  Dry-run only (no files modified). Re-run with --apply to execute.');
  }
  return lines.join('\n');
}
