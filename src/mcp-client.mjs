// Zero-dependency stdio MCP (JSON-RPC 2.0 over NDJSON) client with lazy-spawn,
// AbortSignal cancellation (notifications/cancelled), dirty-stdout tolerance,
// bidirectional JSON-RPC (server ping), bounded stdout buffer, schema compaction,
// Windows .cmd/.bat handling, and process-tree clean shutdown.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { PKG_NAME, VERSION } from './version.mjs';
import { resolve } from 'node:path';
import { buildSpawnSpec, formatMcpTimeoutMessage, quoteCmdArg, ToolCallError } from './core.mjs';
import { stripInheritedAuditKey } from './audit.mjs';
import { McpHttpClient as BaseMcpHttpClient, validateHttpUrl } from './mcp-http-client.mjs';
import { createInferredTypeCache, recordInferredType } from './ts-types.mjs';

const ENV_TEMPLATE_RE = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}/g;
const ENV_SIMPLE_RE = /^\$([A-Za-z_][A-Za-z0-9_]*)$/;

// Resolve ${env:VAR} / ${VAR} / $VAR references at use time against process.env.
// Never persist the resolved value back into config files; fail closed when unset.
function resolveEnvPlaceholders(value, contextLabel) {
  if (typeof value !== 'string') return value;
  const simpleMatch = ENV_SIMPLE_RE.exec(value.trim());
  if (simpleMatch) {
    const name = simpleMatch[1];
    const resolved = process.env[name];
    if (resolved === undefined) {
      throw new Error(`${contextLabel} references unset environment variable: ${name}`);
    }
    return resolved;
  }
  return value.replace(ENV_TEMPLATE_RE, (_match, name) => {
    const resolved = process.env[name];
    if (resolved === undefined) {
      throw new Error(`${contextLabel} references unset environment variable: ${name}`);
    }
    return resolved;
  });
}

// Runtime HTTP client that resolves env references in configured headers per request.
export class McpHttpClient extends BaseMcpHttpClient {
  _baseHeaders(options) {
    const previous = this.headers;
    const resolved = {};
    for (const [key, value] of Object.entries(previous)) {
      resolved[key] = resolveEnvPlaceholders(value, `MCP server "${this.alias}" header "${key}"`);
    }
    this.headers = resolved;
    try {
      return super._baseHeaders(options);
    } finally {
      this.headers = previous;
    }
  }
}

export { quoteCmdArg };

const SAFE_ALIAS_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const RESERVED_ALIASES = new Set(['__proto__', 'prototype', 'constructor', 'describe', 'call', 'close', 'list']);
const IGNORED_PROXY_PROPS = new Set([
  ...RESERVED_ALIASES,
  'then', 'catch', 'finally',
  'toJSON', 'toString', 'valueOf', 'toLocaleString',
  'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable',
  'inspect', '$$typeof',
]);
const DEFAULT_TIMEOUT_MS = 60000;
const SECONDS_TIMEOUT_THRESHOLD = 1000;
const MAX_LIST_PAGES = 20;
const MAX_BUFFER_CHARS = 16 * 1024 * 1024;
const MODERN_PROTOCOL_VERSION = '2026-07-28';
const LEGACY_PROTOCOL_VERSION = '2025-11-25';
const LEGACY_FALLBACK_VERSIONS = [LEGACY_PROTOCOL_VERSION, '2025-06-18', '2025-03-26', '2024-11-05'];
const MODERN_PROBE_TIMEOUT_MS = 2000;
const RECYCLE_AFTER_TIMEOUTS = 2;

const PKG = { name: PKG_NAME, version: VERSION };
const CLIENT_INFO = Object.freeze({ name: PKG.name, version: PKG.version });

function isModernVersion(version) {
  return typeof version === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(version) && version >= MODERN_PROTOCOL_VERSION;
}

export function modernMeta(protocolVersion = MODERN_PROTOCOL_VERSION) {
  return {
    'io.modelcontextprotocol/protocolVersion': protocolVersion,
    'io.modelcontextprotocol/clientInfo': { ...CLIENT_INFO },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
}

export function validateMcpAlias(alias) {
  if (typeof alias !== 'string' || !SAFE_ALIAS_RE.test(alias) || RESERVED_ALIASES.has(alias)) {
    throw new Error(`invalid MCP server alias: ${alias}`);
  }
  return alias;
}

function tokenizeCommand(raw) {
  const tokens = [];
  let current = '';
  let hasToken = false;
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && (raw[i + 1] === '"' || raw[i + 1] === '\\')) {
        current += raw[++i];
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }
  if (quote) throw new Error(`unterminated quote in --mcp command: ${raw}`);
  if (hasToken) tokens.push(current);
  return tokens;
}

