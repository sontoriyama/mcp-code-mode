// Shared Playwright-style ARIA snapshot fixture for the projector tests and the mock server.
export const ARIA_SECRET = 'ghp_ARIAmockSecret0123456789012345678901';

export const ARIA_SNAPSHOT = [
  '- generic [ref=e1]:',
  '  - banner:',
  '    - heading "Dashboard — Example" [level=1]',
  `    - paragraph: Welcome back. Your API key is ${ARIA_SECRET} (use it carefully)`,
  '  - navigation "Primary":',
  '    - link "Home" [ref=e2]',
  '    - link "Settings" [ref=e3]',
  '  - main:',
  '    - heading "Deployments" [level=2]',
  '    - paragraph: 12 deployments found in the last 24 hours.',
  '    - table:',
  '      - row "name status":',
  '        - cell "api-gateway"',
  '        - cell "healthy"',
  '      - row "name status":',
  '        - cell "billing-worker"',
  '        - cell "healthy"',
  '    - generic [ref=e10]:',
  '      - button "Deploy new" [ref=e11] [expanded=false]',
  '      - button "Cancel" [ref=e12] [disabled]',
  '    - alert [ref=e20]:',
  `      - text: "Error: deployment failed for billing-worker: timeout waiting for readiness probe (request id ${ARIA_SECRET})"`,
  '  - contentinfo:',
  '    - paragraph: © 2026 Example Corp. All rights reserved.',
].join('\n');
