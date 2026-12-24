import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createSpillHelper, executeProgram, resolveOutDirConfig } from '../src/executor.mjs';

function withOutDir(fn) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codemode-spill-save-'));
    try {
      await fn(dir, resolveOutDirConfig({}, process.cwd(), dir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

// Bun on Windows can return the 8.3 short form (`RUNNER~1`) from realpathSync for one path and the long
// form for another; realpathSync.native (with a stat identity fallback) keeps the comparison stable.
function resolveRealPath(p) {
  const native = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;
  return native(p).toLowerCase();
}

function assertSameDir(a, b) {
  const left = resolveRealPath(a);
  const right = resolveRealPath(b);
  if (left === right) return;
  const sa = statSync(a);
  const sb = statSync(b);
  assert.equal(sa.dev, sb.dev);
  assert.notEqual(sa.ino, 0);
  assert.equal(sa.ino, sb.ino);
}

const RAW_LOG = [
  'ok 1 - alpha',
  'not ok 2 - beta',
  '  Error: expected 3 to equal 4',
  '      at Object.<anonymous> (test/beta.test.mjs:42:7)',
  'ok 3 - gamma',
].join('\n');

let quickjsAvailable = true;
try {
  await import('quickjs-emscripten-core');
} catch {
  quickjsAvailable = false;
}

test('spill.save writes a lossless artifact and returns its metadata', withOutDir(async (dir, outConfig) => {
  const outcome = await executeProgram({
    mode: 'code',
    source: `
      const saved = spill.save(args.rawLog, 'test-output');
      return { saved, summary: { fail: 1 } };
    `,
    args: { rawLog: RAW_LOG },
    spill: createSpillHelper(outConfig),
    outDir: outConfig,
    version: '0.0.0',
  });
  assert.equal(outcome.ok, true, JSON.stringify(outcome.envelope.error));
  const { saved, summary } = outcome.envelope.result;
  assert.deepEqual(summary, { fail: 1 });
  assert.equal(saved.label, 'test-output');
  assert.match(saved.name, /^save-test-output-\d{4}-\d{2}-\d{2}T.*-\d+-[0-9a-f]{8}\.json$/);
  assert.equal(basename(saved.path), saved.name);
  assert.equal(saved.chars, RAW_LOG.length);
  assert.equal(saved.lines, 5);
  assert.equal(saved.bytes, statSync(saved.path).size);
  assert.equal(saved.redactions, 0);
  const body = JSON.parse(readFileSync(saved.path, 'utf8'));
  assert.equal(body.ok, true);
  assert.equal(body.kind, 'spill.save');
  assert.equal(body.label, 'test-output');
  assert.equal(body.payload, RAW_LOG);
  if (process.platform !== 'win32') {
    assert.equal(statSync(saved.path).mode & 0o777, 0o600);
  }
  // The returned envelope stays small: the raw log never travels through `return`.
  assert.ok(!outcome.text.includes('Object.<anonymous>'));
}));

test('spill.save artifacts are found by spill.grep, spill.read and spill.list', withOutDir(async (dir, outConfig) => {
  const outcome = await executeProgram({
    mode: 'code',
    source: `
      const saved = spill.save(args.rawLog, 'triage');
      const hits = spill.grep({ path: saved.path, pattern: 'beta\\\\.test\\\\.mjs:\\\\d+' });
      const body = spill.read(saved.name);
      const listed = spill.list().map((f) => f.program);
      return { hit: hits.matches[0]?.match, payload: body.payload, listed };
    `,
    args: { rawLog: RAW_LOG },
    spill: createSpillHelper(outConfig),
    outDir: outConfig,
    version: '0.0.0',
  });
  assert.equal(outcome.ok, true, JSON.stringify(outcome.envelope.error));
  assert.equal(outcome.envelope.result.hit, 'beta.test.mjs:42');
  assert.equal(outcome.envelope.result.payload, RAW_LOG);
  assert.deepEqual(outcome.envelope.result.listed, ['save-triage']);
}));

test('spill.save serializes objects, defaults the label and sanitizes unsafe labels', withOutDir(async (dir, outConfig) => {
  const spill = createSpillHelper(outConfig);
  const a = spill.save({ rows: [1, 2] });
  assert.equal(a.label, 'save');
  assert.match(a.name, /^save-save-/);
  assert.deepEqual(JSON.parse(readFileSync(a.path, 'utf8')).payload, { rows: [1, 2] });
  const b = spill.save('x', '../../etc/passwd');
  assert.equal(b.label, 'etc-passwd');
  assertSameDir(dir, join(b.path, '..'));
}));

test('spill.save redacts secrets by default and keeps them with redact: false', withOutDir(async (dir, outConfig) => {
  const secret = 'ghp_' + 'a'.repeat(36);
  const run = (redact) => executeProgram({
    mode: 'code',
    source: 'return spill.save(args.text, "secret");',
    args: { text: `token=${secret}` },
    spill: createSpillHelper(outConfig),
    outDir: outConfig,
    version: '0.0.0',
    redact,
  });
  const redacted = await run(true);
  assert.equal(redacted.ok, true, JSON.stringify(redacted.envelope.error));
  assert.ok(redacted.envelope.result.redactions >= 1);
  const redactedBody = readFileSync(redacted.envelope.result.path, 'utf8');
  assert.ok(!redactedBody.includes(secret));
  assert.match(redactedBody, /\[redacted\]/);

  const raw = await run(false);
  assert.equal(raw.ok, true, JSON.stringify(raw.envelope.error));
  assert.ok(readFileSync(raw.envelope.result.path, 'utf8').includes(secret));
}));

test('spill.save is refused under --no-spill and writes nothing', withOutDir(async (dir, outConfig) => {
  const outcome = await executeProgram({
    mode: 'code',
    source: 'return spill.save("hello", "blocked");',
    spill: createSpillHelper(outConfig),
    outDir: outConfig,
    version: '0.0.0',
    noSpill: true,
  });
  assert.equal(outcome.ok, false);
  assert.match(outcome.envelope.error.message, /spill\.save is disabled by --no-spill/);
  assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith('save-')), []);
}));

test('spill.save rejects payloads over the size limit and invalid arguments', withOutDir(async (dir, outConfig) => {
  const previous = process.env.CODEMODE_SPILL_SAVE_MAX_BYTES;
  process.env.CODEMODE_SPILL_SAVE_MAX_BYTES = '1024';
  try {
    const spill = createSpillHelper(outConfig);
    assert.throws(() => spill.save('x'.repeat(2048), 'big'), (err) => err instanceof RangeError
      && /spill\.save: payload is (at least )?\d+ bytes, over the 1024-byte limit \(CODEMODE_SPILL_SAVE_MAX_BYTES\)/.test(err.message));
    assert.throws(() => spill.save(undefined), /spill\.save\(payload, label\?\) expects a JSON-serializable payload/);
    assert.throws(() => spill.save(() => 1), /spill\.save\(payload, label\?\) expects a JSON-serializable payload/);
    assert.throws(() => spill.save('x', 42), /spill\.save: label must be a string/);
    assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith('save-')), []);
  } finally {
    if (previous === undefined) delete process.env.CODEMODE_SPILL_SAVE_MAX_BYTES;
    else process.env.CODEMODE_SPILL_SAVE_MAX_BYTES = previous;
  }
}));

