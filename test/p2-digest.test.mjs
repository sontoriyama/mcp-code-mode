import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDigest, digestFile } from '../src/digest.mjs';

const RUN_MJS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'run.mjs');

function runCli(args, extraEnv = {}) {
  const env = {
    ...process.env,
    MCP_CODE_MODE_PLUGIN_DIRS: '',
    CODEMODE_PLUGIN_DIR: '',
    ...extraEnv,
  };
  const res = spawnSync(process.execPath, [RUN_MJS, ...args], { encoding: 'utf8', env });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function withTempFile(t, name, content) {
  const dir = mkdtempSync(path.join(tmpdir(), 'codemode-digest-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, name);
  writeFileSync(file, content, 'utf8');
  return file;
}

function digest(t, name, content) {
  const file = withTempFile(t, name, content);
  const res = runCli(['digest', file]);
  assert.equal(res.status, 0, `digest must exit 0 (stderr: ${res.stderr})`);
  assert.equal(res.stderr, '');
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.envelope, 'json');
  assert.equal(payload.file, file);
  assert.ok(Buffer.byteLength(JSON.stringify(payload), 'utf8') <= 4096, 'payload must stay within 4096 serialized bytes');
  assert.equal(payload.digestBytes, Buffer.byteLength(JSON.stringify(payload), 'utf8'));
  return payload;
}

function byName(list, name) {
  return list.find((item) => item.name === name);
}

test('digest reports exports, signatures, complexity and blocks for a JavaScript file', (t) => {
  const payload = digest(t, 'sample.mjs', [
    '// mentions if and for inside a comment',
    'export function alpha(x, y) {',
    '  if (x > 0) {',
    '    for (let i = 0; i < y; i++) {',
    '      x += i;',
    '    }',
    '  }',
    '  return x;',
    '}',
    '',
    'function helper(value) {',
    '  return value ? 1 : 0;',
    '}',
    '',
    'export class Gamma {',
    '  run() {',
    '    while (true) break;',
    '  }',
    '}',
    '',
    'export const BETA = 42;',
    '',
  ].join('\n'));

  assert.equal(payload.language, 'javascript');
  assert.deepEqual(payload.exports.map((e) => [e.name, e.kind, e.line]), [
    ['alpha', 'function', 2],
    ['Gamma', 'class', 15],
    ['BETA', 'const', 21],
  ]);

  const alpha = byName(payload.signatures, 'alpha');
  assert.ok(alpha, 'alpha signature must be reported');
  assert.equal(alpha.exported, true);
  assert.equal(alpha.line, 2);
  assert.match(alpha.signature, /export function alpha\(x, y\)/);
  assert.equal(alpha.complexity, 3); // 1 + if + for (comment keywords do not count)

  const helper = byName(payload.signatures, 'helper');
  assert.ok(helper, 'non-exported declarations are still signatures');
  assert.equal(helper.exported, false);
  assert.match(helper.signature, /function helper\(value\)/);
  assert.equal(helper.complexity, 2); // 1 + ternary

  assert.deepEqual(payload.complexity, { total: 5, max: 3 });

  const block = (name) => payload.blocks.find((b) => b.name === name);
  assert.deepEqual(block('alpha'), { name: 'alpha', kind: 'function', line: 2, endLine: 9 });
  assert.deepEqual(block('Gamma'), { name: 'Gamma', kind: 'class', line: 15, endLine: 19 });
  assert.deepEqual(payload.omitted, { exports: 0, signatures: 0, blocks: 0, markers: 0 });
});

test('digest keeps the serialized payload within 4096 bytes on a large file and counts omitted entries', (t) => {
  let source = '';
  for (let i = 0; i < 500; i++) {
    source += `export function fn${i}(a${i}, b${i}, c${i}) {\n  if (a${i}) { return b${i} + c${i}; }\n  return 0;\n}\n`;
  }
  const payload = digest(t, 'big.mjs', source);

  assert.ok(Buffer.byteLength(JSON.stringify(payload), 'utf8') <= 4096);
  assert.ok(payload.digestBytes <= 4096);
  assert.equal(payload.bytes, Buffer.byteLength(source, 'utf8'));
  assert.equal(payload.lines, source.split('\n').length - 1);
  assert.ok(payload.omitted.exports > 0 || payload.omitted.signatures > 0, 'overflowing entries must be counted in omitted');
  assert.ok(payload.exports.length > 0, 'the first exports must survive the byte cap');
  assert.ok(payload.signatures.length > 0, 'the first signatures must survive the byte cap');
});

test('digest reconciles complexity with the signatures the byte cap keeps', (t) => {
  let source = '';
  for (let i = 0; i < 400; i++) {
    source += `export function long_name_${i}(first_${i}, second_${i}) {\n`
      + `  if (first_${i}) { return second_${i}; }\n  return 0;\n}\n`;
  }
  const payload = digest(t, 'overflow.mjs', source);

  assert.ok(payload.omitted.signatures > 0, 'the cap must drop signatures for this fixture');
  const emittedTotal = payload.signatures.reduce((sum, item) => sum + item.complexity, 0);
  const emittedMax = payload.signatures.reduce((max, item) => Math.max(max, item.complexity), 0);
  assert.deepEqual(payload.complexity, { total: emittedTotal, max: emittedMax });
});

test('digest counts markers dropped by the marker bound in omitted.markers', (t) => {
  const lines = [];
  for (let i = 0; i < 30; i++) lines.push(`TODO: pending item ${i}`);
  const payload = digest(t, 'markers.txt', `${lines.join('\n')}\n`);

  assert.equal(payload.blocks.length, 20);
  assert.equal(payload.omitted.blocks, 0);
  assert.equal(payload.omitted.markers, 10);
});

test('digest omitted counts reconcile with the file totals for every category', (t) => {
  let source = '';
  for (let i = 0; i < 40; i++) source += `// TODO: item ${i}\n`;
  for (let i = 0; i < 120; i++) {
    source += `export function fn${i}(a${i}, b${i}) {\n  if (a${i}) { return b${i}; }\n  return 0;\n}\n`;
  }
  const payload = digest(t, 'mix.mjs', source);

  const markerBlocks = payload.blocks.filter((b) => b.kind === 'marker').length;
  const declarationBlocks = payload.blocks.length - markerBlocks;
  assert.equal(declarationBlocks + payload.omitted.blocks, 120);
  assert.equal(markerBlocks + payload.omitted.markers, 40);
  assert.equal(payload.exports.length + payload.omitted.exports, 120);
  assert.equal(payload.signatures.length + payload.omitted.signatures, 120);
});

test('digest never rewrites the file path and counts marker blocks dropped by the byte cap', (t) => {
  const tiny = withTempFile(t, 'tiny2.mjs', 'export function f(a) { return a; }\n');
  assert.throws(() => digestFile(tiny, { maxBytes: 60 }), (error) => {
    assert.equal(error.constructor, RangeError);
    assert.match(error.message, /cannot fit in maxBytes=60/);
    return true;
  });

  let source = '';
  for (let i = 0; i < 20; i++) source += `// TODO: very long pending item number ${i} with plenty of descriptive words\n`;
  for (let i = 0; i < 80; i++) source += `export function fn${i}(parameter_${i}) { return parameter_${i}; }\n`;
  const file = withTempFile(t, 'drop.mjs', source);
  const res = runCli(['digest', file]);
  assert.equal(res.status, 0, res.stderr);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.file, file);

  const markerBlocks = payload.blocks.filter((b) => b.kind === 'marker').length;
  const declarationBlocks = payload.blocks.length - markerBlocks;
  assert.equal(declarationBlocks + payload.omitted.blocks, 80);
  assert.equal(markerBlocks + payload.omitted.markers, 20);
});

test('digest measures the body of a function whose parameter list spans many lines', (t) => {
  const payload = digest(t, 'wide.mjs', [
    'export function wide(',
    '  a1,',
    '  a2,',
    '  a3,',
    '  a4,',
    '  a5,',
    '  a6,',
    '  a7,',
    '  a8,',
    ') {',
    '  if (a1) { return 1; }',
    '  return 0;',
    '}',
    '',
  ].join('\n'));

  const wide = byName(payload.signatures, 'wide');
  assert.ok(wide);
  assert.equal(wide.complexity, 2);
  assert.deepEqual(payload.blocks.find((b) => b.name === 'wide'), {
    name: 'wide', kind: 'function', line: 1, endLine: 13,
  });
});

test('digest finds the body of a declaration whose parameter list spans more than 200 lines', (t) => {
  const params = [];
  for (let i = 0; i < 220; i++) params.push(`  p${i},`);
  const source = [
    'export function huge(',
    ...params,
    ') {',
    '  if (p0) { return 1; }',
    '  return 0;',
    '}',
    '',
  ].join('\n');
  const payload = digest(t, 'huge.mjs', source);

  const huge = byName(payload.signatures, 'huge');
  assert.ok(huge);
  assert.equal(huge.complexity, 2);
  assert.equal(payload.blocks.find((b) => b.name === 'huge').endLine, 225);
});

test('digest ignores declarations that only exist inside block comments or docstrings', (t) => {
  const js = digest(t, 'commented.mjs', [
    '/*',
    'export function impostor(a, b) { if (a) { return b; } }',
    'export const GHOST = 1;',
    '*/',
    'export function real(a) {',
    '  return a;',
    '}',
    '',
  ].join('\n'));
  assert.deepEqual(js.exports.map((e) => [e.name, e.line]), [['real', 5]]);
  assert.deepEqual(js.signatures.map((s) => s.name), ['real']);
  assert.deepEqual(js.complexity, { total: 1, max: 1 });

  const py = digest(t, 'docstring.py', [
    '"""',
    'def fake(a):',
    '    if a:',
    '        return 1',
    '"""',
    '',
    'def real(a):',
    '    return a',
    '',
  ].join('\n'));
  assert.deepEqual(py.exports.map((e) => [e.name, e.line]), [['real', 7]]);
  assert.deepEqual(py.signatures.map((s) => s.name), ['real']);
});

test('digest reports export-list reexports with the documented reexport kind', (t) => {
  const payload = digest(t, 're.mjs', 'const a = 1;\nconst b = 2;\nexport { a, b as c };\n');

  assert.deepEqual(payload.exports, [
    { name: 'a', kind: 'reexport', line: 3 },
    { name: 'c', kind: 'reexport', line: 3 },
  ]);
  assert.deepEqual(payload.signatures, []);
});

test('digest masks rust raw strings with any number of hashes', (t) => {
  const payload = digest(t, 'deep.rs', [
    'pub fn render() -> usize {',
    '    let text = br####"if while { "quoted" } for"####;',
    '    if text.is_empty() {',
    '        return 0;',
    '    }',
    '    1',
    '}',
    '',
  ].join('\n'));

  const render = payload.signatures.find((s) => s.name === 'render');
  assert.ok(render);
  assert.equal(render.complexity, 2);
  assert.equal(payload.blocks.find((b) => b.name === 'render').endLine, 7);
});

test('digest masks rust raw strings without letting their quotes break the block scan', (t) => {
  const payload = digest(t, 'raw.rs', [
    "pub fn render() -> &'static str {",
    '    let sql = r#"SELECT \"quoted\" { not a block }"#;',
    '    if sql.is_empty() {',
    '        return "";',
    '    }',
    '    sql',
    '}',
    '',
  ].join('\n'));

  const render = payload.signatures.find((s) => s.name === 'render');
  assert.ok(render);
  assert.equal(render.complexity, 2);
  assert.equal(payload.blocks.find((b) => b.name === 'render').endLine, 7);
});

test('digest does not count decision keywords inside comments or string literals', (t) => {
  const payload = digest(t, 'noise.mjs', [
    '/* if while for case catch && || */',
    'export function quiet(value) {',
    '  const a = "if (x && y) { for(;;) {} }";',
    '  const b = `while (/* not a comment */) ? no`;',
    '  // for while if',
    '  return a + b + value;',
    '}',
    '',
  ].join('\n'));

  const quiet = byName(payload.signatures, 'quiet');
  assert.ok(quiet);
  assert.equal(quiet.complexity, 1);
  assert.deepEqual(payload.complexity, { total: 1, max: 1 });
});

test('digest recognizes python, go and rust declarations', (t) => {
  const py = digest(t, 'sample.py', [
    'import os',
    '',
    'def public_fn(a, b):',
    '    if a and b:',
    '        return 1',
    '    return 0',
    '',
    'def _private(a):',
    '    for x in a:',
    '        pass',
    '    return a',
    '',
    'class Widget:',
    '    def render(self):',
    '        return 1',
    '',
  ].join('\n'));
  assert.equal(py.language, 'python');
  assert.deepEqual(py.exports.map((e) => [e.name, e.kind]), [['public_fn', 'function'], ['Widget', 'class']]);
  const pyFn = (name) => py.signatures.find((s) => s.name === name);
  assert.equal(pyFn('public_fn').exported, true);
  assert.equal(pyFn('public_fn').complexity, 3); // 1 + if + and
  assert.equal(pyFn('_private').exported, false);
  assert.equal(pyFn('_private').complexity, 2); // 1 + for

  const go = digest(t, 'sample.go', [
    'package main',
    '',
    'func Exported(a int, b int) int {',
    '\tif a > 0 && b > 0 {',
    '\t\treturn a',
    '\t}',
    '\treturn b',
    '}',
    '',
    'func helper(a int) int {',
    '\treturn a',
    '}',
    '',
    'type Config struct {',
    '\tName string',
    '}',
    '',
  ].join('\n'));
  assert.equal(go.language, 'go');
  assert.deepEqual(go.exports.map((e) => [e.name, e.kind]), [['Exported', 'function'], ['Config', 'struct']]);
  const goFn = (name) => go.signatures.find((s) => s.name === name);
  assert.equal(goFn('Exported').complexity, 3); // 1 + if + &&
  assert.equal(goFn('helper').exported, false);

  const rs = digest(t, 'sample.rs', [
    "pub fn render(input: &str) -> usize {",
    '    if input.is_empty() {',
    '        return 0;',
    '    }',
    "    for c in input.chars() {",
    "        if c == 'x' {",
    '            return 1;',
    '        }',
    '    }',
    '    2',
    '}',
    '',
    'fn private_helper(a: u32) -> u32 {',
    '    a + 1',
    '}',
    '',
    'pub struct Widget {',
    '    pub id: u32,',
    '}',
    '',
  ].join('\n'));
  assert.equal(rs.language, 'rust');
  assert.deepEqual(rs.exports.map((e) => [e.name, e.kind]), [['render', 'function'], ['Widget', 'struct']]);
  const rsFn = (name) => rs.signatures.find((s) => s.name === name);
  assert.equal(rsFn('render').complexity, 4); // 1 + if + for + if
  assert.equal(rsFn('private_helper').exported, false);
});

test('digest degrades to markers for unknown text files', (t) => {
  const payload = digest(t, 'notes.md', [
    'line one',
    'TODO: wire the daemon',
    'another line',
    'FIXME: clean this',
    '',
  ].join('\n'));

  assert.equal(payload.language, 'text');
  assert.deepEqual(payload.exports, []);
  assert.deepEqual(payload.signatures, []);
  assert.deepEqual(payload.complexity, { total: 0, max: 0 });
  assert.deepEqual(payload.blocks.map((b) => [b.kind, b.line, b.name]), [
    ['marker', 2, 'TODO: wire the daemon'],
    ['marker', 4, 'FIXME: clean this'],
  ]);
});

test('digest rejects a missing file and a missing argument with exit code 2 and no stdout', (t) => {
  const missing = path.join(mkdtempSync(path.join(tmpdir(), 'codemode-digest-missing-')), 'nope.mjs');
  t.after(() => rmSync(path.dirname(missing), { recursive: true, force: true }));

  const notFound = runCli(['digest', missing]);
  assert.equal(notFound.status, 2);
  assert.equal(notFound.stdout, '');
  assert.match(notFound.stderr, /\[codemode\] digest: cannot read .*nope\.mjs: ENOENT/);

  const noArg = runCli(['digest']);
  assert.equal(noArg.status, 2);
  assert.equal(noArg.stdout, '');
  assert.match(noArg.stderr, /\[codemode\] digest requires a file path argument/);

  // The path is used verbatim: no silent trimming, so a padded path is just a missing file.
  const padded = runCli(['digest', ' nope.mjs']);
  assert.equal(padded.status, 2);
  assert.equal(padded.stdout, '');
  assert.match(padded.stderr, /\[codemode\] digest: cannot read  nope\.mjs: ENOENT/);
});

test('digest rejects directories, non-integer budgets and never decodes a partial UTF-8 cut', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'codemode-digest-dir-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const onDirectory = runCli(['digest', dir]);
  assert.equal(onDirectory.status, 2);
  assert.equal(onDirectory.stdout, '');
  assert.match(onDirectory.stderr, /\[codemode\] digest: cannot read .*: ENOTFILE/);

  assert.throws(() => buildDigest({ text: 'x', file: 'a.mjs', maxBytes: 0 }), /positive integer/);
  assert.throws(() => digestFile(path.join(dir, 'missing.mjs'), { maxInputBytes: -1 }), /positive integer/);

  // A budget failure must surface as itself, never disguised as a read error.
  const tiny = withTempFile(t, 'tiny.mjs', 'export function f(a) { return a; }\n');
  assert.throws(() => digestFile(tiny, { maxBytes: 40 }), (error) => {
    assert.equal(error.constructor, RangeError);
    assert.match(error.message, /cannot fit in maxBytes=40/);
    return true;
  });

  // 'aaaa' + 3 two-byte characters: a 7-byte cut lands inside the second character.
  const multibyte = withTempFile(t, 'utf8.txt', 'aaaa\u00e9\u00e9\u00e9\n');
  const payload = digestFile(multibyte, { maxInputBytes: 7 });
  assert.equal(payload.truncated, true);
  assert.equal(payload.bytes, Buffer.byteLength('aaaa\u00e9\u00e9\u00e9\n', 'utf8'));
  assert.equal(JSON.stringify(payload).includes('\uFFFD'), false);
});

