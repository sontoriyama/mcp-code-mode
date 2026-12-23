// Host-side Write-Plan with pre-write TOCTOU/ETag revalidation (v2.7.0).
//
// Separation of trust:
// - Generated code (e.g. under --policy readonly) proposes a WritePlan JSON.
// - The HOST validates schema/TTL/signature, enforces anti-replay on planId,
//   re-reads every precondition with noCache: true (requiring readOnlyHint: true),
//   checks sha256(canonicalizeJson(normalizedResponse)), and only if ALL match
//   dispatches action.tool(action.args) once, emitting an out-of-band host receipt.
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, constants as fsConstants, existsSync, mkdirSync, openSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalizeJson, resolveAuditKey, runWithNoCache, snapshotArgs } from './audit.mjs';
import { ToolDeniedError } from './tools.mjs';
import { isDestructiveAnnotations, isReadOnlyAnnotations, DestructivePolicyUnverifiedError, DestructiveToolBlockedError, ReadOnlyPolicyBlockedError } from './policy.mjs';

export const WRITE_PLAN_SCHEMA_VERSION = 1;
export const DEFAULT_PLAN_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const MAX_PLAN_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const MAX_PRECONDITIONS = 16;
export const MAX_IGNORE_PATHS = 32;

const MAX_IGNORE_PATH_LEN = 256;
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9_$:@/-]+$/;

export const WRITE_PLAN_CODES = Object.freeze({
  INVALID: 'WRITE_PLAN_INVALID',
  EXPIRED: 'WRITE_PLAN_EXPIRED',
  TAMPERED: 'WRITE_PLAN_TAMPERED',
  SIGNATURE_REQUIRED: 'WRITE_PLAN_SIGNATURE_REQUIRED',
  ALREADY_EXECUTED: 'WRITE_PLAN_ALREADY_EXECUTED',
  STALE: 'STALE_WRITE_PLAN',
  UNVERIFIED: 'PRECONDITION_UNVERIFIED',
  DISPATCH_ERROR: 'WRITE_PLAN_DISPATCH_ERROR',
});

const HEX64_RE = /^[0-9a-f]{64}$/;
const PLAN_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export class WritePlanError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'WritePlanError';
    this.code = code;
    if (details !== null) this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Canonical MCP response normalization & hashing
// ---------------------------------------------------------------------------

/**
 * Normalizes an MCP tool result to a deterministic JSON-compatible value
 * before hashing: prefers `structuredContent`, else parses `content[0].text`
 * if it is valid JSON, else falls back to the raw value.
 */
export function normalizeMcpResponse(result) {
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    if (result.structuredContent !== undefined && result.structuredContent !== null) {
      return result.structuredContent;
    }
    if (
      Array.isArray(result.content)
      && result.content.length === 1
      && result.content[0]?.type === 'text'
      && typeof result.content[0]?.text === 'string'
    ) {
      try {
        return JSON.parse(result.content[0].text);
      } catch {
        return result.content[0].text;
      }
    }
  }
  return result;
}

export function validateIgnorePaths(ignorePaths, label = 'ignorePaths') {
  if (ignorePaths === undefined) return undefined;
  if (!Array.isArray(ignorePaths)) {
    throw new WritePlanError(WRITE_PLAN_CODES.INVALID, `${label} must be an array of dot-separated field paths`);
  }
  if (ignorePaths.length > MAX_IGNORE_PATHS) {
    throw new WritePlanError(WRITE_PLAN_CODES.INVALID, `${label} exceeds maximum (${MAX_IGNORE_PATHS})`);
  }
  for (let i = 0; i < ignorePaths.length; i += 1) {
    const raw = ignorePaths[i];
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_IGNORE_PATH_LEN) {
      throw new WritePlanError(WRITE_PLAN_CODES.INVALID, `${label}[${i}] must be a non-empty string (max ${MAX_IGNORE_PATH_LEN} chars)`);
    }
    const segments = raw.split('.');
    for (const seg of segments) {
      if (!seg || FORBIDDEN_PATH_SEGMENTS.has(seg) || !SAFE_PATH_SEGMENT_RE.test(seg)) {
        throw new WritePlanError(WRITE_PLAN_CODES.INVALID, `${label}[${i}] contains invalid or forbidden path segment: "${seg}"`);
      }
    }
  }
  return ignorePaths;
}