test('spill.save artifacts are pruned like any other spill', withOutDir(async (dir, outConfig) => {
  const previous = process.env.CODEMODE_SPILL_MAX_FILES;
  const previousAge = process.env.CODEMODE_SPILL_MIN_AGE_MS;
  process.env.CODEMODE_SPILL_MAX_FILES = '2';
  process.env.CODEMODE_SPILL_MIN_AGE_MS = '0';
  try {
    const spill = createSpillHelper(outConfig);
    for (let i = 0; i < 4; i += 1) spill.save(`entry ${i}`, `p${i}`);
    const left = readdirSync(dir).filter((f) => f.startsWith('save-'));
    assert.equal(left.length, 2);
  } finally {
    if (previous === undefined) delete process.env.CODEMODE_SPILL_MAX_FILES;
    else process.env.CODEMODE_SPILL_MAX_FILES = previous;
    if (previousAge === undefined) delete process.env.CODEMODE_SPILL_MIN_AGE_MS;
    else process.env.CODEMODE_SPILL_MIN_AGE_MS = previousAge;
  }
}));

test('spill.save works inside --sandbox quickjs and honours --no-spill there', { skip: !quickjsAvailable }, withOutDir(async (dir, outConfig) => {
  const ok = await executeProgram({
    mode: 'code',
    source: `
      const saved = spill.save(args.rawLog, 'qjs');
      const hits = spill.grep({ path: saved.path, pattern: 'expected 3' });
      return { lines: saved.lines, hits: hits.matches.length };
    `,
    args: { rawLog: RAW_LOG },
    spill: createSpillHelper(outConfig),
    outDir: outConfig,
    version: '0.0.0',
    sandbox: 'quickjs',
  });
  assert.equal(ok.ok, true, JSON.stringify(ok.envelope.error));
  assert.deepEqual(ok.envelope.result, { lines: 5, hits: 1 });

  const blocked = await executeProgram({
    mode: 'code',
    source: 'return spill.save("x", "qjs-blocked");',
    spill: createSpillHelper(outConfig),
    outDir: outConfig,
    version: '0.0.0',
    sandbox: 'quickjs',
    noSpill: true,
  });
  assert.equal(blocked.ok, false);
  assert.match(blocked.envelope.error.message, /spill\.save is disabled by --no-spill/);
}));

