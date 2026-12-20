# `bench/benchmark.mjs` — reproduced output (2026-12-20)

Raw output of the feature tables in the README, run on the reference machine after adding
progressive discovery (B2), JSON Schema 2020-12 `outputSchema`/`structuredContent` (B4), nested
call traces (B5), and the 3-way typed-output comparison (B1/B10).

## Machine and date

| | |
| --- | --- |
| Date | 2026-12-20 |
| OS | win32 10.0.19045 (x64) |
| Node | v24.22.1 |
| Package | `@sontoriyama/mcp-code-mode` 1.10.2 (`feat/typed-output-sdk`, commit `089fdfa`) |
| Fixture (Scenario 6) | `test/fixtures/search-catalog-mcp-server.mjs` (200 tools; opt-in `--typed`) |
| Token method | estimated `chars / 4` (no `--provider`), alongside exact UTF-8 bytes/KB (`--provider anthropic\|gemini` supported) |

## How to reproduce

```bash
node bench/benchmark.mjs --markdown
```

## Output

mcp-code-mode v1.10.2 benchmark | Node v24.22.1 | win32/x64 | tokens: est. chars/4 | 2026-12-20

| Scenario | Direct MCP | `mcp-code-mode` | Winner |
| :--- | :---: | :---: | :--- |
| 1a. Real GitHub+FS MCP (42 tools, --catalog-limit 0) | 42 tools · ~5,618 tok (21.9 KB) | 5 tools · ~1,773 tok (6.9 KB) | mcp-code-mode (-68% real-schema tok, 0 upstream spawn) |
| 1b. Real GitHub+FS MCP (42 tools, default 6000) | 42 tools · ~5,618 tok (21.9 KB) | 5 tools · ~3,129 tok (12.4 KB) | mcp-code-mode (-44% real-schema tok every turn) |
| 1c. 120-tool synthetic catalog (--catalog-limit 0) | 120 tools · ~6,816 tok (26.6 KB) | 5 tools · ~1,773 tok (6.9 KB) | mcp-code-mode (-74% tool-schema tok, 0 upstream spawn) |
| 1d. 120-tool synthetic catalog (default 6000) | 120 tools · ~6,816 tok (26.6 KB) | 5 tools · ~3,132 tok (12.4 KB) | mcp-code-mode (-54% tool-schema tok every turn) |
| 1e. 20-tool synthetic catalog (--catalog-limit 0) | 20 tools · ~1,131 tok (4.4 KB) | 5 tools · ~1,773 tok (6.9 KB) | Direct MCP (+57% schema overhead in mcp-code-mode; break-even ~32 synthetic / ~14 real tools) |
| 2. 10x ~4 KB MCP payloads + filter | 10 turns · 100 ms · ~10,321 tok (40.3 KB) | 1 turn · 283 ms · ~678 tok (2.6 KB) | mcp-code-mode (-93.4% payload tok, 10x fewer turns) |
| 3. 6x concurrent slow MCP ops (40 ms) | 6 turns · 372 ms · ~20 tok (0.1 KB) | 1 turn · 347 ms · ~438 tok (1.7 KB) | mcp-code-mode (parallel + 6x fewer turns) |
| 4. 10x small MCP fetch + aggregate | 10 turns · 94 ms · ~56 tok (0.2 KB) | 1 turn · 281 ms · ~622 tok (2.4 KB) | mcp-code-mode (10x fewer turns; tiny payloads) |
| 5. Single 1-step MCP call | 1 turn · 91 ms · ~6 tok (0.0 KB) | 1 turn · 289 ms · ~224 tok (0.9 KB) | Direct call (lower overhead) |

### 6. 200-tool catalog: Plain MCP vs `mcp-code-mode` untyped vs typed (`outputSchema` -> TS)

