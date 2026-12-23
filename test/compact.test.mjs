import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { applyEnvelopeRedaction, formatBoundedEnvelope, projectCompactEnvelope } from '../src/executor.mjs';
import { EXIT_CODES, parseCliArgs } from '../src/run.mjs';

const execFileAsync = promisify(execFile);
const RUNNER = resolve('src/run.mjs');

async function runCli(args, { env = {}, input } = {}) {
  return new Promise((resolveRun) => {
    const child = execFile(
      process.execPath,
      [RUNNER, ...args],
      {
        env: { ...process.env, ...env },
        maxBuffer: 16 * 1024 * 1024,
        timeout: 15000,
      },
      (err, stdout, stderr) => {
        resolveRun({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: stdout ?? '',
          stderr: stderr ?? '',
        });
      },
    );
    if (input !== undefined && child.stdin) {
      child.stdin.write(input);
      child.stdin.end();
    }
  });
}

// Construct synthetic secrets via concatenation so Push Protection never flags test source.
const FAKE_STRIPE = ['sk', 'live', '1234567890abcdef1234'].join('_');
const FAKE_GH = ['ghp', '1234567890abcdefABCDEF1234567890'].join('_');
const FAKE_AWS = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');

const VERBOSE_TELEMETRY_KEYS = ['version', 'program', 'startedAt', 'finishedAt', 'stats'];

function assertNoVerboseTelemetry(obj, label = 'compact envelope') {
  for (const key of VERBOSE_TELEMETRY_KEYS) {
    assert.equal(Object.hasOwn(obj, key), false, `${label} must omit "${key}"`);
  }
}

test('--compact small success emits single-line minified JSON without verbose telemetry', async () => {
  const defRes = await runCli(['-e', 'return { a: 1 };'], { env: { CODEMODE_QUIET: '1' } });
  assert.equal(defRes.code, 0, defRes.stderr);

  const compactRes = await runCli(['--compact', '-e', 'return { a: 1 };'], { env: { CODEMODE_QUIET: '1' } });
  assert.equal(compactRes.code, 0, compactRes.stderr);

  const trimmed = compactRes.stdout.trim();
  assert.equal(trimmed.includes('\n'), false, `expected single-line JSON, got: ${trimmed}`);
  assert.equal(trimmed, '{"ok":true,"result":{"a":1}}');

  const parsed = JSON.parse(trimmed);
  assert.deepEqual(parsed, { ok: true, result: { a: 1 } });
  assertNoVerboseTelemetry(parsed);
  assert.equal(Object.hasOwn(parsed, 'logs'), false);
  assert.equal(Object.hasOwn(parsed, 'redacted'), false);

  assert.ok(compactRes.stdout.length < 100, `expected <100 chars, got ${compactRes.stdout.length}`);
  assert.ok(defRes.stdout.length > 180, `expected default >180 chars, got ${defRes.stdout.length}`);
  assert.ok(compactRes.stdout.length < defRes.stdout.length);
});

test('--compact preserves falsy result values when ok is true', async () => {
  const cases = [
    ['return null;', null],
    ['return false;', false],
    ['return 0;', 0],
    ['return "";', ''],
  ];
  for (const [code, expected] of cases) {
    const res = await runCli(['--compact', '-e', code], { env: { CODEMODE_QUIET: '1' } });
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(Object.hasOwn(parsed, 'result'), true);
    assert.deepEqual(parsed.result, expected);
    assertNoVerboseTelemetry(parsed);
  }
});

