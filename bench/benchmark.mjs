#!/usr/bin/env node
// Reproducible, honest benchmark comparing direct tool-by-tool calls vs mcp-code-mode
// against local pure-Node mock MCP servers (zero network flakiness, zero external deps).
// Scenarios (in output order):
//   1a. Real GitHub+FS MCP catalog (42 tools) with --catalog-limit 0
//   1b. Real GitHub+FS MCP catalog (42 tools) with the default 6000 budget
//   1c. Synthetic 120-tool catalog with --catalog-limit 0
//   1d. Synthetic 120-tool catalog with the default 6000 budget
//   1e. Synthetic 20-tool catalog with --catalog-limit 0
//   2. 10x ~4 KB synthetic MCP payloads + filter (payload token savings + turn savings)
//   3. 6x concurrent slow MCP ops (parallel fan-out latency + turn savings)
//   4. 10x small MCP fetch + aggregate (turn savings, tiny payloads)
//   5. Single 1-step MCP call (honest baseline where direct calling wins)
//   6. 200-tool catalog: Plain MCP vs mcp-code-mode untyped vs typed (outputSchema -> TS)
//   7a. Warm --serve-mcp parallel fan-out latency (10x 40 ms slow MCP ops)
//   7b. --compact token/char savings on a 5-PR gh-style CLI batch (vs raw CLI and --full)
//   7c. read_spill targeted search cost vs 10 individual MCP calls (~40 KB payload)
//   7d. Noisy node --test triage (~60 KB -> compact summary + lossless spill.path)
import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createMcpBridge } from '../src/mcp-client.mjs';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = resolve(HERE, '../src/run.mjs');
const MOCK_SERVER = resolve(HERE, '../test/fixtures/mock-mcp-server.mjs');
const BIG_CATALOG_SERVER = resolve(HERE, '../test/fixtures/big-catalog-mcp-server.mjs');
const REAL_CATALOG_SERVER = resolve(HERE, '../test/fixtures/real-catalog-mcp-server.mjs');
const SEARCH_CATALOG_SERVER = resolve(HERE, '../test/fixtures/search-catalog-mcp-server.mjs');
const PKG_VERSION = JSON.parse(readFileSync(resolve(HERE, '../package.json'), 'utf8')).version;
const estTokens = (chars) => Math.ceil(chars / 4);
const byteLen = (text) => Buffer.byteLength(text, 'utf8');
const fmtKb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;
const fmtSize = (bytes, tokens, prefix = '~') => `${prefix}${tokens.toLocaleString('en-US')} tok (${fmtKb(bytes)})`;
const pctDelta = (base, cur) => (base > 0 ? Math.round(((cur - base) / base) * 100) : 0);
const fmtPct = (base, cur) => { const d = pctDelta(base, cur); return `${d > 0 ? '+' : ''}${d}%`; };
const AS_MARKDOWN = process.argv.includes('--markdown');

function formatSchemaWinner(directTok, cmTok, suffix, breakEvenNote = '') {
  const deltaPct = pctDelta(directTok, cmTok);
  if (cmTok < directTok) return `mcp-code-mode (${deltaPct}% ${suffix})`;
  if (cmTok > directTok) return `Direct MCP (+${deltaPct}% schema overhead in mcp-code-mode${breakEvenNote ? `; ${breakEvenNote}` : ''})`;
  return `tie (0% ${suffix})`;
}

function breakEvenTools(lazyTok, directTok, directCount) {
  if (lazyTok <= 0 || directTok <= 0 || directCount <= 0) return null;
  const avgPerTool = directTok / directCount;
  return avgPerTool > 0 ? Math.ceil(lazyTok / avgPerTool) : null;
}

function parseProviderFlag(argv) {
  const idx = argv.findIndex((a) => a === '--provider' || a.startsWith('--provider='));
  if (idx === -1) return null;
  const val = argv[idx].startsWith('--provider=') ? argv[idx].slice('--provider='.length) : argv[idx + 1];
  const norm = String(val || '').trim().toLowerCase();
  if (!['anthropic', 'gemini'].includes(norm)) {
    throw new Error(`unsupported --provider: ${val} (supported: anthropic, gemini)`);
  }
  return norm;
}

const TOKEN_PROVIDER = parseProviderFlag(process.argv.slice(2));

async function countProviderTokens(text) {
  if (!text) return 0;
  if (!TOKEN_PROVIDER) return estTokens(text.length);
  if (TOKEN_PROVIDER === 'anthropic') {
    const key = process.env.ANTHROPIC_API_KEY;
    if (!key) throw new Error('--provider anthropic requires ANTHROPIC_API_KEY');
    const res = await fetch('https://api.anthropic.com/v1/messages/count_tokens', {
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
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:countTokens`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({ contents: [{ parts: [{ text }] }] }),
  });
  if (!res.ok) throw new Error(`Gemini countTokens HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return Number(data.totalTokens);
}

function cleanBenchEnv(outDir, extra = {}) {
  return {
    ...process.env,
    CODEMODE_OUT_DIR: outDir,
    CODEMODE_PLUGINS: '',
    CODEMODE_ALWAYS_SPILL: '',
    CODEMODE_MAX_OUTPUT_CHARS: '32000',
    CODEMODE_NO_TELEMETRY: '1',
    ...extra,
  };
}

async function stopChild(child, rl, graceMs = 2000) {
  rl?.close();
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolveExit) => child.once('close', resolveExit));
  try {
    child.stdin?.end();
  } catch {
    // ignore broken pipe on already-exiting child
  }
  const killTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill();
      } catch {
        // ignore if already gone
      }
    }
  }, graceMs);
  killTimer.unref?.();
  await exited;
  clearTimeout(killTimer);
}

async function runRunner(args, outDir, extraEnv = {}) {
  const t0 = performance.now();
  const { stdout } = await execFileAsync(process.execPath, [RUNNER, ...args], {
    env: cleanBenchEnv(outDir, extraEnv),
  });
  return { ms: Math.round(performance.now() - t0), chars: stdout.length, bytes: byteLen(stdout), stdout };
}

