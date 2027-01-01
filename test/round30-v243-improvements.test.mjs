import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { CANONICAL_SKILL_VERSION, buildSkillContent } from '../src/skills-source.mjs';
import {
  computeRunSavings,
  formatRunSavingsLine,
  readLocalSavingsSummary,
  recordLocalSavings,
} from '../src/telemetry.mjs';
import { buildStatsReport, formatStatsHuman } from '../src/stats.mjs';
import { describeMcpEntry, setupMcpEntries } from '../src/setup.mjs';
import { looksLikeNodeTestOutput, parseRunnerOutput } from '../src/recipe-runners.mjs';

const RUN_MJS = resolve('src/run.mjs');
const MCP_SERVER_SRC = readFileSync(resolve('src/mcp-server.mjs'), 'utf8');

const NODE_SPEC_FAILURE_SAMPLE = [
  '\u2716 spec reporter failure is named (1.3193ms)',
  '\u2714 passing sibling (0.2079ms)',
  '\u2139 tests 2',
  '\u2139 suites 0',
  '\u2139 pass 1',
  '\u2139 fail 1',
  '\u2139 cancelled 0',
  '\u2139 skipped 0',
  '\u2139 todo 0',
  '\u2139 duration_ms 80.9179',
  '',
  '\u2716 failing tests:',
  '',
  'test at fail.test.mjs:3:1',
  '\u2716 spec reporter failure is named (1.3193ms)',
  '  AssertionError [ERR_ASSERTION]: boom',
  '  ',
  '  1 !== 2',
  '  ',
  '      at TestContext.<anonymous> (file:///tmp/probe/fail.test.mjs:3:55)',
  '',
].join('\n');

const NODE_SPEC_MODULE_CRASH_SAMPLE = [
  '\u2716 throw.test.mjs (59.2309ms)',
  '\u2139 tests 1',
  '\u2139 suites 0',
  '\u2139 pass 0',
  '\u2139 fail 1',
  '\u2139 cancelled 0',
  '\u2139 skipped 0',
  '\u2139 todo 0',
  '\u2139 duration_ms 60.1',
  '',
  '\u2716 failing tests:',
  '',
  'test at throw.test.mjs:1:1',
  '\u2716 throw.test.mjs (59.2309ms)',
  "  'test failed'",
  '',
].join('\n');

function withFakeCliOnPath(fn) {
  const binDir = mkdtempSync(join(tmpdir(), 'cm-r30-bin-'));
  const prevPath = process.env.PATH;
  const prevPathext = process.env.PATHEXT;
  try {
    if (process.platform === 'win32') {
      writeFileSync(join(binDir, 'mcp-code-mode.cmd'), '@echo off\r\n', 'utf8');
      process.env.PATHEXT = '.COM;.EXE;.BAT;.CMD';
      process.env.PATH = `${binDir};${prevPath ?? ''}`;
    } else {
      const sh = join(binDir, 'mcp-code-mode');
      writeFileSync(sh, '#!/bin/sh\nexit 0\n', 'utf8');
      chmodSync(sh, 0o755);
      process.env.PATH = `${binDir}:${prevPath ?? ''}`;
    }
    return fn();
  } finally {
    process.env.PATH = prevPath;
    if (prevPathext === undefined) delete process.env.PATHEXT;
    else process.env.PATHEXT = prevPathext;
    rmSync(binDir, { recursive: true, force: true });
  }
}

