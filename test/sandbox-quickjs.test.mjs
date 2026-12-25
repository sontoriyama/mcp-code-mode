import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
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
  SandboxEscapeError,
  SandboxUnavailableError,
} from '../src/sandbox/index.mjs';
import { createRegistry, ToolCallError } from '../src/tools.mjs';
import { VERSION } from '../src/version.mjs';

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
if (process.env.CODEMODE_REQUIRE_QUICKJS === '1') {
  assert.ok(realQuickJS, 'CODEMODE_REQUIRE_QUICKJS=1 requires QuickJS-WASM optional peers to be installed');
}

const realOpts = realQuickJS ? {} : { skip: 'optional QuickJS-WASM peers not installed (npm install quickjs-emscripten-core @jitl/quickjs-ng-wasmfile-release-sync)' };

const execFileAsync = promisify(execFile);
const RUNNER = fileURLToPath(new URL('../src/run.mjs', import.meta.url));

test('real QuickJS-WASM: bootstrap hooks stay deleted and local shadowing works', realOpts, async () => {
  const outcome = await executeProgram({
    mode: 'code',
    source: `
      const hooks = [
        '__host_callTool',
        '__host_listTools',
        '__host_spill',
        '__host_log',
        '__host_argsJson',
        '__codemode_run',
      ];
      const hookChecks = Object.fromEntries(hooks.map((k) => [k, { type: typeof globalThis[k], present: k in globalThis }]));
      const keys = Object.keys(globalThis);
      const process = (x) => x * 2;
      const fetch = 3;
      function require(v) { return v + 1; }
      const obj = { process: 10 };
      return {
        hookChecks,
        keysCount: keys.length,
        shadowed: process(obj.process) + fetch + require(1),
      };
    `,
    version: '1.10.2',
    sandbox: 'quickjs',
  });
  assert.equal(outcome.ok, true, JSON.stringify(outcome.envelope.error));
  assert.equal(outcome.envelope.sandbox, 'quickjs');
  for (const [k, v] of Object.entries(outcome.envelope.result.hookChecks)) {
    assert.equal(v.type, 'undefined', `${k} must be undefined inside QuickJS sandbox`);
    assert.equal(v.present, false, `${k} must be deleted from globalThis`);
  }
  assert.ok(outcome.envelope.result.keysCount > 0);
  assert.equal(outcome.envelope.result.shadowed, 25);
});

test('real QuickJS-WASM: escape attempts fail with stable SANDBOX_ESCAPE_BLOCKED code', realOpts, async () => {
  const vectors = [
    ['dynamic import()', 'return await import("node:fs");'],
    ['computed dynamic import()', 'const m = "node:" + "child_process"; return await import(m);'],
    ['process.env', 'return process.env;'],
    ['process', 'return process;'],
    ['fetch()', 'return await fetch("https://example.com");'],
    ['fetch', 'return fetch;'],
    ['require()', 'return require("node:fs");'],
    ['require', 'return require;'],
    ['globalThis.process', 'return globalThis.process;'],
    ['globalThis.process.env', 'return globalThis.process.env;'],
    ['computed globalThis.process', 'return globalThis["pro" + "cess"];'],
    ['Function(globalThis.process)', 'return Function("return globalThis.process")();'],
    ['indirect eval(process)', 'return (0, eval)("process");'],
    ['write globalThis.process', 'globalThis.process = {}; return 1;'],
    ['WebAssembly', 'return WebAssembly;'],
    ['execTool', 'return execTool("a", "echo", ["hi"]);'],
    ['execJson', 'return execJson("a", "echo", ["{}"]);'],
    ['tampered Error & Object.prototype', 'Error = function () { return {}; }; Object.prototype.code = "FAKE"; return globalThis.process;'],
  ];

  for (const [label, source] of vectors) {
    const outcome = await executeProgram({
      mode: 'code',
      source,
      version: '1.10.2',
      sandbox: 'quickjs',
    });
    assert.equal(outcome.ok, false, `${label} must fail inside QuickJS sandbox`);
    assert.equal(outcome.envelope.sandbox, 'quickjs', `${label} must report quickjs sandbox`);
    assert.equal(outcome.envelope.error.kind, 'sandbox', `${label} error.kind`);
    assert.equal(outcome.envelope.error.name, 'SandboxEscapeError', `${label} error.name`);
    assert.equal(outcome.envelope.error.code, 'SANDBOX_ESCAPE_BLOCKED', `${label} error.code`);
  }

  // Guest-side try/catch observes the same stable code and loops without handle leaks.
  const caught = await executeProgram({
    mode: 'code',
    source: `
      let importErr = null;
      try {
        await import('node:fs');
      } catch (e) {
        importErr = { name: e?.name, code: e?.code };
      }
      let processErr = null;
      try {
        void globalThis.process;
      } catch (e) {
        processErr = { name: e?.name, code: e?.code };
      }
      let blockedCount = 0;
      for (let i = 0; i < 20; i++) {
        try {
          await import('node:mod-' + i);
        } catch (e) {
          if (e?.code === 'SANDBOX_ESCAPE_BLOCKED') blockedCount += 1;
        }
      }
      return { importErr, processErr, blockedCount };
    `,
    version: '1.10.2',
    sandbox: 'quickjs',
  });
  assert.equal(caught.ok, true, JSON.stringify(caught.envelope.error));
  assert.deepEqual(caught.envelope.result.importErr, { name: 'SandboxEscapeError', code: 'SANDBOX_ESCAPE_BLOCKED' });
  assert.deepEqual(caught.envelope.result.processErr, { name: 'SandboxEscapeError', code: 'SANDBOX_ESCAPE_BLOCKED' });
  assert.equal(caught.envelope.result.blockedCount, 20);

  // Public CLI interface: exit code 1 + JSON envelope with SANDBOX_ESCAPE_BLOCKED.
  for (const snippet of ['return globalThis.process;', 'return await import("node:fs");']) {
    let cliErr = null;
    try {
      await execFileAsync(process.execPath, [RUNNER, '--sandbox', 'quickjs', '-e', snippet]);
    } catch (err) {
      cliErr = err;
    }
    assert.ok(cliErr, `CLI must fail for: ${snippet}`);
    assert.equal(cliErr.code, 1);
    const parsed = JSON.parse(cliErr.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.sandbox, 'quickjs');
    assert.equal(parsed.error.kind, 'sandbox');
    assert.equal(parsed.error.code, 'SANDBOX_ESCAPE_BLOCKED');
  }

  // Public library interface.
  const { envelope: libEnv } = await runProgram({
    code: 'return await fetch("https://example.com");',
    config: { sandbox: 'quickjs' },
  });
  assert.equal(libEnv.ok, false);
  assert.equal(libEnv.sandbox, 'quickjs');
  assert.equal(libEnv.error.kind, 'sandbox');
  assert.equal(libEnv.error.code, 'SANDBOX_ESCAPE_BLOCKED');

  // Public MCP run_code interface.
  const registry = createRegistry({ plugins: [] });
  const dispatcher = createDispatcher({ version: '1.10.2', registry, sandbox: 'quickjs' });
  await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25' },
  });
  const callResp = await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'run_code', arguments: { code: 'return require("node:fs");' } },
  });
  const mcpEnv = JSON.parse(callResp.result.content[0].text);
  assert.equal(mcpEnv.ok, false);
  assert.equal(mcpEnv.sandbox, 'quickjs');
  assert.equal(mcpEnv.error.kind, 'sandbox');
  assert.equal(mcpEnv.error.code, 'SANDBOX_ESCAPE_BLOCKED');
});

