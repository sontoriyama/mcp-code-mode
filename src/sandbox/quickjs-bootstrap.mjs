// Pure ES2023 guest bootstrap executed inside each fresh QuickJS-WASM Context
// BEFORE user code runs. Captures the 4 narrow host primitives AND all required
// JS intrinsics into a closure, deletes host hooks from globalThis, and installs
// frozen capability-checked bindings: tools (Proxy), callTool, listTools, spill,
// mapBounded, args, console, ToolCallError.

import { DEFAULT_MAX_STATE_BYTES, MAX_STATE_KEY_CHARS, STATE_LIMIT_EXCEEDED } from '../session-state.mjs';
import { SANDBOX_BLOCKED_GLOBALS, SANDBOX_ESCAPE_BLOCKED } from './index.mjs';

export function buildGuestBootstrapSource({
  maxBridgeBytes = 10 * 1024 * 1024,
  maxLogChars = 16384,
  toolErrNonce = '',
  allowExec = false,
} = {}) {
  const safeBridgeLimit = Number.isInteger(maxBridgeBytes) && maxBridgeBytes > 0
    ? maxBridgeBytes
    : 10 * 1024 * 1024;
  const safeStateRpcLimit = DEFAULT_MAX_STATE_BYTES + MAX_STATE_KEY_CHARS + 1024;
  const safeLogLimit = Number.isInteger(maxLogChars) && maxLogChars > 0
    ? maxLogChars
    : 16384;
  const safeToolErrNonce = typeof toolErrNonce === 'string' ? toolErrNonce : '';
  const enableExec = Boolean(allowExec);
  const effectiveBlockedGlobals = enableExec
    ? SANDBOX_BLOCKED_GLOBALS.filter((g) => g !== 'execTool' && g !== 'execJson' && g !== 'execResult')
    : SANDBOX_BLOCKED_GLOBALS;

  return `(function __codemodeBootstrap() {
  'use strict';

  const MAX_BRIDGE_BYTES = ${safeBridgeLimit};
  const MAX_STATE_KEY_CHARS = ${MAX_STATE_KEY_CHARS};
  const MAX_STATE_RPC_BYTES = ${safeStateRpcLimit};
  const MAX_LOG_CHARS = ${safeLogLimit};
  const _TOOL_ERR_NONCE = ${JSON.stringify(safeToolErrNonce)};

  // Capture tamper-resistant references to built-in intrinsics before user code runs.
  const _jsonStringify = JSON.stringify;
  const _jsonParse = JSON.parse;
  const _objectKeys = Object.keys;
  const _objectFreeze = Object.freeze;
  const _objectIsFrozen = Object.isFrozen;
  const _objectCreate = Object.create;
  const _objectDefineProperty = Object.defineProperty;
  const _WeakMap = WeakMap;
  const _weakMapGet = WeakMap.prototype.get;
  const _weakMapSet = WeakMap.prototype.set;
  const _hostToolErrors = new _WeakMap();
  const _arrayIsArray = Array.isArray;
  const _arrayFrom = Array.from;
  const _numberIsFinite = Number.isFinite;
  const _mathMax = Math.max;
  const _mathMin = Math.min;
  const _mathFloor = Math.floor;
  const _Promise = Promise;
  const _promiseAll = Promise.all.bind(Promise);
  const _promiseRace = Promise.race.bind(Promise);
  const _AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const _call = Function.prototype.call;
  const _arrPush = Array.prototype.push;
  const _arrPop = Array.prototype.pop;
  const _arrSplice = Array.prototype.splice;
  const _arrJoin = Array.prototype.join;
  const _arrIncludes = Array.prototype.includes;
  const _strSlice = String.prototype.slice;
  const _strTrim = String.prototype.trim;
  const _SymbolIterator = Symbol.iterator;
  const _RangeError = RangeError;
  const _TypeError = TypeError;
  const _Error = Error;
  const _Proxy = Proxy;

  const _callTool = globalThis.__host_callTool;
  const _listTools = globalThis.__host_listTools;
  const _spill = globalThis.__host_spill;
  const _state = globalThis.__host_state;
  const _log = globalThis.__host_log;
  const _argsJson = globalThis.__host_argsJson;
  const _userSource = globalThis.__host_userSource;
  ${enableExec ? 'const _execTool = globalThis.__host_execTool;\n  const _execJson = globalThis.__host_execJson;\n  const _execResult = globalThis.__host_execResult;\n  const _cancelExec = globalThis.__host_cancelExec;' : ''}

  delete globalThis.__host_callTool;
  delete globalThis.__host_listTools;
  delete globalThis.__host_spill;
  delete globalThis.__host_state;
  delete globalThis.__host_log;
  delete globalThis.__host_argsJson;
  delete globalThis.__host_userSource;
  ${enableExec ? 'delete globalThis.__host_execTool;\n  delete globalThis.__host_execJson;\n  delete globalThis.__host_execResult;\n  delete globalThis.__host_cancelExec;' : ''}

  function makeSandboxEscapeError(surface) {
    const err = new _Error('Sandbox escape blocked: "' + surface + '" is not available inside --sandbox quickjs');
    _objectDefineProperty(err, 'name', {
      __proto__: null,
      value: 'SandboxEscapeError',
      writable: false,
      enumerable: true,
      configurable: false,
    });
    _objectDefineProperty(err, 'code', {
      __proto__: null,
      value: ${JSON.stringify(SANDBOX_ESCAPE_BLOCKED)},
      writable: false,
      enumerable: true,
      configurable: false,
    });
    return err;
  }

  const blockedGlobals = ${JSON.stringify(effectiveBlockedGlobals)};
  for (let i = 0; i < blockedGlobals.length; i++) {
    const surface = blockedGlobals[i];
    const block = () => {
      throw makeSandboxEscapeError(surface);
    };
    _objectDefineProperty(globalThis, surface, {
      get: block,
      set: block,
      enumerable: false,
      configurable: false,
    });
  }

  function safeJsonStringify(value, maxBytes) {
    const limit = typeof maxBytes === 'number' && maxBytes > 0 ? maxBytes : MAX_BRIDGE_BYTES;
    const ancestors = [];
    let total = 0;

    function addLen(n) {
      total += n;
      if (total > limit) {
        throw new _RangeError('Sandbox bridge payload exceeded maxBridgeBytes (' + limit + ')');
      }
    }

    function encode(v) {
      if (v === null) { addLen(4); return 'null'; }
      const t = typeof v;
      if (t === 'boolean') { const s = v ? 'true' : 'false'; addLen(s.length); return s; }
      if (t === 'number') {
        const s = _numberIsFinite(v) ? String(v) : 'null';
        addLen(s.length);
        return s;
      }
      if (t === 'bigint') {
        const s = _jsonStringify(v.toString() + 'n');
        addLen(s.length);
        return s;
      }
      if (t === 'string') {
        if (v.length > limit) {
          throw new _RangeError('Sandbox bridge payload exceeded maxBridgeBytes (' + limit + ')');
        }
        const s = _jsonStringify(v);
        addLen(s.length);
        return s;
      }
      if (t === 'undefined' || t === 'function' || t === 'symbol') {
        return undefined;
      }
      if (typeof v.toJSON === 'function') {
        v = v.toJSON();
        if (v === null || typeof v !== 'object') return encode(v);
      }
      if (_call.call(_arrIncludes, ancestors, v)) {
        addLen(12);
        return '"[Circular]"';
      }
      _call.call(_arrPush, ancestors, v);
      try {
        if (_arrayIsArray(v)) {
          addLen(2);
          const parts = [];
          for (let i = 0; i < v.length; i++) {
            if (i > 0) addLen(1);
            const item = encode(v[i]);
            if (item === undefined) {
              addLen(4);
              _call.call(_arrPush, parts, 'null');
            } else {
              _call.call(_arrPush, parts, item);
            }
          }
          return '[' + _call.call(_arrJoin, parts, ',') + ']';
        }
        addLen(2);
        const keys = _objectKeys(v);
        const parts = [];
        let first = true;
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          const encodedVal = encode(v[k]);
          if (encodedVal === undefined) continue;
          const encodedKey = _jsonStringify(k);
          addLen(encodedKey.length + 1 + (first ? 0 : 1));
          first = false;
          _call.call(_arrPush, parts, encodedKey + ':' + encodedVal);
        }
        return '{' + _call.call(_arrJoin, parts, ',') + '}';
      } finally {
        _call.call(_arrPop, ancestors);
      }
    }

    const out = encode(value);
    return out === undefined ? 'null' : out;
  }

  function deepFreeze(obj) {
    if (!obj || typeof obj !== 'object' || _objectIsFrozen(obj)) return obj;
    const keys = _objectKeys(obj);
    for (let i = 0; i < keys.length; i++) {
      deepFreeze(obj[keys[i]]);
    }
    return _objectFreeze(obj);
  }

  function defineDataProp(obj, key, value) {
    _objectDefineProperty(obj, key, {
      __proto__: null,
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  class ToolCallError extends _Error {
    constructor(toolName, message, meta) {
      super(message);
      defineDataProp(this, 'name', 'ToolCallError');
      defineDataProp(this, 'toolName', toolName);
      if (meta && typeof meta === 'object') {
        if (meta.server !== undefined) defineDataProp(this, 'server', meta.server);
        if (meta.code !== undefined) defineDataProp(this, 'code', meta.code);
        if (meta.isRetryable !== undefined) defineDataProp(this, 'isRetryable', meta.isRetryable);
        if (meta.exitCode !== undefined) defineDataProp(this, 'exitCode', meta.exitCode);
      }
    }
  }

  function parseStructuredHostError(str) {
    try {
      const parsed = _jsonParse(str);
      if (parsed && typeof parsed === 'object' && parsed.__mcpErr === true) {
        if (parsed.isToolCallError === true || parsed.name === 'ToolCallError') {
          const errName = typeof parsed.name === 'string' && parsed.name ? parsed.name : 'ToolCallError';
          const errToolName = parsed.toolName || 'unknown';
          const errMessage = parsed.message || 'Tool call failed';
          const err = new ToolCallError(errToolName, errMessage, parsed);
          if (errName !== 'ToolCallError') {
            defineDataProp(err, 'name', errName);
          }
          _call.call(_weakMapSet, _hostToolErrors, err, {
            name: errName,
            toolName: errToolName,
            message: errMessage,
            ...(parsed.code !== undefined ? { code: parsed.code } : {}),
            ...(parsed.exitCode !== undefined ? { exitCode: parsed.exitCode } : {}),
          });
          return err;
        }
        const errMsg = parsed.message || 'Host error';
        const err = parsed.name === 'TypeError'
          ? new _TypeError(errMsg)
          : (parsed.name === 'RangeError' || parsed.name === 'SessionStateLimitError')
            ? new _RangeError(errMsg)
            : new _Error(errMsg);
        if (typeof parsed.name === 'string' && parsed.name) defineDataProp(err, 'name', parsed.name);
        if (parsed.code !== undefined) defineDataProp(err, 'code', parsed.code);
        return err;
      }
    } catch {
      // Not structured JSON.
    }
    return null;
  }

  function reviveHostError(raw) {
    if (typeof raw === 'string') {
      return parseStructuredHostError(raw) || new _Error(raw);
    }
    if (raw instanceof _Error) {
      const msg = typeof raw.message === 'string' ? raw.message : String(raw);
      return parseStructuredHostError(msg) || raw;
    }
    return new _Error(String(raw));
  }

  function formatLogArg(v) {
    if (typeof v === 'string') {
      return v.length <= MAX_LOG_CHARS ? v : _call.call(_strSlice, v, 0, MAX_LOG_CHARS) + '…';
    }
    if (v === null || v === undefined || typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') {
      return String(v);
    }
    if (v instanceof _Error) {
      return v.name + ': ' + v.message;
    }
    try {
      const s = safeJsonStringify(v, MAX_LOG_CHARS);
      return s.length <= MAX_LOG_CHARS ? s : _call.call(_strSlice, s, 0, MAX_LOG_CHARS) + '…';
    } catch {
      return '[Unserializable]';
    }
  }

  function emitLog(level, parts) {
    let text = '';
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) text += ' ';
      text += formatLogArg(parts[i]);
      if (text.length > MAX_LOG_CHARS) {
        text = _call.call(_strSlice, text, 0, MAX_LOG_CHARS) + '…';
        break;
      }
    }
    _log(level, text);
  }

  const sandboxConsole = _objectFreeze({
    log: (...parts) => emitLog('log', parts),
    info: (...parts) => emitLog('info', parts),
    warn: (...parts) => emitLog('warn', parts),
    error: (...parts) => emitLog('error', parts),
    debug: (...parts) => emitLog('debug', parts),
  });

  function assertValidSignal(value) {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'object' || typeof value.aborted !== 'boolean') {
      const detail = typeof value === 'number'
        ? 'got number (' + value + ')'
        : 'got ' + typeof value;
      throw new _TypeError('opts.signal must be an AbortSignal (note: mapBounded passes 3 arguments: (item, index, signal) => ...); ' + detail);
    }
    return value;
  }

  async function callTool(name, input, opts) {
    if (typeof name !== 'string' || _call.call(_strTrim, name).length === 0) {
      throw new _TypeError('callTool(name, input, opts) requires a non-empty tool name');
    }
    const paramsJson = safeJsonStringify(input === undefined ? {} : input, MAX_BRIDGE_BYTES);
    const safeOpts = {};
    if (opts && typeof opts === 'object') {
      const sig = assertValidSignal(opts.signal);
      if (sig && sig.aborted) {
        throw sig.reason || new _Error('aborted');
      }
      if (typeof opts.timeout === 'number' && _numberIsFinite(opts.timeout) && opts.timeout > 0) {
        safeOpts.timeout = _mathFloor(opts.timeout);
      }
      if (opts.maxBytes !== undefined) {
        if (typeof opts.maxBytes !== 'number' || !_numberIsFinite(opts.maxBytes) || _mathFloor(opts.maxBytes) !== opts.maxBytes || opts.maxBytes <= 0) {
          throw new _TypeError('execResult: opts.maxBytes must be a positive integer');
        }
        safeOpts.maxBytes = opts.maxBytes;
      }
    }
    const optsJson = _jsonStringify(safeOpts);
    let raw;
    try {
      raw = await _callTool(name, paramsJson, optsJson);
    } catch (err) {
      throw reviveHostError(err);
    }
    return raw === '' || raw === undefined ? null : _jsonParse(raw);
  }

  async function listTools(filter) {
    const filterStr = filter === undefined || filter === null ? '' : String(filter);
    let raw;
    try {
      raw = await _listTools(filterStr);
    } catch (err) {
      throw reviveHostError(err);
    }
    return raw === '' || raw === undefined ? [] : _jsonParse(raw);
  }

  function makeNamespaceProxy(prefix) {
    return new _Proxy(_objectCreate(null), {
      get(_target, prop) {
        if (typeof prop === 'symbol') return undefined;
        if (prop === 'then' || prop === 'catch' || prop === 'finally' || prop === 'toJSON') return undefined;
        const nextPrefix = prefix ? prefix + '.' + prop : prop;
        if (prefix === '' && prop === 'call') {
          return callTool;
        }
        if (prefix === '' && prop === 'mcp') {
          return makeNamespaceProxy('mcp');
        }
        const fn = function (input, opts) {
          return callTool(nextPrefix, input, opts);
        };
        return new _Proxy(fn, {
          get(_fnTarget, subProp) {
            if (typeof subProp === 'symbol') return undefined;
            if (subProp === 'then' || subProp === 'catch' || subProp === 'finally' || subProp === 'toJSON') return undefined;
            return makeNamespaceProxy(nextPrefix)[subProp];
          },
          apply(_fnTarget, _thisArg, argList) {
            return callTool(nextPrefix, argList[0], argList[1]);
          },
        });
      },
    });
  }

  const tools = makeNamespaceProxy('');

  function invokeSpill(op, arg) {
    const argsJson = arg === undefined ? 'undefined' : safeJsonStringify(arg, MAX_BRIDGE_BYTES);
    let raw;
    try {
      raw = _spill(op, argsJson);
    } catch (err) {
      throw reviveHostError(err);
    }
    return raw === '' || raw === undefined ? null : _jsonParse(raw);
  }

  const spill = _objectFreeze({
    read: (nameOrPathOrOpts) => invokeSpill('read', nameOrPathOrOpts),
    grep: (opts) => invokeSpill('grep', opts),
    search: (query, opts) => invokeSpill('search', { query, opts }),
    list: (opts) => invokeSpill('list', opts),
    save: (payload, label) => invokeSpill('save', { payload, label }),
  });

  function makeStateLimitError(message) {
    const err = new _RangeError(message);
    defineDataProp(err, 'name', 'SessionStateLimitError');
    defineDataProp(err, 'code', ${JSON.stringify(STATE_LIMIT_EXCEEDED)});
    return err;
  }

  function invokeState(op, key, valueJson) {
    if (typeof _state !== 'function') {
      throw new _TypeError('state is not available in this execution');
    }
    let raw;
    try {
      raw = _state(op, key, valueJson);
    } catch (err) {
      throw reviveHostError(err);
    }
    return raw === undefined || raw === null ? '' : String(raw);
  }

  function assertStateKey(op, key) {
    if (typeof key !== 'string' || key.length === 0) {
      throw new _TypeError('state.' + op + ': key must be a non-empty string');
    }
    if (key.length > MAX_STATE_KEY_CHARS) {
      throw makeStateLimitError('state.' + op + ': key length exceeds ' + MAX_STATE_KEY_CHARS + ' chars');
    }
  }

  const state = _objectFreeze({
    get(key) {
      assertStateKey('get', key);
      const raw = invokeState('get', key, '');
      return raw === '' ? undefined : _jsonParse(raw);
    },
    set(key, value) {
      assertStateKey('set', key);
      let valueJson;
      try {
        valueJson = _jsonStringify(value);
      } catch (err) {
        throw new _TypeError('state.set: value must be JSON-serializable: ' + (err && err.message ? err.message : String(err)));
      }
      if (valueJson === undefined) {
        throw new _TypeError('state.set: value must be JSON-serializable (use state.delete(key) to remove a key)');
      }
      if (key.length + valueJson.length > MAX_STATE_RPC_BYTES) {
        throw makeStateLimitError('state.set: maxTotalBytes limit (${DEFAULT_MAX_STATE_BYTES} bytes) exceeded');
      }
      invokeState('set', key, valueJson);
    },
    delete(key) {
      assertStateKey('delete', key);
      return invokeState('delete', key, '') === 'true';
    },
    keys() {
      const raw = invokeState('keys', '', '');
      return raw === '' ? [] : _jsonParse(raw);
    },
    clear() {
      invokeState('clear', '', '');
    },
  });

  function serializeSettledError(err) {
    const hostMeta = (err && (typeof err === 'object' || typeof err === 'function'))
      ? _call.call(_weakMapGet, _hostToolErrors, err)
      : undefined;
    if (hostMeta) {
      const out = {};
      defineDataProp(out, 'name', hostMeta.name);
      defineDataProp(out, 'message', hostMeta.message);
      if (
        (typeof hostMeta.code === 'string' && hostMeta.code)
        || (typeof hostMeta.code === 'number' && _numberIsFinite(hostMeta.code))
      ) {
        defineDataProp(out, 'code', hostMeta.code);
      }
      if (typeof hostMeta.toolName === 'string' && hostMeta.toolName) {
        defineDataProp(out, 'toolName', hostMeta.toolName);
      }
      return out;
    }
    if (err && typeof err === 'object') {
      let name = 'Error';
      let message = '';
      let code;
      let toolName;
      try {
        if (typeof err.name === 'string' && err.name) name = err.name;
      } catch {}
      try {
        message = typeof err.message === 'string' ? err.message : String(err);
      } catch {
        message = 'Error';
      }
      try {
        if (
          (typeof err.code === 'string' && err.code)
          || (typeof err.code === 'number' && _numberIsFinite(err.code))
        ) {
          code = err.code;
        }
      } catch {}
      try {
        if (typeof err.toolName === 'string' && err.toolName) {
          toolName = err.toolName;
        }
      } catch {}
      const out = {};
      defineDataProp(out, 'name', name);
      defineDataProp(out, 'message', message);
      if (code !== undefined) defineDataProp(out, 'code', code);
      if (toolName !== undefined) defineDataProp(out, 'toolName', toolName);
      return out;
    }
    const out = {};
    defineDataProp(out, 'name', 'Error');
    defineDataProp(out, 'message', typeof err === 'string' ? err : String(err));
    return out;
  }

  async function mapBounded(items, concurrency, fn, opts) {
    if (items === null || items === undefined || typeof items[_SymbolIterator] !== 'function') {
      throw new _TypeError('mapBounded: items must be iterable');
    }
    if (typeof fn !== 'function') {
      throw new _TypeError('mapBounded: fn must be a function');
    }
    if (opts !== undefined && opts !== null && (typeof opts !== 'object' || _arrayIsArray(opts))) {
      throw new _TypeError('mapBounded: opts must be an object');
    }
    if (opts && opts.settle !== undefined && typeof opts.settle !== 'boolean') {
      throw new _TypeError('mapBounded: opts.settle must be a boolean');
    }
    const settle = Boolean(opts && opts.settle === true);
    const outerSignal = assertValidSignal(opts ? opts.signal : undefined);
    if (outerSignal && outerSignal.aborted) {
      throw outerSignal.reason || new _Error('aborted');
    }
    const list = _arrayFrom(items);
    if (list.length === 0) return [];
    const limit = _mathMax(1, _mathMin(32, _mathFloor(Number(concurrency) || 1)));
    const results = new Array(list.length);
    let localAborted = false;
    let localReason = undefined;
    const abortListeners = [];
    const batchSignal = _objectFreeze({
      get aborted() {
        return localAborted || Boolean(outerSignal && outerSignal.aborted);
      },
      get reason() {
        if (localAborted) return localReason;
        return outerSignal ? outerSignal.reason : undefined;
      },
      addEventListener(type, listener) {
        if (type === 'abort' && typeof listener === 'function' && !_call.call(_arrIncludes, abortListeners, listener)) {
          _call.call(_arrPush, abortListeners, listener);
        }
      },
      removeEventListener(type, listener) {
        if (type !== 'abort') return;
        for (let i = abortListeners.length - 1; i >= 0; i--) {
          if (abortListeners[i] === listener) {
            _call.call(_arrSplice, abortListeners, i, 1);
          }
        }
      },
    });

    function abortBatch(err) {
      if (localAborted) return;
      localAborted = true;
      localReason = err;
      const snapshot = _arrayFrom(abortListeners);
      for (let i = 0; i < snapshot.length; i++) {
        try { snapshot[i](); } catch {}
      }
    }

    let rejectOnOuterAbort = null;
    const canListenOuter = Boolean(outerSignal && typeof outerSignal.addEventListener === 'function');
    const outerAbortPromise = canListenOuter
      ? new _Promise((_resolve, reject) => { rejectOnOuterAbort = reject; })
      : null;
    if (outerAbortPromise) outerAbortPromise.catch(() => {});
    const onOuterAbort = () => {
      const reason = outerSignal.reason || new _Error('aborted');
      abortBatch(reason);
      if (rejectOnOuterAbort) rejectOnOuterAbort(reason);
    };
    if (canListenOuter) {
      outerSignal.addEventListener('abort', onOuterAbort);
    }

    let cursor = 0;
    let failed = false;

    async function worker() {
      while (!failed) {
        if (batchSignal.aborted) {
          throw batchSignal.reason || new _Error('aborted');
        }
        const idx = cursor++;
        if (idx >= list.length) return;
        try {
          const value = await fn(list[idx], idx, batchSignal);
          if (outerSignal && outerSignal.aborted) {
            throw outerSignal.reason || new _Error('aborted');
          }
          if (settle) {
            const entry = {};
            defineDataProp(entry, 'ok', true);
            defineDataProp(entry, 'value', value);
            results[idx] = entry;
          } else {
            results[idx] = value;
          }
        } catch (err) {
          if (settle) {
            if (outerSignal && outerSignal.aborted) {
              throw outerSignal.reason || new _Error('aborted');
            }
            const entry = {};
            defineDataProp(entry, 'ok', false);
            defineDataProp(entry, 'error', serializeSettledError(err));
            results[idx] = entry;
          } else {
            failed = true;
            abortBatch(err);
            throw err;
          }
        }
      }
    }

    const workers = [];
    const count = _mathMin(limit, list.length);
    for (let i = 0; i < count; i++) {
      _call.call(_arrPush, workers, worker());
    }
    try {
      const allDone = _promiseAll(workers);
      if (outerAbortPromise) {
        allDone.catch(() => {});
        await _promiseRace([allDone, outerAbortPromise]);
      } else {
        await allDone;
      }
      if (outerSignal && outerSignal.aborted) {
        throw outerSignal.reason || new _Error('aborted');
      }
    } catch (err) {
      failed = true;
      abortBatch(err);
      throw err;
    } finally {
      if (canListenOuter && typeof outerSignal.removeEventListener === 'function') {
        outerSignal.removeEventListener('abort', onOuterAbort);
      }
    }
    return results;
  }

  ${enableExec ? `
  let _nextExecCallId = 1;

  function validateExecCall(toolName, cmd, cmdArgs, opts) {
    const safeName = typeof toolName === 'string' && _call.call(_strTrim, toolName).length > 0 ? toolName : 'execTool';
    let allStrings = _arrayIsArray(cmdArgs);
    if (allStrings) {
      for (let i = 0; i < cmdArgs.length; i++) {
        if (typeof cmdArgs[i] !== 'string') { allStrings = false; break; }
      }
    }
    if (
      typeof toolName !== 'string'
      || _call.call(_strTrim, toolName).length === 0
      || typeof cmd !== 'string'
      || _call.call(_strTrim, cmd).length === 0
      || !allStrings
      || (opts !== undefined && opts !== null && (typeof opts !== 'object' || _arrayIsArray(opts)))
    ) {
      throw new ToolCallError(
        safeName,
        'expected signature: execTool(toolName, cmd, args: string[], opts?)',
      );
    }
    const safeOpts = {};
    let sig;
    if (opts && typeof opts === 'object') {
      sig = assertValidSignal(opts.signal);
      if (sig && sig.aborted) {
        throw sig.reason || new _Error('aborted');
      }
      if (typeof opts.timeout === 'number' && _numberIsFinite(opts.timeout) && opts.timeout > 0) {
        safeOpts.timeout = _mathFloor(opts.timeout);
      }
      if (opts.maxBytes !== undefined) {
        if (typeof opts.maxBytes !== 'number' || !_numberIsFinite(opts.maxBytes) || _mathFloor(opts.maxBytes) !== opts.maxBytes || opts.maxBytes <= 0) {
          throw new _TypeError('execResult: opts.maxBytes must be a positive integer');
        }
        safeOpts.maxBytes = opts.maxBytes;
      }
      if (opts.cwd !== undefined) {
        if (typeof opts.cwd !== 'string' || _call.call(_strTrim, opts.cwd).length === 0) {
          throw new _TypeError('execTool: opts.cwd must be a non-empty string');
        }
        safeOpts.cwd = opts.cwd;
      }
    }
    return {
      argsJson: safeJsonStringify(cmdArgs, MAX_BRIDGE_BYTES),
      optsJson: _jsonStringify(safeOpts),
      signal: sig,
    };
  }

  async function runGuestExec(hostFn, toolName, cmd, cmdArgs, opts) {
    const { argsJson, optsJson, signal } = validateExecCall(toolName, cmd, cmdArgs, opts);
    const callId = String(_nextExecCallId++);
    const canCancel = Boolean(signal && typeof signal.addEventListener === 'function' && typeof _cancelExec === 'function');
    const onAbort = () => {
      try { _cancelExec(callId); } catch {}
    };
    if (canCancel) {
      signal.addEventListener('abort', onAbort);
      if (signal.aborted) {
        try {
          if (typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
        } catch {}
        throw signal.reason || new _Error('aborted');
      }
    }
    try {
      return await hostFn(toolName, cmd, argsJson, optsJson, callId);
    } catch (err) {
      throw reviveHostError(err);
    } finally {
      if (canCancel && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  async function execTool(toolName, cmd, cmdArgs, opts) {
    const raw = await runGuestExec(_execTool, toolName, cmd, cmdArgs, opts);
    return raw === undefined || raw === null ? '' : String(raw);
  }

  async function execJson(toolName, cmd, cmdArgs, opts) {
    const raw = await runGuestExec(_execJson, toolName, cmd, cmdArgs, opts);
    return raw === '' || raw === undefined ? null : _jsonParse(raw);
  }

  async function execResult(toolName, cmd, cmdArgs, opts) {
    const raw = await runGuestExec(_execResult, toolName, cmd, cmdArgs, opts);
    return raw === '' || raw === undefined ? null : _jsonParse(raw);
  }
  ` : ''}

  const args = deepFreeze(_jsonParse(_argsJson || '{}'));

  const globals = {
    tools,
    args,
    spill,
    state,
    listTools,
    callTool,
    mapBounded,
    ${enableExec ? 'execTool,\n    execJson,\n    execResult,' : ''}
    console: sandboxConsole,
    ToolCallError,
  };
  const globalKeys = _objectKeys(globals);
  for (let i = 0; i < globalKeys.length; i++) {
    const k = globalKeys[i];
    _objectDefineProperty(globalThis, k, {
      value: globals[k],
      writable: false,
      enumerable: true,
      configurable: false,
    });
  }

  // Compile user source via AsyncFunction (no textual IIFE interpolation) so
  // malformed closing braces cannot break out of the serialization wrapper.
  _objectDefineProperty(globalThis, '__codemode_run', {
    value: async function __codemode_run() {
      delete globalThis.__codemode_run;
      const userFn = new _AsyncFunction(
        'tools',
        'args',
        'spill',
        'state',
        'listTools',
        'callTool',
        'mapBounded',
        'console',
        ${enableExec ? "'execTool',\n        'execJson',\n        'execResult'," : ''}
        "'use strict';\\n" + _userSource,
      );
      try {
        const value = await userFn(tools, args, spill, state, listTools, callTool, mapBounded, sandboxConsole${enableExec ? ', execTool, execJson, execResult' : ''});
        return safeJsonStringify(value, MAX_BRIDGE_BYTES);
      } catch (err) {
        const hostMeta = (err && (typeof err === 'object' || typeof err === 'function'))
          ? _call.call(_weakMapGet, _hostToolErrors, err)
          : undefined;
        if (hostMeta && _TOOL_ERR_NONCE) {
          const carrier = new _Error(hostMeta.message);
          defineDataProp(carrier, 'name', hostMeta.name);
          defineDataProp(carrier, 'toolName', hostMeta.toolName);
          defineDataProp(carrier, '__mcpToolErrNonce', _TOOL_ERR_NONCE);
          if (hostMeta.code !== undefined) defineDataProp(carrier, 'code', hostMeta.code);
          if (hostMeta.exitCode !== undefined) defineDataProp(carrier, 'exitCode', hostMeta.exitCode);
          try {
            if (typeof err.stack === 'string' && err.stack) defineDataProp(carrier, 'stack', err.stack);
          } catch {}
          throw carrier;
        }
        throw err;
      }
    },
    writable: false,
    enumerable: false,
    configurable: true,
  });
})();`;
}