test('digest help topics document the command and existing subcommands are unchanged', () => {
  const help = runCli(['digest', '--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /mcp-code-mode digest <file>/);
  assert.match(help.stdout, /4096/);

  const helpAfter = runCli(['--help', 'digest']);
  assert.equal(helpAfter.status, 0);
  assert.match(helpAfter.stdout, /mcp-code-mode digest <file>/);

  const overview = runCli(['--help']);
  assert.equal(overview.status, 0);
  for (const marker of ['mcp-code-mode digest <file>', 'spill.search <query>', 'wrap']) {
    assert.ok(overview.stdout.includes(marker), `--help must still list ${marker}`);
  }

  const spillHelp = runCli(['spill.search', '--help']);
  assert.equal(spillHelp.status, 0);
  assert.match(spillHelp.stdout, /spill\.search <query>/);
});

test('digest applies --redact-pattern and default redaction to names, signatures and markers while honoring --redact=off', (t) => {
  const ghpToken = `ghp_${'A'.repeat(32)}`;
  const file = withTempFile(t, 'secret.mjs', [
    '// TODO: PRIVATE_SENTINEL cleanup',
    `export function PRIVATE_SENTINEL(apiKey = "${ghpToken}") {`,
    '  return apiKey;',
    '}',
    '',
  ].join('\n'));

  const redactedRes = runCli(['digest', file, '--redact-pattern', 'PRIVATE_SENTINEL']);
  assert.equal(redactedRes.status, 0, redactedRes.stderr);
  assert.equal(redactedRes.stderr, '');
  assert.equal(redactedRes.stdout.includes('PRIVATE_SENTINEL'), false, 'custom redact pattern must scrub names, signatures and markers');
  assert.equal(redactedRes.stdout.includes(ghpToken), false, 'default redaction must scrub secret tokens in signatures');
  const redacted = JSON.parse(redactedRes.stdout);
  assert.equal(redacted.file, file);
  assert.equal(redacted.digestBytes, Buffer.byteLength(JSON.stringify(redacted), 'utf8'));
  assert.ok(redacted.digestBytes <= 4096);
  assert.equal(redacted.exports[0].name, '[redacted]');
  assert.equal(redacted.signatures[0].name, '[redacted]');
  assert.match(redacted.signatures[0].signature, /\[redacted\]/);
  assert.match(redacted.blocks[0].name, /\[redacted\]/);

  const rawRes = runCli(['digest', file, '--redact=off']);
  assert.equal(rawRes.status, 0, rawRes.stderr);
  const raw = JSON.parse(rawRes.stdout);
  assert.equal(raw.exports[0].name, 'PRIVATE_SENTINEL');
  assert.equal(raw.signatures[0].name, 'PRIVATE_SENTINEL');
});

test('digest rejects incompatible recipe and HTTP flags while preserving --json no-op', (t) => {
  const file = withTempFile(t, 'ok.mjs', 'export function ok() { return 1; }\n');

  const maxItems = runCli(['digest', file, '--max-items', '1']);
  assert.equal(maxItems.status, 2);
  assert.equal(maxItems.stdout, '');
  assert.match(maxItems.stderr, /--max-items requires a recipe/);

  const httpToken = runCli(['digest', file, '--http-token', 'secret']);
  assert.equal(httpToken.status, 2);
  assert.equal(httpToken.stdout, '');
  assert.match(httpToken.stderr, /--http-token.*require --http/);

  const httpLock = runCli(['digest', file, '--http-lock', 'some.lock']);
  assert.equal(httpLock.status, 2);
  assert.equal(httpLock.stdout, '');
  assert.match(httpLock.stderr, /--http-lock.*require --http/);

  const jsonNoop = runCli(['digest', file, '--json']);
  assert.equal(jsonNoop.status, 0, jsonNoop.stderr);
  const payload = JSON.parse(jsonNoop.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.envelope, 'json');
});

test('digest scans semicolon-free CommonJS exports in linear time', (t) => {
  const lines = [];
  for (let i = 0; i < 2000; i += 1) {
    lines.push(`exports.e${i} = ${i}`);
  }
  lines.push('exports.last = function last(x) { if (x) return 1; return 0; }');
  const source = `${lines.join('\n')}\n`;
  const file = withTempFile(t, 'cjs.cjs', source);

  const start = Date.now();
  const direct = buildDigest({ text: source, file: 'cjs.cjs' });
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 1000, `expected linear buildDigest, took ${elapsed} ms`);
  assert.equal(direct.exports.length + direct.omitted.exports, 2001);

  const res = runCli(['digest', file]);
  assert.equal(res.status, 0, res.stderr);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.exports.length + payload.omitted.exports, 2001);
  // Confirm the trailing CommonJS function's complexity is computed accurately.
  const tail = buildDigest({
    text: 'exports.e0 = 0\nexports.last = function last(x) { if (x) return 1; return 0; }\n',
    file: 'tail.cjs',
  });
  const lastSig = byName(tail.signatures, 'last');
  assert.ok(lastSig);
  assert.equal(lastSig.complexity, 2);
});

