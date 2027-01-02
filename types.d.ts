// Hand-written types for @sontoriyama/mcp-code-mode/lib — no build step, no code generation.
// See docs/lib.md for what is stable.

/** Transport config for one MCP upstream, exactly as `--mcp-config` takes it. */
export interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export type SandboxMode = 'none' | 'quickjs';
export type PolicyMode = 'default' | 'readonly';
export type ComplianceProfileName = 'ci-readonly' | 'team-safe' | 'audit-strict';

export interface MapBoundedOptions {
  /** Optional external AbortSignal; aborting it immediately cancels the batch even when `settle` is `true`. */
  signal?: AbortSignal;
  /** When `true`, collect `{ ok: true, value }` or `{ ok: false, error }` per item without aborting sibling items. Default `false` (fail-fast). */
  settle?: boolean;
}

export interface MapBoundedSettledError {
  name: string;
  message: string;
  code?: string | number;
  toolName?: string;
}

export type MapBoundedSettledResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: MapBoundedSettledError };

/**
 * Bounded in-RAM session scratchpad exposed as `state` inside code-mode programs.
 * Memory-only (never written to disk), JSON-cloned on read/write, capped at 64 keys and 2 MiB total.
 * Persists across `run_code` calls within a single stdio or HTTP MCP session and is isolated between HTTP sessions.
 */
export interface SessionState {
  get<T = unknown>(key: string): T | undefined;
  set(key: string, value: unknown): void;
  delete(key: string): boolean;
  keys(): string[];
  clear(): void;
}

export interface SandboxOptions {
  /** QuickJS heap memory limit in MiB (8..1024). Default 64. */
  memoryMb?: number;
  /** QuickJS heap memory limit in bytes (takes precedence over `memoryMb`). */
  memoryLimitBytes?: number;
  /** QuickJS max stack size in KiB (64..8192). Default 512. */
  stackKb?: number;
  /** QuickJS max stack size in bytes (takes precedence over `stackKb`). */
  maxStackSizeBytes?: number;
  /** Hard byte cap for guest->host JSON bridge payloads (64 KiB..10 MiB). */
  maxBridgeBytes?: number;
  /** Pre-loaded QuickJSWASMModule (or async factory returning one) to avoid dynamic import(). */
  provider?: unknown;
}

export interface ExecToolOptions {
  /** Per-call timeout in milliseconds (default 180000). */
  timeout?: number;
  /** Optional AbortSignal to cancel the spawned process. */
  signal?: AbortSignal;
  /** Optional working directory for the spawned process (non-empty string). */
  cwd?: string;
}

export interface ExecResultOptions extends ExecToolOptions {
  /** Optional cap for combined captured stdout+stderr bytes (positive integer, capped at 64 MiB). */
  maxBytes?: number;
}

/** Monomorphic result returned by `execResult(...)` for exit 0, exit != 0, and child-signal terminations. */
export interface ExecResult {
  ok: boolean;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  truncated: boolean;
}

