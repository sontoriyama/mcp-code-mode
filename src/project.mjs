// Zero-dependency MCP payload projectors (Escalón 0 v2.34.0 + Escalón 2 Bloque 4):
//   - ARIA / Playwright snapshot projector
//   - Tabular / SQL result projector (homogeneous arrays of objects)
//   - Fetch / Firecrawl document trimmer (long HTML / Markdown documents)
//
// Contract (Anexo B, inviolable):
//   1. Inside run_code, `tools.mcp.*` always returns the raw payload. Projection runs
//      only at the LLM-facing boundary (the serialized envelope's `result`) or via the
//      explicit `projectResponse(...)` opt-in. Programs never see projected values.
//   2. Redaction `[redacted]` runs BEFORE projection and BEFORE the raw payload is
//      written to the spill; nothing here can copy an unredacted secret.
//   3. `--cache` stores the raw redacted payload, never a projected view.
//
// What it keeps from a Playwright ARIA snapshot: every interactive node (role, name,
// ref, states), dialog/alert containers, error-looking text, and the ancestor chain of
// anything kept (so the tree stays readable). What it collapses: static, non-interactive
// branches (generic wrappers, paragraphs, headings, decorative images) into a single
// `… (N static nodes folded)` marker per branch.

const ARIA_ROLES = new Set([
  'alert', 'alertdialog', 'application', 'article', 'banner', 'blockquote', 'button',
  'caption', 'cell', 'checkbox', 'code', 'columnheader', 'combobox', 'complementary',
  'contentinfo', 'definition', 'deletion', 'dialog', 'document', 'emphasis', 'feed',
  'figure', 'form', 'generic', 'grid', 'gridcell', 'group', 'heading', 'img',
  'insertion', 'link', 'list', 'listbox', 'listitem', 'log', 'main', 'marquee',
  'math', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'meter',
  'navigation', 'none', 'note', 'option', 'paragraph', 'presentation', 'progressbar',
  'radio', 'radiogroup', 'region', 'row', 'rowgroup', 'rowheader', 'scrollbar',
  'search', 'searchbox', 'separator', 'slider', 'spinbutton', 'status', 'strong',
  'subscript', 'superscript', 'switch', 'tab', 'table', 'tablist', 'tabpanel',
  'term', 'text', 'textbox', 'time', 'timer', 'toolbar', 'tooltip', 'tree', 'treegrid',
  'treeitem',
]);

const INTERACTIVE_ROLES = new Set([
  'button', 'checkbox', 'combobox', 'link', 'listbox', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'option', 'radio', 'scrollbar', 'searchbox', 'slider', 'spinbutton',
  'switch', 'tab', 'textbox', 'treeitem',
]);

const STATE_PATTERN = /\[(?:checked|expanded|pressed|disabled|selected|active|focused|invalid|required|readonly|open|modal)(?:=[^\]]*)?\]/;
const ERROR_PATTERN = /\b(?:error|exception|failed|failure|invalid|unauthori[sz]ed|forbidden|denied|not found|timeout)\b/i;
const NODE_LINE = /^(\s*)- ([a-z][a-z0-9-]*)(.*)$/;
const FOLD_MARKER = /^\s*… \(\d+ static nodes? folded\)\s*$/;

function parseNodeLine(line) {
  const match = NODE_LINE.exec(line);
  if (!match) return null;
  const [, indent, role, rest] = match;
  if (!ARIA_ROLES.has(role)) return null;
  return {
    indent: indent.length,
    role,
    rest,
    hasRef: /\[ref=[^\]]+\]/.test(rest),
    hasState: STATE_PATTERN.test(rest),
    hasError: ERROR_PATTERN.test(rest),
    name: (/"([^"]*)"/.exec(rest) ?? [])[1] ?? '',
  };
}

/**
 * True when `text` looks like a Playwright ARIA snapshot tree rather than prose or
 * a markdown bullet list: it needs at least two ARIA role nodes and a snapshot-only
 * signal (`[ref=...]`, `[level=...]`, an interactive role, or a nested tree).
 */
