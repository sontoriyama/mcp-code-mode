import { spawn, spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { buildSpawnSpec } from './core.mjs';
import { redactText } from './redact.mjs';
import { safeJsonStringify } from './serializer.mjs';
import { JSON_ENVELOPE_MARKER } from './envelope-marker.mjs';
import { computeEnvelopeSavingsWithText } from './savings.mjs';
import { createSpillStreamWriter, writeSpillArtifact } from './spill.mjs';
import { computeWrapDiff, hasRecipeHistory, historyKey, lastTestKey, loadRecipeHistory, saveRecipeHistory, withRecipeHistoryLock } from './recipe-history.mjs';
import { buildRerunCommand, detectTestRunner, ensureNodeTapReporter, looksLikeNodeTestOutput, parseRunnerOutput, unwrapPackageRunner } from './recipe-runners.mjs';
import { findPluginRecipe } from './plugin-loader.mjs';
import { normalizeOutput } from './wrap-normalize.mjs';
import {
  summarizeBiomeOutput,
  summarizeFlyLogsOutput,
  summarizeGhJsonOutput,
  summarizeTypecheckOutput,
  summarizeViteBuildOutput,
  summarizeWrapPreset,
} from './wrap-presets.mjs';

export {
  summarizeBiomeOutput,
  summarizeFlyLogsOutput,
  summarizeGhJsonOutput,
  summarizeTypecheckOutput,
  summarizeViteBuildOutput,
  summarizeWrapPreset,
};

import { BUILTIN_RECIPE_NAMES as RECIPE_NAMES } from './builtin-plugins.mjs';
export { RECIPE_NAMES };
export const RECIPE_DEFAULT_MAX_ITEMS = 12;
const TEST_SHORT_FAILURE_BYTES = 2048;
// Hard cap for the serialized `failingTests` array of the `test` payload: twelve entries with a
// 300-char message each would be ~5 KB, so a count-only bound is not a size bound.
const TEST_FAILING_TESTS_MAX_BYTES = 4096;
export const WRAP_DEFAULT_THRESHOLD_BYTES = 8 * 1024;
export const WRAP_DEFAULT_GREP = 'error|fail|warn|\\bnot ok\\b';
export const WRAP_HEAD_LINES = 10;
export const WRAP_TAIL_LINES = 10;
export const WRAP_MAX_EXCERPT_LINES = 200;
export const WRAP_MAX_LINE_CHARS = 300;

// Named wrap presets: each fixes a threshold, excerpt size and line filter for one noisy command
// family, so a caller writes `wrap --preset git-diff -- git diff` instead of guessing flags.
// Explicit flags always win over the preset.
export const WRAP_PRESETS = Object.freeze({
  'git-diff': Object.freeze({ thresholdBytes: 4096, headLines: 20, tailLines: 5, grep: '^(?:diff --git|@@|\\+\\+\\+|\\-\\-\\-)|error|fail|warn' }),
  'git-log': Object.freeze({ thresholdBytes: 4096, headLines: 20, tailLines: 5, grep: '^(?:commit |Author:|Date:)|error|fail|warn' }),
  'gh-log': Object.freeze({ thresholdBytes: 8192, headLines: 10, tailLines: 20, grep: 'error|fail|warn|error:|FAIL|passed|failed' }),
  gh: Object.freeze({ thresholdBytes: 8192, headLines: 5, tailLines: 5, grep: 'error|fail|warn|HTTP [45]\\d\\d|message' }),
  'npm-build': Object.freeze({ thresholdBytes: 8192, headLines: 10, tailLines: 10, grep: 'error|ERR!|fail|warn' }),
  'docker-build': Object.freeze({ thresholdBytes: 8192, headLines: 10, tailLines: 20, grep: 'ERROR|CANCELED|error|failed to solve|exit code:|#[0-9]+\\s+ERROR' }),
  'docker-logs': Object.freeze({ thresholdBytes: 8192, headLines: 10, tailLines: 20, grep: 'error|fail|warn|exception|panic' }),
  'kubectl': Object.freeze({ thresholdBytes: 8192, headLines: 10, tailLines: 10, grep: 'error|fail|warn|Error|Warning' }),
  terraform: Object.freeze({ thresholdBytes: 8192, headLines: 20, tailLines: 10, grep: 'Error|error|warning|Plan:|Apply complete|must be replaced' }),
  'cloud-json': Object.freeze({ thresholdBytes: 4096, headLines: 5, tailLines: 5, maxLineChars: 300, grep: 'error|Error|fail|denied|Exception' }),
  'curl-v': Object.freeze({ thresholdBytes: 8192, headLines: 10, tailLines: 10, grep: '< HTTP|> GET|> POST|error|refused|timeout' }),
  sql: Object.freeze({ thresholdBytes: 8192, headLines: 10, tailLines: 10, grep: 'ERROR|error|FATAL|rows? in set|row\(s\) affected' }),
  journal: Object.freeze({ thresholdBytes: 8192, headLines: 5, tailLines: 20, grep: 'error|fail|warn|panic|FATAL' }),
  // Kiri's own management CLI. Its `docker` shim keeps the docker commands identical,
  // so only the kiri-prefixed subcommands (diag logs, doctor, engine status) need a filter.
  kiri: Object.freeze({ thresholdBytes: 8192, headLines: 10, tailLines: 20, grep: 'error|fail|warn|panic|FATAL' }),
  // Linters and typecheckers (eslint, biome, ruff, mypy, tsc, rustc, csc): keep only diagnostics.
  lint: Object.freeze({ thresholdBytes: 8192, headLines: 15, tailLines: 15, grep: 'error|warning|warn|✖|TS[0-9]{2,5}|[EFW][0-9]{3,4}|CS[0-9]{4}|lint/|note:|panic|fatal' }),
  // Structured typecheck/bun-check preset: groups TSxxxx diagnostics by code and file.
  typecheck: Object.freeze({ thresholdBytes: 4096, headLines: 10, tailLines: 10, grep: 'error\\s+TS[0-9]{2,5}|warning\\s+TS[0-9]{2,5}|Found\\s+[0-9]+\\s+error' }),
  'bun-check': Object.freeze({ thresholdBytes: 4096, headLines: 10, tailLines: 10, grep: 'error\\s+TS[0-9]{2,5}|warning\\s+TS[0-9]{2,5}|Found\\s+[0-9]+\\s+error' }),
  // Structured Vite/Rollup build preset: duration, chunk count, top 5 largest chunks, warnings/errors.
  'vite-build': Object.freeze({ thresholdBytes: 4096, headLines: 5, tailLines: 10, grep: 'built in |warning|error|RollupError|\\(!\\)|chunks are larger|failed|✗' }),
  // Structured Biome check/lint/ci preset: groups diagnostics by rule and top files.
  biome: Object.freeze({ thresholdBytes: 4096, headLines: 10, tailLines: 10, grep: 'lint/|assist/|format|parse|organizeImports|error|warning|Found\\s+[0-9]+' }),
  // Structured Fly.io logs preset: collapses Pino info and healthchecks; keeps level >= 40, alloc_id, OOMs, restarts.
  'fly-logs': Object.freeze({ thresholdBytes: 4096, headLines: 5, tailLines: 15, grep: 'OOM|out of memory|oom-kill|restarting|Main child exited|exit code|ERROR|FATAL|WARN|PANIC|CRITICAL|"level"\\s*:\\s*(?:40|50|60)' }),
  // Text search: matches only, no summary or context padding. Covers `path:line:match`,
  // `path:match` (piped ripgrep has no line numbers) and extension-less paths like
  // `LICENSE:1:needle`, while dropping timestamp-prefixed log lines; `rg:`/error lines are
  // diagnostics and stay visible.
  rg: Object.freeze({ thresholdBytes: 4096, headLines: 25, tailLines: 5, maxLineChars: 300, grep: '^(?!\\d+:)(?!\\d{4}-\\d{2}-\\d{2}[T ])[^\\s:]+:|^rg:|error|fail' }),
  // git status / branch listing: porcelain summary lines (XY prefix + space) plus the
  // human-readable headers, never the whole untracked dump.
  'git-status': Object.freeze({ thresholdBytes: 4096, headLines: 25, tailLines: 5, grep: '^(?:On branch|HEAD detached|Changes|Untracked|modified:|new file:|deleted:|renamed:|\\t|(?:[MADRCUT?!][ MADRCUT?!]| [MADRCUT?!]) )|error|fail' }),
});

export function resolveWrapPreset(name, extraPresets = null) {
  if (typeof name !== 'string' || name === '') return null;
  if (Object.prototype.hasOwnProperty.call(WRAP_PRESETS, name)) return WRAP_PRESETS[name];
  if (extraPresets && typeof extraPresets === 'object' && Object.prototype.hasOwnProperty.call(extraPresets, name)) {
    return extraPresets[name];
  }
  return null;
}

// Deterministic command -> wrap preset rules for `wrap --preset auto`.
// Resolution is strictly command-based (never stdout heuristics) so output stays reproducible.
export const WRAP_AUTO_RULES = Object.freeze([
  Object.freeze({ preset: 'git-diff', tokens: ['git', 'diff'] }),
  Object.freeze({ preset: 'git-diff', tokens: ['git', 'show'] }),
  Object.freeze({ preset: 'git-log', tokens: ['git', 'log'] }),
  Object.freeze({ preset: 'git-status', tokens: ['git', 'status'] }),
  Object.freeze({ preset: 'git-status', tokens: ['git', 'branch'] }),
  Object.freeze({ preset: 'gh-log', tokens: ['gh', 'run', 'view'] }),
  Object.freeze({ preset: 'gh', tokens: ['gh', 'api'] }),
  Object.freeze({ preset: 'gh', tokens: ['gh', 'pr'] }),
  Object.freeze({ preset: 'gh', tokens: ['gh', 'issue'] }),
  Object.freeze({ preset: 'docker-build', tokens: ['docker', 'build'] }),
  Object.freeze({ preset: 'docker-build', tokens: ['docker', 'buildx', 'build'] }),
  Object.freeze({ preset: 'docker-build', tokens: ['docker', 'compose', 'build'] }),
  Object.freeze({ preset: 'docker-build', tokens: ['docker-compose', 'build'] }),
  Object.freeze({ preset: 'docker-logs', tokens: ['docker', 'logs'] }),
  Object.freeze({ preset: 'kiri', tokens: ['kiri', 'logs'] }),
  Object.freeze({ preset: 'kiri', tokens: ['kiri', 'diag'] }),
  Object.freeze({ preset: 'kubectl', tokens: ['kubectl'] }),
  Object.freeze({ preset: 'terraform', tokens: ['terraform'] }),
  Object.freeze({ preset: 'journal', tokens: ['journalctl'] }),
  Object.freeze({ preset: 'sql', tokens: ['psql'] }),
  Object.freeze({ preset: 'sql', tokens: ['sqlite3'] }),
  Object.freeze({ preset: 'sql', tokens: ['mysql'] }),
  Object.freeze({ preset: 'rg', tokens: ['rg'] }),
  Object.freeze({ preset: 'typecheck', tokens: ['bun', 'check'] }),
  Object.freeze({ preset: 'typecheck', tokens: ['bun', 'run', 'check'] }),
  Object.freeze({ preset: 'vite-build', tokens: ['vite', 'build'] }),
  Object.freeze({ preset: 'biome', tokens: ['biome', 'check'] }),
  Object.freeze({ preset: 'biome', tokens: ['biome', 'lint'] }),
  Object.freeze({ preset: 'biome', tokens: ['biome', 'ci'] }),
  Object.freeze({ preset: 'fly-logs', tokens: ['fly', 'logs'] }),
  Object.freeze({ preset: 'fly-logs', tokens: ['flyctl', 'logs'] }),
  Object.freeze({ preset: 'lint', tokens: ['eslint'] }),
  Object.freeze({ preset: 'lint', tokens: ['biome'] }),
  Object.freeze({ preset: 'lint', tokens: ['ruff'] }),
  Object.freeze({ preset: 'lint', tokens: ['mypy'] }),
  Object.freeze({ preset: 'typecheck', tokens: ['tsc'] }),
  Object.freeze({ preset: 'npm-build', tokens: ['npm', 'run', 'build'] }),
  Object.freeze({ preset: 'npm-build', tokens: ['pnpm', 'run', 'build'] }),
  Object.freeze({ preset: 'npm-build', tokens: ['pnpm', 'build'] }),
  Object.freeze({ preset: 'npm-build', tokens: ['yarn', 'build'] }),
  Object.freeze({ preset: 'npm-build', tokens: ['bun', 'run', 'build'] }),
]);

const LEADING_VALUE_FLAGS = Object.freeze({
  git: new Set(['-C', '--git-dir', '--work-tree', '-c']),
  docker: new Set(['-H', '--host', '--context', '--config']),
  bun: new Set(['--cwd', '--filter', '-F']),
});

function skipLeadingFlags(args, startIdx, valueFlags) {
  let idx = startIdx;
  while (idx < args.length && args[idx].startsWith('-')) {
    if (valueFlags.has(args[idx]) && idx + 1 < args.length) idx += 2;
    else idx += 1;
  }
  return idx;
}

export function resolveAutoWrapPreset(command, extraPresets = null, extraAutoRules = null) {
  if (!Array.isArray(command) || command.length === 0) return { name: null, preset: null };
  const unwrapped = unwrapPackageRunner(command);
  const bin = unwrapped.bin;
  const rawArgs = unwrapped.args;
  // Skip leading global flags (e.g. `git -C repo diff`, `docker -H host build .`) before matching subcommands.
  const valueFlags = LEADING_VALUE_FLAGS[bin];
  const startIdx = valueFlags ? skipLeadingFlags(rawArgs, 0, valueFlags) : 0;
  let tokens;
  if (bin === 'bun' && rawArgs[startIdx] === 'run' && valueFlags) {
    const afterRunIdx = skipLeadingFlags(rawArgs, startIdx + 1, valueFlags);
    tokens = [bin, 'run', ...rawArgs.slice(afterRunIdx)];
  } else {
    tokens = [bin, ...rawArgs.slice(startIdx)];
  }
  if (tokens[0] === 'curl' && rawArgs.some((t) => t === '-v' || t === '--verbose')) {
    return { name: 'curl-v', preset: WRAP_PRESETS['curl-v'] };
  }
  const rules = Array.isArray(extraAutoRules) && extraAutoRules.length > 0
    ? [...extraAutoRules, ...WRAP_AUTO_RULES]
    : WRAP_AUTO_RULES;
  for (const rule of rules) {
    if (rule.tokens.length <= tokens.length && rule.tokens.every((tok, idx) => tokens[idx] === tok)) {
      const resolved = resolveWrapPreset(rule.preset, extraPresets);
      if (resolved) return { name: rule.preset, preset: resolved };
    }
  }
  return { name: null, preset: null };
}
export const WRAP_MAX_LINE_CHARS_LIMIT = 4000;
export const WRAP_MAX_GREP_PATTERN_CHARS = 200;
// Bounds so a verbose command cannot exhaust the host heap or the spill budget.
export const RECIPE_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
export const RECIPE_MAX_BATCH_LINES = 500;
export const RECIPE_MAX_BATCH_BYTES = 2 * 1024 * 1024; // 2 MiB of JSONL per batch
export const RECIPE_MAX_RESULT_CHARS = 64 * 1024; // per tool response kept in the spill
export const RECIPE_MAX_SPILL_CHARS = 4 * 1024 * 1024; // whole mcp-batch spill text
// Grace period between SIGTERM and forced SIGKILL when a recipe child ignores the graceful signal.
export const ABORT_KILL_GRACE_MS = 2000;

export function isRecipeName(value, externalPlugins = []) {
  if (typeof value !== 'string') return false;
  return RECIPE_NAMES.includes(value) || findPluginRecipe(externalPlugins, value) !== null;
}

const HELP = Object.freeze({
  test: [
    'usage: mcp-code-mode test [options] -- <command> [args...]',
    '',
    'Runs a test command and prints only failures, counts, and the spill path.',
    'Recognizes node --test, go test, go test -json, pytest (--junitxml), cargo test,',
    'vitest, jest, playwright test, and bun test to report native counts and',
    'failingTests with file:line when available.',
    'The exit code of the command is preserved (0 pass, non-zero fail).',
    '',
    'options:',
    '  --rerun-failed        Re-run only failures from the previous run (falls back to full command if unfilterable)',
    '  --max-items <n>       Maximum failure entries in the summary (default: 12)',
    '',
    'example:',
    '  mcp-code-mode test npm test            # "--" optional before known commands (PowerShell friendly)',
    '  mcp-code-mode test --rerun-failed -- node --test test/a.test.mjs',
    '  mcp-code-mode test --max-items 5 go test ./...',
    '  mcp-code-mode test \'--\' ./custom-test  # quote \'--\' in PowerShell for arbitrary commands',
  ].join('\n'),
  build: [
    'usage: mcp-code-mode build [options] -- <command> [args...]',
    '',
    'Runs a build command and prints only error and warning lines, plus the spill path.',
    'The exit code of the command is preserved.',
    '',
    'example:',
    '  mcp-code-mode build vite build         # "--" optional before known commands (PowerShell friendly)',
    '  mcp-code-mode build npm run build',
    '  mcp-code-mode build \'--\' ./custom-build # quote \'--\' in PowerShell for arbitrary commands',
  ].join('\n'),
  'gh-prs': [
    'usage: mcp-code-mode gh-prs [owner/repo] [--max-items <n>]',
    '',
    'Lists open pull requests: number, title, checks, review decision, last activity.',
    'Uses the gh CLI; the repository defaults to the current directory.',
    '',
    'example:',
    '  mcp-code-mode gh-prs meta/astryx',
  ].join('\n'),
  'gh-ci': [
    'usage: mcp-code-mode gh-ci [owner/repo] [--max-items <n>]',
    '',
    'Lists recent workflow runs with their status and the failed jobs of each failed run.',
    '',
    'example:',
    '  mcp-code-mode gh-ci meta/astryx',
  ].join('\n'),
  'mcp-batch': [
    'usage: mcp-code-mode mcp-batch <server> <tool> <args.jsonl> [--mcp-config <file>] [options]',
    '',
    'Calls one MCP tool once per JSON line of args.jsonl and prints a compact summary',
    'of ok/error results plus the spill path holding every response (streamed incrementally',
    'with redaction and per-entry/total caps; refuses symlinks and non-regular input files).',
    '',
    'example:',
    '  mcp-code-mode mcp-batch engram search queries.jsonl --mcp-config .mcp.json',
  ].join('\n'),
  wrap: [
    'usage: mcp-code-mode wrap [options] -- <command> [args...]',
    '',
    'Runs a command and passes stdout/stderr through directly when the combined output',
    'fits under --threshold (default: 8192 bytes), redacting secrets unless --redact=off.',
    'Above the threshold, saves the full redacted output to the spill directory and prints',
    'a JSON summary with head, tail, line count, matching lines (--grep, default:',
    'error|fail|warn|\\bnot ok\\b), and the spill path. The summary is normalized first:',
    'ANSI SGR/OSC stripped, carriage-return progress collapsed, consecutive duplicate lines',
    'counted (xN), and repetitive node_modules/site-packages stack frames folded (the spill',
    'keeps the full redacted raw output).',
    'The exit code of the command is preserved in both cases.',
    '',
    'options:',
    '  --preset <name>       Named defaults for one noisy command family, or "auto" (explicit flags win):',
    `                        auto, ${Object.keys(WRAP_PRESETS).join(', ')}`,
    '  --threshold <bytes>   Passthrough byte limit (default: 8192)',
    '  --grep <regex>        Case-insensitive line filter (default: error|fail|warn|\\bnot ok\\b)',
    '  --head <n>            Leading lines in the summary (default: 10, max: 200)',
    '  --tail <n>            Trailing lines in the summary (default: 10, max: 200)',
    '  --max-line-chars <n>  Maximum characters per line in the summary (default: 300, max: 4000)',
    '  --max-items <n>       Maximum matching lines in the summary (default: 12)',
    '  --diff                Compare against previous run (new, fixed, stillFailing, notRun, flaky, identical; first run reports baseline)',
    '',
    'example:',
    '  mcp-code-mode wrap --preset fly-logs fly logs -a app   # "--" optional before known commands (PowerShell friendly)',
    '  mcp-code-mode wrap --preset gh gh api repos/owner/repo/issues/1/comments',
    '  mcp-code-mode wrap --preset git-diff git diff',
    '  mcp-code-mode wrap --threshold 4096 --grep "timeout|retry" \'--\' ./custom-cmd  # quote \'--\' in PowerShell',
  ].join('\n'),
});

export function recipeHelpText(name, externalPlugins = []) {
  if (HELP[name]) return HELP[name];
  const external = findPluginRecipe(externalPlugins, name);
  return external ? external.help : `unknown recipe: ${name}`;
}

export function recipeUsageLines() {
  return [
    '  mcp-code-mode test|build|gh-prs|gh-ci|mcp-batch|wrap One-line recipes (run one for its own --help)',
  ];
}

function normalizeText(text) {
  return String(text ?? '').replace(/\r\n/g, '\n');
}

const scrub = (text, redact = true, patterns = []) => (redact
  ? redactText(normalizeText(text), { patterns }).text
  : normalizeText(text));

// Children currently running: one module-level signal bridge forwards a host interrupt to all
// of them, so sequential calls (gh-ci views, mcp-batch) are all covered, not just the first.
const activeChildren = new Set();
const hostInterrupt = { signal: null };
const readOnlyHostInterrupt = Object.freeze({
  get signal() {
    return hostInterrupt.signal;
  },
});
let signalHandler = null;
let activeRecipeExecutions = 0;

// Kill the whole process tree: a lone child.kill() leaves grandchildren holding the pipes open.
function killProcessTree(child, sig) {
  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* ignore */ }
    try { child.kill(sig); } catch { /* already gone */ }
    return;
  }
  try {
    process.kill(-child.pid, sig);
  } catch {
    try { child.kill(sig); } catch { /* already gone */ }
  }
}

