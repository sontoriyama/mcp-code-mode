import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseRedactPatterns, redactDeep, redactText } from '../src/redact.mjs';
import { execTool } from '../src/core.mjs';
import { runProgram } from '../src/lib.mjs';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = resolve(HERE, '../src/run.mjs');

const SECRETS = {
  tavily: 'tvly-FAKE1234567890abcdefghijklmnop',
  groq: 'gsk_FAKE1234567890abcdefghijklmnopQRST',
  huggingface: 'hf_FAKE1234567890abcdefghijklmnopQR',
  brave: 'BSAFAKE1234567890abcdefghijkl',
  passUrl: 'FAKEpass123',
  passQuery: 'FAKEpass456',
  passIni: 'FAKEpass789',
  apiField: 'FAKE_APIVALUE_12345',
  apiText: 'FAKEKEY_ABC123',
};

test('R2-A: Tavily/Groq/HF/Brave prefixes, password= and quoted apiKey never leak to stdout, spill or audit log', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-r2-secrets-'));
  const outDir = join(dir, 'out');
  const auditPath = join(dir, 'audit.jsonl');
  const program = `
    const out = {
      tavily: ${JSON.stringify(SECRETS.tavily)},
      groq: ${JSON.stringify(SECRETS.groq)},
      hf: ${JSON.stringify(SECRETS.huggingface)},
      brave: ${JSON.stringify(SECRETS.brave)},
      db: "postgres://appuser:${SECRETS.passUrl}@db.example.test/app?password=${SECRETS.passQuery}&sslmode=require",
      apiKey: ${JSON.stringify(SECRETS.apiField)},
      ini: "password=${SECRETS.passIni}",
    };
    console.log("connection password=${SECRETS.passIni} api_key: ${SECRETS.apiText}");
    await execTool("demo.echo", process.execPath, ["-e", "process.stdout.write('ok')"]);
    return out;
  `;
  try {
    const res = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', program, '--always-spill', '--audit-log', auditPath],
      {
        env: {
          ...process.env,
          CODEMODE_OUT_DIR: outDir,
          CODEMODE_AUDIT_HMAC_KEY: 'test-key-r2-secrets',
          CODEMODE_QUIET: '1',
        },
      },
    );
    const rawValues = Object.values(SECRETS);
    for (const raw of rawValues) {
      assert.equal(res.stdout.includes(raw), false, `stdout leaked ${raw}`);
    }
    const envelope = JSON.parse(res.stdout);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.result.tavily, '[redacted]');
    assert.equal(envelope.result.groq, '[redacted]');
    assert.equal(envelope.result.hf, '[redacted]');
    assert.equal(envelope.result.brave, '[redacted]');
    assert.equal(envelope.result.apiKey, '[redacted]');
    assert.equal(envelope.result.ini, 'password=[redacted]');
    assert.match(envelope.result.db, /^postgres:\/\/\[redacted\]@db\.example\.test\/app\?password=\[redacted\]&sslmode=require$/);
    assert.match(envelope.logs[0], /password=\[redacted\]/);
    assert.match(envelope.logs[0], /api_key: \[redacted\]/);
    assert.ok(envelope.stats.redaction.count >= rawValues.length, `expected >= ${rawValues.length} redactions, got ${envelope.stats.redaction.count}`);

    assert.ok(envelope.spill && envelope.spill.path, 'expected a spill file');
    const spillText = readFileSync(envelope.spill.path, 'utf8');
    for (const raw of rawValues) {
      assert.equal(spillText.includes(raw), false, `spill leaked ${raw}`);
    }

    const auditText = readFileSync(auditPath, 'utf8');
    assert.ok(auditText.trim().length > 0, 'audit log must have receipts');
    for (const raw of rawValues) {
      assert.equal(auditText.includes(raw), false, `audit log leaked ${raw}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R2-B: SRI sha512, normal base64 and long identifiers stay intact', () => {
  const safeValues = [
    'sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg==',
    'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=',
    'VGhlIHF1aWNrIGJyb3duIGZveCBqdW1wcyBvdmVyIHRoZSBsYXp5IGRvZyBhbmQgcmVwZWF0cyB0aGlzIHNlbnRlbmNlIHRvIGJlIGxvbmcgZW5vdWdo',
    'candidate_not_a_secret_identifier_name_for_regression_test',
    'database_connection_pool_max_size_configuration_value',
  ];
  for (const text of safeValues) {
    assert.deepEqual(redactText(text), { text, count: 0 }, `must not redact innocuous value: ${text}`);
  }
  // A high-entropy opaque blob stays redacted even next to the new exemptions.
  const blob = 'kR8vQ2mN7xT4wZ9pL3sY6bH1jC5fD0gA';
  assert.deepEqual(redactText(blob), { text: '[redacted]', count: 1 });
  // Long low-entropy runs stay linear (no field-name regex backtracking).
  const big = 'x'.repeat(200000);
  assert.deepEqual(redactText(big), { text: big, count: 0 });
});

test('R2-A2: normalized field names (x-api-key, camelCase, snake_case, nested headers) are redacted', () => {
  const values = {
    'x-api-key': 'FAKE_KEY_ONE',
    clientSecret: 'FAKE_KEY_TWO',
    nested: { headers: { 'X-API-Key': 'FAKE_KEY_THREE' } },
    access_token: 'FAKE_KEY_FOUR',
  };
  const deep = redactDeep(values);
  assert.equal(deep.count, 4);
  assert.deepEqual(deep.value, {
    'x-api-key': '[redacted]',
    clientSecret: '[redacted]',
    nested: { headers: { 'X-API-Key': '[redacted]' } },
    access_token: '[redacted]',
  });
  const text = redactText('x-api-key: FAKE_KEY_FIVE; client_secret=FAKE_KEY_SIX');
  assert.equal(text.count, 2);
  assert.equal(text.text.includes('FAKE_KEY_FIVE'), false);
  assert.equal(text.text.includes('FAKE_KEY_SIX'), false);
  assert.match(text.text, /x-api-key: \[redacted\]/);
  assert.match(text.text, /client_secret=\[redacted\]/);
});

test('R2-A3: nested objects under a sensitive key are fully redacted, and redaction is idempotent', () => {
  const nested = redactDeep({ secret: { value: 'short', inner: ['abc', 42, true] }, api: { headers: { 'x-api-key': 'K' } } });
  assert.equal(nested.count, 4);
  assert.deepEqual(nested.value, { secret: { value: '[redacted]', inner: ['[redacted]', '[redacted]', true] }, api: { headers: { 'x-api-key': '[redacted]' } } });

  const first = redactDeep({ apiKey: 'FAKE', note: 'password=FAKE' }, { patterns: ['red'] });
  assert.equal(first.count, 2);
  const second = redactDeep(first.value, { patterns: ['red'] });
  assert.equal(second.count, 0);
  assert.deepEqual(second.value, first.value);

  // Values that merely look like the marker prefix are real values, not already redacted.
  assert.deepEqual(redactText('api_key=[redacted_custom]'), { text: 'api_key=[redacted]', count: 1 });
  assert.deepEqual(redactText('token=[redacted]foo'), { text: 'token=[redacted]', count: 1 });
  assert.deepEqual(redactText('token=[redacted]'), { text: 'token=[redacted]', count: 0 });
  // Quoted values may span lines; an unclosed quote redacts through the end safely.
  assert.deepEqual(redactText('secret = "val\nwith\nnewline"'), { text: 'secret = "[redacted]"', count: 1 });
  assert.deepEqual(redactText('secret = "never closed\nrest'), { text: 'secret = "[redacted]', count: 1 });
  // JSON text and JSON-escaped strings (double-encoded logs/spills) are covered too.
  assert.deepEqual(redactText('{"apiKey":"FAKEKEY"}'), { text: '{"apiKey":"[redacted]"}', count: 1 });
  assert.deepEqual(redactText('{\\"apiKey\\":\\"FAKEKEY\\"}'), { text: '{\\"apiKey\\":\\"[redacted]\\"}', count: 1 });
  // Escaped-quote values ending in backslashes stay aligned and redact the whole value.
  for (const raw of [String.raw`{\"apiKey\":\"secret\\\"}`, String.raw`apiKey=\"secret\\\"`, String.raw`{\"apiKey\":\"secret\\\\\"}`]) {
    const out = redactText(raw);
    assert.equal(out.text.includes('secret'), false, `leaked value in ${raw}`);
    assert.match(out.text, /\[redacted\]/);
  }
  // A sensitive field value containing the marker text is still redacted as a real value.
  assert.deepEqual(redactText('api_key=foo[redacted]bar'), { text: 'api_key=[redacted]', count: 1 });
  assert.deepEqual(redactText('api_key=foo[redacted]bar', { patterns: ['foo\\[redacted\\]'] }), { text: 'api_key=[redacted]', count: 1 });
});

