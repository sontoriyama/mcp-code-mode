# `--setup`: install the MCP entry into your agents

An agent can only use this server if its own configuration says so. `--setup` writes that entry for
you, in the file each agent already reads, without touching anything else.

```bash
mcp-code-mode --setup --dry-run          # what would change, on this machine, writing nothing
mcp-code-mode --setup                    # every agent detected here
mcp-code-mode --setup --agents claude,pi # only these
mcp-code-mode --setup --agents all       # every supported agent, creating files when absent
```

The entry it writes is always the same:

```json
{ "command": "mcp-code-mode", "args": ["--serve-mcp"] }
```

For TOML-config agents (Codex) the same entry becomes a table:

```toml
[mcp_servers.codemode]
command = "mcp-code-mode"
args = ["--serve-mcp"]
```

VS Code writes the transport inside every stdio entry it creates, so there the entry gains one field:

```json
{ "type": "stdio", "command": "mcp-code-mode", "args": ["--serve-mcp"] }
```

## Supported agents

| `--agents` | Agent | File | Form |
| --- | --- | --- | --- |
| `claude` | Claude Code | `~/.claude.json` (`mcpServers`) | JSON |
| `codex` | Codex CLI | `~/.codex/config.toml` (`[mcp_servers.codemode]`) | TOML |
| `cursor` | Cursor | `~/.cursor/mcp.json` (`mcpServers`) | JSON |
| `gemini` | Gemini CLI / Antigravity | `~/.gemini/settings.json` (`mcpServers`) | JSON |
| `pi` | Pi | `~/.pi/agent/mcp.json` (`mcpServers`) | JSON |
| `vscode` | VS Code | `%APPDATA%\Code\User\mcp.json`, or `~/Library/Application Support/Code/User/mcp.json` (macOS) / `~/.config/Code/User/mcp.json` (Linux), key `servers` | JSON |
| `windsurf` | Windsurf | `~/.codeium/windsurf/mcp_config.json` (`mcpServers`) | JSON |
| `roo-code` | Roo Code | `%APPDATA%\Code\User\globalStorage\rooveterinaryinc.roo-cline\settings\mcp_settings.json` (`mcpServers`; `Library/Application Support` / `.config` on macOS and Linux) | JSON |
| `cline` | Cline | `…\globalStorage\saoudrizwan.claude-dev\settings\cline_mcp_settings.json` (`mcpServers`) | JSON |
| `kilo-code` | Kilo Code (extension and CLI) | `~/.config/kilo/kilo.jsonc`, or the `kilo.json` you already have (`mcp`) | JSON, `unsupported` if it holds comments |
| `zed` | Zed | `%APPDATA%\Zed\settings.json`, or `~/.config/zed/settings.json` (macOS and Linux), key `context_servers` | JSON, `unsupported` if it holds comments |
| `kiro` | Kiro | `~/.kiro/settings/mcp.json` (`mcpServers`; a project `.kiro/settings/mcp.json` overrides it) | JSON |
| `opencode` | opencode | `~/.config/opencode/opencode.jsonc` | reported `unsupported` |

VS Code calls its server map `servers`, not `mcpServers`, and its entries carry `"type": "stdio"`. Its
user-level file is the default; the same object works verbatim in
a workspace `.vscode/mcp.json` if you prefer to scope the server to one project. On Windows the path
comes from `%APPDATA%`, so a redirected roaming profile or a OneDrive profile is followed rather than
assumed to sit under `%USERPROFILE%`.

`opencode.jsonc` allows comments; rewriting it would silently drop them, so `--setup` reports it as
`unsupported` instead of guessing. Add the entry by hand.

### Zed and Kiro

