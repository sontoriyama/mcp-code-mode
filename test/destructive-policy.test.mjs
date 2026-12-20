// Session 5/7 — B6 destructive tool policy, observed via CLI, MCP wire and library.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { runProgram } from '../src/lib.mjs';
import { createMcpBridge } from '../src/mcp-client.mjs';
import { createDispatcher } from '../src/mcp-server.mjs';
import { loadQuickJSModule } from '../src/sandbox/index.mjs';
import { createRegistry } from '../src/tools.mjs';

let realQuickJS = null;
try {
  realQuickJS = await loadQuickJSModule();
} catch {
  realQuickJS = null;
}
const quickjsOpts = realQuickJS ? { timeout: 120000 } : { skip: 'optional QuickJS-WASM peers not installed' };

const RUNNER = resolve('src/run.mjs');
const CACHE_MOCK = resolve('test/fixtures/cache-mock-mcp-server.mjs');
const BROKEN_CATALOG = resolve('test/fixtures/broken-catalog-mcp-server.mjs');
const WRITE = 'return await tools.mcp.cache.write_item({ id: 1 });';
// The destructive tool through all three call paths: each attempt must be gated exactly once.
const TRY3 = `const tries = [];
for (const fn of [() => tools.mcp.cache.write_item({ id: 1 }), () => callTool('mcp.cache.write_item', { id: 1 }), () => tools.mcp.cache.call('write_item', { id: 1 })]) {
  try { tries.push(await fn()); } catch (e) { tries.push(e.code ?? 'no-code'); }
}
return tries;`;
const DESTRUCTIVE_TOOL = 'mcp.cache.write_item';

function runCli(args, env = {}) {
  const res = spawnSync(process.execPath, [RUNNER, ...args], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    windowsHide: true,
  });
  let envelope = null;
  try { envelope = JSON.parse(res.stdout.trim()); } catch { envelope = null; }
  return { code: res.status, stdout: res.stdout, stderr: res.stderr, envelope };
}

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-policy-'));
  return {
    dir,
    counter: join(dir, 'calls.log'),
    catalogs: join(dir, 'catalogs.log'),
    recoverFlag: join(dir, 'recover.flag'),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
function counts(counterPath) {
  if (!existsSync(counterPath)) return { read: 0, write: 0 };
  const lines = readFileSync(counterPath, 'utf8').split('\n').filter(Boolean);
  return { read: lines.filter((l) => l === 'read_item').length, write: lines.filter((l) => l === 'write_item').length };
}
function mcpArgs(program, extra = []) {
  return ['-e', program, '--mcp', `cache=${process.execPath} "${CACHE_MOCK}"`, ...extra];
}

// Minimal raw stdio MCP client so the policy is checked on the wire, not the client API.
async function withServer(serverArgs, env, fn) {
  const child = spawn(process.execPath, [RUNNER, '--serve-mcp', ...serverArgs], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const pending = new Map();
  let buf = '';
  let stderr = '';
  let closing = false;
  let terminalErr = null;
  const failPending = (err) => {
    if (closing || terminalErr) return;
    terminalErr = err;
    for (const entry of pending.values()) entry.reject(err);
    pending.clear();
  };
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  child.once('error', (err) => failPending(new Error(`serve-mcp spawn error: ${err.message}`)));
  child.once('exit', (code, signal) => failPending(new Error(`serve-mcp exited early (code=${code}, signal=${signal}): ${stderr.trim()}`)));
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const entry = pending.get(msg.id);
      if (entry) { pending.delete(msg.id); entry.resolve(msg); }
    }
  });
  const rpc = (id, method, params) => new Promise((resolveRpc, rejectRpc) => {
    if (terminalErr) { rejectRpc(terminalErr); return; }
    pending.set(id, { resolve: resolveRpc, reject: rejectRpc });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    await fn(rpc, init);
  } finally {
    closing = true;
    try { child.stdin.end(); } catch {}
    if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise((resolveClose) => {
        const done = () => { clearTimeout(timer); resolveClose(); };
        const timer = setTimeout(() => { child.off('close', done); resolveClose(); }, 2000);
        timer.unref?.();
        child.once('close', done);
      });
      if (!child.killed) child.kill();
      await closed;
    }
  }
}
async function listAndRun(rpc, code, runArgs = {}) {
  const listed = await rpc(2, 'tools/call', { name: 'list_tools', arguments: {} });
  const tools = JSON.parse(listed.result.content[0].text).tools;
  const ran = await rpc(3, 'tools/call', { name: 'run_code', arguments: { code, ...runArgs } });
  return { tools, env: JSON.parse(ran.result.content[0].text) };
}

