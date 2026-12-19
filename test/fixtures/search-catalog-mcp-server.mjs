// Legacy MCP stdio server with a configurable tool catalog (default 200 tools:
// 5 GitHub pull-request tools matching "github pull request", one weak
// GitHub-only match, and accounting noise) for search_tools ranking tests.
import { createInterface } from 'node:readline';

const count = Number(process.argv[2] ?? 200);
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const schema = (properties) => ({ type: 'object', properties, required: Object.keys(properties) });

const RELEVANT = [
  { name: 'list_pull_requests', description: 'List GitHub pull requests for a repository with review status', inputSchema: schema({ repo: { type: 'string' }, state: { type: 'string' } }) },
  { name: 'get_pull_request', description: 'Get one GitHub pull request with files and checks', inputSchema: schema({ repo: { type: 'string' }, number: { type: 'integer' } }) },
  { name: 'create_pull_request', description: 'Create a GitHub pull request from a head branch', inputSchema: schema({ repo: { type: 'string' }, head: { type: 'string' }, title: { type: 'string' } }) },
  { name: 'merge_pull_request', description: 'Merge a GitHub pull request after checks pass', inputSchema: schema({ repo: { type: 'string' }, number: { type: 'integer' } }) },
  { name: 'review_pull_request', description: 'Submit a review on a GitHub pull request', inputSchema: schema({ repo: { type: 'string' }, number: { type: 'integer' }, event: { type: 'string' } }) },
  { name: 'list_issues', description: 'List GitHub issues for a repository', inputSchema: schema({ repo: { type: 'string' } }) },
];
const named = RELEVANT.slice(0, Math.min(count, RELEVANT.length));
const noise = Array.from({ length: Math.max(0, count - named.length) }, (_, i) => ({
  name: `noise_tool_${String(i).padStart(3, '0')}`,
  description: `Synthetic accounting tool number ${i} that paginates ledger batches for month-end close`,
  inputSchema: { type: 'object', properties: { ledger: { type: 'string' }, cursor: { type: 'string' } }, required: ['ledger'] },
}));
const tools = [...named, ...noise];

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
  } else if (req.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: req.id, result: { tools } });
  } else if (req.id !== undefined) {
    send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `method not found: ${req.method}` } });
  }
});
