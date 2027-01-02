// Source-file digest for `mcp-code-mode digest <file>`.
//
// One command answers "what is in this file?" without four search round trips: exported
// symbols, top-level signatures, approximate cyclomatic complexity and the line ranges worth
// reading, all inside one JSON envelope of at most DIGEST_DEFAULT_MAX_BYTES serialized UTF-8
// bytes. It is a line scanner, not a parser: comments and string literals are masked out first
// (offsets and newlines preserved), then per-family patterns run over the clean text, so every
// number is an honest approximation and the contract is orientation, not AST fidelity.
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from 'node:fs';
import { JSON_ENVELOPE_MARKER } from './envelope-marker.mjs';
import { parseRedactPatterns, redactText } from './redact.mjs';

export const DIGEST_DEFAULT_MAX_BYTES = 4096;
export const DIGEST_MAX_INPUT_BYTES = 2 * 1024 * 1024;

const DIGEST_MAX_SIGNATURE_CHARS = 160;
const DIGEST_MAX_BLOCK_NAME_CHARS = 80;
const DIGEST_MAX_BLOCKS = 12;
const DIGEST_MAX_SIGNATURES = 60;
const DIGEST_MAX_EXPORTS = 80;
const DIGEST_MAX_MARKERS = 20;
const ELLIPSIS = '\u2026';
const MARKER_RE = /\b(TODO|FIXME|HACK|XXX)\b/;

const EXTENSION_LANGUAGE = new Map([
  ['.js', 'javascript'], ['.mjs', 'javascript'], ['.cjs', 'javascript'], ['.jsx', 'javascript'],
  ['.ts', 'javascript'], ['.tsx', 'javascript'], ['.mts', 'javascript'], ['.cts', 'javascript'],
  ['.py', 'python'], ['.go', 'go'], ['.rs', 'rust'],
]);

const LANGUAGE_NOISE = Object.freeze({
  javascript: Object.freeze({
    lineComment: '//', blockComment: ['/*', '*/'], quotes: new Set(["'", '"', '`']),
    multilineQuotes: new Set(['`']), braces: true, regexLiterals: true,
  }),
  go: Object.freeze({
    lineComment: '//', blockComment: ['/*', '*/'], quotes: new Set(["'", '"', '`']),
    multilineQuotes: new Set(['`']), braces: true,
  }),
  rust: Object.freeze({
    lineComment: '//', blockComment: ['/*', '*/'], quotes: new Set(['"']),
    multilineQuotes: new Set(['"']), braces: true, rustChar: true, rustRaw: true,
  }),
  python: Object.freeze({
    lineComment: '#', blockComment: null, quotes: new Set(["'", '"']),
    multilineQuotes: new Set(), braces: false, tripleQuotes: true,
  }),
});

const DECISION_PATTERNS = Object.freeze({
  javascript: [/\b(?:if|for|while|case|catch)\b/g, /&&|\|\||\?\?/g, /\?(?![.?\[])/g],
  python: [/\b(?:if|elif|for|while|except|and|or)\b/g],
  go: [/\b(?:if|for|case|select)\b/g, /&&|\|\|/g],
  rust: [/\b(?:if|while|for|match)\b/g, /&&|\|\|/g, /=>/g],
});

/** Picks the digest family from the extension; unknown files degrade to plain text. */
export function detectLanguage(file) {
  const name = String(file ?? '');
  const dot = name.lastIndexOf('.');
  if (dot < 0) return 'text';
  return EXTENSION_LANGUAGE.get(name.slice(dot).toLowerCase()) ?? 'text';
}

/** Surrogate-safe clip: never cuts between a high and a low surrogate. */
function clipText(value, max) {
  if (value.length <= max) return value;
  let cut = Math.max(0, max - 1);
  if (cut > 0 && value.charCodeAt(cut - 1) >= 0xd800 && value.charCodeAt(cut - 1) <= 0xdbff) cut -= 1;
  return `${value.slice(0, cut)}${ELLIPSIS}`;
}

const collapseSpace = (value) => value.replace(/\s+/g, ' ').trim();

/** Recognises `r"`, `r#"`, `br##"` ... with any number of # at `index`. */
function rustRawOpen(text, index, length) {
  let cursor = index;
  if (text[cursor] === 'b' || text[cursor] === 'c') cursor += 1;
  if (text[cursor] !== 'r') return null;
  cursor += 1;
  let hashes = 0;
  while (cursor < length && text[cursor] === '#') { hashes += 1; cursor += 1; }
  if (cursor >= length || text[cursor] !== '"') return null;
  return { openLength: cursor - index + 1, close: `"${'#'.repeat(hashes)}` };
}

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'else', 'do', 'in', 'instanceof', 'typeof',
  'void', 'delete', 'new', 'yield', 'await', 'of',
]);
const BLOCK_KEYWORD_HEADERS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'with', 'function',
]);
const EXPR_BRACE_KEYWORDS = new Set([
  'return', 'throw', 'yield', 'await', 'in', 'instanceof', 'typeof',
  'void', 'delete', 'new', 'of',
]);

