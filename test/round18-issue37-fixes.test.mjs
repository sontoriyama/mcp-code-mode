import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSpillHelper, executeProgram, resolveOutDirConfig } from '../src/executor.mjs';
import { projectAriaSnapshot } from '../src/project.mjs';
import { computeWrapDiff, historyKey, loadRecipeHistory, saveRecipeHistory } from '../src/recipe-history.mjs';
import { executeRecipe } from '../src/recipes.mjs';
import { createNormalizer, normalizeOutput } from '../src/wrap-normalize.mjs';

function withOutDir(fn) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codemode-e2b3-i37-'));
    try {
      await fn(dir, resolveOutDirConfig({}, process.cwd(), dir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

const ARIA_SNAPSHOT = [
  '- main [ref=e1]:',
  '  - heading "Dashboard" [level=1]',
  '  - generic:',
  '    - paragraph: Static intro paragraph one',
  '    - paragraph: Static intro paragraph two',
  '    - paragraph: Static intro paragraph three',
  '  - button "Submit" [ref=e2]',
].join('\n');

test('wrap-normalize strips multiline OSC sequences across lines and chunks', () => {
  const input = 'before\n\u001b]0;hidden\nsecret line\u0007after\n';
  const oneShot = normalizeOutput(input);
  assert.ok(!oneShot.text.includes('hidden'));
  assert.ok(!oneShot.text.includes('secret line'));
  assert.equal(oneShot.text, 'before\nafter\n');
  assert.equal(oneShot.stats.ansiSequences, 1);

  // Split right inside ESC ] and ESC \.
  const norm = createNormalizer();
  const streamed = [
    norm.push('before\n\u001b'),
    norm.push(']8;;https://example.com\n'),
    norm.push('payload line\u001b'),
    norm.push('\\after\n'),
    norm.flush(),
  ].join('');
  assert.equal(streamed, 'before\nafter\n');
  assert.equal(norm.stats.ansiSequences, 1);

  // Unterminated OSC at EOF must not leak its payload.
  const eof = normalizeOutput('start\n\u001b]0;unterminated\nhidden tail');
  assert.equal(eof.text, 'start\n');
  assert.equal(eof.stats.ansiSequences, 1);
});

test('wrap --diff migrates v1 unnormalized baseline without reporting false fixed/new', withOutDir(async (dir) => {
  const cmd = ['echo', 'fail'];
  const key = historyKey(dir, 'wrap', cmd);
  saveRecipeHistory(dir, key, {
    version: 1,
    updatedAt: '2026-12-29T00:00:00.000Z',
    exitCode: 1,
    failingItems: ['\u001b[31mFAIL: auth test\u001b[0m'],
    seenItems: ['\u001b[32mok: health\u001b[0m'],
    streaks: { '\u001b[31mFAIL: auth test\u001b[0m': 2 },
    outcomes: { '\u001b[31mFAIL: auth test\u001b[0m': [false, false] },
  });

  const migrated = computeWrapDiff(loadRecipeHistory(dir, key), {
    exitCode: 1,
    failingItems: ['FAIL: auth test'],
    seenItems: ['ok: health'],
  });
  assert.equal(migrated.diff.identical, true);
  assert.deepEqual(migrated.diff.fixed, []);
  assert.deepEqual(migrated.diff.new, []);
  assert.equal(migrated.diff.stillFailing[0].item, 'FAIL: auth test');
  assert.equal(migrated.diff.stillFailing[0].runs, 3);
  assert.equal(migrated.nextRecord.version, 2);

  // End-to-end via executeRecipe('wrap', ... --diff).
  const res = await executeRecipe({
    name: 'wrap',
    command: cmd,
    diff: true,
    cwd: dir,
    spillDir: dir,
    spawnFn: async () => ({
      exitCode: 1,
      stdout: 'ok: health\nFAIL: auth test\n',
      stderr: '',
      truncated: false,
    }),
  });
  assert.equal(res.payload.diff.identical, true);
  assert.deepEqual(res.payload.diff.fixed, []);
  assert.deepEqual(res.payload.diff.new, []);
  assert.equal(loadRecipeHistory(dir, key).version, 2);
}));

test('executeProgram never projects envelope when --no-spill is set', withOutDir(async (dir, outConfig) => {
  const outcome = await executeProgram({
    mode: 'code',
    source: 'return args.snapshot;',
    args: { snapshot: ARIA_SNAPSHOT },
    spill: createSpillHelper(outConfig),
    outDir: outConfig,
    version: '0.0.0',
    project: true,
    noSpill: true,
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.envelope.projection, undefined);
  assert.equal(outcome.envelope.result, ARIA_SNAPSHOT);
}));

test('executeProgram does not project envelope when raw spill write fails', withOutDir(async (dir) => {
  const blocker = join(dir, 'not-a-directory');
  writeFileSync(blocker, 'block');
  const badOutConfig = resolveOutDirConfig({}, process.cwd(), blocker);
  const outcome = await executeProgram({
    mode: 'code',
    source: 'return args.snapshot;',
    args: { snapshot: ARIA_SNAPSHOT },
    spill: createSpillHelper(badOutConfig),
    outDir: badOutConfig,
    version: '0.0.0',
    project: true,
    log: () => {},
  });
  assert.equal(outcome.ok, true);
  assert.ok(outcome.spillError);
  assert.equal(outcome.envelope.projection, undefined);
  assert.equal(outcome.envelope.result, ARIA_SNAPSHOT);
}));

test('projectAriaSnapshot preserves error text in multiline block scalars and folds benign ones', () => {
  const withError = [
    '- main [ref=e1]:',
    '  - generic:',
    '    - paragraph: |',
    '        Some preamble line',
    '        Error: access denied',
    '        trailing detail',
    '  - generic:',
    '    - paragraph: |',
    '        Benign static text line 1',
    '        Benign static text line 2',
  ].join('\n');

  const res = projectAriaSnapshot(withError);
  assert.equal(res.changed, true);
  assert.ok(res.text.includes('Error: access denied'), res.text);
  assert.ok(res.text.includes('- paragraph: |'), res.text);
  assert.ok(res.text.includes('Some preamble line'), res.text);
  assert.ok(!res.text.includes('Benign static text line 1'), res.text);
  assert.ok(!res.text.includes('Benign static text line 2'), res.text);

  // Idempotent on re-run.
  const second = projectAriaSnapshot(res.text);
  assert.equal(second.changed, false);
});