function buildIgnoreTrie(ignorePaths) {
  const root = new Map();
  for (const path of ignorePaths) {
    const segments = path.split('.');
    let node = root;
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      const isLeaf = i === segments.length - 1;
      const existing = node.get(seg);
      if (existing === true) break;
      if (isLeaf) {
        node.set(seg, true);
      } else {
        let next = existing;
        if (!(next instanceof Map)) {
          next = new Map();
          node.set(seg, next);
        }
        node = next;
      }
    }
  }
  return root;
}

function pruneWithTrie(value, trie) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => pruneWithTrie(item, trie));
  }
  const out = {};
  for (const key of Object.keys(value)) {
    const rule = trie.get(key);
    if (rule === true) continue;
    if (rule instanceof Map) {
      out[key] = pruneWithTrie(value[key], rule);
    } else {
      out[key] = value[key];
    }
  }
  return out;
}

export function omitPaths(value, ignorePaths) {
  if (ignorePaths === undefined) return value;
  validateIgnorePaths(ignorePaths, 'ignorePaths');
  if (ignorePaths.length === 0) return value;
  return pruneWithTrie(value, buildIgnoreTrie(ignorePaths));
}

export function hashMcpResponse(result, { ignorePaths } = {}) {
  const normalized = normalizeMcpResponse(result);
  const filtered = ignorePaths !== undefined ? omitPaths(normalized, ignorePaths) : normalized;
  const canonical = canonicalizeJson(filtered);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function stripSignature(plan) {
  const { signature: _sig, ...rest } = plan;
  return rest;
}

export function hashWritePlan(plan) {
  const canonical = canonicalizeJson(stripSignature(plan));
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// Plan creation & HMAC sealing (full canonical payload)
// ---------------------------------------------------------------------------

export function createWritePlan({
  planId = randomUUID(),
  createdAt = new Date().toISOString(),
  ttlMs = DEFAULT_PLAN_TTL_MS,
  expiresAt,
  preconditions,
  action,
} = {}) {
  const createdMs = Date.parse(createdAt);
  if (!Number.isFinite(createdMs)) {
    throw new WritePlanError(WRITE_PLAN_CODES.INVALID, 'createdAt must be a valid ISO timestamp');
  }
  const resolvedExpiresAt = expiresAt ?? new Date(createdMs + ttlMs).toISOString();
  const plan = {
    schemaVersion: WRITE_PLAN_SCHEMA_VERSION,
    planId: String(planId),
    createdAt: new Date(createdMs).toISOString(),
    expiresAt: resolvedExpiresAt,
    preconditions: Array.isArray(preconditions)
      ? preconditions.map((p) => {
          const entry = {
            tool: String(p?.tool ?? ''),
            args: snapshotArgs(p?.args ?? {}).value,
            expectedSha256: String(p?.expectedSha256 ?? '').toLowerCase(),
          };
          if (p?.ignorePaths !== undefined) {
            validateIgnorePaths(p.ignorePaths, 'ignorePaths');
            entry.ignorePaths = [...new Set(p.ignorePaths)].sort();
          }
          return entry;
        })
      : preconditions,
    action: action && typeof action === 'object'
      ? {
          tool: String(action.tool ?? ''),
          args: snapshotArgs(action.args ?? {}).value,
        }
      : action,
  };
  validateWritePlan(plan, { nowMs: createdMs, requireSignature: false });
  return plan;
}

export function sealWritePlan(plan, { hmacKey, env = process.env } = {}) {
  validateWritePlan(plan, { requireSignature: false, skipExpiryCheck: true });
  const key = resolveAuditKey({ key: hmacKey, env });
  const payload = stripSignature(plan);
  const canonical = canonicalizeJson(payload);
  const mac = createHmac('sha256', key)
    .update('mcp-code-mode:write-plan:v1\0')
    .update(canonical, 'utf8')
    .digest('hex');
  return {
    ...payload,
    signature: {
      alg: 'hmac-sha256',
      v: 1,
      value: mac,
    },
  };
}

export function verifyWritePlanSignature(plan, { hmacKey, env = process.env } = {}) {
  if (!plan || typeof plan !== 'object') {
    throw new WritePlanError(WRITE_PLAN_CODES.INVALID, 'WritePlan must be an object');
  }
  const sig = plan.signature;
  if (!sig || typeof sig !== 'object' || sig.alg !== 'hmac-sha256' || sig.v !== 1 || typeof sig.value !== 'string' || !HEX64_RE.test(sig.value)) {
    throw new WritePlanError(WRITE_PLAN_CODES.TAMPERED, 'WritePlan signature is missing or malformed');
  }
  const key = resolveAuditKey({ key: hmacKey, env });
  const canonical = canonicalizeJson(stripSignature(plan));
  const expected = createHmac('sha256', key)
    .update('mcp-code-mode:write-plan:v1\0')
    .update(canonical, 'utf8')
    .digest();
  const actual = Buffer.from(sig.value, 'hex');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new WritePlanError(WRITE_PLAN_CODES.TAMPERED, 'WritePlan HMAC signature verification failed');
  }
  return true;
}

// ---------------------------------------------------------------------------
// Static validation (pure, zero I/O)
// ---------------------------------------------------------------------------

export function validateWritePlan(plan, {
  nowMs = Date.now(),
  hmacKey,
  env = process.env,
  requireSignature = true,
  skipExpiryCheck = false,
} = {}) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    throw new WritePlanError(WRITE_PLAN_CODES.INVALID, 'WritePlan must be a JSON object');
  }
  if (plan.schemaVersion !== WRITE_PLAN_SCHEMA_VERSION) {
    throw new WritePlanError(WRITE_PLAN_CODES.INVALID, `Unsupported WritePlan schemaVersion: ${plan.schemaVersion}`);
  }
  if (typeof plan.planId !== 'string' || !PLAN_ID_RE.test(plan.planId)) {
    throw new WritePlanError(WRITE_PLAN_CODES.INVALID, 'WritePlan planId must be a non-empty safe identifier (1..128 chars)');
  }
  const createdMs = Date.parse(plan.createdAt);
  const expiresMs = Date.parse(plan.expiresAt);
  if (!Number.isFinite(createdMs) || !Number.isFinite(expiresMs)) {
    throw new WritePlanError(WRITE_PLAN_CODES.INVALID, 'WritePlan createdAt and expiresAt must be valid ISO timestamps');
  }
  if (expiresMs <= createdMs) {
    throw new WritePlanError(WRITE_PLAN_CODES.INVALID, 'WritePlan expiresAt must be strictly after createdAt');
  }
  if (expiresMs - createdMs > MAX_PLAN_TTL_MS) {
    throw new WritePlanError(WRITE_PLAN_CODES.INVALID, `WritePlan TTL exceeds maximum allowed (${MAX_PLAN_TTL_MS}ms)`);
  }
  if (!skipExpiryCheck && nowMs > expiresMs) {
    throw new WritePlanError(WRITE_PLAN_CODES.EXPIRED, `WritePlan "${plan.planId}" expired at ${plan.expiresAt}`, {
      planId: plan.planId,
      expiresAt: plan.expiresAt,
    });
  }
  if (!Array.isArray(plan.preconditions) || plan.preconditions.length === 0) {
    throw new WritePlanError(WRITE_PLAN_CODES.INVALID, 'WritePlan preconditions must be a non-empty array');
  }
  if (plan.preconditions.length > MAX_PRECONDITIONS) {
    throw new WritePlanError(WRITE_PLAN_CODES.INVALID, `WritePlan preconditions exceed maximum (${MAX_PRECONDITIONS})`);
  }
  for (let i = 0; i < plan.preconditions.length; i += 1) {
    const pre = plan.preconditions[i];
    if (!pre || typeof pre !== 'object' || typeof pre.tool !== 'string' || pre.tool.trim() === '') {
      throw new WritePlanError(WRITE_PLAN_CODES.INVALID, `WritePlan precondition[${i}].tool must be a non-empty string`);
    }
    if (pre.args !== undefined && (typeof pre.args !== 'object' || pre.args === null || Array.isArray(pre.args))) {
      throw new WritePlanError(WRITE_PLAN_CODES.INVALID, `WritePlan precondition[${i}].args must be a plain object`);
    }
    if (typeof pre.expectedSha256 !== 'string' || !HEX64_RE.test(pre.expectedSha256)) {
      throw new WritePlanError(WRITE_PLAN_CODES.INVALID, `WritePlan precondition[${i}].expectedSha256 must be a 64-char lowercase hex SHA-256`);
    }
    if (pre.ignorePaths !== undefined) {
      validateIgnorePaths(pre.ignorePaths, `WritePlan precondition[${i}].ignorePaths`);
    }
  }
  if (!plan.action || typeof plan.action !== 'object' || typeof plan.action.tool !== 'string' || plan.action.tool.trim() === '') {
    throw new WritePlanError(WRITE_PLAN_CODES.INVALID, 'WritePlan action.tool must be a non-empty string');
  }
  if (plan.action.args !== undefined && (typeof plan.action.args !== 'object' || plan.action.args === null || Array.isArray(plan.action.args))) {
    throw new WritePlanError(WRITE_PLAN_CODES.INVALID, 'WritePlan action.args must be a plain object');
  }

  const mustVerifySig = requireSignature !== false;
  if (mustVerifySig) {
    if (!plan.signature) {
      throw new WritePlanError(WRITE_PLAN_CODES.SIGNATURE_REQUIRED, 'WritePlan signature is required (pass requireSignature: false only for local dev)');
    }
    verifyWritePlanSignature(plan, { hmacKey, env });
  }

  return {
    valid: true,
    planId: plan.planId,
    planSha256: hashWritePlan(plan),
    preconditionsCount: plan.preconditions.length,
    signed: Boolean(plan.signature),
  };
}

