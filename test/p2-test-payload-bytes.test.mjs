import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeRecipe } from '../src/recipes.mjs';

// Documented cap for the serialized `failingTests` array in the `test` recipe payload.
const FAILING_TESTS_MAX_BYTES = 4096;

function tapFailures(count, messageChars) {
  const message = `Expected values to be strictly deep-equal: ${'x'.repeat(messageChars)}`;
  const lines = [`TAP version 13`, `1..${count}`];
  for (let i = 1; i <= count; i += 1) {
    lines.push(`not ok ${i} - caso numero ${i}`);
    lines.push('---');
    lines.push('location: test/caso-de-prueba-con-un-nombre-largo.test.mjs:12:1');
    lines.push('error: |');
    lines.push(`  ${message}`);
    lines.push('...');
  }
  lines.push(`${'# '}tests ${count}`, '# pass 0', `# fail ${count}`);
  return lines.join('\n');
}

function makeSpill() {
  return mkdtempSync(join(tmpdir(), 'cm-r3-'));
}

function makeFakeSpawn(stdout) {
  return async () => ({ exitCode: 1, stdout, stderr: '', signal: null });
}

test('R3: test payload caps the serialized failingTests array in bytes, not only by count', async () => {
  const spillDir = makeSpill();
  const cwd = makeSpill();
  try {
    const count = 12;
    const run = await executeRecipe({
      name: 'test',
      command: ['node', '--test'],
      cwd,
      spillDir,
      noSpill: true,
      spawnFn: makeFakeSpawn(tapFailures(count, 400)),
    });
    const payload = run.payload;
    assert.equal(payload.runner, 'node-test');
    assert.ok(Array.isArray(payload.failingTests));
    const bytes = Buffer.byteLength(JSON.stringify(payload.failingTests), 'utf8');
    assert.ok(
      bytes <= FAILING_TESTS_MAX_BYTES,
      `failingTests serialized to ${bytes} bytes, above the ${FAILING_TESTS_MAX_BYTES}-byte cap`,
    );
    assert.ok(payload.failingTests.length >= 1);
    // Everything that did not fit is reported, so the caller knows to read the spill.
    assert.equal(payload.failingTests.length + payload.omittedFailingTests, count);
    // The first entry keeps a non-empty assertion message.
    assert.ok(payload.failingTests[0].message.length > 0);
  } finally {
    rmSync(spillDir, { recursive: true, force: true, maxRetries: 3 });
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R3: a small failingTests array keeps every entry and its full message', async () => {
  const spillDir = makeSpill();
  const cwd = makeSpill();
  try {
    const run = await executeRecipe({
      name: 'test',
      command: ['node', '--test'],
      cwd,
      spillDir,
      noSpill: true,
      spawnFn: makeFakeSpawn(tapFailures(2, 20)),
    });
    const payload = run.payload;
    assert.equal(payload.failingTests.length, 2);
    assert.equal(payload.omittedFailingTests, undefined);
    assert.match(payload.failingTests[0].message, /^Expected values to be strictly deep-equal: x{20}$/);
    assert.equal(payload.failingTests[0].line, 12);
  } finally {
    rmSync(spillDir, { recursive: true, force: true, maxRetries: 3 });
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
});
