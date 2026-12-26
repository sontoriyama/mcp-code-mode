import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { executeRecipe } from '../src/recipes.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
import { historyKey, loadRecipeHistory, saveRecipeHistory } from '../src/recipe-history.mjs';

function tempDir(prefix = 'cmc-r9-cr-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakeSpawn(runs) {
  let index = 0;
  const calls = [];
  const spawnFn = async (cmd, args, opts) => {
    calls.push({ cmd, args: args.map(String), cwd: opts?.cwd });
    const entry = runs[Math.min(index, runs.length - 1)];
    index += 1;
    const out = typeof entry.stdout === 'string' ? entry.stdout : '';
    const err = typeof entry.stderr === 'string' ? entry.stderr : '';
    return {
      exitCode: entry.exitCode ?? 0,
      signal: entry.signal ?? null,
      stdout: out,
      stderr: err,
      stdoutBytes: Buffer.from(out, 'utf8'),
      stderrBytes: Buffer.from(err, 'utf8'),
      truncated: Boolean(entry.truncated),
    };
  };
  return { spawnFn, calls };
}

test('wrap --diff recognizes identical clean runs', async () => {
  const spillDir = tempDir();
  const cwd = tempDir();
  const fake = makeFakeSpawn([
    { exitCode: 0, stdout: 'ok: alpha\n' },
    { exitCode: 0, stdout: 'ok: alpha\n' },
  ]);
  const r1 = await executeRecipe({ name: 'wrap', command: ['node', 'check.mjs'], cwd, spillDir, diff: true, spawnFn: fake.spawnFn });
  assert.equal(r1.payload.diff.hasPrevious, false);
  assert.equal(r1.payload.diff.identical, false);
  const r2 = await executeRecipe({ name: 'wrap', command: ['node', 'check.mjs'], cwd, spillDir, diff: true, spawnFn: fake.spawnFn });
  assert.equal(r2.payload.identical, true);
  assert.equal(r2.payload.diff.identical, true);
  assert.equal(r2.payload.summary, 'identical to previous run: no failures');
});

test('wrap --diff compares unclipped lines and bounds diff lists with omitted counts', async () => {
  const spillDir = tempDir();
  const cwd = tempDir();
  const tail = 'Z'.repeat(30);
  const fake = makeFakeSpawn([
    { exitCode: 1, stdout: `ERROR: ${tail}A\nERROR: other-one\n` },
    { exitCode: 1, stdout: `ERROR: ${tail}B\nERROR: other-two\n` },
  ]);
  const base = { name: 'wrap', command: ['node', 'check.mjs'], cwd, spillDir, diff: true, maxLineChars: 20, maxItems: 1, spawnFn: fake.spawnFn };
  await executeRecipe(base);
  const r2 = await executeRecipe(base);
  assert.equal(r2.payload.identical, false, 'lines that differ after maxLineChars must not be identical');
  assert.equal(r2.payload.diff.fixed.length, 1);
  assert.equal(r2.payload.diff.new.length, 1);
  assert.equal(r2.payload.diff.omitted.new, 1);
  assert.equal(r2.payload.diff.omitted.fixed, 1);
  assert.ok(r2.payload.diff.new[0].endsWith('...'));
  assert.ok(r2.payload.diff.new[0].length <= 23);
});

test('node --test runs with TAP reporter and rerun filter placed before operands', async () => {
  const spillDir = tempDir();
  const cwd = tempDir();
  const tap = 'TAP version 13\nnot ok 1 - adds numbers\n  ---\n  location: \'test/a.test.mjs:12:3\'\n  error: \'expected 3 to equal 4\'\n  ...\n# tests 1\n# pass 0\n# fail 1\n';
  const fake = makeFakeSpawn([
    { exitCode: 1, stdout: tap },
    { exitCode: 1, stdout: 'TAP version 13\nnot ok 1 - adds numbers\n# tests 1\n# pass 0\n# fail 1\n' },
  ]);
  const patternCmd = ['node', '--test', '--test-name-pattern', 'old', 'test/a.test.mjs'];
  await executeRecipe({ name: 'test', command: patternCmd, cwd, spillDir, spawnFn: fake.spawnFn });
  const firstArgs = fake.calls[0].args;
  assert.ok(firstArgs.includes('--test-reporter=tap'));
  assert.ok(firstArgs.indexOf('--test-reporter=tap') < firstArgs.indexOf('test/a.test.mjs'));

  await executeRecipe({
    name: 'test',
    command: patternCmd,
    cwd,
    spillDir,
    rerunFailed: true,
    spawnFn: fake.spawnFn,
  });
  const rerunArgs = fake.calls[1].args;
  const pattern = rerunArgs.find((a) => a.startsWith('--test-name-pattern='));
  assert.equal(pattern, '--test-name-pattern=^(?:adds numbers)$');
  assert.ok(rerunArgs.indexOf(pattern) < rerunArgs.indexOf('test/a.test.mjs'));
  assert.ok(!rerunArgs.includes('old'));
  assert.equal(rerunArgs.filter((a) => a.startsWith('--test-name-pattern=')).length, 1);
});

