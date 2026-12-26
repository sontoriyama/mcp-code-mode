# Host Recipes (`--serve-mcp`)

Copy-paste setups for connecting `@sontoriyama/mcp-code-mode` to popular MCP hosts so multiple upstream stdio MCP servers collapse into **`run_code`** + **`read_spill`** (and `list_tools`, `search_tools`, `describe_tool` only when the catalog overflows the ~6 KB embedded budget or with `--catalog-limit 0`).

> **Install once globally (recommended):**
> ```bash
> npm install -g @sontoriyama/mcp-code-mode
> ```
> Global installation avoids `npx` download latency or npm `min-release-age` blocks inside MCP hosts. On Windows the installed `mcp-code-mode` is a `.cmd` shim, so use `entrypoint.directCommand` from `--doctor` when startup matters. Cold-start figures for the reference machine, with the raw runs, are in [`bench/results/benchmark-2026-12-12.md`](../bench/results/benchmark-2026-12-12.md). If you prefer zero-install `npx`, replace `"command": "mcp-code-mode"` with `"command": "npx"` and prepend `"-y", "@sontoriyama/mcp-code-mode"` to `"args"`.

## 0. Create your upstream MCP file

Move the stdio MCP servers you want to batch into a dedicated file (for example `~/.config/mcp-code-mode/upstreams.json` or `./upstreams.json` — see [`examples/upstreams.example.json`](../examples/upstreams.example.json)):

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/absolute/path/to/allowed-dir"]
    },
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"]
    }
  }
}
```

- **Use absolute paths** for filesystem roots (like `/absolute/path/to/allowed-dir`), never `"."` in global configs — GUI hosts such as Claude Desktop often spawn MCP servers with `cwd` set to `/` (macOS) or the app binary folder (Windows).
- **Environment variables:** upstream servers inherit `process.env` automatically (e.g. an exported `GITHUB_PERSONAL_ACCESS_TOKEN`). Only add an `"env": { ... }` map when you want to set literal values explicitly — `mcp-code-mode` does not expand `${VAR}` template syntax inside JSON.
- **Any stdio MCP server works:** `@modelcontextprotocol/server-github` above is illustrative (you can swap in GitHub's official `github-mcp-server`, Postgres, Linear, or any other stdio MCP server).
- **Do not declare the same upstream twice** (once in your host config *and* once inside `upstreams.json`), or you will duplicate its tools, prompt tokens, and spawned processes.

---

## 1. Cursor (`.cursor/mcp.json` or `~/.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "codemode": {
      "command": "mcp-code-mode",
      "args": [
        "--serve-mcp",
        "--mcp-config", "/absolute/path/to/upstreams.json"
      ]
    }
  }
}
```

## 2. Claude Desktop (`claude_desktop_config.json`)

- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "codemode": {
      "command": "mcp-code-mode",
      "args": [
        "--serve-mcp",
        "--mcp-config", "/absolute/path/to/upstreams.json"
      ]
    }
  }
}
```

### Windows GUI host note (`.cmd` shims)

On Windows, `npm install -g @sontoriyama/mcp-code-mode` installs a `mcp-code-mode.cmd` shim. Some GUI hosts (such as Claude Desktop or Electron/Rust builds spawning with `shell: false`) may fail with `ENOENT` or `EINVAL` on `"command": "mcp-code-mode"`. If that happens, wrap it with `cmd /c` (use forward slashes and avoid spaces in paths, as `cmd.exe` quoting breaks on paths containing spaces):

```json
{
  "mcpServers": {
    "codemode": {
      "command": "cmd",
      "args": [
        "/c", "mcp-code-mode",
        "--serve-mcp",
        "--mcp-config", "C:/Users/you/.config/mcp-code-mode/upstreams.json"
      ]
    }
  }
}
```

If your Windows path contains spaces (for example `C:/Users/First Last/...`) or you use a custom npm prefix (like `.npm-global`, `nvm-windows`, or `volta`), bypass `cmd.exe` completely by invoking `node` directly against the global entrypoint. Do **not** guess `AppData/Roaming/npm` — run `mcp-code-mode --doctor` and copy the exact path from `entrypoint.directCommand` (or run `npm root -g`):

