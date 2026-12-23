// v1.10.0 — opt-in host-side per-run quotas.
// Contract: odd/tasks/v110-quotas-and-cancellation.md, S1-S6, S12-S16.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { AUDIT_SCHEMA_VERSION, createAuditor, createRunDispatch } from '../src/audit.mjs';
import { runProgram } from '../src/lib.mjs';
import { createMcpBridge } from '../src/mcp-client.mjs';
import { createDispatcher } from '../src/mcp-server.mjs';
import { QUOTA_CODES, QuotaError, SubcallTimeoutError, normalizeQuotaLimits } from '../src/quota.mjs';
import { parseCliArgs } from '../src/run.mjs';
import { createRegistry } from '../src/tools.mjs';

const RUNNER = resolve('src/run.mjs');
const CACHE_MOCK = resolve('test/fixtures/cache-mock-mcp-server.mjs');
const SERVERS = { cm: { command: process.execPath, args: [CACHE_MOCK] } };
const KEY = Buffer.alloc(32, 5);

async function withCountFile(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'cm-quota-'));
  const countFile = join(dir, 'count.txt');
  writeFileSync(countFile, '');
  const prev = process.env.CACHE_MOCK_COUNT_FILE;
  process.env.CACHE_MOCK_COUNT_FILE = countFile;
  const calls = () => readFileSync(countFile, 'utf8').split(/\r?\n/).filter(Boolean);
  try {
    return await fn(dir, calls, countFile);
  } finally {
    if (prev === undefined) delete process.env.CACHE_MOCK_COUNT_FILE; else process.env.CACHE_MOCK_COUNT_FILE = prev;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('quotas default off: no dispatch wrapper, no quota field, invalid limits rejected', () => {
  assert.equal(createRunDispatch({}), null);
  assert.equal(createRunDispatch({ quotas: {} }), null);
  assert.equal(createRunDispatch({ quotas: { maxToolCalls: undefined } }), null);
  assert.equal(normalizeQuotaLimits(undefined), null);
  assert.throws(() => normalizeQuotaLimits({ maxToolCalls: 0 }), /positive integer/);
  assert.throws(() => normalizeQuotaLimits({ maxUpstreamBytes: -1 }), /positive integer/);
  assert.throws(() => normalizeQuotaLimits({ maxInflight: 1.5 }), /positive integer/);
  assert.throws(() => normalizeQuotaLimits({ subcallTimeoutMs: '5' }), /positive integer/);
  assert.throws(() => normalizeQuotaLimits([]), /must be an object/);
  assert.equal(AUDIT_SCHEMA_VERSION, 1);
});

test('maxToolCalls: rejects before dispatch, leaves counters intact, emits denied/error receipt', async () => {
  const receipts = [];
  const auditor = createAuditor({ onReceipt: (r) => receipts.push(r), hmacKey: KEY });
  const dispatch = createRunDispatch({ auditor, quotas: { maxToolCalls: 2 } });
  let upstream = 0;
  const invoke = async () => { upstream += 1; return { ok: true }; };

  assert.deepEqual(await dispatch.call('t.one', { a: 1 }, invoke), { ok: true });
  assert.deepEqual(await dispatch.call('t.one', { a: 2 }, invoke), { ok: true });
  await assert.rejects(
    dispatch.call('t.one', { secret: 'pii-payload' }, invoke),
    (e) => e instanceof QuotaError && e.code === QUOTA_CODES.TOOL_CALLS && e.limit === 2,
  );

  assert.equal(upstream, 2, 'over-quota call never reached upstream');
  const snap = dispatch.quotaStats();
  assert.deepEqual(snap.limits, { maxToolCalls: 2 });
  assert.equal(snap.used.toolCalls, 2);
  assert.equal(snap.rejected.toolCalls, 1);

  assert.equal(receipts.length, 3);
  assert.equal(receipts[0].status, 'ok');
  assert.equal(receipts[1].status, 'ok');
  assert.equal(receipts[2].decision, 'denied');
  assert.equal(receipts[2].status, 'error');
  assert.equal(receipts[2].errorCode, 'QUOTA_TOOL_CALLS');
  assert.equal(receipts[2].responseBytes, 0);
  assert.equal(receipts[2].schemaVersion, 1);
  assert.ok(!JSON.stringify(receipts).includes('pii-payload'), 'no payload in receipts');
  await auditor.close();
});

test('maxUpstreamBytes: over-budget response is rejected and the next call is refused before dispatch', async () => {
  const receipts = [];
  const auditor = createAuditor({ onReceipt: (r) => receipts.push(r), hmacKey: KEY });
  const dispatch = createRunDispatch({ auditor, quotas: { maxUpstreamBytes: 100 } });
  let upstream = 0;
  const small = async () => { upstream += 1; return 'x'.repeat(20); };
  const big = async () => { upstream += 1; return 'y'.repeat(500); };

  assert.equal(await dispatch.call('t.a', {}, small), 'x'.repeat(20));
  await assert.rejects(
    dispatch.call('t.a', {}, big),
    (e) => e instanceof QuotaError && e.code === QUOTA_CODES.UPSTREAM_BYTES,
  );
  assert.equal(upstream, 2);
  assert.equal(receipts[1].decision, 'allowed');
  assert.equal(receipts[1].status, 'error');
  assert.equal(receipts[1].errorCode, 'QUOTA_UPSTREAM_BYTES');

  await assert.rejects(
    dispatch.call('t.a', {}, small),
    (e) => e instanceof QuotaError && e.code === QUOTA_CODES.UPSTREAM_BYTES,
  );
  assert.equal(upstream, 2, 'budget already spent: no further upstream dispatch');
  assert.equal(receipts[2].decision, 'denied');
  assert.equal(receipts[2].status, 'error');
  assert.equal(receipts[2].errorCode, 'QUOTA_UPSTREAM_BYTES');
  assert.equal(dispatch.quotaStats().rejected.upstreamBytes, 2);
  await auditor.close();
});

test('maxInflight: rejects a concurrent call immediately instead of queueing, admits it after settle', async () => {
  const dispatch = createRunDispatch({ quotas: { maxInflight: 1 } });
  let upstream = 0;
  let release;
  const hold = new Promise((r) => { release = r; });
  const slow = async () => { upstream += 1; await hold; return 'done'; };

  const first = dispatch.call('t.slow', {}, slow);
  await assert.rejects(
    dispatch.call('t.slow', {}, slow),
    (e) => e instanceof QuotaError && e.code === QUOTA_CODES.INFLIGHT && e.limit === 1,
  );
  assert.equal(upstream, 1, 'concurrent call was not dispatched');
  assert.equal(dispatch.quotaStats().rejected.inflight, 1);
  release();
  assert.equal(await first, 'done');
  assert.equal(await dispatch.call('t.slow', {}, async () => { upstream += 1; return 'again'; }), 'again');
  assert.equal(upstream, 2);
  assert.equal(dispatch.quotaStats().inflightPeak, 1);
});

test('subcallTimeoutMs: aborts only that sub-call, one terminal timeout receipt, nothing left hanging', async () => {
  const receipts = [];
  const auditor = createAuditor({ onReceipt: (r) => receipts.push(r), hmacKey: KEY });
  const runController = new AbortController();
  const dispatch = createRunDispatch({ auditor, quotas: { subcallTimeoutMs: 40 } });
  let seenSignal = null;
  let abortReason = null;
  const hanging = (_input, extraSignal) => {
    seenSignal = extraSignal;
    return new Promise((_resolve, reject) => {
      extraSignal.addEventListener('abort', () => {
        abortReason = extraSignal.reason;
        reject(new Error('transport aborted'));
      }, { once: true });
    });
  };

  const started = Date.now();
  await assert.rejects(
    dispatch.call('t.hang', {}, hanging, runController.signal),
    (e) => e instanceof SubcallTimeoutError
      && e.code === QUOTA_CODES.SUBCALL_TIMEOUT
      && /subcallTimeoutMs/.test(e.message)
      && e.cause?.message === 'transport aborted',
  );
  assert.ok(Date.now() - started < 5000, 'call settled promptly');
  assert.ok(seenSignal?.aborted, 'the per-call signal was aborted');
  assert.equal(abortReason?.name, 'SubcallTimeoutError');
  assert.equal(runController.signal.aborted, false, 'the run signal is untouched');

  assert.equal(receipts.length, 1, 'exactly one terminal receipt');
  assert.equal(receipts[0].decision, 'allowed');
  assert.equal(receipts[0].status, 'timeout');
  assert.equal(receipts[0].errorCode, 'SUBCALL_TIMEOUT');
  assert.equal(receipts[0].schemaVersion, 1);
  assert.equal(dispatch.quotaStats().rejected.timeouts, 1);

  // The slot was released on timeout: a later call still runs within the same run.
  assert.equal(await dispatch.call('t.ok', {}, async () => 'fine', runController.signal), 'fine');
  await auditor.close();
});

test('maxInflight stays enforced when a timed-out sub-call rejects late (slot released once)', async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const receipts = [];
  const auditor = createAuditor({ onReceipt: (r) => receipts.push(r), hmacKey: KEY });
  const dispatch = createRunDispatch({ auditor, quotas: { maxInflight: 2, subcallTimeoutMs: 200 } });
  const hangUntilAbort = (_inp, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('transport aborted')), { once: true });
  });
  const never = () => new Promise(() => {});
  // t.a starts now (times out at ~200ms). t.c starts at ~150ms and ignores abort, so it
  // stays in flight until its own timeout at ~350ms and overlaps t.a's late rejection.
  const timedOut = dispatch.call('t.a', {}, hangUntilAbort);
  timedOut.catch(() => {});
  await sleep(150);
  const slow = dispatch.call('t.c', {}, never);
  slow.catch(() => {});
  await sleep(70); // ~220ms: t.a timed out and its rejection microtask drained; t.c still live
  const second = dispatch.call('t.d', {}, never);
  second.catch(() => {});
  await assert.rejects(
    dispatch.call('t.e', {}, async () => 'e'),
    (e) => e instanceof QuotaError && e.code === QUOTA_CODES.INFLIGHT,
  );
  assert.equal(dispatch.quotaStats().inflightPeak, 2);
  await auditor.close();
  assert.equal(receipts.length, 4, 'a (timeout), c (aborted at close), e (denied), d (aborted at close)');
});