test('digest tracks JavaScript regex literals so /* and // inside them do not mask later code', (t) => {
  const payload = digest(t, 'regex.mjs', [
    'const matcher = /[/*]/;',
    'const urlRe = /https?:\\/\\//;',
    'const ratio = a / b / c;',
    'export function afterRegex(x) {',
    '  if (x) return 1;',
    '  return 0;',
    '}',
    '',
  ].join('\n'));

  assert.deepEqual(payload.exports.map((e) => [e.name, e.line]), [['afterRegex', 4]]);
  const sig = byName(payload.signatures, 'afterRegex');
  assert.ok(sig);
  assert.equal(sig.complexity, 2);
  assert.deepEqual(payload.blocks.find((b) => b.name === 'afterRegex'), {
    name: 'afterRegex', kind: 'function', line: 4, endLine: 7,
  });
});

test('digest selects the function body brace after destructured or default-object parameters', (t) => {
  const payload = digest(t, 'params.mjs', [
    'export function buildLike({ text, file }, options = {}) {',
    '  if (text) {',
    '    return file;',
    '  }',
    "  return '';",
    '}',
    '',
  ].join('\n'));

  const sig = byName(payload.signatures, 'buildLike');
  assert.ok(sig);
  assert.equal(sig.complexity, 2);
  assert.deepEqual(payload.blocks.find((b) => b.name === 'buildLike'), {
    name: 'buildLike', kind: 'function', line: 1, endLine: 6,
  });
});

