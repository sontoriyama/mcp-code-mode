import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ERROR_NEXT, errorNext } from '../src/error-next.mjs';
import { compactErrorHint, formatBoundedEnvelope } from '../src/executor.mjs';
import { resolveSpillTarget, SpillSecurityError } from '../src/spill.mjs';
import { WRITE_PLAN_CODES } from '../src/write-plan.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN_MJS = join(REPO_ROOT, 'src', 'run.mjs');

const PROGRAM_ERROR = 1;

function cliEnv(extra = {}) {
  const env = { ...process.env };
  delete env.CODEMODE_TELEMETRY_FILE;
  delete env.CODEMODE_TELEMETRY_DIR;
  delete env.CODEMODE_NO_TELEMETRY;
  delete env.CODEMODE_TELEMETRY;
  delete env.CODEMODE_OUT_DIR;
  delete env.CODEMODE_SPILL_DIR;
  return { ...env, CODEMODE_QUIET: '1', ...extra };
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-p0-error-next-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeUnannotatedPlugin(dir) {
  const pluginDir = join(dir, 'plugins', 'p0err');
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, 'index.mjs'), [
    'export const apiVersion = 1;',
    'export const capabilities = Object.freeze({ requiresExec: false, requiresNetwork: false });',
    "export const name = 'p0err';",
    'export const tools = { mutate: () => ({ changed: true }) };',
  ].join('\n'), 'utf8');
  return pluginDir;
}

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [RUN_MJS, ...args], {
    env: cliEnv(env),
    encoding: 'utf8',
    timeout: 30000,
  });
}

test('ERROR_NEXT maps every runner code to a non-empty single-line literal remedy', () => {
  const entries = Object.entries(ERROR_NEXT);
  assert.ok(entries.length > 0);
  for (const [code, remedy] of entries) {
    assert.equal(typeof remedy, 'string', `${code} remedy must be a string`);
    assert.ok(remedy.trim().length > 0, `${code} remedy must be non-empty`);
    assert.equal(/[\r\n]/.test(remedy), false, `${code} remedy must be single-line: ${remedy}`);
    assert.equal(errorNext(code), remedy);
  }
  assert.equal(errorNext('NOPE'), undefined);
  assert.equal(errorNext(undefined), undefined);
  assert.equal(errorNext(null), undefined);
  assert.equal(errorNext(''), undefined);
});

test('SpillSecurityError carries SPILL_OUTSIDE and it has a literal remedy', () => {
  const err = new SpillSecurityError('x');
  assert.equal(err.code, 'SPILL_OUTSIDE');
  assert.equal(errorNext(err.code), ERROR_NEXT.SPILL_OUTSIDE);
  assert.ok(ERROR_NEXT.SPILL_OUTSIDE.trim().length > 0);
});

test('compactErrorHint derives mapped code prose from ERROR_NEXT', () => {
  assert.equal(
    compactErrorHint({ ok: false, error: { code: 'READONLY_POLICY_BLOCKED' } }),
    errorNext('READONLY_POLICY_BLOCKED'),
  );
});

test('CLI --compact error envelope adds top-level code and next for a runner error code', () => withTempDir((dir) => {
  const pluginDir = writeUnannotatedPlugin(dir);
  const res = runCli([
    '--plugin-dir', pluginDir,
    '--policy', 'readonly',
    '--compact',
    '-e',
    'await tools.p0err.mutate();',
  ], { CODEMODE_OUT_DIR: join(dir, 'spills') });
  assert.equal(res.status, PROGRAM_ERROR, res.stderr);
  assert.equal(res.stderr, '');
  const text = res.stdout.endsWith('\n') ? res.stdout.slice(0, -1) : res.stdout;
  const envelope = JSON.parse(text);
  assert.equal(envelope.ok, false);
  assert.equal(envelope.code, 'READONLY_POLICY_BLOCKED');
  assert.equal(envelope.next, ERROR_NEXT.READONLY_POLICY_BLOCKED);
  assert.equal(envelope.error.code, 'READONLY_POLICY_BLOCKED');
  assert.equal(envelope.hint, ERROR_NEXT.READONLY_POLICY_BLOCKED);
}));

test('CLI full error envelope adds top-level code and next while keeping existing fields', () => withTempDir((dir) => {
  const pluginDir = writeUnannotatedPlugin(dir);
  const res = runCli([
    '--plugin-dir', pluginDir,
    '--policy', 'readonly',
    '--full',
    '-e',
    'await tools.p0err.mutate();',
  ], { CODEMODE_OUT_DIR: join(dir, 'spills') });
  assert.equal(res.status, PROGRAM_ERROR, res.stderr);
  assert.equal(res.stderr, '');
  const envelope = JSON.parse(res.stdout);
  assert.equal(envelope.ok, false);
  assert.equal(envelope.code, 'READONLY_POLICY_BLOCKED');
  assert.equal(envelope.next, ERROR_NEXT.READONLY_POLICY_BLOCKED);
  assert.equal(envelope.error.code, 'READONLY_POLICY_BLOCKED');
  assert.equal(typeof envelope.version, 'string');
  assert.equal(envelope.program, 'inline');
  assert.deepEqual(envelope.logs, []);
  assert.equal(typeof envelope.stats?.durationMs, 'number');
}));

