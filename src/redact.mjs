// Secret-redaction boundary: scrubs known credential prefixes, PEM private keys,
// URL userinfo and high-entropy long tokens from envelope content that leaves
// the process (spill files and bounded previews). Zero dependencies.

export const REDACTED = '[redacted]';
export const ENTROPY_THRESHOLD = 4.2;

// Order matters: composed secrets are redacted before their parts so a single
// credential is counted once (PEM block before its base64 body, URL userinfo
// and Authorization headers before JWTs/prefixes, and known prefixes before
// generic entropy scan).
const PEM_BLOCK_RE = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/g;
const PEM_HEADER_RE = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g;
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s:@/]+):([^\s@/]+)@/gi;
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
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
];
const LONG_TOKEN_RE = /[A-Za-z0-9+/=_-]{32,}/g;
const POSIX_ROOT_PATH_RE = /^\/(?:[a-z][a-z0-9._-]*|Users|Volumes|System|Library|Applications|Network|Developer)\//;
const URL_OR_WIN_PATH_PREFIX_RE = /(?:^|[\s"'`=(,;[{])(?:[a-z][a-z0-9+.-]*:\/\/|@|[A-Za-z]:\/)[^\s"'`=(,;[{]*$/i;
const POSIX_PATH_PREFIX_RE = /(?:^|[\s"'`=(,;[{])\/(?:[a-z][a-z0-9._-]*|Users|Volumes|System|Library|Applications|Network|Developer)\/[^\s"'`=(,;[{]*$/;
const WINDOWS_DRIVE_PREFIX_RE = /(?:^|[\s"'`=(,;[{])[A-Za-z]:$/;
const KEY_PREFIX_RE = /^[A-Za-z0-9_-]{1,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_SHA_RE = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;

function isSafeNonSecretToken(token) {
  if (UUID_RE.test(token) || HEX_SHA_RE.test(token)) return true;
  // Generated artifact names join short words and numbers with hyphens (spill files like
  // save-<label>-<timestamp>-<pid>-<hex>); random secrets are not segmented that way.
  if (/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+){3,}$/.test(token)) {
    const segments = token.split('-');
    if (segments.every((s) => s.length <= 24)) return true;
  }
  const eq = token.indexOf('=');
  if (eq > 0 && eq < token.length - 1 && KEY_PREFIX_RE.test(token.slice(0, eq))) {
    const rhs = token.slice(eq + 1);
    if (UUID_RE.test(rhs) || HEX_SHA_RE.test(rhs)) return true;
  }
  return false;
}

// Absolute POSIX paths (`/var/folders/...`), forward-slash Windows paths (`C:/...`),
// and URL path tails (including tails split after `.` such as `/.gemini/...` or
// `/my.repo/...`) contain `/` without `+`/`=`. Inspect each `/`-separated segment
// for those so paths/URLs stay readable while standalone base64/compound secrets
// containing `/` (including slash-prefixed AWS secret keys) are still scrubbed.
function isPathLikeSlashToken(match, offset, fullText) {
  if (!match.includes('/') || match.includes('+') || match.includes('=')) return false;
  if (POSIX_ROOT_PATH_RE.test(match)) return true;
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

export function redactText(input) {
  if (typeof input !== 'string' || input.length === 0) return { text: input, count: 0 };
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
    if (isSafeNonSecretToken(match) || shannonEntropy(match) < ENTROPY_THRESHOLD) return match;
    count += 1;
    return REDACTED;
  });

  return { text, count };
}

export function redactDeep(value) {
  if (typeof value === 'string') {
    const { text, count } = redactText(value);
    return { value: text, count };
  }
  if (Array.isArray(value)) {
    let count = 0;
    let changed = false;
    const out = value.map((item) => {
      const res = redactDeep(item);
      if (res.count > 0) {
        count += res.count;
        changed = true;
      }
      return res.value;
    });
    return { value: changed ? out : value, count };
  }
  if (value && typeof value === 'object') {
    let count = 0;
    let changed = false;
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      const res = redactDeep(item);
      if (res.count > 0) {
        count += res.count;
        changed = true;
      }
      out[key] = res.value;
    }
    return { value: changed ? out : value, count };
  }
  return { value, count: 0 };
}
