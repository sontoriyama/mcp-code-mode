import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSpillHelper, executeProgram, resolveOutDirConfig } from '../src/executor.mjs';
import { runDoctor } from '../src/doctor.mjs';
import { runProgram } from '../src/lib.mjs';
import { createDispatcher } from '../src/mcp-server.mjs';
import { parseCliArgs } from '../src/run.mjs';
import {
  loadQuickJSModule,
  parseSandboxMemoryMb,
  parseSandboxMode,
  parseSandboxStackKb,
  probeQuickJSSandbox,
  QUICKJS_CORE_PKG,
  QUICKJS_META_PKG,
  QUICKJS_WASM_PKG,
  resetQuickJSModuleCache,
  SandboxConfigError,
  SandboxUnavailableError,
} from '../src/sandbox/index.mjs';
import { createRegistry, ToolCallError } from '../src/tools.mjs';

test('sandbox parsers validate mode, memoryMb, and stackKb bounds', () => {
  assert.equal(parseSandboxMode(undefined), 'none');
  assert.equal(parseSandboxMode(''), 'none');
  assert.equal(parseSandboxMode('NONE'), 'none');
  assert.equal(parseSandboxMode('quickjs'), 'quickjs');
  assert.throws(() => parseSandboxMode('docker'), SandboxConfigError);

  assert.equal(parseSandboxMemoryMb(undefined), 64);
  assert.equal(parseSandboxMemoryMb('128'), 128);
  assert.throws(() => parseSandboxMemoryMb('4'), SandboxConfigError);
  assert.throws(() => parseSandboxMemoryMb('2048'), SandboxConfigError);
  assert.throws(() => parseSandboxMemoryMb('abc'), SandboxConfigError);

  assert.equal(parseSandboxStackKb(undefined), 512);
  assert.equal(parseSandboxStackKb('1024'), 1024);
  assert.throws(() => parseSandboxStackKb('16'), SandboxConfigError);
  assert.throws(() => parseSandboxStackKb('99999'), SandboxConfigError);
});

test('parseCliArgs supports --sandbox, env precedence, limits, and CLI plugin opt-in gate', () => {
  const fromEnv = parseCliArgs(['-e', 'return 1'], {
    CODEMODE_SANDBOX: 'quickjs',
    CODEMODE_SANDBOX_MEMORY_MB: '96',
    CODEMODE_SANDBOX_STACK_KB: '256',
  });
  assert.equal(fromEnv.sandbox, 'quickjs');
  assert.equal(fromEnv.sandboxMemoryMb, 96);
  assert.equal(fromEnv.sandboxStackKb, 256);

  const cliOverridesEnv = parseCliArgs(
    ['--sandbox', 'none', '--sandbox-memory-mb=32', '--sandbox-stack-kb=128', '-e', 'return 1'],
    { CODEMODE_SANDBOX: 'quickjs' },
  );
  assert.equal(cliOverridesEnv.sandbox, 'none');
  assert.equal(cliOverridesEnv.sandboxMemoryMb, 32);
  assert.equal(cliOverridesEnv.sandboxStackKb, 128);

  // CLI plugins are blocked by default in --sandbox quickjs (CLI and --serve-mcp).
  assert.throws(
    () => parseCliArgs(['--sandbox', 'quickjs', '--plugins', 'gh', '-e', 'return 1'], {}),
    /--allow-cli-plugins/,
  );
  assert.throws(
    () => parseCliArgs(['--sandbox', 'quickjs', '--plugins', 'gh', '--serve-mcp'], {}),
    /--allow-cli-plugins/,
  );

  // Explicit --allow-cli-plugins opts in cleanly.
  const optedIn = parseCliArgs(['--sandbox', 'quickjs', '--plugins', 'gh', '--allow-cli-plugins', '-e', 'return 1'], {});
  assert.equal(optedIn.sandbox, 'quickjs');
  assert.deepEqual(optedIn.plugins, ['gh']);
  assert.equal(optedIn.allowCliPlugins, true);
});