```json
{
  "mcpServers": {
    "codemode": {
      "command": "node",
      "args": [
        "C:/Users/First Last/AppData/Roaming/npm/node_modules/@sontoriyama/mcp-code-mode/src/run.mjs",
        "--serve-mcp",
        "--mcp-config", "C:/Users/First Last/.config/mcp-code-mode/upstreams.json"
      ]
    }
  }
}
```

*Troubleshooting Windows high-concurrency bursts:* if heavy parallel process spawning hits transient OS `0xC0000142` (`DLL_INIT_FAILED`) or `spawn UNKNOWN` errors, lower `mapBounded` concurrency (e.g. `2`–`4`) or invoke `node .../src/run.mjs` directly to skip `.cmd` shim overhead.

## 3. Claude Code (`claude mcp add` or project `.mcp.json`)

> **Note for Claude Code `>= v2.1.323`:** Claude Code's experimental native Code Mode (`CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1`) trims tool *output*, not the upstream tool *catalog*. Use `--catalog-limit 0` below when your goal is collapsing a large upstream MCP catalog into 5 static tools (~1,900 tokens, ~1.9k).

One-liner via CLI:

```bash
claude mcp add codemode -- mcp-code-mode --serve-mcp --catalog-limit 0 --mcp-config /absolute/path/to/upstreams.json
```

Or checked into project `.mcp.json`:

```json
{
  "mcpServers": {
    "codemode": {
      "command": "mcp-code-mode",
      "args": [
        "--serve-mcp",
        "--catalog-limit", "0",
        "--mcp-config", "./upstreams.json"
      ]
    }
  }
}
```

## 4. Windsurf (`~/.codeium/windsurf/mcp_config.json`)

```json
{
  "mcpServers": {
    "codemode": {
      "command": "mcp-code-mode",
      "args": [
        "--serve-mcp",
        "--mcp-config", "/absolute/path/to/upstreams.json"
      ]
    }
  }
}
```

## 5. Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.codemode]
command = "mcp-code-mode"
args = ["--serve-mcp", "--mcp-config", "/absolute/path/to/upstreams.json"]
```

## 6. Antigravity (CLI skill, `~/.gemini/skills/mcp-code-mode/SKILL.md`)

Antigravity already provides fast parallel native tools for local files, so the recommended setup is installing the dedicated CLI skill for batched `gh` / `engram` / external CLI or stdio MCP reads without duplicating built-in MCPs:

```bash
mkdir -p ~/.gemini/skills/mcp-code-mode
mcp-code-mode --print-skill antigravity > ~/.gemini/skills/mcp-code-mode/SKILL.md
```

On Windows, avoid `>` (UTF-16LE) and `Out-File -Encoding utf8` (UTF-8 BOM) in PowerShell 5.1 — write UTF-8 without BOM instead:

```powershell
New-Item -ItemType Directory -Force "$HOME/.gemini/skills/mcp-code-mode" | Out-Null
# PowerShell 7+:
mcp-code-mode --print-skill antigravity | Out-File -Encoding utf8NoBOM "$HOME/.gemini/skills/mcp-code-mode/SKILL.md"
# Windows PowerShell 5.1:
cmd /c "mcp-code-mode --print-skill antigravity > %USERPROFILE%\.gemini\skills\mcp-code-mode\SKILL.md"
```

---

## Custom MCP clients (stateless `2026-07-28` `_meta` requirement)

`--serve-mcp` is dual-era: it supports both legacy stateful handshakes (`initialize` with `2025-11-25` or `2024-11-05`) and the stateless `2026-07-28` protocol (`server/discover`).

In stateless `2026-07-28` mode, `server/discover` accepts calls with or without `params._meta` (if supplied, `_meta` is validated normally); **every** subsequent request (`tools/list`, `tools/call`, `ping`, etc.) must include `params._meta` with both `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities`. Omitting `params._meta` on those requests without a prior legacy `initialize` handshake returns JSON-RPC error `-32602`:

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/list",
  "params": {
    "_meta": {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {}
    }
  }
}
```

If your client does not attach per-request `_meta`, use the standard legacy `initialize` + `notifications/initialized` handshake instead.

No `initialize` is needed on the stateless path: `tools/list` answers with `_meta` alone, over stdio or over HTTP (`POST /mcp` with the `MCP-Protocol-Version: 2026-07-28` header, no `Mcp-Session-Id` — no session is minted). Each tool we own declares an `outputSchema` (JSON Schema 2020-12) and every `tools/call` result carries `structuredContent` next to the serialized `TextContent` (the same value: `JSON.parse` of that text, except a run text cut mid-envelope, where it is `{ ok, text }`); a legacy `initialize` client sees the same tool definitions and the same structured results.