test('node --test spec reporter counts are still reported', async () => {
  const spillDir = tempDir();
  const cwd = tempDir();
  const spec = '✖ adds numbers (0.5ms)\nℹ tests 2\nℹ pass 1\nℹ fail 1\n';
  const fake = makeFakeSpawn([{ exitCode: 1, stdout: spec }]);
  const res = await executeRecipe({
    name: 'test',
    command: ['node', '--test', '--test-reporter=spec', 'test/a.test.mjs'],
    cwd,
    spillDir,
    spawnFn: fake.spawnFn,
  });
  assert.equal(res.payload.runner, 'node-test');
  assert.equal(res.payload.counts.passed, 1);
  assert.equal(res.payload.counts.failed, 1);
  assert.equal(res.payload.counts.total, 2);
});

test('previous failed run without parseable failures reruns the full command', async () => {
  const spillDir = tempDir();
  const cwd = tempDir();
  const cmd = ['my-custom-runner', '--all'];
  const fake = makeFakeSpawn([
    { exitCode: 1, stdout: 'assertion unsuccessful\n' },
    { exitCode: 1, stdout: 'assertion unsuccessful\n' },
  ]);
  await executeRecipe({ name: 'test', command: cmd, cwd, spillDir, spawnFn: fake.spawnFn });
  const rerun = await executeRecipe({ name: 'test', command: cmd, cwd, spillDir, rerunFailed: true, spawnFn: fake.spawnFn });
  assert.equal(rerun.payload.rerunFailed, true);
  assert.equal(rerun.payload.fallbackFullCommand, true);
  assert.deepEqual(fake.calls[1].args, ['--all']);
  assert.ok(!rerun.payload.noPreviousFailures);
});

test('commandless rerun preserves the base command across consecutive reruns', async () => {
  const spillDir = tempDir();
  const cwd = tempDir();
  const tap = 'TAP version 13\nnot ok 1 - adds numbers\n# tests 1\n# pass 0\n# fail 1\n';
  const fake = makeFakeSpawn([{ exitCode: 1, stdout: tap }]);
  await executeRecipe({ name: 'test', command: ['node', '--test', 'test/a.test.mjs'], cwd, spillDir, spawnFn: fake.spawnFn });
  await executeRecipe({ name: 'test', command: [], cwd, spillDir, rerunFailed: true, spawnFn: fake.spawnFn });
  const second = await executeRecipe({ name: 'test', command: [], cwd, spillDir, rerunFailed: true, spawnFn: fake.spawnFn });
  assert.equal(fake.calls.length, 3);
  assert.equal(second.payload.filtered, true);
  assert.ok(fake.calls[2].args.some((a) => a.startsWith('--test-name-pattern=^(?:adds numbers)$')));
  assert.equal(fake.calls[2].cmd, 'node');
});