test('R30 P0/P3: SERVER_INSTRUCTIONS and packaged skills document execResult, < 4 KB summaries, and multi-check batching', () => {
  assert.equal(CANONICAL_SKILL_VERSION, '29');

  // SERVER_INSTRUCTIONS in src/mcp-server.mjs
  assert.match(MCP_SERVER_SRC, /await execResult/);
  assert.match(MCP_SERVER_SRC, /exitCode, signal, stdout, stderr, durationMs, truncated/);
  assert.match(MCP_SERVER_SRC, /Batch multi-check verification runs/);
  assert.match(MCP_SERVER_SRC, /< 4 KB/);
  assert.match(MCP_SERVER_SRC, /spill\.save\(\)/);

  // Generated + on-disk skills for default, commandcode, antigravity
  const files = [
    ['default', resolve('SKILL.md')],
    ['commandcode', resolve('skills/commandcode/SKILL.md')],
    ['antigravity', resolve('skills/antigravity/SKILL.md')],
  ];
  for (const [target, filePath] of files) {
    const built = buildSkillContent(target);
    const onDisk = readFileSync(filePath, 'utf8');
    assert.equal(onDisk.replace(/\r\n/g, '\n'), built.replace(/\r\n/g, '\n'));
    assert.match(onDisk, /execResult\(toolName, cmd, args/);
    assert.match(onDisk, /< 4 KB/);
    assert.match(onDisk, /spill\.save\(\)/);
    assert.match(onDisk, /typecheck.*lint.*build.*test/i);
  }
});

test('R30 P1: telemetry and stats track avoidedChars separately from compact + spill', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r30-telemetry-'));
  try {
    const workspace = join(root, 'ws');
    const telemetryDir = join(root, 'tel');
    const spillDir = join(root, 'spills');
    mkdirSync(workspace, { recursive: true });
    const env = { CODEMODE_TELEMETRY_DIR: telemetryDir };

    // Zero avoidedChars: filtered is omitted from summary & report, keeping legacy shape.
    const zeroSavings = computeRunSavings({ toolCalls: 1, compact: false, fullBytes: 100, shownBytes: 100 });
    assert.equal(zeroSavings.avoidedChars, 0);
    assert.equal(formatRunSavingsLine(zeroSavings).includes('filtered='), false);

    recordLocalSavings(zeroSavings, { cwd: workspace, env, now: () => '2026-12-30T10:00:00.000Z' });
    const zeroSummary = readLocalSavingsSummary({ cwd: workspace, env, outDir: spillDir });
    assert.equal(Object.hasOwn(zeroSummary, 'filtered'), false);
    const zeroReport = buildStatsReport({ cwd: workspace, env, outDir: spillDir });
    assert.equal(Object.hasOwn(zeroReport, 'filtered'), false);

    // Non-zero avoidedChars: recorded in store, unwindowed summary, windowed summary, report, and human output.
    const filteredRun = computeRunSavings({
      toolCalls: 4,
      compact: true,
      fullBytes: 4000,
      shownBytes: 1000,
      spillBytes: 2048,
      avoidedChars: 12000,
    });
    assert.equal(filteredRun.avoidedChars, 12000);
    assert.match(formatRunSavingsLine(filteredRun), /filtered=12000ch/);

    recordLocalSavings(filteredRun, { cwd: workspace, env, now: () => '2026-12-30T12:00:00.000Z' });

    const summary = readLocalSavingsSummary({ cwd: workspace, env, outDir: spillDir });
    assert.deepEqual(summary.filtered, { runs: 1, avoidedChars: 12000 });

    const windowed = readLocalSavingsSummary({
      cwd: workspace,
      env,
      outDir: spillDir,
      sinceMs: Date.parse('2026-12-30T11:00:00.000Z'),
    });
    assert.deepEqual(windowed.filtered, { runs: 1, avoidedChars: 12000 });

    const beforeWindow = readLocalSavingsSummary({
      cwd: workspace,
      env,
      outDir: spillDir,
      sinceMs: Date.parse('2026-12-30T13:00:00.000Z'),
    });
    assert.equal(Object.hasOwn(beforeWindow, 'filtered'), false);

    const report = buildStatsReport({ cwd: workspace, env, outDir: spillDir });
    assert.deepEqual(report.filtered, {
      runs: 1,
      avoidedChars: 12000,
      estimatedTokens: 3000,
    });
    // savings remains compact + spill only (honest separation).
    assert.equal(report.savings.bytesUpperBound, 3000 + 2048);

    const human = formatStatsHuman(report);
    assert.match(human, /Filtered\s+12,000 chars avoided in-program \(~3,000 tokens est\.\) \| runs 1/);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R30 P1: real CLI run with execResult records avoidedChars > 0 in local telemetry', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r30-cli-'));
  try {
    const telemetryDir = join(root, 'tel');
    const env = { ...process.env, CODEMODE_TELEMETRY_DIR: telemetryDir, CODEMODE_QUIET: '1' };
    delete env.CODEMODE_NO_TELEMETRY;
    delete env.CODEMODE_TELEMETRY;
    const code = "const r = await execResult('big', process.execPath, ['-e', 'process.stdout.write(\"a\".repeat(4000)); process.stderr.write(\"w\".repeat(1000))']); return { ok: r.ok, exitCode: r.exitCode, outLen: r.stdout.length, errLen: r.stderr.length };";
    const stdout = execFileSync(process.execPath, [RUN_MJS, '-e', code], {
      cwd: root,
      env,
      encoding: 'utf8',
    });
    const envelope = JSON.parse(stdout);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.result.ok, true);
    assert.equal(envelope.result.exitCode, 0);
    assert.equal(envelope.result.outLen, 4000);
    assert.equal(envelope.result.errLen, 1000);
    assert.ok((envelope.stats?.context?.avoidedChars ?? 0) > 0);

    const summary = readLocalSavingsSummary({ cwd: root, env });
    assert.ok(summary.filtered);
    assert.equal(summary.filtered.runs, 1);
    assert.ok(summary.filtered.avoidedChars > 0);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R30 A1: parseNodeTest parses the spec reporter failing tests section', () => {
  const parsed = parseRunnerOutput('node-test', ['npm', 'test'], NODE_SPEC_FAILURE_SAMPLE, '');
  assert.deepEqual(parsed.counts, { passed: 1, failed: 1, total: 2 });
  assert.equal(parsed.failingTests.length, 1);
  const failure = parsed.failingTests[0];
  assert.equal(failure.name, 'spec reporter failure is named');
  assert.equal(failure.file, 'fail.test.mjs');
  assert.equal(failure.line, 3);
  assert.match(failure.message, /AssertionError/);
  assert.match(failure.message, /boom/);
  assert.equal(failure.message.includes('\n'), false);

  const crash = parseRunnerOutput('node-test', ['npm', 'test'], NODE_SPEC_MODULE_CRASH_SAMPLE, '');
  assert.deepEqual(crash.counts, { passed: 0, failed: 1, total: 1 });
  assert.equal(crash.failingTests.length, 1);
  assert.equal(crash.failingTests[0].name, 'throw.test.mjs');
  assert.equal(crash.failingTests[0].file, 'throw.test.mjs');
  assert.equal(crash.failingTests[0].line, 1);
  assert.match(crash.failingTests[0].message, /test failed/);
});

