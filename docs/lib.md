# `@sontoriyama/mcp-code-mode/lib` — embedding the runner

`runProgram` runs one code-mode program inside your own Node process and hands back
the envelope the CLI would have printed. It is the path for tools that already have a
process and do not want to spawn one per call.

```js
import { runProgram } from '@sontoriyama/mcp-code-mode/lib';

const { envelope } = await runProgram({
  code: 'const r = await tools.mcp.gh.repo({ slug: "owner/name" }); return r;',
  config: { mcpServers: { gh: { command: 'gh', args: ['mcp-server'] } } },
});
```

- It never writes to stdout or stderr, and it never touches `process.exit` or the
  host's stdio. Program `console.log` calls are captured into `envelope.logs`. Each run
  executes in a fresh killable `worker_threads` Worker with the timeout enforced by the
  host (`worker.terminate()`), so a runaway loop or a throw inside a timer comes back as
  an error envelope; `args` that cannot be cloned fall back to the in-process runner, and
  `CODEMODE_INPROCESS=1` forces that path.
- `{ code }` is inline source, `{ file }` is a path. Passing both, or neither, throws a
  `TypeError`.
- `config` uses the same names and defaults as the CLI flags: `mcpConfigPath`,
  `mcpServers`, `plugins`, `pluginDirs` (array of explicit existing plugin paths — directories containing `index.mjs`, or `.mjs`/`.js` files — loaded with the same contract as `--plugin-dir`; `MCP_CODE_MODE_PLUGIN_DIRS` is also honored, and under `sandbox: 'quickjs'` external plugins are rejected unless `allowCliPlugins: true` before any plugin code is imported), `manifestPath`, `allowTools`, `denyTools` (exact,
  `prefix*`, `*suffix`, `*substr*`; patterns without `.` also match the short
  tool name after the last `.`), `denyServers` (array of valid MCP server
  aliases, expanded to `mcp.<alias>.*`; any 100%-denied MCP server is never
  spawned), `policy`
  (`'default' | 'readonly'`, incompatible with `allowDestructive: true`), `timeoutMs`, `maxChars`,
  `callTraceLimit`, `allowDestructive`,
  `outDir`/`spillDir`, `alwaysSpill`, `redact` (default `true`; `false` disables
  secret scrubbing in spills and previews), `redactPatterns` (array of regex
  strings or `RegExp` objects added to the built-in redaction rules; invalid
  patterns throw `TypeError`), `includeStack`, `label`, `signal`,
  `sandbox`/`sandboxOptions`/`allowCliPlugins` for the optional QuickJS-WASM sandbox,
  plus `cacheDir`/`cacheTtlMs`/`noCache` for the call cache,
  `auditLogPath`/`onAuditReceipt`/`auditActor`/`auditHmacKey`/`onAuditError` for
  host-side audit receipts (opt-in; receipts carry `argsHash` and `receiptMac` and
  never include payloads or the key; verify offline via exported `verifyAuditLog` /
  `verifyAuditContent`, see [`docs/security-threat-model.md`](./security-threat-model.md)),
  and `maxToolCalls`/`maxUpstreamBytes`/`maxInflight`/`subcallTimeoutMs` for
  host-side per-run quotas (opt-in; see below), plus `project` (default `false`;
  `true` applies the ARIA/Playwright projector to the returned envelope's `result`,
  exactly as the MCP `run_code` tool does by default).
- **Opt-in host-side quotas (default off):** each of `maxToolCalls`,
  `maxUpstreamBytes`, `maxInflight` and `subcallTimeoutMs` must be a positive
  integer (`>= 1`); with none configured the run behaves exactly as before quotas existed. They
  are host-only — `run_code` arguments cannot set them. Enforcement happens at the
  single host dispatch, shared by every front-end: exceeding a limit rejects that
  sub-call before dispatch (nothing reaches upstream) with a stable error code
  (`QUOTA_TOOL_CALLS`, `QUOTA_UPSTREAM_BYTES`, `QUOTA_INFLIGHT`; `maxInflight`
  rejects immediately instead of queueing), while `subcallTimeoutMs` aborts only
  that sub-call (`SUBCALL_TIMEOUT`) and leaves the run alive. `maxUpstreamBytes` is
  measured on the payload received by the host (MCP HTTP aborts mid-stream as soon
  as the remaining budget is crossed; stdio/CLI transports compare per complete
  response), and the existing buffer guards are unchanged. Audit receipts keep
  their schema (`schemaVersion: 1`): a pre-dispatch rejection is
  `decision: "denied"`, `status: "error"` with `errorCode: QUOTA_*`; upstream bytes
  exceeded after a response is `decision: "allowed"`, `status: "error"`; a sub-call
  timeout is `decision: "allowed"`, `status: "timeout"` with
  `errorCode: "SUBCALL_TIMEOUT"`. When at least one quota is configured, the
  envelope gains an additive `quota` field with `limits`, `used` (`toolCalls`,
  `upstreamBytes`), `inflightPeak` and `rejected` (`toolCalls`, `upstreamBytes`,
  `inflight`, `timeouts`); with no quota configured the field is absent. Quota and
  cancellation never write to `stdout`, audit sink failures never break dispatch,
  and the canonicalization limits are unchanged.
