#!/usr/bin/env node
// Local code-mode runner: one fresh Node process per program or inline snippet.
// Supports file mode (<program.mjs>), inline mode (--code / -e), stdin (- / --stdin),
// progressive discovery (--list-tools) and MCP server mode (--serve-mcp).
// Only the program's returned value and console.log output are captured into the envelope.
// Output is spilled to CODEMODE_OUT_DIR when truncated or with --always-spill
// (default: <tmpdir>/mcp-code-mode[-<uid>]/<cwdHash>/).
// NOTE: This is a workflow/output-bounding runner, NOT a security sandbox.
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEFAULT_CATALOG_LIMIT_CHARS, MAX_CATALOG_LIMIT_CHARS, parseCatalogTimeoutMs, runMcpServer } from './mcp-server.mjs';
import { findClosestMatch, mergeSignals } from './core.mjs';
import { createAuditor, createRunDispatch, resolveAuditKey, stripInheritedAuditKey, verifyAuditLog } from './audit.mjs';
import {
  ComplianceError,
  applyComplianceProfile,
  evaluateAuditCompliance,
  listComplianceProfiles,
  resolveComplianceProfile,
} from './compliance.mjs';
import { parseRedactPatterns, redactDeep } from './redact.mjs';
import { QUOTA_BUDGET, normalizeQuotaLimits } from './quota.mjs';
import { cacheKey, createCallCache } from './cache.mjs';
import { VERSION } from './version.mjs';
import { DEFAULT_HTTP_HOST, DEFAULT_HTTP_PORT, startHttpServer } from './http-server.mjs';
import { installSkill, projectCompactDoctor, renderSkill, runDoctor, SKILL_FILES, VALID_SKILLS_POLICIES } from './doctor.mjs';
import { renderSlimSkill } from './skills-source.mjs';
import { setupMcpEntries, SetupUsageError } from './setup.mjs';
import {
  ENFORCE_HOOK_TARGETS,
  VALID_ENFORCE_MODES,
  VALID_HOOK_TARGETS,
  evaluatePreToolUseHook,
  renderHookConfig,
} from './hook-enforce.mjs';
import { resolveEffectiveConfig } from './config.mjs';
import { collectRequestedPackPaths, loadDeclarativePacks, parsePackPathList } from './pack-loader.mjs';
import { collectExtraRules, collectPluginProjectors, collectRequestedPluginDirs, loadExternalPlugins, parsePluginDirList } from './plugin-loader.mjs';
import { createMcpBridge, loadMcpConfig, parseMcpInlineSpec, validateMcpAlias } from './mcp-client.mjs';
import { DEFAULT_CALL_TRACE_LIMIT, createCallTrace } from './call-trace.mjs';
import { createPolicyState, gateUpstreamTool, parseExecPolicyList, parsePolicyMode, parseReadOnlyToolSpecs, validatePolicyConfig } from './policy.mjs';
import { sortToolsForFilter } from './tool-search.mjs';
import {
  RECIPE_NAMES,
  RECIPE_DEFAULT_MAX_ITEMS,
  WRAP_DEFAULT_GREP,
  WRAP_DEFAULT_THRESHOLD_BYTES,
  WRAP_HEAD_LINES,
  WRAP_MAX_EXCERPT_LINES,
  WRAP_MAX_LINE_CHARS,
  WRAP_MAX_LINE_CHARS_LIMIT,
  WRAP_PRESETS,
  WRAP_TAIL_LINES,
  compileWrapGrep,
  executeRecipe,
  isRecipeName,
  recipeHelpText,
  recipeUsageLines,
  resolveAutoWrapPreset,
  resolveWrapPreset,
} from './recipes.mjs';
import { createReplayGuard, executeWritePlan, validateWritePlan, WRITE_PLAN_CODES } from './write-plan.mjs';
import { errorNext } from './error-next.mjs';
import {
  classifyCallSource,
  computeRunSavings,
  createCallSourceCounter,
  formatRunSavingsLine,
  isSavingsSummaryRequested,
  isTelemetryDisabled,
  parseSinceEpochMs,
  recordLocalSavings,
  trackCallSources,
} from './telemetry.mjs';
import { formatEntrySignature } from './ts-types.mjs';
import { assertKnownMcpAlias, BUILTIN_PLUGIN_NAMES, CACHEABLE_TOOLS_SYM, createRegistry, createScopedTools, isAliasFullyDenied, makeAllowMatcher, makeDenyMatcher, ToolCallError, ToolDeniedError } from './tools.mjs';
import {
  DEFAULT_SANDBOX_MEMORY_MB,
  DEFAULT_SANDBOX_STACK_KB,
  parseSandboxMemoryMb,
  parseSandboxMode,
  parseSandboxStackKb,
} from './sandbox/index.mjs';
import {
  boundOutput,
  compactErrorHint,
  createSpillHelper,
  DEFAULT_CLI_MAX_BYTES,
  DEFAULT_CLI_MAX_CHARS,
  DEFAULT_CLI_SPILL_THRESHOLD_BYTES,
  DEFAULT_MAX_CHARS,
  DEFAULT_MCP_MAX_CHARS,
  executeProgram,
  ExecutionTimeoutError,
  formatBoundedEnvelope,
  measurePayload,
  measurePayloadChars,
  MIN_MAX_CHARS,
  parseIncludeStackEnv,
  parseMaxChars,
  parseNoSpillEnv,
  projectCompactEnvelope,
  resolveOutDirConfig,
  safeJsonStringify,
  sanitizeSingleLineHint,
  validateProgram,
} from './executor.mjs';

export {
  boundOutput,
  compactErrorHint,
  createSpillHelper,
  DEFAULT_CLI_MAX_BYTES,
  DEFAULT_CLI_MAX_CHARS,
  DEFAULT_CLI_SPILL_THRESHOLD_BYTES,
  DEFAULT_MAX_CHARS,
  DEFAULT_MCP_MAX_CHARS,
  executeProgram,
  formatBoundedEnvelope,
  MIN_MAX_CHARS,
  parseMaxChars,
  parseNoSpillEnv,
  projectCompactEnvelope,
  safeJsonStringify,
  sanitizeSingleLineHint,
  validateProgram,
};

export const EXIT_CODES = Object.freeze({
  OK: 0,
  PROGRAM_ERROR: 1,
  USAGE_ERROR: 2,
  EXIT_BLOCKED: 3,
  TIMEOUT: 124,
});

// Known CLI executables allowed immediately after `test`, `build`, or `wrap` without `--`
// (improves DX in Windows PowerShell where npm's .ps1 shim swallows a bare `--`).
// `node` is intentionally excluded from `wrap` so `wrap node x.mjs` preserves its `--` hint.
const RECIPE_IMPLICIT_COMMANDS = Object.freeze(new Set([
  'npm', 'pnpm', 'yarn', 'bun', 'bunx', 'npx',
  'vitest', 'jest', 'mocha', 'ava', 'playwright', 'pytest', 'python', 'python3', 'uv', 'poetry', 'pip',
  'cargo', 'go', 'dotnet', 'mvn', 'gradle', 'gradlew', 'bazel',
  'tsc', 'vite', 'next', 'nuxt', 'astro', 'nx', 'turbo', 'biome', 'eslint', 'oxlint', 'ruff', 'mypy',
  'fly', 'flyctl', 'wrangler', 'docker', 'docker-compose', 'kubectl', 'helm', 'journalctl', 'kiri',
  'git', 'gh', 'terraform', 'aws', 'gcloud', 'az', 'curl', 'psql', 'mysql', 'sqlite3', 'rg',
  'make', 'just', 'deno',
]));

export const DEFAULT_MAX_STDIN_BYTES = 1024 * 1024;
export const DEFAULT_MCP_TIMEOUT_MS = 120000;
export const DEFAULT_CLI_LIST_TOOLS_LIMIT = 50;
const SUPPORTED_CLI_FLAGS = [
  '--absorb-mcps', '--agents', '--agents-rule', '--all', '--allow-cli-plugins', '--allow-destructive', '--allow-exec', '--allow-remote', '--allow-tools',
  '--always-spill', '--apply', '--args-file', '--audit-actor', '--audit-log', '--backup', '--backup-dir', '--body-file', '--cache', '--cache-ttl',
  '--call-trace-limit', '--catalog-limit', '--check-profile', '--code', '--compact', '--config', '--daemon', '--daemon-idle-ms', '--daemon-socket', '--deny-exec', '--deny-servers', '--deny-tools', '--dir',
  '--direct-node', '--doctor', '--dry-run', '--estimate-cost', '--execute-plan', '--filter', '--force', '--format', '--full', '--global', '--grep', '--guards-only', '--head', '--help',
  '--help-all', '--host', '--http', '--http-lock', '--http-token', '--include-stack', '--install-skill', '--json', '--keep-direct', '--limit', '--list-tools', '--manifest',
  '--max-inflight', '--max-items', '--max-line-chars', '--max-tool-calls', '--max-upstream-bytes', '--mcp', '--mcp-config', '--name', '--no-cache',
  '--no-config', '--no-default-plugins', '--no-direct-node', '--no-enforce', '--no-savings', '--no-spill', '--no-telemetry', '--offset', '--pack', '--path',
  '--plugin-dir', '--plugins', '--policy', '--port', '--preset', '--print-hook', '--print-profile', '--print-skill', '--profile', '--raw-schemas', '--readonly-tools', '--redact', '--redact-pattern',
  '--replay-store', '--restore', '--sandbox', '--sandbox-memory-mb', '--sandbox-stack-kb', '--savings', '--serve-mcp',
  '--setup', '--since', '--skill-path', '--skills', '--slim', '--spill-dir', '--spill-index', '--stdin',
  '--subcall-timeout-ms', '--summary', '--tail', '--target', '--threshold', '--timeout-ms', '--upstreams-file', '--validate', '--verify-audit', '--verify-plan', '--version',
  '-e', '-h', '-v',
];

// Knobs that can only be set through the environment; used to steer a near-miss flag to the real control.
const CLI_ENV_KNOBS = [
  'CODEMODE_MAX_OUTPUT_CHARS', 'CODEMODE_MAX_STDIN_BYTES', 'CODEMODE_CATALOG_LIMIT', 'CODEMODE_OUT_DIR',
  'CODEMODE_SANDBOX_MEMORY_MB', 'CODEMODE_SANDBOX_STACK_KB', 'CODEMODE_QUIET',
];

function normalizeFlagName(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Only suggest near-misses that share a real prefix or sit one edit apart, so junk flags stay unsuggested.
function isSimilarFlag(flagName, candidate) {
  const a = normalizeFlagName(flagName);
  const b = normalizeFlagName(candidate);
  if (a.length < 3 || b.length < 3) return false;
  if (a.startsWith(b) || b.startsWith(a)) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  const mismatches = [];
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) mismatches.push(i);
  if (mismatches.length <= 1) return true;
  if (a.length === b.length && mismatches.length === 2) {
    const [i, j] = mismatches;
    return j === i + 1 && a[i] === b[j] && a[j] === b[i];
  }
  return false;
}

function suggestUnknownFlag(arg) {
  const flagName = arg.split('=')[0];
  const nearMisses = SUPPORTED_CLI_FLAGS.filter((flag) => isSimilarFlag(flagName, flag));
  const closest = findClosestMatch(flagName, nearMisses);
  if (closest) return ` (did you mean "${closest}"?)`;
  const key = flagName.replace(/^--?/, '').replace(/-/g, '_').toUpperCase();
  const envMatch = key.length >= 3 ? matchEnvKnob(key) : null;
  if (envMatch) return ` (use the environment variable ${envMatch})`;
  return '';
}

// Env hints must match whole underscore segments (so --out reaches CODEMODE_OUT_DIR, not MAX_OUTPUT_CHARS).
function matchEnvKnob(key) {
  const keyParts = key.split('_').filter(Boolean);
  if (keyParts.length === 0) return null;
  return CLI_ENV_KNOBS.find((name) => {
    const knobParts = name.replace(/^CODEMODE_/, '').split('_').filter(Boolean);
    for (let i = 0; i + keyParts.length <= knobParts.length; i++) {
      let match = true;
      for (let j = 0; j < keyParts.length; j++) {
        if (knobParts[i + j] !== keyParts[j]) { match = false; break; }
      }
      if (match) return true;
    }
    return false;
  }) ?? null;
}

const DEFAULT_CLI_LIST_TOOLS_MAX_CHARS = 32_000;
const LIST_TOOLS_NARROW_HINT_THRESHOLD = 20;

export { VALID_HOOK_TARGETS, renderHookConfig };

export { VERSION };

export function parseQuietEnv(raw = process.env.CODEMODE_QUIET) {
  if (raw === undefined || raw === null) return false;
  const norm = String(raw).trim().toLowerCase();
  return norm === '1' || norm === 'true' || norm === 'yes';
}

export function parseMaxStdinBytes(raw = process.env.CODEMODE_MAX_STDIN_BYTES) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_MAX_STDIN_BYTES;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_MAX_STDIN_BYTES;
}

export function parsePluginList(raw) {
  if (raw === undefined || raw === null) return [];
  return [...new Set(
    String(raw)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )];
}

export function parseCatalogLimit(raw, source = '--catalog-limit') {
  const str = String(raw);
  if (!/^(0|[1-9]\d*)$/.test(str)) {
    throw new Error(`${source} requires a non-negative base-10 integer (0..${MAX_CATALOG_LIMIT_CHARS}), got: ${raw}`);
  }
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n > MAX_CATALOG_LIMIT_CHARS) {
    throw new Error(`${source} exceeds maximum (${MAX_CATALOG_LIMIT_CHARS}), got: ${raw}`);
  }
  return n;
}

function parsePortFlag(raw) {
  const s = String(raw).trim();
  const n = Number(s);
  if (!/^\d+$/.test(s) || n > 65535) throw new Error('--port requires an integer 0-65535');
  return n;
}

export function parseCallTraceLimit(raw) {
  const text = String(raw).trim();
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new Error('--call-trace-limit requires a non-negative integer (0 disables trace)');
  }
  return Number(text);
}

export function parseCacheTtlSeconds(raw) {
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) throw new Error('--cache-ttl requires a non-negative integer number of seconds');
  return Number(text) * 1000;
}

export function parseOutputFormat(raw) {
  if (raw === 'json' || raw === 'auto') return raw;
  throw new Error(`invalid --format value: ${raw} (expected: json, auto)`);
}