test('a late QUOTA_UPSTREAM_BYTES rejection after timeout does not mutate the settled quota snapshot', async () => {
  const receipts = [];
  const auditor = createAuditor({ onReceipt: (r) => receipts.push(r), hmacKey: KEY });
  const dispatch = createRunDispatch({ auditor, quotas: { maxUpstreamBytes: 10, subcallTimeoutMs: 20 } });
  const lateRejection = () => new Promise((_resolve, reject) => {
    setTimeout(() => reject(new QuotaError(QUOTA_CODES.UPSTREAM_BYTES, 'stream budget passed')), 60);
  });
  await assert.rejects(
    dispatch.call('t.late', {}, lateRejection),
    (e) => e instanceof SubcallTimeoutError
      && e.code === QUOTA_CODES.SUBCALL_TIMEOUT
      && e.cause?.message === 'stream budget passed',
  );
  const snap = dispatch.quotaStats();
  assert.equal(snap.rejected.upstreamBytes, 0, 'no post-settle rejection counted');
  assert.equal(snap.used.upstreamBytes, 0, 'no post-settle bytes charged');
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].status, 'timeout');
  assert.equal(receipts[0].errorCode, 'SUBCALL_TIMEOUT');
  await auditor.close();
});

test('lib config: enforced end-to-end, additive envelope quota field, absent when off', async () => {
  await withCountFile(async (_dir, calls) => {
    const program = 'await tools.mcp.cm.write_item({ id: 1 }); await tools.mcp.cm.write_item({ id: 2 }); await tools.mcp.cm.write_item({ id: 3 }); return "done";';
    const { envelope } = await runProgram({
      code: program,
      config: { mcpServers: SERVERS, maxToolCalls: 2, allowDestructive: true },
    });
    assert.equal(calls().length, 2, 'third call never reached upstream');
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, 'QUOTA_TOOL_CALLS');
    assert.equal(envelope.quota.limits.maxToolCalls, 2);
    assert.equal(envelope.quota.used.toolCalls, 2);
    assert.equal(envelope.quota.rejected.toolCalls, 1);

    writeFileSync(process.env.CACHE_MOCK_COUNT_FILE, '');
    const { envelope: plain } = await runProgram({
      code: program,
      config: { mcpServers: SERVERS, allowDestructive: true },
    });
    assert.equal(plain.ok, true);
    assert.equal(calls().length, 3);
    assert.equal(Object.hasOwn(plain, 'quota'), false, 'no quota field when quotas are off');
  });
});

