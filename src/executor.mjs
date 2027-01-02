// Shared execution core: own the console capture, spill envelope and optional
// timeout/abort so the CLI front-end (run.mjs) and the MCP front-end
// (mcp-server.mjs) run exactly the same program semantics.
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { rename as renameAsync } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import { inspect } from 'node:util';
import vm from 'node:vm';
import { stripInheritedAuditKey } from './audit.mjs';
import { findClosestMatch, mergeSignals, RESOLVED_EXEC_SYM, resolveExecutable, tokenEstimate } from './core.mjs';
import { QUOTA_BUDGET, isQuotaErrorCode } from './quota.mjs';
import { createSessionState, isStateLimitErrorCode } from './session-state.mjs';
import { EXEC_POLICY_DENIED, READONLY_POLICY_BLOCKED } from './policy.mjs';
import { parseRedactPatterns, redactDeep } from './redact.mjs';
import { projectEnvelopeResult } from './project.mjs';
import { safeJsonStringify } from './serializer.mjs';
import { errorNext } from './error-next.mjs';
import { computeEnvelopeSavingsWithText } from './savings.mjs';
import { JSON_ENVELOPE_MARKER } from './envelope-marker.mjs';
import {
  buildSyntaxProbeProgram,
  buildUserProgramBody,
  CODE_BODY_WRAPPER_LINES,
  CODE_FUNCTION_PARAMS,
  SYNTAX_PROBE_WRAPPER_LINES,
} from './program-wrapper.mjs';
import {
  ensureOutDir,
  listRecentSpillSiblings,
  listSpills,
  normalizeOutConfig,
  pruneSpillDir,
  resolveOutDirConfig,
  resolveSpillTarget,
  searchSpill,
  parseSpillSaveMaxBytes,
  sanitizeSpillLabel,
  SpillSecurityError,
  writeSpillArtifact,
} from './spill.mjs';
import {
  parseSandboxMode,
  SandboxConfigError,
  SandboxEscapeError,
  SandboxImportError,
  SandboxUnavailableError,
} from './sandbox/index.mjs';
import { BUILTIN_PLUGIN_NAMES, execJson, execResult, execTool, mapBounded, ToolCallError } from './tools.mjs';

const SANDBOX_FILE_IMPORT_ERROR_MSG = '--sandbox quickjs only supports single-file <program.mjs> modules without import/re-export syntax (use export default async function run(...)); workaround: remove imports or pass an async body via --body-file <file>, -e "<js>", stdin (-), or MCP run_code';
const SANDBOX_ESM_SYNTAX_ERROR_MSG = '--sandbox quickjs does not support ESM import/export syntax; workaround: remove import/export and pass an async body via --body-file <file>, -e "<js>", stdin (-), or MCP run_code';
const REGEX_PRE_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'await', 'yield', 'else', 'do',
]);

function canStartRegex(prevToken) {
  return prevToken === '' || '([{,;:!?=+-*%&|^~<>'.includes(prevToken) || REGEX_PRE_KEYWORDS.has(prevToken);
}

function maskJsSourceForModuleScan(src) {
  const n = src.length;
  const out = new Array(n);
  const depths = new Uint16Array(n);
  let depth = 0;
  let i = 0;
  let prevToken = '';
  const tplBraceStack = [];

  const pushCh = (idx, ch, d) => {
    out[idx] = ch;
    depths[idx] = d;
  };
  const spaceCh = (idx, ch, d) => {
    out[idx] = (ch === '\n' || ch === '\r') ? ch : ' ';
    depths[idx] = d;
  };

  while (i < n) {
    const ch = src[i];
    const next = i + 1 < n ? src[i + 1] : '';

    // Line comment
    if (ch === '/' && next === '/') {
      while (i < n && src[i] !== '\n' && src[i] !== '\r') {
        spaceCh(i, src[i], depth);
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      spaceCh(i, ch, depth);
      spaceCh(i + 1, next, depth);
      i += 2;
      while (i < n) {
        if (src[i] === '*' && src[i + 1] === '/') {
          spaceCh(i, '*', depth);
          spaceCh(i + 1, '/', depth);
          i += 2;
          break;
        }
        spaceCh(i, src[i], depth);
        i += 1;
      }
      continue;
    }

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      pushCh(i, ch, depth);
      i += 1;
      while (i < n) {
        const c = src[i];
        if (c === '\\') {
          spaceCh(i, c, depth);
          if (i + 1 < n) {
            spaceCh(i + 1, src[i + 1], depth);
            i += 2;
          } else {
            i += 1;
          }
          continue;
        }
        if (c === quote) {
          pushCh(i, c, depth);
          i += 1;
          break;
        }
        spaceCh(i, c, depth);
        i += 1;
      }
      prevToken = 'lit';
      continue;
    }

    // Template literal (including nested ${...})
    if (ch === '`') {
      pushCh(i, '`', depth);
      i += 1;
      while (i < n) {
        const c = src[i];
        if (c === '\\') {
          spaceCh(i, c, depth);
          if (i + 1 < n) {
            spaceCh(i + 1, src[i + 1], depth);
            i += 2;
          } else {
            i += 1;
          }
          continue;
        }
        if (c === '$' && src[i + 1] === '{') {
          pushCh(i, '$', depth);
          pushCh(i + 1, '{', depth);
          tplBraceStack.push(depth);
          depth += 1;
          i += 2;
          prevToken = '{';
          break;
        }
        if (c === '`') {
          pushCh(i, '`', depth);
          i += 1;
          prevToken = 'lit';
          break;
        }
        spaceCh(i, c, depth);
        i += 1;
      }
      continue;
    }

    // Regex literal
    if (ch === '/' && canStartRegex(prevToken)) {
      pushCh(i, '/', depth);
      i += 1;
      let inClass = false;
      while (i < n) {
        const c = src[i];
        if (c === '\\') {
          spaceCh(i, c, depth);
          if (i + 1 < n) {
            spaceCh(i + 1, src[i + 1], depth);
            i += 2;
          } else {
            i += 1;
          }
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']' && inClass) inClass = false;
        else if (c === '/' && !inClass) {
          pushCh(i, '/', depth);
          i += 1;
          while (i < n && /[a-z]/i.test(src[i])) {
            pushCh(i, src[i], depth);
            i += 1;
          }
          break;
        } else if (c === '\n' || c === '\r') {
          break;
        }
        spaceCh(i, c, depth);
        i += 1;
      }
      prevToken = 'lit';
      continue;
    }

    if (ch === '{') {
      pushCh(i, ch, depth);
      depth += 1;
      i += 1;
      prevToken = '{';
      continue;
    }

    if (ch === '}') {
      depth = Math.max(0, depth - 1);
      pushCh(i, ch, depth);
      i += 1;
      if (tplBraceStack.length > 0 && tplBraceStack[tplBraceStack.length - 1] === depth) {
        tplBraceStack.pop();
        // Resume template literal body
        while (i < n) {
          const c = src[i];
          if (c === '\\') {
            spaceCh(i, c, depth);
            if (i + 1 < n) {
              spaceCh(i + 1, src[i + 1], depth);
              i += 2;
            } else {
              i += 1;
            }
            continue;
          }
          if (c === '$' && src[i + 1] === '{') {
            pushCh(i, '$', depth);
            pushCh(i + 1, '{', depth);
            tplBraceStack.push(depth);
            depth += 1;
            i += 2;
            prevToken = '{';
            break;
          }
          if (c === '`') {
            pushCh(i, '`', depth);
            i += 1;
            prevToken = 'lit';
            break;
          }
          spaceCh(i, c, depth);
          i += 1;
        }
      } else {
        prevToken = '}';
      }
      continue;
    }

    pushCh(i, ch, depth);
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < n && /[\w$]/.test(src[end])) {
        pushCh(end, src[end], depth);
        end += 1;
      }
      prevToken = src.slice(i, end);
      i = end;
      continue;
    }
    if (!/\s/.test(ch)) {
      prevToken = ch;
    }
    i += 1;
  }

  return { masked: out.join(''), depths };
}

function prepareQuickJSSingleFileModule(fileSource, { allowExec = false } = {}) {
  let cleaned = String(fileSource ?? '').replace(/^\uFEFF/, '');
  if (cleaned.startsWith('#!')) {
    cleaned = cleaned.replace(/^#![^\r\n]*/, (m) => ' '.repeat(m.length));
  }
  if (!cleaned.trim()) throw new Error('program file is empty');

  const { masked, depths } = maskJsSourceForModuleScan(cleaned);

  const importRe = /(?<![.$\w])import(?![$\w])(?!\s*:)/g;
  if (importRe.test(masked)) {
    throw new SandboxImportError(SANDBOX_FILE_IMPORT_ERROR_MSG);
  }

  const returnRe = /(?<![.$\w])return(?![$\w])(?!\s*:)/g;
  for (const rm of masked.matchAll(returnRe)) {
    if (depths[rm.index] === 0) {
      throw new SyntaxError('Illegal return statement');
    }
  }

  const defaultExports = [];
  const exportRe = /(?<![.$\w])export(?![$\w])(?!\s*:)/g;
  for (const em of masked.matchAll(exportRe)) {
    if (depths[em.index] !== 0) {
      throw new SandboxImportError(SANDBOX_FILE_IMPORT_ERROR_MSG);
    }
    const dm = masked.slice(em.index + 6).match(/^\s+default(?![$\w])/);
    if (!dm) {
      throw new SandboxImportError(SANDBOX_FILE_IMPORT_ERROR_MSG);
    }
    defaultExports.push({ start: em.index, defaultEnd: em.index + 6 + dm[0].length });
  }

  if (defaultExports.length !== 1) {
    throw new SandboxImportError(SANDBOX_FILE_IMPORT_ERROR_MSG);
  }

  const { start, defaultEnd } = defaultExports[0];
  const tailMasked = masked.slice(defaultEnd);
  let rewritten;
  let exportBinding;

  const namedDecl = tailMasked.match(/^\s*(?:(?:async\s+)?function(?:\s*\*)?|class)\s+([A-Za-z_$][\w$]*)\b/);
  const anonFnDecl = !namedDecl && tailMasked.match(/^(\s*(?:async\s+)?function(?:\s*\*)?)(\s*\()/);

  if (namedDecl) {
    rewritten = cleaned.slice(0, start) + cleaned.slice(defaultEnd);
    exportBinding = namedDecl[1];
  } else if (anonFnDecl) {
    const fnHeadEnd = defaultEnd + anonFnDecl[1].length;
    rewritten = `${cleaned.slice(0, start)}${cleaned.slice(defaultEnd, fnHeadEnd)} __codemode_default_export__${cleaned.slice(fnHeadEnd)}`;
    exportBinding = '__codemode_default_export__';
  } else {
    rewritten = `${cleaned.slice(0, start)}const __codemode_default_export__ = ${cleaned.slice(defaultEnd)}`;
    exportBinding = '__codemode_default_export__';
  }

  const ctxMembers = allowExec
    ? 'tools, args, mapBounded, execTool, execJson, execResult, spill, state, listTools, callTool, console'
    : 'tools, args, mapBounded, spill, state, listTools, callTool, console';
  return [
    `const __codemode_ctx__ = { ${ctxMembers} };`,
    'const __codemode_entry__ = await (async () => {',
    rewritten,
    `;return ${exportBinding};`,
    '})();',
    "if (typeof __codemode_entry__ !== 'function') {",
    "  throw new TypeError('program must export a default function');",
    '}',
    'return await __codemode_entry__(__codemode_ctx__);',
  ].join('\n');
}

export { ensureOutDir, listSpills, resolveOutDirConfig, searchSpill, SpillSecurityError };

export const DEFAULT_MCP_MAX_CHARS = 32_000;
export const DEFAULT_MAX_CHARS = DEFAULT_MCP_MAX_CHARS;
export const DEFAULT_CLI_MAX_CHARS = 8_000;
export const DEFAULT_CLI_MAX_BYTES = 8_192;
export const DEFAULT_CLI_SPILL_THRESHOLD_BYTES = 4_096;
export const MIN_MAX_CHARS = 200;

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const MODULE_SYNTAX_RE = /cannot use import statement outside a module|unexpected (?:token|keyword) 'export'|cannot use 'import\.meta' outside a module|import\.meta is only valid inside modules|unexpected (?:identifier|string literal|token '[{*]')[^]*import call expects/i;

export class ProcessExitBlockedError extends Error {
  constructor(code = 0, label = 'run_code') {
    let normalized = 0;
    if (code !== undefined && code !== null && code !== '') {
      try {
        const parsed = Number(code);
        if (Number.isInteger(parsed)) normalized = parsed;
      } catch {
        normalized = 0;
      }
    }
    super(`process.exit(${normalized}) is not allowed inside ${label}`);
    this.name = 'ProcessExitBlockedError';
    this.exitCode = normalized;
  }
}

export class ExecutionTimeoutError extends Error {
  constructor(timeoutMs, label = 'run_code') {
    super(`${label} timed out after ${timeoutMs}ms`);
    this.name = 'ExecutionTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

const executionContext = new AsyncLocalStorage();
let activeRuns = 0;
let activeIsolatedRuns = 0;
let savedConsole = null;
let savedStdoutWrite = null;
let savedProcessExit = null;

function parseLimit(raw, fallback = DEFAULT_MAX_CHARS) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

// Env/config budget: floored at MIN_MAX_CHARS so bounded envelopes stay valid JSON.
export function parseMaxChars(raw = process.env.CODEMODE_MAX_OUTPUT_CHARS, fallback = DEFAULT_MAX_CHARS) {
  const n = parseLimit(raw, fallback);
  return Math.max(MIN_MAX_CHARS, n);
}

export function parseNoSpillEnv(raw = process.env.CODEMODE_NO_SPILL) {
  if (raw === undefined || raw === null) return false;
  const norm = String(raw).trim().toLowerCase();
  return norm === '1' || norm === 'true' || norm === 'yes';
}

export function exceedsOutputLimit(text, maxChars, maxBytes = null) {
  if (text.length > maxChars) return true;
  if (Number.isFinite(maxBytes) && maxBytes > 0) {
    return Buffer.byteLength(text, 'utf8') > maxBytes;
  }
  return false;
}

const WINDOWS_RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

async function renameWithRetry(src, dest) {
  if (process.platform !== 'win32') {
    await renameAsync(src, dest);
    return;
  }
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      await renameAsync(src, dest);
      return;
    } catch (err) {
      if (!WINDOWS_RETRYABLE_RENAME_CODES.has(err?.code) || attempt === 4) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 15 * (2 ** (attempt - 1))));
    }
  }
}

export function applyEnvelopeRedaction(envelope, redact = true, redactPatterns = [], initialCount = 0) {
  if (!redact) return envelope;
  const patterns = parseRedactPatterns(redactPatterns);
  let count = Number.isInteger(initialCount) && initialCount > 0 ? initialCount : 0;
  const value = { ...envelope };
  for (const key of ['logs', 'result', 'error']) {
    if (value[key] === undefined) continue;
    const res = redactDeep(value[key], { patterns });
    count += res.count;
    if (res.count > 0) value[key] = res.value;
  }
  if (count === 0) return envelope;
  const baseStats = value.stats && typeof value.stats === 'object' ? value.stats : {};
  return { ...value, stats: { ...baseStats, redaction: { count } } };
}

export { safeJsonStringify };

