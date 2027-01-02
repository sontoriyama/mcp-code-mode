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
  parseShellCommand,
  splitShellSegments,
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
  assert.equal(compound.suggestedCommand, 'mcp-code-mode test -- npm test');

  assert.equal(findFirstUnquotedCompoundIndex('npm test && echo hi'), 'npm test '.length);
  assert.equal(findFirstUnquotedCompoundIndex('pytest -k "a || b"'), -1);
});

test('R11l/guard: colon script names and expanded verbose classes are classified', () => {
  for (const cmd of ['npm run test:fast', 'pnpm run test:unit', 'yarn run test:e2e']) {
    const res = classifyNoisyCommand(cmd);
    assert.ok(res, `expected "${cmd}" to be classified`);
    assert.equal(res.recipe, 'test');
    assert.equal(res.suggestedCommand, `mcp-code-mode test -- ${cmd}`);
    assert.equal(res.canRewrite, true);
  }
  const build = classifyNoisyCommand('npm run build:prod');
  assert.ok(build);
  assert.equal(build.recipe, 'build');
  assert.equal(build.suggestedCommand, 'mcp-code-mode build -- npm run build:prod');

  const lint = classifyNoisyCommand('npm run lint:fix');
  assert.ok(lint);
  assert.equal(lint.recipe, 'wrap');
  assert.equal(lint.suggestedCommand, 'mcp-code-mode wrap -- npm run lint:fix');

  for (const cmd of ['git diff', 'git log', 'git status', 'gh pr list --json number,title', 'docker logs app', 'kubectl logs pod/x', 'npm run build']) {
    const res = classifyNoisyCommand(cmd);
    assert.ok(res, `expected "${cmd}" to be classified`);
  }
  assert.equal(classifyNoisyCommand('git diff')?.recipe, 'wrap');
  assert.equal(classifyNoisyCommand('git log')?.recipe, 'wrap');
  assert.equal(classifyNoisyCommand('git status')?.recipe, 'wrap');
  assert.equal(classifyNoisyCommand('gh pr list --json number,title')?.recipe, 'wrap');
  assert.equal(classifyNoisyCommand('npm run build')?.recipe, 'build');

  const grep = classifyNoisyCommand('grep -r needle src');
  assert.ok(grep, 'grep -r must be classified');
  assert.equal(grep.recipe, 'wrap');
  assert.equal(grep.suggestedCommand, 'mcp-code-mode wrap --preset rg -- grep -r needle src');

  // Already-quiet forms stay untouched.
  for (const safe of ['git status --short', 'git status -sb', 'git log --oneline -n 20', 'git diff --stat', 'grep needle src/app.mjs', 'gh auth status']) {
    assert.equal(classifyNoisyCommand(safe), null, `expected "${safe}" to stay untouched`);
  }
});

test('R11l/guard: compound commands are classified from any noisy segment and never rewritten', () => {
  for (const cmd of ['npm run test:fast | tail -60', 'cd repo && npm test', 'echo hi; git status', 'npm test && echo hi']) {
    const res = classifyNoisyCommand(cmd);
    assert.ok(res, `expected compound "${cmd}" to be classified`);
    assert.equal(res.canRewrite, false, `compound "${cmd}" must not be rewritable`);
  }
  assert.equal(classifyNoisyCommand('cd repo && npm test').recipe, 'test');
  assert.equal(classifyNoisyCommand('cd repo && npm test').suggestedCommand, 'mcp-code-mode test -- npm test');
  assert.equal(classifyNoisyCommand('echo hi; git status').recipe, 'wrap');
  assert.equal(classifyNoisyCommand('echo hi; git status').suggestedCommand, 'mcp-code-mode wrap -- git status');
  assert.equal(classifyNoisyCommand('npm run test:fast | tail -60').recipe, 'test');
  assert.equal(classifyNoisyCommand('npm run test:fast | tail -60').suggestedCommand, 'mcp-code-mode test -- npm run test:fast');
  // Top-level subshells (...) must isolate inner segments without dangling parens.
  for (const [cmd, expectedRecipe, expectedSuggested] of [
    ['(cd repo && npm test)', 'test', 'mcp-code-mode test -- npm test'],
    ['(echo ok; git status)', 'wrap', 'mcp-code-mode wrap -- git status'],
    ['(npm test) && echo hi', 'test', 'mcp-code-mode test -- npm test'],
    ['((cd repo && npm test))', 'test', 'mcp-code-mode test -- npm test'],
  ]) {
    const res = classifyNoisyCommand(cmd);
    assert.ok(res, `expected subshell "${cmd}" to be classified`);
    assert.equal(res.canRewrite, false, `subshell "${cmd}" must not be rewritable`);
    assert.equal(res.recipe, expectedRecipe, `subshell "${cmd}" recipe`);
    assert.equal(res.suggestedCommand, expectedSuggested, `subshell "${cmd}" suggestion`);
  }
  assert.equal(classifyNoisyCommand('(echo ok)'), null);
  assert.equal(classifyNoisyCommand('arr=(a b)'), null);
});

