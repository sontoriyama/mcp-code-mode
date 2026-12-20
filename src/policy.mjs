// B6: destructive tool policy ("lo destructivo no va en código"): a tool whose
// upstream catalog declares annotations.destructiveHint: true is rejected before
// dispatch with a stable code unless the host opted in with --allow-destructive.
import { ToolCallError } from './core.mjs';

export const DESTRUCTIVE_TOOL_BLOCKED = 'DESTRUCTIVE_TOOL_BLOCKED';
export const DESTRUCTIVE_POLICY_UNVERIFIED = 'DESTRUCTIVE_POLICY_UNVERIFIED';

export class DestructiveToolBlockedError extends ToolCallError {
  constructor(toolName) {
    super(
      toolName,
      `tool "${toolName}" is declared destructive (annotations.destructiveHint: true) and is blocked inside code-mode programs by default; call it as a native MCP tool, or start the CLI/server with --allow-destructive to compose it in code`,
    );
    this.name = 'DestructiveToolBlockedError';
    this.code = DESTRUCTIVE_TOOL_BLOCKED;
  }
}

// Fail-closed: when the upstream catalog is unreachable we cannot know whether a
// tool is destructive, so an upstream call is rejected instead of assumed safe.
export class DestructivePolicyUnverifiedError extends ToolCallError {
  constructor(toolName) {
    super(
      toolName,
      `cannot verify annotations for tool "${toolName}" because the upstream catalog (tools/list) is unavailable; call it as a native MCP tool, retry when the upstream responds, or start with --allow-destructive`,
    );
    this.name = 'DestructivePolicyUnverifiedError';
    this.code = DESTRUCTIVE_POLICY_UNVERIFIED;
  }
}

export function isDestructiveAnnotations(annotations) {
  return Boolean(annotations && typeof annotations === 'object' && annotations.destructiveHint === true);
}

// Per-run state shared by the scoped tools and the callTool helper: it gates the
// call, records what happened and feeds `stats.policy` (absent when no
// destructive tool was attempted, so other envelopes stay unchanged).
export function createPolicyState({ allowDestructive = false } = {}) {
  const blocked = [];
  const unverified = [];
  let destructiveCalls = 0;
  const allowed = Boolean(allowDestructive);
  return {
    allowDestructive: allowed,
    check(toolName, annotations) {
      if (!isDestructiveAnnotations(annotations)) return;
      if (!allowed) {
        blocked.push(toolName);
        throw new DestructiveToolBlockedError(toolName);
      }
      destructiveCalls += 1;
    },
    unverified(toolName) {
      if (allowed) return;
      unverified.push(toolName);
      throw new DestructivePolicyUnverifiedError(toolName);
    },
    stats() {
      if (blocked.length === 0 && unverified.length === 0 && destructiveCalls === 0) return null;
      return {
        allowDestructive: allowed,
        ...(destructiveCalls > 0 ? { destructiveCalls } : {}),
        ...(blocked.length > 0 ? { blocked: [...blocked] } : {}),
        ...(unverified.length > 0 ? { unverified: [...unverified] } : {}),
      };
    },
  };
}

// One resolution rule for every call path: static/known annotations are checked
// synchronously; an upstream tool never listed triggers one lazy catalog listing,
// and if that listing failed for its alias the call fails closed.
// Alias of an upstream tool name (`mcp.<alias>.<tool>`), or null for other names.
export function mcpAliasOf(toolName) {
  const name = String(toolName);
  if (!name.startsWith('mcp.')) return null;
  const rest = name.slice(4);
  const dot = rest.indexOf('.');
  return dot > 0 ? rest.slice(0, dot) : rest;
}

export async function gateUpstreamTool({ policy, name, annotationsFor, ensureAnnotations }) {
  if (!policy) return;
  let annotations = typeof annotationsFor === 'function' ? annotationsFor(name) : undefined;
  if (annotations === undefined && typeof ensureAnnotations === 'function' && name.startsWith('mcp.')) {
    const failedAliases = await ensureAnnotations();
    annotations = annotationsFor(name);
    const alias = mcpAliasOf(name);
    if (annotations === undefined && failedAliases && alias !== null && failedAliases.has(alias)) {
      policy.unverified(name);
    }
  }
  policy.check(name, annotations ?? null);
}

// Per-tool flag exposed by list_tools for tools the policy cares about.
export function policyFlagsFor(annotations, { allowDestructive = false } = {}) {
  if (!isDestructiveAnnotations(annotations)) return null;
  return { destructive: true, policy: allowDestructive ? 'allowed' : 'blocked' };
}
