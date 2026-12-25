// Installs worker-local restrictions for `--policy readonly`:
// - Blocks child_process, network (http/https/http2/net/tls/dgram/dns/fetch/WebSocket),
//   cluster, and worker_threads with READONLY_POLICY_BLOCKED.
// - Redirects fs / node:fs and fs/promises / node:fs/promises to readonly shims where
//   write/mutation methods fail with READONLY_POLICY_BLOCKED while reads continue to work.
import Module from 'node:module';

const BLOCKED_BUILTINS = new Set([
  'child_process',
  'http',
  'https',
  'http2',
  'net',
  'tls',
  'dgram',
  'dns',
  'dns/promises',
  'cluster',
  'worker_threads',
  'vm',
  'inspector',
  'inspector/promises',
]);

const FS_SHIM_URL = new URL('./readonly-fs-shim.mjs', import.meta.url).href;
const FSP_SHIM_URL = new URL('./readonly-fs-promises-shim.mjs', import.meta.url).href;

function makeBlockedError(target) {
  const err = new Error(`"${target}" is blocked under --policy readonly`);
  err.name = 'ReadOnlyPolicyBlockedError';
  err.code = 'READONLY_POLICY_BLOCKED';
  return err;
}

function stripNodePrefix(specifier) {
  return specifier.startsWith('node:') ? specifier.slice(5) : specifier;
}

function isShimParent(parentURL) {
  return typeof parentURL === 'string'
    && (parentURL === FS_SHIM_URL || parentURL === FSP_SHIM_URL);
}

