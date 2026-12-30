import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildHarnessReport, formatHarnessReportMarkdown, parseArgs } from '../scripts/harness-probe.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PROBE_SCRIPT = join(REPO_ROOT, 'scripts', 'harness-probe.mjs');
const EVAL_SCRIPT = join(REPO_ROOT, 'bench', 'task-eval.mjs');

test('R19 harness-probe --report: marks empty bank as Unmeasured and summarizes probed pass/negative runs', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r19-probe-'));
  try {
    const manifest = {
      harnesses: [
        { id: 'alpha', label: 'Alpha CLI', bin: 'alpha', headless: ['-p', '{prompt}'], mcpTarget: 'claude' },
        { id: 'beta', label: 'Beta CLI', bin: 'beta', connectArgs: ['mcp', 'list'], connectExpect: 'codemode connected', mcpTarget: 'kilo-code' },
        { id: 'gamma', label: 'Gamma CLI', bin: 'gamma', headless: ['-p', '{prompt}'], mcpTarget: 'codex' },
      ],
    };
    const emptyReport = buildHarnessReport(manifest, join(root, 'missing-bank'));
    assert.equal(emptyReport.rows.length, 3);
    assert.ok(emptyReport.rows.every((r) => r.status === 'Unmeasured'));
    assert.match(formatHarnessReportMarkdown(emptyReport), /Unmeasured/);

    // Synthetic bank with one pass and one negative connection probe.
    const runDir = join(root, 'bank', 'runs', '20261230-010000');
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, 'alpha.json'), JSON.stringify({
      harness: 'alpha',
      label: 'Alpha CLI',
      probe: 'prompt',
      runId: '20261230-010000',
      finishedAt: '2026-12-30T01:00:05.000Z',
      version: { ok: true, version: '1.2.3' },
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
    }));
    writeFileSync(join(runDir, 'beta.json'), JSON.stringify({
      harness: 'beta',
      label: 'Beta CLI',
      probe: 'connection',
      runId: '20261230-010000',
      finishedAt: '2026-12-30T01:00:10.000Z',
      version: { ok: true, version: '2.0.0' },
      exitCode: 0,
      stdout: 'codemode failed',
      stderr: '',
    }));

    const report = buildHarnessReport(manifest, join(root, 'bank'));
    const byId = Object.fromEntries(report.rows.map((r) => [r.id, r]));
    assert.equal(byId.alpha.status, 'Probed (pass)');
    assert.equal(byId.alpha.version, '1.2.3');
    assert.equal(byId.beta.status, 'Probed (negative)');
    assert.equal(byId.gamma.status, 'Unmeasured');

    const md = formatHarnessReportMarkdown(report);
    assert.match(md, /Probed \(pass\)/);
    assert.match(md, /Probed \(negative\)/);
    assert.match(md, /Unmeasured/);

    // CLI flag parsing.
    const parsed = parseArgs(['--report', '--markdown', '--bank', join(root, 'bank')]);
    assert.equal(parsed.mode, 'report');
    assert.equal(parsed.markdown, true);

    const cliRes = spawnSync(process.execPath, [PROBE_SCRIPT, '--report', '--bank', join(root, 'bank')], {
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(cliRes.status, 0, cliRes.stderr);
    const json = JSON.parse(cliRes.stdout);
    assert.ok(Array.isArray(json.rows));
    assert.ok(json.rows.every((r) => r.status === 'Unmeasured'));
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R19 bench/task-eval.mjs: runs deterministic offline pass@1 and median turns eval', () => {
  const jsonRes = spawnSync(process.execPath, [EVAL_SCRIPT, '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const report = JSON.parse(jsonRes.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.offline_deterministic, true);
  assert.ok(report.total >= 6);
  assert.equal(report.passed, report.total);
  assert.equal(report.passAt1, 1);
  assert.equal(report.medianTurns, 1);
  assert.ok(typeof report.totalDurationMs === 'number' && report.totalDurationMs >= 0);
  assert.equal(report.tasks.length, report.total);
  assert.ok(report.tasks.every((t) => t.passed === true && t.turns === 1));

  const mdRes = spawnSync(process.execPath, [EVAL_SCRIPT, '--markdown'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(mdRes.status, 0, mdRes.stderr);
  assert.match(mdRes.stdout, /pass@1/);
  assert.match(mdRes.stdout, /median/i);
  assert.match(mdRes.stdout, /offline_deterministic/i);
});
