# Security Policy

## Supported Versions

Security fixes are applied to the latest `2.x` minor release:

| Version | Supported |
| :--- | :---: |
| `2.x` | Yes |
| `< 2.0.0` | No |

## Threat Model (Read Before Reporting)

For the full defense-in-depth architecture — including `[redacted]` coverage and binary/spill-at-rest caveats, `0700`/`0600` permissions (and Windows NTFS ACL inheritance), HMAC audit log key rotation + offline `mcp-code-mode verify-audit <file>` verification, and the QuickJS-WASM capability boundary — read [`docs/security-threat-model.md`](./docs/security-threat-model.md).

### Sandbox Boundary

`mcp-code-mode` supports two execution modes with distinct security boundaries. **For hosts that let a model write and execute code without review, `--sandbox quickjs` is the recommended default.**

| Mode | Trust & access boundary | Error codes |
| :--- | :--- | :--- |
| `--sandbox quickjs` (QuickJS-WASM) | **Untrusted snippets:** isolated QuickJS-ng WASM (`-s FILESYSTEM=0`) with no `fs`, network (`fetch`), `process`, `require`, `WebAssembly`, or `import()`. `execTool`/`execJson` are blocked by default and opt-in only via host-enforced `--allow-exec` (canonical anti-TOCTOU resolution). Host-enforced `--allow-tools`. | `SANDBOX_ESCAPE_BLOCKED` (runtime escape), `SANDBOX_UNAVAILABLE` (missing optional peers, fail-closed), `SANDBOX_IMPORT_ERROR` (static/file-mode ESM imports), `EXEC_POLICY_DENIED` (disallowed exec when `--allow-exec`/`--deny-exec` is set) |
| `--sandbox none` (default — host Node.js / Bun) | **Trusted programs with full OS/user access (NOT a sandbox):** full Node/Bun APIs, `execTool`, `execJson`, filesystem, processes, and network (`--policy readonly` is defense-in-depth, not an OS sandbox; blocks `fs.watch*` and fails closed if worker unavailable). `--allow-tools` is a tool-registry guardrail only. | N/A (runs with the current user's OS privileges) |

Escape vectors (`import()`, `process`, `fetch`, `require`, `globalThis.process`, `WebAssembly`, and `execTool`/`execJson` without `--allow-exec`) are tested in CI by `test/sandbox-quickjs.test.mjs` (skipped explicitly only when the optional QuickJS peer packages are absent). See [`docs/sandbox.md#sandbox-boundary`](./docs/sandbox.md#sandbox-boundary) and [`README.md#sandbox-boundary`](./README.md#sandbox-boundary).

### 1. Default mode (`--sandbox none`) — local runner, NOT a security sandbox
- **Privilege model:** Both CLI runs (`-e`, `-`, `<program.mjs>`) and `--serve-mcp` (`run_code`) execute arbitrary JavaScript in Node.js with the current user's OS privileges. Enabling `--serve-mcp` is an explicit opt-in.
- **Prompt injection:** Untrusted content returned by upstream MCP servers or CLI tools (files, issue bodies, web pages, logs) can influence what an LLM passes to `run_code`. Treat `run_code` as equivalent to local shell execution.
- **Scope of `--allow-tools`:** In `--sandbox none`, `--allow-tools` is a tool-registry guardrail that filters `tools/list`, `listTools()`, and rejects denied calls through `tools.*`, `callTool()`, and `tools.call()`. It prevents accidental LLM calls to unapproved tools, **not** malicious code importing `node:fs` or `node:child_process`.

### 2. Optional QuickJS-WASM sandbox (`--sandbox quickjs`) — capability-based isolation
- **Zero core dependencies, fail-closed:** Requires the optional peer packages `quickjs-emscripten-core` and `@jitl/quickjs-ng-wasmfile-release-sync` (or a pre-loaded `sandboxOptions.provider` in `/lib`). If `--sandbox quickjs` is requested and the WASM runtime is unavailable, execution fails closed with `SandboxUnavailableError` (`SANDBOX_UNAVAILABLE`) and **never** falls back to host execution. Runtime escape attempts (`import()`, `process`, `fetch`, `require`, `globalThis.process`, `WebAssembly`, and `execTool`/`execJson` without `--allow-exec`) fail deterministically with `SandboxEscapeError` (`SANDBOX_ESCAPE_BLOCKED`); static/file-mode ESM imports fail with `SandboxImportError` (`SANDBOX_IMPORT_ERROR`).
- **Isolation guarantees:** User code runs inside a fresh QuickJS-ng WebAssembly Runtime + Context per execution (`-s FILESYSTEM=0`), with no access to `node:fs`, `node:child_process`, `process.env`, `fetch`, `WebAssembly`, or host ESM imports (`<program.mjs>` files are rejected). Hard limits apply to heap memory (`--sandbox-memory-mb`, default 64 MiB), call stack (`--sandbox-stack-kb`, default 512 KiB), CPU/infinite-loop interruption (`interruptHandler` + `timeoutMs` / `AbortSignal`), and guest-to-host JSON bridge size (`maxBridgeBytes`).
- **Capability boundary:** `--allow-tools` is enforced on the host inside the narrow JSON bridge (`__host_callTool`). Built-in host CLI plugins (`gh`, `engram`, etc.) are disabled by default in `--sandbox quickjs` unless `--allow-cli-plugins` is explicitly passed; raw `execTool`/`execJson` are blocked by default (`SANDBOX_ESCAPE_BLOCKED`) and exposed only when `--allow-exec` is explicitly configured (evaluated host-side against the canonical resolved executable path).
- **Residual risk:** Upstream MCP servers themselves still execute with whatever privileges they were started with; the sandbox prevents untrusted guest JS from bypassing `--allow-tools` or accessing the host directly, not from misusing an explicitly allowed upstream tool.
- **In-scope vulnerabilities:**
  - Command / argument / shell injection in `execTool`, manifest tools, plugins, or Windows `.cmd`/`.bat` shim quoting (`quoteCmdArg`).
  - Path traversal, symlink escape, or `/tmp` squatting in spill directory creation or `spill.read()` / `read_spill`.
  - Unbounded memory/stdin/stdout denial-of-service bypassing configured limits (`CODEMODE_MAX_STDIN_BYTES`, `CODEMODE_MAX_OUTPUT_CHARS`, `notifications/cancelled` queue bounds).
  - Process-tree leaks or environment/credential leakage outside explicit configuration.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

1. Use [GitHub Private Vulnerability Reporting](https://github.com/sontoriyama/mcp-code-mode/security/advisories/new) on this repository.
2. Include a clear reproduction (minimal script or JSON-RPC transcript), affected version, OS, and Node.js version.
3. You can expect an initial acknowledgement within **72 hours** and a remediation timeline once reproduced.