export async function installReadonlyGuard() {
  // 1. Block global network APIs
  const blockedFetch = () => Promise.reject(makeBlockedError('fetch'));
  try {
    Object.defineProperty(globalThis, 'fetch', {
      value: blockedFetch,
      configurable: false,
      writable: false,
    });
  } catch {
    globalThis.fetch = blockedFetch;
  }
  if ('WebSocket' in globalThis) {
    const BlockedWebSocket = function BlockedWebSocket() {
      throw makeBlockedError('WebSocket');
    };
    try {
      Object.defineProperty(globalThis, 'WebSocket', {
        value: BlockedWebSocket,
        configurable: false,
        writable: false,
      });
    } catch {
      globalThis.WebSocket = BlockedWebSocket;
    }
  }

  // 2. Preload our readonly shims before hooking loaders
  const [fsShim, fspShim] = await Promise.all([
    import(FS_SHIM_URL),
    import(FSP_SHIM_URL),
  ]);

  // 3. Patch process.getBuiltinModule (Node >= 22) and low-level internal bindings
  if (typeof process.getBuiltinModule === 'function') {
    const origGetBuiltin = process.getBuiltinModule.bind(process);
    process.getBuiltinModule = (id) => {
      const bare = stripNodePrefix(String(id ?? ''));
      if (BLOCKED_BUILTINS.has(bare)) throw makeBlockedError(String(id));
      if (bare === 'fs') return fsShim.default;
      if (bare === 'fs/promises') return fspShim.default;
      return origGetBuiltin(id);
    };
  }
  const BLOCKED_BINDINGS = /^(?:fs|spawn_sync|process_wrap|tcp_wrap|udp_wrap|pipe_wrap|tls_wrap|http_parser|cares_wrap|contextify|inspector)$/i;
  for (const fnName of ['binding', '_linkedBinding']) {
    if (typeof process[fnName] === 'function') {
      const origFn = process[fnName].bind(process);
      process[fnName] = (name, ...rest) => {
        if (BLOCKED_BINDINGS.test(String(name ?? ''))) {
          throw makeBlockedError(`process.${fnName}(${name})`);
        }
        return origFn(name, ...rest);
      };
    }
  }
  if (typeof process.dlopen === 'function') {
    process.dlopen = () => {
      throw makeBlockedError('process.dlopen');
    };
  }

  // 4. Patch CommonJS Module._load (covers createRequire)
  if (typeof Module._load === 'function') {
    const origLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
      const bare = stripNodePrefix(String(request ?? ''));
      if (BLOCKED_BUILTINS.has(bare)) throw makeBlockedError(String(request));
      if (bare === 'fs') return fsShim.default;
      if (bare === 'fs/promises') return fspShim.default;
      return origLoad.call(this, request, parent, isMain);
    };
  }

  // 5. Register ESM loader hook (sync registerHooks on Node >= 22.15, async register fallback on Node 20+).
  // Bun has no working ESM loader hook (Module.registerHooks is absent and Module.register never
  // intercepts), so ESM imports of node:fs / child_process cannot be redirected there. The
  // process-wide blockers above still apply, and Bun runtime APIs that bypass the node:* builtins
  // are blocked here so readonly never silently allows them.
  const isBun = typeof process.versions?.bun === 'string';
  if (isBun) {
    const bunGlobal = globalThis.Bun;
    if (bunGlobal && typeof bunGlobal === 'object') {
      for (const key of ['spawn', 'spawnSync', 'write', 'connect', 'listen', 'serve', 'dollar', '$']) {
        if (typeof bunGlobal[key] !== 'function') continue;
        try {
          bunGlobal[key] = () => { throw makeBlockedError(`Bun.${key}`); };
        } catch {
          // non-writable: ignore
        }
      }
    }
  }
  if (typeof Module.registerHooks === 'function') {
    Module.registerHooks({
      resolve(specifier, context, nextResolve) {
        if (isShimParent(context?.parentURL)) return nextResolve(specifier, context);
        const bare = stripNodePrefix(String(specifier ?? ''));
        if (BLOCKED_BUILTINS.has(bare)) throw makeBlockedError(String(specifier));
        if (bare === 'fs') return { url: FS_SHIM_URL, shortCircuit: true };
        if (bare === 'fs/promises') return { url: FSP_SHIM_URL, shortCircuit: true };
        return nextResolve(specifier, context);
      },
    });
  } else if (isBun) {
    // No ESM hook on Bun: keep the blockers already installed above.
  } else if (typeof Module.register === 'function') {
    const loaderSource = `
      const BLOCKED = new Set(${JSON.stringify([...BLOCKED_BUILTINS])});
      const FS_SHIM_URL = ${JSON.stringify(FS_SHIM_URL)};
      const FSP_SHIM_URL = ${JSON.stringify(FSP_SHIM_URL)};
      export async function resolve(specifier, context, nextResolve) {
        if (context?.parentURL === FS_SHIM_URL || context?.parentURL === FSP_SHIM_URL) {
          return nextResolve(specifier, context);
        }
        const bare = specifier.startsWith('node:') ? specifier.slice(5) : specifier;
        if (BLOCKED.has(bare)) {
          const err = new Error('"' + specifier + '" is blocked under --policy readonly');
          err.name = 'ReadOnlyPolicyBlockedError';
          err.code = 'READONLY_POLICY_BLOCKED';
          throw err;
        }
        if (bare === 'fs') return { url: FS_SHIM_URL, shortCircuit: true };
        if (bare === 'fs/promises') return { url: FSP_SHIM_URL, shortCircuit: true };
        return nextResolve(specifier, context);
      }
    `;
    Module.register(`data:text/javascript;base64,${Buffer.from(loaderSource, 'utf8').toString('base64')}`);
    // Fail-closed synchronization: verify the async loader thread intercepts a blocked
    // builtin before runProgram() starts, retrying briefly with bounded backoff.
    let active = false;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await import(`node:child_process`);
      } catch (err) {
        if (err?.code === 'READONLY_POLICY_BLOCKED') {
          active = true;
          break;
        }
        throw err;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    if (!active) {
      throw makeBlockedError('readonly-guard: ESM loader hook did not activate');
    }
  }
}