test('R30 A1: a Node 20 file: location is normalized to the cwd-relative file', () => {
  // Node 20.10 prints `test at file:/abs/dir/fail.test.mjs:3:1` where Node 24 prints a
  // cwd-relative path; both must yield the same failing test entry.
  const sample = [
    '✖ spec reporter failure is named (1.3ms)',
    'ℹ tests 2',
    'ℹ pass 1',
    'ℹ fail 1',
    '',
    '✖ failing tests:',
    '',
    'test at file:/tmp/cm-r30-proj/fail.test.mjs:3:1',
    '✖ spec reporter failure is named (1.3ms)',
    '  AssertionError [ERR_ASSERTION]: boom',
    '',
  ].join('\n');
  const parsed = parseRunnerOutput('node-test', ['npm', 'test'], sample, '', { cwd: '/tmp/cm-r30-proj' });
  assert.deepEqual(parsed.counts, { passed: 1, failed: 1, total: 2 });
  assert.equal(parsed.failingTests.length, 1);
  assert.equal(parsed.failingTests[0].name, 'spec reporter failure is named');
  assert.equal(parsed.failingTests[0].file, 'fail.test.mjs');
  assert.equal(parsed.failingTests[0].line, 3);
  assert.match(parsed.failingTests[0].message, /boom/);
});

