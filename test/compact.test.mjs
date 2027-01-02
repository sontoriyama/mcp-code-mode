import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { applyEnvelopeRedaction, compactErrorHint, createSpillHelper, formatBoundedEnvelope, projectCompactEnvelope, sanitizeSingleLineHint } from '../src/executor.mjs';
import { createDispatcher } from '../src/mcp-server.mjs';
import { createRegistry } from '../src/tools.mjs';
import { runProgram } from '../src/lib.mjs';
import { EXIT_CODES, parseCliArgs } from '../src/run.mjs';
import { CANONICAL_RECIPES } from '../src/skills-source.mjs';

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
  assert.equal(trimmed, '{"ok":true,"envelope":"json","result":{"a":1}}');

  const parsed = JSON.parse(trimmed);
  assert.deepEqual(parsed, { ok: true, envelope: 'json', result: { a: 1 } });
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
      assert.deepEqual(parsed, { ok: true, envelope: 'json', result: expected });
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
  assert.deepEqual(parsedWith, { ok: true, envelope: 'json', logs: ['line-1'], result: 42 });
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
  const { column: errColumn, ...errRest } = errEnv.error;
  assert.deepEqual(errRest, { kind: 'exception', name: 'Error', message: 'boom', line: 1 });
  assert.ok(Number.isInteger(errColumn) && errColumn > 0, `column: ${errColumn}`);
  assert.equal(errEnv.ok, false);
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
  // Canonical pretty envelope for `return { a: 1 }` is >240 chars, compact is 46 chars.
  const fitRes = await runCli(
    ['--compact', '--no-spill', '-e', 'return { a: 1 };'],
    { env: { CODEMODE_MAX_OUTPUT_CHARS: '240' } },
  );
  assert.equal(fitRes.code, 0, fitRes.stderr);
  assert.equal(fitRes.stdout.trim(), '{"ok":true,"envelope":"json","result":{"a":1}}');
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
    ['--compact', '--validate', '--doctor'],
    ['--full', '--doctor'],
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

// Minimal zero-dependency JSON Schema Draft 2020-12 validator for our contract schemas.
function validateAgainstSchema(schema, value, path = '$') {
  if (Array.isArray(schema.oneOf)) {
    const branchErrors = [];
    let matches = 0;
    for (const sub of schema.oneOf) {
      const errs = validateAgainstSchema(sub, value, path);
      if (errs.length === 0) matches += 1;
      else branchErrors.push(`(${sub.title || 'branch'}: ${errs.join('; ')})`);
    }
    if (matches !== 1) {
      return [`${path}: expected exactly 1 oneOf branch to match, got ${matches} ${branchErrors.join(' ')}`];
    }
    return [];
  }
  const errors = [];
  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actualType = value === null
      ? 'null'
      : Array.isArray(value)
        ? 'array'
        : (typeof value === 'number' && Number.isInteger(value))
          ? 'integer'
          : typeof value;
    const typeOk = allowedTypes.some((t) => (
      t === actualType || (t === 'number' && actualType === 'integer')
    ));
    if (!typeOk) {
      errors.push(`${path}: expected type ${allowedTypes.join('|')}, got ${actualType}`);
      return errors;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: value ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`);
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path}: string length ${value.length} < minLength ${schema.minLength}`);
    }
    if (typeof schema.pattern === 'string' && !(new RegExp(schema.pattern).test(value))) {
      errors.push(`${path}: string ${JSON.stringify(value)} does not match /${schema.pattern}/`);
    }
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path}: ${value} < minimum ${schema.minimum}`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${path}: array length ${value.length} < minItems ${schema.minItems}`);
    }
    if (schema.items) {
      value.forEach((item, idx) => {
        errors.push(...validateAgainstSchema(schema.items, item, `${path}[${idx}]`));
      });
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (!Object.hasOwn(value, req)) errors.push(`${path}: missing required property "${req}"`);
      }
    }
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(value)) {
      if (Object.hasOwn(props, k)) {
        errors.push(...validateAgainstSchema(props[k], v, `${path}.${k}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}: unexpected additional property "${k}"`);
      }
    }
  }
  return errors;
}