export function parseMcpInlineSpec(spec) {
  if (typeof spec !== 'string' || !spec.includes('=')) {
    throw new Error(`--mcp expects "alias=command [args...]" or "alias=https://...", got: ${spec}`);
  }
  const eq = spec.indexOf('=');
  const alias = validateMcpAlias(spec.slice(0, eq).trim());
  const rhs = spec.slice(eq + 1).trim();
  if (/^https?:\/\//i.test(rhs) && !/\s/.test(rhs)) {
    return { alias, config: { url: validateHttpUrl(rhs, `--mcp "${alias}"`), transport: 'auto' } };
  }
  const parts = tokenizeCommand(rhs);
  if (parts.length === 0) {
    throw new Error(`--mcp "${alias}" requires a non-empty command or URL`);
  }
  if (parts.length === 1 && /^https?:\/\//i.test(parts[0])) {
    return { alias, config: { url: validateHttpUrl(parts[0], `--mcp "${alias}"`), transport: 'auto' } };
  }
  if (parts.length > 1 && /^https?:\/\//i.test(parts[0])) {
    throw new Error(`--mcp "${alias}" HTTP/SSE URL does not accept extra CLI arguments: ${parts.slice(1).join(' ')}`);
  }
  return { alias, config: { command: parts[0], args: parts.slice(1) } };
}

const VALID_HTTP_TRANSPORTS = new Set(['auto', 'http', 'sse']);
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function normalizeHttpTransport(raw, alias) {
  if (raw === undefined || raw === null || raw === '') return 'auto';
  const norm = String(raw).trim().toLowerCase();
  if (norm === 'streamable-http' || norm === 'streamable_http' || norm === 'streamablehttp') return 'http';
  if (!VALID_HTTP_TRANSPORTS.has(norm)) {
    throw new Error(`MCP server "${alias}" invalid transport: ${raw} (supported: auto, http, sse)`);
  }
  return norm;
}

function resolveConfigTimeout(cfg, alias) {
  if (Number.isInteger(cfg.timeoutMs) && cfg.timeoutMs > 0) {
    return cfg.timeoutMs;
  }
  if (typeof cfg.timeout === 'number' && Number.isFinite(cfg.timeout) && cfg.timeout > 0) {
    if (cfg.timeout < SECONDS_TIMEOUT_THRESHOLD) {
      const ms = Math.max(1000, Math.round(cfg.timeout * 1000));
      if (process.env.CODEMODE_MCP_VERBOSE === '1') {
        process.stderr.write(
          `[codemode] mcp:${alias} config timeout=${cfg.timeout} interpreted as ${ms}ms (seconds; use "timeoutMs" for explicit milliseconds)\n`,
        );
      }
      return ms;
    }
    return Math.round(cfg.timeout);
  }
  return DEFAULT_TIMEOUT_MS;
}

function parseServerReadOnlyTools(cfg, alias) {
  if (cfg.readOnlyTools === undefined) return undefined;
  if (!Array.isArray(cfg.readOnlyTools) || !cfg.readOnlyTools.every((t) => typeof t === 'string' && t.trim().length > 0)) {
    throw new Error(`MCP server "${alias}" "readOnlyTools" must be an array of non-empty strings`);
  }
  return cfg.readOnlyTools.map((t) => t.trim());
}

export function loadMcpConfig(configPath, { onSkip } = {}) {
  const fullPath = resolve(configPath);
  const parsed = JSON.parse(readFileSync(fullPath, 'utf8'));
  const rawServers = parsed?.mcpServers ?? parsed?.servers;
  if (!rawServers || typeof rawServers !== 'object' || Array.isArray(rawServers)) {
    throw new Error('MCP config must contain an "mcpServers" object');
  }
  const servers = Object.create(null);
  for (const [alias, cfg] of Object.entries(rawServers)) {
    if (cfg && typeof cfg === 'object' && cfg.disabled === true) {
      if (process.env.CODEMODE_MCP_VERBOSE === '1') {
        process.stderr.write(`[codemode] mcp:${alias} skipped (disabled: true)\n`);
      }
      continue;
    }
    validateMcpAlias(alias);
    if (!cfg || typeof cfg !== 'object') {
      throw new Error(`MCP server "${alias}" must be an object`);
    }
    const urlEntry = [
      ['url', cfg.url],
      ['serverUrl', cfg.serverUrl],
      ['httpUrl', cfg.httpUrl],
    ].find(([, v]) => typeof v === 'string' && v.trim().length > 0);
    const urlField = urlEntry?.[0];
    const rawUrl = urlEntry?.[1];
    const hasUrl = rawUrl !== undefined;
    const hasCommand = typeof cfg.command === 'string' && cfg.command.trim().length > 0;
    if (hasUrl && hasCommand) {
      throw new Error(`MCP server "${alias}" cannot specify both "command" and "url" (or "serverUrl"/"httpUrl")`);
    }
    if (hasUrl) {
      let headers;
      if (cfg.headers !== undefined) {
        if (!cfg.headers || typeof cfg.headers !== 'object' || Array.isArray(cfg.headers)) {
          throw new Error(`MCP server "${alias}" "headers" must be a plain object`);
        }
        headers = Object.create(null);
        for (const [k, v] of Object.entries(cfg.headers)) {
          if (!HEADER_NAME_RE.test(k)) {
            throw new Error(`MCP server "${alias}" invalid HTTP header name: ${k}`);
          }
          if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
            throw new Error(`MCP server "${alias}" headers.${k} must be a primitive`);
          }
          const val = String(v);
          if (/[\x00-\x1f\x7f]/.test(val)) {
            throw new Error(`MCP server "${alias}" header "${k}" contains forbidden control characters`);
          }
          headers[k] = val;
        }
      }
      const readOnlyTools = parseServerReadOnlyTools(cfg, alias);
      servers[alias] = {
        url: validateHttpUrl(rawUrl.trim(), `MCP server "${alias}" ${urlField}`),
        transport: normalizeHttpTransport(cfg.transport ?? cfg.type, alias),
        headers,
        timeout: resolveConfigTimeout(cfg, alias),
        ...(readOnlyTools ? { readOnlyTools } : {}),
      };
      continue;
    }
    if (!hasCommand) {
      const reason = 'missing non-empty "command", "url", "serverUrl", or "httpUrl"';
      if (typeof onSkip === 'function') {
        onSkip({ alias, reason });
      } else {
        process.stderr.write(`[codemode] warning: skipping MCP server "${alias}" (${reason})\n`);
      }
      continue;
    }
    if (cfg.args !== undefined && !Array.isArray(cfg.args)) {
      throw new Error(`MCP server "${alias}" "args" must be an array`);
    }
    let env;
    if (cfg.env !== undefined) {
      if (!cfg.env || typeof cfg.env !== 'object' || Array.isArray(cfg.env)) {
        throw new Error(`MCP server "${alias}" "env" must be a plain object`);
      }
      env = {};
      for (const [k, v] of Object.entries(cfg.env)) {
        if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
          throw new Error(`MCP server "${alias}" env.${k} must be a primitive`);
        }
        env[k] = String(v);
      }
    }
    const readOnlyTools = parseServerReadOnlyTools(cfg, alias);
    servers[alias] = {
      command: cfg.command,
      args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
      env,
      cwd: typeof cfg.cwd === 'string' ? cfg.cwd : undefined,
      timeout: resolveConfigTimeout(cfg, alias),
      inheritEnv: cfg.inheritEnv !== false,
      ...(readOnlyTools ? { readOnlyTools } : {}),
    };
  }
  return servers;
}

