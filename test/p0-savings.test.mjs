import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatBoundedEnvelope } from '../src/executor.mjs';
import { computeEnvelopeSavings, computeEnvelopeSavingsWithText } from '../src/savings.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN_MJS = join(REPO_ROOT, 'src', 'run.mjs');

const NOISY = "for (let i = 0; i < 4000; i++) console.log('line ' + i + ' ' + 'x'.repeat(40))";

function cliEnv(extra = {}) {
  const env = { ...process.env };
  delete env.CODEMODE_TELEMETRY_FILE;
  delete env.CODEMODE_TELEMETRY_DIR;
  delete env.CODEMODE_NO_TELEMETRY;
  delete env.CODEMODE_TELEMETRY;
  delete env.CODEMODE_OUT_DIR;
  return { ...env, CODEMODE_QUIET: '1', ...extra };
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-p0-savings-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('wrap emits additive savings in UTF-8 bytes for large noisy output', () => withTempDir((dir) => {
  const res = spawnSync(process.execPath, [RUN_MJS, 'wrap', '--no-spill', '--', process.execPath, '-e', NOISY], {
    cwd: dir,
    env: cliEnv(),
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, '');
  const stdoutWithoutTrailingNewline = res.stdout.endsWith('\n') ? res.stdout.slice(0, -1) : res.stdout;
  const payload = JSON.parse(stdoutWithoutTrailingNewline);
  const sentBytes = Buffer.byteLength(stdoutWithoutTrailingNewline, 'utf8');
  assert.deepEqual(payload.savings, {
    rawBytes: payload.bytes,
    sentBytes,
    avoided: payload.bytes - sentBytes,
  });
  assert.ok(payload.savings.avoided > 0);
}));

test('wrap omits savings when the payload does not save bytes', () => withTempDir((dir) => {
  const res = spawnSync(process.execPath, [RUN_MJS, 'wrap', '--threshold', '1', '--no-spill', '--', process.execPath, '-e', "console.log('ok')"], {
    cwd: dir,
    env: cliEnv(),
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, '');
  const stdoutWithoutTrailingNewline = res.stdout.endsWith('\n') ? res.stdout.slice(0, -1) : res.stdout;
  const payload = JSON.parse(stdoutWithoutTrailingNewline);
  assert.equal(payload.ok, true);
  assert.equal(payload.recipe, 'wrap');
  assert.equal(payload.bytes, 3);
  assert.equal(Object.hasOwn(payload, 'savings'), false);
}));

test('compact run_code emits additive savings measured from upstream tool payload bytes', () => withTempDir((dir) => {
  const pluginDir = join(dir, 'plugins', 'p0');
  mkdirSync(pluginDir, { recursive: true });
  const itemCount = 4000;
  const items = Array.from({ length: itemCount }, (_, i) => `item-${i}-${'x'.repeat(40)}`);
  writeFileSync(join(pluginDir, 'index.mjs'), [
    "export const apiVersion = 1;",
    "export const capabilities = Object.freeze({ requiresExec: false, requiresNetwork: false });",
    "export const name = 'p0';",
    `export const tools = { big: () => ({ items: ${JSON.stringify(items)} }) };`,
  ].join('\n'), 'utf8');
  const res = spawnSync(process.execPath, [
    RUN_MJS,
    '--compact',
    '--no-spill',
    '--plugin-dir', pluginDir,
    '-e',
    'return (await tools.p0.big()).items.length;',
  ], {
    cwd: dir,
    env: cliEnv(),
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, '');
  const stdoutWithoutTrailingNewline = res.stdout.endsWith('\n') ? res.stdout.slice(0, -1) : res.stdout;
  const envelope = JSON.parse(stdoutWithoutTrailingNewline);
  assert.equal(envelope.ok, true);
  assert.equal(envelope.result, itemCount);
  const sentBytes = Buffer.byteLength(stdoutWithoutTrailingNewline, 'utf8');
  const rawBytes = Buffer.byteLength(JSON.stringify({ items }), 'utf8');
  assert.deepEqual(envelope.savings, {
    rawBytes,
    sentBytes,
    avoided: rawBytes - sentBytes,
  });
  assert.ok(envelope.savings.avoided > 0);
}));

test('compact run_code without upstream savings stays exact', () => withTempDir((dir) => {
  const res = spawnSync(process.execPath, [RUN_MJS, '--compact', '--no-spill', '-e', 'return 1;'], {
    cwd: dir,
    env: cliEnv(),
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, '');
  const stdoutWithoutTrailingNewline = res.stdout.endsWith('\n') ? res.stdout.slice(0, -1) : res.stdout;
  assert.deepEqual(JSON.parse(stdoutWithoutTrailingNewline), { ok: true, envelope: 'json', result: 1 });
}));

test('p0 S1: savings must not truncate/drop a result that fits the budget', () => withTempDir((dir) => {
  const pluginDir = join(dir, 'plugins', 'p0budget');
  mkdirSync(pluginDir, { recursive: true });
  const items = Array.from({ length: 4000 }, (_, i) => `item-${i}-${'x'.repeat(40)}`);
  writeFileSync(join(pluginDir, 'index.mjs'), [
    'export const apiVersion = 1;',
    'export const capabilities = Object.freeze({ requiresExec: false, requiresNetwork: false });',
    "export const name = 'p0budget';",
    `export const tools = { big: () => ({ items: ${JSON.stringify(items)} }) };`,
  ].join('\n'), 'utf8');
  const res = spawnSync(process.execPath, [
    RUN_MJS,
    '--compact',
    '--no-spill',
    '--plugin-dir', pluginDir,
    '-e',
    "await tools.p0budget.big(); return 'x'.repeat(160);",
  ], {
    cwd: dir,
    // Base compact envelope is 202 bytes once the additive envelope:"json" marker is included;
    // 220 leaves room for the base envelope but never for additive savings.
    env: cliEnv({ CODEMODE_MAX_OUTPUT_CHARS: '220' }),
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(res.status, 0, res.stderr);
  const text = res.stdout.endsWith('\n') ? res.stdout.slice(0, -1) : res.stdout;
  const env = JSON.parse(text);
  assert.equal(env.ok, true);
  assert.equal(env.error, undefined);
  assert.equal(env.truncated, undefined);
  assert.equal(env.result, 'x'.repeat(160));
  assert.ok(Buffer.byteLength(text, 'utf8') <= 220);
}));

test('p0 S1: full-path additive savings/code/next never turn a fitting response into a bounded one', () => {
  const envelope = {
    ok: true,
    version: '2.43.1',
    program: 'inline',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:00.001Z',
    logs: [],
    result: 'x'.repeat(20),
    stats: { toolCalls: 0, turnsSaved: 0, durationMs: 1 },
  };
  const text = JSON.stringify(envelope, null, 2);
  const formatted = formatBoundedEnvelope({
    ok: true,
    envelope,
    text,
    maxChars: text.length,
    maxBytes: null,
    spillPath: null,
    upstreamBytes: 100000,
    truncated: false,
  });
  assert.equal(formatted.truncated, false);
  assert.equal(formatted.text, text, 'baseline envelope must win over savings that do not fit');
  assert.equal(Object.hasOwn(JSON.parse(formatted.text), 'savings'), false);

  const errorEnvelope = {
    ok: false,
    version: '2.43.1',
    program: 'inline',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:00.001Z',
    logs: [],
    error: {
      kind: 'tool-call',
      toolName: 'p0err.mutate',
      code: 'READONLY_POLICY_BLOCKED',
      message: 'blocked',
    },
    stats: { toolCalls: 1, turnsSaved: 0, durationMs: 1 },
  };
  const errorText = JSON.stringify(errorEnvelope, null, 2);
  const errorFormatted = formatBoundedEnvelope({
    ok: false,
    envelope: errorEnvelope,
    text: errorText,
    maxChars: errorText.length,
    maxBytes: null,
    spillPath: null,
    upstreamBytes: 0,
    truncated: false,
  });
  assert.equal(errorFormatted.truncated, false);
  assert.equal(errorFormatted.text, errorText, 'baseline error envelope must win over code/next that do not fit');
});

test('p0 S1: non-compact spill decision accounts for additive savings', () => withTempDir((dir) => {
  const pluginDir = join(dir, 'plugins', 'p0spill');
  mkdirSync(pluginDir, { recursive: true });
  const items = Array.from({ length: 4000 }, (_, i) => `item-${i}-${'x'.repeat(40)}`);
  writeFileSync(join(pluginDir, 'index.mjs'), [
    'export const apiVersion = 1;',
    'export const capabilities = Object.freeze({ requiresExec: false, requiresNetwork: false });',
    "export const name = 'p0spill';",
    `export const tools = { big: () => ({ items: ${JSON.stringify(items)} }) };`,
  ].join('\n'), 'utf8');
  const res = spawnSync(process.execPath, [
    RUN_MJS, '--full', '--plugin-dir', pluginDir,
    '-e', "await tools.p0spill.big(); return 'x'.repeat(3200);",
  ], { cwd: dir, env: cliEnv({ CODEMODE_OUT_DIR: join(dir, 'spills') }), encoding: 'utf8', timeout: 30000 });
  assert.equal(res.status, 0, res.stderr);
  const text = res.stdout.endsWith('\n') ? res.stdout.slice(0, -1) : res.stdout;
  const env = JSON.parse(text);
  assert.ok(env.savings?.avoided > 0);
  assert.ok(Buffer.byteLength(text, 'utf8') <= 4096 || env.spill?.path,
    `inline envelope ${Buffer.byteLength(text, 'utf8')} B exceeded proactive spill threshold without spill.path`);
}));

test('p0 S1: non-compact spill decision accounts for additive error code/next', () => withTempDir((dir) => {
  const res = spawnSync(process.execPath, [
    RUN_MJS, '--full',
    '-e', "throw Object.assign(new Error('m'.repeat(3672)), { code: 'READONLY_POLICY_BLOCKED' });",
  ], { cwd: dir, env: cliEnv({ CODEMODE_OUT_DIR: join(dir, 'spills') }), encoding: 'utf8', timeout: 30000 });
  assert.equal(res.status, 1, res.stderr);
  const text = res.stdout.endsWith('\n') ? res.stdout.slice(0, -1) : res.stdout;
  const env = JSON.parse(text);
  assert.equal(env.ok, false);
  assert.equal(env.code, 'READONLY_POLICY_BLOCKED');
  assert.ok(Buffer.byteLength(text, 'utf8') <= 4096 || env.spill?.path,
    `inline error envelope ${Buffer.byteLength(text, 'utf8')} B exceeded proactive spill threshold without spill.path`);
}));


test('p0 S1: savings helper rejects non-finite measurements and keeps finite arithmetic exact', () => {
  assert.equal(computeEnvelopeSavings(100, () => NaN), null);
  assert.equal(computeEnvelopeSavings(100, () => Infinity), null);
  assert.equal(computeEnvelopeSavings(100, () => -1), null);
  assert.equal(computeEnvelopeSavings(100, (cand) => (cand ? NaN : 40)), null,
    'a non-finite candidate measurement must omit savings');
  assert.deepEqual(computeEnvelopeSavings(100, () => 40), {
    rawBytes: 100,
    sentBytes: 40,
    avoided: 60,
  });
  assert.deepEqual(computeEnvelopeSavings(100, (cand) => (cand ? 50 : 40)), {
    rawBytes: 100,
    sentBytes: 50,
    avoided: 50,
  });
  assert.equal(computeEnvelopeSavings(100, (cand) => (cand ? Infinity : 40)), null,
    'an infinite candidate measurement must omit savings');

  assert.equal(computeEnvelopeSavingsWithText(100, () => undefined), null);
  assert.equal(computeEnvelopeSavingsWithText(100, (cand) => (cand ? undefined : 'x'.repeat(10))), null);
  const stable = computeEnvelopeSavingsWithText(100, (cand) => 'x'.repeat(cand ? 30 : 10));
  assert.deepEqual(stable, {
    savings: { rawBytes: 100, sentBytes: 30, avoided: 70 },
    text: 'x'.repeat(30),
  });
});