test('B6: a tool declaring destructiveHint is blocked by default with a stable code', { timeout: 120000 }, async () => {
  const s = scratch();
  try {
    const res = runCli(mcpArgs(WRITE), { CACHE_MOCK_COUNT_FILE: s.counter });
    assert.equal(res.code, 1, 'a blocked call fails the run');
    const { envelope } = res;
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.kind, 'tool-call');
    assert.equal(envelope.error.toolName, DESTRUCTIVE_TOOL);
    assert.equal(envelope.error.code, 'DESTRUCTIVE_TOOL_BLOCKED');
    assert.match(envelope.error.message, /mcp\.cache\.write_item/);
    assert.match(envelope.error.message, /--allow-destructive/);
    assert.match(envelope.error.message, /native/i);
    assert.deepEqual(envelope.stats.policy, { allowDestructive: false, blocked: [DESTRUCTIVE_TOOL] });
    assert.deepEqual(counts(s.counter), { read: 0, write: 0 }, 'a blocked call must never reach the upstream');
  } finally {
    s.cleanup();
  }
});

test('B6: --allow-destructive lets the call through and reports the policy in stats', { timeout: 120000 }, async () => {
  const s = scratch();
  try {
    const res = runCli(mcpArgs(WRITE, ['--allow-destructive']), { CACHE_MOCK_COUNT_FILE: s.counter });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.envelope.result.seq, 1);
    assert.deepEqual(res.envelope.stats.policy, { allowDestructive: true, destructiveCalls: 1 });
    assert.deepEqual(counts(s.counter), { read: 0, write: 1 });
  } finally {
    s.cleanup();
  }
});

test('B6: list_tools flags destructive tools, run_code cannot relax the gate, and --help documents both flags', { timeout: 120000 }, async () => {
  const s = scratch();
  try {
    await withServer(['--catalog-limit', '0', '--mcp', `cache=${process.execPath} "${CACHE_MOCK}"`], { CACHE_MOCK_COUNT_FILE: s.counter }, async (rpc, init) => {
      assert.match(init.result.instructions, /DESTRUCTIVE_TOOL_BLOCKED/);
      assert.match(init.result.instructions, /DESTRUCTIVE_POLICY_UNVERIFIED/);
      const defs = await rpc(4, 'tools/list', {});
      const listDef = defs.result.tools.find((t) => t.name === 'list_tools');
      assert.equal(listDef.outputSchema.properties.tools.items.properties.destructive.type, 'boolean');
      assert.deepEqual(listDef.outputSchema.properties.tools.items.properties.policy.enum, ['blocked', 'allowed']);
      // allowDestructive inside run_code arguments is host-owned: it must not disarm the gate.
      const { tools, env } = await listAndRun(rpc, TRY3, { allowDestructive: true });
      const writeTool = tools.find((t) => t.name === DESTRUCTIVE_TOOL);
      const readTool = tools.find((t) => t.name === 'mcp.cache.read_item');
      assert.equal(writeTool.destructive, true);
      assert.equal(writeTool.policy, 'blocked');
      assert.deepEqual(['destructive' in readTool, 'policy' in readTool], [false, false]);
      assert.equal(env.ok, true);
      assert.deepEqual(env.result, ['DESTRUCTIVE_TOOL_BLOCKED', 'DESTRUCTIVE_TOOL_BLOCKED', 'DESTRUCTIVE_TOOL_BLOCKED']);
      assert.deepEqual(env.stats.policy, { allowDestructive: false, blocked: [DESTRUCTIVE_TOOL, DESTRUCTIVE_TOOL, DESTRUCTIVE_TOOL] }, 'one blocked entry per attempt, never two');
      assert.deepEqual(counts(s.counter), { read: 0, write: 0 });
    });
  } finally {
    s.cleanup();
  }
  const help = runCli(['--help']);
  const text = `${help.stdout}${help.stderr}`;
  assert.match(text, /--allow-destructive/);
  assert.match(text, /--call-trace-limit <n>/);
});

