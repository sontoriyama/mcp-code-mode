// Official opt-in external plugin: git (git-diff).
// Load explicitly with: --plugin-dir examples/plugins/git (or MCP_CODE_MODE_PLUGIN_DIRS).
// Zero external dependencies; Node.js >=20 ESM. Importing this module stays side-effect free.
import { execFile } from 'node:child_process';
import { basename } from 'node:path';

export const apiVersion = 1;
export const capabilities = Object.freeze({ requiresExec: true, requiresNetwork: false });
export const name = 'git';

const MAX_REFS = 2;
const MAX_PATHSPECS = 64;
const MAX_EXCLUDED_PATHSPECS = 64;
const MAX_ARG_CHARS = 256;
const MAX_HUNKS_PER_FILE = 8;
const MAX_HUNK_HEADER_CHARS = 160;
const MAX_DIFF_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

// Strict allowlist of read-only, side-effect-free `git diff` flags.
// Dangerous flags (--output, --ext-diff, --textconv, --no-index, -c, --git-dir, etc.)
// are intentionally excluded and rejected fail-closed.
const ALLOWED_BOOL_FLAGS = new Set([
  '--staged',
  '--cached',
  '--ignore-space-change',
  '-b',
  '--ignore-all-space',
  '-w',
  '--ignore-blank-lines',
  '--no-renames',
  '--find-renames',
  '-M',
  '--histogram',
  '--patience',
  '--minimal',
]);

// Compact/summary flags that already produce bounded output; the noisy-command rule
// leaves these untouched so ordinary workflows like `git diff --stat` never get interrupted.
const COMPACT_DIFF_FLAGS = new Set([
  '--stat',
  '--shortstat',
  '--numstat',
  '--dirstat',
  '--name-only',
  '--name-status',
  '--summary',
  '--check',
  '--quiet',
  '-q',
  '--raw',
  '--help',
  '-h',
  '--version',
]);

const LOCKFILE_BASENAMES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'Cargo.lock',
  'go.sum',
  'poetry.lock',
  'Pipfile.lock',
  'uv.lock',
  'composer.lock',
  'Gemfile.lock',
  'Podfile.lock',
  'flake.lock',
  'packages.lock.json',
]);

const GENERATED_SUFFIXES = [
  '.min.js',
  '.min.mjs',
  '.min.cjs',
  '.min.css',
  '.js.map',
  '.mjs.map',
  '.cjs.map',
  '.css.map',
];

const NOISE_GLOB_EXCLUDES = Object.freeze([
  ...[...LOCKFILE_BASENAMES].flatMap((base) => [`:(exclude,glob)${base}`, `:(exclude,glob)**/${base}`]),
  ...GENERATED_SUFFIXES.map((suffix) => `:(exclude,glob)*${suffix}`),
  ...GENERATED_SUFFIXES.map((suffix) => `:(exclude,glob)**/*${suffix}`),
]);

const HARDENED_GIT_PREFIX = Object.freeze([
  '--no-pager',
  '-c', 'diff.external=',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.pager=cat',
  '-c', 'core.quotePath=false',
  'diff',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
]);

const DANGEROUS_GIT_ENV_KEYS = Object.freeze([
  'GIT_EXTERNAL_DIFF',
  'GIT_DIFF_OPTS',
  'GIT_PAGER',
  'GIT_EXEC_PATH',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'PAGER',
]);

function hasControlChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function classifyNoisePath(filePath) {
  const normalized = String(filePath ?? '').replace(/\\/g, '/');
  const base = basename(normalized);
  if (LOCKFILE_BASENAMES.has(base)) return 'lockfile';
  const lower = base.toLowerCase();
  for (const suffix of GENERATED_SUFFIXES) {
    if (lower.endsWith(suffix)) return 'generated';
  }
  return null;
}

function parseUnifiedContextFlag(token) {
  if (token.startsWith('--unified=')) {
    const raw = token.slice('--unified='.length);
    if (!/^\d+$/.test(raw)) return null;
    const n = Number(raw);
    if (n < 0 || n > 20) return null;
    return `--unified=${n}`;
  }
  if (/^-U\d+$/.test(token)) {
    const n = Number(token.slice(2));
    if (n < 0 || n > 20) return null;
    return `-U${n}`;
  }
  return null;
}