export interface RunProgramConfig {
  /** Path to an mcp.json-style config; merged before `mcpServers`. */
  mcpConfigPath?: string;
  /** Inline upstreams, keyed by alias (what `--mcp "alias=cmd"` produces). */
  mcpServers?: Record<string, McpServerConfig>;
  /** Built-in plugin names, e.g. `['gh', 'engram']` (equivalent to `--plugins`). */
  plugins?: string[];
  /** Level A declarative JSON pack paths or descriptors (`--pack`). */
  packs?: Array<string | { path: string; allowManifest?: boolean; confinedRoot?: string }>;
  /** Extra declarative projection profiles applied at the LLM-facing envelope boundary. */
  projectionProfiles?: Array<Record<string, unknown>>;
  /** Programmatic tool manifest (equivalent to `--manifest`). */
  manifestPath?: string;
  /** Allow-list; `null`/absent allows everything, `[]` allows nothing (`--allow-tools`). */
  allowTools?: string[] | null;
  /** Deny-list (exact, `prefix*`, `*suffix`, `*substr*`; patterns without `.` also match the short tool name after the last `.`); always overrides `allowTools` (`--deny-tools`). */
  denyTools?: string[] | null;
  /** Exclude entire MCP server aliases (equivalent to `denyTools: ['mcp.<alias>.*']`, validated with `validateMcpAlias`); any 100%-denied MCP server is never spawned (`--deny-servers`). */
  denyServers?: string[] | null;
  /** Wall-clock budget for the whole program. Default 120000. */
  timeoutMs?: number;
  /** Opt-in quota: max tool sub-calls per run (positive integer >= 1). Off when omitted. */
  maxToolCalls?: number;
  /** Opt-in quota: max upstream payload bytes received per run (positive integer >= 1). Off when omitted. */
  maxUpstreamBytes?: number;
  /** Opt-in quota: max concurrent sub-calls; excess attempts reject before dispatch with `QUOTA_INFLIGHT`. */
  maxInflight?: number;
  /** Opt-in per-sub-call timeout in ms (positive integer >= 1); aborts only that sub-call (`SUBCALL_TIMEOUT`). */
  subcallTimeoutMs?: number;
  /** Envelope size budget in characters before spilling (`CODEMODE_MAX_OUTPUT_CHARS`). */
  maxChars?: number;
  /** Spill directory; defaults to the same resolution the CLI uses. */
  outDir?: string;
  /** Alias of `outDir` kept for CLI parity (`--spill-dir`). */
  spillDir?: string;
  /** Always write the full output to a spill file (`--always-spill`). */
  alwaysSpill?: boolean;
  /** Disable all disk spills for this run (`--no-spill` / `CODEMODE_NO_SPILL=1`); output is never projected under `--no-spill`. */
  noSpill?: boolean;
  /** Emit compact envelope omitting version, timestamps, and stats (`--compact`; default `true` when `policy` is `'readonly'`). */
  compact?: boolean;
  /** Emit full canonical debug envelope with version, timestamps, and stats (`--full` / `verbose: true`; overrides `compact`). */
  verbose?: boolean;
  /** Scrub secrets from spills and bounded previews (`--redact=off` disables; default on). */
  redact?: boolean;
  /** Project-specific redaction patterns (repeatable `--redact-pattern <regex>`); each match becomes `[redacted]`. */
  redactPatterns?: Array<string | RegExp>;
  /** Rows kept in `stats.calls` (top-N by duration; default 20, `0` disables `stats.calls`/`stats.callsSummary`, `--call-trace-limit`). Host-owned: never a `run_code` argument. */
  callTraceLimit?: number;
  /** Execution policy (`--policy`): `'default'` blocks `destructiveHint: true` unless `allowDestructive` is true; `'readonly'` allows only tools declaring `annotations.readOnlyHint: true` or listed in `readOnlyTools` (incompatible with `allowDestructive: true`). Host-owned. */
  policy?: PolicyMode;
  /** Tools treated as read-only under `policy: 'readonly'` when upstream servers omit annotations (e.g. `['cbm:search_graph,get_architecture']` or `['cbm:*']`; never overrides `destructiveHint: true`). */
  readOnlyTools?: string[] | string | null;
  /** Executables permitted for `execTool`/`execJson`/`execResult` (`--allow-exec`; precedence `denyExec > allowExec > policy`, matched by executable name/path, never by `toolName`). */
  allowExec?: string[] | string | null;
  /** Executables denied for `execTool`/`execJson`/`execResult` (`--deny-exec`; always overrides `allowExec`, rejects with `EXEC_POLICY_DENIED`). */
  denyExec?: string[] | string | null;
  /** Allow tools declaring `annotations.destructiveHint: true` inside programs (`--allow-destructive`; default blocked). Host-owned: never a `run_code` argument. */
  allowDestructive?: boolean;
  /** Include stack traces in the envelope error (`--include-stack`). */
  includeStack?: boolean;
  /** Program label in the envelope; defaults to `inline` or the file's basename. */
  label?: string;
  /** Cancels the run; the envelope reports `cancelled: true`. */
  signal?: AbortSignal;
  /** Read-only tool-result cache directory (`--cache`). */
  cacheDir?: string;
  /** Cache entry TTL in milliseconds (`--cache-ttl`, in seconds, times 1000). */
  cacheTtlMs?: number;
  /** Bypass the cache entirely (`--no-cache`). */
  noCache?: boolean;
  /** Append one NDJSON receipt per tool sub-call (file mode 0600; host-side only, no payloads). */
  auditLogPath?: string;
  /** Called with each receipt; errors are swallowed. */
  onAuditReceipt?: (receipt: Record<string, unknown>) => void | Promise<void>;
  /** Host-injected actor label stored in receipts. */
  auditActor?: string;
  /** Receives sink/hook failure diagnostics (never raw data). */
  onAuditError?: (message: string) => void;
  /** HMAC key (>= 32 bytes) for argsHash and receiptMac; defaults to MCP_AUDIT_HMAC_KEY or an ephemeral key. */
  auditHmacKey?: Uint8Array;
  /** Execution isolation mode (`--sandbox`). Default `'none'`. */
  sandbox?: SandboxMode;
  /** Optional configuration when `sandbox` is `'quickjs'`. */
  sandboxOptions?: SandboxOptions;
  /** Explicitly opt in to host CLI plugins when `sandbox` is `'quickjs'` (`--allow-cli-plugins`). */
  allowCliPlugins?: boolean;
  /** Fold ARIA snapshots in the LLM-facing envelope result. Library default: `false` (opt-in). */
  project?: boolean;
  /** Monotonic compliance profile floor (`--profile`). */
  profile?: ComplianceProfileName;
}

