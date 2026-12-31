# Feature Obsolescence Registry

Every non-trivial piece of `mcp-code-mode` exists because the model **alone** could not do
something reliably for the current cost, context budget, or safety boundary. This registry
keeps that justification visible and makes retirement a normal maintenance action, not an
afterthought (inspired by Anthropic's guidance to justify each scaffold by the model
limitation it compensates).

**Operational rule:** each row names the specific model limitation it offsets today, the
command that re-tests whether that limitation still exists, and when it was last reviewed.
If a piece completes **two consecutive reviews without a reproduced case that justifies it,
propose removing it in a separate PR** (with the registry row deleted in that same PR). Do
not keep a feature only because a doc, flag, or test already exists; existing code is not
evidence that the scaffold is still needed.

| Piece | Model limitation it compensates today | How to re-test it | Last reviewed |
| :--- | :--- | :--- | :--- |
| **`--catalog-limit 0` (deferred catalog)** | Models cannot hold large MCP tool catalogs in context without paying schema tokens every turn or drifting on overloaded tool lists. Collapsing to 5 static tools removes the per-turn schema tax and keeps the prompt cache stable. | `node bench/benchmark.mjs` (scenarios 1a/1c/1e: 42/120-tool catalogs vs the ~15 real / ~35 synthetic break-even), `node scripts/demo-45s.mjs` (offline beats including the deferred catalog), a `tools/list` JSON-RPC request against `mcp-code-mode --serve-mcp --catalog-limit 0`, and `test/round14-escalon0-bench-e2e.test.mjs` | 2026-12-28 (v2.34.0) |
| **`read_spill` grep/BM25 (`spill.search`)** | Models cannot reliably recall exact lines, offsets, or the one relevant hit inside a 40–60 KB spilled payload that was deliberately kept out of context; re-running tools to find it wastes turns and tokens. | `node --test test/round11g-spill-search.test.mjs test/round11k-read-spill-bm25.test.mjs test/round11g-spill-search-cli.test.mjs`; `npm run bench:search`; `node bench/benchmark.mjs` (star case 7c) | 2026-12-28 (v2.34.0) |
| **`--sandbox quickjs`** | Models write plausible JS against tools from untrusted content (prompt injection) and cannot be trusted to stay inside an allowlist in a host Node process; a capability boundary must be host-enforced and fail-closed. | `node --test test/sandbox-quickjs.test.mjs`; `mcp-code-mode --doctor` (peer availability); `docs/sandbox.md` boundary checks | 2026-12-28 (v2.34.0) |
| **`[redacted]` redaction** | Models copy credentials from tool output into context/spills without realizing they are secrets, and cannot be relied on to withhold or mask them; redaction must run host-side before serialization, projection, and spill writes. | `node --test test/redact.test.mjs test/redaction-r2.test.mjs test/round14-escalon0-aria-projector.test.mjs`; `docs/security-threat-model.md` §2 limits | 2026-12-28 (v2.34.0) |
| **`wrap` streaming normalizer (`src/wrap-normalize.mjs`)** | Models burn context on ANSI escapes, carriage-return progress bars, repeated lines, and repetitive vendor stack frames instead of the root error; raw clipping alone preserves noise and hides signal. | `node --test test/round14-escalon0-wrap-normalize.test.mjs test/round7-wrap.test.mjs test/round14-escalon0-bench-e2e.test.mjs`; `node bench/benchmark.mjs` (star case 7b/7d) | 2026-12-28 (v2.34.0) |
| **ARIA/Playwright projector (`src/project.mjs`)** | Models over-attend to static ARIA branches (navigation chrome, prose, decorative text) and miss interactive refs, states, and errors in large snapshots. Projection folds static branches only at the LLM boundary: `tools.mcp.*` inside `run_code` still returns the raw redacted payload, spills keep the raw redacted snapshot, and `--cache` never stores the projected view. | `node --test test/round14-escalon0-aria-projector.test.mjs`; `node bench/benchmark.mjs`; `node scripts/demo-45s.mjs` (live ARIA beat) | 2026-12-28 (v2.34.0) |
| **Read-only call cache (`--cache`)** | Repeating the same read-only MCP lookup wastes a model turn, an upstream call, and latency; the model cannot know a call is safely replayable from annotations on its own. | `node --test test/cache.test.mjs test/round14-escalon0-aria-projector.test.mjs`; `node bench/benchmark.mjs` (warm fan-out latency / cache hits) | 2026-12-28 (v2.34.0) |
| **`destructiveHint` block + `--policy readonly`** | Models cannot be trusted to avoid state-changing tools just because a prompt says "read only", nor to parse upstream `annotations` correctly; the host must fail closed before dispatch. | `node --test test/destructive-policy.test.mjs test/round14-escalon0-bench-e2e.test.mjs`; `node scripts/demo-45s.mjs` (exact `DESTRUCTIVE_TOOL_BLOCKED` message) | 2026-12-28 (v2.34.0) |
| **`--audit-log` HMAC receipts** | Models cannot produce a trustworthy, tamper-evident record of which tool calls happened, what was denied, or whether a log was modified; audit evidence must be host-generated and verifiable offline. | `node --test test/v190-audit.test.mjs`; `mcp-code-mode verify-audit <file>`; `docs/security-threat-model.md` | 2026-12-28 (v2.34.0) |
| **Compliance profiles (`src/compliance.mjs`)** | Teams and CI pipelines cannot rely on prompts or ad-hoc flag lists to keep QuickJS isolation, `readonly` policy, redaction, budgets, and verifiable HMAC auditing intact; profiles enforce a monotonic floor that rejects weakening attempts and checks budgets offline. | `node --test test/round25-escalon4-compliance.test.mjs test/round25-escalon4-ci-templates.test.mjs`; `mcp-code-mode --print-profile`; `docs/compliance-and-ci.md` | 2026-12-31 (v2.39.0) |
| **`--compact` envelope** | Models re-pay verbose envelope telemetry on every turn and cannot reliably ignore metadata they did not ask for; compact output keeps the same result/spill/error contract while dropping redundant fields. | `node --test test/compact.test.mjs test/round11e-stats-cli.test.mjs`; `node bench/benchmark.mjs` (star case 7b); `schemas/compact-envelope.schema.json` | 2026-12-28 (v2.34.0) |

## How to re-review the registry

Run this review once per release (or at least every two releases) and again whenever a model
or harness upgrade changes the cost/context/safety picture:

1. **Re-run the evidence, not the prose.** For every row, run the listed test/bench command
   and record the observed result. `npm run bench`, `npm run bench:search`,
   `npm run skills:check`, and `npm run pack:check` are the fast repository-wide checks.
2. **Look for a reproduced justification.** Ask whether there is a current failure case
   (test, benchmark row, or concrete incident) that the model alone would get wrong today.
   Green tests prove the guard works; they do **not** prove the model still needs it.
3. **Mark the review date.** Update `Last reviewed` only after running the row's command.
4. **Retire on two misses.** If two consecutive reviews find no case justifying a piece,
   open a separate PR that removes the implementation, its tests/flags/docs, and its row,
   and note the evidence in the PR description. Do not bundle retirement with a feature
   change, and do not keep a piece merely because removing it is inconvenient.
5. **Keep the boundary honest.** A piece that moved from "model limitation" to "safety
   boundary" (redaction, sandbox, audit, destructive policy) still needs adversarial test
   evidence; do not retire a safety boundary solely because a smarter model seems to behave.