test('serve-mcp: run_code arguments cannot configure quotas; host-configured limits apply', async () => {
  await withCountFile(async (dir) => {
    const bridge = createMcpBridge(SERVERS);
    const registry = createRegistry({ mcpBridge: bridge });
    const program = 'await tools.mcp.cm.write_item({ id: 1 }); await tools.mcp.cm.write_item({ id: 2 }); return "ok";';
    const runCode = (dispatcher, id, args) => dispatcher.handleMessage({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        name: 'run_code',
        arguments: args,
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} },
      },
    });
    try {
      const off = createDispatcher({ version: '1.10.0-test', registry, mcpBridge: bridge, outDir: dir, allowDestructive: true, stderrWrite: () => {} });
      const resOff = await runCode(off, 1, { code: program, maxToolCalls: 1 });
      const envOff = JSON.parse(resOff.result.content[0].text);
      assert.equal(envOff.ok, true, 'run_code arg maxToolCalls is ignored');
      assert.equal(Object.hasOwn(envOff, 'quota'), false);

      const on = createDispatcher({
        version: '1.10.0-test', registry, mcpBridge: bridge, outDir: dir, allowDestructive: true, quotas: { maxToolCalls: 1 }, stderrWrite: () => {},
      });
      const resOn = await runCode(on, 2, { code: program, maxToolCalls: 5 });
      const envOn = JSON.parse(resOn.result.content[0].text);
      assert.equal(envOn.ok, false);
      assert.equal(envOn.error.code, 'QUOTA_TOOL_CALLS');
      assert.equal(envOn.quota.limits.maxToolCalls, 1);
    } finally {
      await bridge.closeAll();
    }
  });
});