test('R30 A1: looksLikeNodeTestOutput detects Node spec/TAP summaries only', () => {
  assert.equal(looksLikeNodeTestOutput(NODE_SPEC_FAILURE_SAMPLE), true);
  assert.equal(looksLikeNodeTestOutput('\u2139 tests 1\n\u2139 pass 1\n\u2139 fail 0\n'), true);
  assert.equal(looksLikeNodeTestOutput('TAP version 13\nok 1 - works\n# tests 1\n# pass 1\n# fail 0\n'), true);
  assert.equal(looksLikeNodeTestOutput('FAIL src/a.test.ts\nTests: 1 failed, 1 passed, 2 total\n'), false);
  assert.equal(looksLikeNodeTestOutput('Test Files  1 failed (1)\nTests  1 failed | 1 passed (2)\n'), false);
  assert.equal(looksLikeNodeTestOutput('not ok 1 - works\n'), false);
});

test('R30 A1: undetected runner (npm test) parses Node spec reporter failures', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r30-node-spec-'));
  try {
    const spillDir = join(root, 'spills');
    mkdirSync(spillDir, { recursive: true });
    writeFileSync(
      join(root, 'package.json'),
      // Explicit spec reporter: Node 20.10 defaults to TAP when stdout is not a TTY, and the
      // point of this e2e is the spec format.
      JSON.stringify({ name: 'probe', private: true, scripts: { test: 'node --test --test-reporter=spec' } }),
      'utf8',
    );
    writeFileSync(join(root, 'fail.test.mjs'), [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('spec reporter failure is named', () => { assert.equal(1, 2, 'boom'); });",
      "test('passing sibling', () => {});",
      '',
    ].join('\n'), 'utf8');
    const env = {
      ...process.env,
      CODEMODE_QUIET: '1',
      CODEMODE_TELEMETRY_DIR: join(root, 'tel'),
      CODEMODE_OUT_DIR: spillDir,
    };
    delete env.CODEMODE_NO_TELEMETRY;
    delete env.CODEMODE_TELEMETRY;
    // The outer `node --test` sets NODE_TEST_CONTEXT; a nested `node --test` would treat itself
    // as a reporter child and exit 0 without running the temp project's tests.
    delete env.NODE_TEST_CONTEXT;
    const res = spawnSync(process.execPath, [RUN_MJS, 'test', '--spill-dir', spillDir, '--', 'npm', 'test'], {
      cwd: root,
      env,
      encoding: 'utf8',
    });
    assert.equal(res.status, 1, res.stderr);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.counts.passed, 1);
    assert.equal(payload.counts.failed, 1);
    assert.equal(payload.counts.total, 2);
    assert.equal(payload.failures.length, 1);
    assert.match(payload.failures[0], /spec reporter failure is named/);
    assert.equal(payload.failingTests.length, 1);
    assert.equal(payload.failingTests[0].name, 'spec reporter failure is named');
    assert.equal(payload.failingTests[0].file, 'fail.test.mjs');
    assert.equal(payload.failingTests[0].line, 3);
    assert.equal(Object.hasOwn(payload, 'runner'), false);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R30 A1: parseNodeTest keeps TAP not ok parsing intact', () => {
  const tap = 'TAP version 13\nok 1 - multiplies\nnot ok 2 - adds numbers\n  ---\n  location: \'test/a.test.mjs:12:3\'\n  error: \'expected 3 to equal 4\'\n  ...\n# tests 2\n# pass 1\n# fail 1\n';
  const parsed = parseRunnerOutput('node-test', ['node', '--test'], tap, '');
  assert.deepEqual(parsed.counts, { passed: 1, failed: 1, total: 2 });
  assert.equal(parsed.failingTests.length, 1);
  assert.equal(parsed.failingTests[0].name, 'adds numbers');
  assert.equal(parsed.failingTests[0].file, 'test/a.test.mjs');
  assert.equal(parsed.failingTests[0].line, 12);
  assert.equal(parsed.failingTests[0].message, 'expected 3 to equal 4');
});

