import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSpillHelper, executeProgram, resolveOutDirConfig } from '../src/executor.mjs';
import { REDACTED, redactDeep, redactText } from '../src/redact.mjs';
import { pruneSpillDir } from '../src/spill.mjs';

function withOutDir(fn) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codemode-e2b3-spill-'));
    try {
      await fn(dir, resolveOutDirConfig({}, process.cwd(), dir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function hasQuickJS() {
  return import('quickjs-emscripten-core').then(() => true, () => false);
}

test('redactText does not redact benign relative paths from GitHub JSON payloads', () => {
  const payload = {
    crossReferencedPRs: [
      {
        files: [
          'development/examples/keycloak-idp/README.md',
          'packages/core/src/components/AuthProvider.tsx',
          'docs/api/v2/getting-started.md',
          'services/identity-provider/config/default-settings.yaml',
          'apps/web/src/features/user-profile/ProfileSettingsPage.test.tsx',
        ],
      },
    ],
  };
  const res = redactDeep(payload);
  assert.equal(res.count, 0, JSON.stringify(res.value));
  assert.deepEqual(res.value, payload);

  const textRes = redactText('changed file development/examples/keycloak-idp/README.md in PR #1161');
  assert.equal(textRes.count, 0);
  assert.ok(textRes.text.includes('development/examples/keycloak-idp/README.md'));
});

test('redactText still redacts real slash-containing secrets and high-entropy path segments', () => {
  const awsSecret = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
  const awsRes = redactText(`secret=${awsSecret}`);
  assert.ok(!awsRes.text.includes(awsSecret));
  assert.ok(awsRes.text.includes(REDACTED));

  const randomB64 = 'aB9xK2mP7qR4sT1uV8wY/cD6eF0gH3iJ5kL/mN9oP2qR';
  const b64Res = redactText(`value ${randomB64} end`);
  assert.ok(!b64Res.text.includes(randomB64));
  assert.ok(b64Res.text.includes(REDACTED));

  const secretInPath = 'development/examples/X9k2Lp7Qm4Rn8Vz1Wc6Yb3Td5Hf0Jg2Ks4Mn6Pq8/README.md';
  const pathRes = redactText(secretInPath);
  assert.ok(!pathRes.text.includes('X9k2Lp7Qm4Rn8Vz1Wc6Yb3Td5Hf0Jg2Ks4Mn6Pq8'));
  assert.ok(pathRes.text.includes(REDACTED));
});

test('spill.save writes pretty line-oriented JSON raw sibling for JSON string payloads', withOutDir(async (dir, outConfig) => {
  const spill = createSpillHelper(outConfig);
  const obj = { pr: 1161, files: ['a.md', 'b.ts'], nested: { ok: true } };
  const saved = spill.save(JSON.stringify(obj), 'pr-1161');

  assert.equal(typeof saved.rawPath, 'string');
  assert.ok(saved.rawPath.endsWith('.json'));
  assert.ok(existsSync(saved.rawPath));

  const rawText = readFileSync(saved.rawPath, 'utf8');
  assert.ok(rawText.split('\n').length >= 6, 'rawPath must be multi-line pretty JSON');
  assert.deepEqual(JSON.parse(rawText), obj);

  const envelope = JSON.parse(readFileSync(saved.path, 'utf8'));
  assert.equal(envelope.kind, 'spill.save');
  assert.equal(envelope.rawPath, saved.rawPath);
  assert.equal(envelope.payload, JSON.stringify(obj));
  assert.ok(readFileSync(saved.path, 'utf8').split('\n').length >= 4, 'saved.path must be pretty JSON');

  const hits = spill.grep({ path: saved.rawPath, pattern: '"pr": 1161' });
  assert.equal(hits.matches.length, 1);

  if (process.platform !== 'win32') {
    assert.equal(statSync(saved.rawPath).mode & 0o777, 0o600);
  }
}));

test('spill.save writes unescaped multi-line raw text sibling for plain text payloads', withOutDir(async (dir, outConfig) => {
  const spill = createSpillHelper(outConfig);
  const log = ['line 1 alpha', 'line 2 beta', 'line 3 gamma'].join('\n');
  const saved = spill.save(log, 'plain-log');

  assert.equal(typeof saved.rawPath, 'string');
  assert.ok(saved.rawPath.endsWith('.txt'));
  assert.equal(readFileSync(saved.rawPath, 'utf8'), log);
  assert.equal(JSON.parse(readFileSync(saved.path, 'utf8')).payload, log);
}));

test('spill.save redacts secrets before writing both saved.path and saved.rawPath', withOutDir(async (dir, outConfig) => {
  const secret = 'ghp_' + 'Z9y8X7w6'.repeat(5);
  const spill = createSpillHelper(outConfig);
  const saved = spill.save(JSON.stringify({ token: secret, note: 'hello' }), 'sec');

  assert.ok(saved.redactions >= 1);
  assert.ok(!readFileSync(saved.path, 'utf8').includes(secret));
  assert.ok(!readFileSync(saved.rawPath, 'utf8').includes(secret));
  assert.ok(readFileSync(saved.rawPath, 'utf8').includes(REDACTED));
}));

test('spill.save rejects oversized payloads before writing either file and honors --no-spill', withOutDir(async (dir, outConfig) => {
  const prev = process.env.CODEMODE_SPILL_SAVE_MAX_BYTES;
  process.env.CODEMODE_SPILL_SAVE_MAX_BYTES = '256';
  try {
    const spill = createSpillHelper(outConfig);
    assert.throws(() => spill.save(JSON.stringify({ a: 'x'.repeat(200) }), 'big'), RangeError);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    if (prev === undefined) delete process.env.CODEMODE_SPILL_SAVE_MAX_BYTES;
    else process.env.CODEMODE_SPILL_SAVE_MAX_BYTES = prev;
  }

  const outcome = await executeProgram({
    mode: 'code',
    source: 'return spill.save("hello", "blocked");',
    spill: createSpillHelper(outConfig),
    outDir: outConfig,
    version: '0.0.0',
    noSpill: true,
  });
  assert.equal(outcome.ok, false);
  assert.deepEqual(readdirSync(dir), []);
}));

test('pruneSpillDir removes raw sibling alongside pruned save artifact', withOutDir(async (dir, outConfig) => {
  const spill = createSpillHelper(outConfig);
  const first = spill.save('first line\nsecond line', 'p1');
  const second = spill.save('third line\nfourth line', 'p2');
  assert.ok(existsSync(first.rawPath));
  assert.ok(existsSync(second.rawPath));

  pruneSpillDir(outConfig, { maxFiles: 1, minAgeMs: 0, keepPath: second.path });
  assert.equal(existsSync(first.path), false);
  assert.equal(existsSync(first.rawPath), false);
  assert.equal(existsSync(second.path), true);
  assert.equal(existsSync(second.rawPath), true);
}));

test('spill.save rawPath works inside --sandbox quickjs', async (t) => {
  if (!(await hasQuickJS())) {
    t.skip('quickjs-emscripten-core not installed');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'codemode-e2b3-qjs-save-'));
  try {
    const outConfig = resolveOutDirConfig({}, process.cwd(), dir);
    const outcome = await executeProgram({
      mode: 'code',
      source: 'return spill.save(JSON.stringify({ ok: true, items: [1, 2, 3] }), "qjs-raw");',
      spill: createSpillHelper(outConfig),
      outDir: outConfig,
      version: '0.0.0',
      sandbox: 'quickjs',
    });
    assert.equal(outcome.ok, true, JSON.stringify(outcome.envelope.error));
    assert.ok(outcome.envelope.result.rawPath.endsWith('.json'));
    assert.ok(readFileSync(outcome.envelope.result.rawPath, 'utf8').includes('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
