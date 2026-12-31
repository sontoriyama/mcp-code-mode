// Reproducible compliance profiles for teams and CI (v2.39.0).
//
// Profiles act as a monotonic security floor: callers can tighten settings
// (e.g. lower quotas or enable --no-cache), never weaken them.
import { resolveAuditKey } from './audit.mjs';
import { QUOTA_FIELDS } from './quota.mjs';

export const COMPLIANCE_PROFILE_NAMES = Object.freeze([
  'ci-readonly',
  'team-safe',
  'audit-strict',
]);

export const COMPLIANCE_CODES = Object.freeze({
  UNKNOWN_PROFILE: 'COMPLIANCE_UNKNOWN_PROFILE',
  VIOLATION: 'COMPLIANCE_VIOLATION',
  AUDIT_REQUIRED: 'COMPLIANCE_AUDIT_REQUIRED',
  BUDGET_EXCEEDED: 'COMPLIANCE_BUDGET_EXCEEDED',
});

export class ComplianceError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'ComplianceError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function freezeProfile(def) {
  return Object.freeze({
    ...def,
    quotas: Object.freeze({ ...def.quotas }),
  });
}

export const COMPLIANCE_PROFILES = Object.freeze({
  'ci-readonly': freezeProfile({
    name: 'ci-readonly',
    description: 'Fail-closed CI read-only governance: QuickJS WASM, readonly policy, redaction, bounded budgets, mandatory verifiable HMAC audit log.',
    sandbox: 'quickjs',
    sandboxMemoryMb: 64,
    sandboxStackKb: 512,
    policy: 'readonly',
    allowDestructive: false,
    allowCliPlugins: false,
    redact: true,
    compact: true,
    noCache: false,
    requireAuditLog: true,
    requirePersistentAuditKey: true,
    quotas: {
      maxToolCalls: 25,
      maxUpstreamBytes: 2 * 1024 * 1024,
      maxInflight: 4,
      subcallTimeoutMs: 15_000,
    },
    maxSessionDenied: 0,
  }),
  'team-safe': freezeProfile({
    name: 'team-safe',
    description: 'Balanced daily team governance: QuickJS WASM, destructive tools blocked, redaction, generous budgets, optional audit log.',
    sandbox: 'quickjs',
    sandboxMemoryMb: 128,
    sandboxStackKb: 512,
    policy: 'default',
    allowDestructive: false,
    allowCliPlugins: false,
    redact: true,
    compact: true,
    noCache: false,
    requireAuditLog: false,
    requirePersistentAuditKey: false,
    quotas: {
      maxToolCalls: 50,
      maxUpstreamBytes: 5 * 1024 * 1024,
      maxInflight: 6,
      subcallTimeoutMs: 30_000,
    },
    maxSessionDenied: null,
  }),
  'audit-strict': freezeProfile({
    name: 'audit-strict',
    description: 'High-assurance audit mode: QuickJS WASM, readonly policy, no cache, tight budgets, mandatory verifiable HMAC audit log.',
    sandbox: 'quickjs',
    sandboxMemoryMb: 64,
    sandboxStackKb: 512,
    policy: 'readonly',
    allowDestructive: false,
    allowCliPlugins: false,
    redact: true,
    compact: true,
    noCache: true,
    requireAuditLog: true,
    requirePersistentAuditKey: true,
    quotas: {
      maxToolCalls: 15,
      maxUpstreamBytes: 1024 * 1024,
      maxInflight: 2,
      subcallTimeoutMs: 10_000,
    },
    maxSessionDenied: 0,
  }),
});

export function resolveComplianceProfile(name) {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new ComplianceError(
      COMPLIANCE_CODES.UNKNOWN_PROFILE,
      `unknown compliance profile: ${String(name)} (expected: ${COMPLIANCE_PROFILE_NAMES.join(', ')})`,
    );
  }
  const key = name.trim();
  if (!Object.hasOwn(COMPLIANCE_PROFILES, key)) {
    throw new ComplianceError(
      COMPLIANCE_CODES.UNKNOWN_PROFILE,
      `unknown compliance profile "${key}" (expected: ${COMPLIANCE_PROFILE_NAMES.join(', ')})`,
    );
  }
  return COMPLIANCE_PROFILES[key];
}