// ---------------------------------------------------------------------------
// Anti-replay guard (in-memory Set + optional atomic O_CREAT|O_EXCL lockfiles)
// ---------------------------------------------------------------------------

export function createReplayGuard({ storeDir = null } = {}) {
  const seen = new Set();
  if (storeDir) mkdirSync(storeDir, { recursive: true, mode: 0o700 });

  return {
    has(planId) {
      if (typeof planId !== 'string' || !PLAN_ID_RE.test(planId)) return false;
      const digest = createHash('sha256').update(planId, 'utf8').digest('hex');
      if (storeDir) return existsSync(join(storeDir, `${digest}.lock`));
      return seen.has(digest);
    },
    claim(planId) {
      if (typeof planId !== 'string' || !PLAN_ID_RE.test(planId)) {
        throw new WritePlanError(WRITE_PLAN_CODES.INVALID, 'planId must be a non-empty safe identifier (1..128 chars)');
      }
      const digest = createHash('sha256').update(planId, 'utf8').digest('hex');
      if (storeDir) {
        const lockPath = join(storeDir, `${digest}.lock`);
        const flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY;
        let fd;
        let created = false;
        try {
          fd = openSync(lockPath, flags, 0o600);
          created = true;
          writeSync(fd, `${JSON.stringify({ planId, claimedAt: new Date().toISOString() })}\n`);
          closeSync(fd);
          fd = undefined;
        } catch (err) {
          if (fd !== undefined) {
            try { closeSync(fd); } catch { /* ignore */ }
            fd = undefined;
          }
          if (err && err.code === 'EEXIST') {
            throw new WritePlanError(
              WRITE_PLAN_CODES.ALREADY_EXECUTED,
              `WritePlan "${planId}" has already been executed`,
              { planId },
            );
          }
          if (created) {
            try { unlinkSync(lockPath); } catch { /* ignore cleanup error */ }
          }
          throw err;
        }
        return;
      }
      if (seen.has(digest)) {
        throw new WritePlanError(
          WRITE_PLAN_CODES.ALREADY_EXECUTED,
          `WritePlan "${planId}" has already been executed`,
          { planId },
        );
      }
      seen.add(digest);
    },
  };
}

