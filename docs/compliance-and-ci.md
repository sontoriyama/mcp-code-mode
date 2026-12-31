# Compliance Profiles & CI Governance

`@sontoriyama/mcp-code-mode` ships three built-in, zero-dependency compliance profiles designed for teams and CI pipelines that require reproducible security floors, bounded budgets, and verifiable audit trails.

## Built-in Profiles

Inspect the active JSON definitions at any time:

```bash
mcp-code-mode --print-profile
mcp-code-mode --print-profile ci-readonly
```

| Profile | Sandbox | Policy | Destructive / CLI Plugins | Redact | Cache | Quotas (`calls / bytes / inflight / subcall ms`) | Audit Log & Persistent Key | Max Denied Calls |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`ci-readonly`** | `quickjs` (`64 MB` / `512 KB`) | `readonly` | Blocked | Required | Allowed | `25 / 2 MiB / 4 / 15000` | Required (`MCP_AUDIT_HMAC_KEY`) | `0` |
| **`team-safe`** | `quickjs` (`128 MB` / `512 KB`) | `default` | Blocked | Required | Allowed | `50 / 5 MiB / 6 / 30000` | Optional | Unbounded |
| **`audit-strict`** | `quickjs` (`64 MB` / `512 KB`) | `readonly` | Blocked | Required | Disabled (`noCache`) | `15 / 1 MiB / 2 / 10000` | Required (`MCP_AUDIT_HMAC_KEY`) | `0` |

## Monotonic Enforcement

A compliance profile acts as a **monotonic security floor**:

- **Tightening is allowed:** passing `--max-tool-calls 10` under `ci-readonly` (ceiling `25`) or `--policy readonly` under `team-safe` succeeds.
- **Weakening is rejected (`COMPLIANCE_VIOLATION`, exit `2`):** passing `--sandbox none`, `--policy default` (under a `readonly` profile), `--allow-destructive`, `--allow-cli-plugins`, `--redact=off`, re-enabling cache under `audit-strict`, or raising any quota/sandbox limit above the profile ceiling fails before any tool executes.
- **Pre-import protection:** `resolveEffectiveSandbox` checks `--profile`, `CODEMODE_PROFILE`, and user/explicit `codemode.config.json` `profile` **before** importing external plugins or pack CLI manifests.
- **Anti-repo-hijacking:** `profile` is in `SECURITY_AND_EXEC_KEYS` (`src/config.mjs`). A repository-local `<cwd>/codemode.config.json` cannot set `profile`; it is stripped with `CONFIG_REPO_HIJACK_BLOCKED`.
- **Fail-closed audit prerequisite:** `ci-readonly` and `audit-strict` reject execution with `COMPLIANCE_AUDIT_REQUIRED` unless both an audit log path (`--audit-log` or `CODEMODE_AUDIT_LOG`) and a persistent `MCP_AUDIT_HMAC_KEY` (`>= 32` decoded bytes, strict hex or base64) are configured. Use `--validate` / `--dry-run` to syntax-check a program without provisioning an audit key.

## Offline Verification & Budget Checks

Verify an NDJSON audit log offline, emit aggregated counters, and enforce profile budgets in CI:

```bash
MCP_AUDIT_HMAC_KEY="<hex-or-base64-32B+>" \
  mcp-code-mode verify-audit ./audit.ndjson --summary --check-profile ci-readonly
```

- Exit `0`: integrity verified (`receiptMac` + per-run `callId` completeness) **and** every run stayed within the profile's budget thresholds.
- Exit `1`: tampered/invalid log or `compliance.compliant: false` (`COMPLIANCE_BUDGET_EXCEEDED`).
- Exit `2`: missing/malformed key, unreadable/symlink log path, or invalid CLI flags.

`verify-audit` without `--summary` or `--check-profile` preserves the legacy response shape (`{ file, ok, schemaVersion, receipts, runs, keyIds }`).

## Library & Config Usage

### Programmatic (`@sontoriyama/mcp-code-mode/lib`)

```js
import { runProgram, verifyAuditLog, evaluateAuditCompliance } from '@sontoriyama/mcp-code-mode/lib';

const { envelope } = await runProgram({
  file: './examples/ci/autonomous-batch-audit.program.mjs',
  args: { items: [{ id: '1', ok: true }] },
  config: {
    profile: 'ci-readonly',
    auditLogPath: './audit.ndjson',
    auditHmacKey: keyBuffer,
  },
});

const verified = verifyAuditLog('./audit.ndjson', { hmacKey: keyBuffer, summary: true });
const compliance = evaluateAuditCompliance(verified, { profile: 'ci-readonly' });
```

### Reference Templates (`examples/ci/`)

- [`examples/ci/github-actions-audit.yml`](../examples/ci/github-actions-audit.yml): GitHub Actions workflow enforcing `--profile ci-readonly` + offline `verify-audit --summary --check-profile ci-readonly`.
- [`examples/ci/autonomous-batch-audit.program.mjs`](../examples/ci/autonomous-batch-audit.program.mjs): Zero-dep batch template using `mapBounded(..., { settle: true })` and `spill.save()`.
- [`examples/ci/team-governance.config.json`](../examples/ci/team-governance.config.json): User/explicit `codemode.config.json` template using `profile: "team-safe"`, bounded `quotas`, `denyServers`, and `redactPatterns`.