test('digest ignores column-zero comments inside Python function bodies', (t) => {
  const payload = digest(t, 'pycomment.py', [
    'def with_comment(a):',
    '    if a:',
    '        x = 1',
    '# column-zero comment',
    '    if not a:',
    '        return 2',
    '    return x',
    '',
  ].join('\n'));

  const sig = byName(payload.signatures, 'with_comment');
  assert.ok(sig);
  assert.equal(sig.complexity, 3);
  assert.deepEqual(payload.blocks.find((b) => b.name === 'with_comment'), {
    name: 'with_comment', kind: 'function', line: 1, endLine: 7,
  });
});

test('digest finishes multiline Python signatures before applying the dedent check', (t) => {
  const payload = digest(t, 'pymulti.py', [
    'def multi(',
    '    a: int,',
    '    b: int,',
    ') -> int:',
    '    if a and b:',
    '        return 1',
    '    return 0',
    '',
  ].join('\n'));

  const sig = byName(payload.signatures, 'multi');
  assert.ok(sig);
  assert.equal(sig.complexity, 3);
  assert.deepEqual(payload.blocks.find((b) => b.name === 'multi'), {
    name: 'multi', kind: 'function', line: 1, endLine: 7,
  });
});

test('digest does not treat closing object-literal braces as regex prefixes', (t) => {
  const payload = digest(t, 'brace-div.mjs', [
    'export function f(flag) {',
    '  return { valueOf() { return 6; } } / (flag ? 1 : 2) / 3;',
    '}',
    '',
  ].join('\n'));

  const sig = byName(payload.signatures, 'f');
  assert.ok(sig);
  assert.equal(sig.complexity, 2);
});

test('digest preserves function bodies inside parenthesized function initializers', (t) => {
  const payload = digest(t, 'paren-fn.mjs', [
    'export const f = (function (x) {',
    '  if (x) return 1;',
    '  return 0;',
    '});',
    '',
  ].join('\n'));

  const sig = byName(payload.signatures, 'f');
  assert.ok(sig);
  assert.equal(sig.complexity, 2);
  assert.deepEqual(payload.blocks.find((b) => b.name === 'f'), {
    name: 'f', kind: 'function', line: 1, endLine: 4,
  });
});

test('digest handles repeated unclosed /[ candidates in linear time', () => {
  const source = `${'/['.repeat(5000)}\nexport function after(x) { if (x) return 1; return 0; }\n`;
  const start = Date.now();
  const payload = buildDigest({ text: source, file: 'unclosed.mjs' });
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 500, `expected linear regex masking, took ${elapsed} ms`);
  assert.equal(payload.exports.some((e) => e.name === 'after'), true);
});