test('CLI --compact unknown/non-code error omits code, next and hint', () => withTempDir((dir) => {
  const res = runCli(['--compact', '--no-spill', '-e', "throw new Error('boom')"], {
    CODEMODE_OUT_DIR: join(dir, 'spills'),
  });
  assert.equal(res.status, PROGRAM_ERROR, res.stderr);
  assert.equal(res.stderr, '');
  const text = res.stdout.endsWith('\n') ? res.stdout.slice(0, -1) : res.stdout;
  const envelope = JSON.parse(text);
  assert.deepEqual(Object.keys(envelope).sort(), ['envelope', 'error', 'ok']);
  assert.equal(Object.hasOwn(envelope, 'code'), false);
  assert.equal(Object.hasOwn(envelope, 'next'), false);
  assert.equal(Object.hasOwn(envelope, 'hint'), false);
  const { line, column, ...core } = envelope.error;
  assert.notEqual(line, undefined);
  assert.equal(typeof column, 'number');
  assert.deepEqual(core, { kind: 'exception', name: 'Error', message: 'boom' });
}));

test('CLI --compact spill confinement error carries SPILL_OUTSIDE and next', () => withTempDir((dir) => {
  const res = runCli(['--compact', '--no-spill', '-e', "await spill.read('../outside.json');"], {
    CODEMODE_OUT_DIR: join(dir, 'spills'),
  });
  assert.equal(res.status, PROGRAM_ERROR, res.stderr);
  assert.equal(res.stderr, '');
  const text = res.stdout.endsWith('\n') ? res.stdout.slice(0, -1) : res.stdout;
  const envelope = JSON.parse(text);
  assert.equal(envelope.ok, false);
  assert.equal(envelope.code, 'SPILL_OUTSIDE');
  assert.equal(envelope.next, ERROR_NEXT.SPILL_OUTSIDE);
  assert.equal(envelope.error.code, 'SPILL_OUTSIDE');
  assert.equal(envelope.error.name, 'Error');
  assert.match(envelope.error.message, /spill\.read path must stay inside/);
}));

test('p0 S3: resolveSpillTarget confinement keeps baseline Error name plus SPILL_OUTSIDE code', () => withTempDir((dir) => {
  const spills = join(dir, 'spills');
  mkdirSync(spills, { recursive: true });
  assert.throws(
    () => resolveSpillTarget(spills, '../outside.json'),
    (err) => err instanceof Error
      && err instanceof SpillSecurityError
      && err.name === 'Error'
      && err.code === 'SPILL_OUTSIDE'
      && /spill\.read path must stay inside/.test(err.message),
  );
  const security = new SpillSecurityError('x');
  assert.equal(security.name, 'SpillSecurityError');
  assert.equal(security.code, 'SPILL_OUTSIDE');
}));

test('errorEnvelopeFields prefers envelope error.code over timedOut fallback', () => {
  const envelope = {
    ok: false,
    timedOut: true,
    error: { kind: 'timeout', code: 'SUBCALL_TIMEOUT', message: 'x' },
  };
  const outcome = {
    ok: false,
    timedOut: true,
    envelope,
    text: JSON.stringify(envelope),
    maxChars: 2000,
    maxBytes: null,
    upstreamBytes: 0,
  };
  for (const compact of [true, false]) {
    const formatted = formatBoundedEnvelope(outcome, { compact });
    const parsed = JSON.parse(formatted.text);
    assert.equal(parsed.code, 'SUBCALL_TIMEOUT');
    assert.equal(parsed.next, ERROR_NEXT.SUBCALL_TIMEOUT);
  }
});

test('p0 S2: CLI timeout envelope carries top-level TIMEOUT code and next', () => withTempDir((dir) => {
  const res = runCli(['--compact', '--no-spill', '--timeout-ms', '150', '-e', 'await new Promise(() => {});'], {
    CODEMODE_OUT_DIR: join(dir, 'spills'),
  });
  assert.equal(res.status, 124, res.stderr);
  assert.equal(res.stderr, '');
  const text = res.stdout.endsWith('\n') ? res.stdout.slice(0, -1) : res.stdout;
  const envelope = JSON.parse(text);
  assert.equal(envelope.ok, false);
  assert.equal(envelope.timedOut, true);
  assert.equal(envelope.error?.kind, 'timeout');
  assert.equal(envelope.code, 'TIMEOUT');
  assert.equal(envelope.next, ERROR_NEXT.TIMEOUT);
}));

