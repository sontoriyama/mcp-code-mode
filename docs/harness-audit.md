# Runtime Invariant Audit: `mcp-code-mode` v2.33.0 vs. 9 Harness Components

This document audits `@sontoriyama/mcp-code-mode` (`v2.33.0` runtime baseline, shipped unchanged in docs-only patch `v2.33.1`; MIT, Node.js `>=20.10` ESM / Bun, `0` core runtime dependencies) against the nine agent-harness components described across two 2026 primary engineering studies: LangChain's *"Improving Deep Agents with harness engineering"* (Feb 17, 2026) and Anthropic's *"Harness design for long-running application development"* (Mar 24, 2026).

> **Scope boundary (read first):** This is **not** a claim of beating Anthropic's multi-agent harnesses or LangChain's Terminal Bench 2.0 task-solving scores. `mcp-code-mode` is a **data-plane execution runtime and context firewall** — not a host agent loop or task-benchmark harness. The goal here is to map which runtime invariants are verified in code and tests today, publish where direct calls or peers win, state what was deliberately left unbuilt, and record explicit retirement criteria for components that compensate for current model limitations.

---

## Primary Sources & Verified Context

| Source | Primary Claim & Measured Numbers | Methodological Caveat |
| :--- | :--- | :--- |
| **[LangChain](https://www.langchain.com/blog/improving-deep-agents-with-harness-engineering)** (Vivek Trivedy, Feb 17, 2026) | Terminal Bench 2.0 (**89 tasks**), fixed model (`gpt-5.2-codex`): **52.8% → 66.5%** (**+13.7 pts**) via harness engineering (`PreCompletionChecklistMiddleware`, local context injection, loop & timeout middleware, reasoning-budget sandwich `xhigh-high-xhigh` [66.5%] vs `xhigh` [53.9%, timeouts] and `high` [63.6%], plus a LangSmith *Trace Analyzer Skill*). | The +13.7 pts bundle prompt rewrites, context injection, loop/timeout guards, and reasoning budgets — not two isolated edits. Single model, single benchmark. |
| **[Anthropic](https://www.anthropic.com/research/harness-design-long-running-apps)** (Mar 24, 2026) | 3-agent harness (planner, generator, Playwright-MCP evaluator) vs. single agent on a 2D retro game maker (16 features, 10 sprints; single agent produced a broken game with non-responsive input). Harness was **>20x more expensive** (reported as ~20 min / $9 vs. ~6 h / $200). V2 built a DAW in ~4 h / $124; upgrading to Opus 4.6 let the team **remove** context resets and sprint scaffolding. | `n = 1` per arm, author-judged output quality rather than an automated benchmark. Explicitly argues scaffolding becomes dead weight as models improve. |

---

## 9-Component Audit Matrix (`v2.33.0`)

| # | Harness Component | `v2.33.0` Status | Verified Code & Test Evidence | Known Limits / Negative Probes | Deliberate Boundary / Rejection |
| :---: | :--- | :--- | :--- | :--- | :--- |
| **1** | **Tools** | **Implemented** (5 static MCP tools, lazy discovery, CLI manifests & plugins) | [`src/mcp-server.mjs`](../src/mcp-server.mjs), [`src/tool-search.mjs`](../src/tool-search.mjs), [`src/ts-types.mjs`](../src/ts-types.mjs), [`src/manifest.mjs`](../src/manifest.mjs), [`src/plugin-loader.mjs`](../src/plugin-loader.mjs), [`test/mcp-server.test.mjs`](../test/mcp-server.test.mjs), [`test/round11n-plugin-loader.test.mjs`](../test/round11n-plugin-loader.test.mjs) | No MCP `resources`/`prompts`, no interactive OAuth. Loses to direct MCP on catalogs below **~15 real / ~35 synthetic tools** (+73% overhead at 20 synthetic). | No speculative tool/plugin sprawl without a measured case. |
| **2** | **Loop** | **Single-run bounded only** (host owns outer loop) | [`src/quota.mjs`](../src/quota.mjs), [`src/executor.mjs`](../src/executor.mjs), [`src/inline-worker-host.mjs`](../src/inline-worker-host.mjs), [`test/v110-quota.test.mjs`](../test/v110-quota.test.mjs), [`test/v110-cancellation.test.mjs`](../test/v110-cancellation.test.mjs) | No multi-turn agent loop, no turn-count cap across prompts, no `PreCompletionChecklistMiddleware`. | **Rejected by design:** duplicating the host loop creates two competing termination/permission arbiters ([ADR 0001](./adr/0001-coexistence-with-native-codemode.md)). |
| **3** | **Environment** | **Implemented** (fail-closed QuickJS-WASM + killable Worker host mode) | [`src/sandbox/index.mjs`](../src/sandbox/index.mjs), [`src/sandbox/quickjs-runner.mjs`](../src/sandbox/quickjs-runner.mjs), [`src/sandbox/quickjs-worker-host.mjs`](../src/sandbox/quickjs-worker-host.mjs), [`src/readonly-guard.mjs`](../src/readonly-guard.mjs), [`test/sandbox-quickjs.test.mjs`](../test/sandbox-quickjs.test.mjs), [`test/isolated-exec.test.mjs`](../test/isolated-exec.test.mjs) | Default `--sandbox none` is **NOT a sandbox** (full OS privileges). QuickJS-WASM adds ~70x CPU overhead on tight JS loops. Bun lacks ESM loader hooks for `--policy readonly`. | Zero core deps: WASM peers are optional and **fail closed** (`SANDBOX_UNAVAILABLE`) rather than silently downgrading. |
| **4** | **Context** | **Implemented** (catalog collapse + `0600` spill + grep/BM25 + CLI recipes) | [`src/spill.mjs`](../src/spill.mjs), [`src/spill-search.mjs`](../src/spill-search.mjs), [`src/recipes.mjs`](../src/recipes.mjs), [`test/spill-save.test.mjs`](../test/spill-save.test.mjs), [`test/round11g-spill-search.test.mjs`](../test/round11g-spill-search.test.mjs), [`test/round11k-read-spill-bm25.test.mjs`](../test/round11k-read-spill-bm25.test.mjs), [`test/compact.test.mjs`](../test/compact.test.mjs) | Loses on 20-tool synthetic catalog (+73% schema overhead) and 1-step passthrough calls. `elusznik` wins on in-sandbox context chars (1,758 vs. 3,246). Envelope framing costs ~530 chars vs. `context-mode`. | Deterministic truncation/projection only — no hidden LLM summarizer inside `wrap` or `run_code`. |
| **5** | **Memory** | **Ephemeral scratchpad + RO cache only** | [`src/session-state.mjs`](../src/session-state.mjs), [`src/cache.mjs`](../src/cache.mjs), [`src/plugins/engram.mjs`](../src/plugins/engram.mjs), [`test/session-state.test.mjs`](../test/session-state.test.mjs), [`test/cache.test.mjs`](../test/cache.test.mjs) | `state` is in-RAM only (64 keys, 2 MiB, never persisted). `--cache` caches only `readOnlyHint: true` tool calls, never `execTool`. | **Delegated by design:** persistent cross-session memory belongs to the host or a dedicated memory server (e.g., Engram) to keep core 0-dep. |
| **6** | **Verification** | **Self-verifying runtime** (not model-output verifier) | [`.github/workflows/ci.yml`](../.github/workflows/ci.yml), [`src/doctor.mjs`](../src/doctor.mjs), [`scripts/verify-pack.mjs`](../scripts/verify-pack.mjs), [`scripts/sync-skills.mjs`](../scripts/sync-skills.mjs), [`scripts/release-verify.mjs`](../scripts/release-verify.mjs), [`test/pack-hygiene.test.mjs`](../test/pack-hygiene.test.mjs) | Verifies runtime, skills parity, tarball hygiene, and release state — **does not** verify whether the LLM solved the user's coding task. | **Rejected by design:** no built-in planner/evaluator multi-agent verifier inside the tool runner. |
| **7** | **Permissions** | **Implemented** (deny-by-default destructive gate, readonly, anti-TOCTOU exec, guards) | [`src/policy.mjs`](../src/policy.mjs), [`src/redact.mjs`](../src/redact.mjs), [`src/recipe-rules.mjs`](../src/recipe-rules.mjs), [`src/hook-enforce.mjs`](../src/hook-enforce.mjs), [`src/pi-extension.mjs`](../src/pi-extension.mjs), [`test/destructive-policy.test.mjs`](../test/destructive-policy.test.mjs), [`test/round11l-pi-extension.test.mjs`](../test/round11l-pi-extension.test.mjs) | In `--sandbox none`, `--allow-tools` is a registry guardrail only. `--serve-mcp --http` has no built-in auth. `[redacted]` is pattern/entropy-based, not a binary/DLP scanner. Windows relies on `%LOCALAPPDATA%` NTFS ACL inheritance. | Host-owned policy: `run_code` args (`additionalProperties: false`) can never relax policy, quotas, redaction, or sandbox mode. |
| **8** | **Observability** | **Implemented** (offline HMAC-SHA256 audit log + local `stats --since`) | [`src/audit.mjs`](../src/audit.mjs), [`src/call-trace.mjs`](../src/call-trace.mjs), [`src/telemetry.mjs`](../src/telemetry.mjs), [`src/stats.mjs`](../src/stats.mjs), [`test/v190-audit.test.mjs`](../test/v190-audit.test.mjs), [`test/round11k-stats-since.test.mjs`](../test/round11k-stats-since.test.mjs) | No hosted trace-analyzer agent pipeline. Local audit file cannot detect deletion of an entire run or trailing file truncation without a remote append-only sink. `stats --since` only attributes timestamped runs (last 500). | Zero network telemetry and zero payloads in receipts; verifiable offline with `verify-audit` without SaaS dependencies. |
| **9** | **Evals** | **Partial** (reproducible wire/correctness benches; **no `pass@1` yet**) | [`bench/benchmark.mjs`](../bench/benchmark.mjs), [`bench/compare.mjs`](../bench/compare.mjs), [`bench/spill-search-bench.mjs`](../bench/spill-search-bench.mjs), [`bench/results/README.md`](../bench/results/README.md), [`scripts/harness-probe.mjs`](../scripts/harness-probe.mjs) | **No task-completion `pass@1` metric yet (I1).** Offline bench reports `est. chars/4` unless `--provider` is passed. `pi` **probed negative** for MCP bridge; several hosts remain "compatible by design". | Never fabricate or extrapolate task-success percentages from wire-byte savings. |

---

## Detailed Runtime Findings by Component

### 1. Tools
- **Verified in `v2.33.0`:** Dual-era MCP server (`--serve-mcp`, stdio + Streamable HTTP/SSE) exposing 5 static tools (`run_code`, `read_spill`, `list_tools`, `search_tools`, `describe_tool`; plus gated `list_spills`), lazy upstream spawning via `Proxy`, dynamic `notifications/tools/list_changed` invalidation, zero-dep lexical `search_tools` ([`src/tool-search.mjs`](../src/tool-search.mjs)), compact TypeScript signature rendering from `outputSchema` or runtime LRU inference ([`src/ts-types.mjs`](../src/ts-types.mjs)), declarative `--manifest` CLIs ([`src/manifest.mjs`](../src/manifest.mjs)), opt-in built-in plugins (`gh`, `engram`, `moli`, `obscura`), and explicit `--plugin-dir` external plugins ([`src/plugin-loader.mjs`](../src/plugin-loader.mjs)) with regex length/quantifier validation and QuickJS pre-import gating.
- **Known limits:** No MCP `resources`/`prompts`, no built-in interactive OAuth flow (static bearer headers only). Below **~15 real tools (~35 synthetic tools)**, direct MCP schema cost is lower than our 5-tool static surface.

### 2. Loop
- **Verified in `v2.33.0`:** Bounds a **single execution** with a hard timeout in worker and QuickJS modes (`--timeout-ms`, default `120000` ms, exit `124`; synchronous infinite loops can exceed `--timeout-ms` if running in-process via `CODEMODE_INPROCESS=1` or default-policy fallback), FIFO serialization of `run_code` calls ([`src/mcp-server.mjs`](../src/mcp-server.mjs)), per-call `AbortSignal` propagation (`notifications/cancelled`), and opt-in host-side per-run quotas ([`src/quota.mjs`](../src/quota.mjs): `--max-tool-calls` / `QUOTA_TOOL_CALLS`, `--max-upstream-bytes` / `QUOTA_UPSTREAM_BYTES`, `--max-inflight` / `QUOTA_INFLIGHT`, `--subcall-timeout-ms` / `SUBCALL_TIMEOUT`).
- **Deliberate rejection:** No outer agent loop, no cross-turn retry limit, and no `PreCompletionChecklistMiddleware`. In hosts like Claude Code, Codex, Pi, or gentle-ai, the host already owns the turn loop and completion checks. Adding a second termination check inside the tool runner creates two competing arbiters over the same action.

### 3. Environment
- **Verified in `v2.33.0`:**
  - **`--sandbox quickjs`:** QuickJS-ng WASM compiled with `-s FILESYSTEM=0` ([`src/sandbox/quickjs-runner.mjs`](../src/sandbox/quickjs-runner.mjs), [`src/sandbox/quickjs-bootstrap.mjs`](../src/sandbox/quickjs-bootstrap.mjs), [`src/sandbox/quickjs-worker-host.mjs`](../src/sandbox/quickjs-worker-host.mjs)): fresh `Runtime` + `Context` per run, bounded heap (`--sandbox-memory-mb 8..1024`) and stack (`--sandbox-stack-kb 64..8192`), `maxBridgeBytes` UTF-8 checks, two-layer watchdog (`SharedArrayBuffer` interrupt + `worker.terminate()` hard-kill after ~75 ms grace), and **fail-closed** `SANDBOX_UNAVAILABLE` if optional peer packages are missing. Blocked globals (`process`, `fetch`, `require`, `WebAssembly`, dynamic `import()`, and `execTool`/`execJson` without `--allow-exec`) fail with `SANDBOX_ESCAPE_BLOCKED` ([`test/sandbox-quickjs.test.mjs`](../test/sandbox-quickjs.test.mjs)).
  - **`--sandbox none` (default):** Explicitly declared as **NOT a security sandbox** ([`docs/sandbox.md`](./sandbox.md)). By default runs each program in a fresh killable `worker_threads` Worker (`execArgv: []`, [`src/inline-worker-host.mjs`](../src/inline-worker-host.mjs)) that returns a timeout envelope on synchronous infinite loops ([`test/isolated-exec.test.mjs`](../test/isolated-exec.test.mjs)). Under default policy, `CODEMODE_INPROCESS=1`, a standalone binary missing the worker script, or non-cloneable `args` fall back to in-process execution ([`src/executor.mjs`](../src/executor.mjs)), where `setTimeout` cannot preempt a synchronous infinite loop and can exceed `--timeout-ms`. Under `--policy readonly`, worker shims ([`src/readonly-guard.mjs`](../src/readonly-guard.mjs), [`src/readonly-fs-shim.mjs`](../src/readonly-fs-shim.mjs)) block FS writes, `fs.watch*`, `child_process`, and network APIs as defense-in-depth, ignore `CODEMODE_INPROCESS=1`, and fail closed (`READONLY_POLICY_BLOCKED`) when a worker is unavailable.
- **Known limits:** QuickJS-WASM incurs ~70x CPU overhead on tight JS loops (use it for I/O orchestration + `spill.grep`, not heavy CPU crunching). On Bun, ESM imports of `node:fs`/`node:child_process` are not intercepted by `--policy readonly` because Bun has no ESM loader hooks.

### 4. Context
- **Verified in `v2.33.0`:** Three complementary mechanisms:
  1. **Catalog collapse (`--catalog-limit 0`):** Static ~1,951 est. tok (7.6 KB) in `v2.33.0` with 0 upstream spawns until first use: **−65%** on 42 real GitHub+FS tools (5,618 → 1,951 est. tok), **−71%** on 120 synthetic tools (6,816 → 1,951 est. tok), and **−85%** on 200 typed tools (17,389 → 2,544 est. tok; **−93%** vs. plain MCP with `outputSchema` at 36,266 est. tok). Archived baselines: `v2.8` ([`bench/results/benchmark-2026-12-23-v2.8.md`](../bench/results/benchmark-2026-12-23-v2.8.md): 1,923 est. tok, −66% / −72% / −86%) and `v2.6.4` verified with `--provider gemini` (`count_tokens`: **−62%**, **−67%**, and **−81% / −90%**).
  2. **Searchable `0600` disk spill outside the repo:** [`src/spill.mjs`](../src/spill.mjs) + [`src/spill-search.mjs`](../src/spill-search.mjs) provide `spill.read()` pagination, streaming regex `spill.grep()` with exact offsets, deterministic pure-JS BM25 `spill.search()` / MCP `read_spill({ query, mode: "bm25" })` ([`bench/spill-search-bench.mjs`](../bench/spill-search-bench.mjs): 5/5 vs. 0/5 top-5 relevant hits on a 62 KB spill, ~273 vs. ~361 est. tok), and redacted `spill.save()`.
  3. **Bounded envelopes & CLI recipes:** `--compact` single-line JSON envelopes plus 6 built-in recipes (`test`, `build`, `gh-prs`, `gh-ci`, `mcp-batch`, `wrap` with 15 presets, [`src/recipes.mjs`](../src/recipes.mjs)).
- **Known limits / where we lose:**
  - **20-tool synthetic catalog (`--catalog-limit 0`):** Direct MCP wins (**1,131 vs. 1,951 est. tok**, **+73% overhead** in `mcp-code-mode`; break-even ~15 real / ~35 synthetic tools).
  - **Single 1-step passthrough call:** Direct MCP wins (lower latency and zero framing tax).
  - **Peer comparison (`bench/compare.mjs`, archived in [`bench/results/README.md`](../bench/results/README.md)):** On the fixed 10 × 4 KB filtering task, `mcp-code-mode` cuts plain MCP from **47,308 → 6,858 chars (−85.5%)** and **10 → 1 turn**, but loses on schema chars at 20 tools (6,053 vs. 5,195), loses on in-sandbox total chars to `elusznik` (**3,246 vs. 1,758**, though faster at 185 ms vs. 2,046 ms), pays **~530 chars** of envelope framing vs. `context-mode` (742 vs. 212), and takes **379 ms vs. 181 ms** with a real upstream.

### 5. Memory
- **Verified in `v2.33.0`:** Bounded in-RAM `state` scratchpad (`64` keys, `2 MiB`, JSON-cloned, isolated per HTTP session, never written to disk; [`src/session-state.mjs`](../src/session-state.mjs)) and cross-run `--cache` limited strictly to tools declaring `annotations.readOnlyHint: true` ([`src/cache.mjs`](../src/cache.mjs)).
- **Deliberate boundary:** No persistent cross-session agent memory store. Long-term memory belongs to the host or a dedicated memory MCP/CLI (e.g., the opt-in [`src/plugins/engram.mjs`](../src/plugins/engram.mjs) plugin) so `mcp-code-mode` stays zero-dep and orthogonal to session-memory tools like `context-mode`.

### 6. Verification
- **Verified in `v2.33.0`:**
  - **Test suite:** 71 test files in `npm test` (`--test-concurrency=2`), plus [`test/binary.test.mjs`](../test/binary.test.mjs) in `npm run test:binary` and 2 standalone test files on disk ([`test/ronda-4-cr-hardening.test.mjs`](../test/ronda-4-cr-hardening.test.mjs), [`test/round12-noise-presets.test.mjs`](../test/round12-noise-presets.test.mjs); 74 `.test.mjs` files total).
  - **CI matrix ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)):** **14 jobs on `main`** (`7 test` + `2 bun-test` + `1 pack-smoke` + `2 pack-binary` + `2 quickjs-sandbox`) — `test` (Ubuntu/Windows × Node 20.10.0, 22, 24; macOS × Node 24 including its standalone-binary smoke step), `bun-test` (Ubuntu/Windows), `pack-smoke` (Ubuntu tarball install + stdio MCP smoke), `pack-binary` (Ubuntu/Windows), and `quickjs-sandbox` (Ubuntu/Windows with `CODEMODE_REQUIRE_QUICKJS=1`, zero skips). Pull requests run a reduced 7-job matrix (`unit` fast group on Node 24, `test` on Ubuntu + Windows Node 24, and one OS per auxiliary job); the suite itself is split into `npm run test:fast` and `npm run test:slow`.
  - **Operational verifiers:** `src/doctor.mjs` (~1,259 lines, read-only diagnostics + live hook probe + PATH shadowing + skill SHA-256 drift), `npm run skills:check` (byte-for-byte parity across 4 skill targets), `npm run pack:check` ([`scripts/verify-pack.mjs`](../scripts/verify-pack.mjs): zero deps, zero install scripts, strict `engines.node`, OIDC provenance, tarball allowlist), `scripts/harness-probe.mjs`, and `npm run release:verify`.
