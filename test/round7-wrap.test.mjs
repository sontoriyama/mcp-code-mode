import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RECIPE_NAMES,
  WRAP_DEFAULT_GREP,
  WRAP_DEFAULT_THRESHOLD_BYTES,
  compileWrapGrep,
  executeRecipe,
  summarizeWrapOutput,
} from '../src/recipes.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN = join(ROOT, 'src', 'run.mjs');

function cliResult(args, { env = {} } = {}) {
  const res = spawnSync(process.execPath, [RUN, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return { code: res.status, stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
}

function tempSpillDir() {
  return mkdtempSync(join(tmpdir(), 'cmc-wrap-'));
}

test('wrap: --help works and exits 0', () => {
  const res = cliResult(['wrap', '--help']);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /^usage: mcp-code-mode wrap/);
  assert.match(res.stdout, /--threshold/);
  assert.match(res.stdout, /--grep/);
  assert.match(res.stdout, /--head/);
  assert.match(res.stdout, /--tail/);
  assert.match(res.stdout, /--max-line-chars/);
  assert.match(res.stdout, /not ok/);
  assert.ok(RECIPE_NAMES.includes('wrap'));
});

test('wrap: small output below default 8 KB passes through identically without spill (exit 0)', () => {
  const spillDir = tempSpillDir();
  const script = "process.stdout.write('hello\\r\\nworld');process.stderr.write('note');";
  const direct = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  const wrapped = cliResult(['wrap', '--spill-dir', spillDir, '--', process.execPath, '-e', script]);
  assert.equal(wrapped.code, 0, wrapped.stderr);
  assert.equal(wrapped.stdout, direct.stdout);
  assert.equal(wrapped.stderr, direct.stderr);
  assert.deepEqual(readdirSync(spillDir), [], 'no spill file should be created under threshold');
});

test('wrap: small output preserves non-zero exit code identically', () => {
  const spillDir = tempSpillDir();
  const script = "process.stdout.write('out');process.stderr.write('err');process.exit(3);";
  const direct = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  const wrapped = cliResult(['wrap', '--spill-dir', spillDir, '--', process.execPath, '-e', script]);
  assert.equal(wrapped.code, 3);
  assert.equal(wrapped.stdout, direct.stdout);
  assert.equal(wrapped.stderr, direct.stderr);
  assert.deepEqual(readdirSync(spillDir), []);
});

test('wrap: large output over default 8 KB spills full text and returns summary with head, tail, counts, and grep matches', () => {
  const spillDir = tempSpillDir();
  const script = [
    'for (let i = 1; i <= 200; i++) {',
    '  const line = i === 42 ? "NEEDLE_MIDDLE_42 line " + "x".repeat(40)',
    '    : i === 80 ? "ERROR: something broke at step 80 " + "y".repeat(30)',
    '    : i === 120 ? "WARN: deprecated flag at step 120 " + "z".repeat(30)',
    '    : "log line " + i + " " + "a".repeat(45);',
    '  console.log(line);',
    '}',
  ].join('\n');
  const res = cliResult(['wrap', '--spill-dir', spillDir, '--', process.execPath, '-e', script]);
  assert.equal(res.code, 0, res.stderr);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.recipe, 'wrap');
  assert.equal(payload.exitCode, 0);
  assert.equal(payload.thresholdBytes, WRAP_DEFAULT_THRESHOLD_BYTES);
  assert.ok(payload.bytes > WRAP_DEFAULT_THRESHOLD_BYTES);
  assert.equal(payload.counts.lines, 200);
  assert.equal(payload.counts.matches, 2);
  assert.equal(payload.head.length, 10);
  assert.equal(payload.tail.length, 10);
  assert.match(payload.head[0], /^log line 1 /);
  assert.match(payload.tail[9], /^log line 200 /);
  assert.equal(payload.matches.length, 2);
  assert.match(payload.matches[0], /^ERROR: something broke at step 80/);
  assert.match(payload.matches[1], /^WARN: deprecated flag at step 120/);
  assert.equal(payload.omittedMatches, 0);
  assert.ok(payload.spill?.path && existsSync(payload.spill.path));
  const spilled = readFileSync(payload.spill.path, 'utf8');
  assert.match(spilled, /NEEDLE_MIDDLE_42/);

  // Verify spill.grep() finds a middle line without re-running the command.
  const grepRes = cliResult([
    '--spill-dir', spillDir,
    '-e', "return spill.grep({ path: args.path, pattern: 'NEEDLE_MIDDLE_42' });",
    JSON.stringify({ path: payload.spill.path }),
  ]);
  assert.equal(grepRes.code, 0, grepRes.stderr);
  const env = JSON.parse(grepRes.stdout);
  assert.equal(env.ok, true);
  assert.equal(env.result.matches.length, 1);
  assert.equal(env.result.matches[0].match, 'NEEDLE_MIDDLE_42');
});

test('wrap: large output preserves non-zero exit code and respects --threshold and --grep', () => {
  const spillDir = tempSpillDir();
  const script = [
    'console.log("alpha line");',
    'console.log("CUSTOM_HIT_1 details");',
    'console.log("beta line");',
    'console.log("ERROR should not match custom grep");',
    'console.log("CUSTOM_HIT_2 details");',
    'console.log("gamma line");',
    'process.exit(2);',
  ].join('\n');
  const res = cliResult([
    'wrap',
    '--threshold', '32',
    '--grep', 'CUSTOM_HIT_\\d+',
    '--spill-dir', spillDir,
    '--',
    process.execPath, '-e', script,
  ]);
  assert.equal(res.code, 2);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.exitCode, 2);
  assert.equal(payload.thresholdBytes, 32);
  assert.equal(payload.counts.matches, 2);
  assert.deepEqual(payload.matches, ['CUSTOM_HIT_1 details', 'CUSTOM_HIT_2 details']);
  assert.ok(payload.spill?.path && existsSync(payload.spill.path));
});

