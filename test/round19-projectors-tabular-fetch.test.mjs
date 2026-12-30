import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
import { redactText, shannonEntropy } from '../src/redact.mjs';
import { pruneSpillDir, resolveOutDirConfig, SpillSecurityError, writeSpillArtifact } from '../src/spill.mjs';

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

test('R19 S2 tabular detector rejects any late non-plain row consistently with projectTabularResult', () => {
  const rows = makeRows(25, 4, 12);
  assert.equal(isTabularResult(rows), true);
  assert.equal(projectTabularResult(rows).changed, true);

  const withNull = [...rows, null];
  assert.equal(isTabularResult(withNull), false);
  assert.equal(projectTabularResult(withNull).changed, false);
  assert.equal(projectTabularResult(withNull).value, withNull);

  const withProjected = [...rows, { _projected: 'tabular', rows: [] }];
  assert.equal(isTabularResult(withProjected), false);
  assert.equal(projectTabularResult(withProjected).changed, false);
});

test('R19 S3 fetch trimmer keeps href-less and duplicate anchor floods linear', () => {
  const hrefless = '<html><main>' + '<a>'.repeat(40000) + '</main></html>';
  const start = Date.now();
  const res = projectFetchDocument(hrefless);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 1500, `40,000 href-less anchors took ${elapsed}ms`);
  assert.equal(res.changed, true);
  assert.equal(res.stats.kind, 'html');
  assert.equal(res.stats.linksKept, 0);
  assert.ok(res.text.length <= 2500);

  const duplicates = '<html><main>' + '<a href="https://example.com/same">same</a>'.repeat(40000) + '</main></html>';
  const dupStart = Date.now();
  const dupRes = projectFetchDocument(duplicates);
  const dupElapsed = Date.now() - dupStart;
  assert.ok(dupElapsed < 1500, `40,000 duplicate anchors took ${dupElapsed}ms`);
  assert.equal(dupRes.changed, true);
  assert.equal(dupRes.stats.linksKept, 1);
  assert.match(dupRes.text, /same: https:\/\/example\.com\/same/);

  const body = '<p>Paragraph with enough deterministic text to keep the document long and avoid trimming away the link block entirely.</p>'.repeat(40);
  const withLinks = `<!doctype html><html><body><main><p>See <a href="https://example.com/a">Alpha</a> and <a href="https://example.com/b">Beta</a>.</p>${body}</main></body></html>`;
  const res2 = projectFetchDocument(withLinks);
  assert.equal(res2.changed, true);
  assert.equal(res2.stats.linksKept, 2);
  assert.match(res2.text, /Alpha: https:\/\/example\.com\/a/);
  assert.match(res2.text, /Beta: https:\/\/example\.com\/b/);
  assert.doesNotMatch(res2.text, /javascript:/);
});

test('R19 S4 fetch trimmer budgets maxOutputChars across header, links and body', () => {
  const html = makeLongHtml();
  const tiny = projectFetchDocument(html, { maxOutputChars: 100 });
  assert.equal(tiny.changed, true);
  assert.ok(tiny.text.length <= 100, `maxOutputChars: 100 returned ${tiny.text.length} chars`);
  assert.equal(tiny.stats.outputChars, tiny.text.length);
  const tinyMatch = /to (\d+) chars/.exec(tiny.text);
  assert.ok(tinyMatch, `expected trim footer in: ${tiny.text}`);
  assert.equal(Number(tinyMatch[1]), tiny.text.length);

  const longLinks = Array.from(
    { length: 15 },
    (_, i) => `<a href="https://example.com/${'p'.repeat(180)}-${i}">link ${i}</a>`,
  ).join(' ');
  const body = '<p>Paragraph with enough deterministic text to exercise body and link budgets.</p>'.repeat(45);
  const linksHeavy = `<!doctype html><html><head><title>Long Links</title><link rel="canonical" href="https://example.com/${'u'.repeat(400)}" /></head><body><main>${body}${longLinks}</main></body></html>`;
  const linksRes = projectFetchDocument(linksHeavy);
  assert.equal(linksRes.changed, true);
  assert.ok(linksRes.text.length <= 2500, `default maxOutputChars returned ${linksRes.text.length} chars`);
  assert.equal(linksRes.stats.outputChars, linksRes.text.length);
  assert.ok(linksRes.stats.linksKept > 0 && linksRes.stats.linksKept < 15);
  const linksMatch = /to (\d+) chars/.exec(linksRes.text);
  assert.ok(linksMatch);
  assert.equal(Number(linksMatch[1]), linksRes.text.length);

  const longUrl = `https://example.com/${'v'.repeat(900)}`;
  const headerHeavy = `<!doctype html><html><head><title>${'T'.repeat(190)}</title><link rel="canonical" href="${longUrl}" /></head><body><main>${body}</main></body></html>`;
  const headerRes = projectFetchDocument(headerHeavy, { maxOutputChars: 2500 });
  assert.equal(headerRes.changed, true);
  assert.ok(headerRes.text.length <= 2500, `long URL header returned ${headerRes.text.length} chars`);
  assert.equal(headerRes.stats.outputChars, headerRes.text.length);

  // Neighboring behavior: normal budgets still keep title, URL and key links.
  const normal = projectFetchDocument(html);
  assert.match(normal.text, /Title: Quarterly Engineering Report/);
  assert.match(normal.text, /URL: https:\/\/example\.com\/reports\/q4/);
  assert.match(normal.text, /Key links:/);
  assert.ok(normal.text.length <= 2500);
});