// The direct child can exit while a descendant that trapped SIGTERM stays in the same process
// group, so the promised SIGKILL escalation must outlive child settlement until no member is
// left. ESRCH (empty) and EPERM (a pgid recycled to another user) both mean there is nothing of
// ours left to signal.
function isProcessGroupAlive(pgid) {
  if (process.platform === 'win32' || !Number.isSafeInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH' && err?.code !== 'EPERM';
  }
}

// Process groups whose SIGKILL escalation is still pending, ref-counted because a pgid can be
// armed by more than one invocation before it is recycled. A process exit hook force-kills them
// synchronously when the host leaves before the grace deadline, so the escalation survives
// process exit without the timer holding the event loop open.
const pendingEscalationGroups = new Map(); // pgid -> { count, killed }
let escalationExitHook = null;

function armEscalation(pgid) {
  if (process.platform === 'win32' || !Number.isSafeInteger(pgid) || pgid <= 0) return;
  const entry = pendingEscalationGroups.get(pgid);
  if (entry) {
    entry.count += 1;
    entry.killed = false; // a fresh arm for a recycled pgid must not inherit the old flag
  } else {
    pendingEscalationGroups.set(pgid, { count: 1, killed: false });
  }
  if (!escalationExitHook) {
    escalationExitHook = () => {
      for (const [group, state] of pendingEscalationGroups) {
        if (state.killed || !isProcessGroupAlive(group)) continue;
        try { process.kill(-group, 'SIGKILL'); } catch { /* best effort */ }
      }
    };
    process.on('exit', escalationExitHook);
  }
}