/** Scans a single-line JS regex literal starting at `/` and returns its end index, or -1. */
function scanJsRegexLiteral(text, start, length) {
  let inClass = false;
  let cursor = start + 1;
  while (cursor < length) {
    const ch = text[cursor];
    if (ch === '\n' || ch === '\r') return -1;
    if (ch === '\\') {
      if (cursor + 1 >= length) return -1;
      const next = text[cursor + 1];
      if (next === '\n' || next === '\r') return -1;
      cursor += 2;
      continue;
    }
    if (ch === '[') { inClass = true; cursor += 1; continue; }
    if (ch === ']') { inClass = false; cursor += 1; continue; }
    if (ch === '/' && !inClass) {
      let end = cursor + 1;
      while (end < length && /[a-z]/i.test(text[end])) end += 1;
      return end;
    }
    cursor += 1;
  }
  return -1;
}

/**
 * Replaces comments and string/char literals with spaces, keeping newlines and therefore every
 * offset, and records the comment spans so markers can be read from real comments only.
 */
function maskNoise(text, cfg) {
  const length = text.length;
  // Chunks instead of a per-character array: a 2 MiB file costs a handful of slices, not 2M slots.
  const chunks = [];
  const comments = [];
  const maskedSlice = (start, end) => text.slice(start, end).replace(/[^\n]/g, ' ');
  let plainStart = 0;
  const emitMasked = (start, end) => {
    const stop = Math.min(end, length);
    if (stop <= plainStart) return;
    if (start > plainStart) chunks.push(text.slice(plainStart, start));
    chunks.push(maskedSlice(start, stop));
    plainStart = stop;
  };
  let i = 0;
  let canStartRegex = true;
  let prevWasDot = false;
  let nextBraceIsExpr = false;
  let pendingParenIsBlock = false;
  let failedRegexUntil = -1;
  const braceKinds = [];
  const parenBlockFlags = [];
  while (i < length) {
    const ch = text[i];
    if (cfg.lineComment && text.startsWith(cfg.lineComment, i)) {
      const contentStart = i + cfg.lineComment.length;
      let end = contentStart;
      while (end < length && text[end] !== '\n') end += 1;
      comments.push({ start: contentStart, end });
      emitMasked(i, end);
      i = end;
      continue;
    }
    if (cfg.blockComment && text.startsWith(cfg.blockComment[0], i)) {
      const [open, close] = cfg.blockComment;
      const contentStart = i + open.length;
      const closeAt = text.indexOf(close, contentStart);
      const contentEnd = closeAt < 0 ? length : closeAt;
      const end = closeAt < 0 ? length : closeAt + close.length;
      comments.push({ start: contentStart, end: contentEnd });
      emitMasked(i, end);
      i = end;
      continue;
    }
    if (cfg.regexLiterals && ch === '/' && canStartRegex && i >= failedRegexUntil) {
      const end = scanJsRegexLiteral(text, i, length);
      if (end > i) {
        emitMasked(i, end);
        i = end;
        canStartRegex = false;
        prevWasDot = false;
        nextBraceIsExpr = false;
        pendingParenIsBlock = false;
        continue;
      }
      // Once a regex candidate hits EOL/EOF unclosed, stop re-scanning the rest of this line.
      let lineEnd = text.indexOf('\n', i);
      if (lineEnd < 0) lineEnd = length;
      failedRegexUntil = lineEnd;
    }
    if (cfg.tripleQuotes && (text.startsWith('"""', i) || text.startsWith("'''", i))) {
      const quote = text.slice(i, i + 3);
      const contentStart = i + 3;
      const closeAt = text.indexOf(quote, contentStart);
      const contentEnd = closeAt < 0 ? length : closeAt;
      const end = closeAt < 0 ? length : closeAt + 3;
      comments.push({ start: contentStart, end: contentEnd });
      emitMasked(i, end);
      i = end;
      canStartRegex = false;
      prevWasDot = false;
      continue;
    }
    if (cfg.rustRaw) {
      // Rust raw strings: r"...", r#"..."#, br##"..."## — no escape processing inside.
      const boundary = i === 0 || !/[A-Za-z0-9_$]/.test(text[i - 1]);
      const raw = boundary ? rustRawOpen(text, i, length) : null;
      if (raw) {
        const closeAt = text.indexOf(raw.close, i + raw.openLength);
        const end = closeAt < 0 ? length : closeAt + raw.close.length;
        emitMasked(i, end);
        i = end;
        continue;
      }
    }
    if (cfg.rustChar && ch === "'") {
      const literal = /^'(?:\\.|\\u\{[0-9a-fA-F]+\}|[^'\\\n])'/.exec(text.slice(i, i + 16));
      if (literal) {
        emitMasked(i, i + literal[0].length);
        i += literal[0].length;
        continue;
      }
    }
    if (cfg.quotes.has(ch)) {
      const quote = ch;
      let end = i + 1;
      while (end < length) {
        const current = text[end];
        if (current === '\\') { end += 2; continue; }
        if (current === quote) { end += 1; break; }
        if (current === '\n' && !cfg.multilineQuotes.has(quote)) break;
        end += 1;
      }
      emitMasked(i, end);
      i = Math.min(end, length);
      canStartRegex = false;
      prevWasDot = false;
      nextBraceIsExpr = false;
      pendingParenIsBlock = false;
      continue;
    }
    if (cfg.regexLiterals) {
      if (/\s/.test(ch)) {
        i += 1;
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let end = i + 1;
        while (end < length && /[A-Za-z0-9_$]/.test(text[end])) end += 1;
        const word = text.slice(i, end);
        const isProp = prevWasDot;
        canStartRegex = !isProp && REGEX_PREFIX_KEYWORDS.has(word);
        nextBraceIsExpr = !isProp && EXPR_BRACE_KEYWORDS.has(word);
        pendingParenIsBlock = !isProp && BLOCK_KEYWORD_HEADERS.has(word);
        prevWasDot = false;
        i = end;
        continue;
      }
      if (/[0-9]/.test(ch)) {
        let end = i + 1;
        while (end < length && /[0-9A-Za-z_.]/.test(text[end])) end += 1;
        canStartRegex = false;
        prevWasDot = false;
        nextBraceIsExpr = false;
        pendingParenIsBlock = false;
        i = end;
        continue;
      }
      if ((ch === '+' && text[i + 1] === '+') || (ch === '-' && text[i + 1] === '-')) {
        prevWasDot = false;
        nextBraceIsExpr = false;
        pendingParenIsBlock = false;
        i += 2;
        continue;
      }
      if (ch === '=' && text[i + 1] === '>') {
        canStartRegex = true;
        prevWasDot = false;
        nextBraceIsExpr = false;
        pendingParenIsBlock = false;
        i += 2;
        continue;
      }
      if (ch === '.') {
        canStartRegex = true;
        prevWasDot = true;
        nextBraceIsExpr = false;
        pendingParenIsBlock = false;
        i += 1;
        continue;
      }
      if (ch === '(') {
        parenBlockFlags.push(pendingParenIsBlock);
        pendingParenIsBlock = false;
        canStartRegex = true;
        prevWasDot = false;
        nextBraceIsExpr = true;
        i += 1;
        continue;
      }
      if (ch === ')') {
        const wasBlockHeader = parenBlockFlags.pop() === true;
        canStartRegex = wasBlockHeader;
        prevWasDot = false;
        nextBraceIsExpr = false;
        pendingParenIsBlock = false;
        i += 1;
        continue;
      }
      if (ch === ']') {
        canStartRegex = false;
        prevWasDot = false;
        nextBraceIsExpr = false;
        pendingParenIsBlock = false;
        i += 1;
        continue;
      }
      if (ch === '{') {
        braceKinds.push(nextBraceIsExpr ? 'expr' : 'block');
        canStartRegex = true;
        prevWasDot = false;
        nextBraceIsExpr = false;
        pendingParenIsBlock = false;
        i += 1;
        continue;
      }
      if (ch === '}') {
        const kind = braceKinds.pop();
        canStartRegex = kind !== 'expr';
        prevWasDot = false;
        nextBraceIsExpr = false;
        pendingParenIsBlock = false;
        i += 1;
        continue;
      }
      if (ch === ';') {
        canStartRegex = true;
        prevWasDot = false;
        nextBraceIsExpr = false;
        pendingParenIsBlock = false;
        i += 1;
        continue;
      }
      if (ch === ':') {
        const enclosing = braceKinds[braceKinds.length - 1];
        canStartRegex = true;
        prevWasDot = false;
        nextBraceIsExpr = enclosing === 'expr';
        pendingParenIsBlock = false;
        i += 1;
        continue;
      }
      canStartRegex = true;
      prevWasDot = false;
      nextBraceIsExpr = true;
      pendingParenIsBlock = false;
    }
    i += 1;
  }
  if (plainStart < length) chunks.push(text.slice(plainStart));
  return { masked: chunks.join(''), comments };
}

function lineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') starts.push(i + 1);
  return starts;
}

function offsetToLine(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

const indentOf = (line) => (line.match(/^\s*/) ?? [''])[0].length;

function countDecisions(value, language) {
  let total = 0;
  for (const pattern of DECISION_PATTERNS[language] ?? []) {
    const matches = value.match(pattern);
    if (matches) total += matches.length;
  }
  return total;
}

// A column-0 line that starts another declaration ends the search for this one's opening brace.
const DECLARATION_START_RE = /^(?:(?:module\.)?exports(?:\s*[.=])|(?:export|function|class|abstract|const|let|var|type|interface|enum|async|func|pub|impl|struct|trait|fn)\b)/;

/** One linear pass: every matched `{` offset maps to its `}` offset (unbalanced braces are absent). */
function buildBraceMatches(masked) {
  const matches = new Map();
  const stack = [];
  for (let i = 0; i < masked.length; i += 1) {
    const c = masked[i];
    if (c === '{') stack.push(i);
    else if (c === '}' && stack.length > 0) matches.set(stack.pop(), i);
  }
  return matches;
}

/** Last line of a brace-delimited declaration: the matching `}` line, or the declaration line. */
function braceEndLine(masked, starts, declLine, braceMatches, maxSearchLine = starts.length + 1) {
  const start = starts[declLine - 1];
  const lineCount = starts.length;
  let open = -1;
  let paramsDepth = 0;
  let bracketDepth = 0;
  let expectFnParams = false;
  const parenKinds = [];
  for (let ln = declLine; ln <= lineCount && ln < maxSearchLine && open < 0; ln += 1) {
    const lineStart = ln === declLine ? start : starts[ln - 1];
    const lineEnd = ln < lineCount ? starts[ln] : masked.length;
    if (ln > declLine && paramsDepth === 0 && bracketDepth === 0) {
      const rawLine = masked.slice(lineStart, lineEnd);
      const trimmed = rawLine.trimStart();
      if (trimmed.trim() === '') continue;
      if (rawLine.length === trimmed.length && DECLARATION_START_RE.test(trimmed)) break;
    }
    for (let i = lineStart; i < lineEnd; i += 1) {
      const c = masked[i];
      if (/[A-Za-z_$]/.test(c)) {
        let end = i + 1;
        while (end < lineEnd && /[A-Za-z0-9_$]/.test(masked[end])) end += 1;
        const word = masked.slice(i, end);
        if (word === 'function') expectFnParams = true;
        i = end - 1;
        continue;
      }
      if (c === '(') {
        const isGroup = !expectFnParams && /^(?:async\s+)?function\b/.test(masked.slice(i + 1, i + 24).trimStart());
        const kind = isGroup ? 'group' : 'params';
        parenKinds.push(kind);
        if (kind === 'params') paramsDepth += 1;
        expectFnParams = false;
        continue;
      }
      if (c === ')') {
        const kind = parenKinds.pop();
        if (kind === 'params' && paramsDepth > 0) paramsDepth -= 1;
        continue;
      }
      if (c === '[') { bracketDepth += 1; continue; }
      if (c === ']') { if (bracketDepth > 0) bracketDepth -= 1; continue; }
      if (paramsDepth === 0 && bracketDepth === 0) {
        if (c === '{') { open = i; break; }
        if (c === ';') return declLine;
      }
    }
  }
  if (open < 0) return declLine;
  const close = braceMatches.get(open);
  if (close === undefined) return declLine;
  return offsetToLine(starts, close);
}

/** Last line of an indentation-delimited python block. */
function pythonEndLine(rawLines, maskedLines, declLine, maxSearchLine = rawLines.length + 1) {
  const declIndent = indentOf(rawLines[declLine - 1] ?? '');
  let sigEndLine = declLine;
  let foundColon = false;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let ln = declLine; ln <= rawLines.length && ln < maxSearchLine && !foundColon; ln += 1) {
    const maskedLine = maskedLines[ln - 1] ?? '';
    for (let i = 0; i < maskedLine.length; i += 1) {
      const c = maskedLine[i];
      if (c === '(') parenDepth += 1;
      else if (c === ')') { if (parenDepth > 0) parenDepth -= 1; }
      else if (c === '[') bracketDepth += 1;
      else if (c === ']') { if (bracketDepth > 0) bracketDepth -= 1; }
      else if (c === '{') braceDepth += 1;
      else if (c === '}') { if (braceDepth > 0) braceDepth -= 1; }
      else if (c === ':' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        sigEndLine = ln;
        foundColon = true;
        break;
      }
    }
  }
  let end = sigEndLine;
  for (let ln = sigEndLine + 1; ln <= rawLines.length; ln += 1) {
    const line = rawLines[ln - 1];
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    if (indentOf(line) <= declIndent) break;
    end = ln;
  }
  return end;
}

