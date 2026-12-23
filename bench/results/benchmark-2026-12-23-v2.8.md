# Benchmark Baseline — `v2.8.2` (`2026-12-23`)

Command:

```bash
node bench/benchmark.mjs --markdown
```

Raw output:

```markdown
mcp-code-mode v2.8.2 benchmark | Node v24.22.1 | win32/x64 | tokens: est. chars/4 | 2026-12-23

| Scenario | Direct MCP | `mcp-code-mode` | Winner |
| :--- | :---: | :---: | :--- |
| 1a. Real GitHub+FS MCP (42 tools, --catalog-limit 0) | 42 tools · ~5,618 tok (21.9 KB) | 5 tools · ~1,923 tok (7.5 KB) | mcp-code-mode (-66% real-schema tok, 0 upstream spawn) |
| 1b. Real GitHub+FS MCP (42 tools, default 6000) | 42 tools · ~5,618 tok (21.9 KB) | 5 tools · ~3,208 tok (12.6 KB) | mcp-code-mode (-43% real-schema tok every turn) |
| 1c. 120-tool synthetic catalog (--catalog-limit 0) | 120 tools · ~6,816 tok (26.6 KB) | 5 tools · ~1,923 tok (7.5 KB) | mcp-code-mode (-72% tool-schema tok, 0 upstream spawn) |
| 1d. 120-tool synthetic catalog (default 6000) | 120 tools · ~6,816 tok (26.6 KB) | 5 tools · ~3,209 tok (12.7 KB) | mcp-code-mode (-53% tool-schema tok every turn) |
| 1e. 20-tool synthetic catalog (--catalog-limit 0) | 20 tools · ~1,131 tok (4.4 KB) | 5 tools · ~1,923 tok (7.5 KB) | Direct MCP (+70% schema overhead in mcp-code-mode; break-even ~35 synthetic / ~15 real tools) |
| 2. 10x ~4 KB MCP payloads + filter | 10 turns · 58 ms · ~10,321 tok (40.3 KB) | 1 turn · 196 ms · ~679 tok (2.6 KB) | mcp-code-mode (-93.4% payload tok, 10x fewer turns) |
| 3. 6x concurrent slow MCP ops (40 ms) | 6 turns · 330 ms · ~20 tok (0.1 KB) | 1 turn · 247 ms · ~437 tok (1.7 KB) | mcp-code-mode (parallel + 6x fewer turns) |
| 4. 10x small MCP fetch + aggregate | 10 turns · 63 ms · ~56 tok (0.2 KB) | 1 turn · 177 ms · ~621 tok (2.4 KB) | mcp-code-mode (10x fewer turns; tiny payloads) |
| 5. Single 1-step MCP call | 1 turn · 55 ms · ~6 tok (0.0 KB) | 1 turn · 192 ms · ~224 tok (0.9 KB) | Direct call (lower overhead) |

### 6. 200-tool catalog: Plain MCP vs `mcp-code-mode` untyped vs typed (`outputSchema` -> TS)

| Mode | `tools/list` schema | Discovery calls | Execution results | Total (1 pass) | MCP calls |
| :--- | :---: | :---: | :---: | :---: | :---: |
| Plain MCP (200 tools, untyped) | ~12,532 tok (49.0 KB) | 0 B | ~4,857 tok (19.0 KB) | ~17,389 tok (67.9 KB) | 11 direct |
| Plain MCP (200 tools, with outputSchema) | ~31,409 tok (122.7 KB) | 0 B | ~4,857 tok (19.0 KB) | ~36,266 tok (141.7 KB) | 11 direct |
| mcp-code-mode untyped (--catalog-limit 0, : unknown) | ~1,923 tok (7.5 KB) | ~353 tok (1.4 KB) | ~601 tok (2.3 KB) | ~2,876 tok (11.2 KB) | 3 discovery + 2 run_code |
| mcp-code-mode typed (--catalog-limit 0, B1 outputSchema -> TS) | ~1,923 tok (7.5 KB) | ~498 tok (1.9 KB) | ~96 tok (0.4 KB) | ~2,516 tok (9.8 KB) | 3 discovery + 1 run_code |

Summary (1 pass): mcp-code-mode typed is -86% vs Plain untyped (-86% ~tok), -93% vs Plain with outputSchema (-93% ~tok), and -13% vs mcp-code-mode untyped (-84% execution bytes, 1 fewer run_code call). Adding outputSchema to all 200 tools grew Plain tools/list by +73.7 KB, mcp-code-mode --catalog-limit 0 tools/list by +0.0 KB (+578 B in compact TS discovery).

### 7. Star Cases (Reproducible <= 30 s: Fan-Out Latency, `--compact` on `gh`/CLI, `read_spill`, Noisy Test Triage)

| Scenario | Baseline (Direct MCP / Raw CLI) | `mcp-code-mode` | Result |
| :--- | :---: | :---: | :--- |
| 7a. Warm fan-out latency (10x 40 ms slow MCP ops) | 10 turns · 492 ms · ~33 tok (0.1 KB) | 1 turn · 45 ms · ~8 tok (0.0 KB) | mcp-code-mode (10.9x faster wall-clock, 10x fewer turns) |
| 7b. --compact on 5-PR gh/CLI batch | 5 CLI calls · 199 ms · ~1,608 tok (6.3 KB) (vs --full: ~595 tok (2.3 KB)) | 1 turn · 208 ms · ~162 tok (0.6 KB) | mcp-code-mode (-89.9% vs raw gh CLI; -72.8% --compact vs --full) |
| 7c. read_spill search vs 10 MCP calls (~40 KB) | 10 MCP calls · 61 ms · ~10,335 tok (40.4 KB) | 2 MCP calls (run_code + read_spill) · 86 ms · ~300 tok (1.2 KB) | mcp-code-mode (-97.1% wire tok via lossless disk spill + grep) |
| 7d. Noisy node --test triage (~60 KB -> compact + spill) | raw stdout · 46 ms · ~14,740 tok (59.0 KB) | 1 turn · 157 ms · ~90 tok (0.4 KB) | mcp-code-mode (-99.4% context tok/turn, lossless spill.path) |

Total benchmark wall-clock: 4.8s (offline, deterministic, <= 30s target).
```
