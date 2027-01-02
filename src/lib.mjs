// Embeddable library API (M6, see odd/tasks/sprint-3-final.md S3).
//
// `runProgram` runs one code-mode program in-process and returns the envelope the
// CLI would have printed, without writing to stdout or stderr. Stability is
// documented in docs/lib.md: the signature and the envelope fields are the stable
// surface; everything else is experimental.
import { readFileSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';

import {
  AUDIT_SCHEMA_VERSION,
  AUDIT_VERIFY_CODES,
  computeAuditKeyId,
  computeReceiptMac,
  createAuditor,
  createRunDispatch,
  verifyAuditContent,
  verifyAuditLog,
} from './audit.mjs';
export {
  AUDIT_SCHEMA_VERSION,
  AUDIT_VERIFY_CODES,
  computeAuditKeyId,
  computeReceiptMac,
  verifyAuditContent,
  verifyAuditLog,
};
export {
  DAEMON_CODES,
  DAEMON_DEFAULT_IDLE_MS,
  DAEMON_MAX_OUTPUT_BYTES,
  DAEMON_MAX_QUEUE,
  DAEMON_MAX_REQUEST_BYTES,
  DAEMON_PROTOCOL_VERSION,
  DAEMON_SOCKET_ENV,
} from './daemon.mjs';
import {
  COMPLIANCE_CODES,
  COMPLIANCE_PROFILES,
  COMPLIANCE_PROFILE_NAMES,
  ComplianceError,
  applyComplianceProfile,
  evaluateAuditCompliance,
  listComplianceProfiles,
  resolveComplianceProfile,
} from './compliance.mjs';
export {
  COMPLIANCE_CODES,
  COMPLIANCE_PROFILES,
  COMPLIANCE_PROFILE_NAMES,
  ComplianceError,
  applyComplianceProfile,
  evaluateAuditCompliance,
  listComplianceProfiles,
  resolveComplianceProfile,
};
import { createCallCache } from './cache.mjs';
import { mergeSignals } from './core.mjs';
import { loadDeclarativePacks } from './pack-loader.mjs';
import { parseRedactPatterns, redactDeep } from './redact.mjs';
export {
  isAriaSnapshot,
  projectAriaSnapshot,
  projectDeclarativeProfile,
  projectEnvelopeResult,
  projectPayload,
  projectResponse,
} from './project.mjs';
import {
  createSpillHelper,
  executeProgram,
  ExecutionTimeoutError,
  formatBoundedEnvelope,
  measurePayload,
  measurePayloadChars,
  parseMaxChars,
  resolveOutDirConfig,
} from './executor.mjs';
import { createMcpBridge, loadMcpConfig, validateMcpAlias } from './mcp-client.mjs';
import { parseCatalogTimeoutMs } from './mcp-server.mjs';
import { QUOTA_BUDGET, normalizeQuotaLimits } from './quota.mjs';
import { parseSandboxMode, SandboxConfigError } from './sandbox/index.mjs';
import { BUILTIN_PLUGIN_NAMES, CACHEABLE_TOOLS_SYM, createRegistry, createScopedTools, isAliasFullyDenied, makeAllowMatcher, makeDenyMatcher, ToolCallError, ToolDeniedError } from './tools.mjs';
import { collectPluginProjectors, collectRequestedPluginDirs, loadExternalPlugins } from './plugin-loader.mjs';
import { createCallTrace } from './call-trace.mjs';
import {
  createPolicyState,
  gateUpstreamTool,
  makeExecMatcher,
  makeReadOnlyToolMatcher,
  validatePolicyConfig,
} from './policy.mjs';
import { sortToolsForFilter } from './tool-search.mjs';
import { formatEntrySignature } from './ts-types.mjs';
import { VERSION } from './version.mjs';
export {
  createReplayGuard,
  createWritePlan,
  DEFAULT_PLAN_TTL_MS,
  executeWritePlan,
  hashMcpResponse,
  hashWritePlan,
  MAX_PLAN_TTL_MS,
  MAX_PRECONDITIONS,
  normalizeMcpResponse,
  sealWritePlan,
  validateWritePlan,
  verifyWritePlan,
  verifyWritePlanSignature,
  WRITE_PLAN_CODES,
  WRITE_PLAN_SCHEMA_VERSION,
  WritePlanError,
} from './write-plan.mjs';

export const DEFAULT_LIBRARY_TIMEOUT_MS = 120000;

function requireProgram({ code, file }) {
  const hasCode = typeof code === 'string';
  const hasFile = typeof file === 'string' && file.trim() !== '';
  if (hasCode && hasFile) {
    throw new TypeError('runProgram: pass either `code` or `file`, not both');
  }
  if (!hasCode && !hasFile) {
    throw new TypeError('runProgram: one of `code` or `file` is required');
  }
  return { hasCode, hasFile };
}

/**
 * Run one code-mode program and return `{ envelope }`.
 *
 * @param {object} options
 * @param {string} [options.code] Inline program source.
 * @param {string} [options.file] Program file path (alternative to `code`).
 * @param {object} [options.args] JSON-serialisable `args` visible to the program.
 * @param {object} [options.config] CLI-equivalent options (see docs/lib.md).
 * @returns {Promise<{ envelope: object }>}
 */
export async function runProgram(options = {}) {
  const { code, file, args = {}, config = {} } = options ?? {};
  const { hasCode, hasFile } = requireProgram(options ?? {});
  const cfg = { ...(config ?? {}) };
  if (cfg.compact !== undefined && typeof cfg.compact !== 'boolean') {
    throw new TypeError('config.compact must be a boolean');
  }
  if (cfg.verbose !== undefined && typeof cfg.verbose !== 'boolean') {
    throw new TypeError('config.verbose must be a boolean');
  }
  if (cfg.compact === true && cfg.verbose === true) {
    throw new TypeError('config.compact: true cannot be combined with config.verbose: true');
  }
  if (cfg.profile !== undefined && cfg.profile !== null) {
    const profileTarget = {
      sandbox: cfg.sandbox !== undefined ? parseSandboxMode(cfg.sandbox, 'config.sandbox') : 'none',
      sandboxMemoryMb: cfg.sandboxOptions?.memoryMb,
      sandboxStackKb: cfg.sandboxOptions?.stackKb,
      policy: cfg.policy !== undefined ? cfg.policy : 'default',
      allowDestructive: cfg.allowDestructive === true,
      allowCliPlugins: cfg.allowCliPlugins === true,
      redact: cfg.redact !== false,
      compact: cfg.compact,
      fullExplicit: cfg.verbose === true,
      compactExplicit: typeof cfg.compact === 'boolean',
      noCache: cfg.noCache === true,
      auditLog: cfg.auditLogPath ?? null,
      maxToolCalls: cfg.maxToolCalls,
      maxUpstreamBytes: cfg.maxUpstreamBytes,
      maxInflight: cfg.maxInflight,
      subcallTimeoutMs: cfg.subcallTimeoutMs,
    };
    applyComplianceProfile(profileTarget, cfg.profile, {
      env: process.env,
      hmacKey: cfg.auditHmacKey,
      explicit: {
        sandbox: cfg.sandbox !== undefined,
        policy: cfg.policy !== undefined,
        redact: cfg.redact !== undefined,
        noCache: cfg.noCache !== undefined,
        sandboxMemoryMb: cfg.sandboxOptions?.memoryMb !== undefined,
        sandboxStackKb: cfg.sandboxOptions?.stackKb !== undefined,
      },
    });
    cfg.sandbox = profileTarget.sandbox;
    cfg.sandboxOptions = {
      ...(cfg.sandboxOptions ?? {}),
      memoryMb: profileTarget.sandboxMemoryMb,
      stackKb: profileTarget.sandboxStackKb,
    };
    cfg.policy = profileTarget.policy;
    cfg.allowDestructive = profileTarget.allowDestructive;
    cfg.allowCliPlugins = profileTarget.allowCliPlugins;
    cfg.redact = profileTarget.redact;
    cfg.noCache = profileTarget.noCache;
    if (cfg.verbose !== true && typeof profileTarget.compact === 'boolean') {
      cfg.compact = profileTarget.compact;
    }
    cfg.maxToolCalls = profileTarget.maxToolCalls;
    cfg.maxUpstreamBytes = profileTarget.maxUpstreamBytes;
    cfg.maxInflight = profileTarget.maxInflight;
    cfg.subcallTimeoutMs = profileTarget.subcallTimeoutMs;
  }
  const policyMode = validatePolicyConfig({
    policy: cfg.policy,
    allowDestructive: cfg.allowDestructive === true,
    policySource: 'config.policy',
    allowDestructiveSource: 'config.allowDestructive',
  });
  let redactPatterns;
  try {
    redactPatterns = parseRedactPatterns(cfg.redactPatterns);
  } catch (e) {
    throw new TypeError(`config.redactPatterns: ${e instanceof Error ? e.message : String(e)}`);
  }
  // Validate exec & readonly-tool policies eagerly before spawning any MCP server.
  const compiledReadOnlyTools = makeReadOnlyToolMatcher(cfg.readOnlyTools ?? null, 'config.readOnlyTools');
  const compiledAllowExec = makeExecMatcher(cfg.allowExec ?? null, 'config.allowExec');
  const compiledDenyExec = makeExecMatcher(cfg.denyExec ?? null, 'config.denyExec');
  const effectiveCompact = cfg.verbose === true
    ? false
    : (typeof cfg.compact === 'boolean' ? cfg.compact : policyMode === 'readonly');
  const isAllowed = makeAllowMatcher(cfg.allowTools ?? null);
  let effectiveDenyTools = cfg.denyTools ?? null;
  if (cfg.denyServers !== null && cfg.denyServers !== undefined) {
    if (!Array.isArray(cfg.denyServers)) {
      throw new TypeError('denyServers must be an array of server alias strings or null');
    }
    const parsed = cfg.denyServers.map((s) => String(s).trim()).filter(Boolean);
    for (const alias of parsed) validateMcpAlias(alias);
    const expanded = parsed.map((alias) => `mcp.${alias}.*`);
    if (expanded.length > 0) {
      effectiveDenyTools = Array.isArray(effectiveDenyTools) ? [...effectiveDenyTools, ...expanded] : expanded;
    }
  }
  const isDenied = makeDenyMatcher(effectiveDenyTools);
  const isPermitted = (name) => !isDenied(name) && isAllowed(name);
  const sandbox = parseSandboxMode(cfg.sandbox, 'config.sandbox');
  const plugins = Array.isArray(cfg.plugins) ? cfg.plugins : [];
  let configPluginDirs = [];
  if (cfg.pluginDirs !== undefined && cfg.pluginDirs !== null) {
    if (!Array.isArray(cfg.pluginDirs) || cfg.pluginDirs.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
      throw new TypeError('config.pluginDirs must be an array of explicit existing plugin paths');
    }
    configPluginDirs = cfg.pluginDirs;
  }
  const externalPluginDirs = [...collectRequestedPluginDirs([], process.env), ...configPluginDirs];
  if (sandbox === 'quickjs' && plugins.length > 0 && cfg.allowCliPlugins !== true) {
    throw new SandboxConfigError(
      `config.sandbox = "quickjs" disables host CLI plugins (${plugins.join(', ')}) by default; pass config.allowCliPlugins: true to opt in explicitly`,
    );
  }
  if (sandbox === 'quickjs' && externalPluginDirs.length > 0 && cfg.allowCliPlugins !== true) {
    throw new SandboxConfigError(
      `config.sandbox = "quickjs" disables external host plugins (${externalPluginDirs.join(', ')}) by default; pass config.allowCliPlugins: true to opt in explicitly`,
    );
  }
  const externalPlugins = externalPluginDirs.length > 0
    ? await loadExternalPlugins({ pluginDirs: externalPluginDirs, builtinNames: BUILTIN_PLUGIN_NAMES })
    : [];

  const maxChars = Number.isInteger(cfg.maxChars) ? cfg.maxChars : parseMaxChars();
  const timeoutMs = Number.isInteger(cfg.timeoutMs) && cfg.timeoutMs > 0
    ? cfg.timeoutMs
    : DEFAULT_LIBRARY_TIMEOUT_MS;
  // Opt-in host-side quotas (v1.10.0); invalid limits fail before any resource is opened.
  const quotaLimits = normalizeQuotaLimits({
    maxToolCalls: cfg.maxToolCalls,
    maxUpstreamBytes: cfg.maxUpstreamBytes,
    maxInflight: cfg.maxInflight,
    subcallTimeoutMs: cfg.subcallTimeoutMs,
  });
  let callTraceLimit;
  if (cfg.callTraceLimit !== undefined && cfg.callTraceLimit !== null) {
    if (!Number.isSafeInteger(cfg.callTraceLimit) || cfg.callTraceLimit < 0) {
      throw new RangeError('config.callTraceLimit must be a non-negative integer (0 disables trace)');
    }
    callTraceLimit = cfg.callTraceLimit;
  }
  const programPath = hasFile ? resolve(file) : undefined;
  const source = hasCode
    ? code
    : readFileSync(programPath, 'utf8').replace(/^\uFEFF/, '');
  const label = cfg.label ?? (hasFile ? basename(programPath) : 'inline');
  const spillStem = hasFile ? (basename(programPath, extname(programPath)) || label) : label;

  const controller = new AbortController();
  // One signal for everything the run touches: the internal controller plus whatever the
  // host passed. It must exist before the tool wrappers capture it.
  const signal = mergeSignals(controller.signal, cfg.signal);
  const cache = cfg.cacheDir && !cfg.noCache
    ? createCallCache({ dir: cfg.cacheDir, ttlMs: Number.isInteger(cfg.cacheTtlMs) ? cfg.cacheTtlMs : 0 })
    : null;
  const staticCacheableTools = new Set();
  let mcpBridge = null;
  const callCacheHook = cache
    ? {
      key: (alias, tool, callArgs) => cache.key(alias, tool, callArgs),
      get: (key, getOpts) => {
        const hit = cache.get(key, getOpts);
        if (!hit.hit || cfg.redact === false) return hit;
        // A cache hit only stands in for the upstream value when redaction leaves it
        // unchanged: a miss hands the program the raw upstream value, so serving a redacted
        // entry on a warm cache would change what the program sees. Entries redaction would
        // alter (including legacy unredacted files) are treated as a miss and refetched.
        if (redactDeep(hit.value, { patterns: redactPatterns }).count > 0) return { hit: false };
        return hit;
      },
      set: (key, value) => {
        if (cfg.redact === false) return cache.set(key, value);
        // Never persist secrets: a value redaction would alter is simply not cached, so the
        // next call misses and refetches the same raw value the program just saw.
        if (redactDeep(value, { patterns: redactPatterns }).count > 0) return undefined;
        return cache.set(key, value);
      },
      isCacheable: (fullName) => {
        if (staticCacheableTools.has(fullName)) return true;
        if (!mcpBridge || typeof mcpBridge.annotationsFor !== 'function') return false;
        const ann = mcpBridge.annotationsFor(fullName);
        return Boolean(ann && typeof ann === 'object' && ann.readOnlyHint === true && ann.destructiveHint !== true);
      },
    }
    : null;

  const mcpServers = Object.create(null);
  if (cfg.mcpConfigPath) Object.assign(mcpServers, loadMcpConfig(cfg.mcpConfigPath));
  if (cfg.mcpServers && typeof cfg.mcpServers === 'object') Object.assign(mcpServers, cfg.mcpServers);
  const isAliasDenied = Array.isArray(effectiveDenyTools) && effectiveDenyTools.length > 0
    ? (alias) => isAliasFullyDenied(alias, effectiveDenyTools)
    : undefined;
  const bridgeOpts = (callCacheHook || isAliasDenied)
    ? { ...(callCacheHook ? { callCache: callCacheHook } : {}), ...(isAliasDenied ? { isAliasDenied } : {}) }
    : undefined;
  mcpBridge = Object.keys(mcpServers).length > 0
    ? createMcpBridge(mcpServers, bridgeOpts)
    : null;
  let loadedPacks = { packs: [], wrapPresets: {}, wrapAutoRules: [], guardRules: [], projections: [], manifests: [] };
  if (Array.isArray(cfg.packs) && cfg.packs.length > 0) {
    loadedPacks = loadDeclarativePacks({
      packPaths: cfg.packs,
      cwd: cfg.cwd ?? process.cwd(),
      allowManifest: cfg.allowManifest !== false && !(sandbox === 'quickjs' && cfg.allowCliPlugins !== true),
    });
  }
  const projectionProfiles = Array.isArray(cfg.projectionProfiles)
    ? [...loadedPacks.projections, ...cfg.projectionProfiles]
    : loadedPacks.projections;
  const pluginProjectors = collectPluginProjectors(externalPlugins);

  const registry = createRegistry({
    plugins,
    externalPlugins,
    manifestPath: cfg.manifestPath || undefined,
    extraManifests: loadedPacks.manifests,
    mcpBridge: mcpBridge || undefined,
    callCache: callCacheHook || undefined,
  });
  if (cache) {
    for (const name of registry[CACHEABLE_TOOLS_SYM] ?? []) staticCacheableTools.add(name);
  }

  // B5/B6: call trace and destructive policy, both host-owned (never run_code arguments).
  const callTrace = createCallTrace({ limit: callTraceLimit });
  const bridgeReadOnlySpecs = mcpBridge && typeof mcpBridge.getReadOnlyToolSpecs === 'function'
    ? mcpBridge.getReadOnlyToolSpecs()
    : [];
  const effectiveReadOnlyTools = bridgeReadOnlySpecs.length > 0
    ? makeReadOnlyToolMatcher([...bridgeReadOnlySpecs, compiledReadOnlyTools], 'config.readOnlyTools')
    : compiledReadOnlyTools;
  const policy = createPolicyState({
    allowDestructive: cfg.allowDestructive === true,
    policy: policyMode,
    readOnlyTools: effectiveReadOnlyTools,
    allowExec: compiledAllowExec,
    denyExec: compiledDenyExec,
  });
  const staticAnnotations = new Map();
  for (const entry of registry.describe()) staticAnnotations.set(entry.name, entry?.annotations ?? null);
  const annotationsFor = (name) => (staticAnnotations.has(name)
    ? staticAnnotations.get(name)
    : (mcpBridge && typeof mcpBridge.annotationsFor === 'function' ? mcpBridge.annotationsFor(name) : undefined));
  // Per-alias lazy catalog listing on the first upstream call for that alias (nothing at startup);
  // resolves to the failed alias so the gate fails closed without touching other aliases.
  const knownMcpAliases = new Set(mcpBridge ? mcpBridge.aliases : []);
  const policyCatalogByAlias = new Map();
  // A mid-run notifications/tools/list_changed invalidates the cached per-alias listing, so the
  // next gated call re-lists and sees the upstream's current annotations instead of stale ones.
  const unsubscribeListChanged = mcpBridge && typeof mcpBridge.onToolsListChanged === 'function'
    ? mcpBridge.onToolsListChanged((alias) => {
      if (typeof alias === 'string' && alias.length > 0) policyCatalogByAlias.delete(alias);
    })
    : null;
  const ensureAnnotations = (alias) => {
    if (!mcpBridge || typeof alias !== 'string' || alias.length === 0) return Promise.resolve(new Set());
    if (!knownMcpAliases.has(alias)) return Promise.resolve(new Set([alias]));
    if (!policyCatalogByAlias.has(alias)) {
      const promise = mcpBridge.listTools(alias, { timeout: parseCatalogTimeoutMs(), signal })
        .then(() => new Set())
        .catch(() => new Set([alias]));
      policyCatalogByAlias.set(alias, promise);
    }
    return policyCatalogByAlias.get(alias);
  };
  const outConfig = resolveOutDirConfig(process.env, process.cwd(), cfg.spillDir ?? cfg.outDir);
  let auditor;
  try {
    auditor = createAuditor({
      logPath: cfg.auditLogPath,
      onReceipt: cfg.onAuditReceipt,
      actor: cfg.auditActor,
      hmacKey: cfg.auditHmacKey,
      // An embedding must not write to the host's stderr; sink/hook failures go to onAuditError.
      stderrWrite: (text) => { try { cfg.onAuditError?.(String(text).trim()); } catch { /* ignore */ } },
    });
  } catch (e) {
    await mcpBridge?.closeAll();
    throw e;
  }
  const dispatch = createRunDispatch({ auditor, noCache: Boolean(cfg.noCache), quotas: quotaLimits });
  const runUnavailable = new Set();
  let toolCalls = 0;
  let upstreamChars = 0;
  let upstreamBytes = 0;

  const scopedRegistry = createScopedTools(registry, {
    signal,
    isAllowed,
    isDenied,
    dispatch,
    policy,
    annotationsFor,
    ensureAnnotations,
    onToolCall: (name, input) => { toolCalls += 1; return callTrace.begin(name, input); },
    onToolResult: (name, value, token) => {
      const measured = measurePayload(value);
      upstreamChars += measured.chars;
      upstreamBytes += measured.bytes;
      callTrace.end(name, value, token);
    },
  });

  const listTools = async (filter) => {
    const staticTools = registry.describe(filter);
    const mcpResult = mcpBridge
      ? await mcpBridge.listAllWithStatus(filter, {
        timeout: parseCatalogTimeoutMs(),
        signal,
      })
      : { tools: [], unavailable: [] };
    for (const alias of mcpResult.unavailable) runUnavailable.add(alias);
    return sortToolsForFilter(
      [...staticTools, ...mcpResult.tools].filter((entry) => isPermitted(entry.name)),
      filter,
    ).map((entry) => ({
      name: entry.name,
      description: entry.description,
      params: entry.params,
      signature: formatEntrySignature(entry, { getInferredType: mcpBridge?.getInferredType }),
    }));
  };

  const callTool = async (name, input, callOpts) => {
    const toolName = String(name);
    if (isDenied(toolName)) {
      dispatch?.denied(toolName, input);
      throw new ToolDeniedError(toolName, `tool denied by denyTools: ${toolName}`);
    }
    if (!isAllowed(toolName)) {
      dispatch?.denied(toolName, input);
      throw new ToolCallError(toolName, `tool not allowed by allowTools: ${toolName}`);
    }
    // callTool dispatches on the unscoped registry, so this is the only policy check on this path.
    await gateUpstreamTool({ policy, name: toolName, annotationsFor, ensureAnnotations });
    const callSignal = mergeSignals(signal, callOpts?.signal);
    let traceToken;
    const invoke = (inp, extraSignal, budget) => {
      toolCalls += 1;
      traceToken = callTrace.begin(toolName, inp);
      const opts = { ...(callOpts ?? {}), signal: extraSignal ? mergeSignals(callSignal, extraSignal) : callSignal };
      if (budget !== null && budget !== undefined) opts[QUOTA_BUDGET] = budget;
      return registry.call(toolName, inp, opts);
    };
    const res = await (dispatch ? dispatch.call(toolName, input ?? {}, invoke, signal) : invoke(input ?? {}));
    const measured = measurePayload(res);
    upstreamChars += measured.chars;
    upstreamBytes += measured.bytes;
    callTrace.end(toolName, res, traceToken);
    return res;
  };

  const cacheableToolsCount = () => staticCacheableTools.size
    + (mcpBridge && typeof mcpBridge.countReadOnlyTools === 'function' ? mcpBridge.countReadOnlyTools() : 0);

  let timer = null;
  try {
    timer = setTimeout(() => controller.abort(new ExecutionTimeoutError(timeoutMs, label)), timeoutMs);
    timer.unref?.();
    const outcome = await executeProgram({
      mode: 'code',
      source,
      programPath,
      args,
      registry: scopedRegistry,
      spill: createSpillHelper(outConfig),
      outDir: outConfig,
      alwaysSpill: Boolean(cfg.alwaysSpill),
      noSpill: Boolean(cfg.noSpill),
      compact: effectiveCompact,
      redact: cfg.redact !== false,
      redactPatterns,
      project: cfg.project === true,
      projectionProfiles,
      pluginProjectors,
      includeStack: Boolean(cfg.includeStack),
      label,
      spillStem,
      version: VERSION,
      maxChars,
      timeoutMs,
      signal,
      listTools,
      callTool,
      dispatch,
      policy,
      getUnavailable: () => [...runUnavailable],
      getToolCallCount: () => toolCalls,
      getUpstreamChars: () => upstreamChars,
      getUpstreamBytes: () => upstreamBytes,
      getQuotaStats: () => dispatch?.quotaStats?.() ?? null,
      callTrace,
      getCallTrace: () => callTrace.snapshot(),
      getPolicyStats: () => policy.stats(),
      getCacheStats: cache
        ? () => {
          const count = cacheableToolsCount();
          return {
            ...cache.stats(),
            cacheableTools: count,
            ...(count === 0
              ? { note: 'no cacheable tools (cache applies to built-in read-only plugins gh/engram and MCP tools declaring annotations.readOnlyHint: true)' }
              : {}),
          };
        }
        : undefined,
      // An embedding must not hijack the host's process.stdout/process.exit: the worker
      // isolates user code, and a non-cloneable fallback stays hook-free in-process.
      isolateProcess: false,
      inlineWorker: true,
      sandbox,
      sandboxOptions: cfg.sandboxOptions ?? {},
      emptySourceMessage: hasFile ? 'program file is empty' : 'inline program is empty',
      // Nothing may reach the host's stderr either.
      log: () => {},
    });
    const spillBasename = outcome.spillPath ? basename(outcome.spillPath) : null;
    const { text } = formatBoundedEnvelope(outcome, {
      compact: effectiveCompact,
      hint: spillBasename
        ? `Truncated; inspect with spill.read("${spillBasename}").`
        : 'Truncated; output exceeded limit.',
    });
    return { envelope: JSON.parse(text) };
  } finally {
    if (timer) clearTimeout(timer);
    try { await mcpBridge?.closeAll(); } finally { await auditor?.close(); }
    try { unsubscribeListChanged?.(); } catch {}
  }
}
