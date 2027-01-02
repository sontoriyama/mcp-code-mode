import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatBoundedEnvelope } from '../src/executor.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN_MJS = join(REPO_ROOT, 'src', 'run.mjs');

function cliEnv(extra = {}) {
  const env = { ...process.env };
  delete env.CODEMODE_TELEMETRY_FILE;
  delete env.CODEMODE_TELEMETRY_DIR;
  delete env.CODEMODE_NO_TELEMETRY;
  delete env.CODEMODE_TELEMETRY;
  delete env.CODEMODE_OUT_DIR;
  delete env.NODE_TEST_CONTEXT;
  delete env.MCP_CODE_MODE_PLUGIN_DIRS;
  delete env.CODEMODE_PLUGIN_DIR;
  return { ...env, CODEMODE_QUIET: '1', ...extra };
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-p1-envelope-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCli(args, { cwd, env = {} } = {}) {
  return spawnSync(process.execPath, [RUN_MJS, ...args], {
    cwd: cwd ?? REPO_ROOT,
    env: cliEnv(env),
    encoding: 'utf8',
    timeout: 30000,
  });
}

function parseSingleLineJson(stdout) {
  const text = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  assert.equal(text.includes('\n'), false, `expected a single-line JSON stdout, got: ${stdout}`);
  return JSON.parse(text);
}

test('--format json wraps wrap passthrough into one JSON envelope (point 6)', () => withTempDir((dir) => {
  const script = "process.stdout.write('hello\\n'); process.stderr.write('oops\\n')";
  const res = runCli(['--format', 'json', '--no-spill', 'wrap', '--', process.execPath, '-e', script], { cwd: dir });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, '');
  const payload = parseSingleLineJson(res.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.envelope, 'passthrough');
  assert.equal(payload.passthrough, true);
  assert.equal(payload.recipe, 'wrap');
  assert.equal(payload.exitCode, 0);
  assert.equal(payload.bytes, 11);
  assert.equal(payload.stdoutBytes, 6);
  assert.equal(payload.stderrBytes, 5);
  assert.equal(payload.lossyUtf8, undefined);
  assert.equal(payload.stdout, 'hello\n');
  assert.equal(payload.stderr, 'oops\n');
  assert.equal(typeof payload.command, 'string');
  assert.equal(payload.command.includes('-e'), true);
  assert.equal(Object.hasOwn(payload, 'savings'), false);
}));

test('--format json keeps the wrapped exit code and ok:false for failing commands', () => withTempDir((dir) => {
  const script = "process.stdout.write('x'); process.exit(3)";
  const res = runCli(['--format', 'json', '--no-spill', 'wrap', '--', process.execPath, '-e', script], { cwd: dir });
  assert.equal(res.status, 3, res.stderr);
  assert.equal(res.stderr, '');
  const payload = parseSingleLineJson(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.envelope, 'passthrough');
  assert.equal(payload.passthrough, true);
  assert.equal(payload.exitCode, 3);
  assert.equal(payload.stdout, 'x');
  assert.equal(payload.stderr, '');
}));

test('--format=json equals --format json', () => withTempDir((dir) => {
  const script = "process.stdout.write('same')";
  const spaced = runCli(['--format', 'json', '--no-spill', 'wrap', '--', process.execPath, '-e', script], { cwd: dir });
  const joined = runCli(['--format=json', '--no-spill', 'wrap', '--', process.execPath, '-e', script], { cwd: dir });
  assert.equal(spaced.status, 0, spaced.stderr);
  assert.equal(joined.status, 0, joined.stderr);
  assert.equal(joined.stderr, '');
  assert.deepEqual(parseSingleLineJson(joined.stdout), parseSingleLineJson(spaced.stdout));
}));

test('default and --format auto keep raw wrap passthrough byte-for-byte', () => withTempDir((dir) => {
  const script = "process.stdout.write('raw-out'); process.stderr.write('raw-err')";
  const plain = runCli(['wrap', '--', process.execPath, '-e', script], { cwd: dir });
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, 'raw-out');
  assert.equal(plain.stderr, 'raw-err');
  const auto = runCli(['--format', 'auto', 'wrap', '--', process.execPath, '-e', script], { cwd: dir });
  assert.equal(auto.status, 0, auto.stderr);
  assert.equal(auto.stdout, 'raw-out');
  assert.equal(auto.stderr, 'raw-err');
}));

