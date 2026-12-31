# `--setup`: install the MCP entry into your agents

An agent can only use this server if its own configuration says so. `--setup` writes that entry for
you, in the file each agent already reads, without touching anything else.

```bash
mcp-code-mode --setup --dry-run                    # what would change, on this machine, writing nothing
mcp-code-mode --setup                              # every agent detected here
mcp-code-mode --setup --agents claude,pi           # only these
mcp-code-mode --setup --agents antigravity,antigravity-cli --mcp-config ./upstreams.json --catalog-limit 0 --policy readonly --dry-run
mcp-code-mode --setup --agents claude --no-direct-node # opt out of Windows direct-node default (write mcp-code-mode shim)
mcp-code-mode --setup --agents all                 # every supported agent, creating files when absent
```

You can also pass server flags directly through `--setup` (in canonical `args` order): `--sandbox quickjs`, `--mcp-config <file>` (resolved to an absolute path), `--catalog-limit <n>`, `--policy <default|readonly>`, `--plugins <csv>`, `--allow-tools <csv>`, `--deny-tools <csv>`, and `--call-trace-limit <n>`. `--doctor` recognizes valid passthrough entries as `ok` without false `differs` warnings.

On macOS and Linux, the entry it writes is always the same (on Windows, `--setup` defaults to `direct-node`, writing `process.execPath` + absolute `src/run.mjs` when `src/run.mjs` is on disk; pass `--no-direct-node` to opt out):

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
| `claude-desktop` | Claude Desktop | `%APPDATA%\Claude\claude_desktop_config.json`, or `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) / `~/.config/Claude/claude_desktop_config.json` (Linux; `$XDG_CONFIG_HOME` overrides `~/.config`) (`mcpServers`) | JSON |
| `codex` | Codex CLI | `~/.codex/config.toml` (`[mcp_servers.codemode]`) | TOML |
| `cursor` | Cursor | `~/.cursor/mcp.json` (`mcpServers`) | JSON |
| `gemini` | Gemini CLI | `~/.gemini/settings.json` (`mcpServers`) | JSON |
| `antigravity` | Antigravity | `~/.gemini/antigravity/mcp_config.json` (`mcpServers`) | JSON |
| `antigravity-cli` | Antigravity CLI | `~/.gemini/antigravity-cli/mcp_config.json` (`mcpServers`) | JSON |
| `pi` | Pi | `~/.pi/agent/mcp.json` (`mcpServers`) | JSON |
| `gentle-shell` | Gentle Shell | `~/.gentle-shell/agent/mcp.json` (`mcpServers`; Gentle Shell keeps its own isolated home and does not read `~/.pi/agent/mcp.json`) | JSON |
| `vscode` | VS Code | `%APPDATA%\Code\User\mcp.json`, or `~/Library/Application Support/Code/User/mcp.json` (macOS) / `~/.config/Code/User/mcp.json` (Linux), key `servers` | JSON |
| `copilot` | GitHub Copilot | `~/.copilot/mcp-config.json`, or `$COPILOT_HOME/mcp-config.json` when the variable is set (`mcpServers`; entries carry `"type": "local"`) | JSON |
| `windsurf` | Windsurf (Devin Desktop) | `~/.config/devin/mcp_config.json`, or `%APPDATA%\devin\mcp_config.json` on Windows (`mcpServers`); a machine that already has `~/.codeium/windsurf/mcp_config.json` keeps it | JSON |
| `roo-code` | Roo Code | `%APPDATA%\Code\User\globalStorage\rooveterinaryinc.roo-cline\settings\mcp_settings.json` (`mcpServers`; `Library/Application Support` / `.config` on macOS and Linux) | JSON |
| `cline` | Cline | `~/.cline/data/settings/cline_mcp_settings.json` (`mcpServers`; each entry is `{"transport": {"type": "stdio", "command", "args"}}`) | JSON |
| `kilo-code` | Kilo Code (extension and CLI) | `~/.config/kilo/kilo.jsonc`, or the `kilo.json` you already have (`mcp`) | JSON, `unsupported` if it holds comments |
| `zed` | Zed | `%APPDATA%\Zed\settings.json`, or `~/.config/zed/settings.json` (macOS and Linux), key `context_servers` | JSON, `unsupported` if it holds comments |
| `kiro` | Kiro | `~/.kiro/settings/mcp.json` (`mcpServers`; a project `.kiro/settings/mcp.json` overrides it) | JSON |
| `jan` | Jan | `%APPDATA%\Jan\data\mcp_config.json`, or `~/Library/Application Support/Jan/data/mcp_config.json` (macOS) / `~/.local/share/Jan/data/mcp_config.json` (Linux) (`mcpServers`; `$JAN_DATA_FOLDER` names the folder itself, the `data_folder` Jan records in its own `settings.json` moves it, and `$XDG_DATA_HOME` moves the base on Linux) | JSON |
| `lm-studio` | LM Studio | `~/.lmstudio/mcp.json`, or the home `~/.lmstudio-home-pointer` names (`mcpServers`) | JSON |
| `anythingllm` | AnythingLLM Desktop | `%APPDATA%\anythingllm-desktop\storage\plugins\anythingllm_mcp_servers.json`, or `~/Library/Application Support/anythingllm-desktop/storage/plugins/anythingllm_mcp_servers.json` (macOS) / `~/.config/anythingllm-desktop/storage/plugins/anythingllm_mcp_servers.json` (Linux; `$XDG_CONFIG_HOME` overrides `~/.config`) (`mcpServers`) | JSON |
| `chatbox` | Chatbox | `%APPDATA%\xyz.chatboxapp.app\config.json`, or `~/Library/Application Support/xyz.chatboxapp.app/config.json` (macOS) / `~/.config/xyz.chatboxapp.app/config.json` (Linux; `$XDG_CONFIG_HOME` overrides `~/.config`), under `settings.mcp.servers` (an array, not a server map) | JSON |
| `cherry-studio` | Cherry Studio | its own database, `Data/cherrystudio.sqlite` | reported `unsupported` |
| `opencode` | opencode | `~/.config/opencode/opencode.jsonc` | reported `unsupported` |

VS Code calls its server map `servers`, not `mcpServers`, and its entries carry `"type": "stdio"`. Its
user-level file is the default; the same object works verbatim in
a workspace `.vscode/mcp.json` if you prefer to scope the server to one project. On Windows the path
comes from `%APPDATA%`, so a redirected roaming profile or a OneDrive profile is followed rather than
assumed to sit under `%USERPROFILE%`.

VS Code's own reference now calls that profile file the deprecated Local harness's editor-managed
`servers` format: the Copilot harness does not read it directly, it only forwards eligible definitions
from it, and new Copilot configurations belong in `$COPILOT_HOME/mcp-config.json`
(`~/.copilot/mcp-config.json` when the variable is unset), which is what `--agents copilot` writes —
the same file the GitHub Copilot CLI reads. Both are written, because the profile file is still what a
Local-harness session and the extension ecosystem use. See the
[VS Code MCP configuration reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration).

That shared file has one upstream ambiguity worth knowing about: VS Code's reference names the
discriminator of a command server `"type": "stdio"`, while
[GitHub's Copilot CLI reference](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers)
names it `"type": "local"`, and `local` is what the other server in this machine's
`~/.copilot/mcp-config.json` carries. `--setup` writes `"type": "local"`, because the CLI documents
it as part of the local-server shape and it is the only form observed in a real file. Both pages are
cited here so the choice can be re-checked against whichever client you actually use.

`opencode.jsonc` allows comments; rewriting it would silently drop them, so `--setup` reports it as
`unsupported` instead of guessing. Add the entry by hand.

### Zed and Kiro

Zed is the third client that does not use `mcpServers`: its server map is `context_servers`, inside the
same `settings.json` that holds every other Zed preference, and an entry is a flat
`{command, args, env}` with no transport field (Zed infers `stdio` from `command`). The nested
`{source: "custom", command: {path, args}}` form is gone — upstream replaced it with the standard one in
[zed-industries/zed#33539](https://github.com/zed-industries/zed/pull/33539). On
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
never written: approving an MCP tool automatically is your decision.

**Confirmed against a signed-in Kiro CLI 3.10.2** (built 2026-12-10). `kiro-cli mcp list` prints, from
this file:

```
🤖 default:

  kiro_default
    • bright-data  uvx
    • codegraph    codegraph
    • codemode     mcp-code-mode
    • exa          npx
    • fetch        uvx (disabled)
