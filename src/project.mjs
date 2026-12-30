// Zero-dependency ARIA / Playwright snapshot projector (Escalón 0, v2.34.0).
//
// Contract (Anexo B, inviolable):
//   1. Inside run_code, `tools.mcp.*` always returns the raw payload. Projection runs
//      only at the LLM-facing boundary (the serialized envelope's `result`) or via the
//      explicit `projectResponse(...)` opt-in. Programs never see projected values.
//   2. Redaction `[redacted]` runs BEFORE projection and BEFORE the raw payload is
//      written to the spill; nothing here can copy an unredacted secret.
//   3. `--cache` stores the raw redacted payload, never a projected view.
//
// What it keeps from a Playwright ARIA snapshot: every interactive node (role, name,
// ref, states), dialog/alert containers, error-looking text, and the ancestor chain of
// anything kept (so the tree stays readable). What it collapses: static, non-interactive
// branches (generic wrappers, paragraphs, headings, decorative images) into a single
// `… (N static nodes folded)` marker per branch.

const ARIA_ROLES = new Set([
  'alert', 'alertdialog', 'application', 'article', 'banner', 'blockquote', 'button',
  'caption', 'cell', 'checkbox', 'code', 'columnheader', 'combobox', 'complementary',
  'contentinfo', 'definition', 'deletion', 'dialog', 'document', 'emphasis', 'feed',
  'figure', 'form', 'generic', 'grid', 'gridcell', 'group', 'heading', 'img',
  'insertion', 'link', 'list', 'listbox', 'listitem', 'log', 'main', 'marquee',
  'math', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'meter',
  'navigation', 'none', 'note', 'option', 'paragraph', 'presentation', 'progressbar',
  'radio', 'radiogroup', 'region', 'row', 'rowgroup', 'rowheader', 'scrollbar',
  'search', 'searchbox', 'separator', 'slider', 'spinbutton', 'status', 'strong',
  'subscript', 'superscript', 'switch', 'tab', 'table', 'tablist', 'tabpanel',
  'term', 'text', 'textbox', 'time', 'timer', 'toolbar', 'tooltip', 'tree', 'treegrid',
  'treeitem',
]);

const INTERACTIVE_ROLES = new Set([
  'button', 'checkbox', 'combobox', 'link', 'listbox', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'option', 'radio', 'scrollbar', 'searchbox', 'slider', 'spinbutton',
  'switch', 'tab', 'textbox', 'treeitem',
]);

const STATE_PATTERN = /\[(?:checked|expanded|pressed|disabled|selected|active|focused|invalid|required|readonly|open|modal)(?:=[^\]]*)?\]/;
const ERROR_PATTERN = /\b(?:error|exception|failed|failure|invalid|unauthori[sz]ed|forbidden|denied|not found|timeout)\b/i;
const NODE_LINE = /^(\s*)- ([a-z][a-z0-9-]*)(.*)$/;
const FOLD_MARKER = /^\s*… \(\d+ static nodes? folded\)\s*$/;

function parseNodeLine(line) {
  const match = NODE_LINE.exec(line);
  if (!match) return null;
  const [, indent, role, rest] = match;
  if (!ARIA_ROLES.has(role)) return null;
  return {
    indent: indent.length,
    role,
    rest,
    hasRef: /\[ref=[^\]]+\]/.test(rest),
    hasState: STATE_PATTERN.test(rest),
    hasError: ERROR_PATTERN.test(rest),
    name: (/"([^"]*)"/.exec(rest) ?? [])[1] ?? '',
  };
}

/**
 * True when `text` looks like a Playwright ARIA snapshot tree rather than prose or
 * a markdown bullet list: it needs at least two ARIA role nodes and a snapshot-only
 * signal (`[ref=...]`, `[level=...]`, an interactive role, or a nested tree).
 */
