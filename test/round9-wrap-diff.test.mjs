import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { executeRecipe } from '../src/recipes.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN = join(ROOT, 'src', 'run.mjs');

function cliResult(args, { env = {}, cwd = ROOT } = {}) {
  const res = spawnSync(process.execPath, [RUN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return { code: res.status, stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
}

function tempDir(prefix = 'cmc-r9-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakeSpawn(runs) {
  let index = 0;
  const calls = [];
  const spawnFn = async (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts?.cwd });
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

test('wrap --help documents --diff and test --help documents --rerun-failed', () => {
  const wrapHelp = cliResult(['wrap', '--help']);
  assert.equal(wrapHelp.code, 0, wrapHelp.stderr);
  assert.match(wrapHelp.stdout, /--diff/);

  const testHelp = cliResult(['test', '--help']);
  assert.equal(testHelp.code, 0, testHelp.stderr);
  assert.match(testHelp.stdout, /--rerun-failed/);
});

test('CLI rejects --diff outside wrap and --rerun-failed outside test before early mode returns', () => {
  for (const args of [
    ['--diff', '--help'],
    ['--diff', '--doctor'],
    ['test', '--diff', '--', 'node', '-v'],
    ['build', '--diff', '--', 'node', '-v'],
    ['--diff', '-e', 'return 1'],
  ]) {
    const res = cliResult(args);
    assert.notEqual(res.code, 0, `expected failure for ${args.join(' ')}`);
    assert.match(res.stderr, /--diff.*wrap/i);
  }

  for (const args of [
    ['--rerun-failed', '--help'],
    ['--rerun-failed', '--doctor'],
    ['wrap', '--rerun-failed', '--', 'node', '-v'],
    ['build', '--rerun-failed', '--', 'node', '-v'],
    ['--rerun-failed', '-e', 'return 1'],
  ]) {
    const res = cliResult(args);
    assert.notEqual(res.code, 0, `expected failure for ${args.join(' ')}`);
    assert.match(res.stderr, /--rerun-failed.*test/i);
  }
});

test('wrap --diff classifies new, fixed, stillFailing (with run count), notRun, and flaky', async () => {
  const spillDir = tempDir('cmc-r9-diff-');
  const cwd = tempDir('cmc-r9-cwd-');
  const command = ['node', 'run-check.mjs'];

  const fake = makeFakeSpawn([
    {
      exitCode: 1,
      stdout: 'ok: alpha\nERROR: fail-A\nERROR: fail-B\n',
    },
    {
      exitCode: 1,
      stdout: 'ok: alpha\nERROR: fail-B\nERROR: fail-C\n',
    },
    {
      exitCode: 1,
      stdout: 'ok: alpha\nERROR: fail-A\nERROR: fail-C\n',
    },
    {
      exitCode: 1,
      stdout: 'ERROR: fail-C\n',
    },
  ]);

  const r1 = await executeRecipe({
    name: 'wrap',
    command,
    cwd,
    spillDir,
    diff: true,
    spawnFn: fake.spawnFn,
  });
  assert.equal(r1.exitCode, 1);
  assert.equal(r1.passthrough, false);
  assert.equal(r1.payload.diff.hasPrevious, false);
  assert.equal(r1.payload.diff.baseline, true);
  assert.equal(r1.payload.diff.identical, false);
  assert.deepEqual(r1.payload.diff.baselineFailing, ['ERROR: fail-A', 'ERROR: fail-B']);
  assert.deepEqual(r1.payload.diff.new, []);
  assert.deepEqual(r1.payload.diff.fixed, []);
  assert.deepEqual(r1.payload.diff.stillFailing, []);

  // Run 2: fail-A fixed, fail-C new, fail-B still failing (2 runs)
  const r2 = await executeRecipe({
    name: 'wrap',
    command,
    cwd,
    spillDir,
    diff: true,
    spawnFn: fake.spawnFn,
  });
  assert.equal(r2.exitCode, 1);
  assert.equal(r2.payload.diff.hasPrevious, true);
  assert.equal(r2.payload.diff.identical, false);
  assert.deepEqual(r2.payload.diff.new, ['ERROR: fail-C']);
  assert.deepEqual(r2.payload.diff.fixed, ['ERROR: fail-A']);
  assert.deepEqual(r2.payload.diff.stillFailing, [{ item: 'ERROR: fail-B', runs: 2 }]);

  // Run 3: fail-A oscillated fail -> pass -> fail => flaky
  const r3 = await executeRecipe({
    name: 'wrap',
    command,
    cwd,
    spillDir,
    diff: true,
    spawnFn: fake.spawnFn,
  });
  assert.equal(r3.exitCode, 1);
  assert.ok(r3.payload.diff.flaky.includes('ERROR: fail-A'), `expected fail-A flaky, got ${JSON.stringify(r3.payload.diff.flaky)}`);

  // Run 4: exits early without reporting previously seen passing/tracked item "alpha" => notRun
  const r4 = await executeRecipe({
    name: 'wrap',
    command,
    cwd,
    spillDir,
    diff: true,
    spawnFn: fake.spawnFn,
  });
  assert.equal(r4.exitCode, 1);
  assert.ok(r4.payload.diff.stillFailing.some((x) => x.item === 'ERROR: fail-C' && x.runs === 3));
  assert.ok(Array.isArray(r4.payload.diff.notRun));
});

test('wrap --diff reports a single-line English summary when identical to previous run', async () => {
  const spillDir = tempDir('cmc-r9-ident-');
  const cwd = tempDir('cmc-r9-ident-cwd-');
  const command = ['node', 'check.mjs'];

  const fake = makeFakeSpawn([
    { exitCode: 2, stdout: 'ERROR: first\nERROR: second\n' },
    { exitCode: 2, stdout: 'ERROR: first\nERROR: second\n' },
  ]);

  const r1 = await executeRecipe({
    name: 'wrap',
    command,
    cwd,
    spillDir,
    diff: true,
    spawnFn: fake.spawnFn,
  });
  assert.equal(r1.exitCode, 2);

  const r2 = await executeRecipe({
    name: 'wrap',
    command,
    cwd,
    spillDir,
    diff: true,
    spawnFn: fake.spawnFn,
  });
  assert.equal(r2.exitCode, 2);
  assert.equal(r2.passthrough, false);
  assert.equal(r2.payload.identical, true);
  assert.equal(r2.payload.summary, 'identical to previous run: same 2 failures');
  assert.equal(r2.payload.summary.includes('\n'), false);
});

test('wrap --diff redacts invented secrets before history, spill, and summary; --no-spill skips history', async () => {
  const spillDir = tempDir('cmc-r9-redact-');
  const cwd = tempDir('cmc-r9-redact-cwd-');
  const secret1 = 'tvly-FAKE1234567890abcdef123456';
  const secret2 = 'SuperSecretFake99';
  const command = ['node', 'leak.mjs'];

  const fake = makeFakeSpawn([
    { exitCode: 1, stdout: `ERROR: key=${secret1} password=${secret2}\n` },
    { exitCode: 1, stdout: `ERROR: key=${secret1} password=${secret2}\n` },
  ]);

  const r1 = await executeRecipe({
    name: 'wrap',
    command,
    cwd,
    spillDir,
    diff: true,
    redact: true,
    spawnFn: fake.spawnFn,
  });
  const serialized = JSON.stringify(r1.payload);
  assert.equal(serialized.includes(secret1), false);
  assert.equal(serialized.includes(secret2), false);

  const historyDir = join(spillDir, 'history');
  assert.ok(existsSync(historyDir));
  for (const name of readdirSync(historyDir)) {
    const raw = readFileSync(join(historyDir, name), 'utf8');
    assert.equal(raw.includes(secret1), false, `secret1 leaked in history file ${name}`);
    assert.equal(raw.includes(secret2), false, `secret2 leaked in history file ${name}`);
  }
  assert.equal(readFileSync(r1.payload.spill.path, 'utf8').includes(secret1), false);

  const noSpillDir = tempDir('cmc-r9-nospill-');
  const rNoSpill = await executeRecipe({
    name: 'wrap',
    command,
    cwd,
    spillDir: noSpillDir,
    diff: true,
    noSpill: true,
    spawnFn: fake.spawnFn,
  });
  assert.equal(rNoSpill.payload.historyUnavailable, true);
  assert.deepEqual(readdirSync(noSpillDir), []);
});

test('test --rerun-failed filters failures on supported runners and falls back on generic commands', async () => {
  const spillDir = tempDir('cmc-r9-rerun-');
  const cwd = tempDir('cmc-r9-rerun-cwd-');
  const nodeCmd = ['node', '--test', 'test/a.test.mjs'];

  const nodeFake = makeFakeSpawn([
    {
      exitCode: 1,
      stdout: [
        'TAP version 13',
        'ok 1 - passes cleanly',
        'not ok 2 - adds numbers',
        '  ---',
        "  location: 'test/a.test.mjs:12:3'",
        "  error: 'expected 3 to equal 4'",
        '  ...',
        'not ok 3 - subtracts numbers',
        '  ---',
        "  location: 'test/a.test.mjs:25:3'",
        "  error: 'expected 1 to equal 2'",
        '  ...',
        '# tests 3',
        '# pass 1',
        '# fail 2',
      ].join('\n'),
    },
    {
      exitCode: 1,
      stdout: [
        'TAP version 13',
        'not ok 1 - adds numbers',
        '# tests 1',
        '# pass 0',
        '# fail 1',
      ].join('\n'),
    },
  ]);

  const initial = await executeRecipe({
    name: 'test',
    command: nodeCmd,
    cwd,
    spillDir,
    spawnFn: nodeFake.spawnFn,
  });
  assert.equal(initial.exitCode, 1);
  assert.equal(initial.payload.runner, 'node-test');

  const rerun = await executeRecipe({
    name: 'test',
    command: nodeCmd,
    cwd,
    spillDir,
    rerunFailed: true,
    spawnFn: nodeFake.spawnFn,
  });
  assert.equal(rerun.exitCode, 1);
  assert.equal(rerun.payload.rerunFailed, true);
  assert.equal(rerun.payload.filtered, true);
  assert.ok(nodeFake.calls[1].args.some((a) => String(a).startsWith('--test-name-pattern=')));

  // Generic command falls back to full command
  const genericCmd = ['my-custom-runner', '--all'];
  const genericFake = makeFakeSpawn([
    { exitCode: 1, stdout: 'FAILED something broke\n' },
    { exitCode: 0, stdout: 'all good\n' },
  ]);
  await executeRecipe({ name: 'test', command: genericCmd, cwd, spillDir, spawnFn: genericFake.spawnFn });
  const genericRerun = await executeRecipe({
    name: 'test',
    command: genericCmd,
    cwd,
    spillDir,
    rerunFailed: true,
    spawnFn: genericFake.spawnFn,
  });
  assert.equal(genericRerun.exitCode, 0);
  assert.equal(genericRerun.payload.rerunFailed, true);
  assert.equal(genericRerun.payload.fallbackFullCommand, true);
  assert.deepEqual(genericFake.calls[1].args, ['--all']);
});

test('test --rerun-failed handles missing history or passing previous run cleanly', async () => {
  const spillDir = tempDir('cmc-r9-rerun-empty-');
  const cwd = tempDir('cmc-r9-rerun-empty-cwd-');
  const fake = makeFakeSpawn([{ exitCode: 0, stdout: 'ok 1 - works\n# tests 1\n# pass 1\n# fail 0\n' }]);

  const noHist = await executeRecipe({
    name: 'test',
    command: ['node', '--test', 'a.test.mjs'],
    cwd,
    spillDir,
    rerunFailed: true,
    spawnFn: fake.spawnFn,
  });
  assert.equal(noHist.exitCode, 0);
  assert.equal(noHist.payload.noPreviousFailures, true);
  assert.equal(fake.calls.length, 0);

  await executeRecipe({
    name: 'test',
    command: ['node', '--test', 'a.test.mjs'],
    cwd,
    spillDir,
    spawnFn: fake.spawnFn,
  });
  const afterPass = await executeRecipe({
    name: 'test',
    command: ['node', '--test', 'a.test.mjs'],
    cwd,
    spillDir,
    rerunFailed: true,
    spawnFn: fake.spawnFn,
  });
  assert.equal(afterPass.exitCode, 0);
  assert.equal(afterPass.payload.noPreviousFailures, true);
});

test('test -- detects native runners and extracts counts + failingTests with file:line', async () => {
  const spillDir = tempDir('cmc-r9-runners-');
  const cwd = tempDir('cmc-r9-runners-cwd-');
  const fakeSecret = 'gsk_FAKE0123456789abcdef';

  // 1. node --test
  const nodeRun = await executeRecipe({
    name: 'test',
    command: ['node', '--test', 'test/math.test.mjs'],
    cwd,
    spillDir,
    spawnFn: makeFakeSpawn([{
      exitCode: 1,
      stdout: [
        'TAP version 13',
        'ok 1 - multiplies',
        `not ok 2 - leaks token ${fakeSecret}`,
        '  ---',
        "  location: 'test/math.test.mjs:18:5'",
        `  error: 'bad value ${fakeSecret}'`,
        '  ...',
        '# tests 2',
        '# pass 1',
        '# fail 1',
      ].join('\n'),
    }]).spawnFn,
  });
  assert.equal(nodeRun.payload.runner, 'node-test');
  assert.equal(nodeRun.payload.counts.passed, 1);
  assert.equal(nodeRun.payload.counts.failed, 1);
  assert.equal(nodeRun.payload.counts.total, 2);
  assert.equal(nodeRun.payload.failingTests.length, 1);
  assert.equal(nodeRun.payload.failingTests[0].file, 'test/math.test.mjs');
  assert.equal(nodeRun.payload.failingTests[0].line, 18);
  assert.equal(JSON.stringify(nodeRun.payload).includes(fakeSecret), false);

  // 2. go test -json
  const goRun = await executeRecipe({
    name: 'test',
    command: ['go', 'test', '-json', './...'],
    cwd,
    spillDir,
    spawnFn: makeFakeSpawn([{
      exitCode: 1,
      stdout: [
        JSON.stringify({ Action: 'pass', Package: 'example.com/pkg', Test: 'TestOk' }),
        JSON.stringify({ Action: 'output', Package: 'example.com/pkg', Test: 'TestBad', Output: '    math_test.go:42: expected 4\n' }),
        JSON.stringify({ Action: 'fail', Package: 'example.com/pkg', Test: 'TestBad' }),
      ].join('\n'),
    }]).spawnFn,
  });
  assert.equal(goRun.payload.runner, 'go-test-json');
  assert.equal(goRun.payload.counts.passed, 1);
  assert.equal(goRun.payload.counts.failed, 1);
  assert.equal(goRun.payload.counts.total, 2);
  assert.equal(goRun.payload.failingTests[0].name, 'example.com/pkg::TestBad');
  assert.equal(goRun.payload.failingTests[0].file, 'math_test.go');
  assert.equal(goRun.payload.failingTests[0].line, 42);

  // 3. pytest --junitxml
  const junitPath = join(cwd, 'junit.xml');
  writeFileSync(junitPath, [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<testsuite tests="3" failures="1" errors="0" skipped="0">',
    '  <testcase classname="tests.test_app" name="test_ok" file="tests/test_app.py" line="10" />',
    '  <testcase classname="tests.test_app" name="test_fail" file="tests/test_app.py" line="22">',
    '    <failure message="assertion failed">assert 1 == 2</failure>',
    '  </testcase>',
    '  <testcase classname="tests.test_app" name="test_ok2" file="tests/test_app.py" line="30" />',
    '</testsuite>',
  ].join('\n'), 'utf8');
  const pytestRun = await executeRecipe({
    name: 'test',
    command: ['pytest', `--junitxml=${junitPath}`],
    cwd,
    spillDir,
    spawnFn: makeFakeSpawn([{ exitCode: 1, stdout: '' }]).spawnFn,
  });
  assert.equal(pytestRun.payload.runner, 'pytest');
  assert.equal(pytestRun.payload.counts.passed, 2);
  assert.equal(pytestRun.payload.counts.failed, 1);
  assert.equal(pytestRun.payload.counts.total, 3);
  assert.equal(pytestRun.payload.failingTests[0].file, 'tests/test_app.py');
  assert.equal(pytestRun.payload.failingTests[0].line, 22);

  // 4. cargo test
  const cargoRun = await executeRecipe({
    name: 'test',
    command: ['cargo', 'test'],
    cwd,
    spillDir,
    spawnFn: makeFakeSpawn([{
      exitCode: 101,
      stdout: [
        'running 2 tests',
        'test math::it_works ... ok',
        'test math::it_breaks ... FAILED',
        'failures:',
        '---- math::it_breaks stdout ----',
        "thread 'math::it_breaks' panicked at src/math.rs:55:9:",
        'assertion failed: 2 == 3',
        'test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out',
      ].join('\n'),
    }]).spawnFn,
  });
  assert.equal(cargoRun.payload.runner, 'cargo-test');
  assert.equal(cargoRun.payload.counts.passed, 1);
  assert.equal(cargoRun.payload.counts.failed, 1);
  assert.equal(cargoRun.payload.counts.total, 2);
  assert.equal(cargoRun.payload.failingTests[0].name, 'math::it_breaks');
  assert.equal(cargoRun.payload.failingTests[0].file, 'src/math.rs');
  assert.equal(cargoRun.payload.failingTests[0].line, 55);

  // 5. Unrecognized command keeps exact existing envelope
  const customRun = await executeRecipe({
    name: 'test',
    command: ['my-runner'],
    cwd,
    spillDir,
    spawnFn: makeFakeSpawn([{ exitCode: 1, stdout: 'FAILED one thing\n' }]).spawnFn,
  });
  assert.equal('runner' in customRun.payload, false);
  assert.equal('failingTests' in customRun.payload, false);
  assert.deepEqual(customRun.payload.failures, ['FAILED one thing']);
});
