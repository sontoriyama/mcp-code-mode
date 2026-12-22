mcp-code-mode v2.6.0 benchmark | Node v24.22.1 | win32/x64 | tokens: est. chars/4 | 2026-12-22

| Scenario | Direct MCP | `mcp-code-mode` | Winner |
| :--- | :---: | :---: | :--- |
| 1a. Real GitHub+FS MCP (42 tools, --catalog-limit 0) | 42 tools · ~5,618 tok (21.9 KB) | 5 tools · ~1,952 tok (7.6 KB) | mcp-code-mode (-65% real-schema tok, 0 upstream spawn) |
| 1b. Real GitHub+FS MCP (42 tools, default 6000) | 42 tools · ~5,618 tok (21.9 KB) | 5 tools · ~3,237 tok (12.7 KB) | mcp-code-mode (-42% real-schema tok every turn) |
| 1c. 120-tool synthetic catalog (--catalog-limit 0) | 120 tools · ~6,816 tok (26.6 KB) | 5 tools · ~1,952 tok (7.6 KB) | mcp-code-mode (-71% tool-schema tok, 0 upstream spawn) |
| 1d. 120-tool synthetic catalog (default 6000) | 120 tools · ~6,816 tok (26.6 KB) | 5 tools · ~3,238 tok (12.8 KB) | mcp-code-mode (-52% tool-schema tok every turn) |
| 1e. 20-tool synthetic catalog (--catalog-limit 0) | 20 tools · ~1,131 tok (4.4 KB) | 5 tools · ~1,952 tok (7.6 KB) | Direct MCP (+73% schema overhead in mcp-code-mode; break-even ~35 synthetic / ~15 real tools) |
| 2. 10x ~4 KB MCP payloads + filter | 10 turns · 59 ms · ~10,321 tok (40.3 KB) | 1 turn · 165 ms · ~678 tok (2.6 KB) | mcp-code-mode (-93.4% payload tok, 10x fewer turns) |
| 3. 6x concurrent slow MCP ops (40 ms) | 6 turns · 339 ms · ~20 tok (0.1 KB) | 1 turn · 211 ms · ~437 tok (1.7 KB) | mcp-code-mode (parallel + 6x fewer turns) |
| 4. 10x small MCP fetch + aggregate | 10 turns · 52 ms · ~56 tok (0.2 KB) | 1 turn · 165 ms · ~621 tok (2.4 KB) | mcp-code-mode (10x fewer turns; tiny payloads) |
| 5. Single 1-step MCP call | 1 turn · 53 ms · ~6 tok (0.0 KB) | 1 turn · 165 ms · ~223 tok (0.9 KB) | Direct call (lower overhead) |

### 6. 200-tool catalog: Plain MCP vs `mcp-code-mode` untyped vs typed (`outputSchema` -> TS)

| Mode | `tools/list` schema | Discovery calls | Execution results | Total (1 pass) | MCP calls |
| :--- | :---: | :---: | :---: | :---: | :---: |
| Plain MCP (200 tools, untyped) | ~12,532 tok (49.0 KB) | 0 B | ~4,857 tok (19.0 KB) | ~17,389 tok (67.9 KB) | 11 direct |
| Plain MCP (200 tools, with outputSchema) | ~31,409 tok (122.7 KB) | 0 B | ~4,857 tok (19.0 KB) | ~36,266 tok (141.7 KB) | 11 direct |
| mcp-code-mode untyped (--catalog-limit 0, : unknown) | ~1,952 tok (7.6 KB) | ~353 tok (1.4 KB) | ~1,746 tok (6.8 KB) | ~4,050 tok (15.8 KB) | 3 discovery + 2 run_code |
| mcp-code-mode typed (--catalog-limit 0, B1 outputSchema -> TS) | ~1,952 tok (7.6 KB) | ~498 tok (1.9 KB) | ~887 tok (3.5 KB) | ~3,336 tok (13.0 KB) | 3 discovery + 1 run_code |

Summary (1 pass): mcp-code-mode typed is -81% vs Plain untyped (-81% ~tok), -91% vs Plain with outputSchema (-91% ~tok), and -18% vs mcp-code-mode untyped (-49% execution bytes, 1 fewer run_code call). Adding outputSchema to all 200 tools grew Plain tools/list by +73.7 KB, mcp-code-mode --catalog-limit 0 tools/list by +0.0 KB (+578 B in compact TS discovery).
