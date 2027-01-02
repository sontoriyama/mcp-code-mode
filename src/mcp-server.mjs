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
import { parseRedactPatterns, redactText } from './redact.mjs';
import { errorNext } from './error-next.mjs';
import { QUOTA_BUDGET, normalizeQuotaLimits } from './quota.mjs';
import { runWithCacheStatsScope } from './cache.mjs';
import { applyEnvelopeRedaction, capGrepPayload, createSpillHelper, executeProgram, ExecutionTimeoutError, formatBoundedEnvelope, grepSpill, listSpills, measurePayload, measurePayloadChars, parseIncludeStackEnv, parseMaxChars, parseNoSpillEnv, readSpillPage, resolveOutDirConfig, safeJsonStringify, searchSpill } from './executor.mjs';
import { findClosestMatch, mergeSignals, tokenEstimate } from './core.mjs';
import { formatEntrySignature } from './ts-types.mjs';
import { DEFAULT_SEARCH_LIMIT, searchTools, sortToolsForFilter } from './tool-search.mjs';
import { DEFAULT_READ_SPILL_BM25_MATCHES, MAX_BM25_QUERY_CHARS, MAX_BM25_QUERY_TERMS, MAX_READ_SPILL_BM25_MATCHES } from './spill-search.mjs';
import { assertKnownMcpAlias, createScopedTools, isAliasFullyDenied, makeAllowMatcher, makeDenyMatcher, NOT_AVAILABLE, NotAvailableError, ToolCallError, ToolDeniedError } from './tools.mjs';
import { DEFAULT_CALL_TRACE_LIMIT, createCallTrace } from './call-trace.mjs';
import { createPolicyState, gateUpstreamTool, makeExecMatcher, makeReadOnlyToolMatcher, mcpAliasOf, policyFlagsFor, validatePolicyConfig } from './policy.mjs';
import { createSessionState } from './session-state.mjs';
import { JSON_ENVELOPE_MARKER } from './envelope-marker.mjs';
import { classifyCallSource, computeRunSavings, createCallSourceCounter, isTelemetryDisabled, recordLocalSavings, trackCallSources } from './telemetry.mjs';

export { createScopedTools, makeAllowMatcher, makeDenyMatcher };

const MODERN_VERSION = '2026-07-28';
const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SUPPORTED_VERSIONS = [MODERN_VERSION, ...LEGACY_VERSIONS];
export const DEFAULT_CATALOG_LIMIT_CHARS = 6000;
export const MAX_CATALOG_LIMIT_CHARS = 1_000_000;
export const DEFAULT_LIST_TOOLS_LIMIT = 50;
const DEFAULT_LIST_TOOLS_MAX_CHARS = 16_000;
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
  'Code-mode runner: call run_code with { code, args? } to execute plain JavaScript (no TypeScript annotations) in a local Node process',
  '(not a sandbox). Never run npm test, node --test, pnpm test, yarn test, bun test, pytest, cargo test, bun check, tsc, bun run build, vite build, biome check/lint, fly logs, docker logs, kubectl logs, git diff, git log, gh, or kubectl raw in shell; route any verbose test, build, typecheck, lint, diff, or log command through mcp-code-mode test -- <cmd>, build -- <cmd>, wrap --preset <p> -- <cmd>, or run_code + spill.grep().',
  'Inside the program use await tools.mcp.<alias>.<tool>(input, opts) (or tools.<plugin>.<tool>), args, await mapBounded(items, limit, (item, i, signal) => ...) (pass { settle: true } to return per-item { ok, value|error } without aborting siblings),',
  'state.get/set/delete/keys/clear (bounded in-RAM session scratchpad: 64 keys, 2 MiB, JSON-cloned, never persisted to disk), await execTool, await execJson, await execResult (always returns { ok, exitCode, signal, stdout, stderr, durationMs, truncated } without throwing on non-zero exit; counted in stats.toolCalls and directExecChars), await listTools(filter) and await callTool(name, args); use spill.read()/spill.grep()/spill.search() on a spill.path.',
  'Batch multi-check verification runs (typecheck + lint + build + test) and multi-source initial diagnostics into one run_code call using execResult (sequentially when commands share dist/ or locks, in parallel when independent), returning compact summaries (< 4 KB) and saving raw details with spill.save().',
  'If a turn needs 4 or more searches/reads (rg, grep, file reads) or you are about to inspect files longer than 400 lines, do it in one run_code extractor that returns only signatures and relevant blocks (< 4-6 KB) instead of N separate calls, bounding the data it returns yourself and paging the rest from the spill; set CODEMODE_MAX_OUTPUT_CHARS for a runner-side cap (// @options is a native PiG directive this runner ignores), keep targeted single-file reads (<= 3) and local file edits on native tools, and prefer codemode:run_code / codemode:read_spill when connected, otherwise run the same extractor through mcp-code-mode -e instead of spawning a shell (run_command, PowerShell) per call.',
  'Return a value and log with console.log; the envelope carries result, logs and, when too large, spill.path.',
  'Use read_spill to page spilled text ({ offset, maxChars }) or regex-search it ({ query, all: true } searches every spill in the project) without re-running tools.',
  'Spills and bounded previews are redacted by default ([redacted], counted in stats.redaction.count); the server operator can disable scrubbing with --redact=off (startup flag, never a run_code argument).',
  'The envelope stats report the slowest nested tool calls in stats.calls (alias, tool, durationMs, bytesIn, bytesOut, spilled) plus aggregates in stats.callsSummary; the row cap is the --call-trace-limit startup flag (0 disables; never a run_code argument).',
  'Tools whose upstream catalog declares annotations.destructiveHint: true are rejected inside run_code with DESTRUCTIVE_TOOL_BLOCKED, and an unreadable upstream catalog (tools/list) fails closed with DESTRUCTIVE_POLICY_UNVERIFIED; invoke them as native MCP tools instead (--allow-destructive is a startup flag, never a run_code argument).',
].join(' ');

const SERVER_INSTRUCTIONS_SANDBOX = [
  'Code-mode runner (QuickJS-WASM sandbox): call run_code with { code, args? } to execute plain JavaScript (no TypeScript annotations) inside an isolated',
  'QuickJS-WASM sandbox (no fs/child_process/network). Inside the program use await tools.mcp.<alias>.<tool>(input, opts) (or tools.<plugin>.<tool>), args,',
  'await mapBounded(items, limit, (item, i, signal) => ...) (pass { settle: true } to return per-item { ok, value|error } without aborting siblings), state.get/set/delete/keys/clear (bounded in-RAM session scratchpad: 64 keys, 2 MiB, JSON-cloned, never persisted to disk), spill.read()/spill.grep()/spill.search(), await listTools(filter) and await callTool(name, args).',
  'Return a value and log with console.log; the envelope carries result, logs and, when too large, spill.path.',
  'Use read_spill to page spilled text ({ offset, maxChars }) or regex-search it ({ query, all: true } searches every spill in the project) without re-running tools.',
  'Spills and bounded previews are redacted by default ([redacted], counted in stats.redaction.count); the server operator can disable scrubbing with --redact=off (startup flag, never a run_code argument).',
  'The envelope stats report the slowest nested tool calls in stats.calls (alias, tool, durationMs, bytesIn, bytesOut, spilled) plus aggregates in stats.callsSummary; the row cap is the --call-trace-limit startup flag (0 disables; never a run_code argument).',
  'Tools whose upstream catalog declares annotations.destructiveHint: true are rejected inside run_code with DESTRUCTIVE_TOOL_BLOCKED, and an unreadable upstream catalog (tools/list) fails closed with DESTRUCTIVE_POLICY_UNVERIFIED; invoke them as native MCP tools instead (--allow-destructive is a startup flag, never a run_code argument).',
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
        description: 'Plain JavaScript body (no TypeScript annotations). May return a value.',
      },
      args: { type: 'object', description: 'Value exposed as `args`.' },
      timeoutMs: { type: 'integer', minimum: 1, description: 'Execution timeout (ms).' },
      includeStack: { type: 'boolean', description: 'Include error.stack in error envelopes.' },
      noCache: { type: 'boolean', description: 'Bypass the call cache.' },
      compact: { type: 'boolean', description: 'Compact output (default true).' },
      project: { type: 'boolean', description: 'Project ARIA snapshots (default true).' },
      verbose: { type: 'boolean', description: 'Full debug envelope with stats.' },
    },
    required: ['code'],
    additionalProperties: false,
  };
}

