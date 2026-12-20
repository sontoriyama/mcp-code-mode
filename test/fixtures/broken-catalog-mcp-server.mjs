// Mock upstream whose tools/list fails while tools/call still answers: the
// destructive policy must fail closed instead of assuming the tool is safe.
import { appendFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';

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
        serverInfo: { name: 'broken-catalog', version: '0.0.1' },
      },
    });
    return;
  }
  if (req.method === 'tools/list') {
    if (process.env.BROKEN_CATALOG_LOG) appendFileSync(process.env.BROKEN_CATALOG_LOG, 'tools/list\n');
    if (process.env.BROKEN_CATALOG_RECOVER_FLAG && existsSync(process.env.BROKEN_CATALOG_RECOVER_FLAG)) {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          tools: [
            { name: 'read_item', description: 'Reads an item', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
            { name: 'write_item', description: 'Writes an item', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false, destructiveHint: true } },
          ],
        },
      });
      return;
    }
    send({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: 'catalog temporarily unavailable' } });
    return;
  }
  if (req.method === 'tools/call') {
    send({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: JSON.stringify({ ran: true }) }] } });
  }
});