export function isAriaSnapshot(text) {
  if (typeof text !== 'string' || text.length < 8) return false;
  const lines = text.split(/\r?\n/);
  if (lines.length < 2) return false;
  let nodes = 0;
  let strong = false;
  let nested = false;
  for (const line of lines) {
    if (FOLD_MARKER.test(line)) continue;
    const node = parseNodeLine(line);
    if (!node) continue;
    nodes += 1;
    if (node.indent > 0) nested = true;
    if (node.hasRef || /\[level=/.test(node.rest) || INTERACTIVE_ROLES.has(node.role)) strong = true;
  }
  return nodes >= 2 && strong && nested;
}

function ownKept(node) {
  if (INTERACTIVE_ROLES.has(node.role)) return true;
  if (node.role === 'dialog' || node.role === 'alertdialog' || node.role === 'alert' || node.role === 'status') return true;
  if (node.hasRef || node.hasState) return true;
  if (node.hasError || ERROR_PATTERN.test(node.name)) return true;
  return false;
}

const BLOCK_SCALAR_END = /:\s*[|>][+-]?\d*\s*$/;

/**
 * Projects a Playwright ARIA snapshot string: keeps role/name/ref/states/errors and
 * collapses static non-interactive branches into `… (N static nodes folded)` markers.
 * Pure and idempotent: projecting an already projected snapshot is a no-op.
 * @returns {{ text: string, changed: boolean, stats: { inputChars: number, outputChars: number, inputLines: number, outputLines: number, foldedNodes: number } }}
 */
export function projectAriaSnapshot(text, options = {}) {
  const input = String(text ?? '');
  const lines = input.split('\n');
  const entries = [];
  const stack = [];
  const roots = [];
  let nodesDropped = 0;
  let activeScalar = null;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (activeScalar) {
      if (line.trim() === '') {
        activeScalar.lastLineIndex = i;
        entries.push({ kind: 'continuation', owner: activeScalar, raw: line, index: i });
        continue;
      }
      const lineIndent = line.length - line.trimStart().length;
      if (lineIndent > activeScalar.indent) {
        activeScalar.lastLineIndex = i;
        if (ERROR_PATTERN.test(line)) {
          activeScalar.hasError = true;
          activeScalar.kept = true;
        }
        entries.push({ kind: 'continuation', owner: activeScalar, raw: line, index: i });
        continue;
      }
      activeScalar = null;
    }
    if (FOLD_MARKER.test(line)) {
      entries.push({ kind: 'meta', raw: line, index: i });
      continue;
    }
    if (line.trim() === '') {
      entries.push({ kind: 'empty', raw: line, index: i });
      continue;
    }
    const parsed = parseNodeLine(line);
    if (!parsed) {
      entries.push({ kind: 'meta', raw: line, index: i });
      continue;
    }
    while (stack.length > 0 && stack[stack.length - 1].indent >= parsed.indent) stack.pop();
    const parent = stack.length > 0 ? stack[stack.length - 1] : null;
    const node = {
      kind: 'node',
      raw: line,
      index: i,
      lastLineIndex: i,
      ...parsed,
      parent,
      children: [],
      kept: ownKept(parsed),
      counted: false,
    };
    if (parent) parent.children.push(node);
    else roots.push(node);
    stack.push(node);
    entries.push(node);
    if (BLOCK_SCALAR_END.test(parsed.rest)) activeScalar = node;
  }

  const markKeptUp = (node) => {
    let kept = node.kept;
    for (const child of node.children) {
      if (markKeptUp(child)) kept = true;
    }
    node.kept = kept;
    return kept;
  };
  for (const root of roots) markKeptUp(root);

  const countNodes = (node) => {
    if (node.counted) return node.nodeCount;
    node.counted = true;
    let total = 1;
    let end = Math.max(node.index, node.lastLineIndex) + 1;
    for (const child of node.children) {
      total += countNodes(child);
      end = Math.max(end, child.endIndex);
    }
    node.nodeCount = total;
    node.endIndex = end;
    return total;
  };
  for (const root of roots) countNodes(root);

  const out = [];
  let skipUntilIndex = -1;
  for (const entry of entries) {
    if (entry.index < skipUntilIndex) continue;
    if (entry.kind === 'empty') continue; // snapshots are pure indentation trees
    if (entry.kind === 'continuation') {
      if (entry.owner.kept) out.push(entry.raw);
      continue;
    }
    if (entry.kind === 'meta') {
      out.push(entry.raw);
      continue;
    }
    if (entry.kept) {
      out.push(entry.raw);
      continue;
    }
    if (entry.parent === null || entry.parent.kept) {
      // Top of a dropped branch: one marker replaces the whole static subtree.
      const total = entry.nodeCount;
      nodesDropped += total;
      out.push(`${' '.repeat(entry.indent)}… (${total} static ${total === 1 ? 'node' : 'nodes'} folded)`);
      skipUntilIndex = Math.max(skipUntilIndex, entry.endIndex);
    }
  }

  const projected = out.join('\n');
  return {
    text: projected,
    changed: projected !== input,
    stats: {
      inputChars: input.length,
      outputChars: projected.length,
      inputLines: lines.length,
      outputLines: out.length,
      foldedNodes: nodesDropped,
    },
  };
}

