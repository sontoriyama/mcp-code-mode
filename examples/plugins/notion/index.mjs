// Official opt-in Level B plugin: notion (recursive block tree flattener).
// Load explicitly with: --plugin-dir examples/plugins/notion
// Zero external dependencies; Node.js >=20 ESM. Side-effect free on import.

export const apiVersion = 1;
export const capabilities = Object.freeze({ requiresExec: false, requiresNetwork: false });
export const name = 'notion';

function serializedLen(value) {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

function extractRichText(richText) {
  if (!Array.isArray(richText)) return '';
  return richText
    .map((part) => (typeof part?.plain_text === 'string' ? part.plain_text : (part?.text?.content ?? '')))
    .join('');
}

function flattenBlock(block, counter, maxDepth = 10) {
  if (!block || typeof block !== 'object' || maxDepth <= 0) return null;
  const type = block.type ?? 'unknown';
  const payload = block[type] && typeof block[type] === 'object' ? block[type] : {};
  const text = extractRichText(payload.rich_text ?? payload.caption ?? []);
  const out = {
    ...(block.id ? { id: block.id } : {}),
    type,
    ...(text ? { text } : {}),
    ...(type === 'to_do' ? { checked: payload.checked === true } : {}),
    ...(type === 'code' && payload.language ? { language: payload.language } : {}),
  };
  for (const key of Object.keys(block)) {
    if (key === 'created_by' || key === 'last_edited_by' || key === 'parent' || key === 'archived' || key === 'in_trash') {
      counter.folded += 1;
    }
  }
  const rawChildren = Array.isArray(block.children)
    ? block.children
    : (Array.isArray(payload.children) ? payload.children : []);
  if (rawChildren.length > 0) {
    out.children = rawChildren.map((c) => flattenBlock(c, counter, maxDepth - 1)).filter(Boolean);
  }
  return out;
}

function isNotionBlockTree(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
  if (node.object === 'block' && typeof node.type === 'string') return true;
  if (Array.isArray(node.results) && node.results.length > 0 && node.results[0]?.object === 'block') return true;
  return false;
}

function projectNotionBlocks(node) {
  const inputChars = serializedLen(node);
  const counter = { folded: 0 };
  let out;
  if (Array.isArray(node.results)) {
    out = {
      blocks: node.results.map((b) => flattenBlock(b, counter)).filter(Boolean),
      count: node.results.length,
    };
  } else {
    out = flattenBlock(node, counter);
  }
  const outputChars = serializedLen(out);
  if (!out || outputChars >= inputChars) {
    return { value: node, changed: false, stats: { inputChars, outputChars: inputChars, foldedNodes: 0 } };
  }
  return { value: out, changed: true, stats: { inputChars, outputChars, foldedNodes: counter.folded } };
}

export const projectors = [
  {
    name: 'notion-blocks',
    match: isNotionBlockTree,
    project: projectNotionBlocks,
  },
];

export default { apiVersion, capabilities, name, projectors };