function sliceUtf8Head(buf, maxBytes) {
  if (maxBytes <= 0) return '';
  let end = Math.min(maxBytes, buf.length);
  while (end > 0 && end < buf.length && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

function sliceUtf8Tail(buf, maxBytes) {
  if (maxBytes <= 0) return '';
  let start = Math.max(0, buf.length - maxBytes);
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString('utf8');
}

function sliceCharsHeadSafe(text, maxChars) {
  if (maxChars <= 0) return '';
  let end = Math.min(maxChars, text.length);
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

function sliceCharsTailSafe(text, maxChars) {
  if (maxChars <= 0) return '';
  let start = Math.max(0, text.length - maxChars);
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  }
  return text.slice(start);
}

export function boundOutput(text, maxChars = parseMaxChars(), maxBytes = null) {
  const limit = parseLimit(maxChars);
  const byteLimit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : null;
  if (!exceedsOutputLimit(text, limit, byteLimit)) return { text, truncated: false };
  const markerFor = (omitted) => `\n… code mode output truncated: ${omitted} chars omitted …\n`;
  const markerTooBig = (marker, bytes) => limit <= marker.length || (byteLimit !== null && byteLimit <= bytes);
  const probeMarker = markerFor(text.length);
  if (markerTooBig(probeMarker, Buffer.byteLength(probeMarker, 'utf8'))) {
    let out = sliceCharsHeadSafe(text, limit);
    if (byteLimit !== null && Buffer.byteLength(out, 'utf8') > byteLimit) {
      out = sliceUtf8Head(Buffer.from(out, 'utf8'), byteLimit);
    }
    return { text: out, truncated: true };
  }
  let omitted = Math.max(0, text.length - Math.max(0, limit - probeMarker.length));
  let headStr = '';
  let tailStr = '';
  for (let pass = 0; pass < 8; pass += 1) {
    const marker = markerFor(omitted);
    const markerBytes = Buffer.byteLength(marker, 'utf8');
    if (markerTooBig(marker, markerBytes)) break;
    const budgetChars = Math.max(0, limit - marker.length);
    const headChars = Math.ceil(budgetChars / 2);
    const tailChars = budgetChars - headChars;
    headStr = sliceCharsHeadSafe(text, headChars);
    tailStr = sliceCharsTailSafe(text, tailChars);
    if (byteLimit !== null) {
      const budgetBytes = Math.max(0, byteLimit - markerBytes);
      const headBytes = Math.ceil(budgetBytes / 2);
      const tailBytes = budgetBytes - headBytes;
      if (Buffer.byteLength(headStr, 'utf8') > headBytes) {
        headStr = sliceUtf8Head(Buffer.from(headStr, 'utf8'), headBytes);
      }
      if (Buffer.byteLength(tailStr, 'utf8') > tailBytes) {
        tailStr = sliceUtf8Tail(Buffer.from(tailStr, 'utf8'), tailBytes);
      }
    }
    const actualOmitted = Math.max(0, text.length - headStr.length - tailStr.length);
    if (actualOmitted === omitted) break;
    omitted = actualOmitted;
  }
  omitted = Math.max(0, text.length - headStr.length - tailStr.length);
  let output = headStr + markerFor(omitted) + tailStr;
  // Surrogate/byte clipping or a digit-count bump on the last pass can leave the
  // result a few units over budget; shrink the preview while keeping the prefix and
  // suffix balanced and recompute the exact omitted count in the marker.
  while (exceedsOutputLimit(output, limit, byteLimit) && (headStr.length > 0 || tailStr.length > 0)) {
    const excessChars = Math.max(1, output.length - limit);
    const excessBytes = byteLimit === null ? 0 : Math.max(0, Buffer.byteLength(output, 'utf8') - byteLimit);
    const cutTarget = Math.max(1, excessChars, excessBytes);
    // Trim the longer side so head and tail stay balanced while the marker is recomputed.
    if (tailStr.length > 0 && (headStr.length === 0 || tailStr.length >= headStr.length)) {
      let cut = Math.min(tailStr.length, cutTarget);
      if (cut < tailStr.length) {
        const last = tailStr.charCodeAt(cut - 1);
        const next = tailStr.charCodeAt(cut);
        if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) cut += 1;
      }
      tailStr = tailStr.slice(cut);
    } else if (headStr.length > 0) {
      let cut = Math.min(headStr.length, cutTarget);
      if (cut < headStr.length) {
        const beforeIt = headStr.charCodeAt(headStr.length - cut - 1);
        const firstKept = headStr.charCodeAt(headStr.length - cut);
        if (beforeIt >= 0xd800 && beforeIt <= 0xdbff && firstKept >= 0xdc00 && firstKept <= 0xdfff) cut += 1;
      }
      headStr = headStr.slice(0, headStr.length - cut);
    } else {
      break;
    }
    omitted = Math.max(0, text.length - headStr.length - tailStr.length);
    output = headStr + markerFor(omitted) + tailStr;
  }
  return { text: output, truncated: true };
}

const MAX_BOUNDED_ERROR_MESSAGE_CHARS = 400;
const MAX_BOUNDED_TOOL_NAME_CHARS = 120;
const MAX_ERROR_STACK_CHARS = 4000;

export function parseIncludeStackEnv(raw = process.env.CODEMODE_INCLUDE_STACK) {
  if (raw === undefined || raw === null) return false;
  const norm = String(raw).trim().toLowerCase();
  return norm === '1' || norm === 'true' || norm === 'yes';
}

function capStack(stack) {
  if (typeof stack !== 'string' || !stack) return undefined;
  return stack.length <= MAX_ERROR_STACK_CHARS
    ? stack
    : `${stack.slice(0, MAX_ERROR_STACK_CHARS - 1)}…`;
}

function summarizeErrorForBoundedEnvelope(error) {
  if (!error || typeof error !== 'object') return error;
  const message = typeof error.message === 'string'
    ? (error.message.length <= MAX_BOUNDED_ERROR_MESSAGE_CHARS
      ? error.message
      : `${error.message.slice(0, MAX_BOUNDED_ERROR_MESSAGE_CHARS)}…`)
    : String(error.message ?? '');
  return {
    kind: typeof error.kind === 'string' ? error.kind.slice(0, 64) : 'exception',
    ...(typeof error.name === 'string' && error.name ? { name: error.name.slice(0, 64) } : {}),
    ...(typeof error.code === 'string' && error.code ? { code: error.code.slice(0, 64) } : {}),
    ...(typeof error.toolName === 'string' ? { toolName: error.toolName.slice(0, MAX_BOUNDED_TOOL_NAME_CHARS) } : {}),
    message,
  };
}

const DEFAULT_RESULT_HEAD_MAX_CHARS = 512;
const MAX_SHAPE_KEYS = 20;
const MAX_SHAPE_KEY_LEN = 64;

function extractBoundedKeys(obj) {
  const keys = [];
  let truncatedKeys = false;
  for (const k in obj) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
    if (keys.length >= MAX_SHAPE_KEYS) {
      truncatedKeys = true;
      break;
    }
    keys.push(k.length <= MAX_SHAPE_KEY_LEN ? k : `${sliceCharsHeadSafe(k, MAX_SHAPE_KEY_LEN - 1)}…`);
  }
  return { keys, truncatedKeys };
}

export function buildResultShape(result) {
  if (result === undefined) return null;
  if (result === null) return { type: 'null' };
  try {
    if (ArrayBuffer.isView(result)) {
      return { type: 'bytes', length: result.byteLength };
    }
    if (Array.isArray(result)) {
      const shape = { type: 'array', length: result.length };
      if (result.length > 0) {
        const first = result[0];
        if (first !== null && typeof first === 'object' && !Array.isArray(first) && !ArrayBuffer.isView(first)) {
          const { keys, truncatedKeys } = extractBoundedKeys(first);
          shape.itemKeys = keys;
          shape.truncatedItemKeys = truncatedKeys;
        }
      }
      return shape;
    }
    if (typeof result === 'object') {
      const { keys, truncatedKeys } = extractBoundedKeys(result);
      return { type: 'object', keys, truncatedKeys };
    }
    if (typeof result === 'string') {
      return { type: 'string', length: result.length };
    }
    return { type: typeof result };
  } catch {
    return null;
  }
}

function buildResultHead(result, maxChars, serializedText = null) {
  if (result === undefined || result === null) return null;
  const budget = Math.min(DEFAULT_RESULT_HEAD_MAX_CHARS, Math.floor(maxChars * 0.25));
  if (!Number.isFinite(budget) || budget < 32) return null;
  let raw;
  try {
    raw = typeof serializedText === 'string'
      ? serializedText
      : (typeof result === 'string' ? result : safeJsonStringify(result));
  } catch {
    return null;
  }
  if (!raw) return null;
  if (raw.length <= budget) {
    return { head: raw, partial: false };
  }
  return { head: `${sliceCharsHeadSafe(raw, budget - 1)}…`, partial: true };
}

export function sanitizeSingleLineHint(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

export function compactErrorHint(envelope) {
  if (!envelope || typeof envelope !== 'object') return null;
  if (envelope.ok) {
    if (envelope.truncated) {
      return envelope.spill?.path
        ? 'Truncated; inspect spill.path with spill.read() or spill.grep().'
        : 'Truncated; raise CODEMODE_MAX_OUTPUT_CHARS or filter output.';
    }
    return null;
  }
  if (envelope.timedOut || envelope.error?.kind === 'timeout') {
    return errorNext('TIMEOUT');
  }
  if (envelope.cancelled) {
    return 'Run was cancelled; retry if still needed.';
  }
  const code = envelope.error?.code;
  const msg = typeof envelope.error?.message === 'string' ? envelope.error.message : '';
  if (code === 'ENOENT' || /\bENOENT\b/.test(msg)) {
    return 'Command or file not found; verify PATH or pass an absolute path.';
  }
  if (code === 'EACCES' || code === 'EPERM' || /\b(?:EACCES|EPERM)\b/.test(msg)) {
    return 'Permission denied; check file mode or directory access.';
  }
  if (
    code === 'ECONNREFUSED'
    || code === 'ENOTFOUND'
    || code === 'ECONNRESET'
    || code === 'EHOSTUNREACH'
    || /\b(?:ECONNREFUSED|ENOTFOUND|ECONNRESET|EHOSTUNREACH)\b/.test(msg)
  ) {
    return 'Upstream endpoint unreachable; verify MCP server URL or local process is running.';
  }
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || /\b(?:ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT)\b/.test(msg)) {
    return 'Network connection timed out; check upstream availability or timeout settings.';
  }
  const mapped = errorNext(code);
  if (mapped) return mapped;
  if (envelope.error?.kind === 'sandbox') {
    return 'Sandbox configuration/import rejected; check --sandbox flags and remove host imports.';
  }
  if (envelope.error?.kind === 'process-exit') {
    return 'process.exit() is blocked in programs; use "return value" or throw an Error.';
  }
  if (envelope.error?.name === 'SyntaxError') {
    return 'Plain JavaScript syntax error; remove TypeScript types or pass multiline code via stdin/--body-file.';
  }
  if (envelope.error?.kind === 'tool-call') {
    return 'Upstream tool call failed; inspect tool args or run with --full / verbose: true for diagnostics.';
  }
  return null;
}

export function projectCompactEnvelope(envelope) {
  if (!envelope || typeof envelope !== 'object') return envelope;
  const ok = Boolean(envelope.ok);
  const redactionCount = Number.isInteger(envelope.stats?.redaction?.count) && envelope.stats.redaction.count > 0
    ? envelope.stats.redaction.count
    : 0;
  const rawHint = (!ok || envelope.truncated)
    ? (sanitizeSingleLineHint(envelope.hint) ?? sanitizeSingleLineHint(compactErrorHint(envelope)))
    : null;
  return {
    ...(envelope.spill ? { spill: envelope.spill } : {}),
    ok,
    ...(envelope.envelope ? { envelope: envelope.envelope } : {}),
    ...(envelope.sandbox && envelope.sandbox !== 'none' ? { sandbox: envelope.sandbox } : {}),
    ...(Array.isArray(envelope.logs) && envelope.logs.length > 0 ? { logs: envelope.logs } : {}),
    ...(ok
      ? { result: Object.hasOwn(envelope, 'result') ? envelope.result : null }
      : { error: envelope.error }),
    ...(rawHint ? { hint: rawHint } : {}),
    ...(envelope.timedOut ? { timedOut: true } : {}),
    ...(envelope.cancelled ? { cancelled: true } : {}),
    ...(Array.isArray(envelope.unavailable) && envelope.unavailable.length > 0
      ? { unavailable: envelope.unavailable }
      : {}),
    ...(envelope.quota && typeof envelope.quota === 'object' ? { quota: envelope.quota } : {}),
    ...(envelope.projection && typeof envelope.projection === 'object' ? { projection: envelope.projection } : {}),
    ...(redactionCount > 0 ? { redacted: redactionCount } : {}),
    ...(envelope.truncated ? { truncated: true } : {}),
  };
}

function truncationPreviewSource(outcome) {
  const envelope = outcome.envelope;
  if (outcome.ok) {
    if (envelope && Object.hasOwn(envelope, 'result') && envelope.result !== undefined) {
      if (typeof envelope.result === 'string') return envelope.result;
      try {
        const serialized = safeJsonStringify(envelope.result);
        if (typeof serialized === 'string') return serialized;
      } catch {
        // Fall back to the envelope text below.
      }
    }
  } else if (envelope && envelope.error && typeof envelope.error.message === 'string') {
    return envelope.error.message;
  }
  return typeof outcome.text === 'string' ? outcome.text : '';
}

// omittedChars/omittedBytes count the omitted part of the preview source (the raw
// result string, or the serialized result / error message), not the outer envelope.
function buildTruncationPreview(source, totalBytes, maxPreviewChars) {
  const budget = Math.floor(maxPreviewChars);
  if (!Number.isFinite(budget) || budget <= 0 || source.length === 0) {
    return { head: '', tail: '', omittedChars: source.length, omittedBytes: totalBytes };
  }
  if (source.length <= budget * 2) {
    return { head: source, tail: '', omittedChars: 0, omittedBytes: 0 };
  }
  const head = sliceCharsHeadSafe(source, budget);
  const tail = sliceCharsTailSafe(source, budget);
  const omittedChars = Math.max(0, source.length - head.length - tail.length);
  const omittedBytes = Math.max(
    0,
    totalBytes - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8'),
  );
  return { head, tail, omittedChars, omittedBytes };
}

function buildTruncationVariants(outcome, source = truncationPreviewSource(outcome)) {
  const charsBudget = Number.isFinite(outcome.maxChars) && outcome.maxChars > 0
    ? outcome.maxChars
    : DEFAULT_MAX_CHARS;
  const bytesBudget = Number.isFinite(outcome.maxBytes) && outcome.maxBytes > 0
    ? outcome.maxBytes
    : Infinity;
  const effective = Math.min(charsBudget, bytesBudget);
  const preferred = Math.min(96, Math.max(8, Math.floor(effective / 24)));
  const half = Math.max(4, Math.floor(preferred / 2));
  const budgets = [...new Set([preferred, half, 0])];
  const totalBytes = Buffer.byteLength(source, 'utf8');
  return budgets.map((budget) => ({ truncation: buildTruncationPreview(source, totalBytes, budget) }));
}

function pickBoundedCandidateText(outcome, candidates, truncationVariants, seen = new Set()) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    for (const field of truncationVariants) {
      const text = safeJsonStringify({ ...candidate, ...field }, 0);
      if (seen.has(text)) continue;
      seen.add(text);
      if (!exceedsOutputLimit(text, outcome.maxChars, outcome.maxBytes)) return text;
    }
  }
  return null;
}

function pickPlainCandidateText(outcome, candidates, seen = new Set()) {
  // Preserve the pre-2.12 field priority on very tight budgets when the preview cannot fit.
  for (const candidate of candidates) {
    if (!candidate) continue;
    const text = safeJsonStringify(candidate, 0);
    if (seen.has(text)) continue;
    seen.add(text);
    if (!exceedsOutputLimit(text, outcome.maxChars, outcome.maxBytes)) return text;
  }
  return null;
}

function errorEnvelopeFields(outcome) {
  if (!outcome || outcome.ok) return null;
  const envelopeCode = outcome.envelope?.error?.code;
  const rawCode = typeof envelopeCode === 'string' && envelopeCode.length > 0
    ? envelopeCode
    : (outcome.timedOut ? 'TIMEOUT' : null);
  if (typeof rawCode !== 'string' || rawCode.length === 0) return null;
  const next = errorNext(rawCode);
  return next ? { code: rawCode, next } : null;
}

// Monotonic candidate order for an unbounded compact envelope: additive fields are added only
// when the resulting envelope still fits the configured limits, so they can never turn a
// fitting baseline response into a truncated one. Shared with executeProgram so truncation,
// spill decisions and stats measure exactly what formatBoundedEnvelope will emit.
function compactUnboundedCandidates(envelope, upstreamBytes, maxChars, maxBytes) {
  const projected = projectCompactEnvelope(envelope);
  const errorFields = errorEnvelopeFields({
    ok: Boolean(envelope?.ok),
    timedOut: Boolean(envelope?.timedOut),
    envelope,
  });
  const enriched = errorFields ? { ...projected, ...errorFields } : projected;
  const baseText = safeJsonStringify(enriched, 0);
  const projectedText = errorFields ? safeJsonStringify(projected, 0) : baseText;
  const candidates = [];
  const push = (text) => {
    if (!candidates.includes(text)) candidates.push(text);
  };
  if (!exceedsOutputLimit(baseText, maxChars, maxBytes)) {
    const result = computeEnvelopeSavingsWithText(upstreamBytes, (cand) => (
      cand ? safeJsonStringify({ ...enriched, savings: cand }, 0) : baseText
    ));
    if (result) push(result.text);
  }
  if (errorFields) push(baseText);
  push(projectedText);
  return candidates;
}

function selectCompactUnboundedText(envelope, upstreamBytes, maxChars, maxBytes) {
  for (const text of compactUnboundedCandidates(envelope, upstreamBytes, maxChars, maxBytes)) {
    if (!exceedsOutputLimit(text, maxChars, maxBytes)) return text;
  }
  return null;
}

// Monotonic candidate order for a non-compact envelope: additive top-level error `code`/`next`
// and `savings` are delivered only when the resulting JSON still fits the configured limits.
// Shared with executeProgram's measureEnvelopeText so truncation and spill decisions measure
// exactly the bytes that formatBoundedEnvelope will emit.
function nonCompactUnboundedCandidates({ envelope, text, ok, timedOut, upstreamBytes, maxChars, maxBytes }) {
  const errorFields = errorEnvelopeFields({ ok, timedOut, envelope });
  const baseEnvelope = errorFields ? { ...envelope, ...errorFields } : envelope;
  const baseText = errorFields ? safeJsonStringify(baseEnvelope, 2) : text;
  const candidates = [];
  const push = (value) => {
    if (typeof value === 'string' && !candidates.includes(value)) candidates.push(value);
  };
  if (!exceedsOutputLimit(baseText, maxChars, maxBytes)) {
    const result = computeEnvelopeSavingsWithText(upstreamBytes, (cand) => (
      cand ? safeJsonStringify({ ...baseEnvelope, savings: cand }, 2) : baseText
    ));
    if (result) push(result.text);
  }
  if (errorFields) push(baseText);
  push(text);
  return candidates;
}

function selectNonCompactUnboundedText(outcome) {
  for (const candidate of nonCompactUnboundedCandidates(outcome)) {
    if (!exceedsOutputLimit(candidate, outcome.maxChars, outcome.maxBytes)) return candidate;
  }
  return null;
}

