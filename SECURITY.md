# Security Policy

## Supported Versions

Security fixes are applied to the latest `1.x` minor release:

| Version | Supported |
| :--- | :---: |
| `1.x` | Yes |
| `< 1.0.0` | No |

## Threat Model (Read Before Reporting)

`mcp-code-mode` supports two execution modes with distinct security boundaries:

### 1. Default mode (`--sandbox none`) — local runner, NOT a security sandbox
- **Privilege model:** Both CLI runs (`-e`, `-`, `<program.mjs>`) and `--serve-mcp` (`run_code`) execute arbitrary JavaScript in Node.js with the current user's OS privileges. Enabling `--serve-mcp` is an explicit opt-in.
- **Prompt injection:** Untrusted content returned by upstream MCP servers or CLI tools (files, issue bodies, web pages, logs) can influence what an LLM passes to `run_code`. Treat `run_code` as equivalent to local shell execution.
- **Scope of `--allow-tools`:** In `--sandbox none`, `--allow-tools` is a tool-registry guardrail that filters `tools/list`, `listTools()`, and rejects denied calls through `tools.*`, `callTool()`, and `tools.call()`. It prevents accidental LLM calls to unapproved tools, **not** malicious code importing `node:fs` or `node:child_process`.

### 2. Optional QuickJS-WASM sandbox (`--sandbox quickjs`) — capability-based isolation
- **Zero core dependencies, fail-closed:** Requires the optional peer packages `quickjs-emscripten-core` and `@jitl/quickjs-ng-wasmfile-release-sync` (or a pre-loaded `sandboxOptions.provider` in `/lib`). If `--sandbox quickjs` is requested and the WASM runtime is unavailable, execution fails closed with `SandboxUnavailableError` and **never** falls back to host execution.
- **Isolation guarantees:** User code runs inside a fresh QuickJS-ng WebAssembly Runtime + Context per execution (`-s FILESYSTEM=0`), with no access to `node:fs`, `node:child_process`, `process.env`, `fetch`, `WebAssembly`, or host ESM imports (`<program.mjs>` files are rejected). Hard limits apply to heap memory (`--sandbox-memory-mb`, default 64 MiB), call stack (`--sandbox-stack-kb`, default 512 KiB), CPU/infinite-loop interruption (`interruptHandler` + `timeoutMs` / `AbortSignal`), and guest-to-host JSON bridge size (`maxBridgeBytes`).
- **Capability boundary:** `--allow-tools` is enforced on the host inside the narrow JSON bridge (`__host_callTool`). Built-in host CLI plugins (`gh`, `engram`, etc.) are disabled by default in `--sandbox quickjs` unless `--allow-cli-plugins` is explicitly passed; raw `execTool`/`execJson` are not exposed.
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
