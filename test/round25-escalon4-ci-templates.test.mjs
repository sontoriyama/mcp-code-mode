import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { verifyAuditLog } from '../src/audit.mjs';
import { evaluateAuditCompliance } from '../src/compliance.mjs';
import { loadConfigFile } from '../src/config.mjs';
import { runProgram } from '../src/lib.mjs';

const WORKFLOW = join('examples', 'ci', 'github-actions-audit.yml');
const TEAM_CFG = join('examples', 'ci', 'team-governance.config.json');
const BATCH_PROG = join('examples', 'ci', 'autonomous-batch-audit.program.mjs');

test('CI template: team-governance.config.json loads cleanly and matches schema constraints', () => {
  const loaded = loadConfigFile(TEAM_CFG, { scope: 'explicit' });
  assert.equal(loaded.exists, true);
  assert.equal(loaded.data.profile, 'team-safe');
  assert.equal(loaded.data.catalogLimit, 0);
  assert.equal(loaded.data.redact, true);
  assert.ok(Array.isArray(loaded.data.denyServers) && loaded.data.denyServers.length > 0);
  assert.equal(loaded.data.quotas.maxToolCalls, 40);
  assert.equal(loaded.warnings.length, 0);

  const schema = JSON.parse(readFileSync(join('schemas', 'config.schema.json'), 'utf8'));
  const allowedProps = new Set(Object.keys(schema.properties));
  const raw = JSON.parse(readFileSync(TEAM_CFG, 'utf8'));
  for (const key of Object.keys(raw)) {
    assert.equal(allowedProps.has(key), true, `unexpected config key: ${key}`);
  }
});

test('CI template: github-actions-audit.yml uses ci-readonly, verify-audit, and secret env', () => {
  const yml = readFileSync(WORKFLOW, 'utf8');
  assert.match(yml, /--profile ci-readonly/);
  assert.match(yml, /verify-audit/);
  assert.match(yml, /--check-profile ci-readonly/);
  assert.match(yml, /--summary/);
  assert.match(yml, /secrets\.MCP_AUDIT_HMAC_KEY/);
  assert.doesNotMatch(yml, /--examples-args/);
});

test('CI template: autonomous-batch-audit.program.mjs runs end-to-end with bounded summary and audit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcm-ci-tpl-'));
  const auditPath = join(dir, 'audit.ndjson');
  const key = Buffer.alloc(32, 0x55);
  try {
    const items = Array.from({ length: 14 }, (_, i) => ({
      id: `item-${i + 1}`,
      payload: i === 3 ? undefined : `payload-${i + 1}`,
      ...(i === 3 ? { fail: 'transient upstream error' } : {}),
    }));
    const { envelope } = await runProgram({
      file: BATCH_PROG,
      args: { items, concurrency: 3, maxSummaryItems: 5 },
      config: {
        outDir: dir,
        auditLogPath: auditPath,
        auditHmacKey: key,
        compact: false,
      },
    });
    assert.equal(envelope.ok, true);
    assert.equal(envelope.result.total, 14);
    assert.equal(envelope.result.okCount, 13);
    assert.equal(envelope.result.failedCount, 1);
    assert.equal(envelope.result.sample.length, 5);
    assert.equal(envelope.result.failures.length, 1);
    assert.equal(typeof envelope.result.spillPath, 'string');

    writeFileSync(auditPath, ''); // empty valid log when no upstream tool sub-calls ran
    const verified = verifyAuditLog(auditPath, { hmacKey: key, summary: true });
    assert.equal(verified.ok, true);
    assert.equal(evaluateAuditCompliance(verified, { profile: 'ci-readonly' }).compliant, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
