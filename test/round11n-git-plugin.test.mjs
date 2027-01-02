// Tests for the official opt-in `examples/plugins/git` external plugin (`git-diff`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectExtraRules,
  collectPiRules,
  isUnsafeRegexSource,
  loadExternalPlugins,
} from '../src/plugin-loader.mjs';
import { classifyNoisyCommand } from '../src/recipe-rules.mjs';
import {
  classifyNoisePath,
  extractHunksByFile,
  matchNoisyGitDiff,
  parseGitDiffArgs,
  parseNumstatZ,
  piRules,
} from '../examples/plugins/git/index.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const GIT_PLUGIN_DIR = fileURLToPath(new URL('../examples/plugins/git', import.meta.url));

function tempDir(prefix = 'cmc-git-plugin-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanup(root) {
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}

function cleanEnv() {
  const env = { ...process.env };
  for (const key of ['MCP_CODE_MODE_PLUGIN_DIRS', 'MCP_CODE_MODE_PI_RULES_FILE', 'CODEMODE_SANDBOX', 'CODEMODE_PLUGINS', 'CODEMODE_NO_SPILL']) {
    delete env[key];
  }
  return env;
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

function createSampleRepo() {
  const repo = tempDir('cmc-git-repo-');
  runGit(repo, ['init']);
  runGit(repo, ['config', 'user.name', 'Test']);
  runGit(repo, ['config', 'user.email', 'test@example.com']);
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'dist'), { recursive: true });
  writeFileSync(join(repo, 'src', 'app.js'), 'export function greet() {\n  return "hello";\n}\n', 'utf8');
  writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3}\n', 'utf8');
  writeFileSync(join(repo, 'dist', 'bundle.min.js'), 'console.log(1);\n', 'utf8');
  runGit(repo, ['add', '.']);
  runGit(repo, ['commit', '-m', 'initial']);

  // Modify source, lockfile (noisy), and minified bundle (generated)
  writeFileSync(
    join(repo, 'src', 'app.js'),
    'export function greet(name) {\n  return `hello ${name}`;\n}\nexport const version = 2;\n',
    'utf8',
  );
  const lockLines = ['{', '  "lockfileVersion": 3,'];
  for (let i = 0; i < 60; i += 1) {
    lockLines.push(`  "pkg-${i}": "1.0.${i}"${i < 59 ? ',' : ''}`);
  }
  lockLines.push('}');
  writeFileSync(join(repo, 'package-lock.json'), `${lockLines.join('\n')}\n`, 'utf8');
  writeFileSync(join(repo, 'dist', 'bundle.min.js'), 'console.log(1);console.log(2);console.log(3);\n', 'utf8');
  return repo;
}

test('git plugin: loads cleanly via external plugin loader with readOnlyHint and safe regexes', async () => {
  const plugins = await loadExternalPlugins({ pluginDirs: [GIT_PLUGIN_DIR] });
  assert.equal(plugins.length, 1);
  assert.equal(plugins[0].name, 'git');
  assert.equal(typeof plugins[0].tools.api.diffSummary, 'function');
  assert.equal(plugins[0].tools.catalog.length, 1);
  assert.equal(plugins[0].tools.catalog[0].name, 'git.diffSummary');
  assert.equal(plugins[0].tools.catalog[0].annotations.readOnlyHint, true);
  assert.equal(typeof plugins[0].recipes['git-diff']?.run, 'function');
  assert.equal(plugins[0].rules.length, 1);
  assert.equal(plugins[0].piRules.length, 1);
  for (const rule of collectPiRules(plugins)) {
    assert.equal(isUnsafeRegexSource(rule.pattern), false);
  }
});

