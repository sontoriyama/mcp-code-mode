import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TELEMETRY_SCHEMA_VERSION,
  classifyCallSource,
  computeRunSavings,
  readLocalSavingsSummary,
  recordLocalSavings,
  summarizeCallSources,
} from '../src/telemetry.mjs';
import {
  buildRecommendations,
  buildStatsReport,
  formatStatsHuman,
  readAuditFailures,
  scanSchemaSavings,
} from '../src/stats.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN_MJS = join(REPO_ROOT, 'src', 'run.mjs');

function cliEnv(extra = {}) {
  const env = { ...process.env };
  delete env.CODEMODE_TELEMETRY_FILE;
  delete env.CODEMODE_TELEMETRY_DIR;
  delete env.CODEMODE_NO_TELEMETRY;
  delete env.CODEMODE_TELEMETRY;
  delete env.CODEMODE_OUT_DIR;
  delete env.CODEMODE_QUIET;
  delete env.CODEMODE_SAVINGS_SUMMARY;
  delete env.CODEMODE_AUDIT_LOG;
  return { ...env, ...extra };
}

function runCli(args, { cwd, env } = {}) {
  const res = spawnSync(process.execPath, [RUN_MJS, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 20000,
  });
  return {
    status: res.status ?? 1,
    stdout: String(res.stdout ?? ''),
    stderr: String(res.stderr ?? ''),
  };
}

test('R19 stats v2: classifyCallSource sanitizes identifiers and categorizes mcp/plugin/cli', () => {
  assert.deepEqual(classifyCallSource('mcp.github.get_issue'), { sourceKind: 'mcp-upstream', sourceId: 'github' });
  assert.deepEqual(classifyCallSource('gh.searchPRs'), { sourceKind: 'plugin', sourceId: 'gh' });
  assert.deepEqual(classifyCallSource('engram.mem_search'), { sourceKind: 'plugin', sourceId: 'engram' });
  assert.deepEqual(classifyCallSource('git.log'), { sourceKind: 'cli', sourceId: 'git' });
  assert.deepEqual(classifyCallSource('test'), { sourceKind: 'cli', sourceId: 'test' });
  // Must strip URLs, query strings, paths, and tokens.
  const dirty = classifyCallSource('https://api.example.com/v1/secret?token=sk-1234567890');
  assert.equal(dirty.sourceKind, 'cli');
  assert.equal(dirty.sourceId.includes('sk-'), false);
  assert.equal(dirty.sourceId.includes('token='), false);
  assert.equal(dirty.sourceId.includes('https://'), false);

  const summary = summarizeCallSources([
    { alias: 'mcp.github', tool: 'get_issue' },
    { alias: 'mcp.github', tool: 'list_prs' },
    { alias: 'gh', tool: 'searchPRs' },
    { alias: 'git', tool: 'log' },
  ]);
  assert.deepEqual(summary, [
    { sourceKind: 'mcp-upstream', sourceId: 'github', calls: 2 },
    { sourceKind: 'plugin', sourceId: 'gh', calls: 1 },
    { sourceKind: 'cli', sourceId: 'git', calls: 1 },
  ]);
});

