# AGENTS.md — Repository Rules for `mcp-code-mode`

This file guides coding agents contributing to **this repository**. For using `mcp-code-mode` as a tool in other projects, see [`SKILL.md`](./SKILL.md).

## Architectural Invariants

1. **Zero npm dependencies, pure Node.js `>= 20` ESM:** Never add runtime or dev dependencies to `package.json`. Keep the packed tarball lean (`npm pack --dry-run` should stay compact).
2. **Cross-platform (Linux, macOS, Windows):**
   - Never use `shell: true` with untrusted args; use `execFile` / `spawn` with explicit argv (and `quoteCmdArg` + `ComSpec` only for resolved `.cmd`/`.bat` shims on Windows).
   - Keep `package.json`'s `"test"` script listing every test file explicitly (each file named in the script; do not replace the list with a glob) — Windows + Node 20 does not expand `test/*.test.mjs` globs, and bare `node --test` hangs on `test/fixtures/mock-mcp-server.mjs`.
3. **Cancellation & cleanup:** Always propagate `{ signal }` (`AbortSignal`) through `mapBounded`, `execTool`, manifest tools, plugins, and `McpStdioClient` (`notifications/cancelled` + POSIX process-group / Windows `taskkill /T /F` teardown).
4. **Honest security model:** This is an output-bounding orchestration runner. The default `--sandbox none` is **not** a sandbox (host Node.js/Bun with the user's OS privileges); the optional `--sandbox quickjs` mode is the only supported fail-closed isolation (QuickJS-ng WASM, host-enforced `--allow-tools`, requires the optional peers). Never claim isolation beyond that, and never add `node:vm` pseudo-sandboxes.
5. **Spill safety:** Keep spilled files in `CODEMODE_OUT_DIR` (default `<tmpdir>/mcp-code-mode[-<uid>]/<cwdHash>/`, `0o700` dir, `0o600` files, `wx`), enforce path-containment (`isAbsolute(rel)` + `..` checks + `realpathSync.native`) in `spill.read()` / `read_spill`, and never dirty the user's CWD by default.
6. **Docs must match the runtime.** When a CLI flag, env var, limit or API changes, update `README.md`, `SKILL.md` and `docs/pig.md` in the same change. `docs/pig.md` compares this runner against PiG's native `codemode`, so it also needs a pass whenever PiG's codemode API changes (verified against `pig` 1.7.0; check `pig docs path` → `codemode.md`).

## CodeRabbit on pull requests (use it while it is available)

CodeRabbit reviews **pull requests only** (never direct pushes to `main` or issues), and its free
plan covers public repositories while it stays available. Take advantage of it in every PR flow:

1. Open the PR, let CI and CodeRabbit run, and read the review **before** merging, while fixes are
   cheap. The first CodeRabbit comment is a "review in progress" summary; the review is ready when
   inline comments (`pulls/<n>/comments`) or a review with a summary (`pulls/<n>/reviews`) appear.
2. Check every finding against the current code and keep only the ones that are real (the same
   discipline as the external gate: a flagged line is not proof). Reply or resolve false positives
   and already documented behavior instead of churning code.
3. Fix real findings in the same PR branch, with a test when behavior changes, then re-run the
   required verification and wait for CI and CodeRabbit to finish on the new commit before merging.

## Required Verification Before Committing

```bash
npm test
node bench/benchmark.mjs
npm pack --dry-run
```

CI (`.github/workflows/ci.yml`) runs the full matrix on every push to `main` — 14 jobs: 7 `test`
jobs (`ubuntu` and `windows` × Node 20 / 22 / 24, plus `macos` × Node 24 only — macOS Node 20 and 22
are excluded), 2 `bun-test` jobs (Ubuntu and Windows), 1 `pack-smoke` job (Ubuntu, installs the
packed tarball into a clean prefix and runs the binary), 2 `pack-binary` jobs (Ubuntu, Windows; Node
24 + Bun) and 2 `quickjs-sandbox` jobs (Ubuntu, Windows, `CODEMODE_REQUIRE_QUICKJS=1`). Pull
requests run a reduced matrix — `unit` (Ubuntu, Node 24, `npm run test:fast`), 2 `test` jobs
(Ubuntu + Windows, Node 24), `bun-test` (Ubuntu), `pack-smoke`, `pack-binary` (Ubuntu) and
`quickjs-sandbox` (Ubuntu) — so a Node 20/22 or macOS regression surfaces on the merged `main`
commit, not before it. Every check on the PR must be green.

`npm test` runs the fast group first (`npm run test:fast`, under a minute locally) and then the
spawn-heavy group (`npm run test:slow`); each list stays explicit in `package.json` (no globs).
A new `test/*.test.mjs` file must be added to one of the two lists —
`test/round22-ci-split.test.mjs` fails until it is.

When Bun is installed locally, run `bun test --timeout 30000` before pushing too: CI runs the suite
on Bun 1.4.5 (Ubuntu and Windows), and tests must not pin Node-only details (a thrown error's
`column`, or whether an `Error` result crosses the worker boundary with its `cause`).

## Cómo ejecutar los tests (obligatorio)

- El `mcp-code-mode` global está enlazado a esta carpeta en desarrollo: **no** lo uses para lanzar los tests del repo. Nunca la herramienta en prueba se prueba a sí misma (bootstrap, como los compiladores).
- Si no existe la copia estable fuera del repo, créala extrayendo un tag publicado concreto (`vX.Y.Z`, verificado con `git rev-parse vX.Y.Z`) mediante `git archive`, sin `npm install` ni enlaces; no la modifiques y actualízala solo tras publicar con CI y publish en verde, fijando siempre el tag exacto de la release. En esta máquina: `C:\proves\.tools\mcp-code-mode-stable` (ajusta la ruta en otro entorno).
- Lanza los tests con el runner de la copia estable vía `execTool`, `--compact` y `--always-spill`, guardando el log crudo con `spill.save()`; devuelve solo `exitCode` (el de `npm test`, no el de un `grep`), `pass`, `fail`, `skipped`, nombres de tests fallidos y la ruta del log. Para el detalle, usa `spill.grep()` sobre el log sin repetir la ejecución.

## Releasing

**Shipping a change means releasing it.** Every change merged into `main` ends with a published,
verified version (bump, tag, `Publish` workflow, `npm run release:verify`) in the same flow, unless
the user explicitly says not to release it. Do the version bump in the PR branch (plus `server.json`
and any doc that quotes the version) so the merged `main` commit already carries the released
version; never leave a change uploaded but unreleased. Full checklist: [`docs/release-runbook.md`](./docs/release-runbook.md).

1. Bump `version` in `package.json` and add the matching `CHANGELOG.md` entry in the same change.
2. Run `npm test`, `node bench/benchmark.mjs` and `npm pack --dry-run` from a clean tree.
3. Push `main` and create the GitHub Release for the tag (`gh release create vX.Y.Z --notes-file ...`).
   Publishing the release triggers `.github/workflows/publish.yml`.
4. The workflow publishes with `--provenance`. It expects npm trusted publishing configured for this
   repository and the `publish.yml` workflow; otherwise add an `NPM_TOKEN` secret and export it as
   `NODE_AUTH_TOKEN`.

Never publish from a dirty tree or from a branch other than `main`.
