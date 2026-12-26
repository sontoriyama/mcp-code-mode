import { spawn } from 'node:child_process';
import { closeSync, lstatSync, openSync, readSync } from 'node:fs';
import { resolve } from 'node:path';
import { redactText } from './redact.mjs';
import { safeJsonStringify } from './serializer.mjs';
import { writeSpillArtifact } from './spill.mjs';

export const RECIPE_NAMES = Object.freeze(['test', 'build', 'gh-prs', 'gh-ci', 'mcp-batch']);
export const RECIPE_DEFAULT_MAX_ITEMS = 12;
// Bounds so a verbose command cannot exhaust the host heap or the spill budget.
export const RECIPE_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
export const RECIPE_MAX_BATCH_LINES = 500;
export const RECIPE_MAX_BATCH_BYTES = 2 * 1024 * 1024; // 2 MiB of JSONL per batch
export const RECIPE_MAX_RESULT_CHARS = 64 * 1024; // per tool response kept in the spill
export const RECIPE_MAX_SPILL_CHARS = 4 * 1024 * 1024; // whole mcp-batch spill text

export function isRecipeName(value) {
  return typeof value === 'string' && RECIPE_NAMES.includes(value);
}

const HELP = Object.freeze({
  test: [
    'usage: mcp-code-mode test [options] -- <command> [args...]',
    '',
    'Runs a test command and prints only failures, counts, and the spill path.',
    'The exit code of the command is preserved (0 pass, non-zero fail).',
    '',
    'example:',
    '  mcp-code-mode test -- npm test',
    '  mcp-code-mode test --max-items 5 -- go test ./...',
  ].join('\n'),
  build: [
    'usage: mcp-code-mode build [options] -- <command> [args...]',
    '',
    'Runs a build command and prints only error and warning lines, plus the spill path.',
    'The exit code of the command is preserved.',
    '',
    'example:',
    '  mcp-code-mode build -- npm run build',
  ].join('\n'),
  'gh-prs': [
    'usage: mcp-code-mode gh-prs [owner/repo] [--max-items <n>] [--limit <n>]',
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
    'of ok/error results plus the spill path holding every response.',
    '',
    'example:',
    '  mcp-code-mode mcp-batch engram search queries.jsonl --mcp-config .mcp.json',
  ].join('\n'),
});

export function recipeHelpText(name) {
  return HELP[name] ?? `unknown recipe: ${name}`;
}

export function recipeUsageLines() {
  return [
    '  mcp-code-mode test|build|gh-prs|gh-ci|mcp-batch      One-line recipes (run one for its own --help)',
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
let signalHandler = null;
function bridgeHostSignals() {
  if (signalHandler) return;
  signalHandler = (sig) => {
    for (const child of activeChildren) {
      try { child.kill(sig); } catch { /* already gone */ }
    }
  };
  process.on('SIGINT', signalHandler);
  process.on('SIGTERM', signalHandler);
}
function releaseHostSignals() {
  if (!signalHandler || activeChildren.size > 0) return;
  process.removeListener('SIGINT', signalHandler);
  process.removeListener('SIGTERM', signalHandler);
  signalHandler = null;
}

export function spawnRecipeCommand(command, args, { cwd = process.cwd(), maxOutputBytes = RECIPE_MAX_OUTPUT_BYTES } = {}) {
  bridgeHostSignals();
  const collect = (stream) => {
    let text = '';
    let bytes = 0;
    let over = false;
    stream?.on('data', (chunk) => {
      if (over) return;
      bytes += chunk.length;
      if (bytes > maxOutputBytes) {
        over = true;
        text += `\n[codemode] output truncated at ${maxOutputBytes} bytes\n`;
        stream.destroy();
        return;
      }
      text += chunk;
    });
    return { text: () => text, over: () => over };
  };
  const candidates = process.platform === 'win32' && !/\.(exe|cmd|bat)$/i.test(command)
    ? [command, `${command}.cmd`]
    : [command];
  const attempt = (index) => new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(candidates[index], args, { cwd, shell: false, windowsHide: true });
    } catch (e) {
      if (index + 1 < candidates.length) return resolvePromise(attempt(index + 1));
      return resolvePromise({ exitCode: 127, signal: null, stdout: '', stderr: e instanceof Error ? e.message : String(e) });
    }
    const out = collect(child.stdout);
    const err = collect(child.stderr);
    activeChildren.add(child);
    child.on('exit', () => { activeChildren.delete(child); releaseHostSignals(); });
    child.on('error', (failure) => {
      activeChildren.delete(child);
      releaseHostSignals();
      if (failure && failure.code === 'ENOENT' && index + 1 < candidates.length) return resolvePromise(attempt(index + 1));
      resolvePromise({ exitCode: 127, signal: null, stdout: out.text(), stderr: `${err.text()}${failure instanceof Error ? failure.message : String(failure)}` });
    });
    // A signal termination reports code === null: never turn it into a silent "pass".
    child.on('close', (code, signal) => resolvePromise({
      exitCode: typeof code === 'number' ? code : 1,
      signal: signal ?? null,
      stdout: out.text(),
      stderr: err.text(),
      truncated: out.over() || err.over(),
    }));
  });
  return attempt(0);
}