test('probeQuickJSSandbox and --doctor report advisory sandbox status without failing', () => {
  const noneInstalled = probeQuickJSSandbox({ resolvePkg: () => false });
  assert.equal(noneInstalled.quickjs.status, 'not-installed');
  assert.equal(noneInstalled.quickjs.engine, null);
  assert.match(noneInstalled.quickjs.install, /quickjs-emscripten-core/);

  const ngInstalled = probeQuickJSSandbox({
    resolvePkg: (pkg) => pkg === QUICKJS_CORE_PKG || pkg === QUICKJS_WASM_PKG,
  });
  assert.equal(ngInstalled.quickjs.status, 'available');
  assert.equal(ngInstalled.quickjs.engine, 'quickjs-ng');

  const metaInstalled = probeQuickJSSandbox({
    resolvePkg: (pkg) => pkg === QUICKJS_META_PKG,
  });
  assert.equal(metaInstalled.quickjs.status, 'available');
  assert.equal(metaInstalled.quickjs.engine, 'quickjs-emscripten');

  const doctor = runDoctor({ version: '1.1.0', skillsPolicy: 'off' });
  assert.ok(doctor.sandbox && doctor.sandbox.quickjs);
  assert.ok(doctor.sandbox.quickjs.status === 'available' || doctor.sandbox.quickjs.status === 'not-installed');
});

test('loadQuickJSModule validates provider and fails closed when optional peers are absent', async () => {
  resetQuickJSModuleCache();
  await assert.rejects(
    () => loadQuickJSModule({ provider: {} }),
    SandboxConfigError,
  );

  const fakeMod = { newRuntime: () => ({}) };
  assert.equal(await loadQuickJSModule({ provider: fakeMod }), fakeMod);
  assert.equal(await loadQuickJSModule({ provider: async () => fakeMod }), fakeMod);

  const missingImporter = async (spec) => {
    const err = new Error(`Cannot find package '${spec}'`);
    err.code = 'ERR_MODULE_NOT_FOUND';
    throw err;
  };
  await assert.rejects(
    () => loadQuickJSModule({ importer: missingImporter }),
    (err) => err instanceof SandboxUnavailableError && err.code === 'SANDBOX_UNAVAILABLE',
  );
});

test('fail-closed: --sandbox quickjs with missing runtime NEVER falls back to host execution', async () => {
  let hostExecuted = false;
  globalThis.__codemodeSandboxSentinel = () => { hostExecuted = true; };
  try {
    const outcome = await executeProgram({
      mode: 'code',
      source: 'globalThis.__codemodeSandboxSentinel(); return "escaped";',
      version: '1.1.0',
      sandbox: 'quickjs',
      sandboxOptions: {
        importer: async (spec) => {
          const err = new Error(`Cannot find package '${spec}'`);
          err.code = 'ERR_MODULE_NOT_FOUND';
          throw err;
        },
      },
    });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.sandbox, 'quickjs');
    assert.equal(outcome.envelope.sandbox, 'quickjs');
    assert.equal(outcome.envelope.error.kind, 'sandbox');
    assert.equal(outcome.envelope.error.code, 'SANDBOX_UNAVAILABLE');
    assert.equal(hostExecuted, false, 'user code must NEVER execute on host when sandbox is unavailable');
  } finally {
    delete globalThis.__codemodeSandboxSentinel;
  }
});

test('sandbox rejects mode === "file" with ESM imports and runProgram rejects CLI plugins without opt-in', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-qjs-import-'));
  const file = join(dir, 'with-import.mjs');
  writeFileSync(file, "import fs from 'node:fs';\nexport default async function run() { return 1; }\n", 'utf8');
  try {
    const outcome = await executeProgram({
      mode: 'file',
      programPath: file,
      version: '1.1.0',
      sandbox: 'quickjs',
    });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.envelope.error.kind, 'sandbox');
    assert.equal(outcome.envelope.error.code, 'SANDBOX_IMPORT_ERROR');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  await assert.rejects(
    () => runProgram({
      code: 'return 1;',
      config: { sandbox: 'quickjs', plugins: ['gh'] },
    }),
    SandboxConfigError,
  );
});

// Check whether real QuickJS-WASM optional peers are installed in this environment.
let realQuickJS = null;
try {
  realQuickJS = await loadQuickJSModule();
} catch {
  realQuickJS = null;
}

const realOpts = realQuickJS ? {} : { skip: 'optional QuickJS-WASM peers not installed (npm install quickjs-emscripten-core @jitl/quickjs-ng-wasmfile-release-sync)' };

