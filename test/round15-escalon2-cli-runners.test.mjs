import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRerunCommand,
  detectTestRunner,
  parseRunnerOutput,
} from '../src/recipe-runners.mjs';
import {
  WRAP_PRESETS,
  compileWrapGrep,
  executeRecipe,
  resolveAutoWrapPreset,
} from '../src/recipes.mjs';
import { classifyNoisyCommand } from '../src/recipe-rules.mjs';

describe('Escalón 2 Block 1: JS/TS native test runners', () => {
  it('detects vitest, jest, playwright, and bun test (direct and wrapped)', () => {
    assert.equal(detectTestRunner(['vitest', 'run']), 'vitest');
    assert.equal(detectTestRunner(['npx', 'vitest', 'run']), 'vitest');
    assert.equal(detectTestRunner(['pnpm', 'exec', 'vitest']), 'vitest');
    assert.equal(detectTestRunner(['bunx', 'vitest']), 'vitest');

    assert.equal(detectTestRunner(['jest', '--json']), 'jest');
    assert.equal(detectTestRunner(['npx', '-y', 'jest']), 'jest');

    assert.equal(detectTestRunner(['playwright', 'test']), 'playwright');
    assert.equal(detectTestRunner(['npx', 'playwright', 'test', '--reporter=json']), 'playwright');
    assert.equal(detectTestRunner(['pnpm', 'exec', 'playwright', 'test']), 'playwright');

    assert.equal(detectTestRunner(['bun', 'test']), 'bun-test');
    assert.equal(detectTestRunner(['bun', 'run', 'build']), null);
  });

  it('parses vitest JSON and ANSI text output with redaction', () => {
    const jsonOut = JSON.stringify({
      numPassedTests: 3,
      numFailedTests: 1,
      numTotalTests: 4,
      testResults: [
        {
          name: 'src/auth.test.ts',
          status: 'failed',
          assertionResults: [
            {
              fullName: 'auth rejects expired token',
              status: 'failed',
              location: { line: 42 },
              failureMessages: ['AssertionError: expected 401 with SECRET_TOKEN'],
            },
          ],
        },
      ],
    });
    const parsedJson = parseRunnerOutput('vitest', ['vitest', 'run'], jsonOut, '', {
      scrubFn: (t) => t.replace('SECRET_TOKEN', '[redacted]'),
    });
    assert.deepEqual(parsedJson.counts, { passed: 3, failed: 1, total: 4 });
    assert.equal(parsedJson.failingTests.length, 1);
    assert.equal(parsedJson.failingTests[0].file, 'src/auth.test.ts');
    assert.equal(parsedJson.failingTests[0].line, 42);
    assert.ok(parsedJson.failingTests[0].message.includes('[redacted]'));

    const textOut = [
      '\x1B[31m FAIL \x1B[0m src/math.test.ts > math > adds numbers',
      'AssertionError: expected 3 to be 4',
      ' Tests  1 failed | 5 passed (6)',
    ].join('\n');
    const parsedText = parseRunnerOutput('vitest', ['vitest', 'run'], textOut, '');
    assert.deepEqual(parsedText.counts, { passed: 5, failed: 1, total: 6 });
    assert.equal(parsedText.failingTests.length, 1);
    assert.equal(parsedText.failingTests[0].file, 'src/math.test.ts');
    assert.equal(parsedText.failingTests[0].rawName, 'math > adds numbers');
  });

  it('parses jest JSON and text output', () => {
    const textOut = [
      'FAIL src/user.test.js',
      '  ● User › validates email',
      '    expect(received).toBe(expected)',
      'Tests:       1 failed, 9 passed, 10 total',
    ].join('\n');
    const parsed = parseRunnerOutput('jest', ['jest'], textOut, '');
    assert.deepEqual(parsed.counts, { passed: 9, failed: 1, total: 10 });
    assert.equal(parsed.failingTests.length, 1);
    assert.equal(parsed.failingTests[0].file, 'src/user.test.js');
    assert.equal(parsed.failingTests[0].rawName, 'User validates email');
  });

  it('parses playwright JSON and list text output', () => {
    const jsonOut = JSON.stringify({
      suites: [
        {
          title: 'login.spec.ts',
          specs: [
            {
              title: 'shows error on bad password',
              file: 'tests/login.spec.ts',
              line: 18,
              tests: [
                {
                  results: [{ status: 'failed', error: { message: 'Timeout 5000ms exceeded' } }],
                },
              ],
            },
            {
              title: 'loads login form',
              file: 'tests/login.spec.ts',
              line: 5,
              tests: [{ results: [{ status: 'passed' }] }],
            },
          ],
        },
      ],
    });
    const parsedJson = parseRunnerOutput('playwright', ['playwright', 'test'], jsonOut, '');
    assert.deepEqual(parsedJson.counts, { passed: 1, failed: 1, total: 2 });
    assert.equal(parsedJson.failingTests.length, 1);
    assert.equal(parsedJson.failingTests[0].file, 'tests/login.spec.ts');
    assert.equal(parsedJson.failingTests[0].line, 18);

    const textOut = [
      '  1) [chromium] › tests/home.spec.ts:24:3 › Home › renders hero',
      '  1 failed',
      '  4 passed (3.2s)',
    ].join('\n');
    const parsedText = parseRunnerOutput('playwright', ['playwright', 'test'], textOut, '');
    assert.deepEqual(parsedText.counts, { passed: 4, failed: 1, total: 5 });
    assert.equal(parsedText.failingTests[0].file, 'tests/home.spec.ts');
    assert.equal(parsedText.failingTests[0].line, 24);
  });

  it('parses bun test output', () => {
    const out = [
      '(pass) math > adds [0.12ms]',
      '(fail) math > divides by zero [0.45ms]',
      ' 4 pass',
      ' 1 fail',
    ].join('\n');
    const parsed = parseRunnerOutput('bun-test', ['bun', 'test'], out, '');
    assert.deepEqual(parsed.counts, { passed: 4, failed: 1, total: 5 });
    assert.equal(parsed.failingTests.length, 1);
    assert.equal(parsed.failingTests[0].rawName, 'math > divides by zero');
  });

  it('builds safe rerun commands and refuses unsafe playwright/bun reruns', () => {
    const vitestRerun = buildRerunCommand(
      'vitest',
      ['npx', 'vitest', 'run', '-t', 'old'],
      [{ rawName: 'math > adds numbers' }],
    );
    assert.equal(vitestRerun.filtered, true);
    assert.deepEqual(vitestRerun.command, ['npx', 'vitest', 'run', '-t', '(?:math adds numbers)']);

    const jestRerun = buildRerunCommand(
      'jest',
      ['jest', '--testNamePattern=old'],
      [{ rawName: 'User validates email' }],
    );
    assert.equal(jestRerun.filtered, true);
    assert.deepEqual(jestRerun.command, ['jest', '-t', '(?:User validates email)']);

    // Playwright's shared .last-run.json is not command-specific: without a recorded file the
    // rerun falls back to the full command instead of selecting another command's failures.
    const pwRerun = buildRerunCommand('playwright', ['npx', 'playwright', 'test'], [{ rawName: 'login' }]);
    assert.equal(pwRerun.filtered, false);
    assert.equal(pwRerun.fallbackFullCommand, true);
    assert.deepEqual(pwRerun.command, ['npx', 'playwright', 'test']);

    const pwFilesRerun = buildRerunCommand('playwright', ['npx', 'playwright', 'test'], [{ rawName: 'login', file: 'tests/login.spec.ts' }]);
    assert.equal(pwFilesRerun.filtered, true);
    assert.deepEqual(pwFilesRerun.command, ['npx', 'playwright', 'test', 'tests/login.spec.ts']);

    for (const flag of ['--headed', '--ui', '--debug']) {
      const pwUnsafe = buildRerunCommand('playwright', ['npx', 'playwright', 'test', flag], [{ rawName: 'login' }]);
      assert.equal(pwUnsafe.filtered, false);
      assert.equal(pwUnsafe.fallbackFullCommand, true);
    }

    const bunRerun = buildRerunCommand('bun-test', ['bun', 'test'], [{ rawName: 'divides by zero' }]);
    assert.equal(bunRerun.filtered, false);
    assert.equal(bunRerun.fallbackFullCommand, true);
  });
});

