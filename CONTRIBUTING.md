# Contributing to `mcp-code-mode`

Thanks for your interest in contributing! This repository is intentionally small, zero-dependency, and strict about CLI/MCP contracts.

## Requirements

- **Node.js >= 20** (ESM only, **0 runtime dependencies** — do not add packages to `dependencies`).
- **Semantic Versioning from `1.0.0` onward:** CLI flags, JSON envelopes, exit codes, and defaults are backwards-compatible within `1.x` (additive changes and new optional fields only; breaking changes wait for a major).
- **Cross-platform:** Keep Windows (`win32`, `.cmd`/`.bat` shims, PowerShell) and POSIX (`linux`, `darwin`) behavior aligned.

## Local Workflow

```bash
# Run the full test suite (Node built-in test runner)
npm test

# Inspect what ships in the npm tarball
npm pack --dry-run

# Run the self-contained 80-tool MCP collapse demo
npm run demo

# Run local benchmarks (zero network)
npm run bench
```

### Self-Testing Bootstrap

Never validate this repository with the build under change. If you wrap `npm test` with `mcp-code-mode` for compact triage, run it from a separate stable copy extracted from the last published tag outside the repo (via `git archive vX.Y.Z`, never modified there, and refreshed only after CI and publish are green) — never let the development checkout test itself.

## Release Policy (`2.x`)

Every change that reaches `main` is released: the version bump travels in the same PR, and the
merge is followed by the tag, the `Publish` workflow and `npm run release:verify` (see
[`docs/release-runbook.md`](./docs/release-runbook.md)). Releases are skipped only when the
maintainer explicitly says so; a change is never left uploaded but unreleased.

Version numbers follow Semantic Versioning:

- **Patch (`2.x.y`):** Bug fixes, security hardening, and documentation fixes only (no new flags or behavior changes).
- **Minor (`2.x.0`):** Additive CLI flags, optional envelope fields, new plugins, or compatibility updates, accompanied by behavior-focused changelog entries and migration notes when defaults evolve.
- **Major (`x.0.0`):** Breaking changes to CLI flags, JSON envelopes, exit codes, or defaults.

### Minimum Compatibility Matrix

| Dimension | Supported Baseline | Notes |
| :--- | :--- | :--- |
| **Node.js** | `>= 20.10.0` (ESM only) | Tested in CI on Node 20, 22, and 24 |
| **Runtime deps** | `0` core dependencies | Optional `quickjs-emscripten-core` / `@jitl/quickjs-ng-wasmfile-release-sync` peer deps for `--sandbox quickjs` |
| **OS** | Linux, macOS, Windows | Windows uses `--direct-node` in `--setup` to avoid `.cmd` shim truncation |
| **MCP transport** | stdio + Streamable HTTP / SSE | Lazy upstream spawning with `--catalog-limit 0` |
| **QuickJS sandbox** | `>= 0.31.0` (optional) | Fail-closed (`SANDBOX_UNAVAILABLE`) when peer deps are missing |

## Good First Issues

Looking for a scoped first contribution? These areas are well-isolated and easy to verify with `npm test`:

- CLI plugin adapters and parsers under `src/plugins/`
- Redaction edge-case tests in `test/redact.test.mjs`
- Harness detection fixtures and docs under `docs/`
- Mock MCP server integration tests under `test/fixtures/`

## Pull Requests

1. Keep changes focused and include unit/integration tests under `test/`.
2. Update `README.md` or `docs/` if you add a flag or change observable behavior.
3. Verify `npm test` and `npm pack --dry-run` pass before opening a PR.
4. For security-sensitive issues, see [SECURITY.md](./SECURITY.md) instead of opening a public issue.