function signatureText(rawLines, declLine, cfg, scrub = (v) => v) {
  let text = collapseSpace(rawLines[declLine - 1] ?? '');
  let ln = declLine;
  while (ln < rawLines.length && ln - declLine < 4) {
    if (cfg.braces) {
      if (text.includes('{') || text.endsWith(';') || !/[,(=>]\s*$/.test(text)) break;
    } else if (text.endsWith(':')) break;
    const next = collapseSpace(rawLines[ln] ?? '');
    if (next === '') break;
    text = `${text} ${next}`;
    ln += 1;
  }
  text = text.replace(/\s*\{$/, '').replace(/:\s*$/, ':');
  return clipText(collapseSpace(scrub(text)), DIGEST_MAX_SIGNATURE_CHARS);
}

function pushDeclaration(list, declaration) {
  list.push(declaration);
}

const TOP_LEVEL = (line) => line.length > 0 && !/^\s/.test(line);

function scanJavaScript(lines) {
  const declarations = [];
  const reexports = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!TOP_LEVEL(line)) continue;
    const declLine = index + 1;
    let rest = line;
    let exported = false;
    if (/^export\s+/.test(rest)) {
      exported = true;
      rest = rest.replace(/^export\s+/, '');
      if (/^default\s+/.test(rest)) rest = rest.replace(/^default\s+/, '');
    }
    const reexportMatch = /^export\s*\{([^}]*)\}/.exec(line);
    if (reexportMatch) {
      for (const chunk of reexportMatch[1].split(',')) {
        const name = chunk.trim().split(/\s+as\s+/).pop()?.trim();
        if (name) reexports.push({ name, kind: 'reexport', line: declLine, exported: true });
      }
      continue;
    }
    const fnMatch = /^(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/.exec(rest);
    if (fnMatch) {
      pushDeclaration(declarations, { name: fnMatch[1], kind: 'function', line: declLine, exported, functionLike: true });
      continue;
    }
    const classMatch = /^(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(rest);
    if (classMatch) {
      pushDeclaration(declarations, { name: classMatch[1], kind: 'class', line: declLine, exported });
      continue;
    }
    const tsMatch = /^(interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(rest);
    if (tsMatch) {
      pushDeclaration(declarations, { name: tsMatch[2], kind: tsMatch[1], line: declLine, exported });
      continue;
    }
    const constMatch = /^(const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(|function\b|[A-Za-z_$][\w$]*\s*=>)/.exec(rest);
    if (constMatch) {
      pushDeclaration(declarations, { name: constMatch[2], kind: 'function', line: declLine, exported, functionLike: true });
      continue;
    }
    const valueMatch = /^(const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(rest);
    if (valueMatch) {
      pushDeclaration(declarations, { name: valueMatch[2], kind: valueMatch[1], line: declLine, exported });
      continue;
    }
    const cjsMatch = /^(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=\s*(.*)$/.exec(line);
    if (cjsMatch) {
      const rhs = cjsMatch[2] ?? '';
      const functionLike = /\bfunction\b|=>/.test(rhs);
      pushDeclaration(declarations, {
        name: cjsMatch[1], kind: functionLike ? 'function' : 'const', line: declLine, exported: true, functionLike,
      });
    }
  }
  return { declarations, reexports };
}

function scanPython(lines) {
  const declarations = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === '' || indentOf(line) > 0) continue;
    const defMatch = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(line);
    if (defMatch) {
      const name = defMatch[1];
      declarations.push({
        name, kind: 'function', line: index + 1, exported: !name.startsWith('_'), functionLike: true,
      });
      continue;
    }
    const classMatch = /^class\s+([A-Za-z_]\w*)/.exec(line);
    if (classMatch) {
      const name = classMatch[1];
      declarations.push({ name, kind: 'class', line: index + 1, exported: !name.startsWith('_') });
    }
  }
  return { declarations, reexports: [] };
}

function scanGo(lines) {
  const declarations = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!TOP_LEVEL(line)) continue;
    const methodMatch = /^func\s+\([^)]*\)\s+([A-Za-z_]\w*)\s*\(/.exec(line);
    const funcMatch = methodMatch ? null : /^func\s+([A-Za-z_]\w*)\s*[(\[]/.exec(line);
    const name = methodMatch?.[1] ?? funcMatch?.[1];
    if (name) {
      declarations.push({
        name, kind: 'function', line: index + 1, exported: /^[A-Z]/.test(name), functionLike: true,
      });
      continue;
    }
    const typeMatch = /^type\s+([A-Za-z_]\w*)\s*(struct|interface)?/.exec(line);
    if (typeMatch) {
      declarations.push({
        name: typeMatch[1], kind: typeMatch[2] ?? 'type', line: index + 1, exported: /^[A-Z]/.test(typeMatch[1]),
      });
    }
  }
  return { declarations, reexports: [] };
}

function scanRust(lines) {
  const declarations = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!TOP_LEVEL(line)) continue;
    const fnMatch = /^(pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/.exec(line);
    if (fnMatch) {
      declarations.push({
        name: fnMatch[2], kind: 'function', line: index + 1, exported: Boolean(fnMatch[1]), functionLike: true,
      });
      continue;
    }
    const typeMatch = /^(pub(?:\([^)]*\))?\s+)?(struct|enum|trait)\s+([A-Za-z_]\w*)/.exec(line);
    if (typeMatch) {
      declarations.push({
        name: typeMatch[3], kind: typeMatch[2], line: index + 1, exported: Boolean(typeMatch[1]),
      });
    }
  }
  return { declarations, reexports: [] };
}

function findMarkers(text, comments, starts, language, rawLines, scrub = (v) => v) {
  const markers = [];
  if (language === 'text') {
    for (let index = 0; index < rawLines.length; index += 1) {
      if (!MARKER_RE.test(rawLines[index])) continue;
      markers.push({ name: clipText(collapseSpace(scrub(rawLines[index])), DIGEST_MAX_BLOCK_NAME_CHARS), line: index + 1 });
    }
    return markers;
  }
  for (const comment of comments) {
    const raw = text.slice(comment.start, comment.end);
    if (!MARKER_RE.test(raw)) continue;
    const line = offsetToLine(starts, comment.start);
    const name = clipText(collapseSpace(scrub(raw)) || 'marker', DIGEST_MAX_BLOCK_NAME_CHARS);
    markers.push({ name, line });
  }
  return markers;
}

/**
 * Builds the digest payload for one source text: pure, deterministic, and capped at
 * `maxBytes` UTF-8 bytes of its serialized JSON form (entries dropped last-first by priority
 * blocks → signatures → exports and counted in `omitted`).
 */
export function buildDigest({
  text,
  file,
  language = detectLanguage(file),
  bytes,
  truncated = false,
  maxBytes = DIGEST_DEFAULT_MAX_BYTES,
  redact = false,
  redactPatterns = [],
}) {
  const shouldRedact = redact === true || (redact !== false && Array.isArray(redactPatterns) && redactPatterns.length > 0);
  const compiledPatterns = shouldRedact ? parseRedactPatterns(redactPatterns) : [];
  const scrub = shouldRedact
    ? (value) => redactText(String(value ?? ''), { patterns: compiledPatterns }).text
    : (value) => String(value ?? '');
  const source = String(text ?? '');
  const rawLines = source.split('\n');
  const starts = lineStarts(source);
  const cfg = LANGUAGE_NOISE[language] ?? null;
  const noise = cfg ? maskNoise(source, cfg) : { masked: source, comments: [] };
  // Declarations are matched on the masked text (comments and strings blanked, offsets kept) so
  // a commented-out `export function` or a docstring never becomes a fake signature.
  const maskedLines = noise.masked.split('\n');
  const scanned = language === 'javascript'
    ? scanJavaScript(maskedLines)
    : language === 'python'
      ? scanPython(maskedLines)
      : language === 'go'
        ? scanGo(maskedLines)
        : language === 'rust'
          ? scanRust(maskedLines)
          : { declarations: [], reexports: [] };
  const { declarations, reexports } = scanned;

  const signatures = [];
  const blocks = [];
  const exportsList = [];
  // One end-of-block strategy per language, shared by every declaration kind; brace pairs are
  // computed once for the whole file so a malformed or truncated file stays linear.
  const braceMatches = cfg?.braces ? buildBraceMatches(noise.masked) : null;
  const blockEndLine = (declLine, maxSearchLine) => (cfg?.braces
    ? braceEndLine(noise.masked, starts, declLine, braceMatches, maxSearchLine)
    : pythonEndLine(rawLines, maskedLines, declLine, maxSearchLine));
  for (let idx = 0; idx < declarations.length; idx += 1) {
    const declaration = declarations[idx];
    const declLine = declaration.line;
    const maxSearchLine = declarations[idx + 1]?.line ?? (rawLines.length + 1);
    const endLine = blockEndLine(declLine, maxSearchLine);
    const cleanName = scrub(declaration.name);
    if (declaration.exported) {
      exportsList.push({ name: cleanName, kind: declaration.kind, line: declLine });
    }
    let complexity = 0;
    if (declaration.functionLike) {
      const bodyStart = starts[declLine - 1];
      const bodyEnd = endLine < starts.length ? starts[endLine] : source.length;
      complexity = 1 + countDecisions(noise.masked.slice(bodyStart, bodyEnd), language);
      signatures.push({
        name: cleanName,
        line: declLine,
        signature: signatureText(rawLines, declLine, cfg ?? { braces: false }, scrub),
        complexity,
        exported: declaration.exported,
      });
    }
    blocks.push({
      name: cleanName,
      kind: declaration.kind,
      line: declLine,
      endLine,
      complexity,
    });
  }
  for (const reexport of reexports) {
    exportsList.push({ name: scrub(reexport.name), kind: reexport.kind, line: reexport.line });
  }

  const allMarkers = findMarkers(source, noise.comments, starts, language, rawLines, scrub);
  const markers = allMarkers
    .slice(0, DIGEST_MAX_MARKERS)
    .map((marker) => ({ name: marker.name, kind: 'marker', line: marker.line, endLine: marker.line }));

  const rankedBlocks = blocks
    .slice()
    .sort((a, b) => (b.complexity - a.complexity)
      || ((b.endLine - b.line) - (a.endLine - a.line))
      || (a.line - b.line))
    .slice(0, DIGEST_MAX_BLOCKS)
    .map(({ name, kind, line, endLine }) => ({ name, kind, line, endLine }));

  const lineCount = source.length === 0
    ? 0
    : (source.endsWith('\n') ? rawLines.length - 1 : rawLines.length);

  const payload = {
    ok: true,
    ...JSON_ENVELOPE_MARKER,
    file: String(file ?? ''),
    language,
    bytes: Number.isInteger(bytes) ? bytes : Buffer.byteLength(source, 'utf8'),
    lines: lineCount,
    ...(truncated ? { truncated: true } : {}),
    exports: exportsList.slice(0, DIGEST_MAX_EXPORTS),
    signatures: signatures.slice(0, DIGEST_MAX_SIGNATURES),
    // Recomputed from the signatures actually emitted, so the summary always reconciles.
    complexity: { total: 0, max: 0 },
    blocks: [...markers, ...rankedBlocks],
    digestBytes: 0,
    omitted: {
      exports: Math.max(0, exportsList.length - DIGEST_MAX_EXPORTS),
      signatures: Math.max(0, signatures.length - DIGEST_MAX_SIGNATURES),
      // Both the declaration bound and the marker bound are reported here.
      blocks: Math.max(0, blocks.length - DIGEST_MAX_BLOCKS),
      markers: Math.max(0, allMarkers.length - DIGEST_MAX_MARKERS),
    },
  };
  return fitDigest(payload, maxBytes);
}

const DIGEST_MEASURE_PASSES = 16;

/**
 * Fixes `digestBytes` to the exact serialized length. The value is inside the measured JSON, so
 * it needs a fixed point; failing to converge is an error, never a silently stale number.
 */
function measureDigest(payload) {
  payload.digestBytes = 0;
  let size = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  for (let pass = 0; pass < DIGEST_MEASURE_PASSES; pass += 1) {
    if (payload.digestBytes === size) break;
    payload.digestBytes = size;
    size = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  }
  if (payload.digestBytes !== size) {
    throw new RangeError(`digest: digestBytes did not converge after ${DIGEST_MEASURE_PASSES} passes`);
  }
  return size;
}

/** `complexity` is a summary of the emitted signatures, never of dropped ones. */
function reconcileComplexity(payload) {
  let total = 0;
  let max = 0;
  for (const signature of payload.signatures) {
    total += signature.complexity;
    if (signature.complexity > max) max = signature.complexity;
  }
  payload.complexity = { total, max };
}

function fitDigest(payload, maxBytes) {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError(`digest: maxBytes must be a positive integer, got ${String(maxBytes)}`);
  }
  const dropOrder = ['blocks', 'signatures', 'exports'];
  reconcileComplexity(payload);
  let size = measureDigest(payload);
  while (size > maxBytes) {
    const key = dropOrder.find((candidate) => payload[candidate].length > 0);
    if (!key) break;
    const dropped = payload[key].pop();
    if (key === 'blocks' && dropped.kind === 'marker') payload.omitted.markers += 1;
    else payload.omitted[key] += 1;
    reconcileComplexity(payload);
    size = measureDigest(payload);
  }
  // `file` is never rewritten: a budget that cannot hold the real path fails loudly instead.
  if (size > maxBytes) {
    throw new RangeError(`digest payload of ${size} bytes cannot fit in maxBytes=${maxBytes}`);
  }
  return payload;
}

