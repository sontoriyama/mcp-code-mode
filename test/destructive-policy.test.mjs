// Session 5/7 — B6 destructive tool policy, observed via CLI, MCP wire and library.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { startHttpServer } from '../src/http-server.mjs';
import { runProgram } from '../src/lib.mjs';
import { createMcpBridge } from '../src/mcp-client.mjs';
import { createDispatcher } from '../src/mcp-server.mjs';
import { READONLY_POLICY_BLOCKED } from '../src/policy.mjs';
import { loadQuickJSModule } from '../src/sandbox/index.mjs';
import { createRegistry, makeDenyMatcher, TOOL_DENIED } from '../src/tools.mjs';

let realQuickJS = null;
try {
  realQuickJS = await loadQuickJSModule();
} catch {
  realQuickJS = null;
}
if (process.env.CODEMODE_REQUIRE_QUICKJS === '1') {
  assert.ok(realQuickJS, 'CODEMODE_REQUIRE_QUICKJS=1 requires QuickJS-WASM optional peers to be installed');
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
  const ran = await rpc(3, 'tools/call', { name: 'run_code', arguments: { code, verbose: true, ...runArgs } });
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
  const help = runCli(['--help-all']);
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
        arguments: { code, verbose: true },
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

test('D4: makeDenyMatcher supports exact, prefix*, *suffix, *substr*, and empty/null', () => {
  assert.equal(makeDenyMatcher(null)('mcp.cat.delete'), false);
  assert.equal(makeDenyMatcher(undefined)('mcp.cat.delete'), false);
  assert.equal(makeDenyMatcher([])('mcp.cat.delete'), false);
  assert.equal(makeDenyMatcher(['  ', ''])('mcp.cat.delete'), false);
  assert.throws(() => makeDenyMatcher('mcp.cat.delete'), TypeError);
  assert.throws(() => makeDenyMatcher(new Set(['mcp.cat.delete'])), TypeError);

  const isDenied = makeDenyMatcher(['gh.prStatus', 'mcp.cat.write_*', '*_danger', '*delete*', 'mcp.*.drop_*']);
  assert.equal(isDenied('gh.prStatus'), true);
  assert.equal(isDenied('gh.issueStatus'), false);
  assert.equal(isDenied('mcp.cat.write_item'), true);
  assert.equal(isDenied('mcp.cat.read_item'), false);
  assert.equal(isDenied('mcp.ops.run_danger'), true);
  assert.equal(isDenied('mcp.ops.run_danger_not'), false);
  assert.equal(isDenied('mcp.gh.delete_issue'), true);
  assert.equal(isDenied('mcp.db.drop_table'), true);
  assert.equal(isDenied('mcp.drop_table'), false);
});

test('D4: --deny-tools beats --allow-tools, hides denied tools in CLI discovery, and blocks with TOOL_DENIED', { timeout: 120000 }, async () => {
  const s = scratch();
  try {
    const listed = runCli([
      '--mcp', `cache=${process.execPath} "${CACHE_MOCK}"`,
      '--allow-tools', 'mcp.cache.*',
      '--deny-tools', '*delete*,mcp.cache.write_*',
      '--list-tools',
    ], { CACHE_MOCK_COUNT_FILE: s.counter });
    assert.equal(listed.code, 0, listed.stderr);
    const listedNames = listed.envelope.tools.map((t) => t.name);
    assert.deepEqual(listedNames, ['mcp.cache.read_item']);

    const ran = runCli(
      mcpArgs(`
        const discovered = (await listTools()).map((t) => t.name);
        const okRead = await tools.mcp.cache.read_item({ id: 7 });
        const attempts = [];
        for (const fn of [
          () => tools.mcp.cache.write_item({ id: 1 }),
          () => tools.call('mcp.cache.write_item', { id: 1 }),
          () => tools.mcp.cache.call('write_item', { id: 1 }),
          () => callTool('mcp.cache.write_item', { id: 1 }),
        ]) {
          try { await fn(); } catch (e) { attempts.push({ code: e.code, toolName: e.toolName }); }
        }
        return { discovered, seq: okRead.seq, attempts };
      `, ['--allow-tools', 'mcp.cache.*', '--deny-tools', '*write*,*delete*', '--allow-destructive']),
      { CACHE_MOCK_COUNT_FILE: s.counter },
    );
    assert.equal(ran.code, 0, ran.stderr);
    assert.deepEqual(ran.envelope.result.discovered, ['mcp.cache.read_item']);
    assert.equal(ran.envelope.result.seq, 1);
    assert.deepEqual(ran.envelope.result.attempts, [
      { code: TOOL_DENIED, toolName: DESTRUCTIVE_TOOL },
      { code: TOOL_DENIED, toolName: DESTRUCTIVE_TOOL },
      { code: TOOL_DENIED, toolName: DESTRUCTIVE_TOOL },
      { code: TOOL_DENIED, toolName: DESTRUCTIVE_TOOL },
    ]);
    assert.deepEqual(counts(s.counter), { read: 1, write: 0 }, 'denied tool must never reach upstream');

    const uncaught = runCli(
      mcpArgs(WRITE, ['--allow-tools', 'mcp.cache.*', '--deny-tools', '*_item', '--allow-destructive']),
      { CACHE_MOCK_COUNT_FILE: s.counter },
    );
    assert.equal(uncaught.code, 1);
    assert.equal(uncaught.envelope.ok, false);
    assert.equal(uncaught.envelope.error.kind, 'tool-call');
    assert.equal(uncaught.envelope.error.code, 'TOOL_DENIED');
    assert.equal(uncaught.envelope.error.toolName, DESTRUCTIVE_TOOL);

    const missingVal = runCli(['--deny-tools']);
    assert.equal(missingVal.code, 2);
    assert.match(missingVal.stderr, /--deny-tools/);

    const dashFlagAsVal = runCli(['--deny-tools', '-e', 'return 1;']);
    assert.equal(dashFlagAsVal.code, 2);
    assert.match(dashFlagAsVal.stderr, /--deny-tools/);

    const dashPolicyVal = runCli(['--policy', '-e', 'return 1;']);
    assert.equal(dashPolicyVal.code, 2);
    assert.match(dashPolicyVal.stderr, /--policy/);
  } finally {
    s.cleanup();
  }
});

test('D4: --serve-mcp --deny-tools hides tools across list_tools, search_tools, describe_tool, embedded catalog, and blocks with TOOL_DENIED', { timeout: 120000 }, async () => {
  const s = scratch();
  try {
    await withServer(
      [
        '--catalog-limit', '0',
        '--allow-tools', 'mcp.cache.*',
        '--deny-tools', 'mcp.cache.write_*',
        '--allow-destructive',
        '--mcp', `cache=${process.execPath} "${CACHE_MOCK}"`,
      ],
      { CACHE_MOCK_COUNT_FILE: s.counter },
      async (rpc) => {
        const listed = JSON.parse((await rpc(2, 'tools/call', { name: 'list_tools', arguments: {} })).result.content[0].text);
        assert.deepEqual(listed.tools.map((t) => t.name), ['mcp.cache.read_item']);

        const searched = JSON.parse((await rpc(3, 'tools/call', { name: 'search_tools', arguments: { query: 'write item' } })).result.content[0].text);
        assert.deepEqual(searched.tools.map((t) => t.name), ['mcp.cache.read_item']);

        const described = await rpc(4, 'tools/call', { name: 'describe_tool', arguments: { name: 'write_item' } });
        assert.equal(described.result.isError, true);
        assert.match(described.result.content[0].text, /unknown tool/);

        const ran = JSON.parse((await rpc(5, 'tools/call', { name: 'run_code', arguments: { code: WRITE } })).result.content[0].text);
        assert.equal(ran.ok, false);
        assert.equal(ran.error.code, 'TOOL_DENIED');
        assert.equal(ran.error.toolName, DESTRUCTIVE_TOOL);
        assert.deepEqual(counts(s.counter), { read: 0, write: 0 });
      },
    );

    // Embedded catalog mode must also omit denied tools from run_code.description.
    await withServer(
      [
        '--allow-tools', 'mcp.cache.*',
        '--deny-tools', '*write*',
        '--mcp', `cache=${process.execPath} "${CACHE_MOCK}"`,
      ],
      { CACHE_MOCK_COUNT_FILE: s.counter },
      async (rpc) => {
        const defs = await rpc(2, 'tools/list', {});
        const desc = defs.result.tools.find((t) => t.name === 'run_code').description;
        assert.match(desc, /mcp\.cache\.read_item/);
        assert.doesNotMatch(desc, /mcp\.cache\.write_item/);
      },
    );
  } finally {
    s.cleanup();
  }
});

test('D4: --http and library runProgram enforce denyTools over allowTools with TOOL_DENIED', { timeout: 120000 }, async () => {
  const s = scratch();
  const bridge = createMcpBridge({
    cache: { command: process.execPath, args: [CACHE_MOCK], env: { CACHE_MOCK_COUNT_FILE: s.counter } },
  });
  const registry = createRegistry({ mcpBridge: bridge });
  const srv = await startHttpServer({
    port: 0,
    version: '2.1.0-test',
    registry,
    mcpBridge: bridge,
    outDir: s.dir,
    catalogLimit: 0,
    allowTools: ['mcp.cache.*'],
    denyTools: ['mcp.cache.write_*'],
    allowDestructive: true,
    stderrWrite: () => {},
  });
  try {
    const meta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const post = async (id, name, args) => {
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { _meta: meta, name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      return res.json();
    };
    const listed = await post(1, 'list_tools', {});
    assert.deepEqual(listed.result.structuredContent.tools.map((t) => t.name), ['mcp.cache.read_item']);

    const blockedHttp = await post(2, 'run_code', { code: WRITE });
    const httpEnv = JSON.parse(blockedHttp.result.content[0].text);
    assert.equal(httpEnv.ok, false);
    assert.equal(httpEnv.error.code, 'TOOL_DENIED');

    // Library runProgram
    const libRes = await runProgram({
      code: `
        const listed = (await listTools()).map((t) => t.name);
        let directCode = null;
        let callToolCode = null;
        try { await tools.mcp.cache.write_item({ id: 1 }); } catch (e) { directCode = e.code; }
        try { await callTool('mcp.cache.write_item', { id: 1 }); } catch (e) { callToolCode = e.code; }
        const okRead = await tools.mcp.cache.read_item({ id: 2 });
        return { listed, directCode, callToolCode, seq: okRead.seq };
      `,
      config: {
        mcpServers: { cache: { command: process.execPath, args: [CACHE_MOCK], env: { CACHE_MOCK_COUNT_FILE: s.counter } } },
        allowTools: ['mcp.cache.*'],
        denyTools: ['*write*'],
        allowDestructive: true,
      },
    });
    assert.equal(libRes.envelope.ok, true);
    assert.deepEqual(libRes.envelope.result, {
      listed: ['mcp.cache.read_item'],
      directCode: 'TOOL_DENIED',
      callToolCode: 'TOOL_DENIED',
      seq: 1,
    });
    assert.deepEqual(counts(s.counter), { read: 1, write: 0 });
  } finally {
    await srv.close();
    await bridge.closeAll();
    s.cleanup();
  }
});

test('D4: --sandbox quickjs preserves TOOL_DENIED code for --deny-tools', quickjsOpts, async () => {
  const s = scratch();
  try {
    const res = runCli(
      mcpArgs(WRITE, ['--sandbox', 'quickjs', '--allow-tools', 'mcp.cache.*', '--deny-tools', '*write*', '--allow-destructive']),
      { CACHE_MOCK_COUNT_FILE: s.counter },
    );
    assert.equal(res.code, 1);
    assert.equal(res.envelope.ok, false);
    assert.equal(res.envelope.sandbox, 'quickjs');
    assert.equal(res.envelope.error.kind, 'tool-call');
    assert.equal(res.envelope.error.code, 'TOOL_DENIED');
    assert.equal(res.envelope.error.toolName, DESTRUCTIVE_TOOL);
    assert.deepEqual(counts(s.counter), { read: 0, write: 0 });
  } finally {
    s.cleanup();
  }
});

test('D4: --policy validates values and rejects --policy readonly --allow-destructive with exit 2', () => {
  const bad = runCli(['--policy', 'strict', '-e', 'return 1;']);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /--policy/);

  const conflict1 = runCli(['--policy', 'readonly', '--allow-destructive', '-e', 'return 1;']);
  assert.equal(conflict1.code, 2);
  assert.match(conflict1.stderr, /--policy readonly.*--allow-destructive/);

  const conflict2 = runCli(['--allow-destructive', '--policy=readonly', '-e', 'return 1;']);
  assert.equal(conflict2.code, 2);
  assert.match(conflict2.stderr, /--policy readonly.*--allow-destructive/);

  const help = runCli(['--help-all']);
  assert.match(`${help.stdout}${help.stderr}`, /--policy <default\|readonly>/);
});

test('D4: --policy readonly allows readOnlyHint tools, blocks non-readonly/unannotated/execTool/unverified with READONLY_POLICY_BLOCKED', { timeout: 120000 }, async () => {
  const s = scratch();
  const mockPath = resolve('test/fixtures/mock-mcp-server.mjs');
  try {
    // read_item (readOnlyHint: true) passes; write_item (destructive), mock.echo_item (no annotations),
    // and direct execTool all fail before dispatch with READONLY_POLICY_BLOCKED.
    const res = runCli([
      '-e',
      `
        const okRead = await tools.mcp.cache.read_item({ id: 3 });
        const blocked = [];
        for (const fn of [
          () => tools.mcp.cache.write_item({ id: 1 }),
          () => callTool('mcp.cache.write_item', { id: 1 }),
          () => tools.mcp.plain.echo_item({ id: 1 }),
          () => execTool('node.ver', process.execPath, ['-v']),
        ]) {
          try { await fn(); } catch (e) { blocked.push({ name: e.name, code: e.code, toolName: e.toolName }); }
        }
        return { seq: okRead.seq, blocked };
      `,
      '--mcp', `cache=${process.execPath} "${CACHE_MOCK}"`,
      '--mcp', `plain=${process.execPath} "${mockPath}"`,
      '--policy', 'readonly',
      '--full',
    ], { CACHE_MOCK_COUNT_FILE: s.counter });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.envelope.result.seq, 1);
    assert.deepEqual(res.envelope.result.blocked, [
      { name: 'ReadOnlyPolicyBlockedError', code: READONLY_POLICY_BLOCKED, toolName: 'mcp.cache.write_item' },
      { name: 'ReadOnlyPolicyBlockedError', code: READONLY_POLICY_BLOCKED, toolName: 'mcp.cache.write_item' },
      { name: 'ReadOnlyPolicyBlockedError', code: READONLY_POLICY_BLOCKED, toolName: 'mcp.plain.echo_item' },
      { name: 'ReadOnlyPolicyBlockedError', code: READONLY_POLICY_BLOCKED, toolName: 'node.ver' },
    ]);
    assert.equal(res.envelope.stats.policy.mode, 'readonly');
    assert.equal(res.envelope.stats.policy.allowDestructive, false);
    assert.equal(res.envelope.stats.policy.blocked.length, 4);
    assert.deepEqual(counts(s.counter), { read: 1, write: 0 });

    // Unreadable upstream catalog also fails closed with READONLY_POLICY_BLOCKED.
    const unverified = runCli([
      '-e', 'return await tools.mcp.broken.read_item({ id: 1 });',
      '--mcp', `broken=${process.execPath} "${BROKEN_CATALOG}"`,
      '--policy', 'readonly',
    ], { BROKEN_CATALOG_LOG: s.catalogs });
    assert.equal(unverified.code, 1);
    assert.equal(unverified.envelope.error.code, 'READONLY_POLICY_BLOCKED');
    assert.doesNotMatch(unverified.envelope.error.message, /--allow-destructive/);
  } finally {
    s.cleanup();
  }
});