test('git plugin: parseGitDiffArgs enforces strict fail-closed flag allowlist', () => {
  const ok = parseGitDiffArgs(['git', 'diff', '--staged', '-U5', 'main..HEAD', '--', 'src/app.js']);
  assert.deepEqual(ok, {
    flags: ['--staged', '-U5'],
    refs: ['main..HEAD'],
    pathspecs: ['src/app.js'],
    includeLockfiles: false,
  });

  const withLockfiles = parseGitDiffArgs(['--include-lockfiles', '--unified=0', '-w']);
  assert.equal(withLockfiles.includeLockfiles, true);
  assert.deepEqual(withLockfiles.flags, ['--unified=0', '-w']);

  const dangerousCases = [
    ['--output=/tmp/pwn'],
    ['--output', '/tmp/pwn'],
    ['--ext-diff'],
    ['--textconv'],
    ['--no-index', '/etc/passwd', '/dev/null'],
    ['-c', 'core.fsmonitor=id'],
    ['--git-dir=/tmp/evil'],
    ['--work-tree=/tmp/evil'],
    ['-U999'],
    ['--unified=-1'],
    ['--', ':(attr:secret)file'],
    ['ref1', 'ref2', 'ref3'],
    ['bad\0arg'],
  ];
  for (const badArgs of dangerousCases) {
    assert.throws(() => parseGitDiffArgs(badArgs), /git-diff:/, `should reject ${JSON.stringify(badArgs)}`);
  }
});

test('git plugin: classifyNoisePath, parseNumstatZ, and extractHunksByFile handle edge cases', () => {
  assert.equal(classifyNoisePath('package-lock.json'), 'lockfile');
  assert.equal(classifyNoisePath('nested/pnpm-lock.yaml'), 'lockfile');
  assert.equal(classifyNoisePath('dist/app.min.js'), 'generated');
  assert.equal(classifyNoisePath('dist/app.js.map'), 'generated');
  assert.equal(classifyNoisePath('src/index.mjs'), null);

  const numstat = parseNumstatZ('10\t2\tsrc/a.js\x00-\t-\timg/logo.png\x003\t1\t\x00old.js\x00new.js\x00');
  assert.deepEqual(numstat, [
    { path: 'src/a.js', added: 10, removed: 2, binary: false },
    { path: 'img/logo.png', added: 0, removed: 0, binary: true },
    { path: 'new.js', added: 3, removed: 1, binary: false },
  ]);

  const sampleDiff = [
    'diff --git a/src/a.js b/src/a.js',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -1,2 +1,3 @@ function foo()',
    '+const x = 1;',
    'diff --git a/deleted.js b/deleted.js',
    '--- a/deleted.js',
    '+++ /dev/null',
    '@@ -1,4 +0,0 @@',
    '-old',
  ].join('\n');
  const hunks = extractHunksByFile(sampleDiff);
  assert.deepEqual(hunks.get('src/a.js'), ['@@ -1,2 +1,3 @@ function foo()']);
  assert.deepEqual(hunks.get('deleted.js'), ['@@ -1,4 +0,0 @@']);
});

test('git plugin: rules and piRules match noisy git diff only and avoid false positives', async () => {
  const plugins = await loadExternalPlugins({ pluginDirs: [GIT_PLUGIN_DIR] });
  const extraRules = collectExtraRules(plugins);

  const m1 = classifyNoisyCommand('git diff', { extraRules });
  assert.equal(m1?.recipe, 'git-diff');
  assert.equal(m1?.canRewrite, true);
  assert.equal(m1?.suggestedCommand, 'mcp-code-mode git-diff -- git diff');

  const m2 = classifyNoisyCommand('git diff --staged main..HEAD', { extraRules });
  assert.equal(m2?.recipe, 'git-diff');
  assert.equal(m2?.canRewrite, true);

  const nonNoisy = [
    'git status --short',
    'git log --oneline -5',
    'git diff --stat',
    'git diff --shortstat',
    'git diff --numstat',
    'git diff --name-only',
    'git diff --name-status',
    'git diff --check',
    'git diff -q',
    'git diff --no-index a b',
    'git diff --output=/tmp/x',
    'git -C /other diff',
  ];
  for (const cmd of nonNoisy) {
    assert.equal(classifyNoisyCommand(cmd, { extraRules }), null, `should not match: ${cmd}`);
  }

  const piRe = new RegExp(piRules[0].pattern, piRules[0].flags || '');
  assert.equal(piRe.test('git diff'), true);
  assert.equal(piRe.test('git diff --staged'), true);
  assert.equal(piRe.test('git diff --staged main..HEAD'), true);
  assert.equal(piRe.test('git diff --stat'), false);
  assert.equal(piRe.test('git diff --name-only'), false);
  assert.equal(piRe.test('git diff --no-index a b'), false);
  assert.equal(piRe.test('git diff --output=/tmp/x'), false);
  assert.equal(piRe.test('git status'), false);
  assert.equal(matchNoisyGitDiff('git diff --stat'), null);
});