test('B6: list_tools reports policy allowed when the host started with --allow-destructive', { timeout: 120000 }, async () => {
  const s = scratch();
  try {
    await withServer(['--allow-destructive', '--mcp', `cache=${process.execPath} "${CACHE_MOCK}"`], { CACHE_MOCK_COUNT_FILE: s.counter }, async (rpc) => {
      const { tools, env } = await listAndRun(rpc, TRY3);
      const writeTool = tools.find((t) => t.name === DESTRUCTIVE_TOOL);
      assert.equal(writeTool.destructive, true);
      assert.equal(writeTool.policy, 'allowed');
      assert.equal(env.ok, true);
      assert.deepEqual(env.result.map((r) => r.seq), [1, 2, 3]);
      assert.deepEqual(env.stats.policy, { allowDestructive: true, destructiveCalls: 3 }, 'one destructiveCalls entry per attempt, never two');
      assert.equal(env.stats.calls.length, 3);
      assert.deepEqual(counts(s.counter), { read: 0, write: 3 });
    });
  } finally {
    s.cleanup();
  }
});

test('B6: an unreadable upstream catalog fails closed, cached per run, with a stable code', { timeout: 120000 }, async () => {
  const s = scratch();
  try {
    const program = `const out = [];
for (let i = 0; i < 2; i += 1) {
  try { await tools.mcp.broken.wipe({ id: i }); } catch (e) {
    out.push({ code: e.code, actionable: e.message.includes('--allow-destructive') && e.message.includes('mcp.broken.wipe') });
  }
}
return out;`;
    const env = { BROKEN_CATALOG_LOG: s.catalogs };
    const blocked = runCli(['-e', program, '--mcp', `broken=${process.execPath} "${BROKEN_CATALOG}"`], env);
    assert.equal(blocked.code, 0, blocked.stderr);
    const attempt = { code: 'DESTRUCTIVE_POLICY_UNVERIFIED', actionable: true };
    assert.deepEqual(blocked.envelope.result, [attempt, attempt], 'never assumed safe, and the error is actionable');
    assert.deepEqual(blocked.envelope.stats.policy, { allowDestructive: false, unverified: ['mcp.broken.wipe', 'mcp.broken.wipe'] });
    assert.equal(readFileSync(s.catalogs, 'utf8').trim().split('\n').length, 1, 'one listing attempt per run, no catalog storm');

    // With the policy opted out the same call goes through, as before this change.
    const allowed = runCli(['-e', 'return await tools.mcp.broken.wipe({ id: 1 });', '--mcp', `broken=${process.execPath} "${BROKEN_CATALOG}"`, '--allow-destructive'], env);
    assert.equal(allowed.code, 0, allowed.stderr);
    assert.deepEqual(allowed.envelope.result, { ran: true });
    assert.equal(Object.hasOwn(allowed.envelope.stats, 'policy'), false);
  } finally {
    s.cleanup();
  }
});

