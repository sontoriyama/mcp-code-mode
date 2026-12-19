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

## Pull Requests

1. Keep changes focused and include unit/integration tests under `test/`.
2. Update `README.md` or `docs/` if you add a flag or change observable behavior.
3. Verify `npm test` and `npm pack --dry-run` pass before opening a PR.
4. For security-sensitive issues, see [SECURITY.md](./SECURITY.md) instead of opening a public issue.
