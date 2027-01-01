import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN_MJS = join(REPO_ROOT, 'src', 'run.mjs');

function cliEnv(extra = {}) {
  const env = { ...process.env };
  delete env.CODEMODE_TELEMETRY_FILE;
  delete env.CODEMODE_TELEMETRY_DIR;
  delete env.CODEMODE_NO_TELEMETRY;
  delete env.CODEMODE_TELEMETRY;
  delete env.CODEMODE_OUT_DIR;
  return { ...env, ...extra };
}

const NOISY = "for (let i = 0; i < 4000; i++) console.log('line ' + i + ' ' + 'x'.repeat(40))";

test('recipe runs record their spill savings so stats stops reporting 0', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-recipe-savings-'));
  try {
    const telemetryFile = join(dir, 'telemetry.json');
    const res = spawnSync(process.execPath, [RUN_MJS, 'wrap', '--', process.execPath, '-e', NOISY], {
      cwd: dir,
      env: cliEnv({ CODEMODE_TELEMETRY_FILE: telemetryFile }),
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(existsSync(telemetryFile), 'telemetry store should exist after a recipe run');
    const store = JSON.parse(readFileSync(telemetryFile, 'utf8'));
    assert.equal(store.runs, 1);
    const entry = store.runsLog.at(-1);
    assert.ok(entry.spillBytes > 8192, `expected the raw output size in spillBytes, got ${entry.spillBytes}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--no-spill recipes record no spill bytes because no artifact was written', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-recipe-savings-'));
  try {
    const telemetryFile = join(dir, 'telemetry.json');
    const res = spawnSync(process.execPath, [RUN_MJS, 'wrap', '--no-spill', '--', process.execPath, '-e', NOISY], {
      cwd: dir,
      env: cliEnv({ CODEMODE_TELEMETRY_FILE: telemetryFile }),
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(res.status, 0, res.stderr);
    const store = JSON.parse(readFileSync(telemetryFile, 'utf8'));
    const entry = store.runsLog.at(-1);
    assert.equal(entry.spillBytes, 0);
    assert.equal(entry.spillsWritten ?? 0, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--no-telemetry keeps recipe runs out of the savings store', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-recipe-savings-'));
  try {
    const telemetryFile = join(dir, 'telemetry.json');
    const res = spawnSync(process.execPath, [RUN_MJS, '--no-telemetry', 'wrap', '--', process.execPath, '-e', NOISY], {
      cwd: dir,
      env: cliEnv({ CODEMODE_TELEMETRY_FILE: telemetryFile }),
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(res.status, 0, res.stderr);
    if (existsSync(telemetryFile)) {
      const store = JSON.parse(readFileSync(telemetryFile, 'utf8'));
      assert.equal(store.runs, 0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
