// Escalón 0 (v2.34.0): zero-dependency ARIA/Playwright projector and its inviolable
// contracts (Anexo B):
//   1. Inside run_code, tools.mcp.* returns the RAW payload; projection happens only
//      at the LLM-facing boundary (or via explicit projectResponse / project: false).
//   2. Redaction runs BEFORE the spill write and BEFORE projection.
//   3. --cache stores the raw redacted payload, never the projected view.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { isAriaSnapshot, projectAriaSnapshot, projectPayload } from '../src/project.mjs';
import { runProgram } from '../src/lib.mjs';
import { ARIA_SECRET, ARIA_SNAPSHOT } from './fixtures/aria-snapshot.mjs';

const RUNNER = resolve('src/run.mjs');
const FIXTURE = resolve('test/fixtures/aria-mock-mcp-server.mjs');

function tempDir(prefix = 'cmc-r14-aria-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeMcpConfig(dir, extraEnv = {}) {
  const cfgPath = join(dir, 'mcp.json');
  writeFileSync(cfgPath, JSON.stringify({
    mcpServers: {
      browser: {
        command: process.execPath,
        args: [FIXTURE],
        ...(Object.keys(extraEnv).length > 0 ? { env: extraEnv } : {}),
      },
    },
  }), 'utf8');
  return cfgPath;
}

function runCli(args) {
  const res = spawnSync(process.execPath, [RUNNER, ...args], {
    cwd: resolve('.'),
    encoding: 'utf8',
    env: { ...process.env },
  });
  let envelope = null;
  try {
    envelope = JSON.parse(res.stdout.trim());
  } catch {
    envelope = null;
  }
  return { code: res.status, stdout: res.stdout, stderr: res.stderr, envelope };
}

test('projector: folds static branches and keeps role/name/ref/states/errors', () => {
  const res = projectAriaSnapshot(ARIA_SNAPSHOT);
  assert.equal(res.changed, true);
  const out = res.text;
  // Interactive nodes keep role, name, ref and states.
  assert.ok(out.includes('- button "Deploy new" [ref=e11] [expanded=false]'));
  assert.ok(out.includes('- button "Cancel" [ref=e12] [disabled]'));
  assert.ok(out.includes('- link "Home" [ref=e2]'));
  // Ancestors of kept nodes stay to preserve the tree shape.
  assert.ok(out.includes('- navigation "Primary":'));
  assert.ok(out.includes('- main:'));
  // Error nodes are kept.
  assert.ok(out.includes('- alert [ref=e20]:'));
  assert.match(out, /Error: deployment failed for billing-worker/);
  // Static branches are folded with an explicit marker.
  assert.ok(out.includes('… (3 static nodes folded)'), 'banner branch folded');
  assert.ok(out.includes('… (7 static nodes folded)'), 'static table branch folded');
  assert.ok(out.includes('… (1 static node folded)'), 'single static child folded');
  assert.ok(out.includes('… (2 static nodes folded)'), 'contentinfo branch folded');
  assert.ok(!out.includes('All rights reserved'));
  assert.ok(!out.includes('Dashboard — Example'));
  assert.equal(res.stats.foldedNodes, 14);
  assert.ok(res.stats.outputChars < res.stats.inputChars);
});

test('projector: is idempotent and does not misfire on prose or markdown', () => {
  const once = projectAriaSnapshot(ARIA_SNAPSHOT).text;
  const twice = projectAriaSnapshot(once);
  assert.equal(twice.changed, false);
  assert.equal(twice.text, once);
  assert.equal(twice.stats.foldedNodes, 0);

  assert.equal(isAriaSnapshot(ARIA_SNAPSHOT), true);
  assert.equal(isAriaSnapshot(once), true);
  assert.equal(isAriaSnapshot('# Notes\n- item one\n- item two\n'), false);
  assert.equal(isAriaSnapshot('plain text with two\n- lines of prose'), false);

  const payload = projectPayload({ ok: true, snapshot: ARIA_SNAPSHOT, meta: { page: 1 } });
  assert.equal(payload.changed, true);
  assert.equal(payload.kind, 'aria');
  assert.equal(payload.value.ok, true);
  assert.ok(payload.value.snapshot.includes('static nodes folded'));
  assert.equal(payload.value.meta.page, 1);
});