export function compactInputSchema(schema) {
  const out = Object.create(null);
  if (!schema || typeof schema !== 'object') return out;
  const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  for (const [name, prop] of Object.entries(props)) {
    if (!prop || typeof prop !== 'object') {
      out[name] = required.has(name) ? 'any (required)' : 'any (optional)';
      continue;
    }
    let typeLabel = 'any';
    if (Array.isArray(prop.enum) && prop.enum.length > 0) {
      typeLabel = prop.enum.slice(0, 6).map(String).join('|') + (prop.enum.length > 6 ? '|...' : '');
    } else if (Array.isArray(prop.anyOf) && prop.anyOf.length > 0) {
      typeLabel = prop.anyOf.map((s) => s?.type || 'any').slice(0, 4).join('|');
    } else if (Array.isArray(prop.oneOf) && prop.oneOf.length > 0) {
      typeLabel = prop.oneOf.map((s) => s?.type || 'any').slice(0, 4).join('|');
    } else if (Array.isArray(prop.type) && prop.type.length > 0) {
      typeLabel = prop.type.slice(0, 4).join('|');
    } else if (prop.type === 'array') {
      typeLabel = `${prop.items?.type || 'any'}[]`;
    } else if (typeof prop.type === 'string') {
      typeLabel = prop.type;
    }
    let reqTag = 'optional';
    if (required.has(name)) {
      reqTag = 'required';
    } else if (prop.default !== undefined) {
      const defStr = JSON.stringify(prop.default);
      reqTag = `default: ${defStr.length > 32 ? `${defStr.slice(0, 29)}...` : defStr}`;
    }
    const desc = typeof prop.description === 'string' && prop.description.trim()
      ? ` — ${prop.description.trim().slice(0, 72)}`
      : '';
    out[name] = `${typeLabel} (${reqTag})${desc}`;
  }
  return out;
}

