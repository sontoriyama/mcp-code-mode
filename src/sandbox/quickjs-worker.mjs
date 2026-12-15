// Worker thread entrypoint for QuickJS-WASM sandbox execution.
// Isolates synchronous C/WASM execution (including GC thrashing) off the main
// Node.js event loop so the host watchdog can always hard-kill via worker.terminate().
import { parentPort } from 'node:worker_threads';
import { createSpillHelper } from '../executor.mjs';
import {
  executeInQuickJSInProcess,
  reviveWorkerError,
  serializeWorkerError,
} from './quickjs-runner.mjs';

if (!parentPort) {
  throw new Error('quickjs-worker.mjs must be run inside a worker_threads Worker');
}

const activeRuns = new Map();
let nextReqId = 1;

function sendRpc(runId, pendingRpcs, type, payload, signal) {
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'aborted')));
  }
  const reqId = nextReqId++;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      pendingRpcs.delete(reqId);
      reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'aborted')));
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    pendingRpcs.set(reqId, {
      resolve: (val) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      reject: (err) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    });
    parentPort.postMessage({ type, runId, reqId, ...payload });
  });
}

parentPort.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'rpcResult') {
    const runState = activeRuns.get(msg.runId);
    if (!runState) return;
    const pending = runState.pendingRpcs.get(msg.reqId);
    if (!pending) return;
    runState.pendingRpcs.delete(msg.reqId);
    if (msg.ok) {
      pending.resolve(msg.value);
    } else {
      pending.reject(reviveWorkerError(msg.error, runState.label));
    }
    return;
  }

  if (msg.type === 'abort') {
    const runState = activeRuns.get(msg.runId);
    if (!runState) return;
    runState.controller.abort(msg.reason ? reviveWorkerError(msg.reason, runState.label) : new Error('aborted'));
    return;
  }

  if (msg.type !== 'run') return;

  const { runId, payload } = msg;
  const {
    source,
    args,
    label = 'inline',
    maxChars,
    timeoutMs,
    sandboxOptions = {},
    spillConfig = null,
    interruptBuffer = null,
  } = payload;

  const controller = new AbortController();
  const pendingRpcs = new Map();
  activeRuns.set(runId, { controller, pendingRpcs, label });

  const interruptFlag = interruptBuffer ? new Int32Array(interruptBuffer) : null;
  let lastImplicitSpillRead = null;
  let explicitSpillCleared = false;
  let disposeClean = true;

  const runSpill = spillConfig
    ? createSpillHelper(spillConfig, {
      onImplicitRead: (info) => {
        lastImplicitSpillRead = info;
        explicitSpillCleared = false;
      },
      onExplicitRead: () => {
        lastImplicitSpillRead = null;
        explicitSpillCleared = true;
      },
    })
    : undefined;

  const callTool = (name, params, opts) => {
    const { signal: callSignal, ...restOpts } = opts && typeof opts === 'object' ? opts : {};
    return sendRpc(runId, pendingRpcs, 'callTool', { name, params, opts: restOpts }, callSignal ?? controller.signal);
  };

  const listTools = (filter) => sendRpc(runId, pendingRpcs, 'listTools', { filter }, controller.signal);

  const logs = [];
  try {
    const result = await executeInQuickJSInProcess({
      source,
      args,
      callTool,
      listTools,
      spill: runSpill,
      logs,
      timeoutMs,
      signal: controller.signal,
      label,
      maxChars,
      sandboxOptions,
      interruptFlag,
      onLog: (line) => {
        parentPort.postMessage({ type: 'log', runId, line });
      },
      onDisposeStatus: (clean) => {
        disposeClean = clean;
      },
    });
    parentPort.postMessage({
      type: 'done',
      runId,
      ok: true,
      result,
      lastImplicitSpillRead,
      explicitSpillCleared,
      clean: disposeClean,
    });
  } catch (err) {
    parentPort.postMessage({
      type: 'done',
      runId,
      ok: false,
      error: serializeWorkerError(err),
      lastImplicitSpillRead,
      explicitSpillCleared,
      clean: disposeClean,
    });
  } finally {
    for (const pending of pendingRpcs.values()) {
      pending.reject(new Error('QuickJS worker run finished'));
    }
    pendingRpcs.clear();
    activeRuns.delete(runId);
  }
});
