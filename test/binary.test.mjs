import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const hasBun = spawnSync('bun', ['--version'], { encoding: 'utf8' }).status === 0;
const MOCK = resolve('test/fixtures/mock-mcp-server.mjs');
const PKG = JSON.parse(readFileSync('package.json', 'utf8'));

// Environment with no `node` on PATH: only system dirs.
function bareEnv() {
  const env = { ...process.env };
  env.PATH = process.platform === 'win32'
    ? `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32`
    : '/usr/bin:/bin';
  if (process.platform === 'win32') env.Path = env.PATH;
  return env;
}

let dir;
let bin;

test('binary: build standalone executable', { skip: !hasBun }, () => {
  dir = mkdtempSync(join(tmpdir(), 'mcm-bin-'));
  bin = join(dir, process.platform === 'win32' ? 'mcp-code-mode.exe' : 'mcp-code-mode');
  const res = spawnSync(process.execPath, ['scripts/build-binary.mjs', `--outfile=${bin}`], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.ok(existsSync(bin));
});

test('binary: --version prints package.json version without node in PATH', { skip: !hasBun }, () => {
  const res = spawnSync(bin, ['--version'], { encoding: 'utf8', env: bareEnv() });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), PKG.version);
});

test('binary: -e runs inline code and returns an envelope', { skip: !hasBun }, () => {
  const res = spawnSync(bin, ['-e', 'return 1 + 1'], { encoding: 'utf8', env: bareEnv() });
  assert.equal(res.status, 0, res.stderr);
  const env = JSON.parse(res.stdout);
  assert.equal(env.ok, true);
  assert.equal(env.result, 2);
  assert.ok(env.stats);
});

test('binary: --print-skill fails with a clear message, never a stack', { skip: !hasBun }, () => {
  const res = spawnSync(bin, ['--print-skill'], { encoding: 'utf8', env: bareEnv() });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /skills are only available in the npm package/);
  assert.doesNotMatch(res.stderr, /\n\s+at /);
});

test('binary: --doctor keeps working and notes skills are unavailable', { skip: !hasBun }, () => {
  const res = spawnSync(bin, ['--doctor', '--skills', 'warn'], { encoding: 'utf8', env: bareEnv() });
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.version, PKG.version);
  assert.match(report.skillsNote, /npm package/);
});

test('binary: --serve-mcp answers initialize, tools/list and run_code against the mock upstream', { skip: !hasBun }, async () => {
  const child = spawn(bin, ['--serve-mcp', '--mcp', `mock="${process.execPath}" "${MOCK}"`], {
    env: bareEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  let buf = '';
  const waiters = new Map();
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      waiters.get(msg.id)?.(msg);
    }
  });
  let dead = null;
  child.once('exit', (code) => { dead = new Error(`binary exited early (${code})`); for (const w of waiters.values()) w({ error: dead }); });
  const call = (id, method, params = {}) => new Promise((res, rej) => {
    if (dead) return rej(dead);
    const t = setTimeout(() => rej(new Error(`timeout on ${method}`)), 20000);
    waiters.set(id, (m) => { clearTimeout(t); res(m); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  try {
    const init = await call(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    assert.equal(init.result.serverInfo.version, PKG.version);
    const listed = await call(2, 'tools/list');
    assert.ok(listed.result.tools.some((t) => t.name === 'run_code'));
    const ran = await call(3, 'tools/call', {
      name: 'run_code',
      arguments: { code: 'const r = await tools.mcp.mock.echo_item({ id: 7, tag: "a" }); return r;' },
    });
    assert.ok(!ran.error, JSON.stringify(ran.error));
    const envelope = JSON.parse(ran.result.content[0].text);
    assert.equal(envelope.ok, true);
    assert.deepEqual(envelope.result, { echoed: 7, tag: 'a' });
    assert.equal(envelope.stats, undefined);
    const ranVerbose = await call(4, 'tools/call', {
      name: 'run_code',
      arguments: { code: 'const r = await tools.mcp.mock.echo_item({ id: 8, tag: "b" }); return r;', verbose: true },
    });
    assert.ok(!ranVerbose.error, JSON.stringify(ranVerbose.error));
    const verboseEnvelope = JSON.parse(ranVerbose.result.content[0].text);
    assert.equal(verboseEnvelope.ok, true);
    assert.deepEqual(verboseEnvelope.result, { echoed: 8, tag: 'b' });
    assert.equal(verboseEnvelope.stats.toolCalls, 1);
  } finally {
    const exited = new Promise((r) => child.once('exit', r));
    child.kill();
    await exited;
  }
});

test('binary: cleanup', { skip: !hasBun }, () => {
  // Windows keeps the freshly compiled .exe locked for a moment after the server smoke,
  // so give the retry loop a real window instead of a token one. The removal still has to
  // succeed: if it does not, this test fails.
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
});
