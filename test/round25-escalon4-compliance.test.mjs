import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createAuditor, verifyAuditLog } from '../src/audit.mjs';
import {
  COMPLIANCE_CODES,
  COMPLIANCE_PROFILES,
  COMPLIANCE_PROFILE_NAMES,
  ComplianceError,
  applyComplianceProfile,
  evaluateAuditCompliance,
  listComplianceProfiles,
  resolveComplianceProfile,
} from '../src/compliance.mjs';
import { CONFIG_FILENAME, SECURITY_AND_EXEC_KEYS, loadConfigFile } from '../src/config.mjs';
import { runProgram } from '../src/lib.mjs';

const CLI = resolve('src/cli.mjs');
const KEY = Buffer.alloc(32, 0x42);
const KEY_HEX = KEY.toString('hex');

function makeTmpDir(prefix = 'mcm-e4-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, CODEMODE_NO_CONFIG: '1', CODEMODE_NO_TELEMETRY: '1', ...env },
  });
}

test('compliance profiles: built-in list, resolve, and unknown rejection', () => {
  assert.deepEqual([...COMPLIANCE_PROFILE_NAMES], ['ci-readonly', 'team-safe', 'audit-strict']);
  const listed = listComplianceProfiles();
  assert.equal(listed.length, 3);
  for (const name of COMPLIANCE_PROFILE_NAMES) {
    const p = resolveComplianceProfile(name);
    assert.equal(p.name, name);
    assert.equal(p.sandbox, 'quickjs');
    assert.equal(p.allowDestructive, false);
    assert.equal(p.allowCliPlugins, false);
    assert.equal(p.redact, true);
    assert.equal(Object.isFrozen(p), true);
    assert.equal(Object.isFrozen(p.quotas), true);
  }
  assert.throws(
    () => resolveComplianceProfile('nonexistent'),
    (e) => e instanceof ComplianceError && e.code === COMPLIANCE_CODES.UNKNOWN_PROFILE,
  );
  assert.throws(
    () => resolveComplianceProfile(''),
    (e) => e instanceof ComplianceError && e.code === COMPLIANCE_CODES.UNKNOWN_PROFILE,
  );
  assert.equal(COMPLIANCE_PROFILES['audit-strict'].noCache, true);
  assert.equal(COMPLIANCE_PROFILES['team-safe'].requireAuditLog, false);
});

test('applyComplianceProfile enforces monotonic floor and rejects weakening', () => {
  const baseTarget = () => ({
    sandbox: 'none',
    policy: 'default',
    allowDestructive: false,
    allowCliPlugins: false,
    redact: true,
    noCache: false,
    auditLog: '/tmp/audit.ndjson',
    maxToolCalls: undefined,
    maxUpstreamBytes: undefined,
    maxInflight: undefined,
    subcallTimeoutMs: undefined,
    sandboxMemoryMb: 64,
    sandboxStackKb: 512,
  });

  // Weakening sandbox
  assert.throws(
    () => applyComplianceProfile(baseTarget(), 'ci-readonly', { env: { MCP_AUDIT_HMAC_KEY: KEY_HEX }, explicit: { sandbox: true } }),
    (e) => e instanceof ComplianceError && e.code === COMPLIANCE_CODES.VIOLATION && /sandbox/.test(e.message),
  );
  // Weakening policy
  assert.throws(
    () => applyComplianceProfile({ ...baseTarget(), sandbox: 'quickjs' }, 'ci-readonly', { env: { MCP_AUDIT_HMAC_KEY: KEY_HEX }, explicit: { policy: true } }),
    (e) => e instanceof ComplianceError && e.code === COMPLIANCE_CODES.VIOLATION && /policy/.test(e.message),
  );
  // Enabling destructive
  assert.throws(
    () => applyComplianceProfile({ ...baseTarget(), allowDestructive: true }, 'team-safe', { env: {} }),
    (e) => e instanceof ComplianceError && e.code === COMPLIANCE_CODES.VIOLATION && /allow-destructive/.test(e.message),
  );
  // Enabling CLI plugins
  assert.throws(
    () => applyComplianceProfile({ ...baseTarget(), allowCliPlugins: true }, 'team-safe', { env: {} }),
    (e) => e instanceof ComplianceError && e.code === COMPLIANCE_CODES.VIOLATION && /allow-cli-plugins/.test(e.message),
  );
  // Disabling redaction
  assert.throws(
    () => applyComplianceProfile({ ...baseTarget(), redact: false }, 'team-safe', { env: {}, explicit: { redact: true } }),
    (e) => e instanceof ComplianceError && e.code === COMPLIANCE_CODES.VIOLATION && /redaction/.test(e.message),
  );
  // Re-enabling cache under audit-strict
  assert.throws(
    () => applyComplianceProfile({ ...baseTarget(), sandbox: 'quickjs', policy: 'readonly', noCache: false }, 'audit-strict', { env: { MCP_AUDIT_HMAC_KEY: KEY_HEX }, explicit: { noCache: true } }),
    (e) => e instanceof ComplianceError && e.code === COMPLIANCE_CODES.VIOLATION && /caching/.test(e.message),
  );
  // Raising quota above ceiling
  assert.throws(
    () => applyComplianceProfile({ ...baseTarget(), maxToolCalls: 999 }, 'ci-readonly', { env: { MCP_AUDIT_HMAC_KEY: KEY_HEX } }),
    (e) => e instanceof ComplianceError && e.code === COMPLIANCE_CODES.VIOLATION && /maxToolCalls/.test(e.message),
  );
  // Raising sandboxMemoryMb above ceiling
  assert.throws(
    () => applyComplianceProfile({ ...baseTarget(), sandboxMemoryMb: 256 }, 'ci-readonly', { env: { MCP_AUDIT_HMAC_KEY: KEY_HEX }, explicit: { sandboxMemoryMb: true } }),
    (e) => e instanceof ComplianceError && e.code === COMPLIANCE_CODES.VIOLATION && /sandboxMemoryMb/.test(e.message),
  );

  // Tightening quota below ceiling succeeds
  const tightened = { ...baseTarget(), maxToolCalls: 5, sandboxMemoryMb: 32 };
  applyComplianceProfile(tightened, 'ci-readonly', {
    env: { MCP_AUDIT_HMAC_KEY: KEY_HEX },
    explicit: { sandboxMemoryMb: true },
  });
  assert.equal(tightened.sandbox, 'quickjs');
  assert.equal(tightened.policy, 'readonly');
  assert.equal(tightened.maxToolCalls, 5);
  assert.equal(tightened.sandboxMemoryMb, 32);
  assert.equal(tightened.maxInflight, 4);
});

