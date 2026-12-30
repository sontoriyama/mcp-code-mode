// Host side of the killable inline runner (v2.10.0, round 1).
// Starts one worker per run, answers its capability messages with the caller's scoped
// registry, state, spill and exec helpers, and terminates it on timeout or abort so a
// synchronous infinite loop or a crashing timer can never take the host down.
import { MessageChannel, Worker } from 'node:worker_threads';
import { captureCallScope } from './audit.mjs';
import { captureCacheStatsScope } from './cache.mjs';
import { ToolCallError } from './core.mjs';
import { serializeErrorPayload } from './inline-worker-errors.mjs';

const WORKER_URL = new URL('./inline-worker.mjs', import.meta.url);

// Registry members that are synchronous in-process (local helpers, not upstream calls).
function isSyncToolPath(path) {
  if (path.length === 1) return path[0] === 'describe';
  return path.length === 3 && path[0] === 'mcp' && ['list', 'close', 'describe'].includes(path[2]);
}

export function serializeHostError(err) {
  return serializeErrorPayload(err, (e) => e instanceof ToolCallError);
}

function collectMethods(obj) {
  const names = new Set();
  for (let o = obj; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const k of Object.getOwnPropertyNames(o)) {
      if (k === 'constructor') continue;
      let value;
      try {
        value = obj[k]; // a helper with a throwing getter must not stop the worker from starting
      } catch {
        continue;
      }
      if (typeof value === 'function') names.add(k);
    }
  }
  return [...names];
}

function cloneable(value) {
  try {
    structuredClone(value);
    return value;
  } catch {
    try {
      const text = JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v));
      return text === undefined ? undefined : JSON.parse(text);
    } catch {
      return String(value);
    }
  }
}

// The worker's non-cloneable fallback sends JSON text. The worker already applied the run's
// redaction policy to the typed value before serializing it, so the host parses the text as-is
// (no type revival: ordinary user objects that look like `{$type:...}` stay ordinary objects
// and Map entries keep their serialized form without collapsing distinct keys).

function resolvePath(root, path) {
  let parent = null;
  let node = root;
  for (const segment of path) {
    if (node === undefined || node === null) return { parent, node: undefined };
    parent = node;
    node = node[segment];
  }
  return { parent, node };
}

/** True when `args` can be handed to a worker unchanged. */
export function canCloneArgs(args) {
  try {
    structuredClone(args);
    return true;
  } catch {
    return false;
  }
}

/**
 * Run `source` (code mode) or `programPath` (file mode) in a fresh worker.
 * Resolves with the program result; rejects with a revived error (via `reviveError`),
 * or with `signal.reason` when the run signal aborts (timeout or caller cancel).
 */