describe('Escalón 2 Block 1: wrap --preset auto, docker-build, lint, and guard blocklist', () => {
  it('resolves deterministic presets from command tokens only', () => {
    assert.equal(resolveAutoWrapPreset(['git', 'diff', 'HEAD~1']).name, 'git-diff');
    assert.equal(resolveAutoWrapPreset(['git', 'show', 'HEAD']).name, 'git-diff');
    assert.equal(resolveAutoWrapPreset(['git', 'log', '-p']).name, 'git-log');
    assert.equal(resolveAutoWrapPreset(['git', 'status']).name, 'git-status');
    assert.equal(resolveAutoWrapPreset(['docker', 'build', '.']).name, 'docker-build');
    assert.equal(resolveAutoWrapPreset(['docker', 'buildx', 'build', '.']).name, 'docker-build');
    assert.equal(resolveAutoWrapPreset(['docker', 'compose', 'build']).name, 'docker-build');
    assert.equal(resolveAutoWrapPreset(['docker', 'logs', 'app']).name, 'docker-logs');
    assert.equal(resolveAutoWrapPreset(['npx', 'eslint', 'src']).name, 'lint');
    assert.equal(resolveAutoWrapPreset(['pnpm', '--filter', 'app', 'exec', 'eslint', '.']).name, 'lint');
    assert.equal(resolveAutoWrapPreset(['biome', 'check', '.']).name, 'biome');
    assert.equal(resolveAutoWrapPreset(['ruff', 'check', '.']).name, 'lint');
    assert.equal(resolveAutoWrapPreset(['mypy', 'src']).name, 'lint');
    assert.equal(resolveAutoWrapPreset(['curl', '-v', 'https://example.com']).name, 'curl-v');
    assert.equal(resolveAutoWrapPreset(['curl', 'https://example.com']).name, null);
    assert.equal(resolveAutoWrapPreset(['echo', 'hello']).name, null);
  });

  it('matches BuildKit errors in docker-build and eslint/biome/ruff/mypy in lint', () => {
    const dockerRe = compileWrapGrep(WRAP_PRESETS['docker-build'].grep);
    assert.ok(dockerRe.test('#12 ERROR: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1'));
    assert.ok(dockerRe.test('failed to solve: CANCELED'));

    const lintRe = compileWrapGrep(WRAP_PRESETS.lint.grep);
    assert.ok(lintRe.test('src/app.py:12:1: F401 `os` imported but unused'));
    assert.ok(lintRe.test('src/index.ts:4:2 lint/style/noVar'));
    assert.ok(lintRe.test('src/main.py:8: note: See https://mypy.readthedocs.io'));
    assert.ok(lintRe.test('src/a.ts(1,1): error TS2322: Type string is not assignable'));
  });

  it('emits resolved preset in wrap summary payload', async () => {
    const big = 'line\n'.repeat(500) + '#5 ERROR: failed to solve\n';
    const res = await executeRecipe({
      name: 'wrap',
      command: ['docker', 'build', '.'],
      resolvedPreset: 'docker-build',
      grep: WRAP_PRESETS['docker-build'].grep,
      thresholdBytes: 100,
      noSpill: true,
      spawnFn: async () => ({ exitCode: 1, signal: null, stdout: big, stderr: '' }),
    });
    assert.equal(res.passthrough, false);
    assert.equal(res.payload.preset, 'docker-build');
    assert.equal(res.payload.matches.length, 1);
  });

  it('does not auto-rewrite playwright test with --headed, --ui, or --debug', () => {
    assert.equal(classifyNoisyCommand('npx playwright test')?.recipe, 'test');
    assert.equal(classifyNoisyCommand('playwright test')?.recipe, 'test');
    assert.equal(classifyNoisyCommand('npx playwright test --headed'), null);
    assert.equal(classifyNoisyCommand('npx playwright test --ui'), null);
    assert.equal(classifyNoisyCommand('playwright test --debug'), null);
  });
});
