// Escalón 0 (v2.34.0): streaming output normalizer for the `wrap` recipe.
// It runs before clipping so the summary the model reads is signal, while the
// full (redacted) raw output stays on disk in the spill for exact grep.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNormalizer, normalizeOutput } from '../src/wrap-normalize.mjs';
import { executeRecipe } from '../src/recipes.mjs';

function tempDir(prefix = 'cmc-r14-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function fakeSpawn(runs) {
  let index = 0;
  const spawnFn = async () => {
    const entry = runs[Math.min(index, runs.length - 1)];
    index += 1;
    const out = typeof entry.stdout === 'string' ? entry.stdout : '';
    const err = typeof entry.stderr === 'string' ? entry.stderr : '';
    return {
      exitCode: entry.exitCode ?? 0,
      signal: null,
      stdout: out,
      stderr: err,
      stdoutBytes: Buffer.from(out, 'utf8'),
      stderrBytes: Buffer.from(err, 'utf8'),
      truncated: false,
    };
  };
  return { spawnFn };
}

test('normalize: clean text is untouched and reports no change', () => {
  const clean = 'one\ntwo\nthree\n';
  const res = normalizeOutput(clean);
  assert.equal(res.text, clean);
  assert.equal(res.changed, false);
  assert.equal(res.stats.ansiSequences, 0);
  assert.equal(res.stats.carriageReturns, 0);
  assert.equal(res.stats.duplicateLines, 0);
  assert.equal(res.stats.vendorFramesFolded, 0);
});

test('normalize: strips ANSI SGR, OSC (title/hyperlink) and 2-char escapes', () => {
  const input = [
    '\u001b[31;1mERROR\u001b[0m plain text \u001b[2m(dim)\u001b[0m',
    '\u001b]0;my title\u0007keep this',
    '\u001b]8;;https://example.test/link\u001b\\clickable\u001b]8;;\u001b\\',
    '\u001b(Breset',
  ].join('\n');
  const res = normalizeOutput(input);
  assert.equal(res.text, 'ERROR plain text (dim)\nkeep this\nclickable\nreset');
  assert.equal(res.changed, true);
  assert.ok(res.stats.ansiSequences >= 6);
});

test('normalize: collapses carriage-return progress bars to their final state', () => {
  const input = 'downloading 10%\rdownloading 50%\rdownloading 100%\ndone\r\nnext\n';
  const res = normalizeOutput(input);
  assert.equal(res.text, 'downloading 100%\ndone\nnext\n');
  assert.equal(res.stats.carriageReturns, 3);
});

test('normalize: collapses consecutive identical lines with an ×N counter only when repeated', () => {
  const input = ['same', 'same', 'same', 'other', 'same', 'unique'].join('\n');
  const res = normalizeOutput(input);
  const lines = res.text.split('\n');
  assert.deepEqual(lines, ['same', '  … (×3)', 'other', 'same', 'unique']);
  assert.equal(res.stats.duplicateLines, 2);
});

test('normalize: folds repetitive vendor stack frames, keeping app frames and the root error', () => {
  const input = [
    'Error: boom',
    '    at fail (/app/src/run.mjs:10:5)',
    '    at a (/app/node_modules/pkg/index.js:1:1)',
    '    at b (/app/node_modules/pkg/index.js:2:1)',
    '    at c (/app/node_modules/pkg/index.js:3:1)',
    '    at done (/app/src/app.mjs:20:3)',
  ].join('\n');
  const res = normalizeOutput(input);
  assert.equal(res.text, [
    'Error: boom',
    '    at fail (/app/src/run.mjs:10:5)',
    '    at a (/app/node_modules/pkg/index.js:1:1)',
    '  … (2 more vendor frames folded)',
    '    at done (/app/src/app.mjs:20:3)',
  ].join('\n'));
  assert.equal(res.stats.vendorFramesFolded, 2);
});

test('normalize: folds python site-packages frames and keeps the exception line', () => {
  const input = [
    'Traceback (most recent call last):',
    '  File "/app/main.py", line 3, in <module>',
    '  File "/usr/lib/python3/site-packages/pkg/core.py", line 10, in run',
    '    raise ValueError("x")',
    '  File "/usr/lib/python3/site-packages/pkg/util.py", line 2, in helper',
    '    return 1',
    '  File "/app/main.py", line 5, in <module>',
    'ValueError: x',
  ].join('\n');
  const res = normalizeOutput(input);
  assert.equal(res.text, [
    'Traceback (most recent call last):',
    '  File "/app/main.py", line 3, in <module>',
    '  File "/usr/lib/python3/site-packages/pkg/core.py", line 10, in run',
    '  … (3 more vendor frames folded)',
    '  File "/app/main.py", line 5, in <module>',
    'ValueError: x',
  ].join('\n'));
});

