# Optional QuickJS-WASM Sandbox (`--sandbox quickjs`)

`@sontoriyama/mcp-code-mode` defaults to `--sandbox none` (a fast, zero-dependency host runner — **NOT** a sandbox). When you want **capability-based isolation** for untrusted or prompt-injected JavaScript without giving up zero core dependencies, Docker, or sub-100ms execution, opt in to `--sandbox quickjs`.

## Sandbox Boundary

**For hosts that let a model write and execute code without review, `--sandbox quickjs` is the recommended default.**

| Mode | Trust & access boundary | Recommended use |
| :--- | :--- | :--- |
| `--sandbox quickjs` (QuickJS-WASM) | **Untrusted snippets:** no `fs`, network (`fetch`), `process`, `require`, `WebAssembly`, or `import()`. `execTool`/`execJson` are blocked by default (`SANDBOX_ESCAPE_BLOCKED`) and opt-in only via host-enforced `--allow-exec` (canonical anti-TOCTOU resolution). Missing optional peers fail closed with `SANDBOX_UNAVAILABLE`; `--allow-tools` is host-enforced. | Default for hosts letting an LLM write code without review |
| `--sandbox none` (default — host Node.js / Bun) | **Trusted programs with full OS/user access (NOT a sandbox):** full Node/Bun APIs, `execTool`, `execJson`, filesystem, processes, and network (`--policy readonly` adds defense-in-depth worker guards including `fs.watch*` blocking and fail-closed worker checks — ignoring `CODEMODE_INPROCESS=1` and returning `READONLY_POLICY_BLOCKED` when a worker is unavailable or `args` are non-cloneable — not a cryptographic/OS sandbox). `--allow-tools` is a tool-registry guardrail only. | Trusted local orchestration and heavy CLI/text processing |

