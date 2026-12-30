// QuickJS-WASM sandbox execution engine.
// Each execution creates a fresh QuickJSRuntime + QuickJSContext (never reused),
// enforces memory/stack/timeout/AbortSignal limits, pumps microtasks via a single
// deterministic scheduler, and disposes every handle in try/finally (zero leaks).
import { randomBytes } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { mergeSignals } from '../core.mjs';
import { ExecutionTimeoutError, safeJsonStringify } from '../executor.mjs';
import {
  applySessionStateRpc,
  createSessionState,
  DEFAULT_MAX_STATE_BYTES,
  MAX_STATE_KEY_CHARS,
  SessionStateLimitError,
} from '../session-state.mjs';
import { ToolCallError } from '../tools.mjs';
import {
  DEFAULT_SANDBOX_MAX_BRIDGE_BYTES,
  DEFAULT_SANDBOX_MEMORY_MB,
  DEFAULT_SANDBOX_STACK_KB,
  loadQuickJSModule,
  MAX_SANDBOX_MEMORY_MB,
  MAX_SANDBOX_STACK_KB,
  MIN_SANDBOX_MAX_BRIDGE_BYTES,
  MIN_SANDBOX_MEMORY_MB,
  MIN_SANDBOX_STACK_KB,
  SANDBOX_ESCAPE_BLOCKED,
  SandboxConfigError,
  SandboxEscapeError,
  SandboxImportError,
  SandboxUnavailableError,
} from './index.mjs';
import { buildGuestBootstrapSource } from './quickjs-bootstrap.mjs';

const MAX_SANDBOX_LOG_ENTRIES = 1000;
const MAX_SANDBOX_LOG_CHARS = 16384;
const MAX_SANDBOX_TOTAL_LOG_CHARS = 512 * 1024;

function serializeHostError(err) {
  if (err instanceof ToolCallError) {
    return JSON.stringify({
      __mcpErr: true,
      isToolCallError: true,
      name: typeof err.name === 'string' && err.name ? err.name : 'ToolCallError',
      toolName: err.toolName,
      message: err.message,
      ...(err.code !== undefined ? { code: err.code } : {}),
      ...(err.exitCode !== undefined ? { exitCode: err.exitCode } : {}),
    });
  }
  if (err instanceof Error) {
    return JSON.stringify({
      __mcpErr: true,
      name: err.name || 'Error',
      message: err.message || String(err),
      ...(err.code !== undefined ? { code: err.code } : {}),
    });
  }
  return JSON.stringify({
    __mcpErr: true,
    name: 'Error',
    message: String(err),
  });
}

function isModuleLoadEscape(err) {
  return err?.name === 'ReferenceError'
    && typeof err.message === 'string'
    && /^could not load module\b/i.test(err.message);
}