test('ci-readonly and audit-strict require auditLog and persistent HMAC key (unless skipped for validate)', () => {
  assert.throws(
    () => applyComplianceProfile({ auditLog: null, sandbox: 'none', policy: 'default', redact: true, noCache: false }, 'ci-readonly', { env: { MCP_AUDIT_HMAC_KEY: KEY_HEX } }),
    (e) => e instanceof ComplianceError && e.code === COMPLIANCE_CODES.AUDIT_REQUIRED,
  );
  assert.throws(
    () => applyComplianceProfile({ auditLog: '/tmp/a.ndjson', sandbox: 'none', policy: 'default', redact: true, noCache: false }, 'audit-strict', { env: {} }),
    (e) => e instanceof ComplianceError && e.code === COMPLIANCE_CODES.AUDIT_REQUIRED,
  );
  const dry = { auditLog: null, sandbox: 'none', policy: 'default', redact: true, noCache: false };
  applyComplianceProfile(dry, 'ci-readonly', { env: {}, skipAuditPresenceCheck: true });
  assert.equal(dry.sandbox, 'quickjs');
  assert.equal(dry.policy, 'readonly');
});

test('repo config strips profile key with CONFIG_REPO_HIJACK_BLOCKED', () => {
  assert.equal(SECURITY_AND_EXEC_KEYS.includes('profile'), true);
  const repo = makeTmpDir('mcm-e4-repo-');
  try {
    writeFileSync(join(repo, CONFIG_FILENAME), JSON.stringify({
      schemaVersion: 1,
      profile: 'team-safe',
      compact: true,
    }));
    const loaded = loadConfigFile(join(repo, CONFIG_FILENAME), { scope: 'repo', cwd: repo });
    assert.equal(Object.hasOwn(loaded.data, 'profile'), false);
    assert.equal(loaded.data.compact, true);
    assert.match(loaded.warnings[0], /CONFIG_REPO_HIJACK_BLOCKED/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('verifyAuditLog summary preserves legacy shape by default and checks profile budgets', async () => {
  const dir = makeTmpDir('mcm-e4-audit-');
  const logPath = join(dir, 'audit.ndjson');
  try {
    const auditor = createAuditor({ logPath, hmacKey: KEY, actor: 'ci-test' });
    const run1 = auditor.forRun({ noCache: true });
    await run1.call('mcp.docs.search', { q: 'hello' }, async () => 'ok-response');
    await run1.call('mcp.docs.read', { id: 1 }, async () => 'second-response');
    await auditor.close();

    // Default shape unchanged (no summary property)
    const legacy = verifyAuditLog(logPath, { hmacKey: KEY });
    assert.equal(legacy.ok, true);
    assert.equal(Object.hasOwn(legacy, 'summary'), false);

    // Summary shape + passing compliance check
    const withSummary = verifyAuditLog(logPath, { hmacKey: KEY, summary: true });
    assert.equal(withSummary.ok, true);
    assert.equal(withSummary.summary.receipts, 2);
    assert.equal(withSummary.summary.runs, 1);
    assert.equal(withSummary.summary.maxCallsPerRun, 2);
    assert.equal(withSummary.summary.deniedCount, 0);
    assert.equal(withSummary.summary.byServer.docs, 2);
    assert.equal(withSummary.summary.byStatus.ok, 2);

    const okCheck = evaluateAuditCompliance(withSummary, { profile: 'ci-readonly' });
    assert.equal(okCheck.compliant, true);
    assert.equal(okCheck.violations.length, 0);

    // Exceed maxToolCalls override
    const overCheck = evaluateAuditCompliance(withSummary, { profile: 'ci-readonly', maxToolCalls: 1 });
    assert.equal(overCheck.compliant, false);
    assert.equal(overCheck.violations[0].code, COMPLIANCE_CODES.BUDGET_EXCEEDED);

    // CLI verify-audit --summary --check-profile
    const cliOk = runCli(['verify-audit', logPath, '--summary', '--check-profile', 'ci-readonly'], { MCP_AUDIT_HMAC_KEY: KEY_HEX });
    assert.equal(cliOk.status, 0, cliOk.stderr);
    const parsedOk = JSON.parse(cliOk.stdout);
    assert.equal(parsedOk.compliance.compliant, true);
    assert.equal(parsedOk.summary.receipts, 2);

    const cliOver = runCli(['verify-audit', logPath, '--check-profile', 'ci-readonly', '--max-tool-calls', '1'], { MCP_AUDIT_HMAC_KEY: KEY_HEX });
    assert.equal(cliOver.status, 1);
    const parsedOver = JSON.parse(cliOver.stdout);
    assert.equal(parsedOver.compliance.compliant, false);

    // Denied call fails ci-readonly (maxSessionDenied: 0)
    const deniedPath = join(dir, 'denied.ndjson');
    const auditor2 = createAuditor({ logPath: deniedPath, hmacKey: KEY });
    auditor2.forRun({}).denied('mcp.admin.drop', {});
    await auditor2.close();
    const deniedVerify = verifyAuditLog(deniedPath, { hmacKey: KEY, summary: true });
    const deniedCheck = evaluateAuditCompliance(deniedVerify, { profile: 'ci-readonly' });
    assert.equal(deniedCheck.compliant, false);
    assert.equal(deniedVerify.summary.deniedCount, 1);
    assert.deepEqual(deniedVerify.summary.deniedTools, ['mcp.admin.drop']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --print-profile lists all or one profile and rejects unknown names', () => {
  const all = runCli(['--print-profile']);
  assert.equal(all.status, 0, all.stderr);
  const allParsed = JSON.parse(all.stdout);
  assert.equal(allParsed.profiles.length, 3);

  const one = runCli(['--print-profile', 'audit-strict']);
  assert.equal(one.status, 0, one.stderr);
  const oneParsed = JSON.parse(one.stdout);
  assert.equal(oneParsed.name, 'audit-strict');
  assert.equal(oneParsed.noCache, true);

  const bad = runCli(['--print-profile', 'does-not-exist']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /COMPLIANCE_UNKNOWN_PROFILE/);
});

test('CLI --profile rejects weakening and validates dry-run without audit key', () => {
  const weaken = runCli(['--profile', 'ci-readonly', '--sandbox', 'none', '-e', 'return 1']);
  assert.equal(weaken.status, 2);
  assert.match(weaken.stderr, /COMPLIANCE_VIOLATION/);

  const missingAudit = runCli(['--profile', 'ci-readonly', '-e', 'return 1']);
  assert.equal(missingAudit.status, 2);
  assert.match(missingAudit.stderr, /COMPLIANCE_AUDIT_REQUIRED/);

  const dry = runCli(['--profile', 'ci-readonly', '--validate', '-e', 'return 42']);
  assert.equal(dry.status, 0, dry.stderr);
  const parsed = JSON.parse(dry.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.sandbox, 'quickjs');
});

test('runProgram enforces compliance profile monotonically in library API', async () => {
  await assert.rejects(
    () => runProgram({ code: 'return 1', config: { profile: 'ci-readonly', sandbox: 'none' } }),
    (e) => e instanceof ComplianceError && e.code === COMPLIANCE_CODES.VIOLATION,
  );
  await assert.rejects(
    () => runProgram({ code: 'return 1', config: { profile: 'audit-strict' } }),
    (e) => e instanceof ComplianceError && e.code === COMPLIANCE_CODES.AUDIT_REQUIRED,
  );
});
