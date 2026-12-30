// Guest side of the killable inline runner (v2.10.0, round 1).
// Runs one non-sandbox program in a worker thread. Every capability (tools, execTool, state,
// spill, listTools, callTool) is a message to the parent, so quotas, audit and redaction stay
// host-side. Uncaught exceptions and unhandled rejections end the run with an error result
// instead of killing the host process.
import { statSync } from 'node:fs';
import { parentPort, receiveMessageOnPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { mapBounded } from './core.mjs';
import { applyErrorExtras, serializeErrorPayload } from './inline-worker-errors.mjs';
import { parseRedactPatterns, redactDeep } from './redact.mjs';
import { safeJsonStringify } from './serializer.mjs';
import { buildUserProgramBody, CODE_FUNCTION_PARAMS } from './program-wrapper.mjs';

const {
  source,
  programPath,
  args,
  label,
  moduleSyntaxRe,
  syncBuffer,
  syncPort,
  spillDir,
  spillMethods,
  stateMethods,
  timeoutMs,
  hasListTools,
  hasCallTool,
  redactEnabled,
  redactPatterns,
  policyMode,
} = workerData;

const workerRedactionEnabled = redactEnabled !== false;
// Validate and normalise exactly like the host (drops stateful /y, rejects bad flags). The host
// already compiled these patterns, so a reconstruction failure is a real policy error: fail
// closed instead of silently dropping the custom patterns.
const workerPatterns = Array.isArray(redactPatterns) && redactPatterns.length > 0
  ? parseRedactPatterns(redactPatterns.map((entry) => new RegExp(entry.source, entry.flags)))
  : [];
let workerRedactionTotal = 0;

function redactWorkerValue(value) {
  if (!workerRedactionEnabled) return { value, count: 0 };
  // Throws on a hostile value or policy failure: callers decide fail-closed behaviour.
  return redactDeep(value, { patterns: workerPatterns });
}

const MODULE_SYNTAX_RE = new RegExp(moduleSyntaxRe.source, moduleSyntaxRe.flags);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const syncFlag = new Int32Array(syncBuffer);
const controller = new AbortController();
const BUILTIN_ERRORS = { Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError };
const TOOL_CALL_MARK = Symbol('codemode.toolCallError');

let finished = false;
let nextId = 1;
const pending = new Map();

function serializeError(err) {
  return serializeErrorPayload(err, (e) => Boolean(e[TOOL_CALL_MARK] || e.isToolCallError));
}

function reviveError(payload) {
  if (!payload || payload.nonError) return payload?.value;
  const Ctor = BUILTIN_ERRORS[payload.name] ?? Error;
  const err = new Ctor(payload.message);
  if (err.name !== payload.name) {
    Object.defineProperty(err, 'name', { value: payload.name, configurable: true, writable: true });
  }
  if (payload.stack) err.stack = payload.stack;
  if (payload.code !== undefined) err.code = payload.code;
  if (payload.exitCode !== undefined) err.exitCode = payload.exitCode;
  if (payload.toolName !== undefined) err.toolName = payload.toolName;
  if (payload.isToolCallError) err[TOOL_CALL_MARK] = true;
  return applyErrorExtras(err, payload, reviveError);
}

function post(message) {
  try {
    parentPort.postMessage(message);
  } catch {
    if (!('value' in message)) throw new TypeError('codemode: value cannot be sent to the host (not structured-cloneable)');
    const raw = message.value;
    // Primitives other than Symbol are always structured-cloneable; if one reaches this
    // fallback it is already transportable, so the JSON round trip is skipped. Symbol is
    // primitive but not cloneable, so it takes the JSON normalization path (result null).
    if (raw === null || (typeof raw !== 'object' && typeof raw !== 'function' && typeof raw !== 'symbol')) {
      try {
        parentPort.postMessage(message);
        return;
      } catch (err) {
        parentPort.postMessage({ ...message, value: undefined, serializationError: serializeError(err) });
        return;
      }
    }
    // Same rule as in-process: the result is serialized with JSON. A value JSON cannot
    // serialize (throwing toJSON, cycles) is reported as a serialization error by the host.
    // The configured redaction policy runs here, on the typed value, before it becomes JSON
    // text: sensitive Map keys and boxed scalars stay visible to the redactor instead of
    // degrading to untyped text on the host.
    let prepared = raw;
    if (workerRedactionEnabled) {
      let res;
      try {
        res = redactWorkerValue(raw);
      } catch (err) {
        // Fail closed: a value that cannot be redacted must not cross as raw JSON text.
        parentPort.postMessage({ ...message, value: undefined, serializationError: serializeError(err), workerRedactionCount: workerRedactionTotal });
        return;
      }
      workerRedactionTotal += res.count;
      if (res.count > 0) prepared = res.value;
    }
    let text;
    try {
      text = safeJsonStringify(prepared);
    } catch (err) {
      parentPort.postMessage({ ...message, value: undefined, serializationError: serializeError(err), workerRedactionCount: workerRedactionTotal });
      return;
    }
    parentPort.postMessage({
      ...message,
      value: undefined,
      valueText: typeof text === 'string' ? text : null,
      workerRedactionCount: workerRedactionTotal,
    });
  }
}

function finish(message) {
  if (finished) return;
  finished = true;
  try {
    post({ type: 'done', ...message, workerRedactionCount: workerRedactionTotal });
  } catch {
    // Last resort: a done message must reach the host even when the payload cannot be cloned.
    parentPort.postMessage({
      type: 'done',
      ok: false,
      error: { name: 'Error', message: 'codemode: worker result could not be sent to the host', serializationError: true },
      workerRedactionCount: workerRedactionTotal,
    });
  }
}

// Detach real AbortSignals (they cannot cross postMessage) and keep them for local abort
// handling. Any other `signal` value goes through unchanged so the host validates it exactly
// like in-process.
function splitSignals(list) {
  const signals = [];
  const args = list.map((item) => {
    if (item && typeof item === 'object' && !Array.isArray(item) && item.signal instanceof AbortSignal) {
      const { signal, ...rest } = item;
      signals.push(signal);
      return rest;
    }
    return item;
  });
  return { args, signals };
}

function makeAbortError(op, payload, signal) {
  const toolName = (op === 'execTool' || op === 'execJson' || op === 'execResult')
    && typeof payload?.args?.[0] === 'string'
    ? payload.args[0]
    : op;
  const cause = new Error('The operation was aborted');
  cause.name = 'AbortError';
  cause.code = 'ABORT_ERR';
  if (signal?.reason !== undefined) cause.cause = signal.reason;
  const err = new Error('The operation was aborted (code: ABORT_ERR)');
  err.name = 'ToolCallError';
  err.toolName = toolName;
  err.isToolCallError = true;
  err.cause = cause;
  return err;
}

function asyncCall(op, payload, signals = []) {
  const aborted = signals.find((signal) => signal.aborted);
  if (aborted) return Promise.reject(makeAbortError(op, payload, aborted));
  return new Promise((resolveCall, rejectCall) => {
    const id = nextId++;
    const listeners = [];
    const cleanup = () => {
      for (const [signal, onAbort] of listeners) signal.removeEventListener('abort', onAbort);
    };
    const entry = {
      resolveCall(value) { cleanup(); resolveCall(value); },
      rejectCall(err) { cleanup(); rejectCall(err); },
    };
    pending.set(id, entry);
    for (const signal of signals) {
      const onAbort = () => {
        if (!pending.has(id)) return;
        pending.delete(id);
        // The host cancels the in-flight capability; the local promise rejects immediately.
        try { parentPort.postMessage({ type: 'rpcCancel', id }); } catch {}
        entry.rejectCall(makeAbortError(op, payload, signal));
      };
      listeners.push([signal, onAbort]);
      signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      parentPort.postMessage({ type: 'rpc', id, op, ...payload });
    } catch (err) {
      pending.delete(id);
      entry.rejectCall(new TypeError(`${op}: arguments cannot be sent to the host (${err?.message ?? err})`));
    }
  });
}

function syncCall(op, payload) {
  Atomics.store(syncFlag, 0, 0);
  syncPort.postMessage({ op, ...payload });
  // The host timeout terminates this worker; this deadline keeps a lost reply from spinning forever.
  const deadline = Date.now() + (Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 120_000);
  while (Atomics.load(syncFlag, 0) === 0) {
    if (Date.now() > deadline) throw new Error(`codemode: host did not answer ${op}`);
    Atomics.wait(syncFlag, 0, 0, 50);
  }
  let received = receiveMessageOnPort(syncPort);
  // The flag is already 1 here, so waiting on value 1 would return immediately and busy-spin.
  // Wait on the current value instead: the thread sleeps up to 1ms per attempt.
  for (let spin = 0; received === undefined && spin < 200; spin += 1) {
    Atomics.wait(syncFlag, 0, Atomics.load(syncFlag, 0), 1);
    received = receiveMessageOnPort(syncPort);
  }
  if (received === undefined) throw new Error(`codemode: host reply lost for ${op}`);
  const reply = received.message;
  if (!reply.ok) throw reviveError(reply.error);
  return reply.isPromise ? Promise.resolve(reply.value) : reply.value;
}

parentPort.on('message', (msg) => {
  if (msg?.type !== 'rpcResult') return;
  const entry = pending.get(msg.id);
  if (!entry) return;
  pending.delete(msg.id);
  if (msg.ok) entry.resolveCall(msg.value);
  else entry.rejectCall(reviveError(msg.error));
});

// tools: a lazy proxy tree mirroring the host registry. Shape lookups are synchronous so
// `typeof tools.x`, `"x" in tools`, `Object.keys(tools)` and optional chaining keep their
// in-process semantics; calls are asynchronous messages resolved on the host registry.
function toolNode(path, kind, sync = false) {
  const childCache = new Map();
  const target = kind === 'function' ? (() => {}) : {};
  const keys = () => syncCall('toolKeys', { path });
  return new Proxy(target, {
    get(_t, prop) {
      if (typeof prop !== 'string' || prop === 'then' || prop === 'toJSON' || prop === '$$typeof') return undefined;
      if (childCache.has(prop)) return childCache.get(prop);
      const info = syncCall('toolInfo', { path: [...path, prop] });
      const value = info.kind === 'function' || info.kind === 'object'
        ? toolNode([...path, prop], info.kind, info.sync === true)
        : info.value;
      childCache.set(prop, value);
      return value;
    },
    has(_t, prop) {
      return typeof prop === 'string' && keys().includes(prop);
    },
    ownKeys() {
      return keys();
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (typeof prop !== 'string' || !keys().includes(prop)) return undefined;
      return { configurable: true, enumerable: true, writable: false, value: this.get(_t, prop) };
    },
    apply(_t, _this, callArgs) {
      const { args: preparedArgs, signals } = splitSignals(callArgs);
      if (sync) {
        const aborted = signals.find((signal) => signal.aborted);
        if (aborted) throw makeAbortError('tool', { path, args: preparedArgs }, aborted);
        return syncCall('toolSync', { path, args: preparedArgs });
      }
      return asyncCall('tool', { path, args: preparedArgs }, signals);
    },
    set() { return false; },
    defineProperty() { return false; },
    deleteProperty() { return false; },
  });
}

function methodsBridge(target, names) {
  const obj = {};
  for (const name of names) obj[name] = (...callArgs) => syncCall(target, { method: name, args: callArgs });
  return obj;
}

const spill = Object.freeze({ ...(spillDir !== undefined ? { dir: spillDir } : {}), ...methodsBridge('spill', spillMethods) });
const state = Object.freeze(methodsBridge('state', stateMethods));
const execTool = (toolName, cmd, cmdArgs, opts) => {
  const { args, signals } = splitSignals([toolName, cmd, cmdArgs, opts]);
  return asyncCall('execTool', { args }, signals);
};
const execJson = (toolName, cmd, cmdArgs, opts) => {
  const { args, signals } = splitSignals([toolName, cmd, cmdArgs, opts]);
  return asyncCall('execJson', { args }, signals);
};
const execResult = (toolName, cmd, cmdArgs, opts) => {
  const { args, signals } = splitSignals([toolName, cmd, cmdArgs, opts]);
  return asyncCall('execResult', { args }, signals);
};
const listTools = hasListTools ? (...callArgs) => syncCall('listTools', { args: callArgs }) : undefined;
const callTool = hasCallTool ? (...callArgs) => {
  const { args, signals } = splitSignals(callArgs);
  return asyncCall('callTool', { args }, signals);
} : undefined;
const scopedMapBounded = (items, concurrency, fn, opts) => mapBounded(items, concurrency, fn, opts ?? { signal: controller.signal });

// Console and process: logs go to the host buffer; process.exit is refused like in-process.
const sendLog = (line) => { if (!finished) post({ type: 'log', line }); };
const formatPart = (part) => {
  if (typeof part === 'string') return part;
  let prepared = part;
  if (workerRedactionEnabled) {
    try {
      const res = redactWorkerValue(part);
      workerRedactionTotal += res.count;
      if (res.count > 0) prepared = res.value;
    } catch {
      return '[log redaction failed]';
    }
  }
  try {
    const text = safeJsonStringify(prepared);
    return text ?? String(part);
  } catch {
    return inspect(part, { depth: 4, breakLength: Infinity });
  }
};
for (const method of ['log', 'info', 'debug']) {
  console[method] = (...parts) => sendLog(parts.map(formatPart).join(' '));
}
console.dir = (obj, opts) => {
  let prepared = obj;
  if (workerRedactionEnabled) {
    try {
      const res = redactWorkerValue(obj);
      workerRedactionTotal += res.count;
      if (res.count > 0) prepared = res.value;
    } catch {
      sendLog('[log redaction failed]');
      return;
    }
  }
  sendLog(inspect(prepared, { depth: 4, breakLength: Infinity, ...(opts && typeof opts === 'object' ? opts : {}) }));
};
process.stdout.write = (chunk, encoding, callback) => {
  sendLog(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
  if (typeof encoding === 'function') encoding();
  else if (typeof callback === 'function') callback();
  return true;
};
process.exit = (code) => {
  let exitCode = 0;
  if (code !== undefined && code !== null && code !== '') {
    try {
      const parsed = Number(code);
      if (Number.isInteger(parsed)) exitCode = parsed;
    } catch {
      exitCode = 0; // Symbol and other values Number() rejects, as in-process.
    }
  }
  const err = new Error(`process.exit(${exitCode}) is not allowed inside ${label}`);
  err.name = 'ProcessExitBlockedError';
  err.exitCode = exitCode;
  throw err;
};

// A refused process.exit in a late timer or microtask is not a program failure (in-process
// it is swallowed the same way); every other uncaught error ends the run with an error.
const isBlockedExit = (err) => err instanceof Error && err.name === 'ProcessExitBlockedError';
process.on('uncaughtException', (err) => { if (!isBlockedExit(err)) finish({ ok: false, error: serializeError(err) }); });
process.on('unhandledRejection', (reason) => { if (!isBlockedExit(reason)) finish({ ok: false, error: serializeError(reason) }); });

const scope = {
  tools: toolNode([], 'object'),
  args,
  spill,
  state,
  listTools,
  callTool,
  mapBounded: scopedMapBounded,
  execTool,
  execJson,
  execResult,
  signal: controller.signal,
  console,
};

async function runProgram() {
  if (programPath) {
    // Cache-bust by mtime, not by wall clock: a long-running gateway re-running an unchanged
    // file must reuse the cached module instead of piling up a new entry per run.
    let stamp = '0';
    try {
      stamp = String(statSync(programPath).mtimeMs);
    } catch {
      // Unreadable file: the import below reports the real error.
    }
    const url = `${pathToFileURL(programPath).href}?t=${stamp}`;
    const mod = await import(url);
    const run = mod.run ?? mod.default;
    if (typeof run !== 'function') throw new Error('program must export run({ tools, args }) or a default function');
    return run(scope);
  }
  let fn;
  try {
    fn = new AsyncFunction(
      ...CODE_FUNCTION_PARAMS,
      buildUserProgramBody(source),
    );
  } catch (err) {
    if (!(err instanceof SyntaxError) || !MODULE_SYNTAX_RE.test(err.message)) throw err;
    post({ type: 'meta', isModuleSyntax: true });
    const mod = await import(`data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`);
    const run = mod.run ?? mod.default;
    if (typeof run !== 'function') throw new Error('program must export run({ tools, args }) or a default function');
    return run(scope);
  }
  return fn(
    scope.tools, scope.args, scope.mapBounded, scope.execTool, scope.execJson, scope.execResult, scope.spill,
    scope.state, scope.listTools, scope.callTool, scope.signal, scope.console,
  );
}

try {
  if (policyMode === 'readonly') {
    const { installReadonlyGuard } = await import('./readonly-guard.mjs');
    await installReadonlyGuard();
  }
  const value = await runProgram();
  // One macrotask turn so a zero-delay timer that throws is reported instead of lost.
  await new Promise((r) => setTimeout(r, 0));
  finish({ ok: true, value });
} catch (err) {
  finish({ ok: false, error: serializeError(err) });
}