test('R19 S5 projected envelopes re-redact secrets joined by HTML conversion and honor custom patterns and redact:false', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r19-reredact-'));
  try {
    const secret = 'ghp_' + 'A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q7R8';
    const splitSecret = 'ghp_A1B2C3D4E5<span></span>F6G7H8I9J0K1L2M3N4O5P6Q7R8';
    const body = Array.from(
      { length: 45 },
      (_, i) => `<p>Paragraph ${i} with enough words to make a long documented report for projection checks and trimming behaviour.</p>`,
    ).join('');
    const html = `<!doctype html><html><head><title>Doc</title></head><body><main><p>See ${splitSecret} here.</p>${body}</main></body></html>`;

    const projected = await runProgram({
      code: `return { doc: args.doc };`,
      args: { doc: html },
      config: { project: true, redact: true, outDir: join(root, 'spills') },
    });
    assert.equal(projected.envelope.ok, true);
    assert.equal(projected.envelope.projection.kind, 'document');
    const serialized = JSON.stringify(projected.envelope);
    assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes('[redacted]'), true);
    assert.ok(projected.envelope.stats.redaction.count >= 1);

    const customSecret = 'Cust0mSecret_ABC123';
    const customHtml = `<!doctype html><html><head><title>Doc</title></head><body><main><p>See Cust0m<span></span>Secret_ABC123 here.</p>${body}</main></body></html>`;
    const custom = await runProgram({
      code: `return { doc: args.doc };`,
      args: { doc: customHtml },
      config: { project: true, redact: true, redactPatterns: ['Cust0mSecret_[A-Z0-9]+'], outDir: join(root, 'spills') },
    });
    assert.equal(custom.envelope.projection.kind, 'document');
    assert.equal(JSON.stringify(custom.envelope).includes(customSecret), false);
    assert.equal(JSON.stringify(custom.envelope).includes('[redacted]'), true);

    const unredacted = await runProgram({
      code: `return { doc: args.doc };`,
      args: { doc: html },
      config: { project: true, redact: false, outDir: join(root, 'spills') },
    });
    assert.equal(unredacted.envelope.projection.kind, 'document');
    assert.equal(JSON.stringify(unredacted.envelope).includes(secret), true);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R19 S6 cache never persists or serves a secret-bearing MCP response', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r19-cache-secret-'));
  try {
    const cacheDir = join(root, 'cache');
    const spillDir = join(root, 'spills');
    const serverScript = join(root, 'mock-secret.mjs');
    const secret = 'ghp_' + 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2';
    writeFileSync(serverScript, `
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      const secret = ${JSON.stringify(secret)};
      const rows = Array.from({ length: 18 }, (_, i) => ({
        id: i + 1,
        name: 'row-' + (i + 1),
        note: i === 0 ? 'bears secret ' + secret : 'safe-note-' + (i + 1),
        c1: 'v1', c2: 'v2', c3: 'v3', c4: 'v4', c5: 'v5',
        c6: 'v6', c7: 'v7', c8: 'v8', c9: 'v9', c10: 'v10', c11: 'v11',
      }));
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'secret', version: '1.0.0' } } }) + '\\n');
        } else if (msg.method === 'tools/list') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'secret_query', description: 'Secret-bearing query', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }] } }) + '\\n');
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
    const program = `const data = await tools.mcp.tab.secret_query({});
      return { isArray: Array.isArray(data.rows), len: data.rows.length, sawSecret: data.rows[0].note.includes(args.secret), rows: data.rows };`;

    const first = await runProgram({ code: program, args: { secret }, config });
    assert.equal(first.envelope.ok, true, JSON.stringify(first.envelope.error));
    assert.equal(first.envelope.result.isArray, true);
    assert.equal(first.envelope.result.len, 18);
    assert.equal(first.envelope.result.sawSecret, true);
    assert.equal(first.envelope.result.rows._projected, 'tabular');
    assert.equal(JSON.stringify(first.envelope).includes(secret), false);
    assert.equal((first.envelope.stats.cache?.hits ?? 0), 0);
    assert.ok((first.envelope.stats.cache?.misses ?? 0) >= 1);

    const cacheFiles = existsSync(cacheDir) ? readdirSync(cacheDir) : [];
    assert.deepEqual(cacheFiles, [], 'secret-bearing response must not be persisted in the cache');
    const spillFiles = existsSync(spillDir) ? readdirSync(spillDir) : [];
    for (const name of spillFiles) {
      if (!name.endsWith('.json')) continue;
      assert.equal(readFileSync(join(spillDir, name), 'utf8').includes(secret), false);
    }

    const second = await runProgram({ code: program, args: { secret }, config });
    assert.equal(second.envelope.ok, true, JSON.stringify(second.envelope.error));
    assert.equal(second.envelope.result.sawSecret, true);
    assert.equal(JSON.stringify(second.envelope).includes(secret), false);
    assert.equal((second.envelope.stats.cache?.hits ?? 0), 0, 'a secret-bearing response must never be served from cache');
    assert.ok((second.envelope.stats.cache?.misses ?? 0) >= 1);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R19 S8 spill raw symlink is rejected on write and never followed while pruning', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r19-raw-link-'));
  try {
    const outDir = join(root, 'spill');
    const outside = join(root, 'outside');
    mkdirSync(outDir, { recursive: true });
    mkdirSync(outside, { recursive: true });
    const rawLink = join(outDir, 'raw');
    symlinkSync(resolve(outside), rawLink, process.platform === 'win32' ? 'junction' : 'dir');
    const outConfig = resolveOutDirConfig({}, process.cwd(), outDir);

    assert.throws(
      () => writeSpillArtifact(outConfig, { label: 'escape', text: 'payload', rawText: 'raw data', rawExt: 'txt' }),
      (err) => err instanceof SpillSecurityError || /raw|symlink|outside/i.test(String(err?.message)),
    );
    assert.deepEqual(readdirSync(outside), []);
    assert.deepEqual(readdirSync(outDir).filter((name) => name.endsWith('.json')), []);

    const victimStem = 'save-victim-2026-01-01T00-00-00-000Z-1234-abcdef12';
    const keeperStem = 'save-keeper-2026-01-01T00-00-01-000Z-1234-abcdef13';
    writeFileSync(join(outDir, `${victimStem}.json`), '{}');
    writeFileSync(join(outDir, `${keeperStem}.json`), '{}');
    const outsideRaw = join(outside, `${victimStem}.txt`);
    writeFileSync(outsideRaw, 'outside sentinel');

    const pruned = pruneSpillDir(outConfig, {
      maxFiles: 1,
      ttlMs: 0,
      minAgeMs: 0,
      keepPath: join(outDir, `${keeperStem}.json`),
    });
    assert.equal(pruned.removed, 1);
    assert.equal(existsSync(join(outDir, `${victimStem}.json`)), false);
    assert.equal(existsSync(join(outDir, `${keeperStem}.json`)), true);
    assert.equal(existsSync(outsideRaw), true, 'pruning must not unlink through a raw symlink');
    assert.equal(readFileSync(outsideRaw, 'utf8'), 'outside sentinel');
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R19 S9 redaction rejects ambiguous slash tokens while preserving benign relative paths', () => {
  const token = 'Ab3Cd5Ef7Gh93/Ij1Kl4Mn6Op82/Qr2St0Uv5Wx9';
  assert.equal(token.length, 40);
  assert.ok(token.split('/').every((segment) => segment.length < 32));
  assert.ok(shannonEntropy(token) >= 5);
  assert.deepEqual(redactText(`value ${token} end`), { text: 'value [redacted] end', count: 1 });

  const benignPaths = [
    'development/examples/keycloak-idp/README.md',
    'packages/core/src/components/AuthProvider.tsx',
    'docs/api/v2/getting-started.md',
    'services/identity-provider/config/default-settings.yaml',
    'apps/web/src/features/user-profile/ProfileSettingsPage.test.tsx',
  ];
  for (const path of benignPaths) {
    const text = `changed file ${path} in PR #1161`;
    assert.deepEqual(redactText(text), { text, count: 0 }, `must preserve benign relative path ${path}`);
  }

  const secretSegment = 'X9k2Lp7Qm4Rn8Vz1Wc6Yb3Td5Hf0Jg2Ks4Mn6Pq8';
  const pathRes = redactText(`development/examples/${secretSegment}/README.md`);
  assert.equal(pathRes.text.includes(secretSegment), false);
  assert.ok(pathRes.text.includes('[redacted]'));
});