// ---------------------------------------------------------------------------
// Precondition revalidation (I/O, always noCache: true, always readonly)
// ---------------------------------------------------------------------------

async function assertPreconditionReadOnly(toolName, { isDenied, getAnnotations }) {
  if (typeof isDenied === 'function' && isDenied(toolName)) {
    throw new ToolDeniedError(toolName, `Precondition tool "${toolName}" is denied by host policy`);
  }
  if (typeof getAnnotations !== 'function') {
    throw new ReadOnlyPolicyBlockedError(
      toolName,
      `WritePlan precondition tool "${toolName}" cannot be verified as read-only (getAnnotations is required)`,
    );
  }
  const ann = await getAnnotations(toolName);
  if (!isReadOnlyAnnotations(ann)) {
    throw new ReadOnlyPolicyBlockedError(
      toolName,
      `WritePlan precondition tool "${toolName}" must declare annotations.readOnlyHint: true (and not destructiveHint: true)`,
    );
  }
}

export async function verifyWritePlan(plan, {
  invokeTool,
  getAnnotations,
  isDenied,
  hmacKey,
  env = process.env,
  requireSignature,
  nowMs = Date.now(),
} = {}) {
  const meta = validateWritePlan(plan, { nowMs, hmacKey, env, requireSignature });
  if (typeof invokeTool !== 'function') {
    throw new TypeError('verifyWritePlan requires invokeTool(toolName, args, opts)');
  }

  const results = [];
  for (let i = 0; i < plan.preconditions.length; i += 1) {
    const pre = plan.preconditions[i];
    await assertPreconditionReadOnly(pre.tool, { isDenied, getAnnotations });

    let fresh;
    try {
      fresh = await runWithNoCache(() => invokeTool(pre.tool, snapshotArgs(pre.args ?? {}).value, { noCache: true }));
    } catch (err) {
      throw new WritePlanError(
        WRITE_PLAN_CODES.UNVERIFIED,
        `WritePlan "${plan.planId}" precondition[${i}] (${pre.tool}) failed during revalidation`,
        {
          planId: plan.planId,
          index: i,
          tool: pre.tool,
          errorName: typeof err?.name === 'string' ? err.name : 'Error',
        },
      );
    }

    const actualHash = hashMcpResponse(fresh, { ignorePaths: pre.ignorePaths });
    const matched = actualHash === pre.expectedSha256;
    results.push({
      index: i,
      tool: pre.tool,
      expectedHash: pre.expectedSha256,
      actualHash,
      matched,
    });
    if (!matched) {
      throw new WritePlanError(
        WRITE_PLAN_CODES.STALE,
        `WritePlan "${plan.planId}" is stale: precondition[${i}] (${pre.tool}) hash mismatch`,
        {
          planId: plan.planId,
          index: i,
          tool: pre.tool,
          expectedHash: pre.expectedSha256,
          actualHash,
          matched: false,
        },
      );
    }
  }

  return {
    ...meta,
    preconditionStatus: 'matched',
    preconditionsChecked: results.length,
    results,
  };
}