export function parseCliArgs(argv, env = process.env, { externalPlugins = [], externalPacks = null } = {}) {
  const hasEnvPlugins = env.CODEMODE_PLUGINS !== undefined && env.CODEMODE_PLUGINS !== null;
  const rawEnvCatalogLimit = env.CODEMODE_CATALOG_LIMIT;
  const hasEnvCatalogLimit = rawEnvCatalogLimit !== undefined && rawEnvCatalogLimit !== null && String(rawEnvCatalogLimit) !== '';
  const opts = {
    mode: null, // 'file' | 'body-file' | 'code' | 'stdin' | 'list-tools' | 'serve-mcp' | 'print-skill' | 'doctor' | 'install-skill' | 'init' | 'setup' | 'stats' | 'version' | 'help'
    slim: false,
    programPath: null,
    code: null,
    argsJson: undefined,
    argsFile: null,
    manifestPath: env.CODEMODE_MANIFEST || null,
    mcpConfigPath: env.CODEMODE_MCP_CONFIG || null,
    mcpSpecs: [],
    plugins: hasEnvPlugins ? parsePluginList(env.CODEMODE_PLUGINS) : [],
    pluginDirs: parsePluginDirList(env.MCP_CODE_MODE_PLUGIN_DIRS ?? ''),
    externalPlugins: Array.isArray(externalPlugins) ? externalPlugins : [],
    packPaths: parsePackPathList(env.MCP_CODE_MODE_PACKS ?? ''),
    externalPacks: externalPacks && typeof externalPacks === 'object' ? externalPacks : null,
    configPath: null,
    noConfig: false,
    deprecatedNoDefaultPlugins: false,
    alwaysSpill: false,
    noSpill: parseNoSpillEnv(env.CODEMODE_NO_SPILL),
    compact: false,
    compactExplicit: false,
    fullExplicit: false,
    format: 'auto',
    showSavings: isSavingsSummaryRequested(env, false),
    noTelemetry: isTelemetryDisabled(env, false),
    preset: null,
    redact: true,
    redactPatterns: [],
    spillDir: null,
    spillIndex: false,
    http: false,
    httpHost: null,
    httpPort: null,
    allowRemote: false,
    httpToken: null,
    httpLock: null,
    includeStack: parseIncludeStackEnv(env.CODEMODE_INCLUDE_STACK),
    listFilter: null,
    listLimit: null,
    listOffset: 0,
    listAll: false,
    hasListFilterFlag: false,
    hasListOffsetFlag: false,
    rawSchemas: false,
    skillTarget: 'default',
    hookTarget: null,
    hookEnforce: false,
    hookEnforceMode: null,
    hookNoEnforce: false,
    skillPath: null,
    agentsRulePath: null,
    agentsRuleGlobal: false,
    dir: null,
    json: false,
    skillsPolicy: 'warn',
    skillsPolicyExplicit: false,
    force: false,
    guardsOnly: false,
    setupAgents: null,
    setupTarget: null,
    directNode: undefined,
    directNodeExplicit: false,
    allowTools: null,
    denyTools: null,
    denyServers: null,
    readOnlyTools: [],
    allowExec: [],
    denyExec: [],
    policy: 'default',
    hasCliPolicy: false,
    allowDestructive: false,
    callTraceLimit: DEFAULT_CALL_TRACE_LIMIT,
    sandbox: parseSandboxMode(env.CODEMODE_SANDBOX, 'CODEMODE_SANDBOX'),
    sandboxExplicit: false,
    sandboxMemoryMb: parseSandboxMemoryMb(env.CODEMODE_SANDBOX_MEMORY_MB, 'CODEMODE_SANDBOX_MEMORY_MB'),
    hasCliSandboxMemoryMb: false,
    sandboxStackKb: parseSandboxStackKb(env.CODEMODE_SANDBOX_STACK_KB, 'CODEMODE_SANDBOX_STACK_KB'),
    hasCliSandboxStackKb: false,
    allowCliPlugins: false,
    hasCliRedact: false,
    cacheDir: (env.CODEMODE_CACHE_DIR ?? '').trim() || null,
    cacheTtlMs: 0,
    noCache: false,
    hasCliNoCache: false,
    auditLog: (env.CODEMODE_AUDIT_LOG ?? '').trim() || null,
    auditActor: null,
    profile: (env.CODEMODE_PROFILE ?? '').trim() || null,
    hasCliProfile: false,
    printProfileName: null,
    auditSummary: false,
    auditCheckProfile: null,
    maxToolCalls: undefined,
    maxUpstreamBytes: undefined,
    maxInflight: undefined,
    subcallTimeoutMs: undefined,
    timeoutMs: DEFAULT_MCP_TIMEOUT_MS,
    timeoutMsExplicit: false,
    catalogLimit: DEFAULT_CATALOG_LIMIT_CHARS,
    hasCliMcpConfig: false,
    hasCliCatalogLimit: false,
    hasCliCallTraceLimit: false,
    hasCliPlugins: false,
    validate: false,
    planFile: null,
    replayStore: null,
    auditVerifyFile: null,
    recipeName: null,
    recipeCommand: [],
    recipeOperands: [],
    recipeMaxItems: null,
    spillSearchQuery: null,
    digestFile: null,
    daemonForward: false,
    daemonSocket: null,
    daemonIdleMs: null,
    daemonAction: null,
    spillSearchName: null,
    spillSearchPath: null,
    recipeGrep: null,
    recipePreset: null,
    recipeThresholdBytes: null,
    recipeHeadLines: null,
    recipeTailLines: null,
    recipeMaxLineChars: null,
    recipeDiff: false,
    recipeRerunFailed: false,
    statsRequested: false,
    helpTopic: null,
    statsFailures: false,
    statsSinceRaw: null,
    statsSinceExplicit: false,
    statsSinceMs: null,
    migrateAction: null,
    migrateApply: false,
    migrateBackupId: null,
    migrateBackupDir: null,
    migrateKeepDirect: [],
    migrateUpstreamsFile: null,
    estimateCostFile: null,
  };
  let hasCliCatalogLimit = false;
  let hasCliPlugins = false;
  const applyPluginsFlag = (raw) => {
    const parsed = parsePluginList(raw);
    if (parsed.length === 0 || (parsed.length === 1 && parsed[0] === 'none')) {
      opts.plugins = [];
      hasCliPlugins = true;
      opts.hasCliPlugins = true;
    } else if (!hasCliPlugins) {
      opts.plugins = parsed;
      hasCliPlugins = true;
      opts.hasCliPlugins = true;
    } else {
      opts.plugins = [...new Set([...opts.plugins, ...parsed])];
    }
  };

  const applyDenyToolsFlag = (raw) => {
    const parsed = String(raw).split(',').map((s) => s.trim()).filter(Boolean);
    opts.denyTools = opts.denyTools ? [...opts.denyTools, ...parsed] : parsed;
  };

  const applyDenyServersFlag = (raw) => {
    const parsed = String(raw).split(',').map((s) => s.trim()).filter(Boolean);
    if (parsed.length === 0) {
      throw new Error('--deny-servers requires a comma-separated list of server aliases');
    }
    for (const alias of parsed) validateMcpAlias(alias);
    const expanded = parsed.map((alias) => `mcp.${alias}.*`);
    opts.denyTools = opts.denyTools ? [...opts.denyTools, ...expanded] : expanded;
    opts.denyServers = opts.denyServers ? [...opts.denyServers, ...parsed] : parsed;
  };

  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--code' || arg === '-e') {
      if (opts.mode === 'init') throw new Error('--code cannot be combined with init');
      if (i + 1 >= argv.length) throw new Error(`${arg} requires a code string`);
      opts.mode = 'code';
      opts.code = argv[++i];
    } else if (arg.startsWith('--code=')) {
      if (opts.mode === 'init') throw new Error('--code cannot be combined with init');
      opts.mode = 'code';
      opts.code = arg.slice('--code='.length);
    } else if (arg === '--stdin' || arg === '-') {
      if (opts.mode === 'init') throw new Error('--stdin cannot be combined with init');
      if (arg === '--stdin' || (opts.mode === null && positional.length === 0)) {
        opts.mode = 'stdin';
      } else {
        positional.push(arg);
      }
    } else if (arg === '--body-file') {
      if (opts.mode === 'init') throw new Error('--body-file cannot be combined with init');
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error('--body-file requires a file path');
      }
      opts.mode = 'body-file';
      opts.programPath = argv[++i];
    } else if (arg.startsWith('--body-file=')) {
      if (opts.mode === 'init') throw new Error('--body-file cannot be combined with init');
      const bodyFile = arg.slice('--body-file='.length);
      if (bodyFile.trim() === '' || bodyFile.startsWith('-')) {
        throw new Error('--body-file requires a file path');
      }
      opts.mode = 'body-file';
      opts.programPath = bodyFile;
    } else if (arg === '--args-file') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error('--args-file requires a file path');
      }
      opts.argsFile = argv[++i];
    } else if (arg.startsWith('--args-file=')) {
      const argsFile = arg.slice('--args-file='.length);
      if (argsFile.trim() === '' || argsFile.startsWith('-')) {
        throw new Error('--args-file requires a file path');
      }
      opts.argsFile = argsFile;
    } else if (arg === '--manifest') {
      if (i + 1 >= argv.length) throw new Error('--manifest requires a file path');
      opts.manifestPath = argv[++i];
    } else if (arg.startsWith('--manifest=')) {
      opts.manifestPath = arg.slice('--manifest='.length);
    } else if (arg === '--mcp-config') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error('--mcp-config requires a non-empty file path');
      }
      opts.mcpConfigPath = argv[++i];
      opts.hasCliMcpConfig = true;
    } else if (arg.startsWith('--mcp-config=')) {
      const mcpConfigPath = arg.slice('--mcp-config='.length);
      if (mcpConfigPath.trim() === '' || mcpConfigPath.startsWith('-')) {
        throw new Error('--mcp-config requires a non-empty file path');
      }
      opts.mcpConfigPath = mcpConfigPath;
      opts.hasCliMcpConfig = true;
    } else if (arg === '--mcp') {
      if (i + 1 >= argv.length) throw new Error('--mcp requires "alias=command [args...]"');
      opts.mcpSpecs.push(argv[++i]);
    } else if (arg.startsWith('--mcp=')) {
      opts.mcpSpecs.push(arg.slice('--mcp='.length));
    } else if (arg === '--plugin-dir') {
      if (i + 1 >= argv.length || String(argv[i + 1]).trim() === '' || String(argv[i + 1]).startsWith('-')) {
        throw new Error('--plugin-dir requires a directory path');
      }
      opts.pluginDirs.push(String(argv[++i]).trim());
    } else if (arg.startsWith('--plugin-dir=')) {
      const dirValue = arg.slice('--plugin-dir='.length);
      if (dirValue.trim() === '') {
        throw new Error('--plugin-dir requires a directory path');
      }
      opts.pluginDirs.push(dirValue.trim());
    } else if (arg === '--pack') {
      if (i + 1 >= argv.length || String(argv[i + 1]).trim() === '' || String(argv[i + 1]).startsWith('-')) {
        throw new Error('--pack requires a path to a pack.json file or directory');
      }
      opts.packPaths.push(String(argv[++i]).trim());
    } else if (arg.startsWith('--pack=')) {
      const packValue = arg.slice('--pack='.length);
      if (packValue.trim() === '') {
        throw new Error('--pack requires a path to a pack.json file or directory');
      }
      opts.packPaths.push(packValue.trim());
    } else if (arg === '--config') {
      if (i + 1 >= argv.length || String(argv[i + 1]).trim() === '' || String(argv[i + 1]).startsWith('-')) {
        throw new Error('--config requires a path to codemode.config.json');
      }
      opts.configPath = String(argv[++i]).trim();
    } else if (arg.startsWith('--config=')) {
      const cfgValue = arg.slice('--config='.length);
      if (cfgValue.trim() === '') {
        throw new Error('--config requires a path to codemode.config.json');
      }
      opts.configPath = cfgValue.trim();
    } else if (arg === '--no-config') {
      opts.noConfig = true;
    } else if (arg === '--plugins') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        throw new Error('--plugins requires a comma-separated list');
      }
      applyPluginsFlag(argv[++i]);
    } else if (arg.startsWith('--plugins=')) {
      applyPluginsFlag(arg.slice('--plugins='.length));
    } else if (arg === '--no-default-plugins') {
      // Deprecated no-op alias (default since 0.5.0); still overrides CODEMODE_PLUGINS.
      opts.plugins = [];
      hasCliPlugins = true;
      opts.deprecatedNoDefaultPlugins = true;
    } else if (arg === '--always-spill') {
      opts.alwaysSpill = true;
      opts.noSpill = false;
    } else if (arg === '--no-spill') {
      opts.noSpill = true;
      opts.alwaysSpill = false;
    } else if (arg === '--compact') {
      opts.compact = true;
      opts.compactExplicit = true;
      opts.fullExplicit = false;
    } else if (arg === '--full') {
      opts.compact = false;
      opts.fullExplicit = true;
      opts.compactExplicit = false;
    } else if (arg === '--format' || arg.startsWith('--format=')) {
      const raw = arg === '--format' ? argv[++i] : arg.slice('--format='.length);
      if (raw === undefined || raw === '' || raw.startsWith('--')) throw new Error('--format requires a value: json or auto');
      opts.format = parseOutputFormat(raw);
    } else if (arg === '--savings') {
      opts.showSavings = true;
    } else if (arg === '--no-telemetry' || arg === '--no-savings') {
      opts.noTelemetry = true;
      opts.showSavings = false;
    } else if (arg === '--preset' || arg.startsWith('--preset=')) {
      let rawPreset;
      if (arg === '--preset') {
        if (i + 1 >= argv.length) throw new Error('--preset requires a preset name');
        rawPreset = argv[++i].trim();
      } else {
        rawPreset = arg.slice('--preset='.length).trim();
      }
      if (opts.mode === 'recipe') {
        // On a recipe this names a wrap preset (validated once the recipe is known).
        opts.recipePreset = rawPreset;
      } else {
        const preset = rawPreset.toLowerCase();
        if (preset !== 'read') throw new Error(`unknown --preset: ${rawPreset} (supported: read)`);
        opts.preset = 'read';
        opts.policy = 'readonly';
      }
    } else if (arg === '--redact') {
      opts.redact = true;
      opts.hasCliRedact = true;
    } else if (arg.startsWith('--redact=')) {
      const value = arg.slice('--redact='.length).trim().toLowerCase();
      if (value === 'on' || value === '1' || value === 'true') opts.redact = true;
      else if (value === 'off' || value === '0' || value === 'false') opts.redact = false;
      else throw new Error('--redact requires on or off');
      opts.hasCliRedact = true;
    } else if (arg === '--redact-pattern' || arg.startsWith('--redact-pattern=')) {
      let raw;
      if (arg === '--redact-pattern') {
        if (i + 1 >= argv.length || argv[i + 1].trim() === '') throw new Error('--redact-pattern requires a regular expression');
        raw = argv[++i];
      } else {
        raw = arg.slice('--redact-pattern='.length);
        if (raw.trim() === '') throw new Error('--redact-pattern requires a regular expression');
      }
      opts.redactPatterns.push(raw);
    } else if (arg === '--spill-dir') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error('--spill-dir requires a directory path');
      }
      opts.spillDir = argv[++i];
    } else if (arg.startsWith('--spill-dir=')) {
      const dir = arg.slice('--spill-dir='.length);
      if (dir.trim() === '' || dir.startsWith('-')) {
        throw new Error('--spill-dir requires a directory path');
      }
      opts.spillDir = dir;
    } else if (arg === '--spill-index') {
      opts.spillIndex = true;
    } else if (arg === '--cache') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error('--cache requires a directory path');
      }
      opts.cacheDir = argv[++i];
    } else if (arg.startsWith('--cache=')) {
      const cacheDir = arg.slice('--cache='.length);
      if (cacheDir.trim() === '' || cacheDir.startsWith('-')) {
        throw new Error('--cache requires a directory path');
      }
      opts.cacheDir = cacheDir;
    } else if (arg === '--cache-ttl') {
      if (i + 1 >= argv.length) throw new Error('--cache-ttl requires a non-negative integer number of seconds');
      opts.cacheTtlMs = parseCacheTtlSeconds(argv[++i]);
    } else if (arg.startsWith('--cache-ttl=')) {
      opts.cacheTtlMs = parseCacheTtlSeconds(arg.slice('--cache-ttl='.length));
    } else if (arg === '--audit-log') {
      if (i + 1 >= argv.length) throw new Error('--audit-log requires a file path');
      opts.auditLog = argv[++i];
      if (opts.auditLog.trim() === '') throw new Error('--audit-log requires a non-empty file path');
    } else if (arg.startsWith('--audit-log=')) {
      opts.auditLog = arg.slice('--audit-log='.length);
      if (opts.auditLog.trim() === '') throw new Error('--audit-log requires a non-empty file path');
    } else if (arg === '--audit-actor') {
      if (i + 1 >= argv.length) throw new Error('--audit-actor requires an id');
      opts.auditActor = argv[++i];
    } else if (arg.startsWith('--audit-actor=')) {
      opts.auditActor = arg.slice('--audit-actor='.length);
    } else if (arg === '--max-tool-calls') {
      if (i + 1 >= argv.length) throw new Error('--max-tool-calls requires a positive integer');
      opts.maxToolCalls = parsePositiveIntFlag('--max-tool-calls', argv[++i]);
    } else if (arg.startsWith('--max-tool-calls=')) {
      opts.maxToolCalls = parsePositiveIntFlag('--max-tool-calls', arg.slice('--max-tool-calls='.length));
    } else if (arg === '--max-upstream-bytes') {
      if (i + 1 >= argv.length) throw new Error('--max-upstream-bytes requires a positive integer');
      opts.maxUpstreamBytes = parsePositiveIntFlag('--max-upstream-bytes', argv[++i]);
    } else if (arg.startsWith('--max-upstream-bytes=')) {
      opts.maxUpstreamBytes = parsePositiveIntFlag('--max-upstream-bytes', arg.slice('--max-upstream-bytes='.length));
    } else if (arg === '--max-inflight') {
      if (i + 1 >= argv.length) throw new Error('--max-inflight requires a positive integer');
      opts.maxInflight = parsePositiveIntFlag('--max-inflight', argv[++i]);
    } else if (arg.startsWith('--max-inflight=')) {
      opts.maxInflight = parsePositiveIntFlag('--max-inflight', arg.slice('--max-inflight='.length));
    } else if (arg === '--subcall-timeout-ms') {
      if (i + 1 >= argv.length) throw new Error('--subcall-timeout-ms requires a positive integer');
      opts.subcallTimeoutMs = parsePositiveIntFlag('--subcall-timeout-ms', argv[++i]);
    } else if (arg.startsWith('--subcall-timeout-ms=')) {
      opts.subcallTimeoutMs = parsePositiveIntFlag('--subcall-timeout-ms', arg.slice('--subcall-timeout-ms='.length));
    } else if (arg === '--no-cache') {
      opts.noCache = true;
      opts.hasCliNoCache = true;
    } else if (arg === '--profile') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error('--profile requires a profile name (ci-readonly, team-safe, audit-strict)');
      }
      opts.profile = argv[++i].trim();
      opts.hasCliProfile = true;
    } else if (arg.startsWith('--profile=')) {
      const p = arg.slice('--profile='.length).trim();
      if (!p) throw new Error('--profile requires a profile name (ci-readonly, team-safe, audit-strict)');
      opts.profile = p;
      opts.hasCliProfile = true;
    } else if (arg === '--print-profile') {
      opts.mode = 'print-profile';
      if (i + 1 < argv.length && !argv[i + 1].startsWith('-') && argv[i + 1].trim() !== '') {
        opts.printProfileName = argv[++i].trim();
      }
    } else if (arg.startsWith('--print-profile=')) {
      opts.mode = 'print-profile';
      const p = arg.slice('--print-profile='.length).trim();
      if (!p) throw new Error('--print-profile= requires a profile name');
      opts.printProfileName = p;
    } else if (arg === '--summary') {
      opts.auditSummary = true;
    } else if (arg === '--check-profile') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error('--check-profile requires a profile name (ci-readonly, team-safe, audit-strict)');
      }
      opts.auditCheckProfile = argv[++i].trim();
    } else if (arg.startsWith('--check-profile=')) {
      const p = arg.slice('--check-profile='.length).trim();
      if (!p) throw new Error('--check-profile requires a profile name (ci-readonly, team-safe, audit-strict)');
      opts.auditCheckProfile = p;
    } else if (arg === '--include-stack') {
      opts.includeStack = true;
    } else if (arg === '--validate' || arg === '--dry-run') {
      opts.validate = true;
    } else if (arg === '--serve-mcp') {
      opts.mode = 'serve-mcp';
    } else if (arg === '--http') {
      opts.http = true;
      opts.mode = 'serve-mcp';
    } else if (arg === '--host') {
      if (i + 1 >= argv.length) throw new Error('--host requires an address');
      opts.httpHost = argv[++i];
    } else if (arg.startsWith('--host=')) {
      opts.httpHost = arg.slice('--host='.length);
    } else if (arg === '--port') {
      if (i + 1 >= argv.length) throw new Error('--port requires an integer 0-65535');
      opts.httpPort = parsePortFlag(argv[++i]);
    } else if (arg.startsWith('--port=')) {
      opts.httpPort = parsePortFlag(arg.slice('--port='.length));
    } else if (arg === '--allow-remote') {
      opts.allowRemote = true;
    } else if (arg === '--http-token') {
      if (i + 1 >= argv.length) throw new Error('--http-token requires a token or "auto"');
      opts.httpToken = argv[++i];
    } else if (arg.startsWith('--http-token=')) {
      opts.httpToken = arg.slice('--http-token='.length);
    } else if (arg === '--http-lock') {
      if (i + 1 >= argv.length) throw new Error('--http-lock requires a file path');
      opts.httpLock = argv[++i];
    } else if (arg.startsWith('--http-lock=')) {
      opts.httpLock = arg.slice('--http-lock='.length);
    } else if (arg === '--allow-tools') {
      if (i + 1 >= argv.length) throw new Error('--allow-tools requires a comma-separated list');
      opts.allowTools = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--allow-tools=')) {
      opts.allowTools = arg.slice('--allow-tools='.length).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg === '--deny-tools') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        throw new Error('--deny-tools requires a comma-separated list');
      }
      applyDenyToolsFlag(argv[++i]);
    } else if (arg.startsWith('--deny-tools=')) {
      applyDenyToolsFlag(arg.slice('--deny-tools='.length));
    } else if (arg === '--deny-servers') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        throw new Error('--deny-servers requires a comma-separated list of server aliases');
      }
      applyDenyServersFlag(argv[++i]);
    } else if (arg.startsWith('--deny-servers=')) {
      applyDenyServersFlag(arg.slice('--deny-servers='.length));
    } else if (arg === '--allow-destructive') {
      opts.allowDestructive = true;
    } else if (arg === 'verify-audit' && (opts.mode === null || opts.mode === 'help') && positional.length === 0) {
      if (opts.mode === 'help') {
        opts.helpTopic = 'verify-audit';
        continue;
      }
      const next = argv[i + 1];
      if (next === '--help' || next === '-h' || next === '--help-all' || next === '--version' || next === '-v') {
        if (next === '--help' || next === '-h') opts.helpTopic = 'verify-audit';
        continue;
      }
      if (i + 1 >= argv.length || next.trim() === '' || next.startsWith('-')) {
        throw new Error('verify-audit requires a file path');
      }
      opts.mode = 'verify-audit';
      opts.auditVerifyFile = argv[++i];
    } else if (arg === '--verify-audit') {
      const next = argv[i + 1];
      if (next === '--help' || next === '-h' || next === '--help-all' || next === '--version' || next === '-v') {
        if (next === '--help' || next === '-h') opts.helpTopic = 'verify-audit';
        continue;
      }
      if (i + 1 >= argv.length || next.trim() === '' || next.startsWith('-')) {
        throw new Error('--verify-audit requires a file path');
      }
      opts.mode = 'verify-audit';
      opts.auditVerifyFile = argv[++i];
    } else if (arg.startsWith('--verify-audit=')) {
      const p = arg.slice('--verify-audit='.length);
      if (p.trim() === '' || p.startsWith('-')) throw new Error('--verify-audit requires a file path');
      opts.mode = 'verify-audit';
      opts.auditVerifyFile = p;
    } else if (arg === '--verify-plan') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error('--verify-plan requires a file path');
      }
      opts.mode = 'verify-plan';
      opts.planFile = argv[++i];
    } else if (arg.startsWith('--verify-plan=')) {
      const p = arg.slice('--verify-plan='.length);
      if (p.trim() === '' || p.startsWith('-')) throw new Error('--verify-plan requires a file path');
      opts.mode = 'verify-plan';
      opts.planFile = p;
    } else if (arg === '--execute-plan') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error('--execute-plan requires a file path');
      }
      opts.mode = 'execute-plan';
      opts.planFile = argv[++i];
    } else if (arg.startsWith('--execute-plan=')) {
      const p = arg.slice('--execute-plan='.length);
      if (p.trim() === '' || p.startsWith('-')) throw new Error('--execute-plan requires a file path');
      opts.mode = 'execute-plan';
      opts.planFile = p;
    } else if (arg === '--replay-store') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error('--replay-store requires a directory path');
      }
      opts.replayStore = argv[++i];
    } else if (arg.startsWith('--replay-store=')) {
      const d = arg.slice('--replay-store='.length);
      if (d.trim() === '' || d.startsWith('-')) throw new Error('--replay-store requires a directory path');
      opts.replayStore = d;
    } else if (arg === '--policy') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        throw new Error('--policy requires one of: default, readonly');
      }
      opts.policy = parsePolicyMode(argv[++i], '--policy');
      opts.hasCliPolicy = true;
    } else if (arg.startsWith('--policy=')) {
      opts.policy = parsePolicyMode(arg.slice('--policy='.length), '--policy');
      opts.hasCliPolicy = true;
    } else if (arg === '--readonly-tools') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        throw new Error('--readonly-tools requires a spec (e.g. alias:tool1,tool2 or alias:*)');
      }
      const spec = argv[++i];
      parseReadOnlyToolSpecs(spec, '--readonly-tools');
      opts.readOnlyTools.push(spec);
    } else if (arg.startsWith('--readonly-tools=')) {
      const spec = arg.slice('--readonly-tools='.length);
      if (!spec.trim()) throw new Error('--readonly-tools requires a spec (e.g. alias:tool1,tool2 or alias:*)');
      parseReadOnlyToolSpecs(spec, '--readonly-tools');
      opts.readOnlyTools.push(spec);
    } else if (arg === '--allow-exec') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        throw new Error('--allow-exec requires a comma-separated list of executables');
      }
      const raw = argv[++i];
      parseExecPolicyList(raw, '--allow-exec');
      opts.allowExec.push(raw);
    } else if (arg.startsWith('--allow-exec=')) {
      const raw = arg.slice('--allow-exec='.length);
      if (!raw.trim()) throw new Error('--allow-exec requires a comma-separated list of executables');
      parseExecPolicyList(raw, '--allow-exec');
      opts.allowExec.push(raw);
    } else if (arg === '--deny-exec') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        throw new Error('--deny-exec requires a comma-separated list of executables');
      }
      const raw = argv[++i];
      parseExecPolicyList(raw, '--deny-exec');
      opts.denyExec.push(raw);
    } else if (arg.startsWith('--deny-exec=')) {
      const raw = arg.slice('--deny-exec='.length);
      if (!raw.trim()) throw new Error('--deny-exec requires a comma-separated list of executables');
      parseExecPolicyList(raw, '--deny-exec');
      opts.denyExec.push(raw);
    } else if (arg === '--call-trace-limit') {
      if (i + 1 >= argv.length) throw new Error('--call-trace-limit requires a non-negative integer (0 disables trace)');
      opts.callTraceLimit = parseCallTraceLimit(argv[++i]);
      opts.hasCliCallTraceLimit = true;
    } else if (arg.startsWith('--call-trace-limit=')) {
      opts.callTraceLimit = parseCallTraceLimit(arg.slice('--call-trace-limit='.length));
      opts.hasCliCallTraceLimit = true;
    } else if (arg === '--sandbox') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        throw new Error('--sandbox requires a mode (none, quickjs)');
      }
      opts.sandbox = parseSandboxMode(argv[++i], '--sandbox');
      opts.sandboxExplicit = true;
    } else if (arg.startsWith('--sandbox=')) {
      opts.sandbox = parseSandboxMode(arg.slice('--sandbox='.length), '--sandbox');
      opts.sandboxExplicit = true;
    } else if (arg === '--sandbox-memory-mb') {
      if (i + 1 >= argv.length) throw new Error('--sandbox-memory-mb requires an integer (8..1024)');
      opts.sandboxMemoryMb = parseSandboxMemoryMb(argv[++i], '--sandbox-memory-mb');
      opts.hasCliSandboxMemoryMb = true;
    } else if (arg.startsWith('--sandbox-memory-mb=')) {
      opts.sandboxMemoryMb = parseSandboxMemoryMb(arg.slice('--sandbox-memory-mb='.length), '--sandbox-memory-mb');
      opts.hasCliSandboxMemoryMb = true;
    } else if (arg === '--sandbox-stack-kb') {
      if (i + 1 >= argv.length) throw new Error('--sandbox-stack-kb requires an integer (64..8192)');
      opts.sandboxStackKb = parseSandboxStackKb(argv[++i], '--sandbox-stack-kb');
      opts.hasCliSandboxStackKb = true;
    } else if (arg.startsWith('--sandbox-stack-kb=')) {
      opts.sandboxStackKb = parseSandboxStackKb(arg.slice('--sandbox-stack-kb='.length), '--sandbox-stack-kb');
      opts.hasCliSandboxStackKb = true;
    } else if (arg === '--allow-cli-plugins') {
      opts.allowCliPlugins = true;
    } else if (arg === '--timeout-ms') {
      if (i + 1 >= argv.length) throw new Error('--timeout-ms requires a positive integer');
      opts.timeoutMs = parsePositiveIntFlag('--timeout-ms', argv[++i]);
      opts.timeoutMsExplicit = true;
    } else if (arg.startsWith('--timeout-ms=')) {
      opts.timeoutMs = parsePositiveIntFlag('--timeout-ms', arg.slice('--timeout-ms='.length));
      opts.timeoutMsExplicit = true;
    } else if (arg === '--catalog-limit') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        throw new Error('--catalog-limit requires a non-negative integer');
      }
      opts.catalogLimit = parseCatalogLimit(argv[++i], '--catalog-limit');
      hasCliCatalogLimit = true;
      opts.hasCliCatalogLimit = true;
    } else if (arg.startsWith('--catalog-limit=')) {
      opts.catalogLimit = parseCatalogLimit(arg.slice('--catalog-limit='.length), '--catalog-limit');
      hasCliCatalogLimit = true;
      opts.hasCliCatalogLimit = true;
    } else if (arg === '--list-tools') {
      opts.mode = 'list-tools';
      if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
        if (opts.listFilter !== null) {
          throw new Error('--filter cannot be combined with a positional --list-tools filter');
        }
        opts.listFilter = argv[++i];
      }
    } else if (arg.startsWith('--list-tools=')) {
      opts.mode = 'list-tools';
      const val = arg.slice('--list-tools='.length) || null;
      if (val && opts.listFilter !== null) {
        throw new Error('--filter cannot be combined with a positional --list-tools filter');
      }
      if (val) opts.listFilter = val;
    } else if (arg === '--filter') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error('--filter requires a non-empty filter string');
      }
      if (opts.listFilter !== null) {
        throw new Error('--filter cannot be combined with a positional --list-tools filter');
      }
      opts.listFilter = argv[++i];
      opts.hasListFilterFlag = true;
    } else if (arg.startsWith('--filter=')) {
      const val = arg.slice('--filter='.length);
      if (val.trim() === '') {
        throw new Error('--filter requires a non-empty filter string');
      }
      if (opts.listFilter !== null) {
        throw new Error('--filter cannot be combined with a positional --list-tools filter');
      }
      opts.listFilter = val;
      opts.hasListFilterFlag = true;
    } else if (arg === '--limit') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        throw new Error('--limit requires a positive integer');
      }
      opts.listLimit = parsePositiveIntFlag('--limit', argv[++i]);
    } else if (arg.startsWith('--limit=')) {
      opts.listLimit = parsePositiveIntFlag('--limit', arg.slice('--limit='.length));
    } else if (arg === '--offset') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        throw new Error('--offset requires a non-negative integer');
      }
      opts.listOffset = parseNonNegativeIntFlag('--offset', argv[++i]);
      opts.hasListOffsetFlag = true;
    } else if (arg.startsWith('--offset=')) {
      opts.listOffset = parseNonNegativeIntFlag('--offset', arg.slice('--offset='.length));
      opts.hasListOffsetFlag = true;
    } else if (arg === '--name') {
      // A known CLI flag in the value position means the value is missing (--name --json).
      // Literal names that merely start with -- stay valid; use --name=--my-spill.json for known flags.
      const next = i + 1 < argv.length ? argv[i + 1] : '';
      if (i + 1 >= argv.length || next.trim() === '' || SUPPORTED_CLI_FLAGS.includes(next.split('=')[0])) {
        throw new Error('--name requires a non-empty spill name');
      }
      opts.spillSearchName = argv[++i];
    } else if (arg.startsWith('--name=')) {
      const name = arg.slice('--name='.length);
      if (name.trim() === '') throw new Error('--name requires a non-empty spill name');
      opts.spillSearchName = name;
    } else if (arg === '--path') {
      const next = i + 1 < argv.length ? argv[i + 1] : '';
      if (i + 1 >= argv.length || next.trim() === '' || SUPPORTED_CLI_FLAGS.includes(next.split('=')[0])) {
        throw new Error('--path requires a non-empty spill path');
      }
      opts.spillSearchPath = argv[++i];
    } else if (arg.startsWith('--path=')) {
      const p = arg.slice('--path='.length);
      if (p.trim() === '') throw new Error('--path requires a non-empty spill path');
      opts.spillSearchPath = p;
    } else if (arg === '--all') {
      opts.listAll = true;
    } else if (arg === '--raw-schemas') {
      opts.rawSchemas = true;
    } else if (arg === '--print-skill') {
      opts.mode = 'print-skill';
      opts.skillTarget = (i + 1 < argv.length && !argv[i + 1].startsWith('-')) ? argv[++i] : 'default';
    } else if (arg.startsWith('--print-skill=')) {
      opts.mode = 'print-skill';
      opts.skillTarget = arg.slice('--print-skill='.length);
    } else if (arg === '--print-hook') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error(`--print-hook requires a target (${VALID_HOOK_TARGETS.join(', ')})`);
      }
      opts.mode = 'print-hook';
      opts.hookTarget = argv[++i];
    } else if (arg.startsWith('--print-hook=')) {
      const hookTarget = arg.slice('--print-hook='.length);
      if (hookTarget.trim() === '' || hookTarget.startsWith('-')) {
        throw new Error(`--print-hook requires a target (${VALID_HOOK_TARGETS.join(', ')})`);
      }
      opts.mode = 'print-hook';
      opts.hookTarget = hookTarget;
    } else if (arg === '--enforce') {
      opts.hookEnforce = true;
    } else if (arg === '--enforce-mode') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error(`--enforce-mode requires a mode (${VALID_ENFORCE_MODES.join(', ')})`);
      }
      opts.hookEnforceMode = argv[++i];
    } else if (arg.startsWith('--enforce-mode=')) {
      const mode = arg.slice('--enforce-mode='.length);
      if (mode.trim() === '' || mode.startsWith('-')) {
        throw new Error(`--enforce-mode requires a mode (${VALID_ENFORCE_MODES.join(', ')})`);
      }
      opts.hookEnforceMode = mode;
    } else if (arg === '--no-enforce') {
      opts.hookNoEnforce = true;
    } else if (arg === '--hook-eval') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error(`--hook-eval requires a target (${ENFORCE_HOOK_TARGETS.join(', ')})`);
      }
      opts.mode = 'hook-eval';
      opts.hookTarget = argv[++i];
    } else if (arg.startsWith('--hook-eval=')) {
      const hookTarget = arg.slice('--hook-eval='.length);
      if (hookTarget.trim() === '' || hookTarget.startsWith('-')) {
        throw new Error(`--hook-eval requires a target (${ENFORCE_HOOK_TARGETS.join(', ')})`);
      }
      opts.mode = 'hook-eval';
      opts.hookTarget = hookTarget;
    } else if (arg === '--slim') {
      opts.slim = true;
    } else if (arg === '--doctor') {
      opts.mode = 'doctor';
    } else if (arg === '--install-skill') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        throw new Error(`--install-skill requires a target (all, ${Object.keys(SKILL_FILES).join(', ')})`);
      }
      opts.mode = 'install-skill';
      opts.skillTarget = argv[++i];
    } else if (arg.startsWith('--install-skill=')) {
      opts.mode = 'install-skill';
      opts.skillTarget = arg.slice('--install-skill='.length);
      if (!opts.skillTarget) {
        throw new Error(`--install-skill requires a target (all, ${Object.keys(SKILL_FILES).join(', ')})`);
      }
    } else if (arg === '--skill-path') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error('--skill-path requires a non-empty file path');
      }
      opts.skillPath = argv[++i];
    } else if (arg.startsWith('--skill-path=')) {
      opts.skillPath = arg.slice('--skill-path='.length);
      if (opts.skillPath.trim() === '' || opts.skillPath.startsWith('-')) {
        throw new Error('--skill-path requires a non-empty file path');
      }
    } else if (arg === '--dir') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error('--dir requires a non-empty directory path');
      }
      opts.dir = argv[++i];
    } else if (arg.startsWith('--dir=')) {
      opts.dir = arg.slice('--dir='.length);
      if (opts.dir.trim() === '' || opts.dir.startsWith('-')) {
        throw new Error('--dir requires a non-empty directory path');
      }
    } else if (arg === '--target') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error('--target requires a non-empty target id');
      }
      opts.setupTarget = argv[++i];
    } else if (arg.startsWith('--target=')) {
      opts.setupTarget = arg.slice('--target='.length);
      if (opts.setupTarget.trim() === '' || opts.setupTarget.startsWith('-')) {
        throw new Error('--target requires a non-empty target id');
      }
    } else if (arg === '--skills') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        throw new Error(`--skills requires a policy (${VALID_SKILLS_POLICIES.join(', ')})`);
      }
      const policy = argv[++i];
      if (!VALID_SKILLS_POLICIES.includes(policy)) {
        throw new Error(`invalid --skills policy: ${policy} (supported: ${VALID_SKILLS_POLICIES.join(', ')})`);
      }
      opts.skillsPolicy = policy;
      opts.skillsPolicyExplicit = true;
    } else if (arg.startsWith('--skills=')) {
      const policy = arg.slice('--skills='.length);
      if (!VALID_SKILLS_POLICIES.includes(policy)) {
        throw new Error(`invalid --skills policy: ${policy} (supported: ${VALID_SKILLS_POLICIES.join(', ')})`);
      }
      opts.skillsPolicy = policy;
      opts.skillsPolicyExplicit = true;
    } else if (arg === '--agents-rule') {
      opts.mode = 'agents-rule';
      if (i + 1 < argv.length && !argv[i + 1].startsWith('-') && argv[i + 1].trim() !== '') {
        opts.agentsRulePath = argv[++i];
      }
    } else if (arg.startsWith('--agents-rule=')) {
      opts.mode = 'agents-rule';
      const rulePath = arg.slice('--agents-rule='.length).trim();
      if (!rulePath) {
        throw new Error('--agents-rule= requires a non-empty file path');
      }
      opts.agentsRulePath = rulePath;
    } else if (arg === '--global') {
      opts.agentsRuleGlobal = true;
    } else if (arg === '--setup') {
      opts.mode = 'setup';
    } else if (arg === '--guards-only') {
      opts.guardsOnly = true;
    } else if (arg === '--absorb-mcps') {
      opts.migrateAction = 'absorb';
    } else if (arg === '--restore') {
      opts.migrateAction = 'restore';
    } else if (arg === '--apply') {
      opts.migrateApply = true;
    } else if (arg === '--backup') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error('--backup requires a non-empty backup id');
      }
      opts.migrateBackupId = argv[++i].trim();
    } else if (arg.startsWith('--backup=')) {
      const value = arg.slice('--backup='.length).trim();
      if (!value) throw new Error('--backup requires a non-empty backup id');
      opts.migrateBackupId = value;
    } else if (arg === '--backup-dir') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error('--backup-dir requires a non-empty directory path');
      }
      opts.migrateBackupDir = argv[++i].trim();
    } else if (arg.startsWith('--backup-dir=')) {
      const value = arg.slice('--backup-dir='.length).trim();
      if (!value) throw new Error('--backup-dir requires a non-empty directory path');
      opts.migrateBackupDir = value;
    } else if (arg === '--keep-direct') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error('--keep-direct requires a comma-separated list of server aliases');
      }
      const keepDirectList = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
      if (keepDirectList.length === 0) throw new Error('--keep-direct requires a comma-separated list of server aliases');
      opts.migrateKeepDirect.push(...keepDirectList);
    } else if (arg.startsWith('--keep-direct=')) {
      const value = arg.slice('--keep-direct='.length);
      const list = value.split(',').map((s) => s.trim()).filter(Boolean);
      if (list.length === 0) throw new Error('--keep-direct requires a comma-separated list of server aliases');
      opts.migrateKeepDirect.push(...list);
    } else if (arg === '--upstreams-file') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error('--upstreams-file requires a non-empty file path');
      }
      opts.migrateUpstreamsFile = argv[++i].trim();
    } else if (arg.startsWith('--upstreams-file=')) {
      const value = arg.slice('--upstreams-file='.length).trim();
      if (!value) throw new Error('--upstreams-file requires a non-empty file path');
      opts.migrateUpstreamsFile = value;
    } else if (arg === '--estimate-cost') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error('--estimate-cost requires a config file path');
      }
      opts.mode = 'estimate-cost';
      opts.estimateCostFile = argv[++i].trim();
    } else if (arg.startsWith('--estimate-cost=')) {
      const value = arg.slice('--estimate-cost='.length).trim();
      if (!value) throw new Error('--estimate-cost requires a config file path');
      opts.mode = 'estimate-cost';
      opts.estimateCostFile = value;
    } else if (arg === '--agents') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error('--agents requires a non-empty comma-separated list (all, or agent ids)');
      }
      opts.setupAgents = argv[++i];
    } else if (arg.startsWith('--agents=')) {
      const value = arg.slice('--agents='.length);
      if (value.trim() === '') {
        throw new Error('--agents requires a non-empty comma-separated list (all, or agent ids)');
      }
      opts.setupAgents = value;
    } else if (arg === '--direct-node') {
      opts.directNode = true;
      opts.directNodeExplicit = true;
    } else if (arg === '--no-direct-node') {
      opts.directNode = false;
      opts.directNodeExplicit = true;
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--daemon') {
      opts.daemonForward = true;
    } else if (arg === '--daemon-socket') {
      if (i + 1 >= argv.length) throw new Error('--daemon-socket requires a non-empty socket path');
      const socketValue = argv[++i];
      if (socketValue.trim().length === 0 || socketValue.startsWith('--')) {
        throw new Error('--daemon-socket requires a non-empty socket path');
      }
      opts.daemonSocket = socketValue;
    } else if (arg.startsWith('--daemon-socket=')) {
      const socketValue = arg.slice('--daemon-socket='.length);
      if (socketValue.trim().length === 0 || socketValue.startsWith('--')) {
        throw new Error('--daemon-socket requires a non-empty socket path');
      }
      opts.daemonSocket = socketValue;
    } else if (arg === '--daemon-idle-ms' || arg.startsWith('--daemon-idle-ms=')) {
      const raw = arg === '--daemon-idle-ms' ? argv[++i] : arg.slice('--daemon-idle-ms='.length);
      if (typeof raw !== 'string' || !/^\d+$/.test(raw)) throw new Error('--daemon-idle-ms requires a non-negative integer number of milliseconds');
      const parsedIdle = Number(raw);
      if (!Number.isSafeInteger(parsedIdle) || parsedIdle > 2_147_483_647) {
        throw new Error('--daemon-idle-ms must be between 0 and 2147483647 (Node timer limit)');
      }
      opts.daemonIdleMs = parsedIdle;
    } else if (arg === '--version' || arg === '-v') {
      // An explicit help request wins over a later --version in the same invocation.
      if (opts.mode !== 'help') opts.mode = 'version';
    } else if (arg === '--help' || arg === '-h') {
      if (opts.mode === 'init' || opts.mode === 'migrate' || opts.mode === 'spill-search' || opts.mode === 'verify-audit' || opts.mode === 'digest' || opts.mode === 'daemon') {
        opts.helpTopic = opts.mode;
      }
      opts.mode = 'help';
    } else if (arg === '--help-all') {
      opts.mode = 'help-all';
    } else if (arg === '--' && opts.mode === 'recipe') {
      opts.recipeCommand = argv.slice(i + 1);
      break;
    } else if (
      opts.mode === 'recipe'
      && (opts.recipeName === 'test' || opts.recipeName === 'build' || opts.recipeName === 'wrap')
      && opts.recipeCommand.length === 0
      && positional.length === 0
      && !arg.startsWith('-')
      && (() => {
        const cmdBase = basename(arg).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
        return RECIPE_IMPLICIT_COMMANDS.has(cmdBase) || (cmdBase === 'node' && opts.recipeName === 'test');
      })()
    ) {
      opts.recipeCommand = argv.slice(i);
      break;
    } else if (arg === '--max-items') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        throw new Error('--max-items requires a positive integer');
      }
      opts.recipeMaxItems = parsePositiveIntFlag('--max-items', argv[++i]);
    } else if (arg.startsWith('--max-items=')) {
      opts.recipeMaxItems = parsePositiveIntFlag('--max-items', arg.slice('--max-items='.length));
    } else if (arg === '--grep') {
      if (i + 1 >= argv.length || argv[i + 1] === '--') {
        throw new Error('--grep requires a non-empty regular expression');
      }
      opts.recipeGrep = argv[++i];
    } else if (arg.startsWith('--grep=')) {
      opts.recipeGrep = arg.slice('--grep='.length);
    } else if (arg === '--preset') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        throw new Error('--preset requires a preset name');
      }
      opts.recipePreset = argv[++i];
    } else if (arg.startsWith('--preset=')) {
      opts.recipePreset = arg.slice('--preset='.length);
    } else if (arg === '--threshold') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        throw new Error('--threshold requires a positive integer');
      }
      opts.recipeThresholdBytes = parsePositiveIntFlag('--threshold', argv[++i]);
    } else if (arg.startsWith('--threshold=')) {
      opts.recipeThresholdBytes = parsePositiveIntFlag('--threshold', arg.slice('--threshold='.length));
    } else if (arg === '--head') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        throw new Error(`--head requires an integer between 0 and ${WRAP_MAX_EXCERPT_LINES}`);
      }
      opts.recipeHeadLines = parseBoundedIntFlag('--head', argv[++i], { min: 0, max: WRAP_MAX_EXCERPT_LINES });
    } else if (arg.startsWith('--head=')) {
      opts.recipeHeadLines = parseBoundedIntFlag('--head', arg.slice('--head='.length), { min: 0, max: WRAP_MAX_EXCERPT_LINES });
    } else if (arg === '--tail') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        throw new Error(`--tail requires an integer between 0 and ${WRAP_MAX_EXCERPT_LINES}`);
      }
      opts.recipeTailLines = parseBoundedIntFlag('--tail', argv[++i], { min: 0, max: WRAP_MAX_EXCERPT_LINES });
    } else if (arg.startsWith('--tail=')) {
      opts.recipeTailLines = parseBoundedIntFlag('--tail', arg.slice('--tail='.length), { min: 0, max: WRAP_MAX_EXCERPT_LINES });
    } else if (arg === '--max-line-chars') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        throw new Error(`--max-line-chars requires an integer between 1 and ${WRAP_MAX_LINE_CHARS_LIMIT}`);
      }
      opts.recipeMaxLineChars = parseBoundedIntFlag('--max-line-chars', argv[++i], { min: 1, max: WRAP_MAX_LINE_CHARS_LIMIT });
    } else if (arg.startsWith('--max-line-chars=')) {
      opts.recipeMaxLineChars = parseBoundedIntFlag('--max-line-chars', arg.slice('--max-line-chars='.length), { min: 1, max: WRAP_MAX_LINE_CHARS_LIMIT });
    } else if (arg === '--diff') {
      opts.recipeDiff = true;
    } else if (arg === '--rerun-failed') {
      opts.recipeRerunFailed = true;
    } else if (arg === '--failures') {
      opts.statsFailures = true;
    } else if (arg === '--since') {
      if (i + 1 >= argv.length || argv[i + 1].trim() === '' || argv[i + 1].startsWith('-')) {
        throw new Error('--since requires a timestamp (epoch milliseconds or ISO-8601, e.g. 1798246800000 or 2026-12-27T01:00:00Z)');
      }
      opts.statsSinceRaw = argv[++i];
      opts.statsSinceExplicit = true;
      try {
        opts.statsSinceMs = parseSinceEpochMs(opts.statsSinceRaw);
      } catch (e) {
        throw new Error(`invalid --since value: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else if (arg.startsWith('--since=')) {
      const sinceValue = arg.slice('--since='.length);
      if (sinceValue.trim() === '' || sinceValue.startsWith('-')) {
        throw new Error('--since requires a timestamp (epoch milliseconds or ISO-8601, e.g. 1798246800000 or 2026-12-27T01:00:00Z)');
      }
      opts.statsSinceRaw = sinceValue;
      opts.statsSinceExplicit = true;
      try {
        opts.statsSinceMs = parseSinceEpochMs(opts.statsSinceRaw);
      } catch (e) {
        throw new Error(`invalid --since value: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else if (arg.startsWith('--')) {
      // Help output must still print when trailing flags follow --help <topic>.
      if (opts.mode === 'help') continue;
      const unknownErr = new Error(`unknown flag: ${arg}${suggestUnknownFlag(arg)}`);
      unknownErr.code = 'ERR_UNKNOWN_FLAG';
      throw unknownErr;
    } else if (arg === 'init' && (opts.mode === null || opts.mode === 'help') && positional.length === 0 && opts.recipeName === null) {
      if (opts.mode === 'help') opts.helpTopic = 'init';
      else opts.mode = 'init';
    } else if (arg === 'migrate' && (opts.mode === null || opts.mode === 'help') && positional.length === 0 && opts.recipeName === null) {
      if (opts.mode === 'help') opts.helpTopic = 'migrate';
      else opts.mode = 'migrate';
    } else if (opts.mode === null && positional.length === 0 && opts.recipeName === null && isRecipeName(arg, opts.externalPlugins)) {
      opts.recipeName = arg;
      opts.mode = 'recipe';
    } else if (arg === 'digest' && (opts.mode === null || opts.mode === 'help') && positional.length === 0 && opts.recipeName === null) {
      if (opts.mode === 'help') opts.helpTopic = 'digest';
      else opts.mode = 'digest';
    } else if (arg === 'daemon' && (opts.mode === null || opts.mode === 'help') && positional.length === 0 && opts.recipeName === null) {
      if (opts.mode === 'help') opts.helpTopic = 'daemon';
      else opts.mode = 'daemon';
    } else if (arg === 'spill.search' && (opts.mode === null || opts.mode === 'help') && positional.length === 0 && opts.recipeName === null) {
      if (opts.mode === 'help') opts.helpTopic = 'spill-search';
      else opts.mode = 'spill-search';
    } else if ((arg === 'stats' || arg === 'gain') && (opts.mode === null || opts.mode === 'help') && positional.length === 0 && opts.recipeName === null) {
      if (opts.mode === 'help') {
        // `--help stats|gain`: keep help mode but route to the stats help text.
        opts.statsRequested = true;
      } else {
        opts.mode = 'stats';
        opts.statsRequested = true;
      }
    } else {
      positional.push(arg);
    }
  }

  if (opts.recipeDiff && opts.recipeName !== 'wrap') {
    throw new Error('--diff requires the wrap subcommand');
  }
  if (opts.recipeRerunFailed && opts.recipeName !== 'test') {
    throw new Error('--rerun-failed requires the test subcommand');
  }
  if (opts.statsRequested && opts.mode !== 'stats' && opts.mode !== 'help') {
    const flag = opts.mode === 'version'
      ? '--version'
      : (opts.mode === 'help-all') ? '--help' : `--${opts.mode}`;
    throw new Error(`stats cannot be combined with ${flag}`);
  }
  if (opts.statsFailures && opts.mode !== 'stats') {
    throw new Error('--failures requires the stats|gain command');
  }
  if (opts.statsSinceExplicit && opts.mode !== 'stats') {
    // --since is a stats|gain option: reject it with any other mode, help included, so a typo
    // never looks accepted. The value itself was already validated where the flag was read.
    const target = opts.mode === 'version'
      ? '--version'
      : (opts.mode === 'help' ? '--help'
        : (opts.mode === 'help-all' ? '--help-all' : (opts.mode ? `--${opts.mode}` : 'another command')));
    throw new Error(`--since requires the stats|gain command (cannot be combined with ${target})`);
  }

  if (opts.mode === 'version' || opts.mode === 'help' || opts.mode === 'help-all') {
    return opts;
  }

  if (opts.redactPatterns.length > 0) {
    try {
      opts.redactPatterns = parseRedactPatterns(opts.redactPatterns);
    } catch (e) {
      throw new Error(`--redact-pattern is not valid: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  validatePolicyConfig({ policy: opts.policy, allowDestructive: opts.allowDestructive });

  if (opts.recipeGrep !== null && opts.recipeName !== 'wrap') {
    throw new Error('--grep requires the wrap subcommand');
  }
  if (opts.recipeThresholdBytes !== null && opts.recipeName !== 'wrap') {
    throw new Error('--threshold requires the wrap subcommand');
  }
  if (opts.recipePreset !== null) {
    if (opts.recipeName !== 'wrap') throw new Error('--preset requires the wrap subcommand');
    const packPresets = opts.externalPacks?.wrapPresets ?? null;
    if (opts.recipePreset !== 'auto' && !resolveWrapPreset(opts.recipePreset, packPresets)) {
      const known = ['auto', ...Object.keys(WRAP_PRESETS), ...Object.keys(packPresets ?? {})];
      throw new Error(`unknown wrap preset: ${opts.recipePreset} (known: ${known.join(', ')})`);
    }
  }
  if (opts.recipeHeadLines !== null && opts.recipeName !== 'wrap') {
    throw new Error('--head requires the wrap subcommand');
  }
  if (opts.recipeTailLines !== null && opts.recipeName !== 'wrap') {
    throw new Error('--tail requires the wrap subcommand');
  }
  if (opts.recipeMaxLineChars !== null && opts.recipeName !== 'wrap') {
    throw new Error('--max-line-chars requires the wrap subcommand');
  }

  if (opts.setupAgents !== null && opts.mode !== 'setup' && opts.mode !== 'init' && opts.mode !== 'agents-rule' && opts.mode !== 'migrate') {
    throw new Error('--agents requires --setup');
  }
  if (opts.setupTarget !== null && opts.mode !== 'setup' && opts.mode !== 'init') {
    throw new Error('--target requires --setup');
  }
  if (opts.guardsOnly && opts.mode !== 'setup') {
    throw new Error('--guards-only requires --setup');
  }
  if (opts.directNodeExplicit && opts.mode !== 'setup' && opts.mode !== 'init') {
    throw new Error('--direct-node / --no-direct-node requires --setup');
  }
  if (opts.dir !== null && opts.mode !== 'setup' && opts.mode !== 'init' && opts.mode !== 'install-skill') {
    throw new Error('--dir requires --setup or --install-skill');
  }
  if (opts.json && opts.mode !== 'init' && opts.mode !== 'stats' && opts.mode !== 'spill-search' && opts.mode !== 'digest' && opts.mode !== 'daemon' && opts.mode !== 'migrate' && opts.mode !== 'estimate-cost') {
    throw new Error('--json is only supported with init, stats, spill.search, digest, daemon, migrate, and --estimate-cost');
  }
  if ((opts.spillSearchName !== null || opts.spillSearchPath !== null) && opts.mode !== 'spill-search') {
    throw new Error('--name / --path require spill.search');
  }

  if (opts.slim && opts.mode !== 'print-skill') {
    throw new Error('--slim requires --print-skill');
  }
  if (opts.rawSchemas && opts.mode !== 'list-tools') {
    throw new Error('--raw-schemas requires --list-tools');
  }
  if (opts.listLimit !== null && opts.mode !== 'list-tools' && opts.mode !== 'spill-search') {
    throw new Error('--limit requires --list-tools or spill.search');
  }
  if (opts.hasListOffsetFlag && opts.mode !== 'list-tools' && opts.mode !== 'spill-search') {
    throw new Error('--offset requires --list-tools or spill.search');
  }
  if (opts.hasListFilterFlag && opts.mode !== 'list-tools') {
    throw new Error('--filter requires --list-tools');
  }
  if (opts.listAll && opts.mode !== 'list-tools') {
    throw new Error('--all requires --list-tools');
  }
  if (opts.listAll && opts.listLimit !== null) {
    throw new Error('--all cannot be combined with --limit');
  }
  if (opts.format !== 'auto' && !['recipe', 'code', 'stdin', 'body-file', 'file', 'help', 'help-all', 'version', null].includes(opts.mode)) {
    throw new Error('--format is only supported for programs and recipes');
  }
  if (opts.argsFile !== null && opts.mode !== null && !['file', 'body-file', 'code', 'stdin'].includes(opts.mode)) {
    throw new Error('--args-file requires a program (<program.mjs>, --body-file <file>, --code/-e, or -/--stdin)');
  }
  if (opts.compactExplicit && opts.mode !== null && !['file', 'body-file', 'code', 'stdin', 'doctor'].includes(opts.mode)) {
    throw new Error(`--compact cannot be combined with --${opts.mode} (requires --doctor or a program: <program.mjs>, --body-file <file>, --code/-e, or -/--stdin)`);
  }
  if (opts.compactExplicit && opts.validate) {
    throw new Error('--compact cannot be combined with --validate / --dry-run');
  }
  if (opts.preset !== null && opts.mode !== null && !['file', 'body-file', 'code', 'stdin'].includes(opts.mode)) {
    throw new Error(`--preset cannot be combined with --${opts.mode} (requires a program: <program.mjs>, --body-file <file>, --code/-e, or -/--stdin)`);
  }
  if (opts.preset !== null && opts.validate) {
    throw new Error('--preset cannot be combined with --validate / --dry-run');
  }
  if (opts.fullExplicit && opts.mode !== null && !['file', 'body-file', 'code', 'stdin', 'serve-mcp'].includes(opts.mode)) {
    throw new Error(`--full cannot be combined with --${opts.mode} (requires a program or --serve-mcp)`);
  }
  if (opts.fullExplicit && opts.validate) {
    throw new Error('--full cannot be combined with --validate / --dry-run');
  }
  if (opts.replayStore !== null && opts.mode !== 'execute-plan') {
    throw new Error('--replay-store requires --execute-plan');
  }
  if (opts.mode === 'print-profile') {
    if (positional.length > 0) {
      throw new Error('--print-profile takes at most one profile name');
    }
    return opts;
  }
  if (opts.auditVerifyFile !== null && opts.mode !== 'verify-audit') {
    throw new Error('verify-audit cannot be combined with other modes');
  }
  if (opts.mode === 'verify-audit') {
    if (opts.validate) {
      throw new Error('--validate / --dry-run cannot be combined with verify-audit');
    }
    if (opts.allowTools !== null) {
      throw new Error('--allow-tools cannot be combined with verify-audit');
    }
    if (opts.code !== null || opts.programPath !== null) {
      throw new Error('verify-audit cannot be combined with a program');
    }
    if (opts.http || opts.httpHost !== null || opts.httpPort !== null || opts.allowRemote) {
      throw new Error('--host / --port / --allow-remote require --http (or --serve-mcp --http)');
    }
    if (positional.length > 0) {
      throw new Error('verify-audit does not take extra positional arguments');
    }
    return opts;
  }
  if (opts.mode === 'verify-plan' || opts.mode === 'execute-plan') {
    if (opts.validate) {
      throw new Error(`--validate / --dry-run cannot be combined with --${opts.mode}`);
    }
    if (opts.allowTools !== null) {
      throw new Error(`--allow-tools cannot be combined with --${opts.mode} (use --deny-tools / --deny-servers)`);
    }
    if (positional.length > 0) {
      throw new Error(`--${opts.mode} does not take positional arguments`);
    }
    return opts;
  }
  if (opts.mode === 'print-skill') {
    if (positional.length > 0) {
      throw new Error(`--print-skill takes at most one target (${Object.keys(SKILL_FILES).join(', ')}, generic)`);
    }
    if (opts.skillTarget !== 'generic' && !Object.hasOwn(SKILL_FILES, opts.skillTarget)) {
      throw new Error(`unknown --print-skill target: ${opts.skillTarget} (supported: ${Object.keys(SKILL_FILES).join(', ')}, generic)`);
    }
    return opts;
  }

  if (opts.hookTarget !== null && opts.mode !== 'print-hook' && opts.mode !== 'hook-eval') {
    throw new Error('--print-hook / --hook-eval cannot be combined with execution, setup, or server flags');
  }
  if (opts.hookEnforce && opts.mode !== 'print-hook') {
    throw new Error('--enforce can only be used with --print-hook');
  }
  if (opts.hookEnforceMode !== null && opts.mode !== 'print-hook' && opts.mode !== 'hook-eval' && opts.mode !== 'init') {
    throw new Error('--enforce-mode can only be used with --print-hook --enforce or --hook-eval');
  }
  if (opts.hookEnforceMode !== null && !VALID_ENFORCE_MODES.includes(opts.hookEnforceMode)) {
    throw new Error(`unknown --enforce-mode: ${opts.hookEnforceMode} (supported: ${VALID_ENFORCE_MODES.join(', ')})`);
  }
  if (opts.hookNoEnforce && opts.mode !== 'init') {
    throw new Error('--no-enforce can only be used with init');
  }
  if (opts.hookNoEnforce && opts.hookEnforceMode !== null) {
    throw new Error('--no-enforce cannot be combined with --enforce-mode (--no-enforce installs the advisory-only hook)');
  }

  if (opts.mode === 'hook-eval') {
    if (positional.length > 0) {
      throw new Error(`--hook-eval takes one target (${ENFORCE_HOOK_TARGETS.join(', ')})`);
    }
    if (!ENFORCE_HOOK_TARGETS.includes(opts.hookTarget)) {
      throw new Error(`unknown --hook-eval target: ${opts.hookTarget} (supported: ${ENFORCE_HOOK_TARGETS.join(', ')})`);
    }
    if (
      opts.validate ||
      opts.force ||
      opts.skillPath ||
      opts.http ||
      opts.httpHost !== null ||
      opts.httpPort !== null ||
      opts.allowRemote ||
      opts.hasCliMcpConfig ||
      opts.hasCliCatalogLimit ||
      opts.hasCliCallTraceLimit ||
      opts.hasCliPlugins ||
      opts.policy !== 'default' ||
      opts.allowTools !== null ||
      opts.denyTools !== null
    ) {
      throw new Error('--hook-eval cannot be combined with execution, setup, or server flags');
    }
    return opts;
  }

  if (opts.mode === 'print-hook') {
    if (positional.length > 0) {
      throw new Error(`--print-hook takes one target (${VALID_HOOK_TARGETS.join(', ')})`);
    }
    if (!VALID_HOOK_TARGETS.includes(opts.hookTarget)) {
      throw new Error(`unknown --print-hook target: ${opts.hookTarget} (supported: ${VALID_HOOK_TARGETS.join(', ')})`);
    }
    if (opts.hookEnforceMode !== null && !opts.hookEnforce) {
      throw new Error('--enforce-mode requires --enforce when used with --print-hook');
    }
    if (opts.hookEnforce && !ENFORCE_HOOK_TARGETS.includes(opts.hookTarget)) {
      throw new Error(`--enforce is only supported for: ${ENFORCE_HOOK_TARGETS.join(', ')}`);
    }
    if (
      opts.validate ||
      opts.force ||
      opts.skillPath ||
      opts.http ||
      opts.httpHost !== null ||
      opts.httpPort !== null ||
      opts.allowRemote ||
      opts.hasCliMcpConfig ||
      opts.hasCliCatalogLimit ||
      opts.hasCliCallTraceLimit ||
      opts.hasCliPlugins ||
      opts.policy !== 'default' ||
      opts.allowTools !== null ||
      opts.denyTools !== null
    ) {
      throw new Error('--print-hook cannot be combined with execution, setup, or server flags');
    }
    return opts;
  }

  if (opts.mode === 'doctor') {
    if (opts.validate) {
      throw new Error('--validate / --dry-run cannot be combined with --doctor');
    }
    if (positional.length > 0) {
      throw new Error('--doctor does not take positional arguments');
    }
    return opts;
  }

  if (opts.mode === 'install-skill') {
    if (opts.validate) {
      throw new Error('--validate / --dry-run cannot be combined with --install-skill');
    }
    if (positional.length > 0) {
      throw new Error(`--install-skill takes one target (all, generic, ${Object.keys(SKILL_FILES).join(', ')})`);
    }
    if (opts.skillTarget !== 'all' && opts.skillTarget !== 'generic' && !Object.hasOwn(SKILL_FILES, opts.skillTarget)) {
      throw new Error(`unknown --install-skill target: ${opts.skillTarget} (supported: all, generic, ${Object.keys(SKILL_FILES).join(', ')})`);
    }
    if (opts.skillPath && opts.dir) {
      throw new Error('--skill-path and --dir cannot be combined');
    }
    if (opts.skillTarget === 'all' && opts.skillPath) {
      throw new Error('--install-skill all cannot be combined with --skill-path');
    }
    if (opts.skillTarget === 'all' && opts.dir) {
      throw new Error('--install-skill all cannot be combined with --dir');
    }
    if ((opts.skillTarget === 'default' || opts.skillTarget === 'generic') && !opts.skillPath && !opts.dir) {
      throw new Error(`--install-skill ${opts.skillTarget} requires --dir <dir> or --skill-path <file> (known default targets: commandcode, antigravity, pig, muse)`);
    }
    return opts;
  }

  if (opts.mode === 'init') {
    if (positional.length > 0) {
      throw new Error('init does not take positional arguments');
    }
    if (opts.skillPath) {
      throw new Error('--skill-path cannot be combined with init (use --install-skill for skill files)');
    }
    if (opts.setupTarget !== null && opts.setupAgents !== null) {
      throw new Error('--target and --agents cannot be combined');
    }
    if (opts.setupTarget !== null) {
      opts.setupAgents = opts.setupTarget;
    }
    if (opts.httpHost !== null || opts.httpPort !== null || opts.allowRemote) {
      throw new Error('--host / --port / --allow-remote require --http (or --serve-mcp --http), not init');
    }
    return opts;
  }

  if (opts.mode === 'setup') {
    if (positional.length > 0) {
      throw new Error('--setup does not take positional arguments');
    }
    if (opts.skillPath) {
      throw new Error('--skill-path cannot be combined with --setup (use --install-skill for skill files)');
    }
    if (opts.setupTarget !== null && opts.setupAgents !== null) {
      throw new Error('--target and --agents cannot be combined');
    }
    if (opts.setupTarget !== null) {
      opts.setupAgents = opts.setupTarget;
    }
    // These flags belong to --http / --serve-mcp; accepting them here would ignore them silently.
    if (opts.httpHost !== null || opts.httpPort !== null || opts.allowRemote) {
      throw new Error('--host / --port / --allow-remote require --http (or --serve-mcp --http), not --setup');
    }
    return opts;
  }

  if (opts.mode === 'spill-search') {
    if (positional.length === 0 || positional[0].trim() === '') {
      throw new Error('spill.search requires a non-empty query argument');
    }
    if (positional.length > 1) {
      throw new Error('spill.search takes a single query argument (quote multi-word queries)');
    }
    if (opts.spillSearchName !== null && opts.spillSearchPath !== null) {
      throw new Error('spill.search: pass either --name or --path, not both');
    }
    if (opts.httpHost !== null || opts.httpPort !== null || opts.allowRemote) {
      throw new Error('--host / --port / --allow-remote require --http (or --serve-mcp --http), not spill.search');
    }
    if (opts.hasCliMcpConfig || opts.mcpSpecs.length > 0) {
      throw new Error('--mcp-config / --mcp cannot be combined with spill.search');
    }
    if (opts.policy !== 'default') {
      throw new Error('--policy cannot be combined with spill.search');
    }
    // Inherited CODEMODE_SANDBOX only affects program execution, not the read-only search;
    // reject just an explicit --sandbox flag passed alongside spill.search.
    if (opts.sandboxExplicit) {
      throw new Error('--sandbox cannot be combined with spill.search');
    }
    if (opts.auditLog !== null) {
      throw new Error('--audit-log cannot be combined with spill.search');
    }
    if (opts.alwaysSpill) {
      throw new Error('--always-spill cannot be combined with spill.search');
    }
    if (opts.spillIndex) {
      throw new Error('--spill-index cannot be combined with spill.search');
    }
    // --spill-dir is honored: it is passed to resolveOutDirConfig below.
    if (opts.cacheTtlMs > 0 || opts.noCache) {
      throw new Error('--cache / --no-cache cannot be combined with spill.search');
    }
    if (opts.allowTools !== null || opts.denyTools !== null || opts.denyServers !== null) {
      throw new Error('--allow-tools / --deny-tools / --deny-servers cannot be combined with spill.search');
    }
    if (opts.compactExplicit || opts.fullExplicit) {
      throw new Error('--compact / --full cannot be combined with spill.search');
    }
    if (opts.validate) {
      // --validate and --dry-run both set opts.validate (see flag parsing above).
      throw new Error('--validate / --dry-run cannot be combined with spill.search');
    }
    opts.spillSearchQuery = positional[0];
    return opts;
  }

  if (opts.mode === 'digest') {
    if (positional.length === 0 || positional[0].trim() === '') {
      throw new Error('digest requires a file path argument');
    }
    if (positional.length > 1) {
      throw new Error('digest takes a single file path argument');
    }
    if (opts.httpHost !== null || opts.httpPort !== null || opts.allowRemote) {
      throw new Error('--host / --port / --allow-remote require --http (or --serve-mcp --http), not digest');
    }
    if (opts.hasCliMcpConfig || opts.mcpSpecs.length > 0) {
      throw new Error('--mcp-config / --mcp cannot be combined with digest');
    }
    if (opts.policy !== 'default') {
      throw new Error('--policy cannot be combined with digest');
    }
    if (opts.sandboxExplicit) {
      throw new Error('--sandbox cannot be combined with digest');
    }
    if (opts.auditLog !== null) {
      throw new Error('--audit-log cannot be combined with digest');
    }
    if (opts.alwaysSpill) {
      throw new Error('--always-spill cannot be combined with digest');
    }
    if (opts.spillIndex) {
      throw new Error('--spill-index cannot be combined with digest');
    }
    if (opts.cacheTtlMs > 0 || opts.noCache) {
      throw new Error('--cache / --no-cache cannot be combined with digest');
    }
    if (opts.allowTools !== null || opts.denyTools !== null || opts.denyServers !== null) {
      throw new Error('--allow-tools / --deny-tools / --deny-servers cannot be combined with digest');
    }
    if (opts.compactExplicit || opts.fullExplicit) {
      throw new Error('--compact / --full cannot be combined with digest');
    }
    if (opts.validate) {
      // --validate and --dry-run both set opts.validate (see flag parsing above).
      throw new Error('--validate / --dry-run cannot be combined with digest');
    }
    opts.digestFile = positional[0];
    return opts;
  }

  if (opts.mode === 'daemon') {
    if (positional.length === 0) throw new Error('daemon requires an action: start, stop, or status');
    if (positional.length > 1) throw new Error('daemon takes a single action argument');
    const action = positional[0];
    if (action !== 'start' && action !== 'stop' && action !== 'status' && action !== 'serve') {
      throw new Error(`unknown daemon action: ${action} (expected start, stop, or status)`);
    }
    if (opts.daemonForward) throw new Error('--daemon cannot be combined with the daemon subcommand');
    opts.daemonAction = action;
    return opts;
  }

  if (opts.mode === 'migrate') {
    if (positional.length > 0) {
      throw new Error('migrate does not take positional arguments');
    }
    if (!opts.migrateAction) {
      throw new Error('migrate requires --absorb-mcps or --restore');
    }
    if (opts.migrateApply && opts.validate) {
      throw new Error('--apply cannot be combined with --dry-run');
    }
    return opts;
  }

  if (opts.mode === 'estimate-cost') {
    if (positional.length > 0) {
      throw new Error('--estimate-cost does not take extra positional arguments');
    }
    return opts;
  }

  if (opts.mode === 'stats') {
    if (positional.length > 0) {
      throw new Error('stats does not take positional arguments');
    }
    if (opts.httpHost !== null || opts.httpPort !== null || opts.allowRemote) {
      throw new Error('--host / --port / --allow-remote require --http (or --serve-mcp --http), not stats');
    }
    if (opts.hasCliMcpConfig || opts.mcpSpecs.length > 0) {
      throw new Error('--mcp-config / --mcp cannot be combined with stats');
    }
    if (opts.policy !== 'default') {
      throw new Error('--policy cannot be combined with stats');
    }
    // Inherited CODEMODE_SANDBOX only affects program execution, not the read-only stats report;
    // reject just an explicit --sandbox flag passed alongside stats.
    if (opts.sandboxExplicit) {
      throw new Error('--sandbox cannot be combined with stats');
    }
    if (opts.hookEnforceMode !== null) {
      throw new Error('--enforce-mode can only be used with --print-hook --enforce or --hook-eval');
    }
    if (opts.auditLog !== null && !opts.statsFailures) {
      throw new Error('--audit-log cannot be combined with stats');
    }
    if (opts.replayStore !== null) {
      throw new Error('--replay-store cannot be combined with stats');
    }
    if (opts.skillPath) {
      throw new Error('--skill-path cannot be combined with stats');
    }
    if (opts.skillsPolicyExplicit) {
      throw new Error('--skills cannot be combined with stats');
    }
    if (opts.hasCliCatalogLimit) {
      throw new Error('--catalog-limit cannot be combined with stats');
    }
    if (opts.directNodeExplicit) {
      throw new Error('--direct-node / --no-direct-node cannot be combined with stats');
    }
    if (opts.force) {
      throw new Error('--force cannot be combined with stats');
    }
    if (opts.preset !== null) {
      throw new Error('--preset cannot be combined with stats');
    }
    if (opts.fullExplicit) {
      throw new Error('--full cannot be combined with stats');
    }
    if (opts.alwaysSpill) {
      throw new Error('--always-spill cannot be combined with stats');
    }
    if (opts.cacheTtlMs > 0 || opts.noCache) {
      throw new Error('--cache / --no-cache cannot be combined with stats');
    }
    if (opts.hasCliPlugins) {
      throw new Error('--plugins cannot be combined with stats');
    }
    if (opts.allowTools !== null || opts.denyTools !== null || opts.denyServers !== null) {
      throw new Error('--allow-tools / --deny-tools / --deny-servers cannot be combined with stats');
    }
    if (opts.hasCliCallTraceLimit) {
      throw new Error('--call-trace-limit cannot be combined with stats');
    }
    if (opts.spillDir !== null) {
      throw new Error('--spill-dir cannot be combined with stats');
    }
    if (opts.maxToolCalls !== undefined || opts.maxUpstreamBytes !== undefined || opts.maxInflight !== undefined || opts.subcallTimeoutMs !== undefined) {
      throw new Error('quota flags cannot be combined with stats');
    }
    if (opts.compactExplicit) {
      throw new Error('--compact cannot be combined with stats');
    }
    if (opts.validate) {
      throw new Error('--validate / --dry-run cannot be combined with stats');
    }
    return opts;
  }

  if (opts.mode !== 'serve-mcp' && (opts.httpHost !== null || opts.httpPort !== null || opts.allowRemote || opts.httpToken !== null || opts.httpLock !== null)) {
    throw new Error('--host / --port / --allow-remote / --http-token / --http-lock require --http (or --serve-mcp --http)');
  }
  if (opts.mode !== 'list-tools' && opts.sandbox === 'quickjs' && opts.plugins.length > 0 && !opts.allowCliPlugins) {
    throw new Error(
      `--sandbox quickjs disables host CLI plugins (${opts.plugins.join(', ')}) by default; pass --allow-cli-plugins to opt in explicitly`,
    );
  }
  const externalNames = Array.isArray(opts.externalPlugins)
    ? opts.externalPlugins.map((p) => p?.name).filter(Boolean)
    : [];
  const externalPluginLabels = externalNames.length > 0
    ? externalNames
    : (Array.isArray(opts.pluginDirs) ? opts.pluginDirs : []);
  if (opts.sandbox === 'quickjs' && externalPluginLabels.length > 0 && !opts.allowCliPlugins) {
    throw new Error(
      `--sandbox quickjs disables external host plugins (${externalPluginLabels.join(', ')}) by default; pass --allow-cli-plugins to opt in explicitly`,
    );
  }
  if (opts.mode === 'serve-mcp') {
    if (!opts.http && (opts.httpHost !== null || opts.httpPort !== null || opts.allowRemote || opts.httpToken !== null || opts.httpLock !== null)) {
      throw new Error('--host / --port / --allow-remote / --http-token / --http-lock require --http');
    }
    if (opts.httpToken === null && typeof env.CODEMODE_HTTP_TOKEN === 'string' && env.CODEMODE_HTTP_TOKEN.length > 0) {
      opts.httpToken = env.CODEMODE_HTTP_TOKEN;
    }
    if (opts.validate) {
      throw new Error('--validate / --dry-run cannot be combined with --serve-mcp');
    }
    if (!hasCliCatalogLimit && hasEnvCatalogLimit) {
      opts.catalogLimit = parseCatalogLimit(rawEnvCatalogLimit, 'CODEMODE_CATALOG_LIMIT');
    }
    if (positional.length > 0) {
      throw new Error('--serve-mcp does not take a program argument');
    }
    return opts;
  }

  if (opts.mode === 'list-tools') {
    if (opts.validate) {
      throw new Error('--validate / --dry-run cannot be combined with --list-tools');
    }
    if (positional.length > 0) {
      if (opts.listFilter !== null) {
        throw new Error('--filter cannot be combined with a positional --list-tools filter');
      }
      opts.listFilter = positional[0];
    }
    return opts;
  }

  if (opts.mode === 'agents-rule') {
    if (opts.agentsRuleGlobal && opts.agentsRulePath !== null) {
      throw new Error('--global cannot be combined with an explicit --agents-rule <path>');
    }
    if (!opts.agentsRuleGlobal && opts.setupAgents !== null) {
      throw new Error('--agents with --agents-rule requires --global');
    }
    return opts;
  }

  if (opts.agentsRuleGlobal) {
    throw new Error('--global is only supported with --agents-rule');
  }

  if (opts.validate && opts.mode !== 'recipe' && !['file', 'body-file', 'code', 'stdin'].includes(opts.mode) && positional.length === 0) {
    throw new Error('--validate / --dry-run requires a program (<program.mjs>, --body-file <file>, --code/-e, or -/--stdin)');
  }

  if (opts.mode === 'body-file') {
    if (positional.length > 0) opts.argsJson = positional[0];
    if (opts.argsFile !== null && opts.argsJson !== undefined) {
      throw new Error('--args-file cannot be combined with positional jsonArgs');
    }
    if (opts.policy === 'readonly' && !opts.fullExplicit) opts.compact = true;
    return opts;
  }

  if (opts.mode === 'code') {
    if (typeof opts.code !== 'string' || opts.code.trim() === '') {
      throw new Error('--code / -e requires a non-empty code string (on Windows, npm .cmd shims truncate multiline -e; pipe via stdin with "-" instead)');
    }
    if (positional.length > 0) opts.argsJson = positional[0];
    if (opts.argsFile !== null && opts.argsJson !== undefined) {
      throw new Error('--args-file cannot be combined with positional jsonArgs');
    }
    if (opts.policy === 'readonly' && !opts.fullExplicit) opts.compact = true;
    return opts;
  }

  if (opts.mode === 'stdin') {
    if (positional.length > 0) opts.argsJson = positional[0];
    if (opts.argsFile !== null && opts.argsJson !== undefined) {
      throw new Error('--args-file cannot be combined with positional jsonArgs');
    }
    if (opts.policy === 'readonly' && !opts.fullExplicit) opts.compact = true;
    return opts;
  }

  if (opts.mode !== 'recipe' && opts.recipeMaxItems !== null) {
    throw new Error('--max-items requires a recipe (test, build, gh-prs, gh-ci, mcp-batch, wrap)');
  }

  if (opts.mode === 'recipe') {
    opts.recipeOperands = positional;
    if ((opts.recipeName === 'test' || opts.recipeName === 'build' || opts.recipeName === 'wrap') && opts.recipeOperands.length > 0) {
      throw new Error(`${opts.recipeName} takes its command after "--" (for example: mcp-code-mode ${opts.recipeName} -- npm test; in Windows PowerShell the npm .ps1 shim swallows a bare "--": quote it (mcp-code-mode ${opts.recipeName} '--' npm test) or use mcp-code-mode.cmd)`);
    }
    if (opts.recipeName === 'wrap' && opts.recipeGrep !== null) {
      compileWrapGrep(opts.recipeGrep);
    }
    if (opts.compactExplicit) {
      throw new Error(`--compact cannot be combined with the ${opts.recipeName} recipe (the recipe summary is already compact)`);
    }
    // Validation-only flags never execute work: reject them for recipes instead of dispatching.
    if (opts.validate) {
      throw new Error(`--validate / --dry-run cannot be combined with the ${opts.recipeName} recipe`);
    }
    return opts;
  }

  if (positional.length > 0) {
    opts.mode = 'file';
    opts.programPath = positional[0];
    opts.argsJson = positional[1];
    if (opts.argsFile !== null && opts.argsJson !== undefined) {
      throw new Error('--args-file cannot be combined with positional jsonArgs');
    }
    if (opts.policy === 'readonly' && !opts.fullExplicit) opts.compact = true;
  } else if (opts.argsFile !== null) {
    throw new Error('--args-file requires a program (<program.mjs>, --body-file <file>, --code/-e, or -/--stdin)');
  } else if (opts.compactExplicit) {
    throw new Error('--compact requires a program (<program.mjs>, --body-file <file>, --code/-e, or -/--stdin)');
  } else if (opts.preset !== null) {
    throw new Error('--preset requires a program (<program.mjs>, --body-file <file>, --code/-e, or -/--stdin)');
  } else if (opts.fullExplicit) {
    throw new Error('--full requires a program (<program.mjs>, --body-file <file>, --code/-e, or -/--stdin) or --serve-mcp');
  }

  return opts;
}

function parsePositiveIntFlag(flag, raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${flag} requires a positive integer, got: ${raw}`);
  }
  return n;
}

function parseNonNegativeIntFlag(flag, raw) {
  const s = String(raw ?? '').trim();
  if (!/^(0|[1-9]\d*)$/.test(s)) {
    throw new Error(`${flag} requires a non-negative integer, got: ${raw}`);
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n)) {
    throw new Error(`${flag} requires a non-negative integer, got: ${raw}`);
  }
  return n;
}

function parseBoundedIntFlag(flag, raw, { min, max }) {
  const s = String(raw ?? '').trim();
  if (!/^(0|[1-9]\d*)$/.test(s)) {
    throw new Error(`${flag} requires an integer between ${min} and ${max}, got: ${raw}`);
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${flag} requires an integer between ${min} and ${max}, got: ${raw}`);
  }
  return n;
}

function readArgsFile(filePath, maxBytes = parseMaxStdinBytes()) {
  const fullPath = resolve(filePath);
  let fd;
  try {
    fd = openSync(fullPath, 'r');
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`--args-file must be a regular file: ${filePath}`);
    }
    if (st.size > maxBytes) {
      throw new Error(`--args-file exceeds limit of ${maxBytes} bytes`);
    }
    const chunks = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, Math.max(1024, maxBytes + 1));
    const buf = Buffer.allocUnsafe(chunkSize);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) {
        throw new Error(`--args-file exceeds limit of ${maxBytes} bytes`);
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const raw = Buffer.concat(chunks, total).toString('utf8').replace(/^\uFEFF/, '');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`invalid JSON in --args-file: ${filePath}`);
    }
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed };
  } catch (e) {
    if (e instanceof Error && (e.message.startsWith('--args-file ') || e.message.startsWith('invalid JSON in --args-file'))) {
      throw e;
    }
    throw new Error(`cannot read --args-file "${filePath}": ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function loadCliArgs(opts) {
  if (opts.argsFile !== null) {
    return readArgsFile(opts.argsFile);
  }
  if (opts.argsJson !== undefined) {
    try {
      const parsed = JSON.parse(opts.argsJson);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed };
    } catch {
      throw new Error('invalid jsonArgs (pass valid JSON; in Windows PowerShell quote the recipe separator: mcp-code-mode wrap \'--\' node x.mjs)');
    }
  }
  return {};
}

async function readStdin(maxBytes = parseMaxStdinBytes()) {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > maxBytes) {
      throw new Error(`stdin exceeds limit of ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function isDirectCliRun(argv1 = process.argv[1], moduleUrl = import.meta.url) {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return pathToFileURL(resolve(argv1)).href === moduleUrl;
  }
}

const HELP_TOPICS = Object.freeze({
  'verify-audit': Object.freeze([
    '  mcp-code-mode verify-audit <file> [--summary] [--check-profile <name>] [--redact=on|off] | mcp-code-mode --verify-audit <file> [--summary] [--check-profile <name>] [--redact=on|off]',
    '      Verifies NDJSON audit log schema, per-receipt HMAC (receiptMac), and per-run callId completeness offline using MCP_AUDIT_HMAC_KEY (and optional comma-separated MCP_AUDIT_HMAC_KEYS for key rotation). Pass --summary for per-status/server/budget counters, and --check-profile <name> to enforce profile budgets. Exit codes: 0 verified, 1 tampered/invalid/non-compliant log, 2 missing key or bad CLI usage.',
  ]),
  digest: Object.freeze([
    '  mcp-code-mode digest <file>',
    '      Heuristic source digest of one file: exports, top-level signatures, approximate cyclomatic complexity and the line ranges worth reading, in one JSON envelope (envelope: "json") of at most 4096 serialized UTF-8 bytes (DIGEST_DEFAULT_MAX_BYTES); entries that do not fit are dropped blocks -> signatures -> exports and counted in omitted. Language comes from the extension (javascript, python, go, rust); anything else degrades to language: "text" with only TODO/FIXME/HACK/XXX markers. It is a line scanner, not a parser: comments and string literals are masked before complexity is counted, so the numbers are approximate. Files larger than 2 MiB are read up to that limit and marked truncated: true. Errors (missing argument, unreadable file, flags of other subcommands) exit 2 with a [codemode] line on stderr and nothing on stdout; --json is accepted as an explicit no-op because stdout is always one JSON envelope.',
  ]),
  daemon: Object.freeze([
    '  mcp-code-mode daemon start|stop|status [--daemon-socket <path>] [--daemon-idle-ms <n>]',
    '      Optional local daemon (Unix socket, Windows named pipe) that reuses one warm server process and loaded module graph for forwarded CLI invocations (each CLI call still starts a short-lived Node client process and imports the CLI before forwarding). start spawns it detached and waits until the socket accepts; stop asks it to shut down and verifies it stopped; status prints one JSON line with pid, version, socket, jobs, queue and idleMs. The socket directory is 0700, the socket 0600 and every request carries a random token stored in a per-endpoint daemon-<hash>.token (0600) beside it; on Windows the token file DACL is restricted to the current user via icacls, which does not by itself protect pre-existing permissive directories or named pipes. One job runs at a time (FIFO, up to 16 waiting) because the program executor swaps process.stdout/exit; each request env is capped at 128 KiB and a stalled connection is destroyed after 30 s. It exits after --daemon-idle-ms of inactivity (default 300000, 0 disables) and removes its socket and token. Path precedence: --daemon-socket > CODEMODE_DAEMON_SOCKET > <tmpdir>/mcp-code-mode-daemon-<uid|user>/daemon.sock. Exit codes: status and stop exit 1 when no daemon answers; --daemon and usage errors exit 2. A forwarded job that swallows every exception can also swallow the process.exit signal the daemon uses, and jobs must not leave pending timers/handles behind.',
    '  mcp-code-mode --daemon <args...>',
    '      Forwards the same invocation to the running daemon and prints its stdout, stderr and exit code byte for byte. It never auto-starts a daemon: without one it exits 2 naming daemon start. daemon, --serve-mcp, --http, hook-eval, print-hook, init, setup, migrate, install-skill, stdin program modes (- / --stdin), and --plugin-dir / CODEMODE_PLUGIN_DIR / MCP_CODE_MODE_PLUGIN_DIRS are refused (DAEMON_FORWARD_REJECTED).',
  ]),
  'spill-search': Object.freeze([
    '  mcp-code-mode spill.search <query> [--limit <n>] [--offset <n>] [--name <file> | --path <file>] [--json]',
    '      Ranks spill lines by BM25 relevance (pure JS, deterministic, zero network; JSON schema { matches: [{ index, score, text, offset }], total, query }). Same containment as spill.read/spill.grep; also available in run_code as spill.search(query, { limit?, offset?, name?, path? }) and under --sandbox quickjs.',
  ]),
  init: Object.freeze([
    '  mcp-code-mode init [--agents <csv|all> | --target generic --dir <dir>] [--sandbox quickjs] [--mcp-config <file>] [--catalog-limit <n>] [--policy <default|readonly>] [--plugins <csv>] [--allow-tools <csv>] [--deny-tools <csv>] [--deny-servers <csv>] [--call-trace-limit <n>] [--direct-node | --no-direct-node] [--enforce-mode <deny|rewrite>] [--no-enforce] [--dry-run] [--force] [--json]',
    '      One command per host (claude, codex; gemini advisory only, no skill): writes the MCP entry, the slim skill to the --install-skill destination (claude/codex only), and merges the PreToolUse hook into the host settings JSON preserving unrelated keys (literal Bash matcher; CODEMODE_ENFORCE=0 bypasses).',
    '      claude/codex hooks install in rewrite mode by default (mcp-code-mode --hook-eval <host> --enforce-mode rewrite); pass --enforce-mode deny to block noisy commands instead, or --no-enforce for the advisory-only hook (informational message, no rewrite or deny; conflicts with --enforce-mode).',
    '      Runs the --doctor live hook probe and prints one summary line per host (<host>: mcp=<status> skill=<status> hook=<status> probe=<status>) plus init: ok|would require --force|failed (--dry-run reports would require --force when only --force-resolvable conflicts exist); --json prints only the report object.',
    '      --hook-eval runs through the fast entry (src/cli.mjs short-circuits it before the heavy CLI module graph), and host matchers see tool names only, so enforce keeps the literal Bash matcher. Cold Node start is not sub-50 ms.',
  ]),
  migrate: Object.freeze([
    '  mcp-code-mode migrate (--absorb-mcps | --restore <backup-id>) [--agents <csv|all>] [--keep-direct <csv>] [--upstreams-file <path>] [--backup-dir <dir>] [--apply | --dry-run] [--json]',
    '      Moves direct MCP server entries from detected agent configs into a shared upstreams file and wires codemode --serve-mcp --mcp-config <file> in their place (dry-run by default; pass --apply to write with backups, or --restore <backup-id> to revert).',
  ]),
});

function subcommandHelpText(topic) {
  const lines = HELP_TOPICS[topic];
  if (!lines) return usageShortText();
  return ['usage:', ...lines].join('\n');
}

function statsHelpText() {
  return [
    'usage: mcp-code-mode stats|gain [--json] [--since <epochMs|ISO>] [--failures] [--audit-log <file>]',
    '',
    'Prints the local savings summary for this workspace from the local telemetry store',
    '(zero network, no payloads): runs, collapsed calls, compact/spill/cache savings, and',
    'a token/USD estimate (bytes/4 tokens at $3/1M input tokens).',
    '',
    'options:',
    '  --json            Print the same report as canonical JSON (no decoration)',
    '  --since <epochMs|ISO>  Report only runs recorded at or after this moment (epoch milliseconds or ISO-8601)',
    '  --failures        Include aggregated sanitized failure diagnostics from telemetry/audit log',
    '  --audit-log <file>  Optional NDJSON audit log to include with --failures (no payloads read)',
    '  --no-telemetry    Show the disabled notice instead of reading the store',
    '  --help, -h        Show this help',
    '',
    'environment:',
    '  CODEMODE_NO_TELEMETRY=1 | CODEMODE_TELEMETRY=off   disable local telemetry',
    '  CODEMODE_TELEMETRY_DIR / CODEMODE_TELEMETRY_FILE   override the store location',
    '  CODEMODE_OUT_DIR                                    spill directory counted as live files',
    '',
    'notes:',
    '  When more than 500 spill files are present, live file/byte counts are tagged as a lower bound.',
    '  --since sums the bounded per-run ledger (last 500 runs): runs recorded before per-run timestamps',
    '  existed are not attributable to a window and show up as samples 0 with a note, never as NaN.',
    'exit codes: 0 ok | 2 CLI/config error',
  ].join('\n');
}

function usageShortText() {
  return [
    'usage:',
    '  mcp-code-mode -e <jsBody> [jsonArgs] [options]  Run JS (`-` stdin, `--body-file <file>`, `<program.mjs>`)',
    '  mcp-code-mode --list-tools [filter] [options]  List MCP + CLI signatures (paginated)',
    '  mcp-code-mode --serve-mcp [--catalog-limit 0] [...]  Run as stdio MCP proxy (5 static tools, ~1.9k tok, 0 spawns until use)',
    '  mcp-code-mode --serve-mcp --http [--port 8787] [...]  Streamable HTTP gateway (127.0.0.1)',
    '  mcp-code-mode --verify-plan <file> | --execute-plan <file> [--replay-store <dir>]  Verify/execute signed WritePlan',
    '  mcp-code-mode verify-audit <file> [--summary|--check-profile <p>]  Verify HMAC audit log',
    '  mcp-code-mode --setup [--agents <csv|all>] [--guards-only] [--dry-run]  Wire MCP (or guards only)',
    '  mcp-code-mode init [--agents <csv|all>] [--enforce-mode deny|rewrite] [--no-enforce]  MCP+skill+hook (rewrite default)',
    '  mcp-code-mode stats|gain [--json]  Local savings summary',
    '  mcp-code-mode spill.search <query> [options] [--json]  BM25-ranked spill search',
    '  mcp-code-mode digest <file>  Source digest',
    '  mcp-code-mode --install-skill <target|all> [--force]  Sync SKILL.md (antigravity, commandcode, pig, muse)',
    '  mcp-code-mode --doctor [--mcp-config <file>] [--compact]  Verify environment, node command, skill drift',
    ...recipeUsageLines(),
    '  mcp-code-mode --version|-v | --help|-h | --help-all',
    '',
    'key options:',
    '  --mcp-config <f> | --mcp "alias=cmd|url" | --plugins <csv> (gh,engram,moli,obscura) | --manifest <f> | --plugin-dir <d>',
    '  --always-spill | --spill-dir <d> | --compact | --full | --format <json|auto> | --preset read | --cache <d> [--cache-ttl <s>] | --no-cache',
    '  --policy <default|readonly> | --deny-tools|--deny-servers <csv> | --profile <ci-readonly|team-safe|audit-strict> | --print-profile',
    '  --sandbox <none|quickjs> | --audit-log <f> | --max-tool-calls <n> | --validate | --dry-run',
    '',
    'defaults: stdout is pure JSON; stderr carries [codemode] summary; secrets are redacted ([redacted]). Stats/gain print text unless --json.',
    'envelope: additive envelope: "json" on every JSON response (programs; recipes), "passthrough" for --format json wrap output; savings: { rawBytes, sentBytes, avoided } (UTF-8 bytes, only when avoided > 0) and top-level code/next on error envelopes for known runner codes.',
    'Run "mcp-code-mode --help-all" for all 50+ flags, guardrails, and runtime details.',
  ].join('\n');
}

function usageText() {
  return [
    'usage:',
    '  mcp-code-mode <program.mjs> [jsonArgs] [--args-file <file>] [--manifest <file>] [--mcp-config <file>] [--mcp "alias=cmd|url"] [--plugins <csv>] [--allow-tools <csv>] [--deny-tools <csv>] [--deny-servers <csv>] [--policy <default|readonly>] [--allow-destructive] [--call-trace-limit <n>] [--timeout-ms <n>] [--spill-dir <dir>] [--always-spill|--no-spill] [--compact] [--include-stack] [--cache <dir>] [--cache-ttl <s>] [--no-cache] [--audit-log <file>] [--audit-actor <id>] [--max-tool-calls <n>] [--max-upstream-bytes <n>] [--max-inflight <n>] [--subcall-timeout-ms <n>] [--validate|--dry-run]',
    '  mcp-code-mode --body-file <file> [jsonArgs] [--args-file <file>] [--manifest <file>] [--mcp-config <file>] [--mcp "alias=cmd|url"] [--plugins <csv>] [--allow-tools <csv>] [--deny-tools <csv>] [--deny-servers <csv>] [--policy <default|readonly>] [--allow-destructive] [--call-trace-limit <n>] [--timeout-ms <n>] [--spill-dir <dir>] [--always-spill|--no-spill] [--compact] [--include-stack] [--cache <dir>] [--cache-ttl <s>] [--no-cache] [--audit-log <file>] [--audit-actor <id>] [--max-tool-calls <n>] [--max-upstream-bytes <n>] [--max-inflight <n>] [--subcall-timeout-ms <n>] [--validate|--dry-run]',
    '  mcp-code-mode --code|-e <jsBody> [jsonArgs] [--args-file <file>] [--manifest <file>] [--mcp-config <file>] [--mcp "alias=cmd|url"] [--plugins <csv>] [--allow-tools <csv>] [--deny-tools <csv>] [--deny-servers <csv>] [--policy <default|readonly>] [--allow-destructive] [--call-trace-limit <n>] [--timeout-ms <n>] [--spill-dir <dir>] [--always-spill|--no-spill] [--compact] [--include-stack] [--cache <dir>] [--cache-ttl <s>] [--no-cache] [--audit-log <file>] [--audit-actor <id>] [--max-tool-calls <n>] [--max-upstream-bytes <n>] [--max-inflight <n>] [--subcall-timeout-ms <n>] [--validate|--dry-run]',
    '  mcp-code-mode -|--stdin [jsonArgs] [--args-file <file>] [--manifest <file>] [--mcp-config <file>] [--mcp "alias=cmd|url"] [--plugins <csv>] [--allow-tools <csv>] [--deny-tools <csv>] [--deny-servers <csv>] [--policy <default|readonly>] [--allow-destructive] [--call-trace-limit <n>] [--timeout-ms <n>] [--spill-dir <dir>] [--always-spill|--no-spill] [--compact] [--include-stack] [--cache <dir>] [--cache-ttl <s>] [--no-cache] [--audit-log <file>] [--audit-actor <id>] [--max-tool-calls <n>] [--max-upstream-bytes <n>] [--max-inflight <n>] [--subcall-timeout-ms <n>] [--validate|--dry-run]',
    '  mcp-code-mode --list-tools [filter] [--filter <str>] [--limit <n>] [--offset <n>] [--all] [--raw-schemas] [--manifest <file>] [--mcp-config <file>] [--mcp "alias=cmd|url"] [--plugins <csv>] [--allow-tools <csv>] [--deny-tools <csv>] [--deny-servers <csv>]',
    `      Paginates by default (up to ${DEFAULT_CLI_LIST_TOOLS_LIMIT} tools / ~32 KB when unfiltered; pass --filter, --limit/--offset, or --all). Omits raw upstream outputSchema by default in favor of compact TypeScript signature; pass --raw-schemas to include raw outputSchema.`,
    '  mcp-code-mode --serve-mcp [--mcp-config <file>] [--mcp "alias=cmd|url"] [--plugins <csv>] [--allow-tools <csv>] [--deny-tools <csv>] [--deny-servers <csv>] [--policy <default|readonly>] [--allow-destructive] [--call-trace-limit <n>] [--timeout-ms <n>] [--catalog-limit <n>] [--spill-dir <dir>] [--spill-index] [--always-spill|--no-spill] [--include-stack] [--cache <dir>] [--cache-ttl <s>] [--no-cache] [--audit-log <file>] [--audit-actor <id>] [--max-tool-calls <n>] [--max-upstream-bytes <n>] [--max-inflight <n>] [--subcall-timeout-ms <n>]',
    '      Pass --catalog-limit 0 for zero-skill mode (5 static tools, ~1.9k static schema tokens, 0 upstream spawns until first use).',
    '      A --serve-mcp entry with no --mcp-config/--mcp/--plugins/--manifest/--plugin-dir/MCP_CODE_MODE_PLUGIN_DIRS prints one [codemode] no upstreams configured line on stderr at startup (CODEMODE_QUIET=1 silences it); --doctor reports a flag-less entry as AGENT_NO_UPSTREAMS, while an --mcp-config file that declares no servers only produces the runtime line.',
    '  mcp-code-mode --verify-plan <file> [--redact=on|off]',
    '      Validates WritePlan schema, TTL, and HMAC signature offline (no upstream calls; uses MCP_AUDIT_HMAC_KEY).',
    ...HELP_TOPICS['verify-audit'],
    '  mcp-code-mode --execute-plan <file> [--mcp-config <file>] [--mcp "alias=cmd|url"] [--replay-store <dir>] [--policy <default|readonly>] [--allow-destructive] [--deny-tools <csv>] [--deny-servers <csv>] [--audit-log <file>] [--audit-actor <id>] [--timeout-ms <n>] [--redact=on|off]',
    '      Revalidates readOnlyHint preconditions with noCache: true, enforces host policy + anti-replay (--replay-store), executes once, and emits an out-of-band host receipt.',
    `  mcp-code-mode --print-skill [${Object.keys(SKILL_FILES).join('|')}|generic] [--slim]`,
    `  mcp-code-mode --print-hook <${VALID_HOOK_TARGETS.join('|')}> [--enforce [--enforce-mode <${VALID_ENFORCE_MODES.join('|')}>]]`,
    '      Prints an advisory-only PreToolUse hook JSON snippet by default (byte-for-byte unchanged for claude/gemini). Pass --enforce (claude, codex) for a conservative noisy-command gate calling --hook-eval (default mode: deny; CODEMODE_ENFORCE=0/off/false/no bypasses).',
    `  mcp-code-mode --hook-eval <${ENFORCE_HOOK_TARGETS.join('|')}> [--enforce-mode <${VALID_ENFORCE_MODES.join('|')}>]`,
    '      Evaluates a PreToolUse JSON payload from stdin against the narrow noisy-command classifier (exit 2 on codex deny; never emits ask).',
    '  mcp-code-mode --doctor [--mcp-config <file>] [--skill-path <file>] [--skills <warn|error|strict|off>] [--compact]',
    `  mcp-code-mode --install-skill <all|generic|${Object.keys(SKILL_FILES).join('|')}> [--dir <dir> | --skill-path <file>] [--force]`,
    '      With "all", installs/updates only detected harnesses (commandcode, antigravity, pig, muse) without creating folders for uninstalled agents; pass an explicit target (or "generic --dir <dir>" for Claude Code, Codex, etc.) to install into a new location.',
    '  mcp-code-mode --agents-rule [path | --global [--agents <csv|all>]] [--dry-run]',
    '      Non-destructively inserts or updates the short shell-output rule block (<!-- mcp-code-mode:start --> ... <!-- mcp-code-mode:end -->) in AGENTS.md, a custom file, or detected global harness instruction files (claude, codex, gemini, antigravity, opencode), preserving all existing user/meta-harness content verbatim with atomic write + backup.',
    '  mcp-code-mode stats|gain [--json] [--since <epochMs|ISO>]',
    '      Prints the local savings summary for this workspace from the local telemetry store (zero network, no payloads): runs, collapsed calls, compact/spill/cache savings, and a token/USD estimate (bytes/4 tokens at $3/1M input tokens). --json prints the same report without decoration; --since <epochMs|ISO> windows it to runs recorded at or after that instant (bounded per-run ledger, last 500 runs; older runs predate per-run timestamps and are not attributable, so an empty window reports samples 0 with a note); --no-telemetry or CODEMODE_NO_TELEMETRY=1 shows the disabled notice.',
    ...HELP_TOPICS['spill-search'],
    ...HELP_TOPICS.digest,
    ...HELP_TOPICS.daemon,
    '  mcp-code-mode --setup [--agents <csv|all> | --target generic --dir <dir>] [--guards-only] [--sandbox quickjs] [--mcp-config <file>] [--catalog-limit <n>] [--policy <default|readonly>] [--plugins <csv>] [--allow-tools <csv>] [--deny-tools <csv>] [--deny-servers <csv>] [--call-trace-limit <n>] [--direct-node | --no-direct-node] [--dry-run] [--force]',
    '      Writes the codemode MCP entry (command "mcp-code-mode", args ["--serve-mcp", ...]) into the config of each known agent.',
    '      Pass --guards-only to install or repair only the Pi/Gentle Shell guard extensions without reading or modifying any MCP config entry.',
    '      On Windows (npm package), --direct-node (node.exe + absolute path to src/run.mjs) is automatic; pass --no-direct-node to write the .cmd shim instead.',
    '      Without --agents it touches only agents detected on this machine; every write is atomic, backs up the previous file, and never removes an entry it did not write.',
    ...HELP_TOPICS.init,
    ...HELP_TOPICS.migrate,
    '  mcp-code-mode --serve-mcp --http [--host <addr>] [--port <n>] [--allow-remote] [--http-token <tok|auto>] [--http-lock <path>] [same options as --serve-mcp]',
    '      Streamable HTTP at POST /mcp (default 127.0.0.1:8787). No authentication: put a reverse proxy with auth in front if you bind beyond loopback.',
    '  mcp-code-mode --version|-v',
    '  mcp-code-mode --help|-h',
    '',
    'exit codes: 0 ok | 1 program/runtime error | 2 CLI/config error | 3 process.exit() blocked | 124 timeout',
    'format: --format <json|auto>. auto (default) keeps wrap passthrough output raw byte-for-byte; json wraps wrap passthrough into one JSON envelope { ok, envelope: "passthrough", passthrough: true, recipe: "wrap", command, exitCode, bytes, stdoutBytes, stderrBytes, stdout, stderr } (emitted only when the JSON-escaped envelope still fits --threshold, otherwise the bounded JSON summary plus spill is used; bytes = stdoutBytes + stderrBytes are raw captured byte counts, stdout/stderr are redacted UTF-8 strings, [redacted] count when secrets were scrubbed, lossyUtf8: true marks non-UTF-8 raw streams, no savings) so stdout is always one JSON envelope; invalid values, a missing value or other subcommands are rejected (exit 2); --help, --help-all and --version take precedence and accept --format as an explicit no-op (exit 0).',
    'plugins: opt-in since 0.5.0 via --plugins gh,engram,moli,obscura or CODEMODE_PLUGINS=gh,engram,moli,obscura (--no-default-plugins is a deprecated alias for --plugins=).',
    'external plugins: --plugin-dir <dir> (repeatable) or MCP_CODE_MODE_PLUGIN_DIRS=<dir list>; each explicit existing dir loads index.mjs exporting { name, tools, recipes, rules, piRules } (built-in plugins unchanged).',
    'sandbox: --sandbox none (default) runs in host Node.js/Bun with full OS access (NOT a sandbox). --sandbox quickjs (or CODEMODE_SANDBOX=quickjs) is the recommended default for hosts letting the model write code without review: QuickJS-WASM with no fs/network/imports (escape attempts fail with SANDBOX_ESCAPE_BLOCKED; execTool/execJson are blocked by default and opt-in only via host-enforced --allow-exec; missing peers fail closed with SANDBOX_UNAVAILABLE), --sandbox-memory-mb <8..1024> (default 64), --sandbox-stack-kb <64..8192> (default 512), --allow-cli-plugins. Peers: npm install quickjs-emscripten-core @jitl/quickjs-ng-wasmfile-release-sync.',
    'cache: --cache <dir> reuses read-only tool results across runs (built-in gh/engram plugins with 60s default TTL, and MCP tools declaring readOnlyHint: true); --cache-ttl <s> overrides TTL; --no-cache bypasses; CODEMODE_CACHE_DIR is the env equivalent of --cache.',
    'audit: --audit-log <file> appends one NDJSON receipt per tool sub-call (0600, host-side only: HMAC of canonical args + per-receipt receiptMac, no payloads); --audit-actor <id> tags receipts; key from MCP_AUDIT_HMAC_KEY (hex/base64, >=32 bytes) or ephemeral. Verify offline with "mcp-code-mode verify-audit <file>" (supports MCP_AUDIT_HMAC_KEYS for key rotation). --no-cache also bypasses the cache per run.',
    'quota: opt-in per-run host limits (default off, nothing changes without them): --max-tool-calls <n>, --max-upstream-bytes <n>, --max-inflight <n>, --subcall-timeout-ms <n>. An exceeded limit rejects that sub-call before dispatch with a stable code (QUOTA_TOOL_CALLS, QUOTA_UPSTREAM_BYTES, QUOTA_INFLIGHT) or aborts just that sub-call (SUBCALL_TIMEOUT); run_code arguments cannot set these limits.',
    'policy: --policy <default|readonly> (default "default"; incompatible with --allow-destructive -> exit 2). In default mode, tools declaring annotations.destructiveHint: true fail before dispatch with DESTRUCTIVE_TOOL_BLOCKED unless --allow-destructive is passed; in readonly mode, ONLY tools declaring annotations.readOnlyHint: true (or listed in --readonly-tools / server readOnlyTools, never overriding destructiveHint: true) pass (all other calls fail before dispatch with READONLY_POLICY_BLOCKED, the inline worker blocks node:fs writes/child_process/network, and run_code advertises annotations.readOnlyHint: true). list_tools flags blocked tools and stats.policy reports what happened in the run.',
    'exec: --allow-exec <csv> and --deny-exec <csv> gate direct execTool/execJson commands by canonical resolved executable path (realpath + PATH/PATHEXT + regular file; never by toolName/label), with deterministic precedence deny-exec > allow-exec > --policy, rejecting denied commands with EXEC_POLICY_DENIED. Inside --sandbox quickjs, --allow-exec opts in host-enforced execTool/execJson.',
    'deny: --deny-tools <csv> (exact, prefix*, *suffix, *substr*; patterns without "." also match the short tool name after the last ".") always overrides --allow-tools, hides denied tools from discovery, and rejects direct calls with TOOL_DENIED. --deny-servers <csv> excludes entire MCP server aliases (equivalent to --deny-tools mcp.<alias>.*); any 100%-denied MCP server is never spawned. Tools only: --deny-tools/--allow-tools match MCP/bridge tool names; execTool/execJson command labels are not gated by them (use --allow-exec/--deny-exec, --policy readonly, or --sandbox quickjs to restrict direct commands).',
    'trace: stats.calls lists the slowest nested tool calls (alias, tool, durationMs, bytesIn, bytesOut, spilled) and stats.callsSummary carries the run aggregates (total, omitted, limit, durationMs, bytesIn, bytesOut, spilled); --call-trace-limit <n> caps the rows (default 20; 0 disables stats.calls/stats.callsSummary).',
    'spill: --spill-dir <dir> (or CODEMODE_SPILL_DIR / CODEMODE_OUT_DIR) sets the spill directory; defaults to %LOCALAPPDATA%\\mcp-code-mode\\spills on Windows and os.tmpdir() on POSIX.',
    'compact: --compact emits minified single-line JSON on stdout (default in read mode via --policy readonly / --preset read, and default in --serve-mcp run_code; pass --full or run_code({ verbose: true }) for the full canonical debug envelope; --doctor --compact prints a < 1.5 KB summary; otherwise --compact/--preset exit 2 on non-program modes or --validate; --help and --version take precedence and exit 0). Keeps ok, result/error, single-line recovery hint on error/truncation, spill.path, non-empty logs/unavailable, timedOut, cancelled, quota, sandbox (when non-none), truncation fields, redacted count when secrets were scrubbed, additive savings: { rawBytes, sentBytes, avoided } (UTF-8 bytes, only when avoided > 0), and top-level code/next on known error codes; omits version, program, startedAt, finishedAt, empty logs, and stats. Disk spills and read_spill remain full canonical JSON.',
    'envelope: every JSON envelope (program full/compact/truncated, run_code, recipe payloads) carries additive top-level envelope: "json" right after ok. additive savings: { rawBytes, sentBytes, avoided } (real UTF-8 byte integers, emitted only when avoided > 0; also on wrap JSON payloads, omitted for truncated/bounded envelopes and wrap passthrough) and top-level code/next on error JSON envelopes for known runner codes (timeouts use TIMEOUT; unknown errors omit both). Error remedies and compact hints derive from the single map in src/error-next.mjs (ERROR_NEXT / errorNext); spill confinement errors carry code SPILL_OUTSIDE.',
    'redaction: on by default for spills, bounded previews, and run_code errors; scrubs Authorization Bearer/Basic headers, JWTs, known prefixes (github_pat_, gh[pousr]_, glpat-, xox[baprs]-, AIza, npm_, pypi-, sk_live_/rk_test_, sk-, whsec_, FlyV1/flyv1, AKIA/ASIA, tvly-, gsk_, hf_, BSA), PEM private keys, URL user:pass@, sensitive field names (apiKey/api_key/token/secret/password/passwd/authorization/cookie/client_secret in objects and key=value or key: value text) and high-entropy long tokens to [redacted] while leaving paths, UUIDs, 32-char Chrome extension IDs, 40/64-char hex SHAs, SRI sha256-/sha512- hashes, printable base64 and hyphen/underscore identifiers intact; counted in stats.redaction.count. Add custom patterns with repeatable --redact-pattern <regex> (or config.redactPatterns in the library; invalid regexes, >200-char patterns or patterns outside the safe subset (groups, alternation, wildcard dot, backrefs, nested quantifiers, >1 unbounded quantifier, bounds >1000) exit 2); pass --redact=off to disable.',
    'streams: stdout is always valid JSON; stderr carries the [codemode] summary line (do not mix 2>&1 before JSON.parse, or set CODEMODE_QUIET=1).',
    'savings: strictly local-only (zero network, no payloads). Runs silently record numeric counters (collapsed calls, --compact bytes before/after, readOnlyHint cache hit rate, spill bytes) to a dedicated local telemetry file outside the spill directory (override with CODEMODE_TELEMETRY_DIR or CODEMODE_TELEMETRY_FILE), surfaced in --doctor. Pass --savings (or CODEMODE_SAVINGS_SUMMARY=1) to print a 1-line summary to stderr after a batch; pass --no-telemetry (or CODEMODE_NO_TELEMETRY=1) to disable recording and display completely.',
    'runtime: inside -e / - (stdin) / --body-file plain JavaScript async bodies (no TypeScript annotations), helpers are globals: await tools.mcp.<alias>.<tool>(input, opts) (or tools.<plugin>.<tool>), args (from jsonArgs or --args-file <file>), await mapBounded(items, limit, (item, i, signal) => ...) (pass { settle: true } for per-item { ok, value|error } without aborting siblings), state.get/set/delete/keys/clear (bounded in-RAM session scratchpad: 64 keys, 2 MiB, JSON-cloned, never written to disk; persists per MCP session in --serve-mcp/--http), await execTool(toolName, cmd, args: string[], opts?) (async — resolves to raw stdout string, NOT { stdout }; opts: { timeout?, signal?, cwd? }), await execJson(toolName, cmd, args: string[], opts?) (async — resolves to parsed JSON; opts: { timeout?, signal?, cwd? }), signal (AbortSignal), spill.read(pathOrName) (always pass spill.path from the current envelope; returns parsed envelope object) / spill.read({ path, offset?, maxChars? }), spill.grep({ pattern, path, all?, flags?, maxMatches?, limit?, contextChars?, offsetsOnly? }) (use offsetsOnly: true or contextChars: 0 for compact agent output), spill.search(query, { limit?, offset?, path?|name? }) (BM25-ranked spill search: { matches: [{ index, score, text, offset }], total, query }), await listTools(), await callTool(name, input, opts?).',
    '         in <program.mjs> ESM modules, helpers arrive as arguments: export default async function run({ tools, args, mapBounded, state, execTool, execJson, spill, listTools, callTool, signal }) { ... }.',
    '         under --sandbox quickjs, global signal is omitted (use mapBounded\'s callback signal); execTool and execJson are omitted unless --allow-exec is configured.',
    '         for multiline -e scripts (especially via Windows .cmd shims), prefer stdin (-), --body-file <file>, or direct node invocation (and --direct-node in --setup).',
    'agent guide: run "mcp-code-mode --print-skill" (or "--print-skill --slim" for <400 tok) for the LLM contract.',
  ].join('\n');
}

function printUsage() {
  console.error(usageShortText());
}

// mcp-batch bypasses the program dispatcher (there is no program), so the CLI policy
// (allow/deny lists, readonly mode, destructive-tool guard) is enforced here, before any
// JSONL row reaches the upstream.
function createRecipeBatchAuthorizer(opts, runtime) {
  const isAllowed = makeAllowMatcher(opts.allowTools);
  const isDenied = makeDenyMatcher(opts.denyTools);
  const readOnlyTools = [
    ...(runtime?.mcpBridge && typeof runtime.mcpBridge.getReadOnlyToolSpecs === 'function' ? runtime.mcpBridge.getReadOnlyToolSpecs() : []),
    ...(Array.isArray(opts.readOnlyTools) ? opts.readOnlyTools : []),
  ];
  const policy = createPolicyState({
    allowDestructive: opts.allowDestructive,
    policy: opts.policy,
    readOnlyTools: readOnlyTools.length > 0 ? readOnlyTools : null,
    allowExec: opts.allowExec.length > 0 ? opts.allowExec : null,
    denyExec: opts.denyExec.length > 0 ? opts.denyExec : null,
  });
  const staticAnnotations = new Map();
  for (const entry of runtime?.registry?.describe?.() ?? []) {
    staticAnnotations.set(entry.name, entry?.annotations ?? null);
  }
  const annotationsFor = (name) => (staticAnnotations.has(name)
    ? staticAnnotations.get(name)
    : (runtime?.mcpBridge && typeof runtime.mcpBridge.annotationsFor === 'function' ? runtime.mcpBridge.annotationsFor(name) : undefined));
  const knownAliases = new Set(runtime?.mcpBridge?.aliases ?? []);
  const listedByAlias = new Map();
  const ensureAnnotations = (alias) => {
    if (!runtime?.mcpBridge || typeof alias !== 'string' || alias.length === 0) return Promise.resolve(new Set());
    if (!knownAliases.has(alias)) return Promise.resolve(new Set([alias]));
    if (!listedByAlias.has(alias)) {
      listedByAlias.set(alias, runtime.mcpBridge.listTools(alias, { timeout: parseCatalogTimeoutMs() })
        .then(() => new Set())
        .catch(() => new Set([alias])));
    }
    return listedByAlias.get(alias);
  };
  return async (toolName) => {
    if (isDenied(toolName)) throw new ToolDeniedError(toolName);
    if (!isAllowed(toolName)) throw new ToolDeniedError(toolName, `tool not allowed by --allow-tools: ${toolName}`);
    assertKnownMcpAlias(toolName, runtime?.mcpBridge, opts.denyTools, (name) => staticAnnotations.has(name));
    await gateUpstreamTool({ policy, name: toolName, annotationsFor, ensureAnnotations });
  };
}

export function buildRuntime(opts, { callCache } = {}) {
  const mcpServers = Object.create(null);
  if (opts.mcpConfigPath) {
    Object.assign(mcpServers, loadMcpConfig(opts.mcpConfigPath));
  }
  for (const spec of opts.mcpSpecs) {
    const { alias, config } = parseMcpInlineSpec(spec);
    mcpServers[alias] = config;
  }
  const isAliasDenied = Array.isArray(opts.denyTools) && opts.denyTools.length > 0
    ? (alias) => isAliasFullyDenied(alias, opts.denyTools)
    : undefined;
  const bridgeOpts = (callCache || isAliasDenied)
    ? { ...(callCache ? { callCache } : {}), ...(isAliasDenied ? { isAliasDenied } : {}) }
    : undefined;
  const mcpBridge = Object.keys(mcpServers).length > 0 ? createMcpBridge(mcpServers, bridgeOpts) : null;
  const registry = createRegistry({
    plugins: opts.plugins,
    externalPlugins: opts.externalPlugins ?? [],
    manifestPath: opts.manifestPath || undefined,
    extraManifests: opts.externalPacks?.manifests ?? [],
    mcpBridge: mcpBridge || undefined,
    callCache: callCache || undefined,
  });
  return { mcpBridge, registry };
}

function writeAndFlush(stream, writer, text) {
  if (!stream || stream.writableDestroyed || stream.writableEnded) {
    return Promise.resolve();
  }
  return new Promise((resolveWrite) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      stream.off?.('close', finish);
      resolveWrite();
    };
    const guard = setTimeout(finish, 1000);
    guard.unref?.();
    // Keep a silent error listener attached until rawExit so a delayed EPIPE
    // emitted on the next tick after writer's callback cannot become an
    // Unhandled 'error' event.
    stream.on?.('error', () => {});
    stream.once?.('error', finish);
    stream.once?.('close', finish);
    try {
      writer(text, finish);
    } catch {
      finish();
    }
  });
}

// Options that consume the following argument. Used only to locate the first positional token
// (the recipe name) when deciding whether --help needs external plugins loaded.
const VALUE_TAKING_OPTIONS = new Set([
  '--plugin-dir', '--plugins', '--manifest', '--mcp', '--mcp-config', '--sandbox', '--preset',
  '--cache', '--cache-ttl', '--max-items', '--spill-dir', '--profile', '--check-profile',
  '--allow-exec', '--deny-exec', '-R', '--repo', '--hostname', '-e', '--code',
  '--agents', '--allow-tools', '--deny-tools', '--deny-servers', '--args-file', '--audit-actor',
  '--audit-log', '--body-file', '--call-trace-limit', '--catalog-limit', '--dir', '--enforce-mode',
  '--execute-plan', '--filter', '--grep', '--head', '--hook-eval', '--host', '--install-skill',
  '--limit', '--list-tools', '--max-inflight', '--max-line-chars', '--max-tool-calls', '--max-upstream-bytes',
  '--name', '--offset', '--path', '--policy', '--port', '--print-hook', '--print-skill', '--readonly-tools', '--redact-pattern', '--replay-store',
  '--sandbox-memory-mb', '--sandbox-stack-kb', '--since', '--skill-path', '--skills', '--spill-index',
  '--subcall-timeout-ms', '--tail', '--target', '--threshold', '--timeout-ms', '--verify-audit',
  '--verify-plan',
]);

function argvHasFlag(argv, option) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === '--') break;
    if (arg === option) return true;
  }
  return false;
}

function argvHasAnyFlag(argv, options) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === '--') break;
    if (options.includes(arg)) return true;
    if (arg.startsWith('--') && arg.includes('=') && options.includes(arg.slice(0, arg.indexOf('=')))) return true;
  }
  return false;
}

const OPTIONAL_VALUE_OPTIONS = new Set(['--list-tools', '--print-profile']);

function argvFirstPositional(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === '--') break;
    if (arg.startsWith('-')) {
      if (!arg.includes('=') && VALUE_TAKING_OPTIONS.has(arg) && i + 1 < argv.length) {
        const next = String(argv[i + 1]);
        if (next !== '--' && (!OPTIONAL_VALUE_OPTIONS.has(arg) || !next.startsWith('-'))) i += 1;
      }
      continue;
    }
    return arg;
  }
  return null;
}

function resolveEffectiveSandbox(argv, env, configSandbox, configProfile) {
  // Reuse parseSandboxMode so pre-load decisions stay aligned with parseCliArgs, and fail closed
  // on an invalid or missing value before importing plugins or registering manifests.
  // Precedence mirrors the config loader: last --sandbox flag (scanning stops at --) >
  // CODEMODE_SANDBOX > codemode.config.json sandbox; an active compliance profile requiring
  // quickjs also forces quickjs before any external plugin import.
  let raw = env?.CODEMODE_SANDBOX;
  let source = 'CODEMODE_SANDBOX';
  let fromCli = false;
  let rawProfile = (env?.CODEMODE_PROFILE ?? '').trim() || (typeof configProfile === 'string' ? configProfile.trim() : '');
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === '--') break;
    if (arg === '--profile' && i + 1 < argv.length) {
      rawProfile = String(argv[i + 1]).trim();
      i += 1;
      continue;
    }
    if (arg.startsWith('--profile=')) {
      rawProfile = arg.slice('--profile='.length).trim();
      continue;
    }
    if (arg === '--sandbox') {
      raw = argv[i + 1];
      source = '--sandbox';
      fromCli = true;
      if (raw === undefined) return 'quickjs';
      i += 1;
    } else if (arg.startsWith('--sandbox=')) {
      raw = arg.slice('--sandbox='.length);
      source = '--sandbox';
      fromCli = true;
    }
  }
  if (rawProfile) {
    try {
      if (resolveComplianceProfile(rawProfile).sandbox === 'quickjs') return 'quickjs';
    } catch {
      return 'quickjs';
    }
  }
  if (!fromCli && raw === undefined && typeof configSandbox === 'string') {
    raw = configSandbox;
    source = 'config.sandbox';
  }
  try {
    return parseSandboxMode(raw, source);
  } catch {
    return 'quickjs';
  }
}
async function main() {
  let opts;
  let externalPlugins = [];
  const argv = process.argv.slice(2);
  const daemonClient = extractDaemonClientArgs(argv);
  if (daemonClient.error) {
    console.error(`[codemode] ${daemonClient.error}`);
    process.exit(EXIT_CODES.USAGE_ERROR);
    return;
  }
  if (daemonClient.forward) {
    await runDaemonForward(daemonClient.args, daemonClient.socket);
    return;
  }
  const wantsHelpOnly = argvHasAnyFlag(argv, ['--help', '-h', '--help-all']);
  const wantsVersionOnly = argvHasAnyFlag(argv, ['--version', '-v']);

  // Resolve codemode.config.json (explicit > user > repo safe subset) BEFORE importing
  // external plugins: a config-selected sandbox, policy or allowCliPlugins must already be
  // in force when plugin code is imported, not only after parseCliArgs runs.
  let effectiveConfig = { disabled: true, config: {}, packRequests: [], sources: [], warnings: [] };
  if (!wantsVersionOnly) {
    let explicitCfg = null;
    let noCfg = false;
    for (let i = 0; i < argv.length; i += 1) {
      const a = argv[i];
      if (a === '--') break;
      if (a === '--no-config') noCfg = true;
      else if (a === '--config' && i + 1 < argv.length) { explicitCfg = argv[i + 1]; i += 1; }
      else if (a.startsWith('--config=')) explicitCfg = a.slice('--config='.length);
    }
    try {
      effectiveConfig = resolveEffectiveConfig({
        explicitPath: explicitCfg,
        noConfig: noCfg,
        cwd: process.cwd(),
        env: process.env,
      });
      for (const w of effectiveConfig.warnings) console.error(w);
    } catch (e) {
      console.error(`[codemode] ${e instanceof Error ? e.message : String(e)}`);
      process.exit(EXIT_CODES.USAGE_ERROR);
    }
  }
  // Effective sandbox shared by the pre-import plugin guard and the pack manifest guard.
  const effectiveSandbox = resolveEffectiveSandbox(argv, process.env, effectiveConfig.config?.sandbox, effectiveConfig.config?.profile);
  const allowCliPluginsRequested = argvHasFlag(argv, '--allow-cli-plugins') || effectiveConfig.config?.allowCliPlugins === true;

  let requestedPluginDirs = [];
  try {
    requestedPluginDirs = collectRequestedPluginDirs(argv, process.env);
  } catch (e) {
    console.error(`[codemode] ${e instanceof Error ? e.message : String(e)}`);
    console.error('[codemode] Run "mcp-code-mode --help" for usage.');
    process.exit(EXIT_CODES.USAGE_ERROR);
  }
  if (requestedPluginDirs.length > 0) {
    const builtinLeading = new Set([...RECIPE_NAMES, 'init', 'stats', 'gain', 'spill.search', 'verify-audit']);
    const leadingPositional = argvFirstPositional(argv);
    const externalRecipeHelp = wantsHelpOnly && typeof leadingPositional === 'string' && !builtinLeading.has(leadingPositional);
    const skipForHelpOrVersion = wantsVersionOnly || (wantsHelpOnly && !externalRecipeHelp);
    const quickjsWithoutOptIn = effectiveSandbox === 'quickjs' && !allowCliPluginsRequested;
    if (!skipForHelpOrVersion && !quickjsWithoutOptIn) {
      try {
        externalPlugins = await loadExternalPlugins({
          pluginDirs: requestedPluginDirs,
          builtinNames: BUILTIN_PLUGIN_NAMES,
          reservedRecipeNames: RECIPE_NAMES,
        });
      } catch (e) {
        console.error(`[codemode] ${e instanceof Error ? e.message : String(e)}`);
        console.error('[codemode] Run "mcp-code-mode --help" for usage.');
        process.exit(EXIT_CODES.USAGE_ERROR);
      }
    }
  }

  let externalPacks = null;
  if (!wantsVersionOnly) {
    let cliPackPaths = [];
    try {
      cliPackPaths = collectRequestedPackPaths(argv, process.env);
    } catch (e) {
      console.error(`[codemode] ${e instanceof Error ? e.message : String(e)}`);
      process.exit(EXIT_CODES.USAGE_ERROR);
    }
    const allPackRequests = [
      ...effectiveConfig.packRequests,
      ...cliPackPaths.map((p) => ({ path: p, allowManifest: true, confinedRoot: null, scope: 'cli' })),
    ];
    if (allPackRequests.length > 0 && !wantsHelpOnly) {
      const quickjsNoCli = effectiveSandbox === 'quickjs' && !allowCliPluginsRequested;
      try {
        // Under QuickJS without --allow-cli-plugins, declarative presets/guardRules/projections
        // still load safely; only CLI manifests are omitted. Repo packs still enforce their own
        // req.allowManifest: false (PACK_MANIFEST_FORBIDDEN) and cannot rewrite commands.
        const loaded = loadDeclarativePacks({
          packPaths: allPackRequests,
          cwd: process.cwd(),
          allowManifest: true,
        });
        externalPacks = loaded;
        if (quickjsNoCli && loaded.manifests.length > 0) {
          console.error(`[codemode] skipping CLI manifest(s) from pack(s) under --sandbox quickjs without --allow-cli-plugins: ${loaded.manifests.map((m) => m.packName).join(', ')}`);
          externalPacks = Object.freeze({ ...loaded, manifests: Object.freeze([]) });
        }
      } catch (e) {
        console.error(`[codemode] ${e instanceof Error ? e.message : String(e)}`);
        process.exit(EXIT_CODES.USAGE_ERROR);
      }
    }
  }

  try {
    opts = parseCliArgs(argv, process.env, { externalPlugins, externalPacks });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (e?.code === 'ERR_UNKNOWN_FLAG') {
      printUsage();
      console.error(`\n[codemode] ${msg}`);
    } else {
      console.error(`[codemode] ${msg}`);
      console.error('[codemode] Run "mcp-code-mode --help" for usage.');
    }
    process.exit(EXIT_CODES.USAGE_ERROR);
  }


  // Apply codemode.config.json defaults only when neither CLI flags nor env vars set them.
  const cfg = effectiveConfig.config;
  if (cfg && typeof cfg === 'object') {
    if (!opts.hasCliCatalogLimit && process.env.CODEMODE_CATALOG_LIMIT === undefined && Number.isInteger(cfg.catalogLimit) && cfg.catalogLimit >= 0) {
      opts.catalogLimit = cfg.catalogLimit;
    }
    if (!opts.compactExplicit && !opts.fullExplicit && typeof cfg.compact === 'boolean') {
      opts.compact = cfg.compact;
    }
    if (opts.recipeName === 'wrap' && opts.recipePreset === null && typeof cfg.wrapPreset === 'string' && cfg.wrapPreset.trim() !== '') {
      const presetName = cfg.wrapPreset.trim();
      const packPresets = opts.externalPacks?.wrapPresets ?? null;
      if (presetName !== 'auto' && !resolveWrapPreset(presetName, packPresets)) {
        const known = ['auto', ...Object.keys(WRAP_PRESETS), ...Object.keys(packPresets ?? {})];
        console.error(`[codemode] unknown wrap preset in config: ${presetName} (known: ${known.join(', ')})`);
        process.exit(EXIT_CODES.USAGE_ERROR);
      }
      opts.recipePreset = presetName;
    }
    if (process.env.CODEMODE_MAX_OUTPUT_CHARS === undefined && Number.isInteger(cfg.maxOutputChars) && cfg.maxOutputChars >= 64) {
      opts.maxOutputChars = cfg.maxOutputChars;
    }
    if (!argvHasAnyFlag(argv, ['--sandbox']) && process.env.CODEMODE_SANDBOX === undefined && typeof cfg.sandbox === 'string') {
      opts.sandbox = parseSandboxMode(cfg.sandbox, 'config.sandbox');
    }
    if (!argvHasAnyFlag(argv, ['--policy']) && typeof cfg.policy === 'string') {
      const configPolicy = parsePolicyMode(cfg.policy, 'config.policy');
      // --preset read already forces readonly: config may keep it, never loosen it.
      if (!(opts.policy === 'readonly' && configPolicy !== 'readonly')) {
        opts.policy = configPolicy;
      }
    }
    if (!argvHasAnyFlag(argv, ['--allow-destructive']) && cfg.allowDestructive === true) {
      opts.allowDestructive = true;
    }
    if (!argvHasAnyFlag(argv, ['--allow-cli-plugins']) && cfg.allowCliPlugins === true) {
      opts.allowCliPlugins = true;
    }
    if (!argvHasAnyFlag(argv, ['--redact']) && cfg.redact === false) {
      opts.redact = false;
    }
    if (!argvHasAnyFlag(argv, ['--allow-tools']) && Array.isArray(cfg.allowTools) && cfg.allowTools.length > 0) {
      opts.allowTools = cfg.allowTools.map((s) => String(s).trim()).filter(Boolean);
    }
    if (!argvHasAnyFlag(argv, ['--deny-tools']) && Array.isArray(cfg.denyTools) && cfg.denyTools.length > 0) {
      const denyList = cfg.denyTools.map((s) => String(s).trim()).filter(Boolean);
      opts.denyTools = opts.denyTools ? [...opts.denyTools, ...denyList] : denyList;
    }
    if (!argvHasAnyFlag(argv, ['--deny-servers']) && Array.isArray(cfg.denyServers) && cfg.denyServers.length > 0) {
      const denySrv = cfg.denyServers.map((s) => String(s).trim()).filter(Boolean);
      for (const alias of denySrv) validateMcpAlias(alias);
      const expanded = denySrv.map((alias) => `mcp.${alias}.*`);
      opts.denyTools = opts.denyTools ? [...opts.denyTools, ...expanded] : expanded;
      opts.denyServers = opts.denyServers ? [...opts.denyServers, ...denySrv] : denySrv;
    }
    if (!argvHasAnyFlag(argv, ['--allow-exec']) && Array.isArray(cfg.allowExec) && cfg.allowExec.length > 0) {
      opts.allowExec = cfg.allowExec.map((s) => String(s).trim()).filter(Boolean);
    }
    if (!argvHasAnyFlag(argv, ['--deny-exec']) && Array.isArray(cfg.denyExec) && cfg.denyExec.length > 0) {
      opts.denyExec = cfg.denyExec.map((s) => String(s).trim()).filter(Boolean);
    }
    if (!argvHasAnyFlag(argv, ['--audit-log']) && !opts.auditLog && typeof cfg.auditLog === 'string' && cfg.auditLog.trim() !== '') {
      opts.auditLog = cfg.auditLog.trim();
    }
    if (!argvHasAnyFlag(argv, ['--redact-pattern']) && Array.isArray(cfg.redactPatterns) && cfg.redactPatterns.length > 0) {
      opts.redactPatterns = [...(opts.redactPatterns ?? []), ...cfg.redactPatterns.map(String)];
    }
    if (!opts.hasCliMcpConfig && !opts.mcpConfigPath && typeof cfg.mcpConfig === 'string' && cfg.mcpConfig.trim() !== '') {
      opts.mcpConfigPath = cfg.mcpConfig.trim();
    }
    if (!opts.manifestPath && typeof cfg.manifest === 'string' && cfg.manifest.trim() !== '') {
      opts.manifestPath = cfg.manifest.trim();
    }
    if (typeof cfg.project === 'boolean') {
      opts.projectFromConfig = cfg.project;
    }
    if (!opts.hasCliProfile && !opts.profile && typeof cfg.profile === 'string' && cfg.profile.trim() !== '') {
      opts.profile = cfg.profile.trim();
    }
    if (!opts.hasCliSandboxMemoryMb && process.env.CODEMODE_SANDBOX_MEMORY_MB === undefined && Number.isInteger(cfg.sandboxMemoryMb)) {
      opts.sandboxMemoryMb = parseSandboxMemoryMb(cfg.sandboxMemoryMb, 'config.sandboxMemoryMb');
    }
    if (!opts.hasCliSandboxStackKb && process.env.CODEMODE_SANDBOX_STACK_KB === undefined && Number.isInteger(cfg.sandboxStackKb)) {
      opts.sandboxStackKb = parseSandboxStackKb(cfg.sandboxStackKb, 'config.sandboxStackKb');
    }
    if (!argvHasAnyFlag(argv, ['--readonly-tools']) && Array.isArray(cfg.readOnlyTools) && cfg.readOnlyTools.length > 0) {
      opts.readOnlyTools = [...opts.readOnlyTools, ...cfg.readOnlyTools.map((s) => String(s).trim()).filter(Boolean)];
    }
    if (cfg.quotas && typeof cfg.quotas === 'object' && !Array.isArray(cfg.quotas)) {
      const cfgQuotas = normalizeQuotaLimits(cfg.quotas);
      if (cfgQuotas) {
        if (opts.maxToolCalls === undefined && cfgQuotas.maxToolCalls !== undefined) opts.maxToolCalls = cfgQuotas.maxToolCalls;
        if (opts.maxUpstreamBytes === undefined && cfgQuotas.maxUpstreamBytes !== undefined) opts.maxUpstreamBytes = cfgQuotas.maxUpstreamBytes;
        if (opts.maxInflight === undefined && cfgQuotas.maxInflight !== undefined) opts.maxInflight = cfgQuotas.maxInflight;
        if (opts.subcallTimeoutMs === undefined && cfgQuotas.subcallTimeoutMs !== undefined) opts.subcallTimeoutMs = cfgQuotas.subcallTimeoutMs;
      }
    }
  }

  if (opts.mode === 'print-profile') {
    try {
      const out = opts.printProfileName
        ? resolveComplianceProfile(opts.printProfileName)
        : { profiles: listComplianceProfiles() };
      console.log(safeJsonStringify(out, 2));
    } catch (e) {
      console.error(`[codemode] ${e instanceof ComplianceError ? `${e.code}: ` : ''}${e instanceof Error ? e.message : String(e)}`);
      process.exit(EXIT_CODES.USAGE_ERROR);
    }
    return;
  }

  const profileApplies = opts.profile && ['file', 'body-file', 'code', 'stdin', 'serve-mcp', 'recipe', 'execute-plan'].includes(opts.mode);
  if (profileApplies) {
    try {
      applyComplianceProfile(opts, opts.profile, {
        env: process.env,
        skipAuditPresenceCheck: Boolean(opts.validate),
        explicit: {
          sandbox: opts.sandboxExplicit || process.env.CODEMODE_SANDBOX !== undefined,
          policy: opts.hasCliPolicy || opts.preset === 'read',
          redact: opts.hasCliRedact,
          noCache: opts.hasCliNoCache,
          sandboxMemoryMb: opts.hasCliSandboxMemoryMb || process.env.CODEMODE_SANDBOX_MEMORY_MB !== undefined,
          sandboxStackKb: opts.hasCliSandboxStackKb || process.env.CODEMODE_SANDBOX_STACK_KB !== undefined,
        },
      });
    } catch (e) {
      console.error(`[codemode] ${e instanceof ComplianceError ? `${e.code}: ` : ''}${e instanceof Error ? e.message : String(e)}`);
      process.exit(EXIT_CODES.USAGE_ERROR);
    }
  }

  if (opts.cacheTtlMs > 0 && !opts.cacheDir && !opts.noCache) {
    console.error('[codemode] --cache-ttl requires --cache <dir> or CODEMODE_CACHE_DIR');
    process.exit(EXIT_CODES.USAGE_ERROR);
  }

  if (opts.mode === 'version') {
    console.log(VERSION);
    return;
  }

  if (opts.mode === 'help') {
    console.log(
      opts.recipeName
        ? recipeHelpText(opts.recipeName, opts.externalPlugins)
        : opts.statsRequested
          ? statsHelpText()
          : opts.helpTopic
            ? subcommandHelpText(opts.helpTopic)
            : usageShortText(),
    );
    return;
  }

  if (opts.mode === 'recipe') {
    let auditor = null;
    let runtime = null;
    try {
      if (opts.auditLog) {
        auditor = createAuditor({ logPath: opts.auditLog, actor: opts.auditActor, hmacKey: resolveAuditKey({ env: process.env }) });
      }
      // Audit signing keys stay in this process: recipe children must never inherit them.
      stripInheritedAuditKey(process.env);
      const auditRun = auditor ? auditor.forRun({ noCache: true }) : null;
      const audit = auditRun ? (label, input, fn) => auditRun.call(`recipe.${label}`, input, fn) : null;
      const quotaLimits = normalizeQuotaLimits({
        maxToolCalls: opts.maxToolCalls,
        maxUpstreamBytes: opts.maxUpstreamBytes,
        maxInflight: opts.maxInflight,
        subcallTimeoutMs: opts.subcallTimeoutMs,
      });
      const dispatch = createRunDispatch({ quotas: quotaLimits });
      const packPresets = opts.externalPacks?.wrapPresets ?? null;
      const packAutoRules = opts.externalPacks?.wrapAutoRules ?? null;
      const autoResolved = opts.recipePreset === 'auto'
        ? resolveAutoWrapPreset(opts.recipeCommand, packPresets, packAutoRules)
        : { name: opts.recipePreset, preset: resolveWrapPreset(opts.recipePreset, packPresets) };
      const preset = autoResolved.preset;
      const resolvedPreset = autoResolved.name;
      runtime = opts.recipeName === 'mcp-batch' ? buildRuntime(opts) : null;
      const authorize = opts.recipeName === 'mcp-batch' ? createRecipeBatchAuthorizer(opts, runtime) : null;
      const result = await executeRecipe({
        name: opts.recipeName,
        command: opts.recipeCommand,
        operands: opts.recipeOperands,
        maxItems: opts.recipeMaxItems ?? RECIPE_DEFAULT_MAX_ITEMS,
        spillDir: opts.spillDir ?? null,
        redact: opts.redact,
        patterns: opts.redactPatterns,
        audit,
        runtime,
        noSpill: opts.noSpill,
        timeoutMs: opts.timeoutMsExplicit ? opts.timeoutMs : null,
        authorize,
        dispatch,
        grep: opts.recipeGrep ?? preset?.grep ?? WRAP_DEFAULT_GREP,
        thresholdBytes: opts.recipeThresholdBytes ?? preset?.thresholdBytes ?? WRAP_DEFAULT_THRESHOLD_BYTES,
        headLines: opts.recipeHeadLines ?? preset?.headLines ?? WRAP_HEAD_LINES,
        tailLines: opts.recipeTailLines ?? preset?.tailLines ?? WRAP_TAIL_LINES,
        maxLineChars: opts.recipeMaxLineChars ?? preset?.maxLineChars ?? WRAP_MAX_LINE_CHARS,
        resolvedPreset,
        diff: opts.recipeDiff,
        rerunFailed: opts.recipeRerunFailed,
        externalPlugins: opts.externalPlugins ?? [],
        format: opts.format,
      });
      if (result.passthrough) {
        // Unredacted passthrough writes the original captured bytes so binary output survives.
        if (Buffer.isBuffer(result.stdoutBytes)) { if (result.stdoutBytes.length > 0) process.stdout.write(result.stdoutBytes); }
        else if (result.stdout) process.stdout.write(result.stdout);
        if (Buffer.isBuffer(result.stderrBytes)) { if (result.stderrBytes.length > 0) process.stderr.write(result.stderrBytes); }
        else if (result.stderr) process.stderr.write(result.stderr);
      } else {
        // executeRecipe already scrubs every text field, so no second redaction pass here.
        const emitted = safeJsonStringify(result.payload);
        console.log(emitted);
        if (!opts.noTelemetry) {
          // Recipe savings were invisible to `stats`: mirror the program path by recording
          // the bytes that went to the spill instead of the context.
          const payload = result.payload ?? {};
          const fullBytes = Number.isFinite(payload.bytes)
            ? payload.bytes
            : (Number.isFinite(payload.spill?.bytes) ? payload.spill.bytes : 0);
          // Only a real spill artifact counts as "moved to disk": with --no-spill the
          // bytes never left the process, so reporting them would inflate `stats`.
          // The artifact size is the redacted byte count, not the raw output size.
          const spillArtifactBytes = Number.isFinite(payload.spill?.bytes) ? payload.spill.bytes : fullBytes;
          const spillBytes = payload.spill?.path ? spillArtifactBytes : 0;
          if (fullBytes > 0) {
            recordLocalSavings(computeRunSavings({
              toolCalls: 1,
              compact: false,
              fullBytes,
              shownBytes: Buffer.byteLength(emitted, 'utf8'),
              spillBytes,
            }), { env: process.env, cwd: process.cwd() });
          }
        }
        if (result.payload?.spillDegraded) {
          console.error(`[codemode] spill write failed: ${result.payload.spill?.error ?? 'unknown error'}`);
        }
      }
      process.exitCode = result.exitCode;
    } catch (e) {
      console.error(`[codemode] ${e instanceof Error ? e.message : String(e)}`);
      // Keep the finally block reachable so MCP transports and the audit fd are closed.
      process.exitCode = EXIT_CODES.USAGE_ERROR;
    } finally {
      if (runtime?.mcpBridge?.closeAll) {
        try { await runtime.mcpBridge.closeAll(); } catch { /* best-effort shutdown */ }
      }
      if (auditor) await auditor.close();
    }
    return;
  }

  if (opts.mode === 'help-all') {
    console.log(usageText());
    return;
  }

  if (opts.mode === 'verify-audit') {
    let result;
    try {
      result = verifyAuditLog(opts.auditVerifyFile, {
        env: process.env,
        summary: Boolean(opts.auditSummary || opts.auditCheckProfile),
      });
    } catch (e) {
      console.error(`[codemode] ${e instanceof Error ? e.message : String(e)}`);
      process.exit(EXIT_CODES.USAGE_ERROR);
    }
    let outputObj = result;
    let complianceFailed = false;
    if (opts.auditCheckProfile || opts.maxToolCalls !== undefined || opts.maxUpstreamBytes !== undefined) {
      let compliance;
      try {
        compliance = evaluateAuditCompliance(result, {
          profile: opts.auditCheckProfile,
          maxToolCalls: opts.maxToolCalls ?? null,
          maxUpstreamBytes: opts.maxUpstreamBytes ?? null,
        });
      } catch (e) {
        console.error(`[codemode] ${e instanceof ComplianceError ? `${e.code}: ` : ''}${e instanceof Error ? e.message : String(e)}`);
        process.exit(EXIT_CODES.USAGE_ERROR);
      }
      outputObj = { ...result, compliance };
      complianceFailed = !compliance.compliant;
    }
    const finalPayload = opts.redact ? redactDeep(outputObj, { patterns: opts.redactPatterns }).value : outputObj;
    console.log(safeJsonStringify(finalPayload));
    if (!result.ok || complianceFailed) {
      process.exitCode = EXIT_CODES.PROGRAM_ERROR;
    }
    return;
  }

  if (opts.mode === 'verify-plan' || opts.mode === 'execute-plan') {
    let plan;
    try {
      plan = JSON.parse(readFileSync(resolve(opts.planFile), 'utf8'));
    } catch (e) {
      console.error(`[codemode] failed to read plan file: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(EXIT_CODES.USAGE_ERROR);
    }
    const emitPlanJson = (payload) => {
      const finalPayload = opts.redact ? redactDeep(payload, { patterns: opts.redactPatterns }).value : payload;
      console.log(safeJsonStringify(finalPayload));
    };
    const planErrorFields = (code) => {
      const next = errorNext(code);
      return next ? { code, next } : {};
    };
    if (opts.mode === 'verify-plan') {
      try {
        const info = validateWritePlan(plan);
        emitPlanJson({ ok: true, ...info });
        return;
      } catch (e) {
        const code = e?.code ?? WRITE_PLAN_CODES.INVALID;
        emitPlanJson({
          ok: false,
          ...planErrorFields(code),
          error: { code, message: e instanceof Error ? e.message : String(e) },
        });
        process.exitCode = EXIT_CODES.PROGRAM_ERROR;
        return;
      }
    }
    // --execute-plan: revalidate with noCache: true, enforce policies + anti-replay, execute once, audit
    const isDenied = makeDenyMatcher(opts.denyTools);
    const isAliasDenied = Array.isArray(opts.denyTools) && opts.denyTools.length > 0
      ? (alias) => isAliasFullyDenied(alias, opts.denyTools)
      : undefined;
    let auditor = null;
    let mcpBridge = null;
    try {
      const hmacKey = resolveAuditKey({ env: process.env });
      auditor = opts.auditLog ? createAuditor({ logPath: opts.auditLog, actor: opts.auditActor, hmacKey }) : null;
      // Strip host HMAC key before spawning any upstream MCP process.
      stripInheritedAuditKey(process.env);
      const auditRun = auditor ? auditor.forRun({ noCache: true }) : null;
      const replayGuard = opts.replayStore ? createReplayGuard({ storeDir: resolve(opts.replayStore) }) : null;
      const mcpServers = Object.create(null);
      if (opts.mcpConfigPath) Object.assign(mcpServers, loadMcpConfig(opts.mcpConfigPath));
      for (const spec of opts.mcpSpecs) {
        const { alias, config } = parseMcpInlineSpec(spec);
        mcpServers[alias] = config;
      }
      if (Object.keys(mcpServers).length > 0) {
        mcpBridge = createMcpBridge(mcpServers, isAliasDenied ? { isAliasDenied } : undefined);
      }
      const listedAliases = new Set();
      const getAnnotations = async (toolName) => {
        if (!toolName.startsWith('mcp.') || !mcpBridge) return undefined;
        const rest = toolName.slice(4);
        const dot = rest.indexOf('.');
        if (dot <= 0 || dot >= rest.length - 1) return undefined;
        const alias = rest.slice(0, dot);
        if (isAliasDenied?.(alias) || !Object.hasOwn(mcpBridge.namespace, alias)) return undefined;
        if (!listedAliases.has(alias)) {
          await mcpBridge.listTools(alias, { timeout: parseCatalogTimeoutMs() });
          listedAliases.add(alias);
        }
        return mcpBridge.annotationsFor(toolName);
      };
      const invokeTool = async (toolName, toolArgs) => {
        if (!toolName.startsWith('mcp.') || !mcpBridge) {
          throw new Error(`Unsupported WritePlan tool "${toolName}" (expected mcp.<alias>.<tool>)`);
        }
        const rest = toolName.slice(4);
        const dot = rest.indexOf('.');
        if (dot <= 0 || dot >= rest.length - 1) {
          throw new Error(`Unsupported WritePlan tool "${toolName}" (expected mcp.<alias>.<tool>)`);
        }
        const alias = rest.slice(0, dot);
        const rawTool = rest.slice(dot + 1);
        if (!Object.hasOwn(mcpBridge.namespace, alias)) {
          throw new Error(`Unknown MCP server alias "${alias}" for WritePlan tool "${toolName}"`);
        }
        return mcpBridge.namespace[alias].call(rawTool, toolArgs ?? {}, { timeout: opts.timeoutMs });
      };
      const outcome = await executeWritePlan(plan, {
        invokeTool,
        getAnnotations,
        isDenied,
        policy: opts.policy,
        allowDestructive: opts.allowDestructive,
        replayGuard,
        auditRun,
        hmacKey,
      });
      emitPlanJson(outcome);
      return;
    } catch (e) {
      const code = e?.code ?? WRITE_PLAN_CODES.DISPATCH_ERROR;
      emitPlanJson({
        ok: false,
        ...planErrorFields(code),
        error: {
          code,
          message: e instanceof Error ? e.message : String(e),
          ...(e?.details ? { details: e.details } : {}),
        },
      });
      process.exitCode = EXIT_CODES.PROGRAM_ERROR;
      return;
    } finally {
      try { await mcpBridge?.closeAll(); } catch {}
      try { await auditor?.close(); } catch {}
    }
  }

  if (opts.mode === 'print-skill') {
    process.stdout.write(opts.slim ? renderSlimSkill(opts.skillTarget) : renderSkill(opts.skillTarget));
    return;
  }

  if (opts.mode === 'print-hook') {
    process.stdout.write(renderHookConfig(opts.hookTarget, {
      enforce: opts.hookEnforce,
      enforceMode: opts.hookEnforceMode ?? 'deny',
    }));
    return;
  }

  if (opts.mode === 'hook-eval') {
    const rawInput = await readStdin(256 * 1024);
    const evaluated = evaluatePreToolUseHook(opts.hookTarget, rawInput, {
      mode: opts.hookEnforceMode ?? 'deny',
      env: process.env,
      extraRules: [
        ...collectExtraRules(opts.externalPlugins ?? []),
        ...(opts.externalPacks?.guardRules ?? []).map((rule) => (
          typeof rule.suggestedCommand === 'string' && rule.suggestedCommand.length > 0
            ? { ...rule, suggest: () => rule.suggestedCommand }
            : rule
        )),
      ],
    });
    if (evaluated.output !== null) {
      process.stdout.write(`${JSON.stringify(evaluated.output)}\n`);
    }
    process.exitCode = evaluated.exitCode;
    return;
  }

  if (opts.mode === 'doctor') {
    const effectiveSkillsPolicy = opts.skillsPolicyExplicit
      ? opts.skillsPolicy
      : (opts.skillPath ? 'error' : 'warn');
    const report = runDoctor({
      version: VERSION,
      outDir: resolveOutDirConfig(process.env, process.cwd(), opts.spillDir),
      mcpConfigPath: opts.mcpConfigPath,
      skillPath: opts.skillPath,
      skillsPolicy: effectiveSkillsPolicy,
      telemetryDisabled: opts.noTelemetry,
    });
    console.log(opts.compact
      ? safeJsonStringify(projectCompactDoctor(report))
      : safeJsonStringify(report, 2));
    process.exitCode = report.ok ? EXIT_CODES.OK : EXIT_CODES.PROGRAM_ERROR;
    return;
  }

  if (opts.mode === 'setup') {
    let report;
    try {
      report = setupMcpEntries({
        agents: opts.setupAgents,
        dir: opts.dir,
        sandbox: opts.sandbox,
        mcpConfig: opts.hasCliMcpConfig ? opts.mcpConfigPath : null,
        catalogLimit: opts.hasCliCatalogLimit ? opts.catalogLimit : null,
        policy: opts.policy,
        plugins: opts.hasCliPlugins ? opts.plugins : null,
        allowTools: opts.allowTools,
        denyTools: opts.denyTools,
        readOnlyTools: opts.readOnlyTools.length > 0 ? opts.readOnlyTools : null,
        allowExec: opts.allowExec.length > 0 ? opts.allowExec.join(',') : null,
        denyExec: opts.denyExec.length > 0 ? opts.denyExec.join(',') : null,
        callTraceLimit: opts.hasCliCallTraceLimit ? opts.callTraceLimit : null,
        directNode: opts.directNode,
        force: opts.force,
        dryRun: opts.validate,
        guardsOnly: opts.guardsOnly,
      });
    } catch (e) {
      // Only a caller mistake is a usage error; an unexpected failure must not print the usage
      // text as if the command line were wrong.
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[codemode] ${msg}`);
      if (e instanceof SetupUsageError) {
        console.error('[codemode] Run "mcp-code-mode --help" for usage.');
        process.exit(EXIT_CODES.USAGE_ERROR);
      }
      process.exit(EXIT_CODES.PROGRAM_ERROR);
    }
    console.log(safeJsonStringify(report, 2));
    process.exitCode = report.ok ? EXIT_CODES.OK : EXIT_CODES.PROGRAM_ERROR;
    return;
  }

  if (opts.mode === 'digest') {
    try {
      const { digestFile } = await import('./digest.mjs');
      const payload = digestFile(opts.digestFile);
      console.log(JSON.stringify(payload));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[codemode] ${msg}`);
      process.exitCode = EXIT_CODES.USAGE_ERROR;
      return;
    }
    process.exitCode = EXIT_CODES.OK;
    return;
  }

  if (opts.mode === 'daemon') {
    await runDaemonCli(opts);
    return;
  }

  if (opts.mode === 'spill-search') {
    try {
      const { resolveOutDirConfig, searchSpill } = await import('./spill.mjs');
      // await keeps the try/catch contract if searchSpill ever becomes async.
      const result = await searchSpill(resolveOutDirConfig(process.env, process.cwd(), opts.spillDir), {
        query: opts.spillSearchQuery,
        ...(opts.listLimit !== null ? { limit: opts.listLimit } : {}),
        // parseNonNegativeIntFlag guarantees hasListOffsetFlag implies an integer listOffset.
        ...(opts.hasListOffsetFlag ? { offset: opts.listOffset } : {}),
        ...(opts.spillSearchName !== null ? { name: opts.spillSearchName } : {}),
        ...(opts.spillSearchPath !== null ? { path: opts.spillSearchPath } : {}),
      });
      if (opts.json) {
        console.log(JSON.stringify(result));
      } else {
        const lines = [`spill.search "${result.query}" - ${result.total} matching snippet(s)`];
        if (result.matches.length === 0) {
          lines.push('  (no matches; try fewer or different terms, or use spill.grep for exact patterns)');
        }
        for (const m of result.matches) {
          lines.push(`  #${m.index + 1} score ${m.score.toFixed(4)} @${m.offset}  ${m.text}`);
        }
        console.log(lines.join('\n'));
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[codemode] ${msg}`);
      process.exitCode = EXIT_CODES.PROGRAM_ERROR;
      return;
    }
    process.exitCode = EXIT_CODES.OK;
    return;
  }

  if (opts.mode === 'migrate') {
    try {
      const { absorbMcps, formatMigrateSummary, restoreBackup } = await import('./migrate.mjs');
      const harnesses = opts.setupAgents
        ? opts.setupAgents.split(',').map((s) => s.trim()).filter(Boolean)
        : null;
      if (harnesses && harnesses.length === 0) {
        const usageErr = new Error('--agents requires a comma-separated list of harness ids');
        usageErr.code = 'MIGRATE_USAGE';
        throw usageErr;
      }
      const report = opts.migrateAction === 'restore'
        ? restoreBackup({
            backupId: opts.migrateBackupId,
            harness: harnesses && harnesses.length === 1 ? harnesses[0] : null,
            apply: opts.migrateApply,
            backupDir: opts.migrateBackupDir,
          })
        : absorbMcps({
            harnesses,
            apply: opts.migrateApply,
            keepDirect: opts.migrateKeepDirect,
            backupDir: opts.migrateBackupDir,
            upstreamsPath: opts.migrateUpstreamsFile,
          });
      console.log(opts.json ? JSON.stringify(report, null, 2) : formatMigrateSummary(report));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[codemode] ${msg}`);
      process.exitCode = e?.code === 'MIGRATE_USAGE' ? EXIT_CODES.USAGE_ERROR : EXIT_CODES.PROGRAM_ERROR;
      return;
    }
    process.exitCode = EXIT_CODES.OK;
    return;
  }

  if (opts.mode === 'estimate-cost') {
    try {
      const { estimateConfigCost, formatEstimateCostReport } = await import('./estimate-cost.mjs');
      const report = estimateConfigCost(opts.estimateCostFile);
      console.log(opts.json ? JSON.stringify(report, null, 2) : formatEstimateCostReport(report));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[codemode] ${msg}`);
      process.exitCode = EXIT_CODES.PROGRAM_ERROR;
      return;
    }
    process.exitCode = EXIT_CODES.OK;
    return;
  }

  if (opts.mode === 'stats') {
    try {
      const { buildStatsReport, formatStatsHuman, formatStatsJson } = await import('./stats.mjs');
      const report = buildStatsReport({
        cwd: process.cwd(),
        env: process.env,
        disabled: opts.noTelemetry,
        scanConfigs: true,
        ...(opts.statsFailures ? {
          failures: true,
          auditLogPath: opts.auditLog || process.env.CODEMODE_AUDIT_LOG || null,
        } : {}),
        ...(opts.statsSinceMs === null ? {} : { sinceMs: opts.statsSinceMs }),
      });
      console.log(opts.json ? formatStatsJson(report) : formatStatsHuman(report));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[codemode] ${msg}`);
      process.exitCode = EXIT_CODES.PROGRAM_ERROR;
      return;
    }
    process.exitCode = EXIT_CODES.OK;
    return;
  }

  if (opts.mode === 'init') {
    let report;
    try {
      const { runInit } = await import('./init.mjs');
      report = runInit({
        agents: opts.setupAgents,
        dir: opts.dir,
        sandbox: opts.sandbox,
        mcpConfig: opts.hasCliMcpConfig ? opts.mcpConfigPath : null,
        catalogLimit: opts.hasCliCatalogLimit ? opts.catalogLimit : null,
        policy: opts.policy,
        plugins: opts.hasCliPlugins ? opts.plugins : null,
        allowTools: opts.allowTools,
        denyTools: opts.denyTools,
        readOnlyTools: opts.readOnlyTools.length > 0 ? opts.readOnlyTools : null,
        allowExec: opts.allowExec.length > 0 ? opts.allowExec.join(',') : null,
        denyExec: opts.denyExec.length > 0 ? opts.denyExec.join(',') : null,
        callTraceLimit: opts.hasCliCallTraceLimit ? opts.callTraceLimit : null,
        directNode: opts.directNode,
        force: opts.force,
        dryRun: opts.validate,
        enforceMode: opts.hookEnforceMode ?? 'rewrite',
        noEnforce: opts.hookNoEnforce,
        json: opts.json,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[codemode] ${msg}`);
      if (e instanceof SetupUsageError) {
        console.error('[codemode] Run "mcp-code-mode --help" for usage.');
        process.exit(EXIT_CODES.USAGE_ERROR);
      }
      process.exit(EXIT_CODES.PROGRAM_ERROR);
    }
    if (opts.json) {
      console.log(safeJsonStringify(report, 2));
    } else {
      console.log(report.summary.join('\n'));
    }
    process.exitCode = report.ok ? EXIT_CODES.OK : EXIT_CODES.PROGRAM_ERROR;
    return;
  }

  if (opts.mode === 'install-skill') {
    const outcome = installSkill({
      target: opts.skillTarget,
      skillPath: opts.skillPath,
      dir: opts.dir,
      force: opts.force,
    });
    console.log(safeJsonStringify(outcome, 2));
    process.exitCode = outcome.ok ? EXIT_CODES.OK : EXIT_CODES.PROGRAM_ERROR;
    return;
  }

  if (opts.mode === 'agents-rule') {
    const { installAgentsRule, installGlobalAgentsRules } = await import('./agents-rule.mjs');
    const outcome = opts.agentsRuleGlobal
      ? installGlobalAgentsRules({
          agents: opts.setupAgents,
          dryRun: opts.validate,
        })
      : installAgentsRule({
          filePath: opts.agentsRulePath,
          cwd: process.cwd(),
          dryRun: opts.validate,
        });
    console.log(safeJsonStringify(outcome, 2));
    process.exitCode = outcome.ok ? EXIT_CODES.OK : EXIT_CODES.PROGRAM_ERROR;
    return;
  }

  if (!opts.mode) {
    printUsage();
    process.exit(EXIT_CODES.USAGE_ERROR);
  }

  if (opts.deprecatedNoDefaultPlugins) {
    console.error('[codemode] warning: --no-default-plugins is deprecated and will be removed in v1.0.0; use --plugins= instead.');
  }

  if (opts.validate) {
    if (opts.argsJson !== undefined || opts.argsFile !== null) {
      try {
        loadCliArgs(opts);
      } catch (e) {
        console.error(`[codemode] ${e instanceof Error ? e.message : String(e)}`);
        process.exit(EXIT_CODES.USAGE_ERROR);
      }
    }
    const programLabel = (opts.mode === 'file' || opts.mode === 'body-file')
      ? basename(opts.programPath)
      : opts.mode === 'code'
        ? 'inline'
        : 'stdin';
    let source;
    let sourceError;
    if (opts.mode === 'code') {
      source = opts.code;
    } else if (opts.mode === 'stdin') {
      try {
        source = await readStdin();
      } catch (e) {
        sourceError = e instanceof Error ? e : new Error(String(e));
      }
    } else if (opts.mode === 'body-file') {
      try {
        source = readFileSync(resolve(opts.programPath), 'utf8').replace(/^\uFEFF/, '');
      } catch (e) {
        sourceError = e instanceof Error ? e : new Error(String(e));
      }
    }
    const check = validateProgram({
      mode: opts.mode === 'file' ? 'file' : 'code',
      source,
      programPath: opts.programPath,
      emptySourceMessage: opts.mode === 'stdin'
        ? 'stdin program is empty'
        : opts.mode === 'body-file'
          ? 'body file is empty'
          : undefined,
      sourceError,
      includeStack: opts.includeStack,
      sandbox: opts.sandbox,
      allowExec: opts.allowExec.length > 0,
    });
    const envelope = {
      ok: check.ok,
      valid: check.valid,
      version: VERSION,
      program: programLabel,
      mode: opts.mode,
      ...(opts.sandbox ? { sandbox: opts.sandbox } : {}),
      ...(check.syntax ? { syntax: check.syntax } : {}),
      ...(check.error ? { error: check.error } : {}),
    };
    console.log(safeJsonStringify(envelope, 2));
    process.exitCode = check.ok ? EXIT_CODES.OK : EXIT_CODES.PROGRAM_ERROR;
    return;
  }

  // Opt-in quota limits are validated before any resource is opened (mcpBridge,
  // worker pools, auditor), so an invalid limit fails fast with nothing to clean up.
  let quotaLimits = null;
  try {
    quotaLimits = normalizeQuotaLimits({
      maxToolCalls: opts.maxToolCalls,
      maxUpstreamBytes: opts.maxUpstreamBytes,
      maxInflight: opts.maxInflight,
      subcallTimeoutMs: opts.subcallTimeoutMs,
    });
  } catch (e) {
    console.error(`[codemode] ${e instanceof Error ? e.message : String(e)}`);
    process.exit(EXIT_CODES.USAGE_ERROR);
  }

  let mcpBridge = null;
  // M5: only static read-only plugins and upstream tools with verified, fresh
  // annotations.readOnlyHint === true (populated lazily per alias) are cacheable.
  const cache = opts.cacheDir && !opts.noCache
    ? createCallCache({ dir: opts.cacheDir, ttlMs: opts.cacheTtlMs })
    : null;
  const staticCacheableTools = new Set();
  const callCacheHook = cache
    ? {
      key: cacheKey,
      get: (key, getOpts) => {
        const hit = cache.get(key, getOpts);
        if (!hit.hit || !opts.redact) return hit;
        // A cache hit only stands in for the upstream value when redaction leaves it
        // unchanged: a miss hands the program the raw upstream value, so serving a redacted
        // entry on a warm cache would change what the program sees. Entries redaction would
        // alter (including legacy unredacted files) are treated as a miss and refetched.
        if (redactDeep(hit.value, { patterns: opts.redactPatterns }).count > 0) return { hit: false };
        return hit;
      },
      set: (key, value) => {
        if (!opts.redact) return cache.set(key, value);
        // Never persist secrets: a value redaction would alter is simply not cached, so the
        // next call misses and refetches the same raw value the program just saw.
        if (redactDeep(value, { patterns: opts.redactPatterns }).count > 0) return undefined;
        return cache.set(key, value);
      },
      isCacheable: (fullName) => {
        if (staticCacheableTools.has(fullName)) return true;
        if (!mcpBridge || typeof mcpBridge.annotationsFor !== 'function') return false;
        const ann = mcpBridge.annotationsFor(fullName);
        return Boolean(ann && typeof ann === 'object' && ann.readOnlyHint === true && ann.destructiveHint !== true);
      },
    }
    : null;

  let registry;
  try {
    ({ mcpBridge, registry } = buildRuntime(opts, { callCache: callCacheHook }));
  } catch (e) {
    await mcpBridge?.closeAll();
    console.error(`[codemode] registry-init-failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(EXIT_CODES.USAGE_ERROR);
  }
  if (cache) {
    for (const name of registry[CACHEABLE_TOOLS_SYM] ?? []) staticCacheableTools.add(name);
  }

  const cacheableToolsCount = () => staticCacheableTools.size
    + (mcpBridge && typeof mcpBridge.countReadOnlyTools === 'function' ? mcpBridge.countReadOnlyTools() : 0);

  const getCacheStats = cache
    ? () => {
      const count = cacheableToolsCount();
      return {
        ...cache.stats(),
        cacheableTools: count,
        ...(count === 0
          ? { note: 'no cacheable tools (cache applies to built-in read-only plugins gh/engram and MCP tools declaring annotations.readOnlyHint: true)' }
          : {}),
      };
    }
    : undefined;

  let auditor = null;
  if (opts.mode !== 'list-tools') {
    try {
      auditor = createAuditor({ logPath: opts.auditLog || undefined, actor: opts.auditActor });
      // The key is consumed: do not hand it down to MCP/CLI child processes (any casing).
      stripInheritedAuditKey(process.env);
    } catch (e) {
      console.error(`[codemode] audit: ${e instanceof Error ? e.message : String(e)}`);
      try { await mcpBridge?.closeAll(); } catch {}
      process.exit(EXIT_CODES.USAGE_ERROR);
    }
  }
  // A --serve-mcp entry with no upstream source starts fine but exposes an empty tools.*
  // inside run_code (same condition --doctor reports as AGENT_NO_UPSTREAMS). Say it once on
  // stderr at startup instead of leaving the host to discover it on the first failed call.
  // 'none' is the CLI sentinel for an empty list (createRegistry skips it), so it registers nothing
  // and must not count as a configured upstream when it arrives through CODEMODE_PLUGINS.
  const registeredPlugins = (list) => (Array.isArray(list) ? list : [])
    .filter((name) => { const key = String(name).trim(); return key !== '' && key !== 'none'; });
  const hasConfiguredUpstreams = Boolean(mcpBridge)
    || registeredPlugins(opts.plugins).length > 0
    || registeredPlugins(opts.externalPlugins).length > 0
    || Boolean(opts.manifestPath)
    || (Array.isArray(opts.externalPacks?.manifests) && opts.externalPacks.manifests.length > 0);
  if (opts.mode === 'serve-mcp' && !hasConfiguredUpstreams && !parseQuietEnv()) {
    process.stderr.write('[codemode] no upstreams configured: run_code exposes an empty tools.* — add --mcp-config <file> (see examples/upstreams.example.json) or check your host entries with --doctor\n');
  }

  if (opts.mode === 'serve-mcp' && opts.http) {
    let handle;
    try {
      handle = await startHttpServer({
        host: opts.httpHost ?? DEFAULT_HTTP_HOST,
        port: opts.httpPort ?? DEFAULT_HTTP_PORT,
        allowRemote: opts.allowRemote,
        authToken: opts.httpToken,
        lockFile: opts.httpLock,
        version: VERSION,
        registry,
        mcpBridge,
        outDir: resolveOutDirConfig(process.env, process.cwd(), opts.spillDir),
        alwaysSpill: opts.alwaysSpill,
        noSpill: opts.noSpill,
        compact: !opts.fullExplicit,
        redact: opts.redact,
        redactPatterns: opts.redactPatterns,
        projectionProfiles: opts.externalPacks?.projections ?? [],
        pluginProjectors: collectPluginProjectors(opts.externalPlugins),
        includeStack: opts.includeStack,
        allowTools: opts.allowTools,
        denyTools: opts.denyTools,
        readOnlyTools: opts.readOnlyTools,
        allowExec: opts.allowExec,
        denyExec: opts.denyExec,
        policy: opts.policy,
        allowDestructive: opts.allowDestructive,
        callTraceLimit: opts.callTraceLimit,
        timeoutMs: opts.timeoutMs,
        catalogLimit: opts.catalogLimit,
        spillIndex: opts.spillIndex,
        sandbox: opts.sandbox,
        sandboxOptions: {
          memoryMb: opts.sandboxMemoryMb ?? DEFAULT_SANDBOX_MEMORY_MB,
          stackKb: opts.sandboxStackKb ?? DEFAULT_SANDBOX_STACK_KB,
        },
        getCacheStats,
        auditor,
        quotas: quotaLimits,
      });
    } catch (e) {
      console.error(`[codemode] ${e instanceof Error ? e.message : String(e)}`);
      try { await mcpBridge?.closeAll(); } catch {}
      try { await auditor?.close(); } catch {}
      process.exit(EXIT_CODES.USAGE_ERROR);
    }
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      try { await handle.close(); } catch {}
      try { await mcpBridge?.closeAll(); } catch {}
      try { await auditor?.close(); } catch {}
      process.exit(0);
    };
    process.on('SIGINT', () => { void stop(); });
    process.on('SIGTERM', () => { void stop(); });
    await new Promise(() => {});
    return;
  }

  if (opts.mode === 'serve-mcp') {
    await runMcpServer({
      version: VERSION,
      registry,
      mcpBridge,
      outDir: resolveOutDirConfig(process.env, process.cwd(), opts.spillDir),
      alwaysSpill: opts.alwaysSpill,
      noSpill: opts.noSpill,
      compact: !opts.fullExplicit,
      redact: opts.redact,
      redactPatterns: opts.redactPatterns,
      includeStack: opts.includeStack,
      allowTools: opts.allowTools,
      denyTools: opts.denyTools,
      readOnlyTools: opts.readOnlyTools,
      allowExec: opts.allowExec,
      denyExec: opts.denyExec,
      policy: opts.policy,
      allowDestructive: opts.allowDestructive,
      callTraceLimit: opts.callTraceLimit,
      timeoutMs: opts.timeoutMs,
      catalogLimit: opts.catalogLimit,
      spillIndex: opts.spillIndex,
      sandbox: opts.sandbox,
      sandboxOptions: {
        memoryMb: opts.sandboxMemoryMb ?? DEFAULT_SANDBOX_MEMORY_MB,
        stackKb: opts.sandboxStackKb ?? DEFAULT_SANDBOX_STACK_KB,
      },
      getCacheStats,
      auditor,
      quotas: quotaLimits,
      projectionProfiles: opts.externalPacks?.projections ?? [],
      pluginProjectors: collectPluginProjectors(opts.externalPlugins),
    });
    return;
  }

  const compareBinary = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const isAllowed = makeAllowMatcher(opts.allowTools);
  const isDenied = makeDenyMatcher(opts.denyTools);
  const isPermitted = (name) => !isDenied(name) && isAllowed(name);

  if (opts.mode === 'list-tools') {
    try {
      const staticTools = registry.describe(opts.listFilter);
      const mcpResult = mcpBridge
        ? await mcpBridge.listAllWithStatus(opts.listFilter, { timeout: parseCatalogTimeoutMs() })
        : { tools: [], unavailable: [], unavailableReasons: {}, queriedCount: 0 };
      const visible = [...staticTools, ...mcpResult.tools]
        .filter((entry) => isPermitted(entry.name))
        .sort((a, b) => compareBinary(String(a.name ?? ''), String(b.name ?? '')))
        .map((entry) => {
          const signature = formatEntrySignature(entry, { getInferredType: mcpBridge?.getInferredType });
          if (opts.rawSchemas) return { ...entry, signature };
          const { outputSchema: _outputSchema, ...rest } = entry;
          return { ...rest, signature };
        });
      const hasSources = opts.plugins.length > 0 || Boolean(opts.manifestPath) || Boolean(mcpBridge);
      const helpers = opts.sandbox === 'quickjs'
        ? (opts.allowExec.length > 0
          ? [
            {
              name: 'execTool',
              signature: 'await execTool(toolName, cmd, args: string[], opts?)',
              description: 'Async (await): Execute a host-enforced --allow-exec CLI (canonical anti-TOCTOU resolution) and return the raw stdout string. Accepts opts: { timeout?, signal?, cwd? }.',
            },
            {
              name: 'execJson',
              signature: 'await execJson(toolName, cmd, args: string[], opts?)',
              description: 'Async (await): Execute a host-enforced --allow-exec CLI via execTool and return JSON.parse(stdout). Accepts opts: { timeout?, signal?, cwd? }.',
            },
            {
              name: 'callTool',
              signature: 'await callTool(name, input)',
              description: 'Async (await): Invoke any allowed catalog tool dynamically by name.',
            },
          ]
          : [
            {
              name: 'callTool',
              signature: 'await callTool(name, input)',
              description: 'Async (await): Invoke any allowed catalog tool dynamically by name.',
            },
          ])
        : [
          {
            name: 'execTool',
            signature: 'await execTool(toolName, cmd, args: string[], opts?)',
            description: 'Async (await): Execute an arbitrary CLI (execFile, no shell) and return the raw stdout string (NOT { stdout }). Accepts opts: { timeout?, signal?, cwd? }.',
          },
          {
            name: 'execJson',
            signature: 'await execJson(toolName, cmd, args: string[], opts?)',
            description: 'Async (await): Execute an arbitrary CLI via execTool and return JSON.parse(stdout). Accepts opts: { timeout?, signal?, cwd? }.',
          },
          {
            name: 'callTool',
            signature: 'await callTool(name, input)',
            description: 'Async (await): Invoke any allowed catalog tool dynamically by name.',
          },
        ];
      const total = visible.length;
      const offset = opts.listOffset;
      const explicitLimit = opts.listLimit !== null;
      const unbounded = opts.listAll;
      const itemCap = unbounded
        ? total
        : explicitLimit
          ? opts.listLimit
          : (!opts.listFilter ? DEFAULT_CLI_LIST_TOOLS_LIMIT : total);
      const remaining = Math.max(0, total - offset);
      const end = offset + Math.min(remaining, itemCap);
      const page = [];
      let usedChars = 0;
      for (let i = offset; i < end; i += 1) {
        const entry = visible[i];
        if (!unbounded && !explicitLimit) {
          const itemChars = safeJsonStringify(entry).length + 1;
          if (page.length > 0 && usedChars + itemChars > DEFAULT_CLI_LIST_TOOLS_MAX_CHARS) break;
          usedChars += itemChars;
        }
        page.push(entry);
      }
      const truncated = offset + page.length < total;
      const allowPluginsHint = opts.sandbox !== 'quickjs' || opts.allowCliPlugins;
      const noSourcesHint = allowPluginsHint
        ? (opts.sandbox === 'quickjs'
          ? 'no tool sources configured; pass --plugins gh,engram,moli,obscura, --mcp-config <file>, --mcp "alias=cmd", or --manifest <file>'
          : 'no tool sources configured; pass --plugins gh,engram,moli,obscura, --mcp-config <file>, --mcp "alias=cmd", or --manifest <file>; or use execTool/execJson directly for arbitrary CLIs')
        : 'no tool sources configured; pass --mcp-config <file>, --mcp "alias=cmd", or --manifest <file>';
      const payload = {
        tools: page,
        total,
        offset,
        truncated,
        ...(truncated ? {
          nextOffset: offset + page.length,
          hint: 'Output truncated; narrow with --filter <str> (or --list-tools <filter>), page with --offset <n> --limit <n>, or pass --all for the full catalog.',
        } : {}),
        helpers,
        ...(mcpResult.unavailable.length > 0 ? {
          unavailable: mcpResult.unavailable,
          ...(mcpResult.unavailableReasons && Object.keys(mcpResult.unavailableReasons).length > 0
            ? { unavailableReasons: mcpResult.unavailableReasons }
            : {}),
        } : {}),
        ...(visible.length === 0 && !hasSources && mcpResult.unavailable.length === 0
          ? { hint: noSourcesHint }
          : {}),
      };
      console.log(safeJsonStringify(payload, 2));
      if (!opts.listFilter && visible.length > LIST_TOOLS_NARROW_HINT_THRESHOLD && !parseQuietEnv()) {
        console.error(`[codemode] list-tools: ${visible.length} tools; narrow with --list-tools <filter> (showing ${page.length}/${visible.length}; also --filter/--limit/--offset/--all)`);
      }
      if (mcpResult.queriedCount > 0 && mcpResult.unavailable.length === mcpResult.queriedCount && visible.length === 0) {
        process.exitCode = EXIT_CODES.PROGRAM_ERROR;
      }
    } catch (e) {
      console.error(`[codemode] list-tools-failed: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = EXIT_CODES.PROGRAM_ERROR;
    } finally {
      await mcpBridge?.closeAll();
    }
    return;
  }

  let args = {};
  if (opts.argsJson !== undefined || opts.argsFile !== null) {
    try {
      args = loadCliArgs(opts);
    } catch (e) {
      console.error(`[codemode] ${e instanceof Error ? e.message : String(e)}`);
      process.exit(EXIT_CODES.USAGE_ERROR);
    }
  }

  const programLabel = (opts.mode === 'file' || opts.mode === 'body-file')
    ? basename(opts.programPath)
    : opts.mode === 'code'
      ? 'inline'
      : 'stdin';
  const spillStem = (opts.mode === 'file' || opts.mode === 'body-file')
    ? (basename(opts.programPath, extname(opts.programPath)) || programLabel)
    : programLabel;
  const outConfig = resolveOutDirConfig(process.env, process.cwd(), opts.spillDir);
  const rawMaxChars = process.env.CODEMODE_MAX_OUTPUT_CHARS
    ?? (Number.isInteger(opts.maxOutputChars) ? String(opts.maxOutputChars) : undefined);
  const parsedExplicitMaxChars = Number(rawMaxChars);
  const hasExplicitMaxChars = rawMaxChars !== undefined
    && String(rawMaxChars).trim() !== ''
    && Number.isFinite(parsedExplicitMaxChars)
    && parsedExplicitMaxChars >= 1;
  const maxChars = parseMaxChars(rawMaxChars, DEFAULT_CLI_MAX_CHARS);
  const maxBytes = hasExplicitMaxChars ? null : DEFAULT_CLI_MAX_BYTES;
  const spillThresholdBytes = (opts.noSpill || (hasExplicitMaxChars && maxChars > DEFAULT_CLI_MAX_CHARS))
    ? null
    : DEFAULT_CLI_SPILL_THRESHOLD_BYTES;

  let source;
  let sourceError;
  if (opts.mode === 'code') {
    source = opts.code;
  } else if (opts.mode === 'stdin') {
    try {
      source = await readStdin();
    } catch (e) {
      sourceError = e instanceof Error ? e : new Error(String(e));
    }
  } else if (opts.mode === 'body-file') {
    try {
      source = readFileSync(resolve(opts.programPath), 'utf8').replace(/^\uFEFF/, '');
    } catch (e) {
      sourceError = e instanceof Error ? e : new Error(String(e));
    }
  }

  // stdout is reserved exclusively for the final JSON envelope, and process.exit
  // stays blocked until rawExit(exitCode) so late timers/callbacks firing during
  // mcpBridge.closeAll() or stdout flush cannot kill the process with exit 0.
  const rawStdoutWrite = process.stdout.write.bind(process.stdout);
  const rawExit = process.exit.bind(process);
  const stderrWrite = process.stderr.write.bind(process.stderr);
  process.stdout.write = (chunk, encoding, callback) => {
    if (typeof encoding === 'function') {
      stderrWrite(chunk, encoding);
    } else if (encoding !== undefined) {
      stderrWrite(chunk, encoding, callback);
    } else {
      stderrWrite(chunk, callback);
    }
    return true;
  };
  process.exit = (code) => {
    let rendered;
    try {
      rendered = String(code ?? 0);
    } catch {
      rendered = '<unprintable>';
    }
    stderrWrite(`[codemode] ignored post-run process.exit(${rendered})\n`);
  };

  const cliController = new AbortController();
  let cliToolCalls = 0;
  let cliUpstreamChars = 0;
  let cliUpstreamBytes = 0;
  const cliSourceCounter = createCallSourceCounter();
  const cliTrace = trackCallSources(createCallTrace({ limit: opts.callTraceLimit }), cliSourceCounter);
  const mergedReadOnlyTools = [
    ...(mcpBridge && typeof mcpBridge.getReadOnlyToolSpecs === 'function' ? mcpBridge.getReadOnlyToolSpecs() : []),
    ...(Array.isArray(opts.readOnlyTools) ? opts.readOnlyTools : []),
  ];
  const cliPolicy = createPolicyState({
    allowDestructive: opts.allowDestructive,
    policy: opts.policy,
    readOnlyTools: mergedReadOnlyTools.length > 0 ? mergedReadOnlyTools : null,
    allowExec: opts.allowExec.length > 0 ? opts.allowExec : null,
    denyExec: opts.denyExec.length > 0 ? opts.denyExec : null,
  });
  const staticAnnotations = new Map();
  for (const entry of registry.describe()) staticAnnotations.set(entry.name, entry?.annotations ?? null);
  const cliAnnotationsFor = (name) => (staticAnnotations.has(name)
    ? staticAnnotations.get(name)
    : (mcpBridge && typeof mcpBridge.annotationsFor === 'function' ? mcpBridge.annotationsFor(name) : undefined));
  // B6: per-alias lazy catalog listing when an upstream tool is about to run (nothing
  // is listed at startup). Resolves to the failed alias (fail-closed) without waking other aliases.
  const knownMcpAliases = new Set(mcpBridge ? mcpBridge.aliases : []);
  const policyCatalogByAlias = new Map();
  // A mid-run notifications/tools/list_changed invalidates the cached per-alias listing, so the
  // next gated call re-lists and sees the upstream's current annotations instead of stale ones.
  const unsubscribeListChanged = mcpBridge && typeof mcpBridge.onToolsListChanged === 'function'
    ? mcpBridge.onToolsListChanged((alias) => {
      if (typeof alias === 'string' && alias.length > 0) policyCatalogByAlias.delete(alias);
    })
    : null;
  const ensureAnnotations = (alias) => {
    if (!mcpBridge || typeof alias !== 'string' || alias.length === 0) return Promise.resolve(new Set());
    if (!knownMcpAliases.has(alias)) return Promise.resolve(new Set([alias]));
    if (!policyCatalogByAlias.has(alias)) {
      const promise = mcpBridge.listTools(alias, { timeout: parseCatalogTimeoutMs(), signal: cliController.signal })
        .then(() => new Set())
        .catch(() => new Set([alias]));
      policyCatalogByAlias.set(alias, promise);
    }
    return policyCatalogByAlias.get(alias);
  };
  const dispatch = createRunDispatch({ auditor, noCache: opts.noCache, quotas: quotaLimits });
  const scopedRegistry = createScopedTools(registry, {
    signal: cliController.signal,
    isAllowed,
    isDenied,
    dispatch,
    policy: cliPolicy,
    annotationsFor: cliAnnotationsFor,
    ensureAnnotations,
    onToolCall: (name, input) => { cliToolCalls += 1; return cliTrace.begin(name, input); },
    onToolResult: (name, val, token) => {
      const measured = measurePayload(val);
      cliUpstreamChars += measured.chars;
      cliUpstreamBytes += measured.bytes;
      cliTrace.end(name, val, token);
    },
  });
  const runUnavailable = new Set();
  const cliListTools = async (filter) => {
    const staticTools = registry.describe(filter);
    const mcpResult = mcpBridge
      ? await mcpBridge.listAllWithStatus(filter, { timeout: parseCatalogTimeoutMs(), signal: cliController.signal })
      : { tools: [], unavailable: [] };
    for (const alias of mcpResult.unavailable) {
      runUnavailable.add(alias);
    }
    return sortToolsForFilter(
      [...staticTools, ...mcpResult.tools].filter((entry) => isPermitted(entry.name)),
      filter,
    ).map((entry) => ({
      name: entry.name,
      description: entry.description,
      params: entry.params,
      signature: formatEntrySignature(entry, { getInferredType: mcpBridge?.getInferredType }),
    }));
  };
  const cliCallTool = async (name, input, callOpts) => {
    const toolName = String(name);
    if (isDenied(toolName)) {
      dispatch?.denied(toolName, input);
      throw new ToolDeniedError(toolName);
    }
    if (!isAllowed(toolName)) {
      dispatch?.denied(toolName, input);
      throw new ToolDeniedError(toolName, `tool not allowed by --allow-tools: ${toolName}`);
    }
    assertKnownMcpAlias(toolName, mcpBridge, opts.denyTools, (name) => staticAnnotations.has(name));
    // callTool dispatches on the unscoped registry, so this is the only policy check on this path.
    await gateUpstreamTool({ policy: cliPolicy, name: toolName, annotationsFor: cliAnnotationsFor, ensureAnnotations });
    const callSignal = mergeSignals(cliController.signal, callOpts?.signal);
    let traceToken;
    const invoke = (inp, extraSignal, budget) => {
      cliToolCalls += 1;
      traceToken = cliTrace.begin(toolName, inp);
      const merged = { ...(callOpts ?? {}), signal: extraSignal ? mergeSignals(callSignal, extraSignal) : callSignal };
      if (budget !== null && budget !== undefined) merged[QUOTA_BUDGET] = budget;
      return registry.call(toolName, inp, merged);
    };
    const res = await (dispatch ? dispatch.call(toolName, input ?? {}, invoke, cliController.signal) : invoke(input ?? {}));
    const measured = measurePayload(res);
    cliUpstreamChars += measured.chars;
    cliUpstreamBytes += measured.bytes;
    cliTrace.end(toolName, res, traceToken);
    return res;
  };

  let outcome;
  let cliTimeoutTimer = null;
  try {
    if (Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0) {
      cliTimeoutTimer = setTimeout(() => {
        cliController.abort(new ExecutionTimeoutError(opts.timeoutMs, programLabel));
      }, opts.timeoutMs);
    }
    try {
      outcome = await executeProgram({
        mode: opts.mode === 'file' ? 'file' : 'code',
        source,
        programPath: opts.programPath,
        args,
        registry: scopedRegistry,
        spill: createSpillHelper(outConfig),
        outDir: outConfig,
        alwaysSpill: opts.alwaysSpill,
        noSpill: opts.noSpill,
        compact: opts.compact,
        redact: opts.redact,
        redactPatterns: opts.redactPatterns,
        project: opts.projectFromConfig ?? true,
        projectionProfiles: opts.externalPacks?.projections ?? [],
        pluginProjectors: collectPluginProjectors(opts.externalPlugins),
        includeStack: opts.includeStack,
        label: programLabel,
        spillStem,
        version: VERSION,
        maxChars,
        maxBytes,
        spillThresholdBytes,
        timeoutMs: opts.timeoutMs,
        signal: cliController.signal,
        listTools: cliListTools,
        callTool: cliCallTool,
        dispatch,
        policy: cliPolicy,
        getUnavailable: () => [...runUnavailable],
        getToolCallCount: () => cliToolCalls,
        getUpstreamChars: () => cliUpstreamChars,
        getUpstreamBytes: () => cliUpstreamBytes,
        getQuotaStats: () => dispatch?.quotaStats?.() ?? null,
        getCacheStats,
        callTrace: cliTrace,
        getCallTrace: () => cliTrace.snapshot(),
        getPolicyStats: () => cliPolicy.stats(),
        isolateProcess: true,
        sandbox: opts.sandbox,
        sandboxOptions: {
          memoryMb: opts.sandboxMemoryMb ?? DEFAULT_SANDBOX_MEMORY_MB,
          stackKb: opts.sandboxStackKb ?? DEFAULT_SANDBOX_STACK_KB,
        },
        emptySourceMessage: opts.mode === 'stdin'
          ? 'stdin program is empty'
          : opts.mode === 'body-file'
            ? 'body file is empty'
            : undefined,
        sourceError,
      });
    } finally {
      if (cliTimeoutTimer) clearTimeout(cliTimeoutTimer);
      try { await mcpBridge?.closeAll(); } finally { await auditor?.close(); }
      try { unsubscribeListChanged?.(); } catch {}
    }

    const spillBasename = outcome.spillPath ? basename(outcome.spillPath) : null;
    const { text: shown, truncated } = formatBoundedEnvelope(outcome, {
      compact: opts.compact,
      hint: spillBasename
        ? `Truncated; always pass spill.path: spill.read("${spillBasename}") or spill.grep({ pattern, path }).`
        : 'Truncated; output exceeded limit.',
    });
    const outPath = outcome.spillPath;
    const spillNote = outPath
      ? `; full output: ${outPath}`
      : outcome.spillError
        ? `; spill-failed: ${outcome.spillError}`
        : '';
    const outBytes = Buffer.byteLength(outcome.text, 'utf8');
    const shownBytes = Buffer.byteLength(shown, 'utf8');
    const runSources = cliSourceCounter.entries();
    const runFailure = !outcome.ok && outcome.envelope?.error
      ? (() => {
        const failedTool = typeof outcome.envelope.error.toolName === 'string' && outcome.envelope.error.toolName.trim() !== ''
          ? outcome.envelope.error.toolName
          : null;
        const src = failedTool ? classifyCallSource(failedTool) : null;
        return {
          code: outcome.timedOut
            ? 'TIMEOUT'
            : (outcome.envelope.error.code || outcome.envelope.error.kind || 'ERROR'),
          ...(src ?? {}),
        };
      })()
      : null;
    const runSavings = computeRunSavings({
      toolCalls: outcome.envelope?.stats?.toolCalls ?? 0,
      compact: opts.compact,
      fullBytes: outBytes,
      shownBytes,
      cacheStats: outcome.envelope?.stats?.cache ?? null,
      spillBytes: outPath ? outBytes : 0,
      avoidedChars: outcome.envelope?.stats?.context?.avoidedChars ?? 0,
      sources: runSources,
      failure: runFailure,
    });
    if (!opts.noTelemetry) {
      recordLocalSavings(runSavings, { env: process.env, cwd: process.cwd() });
    }
    const overBytes = maxBytes !== null && outBytes > maxBytes;
    const diagTruncated = opts.compact ? truncated : (truncated || outcome.truncated);
    const diagChars = opts.compact ? shown.length : outcome.text.length;
    const diagLine = diagTruncated
      ? (overBytes && outcome.text.length <= maxChars
        ? `[codemode] v${VERSION} output-limit: ${outBytes} bytes > ${maxBytes}${spillNote}\n`
        : `[codemode] v${VERSION} output-limit: ${outcome.text.length} chars > ${maxChars}${spillNote}\n`)
      : `[codemode] v${VERSION} ${diagChars} chars${spillNote}\n`;
    const savingsLine = opts.showSavings && !opts.noTelemetry ? formatRunSavingsLine(runSavings) : '';

    const exitCode = outcome.ok
      ? EXIT_CODES.OK
      : outcome.timedOut
        ? EXIT_CODES.TIMEOUT
        : outcome.exitBlocked
          ? EXIT_CODES.EXIT_BLOCKED
          : EXIT_CODES.PROGRAM_ERROR;

    process.exitCode = exitCode;
    await writeAndFlush(process.stdout, rawStdoutWrite, `${shown}\n`);
    if (!parseQuietEnv()) {
      await writeAndFlush(process.stderr, stderrWrite, `${diagLine}${savingsLine}`);
    }
    rawExit(exitCode);
  } catch (e) {
    // The daemon replaces process.exit with a sentinel throw: let it unwind untouched instead
    // of reporting it as a fatal program error and exiting with code 1.
    if (e && e[DAEMON_EXIT_SENTINEL]) throw e;
    process.exitCode = EXIT_CODES.PROGRAM_ERROR;
    await writeAndFlush(process.stderr, stderrWrite, `[codemode] fatal: ${e instanceof Error ? e.message : String(e)}\n`);
    rawExit(EXIT_CODES.PROGRAM_ERROR);
  }
}

const DAEMON_EXIT_SENTINEL = Symbol('codemode.daemon.exit');

// Module-private flag table used only by daemon forwarding to avoid mistaking flag values
// (e.g. `wrap --grep '--daemon'` or `--daemon wrap --grep '--http'`) for CLI options.
const DAEMON_VALUE_TAKING_FLAGS = new Set([
  '--agents', '--allow-exec', '--allow-tools', '--args-file', '--audit-actor', '--audit-log',
  '--backup', '--backup-dir', '--body-file', '--cache', '--cache-ttl', '--call-trace-limit',
  '--catalog-limit', '--check-profile', '--code', '-e', '--config', '--daemon-idle-ms',
  '--daemon-socket', '--deny-exec', '--deny-servers', '--deny-tools', '--dir', '--enforce-mode',
  '--estimate-cost', '--execute-plan', '--filter', '--format', '--grep', '--head', '--hook-eval',
  '--host', '--http-lock', '--http-token', '--install-skill', '--keep-direct', '--limit',
  '--manifest', '--max-inflight', '--max-items', '--max-line-chars', '--max-tool-calls',
  '--max-upstream-bytes', '--mcp', '--mcp-config', '--name', '--offset', '--pack', '--path',
  '--plugin-dir', '--plugins', '--policy', '--port', '--preset', '--print-hook', '--profile',
  '--readonly-tools', '--redact-pattern', '--replay-store', '--sandbox', '--sandbox-memory-mb',
  '--sandbox-stack-kb', '--since', '--skill-path', '--skills', '--spill-dir',
  '--subcall-timeout-ms', '--tail', '--target', '--threshold', '--timeout-ms',
  '--upstreams-file', '--verify-audit', '--verify-plan',
]);

const DAEMON_OPTIONAL_VALUE_FLAGS = new Set([
  '--agents-rule', '--list-tools', '--print-profile', '--print-skill',
]);

function daemonConsumesNextValue(token, nextToken) {
  if (DAEMON_VALUE_TAKING_FLAGS.has(token)) return true;
  if (DAEMON_OPTIONAL_VALUE_FLAGS.has(token)) {
    return typeof nextToken === 'string' && !nextToken.startsWith('-') && nextToken.trim().length > 0;
  }
  return false;
}

function isInvalidDaemonSocketValue(value) {
  return typeof value !== 'string' || value.trim().length === 0 || value.startsWith('--');
}

function isImplicitRecipeBoundary(tokens, index, state) {
  const tok = tokens[index];
  if (typeof tok !== 'string') return false;
  if (!state.recipe) {
    if (tok === 'test' || tok === 'build' || tok === 'wrap') {
      state.recipe = tok;
    }
    return false;
  }
  if (tok.startsWith('-')) return false;
  const cmdBase = basename(tok).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
  return RECIPE_IMPLICIT_COMMANDS.has(cmdBase) || (cmdBase === 'node' && state.recipe === 'test');
}

function extractDaemonClientArgs(argv) {
  let forward = false;
  const args = [];
  let socket = null;
  const recipeState = { recipe: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--' || isImplicitRecipeBoundary(argv, i, recipeState)) {
      args.push(...argv.slice(i));
      break;
    }
    if (a === '--daemon') {
      forward = true;
      continue;
    }
    if (a === '--daemon-socket') {
      const value = argv[i + 1];
      if (isInvalidDaemonSocketValue(value)) {
        return { forward: false, args, socket, error: '--daemon-socket requires a non-empty socket path' };
      }
      socket = value;
      i += 1;
      continue;
    }
    if (a.startsWith('--daemon-socket=')) {
      const value = a.slice('--daemon-socket='.length);
      if (isInvalidDaemonSocketValue(value)) {
        return { forward: false, args, socket, error: '--daemon-socket requires a non-empty socket path' };
      }
      socket = value;
      continue;
    }
    if (a === '--daemon-idle-ms') {
      const value = argv[i + 1];
      if (typeof value !== 'string' || value.length === 0) {
        return { forward: false, args, socket, error: '--daemon-idle-ms requires a value' };
      }
      i += 1;
      continue;
    }
    if (a.startsWith('--daemon-idle-ms=')) {
      const value = a.slice('--daemon-idle-ms='.length);
      if (value.length === 0) return { forward: false, args, socket, error: '--daemon-idle-ms requires a value' };
      continue;
    }
    args.push(a);
    if (daemonConsumesNextValue(a, argv[i + 1]) && i + 1 < argv.length) {
      args.push(argv[++i]);
    }
  }
  if (!forward) return { forward: false, args: argv, socket: null, error: null };
  return { forward: true, args, socket, error: null };
}

const DAEMON_FORBIDDEN_COMMAND_MODES = new Set(['daemon', 'hook-eval', 'print-hook', 'install-skill', 'init', 'setup', 'migrate']);

// Returns the offending token/mode when the inner invocation must not run inside the daemon.
// Skips values consumed by value-taking options (stopping at `--`) so e.g. `--grep '--http'`
// is never mistaken for a server flag.
function forbiddenDaemonForward(args, env = process.env) {
  if (env && typeof env === 'object') {
    for (const key of ['CODEMODE_PLUGIN_DIR', 'MCP_CODE_MODE_PLUGIN_DIRS']) {
      if (typeof env[key] === 'string' && env[key].trim().length > 0) return key;
    }
  }
  const stop = args.indexOf('--');
  const head = stop === -1 ? args : args.slice(0, stop);
  const scanHead = [];
  const recipeState = { recipe: null };
  for (let i = 0; i < head.length; i += 1) {
    const token = head[i];
    if (isImplicitRecipeBoundary(head, i, recipeState)) break;
    scanHead.push(token);
    if (token === '-' || token === '--stdin') return token === '-' ? '-' : '--stdin';
    if (token.startsWith('--')) {
      const name = token.slice(2).split('=')[0];
      if (name === 'serve-mcp' || name === 'http') return token;
      if (name === 'plugin-dir') return '--plugin-dir';
    }
    if (daemonConsumesNextValue(token, head[i + 1]) && i + 1 < head.length) {
      scanHead.push(head[i + 1]);
      i += 1;
      continue;
    }
  }
  let parsed = null;
  try {
    parsed = parseCliArgs(args, env);
  } catch {
    parsed = null;
  }
  if (parsed && parsed.mode === 'stdin') return scanHead.includes('--stdin') ? '--stdin' : '-';
  if (parsed && DAEMON_FORBIDDEN_COMMAND_MODES.has(parsed.mode)) return parsed.mode;
  if (!parsed) {
    for (let i = 0; i < scanHead.length; i += 1) {
      const token = scanHead[i];
      if (token === '-') return '-';
      if (daemonConsumesNextValue(token, scanHead[i + 1]) && i + 1 < scanHead.length) {
        i += 1;
      }
    }
  }
  return null;
}

function formatDaemonForwardRejection(blocked) {
  if (blocked === '-' || blocked === '--stdin') {
    return `cannot forward stdin program mode (${blocked}) through --daemon; run it directly without --daemon`;
  }
  if (blocked === '--plugin-dir' || blocked === 'CODEMODE_PLUGIN_DIR' || blocked === 'MCP_CODE_MODE_PLUGIN_DIRS') {
    return `cannot forward ${blocked} through --daemon; external plugin module state is not isolated across warm jobs — run it directly without --daemon`;
  }
  return `cannot forward ${blocked} through --daemon; run it directly without --daemon`;
}

function computeDaemonJobTimeoutMs(args, env = process.env) {
  const rawOverride = env && typeof env.CODEMODE_DAEMON_REQUEST_TIMEOUT_MS === 'string'
    ? env.CODEMODE_DAEMON_REQUEST_TIMEOUT_MS.trim()
    : '';
  if (/^[1-9]\d*$/.test(rawOverride)) {
    return Number(rawOverride);
  }
  let requestedTimeoutMs = 120_000;
  let isHeavyRecipe = false;
  try {
    const parsed = parseCliArgs(args, env);
    if (Number.isFinite(parsed.timeoutMs) && parsed.timeoutMs > 0) {
      requestedTimeoutMs = parsed.timeoutMs;
    }
    if (parsed.mode === 'recipe' && (parsed.recipeName === 'test' || parsed.recipeName === 'build')) {
      isHeavyRecipe = true;
    }
  } catch {
    /* keep default 120s budget if args fail parsing */
  }
  // Default wait budget covers one job's allowance plus a 60s margin.
  // For deep FIFO queues, callers can raise it via CODEMODE_DAEMON_REQUEST_TIMEOUT_MS.
  const baseFloor = isHeavyRecipe ? 300_000 : 180_000;
  return Math.max(baseFloor, requestedTimeoutMs + 60_000);
}

async function runDaemonForward(args, socketPath) {
  const daemon = await import('./daemon.mjs');
  const blocked = forbiddenDaemonForward(args, process.env);
  if (blocked) {
    console.error(`[codemode] ${formatDaemonForwardRejection(blocked)}`);
    process.exitCode = EXIT_CODES.USAGE_ERROR;
    return;
  }
  const paths = daemon.resolveDaemonPaths({ socketPath, env: process.env });
  const token = daemon.readDaemonToken(paths.tokenFile);
  if (!token || !(await daemon.probeDaemon(paths.socket, 300))) {
    console.error(`[codemode] daemon is not running at ${paths.socket}; start it with: mcp-code-mode daemon start`);
    process.exitCode = EXIT_CODES.USAGE_ERROR;
    return;
  }
  let response;
  try {
    response = await daemon.daemonRequest({
      socketPath: paths.socket,
      timeoutMs: computeDaemonJobTimeoutMs(args, process.env),
      connectTimeoutMs: daemon.DAEMON_DEFAULT_CONNECT_TIMEOUT_MS,
      request: {
        v: daemon.DAEMON_PROTOCOL_VERSION,
        token,
        method: 'run',
        argv: args,
        cwd: process.cwd(),
        env: { ...process.env },
      },
    });
  } catch (e) {
    console.error(`[codemode] ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = EXIT_CODES.USAGE_ERROR;
    return;
  }
  if (!response || response.ok !== true) {
    const code = response && response.code ? ` (${response.code})` : '';
    console.error(`[codemode] ${response && response.error ? response.error : 'daemon request failed'}${code}`);
    process.exitCode = EXIT_CODES.USAGE_ERROR;
    return;
  }
  const decodeStream = (data, enc) => {
    if (typeof data !== 'string' || data.length === 0) return null;
    return Buffer.from(data, enc === 'base64' ? 'base64' : 'utf8');
  };
  const outBuf = decodeStream(response.stdout, response.stdoutEncoding);
  if (outBuf && outBuf.length > 0) {
    await writeAndFlush(process.stdout, process.stdout.write.bind(process.stdout), outBuf);
  }
  const errBuf = decodeStream(response.stderr, response.stderrEncoding);
  if (errBuf && errBuf.length > 0) {
    await writeAndFlush(process.stderr, process.stderr.write.bind(process.stderr), errBuf);
  }
  const jobExitCode = Number.isInteger(response.exitCode) ? response.exitCode : EXIT_CODES.PROGRAM_ERROR;
  if (response.stdoutTruncated || response.stderrTruncated) {
    const streams = [response.stdoutTruncated ? 'stdout' : null, response.stderrTruncated ? 'stderr' : null].filter(Boolean).join('/');
    await writeAndFlush(
      process.stderr,
      process.stderr.write.bind(process.stderr),
      `[codemode] warning: daemon ${streams} truncated at 4 MiB per stream; run without --daemon for untruncated output\n`,
    );
    process.exitCode = jobExitCode !== 0 ? jobExitCode : EXIT_CODES.PROGRAM_ERROR;
    return;
  }
  process.exitCode = jobExitCode;
}

async function runDaemonCli(opts) {
  const daemon = await import('./daemon.mjs');
  const paths = daemon.resolveDaemonPaths({ socketPath: opts.daemonSocket ?? null, env: process.env });
  const idleMs = opts.daemonIdleMs === null || opts.daemonIdleMs === undefined ? daemon.DAEMON_DEFAULT_IDLE_MS : opts.daemonIdleMs;
  const fail = (message, code = EXIT_CODES.USAGE_ERROR) => {
    console.error(`[codemode] ${message}`);
    process.exitCode = code;
  };

  if (opts.daemonAction === 'serve') {
    // Capture the original exit function before any job can swap process.exit.
    const daemonExit = process.exit.bind(process);
    let server;
    try {
      server = daemon.createDaemonServer({
        socketPath: paths.socket,
        tokenFile: paths.tokenFile,
        idleMs,
        version: VERSION,
        runJob: executeDaemonJob,
        validateArgv: (jobArgv, jobEnv) => forbiddenDaemonForward(jobArgv, jobEnv),
        onShutdown: () => daemonExit(0),
      });
      await server.ready;
    } catch (e) {
      const usage = e && e.code === daemon.DAEMON_CODES.ALREADY_RUNNING;
      fail(e instanceof Error ? e.message : String(e), usage ? EXIT_CODES.USAGE_ERROR : EXIT_CODES.PROGRAM_ERROR);
      return;
    }
    // Leave no stale socket or token behind on an unexpected process exit (idempotent, best effort).
    process.on('exit', () => { daemon.removeDaemonFiles({ socketPath: paths.socket, tokenFile: paths.tokenFile }); });
    const shutdown = () => { void server.close().then(() => daemonExit(0)); };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
    // A stray error in one job must never take the shared daemon down: log one sanitized
    // line to the real stderr (captured before jobs swap process.stderr.write) and stay alive.
    const daemonStderrWrite = process.stderr.write.bind(process.stderr);
    const reportFatal = (kind) => (e) => {
      const raw = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      const line = raw.replace(/\s+/g, ' ').trim().slice(0, 300);
      try { daemonStderrWrite(`[codemode] daemon ignored ${kind}: ${line}\n`); } catch { /* ignore */ }
    };
    process.on('uncaughtException', reportFatal('uncaughtException'));
    process.on('unhandledRejection', reportFatal('unhandledRejection'));
    process.exitCode = EXIT_CODES.OK;
    return;
  }

  if (opts.daemonAction === 'start') {
    if (!paths.isPipe) {
      let st = null;
      try {
        st = lstatSync(paths.socket);
      } catch (e) {
        if (!e || e.code !== 'ENOENT') throw e;
      }
      if (st && !st.isSocket()) {
        fail(`refusing to replace a path that is not a socket: ${paths.socket}`);
        return;
      }
    }
    if (await daemon.probeDaemon(paths.socket, 300)) {
      fail(`daemon already running at ${paths.socket}`);
      return;
    }
    const { spawn } = await import('node:child_process');
    const existedBefore = (p) => {
      try { lstatSync(p); return true; } catch { return false; }
    };
    const preexistingSocket = existedBefore(paths.socket);
    const preexistingToken = existedBefore(paths.tokenFile);
    const childSocketArg = typeof paths.requested === 'string' && paths.requested.length > 0 && !/^\\\\\.\\pipe\\/i.test(paths.requested)
      ? resolve(paths.requested)
      : (paths.requested ?? paths.socket);
    const childArgs = [process.argv[1], 'daemon', 'serve', '--daemon-socket', childSocketArg, '--daemon-idle-ms', String(idleMs)];
    const child = spawn(process.execPath, childArgs, { detached: true, stdio: 'ignore', env: process.env, cwd: process.cwd() });
    let childExited = false;
    child.once('exit', () => { childExited = true; });
    child.unref();
    const deadline = Date.now() + 5000;
    let status = null;
    while (Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 25));
      if (childExited) break;
      if (!(await daemon.probeDaemon(paths.socket, 200))) continue;
      const token = daemon.readDaemonToken(paths.tokenFile);
      if (!token) continue;
      try {
        const probe = await daemon.daemonRequest({ socketPath: paths.socket, request: { v: daemon.DAEMON_PROTOCOL_VERSION, token, method: 'status' }, timeoutMs: 2000 });
        if (probe && probe.ok === true) {
          if (child.pid && probe.pid && probe.pid !== child.pid) {
            break;
          }
          status = probe;
          break;
        }
      } catch {
        /* socket still warming up */
      }
    }
    if (!status) {
      // Never leave an untracked daemon or half-created socket/token behind after a failed start.
      if (!childExited) {
        try { child.kill('SIGTERM'); } catch { /* already gone */ }
        const killDeadline = Date.now() + 1000;
        while (!childExited && Date.now() < killDeadline) {
          await new Promise((res) => setTimeout(res, 25));
        }
        if (!childExited) {
          try { child.kill('SIGKILL'); } catch { /* already gone */ }
          await new Promise((res) => setTimeout(res, 25));
        }
      }
      // Only clean up entries this start created, and only when nothing is actually listening
      // (a concurrent start may have won the race; a pre-existing symlink must stay untouched).
      if (!(await daemon.probeDaemon(paths.socket, 200))) {
        daemon.removeDaemonFiles({
          socketPath: preexistingSocket ? null : paths.socket,
          tokenFile: preexistingToken ? null : paths.tokenFile,
        });
      }
      fail(`daemon did not start at ${paths.socket}`);
      return;
    }
    if (opts.json) {
      console.log(JSON.stringify(status && status.ok === true ? status : { ok: true, socket: paths.socket }));
    } else {
      console.log(`daemon listening on ${paths.socket}${status && status.pid ? ` (pid ${status.pid})` : ''}`);
    }
    process.exitCode = EXIT_CODES.OK;
    return;
  }

  if (opts.daemonAction === 'stop') {
    const token = daemon.readDaemonToken(paths.tokenFile);
    if (!token || !(await daemon.probeDaemon(paths.socket, 300))) {
      fail('daemon is not running', EXIT_CODES.PROGRAM_ERROR);
      return;
    }
    let response = null;
    try {
      response = await daemon.daemonRequest({ socketPath: paths.socket, request: { v: daemon.DAEMON_PROTOCOL_VERSION, token, method: 'shutdown' }, timeoutMs: 5000 });
    } catch (e) {
      response = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    if (!response || response.ok !== true) {
      fail(response && response.error ? response.error : 'daemon shutdown failed');
      return;
    }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (!(await daemon.probeDaemon(paths.socket, 100))) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (await daemon.probeDaemon(paths.socket, 200)) {
      fail(`daemon did not stop within 5000 ms at ${paths.socket}`, EXIT_CODES.PROGRAM_ERROR);
      return;
    }
    if (opts.json) console.log(JSON.stringify({ ok: true, stopping: true, socket: paths.socket }));
    else console.log(`daemon stopped (${paths.socket})`);
    process.exitCode = EXIT_CODES.OK;
    return;
  }

  const token = daemon.readDaemonToken(paths.tokenFile);
  let status = null;
  if (token && (await daemon.probeDaemon(paths.socket, 300))) {
    try {
      status = await daemon.daemonRequest({ socketPath: paths.socket, request: { v: daemon.DAEMON_PROTOCOL_VERSION, token, method: 'status' } });
    } catch {
      status = null;
    }
  }
  if (!status || status.ok !== true) {
    if (opts.json) console.log(JSON.stringify({ ok: false, code: daemon.DAEMON_CODES.NOT_RUNNING, error: 'daemon is not running', socket: paths.socket }));
    else console.error('[codemode] daemon is not running');
    process.exitCode = EXIT_CODES.PROGRAM_ERROR;
    return;
  }
  console.log(JSON.stringify(status));
  process.exitCode = EXIT_CODES.OK;
}

function makeCaptureSink(limit) {
  const sink = { chunks: [], bytes: 0, truncated: false };
  sink.write = (chunk, encoding, callback) => {
    let enc = encoding;
    let cb = callback;
    if (typeof enc === 'function') {
      cb = enc;
      enc = undefined;
    }
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : chunk instanceof Uint8Array
        ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        : Buffer.from(String(chunk), typeof enc === 'string' ? enc : 'utf8');
    if (sink.bytes < limit) {
      const room = limit - sink.bytes;
      if (buf.length > room) {
        sink.chunks.push(buf.subarray(0, room));
        sink.bytes += room;
        sink.truncated = true;
      } else {
        sink.chunks.push(buf);
        sink.bytes += buf.length;
      }
    } else {
      sink.truncated = true;
    }
    if (typeof cb === 'function') cb();
    return true;
  };
  sink.buffer = () => (sink.chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(sink.chunks, sink.bytes));
  sink.text = () => sink.buffer().toString('utf8');
  return sink;
}

async function executeDaemonJob({ argv, cwd, env }) {
  const daemon = await import('./daemon.mjs');
  const { format: utilFormat } = await import('node:util');
  const out = makeCaptureSink(daemon.DAEMON_MAX_OUTPUT_BYTES);
  const err = makeCaptureSink(daemon.DAEMON_MAX_OUTPUT_BYTES);
  const prevArgv = process.argv;
  // Keep the same process.env object (modules holding a reference must never see a stale or
  // another job's snapshot): mutate keys in place and restore the original set/values in finally.
  const prevEnvEntries = new Map();
  for (const [key, value] of Object.entries(process.env)) prevEnvEntries.set(key, value);
  const prevCwd = process.cwd();
  const prevOutWrite = process.stdout.write;
  const prevErrWrite = process.stderr.write;
  const prevConsole = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
  };
  const prevExit = process.exit;
  const prevExitCode = process.exitCode;
  const prevUmask = process.umask();
  const prevListeners = new Map();
  for (const name of process.eventNames()) prevListeners.set(name, new Set(process.rawListeners(name)));
  let exitCode = null;
  try {
    process.argv = [prevArgv[0], prevArgv[1], ...argv];
    if (cwd && cwd !== prevCwd) process.chdir(cwd);
    for (const key of Object.keys(process.env)) {
      if (!(key in env)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(env)) {
      if (process.env[key] !== value) process.env[key] = value;
    }
    process.stdout.write = out.write;
    process.stderr.write = err.write;
    // Bun's console.* writes bypass process.stdout/stderr.write, so redirect them explicitly.
    console.log = (...a) => { out.write(`${utilFormat(...a)}\n`); };
    console.info = (...a) => { out.write(`${utilFormat(...a)}\n`); };
    console.warn = (...a) => { err.write(`${utilFormat(...a)}\n`); };
    console.error = (...a) => { err.write(`${utilFormat(...a)}\n`); };
    process.exit = (code = 0) => {
      const signal = new Error('daemon job exit');
      signal[DAEMON_EXIT_SENTINEL] = true;
      signal.exitCode = Number.isFinite(Number(code)) ? Number(code) : 0;
      throw signal;
    };
    await runCliMain();
  } catch (e) {
    if (e && e[DAEMON_EXIT_SENTINEL]) {
      exitCode = e.exitCode;
    } else {
      err.write(`[codemode] fatal: ${e instanceof Error ? e.message : String(e)}\n`);
      exitCode = EXIT_CODES.PROGRAM_ERROR;
    }
  } finally {
    if (exitCode === null && Number.isInteger(process.exitCode)) exitCode = process.exitCode;
    process.argv = prevArgv;
    for (const key of Object.keys(process.env)) {
      if (!prevEnvEntries.has(key)) delete process.env[key];
    }
    for (const [key, value] of prevEnvEntries) {
      if (process.env[key] !== value) process.env[key] = value;
    }
    process.stdout.write = prevOutWrite;
    process.stderr.write = prevErrWrite;
    console.log = prevConsole.log;
    console.info = prevConsole.info;
    console.warn = prevConsole.warn;
    console.error = prevConsole.error;
    process.exit = prevExit;
    process.exitCode = prevExitCode;
    // Drop every event listener the job registered (SIGINT/SIGTERM/exit hooks) so they never
    // accumulate across warm jobs; listeners present before the job (the daemon's own) stay.
    for (const name of process.eventNames()) {
      const before = prevListeners.get(name);
      for (const listener of process.rawListeners(name)) {
        if (!before || !before.has(listener)) {
          try { process.removeListener(name, listener); } catch { /* ignore */ }
        }
      }
    }
    try { process.umask(prevUmask); } catch { /* ignore */ }
    if (process.cwd() !== prevCwd) {
      try { process.chdir(prevCwd); } catch { /* ignore */ }
    }
  }
  if (exitCode === null) exitCode = 0;
  return { exitCode, stdout: out.buffer(), stderr: err.buffer(), stdoutTruncated: out.truncated, stderrTruncated: err.truncated };
}

export async function runCliMain() {
  await main();
}

if (isDirectCliRun()) {
  runCliMain().catch((e) => {
    console.error(`[codemode] fatal: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  });
}
