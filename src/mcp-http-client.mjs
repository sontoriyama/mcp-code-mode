// Zero-dependency MCP Streamable HTTP + legacy HTTP/SSE client using Node built-in fetch.
// Supports dual-era negotiation (modern server/discover + legacy initialize),
// Mcp-Session-Id tracking, SSE response parsing, AbortSignal cancellation,
// paginated tools/list, and clean DELETE/abort shutdown.
import { PKG_NAME, VERSION } from './version.mjs';
import { formatMcpTimeoutMessage, mergeSignals, ToolCallError } from './core.mjs';
import { QUOTA_BUDGET, QUOTA_CODES, QuotaError } from './quota.mjs';
import { recordInferredType } from './ts-types.mjs';

function byteBudgetOf(opts) {
  const budget = opts && typeof opts === 'object' ? opts[QUOTA_BUDGET] : undefined;
  return typeof budget === 'number' && budget >= 0 ? budget : null;
}

function quotaOverBudgetError(toolName) {
  return new QuotaError(
    QUOTA_CODES.UPSTREAM_BYTES,
    `quota exceeded: response body for "${toolName}" passed the remaining maxUpstreamBytes budget`,
    { toolName: typeof toolName === 'string' ? toolName.slice(0, 256) : null },
  );
}

const DEFAULT_TIMEOUT_MS = 60000;
const MAX_LIST_PAGES = 20;
const MAX_BUFFER_CHARS = 16 * 1024 * 1024;
const MAX_ERROR_BODY_CHARS = 1024;
// The 1 KB above is the budget for the *human-readable snippet*. Parsing happens on a much larger
// body, because truncating valid JSON-RPC before JSON.parse silently drops `err.code` and turns the
// -32020 retry and the -32022 negotiation into dead code.
const MAX_ERROR_BODY_CHARS_FOR_PARSE = 64 * 1024;
const MODERN_PROTOCOL_VERSION = '2026-07-28';
const LEGACY_PROTOCOL_VERSION = '2025-11-25';
const LEGACY_FALLBACK_VERSIONS = [LEGACY_PROTOCOL_VERSION, '2025-06-18', '2025-03-26', '2024-11-05'];
const MODERN_PROBE_TIMEOUT_MS = 3000;

const PKG = { name: PKG_NAME, version: VERSION };
const CLIENT_INFO = Object.freeze({ name: PKG.name, version: PKG.version });

function isModernVersion(version) {
  return typeof version === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(version) && version >= MODERN_PROTOCOL_VERSION;
}

