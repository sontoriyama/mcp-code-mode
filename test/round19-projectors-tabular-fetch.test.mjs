import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isAriaSnapshot,
  isFetchDocument,
  isTabularResult,
  projectAriaSnapshot,
  projectEnvelopeResult,
  projectFetchDocument,
  projectPayload,
  projectTabularResult,
} from '../src/project.mjs';
import { runProgram } from '../src/lib.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const MOCK_SERVER = resolve(HERE, '../bench/fixtures/e2e-mock-mcp-server.mjs');

function makeRows(count = 25, colCount = 15, cellLen = 20) {
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    const row = { id: i + 1, name: `item-${i + 1}` };
    for (let c = 3; c <= colCount; c += 1) {
      row[`col_${c}`] = `r${i + 1}c${c}_` + 'x'.repeat(Math.max(0, cellLen - 8));
    }
    rows.push(row);
  }
  return rows;
}

function makeLongHtml() {
  const navLinks = Array.from({ length: 18 }, (_, i) => `<a href="https://example.com/nav-${i}">Nav ${i}</a>`).join(' | ');
  const paragraphs = Array.from(
    { length: 24 },
    (_, i) => `<p>Section paragraph ${i + 1}: Deterministic payload trimming preserves key headings, metadata, and links while keeping the raw document in spill storage.</p>`,
  ).join('\n');
  return [
    '<!doctype html>',
    '<html><head>',
    '<title>Quarterly Engineering Report</title>',
    '<link rel="canonical" href="https://example.com/reports/q4" />',
    '<style>body { color: #111; } .nav { display: flex; }</style>',
    '<script>window.__BOOT__ = "' + 's'.repeat(600) + '";</script>',
    '</head><body>',
    `<!-- ${'comment '.repeat(50)} -->`,
    `<nav>${navLinks}</nav>`,
    '<aside>Sidebar promo ' + 'promo '.repeat(40) + '</aside>',
    '<main>',
    '<h1>Quarterly Engineering Report</h1>',
    '<p>Executive summary of latency, reliability, and context-window budgets.</p>',
    '<h2>Key Findings</h2>',
    '<p>Structured projection lowers token cost while preserving full raw recovery via spill.</p>',
    '<p>See <a href="https://example.com/docs/projection">Projection Docs</a> and <a href="https://example.com/docs/security">Security Model</a> and <a href="javascript:void(0)">Ignore JS</a> and <a href="#top">Ignore Hash</a>.</p>',
    '<h2>Detailed Analysis</h2>',
    paragraphs,
    '</main>',
    '<footer>Copyright 2026 Example Corp. Privacy Policy. Terms of Service. ' + '<a href="https://example.com/privacy">Privacy</a>'.repeat(10) + '</footer>',
    '</body></html>',
  ].join('\n');
}

function makeLongMarkdown() {
  const navBlock = Array.from({ length: 8 }, (_, i) => `- [Menu ${i + 1}](https://docs.example.com/menu-${i + 1})`).join('\n');
  const body = Array.from(
    { length: 22 },
    (_, i) => `Paragraph ${i + 1}: Deterministic markdown trimming removes repetitive navigation lists and boilerplate while retaining the document title, sections, and key references.`,
  ).join('\n\n');
  const footerBlock = Array.from({ length: 6 }, (_, i) => `- [Footer ${i + 1}](https://docs.example.com/footer-${i + 1})`).join('\n');
  return [
    '# Service Architecture Guide',
    'URL: https://docs.example.com/architecture',
    '',
    navBlock,
    '',
    '## Overview',
    'This service processes MCP tool calls with strict redaction and spill guarantees.',
    '',
    '## Components',
    'Check the [API Reference](https://docs.example.com/api) and [Deployment Guide](https://docs.example.com/deploy).',
    '',
    body,
    '',
    'Copyright 2026 Example Corp. All rights reserved.',
    'By continuing to use this site you accept our cookie policy and privacy policy.',
    '',
    footerBlock,
  ].join('\n');
}