// ---------------------------------------------------------------------------
// Host execution (policy precedence: deny > readonly > destructiveHint)
// ---------------------------------------------------------------------------

export async function executeWritePlan(plan, {
  invokeTool,
  getAnnotations,
  isDenied,
  policy = 'default',
  allowDestructive = false,
  replayGuard = null,
  auditRun = null,
  hmacKey,
  env = process.env,
  requireSignature = true,
  nowMs = Date.now(),
} = {}) {
  const meta = validateWritePlan(plan, { nowMs, hmacKey, env, requireSignature });
  const actionTool = plan.action.tool;
  const actionSnap = snapshotArgs(plan.action.args ?? {});

  const emitPlanReceipt = (fields) => {
    if (auditRun && typeof auditRun.planEvent === 'function') {
      auditRun.planEvent({
        toolName: actionTool,
        planId: plan.planId,
        planSha256: meta.planSha256,
        canonicalArgs: actionSnap.canonical,
        ...fields,
      });
    }
  };

  // 1. Policy precedence: deny > readonly > destructiveHint
  if (typeof isDenied === 'function' && isDenied(actionTool)) {
    emitPlanReceipt({ decision: 'denied', status: 'denied', errorCode: 'TOOL_DENIED', preconditionStatus: 'skipped', preconditionsChecked: 0 });
    throw new ToolDeniedError(actionTool, `WritePlan action tool "${actionTool}" is denied by host policy`);
  }
  if (policy === 'readonly') {
    emitPlanReceipt({ decision: 'denied', status: 'denied', errorCode: 'READONLY_POLICY_BLOCKED', preconditionStatus: 'skipped', preconditionsChecked: 0 });
    throw new ReadOnlyPolicyBlockedError(
      actionTool,
      `WritePlan action "${actionTool}" is blocked under --policy readonly`,
    );
  }
  if (typeof getAnnotations !== 'function') {
    if (!allowDestructive) {
      emitPlanReceipt({ decision: 'denied', status: 'denied', errorCode: 'DESTRUCTIVE_POLICY_UNVERIFIED', preconditionStatus: 'skipped', preconditionsChecked: 0 });
      throw new DestructivePolicyUnverifiedError(actionTool);
    }
  } else {
    const ann = await getAnnotations(actionTool);
    if (isDestructiveAnnotations(ann) && !allowDestructive) {
      emitPlanReceipt({ decision: 'denied', status: 'denied', errorCode: 'DESTRUCTIVE_TOOL_BLOCKED', preconditionStatus: 'skipped', preconditionsChecked: 0 });
      throw new DestructiveToolBlockedError(actionTool);
    }
  }

  // 2. Fast-path anti-replay check (read-only: never burns lock on stale/transient failure)
  if (replayGuard && typeof replayGuard.has === 'function' && replayGuard.has(plan.planId)) {
    emitPlanReceipt({ decision: 'denied', status: 'denied', errorCode: WRITE_PLAN_CODES.ALREADY_EXECUTED, preconditionStatus: 'skipped', preconditionsChecked: 0 });
    throw new WritePlanError(
      WRITE_PLAN_CODES.ALREADY_EXECUTED,
      `WritePlan "${plan.planId}" has already been executed`,
      { planId: plan.planId },
    );
  }

  // 3. Revalidate all preconditions with noCache: true (before claiming replay lock)
  let verified;
  try {
    verified = await verifyWritePlan(plan, {
      invokeTool,
      getAnnotations,
      isDenied,
      hmacKey,
      env,
      requireSignature,
      nowMs,
    });
  } catch (err) {
    const status = err?.code === WRITE_PLAN_CODES.STALE ? 'stale' : 'unverified';
    emitPlanReceipt({
      decision: 'aborted',
      status: 'aborted',
      errorCode: err?.code ?? WRITE_PLAN_CODES.UNVERIFIED,
      preconditionStatus: status,
      preconditionsChecked: err?.details?.index !== undefined ? err.details.index + 1 : 0,
    });
    throw err;
  }

  // 3. Anti-replay guard (claimed immediately before dispatching the write)
  if (replayGuard) {
    try {
      replayGuard.claim(plan.planId);
    } catch (err) {
      emitPlanReceipt({ decision: 'denied', status: 'denied', errorCode: err.code ?? WRITE_PLAN_CODES.ALREADY_EXECUTED, preconditionStatus: 'matched', preconditionsChecked: verified.preconditionsChecked });
      throw err;
    }
  }

  // 4. Dispatch action once (with reconciliation receipt on error/timeout)
  try {
    const result = await invokeTool(actionTool, actionSnap.value, { noCache: true });
    emitPlanReceipt({
      decision: 'allowed',
      status: 'ok',
      errorCode: null,
      preconditionStatus: 'matched',
      preconditionsChecked: verified.preconditionsChecked,
    });
    return {
      ok: true,
      planId: plan.planId,
      planSha256: meta.planSha256,
      preconditionsChecked: verified.preconditionsChecked,
      preconditionStatus: 'matched',
      result,
    };
  } catch (err) {
    emitPlanReceipt({
      decision: 'allowed',
      status: 'uncertain',
      errorCode: WRITE_PLAN_CODES.DISPATCH_ERROR,
      preconditionStatus: 'matched',
      preconditionsChecked: verified.preconditionsChecked,
    });
    throw new WritePlanError(
      WRITE_PLAN_CODES.DISPATCH_ERROR,
      `WritePlan "${plan.planId}" action "${actionTool}" failed during dispatch (reconciliation required)`,
      {
        planId: plan.planId,
        tool: actionTool,
        errorName: typeof err?.name === 'string' ? err.name : 'Error',
      },
    );
  }
}