---

## Optional hardening flags

- **Allowlist specific upstream tools:** add `"--allow-tools", "mcp.github.get_*,mcp.github.list_*,mcp.filesystem.read_*"` to `"args"` to filter `tools/list`, `listTools()`, and runtime execution. Because `--allow-tools` is a **strict allowlist**, include every upstream prefix you want to keep reachable (omitting `mcp.filesystem.*` hides it completely).
- **Pure lazy catalog discovery (`--catalog-limit 0`):** add `"--catalog-limit", "0"` (or set `CODEMODE_CATALOG_LIMIT=0`) to keep `tools/list` at a constant ~1,900 tokens (~1.9k, 7.4 KB) for the 5 static tools with zero upstream spawns during handshake — cuts schema tokens starting at ~15+ real / ~34+ synthetic upstream tools and keeps the schema invariant for prompt caching.
- **Adjust per-call timeout:** add `"--timeout-ms", "60000"` (default is `120000`).
- **Keep small spills on disk:** add `"--always-spill"` if you want `spill.path` in the JSON envelope and MCP `read_spill({ name?, path?, offset?, maxChars? })` or CLI `spill.read(nameOrPath?: string)` available even for non-truncated runs.

> **Security note:** `--allow-tools` limits which registered MCP/CLI tools `run_code` can invoke, **not** the underlying OS or Node.js runtime (default `--sandbox none` is not a sandbox — local `fs` access and child processes still execute with your user privileges; for untrusted code use the opt-in `--sandbox quickjs`, see [`sandbox.md`](./sandbox.md)). Keep read/filter workflows in `run_code` and keep destructive writes in explicit tool calls.

---

## One-line CLI recipes

Six positional subcommands cover the daily jobs without writing a program: `test`, `build`,
`gh-prs`, `gh-ci`, `mcp-batch` and `wrap`. Each one prints a small JSON summary on stdout
(for `wrap`, only when the output exceeds `--threshold`), writes the
complete (redacted) output to the spill directory, and honours `--audit-log`, `--spill-dir`,
`--redact` / `--redact-pattern` exactly like a normal program run. Every recipe has its own
`--help` and accepts `--max-items <n>` to bound the printed list.

### `test -- <cmd>`

Runs a test command and prints only the failures, the counts and the spill path. The exit code of
the command is preserved.

```bash
mcp-code-mode test -- npm test
mcp-code-mode test --max-items 5 -- go test ./...
```

```json
{"ok":false,"recipe":"test","command":"npm test","exitCode":1,
 "counts":{"lines":6,"failures":1,"passed":2,"failed":1,"total":3},
 "failures":["not ok 2 - adds"],"omitted":0,
 "spill":{"path":".../save-test-2026-12-26T03-05-27-509Z-9840-5156a721.json","bytes":61}}
```

The rest of the output stays in the spill file: `spill.grep({ pattern: 'Error', path })` finds any
line later without re-running the suite.

### `build -- <cmd>`

Runs a build and keeps only the error and warning lines, plus the counts and the spill path.

```bash
mcp-code-mode build -- npm run build
```

### `gh-prs [repo]`

Lists open pull requests with number, title, checks, review decision and last activity. The
repository defaults to the current directory.

```bash
mcp-code-mode gh-prs meta/astryx
```

Measured on the 60-row fixture in `test/round6-recetas.test.mjs`: 13,336 bytes of raw
`gh pr list --json` down to 833 bytes of summary with `--max-items 5` (352 bytes with the default
2-row preview used by the test); the full listing stays in the spill.

### `gh-ci [repo]`

Lists the most recent workflow runs with their status, plus the failed job names of every failing
run.

```bash
mcp-code-mode gh-ci meta/astryx
```

### `mcp-batch <server> <tool> <args.jsonl>`

Calls one MCP tool once per JSON line of `args.jsonl` (four calls in flight at a time) and prints
ok/error counts, a bounded preview and the spill path holding every response.

```bash
cat > queries.jsonl <<'JSON'
{"query":"mcp code mode"}
{"query":"spill grep"}
JSON
mcp-code-mode mcp-batch engram search queries.jsonl --mcp-config .mcp.json
```

