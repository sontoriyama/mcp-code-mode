// Official opt-in Level B plugin: chrome-devtools (network & console trace slimmer).
// Load explicitly with: --plugin-dir examples/plugins/chrome-devtools
// Zero external dependencies; Node.js >=20 ESM. Side-effect free on import.

export const apiVersion = 1;
export const capabilities = Object.freeze({ requiresExec: false, requiresNetwork: false });
export const name = 'chromeDevtools';

const SLOW_REQUEST_MS = 1000;
const MAX_KEPT_FRAMES = 3;

function serializedLen(value) {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

function getRequestList(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
  if (Array.isArray(node.requests) && node.requests.length > 0) {
    const sample = node.requests[0];
    if (sample && typeof sample === 'object' && ('url' in sample) && ('status' in sample || 'failed' in sample)) {
      return { key: 'requests', items: node.requests };
    }
  }
  if (Array.isArray(node.entries) && node.entries.length > 0) {
    const sample = node.entries[0];
    if (sample && typeof sample === 'object' && ('url' in sample || sample.request?.url) && ('status' in sample || sample.response?.status !== undefined)) {
      return { key: 'entries', items: node.entries };
    }
  }
  return null;
}

function isNetworkTraceObject(node) {
  return getRequestList(node) !== null;
}

function projectNetworkTrace(node, options = {}) {
  const inputChars = serializedLen(node);
  const found = getRequestList(node);
  if (!found) {
    return { value: node, changed: false, stats: { inputChars, outputChars: inputChars, foldedNodes: 0 } };
  }
  const slowMs = Number.isFinite(options?.slowRequestMs) ? options.slowRequestMs : SLOW_REQUEST_MS;
  const anomalies = [];
  let foldedNormal = 0;

  for (const raw of found.items) {
    const url = raw?.url ?? raw?.request?.url ?? '';
    const method = raw?.method ?? raw?.request?.method ?? 'GET';
    const status = Number.isFinite(raw?.status) ? raw.status : (Number.isFinite(raw?.response?.status) ? raw.response.status : 0);
    const durationMs = Number.isFinite(raw?.durationMs) ? raw.durationMs : (Number.isFinite(raw?.time) ? raw.time : 0);
    const failed = raw?.failed === true || status >= 400 || status === 0;
    const slow = durationMs > slowMs;
    if (failed || slow) {
      anomalies.push({
        method,
        url,
        status,
        ...(durationMs > 0 ? { durationMs: Math.round(durationMs) } : {}),
        ...(raw?.errorText ? { error: String(raw.errorText).slice(0, 200) } : {}),
      });
    } else {
      foldedNormal += 1;
    }
  }

  const out = {
    totalRequests: found.items.length,
    foldedNormal2xx: foldedNormal,
    anomalies,
  };
  const outputChars = serializedLen(out);
  if (outputChars >= inputChars) {
    return { value: node, changed: false, stats: { inputChars, outputChars: inputChars, foldedNodes: 0 } };
  }
  return { value: out, changed: true, stats: { inputChars, outputChars, foldedNodes: foldedNormal } };
}

function getConsoleList(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
  if (Array.isArray(node.messages) && node.messages.length > 0) {
    const sample = node.messages[0];
    if (sample && typeof sample === 'object' && ('text' in sample || 'message' in sample) && ('level' in sample || 'type' in sample)) {
      return node.messages;
    }
  }
  return null;
}

function isConsoleLogObject(node) {
  return getConsoleList(node) !== null;
}

function projectConsoleLogs(node) {
  const inputChars = serializedLen(node);
  const items = getConsoleList(node);
  if (!items) {
    return { value: node, changed: false, stats: { inputChars, outputChars: inputChars, foldedNodes: 0 } };
  }
  const dedup = new Map();
  for (const item of items) {
    const level = item?.level ?? item?.type ?? 'log';
    const text = String(item?.text ?? item?.message ?? '');
    const key = `${level}:${text}`;
    const existing = dedup.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      const stack = Array.isArray(item?.stackTrace)
        ? item.stackTrace.slice(0, MAX_KEPT_FRAMES)
        : (typeof item?.stack === 'string' ? item.stack.split('\n').slice(0, MAX_KEPT_FRAMES) : undefined);
      dedup.set(key, {
        level,
        text: text.slice(0, 300),
        count: 1,
        ...(stack && stack.length > 0 ? { topFrames: stack } : {}),
      });
    }
  }
  const unique = [...dedup.values()];
  const folded = items.length - unique.length;
  const out = {
    totalMessages: items.length,
    uniqueMessages: unique.length,
    messages: unique,
  };
  const outputChars = serializedLen(out);
  if (outputChars >= inputChars) {
    return { value: node, changed: false, stats: { inputChars, outputChars: inputChars, foldedNodes: 0 } };
  }
  return { value: out, changed: true, stats: { inputChars, outputChars, foldedNodes: folded } };
}

export const projectors = [
  {
    name: 'devtools-network',
    match: isNetworkTraceObject,
    project: projectNetworkTrace,
  },
  {
    name: 'devtools-console',
    match: isConsoleLogObject,
    project: projectConsoleLogs,
  },
];

export default { apiVersion, capabilities, name, projectors };
