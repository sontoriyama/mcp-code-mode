# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Added

- Uniform response envelope: every JSON response now carries the additive `envelope: "json"` marker — program envelopes (full, `--compact`, truncated/bounded forms, `--serve-mcp run_code`, `lib.runProgram`) and every recipe JSON payload (`test`, `build`, `wrap` summary/diff/gh, `gh-prs`, `gh-ci`, `mcp-batch`) — inserted right after `ok` and included in the compact projection allowlist and `schemas/compact-envelope.schema.json`.
- `--format <json|auto>` (default `auto` keeps current behavior byte-for-byte): with `--format json`, `wrap` passthrough output below `--threshold` is emitted as one JSON envelope `{ ok, envelope: "passthrough", passthrough: true, recipe: "wrap", command, exitCode, bytes, stdoutBytes, stderrBytes, stdout, stderr }` and nothing raw is written to stdout/stderr; the wrapped exit code is preserved. The wrapper is emitted only when the JSON-escaped envelope still fits `--threshold` (otherwise the bounded JSON summary plus spill is used); `bytes = stdoutBytes + stderrBytes` are the raw captured byte counts, `stdout`/`stderr` are redacted UTF-8 strings, `redacted: <n>` appears when secrets were scrubbed and `lossyUtf8: true` marks non-UTF-8 raw streams. Accepts `--format json` and `--format=json`; invalid values and non-program/non-recipe modes exit 2 with an exact usage message.
- Additive `savings: { rawBytes, sentBytes, avoided }` in real UTF-8 byte integers on program/`run_code` envelopes (CLI, `--serve-mcp run_code`, `lib.runProgram`, full and `--compact`) and `wrap` JSON payloads: `rawBytes` is upstream payload bytes (program) or captured raw output bytes (`wrap`), `sentBytes` is the delivered JSON byte length including `savings`, and `avoided = rawBytes - sentBytes`. Emitted only when `avoided > 0` (omitted for truncated/bounded envelopes and `wrap` passthrough), computed by `src/savings.mjs` (`computeEnvelopeSavings`), and independent of `stats.context`/`stats.tokens`.
- Additive top-level `code` (string) and `next` (literal remedy string) on error JSON envelopes when the error code is known (timeouts use `TIMEOUT`; unknown/non-code errors omit both; `describe_tool` `NOT_AVAILABLE` errors carry them too). `SpillSecurityError` gains code `SPILL_OUTSIDE`. Error remedies and compact `hint` prose now derive from a single map in `src/error-next.mjs` (`ERROR_NEXT` / `errorNext`), fixing the ghost `STATE_MAX_KEYS`/`STATE_MAX_BYTES` hint mapping (now `STATE_LIMIT_EXCEEDED`); `WRITE_PLAN_*` codes are mapped and `--verify-plan`/`--execute-plan` JSON errors carry top-level `code`/`next`.
- Docs, `--help`/`--help-all`, `schemas/compact-envelope.schema.json` and `types.d.ts` updated to match the additive envelope fields and point error-remedy prose to `src/error-next.mjs`; new tests in `test/p0-savings.test.mjs` and `test/p0-error-next.test.mjs`.
- `test` payload `failingTests` is now hard-capped at 4096 UTF-8 bytes of serialized JSON in addition to the 12-entry count bound: an entry that would overflow has its redacted assertion `message` trimmed with an ellipsis, entries that no longer fit are dropped and reported in `omittedFailingTests`, and the spill keeps the full output. New test in `test/p2-test-payload-bytes.test.mjs`.
- Docs/help/skills/`types.d.ts`/`schemas/compact-envelope.schema.json` document the `envelope` marker and `--format <json|auto>`; new test in `test/p1-envelope.test.mjs`.
- `mcp-code-mode init` now supports `pi` and `gentle-shell`: it writes the MCP entry and installs the self-contained guard extension to both `~/.pi/agent/extensions/mcp-code-mode-guard.js` and `~/.gentle-shell/agent/extensions/mcp-code-mode-guard.js` (rewrite mode by default, `--no-enforce` advisory, `--enforce-mode deny|rewrite`), so a fresh Pi or Gentle Shell session actually rewrites noisy bash calls instead of needing a separate `--setup`. `--doctor` reports per Pi-style agent the expected guard path plus `installed`/`enabled` booleans and warns on `modified`/`outdated`/`unreadable` guards.
- Recipe guard rules expanded (`src/recipe-rules.mjs`, generated extension): `npm|pnpm|yarn` `test:*`/`build:*` and other colon-named scripts (including multi-colon names such as `test:unit:ci` and `build:prod:us`), long `git log`/`git status` (quiet forms such as `git status --short` and `git log --oneline -n 20` stay untouched), recursive `grep -r` (wrapped with the `rg` preset), `gh` (bounded by its auto preset), plus the existing `git diff`, `docker logs`, `kubectl logs`, `journalctl` and build classes; unquoted shell `#` comments at valid token boundaries are ignored before operator splitting (preserving mid-word `#` and `${#var}`); compound shell commands (`|`, `&&`, `;`, redirects, `$(...)`) are classified from any noisy segment and blocked in rewrite mode with the suggestion wrapping only the matched segment, while internal errors still fail open.
- Added `--setup --guards-only` (`src/run.mjs`, `src/setup.mjs`) to install or repair only the Pi/Gentle Shell guard extensions without reading, creating, or modifying MCP config entries; `--doctor` and `setupGuardExtensions`/`probeGuardExtension` now emit `--setup --guards-only --agents <target>` (with `--force` when overwriting an existing guard). Forced guard updates create a `.bak-*` backup before `renameSync` and never touch symlink targets.
- New first-class `mcp-code-mode digest <file>` subcommand: one-file source digest in a single JSON envelope (`envelope: "json"`) of at most 4096 serialized UTF-8 bytes (`DIGEST_DEFAULT_MAX_BYTES`), reporting `exports`, top-level `signatures` with approximate cyclomatic `complexity`, `complexity: { total, max }` and `blocks` (marker lines plus the top-level declarations ranked by complexity, with `line`/`endLine` ranges to read); entries dropped by the cap are counted in `omitted` and `digestBytes` reports the exact serialized size. Language comes from the extension (`javascript`, `python`, `go`, `rust`, else `text`), comments and string literals are masked before decisions are counted (line scanner, not a parser), files over 2 MiB are read up to that limit with `truncated: true`, and usage/read errors exit `2` with `[codemode] digest: ...` on stderr. New module `src/digest.mjs`, tests in `test/p2-digest.test.mjs`, docs in `docs/cli-recipes.md`, `README.md`, the four `SKILL.md` files and `DigestEnvelope` in `types.d.ts`.
- Optional warm CLI daemon (P2 point 7: reuse one warm server process and loaded module graph across repeated CLI invocations; each CLI call still starts a short-lived Node client and imports the CLI before forwarding), additive and opt-in: `mcp-code-mode daemon start|stop|status|serve [--daemon-socket <path>] [--daemon-idle-ms <n>] [--json]` and `mcp-code-mode --daemon <args...>`, zero new dependencies (`node:net` over a Unix domain socket on POSIX or a named pipe on Windows, never TCP). One NDJSON request/response per connection (a second request line on the same connection is rejected with `DAEMON_BAD_REQUEST`, request capped at 1 MiB and its `env` object at 128 KiB, a stalled connection destroyed after 30 s, `stdout`/`stderr` capped at 4 MiB each with explicit `utf8`/`base64` framing and `stdoutTruncated`/`stderrTruncated`), per-endpoint token auth (`daemon-<hash>.token`, `0600`, written only after `listen` succeeds, created fresh with `O_EXCL` and never through a symlink or pre-existing entry, Windows DACL restricted to current user via `icacls` failing closed, compared in constant time, `DAEMON_UNAUTHORIZED` otherwise), `0700` socket directory (owner-only, uid-checked on POSIX) and `0600` socket (`DAEMON_BAD_DIR`/`DAEMON_BAD_PATH` reject symlinks, non-sockets and world/group-accessible directories), `O_EXCL` per-endpoint startup lock (`${tokenFile}.lock`, dead-PID/15 s TTL recovery) with post-lock re-probe before unlinking stale sockets, separate connect vs wall-clock job timeouts, FIFO queue (one job at a time, 16 waiting, `DAEMON_BUSY` beyond), detached `start` (pre-checking non-pipe paths for non-sockets before spawning), listener cleanup on token failure leaving rejected symlinks untouched, orderly `stop` (bounded 5 s wait plus final liveness probe, captured original `process.exit`), `status` JSON, idle exit (default `300000` ms, `0` disables), and byte-identical stdout/stderr/exit code for forwardable invocations (client and server reject `daemon`, `--serve-mcp`, `--http`, `hook-eval`, `print-hook`, `install-skill`, `init`, `setup`, `migrate`, stdin modes `-`/`--stdin`, and `--plugin-dir`/`CODEMODE_PLUGIN_DIR`/`MCP_CODE_MODE_PLUGIN_DIRS` with `DAEMON_FORWARD_REJECTED`; option-value-aware scanning avoids false matches on `--grep '--daemon'` / `--grep '--http'`). Without `daemon`/`--daemon`, behavior is unchanged. New module `src/daemon.mjs`, CLI wiring in `src/run.mjs` (`HELP_TOPICS.daemon`, `--json` allowlist), tests in `test/p2-daemon.test.mjs` (registered in `test:fast`), docs in `docs/cli-recipes.md`, `docs/pig.md`, `docs/security-threat-model.md`, `README.md`, the four `SKILL.md` files and `DaemonStatus`/`DaemonRequest`/`DaemonResponse` in `types.d.ts`.

## [2.45.1] - 2027-01-02

### Changed

- Version release.

## [2.45.0] - 2027-01-02

### Changed

- Version release.

## [2.44.0] - 2027-01-02

### Changed

- Version release.

## [2.43.1] - 2027-01-01

### Changed

- Version release.

## [2.43.0] - 2027-01-01

### Changed

- Version release.

## [2.42.1] - 2026-12-31

### Fixed

- `--mcp-config` stdio upstreams: `command`, every `args[]` entry and `cwd` now expand environment references (`${env:VAR}`, `${VAR}`, `$VAR`) at spawn time with the same resolver already used for `env` values and HTTP `headers`, so a config ported from a host that expanded `${VAR}` in its own `.mcp.json` (for example `"args": ["${OPENROUTER_BILL_DIFF_PATH}/bin/mcp.mjs"]`) starts unchanged. An unset variable fails closed with `MCP server "<alias>" command|args[i]|cwd references unset environment variable: <NAME>`; the file on disk is never rewritten and resolved values are never persisted.

## [2.42.0] - 2026-12-31

### Changed

- Version release.

## [2.41.0] - 2026-12-31

### Added

- `--serve-mcp` (stdio and `--http`) prints one `[codemode] no upstreams configured ...` line on stderr when it starts with no upstream source (`--mcp-config`, `--mcp`, `--plugins`, `--manifest`, `--plugin-dir`, `CODEMODE_MCP_CONFIG`, `MCP_CODE_MODE_PLUGIN_DIRS`, or `mcpConfig` in the config file), naming `--mcp-config <file>`, `examples/upstreams.example.json` and `--doctor`. `CODEMODE_QUIET=1` silences it; `--doctor` reports a flag-less entry as `AGENT_NO_UPSTREAMS`, while an `--mcp-config` file that declares no servers is caught only by the runtime line. `CODEMODE_PLUGINS=none` (the empty-list sentinel) does not count as a configured upstream.
- Docs (`README.md`, `docs/setup.md`, `--help`): troubleshooting note for a gateway entry with no upstreams — the gateway never reads the host's `.mcp.json`; move the servers into a separate file, pass `--mcp-config <absolute path>`, and keep the `code-mode` entry out of that upstream file.

## [2.40.2] - 2026-12-31

### Fixed

- Redaction (`src/redact.mjs`): redact userless credential URLs (e.g. `redis://:password@host:6379`) without touching `host:port` URLs, support standalone Fly.io tokens (`fo1_`/`fm2_`/`fm1r_`) and `_`/`-` in `sk_`/`rk_` keys, and preserve benign Git branch refs (`owner/fix/slug`) in the high-entropy slash-token filter.
- `fly-logs` wrap preset (`src/wrap-presets.mjs`): support Pino JSON records with string `level` fields (`error`, `fatal`, `warn`, `warning`, etc., case-insensitive) so structured error/warn logs are not silently dropped.
- Monorepo rules and `tsc` routing (`src/recipe-rules.mjs`, `src/recipes.mjs`): match repeatable Bun monorepo flags (`--cwd`, `--filter`, `-F`) before `test`/`build`/`check`, and route `tsc` / `bunx tsc` / `npx tsc` / `pnpm exec tsc` to `wrap --preset typecheck`.

## [2.40.1] - 2026-12-31

### Fixed

- Redaction (`src/redact.mjs`): include base64 `+`, `/`, and `=` in `whsec_` webhook secret redaction so secrets are never partially leaked, and bound `FlyV1` comma-separated token matching so trailing fields like `,status=failed` are preserved.
- `biome` wrap preset (`src/wrap-presets.mjs`): accept location-free formatting headers (e.g. `src/foo.ts format ━━━`) without `:line:column`.
- `fly-logs` wrap preset (`src/wrap-presets.mjs`): recognize lowercase Fly prefix severity labels (`[error]`, `[warn]`, etc.) and detect OOM/restart events on Pino `level: 30` records before discarding ordinary info logs.
- Tests (`test/round26-v240-universal-activation.test.mjs`): make `withTempDir` async and await its callback before directory cleanup.

## [2.40.0] - 2026-12-31

### Added

- Universal shell-output rule and skill v27 covering `bun test`, `bun check`, `bun run build`, `vite build`, `biome check`/`lint`, `fly logs`, `yarn test`, `tsc`, `docker logs`, and `kubectl logs`, plus an explicit catch-all for any verbose test, build, typecheck, lint, or log command.
- `NOISY_RULES` detection (and Pi/Gentle Shell guard sync) for `bun check` / `bun run check`, `bunx tsc` / `pnpm exec tsc`, `vite build` / `bunx vite build` / `npx vite build`, `biome check`/`lint`/`ci`, and `fly logs` / `flyctl logs`, emitting `--preset <name>` on wrap rewrites.
- Structured compact wrap presets (`src/wrap-presets.mjs`): `typecheck` / `bun-check` (grouped by `TSxxxx` code and file), `vite-build` (duration, chunk count, top 5 largest chunks, warnings/errors), `biome` (grouped by rule and file), and `fly-logs` (collapses Pino info and healthchecks; surfaces `level >= 40`, `alloc_id`, OOMs, and restarts).
- Redaction patterns for Stripe webhook secrets (`whsec_...`) and Fly.io tokens (`FlyV1 ...` / `flyv1_...`), with an explicit exemption for 32-char Chrome extension IDs (`^[a-p]{32}$`).
- PowerShell DX improvement: `test`, `build`, and `wrap` accept known commands directly without `--` (e.g. `mcp-code-mode test npm test`, `mcp-code-mode wrap --preset fly-logs fly logs -a app`) to avoid bare `--` being swallowed by npm's `.ps1` shim.

## [2.39.1] - 2026-12-31

### Changed

- Version release.

## [2.39.0] - 2026-12-31

### Changed

- Version release.

## [2.38.0] - 2026-12-31

### Changed

- Version release.

## [2.37.1] - 2026-12-30

### Changed

- Version release.

## [2.37.0] - 2026-12-30

### Changed

- Version release.

## [2.36.5] - 2026-12-30

### Changed

- Version release.

## [2.36.4] - 2026-12-30

### Changed

- Version release.

## [2.36.3] - 2026-12-30

### Changed

- Version release.

## [2.36.2] - 2026-12-30

### Changed

- **CI turnaround and release pipeline (`.github/workflows/ci.yml`, `package.json`, `.coderabbit.yaml`):** the macOS test job now runs on `macos-15-intel` instead of the arm64 `macos-latest` runner whose hosted queue repeatedly timed out jobs before they started; `prepublishOnly` is now `npm run pack:check` so `npm publish` no longer re-runs the full test suite a second time (the `Publish` workflow already runs it once explicitly); and a `.coderabbit.yaml` sets `profile: chill`, turns off the high-level summary, poem, review status and changed-files summary, collapses the walkthrough, and filters `test/fixtures/**`, `skills/**` and `CHANGELOG.md` out of automated review.

## [2.36.1] - 2026-12-30

### Fixed

- **`migrate --absorb-mcps` with a pre-existing `codemode` self-entry (`src/migrate.mjs`):** confirmed self-entries created by `--setup` / `init` are no longer rejected with `MIGRATE_CONFLICT` during `--dry-run` or `--apply`; they are kept in `keptDirect`, updated in-place only when other upstreams are absorbed, and return `noop` without writing or creating a backup when `absorbed.length === 0`. Removed the `alias === 'codemode' && args.includes('--serve-mcp')` fallback in `isSelfMcpEntry` so a foreign server named `codemode` with `--serve-mcp` is absorbed safely instead of spoofing self-identity, recognized `bun` alongside `node` for package-verified self scripts, filtered `buildJsonSelfEntry` inherited `env` to string values, and added actionable remedies to `MIGRATE_CONFLICT` for `--keep-direct codemode` and non-absorbable conflicts.
- **Hermetic test environment (`test/setup-env.mjs`, `bunfig.toml`, `package.json`):** added a shared preload clearing `MCP_CODE_MODE_*` and `CODEMODE_*` variables (preserving `CODEMODE_REQUIRE_QUICKJS`) and exporting `resetCodeModeEnv(env)` for both `node --test --import ./test/setup-env.mjs` and `bun test`.
- **Markdown list-only link recovery (`src/project.mjs`):** `projectFetchDocument` now retains discarded non-boilerplate Markdown link list lines (`>= 4` consecutive bullets) and falls back to extracting safe, deduplicated links from them only when the trimmed body yields zero links, preventing navbar/footer noise when inline body links are present.

## [2.36.0] - 2026-12-30

### Added

- **Tabular/SQL and Fetch projectors (`src/project.mjs`, `types.d.ts`):** `isTabularResult` and `projectTabularResult` detect homogeneous arrays of objects (including `{ rows }` / `{ data }` wrappers) and bound rows (`maxRows: 10`), columns (`maxColumns: 12`, or an explicit `columns` list) and cells (`maxCellChars: 160` + `…`), emitting `{ _projected: 'tabular', rowCount, shownRows, truncated, columns, omittedColumns?, totalColumns?, rows }` with every row validated and double projection guarded. `isFetchDocument` and `projectFetchDocument` trim long HTML/Markdown fetch documents in linear time (no backtracking regexes) to Title, URL, main sections and deduplicated Key links, with a fixed-point footer of exact length (`… (trimmed from N to M chars; full document in spill)`).
- **Anexo B guarantees preserved on every projector path:** `tools.mcp.*` inside `run_code` returns the raw upstream payload to the program (redaction is applied at the output boundary: envelopes, previews, spills and the projected result), `--no-spill` never projects (`noSpill` is forwarded in `src/lib.mjs`), and `--cache` never persists a value that redaction would alter (an entry redaction would alter is treated as a miss), so a warm cache never changes what the program sees; the pure-ARIA `projection` shape is unchanged.
- **`stats` v2 diagnostics (100 % local, no payloads — `src/telemetry.mjs`, `src/stats.mjs`, `src/run.mjs`, `src/mcp-server.mjs`):** telemetry schema v3 while still reading v1/v2 stores, sanitized call-source attribution (`classifyCallSource` / `summarizeCallSources`: `mcp-upstream`, `plugin`, `cli`; URLs and tokens collapse to `external`), schema-token estimates (`scanSchemaSavings`, `est. chars/4`) comparing harness direct configs against `upstreams.json` (`scanConfigs: false` by default in the API, `true` in the CLI), `stats --failures [--audit-log <file>]` aggregating sanitized failures from telemetry and an NDJSON audit log (symlinks rejected, bounded 16 MiB `readSync` read, malformed lines tolerated), failure attribution taken only from `outcome.envelope.error.toolName`, and deterministic actionable recommendations (`buildRecommendations`: `migrate --absorb-mcps --dry-run` hints and per-failure-code hints).
- **Harness Fit report (`scripts/harness-probe.mjs --report` / `--markdown`):** `buildHarnessReport` and `formatHarnessReportMarkdown` label every row without a non-skipped run as `Unmeasured`.
- **Offline deterministic task eval (`bench/task-eval.mjs`, `npm run bench:eval`):** 6 tasks run offline and report `pass@1` and median turns (`pass@1: 100.0% (6/6)`, median 1 turn in the reference run).
- **Program helpers and issue #37 fixes (`src/lib.mjs`, redaction / `spill.save`):** added the `execResult` helper, tightened redaction and `spill.save`, and fixed the reported issue #37 items.

### Fixed

- **UTF-8-safe truncation and trace cancellation:** truncation preserves UTF-8 boundaries, raw spill cleanup is guarded, failed traces are cancelled, and a pending call entry is cancelled by its exact token.
- **Review fixes on the tabular and fetch projectors:** every tabular row is validated instead of only the sampling window, the fetch footer loop reaches a fixed point with the exact trimmed length, `runFailure` attributes `sourceKind` / `sourceId` from `error.toolName` instead of `calls[0]`, and `readAuditFailures` reads through the bounded `readSync` loop.

## [2.35.0] - 2026-12-30

### Added

- **Native JS/TS test runners in `mcp-code-mode test` (`src/recipe-runners.mjs`):** the `test` recipe now also parses `vitest`, `jest`, `playwright` and `bun test` output into native runner counts and `failingTests` (`file:line`), next to `node --test`, `go test -json`, `pytest --junitxml` and `cargo test`. Package-runner prefixes (`npx`, `pnpm exec`, `yarn`, `bunx`) are unwrapped, `node --test` gets a TAP reporter, and `--rerun-failed` is offered only for runners where it is semantically equivalent (otherwise the failed targets are listed in the spill).
- **`wrap --preset auto` (`src/recipe-rules.mjs`, `src/recipes.mjs`):** a deterministic command-to-preset rule table picks the wrap preset for the command being wrapped when `--preset auto` is passed (a wrap without `--preset` keeps the generic defaults); explicit flags still win, and `--preset <name>` keeps working as before.
- **Transactional MCP absorption: `migrate --absorb-mcps` / `migrate --restore` (`src/migrate.mjs`, zero deps):** folds the other upstream MCP servers into a single `codemode` entry across the Claude Code, Codex CLI, Cursor and Gemini CLI configs. Dry-run by default (`--apply` writes), per-file `0600` backups outside the repository, atomic writes with automatic rollback (single- and multi-harness) on any post-write failure, `${env:VAR}` references preserved, alias collisions disambiguated instead of overwriting, literal secrets reported as `SECRET_LITERAL_DETECTED` without echoing the value, and a hard denylist for interactive-OAuth and bidirectional (Sampling/Roots/Elicitation) servers.
- **Triple anti-loop guard for absorbed upstreams:** a self fingerprint in the migrated entry, `MCP_CODE_MODE_SELF=1`, and a runtime `MCP_CODE_MODE_HOP_COUNT` counter enforced in the client so a codemode run never re-enters itself through an absorbed upstream.
- **Offline schema-token cost estimator (`--estimate-cost <file>`, `src/estimate-cost.mjs`):** reads a JSON or Codex TOML harness config, never spawns an upstream server, and reports per-server and total schema tokens against the ~15-tool break-even (the 5 static tools cost ~1.9k schema tokens).

## [2.34.0] - 2026-12-29

### Added

- **Streaming output normalizer for `wrap` (`src/wrap-normalize.mjs`, zero deps):** before clipping, the summary strips ANSI SGR/OSC and 2-char escapes, collapses carriage-return progress bars to their final state, dedupes consecutive identical lines with an explicit `×N` counter, and folds repetitive `node_modules`/`site-packages`/`dist-packages` stack frames while keeping the root error, app frames and the first vendor frame of each run. The spill keeps the full redacted raw output, `--diff` history compares normalized lines, passthrough mode is untouched, and the summary reports a `normalized` stats block when it changed something. Skill version 25 documents the behavior.
- **Core ARIA/Playwright projector (`src/project.mjs`, zero deps, exported as `@sontoriyama/mcp-code-mode/project` and from `/lib`):** folds static non-interactive ARIA branches into `… (N static nodes folded)` markers while keeping `role`/`name`/`ref`, interactive states and error nodes. `run_code` projects the LLM-facing envelope by default (`project: false` opts out) and adds a `projection: { kind, beforeChars, afterChars, foldedNodes }` block; `tools.mcp.*` inside the program still returns the raw payload. Redaction runs before the spill write and before projection, a projected run always keeps the raw redacted envelope in the `0600` spill, and `--cache` stores the raw redacted payload (redacted on write and read), never the projected view.
- **Reproducible E2E workflow benchmark (`npm run bench:e2e` / `bench/e2e-workflow.mjs`):** one offline command drives a realistic multi-tool workflow (mock Playwright ARIA snapshot, GitHub-like noisy JSON, noisy `node --test` run normalized by `wrap-normalize`, ARIA projection, redacted `0600` spill + BM25 `read_spill` search, controlled `destructiveHint` block) and prints JSON or Markdown with measured (`--provider anthropic|gemini` count_tokens) and estimated (`est. (chars/4)`) figures in clearly separated sections.
- **Feature obsolescence registry (`docs/feature-registry.md`) and 45-second demo script (`scripts/demo-45s.mjs`):** every key piece records the model limitation it compensates, how to re-test it and its last review, with a two-review removal rule; the demo script runs the README above-the-fold beats live offline (or with `--no-run`). README adds the explicit install threshold (~15 real tools) above the Quick Start.

### Fixed

- **`wrap` re-redacts the normalized output:** ANSI stripping can join fragments into a secret match, so the normalized text is scrubbed again before it feeds the summary and the `--diff` history (the spill keeps the full redacted raw). Python traceback continuations are only folded when they are deeper than their vendor frame, so an indented traceback keeps its final exception line.
- **A warm cache no longer changes what a program sees:** a cached entry that redaction would alter is treated as a miss and refetched, and a value redaction would alter is never written to the disk cache, so a cold and a warm cache return the same raw value.
- **ARIA projector keeps cycles projected:** circular references resolve to the projected copy instead of the raw snapshot, and shared objects stay projected at every occurrence.
- **E2E benchmark is deterministic on Node 20/22:** the noisy fixture runs with `--test-reporter=spec` and records its progress bar verbatim, so the carriage-return collapse is measured on every Node version; the test-runner output is reported in its own section and no longer counted in the direct-payload comparison.
- **Declarations, docs and demo:** `types.d.ts` declares `projectEnvelopeResult` and `RunProgramConfig.project`, the `./project` export carries a `types` condition, the feature registry names a valid deferred-catalog re-test command, and the demo clears `CODEMODE_MANIFEST`/`CODEMODE_SANDBOX`.

## [2.33.1] - 2026-12-29

### Documentation

- **Runtime invariant audit (`docs/harness-audit.md`):** maps `v2.33.0` against 9 agent-harness components (Tools, Loop, Environment, Context, Memory, Verification, Permissions, Observability, Evals) with verified code/test links, published break-even limits and negative probes, deliberate control-plane rejections, an explicit component obsolescence registry (I2), honest framing of unmeasured `pass@1` task evals (I1), and self-contained local reproduction commands.
- **`README.md` 30-second review block and CI breakdown fix:** adds a 5-row "Technical review in 30 seconds" summary table, aligns the CI matrix wording with `.github/workflows/ci.yml` (`14 CI jobs`: `7 test` + `2 bun-test` + `1 pack-smoke` + `2 pack-binary` + `2 quickjs-sandbox`), and links `docs/harness-audit.md` and `docs/security-threat-model.md` under Security & Architecture.

## [2.33.0] - 2026-12-28

### Added

- **Optional `himalaya` example plugin (`examples/plugins/himalaya/index.mjs`):** opt-in reference plugin (`--plugin-dir examples/plugins/himalaya himalaya-triage`) for strictly read-only email triage over `himalaya v3 --json`: defaults to `INBOX` (or `HIMALAYA_DEFAULT_MAILBOX`), accepts an optional `--preset jobs`, never passes `--seen`, strips HTML, quoted replies, EN-ES footers and tracking URLs, reports `skippedBytes` and token savings, exposes `himalaya.{mailboxes,list,search,read,scan}`, and spills cleaned bodies to disk.
- **`--agents-rule [path | --global [--agents <csv|all>]] [--dry-run]`:** non-destructively inserts or updates the short shell-output rule block (`<!-- mcp-code-mode:start -->` ... `<!-- mcp-code-mode:end -->`) in `AGENTS.md`, a custom file, or the detected global harness instruction files (`claude`, `codex`, `gemini`, `antigravity`, `opencode`), preserving all existing content verbatim with an atomic write and a backup. `--agents` with `--agents-rule` requires `--global`, and `--global` is rejected elsewhere.
- **Quiet presets `lint`, `rg`, `git-status` and `kiri`:** `wrap --preset` gains a linter/typechecker filter, a text-search match filter (`4096` threshold, `300`-char lines), a `git status`/branch summary filter, and `kiri` for Kiri's own CLI. Kiri is a drop-in Docker engine, so docker commands and presets keep working through its context; the shared classifier now also rewrites `kiri logs` and `kiri diag logs`/`dump` to `wrap`.

### Changed

- **Slim skill and server instructions carry the shell rule:** the skill descriptions (skill version 24) and the MCP `server_instructions`/`run_code` description state the raw-shell rule (`npm test`, `node --test`, `git diff`, `git log`, `gh`, `kubectl`, ...) and route to `mcp-code-mode test -- <cmd>`, `wrap --preset <p> -- <cmd>` or `run_code` + `spill.grep()`, while the slim skill stays within its size budget and keeps a compact Windows `.cmd` note.

### Fixed

- **MCP duplicate self-healing in `--setup`:** JSON (Claude/Codex/Gemini), Chatbox `mcpServers` arrays and TOML configs are scanned for alternate or duplicate `mcp-code-mode` entries. Without `--force` a conflicting or duplicate config is refused with a message naming the keys; `--force` replaces and deduplicates them into `mcp-code-mode` and reports `removedDuplicates`; `--doctor` warns `AGENT_DUPLICATE_MCP_ENTRY` with the rerun command.
- **`verify-pack` parses npm 11 `npm pack --dry-run --json` output:** npm 11 prints an object keyed by package name instead of an array, and CLI chatter can precede the payload; the parser scans at most 32 line-initial bracket candidates and keeps the first entry carrying `files`, `name` and `entryCount`.

## [2.32.0] - 2026-12-28

### Added

- **`wrap --preset <name>` (round 12):** named defaults for one noisy command family — `git-diff`, `git-log`, `gh-log`, `npm-build`, `docker-logs`, `kubectl`, `terraform`, `cloud-json`, `curl-v`, `sql`, `journal`. Each fixes threshold, head/tail size and line filter; explicit `--threshold`/`--grep`/`--head`/`--tail`/`--max-line-chars` flags always win, an unknown preset fails with exit code 2, and `--preset` outside `wrap` keeps its existing `read` meaning.
- **Guard coverage for large git output:** the shared classifier now rewrites `git diff`, `git show` and `git log -p`/`--patch` to `wrap` alongside `docker logs`, `kubectl logs` and `journalctl`, while already-quiet forms (`--stat`, `--numstat`, `--shortstat`, `--name-only`, `--name-status`, `--check`, `--no-index`, `--output`, `-q`) stay untouched. A plugin rule declared with `match()` now takes precedence over the built-in defaults, so the `git-diff` plugin keeps owning `git diff`.
- **Quiet-flag table** in `SKILL.md` (all targets, skill version 23) and `README.md`: the noise-reducing flags per command family, with the usage shares explicitly labelled as estimates.

### Fixed

- **Incomplete or foreign `params._meta` is tolerated:** a `tools/call` or `tools/list` whose `_meta` lacks `io.modelcontextprotocol/protocolVersion`/`clientCapabilities` (or carries unrelated keys such as `progressToken`) now falls back to the legacy path instead of answering `-32602`, which broke Kilo and qwen-code. An explicitly declared, unsupported `protocolVersion` still returns `-32022`.
- **Antigravity CLI MCP config path:** the `antigravity-cli` setup/doctor target writes and verifies `~/.gemini/config/mcp_config.json` (the file `agy` actually reads) instead of `~/.gemini/antigravity-cli/mcp_config.json`.

## [2.31.0] - 2026-12-28

### Added

