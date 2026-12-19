# `mcp-code-mode/lib` — embedding the runner

`runProgram` runs one code-mode program inside your own Node process and hands back
the envelope the CLI would have printed. It is the path for tools that already have a
process and do not want to spawn one per call.

```js
import { runProgram } from 'mcp-code-mode/lib';

const { envelope } = await runProgram({
  code: 'const r = await tools.mcp.gh.repo({ slug: "owner/name" }); return r;',
  config: { mcpServers: { gh: { command: 'gh', args: ['mcp-server'] } } },
});
```

- It never writes to stdout or stderr, and it never touches `process.exit` or the
  host's stdio. Program `console.log` calls are captured into `envelope.logs`.
- `{ code }` is inline source, `{ file }` is a path. Passing both, or neither, throws a
  `TypeError`.
- `config` uses the same names and defaults as the CLI flags: `mcpConfigPath`,
  `mcpServers`, `plugins`, `manifestPath`, `allowTools`, `timeoutMs`, `maxChars`,
  `outDir`/`spillDir`, `alwaysSpill`, `includeStack`, `label`, `signal`, plus
  `cacheDir`/`cacheTtlMs`/`noCache` for the call cache, and
  `auditLogPath`/`onAuditReceipt`/`auditActor`/`auditHmacKey`/`onAuditError` for
  host-side audit receipts (opt-in; receipts never include payloads or the key).
- The returned envelope is the bounded one: on a large result it carries `truncated`,
  `hint` and `spill.path`, exactly as the CLI does. Nothing is printed for you.

## Stability (semver)

| Surface | Promise |
| --- | --- |
| `runProgram(options)` — the function name, its two required inputs (`code`/`file`), and the `{ envelope }` shape | **Stable.** Breaking changes ship only in a major version. |
| The envelope fields documented in `types.d.ts` (`ok`, `version`, `program`, `startedAt`, `finishedAt`, `logs`, `result`, `error`, `stats`, `spill`, `truncated`, `hint`) | **Stable.** New optional fields may appear in a minor version; none are removed in a minor. |
| `config` keys listed above | **Stable** names; a key may gain behaviour, never lose it, outside a major. |
| Anything not exported from `src/lib.mjs`, the exact wording of error messages, `stats.durationMs`, and the spill file naming | **Experimental.** Do not depend on it. |

`types.d.ts` is hand-written and shipped as-is: there is no build step, and the package
carries `"types"` so TypeScript resolves it without configuration.

## What is deliberately not here

- **No isolation.** Like the CLI, a program can `import('node:fs')`: this is not a
  sandbox. `isolateProcess` stays `false` in the library path so an embedding never
  loses control of its own process.
- **No `catalogLimit`.** That option sizes the MCP *server's* tool catalog; the
  embedding exposes tools through `tools.*` and does not build a catalog prompt.