export function formatBoundedEnvelope(outcome, { hint, compact: isCompact = false } = {}) {
  if (isCompact) {
    const sourceEnvelope = outcome.spillPath && outcome.envelope && !outcome.envelope.spill
      ? { ...outcome.envelope, spill: { path: outcome.spillPath } }
      : outcome.envelope;
    const errorFields = errorEnvelopeFields(outcome);
    const compactText = selectCompactUnboundedText(sourceEnvelope, outcome.upstreamBytes, outcome.maxChars, outcome.maxBytes);
    if (compactText !== null) {
      return { text: compactText, truncated: false };
    }

    const previewSource = truncationPreviewSource(outcome);
    const truncationVariants = buildTruncationVariants(outcome, previewSource);
    const { envelope } = outcome;
    const spillField = outcome.spillPath ? { spill: { path: outcome.spillPath } } : {};
    const sandboxField = envelope.sandbox && envelope.sandbox !== 'none'
      ? { sandbox: envelope.sandbox }
      : {};
    const logsField = Array.isArray(envelope.logs) && envelope.logs.length > 0
      ? { logs: envelope.logs }
      : {};
    const unavailableField = Array.isArray(envelope.unavailable) && envelope.unavailable.length > 0
      ? { unavailable: envelope.unavailable }
      : {};
    const quotaField = envelope.quota && typeof envelope.quota === 'object'
      ? { quota: envelope.quota }
      : {};
    const projectionField = envelope.projection && typeof envelope.projection === 'object'
      ? { projection: envelope.projection }
      : {};
    const redactionCount = Number.isInteger(envelope.stats?.redaction?.count) && envelope.stats.redaction.count > 0
      ? envelope.stats.redaction.count
      : 0;
    const redactedField = redactionCount > 0 ? { redacted: redactionCount } : {};
    const byteFields = outcome.maxBytes !== null && outcome.maxBytes !== undefined
      ? { totalBytes: Buffer.byteLength(outcome.text, 'utf8'), maxBytes: outcome.maxBytes }
      : {};
    const errorSummary = outcome.ok ? undefined : summarizeErrorForBoundedEnvelope(envelope.error);
    const bareError = outcome.ok ? undefined : {
      kind: errorSummary?.kind ?? 'exception',
      ...(errorSummary?.name ? { name: errorSummary.name } : {}),
      ...(errorSummary?.code ? { code: errorSummary.code } : {}),
      ...(errorSummary?.toolName ? { toolName: errorSummary.toolName } : {}),
      message: outcome.spillPath ? 'Error truncated; see spill.path' : 'Error truncated; output exceeded limit',
    };
    const unavailableCountField = Array.isArray(envelope.unavailable) && envelope.unavailable.length > 0
      ? { unavailableCount: envelope.unavailable.length }
      : {};
    const effectiveHint = sanitizeSingleLineHint(hint) ?? sanitizeSingleLineHint(compactErrorHint({
      ...envelope,
      ok: outcome.ok,
      truncated: true,
      ...(outcome.spillPath ? { spill: { path: outcome.spillPath } } : {}),
    }));
    const bare = {
      ...spillField,
      ok: outcome.ok,
      ...JSON_ENVELOPE_MARKER,
      ...(outcome.ok ? {} : { error: bareError }),
      ...(envelope.timedOut ? { timedOut: true } : {}),
      ...(envelope.cancelled ? { cancelled: true } : {}),
      ...unavailableCountField,
      truncated: true,
      totalChars: outcome.text.length,
    };
    const coreMinimal = {
      ...spillField,
      ok: outcome.ok,
      ...JSON_ENVELOPE_MARKER,
      ...(outcome.ok ? {} : { error: errorSummary }),
      ...(envelope.timedOut ? { timedOut: true } : {}),
      ...(envelope.cancelled ? { cancelled: true } : {}),
      ...unavailableField,
      truncated: true,
      totalChars: outcome.text.length,
    };
    const core = {
      ...spillField,
      ok: outcome.ok,
      ...JSON_ENVELOPE_MARKER,
      ...(outcome.ok ? {} : { error: errorSummary }),
      ...(envelope.timedOut ? { timedOut: true } : {}),
      ...(envelope.cancelled ? { cancelled: true } : {}),
      ...unavailableField,
      ...quotaField,
      ...projectionField,
      ...redactedField,
      truncated: true,
      totalChars: outcome.text.length,
    };
    const coreWithHint = effectiveHint ? { ...core, hint: effectiveHint } : null;
    // Success envelopes: when a tight budget or a long spill path leaves no room for the
    // additive marker plus `totalChars`, keep the recovery hint (the path an agent needs to
    // read the spill) instead of dropping it. Error envelopes keep their existing precedence
    // (error + code/next come first) so this slim shape is success-only.
    const coreWithHintMinimal = effectiveHint && outcome.ok
      ? {
        ...spillField,
        ok: outcome.ok,
        ...JSON_ENVELOPE_MARKER,
        ...unavailableCountField,
        ...projectionField,
        ...redactedField,
        truncated: true,
        hint: effectiveHint,
      }
      : null;
    const compactNoLogs = {
      ...spillField,
      ok: outcome.ok,
      ...JSON_ENVELOPE_MARKER,
      ...sandboxField,
      ...(outcome.ok ? {} : { error: errorSummary }),
      ...(envelope.timedOut ? { timedOut: true } : {}),
      ...(envelope.cancelled ? { cancelled: true } : {}),
      ...unavailableField,
      ...quotaField,
      ...projectionField,
      ...redactedField,
      truncated: true,
      totalChars: outcome.text.length,
      maxChars: outcome.maxChars,
      ...byteFields,
      ...(effectiveHint ? { hint: effectiveHint } : {}),
    };
    const compactFull = Object.hasOwn(logsField, 'logs')
      ? {
        ...spillField,
        ok: outcome.ok,
        ...JSON_ENVELOPE_MARKER,
        ...sandboxField,
        ...logsField,
        ...(outcome.ok ? {} : { error: errorSummary }),
        ...(envelope.timedOut ? { timedOut: true } : {}),
        ...(envelope.cancelled ? { cancelled: true } : {}),
        ...unavailableField,
        ...quotaField,
        ...projectionField,
        ...redactedField,
        truncated: true,
        totalChars: outcome.text.length,
        maxChars: outcome.maxChars,
        ...byteFields,
        ...(effectiveHint ? { hint: effectiveHint } : {}),
      }
      : null;

    const resultShape = outcome.ok ? buildResultShape(envelope.result) : null;
    const headInfo = outcome.ok ? buildResultHead(envelope.result, outcome.maxChars, previewSource) : null;
    const shapeField = resultShape ? { resultShape } : {};
    const headFields = headInfo
      ? { resultHead: headInfo.head, resultHeadIsPartial: headInfo.partial }
      : {};
    const compactFullWithPreview = compactFull && (resultShape || headInfo)
      ? { ...compactFull, ...shapeField, ...headFields }
      : null;
    const compactFullWithShape = compactFull && resultShape && headInfo
      ? { ...compactFull, ...shapeField }
      : null;
    const compactNoLogsWithPreview = (resultShape || headInfo)
      ? { ...compactNoLogs, ...shapeField, ...headFields }
      : null;
    const compactNoLogsWithShape = (resultShape && headInfo)
      ? { ...compactNoLogs, ...shapeField }
      : null;

    const hasOwnResult = outcome.ok && Object.hasOwn(envelope, 'result');
    let resultFitsBudget = false;
    if (hasOwnResult && Object.hasOwn(logsField, 'logs')) {
      const r = envelope.result;
      if (typeof r === 'string') {
        resultFitsBudget = !exceedsOutputLimit(r, outcome.maxChars, outcome.maxBytes);
      } else {
        const serializedResult = safeJsonStringify(r, 0);
        resultFitsBudget = typeof serializedResult === 'string'
          && !exceedsOutputLimit(serializedResult, outcome.maxChars, outcome.maxBytes);
      }
    }
    const compactResultNoLogs = resultFitsBudget
      ? {
        ...spillField,
        ok: true,
        ...JSON_ENVELOPE_MARKER,
        ...sandboxField,
        result: envelope.result,
        ...unavailableField,
        ...quotaField,
        ...redactedField,
        truncated: true,
        totalChars: outcome.text.length,
        ...(effectiveHint ? { hint: effectiveHint } : {}),
      }
      : null;
    const compactResultNoLogsCore = resultFitsBudget
      ? {
        ...spillField,
        ok: true,
        ...JSON_ENVELOPE_MARKER,
        result: envelope.result,
        ...unavailableCountField,
        truncated: true,
        totalChars: outcome.text.length,
      }
      : null;

    const boundedCompactBase = [
      compactResultNoLogs,
      compactResultNoLogsCore,
      compactFullWithPreview,
      compactFullWithShape,
      compactFull,
      compactNoLogsWithPreview,
      compactNoLogsWithShape,
      compactNoLogs,
      coreWithHint,
      coreWithHintMinimal,
      core,
      coreMinimal,
    ];
    const compactBase = boundedCompactBase.filter(Boolean);
    // Interleave per candidate: enriched first, then its plain form, so a tiny enriched bare
    // object cannot win over a richer plain variant (logs/preview) at tight budgets.
    const compactCandidates = compactBase.flatMap((candidate) => (
      errorFields ? [{ ...candidate, ...errorFields }, candidate] : [candidate]
    ));
    const enrichedCompactBare = errorFields ? { ...bare, ...errorFields } : null;
    if (enrichedCompactBare) compactCandidates.push(enrichedCompactBare);
    const compactPlainCandidates = [...compactCandidates, bare];
    const seenCompactTexts = new Set();
    const chosenCompact = pickBoundedCandidateText(outcome, compactCandidates, truncationVariants, seenCompactTexts)
      ?? pickPlainCandidateText(outcome, compactPlainCandidates, seenCompactTexts);
    if (chosenCompact !== null) return { text: chosenCompact, truncated: true };
    // In --compact mode, valid single-line JSON and an intact spill.path take precedence over
    // hard slicing: maxChars/maxBytes act as a target if bare still exceeds them (e.g. long Windows path).
    const minimalField = truncationVariants[truncationVariants.length - 1];
    if (errorFields) {
      const bareWithErrorText = safeJsonStringify({ ...bare, ...errorFields, ...minimalField }, 0);
      if (!exceedsOutputLimit(bareWithErrorText, outcome.maxChars, outcome.maxBytes)) {
        return { text: bareWithErrorText, truncated: true };
      }
    }
    return {
      text: safeJsonStringify({ ...bare, ...minimalField }, 0),
      truncated: true,
    };
  }

  const unboundedText = selectNonCompactUnboundedText(outcome);
  if (unboundedText !== null) return { text: unboundedText, truncated: false };
  if (!outcome.spillPath) {
    return boundOutput(outcome.text, outcome.maxChars, outcome.maxBytes);
  }

  const nonCompactErrorFields = errorEnvelopeFields(outcome);
  const previewSource = truncationPreviewSource(outcome);
  const truncationVariants = buildTruncationVariants(outcome, previewSource);
  const { envelope } = outcome;
  const unavailableField = Array.isArray(envelope.unavailable) && envelope.unavailable.length > 0
    ? { unavailable: envelope.unavailable }
    : {};
  const unavailableCountField = Array.isArray(envelope.unavailable) && envelope.unavailable.length > 0
    ? { unavailableCount: envelope.unavailable.length }
    : {};
  const statsField = envelope.stats && typeof envelope.stats === 'object'
    ? { stats: envelope.stats }
    : {};
  const quotaField = envelope.quota && typeof envelope.quota === 'object'
    ? { quota: envelope.quota }
    : {};
  const byteFields = outcome.maxBytes !== null && outcome.maxBytes !== undefined
    ? { totalBytes: Buffer.byteLength(outcome.text, 'utf8'), maxBytes: outcome.maxBytes }
    : {};
  const errorSummary = outcome.ok ? undefined : summarizeErrorForBoundedEnvelope(envelope.error);
  const bareError = outcome.ok ? undefined : {
    kind: errorSummary?.kind ?? 'exception',
    ...(errorSummary?.name ? { name: errorSummary.name } : {}),
    ...(errorSummary?.code ? { code: errorSummary.code } : {}),
    ...(errorSummary?.toolName ? { toolName: errorSummary.toolName } : {}),
    message: 'Error truncated; see spill.path',
  };
  const bare = {
    spill: { path: outcome.spillPath },
    ok: outcome.ok,
    ...JSON_ENVELOPE_MARKER,
    ...(outcome.ok ? {} : { error: bareError }),
    ...(envelope.timedOut ? { timedOut: true } : {}),
    ...(envelope.cancelled ? { cancelled: true } : {}),
    ...unavailableField,
    truncated: true,
    totalChars: outcome.text.length,
  };
  const core = {
    spill: { path: outcome.spillPath },
    ok: outcome.ok,
    ...JSON_ENVELOPE_MARKER,
    ...(outcome.ok ? {} : { error: errorSummary }),
    ...(envelope.timedOut ? { timedOut: true } : {}),
    ...(envelope.cancelled ? { cancelled: true } : {}),
    ...unavailableField,
    truncated: true,
    totalChars: outcome.text.length,
  };
  // Success only: core plus the actionable hint (errors prioritize the real message).
  const coreWithHint = outcome.ok && hint ? { ...core, hint } : null;
  const coreWithHintMinimal = outcome.ok && hint
    ? {
      spill: { path: outcome.spillPath },
      ok: outcome.ok,
      ...JSON_ENVELOPE_MARKER,
      ...unavailableCountField,
      truncated: true,
      hint,
    }
    : null;
  const compact = {
    spill: { path: outcome.spillPath },
    ok: outcome.ok,
    ...JSON_ENVELOPE_MARKER,
    version: envelope.version,
    program: envelope.program,
    ...(outcome.ok ? {} : { error: errorSummary }),
    ...(envelope.timedOut ? { timedOut: true } : {}),
    ...(envelope.cancelled ? { cancelled: true } : {}),
    ...unavailableField,
    ...statsField,
    ...quotaField,
    truncated: true,
    totalChars: outcome.text.length,
    maxChars: outcome.maxChars,
    ...byteFields,
    ...(hint ? { hint } : {}),
  };
  const full = {
    spill: { path: outcome.spillPath },
    ok: outcome.ok,
    ...JSON_ENVELOPE_MARKER,
    version: envelope.version,
    program: envelope.program,
    startedAt: envelope.startedAt,
    finishedAt: envelope.finishedAt,
    logs: envelope.logs,
    ...(outcome.ok ? {} : { error: errorSummary }),
    ...(envelope.timedOut ? { timedOut: true } : {}),
    ...(envelope.cancelled ? { cancelled: true } : {}),
    ...unavailableField,
    ...statsField,
    ...quotaField,
    truncated: true,
    totalChars: outcome.text.length,
    maxChars: outcome.maxChars,
    ...byteFields,
    ...(hint ? { hint } : {}),
  };

  const resultShape = outcome.ok ? buildResultShape(envelope.result) : null;
  const headInfo = outcome.ok ? buildResultHead(envelope.result, outcome.maxChars, previewSource) : null;
  const shapeField = resultShape ? { resultShape } : {};
  const headFields = headInfo
    ? { resultHead: headInfo.head, resultHeadIsPartial: headInfo.partial }
    : {};
  const fullWithPreview = (resultShape || headInfo) ? { ...full, ...shapeField, ...headFields } : null;
  const fullWithShape = (resultShape && headInfo) ? { ...full, ...shapeField } : null;
  const compactWithPreview = (resultShape || headInfo) ? { ...compact, ...shapeField, ...headFields } : null;
  const compactWithShape = (resultShape && headInfo) ? { ...compact, ...shapeField } : null;

  const enrichedBare = nonCompactErrorFields ? { ...bare, ...nonCompactErrorFields } : null;
  const interleaveWithErrorFields = (candidates) => candidates.flatMap((candidate) => (
    nonCompactErrorFields ? [{ ...candidate, ...nonCompactErrorFields }, candidate] : [candidate]
  ));
  // Rich candidates (full/compact) are paired with their enriched form so plain logs/preview
  // beat an enriched bare fallback; minimal core candidates stay behind the enriched bare object
  // so top-level code/next are preserved when only a minimal shape fits.
  const richBase = [
    fullWithPreview,
    fullWithShape,
    full,
    compactWithPreview,
    compactWithShape,
    compact,
  ].filter(Boolean);
  const minimalBase = [coreWithHint, coreWithHintMinimal, core].filter(Boolean);
  const primaryCandidates = [
    ...interleaveWithErrorFields(richBase),
    ...(enrichedBare ? [enrichedBare] : []),
    ...interleaveWithErrorFields(minimalBase),
  ];
  const plainCandidates = [
    ...interleaveWithErrorFields(richBase),
    ...(enrichedBare ? [enrichedBare] : []),
    ...interleaveWithErrorFields(minimalBase),
    ...(nonCompactErrorFields ? [bare] : []),
  ];
  const chosen = pickBoundedCandidateText(outcome, primaryCandidates, truncationVariants)
    ?? pickPlainCandidateText(outcome, plainCandidates);
  if (chosen !== null) return { text: chosen, truncated: true };
  // Last resort: never cut JSON mid-token, so strict JSON.parse consumers stay safe even
  // under an ultra-tight byte cap (prefer the smallest valid JSON over raw sliced text).
  const minimalField = truncationVariants[truncationVariants.length - 1];
  const bareWithError = nonCompactErrorFields ? { ...bare, ...nonCompactErrorFields } : null;
  const minimalEnvelope = {
    ...(outcome.spillPath ? { spill: { path: outcome.spillPath } } : {}),
    ok: outcome.ok,
    ...JSON_ENVELOPE_MARKER,
    truncated: true,
  };
  const minimalEnvelopeText = safeJsonStringify(minimalEnvelope);
  const minimalEnvelopeWithErrorText = nonCompactErrorFields
    ? safeJsonStringify({ ...minimalEnvelope, ...nonCompactErrorFields })
    : null;
  const barePreviewText = safeJsonStringify({ ...bare, ...minimalField });
  const lastResort = [
    bareWithError ? safeJsonStringify({ ...bareWithError, ...minimalField }) : null,
    barePreviewText,
    ...(bareWithError ? [safeJsonStringify(bareWithError)] : []),
    safeJsonStringify(bare),
    ...(minimalEnvelopeWithErrorText ? [minimalEnvelopeWithErrorText] : []),
    minimalEnvelopeText,
  ].filter((candidate) => typeof candidate === 'string');
  if (Number.isFinite(outcome.maxBytes) && outcome.maxBytes > 0) {
    for (const candidate of lastResort) {
      if (Buffer.byteLength(candidate, 'utf8') <= outcome.maxBytes) {
        return { text: candidate, truncated: true };
      }
    }
    // Documented exception: valid JSON with the intact spill.path wins over an ultra-tight
    // maxBytes that cannot fit even the minimal envelope (ok + truncated + spill.path).
    return { text: minimalEnvelopeText, truncated: true };
  }
  return { text: barePreviewText, truncated: true };
}

function formatLogPart(part, redactValue = null) {
  if (typeof part === 'string') return part;
  let prepared = part;
  if (typeof redactValue === 'function') {
    const res = redactValue(part);
    if (res && res.count > 0) prepared = res.value;
  }
  try {
    return safeJsonStringify(prepared) ?? String(part);
  } catch {
    return inspect(part, { depth: 4, breakLength: Infinity });
  }
}

function redactLogObject(obj, redactValue) {
  if (typeof redactValue !== 'function') return obj;
  const res = redactValue(obj);
  return res && res.count > 0 ? res.value : obj;
}

const UNDEFINED_PROP_READ_RE = /Cannot read properties of undefined \(reading '([^']+)'\)/;
const JSC_UNDEFINED_PROP_READ_RE = /undefined is not an object \(evaluating '(.+)'\)$/;
const ILLEGAL_RETURN_RE = /illegal return statement|return statements are only valid inside functions/i;
const NOT_DEFINED_RE = /^(?:'([A-Za-z_$][\w$]*)'|([A-Za-z_$][\w$]*)) is not defined$|^Can't find variable: ([A-Za-z_$][\w$]*)$/;
const NOT_A_FUNCTION_RE = /^(.+?) is not a function(?:\. \(In [\s\S]*\))?$/;