test('B6: the library runProgram applies the same destructive policy', { timeout: 120000 }, async () => {
  const s = scratch();
  try {
    const base = { code: WRITE, config: { mcpServers: { cache: { command: process.execPath, args: [CACHE_MOCK], env: { CACHE_MOCK_COUNT_FILE: s.counter } } } } };
    const blocked = await runProgram(base);
    assert.equal(blocked.envelope.ok, false);
    assert.equal(blocked.envelope.error.code, 'DESTRUCTIVE_TOOL_BLOCKED');
    assert.deepEqual(blocked.envelope.stats.policy, { allowDestructive: false, blocked: [DESTRUCTIVE_TOOL] });
    assert.deepEqual(counts(s.counter), { read: 0, write: 0 });

    const allowed = await runProgram({ ...base, config: { ...base.config, allowDestructive: true } });
    assert.equal(allowed.envelope.ok, true);
    assert.deepEqual(allowed.envelope.stats.policy, { allowDestructive: true, destructiveCalls: 1 });
    assert.deepEqual(counts(s.counter), { read: 0, write: 1 });
  } finally {
    s.cleanup();
  }
});

test('B6: serve-mcp recovers after a transient catalog failure once backoff expires', { timeout: 120000 }, async () => {
  const s = scratch();
  const bridge = createMcpBridge({
    broken: {
      command: process.execPath,
      args: [BROKEN_CATALOG],
      env: { BROKEN_CATALOG_LOG: s.catalogs, BROKEN_CATALOG_RECOVER_FLAG: s.recoverFlag },
    },
  });
  const registry = createRegistry({ mcpBridge: bridge });
  const dispatcher = createDispatcher({ version: '1.10.2-test', registry, mcpBridge: bridge, outDir: s.dir, stderrWrite: () => {} });
  const runCode = async (id, code) => {
    const res = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        name: 'run_code',
        arguments: { code },
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} },
      },
    });
    return JSON.parse(res.result.content[0].text);
  };
  try {
    const listCount = () => readFileSync(s.catalogs, 'utf8').trim().split('\n').filter(Boolean).length;
    const env1 = await runCode(1, `const out = [];
for (let i = 0; i < 2; i += 1) {
  try { await tools.mcp.broken.read_item({ id: i }); } catch (e) { out.push(e.code); }
}
return out;`);
    assert.deepEqual(env1.result, ['DESTRUCTIVE_POLICY_UNVERIFIED', 'DESTRUCTIVE_POLICY_UNVERIFIED']);
    assert.deepEqual(env1.stats.policy, { allowDestructive: false, unverified: ['mcp.broken.read_item', 'mcp.broken.read_item'] });
    assert.equal(listCount(), 1, 'one listing attempt within the failing run');

    writeFileSync(s.recoverFlag, 'ok');

    const env2 = await runCode(2, 'return await tools.mcp.broken.read_item({ id: 2 });');
    assert.equal(env2.ok, false);
    assert.equal(env2.error.code, 'DESTRUCTIVE_POLICY_UNVERIFIED');
    assert.equal(listCount(), 1, 'still inside the 10s catalog backoff window');

    // Wait past FAILURE_BACKOFF_MS (10s) on the real wall clock (no global Date.now mutation).
    await new Promise((r) => setTimeout(r, 10_200));
    const env3 = await runCode(3, `const read = await tools.mcp.broken.read_item({ id: 3 });
let writeCode = null;
try { await tools.mcp.broken.write_item({ id: 4 }); } catch (e) { writeCode = e.code; }
return { read, writeCode };`);
    assert.equal(env3.ok, true);
    assert.deepEqual(env3.result, { read: { ran: true }, writeCode: 'DESTRUCTIVE_TOOL_BLOCKED' });
    assert.deepEqual(env3.stats.policy, { allowDestructive: false, blocked: ['mcp.broken.write_item'] });
    assert.equal(listCount(), 2, 're-listed once after backoff expired');
  } finally {
    await bridge.closeAll();
    s.cleanup();
  }
});

