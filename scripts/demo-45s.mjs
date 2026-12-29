#!/usr/bin/env node
// Reproducible 45-second demo for the README above-the-fold GIF (assets/demo.gif).
//
// Run:
//   node scripts/demo-45s.mjs            # live: executes every beat offline (<10 s)
//   node scripts/demo-45s.mjs --no-run   # print only the 45 s narrative/timeline
//
// The script is zero-dependency and offline: it uses only local fixtures and temp
// directories outside the repository (cleaned in finally), and never touches network.
//
// Recording the GIF (45 s target, no network, no API key):
//   1. Use a dark terminal >= 100x30 with a 14-16px monospace font.
//   2. Start a terminal capture (asciinema rec --idle-time-limit 2 demo-45s.cast, or any
//      screen recorder) and run `node scripts/demo-45s.mjs`.
//   3. Hold each beat for its timeline timestamp (0:00, 0:08, 0:18, 0:26, 0:34, 0:45)
//      so the recording lands at ~45 s; keep the cursor quiet between beats.
//   4. Convert the capture to an optimized GIF, then verify size and duration:
//      ffmpeg -i demo-45s.mov -t 45 \
//        -vf "fps=12,scale=1000:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse" \
//        assets/demo.gif
//   5. Commit only assets/demo.gif (the script writes no files inside the repo).

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectAriaSnapshot } from '../src/project.mjs';
import { redactText } from '../src/redact.mjs';
import { writeSpillArtifact } from '../src/spill.mjs';
import { searchSpillText } from '../src/spill-search.mjs';
import { createPolicyState, DESTRUCTIVE_TOOL_BLOCKED } from '../src/policy.mjs';
import { ARIA_SNAPSHOT } from '../test/fixtures/aria-snapshot.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REAL_CATALOG_FIXTURE = resolve(ROOT, 'test/fixtures/real-catalog-mcp-server.mjs');
const MOCK_FIXTURE = resolve(ROOT, 'test/fixtures/mock-mcp-server.mjs');
const RUNNER = resolve(ROOT, 'src/run.mjs');
const NO_RUN = process.argv.includes('--no-run');

const BEATS = [
  {
    at: '0:00-0:08',
    seconds: 8,
    title: 'Catalog collapse',
    narration: '42 real MCP tools collapse into 5 static tools with --catalog-limit 0 (0 upstream spawns).',
  },
  {
    at: '0:08-0:18',
    seconds: 10,
    title: 'ARIA + GitHub payload projection',
    narration: 'Static ARIA branches fold at the LLM boundary; raw redacted payloads stay in spill, and plain JSON filtering trims GitHub issues.',
  },
  {
    at: '0:18-0:26',
    seconds: 8,
    title: 'read_spill BM25',
    narration: 'The raw redacted snapshot is spilled to a 0600 temp file, then BM25 ranks the relevant line without re-running the tool.',
  },
  {
    at: '0:26-0:34',
    seconds: 8,
    title: 'destructiveHint block',
    narration: 'A tool declaring destructiveHint: true is blocked before dispatch with DESTRUCTIVE_TOOL_BLOCKED.',
  },
  {
    at: '0:34-0:45',
    seconds: 11,
    title: 'stats',
    narration: 'Local-only `mcp-code-mode stats` prints the real savings summary from a recorded offline run.',
  },
];

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of [
    'CODEMODE_MCP_CONFIG',
    'CODEMODE_MANIFEST',
    'CODEMODE_SANDBOX',
    'MCP_CODE_MODE_PLUGIN_DIRS',
    'CODEMODE_NO_TELEMETRY',
    'CODEMODE_TELEMETRY',
    'CODEMODE_SAVINGS_SUMMARY',
  ]) {
    delete env[key];
  }
  env.CODEMODE_QUIET = '1';
  return { ...env, ...extra };
}

function rpcInput(id = 2) {
  return [
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'demo-45s', version: '1' },
      },
    }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list', params: {} }),
  ].join('\n') + '\n';
}