function extractUndefinedPropRead(message) {
  const v8 = UNDEFINED_PROP_READ_RE.exec(message);
  if (v8) return v8[1];
  const jsc = JSC_UNDEFINED_PROP_READ_RE.exec(message);
  if (!jsc) return null;
  const expr = jsc[1].trim();
  const dot = /\.([A-Za-z_$][\w$]*)$/.exec(expr);
  if (dot) return dot[1];
  const bracket = /\[['"]([^'"]+)['"]\]$/.exec(expr);
  return bracket ? bracket[1] : null;
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toolPath(...segments) {
  let path = 'tools';
  for (const segment of segments) {
    path += /^[A-Za-z_$][\w$]*$/.test(segment) ? `.${segment}` : `["${segment}"]`;
  }
  return path;
}

function extractMissingToolHint(message, registry) {
  const match = NOT_A_FUNCTION_RE.exec(message);
  if (!match) return null;
  const expr = match[1].trim();
  const hitMcp = /^tools\s*\.\s*mcp\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*['"]([^'"]+)['"]\s*\])\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*['"]([^'"]+)['"]\s*\])$/.exec(expr);
  if (hitMcp) {
    const alias = hitMcp[1] ?? hitMcp[2];
    const prop = hitMcp[3] ?? hitMcp[4];
    if (!registry || !Object.hasOwn(registry, 'mcp')) return null;
    const mcpNs = registry.mcp;
    if (!mcpNs || typeof mcpNs !== 'object' || !Object.hasOwn(mcpNs, alias)) return null;
    const api = mcpNs[alias];
    if (!api || typeof api !== 'object' || Object.hasOwn(api, prop)) return null;
    const keys = Object.keys(api).filter(
      (k) => k !== 'call' && k !== 'list' && k !== 'close' && k !== 'describe' && typeof api[k] === 'function',
    );
    if (keys.length === 0) return null;
    const shown = keys.slice(0, 12).join(', ');
    const more = keys.length > 12 ? ` (+${keys.length - 12} more; see --list-tools)` : '';
    const closest = findClosestMatch(prop, keys);
    const didYouMean = closest ? `; did you mean ${toolPath('mcp', alias, closest)}?` : '';
    return `${toolPath('mcp', alias, prop)} does not exist; available: ${shown}${more}${didYouMean}; await listTools(...) lists every tool`;
  }
  const hit = /^tools\s*\.\s*([A-Za-z_$][\w$]*)\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*['"]([^'"]+)['"]\s*\])$/.exec(expr);
  if (!hit) return null;
  const ns = hit[1];
  const prop = hit[2] ?? hit[3];
  if (!registry || !Object.hasOwn(registry, ns)) return null;
  const api = registry[ns];
  if (!api || typeof api !== 'object' || Object.hasOwn(api, prop)) return null;
  const keys = Object.keys(api).filter((k) => typeof api[k] === 'function');
  if (keys.length === 0) return null;
  const shown = keys.slice(0, 12).join(', ');
  const more = keys.length > 12 ? ` (+${keys.length - 12} more; see --list-tools)` : '';
  const closest = findClosestMatch(prop, keys);
  const didYouMean = closest ? `; did you mean ${toolPath(ns, closest)}?` : '';
  return `${toolPath(ns, prop)} does not exist; available: ${shown}${more}${didYouMean}; await listTools(...) lists every tool`;
}

function matchesDirectNamespaceRead(source, ns, escapedProp) {
  const nsRef = `\\btools\\s*(?:\\.\\s*${ns}|\\[\\s*['"]${ns}['"]\\s*\\])`;
  const deref = `(?:\\.\\s*${escapedProp}\\b|\\[)`;
  return new RegExp(`${nsRef}\\s*${deref}`).test(source);
}

function matchesUndeclaredAssignment(source, ident) {
  const escaped = escapeRegex(ident);
  const assignRe = new RegExp(
    `(?:(^|[;})]|\\b(?:else|do)\\b|\\bfor\\s*\\(|\\{)\\s*|([\\n\\r])[ \\t]*)${escaped}\\s*=(?![=>])`,
    'g',
  );
  for (const match of source.matchAll(assignRe)) {
    const prefix = match[1] ?? match[2];
    if (prefix === '{') {
      const beforeBrace = source.slice(0, match.index).trimEnd();
      if (beforeBrace.length > 0 && /[(,:=\[]$/.test(beforeBrace)) continue;
    } else if (prefix === '\n' || prefix === '\r') {
      const beforeLine = source.slice(0, match.index).trimEnd();
      if (beforeLine.length > 0 && /[(,]$/.test(beforeLine)) continue;
    }
    return true;
  }
  return false;
}

const FILE_MODE_HELPERS = new Set([
  'tools', 'args', 'mapBounded', 'execTool', 'execJson', 'execResult', 'spill', 'state', 'listTools', 'callTool', 'signal',
]);

const TS_VAR_ANNOT_RE = /\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*:\s*(?:[A-Za-z_$][\w$]*(?:<[^>]+>|\[\])*|\{[^}]*\})\s*(?:[;=]|$)/m;
const TS_FN_RETURN_ANNOT_RE = /\b(?:async\s+)?function(?:\s*\*)?(?:\s+[A-Za-z_$][\w$]*)?\s*\([^)]*\)\s*:\s*[A-Za-z_$][\w$]/;
const TS_DECL_RE = /(?:^|[;\n\r{}])\s*(?:export\s+)?(?:interface\s+[A-Za-z_$][\w$]*(?:<[^>]+>)?\s*(?:extends\s+[^{]+)?\{|type\s+[A-Za-z_$][\w$]*(?:<[^>]+>)?\s*=)/;
const TS_PARAM_LIST_ITEM_RE = /(?:^|,)\s*(?:\.\.\.)?[A-Za-z_$][\w$]*\s*\??\s*:\s*[A-Za-z_$][\w$]/;
const TS_AS_ASSERT_RE = /(?:[A-Za-z0-9_$]+|[)\]])\s+as\s+(?:const|any|unknown|never|string|number|boolean|object|bigint|symbol|void|[A-Z][A-Za-z0-9_$]*)(?:<[^>]+>|\[\])*(?=\s*[;,)\].\n\r]|$)/;
const ESM_CLAUSE_RE = /\b(?:import|export)\s+(?:type\s+)?(?:[A-Za-z_$][\w$]*\s*,\s*)?(?:\*\s+as\s+[A-Za-z_$][\w$]*|\{[^}]*\})/g;

function hasTypedFunctionParams(masked) {
  const fnRe = /\b(?:async\s+)?function(?:\s*\*)?(?:\s+[A-Za-z_$][\w$]*)?\s*\(([^(){}]*)\)/g;
  for (const m of masked.matchAll(fnRe)) {
    if (TS_PARAM_LIST_ITEM_RE.test(m[1])) return true;
  }
  const arrowRe = /\(([^(){}]*)\)\s*(?::\s*[A-Za-z_$][\w$]*(?:<[^>]+>|\[\])*\s*)?=>/g;
  for (const m of masked.matchAll(arrowRe)) {
    if (TS_PARAM_LIST_ITEM_RE.test(m[1])) return true;
  }
  return false;
}

function looksLikeTypeScriptSyntax(source) {
  if (typeof source !== 'string' || source.length === 0) return false;
  const { masked } = maskJsSourceForModuleScan(source);
  if (
    TS_VAR_ANNOT_RE.test(masked)
    || TS_FN_RETURN_ANNOT_RE.test(masked)
    || TS_DECL_RE.test(masked)
    || hasTypedFunctionParams(masked)
  ) {
    return true;
  }
  const withoutEsmClauses = masked.replace(ESM_CLAUSE_RE, ' ');
  return TS_AS_ASSERT_RE.test(withoutEsmClauses);
}

function appendHint(normalized, hint) {
  return {
    ...normalized,
    message: `${normalized.message} (Hint: ${hint})`,
  };
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function stripAnsi(text) {
  return String(text).replace(ANSI_ESCAPE_RE, '');
}

function locateCaretPosition(text, offsetLines = 0) {
  if (typeof text !== 'string' || !text) return null;
  const lines = stripAnsi(text).split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length - 1; i += 1) {
    const headerLine = lines[i];
    // Parser location headers start at column 0 (V8/Bun: `file:line`, `[stdin]:line`,
    // `evalmachine.<anonymous>:line`); skip indented frames such as `at fn (file:line:col)`.
    if (!headerLine || /^\s/.test(headerLine)) continue;
    if (/^(?:at\s|SyntaxError\b|TypeError\b|Error\b)/.test(headerLine)) continue;
    const header = /:(\d+)\s*$/.exec(headerLine);
    if (!header) continue;
    let caretLine = null;
    let sourceLine = null;
    for (let j = i + 1; j < Math.min(lines.length, i + 4); j += 1) {
      if (/^\s*\^\s*$/.test(lines[j])) {
        caretLine = lines[j];
        sourceLine = j > i + 1 ? lines[j - 1] : null;
        break;
      }
    }
    if (!caretLine) continue;
    const line = Number(header[1]) - offsetLines;
    const column = caretColumn(caretLine, sourceLine);
    if (Number.isInteger(line) && line >= 1 && Number.isInteger(column) && column >= 1) {
      return { line, column };
    }
  }
  return null;
}

function caretColumn(caretLine, sourceLine) {
  const caretPos = caretLine.indexOf('^');
  if (caretPos < 0) return null;
  // V8/Bun carets count UTF-16 code units and preserve tabs. If a runtime expands
  // tabs to spaces in the caret line, map the caret back through the source line.
  if (typeof sourceLine === 'string' && sourceLine.includes('\t') && !caretLine.slice(0, caretPos).includes('\t')) {
    let display = 0;
    let index = 0;
    while (index < sourceLine.length && display < caretPos) {
      display += sourceLine[index] === '\t' ? 8 - (display % 8) : 1;
      index += 1;
    }
    if (display >= caretPos) return index + 1;
  }
  return caretPos + 1;
}

// Parsing a probe is synchronous; keep it bounded so bursts of invalid large programs
// cannot stall the event loop. Line/column is best-effort above this size.
const MAX_SYNTAX_PROBE_CHARS = 32 * 1024;

function locateBodySyntaxPosition(source) {
  if (typeof source !== 'string' || source.length > MAX_SYNTAX_PROBE_CHARS) return null;
  try {
    new vm.Script(buildSyntaxProbeProgram(source));
  } catch (err) {
    const detail = typeof err?.stack === 'string' ? err.stack : String(err?.message ?? '');
    return clampToSource(locateCaretPosition(detail, SYNTAX_PROBE_WRAPPER_LINES), source);
  }
  return null;
}

// Diagnostics may point into the synthetic wrapper (for example the closing `}` appended after
// a truncated statement such as `const a =`); never report a position outside the user source.
function clampToSource(pos, source) {
  if (!pos || typeof source !== 'string') return pos;
  if (!Number.isInteger(pos.line) || pos.line < 1) return null;
  let lineCount = 1;
  let lastBreak = -1;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source.charCodeAt(i);
    if (ch === 10 || ch === 13) {
      if (ch === 13 && source.charCodeAt(i + 1) === 10) i += 1;
      lineCount += 1;
      lastBreak = i;
    }
  }
  if (pos.line <= lineCount) return pos;
  return { line: lineCount, column: source.length - lastBreak };
}

// Only real stack frame lines (`at ...`) count for runtime positions: a thrown message that
// happens to contain a file URL or `codemode-program.js:<line>:<col>` must not shift the result.
function frameLinesOf(stack) {
  return stack.split(/\r\n|\r|\n/).filter((line) => /^\s*at\s/.test(line)).join('\n');
}

function findLineColAfter(text, needle, { requireBoundary = false } = {}) {
  if (!needle) return null;
  let from = 0;
  while (from <= text.length) {
    const idx = text.indexOf(needle, from);
    if (idx === -1) return null;
    if (!requireBoundary || idx === 0 || /[\\/]/.test(text[idx - 1])) {
      const rest = text.slice(idx + needle.length);
      const m = /^(?:\?[^:\s)]*)?:(\d+):(\d+)/.exec(rest);
      if (m) return { line: Number(m[1]), column: Number(m[2]) };
    }
    from = idx + needle.length;
  }
  return null;
}

function locateFileFrame(stack, programPath) {
  if (!programPath) return null;
  const resolved = resolve(programPath);
  const candidates = [
    [pathToFileURL(resolved).href, false],
    [resolved, false],
    [basename(resolved), true],
  ];
  for (const [needle, requireBoundary] of candidates) {
    const hit = findLineColAfter(stack, needle, { requireBoundary });
    if (hit) return hit;
  }
  return null;
}

function locateRuntimePosition(err, { mode, programPath } = {}) {
  const stack = typeof err?.stack === 'string' ? stripAnsi(err.stack) : '';
  if (!stack) return null;
  const frames = frameLinesOf(stack);
  // Only real stack frames count: a thrown message that happens to mention
  // `codemode-program.js:<line>:<col>` must not shift the reported position.
  const bodyRe = /(?<![\w.-])codemode-program\.js:(\d+):(\d+)/;
  // First user frame in the stack wins: later frames are callers, not the failure site.
  for (const frameLine of frames.split('\n')) {
    const body = bodyRe.exec(frameLine);
    if (!body) continue;
    const line = Number(body[1]) - CODE_BODY_WRAPPER_LINES;
    const column = Number(body[2]);
    if (line >= 1) return Number.isInteger(column) && column >= 1 ? { line, column } : { line };
  }
  if (mode === 'file') {
    const filePos = locateFileFrame(frames, programPath);
    if (filePos) return filePos;
  }
  const modulePos = /data:text\/javascript;base64,[^:\s]+:(\d+):(\d+)/.exec(frames);
  if (modulePos) return { line: Number(modulePos[1]), column: Number(modulePos[2]) };
  return null;
}

function locateSyntaxPosition(err, { mode, source, programPath, isModuleSyntax } = {}) {
  const clamp = (pos) => (mode === 'code' && !isModuleSyntax ? clampToSource(pos, source) : pos);
  if (mode === 'code' && !isModuleSyntax) {
    const bodyPos = locateBodySyntaxPosition(source);
    if (bodyPos) return bodyPos;
  }
  const text = `${typeof err?.message === 'string' ? err.message : ''}\n${typeof err?.stack === 'string' ? err.stack : ''}`;
  // A code body is compiled with CODE_BODY_WRAPPER_LINES header lines, so a caret header in
  // the compile error refers to compiled lines; file/ESM diagnostics are already user-relative.
  const caretPos = locateCaretPosition(text, mode === 'code' && !isModuleSyntax ? CODE_BODY_WRAPPER_LINES : 0);
  if (caretPos) return clamp(caretPos);
  if (mode === 'file' || isModuleSyntax) {
    const filePos = locateFileFrame(text, programPath);
    if (filePos) return filePos;
    const modulePos = /data:text\/javascript;base64,[^:\s]+:(\d+):(\d+)/.exec(text);
    if (modulePos) return { line: Number(modulePos[1]), column: Number(modulePos[2]) };
  }
  if (mode === 'code') {
    const bodyPos = locateBodySyntaxPosition(source);
    if (bodyPos) return bodyPos;
  }
  return null;
}

function attachErrorLocation(err, normalized, opts = {}) {
  if (!normalized || (normalized.kind !== 'exception' && normalized.kind !== 'syntax')) return normalized;
  if (normalized.line !== undefined) return normalized;
  const isSyntax = normalized.kind === 'syntax' || normalized.name === 'SyntaxError' || err instanceof SyntaxError;
  const pos = isSyntax
    ? locateSyntaxPosition(err, opts)
    : locateRuntimePosition(err, opts);
  if (!pos || !Number.isInteger(pos.line) || pos.line < 1) return normalized;
  return {
    ...normalized,
    line: pos.line,
    ...(Number.isInteger(pos.column) && pos.column >= 1 ? { column: pos.column } : {}),
  };
}

function enrichExecutionErrorCore(err, normalized, { mode, source, registry, isModuleSyntax = mode === 'file' } = {}) {
  if (err instanceof SyntaxError && ILLEGAL_RETURN_RE.test(err.message) && isModuleSyntax) {
    const hint = mode === 'file'
      ? 'file programs are ESM modules; export "export default async function run({ tools, args }) { ... }" (top-level return is only valid in -e / stdin body mode)'
      : 'ESM modules cannot use top-level return; export "export default async function run({ tools, args }) { ... }" (or remove import/export to use async body mode)';
    return appendHint(normalized, hint);
  }
  if (err instanceof SyntaxError && typeof source === 'string' && looksLikeTypeScriptSyntax(source)) {
    return appendHint(
      normalized,
      'run_code executes plain JavaScript, not TypeScript — remove type annotations',
    );
  }
  if (err instanceof SyntaxError && mode === 'code' && !isModuleSyntax && typeof source === 'string' && !source.includes('\n') && /Unexpected end of (?:input|script)|Unexpected EOF|Unterminated|Invalid or unexpected token/i.test(err.message)) {
    return appendHint(
      normalized,
      'if passing multiline code to -e (especially via Windows .cmd shims, which truncate at the first newline), use --body-file <file> or pipe via stdin (-)',
    );
  }
  const isReferenceError = err instanceof ReferenceError || (err instanceof Error && err.name === 'ReferenceError');
  if (isReferenceError && (mode === 'file' || isModuleSyntax)) {
    const notDef = NOT_DEFINED_RE.exec(err.message);
    const ident = notDef ? (notDef[1] || notDef[2] || notDef[3]) : null;
    if (ident && FILE_MODE_HELPERS.has(ident)) {
      return appendHint(
        normalized,
        `in ESM modules (<program.mjs>, or code with import/export) helpers are arguments, not globals: export default async function run({ ${ident}, ... }) { ... } (globals only in plain async bodies without import/export)`,
      );
    }
    if ((ident === 'log' || ident === 'logs') && !(typeof source === 'string' && matchesUndeclaredAssignment(source, ident))) {
      return appendHint(
        normalized,
        'use console.log(...) to emit logs; in ESM modules, helpers like tools/args are arguments of export default async function run({ tools, args, ... }), not globals',
      );
    }
  }
  if (isReferenceError && mode !== 'file' && typeof source === 'string') {
    const notDef = NOT_DEFINED_RE.exec(err.message);
    const ident = notDef ? (notDef[1] || notDef[2] || notDef[3]) : null;
    if (ident && matchesUndeclaredAssignment(source, ident)) {
      return appendHint(
        normalized,
        `strict mode is enabled; use "return ..." or declare "const ${ident} = ..."`,
      );
    }
    if (ident === 'log' || ident === 'logs') {
      return appendHint(
        normalized,
        `use console.log(...) to emit logs; available scope helpers: ${CODE_FUNCTION_PARAMS.join(', ')}`,
      );
    }
  }
  if (!(err instanceof TypeError) || typeof source !== 'string' || !registry || typeof registry !== 'object') {
    return normalized;
  }
  const prop = extractUndefinedPropRead(err.message);
  if (!prop) {
    const fnHint = extractMissingToolHint(err.message, registry);
    return fnHint ? appendHint(normalized, fnHint) : normalized;
  }
  const escapedProp = escapeRegex(prop);
  const hints = [];
  for (const pluginName of BUILTIN_PLUGIN_NAMES) {
    if (matchesDirectNamespaceRead(source, pluginName, escapedProp) && !(pluginName in registry)) {
      hints.push(`built-in plugin "${pluginName}" is disabled; pass --plugins ${pluginName} or set CODEMODE_PLUGINS=${pluginName}`);
    }
  }
  if (matchesDirectNamespaceRead(source, 'mcp', escapedProp) && !('mcp' in registry)) {
    hints.push('no MCP upstreams configured; pass --mcp-config or --mcp');
  }
  if ('mcp' in registry && registry.mcp && typeof registry.mcp === 'object') {
    for (const alias of Object.keys(registry.mcp)) {
      if (alias in registry) continue;
      const escapedAlias = escapeRegex(alias);
      if (matchesDirectNamespaceRead(source, escapedAlias, escapedProp)) {
        hints.push(`MCP server "${alias}" lives under ${toolPath('mcp', alias, prop)}`);
      }
    }
  }
  if (hints.length === 0) return normalized;
  return appendHint(normalized, hints.join('; '));
}

