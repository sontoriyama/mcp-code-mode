// Host-side Worker thread manager & two-layer watchdog for QuickJS-WASM.
// Layer 1 (soft-cancel): SharedArrayBuffer Int32Array polled by QuickJS interruptHandler (<1ms).
// Layer 2 (hard-kill): worker.terminate() after a short grace period if WASM is stuck in
// synchronous C/GC thrashing and cannot reach a JS bytecode boundary.
import { MessageChannel, Worker } from 'node:worker_threads';
import { mergeSignals } from '../core.mjs';
import { ExecutionTimeoutError } from '../executor.mjs';
import { applySessionStateRpc } from '../session-state.mjs';
import { resolveConfinedQuickJSCwd, reviveWorkerError, serializeWorkerError } from './quickjs-runner.mjs';

const WORKER_URL = new URL('./quickjs-worker.mjs', import.meta.url);
const DEFAULT_HARD_KILL_GRACE_MS = 75;
const DEFAULT_MAX_WORKERS = 2;
const DEFAULT_MAX_RUNS_PER_WORKER = 200;

function runOnWorker(worker, {
  source,
  args,
  callTool,
  listTools,
  execTool = null,
  execJson = null,
  execResult = null,
  allowExec = false,
  logs,
  timeoutMs,
  signal,
  label = 'inline',
  maxChars,
  sandboxOptions = {},
  spillConfig = null,
  sessionState = null,
  onImplicitSpillRead,
  onExplicitRead,
}) {
  const enableExec = Boolean(allowExec && typeof execTool === 'function');
  const runId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const interruptBuffer = new SharedArrayBuffer(4);
  const interruptFlag = new Int32Array(interruptBuffer);
  Atomics.store(interruptFlag, 0, 0);

  let stateSyncBuffer = null;
  let stateSyncFlag = null;
  let stateHostPort = null;
  let stateWorkerPort = null;
  if (sessionState) {
    stateSyncBuffer = new SharedArrayBuffer(4);
    stateSyncFlag = new Int32Array(stateSyncBuffer);
    Atomics.store(stateSyncFlag, 0, 0);
    const channel = new MessageChannel();
    stateHostPort = channel.port1;
    stateWorkerPort = channel.port2;
    stateHostPort.unref?.();
  }

  const graceMs = Number.isInteger(sandboxOptions?.hardKillGraceMs) && sandboxOptions.hardKillGraceMs >= 0
    ? sandboxOptions.hardKillGraceMs
    : DEFAULT_HARD_KILL_GRACE_MS;

  const rpcController = new AbortController();
  const inflightExecs = new Map();
  let settled = false;
  let hardKilled = false;
  let softCancelled = false;
  let cancelError = null;
  let timeoutTimer = null;
  let graceTimer = null;
  let signalListener = null;

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
      if (signalListener && signal) {
        signal.removeEventListener('abort', signalListener);
        signalListener = null;
      }
      worker.off('message', onMessage);
      worker.off('error', onError);
      worker.off('exit', onExit);
      if (stateSyncFlag) {
        Atomics.store(stateSyncFlag, 0, 2);
        Atomics.notify(stateSyncFlag, 0, 1);
      }
      try { stateHostPort?.close(); } catch {}
      stateHostPort = null;
      try { stateWorkerPort?.close(); } catch {}
      stateWorkerPort = null;
      if (!rpcController.signal.aborted) {
        rpcController.abort(new Error('run finished'));
      }
      for (const ctrl of inflightExecs.values()) {
        if (!ctrl.signal.aborted) ctrl.abort(new Error('run finished'));
      }
      inflightExecs.clear();
    };

    const finishReject = (err, { clean = false, poisoned = false } = {}) => {
      if (settled) return;
      settled = true;
      cleanup();
      err._workerMeta = { clean, poisoned, hardKilled };
      reject(err);
    };

    const finishResolve = (value, { clean = true } = {}) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ value, clean });
    };

    const triggerCancel = (err) => {
      if (settled || softCancelled) return;
      softCancelled = true;
      cancelError = err;
      Atomics.store(interruptFlag, 0, 1);
      if (stateSyncFlag) {
        Atomics.store(stateSyncFlag, 0, 2);
        Atomics.notify(stateSyncFlag, 0, 1);
      }
      if (!rpcController.signal.aborted) {
        rpcController.abort(err);
      }
      try {
        worker.postMessage({ type: 'abort', runId, reason: serializeWorkerError(err) });
      } catch {}

      graceTimer = setTimeout(() => {
        if (settled) return;
        hardKilled = true;
        Promise.resolve(worker.terminate()).catch(() => {});
        finishReject(err, { clean: false, poisoned: true });
      }, graceMs);
      graceTimer.unref?.();
    };

    const onMessage = (msg) => {
      if (!msg || typeof msg !== 'object' || msg.runId !== runId) return;

      if (msg.type === 'log') {
        if (Array.isArray(logs)) logs.push(msg.line);
        return;
      }

      if (msg.type === 'state') {
        if (settled || !stateHostPort || !stateSyncFlag) return;
        if (softCancelled) {
          Atomics.store(stateSyncFlag, 0, 2);
          Atomics.notify(stateSyncFlag, 0, 1);
          return;
        }
        let reply;
        try {
          const value = applySessionStateRpc(sessionState, {
            op: msg.op,
            key: msg.key,
            valueJson: msg.valueJson,
          });
          reply = { reqId: msg.reqId, ok: true, value };
        } catch (err) {
          reply = { reqId: msg.reqId, ok: false, error: serializeWorkerError(err) };
        }
        try {
          stateHostPort.postMessage(reply);
          Atomics.store(stateSyncFlag, 0, 1);
          Atomics.notify(stateSyncFlag, 0, 1);
        } catch {
          Atomics.store(stateSyncFlag, 0, 2);
          Atomics.notify(stateSyncFlag, 0, 1);
        }
        return;
      }

      if (msg.type === 'callTool') {
        Promise.resolve()
          .then(async () => {
            if (typeof callTool !== 'function') {
              throw new Error('callTool is not available in this execution');
            }
            return await callTool(msg.name, msg.params, {
              ...(msg.opts && typeof msg.opts === 'object' ? msg.opts : {}),
              signal: rpcController.signal,
            });
          })
          .then(
            (value) => {
              if (!settled) {
                try {
                  worker.postMessage({ type: 'rpcResult', runId, reqId: msg.reqId, ok: true, value });
                } catch (cloneErr) {
                  try {
                    worker.postMessage({ type: 'rpcResult', runId, reqId: msg.reqId, ok: false, error: serializeWorkerError(cloneErr) });
                  } catch {}
                }
              }
            },
            (err) => {
              if (!settled) {
                try { worker.postMessage({ type: 'rpcResult', runId, reqId: msg.reqId, ok: false, error: serializeWorkerError(err) }); } catch {}
              }
            },
          );
        return;
      }

      if (msg.type === 'listTools') {
        Promise.resolve()
          .then(async () => (typeof listTools === 'function' ? await listTools(msg.filter) : []))
          .then(
            (value) => {
              if (!settled) {
                try {
                  worker.postMessage({ type: 'rpcResult', runId, reqId: msg.reqId, ok: true, value });
                } catch (cloneErr) {
                  try {
                    worker.postMessage({ type: 'rpcResult', runId, reqId: msg.reqId, ok: false, error: serializeWorkerError(cloneErr) });
                  } catch {}
                }
              }
            },
            (err) => {
              if (!settled) {
                try { worker.postMessage({ type: 'rpcResult', runId, reqId: msg.reqId, ok: false, error: serializeWorkerError(err) }); } catch {}
              }
            },
          );
        return;
      }

      if (msg.type === 'rpcCancel') {
        const ctrl = inflightExecs.get(msg.reqId);
        if (ctrl && !ctrl.signal.aborted) {
          ctrl.abort(new Error('exec call aborted'));
        }
        return;
      }

      if (msg.type === 'execTool' || msg.type === 'execJson' || msg.type === 'execResult') {
        const fn = msg.type === 'execResult' ? execResult : (msg.type === 'execJson' ? execJson : execTool);
        const callController = new AbortController();
        inflightExecs.set(msg.reqId, callController);
        Promise.resolve()
          .then(async () => {
            if (!enableExec || typeof fn !== 'function') {
              throw new Error(`${msg.type} is not enabled inside --sandbox quickjs (requires --allow-exec)`);
            }
            const rawOpts = msg.opts && typeof msg.opts === 'object' && !Array.isArray(msg.opts) ? msg.opts : {};
            const safeOpts = { signal: mergeSignals(rpcController.signal, callController.signal) };
            if (typeof rawOpts.timeout === 'number' && Number.isFinite(rawOpts.timeout) && rawOpts.timeout > 0) {
              safeOpts.timeout = Math.floor(rawOpts.timeout);
            }
            if (typeof rawOpts.maxBytes === 'number' && Number.isFinite(rawOpts.maxBytes) && Number.isInteger(rawOpts.maxBytes) && rawOpts.maxBytes > 0) {
              safeOpts.maxBytes = rawOpts.maxBytes;
            }
            if (rawOpts.cwd !== undefined) {
              safeOpts.cwd = resolveConfinedQuickJSCwd(rawOpts.cwd);
            }
            return await fn(msg.toolName, msg.cmd, msg.cmdArgs, safeOpts);
          })
          .then(
            (value) => {
              if (!settled) {
                try {
                  worker.postMessage({ type: 'rpcResult', runId, reqId: msg.reqId, ok: true, value });
                } catch (cloneErr) {
                  try {
                    worker.postMessage({ type: 'rpcResult', runId, reqId: msg.reqId, ok: false, error: serializeWorkerError(cloneErr) });
                  } catch {}
                }
              }
            },
            (err) => {
              if (!settled) {
                try { worker.postMessage({ type: 'rpcResult', runId, reqId: msg.reqId, ok: false, error: serializeWorkerError(err) }); } catch {}
              }
            },
          )
          .finally(() => {
            inflightExecs.delete(msg.reqId);
            if (!callController.signal.aborted) {
              callController.abort(new Error('exec call finished'));
            }
          });
        return;
      }

      if (msg.type === 'done') {
        if (msg.lastImplicitSpillRead) {
          onImplicitSpillRead?.(msg.lastImplicitSpillRead);
        } else if (msg.explicitSpillCleared) {
          onExplicitRead?.();
        }
        if (softCancelled && cancelError) {
          finishReject(cancelError, { clean: Boolean(msg.clean), poisoned: !msg.clean });
          return;
        }
        if (msg.ok) {
          finishResolve(msg.result, { clean: Boolean(msg.clean) });
        } else {
          finishReject(reviveWorkerError(msg.error, label), { clean: Boolean(msg.clean), poisoned: !msg.clean });
        }
      }
    };

    const onError = (err) => {
      if (softCancelled && cancelError) {
        finishReject(cancelError, { clean: false, poisoned: true });
      } else {
        finishReject(err instanceof Error ? err : new Error(String(err)), { clean: false, poisoned: true });
      }
    };

    const onExit = (code) => {
      if (softCancelled && cancelError) {
        finishReject(cancelError, { clean: false, poisoned: true });
      } else {
        finishReject(new Error(`QuickJS worker exited unexpectedly with code ${code}`), { clean: false, poisoned: true });
      }
    };

    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.on('exit', onExit);

    if (signal) {
      if (signal.aborted) {
        const reason = signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'aborted'));
        finishReject(reason, { clean: true, poisoned: false });
        return;
      }
      signalListener = () => {
        const reason = signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'aborted'));
        triggerCancel(reason);
      };
      signal.addEventListener('abort', signalListener, { once: true });
    }

    if (Number.isInteger(timeoutMs) && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        triggerCancel(new ExecutionTimeoutError(timeoutMs, label));
      }, timeoutMs);
      timeoutTimer.unref?.();
    }

    // Strip non-cloneable fields (e.g. workerPool, hardKillGraceMs) before postMessage.
    const safeSandboxOptions = {
      ...(sandboxOptions?.memoryMb !== undefined ? { memoryMb: sandboxOptions.memoryMb } : {}),
      ...(sandboxOptions?.memoryLimitBytes !== undefined ? { memoryLimitBytes: sandboxOptions.memoryLimitBytes } : {}),
      ...(sandboxOptions?.stackKb !== undefined ? { stackKb: sandboxOptions.stackKb } : {}),
      ...(sandboxOptions?.maxStackSizeBytes !== undefined ? { maxStackSizeBytes: sandboxOptions.maxStackSizeBytes } : {}),
      ...(sandboxOptions?.maxBridgeBytes !== undefined ? { maxBridgeBytes: sandboxOptions.maxBridgeBytes } : {}),
    };

    try {
      const transferList = stateWorkerPort ? [stateWorkerPort] : [];
      const workerPortToSend = stateWorkerPort;
      worker.postMessage({
        type: 'run',
        runId,
        payload: {
          source,
          args,
          label,
          maxChars,
          timeoutMs,
          allowExec: enableExec,
          sandboxOptions: safeSandboxOptions,
          spillConfig,
          interruptBuffer,
          stateSyncBuffer,
          statePort: workerPortToSend,
        },
      }, transferList);
      stateWorkerPort = null;
    } catch (err) {
      try { stateWorkerPort?.close(); } catch {}
      stateWorkerPort = null;
      finishReject(err instanceof Error ? err : new Error(String(err)), { clean: true, poisoned: false });
    }
  });
}

