import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeRecipe } from '../src/recipes.mjs';
import { historyKey } from '../src/recipe-history.mjs';

function tempDir(prefix = 'cmc-r11k-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function fakeSpawn(runs) {
  let index = 0;
  const spawnFn = async () => {
    const entry = runs[Math.min(index, runs.length - 1)];
    index += 1;
    const out = typeof entry.stdout === 'string' ? entry.stdout : '';
    const err = typeof entry.stderr === 'string' ? entry.stderr : '';
    return {
      exitCode: entry.exitCode ?? 0,
      signal: null,
      stdout: out,
      stderr: err,
      stdoutBytes: Buffer.from(out, 'utf8'),
      stderrBytes: Buffer.from(err, 'utf8'),
      truncated: false,
    };
  };
  return { spawnFn };
}

test('a plain wrap run stores the baseline so the next wrap --diff has a previous run', async () => {
  const spillDir = tempDir('cmc-r11k-wrap-');
  const cwd = tempDir('cmc-r11k-cwd-');
  const noisy = Array.from({ length: 400 }, (_, i) => `filler line ${i} padding padding padding`).join('\n');
  const runs = [
    { exitCode: 1, stdout: `${noisy}\nERROR: fail-A\n` },
    { exitCode: 1, stdout: `${noisy}\nERROR: fail-A\nERROR: fail-B\n` },
  ];
  try {
    const baselineRun = await executeRecipe({
      name: 'wrap',
      command: ['node', 'run-check.mjs'],
      cwd,
      spillDir,
      spawnFn: fakeSpawn(runs).spawnFn,
    });
    assert.equal(baselineRun.passthrough, false);
    assert.equal(baselineRun.payload.diff, undefined);

    const diffRun = await executeRecipe({
      name: 'wrap',
      command: ['node', 'run-check.mjs'],
      cwd,
      spillDir,
      diff: true,
      spawnFn: fakeSpawn([runs[1]]).spawnFn,
    });
    assert.equal(diffRun.payload.diff.hasPrevious, true);
    assert.equal(diffRun.payload.diff.baseline, undefined);
    assert.deepEqual(diffRun.payload.diff.new, ['ERROR: fail-B']);
    assert.deepEqual(diffRun.payload.diff.stillFailing, [{ item: 'ERROR: fail-A', runs: 2 }]);
  } finally {
    rmSync(spillDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('a plain wrap run after --diff does not overwrite the diff history', async () => {
  const spillDir = tempDir('cmc-r11k-keep-');
  const cwd = tempDir('cmc-r11k-keep-cwd-');
  const noisy = Array.from({ length: 400 }, (_, i) => `filler line ${i} padding`).join('\n');
  const command = ['node', 'run-check.mjs'];
  try {
    const first = await executeRecipe({
      name: 'wrap', command, cwd, spillDir, diff: true,
      spawnFn: fakeSpawn([{ exitCode: 1, stdout: `${noisy}\nERROR: fail-A\nERROR: fail-B\n` }]).spawnFn,
    });
    assert.equal(first.payload.diff.baseline, true);
    // Plain wrap (no --diff) must leave the --diff history untouched.
    const plain = await executeRecipe({
      name: 'wrap', command, cwd, spillDir,
      spawnFn: fakeSpawn([{ exitCode: 1, stdout: `${noisy}\nERROR: only-plain\n` }]).spawnFn,
    });
    assert.equal(plain.payload.diff, undefined);
    const next = await executeRecipe({
      name: 'wrap', command, cwd, spillDir, diff: true,
      spawnFn: fakeSpawn([{ exitCode: 1, stdout: `${noisy}\nERROR: fail-A\n` }]).spawnFn,
    });
    assert.deepEqual(next.payload.diff.fixed, ['ERROR: fail-B']);
    assert.deepEqual(next.payload.diff.stillFailing, [{ item: 'ERROR: fail-A', runs: 2 }]);
  } finally {
    rmSync(spillDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('a held history lock skips history updates without hiding the wrapped command result', async () => {
  const spillDir = tempDir('cmc-r11k-lock-');
  const cwd = tempDir('cmc-r11k-lock-cwd-');
  const command = ['node', 'lock-check.mjs'];
  const historyDir = join(spillDir, 'history');
  const key = historyKey(cwd, 'wrap', command);
  const noisy = Array.from({ length: 400 }, (_, i) => `filler line ${i} padding padding padding`).join('\n');
  try {
    mkdirSync(historyDir, { recursive: true });
    const lockPath = join(historyDir, `${key}.json.lock`);
    writeFileSync(lockPath, 'held');
    const run = await executeRecipe({
      name: 'wrap',
      command,
      cwd,
      spillDir,
      diff: true,
      spawnFn: fakeSpawn([{ exitCode: 1, stdout: `${noisy}\nERROR: locked-fail\n` }]).spawnFn,
    });
    assert.equal(run.exitCode, 1);
    assert.equal(run.payload.exitCode, 1);
    assert.equal(run.payload.historySaveFailed, true);
    assert.equal(existsSync(join(historyDir, `${key}.json`)), false, 'no history record may be written without the lock');
  } finally {
    rmSync(spillDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('a plain wrap reports historySaveFailed when the baseline record is too large to save', async () => {
  const spillDir = tempDir('cmc-r11k-savefail-');
  const cwd = tempDir('cmc-r11k-savefail-cwd-');
  const lines = Array.from({ length: 300 }, (_, i) => `ERROR: ${'x'.repeat(2000)}-${i}`);
  try {
    const run = await executeRecipe({
      name: 'wrap',
      command: ['node', 'big-check.mjs'],
      cwd,
      spillDir,
      spawnFn: fakeSpawn([{ exitCode: 1, stdout: `${lines.join('\n')}\n${'filler '.repeat(20000)}` }]).spawnFn,
    });
    assert.equal(run.passthrough, false);
    assert.equal(run.payload.exitCode, 1);
    assert.equal(run.payload.historySaveFailed, true);
  } finally {
    rmSync(spillDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});