- **Optional external plugins (round 11n):** `--plugin-dir <dir>` (repeatable) and `MCP_CODE_MODE_PLUGIN_DIRS` load explicit existing plugin paths with `import(pathToFileURL)`; a directory resolves to its `index.mjs` and a direct `.mjs`/`.js` file is accepted. Each plugin exports `{ name, tools, recipes, rules, piRules }`: `tools` register under `<name>.<tool>` in the registry (CLI, MCP server and SDK), `recipes` add `<recipeName>` recipes runnable from the CLI with their own `--help`, `rules` (`{ recipe, re, suggest?, canRewrite? }` or `{ recipe, match(segment) }`) extend `classifyNoisyCommand(cmd, { extraRules })` and the enforce hook, and `piRules` provides JSON-rule metadata for local Pi guard rules. Built-in `BUILTIN_PLUGINS` and `--plugins` opt-in are unchanged; plugin names colliding with built-ins, recipe names colliding with built-ins or another plugin, and patterns over 1000 characters or using nested or chained greedy quantifiers (`(a+)+`, `a++`) are rejected, and built-in noisy rules take precedence over external `rules`. `config.pluginDirs` exposes the same loader in the SDK, and under `--sandbox quickjs` external plugins are rejected unless `--allow-cli-plugins` is passed — before any plugin module is imported.
- **Hardened `git-diff` example plugin (`examples/plugins/git/index.mjs`):** opt-in reference plugin (`--plugin-dir examples/plugins/git`) exercising `tools.git.diffSummary` (`readOnlyHint: true`), the `git-diff` recipe, tokenized `rules`, and `piRules`. Enforces a strict read-only git flag allowlist, hardened git prefix (`--no-pager`, `-c diff.external=`, `-c core.fsmonitor=false`, `-c core.quotePath=false`, `--no-ext-diff`, `--no-textconv`, `--no-color`), sanitized `GIT_*` environment, transparent `omittedNoise` accounting for lockfiles/minified files, per-file hunk headers, and redacted `0600` spill.
- **Host interrupt signal name is bridged for recipes:** Node does not always pass the signal name to signal listeners, so the recipe host-signal bridge now registers one named listener per signal (`SIGINT`/`SIGTERM`) and keeps the exact name in `hostInterrupt.signal` for built-in and external recipes.
- **Optional local Pi guard rules:** the generated Pi/Gentle Shell extension reads `MCP_CODE_MODE_PI_RULES_FILE` at runtime (`{ "rules": [{ "recipe", "pattern", "flags"?, "suggestedCommand"? }] }`, `$1..$9` captures), reloads them when the file identity changes (mtime/size/inode/ctime, opened and stat'ed on the same descriptor, bounded to 1 MiB), skips invalid or nested-greedy-quantifier patterns individually, fails open on a missing or malformed file, and never embeds them in the generated source; built-in rules take precedence over local ones.

## [2.30.0] - 2026-12-27

### Added

- **Automatic recipe guard in every harness (round 11L):** the noisy-command detection/rewrite rules moved to `src/recipe-rules.mjs` (single source of truth, re-exported by `hook-enforce.mjs`). `mcp-code-mode init` now installs the `PreToolUse` hook in `rewrite` mode by default for `claude` and `codex` (gemini stays advisory); `--no-enforce` restores the advisory-only hook and is rejected when combined with `--enforce-mode`. Pi and Gentle Shell get a self-contained `tool_call` extension (`<home>/agent/extensions/mcp-code-mode-guard.js`) written by `--setup` for the `pi` and `gentle-shell` targets: it rewrites noisy `bash` test/build/log commands to `mcp-code-mode test|build|wrap -- <cmd>`, blocks what it cannot safely rewrite, honours `CODEMODE_ENFORCE=0`, and never touches already-wrapped commands or `--no-*` flags. `--doctor` reports the guard per harness (`guards`, `shellHooks`) and warns when a detected harness has no guard, an advisory-only guard, or a supported shell hook that is not configured (Cursor is detected read-only, its config is never written).

## [2.29.0] - 2026-12-27

### Added

- **`stats --since <epochMs|ISO>` — savings for a time window:** the local telemetry store keeps its flat aggregate and adds an additive, bounded per-run ledger (500 entries, oldest dropped, schema v2 with tolerant sanitize so v1 stores still load). `readLocalSavingsSummary({ sinceMs })` sums only ledger entries at or after the cutoff and returns `sinceMs`/`since`/`samples`/`note`, `buildStatsReport` exposes those window fields only when `--since` was passed (unwindowed output stays byte-for-byte unchanged), and the CLI accepts `--since <value>`/`--since=<value>` for `stats|gain` only, rejecting invalid values or other modes with exit 2. Runs recorded before this release carry no per-run timestamps, so a window reports them via `note` instead of NaN (and a window older than the last 500 runs says so). Documented in `stats --help`, `--help-all` and README.
- **`read_spill({ query, mode: "bm25" })` — BM25-ranked spill search in one call:** `read_spill` accepts `mode: "grep"` (default) or `mode: "bm25"` (alias `rank: true`, declared in the input schema) and, for the bm25 mode, returns `{ matches: [{ index, score, text, offset }], total, query, returned, truncated }` using the same ranking as `spill.search`, capped by `maxMatches` (default 50, max 500) and keeping the spill-directory containment. BM25 queries are bounded before ranking on the dispatcher thread (max 32 terms and 2048 chars), and the complete serialized payload — query and hint included — is kept within 20,000 chars on every path (drop lowest-ranked matches, then trim text). `mode: "bm25"` without a query fails with a clear validation error and `all: true` stays grep-only. The schema gains `mode` (enum `grep|bm25`), `schemas/spill-result.schema.json` documents both the base `spill.search` result and the MCP `SpillSearchMcpResult`, and the multi-word zero-match hint now points at `read_spill({ query, mode: "bm25" })` instead of a second `run_code` roundtrip.

### Changed

- **`execTool`/`execJson` message keeps the stdout cause when stderr also has output:** with both streams non-empty, the message composes the first stdout line (the program's own cause), the first stderr line and the last stderr line instead of dropping stdout whenever stderr was non-empty; single-stream failures keep bounded first-and-last selection, and the `(code:N)`/`(killed:SIG)` suffix, the win32 ENOENT hint, and `ToolCallError.stdout`/`stderr`/`exitCode` are unchanged.
- **Actionable hints on MCP subcall timeouts and unknown tools:** stdio, HTTP and SSE subcall timeouts now carry a hint naming the upstream `timeoutMs` config or request `opts.timeout` and noting that an upstream may ignore `notifications/cancelled` and stay busy (`--subcall-timeout-ms` stays a separate quota deadline), and the stdio error sets `timedOut: true`; unknown-tool errors in `run_code` point at `await listTools(...)`; recipes that need `-- <cmd>` and `invalid jsonArgs` now mention that the Windows PowerShell `.ps1` shim swallows a bare `--` (quote it or use `mcp-code-mode.cmd`).
- **`wrap` seeds a baseline and keeps `--diff` history authoritative; first `--diff` reports `baseline: true`:** a plain `wrap` run above the threshold seeds a baseline only when no history exists yet, while `--diff` runs always update the history, so a `--diff` comparison is against the last `--diff` run or the initial qualifying plain-wrap baseline (an existing history record is never overwritten by a plain wrap, including when its existence cannot be established or the lock is not acquired; history failures surface as `historySaveFailed` on both diff and plain responses); when there is no history at all, the diff payload carries `baseline: true` with `hasPrevious: false` and the snapshot under `baselineFailing` instead of calling every failure `new`.
- **`init --dry-run` speaks in the future and a missing host probe is a skip:** dry-run summaries print `would-add`/`would-write`/`would-update`/`would-merge` for planned changes while conflicts that init refuses without `--force` stay `differs`, and `probe=not-installed` is reported as `skipped(not-installed)` with `probeSkipped: true` without turning `init` into a failure.

## [2.28.0] - 2026-12-27

### Changed

- **`read_spill({ query })` points at BM25 search when a multi-word regex returns nothing:** when a query has two or more whitespace-separated words and finds zero matches, the result carries a `hint` suggesting `spill.search(<query>)` inside `run_code` (BM25 relevance ranking). Single-word queries and queries that do match stay unchanged, and `all: true` behaves the same across spills. The payload still respects the grep payload cap.

## [2.27.0] - 2026-12-27

### Added

- **`--doctor` reports `mcp-code-mode --serve-mcp` entries with no upstream flags:** `AGENT_NO_UPSTREAMS` is an advisory warning (never fails `--doctor`) that lists the agent entries running `mcp-code-mode --serve-mcp` without `--mcp-config`/`--mcp`/`--plugins`/`--manifest`, the cause of an empty `tools.*` in `run_code`, and points at the fix. `describeMcpEntry` exposes the same finding as `noUpstreams: true` for JSON and TOML entries; other commands or a `--serve-mcp` swallowed as another flag's value are never flagged. The compact projection keeps the warning and its fix within budget.

## [2.26.0] - 2026-12-27

### Changed

- **`execTool`/`execJson` error message keeps the real cause:** `formatExecErrorDetail` composes the first non-empty output line (the cause) with the last one (the detail), keeps the `(code:N)`/`(killed:SIG)` suffix and the win32 ENOENT hint, and clips each line to 200 chars. `ToolCallError` also exposes the full captured `stdout`/`stderr`, which until now were only reachable through `err.cause`.
- **`--doctor --compact` stops listing per-target config noise:** `agents` no longer counts `differs`/`unsupported`; they fold into a single `agentsDrift` counter, so an untouched machine does not look broken while drift stays visible. The full report is unchanged.

## [2.25.0] - 2026-12-27

### Added

- **`spill.search(query, { limit?, offset?, name?, path? })` — BM25-ranked spill search:** pure JavaScript (zero dependencies, deterministic, no network, nothing new persisted) that ranks spill lines by relevance instead of file order and returns `{ matches: [{ index, score, text, offset }], total, query }` with UTF-16 offsets into the spill text. Available inside `run_code` / `--serve-mcp`, under `--sandbox quickjs`, and from the CLI: `mcp-code-mode spill.search <query> [--limit <n>] [--offset <n>] [--name <file> | --path <file>] [--json]`. Same containment as `spill.read` / `spill.grep`; a spill over 4 MiB fails fast with a clear limit error, and `spill.grep` / `spill.read` are unchanged.
- **`npm run bench:search`:** `bench/spill-search-bench.mjs` compares `spill.grep` against `spill.search` on a 62 KB spill. On that fixture grep finds 0/5 relevant top-5 hits (~361 tokens) while search finds 5/5 (~273 tokens); the benchmark is measurement only and reports its verdict without failing.

### Documentation

- `README.md` and `docs/cli-recipes.md` document `spill.search` with real output and the bench numbers (sell the ranking only where the bench wins).
- Regenerated `SKILL.md` and `skills/*/SKILL.md` (`skill_version` `21`) for `spill.search`.

## [2.24.0] - 2026-12-27

### Added

- **`mcp-code-mode --setup --agents gentle-shell`:** writes `~/.gentle-shell/agent/mcp.json` (Gentle Shell keeps its own isolated home and does not read `~/.pi/agent/mcp.json`) and is auto-detected when `~/.gentle-shell` exists.

### Fixed

- **`stats` / `gain --help` (and `--help stats|gain`):** prints the command own help text instead of failing with `stats cannot be combined with --help`. Other mode flags (`--version`, `--doctor`, ...) still exit 2.
- **`stats` with an inherited `CODEMODE_SANDBOX`:** only an explicit `--sandbox` flag is rejected with `--sandbox cannot be combined with stats`; an environment value (`CODEMODE_SANDBOX=quickjs`) no longer breaks the read-only report.
- **Read-only `stats` spill scan:** `spill.list` / `stats` validate a managed spill directory without `chmod`ing it (permission repair stays on the write path).
- **Truncated spill scan in `stats`:** when more than 500 spill files are present, the human summary labels the live file/byte counts as a lower bound (JSON already reports `spill.truncated: true`).

### Documentation

- `README.md` and `docs/setup.md` document the `gentle-shell` target.

## [2.23.0] - 2026-12-27

### Added

- **`mcp-code-mode stats` report (alias `gain`, `--json`):** prints the local, per-workspace savings ledger as an upper bound in tokens and estimated USD (compact + spill), alongside the runs counted and the disabled-state hint when tracking is off. `--json` emits the same report as machine-readable JSON, and the ledger is stored locally per workspace.
- **Native packaging manifests:** ships `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` (Claude Code marketplace) and `gemini-extension.json` (Gemini CLI extension), all pinned to the package version and carrying the `codemode` MCP server entry.

### Changed

- **README:** shows the real `stats` output, adds a `## Trust & Security` section, documents the native Claude Code and Gemini CLI installs, and tightens the hero wording.

### Documentation

- Updated `README.md` and regenerated `SKILL.md` / `skills/*/SKILL.md` (`skill_version` `20`) for the `stats` command and native installs.

## [2.22.0] - 2026-12-27

### Added

- **Unified `mcp-code-mode init` command (`src/init.mjs`):** one command writes the MCP entry, the slim skill (`claude` and `codex`) and the `PreToolUse` hook per host (`gemini` stays advisory-only and gets no skill because `~/.gemini/skills` belongs to Antigravity), then runs the `--doctor` live hook probe and prints one summary line per host. `--json` prints the report, `--enforce-mode deny|rewrite` selects the hook mode, `--dry-run` writes nothing, `--force` replaces conflicting entries with backups, and repeated runs are idempotent. `init` refuses to rewrite symlinked host settings files, rejects program flags (`-e`, `--code`, `--body-file`, `-`, `--stdin`) with a usage error, and drops the redundant `hosts` alias from its report.
- **Fast `--hook-eval <claude|codex>` entry (`src/hook-eval-cli.mjs`, `src/cli.mjs`, `src/run.mjs`):** the `mcp-code-mode` bin now routes through `src/cli.mjs` so `--hook-eval` only loads `hook-enforce.mjs` instead of the heavy CLI module graph; mixed flags fall back to `src/run.mjs` so parse errors stay byte-identical to the full CLI. The hook-eval CLI writes its decision synchronously, tolerates `EPIPE`, destroys `stdin` when the 256 KiB cap is exceeded, and sets `exitCode` instead of calling `process.exit` from the exported runner.

### Changed

- **README 15-second pitch and honest comparison:** added a short pitch and a comparison against `rtk` and `context-mode` that states what `mcp-code-mode` does and does not do.
- **Hook messaging and bin entries:** the `rewrite` hook message names the `CODEMODE_ENFORCE=0` bypass in one line, enforce hooks keep the literal `Bash` matcher, no sub-50 ms cold-start claim is made, and the new bin entries are executable (`100755`).

### Documentation

- Updated `README.md` (pitch, comparison, `init` / `--hook-eval` references, `--doctor` and envelope version samples), `SKILL.md` / `skills/antigravity/SKILL.md` / `skills/commandcode/SKILL.md` regenerated from `src/skills-source.mjs`, and added `test/round11d-init.test.mjs` (registered in `npm test`).

## [2.21.1] - 2026-12-26

### Fixed

- **`node --test` YAML block scalar error messages (`src/recipe-runners.mjs`):** `parseNodeTest` now reads indented lines following YAML block scalar headers (`error: |-`, `|+`, `>`, etc.) instead of returning the literal header token (`"|-"`) as `message`. Empty blocks yield `null`, indented `...` lines stay in the body (the block ends on indentation, not on a `...` prefix), secrets in the body pass through `scrubFn` while the original line breaks are intact so newline-sensitive patterns still match before the block is collapsed into one summary line, and nested `location:`/`error:` text inside the indented block does not overwrite test metadata.
- **Escaped Windows backslashes in TAP `location:` (`src/recipe-runners.mjs`):** `parseLocation` now unescapes doubled backslashes (`\\` → `\`) before normalizing `\` → `/`, avoiding malformed paths such as `C://proves//...`.

### Changed

- **Enforce classifier covers `gh run view --log` / `--log-failed` (`src/hook-enforce.mjs`):** routes GitHub Actions run log dumps to recipe `gh-ci` (`mcp-code-mode gh-ci`, or `mcp-code-mode gh-ci <owner/repo>` when `-R`/`--repo` is present) with `canRewrite: false` so `rewrite` mode always falls back to `deny` (since `gh-ci` does not accept `-- <cmd>`). Matching is token-based, so `--template`/`--jq` values that merely contain log text stay unmatched; inherited `-R`/`--repo`/`--hostname` flags are recognized before `run view` as well as after it, and `[HOST/]OWNER/REPO` values are preserved in the suggestion. Ordinary `cat` of log files stays intentionally unmatched.

### Documentation

- Documented the PowerShell `mcp-code-mode.ps1` shim caveat with bare `--` (quote `'--'`, invoke via `cmd /c`, or run `node src/run.mjs`) and the `gh run view --log` / `--log-failed` enforce rule in `docs/cli-recipes.md`, `README.md`, and `SKILL.md` / `skills/*/SKILL.md` (`skill_version` `19`).

## [2.21.0] - 2026-12-26

### Added

- **Optional `PreToolUse` enforcement (`src/hook-enforce.mjs`, `src/run.mjs`):** added `--enforce` and `--enforce-mode <deny|rewrite>` to `--print-hook <claude|codex>` plus the `--hook-eval <claude|codex>` stdin→stdout evaluator. Default advisory output without `--enforce` remains byte-for-byte identical for `claude` and `gemini`. Uses a narrow, conservative noisy-command classifier (test, build, and verbose log commands only; never intercepts all Bash; skips already-wrapped `mcp-code-mode` commands; falls back to `deny` on compound shell operators in `rewrite` mode; `CODEMODE_ENFORCE=0` bypasses). Codex deny exits with code `2` and never emits `ask`.
- **Live hook probe in `--doctor` (`src/doctor.mjs`, `src/hook-enforce.mjs`):** probes installed Claude and Codex `PreToolUse` hooks with a live noisy sample payload (`npm test`) and reports `verified`, `advisory-only`, `failed`, or `not-installed` (plus `hooks` summary in `--doctor --compact` and `HOOK_LIVE_PROBE_FAILED` warning on failure).

### Documentation

- Documented enforcement value proposition vs native harness caps (Claude Code >25k tok/50k chars file cap; Codex ~10k tok truncation), limits (conservative list, deterministic only while active and healthy, no absolute guarantee), Claude Code fail-open default and `onFailure: "block"` (v2.1.295+), and Codex constraints (`ask` unsupported, hash-based trust review, manual install without public plugin lifecycle hooks) in `README.md`, `docs/cli-recipes.md`, and `SKILL.md` / `skills/*/SKILL.md` (`skill_version` `18`).

## [2.20.0] - 2026-12-26

### Security & Hardening

- **TOCTOU-safe `args.jsonl` loading in `mcp-batch` (`src/recipes.mjs`):** opens the batch input with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` on POSIX (refusing `ELOOP` / symlinks / FIFOs without blocking) and validates the opened descriptor via `fstatSync(fd).isFile()`. On Windows (where `openSync` lacks atomic `O_NOFOLLOW`), combines `lstatSync` with post-open `fstatSync(fd).isFile()` and documents the OS limitation in `docs/security-threat-model.md`.
- **Backpressure termination in `spawnRecipeCommand` (`src/recipes.mjs`):** when `stdout` or `stderr` exceeds `RECIPE_MAX_OUTPUT_BYTES`, destroys `stdin`/`stdout`/`stderr`, kills the child process tree (`SIGTERM` + POSIX `SIGKILL` escalation after `ABORT_KILL_GRACE_MS`, or `taskkill /T /F` on Windows), and resolves with `truncated: true`, `outputTruncated: true`, and a non-zero exit code.
- **Streaming spill writer for `mcp-batch` (`src/spill.mjs`, `src/recipes.mjs`):** added `createSpillStreamWriter` so `mcp-batch` serializes, redacts, truncates (`RECIPE_MAX_RESULT_CHARS`), and flushes each response to disk incrementally as chunks complete instead of materializing all raw responses in memory before enforcing `RECIPE_MAX_SPILL_CHARS`. Preserves valid JSON on truncation, cancellation, degraded spill directories, and `--no-spill`.

### Documentation

- Updated `docs/security-threat-model.md`, `docs/cli-recipes.md`, `README.md`, `package.json`, `server.json`, and `SKILL.md` / `skills/*/SKILL.md` (`skill_version` `17`).

## [2.19.0] - 2026-12-26

### Added

- **`wrap --diff` history comparison (`src/recipe-history.mjs`, `src/recipes.mjs`, `src/run.mjs`):** keys history by canonical `cwd` and command under `<spillDir>/history/` (`0700` dir, `0600` atomic files, symlink/size guarded, skipped when `--no-spill` is set). Compares redacted matching lines as `new`, `fixed`, `stillFailing` (with consecutive `runs`), `notRun`, and `flaky`, returning a single-line English `summary` (`identical to previous run: same N failure(s)`) when unchanged while preserving `exitCode`.
- **`test --rerun-failed` (`src/recipe-runners.mjs`, `src/recipes.mjs`, `src/run.mjs`):** persists redacted failing tests from `test --` runs and re-runs only those failures using safe, shell-free per-runner filter args (`node --test`, `go test`, `pytest`, `cargo test`), falling back to the full command (`fallbackFullCommand: true`) for unrecognized runners.
- **Native test-runner summaries in `test --` (`src/recipe-runners.mjs`):** detects `node --test`, `go test -json`, `pytest` (including `--junitxml`), and `cargo test` to report `runner`, native `passed`/`failed`/`total` counts, and redacted `failingTests` entries with `file:line`. Unrecognized commands keep the existing envelope unchanged.

### Documentation

- Updated `README.md`, `docs/cli-recipes.md`, `wrap --help`, `test --help`, and `SKILL.md` / `skills/*/SKILL.md` (`skill_version` `16`).

## [2.18.0] - 2026-12-26

### Added

- **`wrap` summary budget flags:** added `--head <n>` (default `10`, max `200`), `--tail <n>` (default `10`, max `200`), and `--max-line-chars <n>` (default `300`, max `4000`) to `mcp-code-mode wrap` (and `maxLineChars` option to `summarizeWrapOutput`). Defaults remain unchanged (`10`/`10`/`300`).

### Changed

- **`wrap` default grep matches TAP `not ok`:** expanded `WRAP_DEFAULT_GREP` from `error|fail|warn` to `error|fail|warn|\bnot ok\b` (case-insensitive, bounded by `maxMatches = 12`) so both top-level and indented TAP subtest failures are captured.

### Documentation

- Split the six one-line CLI recipes (`test`, `build`, `gh-prs`, `gh-ci`, `mcp-batch`, `wrap`) out of `docs/recipes.md` (which now focuses on `--serve-mcp` host recipes) into `docs/cli-recipes.md`. Updated `README.md`, `docs/pig.md`, `wrap --help`, and `SKILL.md` / `skills/*/SKILL.md` (`skill_version` `15`).

## [2.17.0] - 2026-12-26

### Added

- **Automatic command wrapper (`mcp-code-mode wrap -- <cmd> [args]`):** passes stdout and stderr through directly (no JSON wrapper, no spill file, original line endings and raw bytes preserved, including non-UTF-8 output) when the combined output fits under `--threshold` (default: `8192` bytes), redacting secrets unless `--redact=off` is passed. Above the threshold (or when one stream exceeds the 8 MiB capture cap, in which case the spill holds only the captured output and the summary sets `outputTruncated: true`), writes the captured redacted output to the spill directory and prints a compact JSON summary with `head`, `tail`, `counts` (`lines`, `matches`), case-insensitive `--grep` matches (default `error|fail|warn`), `omittedMatches`, and the `spill` path; when the combined output exceeds the 8 MiB spill-save limit the spill write fails and `spill.path` is `null` with `spillDegraded: true`. Excerpts are derived only after redacting the complete combined output, so multiline secrets (quoted values, PEM blocks) never leak into the summary. Preserves the command exit code in both modes, force-kills a `SIGTERM`-trapping child after a 2 s grace period when the deadline expires, strips `MCP_AUDIT_HMAC_KEY(S)` from children, records a `recipe.wrap` audit receipt when `--audit-log` is set, and honours `--no-spill`, `--timeout-ms`, and `--max-items`.

### Documentation

- Added `wrap` to `README.md`, `docs/recipes.md`, `docs/pig.md`, `SKILL.md` / `skills/*/SKILL.md` (`skill_version` 14), and `wrap --help`.

## [2.16.0] - 2026-12-26

### Added

- **One-line CLI recipes (`src/recipes.mjs`, `src/run.mjs`):** five positional subcommands that avoid writing a program for the daily jobs. `mcp-code-mode test -- <cmd>` runs a test command and prints only failures, counts and the spill path while preserving the exit code of the command; `mcp-code-mode build -- <cmd>` prints only error and warning lines; `mcp-code-mode gh-prs [repo]` lists open pull requests with number, title, checks, review decision and last activity; `mcp-code-mode gh-ci [repo]` lists recent workflow runs with the failed jobs of failing runs; `mcp-code-mode mcp-batch <server> <tool> <args.jsonl>` calls one MCP tool per JSONL line and reports ok/error counts. Every recipe has `--help`, accepts `--max-items <n>`, redacts its summary and its spill, writes the full output to the spill directory, and appends an audit receipt (`recipe.<name>`) when `--audit-log` is set.

### Fixed

- **Recipe hardening from the PR #15 review (`src/recipes.mjs`, `src/run.mjs`):** `mcp-batch` enforces the CLI policy (allow/deny lists, readonly and destructive annotations) and per-run quotas before each JSONL row reaches the upstream, records an `error` audit receipt when the requested work fails, and stops dispatching remaining lines on a host interrupt or `--timeout-ms`, marking the payload and spill partial; recipe children never inherit `MCP_AUDIT_HMAC_KEY(S)`, run through the shared Windows batch launcher, decode UTF-8 across chunk boundaries, keep draining a capped pipe, and are torn down as a process tree on signals; `--no-spill` skips recipe spills and `--validate`/`--dry-run` are rejected for recipes; redaction runs before clipping in the recipe command label and every `gh-prs`/`gh-ci` summary string; `gh-ci` marks an unavailable failed-job lookup instead of reporting an empty list and spills the enriched job names; truncated `mcp-batch` entries stay valid JSON.

### Documentation

- `README.md` gains a `One-Line Recipes` table and `docs/recipes.md` documents each recipe with examples and the measured 60-PR size reduction.

## [2.15.1] - 2026-12-26

### Fixed

- **Preserve invocation `argv0` when spawning canonical executables (`src/core.mjs`, `src/mcp-client.mjs`):** `buildSpawnSpec` now retains the resolved invocation path as `argv0` (for non-batch targets), `execTool` spawns via `child_process.spawn` directly (since Node's `execFile` silently drops `options.argv0`) while preserving `execFile` semantics (`maxBuffer`, `timeout`, `AbortSignal`, Windows batch tree termination), and `McpStdioClient` forwards `argv0`. Fixes executables such as virtualenv Python that inspect `argv[0]`.
- **Resolve relative `PATH` entries against the child working directory (`src/core.mjs`):** `resolveExecutable` now resolves relative `PATH` directories against the effective child `cwd` on both POSIX and Windows before probing and canonicalizing, leaving absolute `PATH` entries unchanged.
- **Validate `execTool`/`execJson` `opts` before copying (`src/executor.mjs`):** `scopedDirectExec` now rejects non-object or array `opts` (e.g. `123`, `[]`) with `ToolCallError` before `withRunSignal` or internal field attachment converts them into `{}`.
- **Resolve relative allowlist/denylist path globs against call `cwd` (`src/policy.mjs`):** relative globs such as `./scripts/*` and `./*` now resolve their literal prefix lazily against the effective call `cwd` (and canonicalize it via `realpathSync`) instead of matching a raw normalized relative pattern against canonical paths.
- **Dynamic symlink resolution on reused exec matchers (`src/policy.mjs`):** exact absolute path rules no longer freeze compile-time `realpathSync` targets when compiled; reused `--serve-mcp`/`--http` matchers re-resolve symlinks per call so symlink rotation takes effect without restarting the gateway (retired targets are denied immediately).
- **Reject invalid supplied `opts.cwd` in QuickJS (`src/sandbox/quickjs-bootstrap.mjs`):** `execTool`/`execJson` now reject non-string or empty supplied `cwd` values with `TypeError` instead of silently dropping them; omitted `cwd` remains valid.
- **Propagate per-call `AbortSignal` cancellation through the QuickJS exec bridge (`src/sandbox/quickjs-bootstrap.mjs`, `src/sandbox/quickjs-runner.mjs`, `src/sandbox/quickjs-worker.mjs`, `src/sandbox/quickjs-worker-host.mjs`):** `mapBounded` callback signals now cancel in-flight `execTool`/`execJson` subprocesses via `__host_cancelExec` (in-process) and `rpcCancel` (worker thread) while preserving run-wide cancellation.

### Documentation

- **Clarify readonly fallback and QuickJS exec availability (`README.md`, `SECURITY.md`, `docs/sandbox.md`, `docs/security-threat-model.md`, `docs/pig.md`, `SKILL.md`, `skills/*/SKILL.md`):** qualified `CODEMODE_INPROCESS=1` and non-cloneable `args` fallback instructions (ignored / fail closed with `READONLY_POLICY_BLOCKED` under `--policy readonly`), qualified QuickJS `execTool`/`execJson` blocking claims with "without `--allow-exec`", documented dynamic symlink resolution and least-privilege guidance for reused matchers, and aligned `SKILL.md` and `docs/pig.md` with the `--allow-exec` contract.

### Tests

- **PR #13 CodeRabbit regression suite (`test/ronda-5-coderabbit.test.mjs`):** pins `argv0` preservation (including `McpStdioClient`), child-`cwd` relative `PATH` resolution, `opts` validation in-process and worker, relative glob resolution (`./scripts/*`, `./*`, `denyExec`, symlink escape), QuickJS invalid `cwd` rejection, per-call `AbortSignal` cancellation (vm bridge + real QuickJS when installed), and dynamic symlink rotation on reused matchers.

## [2.15.0] - 2026-12-26

### Added

- **Opt-in `execTool`/`execJson` inside `--sandbox quickjs` (`--allow-exec`, `config.allowExec`):** raw host exec is now exposed to QuickJS-WASM guests only when `--allow-exec` is explicitly configured, evaluated host-side against the canonical resolved executable (`realpath` + `PATH`/`PATHEXT` + regular file) with `deny-exec > allow-exec > --policy` precedence and `EXEC_POLICY_DENIED` on rejection. Without `--allow-exec` the globals remain non-configurable throwing accessors (`SANDBOX_ESCAPE_BLOCKED`); `opts` is restricted to `{ timeout, cwd, signal }`.

### Changed

- **Canonical anti-TOCTOU executable resolution (`src/core.mjs`, `src/policy.mjs`, `src/executor.mjs`):** `resolveExecutable` resolves the target once to its real path and hands that path directly to `spawn`/`execFile`, preventing TOCTOU and symlink/shim bypasses; `--allow-exec`/`--deny-exec` rules match against the canonical path, absolute rules also match `realpath`, and relative path rules resolve lazily against the effective `cwd` instead of freezing compile-time `process.cwd()`.
- **Matcher reuse (`src/policy.mjs`, `src/lib.mjs`, `src/mcp-server.mjs`, `src/run.mjs`, `src/http-server.mjs`):** compiled readonly-tool and exec matchers are cached and reused instead of recompiled on every call.

### Fixed

- **Readonly guard blocks `fs.watch*` (`src/readonly-fs-shim.mjs`, `src/readonly-fs-promises-shim.mjs`):** under `--policy readonly`, `fs.watch`, `fs.watchFile`, `fs.unwatchFile`, and `fs/promises.watch` are rejected with `READONLY_POLICY_BLOCKED`.
- **Readonly guard fails closed when the worker is unavailable (`src/executor.mjs`):** `CODEMODE_INPROCESS=1` is ignored under `--policy readonly`, and non-cloneable `args` or a missing worker script return `READONLY_POLICY_BLOCKED` instead of falling back to unguarded in-process execution.
- **Windows exec resolution hardened (`src/core.mjs`):** `resolveExecutable` normalizes `PATH`/`PATHEXT` entries, strips surrounding quotes, and requires a regular file, so a PATH `.cmd`/`.bat` shim or shadowing entry cannot bypass a deny rule.

### Documentation

- **Sandbox guarantees matrix (`README.md`, `SECURITY.md`, `docs/sandbox.md`, `docs/security-threat-model.md`):** `--sandbox none` and `--sandbox quickjs` are compared across trust/isolation, filesystem, subprocesses, network, resource limits, packaging, and recommended use; the readonly worker guard is documented as defense-in-depth, not a cryptographic/OS sandbox.

### Tests

- **Round 5 security and isolation suite (`test/ronda-5-security-isolation.test.mjs`, `test/sandbox-quickjs.test.mjs`, `test/ronda-4-cr-hardening.test.mjs`, `test/v151.test.mjs`):** pins anti-TOCTOU resolution, readonly watch blocking and fail-closed behavior, `--allow-exec` in real QuickJS-WASM, and matcher reuse.

## [2.14.0] - 2026-12-25

### Added

- **Read-only tool overrides (`--readonly-tools`, `config.readOnlyTools`, MCP server `readOnlyTools`):** declare unannotated read-only MCP tools (e.g. `--readonly-tools codebase-memory:search_graph,get_architecture` or `codebase-memory:*`, or `readOnlyTools: [...]` per server in `mcp.json`) so `--policy readonly` allows them while still failing closed on explicit `annotations.destructiveHint: true`.
- **Direct command execution policy (`--allow-exec`, `--deny-exec`, `config.allowExec`, `config.denyExec`):** gates `execTool`/`execJson` by real executable name or path (never by `toolName`/label), with deterministic precedence `deny-exec > allow-exec > --policy` and stable error code `EXEC_POLICY_DENIED` (separate from `TOOL_DENIED` and `READONLY_POLICY_BLOCKED`). `--deny-tools` continues to govern MCP/bridge tools only.
- **Worker-side `--policy readonly` enforcement (`src/readonly-guard.mjs`, `src/readonly-fs-shim.mjs`, `src/readonly-fs-promises-shim.mjs`):** blocks `node:fs`/`node:fs/promises` write and mutation operations, `child_process`, and network APIs (`http`/`https`/`net`/`tls`/`dgram`/`dns`/`fetch`/`WebSocket`) inside the inline worker with `READONLY_POLICY_BLOCKED` while keeping read-only filesystem access working. ESM interception uses Node's loader hooks; on Bun (no ESM loader hooks) the guard blocks global network APIs, `Module._load`, `process.getBuiltinModule`/`dlopen`, and `Bun.spawn`/`Bun.write`/`Bun.connect`/`Bun.listen`/`Bun.serve` instead.
- **Windows `.cmd`/`.bat` resolution in `execTool` (`src/core.mjs`):** shares `resolveWindowsBatchTarget` / `quoteCmdArg` / `buildSpawnSpec` with `src/mcp-client.mjs` so `execTool("npm.ver", "npm", ["--version"])` and `npm.cmd` succeed on Windows without `shell: true`.

### Changed

- **Exact match priority in tool discovery (`src/tool-search.mjs`, `src/lib.mjs`, `src/run.mjs`, `src/mcp-server.mjs`):** `listTools(filter)` and `searchTools(query)` now rank exact full-name and exact short/leaf-name matches first ahead of prefix/lexical matches.
- **Honest spill wording (`src/skills-source.mjs`, `SKILL.md`, `skills/*/SKILL.md`, `README.md`, `docs/pig.md`, `docs/adr/0001-coexistence-with-native-codemode.md`, `skill_version` 13):** replaced literal "lossless" spill phrasing with "searchable redacted" / "redacted raw", reflecting that default secret redaction scrubs `[redacted]` before writing spills.

### Fixed

- **`spill.save()` label redaction (`src/executor.mjs`):** redacts secrets in the optional `label` argument before sanitizing it into the filename and artifact metadata, preventing reversed-argument leaks.
- **Readonly shims hardened (`src/readonly-fs-shim.mjs`, `src/readonly-fs-promises-shim.mjs`):** the default export no longer re-exports the original `fs` / `fs/promises` module through `default`; read entrypoints (`readFile`, `readFileSync`, `createReadStream`, `ReadStream`, `fs.promises.readFile`) reject write flags such as `{ flag: 'w' }`; and every `FileHandle` returned by `fs.promises.open` rejects metadata and write mutations (`chmod`, `chown`, `utimes`, `truncate`, `write*`).
- **Stale annotation gate after `notifications/tools/list_changed` (`src/run.mjs`, `src/lib.mjs`):** the CLI and library invalidate the per-alias catalog cache when the upstream notifies a catalog change, so readonly/discovery gating re-lists instead of reusing stale annotations.
- **Readonly fails closed when the worker is unavailable (`src/executor.mjs`):** with `--policy readonly`, non-cloneable arguments or a missing worker script now return `READONLY_POLICY_BLOCKED` instead of falling back to unguarded in-process execution (the default-policy fallback is unchanged).
- **Windows execTool resolution and cleanup (`src/core.mjs`):** batch resolution checks the effective working directory before `PATH`, so a PATH `.cmd` no longer shadows a `cwd` executable; and a `.cmd`/`.bat` child killed by timeout or AbortSignal has its process tree terminated (`taskkill /T /F`, best effort).
- **Exec policy spec validation and matching (`src/policy.mjs`):** supplied `--allow-exec`/`--deny-exec` specs that parse to no executable (e.g. `','`) are rejected instead of disabling the allowlist, and POSIX path rules normalize `./` and `..` segments before matching.
- **Policy options validated and forwarded (`src/http-server.mjs`, `src/setup.mjs`, `src/run.mjs`):** `--http` validates `readOnlyTools`/`allowExec`/`denyExec` before listening (no deferred HTTP 500), and `--setup` forwards those flags into the generated server entry.

## [2.13.0] - 2026-12-25

### Changed

- **Shipped skills (`src/skills-source.mjs`, `SKILL.md`, `skills/*/SKILL.md`, `skill_version` 12):** the repository-local self-testing bootstrap rule is no longer part of the generated skills (it stays in `CONTRIBUTING.md` for contributors); rule 1 tells agents to prefer one batched `mcp-code-mode` call over spawning N subagents; the noisy-test triage recipe passes `{ timeout: 300000 }` to `execTool` and notes `--timeout-ms 300000` for slow full suites.

### Fixed

- **`log`/`logs` `ReferenceError` hints (`src/executor.mjs`):** an undeclared `log` or `logs` in `-e`/stdin/`--body-file` bodies now reports `use console.log(...) to emit logs; available scope helpers: ...`; in ESM modules (`<program.mjs>` or code with `import`/`export`) the hint states that `tools`/`args` and the other helpers are arguments of `export default async function run({ ... })`, not globals. An undeclared assignment such as `log = ...` still gets the strict-mode declaration hint, `is not defined` detection also accepts the quoted V8 form (`'x' is not defined`) and an `Error` whose `name` is `ReferenceError`.
- **Same hints under `--sandbox quickjs` (`src/sandbox/quickjs-runner.mjs`):** guest and worker errors named `ReferenceError` are revived as `ReferenceError` instances instead of plain `Error`, so those hints fire in the sandbox too.
- **`--doctor` skills on machines without the muse harness (`src/doctor.mjs`):** a known skill location that requires its harness to be detected (muse's `workspace/custom-skills`) now reports `status: "not-detected"` instead of `missing` when the harness directory is absent, and is not counted as failing; it still reports `missing` when the harness directory exists.

### Added

- **Feedback 2.12.0 tests (`test/feedback-2120.test.mjs`, `package.json` test list):** generated skills omit the bootstrap rule while `AGENTS.md`/`CONTRIBUTING.md` keep it, the `log`/`logs` hint (including a shadowed `const log`) in host, ESM and QuickJS runs, and doctor's `not-detected` versus `missing` for muse.

## [2.12.0] - 2026-12-25

### Changed (visible output contract — Risk item 3)

- **Readable result serialization (`src/serializer.mjs`, `src/executor.mjs`, `src/inline-worker.mjs`, `src/redact.mjs`):** every result/log is serialized by a dedicated serializer instead of `JSON.stringify`, so values that used to collapse to `{}` or throw keep their content:
  - `Map` → `{"$type":"Map","entries":[[key, value], ...]}`, `Set` → `{"$type":"Set","values":[value, ...]}`.
  - `Error` → `{"name", "message", "stack"}` (stack always kept as a string).
  - `BigInt` → decimal string with the existing `"42n"` notation.
  - Circular references → `"[Circular]"` (shared non-circular references are still duplicated, never marked circular, so a shared subgraph costs its expanded size) without overflowing the stack; sparse array holes and throwing index getters serialize as `null` (matching `JSON.stringify` for holes), `Set` entries JSON cannot represent (`undefined`, functions, symbols) are skipped, cycle tracking uses O(1) `Set` lookups, a depth guard (256) yields `"[MaxDepth]"` instead of a `RangeError`, hostile throwing getters are skipped in serialization/redaction (a Map key whose `toString` throws is labelled `"[UnserializableKey]"` rather than aborting the result), and a throwing `toJSON` still surfaces as the documented serialization error. Redaction (`redactDeep`) is cycle-safe and also redacts Map keys (including non-string object keys), Set values, Error message/stack, Error `cause` and own enumerable extras (the serialized Error shape stays `{ name, message, stack }`; the redacted value itself stays an Error with its redacted `cause`/extras (non-enumerable `cause`, also when force-redacted under a sensitive parent field), and Map keys that collapse to the same redacted value are suffixed `#2`, `#3`… instead of overwriting an entry; the identity of a redacted key is intentionally lost, so only the entries are preserved).
  - Worker logs and non-cloneable-result fallback use the same serializer; a non-cloneable result sends JSON text to the host (one stringify, one host-side parse; the text carries the same payload the structured clone would have carried, so no extra cap is applied and the host parse is guarded).
- **Error locations relative to the user program (`src/executor.mjs`, `src/inline-worker.mjs`, `src/program-wrapper.mjs`):** runtime and syntax errors now include 1-based `error.line` and `error.column` measured against the user program (shared wrapper constants subtract the wrapper lines and `"use strict"` prefix; code bodies are compiled with a `codemode-program.js` source URL so Node and Bun stacks are identifiable, and parser stacks strip ANSI codes, ignore indented frames, handle CRLF and special characters in file paths; the synchronous syntax probe is bounded to 32 KiB of source, caret column mapping is best-effort, and the first `codemode-program.js` frame in a stack wins). `throw new Error("x")` on program line 3 reports `line: 3`; a syntax error on line 2 `const b = ;` reports `line: 2, column: 11`. `--validate`/`--dry-run` and execution errors report the same location.
- **Truncation preview with head, tail, omitted counts and spill path (`src/executor.mjs`, `schemas/compact-envelope.schema.json`, `types.d.ts`):** truncated envelopes (CLI and `--serve-mcp` `run_code`, compact or full) now carry `truncation: { head, tail, omittedChars, omittedBytes }` alongside the existing `truncated: true`, `totalChars` and `spill.path` (read the full payload with `spill.read`/`read_spill`). The preview source is the raw result string or serialized result (or the error message on failure); `omittedChars` counts UTF-16 code units and `omittedBytes` counts UTF-8 bytes of that preview source, not the outer envelope JSON. The preview source is computed once per truncated envelope and reused for `resultHead`; slicing is UTF-8/surrogate-safe, sized to the budget and degrades gracefully on very tight limits so existing `hint`/`resultShape`/`resultHead` priorities are preserved; the last-resort non-compact fallback keeps valid JSON instead of slicing JSON mid-token, trying the preview envelope, the bare envelope and finally `{ spill, ok, truncated }`; only when `maxBytes` cannot fit even that minimal envelope does the output exceed it, keeping valid JSON and the intact `spill.path`. `--no-spill` raw bounded text keeps the `code mode output truncated` marker with the exact omitted character count between head and tail, converging the marker/byte budget on the final preview and trimming the longer side so head and tail stay balanced.
- **Docs and contracts:** `README.md`, `docs/lib.md`, `SKILL.md` and generated skills (`src/skills-source.mjs`) document the new result shapes, `error.line`/`error.column`, and `truncation`; `schemas/compact-envelope.schema.json` adds additive `truncation` and error `line`/`column` properties (still strict `additionalProperties: false`); `types.d.ts` adds `TruncationPreview`, `EnvelopeError.line/column`, and envelope `truncation`.

### Fixed

- **Boxed scalars and `__proto__` in redaction (`src/redact.mjs`):** a boxed `Number`/`Boolean`/`String` under a sensitive key or sensitive `Map` key (e.g. `new Map([['password', new Number(1234)]])`) is redacted like its primitive value, and redacted plain objects are rebuilt with `Object.defineProperty` so an own `__proto__` property is kept.
- **Forced `Error` redaction (`src/redact.mjs`):** an `Error` under a sensitive parent field keeps its `cause` and own enumerable extras, each forced-redacted in depth (cycle-safe), and the `redacted` count reflects everything scrubbed, matching the non-forced path.
- **Map key redaction (`src/redact.mjs`):** `forceRedact` now also redacts string `Map` keys under a sensitive parent field (e.g. `{ secret: new Map([['short-secret', 'value']]) }`), and a `Map` key's sensitivity is decided on the original key, so a custom pattern that rewrites a key such as `token` to `[redacted]` no longer disables protection of its value.
- **Worker fallback redacts the typed value (`src/inline-worker.mjs`, `src/inline-worker-host.mjs`, `src/executor.mjs`):** a non-cloneable result is redacted in the worker with the run's configured policy before it becomes JSON text (sensitive `Map` keys such as `password` redact their values, distinct serialized keys never collapse, and ordinary objects that look like `{$type:...}` stay ordinary objects); a `Map` or boxed scalar passed to `console.log`/`console.dir` is redacted before it is formatted to text, in the worker and in the in-process console alike, and the worker's redaction count is added to the envelope's `redacted` count. Returning a `Symbol` falls back to JSON normalization (`null`) instead of a serialization error.
- **Serializer, positions and probe edge cases:** boxed primitives keep their native JSON form (`new Number(3)` → `3`, `new String('hi')` → `"hi"`), `__proto__` stays an own data property, a throwing `Error` getter yields a readable `Error` shape instead of a serialization error, the syntax probe uses the same parameter list as the compiled program (so `let execTool = 1;` reports a location) and never reports positions in the synthetic wrapper (`const a =` stays on line 1), and file-mode runtime positions read only real stack frames (a thrown message mentioning the file URL cannot shift `line`/`column`).
- **Inherited `Error` cause is redacted too (`src/redact.mjs`):** `redactDeep` now traverses a `cause` reached through the prototype chain (not only an own `cause`), so a subclass-provided cause is scrubbed and counted like an own one.

### Notes (non-blocking, accepted as-is)

- Redaction and serialization stop at 256 levels of nesting (`"[MaxDepth]"`); a secret buried deeper is neither redacted nor counted, and the `[MaxDepth]` marker is the only signal that the scan stopped there.
- The synchronous syntax probe is bounded to 32 KiB of source; above that size `error.line`/`error.column` from syntax errors is best-effort. Within the bound, caret layout is also best-effort: tab expansion assumes tabstop 8 and single-line V8/Bun carets.
- A non-cloneable worker result crosses the boundary as JSON text with no extra cap, the same payload the structured clone would have carried; the worker applies the run's redaction policy to the typed value first, and the host-side parse is guarded. When the runtime cannot structured-clone an `Error` (Bun), the JSON fallback drops its `cause`; Node clones the `Error` and the cause is redacted and counted. The documented `Error` output shape is `{ name, message, stack }` either way.
- `--no-spill` head/tail trimming converges in a bounded loop; on very tight byte limits one side can end up empty while the marker still reports the exact omitted count.
- Redacted `Map` keys that collapse to the same text are suffixed `#2`, `#3`…; the original key identity is intentionally not recoverable and a literal `[redacted]#2` key is never overwritten.
- When `maxBytes` cannot fit even the minimal `{ ok, truncated[, spill] }` envelope, valid JSON with the intact `spill.path` is returned slightly over `maxBytes`. The `--compact` last resort makes the same trade-off: valid single-line JSON with an intact `spill.path` wins over hard slicing when the bare envelope itself exceeds the budget (for example a long Windows spill path).
- Shared non-circular subgraphs are expanded in the output, and a `Map` key whose `toString` throws is labelled `"[UnserializableKey]"`.

### Added

- **Round 3 tests (`test/round3-legible.test.mjs`):** exact serialization output per type (Map, Set, Error, BigInt, circular), runtime line 3 and syntax line/column relative to the user program (execution and `--validate`), and truncation head/tail/omittedChars/omittedBytes/spill path in both CLI and `--serve-mcp` `run_code` with `read_spill` recovery.

## [2.11.1] - 2026-12-24

### Fixed

- **ReDoS in the decoded-text word check (`src/redact.mjs`):** `isPrintableBase64` now uses a single-pass scanner instead of `/[A-Za-z]{2,}\s+[A-Za-z]{2,}/`, so a large base64 token with no whitespace (32k letters took ~1.8 s and blocked the host event loop) is checked in linear time.
- **ReDoS in custom pattern validation (`src/redact.mjs`):** `parseRedactPatterns` now rejects patterns with two adjacent variable bounded quantifiers, blocking ambiguous overlapping repetition shapes such as `a{0,1000}a{0,1000}a{0,1000}a{0,1000}b` while still allowing patterns such as `[0-9]{1,3}\.[0-9]{1,3}`.
- **Nested value under a sensitive text key (`src/redact.mjs`):** `password={"value":"short"}` and similar nested `{...}`/`[...]` blocks after a sensitive key are now redacted as a whole (a balanced block of any size is redacted whole, scanning in one linear pass and capping nesting at 256 levels; an unbalanced block stops at the next newline or a bounded 4 KiB window), so the documented "regardless of value shape" guarantee holds.
- **Custom patterns no longer re-redact inserted markers (`src/redact.mjs`):** each pattern runs only outside `[redacted]` markers, including markers inserted by an earlier pattern, so `ACME-123` with patterns `['ACME-[0-9]+','red']` yields `[redacted]` with count 1 instead of `[[redacted]acted]`.
- **`runMcpServer` validates `redactPatterns` before diverting stdout (`src/mcp-server.mjs`):** invalid patterns from a direct caller now throw before `guardStdout()`, leaving stdio untouched.
- **`types.d.ts`:** `RunProgramConfig.redactPatterns?: Array<string | RegExp>` is now declared.
- **Path redaction wording (`SKILL.md`, `src/skills-source.mjs`, `README.md`):** paths stay intact in general, but an individual high-entropy path component can be redacted, so a returned path may not open the original file.

### Added

- **Testing bootstrap rule (`AGENTS.md`, `src/skills-source.mjs`):** never validate a tool with the build under change; tests for a self-tested tool run from a stable copy of the last published tag outside the repo (`git archive`, never modified, refreshed only after a green CI + publish) via `execTool --compact --always-spill` with the raw log kept by `spill.save()`.
- **Skill wording fix:** the raw log is saved losslessly by `spill.save()`; the default spill holds the returned result.

## [2.11.0] - 2026-12-24

### Added

- **Secret-redaction round (Ronda 2) (`src/redact.mjs`, `src/executor.mjs`, `src/run.mjs`, `src/mcp-server.mjs`, `src/http-server.mjs`, `src/lib.mjs`, `test/redaction-r2.test.mjs`):**
  - New vendor prefixes: Tavily `tvly-`, Groq `gsk_`, Hugging Face `hf_`, Brave Search `BSA` + at least 20 characters (`BSA[A-Za-z0-9_-]{20,}`).
  - Sensitive field-name redaction: values of `apiKey`/`api_key`/`token`/`secret`/`password`/`passwd`/`authorization`/`cookie`/`client_secret` (and normalized variants) are replaced with `[redacted]` in objects and in `key=value` / `key: value` text, keeping the key and quotes.
  - Fewer false positives: high-entropy scanning now leaves exact-length SRI `sha256-`/`sha384-`/`sha512-` digests, 40/64/96/128-char hex SHAs, natural-language base64 (printable with whitespace), and hyphen/underscore segmented identifiers intact, and the worker's error `stack` is scrubbed on the host before it reaches stdout or a spill.
  - Hardening: nested objects/arrays under a sensitive key have every scalar leaf redacted; field-value text scanning is linear (manual scanner, no quoted-value regex backtracking); custom patterns are validated against a safe subset (no groups, alternation, wildcard `.` outside classes, backreferences or nested quantifiers; at most one unbounded quantifier; bounds <= 1000; flags limited to `i`/`m`/`g`; <= 200 chars; invalid patterns consistently raise `TypeError`) and CLI patterns are compiled once per invocation; field scanning uses a per-call regex instance and covers JSON-escaped (`{\"apiKey\":\"...\"}`) strings and escaped-quote values ending in backslashes; a second redaction pass is idempotent (matches inside `[redacted]` are ignored).
  - Custom patterns: repeatable CLI `--redact-pattern <regex>` (`--redact-pattern=<regex>`) and library `config.redactPatterns` add project-specific redaction rules; invalid regexes exit `2` before executing or spilling, and caller-supplied `RegExp` objects are cloned per parse (no shared `lastIndex`, sticky `/y` dropped).
- **`execTool` failure `exitCode`:** a failed `execTool` now exposes the child exit code as `err.exitCode` (also present in `ToolCallError` error envelopes and preserved across the inline-worker boundary), alongside `err.cause.code`, `stdout` and `stderr`. A child terminated by a signal has no integer exit code, so `err.exitCode` stays `undefined`; branch on `err.cause?.signal` for that case.

### Fixed

- **`--deny-tools` scope documented:** `--deny-tools`/`--allow-tools` match MCP/bridge tool names only; `execTool`/`execJson` command labels are not gated by them. Documented in help, README and the threat model.

## [2.10.0] - 2026-12-24

### Added

- **Killable worker for non-sandbox programs (`src/inline-worker.mjs`, `src/inline-worker-host.mjs`, `src/inline-worker-errors.mjs`, `src/executor.mjs`, `src/lib.mjs`):**
  - Inline code, file mode and library `runProgram()` now execute in a fresh `worker_threads` Worker (CLI, `--serve-mcp`, `--http`). The host enforces `--timeout-ms`/`timeoutMs` with `worker.terminate()`, so `while (true) {}` returns `{ ok: false, timedOut: true, error: { kind: "timeout" } }` (CLI exit `124`) and the gateway keeps serving later calls.
  - Uncaught exceptions and unhandled rejections in the worker (for example a `throw` inside `setTimeout`) become normal error envelopes; both cases print valid JSON in the CLI and never kill the MCP server.
  - Tool calls (`tools.*`, `execTool`, `execJson`, `callTool`, `state`, `spill`, `listTools`) stay host-side over messages, so quotas (`--max-tool-calls`, `--max-upstream-bytes`, `--max-inflight`, `--subcall-timeout-ms`), `--audit-log` receipts, policy and redaction behave as in 2.9.1.
  - New error bridge preserves `cause`, `code`, `exitCode`, `toolName`, `stdout`/`stderr` and `ToolCallError` subclasses (`TOOL_DENIED`, `READONLY_POLICY_BLOCKED`, ...) across the boundary in both directions.
  - `CODEMODE_INPROCESS=1` (`true`/`yes`) restores the in-process runner for cloneable-args programs.

### Fixed

- **Standalone binary and Bun parity:** the compiled binary (`bun build --compile`) keeps the worker script inside its virtual `B:~BUN` root, so `new Worker()` failed there; the executor now falls back to the in-process runner when the worker file is not a real file (`src/executor.mjs`), restoring the binary smokes. The worker's host RPC re-enters the captured cache-stats and call scopes (`src/cache.mjs`, `src/audit.mjs`, `src/inline-worker-host.mjs`), so `stats.cache` and `noCache` stay correct on runtimes that drop the async context on worker events (Bun 1.4.5). Redaction keeps hyphen-segmented artifact names such as `spill.save` files (`src/redact.mjs`): their entropy can cross `4.2` by chance, which used to scrub the name in the envelope.

### Changed

- **Worker startup and host flags:** the worker starts with `execArgv: []`, so flags inherited from the host (`--test`, `--input-file`, `--input-type`, `--inspect`, ...) no longer abort it with `ERR_WORKER_INVALID_EXEC_ARGV`. Measured startup: ~44 ms median per run on Node 24 / Windows (in-process ~0.1 ms); under the ~50 ms budget, so no worker pool is used between runs.
- **Synchronous shape lookups kept:** `tools.describe()` and `tools.mcp.<alias>.list/close/describe` go over the synchronous channel and stay synchronous, and `spill` methods declared on a caller helper's prototype chain reach the program.
- **Late writes and late blocked exits:** console/`process.stdout` writes from a program that already finished are dropped instead of being re-emitted on the host's `stderr`, and a blocked `process.exit()` in a late timer no longer fails the run. `process.exit(<weird value>)` (e.g. a `Symbol`) keeps the in-process normalisation, and a `toJSON` that throws is reported as a `serialization` error instead of a successful result.
- **Library API isolation:** `runProgram()` runs cloneable-args calls in the worker (still without touching host `stdout`/`stderr`/`process.exit`); non-cloneable `args` keep the in-process path.

## [2.9.1] - 2026-12-24

### Fixed

- **Release runbook and verifier (`docs/release-runbook.md`, `scripts/release-verify.mjs`, `npm run release:verify`):**
  - Documents the merge-then-tag order and verifies the three evidences (main version, Publish run, npm registry) before a release is called done.
- **CI portability of skill v11 recipes and spill.save tests (`src/skills-source.mjs`, `SKILL.md`, `skills/*/SKILL.md`, `test/spill-save.test.mjs`):**
  - Skill recipe comments are now ASCII-only, and the Node test triage recipe calls `node` explicitly instead of `process.execPath` (Bun’s `String.raw` mangled the em dash and `process.execPath` points at Bun, which has no Node TAP totals).
  - `spill.save` path assertions compare directories through `realpathSync.native` with a `stat` dev/inode fallback, fixing Windows 8.3 short-name (`RUNNER~1`) mismatches.

## [2.9.0] - 2026-12-24

### Added

- **`spill.save(payload, label?)` — lossless raw artifacts on disk (`src/spill.mjs`, `src/executor.mjs`, `types.d.ts`, `test/spill-save.test.mjs`):**
  - Programs can now keep the raw upstream payload on disk while returning only a compact structured summary to the model, closing the gap where a program that returned only totals lost the original log.
  - Returns `{ path, name, label, bytes, chars, lines, redactions }`; the saved artifact is readable by `spill.read()` / `spill.grep()` / `spill.list()`.
  - Same guarantees as run spills: `0600`, secret redaction (`--redact`), pruned with the spill directory, refused under `--no-spill`, cyclic payloads rejected, per-run save cap (`CODEMODE_SPILL_SAVE_MAX_COUNT`, default 20) and per-artifact size cap (`CODEMODE_SPILL_SAVE_MAX_BYTES`, oversized string payloads rejected before redaction).
  - Documented contract under `--sandbox quickjs`, where the bridge payload limit `max(64 KiB, maxChars*4)` applies first.
- **`--doctor --compact` (`src/run.mjs`, `src/doctor.mjs`, `test/ts-types-and-doctor.test.mjs`):**
  - Compact projection (`ok`, `version`, `warnings`, skill drift, path shadowing, agent and savings summary) that stays under 1.5 KB so `--doctor` is never truncated by harness output caps.
- **Bundled skill v11 with copy-paste `spill.save()` recipes (`src/skills-source.mjs`, `SKILL.md`, `skills/*/SKILL.md`):**
  - Added three recipes: noisy test/build triage, multi-file sweep, and DOM snapshot / large log filtering.
- **Worked `spill.save()` examples (`examples/ci-triage.program.mjs`, `examples/pr-comments.program.mjs`, `examples/snapshot-refs.program.mjs`, `README.md`, `test/examples-spill.test.mjs`):**
  - CI log triage, paginated PR review/comments, and browser snapshot reference filtering, each saving the raw payload and returning only a summary.
- **Unknown-flag suggestions (`src/run.mjs`, `test/codemode.test.mjs`):**
  - `unknown flag: --timeout` now reports `(did you mean "--timeout-ms"?)`, tolerating one edit or an adjacent transposition, and near-miss flags for environment-only knobs point to the real control (`--max-output` → `CODEMODE_MAX_OUTPUT_CHARS`). Unrelated junk flags stay unsuggested.

### Changed

- **`bench 7d` uses `spill.save()` with default output bounds (`bench/benchmark.mjs`):**
  - Removed the `rawLog` return payload and the `CODEMODE_MAX_OUTPUT_CHARS=420` hack; `spill.grep()` now finds the real stack trace in the saved artifact while keeping the ~99% savings.
- **`--no-spill` is enforced for custom spill helpers (`src/executor.mjs`):**
  - `spill.save()` now refuses to write when `--no-spill` is active instead of silently bypassing the policy.

## [2.8.3] - 2026-12-23

### Added

- **Compact-by-default read & MCP `run_code` envelopes (`src/executor.mjs`, `src/run.mjs`, `src/mcp-server.mjs`, `schemas/compact-envelope.schema.json`, `schemas/spill-result.schema.json`, `types.d.ts`, `test/compact.test.mjs`):**
  - Enabled compact single-line JSON output by default in read-only CLI modes (`--policy readonly`, `--preset read`) and in `--serve-mcp` `run_code` (pass `--full` or `run_code({ verbose: true })` to restore the full debug envelope).
  - Published formal JSON Schemas (`schemas/compact-envelope.schema.json`, `schemas/spill-result.schema.json`) and updated `types.d.ts`.
- **`PATH` shadowing detection in `--doctor` (`src/doctor.mjs`, `test/ts-types-and-doctor.test.mjs`):**
  - Scans every `PATH` directory (`pathShadowing`) to flag duplicate global installs, `.cmd`/`.bat` shims, and local-checkout vs global mismatches (`PATH_SHADOWING`), with POSIX `.cmd` shim normalization and `safeRealpath` key canonicalization for Windows `RUNNER~1` short paths and macOS `/var` -> `/private/var`.
- **Audit chain verification & local savings telemetry (`src/audit.mjs`, `src/telemetry.mjs`, `test/v190-audit.test.mjs`, `test/telemetry-savings.test.mjs`):**
  - Added cryptographic HMAC audit-log verification and local opt-in savings telemetry summaries.
- **Supply-chain pack hygiene gate & security threat model (`scripts/verify-pack.mjs`, `test/pack-hygiene.test.mjs`, `docs/security-threat-model.md`, `docs/adr/0001-coexistence-with-native-codemode.md`, `CONTRIBUTING.md`):**
  - Added `npm run pack:check` to enforce strict `engines.node`, zero runtime dependencies, zero lifecycle hooks, provenance config, and clean tarball contents in both CI and `publish.yml`.
- **Star-case & `O(N²)` context-bloat benchmarks (`bench/benchmark.mjs`, `bench/results/benchmark-2026-12-23-v2.8.md`):**
  - Added reproducible star cases (warm fan-out latency, `--compact` on `gh`/CLI, `read_spill` vs individual MCP calls, and noisy `node --test` triage).

### Fixed

- **Cross-platform CI & demo alignment (`src/doctor.mjs`, `test/binary.test.mjs`, `examples/serve-mcp-demo.mjs`, `.github/workflows/ci.yml`):**
  - Canonicalized `PATH` shadowing keys across Windows/macOS/Linux, added explicit compact + `verbose: true` coverage in `test/binary.test.mjs`, lowered `examples/serve-mcp-demo.mjs` spill cap to `3000` chars for compact `run_code`, and consolidated macOS standalone binary smoke into `test (macos-latest, 24)`.
- **MCP registry metadata (`server.json`):** aligned `server.json` versions to `2.8.3`.

## [2.8.2] - 2026-12-23

### Changed

- **Skill bundle v10 (`src/skills-source.mjs`, `SKILL.md`, `skills/*/SKILL.md`, `test/v010.test.mjs`, `test/v22-d6.test.mjs`):**
  - Updated bundled skills to `v10` with `--compact` guidance and turn-1 trigger rules.

## [2.8.1] - 2026-12-23

### Fixed

- **Compact truncation & `--no-spill` edge cases (`src/executor.mjs`, `test/compact.test.mjs`):**
  - Preserved valid single-line JSON in `formatBoundedEnvelope()` (`--compact --no-spill`) when truncation occurs, measuring spill thresholds against the compact payload size so outputs that fit compactly do not spill unnecessarily.
  - Summarized overflowing `unavailable` metadata to `unavailableCount` in the `bare` fallback instead of slicing JSON via `boundOutput()`, guaranteeing valid single-line JSON even under tight `maxChars`/`maxBytes` or long Windows `spill.path` values.
  - Added `compactResultNoLogs` / `compactResultNoLogsCore` candidates with a multibyte-aware `resultFitsBudget` pre-filter so a small `result` (including falsy values like `false`) survives when `logs` exceed the output budget.

## [2.8.0] - 2026-12-23

### Added

- **Opt-in `--compact` single-line JSON envelope mode (`src/executor.mjs`, `src/run.mjs`, `src/skills-source.mjs`, `test/compact.test.mjs`, `README.md`, `SKILL.md`):**
  - Added `--compact` for CLI program modes (`<program.mjs>`, `--body-file`, `--code`/`-e`, `-`/`--stdin`), emitting minified single-line JSON on `stdout` (`projectCompactEnvelope()`) that keeps `ok`, `result` (or redacted `error`), `spill.path`, non-empty `logs` and `unavailable`, `timedOut`, `cancelled`, `quota`, non-`none` `sandbox`, truncation metadata, and `redacted` count while omitting `version`, `program`, `startedAt`, `finishedAt`, empty `logs`, and `stats`. Default behavior without `--compact` is unchanged.
  - Measured stdout character savings (`CODEMODE_QUIET=1`): `-89.3%` on `{ a: 1 }` (`272 -> 29` chars), `-91.7%` with `execJson`/`stats.context` (`531 -> 44` chars), and `-98.1%` on a 4x MCP batch with `stats.calls` (`1,403 -> 27` chars).
  - Preserves default secret redaction across `logs`, `result`, and `error` (reporting `redacted` count, guarding missing/`null` `stats` in `applyEnvelopeRedaction()`, and respecting `--redact=off`).
  - Keeps disk spills as full canonical JSON envelopes so `spill.read()` and `spill.grep()` stay 100% compatible (including `--always-spill`, truncated outputs, and `--no-spill`).
  - Fails closed (`exit 2`) when combined with non-program modes or `--validate` / `--dry-run`.

## [2.7.2] - 2026-12-23

### Fixed

- **Hardened `--verify-plan` / `--execute-plan` CLI execution (`src/run.mjs`, `src/write-plan.mjs`, `test/write-plan.test.mjs`):**
  - Fixed CLI MCP bridge wiring in `--execute-plan` (`opts.mcpConfigPath`, `opts.mcpSpecs`, `parseMcpInlineSpec().config`, `mcpBridge.listTools(alias)` + `annotationsFor()`, and `mcpBridge.namespace[alias].call()`).
  - Enabled default `redactDeep()` scrubbing across `--verify-plan` and `--execute-plan` JSON outputs (including `outcome.result` and error payloads), respecting `--redact=off`.
  - Standardized denied WritePlan actions and preconditions on `ToolDeniedError` (`code: 'TOOL_DENIED'`), enforced zero-spawn for `--deny-servers` via `isAliasDenied` before listing tools, stripped `MCP_AUDIT_HMAC_KEY` from `process.env` before spawning MCP children, failed closed (`exit 2`) on `--allow-tools` / `--validate` / `--replay-store` misuse, guarded malformed `mcp.<alias>.` tool names, and aligned failure exit codes to `1` (`EXIT_CODES.PROGRAM_ERROR`) using `process.exitCode` so `finally` always closes `mcpBridge` and `auditor`.
- **Accurate pre-dispatch quota telemetry (`src/executor.mjs`, `src/tools.mjs`, `src/run.mjs`, `src/lib.mjs`, `src/mcp-server.mjs`, `test/v110-quota.test.mjs`):** moved `toolCalls` / `directExecCalls` increments and `callTrace.begin()` inside `invoke` across all 6 dispatch sites (`execTool`, `execJson`, `tools.mcp.*`, and `callTool` in CLI, library, and `--serve-mcp`) so calls rejected by quota before dispatch never inflate `stats.toolCalls` or `stats.turnsSaved`.
- **Actionable Windows `ENOENT` hint in `execTool` / `execJson` (`src/core.mjs`, `test/deny-matcher-and-cli.test.mjs`):** added `formatExecErrorDetail()` to append a `.cmd`/`.bat` shim hint exclusively on `win32` + `ENOENT` for extensionless commands, keeping `execFile` without `shell: true`.

### Changed

- **CLI `--help` / `--help-all` surface alignment (`src/run.mjs`, `test/deny-matcher-and-cli.test.mjs`):** documented `--verify-plan`, `--execute-plan`, and `--replay-store`, updated built-in plugin hints to `gh,engram,moli,obscura`, and added `--deny-servers <csv>` across all `--help-all` usage lines while keeping `--help` compact (~2.2 KB).

## [2.7.1] - 2026-12-22

### Added

- **Precondition `ignorePaths` support in `WritePlan` (`src/write-plan.mjs`, `test/write-plan.test.mjs`):** optional per-precondition `ignorePaths` array to strip volatile fields (such as `requestId`, `meta.fetchedAt`, or `items.@timestamp`) immutably via a `Map`-based trie before `canonicalizeJson` + `sha256` hashing. Supports nested objects and arrays, blocks `__proto__`/`constructor`/`prototype`, enforces `MAX_IGNORE_PATHS` (32), validates and canonically sorts/deduplicates paths in `createWritePlan()`, and includes `ignorePaths` in the HMAC-signed payload (`WRITE_PLAN_TAMPERED` on post-seal mutation).

## [2.7.0] - 2026-12-22

### Added

- **Host-side `WritePlan` TOCTOU revalidation, HMAC sealing, and anti-replay guard (`src/write-plan.mjs`, `test/write-plan.test.mjs`, `README.md`):** introduces deterministic `WritePlan` preconditions with SHA-256 response hashing, HMAC-SHA256 plan sealing/verification, and single-use anti-replay tracking to prevent stale or tampered mutations.

## [2.6.4] - 2026-12-22

### Changed

- **Compact `--help` and full `--help-all` (`src/run.mjs`, `README.md`, tests):** split CLI help so `--help` / `-h` prints a concise ~2 KB summary of common flags and commands while `--help-all` prints the complete ~10.8 KB flag and environment variable reference.
- **Demo & 1-turn skill guidance (`examples/serve-mcp-demo.mjs`, `src/skills-source.mjs`, `skills/antigravity/SKILL.md`, `skills/commandcode/SKILL.md`):** switched `examples/serve-mcp-demo.mjs` to `--catalog-limit 0` and refined 1-turn skill guidance for Antigravity and Command Code.
- **Documentation (`README.md`):** highlighted default-on security guardrails, updated Antigravity and PiG harness fit entries, and documented the custom spill directory write+read flow and `spill.read()` signature.

## [2.6.3] - 2026-12-22

### Fixed

- **CLI `--print-skill` test alignment for `muse` target (`test/codemode.test.mjs`):** updated the `--print-skill` target matrix and `--help` assertion to include `muse` (unblocking npm publish after `v2.6.2` failed in CI before publishing).

## [2.6.2] - 2026-12-22

### Added

- **`--install-skill muse` target (`src/doctor.mjs`, `src/run.mjs`, `test/misiones-luns.test.mjs`, `test/v010.test.mjs`):** adds `muse` to `KNOWN_SKILL_LOCATIONS` pointing to `~/workspace/custom-skills/mcp-code-mode/SKILL.md` (reusing the canonical CLI `SKILL.md` with `name` and `description` frontmatter) with strict detection (`requireDetected: true`) so neither `--install-skill all` nor `--install-skill muse` creates orphan directories when `~/workspace/custom-skills` does not exist (pass `--dir` or `--skill-path` to install explicitly).
- **`Harness Fit` Muse row (`README.md`):** documents Muse (`Yes (CLI)`, `Manually verified (Muse QA v2.6.1)`), CLI + workspace spill usage, `--install-skill muse`, absence of user-editable `mcpServers` JSON, and the `<redacted>` output filter quirk of Muse's VM harness.

## [2.6.1] - 2026-12-22

### Fixed

- **Bare `Bearer <token>` secret redaction (`src/redact.mjs`, `test/redact.test.mjs`):** added a dedicated `BARE_BEARER_RE` pass with prose-word filtering (`isLikelyBearerToken`) right after `Authorization:` header redaction so bare `Bearer <token>` credentials — short or long, with or without an `Authorization:` prefix — are scrubbed to `Bearer [redacted]` across stdout envelopes, bounded previews, spill files on disk, logs, and errors (while audit receipts remain payload-free), without false-positiving normal prose containing the word `bearer` without a token (e.g. `"the bearer of bad news"`, `"Bearer token is required"`, `"ring bearer"`).
- **`SUBCALL_TIMEOUT` error contract preservation (`src/quota.mjs`, `src/audit.mjs`, `src/core.mjs`, `test/v110-quota.test.mjs`):** added `normalizeSubcallTimeoutError()` in both `createQuotaDispatch` and `createAuditor().forRun()` and optional `cause` support on `SubcallTimeoutError` and `ToolCallError` so per-subcall timeouts (`--subcall-timeout-ms` / `config.subcallTimeoutMs`) consistently propagate `code: 'SUBCALL_TIMEOUT'` and an actionable message (`sub-call "<name>" exceeded subcallTimeoutMs (<ms>ms)`) across `tools.mcp`, `execTool`, and `execJson` while preserving the original transport error on `error.cause`.

### Verified

- **Behavioral checks confirmed green locally without changes:** `--policy readonly` blocking non-readonly/unannotated/direct-exec mutations (`READONLY_POLICY_BLOCKED`, `test/destructive-policy.test.mjs`), destructive tools blocked by default without `--allow-destructive` (`DESTRUCTIVE_TOOL_BLOCKED`, `test/destructive-policy.test.mjs`), `maxInflight` (`QUOTA_INFLIGHT`) and `maxUpstreamBytes` (`QUOTA_UPSTREAM_BYTES`) cutting hard (`test/v110-quota.test.mjs`), library `runProgram()` writing nothing to stdout/stderr nor calling `process.exit` (`test/lib.test.mjs`), and `--sandbox quickjs` failing closed when optional QuickJS-WASM peers are absent (`test/sandbox-quickjs.test.mjs`; real QuickJS-WASM peer isolation is verified by the dedicated `quickjs-sandbox` CI job).

## [2.6.0] - 2026-12-22

### Added

- **Dedicated QuickJS-WASM CI verification (`.github/workflows/ci.yml`):** added an isolated `quickjs-sandbox` matrix job (`ubuntu-latest` + `windows-latest`, Node 24) that installs pinned optional peers (`quickjs-emscripten-core@0.32.0`, `@jitl/quickjs-ng-wasmfile-release-sync@0.32.0`) with `--no-save --ignore-scripts`, fails fast if `probeQuickJSSandbox().quickjs.status !== 'available'`, and runs `test/sandbox-quickjs.test.mjs` and `test/destructive-policy.test.mjs` with zero skips — without affecting the 13 zero-dependency core CI jobs.
- **Additive top-level `warnings` summary in `--doctor` (`src/doctor.mjs`):** surfaces non-blocking advisories (`QUICKJS_NOT_INSTALLED`, `SKILL_DRIFT` / `SKILL_OUTDATED` / `SKILL_UNREADABLE`, `GLOBAL_VERSION_MISMATCH` via zero-spawn PATH lookup, and `MCP_WRAPPER_WARNING`) at the top of `--doctor` output while preserving `ok: true` and `exit 0` for optional/advisory items.
- **Explicit verification matrix in `README.md` (`Harness Fit`):** distinguishes `CI-tested`, `Manually verified`, `Probed (negative)`, and `Compatible by design` across hosts, and refreshes the `Measured Savings` baseline to `v2.6.0` (archived at `bench/results/benchmark-2026-12-22-v2.6.md`, clearly separated from the historical `v2.1.0` archive).

### Fixed

- **Windows symlink & restricted-sandbox `realpath` hardening (`src/spill.mjs`, `test/codemode.test.mjs`):** added `safeRealpath()` falling back from `realpathSync.native` (`GetFinalPathNameByHandleW`) to `realpathSync` on non-`ENOENT`/`ENOTDIR` errors such as Win32 `UNKNOWN`, normalized `win32` drive-letter casing in `isInsideDir()`, made `resolveSpillTarget()` fail closed with the containment contract message (`must stay inside CODEMODE_OUT_DIR`) when `realpath` fails on a symlink, and switched Windows directory symlink fixtures in `test/codemode.test.mjs` to `'junction'`.

## [2.5.1] - 2026-12-22

### Fixed

- **MCP `2026-07-28` cache hints on `tools/list` and unified `server/discover` cache policy (`src/mcp-server.mjs`, #3):** emit `ttlMs` and `cacheScope` on `tools/list` responses via a single `currentCatalogCacheHints()` helper shared with `server/discover`, using `cacheScope: "private"` (preventing cross-tenant proxy caching over HTTP) and context-aware `ttlMs` (`3600000` for static catalogs, `300000` when dynamic upstreams are embedded, and `0` when an embedded upstream catalog is degraded). Fixes strict `ListToolsResult` validation in clients such as ZCode.
- **Remove modern-only `resultType` from legacy `initialize` (`src/mcp-server.mjs`, #4):** `initializeResult()` no longer emits `resultType: "complete"`, matching legacy MCP (`2025-11-25` and earlier) while keeping the intentional legacy version negotiation boundary (`2026-07-28` uses stateless per-request `_meta` and `server/discover`).

## [2.5.0] - 2026-12-21

### Added

- **Per-alias lazy catalog & execution isolation (`src/mcp-server.mjs`, `src/mcp-client.mjs`, `src/policy.mjs`, `src/lib.mjs`, `src/run.mjs`):** calling `tools.mcp.<alias>.*` in `run_code`, CLI, or `lib.mjs` (including with `--cache` enabled) now resolves and verifies only the target `<alias>` catalog instead of waking every configured upstream MCP server. A slow or hanging server `b` no longer blocks latency on a fast server `a`.
- **Optional `alias` parameter on `search_tools` (`src/mcp-server.mjs`):** accepts `alias` (e.g. `"github"` or `"mcp.github"`) to search a single MCP server lazily without spawning other upstreams, returning `alias` plus `unavailable`/`unavailableReasons` when that server is in backoff, while keeping omitted `alias` 100% backwards-compatible (global search) and staying under the 8.6 KB `tools/list` schema budget.
- **Prefix-scoped `list_tools`, `listTools(filter)`, and `describe_tool` (`src/mcp-server.mjs`):** alias-prefixed filters (`"a"`, `"mcp.a"`, `"a."`, `"mcp.a."`) and prefixed `describe_tool("mcp.a.tool")` or static plugin names resolve without waking unrelated MCP upstreams, while generic substring filters and short unprefixed names preserve global fallback.

### Fixed

- **Concurrency deduplication & fail-closed `list_changed` storm handling (`src/mcp-server.mjs`, `src/mcp-client.mjs`):** replaced the global `catalogInFlight` lock with per-alias `aliasCatalogInFlight` and `aliasCatalogGen` tracking so concurrent calls to `mcp.a.*` share one in-flight listing, mid-flight `notifications/tools/list_changed` revalidates only the affected alias (bounded retry cap of 1), `FAILURE_BACKOFF_MS` stays strictly isolated per alias across stdio and HTTP, and `ensureAnnotations` fails closed (`DESTRUCTIVE_POLICY_UNVERIFIED` / `READONLY_POLICY_BLOCKED`) if a mid-flight invalidation storm leaves an alias unverified.
- **E2E `rpc()` early-exit hygiene (`test/lazy-per-alias.test.mjs`, `test/cache.test.mjs`, `test/call-trace.test.mjs`):** reject pending JSON-RPC promises immediately on child `exit`/`error` instead of waiting for test timeouts.

## [2.4.0] - 2026-12-21

### Added

- **Exclude whole MCP servers with `--deny-servers <csv>` / `config.denyServers` (`src/run.mjs`, `src/lib.mjs`, `src/tools.mjs`, `src/mcp-client.mjs`, `types.d.ts`, `docs/lib.md`, `README.md`):** expands valid server aliases (validated fail-closed with `validateMcpAlias`, rejecting metacharacters or reserved names with `exit 2` / `Error`) to `mcp.<alias>.*`, and skips spawning any 100%-denied MCP server alias (`isAliasFullyDenied` + `isAliasDenied` in `createMcpBridge`) during discovery (`--list-tools`, `listTools()`, `--serve-mcp`) and execution. Ideal when reusing an existing `mcp_config.json` containing stateful servers like `chrome-devtools`.

### Changed

- **Compact TypeScript parameter signatures (`src/ts-types.mjs`):** `formatEntryParams` / `formatEntrySignature` now emit clean TypeScript signatures (`key?: number`, `tags?: number[]`, quoted unsafe keys) by stripping prose descriptions, `(required)`/`(optional)`/`(optional; ...)`/`(default: ...)` markers, and normalizing `integer`/`integer[]` to `number`/`number[]`.
- **Detected-only `--install-skill all` (`src/doctor.mjs`, `src/run.mjs`, `README.md`):** `--install-skill all` now checks `statSync(...).isDirectory()` on each harness's home directory (`.commandcode`, `.gemini`, `.pig`) or existing skill file and skips undetected harnesses without creating orphan directories, emitting an actionable hint when none are detected (explicit targets still install into new locations).
- **Updated Antigravity skill (`src/skills-source.mjs`, `skills/antigravity/SKILL.md`):** documents reusing an existing `mcp_config.json` with `--deny-servers <csv>` / `--deny-tools "mcp.<alias>.*"`.

### Fixed

- **No spurious `commandWarning` on unconfigured `--doctor` entries (`src/setup.mjs`):** `describeMcpEntry` and `describeChatboxEntry` no longer attach Windows `.cmd` shim `commandWarning` / `commandWarningRef` (`w1`) to `missing`, `missing-file`, or `unparseable` entries, keeping warnings strictly on configured entries that actually use a shim.

## [2.3.1] - 2026-12-21

### Fixed

- **Hermetic `PATH` in `test/v22-d6.test.mjs`:** stub `mcp-code-mode` on a temporary `PATH` directory during `--setup` tests with `directNode: false` so CI runners without a global install pass cleanly.

## [2.3.0] - 2026-12-21

### Fixed

- **Fail-closed short-name matching in `--deny-tools` (`src/tools.mjs`, `src/run.mjs`, `docs/lib.md`, `README.md`, `types.d.ts`):** `makeDenyMatcher` now matches patterns without `.` (e.g. `read_item`, `search*`) against both the full tool name and the short `rawName` (segment after the last `.`), preventing silent bypasses when operators deny un-namespaced tool names, while keeping namespaced patterns (`mcp.cache.read_item`) scoped to that namespace.

### Added

- **`opts.cwd` in `execTool` / `execJson` (`src/core.mjs`, `types.d.ts`, `README.md`):** accepts an optional non-empty string `cwd` (failing closed with `TypeError` on invalid values) and forwards it to `execFile`.
- **`--args-file <path>` in CLI (`src/run.mjs`, `README.md`):** loads JSON `args` from disk (bounded by `CODEMODE_MAX_STDIN_BYTES`, avoiding Windows ~32 KB argv limits; mutually exclusive with positional `jsonArgs`, fail-closed `exit 2` on missing/invalid/oversized files, also verified under `--validate`).
- **Paginated CLI `--list-tools` (`src/run.mjs`, `README.md`):** adds `--filter <str>`, `--limit <n>`, `--offset <n>`, and `--all`, and caps unfiltered output by default (`50` tools / `32,000` chars) with `total`, `offset`, `truncated`, `nextOffset`, and `hint` instead of dumping multi-hundred-KB catalogs.
- **Opt-in `commandcode` target in `--setup` (`src/setup.mjs`, `README.md`):** supports `--setup --agents commandcode` (`~/.commandcode/mcp.json`) while excluding it from auto-detection (`optIn: true`) so it does not duplicate Command Code's native codemode.

### Changed

- **Actionable `execJson` parse errors (`src/core.mjs`):** non-JSON output now includes a bounded (`<= 80` chars) excerpt and a hint recommending `execTool()` for plain text or passing `--json`.
- **Explicit `spill.path` hints (`src/run.mjs`, `src/skills-source.mjs`, `SKILL.md`, `skills/*/SKILL.md`):** truncated envelope hints and packaged skills reinforce always passing `spill.path` to `spill.read()` / `spill.grep()`.

## [2.2.0] - 2026-12-21

### Added

- **Dedicated Antigravity targets in `--setup` & `--doctor` (`src/setup.mjs`, `docs/setup.md`):** separated `gemini` (`Gemini CLI`, `~/.gemini/settings.json`), `antigravity` (`Antigravity`, `~/.gemini/antigravity/mcp_config.json`), and `antigravity-cli` (`Antigravity CLI`, `~/.gemini/antigravity-cli/mcp_config.json`) with independent auto-detection and config paths (22 supported agents).
- **Deterministic server-flag passthrough in `--setup` (`src/setup.mjs`, `src/run.mjs`, `docs/setup.md`):** `--setup` now forwards `--mcp-config <file>` (resolved to an absolute path), `--catalog-limit <n>`, `--policy <default|readonly>`, `--plugins <csv>`, `--allow-tools <csv>`, `--deny-tools <csv>`, and `--call-trace-limit <n>` (combinable with `--sandbox quickjs` and `--direct-node`/`--no-direct-node`) in canonical arg order, emits coherent `fix` hints on conflicts, fails closed (`exit 2`) on invalid combinations, and is recognized without false `differs` by `describeMcpEntry` / `--doctor` across JSON, TOML, and Chatbox configs.
- **Advisory harness hook generator (`--print-hook <claude|gemini>`):** prints minimal, auditable, advisory-only `PreToolUse` JSON recommending Code Mode for multi-step reads/fan-outs/verbose outputs, failing closed (`exit 2`) on unknown targets or incompatible flags (`src/run.mjs`, `README.md`).
- **Zero-dependency AI SDK adapter example (`examples/ai-sdk-adapter.mjs`):** offline-runnable example exposing `runProgram` as a `tool({ description, parameters, execute })` adapter.

### Changed

- **Canonical skills v9 (`src/skills-source.mjs`, `SKILL.md`, `skills/*/SKILL.md`):** bumped `skill_version` to `"9"`, documenting `tools.mcp.<alias>`, `mapBounded(..., { settle })`, `state`, `--deny-tools`, `--policy readonly`, `--call-trace-limit 0`, and `~1.9k` overhead.

## [2.1.0] - 2026-12-20

### Added

- **Tool denylist (`--deny-tools` / `denyTools`):** added `TOOL_DENIED`, `ToolDeniedError`, and `makeDenyMatcher` supporting exact names, `prefix*`, `*suffix`, `*substr*`, and linear `*` wildcards across CLI, `--list-tools`, `--serve-mcp`, `--http`, `mcp-code-mode/lib`, and QuickJS (`src/tools.mjs`, `src/run.mjs`, `src/mcp-server.mjs`, `src/http-server.mjs`, `src/lib.mjs`, `types.d.ts`, `docs/lib.md`, `README.md`). Denylist rules always override `--allow-tools`, hide denied tools from discovery, emit `TOOL_DENIED` audit receipts, and reject direct calls before dispatch.
- **Strict read-only policy (`--policy <default|readonly>` / `policy`):** added `VALID_POLICIES`, `READONLY_POLICY_BLOCKED`, `ReadOnlyPolicyBlockedError`, `parsePolicyMode`, `validatePolicyConfig`, and `isReadOnlyAnnotations` (`src/policy.mjs`, `src/executor.mjs`, `src/tools.mjs`, `src/run.mjs`, `src/mcp-server.mjs`, `src/http-server.mjs`, `src/lib.mjs`, `types.d.ts`, `docs/lib.md`, `README.md`). Rejects invalid modes and `--policy readonly --allow-destructive` with exit `2`; in `readonly` mode, only tools declaring `annotations.readOnlyHint === true` (and not `destructiveHint: true`) may run — blocking unannotated tools, `execTool`/`execJson`, local `tools.mcp.<alias>.close()`, and unreachable catalogs before dispatch with `READONLY_POLICY_BLOCKED` — and `run_code` advertises `annotations.readOnlyHint: true` in `tools/list`.
- **`mapBounded({ settle: true })` (host & QuickJS):** added opt-in settle mode returning `{ ok: true, value }` or `{ ok: false, error: { name, message, code?, toolName? } }` per item without aborting sibling items, preserving `settle: false` fail-fast by default and immediate abort on external cancellation/timeout (`src/core.mjs`, `src/sandbox/quickjs-bootstrap.mjs`, `types.d.ts`).
- **Bounded in-RAM session scratchpad (`state`):** added a zero-dep memory-only `state` API (`get`, `set`, `delete`, `keys`, `clear`; capped at `64` keys, `2 MiB` total UTF-8 bytes, and `256`-char keys, throwing `SessionStateLimitError` with `STATE_LIMIT_EXCEEDED`, JSON-cloned, `Map`-backed, never written to disk) scoped per stdio session and isolated per HTTP `Mcp-Session-Id` / stateless request, exposed inside QuickJS via bounded synchronous RPC over `MessageChannel`/`SharedArrayBuffer`/`Atomics.wait` (`src/session-state.mjs`, `src/executor.mjs`, `src/mcp-server.mjs`, `src/run.mjs`, `src/sandbox/quickjs-bootstrap.mjs`, `src/sandbox/quickjs-runner.mjs`, `src/sandbox/quickjs-worker.mjs`, `src/sandbox/quickjs-worker-host.mjs`, `types.d.ts`, `README.md`).
- **Asynchronous QuickJS worker-pool pre-warm:** added coalesced, idempotent `pool.warm()` to preload one unref'd QuickJS worker in `--serve-mcp` and `--http` without blocking startup or retaining the event loop, allowing `acquire()` to claim warming workers without duplicate spawns and closing cleanly on shutdown or listen failure (`src/sandbox/quickjs-worker.mjs`, `src/sandbox/quickjs-worker-host.mjs`, `src/mcp-server.mjs`, `src/http-server.mjs`).
- **Dynamic `notifications/tools/list_changed` invalidation:** stdio upstreams emitting `notifications/tools/list_changed` now invalidate only the affected alias's catalog cache, upstream `annotations`, and read-only `--cache` eligibility, while `--serve-mcp` over stdio advertises `capabilities.tools.listChanged: true` and forwards notifications when `--catalog-limit > 0` with configured upstreams (`src/mcp-client.mjs`, `src/mcp-server.mjs`, `src/http-server.mjs`, `src/run.mjs`).
- **Standard MCP `annotations` on all own tools:** `read_spill`, `list_tools`, `search_tools`, `describe_tool`, and `list_spills` now declare `{ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }`; `run_code` reflects `--allow-destructive` and `--policy readonly` (`src/mcp-server.mjs`).

### Changed

- **Progressive discovery, paginated `list_tools`, and compact CLI `--list-tools`:** `search_tools` splits `camelCase`/`PascalCase` linearly, normalizes light singular/plural tokens, scores prefix matches below exact matches, and exposes `destructive`/`policy`/`readOnly` flags (`src/tool-search.mjs`, `src/mcp-server.mjs`); `describe_tool` resolves unique raw tool names, lists exact candidates when ambiguous, suggests closest full/raw matches, and returns `description` plus policy flags; `list_tools` adds `limit`/`offset` pagination (default `limit: 50` without `filter` plus a `16,000`-char safety cap) returning `total`, `truncated`, `nextOffset`, and `hint`; CLI `--list-tools` omits raw upstream `outputSchema` by default and adds compact TypeScript `signature` (`--raw-schemas` opt-in; shared `formatEntrySignature` in `src/ts-types.mjs`, `src/run.mjs`, `src/lib.mjs`).
- **Universal B1 return-type inference:** when an upstream omits `outputSchema` and `structuredContent`, `recordInferredType` now also infers return types from parsed JSON objects/arrays in `content[0].text` (`src/ts-types.mjs`, `src/mcp-client.mjs`, `src/mcp-http-client.mjs`).
- **Strict compact `outputSchema` arrays:** added explicit `items` schemas to all array fields in `TOOL_OUTPUT_SCHEMAS` and compacted verbose descriptions (`src/mcp-server.mjs`).
- **Re-measured benchmark & release metadata:** archived `bench/results/benchmark-2026-12-20-v2.1.md`, aligned `--catalog-limit 0` baseline metrics (`~1,900 tok`, `7.4 KB`, break-even `~34` synthetic / `~15` real tools) in `README.md` and `docs/recipes.md`, and bumped version to `2.1.0` in `package.json`, `server.json`, and `README.md`.

### Fixed

- **Hardened secret redaction & `handleRunCode` catch (`src/redact.mjs`, `src/mcp-server.mjs`):** added `Authorization: Bearer`/`Basic` redaction (preserving the scheme), single-count JWT redaction, and modern credential prefixes (`github_pat_`, `gh[pousr]_`, `glpat-`, `xox[baprs]-`, `AIza`, `npm_`, `pypi-`, `(?:sk|rk)_(?:live|test)_`, `ASIA`), protected Windows/POSIX paths, UUIDs, and 40/64-char hex SHAs from entropy false positives, and redacted `e.message` in `handleRunCode`'s outer `catch` when `--redact` is enabled.

## [2.0.1] - 2026-12-20

### Added

- **Disable nested call trace (`--call-trace-limit 0`):** `--call-trace-limit 0` (and `callTraceLimit: 0` in `runProgram`) now disables call-trace recording and omits `stats.calls` and `stats.callsSummary` across CLI, `--serve-mcp`, `--http`, and `mcp-code-mode/lib` (`src/call-trace.mjs`, `src/run.mjs`, `src/lib.mjs`, `src/executor.mjs`). Negative values, empty `--call-trace-limit=`, non-integers, and integers outside `Number.isSafeInteger` fail fast with exit `2` / `RangeError` before touching upstreams.

### Changed

- **Self-correcting DX hints & contract docs (`src/executor.mjs`, `src/tools.mjs`, `src/mcp-server.mjs`, `src/run.mjs`, `types.d.ts`, `README.md`):** Calling `tools.<alias>.<tool>()` or `callTool("<alias>.<tool>")` for a registered MCP server now suggests `tools.mcp.<alias>.<tool>` (`did you mean mcp.<alias>.<tool>?`); `SyntaxError` on TypeScript type annotations now explains that `run_code` executes plain JavaScript (without false positives on object literals, destructuring, or ESM `import`/`export`), and the single-line `-e` truncation hint also matches Bun/JSC's `Unexpected end of script`. Updated `--help`, `SERVER_INSTRUCTIONS`, `wireTools()`, `schemaRunCode()`, `types.d.ts`, and `README.md` to document `tools.mcp.<alias>.<tool>` and the 3-argument `mapBounded(items, limit, (item, i, signal) => ...)` signature.
- Bumped version to `2.0.1` in `package.json`, `server.json`, and `README.md`.

### Fixed

- **QuickJS `ToolCallError` subclass parity & hardening (`src/sandbox/quickjs-runner.mjs`, `src/sandbox/quickjs-bootstrap.mjs`):** Preserved `name`, `code` (`DESTRUCTIVE_TOOL_BLOCKED`, `DESTRUCTIVE_POLICY_UNVERIFIED`), and `toolName` across both in-process and worker-pool QuickJS execution, hardened with a per-run random nonce (`randomBytes(16)`), private `WeakMap` tracking, `defineDataProp`, and null-prototype `makeSandboxEscapeError` against `ToolCallError`/`ExecutionTimeoutError` spoofing, `Symbol.hasInstance` tampering, and `Object.prototype` getter/setter poisoning.
- **Actionable `opts.signal` validation (`src/core.mjs`, `src/tools.mjs`, `src/executor.mjs`, `src/sandbox/quickjs-bootstrap.mjs`):** Host and QuickJS dispatch now validate `opts.signal` before incrementing `toolCalls`/`directExecCalls` or emitting audit receipts, throwing a `TypeError` naming `AbortSignal` and `mapBounded(items, concurrency, (item, index, signal) => ...)`.

## [2.0.0] - 2026-12-20

### Breaking Changes

- **Secret redaction enabled by default (`--redact`, B3):** spills and bounded envelope previews now scrub known credential prefixes (`sk-`, `ghp_`, `AKIA`), PEM private keys, URL `user:pass@` userinfo, and high-entropy 32+ char tokens (Shannon entropy >= 4.2) to `[redacted]`, reporting `stats.redaction.count` when matches occur. Pass `--redact=off` (library: `redact: false`) to restore unredacted output; `run_code` arguments cannot disable it.
- **Destructive upstream MCP tools blocked by default (`--allow-destructive`, B6):** tools declaring `annotations.destructiveHint: true` are now rejected before dispatch inside code-mode programs (CLI, `--serve-mcp`, `--http`, and `runProgram`) with stable code `DESTRUCTIVE_TOOL_BLOCKED` (and unreadable upstream catalogs fail closed with `DESTRUCTIVE_POLICY_UNVERIFIED`, cached per run). Invoke destructive tools natively, or pass `--allow-destructive` (library: `allowDestructive: true`) to compose them in code; `run_code` arguments cannot relax the policy.
- **Deterministic QuickJS escape blocking (`SANDBOX_ESCAPE_BLOCKED`, B7):** inside `--sandbox quickjs`, reading or writing blocked globals (`process`, `globalThis.process`, `fetch`, `require`, `WebAssembly`, `execTool`, `execJson`) and calling dynamic `import()` now throw `SandboxEscapeError` with stable code `SANDBOX_ESCAPE_BLOCKED` (and `error.kind: "sandbox"`) instead of returning `undefined` or generic errors, while preserving local lexical shadowing and `Object.keys(globalThis)`.

### Added

- **Typed output SDK (`src/ts-types.mjs`, B1):** `list_tools`, `describe_tool`, and the embedded `run_code` catalog emit compact TypeScript signatures derived from upstream `inputSchema` and `outputSchema` (without echoing raw `outputSchema` in `list_tools`); when an upstream omits `outputSchema`, return types are inferred from real `structuredContent` responses into a session-scoped in-memory LRU (cap 200, marked `[inferred]`).
- **Progressive discovery (`src/tool-search.mjs`, B2):** added `search_tools(query, limit?)` (zero-dep BM25-style lexical ranking across name, parameters, and description; catalogs under 20 tools return everything with `smallCatalog: true`) and `describe_tool(name)` (returns only `{ name, signature }` with closest-match suggestions on typos), exposed alongside `list_tools` under `--catalog-limit 0` or over-budget catalogs.
- **MCP 2026-07-28 `outputSchema` & `structuredContent` on own tools (B4):** all own tools (`run_code`, `read_spill`, `list_tools`, `search_tools`, `describe_tool`, `list_spills`) declare JSON Schema 2020-12 `outputSchema` in `tools/list` and return `structuredContent` matching `JSON.parse(content[0].text)` (`{ ok, text }` fallback when `--no-spill` truncates mid-envelope; errors stay plain text); verified stateless `tools/list` and `tools/call` over HTTP/stdio without `initialize` or `Mcp-Session-Id`.
- **Bounded nested call trace (`src/call-trace.mjs`, B5):** added `stats.calls` (`{ alias, tool, durationMs, bytesIn, bytesOut, spilled }`, top-N slowest completed calls), `stats.callsSummary` (`total`, `limit`, `omitted`, `durationMs`, `bytesIn`, `bytesOut`, `spilled`), and host-owned `--call-trace-limit <n>` (default 20; library: `callTraceLimit`).
- **Published 3-way typed-output benchmark (`bench/benchmark.mjs`, `bench/results/benchmark-2026-12-20.md`, B10):** added Scenario 6 comparing Plain MCP (untyped and with `outputSchema`) vs `mcp-code-mode` untyped vs `mcp-code-mode` typed on the 200-tool `test/fixtures/search-catalog-mcp-server.mjs` fixture (`--typed` opt-in), reporting exact UTF-8 bytes/KB alongside declared `chars / 4` estimates.

### Changed

- **`--serve-mcp` initialize instructions (`src/mcp-server.mjs`):** both host and QuickJS-WASM instruction strings name `read_spill`'s paging (`offset`/`maxChars`) and regex search (`query`, `all: true`) modes, `spill.read()`/`spill.grep()`, redaction, call trace, and destructive-tool policy contracts.
- **Sandbox boundary documentation (`README.md`, `SECURITY.md`, `docs/sandbox.md`, `src/run.mjs`):** added the 2-row `Sandbox Boundary` table clarifying that `--sandbox none` is host Node/Bun (NOT a sandbox) and recommending `--sandbox quickjs` for hosts where models write unreviewed code.
- **Packaged skills (`skill_version` `8`), docs, and types:** synced all 4 `SKILL.md` files and `--print-skill --slim` (`DESTRUCTIVE_TOOL_BLOCKED`, `SANDBOX_ESCAPE_BLOCKED`, default redaction, `~1.8k` static schema tokens), aligned `--help` and `docs/recipes.md` to `~1.8k` (`~1,773 tok`, `6.9 KB`), added `EnvelopeStats.redaction` in `types.d.ts`, and bumped version to `2.0.0` in `package.json`, `server.json`, and `README.md`.

### Fixed

- **`src/redact.mjs`:** inspect slash-separated segments individually for path-like POSIX/URL tokens (no `+`/`=`) so macOS `/var/folders/...` paths and public URLs are not corrupted to `[redacted]`, while secrets embedded in path segments and base64 secrets with `/` remain redacted.
- **`examples/serve-mcp-demo.mjs`:** raised `CODEMODE_MAX_OUTPUT_CHARS` from `1200` to `4200` and asserted Step 2's 5 filtered open issues return inline (preventing `stats.calls` from pushing Step 2 into a spill and printing `Returned JSON : undefined`, while keeping Step 3's lossless disk spill intact).
- **`bench/benchmark.mjs`:** fixed negative-reduction formatting (`--57%`) and winner selection on row `1e` (`Direct MCP` now wins honestly with guarded `breakEvenTools` break-even calculation).

## [1.10.2] - 2026-12-19

### Changed

- **Hero visibility of host guardrails (`README.md`):** added a bullet to the intro covering the opt-in host-side audit receipts (`--audit-log`) and per-run quotas (`--max-tool-calls`, `--max-upstream-bytes`, `--max-inflight`, `--subcall-timeout-ms`), so readers see them before the flags section.
- **`--help` synopsis (`src/run.mjs`):** the program-mode and `--serve-mcp` usage lines now list `--audit-log`, `--audit-actor` and the four quota flags; the detailed `audit:` and `quota:` sections are unchanged.
- **Packaged skills (`skill_version` 7):** `SKILL.md`, `skills/*` and the slim skill now document the stable quota codes (`QUOTA_TOOL_CALLS`, `QUOTA_UPSTREAM_BYTES`, `QUOTA_INFLIGHT`, `SUBCALL_TIMEOUT`) and tell agents to report the code and lower fan-out instead of retrying in a loop; `CANONICAL_SKILL_VERSION` bumped to `7`.
- **`docs/lib.md`:** the quota-defaults note now reads "behaves exactly as before quotas existed" instead of pinning 1.9.1.
- Release version bumped to `1.10.2` in `package.json`, `server.json` and `README.md`. Tests cover the `--help` synopsis flags and the quota codes in every packaged skill and the slim skill.

## [1.10.1] - 2026-12-19

### Fixed

- **Optional QuickJS peers in cancellation tests (`test/v110-cancellation.test.mjs`):** the three QuickJS worker-pool tests now skip only when `loadQuickJSModule()` throws `SandboxUnavailableError` with the missing-peer message; any other import or initialization error surfaces instead of being swallowed, so CI and Publish pass without installing `quickjs-emscripten-core` / `@jitl/quickjs-ng-wasmfile-release-sync`.
- **Per-sub-call timeout timer (`src/quota.mjs`):** `subcallTimeoutMs` no longer `unref()`s its timer, so the abort fires even when the awaited sub-call leaves no other handle keeping the event loop alive (previously a plain process could exit before the timeout; Node 20/22 CI cancelled six quota tests). Covered by a new child-process test in `test/v110-quota.test.mjs`.
- **Single-line `-e` `SyntaxError` hint (`src/executor.mjs`):** also matches Bun's `Unexpected EOF` message, so the `--body-file` / `stdin (-)` hint is emitted under Bun.

### Changed

- **Documentation and packaged skills aligned with the 1.10.x runtime:** README (CI matrix, host vs QuickJS worker/timeout wording, built-in plugins `gh`/`engram`/`moli`/`obscura`, `--install-skill`/`--print-skill` targets including `generic`/`--dir`/`--slim`, sandbox flags/env and `--spill-index`, package specifier `@sontoriyama/mcp-code-mode/lib`, tarball size badge), docs (`lib.md`, `pig.md`, `setup.md`), `types.d.ts` (`compressionRatio`, env comment), `AGENTS.md` (security invariant and CI job breakdown), bench comments/probe prompt/results note, publish workflow example, and the packaged `SKILL.md` / `skills/*` (sandbox rule scoped to `--sandbox none` vs optional `--sandbox quickjs`; `CODEMODE_MAX_OUTPUT_CHARS` 8000 CLI / 32000 `--serve-mcp`). No runtime behavior change.
- Release version bumped to `1.10.1` in `package.json`, `server.json` and `README.md`.

## [1.10.0] - 2026-12-19

### Added

- **Opt-in host-side per-run quotas (default off):** `maxToolCalls`, `maxUpstreamBytes`, `maxInflight`, `subcallTimeoutMs` in the lib config and `--max-tool-calls`, `--max-upstream-bytes`, `--max-inflight`, `--subcall-timeout-ms` on the CLI (each a positive integer `>= 1`). They are host-only and cannot be set from `run_code` arguments (`schemaVersion` stays `1`). With none configured, behavior is unchanged from 1.9.1.
- **Single enforcement point with stable error codes:** enforcement happens at the host dispatch shared by every front-end, with per-run counters in a closure (no mutable globals). Exceeding a limit rejects before dispatch with `QUOTA_TOOL_CALLS`, `QUOTA_UPSTREAM_BYTES`, or `QUOTA_INFLIGHT` (`maxInflight` rejects immediately instead of queueing); `subcallTimeoutMs` aborts only that sub-call via its own `AbortController` merged with the run signal (`SUBCALL_TIMEOUT`) and leaves the run alive. Audit receipts keep their schema: pre-dispatch rejection is `decision: "denied"`, `status: "error"`; upstream bytes exceeded after a response is `decision: "allowed"`, `status: "error"`; sub-call timeout is `decision: "allowed"`, `status: "timeout"` — no payloads or PII.
- **Additive `quota` envelope field:** present only when at least one quota is configured, carrying `limits`, `used` (`toolCalls`, `upstreamBytes`), `inflightPeak`, and `rejected` (`toolCalls`, `upstreamBytes`, `inflight`, `timeouts`).
- **Cancellation hardening:** the QuickJS worker pool `close()` is memoized (one shared shutdown promise, idempotent) and settles in-flight runs on close; the MCP HTTP client now handles inbound `notifications/cancelled` best-effort (matching pending calls settle, unknown ids are ignored, and the read loop is never blocked).

### Changed

- `maxUpstreamBytes` is measured on the host-received payload: the MCP HTTP transport aborts mid-stream as soon as the remaining budget is crossed, while stdio/CLI transports compare per complete response. Existing buffer guards (16 MiB stdio/HTTP, 10 MiB sandbox) are unchanged.
- Documented the quota config keys and enforcement semantics in `docs/lib.md`, the config and envelope fields in `types.d.ts`, and the CLI flags in `README.md`; release version bumped to `1.10.0` in `package.json`, `server.json`, and `README.md`.
- Invariants kept: stdout stays pure in `--serve-mcp` (no quota/cancellation logs to stdout), audit sink failures never break dispatch, canonicalization limits (depth 64, 100k nodes, 4M chars) are untouched, and nothing depends on POSIX signals.

## [1.9.1] - 2026-12-19

### Changed

- **Timing-tolerant tests:** `test/sandbox-quickjs.test.mjs` now relies on the observed concurrency (`maxInFlight === 4`) with a generous ceiling instead of a tight wall-clock assertion, gives the happy-path `run_code` calls in the worker-pool test a per-call `timeoutMs: 2000` so a cold QuickJS-WASM worker boot cannot race the 300 ms default, and the three `list_tools` hang-server tests in `test/v010.test.mjs` raise `CODEMODE_CATALOG_TIMEOUT_MS` from 250 ms to 1000 ms so Windows spawn latency cannot race the timeout.
- **README clarifications:** the spilled file is documented as the serialized envelope of the program's return value (raw upstream payloads stay on disk only if returned or written by the program), and direct `execTool`/`execJson` helpers are documented as never cached.

## [1.9.0] - 2026-12-19

### Added

- Host-side audit receipts: `--audit-log <file>` (NDJSON, 0600), `--audit-actor`, `auditLogPath` / `onAuditReceipt` / `auditActor` / `auditHmacKey` in `runProgram`, and `serve-mcp` support. One receipt per sub-call (allowed, cached, denied, error, timeout, aborted) with HMAC-SHA256 args hash; no args, payloads, messages or keys are recorded. Key: `MCP_AUDIT_HMAC_KEY` (hex/base64, >=32 bytes) or ephemeral.
- `run_code` accepts `noCache` to bypass the call cache per run; `params._meta` correlation tags (`correlationId`, `requestId`, `traceparent`, `progressToken`) are sanitized into receipts as `metaCorrelationId` (never forwarded upstream).

## [1.8.3] - 2026-12-18

### Fixed

- **Bounded retry for lazy `UNKNOWN` mergeability in `gh.prStatus` (`src/plugins/gh.mjs`, `test/gh-plugin.test.mjs`):** `tools.gh.prStatus` now retries up to 2 times with linear backoff (`800ms`, `1600ms`, respecting `AbortSignal`) when an open PR returns `mergeable: "UNKNOWN"` or `mergeStateStatus: "UNKNOWN"` for requested mergeability fields, without retrying `CLOSED`/`MERGED` PRs.
- **Skill guidance on `null`/`UNKNOWN` fields (`src/skills-source.mjs`, `SKILL.md`, `skills/*/SKILL.md`):** Clarified across all 4 packaged skills that `null` or `UNKNOWN` fields must be treated as unverified and never summarized as clean, false, or unblocked.

## [1.8.2] - 2026-12-17

### Fixed

- **Strict spill option validation with `did-you-mean` (`src/executor.mjs`, `test/v182-dx.test.mjs`):** `spill.read`, `spill.grep`, and `spill.list` now reject unknown option keys with a `TypeError` and closest-match suggestion (including null-prototype `limit -> maxChars` alias on `spill.read`), preventing silent no-ops such as `spill.grep({ context: 0 })`.
- **Single-line `-e` `SyntaxError` hint (`src/executor.mjs`):** Narrowed the `-e` truncation hint to single-line `SyntaxError` inputs (`!source.includes('\n')`) and pointed to `--body-file <file>` or `stdin (-)` for Windows `.cmd` shim truncation.
- **CLI `--help`, slim skill, and `README.md` DX polish (`src/run.mjs`, `src/skills-source.mjs`, `README.md`):** Documented all `spill.grep` options (`contextChars`, `maxMatches`, `offsetsOnly`), fixed `spill.read` `maxChars` in `--print-skill --slim`, clarified `stdout` JSON vs `stderr` `[codemode]` (`2>&1` / `CODEMODE_QUIET=1`), and highlighted *"The envelope is always parseable JSON. Truncation is never blind."* in the hero.

## [1.8.1] - 2026-12-17

### Fixed

- **Cross-platform explicit spill directory resolution (`src/spill.mjs`, `test/v170.test.mjs`):** `resolveOutDirConfig` now dispatches `win32.resolve` vs `posix.resolve` according to `platform` when resolving `explicitDir` / `CODEMODE_SPILL_DIR` / `CODEMODE_OUT_DIR`, fixing deterministic POSIX CI/Publish failures on `v1.8.0` where Windows paths were resolved with host POSIX `path.resolve`.

## [1.8.0] - 2026-12-17

### Added

- **Path-based manifest validation (`src/manifest.mjs`):** `createManifestTools` now reports exact paths (`manifest`, `manifest.tools`, `manifest.tools["ns.tool"].cmd/args/parse/timeout/params`) with a minimal example on root/map errors, rejecting `tools` arrays instead of iterating numeric indices.
- **`resultShape` & `resultHeadIsPartial` in spilled envelopes (`src/executor.mjs`, `types.d.ts`):** `formatBoundedEnvelope` includes a cheap, deterministic `resultShape` (`type`, `length`, bounded `keys`/`itemKeys`, `bytes` for TypedArrays/`Buffer`, `try/catch`-guarded) and `resultHeadIsPartial` (`boolean`) alongside `resultHead`, degrading `resultHead` before `resultShape` on tight budgets.
- **Opt-in 60s TTL cache for `gh` & `engram` plugins (`src/cache.mjs`, `src/tools.mjs`, `src/plugins/gh.mjs`, `src/plugins/engram.mjs`, `src/run.mjs`, `src/lib.mjs`, `src/mcp-server.mjs`):** Marked `gh.*` and `engram.search` with `annotations: { readOnlyHint: true }` and wrapped them via `wrapPluginToolWithCache` using a 60s default TTL (`DEFAULT_PLUGIN_CACHE_TTL_MS`), SHA-256 auth/env fingerprint (`GH_TOKEN`/`GITHUB_ENTERPRISE_TOKEN`/`APPDATA`/`ENGRAM_*`), canonical `cwd` scoping, and per-run `AsyncLocalStorage` + `WeakMap` `ageMs` (`maxAgeMs`) stats.
- **`--print-skill --slim` & Windows `%LOCALAPPDATA%` default spill dir (`src/skills-source.mjs`, `src/spill.mjs`, `src/run.mjs`):** Added `--print-skill --slim` (< 400 tokens) and defaulted Windows managed spills to `%LOCALAPPDATA%\mcp-code-mode\spills` (requiring drive-letter absolute paths and falling back to `tmpdir()`).

## [1.7.2] - 2026-12-16

### Changed

- **`README.md` hero, sandbox visibility, and badges:** Refocused the hero on catalog collapse, 1-turn batching, lossless disk spill, and optional QuickJS-WASM isolation; added a top-level `--sandbox none` vs `--sandbox quickjs` comparison table; fixed obsolete "not a sandbox" wording on `--allow-tools` and `Threat model` to match `--sandbox quickjs`; added dynamic npm version/downloads badges and a `Security & Directories` section (Glama badge + links to Official MCP Registry, Glama, MCPRush, `SECURITY.md`, and `docs/sandbox.md`).

## [1.7.1] - 2026-12-16

### Fixed

- **`extractMissingToolHint` (`src/executor.mjs`):** Check `Object.hasOwn(api, prop)` before filtering keys to functions in both `hitMcp` and `hit` (prevents false `does not exist` errors on `tools.mcp.<alias>()`), and support bracketed MCP aliases (`tools.mcp["my-server"].typo()`).
- **`findClosestMatch` (`src/core.mjs`):** Tighten short-identifier threshold (`maxLen <= 1 ? 0 : maxLen === 2 ? 1 : ...`) so 1–2 char names do not match completely unrelated candidates.

## [1.7.0] - 2026-12-16

### Added

- **Bounded `resultHead` preview in spilled envelopes (`src/executor.mjs`, `types.d.ts`):** `formatBoundedEnvelope` now reserves up to 512 chars (max 25% of `maxChars`, guarded by `Number.isFinite`) for `resultHead` when budget allows, giving callers immediate shape/summary visibility on spilled outputs without breaking tight-budget degradation.
- **`spill.grep({ limit?, offsetsOnly? })` and MCP `read_spill({ offsetsOnly? })` (`src/executor.mjs`, `src/mcp-server.mjs`, `src/run.mjs`, `src/skills-source.mjs`):** Added `limit` as an alias for `maxMatches` and `offsetsOnly: true` (across both in-memory and streaming paths) to return `{ offset }` / `{ file, offset }` entries without `match`/`before`/`after` text.
- **Cacheability visibility in `stats.cache` (`src/run.mjs`, `src/lib.mjs`, `src/mcp-server.mjs`, `types.d.ts`):** `stats.cache` now reports `cacheableTools` (and an explanatory `note` when `0`), making it explicit that `--cache` applies only to MCP tools declaring `annotations.readOnlyHint: true`.
- **Closest-match "did you mean" hints on missing tools (`src/core.mjs`, `src/executor.mjs`, `src/tools.mjs`):** Added `findClosestMatch` (with triangle-inequality early exit and length cap) to suggest the closest callable tool in `tools.<ns>.<prop>`, `tools.mcp.<alias>.<prop>`, and `callTool()` errors.

## [1.6.0] - 2026-12-16

### Added

- **Single source of truth & CI drift check for skills (`src/skills-source.mjs`, `scripts/sync-skills.mjs`):** Unified `SKILL.md`, `skills/commandcode/SKILL.md`, `skills/antigravity/SKILL.md`, and `skills/pig/SKILL.md` to `skill_version: "6"` from `src/skills-source.mjs` (including `signal` in inline scope), with `npm run skills:sync` and `npm run skills:check` (`--check` verified in tests).
- **`gh` plugin `compact: true` opt-in (`src/plugins/gh.mjs`):** Added `PR_COMPACT_FIELDS` (omits `reviews`, `comments`, `statusCheckRollup`), `ISSUE_COMPACT_FIELDS` (omits `comments`), `resolvePrFields`, and `resolveIssueFields`, keeping `PR_FIELDS` / `ISSUE_FIELDS` unchanged by default and rejecting `compact: true` combined with explicit `fields`.
- **Generic host & zero-skill support (`src/setup.mjs`, `src/doctor.mjs`, `src/run.mjs`):** Added `--setup --target generic --dir <dir>` (writes `<dir>/mcp.json` using the atomic JSON setup pipeline) and `--install-skill generic --dir <dir>` (writes `<dir>/SKILL.md`), plus `--print-skill generic` and `--serve-mcp --catalog-limit 0` zero-skill documentation.
- **Remote HTTP warning (`src/http-server.mjs`):** Emits an explicit `stderr` warning when `--allow-remote` binds beyond loopback with no built-in authentication.

### Changed

- **`README.md` positioning:** Opened with the zero-dependency context firewall positioning (zero-skill `--serve-mcp --catalog-limit 0` proxy + structured CLI/spill runner) and made the 1-to-1 passthrough row explicitly state `0%` turn savings (`turnsSaved: 0`).

## [1.5.1] - 2026-12-16

### Fixed

- **`signal` injected in `-e` / `stdin` / `--body-file` (`src/executor.mjs`):** Added `'signal'` and `scope.signal` to `executeSourceCode` and `validateProgram` `AsyncFunction` signatures so inline/stdin/body-file programs passing `{ signal }` to `execTool` or `mapBounded` no longer throw `ReferenceError: signal is not defined`. Note: because `signal` is now a formal parameter of the async body, top-level `const signal = ...` or `let signal = ...` declarations in `-e` / `stdin` / `--body-file` will collide with it (`SyntaxError`).
- **`README.md` `execTool` example:** Fixed `execTool` example to read `.length` on the returned raw stdout string rather than `.stdout.length`, and renamed the key from `bytes` to `chars`.

### Added

- **`--list-tools` transversal `helpers` (`src/run.mjs`):** Added a structured `helpers` array (`execTool`, `execJson`, `callTool`; `callTool` only under `--sandbox quickjs`) to `--list-tools` JSON output, preserving when `hint` is emitted (only when empty with no tool sources configured).

### Changed

- **`--help` runtime contract (`src/run.mjs`):** Documented `execTool(toolName, cmd, args: string[], opts?)` (explicitly noting it returns the raw stdout string, NOT `{ stdout }`), `execJson(toolName, cmd, args: string[], opts?)`, `signal`, the `-e` globals vs `<program.mjs>` `run({...})` argument contract, `--sandbox quickjs` omissions, and `--body-file` / `stdin` for multiline scripts.
- **Actionable `SANDBOX_IMPORT_ERROR` (`src/executor.mjs`):** Centralized QuickJS import error messages and updated them to point directly to `--body-file <file>`, `-e "<js>"`, `stdin (-)`, or `MCP run_code`.
- **Threat Model & `turnsSaved` docs (`README.md`):** Clarified host-privilege execution, external-payload prompt injection, QuickJS ~70x CPU-loop tradeoff (`spill.grep` stays in the sandbox; host Node / `execTool` run outside it), and that `turnsSaved: 0` on single-call runs is honest (`max(0, toolCalls - 1)`).

## [1.5.0] - 2026-12-16

### Changed

- **Transport-decoupled CLI output bounds (`src/run.mjs`, `src/executor.mjs`):** CLI runs now default to `8,000` chars / `8,192` UTF-8 bytes with proactive spill at `4,096` bytes so shell harnesses that mid-truncate `stdout` at ~8–16 KB still receive valid JSON and a recoverable spill file. `--serve-mcp` and programmatic `executeProgram()` remain unchanged at `32,000` chars. Setting `CODEMODE_MAX_OUTPUT_CHARS=32000` restores legacy 32 KB inline CLI output and disables proactive 4 KB spills.

### Added

- **Head-anchored `spill` pointer & byte telemetry (`src/executor.mjs`):** `spill` is now serialized as the first top-level JSON key (within the first ~250 bytes of `stdout`), and byte-capped truncated envelopes include `totalBytes` and `maxBytes`.
- **`--no-spill` / `CODEMODE_NO_SPILL=1` across all modes (`src/run.mjs`, `src/mcp-server.mjs`, `src/http-server.mjs`):** Wired end-to-end across CLI, `--serve-mcp`, and `--http` (with `noSpill = parseNoSpillEnv()` as default in `createDispatcher` and `runMcpServer`).
- **`pruneSpillDir()` grace window & hard cap (`src/spill.mjs`):** Added `DEFAULT_SPILL_MIN_AGE_MS` (`15` min, `CODEMODE_SPILL_MIN_AGE_MS`) to protect concurrent subagent spills from premature count-based eviction, bounded by `hardMaxFiles` (`Math.max(limit * 4, 200)`).

### Fixed

- **Single-pass UTF-16/UTF-8 safe `boundOutput()` (`src/executor.mjs`):** Enforces both `maxChars` and `maxBytes` in one pass without splitting UTF-16 surrogate pairs or multi-byte UTF-8 sequences, and applies `outcome.maxBytes` in `formatBoundedEnvelope()`'s post-loop fallback.
- **Async Windows `renameWithRetry` (`src/executor.mjs`):** Uses `fs/promises.rename` with exponential backoff (`15 / 30 / 60 ms`) instead of blocking the event loop.

## [1.4.0] - 2026-12-15

### Changed

- **Windows `--direct-node` default in `--setup`:** On `win32` (npm package with `src/run.mjs` on disk), `mcp-code-mode --setup` now writes `node.exe` + absolute `src/run.mjs` by default so desktop/GUI hosts that spawn without a shell (Jan, Chatbox, etc.) start `codemode` cleanly with zero `.cmd` shim warnings. Pass `--no-direct-node` to opt out and write the `mcp-code-mode` command instead (existing `<= 1.3.3` entries with `command: "mcp-code-mode"` will report `conflict` until re-run with `--force` or `--no-direct-node`).

### Improved

- **Proactive `run_code` & `read_spill` descriptions:** `run_code` now instructs hosts to prefer one `run_code` batch over N sequential calls whenever a task lists, paginates, filters, or fans out; `read_spill` highlights regex search (`query`, and `all: true` across every spill in the project).
- **Forward-looking skill triggers (`SKILL.md` v4, `antigravity` v4, `commandcode` v5):** Skills now trigger proactively on the first call when a task smells like a list, pagination, fan-out, or verbose output (> 8–16 KB) instead of waiting for 4 direct calls, and document `read_spill({ all: true, query })` and `--always-spill`.
- **README High-Leverage Patterns:** Added concrete patterns for `read_spill({ all: true, query })`, sliding-window `spill.grep()`, `--always-spill`, and `--serve-mcp --http` + `--cache` as a shared local gateway.

## [1.3.3] - 2026-12-15

### Fixed

- **QuickJS-WASM `worker_threads` two-layer watchdog:** Standard `--sandbox quickjs` executions now run inside a `worker_threads` Worker with a `SharedArrayBuffer` soft-cancel flag in `setInterruptHandler` plus a `worker.terminate()` hard-kill after a short grace period (~75 ms). Synchronous C/WASM loops and GC thrashing (e.g. `while (true) a.push('x'.repeat(1024 * 1024))` at `8` MiB) now terminate cleanly within `timeoutMs` instead of hanging or freezing `--serve-mcp`.
- **Reusable Worker pool in `--serve-mcp` (stdio and `--http`):** Added `createQuickJSWorkerPool` (1 active run per Worker, automatic recycle after hard-kill or WASM errors, idle `error`/`exit` eviction, and read-only `spill` inside the Worker via `spillConfig`).

## [1.3.2] - 2026-12-15

### Fixed

- **`--cache` in `--serve-mcp` (stdio and `--http`):** `loadCacheableTools()` is now hoisted and invoked before `executeProgram()` inside `handleRunCode`, and `mcp-server.mjs` / `http-server.mjs` forward per-run `stats.cache` deltas (`hits`, `misses`). Previously `--cache` was a silent no-op in `--serve-mcp` mode.
- **Repeatable `--plugins` flag:** `--plugins gh --plugins engram` now accumulates and deduplicates instead of overwriting, avoiding PowerShell CSV-splitting friction (`--plugins none` or `--plugins=` still clears).

### Improved

- **Self-guiding CLI hints:** `--help` (`usageText()`) now includes a concise `runtime:` contract line and points to `--print-skill` / `--install-skill`; truncated CLI spill hints clarify that `spill.read()` returns the parsed envelope object and mention `spill.grep({ pattern, path })`.

## [1.3.1] - 2026-12-15

### Fixed

- **`--validate --sandbox quickjs` parity and `SyntaxError` revival:** `validateProgram` now rejects `mode === 'file'` and ESM `import`/`export` syntax under `sandbox: 'quickjs'` with `SandboxImportError` (`kind: 'sandbox'`), matching runtime fail-closed behavior; `reviveGuestError` in `src/sandbox/quickjs-runner.mjs` instantiates a real `SyntaxError` when `dumped.name === 'SyntaxError'`.
- **Cooperative `mapBounded` `signal` in QuickJS:** `mapBounded` in `src/sandbox/quickjs-bootstrap.mjs` now passes a frozen `batchSignal` (`aborted`, `reason`, `addEventListener`, `removeEventListener`) to workers, aborts immediately on first worker failure, and `callTool` rejects immediately when `opts.signal.aborted` is true.
- **`spill.grep` validation order and error hint:** `grepSpill` in `src/executor.mjs` now validates `pattern`, `flags`, `limit`, and `context` before resolving the implicit spill target, and labels `op: 'grep'` in hints so regex `TypeError`s no longer attach `spill.read()` hints.
- **`--doctor` `codex` TOML consistency & `--help` `--serve-mcp` cache flags:** `describeMcpEntry` in `src/setup.mjs` now emits `commandResolved` across all TOML branches (`missing`, `ok`, `differs`), and `usageText()` in `src/run.mjs` documents `[--cache <dir>] [--cache-ttl <s>] [--no-cache]` on `--serve-mcp`.
- **Concise CLI exit `2` usage errors:** value/combination errors and `SetupUsageError` now print `[codemode] <msg>` and `Run "mcp-code-mode --help" for usage.` without dumping full `usage:`, while `ERR_UNKNOWN_FLAG` prints `usage:` followed by `[codemode] unknown flag: ...` on the last line.

## [1.3.0] - 2026-12-15

### Added

- **`--setup --sandbox quickjs` and `--doctor` recognition:** `--setup` now accepts `--sandbox quickjs` (combinable
  with `--direct-node`, including the `chatbox` target) to write `['--serve-mcp', '--sandbox', 'quickjs']` into agent
  configs, and `--doctor` recognizes those entries as `status: 'ok'` with `sandbox: 'quickjs'`. `setupMcpEntries`
  also guards `header.sandbox` with `sandboxApplied` when custom `args` are passed via the programmatic API.

### Fixed

- **`run_code` MCP tool description in `--sandbox quickjs` mode:** `wireTools()` in `src/mcp-server.mjs` now
  describes the QuickJS-WASM sandbox and `spill.read()/grep()/list()` instead of host `execTool`/`execJson` and
  `"NOT a sandbox"`.

### Documentation

- Documented QuickJS-WASM timeout behavior under heavy GC / C builtins pressure and the `--setup --sandbox quickjs`
  workflow in [`docs/sandbox.md`](./docs/sandbox.md).

## [1.2.1] - 2026-12-14

### Fixed

- **QuickJS-WASM bridge payload bounds for `listTools`:** `__host_listTools` now enforces `maxBridgeBytes` on both the
  incoming `filter` argument (`listTools.filter`) and the serialized tool list returned to the guest
  (`listTools.result`), matching the bounds already applied to `callTool`.
- **Per-call handle release in `__host_spill`:** stopped registering `__host_spill` return string handles in
  `handlesToDispose`, avoiding redundant disposal and unbounded handle-array growth in dense `spill.*` loops
  (`quickjs-emscripten-core` already disposes host-function return handles per call via `scope.manage()`).

### Documentation

- Clarified global vs. local resolution of optional QuickJS peer dependencies and updated the handle-disposal contract
  in [`docs/sandbox.md`](./docs/sandbox.md).

## [1.2.0] - 2026-12-14

### Added

- **Optional QuickJS-WASM sandbox (`--sandbox quickjs` / `CODEMODE_SANDBOX=quickjs`) with zero core dependencies.**
  Runs user code inside a fresh `quickjs-ng` WebAssembly `Runtime` + `Context` per execution (`-s FILESYSTEM=0`, no
  `node:fs`, `node:child_process`, `process.env`, `fetch`, `WebAssembly`, or host ESM imports) while keeping
  `@sontoriyama/mcp-code-mode` at 0 required `dependencies` via optional `peerDependencies`
  (`quickjs-emscripten-core` + `@jitl/quickjs-ng-wasmfile-release-sync`) and an injectable `sandboxOptions.provider`
  in `@sontoriyama/mcp-code-mode/lib`.
  - **Fail-closed:** requesting `--sandbox quickjs` without the optional peers installed throws
    `SandboxUnavailableError` (`code: "SANDBOX_UNAVAILABLE"`) with exact install instructions and never falls back to
    host `AsyncFunction` execution. `<program.mjs>` multi-file ESM mode is rejected with `SandboxImportError`, and
    host CLI plugins (`--plugins`) are disabled by default in sandbox mode unless `--allow-cli-plugins` is passed
    explicitly.
  - **Narrow JSON bridge & real concurrency:** exposes 4 temporary host primitives (captured in a closure and deleted
    from `globalThis` before user code runs) alongside tamper-resistant captured JS intrinsics, guest-side
    `mapBounded` with true host parallelism via `vm.newPromise()` + `executePendingJobs()` (no Asyncify re-entrancy
    limits), `ToolCallError` revival, sync `spill.read/grep/list`, and host + guest `maxBridgeBytes` enforcement.
  - **Resource limits & dual cancellation:** `--sandbox-memory-mb` (8..1024 MiB, default 64), `--sandbox-stack-kb`
    (64..8192 KiB, default 512), `setInterruptHandler` for synchronous infinite loops, `AbortSignal` / `timeoutMs`
    cancellation for in-flight host calls, and deterministic handle disposal.
  - **Diagnostics & docs:** `--doctor` reports advisory `sandbox.quickjs` availability without failing when peers
    are absent; documented in [`docs/sandbox.md`](./docs/sandbox.md) and [`SECURITY.md`](./SECURITY.md).

## [1.1.0] - 2026-12-13

### Added

- **`--setup` and `--doctor` support the `chatbox` target.** Chatbox 1.25.0 (MCP since 1.14) keeps every setting
  in one `config.json` under its Electron userData directory, and its MCP servers in `settings.mcp.servers` — an
  **array**, not a server map — where each element is `{id, name, enabled, transport}` and a stdio transport is
  `{type: "stdio", command, args, env?}`. `--setup` finds its own element by `name`, preserves the app's `id`, leaves
  `enabled` as the user set it (a switched-off server stays off rather than becoming a conflict), keeps every other
  server, `enabledBuiltinServers` and unrelated key untouched, and applies the usual atomic write, backup,
  idempotency, `--force`, symlink and verification guarantees to the array. Paths:
  `%APPDATA%\xyz.chatboxapp.app\config.json` on Windows,
  `~/Library/Application Support/xyz.chatboxapp.app/config.json` on macOS, and
  `$XDG_CONFIG_HOME/xyz.chatboxapp.app/config.json` or `~/.config/xyz.chatboxapp.app/config.json` on Linux. Chatbox
  creates the transport with `spawn(command, args)` and no shell, so on Windows the npm `.cmd` shim cannot start;
  use `--setup --agents chatbox --direct-node` there. Verified against `chatboxai/chatbox`
  (`src/renderer/packages/mcp/{types,controller}.ts`, `src/renderer/components/settings/mcp/utils.ts`) and a live
  `config.json` written by Chatbox 1.25.0 on Windows.

## [1.0.0] - 2026-12-13

### Added

- **`--setup --direct-node` flag for Windows hosts that cannot spawn `.cmd` shims.** Writes `process.execPath`
  (`node.exe` on Windows) as `command` and prepends the absolute path to `src/run.mjs` in `args`, without
  changing the default `mcp-code-mode` entry. Requires the npm package (`src/run.mjs` on disk); standalone
  binaries are already executable images and report a usage error. `--doctor` recognizes both the default
  entry and the `--direct-node` entry as `status: "ok"`, tagging the latter with `mode: "direct-node"` and
  emitting no wrapper warning.

- **`--setup` and `--doctor` support the `claude-desktop` and `anythingllm` targets.** Both write a flat
  `{command, args}` entry under `mcpServers` with the same atomic, backed-up, idempotent, symlink-safe
  guarantees, bringing the supported targets table to 19:
  - `claude-desktop`: `%APPDATA%\Claude\claude_desktop_config.json` on Windows,
    `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS, and
    `$XDG_CONFIG_HOME/Claude/claude_desktop_config.json` or `~/.config/Claude/claude_desktop_config.json` on Linux.
  - `anythingllm` (AnythingLLM Desktop, verified against `Mintplex-Labs/anything-llm`
    `server/utils/MCP/hypervisor/index.js` and AnythingLLM Desktop 1.11.1):
    `%APPDATA%\anythingllm-desktop\storage\plugins\anythingllm_mcp_servers.json` on Windows,
    `~/Library/Application Support/anythingllm-desktop/storage/plugins/anythingllm_mcp_servers.json` on macOS,
    and `$XDG_CONFIG_HOME/anythingllm-desktop/storage/plugins/anythingllm_mcp_servers.json` or
    `~/.config/anythingllm-desktop/storage/plugins/anythingllm_mcp_servers.json` on Linux.

### Changed

- **`--doctor` deduplicates repeated `commandWarning` strings across `mcpEntries`.** When multiple configured
  agents trigger the same wrapper warning (e.g. npm's `.cmd` shim on Windows), the full message is hoisted
  once into a top-level `mcpWarnings` map (`{ "w1": "..." }`) and each affected row in `mcpEntries` carries a
  compact `commandWarningRef` (`"w1"`) instead of repeating the full paragraph.

## [0.13.0] - 2026-12-13

### Added

- **`--setup` and `--doctor` warn when the command they write can only be a Windows batch wrapper.** npm
  installs a bin on Windows as `<name>.cmd`, next to a POSIX shell script with no extension, and a batch file
  is not an executable image: a host that spawns the command without a shell fails. Measured on Jan 0.8.8 for
  Windows, which logs `Failed to run command codemode: program not found` for `command: "mcp-code-mode"` and
  starts the same server from `node.exe` with an absolute script path, while `mcp-code-mode.cmd` (bare or
  absolute) and `cmd /c` fail as well. The report carries a `commandWarning` naming the wrapper, and the entry
  is written exactly as asked: which form an agent accepts is that agent's business. `--doctor` describes the
  command the file's own entry names — an entry already pointed at `node.exe` stays quiet — and says nothing
  about a target that is never written. A name that resolves to a
  real image is not warned about — `PATHEXT` order decides, so an installed `.EXE` keeps it quiet — and a file
  with no extension on `PATH` no longer counts as resolved on Windows, because the loader appends one there.

- **`--setup` writes the entry for Jan and LM Studio, and reports Cherry Studio instead of guessing.** Jan
  reads one `mcp_config.json` inside its data folder — `%APPDATA%\Jan\data` on Windows,
  `~/Library/Application Support/Jan/data` on macOS, `~/.local/share/Jan/data` on Linux, where a redirected
  `%APPDATA%` is followed, `$JAN_DATA_FOLDER` names the folder itself and `$XDG_DATA_HOME` moves the base it is derived from — under
  a top-level `mcpServers`. Its loader branches on `type` only for `http` and `sse`, so the entry carries no
  transport field, and `active: false` is what disables a server at boot, so nothing is written to enable
  it; `command` and `args` are separate and both required. The file is plain JSON: created as
  `{"mcpServers": {…}}` when absent, and an existing one keeps its `mcpSettings` object and every server it
  already had. LM Studio keeps `mcp.json` at the root of its home (`~/.lmstudio/mcp.json`, and
  `%USERPROFILE%\.lmstudio\mcp.json` on Windows) under `mcpServers`, and its own documentation says it
  "currently follows Cursor's `mcp.json` notation" — a flat `{command, args, env?}`, no transport field.
  That home can be moved, and a moved installation records where it went in `~/.lmstudio-home-pointer`, a
  one-line file holding an absolute path, which `--setup` follows when it resolves and ignores when the
  line is empty or not absolute — a relative one would resolve against the working directory — and it is also
  what detection notices, since a moved installation that has never written `mcp.json` has no other trace in the
  home. On this machine the
  pointer names `%USERPROFILE%\.cache\lm-studio`, and the `mcp.json` LM Studio reads is there while
  `~/.lmstudio` does not exist at all. Cherry Studio has no configuration file to merge an entry into — v2
  keeps its servers in the `mcp_server` table of `Data/cherrystudio.sqlite` and v1 kept them in its renderer
  store — so `--agents cherry-studio` reports `unsupported` with that reason and writes nothing: a reported
  target, never a failed run. `--doctor` reports all three.

- **`--setup` writes the entry for GitHub Copilot.** VS Code's configuration reference separates two
  formats: a profile `mcp.json` (or a workspace `.vscode/mcp.json`) holds the deprecated Local
  harness's editor-managed `servers` format, which the Copilot harness only forwards eligible entries
  from, while new configurations belong in `$COPILOT_HOME/mcp-config.json` (`~/.copilot/mcp-config.json`
  when the variable is unset) under a top-level `mcpServers`. That native file is what `--agents
  copilot` writes, and the GitHub Copilot CLI reads the same one. `type` is a common field for every
  server there (`stdio` for a command, `http` for Streamable HTTP, `sse` for legacy SSE), so the entry
  carries `type: "stdio"`. `--doctor` reports it, and the `vscode` target keeps writing the profile
  file unchanged.

- **The Windsurf and Cline destinations are the current upstream ones.** Windsurf became Devin Desktop,
  whose MCP config is `~/.config/devin/mcp_config.json` (`%APPDATA%\devin\mcp_config.json` on
  Windows); that is the file `--setup` writes now, and a machine that still has
  `~/.codeium/windsurf/mcp_config.json` keeps it, because that is the file its build reads. Cline moved
  `cline_mcp_settings.json` out of the editor's global storage to the shared
  `~/.cline/data/settings/cline_mcp_settings.json`, which its VS Code extension, its CLI and its
  JetBrains plugin all read; the globalStorage copy is now only a one-time import source, so nothing is
  written there any more. Its entries are written in the wrapped `{"transport": {"type": "stdio", …}}`
  shape Cline 4.x uses, and the flat shape it used before still parses, so an existing entry in either
  shape is reported `ok` instead of `differs`. Verified against a real client: `cline config mcp` on
  Cline CLI 3.0.76 lists `codemode [stdio]` from that file.

- **`--setup` writes the entry for Zed and Kiro.** Zed keeps its MCP servers in `context_servers`
  inside the same `settings.json` that holds every other editor preference
  (`%APPDATA%\Zed\settings.json` on Windows, `~/.config/zed/settings.json` on macOS and Linux, with
  `XDG_CONFIG_HOME` honoured), and each entry is a flat `{command, args, env}` with no transport field —
  the nested `{source: "custom", command: {path, args}}` form was replaced by the standard one in
  zed-industries/zed#33539. That file is JSONC, so it is only rewritten when it is plain JSON: a `//`
  comment would be lost otherwise. Kiro reads one user-level `~/.kiro/settings/mcp.json` on every
  platform (`mcpServers`, flat entry, project file overrides it), and a signed-in Kiro CLI 3.10.2 lists
  the entry from it under its `default` scope — its `global` and `workspace` scopes are different stores,
  so `kiro-cli mcp list` is the check that covers this file. `type` and `disabled` are optional there, so
  the entry stays minimal. Neither entry carries `autoApprove`: auto-approving MCP tools stays the user's
  decision. `--doctor` reports both, with `missing-file` when the client is not installed.

- **`--setup` writes the entry for Roo Code, Cline and Kilo Code.** Roo Code and Cline are VS Code
  extensions and read neither the user `mcp.json` nor each other's file: each keeps `mcpServers` in
  its own global storage (`rooveterinaryinc.roo-cline/settings/mcp_settings.json`,
  `saoudrizwan.claude-dev/settings/cline_mcp_settings.json`), and detection falls back to
  `.vscode/extensions/<id>-<version>` because an installed extension may not have written its
  settings directory yet. Kilo Code 7.x moved MCP out of the extension store into
  `~/.config/kilo/kilo.jsonc`, which the extension and its CLI share, and takes one argv array with
  the transport named (`{"type": "local", "command": ["mcp-code-mode", "--serve-mcp"]}`); the file is
  JSONC, so it is only rewritten when it is plain JSON, and an existing `kilo.json` wins over the
  default. Entries carry no `alwaysAllow`/`autoApprove`: auto-approving MCP tools stays the user's
  decision. `--doctor` reports all three, and every writable target (eleven of thirteen) reports `ok`
  on this machine; `roo-code` is `missing` because its editor is gone, `zed` is `missing-file` because
  Zed is not installed, and `opencode` is `unsupported`.
- **`bench/harnesses.json` accepts a connection probe.** A row without `headless` but with
  `connectArgs`/`connectExpect` is verified through the agent's own MCP client instead of a prompt,
  and the verdict needs the expected text in the output — exit 0 alone proves nothing, and the
  expectation names the server (`codemode connected`) so that another server being connected cannot
  pass for this one. Colour codes are stripped before matching, because an agent colourises the
  status word. Recorded as
  `probe: "connection"` in the run record. Kilo Code is the first such row: `kilo mcp list` reports
  `✓ codemode connected` on Kilo CLI 7.5.5 and `✗ codemode failed / MCP error -32000: Connection
  closed` against a broken command in an isolated config, so the line tracks the server and not the
  manifest.
- **`--setup` writes the entry for VS Code and Windsurf.** VS Code keeps its server map under
  `servers`, not `mcpServers`, and every stdio entry carries `"type": "stdio"`; `--setup` now knows
  both, follows the platform's user-config location (`%APPDATA%\Code\User` on Windows,
  `Library/Application Support/Code/User` on macOS, `.config/Code/User` on Linux), and leaves foreign
  servers and foreign top-level keys (`inputs`, for example) untouched. Windsurf keeps its servers in
  one `mcp_config.json` in the usual `mcpServers` form (see the Devin Desktop entry above for the
  current location; the `.codeium` file is still the one written when it already exists). `--doctor`
  reports both, and the entry written by hand into a workspace `.vscode/mcp.json` is the same object.

### Fixed

- **`--setup` resolves Jan's data folder the way Jan does, so the entry lands in the file Jan opens.** Jan
  checks `$JAN_DATA_FOLDER`, then the `data_folder` field of its own `settings.json` — the file Settings ›
  General › Jan Data Folder rewrites — and only then falls back to `dirs::data_dir()/Jan/data`; that order is
  `resolve_jan_data_folder()` reading `resolve_config_file_path()`, with `settings.json` as
  `CONFIGURATION_FILE_NAME`, in `src-tauri/src/core/app/commands.rs` and `core/app/constants.rs` of Jan
  v0.8.8. The target knew the first and the last and nothing of the middle one, so an installation whose
  data folder had been moved got the entry written into `%APPDATA%\Jan\data\mcp_config.json` — a file the
  app never reads — while `--doctor` reported that target `ok`, because the default file was there and
  complete. A recorded folder that is missing, unparsable, empty or not an absolute path records nothing
  and leaves the default in charge, and a UTF-8 byte-order mark does not hide the JSON. Measured on Jan
  0.8.8 for Windows with the folders this machine records: before the fix the app logged five servers
  started and never mentioned `codemode`; after it, `Starting MCP server codemode`.

- **The Roo Code and Cline setup tests no longer hardcode `AppData/Roaming`.** They resolve the config
  path through `targetPath()`, so the file each test writes is the file the implementation would write
  on that platform, instead of one test writing a Windows-shaped path and asserting about it elsewhere.
  The Roo Code test also pins the Windows, macOS and Linux layouts. Measured on the final tree: 260
  tests, 258 pass and 2 skipped on Ubuntu 22.04, and 254 pass and 6 skipped on Windows 10 (the four
  extra skips are the POSIX-only cases). The same list also runs on `macos-latest` in GitHub Actions,
  with Node 20, 22 and 24 plus the packed binary, and those four jobs passed on `2465d24`, the run whose
  whole 16-job matrix is green — so the suite is executed on macOS too, in a runner rather than on a Mac
  here. What that still does not cover
  is whether Zed reads a `settings.json` on macOS: Zed is not installed in that runner either.

### Documentation

- **The README says what this is good at and where it stops, in the same place.** A `What It Is Good At` section
  now lists only claims the repository can reproduce (bench rows including the one where a direct call wins, zero
  dependencies, re-filterable spills, atomic `--setup`, offline operation, the CI matrix). The
  `Explicit Limitations & Security Model` section grew from three bullets to ten: the Windows `.cmd` wrapper that a
  host cannot spawn, the 17 config targets and why families E and F are not among them, the parts that are design
  intent rather than measurement (Harness Fit beyond `pi`, Zed reading `settings.json` on macOS, Cherry Studio's
  unconfirmed store), token counts as `chars/4` estimates, one event loop per batch, an unauthenticated HTTP
  server, and the fact that `--setup`'s exit code says nothing about whether the host booted the server.
- **`docs/setup.md` gained `Targets this does not write`**: families E (Open WebUI, AnythingLLM, LibreChat,
  OpenHands) and F (ChatGPT, Claude desktop app, Copilot app, Postman, JetBrains) are hand-configured, with the
  Claude desktop app named as the closest of them because its `claude_desktop_config.json` is documented in
  `docs/recipes.md` and still not written by `--setup`.

## [0.12.3] - 2026-12-12

Documentation only: the numbers this project quotes now match what it produces.

Running `node bench/benchmark.mjs --markdown` did not reproduce the table in the README. The static
schema was ~682 tokens, not ~654; the payload row was -98.3%, not -98.8%; the 20-tool saving was
-40%, not -42%. The growth has two separate causes, and they were being reported as one: the
`tools/list` schema scenarios (1a-1e) moved by ~28 tokens (654 to 682, 2,055 to 2,083, 2,059 to
2,087), while the scenarios that measure the output envelope (2, 3, 4, 5) moved by +50 to +52 (123
to 175, 70 to 120, 75 to 125, 74 to 124) as `stats.tokens` and the session projection added digits
to every `chars / 4` estimate. None of those figures had been re-run. `PROMOTION.md` carried an even
older build (-91%, 532 tokens, -92%).

### Fixed

- **The README table carries the reproduced numbers**, with the raw output committed at
  `bench/results/benchmark-2026-12-12.md` and the date in the baseline line.
- **The cold-start figure has a source**: 7 measured runs, with the command and the raw output
  committed alongside the rest of the benchmark, instead of an unsourced ~140 ms.
- **`PROMOTION.md` no longer quotes a build that no longer exists**, and says which catalog budget
  the -90% belongs to.
- **The Harness Fit table says what it is**: a design target probed against `pi` alone, which came
  back negative, not a measurement of every listed product.

No behaviour change, no code change.

## [0.12.2] - 2026-12-12

Patch release: the README that 0.12.1 shipped did not show `--setup` where a new user actually looks,
and the token rule was written down twice.

Nothing changes in what a command does: same keys, same order, same numbers.

### Changed

- **The quick start shows `--setup`** — right after the install line and before any manual MCP wiring:
  `--dry-run` first, then the real write. It was documented in `docs/setup.md` and reachable from
  `--help`, but a reader following the README never met it.
- **The token rule lives once** — `tokenEstimate()` in `src/core.mjs` is now the single source for
  `stats.tokens`, shared by the per-run envelope and the `--serve-mcp` session projection, and the
  published `method` is derived from `CHARS_PER_TOKEN` instead of restating the literal. Two copies of
  a rule are two numbers that can drift apart without a test comparing them.

### Tests

- The envelope tests now assert that each published `tokens` block equals exactly what the shared
  rule says for its own `avoidedChars`, capped case included, so the two envelopes cannot disagree.

## [0.12.1] - 2026-12-12

Feature release: `--setup` writes the MCP entry for you, the envelope now separates what it measured
from what it estimated, and a headless probe records which installed agents can actually reach the
server. Existing commands, flags and envelope fields keep their behaviour except where noted.

The `v0.12.0` tag never published: its CI caught a `--setup` test that only passed on a machine where
the package was already installed globally, so the conflict it asserts was never reached. The test now
puts the command on a `PATH` that holds nothing else. `0.12.1` is the first build published from this
branch.

### Added

- **`--setup` writes the MCP entry into each known agent's config** — `~/.claude.json`,
  `~/.codex/config.toml`, `~/.cursor/mcp.json`, `~/.gemini/settings.json` and `~/.pi/agent/mcp.json`
  — so registering `mcp-code-mode --serve-mcp` no longer means hand-editing them (`docs/setup.md`).
  With `--agents <csv|all>` it limits the targets; without it, only detected agents are touched.
  The write is atomic (temporary file in the same directory, then a rename), keeps a backup with a
  random suffix, reports `up-to-date` without touching a file whose entry already matches, reports
  `conflict` instead of overwriting a different entry (`--force` replaces only ours), refuses a
  config it cannot parse or one that is a symlink, preserves foreign keys, servers, indentation and
  CRLF line endings, and never writes an entry whose command does not exist. `opencode.jsonc` is
  reported as unsupported instead of rewritten, because rewriting it would drop its comments. Where
  a TOML table ends is decided by one shared function, so writing, removing and diagnosing cannot
  disagree.
- **`--doctor` reports `mcpEntries`**: per-agent status plus the exact command that fixes it. It is
  advisory, writes nothing, and never fails the check by itself.
- **Headless distribution probe** (`scripts/harness-probe.mjs`, `bench/harnesses.json`,
  `bench/prompts/probe.md`): asks each installed agent, non-interactively, whether it can use the
  server, and records the exact argv, prompt mode, exit code, signal and duration of every run. It
  never modifies an agent's config: the entry is only reported through an internal
  `--setup --dry-run`.

### Changed (breaking, envelope only)

- `stats.tokensSaved` is gone. It was `round((upstreamChars - returnedChars) / 4)` — a heuristic
  published as if it were a measured token count. The envelope now separates the two kinds of
  number: `stats.context { upstreamChars, returnedChars, avoidedChars }` is measured (and
  `returnedChars` describes the envelope actually written, computed as a fixed point, with
  `returnedCharsBound: 'max'` when stdout was capped), while `stats.tokens { estimate,
  charsPerToken, method, bound? }` declares the `chars/4` conversion instead of hiding it.
  `stats.session` aggregates `context.avoidedChars` and reports the same declared estimate.
  Consumers reading `stats.tokensSaved` must read `stats.context.avoidedChars` for the measured
  figure or `stats.tokens.estimate` for the estimate.

## [0.11.0] - 2026-12-11

Feature release: an opt-in call cache, an embeddable library entry point, and a reproducible
benchmark against the two nearest projects. Nothing is turned on by default; existing commands,
flags and envelope fields keep their behaviour and their meaning.

### Added

- **Call cache** for read-only tool results: `--cache <dir>`, `--cache-ttl <s>`, `--no-cache` and
  `CODEMODE_CACHE_DIR`. The key is `sha256(alias|tool|canonical args)` and the value is the upstream
  response, so a hit returns exactly what the upstream returned. Only tools whose upstream declares
  `annotations.readOnlyHint === true` are cacheable: a mutating tool is never stored, and an
  unreadable, malformed or expired entry is a miss, never an error. The envelope reports
  `stats.cache: { hits, misses }`. `--cache-ttl` without a cache location is a usage error.
- **`mcp-code-mode/lib`**: `runProgram({ code | file, args, config })` runs one program in-process and
  resolves with `{ envelope }`, without writing to stdout or stderr and without taking over
  `process.exit`. Ships `types.d.ts` (hand-written, no build step), `docs/lib.md` with the semver
  promise, and `examples/embed.mjs`.
- **`bench/compare.mjs`** and `bench/results/`: one fixed task measured with the same method across a
  plain MCP client, this package (with and without an upstream), `context-mode` and `elusznik`, with
  the raw JSON, the machine, the date, and the losses published next to the win.

### Changed

- MCP tool descriptors now keep the upstream `annotations`, so `--list-tools` shows them. Additive:
  no existing field changed.

## [0.10.16] - 2026-12-11

Patch release: the MCP `2026-07-28` HTTP client silently stopped recovering on a conforming server, the
`spill.grep` streaming window could carry a whole extra chunk per deferred match, and the grep payload cap
dropped a match that already fit. No contract, flag, default or envelope changes; `err.message` is capped.

### Fixed

- **Every recovery path was dead against an in-band JSON-RPC error (`src/mcp-http-client.mjs`).** The
  `-32020` retry and the `-32022` version fallback were gated on `err.httpStatus` being 4xx, but a
  conforming stateless server answers with **HTTP 200 OK** (or an SSE event) and an `error` body, where the
  transport never sets a status. `isRecoverableRpcStatus()` treats `undefined`/`2xx` as recoverable, keeps
  401/403 and 5xx as fatal, and both call sites use it. Covered by two new HTTP 200 tests.
- **The JSON-RPC code was dropped when the error body was the only source (`src/mcp-http-client.mjs`).**
  `parseJsonRpcError` now feeds `err.code` and `err.data`, so a non-2xx body carrying `-32020`/`-32022`
  still drives the retry and the negotiation instead of surfacing as a bare status.
- **A deferred match froze the streaming window (`src/executor.mjs`).** When a match was held back because
  its trailing context needed unread text, `scanned` did not move, `dropTo` could not move either, and the
  window grew to the whole file (multi-chunk rescans, 27 s and 262 144 chars peak on a 256 KiB spill). The
  scanned prefix is now released before deferring: peak stays at one chunk plus `windowKeepChars`.
- **The held-back tail was scanned to its edge (`src/executor.mjs`).** The loop now runs on the whole
  window and stops at `scanLimit`, so a quantifier or a literal that straddles the chunk border is not
  shortened by an artificial end of string, and `before`/`after` are only emitted once they are whole.
- **`read_spill({ query })` dropped a match from a payload that already fit (`src/mcp-server.mjs`).** The
  reserve for the bookkeeping fields was subtracted unconditionally, so a 19 945-char payload (under the
  20 000 cap) lost its last match and was flagged as capped.
- **Context and match slices could split a surrogate pair (`src/executor.mjs`, `src/mcp-server.mjs`).**
  An odd `contextChars`, or a 500-character match cut, could land between an emoji's halves and emit a lone
  code unit (U+FFFD through JSON). Both paths now pull the cut back to the start of the pair.
- **A 40 KiB server message was interpolated into `err.message` (`src/mcp-http-client.mjs`).** The text the
  model reads is capped at 1 KB, a dangling `: ` is omitted when the server message is empty, and the raw
  text stays in `err.rpcMessage` — which the envelope builder does not serialize.

### Removed

- **`hasEdgeAnchors()` (`src/executor.mjs`).** Dead since streaming became size-driven: never called, and
  the anchor only affects the hint text.

### Changed

- **Shared `tools/list` no longer shares the first caller's signal (`src/mcp-http-client.mjs`).** The
  single-flight promise now runs without any caller's signal and each waiter races its own via
  `raceWithAbort`, so one caller aborting cannot cancel the listing the others are waiting for. A tool that
  a concurrent caller already demoted is rejected before spending another round trip.
- **Packaged skills:** `antigravity` 2→3, `commandcode` 3→4 (the grep snippet now guards
  `hits.matches[0]`), and the default `SKILL.md` distinguishes `spill.read()` / `spill.read(nameOrPath)`
  (envelope) from `spill.read({ offset, maxChars })` (paged `{ text }`). `--doctor` flags installs holding
  the previous text.

## [0.10.15] - 2026-12-11

Patch release: four production bugs in the `spill.grep` path and three in the MCP `2026-07-28` HTTP client,
all shipped in `0.10.14`. No contract, flag or default changes.

### Fixed

- **Every `spill.grep` / `read_spill({ query })` leaked a file descriptor (`src/executor.mjs`).** The size
  check opened the spill with `openSync` only to `fstat` it and never closed it, so a long-lived
  `--serve-mcp` process leaked one descriptor per search until `EMFILE`, and on Windows the open handle
  blocked `pruneSpillDir` and `rmSync` until the process exited. Now a plain `statSync`.
- **Large files were read whole into memory while anchored patterns were the only ones streamed
  (`src/executor.mjs`).** `streamed` was `size > limit && hasEdgeAnchors(pattern)`, so an ordinary pattern
  over a large spill took `readFileSync`, which is exactly the allocation the 64 MiB limit exists to avoid.
  Streaming now depends on size alone; anchors only affect the hint.
- **`hasEdgeAnchors()` matched a literal `\^` instead of the anchor (`src/executor.mjs`).** `^foo` reported
  no anchor and `\^foo` reported one, because the pattern was a regex checking for an escaped caret.
  Replaced with a scanner that skips escaped characters and character classes.
- **The streaming loop returned incomplete or wrong context (`src/executor.mjs`).** `before` could slice with
  a negative index, so the leading context was counted from the end of the window; `dropTo` advanced past
  the text the next match needed for its `before`; and the last chunk was scanned up to its edge, so a match
  or an `after` slice at the buffer boundary was decided on half the text and a quantified pattern could
  match early at the cut. `dropTo` now preserves `context`, never splits a surrogate pair, and the tail is
  held back until the next chunk or EOF. `inMemoryLimitBytes` and `windowKeepChars` are injectable so the
  streaming path is testable, and a non-string `flags` is a `TypeError` instead of being ignored.
- **`read_spill({ query })` could dump megabytes into the model context and silently paged on a bad query
  (`src/mcp-server.mjs`).** The payload is now capped at 500 characters per match and 20000 in total with
  `payloadTruncated` / `droppedMatches`, and a non-string or empty `query` is an explicit error instead of
  falling through to a page of 20000 characters.
- **One MCP tool with an invalid `x-mcp-header` annotation removed every tool of that server
  (`src/mcp-http-client.mjs`).** `listTools()` threw inside the tool loop, so the other valid tools were
  lost and the `-32020` retry broke for all of them. The reason is recorded and the `ToolCallError` is
  raised only when that specific tool is invoked.
- **The cached `Mcp-Param-*` bindings were wiped before an awaited re-list (`src/mcp-http-client.mjs`).**
  Under `mapBounded`, one tool's `-32020` cleared the cached headers of every other tool in flight, and a
  re-list that failed on the network lost the cache entirely. `listTools()` builds the map aside and swaps
  it only on success, which also drops stale entries for tools that removed their annotations.
- **The `-32020` retry was unconditional (`src/mcp-http-client.mjs`).** When the re-list produced the same
  headers it re-sent the same doomed request. It now retries only when the signature of the `Mcp-Param-*`
  headers actually changed, and rethrows the original error otherwise.

### Added

- **Streaming coverage for `spill.grep` (`test/codemode.test.mjs`).** The previous test used a ~400 KB file
  against a 64 MiB limit, so it never executed the streaming loop. The new test forces the path, places the
  match across a 64 KiB chunk border, checks the absolute offset, full `before`/`after` and absence of
  `U+FFFD`, then unlinks the spill (a leaked handle fails with `EBUSY` on Windows). It fails against the
  previous executor on "the streaming path must actually run".

## [0.10.14] - 2026-12-11

Documentation-only patch: the PiG skill's bounded-concurrency snippet now keeps the successful results
when one item fails. No code, contract, flag, default or envelope changes.

### Fixed

- **`skills/pig/SKILL.md` bounded fan-out snippet lost the whole batch on one failure.** The snippet
  fanned out with `Promise.all` over its workers and let `fn` throw, so a single rejected item rejected
  the run and discarded every result that had already succeeded. Each item is now wrapped in
  `try`/`catch` and returns `{ ok: true, value }` or `{ ok: false, error }` in the original order, which
  is the `Promise.allSettled` semantics the skill already recommends in prose. Verified by running the
  shipped snippet with 6 items, limit 2 and one throwing item: peak concurrency stayed at 2, order was
  preserved, the failure came back as `{ ok: false, error }`, and every item settled.

### Changed

- **`skills/pig/SKILL.md` `skill_version` 2 → 3**, because the snippet's contract changed: callers must
  read `{ ok, value }` instead of a bare value.

## [0.10.13] - 2026-12-11

Patch release: MCP `2026-07-28` stateless HTTP servers are reachable again, spilled payloads are searchable
without re-running the program, and the Command Code skill no longer claims that harness has no Code Mode.
No contract, flag, default or envelope removals; the only additions are `spill.grep` and `read_spill({ query })`.

### Fixed

- **MCP `2026-07-28` stateless servers were unreachable over HTTP (`src/mcp-http-client.mjs`).**
  `server/discover` succeeded, then every `tools/list` and `tools/call` failed with
  `MCP HTTP 400 {"code":-32020,"message":"Missing required Mcp-Method header."}`. The stateless revision
  mirrors request identity into HTTP headers and the client only sent `_meta`. Now every request carries
  `Mcp-Method` (including the `server/discover` probe), `Mcp-Name` for `tools/call` / `prompts/get` /
  `resources/read`, and `Mcp-Param-*` for arguments a tool marks with `x-mcp-header` (tools with an invalid
  annotation are excluded with an explicit error, matching the reference implementation). A `-32020` on
  `tools/call` re-lists tools once and retries, so stale bindings self-heal. Verified against a real
  stateless HTTP/SSE server (OAuth): three tool calls in one turn, 713 ms.

### Added

- **`spill.grep({ name?, path?, pattern, flags?, maxMatches?, contextChars? })`** — search a spilled payload
  by regex without loading it or re-running the program. Returns
  `{ matches: [{ offset, match, before, after }], returned, truncated, totalChars, windowed }`; `offset` is an
  absolute character offset usable directly in `spill.read({ offset })`. In-memory up to 64 MB (so `^`/`$` stay
  exact); above that it streams through a sliding window and reports `windowed: true`. Invalid regexes, unknown
  flags and paths outside `CODEMODE_OUT_DIR` fail loudly.
- **MCP `read_spill({ query, flags?, maxMatches?, contextChars? })`** — the same search over `--serve-mcp`.
- **`skills/commandcode/SKILL.md` corrected:** Command Code ships a native `codemode`, so the skill no longer
  claims the harness has no Code Mode. It now says what this CLI adds on top of `codemode`: CLI plugins
  (`gh`, `engram`), searchable spill, `--serve-mcp` catalog collapse, and cross-harness portability.

### Documentation

- **Bench baseline re-measured (`README.md`, `2026-12-11`):** the static three-tool schema now reads ~654 tok
  (was ~532) because `read_spill` documents `query` / `flags` / `maxMatches` / `contextChars`, so the
  `--catalog-limit 0` savings are -88% / -90% / -42% (was -91% / -92% / -53%) and the default-budget savings
  -63% / -70% (was -66% / -72%). Wall-clock rows moved within run-to-run noise (±10%).

## [0.10.12] - 2026-12-10

Patch release with actionable error messages found while dogfooding the published global binary. No
contract, flag, default or envelope changes; strictly additive hints.

### Fixed

- **`--plugins` values split by the shell (`src/tools.mjs`):** the npm-generated `.ps1` shim collapses an
  unquoted `gh,engram` into the single argument `"gh engram"`, which previously failed with only
  `unknown plugin: gh engram`. The error now recognizes that shape and suggests `--plugins "gh,engram"`.
- **Inherited object properties accepted as plugin names (`src/tools.mjs`):** `--plugins toString` (or
  `constructor`) crashed with `Cannot convert undefined or null to object`; plugin lookup now uses
  `Object.hasOwn`, so it fails cleanly with exit `2` and the available plugin list.
- **Missing `tools.<ns>.<method>` produced a bare `TypeError` (`src/executor.mjs`):** calling a non-existent
  method (e.g. `tools.gh.pr_status` instead of `prStatus`) now appends a hint listing the valid methods
  (`... does not exist; available: prStatus, issueStatus, searchPRs`). Detected in the executor's error
  enrichment without a `Proxy`, with `Object.hasOwn` namespace checks, no hint when the namespace exposes no
  keys, and a message pattern that matches both V8 (Node) and JavaScriptCore (Bun).

### Documentation

- **`spill.read()` contract (`README.md`):** the CLI Quick Start now distinguishes `spill.read(name?)`
  (returns the whole parsed envelope for in-RAM filtering) from `spill.read(name, { offset, maxChars })`
  (paginated text).

### Tests

- Added a regression test covering the shell-split plugin CSV, dot/bracket notation for unknown methods,
  inherited-property plugin names, and the no-hint case when no MCP namespace is configured.

## [0.10.11] - 2026-12-10

Patch fixing a platform-sensitive truncation bug found by pre-announcement testing (macOS CI had been red).

### Fixed

- **Truncated success envelopes lost their actionable hint when the spill path was long (src/executor.mjs):** the degraded `core` candidate omitted `hint`, so whether it survived depended on spill-path length vs `CODEMODE_MAX_OUTPUT_CHARS` (platform-dependent). A new `coreWithHint` candidate (success only) sits between `compact` and `core`; on errors the real error message is prioritized so it is no longer degraded to the `bare` placeholder.
- **`CODEMODE_MAX_OUTPUT_CHARS` below ~180 produced truncated, invalid JSON envelopes:** values are now floored at `200` (`MIN_MAX_CHARS`), and the last-resort fallback emits a minimal valid JSON envelope instead of cutting JSON mid-token.

### Changed

- Truncation hints are shorter (`Truncated; page with read_spill(...)` / `Truncated; inspect with spill.read(...)`) so they fit tighter budgets. The exact spill basename is still included.
- `.gitignore` now excludes local worker/audit artifacts (`.commandcode/`, `.agent/`, `.engram/`, `respuesta-gemini-*.txt`, etc.).

### Tests

- Added a regression test for hint survival with a very long spill path, plus unit tests for the envelope degradation chain.

## [0.10.10] - 2026-12-10

Strictly additive UX patch from pre-announcement dogfooding of the published global binary.

### Changed

- **`--doctor` no longer implies network reachability for URL servers (`src/doctor.mjs`):** HTTP/SSE entries keep `found: true` (valid config) and now add `reachable: "unchecked"`, making explicit that `--doctor` validates configuration without probing the network.
- **Actionable hint for helpers used as globals in ESM programs (`src/executor.mjs`):** a `ReferenceError` on an injected helper (`mapBounded`, `tools`, `args`, `spill`, `execTool`, `execJson`, `listTools`, `callTool`, `signal`) inside a `<program.mjs>` or ESM-syntax code now appends a hint pointing to `export default async function run({ <helper>, ... })`.
- **Narrowing hint for large unfiltered catalogs (`src/run.mjs`):** `--list-tools` without a filter returning more than 20 tools prints a one-line `stderr` hint suggesting `--list-tools <filter>`. `stdout` JSON is unchanged; `CODEMODE_QUIET=1` silences it.

### Documentation

- **CLI Quick Start (`README.md`):** added a `<program.mjs>` example showing helpers destructured from `run({ ... })`, and documented `reachable: "unchecked"` plus the `--list-tools` narrowing hint.

## [0.10.9] - 2026-12-10

Patch release improving MCP config compatibility for Google ecosystem harnesses (Antigravity `serverUrl`, Gemini CLI `httpUrl`), resilient config loading, clearer `--doctor` diagnostics, and honest README framing.

### Fixed

- **Google ecosystem MCP configs (`serverUrl` / `httpUrl`) & non-fatal incomplete entries (`src/mcp-client.mjs`):** `loadMcpConfig` now accepts `url`, `serverUrl` (Antigravity), and `httpUrl` (Gemini CLI) with precedence `url > serverUrl > httpUrl`, reports the actual source field name in URL validation errors, and skips entries missing both `command` and a URL with a `stderr` warning (or optional `onSkip` callback) instead of aborting valid servers in the same config.
- **Actionable `--doctor` diagnostics for skipped MCP configs and non-blocking skill drift (`src/doctor.mjs`):** `mcpConfig` now records `skipped` entries via `onSkip` without polluting `stderr`, marks `mcpConfig.ok: false` with an explicit `hint` when *all* entries in the config were skipped (preventing vacuous `ok: true`), and emits a non-blocking `hint` suggesting `--skills strict` when same-version `drift` is detected under `--skills error` or `warn`.

### Documentation

- **Consistent `--skills strict` CI gate, honest `turnsSaved` framing, and earlier Harness Fit (`README.md`, `skills/commandcode/SKILL.md`):** Fixed the `--skills <warn|error|strict|off>` documentation to match the actual `strict` byte-for-byte CI gate, clarified `stats.turnsSaved` as sequential turns saved (noting that parallel tool harnesses gain bounded context, in-process aggregation, and deterministic envelopes), moved `## Harness Fit` right after `## Measured Savings`, and noted Bun's slower startup on Windows.

## [0.10.8] - 2026-12-10

Documentation and skill onboarding polish based on real-world harness testing (no runtime code changes).

### Documentation

- **Outcome-first README opening & positioning (`README.md`):** Led with concrete token savings (~5,600+ schema tokens collapsed to ~530 with `--catalog-limit 0` (-91%) or ~1,900 at default budget (-66%)), moved the Claude Code / `pi` positioning answer to the top, and highlighted the zero-network local benchmark command (`node bench/benchmark.mjs --markdown`) right above the table.
- **Copy-pasteable 3-Step Quick Start & Windows direct path (`README.md`, `docs/recipes.md`):** Promoted `--install-skill` and `--doctor` (with expected JSON output) into a 3-step Quick Start and surfaced `entrypoint.directCommand` explicitly so Windows users with custom npm prefixes (`.npm-global`, `nvm-windows`, `volta`) do not guess `AppData\Roaming\npm`.
- **PowerShell CSV quoting, `stdout`/`stderr` separation, and `read_spill` clarity (`README.md`, `SKILL.md`, `skills/commandcode/SKILL.md`, `skills/antigravity/SKILL.md`):** Quoted CSV flag values (`--plugins "gh,engram"`, `--allow-tools "a,b"`) so PowerShell does not split unquoted commas into arrays, documented `stdout` (pure JSON) vs `stderr` (`CODEMODE_QUIET=1`), noted running `--list-tools <alias>` before batching unfamiliar MCP servers, and clarified `read_spill({ path: spill.path })` vs `{ name }`.

## [0.10.7] - 2026-12-10

Patch release polishing CLI/MCP ergonomics based on real-world feedback: additive `cancelled: true` on client-cancelled `run_code` envelopes, `CODEMODE_QUIET=1` for silent stderr summaries, scoped `unavailable` reporting on filtered `list_tools`, and accurate Windows shell/doctor documentation.

### Added

- **Additive `cancelled: true` on client-cancelled `run_code` (`src/executor.mjs`, `src/mcp-server.mjs`):** Cancelled `run_code` envelopes (both in-flight and pre-start, as well as truncated bounded envelopes) now include an additive `cancelled: true` flag alongside `error.kind: "exception"`, with full symmetric envelope fields (`startedAt`, `finishedAt`, `logs`, `stats`) on pre-start cancellations and mutual exclusion against `timedOut`.
- **`CODEMODE_QUIET=1` (`src/run.mjs`):** Added `CODEMODE_QUIET` (`1`/`true`/`yes`) to silence the normal `[codemode] v... N chars` summary line on `stderr` while keeping real usage/runtime errors visible.

### Fixed

- **Scoped `unavailable` on filtered `list_tools` in `--serve-mcp` (`src/mcp-server.mjs`):** Extracted `getRelevantUnavailableAliases(needle)` so filtering `list_tools` to a specific healthy alias (`<alias>` or `mcp.<alias>`) no longer attaches unrelated failed/backoff upstreams to `unavailable` / `unavailableReasons`.

### Documentation

- **Accurate `--doctor` timing & Windows shell nuances (`src/doctor.mjs`, `README.md`, `SKILL.md`, `skills/antigravity/SKILL.md`, `skills/commandcode/SKILL.md`):** Clarified `--doctor` latency as `< 50 ms work + Node startup`, scoped the multiline `-e` `.cmd` shim truncation warning to `cmd.exe` and PowerShell 5.1 (noting PowerShell 7 uses `.ps1` and supports multiline `-e`), documented `cancelled: true`, `CODEMODE_QUIET=1`, and filtered `list_tools` `unavailable` scoping, and aligned `without npm shim overhead` phrasing.

## [0.10.6] - 2026-12-10

Patch release improving real-world MCP config compatibility (Cline/Cursor `timeout` in seconds and `disabled: true`), actionable `unavailableReasons` diagnostics, piped NDJSON `--serve-mcp` draining, and spill hygiene.

### Added

- **Actionable `unavailableReasons` (`src/mcp-client.mjs`, `src/run.mjs`, `src/mcp-server.mjs`):** `--list-tools` and MCP `list_tools` now include an additive `unavailableReasons` map (`{ [alias]: reason }`) alongside `unavailable` whenever any upstream fails or times out during discovery, eliminating the need to re-run with `CODEMODE_MCP_VERBOSE=1` just to see why a server was unavailable.
- **Explicit `timeoutMs` in MCP config (`src/mcp-client.mjs`):** `loadMcpConfig` now supports `"timeoutMs"` for unambiguous per-server millisecond timeouts across both stdio and HTTP/SSE entries.

### Fixed

- **Cline/Roo Code `timeout` seconds compatibility (`src/mcp-client.mjs`):** `loadMcpConfig` now treats numeric `timeout` values `< 1000` as seconds (`Math.max(1000, Math.round(timeout * 1000))`, with a diagnostic note under `CODEMODE_MCP_VERBOSE=1`) and values `>= 1000` as milliseconds, preventing configs with `"timeout": 120` (2 minutes) from failing immediately with `120ms` timeouts.
- **Honor `disabled: true` in MCP configs (`src/mcp-client.mjs`):** `loadMcpConfig` now skips entries with `"disabled": true` instead of spawning or exposing disabled servers from shared Cline/Cursor configs.
- **Drain in-flight requests on stdin EOF in `--serve-mcp` (`src/mcp-server.mjs`):** Piped one-shot NDJSON invocations (e.g. `(echo initialize; echo tools/call) | mcp-code-mode --serve-mcp`) now wait for queued dispatches and `stdout` writes to flush before shutting down, while `SIGINT`/`SIGTERM` continue to abort and exit immediately.
- **Spill orphan cleanup and explicit `spill.read()` hint accuracy (`src/spill.mjs`, `src/executor.mjs`):** Restricted `pruneSpillDir` stale temp cleanup to the exact `/^\.tmp\.\d+\.[0-9a-f]{12}$/` atomic-write pattern (never touching unrelated `.tmp.*` files in a shared `CODEMODE_OUT_DIR`), and cleared the implicit-read tracker when a subsequent explicit `spill.read(nameOrPath)` is invoked.

### Documentation

- **Crisper README intro and accurate `--catalog-limit 0` token count (`README.md`, `docs/recipes.md`):** Rewrote the opening two paragraphs to lead with the core value proposition, updated stale `~502-token` references to `~0.5k` (~530–550 tok), and documented `disabled: true`, `timeout`/`timeoutMs`, and `unavailableReasons`.

## [0.10.5] - 2026-12-10

Patch release hardening parallel `spill.read()` safety, resolving the `--doctor` `contentDrift` status contradiction with a 3-tier `--skills` policy, and making the README Quick Start copy-paste safe across Windows and POSIX.

### Added

- **`--doctor --skills strict` (`src/doctor.mjs`, `src/run.mjs`):** Added a third enforcement level (`strict`) alongside `warn` (default) and `error`. Same-version skill content edits now report `status: "drift"` (keeping `contentDrift: true` for JSON compatibility) plus an actionable `fix` command; `--skills warn` and `--skills error` surface `"drift"` without breaking CI on minor text tweaks, while `--skills strict` blocks on both `"outdated"` and `"drift"`.
- **Implicit `spill.read()` failure diagnostics (`src/executor.mjs`, `src/spill.mjs`):** When a program calls `spill.read()` with no arguments and subsequently throws an error (e.g., cross-call aliasing in parallel shell runs), `error.hint` now reports the exact spill basename resolved and up to 3 other recent spills in the same `outDir` (~10 s window), with zero noise on successful runs.

### Fixed

- **Atomic spill file writes (`src/executor.mjs`):** Spill envelopes now write to a private `.tmp.<pid>.<rand>` file (`0o600`, `wx`) and atomically `renameSync` into place, eliminating torn reads (`SyntaxError`) when another run reads from the same `outDir` concurrently.
- **Explicit spill basename in truncation hints (`src/run.mjs`, `src/mcp-server.mjs`):** Truncated CLI and `--serve-mcp` envelopes now emit `spill.read("<basename>")` and `read_spill({ name: "<basename>" })` respectively instead of guiding agents toward argumentless `spill.read()`.

### Documentation

- **Cross-shell Quick Start & parallel spill guidance (`README.md`, `SKILL.md`, `skills/commandcode/SKILL.md`, `skills/antigravity/SKILL.md`):** Replaced the POSIX-only Quick Start first snippet with a single-line `-e "..."` command that works in Bash, Zsh, PowerShell, and `cmd.exe`, added explicit multiline `--body-file` / Bash / PowerShell examples, and documented passing explicit `spill.path` / basename in parallel runs.

## [0.10.4] - 2026-12-10

Patch release with pre-announcement UX and documentation polish based on end-to-end testing of the published package.

### Fixed

- **Actionable cross-CWD `spill.read()` containment error (`src/spill.mjs`):** When `spill.read()` rejects a path outside the active `CODEMODE_OUT_DIR` (including when the target working directory has not spilled yet), the error now prints the active `CODEMODE_OUT_DIR` path and reminds the user to set `CODEMODE_OUT_DIR` when reading spills generated from another working directory.
- **Helpful CLI hint for `--list-tools --filter` (`src/run.mjs`):** Passing `--filter` alongside `--list-tools` now emits `unknown flag: --filter (did you mean --list-tools <filter>?)` instead of a bare unknown-flag error.

### Documentation

- **`totalChars`, `run_code` serialization, and release-age gates (`README.md`, `SKILL.md`, `skills/commandcode/SKILL.md`):** Clarified that `totalChars` and `read_spill` offsets count UTF-16 code units of the serialized JSON envelope (not just `result`), noted FIFO serialization of concurrent `run_code` calls in the packaged skills (use `mapBounded` inside a single `run_code` call for parallelism), and clarified release-age gate flags (`--min-release-age=0` on `npm` versions that enforce it, `minimumReleaseAgeExclude` on `pnpm`, and `minimumReleaseAgeExcludes` on `bun`).

## [0.10.3] - 2026-12-09

Patch release broadening legacy MCP protocol version negotiation for strict older SDK hosts and aligning README/package metadata with dual Node.js + Bun support.

### Fixed

- **Legacy MCP version negotiation (`src/mcp-server.mjs`, `src/mcp-client.mjs`, `src/mcp-http-client.mjs`, `test/mcp-server.test.mjs`):** Added `2025-06-18` and `2025-03-26` to `LEGACY_VERSIONS` in `--serve-mcp` so `initialize` echoes the client's requested version instead of replying with `2025-11-25` (which strict older SDKs may reject), aligned `LEGACY_FALLBACK_VERSIONS` in both stdio and HTTP/SSE clients, and added per-version echo + unknown-version fallback tests.

### Documentation

- **Dual-runtime & release metadata (`README.md`, `package.json`):** Highlighted Bun compatibility alongside Node.js (`>= 20`) in the README header, badges, Install section, and `package.json` description/keywords; updated the tarball size badge (`~100 kB`), pinned install version (`0.10.3`), example envelope version (`0.10.3`), and supported legacy MCP versions list.

## [0.10.2] - 2026-12-09

Patch release adding full dual-runtime compatibility for **Bun** alongside Node.js (>=20.10.0) with CI coverage on Ubuntu and Windows.

### Added

- **Bun CI job (`.github/workflows/ci.yml`):** Added `bun-test` matrix job (`ubuntu-latest`, `windows-latest`, `oven-sh/setup-bun` pinned by commit SHA) running `bun test --timeout 15000` and `bun examples/serve-mcp-demo.mjs`.

### Fixed

- **Dual Node.js + Bun (JSC) executor support (`src/executor.mjs`):**
  - Updated ESM syntax detection (`import`, `export`, `import.meta`) to handle both V8 and JSC error messages without false positives on `return import();`.
  - Extended `ReferenceError`, `TypeError` (dot and bracket notation with single/double quotes in JSC), and top-level `return` `SyntaxError` hints for JSC.
  - Added in-process `--validate` / `--dry-run` syntax validation in Bun via `vm.SourceTextModule` (stripping UTF-8 BOM and passing `{ identifier }`, without executing code).
  - Intercepted and restored all `console.*` methods that write directly to fd 1 in Bun (`trace`, `assert`, `table`, `count`, `countReset`, `group`, `groupCollapsed`, `dirxml`, `write`) so JSON envelopes on stdout remain clean.
- **MCP server stdout isolation in Bun (`src/mcp-server.mjs`):** Redirected `process.stdout.write` and all stdout-writing `console.*` methods to `stderr` (preserving `console.dir` options) with full restoration in `shutdown()`.
- **Runtime-agnostic test suite (`test/codemode.test.mjs`, `test/v093.test.mjs`):** Normalized error/assertion checks across V8 and JSC and added regression tests for `console.table`/`console.assert`, `tools.gh['searchPRs']`, and `return import();`.

## [0.10.1] - 2026-12-09

Patch release fixing the `windows-latest` CI short-path test failure, adding `--install-skill all` for one-shot multi-harness skill updates, introducing `--body-file <file>` for top-level `return` body files without shell-quoting friction, and documenting the `cmd.exe` stdin workaround in packaged skills.

### Added

- **`--install-skill all` (`src/doctor.mjs`, `src/run.mjs`, `README.md`):** Added `installAllSkills` and `--install-skill all [--force]` to install or refresh all known harness skills (`commandcode`, `antigravity`, `pig`) in a single command (rejects `--skill-path`; returns per-target results plus a top-level `fix` hint on conflict).
- **`--body-file <file>` (`src/run.mjs`, `README.md`, `SKILL.md`, `skills/*/SKILL.md`):** Added `--body-file <file>` (and `--body-file=<file>`, including `--validate` / `--dry-run` support) to execute a local file with the same injected helpers and top-level `return` semantics as `-e` / `stdin`, stripping any leading UTF-8 BOM.

### Fixed

- **Windows CI 8.3 short-path comparison (`test/v093.test.mjs`):** Switched `--always-spill` path containment assertion to `realpathSync.native` on both directory and spill path so `RUNNER~1` and `runneradmin` normalize identically on `windows-latest`.
- **`cmd.exe` stdin quoting guidance (`skills/commandcode/SKILL.md`, `SKILL.md`):** Documented `node -e "process.stdout.write('...')" | mcp-code-mode -` and `--body-file <file>` for `cmd.exe`, where `echo` breaks on parentheses and `=>`.

## [0.10.0] - 2026-12-09

Milestone release adding zero-dependency **Streamable HTTP + legacy HTTP/SSE** MCP client support, opt-in `error.stack` debugging, per-run and session `stats` counters (`toolCalls`, `turnsSaved`), semantic `skill_version` drift checks with non-blocking `--doctor` defaults, a realistic 42-tool GitHub+Filesystem benchmark with optional provider `count_tokens` measurement, and Windows direct-`node` entrypoint reporting.

### Added

- **Zero-dependency HTTP/SSE MCP client (`src/mcp-http-client.mjs`, `src/mcp-client.mjs`, `src/doctor.mjs`):** Added `McpHttpClient` using Node's built-in `fetch` supporting Streamable HTTP (`application/json` and `text/event-stream` responses, `Mcp-Session-Id`, `MCP-Protocol-Version`, `DELETE` cleanup) and automatic fallback to legacy HTTP+SSE (`event: endpoint` + `POST`). Configure via `.mcp.json` (`{ "url": "https://...", "headers": {...}, "transport": "auto"|"http"|"sse" }`) or inline CLI `--mcp "alias=https://..."`. `--doctor --mcp-config` now validates HTTP/SSE entries alongside stdio binaries.
- **Opt-in `error.stack` (`src/executor.mjs`, `src/run.mjs`, `src/mcp-server.mjs`):** Added `--include-stack`, `CODEMODE_INCLUDE_STACK=1`, and MCP `run_code({ includeStack: true })` to include capped `error.stack` (max 4,000 chars) in runtime, `--validate`, and serialization error envelopes (off by default to keep envelopes compact and avoid leaking host paths).
- **Visible savings counters in envelopes (`src/executor.mjs`, `src/tools.mjs`, `src/run.mjs`, `src/mcp-server.mjs`):** Every execution envelope now includes `stats: { toolCalls, turnsSaved, durationMs }`, and `--serve-mcp` additionally tracks cumulative `stats.session: { runs, toolCalls, turnsSaved }` across `run_code` calls.
- **Semantic skill versioning (`skill_version`) & Windows direct entrypoint (`src/doctor.mjs`, `SKILL.md`, `skills/*/SKILL.md`):** Added `skill_version: "2"` frontmatter to all packaged skills; `--doctor` treats matching `skill_version` as `status: "ok"` (recording informational `contentDrift: true` when hashes differ) so doc-only releases no longer cause skill churn. `--doctor` also emits `entrypoint: { node, script, directCommand }` so Windows users can bypass npm `.cmd` shim overhead (~100 ms) and multiline `-e` truncation.
- **Real-world 42-tool GitHub+Filesystem benchmark & provider token measurement (`test/fixtures/real-catalog-mcp-server.mjs`, `bench/benchmark.mjs`):** Added an authentic 42-tool GitHub MCP + Filesystem MCP catalog fixture (21.9 KB wire JSON -> 2.1 KB / -91% with `--catalog-limit 0`) and optional `--provider anthropic|gemini` support for exact provider `count_tokens` measurements.

### Changed

- **Non-blocking `--doctor` default for auto-discovered skills (`src/doctor.mjs`, `src/run.mjs`):** Changed default `--skills` policy from `error` to `warn` when `--skill-path` is not explicitly specified, preventing unrelated harness skills from failing CI with exit `1`. Passing `--skill-path <file>` still defaults to `error` for that explicit file, and `--skills error` preserves strict multi-harness checking.

## [0.9.6] - 2026-12-09

UX & CI ergonomics polish release making `--always-spill` surface `spill.path` directly in the JSON envelope, preserving `error.name` across runtime/validation/bounded error envelopes, and clarifying ESM vs. inline program scope across packaged skills and docs.

### Added

- **Additive `spill.path` on `--always-spill` (`src/executor.mjs`, `test/v093.test.mjs`):** Non-truncated `--always-spill` runs now populate `envelope.spill.path` in the emitted JSON envelope (matching the file written to disk) rather than reporting the path only on `stderr`, and re-evaluate `truncated` if adding `spill.path` crosses `CODEMODE_MAX_OUTPUT_CHARS`.
- **Additive `error.name` in error envelopes (`src/executor.mjs`, `test/v093.test.mjs`):** Preserved JS `Error` class names (`ReferenceError`, `TypeError`, `SyntaxError`, `ToolCallError`, `ProcessExitBlockedError`, `ExecutionTimeoutError`, etc.) in `error.name` across runtime errors, `--validate` syntax errors, serialization fallbacks, and bounded/truncated error envelopes (omitted for thrown non-`Error` values).

### Documentation

- **Clarified ESM vs. inline program scope (`SKILL.md`, `skills/antigravity/SKILL.md`, `skills/commandcode/SKILL.md`, `README.md`):** Explicitly separated `-e`/`stdin` injected locals from `<program.mjs>` / ESM module `run({ tools, args, mapBounded, execTool, execJson, spill, listTools, callTool, signal })` destructured arguments (not globals).
- **Install & Windows guidance (`README.md`, `docs/recipes.md`):** Added version-pinning install example, `--catalog-limit 0` in the Claude Code setup command, and a Windows high-concurrency `0xC0000142` / `spawn UNKNOWN` troubleshooting note.

## [0.9.5] - 2026-12-09

Focused maintenance release refining strict-mode and ESM error hint heuristics, aligning `engines.node` with `--test-concurrency=2`, and expanding hint/validation regression coverage.

### Fixed

- **ESM top-level `return` hint scoping (`src/executor.mjs`, `test/v093.test.mjs`):** Propagated `isModuleSyntax` from `executeSourceCode` and `validateProgram` into `enrichExecutionError` so `SyntaxError: Illegal return statement` inside a body-mode `class A { static { return 1; } }` block no longer emits a misleading ESM module hint, while keeping the hint for file programs and inline ESM modules (including `--validate -e`).
- **Strict-mode undeclared assignment hint heuristics (`src/executor.mjs`, `test/v093.test.mjs`):** Hardened `matchesUndeclaredAssignment` to avoid false positives on destructuring and parameter defaults (single-line and multiline), cover control-flow headers (`for (i = 0; ...)`, `if (cond) x = 1`, `else x = 1`), and avoid quadratic regex backtracking on repeated newlines.
- **Node engine floor alignment (`package.json`):** Updated `engines.node` from `>=20.0.0` to `>=20.10.0` to match the minimum Node.js 20 release that supports `--test-concurrency=2`.

## [0.9.4] - 2026-12-09

UX & protocol hardening release adding actionable error hints for strict-mode undeclared assignments and ESM top-level `return`, allowing metadata-free `server/discover` calls in stateless `2026-07-28` mode, stabilizing Windows test concurrency, and keeping release metadata in sync.

### Fixed

- **Stateless `server/discover` without `params._meta` (`src/mcp-server.mjs`, `docs/recipes.md`, `test/mcp-server.test.mjs`):** Made `params._meta` optional on `server/discover` so stateless `2026-07-28` clients can discover the server's supported protocol version before knowing it; when `_meta` is supplied, it is still validated normally.
- **Actionable hints for ESM top-level `return` & strict-mode assignments (`src/executor.mjs`, `test/v093.test.mjs`):** Added targeted `Hint:` guidance when file programs or inline ESM modules hit `SyntaxError: Illegal return statement` (pointing to `export default async function run({ tools, args })`) and when `-e`/`stdin` strict mode rejects an undeclared assignment (`ReferenceError`), while keeping non-assignment `ReferenceError` messages untouched. Both runtime execution and `--validate` emit the ESM hint.
- **Windows test suite concurrency & release hygiene (`package.json`, `README.md`, `SKILL.md`, `skills/*/SKILL.md`, `test/v093.test.mjs`):** Set `--test-concurrency=2` in `npm test`, documented ESM `export default async function run` and Windows `.cmd` shim quoting across all packaged skills, updated the `README.md` tarball size badge (`~84 kB`) and example envelope version (`0.9.4`), and added a regression test asserting `README.md` envelope version parity with `package.json`.

## [0.9.3] - 2026-12-09

UX polish & OSS readiness release fixing silent sloppy-mode footguns, adding actionable hints for disabled plugins / empty discovery, scoping `--doctor` skill checks for multi-harness and CI workflows, and adding contributor/issue templates.

### Added

- **Scoped `--doctor` skill policy (`src/doctor.mjs`, `src/run.mjs`):** Added `--skills <error|warn|off>` (default `error` for full 0.9.2 exit-code compatibility), additive `skillsPolicy` and per-entry `blocking` fields in the doctor report, automatic non-blocking downgrade for unrelated harness skills when `--skill-path <file>` is passed explicitly, and actionable `hint` text on outdated/unreadable auto-discovered skills.
- **Additive empty `--list-tools` hint (`src/run.mjs`):** When `--list-tools` returns `tools: []` and no tool sources (`--plugins`, `--mcp-config`, `--mcp`, `--manifest`) were configured, the JSON payload now includes an additive `hint` field without touching `stderr` or exit code `0`.
- **OSS contributor ergonomics (`CONTRIBUTING.md`, `.github/ISSUE_TEMPLATE/bug_report.yml`):** Added a concise contributor guide and structured bug report form requesting Node version, OS, harness, and `--doctor` output.

### Fixed

- **Sloppy-mode global leaks in inline snippets (`src/executor.mjs`):** Enabled `"use strict";` at the top of `AsyncFunction` bodies in both `executeSourceCode` and `validateProgram` so undeclared assignments (e.g. `-e "result = 41 + 1"`) fail with `ReferenceError` (exit `1`) instead of leaking onto `globalThis` and returning silent `{ ok: true, result: null }`, and strict-mode syntax errors are caught by `--validate`.
- **Actionable hints for disabled plugins & unconfigured MCP (`src/tools.mjs`, `src/executor.mjs`):** Kept `tools.gh`/`tools.engram`/`tools.mcp` as `undefined` when inactive (preserving `if (tools.gh)`, `typeof`, `?.`, and `Object.keys`), while enriching `tools.call(...)` errors deterministically and adding a contextual `Hint:` at the execution boundary when a `TypeError` reads a property off an inactive `tools.<ns>`.
- **Tarball size badge (`README.md`):** Updated packed size badge to match `npm pack --dry-run` tarball output.

## [0.9.2] - 2026-12-08

Operational & OSS adoption release unifying `unavailable` upstream reporting across CLI and MCP envelopes, adding `--doctor` (local diagnostics + SHA-256 skill drift check) and `--install-skill` (one-command atomic UTF-8 onboarding), hardening hung cold-start child cleanup, and automating tag-driven npm + GitHub Release publishing.

### Added

- **Local diagnostics & skill drift detection (`src/doctor.mjs`, `src/run.mjs`):** Added `mcp-code-mode --doctor [--mcp-config <file>] [--skill-path <file>]` — fast (< 50 ms), read-only structured JSON check covering Node >= 20, package version, effective `CODEMODE_CATALOG_TIMEOUT_MS`, `outDir` writability, optional `--mcp-config` executable resolution, and normalized SHA-256 drift detection for installed skills (`ok` / `outdated` / `missing` / `unreadable`, with actionable `fix` commands). Exits `0` when healthy, `1` on environment/config errors or outdated skills.
- **Explicit one-command skill installation (`src/doctor.mjs`, `src/run.mjs`):** Added `mcp-code-mode --install-skill <commandcode|antigravity|pig|default> [--skill-path <file>] [--force]` with closed target allowlist, atomic UTF-8 (no BOM) writes, idempotent `up-to-date` detection, and safe conflict refusal (`exit 1`) unless `--force` is passed.
- **Per-run `unavailable` envelope propagation (`src/executor.mjs`, `src/mcp-server.mjs`, `src/run.mjs`, `src/mcp-client.mjs`):** Unified `unavailable` across MCP `list_tools`, CLI `--list-tools`, and program envelopes (`run_code` and CLI runs). `await listTools()` keeps returning a pure `Array`, while any failed or backoff-skipped upstream observed during that run is automatically reported in sorted `envelope.unavailable` (isolated per execution, preserved across `formatBoundedEnvelope` truncation, and omitted when empty). CLI `--list-tools` exits `1` (still emitting valid JSON `{ tools: [], unavailable }`) when every queried MCP upstream fails and no tools are available.

### Fixed

- **Hung cold-start MCP child cleanup (`src/mcp-client.mjs`, `src/mcp-server.mjs`):** Added `McpStdioClient.recycleIfNotReady()` so upstreams that time out during initial handshake (`CODEMODE_CATALOG_TIMEOUT_MS`, default `15000 ms`) are immediately terminated instead of lingering until the 60 s fallback handshake timeout, and emitted a `CODEMODE_CATALOG_TIMEOUT_MS` hint to stderr on catalog timeouts.
- **Git tag / npm / GitHub Release split-brain (`.github/workflows/publish.yml`):** Triggered publish workflow directly on semver tag push (`v*.*.*`) as well as `release: [published]` and `workflow_dispatch`, enforcing `package.json` vs. tag parity, npm idempotency check, `npm test` + `npm pack --dry-run`, OIDC provenance publishing, and automatic GitHub Release creation post-publish.

## [0.9.1] - 2026-12-08

Patch release closing `--allow-tools` enforcement across CLI and `--list-tools`, unifying `await listTools()` / `await callTool()` across CLI and `--serve-mcp`, and hardening cold-start MCP catalog discovery.

### Fixed

- **`--allow-tools` ignored in CLI mode and `--list-tools` (`src/run.mjs`, `src/tools.mjs`, `src/mcp-server.mjs`):** Moved `makeAllowMatcher` and `createScopedTools` to `src/tools.mjs` (re-exported from `src/mcp-server.mjs` for compatibility) and enforced `--allow-tools` consistently across CLI program runs (`-e`, `-`, `<program.mjs>`), `--list-tools`, and `--serve-mcp`. Also fixed `tools.describe()` to filter by `--allow-tools` and `tools.mcp.<alias>.call(tool, args)` to check the full `mcp.<alias>.<tool>` name instead of the unprefixed raw tool name.
- **Cold-start empty catalog timeouts in `--serve-mcp` and CLI (`src/mcp-server.mjs`, `src/run.mjs`):** Raised the default upstream catalog discovery timeout from `5000 ms` to `15000 ms` (configurable via `CODEMODE_CATALOG_TIMEOUT_MS` across both `--serve-mcp` and CLI `--list-tools`/`listTools()`) so cold-starting `npx`/stdio upstreams do not silently time out into an empty catalog, and included sorted `unavailable` aliases in `list_tools` responses whenever an upstream fails discovery.
- **Timeout vs. abort race in `executeProgram` (`src/executor.mjs`, `src/run.mjs`):** Propagated the CLI `--timeout-ms` `AbortSignal` into `tools.*`, `listTools()`, and `callTool()` (matching `--serve-mcp`), and ensured `ExecutionTimeoutError` takes precedence over a secondary `ToolCallError('aborted')` when a timeout aborts an in-flight tool call so `timedOut: true` and exit code `124` are preserved reliably.

### Improved

- **CLI / `--serve-mcp` scope & ordering parity (`src/run.mjs`, `src/mcp-client.mjs`):** Wired `await listTools(filter)` and `await callTool(name, input, opts)` into CLI execution scope (respecting `--allow-tools` and deterministic binary sort order), and accepted optional `callOpts` (`{ timeout, signal }`) in `mcpBridge.listAll(filter, callOpts)`.
- **Explicit `await listTools()` ergonomics (`src/mcp-server.mjs`, `README.md`, `SKILL.md`, `skills/*/SKILL.md`):** Documented `await listTools(filter)` and `await callTool(name, args)` in MCP server instructions, `run_code` tool descriptions, `README.md`, and packaged skills so first-time callers do not forget `await`. Updated `--help` usage lines and exit-code summaries in packaged skills.

## [0.9.0] - 2026-12-08

Hardening & additive minor release sealing the CLI output/exit contract, making `executeProgram` concurrency-safe as a library, unifying `spill.read()` with paginated `read_spill`, and adding `--validate` / `--dry-run` for CI.

### Added

- **Explicit CLI exit-code contract (`src/run.mjs`, `README.md`):** Exported `EXIT_CODES` (`0` ok, `1` program/runtime/syntax error, `2` CLI/config error, `3` blocked `process.exit()`, `124` timeout) and documented the table in `--help` and `README.md`.
- **Paginated `spill.read({ name?, path?, offset?, maxChars? })` (`src/executor.mjs`):** `spill.read()` now accepts either the existing optional string path/filename (returning parsed JSON) or a pagination options object returning `{ text, totalChars, offset, truncated, nextOffset }` matching MCP `read_spill`.
- **Syntax validation mode (`--validate` / `--dry-run`) (`src/run.mjs`, `src/executor.mjs`):** Parses and syntax-checks `<program.mjs>`, `--code`/`-e`, or `-`/`--stdin` without executing code or spawning upstream MCP servers; emits `{ ok, valid, syntax, ... }` with exit `0` (valid) or `1` (syntax error).
- **Structured timeout and exit-block errors (`src/executor.mjs`, `src/mcp-server.mjs`):** Exported `ProcessExitBlockedError` (`error.kind === "process-exit"`, `exitCode`) and `ExecutionTimeoutError` (`error.kind === "timeout"`, `timedOut: true` preserved through `formatBoundedEnvelope`).
- **E2E harness invariant & concurrency tests (`test/codemode.test.mjs`):** Verified against the real CLI binary that `console.info`/`debug`/`dir`/`trace`, `process.stdout.write`, `process.exit()`, `--timeout-ms`, and late timers always produce parseable JSON stdout and exact contract exit codes, plus concurrent `executeProgram()` isolation and `--validate` tests.

### Fixed

- **CLI `process.exit()` false success (`src/run.mjs`, `src/executor.mjs`):** Enabled `isolateProcess: true` in CLI execution so `process.exit(code)` is blocked and produces a valid `{ ok: false, error: { kind: "process-exit", exitCode } }` envelope with exit code `3` instead of empty stdout and exit `0`.
- **CLI `--timeout-ms` ignored & unref'd timer exit (`src/run.mjs`, `src/executor.mjs`):** Wired `opts.timeoutMs` into CLI `executeProgram()` and removed `timer.unref()` on the execution timeout (still cleared in `finally`) so hanging promises reliably abort with `timedOut: true` and exit code `124`.
- **CLI stdout leaks & post-run timers (`src/run.mjs`, `src/executor.mjs`):** Diverted `process.stdout.write` to `stderr` in CLI mode (matching `--serve-mcp`), captured `console.info`/`debug`/`dir` and `process.stdout.write` into `envelope.logs`, wrote the final envelope through the raw stdout writer, and performed explicit flush + exit so late timers cannot append after the JSON or hang the process.
- **Global `console.log` race in concurrent `executeProgram()` (`src/executor.mjs`):** Replaced raw global patching with `AsyncLocalStorage` + refcounted global hooks and a scoped `console` parameter so parallel library calls never cross-talk or prematurely restore globals.
- **Stale supported version in `SECURITY.md`:** Updated supported versions table to `0.9.x`.

### Improved

- **Docs & positioning (`README.md`):** Surfaced "NOT a security sandbox" in the lead summary, promoted `--serve-mcp --catalog-limit 0` (invariant prompt caching) in the 1-Minute Setup section, and documented `--validate`/`--dry-run`, CLI `--timeout-ms`, paginated `spill.read({})`, and the exit-code table.

## [0.8.6] - 2026-12-08

Patch release fixing four reproducible bugs surfaced by live testing against PiG 1.7.0, plus stricter frontmatter/manifest validation and clearer PiG/Windows documentation.

### Fixed

- **Invalid YAML frontmatter in `--print-skill pig` (`skills/pig/SKILL.md`):** Quoted the `description` scalar so the unquoted `Trigger: ` colon no longer fails strict YAML 1.2 parsers (`yaml.v3` / PiG 1.7 `Nested mappings are not allowed in compact mappings`).
- **Corrupt JSON on truncated CLI stdout (`src/executor.mjs`, `src/run.mjs`, `src/mcp-server.mjs`):** Extracted shared `formatBoundedEnvelope(outcome, { hint })` so oversized CLI runs emit a compact, valid JSON envelope (`ok`, `version`, `program`, `truncated: true`, `totalChars`, `maxChars`, `spill.path`, `hint`, with bounded error summary when `!outcome.ok`) instead of slicing mid-JSON string. Cascades cleanly (`full` -> `compact` -> `core` -> `boundOutput`) so `jq` and CI/cron pipelines stay parseable.
- **Silent coercion and ignored typo parameters in `--manifest` (`src/manifest.mjs`):**
  - `type: "string"` now requires `typeof value === "string"` and throws a `ToolCallError` naming expected vs. actual type (blocking `{ a: 1 }` -> `"[object Object]"` and non-string primitives).
  - Unknown parameter keys in `input` (e.g. a typo like `limt` instead of `limit`) now throw a `ToolCallError` listing both the unknown keys and the allowed keys, instead of silently falling back to defaults. Non-object inputs (`null`, arrays, primitives) are also rejected cleanly, and unknown `spec.type` values fail fast at manifest load time.
- **Cryptic `ENOENT [object Object]` on `spill.read({})` (`src/executor.mjs`):** `spill.read(nameOrPath?)` now throws a clear `TypeError` when given a non-string or empty string, pointing out the signature difference vs. MCP `read_spill({ name?, path?, offset?, maxChars? })`.

### Improved

- **PiG positioning when `codemode` is off (`skills/pig/SKILL.md`, `docs/pig.md`, `README.md`):** Documented that PiG 1.7 ships with `codemode` off by default (or disabled via `-builtin:codemode`), leaving stdio MCP servers in `~/.pig/agent/mcp.json` unreachable natively, and added an upfront availability check in `skills/pig/SKILL.md`.
- **Signature & Windows cold-start clarity (`README.md`, `SKILL.md`, `docs/pig.md`, `docs/recipes.md`):** Explicitly documented `spill.read(nameOrPath?: string)` vs. MCP `read_spill({ name?, path?, offset?, maxChars? })` and added real Windows npm-shim cold-start timings (~140 ms direct `node`, ~240 ms PowerShell npm shim, ~421 ms Git Bash).
- **Regression tests (`test/codemode.test.mjs`):** Added strict zero-dep YAML frontmatter validation (with negative synthetic cases for `: `, ` #`, tabs, leading indicators, invalid double-quoted escapes, and CRLF), CLI valid-JSON truncation tests (both `ok: true` and oversized `ok: false`), strict manifest validation tests, and `spill.read()` argument validation tests.

## [0.8.5] - 2026-12-08

Strictly additive patch release fixing stale CLI/spill paths in the packaged `pig` skill (`--print-skill pig`), adding a QuickJS-safe `mapBounded` pattern to avoid unnecessary fallbacks, reinforcing universal-first README framing, and adding CI drift guardrails for packaged skills.

### Fixed

- **Stale invocation & spill paths in `--print-skill pig` (`skills/pig/SKILL.md`, `docs/pig.md`):** Replaced nonexistent `node <repo>/src/run.mjs` / `node .../mcp-code-mode/src/run.mjs` references with the published `mcp-code-mode` / `npx @sontoriyama/mcp-code-mode` binary, and updated the spill path from `.agent/out/` to `<tmpdir>/mcp-code-mode[-<uid>]/<cwdHash>/` (clarifying that repo-local `.agent/out/` requires `CODEMODE_OUT_DIR=.agent/out`).

### Improved

- **Native bounded-concurrency pattern & fallback split (`skills/pig/SKILL.md`, `docs/pig.md`):** Added a compact QuickJS-safe `mapBounded` helper so native-codemode harnesses do not need to fall back to Node just for concurrency capping, and split the 5 fallback cases into **Structural (permanent)** vs. **Version-dependent (verified against PiG 1.7.0)**.
- **Universal-first positioning (`README.md`):** Framed *When NOT to use it* and the native-runtime row in *Harness Fit* by harness archetype first (with `pi` / `pig` 1.7+ as reference instances) while keeping `--print-skill pig` and `docs/pig.md` intact under the `0.7.x+` additive stability promise, and updated the sample envelope `"version"` to `"0.8.5"`.
- **Packaged skill drift guardrail (`test/codemode.test.mjs`):** Extended packaged `SKILL.md` validation to fail if any skill instructs placeholder `src/run.mjs` paths or references `.agent/out` without `CODEMODE_OUT_DIR`.

## [0.8.4] - 2026-12-08

Patch release fixing child-process orphan leaks on `run_code` timeout, adding automatic spill retention/GC, and fixing broken `gh` plugin examples and Windows PowerShell skill installation docs.

### Fixed

- **Timeout/abort propagation to `mapBounded`, `execTool`, and `execJson` (`src/core.mjs`, `src/executor.mjs`):** `mapBounded(items, concurrency, fn, opts)` now accepts `{ signal }` and aborts/rejects when the parent signal fires; `executeProgram` binds its run `AbortController.signal` into `mapBounded`, `execTool`, `execJson`, and `scope.signal` (preserving strict `opts` validation), preventing orphaned child processes when `run_code` times out or is cancelled.
- **Broken `tools.gh.prs` examples (`SKILL.md`, `skills/antigravity/SKILL.md`, `skills/commandcode/SKILL.md`):** Replaced nonexistent `tools.gh.prs({ limit: 10 })` with the real `tools.gh.searchPRs({ author: "@me", limit: 10 })` API.

### Added

- **Automatic spill retention / GC (`src/spill.mjs`, `src/executor.mjs`):** Added `pruneSpillDir` with `CODEMODE_SPILL_MAX_FILES` (default `50`, `0` = unlimited) and `CODEMODE_SPILL_TTL_MS` (default `604800000` / 7 days, `0` = no expiry). Runs best-effort after spill writes, only touches regular spill-named `.json` files inside `CODEMODE_OUT_DIR` (never symlinks or unrelated JSON files), and reserves a slot for the kept spill file.
- **Regression tests (`test/codemode.test.mjs`):** Added tests for `mapBounded` parent-signal abort, `executeProgram` timeout killing `mapBounded` and direct `execTool` children without orphans, `pruneSpillDir` count/TTL/keepPath/unrelated-file safety, and YAML frontmatter + real plugin API validation across all packaged `SKILL.md` files.

### Docs

- **Windows PowerShell skill installation (`README.md`, `skills/antigravity/SKILL.md`, `docs/recipes.md`):** Documented UTF-8 without BOM (`Out-File -Encoding utf8NoBOM` in PowerShell 7+ or `cmd /c` in PowerShell 5.1) instead of `>` (UTF-16LE) or PowerShell 5.1 `Out-File -Encoding utf8` (UTF-8 BOM) so YAML frontmatter stays valid.

## [0.8.3] - 2026-12-08

Strictly additive patch release — eliminates two real-world Windows/CLI ergonomics footguns found during live dogfooding and clarifies README positioning for lazy-loading MCP harnesses.

### Fixed & Improved

- **Fail fast on empty/whitespace `--code` / `-e` (`src/run.mjs`):** Empty or whitespace-only inline snippets now exit with code `2` and an actionable Windows hint instead of silently running an empty body and returning `ok: true, result: null` when npm's `.cmd` shim truncates multiline `-e` at the first newline.
- **Explicit `execTool` / `execJson` argument validation (`src/core.mjs`):** Calling `execTool` or `execJson` with missing `toolName` or invalid `cmd`/`args`/`opts` now throws a `ToolCallError` stating the exact signature `execTool(toolName, cmd, args: string[], opts?)` (while tolerating `opts = null`) instead of Node's generic `ERR_INVALID_ARG_TYPE`.

### Docs

- **Skills (`SKILL.md`, `skills/antigravity/SKILL.md`, `skills/commandcode/SKILL.md`):** Documented exact `execTool(toolName, cmd, args, { timeout, signal })` / `execJson(...)` signatures and the Windows multiline `-e` -> `stdin` (`-`) rule.
- **README (`README.md`):** Corrected the Windows shell note to cover PowerShell + npm `.cmd` shim multiline truncation, and refined the *Who this is for* / *Harness Fit* copy for harnesses that already lazy-load MCP tool schemas (e.g. Antigravity).

## [0.8.2] - 2026-12-08

Strictly additive docs patch release — details the three concrete Antigravity wins in `README.md` (`Harness Fit`).

### Docs

- **Antigravity fit details (`README.md`):** Expanded the Antigravity row in `Harness Fit` to specify the three concrete wins (batching `>= 4` external CLI/stdio MCP queries in 1 turn via `mapBounded`, bounded stdout + lossless `spill.read()`, and collapsing heavy upstream stdio MCP catalogs with `--serve-mcp --catalog-limit 0`) while keeping local file operations on native parallel tools.

## [0.8.1] - 2026-12-08

Strictly additive patch release — expands `--print-skill` targets, adds the Antigravity skill + recipe, and documents stateless `2026-07-28` `_meta` requirements.

### Added

- **Expanded `--print-skill` targets (`default|pig|commandcode|antigravity`):** `SKILL_FILES` in `src/run.mjs` now exposes `commandcode` and `antigravity` alongside `default` and `pig`, with dynamically derived `--help` / error messages and full test coverage in `test/codemode.test.mjs`.
- **Antigravity skill (`skills/antigravity/SKILL.md`):** Packaged skill tailored for Antigravity (`~/.gemini/skills/mcp-code-mode/SKILL.md`), keeping local file reads/searches/edits on native parallel tools and reserving `mcp-code-mode` for `>= 4` homogeneous external CLI or stdio MCP reads.

### Docs

- **Stateless `2026-07-28` `_meta` protocol note (`docs/recipes.md`):** Documented that every request (`tools/list`, `tools/call`) after `server/discover` must include `params._meta` (`io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities`) to avoid `-32602`, added an Antigravity recipe, and reinforced that `--allow-tools` restricts registered tools rather than sandboxing the OS/Node runtime.
- **README polish:** Aligned `--serve-mcp` hero copy (`2–3 static tools`), switched the above-the-fold `demo.gif` link to `raw.githubusercontent.com` so it renders on `npmjs.com` and `node_modules` copies, and added `antigravity` and `commandcode` `--print-skill` examples.

## [0.8.0] - 2026-12-08

Strictly additive release — zero breaking changes (defaults remain unchanged).

### Added

- **Configurable embedded catalog budget (`--catalog-limit <n>` / `CODEMODE_CATALOG_LIMIT`):** Controls the total character budget for `run_code`'s MCP description during `--serve-mcp` (default `6000`, valid range `0..1000000`, including the ~465-character base instructions/header; strict base-10 validation failing fast with `exit 2` and empty `stdout`; precedence `CLI > env > 6000`).
- **Pure lazy discovery mode (`--catalog-limit 0`):** Exposes the invariant static trio (`run_code`, `read_spill`, `list_tools`) at ~502 tokens total with zero upstream spawns during `tools/list`, keeping the schema immutable for LLM prompt caching and cutting schema tokens starting from ~9–10 upstream tools (`-93%` on a 120-tool catalog).
- **Dual-mode benchmark coverage (`bench/benchmark.mjs`):** Added `--catalog-limit 0` rows for both 120-tool (`-93%` schema tokens) and 20-tool (`-56%` schema tokens) catalogs alongside the default `6000` baseline.

### Fixed & Hardened

- **Deterministic catalog ordering:** `ensureCatalog()` in `src/mcp-server.mjs` now sorts entries with binary lexicographical comparison before rendering, preventing parallel upstream arrival order from busting prompt caches.
- **`clip(text, 0)` guard:** Fixed `clip()` in `src/mcp-server.mjs` to return `''` when `max <= 0` instead of slicing `str.slice(0, -1)`, and handled tiny non-zero `--catalog-limit` values cleanly without malformed partial headers.

### Docs

- Updated `README.md` and `docs/recipes.md` to clarify positioning relative to Claude Code `>= v2.1.323` experimental Code Mode (output trimming vs catalog collapse) and MCP Tool Search, added explicit *When NOT to use* and *Stability* statements, and refreshed benchmark tables.

## [0.7.2] - 2026-12-08

### Added

- **One-command skill onboarding (`--print-skill [default|pig]`):** Prints the packaged `SKILL.md` (or `skills/pig/SKILL.md`) verbatim to `stdout` and exits `0`, removing the need to clone the repository or hunt inside `node_modules` after a global install. Rejects unknown targets or extra positional arguments with `exit 2`.

### Improved

- **Clearer `--serve-mcp` handshake errors:** Updated `-32602` validation errors in `src/mcp-server.mjs` to reference `params._meta` explicitly (instead of bare `_meta`), making manual JSON-RPC debugging unambiguous without relaxing MCP `2026-07-28` spec checks.
- **README positioning & consistency:** Highlighted the CLI + cross-platform Windows/POSIX stdio bridge differentiators in the hero, documented `--print-skill` under *Agent Integration*, and synced the packed-size badge (`~55 kB`) and example envelope version (`0.7.2`).

## [0.7.1] - 2026-12-07

### Fixed

- **Missing `resolve` import in `src/run.mjs`:** Imported `resolve` from `node:path` so the `catch` fallback in `isDirectCliRun()` no longer throws a `ReferenceError` when `realpathSync()` fails, and added a unit regression test covering that path.
- **Spawn failure cleanup guard:** Added `!child.pid` checks in `bench/benchmark.mjs` (`stopChild`) and `examples/serve-mcp-demo.mjs` (`close`) so failed spawns (`ENOENT`/`EACCES`) cannot leave `child.once('close')` pending.

### Security & Governance

- Added [`SECURITY.md`](./SECURITY.md) with Private Vulnerability Reporting instructions, response timeline, and an explicit threat model summary (non-sandbox execution, prompt injection surface, and `--allow-tools` scope).

### Changed

- **CI coverage:** Added `npm run demo` to the cross-platform GitHub Actions test matrix (`ubuntu`, `macos`, `windows` × Node `20`, `22`, `24`).
- **Docs hygiene:** Updated `AGENTS.md` invariant 5 to reflect the `<tmpdir>` spill directory introduced in `0.6.0`, clarified `--always-spill` introduction in the `0.6.0` changelog note, trimmed internal harness references from the `README.md` hero, and documented the direct `node` fallback in `docs/recipes.md` for Windows paths containing spaces.

## [0.7.0] - 2026-12-07

### Added

- **Tool-bloat benchmark (`bench/benchmark.mjs`, `npm run bench`):** Added a wire-level JSON-RPC `tools/list` scenario measuring a 120-tool upstream MCP catalog (`120 tools · ~6,816 schema tok`) collapsed by `--serve-mcp` into `3 tools · ~1,887 schema tok` (`-72%` tool-schema tokens on every turn), plus `--markdown` output mode for reproducible README tables.
- **Self-contained `--serve-mcp` demo (`examples/serve-mcp-demo.mjs`, `npm run demo`):** Runs in < 1 s with zero external dependencies, demonstrating 80-tool catalog collapse into `run_code` + `read_spill` + `list_tools`, parallel 10x ~4 KB batching with `mapBounded` (`-98.5%` payload tokens), and lossless disk spill + `read_spill` pagination.
- **1-Minute Host Recipes (`docs/recipes.md` & `examples/upstreams.example.json`):** Copy-paste configurations for Cursor, Claude Desktop, Claude Code, Windsurf, and Codex CLI, with cross-platform Windows/POSIX notes and `--allow-tools` hardening tips.

### Changed

- **README Hero & Onboarding:** Promoted reproducible measured benchmark numbers (tool-schema bloat + payload/turn savings + honest 1-step baseline) and 1-minute MCP host setup to the top of `README.md`, refocused public narrative on the universal zero-dep MCP Code Mode bridge use case, and updated the example envelope version to `0.7.0`.
- **Skill docs synced with v0.6.0 spill behavior:** Removed stale `.agent/out/` references in `SKILL.md` and `skills/commandcode/SKILL.md` and updated the MCP server snippet to prefer global `mcp-code-mode`.

## [0.6.0] - 2026-12-07

### Breaking Changes

- **Spill-only-on-truncation across CLI and MCP:** `executeProgram()` now writes a spill file to disk only when output exceeds `CODEMODE_MAX_OUTPUT_CHARS` (`truncated === true`) or when the new `--always-spill` flag (`alwaysSpill: true`, added in `0.6.0`) is passed. Normal small outputs no longer create files on disk or emit `; full output: ...` on stderr.
  - **Migration:** pass `--always-spill` if a follow-up `spill.read()` script expects small outputs to be persisted.
- **Default `CODEMODE_OUT_DIR` moved out of CWD:** when `CODEMODE_OUT_DIR` is unset or empty, spills now go to `<realpath(os.tmpdir())>/mcp-code-mode[-<uid>]/<sha256(canonicalCwd).slice(0,12)>` instead of `.agent/out/` in the current working directory. Running `mcp-code-mode` inside a Git repository no longer dirties `git status`.

### Security

- Managed temp spill directories (`<tmpdir>/mcp-code-mode-<uid>/<cwdHash>`) are created with `0o700`, verified via `lstatSync` (rejecting symlinks and foreign UIDs on POSIX), and isolated per canonical CWD to prevent `/tmp` squatting, symlink traversal, and cross-project spill leakage.
- `resolveSpillTarget` canonicalizes both `outDir` and target with `realpathSync.native` (handling macOS `/var -> /private/var` and Windows 8.3 short paths) and fails cleanly without creating `outDir` when no spill exists.
- Operational spill write failures (`EROFS`, `ENOSPC`, `EACCES`) on truncated runs degrade gracefully (preserving the truncated output and reporting `spill-failed` in stderr) instead of discarding program results.
- GitHub Actions workflows (`ci.yml`, `publish.yml`) updated to Node 24-compatible `actions/checkout` (`v7.0.1`) and `actions/setup-node` (`v7.2.0`) pinned by 40-char commit SHA.

### Changed

- `--no-default-plugins` now emits a single deprecation warning to stderr pointing to `--plugins=` (scheduled for removal in `1.0.0`).
- Added `@deprecated` JSDoc notice to `export const tools` in `src/tools.mjs` (scheduled for removal in `1.0.0`).

## [0.5.0] - 2026-12-07

### Breaking Changes

- **Built-in CLI plugins (`gh`, `engram`) are now opt-in across all modes (default `[]`).**
  Previously, CLI modes loaded `gh` and `engram` by default unless `--no-default-plugins` was passed,
  while `--serve-mcp` defaulted to `[]`. Every mode now uses the same deterministic precedence:
  explicit CLI flag (`--plugins` / `--no-default-plugins`) > `CODEMODE_PLUGINS` > `[]`.
  - **Migration:** pass `--plugins gh,engram` or export `CODEMODE_PLUGINS=gh,engram` wherever you
    rely on `tools.gh.*` or `tools.engram.*`.
  - `--no-default-plugins` is kept in `0.5.0` as a deprecated silent alias for `--plugins=`
    (still overrides `CODEMODE_PLUGINS`) and will be removed in a future release.

### Changed

- `parsePluginList` now trims, filters empty segments, and deduplicates plugin names in both
  `--plugins` and `CODEMODE_PLUGINS` (prevents `""`, `",,"`, or Windows `cmd.exe` trailing spaces
  from failing plugin resolution).
- Passing `--plugins=` (or `--plugins ""` on POSIX) explicitly overrides an inherited `CODEMODE_PLUGINS` value;
  passing `--plugins` without a value (at EOF or followed by another `--flag`) now exits with code `2`.
- `createRegistry()` now also defaults to `plugins = []` and deduplicates repeated plugin names so the catalog never emits duplicate entries (the convenience `tools` export retains `gh` and `engram`).
- Added `.gitattributes` enforcing `eol=lf` on `*.mjs` so packages built or checked out on Windows
  never emit CRLF shebangs (`#!/usr/bin/env node\r`) that break Linux/macOS.
- Hardened `.github/workflows/publish.yml` for npm Trusted Publishing (OIDC + `--provenance`):
  removed the legacy `registry-url` `.npmrc` token stub and ensured `npm >= 11.5.1` before publishing.

## [0.4.1] - 2026-12-06

### Fixed

- **A `notifications/cancelled` could arrive before its target request registered its `AbortController`.**
  `readline` emits every buffered line of one stdin chunk in the same tick, and `dispatch` reached the
  `tools/call` branch only after `await rejectEra(...)` — an `async` function with no `await` inside — so a
  cold server that received request + cancellation together saw an empty `inflight` map and ran the whole
  program anyway. `rejectEra` is now synchronous (registration happens before yielding) and `cancelledEarly`
  (bounded to 256 ids) remembers cancellations for ids that have not registered yet.
- **CI `pack-smoke` could never pass:** the job grepped `'"name": "run_code"'` against the server's compact
  JSON, which has no space after the colon. The greps now tolerate whitespace (`"name"\s*:\s*"run_code"`).
- **`read_spill` rejected the path it had just handed out on macOS.** `resolveSpillTarget` realpath'd
  `CODEMODE_OUT_DIR` and compared the resolved target against a lexical path built from an envelope that
  carries the directory **as configured**. On macOS `os.tmpdir()` lives under `/var`, a symlink to
  `/private/var`, so every `read_spill({ path })` after a spill failed with
  `spill.read path must stay inside CODEMODE_OUT_DIR`. The lexical containment check now accepts the
  configured base and its realpath; the symlink-traversal guard still resolves and checks against the single
  real base, so no escape becomes reachable.

### Tests

- New deterministic regression test: one stdin chunk carrying a `run_code`, a queued `run_code` and the
  cancellation. It fails without the fix and passes with it.
- Regression test for the spill-path case above, using a symlinked/junctioned output prefix (skipped where
  directory symlinks are unavailable).

## [0.4.0] - 2026-12-06

### Added

- **`--serve-mcp`: dual-era MCP stdio server.** Exposes `run_code` and `read_spill` (plus `list_tools` when the
  embedded catalog exceeds the ~6 KB budget) so a host can batch any number of upstream calls in one turn.
  Serves modern `2026-07-28` requests carrying per-request `_meta` (`io.modelcontextprotocol/protocolVersion`,
  `clientCapabilities`, `clientInfo`) statelessly, and answers the legacy `initialize` handshake (echoing the
  requested version, else `2025-11-25`) for dual-era clients. `server/discover` advertises supported versions,
  capabilities, server info and short instructions; unsupported versions return `-32022` with
  `{ requested, supported }`; unknown tools/methods return `-32602`/`-32601` without crashing.
- **`listTools(filter)` and `callTool(name, args, opts)` inside `run_code`**: discovery and execution in the
  same call, so the embedded catalog is a hint instead of a hard limit.
- **`read_spill`** with `offset`/`maxChars` returning `{ text, totalChars, offset, truncated, nextOffset }`,
  path-contained to `CODEMODE_OUT_DIR`.
- **`--allow-tools <csv>`** (exact names or `prefix*`): filters `tools/list`, `listTools()` and the embedded
  catalog, and rejects denied calls through `tools.*`, `callTool()` and `tools.call()`.
- **`--timeout-ms`** hard timeout per `run_code` (default `120000`).
- Shared `src/executor.mjs` used by both front-ends: `executeProgram()` owns console/stdout/exit capture, the
  spill envelope and an optional `AbortSignal`/timeout.
- CI `pack-smoke` now drives `--serve-mcp` over the installed tarball (`server/discover` + `tools/list`), which
  catches files missing from the package.

### Changed

- **MCP client negotiation is now dual-era and spec-verified.** It probes `server/discover` first on stdio,
  caches the era per server process, accepts the version the server announces, and falls back to `initialize`
  on any non-modern error. `clientInfo.version` comes from `package.json` instead of a hardcoded string.
- `run_code` calls are serialized in a FIFO queue: one global stdout/console/exit patch per execution, no races
  across concurrent MCP calls, while `mapBounded` keeps parallelism inside a program. Queued calls can be
  cancelled before they start.
- Cancellation aborts only the affected `run_code` (per-request `AbortController`); shared upstream clients are
  never killed for a cancellation. A client that ignores cancellation and accumulates timeouts is recycled and
  its in-flight requests fail with an explicit error.
- `process.stdout.write` and `process.exit` are captured while a program runs, so a program cannot corrupt
  the JSON envelope or the MCP transport. In `--serve-mcp` the stdout writer is additionally diverted to
  stderr for the whole server lifetime, so late writes from timers or floating promises after a run cannot
  corrupt the JSON-RPC stream.
- **Renamed the package to `mcp-code-mode`** (was `agent-maxicodemode`) ahead of the first npm publish. The CLI
  binary, `bin` entry and MCP `serverInfo`/`clientInfo` names follow the package name; GitHub repository URLs
  are unchanged.

### Fixed

- `run_code` output in `--serve-mcp` is now bounded to `CODEMODE_MAX_OUTPUT_CHARS`: when the envelope spills,
  the host receives a compact, valid-JSON envelope with `truncated`, `totalChars` and `spill.path` instead of
  the full payload. `read_spill` still pages the complete envelope.
- A `run_code` timeout now aborts in-flight upstream calls: the timeout fires the same `AbortController` the
  scoped tools receive, and per-call signals (e.g. `mapBounded`) are composed instead of shadowing it, so
  upstreams get `notifications/cancelled` instead of being left running.
- Removed an unused helper from `src/run.mjs`.
- In `--serve-mcp`, writes that outlive a `run_code` (fired timers, floating promises, an aborted program)
  are diverted to stderr instead of the JSON-RPC stdout, so a stray `console.log`/`process.stdout.write` can
  no longer corrupt the transport.
- `read_spill` resolves symlinks with `realpath`, rejects non-regular files (FIFO/device/directory) via
  `lstat`, and reads the file in bounded chunks instead of loading it whole, so a large spill cannot OOM the
  server; paging also no longer splits surrogate pairs at page boundaries.
- `--allow-tools ""` (or any explicit empty list) now denies every tool instead of silently allowing all;
  only an absent flag disables the filter.

### Security

- `--serve-mcp` is the only opt-in. No consent theatre flag is added; `--allow-tools` is documented as the only
  enforceable control.
- `gh`/`engram` plugins stay disabled by default in server mode.
- README documents the prompt-injection threat model and warns against declaring the same upstreams twice
  (host + wrapper).

## [0.3.3] - 2026-12-06

### Added

- `--version` / `-v` and `--help` / `-h`: both print to stdout and exit `0`.
- Every envelope now carries `version`. When stdout had to be truncated it also carries
  `spill.path`, so an agent can filter the full file on the next turn without parsing stderr.
  Keeping the path out of non-truncated envelopes avoids paying ~30 tokens per call for a path the
  caller does not need (visible in `bench/benchmark.mjs`).
- Tests for the CLI meta flags, usage errors, envelope fields, and module-syntax detection.
- Benchmark scenario with synthetic ~4 KB payloads (10.3k payload tokens across 10 direct calls
  vs ~102 in one turn) and a reproducible Node/platform/date header. The tiny-payload scenario now
  states that it saves turns, not tokens.
- `CHANGELOG.md`, a `prepublishOnly` test gate, and a publish workflow that uses npm provenance.
- CI installs the packed tarball into a clean prefix and runs the installed binary.

### Changed

- Unknown `--flags` are usage errors with exit `2`. They are no longer imported as program paths,
  which used to fail with exit `1` and leave a `--version-*.json` spill behind.
- Snippet vs. module detection now comes from the parser: `new AsyncFunction` is tried first and
  the `data:` module path is used only for real module syntax. Export-like text inside strings no
  longer misroutes a snippet.
- CI matrix adds Node 24 on Linux, macOS and Windows.
- README: reframed around who the tool is for (shell-only harnesses without native Code Mode),
  added explicit limitations and security model, a harness-fit table, an FAQ ("why not `node -e`?"),
  the real Install section, and refreshed flags/exit-code docs.

## [0.3.2] - 2026-12-06

### Added

- Contributor `AGENTS.md` with the repository's architectural invariants.
- PiG variant of the skill (`skills/pig/SKILL.md`) and `docs/pig.md` mapping PiG's native
  `codemode` tool against this runner.

### Changed

- README: package size wording and release metadata.

## [0.3.1] - 2026-12-06

### Added

- Credits for the Code Mode lineage, Engram and gentle-ai.

### Fixed

- CI: list test files explicitly so Windows + Node 20 pass.

## [0.3.0] - 2026-12-06

### Added

- `spill.read()` for follow-up filtering without re-running tools.
- Reproducible benchmark and a Linux/macOS/Windows CI matrix.
- Zero-dependency stdio MCP client (`--mcp` / `--mcp-config`) with `.cmd`/`.bat` support,
  bidirectional ping, buffer caps and process-tree teardown on Windows.
- Package metadata and hardened `mapBounded` concurrency/abort handling.

## [0.2.0] - 2026-12-06

### Added

- Inline (`-e` / `--code`) and stdin (`-` / `--stdin`) execution.
- Declarative CLI manifests (`--manifest`) and progressive tool discovery (`--list-tools`).

## [0.1.0] - 2026-12-06

### Added

- Initial release: zero-dependency local Code Mode runner with bounded stdout, lossless disk spill
  and an honest non-sandbox security model.