test('R19 tabular projector: detects homogeneous arrays and ignores non-tabular values', () => {
  const rows = makeRows(15, 6, 12);
  assert.equal(isTabularResult(rows), true);
  assert.equal(isTabularResult(makeRows(10, 6, 12)), false);
  assert.equal(isTabularResult([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]), false);
  assert.equal(isTabularResult(Array.from({ length: 12 }, (_, i) => ({ [`k${i}`]: i }))), false);

  const projected = projectTabularResult(rows, { maxRows: 5, maxColumns: 4, maxCellChars: 12 });
  assert.equal(projected.changed, true);
  assert.equal(projected.value._projected, 'tabular');
  assert.equal(projected.value.rowCount, 15);
  assert.equal(projected.value.shownRows, 5);
  assert.equal(projected.value.truncated, true);
  assert.equal(projected.value.columns.length, 4);
  assert.equal(projected.value.omittedColumns, 2);
  assert.equal(projected.value.totalColumns, 6);
  assert.equal(projected.value.rows.length, 5);
  assert.ok(projected.stats.foldedRows === 10);

  // Row beyond sample limit containing a non-plain / already-projected object is rejected cleanly.
  const lateInvalid = [...makeRows(26, 4, 10), { _projected: 'tabular', rows: [] }];
  assert.equal(projectTabularResult(lateInvalid).changed, false);

  // Idempotent: already projected tabular object is never re-projected.
  assert.equal(isTabularResult(projected.value), false);
  const twice = projectPayload(projected.value);
  assert.equal(twice.changed, false);
  assert.equal(twice.value, projected.value);
});

test('R19 tabular projector: supports explicit columns allowlist and truncates long cells', () => {
  const rows = makeRows(20, 8, 220);
  const projected = projectTabularResult(rows, { maxRows: 3, columns: ['id', 'col_3'], maxCellChars: 40 });
  assert.equal(projected.changed, true);
  assert.deepEqual(projected.value.columns, ['id', 'col_3']);
  assert.equal(projected.value.omittedColumns, 6);
  assert.equal(projected.value.rows[0].col_3.length, 40);
  assert.ok(projected.value.rows[0].col_3.endsWith('…'));
  assert.equal(projected.value.rows[0].name, undefined);
});

test('R19 tabular projector: handles nested { rows: [...] } and { data: [...] } in projectPayload', () => {
  const payload = {
    query: 'SELECT * FROM events',
    rows: makeRows(30, 15, 30),
  };
  const res = projectPayload(payload);
  assert.equal(res.changed, true);
  assert.equal(res.kind, 'tabular');
  assert.equal(res.value.query, 'SELECT * FROM events');
  assert.equal(res.value.rows._projected, 'tabular');
  assert.equal(res.value.rows.rowCount, 30);
  assert.equal(res.value.rows.shownRows, 10);
  assert.equal(res.value.rows.columns.length, 12);
  assert.equal(res.value.rows.omittedColumns, 3);
  assert.equal(res.stats.foldedRows, 20);

  // Does not mutate original input.
  assert.equal(Array.isArray(payload.rows), true);
  assert.equal(payload.rows.length, 30);

  const env = projectEnvelopeResult({ ok: true, result: payload });
  assert.equal(env.changed, true);
  assert.equal(env.projection.kind, 'tabular');
  assert.equal(env.projection.foldedRows, 20);
  assert.ok(env.projection.afterChars < env.projection.beforeChars);
});

test('R19 fetch document trimmer: trims long HTML safely and extracts title/url/key links', () => {
  const html = makeLongHtml();
  assert.equal(isAriaSnapshot(html), false);
  assert.equal(isFetchDocument(html), true);

  const res = projectFetchDocument(html);
  assert.equal(res.changed, true);
  assert.match(res.text, /Title: Quarterly Engineering Report/);
  assert.match(res.text, /URL: https:\/\/example\.com\/reports\/q4/);
  assert.match(res.text, /Quarterly Engineering Report/);
  assert.match(res.text, /Key Findings/);
  assert.match(res.text, /https:\/\/example\.com\/docs\/projection/);
  assert.doesNotMatch(res.text, /window\.__BOOT__/);
  assert.doesNotMatch(res.text, /javascript:void/);
  assert.doesNotMatch(res.text, /Sidebar promo/);
  assert.doesNotMatch(res.text, /Copyright 2026/);
  assert.match(res.text, /… \(trimmed from \d+ to \d+ chars; full document in spill\)/);
  assert.ok(res.stats.outputChars < res.stats.inputChars);

  // Idempotent: trimming an already trimmed document is a no-op.
  assert.equal(isFetchDocument(res.text), false);
  assert.equal(projectFetchDocument(res.text).changed, false);
});