test('wrap: --grep=<pattern> and --threshold=<bytes> syntax works', () => {
  const spillDir = tempSpillDir();
  const script = 'for (let i = 0; i < 10; i++) console.log("item_" + i + " padding");';
  const res = cliResult([
    'wrap',
    '--threshold=50',
    '--grep=item_[24]',
    '--spill-dir', spillDir,
    '--',
    process.execPath, '-e', script,
  ]);
  assert.equal(res.code, 0, res.stderr);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.thresholdBytes, 50);
  assert.equal(payload.counts.matches, 2);
  assert.match(payload.matches[0], /^item_2 /);
  assert.match(payload.matches[1], /^item_4 /);
});

test('wrap: invalid --grep, empty --grep, and flags outside wrap exit 2', () => {
  assert.equal(cliResult(['wrap', '--grep', '[unclosed', '--', process.execPath, '-e', '']).code, 2);
  assert.equal(cliResult(['wrap', '--grep', '(a+)+$', '--', process.execPath, '-e', '']).code, 2);
  assert.equal(cliResult(['wrap', '--grep', '--', process.execPath, '-e', '']).code, 2);
  assert.equal(cliResult(['wrap', '--grep=', '--', process.execPath, '-e', '']).code, 2);
  assert.equal(cliResult(['test', '--grep', 'foo', '--', process.execPath, '-e', '']).code, 2);
  assert.equal(cliResult(['test', '--threshold', '100', '--', process.execPath, '-e', '']).code, 2);
  assert.equal(cliResult(['wrap', '--threshold', '0', '--', process.execPath, '-e', '']).code, 2);
  assert.equal(cliResult(['wrap', '--validate', '--', process.execPath, '-e', '']).code, 2);
  assert.equal(cliResult(['wrap', '--compact', '--', process.execPath, '-e', '']).code, 2);
  assert.equal(cliResult(['wrap', 'stray', '--', process.execPath, '-e', '']).code, 2);
  assert.equal(cliResult(['wrap']).code, 2);
  assert.equal(cliResult(['wrap', '--']).code, 2);
  assert.throws(() => compileWrapGrep(''), /non-empty/i);
  assert.throws(() => compileWrapGrep('a'.repeat(201)), /too long/i);
  assert.throws(() => compileWrapGrep('[bad'), /regular expression/i);
  assert.throws(() => compileWrapGrep('(a+)+$'), /nested quantifiers/i);
  assert.throws(() => compileWrapGrep('(a)\\1'), /backreferences/i);
});