test('CLI: quota flags parse, appear in --help, and surface the additive envelope field with pure stdout', () => {
  const parsed = parseCliArgs([
    '-e', 'return 1',
    '--max-tool-calls', '3',
    '--max-upstream-bytes=1000',
    '--max-inflight', '2',
    '--subcall-timeout-ms=250',
  ], {});
  assert.equal(parsed.maxToolCalls, 3);
  assert.equal(parsed.maxUpstreamBytes, 1000);
  assert.equal(parsed.maxInflight, 2);
  assert.equal(parsed.subcallTimeoutMs, 250);
  assert.throws(() => parseCliArgs(['-e', 'return 1', '--max-tool-calls', '0'], {}), /positive integer/);
  assert.throws(() => parseCliArgs(['-e', 'return 1', '--subcall-timeout-ms=abc'], {}), /positive integer/);

  const help = spawnSync(process.execPath, [RUNNER, '--help-all'], { encoding: 'utf8', timeout: 15000 });
  const helpText = `${help.stdout}${help.stderr}`;
  for (const flag of ['--max-tool-calls', '--max-upstream-bytes', '--max-inflight', '--subcall-timeout-ms']) {
    assert.ok(helpText.includes(flag), `help mentions ${flag}`);
  }
  const hostFlags = ['--audit-log', '--audit-actor', '--max-tool-calls', '--max-upstream-bytes', '--max-inflight', '--subcall-timeout-ms'];
  const synopsisLines = helpText
    .split('\n')
    .filter((line) => /^ {2}mcp-code-mode (?:<program\.mjs>|--serve-mcp) \[/.test(line));
  assert.equal(synopsisLines.length, 2, 'expected program and serve-mcp synopsis lines');
  for (const line of synopsisLines) {
    for (const flag of hostFlags) {
      assert.ok(line.includes(flag), `synopsis line mentions ${flag}`);
    }
  }

  const run = spawnSync(process.execPath, [RUNNER, '-e', 'return 1', '--max-tool-calls', '5'], {
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, CODEMODE_QUIET: '1' },
  });
  assert.equal(run.status, 0);
  const envelope = JSON.parse(run.stdout);
  assert.equal(envelope.ok, true);
  assert.equal(envelope.quota.limits.maxToolCalls, 5);
  assert.deepEqual(envelope.quota.used, { toolCalls: 0, upstreamBytes: 0 });
});

