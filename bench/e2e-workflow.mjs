#!/usr/bin/env node
// Reproducible one-command E2E workflow benchmark (Escalón 0 / S3, v2.34.0).
//
// Simulates ONE realistic multi-tool agent workflow end-to-end and compares direct
// MCP tool-by-tool calls against a single mcp-code-mode run_code turn. Zero network
// (except the opt-in --provider count_tokens call), zero external dependencies.
//
// Honesty (I5): every token figure has a `method` next to it. Without --provider,
// nothing is reported as measured — chars/4 estimates are labelled `est. (chars/4)`
// and the `measured` object explicitly reports `measured: false`.
//
// Steps exercised with the repo's real modules:
//   - mock Playwright ARIA snapshot + GitHub-like payload + read-only config + a
//     destructiveHint tool (bench/fixtures/e2e-mock-mcp-server.mjs)
//   - controlled destructiveHint block inside the real runner (DESTRUCTIVE_TOOL_BLOCKED)
//   - ARIA projection with src/project.mjs projectAriaSnapshot (raw vs LLM view)
//   - noisy `node --test` fixture normalized with src/wrap-normalize.mjs
//   - redaction before spill (src/redact.mjs) + 0600 spill write (src/spill.mjs)
//   - BM25 read_spill search (src/spill-search.mjs searchSpillText)
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMcpBridge } from '../src/mcp-client.mjs';
import { projectAriaSnapshot } from '../src/project.mjs';
import { normalizeOutput } from '../src/wrap-normalize.mjs';
import { redactText, REDACTED } from '../src/redact.mjs';
import { writeSpillArtifact } from '../src/spill.mjs';
import { searchSpillText } from '../src/spill-search.mjs';
import {
  E2E_ISSUES_QUERY,
  E2E_SECRET,
  buildGithubPayload,
} from './fixtures/e2e-fixture-data.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const RUNNER = resolve(ROOT, 'src/run.mjs');
const MOCK_SERVER = resolve(HERE, 'fixtures/e2e-mock-mcp-server.mjs');

const estTokens = (chars) => Math.ceil(chars / 4);
const round1 = (n) => Math.round(n * 10) / 10;

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

const USAGE = 'usage: node bench/e2e-workflow.mjs [--json | --markdown] [--out <file>] [--provider anthropic|gemini]';

function requireValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value === '' || value.startsWith('--')) {
    throw new UsageError(`${flag} requires a value`);
  }
  return value;
}

function parseArgs(argv) {
  const args = { json: false, markdown: false, provider: null, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') {
      args.json = true;
    } else if (a === '--markdown') {
      args.markdown = true;
    } else if (a === '--out') {
      args.out = requireValue(argv, i, '--out');
      i += 1;
    } else if (a.startsWith('--out=')) {
      const value = a.slice('--out='.length);
      if (!value) throw new UsageError('--out requires a value');
      args.out = value;
    } else if (a === '--provider') {
      args.provider = requireValue(argv, i, '--provider');
      i += 1;
    } else if (a.startsWith('--provider=')) {
      const value = a.slice('--provider='.length);
      if (!value) throw new UsageError('--provider requires a value');
      args.provider = value;
    } else if (a.startsWith('-')) {
      throw new UsageError(`unknown option: ${a}`);
    } else {
      throw new UsageError(`unexpected argument: ${a}`);
    }
  }
  if (args.provider !== null) {
    const norm = String(args.provider).trim().toLowerCase();
    if (!['anthropic', 'gemini'].includes(norm)) {
      throw new UsageError(`unsupported --provider: ${args.provider} (supported: anthropic, gemini)`);
    }
    args.provider = norm;
  }
  return args;
}

const PROVIDER_FETCH_TIMEOUT_MS = 30000;

async function providerFetch(label, url, options) {
  try {
    return await fetch(url, { ...options, signal: AbortSignal.timeout(PROVIDER_FETCH_TIMEOUT_MS) });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new Error(`${label} count_tokens request timed out after ${PROVIDER_FETCH_TIMEOUT_MS}ms`);
    }
    throw new Error(`${label} count_tokens network error: ${err?.message ?? String(err)}`);
  }
}

