import { createServer } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createDispatcher, DEFAULT_RUN_TIMEOUT_MS, makeDenyMatcher } from './mcp-server.mjs';
import { makeExecMatcher, makeReadOnlyToolMatcher, validatePolicyConfig } from './policy.mjs';
import { parseRedactPatterns } from './redact.mjs';
import { normalizeQuotaLimits } from './quota.mjs';

// Streamable HTTP transport (server side) for the same dispatcher used by stdio.
// POST /mcp carries one JSON-RPC message. JSON-RPC errors travel in-band with HTTP 200;
// 4xx/5xx are reserved for transport problems (malformed body, wrong media type, oversize, unknown route/session).
// There is NO authentication: bind beyond loopback only behind a reverse proxy that provides it.

export const DEFAULT_HTTP_HOST = '127.0.0.1';
export const DEFAULT_HTTP_PORT = 8787;
export const MAX_HTTP_BODY_BYTES = 1024 * 1024;
const MCP_PATH = '/mcp';
const MAX_SESSIONS = 256;
const SESSION_IDLE_MS = 30 * 60 * 1000;

export function isLoopbackHost(host) {
  const h = String(host).trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || h === '127.0.0.1' || /^127(\.\d{1,3}){3}$/.test(h);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means the process exists and belongs to another user.
    return e?.code === 'EPERM';
  }
}