const MAX_READ_SPILL_PAYLOAD_CHARS = 20000;

function schemaReadSpill() {
  return {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'File name inside CODEMODE_OUT_DIR.' },
      path: { type: 'string', description: 'Absolute path from spill.path.' },
      offset: { type: 'integer', minimum: 0, description: 'Start char offset.' },
      maxChars: { type: 'integer', minimum: 1, description: 'Max chars to return (default 20000).' },
      query: { type: 'string', description: 'Regex (grep) or terms (bm25); returns matches, not pages.' },
      mode: { type: 'string', enum: ['grep', 'bm25'], description: 'grep (default) or bm25 (ranked).' },
      rank: { type: 'boolean', description: 'Alias for mode "bm25".' },
      all: { type: 'boolean', description: 'Search all project spills (grep only).' },
      flags: { type: 'string', description: 'Regex flags, subset of "imsu".' },
      maxMatches: { type: 'integer', minimum: 1, description: 'Max matches (default 50, max 500).' },
      contextChars: { type: 'integer', minimum: 0, description: 'Context chars around match (default 120, max 2000).' },
      offsetsOnly: { type: 'boolean', description: 'Return only match offsets, omitting text.' },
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
    properties: {
      filter: { type: 'string', description: 'Case-insensitive substring filter on tool name or description.' },
      limit: { type: 'integer', minimum: 1, description: `Maximum tools to return per page (default ${DEFAULT_LIST_TOOLS_LIMIT} when filter is omitted).` },
      offset: { type: 'integer', minimum: 0, description: 'Zero-based start offset for pagination (default 0).' },
    },
    additionalProperties: false,
  };
}

function schemaSearchTools() {
  return {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Keywords ranked against names, descriptions and parameters.' },
      limit: { type: 'integer', minimum: 1, description: `Max matches to return (default ${DEFAULT_SEARCH_LIMIT}).` },
      alias: { type: 'string', description: 'Optional MCP alias to scope search lazily.' },
    },
    required: ['query'],
    additionalProperties: false,
  };
}

function schemaDescribeTool() {
  return {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Tool name (full prefixed name like mcp.<alias>.<tool>, or unique raw tool name).' },
    },
    required: ['name'],
    additionalProperties: false,
  };
}

// MCP 2026-07-28 expects outputSchema (JSON Schema 2020-12) plus structuredContent
// on every tool we own. Each schema documents the object we hand back in
// structuredContent, which is the same JSON serialized into content[0].text.
// Unknown keys are allowed on purpose: a fuller envelope must never break a
// client that validates against the declared shape.
const JSON_SCHEMA_2020_12 = 'https://json-schema.org/draft/2020-12/schema';

const READONLY_TOOL_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

function schemaRunCodeOutput() {
  return {
    $schema: JSON_SCHEMA_2020_12,
    type: 'object',
    required: ['ok'],
    properties: {
      ok: { type: 'boolean' },
      result: { description: 'Program return value.' },
      logs: { type: 'array', items: { type: 'string' } },
      error: { type: 'object' },
      spill: {
        type: 'object',
        required: ['path'],
        properties: { path: { type: 'string' } },
      },
      stats: { type: 'object' },
      truncated: { type: 'boolean' },
    },
    additionalProperties: true,
  };
}

function schemaReadSpillOutput() {
  return {
    $schema: JSON_SCHEMA_2020_12,
    type: 'object',
    properties: {
      text: { type: 'string' },
      totalChars: { type: 'integer' },
      offset: { type: 'integer' },
      truncated: { type: 'boolean' },
      nextOffset: { type: 'integer' },
      matches: { type: 'array', items: { type: 'object' } },
      returned: { type: 'integer' },
    },
    additionalProperties: true,
  };
}

function schemaListToolsOutput() {
  return {
    $schema: JSON_SCHEMA_2020_12,
    type: 'object',
    required: ['tools'],
    properties: {
      tools: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            signature: { type: 'string' },
            destructive: { type: 'boolean' },
            policy: { type: 'string', enum: ['blocked', 'allowed'] },
          },
          additionalProperties: true,
        },
      },
      total: { type: 'integer' },
      offset: { type: 'integer' },
      truncated: { type: 'boolean' },
      nextOffset: { type: 'integer' },
      hint: { type: 'string' },
      unavailable: { type: 'array', items: { type: 'string' } },
      unavailableReasons: { type: 'object' },
      filteredByPolicy: { type: 'integer' },
      deniedServers: { type: 'array', items: { type: 'string' } },
    },
    additionalProperties: true,
  };
}

function schemaSearchToolsOutput() {
  return {
    $schema: JSON_SCHEMA_2020_12,
    type: 'object',
    required: ['query', 'total', 'tools'],
    properties: {
      query: { type: 'string' },
      alias: { type: 'string' },
      total: { type: 'integer' },
      smallCatalog: { type: 'boolean' },
      tools: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            signature: { type: 'string' },
            description: { type: 'string' },
            destructive: { type: 'boolean' },
            policy: { type: 'string', enum: ['blocked', 'allowed'] },
            readOnly: { type: 'boolean' },
          },
          additionalProperties: true,
        },
      },
      unavailable: { type: 'array', items: { type: 'string' } },
      unavailableReasons: { type: 'object' },
      filteredByPolicy: { type: 'integer' },
      deniedServers: { type: 'array', items: { type: 'string' } },
    },
    additionalProperties: true,
  };
}

function schemaDescribeToolOutput() {
  return {
    $schema: JSON_SCHEMA_2020_12,
    type: 'object',
    required: ['name', 'signature'],
    properties: {
      name: { type: 'string' },
      signature: { type: 'string' },
      description: { type: 'string' },
      destructive: { type: 'boolean' },
      policy: { type: 'string', enum: ['blocked', 'allowed'] },
      readOnly: { type: 'boolean' },
    },
    additionalProperties: true,
  };
}