export function createQuickJSWorkerPool({
  maxWorkers = DEFAULT_MAX_WORKERS,
  maxRunsPerWorker = DEFAULT_MAX_RUNS_PER_WORKER,
} = {}) {
  const idle = [];
  const warming = new Set();
  const active = new Set();
  const waiters = [];
  // Per-run abort controllers: close() fires them so an in-flight run settles
  // instead of hanging on a worker that is being terminated (v1.10.0).
  const inflightRuns = new Set();
  let closed = false;
  let closing = null;
  let warmPromise = null;
  let totalCreated = 0;
  let totalHardKills = 0;

  const spawnWorker = () => {
    totalCreated++;
    const worker = new Worker(WORKER_URL);
    worker._runs = 0;
    const evict = () => {
      const idx = idle.indexOf(worker);
      if (idx !== -1) idle.splice(idx, 1);
      warming.delete(worker);
    };
    worker.on('error', evict);
    worker.on('exit', evict);
    return worker;
  };

  const acquire = () => {
    if (closed) {
      return Promise.reject(new Error('QuickJS worker pool is closed'));
    }
    if (idle.length > 0) {
      const worker = idle.pop();
      worker.ref();
      active.add(worker);
      return Promise.resolve(worker);
    }
    if (warming.size > 0) {
      const worker = warming.values().next().value;
      warming.delete(worker);
      worker.ref();
      active.add(worker);
      return Promise.resolve(worker);
    }
    if (active.size < maxWorkers) {
      const worker = spawnWorker();
      active.add(worker);
      return Promise.resolve(worker);
    }
    return new Promise((resolve, reject) => {
      waiters.push({ resolve, reject });
    });
  };

  const release = (worker, { clean, poisoned, hardKilled }) => {
    active.delete(worker);
    if (hardKilled) totalHardKills++;
    worker._runs = (worker._runs || 0) + 1;

    const shouldRecycle = closed || !clean || poisoned || worker._runs >= maxRunsPerWorker;
    if (shouldRecycle) {
      Promise.resolve(worker.terminate()).catch(() => {});
    } else if (waiters.length > 0) {
      const next = waiters.shift();
      active.add(worker);
      next.resolve(worker);
      return;
    } else {
      worker.unref();
      idle.push(worker);
      return;
    }

    if (!closed && waiters.length > 0 && active.size < maxWorkers) {
      const next = waiters.shift();
      const fresh = spawnWorker();
      active.add(fresh);
      next.resolve(fresh);
    }
  };

  return {
    warm() {
      if (closed || maxWorkers < 1) return Promise.resolve(false);
      if (idle.length > 0 || active.size > 0) return Promise.resolve(true);
      if (warmPromise) return warmPromise;
      const worker = spawnWorker();
      warming.add(worker);
      warmPromise = new Promise((resolve) => {
        let done = false;
        const finish = (ok) => {
          if (done) return;
          done = true;
          worker.off('message', onMessage);
          worker.off('error', onFail);
          worker.off('exit', onFail);
          warmPromise = null;
          const stillWarming = warming.delete(worker);
          if (stillWarming) {
            if (!ok || closed) {
              Promise.resolve(worker.terminate()).catch(() => {});
            } else if (waiters.length > 0) {
              const next = waiters.shift();
              worker.ref();
              active.add(worker);
              next.resolve(worker);
            } else {
              worker.unref();
              idle.push(worker);
            }
          }
          resolve(ok);
        };
        const onMessage = (msg) => {
          if (msg && typeof msg === 'object' && msg.type === 'warmed') {
            finish(msg.ok === true);
          }
        };
        const onFail = () => finish(false);
        worker.on('message', onMessage);
        worker.on('error', onFail);
        worker.on('exit', onFail);
        try {
          worker.postMessage({ type: 'warm' });
          // Unref AFTER attaching 'message' (which starts and re-refs Node's worker MessagePort)
          // so a fire-and-forget warm() never keeps the host event loop alive while booting.
          if (!done && warming.has(worker)) worker.unref();
        } catch {
          finish(false);
        }
      });
      return warmPromise;
    },
    async run(opts) {
      const worker = await acquire();
      const controller = new AbortController();
      inflightRuns.add(controller);
      const callerSignal = opts?.signal;
      const signal = callerSignal ? mergeSignals(callerSignal, controller.signal) : controller.signal;
      try {
        const { value, clean } = await runOnWorker(worker, { ...opts, signal });
        release(worker, { clean, poisoned: false, hardKilled: false });
        return value;
      } catch (err) {
        const meta = err?._workerMeta ?? { clean: false, poisoned: true, hardKilled: false };
        if (err && typeof err === 'object' && '_workerMeta' in err) {
          delete err._workerMeta;
        }
        release(worker, meta);
        throw err;
      } finally {
        inflightRuns.delete(controller);
        // Abort the per-run controller once the run settled so the merged AbortSignal.any
        // releases its listener on the caller's signal instead of holding it for the run's life.
        if (!controller.signal.aborted) controller.abort(new Error('run finished'));
      }
    },
    stats() {
      return {
        idle: idle.length,
        warming: warming.size,
        active: active.size,
        queued: waiters.length,
        totalCreated,
        totalHardKills,
        closed,
      };
    },
    close() {
      // Memoized: overlapping close() calls share one shutdown promise, and a later
      // call returns that same promise instead of starting a second shutdown.
      if (closing) return closing;
      closed = true;
      closing = (async () => {
        const closeError = new Error('QuickJS worker pool is closed');
        for (const controller of [...inflightRuns]) {
          try { controller.abort(closeError); } catch {}
        }
        inflightRuns.clear();
        while (waiters.length > 0) {
          waiters.shift().reject(new Error('QuickJS worker pool is closed'));
        }
        const toTerminate = [...idle.splice(0, idle.length), ...warming, ...active];
        warming.clear();
        active.clear();
        await Promise.allSettled(toTerminate.map((w) => w.terminate()));
      })();
      return closing;
    },
  };
}

export async function executeInQuickJSWorker(opts) {
  const pool = opts?.sandboxOptions?.workerPool;
  if (pool && typeof pool.run === 'function') {
    return await pool.run(opts);
  }
  const worker = new Worker(WORKER_URL);
  try {
    const { value } = await runOnWorker(worker, opts);
    return value;
  } catch (err) {
    if (err && typeof err === 'object' && '_workerMeta' in err) {
      delete err._workerMeta;
    }
    throw err;
  } finally {
    await Promise.resolve(worker.terminate()).catch(() => {});
  }
}
