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
import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
const estTokens = (chars) => Math.ceil(chars / 4);
const AS_MARKDOWN = process.argv.includes('--markdown');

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

async function runRunner(args, outDir) {
  const t0 = performance.now();
  const { stdout } = await execFileAsync(process.execPath, [RUNNER, ...args], {
    env: cleanBenchEnv(outDir),
  });
  return { ms: Math.round(performance.now() - t0), chars: stdout.length, stdout };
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
        finish(null, { count: tools.length, chars, wireJson, tokens: estTokens(chars), ms });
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

async function main() {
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
    const realLazyReductionPct =
      directRealCatalog.tokens > 0 ? Math.round((1 - lazyRealCatalog.tokens / directRealCatalog.tokens) * 100) : 0;
    const realWrappedReductionPct =
      directRealCatalog.tokens > 0 ? Math.round((1 - wrappedRealCatalog.tokens / directRealCatalog.tokens) * 100) : 0;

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
    const catalogReductionPct =
      directCatalog.tokens > 0 ? Math.round((1 - wrappedCatalog.tokens / directCatalog.tokens) * 100) : 0;
    const lazyBigReductionPct =
      directCatalog.tokens > 0 ? Math.round((1 - lazyBigCatalog.tokens / directCatalog.tokens) * 100) : 0;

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
    const lazyMidReductionPct =
      directMidCatalog.tokens > 0 ? Math.round((1 - lazyMidCatalog.tokens / directMidCatalog.tokens) * 100) : 0;

    // Scenario 2 (output row 2): 10 realistic ~4 KB MCP payloads (e.g. GitHub issues/PRs) + filter/project
    const bridgeLarge = createMcpBridge({ mock: { command: process.execPath, args: [MOCK_SERVER] } });
    const tLargeDirect = performance.now();
    let directCharsLarge = 0;
    for (let id = 1; id <= 10; id++) {
      const r = await bridgeLarge.namespace.mock.echo_item({
        id,
        tag: id % 2 === 0 ? 'b' : 'a',
        padBytes: 4096,
      });
      directCharsLarge += JSON.stringify(r).length;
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
    for (let i = 0; i < 6; i++) {
      const r = await bridge2.namespace.mock.slow_op({ ms: 40 });
      directChars2 += JSON.stringify(r).length;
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
    for (let id = 1; id <= 10; id++) {
      const r = await bridge1.namespace.mock.echo_item({ id, tag: id % 2 === 0 ? 'b' : 'a' });
      directChars1 += JSON.stringify(r).length;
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
    const directChars3 = JSON.stringify(r3).length;
    await bridge3.closeAll();

    const cm3 = await runRunner(
      ['--mcp-config', mcpConfigPath, '-e', 'return await tools.mcp.mock.echo_item({ id: 1, tag: "a" });'],
      outDir,
    );

    const tokPrefix = TOKEN_PROVIDER ? '' : '~';
    const tokMode = TOKEN_PROVIDER ? `1a-1e: ${TOKEN_PROVIDER} count_tokens; 2-5: est. chars/4` : 'est. chars/4';
    const payloadSavingsPct =
      directCharsLarge > 0 ? ((1 - cmLarge.chars / directCharsLarge) * 100).toFixed(1) : '0.0';
    const rows = [
      {
        scenario: '1a. Real GitHub+FS MCP (42 tools, --catalog-limit 0)',
        direct: `${directRealCatalog.count} tools · ${tokPrefix}${directRealCatalog.tokens.toLocaleString('en-US')} tok (${(directRealCatalog.chars / 1024).toFixed(1)} KB)`,
        codemode: `${lazyRealCatalog.count} tools · ${tokPrefix}${lazyRealCatalog.tokens.toLocaleString('en-US')} tok (${(lazyRealCatalog.chars / 1024).toFixed(1)} KB)`,
        winner: `mcp-code-mode (-${realLazyReductionPct}% real-schema tok, 0 upstream spawn)`,
      },
      {
        scenario: '1b. Real GitHub+FS MCP (42 tools, default 6000)',
        direct: `${directRealCatalog.count} tools · ${tokPrefix}${directRealCatalog.tokens.toLocaleString('en-US')} tok (${(directRealCatalog.chars / 1024).toFixed(1)} KB)`,
        codemode: `${wrappedRealCatalog.count} tools · ${tokPrefix}${wrappedRealCatalog.tokens.toLocaleString('en-US')} tok`,
        winner: `mcp-code-mode (-${realWrappedReductionPct}% real-schema tok every turn)`,
      },
      {
        scenario: '1c. 120-tool synthetic catalog (--catalog-limit 0)',
        direct: `${directCatalog.count} tools · ${tokPrefix}${directCatalog.tokens.toLocaleString('en-US')} tok`,
        codemode: `${lazyBigCatalog.count} tools · ${tokPrefix}${lazyBigCatalog.tokens.toLocaleString('en-US')} tok`,
        winner: `mcp-code-mode (-${lazyBigReductionPct}% tool-schema tok, 0 upstream spawn)`,
      },
      {
        scenario: '1d. 120-tool synthetic catalog (default 6000)',
        direct: `${directCatalog.count} tools · ${tokPrefix}${directCatalog.tokens.toLocaleString('en-US')} tok`,
        codemode: `${wrappedCatalog.count} tools · ${tokPrefix}${wrappedCatalog.tokens.toLocaleString('en-US')} tok`,
        winner: `mcp-code-mode (-${catalogReductionPct}% tool-schema tok every turn)`,
      },
      {
        scenario: '1e. 20-tool synthetic catalog (--catalog-limit 0)',
        direct: `${directMidCatalog.count} tools · ${tokPrefix}${directMidCatalog.tokens.toLocaleString('en-US')} tok`,
        codemode: `${lazyMidCatalog.count} tools · ${tokPrefix}${lazyMidCatalog.tokens.toLocaleString('en-US')} tok`,
        winner: `mcp-code-mode (-${lazyMidReductionPct}% tool-schema tok; wins from ~9-10 tools)`,
      },
      {
        scenario: '2. 10x ~4 KB MCP payloads + filter',
        direct: `10 turns · ${directMsLarge} ms · ~${estTokens(directCharsLarge).toLocaleString('en-US')} tok`,
        codemode: `1 turn · ${cmLarge.ms} ms · ~${estTokens(cmLarge.chars)} tok`,
        winner: `mcp-code-mode (-${payloadSavingsPct}% payload tok, 10x fewer turns)`,
      },
      {
        scenario: '3. 6x concurrent slow MCP ops (40 ms)',
        direct: `6 turns · ${directMs2} ms · ~${estTokens(directChars2)} tok`,
        codemode: `1 turn · ${cm2.ms} ms · ~${estTokens(cm2.chars)} tok`,
        winner: 'mcp-code-mode (parallel + 6x fewer turns)',
      },
      {
        scenario: '4. 10x small MCP fetch + aggregate',
        direct: `10 turns · ${directMs1} ms · ~${estTokens(directChars1)} tok`,
        codemode: `1 turn · ${cm1.ms} ms · ~${estTokens(cm1.chars)} tok`,
        winner: 'mcp-code-mode (10x fewer turns; tiny payloads)',
      },
      {
        scenario: '5. Single 1-step MCP call',
        direct: `1 turn · ${directMs3} ms · ~${estTokens(directChars3)} tok`,
        codemode: `1 turn · ${cm3.ms} ms · ~${estTokens(cm3.chars)} tok`,
        winner: 'Direct call (lower overhead)',
      },
    ];

    const header = `mcp-code-mode benchmark | Node ${process.version} | ${process.platform}/${process.arch} | tokens: ${tokMode} | ${new Date().toISOString().slice(0, 10)}`;
    console.log(header);
    if (AS_MARKDOWN) {
      console.log('');
      console.log('| Scenario | Direct MCP | `mcp-code-mode` | Winner |');
      console.log('| :--- | :---: | :---: | :--- |');
      for (const r of rows) {
        console.log(`| ${r.scenario} | ${r.direct} | ${r.codemode} | ${r.winner} |`);
      }
    } else {
      console.table(rows);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