test('R2-B2: tightened entropy exemptions reject lookalike opaque tokens', () => {
  // sha512-<base64> with a valid digest length stays intact; a bogus short/odd body is scrubbed.
  assert.equal(redactText('sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg==').count, 0);
  assert.equal(redactText('sha512-aB3kL9mN2pQ7rS4t_uV6wX8yZ1cD/hJ2kL4mN6pQ8rS0t-vW3xY5zA7bC9dE').count, 1);
  // Base64 that decodes to printable bytes without natural-language words is still scrubbed.
  const noSpace = Buffer.from('sk_live-like-opaque-value-encoded').toString('base64');
  assert.equal(redactText(noSpace).count, 1);
  const oneSpace = Buffer.from('aB3kL9mN2pQ7rS4t uV6wX8yZ1cD/hJ2kL4mN6pQ8rS0t-vW3xY5zA7bC9dE').toString('base64');
  assert.equal(redactText(oneSpace).count, 1);
});

test('R2-C: --redact-pattern adds custom patterns without code changes and rejects invalid regexes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-r2-pattern-'));
  const outDir = join(dir, 'out');
  try {
    const res = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'return { long: "ACME-123456", short: "ACME-12" };', '--redact-pattern', 'ACME-[A-Z0-9]{6,}'],
      {
        env: { ...process.env, CODEMODE_OUT_DIR: outDir, CODEMODE_QUIET: '1' },
      },
    );
    const envelope = JSON.parse(res.stdout);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.result.long, '[redacted]');
    assert.equal(envelope.result.short, 'ACME-12');
    assert.equal(envelope.stats.redaction.count, 1);

    const bad = await execFileAsync(process.execPath, [RUNNER, '-e', 'return 1;', '--redact-pattern', '[unclosed'], {
      env: { ...process.env, CODEMODE_OUT_DIR: outDir },
    }).catch((e) => e);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /redact-pattern/);

    for (const badPattern of ['(a+)+$', '(?:a+)+$', '(a|aa)+$', '(a+){2,}', '(\\1+)', 'a.*b.*c', 'foo|bar', 'a+a+', '[a-z]{1,9999}', '(?=x)']) {
      const reDoS = await execFileAsync(process.execPath, [RUNNER, '-e', 'return 1;', '--redact-pattern', badPattern], {
        env: { ...process.env, CODEMODE_OUT_DIR: outDir },
      }).catch((e) => e);
      assert.equal(reDoS.code, 2, `expected exit 2 for ${badPattern}`);
      assert.match(reDoS.stderr, /redact-pattern/);
    }
    assert.throws(() => parseRedactPatterns(['x'.repeat(201)]), (e) => e instanceof TypeError && /too long/.test(e.message));
    assert.throws(() => parseRedactPatterns([/(a+)+$/]), (e) => e instanceof TypeError && /ReDoS/i.test(e.message));
    assert.throws(() => parseRedactPatterns([123]), TypeError);
    assert.throws(() => parseRedactPatterns([/abc/iu]), (e) => e instanceof TypeError && /flags/i.test(e.message));
    // Safe subset still accepts literal/class/bounded patterns like the documented examples.
    assert.equal(redactText('tvly-ABC1234567890abc', { patterns: ['tvly-[A-Za-z0-9]{8,}'] }).text, '[redacted]');
    assert.equal(redactText('tok=ABC123', { patterns: ['[A-Z]{3}[0-9]{3}'] }).text, 'tok=[redacted]');

    const lib = await runProgram({
      code: 'return { long: "ACME-654321" };',
      config: { outDir, redactPatterns: ['ACME-[A-Z0-9]{6,}'] },
    });
    assert.equal(lib.envelope.result.long, '[redacted]');
    assert.equal(lib.envelope.stats.redaction.count, 1);

    const callerPattern = /ACME-[A-Z0-9]{6,}/g;
    callerPattern.lastIndex = 4;
    assert.deepEqual(redactText('ACME-123456', { patterns: [callerPattern] }), { text: '[redacted]', count: 1 });
    assert.deepEqual(redactText('ACME-123456', { patterns: [callerPattern] }), { text: '[redacted]', count: 1 });
    assert.equal(callerPattern.lastIndex, 4, 'caller RegExp must not be mutated or shared');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R2-D: worker error stack is scrubbed by the host before stdout/spill', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-r2-stack-'));
  const outDir = join(dir, 'out');
  const secret = SECRETS.tavily;
  const program = `const secret = ${JSON.stringify(secret)}; throw new Error("worker failure with " + secret);`;
  try {
    const res = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', program, '--include-stack', '--always-spill'],
      { env: { ...process.env, CODEMODE_OUT_DIR: outDir, CODEMODE_QUIET: '1' } },
    ).catch((e) => e);
    assert.equal(res.stdout.includes(secret), false, 'stdout leaked secret from worker stack');
    const envelope = JSON.parse(res.stdout);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.message, 'worker failure with [redacted]');
    assert.equal(typeof envelope.error.stack, 'string');
    assert.match(envelope.error.stack, /\[redacted\]/);
    assert.equal(envelope.error.stack.includes(secret), false);
    assert.ok(envelope.spill && envelope.spill.path);
    const spillText = readFileSync(envelope.spill.path, 'utf8');
    assert.equal(spillText.includes(secret), false, 'spill leaked secret from worker stack');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R2-F: large malformed text (unclosed quotes, many separators) stays redacted and returns', () => {
  const malformed = `${Array.from({ length: 200 }, (_, i) => `password="unterminated_${'a'.repeat(40)}_${i}`).join(' ')} token=${SECRETS.passIni}`;
  const res = redactText(malformed);
  assert.equal(res.text.includes(SECRETS.passIni), false);
  assert.match(res.text, /token=\[redacted\]/);
  const separators = `${'k'.repeat(100000)}${':='.repeat(5000)} token=${SECRETS.passIni}`;
  const sepRes = redactText(separators);
  assert.equal(sepRes.text.includes(SECRETS.passIni), false);
});