function unwrapMcpResult(toolName, result) {
  if (!result || typeof result !== 'object') return result ?? null;
  if (result.isError) {
    const texts = Array.isArray(result.content)
      ? result.content
        .filter((c) => c?.type === 'text' && typeof c.text === 'string' && c.text.length > 0)
        .map((c) => c.text)
      : [];
    throw new ToolCallError(toolName, texts.length > 0 ? texts.join('\n') : 'MCP tool returned isError=true');
  }
  if (result.structuredContent !== undefined) return result.structuredContent;
  if (Array.isArray(result.content) && result.content.length === 1 && result.content[0]?.type === 'text') {
    const text = result.content[0].text;
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return text;
      }
    }
    return text;
  }
  return result.content ?? result;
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
      rejectPromise(new ToolCallError(toolName, 'aborted while waiting for MCP initialization'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    if (Number.isInteger(timeout) && timeout > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(new ToolCallError(toolName, `MCP initialization timed out after ${timeout}ms`));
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

export class McpStdioClient {
  constructor(alias, config, opts) {
    this.alias = validateMcpAlias(alias);
    this.config = config;
    this.verbose = Boolean(opts?.verbose) || process.env.CODEMODE_MCP_VERBOSE === '1';
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.readyPromise = null;
    this.readyWaiters = 0;
    this.negotiateGen = 0;
    this.closePromise = null;
    this.closed = false;
    this.era = null; // 'modern' | 'legacy'
    this.protocolVersion = null;
    this.serverInfo = null;
    this.instructions = undefined;
    this.timeoutStreak = 0;
    this.inferredTypes = opts?.inferredTypes ?? null;
    this.onToolsListChanged = typeof opts?.onToolsListChanged === 'function' ? opts.onToolsListChanged : null;
  }

  _modernMeta(protocolVersion = this.protocolVersion ?? MODERN_PROTOCOL_VERSION) {
    return modernMeta(protocolVersion);
  }

  _resetChild(child, err) {
    if (this.child !== child) return;
    this.child = null;
    this.readyPromise = null;
    this.buffer = '';
    this.timeoutStreak = 0;
    if (err) this._failAll(err);
  }

  _spawnIfNeeded() {
    if (this.child) return;
    if (this.closed) {
      throw new ToolCallError(`mcp.${this.alias}`, 'MCP client is closed');
    }
    const rawHop = process.env.MCP_CODE_MODE_HOP_COUNT;
    const hopCount = rawHop === undefined || String(rawHop).trim() === '' ? 0 : Number(rawHop);
    if (!Number.isFinite(hopCount) || hopCount < 0 || hopCount > 0) {
      const err = new ToolCallError(
        `mcp.${this.alias}`,
        `MCP_LOOP_DETECTED: refusing to spawn upstream MCP server when MCP_CODE_MODE_HOP_COUNT=${rawHop}`,
      );
      err.code = 'MCP_LOOP_DETECTED';
      throw err;
    }
    const baseEnv = this.config.inheritEnv === false ? {} : { ...process.env };
    // The host audit HMAC key must never leak into an upstream MCP server process (any casing).
    stripInheritedAuditKey(baseEnv);
    let configEnv = null;
    if (this.config.env) {
      configEnv = {};
      for (const [key, value] of Object.entries(this.config.env)) {
        try {
          configEnv[key] = resolveEnvPlaceholders(value, `MCP server "${this.alias}" env.${key}`);
        } catch (err) {
          throw new ToolCallError(`mcp.${this.alias}`, err instanceof Error ? err.message : String(err));
        }
      }
    }
    const env = configEnv ? { ...baseEnv, ...configEnv } : baseEnv;
    // Propagate hop count so a recursively configured mcp-code-mode upstream aborts immediately.
    env.MCP_CODE_MODE_HOP_COUNT = String((Number.isFinite(hopCount) && hopCount >= 0 ? hopCount : 0) + 1);
    let spawnCommand;
    let spawnArgs;
    let spawnCwd;
    try {
      spawnCommand = resolveEnvPlaceholders(this.config.command, `MCP server "${this.alias}" command`);
      spawnArgs = (this.config.args ?? []).map((arg, index) =>
        resolveEnvPlaceholders(arg, `MCP server "${this.alias}" args[${index}]`),
      );
      spawnCwd = resolveEnvPlaceholders(this.config.cwd, `MCP server "${this.alias}" cwd`);
    } catch (err) {
      throw new ToolCallError(`mcp.${this.alias}`, err instanceof Error ? err.message : String(err));
    }
    const spec = buildSpawnSpec(spawnCommand, spawnArgs, env, spawnCwd);

    const child = spawn(spec.cmd, spec.args, {
      cwd: spawnCwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: true,
      ...(spec.argv0 && spec.argv0 !== spec.cmd ? { argv0: spec.argv0 } : {}),
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
    this.child = child;
    this.buffer = '';

    child.stdin.on('error', (err) => {
      if (this.child !== child) return;
      if (this.verbose) {
        process.stderr.write(`[mcp:${this.alias}:stdin-error] ${err.code || err.message}\n`);
      }
      if (!this.closed && err.code !== 'EPIPE' && err.code !== 'ERR_STREAM_DESTROYED') {
        this._failAll(new ToolCallError(`mcp.${this.alias}`, `stdin error: ${err.message}`));
      }
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (this.child !== child) return;
      this._onStdoutChunk(chunk);
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (this.verbose) process.stderr.write(`[mcp:${this.alias}:stderr] ${chunk}`);
    });

    child.on('error', (err) => {
      this._resetChild(child, new ToolCallError(`mcp.${this.alias}`, `spawn failed: ${err.message}`));
    });

    child.on('close', (code, signal) => {
      const reason = signal ? `signal ${signal}` : `code ${code}`;
      this._resetChild(child, new ToolCallError(`mcp.${this.alias}`, `MCP server exited unexpectedly (${reason})`));
    });
  }

  _handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      if (this.verbose) {
        process.stderr.write(`[mcp:${this.alias}:stdout-ignored] ${line.slice(0, 160)}\n`);
      }
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    // 1) Incoming server request or notification (prevent client/server ID collision)
    if (typeof msg.method === 'string') {
      if (msg.id !== undefined && msg.id !== null) {
        try {
          if (msg.method === 'ping') {
            this._send({ jsonrpc: '2.0', id: msg.id, result: {} });
          } else {
            this._send({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32601, message: `Method not found: ${msg.method}` },
            });
          }
        } catch {}
      } else if (msg.method === 'notifications/tools/list_changed' && !this.closed && this.onToolsListChanged) {
        try {
          const out = this.onToolsListChanged(this.alias);
          if (out && typeof out.catch === 'function') out.catch(() => {});
        } catch {}
      }
      return;
    }

    // 2) Response to one of our pending requests
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      entry.cleanup();
      this.timeoutStreak = 0;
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

  _onStdoutChunk(chunk) {
    this.buffer += chunk;
    if (this.buffer.length > MAX_BUFFER_CHARS) {
      const doomed = this.child;
      this._resetChild(doomed, new ToolCallError(`mcp.${this.alias}`, 'MCP stdout buffer exceeded limit'));
      this._killTree(doomed, 'SIGKILL', { forceGroup: true });
      return;
    }
    let start = 0;
    let idx;
    while ((idx = this.buffer.indexOf('\n', start)) !== -1) {
      const line = this.buffer.slice(start, idx).replace(/\r$/, '').trim();
      start = idx + 1;
      if (!line) continue;
      this._handleLine(line);
    }
    if (start > 0) this.buffer = this.buffer.slice(start);
  }

  _failAll(err) {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      entry.cleanup();
      entry.reject(err);
    }
  }

  _killTree(child, signal, { forceGroup = false } = {}) {
    if (!child) return;
    const directAlive = child.exitCode === null && child.signalCode === null;
    if (process.platform === 'win32') {
      if (!directAlive || signal !== 'SIGKILL') return;
      if (child.pid) {
        try {
          const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
          killer.on('error', () => {
            if (child.exitCode === null && child.signalCode === null) {
              try { child.kill(); } catch {}
            }
          });
          killer.unref?.();
          return;
        } catch {}
      }
      try { child.kill(); } catch {}
      return;
    }
    if (child.pid && (directAlive || forceGroup)) {
      try {
        process.kill(-child.pid, signal);
        return;
      } catch {}
    }
    if (directAlive) {
      try { child.kill(signal); } catch {}
    }
  }

  _send(payload) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw new ToolCallError(`mcp.${this.alias}`, 'MCP server stdin is not writable');
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  _request(toolName, method, params, opts) {
    const timeout = opts?.timeout;
    const signal = opts?.signal;
    if (this.closed) {
      return Promise.reject(new ToolCallError(toolName, 'MCP client is closed'));
    }
    if (signal?.aborted) {
      return Promise.reject(new ToolCallError(toolName, 'aborted'));
    }

    this._spawnIfNeeded();

    const id = this.nextId++;
    const ms = Number.isInteger(timeout) && timeout > 0
      ? timeout
      : (this.config.timeout ?? DEFAULT_TIMEOUT_MS);

    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        cleanup();
        try {
          this._send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'timeout' } });
        } catch {}
        this.timeoutStreak += 1;
        const doomed = this.child;
        if (this.timeoutStreak >= RECYCLE_AFTER_TIMEOUTS && doomed) {
          this._resetChild(
            doomed,
            new ToolCallError(
              `mcp.${this.alias}`,
              `MCP server "${this.alias}" ignored cancellation and timed out ${this.timeoutStreak} times; client recycled`,
            ),
          );
          this._killTree(doomed, 'SIGKILL', { forceGroup: true });
        }
        const timeoutErr = new ToolCallError(toolName, formatMcpTimeoutMessage(method, ms));
        timeoutErr.timedOut = true;
        rejectPromise(timeoutErr);
      }, ms);
      timer.unref?.();

      const onAbort = () => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        cleanup();
        try {
          this._send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'aborted' } });
        } catch {}
        rejectPromise(new ToolCallError(toolName, `MCP request "${method}" aborted`));
      };

      const cleanup = () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      };

      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      this.pending.set(id, {
        toolName,
        resolve: resolvePromise,
        reject: rejectPromise,
        cleanup,
      });

      try {
        const payloadParams = this._withRequestMeta(method, params);
        this._send({ jsonrpc: '2.0', id, method, params: payloadParams });
      } catch (err) {
        this.pending.delete(id);
        cleanup();
        rejectPromise(err);
      }
    });
  }

  _withRequestMeta(method, params) {
    if (this.era !== 'modern' || method === 'server/discover' || method === 'initialize') {
      return params;
    }
    return {
      ...(params && typeof params === 'object' ? params : {}),
      _meta: this._modernMeta(),
    };
  }

  async ensureReady(opts) {
    const signal = opts?.signal;
    const timeout = opts?.timeout;
    const toolName = `mcp.${this.alias}`;
    if (this.closed) {
      throw new ToolCallError(toolName, 'MCP client is closed');
    }
    if (signal?.aborted) {
      throw new ToolCallError(toolName, 'aborted');
    }
    if (!this.readyPromise) {
      this.readyPromise = this._negotiate(toolName).catch((err) => {
        const failedChild = this.child;
        if (failedChild) {
          this._resetChild(failedChild);
          this._killTree(failedChild, 'SIGKILL', { forceGroup: true });
        }
        this.era = null;
        this.protocolVersion = null;
        this.readyPromise = null;
        throw err;
      });
      // Prevent unhandled rejection if every waiter aborted before handshake failed
      this.readyPromise.catch(() => {});
    }
    this.readyWaiters += 1;
    try {
      await raceWithAbort(this.readyPromise, toolName, { signal, timeout });
    } finally {
      this.readyWaiters -= 1;
    }
  }

  // Dual-era negotiation, stdio rules: probe server/discover first (modern),
  // any non-modern error means the server predates per-request _meta, so fall
  // back to the initialize handshake on the same child.
  async _negotiate(toolName) {
    const gen = this.negotiateGen;
    const probeTimeout = Math.min(
      Number.isInteger(this.config.timeout) && this.config.timeout > 0
        ? this.config.timeout
        : DEFAULT_TIMEOUT_MS,
      MODERN_PROBE_TIMEOUT_MS,
    );
    try {
      const res = await this._request(
        toolName,
        'server/discover',
        { _meta: this._modernMeta(MODERN_PROTOCOL_VERSION) },
        { timeout: probeTimeout },
      );
      this.era = 'modern';
      this.protocolVersion = MODERN_PROTOCOL_VERSION;
      this._absorbDiscover(res);
      return;
    } catch (err) {
      if (this.closed || this.negotiateGen !== gen) throw err;
      if (this.verbose) {
        process.stderr.write(`[mcp:${this.alias}:negotiate] discover failed (code ${err?.code}): ${err?.message}\n`);
      }
      if (err?.code === -32022 && Array.isArray(err?.data?.supported)) {
        const chosen = err.data.supported.find((v) => isModernVersion(v));
        if (chosen) {
          const res = await this._request(
            toolName,
            'server/discover',
            { _meta: this._modernMeta(chosen) },
            { timeout: probeTimeout },
          );
          this.era = 'modern';
          this.protocolVersion = chosen;
          this._absorbDiscover(res);
          return;
        }
      } else if (err?.code === -32020 || err?.code === -32021) {
        // A recognized modern error means the server speaks the modern era;
        // let the next real request surface the actionable failure.
        this.era = 'modern';
        this.protocolVersion = MODERN_PROTOCOL_VERSION;
        return;
      }
    }
    await this._initializeLegacy(toolName);
  }

  _absorbDiscover(res) {
    const info = res?._meta?.['io.modelcontextprotocol/serverInfo'];
    if (info && typeof info === 'object') this.serverInfo = info;
    if (typeof res?.instructions === 'string') this.instructions = res.instructions;
  }

  async _initializeLegacy(toolName) {
    let lastError;
    for (const version of LEGACY_FALLBACK_VERSIONS) {
      try {
        const res = await this._request(toolName, 'initialize', {
          protocolVersion: version,
          capabilities: {},
          clientInfo: { ...CLIENT_INFO },
        }, { timeout: this.config.timeout ?? DEFAULT_TIMEOUT_MS });
        this.era = 'legacy';
        this.protocolVersion = typeof res?.protocolVersion === 'string' ? res.protocolVersion : version;
        if (res?.serverInfo && typeof res.serverInfo === 'object') this.serverInfo = res.serverInfo;
        if (typeof res?.instructions === 'string') this.instructions = res.instructions;
        this._send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        return;
      } catch (err) {
        lastError = err;
        // Only a deliberate version rejection justifies retrying an older
        // revision; a hang or transport failure must not respawn the child.
        const rejectedVersion = err?.code === -32602 && /protocol/i.test(String(err?.message ?? ''));
        if (!rejectedVersion) break;
      }
    }
    throw lastError ?? new ToolCallError(toolName, 'MCP initialization failed');
  }

  async listTools(opts) {
    await this.ensureReady(opts);
    const items = [];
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
          items.push({
            name: `mcp.${this.alias}.${t.name}`,
            rawName: t.name,
            alias: this.alias,
            source: `mcp:${this.alias}`,
            description: typeof t.description === 'string' ? t.description.trim().slice(0, 140) : '',
            params: compactInputSchema(t.inputSchema),
            parse: 'mcp',
            // Upstream-declared return contract; survives the flattening so
            // list_tools / listTools() can render a compact TypeScript signature.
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
    return items;
  }

  async callTool(rawToolName, args = {}, opts) {
    await this.ensureReady(opts);
    const fullName = `mcp.${this.alias}.${rawToolName}`;
    const res = await this._request(fullName, 'tools/call', {
      name: rawToolName,
      arguments: args && typeof args === 'object' ? args : {},
    }, opts);
    const unwrapped = unwrapMcpResult(fullName, res);
    recordInferredType(this.inferredTypes, this.alias, rawToolName, res, unwrapped);
    return unwrapped;
  }

  recycleIfNotReady() {
    if (this.closed || this.era !== null || !this.child || this.readyWaiters > 0) return false;
    this.negotiateGen += 1;
    const hungChild = this.child;
    this._resetChild(
      hungChild,
      new ToolCallError(`mcp.${this.alias}`, `MCP server "${this.alias}" timed out during startup and was recycled`),
    );
    this._killTree(hungChild, 'SIGKILL', { forceGroup: true });
    return true;
  }

  close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this._failAll(new ToolCallError(`mcp.${this.alias}`, 'MCP client closed'));
    const child = this.child;
    this.child = null;
    this.readyPromise = null;
    this.buffer = '';

    if (!child || child.exitCode !== null || child.signalCode !== null) {
      this.closePromise = Promise.resolve();
      return this.closePromise;
    }

    this.closePromise = new Promise((resolveClose) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        child.off('close', done);
        child.off('error', done);
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        resolveClose();
      };
      child.once('close', done);
      child.once('error', done);
      try {
        child.stdin?.end();
      } catch {}
      const termTimer = setTimeout(() => {
        this._killTree(child, 'SIGTERM', { forceGroup: true });
      }, 200);
      termTimer.unref?.();
      const killTimer = setTimeout(() => {
        this._killTree(child, 'SIGKILL', { forceGroup: true });
        done();
      }, 700);
      killTimer.unref?.();
    });
    return this.closePromise;
  }
}