test('R11l/guard: multi-colon test and build scripts route to test/build while other colon scripts wrap', () => {
  const testMulti = classifyNoisyCommand('npm run test:unit:ci');
  assert.deepEqual(testMulti, {
    recipe: 'test',
    suggestedCommand: 'mcp-code-mode test -- npm run test:unit:ci',
    canRewrite: true,
  });

  const buildMulti = classifyNoisyCommand('npm run build:prod:us');
  assert.deepEqual(buildMulti, {
    recipe: 'build',
    suggestedCommand: 'mcp-code-mode build -- npm run build:prod:us',
    canRewrite: true,
  });

  const lintColon = classifyNoisyCommand('npm run lint:ci');
  assert.deepEqual(lintColon, {
    recipe: 'wrap',
    suggestedCommand: 'mcp-code-mode wrap -- npm run lint:ci',
    canRewrite: true,
  });
});

test('R11l/guard: shell comments are ignored at valid token boundaries before operator splitting', () => {
  assert.equal(classifyNoisyCommand('printf done # CI: lint && npm test'), null);
  assert.equal(classifyNoisyCommand('echo hi;# comment && npm test'), null);
  assert.equal(classifyNoisyCommand('echo ok # "unclosed quote && npm test'), null);
  assert.equal(classifyNoisyCommand('# npm test'), null);
  assert.deepEqual(parseShellCommand('# npm test').segments, []);

  for (const midWord of ['echo foo#bar && npm test', 'echo ${#var} && npm test', 'echo foo\\ #notcomment && npm test', 'echo "a"#notcomment && npm test']) {
    const res = classifyNoisyCommand(midWord);
    assert.deepEqual(res, {
      recipe: 'test',
      suggestedCommand: 'mcp-code-mode test -- npm test',
      canRewrite: false,
    }, `mid-word # in "${midWord}" must not hide npm test`);
  }

  // Embedded {#part} inside an argument must stay intact in rewritten suggestions.
  assert.deepEqual(classifyNoisyCommand('npm test -- file{#part}'), {
    recipe: 'test',
    suggestedCommand: 'mcp-code-mode test -- npm test -- file{#part}',
    canRewrite: true,
  });

  // Redirect operands stay inside the current simple command (never split as executable commands).
  assert.equal(classifyNoisyCommand('echo hello >npm test'), null);
  assert.deepEqual(classifyNoisyCommand('echo hello >out && npm test'), {
    recipe: 'test',
    suggestedCommand: 'mcp-code-mode test -- npm test',
    canRewrite: false,
  });
  assert.deepEqual(classifyNoisyCommand('npm test > out.log'), {
    recipe: 'test',
    suggestedCommand: 'mcp-code-mode test -- npm test > out.log',
    canRewrite: false,
  });

  const multiline = '# CI check && lint\n# another comment "quote\nnpm test';
  assert.deepEqual(classifyNoisyCommand(multiline), {
    recipe: 'test',
    suggestedCommand: 'mcp-code-mode test -- npm test',
    canRewrite: false,
  });

  const inlineComment = classifyNoisyCommand('npm test # not --version');
  assert.deepEqual(inlineComment, {
    recipe: 'test',
    suggestedCommand: 'mcp-code-mode test -- npm test',
    canRewrite: true,
  });

  const extraCompound = classifyNoisyCommand('echo hi && mytool run', {
    extraRules: [{ recipe: 'wrap', re: /^mytool\s+run(?:\s|$)/ }],
  });
  assert.deepEqual(extraCompound, {
    recipe: 'wrap',
    suggestedCommand: 'mcp-code-mode wrap -- mytool run',
    canRewrite: false,
  });
});