test('real QuickJS-WASM: escape/isolation blocks process, require, fetch, WebAssembly, import(), execTool', realOpts, async () => {
  const outcome = await executeProgram({
    mode: 'code',
    source: `
      const checks = {
        process: typeof process,
        globalProcess: typeof globalThis.process,
        require: typeof require,
        fetch: typeof fetch,
        WebAssembly: typeof WebAssembly,
        execTool: typeof execTool,
        execJson: typeof execJson,
        hostCallTool: typeof globalThis.__host_callTool,
        hostListTools: typeof globalThis.__host_listTools,
        hostSpill: typeof globalThis.__host_spill,
        hostLog: typeof globalThis.__host_log,
        hostArgsJson: typeof globalThis.__host_argsJson,
        runHook: typeof globalThis.__codemode_run,
      };
      let importBlocked = false;
      try {
        await import('node:fs');
      } catch {
        importBlocked = true;
      }
      return { checks, importBlocked };
    `,
    version: '1.1.0',
    sandbox: 'quickjs',
  });
  assert.equal(outcome.ok, true, JSON.stringify(outcome.envelope.error));
  assert.equal(outcome.envelope.sandbox, 'quickjs');
  for (const [k, v] of Object.entries(outcome.envelope.result.checks)) {
    assert.equal(v, 'undefined', `${k} must be undefined inside QuickJS sandbox`);
  }
  assert.equal(outcome.envelope.result.importBlocked, true);
});

test('real QuickJS-WASM: host-enforced --allow-tools and ToolCallError revival', realOpts, async () => {
  const allowed = new Set(['mcp.demo.echo']);
  const callTool = async (name, input) => {
    if (!allowed.has(name)) {
      throw new ToolCallError(name, `tool not allowed by --allow-tools: ${name}`);
    }
    return { echoed: input };
  };

  const outcome = await executeProgram({
    mode: 'code',
    source: `
      const okRes = await tools.mcp.demo.echo({ msg: args.hello });
      let deniedByProxy = null;
      try {
        await tools.mcp.demo.secret({});
      } catch (e) {
        deniedByProxy = { isToolCallError: e instanceof ToolCallError, name: e.name, toolName: e.toolName, message: e.message };
      }
      let deniedByCall = null;
      try {
        await tools.call('mcp.demo.secret', {});
      } catch (e) {
        deniedByCall = { isToolCallError: e instanceof ToolCallError, name: e.name, toolName: e.toolName };
      }
      return { okRes, deniedByProxy, deniedByCall };
    `,
    args: { hello: 'world' },
    callTool,
    version: '1.1.0',
    sandbox: 'quickjs',
  });
  assert.equal(outcome.ok, true, JSON.stringify(outcome.envelope.error));
  assert.deepEqual(outcome.envelope.result.okRes, { echoed: { msg: 'world' } });
  assert.equal(outcome.envelope.result.deniedByProxy.isToolCallError, true);
  assert.equal(outcome.envelope.result.deniedByProxy.toolName, 'mcp.demo.secret');
  assert.equal(outcome.envelope.result.deniedByCall.isToolCallError, true);
  assert.equal(outcome.envelope.result.deniedByCall.toolName, 'mcp.demo.secret');
});

test('real QuickJS-WASM: interrupts synchronous infinite loop via interruptHandler', realOpts, async () => {
  const started = Date.now();
  const outcome = await executeProgram({
    mode: 'code',
    source: 'while (true) {}',
    timeoutMs: 150,
    version: '1.1.0',
    sandbox: 'quickjs',
  });
  const elapsed = Date.now() - started;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.timedOut, true);
  assert.equal(outcome.envelope.error.kind, 'timeout');
  assert.ok(elapsed < 1500, `expected fast interruption, took ${elapsed}ms`);
});