export function isAriaSnapshot(text) {
  if (typeof text !== 'string' || text.length < 8) return false;
  const lines = text.split(/\r?\n/);
  if (lines.length < 2) return false;
  let nodes = 0;
  let strong = false;
  let nested = false;
  for (const line of lines) {
    if (FOLD_MARKER.test(line)) continue;
    const node = parseNodeLine(line);
    if (!node) continue;
    nodes += 1;
    if (node.indent > 0) nested = true;
    if (node.hasRef || /\[level=/.test(node.rest) || INTERACTIVE_ROLES.has(node.role)) strong = true;
  }
  return nodes >= 2 && strong && nested;
}

function ownKept(node) {
  if (INTERACTIVE_ROLES.has(node.role)) return true;
  if (node.role === 'dialog' || node.role === 'alertdialog' || node.role === 'alert' || node.role === 'status') return true;
  if (node.hasRef || node.hasState) return true;
  if (node.hasError || ERROR_PATTERN.test(node.name)) return true;
  return false;
}

const BLOCK_SCALAR_END = /:\s*[|>][+-]?\d*\s*$/;

/**
 * Projects a Playwright ARIA snapshot string: keeps role/name/ref/states/errors and
 * collapses static non-interactive branches into `… (N static nodes folded)` markers.
 * Pure and idempotent: projecting an already projected snapshot is a no-op.
 * @returns {{ text: string, changed: boolean, stats: { inputChars: number, outputChars: number, inputLines: number, outputLines: number, foldedNodes: number } }}
 */
export function projectAriaSnapshot(text, options = {}) {
  const input = String(text ?? '');
  const lines = input.split('\n');
  const entries = [];
  const stack = [];
  const roots = [];
  let nodesDropped = 0;
  let activeScalar = null;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (activeScalar) {
      if (line.trim() === '') {
        activeScalar.lastLineIndex = i;
        entries.push({ kind: 'continuation', owner: activeScalar, raw: line, index: i });
        continue;
      }
      const lineIndent = line.length - line.trimStart().length;
      if (lineIndent > activeScalar.indent) {
        activeScalar.lastLineIndex = i;
        if (ERROR_PATTERN.test(line)) {
          activeScalar.hasError = true;
          activeScalar.kept = true;
        }
        entries.push({ kind: 'continuation', owner: activeScalar, raw: line, index: i });
        continue;
      }
      activeScalar = null;
    }
    if (FOLD_MARKER.test(line)) {
      entries.push({ kind: 'meta', raw: line, index: i });
      continue;
    }
    if (line.trim() === '') {
      entries.push({ kind: 'empty', raw: line, index: i });
      continue;
    }
    const parsed = parseNodeLine(line);
    if (!parsed) {
      entries.push({ kind: 'meta', raw: line, index: i });
      continue;
    }
    while (stack.length > 0 && stack[stack.length - 1].indent >= parsed.indent) stack.pop();
    const parent = stack.length > 0 ? stack[stack.length - 1] : null;
    const node = {
      kind: 'node',
      raw: line,
      index: i,
      lastLineIndex: i,
      ...parsed,
      parent,
      children: [],
      kept: ownKept(parsed),
      counted: false,
    };
    if (parent) parent.children.push(node);
    else roots.push(node);
    stack.push(node);
    entries.push(node);
    if (BLOCK_SCALAR_END.test(parsed.rest)) activeScalar = node;
  }

  const markKeptUp = (node) => {
    let kept = node.kept;
    for (const child of node.children) {
      if (markKeptUp(child)) kept = true;
    }
    node.kept = kept;
    return kept;
  };
  for (const root of roots) markKeptUp(root);

  const countNodes = (node) => {
    if (node.counted) return node.nodeCount;
    node.counted = true;
    let total = 1;
    let end = Math.max(node.index, node.lastLineIndex) + 1;
    for (const child of node.children) {
      total += countNodes(child);
      end = Math.max(end, child.endIndex);
    }
    node.nodeCount = total;
    node.endIndex = end;
    return total;
  };
  for (const root of roots) countNodes(root);

  const out = [];
  let skipUntilIndex = -1;
  for (const entry of entries) {
    if (entry.index < skipUntilIndex) continue;
    if (entry.kind === 'empty') continue; // snapshots are pure indentation trees
    if (entry.kind === 'continuation') {
      if (entry.owner.kept) out.push(entry.raw);
      continue;
    }
    if (entry.kind === 'meta') {
      out.push(entry.raw);
      continue;
    }
    if (entry.kept) {
      out.push(entry.raw);
      continue;
    }
    if (entry.parent === null || entry.parent.kept) {
      // Top of a dropped branch: one marker replaces the whole static subtree.
      const total = entry.nodeCount;
      nodesDropped += total;
      out.push(`${' '.repeat(entry.indent)}… (${total} static ${total === 1 ? 'node' : 'nodes'} folded)`);
      skipUntilIndex = Math.max(skipUntilIndex, entry.endIndex);
    }
  }

  const projected = out.join('\n');
  return {
    text: projected,
    changed: projected !== input,
    stats: {
      inputChars: input.length,
      outputChars: projected.length,
      inputLines: lines.length,
      outputLines: out.length,
      foldedNodes: nodesDropped,
    },
  };
}

// ---------------------------------------------------------------------------
// Tabular / SQL result projector (zero deps, idempotent)
// ---------------------------------------------------------------------------

const DEFAULT_TABULAR_MAX_ROWS = 10;
const DEFAULT_TABULAR_MAX_COLUMNS = 12;
const DEFAULT_TABULAR_MAX_CELL_CHARS = 160;
const TABULAR_SAMPLE_LIMIT = 25;

function isPlainRow(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value._projected === 'tabular') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function safeJsonLength(value) {
  try {
    return (JSON.stringify(value) ?? '').length;
  } catch {
    return 0;
  }
}

/**
 * True when `value` is a homogeneous array of plain objects exceeding `maxRows`.
 * Already-projected `{ _projected: 'tabular', ... }` objects return `false`.
 */
export function isTabularResult(value, options = {}) {
  if (!Array.isArray(value)) return false;
  const maxRows = Number.isInteger(options.maxRows) && options.maxRows > 0
    ? options.maxRows
    : DEFAULT_TABULAR_MAX_ROWS;
  if (value.length <= maxRows) return false;
  // Every row must be an eligible plain object, not just the sampled prefix, so
  // isTabularResult and projectTabularResult agree on the same input.
  for (let i = 0; i < value.length; i += 1) {
    if (!isPlainRow(value[i])) return false;
  }
  const sampleCount = Math.min(value.length, TABULAR_SAMPLE_LIMIT);
  const keyFreq = new Map();
  let totalKeys = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const row = value[i];
    const keys = Object.keys(row);
    if (keys.length === 0) return false;
    totalKeys += keys.length;
    for (const k of keys) {
      keyFreq.set(k, (keyFreq.get(k) ?? 0) + 1);
    }
  }
  const unionSize = keyFreq.size;
  if (unionSize === 0) return false;
  const avgKeys = totalKeys / sampleCount;
  // Require strong structural overlap so heterogeneous object arrays stay untouched.
  const overlapRatio = avgKeys / unionSize;
  let sharedColumns = 0;
  for (const count of keyFreq.values()) {
    if (count >= Math.ceil(sampleCount * 0.5)) sharedColumns += 1;
  }
  return sharedColumns >= 1 && overlapRatio >= 0.5;
}

function truncateCell(value, maxCellChars) {
  if (typeof value !== 'string' || value.length <= maxCellChars) return value;
  if (maxCellChars <= 1) return '…';
  return `${value.slice(0, maxCellChars - 1)}…`;
}

/**
 * Projects a homogeneous array of SQL/tabular rows into a bounded summary object.
 * Keeps `rowCount`, `shownRows`, `truncated`, `columns`, optional `omittedColumns`/`totalColumns`,
 * and up to `maxRows` rows with cell strings truncated at `maxCellChars`.
 */