test('wrap: invented secrets are redacted in small passthrough and large summary/spill; --redact=off skips redaction', () => {
  const spillDir = tempSpillDir();
  const secret1 = 'tvly-FAKEwrapSecret0123456789';
  const secret2 = 'ghp_FAKEwrapSecret0123456789';

  // Small passthrough redacted
  const smallRedacted = cliResult(['wrap', '--spill-dir', spillDir, '--', process.execPath, '-e',
    `process.stdout.write('key=${secret1} tok=${secret2}');`]);
  assert.equal(smallRedacted.code, 0, smallRedacted.stderr);
  assert.doesNotMatch(smallRedacted.stdout, /FAKEwrapSecret/);
  assert.match(smallRedacted.stdout, /\[redacted\]/);

  // Small passthrough with --redact=off
  const smallRaw = cliResult(['wrap', '--redact=off', '--spill-dir', spillDir, '--', process.execPath, '-e',
    `process.stdout.write('key=${secret1}');`]);
  assert.equal(smallRaw.code, 0, smallRaw.stderr);
  assert.match(smallRaw.stdout, /tvly-FAKEwrapSecret0123456789/);

  // Large summary + spill redacted
  const big = cliResult(['wrap', '--threshold', '32', '--spill-dir', spillDir, '--', process.execPath, '-e',
    `console.log('ERROR leak ${secret1} and ${secret2} ' + 'x'.repeat(60));`]);
  assert.equal(big.code, 0, big.stderr);
  const payload = JSON.parse(big.stdout);
  assert.doesNotMatch(JSON.stringify(payload), /FAKEwrapSecret/);
  assert.match(payload.matches[0], /\[redacted\]/);
  const spilled = readFileSync(payload.spill.path, 'utf8');
  assert.doesNotMatch(spilled, /FAKEwrapSecret/);
});

