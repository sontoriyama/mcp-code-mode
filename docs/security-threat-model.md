# Architecture & Threat Model

`@sontoriyama/mcp-code-mode` applies defense-in-depth across four independent layers — **secret redaction (`[redacted]`)**, **private spill storage (`0700`/`0600`)**, **out-of-band HMAC audit logs (`--audit-log` / `verify-audit`)**, and **optional capability isolation (`--sandbox quickjs`)** — while keeping zero runtime dependencies in the core package.

## Quick Verification Path

1. **Enforce untrusted-code isolation + read-only policy**:
   ```bash
   mcp-code-mode --sandbox quickjs --preset read --mcp-config upstreams.json --audit-log ./audit.ndjson -e '...'
   ```
2. **Verify audit log integrity offline**:
   ```bash
   MCP_AUDIT_HMAC_KEY="<hex-or-base64-32B+>" mcp-code-mode verify-audit ./audit.ndjson
   ```
3. **Check sandbox peer availability and PATH precedence**:
   ```bash
   mcp-code-mode --doctor
   ```

---

## 1. Architecture & Trust Boundaries

```text
+-------------------------------------------------------------------------+
| AI Harness / Caller (CLI or MCP JSON-RPC over stdio / loopback HTTP)    |
+-------------------------------------------------------------------------+
                                    |
                                    v
+-------------------------------------------------------------------------+
| Host Supervisor (Node.js >= 20.10.0 / Bun)                              |
|  - Enforces host-owned policy (--policy readonly, destructiveHint gate, |
|    --allow-tools, --deny-tools, --deny-servers, pre-dispatch quotas)    |
|  - Scrubs MCP_AUDIT_HMAC_KEY(S) from child environments                 |
|  - Applies [redacted] before stdout serialization & 0600 spill writes   |
|  - Emits out-of-band 0600 NDJSON receipts (argsHash + receiptMac)       |
+-----------------------+-------------------------+-----------------------+
                        |                         |
        --sandbox none  |                         |  --sandbox quickjs
        (default)       v                         v  (recommended for LLM code)
+-------------------------------+   +-------------------------------------+
| In-Process AsyncFunction      |   | Worker Thread + QuickJS-ng WASM     |
|  - Full OS / user privileges  |   |  - Compiled with -s FILESYSTEM=0    |
|  - NOT a security sandbox     |   |  - Fresh Runtime + Context per run  |
|  - Exposes execTool/execJson  |   |  - Narrow JSON bridge + hard limits |
+-------------------------------+   +-------------------------------------+
```

| Boundary | Controlled by | Untrusted input cannot override |
| :--- | :--- | :--- |
| **Host policy & quotas** | CLI flags / `RunProgramConfig` (`--policy`, `--readonly-tools`, `--allow-tools`, `--deny-tools`, `--allow-exec`, `--deny-exec`, `--max-tool-calls`, `--max-upstream-bytes`, `--max-inflight`, `--subcall-timeout-ms`) | `run_code` arguments cannot relax policy, redaction, quotas, or sandbox mode. `--allow-tools`/`--deny-tools` match MCP/bridge tool names only; direct CLI commands (`execTool`/`execJson`) are gated separately by `--allow-exec`/`--deny-exec` using **single canonical resolution** (`realpath` + `PATH`/`PATHEXT` + regular file, passed directly to `spawn`/`execFile` to prevent TOCTOU and symlink/shim bypass; precedence `deny-exec > allow-exec > --policy`, rejecting with `EXEC_POLICY_DENIED`). Reused matchers resolve symlink targets and relative path/glob rules dynamically on each call (so symlink rotation takes effect without restarting `--serve-mcp`/`--http` gateways); canonical-path matching assumes operators control the allowed executables and their parent directories, so run untrusted snippets with `--allow-exec` under a least-privilege OS identity with a minimal environment. Under `--policy readonly`, `readOnlyTools` (config or `--readonly-tools`) permits unannotated read-only MCP tools without overriding `destructiveHint: true`. The inline worker guard in `--policy readonly` is **defense-in-depth, NOT a cryptographic/OS sandbox**: it blocks `node:fs` writes/mutations and `fs.watch`/`fs.watchFile`/`unwatchFile` (including `fs/promises.watch`), `child_process`, and network APIs with `READONLY_POLICY_BLOCKED`, ignores `CODEMODE_INPROCESS=1`, and **fails closed** when the worker is unavailable (non-cloneable `args` or missing worker script in compiled binaries). On Bun, which has no ESM loader hooks, the worker guard blocks global network APIs, `Module._load`, `process.getBuiltinModule`/`dlopen`, and `Bun.spawn`/`Bun.write`/`Bun.connect`/`Bun.listen`/`Bun.serve`; ESM imports of `node:fs`/`node:child_process` are not intercepted there. |
| **Network exposure (`--http`)** | Binds `127.0.0.1` by default (`1 MiB` body cap) | Non-loopback binding fails closed without `--allow-remote` (place behind an authenticated reverse proxy if exposed) |
| **Upstream servers & CLIs** | User's `mcp.json` / `--plugins` / `--manifest` | Upstream tools execute with their own OS credentials; scope access via `--policy readonly` and `--allow-tools` |