export function createMcpBridge(servers = {}, opts) {
  const rawHop = process.env.MCP_CODE_MODE_HOP_COUNT;
  const hopCount = rawHop === undefined || String(rawHop).trim() === '' ? 0 : Number(rawHop);
  if ((!Number.isFinite(hopCount) || hopCount < 0 || hopCount > 0) && servers && Object.keys(servers).length > 0) {
    const err = new Error(
      `MCP_LOOP_DETECTED: refusing to register upstream MCP servers when MCP_CODE_MODE_HOP_COUNT=${rawHop}`,
    );
    err.code = 'MCP_LOOP_DETECTED';
    throw err;
  }
  const clients = new Map();
  const configs = Object.create(null);
  for (const [alias, cfg] of Object.entries(servers)) {
    validateMcpAlias(alias);
    configs[alias] = cfg;
  }

  // Optional read-only call cache (M5): { key(alias, tool, args), get(key), set(key, value),
  // isCacheable(fullName) }. `isCacheable` is synchronous by contract: the caller resolves
  // the read-only catalog once, before the program runs.
  const callCache = opts?.callCache ?? null;
  // Session-scoped return-type inference from real `structuredContent` payloads
  // (never persisted). Shared by every upstream client of this bridge.
  const inferredTypes = createInferredTypeCache();

  // B6: last-seen catalog annotations per full tool name, so a runtime can gate synchronously.
  const knownAnnotations = new Map();
  const aliasListGen = new Map();
  const listChangedListeners = new Set();

  function clearAliasAnnotations(alias) {
    const prefix = `mcp.${alias}.`;
    for (const key of [...knownAnnotations.keys()]) {
      if (key.startsWith(prefix)) knownAnnotations.delete(key);
    }
  }

  function invokeListChangedListener(fn, alias) {
    try {
      const out = fn(alias);
      if (out && typeof out.catch === 'function') out.catch(() => {});
    } catch {}
  }

  function handleToolsListChanged(alias) {
    aliasListGen.set(alias, (aliasListGen.get(alias) ?? 0) + 1);
    clearAliasAnnotations(alias);
    if (typeof opts?.onToolsListChanged === 'function') {
      invokeListChangedListener(opts.onToolsListChanged, alias);
    }
    for (const listener of [...listChangedListeners]) {
      invokeListChangedListener(listener, alias);
    }
  }

  function onToolsListChanged(listener) {
    if (typeof listener !== 'function') return () => {};
    listChangedListeners.add(listener);
    return () => { listChangedListeners.delete(listener); };
  }

  function getClient(alias) {
    if (!Object.prototype.hasOwnProperty.call(configs, alias)) {
      throw new ToolCallError(`mcp.${alias}`, `unknown MCP server: ${alias}`);
    }
    if (!clients.has(alias)) {
      const cfg = configs[alias];
      if (cfg && typeof cfg.url === 'string' && cfg.url.trim().length > 0) {
        clients.set(alias, new McpHttpClient(alias, cfg, {
          ...opts,
          compactInputSchema,
          unwrapMcpResult,
          inferredTypes,
        }));
      } else {
        clients.set(alias, new McpStdioClient(alias, cfg, {
          ...opts,
          inferredTypes,
          onToolsListChanged: handleToolsListChanged,
        }));
      }
    }
    return clients.get(alias);
  }

  const serverProxies = Object.create(null);

  function recordAnnotations(alias, tools) {
    clearAliasAnnotations(alias);
    for (const entry of tools) {
      if (!entry || typeof entry.name !== 'string') continue;
      const full = entry.name.startsWith('mcp.') ? entry.name : `mcp.${alias}.${entry.name}`;
      knownAnnotations.set(full, entry.annotations ?? null);
    }
  }
  async function listTools(alias, callOpts) {
    const gen = aliasListGen.get(alias) ?? 0;
    try {
      const listed = await getClient(alias).listTools(callOpts);
      // Avoid overwriting fresh invalidation with an in-flight pre-notification listing.
      if ((aliasListGen.get(alias) ?? 0) === gen) {
        recordAnnotations(alias, listed);
      }
      return listed;
    } catch (err) {
      if ((aliasListGen.get(alias) ?? 0) === gen) {
        clearAliasAnnotations(alias);
      }
      throw err;
    }
  }

  const invokeTool = async (alias, toolName, args = {}, callOpts) => {
    if (!callCache || typeof callCache.isCacheable !== 'function' || !callCache.isCacheable(`mcp.${alias}.${toolName}`)) {
      return getClient(alias).callTool(toolName, args, callOpts);
    }
    const key = callCache.key(`mcp.${alias}`, toolName, args ?? {});
    const hit = callCache.get(key);
    if (hit.hit) return hit.value;
    const res = await getClient(alias).callTool(toolName, args, callOpts);
    callCache.set(key, res);
    return res;
  };
  for (const alias of Object.keys(configs)) {
    const base = Object.create(null);
    base.list = (callOpts) => listTools(alias, callOpts);
    base.call = (toolName, args = {}, callOpts) => invokeTool(alias, toolName, args, callOpts);
    base.close = () => (clients.has(alias) ? clients.get(alias).close() : Promise.resolve());

    serverProxies[alias] = new Proxy(Object.freeze(base), {
      get(target, prop) {
        if (typeof prop !== 'string') return undefined;
        if (Object.prototype.hasOwnProperty.call(target, prop)) return target[prop];
        if (IGNORED_PROXY_PROPS.has(prop)) return undefined;
        return (args = {}, callOpts) => invokeTool(alias, prop, args, callOpts);
      },
    });
  }

  const namespace = Object.freeze(serverProxies);

  const compareBinary = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

  async function listAllWithStatus(filter, callOpts) {
    const needle = filter ? String(filter).toLowerCase() : null;
    const isAliasDenied = typeof opts?.isAliasDenied === 'function' ? opts.isAliasDenied : null;
    const allAliases = isAliasDenied
      ? Object.keys(configs).filter((alias) => !isAliasDenied(alias))
      : Object.keys(configs);
    const matchingPrefix = needle
      ? allAliases.filter((alias) => {
        const a = alias.toLowerCase();
        return a === needle
          || needle === `mcp.${a}`
          || needle.startsWith(`${a}.`)
          || needle.startsWith(`mcp.${a}.`);
      })
      : allAliases;
    const aliasesToQuery = matchingPrefix.length > 0 ? matchingPrefix : allAliases;

    const settled = await Promise.allSettled(
      aliasesToQuery.map((alias) => listTools(alias, callOpts)),
    );
    const results = [];
    const unavailableSet = new Set();
    const unavailableReasonMap = new Map();
    for (let i = 0; i < settled.length; i++) {
      const outcome = settled[i];
      const alias = aliasesToQuery[i];
      if (outcome.status === 'rejected') {
        const msg = outcome.reason?.message || String(outcome.reason);
        const isTimedOut = /timed out/i.test(msg);
        if (!callOpts?.signal?.aborted && isTimedOut) {
          const client = clients.get(alias);
          client?.recycleIfNotReady?.();
        }
        const hint = isTimedOut ? ' (adjust with CODEMODE_CATALOG_TIMEOUT_MS)' : '';
        const reason = `${msg}${hint}`;
        unavailableSet.add(alias);
        unavailableReasonMap.set(alias, reason);
        process.stderr.write(`[codemode] mcp:${alias} list-tools failed: ${reason}\n`);
        continue;
      }
      for (const item of outcome.value) {
        if (
          !needle
          || item.name.toLowerCase().includes(needle)
          || item.description.toLowerCase().includes(needle)
          || item.source.toLowerCase().includes(needle)
        ) {
          results.push(item);
        }
      }
    }
    const unavailable = [...unavailableSet].sort(compareBinary);
    const unavailableReasons = Object.create(null);
    for (const alias of unavailable) {
      unavailableReasons[alias] = unavailableReasonMap.get(alias);
    }
    return { tools: results, unavailable, unavailableReasons, queriedCount: aliasesToQuery.length };
  }

  async function listAll(filter, callOpts) {
    const { tools } = await listAllWithStatus(filter, callOpts);
    return tools;
  }

  async function closeAll() {
    listChangedListeners.clear();
    await Promise.all([...clients.values()].map((c) => c.close()));
  }

  return {
    aliases: Object.keys(configs),
    namespace,
    getClient,
    listTools,
    listAll,
    listAllWithStatus,
    closeAll,
    onToolsListChanged,
    getInferredType: (alias, tool) => inferredTypes.get(alias, tool),
    // null = known tool without annotations; undefined = never listed (unknown).
    annotationsFor: (fullName) => (knownAnnotations.has(fullName) ? (knownAnnotations.get(fullName) ?? null) : undefined),
    getReadOnlyToolSpecs: () => {
      const specs = [];
      for (const [alias, cfg] of Object.entries(configs)) {
        if (Array.isArray(cfg?.readOnlyTools)) {
          for (const tool of cfg.readOnlyTools) {
            if (typeof tool === 'string' && tool.trim()) {
              specs.push(tool.includes('.') && tool.startsWith('mcp.') ? tool.trim() : `mcp.${alias}.${tool.trim()}`);
            }
          }
        }
      }
      return specs;
    },
    countReadOnlyTools: () => {
      let count = 0;
      for (const ann of knownAnnotations.values()) {
        if (ann && typeof ann === 'object' && ann.readOnlyHint === true && ann.destructiveHint !== true) count += 1;
      }
      return count;
    },
  };
}