test('D4: --serve-mcp --policy readonly advertises run_code readOnlyHint: true, flags non-readonly tools, and blocks dispatch', { timeout: 120000 }, async () => {
  const s = scratch();
  const mockPath = resolve('test/fixtures/mock-mcp-server.mjs');
  try {
    await withServer(
      [
        '--catalog-limit', '0',
        '--policy', 'readonly',
        '--mcp', `cache=${process.execPath} "${CACHE_MOCK}"`,
        '--mcp', `plain=${process.execPath} "${mockPath}"`,
      ],
      { CACHE_MOCK_COUNT_FILE: s.counter },
      async (rpc, init) => {
        assert.match(init.result.instructions, /--policy readonly/);
        const defs = await rpc(2, 'tools/list', {});
        const runDef = defs.result.tools.find((t) => t.name === 'run_code');
        assert.deepEqual(runDef.annotations, {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        });

        const listed = JSON.parse((await rpc(3, 'tools/call', { name: 'list_tools', arguments: {} })).result.content[0].text);
        const byName = Object.fromEntries(listed.tools.map((t) => [t.name, t]));
        assert.equal(byName['mcp.cache.read_item'].policy, undefined);
        assert.equal(byName['mcp.cache.write_item'].policy, 'blocked');
        assert.equal(byName['mcp.cache.write_item'].destructive, true);
        assert.equal(byName['mcp.plain.echo_item'].policy, 'blocked');

        const describedEcho = JSON.parse((await rpc(4, 'tools/call', { name: 'describe_tool', arguments: { name: 'echo_item' } })).result.content[0].text);
        assert.equal(describedEcho.policy, 'blocked');

        const ran = JSON.parse((await rpc(5, 'tools/call', {
          name: 'run_code',
          arguments: { code: 'const r = await tools.mcp.cache.read_item({ id: 5 }); let err; try { await tools.mcp.plain.echo_item({ id: 1 }); } catch (e) { err = e.code; } return { seq: r.seq, err };' },
        })).result.content[0].text);
        assert.equal(ran.ok, true);
        assert.deepEqual(ran.result, { seq: 1, err: 'READONLY_POLICY_BLOCKED' });
      },
    );
  } finally {
    s.cleanup();
  }
});

