import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createAuditor, verifyAuditLog } from '../src/audit.mjs';
import { evaluateAuditCompliance } from '../src/compliance.mjs';
import { estimateConfigCost } from '../src/estimate-cost.mjs';
import { createMcpBridge } from '../src/mcp-client.mjs';
import { createDispatcher } from '../src/mcp-server.mjs';
import { runProgram } from '../src/lib.mjs';
import { createRegistry } from '../src/tools.mjs';
import { tokenEstimate } from '../src/core.mjs';

const MOCK = resolve('test/fixtures/cache-mock-mcp-server.mjs');

test('deferred loading interop: --catalog-limit 0 exposes 5 deterministic static tools with <= 2.2k tok', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcm-e4-interop-'));
  const mcpBridge = createMcpBridge({
    docs: { command: process.execPath, args: [MOCK] },
  });
  try {
    const dispatcher = createDispatcher({
      version: '2.39.0',
      registry: createRegistry({ plugins: [], mcpBridge }),
      mcpBridge,
      outDir: dir,
      catalogLimit: 0,
    });
    const listRes = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: { _meta: { protocolVersion: '2026-07-28' } },
    });
    const tools = listRes.result.tools;
    assert.deepEqual(
      tools.map((t) => t.name),
      ['run_code', 'read_spill', 'list_tools', 'search_tools', 'describe_tool'],
    );
    const estTokens = tokenEstimate(JSON.stringify(tools).length).estimate;
    assert.ok(estTokens <= 2200, `expected <= 2200 tokens, got ${estTokens}`);
    for (const name of ['read_spill', 'list_tools', 'search_tools', 'describe_tool']) {
      const entry = tools.find((t) => t.name === name);
      assert.equal(entry.annotations?.readOnlyHint, true, `${name} should advertise readOnlyHint: true`);
    }
    dispatcher.close();
  } finally {
    await mcpBridge.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deferred loading interop: estimate-cost offline report parses hybrid MCP config', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcm-e4-cost-'));
  try {
    const cfgPath = join(dir, 'mcp.json');
    writeFileSync(cfgPath, JSON.stringify({
      mcpServers: {
        github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
        playwright: { command: 'npx', args: ['-y', '@playwright/mcp'] },
        tiny: { command: 'node', args: ['./tiny.mjs'] },
      },
    }));
    const report = estimateConfigCost(cfgPath);
    assert.equal(report.ok, true);
    assert.equal(report.servers.length, 3);
    assert.ok(report.estimatedSchemaTokensPerTurn > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deferred loading interop: end-to-end 1-turn projection + redaction + verifiable audit log', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcm-e4-e2e-'));
  const auditPath = join(dir, 'audit.ndjson');
  const key = Buffer.alloc(32, 0x77);
  try {
    const auditor = createAuditor({ logPath: auditPath, hmacKey: key, actor: 'interop-test' });
    const run = auditor.forRun({ noCache: true });
    await run.call('mcp.browser.snapshot', { url: 'https://example.com' }, async () => ({
      text: 'ok',
    }));
    await auditor.close();

    const rows = Array.from({ length: 30 }, (_, i) => ({
      id: i + 1,
      name: `row-${i + 1}`,
      apiKey: 'sk-proj-1234567890abcdefghijklmnop',
    }));
    const { envelope } = await runProgram({
      code: 'return await mapBounded(args.rows, 3, async (r) => r);',
      args: { rows },
      config: {
        outDir: dir,
        project: true,
        compact: false,
        redact: true,
      },
    });
    assert.equal(envelope.ok, true);
    const rawDump = JSON.stringify(envelope);
    assert.equal(rawDump.includes('sk-proj-1234567890abcdefghijklmnop'), false);
    assert.equal(rawDump.includes('[redacted]'), true);

    const verified = verifyAuditLog(auditPath, { hmacKey: key, summary: true });
    assert.equal(verified.ok, true);
    assert.equal(verified.summary.receipts, 1);
    assert.equal(evaluateAuditCompliance(verified, { profile: 'ci-readonly' }).compliant, true);
    const logLines = readFileSync(auditPath, 'utf8').trim().split('\n');
    assert.equal(logLines.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
