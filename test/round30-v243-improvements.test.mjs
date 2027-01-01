import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

const RUN_MJS = resolve('src/run.mjs');
const MCP_SERVER_SRC = readFileSync(resolve('src/mcp-server.mjs'), 'utf8');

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