function enrichExecutionError(err, normalized, opts = {}) {
  return attachErrorLocation(err, enrichExecutionErrorCore(err, normalized, opts), opts);
}

function safeErrorName(err, fallback = 'Error') {
  return typeof err?.name === 'string' && err.name ? err.name : fallback;
}

export function normalizeError(err, { includeStack = false } = {}) {
  const stackField = includeStack && err instanceof Error
    ? (() => {
      const s = capStack(err.stack);
      return s ? { stack: s } : {};
    })()
    : {};
  if (err instanceof ToolCallError) {
    // Policy errors (B6) travel with their stable code so a host can branch on it.
    const codeField = typeof err.code === 'string' && err.code ? { code: err.code } : {};
    const exitField = Number.isInteger(err.exitCode) ? { exitCode: err.exitCode } : {};
    return { kind: 'tool-call', name: safeErrorName(err, 'ToolCallError'), toolName: err.toolName, ...codeField, ...exitField, message: err.message, ...stackField };
  }
  if (err instanceof ProcessExitBlockedError) {
    return { kind: 'process-exit', name: safeErrorName(err, 'ProcessExitBlockedError'), exitCode: err.exitCode, message: err.message, ...stackField };
  }
  if (err instanceof ExecutionTimeoutError) {
    return { kind: 'timeout', name: safeErrorName(err, 'ExecutionTimeoutError'), timeoutMs: err.timeoutMs, message: err.message, ...stackField };
  }
  if (err instanceof SandboxUnavailableError || err instanceof SandboxConfigError || err instanceof SandboxImportError || err instanceof SandboxEscapeError) {
    return { kind: 'sandbox', name: safeErrorName(err, 'SandboxError'), code: err.code, message: err.message, ...stackField };
  }
  if (err instanceof Error) {
    // Stable quota and session-state limit codes travel in the envelope so a host reading the
    // error sees which limit fired, never the payload that tripped it.
    const codeField = typeof err.code === 'string' && (
      isQuotaErrorCode(err.code)
      || isStateLimitErrorCode(err.code)
      || err.code === READONLY_POLICY_BLOCKED
      || err.code === EXEC_POLICY_DENIED
      || errorNext(err.code) !== undefined
    )
      ? { code: err.code }
      : {};
    return { kind: 'exception', name: safeErrorName(err, 'Error'), ...codeField, message: err.message, ...stackField };
  }
  return { kind: 'exception', message: formatLogPart(err) };
}

const SPILL_OUT_CONFIG = Symbol('codemode.spillOutConfig');

const DEFAULT_SPILL_SAVE_MAX_COUNT = 20;

function parseSpillSaveMaxCount(raw = process.env.CODEMODE_SPILL_SAVE_MAX_COUNT) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_SPILL_SAVE_MAX_COUNT;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_SPILL_SAVE_MAX_COUNT;
}

function normalizeSavePolicy(policy) {
  return {
    enabled: policy?.enabled !== false,
    redact: policy?.redact !== false,
    patterns: parseRedactPatterns(policy?.patterns),
  };
}

const SPILL_READ_OPTION_KEYS = ['name', 'path', 'offset', 'maxChars'];
const SPILL_LIST_OPTION_KEYS = ['limit', 'sinceMs'];
const SPILL_GREP_OPTION_KEYS = ['pattern', 'name', 'path', 'all', 'flags', 'maxMatches', 'limit', 'contextChars', 'offsetsOnly'];
const SPILL_SEARCH_OPTION_KEYS = ['name', 'path', 'limit', 'offset'];
const SPILL_READ_OPTION_ALIASES = Object.assign(Object.create(null), { limit: 'maxChars' });

function assertKnownSpillOptions(fnName, opts, allowedKeys) {
  for (const key of Object.keys(opts)) {
    if (!allowedKeys.includes(key)) {
      const alias = fnName === 'spill.read' ? SPILL_READ_OPTION_ALIASES[key] : null;
      const closest = alias || findClosestMatch(key, allowedKeys);
      const suggestion = closest ? ` (did you mean "${closest}"?)` : '';
      throw new TypeError(`${fnName}: unknown option "${key}"${suggestion}; supported options: ${allowedKeys.join(', ')}`);
    }
  }
}

export function createSpillHelper(outDirOrConfig = resolveOutDirConfig(), { onImplicitRead, onExplicitRead, savePolicy } = {}) {
  const config = normalizeOutConfig(outDirOrConfig);
  const policy = normalizeSavePolicy(savePolicy ?? outDirOrConfig?.savePolicy);
  let saveCount = 0;
  const helper = {
    dir: config.outDir,
    // spill.save(payload, label?)
    // Writes a raw artifact (test log, DOM snapshot, big diff) to the spill directory so the
    // program can `return` only a small structured summary plus the artifact path.
    save(payload, label) {
      if (!policy.enabled) {
        throw new Error('spill.save is disabled by --no-spill (CODEMODE_NO_SPILL); return a summary instead');
      }
      const maxCount = parseSpillSaveMaxCount();
      if (saveCount >= maxCount) {
        throw new RangeError(`spill.save: at most ${maxCount} saves per run (CODEMODE_SPILL_SAVE_MAX_COUNT); merge payloads into one artifact`);
      }
      if (label !== undefined && label !== null && typeof label !== 'string') {
        throw new TypeError('spill.save: label must be a string');
      }
      const labelRedacted = (typeof label === 'string' && policy.redact)
        ? redactDeep(label, { patterns: policy.patterns })
        : { value: label, count: 0 };
      const safeLabel = sanitizeSpillLabel(labelRedacted.value);
      const isText = typeof payload === 'string';
      if (!isText && (payload === undefined || typeof payload === 'function' || typeof payload === 'symbol')) {
        throw new TypeError('spill.save(payload, label?) expects a JSON-serializable payload (string, number, boolean, null, array or plain object)');
      }
      // Reject an oversized string before redacting or serializing it (both copy the payload).
      if (isText) {
        const maxBytes = parseSpillSaveMaxBytes();
        if (payload.length > maxBytes) {
          throw new RangeError(`spill.save: payload is at least ${payload.length} bytes, over the ${maxBytes}-byte limit (CODEMODE_SPILL_SAVE_MAX_BYTES)`);
        }
      }
      let text;
      let redacted;
      let payloadText;
      let rawText;
      let rawExt = 'txt';
      try {
        redacted = policy.redact ? redactDeep(payload, { patterns: policy.patterns }) : { value: payload, count: 0 };
        if (isText) {
          const trimmed = redacted.value.trim();
          let parsedJson = null;
          if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try {
              const candidate = JSON.parse(trimmed);
              if (candidate !== null && typeof candidate === 'object') parsedJson = candidate;
            } catch { /* plain text that starts with { or [ */ }
          }
          if (parsedJson !== null) {
            rawText = `${JSON.stringify(parsedJson, null, 2)}\n`;
            rawExt = 'json';
          } else {
            rawText = redacted.value;
            rawExt = 'txt';
          }
        } else {
          rawText = `${JSON.stringify(redacted.value, null, 2)}\n`;
          rawExt = 'json';
        }
        payloadText = isText ? redacted.value : JSON.stringify(redacted.value);
      } catch (err) {
        throw new TypeError(`spill.save(payload, label?) expects a JSON-serializable payload: ${err instanceof Error ? err.message : String(err)}`);
      }
      const savedAt = new Date().toISOString();
      const buildEnvelopeText = (rawPath) => JSON.stringify({
        ok: true,
        kind: 'spill.save',
        label: safeLabel,
        savedAt,
        ...(rawPath ? { rawPath } : {}),
        payload: redacted.value,
      }, null, 2);
      text = buildEnvelopeText(null);
      if (text === undefined) {
        throw new TypeError('spill.save(payload, label?) expects a JSON-serializable payload');
      }
      // Write raw sibling and JSON envelope atomically with the final rawPath embedded.
      const written = writeSpillArtifact(config, { label: safeLabel, buildText: buildEnvelopeText, rawText, rawExt });
      saveCount += 1;
      return {
        path: written.path,
        name: written.name,
        ...(written.rawPath ? { rawPath: written.rawPath } : {}),
        label: safeLabel,
        bytes: written.bytes,
        chars: payloadText.length,
        lines: payloadText.length === 0 ? 0 : payloadText.split('\n').length,
        redactions: redacted.count + labelRedacted.count,
      };
    },
    read(nameOrPathOrOpts) {
      if (nameOrPathOrOpts !== undefined) {
        const isPlainObject = nameOrPathOrOpts !== null
          && typeof nameOrPathOrOpts === 'object'
          && !Array.isArray(nameOrPathOrOpts)
          && (Object.getPrototypeOf(nameOrPathOrOpts) === Object.prototype || Object.getPrototypeOf(nameOrPathOrOpts) === null);
        if (isPlainObject) {
          assertKnownSpillOptions('spill.read', nameOrPathOrOpts, SPILL_READ_OPTION_KEYS);
          const { name, path, offset, maxChars } = nameOrPathOrOpts;
          if (name !== undefined || path !== undefined) {
            onExplicitRead?.();
          }
          if (name !== undefined && (typeof name !== 'string' || name.trim().length === 0)) {
            throw new TypeError('spill.read({ name }) expects a non-empty string');
          }
          if (path !== undefined && (typeof path !== 'string' || path.trim().length === 0)) {
            throw new TypeError('spill.read({ path }) expects a non-empty string');
          }
          return readSpillPage(config, {
            name,
            path,
            offset,
            maxChars,
            onImplicitRead: name === undefined && path === undefined ? onImplicitRead : undefined,
          });
        }
        onExplicitRead?.();
        if (typeof nameOrPathOrOpts !== 'string') {
          throw new TypeError(
            'spill.read(arg) expects an optional string path/filename or pagination options { name?, path?, offset?, maxChars? }',
          );
        }
        if (nameOrPathOrOpts.trim().length === 0) {
          throw new TypeError(
            'spill.read(nameOrPath) expects a non-empty string path or filename (omit the argument to read the latest spill)',
          );
        }
      }
      const target = resolveSpillTarget(config, nameOrPathOrOpts);
      if (nameOrPathOrOpts === undefined && typeof onImplicitRead === 'function') {
        onImplicitRead({ path: target, name: basename(target) });
      }
      return JSON.parse(readFileSync(target, 'utf8'));
    },
    // spill.list({ limit?, sinceMs? })
    // Lists spill files in outDir ordered newest-first without reading file bodies.
    list(opts = {}) {
      if (opts !== undefined && (opts === null || typeof opts !== 'object' || Array.isArray(opts))) {
        throw new TypeError('spill.list(opts) expects an optional object: { limit?, sinceMs? }');
      }
      if (opts !== undefined) assertKnownSpillOptions('spill.list', opts, SPILL_LIST_OPTION_KEYS);
      return listSpills(config, opts);
    },
    // spill.grep({ pattern, name?, path?, all?, flags?, maxMatches?, limit?, contextChars?, offsetsOnly? })
    // Streams the spill file(s) and returns matches with absolute offsets, so a
    // huge payload can be searched without loading it or re-running the program.
    grep(opts = {}) {
      if (opts === null || typeof opts !== 'object' || Array.isArray(opts)) {
        throw new TypeError('spill.grep(opts) expects an object: { pattern, name?, path?, all?, flags?, maxMatches?, limit?, contextChars?, offsetsOnly? }');
      }
      assertKnownSpillOptions('spill.grep', opts, SPILL_GREP_OPTION_KEYS);
      if (opts.name !== undefined || opts.path !== undefined) onExplicitRead?.();
      return grepSpill(config, { ...opts, onImplicitRead });
    },
    // spill.search(query, { limit?, offset?, name?, path? })
    // Ranks spill lines/chunks by BM25 relevance (pure JS, 0 deps, deterministic):
    // { matches: [{ index, score, text, offset }], total, query }.
    search(query, opts = {}) {
      if (opts !== undefined && (opts === null || typeof opts !== 'object' || Array.isArray(opts))) {
        throw new TypeError('spill.search(query, opts) expects an optional object: { limit?, offset?, name?, path? }');
      }
      const picked = opts ?? {};
      assertKnownSpillOptions('spill.search', picked, SPILL_SEARCH_OPTION_KEYS);
      if (picked.name !== undefined || picked.path !== undefined) onExplicitRead?.();
      return searchSpill(config, {
        query,
        name: picked.name,
        path: picked.path,
        limit: picked.limit,
        offset: picked.offset,
        onImplicitRead,
      });
    },
  };
  Object.defineProperty(helper, SPILL_OUT_CONFIG, {
    value: config,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return Object.freeze(helper);
}

const SPILL_READ_CHUNK_BYTES = 64 * 1024;
const DEFAULT_SPILL_PAGE_CHARS = 20000;
const MAX_SPILL_PAGE_CHARS = 1000000;

export function readSpillPage(outDirOrConfig, { name, path, offset = 0, maxChars = DEFAULT_SPILL_PAGE_CHARS, onImplicitRead } = {}) {
  const target = resolveSpillTarget(outDirOrConfig, name ?? path);
  if (name === undefined && path === undefined && typeof onImplicitRead === 'function') {
    onImplicitRead({ path: target, name: basename(target) });
  }
  const requested = Number(offset);
  const start = Number.isInteger(requested) && requested > 0 ? requested : 0;
  const limit = Number.isInteger(maxChars) && maxChars > 0
    ? Math.max(2, Math.min(Math.floor(maxChars), MAX_SPILL_PAGE_CHARS))
    : DEFAULT_SPILL_PAGE_CHARS;

  const fd = openSync(target, 'r');
  const decoder = new StringDecoder('utf8');
  const buffer = Buffer.allocUnsafe(SPILL_READ_CHUNK_BYTES);
  let position = 0;
  let charCount = 0;
  let text = '';
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error('spill.read target must be a regular file');
    }
    for (;;) {
      const bytes = readSync(fd, buffer, 0, buffer.length, position);
      position += bytes;
      const chunk = bytes === 0 ? decoder.end() : decoder.write(buffer.subarray(0, bytes));
      if (chunk.length > 0) {
        const chunkStart = charCount;
        const chunkEnd = charCount + chunk.length;
        if (text.length < limit) {
          const from = Math.max(start, chunkStart);
          const to = Math.min(start + limit, chunkEnd);
          if (to > from) text += chunk.slice(from - chunkStart, to - chunkStart);
        }
        charCount = chunkEnd;
      }
      if (bytes === 0) break;
    }
  } finally {
    closeSync(fd);
  }

  // Never end a page on a lone high surrogate: it would be mangled when the
  // host re-encodes it. Drop it so the next page starts on a clean code point.
  if (text.length > 0) {
    const last = text.charCodeAt(text.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
  }

  const pageOffset = Math.min(start, charCount);
  const nextOffset = pageOffset + text.length < charCount ? pageOffset + text.length : null;
  return {
    text,
    totalChars: charCount,
    offset: pageOffset,
    truncated: nextOffset !== null,
    nextOffset,
  };
}

const DEFAULT_GREP_MAX_MATCHES = 50;
const MAX_GREP_MAX_MATCHES = 500;
const DEFAULT_GREP_CONTEXT_CHARS = 120;
const MAX_GREP_CONTEXT_CHARS = 2000;
// Above this size the file is searched through a sliding window instead of being
// read whole. Anchors (^ / $) are then relative to the window, which is why the
// result says so; ordinary patterns are unaffected (the window carries over).
const GREP_INMEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
const GREP_WINDOW_KEEP_CHARS = 8192;