```

So the file is the **default** scope, the one the `kiro_default` agent reads — including the `(disabled)`
marker of a server the user had disabled, which is this tool's proof that it is parsing that exact file.
Its `global` and `workspace` scopes are separate stores: `kiro-cli mcp list global` reports no servers
here even with `codemode` sitting in this file, and `mcp list workspace` only lists the workspace agents.
A server added with `kiro-cli mcp add --scope global` therefore lives somewhere else, and
`kiro-cli mcp list` — no scope, or `--scope default` — is the check that covers what `--setup` writes.
Its `--agent <AGENT>` flag targets that agent's own configuration, another file again.

Before signing in, every `kiro-cli mcp` subcommand answers `You are not logged in, please log in with
kiro-cli login` and never reaches the configuration; `--doctor` is unaffected, since it only reads the
file. Confirmed as well: the CLI's settings root is `~/.kiro/settings` — it opens
`~/.kiro/settings/cli.json` on start-up, and its own path resolver
(`crates/chat-cli/src/util/paths.rs`) builds `settings/mcp.json` next to it.

### Jan, LM Studio and Cherry Studio

Jan reads one `mcp_config.json` inside its data folder — `%APPDATA%\Jan\data` on Windows,
`~/Library/Application Support/Jan/data` on macOS, `~/.local/share/Jan/data` on Linux — under a top-level
`mcpServers`, and a stdio entry is a flat `{command, args, env?}`: its loader branches on `type` only for
`http` and `sse`, so no transport field is written. `active: false` is what disables a server at boot, and
an entry without the field runs, so nothing is written to enable it. The file is plain JSON: when it is
absent `--setup` creates `{"mcpServers": {…}}`, and when it exists the sibling `mcpSettings` object and
every server already in it survive untouched. The data folder is resolved in the order Jan resolves it —
`$JAN_DATA_FOLDER` when it is set, then the `data_folder` field of `settings.json` beside the default data
folder (the file Settings › General › Jan Data Folder rewrites, and the one no environment variable can
see), then `dirs::data_dir()/Jan/data`; `$XDG_DATA_HOME` moves the base that default is derived from on
Linux. A recorded folder wins over the default exactly as it does in the app, which is what keeps the entry
out of a folder Jan never opens: a machine whose data folder had been moved used to be written in
`%APPDATA%\Jan\data` and reported `ok` there. A `settings.json` that is missing, unparsable, empty, or whose
`data_folder` is not an absolute path records nothing, and the default answers instead.

```json
{ "mcpServers": { "codemode": { "command": "mcp-code-mode", "args": ["--serve-mcp"] } } }
```

LM Studio keeps one `mcp.json` at the root of its home, `~/.lmstudio/mcp.json` (`%USERPROFILE%\.lmstudio\
mcp.json` on Windows), and its own documentation says it follows the Cursor `mcp.json` notation: a flat
`{command, args, env?}`, no transport field. That home can be moved, and a moved installation records
where it went in `~/.lmstudio-home-pointer`, a one-line file holding the absolute path — on this machine
it names `%USERPROFILE%\.cache\lm-studio`, and the `mcp.json` LM Studio reads is there while
`~/.lmstudio` does not exist at all. `--setup` follows the pointer when it resolves and writes the default
`~/.lmstudio` only when it does not: an empty file, or a line that is not an absolute path, is ignored,
because a relative one would resolve against whatever directory the command was run from.

Cherry Studio has no configuration file for its MCP servers: v2 stores them in the `mcp_server` table of
`Data/cherrystudio.sqlite` in its user data directory, and v1 kept them in its renderer store, so there is
no JSON object to merge an entry into. `--setup` reports the target as `unsupported` — never as a failure
of the run — and writes nothing; add the server in Cherry Studio itself, or use its Import from JSON.

### Chatbox

Chatbox (chatboxai/chatbox) keeps every setting in one `config.json` under its Electron userData
directory, and since 1.14 its MCP servers live in `settings.mcp.servers` — an **array**, not a server map.
Each element carries the app's own `id`, a `name`, an `enabled` switch and a nested transport:

```json
{ "settings": { "mcp": { "servers": [
  { "id": "…", "name": "codemode", "enabled": true,
    "transport": { "type": "stdio", "command": "mcp-code-mode", "args": ["--serve-mcp"] } }
] } } }
```

`--setup` finds our element by `name`, preserves its `id`, and leaves `enabled` as the user set it: a
server switched off in Chatbox stays off, because that is the user's decision, not a conflict. Every other
server, `enabledBuiltinServers` and every unrelated key survive untouched, and the write keeps the file's
own indentation and line endings. Chatbox's main process creates the transport with `spawn(command, args)`
and **no shell**, so on Windows the npm `.cmd` shim cannot start: `--setup` already defaults to `direct-node` on Windows (writing `node.exe` plus the absolute path to `src/run.mjs`), so Chatbox works out of the box without passing `--direct-node`.

### The command on Windows

On Windows, a name like `mcp-code-mode` usually resolves to
`mcp-code-mode.cmd`: npm installs a batch file, next to a POSIX shell script with no extension. A batch file
is not an executable image, so a host that spawns the command without a shell cannot start it. Jan 0.8.8 is
one: it logs `Failed to run command codemode: program not found` for that entry and starts the same server
when the entry names `node.exe` with the absolute path to the script; `mcp-code-mode.cmd` (bare or absolute)
and `cmd /c mcp-code-mode` do not work either.

For that reason, `--setup` on Windows writes `process.execPath` (`node.exe`) as `command` and prepends the
absolute path to this package's `src/run.mjs` in `args` **by default** when `src/run.mjs` is on disk. Pass
`--no-direct-node` to opt out and write the `mcp-code-mode` wrapper instead (which emits a `commandWarning`),
or pass `--direct-node` to force `direct-node` explicitly on macOS/Linux:

```bash
mcp-code-mode --setup --agents claude --no-direct-node --force
```

`--direct-node` requires the npm package (`src/run.mjs` on disk); a standalone binary is
already an executable image.

`--doctor` checks the command each file's own entry names, so an entry written with `--direct-node` (or
pointed at `node.exe`) is reported as `status: "ok"`, `mode: "direct-node"` with no warning, and a target
that is never written says nothing. When multiple targets share the same wrapper warning, `--doctor` hoists
the full text once into a top-level `mcpWarnings` map (`{ "w1": "..." }`) and puts a compact
`commandWarningRef: "w1"` on each affected row in `mcpEntries` instead of repeating the paragraph per agent.

```text
mcp-code-mode resolves to C:\Users\you\.npm-global\mcp-code-mode.CMD, a batch or PowerShell wrapper rather
than an executable image: an agent that spawns the command without a shell cannot start it (Jan 0.8.8 on
Windows reports "program not found"). The entry is written as asked; where an agent needs it, re-run with
--setup --direct-node (points command at node.exe with the absolute path to this package's script), or
install an .exe shim.
```

A machine that also has a real image is not warned about — `PATHEXT` decides, in its own order — and a file
with no extension on `PATH` is not counted as resolved on Windows at all, because the loader appends one
there.

### The VS Code extension agents

Roo Code, Cline and Kilo Code are VS Code extensions, and none of them reads the `mcp.json` VS Code
itself uses. Roo Code keeps its servers in the extension's own global storage (table above), and a
project `.roo/mcp.json` overrides that global file. Cline moved out of that layout: its settings now
live in `~/.cline/data/settings/cline_mcp_settings.json`, the shared Cline data directory that the VS
Code extension, the CLI and the JetBrains plugin all read, and the globalStorage copy
(`…/saoudrizwan.claude-dev/settings/cline_mcp_settings.json`) is only a one-time import source — which
is why `--setup` no longer writes it. Cline's schema has two accepted shapes for one server: the
current `{"transport": {"type": "stdio", "command", "args"}}` it now writes itself, and the flat
`{command, args}` it wrote before 4.x, which still parses as the legacy form. `--setup` writes the
wrapped one and treats either shape as the same entry, so an existing flat entry is neither a conflict
nor a `differs`.

Measured on this machine with Cline CLI 3.0.76: `cline config mcp` prints
`Configured MCP servers (%USERPROFILE%\.cline\data\settings\cline_mcp_settings.json):` followed by
`codemode [stdio]`, and the same listing works against an isolated `CLINE_DIR` holding either shape —
so a real Cline client reads both the path and the entry. Both are detected from `.vscode/extensions/<id>-<version>`,
because an installed extension may not have written its settings directory yet. Their entries are
deliberately minimal — no `alwaysAllow`, no `autoApprove`: approving an MCP tool automatically is your
decision, not ours, and `--force` would replace such a list.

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

## Targets this does not write

The table above is the whole list for `--agents`: `--setup --agents <name>` rejects any id that is not in it.
The one extra target outside the table is `generic`, which is not a detected agent: `--setup --target generic --dir <dir>`
writes `<dir>/mcp.json` with the same `mcpServers.codemode` entry for a host you configure by hand (it cannot be
combined with other targets and requires `--dir`). Two families are missing from the table on purpose, and nothing
here guesses on their behalf.

**Family E — servers and self-hosted UIs: Open WebUI, LibreChat, OpenHands (and Docker/server AnythingLLM).**
Their MCP configuration lives in their own database, container volume, or admin UI, not in a standard local
JSON file this command can locate reliably. Point them at the server yourself: `mcp-code-mode --serve-mcp`
for a stdio-capable host, or `mcp-code-mode --serve-mcp --http` plus the URL it prints for a host that only
speaks HTTP. (AnythingLLM Desktop keeps a standard local `storage/plugins/anythingllm_mcp_servers.json` and
is supported via `--agents anythingllm`.)

**Family F — apps with no writable local config we could prove: ChatGPT, the Copilot app, Postman,
JetBrains.** These are configured in the app's own settings, and for ChatGPT the MCP server must be
reachable over the network, which means `--serve-mcp --http` behind a tunnel or a reverse proxy you control.

If you are unsure what a host received, do not trust our exit code: run `mcp-code-mode --doctor` to see the
command the entry names, then read that host's own log. On Jan the confirming line is
`Starting MCP server codemode`; a host that fails to spawn logs the reason itself.

## Gateway entry with no upstreams

A host entry that runs `mcp-code-mode --serve-mcp` without `--mcp-config`, `--mcp`, `--plugins`, `--manifest`, `--plugin-dir`, or `MCP_CODE_MODE_PLUGIN_DIRS`
starts correctly but leaves `tools.*` inside `run_code` empty: the gateway never reads the host's own
`.mcp.json` for upstreams. Move the other servers into a separate file (for example
`examples/upstreams.example.json`), pass its absolute path with `--mcp-config <file>`, and leave the
`code-mode`/`codemode` entry out of that file so the gateway does not load itself. Since `v2.41.0` the
gateway prints one `[codemode] no upstreams configured ...` line on stderr at startup
(`CODEMODE_QUIET=1` silences it); `--doctor` reports a flag-less entry as `AGENT_NO_UPSTREAMS`, while an
`--mcp-config` file that exists but declares no servers is caught only by the runtime line.

## Environment references in `--mcp-config`

Upstream entries in an `--mcp-config` file may reference environment variables as `${env:VAR}`,
`${VAR}`, or `$VAR` (the whole value). They are resolved at use time against the gateway's own
process environment (a server's `env` entries are passed to the child but are not consulted as
sources for these references): `env` values and HTTP `headers` were always resolved (a header such as
`"Authorization": "Bearer ${env:GITHUB_TOKEN}"` works), and since `v2.42.1` a stdio server's
`command`, every `args[]` entry (including embedded references such as
`"${OPENROUTER_BILL_DIFF_PATH}/bin/mcp.mjs"`) and `cwd` are resolved the same way when the upstream
is spawned. An unset variable fails closed with `MCP server "<alias>" args[0] references unset
environment variable: <NAME>` instead of spawning a server with a literal `${...}` path; the config
file on disk is never rewritten and resolved values are never persisted. Move only compatible
upstreams into this file: stdio servers, or HTTP/SSE servers whose provider authenticates with
environment-backed headers. Servers that rely on the host's interactive OAuth flow stay in that
host's own MCP configuration.

## Checking without changing anything

`mcp-code-mode --doctor` reports `mcpEntries`, one entry per known agent with `status`
(`ok`, `missing`, `missing-file`, `differs`, `unparseable`, `unsupported`) and, when it applies, the
`fix` command. Entries written with `--direct-node` also report `ok` with `mode: "direct-node"`. Repeated
wrapper warnings are deduplicated into a top-level `mcpWarnings` map and referenced via `commandWarningRef`
on each affected row. It is advisory: a missing MCP entry never fails `--doctor` on its own.

When a config holds a duplicate/alternate mcp-code-mode server key, `AGENT_DUPLICATE_MCP_ENTRY` warns about it but
does not present `--force` as a one-click repair: `--force` rewrites the entry with only the arguments passed on the
command line, so working flags such as `--plugins` or `--policy` would be lost. Delete the duplicate key by hand, or
re-run `mcp-code-mode --setup --agents <id>` with the canonical entry's own flags plus `--force`.

## Skill file and MCP entry are different things

`--setup` makes the server reachable; `--install-skill <target>` writes the usage skill
(`SKILL.md`) where a known agent reads skills from. An agent that has the entry but not the skill
can call the tools; an agent with the skill but no entry cannot.
