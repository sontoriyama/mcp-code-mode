// Triage the failing checks of a PR: full CI logs stay on disk, only error lines come back.
// Usage: mcp-code-mode examples/ci-triage.program.mjs '{"repo":"owner/repo","pr":123}'
// Then:  spill.grep({ path: <logPath>, pattern: '...' }) instead of downloading the log again.

const ERROR_LINE = /##\[error\]|^\s*not ok |^\s*✖ |\bFAILED\b|Error\b.*:|error TS\d+|panic:/;

// `gh run view --log-failed` prefixes every line with "job<TAB>step<TAB>timestamp ".
const clean = (line) => line
  .replace(/^[^\t]*\t[^\t]*\t\uFEFF?\S+Z /, '')
  .replace(/\x1b\[[0-9;]*m/g, '')
  .trim();

export default async function run({ args, execTool, spill }) {
  const { repo, pr, maxErrors = 15 } = args;
  // `gh pr checks` exits non-zero on failing (1) or pending (8) checks but still prints the JSON.
  const raw = await execTool('gh.checks', 'gh', ['pr', 'checks', String(pr), '--repo', repo, '--json', 'name,bucket,link'])
    .catch((e) => { if (e.cause?.stdout?.trim()) return e.cause.stdout; throw e; });
  const checks = JSON.parse(raw);
  const counts = {};
  for (const c of checks) counts[c.bucket] = (counts[c.bucket] ?? 0) + 1;

  const failed = [];
  for (const { name, link } of checks.filter((c) => c.bucket === 'fail').slice(0, 5)) {
    const ids = link?.match(/\/actions\/runs\/(\d+)\/job\/(\d+)/);
    if (!ids) { failed.push({ name, link }); continue; }
    try {
      const log = await execTool('gh.log', 'gh', ['run', 'view', ids[1], '--repo', repo, '--job', ids[2], '--log-failed']);
      const { path } = spill.save(log, 'ci-log');
      const errors = log.split('\n').map(clean).filter((line) => ERROR_LINE.test(line));
      failed.push({ name, errors: errors.slice(0, maxErrors).map((l) => l.slice(0, 200)), errorLines: errors.length, logPath: path });
    } catch (e) {
      // For example: the whole run has not finished yet.
      failed.push({ name, link, unavailable: e.message.slice(0, 200) });
    }
  }
  return { checks: counts, failed };
}