export function listComplianceProfiles() {
  return COMPLIANCE_PROFILE_NAMES.map((name) => {
    const p = COMPLIANCE_PROFILES[name];
    return { ...p, quotas: { ...p.quotas } };
  });
}

/**
 * Monotonically apply a compliance profile as a security floor onto a normalized
 * CLI/library options object. Rejects any explicit attempt to weaken sandbox,
 * policy, redaction, plugin isolation, caching (in audit-strict), or resource ceilings.
 */
export function applyComplianceProfile(
  target,
  profileName,
  { env = process.env, explicit = {}, hmacKey = undefined, skipAuditPresenceCheck = false } = {},
) {
  const profile = resolveComplianceProfile(profileName);
  const violations = [];

  if (explicit.sandbox && target.sandbox !== profile.sandbox && profile.sandbox === 'quickjs') {
    violations.push(`sandbox "${target.sandbox}" cannot weaken profile "${profile.name}" (requires "${profile.sandbox}")`);
  }
  if (explicit.policy && profile.policy === 'readonly' && target.policy !== 'readonly') {
    violations.push(`policy "${target.policy}" cannot weaken profile "${profile.name}" (requires "readonly")`);
  }
  if (profile.allowDestructive === false && target.allowDestructive === true) {
    violations.push(`--allow-destructive cannot be enabled under profile "${profile.name}"`);
  }
  if (profile.allowCliPlugins === false && target.allowCliPlugins === true) {
    violations.push(`--allow-cli-plugins cannot be enabled under profile "${profile.name}"`);
  }
  if (explicit.redact && profile.redact === true && target.redact === false) {
    violations.push(`redaction cannot be disabled under profile "${profile.name}"`);
  }
  if (explicit.noCache && profile.noCache === true && target.noCache === false) {
    violations.push(`caching cannot be re-enabled under profile "${profile.name}" (requires noCache: true)`);
  }

  for (const field of QUOTA_FIELDS) {
    const ceiling = profile.quotas[field];
    const current = target[field];
    if (ceiling !== undefined && current !== undefined && current !== null) {
      if (typeof current === 'number' && current > ceiling) {
        violations.push(`${field} (${current}) exceeds profile "${profile.name}" ceiling (${ceiling})`);
      }
    }
  }

  if (
    explicit.sandboxMemoryMb
    && typeof target.sandboxMemoryMb === 'number'
    && target.sandboxMemoryMb > profile.sandboxMemoryMb
  ) {
    violations.push(`sandboxMemoryMb (${target.sandboxMemoryMb}) exceeds profile "${profile.name}" ceiling (${profile.sandboxMemoryMb})`);
  }
  if (
    explicit.sandboxStackKb
    && typeof target.sandboxStackKb === 'number'
    && target.sandboxStackKb > profile.sandboxStackKb
  ) {
    violations.push(`sandboxStackKb (${target.sandboxStackKb}) exceeds profile "${profile.name}" ceiling (${profile.sandboxStackKb})`);
  }

  if (violations.length > 0) {
    throw new ComplianceError(
      COMPLIANCE_CODES.VIOLATION,
      `compliance profile "${profile.name}" violation: ${violations.join('; ')}`,
      { profile: profile.name, violations },
    );
  }

  // Apply floor defaults for unset or weaker-than-floor fields.
  target.sandbox = profile.sandbox;
  if (!explicit.sandboxMemoryMb || target.sandboxMemoryMb === undefined || target.sandboxMemoryMb === null) {
    target.sandboxMemoryMb = profile.sandboxMemoryMb;
  }
  if (!explicit.sandboxStackKb || target.sandboxStackKb === undefined || target.sandboxStackKb === null) {
    target.sandboxStackKb = profile.sandboxStackKb;
  }
  if (profile.policy === 'readonly' || !explicit.policy) {
    target.policy = profile.policy;
  }
  target.allowDestructive = false;
  target.allowCliPlugins = false;
  if (profile.redact) {
    target.redact = true;
  }
  if (profile.noCache) {
    target.noCache = true;
  }
  if (!target.fullExplicit && !target.compactExplicit && target.compact !== false) {
    target.compact = profile.compact;
  }
  for (const field of QUOTA_FIELDS) {
    if (target[field] === undefined || target[field] === null) {
      target[field] = profile.quotas[field];
    }
  }

  if (!skipAuditPresenceCheck) {
    if (profile.requireAuditLog && (!target.auditLog || String(target.auditLog).trim() === '')) {
      throw new ComplianceError(
        COMPLIANCE_CODES.AUDIT_REQUIRED,
        `profile "${profile.name}" requires an audit log (--audit-log <file> or CODEMODE_AUDIT_LOG)`,
        { profile: profile.name },
      );
    }
    if (profile.requirePersistentAuditKey) {
      const hasBinaryKey = hmacKey instanceof Uint8Array;
      const rawEnvKey = env?.MCP_AUDIT_HMAC_KEY;
      const hasEnvKey = typeof rawEnvKey === 'string' && rawEnvKey.trim() !== '';
      if (!hasBinaryKey && !hasEnvKey) {
        throw new ComplianceError(
          COMPLIANCE_CODES.AUDIT_REQUIRED,
          `profile "${profile.name}" requires persistent MCP_AUDIT_HMAC_KEY for offline verification`,
          { profile: profile.name },
        );
      }
      // Validate key format and minimum byte length early without exposing the key material.
      resolveAuditKey({ key: hasBinaryKey ? hmacKey : undefined, env });
    }
  }

  return profile;
}