Exit code is `0` only when every call succeeded.

### `wrap -- <cmd>`

Runs any command and passes stdout/stderr through directly when combined output is at or below
`--threshold` (default `8192` bytes), redacting secrets unless `--redact=off` is passed (pass
`--redact=off` when byte-for-byte identity is required; passthrough then writes the original
captured bytes, including non-UTF-8 output). Above the threshold, writes the captured redacted
output to the spill file and prints a compact JSON summary with `head`, `tail`, line count, matching
lines for `--grep` (case-insensitive, default `error|fail|warn`), and the spill path. The command's
exit code is preserved in both cases.

Spill limits: each stream is captured up to 8 MiB (`RECIPE_MAX_OUTPUT_BYTES`), so when a stream is
capped the spill holds only the captured part and the summary sets `outputTruncated: true`. The
spill writer refuses payloads over 8 MiB (`CODEMODE_SPILL_SAVE_MAX_BYTES`): two streams that each
fit the capture cap can combine over that limit, in which case the spill write fails, `spill.path`
is `null` and the payload carries `spillDegraded: true` (the command still exits with its own code).
With `--timeout-ms`, a child that ignores `SIGTERM` is force-killed after a 2 s grace period
(`ABORT_KILL_GRACE_MS`) so the deadline bounds the whole shutdown.

```bash
# Small output -> direct passthrough (no JSON wrapper, no spill file; secrets redacted unless --redact=off)
mcp-code-mode wrap -- git status -sb

# Large output -> JSON summary + spill path
mcp-code-mode wrap -- npm test
mcp-code-mode wrap --threshold 4096 --grep "timeout|retry" -- node script.mjs
```

```json
{"ok":true,"recipe":"wrap","command":"node script.mjs","exitCode":0,
 "thresholdBytes":8192,"bytes":12480,"counts":{"lines":200,"matches":2},
 "head":["..."],"tail":["..."],
 "matches":["ERROR: something broke at step 80","WARN: deprecated flag at step 120"],
 "omittedMatches":0,
 "spill":{"path":".../save-wrap-2026-12-26T05-20-00-000Z-1234-abcd1234.json","bytes":12480}}
```

Follow up on any line in the saved file without re-running the command:

```bash
mcp-code-mode -e "return spill.grep({ path: args.path, pattern: 'NEEDLE_MIDDLE_42' });" '{"path":"<spill.path>"}'
```

### Guardrails shared by every recipe

- **No shell:** the command is spawned with `shell: false` and the argument vector is passed verbatim, so nothing is interpolated by a shell.
- **Signals never look like a pass:** when the command is terminated by a signal (`code === null`), the recipe reports `exitCode: 1` (and `signal` when the platform names it), never `ok: true`.
- **Bounded capture:** each stream is capped at 8 MiB (`RECIPE_MAX_OUTPUT_BYTES`); past that the captured text stops with an explicit marker and the payload carries `outputTruncated: true`.
- **Bounded batch:** `mcp-batch` accepts at most 500 JSON lines (`RECIPE_MAX_BATCH_LINES`) and 2 MiB of JSONL (`RECIPE_MAX_BATCH_BYTES`, checked before the file is read); an invalid JSON line is reported as that line's error instead of aborting the batch, and circular/BigInt tool results go through the shared serializer.
- **Host interruption is forwarded:** `SIGINT`/`SIGTERM` received by the CLI are forwarded to the child, so no orphan process keeps descriptors open. After an abort, a child that traps `SIGTERM` is escalated to `SIGKILL` after a 2 s grace period on POSIX (`taskkill /F` already forces it on Windows).
- **Spill failures are visible:** when the spill file cannot be written the payload carries `spillDegraded: true` and stderr explains why; the summary is still printed and the command exit code still wins.
- **Redaction before disk:** the summary excerpts and the spill text are both scrubbed by `redactText` over the complete combined output before anything is written or split into lines, so a secret in a failing test or a tool response (including multiline quoted values and PEM blocks) never reaches the spill file or the summary.
- **Reproducible size figure:** the 60-PR reduction quoted above is produced by the fixed fixture in `test/round6-recetas.test.mjs` (`gh-prs keeps one compact row per PR and spills the raw listing`), which asserts the summary stays over 95% smaller than the raw `gh` JSON.
