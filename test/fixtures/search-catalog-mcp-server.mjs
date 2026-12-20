// Legacy MCP stdio server with a configurable tool catalog (default 200 tools:
// 5 GitHub pull-request tools matching "github pull request", one weak
// GitHub-only match, and accounting noise) for search_tools ranking tests.
import { createInterface } from 'node:readline';

const argv = process.argv.slice(2);
const typed = argv.includes('--typed');
const count = Number(argv.find((a) => !a.startsWith('--')) ?? 200);
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const schema = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required });
const withOut = (tool, outputSchema) => (typed ? { ...tool, outputSchema } : tool);

const PR_STATE = { type: 'string', enum: ['open', 'closed', 'merged'] };
const PR_SUMMARY = schema({ number: { type: 'integer' }, title: { type: 'string' }, state: PR_STATE, author: { type: 'string' } });
const PR_DETAIL = schema({ number: { type: 'integer' }, title: { type: 'string' }, state: PR_STATE, filesCount: { type: 'integer' }, checksPassed: { type: 'boolean' }, diffSummary: { type: 'string' } });
const NOISE_OUTPUT = schema({
  ledger: { type: 'string' },
  nextCursor: { type: 'string' },
  entries: { type: 'array', items: schema({ id: { type: 'string' }, account: { type: 'string' }, amountCents: { type: 'integer' }, posted: { type: 'boolean' } }) },
});

const RELEVANT = [
  withOut({ name: 'list_pull_requests', description: 'List GitHub pull requests for a repository with review status', inputSchema: schema({ repo: { type: 'string' }, state: { type: 'string' } }) }, schema({ items: { type: 'array', items: PR_SUMMARY }, total: { type: 'integer' } })),
  withOut({ name: 'get_pull_request', description: 'Get one GitHub pull request with files and checks', inputSchema: schema({ repo: { type: 'string' }, number: { type: 'integer' } }) }, PR_DETAIL),
  withOut({ name: 'create_pull_request', description: 'Create a GitHub pull request from a head branch', inputSchema: schema({ repo: { type: 'string' }, head: { type: 'string' }, title: { type: 'string' } }) }, schema({ number: { type: 'integer' }, url: { type: 'string' }, state: { type: 'string' } })),
  withOut({ name: 'merge_pull_request', description: 'Merge a GitHub pull request after checks pass', inputSchema: schema({ repo: { type: 'string' }, number: { type: 'integer' } }) }, schema({ merged: { type: 'boolean' }, sha: { type: 'string' } })),
  withOut({ name: 'review_pull_request', description: 'Submit a review on a GitHub pull request', inputSchema: schema({ repo: { type: 'string' }, number: { type: 'integer' }, event: { type: 'string' } }) }, schema({ id: { type: 'integer' }, state: { type: 'string' } })),
  withOut({ name: 'list_issues', description: 'List GitHub issues for a repository', inputSchema: schema({ repo: { type: 'string' } }) }, schema({ items: { type: 'array', items: schema({ number: { type: 'integer' }, title: { type: 'string' }, state: { type: 'string' } }) }, total: { type: 'integer' } })),
];
const named = RELEVANT.slice(0, Math.min(count, RELEVANT.length));
const noise = Array.from({ length: Math.max(0, count - named.length) }, (_, i) => withOut({
  name: `noise_tool_${String(i).padStart(3, '0')}`,
  description: `Synthetic accounting tool number ${i} that paginates ledger batches for month-end close`,
  inputSchema: schema({ ledger: { type: 'string' }, cursor: { type: 'string' } }, ['ledger']),
}, NOISE_OUTPUT));
const tools = [...named, ...noise];

const PULL_REQUESTS = Array.from({ length: 12 }, (_, i) => {
  const number = 101 + i;
  return {
    number,
    title: `Update module ${number} routing rules`,
    state: i < 10 ? 'open' : 'closed',
    author: `dev-${(i % 4) + 1}`,
    filesCount: (number % 7) + 2,
    checksPassed: number % 2 === 1,
    diffSummary: `diff --git a/src/mod-${number}.mjs b/src/mod-${number}.mjs\n` + `+ changed line for PR #${number}\n`.repeat(60),
  };
});

createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  if (req.method === 'initialize') {
    send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'search-catalog', version: '1.0.0' } } });
  } else if (req.method === 'notifications/initialized') {
    return;
  } else if (req.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: req.id, result: { tools } });
  } else if (req.method === 'tools/call') {
    const { name, arguments: args = {} } = req.params ?? {};
    let payload;
    if (name === 'list_pull_requests') {
      const state = args.state;
      const matched = state === 'open' || state === 'closed' || state === 'merged'
        ? PULL_REQUESTS.filter((pr) => pr.state === state)
        : PULL_REQUESTS;
      const items = matched.map(({ number, title, state: s, author }) => ({ number, title, state: s, author }));
      payload = { items, total: items.length };
    } else if (name === 'get_pull_request') {
      const pr = PULL_REQUESTS.find((row) => row.number === Number(args.number));
      if (!pr) {
        send({ jsonrpc: '2.0', id: req.id, error: { code: -32602, message: `unknown pull request: ${args.number}` } });
        return;
      }
      const { author: _author, ...detail } = pr;
      payload = detail;
    } else {
      send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `unknown tool: ${name}` } });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        ...(typed ? { structuredContent: payload } : {}),
      },
    });
  } else if (req.id !== undefined) {
    send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `method not found: ${req.method}` } });
  }
});