function tighten(profileValue, explicitValue) {
  const hasProfile = typeof profileValue === 'number' && Number.isFinite(profileValue);
  const hasExplicit = typeof explicitValue === 'number' && Number.isFinite(explicitValue);
  if (hasProfile && hasExplicit) return Math.min(profileValue, explicitValue);
  if (hasExplicit) return explicitValue;
  if (hasProfile) return profileValue;
  return null;
}

/**
 * Evaluate an offline verifyAuditLog/verifyAuditContent result (with summary: true)
 * against a compliance profile and/or explicit per-run budget overrides.
 */
export function evaluateAuditCompliance(
  verifyResult,
  { profile = null, maxToolCalls = null, maxUpstreamBytes = null, maxDenied = null } = {},
) {
  const resolvedProfile = profile !== null && profile !== undefined
    ? (typeof profile === 'string' ? resolveComplianceProfile(profile) : resolveComplianceProfile(profile?.name))
    : null;

  const thresholds = {
    maxToolCalls: tighten(resolvedProfile?.quotas?.maxToolCalls, maxToolCalls),
    maxUpstreamBytes: tighten(resolvedProfile?.quotas?.maxUpstreamBytes, maxUpstreamBytes),
    maxDenied: tighten(resolvedProfile?.maxSessionDenied, maxDenied),
  };

  const violations = [];
  if (!verifyResult?.ok) {
    violations.push({
      code: verifyResult?.error?.code ?? COMPLIANCE_CODES.VIOLATION,
      message: verifyResult?.error?.message ?? 'audit log failed integrity verification',
    });
    return {
      compliant: false,
      profile: resolvedProfile?.name ?? null,
      thresholds,
      violations,
    };
  }

  const summary = verifyResult.summary;
  if (summary && typeof summary === 'object') {
    if (thresholds.maxToolCalls !== null && summary.maxCallsPerRun > thresholds.maxToolCalls) {
      violations.push({
        code: COMPLIANCE_CODES.BUDGET_EXCEEDED,
        message: `maxCallsPerRun (${summary.maxCallsPerRun}) exceeds budget (${thresholds.maxToolCalls})`,
        actual: summary.maxCallsPerRun,
        limit: thresholds.maxToolCalls,
      });
    }
    if (thresholds.maxUpstreamBytes !== null && summary.maxBytesPerRun > thresholds.maxUpstreamBytes) {
      violations.push({
        code: COMPLIANCE_CODES.BUDGET_EXCEEDED,
        message: `maxBytesPerRun (${summary.maxBytesPerRun}) exceeds budget (${thresholds.maxUpstreamBytes})`,
        actual: summary.maxBytesPerRun,
        limit: thresholds.maxUpstreamBytes,
      });
    }
    if (thresholds.maxDenied !== null && summary.deniedCount > thresholds.maxDenied) {
      violations.push({
        code: COMPLIANCE_CODES.BUDGET_EXCEEDED,
        message: `deniedCount (${summary.deniedCount}) exceeds limit (${thresholds.maxDenied})`,
        actual: summary.deniedCount,
        limit: thresholds.maxDenied,
      });
    }
  }

  return {
    compliant: violations.length === 0,
    profile: resolvedProfile?.name ?? null,
    thresholds,
    violations,
  };
}
