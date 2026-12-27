import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ALREADY_WRAPPED_RE,
  NOISY_RULES,
  VALID_ENFORCE_MODES,
  VERSION_OR_HELP_ONLY_RE,
  buildWrapperCommand,
  classifyNoisyCommand,
  extractGhRepo,
  findFirstUnquotedCompoundIndex,
  isEnforceBypassed,
  matchGhRunLogSegment,
} from '../src/recipe-rules.mjs';
import * as recipeRules from '../src/recipe-rules.mjs';
import * as hookEnforce from '../src/hook-enforce.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

test('R11l recipe-rules: shared classifyNoisyCommand rewrites simple noisy commands', () => {
  const npm = classifyNoisyCommand('npm test');
  assert.deepEqual(npm, {
    recipe: 'test',
    suggestedCommand: 'mcp-code-mode test -- npm test',
    canRewrite: true,
  });

  const cases = [
    ['pytest -q', 'test'],
    ['go test ./...', 'test'],
    ['cargo test', 'test'],
    ['npm run build', 'build'],
  ];
  for (const [cmd, recipe] of cases) {
    const res = classifyNoisyCommand(cmd);
    assert.ok(res, `expected "${cmd}" to be classified`);
    assert.equal(res.recipe, recipe, `wrong recipe for "${cmd}"`);
    assert.equal(res.suggestedCommand, `mcp-code-mode ${recipe} -- ${cmd}`);
    assert.equal(res.canRewrite, true, `simple "${cmd}" should be rewritable`);
  }

  assert.equal(buildWrapperCommand('test', 'npm test'), 'mcp-code-mode test -- npm test');
  assert.equal(buildWrapperCommand('build', '  npm run build  '), 'mcp-code-mode build -- npm run build');
});

test('R11l recipe-rules: gh-ci log dumps are deny-only with the exact gh-ci suggestion', () => {
  const res = classifyNoisyCommand('gh run view 123 --log');
  assert.equal(res.recipe, 'gh-ci');
  assert.equal(res.suggestedCommand, 'mcp-code-mode gh-ci');
  assert.equal(res.canRewrite, false);

  const repo = classifyNoisyCommand('gh run view 123 --log -R owner/repo');
  assert.equal(repo.suggestedCommand, 'mcp-code-mode gh-ci owner/repo');
  assert.equal(repo.canRewrite, false);

  assert.equal(matchGhRunLogSegment('gh run view 123 --log'), true);
  assert.equal(extractGhRepo('gh run view 123 --log -R owner/repo'), 'owner/repo');
});

test('R11l recipe-rules: already-wrapped, version-only and compound commands', () => {
  assert.equal(classifyNoisyCommand('mcp-code-mode test -- npm test'), null);
  assert.equal(classifyNoisyCommand('npm test --version'), null);

  const compound = classifyNoisyCommand('npm test && echo hi');
  assert.ok(compound, 'compound shell command must still be classified');
  assert.equal(compound.recipe, 'test');
  assert.equal(compound.canRewrite, false);
  assert.equal(compound.suggestedCommand, 'mcp-code-mode test -- npm test && echo hi');

  assert.equal(findFirstUnquotedCompoundIndex('npm test && echo hi'), 'npm test '.length);
  assert.equal(findFirstUnquotedCompoundIndex('pytest -k "a || b"'), -1);
});

test('R11l recipe-rules: shared regex/rule constants are exported and frozen', () => {
  assert.ok(Array.isArray(NOISY_RULES) && NOISY_RULES.length > 0);
  assert.ok(Object.isFrozen(NOISY_RULES));
  for (const rule of NOISY_RULES) {
    assert.equal(typeof rule.recipe, 'string');
    assert.ok(rule.re instanceof RegExp);
  }
  assert.ok(ALREADY_WRAPPED_RE instanceof RegExp);
  assert.ok(VERSION_OR_HELP_ONLY_RE instanceof RegExp);
  assert.deepEqual(VALID_ENFORCE_MODES, ['deny', 'rewrite']);
});

test('R11l recipe-rules: CODEMODE_ENFORCE bypass values (no import side effects)', () => {
  for (const val of ['0', 'off', 'OFF', 'false', 'False', 'no']) {
    assert.equal(isEnforceBypassed({ CODEMODE_ENFORCE: val }), true, `expected bypass for ${val}`);
  }
  assert.equal(isEnforceBypassed({}), false, 'undefined CODEMODE_ENFORCE must not bypass');
  assert.equal(isEnforceBypassed({ CODEMODE_ENFORCE: '1' }), false);

  const url = pathToFileURL(resolve(REPO_ROOT, 'src', 'recipe-rules.mjs')).href;
  const script = `const m = await import(${JSON.stringify(url)});
if (typeof m.classifyNoisyCommand !== 'function') process.exit(3);
if (m.isEnforceBypassed({ CODEMODE_ENFORCE: '0' }) !== true) process.exit(4);
if (m.isEnforceBypassed({}) !== false) process.exit(5);`;
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
  });
  assert.equal(stdout, '', 'importing recipe-rules.mjs must not produce output');
});

test('R11l recipe-rules: hook-enforce re-exports the very same objects (single source of truth)', () => {
  assert.equal(hookEnforce.classifyNoisyCommand, recipeRules.classifyNoisyCommand);
  assert.equal(hookEnforce.isEnforceBypassed, recipeRules.isEnforceBypassed);
  assert.equal(hookEnforce.VALID_ENFORCE_MODES, VALID_ENFORCE_MODES);
  assert.deepEqual(hookEnforce.VALID_HOOK_TARGETS, ['claude', 'codex', 'gemini']);
  assert.deepEqual(hookEnforce.ENFORCE_HOOK_TARGETS, ['claude', 'codex']);
  for (const name of [
    'VALID_HOOK_TARGETS',
    'ENFORCE_HOOK_TARGETS',
    'VALID_ENFORCE_MODES',
    'isEnforceBypassed',
    'classifyNoisyCommand',
    'renderHookConfig',
    'evaluatePreToolUseHook',
    'probeInstalledHooks',
  ]) {
    assert.ok(hookEnforce[name] !== undefined, `hook-enforce must re-export ${name}`);
  }
});
