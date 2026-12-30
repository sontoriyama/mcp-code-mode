// B5: bounded per-run trace of nested tool calls.
// Rows are { alias, tool, durationMs, bytesIn, bytesOut, spilled }; only the N
// slowest rows are kept while the summary aggregates every completed call, so a
// program with hundreds of calls still reports honest totals in a small envelope.
export const DEFAULT_CALL_TRACE_LIMIT = 20;

function payloadBytes(value) {
  if (value === undefined || value === null) return 0;
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
  } catch {
    return 0;
  }
}

function hasSpillRef(value) {
  return Boolean(value && typeof value === 'object' && (value.spill?.path || value.spillPath));
}

function splitName(name) {
  const key = String(name);
  const dot = key.lastIndexOf('.');
  return dot > 0 ? { alias: key.slice(0, dot), tool: key.slice(dot + 1) } : { alias: '', tool: key };
}

const round3 = (ms) => Number(ms.toFixed(3));
const byDuration = (a, b) => b.durationMs - a.durationMs
  || (a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0)
  || (a.tool < b.tool ? -1 : a.tool > b.tool ? 1 : 0);

export function createCallTrace({ limit = DEFAULT_CALL_TRACE_LIMIT } = {}) {
  const maxRows = Number.isSafeInteger(limit) && limit >= 0 ? limit : DEFAULT_CALL_TRACE_LIMIT;
  const now = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());
  const pending = new Map();
  let rows = [];
  let total = 0;
  let bytesIn = 0;
  let bytesOut = 0;
  let spilled = 0;
  let durationMs = 0;

  // Queues per tool name: concurrent calls of the same tool complete in any order.
  // Callers that keep the token from begin() pair each completion/cancellation
  // with its exact entry; legacy callers without a token fall back to the oldest.
  function begin(name, input) {
    if (maxRows === 0) return null;
    const key = String(name);
    const entry = { start: now(), bytesIn: payloadBytes(input) };
    const queue = pending.get(key);
    if (queue) queue.push(entry);
    else pending.set(key, [entry]);
    return entry;
  }

  // Only completed calls are traced: a call that throws leaves no row, so the
  // aggregate never claims a payload size it never saw.
  function end(name, value, token) {
    if (maxRows === 0) return;
    const key = String(name);
    const queue = pending.get(key);
    if (!queue || queue.length === 0) return;
    let entry;
    if (token !== undefined && token !== null) {
      const idx = queue.indexOf(token);
      if (idx === -1) return;
      [entry] = queue.splice(idx, 1);
    } else {
      entry = queue.shift();
    }
    if (queue.length === 0) pending.delete(key);
    const elapsed = Math.max(0.001, now() - entry.start);
    const out = payloadBytes(value);
    const didSpill = hasSpillRef(value);
    total += 1;
    bytesIn += entry.bytesIn;
    bytesOut += out;
    durationMs += elapsed;
    if (didSpill) spilled += 1;
    const { alias, tool } = splitName(key);
    rows.push({ alias, tool, durationMs: round3(elapsed), bytesIn: entry.bytesIn, bytesOut: out, spilled: didSpill });
    if (rows.length > maxRows) {
      rows = rows.slice().sort(byDuration).slice(0, maxRows);
    }
  }

  function cancel(name, token) {
    if (maxRows === 0) return;
    const key = String(name);
    const queue = pending.get(key);
    if (!queue || queue.length === 0) return;
    if (token !== undefined && token !== null) {
      const idx = queue.indexOf(token);
      if (idx === -1) return;
      queue.splice(idx, 1);
    } else {
      queue.shift();
    }
    if (queue.length === 0) pending.delete(key);
  }

  function snapshot() {
    if (maxRows === 0) return { calls: [], summary: null };
    const calls = rows.slice().sort(byDuration);
    return {
      calls,
      summary: {
        total,
        limit: maxRows,
        omitted: Math.max(0, total - calls.length),
        durationMs: round3(durationMs),
        bytesIn,
        bytesOut,
        spilled,
      },
    };
  }

  return { begin, end, cancel, snapshot };
}
