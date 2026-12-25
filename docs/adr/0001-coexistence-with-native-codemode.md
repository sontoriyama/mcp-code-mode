# ADR 0001: Coexistence with Native `codemode` Harnesses

- **Status:** Accepted
- **Date:** 2026-12-23
- **Scope:** Positioning, CLI/MCP contract, and harness integration

## Context

Several coding harnesses now ship native Code Mode execution (for example, `pi` / `pig` with `+codemode` and Command Code `cmdc` with built-in QuickJS `codemode`). Asking users of those harnesses to route *every* tool call through an extra `run_code` wrapper duplicates functionality, adds an extra IPC hop, and increases prompt surface area.

At the same time, many workflows still fall outside native MCP-only Code Mode:
- Homogeneous local CLI fan-outs (`gh`, `git`, `docker`, `kubectl`) with bounded stdout.
- Cross-run `readOnlyHint` caching and searchable disk spills (`spill.read()` / `spill.grep()`).
- Collapsing large upstream stdio/HTTP/SSE MCP catalogs into 2–5 static tools for hosts without native Code Mode.
- Portable `.mjs` batch scripts and CI/cron runs with zero runtime dependencies.

## Decision

1. **Do not duplicate `run_code` when the host already provides native Code Mode for MCP-only batches.** Recommend native `codemode` for pure in-process MCP fan-outs.
2. **Position `mcp-code-mode` as the complementary CLI + spill + cache + catalog-collapse layer:**
   - **CLI mode (`--compact` / `--preset read`):** batch verbose CLIs (`gh`, `git`, `engram`, `--manifest`), write searchable redacted `0600` spills to disk, and search them with `spill.grep()`.
   - **Gateway mode (`--serve-mcp`):** collapse large upstream MCP catalogs for hosts *without* native Code Mode or when a shared local HTTP/cache gateway is needed.
3. **Keep the output contract isolated:** `--serve-mcp` exposes 2–5 static tools (`run_code`, `read_spill`, plus `list_tools`, `search_tools`, and `describe_tool` when the catalog overflows or `--catalog-limit 0` is set) with canonical spill references so native harnesses can adopt CLI batching without changing their internal MCP tool loop.

## Consequences

- **Positive:** Clear, honest guidance for every harness; lower token overhead and zero redundant wrappers in `pi`/`cmdc`.
- **Negative:** Slightly narrower pitch on harnesses with native Code Mode (we win on CLI/spill/cache/portability rather than claiming to replace built-in runtimes).
- **Review trigger:** Revisit if major harnesses standardize a shared disk-spill and CLI-manifest protocol.