function markEscalated(pgid) {
  const entry = pendingEscalationGroups.get(pgid);
  if (entry) entry.killed = true;
}

function disarmEscalation(pgid) {
  const entry = pendingEscalationGroups.get(pgid);
  if (!entry) return;
  entry.count -= 1;
  if (entry.count > 0) return;
  pendingEscalationGroups.delete(pgid);
  if (pendingEscalationGroups.size === 0 && escalationExitHook) {
    process.removeListener('exit', escalationExitHook);
    escalationExitHook = null;
  }
}

function handleHostSignal(sig) {
  hostInterrupt.signal = sig;
  for (const child of [...activeChildren]) killProcessTree(child, sig);
}
function bridgeHostSignals() {
  if (signalHandler) return;
  // One listener per signal: Node does not always pass the signal name to the listener.
  signalHandler = {
    SIGINT: () => handleHostSignal('SIGINT'),
    SIGTERM: () => handleHostSignal('SIGTERM'),
  };
  process.on('SIGINT', signalHandler.SIGINT);
  process.on('SIGTERM', signalHandler.SIGTERM);
}
function releaseHostSignals() {
  if (!signalHandler || activeChildren.size > 0 || activeRecipeExecutions > 0) return;
  process.removeListener('SIGINT', signalHandler.SIGINT);
  process.removeListener('SIGTERM', signalHandler.SIGTERM);
  signalHandler = null;
}

function readRegularBatchFile(filePath, maxBytes = RECIPE_MAX_BATCH_BYTES) {
  const notRegularMsg = 'mcp-batch args must be a regular file (symlinks, FIFOs and devices are refused)';
  const hasNoFollow = typeof constants.O_NOFOLLOW === 'number' && constants.O_NOFOLLOW !== 0;
  const flags = constants.O_RDONLY
    | (hasNoFollow ? constants.O_NOFOLLOW : 0)
    | (typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0);
  // Windows lacks atomic O_NOFOLLOW on openSync; lstatSync + post-open fstatSync(fd) narrows
  // the TOCTOU window (see docs/security-threat-model.md for the OS limitation).
  if (!hasNoFollow) {
    const pre = lstatSync(filePath);
    if (pre.isSymbolicLink() || !pre.isFile()) {
      throw new Error(notRegularMsg);
    }
  }
  let fd;
  try {
    fd = openSync(filePath, flags);
  } catch (err) {
    if (err?.code === 'ELOOP' || err?.code === 'ENOTSUP' || err?.code === 'EMLINK') {
      throw new Error(notRegularMsg);
    }
    throw err;
  }
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error(notRegularMsg);
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    let total = 0;
    let read = 0;
    while (total < buffer.length && (read = readSync(fd, buffer, total, buffer.length - total, null)) > 0) total += read;
    if (total > maxBytes) {
      throw new Error(`mcp-batch args file is over the ${maxBytes}-byte limit`);
    }
    return buffer.subarray(0, total).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

export function spawnRecipeCommand(command, args, {
  cwd = process.cwd(),
  maxOutputBytes = RECIPE_MAX_OUTPUT_BYTES,
  signal = null,
} = {}) {
  bridgeHostSignals();
  const collect = (stream, onTruncate) => {
    const decoder = new StringDecoder('utf8');
    let text = '';
    let bytes = 0;
    let over = false;
    const chunks = [];
    stream?.on('data', (chunk) => {
      bytes += chunk.length;
      if (over) return;
      if (bytes > maxOutputBytes) {
        over = true;
        text += `\n[codemode] output truncated at ${maxOutputBytes} bytes\n`;
        onTruncate?.();
        return;
      }
      chunks.push(chunk);
      text += decoder.write(chunk);
    });
    stream?.on('end', () => { if (!over) text += decoder.end(); });
    stream?.on('error', () => { /* the close event carries the final state */ });
    return { text: () => text, over: () => over, buffer: () => Buffer.concat(chunks) };
  };
  return new Promise((resolvePromise) => {
    let spec;
    try {
      spec = buildSpawnSpec(command, args, process.env, cwd);
    } catch (e) {
      releaseHostSignals();
      resolvePromise({ exitCode: 127, signal: null, stdout: '', stderr: e instanceof Error ? e.message : String(e) });
      return;
    }
    let child;
    try {
      child = spawn(spec.cmd, spec.args, {
        cwd,
        shell: false,
        windowsHide: true,
        // Own process group on POSIX so an interrupt can tear down the whole tree. detached:true
        // makes the child the group leader, so its pgid === child.pid (killProcessTree and
        // isProcessGroupAlive both rely on that identity).
        detached: process.platform !== 'win32',
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        ...(spec.argv0 ? { argv0: spec.argv0 } : {}),
      });
    } catch (e) {
      releaseHostSignals();
      resolvePromise({ exitCode: 127, signal: null, stdout: '', stderr: e instanceof Error ? e.message : String(e) });
      return;
    }
    let truncated = false;
    let forceTimer = null;
    let settled = false;
    const scheduleForceKill = () => {
      // A child that traps SIGTERM must not outlive the deadline: escalate to SIGKILL after a
      // bounded grace period. taskkill /F already forces termination on Windows. The timer is
      // unref'ed so it never holds the host open; armEscalation's exit hook performs the same
      // kill synchronously when the process leaves before the deadline.
      if (process.platform !== 'win32' && !forceTimer) {
        armEscalation(child.pid);
        forceTimer = setTimeout(() => {
          forceTimer = null;
          // Re-check before the late kill: an already empty group must not be signalled through
          // a pgid that was recycled in the meantime.
          if (isProcessGroupAlive(child.pid)) {
            killProcessTree(child, 'SIGKILL');
            markEscalated(child.pid);
          }
          disarmEscalation(child.pid);
        }, ABORT_KILL_GRACE_MS);
        forceTimer.unref?.();
      }
    };
    const triggerTruncation = () => {
      if (truncated) return;
      truncated = true;
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      killProcessTree(child, 'SIGTERM');
      scheduleForceKill();
    };
    const out = collect(child.stdout, triggerTruncation);
    const err = collect(child.stderr, triggerTruncation);
    activeChildren.add(child);
    const onAbort = () => {
      killProcessTree(child, 'SIGTERM');
      scheduleForceKill();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const settle = (payload) => {
      if (settled) return;
      settled = true;
      // A direct child that died on SIGTERM says nothing about its descendants: while the
      // process group still has members, the unref'ed timer plus the exit hook keep the
      // escalation alive; once the group is empty, drop both so nothing stays pending.
      if (forceTimer && !isProcessGroupAlive(child.pid)) {
        clearTimeout(forceTimer);
        forceTimer = null;
        disarmEscalation(child.pid);
      }
      signal?.removeEventListener?.('abort', onAbort);
      resolvePromise(payload);
    };
    child.on('error', (failure) => {
      activeChildren.delete(child);
      releaseHostSignals();
      // Wait for the close event when it will still arrive so buffered output is kept.
      if (failure && failure.code === 'ENOENT') {
        settle({ exitCode: 127, signal: null, stdout: out.text(), stderr: `${err.text()}${failure instanceof Error ? failure.message : String(failure)}` });
      }
    });
    // A signal termination reports code === null: never turn it into a silent "pass".
    child.on('close', (code, rawSignal) => {
      activeChildren.delete(child);
      releaseHostSignals();
      const isTruncated = truncated || out.over() || err.over();
      const exitCode = isTruncated && code === 0 ? 1 : (typeof code === 'number' ? code : 1);
      settle({
        exitCode,
        signal: rawSignal ?? null,
        stdout: out.text(),
        stderr: err.text(),
        stdoutBytes: out.buffer(),
        stderrBytes: err.buffer(),
        truncated: isTruncated,
        outputTruncated: isTruncated,
      });
    });
  });
}

const TEST_FAILURE_RE = /^(not ok\b|--- FAIL:|FAILED\b|FAIL\b|✗|✕|×)/;
const BUILD_ISSUE_RE = /\b(error|errors|warning|warnings)\b/i;
// Phrases that report an absence of problems are noise, not findings; they are removed from a
// temporary copy before classifying, so "1 error and 0 warnings" keeps its error and
// "0 errors, 2 warnings" keeps its warning.
const ZERO_COUNT_RE = /\b(?:0|no|zero|without)\s+(?:errors?|warnings?)\b|\b(?:errors?|warnings?)-free\b/gi;

function allLines(stdout, stderr) {
  return [...normalizeText(stdout).split('\n'), ...normalizeText(stderr).split('\n')]
    .map((line) => line.replace(/\s+$/, ''))
    .filter((line) => line.trim() !== '');
}

function tapCount(lines, key) {
  const re = new RegExp(`^#?\\s*${key}\\s+(\\d+)\\s*$`, 'i');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const match = re.exec(lines[i].trim());
    if (match) return Number(match[1]);
  }
  return null;
}

export function summarizeTestOutput(stdout, stderr) {
  const lines = allLines(stdout, stderr);
  const failures = lines.filter((line) => TEST_FAILURE_RE.test(line.trim()));
  return {
    counts: {
      lines: lines.length,
      failures: failures.length,
      passed: tapCount(lines, 'pass'),
      failed: tapCount(lines, 'fail'),
      total: tapCount(lines, 'tests'),
    },
    failures,
  };
}

export function summarizeBuildOutput(stdout, stderr) {
  const lines = allLines(stdout, stderr);
  const issues = [];
  let errors = 0;
  let warnings = 0;
  for (const line of lines) {
    if (!BUILD_ISSUE_RE.test(line)) continue;
    const classified = line.replace(ZERO_COUNT_RE, ' ');
    const hasError = /\berrors?\b/i.test(classified);
    const hasWarning = /\bwarnings?\b/i.test(classified);
    if (!hasError && !hasWarning) continue;
    issues.push(line);
    if (hasError) errors += 1;
    else warnings += 1;
  }
  return {
    counts: { lines: lines.length, issues: issues.length, errors, warnings },
    issues,
  };
}

const normRepo = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const identity = (text) => String(text ?? '');

// Structural nested-quantifier check: reject a quantifier applied to a group whose body already
// contains one, including across nested groups like `((a+))+` that a flat regex cannot see.
const QUANT_LEN_RE = { open: /^\{\d+(?:,\d*)?\}/ };
function quantifierLength(pattern, idx) {
  const ch = pattern[idx];
  if (ch === '+' || ch === '*' || ch === '{') {
    if (ch === '{') {
      const m = QUANT_LEN_RE.open.exec(pattern.slice(idx));
      return m ? m[0].length : 0;
    }
    return 1;
  }
  return 0;
}
function hasNestedQuantifier(pattern) {
  const groups = [];
  let inClass = false;
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '\\') { i += 2; continue; }
    if (inClass) {
      if (ch === ']') inClass = false;
      i += 1;
      continue;
    }
    if (ch === '[') { inClass = true; i += 1; continue; }
    if (ch === '(') {
      i += 1;
      if (pattern[i] === '?') {
        i += 1;
        if (pattern[i] === '<' && pattern[i + 1] !== '=' && pattern[i + 1] !== '!') {
          const close = pattern.indexOf('>', i);
          i = close === -1 ? pattern.length : close + 1;
        } else if (pattern[i] === ':' || pattern[i] === '=' || pattern[i] === '!') {
          i += 1;
        } else if (pattern[i] === '<' && (pattern[i + 1] === '=' || pattern[i + 1] === '!')) {
          i += 2;
        }
      }
      groups.push(false);
      continue;
    }
    if (ch === ')') {
      const bodyQuant = groups.pop();
      const quant = quantifierLength(pattern, i + 1);
      if (quant > 0 && bodyQuant) return true;
      if (bodyQuant && groups.length > 0) groups[groups.length - 1] = true;
      if (quant > 0 && groups.length > 0) groups[groups.length - 1] = true;
      i += 1 + quant;
      continue;
    }
    const quant = quantifierLength(pattern, i);
    if (quant > 0) {
      if (groups.length > 0) groups[groups.length - 1] = true;
      i += quant;
      continue;
    }
    i += 1;
  }
  return false;
}