test('truncated history and redacted test names fall back to the full command', async () => {
  const spillDir = tempDir();
  const cwd = tempDir();
  const cmd = ['node', '--test', 'test/b.test.mjs'];
  const key = historyKey(cwd, 'test', cmd);
  saveRecipeHistory(spillDir, key, {
    version: 1,
    updatedAt: new Date().toISOString(),
    exitCode: 1,
    runner: 'node-test',
    truncated: true,
    failingTests: [{ name: 'adds', rawName: 'adds' }],
  });
  const fake = makeFakeSpawn([{ exitCode: 0, stdout: 'ok\n' }]);
  const fallback = await executeRecipe({ name: 'test', command: cmd, cwd, spillDir, rerunFailed: true, spawnFn: fake.spawnFn });
  assert.equal(fallback.payload.fallbackFullCommand, true);
  assert.ok(!fake.calls[0].args.some((a) => a.startsWith('--test-name-pattern')));

  const spillDir2 = tempDir();
  saveRecipeHistory(spillDir2, key, {
    version: 1,
    updatedAt: new Date().toISOString(),
    exitCode: 1,
    runner: 'node-test',
    failingTests: [{ name: 'leaks [redacted]', rawName: 'leaks [redacted]', identityChanged: true }],
  });
  const fake2 = makeFakeSpawn([{ exitCode: 0, stdout: 'ok\n' }]);
  const redacted = await executeRecipe({ name: 'test', command: cmd, cwd, spillDir: spillDir2, rerunFailed: true, spawnFn: fake2.spawnFn });
  assert.equal(redacted.payload.fallbackFullCommand, true);
});

test('plain go test rerun extracts test names and falls back on unparseable failures', async () => {
  const spillDir = tempDir();
  const cwd = tempDir();
  const cmd = ['go', 'test', './pkg'];
  const fake = makeFakeSpawn([
    { exitCode: 1, stdout: '--- FAIL: TestBad (0.00s)\n' },
    { exitCode: 1, stdout: '--- FAIL: TestBad (0.00s)\n' },
  ]);
  await executeRecipe({ name: 'test', command: cmd, cwd, spillDir, spawnFn: fake.spawnFn });
  const rerun = await executeRecipe({ name: 'test', command: cmd, cwd, spillDir, rerunFailed: true, spawnFn: fake.spawnFn });
  const idx = fake.calls[1].args.indexOf('-run');
  assert.ok(idx >= 0);
  assert.equal(fake.calls[1].args[idx + 1], '^(?:TestBad)$');
  assert.equal(rerun.payload.filtered, true);

  const spillDir2 = tempDir();
  const cmd2 = ['go', 'test', './pkg2'];
  const fake2 = makeFakeSpawn([
    { exitCode: 1, stdout: 'FAIL\texample.com/pkg2 [build failed]\n' },
    { exitCode: 1, stdout: 'FAIL\texample.com/pkg2 [build failed]\n' },
  ]);
  await executeRecipe({ name: 'test', command: cmd2, cwd, spillDir: spillDir2, spawnFn: fake2.spawnFn });
  const rerun2 = await executeRecipe({ name: 'test', command: cmd2, cwd, spillDir: spillDir2, rerunFailed: true, spawnFn: fake2.spawnFn });
  assert.equal(rerun2.payload.fallbackFullCommand, true);
  assert.ok(!fake2.calls[1].args.includes('-run'));
});

test('pytest junit decodes XML entities, counts skipped in text totals, and skips unsafe -k filters', async () => {
  const spillDir = tempDir();
  const cwd = tempDir();
  const junitPath = join(cwd, 'junit.xml');
  writeFileSync(junitPath, [
    '<testsuite tests="3" failures="1" errors="0" skipped="1">',
    '  <testcase classname="tests.test_app" name="test_param[a&amp;b]" file="tests/test_app.py" line="22">',
    '    <failure message="assert 1 == 2">boom</failure>',
    '  </testcase>',
    '</testsuite>',
  ].join('\n'), 'utf8');
  const pytestFake = makeFakeSpawn([{ exitCode: 1, stdout: '' }]);
  const junitRun = await executeRecipe({
    name: 'test',
    command: ['pytest', `--junitxml=${junitPath}`],
    cwd,
    spillDir,
    spawnFn: pytestFake.spawnFn,
  });
  assert.equal(junitRun.payload.counts.total, 3);
  assert.equal(junitRun.payload.counts.passed, 1);
  assert.equal(junitRun.payload.failingTests[0].name, 'tests.test_app::test_param[a&b]');
  const saved = loadRecipeHistory(spillDir, historyKey(cwd, 'test', ['pytest', `--junitxml=${junitPath}`]));
  assert.equal(saved.failingTests[0].rawName, 'test_param[a&b]');

  const spillDirText = tempDir();
  const textFake = makeFakeSpawn([
    { exitCode: 1, stdout: 'FAILED tests/test_app.py::TestGroup::test_bad - boom\n1 passed, 1 skipped\n' },
    { exitCode: 1, stdout: 'FAILED tests/test_app.py::TestGroup::test_bad - boom\n' },
  ]);
  const textRun = await executeRecipe({
    name: 'test',
    command: ['pytest', 'tests/test_app.py'],
    cwd,
    spillDir: spillDirText,
    spawnFn: textFake.spawnFn,
  });
  assert.equal(textRun.payload.counts.passed, 1);
  assert.equal(textRun.payload.counts.failed, 1);
  assert.equal(textRun.payload.counts.total, 3);
  const rerun = await executeRecipe({
    name: 'test',
    command: ['pytest', 'tests/test_app.py'],
    cwd,
    spillDir: spillDirText,
    rerunFailed: true,
    spawnFn: textFake.spawnFn,
  });
  assert.equal(rerun.payload.fallbackFullCommand, true);
  assert.ok(!textFake.calls[1].args.includes('-k'));
});

