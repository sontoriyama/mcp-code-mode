#!/usr/bin/env node
// Deterministic offline task-success evaluation (I1, Escalón 2 Bloque 4).
// Measures `pass@1` and median turns across 6 representative end-to-end tasks
// exercising the repository's real modules — zero network, zero API keys.
//
// Usage:
//   node bench/task-eval.mjs [--json | --markdown] [--out <file>]
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProgram } from '../src/lib.mjs';
import { projectEnvelopeResult } from '../src/project.mjs';
import { searchSpillText } from '../src/spill-search.mjs';
import { E2E_SECRET } from './fixtures/e2e-fixture-data.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = resolve(HERE, 'fixtures/e2e-mock-mcp-server.mjs');

function parseArgs(argv) {
  const opts = { json: false, markdown: false, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--markdown') opts.markdown = true;
    else if (a === '--out') {
      const v = argv[i + 1];
      if (!v || v.startsWith('--')) throw new Error('--out requires a file path');
      opts.out = v;
      i += 1;
    } else if (a.startsWith('--out=')) {
      const v = a.slice('--out='.length);
      if (!v) throw new Error('--out requires a file path');
      opts.out = v;
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    } else {
      throw new Error(`unknown option: ${a}`);
    }
  }
  return opts;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function buildSqlRows(count = 50, cols = 15) {
  return Array.from({ length: count }, (_, i) => {
    const row = { id: i + 1, name: `record-${i + 1}` };
    for (let c = 3; c <= cols; c += 1) {
      row[`col_${c}`] = `value-${i + 1}-${c}`;
    }
    return row;
  });
}

function buildLongDoc() {
  const nav = Array.from({ length: 14 }, (_, i) => `<a href="https://example.com/nav/${i}">Nav ${i}</a>`).join(' | ');
  const body = Array.from(
    { length: 40 },
    (_, i) => `<p>Paragraph ${i + 1}: Deterministic trimming keeps headings, metadata, and key references while preserving full raw output in spill storage for later inspection.</p>`,
  ).join('\n');
  return [
    '<!doctype html><html><head>',
    '<title>Eval Reference Doc</title>',
    '<link rel="canonical" href="https://example.com/eval-doc" />',
    '<script>window.noise = "' + 'n'.repeat(600) + '";</script>',
    `</head><body><nav>${nav}</nav><main>`,
    '<h1>Eval Reference Doc</h1>',
    '<p>Read <a href="https://example.com/guide">Guide</a> for details.</p>',
    body,
    '</main><footer>Copyright 2026 Example Corp.</footer></body></html>',
  ].join('\n');
}

async function runTask(id, name, fn) {
  const started = Date.now();
  try {
    const res = await fn();
    return {
      id,
      name,
      passed: Boolean(res.passed),
      turns: res.turns ?? 1,
      durationMs: Date.now() - started,
      detail: res.detail ?? '',
    };
  } catch (err) {
    return {
      id,
      name,
      passed: false,
      turns: 1,
      durationMs: Date.now() - started,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function runTaskEval() {
  const root = mkdtempSync(join(tmpdir(), 'cm-task-eval-'));
  const spillDir = join(root, 'spills');
  try {
    const tasks = [];

    // 1. 1-turn MCP batch + filter.
    tasks.push(await runTask('t1-mcp-batch-filter', '1-turn MCP mapBounded batch and filter', async () => {
      const outcome = await runProgram({
        code: `const items = await mapBounded(['repo-config', 'snapshot', 'issues-a', 'issues-b'], 4, (kind, _i, signal) => {
            if (kind === 'repo-config') return tools.mcp.e2e.get_repo_config({}, { signal });
            if (kind === 'snapshot') return tools.mcp.e2e.browser_snapshot({}, { signal });
            return tools.mcp.e2e.github_search_issues({ query: kind }, { signal });
          });
          return { count: items.length };`,
        config: {
          mcpServers: { e2e: { command: process.execPath, args: [MOCK_SERVER] } },
          outDir: spillDir,
          maxChars: 32000,
        },
      });
      const passed = outcome.envelope.ok === true && outcome.envelope.result?.count === 4;
      return { passed, turns: 1, detail: `count=${outcome.envelope.result?.count}` };
    }));

    // 2. Reversible ARIA projection.
    tasks.push(await runTask('t2-aria-projection-reversible', 'Reversible ARIA projection with raw spill', async () => {
      const snapshot = [
        '- main:',
        '  - generic:',
        '    - paragraph: static wrapper',
        '    - paragraph: static copy',
        '  - button "Continue" [ref=e1]',
      ].join('\n');
      const outcome = await runProgram({
        code: 'return { snapshot: args.snapshot };',
        args: { snapshot },
        config: { outDir: spillDir, project: true, redact: true, maxChars: 32000 },
      });
      const spillPath = outcome.envelope.spill?.path;
      const spillRaw = spillPath ? JSON.parse(readFileSync(spillPath, 'utf8')) : null;
      const passed = outcome.envelope.ok === true
        && outcome.envelope.projection?.kind === 'aria'
        && outcome.envelope.result.snapshot.includes('static nodes folded')
        && spillRaw?.result?.snapshot === snapshot;
      return { passed, turns: 1, detail: `foldedNodes=${outcome.envelope.projection?.foldedNodes ?? 0}` };
    }));

    // 3. Tabular / SQL projection.
    tasks.push(await runTask('t3-tabular-sql-projection', '50x15 SQL rows projected with full spill', async () => {
      const rows = buildSqlRows(50, 15);
      const outcome = await runProgram({
        code: 'return { rows: args.rows };',
        args: { rows },
        config: { outDir: spillDir, project: true, redact: true, maxChars: 32000 },
      });
      const projected = outcome.envelope.result?.rows;
      const spillPath = outcome.envelope.spill?.path;
      const spillRaw = spillPath ? JSON.parse(readFileSync(spillPath, 'utf8')) : null;
      const passed = outcome.envelope.ok === true
        && projected?._projected === 'tabular'
        && projected.rowCount === 50
        && projected.shownRows === 10
        && projected.columns.length === 12
        && projected.omittedColumns === 3
        && Array.isArray(spillRaw?.result?.rows)
        && spillRaw.result.rows.length === 50;
      return { passed, turns: 1, detail: `shown=${projected?.shownRows}/${projected?.rowCount}` };
    }));

    // 4. Fetch / Firecrawl document trimmer.
    tasks.push(await runTask('t4-fetch-doc-trimmer', 'Long HTML doc trimmed while keeping title/url/links', async () => {
      const doc = buildLongDoc();
      const projected = projectEnvelopeResult({ ok: true, result: { doc } });
      const text = projected.envelope.result.doc;
      const passed = projected.changed === true
        && projected.projection?.kind === 'document'
        && text.includes('Title: Eval Reference Doc')
        && text.includes('URL: https://example.com/eval-doc')
        && text.includes('https://example.com/guide')
        && !text.includes('window.noise')
        && text.includes('full document in spill');
      return { passed, turns: 1, detail: `${projected.projection?.beforeChars}->${projected.projection?.afterChars} chars` };
    }));

    // 5. BM25 needle recovery from spill.
    tasks.push(await runTask('t5-spill-bm25-needle', 'BM25 ranks planted needle in top 3', async () => {
      const lines = Array.from({ length: 120 }, (_, i) => `info line ${i}: routine heartbeat completed`);
      lines.splice(73, 0, 'error: billing handshake retry timeout after upstream reset');
      const res = searchSpillText(lines.join('\n'), 'handshake retry timeout', { limit: 3 });
      const passed = res.matches.some((m) => m.text.includes('billing handshake retry timeout'));
      return { passed, turns: 1, detail: `topScore=${res.matches[0]?.score ?? 0}` };
    }));

    // 6. Security guardrails: redaction + destructiveHint block.
    tasks.push(await runTask('t6-security-guardrails', 'Redaction before spill and destructiveHint block', async () => {
      const outcome = await runProgram({
        code: `let blockedCode = null;
          try {
            await tools.mcp.e2e.delete_issue({ id: 1 });
          } catch (err) {
            blockedCode = err?.code ?? (String(err?.message ?? '').includes('DESTRUCTIVE_TOOL_BLOCKED') ? 'DESTRUCTIVE_TOOL_BLOCKED' : null);
          }
          return { secret: args.secret, blockedCode };`,
        args: { secret: E2E_SECRET },
        config: {
          mcpServers: { e2e: { command: process.execPath, args: [MOCK_SERVER] } },
          outDir: spillDir,
          alwaysSpill: true,
          redact: true,
          maxChars: 32000,
        },
      });
      const spillPath = outcome.envelope.spill?.path;
      const spillText = spillPath ? readFileSync(spillPath, 'utf8') : '';
      const passed = outcome.envelope.ok === true
        && outcome.envelope.result?.blockedCode === 'DESTRUCTIVE_TOOL_BLOCKED'
        && !spillText.includes(E2E_SECRET)
        && spillText.includes('[redacted]');
      return { passed, turns: 1, detail: `blocked=${outcome.envelope.result?.blockedCode}` };
    }));

    const passedCount = tasks.filter((t) => t.passed).length;
    const total = tasks.length;
    const totalDurationMs = tasks.reduce((acc, t) => acc + t.durationMs, 0);
    return {
      ok: passedCount === total,
      offline_deterministic: true,
      passAt1: total > 0 ? Math.round((passedCount / total) * 1000) / 1000 : 0,
      passed: passedCount,
      total,
      medianTurns: median(tasks.map((t) => t.turns)),
      totalDurationMs,
      tasks,
    };
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function formatTaskEvalMarkdown(report) {
  const lines = [
    `## Deterministic Task Eval (\`offline_deterministic: ${report.offline_deterministic}\`)`,
    '',
    `- **pass@1:** ${(report.passAt1 * 100).toFixed(1)}% (${report.passed}/${report.total})`,
    `- **Median turns:** ${report.medianTurns}`,
    `- **Total duration:** ${report.totalDurationMs} ms`,
    '',
    '| Task | Result | Turns | Duration | Detail |',
    '| :--- | :---: | :---: | :---: | :--- |',
  ];
  for (const t of report.tasks) {
    lines.push(`| \`${t.id}\` | ${t.passed ? 'PASS' : 'FAIL'} | ${t.turns} | ${t.durationMs} ms | ${t.detail} |`);
  }
  return lines.join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('usage: node bench/task-eval.mjs [--json | --markdown] [--out <file>]');
    return 0;
  }
  const report = await runTaskEval();
  const output = opts.markdown
    ? formatTaskEvalMarkdown(report)
    : JSON.stringify(report, null, 2);
  if (opts.out) {
    writeFileSync(resolve(opts.out), `${output}\n`, 'utf8');
  }
  console.log(output);
  return report.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => { process.exitCode = code; },
    (err) => {
      console.error(`[task-eval] ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    },
  );
}