---

## 2. Secret Redaction (`[redacted]`)

Redaction (`src/redact.mjs`) is **enabled by default** (`--redact=on`) and runs over `envelope.logs`, `envelope.result`, and `envelope.error` (including a worker error's `stack`) *before* JSON serialization, as well as over spill files, `spill.save()` payloads, `--verify-plan`, `--execute-plan`, and `verify-audit` outputs.

### What `[redacted]` Covers vs. What Remains Out of Scope

| Category | Status | Details |
| :--- | :---: | :--- |
| **PEM private keys** | Covered | Full `-----BEGIN ... PRIVATE KEY-----` blocks and standalone headers |
| **Auth headers & URL credentials** | Covered | `Authorization: Bearer\|Basic <token>`, prose-aware `Bearer <token>`, and `scheme://user:pass@host` |
| **JWTs & vendor token prefixes** | Covered | 3-part `eyJ...` JWTs, `github_pat_`, `gh[pousr]_`, `glpat-`, `xox[baprs]-`, `AIza`, `npm_`, `pypi-`, `sk_live_`/`rk_test_`, `sk-`, `AKIA`/`ASIA`, `tvly-`, `gsk_`, `hf_`, `BSA[A-Za-z0-9_-]{20,}` |
| **Sensitive field names** | Covered | Values of keys whose name, lowercased and stripped of non-alphanumerics, is or ends with `apikey`, `token`, `secret`, `password`, `passwd`, `privatekey`, `passphrase`, `credential(s)` (so `apiKey`, `api_key`, `x-api-key`, `client_secret`, `clientSecret`, `access_token`, `X-API-Key` headers, ...), in objects (nested objects/arrays under a sensitive key have every scalar leaf redacted) and in text as `key=value` or `key: value` (key and quotes kept, value replaced; linear scanner, not a backtracking regex) regardless of the value's shape — a quoted value, a bare value, or a nested structured block such as `password={"value":"short"}` (a balanced `{...}`/`[...]` block of any size is redacted as a whole; an unbalanced one stops at the next newline or a bounded 4 KiB fallback window) |
| **Custom patterns** | Covered (opt-in) | Repeatable `--redact-pattern <regex>` (or `--redact-pattern=<regex>`) and library `config.redactPatterns`; each match is replaced with `[redacted]` and counted. Patterns are restricted to a safe subset: literals, character classes, escapes, anchors, bounded quantifiers (`{m,n}` <= 1000), at most one unbounded quantifier, no two adjacent variable bounded quantifiers (rejecting ambiguous overlapping repetition combinations such as `a{0,1000}` repeated, while allowing `[0-9]{1,3}\.[0-9]{1,3}`), and flags limited to `i`/`m`/`g`; groups, alternation, wildcard `.` outside classes, backreferences, nested quantifiers, `d`/`s`/`u`/`v` flags and patterns longer than 200 chars are rejected (`exit 2` in the CLI, `TypeError` in the library and embeddable dispatchers). Matches inside `[redacted]` markers are left alone, including markers inserted by an earlier pattern in the same list (idempotent, no double-wrapping), and CLI patterns are compiled once per invocation |
| **High-entropy long tokens** | Covered | Tokens `>= 32` chars with Shannon entropy `>= 4.2` (splits file/URL paths per `/` segment; exempts paths, UUIDs, 40/64/96/128-char hex SHAs, exact-length SRI `sha256-`/`sha384-`/`sha512-` digests, base64 that decodes to mostly-printable natural-language text (two alphabetic words separated by whitespace), and hyphen/underscore segmented identifiers) |
| **Binary / raw byte payloads** | **Out of scope** | `Buffer`, `Uint8Array`, `{ type: "Buffer", data: [...] }` byte arrays, and opaque binary encodings are **not** UTF-8 decoded or scanned by `redactDeep` |
| **Spill files at rest on disk** | **Partial (Confidential)** | Text serialized into spill files passes through `[redacted]` when `--redact=on`, **but** spill files retain untruncated upstream data (PII, business records, internal URLs, short unlabelled secrets, or full cleartext when `--redact=off`) |
| **Short / low-entropy unlabelled secrets** | **Out of scope** | Passwords or custom tokens shorter than 32 characters without a recognized header, prefix, or sensitive field name. Add a `--redact-pattern` for project-specific formats |

**Limits:** redaction is a pattern and field-name guardrail, not a data classifier. A short secret in bare prose (no prefix, header, or sensitive key) can pass through; an opaque provider token that imitates an exempt innocuous format (exact-length SRI hash, natural-language base64, hyphen/underscore segmented identifier) is not caught by the entropy scan alone — cover it with a prefix, sensitive field name, or `--redact-pattern`; a custom pattern is a host-operator JavaScript regular expression (never model-supplied) executed synchronously in the host event loop — the CLI/library enforce a safe subset (no groups, alternation, wildcard `.` outside classes, backreferences or nested quantifiers; at most one unbounded quantifier; no two adjacent variable bounded quantifiers; bounds <= 1000) and the field scanner handles raw JSON, double-encoded JSON strings (`{\"apiKey\":\"...\"}`) and structured `{...}`/`[...]` values after a sensitive key, but regex evaluation has no timeout, so keep patterns simple/anchored and quote them for the shell; redaction is synchronous, so multi-megabyte payloads cost proportional CPU in the host; field-name matching is normalized suffix matching, so an innocuous field named `token`/`secret` is redacted; `--redact=off` disables all scrubbing; worker/subprocess stacks and `execTool` error fields (`message`, `cause.stdout`, `cause.stderr`, `stack`) are only scrubbed on the host side when they cross into the envelope, `spill.save`, or a spill file, and the uncaught `ToolCallError` envelope itself carries only `message`/`stack` (never `stdout`/`stderr`).

> **Operational rule:** Treat `[redacted]` as an accidental-leak guardrail for LLM context windows, **not** a substitute for access control on spill directories or secret-free upstream responses.

---

## 3. Filesystem Permissions (`0700` / `0600`) & OS Caveats

Both spill storage (`src/spill.mjs`) and audit logs (`src/audit.mjs`) live outside the repository working tree by default so sensitive data is never accidentally committed by `git add .`.

| Artifact | Default Location | Symlink / TOCTOU Protection | Permissions & Retention |
| :--- | :--- | :--- | :--- |
| **Spill directory** | **POSIX:** `$TMPDIR/mcp-code-mode-<uid>/<cwdHash>`<br>**Windows:** `%LOCALAPPDATA%\mcp-code-mode\spills\<cwdHash>` | `lstatSync` rejects symlinks and non-directories; POSIX verifies `st.uid === process.getuid()` | Created `0700` (`chmod 0700` enforced on POSIX if group/world bits are set). Auto-pruned (`50` files / `7d` TTL default) |
| **Spill JSON files** | `<spillDir>/<timestamp>-<label>-<id>.json` | Written via exclusive temp file (`flag: 'wx'`) + atomic rename; `spill.read()` / `read_spill` confine resolution to realpath inside `<spillDir>` | Created `0600` |
| **Audit NDJSON log** | Opt-in path via `--audit-log <file>` | `lstatSync` + `O_NOFOLLOW` + post-open `fstatSync(fd).isFile()` rejects symlinks, FIFOs, and device nodes | Opened `O_CREAT \| O_APPEND` with mode `0600` (`fchmodSync(fd, 0o600)` on POSIX); synchronous single-write lines |
| **`mcp-batch` `args.jsonl` input** | Caller-supplied path | **POSIX:** opened with `O_RDONLY \| O_NOFOLLOW \| O_NONBLOCK` and verified with `fstatSync(fd).isFile()` (rejects symlinks, FIFOs, and devices without blocking). **Windows:** `openSync` lacks atomic `O_NOFOLLOW`; `lstatSync` + post-open `fstatSync(fd).isFile()` narrows the TOCTOU window but cannot fully eliminate symlink swap between the two syscalls. | Read-only bounded read (`RECIPE_MAX_BATCH_BYTES`, 2 MiB); responses streamed incrementally to private `0600` spill temp file |

> **Windows NTFS ACL caveat:** Windows ignores POSIX `0700`/`0600` group/other permission bits (mapping mode bits only to the DOS read-only attribute). Multi-user isolation on Windows relies on NTFS ACL inheritance from `%LOCALAPPDATA%` (per-user profile). For the optional local daemon (`src/daemon.mjs`), the per-endpoint token file (`daemon-<hash>.token`) additionally restricts its NTFS DACL to the current user via `icacls` (no shell, locale-independent SID, failing closed on error); however, that token file DACL does **not** by itself protect pre-existing permissive directories or named pipes. Never point `--spill-dir`, `--audit-log`, or `--daemon-socket` at a shared world-readable directory (such as `C:\Temp`) on multi-user Windows hosts.

---

## 4. HMAC Audit Log, Key Rotation & Offline Verification

When `--audit-log <file>` is enabled, receipts are generated **exclusively on the host** around the single sub-call dispatch point:

- **Zero payload / zero key leakage:** Receipts record metadata, timings, byte counts, `keyId`, `argsHash`, and `receiptMac` — never raw arguments, tool responses, error messages, or HMAC key material. `stripInheritedAuditKey` removes all case variants of `MCP_AUDIT_HMAC_KEY` and `MCP_AUDIT_HMAC_KEYS` before spawning any child MCP server or CLI tool.
- **Single-evaluation TOCTOU resistance:** `snapshotArgs` canonicalizes tool inputs once (`UTF-16` key order, cycle/depth/node-bounded) and parses the canonical string into the exact object dispatched upstream, preventing stateful getters or `Proxy` traps from diverging between audit and execution.
- **Domain-separated HMAC-SHA256 primitives (`>= 32` decoded bytes, strict hex or base64):**
  - `keyId` = `SHA256("mcp-code-mode:audit-key-id:v1\0" || key)[0..16 hex]`
  - `argsHash` = `HMAC-SHA256(key, "mcp-code-mode:args:v1\0" || toolName || "\0" || canonicalArgs)`
  - `receiptMac` = `HMAC-SHA256(key, "mcp-code-mode:receipt:v1\0" || canonicalReceiptWithoutMac)`

### Offline Verification (`verify-audit`)

Verify any NDJSON audit log without network or upstream server access:

```bash
MCP_AUDIT_HMAC_KEY="<active-key>" mcp-code-mode verify-audit ./audit.ndjson
# Equivalent flag form:
MCP_AUDIT_HMAC_KEY="<active-key>" mcp-code-mode --verify-audit ./audit.ndjson
```

| Exit Code | Meaning | Condition |
| :---: | :--- | :--- |
| `0` | **Verified** | All lines are valid schema v1 JSON, every `receiptMac` matches in constant time (`timingSafeEqual`), and per-run `callId` sets (`1..maxCallId`) have no duplicates or gaps |
| `1` | **Integrity failure** | `AUDIT_HMAC_MISMATCH`, `AUDIT_UNSIGNED_RECEIPT` (stripped MAC), `AUDIT_KEY_ID_MISMATCH`, `AUDIT_DUPLICATE_CALL_ID`, `AUDIT_MISSING_CALL_ID`, `AUDIT_INVALID_JSON`, or `AUDIT_INVALID_SCHEMA` |
| `2` | **Usage / config error** | Missing or malformed `MCP_AUDIT_HMAC_KEY` / `MCP_AUDIT_HMAC_KEYS` (never falls back to an ephemeral key), unreadable/missing/symlink log path, or invalid CLI flags |

### Key Rotation Procedure

1. **Provision a new `>= 32`-byte key** (e.g. `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`).
2. **Switch the active writer key:** Update `MCP_AUDIT_HMAC_KEY` on the host process (ideally rotating the log file per epoch, though in-place rotation on the same NDJSON file is supported because every receipt embeds its 16-hex `keyId`).
3. **Verify across rotation epochs:** Supply the active key and retired valid keys via comma-separated `MCP_AUDIT_HMAC_KEYS`:
   ```bash
   MCP_AUDIT_HMAC_KEY="<new-key>" \
   MCP_AUDIT_HMAC_KEYS="<new-key>,<previous-key>" \
     mcp-code-mode verify-audit ./audit.ndjson
   ```
4. **Retire compromised or expired keys:** Once historical logs for an epoch are archived to immutable storage (WORM / S3 Object Lock), remove the retired key from `MCP_AUDIT_HMAC_KEYS` so older keys can no longer validate new audit assertions.

> **Truncation boundary:** Per-receipt `receiptMac` + per-run `callId` (`1..maxCallId`) detects field edits, forged lines, replayed lines, and deleted leading/middle calls within a run. Detecting deletion of an **entire run** or trailing lines at the end of a file requires shipping NDJSON lines to an append-only remote log sink.

---

## 5. Sandbox Guarantees Matrix (`--sandbox none` vs `--sandbox quickjs`)

`--sandbox none` (the zero-overhead default) executes JavaScript directly in the host Node.js/Bun process and is **not** a security boundary. Its `--policy readonly` worker guard is defense-in-depth, not a cryptographic/OS sandbox. Hosts executing model-authored snippets without human review **must** enable `--sandbox quickjs` (or `CODEMODE_SANDBOX=quickjs`).

| Guarantee / Vector | `--sandbox none` (default — host Node.js / Bun) | `--sandbox quickjs` (QuickJS-WASM) |
| :--- | :--- | :--- |
| **Execution engine** | Fresh killable `worker_threads` Worker (crash/timeout isolation only; `CODEMODE_INPROCESS=1` restores in-process except under `--policy readonly`) | Fresh QuickJS-ng WASM `Runtime` + `Context` per run inside a `worker_threads` Worker |
| **Missing WASM peers** | N/A (zero deps, always available) | Optional peers `quickjs-emscripten-core` + `@jitl/quickjs-ng-wasmfile-release-sync` loaded lazily; fails closed with `SANDBOX_UNAVAILABLE` (never falls back to host `AsyncFunction`) |
| **Filesystem & WASI** | Full host `node:fs`. `--policy readonly` blocks writes, mutations, `fs.watch`/`fs.watchFile`/`unwatchFile`, and `fs/promises.watch` (`READONLY_POLICY_BLOCKED`); fails closed if worker unavailable (non-cloneable `args` / compiled binary). Bun lacks ESM loader hooks. | Compiled with `-s FILESYSTEM=0` (no host FS syscalls in WASM). `spill.read`/`spill.grep`/`spill.list`/`spill.save` confined to `<spillDir>` realpath |
| **Direct subprocesses (`execTool`/`execJson`)** | Exposed; gated by canonical anti-TOCTOU `--allow-exec`/`--deny-exec` (`realpath` + `PATH`/`PATHEXT` + regular file; precedence `deny-exec > allow-exec > --policy`; `EXEC_POLICY_DENIED`) | **Blocked by default (`SANDBOX_ESCAPE_BLOCKED`).** Opt-in only via host-enforced `--allow-exec` (canonical anti-TOCTOU resolution; `--deny-exec` always wins; `opts` restricted to `{ timeout, cwd, signal }`) |
| **Network & host globals** | Full host network unless blocked by `--policy readonly` worker guard | Non-configurable throwing accessors on `process`, `fetch`, `require`, `WebAssembly` (plus `execTool`/`execJson` unless `--allow-exec`); `XMLHttpRequest`/`WebSocket`/`Worker` absent -> `SANDBOX_ESCAPE_BLOCKED` |
| **Module loading** | Full Node/Bun ESM and CJS imports (filtered by `--policy readonly` worker guard on Node) | `runtime.setModuleLoader` blocks dynamic `import()` (`SANDBOX_ESCAPE_BLOCKED`); pre-scan blocks static ESM `import` / multi-file `<program.mjs>` (`SANDBOX_IMPORT_ERROR`) |
| **Host CLI plugins** | Enabled when opted in via `--plugins`, `--plugin-dir`, or `MCP_CODE_MODE_PLUGIN_DIRS` (explicit existing paths only; `import(pathToFileURL)`) | Disabled by default (`SandboxConfigError`) unless `--allow-cli-plugins` is explicitly passed; under quickjs the rejection happens before any plugin module is imported. The optional local Pi guard rules file (`MCP_CODE_MODE_PI_RULES_FILE`, ≤1 MiB, opened once and stat'ed on the same descriptor, reloaded on mtime/size/inode/ctime change) is read at runtime and fails open on a missing, unreadable or malformed file; invalid or nested-greedy-quantifier patterns are skipped (local rules are advisory and never embedded in the generated extension). |
| **Error spoofing** | Host-side `ToolCallError` instances and worker serialization | Per-run 16-byte random nonce + guest `WeakMap` for `ToolCallError` revival |
| **Memory, stack & bridge** | Host OS limits + `--max-tool-calls`/`--max-upstream-bytes`/`--max-inflight`/`--subcall-timeout-ms` | Adds `--sandbox-memory-mb` (`8..1024`, default `64`), `--sandbox-stack-kb` (`64..8192`, default `512`), `maxBridgeBytes` (captured intrinsics + host `Buffer.byteLength`) |
| **CPU & GC-thrash loops** | `worker.terminate()` on `timeoutMs` (exit `124`, `timedOut: true`) | Two-layer watchdog: `SharedArrayBuffer` `setInterruptHandler` (`<1 ms`) + `worker.terminate()` hard-kill after `~75 ms` grace; poisoned workers recycled |

---

## 6. Declarative Packs & Safe `codemode.config.json` (Anti-Repo-Hijacking)

- **Level A declarative JSON packs (`schemas/pack.schema.json`, `--pack <path>`):** zero-code JSON only (no `import()`, no arbitrary JS). Rejects prototype-pollution keys (`__proto__`, `prototype`, `constructor`), preset collisions, unsafe nested-quantifier regexes, files > 512 KiB, and conflicting `keepFields`/`dropFields`. Under `--sandbox quickjs` without `--allow-cli-plugins`, declarative `wrapPresets`, `wrapAutoRules`, `guardRules`, and `projections` load normally; only CLI `manifest` entries are omitted with a warning.
- **`codemode.config.json` (`schemas/config.schema.json`, `--config <path>`, `--no-config`):** strict precedence `CLI flags > env vars > --config > user config (~/.config/mcp-code-mode/codemode.config.json) > repo config (<cwd>/codemode.config.json)`.
  - **Anti-repo-hijacking:** repo configs are restricted to the safe allowlist (`schemaVersion`, `packs`, `catalogLimit`, `compact`, `project`, `maxOutputChars`, `wrapPreset`). Any security or execution key (`profile`, `sandbox`, `policy`, `allowCliPlugins`, `allowDestructive`, `allowExec`, `allowRemote`, `allowTools`, `denyTools`, `denyServers`, `denyExec`, `pluginDirs`, `mcpConfig`, `upstreamsFile`, `auditLog`, `redact`, `redactPatterns`, `quotas`, `manifest`, `readOnlyTools`) is stripped with a `CONFIG_REPO_HIJACK_BLOCKED` warning.
  - **Repo pack confinement:** packs declared in a repo config are locked to `confinedRoot: <cwd>` (realpath check blocks `../` and symlink escapes with `PACK_CONFINEMENT`), `allowManifest: false` (blocks CLI manifest smuggling with `PACK_MANIFEST_FORBIDDEN`), and `allowRewrite: false`: their `guardRules` can never set `canRewrite` and any `suggestedCommand` is dropped, so a repo pack cannot substitute a different shell command.
  - **POSIX permissions guard:** a group/world-writable user config is untrusted, so the whole file is ignored (data, security keys, and packs) with `CONFIG_INSECURE_PERMISSIONS` — it can neither relax protections nor be trusted to tighten them.
  - **Precedence at load time:** the effective sandbox (`last --sandbox` > `CODEMODE_SANDBOX` > `config.sandbox`) and `allowCliPlugins` are resolved before external plugins are imported, and the sandbox value is normalized with `parseSandboxMode` (an invalid or missing value fails closed to `quickjs`). A config `policy` can never loosen a `--preset read` readonly policy.

---

## 7. Deployment Security Checklist

- [ ] Enable `--sandbox quickjs` whenever an LLM generates `run_code` snippets without human approval.
- [ ] Pair `--sandbox quickjs` with `--policy readonly` (or `--preset read`) and least-privilege `--allow-tools` / `--deny-tools`.
- [ ] Set a persistent `>= 32`-byte `MCP_AUDIT_HMAC_KEY` in the host supervisor (never inside agent-editable `.env` files in the workspace) and verify receipts in CI/cron with `mcp-code-mode verify-audit <file>`.
- [ ] Keep `--spill-dir` and `--audit-log` on private per-user storage (`0700`/`0600` on POSIX, `%LOCALAPPDATA%` on Windows).
- [ ] Keep `--serve-mcp --http` bound to `127.0.0.1` unless placed behind an authenticating TLS reverse proxy.
