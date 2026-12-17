import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { createSpillHelper } from '../src/executor.mjs';

const execFileAsync = promisify(execFile);
const RUNNER = resolve('src/run.mjs');

async function runCli(args, env = {}) {
  try {
    const res = await execFileAsync(process.execPath, [RUNNER, ...args], {
      env: { ...process.env, ...env },
      maxBuffer: 1024 * 1024,
    });
    return { code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

test('spill.grep rejects unknown option "context" with did-you-mean "contextChars"', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcm-dx-'));
  try {
    const spill = createSpillHelper(dir);
    assert.throws(
      () => spill.grep({ pattern: 'x', context: 0 }),
      (err) => err instanceof TypeError
        && err.message.includes('unknown option "context"')
        && err.message.includes('did you mean "contextChars"?'),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spill.read rejects unknown option "limit" and lists maxChars', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcm-dx-'));
  try {
    const spill = createSpillHelper(dir);
    assert.throws(
      () => spill.read({ offset: 0, limit: 100 }),
      (err) => err instanceof TypeError
        && err.message.includes('unknown option "limit"')
        && err.message.includes('maxChars'),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spill.read rejects inherited prototype keys like toString without leaking native code', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcm-dx-'));
  try {
    const spill = createSpillHelper(dir);
    assert.throws(
      () => spill.read({ toString: 1 }),
      (err) => err instanceof TypeError
        && err.message.includes('unknown option "toString"')
        && !err.message.includes('[native code]'),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spill.list rejects unknown options', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcm-dx-'));
  try {
    const spill = createSpillHelper(dir);
    assert.throws(
      () => spill.list({ unknownKey: 1 }),
      (err) => err instanceof TypeError && err.message.includes('unknown option "unknownKey"'),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('valid spill.grep({ contextChars: 0 }) and offsetsOnly: true work on spilled output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcm-dx-'));
  try {
    const r1 = await runCli(['--always-spill', '-e', 'return "PREFIX_" + "A".repeat(200) + "_NEEDLE_" + "B".repeat(200);'], { CODEMODE_OUT_DIR: dir });
    assert.equal(r1.code, 0);
    const env1 = JSON.parse(r1.stdout);
    assert.ok(env1.spill?.path);

    const r2 = await runCli(
      ['-e', 'return { ctx0: spill.grep({ pattern: "NEEDLE", path: args.p, contextChars: 0 }), off: spill.grep({ pattern: "NEEDLE", path: args.p, offsetsOnly: true }) };', JSON.stringify({ p: env1.spill.path })],
      { CODEMODE_OUT_DIR: dir },
    );
    assert.equal(r2.code, 0);
    const env2 = JSON.parse(r2.stdout);
    assert.equal(env2.result.ctx0.matches[0].before, '');
    assert.equal(env2.result.ctx0.matches[0].after, '');
    assert.deepEqual(Object.keys(env2.result.off.matches[0]), ['offset']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--help documents spill.grep options and stdout/stderr 2>&1 warning', async () => {
  const res = await runCli(['--help']);
  assert.equal(res.code, 0);
  const help = res.stdout + '\n' + res.stderr;
  for (const token of ['contextChars', 'maxMatches', 'offsetsOnly', 'maxChars', '2>&1', 'CODEMODE_QUIET=1']) {
    assert.ok(help.includes(token), `expected --help to include ${token}`);
  }
});

test('--print-skill --slim documents maxChars instead of limit for spill.read', async () => {
  const res = await runCli(['--print-skill', '--slim']);
  assert.equal(res.code, 0);
  assert.ok(res.stdout.includes('maxChars'));
  assert.ok(!res.stdout.includes('spill.read({ name, offset, limit })'));
});

test('-e SyntaxError with Unexpected end of input includes stdin / --body-file hint', async () => {
  const res = await runCli(['-e', "const x = 'unterminated"]);
  assert.equal(res.code, 1);
  const env = JSON.parse(res.stdout);
  assert.equal(env.error.name, 'SyntaxError');
  assert.ok(env.error.message.includes('--body-file'));
  assert.ok(env.error.message.includes('stdin'));
});