/**
 * Parses and validates `git diff` arguments against a strict fail-closed allowlist.
 * Accepts optional leading `['git', 'diff']` (from wrapper rewrites) and separates
 * flags/refs from pathspecs at `--`.
 */
export function parseGitDiffArgs(rawArgs = []) {
  const input = Array.isArray(rawArgs) ? rawArgs.map((item) => String(item)) : [];
  let start = 0;
  if (input[0] === 'git' && input[1] === 'diff') {
    start = 2;
  }

  const flags = [];
  const refs = [];
  const pathspecs = [];
  let includeLockfiles = false;
  let afterDoubleDash = false;

  for (let i = start; i < input.length; i += 1) {
    const token = input[i];
    if (token.length === 0 || token.length > MAX_ARG_CHARS || hasControlChars(token)) {
      throw new Error(`git-diff: invalid argument at position ${i}`);
    }
    if (afterDoubleDash) {
      if (token.startsWith(':(')) {
        throw new Error(`git-diff: magic pathspecs are not allowed: ${token}`);
      }
      if (pathspecs.length >= MAX_PATHSPECS) {
        throw new Error(`git-diff: too many pathspecs (max ${MAX_PATHSPECS})`);
      }
      pathspecs.push(token);
      continue;
    }
    if (token === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (token === '--include-lockfiles') {
      includeLockfiles = true;
      continue;
    }
    if (token.startsWith('-')) {
      if (ALLOWED_BOOL_FLAGS.has(token)) {
        flags.push(token);
        continue;
      }
      const unified = parseUnifiedContextFlag(token);
      if (unified) {
        flags.push(unified);
        continue;
      }
      throw new Error(`git-diff: unsupported or disallowed flag: ${token}`);
    }
    if (token.startsWith(':(')) {
      throw new Error(`git-diff: magic pathspecs are not allowed: ${token}`);
    }
    if (refs.length >= MAX_REFS) {
      throw new Error(`git-diff: too many positional refs before '--' (max ${MAX_REFS}; put file paths after '--')`);
    }
    refs.push(token);
  }

  return { flags, refs, pathspecs, includeLockfiles };
}

function sanitizedGitEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of DANGEROUS_GIT_ENV_KEYS) {
    delete env[key];
  }
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)) {
      delete env[key];
    }
  }
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

function defaultExecGit(args, { cwd = process.cwd(), signal = null, maxOutputBytes = MAX_DIFF_BYTES } = {}) {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd,
        env: sanitizedGitEnv(process.env),
        encoding: 'utf8',
        maxBuffer: maxOutputBytes,
        timeout: DEFAULT_TIMEOUT_MS,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ exitCode: 0, signal: null, stdout: stdout ?? '', stderr: stderr ?? '', truncated: false });
          return;
        }
        const truncated = err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        const exitCode = err.code === 'ENOENT'
          ? 127
          : (Number.isInteger(err.status)
            ? err.status
            : (typeof err.code === 'number' ? err.code : 1));
        resolve({
          exitCode,
          signal: err.signal ?? null,
          stdout: stdout ?? '',
          stderr: stderr || err.message || String(err),
          truncated,
        });
      },
    );
  });
}

function normalizeNewlines(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n');
}