export function runInWorker({
  source,
  programPath,
  args,
  label,
  moduleSyntaxRe,
  registry,
  state,
  spill,
  execTool,
  execJson,
  execResult,
  listTools,
  callTool,
  signal,
  logs,
  timeoutMs,
  reviveError,
  onMeta,
  redact,
  redactPatterns,
  onWorkerRedactionCount,
  policyMode = 'default',
}) {
  const normalizedTimeoutMs = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 120_000;
  return new Promise((resolveRun, rejectRun) => {
    if (signal?.aborted) {
      rejectRun(signal.reason ?? new Error('aborted'));
      return;
    }
    const syncBuffer = new SharedArrayBuffer(4);
    const syncFlag = new Int32Array(syncBuffer);
    const { port1, port2 } = new MessageChannel();
    const spillMethods = spill ? collectMethods(spill) : [];
    const stateMethods = state ? ['get', 'set', 'delete', 'keys', 'clear', 'has'].filter((k) => typeof state[k] === 'function') : [];

    // Worker events can land outside the caller's async context (observed on Bun 1.4.5), which
    // would hide cache stats and noCache flags from the host helpers, so re-enter the scopes.
    const runCacheScope = captureCacheStatsScope();
    const runCallScope = captureCallScope();
    const inRunScope = (fn) => runCallScope(() => runCacheScope(fn));

    const worker = new Worker(WORKER_URL, {
      workerData: {
        source: String(source ?? ''),
        programPath,
        args,
        label,
        moduleSyntaxRe: { source: moduleSyntaxRe.source, flags: moduleSyntaxRe.flags },
        syncBuffer,
        syncPort: port2,
        spillDir: typeof spill?.dir === 'string' ? spill.dir : undefined,
        spillMethods,
        stateMethods,
        timeoutMs: normalizedTimeoutMs,
        hasListTools: typeof listTools === 'function',
        hasCallTool: typeof callTool === 'function',
        redactEnabled: redact !== false,
        redactPatterns: Array.isArray(redactPatterns) ? redactPatterns : [],
        policyMode,
      },
      transferList: [port2],
      stdout: true,
      stderr: false,
      // Never inherit the host's flags: test runners and profilers pass flags a worker rejects
      // (ERR_WORKER_INVALID_EXEC_ARGV), and --input-type breaks the worker entry point.
      execArgv: [],
    });

    let settled = false;
    const activeRpcs = new Map();
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      for (const rpcController of activeRpcs.values()) {
        if (!rpcController.signal.aborted) rpcController.abort(new Error('run finished'));
      }
      activeRpcs.clear();
      port1.removeAllListeners();
      worker.removeAllListeners('message');
      worker.removeAllListeners('error');
      worker.removeAllListeners('exit');
      worker.stdout?.destroy();
      port1.close();
      worker.terminate().catch(() => {});
      fn(value);
    };
    const onAbort = () => settle(rejectRun, signal.reason ?? new Error('aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });

    worker.stdout.on('data', (chunk) => { if (!settled) logs.push(chunk.toString('utf8')); });

    const handleSync = (req) => {
      switch (req.op) {
        case 'toolInfo': {
          const { node } = resolvePath(registry, req.path);
          if (typeof node === 'function') return { kind: 'function', ...(isSyncToolPath(req.path) ? { sync: true } : {}) };
          if (node !== null && typeof node === 'object') return { kind: 'object' };
          return { kind: 'value', value: cloneable(node) };
        }
        case 'toolKeys': {
          const { node } = resolvePath(registry, req.path);
          return node !== null && (typeof node === 'object' || typeof node === 'function')
            ? Reflect.ownKeys(node).filter((k) => typeof k === 'string')
            : [];
        }
        case 'toolSync': {
          const { parent, node } = resolvePath(registry, req.path);
          if (typeof node !== 'function') throw new TypeError(`${['tools', ...req.path].join('.')} is not a function`);
          return Reflect.apply(node, parent, req.args);
        }
        case 'state':
          if (!stateMethods.includes(req.method)) throw new TypeError(`codemode: unknown state method "${req.method}"`);
          return state[req.method](...req.args);
        case 'spill':
          if (!spillMethods.includes(req.method)) throw new TypeError(`codemode: unknown spill method "${req.method}"`);
          return spill[req.method](...req.args);
        case 'listTools':
          return listTools(...req.args);
        default:
          throw new TypeError(`codemode: unknown host operation "${req.op}"`);
      }
    };
    const replySync = (reply) => {
      try {
        port1.postMessage(reply);
      } catch (err) {
        try {
          port1.postMessage({ ok: false, error: serializeHostError(err) });
        } catch {
          // The payload itself cannot cross the port; the worker still has to be released below.
        }
      }
      // Always release the worker: a lost notify would leave its syncCall waiting for the deadline.
      Atomics.store(syncFlag, 0, 1);
      Atomics.notify(syncFlag, 0);
    };
    port1.on('message', (req) => {
      let value;
      try {
        value = inRunScope(() => handleSync(req));
      } catch (err) {
        replySync({ ok: false, error: serializeHostError(err) });
        return;
      }
      if (value && typeof value.then === 'function') {
        value.then(
          (v) => replySync({ ok: true, value: cloneable(v), isPromise: true }),
          (err) => replySync({ ok: false, error: serializeHostError(err) }),
        );
        return;
      }
      replySync({ ok: true, value: cloneable(value) });
    });

    // A real AbortSignal cannot cross the worker port, so the guest sends `rpcCancel` instead.
    // Attach the per-RPC controller to the host helper while preserving an invalid `opts.signal`
    // so the host still rejects it exactly like the in-process path.
    const attachRpcSignal = (args, rpcSignal, optsIndex) => {
      if (!rpcSignal) return args;
      const copy = args.slice();
      const opts = copy[optsIndex];
      if (opts === undefined || opts === null) {
        copy[optsIndex] = { signal: rpcSignal };
      } else if (typeof opts === 'object' && !Array.isArray(opts)) {
        if (opts.signal !== undefined && opts.signal !== null) return copy;
        copy[optsIndex] = { ...opts, signal: rpcSignal };
      }
      return copy;
    };

    const handleAsync = async (msg, rpcSignal) => {
      switch (msg.op) {
        case 'tool': {
          const { parent, node } = resolvePath(registry, msg.path);
          if (typeof node !== 'function') {
            throw new TypeError(`${['tools', ...msg.path].join('.')} is not a function`);
          }
          return Reflect.apply(node, parent, msg.args);
        }
        case 'execTool':
          return execTool(...attachRpcSignal(msg.args, rpcSignal, 3));
        case 'execJson':
          return execJson(...attachRpcSignal(msg.args, rpcSignal, 3));
        case 'execResult':
          return execResult(...attachRpcSignal(msg.args, rpcSignal, 3));
        case 'callTool':
          return callTool(...attachRpcSignal(msg.args, rpcSignal, 2));
        default:
          throw new TypeError(`codemode: unknown host operation "${msg.op}"`);
      }
    };

    worker.on('message', (msg) => {
      if (settled || !msg || typeof msg !== 'object') return;
      if (msg.type === 'log') {
        logs.push(msg.line);
      } else if (msg.type === 'meta') {
        onMeta?.(msg);
      } else if (msg.type === 'rpcCancel') {
        const rpcController = activeRpcs.get(msg.id);
        if (rpcController && !rpcController.signal.aborted) {
          rpcController.abort(new Error('call aborted'));
        }
      } else if (msg.type === 'rpc') {
        const rpcController = new AbortController();
        activeRpcs.set(msg.id, rpcController);
        inRunScope(() => handleAsync(msg, rpcController.signal)).then(
          (value) => {
            activeRpcs.delete(msg.id);
            return { type: 'rpcResult', id: msg.id, ok: true, value: cloneable(value) };
          },
          (err) => {
            activeRpcs.delete(msg.id);
            return { type: 'rpcResult', id: msg.id, ok: false, error: serializeHostError(err) };
          },
        ).then((reply) => {
          if (!settled) worker.postMessage(reply);
        });
      } else if (msg.type === 'done') {
        if (Number.isInteger(msg.workerRedactionCount) && msg.workerRedactionCount > 0) {
          onWorkerRedactionCount?.(msg.workerRedactionCount);
        }
        if (msg.ok && msg.serializationError) {
          const revived = reviveError(msg.serializationError);
          settle(resolveRun, { toJSON() { throw revived; } });
        } else if (msg.ok && typeof msg.valueText === 'string') {
          // Non-cloneable result: the worker redacted the typed value and sent JSON text.
          // The text has the size of the structured clone it replaces; no extra cap is applied
          // here so the worker and in-process paths bound the result identically later.
          let parsed;
          try {
            parsed = JSON.parse(msg.valueText);
          } catch {
            settle(rejectRun, new Error('codemode: worker result could not be parsed (invalid JSON text)'));
            return;
          }
          settle(resolveRun, parsed);
        } else if (msg.ok) settle(resolveRun, msg.value);
        else settle(rejectRun, reviveError(msg.error));
      }
    });
    worker.on('error', (err) => settle(rejectRun, reviveError(serializeHostError(err))));
    worker.on('exit', (code) => settle(rejectRun, new Error(`program worker exited with code ${code} before finishing`)));
  });
}