- **Boundary:** These checks verify the **runtime and distribution contract**, not whether an LLM produced correct application code.

### 7. Permissions & Security
- **Verified in `v2.33.0`:**
  - **Deny-by-default destructive gate (`src/policy.mjs`):** Upstream tools declaring `annotations.destructiveHint: true` are rejected pre-dispatch (`DESTRUCTIVE_TOOL_BLOCKED`) unless `--allow-destructive` is set; unreachable upstream catalogs fail closed (`DESTRUCTIVE_POLICY_UNVERIFIED`).
  - **Strict readonly & exec control (`src/policy.mjs`):** `--policy readonly` admits tools declaring `readOnlyHint: true` and non-destructive tools matched by `--readonly-tools` (tools declaring `destructiveHint: true` remain blocked even if matched; incompatible with `--allow-destructive`, error `READONLY_POLICY_BLOCKED`). Direct `execTool`/`execJson` commands are gated by canonical anti-TOCTOU `--allow-exec`/`--deny-exec` (`realpath` + `PATH`/`PATHEXT` + regular file; precedence `deny-exec > allow-exec > --policy`, error `EXEC_POLICY_DENIED`).
  - **Tool/server denylists & guards:** `--deny-tools` overrides `--allow-tools` (`TOOL_DENIED`); `--deny-servers` prevents spawning excluded servers. `src/recipe-rules.mjs` is the single source of truth shared by `PreToolUse` hooks (`src/hook-enforce.mjs`, `init`) and the generated Pi/Gentle Shell `tool_call` extension (`src/pi-extension.mjs`, pinned by parity tests in [`test/round11l-pi-extension.test.mjs`](../test/round11l-pi-extension.test.mjs)).
  - **Default-on secret scrubbing (`src/redact.mjs`):** Scrubs headers, JWTs, known vendor prefixes, PEM keys, URL userinfo, sensitive keys, and high-entropy tokens across spills, previews, `spill.save()`, and error stacks while preserving paths/UUIDs/SHAs/SRI hashes (`test/redact.test.mjs`, `test/redaction-r2.test.mjs`).