export interface CacheStats {
  hits: number;
  misses: number;
  ageMs?: number;
  cacheableTools?: number;
  note?: string;
}

export interface EnvelopeContextStats {
  /** UTF-16 code units of upstream tool payloads read during the run (measured). */
  upstreamChars: number;
  /** UTF-16 code units of the envelope actually produced (measured). */
  returnedChars: number;
  /** `max` when `returnedChars` is the stdout cap, so `avoidedChars` is a lower bound. */
  returnedCharsBound?: 'max';
  /** `max(0, upstreamChars - returnedChars)` (measured). */
  avoidedChars: number;
  /** `avoidedChars / upstreamChars` in `0..1`, rounded to 3 decimals (`0` when `upstreamChars` is 0); always present when `context` is. */
  compressionRatio: number;
}

export interface EnvelopeTokenStats {
  /** `round(avoidedChars / charsPerToken)`; a declared heuristic, never a measured token count. */
  estimate: number;
  charsPerToken: number;
  /** The conversion rule, e.g. `chars/4`. */
  method: string;
  /** Present when the estimate is derived from a capped stdout, so the real saving is larger. */
  bound?: 'min';
}

export interface EnvelopeStats {
  toolCalls: number;
  turnsSaved: number;
  durationMs: number;
  /** Present only when a call cache is configured. */
  cache?: CacheStats;
  /** Measured context reduction; present when upstream payloads were read. */
  context?: EnvelopeContextStats;
  /** Declared estimate derived from `context.avoidedChars`; never a raw token count. */
  tokens?: EnvelopeTokenStats;
  /** Cross-run session stats; only when the host supplied a session tracker. */
  session?: Record<string, unknown>;
  /** The N slowest nested tool calls; present only when at least one call completed. */
  calls?: ToolCallTraceRow[];
  /** Aggregates over every completed nested call, including the omitted ones. */
  callsSummary?: ToolCallTraceSummary;
  /** Present only when secret redaction scrubbed at least one match (`--redact`, on by default). */
  redaction?: { count: number };
  /** Present only when a call was blocked or unverified by the active policy, or a destructive tool ran under `allowDestructive`. */
  policy?: {
    /** Present when `policy` is not `'default'` (e.g. `'readonly'`). */
    mode?: PolicyMode;
    allowDestructive: boolean;
    destructiveCalls?: number;
    blocked?: string[];
    /** Calls rejected because the upstream catalog was unreadable (`DESTRUCTIVE_POLICY_UNVERIFIED` or `READONLY_POLICY_BLOCKED`). */
    unverified?: string[];
  };
}

export interface ToolCallTraceRow {
  /** Namespace path before the last dot (`mcp.<alias>`), or `''` for a flat tool name. */
  alias: string;
  tool: string;
  /** Wall-clock duration of the call in milliseconds (> 0). */
  durationMs: number;
  bytesIn: number;
  bytesOut: number;
  /** True when the result carries a spill reference (`spill.path`). */
  spilled: boolean;
}

export interface ToolCallTraceSummary {
  /** Completed calls only: a sub-call that throws or is aborted leaves no row, so this can be lower than `stats.toolCalls`. */
  total: number;
  limit: number;
  omitted: number;
  durationMs: number;
  bytesIn: number;
  bytesOut: number;
  spilled: number;
}

export interface EnvelopeError {
  kind: string;
  name?: string;
  /** Stable code when the error carries one (quota codes, `TOOL_DENIED`, `DESTRUCTIVE_TOOL_BLOCKED`, `READONLY_POLICY_BLOCKED`, sandbox codes). */
  code?: string;
  /** Tool name for `kind: "tool-call"` errors. */
  toolName?: string;
  message: string;
  stack?: string;
  /** 1-based line in the user program (runtime/syntax errors, when determinable). */
  line?: number;
  /** 1-based column in the user program (runtime/syntax errors, when determinable). */
  column?: number;
}

export interface TruncationPreview {
  /** Beginning of the truncated payload. */
  head: string;
  /** End of the truncated payload. */
  tail: string;
  /** UTF-16 code units omitted between head and tail of the preview source (result string or serialized result/error message). */
  omittedChars: number;
  /** UTF-8 bytes omitted between head and tail of that preview source (not the outer envelope JSON). */
  omittedBytes: number;
}

export interface ResultShape {
  type: string;
  length?: number;
  keys?: string[];
  truncatedKeys?: boolean;
  itemKeys?: string[];
  truncatedItemKeys?: boolean;
}

export interface EnvelopeSavings {
  /** Upstream payload bytes (program modes) or captured raw output bytes (`wrap`). */
  rawBytes: number;
  /** UTF-8 bytes of the delivered JSON payload including `savings`. */
  sentBytes: number;
  /** `rawBytes - sentBytes`, always > 0 when present. */
  avoided: number;
}