test('R2-E: execTool failing output (cause stdout/stderr) and worker error stack never leak secrets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-r2-exerr-'));
  const outDir = join(dir, 'out');
  const secret = SECRETS.tavily;
  const child = `process.stdout.write(${JSON.stringify(secret)}); process.stderr.write(${JSON.stringify(secret)}); process.exit(3)`;
  const program = `
    const child = ${JSON.stringify(child)};
    try {
      await execTool("node.fail", process.execPath, ["-e", child]);
      return { threw: false };
    } catch (e) {
      return { threw: true, exitCode: e.exitCode, out: e.cause && e.cause.stdout, err: e.cause && e.cause.stderr };
    }
  `;
  try {
    const caught = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', program, '--always-spill'],
      { env: { ...process.env, CODEMODE_OUT_DIR: outDir, CODEMODE_QUIET: '1' } },
    );
    assert.equal(caught.stdout.includes(secret), false, 'caught execTool stdout/stderr leaked secret');
    const envelope = JSON.parse(caught.stdout);
    assert.deepEqual(envelope.result, { threw: true, exitCode: 3, out: '[redacted]', err: '[redacted]' });
    const spillText = readFileSync(envelope.spill.path, 'utf8');
    assert.equal(spillText.includes(secret), false, 'spill leaked secret from caught execTool error');

    const uncaught = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', `await execTool("node.fail", process.execPath, ["-e", ${JSON.stringify(child)}]);`, '--include-stack', '--always-spill'],
      { env: { ...process.env, CODEMODE_OUT_DIR: outDir, CODEMODE_QUIET: '1' } },
    ).catch((e) => e);
    assert.equal(uncaught.stdout.includes(secret), false, 'uncaught execTool error envelope leaked secret');
    const failed = JSON.parse(uncaught.stdout);
    assert.equal(failed.ok, false);
    assert.equal(failed.error.kind, 'tool-call');
    assert.equal(failed.error.exitCode, 3);
    assert.equal(typeof failed.error.stack, 'string');
    const failedSpill = readFileSync(failed.spill.path, 'utf8');
    assert.equal(failedSpill.includes(secret), false, 'spill leaked secret from uncaught execTool error');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Muse nit 1: failing execTool exposes exitCode on the thrown ToolCallError (in-process and worker boundary)', async () => {
  await assert.rejects(
    () => execTool('node.fail', process.execPath, ['-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exit(3)']),
    (err) => {
      assert.equal(err.name, 'ToolCallError');
      assert.equal(err.exitCode, 3);
      assert.equal(err.cause.code, 3);
      assert.equal(err.cause.stdout, 'out');
      assert.equal(err.cause.stderr, 'err');
      return true;
    },
  );

  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-r2-exit-'));
  const outDir = join(dir, 'out');
  const program = `
    try {
      await execTool("node.fail", process.execPath, ["-e", "process.exit(3)"]);
      return { threw: false };
    } catch (e) {
      return { threw: true, name: e.name, exitCode: e.exitCode, causeCode: e.cause && e.cause.code };
    }
  `;
  try {
    const res = await execFileAsync(process.execPath, [RUNNER, '-e', program], {
      env: { ...process.env, CODEMODE_OUT_DIR: outDir, CODEMODE_QUIET: '1' },
    });
    const envelope = JSON.parse(res.stdout);
    assert.equal(envelope.ok, true);
    assert.deepEqual(envelope.result, { threw: true, name: 'ToolCallError', exitCode: 3, causeCode: 3 });

    const uncaught = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'await execTool("node.fail", process.execPath, ["-e", "process.exit(3)"]);'],
      { env: { ...process.env, CODEMODE_OUT_DIR: outDir, CODEMODE_QUIET: '1' } },
    ).catch((e) => e);
    const failedEnvelope = JSON.parse(uncaught.stdout);
    assert.equal(failedEnvelope.ok, false);
    assert.equal(failedEnvelope.error.kind, 'tool-call');
    assert.equal(failedEnvelope.error.exitCode, 3);

    const inproc = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', program],
      { env: { ...process.env, CODEMODE_OUT_DIR: outDir, CODEMODE_QUIET: '1', CODEMODE_INPROCESS: '1' } },
    );
    assert.deepEqual(JSON.parse(inproc.stdout).result, { threw: true, name: 'ToolCallError', exitCode: 3, causeCode: 3 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Muse nit 2: --deny-tools gates bridge/MCP tools only, not execTool command labels (documented)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-r2-deny-'));
  const outDir = join(dir, 'out');
  try {
    const program = 'return await execTool("node.fail", process.execPath, ["-e", "process.stdout.write(\\"ran\\")"]);';
    const res = await execFileAsync(process.execPath, [RUNNER, '-e', program, '--deny-tools', 'node.*'], {
      env: { ...process.env, CODEMODE_OUT_DIR: outDir, CODEMODE_QUIET: '1' },
    });
    const envelope = JSON.parse(res.stdout);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.result, 'ran');
    const help = await execFileAsync(process.execPath, [RUNNER, '--help-all'], {
      env: { ...process.env, CODEMODE_OUT_DIR: outDir },
    });
    assert.match(help.stdout, /--deny-tools[^\n]*MCP\/bridge tool names/i);
    assert.match(help.stdout, /execTool/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CodeRabbit fix a: decoded base64 word check is linear (no ReDoS on long letter runs)', () => {
  // 64k letters: quadratic retries would take many seconds; a linear scan is a few ms.
  const token = Buffer.from('A'.repeat(65536)).toString('base64');
  const started = Date.now();
  const res = redactText(token);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2000, `expected linear scan, took ${elapsed} ms`);
  assert.equal(typeof res.text, 'string');
});

