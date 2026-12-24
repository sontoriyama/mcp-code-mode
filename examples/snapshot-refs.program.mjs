// Take a browser accessibility snapshot through MCP and return only the matching element refs.
// Usage: mcp-code-mode --mcp-config upstreams.json examples/snapshot-refs.program.mjs '{"pattern":"button|textbox"}'
// Chrome DevTools MCP: add "server":"chrome-devtools","tool":"take_snapshot".
// Refs go stale when the page changes: take a new snapshot after acting.

// Playwright: `- button "Send" [ref=e12]`. Chrome DevTools: `uid=1_3 button "Send"`.
function parseLine(line) {
  const ref = line.match(/\[ref=((?:f\d+)?e\d+)\]|\buid=(\d+_\d+)/);
  if (!ref) return null;
  const el = line.replace(/^\s*(?:- |uid=\S+\s+)?/, '').match(/^([\w-]+)(?:\s+"((?:[^"\\]|\\.)*)")?/);
  return { ref: ref[1] ?? ref[2], role: el?.[1] ?? '', name: (el?.[2] ?? '').slice(0, 120) };
}

export default async function run({ args, tools, spill }) {
  const { server = 'playwright', tool = 'browser_snapshot', input = {}, pattern, limit = 40 } = args;
  const re = new RegExp(pattern ?? '.', 'i'); // an invalid pattern fails before the tool call
  const result = await tools.mcp[server][tool](input);
  const text = typeof result === 'string'
    ? result
    : (result?.content?.filter((c) => c.type === 'text').map((c) => c.text).join('\n') || JSON.stringify(result, null, 1));
  const { path } = spill.save(text, 'snapshot');
  const hits = text.split('\n').filter((line) => re.test(line)).map(parseLine).filter(Boolean);
  return { total: hits.length, hits: hits.slice(0, limit), rawChars: text.length, snapshotPath: path };
}
