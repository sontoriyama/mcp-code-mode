# Using this with PiG (`pig`)

**Short version: when PiG's native `codemode` tool is enabled, use it instead of this runner.** PiG ships code mode natively — a `codemode` tool that runs JavaScript in QuickJS compiled to WebAssembly, inside the `pig` process, with no Node.js involved. Note that in PiG 1.7 `codemode` is **off by default** (or may be disabled with `extensions: ["-builtin:codemode"]`), which also leaves **stdio** MCP servers with `codemode` exposure unreachable; in that setup `mcp-code-mode` works as a drop-in CLI runner and stdio MCP bridge. This page documents both setups and the five cases where the runner still wins even with `codemode` enabled.

Measured against `pig` 1.7.0 on Windows 11 (Node 24.22.1 available).

## The native equivalent

```jsonc
// ~/.pig/agent/settings.json
{
  "defaultTools": ["+codemode"],
  "codemode": { "mode": "on", "inlineBudget": 3000 }
}
```

`+codemode` keeps the default `read`, `bash`, `edit`, `write` and adds the script tool (make sure `extensions` does not contain `"-builtin:codemode"`).
`tool_search` is deliberately left out: with no MCP servers configured it has nothing to
search, and PiG activates it by itself for a server with `deferred` exposure.

If `codemode` is **off** (the PiG 1.7 default, or disabled via `"-builtin:codemode"`), any MCP servers configured with `codemode` exposure in `~/.pig/agent/mcp.json` cannot be invoked natively. In that case `mcp-code-mode --mcp-config ~/.pig/agent/mcp.json -e '...'` bridges **stdio**, Streamable HTTP and legacy HTTP/SSE MCP entries in that file immediately (HTTP/SSE support arrived in v0.10.0; see the README).

Reference: `pig docs path` → `codemode.md`.

## API mapping

Same job, different runtime. The differences that bite when you port a script:

| This repo (Node) | PiG `codemode` |
| --- | --- |
| `mapBounded(items, n, fn)` + `{ signal }` | `Promise.allSettled([...])` — there is **no** `mapBounded` |
| `tools.mcp.github.get_issue(...)` | `tools.mcp__github__get_issue({...})` (double underscore) |
| `tools.gh.*`, `tools.engram.*` plugins | `tools.bash({ command })`, or an MCP server's tools |
| `execTool` / `execJson` / `execResult` (under `--sandbox quickjs`, omitted/blocked with `SANDBOX_ESCAPE_BLOCKED` unless `--allow-exec` is configured; `execResult` returns a monomorphic `{ ok, exitCode, signal, stdout, stderr, durationMs, truncated }` without throwing on non-zero exit; `mapBounded`'s callback `{ signal }` cancels in-flight calls) | `tools.bash({ command })` (host-privileged; no `--allow-exec` gate) |
| `--mcp-config .mcp.json` / `--mcp "alias=cmd"` | `mcp.json` managed by `pig` / `/mcp`; exposure `codemode` by default |
| `--list-tools [filter]` | `searchTools(q)`, `describeTool(name)`, `describeNamespace(ns)`, `ALL_TOOLS` |
| `--manifest tools.json` | no equivalent — see *Where the runner still wins* |
| `CODEMODE_MAX_OUTPUT_CHARS` (`8000` CLI / `32000` `--serve-mcp`; Antigravity entries default to `7500`) | `// @options: {"max_output_tokens": N}` (default 10000) |
| `spill.read(nameOrPath?: string)` / `spill.grep({ pattern, ... })` / `spill.search(query, { limit?, offset?, path?|name? })` on `<tmpdir>/mcp-code-mode[-<uid>]/<cwdHash>/` (or `CODEMODE_OUT_DIR`) — returns parsed JSON envelope, regex excerpts or BM25-ranked matches with offsets without re-running tools (vs. MCP `read_spill({ name?, path?, offset?, maxChars?, query?, mode?, rank?, maxMatches? })`: `mode: "grep"` default or `mode: "bm25"` / `rank: true` ranked, with `offset`/`maxChars` rejected in bm25 and `maxMatches` default 50, max 500) | the tool result names a temp file; `tools.read({ path })` it |
| `jsonArgs` argument | `args` is not a thing; inline the data in the script or `load(key)` it |
| (none) | `store(key, value)` / `load(key)` between calls |
| (none) | `models.classify()` / `models.generateImages()` |

An options line must be the **first line** of the script:

```js
// @options: {"max_output_tokens": 2000, "timeout_ms": 60000}
const [a, b] = await Promise.allSettled([
  tools.bash({ command: "gh pr view 1 --json state,title" }),
  tools.bash({ command: "gh issue view 2 --json state,labels" }),
]);
return [a, b].map((r) => (r.status === "fulfilled" ? r.value.output.trim().slice(0, 200) : r.reason.message));
```

The sandbox has no Node APIs, no file system of its own, no network and **no timers**. A script
reaches the outside world only through `tools.*` and `models`. The script is isolated; the tools
it calls are not — `tools.bash` runs on the host with your privileges. Keep reads inside the
script and external side effects in explicit tool calls, exactly as `SKILL.md` says.

Limits worth knowing: 256 MB per VM, at most two live VMs per `pig` process
(`PI_CODEMODE_MAX_WORKERS`), no nested `codemode` calls.

## Warm CLI daemon (`daemon` / `--daemon`)

When PiG falls back to calling `mcp-code-mode` repeatedly, you can run one opt-in local daemon
(`mcp-code-mode daemon start`) and prefix forwardable invocations with `mcp-code-mode --daemon <args...>`:

- **What it actually reuses:** each invocation still starts a short-lived Node client process and
  imports the CLI before forwarding; the daemon reuses the warm server process and loaded module
  graph over a Unix domain socket (POSIX) or named pipe (Windows), authenticated by a per-endpoint
  `daemon-<hash>.token` (`0600`).
- **Supported use case:** repeated forwardable CLI invocations (`digest`, `-e`, `--body-file`,
  `wrap`, `test`, `build`, etc.) with byte-identical stdout, stderr (explicit `utf8`/`base64`
  framing), and exit code, serialized FIFO (1 running, 16 queued).
- **Limitations:**
  - Not a replacement for PiG's native QuickJS `codemode` tool when enabled.
  - Stdin program modes (`-` / `--stdin`) and external host plugins (`--plugin-dir`,
    `CODEMODE_PLUGIN_DIR`, `MCP_CODE_MODE_PLUGIN_DIRS`) are refused fail-closed with
    `DAEMON_FORWARD_REJECTED` — run those directly without `--daemon`.
  - Shared process state: jobs execute inside one warm Node process, so leaked timers, handles,
    sockets, or module-level state can affect later jobs.
  - Windows ACL caveat: the daemon restricts the token file DACL to the current user via `icacls`
    (failing closed on error), which does not by itself protect pre-existing permissive directories
    or named pipes.

## One-line recipes

The runner's `test -- <cmd>` (`node --test`, `go test`, `pytest`, `cargo test`, `vitest`, `jest`, `playwright`, `bun test`), `build -- <cmd>`, `gh-prs [repo]`, `gh-ci [repo]`, `mcp-batch`, `wrap --preset <name|auto> -- <cmd>` (with streaming ANSI/OSC/CR/dedup/vendor-frame normalization before clipping) and
`migrate --absorb-mcps [--apply]` / `migrate --restore` (plus the offline `--estimate-cost <config>`) recipes (`docs/cli-recipes.md`) are subcommands of this Node runner, not of PiG's native `codemode`.
At the MCP/CLI envelope boundary, Playwright ARIA snapshots are projected by default only after the raw redacted payload has been spilled to disk (never under `--no-spill` or when the spill write fails); inside `run_code`, `tools.mcp.*` always returns the raw payload. Envelopes also carry additive `savings: { rawBytes, sentBytes, avoided }` (UTF-8 bytes, only when `avoided > 0`) and error envelopes add top-level `code`/`next` for known runner codes; remedies come from the single map in `src/error-next.mjs` (`ERROR_NEXT` / `errorNext`).
With `codemode` on, do the same triage in the script via `tools.bash` + a `// @options` output
budget; with `codemode` off, run the recipe through the fallback CLI.

## Verify it in one turn

```bash
pig -p 'Use the codemode tool ONCE: inside the script call tools.bash three times in
parallel (Promise.allSettled) with "node --version", "git --version" and "echo hello".
Return only {nodeVersion, gitVersion, echo}. Do not use any other tool.'
```

Observed on 2026-12-06, pig 1.7.0: **one** `codemode` call, and the model received only
`{"nodeVersion":"v24.22.1","gitVersion":"git version 2.51.0.windows.2","echo":"hello"}`. Same
three commands through this runner cost one `node` startup (~130 ms) plus a `cmd.exe` quoting
hazard on Windows.

Two traps the recipe deliberately avoids, both found the hard way:

- **Use version commands, not repository ones.** `git rev-parse --short HEAD` outside a git
  repository returns `fatal: Needed a single revision`, which lands in your summary as a value
  (`head: "fatal: ..."`) instead of failing the script — `tools.bash` resolves for non-zero exit
  codes too. Inside a repository, prefer `git -C <path> rev-parse` so the answer does not depend
  on the session's working directory.
- **Record only output you produced.** A doctored "observed" line, even for a cosmetic edit, is
  the one thing this page cannot afford.

## Before falling back: bounded concurrency in native QuickJS

PiG's `codemode` has no built-in `mapBounded` helper, so `Promise.all` over 50 `tools.bash` calls would spawn 50 processes at once. You do not need to pay a Node sidecar startup just for concurrency capping — drop this compact QuickJS-safe helper into the script:

```js
async function mapBounded(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const n = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: n }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}
```

## Where the runner still wins

Be specific, keep it short. Inside PiG, reach for `mcp-code-mode` (or `npx @sontoriyama/mcp-code-mode`) when `codemode` is disabled (default in PiG 1.7 or `-builtin:codemode`, including bridging **stdio** MCP servers from `~/.pig/agent/mcp.json`), or when `codemode` is enabled and one of these applies:

### Structural (permanent — outside QuickJS sandbox scope)

1. **The program needs Node APIs.** `fs`, `net`, `crypto`, `timers`, `process`, a local socket, a
   library from `node_modules`. `codemode` forbids all of it.
2. **One script shared across harnesses.** A `.mjs` program that Claude Code, Codex, Command Code,
   and CI run unchanged has value that an in-session script does not.

### Version-dependent (verified against PiG 1.7.0)

3. **You want declarative CLI manifests.** `--manifest` gives typed argument validation and
   `execFile` without a shell, which is what keeps flag injection and context blowups out. PiG's
   `codemode` has no manifest layer.
4. **You want searchable redacted cross-call `spill.read()` / `spill.grep()` on verbose CLI outputs and a stable repo-local path.** By default `mcp-code-mode` spills to
   `<tmpdir>/mcp-code-mode[-<uid>]/<cwdHash>/`, but setting `CODEMODE_OUT_DIR=.agent/out` gives you
   a predictable, `.gitignore`-able directory you own instead of PiG's generated temp files, and `spill.grep()` lets you regex-search oversized CLI outputs (`git`, `gh`, `docker`, `kubectl`) without re-running them.
5. **A stable tool catalog as an artifact.** `--list-tools` prints compacted JSON you can commit,
   diff, or use in CI. `codemode`'s discovery lives inside the session.

For everything else on PiG — N homogeneous read queries, fan-out with a concurrency cap, filtering
a payload before it reaches the model — the native tool is faster to start and has no quoting
layer.

## Pi / Gentle Shell recipe guard (`tool_call` extension)

`mcp-code-mode --setup --agents pi` (or `gentle-shell`) writes a self-contained extension to
`<home>/agent/extensions/mcp-code-mode-guard.js`. It subscribes to `tool_call`, rewrites noisy
`bash` commands to `mcp-code-mode test|build|wrap -- <cmd>` (mode `rewrite`, the default) or
blocks them with the exact command (mode `deny`, or any command the rules refuse to rewrite such
as compound shells and `gh run view --log`). Commands already wrapped, `--no-*` flags and
`CODEMODE_ENFORCE=0` are left alone. `--doctor` reports the installed guard per harness
(`guards`) and warns when one of the other harnesses that support shell hooks (Cursor) has none
configured; those configs are never written.

## PreToolUse enforcement hooks (`--print-hook` / `--enforce`)

`mcp-code-mode --print-hook <claude|codex|gemini>` prints a `PreToolUse` hook snippet. Without
`--enforce` it is advisory only (unchanged from earlier versions). `--enforce` is supported for
`claude` and `codex` only and installs a conservative gate that invokes
`mcp-code-mode --hook-eval <target>`; `--enforce-mode rewrite` rewrites only simple single
commands and falls back to `deny` for compound shell expressions (`&&`, `||`, `;`, `|`, `&`,
redirections, command substitution, newlines).

Scope and limits:

- Only a narrow, conservative list of noisy test, build, and log commands is classified; ordinary
  Bash commands are never intercepted.
- `CODEMODE_ENFORCE=0` (also `off`, `false`, `no`) disables the evaluator; `--doctor` reports such
  a hook as `bypassed` rather than `verified`.
- `--doctor` probes installed hooks live, but it never executes the executable named by
  workspace hook configuration: the probe validates the invocation shape and runs this package's
  own entrypoint. A `verified` probe means the evaluator works for that command shape, not that
  the harness has loaded, trusted, or activated the hook.
- Enforcement is deterministic only while the hook is active and healthy; it is not an absolute
  sandbox.

## Installing the skill variant

`SKILL.md` at the repository root is written for harnesses where this runner is the only code
mode. Feeding it to PiG would send the model down the wrong path, so the PiG variant ships
separately:

```bash
cp -r skills/pig ~/.agents/skills/mcp-code-mode-pig
# or: ~/.pig/agent/skills/mcp-code-mode-pig/SKILL.md
```

It says: use native `codemode`; fall back to `mcp-code-mode` only for the five cases
above. Check it loads with `pig --skill mcp-code-mode-pig -p 'say ok'`, or just look at the
skill list in a session.

## Guard-only repair (`--guards-only`)

To install or repair the Pi / Gentle Shell recipe-guard extension (`~/.pi/agent/extensions/mcp-code-mode-guard.js` and `~/.gentle-shell/agent/extensions/mcp-code-mode-guard.js`) without reading, creating, or modifying existing MCP entries (preserving custom `--mcp-config`, `--policy`, or `--sandbox` flags), run:

```bash
mcp-code-mode --setup --guards-only --agents pi --force
# or --agents gentle-shell (omit --force for fresh installs; existing files get a .bak-* backup)
```

## What a genuinely PiG-native variant would be

Not implemented, and probably not worth it now that `codemode` exists: a Go extension that
declares `gh` and `engram` as codemode **namespaces**, so a script calls `tools.gh.pr_status(...)`
instead of `tools.bash({ command: "gh pr view ... --json ..." })`. That is the only piece of this
runner PiG lacks, and it is a `durable.Extension` with a `ToolNamespace`, not a Node program.

Everything else here — the stdio MCP bridge, parallel fan-out (`Promise.allSettled`), the output
bounding, the spill — PiG already does in-process. Duplicating it as a Node sidecar would add a
process, a config file and a quoting layer to buy nothing.