test('--compact works across -e, --body-file, program.mjs, and stdin modes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-compact-modes-'));
  try {
    const bodyFile = join(dir, 'body.js');
    writeFileSync(bodyFile, 'return { mode: "body-file", v: 2 };', 'utf8');

    const mjsFile = join(dir, 'prog.mjs');
    writeFileSync(mjsFile, 'export default async function run() { return { mode: "file", v: 3 }; }\n', 'utf8');

    const eRes = await runCli(['--compact', '-e', 'return { mode: "code", v: 1 };'], { env: { CODEMODE_QUIET: '1' } });
    const bRes = await runCli(['--compact', '--body-file', bodyFile], { env: { CODEMODE_QUIET: '1' } });
    const fRes = await runCli(['--compact', mjsFile], { env: { CODEMODE_QUIET: '1' } });
    const sRes = await runCli(['--compact', '-'], { env: { CODEMODE_QUIET: '1' }, input: 'return { mode: "stdin", v: 4 };' });

    for (const [res, expected] of [
      [eRes, { mode: 'code', v: 1 }],
      [bRes, { mode: 'body-file', v: 2 }],
      [fRes, { mode: 'file', v: 3 }],
      [sRes, { mode: 'stdin', v: 4 }],
    ]) {
      assert.equal(res.code, 0, res.stderr);
      assert.equal(res.stdout.trim().includes('\n'), false);
      const parsed = JSON.parse(res.stdout.trim());
      assert.deepEqual(parsed, { ok: true, result: expected });
      assertNoVerboseTelemetry(parsed);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('default mode without --compact stays pretty-printed and formatBoundedEnvelope is byte-identical', async () => {
  const defRes = await runCli(['-e', 'return { a: 1 };'], { env: { CODEMODE_QUIET: '1' } });
  assert.equal(defRes.code, 0, defRes.stderr);
  assert.equal(defRes.stdout.trim().includes('\n'), true);
  const parsed = JSON.parse(defRes.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(typeof parsed.version, 'string');
  assert.equal(parsed.program, 'inline');
  assert.equal(typeof parsed.startedAt, 'string');
  assert.equal(typeof parsed.finishedAt, 'string');
  assert.deepEqual(parsed.logs, []);
  assert.deepEqual(parsed.result, { a: 1 });
  assert.equal(typeof parsed.stats?.toolCalls, 'number');
  assert.equal(typeof parsed.stats?.turnsSaved, 'number');
  assert.equal(typeof parsed.stats?.durationMs, 'number');

  const outcome = {
    ok: true,
    envelope: parsed,
    text: defRes.stdout.trimEnd(),
    maxChars: 8000,
    maxBytes: 8192,
    spillPath: null,
  };
  const formatted = formatBoundedEnvelope(outcome);
  assert.equal(formatted.truncated, false);
  assert.equal(formatted.text, outcome.text);
});

test('--compact preserves non-empty logs and omits empty logs', async () => {
  const withLogs = await runCli(['--compact', '-e', 'console.log("line-1"); return 42;'], {
    env: { CODEMODE_QUIET: '1' },
  });
  assert.equal(withLogs.code, 0, withLogs.stderr);
  assert.equal(withLogs.stdout.trim().includes('\n'), false);
  const parsedWith = JSON.parse(withLogs.stdout.trim());
  assert.deepEqual(parsedWith, { ok: true, logs: ['line-1'], result: 42 });
  assertNoVerboseTelemetry(parsedWith);

  const withoutLogs = await runCli(['--compact', '-e', 'return 42;'], {
    env: { CODEMODE_QUIET: '1' },
  });
  assert.equal(withoutLogs.code, 0, withoutLogs.stderr);
  const parsedWithout = JSON.parse(withoutLogs.stdout.trim());
  assert.equal(Object.hasOwn(parsedWithout, 'logs'), false);
});

test('--compact preserves error, timedOut, cancelled, unavailable, and quota signals', async () => {
  // Error
  const errRes = await runCli(['--compact', '-e', 'throw new Error("boom");'], {
    env: { CODEMODE_QUIET: '1' },
  });
  assert.equal(errRes.code, EXIT_CODES.PROGRAM_ERROR);
  assert.equal(errRes.stdout.trim().includes('\n'), false);
  const errEnv = JSON.parse(errRes.stdout.trim());
  assert.deepEqual(errEnv, {
    ok: false,
    error: { kind: 'exception', name: 'Error', message: 'boom' },
  });
  assertNoVerboseTelemetry(errEnv);

  // Timeout
  const timeoutRes = await runCli(
    ['--compact', '--timeout-ms', '150', '-e', 'await new Promise(() => {});'],
    { env: { CODEMODE_QUIET: '1' } },
  );
  assert.equal(timeoutRes.code, EXIT_CODES.TIMEOUT);
  assert.equal(timeoutRes.stdout.trim().includes('\n'), false);
  const timeoutEnv = JSON.parse(timeoutRes.stdout.trim());
  assert.equal(timeoutEnv.ok, false);
  assert.equal(timeoutEnv.timedOut, true);
  assert.equal(timeoutEnv.error?.kind, 'timeout');
  assertNoVerboseTelemetry(timeoutEnv);

  // Cancelled (unit check via formatBoundedEnvelope)
  const cancelledCanonical = {
    ok: false,
    version: '2.7.2',
    program: 'inline',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:00.001Z',
    logs: [],
    error: { kind: 'exception', message: 'cancelled' },
    cancelled: true,
    stats: { toolCalls: 0, turnsSaved: 0, durationMs: 1 },
  };
  const cancelledFormatted = formatBoundedEnvelope(
    {
      ok: false,
      envelope: cancelledCanonical,
      text: JSON.stringify(cancelledCanonical, null, 2),
      maxChars: 8000,
    },
    { compact: true },
  );
  assert.equal(cancelledFormatted.truncated, false);
  const cancelledEnv = JSON.parse(cancelledFormatted.text);
  assert.equal(cancelledEnv.ok, false);
  assert.equal(cancelledEnv.cancelled, true);
  assert.equal(cancelledEnv.error.message, 'cancelled');
  assertNoVerboseTelemetry(cancelledEnv);

  // Unavailable (non-empty preserved; empty omitted)
  const unavailCanonical = {
    ok: true,
    version: '2.7.2',
    program: 'inline',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:00.001Z',
    logs: [],
    result: [],
    unavailable: ['dead_mcp'],
    stats: { toolCalls: 0, turnsSaved: 0, durationMs: 1 },
  };
  const unavailProjected = projectCompactEnvelope(unavailCanonical);
  assert.deepEqual(unavailProjected, { ok: true, result: [], unavailable: ['dead_mcp'] });
  const emptyUnavailProjected = projectCompactEnvelope({ ...unavailCanonical, unavailable: [] });
  assert.equal(Object.hasOwn(emptyUnavailProjected, 'unavailable'), false);

  // Quota
  const quotaRes = await runCli(
    [
      '--compact',
      '--max-tool-calls', '1',
      '-e', `await execTool("n", ${JSON.stringify(process.execPath)}, ["-e", "process.stdout.write('ok')"]); return "done";`,
    ],
    { env: { CODEMODE_QUIET: '1' } },
  );
  assert.equal(quotaRes.code, 0, quotaRes.stderr);
  assert.equal(quotaRes.stdout.trim().includes('\n'), false);
  const quotaEnv = JSON.parse(quotaRes.stdout.trim());
  assert.equal(quotaEnv.ok, true);
  assert.equal(quotaEnv.result, 'done');
  assert.equal(typeof quotaEnv.quota, 'object');
  assert.ok(quotaEnv.quota !== null);
  assertNoVerboseTelemetry(quotaEnv);
});

test('--compact always redacts logs, result, and error and respects --redact=off', async () => {
  // Unit check: applyEnvelopeRedaction handles missing or null stats without throwing.
  const withoutStats = applyEnvelopeRedaction(
    { ok: false, logs: [FAKE_GH], result: { k: FAKE_STRIPE }, error: { kind: 'exception', message: FAKE_AWS } },
    true,
  );
  assert.deepEqual(withoutStats.logs, ['[redacted]']);
  assert.deepEqual(withoutStats.result, { k: '[redacted]' });
  assert.equal(withoutStats.error.message, '[redacted]');
  assert.equal(withoutStats.stats.redaction.count, 3);

  const withNullStats = applyEnvelopeRedaction(
    { ok: true, logs: [FAKE_GH], result: { k: FAKE_STRIPE }, stats: null },
    true,
  );
  assert.equal(withNullStats.stats.redaction.count, 2);

  // CLI success: secrets in logs and result
  const res = await runCli(
    ['--compact', '-e', 'console.log(args.gh); return { stripe: args.stripe };', JSON.stringify({ gh: FAKE_GH, stripe: FAKE_STRIPE })],
    { env: { CODEMODE_QUIET: '1' } },
  );
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.stdout.includes(FAKE_GH), false);
  assert.equal(res.stdout.includes(FAKE_STRIPE), false);
  const env = JSON.parse(res.stdout.trim());
  assert.equal(env.ok, true);
  assert.deepEqual(env.logs, ['[redacted]']);
  assert.deepEqual(env.result, { stripe: '[redacted]' });
  assert.ok(env.redacted >= 2, `expected redacted >= 2, got ${env.redacted}`);
  assertNoVerboseTelemetry(env);

  // CLI error: secret in thrown Error message
  const errRes = await runCli(
    ['--compact', '-e', 'throw new Error("leaked " + args.aws);', JSON.stringify({ aws: FAKE_AWS })],
    { env: { CODEMODE_QUIET: '1' } },
  );
  assert.equal(errRes.code, EXIT_CODES.PROGRAM_ERROR);
  assert.equal(errRes.stdout.includes(FAKE_AWS), false);
  const errEnv = JSON.parse(errRes.stdout.trim());
  assert.equal(errEnv.ok, false);
  assert.match(errEnv.error.message, /\[redacted\]/);
  assert.ok(errEnv.redacted >= 1, `expected redacted >= 1, got ${errEnv.redacted}`);
  assertNoVerboseTelemetry(errEnv);

  // CLI --redact=off opt-out
  const offRes = await runCli(
    ['--compact', '--redact=off', '-e', 'console.log(args.gh); return { stripe: args.stripe };', JSON.stringify({ gh: FAKE_GH, stripe: FAKE_STRIPE })],
    { env: { CODEMODE_QUIET: '1' } },
  );
  assert.equal(offRes.code, 0, offRes.stderr);
  const offEnv = JSON.parse(offRes.stdout.trim());
  assert.deepEqual(offEnv.logs, [FAKE_GH]);
  assert.deepEqual(offEnv.result, { stripe: FAKE_STRIPE });
  assert.equal(Object.hasOwn(offEnv, 'redacted'), false);
  assertNoVerboseTelemetry(offEnv);
});

test('--compact --always-spill writes full canonical envelope to disk while stdout is compact', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'codemode-compact-spill-'));
  try {
    const res = await runCli(
      ['--compact', '--always-spill', '-e', 'return { items: [1, 2, 3], marker: "ALPHA_99" };'],
      { env: { CODEMODE_OUT_DIR: outDir, CODEMODE_QUIET: '1' } },
    );
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.stdout.trim().includes('\n'), false);
    const stdoutEnv = JSON.parse(res.stdout.trim());
    assert.equal(stdoutEnv.ok, true);
    assert.ok(stdoutEnv.spill?.path);
    assert.deepEqual(stdoutEnv.result, { items: [1, 2, 3], marker: 'ALPHA_99' });
    assertNoVerboseTelemetry(stdoutEnv);

    // Disk file must hold the full canonical envelope
    const diskEnv = JSON.parse(readFileSync(stdoutEnv.spill.path, 'utf8'));
    assert.equal(diskEnv.ok, true);
    assert.equal(typeof diskEnv.version, 'string');
    assert.equal(diskEnv.program, 'inline');
    assert.equal(typeof diskEnv.startedAt, 'string');
    assert.equal(typeof diskEnv.finishedAt, 'string');
    assert.deepEqual(diskEnv.logs, []);
    assert.equal(typeof diskEnv.stats?.toolCalls, 'number');
    assert.equal(diskEnv.spill?.path, stdoutEnv.spill.path);
    assert.deepEqual(diskEnv.result, { items: [1, 2, 3], marker: 'ALPHA_99' });

    // Follow-up spill.read() and spill.grep() work 100%
    const readRes = await runCli(
      ['--compact', '-e', 'const env = spill.read(args.path); return { v: env.version, marker: env.result.marker };', JSON.stringify({ path: stdoutEnv.spill.path })],
      { env: { CODEMODE_OUT_DIR: outDir, CODEMODE_QUIET: '1' } },
    );
    assert.equal(readRes.code, 0, readRes.stderr);
    const readEnv = JSON.parse(readRes.stdout.trim());
    assert.equal(readEnv.result.v, diskEnv.version);
    assert.equal(readEnv.result.marker, 'ALPHA_99');

    const grepRes = await runCli(
      ['--compact', '-e', 'return spill.grep({ path: args.path, pattern: "ALPHA_99", contextChars: 0 });', JSON.stringify({ path: stdoutEnv.spill.path })],
      { env: { CODEMODE_OUT_DIR: outDir, CODEMODE_QUIET: '1' } },
    );
    assert.equal(grepRes.code, 0, grepRes.stderr);
    const grepEnv = JSON.parse(grepRes.stdout.trim());
    assert.equal(grepEnv.result.returned, 1);
    assert.equal(grepEnv.result.matches[0].match, 'ALPHA_99');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('--compact truncation spills full canonical envelope and emits compact bounded stdout', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'codemode-compact-trunc-'));
  try {
    const res = await runCli(
      ['--compact', '-e', 'return "NEEDLE_42_" + "x".repeat(2500);'],
      { env: { CODEMODE_OUT_DIR: outDir, CODEMODE_MAX_OUTPUT_CHARS: '500', CODEMODE_QUIET: '1' } },
    );
    assert.equal(res.code, 0, res.stderr);
    const trimmed = res.stdout.trim();
    assert.equal(trimmed.includes('\n'), false);
    assert.ok(trimmed.length <= 500, `expected <=500 chars, got ${trimmed.length}: ${trimmed}`);
    const stdoutEnv = JSON.parse(trimmed);
    assert.equal(stdoutEnv.ok, true);
    assert.equal(stdoutEnv.truncated, true);
    assert.ok(stdoutEnv.totalChars > 500);
    assert.ok(stdoutEnv.spill?.path);
    assertNoVerboseTelemetry(stdoutEnv);
    assert.equal(Object.hasOwn(stdoutEnv, 'logs'), false);

    // Disk file is full canonical envelope
    const diskEnv = JSON.parse(readFileSync(stdoutEnv.spill.path, 'utf8'));
    assert.equal(typeof diskEnv.version, 'string');
    assert.equal(typeof diskEnv.stats?.durationMs, 'number');
    assert.equal(diskEnv.result.length, 2510);
    assert.equal(diskEnv.result.startsWith('NEEDLE_42_'), true);

    // Follow-up spill.read and spill.grep recover full result
    const readRes = await runCli(
      ['--compact', '-e', 'const env = spill.read(args.path); return env.result.length;', JSON.stringify({ path: stdoutEnv.spill.path })],
      { env: { CODEMODE_OUT_DIR: outDir, CODEMODE_QUIET: '1' } },
    );
    assert.equal(readRes.code, 0, readRes.stderr);
    assert.equal(JSON.parse(readRes.stdout.trim()).result, 2510);

    const grepRes = await runCli(
      ['--compact', '-e', 'return spill.grep({ path: args.path, pattern: "NEEDLE_42", contextChars: 0 }).returned;', JSON.stringify({ path: stdoutEnv.spill.path })],
      { env: { CODEMODE_OUT_DIR: outDir, CODEMODE_QUIET: '1' } },
    );
    assert.equal(grepRes.code, 0, grepRes.stderr);
    assert.equal(JSON.parse(grepRes.stdout.trim()).result, 1);

    // Truncated spill with secret: neither stdout nor disk leaks raw secret; redacted count surfaced
    const secRes = await runCli(
      ['--compact', '-e', 'return { token: args.token, pad: "p".repeat(2000) };', JSON.stringify({ token: FAKE_STRIPE })],
      { env: { CODEMODE_OUT_DIR: outDir, CODEMODE_MAX_OUTPUT_CHARS: '900', CODEMODE_QUIET: '1' } },
    );
    assert.equal(secRes.code, 0, secRes.stderr);
    assert.equal(secRes.stdout.includes(FAKE_STRIPE), false);
    const secOut = JSON.parse(secRes.stdout.trim());
    assert.equal(secOut.truncated, true);
    assert.ok(secOut.redacted >= 1, `expected redacted >= 1 on truncated compact output, got ${secOut.redacted}`);
    assertNoVerboseTelemetry(secOut);
    const secDisk = readFileSync(secOut.spill.path, 'utf8');
    assert.equal(secDisk.includes(FAKE_STRIPE), false);
    assert.match(secDisk, /\[redacted\]/);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('--compact --no-spill avoids unnecessary truncation when compact JSON fits maxChars', async () => {
  // Canonical pretty envelope for `return { a: 1 }` is >240 chars, compact is 27 chars.
  const fitRes = await runCli(
    ['--compact', '--no-spill', '-e', 'return { a: 1 };'],
    { env: { CODEMODE_MAX_OUTPUT_CHARS: '240' } },
  );
  assert.equal(fitRes.code, 0, fitRes.stderr);
  assert.equal(fitRes.stdout.trim(), '{"ok":true,"result":{"a":1}}');
  assert.equal(fitRes.stderr.includes('output-limit:'), false, `unexpected output-limit warning: ${fitRes.stderr}`);

  // When even compact projection exceeds maxChars with --no-spill, stdout must still be valid single-line JSON.
  const overRes = await runCli(
    ['--compact', '--no-spill', '-e', 'return "z".repeat(600);'],
    { env: { CODEMODE_MAX_OUTPUT_CHARS: '250' } },
  );
  assert.equal(overRes.code, 0, overRes.stderr);
  assert.ok(overRes.stderr.includes('output-limit:'), `expected output-limit warning, got: ${overRes.stderr}`);
  const overLine = overRes.stdout.trim();
  assert.equal(overLine.includes('\n'), false, 'truncated --compact --no-spill must remain single-line JSON');
  const overParsed = JSON.parse(overLine);
  assert.equal(overParsed.ok, true);
  assert.equal(overParsed.truncated, true);
  assert.equal(overParsed.spill, undefined);

  // Error truncation under --compact --no-spill also emits valid single-line JSON.
  const errRes = await runCli(
    ['--compact', '--no-spill', '-e', 'throw new Error("E".repeat(600));'],
    { env: { CODEMODE_MAX_OUTPUT_CHARS: '250' } },
  );
  assert.equal(errRes.code, 1, errRes.stderr);
  const errLine = errRes.stdout.trim();
  assert.equal(errLine.includes('\n'), false, 'truncated error under --compact --no-spill must stay single-line JSON');
  const errParsed = JSON.parse(errLine);
  assert.equal(errParsed.ok, false);
  assert.equal(errParsed.truncated, true);
  assert.equal(errParsed.spill, undefined);
  assert.ok(typeof errParsed.error?.message === 'string' && errParsed.error.message.length > 0);
});

test('--compact --no-spill preserves small result when logs exceed maxChars', async () => {
  const res = await runCli(
    ['--compact', '--no-spill', '-e', 'console.log("L".repeat(1200)); return false;'],
    { env: { CODEMODE_MAX_OUTPUT_CHARS: '500', CODEMODE_QUIET: '1' } },
  );
  assert.equal(res.code, 0, res.stderr);
  const line = res.stdout.trim();
  assert.equal(line.includes('\n'), false, 'must remain single-line JSON');
  assert.ok(line.length <= 500, `expected <=500 chars, got ${line.length}: ${line}`);
  const parsed = JSON.parse(line);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.truncated, true);
  assert.equal(Object.hasOwn(parsed, 'result'), true, 'small result must survive large logs');
  assert.equal(parsed.result, false);
  assert.equal(Object.hasOwn(parsed, 'logs'), false, 'oversized logs should be dropped before result');
  assert.equal(parsed.spill, undefined);
});