test('R30 P2: setup sets CODEMODE_MAX_OUTPUT_CHARS=7500 only for Antigravity targets and describeMcpEntry handles default, passthrough, legacy, and tampered env', () => {
  withFakeCliOnPath(() => {
    const home = mkdtempSync(join(tmpdir(), 'cm-r30-setup-'));
    try {
      const res = setupMcpEntries({
        agents: 'antigravity,antigravity-cli,gemini,claude',
        homeDir: home,
        directNode: false,
      });
      assert.equal(res.ok, true);

      const agPath = join(home, '.gemini', 'antigravity', 'mcp_config.json');
      const agCliPath = join(home, '.gemini', 'config', 'mcp_config.json');
      const geminiPath = join(home, '.gemini', 'settings.json');
      const claudePath = join(home, '.claude.json');

      const agEntry = JSON.parse(readFileSync(agPath, 'utf8')).mcpServers.codemode;
      const agCliEntry = JSON.parse(readFileSync(agCliPath, 'utf8')).mcpServers.codemode;
      const geminiEntry = JSON.parse(readFileSync(geminiPath, 'utf8')).mcpServers.codemode;
      const claudeEntry = JSON.parse(readFileSync(claudePath, 'utf8')).mcpServers.codemode;

      assert.deepEqual(agEntry.env, { CODEMODE_MAX_OUTPUT_CHARS: '7500' });
      assert.deepEqual(agCliEntry.env, { CODEMODE_MAX_OUTPUT_CHARS: '7500' });
      assert.equal(Object.hasOwn(geminiEntry, 'env'), false);
      assert.equal(Object.hasOwn(claudeEntry, 'env'), false);

      // New default entries are ok.
      assert.equal(describeMcpEntry({ targetId: 'antigravity', homeDir: home }).status, 'ok');
      assert.equal(describeMcpEntry({ targetId: 'antigravity-cli', homeDir: home }).status, 'ok');

      // New passthrough entry with default env is ok.
      const passRes = setupMcpEntries({
        agents: 'antigravity',
        homeDir: home,
        directNode: false,
        catalogLimit: 0,
        force: true,
      });
      assert.equal(passRes.ok, true);
      assert.deepEqual(JSON.parse(readFileSync(agPath, 'utf8')).mcpServers.codemode.env, {
        CODEMODE_MAX_OUTPUT_CHARS: '7500',
      });
      assert.equal(describeMcpEntry({ targetId: 'antigravity', homeDir: home }).status, 'ok');

      // Legacy entry without env is still accepted as ok (no spurious doctor drift).
      writeFileSync(agPath, JSON.stringify({
        mcpServers: {
          codemode: { command: 'mcp-code-mode', args: ['--serve-mcp'] },
        },
      }, null, 2), 'utf8');
      assert.equal(describeMcpEntry({ targetId: 'antigravity', homeDir: home }).status, 'ok');

      // Tampered env is flagged as differs.
      writeFileSync(agPath, JSON.stringify({
        mcpServers: {
          codemode: {
            command: 'mcp-code-mode',
            args: ['--serve-mcp'],
            env: { CODEMODE_MAX_OUTPUT_CHARS: '99999' },
          },
        },
      }, null, 2), 'utf8');
      assert.equal(describeMcpEntry({ targetId: 'antigravity', homeDir: home }).status, 'differs');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