function compileGrepRegExp(pattern, flags) {
  if (flags !== undefined && flags !== null && typeof flags !== 'string') {
    throw new TypeError('spill.grep flags must be a string subset of "imsu"');
  }
  const extra = typeof flags === 'string' ? flags.replace(/g/g, '') : '';
  if (!/^[imsu]*$/.test(extra)) {
    throw new TypeError('spill.grep flags must be a subset of "imsu"');
  }
  try {
    return new RegExp(pattern, `${extra}g`);
  } catch (err) {
    throw new TypeError(`spill.grep pattern is not a valid regular expression: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

const MAX_GREP_MATCH_CHARS = 500;
const MAX_GREP_PAYLOAD_CHARS = 20000;

function trimGrepText(text) {
  if (typeof text !== 'string' || text.length <= MAX_GREP_MATCH_CHARS) return text;
  let cut = MAX_GREP_MATCH_CHARS;
  // Cutting between the two halves of a surrogate pair leaves a lone code unit, which travels as
  // U+FFFD through JSON and UTF-8: move the cut back to the start of the pair.
  const last = text.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return `${text.slice(0, cut)}…[truncated]`;
}

// The model pays for every character in this payload, so cap each match and the total, and say so.
export function capGrepPayload(found) {
  const capHint = (dropped) => `${found.hint ? `${found.hint}; ` : ''}payload capped at ${MAX_GREP_PAYLOAD_CHARS} chars and ${MAX_GREP_MATCH_CHARS} per match: narrow the pattern or lower maxMatches/contextChars (dropped ${dropped})`;
  const reserve = JSON.stringify({
    truncated: true,
    payloadTruncated: true,
    droppedMatches: Number.MAX_SAFE_INTEGER,
    hint: capHint(Number.MAX_SAFE_INTEGER),
  }).length;
  const budget = MAX_GREP_PAYLOAD_CHARS - reserve;
  let fieldTrimmed = false;
  const trimField = (text) => {
    const out = trimGrepText(text);
    if (out !== text) fieldTrimmed = true;
    return out;
  };
  const matches = Array.isArray(found.matches)
    ? found.matches.map((m) => ({
      ...m,
      ...(Object.hasOwn(m, 'match') ? { match: trimField(m.match) } : {}),
      ...(Object.hasOwn(m, 'before') ? { before: trimField(m.before) } : {}),
      ...(Object.hasOwn(m, 'after') ? { after: trimField(m.after) } : {}),
    }))
    : [];
  const capped = { ...found, matches, returned: matches.length };
  if (fieldTrimmed) capped.truncated = true;
  let payload = JSON.stringify(capped);
  let dropped = 0;
  if (payload.length <= MAX_GREP_PAYLOAD_CHARS) return capped;
  while (payload.length > budget && capped.matches.length > 0) {
    capped.matches.pop();
    capped.returned = capped.matches.length;
    capped.truncated = true;
    payload = JSON.stringify(capped);
    dropped += 1;
  }
  if (dropped > 0) {
    capped.payloadTruncated = true;
    capped.droppedMatches = dropped;
    capped.hint = capHint(dropped);
  }
  return capped;
}

function grepSingleSpillFile(target, re, {
  limit,
  context,
  offsetsOnly = false,
  inMemoryLimitBytes = GREP_INMEMORY_LIMIT_BYTES,
  windowKeepChars = GREP_WINDOW_KEEP_CHARS,
  stats,
  fileLabel = null,
  knownSize = null,
} = {}) {
  const effectiveContext = offsetsOnly ? 0 : context;
  const size = knownSize ?? statSync(target).size;
  // Stream whenever the file is too big to hold in memory. Anchored patterns do not change that
  // decision: they only make the result window-relative, which the hint below says out loud.
  const streamed = size > inMemoryLimitBytes;
  const matches = [];
  let hitLimit = false;
  let totalChars = null;
  let windowed = false;

  const pushMatch = (offset, match, before, after) => {
    const entry = offsetsOnly
      ? (fileLabel ? { file: fileLabel, offset } : { offset })
      : (fileLabel
        ? { file: fileLabel, offset, match, before, after }
        : { offset, match, before, after });
    matches.push(entry);
  };

  const collect = (haystack, baseOffset) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(haystack)) !== null) {
      const absStart = baseOffset + m.index;
      if (offsetsOnly) {
        pushMatch(absStart);
      } else {
        let from = Math.max(0, absStart - effectiveContext);
        let to = absStart + m[0].length + effectiveContext;
        // Same rule as the streaming path: `contextChars` counts UTF-16 code units, so an odd count can
        // land mid-pair. Pull the cut back to the start of the pair instead of emitting a lone surrogate.
        if (from > 0 && isLowSurrogate(haystack.charCodeAt(from - baseOffset))) from -= 1;
        if (to > 0 && isHighSurrogate(haystack.charCodeAt(to - baseOffset - 1))) to -= 1;
        pushMatch(
          absStart,
          m[0],
          haystack.slice(from - baseOffset, m.index),
          haystack.slice(m.index + m[0].length, to - baseOffset),
        );
      }
      if (matches.length >= limit) {
        hitLimit = true;
        return;
      }
      if (m[0].length === 0) {
        if (re.lastIndex >= haystack.length) return;
        re.lastIndex += 1;
      }
    }
  };

  if (!streamed) {
    const text = readFileSync(target, 'utf8');
    totalChars = text.length;
    collect(text, 0);
    return {
      matches,
      returned: matches.length,
      truncated: hitLimit,
      totalChars,
      windowed: false,
      ...(hitLimit ? { hint: `stopped at maxMatches=${limit}; raise it or narrow the pattern` } : {}),
    };
  }

  // Huge file: stream with a carried-over window. Substring patterns stay exact; anchored ones are
  // only window-relative, which the hint says out loud.
  windowed = true;
  const fd = openSync(target, 'r');
  const decoder = new StringDecoder('utf8');
  const buffer = Buffer.allocUnsafe(SPILL_READ_CHUNK_BYTES);
  let window = '';
  let windowStart = 0;
  let scanned = 0;
  let readBytes = 0;
  const margin = Math.max(effectiveContext + 1, windowKeepChars);
  // Optional instrumentation: callers that pass an object get the chunk count and the largest the
  // carried window ever grew, which is what tells a bounded O(N) pass apart from the OOM/O(N^2) one.
  const notePeak = () => {
    if (stats) stats.windowPeakChars = Math.max(stats.windowPeakChars ?? 0, window.length);
  };
  try {
    for (;;) {
      const bytes = readSync(fd, buffer, 0, buffer.length, readBytes);
      readBytes += bytes;
      window += bytes === 0 ? decoder.end() : decoder.write(buffer.subarray(0, bytes));
      const end = windowStart + window.length;
      const atEof = bytes === 0;
      if (stats) stats.chunks = (stats.chunks ?? 0) + 1;
      notePeak();
      // Hold back the tail until the next chunk arrives, so neither a match nor an `after` slice is
      // decided on half the text at the buffer boundary.
      const scanLimit = atEof ? window.length : Math.max(0, window.length - margin);
      if (scanLimit > 0) {
        re.lastIndex = Math.max(0, scanned - windowStart);
        let m;
        // Two reasons to stop early, with different consequences for `scanned` below.
        let stoppedOnContext = false;
        // `re` runs over the whole window, never over a slice at `scanLimit`: slicing would hand the
        // engine an artificial end of string and shorten quantifiers like `NEEDLE\d+` at the border.
        while ((m = re.exec(window)) !== null) {
          const absStart = windowStart + m.index;
          // Past `scanLimit` the match is left for the next chunk, unconsumed: nothing before the
          // limit can hide a match that starts after it.
          if (!atEof && m.index >= scanLimit) break;
          // The match is known but its trailing context still depends on unread text. Defer it and
          // keep `scanned` at or before `m.index` so neither the match nor its `before` is lost.
          if (!atEof && m[0].length < windowKeepChars && absStart + m[0].length + effectiveContext > end) {
            // Everything before `absStart` was already scanned and had no match: release it now, or
            // `scanned` freezes here and every chunk rescans the whole window (O(N^2), unbounded peak).
            scanned = Math.max(scanned, absStart);
            stoppedOnContext = true;
            break;
          }
          if (offsetsOnly) {
            pushMatch(absStart);
          } else {
            let from = Math.max(0, absStart - effectiveContext);
            let to = absStart + m[0].length + effectiveContext;
            // `contextChars` counts UTF-16 code units, so an odd count can land mid-pair. Never emit a
            // lone surrogate: pull the cut back to the start of the pair instead of widening it.
            if (from > 0 && isLowSurrogate(window.charCodeAt(from - windowStart))) from -= 1;
            if (to > 0 && isHighSurrogate(window.charCodeAt(to - windowStart - 1))) to -= 1;
            pushMatch(
              absStart,
              m[0],
              window.slice(Math.max(0, from - windowStart), m.index),
              window.slice(m.index + m[0].length, to - windowStart),
            );
          }
          scanned = absStart + Math.max(m[0].length, 1);
          if (matches.length >= limit) {
            hitLimit = true;
            break;
          }
          re.lastIndex = scanned - windowStart;
        }
        // Everything before `scanLimit` is settled whether or not it matched, so let `scanned`
        // advance anyway. Without this, a file with no matches froze `scanned` at 0: `dropTo` never
        // moved, the window grew to the whole file (OOM) and every chunk rescanned from zero.
        if (!hitLimit && !stoppedOnContext) {
          scanned = Math.max(scanned, windowStart + scanLimit);
        }
      }
      if (hitLimit || atEof) {
        if (atEof) totalChars = end;
        break;
      }
      if (window.length > windowKeepChars) {
        // Never drop text a later match needs: keep `context` characters before `scanned`, keep the
        // tail for straddling matches, and never split a surrogate pair.
        let dropTo = Math.min(
          Math.max(windowStart, Math.max(0, scanned - effectiveContext)),
          Math.max(windowStart, end - windowKeepChars),
        );
        if (dropTo > windowStart && isLowSurrogate(window.charCodeAt(dropTo - windowStart))) dropTo -= 1;
        if (dropTo > windowStart) {
          window = window.slice(dropTo - windowStart);
          windowStart = dropTo;
        }
      }
    }
  } finally {
    closeSync(fd);
  }

  return {
    matches,
    returned: matches.length,
    truncated: hitLimit,
    totalChars,
    windowed,
    hint: hitLimit
      ? `stopped at maxMatches=${limit}; raise it or narrow the pattern`
      : 'file is huge: searched through a sliding window, so ^ and $ are window-relative',
  };
}

// Search inside one or all spilled outputs without re-running the program and without
// loading the whole file into the caller's context: return the matches with
// their absolute offsets and let the caller page with spill.read.
export function grepSpill(outDirOrConfig, { name, path, all = false, pattern, flags, maxMatches, limit: limitAlias, contextChars, offsetsOnly = false, onImplicitRead, inMemoryLimitBytes = GREP_INMEMORY_LIMIT_BYTES, windowKeepChars = GREP_WINDOW_KEEP_CHARS, stats } = {}) {
  if (all !== undefined && typeof all !== 'boolean') {
    throw new TypeError('spill.grep({ all }) expects a boolean');
  }
  if (offsetsOnly !== undefined && typeof offsetsOnly !== 'boolean') {
    throw new TypeError('spill.grep({ offsetsOnly }) expects a boolean');
  }
  if (all && (name !== undefined || path !== undefined)) {
    throw new TypeError('spill.grep: cannot combine all: true with name or path');
  }
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new TypeError('spill.grep expects a non-empty string pattern (a regex source)');
  }
  const re = compileGrepRegExp(pattern, flags);
  const rawLimit = maxMatches !== undefined ? maxMatches : limitAlias;
  const limit = Number.isInteger(rawLimit) && rawLimit > 0
    ? Math.min(Math.floor(rawLimit), MAX_GREP_MAX_MATCHES)
    : DEFAULT_GREP_MAX_MATCHES;
  const context = Number.isInteger(contextChars) && contextChars >= 0
    ? Math.min(Math.floor(contextChars), MAX_GREP_CONTEXT_CHARS)
    : DEFAULT_GREP_CONTEXT_CHARS;

  if (!all) {
    const target = resolveSpillTarget(outDirOrConfig, name ?? path);
    if (name === undefined && path === undefined && typeof onImplicitRead === 'function') {
      onImplicitRead({ path: target, name: basename(target), op: 'grep' });
    }
    return grepSingleSpillFile(target, re, {
      limit,
      context,
      offsetsOnly,
      inMemoryLimitBytes,
      windowKeepChars,
      stats,
    });
  }

  const files = listSpills(outDirOrConfig);
  const matches = [];
  let hitLimit = false;
  let filesSearched = 0;
  let anyWindowed = false;
  for (const file of files) {
    const remaining = limit - matches.length;
    if (remaining <= 0) {
      hitLimit = true;
      break;
    }
    let res;
    try {
      res = grepSingleSpillFile(file.path, re, {
        limit: remaining,
        context,
        offsetsOnly,
        inMemoryLimitBytes,
        windowKeepChars,
        stats,
        fileLabel: file.name,
        knownSize: file.bytes,
      });
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      throw err;
    }
    filesSearched += 1;
    if (res.windowed) anyWindowed = true;
    for (const m of res.matches) matches.push(m);
    if (res.truncated || matches.length >= limit) {
      hitLimit = true;
      break;
    }
  }

  return capGrepPayload({
    matches,
    returned: matches.length,
    truncated: hitLimit,
    filesSearched,
    all: true,
    windowed: anyWindowed,
    ...(hitLimit ? { hint: `stopped at maxMatches=${limit}; raise it or narrow the pattern` } : {}),
  });
}

async function importModuleSource(code, scope) {
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  const mod = await import(dataUrl);
  const run = mod.run ?? mod.default;
  if (typeof run !== 'function') {
    throw new Error('program must export run({ tools, args }) or a default function');
  }
  return run(scope);
}

async function executeSourceCode(code, scope, meta = null) {
  let fn;
  try {
    fn = new AsyncFunction(
      ...CODE_FUNCTION_PARAMS,
      buildUserProgramBody(code),
    );
  } catch (err) {
    if (!(err instanceof SyntaxError) || !MODULE_SYNTAX_RE.test(err.message)) throw err;
    if (meta) meta.isModuleSyntax = true;
    return importModuleSource(code, scope);
  }
  return fn(
    scope.tools,
    scope.args,
    scope.mapBounded ?? mapBounded,
    scope.execTool ?? execTool,
    scope.execJson ?? execJson,
    scope.execResult ?? execResult,
    scope.spill,
    scope.state,
    scope.listTools,
    scope.callTool,
    scope.signal,
    scope.console ?? console,
  );
}

function checkModuleSyntaxWithRuntime(args, source, identifier) {
  if (process.versions?.bun) {
    if (typeof vm.SourceTextModule !== 'function') {
      throw new Error('--validate / --dry-run module syntax check requires Bun with node:vm SourceTextModule support');
    }
    const cleanSource = String(source ?? '').replace(/^\uFEFF/, '');
    new vm.SourceTextModule(cleanSource, identifier ? { identifier } : undefined);
    return { valid: true };
  }
  const isRealNode = Boolean(process.versions?.node) && !process.versions?.deno;
  if (!isRealNode) {
    throw new Error('--validate / --dry-run module syntax check requires Node.js or Bun (refusing to invoke --check on an unsupported runtime)');
  }
  const res = spawnSync(process.execPath, args, {
    input: args.includes('--input-type=module') ? source : undefined,
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  });
  if (res.error) throw res.error;
  if (res.status === 0) return { valid: true };
  const detail = (res.stderr || res.stdout || 'syntax check failed').trim();
  const err = new SyntaxError(detail);
  throw err;
}

export function validateProgram({
  mode,
  source,
  programPath,
  emptySourceMessage,
  sourceError,
  includeStack = false,
  sandbox = null,
  allowExec = false,
} = {}) {
  let isModuleSyntax = mode === 'file';
  let validatedSource = source;
  try {
    if (sourceError) throw sourceError;
    if (sandbox === 'quickjs' && mode === 'file') {
      const resolvedPath = resolve(programPath);
      const fileSource = readFileSync(resolvedPath, 'utf8');
      validatedSource = fileSource;
      const quickjsSource = prepareQuickJSSingleFileModule(fileSource, { allowExec });
      const params = allowExec
        ? ['tools', 'args', 'mapBounded', 'execTool', 'execJson', 'execResult', 'spill', 'state', 'listTools', 'callTool', 'console']
        : ['tools', 'args', 'mapBounded', 'spill', 'state', 'listTools', 'callTool', 'console'];
      new AsyncFunction(...params, `"use strict";\n${quickjsSource}`);
      return { ok: true, valid: true, syntax: 'module' };
    }
    if (mode === 'file') {
      const resolvedPath = resolve(programPath);
      const fileSource = readFileSync(resolvedPath, 'utf8');
      validatedSource = fileSource;
      checkModuleSyntaxWithRuntime(['--check', resolvedPath], fileSource, resolvedPath);
      return { ok: true, valid: true, syntax: 'module' };
    }
    if (emptySourceMessage && String(source ?? '').trim().length === 0) {
      throw new Error(emptySourceMessage);
    }
    try {
      new AsyncFunction(
        ...CODE_FUNCTION_PARAMS,
        buildUserProgramBody(source),
      );
      return { ok: true, valid: true, syntax: 'body' };
    } catch (err) {
      if (!(err instanceof SyntaxError) || !MODULE_SYNTAX_RE.test(err.message)) throw err;
      if (sandbox === 'quickjs') {
        throw new SandboxImportError(SANDBOX_ESM_SYNTAX_ERROR_MSG);
      }
      isModuleSyntax = true;
      checkModuleSyntaxWithRuntime(['--check', '--input-type=module'], source);
      return { ok: true, valid: true, syntax: 'module' };
    }
  } catch (err) {
    const stack = includeStack && err instanceof Error ? capStack(err.stack) : undefined;
    const baseError = err instanceof SyntaxError
      ? { kind: 'syntax', name: safeErrorName(err, 'SyntaxError'), message: err.message, ...(stack ? { stack } : {}) }
      : normalizeError(err, { includeStack });
    return {
      ok: false,
      valid: false,
      error: enrichExecutionError(err, baseError, { mode, source: validatedSource, programPath, isModuleSyntax }),
    };
  }
}

const BUN_EXTRA_STDOUT_CONSOLE_METHODS = [
  'table',
  'count',
  'countReset',
  'group',
  'groupCollapsed',
  'dirxml',
  'write',
];

function formatTraceToStderr(origError, ...parts) {
  const stack = new Error().stack?.replace(/^Error\b/, 'Trace') ?? '';
  const label = parts.map(formatLogPart).join(' ');
  const text = label && stack ? `${label}\n${stack}` : (label || stack);
  origError.call(console, text);
}

function createScopedConsole(ctx, originals) {
  const format = (part) => formatLogPart(part, ctx.redactLogValue);
  const makeForwarder = (method) => (...parts) => {
    if (!ctx.finished) {
      ctx.logs.push(parts.map(format).join(' '));
      return;
    }
    originals[method].apply(console, parts);
  };
  const bunExtras = {};
  if (process.versions?.bun) {
    bunExtras.trace = (...parts) => formatTraceToStderr(originals.error, ...parts);
    bunExtras.assert = (condition, ...parts) => {
      if (condition) return;
      const msg = parts.length > 0 ? `Assertion failed: ${parts.map(format).join(' ')}` : 'Assertion failed';
      if (!ctx.finished) {
        ctx.logs.push(msg);
        return;
      }
      originals.error.call(console, msg);
    };
    for (const method of BUN_EXTRA_STDOUT_CONSOLE_METHODS) {
      if (typeof originals[method] === 'function') {
        bunExtras[method] = (...parts) => {
          const line = parts.map(format).join(' ');
          if (!ctx.finished) {
            if (line) ctx.logs.push(line);
            return;
          }
          if (line) originals.error.call(console, line);
        };
      }
    }
  }
  return Object.assign(Object.create(console), {
    log: makeForwarder('log'),
    info: makeForwarder('info'),
    debug: makeForwarder('debug'),
    dir: (obj, opts) => {
      if (!ctx.finished) {
        const prepared = redactLogObject(obj, ctx.redactLogValue);
        ctx.logs.push(inspect(prepared, { depth: 4, breakLength: Infinity, ...(opts && typeof opts === 'object' ? opts : {}) }));
        return;
      }
      originals.dir.call(console, obj, opts);
    },
    ...bunExtras,
  });
}

function acquireGlobalHooks(isolateProcess) {
  activeRuns += 1;
  if (activeRuns === 1) {
    savedConsole = {
      log: console.log,
      info: console.info,
      debug: console.debug,
      dir: console.dir,
      trace: console.trace,
      error: console.error,
      assert: console.assert,
    };
    const origDir = savedConsole.dir;
    const origError = savedConsole.error;
    const makeLogger = (original) => (...parts) => {
      const store = executionContext.getStore();
      if (store && !store.finished) {
        store.logs.push(parts.map((part) => formatLogPart(part, store.redactLogValue)).join(' '));
        return;
      }
      original.apply(console, parts);
    };
    console.log = makeLogger(savedConsole.log);
    console.info = makeLogger(savedConsole.info);
    console.debug = makeLogger(savedConsole.debug);
    console.dir = (obj, opts) => {
      const store = executionContext.getStore();
      if (store && !store.finished) {
        const prepared = redactLogObject(obj, store.redactLogValue);
        store.logs.push(inspect(prepared, { depth: 4, breakLength: Infinity, ...(opts && typeof opts === 'object' ? opts : {}) }));
        return;
      }
      origDir.call(console, obj, opts);
    };
    if (process.versions?.bun) {
      // In Bun, console.* writes directly to native fd 1 bypassing process.stdout.write.
      // Capture or divert all stdout-writing console methods so JSON stdout stays uncorrupted.
      console.trace = (...parts) => formatTraceToStderr(origError, ...parts);
      console.assert = (condition, ...parts) => {
        if (condition) return;
        const store = executionContext.getStore();
        const msg = parts.length > 0 ? `Assertion failed: ${parts.map((part) => formatLogPart(part, store?.redactLogValue)).join(' ')}` : 'Assertion failed';
        if (store && !store.finished) {
          store.logs.push(msg);
          return;
        }
        origError.call(console, msg);
      };
      for (const method of BUN_EXTRA_STDOUT_CONSOLE_METHODS) {
        if (typeof console[method] === 'function') {
          savedConsole[method] = console[method];
          console[method] = (...parts) => {
            const store = executionContext.getStore();
            const line = parts.map((part) => formatLogPart(part, store?.redactLogValue)).join(' ');
            if (store && !store.finished) {
              if (line) store.logs.push(line);
              return;
            }
            if (line) origError.call(console, line);
          };
        }
      }
    }
  }
  if (isolateProcess) {
    activeIsolatedRuns += 1;
    if (activeIsolatedRuns === 1) {
      const origStdoutWrite = process.stdout.write;
      const origProcessExit = process.exit;
      savedStdoutWrite = origStdoutWrite;
      savedProcessExit = origProcessExit;
      process.stdout.write = (chunk, encoding, callback) => {
        const store = executionContext.getStore();
        if (store?.isolateProcess && !store.finished) {
          store.logs.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
          if (typeof encoding === 'function') encoding();
          else if (typeof callback === 'function') callback();
          return true;
        }
        return origStdoutWrite.call(process.stdout, chunk, encoding, callback);
      };
      process.exit = (code) => {
        const store = executionContext.getStore();
        if (store?.isolateProcess && !store.finished) {
          throw new ProcessExitBlockedError(code, store.label);
        }
        return origProcessExit.call(process, code);
      };
    }
  }
  return savedConsole;
}

function releaseGlobalHooks(isolateProcess) {
  activeRuns = Math.max(0, activeRuns - 1);
  if (activeRuns === 0 && savedConsole) {
    console.log = savedConsole.log;
    console.info = savedConsole.info;
    console.debug = savedConsole.debug;
    console.dir = savedConsole.dir;
    console.trace = savedConsole.trace;
    console.assert = savedConsole.assert;
    for (const method of BUN_EXTRA_STDOUT_CONSOLE_METHODS) {
      if (Object.hasOwn(savedConsole, method)) {
        console[method] = savedConsole[method];
      }
    }
    savedConsole = null;
  }
  if (isolateProcess) {
    activeIsolatedRuns = Math.max(0, activeIsolatedRuns - 1);
    if (activeIsolatedRuns === 0) {
      if (savedStdoutWrite) process.stdout.write = savedStdoutWrite;
      if (savedProcessExit) process.exit = savedProcessExit;
      savedStdoutWrite = null;
      savedProcessExit = null;
    }
  }
}

const INLINE_WORKER_ERRORS = { Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError };

// Worker isolation covers inline code and program files on the CLI, the gateway (isolateProcess)
// and the library API (inlineWorker). Args that cannot be cloned stay in-process.
// CODEMODE_INPROCESS=1 is the escape hatch back to the 2.9 in-process runner.
// A compiled standalone binary (bun build --compile) bundles the host but not the worker
// script as a real file, so the worker URL resolves inside the virtual B:~BUN root and the
// Worker constructor fails. Fall back to in-process execution there.
function inlineWorkerScriptAvailable() {
  try {
    return existsSync(fileURLToPath(new URL('./inline-worker.mjs', import.meta.url)));
  } catch {
    return false;
  }
}

function makeReadOnlyPolicyError(message) {
  const err = new Error(message);
  err.name = 'ReadOnlyPolicyBlockedError';
  err.code = 'READONLY_POLICY_BLOCKED';
  return err;
}

function evaluateInlineWorker({
  mode,
  enabled,
  args,
  policyMode = 'default',
  workerScriptExists = inlineWorkerScriptAvailable,
}) {
  if (mode !== 'code' && mode !== 'file') {
    return { use: false, reason: 'unsupported-mode' };
  }
  if (!enabled && policyMode !== 'readonly') {
    return { use: false, reason: 'disabled' };
  }
  const flag = String(process.env.CODEMODE_INPROCESS ?? '').trim().toLowerCase();
  if (policyMode !== 'readonly' && (flag === '1' || flag === 'true' || flag === 'yes')) {
    return { use: false, reason: 'inprocess-env' };
  }
  const scriptAvailable = typeof workerScriptExists === 'function' ? workerScriptExists() : Boolean(workerScriptExists);
  if (!scriptAvailable) {
    return { use: false, reason: 'missing-worker-script' };
  }
  try {
    structuredClone(args);
    return { use: true, reason: null };
  } catch {
    return { use: false, reason: 'non-cloneable-args' };
  }
}

function readonlyWorkerUnavailableDetail(reason) {
  if (reason === 'missing-worker-script') return 'inline worker script is missing (e.g. compiled standalone binary)';
  if (reason === 'non-cloneable-args') return 'non-cloneable args';
  if (reason === 'unsupported-mode') return 'unsupported execution mode';
  return 'worker thread is disabled';
}

function reviveInlineWorkerError(payload, label, revive) {
  if (!payload || payload.nonError) return payload?.value;
  let err;
  if (payload.isToolCallError) {
    err = new ToolCallError(payload.toolName ?? 'unknown', payload.message);
  } else if (payload.name === 'ProcessExitBlockedError') {
    err = new ProcessExitBlockedError(payload.exitCode, label);
  } else {
    const Ctor = INLINE_WORKER_ERRORS[payload.name] ?? Error;
    err = new Ctor(payload.message);
  }
  if (err.name !== payload.name) {
    Object.defineProperty(err, 'name', { value: payload.name, configurable: true, writable: true });
  }
  if (payload.stack) err.stack = payload.stack;
  if (payload.code !== undefined) err.code = payload.code;
  if (payload.toolName !== undefined && err.toolName === undefined) err.toolName = payload.toolName;
  if (payload.exitCode !== undefined && err.exitCode === undefined) err.exitCode = payload.exitCode;
  return revive ? revive(err, payload, (p) => reviveInlineWorkerError(p, label, revive)) : err;
}

export function measurePayload(value) {
  if (value === undefined || value === null) return { chars: 0, bytes: 0 };
  if (typeof value === 'string') return { chars: value.length, bytes: Buffer.byteLength(value, 'utf8') };
  try {
    const text = safeJsonStringify(value);
    if (typeof text !== 'string') return { chars: 0, bytes: 0 };
    return { chars: text.length, bytes: Buffer.byteLength(text, 'utf8') };
  } catch {
    return { chars: 0, bytes: 0 };
  }
}

export function measurePayloadChars(value) {
  return measurePayload(value).chars;
}

export async function executeProgram({
  mode,
  source,
  programPath,
  args = {},
  registry,
  spill,
  sessionState = null,
  outDir = resolveOutDirConfig(),
  alwaysSpill = false,
  compact = false,
  includeStack = false,
  label = 'inline',
  spillStem = label,
  version,
  maxChars = parseMaxChars(),
  maxBytes = null,
  spillThresholdBytes = null,
  noSpill = false,
  redact = true,
  redactPatterns = [],
  project = false,
  projectionProfiles = [],
  pluginProjectors = [],
  timeoutMs,
  signal,
  listTools,
  callTool,
  dispatch = null,
  policy = null,
  getUnavailable,
  getToolCallCount,
  getUpstreamChars,
  getUpstreamBytes,
  projectSessionStats,
  commitSessionStats,
  getCacheStats,
  getQuotaStats,
  callTrace = null,
  getCallTrace,
  getPolicyStats,
  isolateProcess = false,
  // Library callers want the worker but must not let a fallback hijack host globals.
  inlineWorker = isolateProcess,
  workerScriptExists = inlineWorkerScriptAvailable,
  sandbox = 'none',
  sandboxOptions = {},
  emptySourceMessage,
  sourceError,
  log = (line) => console.error(line),
} = {}) {
  const normalizedMaxBytes = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : null;
  const normalizedSpillThresholdBytes = Number.isFinite(spillThresholdBytes) && spillThresholdBytes > 0
    ? Math.floor(spillThresholdBytes)
    : null;
  const isNoSpill = Boolean(noSpill);
  const sandboxMode = parseSandboxMode(sandbox, 'sandbox');
  const logs = [];
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  let result;
  let failed = false;
  let abortedByCaller = false;
  let errorPayload;
  let directExecCalls = 0;
  let directExecChars = 0;
  let directExecBytes = 0;

  const ctx = {
    logs,
    isolateProcess: Boolean(isolateProcess),
    inlineWorker: Boolean(inlineWorker),
    label,
    finished: false,
    // Log parts are formatted to text before the envelope exists, so redact the value before
    // stringifying it (sensitive Map keys and boxed scalars keep their semantics) and count it.
    redactLogValue: (value) => {
      if (redact === false) return { value, count: 0 };
      try {
        const res = redactDeep(value, { patterns: compiledRedactPatterns });
        if (res.count > 0) preRedactionCount += res.count;
        return res;
      } catch {
        return { value, count: 0 };
      }
    },
  };

  const controller = new AbortController();
  const runSignal = controller.signal;
  const abortFromOutside = () => controller.abort(signal.reason);
  const withRunSignal = (opts) => (
    opts === undefined || opts === null
      ? { signal: runSignal }
      : typeof opts === 'object' && !Array.isArray(opts)
        ? { ...opts, signal: mergeSignals(runSignal, opts.signal) }
        : opts
  );
  const scopedMapBounded = (items, concurrency, fn, opts) => mapBounded(
    items,
    concurrency,
    fn,
    withRunSignal(opts),
  );
  const scopedDirectExec = async (run, toolName, cmd, cmdArgs, opts) => {
    const name = typeof toolName === 'string' && toolName.trim() ? toolName : 'execTool';
    const env = stripInheritedAuditKey({ ...process.env });
    const effectiveCwd = (opts && typeof opts === 'object' && !Array.isArray(opts) && typeof opts.cwd === 'string' && opts.cwd.trim())
      ? opts.cwd
      : process.cwd();
    // D4/R5: resolve executable canonically ONCE (realpath + PATH/PATHEXT + regular file),
    // evaluate exec policy (deny-exec > allow-exec > --policy) against that canonical path,
    // and pass that exact resolution to execFile/spawn via RESOLVED_EXEC_SYM (anti-TOCTOU).
    let resolvedExec = null;
    if (typeof policy?.checkExec === 'function') {
      resolvedExec = policy.checkExec(name, cmd, { env, cwd: effectiveCwd });
    } else {
      policy?.check(name, null);
      if (typeof cmd === 'string' && cmd.trim()) {
        resolvedExec = resolveExecutable(cmd, { env, cwd: effectiveCwd });
      }
    }
    if (opts !== undefined && opts !== null && (typeof opts !== 'object' || Array.isArray(opts))) {
      throw new ToolCallError(
        name,
        'expected signature: execTool(toolName, cmd, args: string[], opts?) — e.g. execJson("gh.repo", "gh", ["api", "repos/owner/name"], { signal })',
      );
    }
    const baseOpts = withRunSignal(opts);
    // Direct CLI helpers are dispatched through the same host boundary as registry tools,
    // so an audited run cannot execute a subprocess without a receipt.
    const invoke = (snapshot, extraSignal, budget) => {
      directExecCalls += 1;
      const isObject = baseOpts !== undefined && baseOpts !== null && typeof baseOpts === 'object' && !Array.isArray(baseOpts);
      let callOpts = { ...(isObject ? baseOpts : {}) };
      if (extraSignal) {
        const baseSignal = isObject ? baseOpts.signal : runSignal;
        callOpts.signal = mergeSignals(baseSignal, extraSignal);
      }
      if (budget !== null && budget !== undefined) {
        callOpts[QUOTA_BUDGET] = budget;
      }
      callOpts[RESOLVED_EXEC_SYM] = resolvedExec ? { ...resolvedExec, env } : null;
      return run(name, snapshot.cmd, snapshot.args, callOpts);
    };
    const input = { cmd, args: cmdArgs };
    const traceToken = callTrace?.begin?.(name, input);
    let out;
    try {
      out = await (dispatch ? dispatch.call(name, input, invoke, runSignal) : invoke(input));
    } catch (err) {
      callTrace?.cancel?.(name, traceToken);
      throw err;
    }
    callTrace?.end?.(name, out, traceToken);
    const measuredOut = measurePayload(out);
    directExecChars += measuredOut.chars;
    directExecBytes += measuredOut.bytes;
    return out;
  };
  const scopedExecTool = async (toolName, cmd, cmdArgs, opts) => scopedDirectExec(execTool, toolName, cmd, cmdArgs, opts);
  const scopedExecJson = async (toolName, cmd, cmdArgs, opts) => scopedDirectExec(execJson, toolName, cmd, cmdArgs, opts);
  const scopedExecResult = async (toolName, cmd, cmdArgs, opts) => scopedDirectExec(execResult, toolName, cmd, cmdArgs, opts);

  let timer = null;
  let lastImplicitSpillRead = null;
  // Redactions already applied before the envelope exists (worker fallback value and log
  // formatting); added to the envelope's redaction count at finalize time.
  let preRedactionCount = 0;
  const runState = sessionState ?? createSessionState();
  const trackedSpillConfig = spill?.[SPILL_OUT_CONFIG] ?? null;
  const compiledRedactPatterns = parseRedactPatterns(redactPatterns);
  const runSavePolicy = { enabled: !isNoSpill, redact: redact !== false, patterns: compiledRedactPatterns };
  const runSpill = trackedSpillConfig
    ? createSpillHelper(trackedSpillConfig, {
      onImplicitRead: (info) => { lastImplicitSpillRead = info; },
      onExplicitRead: () => { lastImplicitSpillRead = null; },
      savePolicy: runSavePolicy,
    })
    // A caller-supplied helper carries no save policy, so --no-spill is enforced here.
    : isNoSpill && typeof spill?.save === 'function'
      ? Object.create(spill, {
        save: {
          value() {
            throw new Error('spill.save is disabled by --no-spill (CODEMODE_NO_SPILL); return a summary instead');
          },
        },
      })
      : spill;

  let hooksAcquired = false;
  let listenerAttached = false;
  const execMeta = { isModuleSyntax: mode === 'file' };

  try {
    const inlineWorkerCheck = sandboxMode === 'quickjs'
      ? null
      : evaluateInlineWorker({
        mode,
        enabled: ctx.inlineWorker,
        args,
        policyMode: policy?.mode ?? 'default',
        workerScriptExists,
      });
    if (sandboxMode === 'quickjs') {
      if (sourceError) throw sourceError;
      const allowQuickJSExec = Boolean(policy?.hasAllowExec);
      let quickjsSource = source;
      if (mode === 'file') {
        const fileSource = readFileSync(resolve(programPath), 'utf8');
        quickjsSource = prepareQuickJSSingleFileModule(fileSource, { allowExec: allowQuickJSExec });
      } else if (emptySourceMessage && String(source ?? '').trim().length === 0) {
        throw new Error(emptySourceMessage);
      }
      if (signal) {
        if (signal.aborted) {
          controller.abort(signal.reason);
        } else {
          signal.addEventListener('abort', abortFromOutside, { once: true });
          listenerAttached = true;
        }
      }
      const { executeInQuickJS } = await import('./sandbox/quickjs-runner.mjs');
      result = await executeInQuickJS({
        source: quickjsSource,
        args,
        callTool,
        listTools,
        execTool: allowQuickJSExec ? scopedExecTool : null,
        execJson: allowQuickJSExec ? scopedExecJson : null,
        execResult: allowQuickJSExec ? scopedExecResult : null,
        allowExec: allowQuickJSExec,
        spill: runSpill,
        spillConfig: trackedSpillConfig ? { ...trackedSpillConfig, savePolicy: runSavePolicy } : null,
        sessionState: runState,
        onImplicitSpillRead: (info) => { lastImplicitSpillRead = info; },
        onExplicitRead: () => { lastImplicitSpillRead = null; },
        logs,
        timeoutMs,
        signal: runSignal,
        label,
        maxChars,
        sandboxOptions,
      });
    } else if (policy?.mode === 'readonly' && !inlineWorkerCheck.use) {
      // Fail closed: the readonly guard only exists inside the worker thread, so a readonly run
      // that cannot use one (non-cloneable args, missing worker script / compiled binary) must
      // not fall back to in-process execution. Default policy keeps its documented fallback.
      throw makeReadOnlyPolicyError(`--policy readonly cannot run this program in-process: worker thread unavailable (${readonlyWorkerUnavailableDetail(inlineWorkerCheck.reason)})`);
    } else if (inlineWorkerCheck.use) {
      // Round 1 (v2.10.0): run the program in a killable worker so the host timeout can stop a
      // synchronous loop and an uncaught timer error cannot crash the CLI or the gateway.
      if (sourceError) throw sourceError;
      if (mode === 'code' && emptySourceMessage && String(source ?? '').trim().length === 0) {
        throw new Error(emptySourceMessage);
      }
      if (signal) {
        if (signal.aborted) {
          controller.abort(signal.reason);
        } else {
          signal.addEventListener('abort', abortFromOutside, { once: true });
          listenerAttached = true;
        }
      }
      if (Number.isInteger(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          controller.abort(new ExecutionTimeoutError(timeoutMs, label));
        }, timeoutMs);
      }
      const [{ runInWorker }, { applyErrorExtras }] = await Promise.all([
        import('./inline-worker-host.mjs'),
        import('./inline-worker-errors.mjs'),
      ]);
      result = await runInWorker({
        source,
        programPath: mode === 'file' ? resolve(programPath) : undefined,
        args,
        label,
        moduleSyntaxRe: MODULE_SYNTAX_RE,
        registry,
        state: runState,
        spill: runSpill,
        execTool: scopedExecTool,
        execJson: scopedExecJson,
        execResult: scopedExecResult,
        listTools,
        callTool,
        signal: runSignal,
        logs,
        timeoutMs,
        reviveError: (payload) => reviveInlineWorkerError(payload, label, applyErrorExtras),
        onMeta: (meta) => { if (meta.isModuleSyntax) execMeta.isModuleSyntax = true; },
        redact,
        redactPatterns: redact === false ? [] : compiledRedactPatterns.map((r) => ({ source: r.source, flags: r.flags })),
        onWorkerRedactionCount: (n) => { preRedactionCount += n; },
        policyMode: policy?.mode ?? 'default',
      });
    } else {
      const originals = acquireGlobalHooks(ctx.isolateProcess);
      hooksAcquired = true;
      const scopedConsole = createScopedConsole(ctx, originals);

      if (signal) {
        if (signal.aborted) {
          controller.abort(signal.reason);
        } else {
          signal.addEventListener('abort', abortFromOutside, { once: true });
          listenerAttached = true;
        }
      }
      if (Number.isInteger(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          controller.abort(new ExecutionTimeoutError(timeoutMs, label));
        }, timeoutMs);
      }

      const scope = {
        tools: registry,
        args,
        spill: runSpill,
        state: runState,
        listTools,
        callTool,
        mapBounded: scopedMapBounded,
        execTool: scopedExecTool,
        execJson: scopedExecJson,
        execResult: scopedExecResult,
        signal: runSignal,
        console: scopedConsole,
      };

      result = await executionContext.run(ctx, async () => {
        const programPromise = (async () => {
          if (sourceError) throw sourceError;
          if (emptySourceMessage && String(source ?? '').trim().length === 0) {
            throw new Error(emptySourceMessage);
          }
          if (mode === 'file') {
            const url = `${pathToFileURL(resolve(programPath)).href}?t=${Date.now()}`;
            const mod = await import(url);
            const run = mod.run ?? mod.default;
            if (typeof run !== 'function') {
              throw new Error('program must export run({ tools, args }) or a default function');
            }
            return run(scope);
          }
          return executeSourceCode(source, scope, execMeta);
        })();

        const aborted = new Promise((_resolve, reject) => {
          if (controller.signal.aborted) {
            reject(controller.signal.reason ?? new Error('aborted'));
            return;
          }
          controller.signal.addEventListener(
            'abort',
            () => reject(controller.signal.reason ?? new Error('aborted')),
            { once: true },
          );
        });
        programPromise.catch(() => {});
        return Promise.race([programPromise, aborted]);
      });
    }
  } catch (e) {
    failed = true;
    abortedByCaller = Boolean(signal?.aborted);
    const effectiveError = controller.signal.aborted && controller.signal.reason instanceof ExecutionTimeoutError
      ? controller.signal.reason
      : e;
    errorPayload = enrichExecutionError(
      effectiveError,
      normalizeError(effectiveError, { includeStack: Boolean(includeStack) }),
      { mode, source, registry, programPath, isModuleSyntax: execMeta.isModuleSyntax },
    );
    if (
      lastImplicitSpillRead !== null
      && errorPayload.kind !== 'timeout'
      && errorPayload.kind !== 'process-exit'
    ) {
      const siblings = listRecentSpillSiblings(trackedSpillConfig ?? outDir, lastImplicitSpillRead.name, {
        windowMs: 10_000,
        limit: 3,
      });
      const siblingNote = siblings.length > 0 ? ` (other recent spills: ${siblings.join(', ')})` : '';
      const implicitHint = lastImplicitSpillRead.op === 'grep'
        ? `spill.grep() without name/path resolved latest spill "${lastImplicitSpillRead.name}"${siblingNote}; in parallel runs pass name or path: spill.grep({ name: "${lastImplicitSpillRead.name}", pattern: ... })`
        : `spill.read() with no arguments resolved latest spill "${lastImplicitSpillRead.name}"${siblingNote}; in parallel runs pass the explicit filename or spill.path: spill.read("${lastImplicitSpillRead.name}")`;
      errorPayload = {
        ...errorPayload,
        hint: errorPayload.hint ? `${errorPayload.hint} | ${implicitHint}` : implicitHint,
      };
    }
  } finally {
    ctx.finished = true;
    if (timer) clearTimeout(timer);
    if (listenerAttached && signal) signal.removeEventListener('abort', abortFromOutside);
    if (hooksAcquired) releaseGlobalHooks(ctx.isolateProcess);
  }

  const timedOut = failed && errorPayload?.kind === 'timeout';
  const cancelled = failed && !timedOut && abortedByCaller;
  const exitBlocked = failed && errorPayload?.kind === 'process-exit';

  const finishedMs = Date.now();
  const finishedAt = new Date(finishedMs).toISOString();
  const durationMs = Math.max(0, finishedMs - startedMs);
  const trackedCalls = typeof getToolCallCount === 'function' ? Number(getToolCallCount()) || 0 : 0;
  const toolCalls = Math.max(0, trackedCalls + directExecCalls);
  const turnsSaved = Math.max(0, toolCalls - 1);
  const upstreamChars = Math.max(
    0,
    (typeof getUpstreamChars === 'function' ? Number(getUpstreamChars()) || 0 : 0) + directExecChars,
  );
  const upstreamBytes = Math.max(
    0,
    (typeof getUpstreamBytes === 'function' ? Number(getUpstreamBytes()) || 0 : 0) + directExecBytes,
  );
  const canProjectSession = typeof projectSessionStats === 'function';
  let sessionSnapshot = canProjectSession
    ? projectSessionStats({ toolCalls, turnsSaved, avoidedChars: 0, avoidedCharsBound: false })
    : null;
  // No commit here: `commitSessionStats` mutates the session counters and is not idempotent, and
  // the single commit at the end of this function runs on every path. Committing early when
  // `upstreamChars === 0` counted those runs twice, so `stats.session.runs` (and every other
  // cumulative figure) drifted one ahead per run that moved no upstream bytes.
  // Present only when a call cache is configured for this run (M5).
  const cacheStats = typeof getCacheStats === 'function' ? getCacheStats() : null;
  // Opt-in quota usage (v1.10.0); omitted entirely when no limits are configured.
  const quotaStats = typeof getQuotaStats === 'function' ? getQuotaStats() : null;
  const stats = {
    toolCalls,
    turnsSaved,
    durationMs,
    ...(cacheStats ? { cache: cacheStats } : {}),
    ...(sessionSnapshot ? { session: sessionSnapshot } : {}),
  };
  // B5: nested call trace (absent when disabled with limit 0 or when no traced
  // call completed, so envelopes without nested calls stay byte-identical).
  const callTraceSnapshot = typeof getCallTrace === 'function' ? getCallTrace() : null;
  if (callTraceSnapshot && callTraceSnapshot.summary && callTraceSnapshot.calls.length > 0) {
    stats.calls = callTraceSnapshot.calls;
    stats.callsSummary = callTraceSnapshot.summary;
  }
  // B6: policy outcome, only when a destructive tool was blocked or allowed.
  const policyStats = typeof getPolicyStats === 'function' ? getPolicyStats() : null;
  if (policyStats) stats.policy = policyStats;
  const stamp = startedAt.replace(/[:.]/g, '-');
  const suffix = `${process.pid}-${randomBytes(4).toString('hex')}`;
  const outConfig = normalizeOutConfig(outDir);

  const compareBinary = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const rawUnavailable = typeof getUnavailable === 'function' ? getUnavailable() : [];
  const unavailable = Array.isArray(rawUnavailable)
    ? [...new Set(rawUnavailable.map((x) => String(x)).filter(Boolean))].sort(compareBinary)
    : [];

  const finalizeEnvelope = (envelope) => applyEnvelopeRedaction(envelope, redact, compiledRedactPatterns, preRedactionCount);
  // Projection can remove tags/decode entities and join text that the first redaction pass
  // saw split apart, so the projected view gets the same redaction pass (with cumulative count).
  // redact: false stays a no-op through applyEnvelopeRedaction.
  const projectAndRedact = (envelope) => {
    const hasProfiles = Array.isArray(projectionProfiles) && projectionProfiles.length > 0;
    const hasPluginProjectors = Array.isArray(pluginProjectors) && pluginProjectors.length > 0;
    const projOpts = (hasProfiles || hasPluginProjectors)
      ? {
        ...(hasProfiles ? { profiles: projectionProfiles } : {}),
        ...(hasPluginProjectors ? { pluginProjectors } : {}),
      }
      : undefined;
    const projected = projectEnvelopeResult(envelope, projOpts);
    if (!projected.changed) return envelope;
    if (redact === false) return projected.envelope;
    const priorCount = projected.envelope.stats?.redaction?.count;
    return applyEnvelopeRedaction(
      projected.envelope,
      true,
      compiledRedactPatterns,
      Number.isInteger(priorCount) && priorCount > 0 ? priorCount : 0,
    );
  };

  const serialize = (spillPath, { raw = false } = {}) => {
    const envelope = {
      ...(spillPath ? { spill: { path: spillPath } } : {}),
      ok: !failed,
      ...JSON_ENVELOPE_MARKER,
      version,
      program: label,
      ...(sandboxMode !== 'none' ? { sandbox: sandboxMode } : {}),
      startedAt,
      finishedAt,
      logs,
      ...(failed ? { error: errorPayload } : { result: result ?? null }),
      ...(timedOut ? { timedOut: true } : {}),
      ...(cancelled ? { cancelled: true } : {}),
      ...(unavailable.length > 0 ? { unavailable } : {}),
      ...(quotaStats ? { quota: quotaStats } : {}),
      stats,
    };
    try {
      const redactedEnvelope = finalizeEnvelope(envelope);
      // Projection runs at the LLM-facing boundary, after redaction, and ONLY when raw spill
      // is enabled (otherwise the folded content would be lost). The raw redacted envelope is
      // what the spill receives (serialize(outPath, { raw: true })).
      const finalEnvelope = !raw && project && !isNoSpill
        ? projectAndRedact(redactedEnvelope)
        : redactedEnvelope;
      return { envelope: finalEnvelope, text: safeJsonStringify(finalEnvelope, 2) };
    } catch (e) {
      failed = true;
      const fallbackStack = includeStack && e instanceof Error ? capStack(e.stack) : undefined;
      const fallback = {
        ...(spillPath ? { spill: { path: spillPath } } : {}),
        ok: false,
        ...JSON_ENVELOPE_MARKER,
        version,
        program: label,
        ...(sandboxMode !== 'none' ? { sandbox: sandboxMode } : {}),
        startedAt,
        finishedAt,
        logs,
        error: {
          kind: 'serialization',
          ...(e instanceof Error ? { name: safeErrorName(e, 'Error') } : {}),
          message: e instanceof Error ? e.message : String(e),
          ...(fallbackStack ? { stack: fallbackStack } : {}),
        },
        ...(timedOut ? { timedOut: true } : {}),
        ...(cancelled ? { cancelled: true } : {}),
        ...(unavailable.length > 0 ? { unavailable } : {}),
        stats,
      };
      const finalFallback = finalizeEnvelope(fallback);
      return { envelope: finalFallback, text: safeJsonStringify(finalFallback, 2) };
    }
  };

  const measureEnvelopeText = (entry) => {
    if (!compact) {
      return selectNonCompactUnboundedText({
        envelope: entry.envelope,
        text: entry.text,
        ok: entry.envelope?.ok,
        timedOut: Boolean(entry.envelope?.timedOut),
        upstreamBytes,
        maxChars,
        maxBytes: normalizedMaxBytes,
      }) ?? entry.text;
    }
    return selectCompactUnboundedText(entry.envelope, upstreamBytes, maxChars, normalizedMaxBytes)
      ?? safeJsonStringify(projectCompactEnvelope(entry.envelope), 0);
  };
  const forceSpill = !isNoSpill && Boolean(alwaysSpill);
  let serialized = forceSpill ? null : serialize(null);
  let measuredText = serialized ? measureEnvelopeText(serialized) : null;
  // Se define dentro del bloque que mide; el camino del volcado lo reutiliza después.
  let refineAgainst = null;
  let truncated = measuredText !== null ? exceedsOutputLimit(measuredText, maxChars, normalizedMaxBytes) : false;
  if (upstreamChars > 0) {
    // Measured context reduction. `returnedChars` describes the envelope that is actually written,
    // and that envelope carries `returnedChars`: iterate to a fixed point instead of reporting a
    // number that no longer matches the output. Bounded because the field width is stable.
    let returnedChars = 0;
    let returnedCharsBound = null;
    // The token block is always present whenever context was measured: its presence must not depend
    // on the length that it changes. Gating it on avoidedChars made it flip in and out (adding the
    // block grew the text, which recomputed avoidedChars, which removed the block...), and the loop
    // could end publishing a returnedChars that matched neither state. Only the digits vary, and
    // `estimate: 0` states the truth when nothing was avoided.
    const applyContext = () => {
      const avoidedChars = Math.max(0, upstreamChars - returnedChars);
      const compressionRatio = upstreamChars > 0 ? Number((avoidedChars / upstreamChars).toFixed(3)) : 0;
      stats.context = {
        upstreamChars,
        returnedChars,
        ...(returnedCharsBound ? { returnedCharsBound } : {}),
        avoidedChars,
        compressionRatio,
      };
      // Tokens are never measured here, so they are never published as a bare count: the shared
      // rule carries its own method, and `bound: 'min'` marks savings computed from a capped stdout
      // (the real saving is larger).
      stats.tokens = tokenEstimate(avoidedChars, { bound: returnedCharsBound === 'max' });
      // Session totals are projected here, inside the fixed point, so the envelope that carries
      // them is the same one their numbers describe. They are committed once, after the loop.
      if (canProjectSession) {
        sessionSnapshot = projectSessionStats({
          toolCalls,
          turnsSaved,
          avoidedChars,
          avoidedCharsBound: returnedCharsBound === 'max',
        });
        stats.session = sessionSnapshot;
      }
    };
    // Converges because the token and session blocks no longer appear and disappear: only their
    // digits change, and those are the digits being measured.
    refineAgainst = (measure) => {
      for (let pass = 0; pass < 5; pass += 1) {
        applyContext();
        const measuredText = measure();
        const measured = measuredText.length;
        const capped = exceedsOutputLimit(measuredText, maxChars, normalizedMaxBytes);
        const nextReturned = capped ? Math.min(measured, maxChars) : measured;
        const nextBound = capped ? 'max' : null;
        const settled = nextReturned === returnedChars && nextBound === returnedCharsBound;
        returnedChars = nextReturned;
        returnedCharsBound = nextBound;
        if (settled) return;
      }
    };
    // First against the envelope with no spill path: that is what decides whether it gets truncated.
    refineAgainst(() => serialize(null).text);
    // `stats.context` is always added here, so the measured envelope is never the text that gets
    // written unless this re-serialises. Guarding it on tokens/session left the delivered JSON
    // without the very fields it had just computed.
    if (!forceSpill) {
      serialized = serialize(null);
      measuredText = measureEnvelopeText(serialized);
      truncated = exceedsOutputLimit(measuredText, maxChars, normalizedMaxBytes);
    }
  }
  const exceedsSpillThreshold = !isNoSpill
    && normalizedSpillThresholdBytes !== null
    && measuredText !== null
    && Buffer.byteLength(measuredText, 'utf8') > normalizedSpillThresholdBytes;
  // A projected result always keeps its raw redacted payload on disk so the LLM-facing
  // view is reversible through read_spill, even when the projected envelope fits.
  // Reuse the envelope already serialized above instead of re-running redaction + projection
  // only to read `projection`. When forceSpill already forces the spill there is nothing to
  // probe: serializeBoundary derives the returned view from the raw envelope it spills.
  const projectionProbe = !forceSpill && project ? serialized : null;
  const projectionApplied = Boolean(projectionProbe && projectionProbe.envelope.projection);
  const shouldSpill = !isNoSpill && (forceSpill || truncated || exceedsSpillThreshold || projectionApplied);

  let outPath = null;
  let spillError = null;
  if (shouldSpill) {
    let tmpPath = null;
    try {
      const realOutDir = ensureOutDir(outConfig);
      outPath = resolve(realOutDir, `${spillStem}-${stamp}-${suffix}.json`);
      // One redaction pass per spill attempt: serialize the raw redacted envelope once and
      // derive the projected returned copy from it, instead of redacting the same content
      // twice (returned + spill).
      const serializeBoundary = (spillPath) => {
        const raw = serialize(spillPath, { raw: true });
        if (!project || !raw.envelope || !Object.hasOwn(raw.envelope, 'result')) {
          return { raw, returned: raw };
        }
        const projectedEnvelope = projectAndRedact(raw.envelope);
        return projectedEnvelope !== raw.envelope
          ? { raw, returned: { envelope: projectedEnvelope, text: safeJsonStringify(projectedEnvelope, 2) } }
          : { raw, returned: raw };
      };
      let boundary = serializeBoundary(outPath);
      // El sobre entregado lleva `spill.path`: medir sin él dejaba `returnedChars` corto por la
      // longitud del path y `avoidedChars` pasado. Segunda pasada, ahora contra lo que se entrega.
      if (refineAgainst) {
        refineAgainst(() => serializeBoundary(outPath).returned.text);
        boundary = serializeBoundary(outPath);
      }
      tmpPath = resolve(realOutDir, `.tmp.${process.pid}.${randomBytes(6).toString('hex')}`);
      // Spill the raw redacted envelope BEFORE committing the projected view: if the spill
      // write fails, the caller keeps the full unprojected redacted envelope.
      const spillSerialized = boundary.raw;
      writeFileSync(tmpPath, spillSerialized.text, { mode: 0o600, flag: 'wx' });
      await renameWithRetry(tmpPath, outPath);
      tmpPath = null;
      serialized = boundary.returned;
      truncated = exceedsOutputLimit(serialized.text, maxChars, normalizedMaxBytes);
      try {
        pruneSpillDir(outConfig, { keepPath: outPath });
      } catch {
        // Best-effort retention cleanup; never fail a completed run.
      }
    } catch (e) {
      if (tmpPath && e?.code !== 'EEXIST') {
        try { unlinkSync(tmpPath); } catch {}
      }
      if (e instanceof SpillSecurityError) throw e;
      spillError = e?.code || (e instanceof Error ? e.message : String(e));
      log(`[codemode] spill-write-failed: ${e instanceof Error ? e.message : String(e)}`);
      outPath = null;
      serialized = serialize(null, { raw: true });
      truncated = exceedsOutputLimit(serialized.text, maxChars, normalizedMaxBytes);
    }
  }

  // One commit, after every measurement (including the spill path) is final.
  if (typeof commitSessionStats === 'function') {
    commitSessionStats({
      toolCalls,
      turnsSaved,
      avoidedChars: stats.context ? stats.context.avoidedChars : 0,
      avoidedCharsBound: stats.context ? stats.context.returnedCharsBound === 'max' : false,
    });
  }

  return {
    ok: !failed,
    sandbox: sandboxMode,
    timedOut,
    cancelled,
    exitBlocked,
    envelope: serialized.envelope,
    text: serialized.text,
    logs,
    spillPath: outPath,
    spillError,
    truncated,
    maxChars,
    maxBytes: normalizedMaxBytes,
    upstreamBytes,
    startedAt,
    finishedAt,
  };
}