test('--compact --no-spill always emits valid JSON even when unavailable metadata exceeds maxChars and maxBytes', async () => {
  const longAliases = Array.from({ length: 4 }, (_, i) => `unavailable_mcp_server_alias_${i}_${'x'.repeat(2500)}`);
  const canonical = {
    ok: true,
    version: '2.8.0',
    program: 'inline',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:00.001Z',
    logs: [],
    result: [],
    unavailable: longAliases,
    stats: { toolCalls: 0, turnsSaved: 0, durationMs: 1 },
  };
  const formatted = formatBoundedEnvelope(
    {
      ok: true,
      envelope: canonical,
      text: JSON.stringify(canonical, null, 2),
      maxChars: 500,
      maxBytes: 512,
      spillPath: null,
    },
    { compact: true },
  );
  assert.equal(formatted.truncated, true);
  assert.equal(formatted.text.includes('\n'), false, 'must remain single-line JSON');
  assert.ok(formatted.text.length <= 500, `expected <=500 chars, got ${formatted.text.length}`);
  assert.ok(Buffer.byteLength(formatted.text, 'utf8') <= 512, `expected <=512 bytes, got ${Buffer.byteLength(formatted.text, 'utf8')}`);
  const parsed = JSON.parse(formatted.text);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.unavailableCount, 4);
  assert.equal(parsed.spill, undefined);

  // Long Windows-style spill.path with tight maxChars (200) must still emit valid single-line JSON preserving spill.path.
  // Upper size limit is intentionally not asserted here because preserving an intact spill.path takes precedence over maxChars.
  const longSpillPath = `C:\\Users\\example\\AppData\\Local\\Temp\\${'nested-dir\\'.repeat(18)}run-123456.json`;
  const spillFormatted = formatBoundedEnvelope(
    {
      ok: true,
      envelope: { ...canonical, unavailable: [] },
      text: JSON.stringify(canonical, null, 2),
      maxChars: 200,
      maxBytes: 256,
      spillPath: longSpillPath,
    },
    { compact: true },
  );
  assert.equal(spillFormatted.truncated, true);
  assert.equal(spillFormatted.text.includes('\n'), false);
  const spillParsed = JSON.parse(spillFormatted.text);
  assert.equal(spillParsed.ok, true);
  assert.equal(spillParsed.truncated, true);
  assert.equal(spillParsed.spill?.path, longSpillPath);
});