export function projectTabularResult(rows, options = {}) {
  const maxRows = Number.isInteger(options.maxRows) && options.maxRows > 0
    ? options.maxRows
    : DEFAULT_TABULAR_MAX_ROWS;
  const maxColumns = Number.isInteger(options.maxColumns) && options.maxColumns > 0
    ? options.maxColumns
    : DEFAULT_TABULAR_MAX_COLUMNS;
  const maxCellChars = Number.isInteger(options.maxCellChars) && options.maxCellChars > 0
    ? options.maxCellChars
    : DEFAULT_TABULAR_MAX_CELL_CHARS;

  const inputChars = safeJsonLength(rows);
  if (!isTabularResult(rows, { maxRows })) {
    return {
      value: rows,
      changed: false,
      stats: {
        inputChars,
        outputChars: inputChars,
        rowCount: Array.isArray(rows) ? rows.length : 0,
        shownRows: Array.isArray(rows) ? rows.length : 0,
        foldedRows: 0,
        columns: 0,
        omittedColumns: 0,
      },
    };
  }

  const allColumns = [];
  const seenCols = new Set();
  for (const row of rows) {
    if (!isPlainRow(row)) {
      return {
        value: rows,
        changed: false,
        stats: {
          inputChars,
          outputChars: inputChars,
          rowCount: rows.length,
          shownRows: rows.length,
          foldedRows: 0,
          columns: 0,
          omittedColumns: 0,
        },
      };
    }
    for (const key of Object.keys(row)) {
      if (!seenCols.has(key)) {
        seenCols.add(key);
        allColumns.push(key);
      }
    }
  }

  const explicitCols = Array.isArray(options.columns)
    ? options.columns.filter((c) => typeof c === 'string' && c.length > 0)
    : null;
  const projectedColumns = explicitCols && explicitCols.length > 0
    ? explicitCols
    : allColumns.slice(0, maxColumns);
  const projectedColSet = new Set(projectedColumns);
  const omittedColumns = allColumns.reduce((acc, col) => (projectedColSet.has(col) ? acc : acc + 1), 0);

  const shownSlice = rows.slice(0, maxRows);
  const projectedRows = shownSlice.map((row) => {
    const out = {};
    for (const col of projectedColumns) {
      if (Object.hasOwn(row, col)) {
        out[col] = truncateCell(row[col], maxCellChars);
      }
    }
    return out;
  });

  const projectedObj = {
    _projected: 'tabular',
    rowCount: rows.length,
    shownRows: projectedRows.length,
    truncated: projectedRows.length < rows.length,
    columns: projectedColumns,
    ...(omittedColumns > 0 ? { omittedColumns, totalColumns: allColumns.length } : {}),
    rows: projectedRows,
  };

  const outputChars = safeJsonLength(projectedObj);
  if (outputChars >= inputChars && !(explicitCols && explicitCols.length > 0)) {
    return {
      value: rows,
      changed: false,
      stats: {
        inputChars,
        outputChars: inputChars,
        rowCount: rows.length,
        shownRows: rows.length,
        foldedRows: 0,
        columns: allColumns.length,
        omittedColumns: 0,
      },
    };
  }

  return {
    value: projectedObj,
    changed: true,
    stats: {
      inputChars,
      outputChars,
      rowCount: rows.length,
      shownRows: projectedRows.length,
      foldedRows: rows.length - projectedRows.length,
      columns: projectedColumns.length,
      omittedColumns,
    },
  };
}

// ---------------------------------------------------------------------------
// Fetch / Firecrawl document trimmer (linear-time scanning, zero ReDoS)
// ---------------------------------------------------------------------------

const DEFAULT_DOC_MIN_CHARS = 4000;
const DEFAULT_DOC_MAX_OUTPUT_CHARS = 2500;
const DEFAULT_DOC_MAX_LINKS = 15;
const TRIM_MARKER_RE = /\n… \(trimmed from \d+ to \d+ chars; full document in spill\)\s*$/;
const HTML_SIGNAL_RE = /(?:<!doctype\s+html|<html\b|<nav\b|<footer\b|<main\b|<article\b|<h[1-3]\b)/i;
const MD_HEADING_RE = /^#{1,6}\s+\S/gm;
const MD_LINK_LIST_LINE_RE = /^\s*(?:[-*+]|\d+\.)\s+\[[^\]]+\]\([^)]+\)\s*$/;
const MD_BOILERPLATE_RE = /(?:all rights reserved|cookie policy|accept our cookie|privacy policy|terms of service|subscribe to our newsletter|^copyright\s+\d{4}\b)/i;
const STRIPPED_HTML_TAGS = ['script', 'style', 'noscript', 'svg', 'nav', 'footer', 'aside'];
const BLOCK_HTML_TAGS = new Set(['br', 'p', 'div', 'section', 'article', 'main', 'header', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'tr', 'blockquote', 'pre', 'hr']);

function isSafeLinkUrl(url) {
  if (!url) return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith('#')) return false;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('javascript:') || lower.startsWith('mailto:') || lower.startsWith('data:')) return false;
  return true;
}

function stripHtmlCommentsLinear(input) {
  let out = '';
  let pos = 0;
  while (pos < input.length) {
    const start = input.indexOf('<!--', pos);
    if (start === -1) {
      out += input.slice(pos);
      break;
    }
    out += input.slice(pos, start);
    const end = input.indexOf('-->', start + 4);
    if (end === -1) break;
    pos = end + 3;
  }
  return out;
}

