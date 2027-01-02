# mcp-code-mode

[![CI](https://github.com/sontoriyama/mcp-code-mode/actions/workflows/ci.yml/badge.svg)](https://github.com/sontoriyama/mcp-code-mode/actions)
[![npm version](https://img.shields.io/npm/v/@sontoriyama/mcp-code-mode)](https://www.npmjs.com/package/@sontoriyama/mcp-code-mode)
[![npm downloads](https://img.shields.io/npm/dm/@sontoriyama/mcp-code-mode)](https://www.npmjs.com/package/@sontoriyama/mcp-code-mode)
![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-339933)
![Bun compatible](https://img.shields.io/badge/bun-compatible-fbf0df)
![Dependencies: 0](https://img.shields.io/badge/dependencies-0-blue)
![Size: ~492.9 kB tarball](https://img.shields.io/badge/tarball-492.9_kB-informational)
![License: MIT](https://img.shields.io/badge/license-MIT-lightgrey)

**Collapse 200 MCP tools and verbose CLI output into one typed turn.**

*Many tools. One turn. One bounded answer. Searchable spill — the envelope is always parseable JSON, and truncation is never blind.*

Not just an MCP proxy: portable JS code mode (`Node.js >= 20` & `Bun`, `0` core npm deps, no Docker, no daemon) that lets your agent combine **MCP servers + local CLIs + searchable `spill.grep()` + cross-run caching + production host guardrails** in one turn.

**Understand it in 15 seconds:**
- **The problem it solves:** every MCP server you connect advertises its whole tool catalog on every turn, and fanning out 10 calls costs 10 round trips. `mcp-code-mode` replaces the catalog with 5 static tools (~1.9k tokens with `--catalog-limit 0`) and runs the entire fan-out as one bounded program.
- **Use it when:** your MCP catalog is large (roughly 15+ real tools) or the work is a batch — many `gh`/`git`/API/MCP lookups, noisy test or build logs, cross-file sweeps that would otherwise flood context.
- **Skip it when:** you connect one tiny server (< 8 simple tools) or run a single 1-step call — direct calls are cheaper (see the honest break-even rows in [Measured Savings](#measured-savings-npm-run-bench)).
- **How it differs from the other two token-savers:** `rtk` filters CLI stdout, `context-mode` keeps session memory in SQLite FTS5, and `mcp-code-mode` removes the MCP schema tax plus the multi-turn round trip. They compose instead of competing — see [Honest Comparison](#honest-comparison).

**Proof in one command — real `mcp-code-mode stats` output from a local workspace** (3 sample runs; telemetry never leaves the machine):

```text
mcp-code-mode stats - local savings summary

Workspace  C:\proves\agent-maxicodemode
Scope      local
Updated    2026-12-27T01:31:34.379Z

Runs           3
Tool calls     10
Collapsed      8 of 10 (80.0%) calls batched into fewer turns

Compact        56.9 KB -> 3.7 KB | saved 53.2 KB (93.4%) | runs 3
Spill          56.9 KB moved to disk | runs 3 | 3 files, 56.9 KB live
Cache          no cache lookups yet

Tracked savings (upper bound)  110.1 KB (~28,176 tokens, ~$0.08 est. at $3.00/1M input tokens; compact + spill)
```

`mcp-code-mode stats` (alias `gain`; `--json` for scripts) reads only the local per-workspace telemetry store: runs, collapsed calls, compact/spill/cache counters, and a token/USD estimate (bytes/4 at $3/1M input tokens). The combined figure is an explicit **upper bound** (`compact bytes saved + spill bytes`, which can overlap on a run that both compacted and spilled); `--json` reports the two components separately too. It records numeric counters only (zero network, no payloads) and `--no-telemetry` / `CODEMODE_NO_TELEMETRY=1` disables it — see [Trust & Security](#trust--security).

**Session delta:** `mcp-code-mode stats --since <epochMs|ISO>` (same for `gain`) windows the report to runs recorded at or after that moment, so a new install can ask "what did this session save?" instead of only seeing the lifetime total. It sums a bounded per-run ledger (the last 500 runs, each stamped with epoch milliseconds). Honest limitation: only runs recorded from this release onward carry a timestamp — runs recorded before per-run timestamps existed remain in the cumulative aggregate but cannot be attributed to a window, so `--since` reports `samples: 0` with a `note` (and `Since`/`Samples`/`Note` lines in the text output) rather than guessing or returning `NaN`.

- **Mix MCP + local CLIs in 1 turn:** Collapse upstream stdio/HTTP/SSE MCP catalogs into 5 static tools (`run_code`, `read_spill`, `list_tools`, `search_tools`, `describe_tool`) at ~1.9k tokens (`--catalog-limit 0`, 0 upstream spawns until first use), and combine them with `execTool`/`execJson`, built-in plugins (`gh`, `engram`), or declarative CLI manifests (`--manifest`) in the same script.
- **Less noise at both ends of the turn (v2.34.0):** the `wrap` recipe runs a zero-dep streaming normalizer (ANSI, `\r` progress bars, dedup with `×N`, folded vendor frames) before clipping, while the ARIA/Playwright projector folds static branches only at the LLM boundary — `tools.mcp.*` inside `run_code` still returns the raw redacted payload, and spills/cache keep the raw redacted snapshot.
- **Native JS/TS runners, `wrap --preset auto` and transactional MCP migration (v2.35.0):** `mcp-code-mode test` now parses `vitest`, `jest`, `playwright` and `bun test` output into native counts and `failingTests` (`file:line`) alongside `node --test` / `go test` / `pytest` / `cargo test`, `wrap --preset auto` picks the wrap preset from the command, and `mcp-code-mode migrate --absorb-mcps` folds your other upstream MCP servers into codemode behind a dry-run-first, `0600`-backup, rollback-safe transaction (`--restore` undoes it, `--estimate-cost <config>` prices it offline).
- **Compliance profiles, CI templates & deferred loading interop (v2.45.0):** monotonic `--profile <ci-readonly|team-safe|audit-strict>` security floors (`--print-profile [name]`, `CODEMODE_PROFILE`, blocked in repo configs), offline `verify-audit --summary --check-profile <name>` budget checks, [deferred loading coexistence guide](./docs/deferred-loading-interop.md) (Claude Code, Cursor, Codex CLI), and ready-to-use templates in [`examples/ci/`](./examples/ci/) ([compliance guide](./docs/compliance-and-ci.md)).
- **Tabular/SQL & Fetch projectors, `stats --failures`, and offline task eval:** `src/project.mjs` now bounds homogeneous SQL/tabular arrays (`_projected: 'tabular'`) and trims long HTML/Markdown fetch documents to title, URL, lead sections, and key links (keeping the raw upstream payload inside `run_code` and raw redacted snapshots in spills; `--cache` never persists a value redaction would alter). `mcp-code-mode stats --failures [--audit-log <file>]` adds local sanitized source attribution, schema-token estimates (`est. chars/4`), aggregated failure diagnostics, and migration recommendations. Run `npm run bench:eval` (`bench/task-eval.mjs`) for a deterministic offline `pass@1` and median-turns check.
- **Searchable disk spill:** Oversized program outputs spill to `0600` disk files outside the repo — a **searchable spill — the envelope is always parseable JSON, and truncation is never blind** — so the agent pages (`spill.read()`), regex-searches (`spill.grep()`), or BM25-ranks (`spill.search()`) exact offsets without re-running tools.
- **Cross-run caching & shared HTTP gateway:** Cache `readOnlyHint: true` calls across runs (`--cache`, ~12x faster warm hits with 1 upstream call) or run one shared `--serve-mcp --http --cache` gateway for all local agents.
- **Safe by default + host-side guardrails:** Automatic secret redaction (`[redacted]`) that scrubs real credentials (`Bearer <token>`) without false-positiving normal prose (`"Bearer token is required"`), `destructiveHint` blocking on by default, opt-in `--policy readonly`, `--deny-tools`/`--deny-servers`, HMAC-hashed NDJSON `--audit-log` receipts (no payloads), pre-dispatch `QUOTA_*` limits (`--max-tool-calls`, `--max-upstream-bytes`, `--max-inflight`, `--subcall-timeout-ms`), and fail-closed QuickJS-ng WASM isolation (`--sandbox quickjs`).
- **20+ harnesses & zero-friction DX:** `--setup` and `--doctor` detect 20+ agents (Cursor, Claude Code, Codex, Antigravity, Windsurf, Cline, Jan, LM Studio, Zed, opencode…), catch skill drift via SHA-256, default to `--direct-node` on Windows, and ship compact `--help` (~2 KB) plus full `--help-all`.

| Sandbox mode | Isolation | `--allow-tools` | Available API | When to use |
| :--- | :--- | :--- | :--- | :--- |
| `--sandbox quickjs` *(optional; recommended for unreviewed model code)* | QuickJS-ng WASM (`-s FILESYSTEM=0`), **fail-closed** (`SANDBOX_UNAVAILABLE` if peers missing); escapes fail with `SANDBOX_ESCAPE_BLOCKED` | **Host-enforced** across a narrow JSON bridge | Only `tools`, `callTool`, `listTools`, `spill`, `state`, `mapBounded`, `args` — no `fs`, `child_process`, network (`fetch`), `process`, `require`, or `import()`. `execTool`/`execJson` are omitted (blocked with `SANDBOX_ESCAPE_BLOCKED`) unless `--allow-exec` is configured; `mapBounded`'s callback `{ signal }` propagates per-call cancellation. | Untrusted / model-written snippets ([Sandbox Boundary](#sandbox-boundary)) |
| `--sandbox none` *(default)* | Host Node.js / Bun (**NOT a sandbox**; same OS privileges as local `node`) | Tool-registry guardrail (does not block `node:fs` / `node:child_process`) | All helpers (`tools`, `callTool`, `listTools`, `spill`, `state`, `mapBounded`, `args`) + `execTool`, `execJson`, full Node APIs | Trusted local programs with full host access ([Sandbox Boundary](#sandbox-boundary)) |

> **Doesn't Claude Code or `pi` already do this?**
> - **Use `mcp-code-mode` for:** **Cursor, Claude Desktop, Windsurf, Codex CLI** (MCP hosts without native Code Mode), **Claude Code** when you want to collapse upstream *tool catalogs* (Claude Code v2.1.323+'s experimental native Code Mode trims tool *output*, not the upstream catalog; MCP Tool Search lazy-loads schemas without multi-step chaining), shell-only harnesses (e.g. **Command Code**, which also has a native `codemode` for MCP-only batches — see the Harness Fit row), harnesses with lazy MCP loading (e.g. **Antigravity**) needing 1-turn batched `gh`/CLI/API/MCP fan-outs with `mapBounded` + `spill.read()`, and zero-dep CI/cron scripts.
> - **Skip it if:** your harness already has full native Code Mode **enabled** with deferred MCP catalogs (e.g., `pi`, `pig` 1.7+ with `+codemode` turned on) and you do not need Node APIs or portable `.mjs` scripts — or if you only connect one tiny server (< 8 simple tools). Even alongside native Code Mode, `mcp-code-mode` still adds a context firewall for arbitrary verbose CLIs (`git`, `gh`, `docker`, `kubectl`) without blind stdout truncation plus searchable cross-call `spill.read()` / `spill.grep()`.
> - **Stability:** CLI flags, envelope schema, `@sontoriyama/mcp-code-mode/lib`, and defaults follow Semantic Versioning from `1.0.0` onward (verified on every push and PR by 14 CI jobs: Ubuntu and Windows × Node 20, 22, and 24, macOS × Node 24 including standalone-binary smoke, Bun on Ubuntu and Windows, packed-tarball smoke, Ubuntu/Windows standalone-binary smokes, and dedicated QuickJS-WASM sandbox jobs on Ubuntu and Windows).

![mcp-code-mode demo: 120 tools collapsed into 3 static tools (-90% schema tokens), 10x MCP calls batched in 1 turn (-98.3%), and searchable disk spill](https://raw.githubusercontent.com/sontoriyama/mcp-code-mode/main/assets/demo.gif)

## Measured Savings (`npm run bench`)

**Don't take these numbers on faith — reproduce them on your own machine in ~2 s with zero network:**

```bash
git clone https://github.com/sontoriyama/mcp-code-mode.git && cd mcp-code-mode && node bench/benchmark.mjs --markdown
```

Baseline below (`@sontoriyama/mcp-code-mode` `2.8.2`, `Node v24.22.1`, `win32/x64`, `2026-12-23`, full suite runs in **~4.8 s** offline, raw output archived at [`bench/results/benchmark-2026-12-23-v2.8.md`](./bench/results/benchmark-2026-12-23-v2.8.md); historical `2.6.0` and `2.1.0` baselines remain archived at [`bench/results/`](./bench/results/)). Includes a realistic 42-tool GitHub+Filesystem MCP catalog, the honest cases where direct calling wins, a 3-way 200-tool typed-output comparison, and the 4 reproducible star cases (warm fan-out latency, `--compact` on `gh`/CLI, `read_spill` vs individual MCP calls, and noisy `node --test` triage); pass `--provider anthropic` or `--provider gemini` with your API key to measure exact provider token counts via `count_tokens` (verified with `--provider gemini` on `2.6.4`: **-62%** real tokens on the 42-tool GitHub+FS catalog, **-67%** on 120 tools, and **-81% / -90%** on the 200-tool typed catalog):

| Scenario | Direct MCP | `mcp-code-mode` | Winner |
| :--- | :---: | :---: | :--- |
| **1a. Real GitHub+FS MCP (42 tools, `--catalog-limit 0`)** | 42 tools · ~5,618 tok (21.9 KB) | **5 tools · ~1,923 tok (7.5 KB)** | **`mcp-code-mode`** (**-66%** real-schema tok, 0 upstream spawn) |
| **1b. Real GitHub+FS MCP (42 tools, default `6000`)** | 42 tools · ~5,618 tok (21.9 KB) | **5 tools · ~3,208 tok (12.6 KB)** | **`mcp-code-mode`** (**-43%** real-schema tok every turn) |
| **1c. 120-tool synthetic catalog (`--catalog-limit 0`)** | 120 tools · ~6,816 tok (26.6 KB) | **5 tools · ~1,923 tok (7.5 KB)** | **`mcp-code-mode`** (**-72%** tool-schema tok, 0 upstream spawn) |
| **1d. 120-tool synthetic catalog (default `6000`)** | 120 tools · ~6,816 tok (26.6 KB) | **5 tools · ~3,209 tok (12.7 KB)** | **`mcp-code-mode`** (**-53%** tool-schema tok every turn) |
| **1e. 20-tool synthetic catalog (`--catalog-limit 0`)** | **20 tools · ~1,131 tok (4.4 KB)** | 5 tools · ~1,923 tok (7.5 KB) | **Direct MCP** (**+70%** schema overhead in `mcp-code-mode`; break-even ~35 synthetic / ~15 real tools) |
| **2. 10x ~4 KB MCP payloads + filter** | 10 turns · 60 ms · ~10,321 tok (40.3 KB) | **1 turn · 192 ms · ~678 tok (2.6 KB)** | **`mcp-code-mode`** (**-93.4%** payload tok, **10x** fewer turns) |
| **3. 6x concurrent slow MCP ops (40 ms)** | 6 turns · 339 ms · ~20 tok (0.1 KB) | **1 turn · 211 ms · ~437 tok (1.7 KB)** | **`mcp-code-mode`** (parallel + **6x** fewer turns) |
| **4. 10x small MCP fetch + aggregate** | 10 turns · 55 ms · ~56 tok (0.2 KB) | **1 turn · 179 ms · ~621 tok (2.4 KB)** | **`mcp-code-mode`** (**10x** fewer turns; tiny payloads) |
| **5. Single 1-step MCP call (1-to-1 passthrough)** | **1 turn · 61 ms · ~6 tok (0.0 KB)** | 1 turn · 164 ms · ~224 tok (0.9 KB) (`0%` turn savings, `turnsSaved: 0`) | **Direct call** (lower overhead) |

### Typed Output SDK Comparison (200-tool catalog)

| Mode | `tools/list` schema | Discovery calls | Execution results | Total (1 pass) | MCP calls |
| :--- | :---: | :---: | :---: | :---: | :---: |
| Plain MCP (200 tools, untyped) | ~12,532 tok (49.0 KB) | 0 B | ~4,857 tok (19.0 KB) | ~17,389 tok (67.9 KB) | 11 direct |
| Plain MCP (200 tools, with `outputSchema`) | ~31,409 tok (122.7 KB) | 0 B | ~4,857 tok (19.0 KB) | ~36,266 tok (141.7 KB) | 11 direct |
| `mcp-code-mode` untyped (`--catalog-limit 0`, `: unknown`) | ~1,923 tok (7.5 KB) | ~353 tok (1.4 KB) | ~601 tok (2.3 KB) | ~2,876 tok (11.2 KB) | 3 discovery + 2 `run_code` |
| `mcp-code-mode` typed (`--catalog-limit 0`, B1 `outputSchema` -> TS) | **~1,923 tok (7.5 KB)** | ~498 tok (1.9 KB) | **~96 tok (0.4 KB)** | **~2,516 tok (9.8 KB)** | 3 discovery + 1 `run_code` |

Summary (1 pass): `mcp-code-mode` typed is **-86%** vs Plain untyped (**-86%** `~tok`), **-93%** vs Plain with `outputSchema` (**-93%** `~tok`), and **-13%** vs `mcp-code-mode` untyped (**-84%** execution bytes, 1 fewer `run_code` call). Adding `outputSchema` to all 200 tools grew Plain `tools/list` by **+73.7 KB**, vs **+0.0 KB** on `mcp-code-mode --catalog-limit 0` `tools/list` (**+578 B** in compact TS discovery).

### Star Cases (Reproducible <= 30 s: Fan-Out Latency, `--compact` on `gh`/CLI, `read_spill`, Noisy Test Triage)

| Scenario | Baseline (Direct MCP / Raw CLI) | `mcp-code-mode` | Result |
| :--- | :---: | :---: | :--- |
| **7a. Warm fan-out latency (10x 40 ms slow MCP ops)** | 10 turns · 492 ms · ~33 tok (0.1 KB) | **1 turn · 45 ms · ~8 tok (0.0 KB)** | **`mcp-code-mode`** (**10.9x** faster wall-clock, **10x** fewer turns) |
| **7b. `--compact` on 5-PR `gh`/CLI batch** | 5 CLI calls · 199 ms · ~1,608 tok (6.3 KB) (vs `--full`: ~595 tok / 2.3 KB) | **1 turn · 208 ms · ~162 tok (0.6 KB)** | **`mcp-code-mode`** (**-89.9%** vs raw `gh` CLI; **-72.8%** `--compact` vs `--full`) |
| **7c. `read_spill` search vs 10 MCP calls (~40 KB)** | 10 MCP calls · 61 ms · ~10,335 tok (40.4 KB) | **2 MCP calls (`run_code` + `read_spill`) · 86 ms · ~300 tok (1.2 KB)** | **`mcp-code-mode`** (**-97.1%** wire tok via searchable redacted disk spill + grep) |
| **7d. Noisy `node --test` triage (~60 KB -> compact + spill)** | raw stdout · 46 ms · ~14,740 tok (59.0 KB) | **1 turn · 187 ms · ~118 tok (0.5 KB)** | **`mcp-code-mode`** (**-99.2%** context tok/turn, searchable redacted `spill.save()` artifact) |

> **Context-bloat defense for expensive reasoning models (`O(N²)` turn cost):** Dumping a 60 KB test or build log (~15k tokens) directly into conversation history is not a one-time cost — every subsequent reasoning turn re-pays those tokens (`O(N²)` across a session). Keep local file edits and targeted single-file reads on native parallel tools, and route noisy test/build triage (`> 8 KB`) and broad cross-file sweeps through `mcp-code-mode --compact`: keep the redacted raw log on disk with `const saved = spill.save(rawLog, 'test-output')` and `return { exitCode, pass, fail, failingTests, logPath: saved.path }`, so only a few hundred chars enter history while the full redacted output stays searchable for `spill.grep({ path: saved.path, pattern })` on failure. (`--always-spill` alone only stores the returned summary, not the raw log.) Copy-paste recipes for test triage, cross-file sweeps and DOM/log filtering are in [`SKILL.md`](./SKILL.md#recipes-keep-the-raw-output-on-disk-return-a-summary).

*Offline scripted wire benchmark reusing local pure-Node fixtures (no network, no LLM inference; full suite completes in ~4.8 s <= 30 s; tokens declared as `chars / 4` estimates alongside exact UTF-8 bytes/KB — see methodology and caveats in [`bench/results/benchmark-2026-12-20-v2.1.md`](./bench/results/benchmark-2026-12-20-v2.1.md)).*

*Wall-clock times measure local Node + IPC only (including upstream server spawn; direct `node` CLI cold start without an upstream has a median of ~156 ms over 7 runs on the reference machine, 2026-12-12, command and raw runs committed at [`bench/results/benchmark-2026-12-12.md`](./bench/results/benchmark-2026-12-12.md) — use `entrypoint.directCommand` from `mcp-code-mode --doctor` to invoke `node <pkg>/src/run.mjs` directly, which skips the npm `.cmd` shim and its `cmd.exe` hop; Bun is supported too, though with slower cold start than Node on Windows). Default offline runs estimate tokens as `chars / 4` alongside exact wire KB; pass `--provider anthropic` or `--provider gemini` to measure exact provider tokens via `count_tokens`. Run `node bench/benchmark.mjs --markdown` to reproduce on your machine.*

```bash
# 1 turn, zero temp files — lazy-spawns only the touched MCP server from .mcp.json
mcp-code-mode --mcp-config .mcp.json -e '
  const issues = await mapBounded(args.ids, 4, (id, _i, signal) =>
    tools.mcp.github.get_issue({ id }, { signal })
  );
  return issues.filter((x) => x.state === "open").map(({ id, title }) => ({ id, title }));
' '{"ids":[1,2,3,4,5,6,7,8,9,10]}'
```

> **Streams & Windows tip:** `stdout` is always valid JSON and `stderr` carries the `[codemode]` diagnostic line — do **not** mix `2>&1` when piping to `JSON.parse` / `jq` (or set `CODEMODE_QUIET=1`). On Windows, pass multiline scripts via `stdin` (`-`) or `--body-file <file>` to avoid `.cmd` shim truncation; `--setup` writes `--direct-node` (`node.exe` + `src/run.mjs`) automatically on Windows.

## High-Leverage Patterns (MCP Servers & Verbose CLIs)

| Capability | What It Solves | High-ROI Targets |
| :--- | :--- | :--- |
| **Invariant prompt caching (`--serve-mcp --catalog-limit 0`)** | Collapses large catalogs into 5 static tools (~1,900 tok, 7.4 KB) that never mutate between turns and spawn 0 upstreams until first use | GitHub, Cloudflare, Linear/Jira, Postgres, Playwright |
| **1-turn pagination & fan-out (`mapBounded`)** | Chains cursor-paginated or N-item queries and filters in Node before returning a compact summary | Notion, Stripe, Linear, `gh` issues/PRs/releases/runs |
| **Searchable disk spill for oversized outputs (`spill.grep()` / `spill.search()` / `read_spill({ all: true, query })`)** | Spills > 8 KB CLI payloads (proactive spill > 4 KB) or > 32 KB in `--serve-mcp` (or any run with `--always-spill`) to a `0600` file, searches huge files with a sliding window (`windowed: true`), or searches across every project spill via `all: true` without re-running tools | `git log`, `kubectl get -o json`, `docker inspect`, Playwright DOM, Sentry |
| **Wrap any verbose CLI without an MCP server (`--manifest`)** | Turns existing CLIs into typed, shell-free (`execFile`) batched tools via a declarative JSON manifest | `kubectl`, `aws`, `docker`, `stripe`, `supabase` |
| **Shared local HTTP gateway + cache (`--serve-mcp --http --cache`)** | Runs one shared HTTP/MCP gateway with `readOnlyHint` caching and a single collapsed catalog for all local agents on the machine | Repeated schema/docs/status lookups (Context7, Sentry, GitHub) |
| **Warm CLI daemon (`daemon start`, `--daemon`)** | Optional local daemon over a Unix socket / Windows named pipe reuses one warm server process and loaded module graph for forwarded CLI invocations (each call still starts a short-lived Node client and imports the CLI before forwarding; per-endpoint token auth, `0700`/`0600`, FIFO queue, idle exit) with byte-identical output and exit code | Repeated scripted CLI invocations (no stdin modes, no `--plugin-dir`; see `docs/cli-recipes.md`) |

```bash
# 1 turn: mix local CLI (git) + built-in plugin (gh) + spill.grep() in one bounded run
mcp-code-mode --plugins "gh" --always-spill -e '
  const [log, prs] = await Promise.all([
    execTool("git.log", "git", ["log", "-n", "20", "--oneline"]),
    tools.gh.searchPRs({ author: "@me", limit: 5 }),
  ]);
  return { recentCommits: log.split("\n").slice(0, 5), openPrs: prs.length };
'
# Follow up on the full spilled payload by regex without re-running git or gh
mcp-code-mode -e 'return spill.grep({ pattern: "quickjs|serve-mcp", maxMatches: 5, contextChars: 0 });'
# Rank the spill by relevance (BM25, pure JS, deterministic) instead of file-order regex
mcp-code-mode spill.search "connection retry timeout handshake" --limit 3 --spill-dir <dir>
```

Real `spill.search` output on a 62 KB spill (6 relevant lines planted among 900 noise lines):

```json
{"matches":[{"index":0,"score":8.1731,"text":"build: test/codemode.test.mjs:1204 flaky: connection handshake retry timeout reproduced when the socket closes mid-handshake\"}","offset":62325},{"index":1,"score":8.0783,"text":"build: src/mcp-client.mjs:590 timeout: the connection retry loop stops after 3 attempts; each handshake retry reopens the socket with a fresh connection and logs the timeout","offset":61684},{"index":2,"score":7.9381,"text":"gh-ci: src/mcp-client.mjs:733 connection pool: handshake timeout triggers one reconnect; retry succeeds only when the socket handshake finishes before the timeout","offset":62031}],"total":426,"query":"connection retry timeout handshake"}
```

`npm run bench:search` measures why it is sold only when the bench wins: on that spill `spill.grep` returns 0/5 relevant top-5 hits (~361 tokens) while `spill.search` returns 5/5 (~273 tokens).

### Ready-made programs: raw output on disk, summary in context

| Program | Saved with `spill.save()` | Returned |
| :--- | :--- | :--- |
| [`examples/ci-triage.program.mjs`](examples/ci-triage.program.mjs) | Full `gh run view --log-failed` log of each failing job | Check counts and the error lines per job |
| [`examples/pr-comments.program.mjs`](examples/pr-comments.program.mjs) | Every page of reviews, inline and conversation comments | Totals and the newest comments, 160 chars each |
| [`examples/snapshot-refs.program.mjs`](examples/snapshot-refs.program.mjs) | Playwright / Chrome DevTools accessibility snapshot | Matching `{ ref, role, name }` |

They ship inside the package (from a checkout, use the paths as written; from a global install, prefix them with `$(npm root -g)/@sontoriyama/mcp-code-mode/`). They need `spill.save()` (2.9.1 or later).

```bash
mcp-code-mode examples/ci-triage.program.mjs '{"repo":"owner/repo","pr":123}'
mcp-code-mode examples/pr-comments.program.mjs '{"repo":"owner/repo","pr":123}'
mcp-code-mode --mcp-config ./upstreams.json examples/snapshot-refs.program.mjs '{"pattern":"button|textbox"}'
# Dig into a saved artifact (logPath / rawPath / snapshotPath) without re-running anything
mcp-code-mode -e 'return spill.grep({ path: args.path, pattern: "error", contextChars: 200 })' '{"path":"<logPath>"}'
```

## Harness Fit

> **Verification levels (honest accounting):**
> - **CI-tested:** protocol/CLI/config-writer behavior exercised on every push in `.github/workflows/ci.yml`.
> - **Manually verified:** observed directly in a real local client session.
> - **Probed (negative):** run with `scripts/harness-probe.mjs` and confirmed unreachable (`pi`).
> - **Unmeasured (compatible by design):** derived from the host's documented MCP/skill contract, not yet probed live. Run `node scripts/harness-probe.mjs --run <agent> --bank <dir>` and `node scripts/harness-probe.mjs --report --bank <dir> --markdown` before treating a row as measured.

| Environment | Recommended? | Verification | Why |
| :--- | :---: | :---: | :--- |
| **MCP hosts without native Code Mode** (Cursor, Claude Desktop, Windsurf, Codex CLI) | **Yes (`--serve-mcp`)** | Unmeasured (compatible by design; `--setup` + stdio/HTTP protocol CI-tested) | Collapses multiple upstream stdio/HTTP MCP servers into 2–5 tools (`run_code`, `read_spill`, plus optional `list_tools`, `search_tools` and `describe_tool` when the catalog overflows) to cut prompt context on every turn. Pass `--catalog-limit 0` for ~1.9k constant schema tokens on catalogs of ~15+ real / ~34+ synthetic tools. |
| **Jan Desktop (`0.8.8`+)** | **Yes (`--serve-mcp`, `direct-node` on Windows)** | Manually verified (Windows `direct-node` boot) | Verified booting `codemode` with `node.exe` + `src/run.mjs` (`--setup` defaults to `direct-node` on Windows because `.cmd` wrappers fail without a shell). |
| **Claude Code (`>= v2.1.323`)** | **Catalog collapse (`--serve-mcp`)** | Unmeasured (compatible by design) | Native experimental Code Mode trims tool *output*, not the upstream tool *catalog*. Use native Code Mode for output trimming; use `mcp-code-mode --serve-mcp --catalog-limit 0` when collapsing large upstream MCP catalogs. |
| **Shell-only coding harnesses** (any agent with shell access and no native Code Mode) | **Yes (CLI)** | CI-tested (CLI E2E) | Batches `>= 4` homogeneous MCP/CLI fan-outs with bounded stdout, in-process filtering, and searchable `spill.read()` / `spill.grep()` (search a spilled payload by regex without re-running it). |
| **Muse** | **Yes (CLI)** | Manually verified (Muse QA `v2.6.1`) | Runs via CLI (`mcp-code-mode` / `node src/run.mjs`) with workspace spills; `--install-skill muse` installs to `~/workspace/custom-skills/mcp-code-mode/SKILL.md` only when `~/workspace/custom-skills` exists (no user-editable `mcpServers` JSON, so `--serve-mcp` is not applicable; note Muse's own harness output filter redacts with `<redacted>` separately from `mcp-code-mode`'s `[redacted]`). |
| **Command Code (`cmdc` >= 1.96)** | **CLI for CLI/HTTP work; native `codemode` for MCP-only batches** | Manually verified (CLI) | `cmdc` ships a native `codemode` (QuickJS sandbox, MCP-scope, read-only, `// @options` output cap + spill) — use it for pure MCP fan-outs. This CLI still adds what `codemode` does not do: CLI plugins (`gh`, `engram`), streaming `spill.grep()` search, `--serve-mcp` catalog collapse, and portability across harnesses. |
| **Non-agentic automation** (CI, cron, local scripts) | **Yes (CLI)** | CI-tested (Node 20/22/24, Bun, standalone binary) | Deterministic, zero-dep CLI to query stdio/HTTP MCP servers and emit compact JSON with spill. |
| **Antigravity & lazy-MCP harnesses** (parallel native file tools) | **Yes (CLI batching + spill)** | Manually verified (Antigravity CLI `v2.6.3`) | Keep local file reads/searches/edits on native parallel tools (lazy MCP loading already avoids eager schema bloat). Use `mcp-code-mode` in CLI mode for: (1) 1-turn `mapBounded` fan-outs across `gh`, `engram`, APIs, or external MCPs, and (2) filtering oversized payloads with automatic secret redaction, `--always-spill`, and searchable `spill.grep()` / `spill.read()`. Wire in one command: `--install-skill antigravity` (or `--setup --agents antigravity-cli`). |
| **Harnesses with full native Code Mode & deferred MCP catalogs — enabled** (e.g. PiG / `pi` with `+codemode`) | **Native for MCP; CLI for verbose CLIs + spill** | Probed (`pi`: negative for MCP bridge); CLI manually verified | Use native Code Mode for MCP-only batches (it already runs in an isolated QuickJS/wazero sandbox); use `mcp-code-mode` CLI for arbitrary verbose CLIs (`git`, `gh`, `docker`, `kubectl`) without blind stdout truncation plus searchable cross-call `spill.read()` / `spill.grep()`. For an audited MCP bridge, explicitly opt in to `--serve-mcp --sandbox quickjs` with `--audit-log`, quotas, and `--policy`. See [`docs/pig.md`](./docs/pig.md) and [`skills/pig`](./skills/pig/SKILL.md). |
| **PiG with `codemode` disabled** (PiG 1.7 default, or `-builtin:codemode`) | **Yes (CLI / stdio MCP)** | Unmeasured (compatible by design) | Without `codemode` active, stdio MCP servers configured with `codemode` exposure in `~/.pig/agent/mcp.json` are unreachable natively. `mcp-code-mode --mcp-config ~/.pig/agent/mcp.json` bridges those stdio servers immediately. |

> **Trust boundary:** Host-side guardrails (`--audit-log`, quotas, `--policy`, `--allow-tools`, redaction, `0600` spills) govern upstream calls routed through the bridge — they do **not** isolate host JavaScript unless `--sandbox quickjs` is explicitly enabled, nor do they govern tools invoked outside the bridge.

## Honest Comparison

| Solution | Scope | Zero-dep Local CLI | Catalog Collapse (`--serve-mcp`) | Searchable Disk Spill (`spill.grep`) | Best Fit |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **`mcp-code-mode`** | MCP + local CLIs + plugins | Yes (Node `>=20.10`, 0 core deps) | Yes (~1.9k tok, 2–5 static tools) | Yes (`0600` files outside repo) | Multi-harness CLI/MCP batching, catalog collapse, CI/cron |
| **Native `codemode`** (`pi`, `cmdc`) | In-process MCP tools | No (harness-bound) | Built-in to host | Host-specific | Pure MCP fan-outs inside a harness that already enables it |
| **`@cloudflare/codemode`** | Cloudflare Workers / SDK | No (edge/SDK runtime) | N/A (code-gen pattern) | No | Building custom Cloudflare-backed agent apps |
| **MCP Gateways** (MetaMCP, Docker MCP Gateway) | Centralized MCP routing | No (server/container) | Yes (proxy/router) | No | Teams running managed multi-server MCP infrastructure |
| **[`rtk-ai/rtk`](https://github.com/rtk-ai/rtk)** (~91k ★) | Transparent CLI stdout filter / proxy + `rtk init -g` hooks (Claude Code, Codex, Gemini CLI, Copilot, Cursor, OpenCode, Windsurf, Cline) | No (single Rust binary) | No (not an MCP proxy or server) | No (filters stdout; `rtk gain` reports its savings) | Trimming noisy CLI output at the process boundary with near-zero friction; **complements** `mcp-code-mode` for MCP catalog collapse and 1-turn batching. |
| **[`mksglu/context-mode`](https://github.com/mksglu/context-mode)** (~44k ★, Elastic License 2.0) | Output sandboxing in 10+ languages + session memory in SQLite FTS5/BM25, distributed via the Claude Code Plugin Marketplace | No (Node + native SQLite) | No (does not collapse MCP catalogs) | Partial (SQLite FTS5/BM25 index, not flat redacted spill files) | Keeping context and continuity across compaction in Claude Code; **pairs with** `mcp-code-mode` where the bottleneck is schema bloat, typed batching, and host governance. |

*Star counts observed on 2026-12-26 and used only as orientation; capability claims above are what the projects document for themselves.*

**Coexistence, not a head-on race:** `rtk` and `context-mode` each have tens of thousands of stars and a different target: `rtk` attacks CLI stdout noise, `context-mode` attacks session context. `mcp-code-mode` attacks the **second token tax** — upstream MCP schemas plus the multi-turn round trip — and is MIT-licensed with zero core dependencies and no native modules. Recommending a competing tool when it fits the user better is the honest default.

See [ADR 0001: Coexistence with Native `codemode`](./docs/adr/0001-coexistence-with-native-codemode.md) for the full boundary.

## Systems Trade-Offs

Three deliberate architectural choices shape this repository:

1. **Zero-dependency ESM on Node `>=20.10`:** Avoids transitive supply-chain churn and keeps the tarball small (~492.9 kB), at the cost of implementing compact helpers (bounded concurrency, redaction, NDJSON audit hashing, JSON-RPC framing) directly in `src/`.
2. **Searchable redacted `0600` disk spill + `readOnlyHint` cache over blind truncation:** Truncating stdout silently forces agents to re-run expensive tools and lose offsets. Spilling oversized outputs outside the repo lets agents grep exact lines without mutating the working tree or repeating upstream calls.
3. **Defense in depth (opt-in isolation + host guardrails):** `--policy readonly`, default `destructiveHint` blocking, `[redacted]` secret scrubbing, HMAC-hashed NDJSON `--audit-log` receipts, and optional fail-closed QuickJS-ng WASM (`--sandbox quickjs`) protect host state even when the model writes unexpected code.

> **Install threshold:** If your catalog has fewer than **~15 real tools** (~35 synthetic), do **not** install `mcp-code-mode` — direct MCP spends less context (measured break-even in [Measured Savings](#measured-savings-npm-run-bench)).
>
> **Keep it honest:** Each piece must justify itself against a real model limitation; see [`docs/feature-registry.md`](./docs/feature-registry.md) for what each piece compensates and how to re-test or retire it.

## 3-Step Quick Start

Requires Node.js >= 20.10 or Bun. Zero core npm dependencies (optional QuickJS peer deps), zero install scripts.

```bash
# 1. Install globally (pin the exact published version from `npm view @sontoriyama/mcp-code-mode version` for deterministic CI)
npm install -g @sontoriyama/mcp-code-mode

# 1b. Or install everything for Claude Code, Codex CLI, Gemini CLI (advisory), Pi and Gentle Shell in one command:
mcp-code-mode init --dry-run      # what it would change on this machine, writing nothing
mcp-code-mode init                # detected hosts: MCP entry + slim skill/guard + PreToolUse hook, then live probe
mcp-code-mode init --agents pi    # installs the Pi/Gentle Shell guard extension (+ MCP entry)
mcp-code-mode init --agents claude,codex --enforce-mode rewrite --json

# 1c. Or install the native plugin/extension manifests shipped in this repo:
#     Claude Code (marketplace):
claude plugin marketplace add sontoriyama/mcp-code-mode
claude plugin install mcp-code-mode@mcp-code-mode
#     Gemini CLI (extension):
gemini extensions install https://github.com/sontoriyama/mcp-code-mode

# 2a. Wire it into your agent's MCP config (writes the entry for you, atomically, with a backup)
mcp-code-mode --setup --dry-run   # what it would change on this machine, writing nothing
mcp-code-mode --setup             # every agent detected here: Claude Code, Claude Desktop, Codex, Cursor, Gemini CLI, Antigravity, Antigravity CLI, Pi, VS Code, GitHub Copilot (`~/.copilot/mcp-config.json`), Windsurf (Devin Desktop), Roo Code, Cline, Kilo Code, Zed, Kiro, Jan, LM Studio, AnythingLLM Desktop, Chatbox
# mcp-code-mode --setup --agents claude,pi    # or only these
# mcp-code-mode --setup --agents antigravity --mcp-config ./upstreams.json --catalog-limit 0 --policy readonly
# mcp-code-mode --setup --agents claude --no-direct-node  # opt out of Windows direct-node default
# It never overwrites a different codemode entry without --force, never removes entries it did not
# write, and refuses a config it cannot parse. See docs/setup.md.

# Custom or generic host MCP config (writes <dir>/mcp.json):
# mcp-code-mode --setup --target generic --dir /path/to/host-config

# 2b. Or, for harnesses that read skills instead of MCP config, install the skill:
mcp-code-mode --install-skill commandcode   # or: antigravity | pig | muse | all | default | generic (--dir <dir>)
# Generic or custom skill path (e.g. Claude Code or custom host):
# mcp-code-mode --install-skill generic --dir ~/.claude/skills/mcp-code-mode
# mcp-code-mode --install-skill default --skill-path ~/.claude/skills/mcp-code-mode/SKILL.md

# 3. Verify your install and get your exact direct `node` command (important on Windows)
mcp-code-mode --doctor
```

Expected `--doctor` output (trimmed):

```json
{
  "ok": true,
  "version": "2.45.0",
  "entrypoint": {
    "directCommand": "node \"/path/to/global/node_modules/@sontoriyama/mcp-code-mode/src/run.mjs\""
  }
}
```

> **Windows tip (don't guess `AppData\Roaming\npm`):** custom npm prefixes (`.npm-global`, `nvm-windows`, `volta`) live elsewhere and guessing the path fails with `MODULE_NOT_FOUND`. Always copy `entrypoint.directCommand` from `mcp-code-mode --doctor` when invoking `node` directly (skips the `.cmd` shim's startup overhead); `--setup` writes `direct-node` (`node.exe` + `src/run.mjs`) by default on Windows (pass `--no-direct-node` to opt out). `--doctor` also scans every `PATH` directory (`pathShadowing`) to flag duplicate global installs or shims (`PATH_SHADOWING`): direct local invocation (`node src/run.mjs`) runs your local checkout, whereas bare `mcp-code-mode` always resolves `pathShadowing.entries[0]` first on `PATH`.
>
> **On demand / release-age gate:** run without installing via `npx @sontoriyama/mcp-code-mode --version`, or clone and run `npm run demo` for the self-contained 80-tool collapse demo (< 1 s). If a freshly published version is rejected by a package manager's release-age gate (`ENOVERSIONS`/`ETARGET`), relax it for that single install with `--min-release-age=0` on `npm` (older `npm` versions ignore the flag), `minimumReleaseAgeExclude` on `pnpm`, or `minimumReleaseAgeExcludes` on `bun`.

## 1-Minute Setup for MCP Hosts (`--serve-mcp`)

For Claude Code, Codex CLI, Gemini CLI (advisory only, no skill), Pi and Gentle Shell, `mcp-code-mode init` wires the MCP entry, the slim skill to the `--install-skill` destination (claude/codex only — `~/.gemini/skills/mcp-code-mode/SKILL.md` is antigravity's full skill location, so gemini reports `skill=unsupported`; Pi-style hosts report `skill=unsupported` too), and either the `PreToolUse` hook (`<home>/.claude/settings.json`, `<CODEX_HOME|home>/.codex/hooks.json`, `<home>/.gemini/settings.json`) or the self-contained Pi/Gentle Shell `tool_call` guard extension (`<home>/agent/extensions/mcp-code-mode-guard.js`), then runs the `--doctor` live hook/guard probe and prints one summary line per host. It is idempotent, backs up before modifying, honours `--dry-run` and `--force`, and `--json` prints only the report object. `--hook-eval` uses the fast `src/cli.mjs` entry that short-circuits before the heavy CLI module graph; cold Node start is not sub-50 ms. The host matcher is tool-name-level and enforce keeps the literal `Bash` matcher. `CODEMODE_ENFORCE=0` (also `off`, `false`, `no`) bypasses the hook/guard immediately. `init` installs the guard in `rewrite` mode by default for `claude`/`codex`/`pi`/`gentle-shell`; pass `--no-enforce` to fall back to the advisory-only hook/guard. `--doctor` reports the guard state per harness (`guards` for Pi-style extensions: expected path, `installed`, `enabled`, status and warnings; `shellHooks` for harnesses that support shell hooks without one configured).

**Pi and Gentle Shell get the same guard without a hook:** `mcp-code-mode init --agents pi` (or `gentle-shell`, or `--setup --agents pi|gentle-shell`, or simply `init`/`--setup` on a machine that has them) writes a self-contained Pi `tool_call` extension to **both** `~/.pi/agent/extensions/mcp-code-mode-guard.js` and `~/.gentle-shell/agent/extensions/mcp-code-mode-guard.js` (when either Pi-style host is targeted by `init`). To install or repair only the guard extensions without reading or modifying existing MCP entries (e.g. preserving `--mcp-config`, `--policy`, or `--sandbox` args), run `mcp-code-mode --setup --guards-only --agents pi|gentle-shell [--force]` (forced updates write a `.bak-*` backup before replacing the file and refuse symlink targets). Pi and Gentle Shell load `<agentDir>/extensions/*.js|*.ts` at session start (no settings registration needed); restart the session or run `/reload` after installing. It rewrites noisy `bash` commands to `mcp-code-mode test|build|wrap -- <cmd>`, covering `npm|pnpm|yarn` `test:*`/`build:*`/other `name:*` scripts, test/build runners, `git diff`/long `git log`/long `git status` (quiet forms such as `--stat`, `--oneline -n`, `--short` stay untouched), recursive `grep -r`, `gh`, `docker logs`, `kubectl logs`, `journalctl` and Kiri logs, blocks commands it cannot safely rewrite with the exact recipe command (including any compound command with `|`, `&&`, `;` or redirects, detected from any segment), honours the rewrite/deny mode and the `CODEMODE_ENFORCE=0` bypass, never touches already-wrapped commands or `--no-*` flags, and fails open on internal errors. Optional local rules are read at runtime from the JSON file named by `MCP_CODE_MODE_PI_RULES_FILE` (`{ "rules": [{ "recipe": "...", "pattern": "...", "flags": "...", "suggestedCommand": "..." }] }`, `$1..$9` capture substitution; unset or missing file means no local rules, malformed JSON fails open, the file is bounded to 1 MiB, read and stat'ed on one descriptor, and reloaded when its mtime/size/inode/ctime changes; built-in guard rules take precedence over local ones). Harnesses without a shell hook (Cursor, Command Code, editors) get no config write: the skill carries a note instead.

Move your upstream stdio MCP servers into one file (see [`examples/upstreams.example.json`](./examples/upstreams.example.json)), then register `mcp-code-mode --serve-mcp` once in your host:

**Cursor (`.cursor/mcp.json`) / Claude Desktop (`claude_desktop_config.json`):**

```json
{
  "mcpServers": {
    "codemode": {
      "command": "mcp-code-mode",
      "args": ["--serve-mcp", "--mcp-config", "/absolute/path/to/upstreams.json"]
    }
  }
}
```

**Claude Code:**

```bash
claude mcp add codemode -- mcp-code-mode --serve-mcp --catalog-limit 0 --mcp-config /absolute/path/to/upstreams.json
```

See **[`docs/recipes.md`](./docs/recipes.md)** for **Windsurf**, **Codex CLI**, zero-install `npx` variants, Windows path tips, and `--allow-tools` hardening.

Embedding this in your own Node process instead of spawning the CLI: **[`docs/lib.md`](./docs/lib.md)** (`@sontoriyama/mcp-code-mode/lib`, the `runProgram` contract and its semver promise), `node examples/embed.mjs` for a runnable case, or `node examples/ai-sdk-adapter.mjs` for a zero-dependency `tool({ description, parameters, execute })` adapter.

Repeating read-only tool calls across runs: `--cache <dir> [--cache-ttl <s>] [--no-cache]` (or `CODEMODE_CACHE_DIR`) reuses results from tools whose upstream declares `readOnlyHint: true`, never from mutating tools, and reports `stats.cache: { hits, misses }` in the envelope. Only registered tool calls participate: direct CLI helpers (`execTool`, `execJson`) are never cached, because no upstream annotation describes them.

Host-side audit receipts: `--audit-log <file>` appends one NDJSON line per tool sub-call (cacheable, cached, denied, error, timeout or aborted), with host-generated `runId`/`callId`, an HMAC-SHA256 hash of the canonical arguments (`argsHash`), a per-receipt HMAC over the full record (`receiptMac`), duration, response bytes and sanitized error code, but never argument values, payloads, error messages or the key. The file is created `0600` and rejects symlinks. Tag receipts with `--audit-actor <id>`; the HMAC key comes from `MCP_AUDIT_HMAC_KEY` (strict hex or base64, >= 32 bytes, never inherited by child processes) or an ephemeral per-process key (its `keyId` prefix is in every receipt). Verify logs offline with `mcp-code-mode verify-audit <file>` (or `--verify-audit <file>`, exit `0` verified / `1` tampered / `2` usage; supports comma-separated `MCP_AUDIT_HMAC_KEYS` across key rotations — see [`docs/security-threat-model.md`](./docs/security-threat-model.md)). `runProgram` accepts `auditLogPath`, `onAuditReceipt`, `auditActor`, `auditHmacKey` and `onAuditError`, and `@sontoriyama/mcp-code-mode/lib` exports `verifyAuditLog` and `verifyAuditContent` ([`docs/lib.md`](./docs/lib.md)). `run_code` accepts `noCache: true` (same as `--no-cache`) to bypass the call cache for that run, and a stateless-MCP `params._meta` correlation tag (`correlationId`, `requestId`, `traceparent`, `progressToken`) is sanitized into receipts as `metaCorrelationId` without being forwarded upstream.

> **Tip (invariant prompt caching):** Pass `--catalog-limit 0` (or `CODEMODE_CATALOG_LIMIT=0`) in `--serve-mcp` when you want a static ~1.9k-token (~1,900 tok, 7.4 KB) `tools/list` schema that never changes between turns and spawns zero upstreams until first use — ideal for prompt caching and catalogs of ~15+ real / ~34+ synthetic tools.
>
> **Do not declare the same upstream twice** (once at the host level and once inside `upstreams.json`): you will duplicate its tools, prompt tokens, and spawned processes.
>
> **A gateway entry with no upstream starts, but exposes no tools:** the gateway never reads the host's `.mcp.json` for you. Started without `--mcp-config`, `--mcp`, `--plugins` or `--manifest` (no `CODEMODE_MCP_CONFIG`, no `mcpConfig` in the config file), `run_code` sees an empty `tools.*`. Since `v2.45.0` it prints one `[codemode] no upstreams configured` line on stderr at startup (`CODEMODE_QUIET=1` silences it) and `--doctor` reports a flag-less entry as `AGENT_NO_UPSTREAMS` (an `--mcp-config` file that exists but declares no servers is caught only by the runtime line). Fix it by moving the other servers into a separate file, passing its absolute path with `--mcp-config <file>`, and keeping the `code-mode` entry itself out of that upstream file so the gateway does not load itself.

### Streamable HTTP (`--serve-mcp --http`)

Same server, same tools, over HTTP for remote or hosted agents:

```bash
mcp-code-mode --serve-mcp --http --port 8787 --mcp-config /absolute/path/to/upstreams.json
# [codemode] http listening on http://127.0.0.1:8787/mcp

curl -s http://127.0.0.1:8787/mcp -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}' -i
```

`POST /mcp` takes one JSON-RPC message (stateless 2026-07-28 requests need no session; legacy `initialize` returns `Mcp-Session-Id`, which later calls must send; `DELETE /mcp` closes it). JSON-RPC errors come back in-band with HTTP 200; notifications get `202`; bodies over 1 MB get `413`. It binds `127.0.0.1` by default and refuses other addresses unless you pass `--allow-remote`.

For shared local multi-agent gateways, opt into Bearer auth and a single-instance PID/token lock file:

- `--http-token <token|auto>` (or `CODEMODE_HTTP_TOKEN`): requires `Authorization: Bearer <token>` (timing-safe comparison; returns `401` with `WWW-Authenticate: Bearer` when missing/invalid). `auto` generates a 32-byte hex token without printing it to stderr (if `--http-lock` is also set, the token is written to that `0600` lock file so local agents can discover it — keep lock files in a private user directory).
- `--http-lock <path>`: creates an atomic `0600` lock file (`{ pid, nonce, host, port, url, startedAt, token? }`), fails with `GATEWAY_ALREADY_RUNNING` if another live PID holds it (or if a fresh unreadable lock is still being initialized), recovers stale locks automatically, and removes it on clean shutdown only if both `pid` and `nonce` match.

Without `--http-token`, the server has no authentication — bind beyond loopback only behind a reverse proxy with auth.

### Level B ESM Plugins (`apiVersion: 1`) & Official Catalog

External plugins loaded via `--plugin-dir <dir>` (or `MCP_CODE_MODE_PLUGIN_DIRS`) support `apiVersion: 1`, explicit `capabilities: { requiresExec, requiresNetwork }`, and domain `projectors` (`{ name, match, project }`) that run before declarative packs and core projectors while preserving all Anexo B invariants (`tools.*` returns raw payloads inside `run_code`, redaction runs before spill/projection, and `--sandbox quickjs` blocks external plugins unless `--allow-cli-plugins` is explicitly passed). Official opt-in plugins shipped under `examples/plugins/` (0 deps):

- `examples/plugins/git` (`requiresExec: true`) and `examples/plugins/himalaya` (`requiresExec: true, requiresNetwork: true`)
- `examples/plugins/issue-pr-slimmer` — Jira/Confluence ADF flattening + `customfield_*` stripping, Linear GraphQL `edges`/`nodes`, GitHub PR/issue slimmer
- `examples/plugins/chrome-devtools` — anomalous/slow network requests and deduplicated console logs with top stack frames
- `examples/plugins/notion` — recursive block tree flattener stripping author/metadata noise
- `examples/plugins/sentry` — separates `in_app` frames from vendor frames and keeps the last 5 breadcrumbs
- `examples/plugins/sec-audit` (`requiresExec: true`) — deduplicated severity-sorted parser & recipe for `trivy`, `semgrep`, `gitleaks`, and `npm audit`

### Standalone binary

`node scripts/build-binary.mjs` (needs [Bun](https://bun.sh)) produces `dist/mcp-code-mode[.exe]`, which runs without Node. `--version`, `-e`, `--serve-mcp`, `--serve-mcp --http` and `--doctor` work as in the npm package; `--print-skill` / `--install-skill` require the npm package and say so. Upstream CLIs (`gh`, `engram`, `moli`, `obscura`) are still looked up in PATH.

### What It Is Good At

Only claims this repository can reproduce:

- **The savings are measured, not asserted.** Every number in [Measured Savings](#measured-savings-npm-run-bench) comes
  from `npm run bench` and is archived under `bench/results/`, and the table keeps the row where calling a tool
  directly wins. If a row stops reproducing, it is a bug in the README.
- **Nothing to install but Node.** Zero dependencies, no build step, one process, `node src/run.mjs` and it runs.
  The same code runs on Bun and ships as a single binary (`scripts/build-binary.mjs`).
- **The output is inspectable and re-filterable.** Results are plain JSON; a payload too big for the context goes to a
  `0600` spill file that `spill.read()` and `spill.grep()` page through without re-running a single tool call.
- **`--setup` is atomic and reversible.** It backs the file up, writes the same bytes twice as a no-op, refuses a
  config it cannot parse, and never removes an entry it did not write (see [`docs/setup.md`](./docs/setup.md)).
- **It works offline and quietly.** No network beyond the MCP servers and CLIs you configure; savings telemetry is local-only numeric counters (one local file, `0600`; see `mcp-code-mode stats`).
- **The behaviour is pinned by tests.** The suite runs on every push and PR as **14 CI jobs** (`7 test` + `2 bun-test` + `1 pack-smoke` + `2 pack-binary` + `2 quickjs-sandbox`): `test` on Ubuntu and Windows under Node 20, 22 and 24 plus macOS under Node 24 only (Node 20 and 22 excluded; runs the macOS standalone-binary smoke as a step inside that job), `bun-test` on Ubuntu and Windows, `pack-smoke` on Ubuntu, `pack-binary` on Ubuntu and Windows, and `quickjs-sandbox` on Ubuntu and Windows.

## Trust & Security

Short answers first; evidence and honest gaps below.

| Question | Answer | Verify it yourself |
| :--- | :--- | :--- |
| **What runs on my machine?** | One Node `>=20.10` (or Bun) process with **0 runtime dependencies** and **0 install scripts**. Optional QuickJS-WASM peer packages only for `--sandbox quickjs`. | `npm run pack:check`; `package.json` |
| **Does it phone home?** | **No.** Savings telemetry is local-only: numeric counters in one local file (`0600`, `%LOCALAPPDATA%\mcp-code-mode\telemetry\<cwdHash>.json` on Windows, `<tmpdir>/mcp-code-mode[-<uid>]-telemetry/` on POSIX), zero network, no payloads or arguments. Disable with `--no-telemetry` / `CODEMODE_NO_TELEMETRY=1`. | `mcp-code-mode stats --json`; `src/telemetry.mjs` |
| **Can a model leak secrets?** | Secrets are scrubbed to `[redacted]` by default in spills, bounded previews, `spill.save()` and worker errors (Authorization headers, JWTs, known token prefixes, PEM keys, URL userinfo, sensitive field names, high-entropy tokens) while paths, UUIDs, SHAs and SRI hashes stay intact. `--redact=off` is the explicit escape hatch. | `test/redact.test.mjs`, `test/redaction-r2.test.mjs` |
| **Can a model run destructive tools?** | Tools declaring `annotations.destructiveHint: true` are rejected before dispatch unless you pass `--allow-destructive`; `--policy readonly` lets only `readOnlyHint: true` tools pass. | `test/destructive-policy.test.mjs` |
| **Can untrusted code touch my files?** | Only if you let it. Default `--sandbox none` is **not** a sandbox (host Node with your OS privileges). `--sandbox quickjs` is fail-closed QuickJS-ng WASM with no fs, network or dynamic imports and host-enforced `--allow-tools`; `execTool`/`execJson` stay blocked unless you add `--allow-exec`. | [Sandbox Boundary](#sandbox-boundary); [`docs/security-threat-model.md`](./docs/security-threat-model.md) |
| **Is there an audit trail?** | Opt-in `--audit-log <file>` writes one HMAC-hashed NDJSON receipt per tool sub-call (`0600`, no payloads); `verify-audit` checks it offline. | `test/v190-audit.test.mjs` |
| **Are releases traceable?** | npm publishes with OIDC provenance; every push/PR runs the multi-OS CI matrix (Linux, Windows, macOS, Bun, packed-tarball and standalone-binary smokes). | `npm run release:verify`; `.github/workflows/` |
| **What does it NOT protect against?** | Prompt injection from untrusted tool output under `--sandbox none`, an unauthenticated `--serve-mcp --http` bound beyond loopback, and the documented gaps in [Explicit Limitations & Security Model](#explicit-limitations--security-model). | [`SECURITY.md`](./SECURITY.md) |

### Explicit Limitations & Security Model

#### Sandbox Boundary

| Dimension | `--sandbox none` (default — host Node.js / Bun) | `--sandbox quickjs` (QuickJS-WASM) |
| :--- | :--- | :--- |
| **Trust & isolation boundary** | **Trusted programs with full OS/user access (NOT a sandbox):** fresh killable `worker_threads` Worker (crash/timeout isolation only; `CODEMODE_INPROCESS=1` restores in-process under default policy, but is ignored under `--policy readonly`, where an unavailable worker fails closed with `READONLY_POLICY_BLOCKED`). | **Untrusted snippets:** isolated QuickJS-ng WASM (`-s FILESYSTEM=0`), fresh `Runtime` + `Context` per run, worker two-layer watchdog (`SharedArrayBuffer` interrupt + `worker.terminate()`). |
| **Filesystem** | Full `node:fs` access. Under `--policy readonly`, worker guard blocks writes/mutations and `fs.watch*` (`READONLY_POLICY_BLOCKED`, defense-in-depth, NOT a cryptographic/OS sandbox; fails closed if worker unavailable; Bun has no ESM loader hooks). | No host FS syscalls in WASM. `spill.read`/`spill.grep`/`spill.list`/`spill.save` are host-confined to `<spillDir>` realpath. |
| **Subprocesses (`execTool`/`execJson`)** | Enabled; gated by canonical anti-TOCTOU `--allow-exec`/`--deny-exec` (`realpath` + `PATH`/`PATHEXT` + regular file; precedence `deny-exec > allow-exec > --policy`, error `EXEC_POLICY_DENIED`). | **Blocked by default (`SANDBOX_ESCAPE_BLOCKED`).** Opt-in only via host-enforced `--allow-exec` (canonical anti-TOCTOU resolution; `--deny-exec` always wins; `--plugins` remain disabled without `--allow-cli-plugins`). |
| **Network & host globals** | Full network (`fetch`, `http`, `net`, ...) unless guarded by `--policy readonly` worker guard. | No `fetch`, `process`, `require`, `WebAssembly`, or dynamic `import()` (`SANDBOX_ESCAPE_BLOCKED`). Static/file-mode ESM imports fail with `SANDBOX_IMPORT_ERROR`. |
| **Resource limits & tools** | `--timeout-ms`, `--max-tool-calls`, `--max-upstream-bytes`, `--max-inflight`, `--subcall-timeout-ms`; `--allow-tools`/`--deny-tools` are registry guardrails only. | Adds `--sandbox-memory-mb` (`8..1024`), `--sandbox-stack-kb` (`64..8192`), `maxBridgeBytes`; `--allow-tools`/`--deny-tools` are host-enforced across the JSON bridge. |
| **Packaging / fail-closed** | Zero dependencies, always available. | Optional `peerDependencies` (`quickjs-emscripten-core` + `@jitl/quickjs-ng-wasmfile-release-sync`, 0 core deps); fails closed with `SANDBOX_UNAVAILABLE` if absent. |
| **Recommended default** | Local CLI orchestration and heavy text/JSON processing where code is trusted or reviewed. | **Recommended default for hosts that let the model write and run code without review.** |

See also [`SECURITY.md#sandbox-boundary`](./SECURITY.md#sandbox-boundary), [`docs/security-threat-model.md`](./docs/security-threat-model.md), and [`docs/sandbox.md#sandbox-boundary`](./docs/sandbox.md#sandbox-boundary).

Where this project is weak, unverified, or deliberately out of scope — the same list we would want handed to us:

- **Threat Model & Optional QuickJS-WASM sandbox (`--sandbox quickjs`):** By default (`--sandbox none`), scripts execute in host Node.js with the **same OS privileges as local `bash`/`node`** (`execTool` and `execJson` are enabled). Untrusted external payloads returned by upstream MCP servers or CLI tools (issues, PRs, logs, web pages) are a **prompt-injection vector** — treat `run_code` and `-e` as equivalent to local shell execution. In `--sandbox none`, `--allow-tools` is a tool-registry guardrail, not a security boundary against `node:fs`/`node:child_process`. Pass `--sandbox quickjs` (with optional peer packages `quickjs-emscripten-core` and `@jitl/quickjs-ng-wasmfile-release-sync`, keeping core at **0 dependencies**) to isolate user code inside a QuickJS-ng WebAssembly runtime with memory/stack/CPU/bridge limits and host-enforced capability checks (`execTool`/`execJson` are blocked by default with `SANDBOX_ESCAPE_BLOCKED` and exposed only when `--allow-exec` is explicitly configured; note: QuickJS-WASM adds ~70x CPU overhead on tight JS loops — negligible for I/O orchestration; use `spill.grep` inside the sandbox for large-payload search, or switch to host Node / `execTool` (`rg`/`jq`) outside `--sandbox quickjs` for heavy text/JSON processing). See [`docs/sandbox.md`](./docs/sandbox.md) and [`SECURITY.md`](./SECURITY.md).
- **MCP transports & scope:** Supports **local stdio** and **remote Streamable HTTP + legacy HTTP/SSE** MCP servers (`url`, `serverUrl` for Antigravity, or `httpUrl` for Gemini CLI; optional `headers`, `transport: "auto" | "http" | "sse"`, or `--mcp "alias=https://..."`) for `tools/list`, `tools/call`, `ping`, `notifications/cancelled`, and dynamic `notifications/tools/list_changed` (stdio upstreams). Entries missing both `command` and a URL are skipped with a stderr warning instead of aborting the rest of the config. No MCP `resources`/`prompts`, and no built-in interactive OAuth flow (pass static/bearer tokens via `headers`).
- **Requires agent instructions in CLI mode:** An agent will not invoke the CLI automatically unless you install [`SKILL.md`](./SKILL.md) into its skills folder (run `mcp-code-mode --install-skill <all|commandcode|antigravity|pig>` — or `default`/`generic` with `--dir <dir>`/`--skill-path <file>` — or `mcp-code-mode --print-skill [target] [--slim]`) or add a short rule to `AGENTS.md` (e.g., use for `>= 4` homogeneous read queries). Skills are versioned via `skill_version` frontmatter: same-version content edits report `status: "drift"` with a `fix` hint in `--doctor` without failing `--skills error` (use `--skills strict` for byte-for-byte CI enforcement).
- **Windows: a `bin` without an extension is a batch wrapper.** npm installs `mcp-code-mode` on Windows as
  `mcp-code-mode.cmd` plus an extensionless POSIX script, and a batch file is not an executable image. Measured on
  Jan 0.8.8: `command: "mcp-code-mode"` logs `Failed to run command codemode: program not found`, the absolute
  `.cmd` fails the same way, and `cmd /c mcp-code-mode` quits immediately after starting. What does work there is
  `node.exe` with an absolute path to `src/run.mjs`, or `npx -y @sontoriyama/mcp-code-mode`. On Windows, `--setup` now defaults to `direct-node` (`node.exe` + `src/run.mjs`) when `src/run.mjs` is on disk, avoiding `.cmd` wrapper failures automatically; pass `--no-direct-node` to opt back into `mcp-code-mode` (which emits a `commandWarning`). `--doctor` hoists repeated wrapper warnings once into `mcpWarnings` and tags each affected row in `mcpEntries` with `commandWarningRef`.
- **20 config targets, and the list is closed for now.** Families A–D plus Claude Desktop, AnythingLLM Desktop and
  Chatbox are written by `--setup`; the rest of family E (Open WebUI, LibreChat, OpenHands, and self-hosted/Docker
  AnythingLLM) and family F (ChatGPT, Copilot app, Postman, JetBrains) are configured by hand, because we could not
  prove a standard writable local MCP file for them. An id outside that table is rejected as unknown rather than
  guessed at, and the two in-table targets with no file we can safely write (Cherry Studio, opencode) report
  `unsupported` — see [`docs/setup.md`](./docs/setup.md#targets-this-does-not-write).
- **Some of it is design intent, not measurement.** The [Harness Fit](#harness-fit) table is what we believe each
  host needs, read from its documentation; only `pi` was probed directly, and it came back negative. Unverified
  today: Zed reading its `settings.json` on macOS (no Mac here — CI runs the suite, not the app), and Cherry
  Studio, where the SQLite store never appeared after a boot, so its `unsupported` verdict is a statement about the
  config we could not find, not about the app's behaviour.
- **Token counts are estimates.** The bench divides characters by 4 and reports `avoidedChars` as a lower bound on
  payload never sent. Real tokenizer counts differ; treat the ratios as like-for-like between two shapes, not as a
  promise about your model's bill.
- **Host mode isolates each run in a worker thread.** Under the default `--sandbox none`, every inline, file-mode and library (`runProgram`) program executes in a fresh killable `worker_threads` Worker. The host enforces `--timeout-ms` (default `120000` ms) with `worker.terminate()`, so a synchronous loop (`while (true) {}`) ends with a `TIMEOUT` envelope, and uncaught exceptions or unhandled rejections inside the worker (for example a `throw` inside `setTimeout`) become normal error envelopes instead of killing the CLI or the `--serve-mcp` process. Tool calls still round-trip through the host, so quotas, audit receipts, policy and redaction behave as before. The worker starts with `execArgv: []` (host Node flags are not inherited), `CODEMODE_INPROCESS=1` restores the in-process runner (ignored under `--policy readonly`, which fails closed with `READONLY_POLICY_BLOCKED` if no worker is available or `args` are non-cloneable), and `--sandbox quickjs` still runs user code in a reusable `worker_threads` pool with a watchdog (`--serve-mcp`) and a per-sub-call timeout (`--subcall-timeout-ms`).
- **The HTTP server has no authentication** (`--serve-mcp --http`): bind it to loopback, or put a reverse proxy with
  auth in front of it before it faces anything else.
- **`--setup` proves nothing about the host.** It writes a file; whether that host boots the server is answered by
  that host's own log, not by our exit code. On Jan the log line is `Starting MCP server codemode`.

- **Declarative JSON packs & safe config (Level A, zero-code):** extend `wrap` presets, auto-rules, guard rules, and LLM-boundary MCP payload projections with `--pack <file|dir>` validated against [`schemas/pack.schema.json`](schemas/pack.schema.json) (see [`examples/packs/github-slim/pack.json`](examples/packs/github-slim/pack.json)) — no `import()`, safe by default under `--sandbox quickjs` (pack CLI `manifest` entries require `--allow-cli-plugins`). User defaults live in `~/.config/mcp-code-mode/codemode.config.json` (`--config <path>` / `--no-config`); repo-local `codemode.config.json` is strictly allowlisted (anti-repo-hijacking: strips security/exec keys with `CONFIG_REPO_HIJACK_BLOCKED`, confines packs to the repo, forbids pack manifests with `PACK_MANIFEST_FORBIDDEN`, and drops `canRewrite`/`suggestedCommand` from repo-pack guard rules).

---

## CLI Quick Start

```bash
# 1. Batch async work with mapBounded (single-line: works in Bash, Zsh, PowerShell, and cmd.exe)
mcp-code-mode --always-spill -e "return await mapBounded([1, 2, 3, 4], 4, async (id) => ({ id, tag: ['a', 'b', 'a', 'b'][id - 1] }));"

# 2. Filter the spilled JSON from step 1 without re-running tools (pass spill.path or basename in parallel runs)
#    spill.read(name?) returns the whole parsed envelope for in-RAM filtering; use spill.read({ name?, path?, offset?, maxChars? }) to page text.
mcp-code-mode -e "return spill.read().result.filter((x) => x.tag === 'b');"
#    spill.grep({ name?, path?, pattern, flags?, maxMatches?, contextChars? }) searches a spilled
#    payload by regex and returns { offset, match, before, after } without loading it or re-running anything.
mcp-code-mode -e "const hits = spill.grep({ pattern: 'NEEDLE_[A-Z]+', maxMatches: 10 }); return hits.matches[0] ? spill.read({ offset: hits.matches[0].offset, maxChars: 200 }).text : 'no match';"
#    spill.search(query, { limit?, offset?, path?|name? }) ranks spill lines by BM25 relevance
#    (pure JS, deterministic) and returns { matches: [{ index, score, text, offset }], total, query };
#    CLI equivalent: mcp-code-mode spill.search <query> [--limit <n>] [--offset <n>] [--json].
mcp-code-mode -e "return spill.search('connection retry timeout', { limit: 3 });"

# 2b. Write + read together with a custom spill directory (pass the same --spill-dir or CODEMODE_SPILL_DIR / CODEMODE_OUT_DIR on both runs)
mcp-code-mode --spill-dir ./tmp-spills --always-spill -e "return { items: [1, 2, 3, 4], note: 'saved' };"
mcp-code-mode --spill-dir ./tmp-spills -e "return spill.read().result.items.filter((n) => n % 2 === 0);"
#     Env-var equivalent (also works when reading a spill created from another working directory):
#     CODEMODE_OUT_DIR=./tmp-spills mcp-code-mode -e "return spill.read().result;"

# 3. Discover tools from your own MCP servers (pass a filter to narrow big catalogs: --list-tools <alias>)
mcp-code-mode --mcp-config .mcp.json --list-tools

# 4. File programs (.mjs) receive helpers as arguments, not globals
#    prog.mjs: export default async function run({ mapBounded, tools, args }) { return await mapBounded([1, 2], 2, async (x) => x * 2); }
mcp-code-mode prog.mjs
```

For **multiline programs** (portable across Windows, macOS, and Linux without shell-quoting issues), use `--body-file program.js` (top-level `return`) or a standard ESM `<program.mjs>`, or pipe via `stdin` (`-`):

```bash
# macOS / Linux (Bash/Zsh)
mcp-code-mode - <<'EOF'
return await mapBounded([1, 2, 3, 4], 4, async (id) => ({ id, ok: true }));
EOF
```

```powershell
# Windows (PowerShell — avoids npm .cmd shim multiline -e truncation; or use entrypoint.directCommand from --doctor)
@'
return await mapBounded([1, 2, 3, 4], 4, async (id) => ({ id, ok: true }));
'@ | mcp-code-mode -
```

> **Clean repo by default:** CLI outputs default to `8,000` chars / `8,192` UTF-8 bytes with proactive spill at `4,096` bytes (while `--serve-mcp` and `executeProgram()` stay at `32,000` chars; entries generated for Antigravity and Antigravity CLI default to `CODEMODE_MAX_OUTPUT_CHARS=7500`, a character limit that keeps output under their ~8 KB `output.txt` in most cases — it caps characters, not UTF-8 bytes, so multibyte output can still exceed the byte size). Pass `--no-spill` / `CODEMODE_NO_SPILL=1` to disable all disk spills, or `CODEMODE_MAX_OUTPUT_CHARS=32000` to restore 32 KB inline CLI output. When `--spill-dir`, `CODEMODE_SPILL_DIR`, and `CODEMODE_OUT_DIR` are unset, spills go to `%LOCALAPPDATA%\mcp-code-mode\spills\<cwdHash>\` on Windows (falling back to `<tmpdir>/mcp-code-mode/<cwdHash>/`) and `<tmpdir>/mcp-code-mode[-<uid>]/<cwdHash>/` on POSIX so your repository `git status` stays clean. If you use a custom spill directory (or read a spill from another working directory), point the follow-up invocation to the same directory with `--spill-dir`, `CODEMODE_SPILL_DIR`, or `CODEMODE_OUT_DIR` so containment checks accept it.

**Output envelope:** every run writes a valid JSON envelope to `stdout`, including `stats: { toolCalls, turnsSaved, durationMs }` (plus cumulative `stats.session: { runs, toolCalls, turnsSaved, context: { avoidedChars }, tokens }` in `--serve-mcp` mode; `turnsSaved` is `max(0, toolCalls - 1)` — i.e., **sequential** round-trips saved, so a single call with filtering or spill honestly reports `turnsSaved: 0` even when it saved context tokens, which are reported separately via `stats.context.avoidedChars` / `stats.tokens`; in harnesses that already issue native tool calls in parallel the primary win is bounded context, in-process aggregation, and a deterministic envelope). Every JSON envelope (program full/`--compact`/truncated, `run_code`, recipe payloads) carries the additive top-level `envelope: "json"` marker right after `ok`; pass `--format json` to wrap `wrap` passthrough output below `--threshold` into one JSON envelope (`{ ok, envelope: "passthrough", passthrough: true, recipe: "wrap", command, exitCode, bytes, stdoutBytes, stderrBytes, stdout, stderr }`) so stdout is always parseable JSON (`--format auto`, the default, keeps raw passthrough byte-for-byte; `--format` is rejected on non-program/non-recipe subcommands). The wrapper is emitted only while the JSON-escaped envelope fits `--threshold` (otherwise the bounded JSON summary plus spill is used); `bytes = stdoutBytes + stderrBytes` are the raw captured byte counts, `stdout`/`stderr` are redacted UTF-8 strings, `redacted: <n>` appears when secrets were scrubbed, and `lossyUtf8: true` marks non-UTF-8 raw streams. Pass `--compact` in program modes (enabled by default in read mode via `--policy readonly` or `--preset read`, and by default in `--serve-mcp` `run_code`; pass `--full` or `run_code({ verbose: true })` for the full debug envelope) for a minified single-line stdout envelope omitting verbose telemetry while keeping disk spills and `read_spill` full canonical JSON (contract schemas published under [`schemas/compact-envelope.schema.json`](./schemas/compact-envelope.schema.json) and [`schemas/spill-result.schema.json`](./schemas/spill-result.schema.json), with TypeScript definitions in [`types.d.ts`](./types.d.ts)). When upstream payloads are read, `stats.context` reports **only what was measured**: `upstreamChars`, `returnedChars` (UTF-16 code units of the base envelope actually written, so it describes the real output; additive `savings`/`code`/`next` are excluded from `stats.context`'s measurement — independent accounting), `avoidedChars`, `compressionRatio` (`avoidedChars / upstreamChars`, `0..1`, rounded to 3 decimals), and `returnedCharsBound: 'max'` when stdout was capped, meaning both `avoidedChars` and `compressionRatio` are lower bounds. Tokens are never measured here, so they are never published as a count: `stats.tokens: { estimate, charsPerToken: 4, method: 'chars/4' }` states the rule and its result, with `bound: 'min'` when it derives from capped stdout. Independent of that accounting, when upstream payloads (program modes) or captured raw output (`wrap`) exceed the delivered JSON bytes the envelope adds an **additive** `savings: { rawBytes, sentBytes, avoided }` object of real UTF-8 byte integers (`rawBytes` = upstream tool payload bytes or captured raw output bytes for `wrap`, including `--diff`, `sentBytes` = UTF-8 bytes of the delivered JSON including `savings`, `avoided = rawBytes - sentBytes`), computed by `src/savings.mjs` (`computeEnvelopeSavings`) and emitted only when `avoided > 0`; it is omitted for truncated/bounded envelopes and `wrap` passthrough, does not change `stats.context`/`stats.tokens`, and appears in both full and `--compact` program envelopes and in `wrap` JSON payloads. When `stdout` exceeds `CODEMODE_MAX_OUTPUT_CHARS` or `--always-spill` is passed, the full JSON is spilled to disk (`0600`), named on `stderr`, and referenced in `spill.path`. Spills and bounded previews are scrubbed by default (`--redact`, on): Authorization `Bearer`/`Basic` headers (preserving the scheme), JWTs (counted as one redaction), known credential prefixes (`github_pat_`, `gh[pousr]_`, `glpat-`, `xox[baprs]-`, `AIza`, `npm_`, `pypi-`, `(?:sk|rk)_(?:live|test)_`, `sk-`, `AKIA`/`ASIA`, `tvly-`, `gsk_`, `hf_`, `BSA[A-Za-z0-9_-]{20,}`), PEM private keys, URL `user:pass@`, sensitive field names (`apiKey`, `api_key`, `token`, `secret`, `password`, `passwd`, `authorization`, `cookie`, `client_secret` in objects and `key=value` / `key: value` text) and high-entropy long tokens (`[A-Za-z0-9+/=_-]{32,}`, Shannon entropy, leaving UUIDs, 40/64-char hex SHAs, SRI `sha256-`/`sha384-`/`sha512-` hashes, printable base64 and hyphen/underscore identifiers intact (paths stay intact in general, though an individual high-entropy path component can be redacted and a returned path may no longer open the original file)) are replaced with `[redacted]` and counted in `stats.redaction.count` (the field appears when at least one secret was found); add project-specific patterns with repeatable `--redact-pattern <regex>` (library `config.redactPatterns`), and pass `--redact=off` to disable scrubbing — the spilled file is the serialized JSON envelope of the program's **return value** (`{ result, stats, ... }`), not a copy of the raw upstream bodies: to keep a raw payload on disk, call `spill.save(payload, label?)` (returns `{ path, name, label, bytes, chars, lines, redactions }`; redacted like spills, `0600`, pruned with them, refused under `--no-spill`, capped by `CODEMODE_SPILL_SAVE_MAX_BYTES` and `CODEMODE_SPILL_SAVE_MAX_COUNT` saves per run; also available under `--sandbox quickjs`, where the bridge limit `max(64 KiB, maxChars*4)` of the JSON-escaped payload applies first; like run spills it writes to the spill directory even under `--policy readonly`, which only governs tool calls) and return only the summary plus its `path`; a program that already mapped upstream data to a summary does not retain the raw content; truncated runs emit a compact valid-JSON envelope with `truncated: true`, `totalChars` (UTF-16 code units of the serialized JSON envelope, matching JS `string.length`, not just `result`), `spill.path`, `truncation: { head, tail, omittedChars, omittedBytes }` (bounded head/tail preview source — raw result string or serialized result/error message — with the omitted char and UTF-8 byte counts of that preview source; sized to the budget and omitted only when a very tight limit cannot fit it) and `hint` (so `jq` and CI/cron pipelines stay parseable). Results and logs serialize `Map` as `{"$type":"Map","entries":[[k,v],...]}`, `Set` as `{"$type":"Set","values":[...]}`, `Error` as `{ name, message, stack }`, `BigInt` as a decimal string with the `42n` notation, and circular references as `"[Circular]"` without overflowing the stack, and non-cyclic graphs nested past 256 levels as `"[MaxDepth]"`. Failed runs include `error: { kind, name?, message, stack?, line?, column? }` (runtime and syntax errors report 1-based `line` and `column` relative to the user program, wrapper lines subtracted) (where `name` preserves the JS `Error` class such as `ReferenceError`, `TypeError`, or `SyntaxError`, and `stack` is opt-in via `--include-stack`, `CODEMODE_INCLUDE_STACK=1`, or `run_code({ includeStack: true })`), and when the error carries a known runner code the envelope also exposes additive top-level `code` and `next` (the literal, single-line remedy mirrored from `error.code`; timeouts use `TIMEOUT`; unknown/non-code errors omit both). Every remedy string comes from the single map in `src/error-next.mjs` (`ERROR_NEXT` / `errorNext`), which also derives the compact error `hint`; spill confinement errors carry code `SPILL_OUTSIDE`. In follow-up scripts, `spill.read(nameOrPath?: string)` takes an optional filename/path string (default: latest spill) and returns the parsed JSON envelope, while `spill.read({ name?, path?, offset?, maxChars? })` returns a paginated text slice (like MCP `read_spill`).

```json
{
  "ok": true,
  "version": "2.45.0",
  "program": "inline",
  "startedAt": "2026-12-09T21:00:00.000Z",
  "finishedAt": "2026-12-09T21:00:00.002Z",
  "logs": [],
  "result": [
    { "id": 2, "tag": "b" },
    { "id": 4, "tag": "b" }
  ],
  "stats": {
    "toolCalls": 4,
    "turnsSaved": 3,
    "durationMs": 2
  }
}
```

<details>
<summary>From a source clone (self-contained demo, bundled mock MCP fixture &amp; CLI manifest)</summary>

```bash
# 1. Run the 80-tool --serve-mcp collapse + batch + read_spill demo
npm run demo

# 2. Discover tools from the bundled mock MCP server
node src/run.mjs --mcp 'mock=node test/fixtures/mock-mcp-server.mjs' --list-tools

# 3. Batch 4 MCP calls in 1 turn
node src/run.mjs --mcp 'mock=node test/fixtures/mock-mcp-server.mjs' -e '
  return await mapBounded([1, 2, 3, 4], 4, (id, _i, signal) =>
    tools.mcp.mock.echo_item({ id, tag: id % 2 === 0 ? "b" : "a" }, { signal })
  );
'

# 4. Declarative CLI manifest discovery
node src/run.mjs --manifest examples/codemode.tools.json --list-tools
```

</details>

---

## Quiet flags for noisy commands

Shrink output at the source before a wrapper exists. The usage shares below are rough estimates, not measurements — measure your own with `--stats`.

| Command | Quiet form | Share of noise (est.) |
| --- | --- | --- |
| `git diff` / `git log -p` | `--stat`, `--numstat`, `git log --oneline -n 20`, `git grep -n -l` | ~95% |
| `gh run view --log` / `gh pr checks` | `gh ... --json` (or `mcp-code-mode gh-ci`) | ~80% |
| `npm` / `pnpm` install or build | `--silent`, `--loglevel=error` | ~90% |
| test runs | `mcp-code-mode test -- <cmd>` (or `--reporter=dot`) | ~90% |
| `docker logs` / `inspect` | `--tail 100`, `--format` | ~70% |
| `kubectl get/describe/logs` | `-o name`, `--tail=100` | ~60% |
| `terraform plan` | `-no-color` | ~40% |
| `aws`/`gcloud`/`az` JSON | `--query`, `--format=value`, `--output=json | jq -c` | ~50% |
| `curl -v` | `-s -w '%{http_code}'`, `--trace-ascii` | ~40% |
| `psql`/`mysql` | `-t`, `--tuples-only`, `-Y` | ~40% |
| `journalctl` / `systemctl` | `-q`, `--no-pager`, `-n 200` | ~30% |

When the quiet flags are not enough, `mcp-code-mode wrap --preset <name>` fixes a threshold, head/tail size and line filter per command family. Presets: `auto`, `git-diff`, `git-log`, `git-status`, `gh-log`, `gh`, `npm-build`, `docker-build`, `typecheck`, `bun-check`, `vite-build`, `biome`, `fly-logs`, `lint`, `rg`, `docker-logs`, `kubectl`, `terraform`, `cloud-json`, `curl-v`, `sql`, `journal`, `kiri` (explicit flags such as `--threshold` or `--grep` always win). The PreToolUse guard and the Pi/Gentle Shell guard rewrite `npm|pnpm|yarn` `test:*`/`build:*`/other colon scripts, `git diff`, long `git log`/`git status`, `grep -r`, `gh`, `docker logs`, `kubectl logs`, `journalctl`, Kiri logs, and the noisy test/build commands to the matching recipe; `git diff --stat`, `git log --oneline -n 20`, `git status --short` and other already-quiet forms stay untouched, and compound shell commands (`|`, `&&`, `;`, redirects) are blocked rather than rewritten.

```bash
mcp-code-mode wrap --preset git-diff -- git diff HEAD~1
mcp-code-mode wrap --preset docker-logs -- docker logs --tail 50 web
```

---

## Why this exists

Direct tool-by-tool calling breaks down on multi-step MCP workflows in three ways:

1. **Tool-schema bloat on every turn:** Connecting 3–5 MCP servers easily injects 60–120 tool schemas (~3,500–8,000+ tokens) into every single prompt, even when the agent only needs 2 tools.
2. **The N+1 round-trip tax:** Chaining 6–20 MCP or CLI calls burns turns, latency, and repeated approval prompts.
3. **Context rot from large intermediate payloads:** Dumping 10 raw 4 KB JSON objects into the context window inflates token costs and degrades reasoning.

**What the runner provides:**

- **Dual-era stdio MCP server (`--serve-mcp`):** Exposes `run_code` and `read_spill` (plus `list_tools`, `search_tools` and `describe_tool` only when the upstream catalog exceeds the ~6 KB embedded budget or with `--catalog-limit 0`). Supports modern stateless `2026-07-28` (`_meta` + `server/discover`) and legacy `initialize` (`2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`) clients over NDJSON JSON-RPC 2.0. Every tool we own declares an `outputSchema` (JSON Schema 2020-12) and answers `tools/call` with `structuredContent` next to the serialized `TextContent`, so `tools/list` works with no `initialize` and modern clients read the object while legacy ones keep the exact text.
- **Zero-dep stdio MCP bridge (`--mcp-config` / `--mcp`):** Reads standard `mcpServers` configs (`claude_desktop_config.json`, `.mcp.json`), lazy-spawns servers only when touched via `Proxy`, compacts JSON Schemas in `--list-tools`, handles bidirectional JSON-RPC 2.0 (`ping`), tolerates dirty stdout, wires `notifications/cancelled` to `AbortSignal`, and cleans up process trees on exit (POSIX process groups + Windows `taskkill /T /F` + `.cmd`/`.bat` shim support).
- **No temp files for the program:** Run one-shot scripts inline (`-e` / `--code`) or via `stdin` (`-`, capped by `CODEMODE_MAX_STDIN_BYTES`, default `1 MiB`). `mapBounded(items, concurrency, fn, { settle?, signal? })` is injected automatically (`1..16` concurrency clamp + shared `AbortSignal`; pass `{ settle: true }` to collect per-item `{ ok: true, value }` or `{ ok: false, error }` without aborting siblings while external cancellation/timeout still aborts immediately).
- **Bounded stdout + searchable disk spill + `spill.read()`:** Oversized outputs (or `--always-spill` runs) spill full valid JSON (`0o600`, `wx`) to an isolated per-CWD temp directory (`0o700` on POSIX, verified via `lstatSync`). Oversized runs emit a compact valid-JSON envelope pointing to `spill.path` with a `truncation` head/tail preview and omitted char/byte counts (falling back to head+tail truncation with the omitted-char marker only if spilling failed or `maxChars` is too tiny for the minimal envelope), so `jq`/CI pipelines never break and follow-up turns can filter (`spill.read(nameOrPath?: string)`), search (`spill.grep({ pattern, name?, flags?, maxMatches?, contextChars? })` — streaming regex over the spilled file, returning absolute offsets; MCP `read_spill({ query })` does the same; a multi-word regex query with zero matches returns a hint pointing at `spill.search` BM25 ranking), or page (`spill.read({ name?, path?, offset?, maxChars? })` / MCP `read_spill`) without re-running tools.
- **Declarative CLI manifests & opt-in plugins:** Plug in internal CLIs with `--manifest <file>` (typed validation + anti-flag-injection via `execFile` without shell) or enable the optional built-in `gh` / `engram` / `moli` / `obscura` plugins on demand via `--plugins gh,engram,moli,obscura` or `CODEMODE_PLUGINS=gh,engram,moli,obscura`. Optional external plugins load only from explicit existing paths (`--plugin-dir <dir>` repeatable, or `MCP_CODE_MODE_PLUGIN_DIRS=<dir list>`): each directory's `index.mjs` (or an explicit `.mjs`/`.js` file) exports `{ name, tools, recipes, rules, piRules }` (patterns over 1000 characters or with nested/chained greedy quantifiers are rejected, and `--sandbox quickjs` refuses external plugins unless `--allow-cli-plugins` is passed), is imported with `import(pathToFileURL)`, and leaves `BUILTIN_PLUGINS` untouched. `rules` extend the shared classifier (`classifyNoisyCommand(cmd, { extraRules })`) and the enforce hook; the Pi guard reads optional local JSON rules from `MCP_CODE_MODE_PI_RULES_FILE` at runtime without embedding them in the generated source.

## MCP Server Mode (`--serve-mcp`) Details

- **`run_code`** — runs a JS program with `tools.<ns>.<tool>()`, `args`, `mapBounded` (with optional `{ settle: true }`), `state` (`get`/`set`/`delete`/`keys`/`clear` — bounded in-RAM session scratchpad capped at 64 keys and 2 MiB, JSON-cloned, never persisted to disk, isolated per HTTP session), `execTool`, `execJson`, `signal`, `spill.read()`, `spill.grep()`, `spill.search()`, `spill.save()`, `await listTools()`, and `await callTool()` in scope. Under `--sandbox quickjs`, `--serve-mcp` and `--http` asynchronously pre-warm an unref'd QuickJS worker in the background and close it cleanly on shutdown. Optional args: `args`, `timeoutMs`, `includeStack`, and `noCache: true` to bypass the read-only call cache for that run. Discovery and execution happen in the same turn, so the embedded catalog is a hint, not a hard limit. Output is bounded; oversized envelopes carry `spill.path`.
- **`read_spill`** — paginated read of a spilled envelope (`{ path }` or `{ name }`, plus `offset`, `maxChars`) returning `{ text, totalChars, offset, truncated, nextOffset }` (`totalChars` and `offset` count UTF-16 code units of the spilled JSON envelope, not just `result`). With `{ query }` it returns regex matches; with `{ query, mode: "bm25" }` (or `rank: true`) it runs BM25 relevance ranking in the same single call and returns `{ matches: [{ index, score, text, offset }], total, query, returned, truncated }`, so a multi-word search never needs a second `run_code` roundtrip. Note: spilled envelopes carry `spill.path` (not `spill.name`), so pass `read_spill({ path: spill.path })` or the file basename as `{ name }`. Last resort: prefer returning summaries from `run_code`.
- **`list_tools`** — paginated catalog escape hatch (prefer `search_tools` -> `describe_tool` on large catalogs), exposed automatically when the upstream catalog exceeds `--catalog-limit` (default `6000` chars), or always exposed when `--catalog-limit 0` (pure lazy discovery: `tools/list` stays ~1.9k tokens for the 5 static tools, invariant for prompt caching, with zero upstream spawns until first use). Accepts `{ filter?, limit?, offset? }` (default `limit` 50 without `filter`, plus a ~16 KB safety cap when `limit` is omitted so unfiltered calls never dump oversized catalogs into context) and returns `{ tools, total, offset, truncated, nextOffset?, hint?, unavailable?, unavailableReasons? }`. Each tool carries a compact TypeScript `signature` derived from `inputSchema` plus the upstream `outputSchema` (the raw `outputSchema` is not echoed); when the upstream declares no `outputSchema`, the return type is inferred from the last real `structuredContent` or parsed JSON object/array in `content[0].text` (in-memory session LRU capped at 200 entries, marked `[inferred]`). The embedded `run_code` catalog uses the same signature format, so signatures count against the `--catalog-limit` budget and clip like the catalog. Failed upstreams report `unavailable` / `unavailableReasons` (`CODEMODE_CATALOG_TIMEOUT_MS`, default `15000` ms; in `--serve-mcp`, failed upstreams enter a `10 s` backoff so repeat queries resolve in ~1 ms). Hung cold-start child processes are terminated immediately on catalog timeout.
- **`search_tools`** — progressive discovery step 1: zero-dependency lexical ranking (BM25-style over tool name, parameter names and description, with `camelCase`/`PascalCase` splitting, light singular/plural normalization, and lower-weight prefix scoring) returning the top `limit` hits (default 5) as `{ query, alias?, total, tools: [{ name, signature, description, destructive?, policy?, readOnly? }], unavailable?, unavailableReasons? }`. Accepts an optional `alias` (e.g. `"github"` or `"mcp.github"`) to search one MCP server lazily without waking other upstreams. A catalog smaller than 20 tools skips the ranking detour and returns every tool with `smallCatalog: true` (an explicit `limit` still caps the result). Exposed wherever `list_tools` is (`--catalog-limit 0` or an over-budget catalog), so embedded small catalogs keep the two-tool surface.
- **`describe_tool`** — progressive discovery step 2: `describe_tool({ name })` accepts a full prefixed name (`mcp.<alias>.<tool>`) or a unique raw tool name (ambiguous raw names fail listing every exact candidate) and returns `{ name, signature, description?, destructive?, policy?, readOnly? }`, reusing the same compact TypeScript declaration as `list_tools` (parameters plus return type from `outputSchema`, or `[inferred]` from `structuredContent` / JSON `content[0].text`). Unknown names fail with an actionable error suggesting the closest full or raw name match. `list_tools` stays as the paginated compatibility escape hatch.
- **Standard MCP `annotations` & strict `outputSchema` + `structuredContent`:** every tool we own (`run_code`, `read_spill`, `list_tools`, `search_tools`, `describe_tool`, `list_spills`) declares standard MCP `annotations` (`readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false` on the 5 read-only discovery/spill tools; `readOnlyHint: false, destructiveHint: Boolean(--allow-destructive), idempotentHint: false, openWorldHint: true` on `run_code`, or `readOnlyHint: true, destructiveHint: false` under `--policy readonly`) and a compact JSON Schema 2020-12 `outputSchema` (with explicit `items` on every array) in `tools/list`, and answers `tools/call` with `structuredContent` equal to `JSON.parse(content[0].text)` (derived from the serialized text, so both always match on the wire) — modern clients read the object, legacy hosts keep parsing the text. `run_code`'s structured output is the bounded envelope itself; when the text was cut mid-envelope instead of pointing at a spill (e.g. `--no-spill` with an oversized output) the text is not JSON and `structuredContent` is `{ ok, text }` carrying that raw bounded text. Tool errors stay plain text (`isError: true`, no `structuredContent`).
- **Dynamic catalog invalidation (`notifications/tools/list_changed`):** when a stdio upstream emits `notifications/tools/list_changed`, `mcp-code-mode` invalidates only that alias's cached catalog, upstream `annotations` (for `--allow-destructive` gating), and read-only `--cache` eligibility so subsequent `search_tools`, `list_tools`, `describe_tool`, and `run_code` calls see the updated tools without restarting `--serve-mcp`. When `--serve-mcp` runs over stdio with `--catalog-limit > 0` and configured upstreams, it advertises `capabilities.tools.listChanged: true` and forwards `notifications/tools/list_changed` to the host; under `--catalog-limit 0` (static schema), no downstream notification is emitted.

Wire format: JSON-RPC 2.0 over NDJSON. Unsupported protocol versions fail with `-32022` plus `{ requested, supported }`; unknown tools and methods return `-32602`/`-32601`, never a crash. `run_code` calls are serialized in a FIFO queue — the parallelism you want is `mapBounded` *inside* the program — so the one console/stdout/exit patch per execution never races.

**`--allow-tools` is the tool-registry guardrail:** a CSV of exact names or `prefix*` patterns (e.g. `mcp.github.get_*`). It filters `tools/list`, `listTools()` and the embedded catalog **and** rejects denied calls made through `tools.*`, `callTool()` or `tools.call()` — preventing accidental LLM calls to unapproved tools, though under `--sandbox none` it is **not** a sandbox against hostile code importing `node:fs` or `node:child_process` (use `--sandbox quickjs` for host-enforced isolation). Cancellation is per `run_code` (`notifications/cancelled` aborts only that call and emits `cancelled: true` alongside `ok: false` and `error.kind: "exception"`); shared upstream clients are never killed for cancelling one execution, and a client that keeps ignoring cancellation and timing out is recycled with an explicit error so no zombies remain. Hard timeout defaults to `120 s` (`--timeout-ms`, or per-call `timeoutMs`).

> **Threat model:** under the default `--sandbox none`, this is not a sandbox — `--serve-mcp` *is* the opt-in, code runs with your OS user privileges, untrusted content read by a program (a file, an issue body, a web page) is a prompt-injection path into `run_code`, and stdout/console/`process.exit` interception covers JavaScript writes only (not `fs.writeSync(1)` nor child processes with inherited stdio). For capability-isolated orchestration with host-enforced `--allow-tools`, opt in to `--sandbox quickjs` ([`docs/sandbox.md`](./docs/sandbox.md), [`SECURITY.md`](./SECURITY.md)).

### One-Line Recipes

Eight positional subcommands cover the daily jobs without writing a program: the seven one-line recipes below plus `digest <file>`. Each recipe redacts its output, writes the full text to the spill directory (when `wrap` exceeds `--threshold`) and appends an audit receipt when `--audit-log` is set, exactly like a normal program run (`migrate` is the exception: it writes harness configs and `0600` backups but emits no audit receipt; `digest` never spawns anything).

| Command | What it prints |
|---|---|
| `mcp-code-mode test [--rerun-failed] -- <cmd>` | Only failures, native runner counts (`node --test`, `go test -json`, `pytest --junitxml`, `cargo test`, `vitest`, `jest`, `playwright`, `bun test`), `failingTests` (`file:line`), and spill path; keeps exit code |
| `mcp-code-mode build -- <cmd>` | Only error and warning lines, plus counts and spill path |
| `mcp-code-mode gh-prs [repo]` | Open PRs: number, title, checks, review decision, last activity |
| `mcp-code-mode gh-ci [repo]` | Recent CI runs with status and the failed jobs of failing runs |
| `mcp-code-mode mcp-batch <server> <tool> <args.jsonl>` | Batch MCP calls: ok/error counts, bounded preview and spill of every response |
| `mcp-code-mode wrap [--preset <name\|auto>] [--diff] [--threshold <bytes>] [--grep <regex>] -- <cmd>` | Passthrough when output <= threshold (default 8 KB); otherwise runs the streaming normalizer (ANSI/CR/dedup/folded vendor frames; `--preset auto` picks the preset from the command, explicit flags win), then prints a summary (head, tail, counts, `--grep` matches) + spill path; `--diff` always returns a JSON summary (even below the threshold) and compares against the last `--diff` run, or the initial qualifying plain-wrap baseline (`new`/`fixed`/`stillFailing`/`notRun`/`flaky`/`identical`; a first run with no history reports `baseline: true` instead of calling every failure `new`); the JSON summary includes an additive `savings: { rawBytes, sentBytes, avoided }` object (UTF-8 bytes) only when captured raw output bytes for `wrap` (including `--diff`) exceed the delivered payload; keeps exit code |
| `mcp-code-mode migrate --absorb-mcps [--apply] [--restore]` (estimation is separate: `mcp-code-mode --estimate-cost <config>`) | Dry-run plan by default; `--apply` folds the other upstream MCP servers into a single `codemode` entry across the Claude Code, Codex, Cursor and Gemini configs, behind `0600` backups outside the repo and automatic rollback on any post-write failure (`--restore` undoes it; `--backup`, `--backup-dir`, `--keep-direct` and `--upstreams-file` tune it); `--estimate-cost <config>` prints the offline schema-token bill against the ~15-tool break-even |
| `mcp-code-mode digest <file>` | One-file source digest in a single JSON envelope (`envelope: "json"`) of at most 4096 serialized bytes: `exports`, `signatures` with approximate cyclomatic `complexity`, `complexity: { total, max }` and `blocks` (line ranges worth reading, markers first), plus `omitted` counts for what the cap dropped; language from the extension (`javascript`, `python`, `go`, `rust`, else `text`); honors `--redact` / `--redact-pattern` without rewriting `file` |

Each recipe takes `--help` and `--max-items <n>`, honours `--no-spill` and an explicit `--timeout-ms` (with `--validate`/`--dry-run` rejected), and enforces the same allow/deny policy and quotas as a program; full examples live in [`docs/cli-recipes.md`](./docs/cli-recipes.md).

To reuse one warm server process and loaded module graph when a harness calls the CLI repeatedly, run `mcp-code-mode daemon start` once and prefix invocations with `mcp-code-mode --daemon <args...>`: each invocation still starts a short-lived Node client process and imports the CLI before forwarding, and the daemon executes the same `runCliMain` with byte-identical stdout, stderr and exit code for forwardable modes (`daemon status`, `daemon stop` manage it; stdin modes and `--plugin-dir` are refused with `DAEMON_FORWARD_REJECTED`; on Windows the per-endpoint token file DACL is restricted with `icacls`, which does not by itself protect pre-existing permissive directories or named pipes; see [`docs/cli-recipes.md`](./docs/cli-recipes.md)).

> **Windows PowerShell:** the npm `.ps1` shim drops a bare `--` separator, so quote it (`mcp-code-mode wrap '--' node x.mjs`) or call `mcp-code-mode.cmd` / `node src/cli.mjs`.

- `<program.mjs> [jsonArgs]`: execute a local ESM module exporting `export default async function run({ tools, args, mapBounded, execTool, execJson, spill, listTools, callTool, signal })` (or `export async function run(...)`; helpers are passed in the argument object, not as globals; supports relative `./` imports).
- `--body-file <file> [jsonArgs]`: read an async JS body from a local file with the same injected helpers and top-level `return` semantics as `-e` / `stdin` (avoids shell quoting/newline issues on Windows without requiring an ESM `export default async function run` wrapper).
- `--args-file <file>`: read JSON `args` from a local file instead of positional `jsonArgs` (avoids Windows ~32 KB argv limits; bounded by `CODEMODE_MAX_STDIN_BYTES`, mutually exclusive with positional `jsonArgs`, fail-closed `exit 2` on missing/invalid file).
- `--code <js>` / `-e <js>`: execute inline async JS body (`tools`, `args`, `mapBounded`, `execTool(toolName, cmd, args, { timeout?, signal?, cwd? })`, `execJson(toolName, cmd, args, { timeout?, signal?, cwd? })`, `signal`, `spill`, `await listTools()`, `await callTool()` injected into scope).
- `-` / `--stdin`: read inline JS body or ESM `export async function run` module from `stdin` (ESM snippets via `data:` URL do not support relative `./` imports; use `<program.mjs>` for local imports).
- `--mcp-config <file>` / `CODEMODE_MCP_CONFIG`: load standard `{ "mcpServers": { ... } }` JSON config (accepts `url`, `serverUrl`, and `httpUrl` for remote servers; honors `disabled: true`; skips entries missing both `command` and a URL with a stderr warning instead of aborting valid servers; `timeoutMs` sets explicit milliseconds while `timeout` values `< 1000` are treated as seconds for Cline/Roo Code compatibility and `>= 1000` as milliseconds).
- `--mcp "alias=cmd arg1 arg2"`: attach an inline stdio MCP server (repeatable).
- `--manifest <file>` / `CODEMODE_MANIFEST`: load declarative CLI tools from JSON.
- `--plugins <csv>` / `CODEMODE_PLUGINS`: opt-in built-in CLI plugins (`gh`, `engram`, `moli`, `obscura`; default is none since `0.5.0`). Always quote CSV values in PowerShell (e.g. `--plugins "gh,engram"`), where an unquoted comma is parsed as an array. CLI flags override `CODEMODE_PLUGINS` (pass `--plugins=` to clear an inherited env var across POSIX, cmd, and PowerShell). `--no-default-plugins` remains as a deprecated alias for `--plugins=` (emits a deprecation warning to stderr).
- `--plugin-dir <dir>` / `MCP_CODE_MODE_PLUGIN_DIRS`: load optional external plugins from explicit existing directories (each must contain `index.mjs`; a direct `.mjs`/`.js` file path is also accepted). Repeatable; the env var takes a `path.delimiter`- or comma-separated list. Each plugin module exports `{ name, tools, recipes, rules, piRules }`: `tools` maps names to functions (or `{ handler, description, params, annotations }`) exposed as `<name>.<tool>`; `recipes` maps recipe names to `{ help, run(ctx) }` where `run` receives `{ operands, maxItems, spillDir, spawnFn, signal, scrubFn, bounded, spillFullOutput, runAudited, hostInterrupt, ... }` and returns `{ payload, exitCode }`; `rules` adds `{ recipe, re, suggest?, canRewrite? }` or `{ recipe, match(segment, ctx) }` entries to the shared classifier (`classifyNoisyCommand(cmd, { extraRules })`) and hook; `piRules` is JSON-rule metadata for local Pi guard rules and is never embedded in the generated guard. Built-in plugins and their `--plugins` opt-in are unchanged; plugin names cannot collide with built-ins, recipe names cannot collide with built-ins or another plugin, and built-in noisy rules take precedence over external `rules`. Regex patterns are capped at 1000 characters; nested or chained greedy quantifiers (for example `(a+)+` and `a++`) are rejected by the loader and skipped by the Pi guard (this is a length cap plus a classic-shape check, not a full ReDoS analyzer). Under `--sandbox quickjs` (CLI or SDK), external plugins are rejected without `--allow-cli-plugins` before any plugin code is imported. A bundled opt-in example plugin lives at `examples/plugins/git` (`--plugin-dir examples/plugins/git git-diff`): it enforces a strict read-only `git diff` flag allowlist, transparently excludes lockfiles/minified files while reporting their exact `+/-` counts, returns per-file hunk headers, and spills the redacted patch to disk. A second bundled opt-in plugin lives at `examples/plugins/himalaya` (`--plugin-dir examples/plugins/himalaya himalaya-triage`): strictly read-only email triage for `himalaya v3 --json` (defaults to `INBOX` or `HIMALAYA_DEFAULT_MAILBOX`, optional `--preset jobs`, never passes `--seen`), stripping HTML/quoted replies/EN-ES footers/tracking URLs, reporting `skippedBytes` and token savings, exposing `himalaya.{mailboxes,list,search,read,scan}`, and spilling cleaned bodies to disk.
- `--spill-dir <dir>`: set the spill directory for this run (takes precedence over `CODEMODE_SPILL_DIR` and `CODEMODE_OUT_DIR`). Because `spill.read()` and `spill.grep()` enforce directory containment, pass the same `--spill-dir` (or env var) on follow-up read invocations.
- `--always-spill`: force writing the JSON envelope to the active spill directory (`--spill-dir` / `CODEMODE_SPILL_DIR` / `CODEMODE_OUT_DIR`) even when output is within `CODEMODE_MAX_OUTPUT_CHARS` (includes `spill.path` in the JSON envelope).
- `--no-spill`: disable all disk spills (overrides `--always-spill` and proactive 4 KB CLI spills; equivalent to `CODEMODE_NO_SPILL=1`) across CLI, `--serve-mcp`, and `--http`. Does **not** inhibit local savings telemetry (use `--no-telemetry` / `CODEMODE_NO_TELEMETRY=1` to disable telemetry).
- `--compact`: emit a minified single-line JSON envelope on `stdout` for program execution modes only (`<program.mjs>`, `--body-file`, `--code`/`-e`, `-`/`--stdin`; rejected with `exit 2` on non-program modes or `--validate`). Enabled by default in read mode (`--policy readonly` / `--preset read`) and in `--serve-mcp` `run_code` (pass `--full` or `run_code({ verbose: true })` for the full canonical debug envelope). Keeps `ok`, `envelope: "json"`, `result` (or redacted `error`), single-line recovery `hint` on error/truncation, `spill.path`, non-empty `logs` and `unavailable`, `timedOut`, `cancelled`, `quota`, `sandbox` (when non-none), truncation fields (`truncated`, `totalChars`, `spill.path` and `truncation: { head, tail, omittedChars, omittedBytes }` when the budget permits), and `redacted` (count when at least one secret was scrubbed), while omitting `version`, `program`, `startedAt`, `finishedAt`, empty `logs`, and `stats`. Disk spills and `read_spill` always store/return the full canonical envelope.
- `--format <json|auto>`: `auto` (default) keeps the current output byte-for-byte, including `wrap` passthrough below `--threshold` writing the wrapped command's raw stdout/stderr. `json` guarantees `stdout` is always one JSON envelope: `wrap` passthrough becomes `{ ok, envelope: "passthrough", passthrough: true, recipe: "wrap", command, exitCode, bytes, stdoutBytes, stderrBytes, stdout, stderr }` and nothing raw reaches our stdout/stderr (the wrapped exit code is preserved). Every JSON envelope (program full/`--compact`/truncated, `run_code`, recipe payloads) carries the additive `envelope: "json"` marker right after `ok`. Accepts `--format json` and `--format=json`; invalid values or non-program/non-recipe modes exit `2` with a usage message.
- `--savings` / `--no-telemetry`: **100% local-only** savings summary (zero network, no payloads or arguments stored — only numeric counters in a dedicated local telemetry file outside the spill directory; override with `CODEMODE_TELEMETRY_DIR` or `CODEMODE_TELEMETRY_FILE`). Runs silently record collapsed calls, `--compact` bytes before/after, `readOnlyHint` cache hit rate, and spill bytes, surfaced under `savings` in `--doctor` (decoupled from `--no-spill`, which disables only disk spills). Pass `--savings` (or `CODEMODE_SAVINGS_SUMMARY=1`) to print a single `[codemode] savings: ...` line to `stderr` after a batch without affecting pure JSON `stdout`; pass `--no-telemetry` (or `CODEMODE_NO_TELEMETRY=1`) to disable recording and display completely.
- `stats` / `gain` `[--json]` `[--since <epochMs|ISO>]`: print the local savings summary for this workspace from the local telemetry store (zero network, no payloads): runs, tool calls, collapsed calls, compact/spill/cache counters, and a token/USD estimate (bytes/4 at $3/1M input tokens; the combined figure is an upper bound over `compact bytes saved + spill bytes`). `--json` prints the same report without decoration; `--since <epochMs|ISO>` windows it to runs recorded at or after that instant (see the session-delta paragraph above; the report gains `sinceMs`, `since`, `samples` and `note`, and runs without timestamps are never attributed); `--no-telemetry` or `CODEMODE_NO_TELEMETRY=1` prints the disabled notice. The store is per workspace (`scope: local`), so no cross-workspace global total is computed. Runtime-only flags (`--mcp-config`, `--policy`, `--sandbox`, `--audit-log`, `--replay-store`, `--enforce-mode`, `--skill-path`, `--skills`, `--catalog-limit`, `--direct-node`, `--force`, `--preset`, `--full`, `--always-spill`, `--compact`, `--validate`) are rejected with exit `2`, and `--since` is rejected with exit `2` anywhere except `stats`/`gain` (an invalid timestamp is also exit `2`).
- `--redact` / `--redact=off` / `--redact-pattern <regex>`: secret scrubbing boundary for spill files, bounded envelope previews, `spill.save()` payloads, worker error stacks and `run_code` error replies (default on in CLI, `--serve-mcp`, `--http` and the library; `--redact=off` is the escape hatch). Scrubs `Authorization: Bearer`/`Basic` headers (preserving the scheme), JWTs (single redaction), known credential prefixes (`github_pat_`, `gh[pousr]_`, `glpat-`, `xox[baprs]-`, `AIza`, `npm_`, `pypi-`, `(?:sk|rk)_(?:live|test)_`, `sk-`, `AKIA`/`ASIA`, `tvly-`, `gsk_`, `hf_`, `BSA[A-Za-z0-9_-]{20,}`, PEM private keys), URL `user:pass@` userinfo, sensitive field-name values in objects and in `key=value` / `key: value` text (`apiKey`, `api_key`, `token`, `secret`, `password`, `passwd`, `authorization`, `cookie`, `client_secret`, and normalized variants), and high-entropy long tokens (`[A-Za-z0-9+/=_-]{32,}` via Shannon entropy while preserving Windows/POSIX paths, UUIDs, 40/64-char hex SHAs, SRI `sha256-`/`sha384-`/`sha512-` hashes, printable base64 and hyphen/underscore identifiers), replacing each with `[redacted]` and reporting `stats.redaction.count` when any match is found. Repeatable `--redact-pattern <regex>` (or `--redact-pattern=<regex>`, library `redactPatterns: [...]`) adds custom project patterns; invalid regexes, patterns over 200 chars, or patterns outside the safe subset (groups, alternation, wildcard `.` outside classes, backreferences, nested quantifiers, more than one unbounded quantifier, bounds over 1000 — i.e. `(a+)+`, `(?:a+)+`, `(a|aa)+`, `a.*b.*c`, `a+a+`, `(a+){2,}`) exit `2` before executing or spilling, matches inside existing `[redacted]` markers are left untouched (idempotent), and caller-supplied `RegExp` objects are cloned (no shared `lastIndex`). Custom `RegExp` flags are limited to `i`/`m`/`g` (sticky `y` is dropped); patterns are host-operator configuration run synchronously in the host process, so keep them simple; models cannot set them through `run_code`.
- `--audit-log <file>`: append one host-side NDJSON audit receipt per tool sub-call to `<file>` (`0600`, rejects symlinks; empty path is a usage error). Works in CLI, `--serve-mcp` (stdio and `--http`) and with `--sandbox quickjs`; the key is read from `MCP_AUDIT_HMAC_KEY` (strict hex/base64, >= 32 bytes) or generated ephemerally.
- `--audit-actor <id>`: host-injected actor label stored in every receipt (max 128 chars, control characters stripped; never settable by the program).
- `--validate` / `--dry-run`: parse and syntax-check `<program.mjs>`, `--body-file <file>`, `--code`/`-e`, or `-`/`--stdin` without executing the program or spawning MCP upstreams; prints `{ ok, valid, syntax, ... }` and exits `0` (valid) or `1` (syntax error). Useful for CI/linting.
- `--list-tools [filter] [--filter <str>] [--limit <n>] [--offset <n>] [--all] [--raw-schemas]`: print compact JSON catalog `{ tools, total, offset, truncated, nextOffset?, helpers, unavailable?, unavailableReasons?, hint? }` (paginated by default up to 50 tools / ~32 KB when unfiltered — pass `--filter <str>`, `--limit <n> --offset <n>`, or `--all` for the full catalog; omits raw upstream `outputSchema` by default in favor of compact TypeScript `signature` — pass `--raw-schemas` to keep raw `outputSchema` — and lists transversal runtime `helpers`: `execTool`, `execJson`, `callTool`, or `callTool` only under `--sandbox quickjs`) and exit (`0` when healthy or partial; `1` when every queried MCP upstream failed and no tools were found, still emitting valid JSON). When `[filter]`/`--filter` does not target a specific MCP alias (`<alias>` or `mcp.<alias>`), all configured MCP upstreams are queried so unreachable ones are still reported in `unavailable` / `unavailableReasons` even when healthy tools matched; pass `<alias>` or `mcp.<alias>` to scope discovery to one server. When zero tools are returned and no tool sources are configured, includes an additive `hint` field. Unfiltered runs returning more than 20 tools print a one-line narrowing hint to `stderr` (stdout JSON is unchanged; silenced by `CODEMODE_QUIET=1`).
- `--doctor [--mcp-config <file>] [--skill-path <file>] [--skills <warn|error|strict|off>] [--compact]`: fast, read-only local diagnostic (never spawns MCP upstreams; cold Node start is not sub-50 ms). Prints structured JSON checking Node >= 20, package version, effective `CODEMODE_CATALOG_TIMEOUT_MS`, `outDir` writability, optional `--mcp-config` command resolution (and any `skipped` incomplete entries; URL servers report `found: true` for a valid config plus `reachable: "unchecked"`, since `--doctor` never probes the network — use `--list-tools <alias>` to test connectivity), SHA-256 skill drift against installed skills (`ok` / `drift` / `outdated` / `missing` / `unreadable`, with exact `fix` commands, `blocking` flags, and hints), the recipe guard per Pi-style harness (`guards`: expected `path`/`expectedPath`, `installed`, `enabled`, `status` and warnings such as `GUARD_NOT_INSTALLED`/`GUARD_ADVISORY_ONLY`/`GUARD_MODIFIED`/`GUARD_OUTDATED`), shell-hook detection for other harnesses (`shellHooks`), and advisory `mcpEntries` per known agent (entries written with `--direct-node` report `status: "ok"` with `mode: "direct-node"`; repeated wrapper warnings are deduplicated into a top-level `mcpWarnings` map referenced via `commandWarningRef`). Policy behavior: `warn` (default without `--skill-path`) never blocks on skills; `error` blocks on `outdated`/`unreadable`/explicit `missing` while allowing same-version `drift`; `strict` blocks on `drift` too (use `--skills strict` for byte-for-byte CI enforcement); `off` skips skill checks. Passing `--skill-path <file>` automatically scopes blocking checks to that explicit path. Exits `0` when healthy, `1` on environment/config errors or blocking skill issues. `--compact` prints one line under 1.5 KB for agent contexts (`ok`, `version`, `failed` checks, `warnings`, skill and agent status counts, `pathShadowed`, `savings`), with the same exit code.
- `init [--agents <csv|all> | --target generic --dir <dir>] [--sandbox quickjs] [--mcp-config <file>] [--catalog-limit <n>] [--policy <default|readonly>] [--plugins <csv>] [--allow-tools <csv>] [--deny-tools <csv>] [--deny-servers <csv>] [--call-trace-limit <n>] [--direct-node | --no-direct-node] [--enforce-mode <deny|rewrite>] [--no-enforce] [--dry-run] [--force] [--json]`: one command for `claude` (enforce), `codex` (enforce), `gemini` (advisory only, never enforce; no skill — `~/.gemini/skills/mcp-code-mode/SKILL.md` is antigravity's full skill location, so gemini reports `skill=unsupported` and never creates `~/.gemini/skills`), `pi` and `gentle-shell` (enforce via the self-contained extension guard; no slim skill). Reuses `--setup` detection/`--agents` resolution restricted to those hosts: writes/updates the MCP entry exactly as `--setup`, writes the slim skill to the `--install-skill` destination (claude/codex only), merges the `PreToolUse` hook into host settings JSON preserving unrelated keys (identical entry is `ok`; a conflicting `mcp-code-mode` entry is replaced only with `--force`, otherwise reported as `differs` untouched; backup before modifying; `--dry-run` writes nothing), and for Pi/Gentle Shell installs the guard extension to **both** `~/.pi/agent/extensions/mcp-code-mode-guard.js` and `~/.gentle-shell/agent/extensions/mcp-code-mode-guard.js` (`--no-enforce` writes the advisory config, `--enforce-mode` selects deny/rewrite). Prints `<host>: mcp=<status> skill=<status> hook=<status>[ guard=<status>] probe=<status>` per host then `init: ok|failed`; `--json` prints only the report object (`ok`, per-host paths/statuses/probe/guard, `summary` lines). Exits `0` when `ok`, `1` otherwise. Enforce uses the literal `Bash` matcher (the host matcher is tool-name-level), the hook command is `mcp-code-mode --hook-eval <target>` (plus `--enforce-mode rewrite` when requested), and `CODEMODE_ENFORCE=0` bypasses it. The `--hook-eval` fast path goes through `src/cli.mjs` into `src/hook-eval-cli.mjs` (Node builtins + `hook-enforce.mjs` only), removing the module-graph cost; cold Node start is not sub-50 ms. `run.mjs` remains directly runnable.
- `--setup [--agents <csv|all>] [--sandbox quickjs] [--mcp-config <file>] [--catalog-limit <n>] [--policy <default|readonly>] [--plugins <csv>] [--allow-tools <csv>] [--deny-tools <csv>] [--call-trace-limit <n>] [--direct-node | --no-direct-node] [--dry-run] [--force]`: writes the `codemode` MCP entry (`command: "mcp-code-mode"`, `args: ["--serve-mcp", ...]`, plus `type: "stdio"` or `type: "local"` where the agent's own schema carries it; on Windows, defaults to `direct-node` when `src/run.mjs` is on disk) into the config of each known agent — Claude Code (`~/.claude.json`), Claude Desktop (`%APPDATA%\Claude\claude_desktop_config.json` on Windows, `Library/Application Support/Claude/claude_desktop_config.json` on macOS, `$XDG_CONFIG_HOME/Claude/claude_desktop_config.json` or `~/.config/Claude/claude_desktop_config.json` on Linux), Codex (`~/.codex/config.toml`, as a TOML table), Cursor (`~/.cursor/mcp.json`), Gemini CLI (`~/.gemini/settings.json`), Antigravity (`~/.gemini/antigravity/mcp_config.json`), Antigravity CLI (`~/.gemini/antigravity-cli/mcp_config.json`), Pi (`~/.pi/agent/mcp.json`), Gentle Shell (`~/.gentle-shell/agent/mcp.json`, its own isolated home), Command Code (`~/.commandcode/mcp.json`, opt-in via `--agents commandcode` — excluded from auto-detection so it does not duplicate Command Code's native codemode), VS Code (`%APPDATA%\Code\User\mcp.json` on Windows, `Library/Application Support/Code/User/mcp.json` on macOS, `.config/Code/User/mcp.json` on Linux, under its own `servers` key), GitHub Copilot (`$COPILOT_HOME/mcp-config.json`, or `~/.copilot/mcp-config.json` when the variable is unset, under `mcpServers` with `type: "local"` in the entry), Windsurf / Devin Desktop (`~/.config/devin/mcp_config.json`, or `%APPDATA%\devin\mcp_config.json` on Windows; a machine that already has `~/.codeium/windsurf/mcp_config.json` keeps that file), Roo Code (`globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json` under the same VS Code user directory), Cline (`~/.cline/data/settings/cline_mcp_settings.json`), Kilo Code (`~/.config/kilo/kilo.jsonc` or the `kilo.json` you already have, under its own `mcp` key), Zed (`%APPDATA%\Zed\settings.json` on Windows, `~/.config/zed/settings.json` on macOS and Linux, under its own `context_servers` key), Kiro (`~/.kiro/settings/mcp.json`), Jan (`%APPDATA%\Jan\data\mcp_config.json` on Windows, `Library/Application Support/Jan/data/mcp_config.json` on macOS, `.local/share/Jan/data/mcp_config.json` on Linux, with `$JAN_DATA_FOLDER` naming the folder itself, the `data_folder` Jan records in its own `settings.json` followed before the default, and `$XDG_DATA_HOME` moving the base on Linux), LM Studio (`~/.lmstudio/mcp.json`, or the home its `~/.lmstudio-home-pointer` names), AnythingLLM Desktop (`%APPDATA%\anythingllm-desktop\storage\plugins\anythingllm_mcp_servers.json` on Windows, `Library/Application Support/anythingllm-desktop/storage/plugins/anythingllm_mcp_servers.json` on macOS, `$XDG_CONFIG_HOME/anythingllm-desktop/storage/plugins/anythingllm_mcp_servers.json` or `~/.config/anythingllm-desktop/storage/plugins/anythingllm_mcp_servers.json` on Linux), and Chatbox (`%APPDATA%\xyz.chatboxapp.app\config.json` on Windows, `Library/Application Support/xyz.chatboxapp.app/config.json` on macOS, `$XDG_CONFIG_HOME/xyz.chatboxapp.app/config.json` or `~/.config/xyz.chatboxapp.app/config.json` on Linux, under `settings.mcp.servers` as an array element; on Windows, `--setup` defaults to `direct-node`, which Chatbox requires because it spawns the command without a shell). Pass `--direct-node` to force `process.execPath` (`node.exe` on Windows, `node` on macOS/Linux) as `command` with the absolute path to `src/run.mjs` prepended to `args` (the default on Windows when `src/run.mjs` is on disk), or `--no-direct-node` to opt out and write `mcp-code-mode`. Without `--agents` it only touches agents detected on this machine. Atomic write plus a timestamped backup, idempotent (`up-to-date` writes nothing), a `conflict` instead of an overwrite unless `--force`, refuses a file it cannot parse or that is a symbolic link, and refuses a command that does not resolve on `PATH`; when the command resolves only to a Windows batch wrapper (`mcp-code-mode.cmd`, which npm installs) it adds a `commandWarning` naming it and still writes the entry as asked, because an agent that spawns the command without a shell cannot start it. `opencode.jsonc` is reported as unsupported because rewriting it would drop its comments, so is a Zed `settings.json` that carries one, and so is Cherry Studio, which keeps its servers in `Data/cherrystudio.sqlite` rather than in a config file. `--doctor` reports the same state per agent. See [`docs/setup.md`](./docs/setup.md).
- `--install-skill <all|commandcode|antigravity|pig|muse|default|generic> [--dir <dir> | --skill-path <file>] [--force]`: explicitly install or update the packaged `SKILL.md` atomically in UTF-8 (no BOM) into the harness skill path (or the explicit destination). Pass `all` to install/refresh only detected harnesses (`commandcode`, `antigravity`, `pig`, `muse`) without creating orphan directories for uninstalled agents; pass an explicit target (or `default`/`generic` with `--dir <dir>` or `--skill-path <file>`) to install into a new location (`muse` also skips without creating orphan folders unless `~/workspace/custom-skills` exists or `--dir`/`--skill-path` is passed). Idempotent (`up-to-date` exits `0`); refuses to overwrite modified files without `--force` (`conflict`, exits `1`).
- `--serve-mcp`: run as a dual-era stdio MCP server (see [1-Minute Setup](#1-minute-setup-for-mcp-hosts---serve-mcp) and [MCP Server Mode Details](#mcp-server-mode---serve-mcp-details)); never reads a program from stdin.
- `--policy <default|readonly>`: host-owned tool execution policy (default `default`; incompatible with `--allow-destructive`, which exits `2`; library: `policy`). In `readonly` mode, **only** tools declaring `annotations.readOnlyHint: true` (and not `destructiveHint: true`) may run; every other tool call — including unannotated tools, direct `execTool`/`execJson`, and tools from an unreachable upstream catalog — fails before dispatch with `READONLY_POLICY_BLOCKED`, and `run_code` advertises `annotations.readOnlyHint: true, destructiveHint: false` in `tools/list` (pair with `--sandbox quickjs` for OS-level isolation).
- `--allow-destructive`: by default a tool whose upstream catalog declares `annotations.destructiveHint: true` is **rejected before dispatch** inside programs (CLI, `--serve-mcp`, `--http` and the library) with the stable code `DESTRUCTIVE_TOOL_BLOCKED` and an actionable message naming the tool — nothing reaches the upstream and no audit receipt is written. Invoke such a tool as a native MCP tool, or pass `--allow-destructive` (library: `allowDestructive: true`) to compose it in code. Host-owned, like `--redact` and the quotas: `run_code` arguments can never relax the policy (`schemaRunCode` keeps `additionalProperties: false`), so a model cannot disarm the gate itself. `list_tools` flags each destructive tool (`destructive: true`, `policy: blocked|allowed`) and `stats.policy` reports what happened in the run (`{ allowDestructive, destructiveCalls?, blocked? }`), absent when no destructive tool was attempted. The policy reads the upstream catalog once per run (the same `tools/list` the catalog uses), so a tool added after the listing is not flagged until the next run.
- `--call-trace-limit <n>`: rows kept in `stats.calls` (top-N slowest nested tool calls, default `20`; `0` disables `stats.calls`/`stats.callsSummary`). `stats.calls` reports `{ alias, tool, durationMs, bytesIn, bytesOut, spilled }` per completed call and `stats.callsSummary` carries the run aggregates (`total`, `limit`, `omitted`, `durationMs`, `bytesIn`, `bytesOut`, `spilled`), so long fan-outs stay bounded in the envelope; a negative or non-integer value is a usage error (`exit 2`) that reaches no upstream. `callsSummary.total` counts **completed** calls: a sub-call that throws or is aborted leaves no row, so it can be lower than `stats.toolCalls`. Host-owned, like `--redact` and the quotas: `run_code` arguments cannot set it (`schemaRunCode` keeps `additionalProperties: false`), and the server instructions say so. Library equivalent: `callTraceLimit`.
- `--allow-tools <csv>`: enforce a tool allowlist (exact names or `prefix*`) across CLI execution, `--list-tools`, and `--serve-mcp` (`tools/list`, `await listTools()`, `tools.*`, `tools.call()`, `tools.mcp.<alias>.call()`, `await callTool()`, and `tools.describe()`). Always quote CSV values in PowerShell (e.g. `--allow-tools "mcp.github.get_*,gh.searchPRs"`), where an unquoted comma splits the argument into an array. Passing `--allow-tools ""` denies every tool.
- `--deny-tools <csv>`: enforce a tool denylist (exact names, `prefix*`, `*suffix`, `*substr*`, or `*` wildcards) across CLI, `--list-tools`, `--serve-mcp`, `--http`, and `lib.mjs` (`denyTools`). Patterns without `.` (e.g. `read_item`, `search*`) also match the short tool name (segment after the last `.`), while namespaced patterns (e.g. `mcp.cache.read_item`) match only that namespace. Always overrides `--allow-tools`, hides denied tools from discovery (`list_tools`, `search_tools`, `describe_tool`, embedded catalog, `--list-tools`), and rejects direct calls before dispatch with `TOOL_DENIED`. Any MCP server 100% denied (e.g. `mcp.<alias>.*`) is never spawned. **Tools only:** `--deny-tools`/`--allow-tools` match MCP/bridge tool names (`tools.*`, `callTool`, `tools.call`); `execTool`/`execJson` command labels are not gated by them (use `--policy readonly` or `--sandbox quickjs` to restrict direct commands).
- `--deny-servers <csv>`: exclude entire MCP server aliases (equivalent to `--deny-tools "mcp.<alias>.*"`; library: `denyServers`). Validates each alias fail-closed (`validateMcpAlias`, rejecting metacharacters or reserved names with `exit 2`) and guarantees excluded servers are never spawned during discovery or execution — ideal when reusing an existing `mcp_config.json` that contains stateful servers (such as `chrome-devtools`).
- `--timeout-ms <n>`: hard timeout per execution in both CLI and `--serve-mcp` modes (default `120000`). Under `--sandbox none` the host stops a runaway program with `worker.terminate()`, so even a synchronous loop cannot keep the process alive. In CLI mode, expiration emits `{ ok: false, timedOut: true, error: { kind: "timeout", ... } }` and exits `124`.
- `--sandbox <none|quickjs>` / `CODEMODE_SANDBOX`: execution isolation mode (see [Sandbox Boundary](#sandbox-boundary)). Default `none` runs in host Node.js/Bun with full OS privileges (**NOT** a sandbox). `quickjs` is the recommended default for hosts that let the model write code without review: QuickJS-ng WASM, fail-closed (`SANDBOX_UNAVAILABLE`) when optional peers (`quickjs-emscripten-core`, `@jitl/quickjs-ng-wasmfile-release-sync`) are missing, runtime escapes fail with `SANDBOX_ESCAPE_BLOCKED`, host-enforced `--allow-tools`, a `worker_threads` watchdog, a reusable worker pool in `--serve-mcp`, and host CLI plugins disabled unless you pass `--allow-cli-plugins`. See [`docs/sandbox.md`](./docs/sandbox.md).
- `--sandbox-memory-mb <8..1024>` / `CODEMODE_SANDBOX_MEMORY_MB` (default `64`) and `--sandbox-stack-kb <64..8192>` / `CODEMODE_SANDBOX_STACK_KB` (default `512`): QuickJS heap and stack limits, used only with `--sandbox quickjs`.
- `--allow-cli-plugins`: explicitly opt in to host CLI plugins (`gh`, `engram`, `moli`, `obscura`) under `--sandbox quickjs`, where they are otherwise rejected fail-closed because they spawn host processes.
- `--spill-index`: in `--serve-mcp` mode, expose the optional `list_spills` MCP tool (newest-first index of the spill directory without reading bodies). It is gated: absent unless this flag is passed.
- `--max-tool-calls <n>` / `--max-upstream-bytes <n>` / `--max-inflight <n>` / `--subcall-timeout-ms <n>`: opt-in host-side per-run quotas in CLI and `--serve-mcp` modes (default off — nothing changes without them; lib config equivalents `maxToolCalls`, `maxUpstreamBytes`, `maxInflight`, `subcallTimeoutMs`, each a positive integer; not settable from `run_code` arguments). Exceeding a limit rejects that sub-call before dispatch (nothing reaches upstream) with a stable code (`QUOTA_TOOL_CALLS`, `QUOTA_UPSTREAM_BYTES`, `QUOTA_INFLIGHT`; `maxInflight` rejects immediately instead of queueing), while `--subcall-timeout-ms` aborts only that sub-call (`SUBCALL_TIMEOUT`) and the run stays alive. `maxUpstreamBytes` is measured on the host-received payload (MCP HTTP aborts mid-stream; stdio/CLI compare per complete response). Audit receipts keep `schemaVersion: 1` (pre-dispatch rejection: `denied`/`error`; bytes after a response: `allowed`/`error`; timeout: `allowed`/`timeout`), and a run with any quota configured adds an additive `quota` field to the envelope.
- `--catalog-limit <n>` / `CODEMODE_CATALOG_LIMIT`: max total character budget for `run_code`'s MCP description in `--serve-mcp` mode (default `6000`, range `0..1000000`), including its ~465-character base instructions and catalog header (small non-zero values below that still query upstreams and omit the catalog). Set `0` for pure lazy discovery (`list_tools`, `search_tools` and `describe_tool` always exposed, static ~1.9k-token `tools/list` schema, zero upstream spawns on `tools/list`). CLI overrides env; invalid values exit with code `2`.
- `--print-skill [default|pig|commandcode|antigravity|generic] [--slim]`: print the packaged `SKILL.md` (or the `pig`, `commandcode`, or `antigravity` variant; `generic` is an alias of `default`) to stdout and exit `0` — useful for onboarding after a global install without cloning the repo. `--slim` prints the `<400`-token condensed contract instead.
- `--print-hook <claude|codex|gemini> [--enforce [--enforce-mode <deny|rewrite>]]`: print an advisory-only `PreToolUse` hook JSON snippet by default (byte-for-byte unchanged for `claude`/`gemini`). Pass `--enforce` (for `claude` and `codex`) to install a conservative noisy-command gate invoking `mcp-code-mode --hook-eval <target>` (default mode: `deny`; `rewrite` only rewrites simple single commands and falls back to `deny` for compound shell expressions and `gh run view --log` / `--log-failed`, which routes to `gh-ci` since `gh-ci` does not accept `-- <cmd>`). Escape hatch: `CODEMODE_ENFORCE=0` (also accepts `off`, `false`, `no`). Native harness caps already exist (Claude Code saves to disk above ~25k tokens / 50k chars; Codex truncates at ~10k tokens); enforce filters by content *before* the cap (failing tests, diffs, rerun-failed, searchable redacted spill). **Limits:** narrow, conservative list of noisy commands; never intercepts all Bash; enforcement is deterministic only while the hook is active and healthy, with no absolute guarantee. Claude Code hooks fail open on error/timeout by default (use `onFailure: "block"` on Claude Code v2.1.295+ to fail closed). Codex stores hooks in `$CODEX_HOME/hooks.json`, `~/.codex/hooks.json`, or `.codex/hooks.json`; `ask` is unsupported (marks the hook failed and the tool continues), unmanaged hooks require hash-based trust review (editing the hook reopens review), and the public plugin directory does not support lifecycle hooks (manual install only). Installed does not mean active: run `mcp-code-mode --doctor` to execute a live probe against both `claude` and `codex`.
- `daemon start|stop|status|serve [--daemon-socket <path>] [--daemon-idle-ms <n>] [--json]`: optional local warm-start daemon over a Unix domain socket (POSIX) or a named pipe `\\.\pipe\mcp-code-mode-daemon-<hex>` (Windows), never TCP and never a new dependency. `start` spawns the server `detached` and returns only once the socket accepts connections (an already running daemon exits `2`; a stale socket left by a killed daemon is replaced; anything that is not a socket is refused untouched); `stop` asks for an orderly shutdown and waits for the socket to disappear (exit `1` if nothing was running); `status` prints one JSON line `{ ok, pid, startedAt, version, socket, jobs, queue, lastActivityAt, idleMs }` and exits `1` when no daemon answers (with `--json`, an `ok: false` envelope). `daemon status` and `daemon stop` exit `1` when no daemon answers; `--daemon` with no daemon listening and usage errors exit `2`. Path precedence: `--daemon-socket` > `CODEMODE_DAEMON_SOCKET` > `<tmpdir>/mcp-code-mode-daemon-<uid|user>/daemon.sock`. The socket directory is `0700` (a symlink or a group/world-accessible directory is refused), the socket `0600`, and every NDJSON request (1 MiB cap; its `env` object is capped at 128 KiB, `DAEMON_MAX_ENV_BYTES`, over which it answers `DAEMON_BAD_REQUEST` with nothing queued, and a connection that never finishes its request line is destroyed after 30 s) must present the 32-byte random token stored in `daemon.token` (`0600`) beside it, compared in constant time (`DAEMON_UNAUTHORIZED` otherwise). On Windows, named pipes are created with the default ACL restricted to the creating user and authorization is the `daemon.token` file (`0600` where the filesystem supports it), since POSIX `0700`/`0600` do not map literally to pipes; an explicit filesystem `--daemon-socket <path>` maps to a pipe and its token lives next to the requested path (with no path: `<tmpdir>/mcp-code-mode-daemon-<user>/`). Output is capped at 4 MiB per stream with `stdoutTruncated`/`stderrTruncated`. One job runs at a time in a FIFO queue of up to 16 waiting connections (`DAEMON_BUSY` beyond that), because the program executor swaps `process.stdout.write`/`process.exit` while a job runs. `--daemon-idle-ms` (default `300000`, `0` disables) exits after inactivity and removes the socket and token. `daemon --help` / `--help daemon` prints the topic.
- `--daemon <args...>`: forwards the same invocation (`argv`, `cwd`, `env`) to the running daemon and prints its stdout, stderr and exit code byte for byte instead of starting a new Node process; it never auto-starts a daemon (exit `2` naming `mcp-code-mode daemon start`). `daemon` (nested), `--serve-mcp`, `--http`, `hook-eval`, `print-hook`, `install-skill`, `init`, `setup`, `migrate`, stdin program modes (`-` / `--stdin`), and `--plugin-dir` / `CODEMODE_PLUGIN_DIR` / `MCP_CODE_MODE_PLUGIN_DIRS` are refused (`DAEMON_FORWARD_REJECTED`, exit `2`). If `MCP_CODE_MODE_PLUGIN_DIRS` (or `CODEMODE_PLUGIN_DIR`) is set in your global user/shell environment, `--daemon` fails closed with `DAEMON_FORWARD_REJECTED` until cleared for that invocation (or run without `--daemon`). Without `daemon` and without `--daemon`, nothing changes and no socket is read. Residual limitation: a forwarded job runs inside the daemon process, so a job that leaves pending timers, handles or sockets behind can affect later jobs, and a job that swallows every exception could also swallow the `process.exit` signal the daemon uses to end it; between jobs the daemon restores `env`, `argv`, `cwd`, `stdout`/`stderr` writers, `process.exit` and the umask, removes event listeners added by the job, and serializes jobs one at a time. See [`docs/cli-recipes.md`](./docs/cli-recipes.md).
- `--version` / `-v`, `--help` / `-h`, `--help-all`: print the version, compact usage text, or full flag/env reference to stdout and exit `0`.
- `CODEMODE_MAX_OUTPUT_CHARS` (`8000` CLI / `32000` `--serve-mcp`, minimum `200`), `CODEMODE_NO_SPILL` (`1` to disable all disk spills), `CODEMODE_INPROCESS` (`1` to run inline/file/library programs in-process instead of the killable worker thread), `CODEMODE_MAX_STDIN_BYTES` (`1048576`), `CODEMODE_SPILL_DIR` / `CODEMODE_OUT_DIR` (custom spill directory; overridden by `--spill-dir`; defaults to `%LOCALAPPDATA%\mcp-code-mode\spills\<cwdHash>` on Windows and `<tmpdir>/mcp-code-mode[-<uid>]/<cwdHash>` on POSIX), `CODEMODE_SPILL_MAX_FILES` (`50`, `0` = unlimited), `CODEMODE_SPILL_TTL_MS` (`604800000` / 7d, `0` = no expiry), `CODEMODE_SPILL_MIN_AGE_MS` (`900000` / 15m grace window for count-based pruning, bounded by `hardMaxFiles`), `CODEMODE_SPILL_SAVE_MAX_BYTES` (`8388608` / 8 MiB per `spill.save()` artifact), `CODEMODE_SPILL_SAVE_MAX_COUNT` (`20` `spill.save()` calls per run), `CODEMODE_CATALOG_TIMEOUT_MS` (`15000` ms — first-call cold-start timeout for hanging upstreams; in `--serve-mcp`, failed upstreams enter a `10 s` backoff responding in ~1 ms), `CODEMODE_QUIET` (`1` to suppress the per-run `[codemode] v... N chars` stderr summary line), `CODEMODE_MCP_VERBOSE` (`1`), `CODEMODE_SANDBOX` (`none` / `quickjs`), `CODEMODE_SANDBOX_MEMORY_MB` (`64`), `CODEMODE_SANDBOX_STACK_KB` (`512`), `CODEMODE_DAEMON_SOCKET` (default socket path for `daemon` and `--daemon`; overridden by `--daemon-socket`).

Unknown `--flags` are usage errors (`exit 2`), never treated as program paths. Every CLI program run isolates `stdout` and `process.exit()`, guaranteeing a valid JSON envelope on `stdout` (with `version`, `unavailable` whenever `await listTools()` observed failed/backoff upstreams during that run, and `spill.path` when truncated) and a deterministic exit code:

| Exit code | Meaning |
| :---: | :--- |
| `0` | Program succeeded (`ok: true`) or `--validate` passed (`valid: true`). |
| `1` | Program/runtime/syntax error (`ok: false` plus `error`). |
| `2` | Invalid CLI usage, `jsonArgs`, or config/registry init (nothing ran, no spill). |
| `3` | `process.exit()` was called inside the program and blocked (`error.kind === "process-exit"`). |
| `124` | Execution exceeded `--timeout-ms` (`timedOut: true`, `error.kind === "timeout"`). |

## FAQ

**Why not just run `node -e`?**  
For plain CLI commands, `node -e` is fine. What `node -e` cannot do out of the box is talk JSON-RPC 2.0 to stdio and Streamable HTTP/SSE MCP servers configured in `.mcp.json`, collapse 100+ upstream tools into `run_code` + `read_spill`, lazy-spawn and tear down process trees cleanly (including Windows `.cmd` shims), wire `AbortSignal` to `notifications/cancelled`, cache `readOnlyHint` calls (`--cache`), or cap stdout while spilling the full JSON for a follow-up `spill.read()` / `spill.grep()` pass.

**Why not write a normal checked-in script?**  
If you run the same workflow every week, a checked-in script is better. `mcp-code-mode` is for ad-hoc, one-shot batching during an agent session where you do not want to create throwaway `.mjs` files or re-implement MCP client boilerplate on every task.

## Agent Integration

Install the packaged skill in one command (atomic UTF-8 write without BOM, safe on macOS/Linux/Windows) and verify your setup or detect skill drift after upgrades with `--doctor`:

```bash
# 1. Install skill for your harness (idempotent; add --force to overwrite drift)
mcp-code-mode --install-skill all --force   # refresh commandcode, antigravity, and pig at once
mcp-code-mode --install-skill commandcode
mcp-code-mode --install-skill antigravity
mcp-code-mode --install-skill pig

# Or install the generic SKILL.md to a custom path (e.g. Claude Code):
mcp-code-mode --install-skill default --skill-path ~/.claude/skills/mcp-code-mode/SKILL.md

# 2. Check environment and detect skill drift (fast, read-only JSON)
mcp-code-mode --doctor
mcp-code-mode --doctor --mcp-config /path/to/upstreams.json
```

You can still print any skill verbatim with `mcp-code-mode --print-skill [default|commandcode|antigravity|pig|generic] [--slim]` (note on Windows PowerShell 5.1: avoid `>` / `Out-File -Encoding utf8`, which write UTF-16LE or BOM — prefer `--install-skill` instead). For one-line recipes in PowerShell, npm's `mcp-code-mode.ps1` shim consumes bare `--`: quote `'--'`, use `cmd /c mcp-code-mode ...`, or run `node src/run.mjs ...`.

## Security & Directories

[![Glama MCP Server](https://glama.ai/mcp/servers/sontoriyama/mcp-code-mode/badge)](https://glama.ai/mcp/servers/sontoriyama/mcp-code-mode)

- **Official MCP Registry:** `io.github.sontoriyama/mcp-code-mode` on [registry.modelcontextprotocol.io](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.sontoriyama/mcp-code-mode)
- **Directories:** [Glama](https://glama.ai/mcp/servers/sontoriyama/mcp-code-mode) · [MCPRush](https://mcprush.com/sontoriyama/mcp-code-mode)
- **Security & Sandbox:** [`SECURITY.md`](./SECURITY.md) · [`docs/sandbox.md`](./docs/sandbox.md)

## Credits

- **Code Mode lineage** — inspired by Cloudflare's Code Mode, Anthropic's Code Execution with MCP, the `run_code` design in dsh (deepseek-harness), and qwen-code's `exec`/CodeModeOnly. This is an independent implementation: it reuses their ideas, not their code.
- **Engram & gentle-ai** — optional `engram` CLI plugin ([Gentleman-Programming/engram](https://github.com/Gentleman-Programming/engram)) and workflow inspiration from [gentle-ai](https://github.com/Gentleman-Programming/gentle-ai). Thanks to Alan Buscaglia and the Gentleman Programming community.

## License

MIT © 2026 [sontoriyama](https://github.com/sontoriyama) — built while optimizing agent context for [VozFlow](https://vozflow.dev).
