// Deterministic fixture data for the reproducible one-command E2E workflow benchmark
// and its mock Playwright + GitHub-like MCP stdio server. Zero dependencies, zero network.

export const E2E_SECRET = 'ghp_E2EbenchSecret012345678901234567890123';

export const E2E_ISSUES_QUERY = 'billing-worker readiness probe timeout';

// Playwright-style ARIA snapshot: 100+ nodes, static-heavy branches that the projector
// folds, interactive refs/states that must survive, and an error alert.
export function buildAriaSnapshot() {
  const lines = [
    '- generic [ref=e1]:',
    '  - banner:',
    '    - heading "Deployments — Example" [level=1]',
    '    - paragraph: Welcome back to the deployment console.',
    '  - navigation "Primary":',
    '    - link "Home" [ref=e2]',
    '    - link "Settings" [ref=e3]',
    '  - main:',
    '    - heading "Deployments" [level=2]',
    '    - paragraph: 12 deployments found in the last 24 hours.',
    '    - table:',
  ];
  for (let i = 0; i < 40; i += 1) {
    lines.push(`      - row "deployment ${i}":`);
    lines.push(`        - cell "service-${i}"`);
    lines.push('        - cell "healthy"');
  }
  lines.push(
    '    - generic [ref=e10]:',
    '      - button "Deploy new" [ref=e11] [expanded=false]',
    '      - button "Cancel" [ref=e12] [disabled]',
    '      - textbox "Filter deployments" [ref=e13]',
    '      - checkbox "Show healthy only" [ref=e14] [checked]',
    '      - link "View logs" [ref=e15]',
    '    - alert [ref=e20]:',
    '      - text: "Error: deployment failed for billing-worker: timeout waiting for readiness probe"',
    '  - contentinfo:',
    '    - paragraph: © 2026 Example Corp. All rights reserved.',
  );
  return lines.join('\n');
}

export const ARIA_SNAPSHOT = buildAriaSnapshot();

// GitHub-like search payload: large JSON with avatars/body noise, one relevant issue
// matching the query, and a leaked token that must be redacted before any spill write.
export function buildGithubPayload(query = E2E_ISSUES_QUERY) {
  const items = [];
  for (let i = 1; i <= 32; i += 1) {
    const relevant = i === 7;
    const body = relevant
      ? [
        'Deployment fails for billing-worker: readiness probe timeout after rollout.',
        'Steps to reproduce: deploy v2.34.0-rc1, wait for /healthz, observe timeout waiting for readiness probe.',
        `Debug bundle leaked token ${E2E_SECRET} in the CI log.`,
        `noise: ${'lorem ipsum dolor sit amet '.repeat(18)}`,
      ].join('\n')
      : `Noisy body ${i}: ${'lorem ipsum dolor sit amet consectetur adipiscing elit '.repeat(14)}`;
    items.push({
      id: 5000 + i,
      number: i,
      title: relevant
        ? 'Deployment fails for billing-worker: readiness probe timeout'
        : `Flaky suite ${i}: cleanup warning in shard ${i % 7}`,
      state: i % 4 === 0 ? 'closed' : 'open',
      html_url: `https://github.example.test/acme/platform/issues/${i}`,
      author: {
        login: `engineer-${i}`,
        avatar_url: `https://avatars.example.test/u/${i}?s=160&v=4&size=noise-${i}`,
      },
      labels: [
        { name: relevant ? 'bug' : 'ci', color: 'd73a4a' },
        { name: 'noise', color: 'cfd3d7' },
      ],
      comments: 3 + (i % 9),
      created_at: `2026-02-${String((i % 28) + 1).padStart(2, '0')}T10:00:00Z`,
      updated_at: `2026-03-${String((i % 28) + 1).padStart(2, '0')}T12:30:00Z`,
      body,
      reactions: { total_count: i, '+1': i, eyes: i % 3, heart: 1 },
    });
  }
  return { total_count: items.length, incomplete_results: false, query, items };
}

export const REPO_CONFIG = {
  repository: 'acme/platform',
  default_branch: 'main',
  visibility: 'private',
  protection: {
    required_status_checks: ['ci/test (ubuntu, 20)', 'ci/test (windows, 22)', 'ci/pack-smoke'],
    enforce_admins: true,
    required_pull_request_reviews: { required_approving_review_count: 1 },
  },
  features: { issues: true, projects: true, wiki: false },
};