test('wrap: --audit-log records recipe.wrap receipts for ok/error and strips MCP_AUDIT_HMAC_KEY from child env', () => {
  const spillDir = tempSpillDir();
  const auditLog = join(spillDir, 'audit.ndjson');
  const testKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  // Small passthrough ok
  const okRes = cliResult(['wrap', '--spill-dir', spillDir, '--audit-log', auditLog, '--audit-actor', 'tester', '--',
    process.execPath, '-e', "process.stdout.write(JSON.stringify({ key: Boolean(process.env.MCP_AUDIT_HMAC_KEY), keys: Boolean(process.env.MCP_AUDIT_HMAC_KEYS) }));"],
  { env: { MCP_AUDIT_HMAC_KEY: testKey, MCP_AUDIT_HMAC_KEYS: testKey } });
  assert.equal(okRes.code, 0, okRes.stderr);
  assert.deepEqual(JSON.parse(okRes.stdout), { key: false, keys: false }, 'child must not inherit MCP_AUDIT_HMAC_KEY(S)');

  // Large non-zero exit -> error receipt
  const failRes = cliResult(['wrap', '--threshold', '10', '--spill-dir', spillDir, '--audit-log', auditLog, '--audit-actor', 'tester', '--',
    process.execPath, '-e', "console.log('FAIL ' + 'x'.repeat(40));process.exit(4);"],
  { env: { MCP_AUDIT_HMAC_KEY: testKey } });
  assert.equal(failRes.code, 4);

  const receipts = readFileSync(auditLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(receipts.length, 2);
  assert.equal(receipts[0].toolName, 'recipe.wrap');
  assert.equal(receipts[0].actor, 'tester');
  assert.equal(receipts[0].status, 'ok');
  assert.equal(receipts[1].toolName, 'recipe.wrap');
  assert.equal(receipts[1].status, 'error');
});

test('wrap: --no-spill skips spill file and --timeout-ms aborts slow command', () => {
  const spillDir = tempSpillDir();
  const noSpillRes = cliResult(['wrap', '--threshold', '10', '--no-spill', '--spill-dir', spillDir, '--',
    process.execPath, '-e', "console.log('a'.repeat(50));"]);
  assert.equal(noSpillRes.code, 0, noSpillRes.stderr);
  const payload = JSON.parse(noSpillRes.stdout);
  assert.deepEqual(payload.spill, { path: null, skipped: true });
  assert.deepEqual(readdirSync(spillDir), []);

  const slowRes = cliResult(['wrap', '--threshold', '10', '--timeout-ms', '600', '--spill-dir', spillDir, '--',
    process.execPath, '-e', "console.log('waiting ' + 'x'.repeat(30));setTimeout(() => {}, 5000);"]);
  assert.notEqual(slowRes.code, 0);
  const slowPayload = JSON.parse(slowRes.stdout);
  assert.equal(slowPayload.timedOut, true);
});

test('wrap: summarizeWrapOutput handles non-overlapping head/tail, maxMatches, and scrubs before clipping', () => {
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
  const small = summarizeWrapOutput(`${lines.join('\n')}\n`, '', { headLines: 10, tailLines: 10 });
  assert.equal(small.counts.lines, 12);
  assert.equal(small.head.length, 10);
  assert.equal(small.tail.length, 2);
  assert.equal(small.tail[0], 'line 11');
  assert.equal(small.tail[1], 'line 12');

  const secret = 'ghp_FAKEclipSecret01234567890123456789';
  const many = Array.from({ length: 15 }, (_, i) => `ERROR ${i} ${'a'.repeat(295)}${secret}`).join('\n');
  const scrubbed = summarizeWrapOutput(many, '', {
    grep: WRAP_DEFAULT_GREP,
    maxMatches: 3,
    scrubFn: (t) => t.replace(secret, '[redacted]'),
  });
  assert.equal(scrubbed.counts.matches, 15);
  assert.equal(scrubbed.matches.length, 3);
  assert.equal(scrubbed.omittedMatches, 12);
  assert.doesNotMatch(scrubbed.matches[0], /FAKEclipSecret/);
  assert.ok(scrubbed.matches[0].endsWith('...'));
});

test('wrap: concurrent runs against the same spillDir create distinct spill artifacts without overwrite', async () => {
  const spillDir = tempSpillDir();
  const [r1, r2] = await Promise.all([
    executeRecipe({
      name: 'wrap',
      command: ['echo', 'run1'],
      spillDir,
      thresholdBytes: 10,
      spawnFn: async () => ({ exitCode: 0, stdout: `RUN_ONE ${'a'.repeat(40)}\n`, stderr: '' }),
    }),
    executeRecipe({
      name: 'wrap',
      command: ['echo', 'run2'],
      spillDir,
      thresholdBytes: 10,
      spawnFn: async () => ({ exitCode: null, stdout: `RUN_TWO ${'b'.repeat(40)}\n`, stderr: '' }),
    }),
  ]);
  assert.equal(r1.exitCode, 0);
  assert.equal(r2.exitCode, 1, 'non-numeric exitCode normalizes to 1');
  assert.equal(r2.payload.ok, false);
  assert.notEqual(r1.payload.spill.path, r2.payload.spill.path);
  assert.match(readFileSync(r1.payload.spill.path, 'utf8'), /RUN_ONE/);
  assert.match(readFileSync(r2.payload.spill.path, 'utf8'), /RUN_TWO/);
});

// --- CodeRabbit round 7 hardening (PR #16) ---

test('compileWrapGrep rejects nested quantifiers across nested groups', () => {
  assert.throws(() => compileWrapGrep('((a+))+'), /nested quantifiers/);
  assert.throws(() => compileWrapGrep('((?:a*){2,})*'), /nested quantifiers/);
  assert.doesNotThrow(() => compileWrapGrep('(ab)+'));
  assert.doesNotThrow(() => compileWrapGrep('(?:error|fail)+'));
  assert.doesNotThrow(() => compileWrapGrep('timeout|retry'));
});

test('wrap summary redacts the whole combined output before splitting excerpts', async () => {
  const secretBody = 'A'.repeat(9000);
  // Quoted secret assignment whose closing quote lies past the head/tail window: only the
  // complete output carries enough context to redact it.
  const output = `password="\n${secretBody}\n"\n${'log line\n'.repeat(20)}`;
  const res = await executeRecipe({
    name: 'wrap',
    command: ['echo', 'x'],
    spillDir: tempSpillDir(),
    thresholdBytes: 100,
    spawnFn: async () => ({ exitCode: 0, stdout: output, stderr: '' }),
  });
  const summaryText = JSON.stringify({ head: res.payload.head, tail: res.payload.tail, matches: res.payload.matches });
  assert.ok(!summaryText.includes('AAAAAA'), 'secret body must not leak into summary excerpts');
});

test('wrap deadline force-kills a child that ignores SIGTERM', async () => {
  const started = Date.now();
  const res = await executeRecipe({
    name: 'wrap',
    command: [
      process.execPath,
      '-e',
      "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.stdout.write('ready');",
    ],
    spillDir: tempSpillDir(),
    thresholdBytes: 0,
    timeoutMs: 400,
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 8000, `wrap should return shortly after the deadline, took ${elapsed} ms`);
  assert.equal(res.payload.timedOut, true);
  assert.notEqual(res.exitCode, 0);
});

test('wrap --redact=off passthrough preserves raw non-UTF-8 bytes', () => {
  const res = spawnSync(
    process.execPath,
    [RUN, 'wrap', '--redact=off', '--', process.execPath, '-e', 'process.stdout.write(Buffer.from([0xff, 0x41]))'],
    { cwd: ROOT },
  );
  assert.equal(res.status, 0);
  assert.deepEqual([...res.stdout], [0xff, 0x41]);
});

// --- Round 8 wrap tuning (PR #17) ---

test('wrap: --head, --tail, and --max-line-chars control summary budget while keeping defaults', () => {
  const spillDir = tempSpillDir();
  const script = [
    'for (let i = 1; i <= 25; i++) {',
    '  console.log("line_" + i + "_" + "x".repeat(80));',
    '}',
  ].join('\n');

  const custom = cliResult([
    'wrap',
    '--threshold', '32',
    '--head', '3',
    '--tail=2',
    '--max-line-chars', '20',
    '--spill-dir', spillDir,
    '--',
    process.execPath, '-e', script,
  ]);
  assert.equal(custom.code, 0, custom.stderr);
  const payload = JSON.parse(custom.stdout);
  assert.equal(payload.head.length, 3);
  assert.equal(payload.tail.length, 2);
  assert.match(payload.head[0], /^line_1_/);
  assert.match(payload.tail[1], /^line_25_/);
  for (const line of [...payload.head, ...payload.tail]) {
    assert.ok(line.length <= 23, `expected clipped line <= 23 chars, got ${line.length}: ${line}`);
    assert.ok(line.endsWith('...'));
  }

  const zero = cliResult([
    'wrap',
    '--threshold=32',
    '--head=0',
    '--tail', '0',
    '--max-line-chars=15',
    '--spill-dir', spillDir,
    '--',
    process.execPath, '-e', script,
  ]);
  assert.equal(zero.code, 0, zero.stderr);
  const zeroPayload = JSON.parse(zero.stdout);
  assert.deepEqual(zeroPayload.head, []);
  assert.deepEqual(zeroPayload.tail, []);
});

test('wrap: invalid --head, --tail, --max-line-chars or using them outside wrap exit 2', () => {
  assert.equal(cliResult(['wrap', '--head', '-1', '--', process.execPath, '-e', '']).code, 2);
  assert.equal(cliResult(['wrap', '--head', '201', '--', process.execPath, '-e', '']).code, 2);
  assert.equal(cliResult(['wrap', '--tail', 'abc', '--', process.execPath, '-e', '']).code, 2);
  assert.equal(cliResult(['wrap', '--tail=201', '--', process.execPath, '-e', '']).code, 2);
  assert.equal(cliResult(['wrap', '--max-line-chars', '0', '--', process.execPath, '-e', '']).code, 2);
  assert.equal(cliResult(['wrap', '--max-line-chars=4001', '--', process.execPath, '-e', '']).code, 2);
  assert.equal(cliResult(['test', '--head', '3', '--', process.execPath, '-e', '']).code, 2);
  assert.equal(cliResult(['test', '--tail', '3', '--', process.execPath, '-e', '']).code, 2);
  assert.equal(cliResult(['test', '--max-line-chars', '80', '--', process.execPath, '-e', '']).code, 2);
  assert.equal(cliResult(['--code', 'return 1', '--head', '3']).code, 2);
  assert.equal(cliResult(['--code', 'return 1', '--tail', '3']).code, 2);
  assert.equal(cliResult(['--code', 'return 1', '--max-line-chars', '80']).code, 2);
});

test('wrap: default WRAP_DEFAULT_GREP catches unindented and indented TAP not ok without false positives', () => {
  const output = [
    'TAP version 13',
    'ok 1 - passes',
    'not ok 1 - adds',
    '    not ok 2 - nested assertion',
    'NOT OK 3 - uppercase assertion',
    'cannot ok this line',
    'knot okay either',
    'ok 4 - done',
  ].join('\n');
  const summary = summarizeWrapOutput(output, '', { grep: WRAP_DEFAULT_GREP });
  assert.deepEqual(summary.matches, [
    'not ok 1 - adds',
    '    not ok 2 - nested assertion',
    'NOT OK 3 - uppercase assertion',
  ]);
  assert.equal(summary.counts.matches, 3);
});