export interface CodeModeEnvelope {
  ok: boolean;
  /** Additive response-envelope marker; program envelopes always carry `'json'` (the `'passthrough'` wrapper is `WrapPassthroughEnvelope`). */
  envelope?: 'json';
  version: string;
  program: string;
  /** Present when executed inside an optional sandbox (e.g. `'quickjs'`). */
  sandbox?: SandboxMode;
  startedAt: string;
  finishedAt: string;
  logs: string[];
  result?: unknown;
  /** Bounded preview of `result` when the envelope was spilled and budget allows. */
  resultHead?: string;
  /** True when `resultHead` was truncated to fit the budget. */
  resultHeadIsPartial?: boolean;
  /** Cheap deterministic shape of `result` when spilled and budget allows. */
  resultShape?: ResultShape;
  error?: EnvelopeError;
  /** Additive mirror of `error.code` when the error carries a known runner code. */
  code?: string;
  /** Additive literal single-line remedy from `src/error-next.mjs` (`ERROR_NEXT`). */
  next?: string;
  /** Additive UTF-8 byte savings; present only when `avoided > 0`. */
  savings?: EnvelopeSavings;
  timedOut?: boolean;
  cancelled?: boolean;
  /** Upstream aliases that could not be reached during this run. */
  unavailable?: string[];
  stats: EnvelopeStats;
  /** Present when the ARIA/Playwright projector folded part of `result`. */
  projection?: EnvelopeProjection;
  /** Present only when at least one host-side quota was configured. */
  quota?: {
    limits: {
      maxToolCalls?: number;
      maxUpstreamBytes?: number;
      maxInflight?: number;
      subcallTimeoutMs?: number;
    };
    used: { toolCalls: number; upstreamBytes: number };
    inflightPeak: number;
    rejected: { toolCalls: number; upstreamBytes: number; inflight: number; timeouts: number };
  };
  /** Present when the full output was written to disk. */
  spill?: { path: string };
  /** Present when the envelope was bounded to `maxChars`. */
  truncated?: boolean;
  /** Head/tail preview and omitted counts when the output was truncated. */
  truncation?: TruncationPreview;
  /** How to page the spilled output, when truncated. */
  hint?: string;
}

export interface CompactEnvelope {
  ok: boolean;
  /** Additive response-envelope marker; compact envelopes always carry `'json'` (the `'passthrough'` wrapper is `WrapPassthroughEnvelope`). */
  envelope?: 'json';
  sandbox?: SandboxMode;
  logs?: string[];
  result?: unknown;
  resultHead?: string;
  resultHeadIsPartial?: boolean;
  resultShape?: ResultShape;
  error?: EnvelopeError;
  /** Additive mirror of `error.code` when the error carries a known runner code. */
  code?: string;
  /** Additive literal single-line remedy from `src/error-next.mjs` (`ERROR_NEXT`). */
  next?: string;
  /** Additive UTF-8 byte savings; present only when `avoided > 0`. */
  savings?: EnvelopeSavings;
  /** Optional single-line actionable hint on error or truncation. */
  hint?: string;
  timedOut?: boolean;
  cancelled?: boolean;
  unavailable?: string[];
  unavailableCount?: number;
  quota?: CodeModeEnvelope['quota'];
  /** Present when secret redaction scrubbed at least one match. */
  redacted?: number;
  spill?: { path: string };
  truncated?: boolean;
  truncation?: TruncationPreview;
  totalChars?: number;
  maxChars?: number;
  totalBytes?: number;
  maxBytes?: number;
}

/** JSON envelope emitted by `--format json` around wrap passthrough output. */
export interface WrapPassthroughEnvelope {
  ok: boolean;
  envelope: 'passthrough';
  /** Always true: the wrapped command's streams travel inside `stdout`/`stderr`. */
  passthrough: true;
  recipe: 'wrap';
  /** Scrubbed, truncated command label of the wrapped process. */
  command: string;
  exitCode: number;
  /** Signal that terminated the wrapped process, when any. */
  signal?: string;
  /** Present when the wrapped process timed out. */
  timedOut?: boolean;
  /** Raw byte length of the wrapped command's combined stdout and stderr (`stdoutBytes + stderrBytes`). */
  bytes: number;
  /** Raw captured stdout byte count (before UTF-8 decoding or redaction). */
  stdoutBytes: number;
  /** Raw captured stderr byte count (before UTF-8 decoding or redaction). */
  stderrBytes: number;
  /** Number of secrets scrubbed from the wrapped streams; present only when > 0. */
  redacted?: number;
  /** True when the captured raw bytes were not valid UTF-8 and `stdout`/`stderr` are lossy. */
  lossyUtf8?: boolean;
  stdout: string;
  stderr: string;
}

