import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import test from 'node:test';

const RUNNER = resolve('src/run.mjs');
const WARNING = /\[codemode\] no upstreams configured/;

// Minimal stdio client: initialize, read tools/list, collect stderr, close.
function launch(extraArgs = [], env = {}) {
  const child = spawn(process.execPath, [RUNNER, '--serve-mcp', ...extraArgs], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const pending = new Map();
  const stderrChunks = [];
  let nextId = 1;
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const entry = pending.get(msg.id);
    if (entry) { pending.delete(msg.id); entry.resolve(msg); }
  });
  child.stderr.on('data', (chunk) => stderrChunks.push(String(chunk)));
  child.on('close', (code) => {
    for (const entry of pending.values()) {
      entry.reject(new Error(`server exited (code ${code}): ${stderrChunks.join('')}`));
    }
    pending.clear();
  });
  function call(method, params, timeoutMs = 20000) {
    const id = nextId++;
    const promise = new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) rejectCall(new Error(`timeout waiting for response ${id}: ${stderrChunks.join('')}`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, {
        resolve: (msg) => { clearTimeout(timer); resolveCall(msg); },
        reject: (err) => { clearTimeout(timer); rejectCall(err); },
      });
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return promise;
  }
  return {
    call,
    stderr: () => stderrChunks.join(''),
    async close() {
      child.stdin.end();
      return new Promise((resolveClose) => child.on('close', resolveClose));
    },
  };
}

async function initialize(srv) {
  const res = await srv.call('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'gateway-signal-test', version: '0.0.0' },
  });
  assert.ok(res.result, 'initialize must answer with a result');
}

test('serve-mcp warns on stderr when it starts with zero upstreams (the PR #1769 preset shape)', async () => {
  const srv = launch(['--catalog-limit', '0']);
  try {
    await initialize(srv);
    const list = await srv.call('tools/list', {});
    assert.ok(Array.isArray(list.result?.tools), 'tools/list must still answer');
    assert.ok(list.result.tools.some((tool) => tool.name === 'run_code'), 'run_code must be exposed');
    // Wait for the stderr line to flush before asserting.
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !WARNING.test(srv.stderr())) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const stderr = srv.stderr();
    assert.match(stderr, WARNING, 'zero-upstream gateway must say so on stderr');
    assert.match(stderr, /--mcp-config <file>/, 'the warning must name the fix');
    assert.match(stderr, /examples\/upstreams\.example\.json/, 'the warning must point at the example file');
    assert.match(stderr, /--doctor/, 'the warning must point at --doctor');
  } finally {
    await srv.close();
  }
});

test('serve-mcp stays silent about upstreams when CODEMODE_QUIET=1', async () => {
  const srv = launch(['--catalog-limit', '0'], { CODEMODE_QUIET: '1' });
  try {
    await initialize(srv);
    await srv.call('tools/list', {});
    await new Promise((r) => setTimeout(r, 200));
    assert.doesNotMatch(srv.stderr(), WARNING);
  } finally {
    await srv.close();
  }
});

test('serve-mcp warns when CODEMODE_PLUGINS=none leaves zero real plugins', async () => {
  const srv = launch(['--catalog-limit', '0'], { CODEMODE_PLUGINS: 'none' });
  try {
    await initialize(srv);
    await srv.call('tools/list', {});
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !WARNING.test(srv.stderr())) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.match(srv.stderr(), WARNING, 'CODEMODE_PLUGINS=none registers no plugin, so the gateway must warn');
  } finally {
    await srv.close();
  }
});

test('serve-mcp warns when --mcp-config points at a file with no servers', async () => {
  const emptyConfig = join(mkdtempSync(join(tmpdir(), 'codemode-empty-upstreams-')), 'upstreams.json');
  writeFileSync(emptyConfig, JSON.stringify({ mcpServers: {} }));
  const srv = launch(['--catalog-limit', '0', '--mcp-config', emptyConfig]);
  try {
    await initialize(srv);
    await srv.call('tools/list', {});
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !WARNING.test(srv.stderr())) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.match(srv.stderr(), WARNING, 'an empty upstreams file leaves tools.* empty and must warn');
  } finally {
    await srv.close();
  }
});

test('serve-mcp does not warn when an upstream source is configured (--plugins gh)', async () => {
  const srv = launch(['--catalog-limit', '0', '--plugins', 'gh']);
  try {
    await initialize(srv);
    await srv.call('tools/list', {});
    await new Promise((r) => setTimeout(r, 200));
    assert.doesNotMatch(srv.stderr(), WARNING);
  } finally {
    await srv.close();
  }
});