test('R11l/guard: gh only wraps read/list/log subcommands and git flag orders stay in bucket', () => {
  for (const cmd of ['gh pr list', 'gh issue list --limit 5', 'gh pr checks 42', 'gh search prs "x"', 'gh repo view owner/repo', 'gh api repos/o/r']) {
    assert.equal(classifyNoisyCommand(cmd)?.recipe, 'wrap', `expected ${cmd} to wrap`);
  }
  for (const cmd of [
    'gh pr create --title x',
    'gh issue create',
    'gh repo clone a/b',
    'gh release create v1',
    'gh run rerun 1',
    'gh auth status',
    'gh help',
    'gh --version',
    'gh pr view 20',
    'gh issue view 42',
    'gh api -X POST repos/o/r',
    'gh api repos/o/r -f a=b',
    'gh run list --log',
  ]) {
    assert.equal(classifyNoisyCommand(cmd), null, `expected ${cmd} to stay untouched`);
  }
  assert.equal(classifyNoisyCommand('gh run view 123 --log')?.recipe, 'gh-ci');

  assert.equal(classifyNoisyCommand('git status --ignored --short'), null);
  assert.equal(classifyNoisyCommand('git status --short --ignored'), null);
  assert.equal(classifyNoisyCommand('git status --ignored')?.recipe, 'wrap');
  for (const cmd of ['git log -n 5 --patch', 'git log --patch -n 5', 'git log --oneline -p -n 5']) {
    assert.equal(classifyNoisyCommand(cmd)?.recipe, 'wrap', `expected ${cmd} to wrap`);
  }
  for (const cmd of ['git log -n 5', 'git log --oneline -20', 'git log -5 --stat']) {
    assert.equal(classifyNoisyCommand(cmd), null, `expected ${cmd} to stay untouched`);
  }
});

test('R11l/guard: shell segmentation keeps nested substitutions, backticks, quotes and heredocs intact', () => {
  const cases = [
    ['echo $(printf "a && b") && npm test', ['echo $(printf "a && b")', 'npm test']],
    ['echo $(echo $(date && echo hi)) && npm test', ['echo $(echo $(date && echo hi))', 'npm test']],
    ['echo `printf "a && b"` && npm test', ['echo `printf "a && b"`', 'npm test']],
    ['echo "a \\" && npm test" && ls', ['echo "a \\" && npm test"', 'ls']],
    ["cat <<'EOF'\nfoo && npm test;\nEOF\nnpm test", ["cat <<'EOF'\nfoo && npm test;\nEOF", 'npm test']],
    ['cat <<"EOF"\nfoo | bar\nEOF\nls', ['cat <<"EOF"\nfoo | bar\nEOF', 'ls']],
    ['cat <<EOF\nfoo; bar\nEOF\nnpm test', ['cat <<EOF\nfoo; bar\nEOF', 'npm test']],
  ];
  for (const [cmd, expected] of cases) {
    const parsed = parseShellCommand(cmd);
    assert.equal(parsed.ok, true, `expected safe parse for ${JSON.stringify(cmd)}`);
    assert.equal(parsed.compound, true, `expected compound for ${JSON.stringify(cmd)}`);
    assert.deepEqual(parsed.segments, expected, `segments for ${JSON.stringify(cmd)}`);
    assert.deepEqual(splitShellSegments(cmd), expected);
  }
  for (const cmd of [
    'echo $(printf "a && b") && npm test',
    'echo $(echo $(date && echo hi)) && npm test',
    'echo `printf "a; b"` && npm test',
    "cat <<'EOF'\nfoo && npm test;\nEOF\nnpm test",
  ]) {
    const res = classifyNoisyCommand(cmd);
    assert.equal(res?.recipe, 'test', `expected noisy ${JSON.stringify(cmd)}`);
    assert.equal(res?.canRewrite, false, `compound ${JSON.stringify(cmd)} must block`);
    assert.equal(res?.suggestedCommand, 'mcp-code-mode test -- npm test');
  }
  // Quoted operators stay literal and rewritable.
  const quoted = classifyNoisyCommand('pytest -k "a || b"');
  assert.equal(quoted?.recipe, 'test');
  assert.equal(quoted?.canRewrite, true);

  // Unsafe/unterminated input fails closed to the whole command (never a truncated suggestion).
  for (const cmd of ['npm test <<EOF\nmissing terminator', 'npm test "unterminated && echo hi']) {
    const parsed = parseShellCommand(cmd);
    assert.equal(parsed.ok, false);
    assert.deepEqual(parsed.segments, [cmd]);
    assert.deepEqual(splitShellSegments(cmd), [cmd]);
    const res = classifyNoisyCommand(cmd);
    assert.equal(res?.recipe, 'test');
    assert.equal(res?.canRewrite, false);
    assert.equal(res?.suggestedCommand, `mcp-code-mode test -- ${cmd}`);
  }
});