/** JSON envelope emitted by `mcp-code-mode digest <file>` (always one envelope, <= 4096 serialized bytes). */
export interface DigestEnvelope {
  ok: true;
  envelope: 'json';
  /** File path exactly as passed on the command line. */
  file: string;
  language: 'javascript' | 'python' | 'go' | 'rust' | 'text';
  /** Full file size in bytes (even when the read was bounded). */
  bytes: number;
  lines: number;
  /** Present when the file was larger than DIGEST_MAX_INPUT_BYTES (2 MiB) and only the head was read. */
  truncated?: true;
  exports: { name: string; kind: string; line: number }[];
  signatures: { name: string; line: number; signature: string; complexity: number; exported: boolean }[];
  complexity: { total: number; max: number };
  blocks: { name: string; kind: string; line: number; endLine: number }[];
  /** Exact UTF-8 byte length of this payload's serialized JSON (always <= 4096). */
  digestBytes: number;
  omitted: { exports: number; signatures: number; blocks: number; markers: number };
}

/**
 * Local warm-start daemon (`mcp-code-mode daemon start|stop|status`, `--daemon <args...>`).
 * One NDJSON request and one NDJSON response per connection over a Unix domain socket
 * (POSIX) or a named pipe `\\.\pipe\mcp-code-mode-daemon-<hex>` (Windows); never TCP.
 */
export type DaemonErrorCode =
  | 'DAEMON_UNAUTHORIZED'
  | 'DAEMON_BAD_REQUEST'
  | 'DAEMON_BUSY'
  | 'DAEMON_FORWARD_REJECTED'
  | 'DAEMON_NOT_RUNNING'
  | 'DAEMON_ALREADY_RUNNING'
  | 'DAEMON_BAD_DIR'
  | 'DAEMON_BAD_PATH'
  | 'DAEMON_TIMEOUT'
  | 'DAEMON_CLIENT_ERROR';

/** One NDJSON request; capped at 1 MiB (`DAEMON_MAX_REQUEST_BYTES`). */
export interface DaemonRequest {
  v: 1;
  /** Random 32-byte hex token read from the per-endpoint `daemon-<hash>.token` (0600) beside the socket. */
  token: string;
  /** Default `'run'`. */
  method?: 'run' | 'status' | 'shutdown';
  /** CLI argv forwarded to `runCliMain` (`method: 'run'`). */
  argv?: string[];
  /** Working directory for the job (non-empty string). */
  cwd?: string;
  /** Environment for the job (string values only; never written to disk by the daemon). */
  env?: Record<string, string>;
}

/** JSON payload printed by `mcp-code-mode daemon status` (one line; `--json` accepted). */
export interface DaemonStatus {
  ok: true;
  pid: number;
  startedAt: string;
  version: string | null;
  /** Unix socket path on POSIX; named pipe (`\\.\pipe\...`) on Windows. */
  socket: string;
  jobs: number;
  queue: number;
  running: boolean;
  lastActivityAt: number;
  idleMs: number;
}

/** One NDJSON response. `stdout`/`stderr` are each capped at 4 MiB (`DAEMON_MAX_OUTPUT_BYTES`). */
export type DaemonResponse =
  | {
      ok: true;
      exitCode: number;
      stdout: string;
      stdoutEncoding?: 'utf8' | 'base64';
      stderr: string;
      stderrEncoding?: 'utf8' | 'base64';
      stdoutTruncated: boolean;
      stderrTruncated: boolean;
    }
  | { ok: true; shuttingDown: true }
  | { ok: false; code: DaemonErrorCode; error: string; socket?: string };

export declare const DAEMON_PROTOCOL_VERSION: 1;
export declare const DAEMON_MAX_REQUEST_BYTES: number;
export declare const DAEMON_MAX_OUTPUT_BYTES: number;
export declare const DAEMON_MAX_QUEUE: number;
export declare const DAEMON_DEFAULT_IDLE_MS: number;
export declare const DAEMON_SOCKET_ENV: 'CODEMODE_DAEMON_SOCKET';
export declare const DAEMON_CODES: Readonly<{
  UNAUTHORIZED: 'DAEMON_UNAUTHORIZED';
  BAD_REQUEST: 'DAEMON_BAD_REQUEST';
  BUSY: 'DAEMON_BUSY';
  FORWARD_REJECTED: 'DAEMON_FORWARD_REJECTED';
  NOT_RUNNING: 'DAEMON_NOT_RUNNING';
  ALREADY_RUNNING: 'DAEMON_ALREADY_RUNNING';
  BAD_DIR: 'DAEMON_BAD_DIR';
  BAD_PATH: 'DAEMON_BAD_PATH';
  TIMEOUT: 'DAEMON_TIMEOUT';
  CLIENT_ERROR: 'DAEMON_CLIENT_ERROR';
}>;

export interface SpillReadResult {
  text: string;
  totalChars: number;
  offset: number;
  truncated: boolean;
  nextOffset: number | null;
}