test('subcallTimeoutMs fires in a plain process when the awaited sub-call has no other refs', () => {
  const auditUrl = pathToFileURL(resolve('src/audit.mjs')).href;
  const script = `
    import { createRunDispatch } from ${JSON.stringify(auditUrl)};
    const dispatch = createRunDispatch({ quotas: { subcallTimeoutMs: 60 } });
    const hang = (_input, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted ' + signal.reason?.name)), { once: true });
    });
    try {
      await dispatch.call('t.hang', {}, hang);
      console.log('RESOLVED');
    } catch (e) {
      console.log('REJECTED ' + e.code + ' | ' + e.message + ' | ' + e.cause?.message);
    }
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 15000 });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /REJECTED SUBCALL_TIMEOUT \| sub-call "t\.hang" exceeded subcallTimeoutMs \(60ms\) \| aborted SubcallTimeoutError/);
});

test('subcallTimeoutMs preserves SUBCALL_TIMEOUT code, actionable message, and original cause across tools.mcp, execTool, and execJson', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-subcall-timeout-'));
  const hangServer = join(dir, 'hang-mcp-server.mjs');
  writeFileSync(hangServer, `
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: '2026-07-28', capabilities: { tools: {} }, serverInfo: { name: 'hang-mock', version: '1.0.0' } },
        }) + '\\n');
      } else if (msg.method === 'tools/list') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: [{ name: 'hang', description: 'Never responds', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }] },
        }) + '\\n');
      }
      // tools/call intentionally never responds
    });
  `);

  const mcpServers = { slow: { command: process.execPath, args: [hangServer] } };
  const hangCmd = 'setTimeout(() => {}, 10000)';
  try {
    // 1) Caught inside program across tools.mcp, execTool, and execJson
    const program = `
      const out = {};
      for (const [label, fn] of [
        ['mcp', () => tools.mcp.slow.hang({})],
        ['execTool', () => execTool('slow.cli', process.execPath, ['-e', ${JSON.stringify(hangCmd)}])],
        ['execJson', () => execJson('slow.json', process.execPath, ['-e', ${JSON.stringify(hangCmd)}])],
      ]) {
        try {
          await fn();
          out[label] = { ok: true };
        } catch (e) {
          out[label] = {
            name: e.name,
            code: e.code,
            message: e.message,
            causeName: e.cause?.name ?? null,
            causeMessage: e.cause?.message ?? null,
          };
        }
      }
      return out;
    `;
    const { envelope } = await runProgram({
      code: program,
      config: { mcpServers, subcallTimeoutMs: 120, outDir: dir },
    });
    assert.equal(envelope.ok, true, JSON.stringify(envelope.error));
    for (const key of ['mcp', 'execTool', 'execJson']) {
      const entry = envelope.result[key];
      assert.equal(entry.code, 'SUBCALL_TIMEOUT', `${key} must propagate SUBCALL_TIMEOUT`);
      assert.match(entry.message, /exceeded subcallTimeoutMs \(120ms\)/, `${key} message must be actionable`);
      assert.equal(entry.causeName, 'ToolCallError', `${key} must preserve original transport cause`);
      assert.ok(entry.causeMessage && entry.causeMessage.length > 0, `${key} cause must keep original detail`);
    }
    assert.equal(envelope.quota.rejected.timeouts, 3);

    // 2) Uncaught timeout surfaces SUBCALL_TIMEOUT in envelope.error
    const { envelope: uncaught } = await runProgram({
      code: 'await tools.mcp.slow.hang({}); return "never";',
      config: { mcpServers, subcallTimeoutMs: 120, outDir: dir },
    });
    assert.equal(uncaught.ok, false);
    assert.equal(uncaught.error.code, 'SUBCALL_TIMEOUT');
    assert.match(uncaught.error.message, /exceeded subcallTimeoutMs \(120ms\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quota-rejected execTool, execJson, tools.mcp, and callTool calls do not inflate stats.toolCalls or turnsSaved', async () => {
  // 1. CLI --max-tool-calls 1 with two execTool calls -> stats.toolCalls === 1, turnsSaved === 0
  const cliExec = spawnSync(process.execPath, [
    RUNNER,
    '--max-tool-calls', '1',
    '-e', `
      const first = await execTool('node.ok', process.execPath, ['-e', 'process.stdout.write("ok")']);
      let rejectedCode = null;
      try {
        await execTool('node.blocked', process.execPath, ['-e', 'process.stdout.write("no")']);
      } catch (e) {
        rejectedCode = e.code;
      }
      return { first, rejectedCode };
    `,
  ], {
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, CODEMODE_QUIET: '1' },
  });
  assert.equal(cliExec.status, 0, cliExec.stderr);
  const cliEnv = JSON.parse(cliExec.stdout);
  assert.equal(cliEnv.ok, true);
  assert.equal(cliEnv.result.first, 'ok');
  assert.equal(cliEnv.result.rejectedCode, 'QUOTA_TOOL_CALLS');
  assert.equal(cliEnv.quota.used.toolCalls, 1);
  assert.equal(cliEnv.quota.rejected.toolCalls, 1);
  assert.equal(cliEnv.stats.toolCalls, 1, 'quota-rejected execTool must not inflate stats.toolCalls');
  assert.equal(cliEnv.stats.turnsSaved, 0, 'quota-rejected execTool must not inflate stats.turnsSaved');

  // 2. maxInflight: 1 with two concurrent execJson calls -> only admitted call counted
  const { envelope: inflightEnv } = await runProgram({
    code: `
      const slow = () => execJson('node.slow', process.execPath, ['-e', 'setTimeout(() => process.stdout.write(JSON.stringify({ ok: 1 })), 120)']);
      const [a, b] = await Promise.allSettled([slow(), slow()]);
      return {
        fulfilled: [a, b].filter((r) => r.status === 'fulfilled').length,
        rejectedCodes: [a, b].filter((r) => r.status === 'rejected').map((r) => r.reason?.code),
      };
    `,
    config: { maxInflight: 1 },
  });
  assert.equal(inflightEnv.ok, true, JSON.stringify(inflightEnv.error));
  assert.equal(inflightEnv.result.fulfilled, 1);
  assert.deepEqual(inflightEnv.result.rejectedCodes, ['QUOTA_INFLIGHT']);
  assert.equal(inflightEnv.quota.used.toolCalls, 1);
  assert.equal(inflightEnv.quota.rejected.inflight, 1);
  assert.equal(inflightEnv.stats.toolCalls, 1, 'inflight-rejected execJson must not inflate stats.toolCalls');
  assert.equal(inflightEnv.stats.turnsSaved, 0);

  // 3. tools.mcp.* and callTool() rejected by maxToolCalls: 1 -> stats.toolCalls stays aligned with quota.used.toolCalls
  await withCountFile(async () => {
    const { envelope: mcpEnv } = await runProgram({
      code: `
        await tools.mcp.cm.write_item({ id: 1 });
        let mcpRejected = null;
        let callToolRejected = null;
        try { await tools.mcp.cm.write_item({ id: 2 }); } catch (e) { mcpRejected = e.code; }
        try { await callTool('mcp.cm.write_item', { id: 3 }); } catch (e) { callToolRejected = e.code; }
        return { mcpRejected, callToolRejected };
      `,
      config: { mcpServers: SERVERS, maxToolCalls: 1, allowDestructive: true },
    });
    assert.equal(mcpEnv.ok, true, JSON.stringify(mcpEnv.error));
    assert.equal(mcpEnv.result.mcpRejected, 'QUOTA_TOOL_CALLS');
    assert.equal(mcpEnv.result.callToolRejected, 'QUOTA_TOOL_CALLS');
    assert.equal(mcpEnv.quota.used.toolCalls, 1);
    assert.equal(mcpEnv.quota.rejected.toolCalls, 2);
    assert.equal(mcpEnv.stats.toolCalls, 1, 'quota-rejected tools.mcp/callTool must not inflate stats.toolCalls');
    assert.equal(mcpEnv.stats.turnsSaved, 0);
  });
});