export function compileWrapGrep(pattern = WRAP_DEFAULT_GREP) {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new Error('--grep requires a non-empty regular expression');
  }
  if (pattern.length > WRAP_MAX_GREP_PATTERN_CHARS) {
    throw new Error(`--grep pattern is too long (max ${WRAP_MAX_GREP_PATTERN_CHARS} chars)`);
  }
  if (/\\[1-9]/.test(pattern) || hasNestedQuantifier(pattern)) {
    throw new Error('--grep pattern rejected: nested quantifiers or backreferences are not allowed');
  }
  try {
    return new RegExp(pattern, 'i');
  } catch (e) {
    throw new Error(`--grep is not a valid regular expression: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function combineOutput(stdout, stderr) {
  const out = String(stdout ?? '');
  const err = String(stderr ?? '');
  if (!err) return out;
  if (!out) return err;
  return out.endsWith('\n') ? `${out}${err}` : `${out}\n${err}`;
}

export function summarizeWrapOutput(stdout, stderr, {
  grep = WRAP_DEFAULT_GREP,
  headLines = WRAP_HEAD_LINES,
  tailLines = WRAP_TAIL_LINES,
  maxLineChars = WRAP_MAX_LINE_CHARS,
  maxMatches = RECIPE_DEFAULT_MAX_ITEMS,
  scrubFn = identity,
} = {}) {
  const re = compileWrapGrep(grep);
  const combined = normalizeText(combineOutput(stdout, stderr));
  const split = combined === '' ? [] : combined.split('\n');
  if (split.length > 0 && split[split.length - 1] === '') split.pop();
  const clipLine = (line) => {
    // Redact before clipping so no secret fragment survives the cut.
    const safe = scrubFn(line);
    return safe.length > maxLineChars ? `${safe.slice(0, maxLineChars)}...` : safe;
  };
  const head = split.slice(0, headLines).map(clipLine);
  const tailStart = Math.max(headLines, split.length - tailLines);
  const tail = split.slice(tailStart).map(clipLine);
  const allMatches = split.filter((line) => re.test(line));
  const boundedMatches = bounded(allMatches.map(clipLine), maxMatches);
  return {
    counts: { lines: split.length, matches: allMatches.length },
    head,
    tail,
    matches: boundedMatches.items,
    omittedMatches: boundedMatches.omitted,
  };
}

// `scrubFn` runs BEFORE any clipping so a secret that straddles the clip point is still redacted.
export function summarizeGhPrs(prs, { maxItems = RECIPE_DEFAULT_MAX_ITEMS, scrubFn = identity } = {}) {
  const open = Array.isArray(prs) ? prs : [];
  const rows = open.slice(0, maxItems).map((pr) => {
    const checks = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : [];
    const failed = checks.filter((c) => String(c.conclusion ?? c.state ?? '').match(/FAILURE|ERROR|TIMED_OUT/i)).length;
    const pending = checks.filter((c) => ['PENDING', 'QUEUED', 'IN_PROGRESS'].includes(String(c.status ?? c.state ?? '').toUpperCase())).length;
    return {
      number: pr.number,
      title: scrubFn(String(pr.title ?? '')).slice(0, 72),
      checks: failed > 0 ? `${failed} failing` : pending > 0 ? `${pending} pending` : checks.length > 0 ? 'passing' : 'none',
      review: pr.reviewDecision || 'NONE',
      updatedAt: typeof pr.updatedAt === 'string' ? pr.updatedAt.slice(0, 10) : null,
    };
  });
  return {
    total: open.length,
    showing: rows.length,
    rows,
  };
}

export function summarizeGhCi(runs, { maxItems = RECIPE_DEFAULT_MAX_ITEMS, scrubFn = identity } = {}) {
  const list = Array.isArray(runs) ? runs : [];
  const rows = list.slice(0, maxItems).map((run) => ({
    workflow: scrubFn(String(run.name ?? run.workflowName ?? 'workflow')),
    status: String(run.status ?? ''),
    conclusion: run.conclusion ?? null,
    branch: run.headBranch === null || run.headBranch === undefined ? null : scrubFn(String(run.headBranch)),
    failedJobs: Array.isArray(run.failedJobs) ? run.failedJobs.slice(0, 10).map((job) => scrubFn(String(job))) : [],
    ...(run.failedJobsUnavailable ? { failedJobsUnavailable: true } : {}),
  }));
  return { total: list.length, showing: rows.length, rows };
}

function spillFullOutput({ text, label, spillDir, redact, patterns, noSpill = false, preScrubbed = false }) {
  // --no-spill / CODEMODE_NO_SPILL=1 disables every disk artifact, including recipe spills.
  if (noSpill) return { path: null, skipped: true };
  // preScrubbed means the caller already ran scrub() on this exact text (single-pass reuse).
  const safeText = preScrubbed ? text : scrub(text, redact, patterns);
  try {
    const written = writeSpillArtifact(spillDir ?? undefined, { label, text: safeText });
    return { path: written.path, bytes: written.bytes };
  } catch (e) {
    return { path: null, error: e instanceof Error ? e.message : String(e) };
  }
}

const spillFailed = (spill) => spill.path === null && spill.skipped !== true;

function bounded(list, maxItems) {
  return {
    items: list.slice(0, maxItems),
    omitted: Math.max(0, list.length - maxItems),
  };
}

/**
 * Bounds the `failingTests` array by count and by the UTF-8 byte length of its JSON form.
 * Entries are kept in order; an entry that does not fit has its message trimmed first and is
 * dropped only when even the trimmed form cannot fit, so the first failure always survives when
 * there is room for its skeleton. Anything left out is reported in `omitted`.
 */
function boundedFailing(list, maxItems, maxBytes) {
  const items = [];
  let omitted = 0;
  let used = 2; // the `[` and `]` of the serialized array
  for (const entry of list) {
    if (items.length >= maxItems) {
      omitted += 1;
      continue;
    }
    const sep = items.length > 0 ? 1 : 0; // the `,` between entries
    let candidate = entry;
    let cost = Buffer.byteLength(JSON.stringify(candidate), 'utf8') + sep;
    if (used + cost > maxBytes && typeof entry.message === 'string' && entry.message.length > 0) {
      const skeleton = { ...entry, message: '' };
      if (used + Buffer.byteLength(JSON.stringify(skeleton), 'utf8') + sep <= maxBytes) {
        let lo = 0;
        let hi = entry.message.length;
        let best = null;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          // Never cut between a high and a low surrogate: a lone surrogate would serialize as an
          // escape sequence and corrupt the last character of the message.
          const cut = mid > 0 && entry.message.charCodeAt(mid - 1) >= 0xd800 && entry.message.charCodeAt(mid - 1) <= 0xdbff
            ? mid - 1
            : mid;
          const probe = { ...entry, message: `${entry.message.slice(0, cut)}\u2026` };
          const probeCost = Buffer.byteLength(JSON.stringify(probe), 'utf8') + sep;
          if (used + probeCost <= maxBytes) {
            best = { probe, probeCost };
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        if (best) {
          candidate = best.probe;
          cost = best.probeCost;
        }
      }
    }
    if (used + cost > maxBytes) {
      omitted += 1;
      continue;
    }
    items.push(candidate);
    used += cost;
  }
  return { items, omitted };
}

/**
 * Runs one recipe and returns the compact payload plus the process exit code.
 * Every recipe redacts its output and writes the full text to the spill dir,
 * so a caller can inspect everything with spill.read()/spill.grep().
 */
export async function executeRecipe(options = {}) {
  const { timeoutMs = null } = options;
  const deadline = Number.isInteger(timeoutMs) && timeoutMs > 0 ? new AbortController() : null;
  const state = { signal: deadline, timedOut: false, timer: null };
  if (deadline) {
    state.timer = setTimeout(() => {
      state.timedOut = true;
      deadline.abort(new Error(`recipe timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    state.timer.unref?.();
  }
  if (activeRecipeExecutions === 0) {
    hostInterrupt.signal = null;
  }
  activeRecipeExecutions += 1;
  try {
    return await executeRecipeInner(options, state);
  } finally {
    if (state.timer) clearTimeout(state.timer);
    activeRecipeExecutions -= 1;
    if (activeRecipeExecutions === 0) {
      releaseHostSignals();
    }
  }
}

