// Secret-redaction boundary: scrubs known credential prefixes, sensitive field
// values (objects and key=value / key: value text), PEM private keys, URL
// userinfo and high-entropy long tokens from envelope content that leaves the
// process (spill files and bounded previews). Zero dependencies.

export const REDACTED = '[redacted]';
export const ENTROPY_THRESHOLD = 4.2;

// Order matters: composed secrets are redacted before their parts so a single
// credential is counted once (PEM block before its base64 body, URL userinfo
// and Authorization headers before JWTs/prefixes, known prefixes and sensitive
// fields before custom patterns and the generic entropy scan).
const PEM_BLOCK_RE = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/g;
const PEM_HEADER_RE = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g;
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s:@/]*):([^\s@/]+)@/gi;
const AUTH_HEADER_RE = /\b(Authorization[ \t]*:[ \t]*(?:Bearer|Basic)[ \t]+)([^\s"'`<>\\,;()[\]{}]+)/gi;
const BARE_BEARER_RE = /\b(Bearer[ \t]+)([^\s"'`<>\\,;()[\]{}]+)/gi;
const BEARER_PROSE_WORDS = new Set([
  'token', 'tokens', 'auth', 'authentication', 'authorization', 'header', 'headers',
  'scheme', 'schemes', 'credential', 'credentials', 'prefix', 'format', 'value', 'values',
  'string', 'type', 'mode', 'flow', 'missing', 'required', 'invalid', 'expired', 'expected',
  'present', 'absent', 'provided', 'omitted', 'only', 'based', 'style', 'failed', 'error',
  'support', 'supported', 'enabled', 'disabled', 'allowed', 'denied', 'rejected',
  'of', 'is', 'are', 'was', 'were', 'be', 'been', 'to', 'in', 'for', 'with', 'from', 'by',
  'on', 'at', 'as', 'or', 'and', 'not', 'no', 'the', 'a', 'an', 'if', 'that', 'this', 'it',
  'can', 'may', 'must', 'should', 'will', 'has', 'have', 'had', 'does', 'do', 'did',
]);

function isLikelyBearerToken(prefix, token) {
  if (!token || token.length < 2) return false;
  if (!/[A-Za-z0-9]/.test(token)) return false;
  const bareWord = /^[A-Za-z]+[.:!?]*$/.test(token) ? token.replace(/[.:!?]+$/, '').toLowerCase() : null;
  if (bareWord !== null && BEARER_PROSE_WORDS.has(bareWord)) return false;
  if (/[^a-z]/.test(token)) return true;
  return prefix.charCodeAt(0) === 66 || token.length >= 16;
}
const JWT_RE = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?![A-Za-z0-9_-])/g;
const KNOWN_PREFIX_RES = [
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bnpm_[A-Za-z0-9]{20,}/g,
  /\bpypi-[A-Za-z0-9_-]{20,}/g,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9_-]{16,}/g,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bwhsec_[A-Za-z0-9+/=_-]{16,}/g,
  /\bflyv1[ \t]+[A-Za-z0-9+/_.-]{16,}={0,2}(?![A-Za-z0-9+/_=.-])(?:,[A-Za-z0-9+/_.-]{16,}(?:==|=(?!["']))?(?![A-Za-z0-9+/_=.-]))*/gi,
  /\bflyv1_[A-Za-z0-9+/=_-]{16,}/gi,
  /\b(?:fo1|fm2|fm1r)_[A-Za-z0-9+/_-]{16,}={0,2}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\btvly-[A-Za-z0-9_-]{16,}/g,
  /\bgsk_[A-Za-z0-9]{20,}/g,
  /\bhf_[A-Za-z0-9]{20,}/g,
  /\bBSA[A-Za-z0-9_-]{20,}/g,
];

// Field-name based redaction (R2): hide the value of sensitive keys regardless
// of its shape, both in objects (redactDeep) and in key=value / key: value text.
const SENSITIVE_FIELD_EXACT = new Set([
  'apikey', 'token', 'secret', 'password', 'passwd', 'authorization', 'cookie', 'setcookie',
  'clientsecret', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken', 'sessiontoken',
  'privatekey', 'passphrase', 'credential', 'credentials', 'secretkey', 'apitoken', 'bearertoken',
]);
const SENSITIVE_FIELD_SUFFIXES = [
  'apikey', 'token', 'secret', 'secretkey', 'password', 'passwd', 'privatekey', 'passphrase',
  'credential', 'credentials',
];

export function normalizeFieldName(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function isSensitiveFieldName(key) {
  const norm = normalizeFieldName(key);
  if (!norm) return false;
  if (SENSITIVE_FIELD_EXACT.has(norm)) return true;
  return SENSITIVE_FIELD_SUFFIXES.some((suffix) => norm.endsWith(suffix));
}

// Text form: keep the key and separator, replace only the value. Bounded key length plus
// lookbehind/lookahead keeps this linear; the value itself is scanned manually below so
// unclosed quotes or huge payloads cannot backtrack. `://` is not a `key: value` separator.
const TEXT_FIELD_KEY_RE = /(?<![A-Za-z0-9_$.-])(\\?)(["']?)([A-Za-z_$][A-Za-z0-9_$.-]{0,63})(?![A-Za-z0-9_$.-])\1\2([ \t]*(?:=|:(?!\/\/))[ \t]*)/g;
const BARE_VALUE_STOP_RE = /[\s"',;&)\]}{]/;

const LONG_TOKEN_RE = /[A-Za-z0-9+/=_-]{32,}/g;
const POSIX_ROOT_PATH_RE = /^\/(?:[a-z][a-z0-9._-]*|Users|Volumes|System|Library|Applications|Network|Developer)\//;
const URL_OR_WIN_PATH_PREFIX_RE = /(?:^|[\s"'`=(,;[{])(?:[a-z][a-z0-9+.-]*:\/\/|@|[A-Za-z]:\/)[^\s"'`=(,;[{]*$/i;
const POSIX_PATH_PREFIX_RE = /(?:^|[\s"'`=(,;[{])\/(?:[a-z][a-z0-9._-]*|Users|Volumes|System|Library|Applications|Network|Developer)\/[^\s"'`=(,;[{]*$/;
const WINDOWS_DRIVE_PREFIX_RE = /(?:^|[\s"'`=(,;[{])[A-Za-z]:$/;
const KEY_PREFIX_RE = /^[A-Za-z0-9_-]{1,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_SHA_RE = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64}|[0-9a-fA-F]{96}|[0-9a-fA-F]{128})$/;
const CHROME_EXT_ID_RE = /^[a-p]{32}$/;
const TEST_IDENTIFIER_BASE_RE = /^(?:Test|Benchmark|Example|Fuzz)(?=[A-Z])(?=.*[a-z])[A-Za-z0-9_]+$/;
const DIGEST_SPECS = { 256: { b64: 44, hex: 64 }, 384: { b64: 64, hex: 96 }, 512: { b64: 88, hex: 128 } };
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function isIntegrityHashToken(token) {
  const m = /^sha(256|384|512)[-:=](.+)$/i.exec(token);
  if (!m) return false;
  const spec = DIGEST_SPECS[m[1]];
  const body = m[2];
  if (/^[0-9a-fA-F]+$/.test(body)) return body.length === spec.hex;
  return body.length === spec.b64 && BASE64_RE.test(body);
}

// Base64 is only exempt when it decodes to natural text (>=95% printable and contains
// whitespace), never for opaque/encoded tokens that merely happen to decode to ASCII.
function isPrintableBase64(token) {
  if (token.length < 32 || !BASE64_RE.test(token)) return false;
  let buf;
  try {
    buf = Buffer.from(token, 'base64');
  } catch {
    return false;
  }
  if (buf.length < 16) return false;
  let printable = 0;
  for (const byte of buf) {
    if ((byte >= 0x20 && byte <= 0x7e) || byte === 0x09 || byte === 0x0a || byte === 0x0d) printable += 1;
  }
  if (printable / buf.length < 0.95) return false;
  const decoded = buf.toString('utf8');
  return hasTwoWhitespaceSeparatedWords(decoded);
}

function isAsciiLetterCode(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

// Matches exactly the code points JS `\s` matches (ASCII controls plus Unicode spaces).
function isWhitespaceChar(ch) {
  const code = ch.charCodeAt(0);
  if (code === 32 || (code >= 9 && code <= 13)) return true;
  return code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a)
    || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f
    || code === 0x3000 || code === 0xfeff;
}

// Linear replacement for `/[A-Za-z]{2,}\s+[A-Za-z]{2,}/`: each character is visited at
// most once, so a long run of letters with no whitespace cannot trigger quadratic
// retries at every offset. Whitespace keeps JS `\s` semantics.
function hasTwoWhitespaceSeparatedWords(text) {
  const length = text.length;
  let i = 0;
  while (i < length) {
    const start = i;
    while (i < length && isAsciiLetterCode(text.charCodeAt(i))) i += 1;
    const runLength = i - start;
    if (runLength >= 2) {
      let j = i;
      while (j < length && isWhitespaceChar(text[j])) j += 1;
      if (j > i && j < length) {
        let k = j;
        while (k < length && isAsciiLetterCode(text.charCodeAt(k))) k += 1;
        if (k - j >= 2) return true;
      }
    }
    if (i === start) i += 1;
  }
  return false;
}

function isSafeNonSecretToken(token, offset = 0, fullText = '') {
  if (UUID_RE.test(token) || HEX_SHA_RE.test(token) || CHROME_EXT_ID_RE.test(token)) return true;
  if (TEST_IDENTIFIER_BASE_RE.test(token)) return true;
  if (isIntegrityHashToken(token)) return true;
  if (fullText && offset > 0) {
    const prefix = /sha(256|384|512):$/i.exec(fullText.slice(Math.max(0, offset - 7), offset));
    if (prefix) {
      const spec = DIGEST_SPECS[prefix[1]];
      if (/^[0-9a-fA-F]+$/.test(token) && token.length === spec.hex) return true;
    }
  }
  if (isPrintableBase64(token)) return true;
  // Generated artifact names and long identifiers join short words with hyphens or
  // underscores (spill files like save-<label>-<timestamp>-<pid>-<hex>, snake_case
  // identifiers); random secrets are not segmented that way.
  if (/^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+){3,}$/.test(token)) {
    const segments = token.split(/[-_]/);
    if (segments.every((s) => s.length <= 24)) return true;
  }
  const eq = token.indexOf('=');
  if (eq > 0 && eq < token.length - 1 && KEY_PREFIX_RE.test(token.slice(0, eq))) {
    const rhs = token.slice(eq + 1);
    if (UUID_RE.test(rhs) || HEX_SHA_RE.test(rhs)) return true;
  }
  return false;
}

function isBenignPathSegment(seg) {
  if (!seg || seg.length > 64) return false;
  // Pure numeric / version segments (e.g., "2", "v2", "1.2.3").
  if (/^v?\d+(?:\.\d+)*$/.test(seg)) return true;
  // All-lowercase path/file segment with at least one letter (e.g., "keycloak-idp", "index.mjs").
  if (/^[a-z0-9._-]+$/.test(seg) && /[a-z]/.test(seg)) return true;
  // All-uppercase identifier/doc segment with at least one letter (e.g., "README", "LICENSE").
  if (/^[A-Z0-9._-]+$/.test(seg) && /[A-Z]/.test(seg)) return true;
  // Standard camelCase / PascalCase / kebab / snake filename words (no random mixed entropy).
  if (/^[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)*$/.test(seg)) return true;
  if (/^[a-z][a-z0-9]*(?:[A-Z][a-z0-9]+)+$/.test(seg)) return true;
  if (/^[A-Za-z][a-z0-9]*(?:[-_.][A-Za-z0-9][a-z0-9]*)+$/.test(seg)) return true;
  return false;
}

function isBenignRelativePath(match, offset, fullText) {
  if (!match.includes('/') || match.includes('+') || match.includes('=')) return false;
  const segments = match.split('/');
  if (segments.length < 2 || segments.some((s) => s.length === 0)) return false;
  const after = fullText ? fullText.slice(offset + match.length, offset + match.length + 24) : '';
  const hasFileExt = /^\.[A-Za-z][A-Za-z0-9]{0,9}(?:\.[A-Za-z0-9]{1,10})*(?=$|[\s"'`),;\]}])/.test(after);
  // Require a real filename extension after the match: without one, a slash-separated
  // high-entropy token is ambiguous and must be redacted as a whole.
  if (!hasFileExt) return false;
  return segments.every(isBenignPathSegment);
}

const GIT_REF_CONTEXT_RE = /(?:^|[\s"'`(])(?:from|branch|ref|checkout|merge|rebase|cherry-pick)\s+$/i;

function isBenignGitRef(match, offset, fullText) {
  if (!match.includes('/') || match.includes('+') || match.includes('=')) return false;
  const segments = match.split('/');
  if (segments.length < 2 || segments.some((s) => s.length === 0)) return false;
  const prefix = fullText ? fullText.slice(Math.max(0, offset - 64), offset) : '';
  const hasGitContext = GIT_REF_CONTEXT_RE.test(prefix) || /refs\/(?:heads|remotes|tags)\/$/i.test(prefix);
  if (!hasGitContext) return false;
  if (!segments.every(isBenignPathSegment)) return false;
  const hasKebabSlug = segments.some((s) => /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/.test(s));
  if (!hasKebabSlug) return false;
  return segments.every((s) => s.includes('-') || s.length <= 24);
}

// Absolute POSIX paths (`/var/folders/...`), forward-slash Windows paths (`C:/...`),
// relative repo paths (`development/examples/keycloak-idp/README.md`),
// and URL path tails (including tails split after `.` such as `/.gemini/...` or
// `/my.repo/...`) contain `/` without `+`/`=`. Inspect each `/`-separated segment
// for those so paths/URLs stay readable while standalone base64/compound secrets
// containing `/` (including slash-prefixed AWS secret keys) are still scrubbed.
// Only the slash structure is exempted here: the LONG_TOKEN_RE handler still checks every
// segment for length and entropy and redacts a high-entropy subtest segment on its own.
function isTestSubtestToken(match) {
  if (!match.includes('/') || match.includes('+') || match.includes('=')) return false;
  const segments = match.split('/');
  if (segments.length < 2 || segments.some((s) => s.length === 0)) return false;
  if (!TEST_IDENTIFIER_BASE_RE.test(segments[0])) return false;
  return segments.slice(1).every((s) => /^[A-Za-z0-9_.-]+$/.test(s));
}

function isPathLikeSlashToken(match, offset, fullText) {
  if (!match.includes('/') || match.includes('+') || match.includes('=')) return false;
  if (isTestSubtestToken(match)) return true;
  if (POSIX_ROOT_PATH_RE.test(match)) return true;
  if (isBenignRelativePath(match, offset, fullText)) return true;
  if (isBenignGitRef(match, offset, fullText)) return true;
  const prefix = fullText.slice(Math.max(0, offset - 256), offset);
  if (WINDOWS_DRIVE_PREFIX_RE.test(prefix)) return true;
  return URL_OR_WIN_PATH_PREFIX_RE.test(prefix) || POSIX_PATH_PREFIX_RE.test(prefix);
}

export function shannonEntropy(token) {
  if (!token) return 0;
  const counts = new Map();
  for (const ch of token) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / token.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

const PARSED_PATTERNS = Symbol('codemode.parsedRedactPatterns');
const MAX_REDACT_PATTERN_LENGTH = 200;
const MAX_QUANTIFIER_BOUND = 1000;

// Custom patterns run synchronously in the host event loop, so only a safe regular
// expression subset is accepted: literals, character classes, escapes, anchors,
// bounded quantifiers and at most one unbounded quantifier. Groups, alternation,
// wildcard `.`, backreferences and nested quantifiers are rejected (all of them are
// classic catastrophic-backtracking shapes).
function validateCustomPatternSource(source, ignoreCase = false) {
  if (source.length > MAX_REDACT_PATTERN_LENGTH) {
    throw new TypeError(`redact pattern too long (${source.length} chars; max ${MAX_REDACT_PATTERN_LENGTH})`);
  }
  let inClass = false;
  let atoms = 0;
  let unbounded = 0;
  let separatorSinceVariable = true;
  let pendingPlainAtom = false;
  let currentAtomChar = null;
  let lastVariableAtomChar = null;
  const beginAtom = (literalChar = null) => {
    if (pendingPlainAtom) separatorSinceVariable = true;
    atoms += 1;
    pendingPlainAtom = true;
    currentAtomChar = literalChar;
  };
  const reject = (reason) => {
    throw new TypeError(`redact pattern rejected: ${reason} (ReDoS risk)`);
  };
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '\\') {
      const next = source[i + 1];
      if (next === undefined) reject('trailing backslash');
      if (/[1-9]/.test(next)) reject('backreferences are not allowed');
      i += 1;
      if (!inClass) beginAtom(null);
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      else if (ch === '[') reject('nested character class');
      continue;
    }
    if (ch === '[') {
      inClass = true;
      beginAtom(null);
      continue;
    }
    if (ch === ']') reject('unbalanced ]');
    if (ch === '(' || ch === ')') reject('groups are not allowed');
    if (ch === '|') reject('alternation is not allowed');
    if (ch === '.') reject('wildcard . is not allowed outside character classes');
    if (ch === '^' || ch === '$') continue;
    if (ch === '*' || ch === '+' || ch === '?') {
      if (atoms === 0) reject('quantifier without atom');
      const prev = source[i - 1];
      if (prev === '*' || prev === '+' || prev === '?' || prev === '}') reject('nested quantifier');
      pendingPlainAtom = false;
      if (ch === '*' || ch === '+') {
        unbounded += 1;
        if (unbounded > 1) reject('at most one unbounded quantifier is allowed');
      }
      continue;
    }
    if (ch === '{') {
      if (atoms === 0) reject('quantifier without atom');
      const prev = source[i - 1];
      if (prev === '*' || prev === '+' || prev === '?' || prev === '}') reject('nested quantifier');
      const close = source.indexOf('}', i + 1);
      if (close === -1) reject('unterminated quantifier');
      const body = source.slice(i + 1, close);
      const m = /^(\d+)(?:,(\d*))?$/.exec(body);
      if (!m) reject('invalid quantifier');
      const min = Number(m[1]);
      const max = m[2] === undefined ? min : (m[2] === '' ? Infinity : Number(m[2]));
      if (min > MAX_QUANTIFIER_BOUND || (Number.isFinite(max) && (max > MAX_QUANTIFIER_BOUND || min > max))) {
        reject('quantifier bounds out of range');
      }
      if (max === Infinity) {
        unbounded += 1;
        if (unbounded > 1) reject('at most one unbounded quantifier is allowed');
      } else if (min !== max) {
        // Variable bounded repetitions without a mandatory plain atom between them can
        // partition the same run of characters in many ways (`a{0,1000}a{0,1000}...b`,
        // even through an optional `a?`), reintroducing catastrophic backtracking even
        // though each bound is within range. A mandatory literal or other plain atom
        // between them (`[0-9]{1,3}\.[0-9]{1,3}`), or two quantified single literal
        // characters that are disjoint (`v{0,2}-{0,2}`), keeps it unambiguous.
        const sameLiteralChar = lastVariableAtomChar !== null && currentAtomChar !== null
          && (ignoreCase
            ? lastVariableAtomChar.toLowerCase() === currentAtomChar.toLowerCase()
            : lastVariableAtomChar === currentAtomChar);
        const disjointLiterals = lastVariableAtomChar !== null && currentAtomChar !== null && !sameLiteralChar;
        if (!separatorSinceVariable && !disjointLiterals) {
          reject('adjacent variable bounded quantifiers are not allowed');
        }
        separatorSinceVariable = false;
        lastVariableAtomChar = currentAtomChar;
      }
      pendingPlainAtom = false;
      i = close;
      continue;
    }
    beginAtom(ch);
  }
  if (inClass) reject('unterminated character class');
}

export function parseRedactPatterns(patterns) {
  if (patterns === undefined || patterns === null) return [];
  if (Array.isArray(patterns) && patterns[PARSED_PATTERNS] === true) return patterns;
  const list = Array.isArray(patterns) ? patterns : [patterns];
  const compiled = [];
  for (const entry of list) {
    if (entry instanceof RegExp) {
      // Always clone: a caller-owned RegExp (and its lastIndex) is never shared or mutated,
      // and sticky /y is dropped so every redaction pass scans the whole string.
      validateCustomPatternSource(entry.source, entry.flags.includes('i'));
      if (/[dsuv]/i.test(entry.flags)) {
        throw new TypeError(`redact pattern flags are restricted to i, m, g (got ${JSON.stringify(entry.flags)})`);
      }
      const baseFlags = entry.flags.replace(/y/g, '');
      const flags = baseFlags.includes('g') ? baseFlags : `${baseFlags}g`;
      try {
        compiled.push(new RegExp(entry.source, flags));
      } catch (err) {
        throw new TypeError(`invalid redact pattern flags ${JSON.stringify(entry.flags)}: ${err instanceof Error ? err.message : String(err)}`);
      }
      continue;
    }
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new TypeError('redactPatterns entries must be non-empty regular expression strings or RegExp objects');
    }
    validateCustomPatternSource(entry);
    try {
      compiled.push(new RegExp(entry, 'g'));
    } catch (err) {
      throw new TypeError(`invalid redact pattern ${JSON.stringify(entry)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  Object.defineProperty(compiled, PARSED_PATTERNS, { value: true });
  return compiled;
}

// Fallback window for a malformed (unbalanced) `{`/`[` value so it cannot swallow a
// whole large message. A balanced block of any size is redacted as a whole; the
// scan itself is a single linear pass (same order as the surrounding redaction
// passes), the fallback only bounds how much of an unbalanced tail is replaced.
const MAX_UNBALANCED_VALUE_CHARS = 4096;
const MAX_STRUCTURED_NESTING = 256;

// Find the end of the `{...}`/`[...]` block that follows a sensitive key, so nested
// shapes such as `password={"value":"short"}` are redacted as a whole.
function scanStructuredValue(text, startIndex) {
  const stack = [];
  let quote = '';
  let i = startIndex;
  const length = text.length;
  const fallbackCap = Math.min(length, startIndex + MAX_UNBALANCED_VALUE_CHARS);
  let fallback = -1;
  while (i < length) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i = Math.min(length, i + 2); continue; }
      if (ch === quote) quote = '';
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; i += 1; continue; }
    if (ch === '{' || ch === '[') {
      if (stack.length >= MAX_STRUCTURED_NESTING) return fallback !== -1 ? fallback : fallbackCap;
      stack.push(ch === '{' ? '}' : ']');
      i += 1;
      continue;
    }
    if (ch === '}' || ch === ']') {
      // Only the matching closer pops the stack; a mismatched delimiter in a
      // malformed payload cannot close the block early and leak the rest.
      if (stack.length > 0 && stack[stack.length - 1] === ch) stack.pop();
      i += 1;
      if (stack.length === 0) return i;
      continue;
    }
    if (fallback === -1 && ch === '\n') fallback = i;
    i += 1;
  }
  if (fallback !== -1) return fallback;
  return fallbackCap;
}

// Linear scanner for sensitive `key=value` / `key: value` fields. Each character is
// consumed once (quoted values skip to their closing quote, unclosed quotes redact to
// end of line), so large or malformed payloads cannot trigger regex backtracking.
function redactTextFieldValues(text) {
  let out = '';
  let last = 0;
  let count = 0;
  // Per-call regex instance: no module-level lastIndex state to corrupt on reentrancy.
  const fieldKeyRe = new RegExp(TEXT_FIELD_KEY_RE.source, 'g');
  let m;
  while ((m = fieldKeyRe.exec(text)) !== null) {
    const [full, , , key] = m;
    if (!isSensitiveFieldName(key)) continue;
    const valueStart = m.index + full.length;
    let valueEnd = valueStart;
    let quoted = '';
    let closedQuote = false;
    let escapedQuoteValue = false;
    let closeToken = '';
    const first = text[valueStart];
    const second = text[valueStart + 1];
    if (first === '\\' && (second === '"' || second === "'")) {
      quoted = second;
      escapedQuoteValue = true;
      // Escaped-quote values are parsed as a sequential escape stream: `\\` consumes
      // two backslashes, `\<quote>` closes with a two-char token, and an unescaped
      // quote closes with a one-char token. This keeps `secret\\"` aligned.
      let i = valueStart + 2;
      while (i < text.length) {
        const c = text[i];
        if (c === '\\') {
          const next = text[i + 1];
          if (next === undefined) { i = text.length; break; }
          if (next === quoted) {
            closedQuote = true;
            valueEnd = i;
            closeToken = `\\${quoted}`;
            break;
          }
          i += 2;
          continue;
        }
        if (c === quoted) {
          closedQuote = true;
          valueEnd = i;
          closeToken = quoted;
          break;
        }
        i += 1;
      }
      if (!closedQuote) valueEnd = text.length;
    } else if (first === '"' || first === "'") {
      quoted = first;
      let i = valueStart + 1;
      while (i < text.length) {
        const c = text[i];
        if (c === '\\') {
          if (i + 1 >= text.length) { i += 1; break; }
          i += 2;
          continue;
        }
        if (c === quoted) { closedQuote = true; break; }
        i += 1;
      }
      valueEnd = closedQuote ? i : text.length;
      if (closedQuote) closeToken = quoted;
    } else if (first === '{' || first === '[') {
      // Normalize a pre-existing marker followed by junk (`[redacted]foo`) into one
      // marker (counted once because the value changed); an exact `[redacted]` value
      // is left untouched and not recounted below.
      if (first === '[' && text.startsWith(REDACTED, valueStart)) {
        let i = valueStart + REDACTED.length;
        while (i < text.length && !BARE_VALUE_STOP_RE.test(text[i])) i += 1;
        valueEnd = i;
      } else {
        valueEnd = scanStructuredValue(text, valueStart);
      }
    } else {
      let i = valueStart;
      while (i < text.length && !BARE_VALUE_STOP_RE.test(text[i])) i += 1;
      if (i < text.length && text[i] === ']' && text.slice(valueStart, i + 1).includes(REDACTED)) {
        i += 1;
        while (i < text.length && !BARE_VALUE_STOP_RE.test(text[i])) i += 1;
      }
      valueEnd = i;
    }
    const innerStart = quoted ? valueStart + (escapedQuoteValue ? 2 : 1) : valueStart;
    const rawValue = text.slice(innerStart, valueEnd);
    if (rawValue.length > 0 && rawValue !== REDACTED) {
      const isBearerScheme = normalizeFieldName(key) === 'authorization' && /^(?:bearer|basic)$/i.test(rawValue);
      if (!isBearerScheme) {
        count += 1;
        out += text.slice(last, m.index) + full;
        if (escapedQuoteValue) {
          const open = `\\${quoted}`;
          out += closedQuote ? `${open}${REDACTED}${closeToken}` : `${open}${REDACTED}`;
          last = closedQuote ? valueEnd + closeToken.length : text.length;
        } else if (closedQuote) {
          out += `${quoted}${REDACTED}${quoted}`;
          last = valueEnd + 1;
        } else if (quoted) {
          out += `${quoted}${REDACTED}`;
          last = text.length;
        } else {
          out += REDACTED;
          last = valueEnd;
        }
        fieldKeyRe.lastIndex = last;
        continue;
      }
    }
    // Skipped value: leave text untouched but do not rescan inside a closed quoted value.
    if (closedQuote) fieldKeyRe.lastIndex = valueEnd + closeToken.length;
    else if (valueEnd > fieldKeyRe.lastIndex) fieldKeyRe.lastIndex = valueEnd;
  }
  if (last === 0) return { text, count };
  out += text.slice(last);
  return { text: out, count };
}

export function redactText(input, options = {}) {
  if (typeof input !== 'string' || input.length === 0) return { text: input, count: 0 };
  const patterns = parseRedactPatterns(options?.patterns);
  let text = input;
  let count = 0;

  const replaceAll = (re, replacer) => {
    text = text.replace(re, (...args) => {
      count += 1;
      return replacer(...args);
    });
  };

  replaceAll(PEM_BLOCK_RE, () => REDACTED);
  replaceAll(PEM_HEADER_RE, () => REDACTED);
  replaceAll(URL_USERINFO_RE, (_match, scheme) => `${scheme}${REDACTED}@`);
  replaceAll(AUTH_HEADER_RE, (_match, prefix) => `${prefix}${REDACTED}`);
  text = text.replace(BARE_BEARER_RE, (match, prefix, token) => {
    if (!isLikelyBearerToken(prefix, token)) return match;
    count += 1;
    return `${prefix}${REDACTED}`;
  });
  replaceAll(JWT_RE, () => REDACTED);
  for (const re of KNOWN_PREFIX_RES) replaceAll(re, () => REDACTED);

  const fieldResult = redactTextFieldValues(text);
  text = fieldResult.text;
  count += fieldResult.count;

  // Each custom pattern runs only outside `[redacted]` markers, including markers
  // created by an earlier pattern in this same list, so a pattern matching inside a
  // fresh marker cannot produce nested `[[redacted]acted]` or double-count it.
  for (const re of patterns) {
    const replacer = (match) => {
      if (!match) return match;
      count += 1;
      return REDACTED;
    };
    if (!text.includes(REDACTED)) {
      text = text.replace(re, replacer);
      continue;
    }
    const segments = text.split(/(\[redacted\])/g);
    for (let i = 0; i < segments.length; i += 2) {
      segments[i] = segments[i].replace(re, replacer);
    }
    text = segments.join('');
  }

  text = text.replace(LONG_TOKEN_RE, (match, offset, fullText) => {
    if (isPathLikeSlashToken(match, offset, fullText)) {
      return match
        .split('/')
        .map((seg) => {
          if (seg.length < 32 || isSafeNonSecretToken(seg) || shannonEntropy(seg) < ENTROPY_THRESHOLD) return seg;
          count += 1;
          return REDACTED;
        })
        .join('/');
    }
    if (isSafeNonSecretToken(match, offset, fullText) || shannonEntropy(match) < ENTROPY_THRESHOLD) return match;
    count += 1;
    return REDACTED;
  });

  return { text, count };
}

const MAX_REDACT_DEPTH = 256;

function safeReadProperty(obj, key) {
  try {
    return { ok: true, value: obj[key] };
  } catch {
    return { ok: false, value: undefined };
  }
}

// Error-shaped copy with the same prototype (so `instanceof Error` and subclass checks hold)
// carrying the redacted fields, cause and own enumerable extras.
function redactedErrorCopy(original, fields, extras) {
  let proto = Error.prototype;
  try {
    proto = Object.getPrototypeOf(original) ?? Error.prototype;
  } catch {
    proto = Error.prototype;
  }
  const copy = Object.create(proto);
  for (const [key, val] of Object.entries(fields)) {
    Object.defineProperty(copy, key, {
      value: val,
      enumerable: !['name', 'message', 'stack', 'cause'].includes(key),
      configurable: true,
      writable: true,
    });
  }
  for (const [key, val] of extras) {
    Object.defineProperty(copy, key, { value: val, enumerable: true, configurable: true, writable: true });
  }
  return copy;
}

// Map keys are unique before redaction; two distinct keys can collapse to the same redacted
// value (e.g. both strings become "[redacted]"). Rename the later key so no entry is lost.
function uniqueMapKey(out, key, nextSuffix = null) {
  if (!out.has(key)) return key;
  let base;
  if (typeof key === 'string') {
    base = key;
  } else {
    try {
      base = String(key);
    } catch {
      base = '[UnserializableKey]';
    }
  }
  // Remember the next free suffix per base key so repeated collisions on the same base
  // stay O(1) amortized instead of rescanning from #2 every time.
  let n = nextSuffix?.get(base) ?? 2;
  let candidate = `${base}#${n}`;
  while (out.has(candidate)) {
    n += 1;
    candidate = `${base}#${n}`;
  }
  nextSuffix?.set(base, n + 1);
  return candidate;
}

function redactDeepWithPatterns(value, patterns, forceRedact = false, ancestors = null, depth = 0) {
  if (typeof value === 'string') {
    if (forceRedact) {
      if (value === REDACTED || value === '') return { value, count: 0 };
      return { value: REDACTED, count: 1 };
    }
    const { text, count } = redactText(value, { patterns });
    return { value: text, count };
  }
  if (typeof value === 'number') {
    if (forceRedact) return { value: REDACTED, count: 1 };
    return { value, count: 0 };
  }
  // Boxed scalars follow the same rule as their primitive value, so a boxed secret under a
  // sensitive key (e.g. new Map([['password', new Number(1234)]])) is redacted like 1234.
  if (value instanceof Number || value instanceof Boolean || value instanceof String) {
    const prim = value.valueOf();
    if (typeof prim === 'string') return redactDeepWithPatterns(prim, patterns, forceRedact, ancestors, depth);
    return forceRedact ? { value: REDACTED, count: 1 } : { value, count: 0 };
  }
  if (value === null || typeof value !== 'object') return { value, count: 0 };
  const stack = ancestors ?? new Set();
  if (stack.has(value)) return { value: '[Circular]', count: 0 };
  if (depth > MAX_REDACT_DEPTH) return { value: '[MaxDepth]', count: 0 };

  if (value instanceof Error) {
    const nameRead = safeReadProperty(value, 'name');
    const messageRead = safeReadProperty(value, 'message');
    const stackRead = safeReadProperty(value, 'stack');
    const name = typeof nameRead.value === 'string' && nameRead.value ? nameRead.value : 'Error';
    const rawMessage = messageRead.ok
      ? (typeof messageRead.value === 'string' ? messageRead.value : String(messageRead.value ?? ''))
      : '';
    const rawStack = stackRead.ok && typeof stackRead.value === 'string'
      ? stackRead.value
      : `${name}: ${rawMessage}`;
    if (forceRedact) {
      // Forced copy: name/message/stack collapse to [redacted], while cause and own extras are
      // kept redacted in depth exactly like the non-forced path, so a direct caller never sees an
      // unredacted cause/extra and the count reflects everything that was scrubbed.
      stack.add(value);
      try {
        let count = 1;
        let hasCause = false;
        let causeValue;
        if ('cause' in value) {
          const causeRead = safeReadProperty(value, 'cause');
          if (causeRead.ok && causeRead.value !== undefined) {
            const causeRes = redactDeepWithPatterns(causeRead.value, patterns, true, stack, depth + 1);
            count += causeRes.count;
            hasCause = true;
            causeValue = causeRes.value;
          }
        }
        let extraKeys = [];
        try {
          extraKeys = Object.keys(value);
        } catch {
          extraKeys = [];
        }
        const extras = [];
        for (const key of extraKeys) {
          if (key === 'name' || key === 'message' || key === 'stack' || key === 'cause') continue;
          const itemRead = safeReadProperty(value, key);
          if (!itemRead.ok) continue;
          const extraRes = redactDeepWithPatterns(itemRead.value, patterns, true, stack, depth + 1);
          count += extraRes.count;
          extras.push([key, extraRes.value]);
        }
        return {
          value: redactedErrorCopy(
            value,
            {
              name,
              message: REDACTED,
              stack: REDACTED,
              ...(hasCause ? { cause: causeValue } : {}),
            },
            extras,
          ),
          count,
        };
      } finally {
        stack.delete(value);
      }
    }
    stack.add(value);
    try {
      const msgRes = redactText(rawMessage, { patterns });
      const stackRes = redactText(rawStack, { patterns });
      let count = msgRes.count + stackRes.count;
      let changed = count > 0;
      // Traverse cause and own enumerable extras so secrets in them are counted and never
      // survive a later serializer/spill step. The redacted result stays an Error instance:
      // direct callers keep cause and extras (redacted), while the serializer still emits the
      // documented name/message/stack shape.
      let hasCause = false;
      let causeValue;
      if ('cause' in value) {
        const causeRead = safeReadProperty(value, 'cause');
        if (causeRead.ok && causeRead.value !== undefined) {
          const causeRes = redactDeepWithPatterns(causeRead.value, patterns, forceRedact, stack, depth + 1);
          if (causeRes.count > 0) {
            count += causeRes.count;
            changed = true;
          }
          hasCause = true;
          causeValue = causeRes.value;
        }
      }
      let extraKeys = [];
      try {
        extraKeys = Object.keys(value);
      } catch {
        extraKeys = [];
      }
      const extras = [];
      for (const key of extraKeys) {
        if (key === 'name' || key === 'message' || key === 'stack' || key === 'cause') continue;
        const itemRead = safeReadProperty(value, key);
        if (!itemRead.ok) continue;
        const item = itemRead.value;
        const sensitive = isSensitiveFieldName(key);
        if (sensitive && (typeof item === 'string' || typeof item === 'number')) {
          if (item !== REDACTED && item !== '') {
            count += 1;
            changed = true;
            extras.push([key, REDACTED]);
          } else {
            extras.push([key, item]);
          }
          continue;
        }
        const extraRes = redactDeepWithPatterns(item, patterns, forceRedact || sensitive, stack, depth + 1);
        if (extraRes.count > 0) {
          count += extraRes.count;
          changed = true;
        }
        extras.push([key, extraRes.value]);
      }
      if (!changed) return { value, count: 0 };
      return {
        value: redactedErrorCopy(
          value,
          {
            name,
            message: msgRes.text,
            stack: stackRes.text,
            ...(hasCause ? { cause: causeValue } : {}),
          },
          extras,
        ),
        count,
      };
    } finally {
      stack.delete(value);
    }
  }

  if (value instanceof Map) {
    stack.add(value);
    try {
      let count = 0;
      let changed = false;
      const out = new Map();
      const nextSuffix = new Map();
      for (const [rawKey, item] of value.entries()) {
        let key = rawKey;
        // Sensitivity is decided on the ORIGINAL key: redacting the key text (e.g. a custom
        // `token` pattern turning it into `[redacted]`) must not disable value protection.
        const keySensitive = typeof rawKey === 'string' && isSensitiveFieldName(rawKey);
        if (typeof rawKey === 'string') {
          // A sensitive parent field forces every string key through the force-redact path.
          if (forceRedact) {
            if (rawKey !== REDACTED && rawKey !== '') {
              key = REDACTED;
              count += 1;
              changed = true;
            }
          } else {
            const keyRes = redactText(rawKey, { patterns });
            key = keyRes.text;
            if (keyRes.count > 0) {
              count += keyRes.count;
              changed = true;
            }
          }
        } else {
          const keyRes = redactDeepWithPatterns(rawKey, patterns, forceRedact, stack, depth + 1);
          key = keyRes.value;
          if (keyRes.count > 0) {
            count += keyRes.count;
            changed = true;
          }
        }
        const outputKey = uniqueMapKey(out, key, nextSuffix);
        const sensitive = keySensitive;
        if (sensitive && (typeof item === 'string' || typeof item === 'number')) {
          if (item === REDACTED || item === '') {
            out.set(outputKey, item);
            continue;
          }
          out.set(outputKey, REDACTED);
          count += 1;
          changed = true;
          continue;
        }
        const res = redactDeepWithPatterns(item, patterns, forceRedact || sensitive, stack, depth + 1);
        if (res.count > 0) {
          count += res.count;
          changed = true;
        }
        out.set(outputKey, res.value);
      }
      return { value: changed ? out : value, count };
    } finally {
      stack.delete(value);
    }
  }

  if (value instanceof Set) {
    stack.add(value);
    try {
      let count = 0;
      let changed = false;
      const out = new Set();
      for (const item of value.values()) {
        const res = redactDeepWithPatterns(item, patterns, forceRedact, stack, depth + 1);
        if (res.count > 0) {
          count += res.count;
          changed = true;
        }
        out.add(res.value);
      }
      return { value: changed ? out : value, count };
    } finally {
      stack.delete(value);
    }
  }

  if (Array.isArray(value)) {
    stack.add(value);
    try {
      let count = 0;
      let changed = false;
      const out = [];
      for (let i = 0; i < value.length; i += 1) {
        const itemRead = safeReadProperty(value, i);
        if (!itemRead.ok) {
          out.push(undefined);
          continue;
        }
        const res = redactDeepWithPatterns(itemRead.value, patterns, forceRedact, stack, depth + 1);
        if (res.count > 0) {
          count += res.count;
          changed = true;
        }
        out.push(res.value);
      }
      return { value: changed ? out : value, count };
    } finally {
      stack.delete(value);
    }
  }

  stack.add(value);
  try {
    let count = 0;
    let changed = false;
    const out = {};
    let keys = [];
    try {
      keys = Object.keys(value);
    } catch {
      keys = [];
    }
    const setOwn = (key, val) => Object.defineProperty(out, key, {
      value: val,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    for (const key of keys) {
      const itemRead = safeReadProperty(value, key);
      if (!itemRead.ok) continue;
      const item = itemRead.value;
      const sensitive = isSensitiveFieldName(key);
      if (sensitive && (typeof item === 'string' || typeof item === 'number')) {
        if (item === REDACTED || item === '') {
          setOwn(key, item);
          continue;
        }
        setOwn(key, REDACTED);
        count += 1;
        changed = true;
        continue;
      }
      // A sensitive key hides every scalar leaf under it, whatever its shape.
      const res = redactDeepWithPatterns(item, patterns, forceRedact || sensitive, stack, depth + 1);
      if (res.count > 0) {
        count += res.count;
        changed = true;
      }
      setOwn(key, res.value);
    }
    return { value: changed ? out : value, count };
  } finally {
    stack.delete(value);
  }
}

export function redactDeep(value, options = {}) {
  const patterns = parseRedactPatterns(options?.patterns);
  return redactDeepWithPatterns(value, patterns);
}
