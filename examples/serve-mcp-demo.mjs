#!/usr/bin/env node
// Self-contained demo of `mcp-code-mode --serve-mcp`:
//   1. Collapses an 80-tool upstream stdio MCP server into 5 tools (run_code, read_spill, list_tools, search_tools, describe_tool)
//   2. Batches 10x ~4 KB calls in 1 turn with mapBounded and filters in JS vs measured direct calls
//   3. Triggers lossless disk spill on an oversized payload and pages it with read_spill
//
// Run from a source clone:  npm run demo   (or: node examples/serve-mcp-demo.mjs)
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = resolve(HERE, '../src/run.mjs');
const estTokens = (chars) => Math.ceil(chars / 4);

// Minimal 80-tool stdio MCP server written to a temp file so this demo has zero external deps.
const MOCK_UPSTREAM_SRC = `
import { createInterface } from 'node:readline';
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const tools = [
  {
    name: 'get_issue',
    description: 'Fetch a GitHub-style issue payload (~4 KB body) by id',
    inputSchema: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] },
  },
  ...Array.from({ length: 79 }, (_, i) => ({
    name: 'repo_tool_' + (i + 1),
    description: 'Upstream repository operation #' + (i + 1) + ' with verbose schema metadata',
    inputSchema: { type: 'object', properties: { repo: { type: 'string' }, limit: { type: 'number' } } },
  })),
];
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'demo-upstream', version: '1.0.0' } } });
  } else if (req.method === 'ping') {
    send({ jsonrpc: '2.0', id: req.id, result: {} });
  } else if (req.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: req.id, result: { tools } });
  } else if (req.method === 'tools/call' && req.params?.name === 'get_issue') {
    const id = Number(req.params.arguments?.id ?? 1);
    const payload = {
      id,
      state: id % 2 === 0 ? 'open' : 'closed',
      title: 'Issue #' + id + ': optimize MCP context budget',
      body: 'Details for issue #' + id + '. ' + 'x'.repeat(3900),
    };
    send({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } });
  } else if (req.id !== undefined) {
    send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'method not found' } });
  }
});
`;

function startJsonRpc(command, args, env = {}) {
  const child = spawn(command, args, {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const pending = new Map();
  let nextId = 1;
  let stderr = '';
  let closed = false;

  const rejectAllPending = (err) => {
    for (const [id, entry] of pending.entries()) {
      pending.delete(id);
      entry.reject(err);
    }
  };

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const entry = pending.get(msg.id);
    if (entry) {
      pending.delete(msg.id);
      entry.resolve(msg);
    }
  });
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  child.stdin.on('error', (err) => {
    if (err?.code !== 'EPIPE') rejectAllPending(err);
  });
  child.on('error', (err) => rejectAllPending(err));
  child.on('close', (code, signal) => {
    closed = true;
    rejectAllPending(new Error(`RPC child exited early (code=${code}, signal=${signal}): ${stderr}`));
  });

  function call(method, params = {}) {
    if (closed) return Promise.reject(new Error(`RPC child already closed before ${method}`));
    const id = nextId++;
    return new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) rejectCall(new Error(`RPC timeout on ${method}: ${stderr}`));
      }, 15_000);
      timer.unref?.();
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          if (msg.error) {
            rejectCall(new Error(`RPC error on ${method} (${msg.error.code}): ${msg.error.message}`));
          } else {
            resolveCall(msg);
          }
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectCall(err);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  function notify(method, params = {}) {
    if (!closed) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    }
  }

  async function close(graceMs = 2000) {
    rl.close();
    if (closed || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolveExit) => child.once('close', resolveExit));
    try {
      child.stdin.end();
    } catch {
      // ignore if already closed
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

  return { call, notify, close };
}

