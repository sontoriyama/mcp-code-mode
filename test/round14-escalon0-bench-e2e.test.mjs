// Escalón 0 (v2.34.0) S3: reproducible one-command E2E workflow benchmark.
// Deterministic and offline: no provider tokenizer is used, so the report must
// keep measured token counts explicitly unmeasured and label every chars/4
// estimate as such (I5).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { E2E_SECRET } from '../bench/fixtures/e2e-fixture-data.mjs';

const SCRIPT = resolve('bench/e2e-workflow.mjs');

function runBench(args) {
  const env = { ...process.env };
  delete env.MCP_CODE_MODE_PLUGIN_DIRS;
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: resolve('.'),
    encoding: 'utf8',
    env,
    timeout: 120000,
    maxBuffer: 20 * 1024 * 1024,
  });
}

test('bench e2e --json separates measured from estimated chars/4 and proves workflow invariants', { timeout: 120000 }, () => {
  const res = runBench(['--json']);
  assert.equal(res.status, 0, `bench failed: ${res.stderr || res.stdout}`);
  assert.equal(res.stderr, '', 'json mode must not write progress noise to stderr');
  const report = JSON.parse(res.stdout.trim());

  // I5: without --provider, measured is explicitly false/not measured.
  assert.equal(report.measured.measured, false);
  assert.equal(report.measured.provider, null);
  assert.match(report.measured.method, /not measured/i);
  assert.equal(report.measured.figures, null);

  // Estimated section carries every token figure labelled with its method.
  assert.equal(typeof report.estimated, 'object');
  assert.match(report.estimated.method, /chars\/4/);
  assert.ok(Object.keys(report.estimated.figures).length > 0);
  for (const [name, figure] of Object.entries(report.estimated.figures)) {
    assert.ok(figure.chars > 0, `${name} must report chars`);
    assert.equal(figure.tokens.method, 'est. (chars/4)', `${name} must label its estimation method`);
    assert.equal(figure.tokens.value, Math.ceil(figure.chars / 4));
  }

  // Projection step: raw ARIA vs projected view with real savings.
  const projection = report.workflow.projection;
  assert.ok(projection.beforeChars > projection.afterChars, 'projection must reduce characters');
  assert.ok(projection.savedChars > 0);
  assert.ok(projection.savedPct > 0);
  assert.ok(projection.foldedNodes > 0, 'static branches must be folded');
  assert.match(projection.method, /projectAriaSnapshot/);

  // Controlled destructiveHint block inside run_code.
  const destructive = report.workflow.destructive;
  assert.equal(destructive.blocked, true);
  assert.equal(destructive.code, 'DESTRUCTIVE_TOOL_BLOCKED');
  assert.match(destructive.message, /^tool "[^"]*delete_issue" is declared destructive/);
  assert.equal(destructive.upstreamCalls, 0, 'a blocked destructive tool must never reach the upstream server');

  // Noisy test runner step went through the new normalizer and spill search ranked a hit.
  assert.ok(report.workflow.testRunner.normalized.ansiSequences > 0);
  assert.ok(report.workflow.testRunner.normalized.carriageReturns > 0);
  assert.ok(report.workflow.testRunner.normalized.duplicateLines > 0);
  assert.ok(report.workflow.testRunner.normalized.vendorFramesFolded > 0);
  assert.ok(report.workflow.spillSearch.total > 0);
  assert.ok(report.workflow.spillSearch.top.score > 0);
  assert.match(report.workflow.spillSearch.top.text, /billing-worker|readiness|timeout/i);

  // Redaction before spill and no secret leak in the report.
  assert.equal(report.workflow.redaction.secretInSpill, false);
  assert.equal(report.workflow.redaction.redactedMarkerInSpill, true);
  assert.ok(!res.stdout.includes(E2E_SECRET), 'raw secret must never reach the report');

  // The E2E comparison itself is coherent.
  assert.ok(report.workflow.turns.codemode < report.workflow.turns.direct);
  assert.ok(report.estimated.figures.codemodeView.chars < report.estimated.figures.directPayload.chars);
});

test('bench e2e rejects unknown flags, stray positionals, and missing option values with exit 2', () => {
  const cases = [
    [['--bogus'], /unknown option: --bogus/i],
    [['stray-positional'], /unexpected argument: stray-positional/i],
    [['--out'], /--out requires a value/i],
    [['--out='], /--out requires a value/i],
    [['--out', '--json'], /--out requires a value/i],
    [['--provider'], /--provider requires a value/i],
    [['--provider='], /--provider requires a value/i],
    [['--provider', 'openai'], /unsupported --provider/i],
  ];
  for (const [args, pattern] of cases) {
    const res = runBench(args);
    assert.equal(res.status, 2, `expected exit 2 for [${args.join(' ')}], got status=${res.status} stderr=${res.stderr}`);
    assert.equal(res.stdout, '', `usage errors must not write a report for [${args.join(' ')}]`);
    assert.match(res.stderr, pattern);
  }
});

test('bench e2e --out resolves relative to cwd and creates missing parent directories', { timeout: 120000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-e2e-out-'));
  try {
    const outFile = join(dir, 'nested', 'reports', 'e2e.md');
    const res = runBench(['--markdown', '--out', outFile]);
    assert.equal(res.status, 0, `bench failed: ${res.stderr || res.stdout}`);
    assert.ok(existsSync(outFile), '--out must create missing parent directories and write the file');
    assert.ok(res.stdout.includes('E2E workflow benchmark'), 'markdown report still goes to stdout');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bench e2e --markdown renders both token sections and a workflow summary', { timeout: 120000 }, () => {
  const res = runBench(['--markdown']);
  assert.equal(res.status, 0, `bench failed: ${res.stderr || res.stdout}`);
  const md = res.stdout;
  assert.ok(md.includes('Measured — provider count_tokens'), 'markdown must carry the measured section');
  assert.ok(md.includes('Estimated — chars/4 (not measured)'), 'markdown must carry the estimated section');
  assert.match(md, /not measured/i);
  assert.match(md, /DESTRUCTIVE_TOOL_BLOCKED/);
  assert.match(md, /projection/i);
  assert.match(md, /turns/i);
  assert.match(md, /payload/i);
  assert.ok(!md.includes(E2E_SECRET), 'raw secret must never reach markdown output');
});