test('invalid --format value is a usage error with exact stderr', () => {
  const res = runCli(['--format', 'yaml', 'wrap', '--', process.execPath, '-e', '0']);
  assert.equal(res.status, 2);
  assert.equal(res.stdout, '');
  assert.equal(res.stderr, '[codemode] invalid --format value: yaml (expected: json, auto)\n[codemode] Run "mcp-code-mode --help" for usage.\n');
});

test('--format without a value is a usage error with exact stderr', () => {
  const res = runCli(['--format']);
  assert.equal(res.status, 2);
  assert.equal(res.stdout, '');
  assert.equal(res.stderr, '[codemode] --format requires a value: json or auto\n[codemode] Run "mcp-code-mode --help" for usage.\n');
  const flagAsValue = runCli(['--format', '--compact', '-e', 'return 1']);
  assert.equal(flagAsValue.status, 2);
  assert.equal(flagAsValue.stdout, '');
  assert.equal(flagAsValue.stderr, '[codemode] --format requires a value: json or auto\n[codemode] Run "mcp-code-mode --help" for usage.\n');
});

test('--format json is accepted for a positional program file', () => withTempDir((dir) => {
  writeFileSync(join(dir, 'prog.mjs'), 'export default async function run() { return 7; }\n');
  const res = runCli(['--format', 'json', '--no-spill', '--no-telemetry', 'prog.mjs'], { cwd: dir });
  assert.equal(res.status, 0, res.stderr);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.envelope, 'json');
  assert.equal(payload.result, 7);
}));

test('--format is only supported for programs and recipes', () => {
  for (const mode of ['stats', 'gain', '--doctor', 'migrate', '--list-tools', 'init', '--setup']) {
    const res = runCli(['--format', 'json', mode]);
    assert.equal(res.status, 2, mode);
    assert.equal(res.stdout, '', mode);
    assert.equal(res.stderr, '[codemode] --format is only supported for programs and recipes\n[codemode] Run "mcp-code-mode --help" for usage.\n', mode);
  }
});

test('--format json emits the wrapper at exactly the threshold length and falls back one byte under', () => withTempDir((dir) => {
  const script = "process.stdout.write('ab')";
  const cmd = ['--format', 'json', '--no-spill', '--no-telemetry', 'wrap', '--', process.execPath, '-e', script];
  const loose = runCli(['--format', 'json', '--threshold', '100000', '--no-spill', '--no-telemetry', 'wrap', '--', process.execPath, '-e', script], { cwd: dir });
  assert.equal(loose.status, 0, loose.stderr);
  const wrapperLength = Buffer.byteLength(loose.stdout.endsWith('\n') ? loose.stdout.slice(0, -1) : loose.stdout, 'utf8');
  const exact = runCli([...cmd.slice(0, 2), '--threshold', String(wrapperLength), ...cmd.slice(2)], { cwd: dir });
  assert.equal(exact.status, 0, exact.stderr);
  assert.equal(parseSingleLineJson(exact.stdout).envelope, 'passthrough');
  const under = runCli([...cmd.slice(0, 2), '--threshold', String(wrapperLength - 1), ...cmd.slice(2)], { cwd: dir });
  assert.equal(under.status, 0, under.stderr);
  const underPayload = parseSingleLineJson(under.stdout);
  assert.equal(underPayload.envelope, 'json');
  assert.equal(underPayload.recipe, 'wrap');
  assert.equal(Object.hasOwn(underPayload, 'stdout'), false);
}));

test('program envelopes carry envelope:"json" in full, compact and truncated forms', () => withTempDir((dir) => {
  const full = runCli(['--no-spill', '--no-telemetry', '-e', 'return { a: 1 }'], { cwd: dir });
  assert.equal(full.status, 0, full.stderr);
  // The full canonical envelope stays pretty-printed (indent 2); only compact/truncated are single-line.
  const fullPayload = JSON.parse(full.stdout);
  assert.equal(fullPayload.ok, true);
  assert.equal(fullPayload.envelope, 'json');
  assert.deepEqual(fullPayload.result, { a: 1 });

  const compact = runCli(['--compact', '--no-spill', '--no-telemetry', '-e', 'return { a: 1 }'], { cwd: dir });
  assert.equal(compact.status, 0, compact.stderr);
  const compactPayload = parseSingleLineJson(compact.stdout);
  assert.equal(compactPayload.ok, true);
  assert.equal(compactPayload.envelope, 'json');
  assert.deepEqual(compactPayload.result, { a: 1 });

  const truncated = runCli(['--compact', '--no-spill', '--no-telemetry', '-e', "return 'x'.repeat(2000)"], {
    cwd: dir,
    env: { CODEMODE_MAX_OUTPUT_CHARS: '500' },
  });
  const truncatedPayload = parseSingleLineJson(truncated.stdout);
  assert.equal(truncatedPayload.envelope, 'json');
  assert.equal(truncatedPayload.truncated, true);
}));

