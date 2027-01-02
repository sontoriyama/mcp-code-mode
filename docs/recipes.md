# Host Recipes (`--serve-mcp`)

Copy-paste setups for connecting `@sontoriyama/mcp-code-mode` to popular MCP hosts so multiple upstream stdio MCP servers collapse into **`run_code`** + **`read_spill`** (and `list_tools`, `search_tools`, `describe_tool` only when the catalog overflows the ~6 KB embedded budget or with `--catalog-limit 0`).

> Looking for the six one-line CLI recipes (`test`, `build`, `gh-prs`, `gh-ci`, `mcp-batch`, `wrap`)? See [`docs/cli-recipes.md`](./cli-recipes.md).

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

In stateless `2026-07-28` mode, `server/discover` accepts calls with or without `params._meta`; the full modern envelope carries both `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities`. A **partial or foreign `_meta`** — the keys missing, or unrelated keys such as `progressToken` — is tolerated as a legacy request rather than rejected, because clients like Kilo and qwen-code attach one and a `-32602` there breaks them. Only an explicitly declared, unsupported modern `protocolVersion` returns `-32022`. Omitting `params._meta` entirely on `tools/list`, `tools/call` or `ping` without a prior legacy `initialize` handshake returns JSON-RPC error `-32602`:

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
- **Level A declarative JSON packs (`--pack <path>`):** load zero-code `wrapPresets`, `wrapAutoRules`, `guardRules`, and MCP payload `projections` validated against `schemas/pack.schema.json` (see `examples/packs/github-slim/pack.json`). Safe by default under `--sandbox quickjs` (CLI `manifest` entries inside packs are skipped unless `--allow-cli-plugins` is set).
- **Persistent config (`codemode.config.json`):** store user defaults in `~/.config/mcp-code-mode/codemode.config.json` (or pass `--config <path>` / `--no-config`). Repo-local `<cwd>/codemode.config.json` only accepts the safe allowlist (`packs`, `catalogLimit`, `compact`, `project`, `maxOutputChars`, `wrapPreset`) and rejects security-weakening keys with `CONFIG_REPO_HIJACK_BLOCKED` and manifest-bearing packs with `PACK_MANIFEST_FORBIDDEN`.

## Additive response fields (`envelope`, `savings`, `code`, `next`)

- **`savings`:** program/`run_code` envelopes (CLI, `--serve-mcp run_code`, `lib.runProgram`, both full and `--compact`) and `wrap` JSON payloads add `savings: { rawBytes, sentBytes, avoided }` — real UTF-8 byte integers computed by `src/savings.mjs` (`computeEnvelopeSavings`), where `rawBytes` is the upstream payload bytes (program) or captured raw output bytes for `wrap`, including `--diff`, `sentBytes` is the UTF-8 byte length of the delivered JSON payload including `savings`, and `avoided = rawBytes - sentBytes`. The field is emitted only when `avoided > 0`; it is omitted for truncated/bounded envelopes and `wrap` passthrough, and it does not alter `stats.context` or `stats.tokens` accounting (`stats.context` measures the base envelope before additive `savings`/`code`/`next`).
- **`envelope`:** every JSON response carries the additive marker `envelope: "json"` right after `ok` — program envelopes (full, `--compact`, truncated/bounded forms, `--serve-mcp run_code`, `lib.runProgram`) and every recipe payload (`test`, `build`, `wrap` summary/diff/gh, `gh-prs`, `gh-ci`, `mcp-batch`). With `--format json` (default `auto` is unchanged), `wrap` passthrough below `--threshold` is emitted as one JSON envelope `{ ok, envelope: "passthrough", passthrough: true, recipe: "wrap", command, exitCode, bytes, stdoutBytes, stderrBytes, stdout, stderr }` (no `savings`), and nothing raw is written to the wrapped streams; the wrapped exit code is preserved. `--format` is accepted only for programs and recipes (other modes exit `2`); `--help`, `--help-all` and `--version` take precedence and accept `--format` as an explicit no-op (exit `0`). The wrapper is emitted only when the serialized (JSON-escaped) envelope still fits `--threshold`; otherwise `wrap` falls through to its bounded JSON summary plus spill (`envelope: "json"`; the `passthrough` key is absent). `stdout`/`stderr` are redacted UTF-8 strings, `bytes = stdoutBytes + stderrBytes` are the raw captured byte counts, `redacted: <n>` appears when secrets were scrubbed, and `lossyUtf8: true` marks raw streams that were not valid UTF-8; the wrapper carries no `savings`.
- **`code` / `next`:** error JSON envelopes for known runner codes carry additive top-level `code` (mirroring `error.code`; timeouts use `TIMEOUT`) and `next` (the literal single-line remedy); unknown/non-code errors omit both. `SpillSecurityError` carries code `SPILL_OUTSIDE`. All remedies — including the prose in compact `hint` — derive from one map in `src/error-next.mjs` (`ERROR_NEXT` / `errorNext`), so `next` and docs never diverge.

> **Security note:** `--allow-tools` limits which registered MCP/CLI tools `run_code` can invoke, **not** the underlying OS or Node.js runtime (default `--sandbox none` is not a sandbox — local `fs` access and child processes still execute with your user privileges; for untrusted code use the opt-in `--sandbox quickjs`, see [`sandbox.md`](./sandbox.md)). Keep read/filter workflows in `run_code` and keep destructive writes in explicit tool calls.

