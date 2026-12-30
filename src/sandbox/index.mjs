// Optional QuickJS-WASM sandbox loader, configuration parsers, and --doctor probe.
// Zero core dependencies: the QuickJS WASM engine is loaded lazily via dynamic
// import() ONLY when sandbox === 'quickjs' (or supplied via sandboxOptions.provider).
// Fail-closed: if the optional runtime is missing, never fall back to host execution.
import { createRequire } from 'node:module';

export const VALID_SANDBOX_MODES = Object.freeze(['none', 'quickjs']);

export const DEFAULT_SANDBOX_MEMORY_MB = 64;
export const MIN_SANDBOX_MEMORY_MB = 8;
export const MAX_SANDBOX_MEMORY_MB = 1024;

export const DEFAULT_SANDBOX_STACK_KB = 512;
export const MIN_SANDBOX_STACK_KB = 64;
export const MAX_SANDBOX_STACK_KB = 8192;

export const DEFAULT_SANDBOX_MAX_BRIDGE_BYTES = 10 * 1024 * 1024; // 10 MiB hard cap
export const MIN_SANDBOX_MAX_BRIDGE_BYTES = 64 * 1024; // 64 KiB floor

export const QUICKJS_CORE_PKG = 'quickjs-emscripten-core';
export const QUICKJS_WASM_PKG = '@jitl/quickjs-ng-wasmfile-release-sync';
export const QUICKJS_META_PKG = 'quickjs-emscripten';

export const SANDBOX_INSTALL_HINT = `npm install ${QUICKJS_CORE_PKG} ${QUICKJS_WASM_PKG}`;

export const SANDBOX_ESCAPE_BLOCKED = 'SANDBOX_ESCAPE_BLOCKED';
export const SANDBOX_BLOCKED_GLOBALS = Object.freeze([
  'process',
  'fetch',
  'require',
  'WebAssembly',
  'execTool',
  'execJson',
  'execResult',
]);

export class SandboxConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SandboxConfigError';
    this.code = 'SANDBOX_CONFIG_ERROR';
  }
}

export class SandboxUnavailableError extends Error {
  constructor(message, { cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'SandboxUnavailableError';
    this.code = 'SANDBOX_UNAVAILABLE';
  }
}

export class SandboxImportError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SandboxImportError';
    this.code = 'SANDBOX_IMPORT_ERROR';
  }
}

export class SandboxEscapeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SandboxEscapeError';
    this.code = SANDBOX_ESCAPE_BLOCKED;
  }
}

export function parseSandboxMode(raw, source = '--sandbox') {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return 'none';
  }
  const normalized = String(raw).trim().toLowerCase();
  if (!VALID_SANDBOX_MODES.includes(normalized)) {
    throw new SandboxConfigError(
      `invalid ${source} value: "${raw}" (supported: ${VALID_SANDBOX_MODES.join(', ')})`,
    );
  }
  return normalized;
}

export function parseSandboxMemoryMb(raw, source = '--sandbox-memory-mb') {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_SANDBOX_MEMORY_MB;
  }
  const str = String(raw).trim();
  if (!/^[1-9]\d*$/.test(str)) {
    throw new SandboxConfigError(
      `${source} requires an integer between ${MIN_SANDBOX_MEMORY_MB} and ${MAX_SANDBOX_MEMORY_MB}, got: ${raw}`,
    );
  }
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n < MIN_SANDBOX_MEMORY_MB || n > MAX_SANDBOX_MEMORY_MB) {
    throw new SandboxConfigError(
      `${source} must be between ${MIN_SANDBOX_MEMORY_MB} and ${MAX_SANDBOX_MEMORY_MB} MiB, got: ${raw}`,
    );
  }
  return n;
}

export function parseSandboxStackKb(raw, source = '--sandbox-stack-kb') {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_SANDBOX_STACK_KB;
  }
  const str = String(raw).trim();
  if (!/^[1-9]\d*$/.test(str)) {
    throw new SandboxConfigError(
      `${source} requires an integer between ${MIN_SANDBOX_STACK_KB} and ${MAX_SANDBOX_STACK_KB}, got: ${raw}`,
    );
  }
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n < MIN_SANDBOX_STACK_KB || n > MAX_SANDBOX_STACK_KB) {
    throw new SandboxConfigError(
      `${source} must be between ${MIN_SANDBOX_STACK_KB} and ${MAX_SANDBOX_STACK_KB} KiB, got: ${raw}`,
    );
  }
  return n;
}

let cachedQuickJSModulePromise = null;

export function resetQuickJSModuleCache() {
  cachedQuickJSModulePromise = null;
}

function isModuleNotFoundError(err) {
  if (!err || typeof err !== 'object') return false;
  return err.code === 'ERR_MODULE_NOT_FOUND'
    || err.code === 'MODULE_NOT_FOUND'
    || /cannot find package|cannot find module/i.test(String(err.message ?? ''));
}

