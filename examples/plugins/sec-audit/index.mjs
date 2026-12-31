// Official opt-in Level B plugin: sec-audit (trivy, semgrep, gitleaks, npm audit normalizer).
// Load explicitly with: --plugin-dir examples/plugins/sec-audit
// Zero external dependencies; Node.js >=20 ESM. Side-effect free on import.
import { execFile } from 'node:child_process';

export const apiVersion = 1;
export const capabilities = Object.freeze({ requiresExec: true, requiresNetwork: false });
export const name = 'secAudit';

const SEVERITY_RANK = Object.freeze({
  CRITICAL: 0,
  HIGH: 1,
  MODERATE: 2,
  MEDIUM: 2,
  LOW: 3,
  INFO: 4,
  UNKNOWN: 5,
});

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

function normalizeSeverity(raw) {
  const s = String(raw ?? '').trim().toUpperCase();
  if (s === 'ERROR') return 'HIGH';
  if (s === 'WARNING' || s === 'WARN') return 'MEDIUM';
  if (s === 'MODERATE') return 'MEDIUM';
  if (Object.hasOwn(SEVERITY_RANK, s)) return s;
  return 'UNKNOWN';
}

function parseJsonInput(raw) {
  if (raw && typeof raw === 'object') return raw;
  return JSON.parse(String(raw ?? '{}'));
}

function parseTrivy(data) {
  const findings = [];
  const results = Array.isArray(data?.Results) ? data.Results : [];
  for (const r of results) {
    const target = r?.Target ?? '';
    for (const v of Array.isArray(r?.Vulnerabilities) ? r.Vulnerabilities : []) {
      findings.push({
        scanner: 'trivy',
        ruleId: v.VulnerabilityID ?? 'unknown',
        severity: normalizeSeverity(v.Severity),
        path: target,
        pkg: v.PkgName ?? null,
        title: String(v.Title ?? v.Description ?? '').slice(0, 200),
      });
    }
    for (const m of Array.isArray(r?.Misconfigurations) ? r.Misconfigurations : []) {
      findings.push({
        scanner: 'trivy',
        ruleId: m.ID ?? 'unknown',
        severity: normalizeSeverity(m.Severity),
        path: target,
        title: String(m.Title ?? m.Message ?? '').slice(0, 200),
      });
    }
  }
  return findings;
}

function parseSemgrep(data) {
  const findings = [];
  const results = Array.isArray(data?.results) ? data.results : [];
  for (const r of results) {
    findings.push({
      scanner: 'semgrep',
      ruleId: r.check_id ?? 'unknown',
      severity: normalizeSeverity(r.extra?.severity),
      path: r.path ?? '',
      line: r.start?.line ?? null,
      title: String(r.extra?.message ?? '').slice(0, 200),
    });
  }
  return findings;
}

function parseGitleaks(data) {
  const list = Array.isArray(data) ? data : (Array.isArray(data?.findings) ? data.findings : []);
  return list.map((g) => ({
    scanner: 'gitleaks',
    ruleId: g.RuleID ?? g.ruleID ?? 'secret',
    severity: 'HIGH',
    path: g.File ?? g.file ?? '',
    line: g.StartLine ?? g.startLine ?? null,
    title: String(g.Description ?? g.description ?? 'Potential secret detected').slice(0, 200),
  }));
}

function parseNpmAudit(data) {
  const findings = [];
  const vulns = data?.vulnerabilities;
  if (vulns && typeof vulns === 'object' && !Array.isArray(vulns)) {
    for (const [pkg, info] of Object.entries(vulns)) {
      const via = Array.isArray(info?.via) ? info.via.find((v) => v && typeof v === 'object') : null;
      findings.push({
        scanner: 'npm-audit',
        ruleId: via?.source ? String(via.source) : `npm:${pkg}`,
        severity: normalizeSeverity(info?.severity),
        path: pkg,
        pkg,
        title: String(via?.title ?? info?.name ?? pkg).slice(0, 200),
      });
    }
  }
  return findings;
}

/**
 * Parses raw JSON output from trivy, semgrep, gitleaks, or npm audit, deduplicates by
 * (ruleId, path), and sorts deterministically by severity then ruleId then path.
 */