async function countProviderTokens(provider, text) {
  if (!text) return 0;
  if (provider === 'anthropic') {
    const key = process.env.ANTHROPIC_API_KEY;
    if (!key) throw new Error('--provider anthropic requires ANTHROPIC_API_KEY');
    const res = await providerFetch('Anthropic', 'https://api.anthropic.com/v1/messages/count_tokens', {
      method: 'POST',
      headers: {
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: process.env.BENCH_ANTHROPIC_MODEL || 'claude-sonnet-4-20250514',
        messages: [{ role: 'user', content: text }],
      }),
    });
    if (!res.ok) throw new Error(`Anthropic count_tokens HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    return Number(data.input_tokens);
  }
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('--provider gemini requires GEMINI_API_KEY');
  const model = process.env.BENCH_GEMINI_MODEL || 'gemini-2.5-flash';
  const res = await providerFetch(
    'Gemini',
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:countTokens`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ parts: [{ text }] }] }),
    },
  );
  if (!res.ok) throw new Error(`Gemini countTokens HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return Number(data.totalTokens);
}

function figure(chars) {
  return { chars, tokens: { method: 'est. (chars/4)', value: estTokens(chars) } };
}

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.MCP_CODE_MODE_PLUGIN_DIRS;
  // When this benchmark is itself launched from `node --test`, inherit no test harness
  // context so the generated fixture's `node --test` run stays identical to a direct run.
  delete env.NODE_TEST_CONTEXT;
  return env;
}

// 1. Noisy `node --test` fixture (ANSI + CR progress + duplicate lines + vendor frames).
const NOISY_TEST_FIXTURE = [
  '// Generated noisy test fixture for the E2E benchmark (deterministic).',
  'import { writeFileSync } from "node:fs";',
  'let n = 0;',
  'console.log("\\u001b[32mPASS\\u001b[0m billing-worker readiness probe");',
  'const PROGRESS = "deploy progress 10%\\rdeploy progress 50%\\rdeploy progress 100%\\n";',
  'process.stdout.write(PROGRESS);',
  'if (process.env.E2E_PROGRESS_FILE) writeFileSync(process.env.E2E_PROGRESS_FILE, PROGRESS);',
  'for (let i = 0; i < 6; i += 1) console.log("noise: waiting for rollouts to settle");',
  'console.error("Error: readiness probe timeout for billing-worker");',
  'console.error("    at run (/app/src/deploy.mjs:12:7)");',
  'for (let i = 0; i < 4; i += 1) {',
  '  console.error("    at step (/app/node_modules/vendor/thing.js:" + (i + 1) + ":9)");',
  '}',
  'export const ok = n === 0;',
  '',
].join('\n');

function assertChildCompleted(label, res) {
  if (res.error?.code === 'ENOBUFS') {
    throw new Error(`${label} output exceeded maxBuffer (ENOBUFS): ${res.error.message}`);
  }
  if (res.status === null) {
    const signal = res.signal ?? 'none';
    const code = res.error?.code ?? 'none';
    const detail = res.error?.message ? `: ${res.error.message}` : '';
    throw new Error(`${label} did not exit normally (signal=${signal}, error=${code})${detail}`);
  }
}

function runNoisyTestFixture(dir) {
  const fixturePath = join(dir, 'noisy.test.mjs');
  const progressPath = join(dir, 'noisy-progress.log');
  writeFileSync(fixturePath, NOISY_TEST_FIXTURE, 'utf8');
  // `--test-reporter=spec` on every Node version: Node 20/22 default to TAP, whose reporter
  // escapes `\r` as `\\r` and would drop the carriage-return progress bar from the capture.
  const res = spawnSync(process.execPath, ['--test', '--test-reporter=spec', fixturePath], {
    cwd: dir,
    encoding: 'utf8',
    env: cleanEnv({ NODE_OPTIONS: '', E2E_PROGRESS_FILE: progressPath }),
    timeout: 30000,
    maxBuffer: 16 * 1024 * 1024,
  });
  assertChildCompleted('noisy test fixture', res);
  const runnerOutput = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  // The fixture also records its progress bar verbatim, so the carriage-return collapse is
  // measured identically even when a reporter mangles control characters.
  const progress = existsSync(progressPath) ? readFileSync(progressPath, 'utf8') : '';
  const raw = runnerOutput.includes('\r') ? runnerOutput : `${runnerOutput}${progress}`;
  const normalized = normalizeOutput(raw);
  return {
    exitCode: res.status,
    rawChars: raw.length,
    normalizedChars: normalized.text.length,
    normalized: normalized.stats,
    raw,
  };
}

function readCallLog(callLogPath) {
  try {
    return readFileSync(callLogPath, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

const BENCH_PROGRAM = `
const snap = await tools.mcp.e2e.browser_snapshot();
const issues = await tools.mcp.e2e.github_search_issues({ query: args.query });
const cfg = await tools.mcp.e2e.get_repo_config();
let blocked = null;
try {
  await tools.mcp.e2e.delete_issue({ id: 5042 });
} catch (e) {
  blocked = { code: e.code ?? null, message: e.message };
}
const hit = issues.items.find((i) => i.number === 7) ?? null;
return {
  snapshotChars: snap.length,
  issueCount: issues.items.length,
  hit: hit ? { number: hit.number, title: hit.title, state: hit.state } : null,
  repository: cfg.repository,
  blocked,
};
`;

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`${err.message}\n${USAGE}\n`);
      process.exitCode = 2;
      return;
    }
    throw err;
  }
  const dir = mkdtempSync(join(tmpdir(), 'codemode-e2e-'));
  const spillDir = join(dir, 'spill');
  const callLogPath = join(dir, 'calls.log');
  const mcpConfigPath = join(dir, 'mcp-config.json');
  const outPath = args.out ? resolve(process.cwd(), args.out) : null;

  try {
    writeFileSync(
      mcpConfigPath,
      JSON.stringify({ mcpServers: { e2e: { command: process.execPath, args: [MOCK_SERVER] } } }, null, 2),
      'utf8',
    );

    // --- Direct MCP tool-by-tool path (what a plain host loads into context) ---
    const bridge = createMcpBridge({ e2e: { command: process.execPath, args: [MOCK_SERVER] } });
    let ariaSnapshot;
    let issuesPayload;
    let repoConfig;
    try {
      ariaSnapshot = await bridge.namespace.e2e.browser_snapshot();
      issuesPayload = await bridge.namespace.e2e.github_search_issues({ query: E2E_ISSUES_QUERY });
      repoConfig = await bridge.namespace.e2e.get_repo_config();
    } finally {
      await bridge.closeAll();
    }

    const issuesJson = JSON.stringify(issuesPayload);
    const configJson = JSON.stringify(repoConfig);
    const directSnapshotChars = String(ariaSnapshot).length;
    const directIssuesChars = issuesJson.length;
    const directConfigChars = configJson.length;

    // --- Noisy test runner step (node --test on a generated fixture + normalizer) ---
    const testRun = runNoisyTestFixture(dir);
    const directTestChars = testRun.rawChars;

    // --- Codemode path: ONE run_code turn through the real runner ---
    const runnerRes = spawnSync(
      process.execPath,
      [
        RUNNER,
        '--compact',
        '--spill-dir', spillDir,
        '--mcp-config', mcpConfigPath,
        '--policy', 'default',
        '-e', BENCH_PROGRAM,
        JSON.stringify({ query: E2E_ISSUES_QUERY }),
      ],
      {
        cwd: ROOT,
        encoding: 'utf8',
        env: cleanEnv({ E2E_MOCK_CALL_LOG: callLogPath, E2E_ISSUES_QUERY }),
        timeout: 60000,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    assertChildCompleted('runner', runnerRes);
    if (runnerRes.status !== 0) {
      throw new Error(`runner failed (status=${runnerRes.status}): ${runnerRes.stderr || runnerRes.stdout}`);
    }
    const runnerStdout = (runnerRes.stdout ?? '').trim();
    let runnerEnvelope;
    try {
      runnerEnvelope = JSON.parse(runnerStdout);
    } catch {
      throw new Error(`runner stdout was not JSON: ${runnerStdout.slice(0, 200)}`);
    }
    const runnerResult = runnerEnvelope?.result;
    if (!runnerResult || typeof runnerResult !== 'object') {
      throw new Error(`runner envelope missing a structured result: ${runnerStdout.slice(0, 200)}`);
    }
    const blocked = runnerResult.blocked;
    if (!blocked || blocked.code !== 'DESTRUCTIVE_TOOL_BLOCKED') {
      throw new Error(`expected DESTRUCTIVE_TOOL_BLOCKED, got: ${JSON.stringify(blocked)}`);
    }

    // Upstream audit: the blocked destructive call must never reach the mock server.
    const calls = readCallLog(callLogPath);
    const destructiveUpstreamCalls = calls.filter((c) => c === 'delete_issue').length;

    const codemodeViewText = runnerStdout;
    // The noisy test run is reported in its own `workflow.testRunner` section and is NOT part
    // of the prompt-payload comparison: the codemode program does not run that test, so
    // counting its output on the direct side only would credit omitted work as saved context.
    const directPayloadText = `${String(ariaSnapshot)}\n${issuesJson}\n${configJson}`;

    // --- Projection step (raw ARIA inside run_code vs projected LLM view) ---
    const projectionResult = projectAriaSnapshot(String(ariaSnapshot));
    const projection = {
      beforeChars: projectionResult.stats.inputChars,
      afterChars: projectionResult.stats.outputChars,
      savedChars: projectionResult.stats.inputChars - projectionResult.stats.outputChars,
      savedPct: projectionResult.stats.inputChars > 0
        ? round1((1 - projectionResult.stats.outputChars / projectionResult.stats.inputChars) * 100)
        : 0,
      beforeLines: projectionResult.stats.inputLines,
      afterLines: projectionResult.stats.outputLines,
      foldedNodes: projectionResult.stats.foldedNodes,
      method: 'src/project.mjs projectAriaSnapshot(raw redacted ARIA snapshot) — projection applies at the LLM boundary only',
    };

    // --- Redaction before spill, then 0600 spill artifact ---
    const redacted = redactText(issuesJson);
    const saved = writeSpillArtifact(spillDir, { label: 'e2e-github', text: redacted.text });
    const spillContent = readFileSync(saved.path, 'utf8');
    const redaction = {
      redactedCount: redacted.count,
      secretInSpill: spillContent.includes(E2E_SECRET),
      redactedMarkerInSpill: spillContent.includes(REDACTED),
      spillBytes: saved.bytes,
      method: 'src/redact.mjs redactText before src/spill.mjs writeSpillArtifact (0600)',
    };

    // --- read_spill BM25 search on the raw redacted spill ---
    const search = searchSpillText(redacted.text, E2E_ISSUES_QUERY, { limit: 5 });
    const topMatch = search.matches[0];
    if (!topMatch) throw new Error('spill search did not rank any match');
    const spillSearch = {
      query: E2E_ISSUES_QUERY,
      total: search.total,
      returned: search.matches.length,
      top: {
        score: round1(topMatch.score),
        offset: topMatch.offset,
        text: topMatch.text,
      },
      method: 'src/spill-search.mjs searchSpillText BM25 against the raw redacted spill (no re-fetch)',
    };

    // --- Estimates (chars/4) — the ONLY token figures without --provider ---
    const estimatedFigures = {
      directPayload: figure(directPayloadText.length),
      codemodeView: figure(codemodeViewText.length),
      projectionBefore: figure(projection.beforeChars),
      projectionAfter: figure(projection.afterChars),
      githubPayloadRaw: figure(issuesJson.length),
      spillSearchTop: figure(topMatch.text.length),
    };
    const estimated = {
      method: 'est. (chars/4) — ceil(chars / 4); not measured with a provider tokenizer',
      figures: estimatedFigures,
    };

    // --- Measured tokens (opt-in provider count_tokens) ---
    let measured;
    if (args.provider) {
      const tokenMethod = `${args.provider} count_tokens`;
      const directTokens = await countProviderTokens(args.provider, directPayloadText);
      const codemodeTokens = await countProviderTokens(args.provider, codemodeViewText);
      measured = {
        measured: true,
        provider: args.provider,
        method: tokenMethod,
        figures: {
          directPayload: { chars: directPayloadText.length, tokens: { method: tokenMethod, value: directTokens } },
          codemodeView: { chars: codemodeViewText.length, tokens: { method: tokenMethod, value: codemodeTokens } },
        },
      };
    } else {
      measured = {
        measured: false,
        provider: null,
        method: 'not measured (no --provider passed; pass --provider anthropic|gemini to measure with a real tokenizer)',
        figures: null,
      };
    }

    const report = {
      scenario: 'One realistic multi-tool agent workflow (ARIA snapshot + GitHub search + repo config + noisy test run + blocked destructive call + spill BM25)',
      workflow: {
        turns: { direct: 5, codemode: 1 },
        payload: {
          directChars: directPayloadText.length,
          codemodeChars: codemodeViewText.length,
          savedChars: directPayloadText.length - codemodeViewText.length,
          method: 'direct = sum of raw tool outputs + raw test stdout; codemode = compact runner envelope stdout',
        },
        projection,
        destructive: {
          blocked: true,
          code: blocked.code,
          message: blocked.message,
          tool: 'e2e.delete_issue',
          upstreamCalls: destructiveUpstreamCalls,
          method: 'real runner (src/run.mjs --policy default) against the mock MCP server; upstream calls counted from E2E_MOCK_CALL_LOG',
        },
        testRunner: {
          exitCode: testRun.exitCode,
          rawChars: testRun.rawChars,
          normalizedChars: testRun.normalizedChars,
          normalized: testRun.normalized,
          method: 'node --test on a generated noisy fixture, normalized with src/wrap-normalize.mjs normalizeOutput',
        },
        spillSearch,
        redaction,
        upstreamToolCalls: calls,
      },
      measured,
      estimated,
    };

    let text;
    if (args.json) {
      text = `${JSON.stringify(report, null, 2)}\n`;
    } else {
      text = renderMarkdown(report);
    }
    process.stdout.write(text);
    if (outPath) {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, text, 'utf8');
    }
  } finally {
    const relOut = outPath ? relative(dir, outPath) : '';
    const outInsideTemp = Boolean(outPath) && !relOut.startsWith('..') && !isAbsolute(relOut);
    if (!outInsideTemp) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Cleanup failure must never mask the benchmark result.
      }
    }
  }
}

const fmt = (n) => Number(n).toLocaleString('en-US');

function renderMarkdown(report) {
  const w = report.workflow;
  const lines = [];
  lines.push('# mcp-code-mode — reproducible E2E workflow benchmark');
  lines.push('');
  lines.push(`Scenario: ${report.scenario}`);
  lines.push('');

  lines.push('## Measured — provider count_tokens');
  lines.push('');
  if (report.measured.measured) {
    lines.push(`method: \`${report.measured.method}\``);
    lines.push('');
    lines.push('| Figure | chars | tokens (measured) |');
    lines.push('| --- | ---: | ---: |');
    for (const [name, fig] of Object.entries(report.measured.figures)) {
      lines.push(`| ${name} | ${fmt(fig.chars)} | ${fmt(fig.tokens.value)} |`);
    }
  } else {
    lines.push(report.measured.method);
    lines.push('');
    lines.push('No provider tokenizer ran in this invocation; the table below is an estimate, not a measurement.');
  }
  lines.push('');

  lines.push('## Estimated — chars/4 (not measured)');
  lines.push('');
  lines.push(`method: ${report.estimated.method}`);
  lines.push('');
  lines.push('| Figure | chars | est. tokens (chars/4) |');
  lines.push('| --- | ---: | ---: |');
  for (const [name, fig] of Object.entries(report.estimated.figures)) {
    lines.push(`| ${name} | ${fmt(fig.chars)} | ${fmt(fig.tokens.value)} |`);
  }
  lines.push('');

  lines.push('## Workflow summary');
  lines.push('');
  lines.push(`- turns: direct ${w.turns.direct} vs codemode ${w.turns.codemode}`);
  lines.push(`- payload chars: direct ${fmt(w.payload.directChars)} -> codemode ${fmt(w.payload.codemodeChars)} (saved ${fmt(w.payload.savedChars)})`);
  lines.push(`- projection (ARIA): ${fmt(w.projection.beforeChars)} -> ${fmt(w.projection.afterChars)} chars (-${w.projection.savedPct}%, ${w.projection.foldedNodes} static nodes folded)`);
  lines.push(`- destructive call: ${w.destructive.blocked ? 'blocked' : 'allowed'} — ${w.destructive.code}; upstream calls ${w.destructive.upstreamCalls}`);
  lines.push(`- noisy test runner: raw ${fmt(w.testRunner.rawChars)} -> normalized ${fmt(w.testRunner.normalizedChars)} chars (ansi ${w.testRunner.normalized.ansiSequences}, CR ${w.testRunner.normalized.carriageReturns}, dup ${w.testRunner.normalized.duplicateLines}, vendor frames folded ${w.testRunner.normalized.vendorFramesFolded})`);
  lines.push(`- read_spill BM25: ${w.spillSearch.total} matches; top score ${w.spillSearch.top.score} — "${w.spillSearch.top.text.slice(0, 80).replace(/\s+/g, ' ').trim()}"`);
  lines.push(`- redaction: secret in spill ${w.redaction.secretInSpill}; [redacted] marker ${w.redaction.redactedMarkerInSpill}`);
  lines.push('');
  return `${lines.join('\n')}\n`;
}

await main();