test('normalize: a single vendor frame is kept verbatim (no fold marker)', () => {
  const input = 'Error: x\n    at a (/app/node_modules/pkg/index.js:1:1)\n    at b (/app/src/b.mjs:2:2)';
  const res = normalizeOutput(input);
  assert.equal(res.text, input);
  assert.equal(res.stats.vendorFramesFolded, 0);
});

test('normalize: streaming push/flush matches the one-shot result across split chunks', () => {
  const input = '\u001b[32mok\u001b[0m same\r\nsame\nsame\nError: boom\n    at a (/app/node_modules/p/i.js:1:1)\n    at b (/app/node_modules/p/i.js:2:2)\n    at app (/app/src/app.mjs:3:3)';
  const whole = normalizeOutput(input).text;
  // Split inside the escape sequence, inside a line and between CR/LF.
  const chunks = ['\u001b[3', '2mok', '\u001b[0m same\r', '\nsame\nsame\nError: bo', 'om\n    at a (/app/node_modules/p/i.js:1:1)\n    at b (/app/node_modules/p/i.js:2:2)\n    at app (/app/src/app.mjs:3:3)'];
  const normalizer = createNormalizer();
  let streamed = '';
  for (const chunk of chunks) streamed += normalizer.push(chunk);
  streamed += normalizer.flush();
  assert.equal(streamed, whole);
});

