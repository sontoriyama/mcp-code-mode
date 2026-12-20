# `bench/benchmark.mjs` — reproduced output (2026-12-20, v2.1.0)

Raw output of the feature tables in the README, run on the reference machine for `v2.1.0` after
adding progressive discovery improvements (camelCase/plural search, `describe_tool` raw-name
resolution, paginated `list_tools`, universal B1 JSON-text inference), standard MCP `annotations`
and strict `outputSchema` array `items`, dynamic `notifications/tools/list_changed`, `--deny-tools`
and `--policy readonly`, hardened secret redaction, `mapBounded({ settle: true })`, bounded in-RAM
session `state`, and async QuickJS worker-pool pre-warming.

## Machine and date

| | |
| --- | --- |
| Date | 2026-12-20 |
| OS | win32 10.0.19045 (x64) |
| Node | v24.22.1 |
| Package | `@sontoriyama/mcp-code-mode` 2.1.0 (`feat/v2.1-polish`, base `6f0432e`) |
| Fixture (Scenario 6) | `test/fixtures/search-catalog-mcp-server.mjs` (200 tools; opt-in `--typed`) |
| Token method | estimated `chars / 4` (no `--provider`), alongside exact UTF-8 bytes/KB (`--provider anthropic\|gemini` supported) |

## How to reproduce

```bash
node bench/benchmark.mjs --markdown
```

## Output

mcp-code-mode v2.1.0 benchmark | Node v24.22.1 | win32/x64 | tokens: est. chars/4 | 2026-12-20

| Scenario | Direct MCP | `mcp-code-mode` | Winner |
| :--- | :---: | :---: | :--- |
| 1a. Real GitHub+FS MCP (42 tools, --catalog-limit 0) | 42 tools · ~5,618 tok (21.9 KB) | 5 tools · ~1,900 tok (7.4 KB) | mcp-code-mode (-66% real-schema tok, 0 upstream spawn) |
| 1b. Real GitHub+FS MCP (42 tools, default 6000) | 42 tools · ~5,618 tok (21.9 KB) | 5 tools · ~3,183 tok (12.6 KB) | mcp-code-mode (-43% real-schema tok every turn) |
| 1c. 120-tool synthetic catalog (--catalog-limit 0) | 120 tools · ~6,816 tok (26.6 KB) | 5 tools · ~1,900 tok (7.4 KB) | mcp-code-mode (-72% tool-schema tok, 0 upstream spawn) |
| 1d. 120-tool synthetic catalog (default 6000) | 120 tools · ~6,816 tok (26.6 KB) | 5 tools · ~3,186 tok (12.6 KB) | mcp-code-mode (-53% tool-schema tok every turn) |
| 1e. 20-tool synthetic catalog (--catalog-limit 0) | 20 tools · ~1,131 tok (4.4 KB) | 5 tools · ~1,900 tok (7.4 KB) | Direct MCP (+68% schema overhead in mcp-code-mode; break-even ~34 synthetic / ~15 real tools) |
| 2. 10x ~4 KB MCP payloads + filter | 10 turns · 91 ms · ~10,321 tok (40.3 KB) | 1 turn · 293 ms · ~679 tok (2.7 KB) | mcp-code-mode (-93.4% payload tok, 10x fewer turns) |
| 3. 6x concurrent slow MCP ops (40 ms) | 6 turns · 368 ms · ~20 tok (0.1 KB) | 1 turn · 342 ms · ~437 tok (1.7 KB) | mcp-code-mode (parallel + 6x fewer turns) |
| 4. 10x small MCP fetch + aggregate | 10 turns · 96 ms · ~56 tok (0.2 KB) | 1 turn · 310 ms · ~622 tok (2.4 KB) | mcp-code-mode (10x fewer turns; tiny payloads) |
| 5. Single 1-step MCP call | 1 turn · 100 ms · ~6 tok (0.0 KB) | 1 turn · 292 ms · ~224 tok (0.9 KB) | Direct call (lower overhead) |

### 6. 200-tool catalog: Plain MCP vs `mcp-code-mode` untyped vs typed (`outputSchema` -> TS)

| Mode | `tools/list` schema | Discovery calls | Execution results | Total (1 pass) | MCP calls |
| :--- | :---: | :---: | :---: | :---: | :---: |
| Plain MCP (200 tools, untyped) | ~12,532 tok (49.0 KB) | 0 B | ~4,857 tok (19.0 KB) | ~17,389 tok (67.9 KB) | 11 direct |
| Plain MCP (200 tools, with outputSchema) | ~31,409 tok (122.7 KB) | 0 B | ~4,857 tok (19.0 KB) | ~36,266 tok (141.7 KB) | 11 direct |
| mcp-code-mode untyped (--catalog-limit 0, : unknown) | ~1,900 tok (7.4 KB) | ~398 tok (1.6 KB) | ~1,745 tok (6.8 KB) | ~4,042 tok (15.8 KB) | 3 discovery + 2 run_code |
| mcp-code-mode typed (--catalog-limit 0, B1 outputSchema -> TS) | ~1,900 tok (7.4 KB) | ~543 tok (2.1 KB) | ~888 tok (3.5 KB) | ~3,330 tok (13.0 KB) | 3 discovery + 1 run_code |

Summary (1 pass): mcp-code-mode typed is -81% vs Plain untyped (-81% ~tok), -91% vs Plain with outputSchema (-91% ~tok), and -18% vs mcp-code-mode untyped (-49% execution bytes, 1 fewer run_code call). Adding outputSchema to all 200 tools grew Plain tools/list by +73.7 KB, mcp-code-mode --catalog-limit 0 tools/list by +0.0 KB (+578 B in compact TS discovery).

## Methodology and caveats

- **Wire measurements without double-counting:** `tools/list` measures exact UTF-8 bytes/KB of
  `JSON.stringify(result.tools)`. `tools/call` measures exact UTF-8 bytes/KB of `result.content[0].text`
  only (not double-counting `structuredContent`). Offline token counts use `chars / 4` estimates;
  pass `--provider anthropic` or `--provider gemini` with an API key to query `count_tokens`.
- **Scenario 6 is an offline scripted wire benchmark:** zero network and zero LLM inference. All
  four modes solve the same fixed task on the 200-tool `search-catalog-mcp-server.mjs` fixture.
- **Wall-clock variance:** `ms` values vary across runs; `tools/list` byte counts are deterministic.

## What changed since [`benchmark-2026-12-20.md`](./benchmark-2026-12-20.md)

- **Static `--catalog-limit 0` surface:** `~1,773` → `~1,900` tok (`6.9` → `7.4 KB`, `+127 tok` net)
  after adding standard MCP `annotations` on all 5 own tools, explicit `items` on every array in
  `outputSchema`, `list_tools` pagination fields (`limit`, `offset`, `total`, `truncated`,
  `nextOffset`, `hint`), `search_tools`/`describe_tool` policy flags and `description`, and concise
  `state` / `mapBounded({ settle: true })` docs in `run_code` (partially offset by compacting
  verbose `outputSchema` descriptions).
- **Row `1e` break-even:** updated honestly from `~32` synthetic / `~14` real tools to `~34`
  synthetic / `~15` real tools (`+68%` overhead on a 20-tool synthetic catalog).
- **Scenario 6 discovery calls:** grew slightly (`~362` → `~398` tok untyped; `~507` → `~543` tok
  typed) because `describe_tool` now includes `description` alongside `name` and `signature`, while
  total 1-pass savings remain `-81%` vs Plain untyped and `-91%` vs Plain with `outputSchema`.
