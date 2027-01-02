---
name: mcp-code-mode-pig
skill_version: "29"
description: "Use on turn 1 whenever reading verbose CLI/MCP outputs, triaging noisy test/build/typecheck/lint/log runs (mcp-code-mode test -- <cmd>, build -- <cmd>, wrap --preset <p> -- <cmd>), mixing CLI + MCP, or needing host guardrails/spill.grep() on PiG. Use PiG's native codemode tool for local harness logic when enabled; keep local file edits native."
---

# Code mode on PiG

**First check whether `codemode` is available in your session tools.** In PiG 1.7, `codemode` is off by default (or may be disabled via `extensions: ["-builtin:codemode"]`), which also leaves stdio MCP servers with `codemode` exposure unreachable.
- **If `codemode` is NOT in your session tools:** fall back directly to `mcp-code-mode` (or `npx @sontoriyama/mcp-code-mode`) — including `--mcp-config ~/.pig/agent/mcp.json` for **stdio** MCP servers configured in PiG.
- **If `codemode` IS in your session tools:** use it. PiG runs JavaScript in QuickJS/WASM inside the `pig` process with no Node.js, no sidecar, and no `mcp-config`.

## Do this

1. **One script instead of N tool calls.** Everything the session can call is on `tools`:
   `tools.bash({ command })`, `tools.read({ path })`, `tools.edit({...})`,
   `tools.mcp__<server>__<tool>({...})` (double underscore).
2. **Fan out with `Promise.allSettled([...])`** (or a small bounded-concurrency helper when fanning out many `tools.bash` calls). Do it only for read-only calls; writes and anything with an external effect stay in their own visible tool call.

   ```js
   async function mapBounded(items, limit, fn) {
     const out = new Array(items.length);
     let next = 0;
     const worker = async () => {
       while (next < items.length) {
         const i = next++;
         try { out[i] = { ok: true, value: await fn(items[i], i) }; }
         // Serialize the message: a bare Error serializes to {} and the model sees no cause.
         catch (error) { out[i] = { ok: false, error: error?.message ?? String(error) }; }
       }
     };
     await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
     return out; // [{ ok, value } | { ok, error }] in the original order
   }
   ```

   Result order matches `items`; a rejected item comes back as `{ ok: false, error: "<message>" }`, so
   one failed read never discards the successes. Dropping the `try`/`catch` would reject the whole
   batch, and keeping the raw `Error` would hand the model an empty `{}`.

3. **Return a summary, never a payload.** Counts, statuses, short excerpts. The model sees the
   script's output, not the tool results. Never treat `null`/`UNKNOWN` fields as clean or false — report them as unverified.
4. **Cap the output** when it can be large, on the first line of the script:
   `// @options: {"max_output_tokens": 2000, "timeout_ms": 60000}`. The full text goes to a temp
   file whose path the result names; re-filter it later with `tools.read({ path })`.
5. **Find tools you were not given:** `searchTools(query)`, `describeTool(name)`, `ALL_TOOLS`.
   Do not guess names; a wrong member throws with close matches.
6. **Keep state between scripts** with `store(key, value)` / `load(key)` — IDs, cursors, summaries.
   Never store image data.
7. **Docs in the repo:** `pig docs path` → `codemode.md`.
8. **Exploration threshold (any harness):** if a turn needs 4+ searches/reads (`rg`, `grep`, file reads) or you are about to inspect files longer than 400 lines, do it in one extractor program that returns only signatures and relevant blocks (`< 4-6 KB`) instead of N separate calls: cap it with `// @options: {"max_output_tokens": 4000}` on native PiG, where the directive is honored (this runner reads `CODEMODE_MAX_OUTPUT_CHARS` and treats the directive as a comment), and page the rest with `tools.read({ path })` for native PiG's temp output or `read_spill` for this runner's MCP server. Targeted single-file reads (`<= 3`) and local file edits stay native; when the `codemode` tool is connected prefer it over spawning a shell (`run_command`, PowerShell) per call, otherwise run the same extractor through `mcp-code-mode -e`.

## Do not

- Do not install or invoke the Node runner (`mcp-code-mode` / `npx @sontoriyama/mcp-code-mode`) by habit.
  It exists for harnesses without native code mode.
- Do not use the script for 1–2 queries; a direct tool call is clearer and cheaper.
- Do not use it for writes, pushes, comments or deletes. The script is sandboxed, but `tools.bash`
  runs on the host with your privileges.
- Do not print raw JSON at volume; the point is to filter it here, not in the context window.

## The only cases where the Node runner is still right

Reach for `mcp-code-mode` (or `npx @sontoriyama/mcp-code-mode`) inside PiG when `codemode` is disabled in the session (off by default in PiG 1.7 or via `extensions: ["-builtin:codemode"]`, including bridging **stdio** MCP servers from `~/.pig/agent/mcp.json`), or when `codemode` is enabled and one of these applies:

**Structural (permanent):**
1. the program needs Node APIs (`fs`, `net`, `crypto`, `timers`, `node_modules`);
2. the same `.mjs` program must run unchanged across harnesses (Claude Code, Codex, Command Code, CI) — note that `.mjs` files are ESM modules and must export `export default async function run({ tools, args, mapBounded, execTool, execJson, spill, listTools, callTool, signal })` (top-level `return` is only valid in `-e` / `stdin` / `--body-file` mode).

**Version-dependent (verified against PiG 1.7.0):**
3. you need a declarative `--manifest` with typed validation instead of a shell command string;
4. the spill must live at a stable path inside the repo via `CODEMODE_OUT_DIR=.agent/out` (by default `mcp-code-mode` spills to `<tmpdir>/mcp-code-mode[-<uid>]/<cwdHash>/`);
5. you need `--list-tools` as a committed, diffable catalog;
6. you are triaging noisy test/build output (> 8 KB) or broad cross-file sweeps with `--compact --always-spill` to avoid `O(N²)` context bloat while keeping local file edits native;
7. a harness invokes the CLI repeatedly and wants to reuse one warm server process and loaded module graph: start `mcp-code-mode daemon start` once and prefix calls with `mcp-code-mode --daemon <args...>` (each invocation still starts a short-lived Node client and imports the CLI before forwarding; byte-identical output and exit code, per-endpoint token auth, opt-in; no stdin modes or `--plugin-dir`).

Full comparison and verification recipe: `docs/pig.md` in that repository.

Host limits & defaults (Node runner fallback): when the host sets quotas, a rejected sub-call throws `QUOTA_TOOL_CALLS`, `QUOTA_UPSTREAM_BYTES`, `QUOTA_INFLIGHT` or `SUBCALL_TIMEOUT` before dispatch — report the code and lower fan-out instead of retrying in a loop; error envelopes also mirror the literal remedy as top-level `next` (map: `src/error-next.mjs`). Tools declaring `destructiveHint: true` fail with `DESTRUCTIVE_TOOL_BLOCKED` unless `--allow-destructive` is set, spills scrub secrets by default (`--redact`), `--compact` emits minified single-line JSON stdout without verbose telemetry (disk spills stay canonical), and `--sandbox quickjs` escapes fail with `SANDBOX_ESCAPE_BLOCKED`.
