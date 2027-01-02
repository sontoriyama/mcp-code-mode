# One-Line CLI Recipes

Six positional subcommands cover daily CLI jobs without writing a program: `test`, `build`,
`gh-prs`, `gh-ci`, `mcp-batch`, and `wrap`. Each one prints a small JSON summary on stdout
(for `wrap`, only when the output exceeds `--threshold`), writes the
complete (redacted) output to the spill directory, and honours `--audit-log`, `--spill-dir`,
and `--redact` / `--redact-pattern` exactly like a normal program run. Every recipe has its own
`--help` and accepts `--max-items <n>` to bound the printed list.

> Looking for `--serve-mcp` host setup configurations (Cursor, Claude Desktop, Claude Code,
> Windsurf, Codex CLI, Antigravity)? See [`docs/recipes.md`](./recipes.md).

> **PowerShell caveat:** npm's `mcp-code-mode.ps1` shim consumes a bare `--` separator before
> forwarding arguments (so `mcp-code-mode wrap --diff -- node x.mjs` fails with "takes its command
> after '--'"). Quote the separator (`'--'`), invoke via `cmd /c mcp-code-mode ...`, or run
> `node src/run.mjs ...` directly. `cmd.exe` (`.cmd` shim) is unaffected.

## `test -- <cmd>`

Runs a test command and prints only the failures, the counts, and the spill path. The exit code of
the command is preserved. When the command is `node --test`, `go test -json`, `pytest` (including
`--junitxml`), or `cargo test`, the summary also reports `runner`, native `passed`/`failed`/`total`
counts, and `failingTests` entries with `file`, `line`, and redacted `message`. `failingTests` is
bounded by count (12 entries) and hard-capped at 4096 UTF-8 bytes of serialized JSON, measured as
`JSON.stringify(payload.failingTests)` — brackets, commas and field keys included, so the cap is on
the emitted array itself. Entries are kept in order: one that would overflow gets its `message`
trimmed with an ellipsis (never inside a surrogate pair), and entries that no longer fit are dropped
and counted in `omittedFailingTests`; if not even the first entry's skeleton fits, `failingTests` is
`[]` and the whole count lands in `omittedFailingTests`. The spill always keeps the full output. The
`test` payload carries no `savings` field, so the cap is independent of `wrap` telemetry. Unrecognized
commands keep the existing envelope (`counts`, `failures`, `omitted`, `spill`).

Pass `--rerun-failed` (`mcp-code-mode test --rerun-failed -- <cmd>` or `mcp-code-mode test -- --rerun-failed`)
to re-run only the failures recorded by the previous run for the same `cwd` and command. Supported
runners receive safe, shell-free filter arguments (`--test-name-pattern`, `-run`, `-k`, or cargo
test names); unrecognized commands fall back to re-running the full command and mark
`fallbackFullCommand: true`. History is stored redacted under `<spillDir>/history/` (`0700`/`0600`)
and skipped when `--no-spill` is set.

```bash
mcp-code-mode test -- npm test
mcp-code-mode test --rerun-failed -- node --test test/a.test.mjs
mcp-code-mode test --max-items 5 -- go test ./...
```

```json
{"ok":false,"recipe":"test","command":"npm test","exitCode":1,
 "counts":{"lines":6,"failures":1,"passed":2,"failed":1,"total":3},
 "failures":["not ok 2 - adds"],"omitted":0,
 "spill":{"path":".../save-test-2026-12-26T03-05-27-509Z-9840-5156a721.json","bytes":61}}
```

The rest of the output stays in the spill file: `spill.grep({ pattern: 'Error', path })` finds any
line later without re-running the suite.

## `build -- <cmd>`

Runs a build and keeps only the error and warning lines, plus the counts and the spill path.

```bash
mcp-code-mode build -- npm run build
```

## `gh-prs [repo]`

Lists open pull requests with number, title, checks, review decision, and last activity. The
repository defaults to the current directory.

```bash
mcp-code-mode gh-prs meta/astryx
```

Measured on the 60-row fixture in `test/round6-recetas.test.mjs`: 13,336 bytes of raw
`gh pr list --json` down to 833 bytes of summary with `--max-items 5` (352 bytes with the default
2-row preview used by the test); the full listing stays in the spill.

## `gh-ci [repo]`

Lists the most recent workflow runs with their status, plus the failed job names of every failing
run.

```bash
mcp-code-mode gh-ci meta/astryx
```

## `mcp-batch <server> <tool> <args.jsonl>`

Calls one MCP tool once per JSON line of `args.jsonl` (four calls in flight at a time) and prints
ok/error counts, a bounded preview, and the spill path holding every response. Input files are
opened with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` on POSIX and validated with `fstatSync(fd).isFile()`
to reject symlinks, FIFOs, and devices without blocking (on Windows, where `openSync` lacks atomic
`O_NOFOLLOW`, `lstatSync` + post-open `fstatSync(fd).isFile()` narrows the window). Each completed
chunk is serialized, redacted, truncated (`RECIPE_MAX_RESULT_CHARS`), and streamed straight to the
private `0600` spill file without retaining all raw responses in memory, while enforcing
`RECIPE_MAX_SPILL_CHARS` and keeping the spill valid JSON.

```bash
cat > queries.jsonl <<'JSON'
{"query":"mcp code mode"}
{"query":"spill grep"}
JSON
mcp-code-mode mcp-batch engram search queries.jsonl --mcp-config .mcp.json
```

Exit code is `0` only when every call succeeded.

## `wrap -- <cmd>`

Runs any command and passes stdout/stderr through directly when combined output is at or below
`--threshold` (default `8192` bytes), redacting secrets unless `--redact=off` is passed (pass
`--redact=off` when byte-for-byte identity is required; passthrough then writes the original
captured bytes, including non-UTF-8 output). Above the threshold, writes the captured redacted
output to the spill file and prints a compact JSON summary with `head`, `tail`, line count, matching
lines for `--grep` (case-insensitive, default `error|fail|warn|\bnot ok\b`), and the spill path.
Passthrough rejects `JSON.parse` by design: pass `--format json` to emit it
as one JSON envelope `{ ok, envelope: "passthrough", passthrough: true, recipe: "wrap", command, exitCode, bytes, stdoutBytes, stderrBytes, stdout, stderr }`
with the wrapped exit code preserved and nothing written raw to our stdout/stderr (the wrapper is
emitted only when the JSON-escaped envelope still fits `--threshold`, otherwise the bounded summary
plus spill is used; `bytes = stdoutBytes + stderrBytes` are the raw captured byte counts,
`stdout`/`stderr` are redacted UTF-8 strings, `redacted: <n>` appears when secrets were scrubbed,
`lossyUtf8: true` marks non-UTF-8 raw streams and no `savings` is added). Every JSON
payload (this summary, `test`, `build`, `gh-prs`, `gh-ci`, `mcp-batch`) also carries `envelope: "json"`
right after `ok`.
When the JSON payload avoids bytes compared with the captured output it also carries the additive
`savings: { rawBytes, sentBytes, avoided }` field (`rawBytes` = captured raw output bytes for `wrap`, including `--diff`, `sentBytes` =
emitted JSON byte length, `avoided = rawBytes - sentBytes`), omitted when `avoided <= 0` and in
passthrough mode (see `docs/recipes.md`).
Before clipping, the summary is normalized by `src/wrap-normalize.mjs`: ANSI SGR/OSC sequences
are stripped, carriage-return progress bars collapse to their final state, consecutive
identical lines are deduplicated with an explicit `×N` counter, and repetitive vendor stack
frames (`node_modules`, `site-packages`, `dist-packages`) are folded while keeping the root
error line, application frames and the first vendor frame of each run. The spill keeps the
full redacted raw output, so `spill.grep` still matches every original line; normalization
never changes the exit code or the `--diff` history (failing items are compared after
normalization, so a duplicated failure line still counts once).
Use `--head <n>` (default `10`, max `200`), `--tail <n>` (default `10`, max `200`), and
`--max-line-chars <n>` (default `300`, max `4000`) to tune the summary budget per call. The
command's exit code is preserved in both cases.

Spill limits: each stream is captured up to 8 MiB (`RECIPE_MAX_OUTPUT_BYTES`), so when a stream is
capped the spill holds only the captured part and the summary sets `outputTruncated: true`. The
spill writer refuses payloads over 8 MiB (`CODEMODE_SPILL_SAVE_MAX_BYTES`): two streams that each
fit the capture cap can combine over that limit, in which case the spill write fails, `spill.path`
is `null` and the payload carries `spillDegraded: true` (the command still exits with its own code).
With `--timeout-ms`, a child that ignores `SIGTERM` is force-killed after a 2 s grace period
(`ABORT_KILL_GRACE_MS`) so the deadline bounds the whole shutdown.

Pass `--diff` to compare the redacted matching lines against the last `--diff` run for the same
`cwd` and command, or the initial qualifying plain-wrap baseline when no `--diff` run exists yet
(saved under `<spillDir>/history/` with private permissions, skipped when `--no-spill` is set; a
plain wrap above the threshold seeds a baseline only when no history exists yet, never overwriting
the streaks/flaky history that `--diff` runs always update, so one plain wrap is enough to seed
the next comparison). The diff payload
classifies entries as `new`, `fixed`, `stillFailing` (with consecutive run count), `notRun`, and
`flaky` (oscillating across recent runs), and bounds every list to `--max-items` (reporting the
omitted counts under `diff.omitted`). With `--diff` the payload is always JSON, even when output is
at or below the threshold. When there is no previous run to compare against, the payload carries
`baseline: true` with `hasPrevious: false`, the snapshot in `baselineFailing`, and empty `new`/
`fixed`/`stillFailing`/`notRun`/`flaky` lists instead of calling every failure `new`. When nothing
changed and the exit code matches, `identical: true` and a
single-line summary (`identical to previous run: same N failures`, or `identical to previous run: no failures`
for clean runs) are returned.

```bash
# Small output -> direct passthrough (no JSON wrapper, no spill file; secrets redacted unless --redact=off)
mcp-code-mode wrap -- git status -sb

# Large output -> JSON summary + spill path
mcp-code-mode wrap -- npm test
mcp-code-mode wrap --diff -- node check.mjs
mcp-code-mode wrap --threshold 4096 --head 3 --tail 3 --max-line-chars 160 --grep "timeout|retry" -- node script.mjs
```

```json
{"ok":true,"recipe":"wrap","command":"node script.mjs","exitCode":0,
 "thresholdBytes":8192,"bytes":12480,"counts":{"lines":200,"matches":2},
 "head":["..."],"tail":["..."],
 "matches":["ERROR: something broke at step 80","WARN: deprecated flag at step 120"],
 "omittedMatches":0,
 "spill":{"path":".../save-wrap-2026-12-26T05-20-00-000Z-1234-abcd1234.json","bytes":12480}}
```

Follow up on any line in the saved file without re-running the command:

```bash
mcp-code-mode -e "return spill.grep({ path: args.path, pattern: 'NEEDLE_MIDDLE_42' });" '{"path":"<spill.path>"}'

## Rank spilled lines with `spill.search` (BM25)

`spill.grep` returns regex matches in file order; `spill.search` ranks spill lines by BM25
relevance (pure JavaScript, 0 dependencies, deterministic, zero network, nothing persisted).
The stable JSON schema is `{ matches: [{ index, score, text, offset }], total, query }`.

```bash
# CLI (--json prints the schema above; omit --json for the ranked human summary)
mcp-code-mode spill.search "connection retry timeout handshake" --limit 3 --json --spill-dir <dir>
# Pick a specific spill file instead of the latest one
mcp-code-mode spill.search "connection retry timeout handshake" --name <spill-file.json> --json
# Inside run_code (also available under --sandbox quickjs)
mcp-code-mode -e "return spill.search('connection retry timeout', { path: args.path, limit: 3 });" '{"path":"<spill.path>"}'
```

Real output on a 62 KB spill (6 relevant lines planted among 900 noise lines):

```json
{"matches":[{"index":0,"score":8.1731,"text":"build: test/codemode.test.mjs:1204 flaky: connection handshake retry timeout reproduced when the socket closes mid-handshake\"}","offset":62325},{"index":1,"score":8.0783,"text":"build: src/mcp-client.mjs:590 timeout: the connection retry loop stops after 3 attempts; each handshake retry reopens the socket with a fresh connection and logs the timeout","offset":61684},{"index":2,"score":7.9381,"text":"gh-ci: src/mcp-client.mjs:733 connection pool: handshake timeout triggers one reconnect; retry succeeds only when the socket handshake finishes before the timeout","offset":62031}],"total":426,"query":"connection retry timeout handshake"}
```

Compare before claiming a saving: `npm run bench:search` prints top-5 relevance and context
tokens for `spill.grep` vs `spill.search` (grep 0/5 relevant top-5 hits, ~361 tokens; search
5/5, ~273 tokens on the fixture spill).

## Digest one file with `digest <file>`

`digest` answers "what is in this file?" in one command instead of four search round trips: exported
symbols, top-level signatures, approximate cyclomatic complexity and the line ranges worth reading,
all inside one JSON envelope (`ok`, `envelope: "json"`, `file`, `language`, `bytes`, `lines`,
`exports`, `signatures`, `complexity`, `blocks`, `digestBytes`, `omitted`).

```bash
mcp-code-mode digest src/recipes.mjs
```

Schema:

- `exports`: public symbols `{ name, kind, line }` (`function|class|const|let|var|type|interface|enum|struct|trait|reexport`).
- `signatures`: top-level function declarations `{ name, line, signature, complexity, exported }`; `complexity` is `1 + decision points` counted over the masked body, with exactly these tokens per language: javascript `if`, `for`, `while`, `case`, `catch`, `&&`, `||`, `??`, ternary `?` (not `?.`, `??`, `?[`); python `if`, `elif`, `for`, `while`, `except`, `and`, `or`; go `if`, `for`, `case`, `select`, `&&`, `||`; rust `if`, `while`, `for`, `match`, `&&`, `||`, `=>` (match arms).
- `complexity`: `{ total, max }` over the signatures actually emitted (recomputed whenever the count bound or the byte cap drops entries, so it always reconciles with `signatures`).
- `blocks`: line ranges worth reading — up to 20 `TODO`/`FIXME`/`HACK`/`XXX` markers first (kind `marker`), then the 12 highest-ranked top-level declarations (by complexity, then span size, then line), each `{ name, kind, line, endLine }`; the byte cap trims from the end of the list.
- `omitted`: entries left out by the bounds and the byte cap (`{ exports, signatures, blocks, markers }`, with markers counted apart from declarations so each category stays traceable). For every category `emitted + omitted` equals the file total exactly once; `blocks` and `signatures` are independent lists, so the cap may keep a block line range whose signature entry was dropped.
- **Synchronous by design:** the read is a single bounded `openSync`/`fstatSync`/`readSync`/`closeSync` sequence of at most 2 MiB per CLI invocation (the `fd` is closed in `finally`); import `buildDigest` instead if you need a pure function inside a long-lived process.
- **Linear scan:** each declaration's brace match stops at its own closing `}`, so every line is visited a constant number of times (no rescan of the rest of the file per declaration). Measured: a 2.00 MiB file with 14,574 top-level functions digests in ~357 ms end to end including Node startup, `truncated: true`, `digestBytes: 4021`.

Contract details:

- **Hard 4096-byte cap** (`DIGEST_DEFAULT_MAX_BYTES`), measured on the serialized JSON of the whole payload (`digestBytes` is that exact number). Entries keep file order and are dropped from the lowest-priority list first — `blocks`, then `signatures`, then `exports` — and every dropped entry increments `omitted`. There is no `--budget` flag: the cap is the promise.
- **Line scanner, not a parser.** Comments and string/char literals are masked to spaces first (offsets and newlines preserved), so decision keywords inside them never inflate a complexity number and a declaration that only exists inside a comment or docstring is never reported; rust raw strings (`r#"..."#`, any number of `#`) are recognised, and JavaScript template literal interpolations (`${...}`) count as string content, so the numbers stay approximate and only top-level declarations (column 0; python indent 0) are reported.
- **Languages:** `javascript` (`.js/.mjs/.cjs/.jsx/.ts/.tsx/.mts/.cts`), `python` (`.py`), `go` (`.go`), `rust` (`.rs`); any other file degrades to `language: "text"` with empty `exports`/`signatures` and only marker blocks.
- **Bounded read:** only regular files are accepted; files larger than 2 MiB are read up to that limit and marked `truncated: true` (`bytes` still reports the full file size), and a cut that lands inside a multi-byte UTF-8 character steps back to the previous boundary so the text never gains a replacement character.
- **Redaction:** extracted `exports` names, `signatures` names/text, `blocks` names and comment `markers` honor `--redact` (default on), `--redact=off` and `--redact-pattern` without rewriting `file`; `digestBytes` is computed after redaction and stays within 4096 serialized bytes.
- **Errors:** `file` is always emitted exactly as given (never trimmed or shortened); a budget that cannot hold the real path fails. A missing argument, extra positionals, an unreadable file (`[codemode] digest: cannot read <file>: ENOENT` — the path is used verbatim, never trimmed), a directory/FIFO/device (`... : ENOTFILE`; the file is opened with `O_NONBLOCK`, so a POSIX FIFO is rejected instead of blocking the open), or flags belonging to other commands exit `2` with nothing on stdout. `--json` (stdout is always one JSON envelope) and `--no-telemetry` are accepted as explicit no-ops. A programmatic `maxBytes` too small for the payload skeleton surfaces as a `RangeError`, never as an ENOENT-style read error.

Real output on a 21-line module (path shortened):

```json
{"ok":true,"envelope":"json","file":"sample.mjs","language":"javascript","bytes":296,"lines":21,"exports":[{"name":"alpha","kind":"function","line":2},{"name":"Gamma","kind":"class","line":15},{"name":"BETA","kind":"const","line":21}],"signatures":[{"name":"alpha","line":2,"signature":"export function alpha(x, y)","complexity":3,"exported":true},{"name":"helper","line":11,"signature":"function helper(value)","complexity":2,"exported":false}],"complexity":{"total":5,"max":3},"blocks":[{"name":"alpha","kind":"function","line":2,"endLine":9},{"name":"helper","kind":"function","line":11,"endLine":13},{"name":"Gamma","kind":"class","line":15,"endLine":19},{"name":"BETA","kind":"const","line":21,"endLine":21}],"digestBytes":855,"omitted":{"exports":0,"signatures":0,"blocks":0,"markers":0}}
```

## Warm server with the local daemon (`daemon` / `--daemon`)

Each CLI invocation still starts a short-lived Node client process and imports the CLI (`src/cli.mjs` -> `src/run.mjs`) before forwarding; `daemon` reuses one warm server process and loaded module graph while keeping the same invocation, output and exit code. Opt-in and additive: without `daemon` and without `--daemon`, nothing spawns and no socket is read.

```bash
mcp-code-mode daemon start                       # detached server; returns once the socket accepts
mcp-code-mode daemon status [--json]             # { ok, pid, startedAt, version, socket, jobs, queue, lastActivityAt, idleMs }
mcp-code-mode --daemon digest src/recipes.mjs    # same stdout, stderr and exit code as the direct run
mcp-code-mode daemon stop                        # graceful shutdown, verifies the daemon stopped
```

- **Transport:** a `node:net` server (zero dependencies, never TCP) on a Unix domain socket file
  (POSIX) or a named pipe `\\.\pipe\mcp-code-mode-daemon-<hex>` (Windows). Path precedence:
  `--daemon-socket <path>` > `CODEMODE_DAEMON_SOCKET` >
  `<tmpdir>/mcp-code-mode-daemon-<uid|user>/daemon.sock` (Windows derives the pipe from the hash of
  that same path).
- **Protocol:** one connection = one request + one response, NDJSON. Request
  `{ "v": 1, "token": "<hex>", "method": "run|status|shutdown", "argv": [...], "cwd": "...", "env": {...} }`
  capped at 1 MiB; over the cap or invalid JSON answers `{ ok: false, code: "DAEMON_BAD_REQUEST" }`
  without running anything. The request `env` object is capped at 128 KiB (`DAEMON_MAX_ENV_BYTES`)
  and over that also answers `DAEMON_BAD_REQUEST` with nothing queued. A connection that never
  finishes its request line is destroyed after 30 s (`DAEMON_CONNECTION_TIMEOUT_MS`) without running
  a job. Response `{ ok: true, exitCode, stdout, stdoutEncoding, stderr, stderrEncoding, stdoutTruncated, stderrTruncated }`
  with each stream capped at 4 MiB, or `{ ok: false, code, error }`. Streams declare explicit
  encoding (`"utf8"` only on exact lossless UTF-8 round-trip, otherwise `"base64"` so raw binary
  bytes and split multibyte writes are preserved byte-for-byte). Client timeouts separate connection
  establishment (`5 s`) from wall-clock job wait (default `max(180 s, timeoutMs + 60 s)`, or
  `max(300 s, timeoutMs + 60 s)` for `test`/`build`; override via
  `CODEMODE_DAEMON_REQUEST_TIMEOUT_MS`). Error codes:
  `DAEMON_UNAUTHORIZED`, `DAEMON_BAD_REQUEST`, `DAEMON_BUSY`, `DAEMON_FORWARD_REJECTED`, `DAEMON_NOT_RUNNING`.
- **Security:** socket directory `0700` (a symlink, a non-directory or a group/world-accessible
  directory is refused before listening), socket `0600` on POSIX, and a 32-byte random token in a
  per-endpoint `daemon-<hash>.token` (`0600`, where `<hash>` is the first 16 hex chars of SHA-256
  over the normalized resolved socket path or lowercased Windows pipe name) beside it; every request
  must present the token, compared in constant time (`DAEMON_UNAUTHORIZED` otherwise, nothing runs).
  Startup is serialized with an `O_EXCL` per-endpoint `${tokenFile}.lock` (dead-PID and 15 s TTL
  recovery) and re-probes the socket after acquiring the lock before unlinking stale entries. The
  daemon itself never writes `env`, `argv` or job output to disk. On Windows, after writing the
  token file, the daemon restricts its DACL to the current user via `icacls` (no shell,
  locale-independent SID via `whoami`, failing closed with `DAEMON_BAD_PATH` on error). That token
  file DACL does **not** by itself protect pre-existing permissive directories or named pipes. On
  Windows an explicit filesystem `--daemon-socket <path>` maps to a pipe name derived from that
  path and the token file lives next to the requested path (`<dirname(path)>/daemon-<hash>.token`);
  with no path given the token lives in `<tmpdir>/mcp-code-mode-daemon-<user>/`.
- **Lifecycle:** `start` pre-checks non-pipe paths before spawning (refusing non-sockets untouched
  with exit `2`), spawns a `detached` child and waits for the socket; an already running daemon
  exits `2`, a stale socket (left by a killed daemon) is unlinked and replaced under the startup
  lock. If token creation fails, the listener is closed and only the newly created socket is
  removed (leaving any rejected/symlink token entry untouched). `stop` asks for an orderly
  shutdown and performs a final liveness probe after the 5 s wait (returning exit `1` on timeout;
  nothing running exits `1`). `status` exits `1` when no daemon answers (with `--json`, an
  `ok: false` envelope). Idle exit after `--daemon-idle-ms` (default `300000`, `0` disables; the
  timer resets on every job) removes the socket and the token.
- **Concurrency:** one job at a time, FIFO queue of up to 16 waiting connections (beyond that,
  immediate `DAEMON_BUSY`), because the program executor swaps `process.stdout.write` and
  `process.exit` while a job runs.
- **Forwarding (`--daemon <args...>`):** the whole invocation (`argv`, `cwd`, `env`) runs the same
  `runCliMain` in the daemon, so stdout, stderr and exit code are byte-identical to the direct call
  for forwardable modes. Both client and server enforce forwarding restrictions before queueing:
  `daemon` (nested), `--serve-mcp`, `--http`, `hook-eval`, `print-hook`, `install-skill`, `init`,
  `setup`, `migrate`, stdin program modes (`-` / `--stdin`), and `--plugin-dir` /
  `CODEMODE_PLUGIN_DIR` / `MCP_CODE_MODE_PLUGIN_DIRS` are refused with `DAEMON_FORWARD_REJECTED`
  (exit `2`). Note: if `MCP_CODE_MODE_PLUGIN_DIRS` (or `CODEMODE_PLUGIN_DIR`) is set in your global
  user or shell environment, `--daemon` fails closed with `DAEMON_FORWARD_REJECTED` until unset for
  that invocation (e.g. `MCP_CODE_MODE_PLUGIN_DIRS=`) or run without `--daemon`. Option values consumed by flags (e.g. `wrap --grep '--daemon'` or
  `--daemon wrap --grep '--http'`) are never mistaken for forwarding or forbidden flags. It never
  auto-starts a daemon: with none listening, `--daemon` exits `2` naming `mcp-code-mode daemon start`.
- **Residual limitation:** a forwarded job runs inside the daemon process, not in a fresh one, so a
  job that leaves pending timers, handles or open sockets behind can still affect later jobs. Between
  jobs the daemon restores `env`, `argv`, `cwd`, `stdout`/`stderr` writers, `process.exit`, the umask
  and removes event listeners added by the job, and jobs are serialized one at a time (FIFO), so
  nothing else leaks by design — but the process stays shared. A forwarded job that swallows every
  exception could also swallow the `process.exit` signal the daemon uses to end the job, so jobs must
  not catch-and-ignore everything nor leave pending timers or handles behind.
- **Exit codes:**

  | Invocation | No daemon listening | Daemon already running |
  | --- | --- | --- |
  | `daemon status` | exit `1`, `[codemode] daemon is not running` (`--json`: `ok: false` envelope on stdout) | exit `0`, status JSON |
  | `daemon stop` | exit `1`, `[codemode] daemon is not running` | exit `0` |
  | `daemon start` | exit `0`, spawns the daemon | exit `2`, `[codemode] daemon already running at <socket>` |
  | `daemon serve` | exit `0` (runs in the foreground) | exit `2`, `[codemode] daemon already running at <socket>` |
  | `--daemon <args...>` | exit `2` naming `mcp-code-mode daemon start` | exit `0` or the forwarded job's own exit code |
  | usage errors (e.g. `--daemon-idle-ms` / `--daemon-socket` without a value) | exit `2` | exit `2` |

  Usage errors print a `[codemode] ...` line on stderr and nothing on stdout.

## Guardrails shared by every recipe

- **No shell:** the command is spawned with `shell: false` and the argument vector is passed verbatim, so nothing is interpolated by a shell.
- **Signals never look like a pass:** when the command is terminated by a signal (`code === null`), the recipe reports `exitCode: 1` (and `signal` when the platform names it), never `ok: true`.
- **Bounded capture:** each stream is capped at 8 MiB (`RECIPE_MAX_OUTPUT_BYTES`); past that the streams are destroyed, the child process tree is killed (`SIGTERM` with POSIX `SIGKILL` escalation after `ABORT_KILL_GRACE_MS`, or `taskkill /T /F` on Windows), and the payload resolves with `outputTruncated: true` (the canonical truncation field in recipe JSON) and a non-zero exit code.
- **Bounded batch:** `mcp-batch` accepts at most 500 JSON lines (`RECIPE_MAX_BATCH_LINES`) and 2 MiB of JSONL (`RECIPE_MAX_BATCH_BYTES`, checked before the file is read); responses are streamed incrementally to disk with per-entry (`RECIPE_MAX_RESULT_CHARS`) and total (`RECIPE_MAX_SPILL_CHARS`) caps while keeping the spill valid JSON. An invalid JSON line is reported as that line's error instead of aborting the batch, and circular/BigInt tool results go through the shared serializer.
- **Host interruption is forwarded:** `SIGINT`/`SIGTERM` received by the CLI are forwarded to the child, so no orphan process keeps descriptors open. After an abort, a child that traps `SIGTERM` is escalated to `SIGKILL` after a 2 s grace period on POSIX (`taskkill /F` already forces it on Windows).
- **Spill failures are visible:** when the spill file cannot be written the payload carries `spillDegraded: true` and stderr explains why; the summary is still printed and the command exit code still wins.
- **Redaction before disk:** the summary excerpts and the spill text are both scrubbed by `redactText` over the complete combined output before anything is written or split into lines, so a secret in a failing test or a tool response (including multiline quoted values and PEM blocks) never reaches the spill file or the summary.
- **Reproducible size figure:** the 60-PR reduction quoted above is produced by the fixed fixture in `test/round6-recetas.test.mjs` (`gh-prs keeps one compact row per PR and spills the raw listing`), which asserts the summary stays over 95% smaller than the raw `gh` JSON.

## Optional `PreToolUse` enforcement (`--print-hook --enforce`)

Recipes define *how* noisy commands are filtered; `--print-hook <claude|codex> --enforce` defines
*when* they are intercepted. Without `--enforce`, `--print-hook` output stays advisory-only and
byte-for-byte identical for `claude` and `gemini`.

- **Why enforce when harnesses already cap output?** Claude Code spills large tool output to a file
  above ~25k tokens / 50k chars and Codex truncates around ~10k tokens. Enforcement filters by
  *content* before those caps: failing tests with `file:line`, `--diff` against the previous run,
  `--rerun-failed`, and a redacted searchable spill.
- **Limits:** narrow, conservative list of noisy commands (test, build, and verbose log commands
  such as `npm test`, `npm run test:fast`/`build:prod`/other `name:*` scripts, `node --test`,
  `go test`, `pytest`, `cargo test`, `tsc`, `git diff`/long `git log`/long `git status`,
  recursive `grep -r`, `gh`, `docker logs`, `kubectl logs`, `journalctl`, and
  `gh run view --log` / `--log-failed` routed to `gh-ci`, always denied rather than rewritten
  because `gh-ci` does not accept `-- <cmd>`; `gh-ci` matching reads parsed tokens, accepts
  `-R`/`--repo`/`--hostname` before or after `run view`, and keeps a `[HOST/]OWNER/REPO` value in
  the suggestion, while `--template`/`--jq` values are not treated as log flags). Already-quiet
  forms (`git diff --stat`, `git log --oneline -n 20`, `git status --short`) stay untouched, as
  does ordinary `cat` of log files. It skips already-wrapped `mcp-code-mode` commands and is
  deterministic only while the hook is active and healthy — not an absolute guarantee. Escape
  hatch: `CODEMODE_ENFORCE=0` (also accepts `off`, `false`, `no`).
- **Modes:** `--enforce-mode deny` (default) blocks with a copy-paste recipe suggestion;
  `--enforce-mode rewrite` returns `allow` + `updatedInput.command` for simple commands and blocks
  compound shell operators (`&&`, `||`, `;`, `|`, redirects, `$(...)`) instead of leaving them
  unclassified — a noisy segment anywhere in the compound triggers the block.
- **Claude Code:** hook errors and timeouts fail open by default; set `onFailure: "block"`
  (Claude Code v2.1.295+) to harden to fail-closed.
- **Codex:** configure in `$CODEX_HOME/hooks.json`, `~/.codex/hooks.json`, or `.codex/hooks.json`.
  `ask` is unsupported (it marks the hook failed and the tool continues), so this hook only uses
  `deny` (exit `2`) or `allow` + `updatedInput`. Unmanaged hooks require hash-based trust review
  (changing the hook reopens review), and the public plugin directory does not support lifecycle
  hooks (manual install only).
- **Verify live:** installed does not mean active. Run `mcp-code-mode --doctor` to execute a live
  probe against both `claude` and `codex` hook configs and confirm `status: "verified"`.

## Pi and Gentle Shell guard extension (`init --agents pi` / `gentle-shell`)

Pi and Gentle Shell load extensions from `<agentDir>/extensions/` at session start, with no
settings registration needed. `mcp-code-mode init --agents pi` (or `gentle-shell`, or a detected
`init`) writes the self-contained guard extension to **both**
`~/.pi/agent/extensions/mcp-code-mode-guard.js` and
`~/.gentle-shell/agent/extensions/mcp-code-mode-guard.js`, so a fresh Pi or Gentle Shell session
rewrites noisy shell calls immediately. Choosing either `pi` or `gentle-shell` installs the guard
for both agent directories on purpose (Spec S2), so a single `init --agents pi` (or
`--agents gentle-shell`) covers both harnesses; `--dry-run` lists both guard targets with their
planned status. If the sibling target cannot be written, the requested host still succeeds and the
report carries a separate `guardSibling` warning (`GUARD_SIBLING_FAILED`). Restart the session (or run `/reload` in Pi) after
installing; `--setup --agents pi|gentle-shell` also installs the guard for the selected host, and
`--setup --guards-only --agents pi|gentle-shell [--force]` installs or repairs only the guard
extension without reading or modifying MCP config entries (forced updates write a `.bak-*` backup
before replacing the file).

```bash
mcp-code-mode init --agents pi --json
mcp-code-mode --doctor   # guards.pi / guards['gentle-shell']: installed, enabled, path/expectedPath
```

The generated extension is self-contained (no imports from this package) and has two layers:

- **Coverage:** test/build runners (`npm|pnpm|yarn` `test`, `test:*`, `build`, `build:*` and other
  `name:*` scripts map to `test`/`build`/`wrap`), `node --test`, `go test`, `pytest`, `cargo test`,
  `tsc`, `bun check`, `vite build`, `biome`, `git diff`, long `git log`/`git status`, recursive
  `grep -r` (wrapped with the `rg` preset), `gh` (bounded by the `gh`/`gh-log` presets), `docker
  logs`, `kubectl logs`, `journalctl`, `fly logs`, `kiri` logs, and `gh run view --log` (denied with
  the exact `mcp-code-mode gh-ci` command). Already-quiet forms (`git diff --stat`, `git log
  --oneline -n 20`, `git status --short`) and commands with `--no-*` flags pass through untouched.
- **Compound commands:** anything with an unquoted `|`, `||`, `&&`, `;`, newline, redirect,
  backtick or `$(` is classified from every segment and **blocked** in `rewrite` mode with the exact
  recipe suggestion (never rewritten in place), while internal errors fail open.
- **Modes and bypass:** `init` writes `enforce: true, enforceMode: "rewrite"` by default; pass
  `--enforce-mode deny` or `--no-enforce` (advisory). `CODEMODE_ENFORCE=0` disables the guard. The
  config marker and integrity hash let `--doctor` report `verified`, `advisory-only`, `modified`,
  `outdated` or `not-installed`, with `installed`/`enabled` booleans per agent.