export function parseSecAuditOutput(scanner, raw) {
  const normalizedScanner = String(scanner ?? '').trim().toLowerCase();
  const data = parseJsonInput(raw);
  let rawFindings;
  if (normalizedScanner === 'trivy') rawFindings = parseTrivy(data);
  else if (normalizedScanner === 'semgrep') rawFindings = parseSemgrep(data);
  else if (normalizedScanner === 'gitleaks') rawFindings = parseGitleaks(data);
  else if (normalizedScanner === 'npm-audit' || normalizedScanner === 'npm') rawFindings = parseNpmAudit(data);
  else throw new Error(`sec-audit: unsupported scanner "${scanner}" (supported: trivy, semgrep, gitleaks, npm-audit)`);

  const dedup = new Map();
  for (const f of rawFindings) {
    const key = `${f.ruleId}\0${f.path}`;
    const existing = dedup.get(key);
    if (!existing) {
      dedup.set(key, { ...f, occurrences: 1 });
    } else {
      existing.occurrences += 1;
      if ((SEVERITY_RANK[f.severity] ?? 9) < (SEVERITY_RANK[existing.severity] ?? 9)) {
        existing.severity = f.severity;
      }
    }
  }
  const findings = [...dedup.values()].sort((a, b) => {
    const sa = SEVERITY_RANK[a.severity] ?? 9;
    const sb = SEVERITY_RANK[b.severity] ?? 9;
    if (sa !== sb) return sa - sb;
    if (a.ruleId !== b.ruleId) return a.ruleId < b.ruleId ? -1 : 1;
    return a.path < b.path ? -1 : (a.path > b.path ? 1 : 0);
  });

  const bySeverity = Object.create(null);
  for (const f of findings) bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;

  return {
    scanner: normalizedScanner === 'npm' ? 'npm-audit' : normalizedScanner,
    totalRaw: rawFindings.length,
    totalUnique: findings.length,
    deduplicated: rawFindings.length - findings.length,
    bySeverity,
    findings,
  };
}

const SCANNER_SPECS = Object.freeze({
  trivy: (target) => ({ cmd: 'trivy', args: ['fs', '--format', 'json', '--quiet', target] }),
  semgrep: (target) => ({ cmd: 'semgrep', args: ['--json', '--quiet', target] }),
  gitleaks: (target) => ({ cmd: 'gitleaks', args: ['detect', '--source', target, '--report-format', 'json', '--no-banner'] }),
  'npm-audit': () => ({ cmd: 'npm', args: ['audit', '--json'] }),
});

function execScanner(cmd, args, { cwd, signal }) {
  return new Promise((resolve) => {
    execFile(cmd, args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: MAX_OUTPUT_BYTES,
      timeout: DEFAULT_TIMEOUT_MS,
      windowsHide: true,
      ...(signal ? { signal } : {}),
    }, (err, stdout, stderr) => {
      if (!err) {
        resolve({ exitCode: 0, stdout: stdout ?? '', stderr: stderr ?? '', errorCode: null, killed: false });
        return;
      }
      const exitCode = err.code === 'ENOENT'
        ? 127
        : (typeof err.code === 'number' && Number.isInteger(err.code) ? err.code : 1);
      resolve({
        exitCode,
        stdout: stdout ?? '',
        stderr: stderr ?? '',
        errorCode: typeof err.code === 'string' ? err.code : null,
        killed: err.killed === true,
      });
    });
  });
}

export const tools = {
  parse: {
    description: 'Parse and deduplicate JSON output from trivy, semgrep, gitleaks, or npm-audit.',
    params: {
      scanner: 'string: trivy | semgrep | gitleaks | npm-audit',
      raw: 'object | string: raw JSON output from the scanner',
    },
    annotations: { readOnlyHint: true },
    handler: async ({ scanner, raw } = {}) => parseSecAuditOutput(scanner, raw),
  },
};

export const recipes = {
  'sec-audit': {
    help: 'usage: mcp-code-mode sec-audit -- <trivy|semgrep|gitleaks|npm-audit> [target]',
    run: async (ctx) => {
      const args = Array.isArray(ctx.command) && ctx.command.length > 0 ? ctx.command : (ctx.operands ?? []);
      const scanner = String(args[0] ?? '').trim().toLowerCase();
      const specFn = SCANNER_SPECS[scanner];
      if (!specFn) {
        return {
          exitCode: 2,
          payload: { ok: false, error: `unsupported scanner "${scanner}" (use: trivy, semgrep, gitleaks, npm-audit)` },
        };
      }
      const target = String(args[1] ?? '.');
      if (target.length === 0 || target.length > 256 || target.startsWith('-') || /[\x00-\x1f\x7f]/.test(target)) {
        return {
          exitCode: 2,
          payload: { ok: false, error: 'sec-audit: invalid target path (must not start with "-" or contain control characters, max 256 chars)' },
        };
      }
      const spec = specFn(target);
      const res = await execScanner(spec.cmd, spec.args, { cwd: ctx.cwd, signal: ctx.signal });
      if (res.errorCode === 'ENOENT' || res.errorCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || res.killed) {
        const detail = res.errorCode === 'ENOENT'
          ? `scanner binary "${spec.cmd}" not found in PATH`
          : (res.killed ? `scanner "${spec.cmd}" timed out` : `scanner "${spec.cmd}" output exceeded maxBuffer`);
        return {
          exitCode: res.exitCode || 1,
          payload: { ok: false, scanner, errorCode: res.errorCode ?? 'TIMEOUT', error: detail },
        };
      }
      try {
        const parsed = parseSecAuditOutput(scanner, res.stdout);
        return { exitCode: parsed.totalUnique > 0 ? 1 : 0, payload: { ok: true, ...parsed } };
      } catch (e) {
        return {
          exitCode: res.exitCode || 1,
          payload: {
            ok: false,
            scanner,
            error: e instanceof Error ? e.message : String(e),
            ...(res.stderr ? { stderr: res.stderr.slice(0, 500) } : {}),
          },
        };
      }
    },
  },
};

export default { apiVersion, capabilities, name, tools, recipes };
