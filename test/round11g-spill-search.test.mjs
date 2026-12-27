import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSpillHelper } from '../src/executor.mjs';
import { MAX_SEARCH_SPILL_BYTES, writeSpillArtifact } from '../src/spill.mjs';
import { searchSpillText, tokenizeSearchText } from '../src/spill-search.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN_MJS = join(REPO_ROOT, 'src', 'run.mjs');
const QUERY = 'connection retry timeout handshake';

function runNode(args, { cwd, env } = {}) {
  const res = spawnSync(process.execPath, [RUN_MJS, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 30000,
  });
  return {
    status: res.status ?? 1,
    stdout: String(res.stdout ?? ''),
    stderr: String(res.stderr ?? ''),
  };
}

function buildLog(noiseLines = 900) {
  const lines = [];
  const programs = ['build', 'gh-ci', 'mcp-batch'];
  const files = ['src/run.mjs', 'src/executor.mjs', 'src/mcp-client.mjs', 'test/codemode.test.mjs', 'src/stats.mjs'];
  const words = ['request', 'sandbox', 'worker', 'quota', 'spill', 'cache', 'audit', 'policy', 'schema', 'stdio', 'timeout', 'retry', 'connection', 'socket', 'handshake'];
  for (let i = 0; i < noiseLines; i += 1) {
    const w = words[i % words.length];
    const w2 = words[(i * 7) % words.length];
    lines.push(`${programs[i % programs.length]}: ${files[i % files.length]}:${100 + i} ${w} ${w2} id=${i} latencyMs=${(i * 37) % 250} ok`);
  }
  lines.push('gh-ci: src/mcp-client.mjs:412 connection handshake retry: initial socket write timed out after 5000 ms, retrying with backoff; connection reuse failed because the handshake never completed');
  lines.push('build: src/mcp-client.mjs:590 timeout: the connection retry loop stops after 3 attempts; each handshake retry reopens the socket with a fresh connection and logs the timeout');
  lines.push('mcp-batch: src/executor.mjs:71 retry policy: on connection timeout the upstream handshake retries twice; a third timeout closes the socket and drops the cached connection');
  lines.push('gh-ci: src/mcp-client.mjs:733 connection pool: handshake timeout triggers one reconnect; retry succeeds only when the socket handshake finishes before the timeout');
  lines.push('mcp-batch: src/mcp-client.mjs:905 connection retry summary: 4 retries, 3 handshake timeouts, final socket connection established');
  lines.push('build: test/codemode.test.mjs:1204 flaky: connection handshake retry timeout reproduced when the socket closes mid-handshake');
  return lines.join('\n');
}

const isRelevant = (text) => /connection/i.test(text) && /retry/i.test(text) && /timeout/i.test(text) && /handshake/i.test(text);

test('R11g S2: searchSpillText ranks relevant chunks first with the stable schema', () => {
  const lines = [
    'build: src/worker.mjs:12 retry counter reset ok',
    'gh-ci: src/client.mjs:90 connection retry timeout: the handshake never completed before the timeout, retrying the connection',
    'build: src/cache.mjs:44 cache hit ratio ok',
  ];
  const text = lines.join('\n');
  const res = searchSpillText(text, QUERY, { limit: 2 });
  assert.deepEqual(Object.keys(res), ['matches', 'total', 'query']);
  assert.equal(res.query, QUERY);
  assert.equal(res.total, 2);
  assert.equal(res.matches.length, 2);
  assert.deepEqual(Object.keys(res.matches[0]), ['index', 'score', 'text', 'offset']);
  assert.equal(res.matches[0].index, 0);
  assert.ok(res.matches[0].score > res.matches[1].score);
  assert.match(res.matches[0].text, /handshake never completed/);
  assert.equal(res.matches[0].offset, lines[0].length + 1);
  assert.equal(text.slice(res.matches[0].offset, res.matches[0].offset + res.matches[0].text.length), res.matches[0].text);
  assert.equal(JSON.stringify(searchSpillText(text, QUERY, { limit: 2 })), JSON.stringify(res), 'ranking must be deterministic');

  const page2 = searchSpillText(text, QUERY, { limit: 1, offset: 1 });
  assert.equal(page2.matches[0].index, 1);
  assert.equal(page2.matches[0].offset, res.matches[1].offset);
  assert.equal(page2.total, 2);
  assert.deepEqual(tokenizeSearchText('Hello, world!'), ['hello', 'world']);

  // Snippet is centered on the first query-term hit, so a term past 200 chars still shows up
  // and the returned offset indexes the returned text exactly.
  const longLine = `${'x'.repeat(260)} connection retry timeout handshake ${'y'.repeat(200)}`;
  const longRes = searchSpillText(longLine, QUERY);
  assert.match(longRes.matches[0].text, /connection retry timeout handshake/);
  assert.ok(longRes.matches[0].text.length <= 200);
  assert.equal(longLine.slice(longRes.matches[0].offset, longRes.matches[0].offset + longRes.matches[0].text.length), longRes.matches[0].text);

  // Escaped newline parity: a literal `\\n` (escaped backslash + n) is not a chunk break,
  // while a real JSON `\n` escape splits the chunk with exact offsets.
  assert.equal(searchSpillText('a\\\\nb', 'a').matches[0].text, 'a\\\\nb');
  const escaped = searchSpillText('a\nb connection', 'connection');
  assert.equal(escaped.matches[0].offset, 2);

  // Unicode safety: case-folding expansions (İ) keep offsets aligned and surrogate pairs are never cut.
  const unicodeText = `${'İ'.repeat(120)} connection retry timeout handshake ${'😀'.repeat(120)}`;
  const unicodeRes = searchSpillText(unicodeText, QUERY);
  const snippet = unicodeRes.matches[0].text;
  assert.match(snippet, /connection retry timeout handshake/);
  assert.equal(unicodeText.slice(unicodeRes.matches[0].offset, unicodeRes.matches[0].offset + snippet.length), snippet);
  for (let i = 0; i < snippet.length; i += 1) {
    const code = snippet.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = snippet.charCodeAt(i + 1);
      assert.ok(next >= 0xDC00 && next <= 0xDFFF, 'snippet must not carry an unpaired high surrogate');
      i += 1;
    } else {
      assert.ok(!(code >= 0xDC00 && code <= 0xDFFF), 'snippet must not carry an unpaired low surrogate');
    }
  }
});

