#!/usr/bin/env node
// Offline 10-second demo of host-side Write-Plan + TOCTOU revalidation + HMAC audit receipts.
// Run: node examples/write-plan-demo.mjs
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAuditor } from '../src/audit.mjs';
import {
  createReplayGuard,
  createWritePlan,
  executeWritePlan,
  hashMcpResponse,
  sealWritePlan,
} from '../src/write-plan.mjs';

const workDir = mkdtempSync(join(tmpdir(), 'mcp-write-plan-demo-'));
const auditLog = join(workDir, 'audit.ndjson');
const replayDir = join(workDir, 'replay-locks');
const hmacKey = randomBytes(32);

// Simulated versioned ERP backend
const db = {
  'ORD-42': { id: 'ORD-42', status: 'pending', amount: 1200, version: 1, etag: 'v1' },
};
let writeCount = 0;

const annotations = {
  'mcp.erp.get_order': { readOnlyHint: true, destructiveHint: false },
  'mcp.erp.update_order': { readOnlyHint: false, destructiveHint: false },
};

const invokeTool = async (tool, args) => {
  if (tool === 'mcp.erp.get_order') {
    return { structuredContent: { ...db[args.id] } };
  }
  if (tool === 'mcp.erp.update_order') {
    writeCount += 1;
    const row = db[args.id];
    row.status = args.status;
    row.version += 1;
    row.etag = `v${row.version}`;
    return { structuredContent: { ...row } };
  }
  throw new Error(`Unknown tool: ${tool}`);
};

const auditor = createAuditor({ logPath: auditLog, actor: 'demo-host', hmacKey });
const auditRun = auditor.forRun({ noCache: true });
const replayGuard = createReplayGuard({ storeDir: replayDir });

try {
  console.log('=== Case A: Intact state (revalidation passes -> executes once + HMAC receipt) ===');
  const read1 = await invokeTool('mcp.erp.get_order', { id: 'ORD-42' });
  const planA = sealWritePlan(
    createWritePlan({
      preconditions: [{ tool: 'mcp.erp.get_order', args: { id: 'ORD-42' }, expectedSha256: hashMcpResponse(read1) }],
      action: { tool: 'mcp.erp.update_order', args: { id: 'ORD-42', status: 'approved', ifMatchVersion: 1 } },
    }),
    { hmacKey },
  );
  const resA = await executeWritePlan(planA, {
    invokeTool,
    getAnnotations: (t) => annotations[t],
    replayGuard,
    auditRun,
    hmacKey,
  });
  console.log('Result A:', JSON.stringify(resA));

  console.log('\n=== Case B: TOCTOU race (state mutates before commit -> STALE_WRITE_PLAN, 0 writes) ===');
  const read2 = await invokeTool('mcp.erp.get_order', { id: 'ORD-42' });
  const planB = sealWritePlan(
    createWritePlan({
      preconditions: [{ tool: 'mcp.erp.get_order', args: { id: 'ORD-42' }, expectedSha256: hashMcpResponse(read2) }],
      action: { tool: 'mcp.erp.update_order', args: { id: 'ORD-42', status: 'shipped', ifMatchVersion: 2 } },
    }),
    { hmacKey },
  );
  // Concurrent external mutation happens between read (t0) and commit (t1):
  db['ORD-42'].amount = 9999;
  db['ORD-42'].version = 3;
  db['ORD-42'].etag = 'v3';

  const writesBeforeB = writeCount;
  try {
    await executeWritePlan(planB, {
      invokeTool,
      getAnnotations: (t) => annotations[t],
      replayGuard,
      auditRun,
      hmacKey,
    });
  } catch (err) {
    console.log('Blocked B:', err.code, JSON.stringify(err.details));
    console.log('Writes executed during Case B:', writeCount - writesBeforeB);
  }

  await auditor.close();
  console.log('\n=== Out-of-band Host Audit Receipts (NDJSON) ===');
  console.log(readFileSync(auditLog, 'utf8').trim());
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
