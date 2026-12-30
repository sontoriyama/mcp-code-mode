import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildRerunCommand,
  detectTestRunner,
  parseRunnerOutput,
} from '../src/recipe-runners.mjs';

const CLI_PATH = resolve('src/cli.mjs');

test('npm exec --package <pkg> is unwrapped for both spellings', () => {
  assert.equal(detectTestRunner(['npm', 'exec', '--package', '@playwright/test', '--', 'playwright', 'test']), 'playwright');
  assert.equal(detectTestRunner(['npm', 'exec', '--package=@playwright/test', '--', 'playwright', 'test']), 'playwright');
});

test('a suite-level crash (file name only) never becomes a -t name filter', () => {
  const report = {
    numPassedTests: 0,
    numFailedTests: 0,
    numTotalTests: 0,
    testResults: [{
      name: '/project/auth.test.js',
      status: 'failed',
      assertionResults: [],
      message: 'SyntaxError: Unexpected token',
    }],
  };
  const parsed = parseRunnerOutput('vitest', ['vitest', 'run'], JSON.stringify(report), '', { scrubFn: (t) => t });
  assert.equal(parsed.failingTests.length, 1);
  assert.equal(parsed.failingTests[0].suiteLevel, true);
  const rerun = buildRerunCommand('vitest', ['vitest', 'run'], parsed.failingTests);
  assert.equal(rerun.filtered, false);
  assert.equal(rerun.fallbackFullCommand, true);
  assert.deepEqual(rerun.command, ['vitest', 'run']);
});

test('vitest inline and detailed failure lines merge into one entry', () => {
  const text = [
    '× math > adds 12ms',
    'FAIL  src/a.test.ts > math > adds',
    'AssertionError: expected 2',
    'Tests  1 failed | 0 passed (1)',
  ].join('\n');
  const parsed = parseRunnerOutput('vitest', ['vitest', 'run'], text, '', { scrubFn: (t) => t });
  assert.equal(parsed.failingTests.length, 1);
  assert.equal(parsed.failingTests[0].file, 'src/a.test.ts');
});

test('playwright uses the test outcome, not the last attempt status', () => {
  const report = {
    suites: [{
      specs: [
        { title: 'expected failure', file: 'a.spec.ts', line: 1, tests: [{ status: 'expected', results: [{ status: 'failed' }] }] },
        { title: 'unexpectedly passing', file: 'b.spec.ts', line: 2, tests: [{ status: 'unexpected', results: [{ status: 'passed' }] }] },
      ],
    }],
  };
  const parsed = parseRunnerOutput('playwright', ['playwright', 'test'], JSON.stringify(report), '', { scrubFn: (t) => t });
  assert.deepEqual(parsed.counts, { passed: 1, failed: 1, total: 2 });
  assert.equal(parsed.failingTests.length, 1);
  assert.equal(parsed.failingTests[0].rawName, 'unexpectedly passing');
});

test('JSON test names keep literal separators in the -t filter', () => {
  const report = {
    numPassedTests: 0,
    numFailedTests: 1,
    numTotalTests: 1,
    testResults: [{
      name: 'a.test.ts',
      status: 'failed',
      assertionResults: [{ fullName: 'a > b', status: 'failed' }],
    }],
  };
  const parsed = parseRunnerOutput('vitest', ['vitest', 'run'], JSON.stringify(report), '', { scrubFn: (t) => t });
  const rerun = buildRerunCommand('vitest', ['vitest', 'run'], parsed.failingTests);
  assert.equal(rerun.filtered, true);
  assert.ok(rerun.command.some((arg) => arg.includes('a > b')), JSON.stringify(rerun.command));
});

test('the -t filter is inserted after the runner executable, not before npm exec --', () => {
  const rerun = buildRerunCommand('jest', ['npm', 'exec', '--', 'jest'], [{ rawName: 'works', name: 'works', fromJson: true }]);
  assert.equal(rerun.filtered, true);
  assert.deepEqual(rerun.command.slice(0, 5), ['npm', 'exec', '--', 'jest', '-t']);
});

test('playwright reruns by recorded failing files, never by shared --last-failed state', () => {
  const rerun = buildRerunCommand('playwright', ['playwright', 'test', '--reporter=json'], [
    { rawName: 'x', name: 'x', file: 'tests/a.spec.ts' },
    { rawName: 'y', name: 'y', file: 'tests/b.spec.ts' },
  ]);
  assert.equal(rerun.filtered, true);
  assert.ok(!rerun.command.includes('--last-failed'));
  assert.deepEqual(rerun.command.slice(-2), ['tests/a.spec.ts', 'tests/b.spec.ts']);
  const noFiles = buildRerunCommand('playwright', ['playwright', 'test'], [{ rawName: 'x', name: 'x' }]);
  assert.equal(noFiles.filtered, false);
});

test('CLI rejects an empty --keep-direct list', () => {
  assert.throws(
    () => execFileSync(process.execPath, [CLI_PATH, 'migrate', '--absorb-mcps', '--keep-direct', ',,,', '--apply'], { stdio: 'pipe' }),
    (err) => /--keep-direct requires a comma-separated list/.test(String(err.stderr ?? '')),
  );
});

test('CLI accepts --agents for migrate instead of demanding --setup', () => {
  const home = mkdtempSync(join(tmpdir(), 'codemode-cr-cli-'));
  try {
    const out = execFileSync(process.execPath, [CLI_PATH, 'migrate', '--absorb-mcps', '--agents', 'claude', '--json'], {
      stdio: 'pipe',
      env: { ...process.env, USERPROFILE: home, HOME: home },
    });
    const report = JSON.parse(String(out));
    assert.equal(report.ok, true);
    assert.equal(report.mode, 'dry-run');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