test('R19 stats v2: telemetry schema v3 persists sources/failures, loads v2 cleanly, and windows with --since', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r19-tel-'));
  try {
    const workspace = join(root, 'ws');
    const telemetryDir = join(root, 'tel');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(telemetryDir, { recursive: true });
    const env = { CODEMODE_TELEMETRY_DIR: telemetryDir };
    assert.equal(TELEMETRY_SCHEMA_VERSION, 3);

    recordLocalSavings(computeRunSavings({
      toolCalls: 3,
      compact: true,
      fullBytes: 8000,
      shownBytes: 1000,
      sources: [
        { sourceKind: 'mcp-upstream', sourceId: 'github', calls: 2 },
        { sourceKind: 'cli', sourceId: 'git', calls: 1 },
      ],
      failure: { code: 'TIMEOUT', sourceKind: 'mcp-upstream', sourceId: 'github' },
    }), { cwd: workspace, env, now: () => '2026-12-28T01:00:00.000Z' });

    recordLocalSavings(computeRunSavings({
      toolCalls: 2,
      compact: true,
      fullBytes: 4000,
      shownBytes: 500,
      sources: [{ sourceKind: 'plugin', sourceId: 'gh', calls: 2 }],
      failure: { code: 'DESTRUCTIVE_TOOL_BLOCKED', sourceKind: 'mcp-upstream', sourceId: 'github' },
    }), { cwd: workspace, env, now: () => '2026-12-28T02:00:00.000Z' });

    const all = readLocalSavingsSummary({ cwd: workspace, env });
    assert.equal(all.runs, 2);
    assert.equal(all.sources.length, 3);
    assert.equal(all.failures.total, 2);
    assert.equal(all.failures.byCode.TIMEOUT, 1);
    assert.equal(all.failures.byCode.DESTRUCTIVE_TOOL_BLOCKED, 1);

    const windowed = readLocalSavingsSummary({
      cwd: workspace,
      env,
      sinceMs: Date.parse('2026-12-28T01:30:00.000Z'),
    });
    assert.equal(windowed.runs, 1);
    assert.deepEqual(windowed.sources, [{ sourceKind: 'plugin', sourceId: 'gh', calls: 2 }]);
    assert.equal(windowed.failures.total, 1);
    assert.equal(windowed.failures.byCode.TIMEOUT, undefined);
    assert.equal(windowed.failures.byCode.DESTRUCTIVE_TOOL_BLOCKED, 1);

    // Backwards-compatible v2 store (no sources/failures fields).
    const v2File = join(root, 'v2.json');
    writeFileSync(v2File, JSON.stringify({
      schemaVersion: 2,
      updatedAt: '2026-12-20T00:00:00.000Z',
      runs: 1,
      toolCalls: 2,
      collapsedCalls: 1,
      compactRuns: 0,
      compactBytesBefore: 0,
      compactBytesAfter: 0,
      cacheHits: 0,
      cacheMisses: 0,
      spillsWritten: 0,
      spillBytesWritten: 0,
      runsLogged: 1,
      runsLog: [{ at: Date.parse('2026-12-20T00:00:00.000Z'), compact: false, toolCalls: 2, collapsedCalls: 1 }],
    }));
    const fromV2 = readLocalSavingsSummary({ filePath: v2File, env: {} });
    assert.equal(fromV2.runs, 1);
    assert.equal(fromV2.sources, undefined);
    assert.equal(fromV2.failures, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R19 stats v2: scanSchemaSavings estimates direct vs upstreams.json tokens and recommends migration', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r19-schema-'));
  try {
    const fakeHome = join(root, 'home');
    const ws = join(root, 'ws');
    mkdirSync(join(fakeHome, '.claude'), { recursive: true });
    mkdirSync(ws, { recursive: true });

    // Direct harness config with a big GitHub server (~26 tools) and Playwright (~22 tools).
    writeFileSync(join(fakeHome, '.claude.json'), JSON.stringify({
      mcpServers: {
        github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
        playwright: { command: 'npx', args: ['-y', '@playwright/mcp'] },
      },
    }));
    // Already absorbed upstreams.json in workspace.
    writeFileSync(join(ws, 'upstreams.json'), JSON.stringify({
      mcpServers: {
        linear: { command: 'npx', args: ['-y', 'linear-mcp'] },
      },
    }));

    const savings = scanSchemaSavings({ cwd: ws, homeDir: fakeHome, env: {} });
    assert.equal(savings.method, 'est. (chars/4)');
    assert.equal(savings.directServers.length, 2);
    assert.equal(savings.upstreamsServers.length, 1);
    assert.ok(savings.directTokensPerTurn > 1900);
    assert.ok(savings.absorbedTokensPerTurn > 0);
    assert.ok(savings.potentialAdditionalSavingsPerTurn > 0);

    const recs = buildRecommendations({ schemaSavings: savings });
    assert.ok(recs.some((r) => /migrate --absorb-mcps --dry-run/.test(r.message)));
    assert.ok(recs.some((r) => /github/i.test(r.message)));
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R19 stats v2: readAuditFailures aggregates sanitized codes, ignores malformed lines, respects sinceMs, and rejects symlinks', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r19-audit-'));
  try {
    const auditFile = join(root, 'audit.ndjson');
    const lines = [
      JSON.stringify({
        timestamp: '2026-12-28T01:00:00.000Z',
        toolName: 'mcp.github.delete_repo',
        decision: 'denied',
        status: 'denied',
        errorCode: 'TOOL_DENIED',
        argsHash: 'hmac-sha256:' + 'a'.repeat(64),
      }),
      '{ malformed json',
      JSON.stringify({
        timestamp: '2026-12-28T02:00:00.000Z',
        toolName: 'mcp.github.list_issues',
        decision: 'allowed',
        status: 'timeout',
        errorCode: 'SUBCALL_TIMEOUT',
        argsHash: 'hmac-sha256:' + 'b'.repeat(64),
      }),
      JSON.stringify({
        timestamp: '2026-12-28T02:05:00.000Z',
        toolName: 'mcp.github.get_issue',
        decision: 'allowed',
        status: 'ok',
        errorCode: null,
      }),
    ];
    writeFileSync(auditFile, `${lines.join('\n')}\n`, 'utf8');

    const all = readAuditFailures(auditFile);
    assert.equal(all.total, 2);
    assert.equal(all.malformedAuditLines, 1);
    assert.equal(all.byCode.TOOL_DENIED, 1);
    assert.equal(all.byCode.SUBCALL_TIMEOUT, 1);
    assert.equal(JSON.stringify(all).includes('hmac-sha256'), false);

    const windowed = readAuditFailures(auditFile, { sinceMs: Date.parse('2026-12-28T01:30:00.000Z') });
    assert.equal(windowed.total, 1);
    assert.equal(windowed.byCode.TOOL_DENIED, undefined);
    assert.equal(windowed.byCode.SUBCALL_TIMEOUT, 1);

    // Symlink rejection.
    const linkPath = join(root, 'audit-link.ndjson');
    try {
      symlinkSync(auditFile, linkPath);
      assert.throws(() => readAuditFailures(linkPath), /symlink|regular file/i);
    } catch (err) {
      // On Windows without symlink privilege, EPERM is acceptable.
      if (err?.code !== 'EPERM') throw err;
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R19 stats v2 CLI: stats --failures, gain --failures, flag validation, and human rendering', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r19-stats-cli-'));
  try {
    const ws = join(root, 'ws');
    const telDir = join(root, 'tel');
    mkdirSync(ws, { recursive: true });
    mkdirSync(telDir, { recursive: true });
    const auditFile = join(root, 'audit.ndjson');
    writeFileSync(auditFile, `${JSON.stringify({
      timestamp: '2026-12-28T02:00:00.000Z',
      toolName: 'mcp.github.delete_branch',
      decision: 'denied',
      status: 'denied',
      errorCode: 'DESTRUCTIVE_TOOL_BLOCKED',
    })}\n`, 'utf8');

    const env = cliEnv({ CODEMODE_TELEMETRY_DIR: telDir, HOME: root, USERPROFILE: root });
    recordLocalSavings(computeRunSavings({
      toolCalls: 2,
      compact: true,
      fullBytes: 5000,
      shownBytes: 500,
      sources: [{ sourceKind: 'mcp-upstream', sourceId: 'github', calls: 2 }],
      failure: { code: 'QUOTA_TOOL_CALLS', sourceKind: 'mcp-upstream', sourceId: 'github' },
    }), { cwd: ws, env, now: () => '2026-12-28T02:00:00.000Z' });

    const statsRun = runCli(['stats', '--failures', '--audit-log', auditFile, '--json'], { cwd: ws, env });
    assert.equal(statsRun.status, 0, statsRun.stderr);
    const report = JSON.parse(statsRun.stdout);
    assert.equal(report.enabled, true);
    assert.equal(report.failures.total, 2);
    assert.equal(report.failures.byCode.QUOTA_TOOL_CALLS, 1);
    assert.equal(report.failures.byCode.DESTRUCTIVE_TOOL_BLOCKED, 1);
    assert.ok(Array.isArray(report.recommendations) && report.recommendations.length > 0);

    const human = runCli(['gain', '--failures', '--audit-log', auditFile], { cwd: ws, env });
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /Sources/);
    assert.match(human.stdout, /Failures/);
    assert.match(human.stdout, /Recommendations/);
    assert.match(human.stdout, /DESTRUCTIVE_TOOL_BLOCKED/);

    // Invalid flag combos exit 2.
    assert.equal(runCli(['stats', '--audit-log', auditFile], { cwd: ws, env }).status, 2);
    assert.equal(runCli(['--doctor', '--failures'], { cwd: ws, env }).status, 2);

    // Direct buildStatsReport preserves omitted sections when empty and scanConfigs defaults false.
    const bare = buildStatsReport({ cwd: ws, env: { CODEMODE_TELEMETRY_DIR: join(root, 'empty-tel') } });
    assert.equal(bare.schemaSavings, undefined);
    assert.equal(bare.failures, undefined);
    assert.equal(formatStatsHuman(bare).includes('Sources'), false);
    assert.equal(formatStatsHuman(bare).includes('Failures'), false);
    assert.equal(formatStatsHuman(bare).includes('Recommendations'), false);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