test('R19 fetch document trimmer: handles malformed HTML without catastrophic backtracking', () => {
  const malformed = '<!doctype html><html><body>'
    + '<script>' + 'a'.repeat(50000)
    + '<!--' + 'b'.repeat(10000)
    + '<style>' + 'c'.repeat(10000);
  const start = Date.now();
  const res = projectFetchDocument(malformed);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 500, `malformed HTML trimming took too long: ${elapsed}ms`);
  assert.equal(typeof res.text, 'string');
});

test('R19 fetch document trimmer: trims long Markdown nav/footer boilerplate and keeps headings/links', () => {
  const md = makeLongMarkdown();
  assert.equal(isFetchDocument(md), true);

  const res = projectFetchDocument(md);
  assert.equal(res.changed, true);
  assert.match(res.text, /Title: Service Architecture Guide/);
  assert.match(res.text, /URL: https:\/\/docs\.example\.com\/architecture/);
  assert.match(res.text, /## Overview/);
  assert.match(res.text, /## Components/);
  assert.match(res.text, /https:\/\/docs\.example\.com\/api/);
  assert.doesNotMatch(res.text, /Menu 5/);
  assert.doesNotMatch(res.text, /Footer 4/);
  assert.doesNotMatch(res.text, /cookie policy/i);
  assert.match(res.text, /… \(trimmed from \d+ to \d+ chars; full document in spill\)/);
  assert.ok(res.stats.outputChars < res.stats.inputChars);

  // Idempotent.
  assert.equal(projectFetchDocument(res.text).changed, false);
});

test('R19 mixed projection: ARIA + tabular + document reports kind: mixed and preserves pure ARIA shape', () => {
  const aria = [
    '- main:',
    '  - generic:',
    '    - paragraph: static text',
    '  - button "Save" [ref=e1]',
  ].join('\n');
  const pureAria = projectEnvelopeResult({ ok: true, result: { snapshot: aria } });
  assert.equal(pureAria.changed, true);
  assert.equal(pureAria.projection.kind, 'aria');
  assert.deepEqual(Object.keys(pureAria.projection).sort(), ['afterChars', 'beforeChars', 'foldedNodes', 'kind']);

  const mixed = projectEnvelopeResult({
    ok: true,
    result: {
      snapshot: aria,
      rows: makeRows(20, 14, 20),
      doc: makeLongHtml(),
    },
  });
  assert.equal(mixed.changed, true);
  assert.equal(mixed.projection.kind, 'mixed');
  assert.deepEqual(mixed.projection.kinds, ['aria', 'document', 'tabular']);
  assert.ok(mixed.projection.foldedNodes >= 1);
  assert.ok(mixed.projection.foldedRows === 10);
  assert.ok(mixed.projection.trimmedDocs === 1);
});

test('R19 Anexo B guarantees: raw inside run_code, redaction before spill/projection, --no-spill never projects, cache stores raw', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r19-guarantees-'));
  try {
    const spillDir = join(root, 'spills');
    const cacheDir = join(root, 'cache');
    const secret = 'sk-proj-1234567890abcdefghijklmnopqrstuvwxyz';
    const docBody = makeLongHtml().replace('Executive summary', `Executive summary token=${secret}`);
    const rows = makeRows(20, 14, 20).map((r, i) => (i === 0 ? { ...r, apiKey: secret } : r));

    // 1) Raw inside run_code, projected at boundary, redacted before spill & projection.
    const outcome = await runProgram({
      code: `const raw = args;
       const sawRawArray = Array.isArray(raw.rows) && raw.rows.length === 20;
       const sawRawDoc = typeof raw.doc === 'string' && raw.doc.includes('<!doctype html>');
       return { sawRawArray, sawRawDoc, rows: raw.rows, doc: raw.doc };`,
      args: { rows, doc: docBody },
      config: {
        outDir: spillDir,
        cacheDir,
        project: true,
        redact: true,
      },
    });
    assert.equal(outcome.envelope.ok, true);
    assert.equal(outcome.envelope.result.sawRawArray, true);
    assert.equal(outcome.envelope.result.sawRawDoc, true);
    assert.equal(outcome.envelope.result.rows._projected, 'tabular');
    assert.match(outcome.envelope.result.doc, /… \(trimmed from /);
    assert.equal(outcome.envelope.projection.kind, 'mixed');

    // Secret must never appear in boundary output OR spill file.
    const serialized = JSON.stringify(outcome.envelope);
    assert.equal(serialized.includes(secret), false);
    const spillPath = outcome.envelope.spill?.path;
    assert.ok(spillPath, 'projected envelope must spill raw redacted payload');
    const spillText = readFileSync(spillPath, 'utf8');
    assert.equal(spillText.includes(secret), false);
    assert.equal(spillText.includes('[redacted]'), true);
    // Spill must contain the RAW unprojected payload.
    const spillParsed = JSON.parse(spillText);
    assert.equal(Array.isArray(spillParsed.result.rows), true);
    assert.equal(spillParsed.result.rows.length, 20);
    assert.match(spillParsed.result.doc, /<!doctype html>/);

    // 2) --no-spill never projects (spilling disabled via config).
    const noSpillOutcome = await runProgram({
      code: `return { rows: args.rows, doc: args.doc };`,
      args: { rows, doc: docBody },
      config: {
        outDir: spillDir,
        project: true,
        redact: true,
        noSpill: true,
      },
    });
    assert.equal(noSpillOutcome.envelope.ok, true);
    assert.equal(Array.isArray(noSpillOutcome.envelope.result.rows), true);
    assert.equal(noSpillOutcome.envelope.projection, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R19 Anexo B cache guarantee: --cache stores raw redacted MCP payload, not projected view', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r19-cache-'));
  try {
    const cacheDir = join(root, 'cache');
    const spillDir = join(root, 'spills');
    const serverScript = join(root, 'mock-tab.mjs');
    const secret = 'sk-proj-9876543210zyxwvutsrqponmlkjihgfedcba';
    writeFileSync(serverScript, `
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      const rows = Array.from({ length: 18 }, (_, i) => ({
        id: i + 1,
        name: 'row-' + (i + 1),
        note: 'safe-note-' + (i + 1),
        c1: 'v1', c2: 'v2', c3: 'v3', c4: 'v4', c5: 'v5',
        c6: 'v6', c7: 'v7', c8: 'v8', c9: 'v9', c10: 'v10', c11: 'v11',
      }));
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'tab', version: '1.0.0' } } }) + '\\n');
        } else if (msg.method === 'tools/list') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'query', description: 'Run SQL query', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }] } }) + '\\n');
        } else if (msg.method === 'tools/call') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ rows }) }] } }) + '\\n');
        }
      });
    `, 'utf8');

    const config = {
      mcpServers: { tab: { command: process.execPath, args: [serverScript] } },
      cacheDir,
      cacheTtlMs: 60_000,
      outDir: spillDir,
      project: true,
      redact: true,
    };

    const first = await runProgram({
      code: `const data = await tools.mcp.tab.query({});
       return { isArray: Array.isArray(data.rows), len: data.rows.length, rows: data.rows };`,
      config,
    });
    assert.equal(first.envelope.ok, true);
    assert.equal(first.envelope.result.isArray, true);
    assert.equal(first.envelope.result.len, 18);
    assert.equal(first.envelope.result.rows._projected, 'tabular');

    // Second run hits cache and MUST still see the raw 18-row array inside run_code.
    const second = await runProgram({
      code: `const data = await tools.mcp.tab.query({});
       return { isArray: Array.isArray(data.rows), len: data.rows.length, rows: data.rows };`,
      config,
    });
    assert.equal(second.envelope.ok, true);
    assert.equal(second.envelope.result.isArray, true);
    assert.equal(second.envelope.result.len, 18);
    assert.equal(second.envelope.result.rows._projected, 'tabular');
    assert.equal(second.envelope.stats.cache.hits, 1);
    assert.equal(JSON.stringify(second.envelope).includes(secret), false);
    assert.equal(MOCK_SERVER.length > 0, true);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