function schemaListSpillsOutput() {
  return {
    $schema: JSON_SCHEMA_2020_12,
    type: 'object',
    required: ['spills'],
    properties: {
      spills: { type: 'array', items: { type: 'object' } },
    },
    additionalProperties: true,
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
  compact = true,
  redact = true,
  redactPatterns = [],
  includeStack = parseIncludeStackEnv(),
  allowTools = null,
  denyTools = null,
  readOnlyTools = null,
  allowExec = null,
  denyExec = null,
  policy = 'default',
  allowDestructive = false,
  callTraceLimit = DEFAULT_CALL_TRACE_LIMIT,
  timeoutMs = DEFAULT_RUN_TIMEOUT_MS,
  catalogLimit = DEFAULT_CATALOG_LIMIT_CHARS,
  spillIndex = false,
  sandbox = 'none',
  sandboxOptions = {},
  ensureCacheableTools = null,
  getCacheStats = null,
  auditor = null,
  quotas = null,
  projectionProfiles = [],
  pluginProjectors = [],
  sessionState = createSessionState(),
  sessionStats = { runs: 0, toolCalls: 0, turnsSaved: 0, avoidedChars: 0, boundLower: false },
  notifyToolsListChanged = null,
  stderrWrite = process.stderr.write.bind(process.stderr),
}) {
  const quotaLimits = normalizeQuotaLimits(quotas);
  const policyMode = validatePolicyConfig({ policy, allowDestructive });
  let compiledRedactPatterns;
  try {
    compiledRedactPatterns = parseRedactPatterns(redactPatterns);
  } catch (e) {
    throw new TypeError(`redactPatterns: ${e instanceof Error ? e.message : String(e)}`);
  }
  const compiledAllowExec = makeExecMatcher(allowExec, '--allow-exec');
  const compiledDenyExec = makeExecMatcher(denyExec, '--deny-exec');
  const compiledReadOnlyTools = makeReadOnlyToolMatcher(readOnlyTools, '--readonly-tools');
  const baseInstructions = sandbox === 'quickjs'
    ? (compiledAllowExec
      ? `${SERVER_INSTRUCTIONS_SANDBOX} Direct execTool/execJson are enabled strictly for host-enforced --allow-exec executables (canonical anti-TOCTOU resolution).`
      : SERVER_INSTRUCTIONS_SANDBOX)
    : SERVER_INSTRUCTIONS;
  const serverInstructions = policyMode === 'readonly'
    ? `${baseInstructions} Policy mode is readonly (--policy readonly): only tools declaring annotations.readOnlyHint: true may run; all other calls fail before dispatch with READONLY_POLICY_BLOCKED.`
    : baseInstructions;
  const isAllowed = makeAllowMatcher(allowTools);
  const isDenied = makeDenyMatcher(denyTools);
  const isPermitted = (name) => !isDenied(name) && isAllowed(name);
  const effectiveCatalogLimit = Number.isInteger(catalogLimit) && catalogLimit >= 0
    ? Math.min(catalogLimit, MAX_CATALOG_LIMIT_CHARS)
    : DEFAULT_CATALOG_LIMIT_CHARS;
  const hasMcpUpstreams = Boolean(mcpBridge && Array.isArray(mcpBridge.aliases) && mcpBridge.aliases.length > 0);
  const canEmitListChanged = effectiveCatalogLimit > 0
    && typeof notifyToolsListChanged === 'function'
    && hasMcpUpstreams;
  // B6: static catalog annotations (built plugins/manifest) plus the bridge's last-seen
  // upstream annotations. undefined means "never listed" and triggers one lazy listing.
  let staticAnnotations = null;
  function annotationsFor(name) {
    if (!staticAnnotations) {
      staticAnnotations = new Map();
      for (const entry of typeof registry.describe === 'function' ? registry.describe() : []) {
        staticAnnotations.set(entry.name, entry?.annotations ?? null);
      }
    }
    if (staticAnnotations.has(name)) return staticAnnotations.get(name);
    return mcpBridge && typeof mcpBridge.annotationsFor === 'function' ? mcpBridge.annotationsFor(name) : undefined;
  }
  function isStaticTool(name) {
    if (!staticAnnotations) {
      annotationsFor(name);
    }
    return staticAnnotations.has(name);
  }
  const spill = createSpillHelper(outDir, { savePolicy: { enabled: !noSpill, redact, patterns: compiledRedactPatterns } });
  const aliasTools = new Map();
  const aliasFailures = new Map();
  const aliasCatalogGen = new Map();
  const aliasCatalogInFlight = new Map();
  const inflight = new Map();
  // Readline can emit several buffered lines in one tick, so a
  // notifications/cancelled can arrive before the request it targets has
  // registered its controller. Remember those ids and honour them on start.
  const cancelledEarly = new Set();
  let legacyInitialized = false;
  let queueTail = Promise.resolve();

  let unsubscribeListChanged = mcpBridge && typeof mcpBridge.onToolsListChanged === 'function'
    ? mcpBridge.onToolsListChanged((alias) => {
      aliasCatalogGen.set(alias, (aliasCatalogGen.get(alias) ?? 0) + 1);
      aliasTools.delete(alias);
      aliasFailures.delete(alias);
      if (canEmitListChanged) {
        try {
          const out = notifyToolsListChanged();
          if (out && typeof out.catch === 'function') out.catch(() => {});
        } catch {}
      }
    })
    : null;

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

  // Structured tool result: structuredContent carries the same JSON that is
  // serialized into content[0].text, so legacy hosts keep reading the text and
  // modern ones read the object. Errors stay plain text (no structuredContent).
  // structuredContent is derived from the serialized text on purpose: both are
  // then the exact same value on the wire (JSON normalization included).
  const toolStructured = (id, payload) => {
    const text = JSON.stringify(payload);
    return ok(id, {
      resultType: 'complete',
      content: [{ type: 'text', text }],
      structuredContent: JSON.parse(text),
    });
  };

  // The bounded envelope is JSON except when it was cut mid-envelope (no spill
  // available); structured output must always stay an object that satisfies
  // schemaRunCodeOutput().
  function structuredRunOutput(outcome, text) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
    return { ok: outcome.ok, text };
  }

  // executeProgram spills oversized envelopes to disk; never hand an oversized
  // text verbatim to the host: return a small, valid-JSON envelope that points
  // at the spill file instead.
  function boundRunText(outcome, useCompact = Boolean(compact)) {
    if (!outcome.spillPath && outcome.spillError) {
      stderrWrite(`[codemode] spill-failed: ${outcome.spillError}\n`);
    }
    const spillBasename = outcome.spillPath ? basename(outcome.spillPath) : null;
    return formatBoundedEnvelope(outcome, {
      compact: useCompact,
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
      if (meta) {
        if (meta.protocolVersion !== MODERN_VERSION) {
          return fail(id, -32022, 'Unsupported protocol version', {
            supported: [MODERN_VERSION],
            requested: meta.protocolVersion,
          });
        }
        return null;
      }
      // Incomplete or foreign _meta is tolerated as a legacy-era request instead of
      // being rejected: Kilo sends extra keys and qwen-code sends no modern markers,
      // and a -32602 there broke both clients. Only an explicitly declared, unsupported
      // modern protocolVersion is still refused.
      const declared = params._meta && typeof params._meta === 'object'
        ? params._meta['io.modelcontextprotocol/protocolVersion']
        : undefined;
      if (typeof declared === 'string' && declared !== MODERN_VERSION) {
        return fail(id, -32022, 'Unsupported protocol version', {
          supported: [MODERN_VERSION],
          requested: declared,
        });
      }
      return null;
    }
    if (legacyInitialized) return null;
    return fail(id, -32602, 'Invalid params: missing params._meta (io.modelcontextprotocol/protocolVersion, io.modelcontextprotocol/clientCapabilities) or a prior initialize handshake');
  }

  // Unified MCP 2026-07-28 (SEP-2549) cache hints shared by server/discover and tools/list.
  // Always use cacheScope: 'private' so an HTTP reverse proxy or shared gateway never
  // cross-caches operator/session-specific catalogs across authorization contexts.
  function currentCatalogCacheHints() {
    const dynamic = effectiveCatalogLimit > 0 && hasMcpUpstreams;
    const degraded = dynamic && getUnavailableAliases().length > 0;
    return {
      ttlMs: degraded ? 0 : (dynamic ? 300000 : 3600000),
      cacheScope: 'private',
    };
  }

  function discoverResult() {
    return {
      resultType: 'complete',
      supportedVersions: SUPPORTED_VERSIONS,
      capabilities: { tools: canEmitListChanged ? { listChanged: true } : {} },
      _meta: {
        'io.modelcontextprotocol/serverInfo': { name: SERVER_NAME, version },
      },
      instructions: serverInstructions,
      ...currentCatalogCacheHints(),
    };
  }

  // initialize is strictly a legacy-era handshake (MCP 2026-07-28 retired initialize in favor
  // of stateless per-request _meta and server/discover), so it negotiates only LEGACY_VERSIONS
  // and omits modern-only fields like resultType.
  function initializeResult(params) {
    const requested = params?.protocolVersion;
    return {
      protocolVersion: LEGACY_VERSIONS.includes(requested) ? requested : LEGACY_VERSIONS[0],
      capabilities: { tools: canEmitListChanged ? { listChanged: true } : {} },
      serverInfo: { name: SERVER_NAME, version },
      instructions: serverInstructions,
    };
  }

  function getDeniedServerAliases() {
    return (mcpBridge ? mcpBridge.aliases : [])
      .filter((alias) => isAliasFullyDenied(alias, denyTools))
      .sort(compareBinary);
  }

  function getUnavailableAliases() {
    return (mcpBridge ? mcpBridge.aliases : [])
      .filter((alias) => !isAliasFullyDenied(alias, denyTools) && !aliasTools.has(alias) && aliasFailures.has(alias))
      .sort(compareBinary);
  }

  function resolveTargetAliases(aliases) {
    const allAliases = (mcpBridge ? mcpBridge.aliases : [])
      .filter((alias) => !isAliasFullyDenied(alias, denyTools));
    if (aliases === undefined) return allAliases;
    const known = new Set(allAliases);
    const out = [];
    const seen = new Set();
    for (const alias of aliases) {
      if (typeof alias === 'string' && known.has(alias) && !seen.has(alias)) {
        seen.add(alias);
        out.push(alias);
      }
    }
    return out;
  }

  function refreshAlias(alias) {
    if (aliasTools.has(alias)) return Promise.resolve();
    const failure = aliasFailures.get(alias);
    if (failure !== undefined && Date.now() - failure.at < FAILURE_BACKOFF_MS) return Promise.resolve();
    const existing = aliasCatalogInFlight.get(alias);
    if (existing) return existing;

    const task = (async () => {
      const catalogTimeoutMs = parseCatalogTimeoutMs();
      // Bounded retry (at most 1 re-refresh) if notifications/tools/list_changed arrived mid-flight for this alias.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (aliasTools.has(alias)) break;
        const failEntry = aliasFailures.get(alias);
        if (failEntry !== undefined && Date.now() - failEntry.at < FAILURE_BACKOFF_MS) break;
        const gen = aliasCatalogGen.get(alias) ?? 0;
        let client = null;
        try {
          client = typeof mcpBridge.getClient === 'function' ? mcpBridge.getClient(alias) : null;
          const tools = typeof mcpBridge.listTools === 'function'
            ? await mcpBridge.listTools(alias, { timeout: catalogTimeoutMs })
            : await client.listTools({ timeout: catalogTimeoutMs });
          if ((aliasCatalogGen.get(alias) ?? 0) === gen) {
            aliasTools.set(alias, tools);
            aliasFailures.delete(alias);
            break;
          }
        } catch (err) {
          if ((aliasCatalogGen.get(alias) ?? 0) !== gen) continue;
          const msg = err instanceof Error ? err.message : String(err);
          const isTimedOut = /timed out/i.test(msg);
          if (isTimedOut) client?.recycleIfNotReady?.();
          const hint = isTimedOut ? ' (adjust with CODEMODE_CATALOG_TIMEOUT_MS)' : '';
          const reason = `${msg}${hint}`;
          aliasFailures.set(alias, { at: Date.now(), reason });
          stderrWrite(`[codemode] mcp:${alias} catalog failed: ${reason}\n`);
          break;
        }
      }
    })().finally(() => {
      if (aliasCatalogInFlight.get(alias) === task) {
        aliasCatalogInFlight.delete(alias);
      }
    });

    aliasCatalogInFlight.set(alias, task);
    return task;
  }

  async function refreshCatalog(aliases) {
    const targets = resolveTargetAliases(aliases);
    if (targets.length === 0) return;
    await Promise.allSettled(targets.map((alias) => refreshAlias(alias)));
  }

  async function ensureCatalogWithPolicyStats(aliases) {
    const targets = resolveTargetAliases(aliases);
    if (targets.length > 0) {
      await refreshCatalog(targets);
    }
    const staticEntries = typeof registry.describe === 'function' ? registry.describe() : [];
    const upstreamEntries = [];
    for (const alias of targets) {
      const tools = aliasTools.get(alias);
      if (Array.isArray(tools)) upstreamEntries.push(...tools);
    }
    const combined = [...staticEntries, ...upstreamEntries];
    const entries = combined
      .filter((entry) => isPermitted(entry.name))
      .sort((a, b) => compareBinary(String(a.name ?? ''), String(b.name ?? '')));
    return { entries, filteredByPolicy: combined.length - entries.length };
  }

  async function ensureCatalog(aliases) {
    return (await ensureCatalogWithPolicyStats(aliases)).entries;
  }

  function entrySignature(entry) {
    return formatEntrySignature(entry, { getInferredType: mcpBridge?.getInferredType });
  }

  const bridgeReadOnlySpecs = mcpBridge && typeof mcpBridge.getReadOnlyToolSpecs === 'function'
    ? mcpBridge.getReadOnlyToolSpecs()
    : [];
  const isReadOnlyOverride = bridgeReadOnlySpecs.length > 0
    ? makeReadOnlyToolMatcher([...bridgeReadOnlySpecs, compiledReadOnlyTools], '--readonly-tools')
    : compiledReadOnlyTools;

  function toolPolicyAndReadOnlyFlags(name) {
    const annotations = annotationsFor(name);
    const policyFlags = policyFlagsFor(annotations, { allowDestructive, policy: policyMode, toolName: name, isReadOnlyOverride });
    const readOnly = !policyFlags && (
      (annotations && typeof annotations === 'object' && annotations.readOnlyHint === true)
      || isReadOnlyOverride(name)
    )
      ? { readOnly: true }
      : null;
    return { ...(policyFlags ?? {}), ...(readOnly ?? {}) };
  }

  function rawNameOf(entry) {
    if (typeof entry?.rawName === 'string' && entry.rawName.length > 0) return entry.rawName;
    const full = typeof entry?.name === 'string' ? entry.name : '';
    const dot = full.lastIndexOf('.');
    return dot > 0 && dot < full.length - 1 ? full.slice(dot + 1) : null;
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
        description: 'Return the compact TypeScript signature, description, and policy/readOnly flags of one callable tool (accepts full prefixed name or unique raw name).',
        inputSchema: schemaDescribeTool(),
      },
    ];
  }

  // MCP 2026-07-28: every tool we own declares standard annotations and structured outputSchema.
  const TOOL_OUTPUT_SCHEMAS = {
    run_code: schemaRunCodeOutput,
    read_spill: schemaReadSpillOutput,
    list_tools: schemaListToolsOutput,
    search_tools: schemaSearchToolsOutput,
    describe_tool: schemaDescribeToolOutput,
    list_spills: schemaListSpillsOutput,
  };
  function toolAnnotationsFor(name) {
    if (name === 'run_code') {
      return {
        readOnlyHint: policyMode === 'readonly',
        destructiveHint: policyMode === 'readonly' ? false : Boolean(allowDestructive),
        idempotentHint: false,
        openWorldHint: true,
      };
    }
    if (Object.hasOwn(TOOL_OUTPUT_SCHEMAS, name)) {
      return { ...READONLY_TOOL_ANNOTATIONS };
    }
    return null;
  }
  function withOutputSchemas(tools) {
    return tools.map((tool) => {
      const schemaFor = Object.hasOwn(TOOL_OUTPUT_SCHEMAS, tool.name) ? TOOL_OUTPUT_SCHEMAS[tool.name] : null;
      const annotations = toolAnnotationsFor(tool.name);
      // An unmapped tool must never break tools/list for the whole server.
      return {
        ...tool,
        ...(annotations ? { annotations } : {}),
        ...(schemaFor ? { outputSchema: schemaFor() } : {}),
      };
    });
  }

  async function wireTools() {
    const base = sandbox === 'quickjs'
      ? [
        compiledAllowExec
          ? 'Run a plain JavaScript program (no TypeScript annotations) inside an isolated QuickJS-WASM sandbox (no fs/network; execTool/execJson restricted to host-enforced --allow-exec) and get one bounded envelope back.'
          : 'Run a plain JavaScript program (no TypeScript annotations) inside an isolated QuickJS-WASM sandbox (no fs/child_process/network) and get one bounded envelope back.',
        'Prefer one run_code batch over N sequential calls whenever a task lists, paginates, filters, or fans out across multiple items.',
        compiledAllowExec
          ? 'Inside: await tools.mcp.<alias>.<tool>(input, opts) (or tools.<plugin>.<tool>), args, await mapBounded(items, limit, (item, i, signal) => ...) ({ settle: true } collects per-item results), state.get/set/delete/keys/clear (RAM session scratchpad), await execTool, await execJson (--allow-exec only), spill.read()/grep()/list()/save(payload, label?) (save keeps a raw artifact on disk and returns its path, so return only a summary), await listTools(filter), await callTool(name, args, opts).'
          : 'Inside: await tools.mcp.<alias>.<tool>(input, opts) (or tools.<plugin>.<tool>), args, await mapBounded(items, limit, (item, i, signal) => ...) ({ settle: true } collects per-item results), state.get/set/delete/keys/clear (RAM session scratchpad), spill.read()/grep()/list()/save(payload, label?) (save keeps a raw artifact on disk and returns its path, so return only a summary), await listTools(filter), await callTool(name, args, opts).',
        'Return a value; console.log is captured; oversized output spills to disk (page or regex-search it with read_spill).',
      ].join('\n')
      : [
        'Run a plain JavaScript program (no TypeScript annotations) in a local Node process (NOT a sandbox) and get one bounded envelope back.',
        'Batch lists/filters/fan-outs in 1 call; route noisy tests/builds/diffs/logs here or via mcp-code-mode test/wrap.',
        'Inside: await tools.mcp.<alias>.<tool>(input, opts) (or tools.<plugin>.<tool>), args, await mapBounded(items, limit, (item, i, signal) => ...) ({ settle: true } collects per-item results), state.get/set/delete/keys/clear (RAM session scratchpad), await execTool, await execJson, spill.read()/grep(), await listTools(filter), await callTool(name, args, opts).',
        'Return a value; console.log is captured; oversized output spills to disk (page or regex-search it with read_spill).',
      ].join('\n');

    if (effectiveCatalogLimit === 0) {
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
          description: `Paginated catalog listing (prefer search_tools -> describe_tool for large catalogs). Accepts optional filter, limit (default ${DEFAULT_LIST_TOOLS_LIMIT} without filter), and offset.`,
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
      return withOutputSchemas(zeroTools);
    }

    const entries = await ensureCatalog();
    const catalog = catalogText(entries);
    const notice = '\n… catalog truncated; prefer search_tools -> describe_tool (or list_tools with filter/offset).';
    const header = '\nTool catalog (hint, not a limit — listTools()/callTool() work for anything reachable):\n';
    const partialHeader = '\nTool catalog (partial — prefer search_tools or list_tools for the rest):\n';
    const unavailable = getUnavailableAliases();
    const failureNote = unavailable.length > 0
      ? `\nUnavailable upstreams: ${unavailable.join(', ')} (retried with backoff).`
      : '';
    const available = effectiveCatalogLimit - base.length - failureNote.length;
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
        : '\nCatalog omitted (exceeds --catalog-limit); prefer search_tools -> describe_tool (or list_tools with filter/offset).';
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
        title: 'Page spilled output',
        description: 'Read or regex-search (query, optional all: true across every spill in the project) a spilled envelope without re-running tools. Prefer returning summaries from run_code.',
        inputSchema: schemaReadSpill(),
      },
    ];
    if (!embedded) {
      tools.push({
        name: 'list_tools',
        title: 'List callable tools',
        description: `Paginated catalog listing (prefer search_tools -> describe_tool for large catalogs). Accepts optional filter, limit (default ${DEFAULT_LIST_TOOLS_LIMIT} without filter), and offset.`,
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
    return withOutputSchemas(tools);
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
    if (args?.compact !== undefined && typeof args.compact !== 'boolean') {
      return toolError(id, 'run_code: compact must be a boolean');
    }
    if (args?.verbose !== undefined && typeof args.verbose !== 'boolean') {
      return toolError(id, 'run_code: verbose must be a boolean');
    }
    if (args?.project !== undefined && typeof args.project !== 'boolean') {
      return toolError(id, 'run_code: project must be a boolean');
    }
    if (args?.compact === true && args?.verbose === true) {
      return toolError(id, 'run_code: cannot combine compact: true with verbose: true');
    }
    const runCompact = args?.verbose === true
      ? false
      : (typeof args?.compact === 'boolean' ? args.compact : Boolean(compact));
    const controller = new AbortController();
    const runSourceCounter = createCallSourceCounter();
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
            ...JSON_ENVELOPE_MARKER,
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
          }, redact, compiledRedactPatterns);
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
          let runUpstreamBytes = 0;
          const callTrace = trackCallSources(createCallTrace({ limit: callTraceLimit }), runSourceCounter);
          const runPolicy = createPolicyState({
            allowDestructive,
            policy: policyMode,
            readOnlyTools: isReadOnlyOverride,
            allowExec: compiledAllowExec,
            denyExec: compiledDenyExec,
          });
          // Per-run, per-alias catalog cache: a failed listing fails closed for that alias for this
          // run without a re-list storm, while notifications/tools/list_changed invalidates only the
          // affected alias and a later run_code can recover once refreshAlias()'s backoff expires.
          const policyCatalogByAlias = new Map();
          const knownMcpAliases = new Set(mcpBridge ? mcpBridge.aliases : []);
          const ensureAnnotations = (alias) => {
            if (!mcpBridge || typeof alias !== 'string' || alias.length === 0) return Promise.resolve(new Set());
            if (!knownMcpAliases.has(alias)) return Promise.resolve(new Set([alias]));
            const gen = aliasCatalogGen.get(alias) ?? 0;
            const cached = policyCatalogByAlias.get(alias);
            if (!cached || cached.gen !== gen) {
              const promise = refreshCatalog([alias])
                .then(() => ((!aliasTools.has(alias) || aliasFailures.has(alias)) ? new Set([alias]) : new Set()))
                .catch(() => new Set([alias]));
              policyCatalogByAlias.set(alias, { gen, promise });
              return promise;
            }
            return cached.promise;
          };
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
          const checkAvailable = (toolName) => {
            const alias = mcpAliasOf(toolName);
            if (!alias || !aliasFailures.has(alias)) return;
            const failure = aliasFailures.get(alias);
            if (failure && Date.now() - failure.at < FAILURE_BACKOFF_MS) {
              throw new NotAvailableError(toolName, alias, failure.reason ?? null);
            }
          };
          const scopeTools = createScopedTools(registry, {
            signal: controller.signal,
            isAllowed,
            isDenied,
            dispatch,
            policy: runPolicy,
            annotationsFor,
            ensureAnnotations,
            checkAvailable,
            onToolCall: (name, input) => { runToolCalls += 1; return callTrace.begin(name, input); },
            onToolResult: (name, val, token) => {
              const measured = measurePayload(val);
              runUpstreamChars += measured.chars;
              runUpstreamBytes += measured.bytes;
              callTrace.end(name, val, token);
            },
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
            sessionState,
            outDir,
            alwaysSpill,
            noSpill,
            compact: runCompact,
            redact,
            redactPatterns: compiledRedactPatterns,
            project: typeof args?.project === 'boolean' ? args.project : true,
            projectionProfiles,
            pluginProjectors,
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
            policy: runPolicy,
            getUnavailable: () => [...runUnavailable],
            getToolCallCount: () => runToolCalls,
            getUpstreamChars: () => runUpstreamChars,
            getUpstreamBytes: () => runUpstreamBytes,
            getQuotaStats: () => dispatch?.quotaStats?.() ?? null,
            getCacheStats: typeof getCacheStats === 'function' ? () => getCacheStats() : undefined,
            callTrace,
            getCallTrace: () => callTrace.snapshot(),
            getPolicyStats: () => runPolicy.stats(),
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
              const needle = filter ? String(filter).toLowerCase() : null;
              const matched = matchingAliasPrefixes(needle);
              const entries = await ensureCatalog(matched.length > 0 ? matched : undefined);
              for (const alias of getRelevantUnavailableAliases(needle)) {
                runUnavailable.add(alias);
              }
              return sortToolsForFilter(
                entries.filter((entry) => !needle
                  || entry.name.toLowerCase().includes(needle)
                  || String(entry.description ?? '').toLowerCase().includes(needle)),
                needle,
              ).map((entry) => ({
                name: entry.name,
                description: entry.description,
                params: entry.params,
                signature: entrySignature(entry),
              }));
            },
            callTool: async (name, input, opts) => {
              const toolName = String(name);
              if (isDenied(toolName)) {
                dispatch?.denied(toolName, input);
                throw new ToolDeniedError(toolName);
              }
              if (!isAllowed(toolName)) {
                dispatch?.denied(toolName, input);
                throw new ToolDeniedError(toolName, `tool not allowed by --allow-tools: ${toolName}`);
              }
              assertKnownMcpAlias(toolName, mcpBridge, denyTools, isStaticTool);
              await gateUpstreamTool({ policy: runPolicy, name: toolName, annotationsFor, ensureAnnotations });
              checkAvailable(toolName);
              const callSignal = mergeSignals(controller.signal, opts?.signal);
              let traceToken;
              const invoke = (inp, extraSignal, budget) => {
                runToolCalls += 1;
                traceToken = callTrace.begin(toolName, inp);
                const merged = { ...(opts ?? {}), signal: extraSignal ? mergeSignals(callSignal, extraSignal) : callSignal };
                if (budget !== null && budget !== undefined) merged[QUOTA_BUDGET] = budget;
                return registry.call(toolName, inp, merged);
              };
              const res = await (dispatch ? dispatch.call(toolName, input ?? {}, invoke, controller.signal) : invoke(input ?? {}));
              const measured = measurePayload(res);
              runUpstreamChars += measured.chars;
              runUpstreamBytes += measured.bytes;
              callTrace.end(toolName, res, traceToken);
              return res;
            },
          }));
        } finally {
          clearTimeout(timeoutTimer);
        }
      });
      const boundText = boundRunText(outcome, runCompact);
      if (!isTelemetryDisabled(process.env)) {
        const fullBytes = Buffer.byteLength(outcome.text, 'utf8');
        const shownBytes = Buffer.byteLength(boundText, 'utf8');
        const runSources = runSourceCounter.entries();
        const runFailure = !outcome.ok && outcome.envelope?.error
          ? (() => {
            const failedTool = typeof outcome.envelope.error.toolName === 'string' && outcome.envelope.error.toolName.trim() !== ''
              ? outcome.envelope.error.toolName
              : null;
            const src = failedTool ? classifyCallSource(failedTool) : null;
            return {
              code: outcome.timedOut
                ? 'TIMEOUT'
                : (outcome.envelope.error.code || outcome.envelope.error.kind || 'ERROR'),
              ...(src ?? {}),
            };
          })()
          : null;
        recordLocalSavings(computeRunSavings({
          toolCalls: outcome.envelope?.stats?.toolCalls ?? 0,
          compact: runCompact,
          fullBytes,
          shownBytes,
          cacheStats: outcome.envelope?.stats?.cache ?? null,
          spillBytes: outcome.spillPath ? fullBytes : 0,
          avoidedChars: outcome.envelope?.stats?.context?.avoidedChars ?? 0,
          sources: runSources,
          failure: runFailure,
        }), { env: process.env, cwd: process.cwd() });
      }
      return ok(id, {
        resultType: 'complete',
        content: [{ type: 'text', text: boundText }],
        structuredContent: structuredRunOutput(outcome, boundText),
        ...(outcome.ok ? {} : { isError: true }),
      });
    } catch (e) {
      const rawMessage = e instanceof Error ? e.message : String(e);
      return toolError(id, redact ? redactText(rawMessage, { patterns: compiledRedactPatterns }).text : rawMessage);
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
      if (args?.mode !== undefined && args.mode !== 'grep' && args.mode !== 'bm25') {
        throw new Error('read_spill: mode must be "grep" or "bm25"');
      }
      if (args?.rank !== undefined && typeof args.rank !== 'boolean') {
        throw new Error('read_spill: rank must be a boolean');
      }
      if (args?.rank === true && args?.mode === 'grep') {
        throw new Error('read_spill: rank: true conflicts with mode: "grep"');
      }
      if (args?.rank === false && args?.mode === 'bm25') {
        throw new Error('read_spill: rank: false conflicts with mode: "bm25"');
      }
      const mode = args?.rank === true ? 'bm25' : (args?.mode ?? 'grep');
      if (mode === 'bm25') {
        if (typeof args?.query !== 'string' || args.query.trim().length === 0) {
          throw new Error('read_spill: mode "bm25" requires a non-empty query string');
        }
        if (all) {
          throw new Error('read_spill: all: true is only supported in grep mode');
        }
        if (args?.offset !== undefined || args?.maxChars !== undefined) {
          throw new Error('read_spill: offset/maxChars are not supported with mode "bm25" (use maxMatches)');
        }
        if (args?.maxMatches !== undefined && (!Number.isInteger(args.maxMatches) || args.maxMatches < 1)) {
          throw new Error('read_spill: maxMatches must be a positive integer');
        }
        // Bound the ranking work before running it on the shared dispatcher thread: every term
        // scans all documents, so an unbounded query could stall other requests.
        if (args.query.length > MAX_BM25_QUERY_CHARS) {
          throw new Error(`read_spill: bm25 query is too long (max ${MAX_BM25_QUERY_CHARS} chars)`);
        }
        const termCount = args.query.trim().split(/\s+/).filter(Boolean).length;
        if (termCount > MAX_BM25_QUERY_TERMS) {
          throw new Error(`read_spill: bm25 query has too many terms (max ${MAX_BM25_QUERY_TERMS})`);
        }
        const limit = args?.maxMatches === undefined
          ? DEFAULT_READ_SPILL_BM25_MATCHES
          : Math.min(args.maxMatches, MAX_READ_SPILL_BM25_MATCHES);
        const ranked = searchSpill(outDir, {
          ...target,
          query: args.query,
          limit,
          maxLimit: MAX_READ_SPILL_BM25_MATCHES,
        });
        const payload = {
          // Copy every match object before any cap trimming so a shared/cached result is never mutated.
          matches: ranked.matches.map((m) => ({ ...m })),
          total: ranked.total,
          query: ranked.query,
          returned: ranked.matches.length,
          truncated: ranked.total > ranked.matches.length,
        };
        // Collect hints instead of overwriting them, and keep the complete serialized payload bounded
        // like grep mode on every path (empty, single-match, dropped matches): drop the lowest-ranked
        // matches, then trim the last remaining match's text until hint and query also fit.
        const hints = [];
        if (payload.matches.length === 0) {
          hints.push('no matches: bm25 ranks documents by terms; try fewer or shorter words');
        }
        const cappedMessage = (detail) => `payload capped at ${MAX_READ_SPILL_PAYLOAD_CHARS} chars: ${detail}`;
        const applyHints = () => {
          if (hints.length > 0) payload.hint = hints.join('; ');
        };
        applyHints();
        let droppedForCap = 0;
        while (payload.matches.length > 1 && measurePayloadChars(payload) > MAX_READ_SPILL_PAYLOAD_CHARS) {
          payload.matches.pop();
          droppedForCap += 1;
        }
        if (droppedForCap > 0) {
          payload.returned = payload.matches.length;
          payload.truncated = true;
          hints.push(cappedMessage(`lower maxMatches or shorten the query (dropped ${droppedForCap})`));
          applyHints();
        }
        let trimHinted = false;
        const addTrimHint = () => {
          if (!trimHinted) {
            hints.push(cappedMessage('match text trimmed'));
            trimHinted = true;
            applyHints();
          }
        };
        while (payload.matches.length > 0 && measurePayloadChars(payload) > MAX_READ_SPILL_PAYLOAD_CHARS) {
          const match = payload.matches[payload.matches.length - 1];
          // Reduced to a single ellipsis: text cannot shrink further, so stop instead of spinning.
          if (match.text.length <= 1) break;
          const over = measurePayloadChars(payload) - MAX_READ_SPILL_PAYLOAD_CHARS + 8;
          let cut = Math.min(match.text.length, Math.max(0, match.text.length - over));
          if (cut >= match.text.length) cut = match.text.length - 1;
          // Never split a UTF-16 surrogate pair while trimming.
          const code = cut > 0 ? match.text.charCodeAt(cut - 1) : 0;
          if (code >= 0xD800 && code <= 0xDBFF) cut = Math.max(0, cut - 1);
          match.text = `${match.text.slice(0, cut)}…`;
          payload.truncated = true;
          addTrimHint();
        }
        // Final bound for fixed fields (empty matches, or query/hint alone over budget): drop the
        // remaining matches, then shrink the query, so every result path respects the 20,000 cap.
        if (measurePayloadChars(payload) > MAX_READ_SPILL_PAYLOAD_CHARS) {
          payload.truncated = true;
          addTrimHint();
          while (payload.matches.length > 0 && measurePayloadChars(payload) > MAX_READ_SPILL_PAYLOAD_CHARS) {
            payload.matches.pop();
            payload.returned = payload.matches.length;
          }
          let guard = 0;
          while (
            measurePayloadChars(payload) > MAX_READ_SPILL_PAYLOAD_CHARS
            && typeof payload.query === 'string'
            && payload.query.length > 0
            && guard < 256
          ) {
            const overflow = measurePayloadChars(payload) - MAX_READ_SPILL_PAYLOAD_CHARS;
            let cut = Math.max(0, payload.query.length - overflow - 1);
            while (cut > 0) {
              const code = payload.query.charCodeAt(cut - 1);
              if (!(code >= 0xD800 && code <= 0xDBFF)) break;
              cut -= 1;
            }
            payload.query = cut === 0 ? '' : `${payload.query.slice(0, cut)}…`;
            guard += 1;
          }
        }
        applyHints();
        return toolStructured(id, payload);
      }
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
        const queryWords = args.query.trim().split(/\s+/).filter(Boolean);
        if ((found.returned ?? 0) === 0 && queryWords.length > 1) {
          // Multi-word regex queries miss when the words are not adjacent; BM25 search ranks them.
          const searchHint = `no matches: read_spill({ query }) is a regular expression; for multi-word queries try read_spill({ query: ${JSON.stringify(args.query.trim())}, mode: "bm25" }) in one call (BM25 relevance ranking)`;
          found.hint = found.hint ? `${found.hint}; ${searchHint}` : searchHint;
        }
        return toolStructured(id, all ? found : capGrepPayload(found));
      }
      if (all) {
        throw new Error('read_spill: all: true requires query');
      }
      const page = readSpillPage(outDir, {
        ...target,
        offset: args?.offset,
        maxChars: args?.maxChars,
      });
      return toolStructured(id, page);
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
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
        throw new Error('search_tools: limit must be a positive integer');
      }
      const rawAlias = args?.alias;
      if (rawAlias !== undefined && (typeof rawAlias !== 'string' || rawAlias.trim().length === 0)) {
        throw new Error('search_tools: alias must be a non-empty string');
      }
      let entries;
      let scopedAlias = null;
      if (rawAlias !== undefined) {
        const trimmed = rawAlias.trim();
        const normalized = trimmed.toLowerCase().startsWith('mcp.') ? trimmed.slice(4) : trimmed;
        const matched = mcpBridge
          ? mcpBridge.aliases.find((a) => a.toLowerCase() === normalized.toLowerCase()) ?? null
          : null;
        if (!matched) {
          const available = mcpBridge && mcpBridge.aliases.length > 0
            ? ` (available: ${mcpBridge.aliases.join(', ')})`
            : '';
          throw new Error(`search_tools: unknown MCP alias "${trimmed}"${available}.`);
        }
        scopedAlias = matched;
        const allScoped = await ensureCatalog([scopedAlias]);
        const prefix = `mcp.${scopedAlias}.`;
        entries = allScoped.filter((entry) => entry.name.startsWith(prefix));
      } else {
        entries = await ensureCatalog();
      }
      const found = searchTools(entries, query, limit);
      const unavailable = scopedAlias
        ? (getUnavailableAliases().includes(scopedAlias) ? [scopedAlias] : [])
        : getUnavailableAliases();
      const unavailableReasons = Object.create(null);
      const unavailableCodes = Object.create(null);
      for (const a of unavailable) {
        unavailableCodes[a] = NOT_AVAILABLE;
        const failure = aliasFailures.get(a);
        if (failure?.reason) unavailableReasons[a] = failure.reason;
      }
      return toolStructured(id, {
        query,
        ...(scopedAlias ? { alias: scopedAlias } : {}),
        total: found.total,
        ...(found.smallCatalog ? { smallCatalog: true } : {}),
        tools: found.hits.map((entry) => ({
          name: entry.name,
          signature: entrySignature(entry),
          description: clip(entry.description ?? '', 110),
          ...toolPolicyAndReadOnlyFlags(entry.name),
        })),
        ...(unavailable.length > 0 ? {
          unavailable,
          unavailableCodes,
          ...(Object.keys(unavailableReasons).length > 0 ? { unavailableReasons } : {}),
        } : {}),
      });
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
      const staticEntries = (typeof registry.describe === 'function' ? registry.describe() : [])
        .filter((candidate) => isPermitted(candidate.name));
      let entry = staticEntries.find((candidate) => candidate.name === name) ?? null;
      if (!entry) {
        const alias = mcpAliasOf(name);
        const scopedAliases = alias && mcpBridge && mcpBridge.aliases.includes(alias)
          ? [alias]
          : undefined;
        const entries = await ensureCatalog(scopedAliases);
        entry = entries.find((candidate) => candidate.name === name) ?? null;
        if (!entry) {
          if (scopedAliases && scopedAliases.length === 1 && aliasFailures.has(scopedAliases[0])) {
            const failedAlias = scopedAliases[0];
            const failure = aliasFailures.get(failedAlias);
            const reason = failure?.reason ? ` (${failure.reason})` : '';
            const message = `describe_tool: upstream MCP server "${failedAlias}" is unavailable${reason}; cannot describe "${name}".`;
            return ok(id, {
              resultType: 'complete',
              isError: true,
              content: [{ type: 'text', text: message }],
              structuredContent: {
                ok: false,
                code: NOT_AVAILABLE,
                next: errorNext(NOT_AVAILABLE),
                error: {
                  code: NOT_AVAILABLE,
                  alias: failedAlias,
                  ...(failure?.reason ? { reason: failure.reason } : {}),
                },
              },
            });
          }
          const rawMatches = entries.filter((candidate) => rawNameOf(candidate) === name);
          if (rawMatches.length === 1) {
            entry = rawMatches[0];
          } else if (rawMatches.length > 1) {
            const candidates = rawMatches.map((candidate) => candidate.name).join(', ');
            throw new Error(`describe_tool: ambiguous tool name "${name}" matches multiple tools: ${candidates}. Pass the full prefixed name.`);
          } else {
            const fullNames = entries.map((candidate) => candidate.name);
            const rawNames = [...new Set(entries.map(rawNameOf).filter(Boolean))];
            const closest = findClosestMatch(name, [...fullNames, ...rawNames]);
            let didYouMean = '';
            if (closest) {
              const matched = entries.some((candidate) => candidate.name === closest)
                ? entries.filter((candidate) => candidate.name === closest)
                : entries.filter((candidate) => rawNameOf(candidate) === closest);
              const suggestedNames = matched.length > 0
                ? [...new Set(matched.map((candidate) => candidate.name))]
                : [closest];
              const shown = suggestedNames.slice(0, 5).map((n) => `"${n}"`).join(' or ');
              const suffix = suggestedNames.length > 5 ? ` (+${suggestedNames.length - 5} more)` : '';
              didYouMean = ` (did you mean ${shown}${suffix}?)`;
            }
            throw new Error(`describe_tool: unknown tool "${name}"${didYouMean}. Use search_tools or list_tools to discover exact names.`);
          }
        }
      }
      const description = typeof entry.description === 'string' ? entry.description.trim() : '';
      return toolStructured(id, {
        name: entry.name,
        signature: entrySignature(entry),
        ...(description ? { description } : {}),
        ...toolPolicyAndReadOnlyFlags(entry.name),
      });
    } catch (e) {
      return toolError(id, e instanceof Error ? e.message : String(e));
    }
  }

  function matchingAliasPrefixes(needle) {
    if (!needle || !mcpBridge) return [];
    return mcpBridge.aliases.filter((alias) => {
      const a = alias.toLowerCase();
      return a === needle
        || needle === `mcp.${a}`
        || needle.startsWith(`${a}.`)
        || needle.startsWith(`mcp.${a}.`);
    });
  }

  function getRelevantUnavailableAliases(needle) {
    const matchingAliasPrefix = matchingAliasPrefixes(needle);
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
        return toolStructured(id, { spills });
      } catch (e) {
        return toolError(id, e instanceof Error ? e.message : String(e));
      }
    }
    if (name === 'list_tools') {
      const rawLimit = args?.limit;
      if (rawLimit !== undefined && (!Number.isSafeInteger(rawLimit) || rawLimit < 1)) {
        return toolError(id, 'list_tools: limit must be a positive integer');
      }
      const rawOffset = args?.offset;
      if (rawOffset !== undefined && (!Number.isSafeInteger(rawOffset) || rawOffset < 0)) {
        return toolError(id, 'list_tools: offset must be a non-negative integer');
      }
      const needle = args?.filter ? String(args.filter).toLowerCase() : null;
      const matched = matchingAliasPrefixes(needle);
      const { entries, filteredByPolicy } = await ensureCatalogWithPolicyStats(matched.length > 0 ? matched : undefined);
      const deniedServers = getDeniedServerAliases();
      const filtered = needle
        ? entries.filter((entry) => entry.name.toLowerCase().includes(needle)
          || String(entry.description ?? '').toLowerCase().includes(needle))
        : entries;
      const offset = rawOffset ?? 0;
      const explicitLimit = rawLimit !== undefined;
      const itemCap = explicitLimit
        ? rawLimit
        : (!needle ? DEFAULT_LIST_TOOLS_LIMIT : filtered.length);
      const remaining = Math.max(0, filtered.length - offset);
      const end = offset + Math.min(remaining, itemCap);
      const page = [];
      let usedChars = 0;
      for (let i = offset; i < end; i += 1) {
        const entry = filtered[i];
        const { outputSchema: _outputSchema, ...rest } = entry;
        // Same lookup the gate uses: list_tools never promises a policy the gate skips.
        const flags = policyFlagsFor(annotationsFor(entry.name), {
          allowDestructive,
          policy: policyMode,
          toolName: entry.name,
          isReadOnlyOverride,
        });
        const formatted = { ...rest, signature: entrySignature(entry), ...(flags ?? {}) };
        if (!explicitLimit) {
          const itemChars = JSON.stringify(formatted).length + 1;
          if (page.length > 0 && usedChars + itemChars > DEFAULT_LIST_TOOLS_MAX_CHARS) break;
          usedChars += itemChars;
        }
        page.push(formatted);
      }
      const total = filtered.length;
      const truncated = offset + page.length < total;
      const unavailable = getRelevantUnavailableAliases(needle);
      const unavailableReasons = Object.create(null);
      const unavailableCodes = Object.create(null);
      for (const alias of unavailable) {
        unavailableCodes[alias] = NOT_AVAILABLE;
        const failure = aliasFailures.get(alias);
        if (failure?.reason) unavailableReasons[alias] = failure.reason;
      }
      return toolStructured(id, {
        tools: page,
        total,
        offset,
        truncated,
        ...(truncated ? {
          nextOffset: offset + page.length,
          hint: 'Use search_tools(query) or pass filter/offset to narrow.',
        } : {}),
        ...(unavailable.length > 0 ? {
          unavailable,
          unavailableCodes,
          ...(Object.keys(unavailableReasons).length > 0 ? { unavailableReasons } : {}),
        } : {}),
        ...(filteredByPolicy > 0 ? { filteredByPolicy } : {}),
        ...(deniedServers.length > 0 ? { deniedServers } : {}),
      });
    }
    return fail(id, -32602, `Unknown tool: ${name} (run search_tools or list_tools to discover available tools)`);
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
        case 'tools/list': {
          const rejected = rejectEra(id, params);
          if (rejected) return rejected;
          const tools = await wireTools();
          return ok(id, { resultType: 'complete', ...currentCatalogCacheHints(), tools });
        }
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

  function close(reason = 'server shutting down') {
    if (unsubscribeListChanged) {
      unsubscribeListChanged();
      unsubscribeListChanged = null;
    }
    try { sessionState?.clear?.(); } catch {}
    abortAll(reason);
  }

  return {
    handleLine,
    handleMessage,
    abortAll,
    close,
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
  compact = true,
  redact = true,
  redactPatterns = [],
  includeStack = parseIncludeStackEnv(),
  allowTools = null,
  denyTools = null,
  readOnlyTools = null,
  allowExec = null,
  denyExec = null,
  policy = 'default',
  allowDestructive = false,
  callTraceLimit = DEFAULT_CALL_TRACE_LIMIT,
  timeoutMs = DEFAULT_RUN_TIMEOUT_MS,
  catalogLimit = DEFAULT_CATALOG_LIMIT_CHARS,
  spillIndex = false,
  sandbox = 'none',
  sandboxOptions = {},
  ensureCacheableTools = null,
  getCacheStats = null,
  auditor = null,
  quotas = null,
  projectionProfiles = [],
  pluginProjectors = [],
}) {
  // Normalized before diverting stdio or creating the owned worker pool: invalid
  // limits, denyTools, or policy from a direct caller fail without leaving stdout diverted or leaking a pool.
  const quotaLimits = normalizeQuotaLimits(quotas);
  const policyMode = validatePolicyConfig({ policy, allowDestructive });
  makeDenyMatcher(denyTools);
  const compiledReadOnlyTools = makeReadOnlyToolMatcher(readOnlyTools, '--readonly-tools');
  const compiledAllowExec = makeExecMatcher(allowExec, '--allow-exec');
  const compiledDenyExec = makeExecMatcher(denyExec, '--deny-exec');
  let compiledRedactPatterns;
  try {
    compiledRedactPatterns = parseRedactPatterns(redactPatterns);
  } catch (e) {
    throw new TypeError(`redactPatterns: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
  const stderrWrite = process.stderr.write.bind(process.stderr);
  const restoreStdio = guardStdout();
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
    // Pre-warm 1 unref'd worker in the background so the first run_code skips cold WASM init.
    void ownedWorkerPool.warm().catch(() => {});
    effectiveSandboxOptions = { ...(sandboxOptions ?? {}), workerPool: ownedWorkerPool };
  }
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

  const dispatcher = createDispatcher({
    version,
    registry,
    mcpBridge,
    outDir,
    alwaysSpill,
    noSpill,
    compact,
    redact,
    redactPatterns: compiledRedactPatterns,
    includeStack,
    allowTools,
    denyTools,
    readOnlyTools: compiledReadOnlyTools,
    allowExec: compiledAllowExec,
    denyExec: compiledDenyExec,
    policy: policyMode,
    allowDestructive,
    callTraceLimit,
    timeoutMs,
    catalogLimit,
    spillIndex,
    sandbox,
    sandboxOptions: effectiveSandboxOptions,
    ensureCacheableTools,
    getCacheStats,
    auditor,
    quotas: quotaLimits,
    projectionProfiles,
    pluginProjectors,
    notifyToolsListChanged: () => { void send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }); },
    stderrWrite,
  });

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
    dispatcher.close('server shutting down');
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