// Raw JSON-RPC initialize + tools/list probe to measure exact wire-level tool definitions
// that an MCP host loads into the model's prompt on every turn.
function measureToolsListWire(command, args, env = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const t0 = performance.now();
    const child = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    let settled = false;
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stopChild(child, rl).finally(() => {
        if (err) rejectPromise(err);
        else resolvePromise(value);
      });
    };

    const timer = setTimeout(() => {
      finish(new Error(`tools/list probe timed out: ${stderr}`));
    }, 15_000);
    timer.unref?.();

    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.stdin.on('error', (err) => {
      if (err?.code !== 'EPIPE') finish(err);
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code, signal) => {
      if (!settled) {
        finish(new Error(`tools/list probe exited early (code=${code}, signal=${signal}): ${stderr}`));
      }
    });

    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.id === 1) {
        if (msg.error) {
          finish(new Error(`initialize RPC error ${msg.error.code}: ${msg.error.message}`));
          return;
        }
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
      } else if (msg.id === 2) {
        if (msg.error) {
          finish(new Error(`tools/list RPC error ${msg.error.code}: ${msg.error.message}`));
          return;
        }
        const tools = msg.result?.tools;
        if (!Array.isArray(tools)) {
          finish(new Error(`tools/list returned non-array result: ${JSON.stringify(msg.result)}`));
          return;
        }
        const wireJson = JSON.stringify(tools);
        const chars = wireJson.length;
        const ms = Math.round(performance.now() - t0);
        finish(null, { count: tools.length, chars, bytes: byteLen(wireJson), wireJson, tokens: estTokens(chars), ms });
      }
    });

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'bench-probe', version: '1.0.0' },
        },
      })}\n`,
    );
  });
}

function openMcpSession(command, args, env = {}) {
  const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let nextId = 1;
  let stderr = '';
  let closed = false;
  const rejectAll = (err) => {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    pending.clear();
  };
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  child.stdin.on('error', (err) => { if (err?.code !== 'EPIPE') rejectAll(err); });
  child.on('error', rejectAll);
  child.on('close', (code, signal) => rejectAll(new Error(`MCP session closed (code=${code}, signal=${signal}): ${stderr}`)));
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.method === 'ping' && msg.id !== undefined) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
      return;
    }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(`RPC error ${msg.error.code}: ${msg.error.message}`));
    else p.resolve(msg.result);
  });
  const request = (method, params = {}) => new Promise((res, rej) => {
    if (closed) { rej(new Error(`MCP session already closed before ${method}`)); return; }
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); rej(new Error(`RPC timeout on ${method}: ${stderr}`)); }, 15_000);
    timer.unref?.();
    pending.set(id, { resolve: res, reject: rej, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const close = () => {
    closed = true;
    rejectAll(new Error('MCP session closed'));
    return stopChild(child, rl);
  };
  return request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'bench-probe', version: '1.0.0' },
  }).then(() => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    return { request, close };
  }, async (err) => {
    await close();
    throw err;
  });
}

function extractToolText(result, label) {
  if (result?.isError) throw new Error(`${label} returned isError=true: ${result?.content?.[0]?.text ?? ''}`);
  const text = result?.content?.[0]?.text;
  if (typeof text !== 'string') throw new Error(`${label} returned non-text content`);
  return text;
}

function assertExpectedPrSummary(rows, label) {
  const nums = Array.isArray(rows) ? rows.map((r) => r?.number).sort((a, b) => a - b) : [];
  if (nums.join(',') !== '101,103,105,107,109') {
    throw new Error(`${label}: unexpected PR summary [${nums.join(',')}]`);
  }
}

async function measurePart(texts) {
  const bytes = texts.reduce((acc, t) => acc + byteLen(t), 0);
  const chars = texts.reduce((acc, t) => acc + t.length, 0);
  let tokens = 0;
  if (TOKEN_PROVIDER) {
    for (const t of texts) {
      if (t) tokens += await countProviderTokens(t);
    }
  } else {
    tokens = estTokens(chars);
  }
  return { bytes, chars, tokens };
}

async function measureTypedComparison(dir, outDir) {
  const untypedCfg = join(dir, 'search-untyped.mcp.json');
  const typedCfg = join(dir, 'search-typed.mcp.json');
  writeFileSync(untypedCfg, JSON.stringify({ mcpServers: { search: { command: process.execPath, args: [SEARCH_CATALOG_SERVER, '200'] } } }), 'utf8');
  writeFileSync(typedCfg, JSON.stringify({ mcpServers: { search: { command: process.execPath, args: [SEARCH_CATALOG_SERVER, '200', '--typed'] } } }), 'utf8');
  const batchCode = 'const list = await tools.mcp.search.list_pull_requests({ repo: "acme/app", state: "open" }); const details = await mapBounded(list.items, 4, (pr, _i, signal) => tools.mcp.search.get_pull_request({ repo: "acme/app", number: pr.number }, { signal })); return details.filter((pr) => pr.checksPassed === true).map(({ number, title, filesCount }) => ({ number, title, filesCount }));';
  const probeCode = 'const list = await tools.mcp.search.list_pull_requests({ repo: "acme/app", state: "open" }); const arr = Array.isArray(list) ? list : (Object.values(list).find(Array.isArray) ?? []); const sample = arr[0] ? await tools.mcp.search.get_pull_request({ repo: "acme/app", number: arr[0].number }) : null; return { listKeys: Object.keys(list), firstItem: arr[0] ?? null, sampleDetail: sample };';

  const makeRow = async (mode, schemaText, discoveryTexts, execTexts, calls) => {
    const schema = await measurePart([schemaText]);
    const discovery = await measurePart(discoveryTexts);
    const exec = await measurePart(execTexts);
    const totalBytes = schema.bytes + discovery.bytes + exec.bytes;
    const totalChars = schema.chars + discovery.chars + exec.chars;
    const totalTokens = TOKEN_PROVIDER ? schema.tokens + discovery.tokens + exec.tokens : estTokens(totalChars);
    return { mode, schema, discovery, exec, total: { bytes: totalBytes, chars: totalChars, tokens: totalTokens }, calls };
  };

  const runPlain = async (mode, args) => {
    const s = await openMcpSession(process.execPath, args);
    try {
      const listed = await s.request('tools/list');
      if (!Array.isArray(listed?.tools)) throw new Error(`${mode}: tools/list returned non-array result`);
      const schemaText = JSON.stringify(listed.tools);
      const listText = extractToolText(await s.request('tools/call', { name: 'list_pull_requests', arguments: { repo: 'acme/app', state: 'open' } }), `${mode} list`);
      const execTexts = [listText];
      const passing = [];
      for (const item of JSON.parse(listText).items) {
        const detailText = extractToolText(await s.request('tools/call', { name: 'get_pull_request', arguments: { repo: 'acme/app', number: item.number } }), `${mode} get ${item.number}`);
        execTexts.push(detailText);
        const detail = JSON.parse(detailText);
        if (detail.checksPassed === true) passing.push({ number: detail.number, title: detail.title, filesCount: detail.filesCount });
      }
      assertExpectedPrSummary(passing, mode);
      return await makeRow(mode, schemaText, [], execTexts, `${execTexts.length} direct`);
    } finally {
      await s.close();
    }
  };

  const runCodeMode = async (mode, cfgPath, isTyped) => {
    const s = await openMcpSession(process.execPath, [RUNNER, '--serve-mcp', '--catalog-limit', '0', '--mcp-config', cfgPath], cleanBenchEnv(outDir));
    try {
      const listed = await s.request('tools/list');
      if (!Array.isArray(listed?.tools)) throw new Error(`${mode}: tools/list returned non-array result`);
      const schemaText = JSON.stringify(listed.tools);
      const searchText = extractToolText(await s.request('tools/call', { name: 'search_tools', arguments: { query: 'github pull request' } }), `${mode} search`);
      const descListText = extractToolText(await s.request('tools/call', { name: 'describe_tool', arguments: { name: 'mcp.search.list_pull_requests' } }), `${mode} describe list`);
      const descGetText = extractToolText(await s.request('tools/call', { name: 'describe_tool', arguments: { name: 'mcp.search.get_pull_request' } }), `${mode} describe get`);
      const listSig = JSON.parse(descListText).signature;
      const getSig = JSON.parse(descGetText).signature;
      if (isTyped) {
        if (!listSig.includes('items:') || listSig.endsWith(': unknown')) throw new Error(`${mode}: expected typed list signature, got ${listSig}`);
        if (!getSig.includes('checksPassed: boolean') || !getSig.includes('filesCount: number')) throw new Error(`${mode}: expected typed get signature, got ${getSig}`);
      } else if (!listSig.endsWith(': unknown') || !getSig.endsWith(': unknown')) {
        throw new Error(`${mode}: expected untyped signatures, got ${listSig} | ${getSig}`);
      }
      const execTexts = [];
      if (!isTyped) {
        const probeText = extractToolText(await s.request('tools/call', { name: 'run_code', arguments: { code: probeCode } }), `${mode} probe`);
        if (!JSON.parse(probeText).ok) throw new Error(`${mode}: probe failed`);
        execTexts.push(probeText);
      }
      const batchText = extractToolText(await s.request('tools/call', { name: 'run_code', arguments: { code: batchCode } }), `${mode} batch`);
      const batchEnv = JSON.parse(batchText);
      if (!batchEnv.ok) throw new Error(`${mode}: batch failed`);
      assertExpectedPrSummary(batchEnv.result, mode);
      execTexts.push(batchText);
      return await makeRow(mode, schemaText, [searchText, descListText, descGetText], execTexts, `3 discovery + ${execTexts.length} run_code`);
    } finally {
      await s.close();
    }
  };

  return [
    await runPlain('Plain MCP (200 tools, untyped)', [SEARCH_CATALOG_SERVER, '200']),
    await runPlain('Plain MCP (200 tools, with outputSchema)', [SEARCH_CATALOG_SERVER, '200', '--typed']),
    await runCodeMode('mcp-code-mode untyped (--catalog-limit 0, : unknown)', untypedCfg, false),
    await runCodeMode('mcp-code-mode typed (--catalog-limit 0, B1 outputSchema -> TS)', typedCfg, true),
  ];
}

async function measureStarCases(dir, outDir, mcpConfigPath) {
  // 7a. Warm --serve-mcp parallel fan-out latency (10x 40 ms slow MCP ops)
  const bridgeFanout = createMcpBridge({ mock: { command: process.execPath, args: [MOCK_SERVER] } });
  let directFanoutMs = 0;
  let directFanoutChars = 0;
  let directFanoutBytes = 0;
  try {
    // Warm up upstream spawn before timing sequential vs parallel fan-out
    await bridgeFanout.namespace.mock.slow_op({ ms: 1 });
    const tSeq = performance.now();
    for (let i = 0; i < 10; i++) {
      const r = await bridgeFanout.namespace.mock.slow_op({ ms: 40 });
      const s = JSON.stringify(r);
      directFanoutChars += s.length;
      directFanoutBytes += byteLen(s);
    }
    directFanoutMs = Math.round(performance.now() - tSeq);
  } finally {
    await bridgeFanout.closeAll();
  }

  let cmFanoutMs = 0;
  let cmFanoutChars = 0;
  let cmFanoutBytes = 0;
  const fanoutSession = await openMcpSession(
    process.execPath,
    [RUNNER, '--serve-mcp', '--catalog-limit', '0', '--mcp-config', mcpConfigPath],
    cleanBenchEnv(outDir),
  );
  try {
    // Warm up upstream mock server inside --serve-mcp once
    extractToolText(
      await fanoutSession.request('tools/call', {
        name: 'run_code',
        arguments: { code: 'return await tools.mcp.mock.slow_op({ ms: 1 });' },
      }),
      'star-7a-warmup',
    );
    const tPar = performance.now();
    const res = extractToolText(
      await fanoutSession.request('tools/call', {
        name: 'run_code',
        arguments: {
          code: 'const rows = await mapBounded(args.delays, 10, (ms, _i, signal) => tools.mcp.mock.slow_op({ ms }, { signal })); return { done: rows.length };',
          args: { delays: Array(10).fill(40) },
        },
      }),
      'star-7a-fanout',
    );
    cmFanoutMs = Math.round(performance.now() - tPar);
    cmFanoutChars = res.length;
    cmFanoutBytes = byteLen(res);
  } finally {
    await fanoutSession.close();
  }

  // 7b. --compact token/char savings on a 5-PR gh-style CLI batch (offline deterministic mock gh)
  const mockGhScript = join(dir, 'mock-gh.mjs');
  writeFileSync(
    mockGhScript,
    `const prNum = Number(process.argv[3] || 101);
