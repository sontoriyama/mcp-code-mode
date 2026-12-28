// Zero-dependency stdio mock MCP server for the reproducible E2E workflow benchmark.
// Exposes:
//   - browser_snapshot: Playwright-style ARIA snapshot (readOnlyHint: true)
//   - github_search_issues: large GitHub-like JSON payload with body/avatar noise (readOnlyHint: true)
//   - get_repo_config: small read-only config payload (readOnlyHint: true)
//   - delete_issue: destructive tool (destructiveHint: true) blocked inside run_code by default
// Optionally logs every dispatched tool call to E2E_MOCK_CALL_LOG so the benchmark can
// prove a blocked destructive call never reached the upstream server.
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { ARIA_SNAPSHOT, E2E_ISSUES_QUERY, REPO_CONFIG, buildGithubPayload } from './e2e-fixture-data.mjs';

const callLog = process.env.E2E_MOCK_CALL_LOG || '';
if (callLog) {
  try {
    mkdirSync(dirname(callLog), { recursive: true });
  } catch {
    // Logging setup must never prevent the mock server from starting.
  }
}

// An abruptly-closed client pipe raises EPIPE on stdout; ignore it so the mock
// does not die with an uncaught exception while a run is tearing down.
process.stdout.on('error', () => {});

function recordCall(name) {
  if (!callLog) return;
  try {
    appendFileSync(callLog, `${name}\n`);
  } catch {
    // A logging failure must never kill the mock server.
  }
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const TOOLS = [
  {
    name: 'browser_snapshot',
    description: 'Returns a recorded Playwright-style ARIA snapshot of the deployments page',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'github_search_issues',
    description: 'Searches GitHub-like issues and pull requests, returning a noisy JSON payload',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'get_repo_config',
    description: 'Reads repository configuration (read-only)',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'delete_issue',
    description: 'Deletes an issue (declared destructive)',
    inputSchema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (req.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'e2e-mock', version: '1.0.0' },
      },
    });
    return;
  }

  if (req.method === 'notifications/initialized') return;

  if (req.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: req.id, result: { tools: TOOLS } });
    return;
  }

  if (req.method === 'tools/call') {
    const tool = req.params?.name;
    const args = req.params?.arguments ?? {};
    recordCall(String(tool ?? ''));
    if (tool === 'browser_snapshot') {
      send({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: ARIA_SNAPSHOT }] } });
      return;
    }
    if (tool === 'github_search_issues') {
      const payload = buildGithubPayload(typeof args.query === 'string' && args.query ? args.query : E2E_ISSUES_QUERY);
      send({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } });
      return;
    }
    if (tool === 'get_repo_config') {
      send({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: JSON.stringify(REPO_CONFIG) }] } });
      return;
    }
    if (tool === 'delete_issue') {
      send({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: JSON.stringify({ deleted: true, id: args.id ?? null }) }] } });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32602, message: `unknown tool: ${tool}` },
    });
    return;
  }

  // Legacy-only server: unknown methods (including server/discover probes) fail fast
  // so the client falls back to the initialize handshake.
  if (req.id === undefined) return;
  send({
    jsonrpc: '2.0',
    id: req.id,
    error: { code: -32601, message: `method not found: ${req.method}` },
  });
});
