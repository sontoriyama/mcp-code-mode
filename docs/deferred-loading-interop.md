# Interoperability with Native Deferred Loading (Tool Search)

Modern agent hosts such as **Claude Code**, **Cursor**, and **Codex CLI** increasingly support native deferred loading / Tool Search to avoid injecting every MCP tool schema on turn 1.

Native deferred loading solves **schema discovery**. It does **not** solve:

1. **One-turn multi-tool orchestration** (`mapBounded` + loops + conditionals without N round trips to the model).
2. **Payload firewalling and projection** (folding huge ARIA/DOM snapshots, tabular SQL arrays, and long HTML/Markdown pages while keeping raw redacted data in `0600` disk spills searchable via grep/BM25).
3. **Portable fail-closed governance** (`[redacted]`, `--policy readonly`, `--sandbox quickjs`, HMAC `--audit-log`, and monotonic `--profile` floors identical across hosts and CI).

## Hybrid Decision Matrix

Keep simple or host-coupled servers direct; route noisy, large, or batch-heavy servers through `mcp-code-mode --serve-mcp --catalog-limit 0`.

| MCP Server Profile | Recommended Path | Why |
| :--- | :---: | :--- |
| `< 8` lightweight tools with small outputs | **Direct (native host)** | Avoids bridge overhead on simple 1-step calls |
| Interactive OAuth managed by the host | **Direct (native host)** | Host owns token refresh and browser redirect flow |
| Bidirectional `Sampling` / `Roots` / `Elicitation` | **Direct (native host)** | Requires direct host-server channel |
| Large catalogs (`>= 15` real tools) or batch fan-outs | **`mcp-code-mode`** | 5 static tools (~1.9k tok) + 1-turn `mapBounded` |
| Noisy payloads (Playwright ARIA, SQL, Fetch, GitHub/Jira) | **`mcp-code-mode`** | Redaction + `0600` spill + boundary projection |
| CI / security-sensitive automation | **`mcp-code-mode --profile ci-readonly`** | QuickJS fail-closed + `readonly` + verifiable HMAC audit |

## Migrate Selectively Without Losing Direct Servers

Use `migrate --absorb-mcps` in dry-run mode first, keeping host-coupled or tiny servers direct with `--keep-direct`:

```bash
# Preview migration (dry-run by default; zero files modified)
mcp-code-mode migrate --absorb-mcps --keep-direct oauth-srv,tiny-calc

# Apply with automatic 0600 backup outside the repo
mcp-code-mode migrate --absorb-mcps --keep-direct oauth-srv,tiny-calc --apply

# Roll back atomically if needed
mcp-code-mode migrate --restore
```

Use `mcp-code-mode --estimate-cost .mcp.json` beforehand to price your current config offline (no upstreams spawned).

## Hybrid Config Snippets

### Claude Code (`.mcp.json`)

```json
{
  "mcpServers": {
    "oauth-srv": {
      "command": "npx",
      "args": ["-y", "example-oauth-mcp"]
    },
    "codemode": {
      "command": "mcp-code-mode",
      "args": [
        "--serve-mcp",
        "--catalog-limit", "0",
        "--mcp-config", "/path/to/upstreams.json",
        "--profile", "team-safe"
      ]
    }
  }
}
```

### Cursor (`~/.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "tiny-calc": {
      "command": "node",
      "args": ["/path/to/tiny-calc-mcp.mjs"]
    },
    "codemode": {
      "command": "mcp-code-mode",
      "args": [
        "--serve-mcp",
        "--catalog-limit", "0",
        "--mcp-config", "/path/to/upstreams.json"
      ]
    }
  }
}
```

### Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.oauth-srv]
command = "npx"
args = ["-y", "example-oauth-mcp"]

[mcp_servers.codemode]
command = "mcp-code-mode"
args = [
  "--serve-mcp",
  "--catalog-limit", "0",
  "--mcp-config", "/path/to/upstreams.json"
]
```

## Contract Guarantees Under Coexistence

- The 5 static tools exposed by `--serve-mcp --catalog-limit 0` (`run_code`, `read_spill`, `list_tools`, `search_tools`, `describe_tool`) keep deterministic ordering and `readOnlyHint: true` annotations on discovery/spill tools, allowing prompt caches and host Tool Search indexes to stay stable.
- Zero upstream MCP processes are spawned until the first `run_code` or discovery call touches that server alias.
- Unavailable upstream aliases report deterministic `NOT_AVAILABLE` codes in `unavailableCodes` without blocking healthy servers.
