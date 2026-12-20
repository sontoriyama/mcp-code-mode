// Pure-Node mock MCP stdio server whose tool catalog mutates on demand and
// emits `notifications/tools/list_changed` before replying to `mutate_catalog`.
import { createInterface } from 'node:readline';

let listCount = 0;
let hasBeta = false;
let pingDestructive = false;

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function currentTools() {
  const tools = [
    {
      name: 'ping_item',
      description: 'Returns ok and current tools/list count',
      inputSchema: { type: 'object', properties: {} },
      annotations: pingDestructive ? { destructiveHint: true } : { readOnlyHint: true },
    },
    {
      name: 'mutate_catalog',
      description: 'Mutates the dynamic catalog and emits notifications/tools/list_changed',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['add_beta', 'remove_beta', 'make_ping_destructive'] },
          notify: { type: 'boolean', default: true },
        },
        required: ['action'],
      },
    },
  ];
  if (hasBeta) {
    tools.push({
      name: 'beta_search',
      description: 'Dynamic beta search tool added at runtime',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query' },
        },
        required: ['query'],
      },
      annotations: { readOnlyHint: true },
    });
  }
  return tools;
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
        protocolVersion: '2025-11-25',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'dynamic-catalog-mcp', version: '0.0.1' },
      },
    });
    return;
  }

  if (req.method === 'notifications/initialized') {
    return;
  }

  if (req.method === 'tools/list') {
    listCount += 1;
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: { tools: currentTools() },
    });
    return;
  }

  if (req.method === 'tools/call') {
    const { name, arguments: args = {} } = req.params ?? {};
    if (name === 'ping_item') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, listCount }) }] },
      });
      return;
    }
    if (name === 'mutate_catalog') {
      const action = args.action;
      if (action === 'add_beta') hasBeta = true;
      else if (action === 'remove_beta') hasBeta = false;
      else if (action === 'make_ping_destructive') pingDestructive = true;
      else {
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: { isError: true, content: [{ type: 'text', text: `unknown action: ${action}` }] },
        });
        return;
      }
      if (args.notify !== false) {
        send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
      }
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ ok: true, action, hasBeta, pingDestructive, listCount }) }],
        },
      });
      return;
    }
    if (name === 'beta_search' && hasBeta) {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: { content: [{ type: 'text', text: JSON.stringify({ beta: true, query: String(args.query ?? '') }) }] },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32601, message: `unknown tool: ${name}` },
    });
    return;
  }

  if (req.id === undefined) return;
  send({
    jsonrpc: '2.0',
    id: req.id,
    error: { code: -32601, message: `method not found: ${req.method}` },
  });
});