test('CodeRabbit fix b: custom pattern validator rejects ambiguous bounded quantifier combinations', () => {
  assert.throws(
    () => parseRedactPatterns(['a{0,1000}a{0,1000}a{0,1000}a{0,1000}b']),
    (e) => e instanceof TypeError && /variable bounded quantifier/.test(e.message),
  );
  assert.throws(
    () => parseRedactPatterns(['a{0,1000}a{0,1000}']),
    (e) => e instanceof TypeError && /variable bounded quantifier/.test(e.message),
  );
  assert.throws(
    () => parseRedactPatterns([/A{0,1000}a{0,1000}/i]),
    (e) => e instanceof TypeError && /variable bounded quantifier/.test(e.message),
  );
  assert.throws(
    () => parseRedactPatterns(['a{0,10}[a-z]{0,10}']),
    (e) => e instanceof TypeError && /variable bounded quantifier/.test(e.message),
  );
  assert.doesNotThrow(() => parseRedactPatterns(['ACME-[A-Z]{2,6}']));
  assert.doesNotThrow(() => parseRedactPatterns(['[0-9]{4}-[0-9]{2}-[0-9]{2}']));
  assert.doesNotThrow(() => parseRedactPatterns(['[0-9]{1,3}\\.[0-9]{1,3}']));
  assert.doesNotThrow(() => parseRedactPatterns(['id{0,3}:{0,3}']));
  assert.doesNotThrow(() => parseRedactPatterns(['v{0,2}-{0,2}']));
});