// Parses `git diff --numstat -z` output (NUL-delimited, safe against tabs/newlines/spaces in paths).
export function parseNumstatZ(rawStdout) {
  const text = String(rawStdout ?? '');
  if (!text) return [];
  const entries = [];
  const parts = text.split('\0');
  let i = 0;
  while (i < parts.length) {
    const chunk = parts[i];
    i += 1;
    if (!chunk) continue;
    const firstTab = chunk.indexOf('\t');
    if (firstTab === -1) continue;
    const secondTab = chunk.indexOf('\t', firstTab + 1);
    if (secondTab === -1) continue;
    const addedRaw = chunk.slice(0, firstTab);
    const removedRaw = chunk.slice(firstTab + 1, secondTab);
    let filePath = chunk.slice(secondTab + 1);
    // For renames/copies under -z, the path after the second tab is empty and followed by
    // two NUL-terminated entries: oldPath and newPath.
    if (filePath === '') {
      if (i + 1 >= parts.length) break;
      const oldPath = parts[i];
      const newPath = parts[i + 1];
      i += 2;
      filePath = newPath || oldPath;
      if (!filePath) continue;
    }
    const binary = addedRaw === '-' && removedRaw === '-';
    const added = binary ? 0 : (Number.parseInt(addedRaw, 10) || 0);
    const removed = binary ? 0 : (Number.parseInt(removedRaw, 10) || 0);
    entries.push({ path: filePath, added, removed, binary });
  }
  return entries;
}