- The returned envelope is the bounded one: on a large result it carries `truncated`,
  `hint`, `spill.path` and, when the budget permits, `truncation: { head, tail, omittedChars,
  omittedBytes }` (counts refer to the preview source: result string or serialized result/error
  message), exactly as the CLI and `--serve-mcp` `run_code` do. Results serialize `Map`
  (`{"$type":"Map","entries":[...]}`), `Set` (`{"$type":"Set","values":[...]}`),
  `Error` (`{ name, message, stack }`), `BigInt` (string with the `42n` notation) and circular
  references (`"[Circular]"`), and failed runs report `error.line`/`error.column` relative to the
  user program when determinable. On an ultra-tight byte budget that cannot fit even the minimal
  `{ spill, ok, truncated }` envelope, the bounded output keeps valid JSON and the intact
  `spill.path` and may exceed `maxBytes`. Nothing is printed for you.

## Payload projection (ARIA / Playwright)

The zero-dependency projector (`@sontoriyama/mcp-code-mode/project`, also re-exported
from `/lib`) collapses Playwright ARIA snapshots before they reach the model: static
non-interactive branches become a single `… (N static nodes folded)` marker while
`role`/`name`/`ref`, interactive states and error nodes stay. It is pure, idempotent
and never touches redaction.

```js
import { projectAriaSnapshot, projectPayload, projectResponse } from '@sontoriyama/mcp-code-mode/lib';

const { text, stats } = projectAriaSnapshot(await tools.mcp.browser.snapshot({}));
```

Inviolable contracts:

1. **Raw inside `run_code`.** `tools.mcp.*` always returns the raw payload so filters,
   `mapBounded` and assertions never see a mutated schema. Projection applies only at
   the LLM-facing envelope (`run_code` projects by default, opt out with
   `project: false`) or by explicit opt-in (`projectResponse(...)`, `config.project`).
2. **Redaction before spill and before projection.** `[redacted]` runs first; no
   projector can copy an unredacted secret into a summary or a spill.
3. **`--cache` stores the raw redacted payload**, never the projected view. Cache
   entries are redacted on write and on read (legacy entries included), so changing a
   projector or a token budget can never poison the cache.
4. **Reversible.** When a projection changes the envelope, the raw redacted payload is
   written to the `0600` spill and the envelope carries
   `projection: { kind, beforeChars, afterChars, foldedNodes }`.

## Stability (semver)

| Surface | Promise |
| --- | --- |
| `runProgram(options)` — the function name, its two required inputs (`code`/`file`), and the `{ envelope }` shape | **Stable.** Breaking changes ship only in a major version. |
| The envelope fields documented in `types.d.ts` (`ok`, `envelope`, `version`, `program`, `startedAt`, `finishedAt`, `logs`, `result`, `error`, `stats`, `spill`, `truncated`, `truncation`, `hint`, `projection`) | **Stable.** New optional fields may appear in a minor version; none are removed in a minor. |
| `config` keys listed above | **Stable** names; a key may gain behaviour, never lose it, outside a major. |
| Anything not exported from `src/lib.mjs`, the exact wording of error messages, `stats.durationMs`, and the spill file naming | **Experimental.** Do not depend on it. |

`types.d.ts` is hand-written and shipped as-is: there is no build step, and the package
carries `"types"` so TypeScript resolves it without configuration.

## What is deliberately not here

- **No OS-level sandbox by default.** With the default `--sandbox none` (and no
  `config.sandbox`), a program can `import('node:fs')`: the worker thread isolates
  crashes, runaway loops and the host's stdout/exit, but it is not a security sandbox.
  `config.sandbox: 'quickjs'` opts into the optional QuickJS-ng WASM isolation
  (fail-closed without the optional peers; see [`sandbox.md`](./sandbox.md)).
  `isolateProcess` stays `false` in the library path so an embedding never loses
  control of its own process, even on the in-process fallback.
- **No `catalogLimit`.** That option sizes the MCP *server's* tool catalog; the
  embedding exposes tools through `tools.*` and does not build a catalog prompt.