function reviveGuestError(dumped, { interrupted, timeoutMs, signal, label, toolErrNonce = null }) {
  if (interrupted) {
    if (signal?.aborted) {
      return signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'aborted'));
    }
    if (Number.isInteger(timeoutMs) && timeoutMs > 0) {
      return new ExecutionTimeoutError(timeoutMs, label);
    }
    return new Error(`${label} interrupted`);
  }
  if (dumped && typeof dumped === 'object') {
    if (dumped.name === 'SandboxEscapeError' || dumped.code === SANDBOX_ESCAPE_BLOCKED) {
      const err = new SandboxEscapeError(typeof dumped.message === 'string' ? dumped.message : 'Sandbox escape blocked');
      if (typeof dumped.stack === 'string' && dumped.stack) err.stack = dumped.stack;
      return err;
    }
    if (isModuleLoadEscape(dumped)) {
      const err = new SandboxEscapeError(`Sandbox escape blocked: ${dumped.message}`);
      if (typeof dumped.stack === 'string' && dumped.stack) err.stack = dumped.stack;
      return err;
    }
    if (
      typeof toolErrNonce === 'string'
      && toolErrNonce.length > 0
      && Object.hasOwn(dumped, '__mcpToolErrNonce')
      && dumped.__mcpToolErrNonce === toolErrNonce
      && typeof dumped.toolName === 'string'
    ) {
      const err = new ToolCallError(dumped.toolName || 'unknown', dumped.message || 'Tool call failed');
      if (typeof dumped.name === 'string' && dumped.name && dumped.name !== 'ToolCallError') {
        err.name = dumped.name;
      }
      if (dumped.code !== undefined) err.code = dumped.code;
      if (dumped.exitCode !== undefined) err.exitCode = dumped.exitCode;
      if (typeof dumped.stack === 'string' && dumped.stack) err.stack = dumped.stack;
      return err;
    }
    const err = dumped.name === 'SyntaxError'
      ? new SyntaxError(typeof dumped.message === 'string' ? dumped.message : String(dumped))
      : dumped.name === 'TypeError'
        ? new TypeError(typeof dumped.message === 'string' ? dumped.message : String(dumped))
        : dumped.name === 'ReferenceError'
          ? new ReferenceError(typeof dumped.message === 'string' ? dumped.message : String(dumped))
          : dumped.name === 'SessionStateLimitError'
            ? new SessionStateLimitError(typeof dumped.message === 'string' ? dumped.message : String(dumped))
            : dumped.name === 'RangeError'
              ? new RangeError(typeof dumped.message === 'string' ? dumped.message : String(dumped))
              : new Error(typeof dumped.message === 'string' ? dumped.message : String(dumped));
    if (typeof dumped.name === 'string' && dumped.name) err.name = dumped.name;
    if (typeof dumped.stack === 'string' && dumped.stack) err.stack = dumped.stack;
    if (dumped.code !== undefined) err.code = dumped.code;
    return err;
  }
  return new Error(String(dumped ?? 'QuickJS execution failed'));
}

function resolveMemoryLimitBytes(sandboxOptions) {
  const minBytes = MIN_SANDBOX_MEMORY_MB * 1024 * 1024;
  const maxBytes = MAX_SANDBOX_MEMORY_MB * 1024 * 1024;
  if (Number.isInteger(sandboxOptions?.memoryLimitBytes) && sandboxOptions.memoryLimitBytes > 0) {
    return Math.min(maxBytes, Math.max(minBytes, sandboxOptions.memoryLimitBytes));
  }
  const mb = Number.isInteger(sandboxOptions?.memoryMb) && sandboxOptions.memoryMb > 0
    ? Math.min(MAX_SANDBOX_MEMORY_MB, Math.max(MIN_SANDBOX_MEMORY_MB, sandboxOptions.memoryMb))
    : DEFAULT_SANDBOX_MEMORY_MB;
  return mb * 1024 * 1024;
}

function resolveMaxStackBytes(sandboxOptions) {
  const minBytes = MIN_SANDBOX_STACK_KB * 1024;
  const maxBytes = MAX_SANDBOX_STACK_KB * 1024;
  if (Number.isInteger(sandboxOptions?.maxStackSizeBytes) && sandboxOptions.maxStackSizeBytes > 0) {
    return Math.min(maxBytes, Math.max(minBytes, sandboxOptions.maxStackSizeBytes));
  }
  const kb = Number.isInteger(sandboxOptions?.stackKb) && sandboxOptions.stackKb > 0
    ? Math.min(MAX_SANDBOX_STACK_KB, Math.max(MIN_SANDBOX_STACK_KB, sandboxOptions.stackKb))
    : DEFAULT_SANDBOX_STACK_KB;
  return kb * 1024;
}

function resolveMaxBridgeBytes(sandboxOptions, maxChars) {
  if (Number.isInteger(sandboxOptions?.maxBridgeBytes) && sandboxOptions.maxBridgeBytes > 0) {
    return Math.min(DEFAULT_SANDBOX_MAX_BRIDGE_BYTES, Math.max(MIN_SANDBOX_MAX_BRIDGE_BYTES, sandboxOptions.maxBridgeBytes));
  }
  const derived = Number.isInteger(maxChars) && maxChars > 0 ? maxChars * 4 : DEFAULT_SANDBOX_MAX_BRIDGE_BYTES;
  return Math.min(DEFAULT_SANDBOX_MAX_BRIDGE_BYTES, Math.max(MIN_SANDBOX_MAX_BRIDGE_BYTES, derived));
}

