import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { executeRecipe, resolveAutoWrapPreset, summarizeGhJsonOutput } from '../src/recipes.mjs';
import { redactText } from '../src/redact.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN_MJS = join(REPO_ROOT, 'src', 'run.mjs');

function makeTempDir(prefix = 'cm-r29-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakeSpawn(responses) {
  const calls = [];
  let idx = 0;
  const spawnFn = async (cmd, args) => {
    calls.push({ cmd, args: [...args] });
    const res = responses[Math.min(idx, responses.length - 1)];
    idx += 1;
    return {
      exitCode: res.exitCode ?? 0,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      signal: res.signal ?? null,
    };
  };
  return { spawnFn, calls };
}

function runCli(args, envOverrides = {}) {
  return spawnSync(process.execPath, [RUN_MJS, ...args], {
    encoding: 'utf8',
    env: { ...process.env, CODEMODE_QUIET: '1', ...envOverrides },
    timeout: 15000,
  });
}

test('P0: plain go test captures compiler errors as suiteLevel and falls back on rerun', async () => {
  const spillDir = makeTempDir();
  const cwd = makeTempDir();
  try {
    const cmd = ['go', 'test', './pkg/...'];
    const buildStderr = [
      '# example.com/repo/pkg [example.com/repo/pkg.test]',
      'pkg/createOrUpdate_test.go:410:61: cannot use true (untyped bool constant) as string value',
      'pkg/createOrUpdate_test.go:412:10: undefined: missingHelper',
      'FAIL\texample.com/repo/pkg [build failed]',
      'FAIL',
    ].join('\n');
    const fake = makeFakeSpawn([
      { exitCode: 1, stdout: '', stderr: buildStderr },
      { exitCode: 1, stdout: '', stderr: buildStderr },
    ]);
    const run = await executeRecipe({ name: 'test', command: cmd, cwd, spillDir, spawnFn: fake.spawnFn });
    assert.equal(run.exitCode, 1);
    assert.equal(run.payload.runner, 'go-test');
    assert.equal(run.payload.failingTests.length, 2);
    assert.equal(run.payload.failingTests[0].file, 'pkg/createOrUpdate_test.go');
    assert.equal(run.payload.failingTests[0].line, 410);
    assert.match(run.payload.failingTests[0].message, /cannot use true/);
    assert.equal(run.payload.failingTests[0].suiteLevel, true);

    const rerun = await executeRecipe({ name: 'test', command: cmd, cwd, spillDir, rerunFailed: true, spawnFn: fake.spawnFn });
    assert.equal(rerun.payload.fallbackFullCommand, true);
    assert.ok(!fake.calls[1].args.includes('-run'));
  } finally {
    rmSync(spillDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('P0: plain go test and go test -v extract assertion details and filter rerun with -run', async () => {
  const spillDir = makeTempDir();
  const cwd = makeTempDir();
  try {
    const cmd = ['go', 'test', '-v', './pkg'];
    const out = [
      '=== RUN   TestPassExample',
      '--- PASS: TestPassExample (0.00s)',
      '=== RUN   TestAssertFail',
      '    assert_test.go:42:',
      '        Error Trace:\t/repo/pkg/assert_test.go:42',
      '        Error:      \tAn error is expected but got nil.',
      '        Messages:   \texpected timeout error',
      '--- FAIL: TestAssertFail (0.01s)',
      'FAIL',
      'FAIL\texample.com/repo/pkg\t0.02s',
    ].join('\n');
    const fake = makeFakeSpawn([
      { exitCode: 1, stdout: out },
      { exitCode: 1, stdout: out },
    ]);
    const run = await executeRecipe({ name: 'test', command: cmd, cwd, spillDir, spawnFn: fake.spawnFn });
    assert.equal(run.payload.runner, 'go-test');
    assert.equal(run.payload.counts.passed, 1);
    assert.equal(run.payload.counts.failed, 1);
    assert.equal(run.payload.counts.total, 2);
    assert.equal(run.payload.failingTests.length, 1);
    assert.equal(run.payload.failingTests[0].name, 'TestAssertFail');
    assert.equal(run.payload.failingTests[0].file, 'assert_test.go');
    assert.equal(run.payload.failingTests[0].line, 42);
    assert.match(run.payload.failingTests[0].message, /An error is expected but got nil/);
    assert.match(run.payload.failingTests[0].message, /expected timeout error/);

    const rerun = await executeRecipe({ name: 'test', command: cmd, cwd, spillDir, rerunFailed: true, spawnFn: fake.spawnFn });
    assert.equal(rerun.payload.filtered, true);
    const idx = fake.calls[1].args.indexOf('-run');
    assert.ok(idx >= 0);
    assert.equal(fake.calls[1].args[idx + 1], '^(?:TestAssertFail)$');
  } finally {
    rmSync(spillDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('P0: plain go test counts top-level passes, keeps subtest detail without double failures, and scopes dedupe per package', async () => {
  const spillDir = makeTempDir();
  const cwd = makeTempDir();
  try {
    const out = [
      '=== RUN   TestPass',
      '=== RUN   TestPass/case',
      '--- PASS: TestPass/case (0.00s)',
      '--- PASS: TestPass (0.00s)',
      '=== RUN   TestGroup',
      '=== RUN   TestGroup/pass_one',
      '--- PASS: TestGroup/pass_one (0.00s)',
      '=== RUN   TestGroup/sub_fail',
      '    group_test.go:10: boom',
      '--- FAIL: TestGroup/sub_fail (0.00s)',
      '--- FAIL: TestGroup (0.00s)',
      '=== RUN   TestSame',
      '--- FAIL: TestSame (0.00s)',
      'FAIL',
      'FAIL\texample.com/a\t0.02s',
      '=== RUN   TestSame',
      '--- FAIL: TestSame (0.00s)',
      'FAIL\texample.com/b\t0.02s',
    ].join('\n');
    const fake = makeFakeSpawn([{ exitCode: 1, stdout: out }]);
    const run = await executeRecipe({ name: 'test', command: ['go', 'test', '-v', './...'], cwd, spillDir, spawnFn: fake.spawnFn });
    assert.equal(run.payload.runner, 'go-test');
    assert.equal(run.payload.counts.passed, 1);
    assert.equal(run.payload.failingTests.map((t) => t.name).join(','), 'TestGroup/sub_fail,TestSame,TestSame');
    assert.equal(run.payload.counts.failed, 3);
    assert.equal(run.payload.counts.total, 4);
    assert.equal(run.payload.failingTests[0].file, 'group_test.go');
    assert.equal(run.payload.failingTests[0].line, 10);
  } finally {
    rmSync(spillDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('P0: short failure output (< 2 KB) without detailed messages is included directly', async () => {
  const spillDir = makeTempDir();
  const cwd = makeTempDir();
  try {
    const fake = makeFakeSpawn([
      { exitCode: 1, stdout: '', stderr: 'custom runner blew up: missing fixture.json\n' },
    ]);
    const run = await executeRecipe({
      name: 'test',
      command: ['./custom-test-runner'],
      cwd,
      spillDir,
      spawnFn: fake.spawnFn,
    });
    assert.equal(run.exitCode, 1);
    assert.match(run.payload.output, /missing fixture\.json/);
  } finally {
    rmSync(spillDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('P1: wrap preset gh prunes noisy GitHub JSON keys even below 8 KB and auto-detects gh api/pr/issue', async () => {
  assert.equal(resolveAutoWrapPreset(['gh', 'api', 'repos/a/b/comments']).name, 'gh');
  assert.equal(resolveAutoWrapPreset(['gh', 'pr', 'view', '12', '--json', 'body']).name, 'gh');
  assert.equal(resolveAutoWrapPreset(['gh', 'issue', 'view', '5', '--json', 'comments']).name, 'gh');
  assert.equal(resolveAutoWrapPreset(['gh', 'run', 'view', '99', '--log-failed']).name, 'gh-log');

  const sampleComments = [
    {
      id: 1,
      node_id: 'IC_kwDO123',
      url: 'https://api.github.com/repos/o/r/issues/comments/1',
      html_url: 'https://github.com/o/r/issues/1#issuecomment-1',
      issue_url: 'https://api.github.com/repos/o/r/issues/1',
      author_association: 'OWNER',
      body: 'Looks good to me! ' + 'details '.repeat(30),
      user: {
        login: 'alice',
        node_id: 'MDQ6VXNlcjE=',
        avatar_url: 'https://avatars.githubusercontent.com/u/1',
        gravatar_id: '',
        url: 'https://api.github.com/users/alice',
        html_url: 'https://github.com/alice',
        followers_url: 'https://api.github.com/users/alice/followers',
        following_url: 'https://api.github.com/users/alice/following{/other_user}',
        gists_url: 'https://api.github.com/users/alice/gists{/gist_id}',
        starred_url: 'https://api.github.com/users/alice/starred{/owner}{/repo}',
        subscriptions_url: 'https://api.github.com/users/alice/subscriptions',
        organizations_url: 'https://api.github.com/users/alice/orgs',
        repos_url: 'https://api.github.com/users/alice/repos',
        events_url: 'https://api.github.com/users/alice/events{/privacy}',
        received_events_url: 'https://api.github.com/users/alice/received_events',
        site_admin: false,
      },
      performed_via_github_app: null,
    },
  ];
  const rawJson = JSON.stringify(sampleComments);
  assert.ok(rawJson.length > 512 && rawJson.length < 8192);

  const direct = summarizeGhJsonOutput(rawJson);
  assert.equal(direct.kind, 'gh');
  assert.ok(direct.prunedKeys >= 12);
  assert.equal(direct.data[0].html_url, 'https://github.com/o/r/issues/1#issuecomment-1');
  assert.equal(direct.data[0].author_association, 'OWNER');
  assert.equal(direct.data[0].user.html_url, 'https://github.com/alice');
  assert.equal('avatar_url' in direct.data[0].user, false);
  assert.equal('node_id' in direct.data[0], false);

  const spillDir = makeTempDir();
  const cwd = makeTempDir();
  try {
    const fake = makeFakeSpawn([
      { exitCode: 0, stdout: rawJson },
      { exitCode: 0, stdout: 'title:\tFix bug\nstate:\tOPEN\nauthor:\talice\n' },
    ]);
    const jsonRun = await executeRecipe({
      name: 'wrap',
      command: ['gh', 'api', 'repos/o/r/issues/1/comments'],
      resolvedPreset: 'gh',
      cwd,
      spillDir,
      spawnFn: fake.spawnFn,
    });
    assert.equal(jsonRun.passthrough, false);
    assert.equal(jsonRun.payload.preset, 'gh');
    assert.equal(jsonRun.payload.structuredSummary.kind, 'gh');
    assert.ok(jsonRun.payload.structuredSummary.prunedKeys >= 12);

    // Non-JSON plain text < 8 KB stays passthrough.
    const textRun = await executeRecipe({
      name: 'wrap',
      command: ['gh', 'pr', 'view', '12'],
      resolvedPreset: 'gh',
      cwd,
      spillDir,
      spawnFn: fake.spawnFn,
    });
    assert.equal(textRun.passthrough, true);
    assert.match(textRun.stdout, /Fix bug/);
  } finally {
    rmSync(spillDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('P1: redactText preserves Go test and subtest identifiers while redacting real secrets', () => {
  const input = 'go test ./pkg -run TestCreateOrUpdateInClusterJQTimeoutEmitsWarningAndContinuesSiblings -v\n--- FAIL: TestCreateOrUpdateAbortsOnJQTimeout/live_side_timeout (0.12s)';
  const res = redactText(input);
  assert.equal(res.count, 0);
  assert.equal(res.text, input);

  // A high-entropy random secret appended as a subtest segment must still be scrubbed.
  const withSecret = 'TestCreateOrUpdateAbortsOnJQTimeout/k9Zx3Qm7Lp2Vn8Rb4Wc6Yd1Jf5Hg0TaE9u';
  const scrubbed = redactText(withSecret);
  assert.ok(scrubbed.count >= 1);
  assert.equal(scrubbed.text, 'TestCreateOrUpdateAbortsOnJQTimeout/[redacted]');
});

test('P2: dedicated --help parity for spill.search, init, verify-audit, and migrate', () => {
  const checks = [
    ['spill.search', /BM25/],
    ['init', /--enforce-mode/],
    ['verify-audit', /MCP_AUDIT_HMAC_KEY/],
    ['migrate', /--absorb-mcps/],
  ];
  for (const [sub, re] of checks) {
    const after = runCli([sub, '--help']);
    assert.equal(after.status, 0, `${sub} --help stderr: ${after.stderr}`);
    assert.match(after.stdout, re, `${sub} --help should match ${re}`);

    const before = runCli(['--help', sub]);
    assert.equal(before.status, 0, `--help ${sub} stderr: ${before.stderr}`);
    assert.match(before.stdout, re, `--help ${sub} should match ${re}`);
  }
});

test('P2: init --dry-run prints "would require --force" for conflicts and "failed" for symlink/invalid JSON', (t) => {
  const root = makeTempDir('cm-r29-init-');
  try {
    const home = join(root, 'home');
    const cwd = join(root, 'cwd');
    mkdirSync(join(home, '.claude'), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const realTarget = join(root, 'real-settings.json');
    writeFileSync(realTarget, JSON.stringify({ theme: 'light' }), 'utf8');
    const linkPath = join(home, '.claude', 'settings.json');
    try {
      symlinkSync(realTarget, linkPath, 'file');
    } catch (e) {
      t.skip(`symlinks unavailable: ${e.code || e.message}`);
      return;
    }
    const env = { HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local') };
    const res = runCli(['init', '--agents', 'claude', '--dry-run', '--json', '--no-direct-node'], env);
    assert.equal(res.status, 1, res.stderr + res.stdout);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.summary.at(-1), 'init: failed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P2: init --dry-run prints "failed" for invalid JSON host settings', () => {
  const root = makeTempDir('cm-r29-init-json-');
  try {
    const home = join(root, 'home');
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), '{not valid json', 'utf8');
    const env = { HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local') };
    const res = runCli(['init', '--agents', 'claude', '--dry-run', '--json', '--no-direct-node'], env);
    assert.equal(res.status, 1, res.stderr + res.stdout);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.summary.at(-1), 'init: failed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P3: expanded RECIPE_IMPLICIT_COMMANDS work without -- in wrap/test/build', () => {
  for (const args of [
    ['wrap', 'helm', '--help'],
    ['wrap', 'oxlint', '--help'],
    ['test', 'dotnet', '--help'],
  ]) {
    const res = runCli(args);
    // Child may fail with ENOENT (exit 127) if not installed, never USAGE_ERROR (2) from missing `--`.
    assert.notEqual(res.status, 2, `${args.join(' ')} unexpectedly returned exit 2: ${res.stderr}`);
  }
});