test('recipe JSON payloads carry envelope:"json" (wrap summary and test)', () => withTempDir((dir) => {
  const wrap = runCli(['--no-spill', '--no-telemetry', 'wrap', '--threshold', '1', '--', process.execPath, '-e', "console.log('ok')"], { cwd: dir });
  assert.equal(wrap.status, 0, wrap.stderr);
  const wrapPayload = parseSingleLineJson(wrap.stdout);
  assert.equal(wrapPayload.envelope, 'json');
  assert.equal(wrapPayload.recipe, 'wrap');
  assert.equal(wrapPayload.ok, true);

  writeFileSync(join(dir, 'sample.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('passes', () => { assert.equal(1, 1); });\n");
  const recipe = runCli(['--no-spill', '--no-telemetry', 'test', '--', 'node', '--test', 'sample.test.mjs'], { cwd: dir });
  assert.equal(recipe.status, 0, recipe.stderr);
  const recipePayload = parseSingleLineJson(recipe.stdout);
  assert.equal(recipePayload.envelope, 'json');
  assert.equal(recipePayload.recipe, 'test');
  assert.equal(recipePayload.ok, true);
  assert.equal(recipePayload.counts?.passed, 1);
}));

test('--format json redacts wrapper streams and carries no savings or byte buffers', () => withTempDir((dir) => {
  const secret = 'ghp_' + 'A'.repeat(36);
  const script = `process.stdout.write('o ${secret}\\n'); process.stderr.write('e ${secret}\\n')`;
  const res = runCli(['--format', 'json', '--no-spill', '--no-telemetry', 'wrap', '--', process.execPath, '-e', script], { cwd: dir });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, '');
  assert.equal(res.stdout.includes(secret), false);
  const payload = parseSingleLineJson(res.stdout);
  assert.deepEqual(Object.keys(payload).slice(0, 3), ['ok', 'envelope', 'passthrough']);
  assert.equal(payload.stdout.includes('[redacted]'), true);
  assert.equal(payload.stderr.includes('[redacted]'), true);
  assert.equal(payload.redacted, 2);
  assert.equal(Object.hasOwn(payload, 'savings'), false);
  assert.equal(typeof payload.stdoutBytes, 'number');
  assert.equal(typeof payload.stderrBytes, 'number');
  assert.equal(Buffer.isBuffer(payload.stdoutBytes), false);
}));

test('--format json marks lossyUtf8 and keeps raw byte counts for non-UTF-8 output', () => withTempDir((dir) => {
  const script = "process.stdout.write(Buffer.from([0xff, 0x41]))";
  const res = runCli(['--format', 'json', '--redact=off', '--no-spill', '--no-telemetry', 'wrap', '--', process.execPath, '-e', script], { cwd: dir });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, '');
  const payload = parseSingleLineJson(res.stdout);
  assert.equal(payload.envelope, 'passthrough');
  assert.equal(payload.bytes, 2);
  assert.equal(payload.stdoutBytes, 2);
  assert.equal(payload.stderrBytes, 0);
  assert.equal(payload.lossyUtf8, true);
  assert.equal(payload.stdout.includes('\uFFFD'), true);
}));

test('--format json falls through to the bounded JSON summary when the escaped wrapper exceeds --threshold', () => withTempDir((dir) => {
  const script = "process.stdout.write('\\n'.repeat(100))";
  const res = runCli(['--format', 'json', '--threshold', '120', '--no-spill', '--no-telemetry', 'wrap', '--', process.execPath, '-e', script], { cwd: dir });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, '');
  const payload = parseSingleLineJson(res.stdout);
  assert.equal(payload.envelope, 'json');
  assert.equal(payload.recipe, 'wrap');
  assert.equal(payload.passthrough ?? false, false);
  assert.equal(Object.hasOwn(payload, 'stdout'), false);
}));