const TEST_FAILURE_RE = /^(not ok\b|--- FAIL:|FAILED\b|FAIL\b|✗|✕|×)/;
const BUILD_ISSUE_RE = /\b(error|errors|warning|warnings)\b/i;
// Lines that explicitly report an absence of problems are noise, not findings.
const BUILD_NOISE_RE = /\b(?:0|no|zero|without)\s+(?:errors?|warnings?)\b|\b(?:error|warning)-free\b/i;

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
  const issues = lines.filter((line) => BUILD_ISSUE_RE.test(line) && !BUILD_NOISE_RE.test(line));
  const errors = issues.filter((line) => /\berrors?\b/i.test(line)).length;
  const warnings = issues.filter((line) => /\bwarnings?\b/i.test(line) && !/\berrors?\b/i.test(line)).length;
  return {
    counts: { lines: lines.length, issues: issues.length, errors, warnings },
    issues,
  };
}

const normRepo = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

export function summarizeGhPrs(prs, { maxItems = RECIPE_DEFAULT_MAX_ITEMS } = {}) {
  const open = Array.isArray(prs) ? prs : [];
  const rows = open.slice(0, maxItems).map((pr) => {
    const checks = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : [];
    const failed = checks.filter((c) => String(c.conclusion ?? c.state ?? '').match(/FAILURE|ERROR|TIMED_OUT/i)).length;
    const pending = checks.filter((c) => ['PENDING', 'QUEUED', 'IN_PROGRESS'].includes(String(c.status ?? c.state ?? '').toUpperCase())).length;
    return {
      number: pr.number,
      title: String(pr.title ?? '').slice(0, 72),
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

export function summarizeGhCi(runs, { maxItems = RECIPE_DEFAULT_MAX_ITEMS } = {}) {
  const list = Array.isArray(runs) ? runs : [];
  const rows = list.slice(0, maxItems).map((run) => ({
    workflow: String(run.name ?? run.workflowName ?? 'workflow'),
    status: String(run.status ?? ''),
    conclusion: run.conclusion ?? null,
    branch: run.headBranch ?? null,
    failedJobs: Array.isArray(run.failedJobs) ? run.failedJobs.slice(0, 10) : [],
  }));
  return { total: list.length, showing: rows.length, rows };
}

function spillFullOutput({ text, label, spillDir, redact, patterns }) {
  const safeText = scrub(text, redact, patterns);
  try {
    const written = writeSpillArtifact(spillDir ?? undefined, { label, text: safeText });
    return { path: written.path, bytes: written.bytes };
  } catch (e) {
    return { path: null, error: e instanceof Error ? e.message : String(e) };
  }
}

function bounded(list, maxItems) {
  return {
    items: list.slice(0, maxItems),
    omitted: Math.max(0, list.length - maxItems),
  };
}

/**
 * Runs one recipe and returns the compact payload plus the process exit code.
 * Every recipe redacts its output and writes the full text to the spill dir,
 * so a caller can inspect everything with spill.read()/spill.grep().
 */
export async function executeRecipe({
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
} = {}) {
  if (!isRecipeName(name)) throw new Error(`unknown recipe: ${name}`);
  if (name === 'test' || name === 'build') {
    if (command.length === 0) throw new Error(`${name} requires a command after "--"`);
    const label = command.join(' ').slice(0, 120);
    const invoke = () => spawnFn(command[0], command.slice(1), { cwd });
    const outcome = audit ? await audit(name, { command }, invoke) : await invoke();
    const summary = name === 'test'
      ? summarizeTestOutput(outcome.stdout, outcome.stderr)
      : summarizeBuildOutput(outcome.stdout, outcome.stderr);
    const raw = `${normalizeText(outcome.stdout)}${outcome.stderr ? `\n${normalizeText(outcome.stderr)}` : ''}`;
    const spill = spillFullOutput({ text: raw, label: name, spillDir, redact, patterns });
    const spillDegraded = spill.path === null;
    const boundedList = bounded(summary[name === 'test' ? 'failures' : 'issues'].map((l) => scrub(l, redact, patterns)), maxItems);
    const payload = {
      ok: outcome.exitCode === 0,
      recipe: name,
      command: scrub(label, redact, patterns),
      exitCode: outcome.exitCode,
      ...(outcome.signal ? { signal: outcome.signal } : {}),
      ...(outcome.truncated ? { outputTruncated: true } : {}),
      counts: summary.counts,
      [name === 'test' ? 'failures' : 'issues']: boundedList.items,
      omitted: boundedList.omitted,
      spill,
      ...(spillDegraded ? { spillDegraded: true } : {}),
    };
    return { payload, exitCode: outcome.exitCode };
  }
  if (name === 'gh-prs' || name === 'gh-ci') {
    const repo = normRepo(operands[0]);
    const label = name === 'gh-prs' ? 'gh pr list' : 'gh run list';
    const args = name === 'gh-prs'
      ? ['pr', 'list', ...(repo ? ['--repo', repo] : []), '--limit', '60', '--json', 'number,title,reviewDecision,statusCheckRollup,updatedAt']
      : ['run', 'list', ...(repo ? ['--repo', repo] : []), '--limit', '20', '--json', 'databaseId,name,status,conclusion,headBranch,updatedAt'];
    const invoke = () => spawnFn('gh', args, { cwd });
    const outcome = audit ? await audit(label, { repo, args }, invoke) : await invoke();
    if (outcome.exitCode !== 0) {
      const message = scrub(outcome.stderr, redact, patterns).trim() || 'gh failed';
      const raw = `${normalizeText(outcome.stdout)}\n${normalizeText(outcome.stderr)}`;
      const spill = spillFullOutput({ text: raw, label: name, spillDir, redact, patterns });
      return {
        payload: { ok: false, recipe: name, repo, exitCode: outcome.exitCode, error: message, spill, ...(spill.path === null ? { spillDegraded: true } : {}) },
        exitCode: outcome.exitCode,
      };
    }
    let parsed;
    try {
      parsed = JSON.parse(outcome.stdout);
    } catch (e) {
      return { payload: { ok: false, recipe: name, repo, error: 'gh returned invalid JSON' }, exitCode: 1 };
    }
    if (!Array.isArray(parsed)) {
      return {
        payload: { ok: false, recipe: name, repo, error: 'gh returned an unexpected payload (expected a list)' },
        exitCode: 1,
      };
    }
    if (name === 'gh-ci') {
      const failingRuns = parsed.slice(0, maxItems).filter((run) => run.conclusion === 'failure' && run.databaseId);
      // Bounded fan-out: failed-job lookups run a few at a time, never serially.
      const lookups = [];
      for (let i = 0; i < failingRuns.length; i += 4) {
        const chunk = failingRuns.slice(i, i + 4);
        const settled = await Promise.allSettled(chunk.map((run) => spawnFn(
          'gh',
          ['run', 'view', String(run.databaseId), ...(repo ? ['--repo', repo] : []), '--json', 'jobs'],
          { cwd },
        )));
        settled.forEach((entry, k) => lookups.push({ run: chunk[k], entry }));
      }
      for (const { run, entry } of lookups) {
        if (entry.status !== 'fulfilled' || entry.value.exitCode !== 0) continue;
        try {
          const jobs = JSON.parse(entry.value.stdout).jobs ?? [];
          run.failedJobs = jobs.filter((job) => job.conclusion === 'failure').map((job) => job.name);
        } catch { /* leave failedJobs empty */ }
      }
    }
    const summary = name === 'gh-prs'
      ? summarizeGhPrs(parsed, { maxItems })
      : summarizeGhCi(parsed, { maxItems });
    if (redact) {
      for (const row of summary.rows) {
        if (typeof row.title === 'string') row.title = scrub(row.title, redact, patterns);
      }
    }
    const spill = spillFullOutput({ text: normalizeText(outcome.stdout), label: name, spillDir, redact, patterns });
    return { payload: { ok: true, recipe: name, repo, ...summary, spill, ...(spill.path === null ? { spillDegraded: true } : {}) }, exitCode: 0 };
  }
  if (name === 'mcp-batch') {
    const [server, tool, argsFile] = operands;
    if (!server || !tool || !argsFile) throw new Error('mcp-batch requires <server> <tool> <args.jsonl>');
    const filePath = resolve(argsFile);
    // lstat refuses symlinks outright; a bounded read never materializes more than the limit.
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error('mcp-batch args must be a regular file (symlinks, FIFOs and devices are refused)');
    }
    const fd = openSync(filePath, 'r');
    let rawText = '';
    try {
      const buffer = Buffer.alloc(RECIPE_MAX_BATCH_BYTES + 1);
      let total = 0;
      let read = 0;
      while (total < buffer.length && (read = readSync(fd, buffer, total, buffer.length - total, null)) > 0) total += read;
      if (total > RECIPE_MAX_BATCH_BYTES) {
        throw new Error(`mcp-batch args file is over the ${RECIPE_MAX_BATCH_BYTES}-byte limit`);
      }
      rawText = buffer.subarray(0, total).toString('utf8');
    } finally {
      closeSync(fd);
    }
    // Keep the original line numbers: blank lines are skipped but not renumbered.
    const numbered = normalizeText(rawText).split('\n').map((text, index) => ({ line: index + 1, text: text.trim() })).filter((entry) => entry.text !== '');
    const lines = numbered;
    const lineNumbers = lines.map((entry) => entry.line);
    if (lines.length > RECIPE_MAX_BATCH_LINES) {
      throw new Error(`mcp-batch accepts at most ${RECIPE_MAX_BATCH_LINES} JSON lines (got ${lines.length})`);
    }
    const qName = `mcp.${server}.${tool}`;
    const call = async (input) => (runtime?.registry
      ? runtime.registry.call(qName, input, {})
      : Promise.reject(new Error('mcp-batch requires a configured runtime')));
    const concurrency = 4;
    const runBatch = async () => {
      const collected = [];
      for (let i = 0; i < lines.length; i += concurrency) {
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
        settled.forEach((entry) => collected.push(entry));
      }
      return collected;
    };
    // The batch is audited as one receipt, like any other recipe tool call.
    const results = audit
      ? await audit('mcp-batch', { tool: qName, calls: lines.length }, runBatch)
      : await runBatch();
    const okCount = results.filter((r) => r.status === 'fulfilled').length;
    const errors = results
      .map((r, i) => (r.status === 'rejected' ? { line: lineNumbers[i] ?? i + 1, error: r.reason instanceof Error ? r.reason.message : String(r.reason) } : null))
      .filter(Boolean);
    const preview = results
      .map((r, i) => (r.status === 'fulfilled' ? { line: lineNumbers[i] ?? i + 1, result: r.value } : null))
      .filter(Boolean)
      .slice(0, maxItems);
    // safeJsonStringify keeps Map/Set/Error/circular/BigInt results serializable; each response is
    // capped so a verbose tool cannot build an unbounded string in the heap.
    const stringify = (value) => {
      let text;
      try { text = safeJsonStringify(value); } catch { text = JSON.stringify(String(value)); }
      // Scrub before capping so a secret is never cut in half and left unredacted.
      const safe = scrub(text, redact, patterns);
      return safe.length > RECIPE_MAX_RESULT_CHARS
        ? `${safe.slice(0, RECIPE_MAX_RESULT_CHARS)}...[codemode] result truncated at ${RECIPE_MAX_RESULT_CHARS} chars`
        : safe;
    };
    const fullParts = results.map((r, i) => stringify(r.status === 'fulfilled'
      ? { line: lineNumbers[i] ?? i + 1, ok: true, result: r.value }
      : { line: lineNumbers[i] ?? i + 1, ok: false, error: r.reason instanceof Error ? r.reason.message : String(r.reason) }));
    // Keep the spill a valid JSON document: drop trailing entries past the budget and mark it.
    const kept = [];
    let used = 0;
    for (const part of fullParts) {
      if (used + part.length > RECIPE_MAX_SPILL_CHARS) break;
      kept.push(part);
      used += part.length + 1;
    }
    const omittedEntries = fullParts.length - kept.length;
    const full = omittedEntries > 0
      ? `[${kept.join(',')}${kept.length ? ',' : ''}{"truncated":true,"omittedEntries":${omittedEntries}}]`
      : `[${kept.join(',')}]`;
    // `full` is already scrubbed field by field above: no second pass over the JSON text.
    const spill = spillFullOutput({ text: full, label: 'mcp-batch', spillDir, redact: false, patterns });
    return {
      payload: {
        ok: okCount === lines.length,
        recipe: 'mcp-batch',
        tool: qName,
        counts: { calls: lines.length, ok: okCount, errors: results.length - okCount },
        results: preview.map((p) => ({ line: p.line, result: scrub(stringify(p.result), redact, patterns) })),
        omitted: Math.max(0, okCount - preview.length),
        errors: errors.map((e) => ({ line: e.line, error: scrub(e.error, redact, patterns) })),
        spill,
        ...(spill.path === null ? { spillDegraded: true } : {}),
      },
      exitCode: okCount === lines.length ? 0 : 1,
    };
  }
  throw new Error(`unknown recipe: ${name}`);
}
