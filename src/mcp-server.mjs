// MCP stdio front-end (dual-era: modern per-request _meta + legacy initialize).
// Exposes run_code / read_spill (and list_tools only when the embedded catalog
// does not fit) so a host can batch many tool calls in a single turn.
// stdout is the JSON-RPC transport: it is captured raw at import time and every
// diagnostic goes to stderr. This is a runner, not a sandbox.
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';
import { inspect } from 'node:util';
import { createRunDispatch, extractMetaCorrelationId } from './audit.mjs';
import { QUOTA_BUDGET, normalizeQuotaLimits } from './quota.mjs';
import { runWithCacheStatsScope } from './cache.mjs';
import { applyEnvelopeRedaction, capGrepPayload, createSpillHelper, executeProgram, ExecutionTimeoutError, formatBoundedEnvelope, grepSpill, listSpills, measurePayloadChars, parseIncludeStackEnv, parseMaxChars, parseNoSpillEnv, readSpillPage, resolveOutDirConfig, safeJsonStringify } from './executor.mjs';
import { findClosestMatch, mergeSignals, tokenEstimate } from './core.mjs';
import { compactJsonSchemaType } from './ts-types.mjs';
import { DEFAULT_SEARCH_LIMIT, searchTools } from './tool-search.mjs';
import { createScopedTools, makeAllowMatcher, ToolCallError } from './tools.mjs';

export { createScopedTools, makeAllowMatcher };

const MODERN_VERSION = '2026-07-28';
const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SUPPORTED_VERSIONS = [MODERN_VERSION, ...LEGACY_VERSIONS];
export const DEFAULT_CATALOG_LIMIT_CHARS = 6000;
export const MAX_CATALOG_LIMIT_CHARS = 1_000_000;
export const DEFAULT_CATALOG_TIMEOUT_MS = 15000;
const FAILURE_BACKOFF_MS = 10000;
export const DEFAULT_RUN_TIMEOUT_MS = 120000;
const MAX_RUN_TIMEOUT_MS = 600000;
const MAX_LINE_CHARS = 16 * 1024 * 1024;

export function parseCatalogTimeoutMs(raw = process.env.CODEMODE_CATALOG_TIMEOUT_MS) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_CATALOG_TIMEOUT_MS;
  }
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= MAX_RUN_TIMEOUT_MS ? n : DEFAULT_CATALOG_TIMEOUT_MS;
}

const SERVER_NAME = 'mcp-code-mode';
const SERVER_INSTRUCTIONS = [
  'Code-mode runner: call run_code with { code, args? } to execute JavaScript in a local Node process',
  '(not a sandbox). Inside the program use await tools.<ns>.<tool>(input, opts), args, await mapBounded(items, n, fn),',
  'await execTool, await execJson, await listTools(filter) and await callTool(name, args); use spill.read()/spill.grep() on a spill.path.',
  'Return a value and log with console.log; the envelope carries result, logs and, when too large, spill.path.',
  'Use read_spill to page spilled text ({ offset, maxChars }) or regex-search it ({ query, all: true } searches every spill in the project) without re-running tools.',
  'Spills and bounded previews are redacted by default ([redacted], counted in stats.redaction.count); the server operator can disable scrubbing with --redact=off (startup flag, never a run_code argument).',
].join(' ');

const SERVER_INSTRUCTIONS_SANDBOX = [
  'Code-mode runner (QuickJS-WASM sandbox): call run_code with { code, args? } to execute JavaScript inside an isolated',
  'QuickJS-WASM sandbox (no fs/child_process/network). Inside the program use await tools.<ns>.<tool>(input, opts), args,',
  'await mapBounded(items, n, fn), spill.read()/spill.grep(), await listTools(filter) and await callTool(name, args).',
  'Return a value and log with console.log; the envelope carries result, logs and, when too large, spill.path.',
  'Use read_spill to page spilled text ({ offset, maxChars }) or regex-search it ({ query, all: true } searches every spill in the project) without re-running tools.',
  'Spills and bounded previews are redacted by default ([redacted], counted in stats.redaction.count); the server operator can disable scrubbing with --redact=off (startup flag, never a run_code argument).',
].join(' ');

const rawStdoutWrite = process.stdout.write.bind(process.stdout);
const rawExit = process.exit.bind(process);

function clip(text, max) {
  if (max <= 0) return '';
  const str = String(text);
  return str.length <= max ? str : `${str.slice(0, max - 1)}…`;
}

function compareBinary(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function schemaRunCode() {
  return {
    type: 'object',
    properties: {
      code: {
        type: 'string',
        description: 'JavaScript body. May return a value; `return` works at top level.',
      },
      args: { type: 'object', description: 'Value exposed as `args` inside the program.' },
      timeoutMs: { type: 'integer', minimum: 1, description: 'Hard timeout for this execution.' },
      includeStack: { type: 'boolean', description: 'Include error.stack in error envelopes (opt-in).' },
      noCache: { type: 'boolean', description: 'Bypass the read-only call cache for every sub-call of this execution (fresh reads).' },
    },
    required: ['code'],
    additionalProperties: false,
  };
}

function schemaReadSpill() {
  return {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'File name or path inside CODEMODE_OUT_DIR.' },
      path: { type: 'string', description: 'Absolute path inside CODEMODE_OUT_DIR (from envelope spill.path).' },
      offset: { type: 'integer', minimum: 0, description: 'Character offset to start reading from.' },
      maxChars: { type: 'integer', minimum: 1, description: 'Maximum characters to return (default 20000).' },
      query: { type: 'string', description: 'Regex source; when set, returns matching excerpts with absolute offsets instead of a page.' },
      all: { type: 'boolean', description: 'Search across all spill files in the spill directory (requires query).' },
      flags: { type: 'string', description: 'Regex flags for query, a subset of "imsu" (default none).' },
      maxMatches: { type: 'integer', minimum: 1, description: 'Maximum matches to return with query (default 50, max 500).' },
      contextChars: { type: 'integer', minimum: 0, description: 'Characters of context before/after each match (default 120, max 2000).' },
      offsetsOnly: { type: 'boolean', description: 'Return only match offsets (and file when all: true), omitting match/before/after text.' },
    },
    additionalProperties: false,
  };
}

