// Bench: BM25 spill.search vs literal spill.grep on a deterministic realistic spill (~60 KB).
// Measures top-5 relevance and context payload size. Measurement only: it always exits 0 and
// reports the verdict, while the regression (search beats grep) is pinned by the test suite.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSpillHelper } from '../src/executor.mjs';
import { writeSpillArtifact } from '../src/spill.mjs';

function buildLog() {
  const lines = [];
  const programs = ['build', 'gh-ci', 'mcp-batch'];
  const files = ['src/run.mjs', 'src/executor.mjs', 'src/mcp-client.mjs', 'test/codemode.test.mjs', 'src/stats.mjs'];
  const words = ['request', 'sandbox', 'worker', 'quota', 'spill', 'cache', 'audit', 'policy', 'schema', 'stdio', 'timeout', 'retry', 'connection', 'socket', 'handshake'];
  for (let i = 0; i < 900; i += 1) {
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
const approxTokens = (chars) => Math.round(chars / 4);

const dir = mkdtempSync(join(tmpdir(), 'cm-search-bench-'));
try {
  const query = 'connection retry timeout handshake';
  const text = buildLog();
  const spillText = JSON.stringify({ ok: true, result: text });
  const saved = writeSpillArtifact({ outDir: dir, isManagedTemp: false }, { label: 'bench-log', text: spillText });
  const helper = createSpillHelper({ outDir: dir, isManagedTemp: false });

  const grepStart = performance.now();
  const grepRes = helper.grep({ path: saved.path, pattern: query.split(' ').join('|'), maxMatches: 5, contextChars: 100 });
  const grepMs = performance.now() - grepStart;
  const grepPayload = JSON.stringify(grepRes);
  const grepTexts = grepRes.matches.map((m) => `${m.before ?? ''}${m.match ?? ''}${m.after ?? ''}`);
  const grepRelevant = grepTexts.slice(0, 5).filter(isRelevant).length;

  const searchStart = performance.now();
  const searchRes = helper.search(query, { path: saved.path, limit: 5 });
  const searchMs = performance.now() - searchStart;
  const searchPayload = JSON.stringify(searchRes);
  const searchRelevant = searchRes.matches.slice(0, 5).filter((m) => isRelevant(m.text)).length;

  const rows = [
    ['metric', 'spill.grep', 'spill.search'],
    ['spill bytes', String(Buffer.byteLength(spillText, 'utf8')), String(Buffer.byteLength(spillText, 'utf8'))],
    ['top-5 relevant (of 5)', String(grepRelevant), String(searchRelevant)],
    ['payload chars', String(grepPayload.length), String(searchPayload.length)],
    ['payload tokens ~', String(approxTokens(grepPayload.length)), String(approxTokens(searchPayload.length))],
    ['query ms', grepMs.toFixed(2), searchMs.toFixed(2)],
    ['total hits', String(grepRes.matches.length), String(searchRes.total)],
  ];
  const width = Math.max(...rows.map((r) => r[0].length));
  for (const [label, a, b] of rows) {
    console.log(`${label.padEnd(width)}  ${a.padStart(14)}  ${b.padStart(14)}`);
  }

  const wins = searchRelevant > grepRelevant
    && approxTokens(searchPayload.length) <= approxTokens(grepPayload.length);
  console.log(wins
    ? 'VERDICT: spill.search wins (more relevant top-5 with no more context tokens)'
    : 'VERDICT: no clear advantage; do not present spill.search as a token saving');
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