/**
 * Projects every ARIA snapshot found in an arbitrary JSON-serializable value
 * (string, array, or nested object). Everything else is returned untouched.
 * @returns {{ value: any, changed: boolean, kind: string|null, stats: { beforeChars: number, afterChars: number, foldedNodes: number } }}
 */
export function projectPayload(value, options = {}) {
  const stats = { beforeChars: 0, afterChars: 0, foldedNodes: 0 };
  let changed = false;
  let kind = null;
  // Memoizes node -> projected copy: a shared object or array is projected once and
  // every later occurrence receives the projected copy, never the raw original.
  const memo = new WeakMap();

  // Every visit returns { value, changed } so a back-reference can hand out the projected
  // copy without counting as a change by itself.
  const visit = (node) => {
    if (typeof node === 'string') {
      if (!isAriaSnapshot(node)) return { value: node, changed: false };
      const res = projectAriaSnapshot(node, options);
      if (!res.changed) return { value: node, changed: false };
      changed = true;
      kind = kind ?? 'aria';
      stats.beforeChars += res.stats.inputChars;
      stats.afterChars += res.stats.outputChars;
      stats.foldedNodes += res.stats.foldedNodes;
      return { value: res.text, changed: true };
    }
    if (Array.isArray(node) || (node && typeof node === 'object')) {
      const seen = memo.get(node);
      if (seen) {
        // Back-reference into a node still being traversed: point at its projected copy so
        // the cycle never resolves to the raw original. Finished nodes report whether they
        // actually changed, so a shared object keeps being projected at every occurrence.
        if (!seen.done) return { value: seen.copy, changed: false };
        return { value: seen.changed ? seen.copy : node, changed: seen.changed };
      }
      const isArray = Array.isArray(node);
      const rec = { copy: isArray ? node.slice() : { ...node }, changed: false, done: false };
      // Memoize the projected copy BEFORE visiting children (cycle-safe).
      memo.set(node, rec);
      const entries = isArray ? node.map((child, i) => [i, child]) : Object.entries(node);
      for (const [key, child] of entries) {
        const next = visit(child);
        if (next.changed) rec.changed = true;
        // Back-references point at the projected copy, so assigning them keeps the cycle
        // inside the projected graph without counting as a change by itself.
        if (next.value !== child) rec.copy[key] = next.value;
      }
      rec.done = true;
      return { value: rec.changed ? rec.copy : node, changed: rec.changed };
    }
    return { value: node, changed: false };
  };

  const projected = visit(value).value;
  return { value: projected, changed, kind, stats };
}

/** Explicit opt-in alias for hosts, scripts and library callers. */
export function projectResponse(value, options = {}) {
  return projectPayload(value, options);
}

/**
 * Applies projection at the LLM-facing envelope boundary (after redaction).
 * The envelope gains a `projection` block describing what was folded so the view is
 * never silently lossy; the raw redacted payload is kept in the spill by the caller.
 * @returns {{ envelope: object, changed: boolean, projection: object|null }}
 */
export function projectEnvelopeResult(envelope) {
  if (!envelope || typeof envelope !== 'object' || !Object.hasOwn(envelope, 'result')) {
    return { envelope, changed: false, projection: null };
  }
  const res = projectPayload(envelope.result);
  if (!res.changed) return { envelope, changed: false, projection: null };
  const projection = {
    kind: res.kind ?? 'aria',
    beforeChars: res.stats.beforeChars,
    afterChars: res.stats.afterChars,
    foldedNodes: res.stats.foldedNodes,
  };
  return {
    envelope: { ...envelope, result: res.value, projection },
    changed: true,
    projection,
  };
}