export interface SpillSaveResult {
  /** Absolute path of the saved artifact inside the spill directory. */
  path: string;
  /** File name (`save-<label>-<stamp>-<pid>-<hex>.json`), usable with spill.read/grep `{ name }`. */
  name: string;
  /** Absolute path of the line-oriented raw sibling file inside `<outDir>/raw/`. */
  rawPath?: string;
  /** Sanitized label actually used in the file name. */
  label: string;
  /** Bytes written to disk (JSON wrapper included). */
  bytes: number;
  /** Characters of the (redacted) payload text. */
  chars: number;
  /** Lines of the (redacted) payload text. */
  lines: number;
  /** Secrets replaced with `[redacted]` before writing (0 with --redact=off). */
  redactions: number;
}

/**
 * Program-facing `spill` helper. `save` throws under --no-spill, when the payload is over
 * CODEMODE_SPILL_SAVE_MAX_BYTES (default 8 MiB; under --sandbox quickjs the bridge limit
 * max(64 KiB, maxChars*4) applies first) and after CODEMODE_SPILL_SAVE_MAX_COUNT saves per run (default 20). The saved file is `{ ok, kind: 'spill.save',
 * label, savedAt, payload }` and is listed, grepped, read and pruned like any other spill.
 */
export interface SpillHelper {
  /** Spill directory (not exposed inside --sandbox quickjs). */
  readonly dir?: string;
  read(nameOrPathOrOpts?: string | { name?: string; path?: string; offset?: number; maxChars?: number }): unknown;
  list(opts?: { limit?: number; sinceMs?: number }): Array<{ name: string; path: string; bytes: number; mtimeMs: number; program: string }>;
  grep(opts: { pattern: string; name?: string; path?: string; all?: boolean; flags?: string; maxMatches?: number; limit?: number; contextChars?: number; offsetsOnly?: boolean }): SpillGrepResult;
  save(payload: unknown, label?: string): SpillSaveResult;
}

export interface SpillGrepMatch {
  file?: string;
  offset: number;
  match?: string;
  before?: string;
  after?: string;
}

export interface SpillGrepResult {
  matches: SpillGrepMatch[];
  returned: number;
  truncated: boolean;
  windowed: boolean;
  totalChars?: number | null;
  filesSearched?: number;
  all?: boolean;
  payloadTruncated?: boolean;
  droppedMatches?: number;
  hint?: string;
}

export interface RunProgramOptions {
  /** Inline program source. Mutually exclusive with `file`. */
  code?: string;
  /** Program file path. Mutually exclusive with `code`. */
  file?: string;
  /** `args` visible to the program. Must be JSON-serialisable. */
  args?: Record<string, unknown>;
  config?: RunProgramConfig;
}

export interface VerifyAuditOptions {
  /** Primary HMAC key (>= 32 bytes). */
  hmacKey?: Uint8Array;
  /** Additional HMAC keys (>= 32 bytes each) for verifying logs across key-rotation epochs. */
  hmacKeys?: Uint8Array[];
  /** Environment dictionary providing `MCP_AUDIT_HMAC_KEY` and/or comma-separated `MCP_AUDIT_HMAC_KEYS`. */
  env?: Record<string, string | undefined>;
  /** Maximum audit file byte size allowed by `verifyAuditLog` (default 256 MiB). */
  maxBytes?: number;
}

export interface AuditVerificationError {
  code: string;
  line: number;
  message: string;
  runId?: string;
  callId?: number;
  previousLine?: number;
  missingCallId?: number;
  maxCallId?: number;
  receiptKeyId?: string;
  configuredKeyIds?: string[];
}

export type VerifyAuditContentResult =
  | {
      ok: true;
      schemaVersion: number;
      receipts: number;
      runs: number;
      keyIds: string[];
    }
  | {
      ok: false;
      schemaVersion: number;
      verifiedReceipts: number;
      error: AuditVerificationError;
    };

export type VerifyAuditLogResult = VerifyAuditContentResult & { file: string };

export declare const AUDIT_SCHEMA_VERSION: 1;
export declare const AUDIT_VERIFY_CODES: Readonly<{
  KEY_REQUIRED: 'AUDIT_KEY_REQUIRED';
  KEY_INVALID: 'AUDIT_KEY_INVALID';
  FILE_ERROR: 'AUDIT_FILE_ERROR';
  INVALID_JSON: 'AUDIT_INVALID_JSON';
  INVALID_SCHEMA: 'AUDIT_INVALID_SCHEMA';
  UNSIGNED_RECEIPT: 'AUDIT_UNSIGNED_RECEIPT';
  KEY_ID_MISMATCH: 'AUDIT_KEY_ID_MISMATCH';
  HMAC_MISMATCH: 'AUDIT_HMAC_MISMATCH';
  DUPLICATE_CALL_ID: 'AUDIT_DUPLICATE_CALL_ID';
  MISSING_CALL_ID: 'AUDIT_MISSING_CALL_ID';
}>;

