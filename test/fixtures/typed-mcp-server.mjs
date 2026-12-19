// Mock MCP stdio upstream for typed-output tests.
// `typed_echo` declares outputSchema; `untyped_echo` only returns structuredContent.
import { createInterface } from 'node:readline';

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  let req;
  try {
    req = JSON.parse(line.trim());
  } catch {
    return;
  }
  if (req.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'typed-mock', version: '0.0.1' } },
    });
    return;
  }
  if (req.method === 'notifications/initialized') return;
  if (req.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [
          {
            name: 'typed_echo',
            description: 'Echoes an item and declares its output schema',
            inputSchema: {
              type: 'object',
              properties: { id: { type: 'integer' }, tag: { type: 'string', enum: ['a', 'b', 'c'] } },
              required: ['id'],
            },
            outputSchema: {
              type: 'object',
              properties: { echoed: { type: 'integer' }, tag: { type: 'string' } },
              required: ['echoed', 'tag'],
            },
          },
          {
            name: 'untyped_echo',
            description: 'Returns structuredContent without declaring an outputSchema',
            inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
          },
        ],
      },
    });
    return;
  }
  if (req.method === 'tools/call') {
    const { name, arguments: args = {} } = req.params ?? {};
    const payloads = {
      typed_echo: { echoed: Number(args.id ?? 0), tag: String(args.tag ?? 'a') },
      untyped_echo: { ok: true, items: [String(args.query ?? '')] },
    };
    if (Object.hasOwn(payloads, name)) {
      const payload = payloads[name];
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload },
      });
      return;
    }
    send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `unknown tool: ${name}` } });
    return;
  }
  if (req.id === undefined) return;
  send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `method not found: ${req.method}` } });
});