test('--format json above the threshold equals auto and keeps envelope:json', () => withTempDir((dir) => {
  const cmd = ['wrap', '--threshold', '1', '--no-spill', '--no-telemetry', '--', process.execPath, '-e', "console.log('x'.repeat(20))"];
  const auto = runCli(cmd, { cwd: dir });
  const json = runCli(['--format', 'json', ...cmd], { cwd: dir });
  assert.equal(auto.status, 0, auto.stderr);
  assert.equal(json.status, 0, json.stderr);
  const a = parseSingleLineJson(auto.stdout);
  const j = parseSingleLineJson(json.stdout);
  assert.equal(a.envelope, 'json');
  assert.equal(j.envelope, 'json');
  assert.equal(j.passthrough ?? false, false);
  const strip = ({ savings, spill, ...rest }) => rest;
  assert.deepEqual(strip(j), strip(a));
}));

test('envelope marker stays immediately after ok in program and recipe payloads', () => withTempDir((dir) => {
  const program = parseSingleLineJson(runCli(['--compact', '--no-spill', '--no-telemetry', '-e', 'return 1'], { cwd: dir }).stdout);
  assert.deepEqual(Object.keys(program).slice(0, 2), ['ok', 'envelope']);
  const wrap = parseSingleLineJson(runCli(['--no-spill', '--no-telemetry', 'wrap', '--threshold', '1', '--', process.execPath, '-e', "console.log('ok')"], { cwd: dir }).stdout);
  assert.deepEqual(Object.keys(wrap).slice(0, 2), ['ok', 'envelope']);
}));

test('--format json keeps lossyUtf8 with redaction on and repeats identically on the same spill dir', () => withTempDir((dir) => {
  const secret = 'ghp_' + 'B'.repeat(36);
  const script = `process.stdout.write(Buffer.concat([Buffer.from([0xff]), Buffer.from('tok ' + ${JSON.stringify(secret)})]))`;
  const runs = [0, 1].map(() => runCli(['--format', 'json', '--no-spill', '--no-telemetry', '--spill-dir', join(dir, 'sp'), 'wrap', '--', process.execPath, '-e', script], { cwd: dir }));
  for (const res of runs) {
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, '');
    assert.equal(res.stdout.includes(secret), false);
    const payload = parseSingleLineJson(res.stdout);
    assert.equal(payload.envelope, 'passthrough');
    assert.equal(payload.lossyUtf8, true);
    assert.equal(payload.bytes, payload.stdoutBytes + payload.stderrBytes);
    assert.equal(payload.stdout.includes('[redacted]'), true);
  }
  assert.deepEqual(parseSingleLineJson(runs[1].stdout), parseSingleLineJson(runs[0].stdout));
}));

test('non-compact slim bounded success preserves unavailableCount and the marker after ok', () => {
  const spillPath = 'C:\\t\\' + 'd'.repeat(230) + '.json';
  const unavailable = Array.from({ length: 80 }, (_, i) => ({ alias: 'srv', reason: 'x'.repeat(20) + i }));
  const env = {
    ok: true,
    version: '2.43.1',
    program: 'run_code',
    startedAt: 't0',
    finishedAt: 't1',
    logs: [],
    result: 'x'.repeat(4000),
    unavailable,
    stats: { toolCalls: 0, turnsSaved: 0, durationMs: 1 },
  };
  const outcome = {
    ok: true,
    envelope: env,
    text: JSON.stringify(env),
    maxChars: 400,
    maxBytes: null,
    spillPath,
    truncated: true,
  };
  const formatted = formatBoundedEnvelope(outcome, { hint: 'Truncated; page with read_spill({ name: "a.json" }).' });
  const payload = JSON.parse(formatted.text);
  assert.equal(payload.hint.includes('read_spill'), true);
  assert.equal(payload.unavailableCount, 80);
  assert.deepEqual(Object.keys(payload).slice(0, 2), ['spill', 'ok']);
  assert.equal(Object.keys(payload)[2], 'envelope');
});

test('--help-all documents --format <json|auto> and the envelope marker', () => {
  const res = runCli(['--help-all']);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.includes('--format <json|auto>'), true);
  assert.equal(res.stdout.includes('envelope'), true);
});

test('compact envelope schema declares the envelope marker', () => {
  const schema = JSON.parse(readFileSync(join(REPO_ROOT, 'schemas', 'compact-envelope.schema.json'), 'utf8'));
  assert.deepEqual(schema.properties.envelope.enum, ['json']);
});
