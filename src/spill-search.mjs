// Pure-JS BM25 ranking over spill text (0 dependencies, deterministic, no network, no persistence).
// Extracted from the round-11g spike: BM25 top-5 vs spill.grep regex top-5 on a realistic spill
// (bench/spill-search-bench.mjs). The ranking is deterministic for a given text and query:
// score descending, then file offset ascending.

export const DEFAULT_SEARCH_LIMIT = 5;
export const MAX_SEARCH_LIMIT = 50;
// MCP read_spill({ mode: 'bm25' }) advertises its own contract and runs on the shared dispatcher
// thread, so its query work and match counts are bounded explicitly.
export const DEFAULT_READ_SPILL_BM25_MATCHES = 50;
export const MAX_READ_SPILL_BM25_MATCHES = 500;
export const MAX_BM25_QUERY_CHARS = 2048;
export const MAX_BM25_QUERY_TERMS = 32;
export const SEARCH_CHUNK_CHARS = 400;
export const SEARCH_SNIPPET_CHARS = 200;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
const TOKEN_RE = /[\p{L}\p{N}_]+/gu;
const SNIPPET_LEAD_CHARS = 60;

export function tokenizeSearchText(text) {
  return String(text).toLowerCase().match(TOKEN_RE) ?? [];
}

// Spill files are JSON envelopes, so most real output is a single physical line whose line
// breaks are the escaped two-character sequence `\n` inside string values. Chunk on physical
// newlines and on real newline escapes (an odd-length run of backslashes followed by `n`, so a
// literal `\\n` payload is not mistaken for a line break), keeping every offset an exact index
// into the raw file text.
function* iterateChunkSegments(text) {
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\n') {
      yield { start, end: i };
      start = i + 1;
      i += 1;
      continue;
    }
    if (ch === '\\') {
      let run = 0;
      while (text[i + run] === '\\') run += 1;
      if (run % 2 === 1 && text[i + run] === 'n') {
        const breakAt = i + run - 1;
        yield { start, end: breakAt };
        start = breakAt + 2;
        i = breakAt + 2;
        continue;
      }
      i += run;
      continue;
    }
    i += 1;
  }
  if (start <= text.length - 1) yield { start, end: text.length };
}

const isHighSurrogate = (code) => code >= 0xD800 && code <= 0xDBFF;
const isLowSurrogate = (code) => code >= 0xDC00 && code <= 0xDFFF;

// Keep UTF-16 surrogate pairs whole so returned snippets never carry unpaired surrogates.
function safeCutEnd(text, index) {
  if (index > 0 && index < text.length && isHighSurrogate(text.charCodeAt(index - 1))) return index - 1;
  return index;
}

function safeCutStart(text, index) {
  if (index > 0 && index < text.length && isLowSurrogate(text.charCodeAt(index))) return index - 1;
  return index;
}

function chunkSpillText(text) {
  const chunks = [];
  for (const { start, end } of iterateChunkSegments(String(text))) {
    const segment = text.slice(start, end);
    if (segment.trim().length === 0) continue;
    if (segment.length <= SEARCH_CHUNK_CHARS) {
      chunks.push({ text: segment, offset: start });
      continue;
    }
    let i = 0;
    while (i < segment.length) {
      let cut = Math.min(i + SEARCH_CHUNK_CHARS, segment.length);
      if (cut < segment.length) cut = safeCutEnd(segment, cut);
      if (cut <= i) cut = Math.min(i + SEARCH_CHUNK_CHARS, segment.length);
      const piece = segment.slice(i, cut);
      if (piece.trim().length > 0) chunks.push({ text: piece, offset: start + i });
      i = cut;
    }
  }
  return chunks;
}

function buildQueryRegExp(queryTerms) {
  const pattern = queryTerms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return new RegExp(pattern, 'iu');
}