- **Known limits:** See [`docs/security-threat-model.md`](./security-threat-model.md) — under `--sandbox none`, `--allow-tools` does not block direct `node:fs`/`node:child_process`; `--serve-mcp --http` has no authentication (loopback default; place behind an authenticating reverse proxy if exposed); `[redacted]` does not scan binary buffers or short unlabelled secrets; Windows NTFS ACL isolation depends on `%LOCALAPPDATA%` inheritance.

### 8. Observability
- **Verified in `v2.33.0`:**
  - **Offline HMAC-SHA256 audit log ([`src/audit.mjs`](../src/audit.mjs)):** `--audit-log <file>` appends one `0600` NDJSON receipt per sub-call (rejecting symlinks/FIFOs, never recording argument values, payloads, or keys, stripping `MCP_AUDIT_HMAC_KEY*` from child processes, and using single-evaluation `snapshotArgs` against TOCTOU getters). Offline verification via `mcp-code-mode verify-audit <file>` checks constant-time `receiptMac` and contiguous per-run `callId`s across key rotations (`MCP_AUDIT_HMAC_KEYS`, [`test/v190-audit.test.mjs`](../test/v190-audit.test.mjs)).
  - **Call trace & local telemetry:** Bounded top-N slowest sub-calls in `stats.calls` (`src/call-trace.mjs`, `--call-trace-limit`), plus 100% local zero-network `stats`/`gain --since` counters (`src/telemetry.mjs`, `src/stats.mjs`, disableable with `--no-telemetry`).