function safeTokenEquals(provided, expected) {
  const a = Buffer.from(String(provided ?? ''), 'utf8');
  const b = Buffer.from(String(expected ?? ''), 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function writeLockAtomic(lockPath, data) {
  const dir = dirname(lockPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${lockPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(tmpPath, 'wx', 0o600);
  try {
    writeSync(fd, `${JSON.stringify(data, null, 2)}\n`);
  } finally {
    closeSync(fd);
  }
  try { chmodSync(tmpPath, 0o600); } catch {}
  renameSync(tmpPath, lockPath);
  try { chmodSync(lockPath, 0o600); } catch {}
}

function acquireLock(lockPath, initialData) {
  const resolved = resolve(lockPath);
  mkdirSync(dirname(resolved), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(resolved, 'wx', 0o600);
      try {
        writeSync(fd, `${JSON.stringify(initialData, null, 2)}\n`);
      } finally {
        closeSync(fd);
      }
      try { chmodSync(resolved, 0o600); } catch {}
      return resolved;
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e;
      let existing = null;
      let fileAgeMs = Infinity;
      try {
        fileAgeMs = Date.now() - statSync(resolved).mtimeMs;
        existing = JSON.parse(readFileSync(resolved, 'utf8'));
      } catch {
        existing = null;
      }
      if (existing && isPidAlive(existing.pid)) {
        const err = new Error(`HTTP gateway already running (pid ${existing.pid}, url ${existing.url ?? 'unknown'}, lock ${resolved})`);
        err.code = 'GATEWAY_ALREADY_RUNNING';
        err.existing = existing;
        throw err;
      }
      // If a concurrent starter just created the file and has not finished writing JSON yet,
      // treat it as contended rather than unlinking it mid-write.
      if (!existing && fileAgeMs < 5000) {
        const err = new Error(`HTTP gateway lock is currently being initialized: ${resolved}`);
        err.code = 'GATEWAY_ALREADY_RUNNING';
        throw err;
      }
      if (attempt === 0) {
        try { unlinkSync(resolved); } catch {}
        continue;
      }
      const err = new Error(`could not acquire HTTP gateway lock file: ${resolved}`);
      err.code = 'GATEWAY_LOCK_FAILED';
      throw err;
    }
  }
  return resolved;
}

function releaseLockIfOwned(lockPath, nonce) {
  if (!lockPath) return;
  try {
    const raw = JSON.parse(readFileSync(lockPath, 'utf8'));
    if (raw?.pid === process.pid && raw?.nonce === nonce) {
      unlinkSync(lockPath);
    }
  } catch {
    // Already removed or unreadable; ignore on shutdown.
  }
}

function hostnameOf(hostHeader) {
  const h = String(hostHeader ?? '').trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(1, h.indexOf(']'));
  return h.split(':')[0];
}

function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

function sendEmpty(res, status, headers = {}) {
  res.writeHead(status, { 'Content-Length': 0, ...headers });
  res.end();
}

function transportError(res, status, message, headers) {
  sendJson(res, status, { jsonrpc: '2.0', id: null, error: { code: -32600, message } }, headers);
}

function wantsSse(accept) {
  const a = String(accept ?? '').toLowerCase();
  return a.includes('text/event-stream') && !a.includes('application/json') && !a.includes('*/*');
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      reject(Object.assign(new Error('Request body too large'), { status: 413 }));
      return;
    }
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        chunks.length = 0;
        req.pause();
        req.removeAllListeners('data');
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function startHttpServer({
  host = DEFAULT_HTTP_HOST,
  port = DEFAULT_HTTP_PORT,
  allowRemote = false,
  authToken = null,
  lockFile = null,
  maxBodyBytes = MAX_HTTP_BODY_BYTES,
  version,
  registry,
  mcpBridge = null,
  outDir,
  alwaysSpill = false,
  noSpill = false,
  compact = true,
  redact = true,
  redactPatterns = [],
  projectionProfiles = [],
  pluginProjectors = [],
  includeStack,
  allowTools = null,
  denyTools = null,
  readOnlyTools = null,
  allowExec = null,
  denyExec = null,
  policy = 'default',
  allowDestructive = false,
  callTraceLimit,
  timeoutMs = DEFAULT_RUN_TIMEOUT_MS,
  catalogLimit,
  spillIndex = false,
  sandbox = 'none',
  sandboxOptions = {},
  ensureCacheableTools = null,
  getCacheStats = null,
  auditor = null,
  quotas = null,
  stderrWrite = process.stderr.write.bind(process.stderr),
}) {
  if (!isLoopbackHost(host) && !allowRemote) {
    throw new Error(`--host ${host} is not a loopback address; pass --allow-remote to bind beyond 127.0.0.1 (there is no authentication: put a reverse proxy with auth in front)`);
  }
  const sessionStats = { runs: 0, toolCalls: 0, turnsSaved: 0, avoidedChars: 0, boundLower: false };
  // Normalized before any resource exists (the owned worker pool): an invalid quota
  // limit, denyTools, or policy from a direct API caller fails here instead of leaking a spawned pool.
  const quotaLimits = normalizeQuotaLimits(quotas);
  const policyMode = validatePolicyConfig({ policy, allowDestructive });
  // Validate the new policy inputs before any listening socket or worker pool exists, so a
  // malformed readOnlyTools/allowExec/denyExec fails here instead of answering HTTP 500 later.
  const compiledReadOnlyTools = makeReadOnlyToolMatcher(readOnlyTools, '--readonly-tools');
  const compiledAllowExec = makeExecMatcher(allowExec, '--allow-exec');
  const compiledDenyExec = makeExecMatcher(denyExec, '--deny-exec');
  makeDenyMatcher(denyTools);
  const compiledRedactPatterns = parseRedactPatterns(redactPatterns);
  const effectiveToken = authToken === 'auto'
    ? randomBytes(32).toString('hex')
    : (typeof authToken === 'string' && authToken.length > 0 ? authToken : null);
  const startedAt = new Date().toISOString();
  const lockNonce = lockFile ? randomUUID() : null;
  const acquiredLockPath = lockFile
    ? acquireLock(lockFile, { pid: process.pid, nonce: lockNonce, host, port, url: null, startedAt, ...(effectiveToken ? { token: effectiveToken } : {}) })
    : null;
  let ownedWorkerPool = null;
  let effectiveSandboxOptions = sandboxOptions;
  if (
    sandbox === 'quickjs'
    && !sandboxOptions?.workerPool
    && !sandboxOptions?.inProcess
    && sandboxOptions?.provider === undefined
    && sandboxOptions?.importer === undefined
  ) {
    try {
      const { createQuickJSWorkerPool } = await import('./sandbox/quickjs-worker-host.mjs');
      ownedWorkerPool = createQuickJSWorkerPool();
      effectiveSandboxOptions = { ...(sandboxOptions ?? {}), workerPool: ownedWorkerPool };
    } catch (err) {
      releaseLockIfOwned(acquiredLockPath, lockNonce);
      throw err;
    }
  }
  const dispatcherOptions = {
    version, registry, mcpBridge, alwaysSpill, noSpill, compact, redact, redactPatterns: compiledRedactPatterns, projectionProfiles, pluginProjectors, allowTools, denyTools, readOnlyTools: compiledReadOnlyTools, allowExec: compiledAllowExec, denyExec: compiledDenyExec, policy: policyMode, allowDestructive, timeoutMs, spillIndex, sandbox, sandboxOptions: effectiveSandboxOptions, ensureCacheableTools, getCacheStats, auditor, quotas: quotaLimits, sessionStats, stderrWrite,
    ...(callTraceLimit !== undefined ? { callTraceLimit } : {}),
    ...(outDir !== undefined ? { outDir } : {}),
    ...(includeStack !== undefined ? { includeStack } : {}),
    ...(catalogLimit !== undefined ? { catalogLimit } : {}),
  };
  const sessions = new Map(); // id -> { dispatcher, lastSeen }

  function sweepSessions() {
    const now = Date.now();
    for (const [id, s] of sessions) {
      if (now - s.lastSeen > SESSION_IDLE_MS) {
        s.dispatcher.close('session expired');
        sessions.delete(id);
      }
    }
    while (sessions.size >= MAX_SESSIONS) {
      const [oldestId, oldest] = sessions.entries().next().value;
      oldest.dispatcher.close('session evicted');
      sessions.delete(oldestId);
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== MCP_PATH) return transportError(res, 404, 'Not found');

    if (!allowRemote) {
      // DNS-rebinding guard for loopback binds: a browser page must not be able to drive us.
      if (!isLoopbackHost(hostnameOf(req.headers.host))) return transportError(res, 403, 'Forbidden host');
      const origin = req.headers.origin;
      if (origin !== undefined) {
        let originHost = '';
        try { originHost = new URL(origin).hostname; } catch {}
        if (!isLoopbackHost(originHost)) return transportError(res, 403, 'Forbidden origin');
      }
    }

    if (effectiveToken) {
      const authHeader = String(req.headers.authorization ?? '');
      const match = /^Bearer\s+(.+)$/i.exec(authHeader);
      if (!match || !safeTokenEquals(match[1], effectiveToken)) {
        return transportError(res, 401, 'Unauthorized', { 'WWW-Authenticate': 'Bearer' });
      }
    }

    const sessionHeader = req.headers['mcp-session-id'];
    if (req.method === 'DELETE') {
      if (typeof sessionHeader === 'string' && sessions.has(sessionHeader)) {
        sessions.get(sessionHeader).dispatcher.close('session closed by client');
        sessions.delete(sessionHeader);
        return sendEmpty(res, 204);
      }
      return transportError(res, 404, 'Unknown session');
    }
    if (req.method !== 'POST') {
      return transportError(res, 405, 'Method not allowed', { Allow: 'POST, DELETE' });
    }
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
    if (!contentType.startsWith('application/json')) {
      return transportError(res, 415, 'Content-Type must be application/json');
    }

    let raw;
    try {
      raw = await readBody(req, maxBodyBytes);
    } catch (e) {
      if (e?.status === 413) {
        res.setHeader('Connection', 'close');
        return transportError(res, 413, 'Request body too large');
      }
      return transportError(res, 400, 'Could not read request body');
    }
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }

    const isInitialize = msg && typeof msg === 'object' && !Array.isArray(msg) && msg.method === 'initialize'
      && msg.id !== undefined && msg.id !== null;
    let dispatcher;
    let newSessionId = null;
    let isStateless = false;
    if (isInitialize) {
      sweepSessions();
      newSessionId = randomUUID();
      dispatcher = createDispatcher(dispatcherOptions);
    } else if (typeof sessionHeader === 'string') {
      const session = sessions.get(sessionHeader);
      if (!session) return transportError(res, 404, 'Unknown or expired session', {});
      session.lastSeen = Date.now();
      // Re-insert so Map order is least-recently-used first (eviction in sweepSessions).
      sessions.delete(sessionHeader);
      sessions.set(sessionHeader, session);
      dispatcher = session.dispatcher;
    } else {
      // Stateless era: every request carries its own _meta. Fresh dispatcher per request;
      // closing the connection cancels the run.
      isStateless = true;
      dispatcher = createDispatcher(dispatcherOptions);
    }

    const reqId = msg && typeof msg === 'object' ? msg.id : undefined;
    const isRequest = reqId !== undefined && reqId !== null;
    let responded = false;
    res.on('close', () => {
      if (!responded && isRequest) dispatcher.cancel(reqId);
    });

    let payload;
    try {
      payload = await dispatcher.handleMessage(msg);
      responded = true;
      if (payload === undefined) return sendEmpty(res, 202);
      const headers = {};
      if (newSessionId && payload.result) {
        sessions.set(newSessionId, { dispatcher, lastSeen: Date.now() });
        headers['Mcp-Session-Id'] = newSessionId;
      }
      if (wantsSse(req.headers.accept)) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', ...headers });
        res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
        return undefined;
      }
      return sendJson(res, 200, payload, headers);
    } finally {
      if (isStateless || (newSessionId && !sessions.has(newSessionId))) {
        dispatcher.close('request finished');
      }
    }
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      stderrWrite(`[codemode] http-handler-failed: ${e instanceof Error ? e.message : String(e)}\n`);
      if (!res.headersSent) {
        transportError(res, 500, 'Internal error');
      } else {
        res.destroy();
      }
    });
  });

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (err) {
    try { await ownedWorkerPool?.close(); } catch {}
    releaseLockIfOwned(acquiredLockPath, lockNonce);
    throw err;
  }
  // Pre-warm 1 unref'd QuickJS worker asynchronously only after the socket binds cleanly.
  void ownedWorkerPool?.warm().catch(() => {});
  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : port;
  const displayHost = host.includes(':') ? `[${host}]` : host;
  const boundUrl = `http://${displayHost}:${boundPort}${MCP_PATH}`;
  if (acquiredLockPath) {
    try {
      writeLockAtomic(acquiredLockPath, {
        pid: process.pid,
        nonce: lockNonce,
        host,
        port: boundPort,
        url: boundUrl,
        startedAt,
        ...(effectiveToken ? { token: effectiveToken } : {}),
      });
    } catch (err) {
      releaseLockIfOwned(acquiredLockPath, lockNonce);
      try { await ownedWorkerPool?.close(); } catch {}
      await new Promise((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      });
      throw err;
    }
  }
  stderrWrite(`[codemode] http listening on ${boundUrl}\n`);
  if (!isLoopbackHost(host) && allowRemote && !effectiveToken) {
    stderrWrite('[codemode] warning: listening beyond loopback with --allow-remote and NO built-in authentication; put a reverse proxy with auth in front\n');
  }

  return {
    server,
    host,
    port: boundPort,
    url: boundUrl,
    ...(effectiveToken ? { token: effectiveToken } : {}),
    ...(acquiredLockPath ? { lockFile: acquiredLockPath } : {}),
    sessionStats,
    async close() {
      for (const s of sessions.values()) s.dispatcher.close('server shutting down');
      sessions.clear();
      try { await ownedWorkerPool?.close(); } catch {}
      releaseLockIfOwned(acquiredLockPath, lockNonce);
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