test('git plugin: CLI git-diff recipe and tools.git.diffSummary work end-to-end on a real git repo', () => {
  const repo = createSampleRepo();
  const spillDir = tempDir('cmc-git-spill-');
  try {
    // 1. Default run: excludes lockfile & minified bundle while reporting their exact counts
    const res = spawnSync(
      process.execPath,
      [CLI, '--plugin-dir', GIT_PLUGIN_DIR, '--spill-dir', spillDir, 'git-diff'],
      { cwd: repo, encoding: 'utf8', env: cleanEnv(), timeout: 60000 },
    );
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.recipe, 'git-diff');
    assert.equal(out.totals.files, 3);
    assert.equal(out.totals.includedFiles, 1);
    assert.equal(out.totals.omittedNoiseFiles, 2);
    assert.equal(out.files.length, 1);
    assert.equal(out.files[0].path, 'src/app.js');
    assert.ok(out.files[0].hunks.length >= 1);
    assert.equal(out.omittedNoise.length, 2);
    const lockEntry = out.omittedNoise.find((entry) => entry.path === 'package-lock.json');
    assert.equal(lockEntry?.reason, 'lockfile');
    assert.ok(lockEntry.added >= 60);
    const minEntry = out.omittedNoise.find((entry) => entry.path === 'dist/bundle.min.js');
    assert.equal(minEntry?.reason, 'generated');
    assert.ok(out.spill?.path && existsSync(out.spill.path));
    const spillText = readFileSync(out.spill.path, 'utf8');
    assert.match(spillText, /src\/app\.js/);
    assert.doesNotMatch(spillText, /pkg-50/);

    // 2. --include-lockfiles includes everything
    const resAll = spawnSync(
      process.execPath,
      [CLI, '--plugin-dir', GIT_PLUGIN_DIR, '--no-spill', 'git-diff', '--', '--include-lockfiles'],
      { cwd: repo, encoding: 'utf8', env: cleanEnv(), timeout: 60000 },
    );
    assert.equal(resAll.status, 0, resAll.stderr);
    const outAll = JSON.parse(resAll.stdout);
    assert.equal(outAll.totals.includedFiles, 3);
    assert.equal(outAll.totals.omittedNoiseFiles, 0);
    assert.equal(outAll.spill?.skipped, true);

    // 3. Explicit pathspec targeting a lockfile includes it even without --include-lockfiles
    const resExplicitLock = spawnSync(
      process.execPath,
      [CLI, '--plugin-dir', GIT_PLUGIN_DIR, '--no-spill', 'git-diff', 'HEAD', '--', 'package-lock.json'],
      { cwd: repo, encoding: 'utf8', env: cleanEnv(), timeout: 60000 },
    );
    assert.equal(resExplicitLock.status, 0, resExplicitLock.stderr);
    const outExplicitLock = JSON.parse(resExplicitLock.stdout);
    assert.equal(outExplicitLock.totals.includedFiles, 1);
    assert.equal(outExplicitLock.files[0].path, 'package-lock.json');

    // 4. Rejects disallowed flag fail-closed via CLI
    const resBad = spawnSync(
      process.execPath,
      [CLI, '--plugin-dir', GIT_PLUGIN_DIR, 'git-diff', '--', '--output=/tmp/should-not-write'],
      { cwd: repo, encoding: 'utf8', env: cleanEnv(), timeout: 60000 },
    );
    assert.notEqual(resBad.status, 0);

    // 5. Program tool `tools.git.diffSummary` works inside `-e`
    const resTool = spawnSync(
      process.execPath,
      [
        CLI,
        '--plugin-dir',
        GIT_PLUGIN_DIR,
        '-e',
        'return await tools.git.diffSummary({ cwd: args.cwd });',
        JSON.stringify({ cwd: repo }),
      ],
      { cwd: repo, encoding: 'utf8', env: cleanEnv(), timeout: 60000 },
    );
    assert.equal(resTool.status, 0, resTool.stderr);
    const toolOut = JSON.parse(resTool.stdout);
    assert.equal(toolOut.result.totals.includedFiles, 1);
    assert.equal(toolOut.result.totals.omittedNoiseFiles, 2);
  } finally {
    cleanup(repo);
    cleanup(spillDir);
  }
});