- **Known limits:** Per-receipt HMAC + per-run `callId` checks detect edits, forgeries, and in-run gaps, but detecting deletion of an entire run or trailing file lines requires shipping receipts to an append-only remote sink. Unlike LangChain's LangSmith *Trace Analyzer Skill*, there is no automated multi-agent trace-analysis pipeline.

### 9. Evals
- **Verified in `v2.33.0`:**
  - **Deterministic wire + correctness checks:** [`bench/benchmark.mjs`](../bench/benchmark.mjs) (`assertExpectedPrSummary`), [`bench/compare.mjs`](../bench/compare.mjs) (`expectFourRows`), and [`bench/spill-search-bench.mjs`](../bench/spill-search-bench.mjs).
  - **Explicit variance and token-method accounting:** `bench/compare.mjs` prints `reproducibleContext: true, reproducible: false` (0% variance on `schemaChars`/`turns`, ≤0.1% on `resultChars`, 9–39% on wall-clock `ms`). `bench/benchmark.mjs` labels default offline runs `est. chars/4` and exposes `--provider anthropic|gemini` for exact provider `count_tokens`.
  - **Explicit `Harness Fit` evidence tiers:** [`README.md#harness-fit`](../README.md#harness-fit) distinguishes `CI-tested`, `Manually verified` (Jan 0.8.8, Muse, Command Code, Antigravity), `Probed (negative)` (`pi` via `scripts/harness-probe.mjs`), and `Compatible by design` (Cursor, Claude Desktop, Windsurf, Codex CLI, Claude Code — not yet live-probed).
- **Primary real gap:** No end-to-end agent `pass@1` task-completion evaluation exists yet (see [I1 below](#i1-honest-framing-of-unmeasured-pass1-task-evals)).

---

## Deliberate Rejections (Control Plane vs. Data Plane)

| Pattern from 2026 Papers | Decision | Engineering Rationale |
| :--- | :---: | :--- |
| **Host-level outer agent loop & `PreCompletionChecklistMiddleware`** (LangChain) | **Rejected** | The host (Claude Code, Codex, Pi, gentle-ai) already owns turns, retries, and review gates. Adding a second completion gate inside the tool runner causes two arbiters to deadlock or rubber-stamp each other. |
| **Built-in multi-agent Planner / Evaluator** (Anthropic) | **Rejected** | Anthropic reported >20x cost on `n = 1` and removed sprint/reset scaffolding on Opus 4.6. Subagent delegation belongs to the host's routing policy, not inside an MCP/CLI bridge. |
| **Persistent session memory / SQLite compaction store** | **Rejected** | Adds native module dependencies and duplicates dedicated memory servers (Engram, `context-mode`). Core stays 0-dep and composable. |
| **Speculative tool/plugin expansion** | **Rejected** | Every added tool schema consumes fixed context and creates another failure mode. New core tools/recipes require a measured case. |

---

## Component Obsolescence Registry (I2)

Anthropic's Mar 2026 study demonstrated that scaffolding built to work around one model generation becomes dead weight on the next (Opus 4.6 allowed removing context resets and sprint structures). Every component in `mcp-code-mode` therefore declares the **2026 limitation it compensates for** and the **explicit condition under which it should be demoted or retired**:

| Component | 2026 Limitation Compensated | Re-Test Mechanism | Demotion / Retirement Condition | Survives Stronger Models? |
| :--- | :--- | :--- | :--- | :---: |
| **`--catalog-limit 0` + `search_tools` / `describe_tool`** | Hosts inject entire MCP tool catalogs every turn; models degrade when choosing among 40–200 tools. | `node bench/benchmark.mjs` (Scenarios 1a–1e, 6) + future I1 on hosts with ≥15 real tools | Demote from primary pitch once major hosts ship native deferred tool search with invariant prompt caching; retain for legacy/CLI hosts. | Partial (host-dependent) |
| **`spill.search` (BM25) & `spill.grep`** | Large tool outputs blow up context windows (`O(N²)` re-read cost across turns) and models lose exact offsets in multi-KB logs. | `npm run bench:search` + future I1 retrieval tasks over >10 KB outputs | Retire BM25 ranking if host context windows become effectively free with zero needle-in-a-haystack degradation. | Partial |
| **1-turn `mapBounded` batching (`run_code`)** | Sequential N+1 LLM round trips add latency and leak intermediate payloads into prompt history. | `node bench/benchmark.mjs` (Scenarios 2, 3, 7a) | Retire only if MCP hosts natively execute server-side batched fan-outs with local filtering and zero intermediate token replay. | Likely |
| **CLI recipes & noisy-command guards (`test`, `build`, `wrap`, `mcp-code-mode-guard.js`)** | Raw CLI logs (`node --test`, `git diff`, `docker logs`) waste thousands of context tokens per turn. | [`test/round6-recetas.test.mjs`](../test/round6-recetas.test.mjs), [`test/round7-wrap.test.mjs`](../test/round7-wrap.test.mjs), [`test/round11l-pi-extension.test.mjs`](../test/round11l-pi-extension.test.mjs) | Retire individual recipes/rules when the underlying host or CLI provides lossless structured filtering natively. | Partial |
| **`--sandbox quickjs`** | Models write unreviewed code and ingest untrusted prompt-injection payloads from external tools. | `CODEMODE_REQUIRE_QUICKJS=1 node --test test/sandbox-quickjs.test.mjs` | **Do not retire on model capability alone** — only retire if the host OS/runtime provides an equivalent zero-config capability sandbox. | **Yes (security boundary)** |
| **`--policy readonly`, `destructiveHint` gate, `--allow-exec`, `[redacted]`** | Models can invoke mutating tools unexpectedly or echo credentials into prompt history / spill artifacts. | [`test/destructive-policy.test.mjs`](../test/destructive-policy.test.mjs), [`test/redact.test.mjs`](../test/redact.test.mjs), [`test/redaction-r2.test.mjs`](../test/redaction-r2.test.mjs) | **Do not retire on model capability alone** — least-privilege enforcement and secret scrubbing are system invariants, not capability workarounds. | **Yes (security boundary)** |
| **`--audit-log` HMAC & `verify-audit`** | Tool calls executed inside agent sessions lack tamper-evident offline accountability. | [`test/v190-audit.test.mjs`](../test/v190-audit.test.mjs) | **Do not retire on model capability alone** — forensic auditability is an operational/compliance invariant. | **Yes (governance boundary)** |

**Operational review rule:** Non-security components are re-evaluated on major model/host shifts. If a non-security component fails to show measurable savings across two consecutive reviews, propose removing it in an isolated PR rather than carrying dead surface area.

---

## I1: Honest Framing of Unmeasured `pass@1` Task Evals

> **Current status in `v2.33.0`: NOT IMPLEMENTED.**
> There is **no** `pass@1`, solve-rate, or end-to-end agent accuracy benchmark in this repository today. `expectFourRows` ([`bench/compare.mjs`](../bench/compare.mjs)) and `assertExpectedPrSummary` ([`bench/benchmark.mjs`](../bench/benchmark.mjs)) assert that a scripted filter returned the right rows — they verify the harness, not whether an LLM completes real engineering tasks better with `mcp-code-mode` than without it.

**Why this matters:** LangChain and Anthropic evaluate *task outcomes*, whereas `v2.33.0` evaluates *wire bytes, schema tokens, turns, and runtime safety invariants*. Those measure different things and must never be conflated.

**Minimal harness required before publishing any task-success claim (planned, not built):**
1. A small deterministic fixture repository (~30 files, `node --test` suite with 3 controlled failures) plus 6–8 fixed tasks (e.g., fix failing tests without editing assertions; extract exact aggregates across multi-page tool responses).
2. One fixed model evaluated across three arms (`direct MCP / raw CLI`, `CLI + skill`, `--serve-mcp`) with ≥2 repetitions per task to capture variance.
3. Recorded per task and arm: binary `passed` (test suite green), `pass@1`, median turns to completion, wall-clock duration, and provider-measured token counts (`count_tokens`).
4. Raw run artifacts committed under `bench/results/tasks-<date>.md` with full OS, Node, model, and commit metadata.

Until that harness exists and its raw outputs are committed, all claims in this repository stay strictly scoped to measured wire/context efficiency and verified runtime invariants.

---

## Reproduce & Verify Locally

Run from a source clone (`test/`, `bench/`, and `scripts/` are excluded from the published npm tarball by `package.json#files`). If `MCP_CODE_MODE_PLUGIN_DIRS` is set in your shell environment, unset it first so baseline tests do not inherit external plugins. For step 4, reproducing the `context-mode` and `elusznik` peer comparison rows requires configuring `CONTEXT_MODE_CLI`, `ELUSZNIK_SERVER`, and `ELUSZNIK_PYTHON` as documented in [`bench/results/README.md`](../bench/results/README.md) (without them, `bench/compare.mjs` still runs `direct-mcp` vs. `mcp-code-mode` and marks both peers `not-run`).

```bash
# 1. Core test suite (71 test files, concurrency 2) + skill parity + supply-chain tarball check
npm test && npm run skills:check && npm run pack:check

# 2. Optional QuickJS-WASM escape & policy verification (requires optional peers installed first)
npm install --no-save --ignore-scripts quickjs-emscripten-core @jitl/quickjs-ng-wasmfile-release-sync
CODEMODE_REQUIRE_QUICKJS=1 node --test test/sandbox-quickjs.test.mjs test/destructive-policy.test.mjs test/v190-audit.test.mjs
# (PowerShell: $env:CODEMODE_REQUIRE_QUICKJS='1'; node --test ...)

# 3. Offline wire benchmark (reproduces break-even +73% row and 42/120/200-tool collapse in ~10 s)
node bench/benchmark.mjs --markdown

# 4. Fixed-task comparison & BM25 search benchmark
# Note: without peer env vars, compare.mjs runs direct-mcp vs. mcp-code-mode and marks both peers not-run.
# To reproduce the context-mode / elusznik framing rows, install the peers per bench/results/README.md
# and export CONTEXT_MODE_CLI, ELUSZNIK_SERVER, and ELUSZNIK_PYTHON before running:
node bench/compare.mjs --repeat 3 && npm run bench:search

# 5. List local harness probes (including negative pi MCP-bridge probe)
node scripts/harness-probe.mjs --list
```