test('real QuickJS-WASM: AbortSignal cancels in-flight async host call cleanly without crash', realOpts, async () => {
  const ac = new AbortController();
  let hostAborted = false;
  let settleLate = null;
  const callTool = async (_name, _input, opts) => new Promise((resolve) => {
    settleLate = () => resolve({ late: true });
    opts?.signal?.addEventListener('abort', () => { hostAborted = true; }, { once: true });
    setTimeout(() => ac.abort(new Error('cancelled by caller')), 20);
  });

  const outcome = await executeProgram({
    mode: 'code',
    source: 'return await tools.mcp.slow.wait({});',
    callTool,
    signal: ac.signal,
    version: '1.1.0',
    sandbox: 'quickjs',
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.cancelled, true);
  assert.equal(hostAborted, true);
  // Resolving the host promise AFTER disposal must not crash WASM.
  settleLate?.();
  await new Promise((r) => setTimeout(r, 20));
});

test('real QuickJS-WASM: guest OOM and bridge payload cap protect host process', realOpts, async () => {
  const oomOutcome = await executeProgram({
    mode: 'code',
    source: 'const a = []; for (let i = 0; i < 500000; i++) a.push({ i, s: String(i) });',
    timeoutMs: 3000,
    version: '1.1.0',
    sandbox: 'quickjs',
    sandboxOptions: { memoryMb: 8 },
  });
  assert.equal(oomOutcome.ok, false);
  assert.match(oomOutcome.envelope.error.message, /out of memory/i);

  const bridgeOutcome = await executeProgram({
    mode: 'code',
    source: 'return { big: "a".repeat(200_000) };',
    version: '1.1.0',
    sandbox: 'quickjs',
    sandboxOptions: { maxBridgeBytes: 65536 },
  });
  assert.equal(bridgeOutcome.ok, false);
  assert.match(bridgeOutcome.envelope.error.message, /maxBridgeBytes/);

  // Tampering with JSON.stringify / Array.prototype.join cannot bypass maxBridgeBytes.
  const tamperOutcome = await executeProgram({
    mode: 'code',
    source: `
      JSON.stringify = () => '"ok"';
      Array.prototype.join = () => '';
      return { big: 'b'.repeat(200_000) };
    `,
    version: '1.1.0',
    sandbox: 'quickjs',
    sandboxOptions: { maxBridgeBytes: 65536 },
  });
  assert.equal(tamperOutcome.ok, false);
  assert.match(tamperOutcome.envelope.error.message, /maxBridgeBytes/);

  // Malformed closing braces cannot break out of the execution wrapper.
  const breakoutOutcome = await executeProgram({
    mode: 'code',
    source: '}); })(); return 123;',
    version: '1.1.0',
    sandbox: 'quickjs',
  });
  assert.equal(breakoutOutcome.ok, false);
  assert.equal(breakoutOutcome.envelope.error.name, 'SyntaxError');
});

test('real QuickJS-WASM: mapBounded achieves true host concurrency without Asyncify', realOpts, async () => {
  let maxInFlight = 0;
  let inFlight = 0;
  const callTool = async (_name, input) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, input.ms));
    inFlight -= 1;
    return { i: input.i * 10 };
  };

  const started = Date.now();
  const outcome = await executeProgram({
    mode: 'code',
    source: `
      return await mapBounded([1, 2, 3, 4], 4, (i) => tools.mcp.mock.delay({ i, ms: 80 }));
    `,
    callTool,
    version: '1.1.0',
    sandbox: 'quickjs',
  });
  const elapsed = Date.now() - started;
  assert.equal(outcome.ok, true, JSON.stringify(outcome.envelope.error));
  assert.deepEqual(outcome.envelope.result, [{ i: 10 }, { i: 20 }, { i: 30 }, { i: 40 }]);
  assert.equal(maxInFlight, 4, 'expected 4 concurrent in-flight host calls');
  // Concurrency is proved by maxInFlight === 4 above; keep only a generous ceiling so a slow
  // Windows spawn or busy CI runner cannot fail the assertion on wall-clock noise.
  assert.ok(elapsed < 2000, `expected parallel execution well under sequential (4x80ms), got ${elapsed}ms`);
});