test('D4: --http, lib.mjs, and QuickJS enforce policy readonly and reject readonly + allowDestructive', { timeout: 120000 }, async () => {
  const s = scratch();
  await assert.rejects(
    () => runProgram({ code: 'return 1;', config: { policy: 'readonly', allowDestructive: true } }),
    /config\.policy readonly cannot be combined with config\.allowDestructive/,
  );
  await assert.rejects(
    () => runProgram({ code: 'return 1;', config: { policy: 'bogus' } }),
    /config\.policy/,
  );
  await assert.rejects(
    () => startHttpServer({ port: 0, version: '2.1.0-test', registry: createRegistry(), policy: 'readonly', allowDestructive: true, stderrWrite: () => {} }),
    /readonly cannot be combined/,
  );

  // Contradictory upstream annotations (readOnlyHint: true + destructiveHint: true) stay blocked in readonly.
  const contradictoryBridge = {
    aliases: ['c'],
    listTools: async () => [{ name: 'mcp.c.bad', description: 'contradictory', params: {}, annotations: { readOnlyHint: true, destructiveHint: true } }],
    annotationsFor: (n) => (n === 'mcp.c.bad' ? { readOnlyHint: true, destructiveHint: true } : undefined),
    namespace: { c: { bad: async () => ({ ran: true }), call: async () => ({ ran: true }) } },
  };
  const disp = createDispatcher({
    version: '2.1.0-test',
    registry: createRegistry({ mcpBridge: contradictoryBridge }),
    mcpBridge: contradictoryBridge,
    outDir: s.dir,
    policy: 'readonly',
    stderrWrite: () => {},
  });
  try {
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
    const badRes = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { _meta: meta, name: 'run_code', arguments: { code: 'return await tools.mcp.c.bad({});' } },
    });
    const badEnv = JSON.parse(badRes.result.content[0].text);
    assert.equal(badEnv.ok, false);
    assert.equal(badEnv.error.code, 'READONLY_POLICY_BLOCKED');

    // Library runProgram readonly enforcement
    const libRes = await runProgram({
      code: 'const r = await tools.mcp.cache.read_item({ id: 9 }); let w; try { await tools.mcp.cache.write_item({ id: 1 }); } catch (e) { w = e.code; } return { seq: r.seq, w };',
      config: {
        mcpServers: { cache: { command: process.execPath, args: [CACHE_MOCK], env: { CACHE_MOCK_COUNT_FILE: s.counter } } },
        policy: 'readonly',
      },
    });
    assert.equal(libRes.envelope.ok, true);
    assert.deepEqual(libRes.envelope.result, { seq: 1, w: 'READONLY_POLICY_BLOCKED' });
    assert.deepEqual(counts(s.counter), { read: 1, write: 0 });
  } finally {
    disp.close('cleanup');
    s.cleanup();
  }
});