test('p0 S2: --compact truncated error envelope keeps top-level code/next when they fit', () => withTempDir((dir) => {
  const cap = 400;
  const res = runCli(['--compact', '--no-spill', '-e', "await spill.read('../outside.json');"], {
    CODEMODE_OUT_DIR: join(dir, 'spills'),
    CODEMODE_MAX_OUTPUT_CHARS: String(cap),
  });
  assert.equal(res.status, PROGRAM_ERROR, res.stderr);
  assert.equal(res.stderr, '');
  const text = res.stdout.endsWith('\n') ? res.stdout.slice(0, -1) : res.stdout;
  const envelope = JSON.parse(text);
  assert.equal(envelope.ok, false);
  assert.equal(envelope.truncated, true);
  assert.equal(envelope.code, 'SPILL_OUTSIDE');
  assert.equal(envelope.next, ERROR_NEXT.SPILL_OUTSIDE);
  assert.equal(envelope.error?.code, 'SPILL_OUTSIDE');
  assert.ok(Buffer.byteLength(text, 'utf8') <= cap, `expected <=${cap} bytes, got ${Buffer.byteLength(text, 'utf8')}`);
}));

test('p0 S2: full bounded error envelope keeps top-level code/next when they fit', () => {
  const envelope = {
    ok: false,
    version: '2.43.1',
    program: 'inline',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:00.001Z',
    logs: [],
    error: { kind: 'tool-call', toolName: 'mcp.x.y', code: 'READONLY_POLICY_BLOCKED', message: 'm'.repeat(900) },
    stats: { toolCalls: 1, turnsSaved: 0, durationMs: 1 },
  };
  const text = JSON.stringify(envelope, null, 2);
  const formatted = formatBoundedEnvelope({
    ok: false,
    envelope,
    text,
    maxChars: 700,
    maxBytes: null,
    spillPath: '/tmp/p0-spill.json',
    upstreamBytes: 0,
    truncated: true,
  });
  assert.equal(formatted.truncated, true);
  assert.ok(formatted.text.length <= 700, `expected <=700 chars, got ${formatted.text.length}`);
  const parsed = JSON.parse(formatted.text);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, 'READONLY_POLICY_BLOCKED');
  assert.equal(parsed.next, ERROR_NEXT.READONLY_POLICY_BLOCKED);
});

test('p0 S2: bounded rich plain candidate wins over enriched bare when the enriched rich variant exceeds budget', () => {
  const envelope = {
    ok: false,
    version: '2.43.1',
    program: 'inline',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:00.001Z',
    logs: ['needle-log'],
    error: { kind: 'exception', code: 'READONLY_POLICY_BLOCKED', message: 'm'.repeat(900) },
    stats: { toolCalls: 1, turnsSaved: 0, durationMs: 1 },
  };
  const formatted = formatBoundedEnvelope({
    ok: false,
    envelope,
    text: JSON.stringify(envelope, null, 2),
    maxChars: 870,
    maxBytes: null,
    spillPath: '/tmp/p0-spill.json',
    upstreamBytes: 0,
    truncated: true,
  });
  assert.equal(formatted.truncated, true);
  assert.ok(formatted.text.length <= 870, `expected <=870 chars, got ${formatted.text.length}`);
  const parsed = JSON.parse(formatted.text);
  assert.deepEqual(parsed.logs, ['needle-log']);
});

test('p0 S2: every WRITE_PLAN_* code has a literal remedy in ERROR_NEXT', () => {
  for (const code of Object.values(WRITE_PLAN_CODES)) {
    assert.equal(typeof ERROR_NEXT[code], 'string', `${code} missing from ERROR_NEXT`);
    assert.ok(ERROR_NEXT[code].trim().length > 0, `${code} remedy must be non-empty`);
  }
});

test('p0 S2: verify-plan JSON error envelope mirrors code/next from the single map', () => withTempDir((dir) => {
  const bad = join(dir, 'bad-plan.json');
  writeFileSync(bad, JSON.stringify({ nope: true }), 'utf8');
  const res = runCli(['--verify-plan', bad], { CODEMODE_OUT_DIR: join(dir, 'spills') });
  assert.equal(res.status, 1, res.stderr);
  const env = JSON.parse(res.stdout.trim());
  assert.equal(env.ok, false);
  assert.equal(env.code, env.error.code);
  assert.equal(env.next, ERROR_NEXT[env.error.code]);
}));

test('p0 S2: execute-plan JSON error envelope mirrors code/next from the single map', () => withTempDir((dir) => {
  const bad = join(dir, 'bad-plan.json');
  writeFileSync(bad, JSON.stringify({ nope: true }), 'utf8');
  const res = runCli(['--execute-plan', bad], { CODEMODE_OUT_DIR: join(dir, 'spills') });
  assert.equal(res.status, 1, res.stderr);
  const env = JSON.parse(res.stdout.trim());
  assert.equal(env.ok, false);
  assert.equal(env.code, env.error.code);
  assert.equal(env.next, ERROR_NEXT[env.error.code]);
}));
