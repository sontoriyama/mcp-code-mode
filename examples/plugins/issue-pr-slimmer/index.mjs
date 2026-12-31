// Official opt-in Level B plugin: issue-pr-slimmer (GitHub, Linear GraphQL, Jira/Confluence ADF).
// Load explicitly with: --plugin-dir examples/plugins/issue-pr-slimmer
// Zero external dependencies; Node.js >=20 ESM. Side-effect free on import.

export const apiVersion = 1;
export const capabilities = Object.freeze({ requiresExec: false, requiresNetwork: false });
export const name = 'issuePrSlimmer';

const DEFAULT_MAX_COMMENTS = 5;
const DEFAULT_MAX_TEXT_CHARS = 400;

function clip(value, maxChars = DEFAULT_MAX_TEXT_CHARS) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

function serializedLen(value) {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

/** Recursively flattens an Atlassian Document Format (ADF) node tree into plain text. */
export function flattenAdf(node, maxDepth = 12) {
  if (node === null || node === undefined || maxDepth <= 0) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) {
    return node.map((child) => flattenAdf(child, maxDepth - 1)).filter(Boolean).join('');
  }
  if (typeof node !== 'object') return '';
  if (node.type === 'text') return typeof node.text === 'string' ? node.text : '';
  if (node.type === 'hardBreak') return '\n';
  if (node.type === 'mention') return `@${node.attrs?.text ?? node.attrs?.id ?? 'user'}`;
  if (node.type === 'inlineCard') return node.attrs?.url ?? '';
  const inner = Array.isArray(node.content)
    ? node.content.map((child) => flattenAdf(child, maxDepth - 1)).filter(Boolean)
    : [];
  if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'codeBlock') {
    return `${inner.join('')}\n`;
  }
  if (node.type === 'listItem') {
    return `- ${inner.join(' ').trim()}\n`;
  }
  return inner.join(node.type === 'doc' ? '' : ' ');
}

function isJiraAdfObject(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
  if (node.type === 'doc' && Array.isArray(node.content)) return true;
  if (node.fields && typeof node.fields === 'object' && !Array.isArray(node.fields)) {
    const keys = Object.keys(node.fields);
    if (keys.some((k) => k.startsWith('customfield_'))) return true;
    if (node.fields.description && typeof node.fields.description === 'object' && node.fields.description.type === 'doc') {
      return true;
    }
  }
  return false;
}

function projectJiraAdf(node, options = {}) {
  const inputChars = serializedLen(node);
  const maxComments = Number.isInteger(options?.maxComments) ? options.maxComments : DEFAULT_MAX_COMMENTS;
  const maxTextChars = Number.isInteger(options?.maxTextChars) ? options.maxTextChars : DEFAULT_MAX_TEXT_CHARS;

  if (node.type === 'doc' && Array.isArray(node.content)) {
    const text = flattenAdf(node).trim();
    const out = { _projected: 'plugin:jira-adf', text: clip(text, maxTextChars * 2) };
    const outputChars = serializedLen(out);
    if (outputChars >= inputChars) return { value: node, changed: false, stats: { inputChars, outputChars: inputChars, foldedNodes: 0 } };
    return { value: out, changed: true, stats: { inputChars, outputChars, foldedNodes: node.content.length } };
  }

  const f = node.fields ?? {};
  let foldedFields = 0;
  for (const k of Object.keys(f)) {
    if (k.startsWith('customfield_')) foldedFields += 1;
  }

  const commentsRaw = Array.isArray(f.comment?.comments) ? f.comment.comments : [];
  const keptComments = commentsRaw.slice(-maxComments).map((c) => {
    const body = typeof c?.body === 'string' ? c.body : flattenAdf(c?.body);
    return {
      author: c?.author?.displayName ?? c?.author?.name ?? null,
      updated: c?.updated ?? c?.created ?? null,
      body: clip(body, 200),
    };
  });
  const description = typeof f.description === 'string' ? f.description : flattenAdf(f.description);

  const out = {
    ...(node.key ? { key: node.key } : {}),
    ...(f.summary ? { summary: f.summary } : {}),
    ...(f.status?.name || typeof f.status === 'string' ? { status: f.status?.name ?? f.status } : {}),
    ...(f.priority?.name || typeof f.priority === 'string' ? { priority: f.priority?.name ?? f.priority } : {}),
    ...(f.assignee ? { assignee: f.assignee?.displayName ?? f.assignee?.name ?? f.assignee } : {}),
    ...(f.reporter ? { reporter: f.reporter?.displayName ?? f.reporter?.name ?? f.reporter } : {}),
    ...(f.updated ? { updated: f.updated } : {}),
    ...(description.trim() ? { description: clip(description, maxTextChars) } : {}),
    ...(keptComments.length > 0 ? { comments: keptComments } : {}),
    ...(commentsRaw.length > maxComments ? { omittedComments: commentsRaw.length - maxComments } : {}),
    ...(foldedFields > 0 ? { droppedCustomFields: foldedFields } : {}),
  };

  const outputChars = serializedLen(out);
  if (outputChars >= inputChars) {
    return { value: node, changed: false, stats: { inputChars, outputChars: inputChars, foldedNodes: 0 } };
  }
  return {
    value: out,
    changed: true,
    stats: {
      inputChars,
      outputChars,
      foldedNodes: foldedFields + Math.max(0, commentsRaw.length - maxComments),
    },
  };
}