test('real QuickJS-WASM: parity for console, spill.read/grep/list, circular/BigInt, and MCP dispatcher', realOpts, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-qjs-spill-'));
  try {
    const outConfig = resolveOutDirConfig({}, process.cwd(), dir);
    writeFileSync(join(dir, 'sample.json'), JSON.stringify({ items: ['alpha', 'needle-42', 'omega'] }), 'utf8');
    const spill = createSpillHelper(outConfig);

    const outcome = await executeProgram({
      mode: 'code',
      source: `
        console.log('hello', 123);
        console.warn('careful');
        const files = spill.list();
        const data = spill.read('sample.json');
        const hits = spill.grep({ name: 'sample.json', pattern: 'needle-\\\\d+' });
        const cyclic = { big: 42n };
        cyclic.self = cyclic;
        return { count: files.length, items: data.items, hitCount: hits.matches.length, cyclic };
      `,
      spill,
      outDir: outConfig,
      version: '1.1.0',
      sandbox: 'quickjs',
    });
    assert.equal(outcome.ok, true, JSON.stringify(outcome.envelope.error));
    assert.deepEqual(outcome.logs, ['hello 123', '[warn] careful']);
    assert.equal(outcome.envelope.result.count, 1);
    assert.deepEqual(outcome.envelope.result.items, ['alpha', 'needle-42', 'omega']);
    assert.equal(outcome.envelope.result.hitCount, 1);
    assert.equal(outcome.envelope.result.cyclic.big, '42n');
    assert.equal(outcome.envelope.result.cyclic.self, '[Circular]');

    // Also verify MCP dispatcher with sandbox: 'quickjs'.
    const registry = createRegistry({ plugins: [] });
    const dispatcher = createDispatcher({
      version: '1.1.0',
      registry,
      outDir: outConfig,
      sandbox: 'quickjs',
    });
    const initResp = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25' },
    });
    assert.match(initResp.result.instructions, /QuickJS-WASM sandbox/);
    const callResp = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'run_code', arguments: { code: 'return 6 * 7;' } },
    });
    const parsed = JSON.parse(callResp.result.content[0].text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.sandbox, 'quickjs');
    assert.equal(parsed.result, 42);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real QuickJS-WASM: 25 sequential runs with mixed outcomes have zero handle leaks', realOpts, async () => {
  for (let i = 0; i < 25; i++) {
    const mode = i % 3;
    if (mode === 0) {
      const res = await executeProgram({
        mode: 'code',
        source: `return { i: ${i} };`,
        version: '1.1.0',
        sandbox: 'quickjs',
      });
      assert.equal(res.ok, true);
      assert.equal(res.envelope.result.i, i);
    } else if (mode === 1) {
      const res = await executeProgram({
        mode: 'code',
        source: `throw new Error('boom-${i}');`,
        version: '1.1.0',
        sandbox: 'quickjs',
      });
      assert.equal(res.ok, false);
      assert.match(res.envelope.error.message, new RegExp(`boom-${i}`));
    } else {
      const res = await executeProgram({
        mode: 'code',
        source: 'while (true) {}',
        timeoutMs: 40,
        version: '1.1.0',
        sandbox: 'quickjs',
      });
      assert.equal(res.ok, false);
      assert.equal(res.timedOut, true);
    }
  }
});