test('--compact --help and --compact --version take precedence and exit 0', async () => {
  const helpRes = await runCli(['--compact', '--help']);
  assert.equal(helpRes.code, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /--compact/);

  const verRes = await runCli(['--compact', '--version']);
  assert.equal(verRes.code, 0, verRes.stderr);
  assert.match(verRes.stdout.trim(), /^\d+\.\d+\.\d+/);
});

test('--compact does not spill to disk when compact JSON fits maxChars even if canonical envelope exceeds it', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cm-compact-nospill-fit-'));
  try {
    const res = await runCli(
      ['--compact', '--spill-dir', outDir, '-e', 'return { items: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] };'],
      { env: { CODEMODE_MAX_OUTPUT_CHARS: '240' } },
    );
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.spill, undefined);
    assert.equal(parsed.truncated, undefined);
    assert.equal(readdirSync(outDir).length, 0, 'compact output that fits maxChars must not write a spill file');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('--compact rejects invalid mode combinations with exit 2 and no spill', async () => {
  const invalidCases = [
    ['--compact', '--serve-mcp'],
    ['--compact', '--http'],
    ['--compact', '--doctor'],
    ['--compact', '--setup'],
    ['--compact', '--install-skill', 'antigravity'],
    ['--compact', '--print-skill'],
    ['--compact', '--print-hook', 'claude'],
    ['--compact', '--list-tools'],
    ['--compact', '--verify-plan', 'plan.json'],
    ['--compact', '--execute-plan', 'plan.json'],
    ['--compact', '--validate', '-e', 'return 1;'],
    ['--compact'],
    ['--compact=true', '-e', 'return 1;'],
  ];

  for (const args of invalidCases) {
    assert.throws(() => parseCliArgs(args), undefined, `parseCliArgs should reject ${args.join(' ')}`);
  }

  const outDir = join(mkdtempSync(join(tmpdir(), 'codemode-compact-bad-')), 'spills');
  try {
    for (const args of invalidCases) {
      const res = await runCli(args, { env: { CODEMODE_OUT_DIR: outDir } });
      assert.equal(res.code, EXIT_CODES.USAGE_ERROR, `expected exit 2 for ${args.join(' ')}, got ${res.code}: ${res.stderr}`);
      assert.equal(existsSync(outDir), false, `must not create spill dir for ${args.join(' ')}`);
    }
  } finally {
    rmSync(join(outDir, '..'), { recursive: true, force: true });
  }
});

test('--help and --help-all document --compact while keeping --help <= 2400 chars', async () => {
  const shortRes = await runCli(['--help']);
  assert.equal(shortRes.code, 0, shortRes.stderr);
  assert.ok(shortRes.stdout.length <= 2400, `expected --help <= 2400 chars, got ${shortRes.stdout.length}`);
  assert.ok(shortRes.stdout.includes('--compact'));

  const fullRes = await runCli(['--help-all']);
  assert.equal(fullRes.code, 0, fullRes.stderr);
  assert.ok(fullRes.stdout.includes('--compact'));
  const programLines = fullRes.stdout
    .split(/\r?\n/)
    .filter((line) => /^ {2}mcp-code-mode (<program\.mjs>|--body-file|--code\|-e|-\|--stdin) /.test(line));
  assert.equal(programLines.length, 4);
  for (const line of programLines) {
    assert.ok(line.includes('[--compact]'), `expected [--compact] in usage line: ${line}`);
  }
});