test('spill.save never escapes the spill dir via hostile labels', withOutDir(async (dir, outConfig) => {
  const spill = createSpillHelper(outConfig);
  for (const label of ['../../evil', '..\\..\\evil', 'C:\\Windows\\x', '/etc/passwd', 'CON', 'aux:1', '..', 'a/../../b', '\u202e\u0000日本', '::$DATA']) {
    const saved = spill.save('x', label);
    assertSameDir(dirname(resolve(saved.path)), dir);
    assert.match(saved.name, /^save-[A-Za-z0-9._-]+-\d{4}-/);
  }
}));

test('spill.save policy survives structuredClone (QuickJS worker path)', withOutDir(async (dir) => {
  const blocked = createSpillHelper(structuredClone({ outDir: dir, savePolicy: { enabled: false, redact: true } }));
  assert.throws(() => blocked.save('x'), /--no-spill/);
  const allowed = createSpillHelper(structuredClone({ outDir: dir, savePolicy: { enabled: true, redact: true } }));
  assert.equal(allowed.save('ghp_' + 'B'.repeat(36)).redactions, 1);
}));

test('spill.save caps saves per run and rejects cyclic payloads with a TypeError', withOutDir(async (dir, outConfig) => {
  const previous = process.env.CODEMODE_SPILL_SAVE_MAX_COUNT;
  process.env.CODEMODE_SPILL_SAVE_MAX_COUNT = '2';
  try {
    const spill = createSpillHelper(outConfig);
    const cyclic = { a: 1 };
    cyclic.self = cyclic;
    assert.throws(() => spill.save(cyclic, 'cyclic'), (err) => err instanceof TypeError && /JSON-serializable/.test(err.message));
    spill.save('one');
    spill.save('two');
    assert.throws(() => spill.save('three'), /at most 2 saves per run \(CODEMODE_SPILL_SAVE_MAX_COUNT\)/);
    assert.equal(readdirSync(dir).filter((f) => f.startsWith('save-')).length, 2);
    // A fresh helper (next run) starts a new budget.
    createSpillHelper(outConfig).save('four');
  } finally {
    if (previous === undefined) delete process.env.CODEMODE_SPILL_SAVE_MAX_COUNT;
    else process.env.CODEMODE_SPILL_SAVE_MAX_COUNT = previous;
  }
}));

test('--no-spill also refuses save on a caller-supplied spill helper', async () => {
  let calls = 0;
  const spill = { save: () => { calls += 1; return { path: 'x' }; } };
  const outcome = await executeProgram({ source: 'return spill.save("x");', mode: 'code', spill, noSpill: true });
  assert.equal(outcome.ok, false);
  assert.match(JSON.stringify(outcome), /disabled by --no-spill/);
  assert.equal(calls, 0);
});