const payload = {
  number: prNum,
  title: 'feat(core): batch PR #' + prNum + ' hardening and docs',
  state: 'OPEN',
  isDraft: false,
  mergeable: 'MERGEABLE',
  reviewDecision: prNum % 2 === 1 ? 'APPROVED' : 'REVIEW_REQUIRED',
  headRefName: 'feat/pr-' + prNum,
  baseRefName: 'main',
  url: 'https://github.com/acme/mcp-code-mode/pull/' + prNum,
  statusCheckRollup: [
    { name: 'test (ubuntu-latest, 20)', status: 'COMPLETED', conclusion: 'SUCCESS' },
    { name: 'test (windows-latest, 24)', status: 'COMPLETED', conclusion: 'SUCCESS' },
    { name: 'pack-hygiene', status: 'COMPLETED', conclusion: 'SUCCESS' },
  ],
  reviews: [
    { author: { login: 'maintainer' }, state: 'COMMENTED', body: 'Looks clean overall; please keep the spill contract lossless and add a targeted regression test for edge cases.' },
  ],
  comments: [
    { author: { login: 'ci-bot' }, body: 'Build matrix passed across Node 20/22/24. Tarball size verified under 350 kB with zero runtime dependencies.' },
    { author: { login: 'reviewer' }, body: 'Verified locally on Windows and Linux. Ready to merge after final compact envelope check.' },
  ],
};
process.stdout.write(JSON.stringify(payload, null, 2));
`,
    'utf8',
  );
  const mockGhManifest = join(dir, 'mock-gh.manifest.json');
  writeFileSync(
    mockGhManifest,
    JSON.stringify({
      tools: {
        'gh.prView': {
          cmd: process.execPath,
          args: [mockGhScript, 'pr', '{{number}}'],
          parse: 'json',
          annotations: { readOnlyHint: true },
        },
      },
    }),
    'utf8',
  );

  const prIds = [101, 102, 103, 104, 105];
  const tGhDirect = performance.now();
  let ghDirectChars = 0;
  let ghDirectBytes = 0;
  for (const n of prIds) {
    const { stdout } = await execFileAsync(process.execPath, [mockGhScript, 'pr', String(n)]);
    ghDirectChars += stdout.length;
    ghDirectBytes += byteLen(stdout);
  }
  const ghDirectMs = Math.round(performance.now() - tGhDirect);

  const ghBatchCode = 'const prs = await mapBounded(args.prs, 5, (number, _i, signal) => tools.gh.prView({ number: String(number) }, { signal })); return prs.map(({ number, title, reviewDecision, mergeable }) => ({ number, title, reviewDecision, mergeable }));';
  const ghFull = await runRunner(
    ['--manifest', mockGhManifest, '--full', '-e', ghBatchCode, JSON.stringify({ prs: prIds })],
    outDir,
  );
  const ghCompact = await runRunner(
    ['--manifest', mockGhManifest, '--compact', '-e', ghBatchCode, JSON.stringify({ prs: prIds })],
    outDir,
  );

  // 7c. read_spill targeted search cost vs 10 individual MCP calls (~40 KB payload)
  const bridgeSpill = createMcpBridge({ mock: { command: process.execPath, args: [MOCK_SERVER] } });
  const tSpillDirect = performance.now();
  let spillDirectChars = 0;
  let spillDirectBytes = 0;
  try {
    for (let id = 1; id <= 10; id++) {
      const r = await bridgeSpill.namespace.mock.echo_item({ id, tag: id === 7 ? 'needle-incident' : 'normal', padBytes: 4096 });
      const s = JSON.stringify(r);
      spillDirectChars += s.length;
      spillDirectBytes += byteLen(s);
    }
  } finally {
    await bridgeSpill.closeAll();
  }
  const spillDirectMs = Math.round(performance.now() - tSpillDirect);

  const spillOutDir = join(dir, 'star-spill');
  const spillSession = await openMcpSession(
    process.execPath,
    [RUNNER, '--serve-mcp', '--catalog-limit', '0', '--always-spill', '--spill-dir', spillOutDir, '--mcp-config', mcpConfigPath],
    cleanBenchEnv(spillOutDir, { CODEMODE_MAX_OUTPUT_CHARS: '2000' }),
  );
  let cmSpillMs = 0;
  let cmSpillChars = 0;
  let cmSpillBytes = 0;
  try {
    const tSpillCm = performance.now();
    const runText = extractToolText(
      await spillSession.request('tools/call', {
        name: 'run_code',
        arguments: {
          code: 'const rows = await mapBounded(args.ids, 5, (id, _i, signal) => tools.mcp.mock.echo_item({ id, tag: id === 7 ? "needle-incident" : "normal", padBytes: 4096 }, { signal })); return { count: rows.length, rows };',
          args: { ids: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] },
        },
      }),
      'star-7c-run',
    );
    const parsedRun = JSON.parse(runText);
    const spillPath = parsedRun?.spill?.path;
    if (!spillPath) throw new Error('star-7c: expected spill.path on --always-spill run_code response');
    const grepText = extractToolText(
      await spillSession.request('tools/call', {
        name: 'read_spill',
        arguments: { path: spillPath, query: 'needle-incident', contextChars: 40 },
      }),
      'star-7c-read-spill',
    );
    cmSpillMs = Math.round(performance.now() - tSpillCm);
    cmSpillChars = runText.length + grepText.length;
    cmSpillBytes = byteLen(runText) + byteLen(grepText);
  } finally {
    await spillSession.close();
  }

  // 7d. Noisy node --test triage (~60 KB raw output -> compact summary + lossless spill.save artifact)
  const mockNoisyTestScript = join(dir, 'mock-noisy-test.mjs');
  writeFileSync(
    mockNoisyTestScript,
    `const lines = [];