export declare function computeAuditKeyId(key: Uint8Array): string;
export declare function computeReceiptMac(key: Uint8Array, receipt: Record<string, unknown>): string;
export declare function verifyAuditContent(ndjsonText: string, options?: VerifyAuditOptions): VerifyAuditContentResult;
export declare function verifyAuditLog(filePath: string, options?: VerifyAuditOptions): VerifyAuditLogResult;

/**
 * Runs one code-mode program in-process and resolves with the envelope the CLI
 * would have printed. Never writes to stdout, stderr, or process state.
 *
 * Throws a `TypeError` when neither or both of `code` and `file` are given.
 */
export declare function runProgram(options: RunProgramOptions): Promise<{ envelope: CodeModeEnvelope }>;

/** Projection metadata added to an envelope when a payload was folded or trimmed. */
export interface EnvelopeProjection {
  kind: string;
  kinds?: string[];
  beforeChars: number;
  afterChars: number;
  foldedNodes: number;
  foldedRows?: number;
  trimmedDocs?: number;
}

/** Result of projecting a Playwright ARIA snapshot (role/name/ref/states kept). */
export declare function projectAriaSnapshot(text: string, options?: ProjectorOptions): ProjectedSnapshot;
/** True when a string looks like a Playwright ARIA snapshot tree. */
export declare function isAriaSnapshot(text: string): boolean;
/** True when a value is a homogeneous array of plain objects exceeding `maxRows`. */
export declare function isTabularResult(value: unknown, options?: ProjectorOptions): boolean;
/** Projects a homogeneous array of SQL/tabular rows into a bounded summary object. */
export declare function projectTabularResult(rows: unknown, options?: ProjectorOptions): ProjectedTabular;
/** True when a string looks like a long fetched HTML or Markdown document. */
export declare function isFetchDocument(text: string, options?: ProjectorOptions): boolean;
/** Deterministically trims a long HTML or Markdown document while keeping title, URL, headings, and key links. */
export declare function projectFetchDocument(text: string, options?: ProjectorOptions): ProjectedDocument;
/** Applies a Level A declarative projection profile (`keepFields` or `dropFields`, bounds) to an object or array. */
export declare function projectDeclarativeProfile(value: unknown, profile: Record<string, unknown>): { value: unknown; changed: boolean; stats: { inputChars: number; outputChars: number; foldedFields: number; foldedItems: number } };
/** Projects every ARIA snapshot, tabular SQL array, or long fetch document found in a JSON-serialisable value. */
export declare function projectPayload(value: unknown, options?: ProjectorOptions): ProjectedPayload;
/** Explicit opt-in alias of `projectPayload` for hosts and scripts. */
export declare function projectResponse(value: unknown, options?: ProjectorOptions): ProjectedPayload;
/** Applies projection to an envelope's `result`, returning the projected envelope plus its projection metadata. */
export declare function projectEnvelopeResult(envelope: CodeModeEnvelope, options?: ProjectorOptions): { envelope: CodeModeEnvelope; changed: boolean; projection: EnvelopeProjection | null };

/** Projector options for ARIA, tabular SQL, and fetch document projection. */
export interface ProjectorOptions {
  maxRows?: number;
  maxColumns?: number;
  maxCellChars?: number;
  columns?: string[];
  minDocumentChars?: number;
  maxOutputChars?: number;
  maxLinks?: number;
  [key: string]: unknown;
}

/** Result of projecting one ARIA snapshot string. */
export interface ProjectedSnapshot {
  text: string;
  changed: boolean;
  stats: { inputChars: number; outputChars: number; inputLines: number; outputLines: number; foldedNodes: number };
}

/** Result of projecting a tabular SQL row array. */
export interface ProjectedTabular {
  value: unknown;
  changed: boolean;
  stats: {
    inputChars: number;
    outputChars: number;
    rowCount: number;
    shownRows: number;
    foldedRows: number;
    columns: number;
    omittedColumns: number;
  };
}

/** Result of trimming a long HTML or Markdown fetch document. */
export interface ProjectedDocument {
  text: string;
  changed: boolean;
  stats: { inputChars: number; outputChars: number; kind: 'html' | 'markdown' | null; linksKept: number };
}

/** Result of projecting a JSON value. */
export interface ProjectedPayload {
  value: unknown;
  changed: boolean;
  kind: string | null;
  kinds: string[];
  stats: { beforeChars: number; afterChars: number; foldedNodes: number; foldedRows: number; trimmedDocs: number };
}

/** Deterministic error code when an upstream MCP server is unavailable or in backoff. */
export declare const NOT_AVAILABLE: 'NOT_AVAILABLE';

/** Error thrown when an upstream MCP server is unavailable or in backoff. */
export declare class NotAvailableError extends Error {
  code: 'NOT_AVAILABLE';
  toolName: string;
  alias: string;
  reason?: string;
  constructor(toolName: string, alias: string, reason?: string | null);
}