// Snippet centered on the first query-term hit so a relevant term past the first 200 chars of a
// chunk still appears in the returned text; offset always indexes the returned snippet in the file.
function buildSnippet(chunk, queryRegExp) {
  const text = chunk.text;
  if (text.length <= SEARCH_SNIPPET_CHARS) return { text, offset: chunk.offset };
  // Case-insensitive regex finds the first hit on the ORIGINAL string so its index is a valid
  // UTF-16 offset even when toLowerCase() would change the string length (e.g. Turkish İ).
  const hit = queryRegExp.exec(text);
  const firstHit = hit ? hit.index : -1;
  const maxStart = text.length - SEARCH_SNIPPET_CHARS;
  let start = firstHit < 0 ? 0 : Math.max(0, Math.min(firstHit - SNIPPET_LEAD_CHARS, maxStart));
  if (start > 0) start = safeCutStart(text, start);
  let end = Math.min(start + SEARCH_SNIPPET_CHARS, text.length);
  if (end < text.length) end = safeCutEnd(text, end);
  return { text: text.slice(start, end), offset: chunk.offset + start };
}

export function searchSpillText(text, query, { limit = DEFAULT_SEARCH_LIMIT, offset = 0, maxLimit = MAX_SEARCH_LIMIT } = {}) {
  if (typeof query !== 'string' || query.trim().length === 0) {
    throw new TypeError('spill.search expects a non-empty string query');
  }
  if (!Number.isInteger(limit) || limit < 1) {
    throw new TypeError('spill.search expects a positive integer limit');
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new TypeError('spill.search expects a non-negative integer offset');
  }
  const cappedLimit = Math.min(limit, Number.isInteger(maxLimit) && maxLimit > 0 ? maxLimit : MAX_SEARCH_LIMIT);
  const queryTerms = [...new Set(tokenizeSearchText(query))];
  if (queryTerms.length === 0) {
    return { matches: [], total: 0, query };
  }
  const termSet = new Set(queryTerms);

  // Keep per-chunk state bounded to the query terms instead of every token: total length (dl)
  // plus the term-frequency map only for terms that can score.
  const docs = [];
  let totalLength = 0;
  for (const chunk of chunkSpillText(text)) {
    let dl = 0;
    const tf = new Map();
    for (const token of tokenizeSearchText(chunk.text)) {
      dl += 1;
      if (termSet.has(token)) tf.set(token, (tf.get(token) ?? 0) + 1);
    }
    if (dl === 0) continue;
    docs.push({ text: chunk.text, offset: chunk.offset, dl, tf });
    totalLength += dl;
  }
  const N = docs.length;
  if (N === 0) return { matches: [], total: 0, query };
  const avgdl = totalLength / N || 1;

  const df = new Map();
  for (const term of queryTerms) {
    let count = 0;
    for (const doc of docs) {
      if (doc.tf.has(term)) count += 1;
    }
    df.set(term, count);
  }

  const ranked = [];
  for (const doc of docs) {
    if (doc.tf.size === 0) continue;
    let score = 0;
    for (const term of queryTerms) {
      const f = doc.tf.get(term) ?? 0;
      if (f === 0) continue;
      const n = df.get(term) ?? 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      score += idf * ((f * (BM25_K1 + 1)) / (f + BM25_K1 * (1 - BM25_B + BM25_B * (doc.dl / avgdl))));
    }
    if (score > 0) ranked.push({ offset: doc.offset, text: doc.text, score });
  }
  ranked.sort((a, b) => (b.score - a.score) || (a.offset - b.offset));

  const queryRegExp = buildQueryRegExp(queryTerms);
  const matches = ranked.slice(offset, offset + cappedLimit).map((entry, i) => {
    const snippet = buildSnippet(entry, queryRegExp);
    return {
      index: offset + i,
      score: Math.round(entry.score * 10000) / 10000,
      text: snippet.text,
      offset: snippet.offset,
    };
  });
  return { matches, total: ranked.length, query };
}