/**
 * Cuts back over a trailing partial UTF-8 sequence at a bounded-read boundary, so a truncated
 * read never gains a replacement character. Complete sequences (and invalid lead bytes) are
 * left untouched for the decoder.
 */
function trimPartialUtf8(buffer, end) {
  let cut = end;
  while (cut > 0 && (buffer[cut - 1] & 0xc0) === 0x80) cut -= 1;
  if (cut === 0) return end;
  const lead = buffer[cut - 1];
  let needed = 1;
  if ((lead & 0xe0) === 0xc0) needed = 2;
  else if ((lead & 0xf0) === 0xe0) needed = 3;
  else if ((lead & 0xf8) === 0xf0) needed = 4;
  return end - cut + 1 < needed ? cut - 1 : end;
}

/** Wraps only real filesystem failures; logic errors keep their own identity. */
function readFailure(file, error) {
  const code = error && typeof error === 'object' && typeof error.code === 'string' ? error.code : null;
  if (!code) return error;
  return new Error(`digest: cannot read ${file}: ${code}`, { cause: error });
}

/** Reads `file` (bounded at DIGEST_MAX_INPUT_BYTES) and returns its digest payload. */
export function digestFile(file, options = {}) {
  const maxBytes = options.maxBytes ?? DIGEST_DEFAULT_MAX_BYTES;
  const maxInputBytes = options.maxInputBytes ?? DIGEST_MAX_INPUT_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError(`digest: maxBytes must be a positive integer, got ${String(maxBytes)}`);
  }
  if (!Number.isInteger(maxInputBytes) || maxInputBytes <= 0) {
    throw new RangeError(`digest: maxInputBytes must be a positive integer, got ${String(maxInputBytes)}`);
  }
  // O_NONBLOCK keeps a FIFO from blocking the open before `isFile()` can reject it (POSIX).
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
  let fd;
  try {
    fd = openSync(file, openFlags);
  } catch (error) {
    throw readFailure(file, error);
  }
  let text;
  let bytes;
  let truncated = false;
  try {
    const stats = fstatSync(fd);
    // Only regular files: a directory, FIFO or device would block or read nondeterministically.
    if (!stats.isFile()) {
      throw Object.assign(new Error('not a regular file'), { code: 'ENOTFILE' });
    }
    bytes = stats.size;
    const readSize = Math.min(stats.size, maxInputBytes);
    const buffer = Buffer.alloc(readSize);
    let offset = 0;
    while (offset < readSize) {
      const read = readSync(fd, buffer, offset, readSize - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    truncated = stats.size > offset;
    const usableEnd = truncated ? trimPartialUtf8(buffer, offset) : offset;
    text = buffer.subarray(0, usableEnd).toString('utf8');
  } catch (error) {
    throw readFailure(file, error);
  } finally {
    // A close failure after a completed (or failed) read must not replace its outcome.
    try { closeSync(fd); } catch { /* fd is unusable either way */ }
  }
  return buildDigest({
    text,
    file,
    language: detectLanguage(file),
    bytes,
    truncated,
    maxBytes,
    redact: options.redact,
    redactPatterns: options.redactPatterns,
  });
}