test('wrap recipe: normalizes before clipping, keeps raw redacted spill, and preserves --diff history', async () => {
  const spillDir = tempDir('cmc-r14-wrap-');
  const cwd = tempDir('cmc-r14-cwd-');
  const secret = 'ghp_FAKEsecret012345678901234567890123456';
  const progress = 'compiling module 0%\rcompiling module 50%\rcompiling module 100%';
  const noisy = Array.from({ length: 60 }, (_, i) => `\u001b[90mfiller ${i} padding padding padding\u001b[0m`).join('\n');
  const stack = [
    'Error: first failure',
    '    at app (/app/src/app.mjs:1:1)',
    '    at v1 (/app/node_modules/vendor/index.js:1:1)',
    '    at v2 (/app/node_modules/vendor/index.js:2:2)',
    '    at v3 (/app/node_modules/vendor/index.js:3:3)',
  ].join('\n');
  const stdout = [
    `\u001b[31mERROR\u001b[0m token ${secret}`,
    progress,
    'not ok 1 - adds',
    'not ok 1 - adds',
    noisy,
    stack,
  ].join('\n');
  try {
    const run = await executeRecipe({
      name: 'wrap',
      command: ['node', 'check.mjs'],
      cwd,
      spillDir,
      thresholdBytes: 1024,
      spawnFn: fakeSpawn([{ exitCode: 1, stdout }]).spawnFn,
    });
    assert.equal(run.passthrough, false);
    assert.equal(run.exitCode, 1);
    const { payload } = run;
    // Summary head is normalized: no ANSI escapes, progress collapsed, vendor frames folded.
    const headText = payload.head.join('\n');
    assert.doesNotMatch(headText, /\u001b/);
    assert.match(headText, /compiling module 100%/);
    const tailText = payload.tail.join('\n');
    assert.match(tailText, /2 more vendor frames folded/);
    assert.ok(tailText.includes('Error: first failure'));
    assert.deepEqual(payload.normalized, { ansiSequences: 122, carriageReturns: 2, duplicateLines: 1, vendorFramesFolded: 2 });
    assert.ok(payload.head.includes('ERROR token [redacted]'));
    // Consecutive duplicates collapsed with the ×N counter.
    assert.ok(headText.includes('not ok 1 - adds'));
    assert.ok(headText.includes('  … (×2)'));
    assert.equal(payload.matches.filter((m) => m === 'not ok 1 - adds').length, 1);
    // The spill keeps the full redacted raw text (no secret, ANSI bytes preserved for grep).
    const spillFiles = readdirSync(spillDir).filter((f) => f.includes('-wrap-'));
    assert.equal(spillFiles.length, 1);
    const spilled = readFileSync(join(spillDir, spillFiles[0]), 'utf8');
    assert.doesNotMatch(spilled, /FAKEsecret/);
    assert.ok(spilled.includes('[redacted]'));
    assert.equal(payload.counts.matches, 3, 'ERROR line + root error + one deduped not-ok line match the default grep');
  } finally {
    rmSync(spillDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('wrap --diff keeps baselines exact when the input contains ANSI and duplicate failing lines', async () => {
  const spillDir = tempDir('cmc-r14-diff-');
  const cwd = tempDir('cmc-r14-diff-cwd-');
  const noisy = Array.from({ length: 400 }, (_, i) => `filler line ${i} padding padding padding`).join('\n');
  const makeOut = (extra) => [
    '\u001b[33mWARN\u001b[0m noise',
    'not ok 1 - adds',
    'not ok 1 - adds',
    extra,
    noisy,
  ].join('\n');
  try {
    const baseline = await executeRecipe({
      name: 'wrap',
      command: ['node', 'run-check.mjs'],
      cwd,
      spillDir,
      spawnFn: fakeSpawn([{ exitCode: 1, stdout: makeOut('not ok 2 - removed') }]).spawnFn,
    });
    assert.equal(baseline.passthrough, false);
    const diffRun = await executeRecipe({
      name: 'wrap',
      command: ['node', 'run-check.mjs'],
      cwd,
      spillDir,
      diff: true,
      spawnFn: fakeSpawn([{ exitCode: 1, stdout: makeOut('not ok 3 - added') }]).spawnFn,
    });
    assert.equal(diffRun.payload.diff.hasPrevious, true);
    assert.deepEqual(diffRun.payload.diff.new, ['not ok 3 - added']);
    assert.deepEqual(diffRun.payload.diff.fixed, ['not ok 2 - removed']);
    assert.deepEqual(diffRun.payload.diff.stillFailing, [
      { item: 'WARN noise', runs: 2 },
      { item: 'not ok 1 - adds', runs: 2 },
    ]);
  } finally {
    rmSync(spillDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('normalize: streaming in many small chunks stays equal to the one-shot result and keeps stats', () => {
  const lines = [];
  for (let i = 0; i < 200; i += 1) {
    if (i % 7 === 0) lines.push('\u001b[31mERROR\u001b[0m same failure');
    else if (i % 5 === 0) lines.push(`    at v (/app/node_modules/pkg/i.js:${i}:1)`);
    else lines.push(`step ${i} progress 10%\rstep ${i} progress 100%`);
  }
  const input = `${lines.join('\n')}\n`;
  const whole = normalizeOutput(input);
  for (const chunkSize of [1, 7, 64, 1024]) {
    const normalizer = createNormalizer();
    let streamed = '';
    for (let i = 0; i < input.length; i += chunkSize) streamed += normalizer.push(input.slice(i, i + chunkSize));
    streamed += normalizer.flush();
    assert.equal(streamed, whole.text, `chunk size ${chunkSize}`);
    assert.deepEqual(normalizer.stats, whole.stats, `stats for chunk size ${chunkSize}`);
  }
});

test('wrap recipe: redacts a secret that normalization joins together', async () => {
  const spillDir = tempDir('cmc-r14-wrap-redact-');
  const cwd = tempDir('cmc-r14-cwd-');
  // The ANSI escape splits the token, so the first redaction pass sees two fragments;
  // only after ANSI stripping does it match the default patterns. S1.
  const joined = 'ghp_FAKEsecret012345678901234567890123456';
  const split = `${joined.slice(0, -1)}\u001b[0m${joined.slice(-1)}`;
  try {
    const run = await executeRecipe({
      name: 'wrap',
      command: ['node', 'leak.mjs'],
      cwd,
      spillDir,
      thresholdBytes: 1,
      spawnFn: fakeSpawn([{ exitCode: 0, stdout: `ERROR token ${split}\n` }]).spawnFn,
    });
    assert.equal(run.passthrough, false);
    const headText = run.payload.head.join('\n');
    assert.ok(headText.includes('[redacted]'), `summary must redact the joined token: ${headText}`);
    assert.ok(!headText.includes(joined), 'the joined token must never reach the summary');
  } finally {
    rmSync(spillDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('normalize: an indented python traceback keeps its exception line', () => {
  const input = [
    'Traceback (most recent call last):',
    '    File "/x/site-packages/p.py", line 1, in run',
    '        raise ValueError("bad")',
    '  ValueError: bad',
  ].join('\n');
  const res = normalizeOutput(input);
  assert.match(res.text, /more vendor frames folded/);
  assert.match(res.text, /ValueError: bad/);
});