export function serializeWorkerError(err) {
  if (!err || typeof err !== 'object') {
    return { name: 'Error', message: String(err ?? 'Unknown error') };
  }
  return {
    name: typeof err.name === 'string' && err.name ? err.name : 'Error',
    message: typeof err.message === 'string' ? err.message : String(err),
    ...(typeof err.stack === 'string' && err.stack ? { stack: err.stack } : {}),
    ...(err.code !== undefined ? { code: err.code } : {}),
    ...(err instanceof ExecutionTimeoutError ? { isTimeout: true, timeoutMs: err.timeoutMs } : {}),
    ...(err instanceof ToolCallError ? { isToolCallError: true, toolName: err.toolName } : {}),
    ...(err.exitCode !== undefined ? { exitCode: err.exitCode } : {}),
  };
}

export function reviveWorkerError(payload, fallbackLabel = 'run_code') {
  if (!payload || typeof payload !== 'object') {
    return new Error(String(payload ?? 'QuickJS worker error'));
  }
  if (payload.isTimeout === true) {
    const err = new ExecutionTimeoutError(payload.timeoutMs ?? 0, fallbackLabel);
    if (payload.stack) err.stack = payload.stack;
    return err;
  }
  if (payload.name === 'SandboxEscapeError' || payload.code === SANDBOX_ESCAPE_BLOCKED) {
    const err = new SandboxEscapeError(payload.message || 'Sandbox escape blocked');
    if (payload.stack) err.stack = payload.stack;
    return err;
  }
  if (isModuleLoadEscape(payload)) {
    const err = new SandboxEscapeError(`Sandbox escape blocked: ${payload.message}`);
    if (payload.stack) err.stack = payload.stack;
    return err;
  }
  if (payload.isToolCallError === true) {
    const err = new ToolCallError(payload.toolName || 'unknown', payload.message || 'Tool call failed');
    if (typeof payload.name === 'string' && payload.name && payload.name !== 'ToolCallError') {
      err.name = payload.name;
    }
    if (payload.code !== undefined) err.code = payload.code;
    if (payload.exitCode !== undefined) err.exitCode = payload.exitCode;
    if (payload.stack) err.stack = payload.stack;
    return err;
  }
  let err;
  if (payload.name === 'SandboxConfigError') {
    err = new SandboxConfigError(payload.message || 'Sandbox config error');
  } else if (payload.name === 'SandboxImportError') {
    err = new SandboxImportError(payload.message || 'Sandbox import error');
  } else if (payload.name === 'SandboxUnavailableError') {
    err = new SandboxUnavailableError(payload.message || 'Sandbox unavailable');
  } else if (payload.name === 'SyntaxError') {
    err = new SyntaxError(payload.message || 'Syntax error');
  } else if (payload.name === 'SessionStateLimitError') {
    err = new SessionStateLimitError(payload.message || 'Session state limit exceeded');
  } else if (payload.name === 'RangeError') {
    err = new RangeError(payload.message || 'Range error');
  } else if (payload.name === 'ReferenceError') {
    err = new ReferenceError(payload.message || 'Reference error');
  } else if (payload.name === 'TypeError') {
    err = new TypeError(payload.message || 'Type error');
  } else {
    err = new Error(payload.message || 'QuickJS execution failed');
    if (payload.name) err.name = payload.name;
  }
  if (payload.code !== undefined && !(err instanceof SandboxEscapeError)) err.code = payload.code;
  if (payload.exitCode !== undefined) err.exitCode = payload.exitCode;
  if (payload.stack) err.stack = payload.stack;
  return err;
}

export function resolveConfinedQuickJSCwd(rawCwd, baseCwd = process.cwd()) {
  if (typeof rawCwd !== 'string' || rawCwd.trim().length === 0) {
    throw new SandboxEscapeError('execTool/execJson opts.cwd must be a non-empty string inside the host working directory');
  }
  let baseReal;
  let targetReal;
  try {
    baseReal = realpathSync(baseCwd);
    targetReal = realpathSync(resolve(baseReal, rawCwd));
  } catch {
    throw new SandboxEscapeError(`execTool/execJson opts.cwd "${rawCwd}" could not be resolved inside the host working directory`);
  }
  const win = process.platform === 'win32';
  const baseCmp = win ? baseReal.toLowerCase() : baseReal;
  const targetCmp = win ? targetReal.toLowerCase() : targetReal;
  const prefix = baseCmp.endsWith(sep) ? baseCmp : `${baseCmp}${sep}`;
  if (targetCmp !== baseCmp && !targetCmp.startsWith(prefix)) {
    throw new SandboxEscapeError(`execTool/execJson opts.cwd "${rawCwd}" escapes the host working directory under --sandbox quickjs`);
  }
  let isDir = false;
  try {
    isDir = statSync(targetReal).isDirectory();
  } catch {}
  if (!isDir) {
    throw new SandboxEscapeError(`execTool/execJson opts.cwd "${rawCwd}" is not an existing directory`);
  }
  return targetReal;
}