test('P0.1: --policy readonly and --preset read default to compact, --full restores canonical envelope, and invalid --preset/--full fail with exit 2', async () => {
  const cacheMock = resolve('test/fixtures/cache-mock-mcp-server.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'codemode-preset-read-'));
  try {
    const counter = join(dir, 'counts.json');
    // 1. --policy readonly defaults to compact single-line JSON
    const roDefault = await runCli(
      ['--policy', 'readonly', '--mcp', `cache=${process.execPath} "${cacheMock}"`, '-e', 'return await tools.mcp.cache.read_item({ id: 7 });'],
      { env: { CACHE_MOCK_COUNT_FILE: counter, CODEMODE_QUIET: '1' } },
    );
    assert.equal(roDefault.code, 0, roDefault.stderr);
    assert.equal(roDefault.stdout.trim().includes('\n'), false, 'readonly mode must emit single-line compact JSON by default');
    const roEnv = JSON.parse(roDefault.stdout.trim());
    assert.equal(roEnv.ok, true);
    assertNoVerboseTelemetry(roEnv, '--policy readonly default');

    // 2. --policy readonly --full and --preset read --full restore full canonical envelope
    const roFull = await runCli(
      ['--preset', 'read', '--full', '--mcp', `cache=${process.execPath} "${cacheMock}"`, '-e', 'return await tools.mcp.cache.read_item({ id: 8 });'],
      { env: { CACHE_MOCK_COUNT_FILE: counter, CODEMODE_QUIET: '1' } },
    );
    assert.equal(roFull.code, 0, roFull.stderr);
    assert.equal(roFull.stdout.trim().includes('\n'), true);
    const fullEnv = JSON.parse(roFull.stdout);
    assert.equal(typeof fullEnv.version, 'string');
    assert.equal(typeof fullEnv.stats?.durationMs, 'number');

    // 3. --preset read enforces readonly (blocks writes with READONLY_POLICY_BLOCKED + 1-line hint)
    const blocked = await runCli(
      ['--preset=read', '--mcp', `cache=${process.execPath} "${cacheMock}"`, '-e', 'return await tools.mcp.cache.write_item({ id: 1 });'],
      { env: { CACHE_MOCK_COUNT_FILE: counter, CODEMODE_QUIET: '1' } },
    );
    assert.equal(blocked.code, EXIT_CODES.PROGRAM_ERROR);
    const blockedEnv = JSON.parse(blocked.stdout.trim());
    assert.equal(blockedEnv.ok, false);
    assert.equal(blockedEnv.error.code, 'READONLY_POLICY_BLOCKED');
    assert.match(blockedEnv.hint, /--policy readonly/);
    assert.equal(blockedEnv.hint.includes('\n'), false);
    assertNoVerboseTelemetry(blockedEnv);

    // 4. runProgram in src/lib.mjs defaults to compact under policy: 'readonly' and honors verbose: true
    const libCompact = await runProgram({
      code: 'return { x: 1 };',
      config: { policy: 'readonly' },
    });
    assertNoVerboseTelemetry(libCompact.envelope, 'runProgram policy:readonly default');
    const libVerbose = await runProgram({
      code: 'return { x: 1 };',
      config: { policy: 'readonly', verbose: true },
    });
    assert.equal(typeof libVerbose.envelope.version, 'string');
    assert.equal(typeof libVerbose.envelope.stats?.durationMs, 'number');
    await assert.rejects(
      () => runProgram({ code: 'return 1;', config: { compact: true, verbose: true } }),
      TypeError,
    );

    // 5. Invalid --preset preserves raw user value in error message (P2 fix) and invalid combinations exit 2
    assert.throws(() => parseCliArgs(['--preset', 'FooBar', '-e', 'return 1;']), /unknown --preset: FooBar \(supported: read\)/);
    for (const badArgs of [
      ['--preset', 'FooBar', '-e', 'return 1;'],
      ['--preset', 'read', '--doctor'],
      ['--preset', 'read', '--serve-mcp'],
      ['--preset', 'read', '--validate', '-e', 'return 1;'],
      ['--preset', 'read'],
      ['--full', '--doctor'],
      ['--full', '--list-tools'],
      ['--full', '--validate', '-e', 'return 1;'],
      ['--full'],
    ]) {
      const badRes = await runCli(badArgs);
      assert.equal(badRes.code, EXIT_CODES.USAGE_ERROR, `expected exit 2 for ${badArgs.join(' ')}, got ${badRes.code}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0.1: --serve-mcp run_code defaults to compact, supports verbose: true / compact: false / --full, and keeps read_spill canonical', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'codemode-mcp-compact-'));
  const disp = createDispatcher({
    version: '2.8.2-test',
    registry: createRegistry(),
    outDir,
    alwaysSpill: true,
    stderrWrite: () => {},
  });
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  try {
    // 1. Default run_code is compact while disk spill + read_spill remain full canonical
    const defCall = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { _meta: meta, name: 'run_code', arguments: { code: 'return { tag: "SPILL_MARKER_77" };' } },
    });
    const defText = defCall.result.content[0].text;
    assert.equal(defText.includes('\n'), false, `expected single-line compact run_code text, got: ${defText}`);
    const defEnv = JSON.parse(defText);
    assert.equal(defEnv.ok, true);
    assert.deepEqual(defEnv.result, { tag: 'SPILL_MARKER_77' });
    assert.ok(defEnv.spill?.path);
    assertNoVerboseTelemetry(defEnv, 'MCP run_code default');

    // Disk spill is canonical
    const diskSpill = JSON.parse(readFileSync(defEnv.spill.path, 'utf8'));
    assert.equal(diskSpill.version, '2.8.2-test');
    assert.equal(typeof diskSpill.stats?.durationMs, 'number');

    // read_spill page and query remain canonical
    const pageCall = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { _meta: meta, name: 'read_spill', arguments: { path: defEnv.spill.path, offset: 0, maxChars: 5000 } },
    });
    const pagePayload = pageCall.result.structuredContent;
    assert.equal(typeof pagePayload.text, 'string');
    assert.match(pagePayload.text, /"version": "2\.8\.2-test"/);
    assert.equal(pagePayload.truncated, false);
    assert.equal(pagePayload.nextOffset, null);

    const grepCall = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { _meta: meta, name: 'read_spill', arguments: { path: defEnv.spill.path, query: 'SPILL_MARKER_77', contextChars: 10 } },
    });
    const grepPayload = grepCall.result.structuredContent;
    assert.equal(grepPayload.returned, 1);
    assert.equal(grepPayload.matches[0].match, 'SPILL_MARKER_77');

    // 2. verbose: true and compact: false return full canonical envelope
    for (const [reqId, extra] of [[4, { verbose: true }], [5, { compact: false }]]) {
      const fullCall = await disp.handleMessage({
        jsonrpc: '2.0',
        id: reqId,
        method: 'tools/call',
        params: { _meta: meta, name: 'run_code', arguments: { code: 'return 99;', ...extra } },
      });
      const fullEnv = JSON.parse(fullCall.result.content[0].text);
      assert.equal(fullEnv.version, '2.8.2-test');
      assert.equal(typeof fullEnv.startedAt, 'string');
      assert.equal(typeof fullEnv.stats?.durationMs, 'number');
    }

    // 3. Conflicting compact: true + verbose: true returns isError: true
    const conflictCall = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { _meta: meta, name: 'run_code', arguments: { code: 'return 1;', compact: true, verbose: true } },
    });
    assert.equal(conflictCall.result.isError, true);
    assert.match(conflictCall.result.content[0].text, /cannot combine compact: true with verbose: true/);
  } finally {
    disp.close('done');
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('P1.5 & P1.6: schemas/ packaged in package.json, runtime payloads conform to strict JSON Schemas, and compactErrorHint covers errors & truncation in 1 line', async () => {
  const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('schemas/'), 'package.json files must include "schemas/"');
  assert.equal(pkg.exports?.['./schemas/*'], './schemas/*', 'package.json exports must expose "./schemas/*"');

  const compactSchema = JSON.parse(readFileSync(resolve('schemas/compact-envelope.schema.json'), 'utf8'));
  const spillSchema = JSON.parse(readFileSync(resolve('schemas/spill-result.schema.json'), 'utf8'));

  // Negative schema test: verbose canonical envelope MUST be rejected by strict compact-envelope.schema.json
  const verboseRejection = validateAgainstSchema(compactSchema, {
    ok: true,
    version: '2.8.2',
    result: 1,
    stats: { toolCalls: 0, turnsSaved: 0, durationMs: 1 },
  });
  assert.ok(verboseRejection.length > 0, 'strict compact schema must reject verbose keys');

  // Sanitization guarantees single-line hint without control characters
  assert.equal(sanitizeSingleLineHint('Line 1\r\nLine 2\t\tLine 3'), 'Line 1 Line 2 Line 3');
  assert.equal(sanitizeSingleLineHint('   \r\n  '), null);

  // Validate compactErrorHint across all error & truncation categories and check against schema
  const errorEnvelopes = [
    { ok: true, truncated: true, spill: { path: '/tmp/run.json' }, result: null },
    { ok: true, truncated: true, result: null },
    { ok: false, timedOut: true, error: { kind: 'timeout', timeoutMs: 100, message: 'timed out' } },
    { ok: false, cancelled: true, error: { kind: 'exception', message: 'cancelled' } },
    { ok: false, error: { kind: 'exception', code: 'ENOENT', message: 'spawn gh ENOENT' } },
    { ok: false, error: { kind: 'exception', code: 'EACCES', message: 'EACCES' } },
    { ok: false, error: { kind: 'tool-call', toolName: 'mcp.x.y', message: 'fetch failed: ECONNREFUSED 127.0.0.1:8787' } },
    { ok: false, error: { kind: 'tool-call', toolName: 'mcp.x.y', code: 'ETIMEDOUT', message: 'connect ETIMEDOUT' } },
    { ok: false, error: { kind: 'tool-call', toolName: 'mcp.x.y', code: 'TOOL_DENIED', message: 'denied' } },
    { ok: false, error: { kind: 'tool-call', toolName: 'mcp.x.y', code: 'DESTRUCTIVE_TOOL_BLOCKED', message: 'destructive' } },
    { ok: false, error: { kind: 'tool-call', toolName: 'mcp.x.y', code: 'DESTRUCTIVE_POLICY_UNVERIFIED', message: 'unverified' } },
    { ok: false, error: { kind: 'tool-call', toolName: 'mcp.x.y', code: 'READONLY_POLICY_BLOCKED', message: 'readonly' } },
    { ok: false, error: { kind: 'exception', code: 'QUOTA_TOOL_CALLS', message: 'quota' } },
    { ok: false, error: { kind: 'exception', code: 'SUBCALL_TIMEOUT', message: 'subcall' } },
    { ok: false, error: { kind: 'exception', code: 'STATE_LIMIT_EXCEEDED', message: 'state' } },
    { ok: false, error: { kind: 'sandbox', code: 'SANDBOX_UNAVAILABLE', message: 'quickjs missing' } },
    { ok: false, error: { kind: 'sandbox', code: 'SANDBOX_ESCAPE_BLOCKED', message: 'escape' } },
    { ok: false, error: { kind: 'process-exit', exitCode: 1, message: 'process.exit blocked' } },
    { ok: false, error: { kind: 'exception', name: 'SyntaxError', message: 'Unexpected token :' } },
  ];

  for (const sample of errorEnvelopes) {
    const hint = compactErrorHint(sample);
    assert.ok(typeof hint === 'string' && hint.length > 0, `expected non-empty hint for ${JSON.stringify(sample)}`);
    assert.equal(/[\r\n]/.test(hint), false, `hint must be 1 line: ${hint}`);
    const projected = projectCompactEnvelope({ ...sample, version: '2.8.2', program: 'inline', stats: { redaction: { count: 1 } } });
    assert.equal(projected.hint, hint);
    assert.deepEqual(validateAgainstSchema(compactSchema, projected), []);
  }

  // Validate bounded compact truncation + real spill.read / spill.grep outputs against schemas
  const outDir = mkdtempSync(join(tmpdir(), 'codemode-schema-runtime-'));
  try {
    const res = await runCli(
      ['--compact', '-e', 'return { list: Array.from({ length: 120 }, (_, i) => ({ id: i, text: "ITEM_" + i + "_" + "x".repeat(40) })) };'],
      { env: { CODEMODE_OUT_DIR: outDir, CODEMODE_MAX_OUTPUT_CHARS: '700', CODEMODE_QUIET: '1' } },
    );
    assert.equal(res.code, 0, res.stderr);
    const truncCompact = JSON.parse(res.stdout.trim());
    assert.equal(truncCompact.truncated, true);
    assert.ok(typeof truncCompact.hint === 'string' && !truncCompact.hint.includes('\n'));
    assert.deepEqual(validateAgainstSchema(compactSchema, truncCompact), []);

    const spill = createSpillHelper(outDir);
    const page1 = spill.read({ path: truncCompact.spill.path, offset: 0, maxChars: 200 });
    assert.equal(page1.truncated, true);
    assert.equal(typeof page1.nextOffset, 'number');
    assert.deepEqual(validateAgainstSchema(spillSchema, page1), []);

    const pageEnd = spill.read({ path: truncCompact.spill.path, offset: 0, maxChars: 100000 });
    assert.equal(pageEnd.truncated, false);
    assert.equal(pageEnd.nextOffset, null);
    assert.deepEqual(validateAgainstSchema(spillSchema, pageEnd), []);

    const grepSingle = spill.grep({ path: truncCompact.spill.path, pattern: 'ITEM_42', contextChars: 20 });
    assert.equal(grepSingle.returned, 1);
    assert.deepEqual(validateAgainstSchema(spillSchema, grepSingle), []);

    const grepAll = spill.grep({ all: true, pattern: 'ITEM_1', maxMatches: 3, offsetsOnly: true });
    assert.equal(grepAll.all, true);
    assert.deepEqual(validateAgainstSchema(spillSchema, grepAll), []);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('--doctor --compact prints one line under 1.5 KB with the same exit code as --doctor', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codemode-doctor-compact-'));
  try {
    const env = { HOME: home, USERPROFILE: home, CODEMODE_OUT_DIR: join(home, 'spills') };
    const full = await runCli(['--doctor'], { env });
    const res = await runCli(['--doctor', '--compact'], { env });
    assert.equal(res.code, full.code, res.stderr);
    assert.equal(res.stdout.trim().includes('\n'), false);
    assert.ok(res.stdout.length < 1500, `got ${res.stdout.length} chars`);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.pathShadowed, JSON.parse(full.stdout).pathShadowing.shadowed);
    assert.equal(report.mcpEntries, undefined);
    assert.ok(report.skills.missing > 0);

    const badConfig = join(home, 'mcp.json');
    writeFileSync(badConfig, JSON.stringify({ mcpServers: { broken: { command: 'no-such-binary-xyz' } } }));
    const failing = await runCli(['--doctor', '--compact', '--mcp-config', badConfig], { env });
    assert.equal(failing.code, EXIT_CODES.PROGRAM_ERROR);
    assert.deepEqual(JSON.parse(failing.stdout).failed, ['mcpConfig: broken']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('SKILL.md recipes run as published through --body-file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-recipes-'));
  const skill = readFileSync(resolve('SKILL.md'), 'utf8').replaceAll('\r\n', '\n');
  const run = async (name, args) => {
    const code = CANONICAL_RECIPES[name];
    assert.ok(skill.includes(code), `SKILL.md must contain the ${name} recipe`);
    const file = join(dir, `${name}.js`);
    writeFileSync(file, code);
    // A nested `node --test` must not inherit the parent runner's context.
    const res = await runCli(['--body-file', file, JSON.stringify(args), '--compact', '--no-telemetry'], {
      env: { CODEMODE_OUT_DIR: join(dir, 'spills'), NODE_TEST_CONTEXT: undefined },
    });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    return JSON.parse(res.stdout).result;
  };
  try {
    const failingTest = join(dir, 'x.test.mjs');
    writeFileSync(failingTest, "import test from 'node:test';\ntest('passes', () => {});\ntest('boom case', () => { throw new Error('NEEDLE'); });\n");
    const triage = await run('triage', { files: [failingTest] });
    assert.deepEqual(
      { exitCode: triage.exitCode, pass: triage.pass, fail: triage.fail, failingTests: triage.failingTests },
      { exitCode: 1, pass: 1, fail: 1, failingTests: ['boom case'] },
    );
    assert.match(readFileSync(triage.logPath, 'utf8'), /NEEDLE/);

    const sweep = await run('sweep', { pattern: 'export function projectCompactDoctor', paths: ['src'] });
    assert.equal(sweep.matches, 1);
    assert.match(sweep.excerpt, /src\/doctor\.mjs/);
    assert.equal((await run('sweep', { pattern: 'no_such_needle_[q]{9}', paths: ['src'] })).matches, 0);

    const snapshot = join(dir, 'snapshot.txt');
    writeFileSync(snapshot, 'div\n  button "Send"\n  text\n');
    const filtered = await run('filter', { file: snapshot, pattern: 'button' });
    assert.deepEqual(filtered.hits, [{ line: 2, text: 'button "Send"' }]);
    assert.equal(filtered.total, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