test('B6: --sandbox quickjs preserves DestructiveToolBlockedError and DestructivePolicyUnverifiedError name and code', quickjsOpts, async () => {
  const s = scratch();
  try {
    // 1. Uncaught DestructiveToolBlockedError through CLI --sandbox quickjs.
    const blocked = runCli(mcpArgs(WRITE, ['--sandbox', 'quickjs']), { CACHE_MOCK_COUNT_FILE: s.counter });
    assert.equal(blocked.code, 1);
    assert.equal(blocked.envelope.ok, false);
    assert.equal(blocked.envelope.sandbox, 'quickjs');
    assert.equal(blocked.envelope.error.kind, 'tool-call');
    assert.equal(blocked.envelope.error.name, 'DestructiveToolBlockedError');
    assert.equal(blocked.envelope.error.code, 'DESTRUCTIVE_TOOL_BLOCKED');
    assert.equal(blocked.envelope.error.toolName, DESTRUCTIVE_TOOL);
    assert.deepEqual(blocked.envelope.stats.policy, { allowDestructive: false, blocked: [DESTRUCTIVE_TOOL] });
    assert.deepEqual(counts(s.counter), { read: 0, write: 0 });

    // 2. Caught DestructiveToolBlockedError inside guest try/catch.
    const caught = runCli(
      mcpArgs(`
        const out = [];
        for (const fn of [
          () => tools.mcp.cache.write_item({ id: 1 }),
          () => callTool('mcp.cache.write_item', { id: 1 }),
        ]) {
          try { await fn(); } catch (e) {
            out.push({ isTce: e instanceof ToolCallError, name: e.name, code: e.code, toolName: e.toolName });
          }
        }
        return out;
      `, ['--sandbox', 'quickjs']),
      { CACHE_MOCK_COUNT_FILE: s.counter },
    );
    assert.equal(caught.code, 0, caught.stderr);
    assert.deepEqual(caught.envelope.result, [
      { isTce: true, name: 'DestructiveToolBlockedError', code: 'DESTRUCTIVE_TOOL_BLOCKED', toolName: DESTRUCTIVE_TOOL },
      { isTce: true, name: 'DestructiveToolBlockedError', code: 'DESTRUCTIVE_TOOL_BLOCKED', toolName: DESTRUCTIVE_TOOL },
    ]);

    // 3. Uncaught and caught DestructivePolicyUnverifiedError through CLI --sandbox quickjs.
    const env = { BROKEN_CATALOG_LOG: s.catalogs };
    const unverifiedUncaught = runCli(
      ['-e', 'return await tools.mcp.broken.wipe({ id: 1 });', '--mcp', `broken=${process.execPath} "${BROKEN_CATALOG}"`, '--sandbox', 'quickjs'],
      env,
    );
    assert.equal(unverifiedUncaught.code, 1);
    assert.equal(unverifiedUncaught.envelope.ok, false);
    assert.equal(unverifiedUncaught.envelope.error.kind, 'tool-call');
    assert.equal(unverifiedUncaught.envelope.error.name, 'DestructivePolicyUnverifiedError');
    assert.equal(unverifiedUncaught.envelope.error.code, 'DESTRUCTIVE_POLICY_UNVERIFIED');
    assert.equal(unverifiedUncaught.envelope.error.toolName, 'mcp.broken.wipe');

    const unverifiedCaught = runCli(
      [
        '-e',
        'try { await tools.mcp.broken.wipe({ id: 2 }); } catch (e) { return { isTce: e instanceof ToolCallError, name: e.name, code: e.code, toolName: e.toolName }; }',
        '--mcp',
        `broken=${process.execPath} "${BROKEN_CATALOG}"`,
        '--sandbox',
        'quickjs',
      ],
      env,
    );
    assert.equal(unverifiedCaught.code, 0, unverifiedCaught.stderr);
    assert.deepEqual(unverifiedCaught.envelope.result, {
      isTce: true,
      name: 'DestructivePolicyUnverifiedError',
      code: 'DESTRUCTIVE_POLICY_UNVERIFIED',
      toolName: 'mcp.broken.wipe',
    });
  } finally {
    s.cleanup();
  }
});