test('CodeRabbit fix c: nested structured value after a sensitive text key is redacted as a whole', () => {
  const obj = redactText('password={"value":"short"}');
  assert.equal(obj.text, 'password=[redacted]');
  assert.equal(obj.count, 1);
  const mixed = redactText('password={"a":1]secret}');
  assert.equal(mixed.text, 'password=[redacted]');
  const arr = redactText('token=[1,2,3]');
  assert.equal(arr.text, 'token=[redacted]');
  assert.equal(arr.count, 1);
});

test('CodeRabbit fix c2: unbalanced structured value is bounded, balanced large block is redacted whole', () => {
  const tail = 'x'.repeat(70000);
  const unbalanced = redactText(`password={"a":"b" ${tail}`);
  assert.ok(unbalanced.text.endsWith(tail.slice(-50)), 'the long tail must not be absorbed into one redaction');
  assert.ok(unbalanced.text.length > 400, 'only the bounded prefix is collapsed');
  assert.ok(!unbalanced.text.includes('"b"'));

  const bigJson = JSON.stringify({ value: 'short', pad: 'a'.repeat(70000) });
  const balanced = redactText(`password=${bigJson} tail`);
  assert.equal(balanced.text, 'password=[redacted] tail');
  assert.equal(balanced.count, 1);
  const again = redactText(balanced.text, { patterns: ['SECRET-[0-9]+'] });
  assert.equal(again.text, balanced.text);
  assert.equal(again.count, 0);
});

test('CodeRabbit fix d: types.d.ts declares RunProgramConfig.redactPatterns', () => {
  const dts = readFileSync(resolve(HERE, '../types.d.ts'), 'utf8');
  assert.ok(dts.includes('redactPatterns?: Array<string | RegExp>;'));
});

test('CodeRabbit fix f: runMcpServer rejects invalid redactPatterns before diverting stdout', async () => {
  const originalWrite = process.stdout.write;
  const { runMcpServer } = await import('../src/mcp-server.mjs');
  await assert.rejects(
    () => runMcpServer({ version: '0.0.0', registry: {}, redactPatterns: ['['] }),
    /redactPatterns/,
  );
  assert.equal(process.stdout.write, originalWrite);
});

test('CodeRabbit fix g: custom patterns do not re-redact markers inserted by earlier patterns', () => {
  const res = redactText('ACME-123', { patterns: ['ACME-[0-9]+', 'red'] });
  assert.deepEqual(res, { text: '[redacted]', count: 1 });
});
