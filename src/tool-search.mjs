// Zero-dependency lexical ranking for progressive tool discovery (search_tools).
// BM25F-lite over three fields per tool: name (strongest), parameter names, description.
// Kept free of MCP/transport concerns so it can be unit-tested with plain arrays.

export const SMALL_CATALOG_THRESHOLD = 20;
export const DEFAULT_SEARCH_LIMIT = 5;

const FIELDS = ['name', 'params', 'description'];
const BOOSTS = { name: 3, params: 2, description: 1 };
const K1 = 1.2;
const B = 0.75;
const PREFIX_WEIGHT = 0.6;

function normalizeToken(token) {
  if (token.length >= 4 && token.endsWith('ies')) {
    return `${token.slice(0, -3)}y`;
  }
  if (token.length >= 5 && /(?:ch|sh|ss|x|z)es$/.test(token)) {
    return token.slice(0, -2);
  }
  if (token.length >= 4 && token.endsWith('s') && !token.endsWith('ss')) {
    return token.slice(0, -1);
  }
  return token;
}

export function tokenize(text) {
  return String(text ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z](?:[a-rt-z]|[a-z]{2,}))/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2)
    .map(normalizeToken);
}

function compareBinary(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function docMatchesTerm(doc, term) {
  if (doc.set.has(term)) return true;
  for (const token of doc.set) {
    if (token.length > term.length && token.startsWith(term)) return true;
  }
  return false;
}

function buildDoc(entry) {
  // entry.params is a null-prototype map of parameter name -> type label (compactInputSchema).
  const rawParams = entry.params && typeof entry.params === 'object'
    ? Object.entries(entry.params).map(([key, label]) => `${key} ${label ?? ''}`).join(' ')
    : '';
  const fields = {
    name: tokenize(entry.name),
    params: tokenize(rawParams),
    description: tokenize(entry.description),
  };
  const set = new Set([...fields.name, ...fields.params, ...fields.description]);
  return { entry, fields, set };
}

function rankDocs(docs, terms) {
  const n = docs.length || 1;
  const avgLen = Object.create(null);
  for (const field of FIELDS) {
    avgLen[field] = Math.max(1, docs.reduce((sum, doc) => sum + doc.fields[field].length, 0) / n);
  }
  const idf = Object.create(null);
  for (const term of terms) {
    let df = 0;
    for (const doc of docs) if (docMatchesTerm(doc, term)) df += 1;
    idf[term] = df === 0 ? 0 : Math.log(1 + (n - df + 0.5) / (df + 0.5));
  }
  const scored = [];
  for (const doc of docs) {
    let score = 0;
    for (const term of terms) {
      if (idf[term] === 0) continue;
      let weight = 0;
      for (const field of FIELDS) {
        const tokens = doc.fields[field];
        let tf = 0;
        for (const token of tokens) {
          if (token === term) {
            tf += 1;
          } else if (token.length > term.length && token.startsWith(term)) {
            tf += PREFIX_WEIGHT * (term.length / token.length);
          }
        }
        if (tf > 0) weight += BOOSTS[field] * (tf / (1 - B + B * (tokens.length / avgLen[field])));
      }
      if (weight > 0) score += idf[term] * ((weight * (K1 + 1)) / (weight + K1));
    }
    if (score > 0) scored.push({ entry: doc.entry, score });
  }
  scored.sort((a, b) => b.score - a.score || compareBinary(a.entry.name, b.entry.name));
  return scored.map((hit) => hit.entry);
}

// Returns { total, smallCatalog, hits }. A catalog smaller than
// SMALL_CATALOG_THRESHOLD skips the ranking detour and returns every entry, so
// hosts never pay for three-step discovery on a handful of tools. An explicit
// limit still caps either path.
export function searchTools(entries, query, limit) {
  const total = entries.length;
  if (total === 0) return { total: 0, smallCatalog: false, hits: [] };
  const cap = limit === undefined ? null : limit;
  if (total < SMALL_CATALOG_THRESHOLD) {
    return { total, smallCatalog: true, hits: cap === null ? entries.slice() : entries.slice(0, cap) };
  }
  const terms = [...new Set(tokenize(query))];
  if (terms.length === 0) return { total, smallCatalog: false, hits: [] };
  const hits = rankDocs(entries.map(buildDoc), terms).slice(0, cap ?? DEFAULT_SEARCH_LIMIT);
  return { total, smallCatalog: false, hits };
}