function parseToolList(stdout, id = 2) {
  for (const line of String(stdout).split(/\r?\n/)) {
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg?.id === id && Array.isArray(msg?.result?.tools)) return msg.result.tools;
  }
  return null;
}

function runNode(args, { input, cwd = ROOT, timeout = 15000, env = cleanEnv() } = {}) {
  const res = spawnSync(process.execPath, args, {
    cwd,
    input,
    encoding: 'utf8',
    env,
    timeout,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`${args.join(' ')} exited ${res.status}: ${(res.stderr || res.stdout || '').trim().slice(0, 500)}`);
  }
  return res;
}

function fixtureToolCount() {
  const res = runNode([REAL_CATALOG_FIXTURE], { input: rpcInput() });
  const tools = parseToolList(res.stdout);
  if (!tools) throw new Error('fixture tools/list response missing');
  return tools.length;
}

function staticToolList(tempDir) {
  const configPath = join(tempDir, 'real-catalog.mcp.json');
  writeFileSync(configPath, JSON.stringify({
    mcpServers: {
      real: { command: process.execPath, args: [REAL_CATALOG_FIXTURE] },
    },
  }), 'utf8');
  const res = runNode([
    RUNNER, '--serve-mcp', '--catalog-limit', '0', '--mcp-config', configPath,
  ], { input: rpcInput() });
  const tools = parseToolList(res.stdout);
  if (!tools) throw new Error('--serve-mcp --catalog-limit 0 tools/list response missing');
  return tools.map((tool) => tool.name);
}

function beatCatalogCollapse(tempDir) {
  const directCount = fixtureToolCount();
  const staticNames = staticToolList(tempDir);
  return [
    `Direct fixture catalog: ${directCount} tools (${basename(REAL_CATALOG_FIXTURE)})`,
    `--catalog-limit 0:      ${staticNames.length} static tools (${staticNames.join(', ')})`,
    `Schema surface:         ${directCount} -> ${staticNames.length} tools with 0 upstream spawns until first use`,
  ].join('\n');
}

function beatProjection(tempDir) {
  const redacted = redactText(ARIA_SNAPSHOT);
  const projected = projectAriaSnapshot(redacted.text);
  const savedPct = Math.round(((projected.stats.inputChars - projected.stats.outputChars) / projected.stats.inputChars) * 1000) / 10;
  const kept = projected.text
    .split('\n')
    .filter((line) => line.includes('[ref=') || line.includes('folded'))
    .slice(0, 4)
    .map((line) => `  ${line.trim()}`);

  const issues = Array.from({ length: 6 }, (_, i) => ({
    number: i + 1,
    state: i === 4 ? 'closed' : 'open',
    title: `Fix flaky retry loop #${i + 1}`,
    body: 'Reproduction steps and verbose diagnostic output. '.repeat(35),
    user: { login: 'demo-user', id: 1000 + i },
    labels: [{ name: 'bug' }, { name: 'needs-triage' }],
    metadata: { milestone: 'v2.34', assignee: null, comments: 4 },
  }));
  const fullJson = JSON.stringify(issues);
  const compactJson = JSON.stringify(
    issues
      .filter((issue) => issue.state === 'open')
      .map(({ number, title, labels }) => ({ number, title, labels: labels.map((label) => label.name) })),
  );
  const jsonSavedPct = Math.round(((fullJson.length - compactJson.length) / fullJson.length) * 1000) / 10;

  return [
    `ARIA snapshot: ${projected.stats.inputChars} chars -> ${projected.stats.outputChars} chars (-${savedPct}%)`,
    `Folded:        ${projected.stats.foldedNodes} static nodes; redacted before projection: ${redacted.count} secret(s) -> ${redacted.text.includes('[redacted]') ? '[redacted]' : 'none'}`,
    'Kept view:',
    ...kept,
    `GitHub JSON:   ${fullJson.length} chars -> ${compactJson.length} chars (-${jsonSavedPct}%) via plain filter/map (6 issues -> 5 open)`,
  ].join('\n');
}

