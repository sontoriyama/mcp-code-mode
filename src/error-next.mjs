// Single source of truth for the literal, actionable remedy of each runner error code.
// Every error envelope that carries a runner code exposes this string as `next`, and
// compactErrorHint() derives its prose from the same map so hints and errors never diverge.
export const ERROR_NEXT = Object.freeze({
  SPILL_OUTSIDE: 'Use a relative name inside --spill-dir/CODEMODE_OUT_DIR, e.g. spill.read("name").',
  READONLY_POLICY_BLOCKED: 'Drop --policy readonly/--preset read, or call a readOnlyHint tool.',
  DESTRUCTIVE_TOOL_BLOCKED: 'Call it natively or pass --allow-destructive.',
  DESTRUCTIVE_POLICY_UNVERIFIED: 'Fix the upstream tools/list response or pass --allow-destructive.',
  EXEC_POLICY_DENIED: 'Adjust --allow-exec/--deny-exec to permit the resolved executable.',
  TOOL_DENIED: 'Adjust --allow-tools/--deny-tools to permit the tool.',
  UNKNOWN_MCP_ALIAS: 'Pass the alias via --mcp-config/--mcp and check server aliases.',
  NOT_AVAILABLE: 'Wait for the upstream MCP server or check its --mcp-config/--mcp.',
  QUOTA_TOOL_CALLS: 'Raise --max-tool-calls or make fewer tool calls.',
  QUOTA_UPSTREAM_BYTES: 'Raise --max-upstream-bytes or fetch smaller payloads.',
  QUOTA_INFLIGHT: 'Raise --max-inflight or lower mapBounded/tool concurrency.',
  SUBCALL_TIMEOUT: 'Raise --subcall-timeout-ms or narrow the sub-call.',
  SANDBOX_UNAVAILABLE: 'Install the QuickJS peers or drop --sandbox quickjs.',
  SANDBOX_ESCAPE_BLOCKED: 'Use only tools.*, spill, state and allowed helpers in --sandbox quickjs.',
  SANDBOX_CONFIG_ERROR: 'Check --sandbox/--sandbox-memory-mb/--sandbox-stack-kb values.',
  SANDBOX_IMPORT_ERROR: 'Export default a single file without imports, or pass an async body.',
  STATE_LIMIT_EXCEEDED: 'Delete unused state keys or spill large payloads with spill.save.',
  TIMEOUT: 'Raise --timeout-ms or reduce fan-out and blocking loops.',
  MCP_LOOP_DETECTED: 'Unset MCP_CODE_MODE_HOP_COUNT; run it as a top-level server.',
  WRITE_PLAN_INVALID: 'Fix the plan schema/fields and re-validate with --verify-plan.',
  WRITE_PLAN_EXPIRED: 'Create a fresh signed WritePlan (expiresAt within TTL) and retry.',
  WRITE_PLAN_TAMPERED: 'Recreate and re-sign the WritePlan; do not edit a signed plan.',
  WRITE_PLAN_SIGNATURE_REQUIRED: 'Seal the plan with the host audit key (HMAC) before --execute-plan.',
  WRITE_PLAN_ALREADY_EXECUTED: 'Use a new planId; a WritePlan executes at most once.',
  STALE_WRITE_PLAN: 'Re-read the resource, rebuild the plan with fresh sha256, re-sign.',
  PRECONDITION_UNVERIFIED: 'Ensure preconditions are readOnlyHint tools and the upstream responds.',
  WRITE_PLAN_DISPATCH_ERROR: 'Reconcile the upstream side effect before retrying with a new plan.',
});

export function errorNext(code) {
  if (typeof code !== 'string') return undefined;
  if (!Object.prototype.hasOwnProperty.call(ERROR_NEXT, code)) return undefined;
  return ERROR_NEXT[code];
}