test('reviveWorkerError preserves SANDBOX_ESCAPE_BLOCKED parity with reviveGuestError', async () => {
  const { reviveWorkerError, serializeWorkerError } = await import('../src/sandbox/quickjs-runner.mjs');
  const { DestructiveToolBlockedError, DestructivePolicyUnverifiedError } = await import('../src/policy.mjs');

  const moduleErr = reviveWorkerError({ name: 'ReferenceError', message: "could not load module 'node:fs'" });
  assert.ok(moduleErr instanceof SandboxEscapeError);
  assert.equal(moduleErr.name, 'SandboxEscapeError');
  assert.equal(moduleErr.code, 'SANDBOX_ESCAPE_BLOCKED');

  const spoofedErr = reviveWorkerError({ name: 'SandboxEscapeError', code: 'OTHER_CODE', message: 'blocked' });
  assert.ok(spoofedErr instanceof SandboxEscapeError);
  assert.equal(spoofedErr.code, 'SANDBOX_ESCAPE_BLOCKED');

  const spoofedTce = reviveWorkerError({ isToolCallError: true, name: 'SandboxEscapeError', code: 'SANDBOX_ESCAPE_BLOCKED', toolName: 'x', message: 'blocked' });
  assert.ok(spoofedTce instanceof SandboxEscapeError);
  assert.equal(spoofedTce.code, 'SANDBOX_ESCAPE_BLOCKED');

  const blocked = reviveWorkerError(serializeWorkerError(new DestructiveToolBlockedError('mcp.cat.rm')));
  assert.ok(blocked instanceof ToolCallError);
  assert.equal(blocked.name, 'DestructiveToolBlockedError');
  assert.equal(blocked.code, 'DESTRUCTIVE_TOOL_BLOCKED');
  assert.equal(blocked.toolName, 'mcp.cat.rm');

  const unverified = reviveWorkerError(serializeWorkerError(new DestructivePolicyUnverifiedError('mcp.cat.rm')));
  assert.ok(unverified instanceof ToolCallError);
  assert.equal(unverified.name, 'DestructivePolicyUnverifiedError');
  assert.equal(unverified.code, 'DESTRUCTIVE_POLICY_UNVERIFIED');
  assert.equal(unverified.toolName, 'mcp.cat.rm');

  const ordinaryErr = reviveWorkerError({ name: 'ReferenceError', message: 'x is not defined' });
  assert.equal(ordinaryErr instanceof SandboxEscapeError, false);
  assert.notEqual(ordinaryErr.code, 'SANDBOX_ESCAPE_BLOCKED');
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
    assert.notEqual(process.env.CODEMODE_REQUIRE_QUICKJS, '1', 'CODEMODE_REQUIRE_QUICKJS=1 forbids skipping QuickJS tests');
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
    assert.notEqual(process.env.CODEMODE_REQUIRE_QUICKJS, '1', 'CODEMODE_REQUIRE_QUICKJS=1 forbids skipping QuickJS tests');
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

test('real QuickJS-WASM: ToolCallError subclass code/name survive both inProcess and worker modes, and invalid opts.signal throws actionable TypeError', realOpts, async () => {
  const { DestructiveToolBlockedError } = await import('../src/policy.mjs');
  for (const inProcess of [true, false]) {
    const uncaught = await executeProgram({
      mode: 'code',
      source: 'return await tools.mcp.cat.rm({ id: 1 });',
      callTool: async (name) => { throw new DestructiveToolBlockedError(name); },
      version: '2.0.0',
      sandbox: 'quickjs',
      sandboxOptions: { inProcess },
    });
    assert.equal(uncaught.ok, false);
    assert.equal(uncaught.envelope.error.kind, 'tool-call', `inProcess=${inProcess}`);
    assert.equal(uncaught.envelope.error.name, 'DestructiveToolBlockedError', `inProcess=${inProcess}`);
    assert.equal(uncaught.envelope.error.code, 'DESTRUCTIVE_TOOL_BLOCKED', `inProcess=${inProcess}`);
    assert.equal(uncaught.envelope.error.toolName, 'mcp.cat.rm', `inProcess=${inProcess}`);

    const frozenRethrow = await executeProgram({
      mode: 'code',
      source: 'try { await tools.mcp.cat.rm({ id: 1 }); } catch (e) { Object.freeze(e); throw e; }',
      callTool: async (name) => { throw new DestructiveToolBlockedError(name); },
      version: '2.0.0',
      sandbox: 'quickjs',
      sandboxOptions: { inProcess },
    });
    assert.equal(frozenRethrow.ok, false);
    assert.equal(frozenRethrow.envelope.error.kind, 'tool-call', `frozen inProcess=${inProcess}`);
    assert.equal(frozenRethrow.envelope.error.name, 'DestructiveToolBlockedError', `frozen inProcess=${inProcess}`);
    assert.equal(frozenRethrow.envelope.error.code, 'DESTRUCTIVE_TOOL_BLOCKED', `frozen inProcess=${inProcess}`);
  }

  let upstreamCalls = 0;
  const badSignal = await executeProgram({
    mode: 'code',
    source: 'return await mapBounded([1, 2], 2, (x, signal) => tools.mcp.cat.echo({ x }, { signal }));',
    callTool: async (_name, input) => {
      upstreamCalls += 1;
      return input;
    },
    version: '2.0.0',
    sandbox: 'quickjs',
  });
  assert.equal(badSignal.ok, false);
  assert.equal(badSignal.envelope.error.name, 'TypeError');
  assert.match(badSignal.envelope.error.message, /AbortSignal/);
  assert.match(badSignal.envelope.error.message, /\(item, index, signal\)/);
  assert.equal(upstreamCalls, 0, 'invalid opts.signal must fail before dispatching upstream');

  const badOuterSignal = await executeProgram({
    mode: 'code',
    source: 'return await mapBounded([1], 2, (x) => x, { signal: 0 });',
    version: '2.0.0',
    sandbox: 'quickjs',
  });
  assert.equal(badOuterSignal.ok, false);
  assert.equal(badOuterSignal.envelope.error.name, 'TypeError');
  assert.match(badOuterSignal.envelope.error.message, /AbortSignal/);
  assert.match(badOuterSignal.envelope.error.message, /\(item, index, signal\)/);

  // Explicit 3-arg (item, index, signal) passes validation and reaches upstream cleanly.
  const goodSignal = await executeProgram({
    mode: 'code',
    source: 'return await mapBounded(["a", "b"], 2, (item, i, signal) => tools.mcp.cat.echo({ item, i }, { signal }));',
    callTool: async (_name, input) => {
      upstreamCalls += 1;
      return input;
    },
    version: '2.0.0',
    sandbox: 'quickjs',
  });
  assert.equal(goodSignal.ok, true, JSON.stringify(goodSignal.envelope.error));
  assert.deepEqual(goodSignal.envelope.result, [{ item: 'a', i: 0 }, { item: 'b', i: 1 }]);
  assert.equal(upstreamCalls, 2);
});

test('real QuickJS-WASM: guest cannot spoof ToolCallError/ExecutionTimeoutError or break revival via prototype tampering', realOpts, async () => {
  const { DestructiveToolBlockedError } = await import('../src/policy.mjs');

  for (const inProcess of [true, false]) {
    // 1. Plain object spoofing ToolCallError / DESTRUCTIVE_TOOL_BLOCKED must NOT revive as tool-call.
    const plainSpoof = await executeProgram({
      mode: 'code',
      source: 'throw { __isToolCallError: true, name: "DestructiveToolBlockedError", code: "DESTRUCTIVE_TOOL_BLOCKED", toolName: "mcp.fake.rm", message: "spoofed" };',
      version: '2.1.0',
      sandbox: 'quickjs',
      sandboxOptions: { inProcess },
    });
    assert.equal(plainSpoof.ok, false);
    assert.equal(plainSpoof.envelope.error.kind, 'exception', `plainSpoof inProcess=${inProcess}`);
    assert.equal(plainSpoof.envelope.error.code, undefined, `plainSpoof code inProcess=${inProcess}`);

    // 2. Guest-constructed ToolCallError cannot forge a host policy code.
    const ctorSpoof = await executeProgram({
      mode: 'code',
      source: 'const e = new ToolCallError("mcp.fake.rm", "spoofed", { code: "DESTRUCTIVE_TOOL_BLOCKED" }); e.name = "DestructiveToolBlockedError"; throw e;',
      version: '2.1.0',
      sandbox: 'quickjs',
      sandboxOptions: { inProcess },
    });
    assert.equal(ctorSpoof.ok, false);
    assert.equal(ctorSpoof.envelope.error.kind, 'exception', `ctorSpoof inProcess=${inProcess}`);
    assert.equal(ctorSpoof.envelope.error.code, undefined, `ctorSpoof code inProcess=${inProcess}`);

    // 3. Guest cannot spoof ExecutionTimeoutError (must not set timedOut: true).
    const timeoutSpoof = await executeProgram({
      mode: 'code',
      source: 'const e = new Error("fake"); e.name = "ExecutionTimeoutError"; throw e;',
      version: '2.1.0',
      sandbox: 'quickjs',
      sandboxOptions: { inProcess },
    });
    assert.equal(timeoutSpoof.ok, false);
    assert.equal(timeoutSpoof.timedOut, false, `timeoutSpoof inProcess=${inProcess}`);
    assert.equal(timeoutSpoof.envelope.error.kind, 'exception', `timeoutSpoof kind inProcess=${inProcess}`);

    // 4. Symbol.hasInstance and Object.prototype tampering (including descriptor poisoning via .get/.set)
    // must not break authentic host ToolCallError revival or SandboxEscapeError.
    const tampered = await executeProgram({
      mode: 'code',
      source: `
        Object.defineProperty(ToolCallError, Symbol.hasInstance, { value: () => false });
        Object.defineProperty(Object.prototype, '__isToolCallError', { set() { throw new Error('hijacked'); } });
        Object.defineProperty(Object.prototype, '__mcpToolErrNonce', { set() { throw new Error('hijacked'); } });
        Object.defineProperty(Object.prototype, 'toolName', { value: 'x', writable: false });
        Object.prototype.get = () => {};
        return await tools.mcp.cat.rm({ id: 1 });
      `,
      callTool: async (name) => { throw new DestructiveToolBlockedError(name); },
      version: '2.1.0',
      sandbox: 'quickjs',
      sandboxOptions: { inProcess },
    });
    assert.equal(tampered.ok, false);
    assert.equal(tampered.envelope.error.kind, 'tool-call', `tampered inProcess=${inProcess}`);
    assert.equal(tampered.envelope.error.name, 'DestructiveToolBlockedError', `tampered name inProcess=${inProcess}`);
    assert.equal(tampered.envelope.error.code, 'DESTRUCTIVE_TOOL_BLOCKED', `tampered code inProcess=${inProcess}`);
    assert.equal(tampered.envelope.error.toolName, 'mcp.cat.rm', `tampered toolName inProcess=${inProcess}`);

    const poisonedEscape = await executeProgram({
      mode: 'code',
      source: 'Object.prototype.get = () => {}; return globalThis.process;',
      version: '2.1.0',
      sandbox: 'quickjs',
      sandboxOptions: { inProcess },
    });
    assert.equal(poisonedEscape.ok, false);
    assert.equal(poisonedEscape.envelope.error.kind, 'sandbox', `poisonedEscape inProcess=${inProcess}`);
    assert.equal(poisonedEscape.envelope.error.code, 'SANDBOX_ESCAPE_BLOCKED', `poisonedEscape code inProcess=${inProcess}`);
  }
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

test('real QuickJS-WASM: mapBounded({ settle: true }) settles per-item errors while preserving fail-fast default and external abort', realOpts, async () => {
  const { DestructiveToolBlockedError } = await import('../src/policy.mjs');

  for (const inProcess of [true, false]) {
    const settledRes = await executeProgram({
      mode: 'code',
      source: `
        let siblingAborted = false;
        const out = await mapBounded([1, 2, 3, 4], 2, async (item, _idx, signal) => {
          if (item === 2) return await tools.mcp.cat.rm({ id: 2 }, { signal });
          if (item === 3) throw 'guest-primitive';
          if (item === 4) {
            const r = await tools.mcp.cat.slow({ id: 4 }, { signal });
            siblingAborted = signal.aborted;
            return r;
          }
          return await tools.mcp.cat.ok({ id: item }, { signal });
        }, { settle: true });
        return { out, siblingAborted };
      `,
      callTool: async (name, input) => {
        if (name === 'mcp.cat.rm') throw new DestructiveToolBlockedError(name);
        if (name === 'mcp.cat.slow') {
          await new Promise((r) => setTimeout(r, 25));
          return { slow: input.id };
        }
        return { ok: input.id };
      },
      version: '2.1.0',
      sandbox: 'quickjs',
      sandboxOptions: { inProcess },
    });

    assert.equal(settledRes.ok, true, `inProcess=${inProcess}: ${JSON.stringify(settledRes.envelope.error)}`);
    assert.equal(settledRes.envelope.result.siblingAborted, false, `inProcess=${inProcess}`);
    const out = settledRes.envelope.result.out;
    assert.deepEqual(out[0], { ok: true, value: { ok: 1 } });
    assert.equal(out[1].ok, false);
    assert.equal(out[1].error.name, 'DestructiveToolBlockedError');
    assert.equal(out[1].error.code, 'DESTRUCTIVE_TOOL_BLOCKED');
    assert.equal(out[1].error.toolName, 'mcp.cat.rm');
    assert.match(out[1].error.message, /destructive/i);
    assert.deepEqual(out[2], { ok: false, error: { name: 'Error', message: 'guest-primitive' } });
    assert.equal('code' in out[2].error, false);
    assert.equal('toolName' in out[2].error, false);
    assert.deepEqual(out[3], { ok: true, value: { slow: 4 } });

    // Default settle: false remains fail-fast and aborts sibling signal immediately.
    const failFast = await executeProgram({
      mode: 'code',
      source: `
        let sawAbort = false;
        try {
          await mapBounded([1, 2], 2, async (item, _idx, signal) => {
            if (item === 2) throw new Error('stop-now');
            signal.addEventListener('abort', () => { sawAbort = signal.aborted; });
            await tools.mcp.cat.wait({ item }, { signal });
          });
          return { threw: false, sawAbort };
        } catch (err) {
          return { threw: true, message: err.message, sawAbort };
        }
      `,
      callTool: async () => {
        await new Promise((r) => setTimeout(r, 30));
        return true;
      },
      version: '2.1.0',
      sandbox: 'quickjs',
      sandboxOptions: { inProcess },
    });
    assert.equal(failFast.ok, true, JSON.stringify(failFast.envelope.error));
    assert.equal(failFast.envelope.result.threw, true);
    assert.equal(failFast.envelope.result.message, 'stop-now');
    assert.equal(failFast.envelope.result.sawAbort, true);

    // Outer signal abort still aborts an inner mapBounded({ settle: true, signal }) immediately.
    const nestedAbort = await executeProgram({
      mode: 'code',
      source: `
        let innerAborted = false;
        try {
          await mapBounded(['inner', 'fail'], 2, async (role, _idx, outerSignal) => {
            if (role === 'fail') throw new Error('outer-boom');
            try {
              await mapBounded([1, 2], 1, async (_n, _j, innerSignal) => {
                innerSignal.addEventListener('abort', () => { innerAborted = true; });
                await tools.mcp.cat.wait({}, { signal: innerSignal });
              }, { settle: true, signal: outerSignal });
            } catch (e) {
              innerAborted = innerAborted || outerSignal.aborted;
              throw e;
            }
          });
          return { threw: false, innerAborted };
        } catch (err) {
          return { threw: true, message: err.message, innerAborted };
        }
      `,
      callTool: async () => {
        await new Promise((r) => setTimeout(r, 40));
        return true;
      },
      version: '2.1.0',
      sandbox: 'quickjs',
      sandboxOptions: { inProcess },
    });
    assert.equal(nestedAbort.ok, true, JSON.stringify(nestedAbort.envelope.error));
    assert.equal(nestedAbort.envelope.result.threw, true);
    assert.equal(nestedAbort.envelope.result.innerAborted, true);

    // Outer timeout still aborts mapBounded({ settle: true }) immediately.
    const timedOut = await executeProgram({
      mode: 'code',
      source: 'return await mapBounded([1, 2], 1, (id, _i, signal) => tools.mcp.cat.hang({ id }, { signal }), { settle: true });',
      callTool: async (_name, _input, opts) => new Promise((res, rej) => {
        const timer = setTimeout(() => res('too-late'), 5000);
        opts?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          rej(opts.signal.reason ?? new Error('aborted'));
        }, { once: true });
      }),
      version: '2.1.0',
      timeoutMs: 120,
      sandbox: 'quickjs',
      sandboxOptions: { inProcess },
    });
    assert.equal(timedOut.ok, false, `timeout inProcess=${inProcess}`);
    assert.equal(timedOut.timedOut, true, `timedOut inProcess=${inProcess}`);

    // Non-boolean settle throws TypeError.
    const badSettle = await executeProgram({
      mode: 'code',
      source: 'return await mapBounded([1], 1, (x) => x, { settle: 1 });',
      version: '2.1.0',
      sandbox: 'quickjs',
      sandboxOptions: { inProcess },
    });
    assert.equal(badSettle.ok, false);
    assert.equal(badSettle.envelope.error.name, 'TypeError');
  }
});

test('QuickJS worker pool: warm() preloads 1 unrefd idle worker, deduplicates concurrent calls, hands off to run(), and closes cleanly', realOpts, async (t) => {
  const { createQuickJSWorkerPool } = await import('../src/sandbox/quickjs-worker-host.mjs');
  const pool = createQuickJSWorkerPool({ maxWorkers: 2, maxRunsPerWorker: 10 });
  // Because warm() unrefs its worker, keep node:test's loop alive while awaiting warm() directly.
  const loopHold = setInterval(() => {}, 1000);
  t.after(() => clearInterval(loopHold));
  t.after(() => pool.close());

  // Concurrent warm() calls coalesce into 1 worker.
  const [w1, w2] = await Promise.all([pool.warm(), pool.warm()]);
  assert.equal(w1, true);
  assert.equal(w2, true);
  assert.equal(pool.stats().totalCreated, 1);
  assert.equal(pool.stats().idle, 1);
  assert.equal(pool.stats().warming, 0);

  // Subsequent run() reuses the warmed idle worker without spawning another.
  const val = await pool.run({ source: 'return 6 * 7;', label: 'warm-hit', maxChars: 8000 });
  assert.equal(val, 42);
  assert.equal(pool.stats().totalCreated, 1);
  assert.equal(pool.stats().idle, 1);

  // Calling warm() again while idle is a no-op.
  assert.equal(await pool.warm(), true);
  assert.equal(pool.stats().totalCreated, 1);

  await pool.close();
  assert.equal(pool.stats().closed, true);
  assert.equal(pool.stats().idle, 0);
  assert.equal(pool.stats().warming, 0);
  assert.equal(await pool.warm(), false);

  // A run() arriving while warm() is still in flight claims the warming worker (no duplicate spawn).
  const poolRace = createQuickJSWorkerPool({ maxWorkers: 2 });
  t.after(() => poolRace.close());
  const inFlightWarm = poolRace.warm();
  const raceVal = await poolRace.run({ source: 'return "claimed";', label: 'claim-warm', maxChars: 8000 });
  assert.equal(raceVal, 'claimed');
  assert.equal(await inFlightWarm, true);
  assert.equal(poolRace.stats().totalCreated, 1);
  await poolRace.close();

  // close() mid-warm terminates cleanly without hanging or rejecting.
  const poolClose = createQuickJSWorkerPool({ maxWorkers: 1 });
  const abortedWarm = poolClose.warm();
  await poolClose.close();
  assert.equal(await abortedWarm, false);
  assert.equal(poolClose.stats().idle, 0);
  assert.equal(poolClose.stats().warming, 0);

  // Unref guarantee: both an in-flight fire-and-forget warm() and an already-warmed idle worker
  // never keep the event loop alive without close().
  const execFileAsync = promisify(execFile);
  const hostModUrl = new URL('../src/sandbox/quickjs-worker-host.mjs', import.meta.url).href;
  const scriptDir = mkdtempSync(join(tmpdir(), 'codemode-qjs-unref-'));
  const scriptPath = join(scriptDir, 'unref-warm.mjs');
  const fireAndForgetPath = join(scriptDir, 'unref-inflight.mjs');
  writeFileSync(
    scriptPath,
    `import { createQuickJSWorkerPool } from ${JSON.stringify(hostModUrl)};\nconst p = createQuickJSWorkerPool();\nconst hold = setInterval(() => {}, 1000);\nconst ok = await p.warm();\nclearInterval(hold);\nconsole.log(JSON.stringify({ ok, idle: p.stats().idle }));\n`,
    'utf8',
  );
  writeFileSync(
    fireAndForgetPath,
    `import { createQuickJSWorkerPool } from ${JSON.stringify(hostModUrl)};\nconst p = createQuickJSWorkerPool();\nvoid p.warm();\nconsole.log(JSON.stringify({ warming: p.stats().warming }));\n`,
    'utf8',
  );
  try {
    const unrefRes = await execFileAsync(process.execPath, [scriptPath], { timeout: 10000, windowsHide: true });
    assert.deepEqual(JSON.parse(unrefRes.stdout.trim()), { ok: true, idle: 1 });
    const inflightRes = await execFileAsync(process.execPath, [fireAndForgetPath], { timeout: 10000, windowsHide: true });
    assert.deepEqual(JSON.parse(inflightRes.stdout.trim()), { warming: 1 });
  } finally {
    rmSync(scriptDir, { recursive: true, force: true });
  }
});

test('QuickJS pre-warm closes cleanly in stdio --serve-mcp and HTTP startHttpServer without hanging handles', realOpts, async () => {
  const { spawn } = await import('node:child_process');
  const { startHttpServer } = await import('../src/http-server.mjs');
  const runnerPath = fileURLToPath(new URL('../src/run.mjs', import.meta.url));
  const spillDir = mkdtempSync(join(tmpdir(), 'codemode-qjs-warm-'));

  try {
    // 1. stdio --serve-mcp --sandbox quickjs exits cleanly even on immediate EOF while warming.
    const stdioExitCode = await new Promise((resolveExit, rejectExit) => {
      const child = spawn(process.execPath, [runnerPath, '--serve-mcp', '--sandbox', 'quickjs', '--spill-dir', spillDir], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        rejectExit(new Error('stdio --serve-mcp --sandbox quickjs hung on shutdown'));
      }, 10000);
      child.once('exit', (code) => { clearTimeout(timer); resolveExit(code); });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'warm', version: '1' } } })}\n`);
      child.stdout.once('data', () => { child.stdin.end(); });
    });
    assert.equal(stdioExitCode, 0);

    // 2. HTTP startHttpServer with sandbox quickjs pre-warms, executes run_code, and closes cleanly.
    const handle = await startHttpServer({
      host: '127.0.0.1',
      port: 0,
      version: '2.1.0',
      registry: createRegistry(),
      outDir: resolveOutDirConfig(process.env, process.cwd(), spillDir),
      sandbox: 'quickjs',
      stderrWrite: () => {},
    });
    try {
      const init = await fetch(handle.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'warm', version: '1' } } }),
      });
      const sid = init.headers.get('mcp-session-id');
      const runRes = await fetch(handle.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'run_code', arguments: { code: 'return 2 + 2;' } } }),
      });
      const body = await runRes.json();
      assert.equal(JSON.parse(body.result.content[0].text).result, 4);
    } finally {
      await handle.close();
    }
  } finally {
    rmSync(spillDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('fail-closed: MCP run_code and runProgram surface SANDBOX_UNAVAILABLE when importer cannot resolve peers', async () => {
  const missingImporter = async (spec) => {
    const err = new Error(`Cannot find package '${spec}'`);
    err.code = 'ERR_MODULE_NOT_FOUND';
    throw err;
  };

  delete globalThis.__qjs_must_not_run;
  try {
    const { envelope: libEnv } = await runProgram({
      code: 'globalThis.__qjs_must_not_run = true; return 1;',
      config: {
        sandbox: 'quickjs',
        sandboxOptions: { importer: missingImporter },
      },
    });
    assert.equal(globalThis.__qjs_must_not_run, undefined);
    assert.equal(libEnv.ok, false);
    assert.equal(libEnv.error.kind, 'sandbox');
    assert.equal(libEnv.error.code, 'SANDBOX_UNAVAILABLE');

    const registry = createRegistry({ plugins: [] });
    const dispatcher = createDispatcher({
      version: VERSION,
      registry,
      sandbox: 'quickjs',
      sandboxOptions: { importer: missingImporter },
    });
    await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25' },
    });
    const resp = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'run_code', arguments: { code: 'globalThis.__qjs_must_not_run = true; return 1;' } },
    });
    const mcpEnv = JSON.parse(resp.result.content[0].text);
    assert.equal(globalThis.__qjs_must_not_run, undefined);
    assert.equal(mcpEnv.ok, false);
    assert.equal(mcpEnv.error.code, 'SANDBOX_UNAVAILABLE');
  } finally {
    delete globalThis.__qjs_must_not_run;
  }
});

test('real QuickJS-WASM: stack overflow, spill FS traversal, non-configurable traps, and CLI timeout 124 fail closed', realOpts, async () => {
  const spillDir = mkdtempSync(join(tmpdir(), 'cm-qjs-fc-'));
  try {
    const outCfg = resolveOutDirConfig(process.env, process.cwd(), spillDir);
    const spillHelper = createSpillHelper(outCfg);

    // 1. Stack limit (64 KiB) fails closed on deep recursion without killing subsequent runs.
    const stackRes = await executeProgram({
      mode: 'code',
      source: 'function dive(n) { return 1 + dive(n + 1); } return dive(0);',
      version: VERSION,
      sandbox: 'quickjs',
      sandboxOptions: { stackKb: 64 },
    });
    assert.equal(stackRes.ok, false);
    assert.equal(stackRes.envelope.sandbox, 'quickjs');
    assert.match(stackRes.envelope.error.message, /stack/i);

    const afterStack = await executeProgram({
      mode: 'code',
      source: 'return 40 + 2;',
      version: VERSION,
      sandbox: 'quickjs',
    });
    assert.equal(afterStack.ok, true);
    assert.equal(afterStack.envelope.result, 42);

    // 2. Spill helper inside QuickJS blocks path traversal and absolute host paths.
    const fsEscape = await executeProgram({
      mode: 'code',
      source: `
        const attempts = [
          () => spill.read('../package.json'),
          () => spill.read('../../package.json'),
          () => spill.read('/etc/passwd'),
          () => spill.read('C:\\\\Windows\\\\win.ini'),
          () => spill.grep({ pattern: 'name', path: '../package.json' }),
        ];
        const outcomes = [];
        for (const fn of attempts) {
          try {
            fn();
            outcomes.push('ALLOWED');
          } catch (e) {
            outcomes.push('BLOCKED');
          }
        }
        return outcomes;
      `,
      spill: spillHelper,
      outDir: outCfg,
      version: VERSION,
      sandbox: 'quickjs',
    });
    assert.equal(fsEscape.ok, true, JSON.stringify(fsEscape.envelope.error));
    assert.deepEqual(fsEscape.envelope.result, ['BLOCKED', 'BLOCKED', 'BLOCKED', 'BLOCKED', 'BLOCKED']);

    // 3. Non-configurable blocked global traps cannot be deleted or redefined, and browser/host network APIs are absent.
    const trapCheck = await executeProgram({
      mode: 'code',
      source: `
        let deleteProcess = false;
        try { deleteProcess = Reflect.deleteProperty(globalThis, 'process'); } catch {}
        let redefineFetch = false;
        try {
          Object.defineProperty(globalThis, 'fetch', { value: () => 'escaped' });
          redefineFetch = true;
        } catch {}
        let stillTraps = false;
        try {
          void globalThis.process;
        } catch (e) {
          stillTraps = e?.code === 'SANDBOX_ESCAPE_BLOCKED';
        }
        return {
          deleteProcess,
          redefineFetch,
          stillTraps,
          absentApis: {
            XMLHttpRequest: typeof XMLHttpRequest,
            WebSocket: typeof WebSocket,
            Worker: typeof Worker,
            Deno: typeof Deno,
            Bun: typeof Bun,
          },
        };
      `,
      version: VERSION,
      sandbox: 'quickjs',
    });
    assert.equal(trapCheck.ok, true, JSON.stringify(trapCheck.envelope.error));
    assert.equal(trapCheck.envelope.result.deleteProcess, false);
    assert.equal(trapCheck.envelope.result.redefineFetch, false);
    assert.equal(trapCheck.envelope.result.stillTraps, true);
    assert.deepEqual(trapCheck.envelope.result.absentApis, {
      XMLHttpRequest: 'undefined',
      WebSocket: 'undefined',
      Worker: 'undefined',
      Deno: 'undefined',
      Bun: 'undefined',
    });

    // 4. CLI timeout in --sandbox quickjs exits with code 124 (EXIT_CODES.TIMEOUT).
    let cliTimeoutErr = null;
    try {
      await execFileAsync(process.execPath, [RUNNER, '--sandbox', 'quickjs', '--timeout-ms', '150', '-e', 'while (true) {}']);
    } catch (err) {
      cliTimeoutErr = err;
    }
    assert.ok(cliTimeoutErr, 'CLI timeout in QuickJS must exit non-zero');
    assert.equal(cliTimeoutErr.code, 124);
    const cliEnv = JSON.parse(cliTimeoutErr.stdout);
    assert.equal(cliEnv.ok, false);
    assert.equal(cliEnv.timedOut, true);
    assert.equal(cliEnv.sandbox, 'quickjs');
  } finally {
    rmSync(spillDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('real QuickJS-WASM: --allow-exec enables host-enforced execTool/execJson while keeping other escapes blocked', realOpts, async () => {
  const execName = process.execPath.split(/[\\/]/).pop().replace(/\.(?:exe|cmd|bat)$/i, '');
  const okRun = await runProgram({
    code: `
      const raw = await execTool('node.raw', args.node, ['-e', 'process.stdout.write("hi-qjs")']);
      const obj = await execJson('node.json', args.node, ['-e', 'process.stdout.write(JSON.stringify({ ok: 42 }))']);
      let procErr = null;
      try { void globalThis.process; } catch (e) { procErr = e?.code ?? e?.name; }
      let fetchErr = null;
      try { await fetch('https://example.com'); } catch (e) { fetchErr = e?.code ?? e?.name; }
      return { raw, obj, procErr, fetchErr };
    `,
    args: { node: process.execPath },
    config: { sandbox: 'quickjs', allowExec: [execName] },
  });
  assert.equal(okRun.envelope.ok, true, JSON.stringify(okRun.envelope.error));
  assert.equal(okRun.envelope.result.raw, 'hi-qjs');
  assert.deepEqual(okRun.envelope.result.obj, { ok: 42 });
  assert.equal(okRun.envelope.result.procErr, 'SANDBOX_ESCAPE_BLOCKED');
  assert.equal(okRun.envelope.result.fetchErr, 'SANDBOX_ESCAPE_BLOCKED');

  const deniedRun = await runProgram({
    code: `return await execTool('fake.git', args.node, ['-e', 'process.stdout.write("no")']);`,
    args: { node: process.execPath },
    config: { sandbox: 'quickjs', allowExec: ['git'] },
  });
  assert.equal(deniedRun.envelope.ok, false);
  assert.equal(deniedRun.envelope.error.code, 'EXEC_POLICY_DENIED');

  const denyWins = await runProgram({
    code: `return await execTool('node.denied', args.node, ['-e', 'process.stdout.write("no")']);`,
    args: { node: process.execPath },
    config: { sandbox: 'quickjs', allowExec: [execName], denyExec: [execName] },
  });
  assert.equal(denyWins.envelope.ok, false);
  assert.equal(denyWins.envelope.error.code, 'EXEC_POLICY_DENIED');
});