test('R11g S2: spill.search helper validates query/options and supports name and path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-r11g-helper-'));
  try {
    const helper = createSpillHelper({ outDir: dir, isManagedTemp: false });
    const saved = writeSpillArtifact({ outDir: dir, isManagedTemp: false }, {
      label: 'search-sample',
      text: JSON.stringify({ ok: true, result: buildLog(30) }),
    });

    const byPath = helper.search(QUERY, { path: saved.path, limit: 3 });
    assert.equal(byPath.query, QUERY);
    assert.equal(byPath.matches.length, 3);
    assert.ok(byPath.total >= 6);
    assert.equal(byPath.matches[0].index, 0);

    const byName = helper.search(QUERY, { name: saved.name, limit: 3 });
    assert.deepEqual(byName, byPath);

    const paged = helper.search(QUERY, { path: saved.path, limit: 1, offset: 1 });
    assert.equal(paged.matches[0].index, 1);
    assert.equal(paged.matches[0].offset, byPath.matches[1].offset);

    const emptyPage = helper.search(QUERY, { path: saved.path, limit: 2, offset: byPath.total + 5 });
    assert.deepEqual(emptyPage.matches, []);
    assert.equal(emptyPage.total, byPath.total);

    // limit above MAX_SEARCH_LIMIT (50) is clamped at the boundary, never unbounded.
    assert.ok(helper.search(QUERY, { path: saved.path, limit: 999 }).matches.length <= 50);

    assert.throws(() => helper.search(''), /spill\.search expects a non-empty string query/);
    assert.throws(() => helper.search('   '), /non-empty string query/);
    assert.throws(() => helper.search(42), /non-empty string query/);
    assert.throws(() => helper.search('x', 'bad'), /expects an optional object/);
    assert.throws(() => helper.search('x', { pattern: 'x' }), /unknown option "pattern"/);
    assert.throws(() => helper.search('x', { path: saved.path, limit: 0 }), /positive integer limit/);
    assert.throws(() => helper.search('x', { path: saved.path, offset: -1 }), /non-negative integer offset/);
    assert.throws(() => helper.search('x', { name: saved.name, path: saved.path }), /pass either name or path/);

    // null/undefined name and path mean the implicit latest spill, so implicit-read accounting fires.
    const implicitEvents = [];
    const accounting = createSpillHelper({ outDir: dir, isManagedTemp: false }, { onImplicitRead: (info) => implicitEvents.push(info) });
    accounting.search(QUERY, { name: null, path: null });
    assert.equal(implicitEvents.length, 1);
    assert.equal(implicitEvents[0].op, 'search');
    assert.equal(implicitEvents[0].name, saved.name);
    accounting.search(QUERY, { path: saved.path });
    assert.equal(implicitEvents.length, 1, 'an explicit path must not record an implicit read');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R11g S3: BM25 top-5 beats grep on a realistic spill (relevance + context tokens)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-r11g-ranking-'));
  try {
    const helper = createSpillHelper({ outDir: dir, isManagedTemp: false });
    const saved = writeSpillArtifact({ outDir: dir, isManagedTemp: false }, {
      label: 'ranking-log',
      text: JSON.stringify({ ok: true, result: buildLog(900) }),
    });
    const raw = readFileSync(saved.path, 'utf8');
    assert.ok(Buffer.byteLength(raw, 'utf8') >= 50 * 1024, 'spill must be in the 50-200 KB range');

    const grepRes = helper.grep({ path: saved.path, pattern: QUERY.split(' ').join('|'), maxMatches: 5, contextChars: 100 });
    const grepRelevant = grepRes.matches.slice(0, 5)
      .map((m) => `${m.before ?? ''}${m.match ?? ''}${m.after ?? ''}`)
      .filter(isRelevant).length;
    const searchRes = helper.search(QUERY, { path: saved.path, limit: 5 });
    const searchRelevant = searchRes.matches.slice(0, 5).filter((m) => isRelevant(m.text)).length;

    assert.equal(searchRelevant, 5, 'BM25 top-5 must all be relevant');
    assert.ok(searchRelevant > grepRelevant, `search top-5 relevant (${searchRelevant}) must beat grep (${grepRelevant})`);
    assert.ok(JSON.stringify(searchRes).length < JSON.stringify(grepRes).length, 'search must not return a larger context payload than grep');
    for (const match of searchRes.matches) {
      assert.equal(raw.slice(match.offset, match.offset + match.text.length), match.text, 'offsets must index the raw spill file');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R11g S3: large, single-line, and truncated spills keep exact offsets and empty-query results', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-r11g-large-'));
  try {
    const helper = createSpillHelper({ outDir: dir, isManagedTemp: false });

    // One physical line (JSON string with escaped newlines) spanning > 50 KB.
    const longLine = JSON.stringify({ ok: true, result: buildLog(1200) });
    const saved = writeSpillArtifact({ outDir: dir, isManagedTemp: false }, { label: 'long-line', text: longLine });
    const res = helper.search(QUERY, { path: saved.path, limit: 5 });
    assert.equal(res.matches.length, 5);
    assert.ok(res.total >= 5);
    for (const match of res.matches) {
      assert.equal(longLine.slice(match.offset, match.offset + match.text.length), match.text);
      assert.ok(match.text.length <= 200);
    }

    // A truncated/invalid JSON spill still ranks its raw text (search never parses the envelope).
    const truncatedPath = join(dir, 'truncated-111111111111-1-aaaaaaaa.json');
    writeFileSync(truncatedPath, '{"ok":true,"result":"connection retry timeout handshake root cause: socket closed', 'utf8');
    const truncated = helper.search(QUERY, { path: truncatedPath, limit: 5 });
    assert.ok(truncated.matches.length >= 1);
    assert.match(truncated.matches[0].text, /root cause/);

    // An incomplete trailing multibyte sequence is dropped, never surfaced as a trailing U+FFFD.
    const cutPath = join(dir, 'cut-222222222222-1-bbbbbbbb.json');
    writeFileSync(cutPath, Buffer.concat([
      Buffer.from('{"ok":true,"result":"connection retry timeout handshake",', 'utf8'),
      Buffer.from([0xe2]),
    ]));
    const cut = helper.search(QUERY, { path: cutPath, limit: 5 });
    assert.ok(cut.matches.length >= 1);
    assert.equal(cut.matches[0].text.includes('\uFFFD'), false);

    // Oversized spills fail fast with a clear limit error instead of reading unbounded bytes.
    const hugePath = join(dir, 'huge-111111111111-1-aaaaaaaa.json');
    writeFileSync(hugePath, Buffer.alloc(MAX_SEARCH_SPILL_BYTES + 1, 0x61));
    assert.throws(() => helper.search('a', { path: hugePath }), /over the \d+-byte search limit/);

    const none = helper.search('zzzznotpresentzzzz', { path: saved.path });
    assert.deepEqual(none, { matches: [], total: 0, query: 'zzzznotpresentzzzz' });
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R11g S3: no spill and missing spill errors match the spill contract', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-r11g-errors-'));
  try {
    const helper = createSpillHelper({ outDir: dir, isManagedTemp: false });
    assert.throws(() => helper.search('x'), /no spill files found/);
    assert.throws(() => helper.search('x', { name: 'missing.json' }), /ENOENT|no such file/i);
    assert.throws(() => helper.search('x', { path: join(dir, '..', 'outside.json') }), /must stay inside CODEMODE_OUT_DIR/);

    const cli = runNode(['spill.search', 'x', '--json', '--spill-dir', dir], { cwd: dir });
    assert.equal(cli.status, 1);
    assert.equal(cli.stdout, '');
    assert.match(cli.stderr, /no spill files found/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R11g S3: prior spill.grep, spill.read, and spill.list behavior is unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-r11g-prior-'));
  try {
    const helper = createSpillHelper({ outDir: dir, isManagedTemp: false });
    const text = JSON.stringify({ ok: true, result: 'alpha needle-42 omega' });
    const saved = writeSpillArtifact({ outDir: dir, isManagedTemp: false }, { label: 'prior', text });

    const read = helper.read(saved.path);
    assert.equal(read.ok, true);
    assert.equal(read.result, 'alpha needle-42 omega');
    const page = helper.read({ path: saved.path, offset: 0, maxChars: 10 });
    assert.equal(page.text, text.slice(0, 10));

    const grep = helper.grep({ path: saved.path, pattern: 'needle-\\d+' });
    assert.equal(grep.matches.length, 1);
    assert.equal(grep.matches[0].match, 'needle-42');
    assert.equal(grep.matches[0].offset, text.indexOf('needle-42'));
    assert.equal(grep.returned, 1);
    assert.equal(grep.truncated, false);

    const listed = helper.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, saved.name);

    // spill.search does not mutate the spill file.
    helper.search(QUERY, { path: saved.path });
    assert.equal(readFileSync(saved.path, 'utf8'), text);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