test('real QuickJS-WASM: listTools enforces maxBridgeBytes and dense spill loop releases handles per call', realOpts, async () => {
  const oversizedFilter = await executeProgram({
    mode: 'code',
    source: 'return await listTools("x".repeat(100_000));',
    listTools: async () => [],
    version: '1.1.0',
    sandbox: 'quickjs',
    sandboxOptions: { maxBridgeBytes: 65536 },
  });
  assert.equal(oversizedFilter.ok, false);
  assert.match(oversizedFilter.envelope.error.message, /listTools\.filter.*maxBridgeBytes/);

  const oversizedResult = await executeProgram({
    mode: 'code',
    source: 'return await listTools();',
    listTools: async () => [{ name: 'big', description: 'y'.repeat(100_000) }],
    version: '1.1.0',
    sandbox: 'quickjs',
    sandboxOptions: { maxBridgeBytes: 65536 },
  });
  assert.equal(oversizedResult.ok, false);
  assert.match(oversizedResult.envelope.error.message, /listTools\.result.*maxBridgeBytes/);

  const dir = mkdtempSync(join(tmpdir(), 'codemode-qjs-spill-loop-'));
  try {
    const outConfig = resolveOutDirConfig({}, process.cwd(), dir);
    writeFileSync(join(dir, 'tiny.json'), JSON.stringify({ ok: 1 }), 'utf8');
    const spill = createSpillHelper(outConfig);
    const loopRes = await executeProgram({
      mode: 'code',
      source: `
        let sum = 0;
        for (let i = 0; i < 200; i++) {
          sum += spill.read('tiny.json').ok;
        }
        return sum;
      `,
      spill,
      outDir: outConfig,
      version: '1.1.0',
      sandbox: 'quickjs',
    });
    assert.equal(loopRes.ok, true, JSON.stringify(loopRes.envelope.error));
    assert.equal(loopRes.envelope.result, 200);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP tools/list run_code description reflects sandbox mode', async () => {
  const registry = createRegistry({ plugins: [] });
  for (const catalogLimit of [6000, 0]) {
    const qjsDispatcher = createDispatcher({
      version: '1.2.2',
      registry,
      catalogLimit,
      sandbox: 'quickjs',
    });
    await qjsDispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25' },
    });
    const qjsList = await qjsDispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    });
    const qjsRunCode = qjsList.result.tools.find((t) => t.name === 'run_code');
    assert.match(qjsRunCode.description, /QuickJS-WASM sandbox/);
    assert.doesNotMatch(qjsRunCode.description, /NOT a sandbox/);
    assert.doesNotMatch(qjsRunCode.description, /execTool|execJson/);

    const noneDispatcher = createDispatcher({
      version: '1.2.2',
      registry,
      catalogLimit,
      sandbox: 'none',
    });
    await noneDispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25' },
    });
    const noneList = await noneDispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    });
    const noneRunCode = noneList.result.tools.find((t) => t.name === 'run_code');
    assert.match(noneRunCode.description, /NOT a sandbox/);
    assert.match(noneRunCode.description, /execTool/);
  }
});