function isLinearNodeShape(item) {
  return Boolean(
    item
    && typeof item === 'object'
    && !Array.isArray(item)
    && typeof item.identifier === 'string'
    && item.state !== undefined,
  );
}

function slimLinearIssue(item) {
  const labels = Array.isArray(item.labels?.nodes)
    ? item.labels.nodes.map((l) => l?.name ?? l).filter(Boolean)
    : (Array.isArray(item.labels) ? item.labels.map((l) => l?.name ?? l).filter(Boolean) : undefined);
  return {
    identifier: item.identifier,
    ...(item.title ? { title: item.title } : {}),
    state: typeof item.state === 'string' ? item.state : (item.state?.name ?? null),
    ...(item.priority !== undefined ? { priority: item.priorityLabel ?? item.priority } : {}),
    ...(item.assignee ? { assignee: typeof item.assignee === 'string' ? item.assignee : (item.assignee.name ?? item.assignee.email ?? null) } : {}),
    ...(item.cycle ? { cycle: typeof item.cycle === 'string' ? item.cycle : (item.cycle.name ?? item.cycle.number ?? null) } : {}),
    ...(labels && labels.length > 0 ? { labels } : {}),
  };
}

function isLinearGraphqlObject(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
  if (Array.isArray(node.edges) && node.edges.length > 0 && isLinearNodeShape(node.edges[0]?.node)) return true;
  if (Array.isArray(node.nodes) && node.nodes.length > 0 && isLinearNodeShape(node.nodes[0])) return true;
  return false;
}

function projectLinearGraphql(node) {
  const inputChars = serializedLen(node);
  const rawItems = Array.isArray(node.edges)
    ? node.edges.map((e) => e?.node).filter(isLinearNodeShape)
    : (Array.isArray(node.nodes) ? node.nodes.filter(isLinearNodeShape) : []);
  if (rawItems.length === 0) {
    return { value: node, changed: false, stats: { inputChars, outputChars: inputChars, foldedNodes: 0 } };
  }
  const out = {
    issues: rawItems.map(slimLinearIssue),
    count: rawItems.length,
  };
  const outputChars = serializedLen(out);
  if (outputChars >= inputChars) {
    return { value: node, changed: false, stats: { inputChars, outputChars: inputChars, foldedNodes: 0 } };
  }
  return { value: out, changed: true, stats: { inputChars, outputChars, foldedNodes: rawItems.length } };
}

function isGitHubPrIssueObject(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
  const hasCore = typeof node.number === 'number' && typeof node.state === 'string'
    && (typeof node.html_url === 'string' || typeof node.url === 'string');
  if (!hasCore) return false;
  return Boolean(node.user || node.author || node.head || node.base || node.labels);
}

function projectGitHubPrIssue(node) {
  const inputChars = serializedLen(node);
  const author = node.user?.login ?? node.author?.login ?? (typeof node.author === 'string' ? node.author : null);
  const labels = Array.isArray(node.labels)
    ? node.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean)
    : [];
  const headRef = node.head?.ref ?? node.headRefName ?? null;
  const baseRef = node.base?.ref ?? node.baseRefName ?? null;

  let foldedNodes = 0;
  for (const key of Object.keys(node)) {
    if (key.endsWith('_url') && key !== 'html_url') foldedNodes += 1;
  }

  const failingChecks = Array.isArray(node.checks)
    ? node.checks.filter((c) => c && c.conclusion && c.conclusion !== 'success' && c.conclusion !== 'skipped')
    : [];
  const unresolvedThreads = Array.isArray(node.reviewThreads)
    ? node.reviewThreads.filter((t) => t && t.isResolved === false).length
    : (Number.isInteger(node.unresolvedThreads) ? node.unresolvedThreads : 0);

  const out = {
    number: node.number,
    ...(node.title ? { title: node.title } : {}),
    state: node.state,
    ...(author ? { author } : {}),
    ...(headRef ? { headRef } : {}),
    ...(baseRef ? { baseRef } : {}),
    ...(labels.length > 0 ? { labels } : {}),
    ...(failingChecks.length > 0 ? { failingChecks: failingChecks.map((c) => ({ name: c.name, conclusion: c.conclusion })) } : {}),
    ...(unresolvedThreads > 0 ? { unresolvedThreads } : {}),
    ...(node.html_url ? { url: node.html_url } : (node.url ? { url: node.url } : {})),
    ...(node.body ? { body: clip(node.body, 300) } : {}),
    ...(node.updated_at ? { updatedAt: node.updated_at } : {}),
  };

  const outputChars = serializedLen(out);
  if (outputChars >= inputChars) {
    return { value: node, changed: false, stats: { inputChars, outputChars: inputChars, foldedNodes: 0 } };
  }
  return { value: out, changed: true, stats: { inputChars, outputChars, foldedNodes } };
}

export const projectors = [
  {
    name: 'jira-adf',
    match: isJiraAdfObject,
    project: projectJiraAdf,
  },
  {
    name: 'linear-graphql',
    match: isLinearGraphqlObject,
    project: projectLinearGraphql,
  },
  {
    name: 'github-pr-issue',
    match: isGitHubPrIssueObject,
    project: projectGitHubPrIssue,
  },
];

export default { apiVersion, capabilities, name, projectors };