test('projector: projects every occurrence of a shared object (no raw branch on reuse)', () => {
  const shared = { snapshot: ARIA_SNAPSHOT, meta: { page: 2 } };
  const result = projectPayload({ a: shared, b: shared });
  assert.equal(result.changed, true);
  assert.equal(result.kind, 'aria');
  for (const branch of [result.value.a, result.value.b]) {
    assert.ok(branch.snapshot.includes('static nodes folded'), 'branch got the projected snapshot');
    assert.ok(!branch.snapshot.includes('All rights reserved'), 'no raw snapshot escapes through a reused object');
    assert.equal(branch.meta.page, 2);
  }
});

test('contract: run_code sees the raw payload, the LLM envelope gets the projected view, and the spill keeps the raw redacted payload', () => {
  const dir = tempDir();
  try {
    const cfgPath = writeMcpConfig(dir);
    // 1) Inside the program, tools.mcp.browser.snapshot() returns the RAW payload.
    const probe = runCli([
      '--mcp-config', cfgPath,
      '-e', 'const raw = await tools.mcp.browser.snapshot({}); return { len: raw.length, hasStatic: raw.includes("All rights reserved"), hasFold: raw.includes("static nodes folded") };',
    ]);
    assert.equal(probe.code, 0, probe.stderr);
    assert.equal(probe.envelope.ok, true);
    assert.deepEqual(probe.envelope.result, {
      len: ARIA_SNAPSHOT.length,
      hasStatic: true,
      hasFold: false,
    });

    // 2) Returning the snapshot puts the projected view in the LLM envelope.
    const spilled = runCli([
      '--mcp-config', cfgPath,
      '--spill-dir', dir,
      '-e', 'return await tools.mcp.browser.snapshot({});',
    ]);
    assert.equal(spilled.code, 0, spilled.stderr);
    const envelope = spilled.envelope;
    assert.equal(envelope.ok, true);
    assert.equal(typeof envelope.result, 'string');
    assert.ok(envelope.result.includes('static nodes folded'), 'LLM view is projected');
    assert.ok(envelope.result.includes('[ref=e11]'), 'interactive refs survive projection');
    assert.ok(!envelope.result.includes('All rights reserved'), 'static paragraph dropped from the view');
    assert.ok(!envelope.result.includes(ARIA_SECRET), 'secret never reaches the envelope');
    assert.ok(envelope.result.includes('[redacted]'), 'secret was redacted before projection');
    assert.deepEqual(
      { kind: envelope.projection.kind, foldedNodes: envelope.projection.foldedNodes, redacted: envelope.projection.afterChars < envelope.projection.beforeChars },
      { kind: 'aria', foldedNodes: 14, redacted: true },
    );
    assert.ok(envelope.spill?.path, 'projected view always keeps the raw payload on disk');
    const raw = readFileSync(envelope.spill.path, 'utf8');
    assert.ok(!raw.includes(ARIA_SECRET), 'spill has no unredacted secret');
    const spilledEnvelope = JSON.parse(raw);
    assert.equal(typeof spilledEnvelope.result, 'string');
    assert.ok(spilledEnvelope.result.includes('[redacted]'));
    assert.ok(spilledEnvelope.result.includes('All rights reserved'), 'spill holds the raw unprojected snapshot');
    assert.ok(!spilledEnvelope.result.includes('static nodes folded'), 'spill is never projected');
    assert.equal(spilledEnvelope.projection, undefined, 'spill envelope carries no projection block');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('contract: run_code project:false returns the raw redacted view, and invalid project is rejected', async () => {
  const dir = tempDir();
  const cfgPath = writeMcpConfig(dir);
  const child = spawn(process.execPath, [RUNNER, '--serve-mcp', '--mcp-config', cfgPath], {
    cwd: resolve('.'),
    env: { ...process.env, CODEMODE_OUT_DIR: dir },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const pending = new Map();
  let nextId = 1;
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve: done } = pending.get(msg.id);
      pending.delete(msg.id);
      done(msg);
    }
  });
  const call = (method, params) => new Promise((done) => {
    const id = nextId++;
    pending.set(id, { resolve: done });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const runCode = async (args) => {
    const res = await call('tools/call', { name: 'run_code', arguments: args });
    assert.equal(res.error, undefined, JSON.stringify(res.error ?? {}));
    return JSON.parse(res.result.content[0].text);
  };
  try {
    await call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    const rawEnvelope = await runCode({
      code: 'return await tools.mcp.browser.snapshot({});',
      compact: false,
      project: false,
    });
    assert.equal(rawEnvelope.ok, true);
    assert.equal(rawEnvelope.projection, undefined, 'project:false never projects');
    assert.ok(rawEnvelope.result.includes('All rights reserved'), 'raw view keeps the static branch');
    assert.ok(!rawEnvelope.result.includes('static nodes folded'));
    assert.ok(!rawEnvelope.result.includes(ARIA_SECRET), 'raw view is still redacted');
    assert.ok(rawEnvelope.result.includes('[redacted]'));

    const projectedEnvelope = await runCode({
      code: 'return await tools.mcp.browser.snapshot({});',
      compact: false,
    });
    assert.equal(projectedEnvelope.ok, true);
    assert.equal(projectedEnvelope.projection.kind, 'aria');
    assert.ok(projectedEnvelope.result.includes('static nodes folded'));
    assert.ok(!projectedEnvelope.result.includes('All rights reserved'));
    assert.ok(projectedEnvelope.spill?.path, 'projected run keeps the raw redacted payload spilled');

    const invalid = await call('tools/call', { name: 'run_code', arguments: { code: 'return 1;', project: 'yes' } });
    assert.match(invalid.result.content[0].text, /project must be a boolean/);
  } finally {
    child.kill('SIGTERM');
    await new Promise((done) => child.once('close', done));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('contract: --cache never persists a secret-bearing payload and never serves a redacted view', async () => {
  const dir = tempDir();
  const counter = join(dir, 'calls.log');
  const cacheDir = join(dir, 'cache');
  const spillDir = join(dir, 'spills');
  try {
    const config = {
      mcpServers: {
        browser: {
          command: process.execPath,
          args: [FIXTURE],
          env: { ARIA_MOCK_COUNT_FILE: counter },
        },
      },
      cacheDir,
      spillDir,
      // Projection on: the cache contract must still hold the raw (redacted) payload.
      project: true,
    };
    const program = 'return await tools.mcp.browser.read_item({ id: 1 });';
    const first = await runProgram({ code: program, config });
    assert.equal(first.envelope.ok, true);
    const second = await runProgram({ code: program, config });
    assert.equal(second.envelope.ok, true);
    // A cold cache and a warm cache must show the program the SAME value. This payload carries
    // a secret, so the cached copy is redacted and cannot reproduce the raw upstream value the
    // miss returned: the second run therefore refetches instead of serving the redacted entry.
    // The fixture's per-call `# seq N` line is the only legitimate difference.
    const stripSeq = (text) => String(text).replace(/# seq \d+/g, '# seq N');
    assert.equal(stripSeq(second.envelope.result), stripSeq(first.envelope.result));
    const calls = readFileSync(counter, 'utf8').split('\n').filter(Boolean);
    assert.equal(calls.filter((c) => c === 'read_item').length, 2);

    // Redaction changes this payload, so nothing is persisted: the disk cache never holds a
    // secret, and a warm cache can never hand the program a redacted stand-in for the raw
    // upstream value (which is why the second run refetched above).
    for (const file of existsSync(cacheDir) ? readdirSync(cacheDir) : []) {
      const text = readFileSync(join(cacheDir, file), 'utf8');
      assert.ok(!text.includes(ARIA_SECRET), 'no secret may ever reach the disk cache');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('projectPayload: circular references resolve to the projected copy, never the raw snapshot', () => {
  const x = { snapshot: ARIA_SNAPSHOT };
  x.self = x;
  const res = projectPayload(x);
  assert.equal(res.changed, true);
  assert.match(res.value.snapshot, /static nodes folded/);
  assert.match(res.value.self.snapshot, /static nodes folded/);
  assert.ok(!String(res.value.self.snapshot).includes('All rights reserved'));
  assert.equal(res.value.self.self, res.value.self, 'the cycle points at the projected copy');
});