| Mode | `tools/list` schema | Discovery calls | Execution results | Total (1 pass) | MCP calls |
| :--- | :---: | :---: | :---: | :---: | :---: |
| Plain MCP (200 tools, untyped) | ~12,532 tok (49.0 KB) | 0 B | ~4,857 tok (19.0 KB) | ~17,389 tok (67.9 KB) | 11 direct |
| Plain MCP (200 tools, with outputSchema) | ~31,409 tok (122.7 KB) | 0 B | ~4,857 tok (19.0 KB) | ~36,266 tok (141.7 KB) | 11 direct |
| mcp-code-mode untyped (--catalog-limit 0, : unknown) | ~1,773 tok (6.9 KB) | ~362 tok (1.4 KB) | ~1,747 tok (6.8 KB) | ~3,881 tok (15.2 KB) | 3 discovery + 2 run_code |
| mcp-code-mode typed (--catalog-limit 0, B1 outputSchema -> TS) | ~1,773 tok (6.9 KB) | ~507 tok (2.0 KB) | ~888 tok (3.5 KB) | ~3,167 tok (12.4 KB) | 3 discovery + 1 run_code |

Summary (1 pass): mcp-code-mode typed is -82% vs Plain untyped (-82% ~tok), -91% vs Plain with outputSchema (-91% ~tok), and -18% vs mcp-code-mode untyped (-49% execution bytes, 1 fewer run_code call). Adding outputSchema to all 200 tools grew Plain tools/list by +73.7 KB, mcp-code-mode --catalog-limit 0 tools/list by +0.0 KB (+578 B in compact TS discovery).

## Methodology and caveats

- **Wire measurements without double-counting:** `tools/list` measures exact UTF-8 bytes/KB of
  `JSON.stringify(result.tools)`. `tools/call` measures exact UTF-8 bytes/KB of `result.content[0].text`
  only (the single tool-result representation delivered to the model, not double-counting the
  compatibility `structuredContent` mirror). Token counts in offline runs are declared `chars / 4`
  estimates; pass `--provider anthropic` or `--provider gemini` with an API key to query `count_tokens`.
- **Scenario 6 is an offline scripted wire benchmark:** zero network and zero LLM inference. All
  four modes solve the same fixed task on the 200-tool `search-catalog-mcp-server.mjs` fixture
  (find open PRs with `checksPassed === true` and return `{ number, title, filesCount }`, asserted
  equal to PRs `101,103,105,107,109`). In `mcp-code-mode` untyped mode, the extra scripted probe
  `run_code` call models inspecting `: unknown` return fields before running the batch; the pure
  `outputSchema` schema delta on 200 tools (`+73.7 KB` Plain `tools/list` vs `+0.0 KB`
  `mcp-code-mode` `tools/list` and `+578 B` in compact TS discovery) requires no workflow modeling.
- **Wall-clock variance:** `ms` values vary across runs (see
  [`compare-2026-12-11T22-32-47-841Z.json`](./compare-2026-12-11T22-32-47-841Z.json)); byte/char
  totals for `tools/list` are deterministic, while `run_code` envelopes vary by a few bytes with
  `stats.durationMs` / `stats.calls[].durationMs` digit counts.

## What changed since [`benchmark-2026-12-12.md`](./benchmark-2026-12-12.md)

- **B2 (`search_tools` / `describe_tool`):** static `--catalog-limit 0` surface grew from 3 to 5
  tools (`~682` → `~1,035` tok).
- **B4 (`outputSchema` JSON Schema 2020-12 on all own tools):** static `--catalog-limit 0` surface
  grew from `~1,035` to `~1,773` tok (`6.9 KB`). Row `1e` (20-tool synthetic catalog) now honestly
  reports `Direct MCP` as the winner (`+57%` schema overhead in `mcp-code-mode`; break-even `~32`
  synthetic / `~14` real tools).
- **B5 (`stats.calls` / `stats.callsSummary`):** run envelopes in rows `2–5` include the bounded
  nested call trace, growing `mcp-code-mode` result sizes compared to `2026-12-12`.
- **Cold-start median:** `~156 ms` (7 direct `node src/run.mjs --version` runs, no upstream)
  remains archived in [`benchmark-2026-12-12.md`](./benchmark-2026-12-12.md).