function beatSpillBm25(tempDir, rawRedactedText) {
  const spillDir = join(tempDir, 'spills');
  const spill = writeSpillArtifact(spillDir, { label: 'aria-raw', text: rawRedactedText });
  const onDisk = readFileSync(spill.path, 'utf8');
  const result = searchSpillText(onDisk, 'billing-worker timeout readiness', { limit: 3 });
  if (result.matches.length === 0) throw new Error('BM25 search returned no matches for the spilled snapshot');
  const top = result.matches[0];
  const snippet = top.text.replace(/\s+/g, ' ').trim().slice(0, 140);
  return [
    `Spill:  ${basename(spill.path)} (${spill.bytes} B, 0600, outside repo)`,
    `BM25:   ${result.total} match(es) for query "${result.query}"`,
    `Top #${top.index + 1}: score=${top.score} offset=${top.offset}`,
    `  ${snippet}${top.text.length > 140 ? '…' : ''}`,
  ].join('\n');
}

function beatDestructive() {
  const policy = createPolicyState({});
  try {
    policy.check('mcp.github.delete_issue', { destructiveHint: true });
  } catch (err) {
    if (err?.code !== DESTRUCTIVE_TOOL_BLOCKED) throw err;
    return [
      `Refused before dispatch: ${err.code}`,
      `Message: ${err.message}`,
    ].join('\n');
  }
  throw new Error('destructiveHint tool was not blocked by default policy');
}

function beatStats(tempDir) {
  const mockConfigPath = join(tempDir, 'mock.mcp.json');
  writeFileSync(mockConfigPath, JSON.stringify({
    mcpServers: {
      mock: { command: process.execPath, args: [MOCK_FIXTURE] },
    },
  }), 'utf8');
  const env = cleanEnv({
    CODEMODE_TELEMETRY_FILE: join(tempDir, 'telemetry.json'),
    CODEMODE_OUT_DIR: join(tempDir, 'stats-spills'),
  });

  runNode([
    RUNNER,
    '--no-spill',
    '--compact',
    '--mcp-config', mockConfigPath,
    '-e', 'return await mapBounded([1, 2, 3], 3, (id) => tools.mcp.mock.echo_item({ id, tag: "demo" }));',
  ], { env, timeout: 20000 });

  const res = runNode([RUNNER, 'stats'], { env, timeout: 10000 });
  const keep = /^(mcp-code-mode stats|Runs\b|Tool calls\b|Collapsed\b|Compact\b|Spill\b|Cache\b|Tracked savings\b)/;
  const lines = res.stdout
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+$/, ''))
    .filter((line) => keep.test(line.trim()));
  if (lines.length === 0) throw new Error(`unexpected stats output: ${res.stdout.slice(0, 300)}`);
  return lines.map((line) => `  ${line}`).join('\n');
}

function printNarrativeOnly() {
  console.log('mcp-code-mode — 45-second demo timeline (--no-run, nothing executed)');
  console.log('');
  for (const beat of BEATS) {
    console.log(`[${beat.at}] ${beat.title} (${beat.seconds}s)`);
    console.log(`  ${beat.narration}`);
    console.log('');
  }
  console.log('Total: 45 s | offline, zero dependencies | live run: node scripts/demo-45s.mjs');
}

if (NO_RUN) {
  printNarrativeOnly();
  process.exit(0);
}

const tempDir = mkdtempSync(join(tmpdir(), 'cmc-demo45-'));
try {
  console.log('mcp-code-mode — 45-second demo (live, offline)');
  console.log('');
  const rawRedactedSnapshot = redactText(ARIA_SNAPSHOT).text;
  const runners = [
    () => beatCatalogCollapse(tempDir),
    () => beatProjection(tempDir),
    () => beatSpillBm25(tempDir, rawRedactedSnapshot),
    () => beatDestructive(),
    () => beatStats(tempDir),
  ];
  BEATS.forEach((beat, index) => {
    console.log(`[${beat.at}] ${beat.title} (${beat.seconds}s)`);
    console.log(`  ${beat.narration}`);
    console.log(runners[index]());
    console.log('');
  });
  console.log('Total: 45 s | offline, zero dependencies | GIF recipe in scripts/demo-45s.mjs header');
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