/** Supported Level B external ESM plugin contract version. */
export declare const SUPPORTED_PLUGIN_API_VERSION: 1;

export interface PluginCapabilities {
  requiresExec: boolean;
  requiresNetwork: boolean;
}

export interface PluginProjector {
  name: string;
  plugin: string;
  match: (node: unknown, toolContext?: Record<string, unknown> | null) => boolean;
  project: (node: unknown, options?: ProjectorOptions) => {
    value: unknown;
    changed: boolean;
    stats?: { inputChars?: number; outputChars?: number; foldedNodes?: number };
  };
}

/** Validate a Level B external ESM plugin module against apiVersion 1. */
export declare function validatePluginContract(mod: unknown, opts?: Record<string, unknown>): {
  ok: true;
  plugin: {
    apiVersion: 1;
    name: string;
    path: string;
    capabilities: PluginCapabilities;
    projectors: readonly PluginProjector[];
    [key: string]: unknown;
  };
};

/** Collect all normalized projectors from loaded Level B plugins in load order. */
export declare function collectPluginProjectors(plugins?: readonly unknown[]): readonly PluginProjector[];

/** Shared HTTP gateway lifecycle options (opt-in Bearer auth and PID/token lock file). */
export interface HttpGatewayOptions {
  /** Bearer token or `'auto'` to generate a CSPRNG 32-byte hex token (also `CODEMODE_HTTP_TOKEN`). */
  authToken?: string | null;
  /** Atomic `0600` PID/URL/token lock file path preventing duplicate live gateways. */
  lockFile?: string | null;
}

/** Unavailable alias error code map returned by `list_tools` / `search_tools`. */
export type UnavailableCodesMap = Record<string, 'NOT_AVAILABLE'>;

/** Compliance profile definition returned by `resolveComplianceProfile` / `listComplianceProfiles`. */
export interface ComplianceProfile {
  name: ComplianceProfileName;
  description: string;
  sandbox: SandboxMode;
  sandboxMemoryMb: number;
  sandboxStackKb: number;
  policy: PolicyMode;
  allowDestructive: boolean;
  allowCliPlugins: boolean;
  redact: boolean;
  compact: boolean;
  noCache: boolean;
  requireAuditLog: boolean;
  requirePersistentAuditKey: boolean;
  quotas: {
    maxToolCalls: number;
    maxUpstreamBytes: number;
    maxInflight: number;
    subcallTimeoutMs: number;
  };
  maxSessionDenied: number | null;
}

export interface AuditSummary {
  receipts: number;
  runs: number;
  byStatus: Record<string, number>;
  byDecision: Record<string, number>;
  byServer: Record<string, number>;
  totalResponseBytes: number;
  maxCallsPerRun: number;
  maxBytesPerRun: number;
  maxDeniedPerRun: number;
  deniedCount: number;
  deniedTools: string[];
  deniedToolsTruncated?: boolean;
}

export interface AuditComplianceResult {
  compliant: boolean;
  profile: ComplianceProfileName | null;
  thresholds: {
    maxToolCalls: number | null;
    maxUpstreamBytes: number | null;
    maxDenied: number | null;
  };
  violations: Array<{
    code: string;
    message: string;
    actual?: number;
    limit?: number;
  }>;
}

export declare const COMPLIANCE_PROFILE_NAMES: readonly ComplianceProfileName[];
export declare const COMPLIANCE_CODES: Readonly<{
  UNKNOWN_PROFILE: 'COMPLIANCE_UNKNOWN_PROFILE';
  VIOLATION: 'COMPLIANCE_VIOLATION';
  AUDIT_REQUIRED: 'COMPLIANCE_AUDIT_REQUIRED';
  BUDGET_EXCEEDED: 'COMPLIANCE_BUDGET_EXCEEDED';
}>;
export declare const COMPLIANCE_PROFILES: Readonly<Record<ComplianceProfileName, Readonly<ComplianceProfile>>>;

export declare class ComplianceError extends Error {
  code: string;
  details?: unknown;
  constructor(code: string, message: string, details?: unknown);
}

export declare function resolveComplianceProfile(name: string): Readonly<ComplianceProfile>;
export declare function listComplianceProfiles(): ComplianceProfile[];
export declare function applyComplianceProfile(
  target: Record<string, unknown>,
  profileName: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    explicit?: Record<string, boolean>;
    hmacKey?: Uint8Array;
    skipAuditPresenceCheck?: boolean;
  },
): Readonly<ComplianceProfile>;
export declare function evaluateAuditCompliance(
  verifyResult: { ok: boolean; error?: { code?: string; message?: string }; summary?: AuditSummary },
  options?: {
    profile?: ComplianceProfileName | { name: ComplianceProfileName } | null;
    maxToolCalls?: number | null;
    maxUpstreamBytes?: number | null;
    maxDenied?: number | null;
  },
): AuditComplianceResult;