test('R11l/guard: shell segmentation tracks quotes/escapes inside $(...)/parens and CRLF/multiple heredocs', () => {
  const quotedSub = [
    'echo $(echo ")") && npm test',
    "echo $(echo ')') && npm test",
    'echo $(echo "a ) b") && npm test',
    'echo $(( (1+2) )) && npm test',
    'echo $( (echo ")") ) && npm test',
  ];
  for (const cmd of quotedSub) {
    const parsed = parseShellCommand(cmd);
    assert.equal(parsed.ok, true, `expected safe parse for ${JSON.stringify(cmd)}`);
    assert.equal(parsed.segments.length, 2, `expected second segment for ${JSON.stringify(cmd)}`);
    assert.equal(parsed.segments[1], 'npm test');
    const res = classifyNoisyCommand(cmd);
    assert.equal(res?.recipe, 'test');
    assert.equal(res?.canRewrite, false);
    assert.equal(res?.suggestedCommand, 'mcp-code-mode test -- npm test');
  }
  const escaped = parseShellCommand('echo $(echo \\) ) && npm test');
  assert.equal(escaped.ok, true);
  assert.equal(escaped.segments[1], 'npm test');

  const crlf = "cat <<'EOF'\r\nbody\r\nEOF\r\nnpm test";
  const parsedCrlf = parseShellCommand(crlf);
  assert.equal(parsedCrlf.ok, true);
  assert.deepEqual(parsedCrlf.segments, ["cat <<'EOF'\r\nbody\r\nEOF", 'npm test']);

  for (const [cmd, expected] of [
    ['cat <<A <<B\na\nA\nb\nB\nnpm test', ['cat <<A <<B\na\nA\nb\nB', 'npm test']],
    ['cat <<A <<B\r\na\r\nA\r\nb\r\nB\r\nnpm test', ['cat <<A <<B\r\na\r\nA\r\nb\r\nB', 'npm test']],
  ]) {
    const parsedMulti = parseShellCommand(cmd);
    assert.equal(parsedMulti.ok, true, `multiple heredocs must parse: ${JSON.stringify(cmd)}`);
    assert.deepEqual(parsedMulti.segments, expected);
  }

  for (const unterminated of ['echo $(echo "unterminated ) && npm test', "echo $(echo 'unterminated ) && npm test", 'echo $(echo \\( && npm test']) {
    const parsedBad = parseShellCommand(unterminated);
    assert.equal(parsedBad.ok, false, `expected fail-closed for ${JSON.stringify(unterminated)}`);
    assert.deepEqual(parsedBad.segments, [unterminated]);
  }
});

test('R11l/guard: parseShellCommand is deterministic across calls and unterminated heredocs return one whole segment', () => {
  const bad = 'echo hi && npm test <<EOF\nmissing terminator';
  const first = parseShellCommand(bad);
  assert.equal(first.ok, false);
  assert.deepEqual(first.segments, [bad]);
  const second = parseShellCommand(bad);
  assert.deepEqual(second, first);

  const fresh = parseShellCommand('npm test');
  assert.equal(fresh.ok, true);
  assert.deepEqual(fresh.segments, ['npm test']);
  assert.equal(classifyNoisyCommand('npm test')?.suggestedCommand, 'mcp-code-mode test -- npm test');
  assert.equal(classifyNoisyCommand('npm test')?.canRewrite, true);

  const noisyHeredoc = 'npm test <<EOF\nmissing terminator';
  const parsed = parseShellCommand(noisyHeredoc);
  assert.equal(parsed.ok, false);
  assert.deepEqual(parsed.segments, [noisyHeredoc]);
  const res = classifyNoisyCommand(noisyHeredoc);
  assert.equal(res?.recipe, 'test');
  assert.equal(res?.canRewrite, false);
  assert.equal(res?.suggestedCommand, `mcp-code-mode test -- ${noisyHeredoc}`);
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