async function resolveQuickJSFromPackages(importer) {
  let coreErr = null;
  try {
    const [coreMod, wasmMod] = await Promise.all([
      importer(QUICKJS_CORE_PKG),
      importer(QUICKJS_WASM_PKG),
    ]);
    const factory = coreMod?.newQuickJSWASMModuleFromVariant ?? coreMod?.default?.newQuickJSWASMModuleFromVariant;
    if (typeof factory !== 'function') {
      throw new SandboxUnavailableError(
        `${QUICKJS_CORE_PKG} does not export newQuickJSWASMModuleFromVariant`,
      );
    }
    const variant = wasmMod?.default ?? wasmMod;
    return await factory(variant);
  } catch (err) {
    if (err instanceof SandboxUnavailableError) throw err;
    coreErr = err;
    if (!isModuleNotFoundError(err)) {
      throw new SandboxUnavailableError(
        `failed to initialize QuickJS-WASM sandbox: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }

  // Optional fallback: user installed the all-in-one quickjs-emscripten meta-package.
  try {
    const metaMod = await importer(QUICKJS_META_PKG);
    const getQuickJS = metaMod?.getQuickJS ?? metaMod?.default?.getQuickJS;
    if (typeof getQuickJS === 'function') {
      return await getQuickJS();
    }
  } catch (metaErr) {
    if (!isModuleNotFoundError(metaErr)) {
      throw new SandboxUnavailableError(
        `failed to initialize QuickJS-WASM sandbox (${QUICKJS_META_PKG}): ${metaErr instanceof Error ? metaErr.message : String(metaErr)}`,
        { cause: metaErr },
      );
    }
  }

  throw new SandboxUnavailableError(
    `QuickJS-WASM sandbox requested (--sandbox quickjs), but optional peer packages are not installed. `
    + `Install them with: ${SANDBOX_INSTALL_HINT}`,
    { cause: coreErr },
  );
}

/**
 * Lazily load and cache the compiled QuickJSWASMModule (singleton per process).
 * Individual executions MUST still create a fresh Runtime + Context per run.
 */
export async function loadQuickJSModule({ provider, importer = (spec) => import(spec) } = {}) {
  if (provider !== undefined && provider !== null) {
    const resolved = typeof provider === 'function' ? await provider() : provider;
    if (!resolved || typeof resolved.newRuntime !== 'function') {
      throw new SandboxConfigError(
        'sandboxOptions.provider must be a QuickJSWASMModule (or async factory returning one) with newRuntime()',
      );
    }
    return resolved;
  }

  if (importer === undefined || importer === null) {
    throw new SandboxConfigError('loadQuickJSModule: importer must be a function');
  }

  // Only use the process-level singleton cache for the default dynamic importer.
  const useCache = arguments.length === 0 || (!('importer' in (arguments[0] ?? {})) && !('provider' in (arguments[0] ?? {})));
  if (!useCache) {
    return resolveQuickJSFromPackages(importer);
  }

  if (!cachedQuickJSModulePromise) {
    cachedQuickJSModulePromise = resolveQuickJSFromPackages(importer).catch((err) => {
      // Never poison the cache after a failed load (e.g., packages installed later).
      cachedQuickJSModulePromise = null;
      throw err;
    });
  }
  return cachedQuickJSModulePromise;
}

/**
 * Lightweight, synchronous --doctor probe (never instantiates WASM).
 */
export function probeQuickJSSandbox({ resolvePkg } = {}) {
  const req = resolvePkg ? null : createRequire(import.meta.url);
  const canResolve = (pkg) => {
    try {
      if (resolvePkg) return Boolean(resolvePkg(pkg));
      req.resolve(pkg);
      return true;
    } catch {
      return false;
    }
  };

  const hasCore = canResolve(QUICKJS_CORE_PKG);
  const hasWasm = canResolve(QUICKJS_WASM_PKG);
  if (hasCore && hasWasm) {
    return {
      quickjs: {
        status: 'available',
        engine: 'quickjs-ng',
        packages: { [QUICKJS_CORE_PKG]: true, [QUICKJS_WASM_PKG]: true },
      },
    };
  }

  const hasMeta = canResolve(QUICKJS_META_PKG);
  if (hasMeta) {
    return {
      quickjs: {
        status: 'available',
        engine: 'quickjs-emscripten',
        packages: { [QUICKJS_META_PKG]: true },
      },
    };
  }

  return {
    quickjs: {
      status: 'not-installed',
      engine: null,
      packages: { [QUICKJS_CORE_PKG]: hasCore, [QUICKJS_WASM_PKG]: hasWasm },
      install: SANDBOX_INSTALL_HINT,
    },
  };
}