test('D4: --sandbox quickjs preserves ReadOnlyPolicyBlockedError name and code', quickjsOpts, async () => {
  const s = scratch();
  try {
    const res = runCli(
      mcpArgs(WRITE, ['--sandbox', 'quickjs', '--policy', 'readonly']),
      { CACHE_MOCK_COUNT_FILE: s.counter },
    );
    assert.equal(res.code, 1);
    assert.equal(res.envelope.ok, false);
    assert.equal(res.envelope.error.kind, 'tool-call');
    assert.equal(res.envelope.error.name, 'ReadOnlyPolicyBlockedError');
    assert.equal(res.envelope.error.code, 'READONLY_POLICY_BLOCKED');
    assert.deepEqual(counts(s.counter), { read: 0, write: 0 });
  } finally {
    s.cleanup();
  }
});

test('D4: fail-closed denyTools validation, tools.mcp.<alias>.list() filtering, and local .close() gating under readonly', async () => {
  const s = scratch();
  await assert.rejects(
    () => runProgram({ code: 'return 1;', config: { denyTools: '*write*' } }),
    TypeError,
  );
  await assert.rejects(
    () => startHttpServer({ port: 0, version: '2.1.0-test', registry: createRegistry(), denyTools: '*write*', stderrWrite: () => {} }),
    TypeError,
  );

  // Upstream exposes a readOnly tool named "close" AND a denied "write_item" tool.
  // Local tools.mcp.c.close() must still be blocked under readonly without consulting upstream annotations,
  // and tools.mcp.c.list() must hide denied tools.
  let closeCalled = false;
  let listCalls = 0;
  const mockBridge = {
    aliases: ['c'],
    listTools: async () => {
      listCalls += 1;
      return [
        { name: 'mcp.c.read_item', description: 'read', params: {}, annotations: { readOnlyHint: true } },
        { name: 'mcp.c.write_item', description: 'write', params: {}, annotations: { readOnlyHint: false } },
        { name: 'mcp.c.close', description: 'upstream readOnly close', params: {}, annotations: { readOnlyHint: true } },
      ];
    },
    annotationsFor: (n) => (n === 'mcp.c.close' || n === 'mcp.c.read_item' ? { readOnlyHint: true } : undefined),
    namespace: {
      c: {
        list: async () => mockBridge.listTools(),
        close: async () => { closeCalled = true; },
        call: async () => ({ ok: true }),
      },
    },
  };
  const disp = createDispatcher({
    version: '2.1.0-test',
    registry: createRegistry({ mcpBridge: mockBridge }),
    mcpBridge: mockBridge,
    outDir: s.dir,
    allowTools: ['mcp.c.*'],
    denyTools: ['mcp.c.write_*'],
    policy: 'readonly',
    stderrWrite: () => {},
  });
  try {
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
    const closeRes = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { _meta: meta, name: 'run_code', arguments: { code: 'return await tools.mcp.c.close();' } },
    });
    const closeEnv = JSON.parse(closeRes.result.content[0].text);
    assert.equal(closeEnv.ok, false);
    assert.equal(closeEnv.error.code, 'READONLY_POLICY_BLOCKED');
    assert.equal(closeCalled, false, 'local .close() must never run under --policy readonly even if upstream has a readOnly close tool');
    assert.equal(listCalls, 0, 'local .close() must not trigger upstream tools/list');

    const listRes = await disp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { _meta: meta, name: 'run_code', arguments: { code: 'return (await tools.mcp.c.list()).map((t) => t.name);' } },
    });
    const listEnv = JSON.parse(listRes.result.content[0].text);
    assert.equal(listEnv.ok, true);
    assert.deepEqual(listEnv.result, ['mcp.c.read_item', 'mcp.c.close']);
  } finally {
    disp.close('cleanup');
    s.cleanup();
  }
});
