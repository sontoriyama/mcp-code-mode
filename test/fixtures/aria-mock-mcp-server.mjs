// Mock Playwright-style MCP stdio server for the ARIA projector and cache tests.
// Exposes a noisy ARIA snapshot with a static-heavy tree, interactive controls with
// states, an error alert and a secret token; plus one read-only tool (cacheable) and
// one destructive tool (blocked by the default policy).
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { ARIA_SNAPSHOT } from './aria-snapshot.mjs';

const countFile = process.env.ARIA_MOCK_COUNT_FILE || '';

function count(name) {
  if (!countFile) return 0;
  appendFileSync(countFile, `${name}\n`);
  try {
    return readFileSync(countFile, 'utf8').split('\n').filter(Boolean).length;
  } catch {
    return 1;
  }
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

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
        serverInfo: { name: 'aria-mock', version: '0.0.1' },
      },
    });
    return;
  }

  if (req.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [
          {
            name: 'snapshot',
            description: 'Returns a Playwright-style ARIA snapshot',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
          },
          {
            name: 'read_item',
            description: 'Returns a cacheable ARIA snapshot (declared read-only)',
            inputSchema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
            annotations: { readOnlyHint: true },
          },
          {
            name: 'delete_item',
            description: 'Deletes an item (declared destructive)',
            inputSchema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
            annotations: { readOnlyHint: false, destructiveHint: true },
          },
        ],
      },
    });
    return;
  }

  if (req.method === 'tools/call') {
    const tool = req.params?.name;
    const seq = count(tool);
    if (tool === 'snapshot') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: { content: [{ type: 'text', text: ARIA_SNAPSHOT }] },
      });
      return;
    }
    if (tool === 'read_item') {
      // seq changes on every real upstream call, so a cache hit is provable.
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: { content: [{ type: 'text', text: `${ARIA_SNAPSHOT}\n# seq ${seq}` }] },
      });
      return;
    }
    if (tool === 'delete_item') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: { content: [{ type: 'text', text: JSON.stringify({ deleted: true, seq }) }] },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32602, message: `unknown tool: ${tool}` },
    });
  }
});