function stripHtmlTagBlockLinear(input, tagName) {
  const lower = input.toLowerCase();
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}`;
  let out = '';
  let pos = 0;
  while (pos < input.length) {
    const start = lower.indexOf(openToken, pos);
    if (start === -1) {
      out += input.slice(pos);
      break;
    }
    const nextChar = lower[start + openToken.length] ?? '';
    if (nextChar !== '' && nextChar !== '>' && nextChar !== '/' && !/\s/.test(nextChar)) {
      out += input.slice(pos, start + openToken.length);
      pos = start + openToken.length;
      continue;
    }
    out += input.slice(pos, start);
    const openEnd = input.indexOf('>', start + openToken.length);
    if (openEnd === -1) break;
    if (input[openEnd - 1] === '/') {
      pos = openEnd + 1;
      continue;
    }
    const closeStart = lower.indexOf(closeToken, openEnd + 1);
    if (closeStart === -1) break;
    const closeEnd = input.indexOf('>', closeStart + closeToken.length);
    if (closeEnd === -1) break;
    pos = closeEnd + 1;
  }
  return out;
}

function decodeBasicEntities(text) {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function extractAttr(tagSlice, attrName) {
  const lower = tagSlice.toLowerCase();
  const needle = `${attrName.toLowerCase()}=`;
  let pos = 0;
  while (pos < lower.length) {
    const idx = lower.indexOf(needle, pos);
    if (idx === -1) return null;
    const prev = idx > 0 ? lower[idx - 1] : ' ';
    if (!/\s/.test(prev) && prev !== '<') {
      pos = idx + needle.length;
      continue;
    }
    let vStart = idx + needle.length;
    while (vStart < tagSlice.length && /\s/.test(tagSlice[vStart])) vStart += 1;
    const quote = tagSlice[vStart];
    if (quote === '"' || quote === "'") {
      const vEnd = tagSlice.indexOf(quote, vStart + 1);
      return vEnd === -1 ? null : tagSlice.slice(vStart + 1, vEnd).trim();
    }
    let vEnd = vStart;
    while (vEnd < tagSlice.length && !/[\s>]/.test(tagSlice[vEnd])) vEnd += 1;
    return tagSlice.slice(vStart, vEnd).trim();
  }
  return null;
}

function stripHtmlTagsLinear(input) {
  const out = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch !== '<') {
      out.push(ch);
      i += 1;
      continue;
    }
    const close = input.indexOf('>', i + 1);
    if (close === -1) break;
    const rawTag = input.slice(i + 1, close).trim();
    const isClosing = rawTag.startsWith('/');
    const namePart = isClosing ? rawTag.slice(1).trim() : rawTag;
    let nameEnd = 0;
    while (nameEnd < namePart.length && /[a-zA-Z0-9-]/.test(namePart[nameEnd])) nameEnd += 1;
    const tagName = namePart.slice(0, nameEnd).toLowerCase();
    if (BLOCK_HTML_TAGS.has(tagName)) out.push('\n');
    i = close + 1;
  }
  return decodeBasicEntities(out.join(''));
}

function extractHtmlTitle(html) {
  const lower = html.toLowerCase();
  for (const tag of ['title', 'h1']) {
    const start = lower.indexOf(`<${tag}`);
    if (start === -1) continue;
    const openEnd = html.indexOf('>', start + tag.length + 1);
    if (openEnd === -1) continue;
    const close = lower.indexOf(`</${tag}`, openEnd + 1);
    if (close === -1) continue;
    const text = stripHtmlTagsLinear(html.slice(openEnd + 1, close)).replace(/\s+/g, ' ').trim();
    if (text) return text.slice(0, 200);
  }
  return null;
}

function extractHtmlUrl(html) {
  const lower = html.toLowerCase();
  let pos = 0;
  while (pos < lower.length) {
    const idx = lower.indexOf('<link', pos);
    if (idx === -1) break;
    const end = html.indexOf('>', idx + 5);
    if (end === -1) break;
    const slice = html.slice(idx, end + 1);
    const rel = extractAttr(slice, 'rel');
    if (rel && rel.toLowerCase() === 'canonical') {
      const href = extractAttr(slice, 'href');
      if (href && isSafeLinkUrl(href)) return href;
    }
    pos = end + 1;
  }
  pos = 0;
  while (pos < lower.length) {
    const idx = lower.indexOf('<meta', pos);
    if (idx === -1) break;
    const end = html.indexOf('>', idx + 5);
    if (end === -1) break;
    const slice = html.slice(idx, end + 1);
    const prop = extractAttr(slice, 'property');
    if (prop && prop.toLowerCase() === 'og:url') {
      const content = extractAttr(slice, 'content');
      if (content && isSafeLinkUrl(content)) return content;
    }
    pos = end + 1;
  }
  return null;
}

function extractHtmlLinks(html, maxLinks) {
  const lower = html.toLowerCase();
  const seen = new Set();
  const links = [];
  let pos = 0;
  let closingsExhausted = false;
  while (pos < lower.length && links.length < maxLinks) {
    const start = lower.indexOf('<a', pos);
    if (start === -1) break;
    const nextChar = lower[start + 2] ?? '';
    if (nextChar !== '>' && !/\s/.test(nextChar)) {
      pos = start + 2;
      continue;
    }
    const openEnd = html.indexOf('>', start + 2);
    if (openEnd === -1) break;
    const href = extractAttr(html.slice(start, openEnd + 1), 'href');
    // Reject unusable or duplicate links before scanning for the closing tag: a
    // document full of href-less `<a>` tags must stay linear, not O(n^2).
    if (!href || !isSafeLinkUrl(href) || seen.has(href)) {
      pos = openEnd + 1;
      continue;
    }
    let close = -1;
    if (!closingsExhausted) {
      close = lower.indexOf('</a>', openEnd + 1);
      if (close === -1) closingsExhausted = true;
    }
    const labelRaw = close === -1 ? '' : html.slice(openEnd + 1, close);
    pos = close === -1 ? openEnd + 1 : close + 4;
    seen.add(href);
    const label = stripHtmlTagsLinear(labelRaw).replace(/\s+/g, ' ').trim().slice(0, 80);
    links.push(label ? `${label}: ${href}` : href);
  }
  return links;
}

function hasConsecutiveMdLinkList(lines, minRun = 4) {
  let run = 0;
  for (const line of lines) {
    if (MD_LINK_LIST_LINE_RE.test(line)) {
      run += 1;
      if (run >= minRun) return true;
    } else if (line.trim() !== '') {
      run = 0;
    }
  }
  return false;
}

function isHtmlLikeDocument(text, minChars) {
  return text.length >= minChars && HTML_SIGNAL_RE.test(text);
}

function isMarkdownLikeDocument(text, minChars) {
  if (text.length < minChars) return false;
  MD_HEADING_RE.lastIndex = 0;
  const headings = text.match(MD_HEADING_RE);
  if (headings && headings.length >= 2) return true;
  return hasConsecutiveMdLinkList(text.split(/\r?\n/), 4);
}

/**
 * True when `text` looks like a long fetched HTML or Markdown document suitable for trimming.
 * Excludes ARIA snapshots and already-trimmed documents.
 */
export function isFetchDocument(text, options = {}) {
  if (typeof text !== 'string') return false;
  const minChars = Number.isInteger(options.minDocumentChars) && options.minDocumentChars > 0
    ? options.minDocumentChars
    : DEFAULT_DOC_MIN_CHARS;
  if (text.length < minChars) return false;
  if (TRIM_MARKER_RE.test(text)) return false;
  if (isAriaSnapshot(text)) return false;
  return isHtmlLikeDocument(text, minChars) || isMarkdownLikeDocument(text, minChars);
}

function extractMarkdownLinks(text, maxLinks) {
  const seen = new Set();
  const links = [];
  let pos = 0;
  while (pos < text.length && links.length < maxLinks) {
    const open = text.indexOf('[', pos);
    if (open === -1) break;
    const mid = text.indexOf('](', open + 1);
    if (mid === -1) break;
    const close = text.indexOf(')', mid + 2);
    if (close === -1) break;
    const label = text.slice(open + 1, mid).replace(/\s+/g, ' ').trim().slice(0, 80);
    const url = text.slice(mid + 2, close).trim();
    pos = close + 1;
    if (!url || !isSafeLinkUrl(url) || seen.has(url) || label.includes('\n')) continue;
    seen.add(url);
    links.push(label ? `${label}: ${url}` : url);
  }
  return links;
}

function normalizeTrimmedLines(text) {
  const rawLines = text.split(/\r?\n/);
  const out = [];
  let blankRun = 0;
  for (const line of rawLines) {
    const clean = line.replace(/[ \t]+/g, ' ').trim();
    if (!clean) {
      blankRun += 1;
      if (blankRun <= 1 && out.length > 0) out.push('');
      continue;
    }
    blankRun = 0;
    out.push(clean);
  }
  return out;
}

function trimMarkdownLines(rawLines) {
  let title = null;
  let url = null;
  const kept = [];
  const discardedLinkLines = [];
  let i = 0;
  while (i < rawLines.length) {
    const line = rawLines[i];
    if (!title && /^#\s+(.+)$/.test(line)) {
      title = line.replace(/^#\s+/, '').trim().slice(0, 200);
    }
    if (!url) {
      const urlMatch = /^URL:\s*(https?:\/\/\S+)/i.exec(line);
      if (urlMatch) url = urlMatch[1];
    }
    if (MD_LINK_LIST_LINE_RE.test(line)) {
      let end = i;
      while (end < rawLines.length && MD_LINK_LIST_LINE_RE.test(rawLines[end])) end += 1;
      if (end - i >= 4) {
        for (let j = i; j < end; j += 1) {
          if (!MD_BOILERPLATE_RE.test(rawLines[j])) {
            discardedLinkLines.push(rawLines[j]);
          }
        }
        i = end;
        continue;
      }
    }
    if (MD_BOILERPLATE_RE.test(line)) {
      i += 1;
      continue;
    }
    kept.push(line);
    i += 1;
  }
  return { title, url, content: normalizeTrimmedLines(kept.join('\n')).join('\n'), discardedLinkLines };
}

/**
 * Deterministically trims a long HTML or Markdown document, preserving title, URL,
 * lead headings/sections, and deduplicated key links while keeping the raw document in spill.
 * Pure, linear-time, and idempotent.
 */
export function projectFetchDocument(text, options = {}) {
  const input = String(text ?? '');
  const inputChars = input.length;
  const minChars = Number.isInteger(options.minDocumentChars) && options.minDocumentChars > 0
    ? options.minDocumentChars
    : DEFAULT_DOC_MIN_CHARS;
  const maxOutputChars = Number.isInteger(options.maxOutputChars) && options.maxOutputChars > 0
    ? options.maxOutputChars
    : DEFAULT_DOC_MAX_OUTPUT_CHARS;
  const maxLinks = Number.isInteger(options.maxLinks) && options.maxLinks > 0
    ? options.maxLinks
    : DEFAULT_DOC_MAX_LINKS;

  if (!isFetchDocument(input, { minDocumentChars: minChars })) {
    return {
      text: input,
      changed: false,
      stats: { inputChars, outputChars: inputChars, kind: null, linksKept: 0 },
    };
  }

  let title = null;
  let url = null;
  let content = '';
  let links = [];
  const docKind = isHtmlLikeDocument(input, minChars) ? 'html' : 'markdown';

  if (docKind === 'html') {
    const noComments = stripHtmlCommentsLinear(input);
    title = extractHtmlTitle(noComments);
    url = extractHtmlUrl(noComments);
    let cleaned = noComments;
    for (const tag of STRIPPED_HTML_TAGS) {
      cleaned = stripHtmlTagBlockLinear(cleaned, tag);
    }
    links = extractHtmlLinks(cleaned, maxLinks);
    const plain = stripHtmlTagsLinear(cleaned);
    content = normalizeTrimmedLines(plain).join('\n');
  } else {
    const rawLines = input.split(/\r?\n/);
    const md = trimMarkdownLines(rawLines);
    title = md.title;
    url = md.url;
    content = md.content;
    links = extractMarkdownLinks(content, maxLinks);
    if (links.length === 0 && md.discardedLinkLines.length > 0) {
      links = extractMarkdownLinks(md.discardedLinkLines.join('\n'), maxLinks);
    }
  }

  const headerParts = [];
  if (title) headerParts.push(`Title: ${title}`);
  if (url) headerParts.push(`URL: ${url}`);
  const headerRaw = headerParts.join('\n');
  const footerFor = (len) => `\n… (trimmed from ${inputChars} to ${len} chars; full document in spill)`;
  const maxFooterLen = footerFor(maxOutputChars).length;
  const includeFooter = maxOutputChars > maxFooterLen + 1;
  const coreBudget = Math.max(0, includeFooter ? maxOutputChars - maxFooterLen : maxOutputChars);
  const clipWithEllipsis = (text, budget) => {
    if (budget <= 0 || text.length === 0) return '';
    if (text.length <= budget) return text;
    if (budget === 1) return '…';
    return `${text.slice(0, budget - 1).trimEnd()}…`;
  };
  // Every section shares maxOutputChars; optional sections are shortened or omitted
  // so long URLs/titles/links can never push the projected document over budget.
  const headerBudget = Math.min(headerRaw.length, Math.floor(coreBudget * 0.25));
  const header = clipWithEllipsis(headerRaw, headerBudget).trimEnd();
  const linksCapacity = Math.floor(coreBudget * 0.35);
  const linksPrefix = 'Key links:\n';
  const selectedLinkLines = [];
  const linksBlockParts = [];
  if (links.length > 0 && linksCapacity > 0) {
    let used = 2 + linksPrefix.length;
    if (used < linksCapacity) {
      for (const link of links) {
        const line = `- ${link}`;
        const extra = (selectedLinkLines.length > 0 ? 1 : 0) + line.length;
        if (used + extra > linksCapacity) break;
        selectedLinkLines.push(line);
        used += extra;
      }
    }
    if (selectedLinkLines.length > 0) {
      linksBlockParts.push(`${linksPrefix}${selectedLinkLines.join('\n')}`);
    }
  }
  const linksBlock = linksBlockParts.join('');
  const headerCost = header ? header.length + 2 : 0;
  const linksCost = linksBlock ? linksBlock.length + 2 : 0;
  const bodyBudget = Math.max(0, coreBudget - headerCost - linksCost);
  let body = '';
  if (bodyBudget > 0 && content.length > 0) {
    if (content.length <= bodyBudget) {
      body = content;
    } else if (bodyBudget === 1) {
      body = '…';
    } else {
      body = `${content.slice(0, bodyBudget - 1).trimEnd()}…`;
    }
  }
  let base = '';
  if (header) base += header;
  if (body) base += `${base ? '\n\n' : ''}${body}`;
  if (linksBlock) base += `${base ? '\n\n' : ''}${linksBlock}`;
  base = base.trimEnd();

  let projected = base;
  if (includeFooter) {
    // Fixed-point loop so the reported output length matches projected.length even across
    // digit boundaries; the core was budgeted against the widest possible footer.
    let reportedLen = maxOutputChars;
    for (let pass = 0; pass < 8; pass += 1) {
      projected = `${base}${footerFor(reportedLen)}`;
      if (projected.length === reportedLen) break;
      reportedLen = projected.length;
    }
  }

  if (projected.length >= inputChars) {
    return {
      text: input,
      changed: false,
      stats: { inputChars, outputChars: inputChars, kind: docKind, linksKept: 0 },
    };
  }

  return {
    text: projected,
    changed: true,
    stats: {
      inputChars,
      outputChars: projected.length,
      kind: docKind,
      linksKept: selectedLinkLines.length,
    },
  };
}

/**
 * Checks whether a declarative projection profile matches `value` and optional
 * `{ server, tool }` context.
 */
function matchesDeclarativeProfile(value, profile, toolContext) {
  if (!profile || typeof profile !== 'object') return false;
  const match = profile.match;
  if (!match || typeof match !== 'object') return false;
  if (match.server && (!toolContext || toolContext.server !== match.server)) return false;
  if (match.tool && (!toolContext || toolContext.tool !== match.tool)) return false;
  if (Array.isArray(match.keys) && match.keys.length > 0) {
    const sample = Array.isArray(value)
      ? (value.length > 0 && value[0] && typeof value[0] === 'object' && !Array.isArray(value[0]) ? value[0] : null)
      : (value && typeof value === 'object' && !Array.isArray(value) ? value : null);
    if (!sample) return false;
    for (const key of match.keys) {
      if (!Object.hasOwn(sample, key)) return false;
    }
  }
  return Boolean(match.server || match.tool || (Array.isArray(match.keys) && match.keys.length > 0));
}

/**
 * Applies a Level A declarative projection profile (`keepFields` OR `dropFields`,
 * `maxArrayItems`, `maxStringChars`, `maxDepth`) to an object or array of objects.
 * Cycle-safe via WeakMap and idempotent via `_projected: "declarative:<name>"`.
 * @returns {{ value: any, changed: boolean, stats: { inputChars: number, outputChars: number, foldedFields: number, foldedItems: number } }}
 */
export function projectDeclarativeProfile(value, profile) {
  const inputSerialized = (() => {
    try { return JSON.stringify(value) ?? ''; } catch { return ''; }
  })();
  const inputChars = inputSerialized.length;
  if (!profile || typeof profile !== 'object' || typeof profile.name !== 'string') {
    return { value, changed: false, stats: { inputChars, outputChars: inputChars, foldedFields: 0, foldedItems: 0 } };
  }
  const marker = `declarative:${profile.name}`;
  if (value && typeof value === 'object' && !Array.isArray(value) && value._projected === marker) {
    return { value, changed: false, stats: { inputChars, outputChars: inputChars, foldedFields: 0, foldedItems: 0 } };
  }
  const keepSet = Array.isArray(profile.keepFields) ? new Set(profile.keepFields) : null;
  const dropSet = !keepSet && Array.isArray(profile.dropFields) ? new Set(profile.dropFields) : null;
  const maxArrayItems = Number.isInteger(profile.maxArrayItems) ? profile.maxArrayItems : Infinity;
  const maxStringChars = Number.isInteger(profile.maxStringChars) ? profile.maxStringChars : Infinity;
  const maxDepth = Number.isInteger(profile.maxDepth) ? profile.maxDepth : Infinity;
  let foldedFields = 0;
  let foldedItems = 0;
  let changed = false;
  const memo = new WeakMap();

  const walk = (node, depth, isTopObject) => {
    if (typeof node === 'string') {
      if (node.length > maxStringChars) {
        changed = true;
        return maxStringChars <= 1 ? '…' : `${node.slice(0, maxStringChars - 1)}…`;
      }
      return node;
    }
    if (node === null || typeof node !== 'object') return node;
    const seen = memo.get(node);
    if (seen) return seen;

    if (depth >= maxDepth) {
      changed = true;
      return Array.isArray(node) ? `[… ${node.length} items]` : '{…}';
    }
    if (Array.isArray(node)) {
      const copy = [];
      memo.set(node, copy);
      const limit = Math.min(node.length, maxArrayItems);
      for (let i = 0; i < limit; i += 1) {
        copy.push(walk(node[i], depth + 1, false));
      }
      if (node.length > maxArrayItems) {
        foldedItems += node.length - maxArrayItems;
        changed = true;
      }
      return copy;
    }
    if (node._projected === marker) return node;
    const copy = {};
    memo.set(node, copy);
    for (const key of Object.keys(node)) {
      if (isTopObject && keepSet && !keepSet.has(key)) {
        foldedFields += 1;
        changed = true;
        continue;
      }
      if (dropSet && dropSet.has(key)) {
        foldedFields += 1;
        changed = true;
        continue;
      }
      copy[key] = walk(node[key], depth + 1, false);
    }
    if (isTopObject && changed) copy._projected = marker;
    return copy;
  };

  let out;
  if (Array.isArray(value)) {
    const arr = [];
    memo.set(value, arr);
    const limit = Math.min(value.length, maxArrayItems);
    for (let i = 0; i < limit; i += 1) {
      const item = value[i];
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        arr.push(walk(item, 0, true));
      } else {
        arr.push(walk(item, 1, false));
      }
    }
    if (value.length > maxArrayItems) {
      foldedItems += value.length - maxArrayItems;
      changed = true;
    }
    out = arr;
  } else if (value && typeof value === 'object') {
    out = walk(value, 0, true);
  } else {
    out = value;
  }

  if (!changed) {
    return { value, changed: false, stats: { inputChars, outputChars: inputChars, foldedFields: 0, foldedItems: 0 } };
  }
  const outputSerialized = (() => {
    try { return JSON.stringify(out) ?? ''; } catch { return ''; }
  })();
  const outputChars = outputSerialized.length;
  if (inputChars > 0 && outputChars >= inputChars) {
    return { value, changed: false, stats: { inputChars, outputChars: inputChars, foldedFields: 0, foldedItems: 0 } };
  }
  return {
    value: out,
    changed: true,
    stats: { inputChars, outputChars, foldedFields, foldedItems },
  };
}

/**
 * Projects every ARIA snapshot, tabular SQL array, or long fetch document found in an
 * arbitrary JSON-serializable value (string, array, or nested object). Everything else
 * is returned untouched.
 * @returns {{ value: any, changed: boolean, kind: string|null, kinds: string[], stats: { beforeChars: number, afterChars: number, foldedNodes: number, foldedRows: number, trimmedDocs: number } }}
 */
export function projectPayload(value, options = {}) {
  const stats = { beforeChars: 0, afterChars: 0, foldedNodes: 0, foldedRows: 0, trimmedDocs: 0 };
  const kinds = new Set();
  let changed = false;
  const pluginProjectors = Array.isArray(options?.pluginProjectors) ? options.pluginProjectors : [];
  const profiles = Array.isArray(options?.profiles) ? options.profiles : [];
  const toolContext = options?.toolContext && typeof options.toolContext === 'object' ? options.toolContext : null;
  // Memoizes node -> projected copy: a shared object or array is projected once and
  // every later occurrence receives the projected copy, never the raw original.
  const memo = new WeakMap();

  const tryPluginProjectors = (node) => {
    if (pluginProjectors.length === 0) return null;
    for (const projector of pluginProjectors) {
      if (!projector || typeof projector.match !== 'function' || typeof projector.project !== 'function') continue;
      let matched = false;
      try {
        matched = Boolean(projector.match(node, toolContext));
      } catch {
        continue;
      }
      if (!matched) continue;
      let res;
      try {
        res = projector.project(node, options);
      } catch {
        continue;
      }
      if (!res || res.changed !== true || !Object.hasOwn(res, 'value')) continue;
      let beforeChars = 0;
      let afterChars = 0;
      try {
        beforeChars = Number.isInteger(res.stats?.inputChars) ? res.stats.inputChars : (JSON.stringify(node)?.length ?? 0);
        afterChars = Number.isInteger(res.stats?.outputChars) ? res.stats.outputChars : (JSON.stringify(res.value)?.length ?? 0);
      } catch {
        continue;
      }
      if (beforeChars > 0 && afterChars >= beforeChars) continue;
      let outVal = res.value;
      if (outVal && typeof outVal === 'object' && !Array.isArray(outVal) && !Object.hasOwn(outVal, '_projected')) {
        outVal = { ...outVal, _projected: `plugin:${projector.name}` };
      }
      return {
        value: outVal,
        beforeChars,
        afterChars,
        foldedNodes: Number.isInteger(res.stats?.foldedNodes) ? res.stats.foldedNodes : 0,
      };
    }
    return null;
  };

  // Every visit returns { value, changed } so a back-reference can hand out the projected
  // copy without counting as a change by itself.
  const visit = (node) => {
    if (typeof node === 'string') {
      const pluginRes = tryPluginProjectors(node);
      if (pluginRes) {
        changed = true;
        kinds.add('plugin');
        stats.beforeChars += pluginRes.beforeChars;
        stats.afterChars += pluginRes.afterChars;
        stats.foldedNodes += pluginRes.foldedNodes;
        return { value: pluginRes.value, changed: true };
      }
      if (isAriaSnapshot(node)) {
        const res = projectAriaSnapshot(node, options);
        if (!res.changed) return { value: node, changed: false };
        changed = true;
        kinds.add('aria');
        stats.beforeChars += res.stats.inputChars;
        stats.afterChars += res.stats.outputChars;
        stats.foldedNodes += res.stats.foldedNodes;
        return { value: res.text, changed: true };
      }
      if (isFetchDocument(node, options)) {
        const res = projectFetchDocument(node, options);
        if (!res.changed) return { value: node, changed: false };
        changed = true;
        kinds.add('document');
        stats.beforeChars += res.stats.inputChars;
        stats.afterChars += res.stats.outputChars;
        stats.trimmedDocs += 1;
        return { value: res.text, changed: true };
      }
      return { value: node, changed: false };
    }
    if (Array.isArray(node) || (node && typeof node === 'object')) {
      if (!Array.isArray(node) && (
        node._projected === 'tabular'
        || (typeof node._projected === 'string' && (node._projected.startsWith('declarative:') || node._projected.startsWith('plugin:')))
      )) {
        return { value: node, changed: false };
      }
      const seen = memo.get(node);
      if (seen) {
        // Back-reference into a node still being traversed: point at its projected copy so
        // the cycle never resolves to the raw original. Finished nodes report whether they
        // actually changed, so a shared object keeps being projected at every occurrence.
        if (!seen.done) return { value: seen.copy, changed: false };
        return { value: seen.changed ? seen.copy : node, changed: seen.changed };
      }
      const pluginRes = tryPluginProjectors(node);
      if (pluginRes) {
        changed = true;
        kinds.add('plugin');
        stats.beforeChars += pluginRes.beforeChars;
        stats.afterChars += pluginRes.afterChars;
        stats.foldedNodes += pluginRes.foldedNodes;
        const rec = { copy: pluginRes.value, changed: true, done: true };
        memo.set(node, rec);
        return { value: pluginRes.value, changed: true };
      }
      if (profiles.length > 0) {
        for (const profile of profiles) {
          if (matchesDeclarativeProfile(node, profile, toolContext)) {
            const res = projectDeclarativeProfile(node, profile);
            if (res.changed) {
              changed = true;
              kinds.add('declarative');
              stats.beforeChars += res.stats.inputChars;
              stats.afterChars += res.stats.outputChars;
              stats.foldedNodes += res.stats.foldedFields + res.stats.foldedItems;
              const rec = { copy: res.value, changed: true, done: true };
              memo.set(node, rec);
              return { value: res.value, changed: true };
            }
          }
        }
      }
      if (Array.isArray(node) && isTabularResult(node, options)) {
        const res = projectTabularResult(node, options);
        if (res.changed) {
          changed = true;
          kinds.add('tabular');
          stats.beforeChars += res.stats.inputChars;
          stats.afterChars += res.stats.outputChars;
          stats.foldedRows += res.stats.foldedRows;
          const rec = { copy: res.value, changed: true, done: true };
          memo.set(node, rec);
          return { value: res.value, changed: true };
        }
      }
      const isArray = Array.isArray(node);
      const rec = { copy: isArray ? node.slice() : { ...node }, changed: false, done: false };
      // Memoize the projected copy BEFORE visiting children (cycle-safe).
      memo.set(node, rec);
      const entries = isArray ? node.map((child, i) => [i, child]) : Object.entries(node);
      for (const [key, child] of entries) {
        const next = visit(child);
        if (next.changed) rec.changed = true;
        // Back-references point at the projected copy, so assigning them keeps the cycle
        // inside the projected graph without counting as a change by itself.
        if (next.value !== child) rec.copy[key] = next.value;
      }
      rec.done = true;
      return { value: rec.changed ? rec.copy : node, changed: rec.changed };
    }
    return { value: node, changed: false };
  };

  const projected = visit(value).value;
  const kindList = [...kinds].sort();
  const kind = kindList.length === 0 ? null : (kindList.length === 1 ? kindList[0] : 'mixed');
  return { value: projected, changed, kind, kinds: kindList, stats };
}

/** Explicit opt-in alias for hosts, scripts and library callers. */
export function projectResponse(value, options = {}) {
  return projectPayload(value, options);
}

/**
 * Applies projection at the LLM-facing envelope boundary (after redaction).
 * The envelope gains a `projection` block describing what was folded so the view is
 * never silently lossy; the raw redacted payload is kept in the spill by the caller.
 * @returns {{ envelope: object, changed: boolean, projection: object|null }}
 */
export function projectEnvelopeResult(envelope, options = {}) {
  if (!envelope || typeof envelope !== 'object' || !Object.hasOwn(envelope, 'result')) {
    return { envelope, changed: false, projection: null };
  }
  const res = projectPayload(envelope.result, options);
  if (!res.changed) return { envelope, changed: false, projection: null };
  const projection = {
    kind: res.kind ?? 'aria',
    ...(res.kinds.length > 1 ? { kinds: res.kinds } : {}),
    beforeChars: res.stats.beforeChars,
    afterChars: res.stats.afterChars,
    foldedNodes: res.stats.foldedNodes,
    ...(res.stats.foldedRows > 0 ? { foldedRows: res.stats.foldedRows } : {}),
    ...(res.stats.trimmedDocs > 0 ? { trimmedDocs: res.stats.trimmedDocs } : {}),
  };
  return {
    envelope: { ...envelope, result: res.value, projection },
    changed: true,
    projection,
  };
}