See [`README.md#sandbox-boundary`](../README.md#sandbox-boundary) and [`SECURITY.md#sandbox-boundary`](../SECURITY.md#sandbox-boundary). Escape vectors are pinned in CI by `test/sandbox-quickjs.test.mjs`.

## Design Goals

1. **Zero core dependencies:** `@sontoriyama/mcp-code-mode` ships with `dependencies: {}` and zero install scripts. The QuickJS-ng WebAssembly runtime is declared via optional `peerDependencies` (`peerDependenciesMeta.*.optional = true`) and loaded lazily with dynamic `import()` only when `--sandbox quickjs` is requested. Users who do not enable the sandbox pay zero download, tarball, or cold-start cost.
2. **Fail-closed by default:** If `--sandbox quickjs` (or `CODEMODE_SANDBOX=quickjs`, or `config.sandbox: 'quickjs'`) is requested and the optional peers are missing, execution aborts with `SandboxUnavailableError` (`code: 'SANDBOX_UNAVAILABLE'`) and exact install instructions. It **never** silently downgrades to host `AsyncFunction` execution.
3. **Real capability boundary:** Inside `--sandbox quickjs`, `--allow-tools` is enforced on the host inside a narrow JSON bridge. Guest code has no access to `node:fs`, `node:child_process`, `process.env`, `require`, `fetch`, `WebAssembly`, or host ESM imports.

## Installation

Install the two optional peer packages in the **same scope** as `@sontoriyama/mcp-code-mode` (neither has `preinstall`/`postinstall` scripts; the `.wasm` binary is bundled inside the npm tarball):

```bash
# If @sontoriyama/mcp-code-mode is installed globally (`npm install -g`):
npm install -g quickjs-emscripten-core @jitl/quickjs-ng-wasmfile-release-sync

# If @sontoriyama/mcp-code-mode is installed locally in a project:
npm install quickjs-emscripten-core @jitl/quickjs-ng-wasmfile-release-sync
```

> **Global vs. local resolution:** Node ESM resolves dynamic `import()` upward from `src/sandbox/index.mjs`. A global `mcp-code-mode` binary will not see peers installed only in a project's local `node_modules/` — install the peers globally too (or install all three locally).

Verify availability with `--doctor` (advisory only — `--doctor` never fails when peers are not installed):

```bash
mcp-code-mode --doctor
```

```json
"sandbox": {
  "quickjs": {
    "status": "available",
    "engine": "quickjs-ng",
    "packages": {
      "quickjs-emscripten-core": true,
      "@jitl/quickjs-ng-wasmfile-release-sync": true
    }
  }
}
```

> **Why `quickjs-ng` + `release-sync` instead of `asyncify`?**
> - `quickjs-ng` (`@jitl/quickjs-ng-wasmfile-release-sync`) is compiled with `-s FILESYSTEM=0`, supports ES2023/ES2024, and runs on both Node.js >= 20 and Bun (Linux, macOS, Windows) without `node:wasi`.
> - Emscripten **Asyncify** doubles the `.wasm` size, slows execution to ~40%, and **only allows one active stack suspension at a time** — concurrent calls in `mapBounded(...)` or `Promise.all(...)` trigger fatal re-entrancy traps.
> - `release-sync` supports native guest `async`/`await` and true host parallelism via `vm.newPromise()` + `runtime.executePendingJobs()` with zero WASM stack suspension.

## Architecture: Host <-> Guest Bridge

```text
+-------------------------------------------------------------------+
| Host (Node.js >= 20 / Bun)                                        |
|  - executeProgram() -> src/sandbox/quickjs-runner.mjs             |
|  - Singleton cached QuickJSWASMModule (compiled once per process) |
|  - Fresh QuickJSRuntime + QuickJSContext per execution            |
|  - Enforces: --allow-tools, maxBridgeBytes (UTF-8), AbortSignal,  |
|    timeoutMs, memoryLimit, maxStackSize, CLI plugin opt-in gate   |
+-------------------------------------------------------------------+
         ^                                         |
         | Narrow JSON-only boundary (4 primitives |
         | captured in closure & deleted from      |
         | globalThis before user code runs)       v
+-------------------------------------------------------------------+
| Guest (QuickJS-ng WASM, -s FILESYSTEM=0)                          |
|  - src/sandbox/quickjs-bootstrap.mjs                              |
|  - Captures tamper-resistant intrinsics before user code runs     |
|  - Exposes frozen globals: tools (Proxy), callTool, listTools,    |
|    spill (read/grep/list/save), mapBounded (pure guest JS), args  |
|    (deep-frozen), console (bounded), ToolCallError                |
|  - Compiles user body via new AsyncFunction(...) (no IIFE splice) |
|  - Serializes return value via safeJsonStringify(..., maxBytes)   |
+-------------------------------------------------------------------+
```

### Module Map

| File | Responsibility |
| :--- | :--- |
| `src/sandbox/index.mjs` | Mode/limit parsers (`parseSandboxMode`, `parseSandboxMemoryMb`, `parseSandboxStackKb`), `SANDBOX_BLOCKED_GLOBALS` / `SANDBOX_ESCAPE_BLOCKED`, lazy `loadQuickJSModule` with singleton WASM cache and `/lib` `provider` injection, `probeQuickJSSandbox` for `--doctor`, typed errors (`SandboxUnavailableError`, `SandboxConfigError`, `SandboxImportError`, `SandboxEscapeError`). |
| `src/sandbox/quickjs-bootstrap.mjs` | Pure ES2023 guest bootstrap executed in each fresh context before user code. Captures host primitives and built-in JS intrinsics (`JSON.stringify`, `Object.keys`, `Array.prototype.join`, etc.), deletes `__host_*` globals, defines `tools` Proxy, `ToolCallError` revival, sync `spill`, guest `mapBounded`, and one-shot `__codemode_run`. |
| `src/sandbox/quickjs-runner.mjs` | Per-run `Runtime`/`Context` lifecycle, `setInterruptHandler`, `setMemoryLimit` / `setMaxStackSize`, deterministic micro-scheduler (`schedulePump`), `activeDeferreds` tracking, dual cancellation (`interruptHandler` + `Promise.race` + `AbortController`), host-side `Buffer.byteLength` enforcement, and reverse-order handle disposal in `finally`. |

### Concurrency, Cancellation, and Zero Handle Leaks

1. **Deterministic micro-scheduler (`schedulePump`):** Host async completions (`__host_callTool`, `__host_listTools`) resolve/reject their `QuickJSDeferredPromise`, immediately dispose temporary string handles, and schedule a single `queueMicrotask` flush of `runtime.executePendingJobs(-1)`.
2. **Dual cancellation:**
   - *Synchronous infinite loops (`while (true) {}`)* are cut by `runtime.setInterruptHandler(...)` checking `Date.now() > deadline || signal?.aborted`.
   - *In-flight async host calls (`await tools.mcp.slow.op()`)* are cut by `Promise.race` against `timeoutMs` / `AbortSignal`, which aborts the derived `hostController` passed to `callTool`. A `disposed` guard ensures late host resolutions after disposal are ignored without touching freed WASM pointers.
3. **Anti-OOM bridge protection:** `vm.dump()` is never used for user payloads. The guest serializes arguments and return values with a tamper-resistant `safeJsonStringify(value, maxBridgeBytes)` (supporting `BigInt` and `[Circular]` references) before crossing the boundary, and the host re-validates `Buffer.byteLength(str, 'utf8') <= maxBridgeBytes` before `JSON.parse()`.
4. **Zero handle leaks:** Every long-lived host-created `QuickJSHandle` is registered in `handlesToDispose`, and every pending promise is tracked in `activeDeferreds`. Return strings from `__host_spill` are intentionally excluded because `quickjs-emscripten-core` disposes host-function return handles per call via `scope.manage()`. In `finally`, all tracked handles and deferreds are disposed in reverse order before `vm.dispose()` and `runtime.dispose()`.

## Usage

### CLI

```bash
# Inline snippet in QuickJS-WASM sandbox
mcp-code-mode --sandbox quickjs --mcp-config .mcp.json --allow-tools "mcp.github.get_*" \
  -e 'return await mapBounded(args.ids, 4, (id) => tools.mcp.github.get_issue({ id }));' \
  '{"ids":[1,2,3,4]}'

# Custom resource limits (or via env: CODEMODE_SANDBOX=quickjs)
mcp-code-mode --sandbox quickjs --sandbox-memory-mb 128 --sandbox-stack-kb 1024 -e 'return 6 * 7;'
```

### MCP Server (`--serve-mcp` / `--http`)

```bash
mcp-code-mode --serve-mcp --sandbox quickjs --mcp-config upstreams.json --allow-tools "mcp.github.*"

# Or register --sandbox quickjs into detected agent configs (add --direct-node on Windows if needed):
mcp-code-mode --setup --sandbox quickjs --force
```

### Library (`@sontoriyama/mcp-code-mode/lib`)

```js
import { runProgram } from '@sontoriyama/mcp-code-mode/lib';

const { envelope } = await runProgram({
  code: 'return { answer: args.x * 2 };',
  args: { x: 21 },
  config: {
    sandbox: 'quickjs',
    sandboxOptions: {
      memoryMb: 64,       // 8..1024 MiB
      stackKb: 512,       // 64..8192 KiB
      maxBridgeBytes: 1024 * 1024,
      // provider: preloadedQuickJSModule, // optional: skip dynamic import()
    },
  },
});
```

## Security Boundaries & Limitations

- **No host CLI plugins by default; opt-in `--allow-exec`:** Built-in CLI plugins (`gh`, `engram`, etc.) spawn host processes (`child_process`), so combining `--sandbox quickjs` with `--plugins` or external plugins (`--plugin-dir` / `MCP_CODE_MODE_PLUGIN_DIRS` / `config.pluginDirs`) fails closed unless `--allow-cli-plugins` (`config.allowCliPlugins: true`) is passed explicitly, and the rejection happens before importing any plugin module. Raw `execTool`/`execJson` are blocked with `SANDBOX_ESCAPE_BLOCKED` by default and exposed ONLY when `--allow-exec` is explicitly configured (evaluated host-side against the canonical resolved executable with `deny-exec > allow-exec > --policy` precedence).
- **No multi-file host ESM imports or runtime escapes:** Single-file `<program.mjs>` modules with `export default async function run(...)` and no `import`/re-exports are supported in `--sandbox quickjs`; static/file-mode imports, `import.meta`, and named exports are rejected with `SandboxImportError` (`SANDBOX_IMPORT_ERROR`). Inside running guest code, dynamic `import()` (via `runtime.setModuleLoader`) and access to blocked host globals (`process`, `globalThis.process`, `fetch`, `require`, `WebAssembly`, and `execTool`/`execJson` without `--allow-exec`, via non-configurable throwing accessors) fail with `SandboxEscapeError` (`SANDBOX_ESCAPE_BLOCKED`), pinned in `test/sandbox-quickjs.test.mjs`. Inline (`-e`), stdin (`-`), `--body-file`, and MCP `run_code` also work.
- **Default mode (`--sandbox none`) runs each program in a killable worker:** inline code, program files and library `runProgram()` calls execute in a fresh `worker_threads` Worker started with `execArgv: []` (host Node flags such as `--test` or `--inspect` are not inherited and cannot break it). The host enforces the timeout with `worker.terminate()`, so a synchronous loop ends as a `TIMEOUT` error (exit `124`) while the CLI or gateway keeps serving the next call; uncaught exceptions and unhandled rejections in the worker (e.g. a throw inside `setTimeout`) come back as normal error envelopes instead of killing the process. Tool calls (`tools.*`, `execTool`, `execJson`, `callTool`, `state`, `spill`, `listTools`) stay host-side over messages, so quotas, audit receipts, policy and redaction are unchanged, and errors preserve `cause`, `code`, `stdout`/`stderr` and `ToolCallError` subclasses. Late console/`process.stdout` writes after a run finished are dropped (in-process they were diverted to the host's `stderr`) and a blocked late `process.exit()` no longer fails the run. This is isolation from crashes and runaway loops, not a security sandbox: user code still has full OS privileges. Under default policy, `CODEMODE_INPROCESS=1` restores the previous in-process runner and non-cloneable `args` fall back to it automatically. Under `--policy readonly`, `CODEMODE_INPROCESS=1` is ignored and an unavailable worker or non-cloneable `args` fails closed with `READONLY_POLICY_BLOCKED`.
- **Upstream tool privileges:** The sandbox prevents untrusted guest JavaScript from escaping to the host or bypassing `--allow-tools`. Upstream MCP servers still execute with the permissions they were configured with — pair `--sandbox quickjs` with least-privilege `--allow-tools` rules.
- **CPU profile (QuickJS vs. host Node):** QuickJS-WASM adds ~70x CPU overhead on tight JS loops (negligible for I/O orchestration). Use `--sandbox quickjs` for I/O orchestration or untrusted logic, use `spill.grep` for large-payload search inside the sandbox, and delegate heavy text/JSON processing to host Node or `rg`/`jq`/`awk` via `execTool` outside `--sandbox quickjs`.
- **Two-layer watchdog & Worker isolation:** Standard `--sandbox quickjs` runs execute inside a `worker_threads` Worker with a two-layer timeout/abort watchdog: (1) a `SharedArrayBuffer` soft-cancel flag checked by `setInterruptHandler` for clean bytecode preemption, and (2) a `worker.terminate()` hard-kill after a short grace period (~75 ms) so synchronous C/WASM loops or heavy GC thrashing (e.g. `while (true) a.push('x'.repeat(1024 * 1024))` at `8` MiB) are always bounded by `timeoutMs` without freezing `--serve-mcp`. In `--serve-mcp` (stdio and HTTP), a reusable Worker pool (1 active run per Worker) amortizes startup and recycles any Worker that hits a hard-kill or WASM error. Library/test callers passing non-cloneable custom `sandboxOptions.provider`, `sandboxOptions.importer`, or in-memory `spill` objects fall back to in-process execution (where only `setInterruptHandler` applies).