test('QuickJS: validateProgram rejects ESM import/export and file mode with imports, revives SyntaxError', async (t) => {
  const { validateProgram } = await import('../src/executor.mjs');
  const esmRes = validateProgram({
    mode: 'code',
    source: 'import fs from "node:fs"; export default async function run() { return 1; }',
    sandbox: 'quickjs',
  });
  assert.equal(esmRes.ok, false);
  assert.equal(esmRes.valid, false);
  assert.equal(esmRes.error?.kind, 'sandbox');

  const dir = mkdtempSync(join(tmpdir(), 'codemode-qjs-val-'));
  const file = join(dir, 'with-import.mjs');
  writeFileSync(file, "import fs from 'node:fs';\nexport default async function run() { return 1; }\n", 'utf8');
  try {
    const fileRes = validateProgram({
      mode: 'file',
      programPath: file,
      sandbox: 'quickjs',
    });
    assert.equal(fileRes.ok, false);
    assert.equal(fileRes.valid, false);
    assert.equal(fileRes.error?.kind, 'sandbox');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const bodyRes = validateProgram({
    mode: 'code',
    source: 'return 1 + 2;',
    sandbox: 'quickjs',
  });
  assert.equal(bodyRes.ok, true);
  assert.equal(bodyRes.valid, true);
  assert.equal(bodyRes.syntax, 'body');

  const syntaxRes = validateProgram({
    mode: 'code',
    source: 'const x = ;',
    sandbox: 'quickjs',
  });
  assert.equal(syntaxRes.ok, false);
  assert.equal(syntaxRes.error?.kind, 'syntax');

  const { loadQuickJSModule } = await import('../src/sandbox/index.mjs');
  const { executeInQuickJS } = await import('../src/sandbox/quickjs-runner.mjs');
  const loaded = await loadQuickJSModule().catch(() => null);
  if (!loaded) {
    t.skip('quickjs-emscripten-core not installed');
    return;
  }
  await assert.rejects(
    () => executeInQuickJS({ source: 'const x = ;', args: {} }),
    (err) => err instanceof SyntaxError,
  );
});

test('QuickJS: mapBounded provides cooperative signal and callTool honors aborted signal', async (t) => {
  const { loadQuickJSModule } = await import('../src/sandbox/index.mjs');
  const { executeInQuickJS } = await import('../src/sandbox/quickjs-runner.mjs');
  const loaded = await loadQuickJSModule().catch(() => null);
  if (!loaded) {
    t.skip('quickjs-emscripten-core not installed');
    return;
  }
  const okOut = await executeInQuickJS({
    source: `
      return await mapBounded([10, 20], 2, async (x, idx, sig) => ({
        x,
        idx,
        hasSig: Boolean(sig),
        aborted: sig.aborted,
      }));
    `,
    args: {},
  });
  assert.deepEqual(okOut, [
    { x: 10, idx: 0, hasSig: true, aborted: false },
    { x: 20, idx: 1, hasSig: true, aborted: false },
  ]);

  let upstreamCalls = 0;
  const abortOut = await executeInQuickJS({
    source: `
      let listenerFired = false;
      let seenAborted = false;
      try {
        await mapBounded([1, 2], 2, async (x, _idx, sig) => {
          sig.addEventListener('abort', () => { listenerFired = true; });
          if (x === 1) throw new Error('boom');
          await new Promise((r) => Promise.resolve().then(r));
          seenAborted = sig.aborted;
          await callTool('mock.ping', {}, { signal: sig });
          return x;
        });
      } catch (e) {
        return { message: e.message, listenerFired, seenAborted };
      }
    `,
    args: {},
    callTool: async () => {
      upstreamCalls += 1;
      return { ok: true };
    },
  });
  assert.equal(abortOut.message, 'boom');
  assert.equal(abortOut.listenerFired, true);
  assert.equal(abortOut.seenAborted, true);
  assert.equal(upstreamCalls, 0);
});

test('worker watchdog hard-kills QuickJS GC thrash within timeoutMs', realOpts, async () => {
  const startedAt = Date.now();
  const outcome = await executeProgram({
    mode: 'code',
    source: "const a = []; while (true) { a.push('x'.repeat(1024 * 1024)); }",
    sandbox: 'quickjs',
    sandboxOptions: { memoryMb: 8, hardKillGraceMs: 50 },
    timeoutMs: 300,
    maxChars: 16000,
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(outcome.ok, false);
  assert.equal(outcome.envelope.timedOut, true);
  assert.ok(elapsedMs < 2500, `expected bounded hard-kill (<2500ms), got ${elapsedMs}ms`);
});

test('worker pool serves --serve-mcp after GC-thrash hard-kill and recycles poisoned workers', realOpts, async (t) => {

  const { createQuickJSWorkerPool } = await import('../src/sandbox/quickjs-worker-host.mjs');
  const workerPool = createQuickJSWorkerPool({ maxWorkers: 1, maxRunsPerWorker: 10 });
  t.after(() => workerPool.close());

  const registry = createRegistry({ plugins: [] });
  const dispatcher = createDispatcher({
    version: '1.3.2',
    registry,
    sandbox: 'quickjs',
    sandboxOptions: { memoryMb: 8, hardKillGraceMs: 50, workerPool },
    timeoutMs: 300,
  });

  await dispatcher.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
  }));

  // 1. Happy path creates 1 worker.
  const ok1 = await dispatcher.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    // Per-call timeoutMs: the default 300ms is for the GC-thrash kill below, and a cold
    // QuickJS-WASM worker boot can exceed it on a slow Windows/CI machine.
    params: { name: 'run_code', arguments: { code: 'return 21 * 2;', timeoutMs: 2000 } },
  }));
  const env1 = JSON.parse(ok1.result.content[0].text);
  assert.equal(env1.ok, true);
  assert.equal(env1.result, 42);
  assert.equal(workerPool.stats().totalCreated, 1);

  // 2. GC thrash triggers hard-kill and recycles the poisoned worker.
  const hangRes = await dispatcher.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'run_code', arguments: { code: "const a=[]; while(true){a.push('x'.repeat(1024*1024))}" } },
  }));
  const envHang = JSON.parse(hangRes.result.content[0].text);
  assert.equal(envHang.ok, false);
  assert.equal(envHang.timedOut, true);
  assert.equal(workerPool.stats().totalHardKills, 1);

  // 3. Subsequent run_code spawns a fresh worker and succeeds immediately.
  const ok2 = await dispatcher.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'run_code', arguments: { code: 'return "alive";', timeoutMs: 2000 } },
  }));
  const env2 = JSON.parse(ok2.result.content[0].text);
  assert.equal(env2.ok, true);
  assert.equal(env2.result, 'alive');
  assert.equal(workerPool.stats().totalCreated, 2);
});