Zed is the third client that does not use `mcpServers`: its server map is `context_servers`, inside the
same `settings.json` that holds every other Zed preference, and an entry is a flat
`{command, args, env}` with no transport field (Zed infers `stdio` from `command`). The nested
`{source: "custom", command: {path, args}}` form is gone — upstream replaced it with the standard one in
[zed-industries/zed#33539](https://github.com/zed-industries/zed/pull/33539), merged 2025-06-30. On
Windows the file lives under `%APPDATA%\Zed`, so a redirected roaming profile is followed; on Linux
`XDG_CONFIG_HOME` wins over `~/.config` when it is set.

Because that file is JSONC and carries the user's whole editor configuration, `--setup` refuses to
rewrite it if it holds a `//` comment: the comment would be lost, and so would the user's trust in the
tool. Zed also writes a project `.zed/settings.json`, which takes the same shape if you prefer to scope
the server to one project.

```json
{ "context_servers": { "codemode": { "command": "mcp-code-mode", "args": ["--serve-mcp"] } } }
```

Kiro reads one user-level file on every platform, `~/.kiro/settings/mcp.json`, with `mcpServers` and the
same flat entry; a project `.kiro/settings/mcp.json` overrides it. `type` and `disabled` are optional
fields — Kiro's own configuration carries both forms — so the entry stays minimal, and `autoApprove` is
never written: approving an MCP tool automatically is your decision. `kiro-cli mcp add --scope global`
edits the same file, so the two never disagree.

### The VS Code extension agents

Roo Code, Cline and Kilo Code are VS Code extensions, and none of them reads the `mcp.json` VS Code
itself uses. Roo Code and Cline keep their servers in the extension's own global storage (table
above), and a project `.roo/mcp.json` overrides Roo Code's global file. Both are detected from
`.vscode/extensions/<id>-<version>`, because an installed extension may not have written its settings
directory yet. Their entries are deliberately minimal — no `alwaysAllow`, no `autoApprove`: approving
an MCP tool automatically is your decision, not ours, and `--force` would replace such a list.

Kilo Code 7.x moved MCP out of the extension store into one config file that the extension and its
CLI share, `~/.config/kilo/kilo.jsonc`, and it takes an argv array with the transport named:

```json
{ "mcp": { "codemode": { "type": "local", "command": ["mcp-code-mode", "--serve-mcp"] } } }
```

That file is JSONC. `--setup` rewrites it only when it is plain JSON and reports `unsupported` when a
comment would be lost; if you already keep your servers in `kilo.json` (the filename the CLI
recommends), that is the file it writes and no second config is created.

Roo Code 3.54.0 is the last release: its upstream announced the shutdown on 2026-05-15.

Without `--agents`, only agents whose config file or directory exists are touched — installing for
agents you do not have would be noise in files they may never read.

## What it guarantees

- **Atomic.** The new content is written to a temporary file in the same directory and renamed over
  the original, so a crash never leaves a half-written config.
- **Backed up.** When the file already exists, it is copied to `<file>.bak-YYYYMMDD-HHMMSS` before
  the write. `--dry-run` writes no backup.
- **Idempotent.** An entry that already matches reports `up-to-date` and the file is not rewritten.
- **Never destructive.** Foreign servers and unknown keys are compared before and after the edit;
  if anything outside our own `codemode` entry would change, the write is refused (`verify-failed`).
- **Never blind.** A file that does not parse as JSON, or whose root is not an object, is refused
  (`unparseable`) and left byte-identical. For TOML the rest of the file must be byte-identical
  after the edit, otherwise nothing is written.
- **Conflicts are honest.** A `codemode` entry that differs is a `conflict` with the exact fix;
  `--force` replaces it. Nothing else is ever removed.

## Output

The command prints one JSON report and exits `0` when every selected agent ended in `ok`
(`created`, `added`, `updated`, `up-to-date`, and `dryRun` previews), `1` otherwise:

```json
{
  "ok": true,
  "serverName": "codemode",
  "entry": { "command": "mcp-code-mode", "args": ["--serve-mcp"] },
  "dryRun": false,
  "detected": true,
  "results": [
    {
      "ok": true,
      "status": "added",
      "written": true,
      "target": "pi",
      "label": "Pi",
      "path": "/home/you/.pi/agent/mcp.json",
      "serverName": "codemode",
      "entry": { "command": "mcp-code-mode", "args": ["--serve-mcp"] },
      "preview": { "bytesBefore": 61, "bytesAfter": 134 },
      "backup": "/home/you/.pi/agent/mcp.json.bak-20261212-101500"
    }
  ]
}
```

Statuses: `created`, `added`, `updated`, `up-to-date`, `conflict`, `unparseable`, `unsupported`,
`unreadable`, `verify-failed`, `error`.

## Checking without changing anything

`mcp-code-mode --doctor` reports `mcpEntries`, one entry per known agent with `status`
(`ok`, `missing`, `missing-file`, `differs`, `unparseable`, `unsupported`) and, when it applies, the
`fix` command. It is advisory: a missing MCP entry never fails `--doctor` on its own.

## Skill file and MCP entry are different things

`--setup` makes the server reachable; `--install-skill <target>` writes the usage skill
(`SKILL.md`) where a known agent reads skills from. An agent that has the entry but not the skill
can call the tools; an agent with the skill but no entry cannot.