async function executeRecipeInner({
  name,
  command = [],
  operands = [],
  maxItems = RECIPE_DEFAULT_MAX_ITEMS,
  spillDir = null,
  redact = true,
  patterns = [],
  audit = null,
  cwd = process.cwd(),
  runtime = null,
  spawnFn = spawnRecipeCommand,
  noSpill = false,
  authorize = null,
  dispatch = null,
  grep = WRAP_DEFAULT_GREP,
  thresholdBytes = WRAP_DEFAULT_THRESHOLD_BYTES,
  headLines = WRAP_HEAD_LINES,
  tailLines = WRAP_TAIL_LINES,
  maxLineChars = WRAP_MAX_LINE_CHARS,
  resolvedPreset = null,
  diff = false,
  rerunFailed = false,
  maxResultChars = RECIPE_MAX_RESULT_CHARS,
  maxSpillChars = RECIPE_MAX_SPILL_CHARS,
  externalPlugins = [],
  format = 'auto',
} = {}, state) {
  const externalRecipe = findPluginRecipe(externalPlugins, name);
  if (!externalRecipe && !isRecipeName(name)) throw new Error(`unknown recipe: ${name}`);
  const scrubFn = (text) => scrub(text, redact, patterns);
  const callSignal = state.signal?.signal ?? null;
  // Audit receipts must record whether the requested work succeeded, not just that the wrapper
  // returned: a failed run is recorded as an error receipt and the outcome is still returned.
  const runAudited = async (label, input, invoke, failureExitCode) => {
    if (!audit) return invoke();
    try {
      return await audit(label, input, async () => {
        const value = await invoke();
        const code = failureExitCode(value);
        if (code !== null) {
          const err = new Error(`recipe ${label} finished with exit code ${code}`);
          err.code = code;
          err.recipeOutcome = value;
          throw err;
        }
        return value;
      });
    } catch (e) {
      if (e && e.recipeOutcome !== undefined) return e.recipeOutcome;
      throw e;
    }
  };
  if (externalRecipe) {
    const result = await externalRecipe.run({
      name,
      command,
      operands,
      maxItems,
      spillDir,
      noSpill,
      redact,
      patterns,
      cwd,
      spawnFn,
      signal: callSignal,
      scrubFn,
      bounded,
      spillFullOutput,
      spillFailed,
      runAudited,
      audit,
      hostInterrupt: readOnlyHostInterrupt,
      normalizeText,
      normRepo,
    });
    if (!result || typeof result !== 'object' || !Number.isInteger(result.exitCode)
      || !result.payload || typeof result.payload !== 'object' || Array.isArray(result.payload)) {
      throw new Error(`plugin recipe ${name} returned an invalid result (expected { payload, exitCode })`);
    }
    return result;
  }
  if (name === 'test' || name === 'build') {
    let effectiveCommand = command;
    let isRerun = Boolean(name === 'test' && rerunFailed);
    if (name === 'test' && effectiveCommand[0] === '--rerun-failed') {
      isRerun = true;
      effectiveCommand = effectiveCommand.slice(1);
    }
    if (effectiveCommand.length === 0 && isRerun && !noSpill) {
      const last = loadRecipeHistory(spillDir, lastTestKey(cwd));
      if (Array.isArray(last?.command) && last.command.length > 0) {
        effectiveCommand = last.command;
      }
    }
    if (effectiveCommand.length === 0) throw new Error(`${name} requires a command after "--"`);

    // Resolved base command (before rerun filters or reporter flags); persisted for commandless reruns.
    const baseCommand = effectiveCommand;
    const runner = name === 'test' ? detectTestRunner(baseCommand) : null;
    const baseHistKey = name === 'test' ? historyKey(cwd, 'test', baseCommand) : null;
    let rerunMeta = null;

    if (isRerun) {
      if (noSpill) {
        return {
          payload: {
            ok: false,
            ...JSON_ENVELOPE_MARKER,
            recipe: 'test',
            command: scrubFn(baseCommand.join(' ')).slice(0, 120),
            exitCode: 1,
            rerunFailed: true,
            historyUnavailable: true,
            error: 'test history is disabled when --no-spill is set',
          },
          exitCode: 1,
        };
      }
      const prev = loadRecipeHistory(spillDir, baseHistKey);
      const prevFailures = Array.isArray(prev?.failingTests) ? prev.failingTests : [];
      const prevFailed = Boolean(prev) && typeof prev.exitCode === 'number' && prev.exitCode !== 0;
      if (!prev || (!prevFailed && prevFailures.length === 0)) {
        return {
          payload: {
            ok: true,
            ...JSON_ENVELOPE_MARKER,
            recipe: 'test',
            command: scrubFn(baseCommand.join(' ')).slice(0, 120),
            exitCode: 0,
            rerunFailed: true,
            noPreviousFailures: true,
            counts: { lines: 0, failures: 0, passed: null, failed: 0, total: null },
            failures: [],
            omitted: 0,
          },
          exitCode: 0,
        };
      }
      const unfilterable = prevFailed && prevFailures.length === 0
        || prev?.truncated === true
        || prevFailures.some((entry) => entry && entry.identityChanged === true);
      if (unfilterable) {
        rerunMeta = { rerunFailed: true, filtered: false, fallbackFullCommand: true };
      } else {
        const rebuilt = buildRerunCommand(runner, effectiveCommand, prevFailures);
        effectiveCommand = rebuilt.command;
        rerunMeta = {
          rerunFailed: true,
          filtered: rebuilt.filtered,
          ...(rebuilt.fallbackFullCommand ? { fallbackFullCommand: true } : {}),
        };
      }
    }

    // Node's default spec reporter is not TAP-parseable; request TAP for this recipe run only.
    const execCommand = runner === 'node-test' ? ensureNodeTapReporter(effectiveCommand) : effectiveCommand;

    // Redact the complete command first, then clip, so no credential fragment survives the cut.
    const label = scrubFn(execCommand.join(' ')).slice(0, 120);
    const invoke = () => spawnFn(execCommand[0], execCommand.slice(1), { cwd, ...(callSignal ? { signal: callSignal } : {}) });
    const outcome = await runAudited(name, { command: execCommand }, invoke, (o) => (o && o.exitCode !== 0 ? (typeof o.exitCode === 'number' ? o.exitCode : 1) : null));
    const summary = name === 'test'
      ? summarizeTestOutput(outcome.stdout, outcome.stderr)
      : summarizeBuildOutput(outcome.stdout, outcome.stderr);
    // An undetected runner (e.g. `npm test` -> `node --test`) still gets structured counts
    // and failingTests when its output carries Node's spec/TAP summary lines. `runner` stays
    // null so reporter flags and rerun rewriting behave exactly as for any generic command.
    const undetectedNodeTest = name === 'test' && !runner
      && looksLikeNodeTestOutput(`${outcome.stdout ?? ''}\n${outcome.stderr ?? ''}`);
    const native = name === 'test' && (runner || undetectedNodeTest)
      ? parseRunnerOutput(runner ?? 'node-test', execCommand, outcome.stdout, outcome.stderr, { cwd, scrubFn })
      : null;
    const raw = `${normalizeText(outcome.stdout)}${outcome.stderr ? `\n${normalizeText(outcome.stderr)}` : ''}`;
    const spill = spillFullOutput({ text: raw, label: name, spillDir, redact, patterns, noSpill });
    const summaryIssueLines = summary[name === 'test' ? 'failures' : 'issues'];
    // For an undetected Node runner the line-based summary does not recognize `\u2716` result
    // lines, so surface the parsed failing test names instead of an empty failures list.
    const specFailureFallback = name === 'test' && !runner && native && summaryIssueLines.length === 0
      ? native.failingTests.map((t) => `${t.name}${t.file ? ` (${t.file}${t.line ? `:${t.line}` : ''})` : ''}`)
      : [];
    const boundedList = bounded([...summaryIssueLines, ...specFailureFallback].map((l) => scrubFn(l)), maxItems);

    const nativeFailing = native
      ? native.failingTests.map(({ rawName: _raw, ...rest }) => rest)
      : null;
    const boundedNative = nativeFailing ? boundedFailing(nativeFailing, maxItems, TEST_FAILING_TESTS_MAX_BYTES) : null;

    if (name === 'test' && !noSpill) {
      const historyFailures = native
        ? native.failingTests.map((entry) => {
          const savedRaw = scrubFn(entry.rawName);
          return {
            name: entry.name,
            rawName: savedRaw,
            ...(savedRaw !== entry.rawName ? { identityChanged: true } : {}),
            file: entry.file,
            line: entry.line,
            message: entry.message,
          };
        })
        : summary.failures.map((line) => {
          const saved = scrubFn(line);
          return {
            name: saved,
            rawName: saved,
            ...(saved !== line ? { identityChanged: true } : {}),
          };
        });
      const truncatedHistory = historyFailures.length > 200;
      try {
        saveRecipeHistory(spillDir, baseHistKey, {
          version: 1,
          updatedAt: new Date().toISOString(),
          exitCode: outcome.exitCode,
          runner,
          ...(truncatedHistory ? { truncated: true } : {}),
          failingTests: historyFailures.slice(0, 200),
        });
        saveRecipeHistory(spillDir, lastTestKey(cwd), {
          version: 1,
          updatedAt: new Date().toISOString(),
          command: baseCommand,
        });
      } catch { /* non-fatal history persistence error */ }
    }

    const counts = native
      ? {
        lines: summary.counts.lines,
        failures: native.failingTests.length || summary.counts.failures,
        passed: native.counts.passed,
        failed: native.counts.failed,
        total: native.counts.total,
      }
      : summary.counts;

    let shortFailureOutput = null;
    if (name === 'test' && outcome.exitCode !== 0) {
      const rawBytes = Buffer.byteLength(raw, 'utf8');
      const hasDetailedFailure = Boolean(native && native.failingTests.some((t) => t.message));
      const hasCollectedFailures = boundedList.items.length > 0 || Boolean(boundedNative && boundedNative.items.length > 0);
      if (!hasDetailedFailure && !hasCollectedFailures && rawBytes > 0) {
        const clippedRaw = scrubFn(raw).trim();
        if (Buffer.byteLength(clippedRaw, 'utf8') <= TEST_SHORT_FAILURE_BYTES) {
          shortFailureOutput = clippedRaw;
        } else {
          const buf = Buffer.from(clippedRaw, 'utf8');
          // Reserve the 3 bytes of the ellipsis so the final string stays within the budget.
          let end = Math.min(TEST_SHORT_FAILURE_BYTES - 3, buf.length);
          // Never cut inside a UTF-8 continuation sequence.
          while (end > 0 && end < buf.length && (buf[end] & 0xc0) === 0x80) end -= 1;
          shortFailureOutput = `${buf.subarray(0, end).toString('utf8')}...`;
        }
      }
    }

    const payload = {
      ok: outcome.exitCode === 0,
      ...JSON_ENVELOPE_MARKER,
      recipe: name,
      command: label,
      exitCode: outcome.exitCode,
      ...(outcome.signal ? { signal: outcome.signal } : {}),
      ...(outcome.truncated ? { outputTruncated: true } : {}),
      ...(outcome.timedOut || state.timedOut ? { timedOut: true } : {}),
      ...(rerunMeta ?? {}),
      ...(native && runner ? { runner } : {}),
      counts,
      [name === 'test' ? 'failures' : 'issues']: boundedList.items,
      ...(boundedNative ? { failingTests: boundedNative.items } : {}),
      ...(boundedNative && boundedNative.omitted > 0 ? { omittedFailingTests: boundedNative.omitted } : {}),
      ...(shortFailureOutput !== null ? { output: shortFailureOutput } : {}),
      omitted: boundedList.omitted,
      spill,
      ...(spillFailed(spill) ? { spillDegraded: true } : {}),
    };
    return { payload, exitCode: outcome.exitCode };
  }
  if (name === 'gh-prs' || name === 'gh-ci') {
    const repo = normRepo(operands[0]);
    const repoOut = repo === null ? null : scrubFn(repo);
    const label = name === 'gh-prs' ? 'gh pr list' : 'gh run list';
    const args = name === 'gh-prs'
      ? ['pr', 'list', ...(repo ? ['--repo', repo] : []), '--limit', '60', '--json', 'number,title,reviewDecision,statusCheckRollup,updatedAt']
      : ['run', 'list', ...(repo ? ['--repo', repo] : []), '--limit', '20', '--json', 'databaseId,name,status,conclusion,headBranch,updatedAt'];
    const invoke = () => spawnFn('gh', args, { cwd, ...(callSignal ? { signal: callSignal } : {}) });
    const outcome = await runAudited(label, { repo, args }, invoke, (o) => (o && o.exitCode !== 0 ? (typeof o.exitCode === 'number' ? o.exitCode : 1) : null));
    if (outcome.exitCode !== 0) {
      const message = scrubFn(outcome.stderr).trim() || 'gh failed';
      const raw = `${normalizeText(outcome.stdout)}\n${normalizeText(outcome.stderr)}`;
      const spill = spillFullOutput({ text: raw, label: name, spillDir, redact, patterns, noSpill });
      return {
        payload: {
          ok: false,
          ...JSON_ENVELOPE_MARKER,
          recipe: name,
          repo: repoOut,
          exitCode: outcome.exitCode,
          error: message,
          spill,
          ...(spillFailed(spill) ? { spillDegraded: true } : {}),
        },
        exitCode: outcome.exitCode,
      };
    }
    let parsed;
    try {
      parsed = JSON.parse(outcome.stdout);
    } catch (e) {
      return { payload: { ok: false, ...JSON_ENVELOPE_MARKER, recipe: name, repo: repoOut, error: 'gh returned invalid JSON' }, exitCode: 1 };
    }
    if (!Array.isArray(parsed)) {
      return {
        payload: { ok: false, ...JSON_ENVELOPE_MARKER, recipe: name, repo: repoOut, error: 'gh returned an unexpected payload (expected a list)' },
        exitCode: 1,
      };
    }
    const unavailableLookups = [];
    if (name === 'gh-ci') {
      const failingRuns = parsed.slice(0, maxItems).filter((run) => run.conclusion === 'failure' && run.databaseId);
      // Bounded fan-out: failed-job lookups run a few at a time, never serially.
      const lookups = [];
      for (let i = 0; i < failingRuns.length; i += 4) {
        const chunk = failingRuns.slice(i, i + 4);
        const settled = await Promise.allSettled(chunk.map((run) => spawnFn(
          'gh',
          ['run', 'view', String(run.databaseId), ...(repo ? ['--repo', repo] : []), '--json', 'jobs'],
          { cwd, ...(callSignal ? { signal: callSignal } : {}) },
        )));
        settled.forEach((entry, k) => lookups.push({ run: chunk[k], entry }));
      }
      for (const { run, entry } of lookups) {
        const failed = entry.status === 'fulfilled' && entry.value.exitCode === 0;
        if (!failed) {
          // An unavailable lookup is not the same as "no failed jobs": mark it for the caller.
          run.failedJobs = [];
          run.failedJobsUnavailable = true;
          unavailableLookups.push(run.databaseId ?? null);
          continue;
        }
        try {
          const view = JSON.parse(entry.value.stdout);
          const jobs = Array.isArray(view.jobs) ? view.jobs : [];
          run.failedJobs = jobs.filter((job) => job.conclusion === 'failure').map((job) => job.name);
        } catch {
          run.failedJobs = [];
          run.failedJobsUnavailable = true;
          unavailableLookups.push(run.databaseId ?? null);
        }
      }
    }
    const summary = name === 'gh-prs'
      ? summarizeGhPrs(parsed, { maxItems, scrubFn })
      : summarizeGhCi(parsed, { maxItems, scrubFn });
    // The spill holds the enriched results (including failedJobs and any unavailable marker),
    // so a lookup that failed is never lost behind the summary.
    const spillText = name === 'gh-ci' ? JSON.stringify(parsed) : normalizeText(outcome.stdout);
    const spill = spillFullOutput({ text: spillText, label: name, spillDir, redact, patterns, noSpill });
    return {
      payload: {
        ok: true,
        ...JSON_ENVELOPE_MARKER,
        recipe: name,
        repo: repoOut,
        ...summary,
        ...(unavailableLookups.length > 0 ? { failedJobsUnavailable: unavailableLookups } : {}),
        spill,
        ...(spillFailed(spill) ? { spillDegraded: true } : {}),
      },
      exitCode: 0,
    };
  }
  if (name === 'mcp-batch') {
    const [server, tool, argsFile] = operands;
    if (!server || !tool || !argsFile) throw new Error('mcp-batch requires <server> <tool> <args.jsonl>');
    const filePath = resolve(argsFile);
    const rawText = readRegularBatchFile(filePath, RECIPE_MAX_BATCH_BYTES);
    // Keep the original line numbers: blank lines are skipped but not renumbered.
    const lines = normalizeText(rawText)
      .split('\n')
      .map((text, index) => ({ line: index + 1, text: text.trim() }))
      .filter((entry) => entry.text !== '');
    if (lines.length > RECIPE_MAX_BATCH_LINES) {
      throw new Error(`mcp-batch accepts at most ${RECIPE_MAX_BATCH_LINES} JSON lines (got ${lines.length})`);
    }
    const qName = `mcp.${server}.${tool}`;
    const call = async (input) => {
      // Enforce the CLI policy (allow/deny lists, readonly and destructive annotations) before
      // any row reaches the upstream: the batch path does not go through the program dispatcher.
      if (authorize) await authorize(qName);
      const invoke = (inp) => (runtime?.registry
        ? runtime.registry.call(qName, inp, callSignal ? { signal: callSignal } : {})
        : Promise.reject(new Error('mcp-batch requires a configured runtime')));
      // Quotas (max-tool-calls, max-inflight, upstream bytes, subcall timeout) apply per call.
      return dispatch ? dispatch.call(qName, input, invoke, callSignal ?? undefined) : invoke(input);
    };
    // safeJsonStringify keeps Map/Set/Error/circular/BigInt results serializable; each response is
    // capped so a verbose tool cannot build an unbounded string in the heap.
    const stringifyValue = (value) => {
      let text;
      try { text = safeJsonStringify(value); } catch { text = JSON.stringify(String(value)); }
      // Scrub before capping so a secret is never cut in half and left unredacted.
      const safe = scrub(text, redact, patterns);
      return safe.length > maxResultChars
        ? `${safe.slice(0, maxResultChars)}...[codemode] result truncated at ${maxResultChars} chars`
        : safe;
    };
    // Each spill entry is a complete JSON document on its own; a response over the per-entry
    // budget becomes a valid object with a quoted preview and truncation metadata (never a
    // clipped fragment spliced into the array).
    const formatSpillEntry = (entry) => {
      let text;
      try { text = safeJsonStringify(entry); } catch {
        text = JSON.stringify({ line: entry.line, ok: entry.ok, result: String(entry.result ?? entry.error ?? '') });
      }
      const safe = scrub(text, redact, patterns);
      if (safe.length <= maxResultChars) return safe;
      return JSON.stringify({
        line: entry.line,
        ok: entry.ok,
        truncated: true,
        preview: safe.slice(0, maxResultChars),
      });
    };
    let writer = null;
    let spillError = null;
    let finalized = false;
    let writtenEntries = 0;
    let usedSpillChars = 0;
    let omittedEntries = 0;
    if (!noSpill) {
      try {
        writer = createSpillStreamWriter(spillDir ?? undefined, { label: 'mcp-batch' });
        writer.write('[');
      } catch (e) {
        spillError = e instanceof Error ? e.message : String(e);
        writer?.abort();
        writer = null;
      }
    }
    const SPILL_FOOTER_RESERVE_BYTES = 256;
    const writeEntryToSpill = (part) => {
      if (!writer) return;
      const chunk = `${writtenEntries > 0 ? ',' : ''}${part}`;
      const chunkBytes = Buffer.byteLength(chunk, 'utf8');
      if (
        usedSpillChars + part.length > maxSpillChars
        || writer.bytes() + chunkBytes + SPILL_FOOTER_RESERVE_BYTES > writer.maxBytes
      ) {
        omittedEntries += 1;
        return;
      }
      try {
        writer.write(chunk);
        writtenEntries += 1;
        usedSpillChars += part.length + 1;
      } catch (e) {
        spillError = e instanceof Error ? e.message : String(e);
        writer.abort();
        writer = null;
      }
    };
    const concurrency = 4;
    let stopped = false;
    let okCount = 0;
    let errorCount = 0;
    let dispatched = 0;
    const errors = [];
    const preview = [];
    const runBatch = async () => {
      for (let i = 0; i < lines.length; i += concurrency) {
        if (hostInterrupt.signal || callSignal?.aborted) {
          stopped = true;
          break;
        }
        const batch = lines.slice(i, i + concurrency);
        const settled = await Promise.allSettled(batch.map((entry) => {
          let parsed;
          try {
            parsed = JSON.parse(entry.text);
          } catch {
            return Promise.reject(new Error('invalid JSON on this line'));
          }
          return call(parsed);
        }));
        for (let k = 0; k < settled.length; k += 1) {
          const entry = settled[k];
          const lineNum = batch[k].line;
          dispatched += 1;
          if (entry.status === 'fulfilled') {
            okCount += 1;
            if (preview.length < maxItems) {
              preview.push({ line: lineNum, result: stringifyValue(entry.value) });
            }
            writeEntryToSpill(formatSpillEntry({ line: lineNum, ok: true, result: entry.value }));
          } else {
            errorCount += 1;
            const message = scrub(entry.reason instanceof Error ? entry.reason.message : String(entry.reason), redact, patterns);
            errors.push({ line: lineNum, error: message });
            writeEntryToSpill(formatSpillEntry({ line: lineNum, ok: false, error: message }));
          }
        }
      }
      return { okCount, errorCount, dispatched };
    };
    // The batch is audited as one receipt, like any other recipe tool call; a partial or
    // failing batch records an error receipt.
    let spill;
    try {
      await runAudited('mcp-batch', { tool: qName, calls: lines.length }, runBatch,
        (s) => (s.dispatched < lines.length || s.errorCount > 0 ? 1 : null));
      stopped = stopped || dispatched < lines.length;
      const stopReason = stopped ? (state.timedOut ? 'timeout' : (hostInterrupt.signal ? 'interrupted' : 'aborted')) : null;
      if (noSpill) {
        spill = { path: null, skipped: true };
      } else if (writer) {
        try {
          if (omittedEntries > 0) {
            writer.write(`${writtenEntries > 0 ? ',' : ''}{"truncated":true,"omittedEntries":${omittedEntries}}`);
            writtenEntries += 1;
          }
          if (stopped) {
            writer.write(`${writtenEntries > 0 ? ',' : ''}{"cancelled":true,"dispatched":${dispatched},"total":${lines.length},"reason":${JSON.stringify(stopReason)}}`);
          }
          writer.write(']');
          const written = writer.finish();
          finalized = true;
          spill = { path: written.path, bytes: written.bytes };
        } catch (e) {
          spillError = e instanceof Error ? e.message : String(e);
          writer.abort();
          writer = null;
          spill = { path: null, error: spillError };
        }
      } else {
        spill = { path: null, error: spillError ?? 'spill stream failed' };
      }
    } finally {
      if (writer && !finalized) writer.abort();
    }
    return {
      payload: {
        ok: okCount === lines.length && !stopped,
        ...JSON_ENVELOPE_MARKER,
        recipe: 'mcp-batch',
        tool: qName,
        counts: {
          calls: lines.length,
          ok: okCount,
          errors: errorCount,
          ...(stopped ? { dispatched } : {}),
        },
        ...(stopped ? { cancelled: true, ...(state.timedOut ? { timedOut: true } : {}) } : {}),
        results: preview,
        omitted: Math.max(0, okCount - preview.length),
        errors,
        spill,
        ...(spillFailed(spill) ? { spillDegraded: true } : {}),
      },
      exitCode: okCount === lines.length && !stopped ? 0 : 1,
    };
  }
  if (name === 'wrap') {
    if (command.length === 0) throw new Error('wrap requires a command after "--"');
    compileWrapGrep(grep);
    const label = scrubFn(command.join(' ')).slice(0, 120);
    const invoke = () => spawnFn(command[0], command.slice(1), { cwd, ...(callSignal ? { signal: callSignal } : {}) });
    const outcome = await runAudited('wrap', { command }, invoke, (o) => (o && o.exitCode !== 0 ? (typeof o.exitCode === 'number' ? o.exitCode : 1) : null));
    const rawOut = String(outcome.stdout ?? '');
    const rawErr = String(outcome.stderr ?? '');
    // Keep the original bytes so unredacted passthrough is byte-for-byte and the threshold counts
    // real byte length (UTF-8 decoding cannot recover non-UTF-8 or invalid sequences).
    const rawOutBytes = Buffer.isBuffer(outcome.stdoutBytes) ? outcome.stdoutBytes : Buffer.from(rawOut, 'utf8');
    const rawErrBytes = Buffer.isBuffer(outcome.stderrBytes) ? outcome.stderrBytes : Buffer.from(rawErr, 'utf8');
    // totalBytes measures raw output bytes against thresholdBytes; spill.bytes records the redacted bytes on disk.
    const totalBytes = rawOutBytes.length + rawErrBytes.length;
    const exitCode = typeof outcome.exitCode === 'number' ? outcome.exitCode : 1;
    if (!diff && totalBytes <= thresholdBytes && !outcome.truncated) {
      if (resolvedPreset === 'gh' && totalBytes > 512) {
        const combinedGh = combineOutput(rawOut, rawErr);
        // Plain-text gh output cannot be summarized: skip scrubbing and JSON.parse entirely.
        const ghLead = combinedGh.trimStart()[0];
        if (ghLead === '{' || ghLead === '[') {
          // Scrub/normalize once and reuse the same text for the summary and the spill so a large
          // payload is not scanned twice; when redact is off this is just normalizeText().
          const ghSummarySource = scrub(combinedGh, redact, patterns);
          const ghSummary = summarizeGhJsonOutput(ghSummarySource, { maxItems });
          if (ghSummary && (ghSummary.prunedKeys > 0 || (ghSummary.omittedItems ?? 0) > 0)) {
            const spill = spillFullOutput({ text: ghSummarySource, label: 'wrap', spillDir, redact, patterns, noSpill, preScrubbed: true });
            const basePayload = {
              ok: exitCode === 0,
              ...JSON_ENVELOPE_MARKER,
              recipe: 'wrap',
              preset: 'gh',
              command: label,
              exitCode,
              ...(outcome.signal ? { signal: outcome.signal } : {}),
              ...(outcome.timedOut || state.timedOut ? { timedOut: true } : {}),
              bytes: totalBytes,
              structuredSummary: ghSummary,
              spill,
              ...(spillFailed(spill) ? { spillDegraded: true } : {}),
            };
            const savings = computeEnvelopeSavingsWithText(totalBytes, (cand) => safeJsonStringify(cand ? { ...basePayload, savings: cand } : basePayload))?.savings ?? null;
            return {
              passthrough: false,
              payload: {
                ok: exitCode === 0,
                ...JSON_ENVELOPE_MARKER,
                recipe: 'wrap',
                preset: 'gh',
                command: label,
                exitCode,
                ...(outcome.signal ? { signal: outcome.signal } : {}),
                ...(outcome.timedOut || state.timedOut ? { timedOut: true } : {}),
                bytes: totalBytes,
                structuredSummary: ghSummary,
                ...(savings ? { savings } : {}),
                spill,
                ...(spillFailed(spill) ? { spillDegraded: true } : {}),
              },
              exitCode,
            };
          }
        }
      }
      // Do not normalize line endings in passthrough mode so output stays identical to direct execution.
      const redactedOut = redact ? redactText(rawOut, { patterns }) : null;
      const redactedErr = redact ? redactText(rawErr, { patterns }) : null;
      const safeStdout = redactedOut ? redactedOut.text : rawOut;
      const safeStderr = redactedErr ? redactedErr.text : rawErr;
      if (format === 'json') {
        // Fidelity notes: `stdout`/`stderr` are UTF-8 strings (JSON cannot carry arbitrary bytes),
        // so `stdoutBytes`/`stderrBytes` keep the raw captured byte counts (`bytes` is their sum)
        // and `lossyUtf8` marks raw streams that were not valid UTF-8. `redacted` counts the
        // secrets scrubbed from the wrapped streams, like the compact envelope's count.
        const redactedCount = (redactedOut ? redactedOut.count : 0) + (redactedErr ? redactedErr.count : 0);
        const lossyUtf8 = !Buffer.from(rawOutBytes.toString('utf8'), 'utf8').equals(rawOutBytes)
          || !Buffer.from(rawErrBytes.toString('utf8'), 'utf8').equals(rawErrBytes);
        const wrapper = {
          ok: exitCode === 0,
          envelope: 'passthrough',
          passthrough: true,
          recipe: 'wrap',
          command: label,
          exitCode,
          ...(outcome.signal ? { signal: outcome.signal } : {}),
          ...(outcome.timedOut || state.timedOut ? { timedOut: true } : {}),
          bytes: totalBytes,
          stdoutBytes: rawOutBytes.length,
          stderrBytes: rawErrBytes.length,
          ...(redactedCount > 0 ? { redacted: redactedCount } : {}),
          ...(lossyUtf8 ? { lossyUtf8: true } : {}),
          stdout: safeStdout,
          stderr: safeStderr,
        };
        // JSON escaping (\n, control chars) can grow well past the raw byte threshold; only emit
        // the wrapper when the serialized envelope still fits the same `--threshold` budget,
        // otherwise fall through to the bounded JSON summary plus spill below.
        const wrapperText = safeJsonStringify(wrapper);
        if (typeof wrapperText === 'string' && Buffer.byteLength(wrapperText, 'utf8') <= thresholdBytes) {
          return { passthrough: false, payload: wrapper, exitCode };
        }
      } else {
        return {
          passthrough: true,
          stdout: safeStdout,
          stderr: safeStderr,
          ...(redact ? {} : { stdoutBytes: rawOutBytes, stderrBytes: rawErrBytes }),
          exitCode,
        };
      }
      // fall through: wrapper too large once escaped -> bounded JSON summary + spill
    }
    const combined = combineOutput(rawOut, rawErr);
    const spill = spillFullOutput({ text: combined, label: 'wrap', spillDir, redact, patterns, noSpill });
    // Redact the whole combined output before splitting it into excerpts: multiline contexts
    // (quoted values, PEM blocks) are only recognized on the complete text, not per line.
    const summaryText = redact ? scrub(combined, true, patterns) : normalizeText(combined);
    // Normalize (ANSI, carriage-return progress, consecutive duplicates, vendor stack
    // frames) BEFORE clipping: the summary is signal, the spill keeps the full redacted raw.
    const normalized = normalizeOutput(summaryText);
    // Normalization can CREATE a secret match by joining fragments the first redaction pass
    // saw separately (an ANSI escape inside a token), so scrub the normalized text again
    // before it feeds the summary and the --diff history. `redact: false` stays byte-faithful.
    const summarySource = redact && normalized.changed
      ? redactText(normalized.text, { patterns }).text
      : normalized.text;
    const summary = summarizeWrapOutput(summarySource, '', {
      grep,
      headLines,
      tailLines,
      maxLineChars,
      maxMatches: maxItems,
      scrubFn: identity,
    });
    const structuredSummary = resolvedPreset
      ? summarizeWrapPreset(resolvedPreset, summarySource, { maxItems, maxLineChars })
      : null;
    const key = historyKey(cwd, 'wrap', command);
    let historySaveFailed = false;
    const computeHistory = (prev, historyExisted, { persist = true } = {}) => {
      const re = compileWrapGrep(grep);
      const splitLines = summarySource === '' ? [] : summarySource.split('\n').filter((l) => l.trim() !== '');
      const failingItems = [...new Set(splitLines.filter((line) => re.test(line)))];
      const seenItems = [...new Set(splitLines.filter((line) => /^\s*(?:ok|pass)\b/i.test(line)))];
      const result = computeWrapDiff(prev, { exitCode, failingItems, seenItems });
      // --diff runs always persist; a plain wrap only seeds a baseline that does not exist yet, so
      // it never overwrites the streaks/flaky history --diff owns (and a transient read failure
      // that returns null cannot be mistaken for "no history" thanks to hasRecipeHistory).
      if (persist && !noSpill && (diff || (!prev && !historyExisted))) {
        try {
          saveRecipeHistory(spillDir, key, result.nextRecord);
        } catch {
          historySaveFailed = true;
        }
      }
      return result;
    };
    let computed = null;
    if (diff) {
      if (noSpill) {
        computed = computeHistory(null, false);
      } else {
        const locked = withRecipeHistoryLock(spillDir, key, () => {
          let existed;
          try {
            existed = hasRecipeHistory(spillDir, key);
          } catch {
            // Existence could not be established (non-ENOENT): never overwrite existing history.
            existed = true;
          }
          return computeHistory(loadRecipeHistory(spillDir, key), existed);
        }, {
          onLockFailed: () => { historySaveFailed = true; },
        });
        if (locked.acquired) computed = locked.value;
        else {
          // Lock not acquired: report the failure but never hide the wrapped command's result.
          historySaveFailed = true;
          computed = computeHistory(loadRecipeHistory(spillDir, key), true, { persist: false });
        }
      }
    } else if (!noSpill) {
      withRecipeHistoryLock(spillDir, key, () => {
        let exists;
        try {
          exists = hasRecipeHistory(spillDir, key);
        } catch {
          historySaveFailed = true;
          return null;
        }
        if (exists) return null;
        return computeHistory(null, false);
      }, {
        onLockFailed: () => { historySaveFailed = true; },
      });
    }
    const normalizationField = normalized.changed ? { normalized: normalized.stats } : {};
    if (diff) {
      const clipDiffLine = (line) => (line.length > maxLineChars ? `${line.slice(0, maxLineChars)}...` : line);
      const boundList = (list, mapFn) => ({
        items: list.slice(0, maxItems).map(mapFn),
        omitted: Math.max(0, list.length - maxItems),
      });
      const isBaseline = !computed.diff.hasPrevious;
      const diffNew = boundList(isBaseline ? [] : computed.diff.new, clipDiffLine);
      const diffBaseline = boundList(isBaseline ? computed.diff.new : [], clipDiffLine);
      const diffFixed = boundList(isBaseline ? [] : computed.diff.fixed, clipDiffLine);
      const diffStill = boundList(isBaseline ? [] : computed.diff.stillFailing, (entry) => ({ item: clipDiffLine(entry.item), runs: entry.runs }));
      const diffNotRun = boundList(isBaseline ? [] : computed.diff.notRun, clipDiffLine);
      const diffFlaky = boundList(isBaseline ? [] : computed.diff.flaky, clipDiffLine);
      const diffOmitted = {
        new: diffNew.omitted,
        fixed: diffFixed.omitted,
        stillFailing: diffStill.omitted,
        notRun: diffNotRun.omitted,
        flaky: diffFlaky.omitted,
        ...(diffBaseline.omitted > 0 ? { baselineFailing: diffBaseline.omitted } : {}),
      };
      const diffPayload = {
        hasPrevious: computed.diff.hasPrevious,
        ...(isBaseline ? { baseline: true, baselineFailing: diffBaseline.items } : {}),
        identical: computed.diff.identical,
        new: diffNew.items,
        fixed: diffFixed.items,
        stillFailing: diffStill.items,
        notRun: diffNotRun.items,
        flaky: diffFlaky.items,
        ...(Object.values(diffOmitted).some((n) => n > 0) ? { omitted: diffOmitted } : {}),
      };
      const basePayload = {
        ok: exitCode === 0,
        ...JSON_ENVELOPE_MARKER,
        recipe: 'wrap',
        ...(resolvedPreset ? { preset: resolvedPreset } : {}),
        command: label,
        exitCode,
        ...(outcome.signal ? { signal: outcome.signal } : {}),
        ...(outcome.truncated ? { outputTruncated: true } : {}),
        ...(outcome.timedOut || state.timedOut ? { timedOut: true } : {}),
        ...(noSpill ? { historyUnavailable: true } : {}),
        ...(historySaveFailed ? { historySaveFailed: true } : {}),
        identical: computed.identical,
        ...normalizationField,
        ...(structuredSummary ? { structuredSummary } : {}),
        ...(computed.summary ? { summary: computed.summary } : {}),
        diff: diffPayload,
        counts: summary.counts,
        spill,
        ...(spillFailed(spill) ? { spillDegraded: true } : {}),
      };
      const savings = computeEnvelopeSavingsWithText(totalBytes, (cand) => safeJsonStringify(cand ? { ...basePayload, savings: cand } : basePayload))?.savings ?? null;
      return {
        passthrough: false,
        payload: {
          ok: exitCode === 0,
          ...JSON_ENVELOPE_MARKER,
          recipe: 'wrap',
          ...(resolvedPreset ? { preset: resolvedPreset } : {}),
          command: label,
          exitCode,
          ...(outcome.signal ? { signal: outcome.signal } : {}),
          ...(outcome.truncated ? { outputTruncated: true } : {}),
          ...(outcome.timedOut || state.timedOut ? { timedOut: true } : {}),
          ...(noSpill ? { historyUnavailable: true } : {}),
          ...(historySaveFailed ? { historySaveFailed: true } : {}),
          identical: computed.identical,
          ...normalizationField,
          ...(structuredSummary ? { structuredSummary } : {}),
          ...(computed.summary ? { summary: computed.summary } : {}),
          diff: diffPayload,
          counts: summary.counts,
          ...(savings ? { savings } : {}),
          spill,
          ...(spillFailed(spill) ? { spillDegraded: true } : {}),
        },
        exitCode,
      };
    }
    const basePayload = {
      ok: exitCode === 0,
      ...JSON_ENVELOPE_MARKER,
      recipe: 'wrap',
      ...(resolvedPreset ? { preset: resolvedPreset } : {}),
      command: label,
      exitCode,
      ...(outcome.signal ? { signal: outcome.signal } : {}),
      ...(outcome.truncated ? { outputTruncated: true } : {}),
      ...(outcome.timedOut || state.timedOut ? { timedOut: true } : {}),
      thresholdBytes,
      bytes: totalBytes,
      ...normalizationField,
      ...(structuredSummary ? { structuredSummary } : {}),
      counts: summary.counts,
      head: summary.head,
      tail: summary.tail,
      matches: summary.matches,
      omittedMatches: summary.omittedMatches,
      spill,
      ...(spillFailed(spill) ? { spillDegraded: true } : {}),
      ...(historySaveFailed ? { historySaveFailed: true } : {}),
    };
    const savings = computeEnvelopeSavingsWithText(totalBytes, (cand) => safeJsonStringify(cand ? { ...basePayload, savings: cand } : basePayload))?.savings ?? null;
    return {
      passthrough: false,
      payload: {
        ok: exitCode === 0,
        ...JSON_ENVELOPE_MARKER,
        recipe: 'wrap',
        ...(resolvedPreset ? { preset: resolvedPreset } : {}),
        command: label,
        exitCode,
        ...(outcome.signal ? { signal: outcome.signal } : {}),
        ...(outcome.truncated ? { outputTruncated: true } : {}),
        ...(outcome.timedOut || state.timedOut ? { timedOut: true } : {}),
        thresholdBytes,
        bytes: totalBytes,
        ...normalizationField,
        ...(structuredSummary ? { structuredSummary } : {}),
        counts: summary.counts,
        head: summary.head,
        tail: summary.tail,
        matches: summary.matches,
        omittedMatches: summary.omittedMatches,
        ...(savings ? { savings } : {}),
        spill,
        ...(spillFailed(spill) ? { spillDegraded: true } : {}),
        ...(historySaveFailed ? { historySaveFailed: true } : {}),
      },
      exitCode,
    };
  }
  throw new Error(`unknown recipe: ${name}`);
}