function schemaListSpills() {
  return {
    type: 'object',
    properties: {
      limit: { type: 'integer', minimum: 1, description: 'Maximum number of recent spill files to return.' },
      sinceMs: { type: 'number', description: 'Only include spills with mtimeMs >= sinceMs (epoch ms).' },
    },
    additionalProperties: false,
  };
}

function schemaListTools() {
  return {
    type: 'object',
    properties: { filter: { type: 'string', description: 'Case-insensitive substring filter.' } },
    additionalProperties: false,
  };
}

function schemaSearchTools() {
  return {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Keywords ranked against names, descriptions and parameters.' },
      limit: { type: 'integer', minimum: 1, description: `Max matches to return (default ${DEFAULT_SEARCH_LIMIT}).` },
    },
    required: ['query'],
    additionalProperties: false,
  };
}

function schemaDescribeTool() {
  return {
    type: 'object',
    properties: { name: { type: 'string', description: 'Exact tool name, as returned by search_tools or list_tools.' } },
    required: ['name'],
    additionalProperties: false,
  };
}


// Transport-agnostic JSON-RPC dispatcher shared by stdio and HTTP. It never writes anywhere:
// handleLine/handleMessage resolve to the response payload (or undefined for notifications).
export function createDispatcher({
  version,
  registry,
  mcpBridge = null,
  outDir = resolveOutDirConfig(),
  alwaysSpill = false,
  noSpill = parseNoSpillEnv(),
  redact = true,
  includeStack = parseIncludeStackEnv(),
  allowTools = null,
  timeoutMs = DEFAULT_RUN_TIMEOUT_MS,
  catalogLimit = DEFAULT_CATALOG_LIMIT_CHARS,
  spillIndex = false,
  sandbox = 'none',
  sandboxOptions = {},
  ensureCacheableTools = null,
  getCacheStats = null,
  auditor = null,
  quotas = null,
  sessionStats = { runs: 0, toolCalls: 0, turnsSaved: 0, avoidedChars: 0, boundLower: false },
  stderrWrite = process.stderr.write.bind(process.stderr),
}) {
  const quotaLimits = normalizeQuotaLimits(quotas);
  const serverInstructions = sandbox === 'quickjs' ? SERVER_INSTRUCTIONS_SANDBOX : SERVER_INSTRUCTIONS;
  const isAllowed = makeAllowMatcher(allowTools);
  const spill = createSpillHelper(outDir);
  const aliasTools = new Map();
  const aliasFailures = new Map();
  const inflight = new Map();
  // Readline can emit several buffered lines in one tick, so a
  // notifications/cancelled can arrive before the request it targets has
  // registered its controller. Remember those ids and honour them on start.
  const cancelledEarly = new Set();
  let catalogInFlight = null;
  let legacyInitialized = false;
  let queueTail = Promise.resolve();

  const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message, data) => ({
    jsonrpc: '2.0',
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  });
  const toolText = (id, text, isError = false) => ok(id, {
    resultType: 'complete',
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  });
  const toolError = (id, message) => toolText(id, message, true);

  // executeProgram spills oversized envelopes to disk; never hand an oversized
  // text verbatim to the host: return a small, valid-JSON envelope that points
  // at the spill file instead.
  function boundRunText(outcome) {
    if (!outcome.spillPath && outcome.spillError) {
      stderrWrite(`[codemode] spill-failed: ${outcome.spillError}\n`);
    }
    const spillBasename = outcome.spillPath ? basename(outcome.spillPath) : null;
    return formatBoundedEnvelope(outcome, {
      hint: spillBasename
        ? `Truncated; page with read_spill({ name: "${spillBasename}" }).`
        : 'Truncated; output exceeded limit.',
    }).text;
  }

  function parseModernMeta(params) {
    const meta = params && typeof params === 'object' ? params._meta : undefined;
    if (!meta || typeof meta !== 'object') return null;
    const protocolVersion = meta['io.modelcontextprotocol/protocolVersion'];
    const clientCapabilities = meta['io.modelcontextprotocol/clientCapabilities'];
    if (typeof protocolVersion !== 'string') return null;
    if (!clientCapabilities || typeof clientCapabilities !== 'object') return null;
    const clientInfo = meta['io.modelcontextprotocol/clientInfo'];
    return {
      protocolVersion,
      clientInfo: clientInfo && typeof clientInfo === 'object' ? clientInfo : undefined,
    };
  }

  // Returns null when the request is acceptable, or the JSON-RPC error payload to send.
  // Deliberately synchronous: tools/call must reach its AbortController
  // registration before the event loop can deliver a cancellation for it.
  function rejectEra(id, params) {
    const hasMeta = params && typeof params === 'object' && params._meta !== undefined;
    if (hasMeta) {
      const meta = parseModernMeta(params);
      if (!meta) {
        return fail(id, -32602, 'Invalid params: params._meta requires io.modelcontextprotocol/protocolVersion and io.modelcontextprotocol/clientCapabilities');
      }
      if (meta.protocolVersion !== MODERN_VERSION) {
        return fail(id, -32022, 'Unsupported protocol version', {
          supported: [MODERN_VERSION],
          requested: meta.protocolVersion,
        });
      }
      return null;
    }
    if (legacyInitialized) return null;
    return fail(id, -32602, 'Invalid params: missing params._meta (io.modelcontextprotocol/protocolVersion, io.modelcontextprotocol/clientCapabilities) or a prior initialize handshake');
  }

  function discoverResult() {
    return {
      resultType: 'complete',
      supportedVersions: SUPPORTED_VERSIONS,
      capabilities: { tools: {} },
      _meta: {
        'io.modelcontextprotocol/serverInfo': { name: SERVER_NAME, version },
      },
      instructions: serverInstructions,
      ttlMs: 3600000,
      cacheScope: 'public',
    };
  }

  function initializeResult(params) {
    const requested = params?.protocolVersion;
    return {
      resultType: 'complete',
      protocolVersion: LEGACY_VERSIONS.includes(requested) ? requested : LEGACY_VERSIONS[0],
      capabilities: { tools: {} },
      serverInfo: { name: SERVER_NAME, version },
      instructions: serverInstructions,
    };
  }

  function getUnavailableAliases() {
    return (mcpBridge ? mcpBridge.aliases : [])
      .filter((alias) => !aliasTools.has(alias) && aliasFailures.has(alias))
      .sort(compareBinary);
  }

  async function refreshCatalog() {
    const aliases = mcpBridge ? mcpBridge.aliases : [];
    const now = Date.now();
    const catalogTimeoutMs = parseCatalogTimeoutMs();
    const pending = [];
    for (const alias of aliases) {
      const failure = aliasFailures.get(alias);
      if (failure !== undefined && now - failure.at < FAILURE_BACKOFF_MS) continue;
      pending.push((async () => {
        const client = mcpBridge.getClient(alias);
        try {
          const tools = await client.listTools({ timeout: catalogTimeoutMs });
          aliasTools.set(alias, tools);
          aliasFailures.delete(alias);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const isTimedOut = /timed out/i.test(msg);
          if (isTimedOut) client.recycleIfNotReady?.();
          const hint = isTimedOut ? ' (adjust with CODEMODE_CATALOG_TIMEOUT_MS)' : '';
          const reason = `${msg}${hint}`;
          aliasFailures.set(alias, { at: Date.now(), reason });
          stderrWrite(`[codemode] mcp:${alias} catalog failed: ${reason}\n`);
        }
      })());
    }
    if (pending.length > 0) await Promise.allSettled(pending);
  }

  async function ensureCatalog() {
    if (catalogInFlight) return catalogInFlight;
    catalogInFlight = (async () => {
      await refreshCatalog();
      const staticEntries = typeof registry.describe === 'function' ? registry.describe() : [];
      const upstreamEntries = [];
      for (const alias of mcpBridge ? mcpBridge.aliases : []) {
        const tools = aliasTools.get(alias);
        if (Array.isArray(tools)) upstreamEntries.push(...tools);
      }
      return [...staticEntries, ...upstreamEntries]
        .filter((entry) => isAllowed(entry.name))
        .sort((a, b) => compareBinary(String(a.name ?? ''), String(b.name ?? '')));
    })();
    try {
      return await catalogInFlight;
    } finally {
      catalogInFlight = null;
    }
  }

  function formatParams(params) {
    if (!params || typeof params !== 'object') return '';
    return Object.entries(params).map(([key, label]) => `${key}: ${label}`).join(', ');
  }

  function entryReturnType(entry) {
    if (entry.outputSchema && typeof entry.outputSchema === 'object') {
      return { type: compactJsonSchemaType(entry.outputSchema), inferred: false };
    }
    const alias = entry.alias
      ?? (typeof entry.source === 'string' && entry.source.startsWith('mcp:') ? entry.source.slice(4) : null);
    if (alias && entry.rawName && typeof mcpBridge?.getInferredType === 'function') {
      const inferred = mcpBridge.getInferredType(alias, entry.rawName);
      if (inferred) return { type: inferred, inferred: true };
    }
    return { type: 'unknown', inferred: false };
  }

  function entrySignature(entry) {
    const { type, inferred } = entryReturnType(entry);
    return `${entry.name}(${formatParams(entry.params)}): ${type}${inferred ? ' [inferred]' : ''}`;
  }

  function catalogText(entries) {
    return entries
      .map((entry) => {
        const description = entry.description ? ` — ${clip(entry.description, 110)}` : '';
        return `- ${entrySignature(entry)}${description}`;
      })
      .join('\n');
  }

  // Static discovery tools: exposed wherever list_tools is (--catalog-limit 0 or an
  // over-budget catalog), so embedded small catalogs keep the two-tool surface.
  function discoveryTools() {
    return [
      {
        name: 'search_tools',
        title: 'Search callable tools',
        description: 'Rank callable tools by lexical relevance (name, description, parameters) and return the top matches with compact TypeScript signatures. Discovery: search_tools -> describe_tool -> run_code; a small catalog returns every tool.',
        inputSchema: schemaSearchTools(),
      },
      {
        name: 'describe_tool',
        title: 'Describe one tool',
        description: 'Return only the compact TypeScript declaration (parameters and return type) of one callable tool, by exact name.',
        inputSchema: schemaDescribeTool(),
      },
    ];
  }

  async function wireTools() {
    const base = sandbox === 'quickjs'
      ? [
        'Run a JavaScript program inside an isolated QuickJS-WASM sandbox (no fs/child_process/network) and get one bounded envelope back.',
        'Prefer one run_code batch over N sequential calls whenever a task lists, paginates, filters, or fans out across multiple items.',
        'Inside: await tools.<ns>.<tool>(input, opts), args, await mapBounded(items, limit, fn), spill.read()/grep()/list(), await listTools(filter), await callTool(name, args, opts).',
        'Return a value; console.log is captured; oversized output spills to disk (page or regex-search it with read_spill).',
      ].join('\n')
      : [
        'Run a JavaScript program in a local Node process (NOT a sandbox) and get one bounded envelope back.',
        'Prefer one run_code batch over N sequential calls whenever a task lists, paginates, filters, or fans out across multiple items.',
        'Inside: await tools.<ns>.<tool>(input, opts), args, await mapBounded(items, limit, fn), await execTool, await execJson, spill.read()/grep(), await listTools(filter), await callTool(name, args, opts).',
        'Return a value; console.log is captured; oversized output spills to disk (page or regex-search it with read_spill).',
      ].join('\n');

    const effectiveLimit = Number.isInteger(catalogLimit) && catalogLimit >= 0
      ? Math.min(catalogLimit, MAX_CATALOG_LIMIT_CHARS)
      : DEFAULT_CATALOG_LIMIT_CHARS;

    if (effectiveLimit === 0) {
      const zeroTools = [
        {
          name: 'run_code',
          title: 'Run a code-mode program',
          description: `${base}\nUpstream tools are not embedded (--catalog-limit 0); call search_tools -> describe_tool (or list_tools / await listTools()) to discover callable tools.`,
          inputSchema: schemaRunCode(),
        },
        {
          name: 'read_spill',
          title: 'Page spilled output',
          description: 'Read or regex-search (query, optional all: true across every spill in the project) a spilled envelope without re-running tools. Prefer returning summaries from run_code.',
          inputSchema: schemaReadSpill(),
        },
        {
          name: 'list_tools',
          title: 'List callable tools',
          description: 'List callable tools with compact parameter hints. Use this (or listTools() inside run_code) to discover upstream tools on demand.',
          inputSchema: schemaListTools(),
        },
        ...discoveryTools(),
      ];
      if (spillIndex) {
        zeroTools.push({
          name: 'list_spills',
          title: 'List spilled outputs',
          description: 'List spill files in the spill directory ordered newest-first without reading their bodies.',
          inputSchema: schemaListSpills(),
        });
      }
      return zeroTools;
    }

    const entries = await ensureCatalog();
    const catalog = catalogText(entries);
    const notice = '\n… catalog truncated; call list_tools for the full list.';
    const header = '\nTool catalog (hint, not a limit — listTools()/callTool() work for anything reachable):\n';
    const partialHeader = '\nTool catalog (partial — call list_tools for the rest):\n';
    const unavailable = getUnavailableAliases();
    const failureNote = unavailable.length > 0
      ? `\nUnavailable upstreams: ${unavailable.join(', ')} (retried with backoff).`
      : '';
    const available = effectiveLimit - base.length - failureNote.length;
    const embedded = entries.length === 0 || catalog.length + header.length <= available;
    let tail;
    if (entries.length === 0) {
      tail = sandbox === 'quickjs'
        ? '\nNo tools beyond run_code are exposed; use args or ask the host to add --mcp upstreams.'
        : '\nNo tools beyond run_code are exposed; use args/execTool or ask the host to add --mcp upstreams.';
    } else if (embedded) {
      tail = header + catalog;
    } else {
      const budget = Math.max(0, available - partialHeader.length - notice.length);
      tail = budget > 0
        ? `${partialHeader}${clip(catalog, budget)}${notice}`
        : '\nCatalog omitted (exceeds --catalog-limit); call list_tools for the full list.';
    }
    const runCodeDescription = base + tail + failureNote;

    const tools = [
      {
        name: 'run_code',
        title: 'Run a code-mode program',
        description: runCodeDescription,
        inputSchema: schemaRunCode(),
      },
      {
        name: 'read_spill',
        title: 'Read or search spilled output',
        description: 'Read a spilled envelope in chunks, or pass `query` (a regex) to get matching excerpts with absolute offsets without loading the whole file. Returns { text, totalChars, offset, truncated, nextOffset } for a page, or { matches, returned, truncated, totalChars } for a query.',
        inputSchema: schemaReadSpill(),
      },
    ];
    if (!embedded) {
      tools.push({
        name: 'list_tools',
        title: 'List callable tools',
        description: 'List callable tools with compact parameter hints. The catalog was too large to embed in run_code, so use this once.',
        inputSchema: schemaListTools(),
      });
      tools.push(...discoveryTools());
    }
    if (spillIndex) {
      tools.push({
        name: 'list_spills',
        title: 'List spilled outputs',
        description: 'List spill files in the spill directory ordered newest-first without reading their bodies.',
        inputSchema: schemaListSpills(),
      });
    }
    return tools;
  }

  function enqueueRun(task) {
    const run = queueTail.then(task);
    queueTail = run.then(() => {}, () => {});
    return run;
  }

  function clampTimeout(value) {
    const max = Number.isInteger(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, MAX_RUN_TIMEOUT_MS) : DEFAULT_RUN_TIMEOUT_MS;
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) return max;
    return Math.min(n, MAX_RUN_TIMEOUT_MS);
  }

  async function handleRunCode(id, args, meta) {
    const code = typeof args?.code === 'string' ? args.code : '';
    if (code.trim().length === 0) {
      return toolError(id, 'run_code requires a non-empty "code" string');
    }
    const controller = new AbortController();
    inflight.set(id, controller);
    if (cancelledEarly.delete(id)) {
      controller.abort(new Error('run_code cancelled by client'));
    }
    try {
      const outcome = await enqueueRun(async () => {
        if (controller.signal.aborted) {
          const now = new Date().toISOString();
          const envelope = applyEnvelopeRedaction({
            ok: false,
            version,
            program: 'run_code',
            startedAt: now,
            finishedAt: now,
            logs: [],
            error: {
              kind: 'exception',
              name: 'Error',
              message: 'run_code was cancelled before it started',
            },
            cancelled: true,
            stats: { toolCalls: 0, turnsSaved: 0, durationMs: 0 },
          }, redact);
          return {
            ok: false,
            timedOut: false,
            cancelled: true,
            exitBlocked: false,
            envelope,
            text: JSON.stringify(envelope),
            maxChars: parseMaxChars(),
            spillPath: null,
            spillError: null,
          };
        }
        const runTimeoutMs = clampTimeout(args?.timeoutMs);
        // Abort the same controller the scoped tools and callTool receive, so a
        // hard timeout also cancels in-flight upstream MCP requests instead of
        // leaving them running with no notifications/cancelled.
        const timeoutTimer = setTimeout(() => {
          controller.abort(new ExecutionTimeoutError(runTimeoutMs, 'run_code'));
        }, runTimeoutMs);
        timeoutTimer.unref?.();
        try {
          let runToolCalls = 0;
          let runUpstreamChars = 0;
          // Host-generated runId; _meta is only an untrusted correlation tag. All per-run state
          // lives in this closure, never in module globals.
          const dispatch = createRunDispatch({
            auditor,
            runId: randomUUID(),
            metaCorrelationId: extractMetaCorrelationId(meta),
            noCache: args?.noCache === true,
            quotas: quotaLimits,
          });
          const runIncludeStack = typeof args?.includeStack === 'boolean' ? args.includeStack : Boolean(includeStack);
          const scopeTools = createScopedTools(registry, {
            signal: controller.signal,
            isAllowed,
            dispatch,
            onToolCall: () => { runToolCalls += 1; },
            onToolResult: (_name, val) => { runUpstreamChars += measurePayloadChars(val); },
          });
          const runUnavailable = new Set();
          if (typeof ensureCacheableTools === 'function') {
            await ensureCacheableTools(controller.signal);
          }
          return await runWithCacheStatsScope(() => executeProgram({
            mode: 'code',
            source: code,
            args: args?.args && typeof args.args === 'object' ? args.args : {},
            registry: scopeTools,
            spill,
            outDir,
            alwaysSpill,
            noSpill,
            redact,
            includeStack: runIncludeStack,
            label: 'run_code',
            spillStem: 'run_code',
            version,
            maxChars: parseMaxChars(),
            timeoutMs: runTimeoutMs,
            signal: controller.signal,
            isolateProcess: true,
            sandbox,
            sandboxOptions,
            dispatch,
            getUnavailable: () => [...runUnavailable],
            getToolCallCount: () => runToolCalls,
            getUpstreamChars: () => runUpstreamChars,
            getQuotaStats: () => dispatch?.quotaStats?.() ?? null,
            getCacheStats: typeof getCacheStats === 'function' ? () => getCacheStats() : undefined,
            // Projected inside the run's fixed point (pure, repeatable) and committed once after
            // it: committing on every pass would double count, and a session block appended after
            // the loop would change the envelope its own numbers claim to describe.
            projectSessionStats: ({ toolCalls, turnsSaved, avoidedChars = 0, avoidedCharsBound = false }) => {
              const avoided = sessionStats.avoidedChars + Math.max(0, avoidedChars);
              // Once any run of the session was capped, the session figure is a lower bound too.
              const bounded = sessionStats.boundLower || avoidedCharsBound;
              // Same declared rule as the per-run envelope, from the same place: a second copy of it
              // would let one envelope keep publishing the old number after the other changed.
              // Presencia constante, por la misma razón que en el ejecutor: condicionar estos
              // bloques a su propio valor hacía que aparecieran y desaparecieran entre pasadas del
              // punto fijo, que entonces no converge y publica un `returnedChars` que no es el del
              // sobre. Con `estimate: 0` y `avoidedChars: 0` se dice la verdad sin oscilar.
              return {
                runs: sessionStats.runs + 1,
                toolCalls: sessionStats.toolCalls + toolCalls,
                turnsSaved: sessionStats.turnsSaved + turnsSaved,
                context: { avoidedChars: avoided, ...(bounded ? { bound: 'min' } : {}) },
                tokens: tokenEstimate(avoided, { bound: bounded }),
              };
            },
            commitSessionStats: ({ toolCalls, turnsSaved, avoidedChars = 0, avoidedCharsBound = false }) => {
              sessionStats.runs += 1;
              sessionStats.toolCalls += toolCalls;
              sessionStats.turnsSaved += turnsSaved;
              sessionStats.avoidedChars += Math.max(0, avoidedChars);
              if (avoidedCharsBound) sessionStats.boundLower = true;
            },
            listTools: async (filter) => {
              const entries = await ensureCatalog();
              const needle = filter ? String(filter).toLowerCase() : null;
              for (const alias of getRelevantUnavailableAliases(needle)) {
                runUnavailable.add(alias);
              }
              return entries
                .filter((entry) => !needle
                  || entry.name.toLowerCase().includes(needle)
                  || String(entry.description ?? '').toLowerCase().includes(needle))
                .map((entry) => ({
                  name: entry.name,
                  description: entry.description,
                  params: entry.params,
                  signature: entrySignature(entry),
                }));
            },
            callTool: async (name, input, opts) => {
              const toolName = String(name);
              if (!isAllowed(toolName)) {
                dispatch?.denied(toolName, input);
                throw new ToolCallError(toolName, `tool not allowed by --allow-tools: ${toolName}`);
              }
              runToolCalls += 1;
              const callSignal = mergeSignals(controller.signal, opts?.signal);
              const invoke = (inp, extraSignal, budget) => {
                const merged = { ...(opts ?? {}), signal: extraSignal ? mergeSignals(callSignal, extraSignal) : callSignal };
                if (budget !== null && budget !== undefined) merged[QUOTA_BUDGET] = budget;
                return registry.call(toolName, inp, merged);
              };
              const res = await (dispatch ? dispatch.call(toolName, input ?? {}, invoke, controller.signal) : invoke(input ?? {}));
              runUpstreamChars += measurePayloadChars(res);
              return res;
            },
          }));
        } finally {
          clearTimeout(timeoutTimer);
        }
      });
      return toolText(id, boundRunText(outcome), !outcome.ok);
    } catch (e) {
      return toolError(id, e instanceof Error ? e.message : String(e));
    } finally {
      inflight.delete(id);
    }
  }

  async function handleReadSpill(id, args) {
    try {
      if (args?.all !== undefined && typeof args.all !== 'boolean') {
        throw new Error('read_spill: all must be a boolean');
      }
      const all = args?.all === true;
      const target = {
        name: typeof args?.name === 'string' ? args.name : undefined,
        path: typeof args?.path === 'string' ? args.path : undefined,
      };
      if (args?.query !== undefined) {
        if (typeof args.query !== 'string' || args.query.length === 0) {
          throw new Error('read_spill: query must be a non-empty string regex (use offset/maxChars to page the spill instead)');
        }
        const found = grepSpill(outDir, {
          ...target,
          all,
          pattern: args.query,
          flags: typeof args?.flags === 'string' ? args.flags : undefined,
          maxMatches: args?.maxMatches,
          contextChars: args?.contextChars,
          offsetsOnly: args?.offsetsOnly,
        });
        return toolText(id, JSON.stringify(all ? found : capGrepPayload(found)));
      }
      if (all) {
        throw new Error('read_spill: all: true requires query');
      }
      const page = readSpillPage(outDir, {
        ...target,
        offset: args?.offset,
        maxChars: args?.maxChars,
      });
      return toolText(id, JSON.stringify(page));
    } catch (e) {
      return toolError(id, e instanceof Error ? e.message : String(e));
    }
  }

  async function handleSearchTools(id, args) {
    try {
      const query = args?.query;
      if (typeof query !== 'string' || query.trim().length === 0) {
        throw new Error('search_tools: query must be a non-empty string');
      }
      const limit = args?.limit;
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
        throw new Error('search_tools: limit must be a positive integer');
      }
      const entries = await ensureCatalog();
      const found = searchTools(entries, query, limit);
      return toolText(id, JSON.stringify({
        query,
        total: found.total,
        ...(found.smallCatalog ? { smallCatalog: true } : {}),
        tools: found.hits.map((entry) => ({
          name: entry.name,
          signature: entrySignature(entry),
          description: clip(entry.description, 110),
        })),
      }));
    } catch (e) {
      return toolError(id, e instanceof Error ? e.message : String(e));
    }
  }

  async function handleDescribeTool(id, args) {
    try {
      const name = args?.name;
      if (typeof name !== 'string' || name.trim().length === 0) {
        throw new Error('describe_tool: name must be a non-empty string');
      }
      const entries = await ensureCatalog();
      const entry = entries.find((candidate) => candidate.name === name);
      if (!entry) {
        const suggestion = findClosestMatch(name, entries.map((candidate) => candidate.name));
        throw new Error(`describe_tool: unknown tool "${name}"${suggestion ? ` (did you mean "${suggestion}"?)` : ''}. Use search_tools or list_tools to discover exact names.`);
      }
      return toolText(id, JSON.stringify({ name: entry.name, signature: entrySignature(entry) }));
    } catch (e) {
      return toolError(id, e instanceof Error ? e.message : String(e));
    }
  }

  function getRelevantUnavailableAliases(needle) {
    const allAliases = mcpBridge ? mcpBridge.aliases : [];
    const matchingAliasPrefix = needle
      ? allAliases.filter((alias) => {
        const a = alias.toLowerCase();
        return a === needle
          || needle === `mcp.${a}`
          || needle.startsWith(`${a}.`)
          || needle.startsWith(`mcp.${a}.`);
      })
      : [];
    return matchingAliasPrefix.length > 0
      ? getUnavailableAliases().filter((alias) => matchingAliasPrefix.includes(alias))
      : getUnavailableAliases();
  }

  async function handleToolCall(id, params) {
    const name = params?.name;
    const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    if (typeof name !== 'string' || name.length === 0) {
      return fail(id, -32602, 'Invalid params: tools/call requires a tool name');
    }
    if (name === 'run_code') return handleRunCode(id, args, params?._meta);
    if (name === 'read_spill') return handleReadSpill(id, args);
    if (name === 'search_tools') return handleSearchTools(id, args);
    if (name === 'describe_tool') return handleDescribeTool(id, args);
    if (name === 'list_spills' && spillIndex) {
      try {
        const spills = listSpills(outDir, {
          limit: args?.limit,
          sinceMs: args?.sinceMs,
        });
        return toolText(id, JSON.stringify({ spills }));
      } catch (e) {
        return toolError(id, e instanceof Error ? e.message : String(e));
      }
    }
    if (name === 'list_tools') {
      const entries = await ensureCatalog();
      const needle = args?.filter ? String(args.filter).toLowerCase() : null;
      const filtered = needle
        ? entries.filter((entry) => entry.name.toLowerCase().includes(needle)
          || String(entry.description ?? '').toLowerCase().includes(needle))
        : entries;
      const unavailable = getRelevantUnavailableAliases(needle);
      const unavailableReasons = Object.create(null);
      for (const alias of unavailable) {
        const failure = aliasFailures.get(alias);
        if (failure?.reason) unavailableReasons[alias] = failure.reason;
      }
      return toolText(id, JSON.stringify({
        tools: filtered.map((entry) => {
          const { outputSchema: _outputSchema, ...rest } = entry;
          return { ...rest, signature: entrySignature(entry) };
        }),
        ...(unavailable.length > 0 ? {
          unavailable,
          ...(Object.keys(unavailableReasons).length > 0 ? { unavailableReasons } : {}),
        } : {}),
      }));
    }
    return fail(id, -32602, `Unknown tool: ${name}`);
  }

  function cancelRequest(requestId) {
    const controller = inflight.get(requestId);
    if (controller) {
      controller.abort(new Error('run_code cancelled by client'));
      return;
    }
    if (cancelledEarly.size >= 256) {
      cancelledEarly.delete(cancelledEarly.values().next().value);
    }
    cancelledEarly.add(requestId);
  }

  async function handleLine(line) {
    if (line.length > MAX_LINE_CHARS) {
      return fail(null, -32600, 'Request too large');
    }
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return fail(null, -32700, 'Parse error');
    }
    return handleMessage(msg);
  }

  // One JSON-RPC message in, the response payload out (undefined for notifications).
  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return fail(msg?.id ?? null, -32600, 'Invalid Request');
    }

    const id = msg.id;
    const isRequest = id !== undefined && id !== null;
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

    if (!isRequest) {
      if (msg.method === 'notifications/cancelled') cancelRequest(params.requestId);
      return undefined;
    }

    try {
      switch (msg.method) {
        case 'initialize':
          legacyInitialized = true;
          return ok(id, initializeResult(params));
        case 'ping':
        {
            const rejected = rejectEra(id, params);
            if (rejected) return rejected;
          }
          return ok(id, { resultType: 'complete' });
        case 'server/discover': {
          // Discovery may precede knowing the server's supported protocolVersion,
          // so params._meta is optional here; when supplied, validate it normally.
          if (params._meta !== undefined) {
            const rejected = rejectEra(id, params);
            if (rejected) return rejected;
          }
          return ok(id, discoverResult());
        }
        case 'tools/list':
        {
            const rejected = rejectEra(id, params);
            if (rejected) return rejected;
          }
          return ok(id, { resultType: 'complete', tools: await wireTools() });
        case 'tools/call':
        {
            const rejected = rejectEra(id, params);
            if (rejected) return rejected;
          }
          return handleToolCall(id, params);
        default:
          return fail(id, -32601, `Method not found: ${msg.method}`);
      }
    } catch (e) {
      return fail(id, -32603, `Internal error: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  function abortAll(reason = 'server shutting down') {
    for (const controller of inflight.values()) {
      try { controller.abort(new Error(reason)); } catch {}
    }
  }

  return {
    handleLine,
    handleMessage,
    abortAll,
    cancel: cancelRequest,
    get initialized() { return legacyInitialized; },
  };
}

// stdout is the JSON-RPC transport for stdio. A finished or aborted program can still
// fire timers or floating promises, and those writes must never reach the
// transport. Divert process.stdout.write to stderr for the whole server
// lifetime; during a run the executor replaces the same property to capture
// into that run's logs and restores this diverter afterwards. The transport
// itself uses the raw writer captured at import time, so it is unaffected.
// Returns a restore function.
export function guardStdout() {
  const stderrWrite = process.stderr.write.bind(process.stderr);
  const savedStdoutWrite = process.stdout.write;
  process.stdout.write = (chunk, encoding, callback) => {
    if (typeof encoding === 'function') {
      stderrWrite(chunk, encoding);
    } else if (encoding !== undefined) {
      stderrWrite(chunk, encoding, callback);
    } else {
      stderrWrite(chunk, callback);
    }
    return true;
  };
  // Also divert console stdout methods to stderr for runtimes (e.g. Bun) where
  // console.* writes directly to fd 1 bypassing process.stdout.write.
  const stderrLog = console.error.bind(console);
  const divertedMethods = [
    'log',
    'info',
    'debug',
    'dir',
    'trace',
    'table',
    'assert',
    'count',
    'countReset',
    'group',
    'groupCollapsed',
    'dirxml',
    'write',
  ];
  const savedConsoleMethods = new Map();
  for (const method of divertedMethods) {
    if (typeof console[method] === 'function') {
      savedConsoleMethods.set(method, console[method]);
    }
  }
  const restoreStdio = () => {
    process.stdout.write = savedStdoutWrite;
    for (const [method, fn] of savedConsoleMethods.entries()) {
      console[method] = fn;
    }
  };
  console.log = (...parts) => stderrLog(...parts);
  console.info = (...parts) => stderrLog(...parts);
  console.debug = (...parts) => stderrLog(...parts);
  console.dir = (obj, opts) => stderrLog(
    inspect(obj, { depth: 4, breakLength: Infinity, ...(opts && typeof opts === 'object' ? opts : {}) }),
  );
  console.trace = (...parts) => {
    const stack = new Error().stack?.replace(/^Error\b/, 'Trace') ?? '';
    const label = parts.map((p) => (typeof p === 'string' ? p : inspect(p, { depth: 4, breakLength: Infinity }))).join(' ');
    stderrLog(label && stack ? `${label}\n${stack}` : (label || stack));
  };
  console.assert = (condition, ...parts) => {
    if (condition) return;
    const msg = parts.length > 0
      ? `Assertion failed: ${parts.map((p) => (typeof p === 'string' ? p : inspect(p, { depth: 4, breakLength: Infinity }))).join(' ')}`
      : 'Assertion failed';
    stderrLog(msg);
  };
  for (const method of ['table', 'count', 'countReset', 'group', 'groupCollapsed', 'dirxml', 'write']) {
    if (savedConsoleMethods.has(method)) {
      console[method] = (...parts) => {
        if (parts.length > 0) stderrLog(...parts);
      };
    }
  }
  return restoreStdio;
}

export async function runMcpServer({
  version,
  registry,
  mcpBridge = null,
  outDir = resolveOutDirConfig(),
  alwaysSpill = false,
  noSpill = parseNoSpillEnv(),
  redact = true,
  includeStack = parseIncludeStackEnv(),
  allowTools = null,
  timeoutMs = DEFAULT_RUN_TIMEOUT_MS,
  catalogLimit = DEFAULT_CATALOG_LIMIT_CHARS,
  spillIndex = false,
  sandbox = 'none',
  sandboxOptions = {},
  ensureCacheableTools = null,
  getCacheStats = null,
  auditor = null,
  quotas = null,
}) {
  const stderrWrite = process.stderr.write.bind(process.stderr);
  const restoreStdio = guardStdout();
  // Normalized before the owned worker pool exists: invalid limits from a direct
  // caller fail without leaking the pool created below.
  const quotaLimits = normalizeQuotaLimits(quotas);
  let ownedWorkerPool = null;
  let effectiveSandboxOptions = sandboxOptions;
  if (
    sandbox === 'quickjs'
    && !sandboxOptions?.workerPool
    && !sandboxOptions?.inProcess
    && sandboxOptions?.provider === undefined
    && sandboxOptions?.importer === undefined
  ) {
    const { createQuickJSWorkerPool } = await import('./sandbox/quickjs-worker-host.mjs');
    ownedWorkerPool = createQuickJSWorkerPool();
    effectiveSandboxOptions = { ...(sandboxOptions ?? {}), workerPool: ownedWorkerPool };
  }
  const dispatcher = createDispatcher({
    version, registry, mcpBridge, outDir, alwaysSpill, noSpill, redact, includeStack, allowTools, timeoutMs, catalogLimit, spillIndex, sandbox, sandboxOptions: effectiveSandboxOptions, ensureCacheableTools, getCacheStats, auditor, quotas: quotaLimits, stderrWrite,
  });
  let shuttingDown = false;
  let writeChain = Promise.resolve();
  let readline = null;

  function send(payload) {
    if (shuttingDown) return writeChain;
    const line = `${JSON.stringify(payload)}\n`;
    writeChain = writeChain
      .then(() => new Promise((resolveWrite) => {
        rawStdoutWrite(line, () => resolveWrite());
      }))
      .catch(() => {});
    return writeChain;
  }

  async function dispatch(line) {
    const payload = await dispatcher.handleLine(line);
    if (payload !== undefined) await send(payload);
  }

  const pendingDispatches = new Set();
  let draining = false;

  readline = createInterface({ input: process.stdin, crlfDelay: Infinity });
  readline.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const task = dispatch(trimmed).catch((e) => {
      process.stderr.write(`[codemode] mcp-dispatch-failed: ${e instanceof Error ? e.message : String(e)}\n`);
    });
    pendingDispatches.add(task);
    task.finally(() => { pendingDispatches.delete(task); });
  });

  function flushWritesBounded(maxMs) {
    return new Promise((resolveFlush) => {
      const timer = setTimeout(resolveFlush, maxMs);
      timer.unref?.();
      writeChain.finally(() => {
        clearTimeout(timer);
        resolveFlush();
      });
    });
  }

  async function shutdown(code = 0, { flushTimeoutMs = 200 } = {}) {
    if (shuttingDown) return;
    shuttingDown = true;
    try { readline?.close(); } catch {}
    dispatcher.abortAll('server shutting down');
    if (flushTimeoutMs > 0) {
      try { await flushWritesBounded(flushTimeoutMs); } catch {}
    }
    try { await ownedWorkerPool?.close(); } catch {}
    try { await mcpBridge?.closeAll(); } catch {}
    try { await auditor?.close(); } catch {}
    restoreStdio();
    process.exitCode = code;
    rawExit(code);
  }

  async function drainAndShutdown(code = 0) {
    if (draining || shuttingDown) return;
    draining = true;
    while (pendingDispatches.size > 0 && !shuttingDown) {
      await Promise.allSettled([...pendingDispatches]);
    }
    if (!shuttingDown) {
      try { await writeChain; } catch {}
      await shutdown(code, { flushTimeoutMs: 0 });
    }
  }

  readline.on('close', () => { void drainAndShutdown(0); });
  process.on('SIGINT', () => { void shutdown(0); });
  process.on('SIGTERM', () => { void shutdown(0); });
  process.on('beforeExit', () => { if (!shuttingDown) void shutdown(0); });

  await new Promise(() => {});
}