function unquoteGitPath(rawPath) {
  if (!rawPath.startsWith('"') || !rawPath.endsWith('"')) return rawPath;
  const inner = rawPath.slice(1, -1);
  return inner.replace(/\\([\\"])/g, '$1');
}

// Extracts bounded hunk headers per file from a unified diff (`git diff --no-color`).
export function extractHunksByFile(rawDiff) {
  const hunksByFile = new Map();
  const lines = normalizeNewlines(rawDiff).split('\n');
  let currentPath = null;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      currentPath = null;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim();
      if (target === '/dev/null') {
        continue;
      }
      const unquoted = unquoteGitPath(target);
      currentPath = unquoted.startsWith('b/') ? unquoted.slice(2) : unquoted;
      if (!hunksByFile.has(currentPath)) hunksByFile.set(currentPath, []);
      continue;
    }
    if (line.startsWith('--- ') && currentPath === null) {
      const source = line.slice(4).trim();
      if (source !== '/dev/null') {
        const unquoted = unquoteGitPath(source);
        const fallbackPath = unquoted.startsWith('a/') ? unquoted.slice(2) : unquoted;
        if (!hunksByFile.has(fallbackPath)) hunksByFile.set(fallbackPath, []);
        currentPath = fallbackPath;
      }
      continue;
    }
    if (line.startsWith('rename to ')) {
      const target = unquoteGitPath(line.slice('rename to '.length).trim());
      if (target) {
        currentPath = target;
        if (!hunksByFile.has(currentPath)) hunksByFile.set(currentPath, []);
      }
      continue;
    }
    if ((line.startsWith('@@ ') || line.startsWith('@@@ ')) && currentPath !== null) {
      const list = hunksByFile.get(currentPath);
      if (list && list.length < MAX_HUNKS_PER_FILE) {
        const clipped = line.length > MAX_HUNK_HEADER_CHARS
          ? `${line.slice(0, MAX_HUNK_HEADER_CHARS)}...`
          : line;
        list.push(clipped);
      }
    }
  }
  return hunksByFile;
}

function explicitlyTargetsPath(pathspecs, filePath) {
  if (!pathspecs.length) return false;
  const normFile = filePath.replace(/\\/g, '/');
  for (const spec of pathspecs) {
    const normSpec = spec.replace(/\\/g, '/').replace(/^\.\//, '');
    if (normSpec === normFile || normFile.endsWith(`/${normSpec}`)) return true;
  }
  return false;
}

function buildGitNumstatArgs(parsed) {
  const args = [...HARDENED_GIT_PREFIX, '--numstat', '-z', ...parsed.flags, ...parsed.refs];
  if (parsed.pathspecs.length > 0) {
    args.push('--', ...parsed.pathspecs);
  }
  return args;
}

function buildGitPatchArgs(parsed, excludedPaths, useNoiseGlobs = false) {
  const args = [...HARDENED_GIT_PREFIX, ...parsed.flags, ...parsed.refs];
  if (parsed.pathspecs.length > 0 || excludedPaths.length > 0 || useNoiseGlobs) {
    args.push('--', ...parsed.pathspecs);
    if (useNoiseGlobs) {
      args.push(...NOISE_GLOB_EXCLUDES);
    } else {
      for (const p of excludedPaths) {
        args.push(`:(exclude,literal)${p}`);
      }
    }
  }
  return args;
}

async function runGitDiffCore({
  rawArgs,
  cwd,
  maxItems = 25,
  signal = null,
  execGitFn,
  scrubFn = (text) => String(text ?? ''),
  spillFullOutput = null,
  spillDir = null,
  noSpill = false,
  redact = true,
  patterns = [],
}) {
  const parsed = parseGitDiffArgs(rawArgs);

  // Step 1: fast, tiny --numstat -z pass so we always see exact counts for every changed file,
  // including omitted lockfiles/generated files, without blowing output buffers.
  const numstatArgs = buildGitNumstatArgs(parsed);
  const numstatOut = await execGitFn(numstatArgs, { cwd, signal });
  if (numstatOut.exitCode !== 0 || numstatOut.truncated || numstatOut.outputTruncated) {
    const isTrunc = Boolean(numstatOut.truncated || numstatOut.outputTruncated);
    return {
      exitCode: numstatOut.exitCode || 1,
      payload: {
        ok: false,
        recipe: 'git-diff',
        exitCode: numstatOut.exitCode || 1,
        ...(isTrunc ? { truncated: true } : {}),
        error: scrubFn(
          isTrunc
            ? 'git diff --numstat output exceeded buffer limit'
            : (numstatOut.stderr || numstatOut.stdout || 'git diff failed'),
        ).trim().slice(0, 1000),
      },
    };
  }

  const allFiles = parseNumstatZ(numstatOut.stdout);
  const includedEntries = [];
  const omittedNoiseEntries = [];

  for (const entry of allFiles) {
    const noiseReason = parsed.includeLockfiles || explicitlyTargetsPath(parsed.pathspecs, entry.path)
      ? null
      : classifyNoisePath(entry.path);
    if (noiseReason) {
      omittedNoiseEntries.push({ ...entry, reason: noiseReason });
    } else {
      includedEntries.push(entry);
    }
  }

  // Step 2: run the actual diff only for included files. Use exact literal exclusions up to
  // MAX_EXCLUDED_PATHSPECS, falling back to constant glob exclusions when a monorepo has >64
  // noise files so argv stays bounded without leaking excluded files into the spill.
  let patchText = '';
  let patchTruncated = false;
  if (includedEntries.length > 0) {
    const safeLiteralExcludes = omittedNoiseEntries
      .map((entry) => entry.path)
      .filter((p) => p && p.length <= MAX_ARG_CHARS && !hasControlChars(p));
    const useNoiseGlobs = omittedNoiseEntries.length > MAX_EXCLUDED_PATHSPECS
      || safeLiteralExcludes.length !== omittedNoiseEntries.length;
    const patchArgs = buildGitPatchArgs(parsed, useNoiseGlobs ? [] : safeLiteralExcludes, useNoiseGlobs);
    const patchOut = await execGitFn(patchArgs, { cwd, signal });
    if (patchOut.exitCode !== 0 && !patchOut.truncated) {
      return {
        exitCode: patchOut.exitCode || 1,
        payload: {
          ok: false,
          recipe: 'git-diff',
          exitCode: patchOut.exitCode || 1,
          error: scrubFn(patchOut.stderr || 'git diff failed').trim().slice(0, 1000),
        },
      };
    }
    patchText = patchOut.stdout ?? '';
    patchTruncated = Boolean(patchOut.truncated || patchOut.outputTruncated);
  }

  const hunksByFile = extractHunksByFile(patchText);
  const safeMax = Number.isInteger(maxItems) && maxItems > 0 ? maxItems : 25;

  const filesSummary = includedEntries.slice(0, safeMax).map((entry) => {
    const rawHunks = hunksByFile.get(entry.path) ?? [];
    return {
      path: scrubFn(entry.path),
      added: entry.added,
      removed: entry.removed,
      ...(entry.binary ? { binary: true } : {}),
      ...(rawHunks.length > 0 ? { hunks: rawHunks.map((h) => scrubFn(h)) } : {}),
    };
  });

  const omittedNoiseSummary = omittedNoiseEntries.slice(0, safeMax).map((entry) => ({
    path: scrubFn(entry.path),
    reason: entry.reason,
    added: entry.added,
    removed: entry.removed,
    ...(entry.binary ? { binary: true } : {}),
  }));

  const sumBy = (list, key) => list.reduce((acc, item) => acc + item[key], 0);
  const includedAdded = sumBy(includedEntries, 'added');
  const includedRemoved = sumBy(includedEntries, 'removed');
  const omittedNoiseAdded = sumBy(omittedNoiseEntries, 'added');
  const omittedNoiseRemoved = sumBy(omittedNoiseEntries, 'removed');

  let spill = null;
  if (spillFullOutput && patchText.length > 0) {
    try {
      const written = await spillFullOutput({
        text: patchText,
        label: 'git-diff',
        spillDir,
        redact,
        patterns,
        noSpill,
      });
      spill = patchTruncated && written && typeof written === 'object'
        ? { ...written, truncated: true }
        : written;
    } catch (e) {
      spill = { path: null, error: e instanceof Error ? e.message : String(e) };
    }
  }

  const payload = {
    ok: !patchTruncated,
    recipe: 'git-diff',
    empty: allFiles.length === 0,
    includeLockfiles: parsed.includeLockfiles,
    totals: {
      files: allFiles.length,
      includedFiles: includedEntries.length,
      omittedNoiseFiles: omittedNoiseEntries.length,
      added: includedAdded + omittedNoiseAdded,
      removed: includedRemoved + omittedNoiseRemoved,
      includedAdded,
      includedRemoved,
      omittedNoiseAdded,
      omittedNoiseRemoved,
    },
    files: filesSummary,
    ...(includedEntries.length > safeMax ? { omittedFiles: includedEntries.length - safeMax } : {}),
    ...(omittedNoiseSummary.length > 0 ? { omittedNoise: omittedNoiseSummary } : {}),
    ...(omittedNoiseEntries.length > safeMax ? { omittedNoiseOverflow: omittedNoiseEntries.length - safeMax } : {}),
    ...(patchTruncated ? { truncated: true } : {}),
    ...(spill ? { spill } : {}),
  };

  return { exitCode: patchTruncated ? 1 : 0, payload };
}

function tokenizeSimple(command) {
  const tokens = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        const next = command[i + 1];
        if (next === '"' || next === '\\') {
          current += next;
          i += 1;
          continue;
        }
      }
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

/**
 * Shared conservative matcher for `rules` (PreToolUse hook / classifyNoisyCommand).
 * Only matches `git diff` commands that:
 *   1. Have no compact/summary flag (--stat, --name-only, --numstat, --check, -q, etc.)
 *   2. Pass the exact same strict `parseGitDiffArgs` allowlist used by the recipe.
 */
export function matchNoisyGitDiff(firstSegment, ctx = {}) {
  const tokens = tokenizeSimple(String(firstSegment ?? '').trim());
  if (tokens[0] !== 'git' || tokens[1] !== 'diff') return null;

  for (let i = 2; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === '--') break;
    if (COMPACT_DIFF_FLAGS.has(tok) || tok.startsWith('--stat=') || tok.startsWith('--dirstat=')) {
      return null;
    }
  }

  try {
    parseGitDiffArgs(tokens);
  } catch {
    return null;
  }

  const rawCommand = typeof ctx.rawCommand === 'string' ? ctx.rawCommand.trim() : String(firstSegment ?? '').trim();
  return {
    recipe: 'git-diff',
    suggestedCommand: `mcp-code-mode git-diff -- ${rawCommand}`,
    canRewrite: Boolean(ctx.canRewrite),
  };
}

export const tools = {
  diffSummary: {
    description: 'Summarize `git diff` safely: strict flag allowlist, transparent lockfile/generated exclusion, hunk headers, and bounded totals.',
    params: {
      args: 'Optional string[] of safe git diff args (e.g. ["--staged"], ["main..HEAD", "--", "src/"])',
      includeLockfiles: 'Optional boolean to include lockfiles and generated files (default false)',
      maxItems: 'Optional positive integer max files returned (default 25)',
      cwd: 'Optional working directory path',
    },
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async (input = {}, opts = {}) => {
      if (input !== null && input !== undefined && (typeof input !== 'object' || Array.isArray(input))) {
        throw new Error('git.diffSummary: input must be an object');
      }
      const rawArgs = Array.isArray(input?.args) ? [...input.args] : [];
      if (input?.includeLockfiles === true) {
        rawArgs.unshift('--include-lockfiles');
      }
      const maxItems = Number.isInteger(input?.maxItems) && input.maxItems > 0 ? input.maxItems : 25;
      let cwd = process.cwd();
      if (input?.cwd !== undefined && input?.cwd !== null) {
        if (typeof input.cwd !== 'string' || !input.cwd.trim() || hasControlChars(input.cwd)) {
          throw new Error('git.diffSummary: cwd must be a valid non-empty path string');
        }
        cwd = input.cwd;
      }
      const { payload, exitCode } = await runGitDiffCore({
        rawArgs,
        cwd,
        maxItems,
        signal: opts?.signal ?? null,
        execGitFn: defaultExecGit,
      });
      if (exitCode !== 0 && !payload.truncated) {
        throw new Error(payload.error || 'git diff failed');
      }
      return payload;
    },
  },
};

export const recipes = {
  'git-diff': {
    help: [
      'usage: mcp-code-mode --plugin-dir examples/plugins/git git-diff [refs...] [-- [git-diff-flags...] [-- pathspecs...]]',
      '',
      'Runs `git diff` with a strict read-only flag allowlist, excludes lockfiles and minified/map',
      'files by default while reporting their exact +/- counts, returns bounded per-file hunk headers,',
      'and spills the full redacted patch to disk for `read_spill` / `spill.grep()`.',
      '',
      'Allowed flags (after `--`): --staged, --cached, -b, -w, --ignore-space-change,',
      '--ignore-all-space, --ignore-blank-lines, -U<0..20>, --unified=<0..20>, -M, --find-renames,',
      '--no-renames, --histogram, --patience, --minimal, --include-lockfiles.',
    ].join('\n'),
    run: async (ctx) => {
      const operands = Array.isArray(ctx.operands) ? ctx.operands : [];
      const command = Array.isArray(ctx.command) ? ctx.command : [];
      const treatCommandAsPathspecs = operands.length > 0
        && command.length > 0
        && !command.includes('--')
        && !(command[0] === 'git' && command[1] === 'diff')
        && !String(command[0]).startsWith('-');
      const combinedArgs = treatCommandAsPathspecs
        ? [...operands, '--', ...command]
        : [...operands, ...command];
      return ctx.runAudited(
        'recipe:git-diff',
        { args: combinedArgs, maxItems: ctx.maxItems },
        async () => {
          const execGitFn = async (gitArgs, { cwd, signal }) => ctx.spawnFn('git', gitArgs, { cwd, signal });
          return runGitDiffCore({
            rawArgs: combinedArgs,
            cwd: ctx.cwd,
            maxItems: ctx.maxItems,
            signal: ctx.signal,
            execGitFn,
            scrubFn: ctx.scrubFn,
            spillFullOutput: ctx.spillFullOutput,
            spillDir: ctx.spillDir,
            noSpill: ctx.noSpill,
            redact: ctx.redact,
            patterns: ctx.patterns,
          });
        },
        (outcome) => (outcome.exitCode === 0 ? null : outcome.exitCode),
      );
    },
  },
};

export const rules = [
  {
    recipe: 'git-diff',
    match: matchNoisyGitDiff,
  },
];

// Conservative static regex for optional local Pi guard JSON rules (no nested quantifiers,
// leaves --stat / --name-only / --numstat / --no-index / --output untouched).
export const piRules = [
  {
    recipe: 'git-diff',
    pattern: '^git\\s+diff(?:\\s+(?:--staged|--cached|-w|-b))?(?:\\s*$|\\s+(?!-))',
    suggestedCommand: 'mcp-code-mode git-diff -- <git diff command>',
  },
];

export default { apiVersion, capabilities, name, tools, recipes, rules, piRules };
