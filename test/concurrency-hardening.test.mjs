import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  computeRunSavings,
  readLocalSavingsSummary,
  recordLocalSavings,
  withAdvisoryLock,
} from '../src/telemetry.mjs';
import { pruneSpillDir } from '../src/spill.mjs';

const execFileAsync = promisify(execFile);
const TELEMETRY_MJS_URL = pathToFileURL(resolve('src/telemetry.mjs')).href;

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('two concurrent writer processes lose no savings runs and never tear the store file', { timeout: 30000 }, async () => {
  const dir = tempDir('cm-concurrency-writers-');
  const target = join(dir, 'savings.json');
  const perProcess = 15;
  const workers = 2;
  const workerScript = `
    import { computeRunSavings, recordLocalSavings } from ${JSON.stringify(TELEMETRY_MJS_URL)};
    for (let i = 0; i < ${perProcess}; i += 1) {
      const res = recordLocalSavings(computeRunSavings({ toolCalls: 2 }), {
        env: process.env,
        cwd: process.cwd(),
        filePath: process.argv[1],
      });
      if (!res.recorded) {
        console.error(JSON.stringify(res));
        process.exit(1);
      }
    }
  `;
  try {
    const childEnv = { ...process.env };
    delete childEnv.CODEMODE_NO_TELEMETRY;
    delete childEnv.CODEMODE_TELEMETRY;
    await Promise.all(Array.from({ length: workers }, (_, i) => execFileAsync(
      process.execPath,
      ['--input-type=module', '-e', workerScript, target],
      { env: { ...childEnv, CONCURRENCY_WORKER: String(i) } },
    )));

    const raw = readFileSync(target, 'utf8');
    assert.doesNotThrow(() => JSON.parse(raw), 'store file must not contain torn JSON');
    const summary = readLocalSavingsSummary({ filePath: target, env: { CODEMODE_TELEMETRY_FILE: target } });
    assert.equal(summary.runs, perProcess * workers);
    assert.equal(summary.toolCalls, perProcess * workers * 2);
    assert.equal(existsSync(`${target}.lock`), false, 'advisory lockfile must be cleaned up');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a lock held by a live pid is never stolen, even when its mtime is old', { timeout: 10000 }, () => {
  const dir = tempDir('cm-concurrency-live-lock-');
  const target = join(dir, 'store.json');
  const lockPath = `${target}.lock`;
  try {
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, nonce: 'live-owner', createdAt: Date.now() - 60000 }));
    const old = new Date(Date.now() - 10 * 60 * 1000);
    utimesSync(lockPath, old, old);

    const result = withAdvisoryLock(target, () => 'ran', { onLockFailed: () => 'failed' });
    assert.equal(result, 'failed', 'live-pid lock must not be stolen');
    assert.equal(existsSync(lockPath), true, 'live-pid lock file must remain');
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).nonce, 'live-owner');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a stale lock owned by a dead pid is stolen', () => {
  const dir = tempDir('cm-concurrency-dead-lock-');
  const target = join(dir, 'store.json');
  const lockPath = `${target}.lock`;
  try {
    const deadPid = Number(execFileSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).trim());
    writeFileSync(lockPath, JSON.stringify({ pid: deadPid, nonce: 'dead-owner', createdAt: Date.now() }));

    const result = withAdvisoryLock(target, () => 'ran', { onLockFailed: () => 'failed' });
    assert.equal(result, 'ran', 'dead-pid lock must be stolen');
    assert.equal(existsSync(lockPath), false, 'lock must be released after the callback');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a legacy unreadable lock is stolen only after LOCK_STALE_MS', () => {
  const dir = tempDir('cm-concurrency-legacy-lock-');
  const target = join(dir, 'store.json');
  const lockPath = `${target}.lock`;
  try {
    writeFileSync(lockPath, 'held');
    const old = new Date(Date.now() - 10_000);
    utimesSync(lockPath, old, old);

    const result = withAdvisoryLock(target, () => 'ran', { onLockFailed: () => 'failed' });
    assert.equal(result, 'ran');
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release leaves a lock alone when another owner already replaced our nonce', () => {
  const dir = tempDir('cm-concurrency-nonce-release-');
  const target = join(dir, 'store.json');
  const lockPath = `${target}.lock`;
  try {
    const result = withAdvisoryLock(target, () => {
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, nonce: 'new-owner', createdAt: Date.now() }));
      return 'ran';
    }, { onLockFailed: () => 'failed' });
    assert.equal(result, 'ran');
    assert.equal(existsSync(lockPath), true, 'stolen lock must not be unlinked by the previous owner');
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).nonce, 'new-owner');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a lock timeout records nothing and leaves the store unchanged', { timeout: 10000 }, () => {
  const dir = tempDir('cm-concurrency-timeout-');
  const target = join(dir, 'store.json');
  const lockPath = `${target}.lock`;
  const env = { CODEMODE_TELEMETRY_FILE: target };
  try {
    const first = recordLocalSavings(computeRunSavings({ toolCalls: 1 }), { filePath: target, env });
    assert.equal(first.recorded, true);
    const before = readFileSync(target, 'utf8');

    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, nonce: 'held-open', createdAt: Date.now() }));
    const res = recordLocalSavings(computeRunSavings({ toolCalls: 5 }), { filePath: target, env });
    assert.deepEqual(res, { recorded: false, reason: 'lock-timeout' });
    assert.equal(readFileSync(target, 'utf8'), before, 'store must not be written without the lock');
    const summary = readLocalSavingsSummary({ filePath: target, env });
    assert.equal(summary.runs, 1);
    assert.equal(summary.toolCalls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pruneSpillDir honours minAgeMs in the hard file-count branch', () => {
  const dir = tempDir('cm-concurrency-prune-');
  try {
    const now = Date.now();
    for (let i = 0; i < 4; i += 1) {
      const file = join(dir, `inline-2026-12-15T22-00-00-00${i}Z-100-aaaa000${i}.json`);
      writeFileSync(file, '{"ok":true}');
      utimesSync(file, new Date(now - (4 - i) * 1000), new Date(now - (4 - i) * 1000));
    }
    const res = pruneSpillDir(dir, {
      maxFiles: 1,
      hardMaxFiles: 2,
      ttlMs: 0,
      minAgeMs: 15 * 60 * 1000,
      now,
    });
    assert.equal(res.removed, 0, 'fresh files must not be deleted by the hard limit during minAgeMs');
    assert.equal(readdirSync(dir).length, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