test('cargo test aggregates summaries, accepts panic thread ids, and reruns with --exact', async () => {
  const spillDir = tempDir();
  const cwd = tempDir();
  const cmd = ['cargo', 'test'];
  const fake = makeFakeSpawn([
    {
      exitCode: 101,
      stdout: [
        'test bad_one ... FAILED',
        "thread 'bad_one' (37) panicked at src/lib.rs:7:5:",
        'test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out',
        'test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out',
      ].join('\n'),
    },
    { exitCode: 0, stdout: 'test result: ok. 1 passed; 0 failed\n' },
  ]);
  const run = await executeRecipe({ name: 'test', command: cmd, cwd, spillDir, spawnFn: fake.spawnFn });
  assert.equal(run.payload.counts.passed, 4);
  assert.equal(run.payload.counts.failed, 1);
  assert.equal(run.payload.counts.total, 5);
  assert.equal(run.payload.failingTests[0].file, 'src/lib.rs');
  assert.equal(run.payload.failingTests[0].line, 7);

  await executeRecipe({ name: 'test', command: cmd, cwd, spillDir, rerunFailed: true, spawnFn: fake.spawnFn });
  const args = fake.calls[1].args;
  assert.ok(args.includes('--exact'));
  assert.ok(args.includes('bad_one'));
});

test('native failingTests omission is reported separately', async () => {
  const spillDir = tempDir();
  const cwd = tempDir();
  const lines = [];
  for (const name of ['TestA', 'TestB', 'TestC']) {
    lines.push(JSON.stringify({ Action: 'fail', Package: 'pkg', Test: name }));
  }
  const fake = makeFakeSpawn([{ exitCode: 1, stdout: `${lines.join('\n')}\n` }]);
  const res = await executeRecipe({
    name: 'test',
    command: ['go', 'test', '-json', './...'],
    cwd,
    spillDir,
    maxItems: 1,
    spawnFn: fake.spawnFn,
  });
  assert.equal(res.payload.failingTests.length, 1);
  assert.equal(res.payload.omittedFailingTests, 2);
});

test('pytest --junitxml on a FIFO does not block the parser', { skip: process.platform === 'win32' }, () => {
  const cwd = tempDir();
  const fifo = join(cwd, 'junit.fifo');
  const mk = spawnSync('mkfifo', [fifo]);
  if (mk.status !== 0) return;
  const script = `
    import { executeRecipe } from ${JSON.stringify(join(ROOT, 'src', 'recipes.mjs'))};
    const fake = async () => ({ exitCode: 0, signal: null, stdout: '1 passed', stderr: '', stdoutBytes: Buffer.from('1 passed'), stderrBytes: Buffer.alloc(0), truncated: false });
    const res = await executeRecipe({ name: 'test', command: ['pytest', ${JSON.stringify(`--junitxml=${fifo}`)}], cwd: ${JSON.stringify(cwd)}, spillDir: ${JSON.stringify(tempDir())}, spawnFn: fake });
    if (res.payload.runner !== 'pytest') process.exit(2);
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 15000 });
  assert.equal(res.status, 0, `timed out or failed: ${res.stderr}`);
});
