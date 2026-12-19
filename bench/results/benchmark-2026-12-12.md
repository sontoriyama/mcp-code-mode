# `bench/benchmark.mjs` — reproduced output

Raw output of the feature table in the README, run on the reference machine. The README quotes
these numbers; this file is what "reproduce on your machine" produces here.

## Machine and date

| | |
| --- | --- |
| Date | 2026-12-12 |
| OS | win32 10.0.19045 (x64) |
| Node | v24.22.1 |
| Package | `@sontoriyama/mcp-code-mode` 0.12.2 (the cold-start raw block below ran on 0.12.3) |
| Token method | estimated `chars / 4` (no `--provider`), exact on-the-wire KB |

## How to reproduce

```bash
node bench/benchmark.mjs --markdown
```

## Output

mcp-code-mode benchmark | Node v24.22.1 | win32/x64 | tokens: est. chars/4 | 2026-12-12

| Scenario | Direct MCP | `mcp-code-mode` | Winner |
| :--- | :---: | :---: | :--- |
| 1a. Real GitHub+FS MCP (42 tools, --catalog-limit 0) | 42 tools · ~5,618 tok (21.9 KB) | 3 tools · ~682 tok (2.7 KB) | mcp-code-mode (-88% real-schema tok, 0 upstream spawn) |
| 1b. Real GitHub+FS MCP (42 tools, default 6000) | 42 tools · ~5,618 tok (21.9 KB) | 3 tools · ~2,083 tok | mcp-code-mode (-63% real-schema tok every turn) |
| 1c. 120-tool synthetic catalog (--catalog-limit 0) | 120 tools · ~6,816 tok | 3 tools · ~682 tok | mcp-code-mode (-90% tool-schema tok, 0 upstream spawn) |
| 1d. 120-tool synthetic catalog (default 6000) | 120 tools · ~6,816 tok | 3 tools · ~2,087 tok | mcp-code-mode (-69% tool-schema tok every turn) |
| 1e. 20-tool synthetic catalog (--catalog-limit 0) | 20 tools · ~1,131 tok | 3 tools · ~682 tok | mcp-code-mode (-40% tool-schema tok; wins from ~9-10 tools) |
| 2. 10x ~4 KB MCP payloads + filter | 10 turns · 149 ms · ~10,321 tok | 1 turn · 418 ms · ~175 tok | mcp-code-mode (-98.3% payload tok, 10x fewer turns) |
| 3. 6x concurrent slow MCP ops (40 ms) | 6 turns · 396 ms · ~20 tok | 1 turn · 378 ms · ~120 tok | mcp-code-mode (parallel + 6x fewer turns) |
| 4. 10x small MCP fetch + aggregate | 10 turns · 117 ms · ~56 tok | 1 turn · 316 ms · ~125 tok | mcp-code-mode (10x fewer turns; tiny payloads) |
| 5. Single 1-step MCP call | 1 turn · 100 ms · ~6 tok | 1 turn · 288 ms · ~124 tok | Direct call (lower overhead) |

## What changed since the README numbers were written

The table in the README was subsequently updated to the reproduced numbers below; this section records the historical explanation of why the earlier figures differed. Running it on 2026-12-12 gave:

| | README said | reproduces today |
| --- | --- | --- |
| static schema (`--catalog-limit 0`) | ~654 tok | **~682 tok** |
| default budget schema (42 tools) | ~2,055 tok | **~2,083 tok** |
| default budget schema (120 tools) | ~2,059 tok, -70% | **~2,087 tok, -69%** |
| 20-tool catalog saving | -42% | **-40%** |
| payload row 2 | 114 ms · ~123 tok · -98.8% | **149 ms · ~175 tok, -98.3%** |

Two different things grew after those numbers were taken, and calling both of them "+28" is what made
the earlier text wrong. The `tools/list` schema (rows 1a-1e) gained ~28 tokens: 654 to 682, 2,055 to
2,083, 2,059 to 2,087. The scenarios that measure the output envelope (rows 2-5) gained +50 to +52,
because the per-run `stats.tokens` block and the session projection added digits to the envelope that
every `chars / 4` estimate is computed from: 123 to 175, 70 to 120, 75 to 125, 74 to 124. The
percentages that survive are -88% (42 real tools), -90% (120 tools) and -63% (42 tools at the default
budget).

Wall-clock varies between runs by 9%-39% (see [`compare-2026-12-11T22-32-47-841Z.json`](./compare-2026-12-11T22-32-47-841Z.json), which reports
`reproducible: false` for exactly this reason). Treat the `ms` column as illustrative of this machine,
not as a guarantee.

## Cold start (direct `node`, no upstream)

The README quotes a cold-start median. `bench/benchmark.mjs` does not measure it (its `ms` column is a
full CLI invocation *with* an upstream spawn), so here is the run that produced the figure, kept in
this file rather than in the README alone.

Command, one warm-up call discarded, then 7 measured calls (Node's own `performance.now()` around a
synchronous spawn of the packaged entry point):

```bash
node -e '
const { execFileSync } = require("node:child_process");
const { performance } = require("node:perf_hooks");
const runs = [];
const t = () => { const s = performance.now(); execFileSync(process.execPath, ["src/run.mjs", "--version"], { stdio: "ignore" }); return performance.now() - s; };
t();
for (let i = 1; i <= 7; i += 1) { const ms = t(); runs.push(ms); console.log(`run ${i}: ${ms.toFixed(1)} ms`); }
const sorted = [...runs].sort((a, b) => a - b);
console.log(`median: ${sorted[3].toFixed(1)} ms`);
console.log(`min: ${sorted[0].toFixed(1)} ms  max: ${sorted[6].toFixed(1)} ms`);
'
```

Raw output (0.12.3, this machine, 2026-12-12):

```
run 1: 145.8 ms
run 2: 136.5 ms
run 3: 216.4 ms
run 4: 181.2 ms
run 5: 155.6 ms
run 6: 177.7 ms
run 7: 146.7 ms
median: 155.6 ms
min: 136.5 ms  max: 216.4 ms
```

Median ~156 ms, spread 137-216 ms across 7 runs: the same 9%-39% wall-clock variance as the scenarios
above, and the reason the README says "median ... over 7 runs" instead of quoting one number.