function buildModernMeta(protocolVersion = MODERN_PROTOCOL_VERSION) {
  return {
    'io.modelcontextprotocol/protocolVersion': protocolVersion,
    'io.modelcontextprotocol/clientInfo': { ...CLIENT_INFO },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
}

// MCP 2026-07-28 (stateless revision) mirrors request identity into HTTP headers:
// every request carries `Mcp-Method`, and `Mcp-Name` names the tool/prompt/resource.
// Servers on that revision reject a request without them (-32020).
const HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const BASE64_SENTINEL_RE = /^=\?base64\?[\s\S]*\?=$/;
const HEADER_ANNOTATION = 'x-mcp-header';
const HEADER_MISMATCH_ERROR_CODE = -32020;
const DATA_KEYWORDS = new Set(['const', 'default', 'enum', 'examples']);
const PRIMITIVE_HEADER_TYPES = new Set(['string', 'integer', 'boolean']);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function encodeHeaderValue(value) {
  let plain = value === value.trim() && !BASE64_SENTINEL_RE.test(value);
  for (let i = 0; plain && i < value.length; i++) {
    const code = value.charCodeAt(i);
    plain = code >= 0x20 && code <= 0x7e;
  }
  return plain ? value : `=?base64?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

export function standardRequestHeaders(method, params) {
  const headers = { 'Mcp-Method': method };
  const name = method === 'resources/read'
    ? (isPlainObject(params) ? params.uri : undefined)
    : (method === 'tools/call' || method === 'prompts/get') && isPlainObject(params)
      ? params.name
      : undefined;
  if (typeof name === 'string') headers['Mcp-Name'] = encodeHeaderValue(name);
  return headers;
}

// `x-mcp-header` annotations on a tool's input schema map arguments to Mcp-Param-* headers.
// Annotations reached through `properties` only, on primitive leaves, unique ignoring case.
function toolHeaderBindings(inputSchema) {
  const bindings = [];
  const seen = new Set();
  let problem;
  const visit = (schema, path, depth) => {
    if (problem || depth > 64) return;
    if (Array.isArray(schema)) {
      for (const item of schema) visit(item, undefined, depth + 1);
      return;
    }
    if (!isPlainObject(schema)) return;
    if (Object.hasOwn(schema, HEADER_ANNOTATION)) {
      const header = schema[HEADER_ANNOTATION];
      const types = Array.isArray(schema.type) ? schema.type.filter((t) => t !== 'null') : [schema.type];
      if (!path) problem = `${HEADER_ANNOTATION} outside of nested properties`;
      else if (typeof header !== 'string' || header === '') problem = `${HEADER_ANNOTATION} must be a non-empty string`;
      else if (!HEADER_TOKEN_RE.test(header)) problem = `${HEADER_ANNOTATION} "${header}" is not a valid header name`;
      else if (seen.has(header.toLowerCase())) problem = `${HEADER_ANNOTATION} "${header}" is not unique`;
      else if (types.length !== 1 || !PRIMITIVE_HEADER_TYPES.has(types[0])) {
        problem = `${HEADER_ANNOTATION} "${header}" must be on a string, integer, or boolean property`;
      }
      if (problem) return;
      seen.add(header.toLowerCase());
      bindings.push({ path, header });
    }
    for (const [key, value] of Object.entries(schema)) {
      if (key === HEADER_ANNOTATION || DATA_KEYWORDS.has(key)) continue;
      if (key === 'properties' && path && isPlainObject(value)) {
        for (const [name, property] of Object.entries(value)) visit(property, [...path, name], depth + 1);
      } else {
        visit(value, undefined, depth + 1);
      }
    }
  };
  for (const [key, value] of Object.entries(isPlainObject(inputSchema) ? inputSchema : {})) {
    if (key === HEADER_ANNOTATION) problem = `${HEADER_ANNOTATION} on the schema root`;
    else if (key !== 'properties' && !DATA_KEYWORDS.has(key)) visit(value, undefined, 1);
  }
  if (problem) return { kind: 'invalid', reason: problem };
  for (const [name, property] of Object.entries(isPlainObject(inputSchema?.properties) ? inputSchema.properties : {})) {
    visit(property, [name], 1);
  }
  return problem ? { kind: 'invalid', reason: problem } : { kind: 'valid', bindings };
}

function paramHeaderValue(value) {
  if (typeof value === 'string') return encodeHeaderValue(value);
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'number' && Number.isInteger(value)) return String(value);
  return undefined;
}

/** Stable fingerprint of the Mcp-Param-* headers a call would send, used to detect real changes. */
export function headerSignature(bindings, args) {
  const headers = bindings && bindings.length > 0 ? toolParamHeaders(bindings, args) : undefined;
  if (!headers) return '';
  const keys = Object.keys(headers).sort();
  if (keys.length === 0) return '';
  // Serialized rather than joined with `&`/`=`: a header value may itself contain those, and two
  // different sets must never collapse into the same fingerprint (that decision gates a retry).
  return JSON.stringify(keys.map((key) => [key, headers[key]]));
}

function toolParamHeaders(bindings, args) {
  const headers = {};
  for (const { path, header } of bindings) {
    let value = args;
    for (const key of path) value = isPlainObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
    const encoded = paramHeaderValue(value);
    if (encoded !== undefined) headers[`Mcp-Param-${header}`] = encoded;
  }
  return headers;
}

export function validateHttpUrl(rawUrl, label = 'MCP URL') {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new Error(`${label} must be a non-empty http(s) URL`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`invalid ${label}: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must use http: or https: protocol, got: ${parsed.protocol}`);
  }
  return parsed.href;
}

export function parseSseEvents(text, onEvent) {
  let eventName = 'message';
  let dataLines = [];
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (line === '') {
      if (dataLines.length > 0) {
        onEvent({ event: eventName, data: dataLines.join('\n') });
        dataLines = [];
      }
      eventName = 'message';
      continue;
    }
    if (line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value || 'message';
    else if (field === 'data') dataLines.push(value);
  }
}

/** Extract the JSON-RPC error object from a raw response body, if there is one. */
function parseJsonRpcError(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(raw);
    for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
      // Strict JSON-RPC 2.0 only: proxies, routers and OAuth endpoints also answer with `{error}`
      // shapes, and a stray integer-less `error.code` must never drive a retry or a negotiation.
      if (item
        && typeof item === 'object'
        && item.jsonrpc === '2.0'
        && item.error
        && typeof item.error === 'object'
        && Number.isInteger(item.error.code)) return item.error;
    }
  } catch {}
  return null;
}

/**
 * Whether a failed request may be retried or renegotiated.
 *
 * A conforming server can answer a JSON-RPC error in-band, under HTTP 200 (or an SSE event), and then
 * `err.httpStatus` is `undefined` because the transport never saw an error status. Treating that as
 * unrecoverable silently kills both the -32020 re-list and the -32022 version fallback, which is where
 * every stateless server lives. 401/403 and 5xx are never a stale-cache or a version problem.
 */
function isRecoverableRpcStatus(status) {
  if (status === undefined || status === null) return true;
  if (status >= 200 && status < 300) return true;
  if (status >= 400 && status < 500) return status !== 401 && status !== 403;
  return false;
}

async function readBoundedText(body, maxChars = MAX_BUFFER_CHARS, { truncate = false, byteBudget = null, toolName = 'mcp' } = {}) {
  if (!body || typeof body.getReader !== 'function') return '';
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let receivedBytes = 0;
  let out = '';
  let finished = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (!done && value) {
        receivedBytes += typeof value.byteLength === 'number' ? value.byteLength : value.length;
        // Opt-in quota (v1.10.0): cut mid-stream before buffering the whole body.
        if (byteBudget !== null && receivedBytes > byteBudget) {
          finished = true;
          await reader.cancel().catch(() => {});
          throw quotaOverBudgetError(toolName);
        }
      }
      out += done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (out.length > maxChars) {
        finished = true;
        await reader.cancel().catch(() => {});
        if (truncate) return out.slice(0, maxChars);
        throw new Error('MCP HTTP response exceeded buffer limit');
      }
      if (done) {
        finished = true;
        break;
      }
    }
    return out;
  } finally {
    if (!finished) await reader.cancel().catch(() => {});
    try { reader.releaseLock(); } catch {}
  }
}

async function readSseStream(body, onEvent, { signal, stopWhen, byteBudget = null, toolName = 'mcp' } = {}) {
  if (!body || typeof body.getReader !== 'function') return;
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let eventName = 'message';
  let dataLines = [];
  let eventChars = 0;
  let receivedBytes = 0;
  let stopped = false;
  let reachedDone = false;

  const onAbort = () => {
    stopped = true;
    reader.cancel().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      stopped = true;
      await reader.cancel().catch(() => {});
      try { reader.releaseLock(); } catch {}
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (stopped) break;
      if (done) {
        reachedDone = true;
        buffer += decoder.decode();
      } else {
        // Opt-in quota (v1.10.0): cut the stream as soon as the remaining budget is crossed.
        receivedBytes += value && typeof value.byteLength === 'number' ? value.byteLength : (value ? value.length : 0);
        if (byteBudget !== null && receivedBytes > byteBudget) {
          stopped = true;
          await reader.cancel().catch(() => {});
          throw quotaOverBudgetError(toolName);
        }
        buffer += decoder.decode(value, { stream: true });
      }
      if (buffer.length + eventChars > MAX_BUFFER_CHARS) {
        throw new Error('MCP SSE response exceeded buffer limit');
      }

      let idx;
      while (!stopped && (idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (line === '') {
          if (dataLines.length > 0) {
            onEvent({ event: eventName, data: dataLines.join('\n') });
            dataLines = [];
            eventChars = 0;
            eventName = 'message';
            if (stopped || stopWhen?.()) {
              stopped = true;
              await reader.cancel().catch(() => {});
              return;
            }
          } else {
            eventName = 'message';
          }
          continue;
        }
        if (line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        let fieldValue = colon === -1 ? '' : line.slice(colon + 1);
        if (fieldValue.startsWith(' ')) fieldValue = fieldValue.slice(1);
        if (field === 'event') eventName = fieldValue || 'message';
        else if (field === 'data') {
          eventChars += fieldValue.length + 1;
          if (eventChars > MAX_BUFFER_CHARS) {
            throw new Error('MCP SSE response exceeded buffer limit');
          }
          dataLines.push(fieldValue);
        }
      }

      if (done || stopped) break;
    }
    if (!stopped && dataLines.length > 0) {
      onEvent({ event: eventName, data: dataLines.join('\n') });
    }
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    if (!reachedDone && !stopped) await reader.cancel().catch(() => {});
    try { reader.releaseLock(); } catch {}
  }
}

function raceWithAbort(promise, toolName, { signal, timeout } = {}) {
  if (signal?.aborted) {
    return Promise.reject(new ToolCallError(toolName, 'aborted'));
  }
  if (!signal && !(Number.isInteger(timeout) && timeout > 0)) {
    return promise;
  }
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(new ToolCallError(toolName, 'aborted while waiting for MCP HTTP initialization'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    if (Number.isInteger(timeout) && timeout > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        const err = new ToolCallError(toolName, `MCP HTTP initialization timed out after ${timeout}ms`);
        err.timedOut = true;
        rejectPromise(err);
      }, timeout);
      timer.unref?.();
    }
    promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(err);
      },
    );
  });
}

function makeTimeoutSignal(timeoutMs, outerSignal) {
  const controller = new AbortController();
  let timer = null;
  let timedOut = false;
  if (Number.isInteger(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
  }
  const merged = mergeSignals(outerSignal, controller.signal);
  return {
    signal: merged,
    wasTimedOut: () => timedOut,
    cleanup: () => {
      if (timer) clearTimeout(timer);
    },
  };
}

export class McpHttpClient {
  constructor(alias, config, opts = {}) {
    this.alias = alias;
    this.url = validateHttpUrl(config.url, `MCP server "${alias}" url`);
    this.config = config;
    this.transport = config.transport || 'auto'; // 'auto' | 'http' | 'sse'
    this.headers = config.headers ? { ...config.headers } : {};
    this.verbose = Boolean(opts?.verbose) || process.env.CODEMODE_MCP_VERBOSE === '1';
    this.compactInputSchema = opts?.compactInputSchema;
    this.unwrapMcpResult = opts?.unwrapMcpResult;
    this.inferredTypes = opts?.inferredTypes ?? null;

    this.nextId = 1;
    this.era = null;
    this.protocolVersion = null;
    this.sessionId = null;
    this.serverInfo = null;
    this.instructions = undefined;
    this.readyPromise = null;
    this.negotiateController = null;
    this.closed = false;
    this.closePromise = null;

    // Legacy SSE state
    this.mode = this.transport === 'sse' ? 'sse' : 'http';
    this.sseEndpoint = null;
    this.sseController = null;
    this.sseConnectPromise = null;
    this.sseLoopPromise = null;
    this.pending = new Map();
    // `x-mcp-header` bindings per tool, on the stateless revision.
    this.toolHeaders = new Map();
    // Tools whose annotation is unusable, with the reason. Initialized here so a call before the
    // first tools/list sees an empty map instead of `undefined`.
    this.invalidTools = new Map();
    // Single-flight for tools/list: N concurrent cold calls must share one listing.
    this._listToolsInFlight = null;
  }

  _baseHeaders({ accept = 'application/json, text/event-stream', contentType = 'application/json', extra } = {}) {
    const h = new Headers();
    for (const [k, v] of Object.entries(this.headers)) {
      h.set(k, v);
    }
    if (contentType) h.set('Content-Type', contentType);
    if (accept) h.set('Accept', accept);
    if (this.sessionId) h.set('Mcp-Session-Id', this.sessionId);
    if (this.protocolVersion) h.set('MCP-Protocol-Version', this.protocolVersion);
    if (extra) {
      for (const [k, v] of Object.entries(extra)) h.set(k, v);
    }
    return h;
  }

  // The stateless revision has no handshake, so request identity rides on HTTP headers.
  // `server/discover` is the probe that decides whether we are on that revision at all,
  // so it must carry its header before `era` is known.
  _requestHeaders(payload, extra) {
    if (!payload || typeof payload.method !== 'string') return extra;
    if (this.era !== 'modern' && payload.method !== 'server/discover') return extra;
    return { ...standardRequestHeaders(payload.method, payload.params), ...extra };
  }

  _withRequestMeta(method, params) {
    if (this.era !== 'modern' || method === 'server/discover' || method === 'initialize') {
      return params;
    }
    return {
      ...(params && typeof params === 'object' ? params : {}),
      _meta: buildModernMeta(this.protocolVersion ?? MODERN_PROTOCOL_VERSION),
    };
  }

  _failAll(err) {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      entry.cleanup();
      entry.reject(err);
    }
  }

  // Inbound `notifications/cancelled` (v1.10.0): best-effort settlement of the matching
  // pending request. Unknown ids and malformed frames are ignored, never thrown: the read
  // loop must not break and unrelated pending calls must stay untouched.
  _handleInboundNotification(msg) {
    try {
      if (!msg || typeof msg !== 'object' || msg.method !== 'notifications/cancelled') return;
      const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
      const requestId = params.requestId;
      if (requestId === undefined || requestId === null) return;
      const entry = this.pending.get(requestId);
      if (!entry) return;
      this.pending.delete(requestId);
      try { entry.cleanup(); } catch {}
      entry.reject(new ToolCallError(entry.toolName, 'MCP request cancelled by server'));
    } catch {
      // Best-effort only: an inbound cancellation never breaks the transport loop.
    }
  }

  async _connectLegacySse(toolName, opts = {}) {
    if (this.closed) {
      throw new ToolCallError(toolName, 'MCP client is closed');
    }
    if (opts?.signal?.aborted) {
      throw new ToolCallError(toolName, 'aborted');
    }
    if (this.sseEndpoint && this.sseController && !this.sseController.signal.aborted) {
      return;
    }
    if (!this.sseConnectPromise) {
      const p = this._openLegacySse(toolName).finally(() => {
        if (this.sseConnectPromise === p) this.sseConnectPromise = null;
      });
      p.catch(() => {});
      this.sseConnectPromise = p;
    }
    await raceWithAbort(this.sseConnectPromise, toolName, opts);
  }

  async _openLegacySse(toolName) {
    const timeout = this.config.timeout ?? DEFAULT_TIMEOUT_MS;
    const sseCtrl = new AbortController();
    this.sseController = sseCtrl;

    const baseOrigin = new URL(this.url).origin;
    const connectGuard = makeTimeoutSignal(timeout);
    let endpointResolved = false;
    let resolveEndpoint;
    let rejectEndpoint;
    const endpointReady = new Promise((resFn, rejFn) => {
      resolveEndpoint = resFn;
      rejectEndpoint = rejFn;
    });
    endpointReady.catch(() => {});

    const onGuardAbort = () => {
      if (endpointResolved) return;
      sseCtrl.abort(connectGuard.signal?.reason);
      const err = new ToolCallError(
        toolName,
        connectGuard.wasTimedOut()
          ? `MCP SSE endpoint handshake timed out after ${timeout}ms`
          : 'MCP SSE endpoint handshake aborted',
      );
      if (connectGuard.wasTimedOut()) err.timedOut = true;
      rejectEndpoint(err);
    };
    if (connectGuard.signal?.aborted) {
      connectGuard.cleanup();
      if (this.sseController === sseCtrl) this.sseController = null;
      throw new ToolCallError(toolName, 'MCP SSE endpoint handshake aborted');
    }
    connectGuard.signal?.addEventListener('abort', onGuardAbort, { once: true });

    let res;
    try {
      res = await this._fetchSameOrigin(this.url, {
        method: 'GET',
        headers: this._baseHeaders({ accept: 'text/event-stream', contentType: null }),
        signal: sseCtrl.signal,
      }, toolName);
    } catch (err) {
      connectGuard.signal?.removeEventListener('abort', onGuardAbort);
      connectGuard.cleanup();
      if (this.sseController === sseCtrl) this.sseController = null;
      if (err instanceof ToolCallError) throw err;
      const isTo = connectGuard.wasTimedOut();
      const msg = isTo
        ? `MCP SSE connect timed out after ${timeout}ms`
        : `MCP SSE connect failed: ${err instanceof Error ? err.message : String(err)}`;
      const tErr = new ToolCallError(toolName, msg);
      if (isTo) tErr.timedOut = true;
      throw tErr;
    }

    if (!res.ok) {
      let snippet = '';
      try {
        snippet = await readBoundedText(res.body, MAX_ERROR_BODY_CHARS, { truncate: true });
      } catch {
        // ignore abort/timeout while reading error body
      } finally {
        connectGuard.signal?.removeEventListener('abort', onGuardAbort);
        connectGuard.cleanup();
        if (this.sseController === sseCtrl) this.sseController = null;
      }
      throw new ToolCallError(toolName, `MCP SSE HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`);
    }

    this.sseLoopPromise = readSseStream(
      res.body,
      ({ event, data }) => {
        if (event === 'endpoint' && !endpointResolved) {
          if (this.sseController !== sseCtrl || this.closed) return;
          try {
            const resolved = new URL(data.trim(), this.url);
            if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
              throw new Error(`unsupported endpoint protocol: ${resolved.protocol}`);
            }
            if (resolved.origin !== baseOrigin) {
              throw new Error(`refusing cross-origin SSE endpoint: ${resolved.origin} !== ${baseOrigin}`);
            }
            endpointResolved = true;
            this.sseEndpoint = resolved.href;
            resolveEndpoint(this.sseEndpoint);
          } catch (e) {
            sseCtrl.abort(e);
            rejectEndpoint(new ToolCallError(toolName, `invalid SSE endpoint: ${e instanceof Error ? e.message : String(e)}`));
          }
          return;
        }
        if (event === 'message' && data) {
          let msg;
          try { msg = JSON.parse(data); } catch { return; }
          if (!msg || typeof msg !== 'object') return;
          if (msg.method === 'notifications/cancelled') {
            this._handleInboundNotification(msg);
            return;
          }
          if (msg.id !== undefined && this.pending.has(msg.id)) {
            const entry = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            entry.cleanup();
            if (msg.error !== undefined && msg.error !== null) {
              const errMsg = msg.error.message || JSON.stringify(msg.error);
              const err = new ToolCallError(entry.toolName, errMsg);
              if (msg.error.code !== undefined) err.code = msg.error.code;
              if (msg.error.data !== undefined) err.data = msg.error.data;
              entry.reject(err);
            } else {
              entry.resolve(msg.result);
            }
          }
        }
      },
      { signal: sseCtrl.signal },
    ).catch((err) => {
      if (!this.closed && this.verbose) {
        process.stderr.write(`[mcp:${this.alias}:sse-error] ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }).finally(() => {
      if (this.sseController === sseCtrl) {
        this.sseController = null;
        this.sseEndpoint = null;
        if (!this.closed) {
          this.readyPromise = null;
          this.era = null;
          this.protocolVersion = null;
          this.sessionId = null;
          this._failAll(new ToolCallError(`mcp.${this.alias}`, 'MCP SSE stream closed unexpectedly'));
        }
      }
      if (!endpointResolved) {
        rejectEndpoint(new ToolCallError(toolName, 'MCP SSE stream closed before endpoint event'));
      }
    });

    try {
      await endpointReady;
    } catch (err) {
      sseCtrl.abort(err);
      if (this.sseController === sseCtrl) {
        this.sseController = null;
        this.sseEndpoint = null;
      }
      throw err;
    } finally {
      connectGuard.signal?.removeEventListener('abort', onGuardAbort);
      connectGuard.cleanup();
    }
  }

  async _fetchSameOrigin(initialUrl, init, toolName, maxRedirects = 3) {
    let currentUrl = initialUrl;
    const baseOrigin = new URL(initialUrl).origin;
    for (let hops = 0; hops <= maxRedirects; hops++) {
      const res = await fetch(currentUrl, { ...init, redirect: 'manual' });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        try { await res.body?.cancel(); } catch {}
        if (!loc) {
          throw new ToolCallError(toolName, `MCP HTTP redirect ${res.status} without Location header`);
        }
        const nextUrl = new URL(loc, currentUrl);
        if (nextUrl.origin !== baseOrigin) {
          throw new ToolCallError(toolName, `refusing cross-origin HTTP redirect from ${baseOrigin} to ${nextUrl.origin}`);
        }
        if (hops === maxRedirects) {
          throw new ToolCallError(toolName, `too many HTTP redirects (max ${maxRedirects})`);
        }
        currentUrl = nextUrl.href;
        continue;
      }
      return res;
    }
    throw new ToolCallError(toolName, 'unexpected redirect loop');
  }

  async _postJsonRpc(targetUrl, payload, { toolName, isNotification = false, timeout, signal, extraHeaders, byteBudget = null } = {}) {
    const ms = Number.isInteger(timeout) && timeout > 0
      ? timeout
      : (this.config.timeout ?? DEFAULT_TIMEOUT_MS);
    const guard = makeTimeoutSignal(ms, signal);
    const throwIfCancelled = () => {
      if (guard.wasTimedOut()) {
        if (!isNotification && payload.id !== undefined) {
          void this._notify(toolName, 'notifications/cancelled', { requestId: payload.id, reason: 'timeout' });
        }
        const tErr = new ToolCallError(toolName, formatMcpTimeoutMessage(payload.method, ms, 'HTTP'));
        tErr.timedOut = true;
        throw tErr;
      }
      if (signal?.aborted) {
        if (!isNotification && payload.id !== undefined) {
          void this._notify(toolName, 'notifications/cancelled', { requestId: payload.id, reason: 'aborted' });
        }
        throw new ToolCallError(toolName, `MCP HTTP request "${payload.method}" aborted`);
      }
    };

    let res;
    try {
      res = await this._fetchSameOrigin(targetUrl, {
        method: 'POST',
        headers: this._baseHeaders({ extra: this._requestHeaders(payload, extraHeaders) }),
        body: JSON.stringify(payload),
        signal: guard.signal,
      }, toolName);
    } catch (err) {
      guard.cleanup();
      if (err instanceof ToolCallError) throw err;
      throwIfCancelled();
      throw new ToolCallError(toolName, `MCP HTTP request failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;

    if (res.status === 202 || res.status === 204) {
      guard.cleanup();
      try { await res.body?.cancel(); } catch {}
      return { status: res.status, message: null };
    }

    if (!res.ok) {
      let rawBody = '';
      try { rawBody = await readBoundedText(res.body, MAX_ERROR_BODY_CHARS_FOR_PARSE, { truncate: true }); } catch {}
      guard.cleanup();
      // Parse the (large) body first; only the fallback message gets the 1 KB snippet.
      const jsonRpcError = parseJsonRpcError(rawBody);
      const snippet = rawBody.length > MAX_ERROR_BODY_CHARS
        ? `${rawBody.slice(0, MAX_ERROR_BODY_CHARS)}…[truncated]`
        : rawBody;
      // The server text goes into the message the model reads, so it needs the same 1 KB ceiling as
      // the fallback snippet: a 40 KiB stack trace would push the envelope out of the context window.
      // An empty or non-string message is omitted instead of leaving a dangling `: `.
      const rpcMessageText = typeof jsonRpcError?.message === 'string'
        ? jsonRpcError.message.slice(0, MAX_ERROR_BODY_CHARS)
        : (jsonRpcError?.message === undefined || jsonRpcError?.message === null ? '' : String(jsonRpcError.message).slice(0, MAX_ERROR_BODY_CHARS));
      const err = new ToolCallError(
        toolName,
        jsonRpcError
          ? `MCP HTTP ${res.status} for "${payload.method}" (JSON-RPC ${jsonRpcError.code})${rpcMessageText ? `: ${rpcMessageText}` : ''}`
          : `MCP HTTP ${res.status} for "${payload.method}"${snippet ? `: ${snippet}` : ''}`,
      );
      err.httpStatus = res.status;
      // A stateless server may answer a JSON-RPC error with a non-2xx status, so the code travels in
      // the body. Negotiation (-32022) and the header-mismatch retry (-32020) both key on err.code:
      // dropping it here turns every one of those recovery paths into dead code.
      if (jsonRpcError) {
        err.code = jsonRpcError.code;
        if (jsonRpcError.data !== undefined) err.data = jsonRpcError.data;
        // The raw server text stays available even though the message is now composed.
        if (jsonRpcError.message !== undefined) err.rpcMessage = String(jsonRpcError.message);
      }
      throw err;
    }

    if (isNotification) {
      guard.cleanup();
      try { await res.body?.cancel(); } catch {}
      return { status: res.status, message: null };
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    try {
      if (contentType.includes('text/event-stream')) {
        let matched = null;
        await readSseStream(
          res.body,
          ({ data }) => {
            if (!data) return;
            let parsed;
            try { parsed = JSON.parse(data); } catch { return; }
            const items = Array.isArray(parsed) ? parsed : [parsed];
            for (const item of items) {
              if (item && typeof item === 'object' && item.method === 'notifications/cancelled') {
                this._handleInboundNotification(item);
                continue;
              }
              if (item && typeof item === 'object' && item.id === payload.id) {
                matched = item;
                break;
              }
            }
          },
          { signal: guard.signal, stopWhen: () => matched !== null, byteBudget, toolName },
        );
        if (matched === null) throwIfCancelled();
        return { status: res.status, message: matched };
      }

      const rawText = await readBoundedText(res.body, MAX_BUFFER_CHARS, { byteBudget, toolName });
      if (!rawText.trim()) {
        throwIfCancelled();
        return { status: res.status, message: null };
      }
      const parsed = JSON.parse(rawText);
      if (Array.isArray(parsed)) {
        const matched = parsed.find((m) => m && typeof m === 'object' && m.id === payload.id) ?? null;
        return { status: res.status, message: matched };
      }
      return { status: res.status, message: parsed };
    } catch (err) {
      if (err instanceof ToolCallError || err instanceof QuotaError) throw err;
      throwIfCancelled();
      throw new ToolCallError(toolName, `MCP HTTP response parse error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      guard.cleanup();
    }
  }

  async _request(toolName, method, params, opts = {}, extraHeaders) {
    if (this.closed) {
      throw new ToolCallError(toolName, 'MCP client is closed');
    }
    if (opts?.signal?.aborted) {
      throw new ToolCallError(toolName, 'aborted');
    }

    const id = this.nextId++;
    const payloadParams = this._withRequestMeta(method, params);
    const payload = { jsonrpc: '2.0', id, method, params: payloadParams };

    if (this.mode === 'sse') {
      await this._connectLegacySse(toolName, opts);
      const endpoint = this.sseEndpoint;
      if (!endpoint) {
        throw new ToolCallError(toolName, 'MCP SSE endpoint is not available');
      }
      const ms = Number.isInteger(opts?.timeout) && opts.timeout > 0
        ? opts.timeout
        : (this.config.timeout ?? DEFAULT_TIMEOUT_MS);

      const responsePromise = new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          cleanup();
          void this._notify(toolName, 'notifications/cancelled', { requestId: id, reason: 'timeout' });
          const tErr = new ToolCallError(toolName, formatMcpTimeoutMessage(method, ms, 'SSE'));
          tErr.timedOut = true;
          rejectPromise(tErr);
        }, ms);
        timer.unref?.();

        const onAbort = () => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          cleanup();
          void this._notify(toolName, 'notifications/cancelled', { requestId: id, reason: 'aborted' });
          rejectPromise(new ToolCallError(toolName, `MCP SSE request "${method}" aborted`));
        };

        const cleanup = () => {
          clearTimeout(timer);
          if (opts?.signal) opts.signal.removeEventListener('abort', onAbort);
        };

        if (opts?.signal) opts.signal.addEventListener('abort', onAbort, { once: true });
        this.pending.set(id, { toolName, resolve: resolvePromise, reject: rejectPromise, cleanup });
      });
      // Prevent UnhandledPromiseRejection if responsePromise rejects while POST is in-flight.
      responsePromise.catch(() => {});

      try {
        await this._postJsonRpc(endpoint, payload, {
          toolName,
          isNotification: true,
          timeout: ms,
          signal: opts?.signal,
        });
      } catch (err) {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          entry.cleanup();
        }
        throw err;
      }
      return responsePromise;
    }

    const { message } = await this._postJsonRpc(this.url, payload, {
      toolName,
      timeout: opts?.timeout,
      signal: opts?.signal,
      extraHeaders,
      byteBudget: byteBudgetOf(opts),
    });
    if (!message || typeof message !== 'object') {
      throw new ToolCallError(toolName, `MCP HTTP server returned empty response for "${method}"`);
    }
    if (message.error !== undefined && message.error !== null) {
      const errMsg = message.error.message || JSON.stringify(message.error);
      const err = new ToolCallError(toolName, errMsg);
      if (message.error.code !== undefined) err.code = message.error.code;
      if (message.error.data !== undefined) err.data = message.error.data;
      throw err;
    }
    return message.result;
  }

  async _notify(toolName, method, params, opts = {}) {
    const targetUrl = this.mode === 'sse' ? this.sseEndpoint : this.url;
    if (!targetUrl) return;
    const payload = { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) };
    try {
      await this._postJsonRpc(targetUrl, payload, {
        toolName,
        isNotification: true,
        timeout: Math.min(opts?.timeout ?? 5000, 5000),
        signal: opts?.signal,
      });
    } catch {
      // Best-effort notification delivery
    }
  }

  async ensureReady(opts = {}) {
    const toolName = `mcp.${this.alias}`;
    if (this.closed) {
      throw new ToolCallError(toolName, 'MCP client is closed');
    }
    if (opts?.signal?.aborted) {
      throw new ToolCallError(toolName, 'aborted');
    }
    if (!this.readyPromise) {
      const negCtrl = new AbortController();
      this.negotiateController = negCtrl;
      const p = this._negotiate(toolName, negCtrl.signal).catch((err) => {
        if (this.readyPromise === p) {
          this.readyPromise = null;
          this.era = null;
          this.protocolVersion = null;
        }
        throw err;
      }).finally(() => {
        if (this.negotiateController === negCtrl) this.negotiateController = null;
      });
      p.catch(() => {});
      this.readyPromise = p;
    }
    await raceWithAbort(this.readyPromise, toolName, opts);
  }

  async _negotiate(toolName, signal) {
    if (this.mode === 'sse') {
      await this._connectLegacySse(toolName, { signal });
      await this._initializeLegacy(toolName, { signal });
      return;
    }

    const effectiveTimeout = this.config.timeout ?? DEFAULT_TIMEOUT_MS;
    const probeTimeout = Math.min(effectiveTimeout, MODERN_PROBE_TIMEOUT_MS);

    try {
      const res = await this._request(
        toolName,
        'server/discover',
        { _meta: buildModernMeta(MODERN_PROTOCOL_VERSION) },
        { timeout: probeTimeout, signal },
      );
      if (this.closed || signal?.aborted) {
        throw new ToolCallError(toolName, this.closed ? 'MCP client is closed' : 'aborted');
      }
      this.era = 'modern';
      this.protocolVersion = MODERN_PROTOCOL_VERSION;
      const info = res?._meta?.['io.modelcontextprotocol/serverInfo'];
      if (info && typeof info === 'object') this.serverInfo = info;
      if (typeof res?.instructions === 'string') this.instructions = res.instructions;
      return;
    } catch (err) {
      if (this.closed || signal?.aborted) throw err;
      if (err?.httpStatus === 401 || err?.httpStatus === 403) throw err;
      if (err?.timedOut && effectiveTimeout <= MODERN_PROBE_TIMEOUT_MS) {
        throw err;
      }
      if (err?.httpStatus === 405 && this.transport === 'auto') {
        this.mode = 'sse';
        await this._connectLegacySse(toolName, { signal });
        await this._initializeLegacy(toolName, { signal });
        return;
      }
      // Protocol negotiation is a client-input problem: acting on it only makes sense when the
      // server rejected the request itself. A 5xx or a proxy error that happens to carry
      // -32022 must not make us re-probe with a different version. An in-band error (HTTP 200 /
      // SSE) has no status at all, and that is the common case for a stateless server.
      const recoverable = isRecoverableRpcStatus(err?.httpStatus);
      if (recoverable && err?.code === -32022 && Array.isArray(err?.data?.supported)) {
        const chosen = err.data.supported.find((v) => isModernVersion(v));
        if (chosen) {
          const res = await this._request(
            toolName,
            'server/discover',
            { _meta: buildModernMeta(chosen) },
            { timeout: probeTimeout, signal },
          );
          if (this.closed || signal?.aborted) {
            throw new ToolCallError(toolName, this.closed ? 'MCP client is closed' : 'aborted');
          }
          this.era = 'modern';
          this.protocolVersion = chosen;
          const info = res?._meta?.['io.modelcontextprotocol/serverInfo'];
          if (info && typeof info === 'object') this.serverInfo = info;
          if (typeof res?.instructions === 'string') this.instructions = res.instructions;
          return;
        }
      } else if (recoverable && (err?.code === -32020 || err?.code === -32021)) {
        this.era = 'modern';
        this.protocolVersion = MODERN_PROTOCOL_VERSION;
        return;
      }
    }

    try {
      await this._initializeLegacy(toolName, { signal });
    } catch (err) {
      if (this.closed || signal?.aborted) throw err;
      if (err?.httpStatus === 405 && this.transport === 'auto' && this.mode === 'http') {
        this.mode = 'sse';
        await this._connectLegacySse(toolName, { signal });
        await this._initializeLegacy(toolName, { signal });
        return;
      }
      throw err;
    }
  }

  async _initializeLegacy(toolName, opts = {}) {
    let lastError;
    for (const version of LEGACY_FALLBACK_VERSIONS) {
      if (this.closed || opts?.signal?.aborted) {
        throw new ToolCallError(toolName, this.closed ? 'MCP client is closed' : 'aborted');
      }
      try {
        const res = await this._request(toolName, 'initialize', {
          protocolVersion: version,
          capabilities: {},
          clientInfo: { ...CLIENT_INFO },
        }, opts);
        if (this.closed || opts?.signal?.aborted) {
          throw new ToolCallError(toolName, this.closed ? 'MCP client is closed' : 'aborted');
        }
        this.era = 'legacy';
        this.protocolVersion = typeof res?.protocolVersion === 'string' ? res.protocolVersion : version;
        if (res?.serverInfo && typeof res.serverInfo === 'object') this.serverInfo = res.serverInfo;
        if (typeof res?.instructions === 'string') this.instructions = res.instructions;
        await this._notify(toolName, 'notifications/initialized', undefined, opts);
        return;
      } catch (err) {
        if (this.closed || opts?.signal?.aborted) throw err;
        lastError = err;
        const rejectedVersion = err?.code === -32602 && /protocol/i.test(String(err?.message ?? ''));
        if (!rejectedVersion) break;
      }
    }
    throw lastError ?? new ToolCallError(toolName, 'MCP HTTP initialization failed');
  }

  async listTools(opts) {
    // Single-flight: concurrent cold callers share one tools/list instead of each firing its own
    // (which under mapBounded produced a thundering herd and out-of-order cache swaps).
    // Only the promise is shared: it runs without any one caller's signal, so a caller that aborts
    // must not cancel the listing the others are waiting for, and each waiter races its own signal.
    if (!this._listToolsInFlight) {
      const run = this._listTools({ ...opts, signal: undefined }).finally(() => {
        if (this._listToolsInFlight === run) this._listToolsInFlight = null;
      });
      this._listToolsInFlight = run;
    }
    return raceWithAbort(this._listToolsInFlight, `mcp.${this.alias}`, opts);
  }

  async _listTools(opts) {
    await this.ensureReady(opts);
    const items = [];
    // Bindings are built aside and swapped in only when the whole listing succeeded, so a failed
    // re-list keeps the previous cache instead of wiping it mid-flight, and a tool that dropped its
    // annotations loses its stale entry.
    const nextToolHeaders = new Map();
    const nextInvalidTools = new Map();
    let cursor;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const res = await this._request(
        `mcp.${this.alias}`,
        'tools/list',
        cursor ? { cursor } : {},
        opts,
      );
      if (Array.isArray(res?.tools)) {
        for (const t of res.tools) {
          if (!t || typeof t.name !== 'string') continue;
          if (this.era === 'modern') {
            const bindings = toolHeaderBindings(t.inputSchema);
            if (bindings.kind === 'invalid') {
              // One bad annotation must not cost the whole server: remember why and fail only when
              // that specific tool is invoked.
              nextInvalidTools.set(t.name, bindings.reason);
            } else if (bindings.bindings.length > 0) {
              nextToolHeaders.set(t.name, bindings.bindings);
            }
          }
          items.push({
            name: `mcp.${this.alias}.${t.name}`,
            rawName: t.name,
            alias: this.alias,
            source: `mcp:${this.alias}`,
            description: typeof t.description === 'string' ? t.description.trim().slice(0, 140) : '',
            params: typeof this.compactInputSchema === 'function' ? this.compactInputSchema(t.inputSchema) : {},
            parse: 'mcp',
            // Upstream-declared return contract; kept so list_tools can render a
            // compact TypeScript signature instead of dropping it.
            ...(t.outputSchema && typeof t.outputSchema === 'object'
              ? { outputSchema: t.outputSchema }
              : {}),
            // Kept so the call cache can tell a declared read-only tool from anything else.
            ...(t.annotations && typeof t.annotations === 'object'
              ? { annotations: { ...t.annotations } }
              : {}),
          });
        }
      }
      if (!res?.nextCursor || res.nextCursor === cursor) break;
      cursor = res.nextCursor;
    }
    this.toolHeaders = nextToolHeaders;
    this.invalidTools = nextInvalidTools;
    return items;
  }

  async callTool(rawToolName, args = {}, opts) {
    await this.ensureReady(opts);
    const rejected = (reason) => new ToolCallError(
      `mcp.${this.alias}`,
      `Excluded MCP tool "${rawToolName}": ${reason} (MCP 2026-07-28 server)`,
    );
    const excluded = this.invalidTools?.get(rawToolName);
    if (excluded !== undefined) throw rejected(excluded);
    const fullName = `mcp.${this.alias}.${rawToolName}`;
    let sentSignature = '';
    const callOnce = async () => {
      const bindings = this.toolHeaders.get(rawToolName);
      const extraHeaders = bindings ? toolParamHeaders(bindings, args) : undefined;
      // Re-checked here, not only at entry: a tool can lose its annotations between the listing we
      // started with and the re-list that a -32020 triggers.
      const nowExcluded = this.invalidTools?.get(rawToolName);
      if (nowExcluded !== undefined) throw rejected(nowExcluded);
      // Captured before the request goes out. Reading it after the await would compare against a
      // cache another concurrent call already refreshed, and wrongly conclude "nothing changed".
      sentSignature = headerSignature(bindings, args);
      const res = await this._request(fullName, 'tools/call', {
        name: rawToolName,
        arguments: args && typeof args === 'object' ? args : {},
      }, opts, extraHeaders);
      if (typeof this.unwrapMcpResult === 'function') {
        const unwrapped = this.unwrapMcpResult(fullName, res);
        recordInferredType(this.inferredTypes, this.alias, rawToolName, res, unwrapped);
        return unwrapped;
      }
      recordInferredType(this.inferredTypes, this.alias, rawToolName, res);
      return res;
    };
    try {
      return await callOnce();
    } catch (err) {
      // The server says our Mcp-* headers do not match the tool's current annotations: re-list tools
      // once for fresh bindings and retry a single time, but only when the bindings actually changed.
      if (this.era !== 'modern' || err?.code !== HEADER_MISMATCH_ERROR_CODE) throw err;
      // Auth and server-side failures are not a stale-cache problem: never re-list or replay them.
      // An in-band error under HTTP 200 carries no status, and that is recoverable by definition.
      if (!isRecoverableRpcStatus(err?.httpStatus)) throw err;
      // A concurrent caller may have already re-listed and demoted this tool. Re-listing here would be
      // a wasted round trip whose only outcome is the same exclusion, so fail before touching the wire.
      const demoted = this.invalidTools?.get(rawToolName);
      if (demoted !== undefined) throw rejected(demoted);
      // Another call already refreshed the cache while this one was in flight: just retry.
      if (headerSignature(this.toolHeaders?.get(rawToolName), args) !== sentSignature) return callOnce();
      await this.listTools(opts);
      // The re-list may have demoted the tool to "excluded": calling it again would be the bug.
      const after = this.invalidTools?.get(rawToolName);
      if (after !== undefined) throw rejected(after);
      if (headerSignature(this.toolHeaders?.get(rawToolName), args) === sentSignature) throw err;
      return callOnce();
    }
  }

  recycleIfNotReady() {
    if (this.closed || this.era !== null) return false;
    this.readyPromise = null;
    this.sseConnectPromise = null;
    if (this.negotiateController) {
      try { this.negotiateController.abort(new Error('recycled')); } catch {}
      this.negotiateController = null;
    }
    if (this.sseController) {
      try { this.sseController.abort(new Error('recycled')); } catch {}
      this.sseController = null;
      this.sseEndpoint = null;
    }
    return true;
  }

  close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this._failAll(new ToolCallError(`mcp.${this.alias}`, 'MCP client closed'));
    if (this.negotiateController) {
      try { this.negotiateController.abort(new Error('closed')); } catch {}
      this.negotiateController = null;
    }
    if (this.sseController) {
      try { this.sseController.abort(new Error('closed')); } catch {}
      this.sseController = null;
      this.sseEndpoint = null;
    }
    const sid = this.sessionId;
    this.sessionId = null;
    if (sid && this.mode === 'http') {
      const guard = makeTimeoutSignal(1000);
      const delHeaders = new Headers();
      for (const [k, v] of Object.entries(this.headers)) delHeaders.set(k, v);
      delHeaders.set('Mcp-Session-Id', sid);
      this.closePromise = fetch(this.url, {
        method: 'DELETE',
        headers: delHeaders,
        redirect: 'manual',
        signal: guard.signal,
      })
        .then((res) => res.body?.cancel().catch(() => {}))
        .catch(() => {})
        .finally(() => guard.cleanup());
      return this.closePromise;
    }
    this.closePromise = Promise.resolve();
    return this.closePromise;
  }
}