function assertToolResult(res, label) {
  if (res.result?.isError) {
    throw new Error(`${label} returned tool error: ${res.result.content?.[0]?.text ?? 'unknown'}`);
  }
  const text = res.result?.content?.[0]?.text;
  if (typeof text !== 'string') {
    throw new Error(`${label} returned unexpected content: ${JSON.stringify(res.result)}`);
  }
  return text;
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-codemode-demo-'));
  const upstreamPath = join(dir, 'upstream.mjs');
  const mcpConfigPath = join(dir, 'upstreams.json');
  const outDir = join(dir, 'spill');

  writeFileSync(upstreamPath, MOCK_UPSTREAM_SRC, 'utf8');
  writeFileSync(
    mcpConfigPath,
    JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [upstreamPath] } } }),
    'utf8',
  );

  // Measure direct upstream tool catalog and calls
  const direct = startJsonRpc(process.execPath, [upstreamPath]);
  // Start mcp-code-mode --serve-mcp wrapping that upstream (zero-skill mode + tight stdout cap to demonstrate spill)
  const bridge = startJsonRpc(
    process.execPath,
    [RUNNER, '--serve-mcp', '--catalog-limit', '0', '--mcp-config', mcpConfigPath],
    {
      CODEMODE_OUT_DIR: outDir,
      CODEMODE_MAX_OUTPUT_CHARS: '4200',
      CODEMODE_PLUGINS: '',
      CODEMODE_ALWAYS_SPILL: '',
    },
  );

  try {
    await direct.call('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'demo', version: '1.0.0' },
    });
    direct.notify('notifications/initialized');
    const directTools = (await direct.call('tools/list')).result?.tools;
    if (!Array.isArray(directTools)) throw new Error('direct tools/list did not return an array');

    await bridge.call('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'demo', version: '1.0.0' },
    });
    bridge.notify('notifications/initialized');
    const bridgeTools = (await bridge.call('tools/list')).result?.tools;
    if (!Array.isArray(bridgeTools)) throw new Error('bridge tools/list did not return an array');

    const directSchemaChars = JSON.stringify(directTools).length;
    const bridgeSchemaChars = JSON.stringify(bridgeTools).length;
    const schemaSavedPct = Math.round((1 - bridgeSchemaChars / directSchemaChars) * 100);

    console.log('=== 1. Tool-bloat collapse (--serve-mcp --catalog-limit 0) ===');
    console.log(`Direct upstream : ${directTools.length} tools (~${estTokens(directSchemaChars)} schema tokens)`);
    console.log(
      `mcp-code-mode   : ${bridgeTools.length} tools (${bridgeTools.map((t) => t.name).join(', ')}) (~${estTokens(bridgeSchemaChars)} schema tokens, -${schemaSavedPct}%)`,
    );

    console.log('\n=== 2. Batch 10x ~4 KB calls in 1 turn (run_code) ===');
    let directPayloadChars = 0;
    for (let id = 1; id <= 10; id++) {
      const r = await direct.call('tools/call', { name: 'get_issue', arguments: { id } });
      directPayloadChars += assertToolResult(r, `direct get_issue(${id})`).length;
    }

    const batchRes = await bridge.call('tools/call', {
      name: 'run_code',
      arguments: {
        code: `
          const issues = await mapBounded(args.ids, 4, (id, _i, signal) =>
            tools.mcp.demo.get_issue({ id }, { signal })
          );
          return issues
            .filter((i) => i.state === 'open')
            .map(({ id, title }) => ({ id, title }));
        `,
        args: { ids: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] },
      },
    });
    const batchText = assertToolResult(batchRes, 'run_code batch');
    const batchEnvelope = JSON.parse(batchText);
    if (!batchEnvelope.ok || !Array.isArray(batchEnvelope.result) || batchEnvelope.result.length !== 5) {
      throw new Error(`Expected 5 filtered open issues inline, got: ${batchText}`);
    }
    const rawMeasuredTokens = estTokens(directPayloadChars);
    const filteredTokens = estTokens(batchText.length);
    const savedPct = ((1 - filteredTokens / rawMeasuredTokens) * 100).toFixed(1);
    console.log(`Raw 10x issues  : 10 turns, ~${rawMeasuredTokens.toLocaleString('en-US')} tokens (measured)`);
    console.log(`Filtered result : 1 turn,  ~${filteredTokens} tokens (-${savedPct}%)`);
    console.log('Returned JSON   :', JSON.stringify(batchEnvelope.result));

    console.log('\n=== 3. Oversized output -> lossless disk spill + read_spill ===');
    const spillRun = await bridge.call('tools/call', {
      name: 'run_code',
      arguments: {
        code: `return await tools.mcp.demo.get_issue({ id: 2 });`,
      },
    });
    const spillEnvelope = JSON.parse(assertToolResult(spillRun, 'run_code spill'));
    if (!spillEnvelope.truncated || !spillEnvelope.spill?.path) {
      throw new Error(`Expected truncated spill envelope, got: ${JSON.stringify(spillEnvelope)}`);
    }
    console.log('Spill truncated :', Boolean(spillEnvelope.truncated));
    console.log('Spill path      :', spillEnvelope.spill.path);

    const page1 = await bridge.call('tools/call', {
      name: 'read_spill',
      arguments: { path: spillEnvelope.spill.path, offset: 0, maxChars: 180 },
    });
    const page1Data = JSON.parse(assertToolResult(page1, 'read_spill'));
    console.log(
      `read_spill slice: offset=${page1Data.offset}, nextOffset=${page1Data.nextOffset}, totalChars=${page1Data.totalChars}`,
    );
  } finally {
    await Promise.allSettled([direct.close(), bridge.close()]);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
