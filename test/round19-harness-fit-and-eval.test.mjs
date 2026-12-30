import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildHarnessReport, formatHarnessReportMarkdown, parseArgs } from '../scripts/harness-probe.mjs';
import { executeProgram } from '../src/executor.mjs';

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
      stdout: '1. DISPONIBLE: si',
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

test('R19 harness-probe --report: prefers the saved probe type and expectation over the current manifest', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r19-probe-saved-'));
  try {
    const runDir = join(root, 'bank', 'runs', '20261230-020000');
    mkdirSync(runDir, { recursive: true });
    // Failed connection probe recorded with its own expectation.
    writeFileSync(join(runDir, 'beta.json'), JSON.stringify({
      harness: 'beta',
      probe: 'connection',
      connectExpect: 'codemode connected',
      runId: '20261230-020000',
      finishedAt: '2026-12-30T02:00:00.000Z',
      exitCode: 0,
      stdout: 'codemode failed',
      stderr: '',
    }));
    // Prompt probe recorded before the manifest row was switched to a connection probe.
    writeFileSync(join(runDir, 'alpha.json'), JSON.stringify({
      harness: 'alpha',
      probe: 'prompt',
      runId: '20261230-020000',
      finishedAt: '2026-12-30T02:00:00.000Z',
      exitCode: 0,
      stdout: '1. DISPONIBLE: si',
      stderr: '',
    }));
    // Older record without a probe field: the manifest is the documented fallback.
    writeFileSync(join(runDir, 'legacy.json'), JSON.stringify({
      harness: 'legacy',
      runId: '20261230-020000',
      finishedAt: '2026-12-30T02:00:00.000Z',
      exitCode: 0,
      stdout: 'codemode connected',
      stderr: '',
    }));

    const manifest = {
      harnesses: [
        { id: 'alpha', label: 'Alpha', bin: 'alpha', connectArgs: ['mcp', 'list'], connectExpect: 'codemode connected', mcpTarget: 'claude' },
        // Changing only the manifest expectation must not flip the saved failed run to pass.
        { id: 'beta', label: 'Beta', bin: 'beta', connectArgs: ['mcp', 'list'], connectExpect: 'codemode', mcpTarget: 'kilo-code' },
        { id: 'legacy', label: 'Legacy', bin: 'legacy', connectArgs: ['mcp', 'list'], connectExpect: 'codemode connected', mcpTarget: 'codex' },
      ],
    };
    const report = buildHarnessReport(manifest, join(root, 'bank'));
    const byId = Object.fromEntries(report.rows.map((r) => [r.id, r]));
    assert.equal(byId.beta.status, 'Probed (negative)', 'saved connectExpect codemode connected must still fail against codemode failed');
    assert.equal(byId.beta.probe, 'connection');
    assert.equal(byId.alpha.status, 'Probed (pass)', 'saved prompt probe must not be reclassified by the manifest');
    assert.equal(byId.alpha.probe, 'prompt');
    assert.equal(byId.legacy.status, 'Probed (pass)', 'records without probe/connectExpect fall back to the manifest');
    assert.equal(byId.legacy.probe, 'connection');
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R19 harness-probe --report: prompt probes use the reported DISPONIBLE verdict, not only exit 0', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r19-probe-verdict-'));
  try {
    const runDir = join(root, 'bank', 'runs', '20261230-030000');
    mkdirSync(runDir, { recursive: true });
    const records = {
      unavailable: { exitCode: 0, stdout: '1. DISPONIBLE: no\n2. SI NO: no configurado\n', stderr: '' },
      available: { exitCode: 0, stdout: '1. DISPONIBLE: si\n3. SUMA: 5050\n', stderr: '' },
      custom: { exitCode: 0, stdout: 'custom prompt finished', stderr: '' },
      failed: { exitCode: 1, stdout: '1. DISPONIBLE: si', stderr: 'boom' },
    };
    for (const [id, fields] of Object.entries(records)) {
      writeFileSync(join(runDir, `${id}.json`), JSON.stringify({
        harness: id,
        probe: 'prompt',
        runId: '20261230-030000',
        finishedAt: '2026-12-30T03:00:00.000Z',
        ...fields,
      }));
    }
    const manifest = {
      harnesses: Object.keys(records).map((id) => ({ id, label: id, bin: id, headless: ['-p', '{prompt}'], mcpTarget: 'claude' })),
    };
    const report = buildHarnessReport(manifest, join(root, 'bank'));
    const byId = Object.fromEntries(report.rows.map((r) => [r.id, r]));
    assert.equal(byId.unavailable.status, 'Probed (negative)');
    assert.equal(byId.available.status, 'Probed (pass)');
    assert.equal(byId.custom.status, 'Probed (inconclusive)');
    assert.equal(byId.failed.status, 'Probed (negative)');
    assert.match(formatHarnessReportMarkdown(report), /Probed \(inconclusive\)/);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R19 inline-worker: a pre-aborted per-call signal rejects before dispatch in both modes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r19-inline-abort-'));
  try {
    for (const inlineWorker of [false, true]) {
      const marker = join(root, `marker-${inlineWorker ? 'worker' : 'inproc'}.txt`);
      const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`;
      const outcome = await executeProgram({
        mode: 'code',
        source: `
          const ctrl = new AbortController();
          ctrl.abort(new Error('caller cancelled'));
          try {
            const r = await execResult('node.abort', args.node, ['-e', args.script], { signal: ctrl.signal });
            return { spawned: true, r };
          } catch (err) {
            return { name: err.name, causeCode: err.cause?.code, message: err.message };
          }
        `,
        args: { node: process.execPath, script },
        version: '0.0.0',
        inlineWorker,
        log: () => {},
      });
      assert.equal(outcome.ok, true, JSON.stringify(outcome.envelope.error));
      assert.equal(outcome.envelope.result.spawned, undefined, `inlineWorker=${inlineWorker} must not spawn`);
      assert.equal(outcome.envelope.result.name, 'ToolCallError');
      assert.equal(outcome.envelope.result.causeCode, 'ABORT_ERR');
      assert.equal(existsSync(marker), false, `inlineWorker=${inlineWorker} must not run the command`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R19 inline-worker: a later per-call abort cancels the in-flight call and kills the child', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r19-inline-late-abort-'));
  try {
    const marker = join(root, 'completed.txt');
    const script = `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'completed'), 400)`;
    const outcome = await executeProgram({
      mode: 'code',
      source: `
        const ctrl = new AbortController();
        const started = Date.now();
        setTimeout(() => ctrl.abort(new Error('caller cancelled')), 80);
        try {
          const r = await execResult('node.late-abort', args.node, ['-e', args.script], { signal: ctrl.signal });
          return { resolved: true, r };
        } catch (err) {
          return { name: err.name, causeCode: err.cause?.code, elapsedMs: Date.now() - started };
        }
      `,
      args: { node: process.execPath, script },
      version: '0.0.0',
      inlineWorker: true,
      log: () => {},
    });
    assert.equal(outcome.ok, true, JSON.stringify(outcome.envelope.error));
    const result = outcome.envelope.result;
    assert.equal(result.resolved, undefined, 'the in-flight call must reject on abort');
    assert.equal(result.name, 'ToolCallError');
    assert.equal(result.causeCode, 'ABORT_ERR');
    assert.ok(result.elapsedMs < 350, `abort should reject promptly, got ${result.elapsedMs}ms`);
    // Give the child time to finish its 400ms timer if it was not killed.
    await new Promise((resolveWait) => setTimeout(resolveWait, 600));
    assert.equal(existsSync(marker), false, 'the spawned child must be killed before completing');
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