for (let i = 1; i <= 740; i++) {
  const id = String(i).padStart(3, '0');
  lines.push('  ✔ test/suite-' + String((i % 24) + 1).padStart(2, '0') + '.test.mjs > verifies bounded envelope invariant #' + id + ' (1.24ms)');
}
lines.push('  ✖ test/auth-session.test.mjs > rejects expired bearer token (4.12ms)');
lines.push('    AssertionError [ERR_ASSERTION]: Expected status 401, got 200');
lines.push('      at TestContext.<anonymous> (test/auth-session.test.mjs:88:12)');
lines.push('  ✖ test/quota-guard.test.mjs > blocks excess upstream bytes before dispatch (2.85ms)');
lines.push('    AssertionError [ERR_ASSERTION]: Expected QUOTA_UPSTREAM_BYTES error');
lines.push('      at TestContext.<anonymous> (test/quota-guard.test.mjs:142:10)');
lines.push('ℹ tests 742');
lines.push('ℹ suites 24');
lines.push('ℹ pass 740');
lines.push('ℹ fail 2');
lines.push('ℹ cancelled 0');
lines.push('ℹ skipped 0');
process.stdout.write(lines.join('\\n') + '\\n');
process.exitCode = 1;
`,
    'utf8',
  );

  const tTestDirect = performance.now();
  let testDirectStdout = '';
  try {
    const res = await execFileAsync(process.execPath, [mockNoisyTestScript], { maxBuffer: 5 * 1024 * 1024 });
    testDirectStdout = res.stdout;
  } catch (err) {
    testDirectStdout = String(err.stdout ?? '');
  }
  const testDirectMs = Math.round(performance.now() - tTestDirect);
  const testDirectChars = testDirectStdout.length;
  const testDirectBytes = byteLen(testDirectStdout);

  const triageCode = `
    const { spawnSync } = await import('node:child_process');
    const r = spawnSync(process.execPath, [args.script], { encoding: 'utf8', maxBuffer: 5 * 1024 * 1024 });
    const rawLog = (r.stdout || '') + (r.stderr || '');
    const pick = (re) => { const m = rawLog.match(re); return m ? Number(m[1]) : 0; };
    const failingTests = rawLog.split(/\\r?\\n/).filter((l) => l.includes('✖')).map((l) => l.trim());
    // The raw log goes to disk; only the structured summary and its path travel back.
    const saved = spill.save(rawLog, 'test-output');
    const trace = spill.grep({ path: saved.path, pattern: 'auth-session\\\\.test\\\\.mjs:\\\\d+:\\\\d+' });
    return {
      exitCode: r.status ?? 1,
      pass: pick(/ℹ pass (\\d+)/),
      fail: pick(/ℹ fail (\\d+)/),
      skipped: pick(/ℹ skipped (\\d+)/),
      failingTests,
      firstTrace: trace.matches[0]?.match ?? null,
      rawLogSpill: saved.path,
      rawLogChars: saved.chars,
    };
  `;
  const testTriageOutDir = join(dir, 'star-triage');
  // Real defaults: no CODEMODE_MAX_OUTPUT_CHARS override and no --always-spill.
  const testTriage = await runRunner(
    ['--compact', '--spill-dir', testTriageOutDir, '-e', triageCode, JSON.stringify({ script: mockNoisyTestScript })],
    testTriageOutDir,
  );
  const parsedTriage = JSON.parse(testTriage.stdout);
  const triageResult = parsedTriage?.result;
  if (!triageResult || parsedTriage.resultHead !== undefined) {
    throw new Error('star-7d: expected a structured result (not a truncated resultHead) with default limits');
  }
  if (triageResult.failingTests?.length !== 2 || triageResult.fail !== 2 || triageResult.pass !== 740) {
    throw new Error(`star-7d: summary lost data: ${JSON.stringify(triageResult).slice(0, 300)}`);
  }
  if (triageResult.firstTrace !== 'auth-session.test.mjs:88:12') {
    throw new Error(`star-7d: spill.grep did not find the real stack trace (got ${triageResult.firstTrace})`);
  }
  const savedRawLog = JSON.parse(readFileSync(triageResult.rawLogSpill, 'utf8')).payload;
  if (savedRawLog !== testDirectStdout) {
    throw new Error('star-7d: expected the spill.save artifact to hold the full noisy test log byte-for-byte');
  }

  const fanoutSpeedup = cmFanoutMs > 0 ? (directFanoutMs / cmFanoutMs).toFixed(1) : 'n/a';
  const ghVsRawPct = ghDirectChars > 0 ? ((1 - ghCompact.chars / ghDirectChars) * 100).toFixed(1) : '0.0';
  const ghCompactVsFullPct = ghFull.chars > 0 ? ((1 - ghCompact.chars / ghFull.chars) * 100).toFixed(1) : '0.0';
  const spillSavingsPct = spillDirectChars > 0 ? ((1 - cmSpillChars / spillDirectChars) * 100).toFixed(1) : '0.0';
  const triageSavingsPct = testDirectChars > 0 ? ((1 - testTriage.chars / testDirectChars) * 100).toFixed(1) : '0.0';

  return [
    {
      scenario: '7a. Warm fan-out latency (10x 40 ms slow MCP ops)',
      baseline: `10 turns · ${directFanoutMs} ms · ${fmtSize(directFanoutBytes, estTokens(directFanoutChars))}`,
      codemode: `1 turn · ${cmFanoutMs} ms · ${fmtSize(cmFanoutBytes, estTokens(cmFanoutChars))}`,
      winner: `mcp-code-mode (${fanoutSpeedup}x faster wall-clock, 10x fewer turns)`,
    },
    {
      scenario: '7b. --compact on 5-PR gh/CLI batch',
      baseline: `5 CLI calls · ${ghDirectMs} ms · ${fmtSize(ghDirectBytes, estTokens(ghDirectChars))} (vs --full: ${fmtSize(ghFull.bytes, estTokens(ghFull.chars))})`,
      codemode: `1 turn · ${ghCompact.ms} ms · ${fmtSize(ghCompact.bytes, estTokens(ghCompact.chars))}`,
      winner: `mcp-code-mode (-${ghVsRawPct}% vs raw gh CLI; -${ghCompactVsFullPct}% --compact vs --full)`,
    },
    {
      scenario: '7c. read_spill search vs 10 MCP calls (~40 KB)',
      baseline: `10 MCP calls · ${spillDirectMs} ms · ${fmtSize(spillDirectBytes, estTokens(spillDirectChars))}`,
      codemode: `2 MCP calls (run_code + read_spill) · ${cmSpillMs} ms · ${fmtSize(cmSpillBytes, estTokens(cmSpillChars))}`,
      winner: `mcp-code-mode (-${spillSavingsPct}% wire tok via lossless disk spill + grep)`,
    },
    {
      scenario: '7d. Noisy node --test triage (~60 KB -> compact + spill)',
      baseline: `raw stdout · ${testDirectMs} ms · ${fmtSize(testDirectBytes, estTokens(testDirectChars))}`,
      codemode: `1 turn · ${testTriage.ms} ms · ${fmtSize(testTriage.bytes, estTokens(testTriage.chars))}`,
      winner: `mcp-code-mode (-${triageSavingsPct}% context tok/turn, lossless spill.save artifact)`,
    },
  ];
}

async function main() {
  const tBenchStart = performance.now();
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-bench-'));
  const outDir = join(dir, 'out');
  const mcpConfigPath = join(dir, 'mcp.json');
  const realCatalogConfigPath = join(dir, 'real-catalog.mcp.json');
  const midCatalogConfigPath = join(dir, 'mid-catalog.mcp.json');
  const bigCatalogConfigPath = join(dir, 'big-catalog.mcp.json');
  writeFileSync(
    mcpConfigPath,
    JSON.stringify({ mcpServers: { mock: { command: process.execPath, args: [MOCK_SERVER] } } }),
    'utf8',
  );
  writeFileSync(
    realCatalogConfigPath,
    JSON.stringify({ mcpServers: { prod: { command: process.execPath, args: [REAL_CATALOG_SERVER] } } }),
    'utf8',
  );
  writeFileSync(
    midCatalogConfigPath,
    JSON.stringify({ mcpServers: { mid: { command: process.execPath, args: [BIG_CATALOG_SERVER, '20'] } } }),
    'utf8',
  );
  writeFileSync(
    bigCatalogConfigPath,
    JSON.stringify({ mcpServers: { big: { command: process.execPath, args: [BIG_CATALOG_SERVER, '120'] } } }),
    'utf8',
  );

  try {
    // Scenarios 1a/1b: Real-world GitHub (28) + Filesystem (14) = 42 authentic MCP tool schemas
    // (1a: --catalog-limit 0; 1b: default 6000 budget)
    const directRealCatalog = await measureToolsListWire(process.execPath, [REAL_CATALOG_SERVER]);
    const lazyRealCatalog = await measureToolsListWire(
      process.execPath,
      [RUNNER, '--serve-mcp', '--catalog-limit', '0', '--mcp-config', realCatalogConfigPath],
      cleanBenchEnv(outDir),
    );
    const wrappedRealCatalog = await measureToolsListWire(
      process.execPath,
      [RUNNER, '--serve-mcp', '--mcp-config', realCatalogConfigPath],
      cleanBenchEnv(outDir),
    );
    if (TOKEN_PROVIDER) {
      directRealCatalog.tokens = await countProviderTokens(directRealCatalog.wireJson);
      lazyRealCatalog.tokens = await countProviderTokens(lazyRealCatalog.wireJson);
      wrappedRealCatalog.tokens = await countProviderTokens(wrappedRealCatalog.wireJson);
    }

    // Scenarios 1c/1d: Synthetic 120-tool stress test (1c: --catalog-limit 0; 1d: --serve-mcp default 6000)
    const directCatalog = await measureToolsListWire(process.execPath, [BIG_CATALOG_SERVER, '120']);
    const wrappedCatalog = await measureToolsListWire(
      process.execPath,
      [RUNNER, '--serve-mcp', '--mcp-config', bigCatalogConfigPath],
      cleanBenchEnv(outDir),
    );
    const lazyBigCatalog = await measureToolsListWire(
      process.execPath,
      [RUNNER, '--serve-mcp', '--catalog-limit', '0', '--mcp-config', bigCatalogConfigPath],
      cleanBenchEnv(outDir),
    );
    if (TOKEN_PROVIDER) {
      directCatalog.tokens = await countProviderTokens(directCatalog.wireJson);
      wrappedCatalog.tokens = await countProviderTokens(wrappedCatalog.wireJson);
      lazyBigCatalog.tokens = await countProviderTokens(lazyBigCatalog.wireJson);
    }

    // Scenario 1e: 20-tool catalog (1-2 typical MCP servers) with --catalog-limit 0
    const directMidCatalog = await measureToolsListWire(process.execPath, [BIG_CATALOG_SERVER, '20']);
    const lazyMidCatalog = await measureToolsListWire(
      process.execPath,
      [RUNNER, '--serve-mcp', '--catalog-limit', '0', '--mcp-config', midCatalogConfigPath],
      cleanBenchEnv(outDir),
    );
    if (TOKEN_PROVIDER) {
      directMidCatalog.tokens = await countProviderTokens(directMidCatalog.wireJson);
      lazyMidCatalog.tokens = await countProviderTokens(lazyMidCatalog.wireJson);
    }

    const realBreakEven = breakEvenTools(lazyRealCatalog.tokens, directRealCatalog.tokens, directRealCatalog.count);
    const synthBreakEven = breakEvenTools(lazyMidCatalog.tokens, directMidCatalog.tokens, directMidCatalog.count);
    const breakEvenNote = realBreakEven !== null && synthBreakEven !== null
      ? `break-even ~${synthBreakEven} synthetic / ~${realBreakEven} real tools`
      : '';

    // Scenario 2 (output row 2): 10 realistic ~4 KB MCP payloads (e.g. GitHub issues/PRs) + filter/project
    const bridgeLarge = createMcpBridge({ mock: { command: process.execPath, args: [MOCK_SERVER] } });
    const tLargeDirect = performance.now();
    let directCharsLarge = 0;
    let directBytesLarge = 0;
    for (let id = 1; id <= 10; id++) {
      const r = await bridgeLarge.namespace.mock.echo_item({
        id,
        tag: id % 2 === 0 ? 'b' : 'a',
        padBytes: 4096,
      });
      const s = JSON.stringify(r);
      directCharsLarge += s.length;
      directBytesLarge += byteLen(s);
    }
    const directMsLarge = Math.round(performance.now() - tLargeDirect);
    await bridgeLarge.closeAll();

    const cmLarge = await runRunner(
      [
        '--mcp-config',
        mcpConfigPath,
        '-e',
        'const rows = await mapBounded(args.ids, 4, (id, _i, signal) => tools.mcp.mock.echo_item({ id, tag: id % 2 === 0 ? "b" : "a", padBytes: 4096 }, { signal })); return rows.filter((r) => r.tag === "b").map(({ echoed, tag }) => ({ id: echoed, tag }));',
        JSON.stringify({ ids: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }),
      ],
      outDir,
    );

    // Scenario 3 (output row 3): Fan-out 6 concurrent slow ops (40ms each)
    const bridge2 = createMcpBridge({ mock: { command: process.execPath, args: [MOCK_SERVER] } });
    const t2Direct = performance.now();
    let directChars2 = 0;
    let directBytes2 = 0;
    for (let i = 0; i < 6; i++) {
      const r = await bridge2.namespace.mock.slow_op({ ms: 40 });
      const s = JSON.stringify(r);
      directChars2 += s.length;
      directBytes2 += byteLen(s);
    }
    const directMs2 = Math.round(performance.now() - t2Direct);
    await bridge2.closeAll();

    const cm2 = await runRunner(
      [
        '--mcp-config',
        mcpConfigPath,
        '-e',
        'const rows = await mapBounded(args.n, 6, (ms, _i, signal) => tools.mcp.mock.slow_op({ ms }, { signal })); return { done: rows.length };',
        JSON.stringify({ n: [40, 40, 40, 40, 40, 40] }),
      ],
      outDir,
    );

    // Scenario 4 (output row 4): 10 sequential small MCP calls + filter/aggregate
    const bridge1 = createMcpBridge({ mock: { command: process.execPath, args: [MOCK_SERVER] } });
    const t1Direct = performance.now();
    let directChars1 = 0;
    let directBytes1 = 0;
    for (let id = 1; id <= 10; id++) {
      const r = await bridge1.namespace.mock.echo_item({ id, tag: id % 2 === 0 ? 'b' : 'a' });
      const s = JSON.stringify(r);
      directChars1 += s.length;
      directBytes1 += byteLen(s);
    }
    const directMs1 = Math.round(performance.now() - t1Direct);
    await bridge1.closeAll();

    const cm1 = await runRunner(
      [
        '--mcp-config',
        mcpConfigPath,
        '-e',
        'const rows = await mapBounded(args.ids, 4, (id, _i, signal) => tools.mcp.mock.echo_item({ id, tag: id % 2 === 0 ? "b" : "a" }, { signal })); return { total: rows.length, bCount: rows.filter((r) => r.tag === "b").length };',
        JSON.stringify({ ids: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }),
      ],
      outDir,
    );

    // Scenario 5 (output row 5): Single simple 1-step call (honest case where direct wins)
    const bridge3 = createMcpBridge({ mock: { command: process.execPath, args: [MOCK_SERVER] } });
    const t3Direct = performance.now();
    const r3 = await bridge3.namespace.mock.echo_item({ id: 1, tag: 'a' });
    const directMs3 = Math.round(performance.now() - t3Direct);
    const s3 = JSON.stringify(r3);
    const directChars3 = s3.length;
    const directBytes3 = byteLen(s3);
    await bridge3.closeAll();

    const cm3 = await runRunner(
      ['--mcp-config', mcpConfigPath, '-e', 'return await tools.mcp.mock.echo_item({ id: 1, tag: "a" });'],
      outDir,
    );

    const typedResults = await measureTypedComparison(dir, outDir);
    const starRows = await measureStarCases(dir, outDir, mcpConfigPath);
    const totalElapsedSec = ((performance.now() - tBenchStart) / 1000).toFixed(1);

    const tokPrefix = TOKEN_PROVIDER ? '' : '~';
    const tokMode = TOKEN_PROVIDER ? `1a-1e & 6: ${TOKEN_PROVIDER} count_tokens; 2-5: est. chars/4` : 'est. chars/4';
    const payloadSavingsPct =
      directCharsLarge > 0 ? ((1 - cmLarge.chars / directCharsLarge) * 100).toFixed(1) : '0.0';
    const rows = [
      {
        scenario: '1a. Real GitHub+FS MCP (42 tools, --catalog-limit 0)',
        direct: `${directRealCatalog.count} tools · ${fmtSize(directRealCatalog.bytes, directRealCatalog.tokens, tokPrefix)}`,
        codemode: `${lazyRealCatalog.count} tools · ${fmtSize(lazyRealCatalog.bytes, lazyRealCatalog.tokens, tokPrefix)}`,
        winner: formatSchemaWinner(directRealCatalog.tokens, lazyRealCatalog.tokens, 'real-schema tok, 0 upstream spawn'),
      },
      {
        scenario: '1b. Real GitHub+FS MCP (42 tools, default 6000)',
        direct: `${directRealCatalog.count} tools · ${fmtSize(directRealCatalog.bytes, directRealCatalog.tokens, tokPrefix)}`,
        codemode: `${wrappedRealCatalog.count} tools · ${fmtSize(wrappedRealCatalog.bytes, wrappedRealCatalog.tokens, tokPrefix)}`,
        winner: formatSchemaWinner(directRealCatalog.tokens, wrappedRealCatalog.tokens, 'real-schema tok every turn'),
      },
      {
        scenario: '1c. 120-tool synthetic catalog (--catalog-limit 0)',
        direct: `${directCatalog.count} tools · ${fmtSize(directCatalog.bytes, directCatalog.tokens, tokPrefix)}`,
        codemode: `${lazyBigCatalog.count} tools · ${fmtSize(lazyBigCatalog.bytes, lazyBigCatalog.tokens, tokPrefix)}`,
        winner: formatSchemaWinner(directCatalog.tokens, lazyBigCatalog.tokens, 'tool-schema tok, 0 upstream spawn'),
      },
      {
        scenario: '1d. 120-tool synthetic catalog (default 6000)',
        direct: `${directCatalog.count} tools · ${fmtSize(directCatalog.bytes, directCatalog.tokens, tokPrefix)}`,
        codemode: `${wrappedCatalog.count} tools · ${fmtSize(wrappedCatalog.bytes, wrappedCatalog.tokens, tokPrefix)}`,
        winner: formatSchemaWinner(directCatalog.tokens, wrappedCatalog.tokens, 'tool-schema tok every turn'),
      },
      {
        scenario: '1e. 20-tool synthetic catalog (--catalog-limit 0)',
        direct: `${directMidCatalog.count} tools · ${fmtSize(directMidCatalog.bytes, directMidCatalog.tokens, tokPrefix)}`,
        codemode: `${lazyMidCatalog.count} tools · ${fmtSize(lazyMidCatalog.bytes, lazyMidCatalog.tokens, tokPrefix)}`,
        winner: formatSchemaWinner(directMidCatalog.tokens, lazyMidCatalog.tokens, 'tool-schema tok', breakEvenNote),
      },
      {
        scenario: '2. 10x ~4 KB MCP payloads + filter',
        direct: `10 turns · ${directMsLarge} ms · ${fmtSize(directBytesLarge, estTokens(directCharsLarge))}`,
        codemode: `1 turn · ${cmLarge.ms} ms · ${fmtSize(cmLarge.bytes, estTokens(cmLarge.chars))}`,
        winner: `mcp-code-mode (-${payloadSavingsPct}% payload tok, 10x fewer turns)`,
      },
      {
        scenario: '3. 6x concurrent slow MCP ops (40 ms)',
        direct: `6 turns · ${directMs2} ms · ${fmtSize(directBytes2, estTokens(directChars2))}`,
        codemode: `1 turn · ${cm2.ms} ms · ${fmtSize(cm2.bytes, estTokens(cm2.chars))}`,
        winner: 'mcp-code-mode (parallel + 6x fewer turns)',
      },
      {
        scenario: '4. 10x small MCP fetch + aggregate',
        direct: `10 turns · ${directMs1} ms · ${fmtSize(directBytes1, estTokens(directChars1))}`,
        codemode: `1 turn · ${cm1.ms} ms · ${fmtSize(cm1.bytes, estTokens(cm1.chars))}`,
        winner: 'mcp-code-mode (10x fewer turns; tiny payloads)',
      },
      {
        scenario: '5. Single 1-step MCP call',
        direct: `1 turn · ${directMs3} ms · ${fmtSize(directBytes3, estTokens(directChars3))}`,
        codemode: `1 turn · ${cm3.ms} ms · ${fmtSize(cm3.bytes, estTokens(cm3.chars))}`,
        winner: 'Direct call (lower overhead)',
      },
    ];

    const typedRows = typedResults.map((r) => ({
      mode: r.mode,
      schema: fmtSize(r.schema.bytes, r.schema.tokens, tokPrefix),
      discovery: r.discovery.bytes ? fmtSize(r.discovery.bytes, r.discovery.tokens, tokPrefix) : '0 B',
      exec: fmtSize(r.exec.bytes, r.exec.tokens, tokPrefix),
      total: fmtSize(r.total.bytes, r.total.tokens, tokPrefix),
      calls: r.calls,
    }));
    const [plainUntyped, plainTyped, cmUntyped, cmTyped] = typedResults;
    const discDelta = cmTyped.discovery.bytes - cmUntyped.discovery.bytes;
    const summaryLine = `Summary (1 pass): mcp-code-mode typed is ${fmtPct(plainUntyped.total.bytes, cmTyped.total.bytes)} vs Plain untyped (${fmtPct(plainUntyped.total.tokens, cmTyped.total.tokens)} ${tokPrefix}tok), ${fmtPct(plainTyped.total.bytes, cmTyped.total.bytes)} vs Plain with outputSchema (${fmtPct(plainTyped.total.tokens, cmTyped.total.tokens)} ${tokPrefix}tok), and ${fmtPct(cmUntyped.total.bytes, cmTyped.total.bytes)} vs mcp-code-mode untyped (${fmtPct(cmUntyped.exec.bytes, cmTyped.exec.bytes)} execution bytes, 1 fewer run_code call). Adding outputSchema to all 200 tools grew Plain tools/list by +${fmtKb(plainTyped.schema.bytes - plainUntyped.schema.bytes)}, mcp-code-mode --catalog-limit 0 tools/list by +${fmtKb(cmTyped.schema.bytes - cmUntyped.schema.bytes)} (${discDelta >= 0 ? '+' : ''}${discDelta} B in compact TS discovery).`;

    const runtime = process.versions.bun ? `Bun v${process.versions.bun}` : `Node ${process.version}`;
    const header = `mcp-code-mode v${PKG_VERSION} benchmark | ${runtime} | ${process.platform}/${process.arch} | tokens: ${tokMode} | ${new Date().toISOString().slice(0, 10)}`;
    console.log(header);
    if (AS_MARKDOWN) {
      console.log('');
      console.log('| Scenario | Direct MCP | `mcp-code-mode` | Winner |');
      console.log('| :--- | :---: | :---: | :--- |');
      for (const r of rows) {
        console.log(`| ${r.scenario} | ${r.direct} | ${r.codemode} | ${r.winner} |`);
      }
      console.log('');
      console.log('### 6. 200-tool catalog: Plain MCP vs `mcp-code-mode` untyped vs typed (`outputSchema` -> TS)');
      console.log('');
      console.log('| Mode | `tools/list` schema | Discovery calls | Execution results | Total (1 pass) | MCP calls |');
      console.log('| :--- | :---: | :---: | :---: | :---: | :---: |');
      for (const r of typedRows) {
        console.log(`| ${r.mode} | ${r.schema} | ${r.discovery} | ${r.exec} | ${r.total} | ${r.calls} |`);
      }
      console.log('');
      console.log(summaryLine);
      console.log('');
      console.log('### 7. Star Cases (Reproducible <= 30 s: Fan-Out Latency, `--compact` on `gh`/CLI, `read_spill`, Noisy Test Triage)');
      console.log('');
      console.log('| Scenario | Baseline (Direct MCP / Raw CLI) | `mcp-code-mode` | Result |');
      console.log('| :--- | :---: | :---: | :--- |');
      for (const r of starRows) {
        console.log(`| ${r.scenario} | ${r.baseline} | ${r.codemode} | ${r.winner} |`);
      }
      console.log('');
      console.log(`Total benchmark wall-clock: ${totalElapsedSec}s (offline, deterministic, <= 30s target).`);
    } else {
      console.table(rows);
      console.table(typedRows);
      console.log(summaryLine);
      console.table(starRows);
      console.log(`Total benchmark wall-clock: ${totalElapsedSec}s (offline, deterministic, <= 30s target).`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