function sanitizeExecOpts(parsedOpts) {
  const safe = {};
  if (parsedOpts && typeof parsedOpts === 'object' && !Array.isArray(parsedOpts)) {
    if (typeof parsedOpts.timeout === 'number' && Number.isFinite(parsedOpts.timeout) && parsedOpts.timeout > 0) {
      safe.timeout = Math.floor(parsedOpts.timeout);
    }
    if (typeof parsedOpts.maxBytes === 'number' && Number.isFinite(parsedOpts.maxBytes) && Number.isInteger(parsedOpts.maxBytes) && parsedOpts.maxBytes > 0) {
      safe.maxBytes = parsedOpts.maxBytes;
    }
    if (parsedOpts.cwd !== undefined) {
      safe.cwd = resolveConfinedQuickJSCwd(parsedOpts.cwd);
    }
  }
  return safe;
}

export async function executeInQuickJSInProcess({
  source,
  args = {},
  callTool,
  listTools,
  execTool = null,
  execJson = null,
  execResult = null,
  allowExec = false,
  spill,
  sessionState = null,
  stateRpc = null,
  logs,
  timeoutMs,
  signal,
  label = 'inline',
  maxChars,
  sandboxOptions = {},
  interruptFlag = null,
  onLog,
  onDisposeStatus,
}) {
  const enableExec = Boolean(allowExec && typeof execTool === 'function');
  const QuickJS = await loadQuickJSModule(
    sandboxOptions?.provider !== undefined || sandboxOptions?.importer !== undefined
      ? { provider: sandboxOptions.provider, importer: sandboxOptions.importer }
      : undefined,
  );

  const memoryLimitBytes = resolveMemoryLimitBytes(sandboxOptions);
  const maxStackSizeBytes = resolveMaxStackBytes(sandboxOptions);
  const maxBridgeBytes = resolveMaxBridgeBytes(sandboxOptions, maxChars);
  const toolErrNonce = randomBytes(16).toString('hex');

  const runtime = QuickJS.newRuntime();
  let vm = null;
  let disposed = false;
  let interrupted = false;
  let pumping = false;
  let totalLogChars = 0;

  const handlesToDispose = [];
  const activeDeferreds = new Set();
  const execControllers = new Map();
  const hostController = new AbortController();

  const trackHandle = (h) => {
    if (h) handlesToDispose.push(h);
    return h;
  };

  let onFatalGuestError = null;
  const schedulePump = () => {
    if (pumping || disposed) return;
    pumping = true;
    queueMicrotask(() => {
      pumping = false;
      if (disposed || !runtime || !vm) return;
      try {
        const res = runtime.executePendingJobs(-1);
        if (res && res.error) {
          const dumped = vm.dump(res.error);
          res.error.dispose();
          onFatalGuestError?.(reviveGuestError(dumped, { interrupted, timeoutMs, signal, label, toolErrNonce }));
        }
      } catch (err) {
        onFatalGuestError?.(err);
      }
    });
  };

  const deadline = Number.isInteger(timeoutMs) && timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
  let timer = null;
  let signalListener = null;

  try {
    runtime.setMaxStackSize(maxStackSizeBytes);
    vm = runtime.newContext();
    if (typeof runtime.setModuleLoader === 'function') {
      runtime.setModuleLoader((moduleName, ctx) => {
        const msg = `Sandbox escape blocked: dynamic import("${moduleName}") is not available inside --sandbox quickjs`;
        const targetVm = ctx || vm;
        if (!targetVm) return { error: new SandboxEscapeError(msg) };
        let errHandle = null;
        let codeHandle = null;
        try {
          errHandle = targetVm.newError({ name: 'SandboxEscapeError', message: msg });
          codeHandle = targetVm.newString(SANDBOX_ESCAPE_BLOCKED);
          targetVm.setProp(errHandle, 'code', codeHandle);
          codeHandle.dispose();
          codeHandle = null;
          return { error: errHandle };
        } catch {
          try { codeHandle?.dispose(); } catch {}
          try { errHandle?.dispose(); } catch {}
          return { error: new SandboxEscapeError(msg) };
        }
      });
    }

    runtime.setInterruptHandler(() => {
      if (disposed) return true;
      if (interruptFlag && Atomics.load(interruptFlag, 0) !== 0) {
        interrupted = true;
        return true;
      }
      if (signal?.aborted) {
        interrupted = true;
        return true;
      }
      if (Date.now() > deadline) {
        interrupted = true;
        return true;
      }
      return false;
    });

    // Inject the 4 host primitives + argsJson + userSource before running bootstrap.
    const argsJsonHandle = trackHandle(vm.newString(safeJsonStringify(args ?? {})));
    vm.setProp(vm.global, '__host_argsJson', argsJsonHandle);
    const userSourceHandle = trackHandle(vm.newString(String(source ?? '')));
    vm.setProp(vm.global, '__host_userSource', userSourceHandle);

    const assertBridgeBytes = (str, fieldName) => {
      if (Buffer.byteLength(str, 'utf8') > maxBridgeBytes) {
        throw new RangeError(`Sandbox bridge payload (${fieldName}) exceeded maxBridgeBytes (${maxBridgeBytes})`);
      }
    };

    const logFnHandle = trackHandle(vm.newFunction('__host_log', (levelHandle, msgHandle) => {
      if (disposed) return;
      if (logs.length >= MAX_SANDBOX_LOG_ENTRIES || totalLogChars >= MAX_SANDBOX_TOTAL_LOG_CHARS) return;
      const level = vm.getString(levelHandle);
      let msg = vm.getString(msgHandle);
      if (msg.length > MAX_SANDBOX_LOG_CHARS) {
        msg = `${msg.slice(0, MAX_SANDBOX_LOG_CHARS)}…`;
      }
      const line = level === 'log' || level === 'info' ? msg : `[${level}] ${msg}`;
      totalLogChars += line.length;
      logs.push(line);
      onLog?.(line);
    }));
    vm.setProp(vm.global, '__host_log', logFnHandle);

    const settleDeferred = (deferred, ok, payloadStr) => {
      if (disposed || !activeDeferreds.has(deferred)) return;
      activeDeferreds.delete(deferred);
      let strHandle = null;
      try {
        strHandle = vm.newString(payloadStr);
        if (ok) {
          deferred.resolve(strHandle);
        } else {
          deferred.reject(strHandle);
        }
      } catch (err) {
        onFatalGuestError?.(err);
        return;
      } finally {
        try { strHandle?.dispose(); } catch {}
        try { deferred.dispose(); } catch {}
      }
      schedulePump();
    };

    const callToolFnHandle = trackHandle(vm.newFunction('__host_callTool', (nameHandle, paramsJsonHandle, optsJsonHandle) => {
      const toolName = vm.getString(nameHandle);
      const paramsJson = vm.getString(paramsJsonHandle);
      const optsJson = optsJsonHandle ? vm.getString(optsJsonHandle) : '{}';

      const deferred = vm.newPromise();
      activeDeferreds.add(deferred);

      Promise.resolve()
        .then(async () => {
          assertBridgeBytes(paramsJson, 'callTool.params');
          assertBridgeBytes(optsJson, 'callTool.opts');
          if (typeof callTool !== 'function') {
            throw new ToolCallError(toolName, 'callTool is not available in this execution');
          }
          const params = paramsJson ? JSON.parse(paramsJson) : {};
          const parsedOpts = optsJson ? JSON.parse(optsJson) : {};
          const res = await callTool(toolName, params, {
            ...(parsedOpts && typeof parsedOpts === 'object' ? parsedOpts : {}),
            signal: hostController.signal,
          });
          return safeJsonStringify(res ?? null);
        })
        .then(
          (serialized) => settleDeferred(deferred, true, serialized),
          (err) => settleDeferred(deferred, false, serializeHostError(err)),
        )
        .catch((err) => onFatalGuestError?.(err));

      return deferred.handle;
    }));
    vm.setProp(vm.global, '__host_callTool', callToolFnHandle);

    const listToolsFnHandle = trackHandle(vm.newFunction('__host_listTools', (filterHandle) => {
      const filterStr = filterHandle ? vm.getString(filterHandle) : '';
      const filter = filterStr === '' ? undefined : filterStr;

      const deferred = vm.newPromise();
      activeDeferreds.add(deferred);

      Promise.resolve()
        .then(async () => {
          assertBridgeBytes(filterStr, 'listTools.filter');
          if (typeof listTools !== 'function') return '[]';
          const listed = await listTools(filter);
          const serialized = safeJsonStringify(listed ?? []);
          assertBridgeBytes(serialized, 'listTools.result');
          return serialized;
        })
        .then(
          (serialized) => settleDeferred(deferred, true, serialized),
          (err) => settleDeferred(deferred, false, serializeHostError(err)),
        )
        .catch((err) => onFatalGuestError?.(err));

      return deferred.handle;
    }));
    vm.setProp(vm.global, '__host_listTools', listToolsFnHandle);

    const spillFnHandle = trackHandle(vm.newFunction('__host_spill', (opHandle, argsJsonHandle) => {
      const op = vm.getString(opHandle);
      const argsJson = argsJsonHandle ? vm.getString(argsJsonHandle) : 'undefined';
      try {
        assertBridgeBytes(argsJson, `spill.${op}`);
        const parsedArg = argsJson === 'undefined' ? undefined : JSON.parse(argsJson);
        if (!spill || typeof spill[op] !== 'function' || (op !== 'read' && op !== 'grep' && op !== 'search' && op !== 'list' && op !== 'save')) {
          throw new Error(`spill.${op} is not available`);
        }
        if (op === 'search') {
          if (parsedArg === null || typeof parsedArg !== 'object' || typeof parsedArg.query !== 'string') {
            throw new TypeError('spill.search bridge expects { query: string, opts?: object }');
          }
          if (parsedArg.opts !== undefined && (parsedArg.opts === null || typeof parsedArg.opts !== 'object' || Array.isArray(parsedArg.opts))) {
            throw new TypeError('spill.search bridge expects opts to be an object');
          }
        }
        // save(payload, label?) crosses the bridge packed as one { payload, label } argument;
        // search(query, opts?) crosses as one { query, opts } argument.
        const res = op === 'save'
          ? spill.save(parsedArg?.payload, parsedArg?.label)
          : op === 'search'
            ? spill.search(parsedArg.query, parsedArg.opts)
            : spill[op](parsedArg);
        // quickjs-emscripten-core automatically disposes the returned handle via scope.manage().
        return vm.newString(safeJsonStringify(res ?? null));
      } catch (err) {
        throw new Error(serializeHostError(err));
      }
    }));
    vm.setProp(vm.global, '__host_spill', spillFnHandle);

    const effectiveState = typeof stateRpc === 'function' ? null : (sessionState ?? createSessionState());
    const maxStateRpcBytes = DEFAULT_MAX_STATE_BYTES + MAX_STATE_KEY_CHARS + 1024;
    const stateFnHandle = trackHandle(vm.newFunction('__host_state', (opHandle, keyHandle, valueJsonHandle) => {
      const op = vm.getString(opHandle);
      const key = keyHandle ? vm.getString(keyHandle) : '';
      const valueJson = valueJsonHandle ? vm.getString(valueJsonHandle) : '';
      try {
        if (disposed || interrupted || signal?.aborted || (interruptFlag && Atomics.load(interruptFlag, 0) !== 0)) {
          throw new Error('aborted');
        }
        if (key.length > MAX_STATE_KEY_CHARS) {
          throw new SessionStateLimitError(`state.${op}: key length exceeds ${MAX_STATE_KEY_CHARS} chars`);
        }
        if (op !== 'set' && valueJson.length > 0) {
          throw new TypeError(`state.${op}: unexpected value payload`);
        }
        if (Buffer.byteLength(key, 'utf8') + Buffer.byteLength(valueJson, 'utf8') > maxStateRpcBytes) {
          throw new SessionStateLimitError(`state.${op}: maxTotalBytes limit (${DEFAULT_MAX_STATE_BYTES} bytes) exceeded`);
        }
        const req = { op, key, valueJson };
        const res = typeof stateRpc === 'function'
          ? stateRpc(req)
          : applySessionStateRpc(effectiveState, req);
        if (op === 'get') {
          return vm.newString(res && res.found ? String(res.valueJson) : '');
        }
        if (op === 'delete') {
          return vm.newString(res && res.deleted ? 'true' : 'false');
        }
        if (op === 'keys') {
          return vm.newString(JSON.stringify(Array.isArray(res?.keys) ? res.keys : []));
        }
        return vm.newString('');
      } catch (err) {
        throw new Error(serializeHostError(err));
      }
    }));
    vm.setProp(vm.global, '__host_state', stateFnHandle);

    if (enableExec) {
      const cancelExecHandle = trackHandle(vm.newFunction('__host_cancelExec', (callIdHandle) => {
        const callId = callIdHandle ? vm.getString(callIdHandle) : '';
        const callCtrl = callId ? execControllers.get(callId) : undefined;
        if (callCtrl && !callCtrl.signal.aborted) {
          callCtrl.abort(new Error('exec call aborted'));
        }
      }));
      vm.setProp(vm.global, '__host_cancelExec', cancelExecHandle);

      const registerExecBridge = (hostName, fn, asJson) => {
        const handle = trackHandle(vm.newFunction(hostName, (toolNameHandle, cmdHandle, cmdArgsJsonHandle, optsJsonHandle, callIdHandle) => {
          const toolName = vm.getString(toolNameHandle);
          const cmd = vm.getString(cmdHandle);
          const cmdArgsJson = cmdArgsJsonHandle ? vm.getString(cmdArgsJsonHandle) : '[]';
          const optsJson = optsJsonHandle ? vm.getString(optsJsonHandle) : '{}';
          const callId = callIdHandle ? vm.getString(callIdHandle) : '';

          const deferred = vm.newPromise();
          activeDeferreds.add(deferred);
          const callController = new AbortController();
          if (callId) execControllers.set(callId, callController);

          Promise.resolve()
            .then(async () => {
              assertBridgeBytes(cmdArgsJson, `${asJson ? 'execJson' : 'execTool'}.args`);
              assertBridgeBytes(optsJson, `${asJson ? 'execJson' : 'execTool'}.opts`);
              if (typeof fn !== 'function') {
                throw new ToolCallError(toolName, `${asJson ? 'execJson' : 'execTool'} is not available in this execution`);
              }
              const cmdArgs = cmdArgsJson ? JSON.parse(cmdArgsJson) : [];
              const parsedOpts = optsJson ? JSON.parse(optsJson) : {};
              const safeOpts = {
                ...sanitizeExecOpts(parsedOpts),
                signal: mergeSignals(hostController.signal, callController.signal),
              };
              const res = await fn(toolName, cmd, cmdArgs, safeOpts);
              const serialized = asJson ? safeJsonStringify(res ?? null) : String(res ?? '');
              assertBridgeBytes(serialized, `${asJson ? 'execJson' : 'execTool'}.result`);
              return serialized;
            })
            .then(
              (serialized) => settleDeferred(deferred, true, serialized),
              (err) => settleDeferred(deferred, false, serializeHostError(err)),
            )
            .catch((err) => onFatalGuestError?.(err))
            .finally(() => {
              if (callId) execControllers.delete(callId);
              if (!callController.signal.aborted) {
                callController.abort(new Error('exec call finished'));
              }
            });

          return deferred.handle;
        }));
        vm.setProp(vm.global, hostName, handle);
      };
      registerExecBridge('__host_execTool', execTool, false);
      registerExecBridge('__host_execJson', execJson, true);
      registerExecBridge('__host_execResult', execResult, true);
    }

    // Evaluate guest bootstrap (captures host fns, deletes them from globalThis, defines frozen API).
    const bootstrapSource = buildGuestBootstrapSource({
      maxBridgeBytes,
      maxLogChars: MAX_SANDBOX_LOG_CHARS,
      toolErrNonce,
      allowExec: enableExec,
    });
    const bootRes = vm.evalCode(bootstrapSource, '<codemode-bootstrap>');
    if (bootRes.error) {
      const dumped = vm.dump(bootRes.error);
      bootRes.error.dispose();
      throw reviveGuestError(dumped, { interrupted, timeoutMs, signal, label, toolErrNonce });
    }
    bootRes.value.dispose();

    // Enforce memory limit AFTER bootstrap so small limits (>= 8 MiB) never break context setup.
    runtime.setMemoryLimit(memoryLimitBytes);

    // Invoke the one-shot bootstrap entrypoint (compiles user source via AsyncFunction).
    const evalRes = vm.evalCode('globalThis.__codemode_run()', label);
    if (evalRes.error) {
      const dumped = vm.dump(evalRes.error);
      evalRes.error.dispose();
      throw reviveGuestError(dumped, { interrupted, timeoutMs, signal, label, toolErrNonce });
    }
    const promiseHandle = trackHandle(evalRes.value);

    const guestPromise = new Promise((resolveRun, rejectRun) => {
      onFatalGuestError = rejectRun;
      const resolvedPromise = vm.resolvePromise(promiseHandle);
      schedulePump();
      resolvedPromise.then((outcome) => {
        if (disposed) return;
        if (outcome.error) {
          const dumped = vm.dump(outcome.error);
          outcome.error.dispose();
          rejectRun(reviveGuestError(dumped, { interrupted, timeoutMs, signal, label, toolErrNonce }));
          return;
        }
        try {
          const jsonStr = vm.getString(outcome.value);
          assertBridgeBytes(jsonStr, 'result');
          resolveRun(jsonStr === '' || jsonStr === undefined ? null : JSON.parse(jsonStr));
        } catch (err) {
          rejectRun(err);
        } finally {
          outcome.value.dispose();
        }
      }, rejectRun);
    });
    guestPromise.catch(() => {});

    const racers = [guestPromise];

    if (signal) {
      racers.push(new Promise((_resolve, reject) => {
        if (signal.aborted) {
          interrupted = true;
          hostController.abort(signal.reason);
          reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'aborted')));
          return;
        }
        signalListener = () => {
          interrupted = true;
          hostController.abort(signal.reason);
          reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'aborted')));
        };
        signal.addEventListener('abort', signalListener, { once: true });
      }));
    }

    if (Number.isInteger(timeoutMs) && timeoutMs > 0) {
      racers.push(new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          interrupted = true;
          const timeoutErr = new ExecutionTimeoutError(timeoutMs, label);
          hostController.abort(timeoutErr);
          reject(timeoutErr);
        }, timeoutMs);
        timer.unref?.();
      }));
    }

    return await Promise.race(racers);
  } finally {
    disposed = true;
    if (timer) clearTimeout(timer);
    if (signalListener && signal) {
      signal.removeEventListener('abort', signalListener);
    }
    if (!hostController.signal.aborted) {
      hostController.abort(new Error('sandbox disposed'));
    }
    for (const ctrl of execControllers.values()) {
      if (!ctrl.signal.aborted) ctrl.abort(new Error('sandbox disposed'));
    }
    execControllers.clear();
    for (const deferred of activeDeferreds) {
      try { deferred.dispose(); } catch {}
    }
    activeDeferreds.clear();
    for (let i = handlesToDispose.length - 1; i >= 0; i--) {
      try { handlesToDispose[i].dispose(); } catch {}
    }
    handlesToDispose.length = 0;
    let disposeClean = true;
    try { vm?.dispose(); } catch { disposeClean = false; }
    try { runtime?.dispose(); } catch { disposeClean = false; }
    onDisposeStatus?.(disposeClean);
  }
}

export async function executeInQuickJS(opts) {
  const { sandboxOptions = {}, spill, spillConfig } = opts;
  const mustRunInProcess = sandboxOptions?.inProcess === true
    || sandboxOptions?.provider !== undefined
    || sandboxOptions?.importer !== undefined
    || (spill != null && !spillConfig);

  if (mustRunInProcess) {
    return executeInQuickJSInProcess(opts);
  }

  const { executeInQuickJSWorker } = await import('./quickjs-worker-host.mjs');
  return executeInQuickJSWorker(opts);
}
