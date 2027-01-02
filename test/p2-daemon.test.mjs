import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  capOutput,
  encodeStreamPayload,
  trimUtf8Tail,
  resolveDaemonPaths,
  readDaemonToken,
  removeDaemonFiles,
  createDaemonServer,
  daemonRequest,
  writeDaemonToken,
  DAEMON_MAX_OUTPUT_BYTES,
  DAEMON_MAX_REQUEST_BYTES,
  DAEMON_MAX_ENV_BYTES,
  DAEMON_CONNECTION_TIMEOUT_MS,
  DAEMON_PROTOCOL_VERSION,
} from '../src/daemon.mjs';
import { CLI_VALUE_TAKING_FLAGS, CLI_OPTIONAL_VALUE_FLAGS } from '../src/cli-flags.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CLI = path.join(ROOT, 'src', 'cli.mjs');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-'));
const sockets = [];

after(() => {
  for (const sock of sockets) {
    try { stopDaemon(sock); } catch { /* best effort */ }
  }
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort */ }
});

function cli(args, options = {}) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, MCP_CODE_MODE_PLUGIN_DIRS: '', CODEMODE_PLUGIN_DIR: '', ...(options.env ?? {}) },
    cwd: options.cwd ?? ROOT,
    timeout: options.timeout ?? 30000,
    input: options.input,
  });
  return { code: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function cliRaw(args, options = {}) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, MCP_CODE_MODE_PLUGIN_DIRS: '', CODEMODE_PLUGIN_DIR: '', ...(options.env ?? {}) },
    cwd: options.cwd ?? ROOT,
    timeout: options.timeout ?? 30000,
  });
  return {
    code: res.status,
    stdout: Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.alloc(0),
    stderr: Buffer.isBuffer(res.stderr) ? res.stderr : Buffer.alloc(0),
  };
}

let sockSeq = 0;
function freshSocket(_name) {
  sockSeq += 1;
  const dir = fs.mkdtempSync(path.join(scratch, `${sockSeq.toString(36)}-`));
  const sock = path.join(dir, 'd.sock');
  if (process.platform !== 'win32') {
    assert.ok(Buffer.byteLength(sock, 'utf8') <= 103, `POSIX socket path exceeds 103 bytes: ${sock}`);
  }
  sockets.push(sock);
  return sock;
}

function startDaemon(sock, idleMs = 60000) {
  return cli(['daemon', 'start', '--daemon-socket', sock, '--daemon-idle-ms', String(idleMs)]);
}

function stopDaemon(sock) {
  return cli(['daemon', 'stop', '--daemon-socket', sock], { timeout: 10000 });
}

function statusDaemon(sock) {
  return cli(['daemon', 'status', '--daemon-socket', sock], { timeout: 10000 });
}

function rawRequest(sock, payload) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(resolveDaemonPaths({ socketPath: sock, env: {} }).socket);
    let buf = '';
    socket.setEncoding('utf8');
    socket.setTimeout(5000, () => { socket.destroy(); reject(new Error('raw request timed out')); });
    socket.on('connect', () => socket.write(`${JSON.stringify(payload)}\n`));
    socket.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      socket.destroy();
      resolve(JSON.parse(buf.slice(0, nl)));
    });
    socket.on('error', reject);
  });
}

function sampleSource(name) {
  const file = path.join(scratch, name);
  fs.writeFileSync(file, 'export function a(x) {\n  if (x) { return 1; }\n  return 0;\n}\n', 'utf8');
  return file;
}

test('daemon start, status and stop round trip', () => {
  const sock = freshSocket('roundtrip');
  const started = startDaemon(sock);
  assert.equal(started.code, 0, started.stderr);
  assert.match(started.stdout, /daemon listening on /);

  const status = statusDaemon(sock);
  assert.equal(status.code, 0, status.stderr);
  const info = JSON.parse(status.stdout);
  assert.equal(info.ok, true);
  assert.equal(info.socket, resolveDaemonPaths({ socketPath: sock, env: {} }).socket);
  assert.equal(info.idleMs, 60000);
  assert.equal(typeof info.pid, 'number');
  assert.equal(info.jobs, 0);

  const paths = resolveDaemonPaths({ socketPath: sock, env: {} });
  if (process.platform !== 'win32') {
    const dirMode = fs.statSync(path.dirname(sock)).mode & 0o777;
    assert.equal(dirMode, 0o700, 'socket directory must be 0700');
    assert.equal(fs.statSync(sock).mode & 0o777, 0o600, 'socket must be 0600');
    assert.equal(fs.statSync(paths.tokenFile).mode & 0o777, 0o600, 'token must be 0600');
  }

  const stopped = stopDaemon(sock);
  assert.equal(stopped.code, 0, stopped.stderr);
  if (process.platform !== 'win32') {
    assert.equal(fs.existsSync(sock), false, 'socket file must be removed on stop');
    assert.equal(fs.existsSync(paths.tokenFile), false, 'token file must be removed on stop');
  }

  const gone = statusDaemon(sock);
  assert.equal(gone.code, 1);
  assert.match(gone.stderr, /daemon is not running/);
  assert.equal(gone.stdout, '');
});

test('status --json when nothing is running exits 1 with a JSON envelope', () => {
  const sock = freshSocket('status-json');
  const res = cli(['daemon', 'status', '--json', '--daemon-socket', sock]);
  assert.equal(res.code, 1);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'DAEMON_NOT_RUNNING');
});

test('forwarded digest output is byte-identical to the direct run', () => {
  const sock = freshSocket('parity');
  assert.equal(startDaemon(sock).code, 0);
  const sample = sampleSource('parity-sample.mjs');
  const direct = cli(['digest', sample]);
  const forwarded = cli(['--daemon', '--daemon-socket', sock, 'digest', sample]);
  assert.equal(forwarded.code, direct.code);
  assert.equal(forwarded.stdout, direct.stdout);
  assert.equal(forwarded.stderr, direct.stderr);
  assert.notEqual(direct.stdout.length, 0);
});

test('forwarded usage errors keep the same exit code and stderr', () => {
  const sock = freshSocket('errors');
  assert.equal(startDaemon(sock).code, 0);
  const direct = cli(['digest']);
  const forwarded = cli(['--daemon', '--daemon-socket', sock, 'digest']);
  assert.equal(direct.code, 2);
  assert.equal(forwarded.code, 2);
  assert.equal(forwarded.stderr, direct.stderr);
  assert.equal(forwarded.stdout, '');
});

test('forwarded inline program output and exit code match the direct run', () => {
  const sock = freshSocket('inline-parity');
  assert.equal(startDaemon(sock).code, 0);
  const direct = cli(['-e', 'return args.a + args.b;', '{"a":2,"b":3}', '--compact'], { env: { CODEMODE_QUIET: '1' } });
  const forwarded = cli(['--daemon', '--daemon-socket', sock, '-e', 'return args.a + args.b;', '{"a":2,"b":3}', '--compact'], { env: { CODEMODE_QUIET: '1' } });
  assert.equal(direct.code, 0, direct.stderr);
  assert.equal(forwarded.code, direct.code);
  assert.equal(forwarded.stdout, direct.stdout);
  assert.equal(forwarded.stderr, direct.stderr);
});

test('a request with a bad token is rejected and runs nothing', () => {
  const sock = freshSocket('token');
  assert.equal(startDaemon(sock).code, 0);
  return rawRequest(sock, {
    v: 1,
    token: 'not-the-token',
    method: 'run',
    argv: ['digest', sampleSource('token-sample.mjs')],
    cwd: ROOT,
    env: process.env,
  }).then((response) => {
    assert.equal(response.ok, false);
    assert.equal(response.code, 'DAEMON_UNAUTHORIZED');
    const status = JSON.parse(statusDaemon(sock).stdout);
    assert.equal(status.jobs, 0, 'no job may run for an unauthorized request');
  });
});

test('a second daemon start is refused with exit 2', () => {
  const sock = freshSocket('double');
  assert.equal(startDaemon(sock).code, 0);
  const second = startDaemon(sock);
  assert.equal(second.code, 2);
  assert.match(second.stderr, /already running/);
});

test('a stale socket left by a killed daemon is recovered on start', () => {
  if (process.platform === 'win32') return undefined;
  const sock = freshSocket('stale');
  assert.equal(startDaemon(sock).code, 0);
  const pid = JSON.parse(statusDaemon(sock).stdout).pid;
  process.kill(pid, 'SIGKILL');
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch { break; }
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},20)']);
  }
  assert.equal(fs.existsSync(sock), true, 'a killed daemon leaves its socket path behind');
  const restarted = startDaemon(sock);
  assert.equal(restarted.code, 0, restarted.stderr);
  assert.match(restarted.stdout, /daemon listening on /);
  const status = statusDaemon(sock);
  assert.equal(status.code, 0);
});

test('a non-socket file at the socket path is refused untouched', () => {
  if (process.platform === 'win32') return undefined;
  const sock = freshSocket('notsocket');
  fs.writeFileSync(sock, 'this is a file, not a socket', 'utf8');
  const res = startDaemon(sock);
  assert.equal(res.code, 2);
  assert.match(res.stderr, /not a socket/);
  assert.equal(fs.readFileSync(sock, 'utf8'), 'this is a file, not a socket');
});

test('the daemon exits on idle and removes its socket', async () => {
  const sock = freshSocket('idle');
  assert.equal(startDaemon(sock, 300).code, 0);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const status = statusDaemon(sock);
  assert.equal(status.code, 1);
  assert.match(status.stderr, /daemon is not running/);
  if (process.platform !== 'win32') assert.equal(fs.existsSync(sock), false);
});

test('daemon client flags without a value are usage errors', () => {
  for (const args of [
    ['--daemon', '--daemon-idle-ms'],
    ['--daemon', '--daemon-idle-ms='],
    ['--daemon', '--daemon-socket'],
    ['--daemon', '--daemon-socket='],
  ]) {
    const res = cli(args);
    assert.equal(res.code, 2, args.join(' '));
    assert.equal(res.stdout, '', args.join(' '));
    assert.match(res.stderr, /requires a/, args.join(' '));
    assert.doesNotMatch(res.stderr, /daemon is not running/);
  }
});

test('--daemon without a running daemon exits 2 naming daemon start', () => {
  const sock = freshSocket('nod');
  const res = cli(['--daemon', '--daemon-socket', sock, 'digest', sampleSource('nod-sample.mjs')]);
  assert.equal(res.code, 2);
  assert.match(res.stderr, /daemon is not running/);
  assert.match(res.stderr, /daemon start/);
});

test('modes that must not run inside the daemon are rejected', () => {
  const sock = freshSocket('reject');
  assert.equal(startDaemon(sock).code, 0);
  for (const inner of [['init'], ['--serve-mcp'], ['daemon', 'status'], ['digest', sampleSource('reject-sample.mjs'), '--serve-mcp'], ['--http=1', 'digest', sampleSource('reject-sample2.mjs')]]) {
    const res = cli(['--daemon', '--daemon-socket', sock, ...inner]);
    assert.equal(res.code, 2, `expected exit 2 for ${inner.join(' ')}`);
    assert.match(res.stderr, /cannot forward/);
  }
});

test('a positional value equal to a forbidden word is still forwarded', () => {
  const sock = freshSocket('stray-value');
  assert.equal(startDaemon(sock).code, 0);
  fs.writeFileSync(path.join(scratch, 'init'), 'export const a = 1;\n', 'utf8');
  const res = cli(['--daemon', '--daemon-socket', sock, 'digest', 'init'], { cwd: scratch });
  assert.equal(res.code, 0, res.stderr);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.file, 'init');
});

test('a symlink at the token path makes daemon start and serve fail and leaves the target untouched', () => {
  if (process.platform === 'win32') return undefined;
  const sock = freshSocket('token-symlink');
  const paths = resolveDaemonPaths({ socketPath: sock, env: {} });
  const tokenLink = paths.tokenFile;
  const target = path.join(scratch, 'token-target.txt');
  fs.writeFileSync(target, 'untouched\n', 'utf8');
  fs.symlinkSync(target, tokenLink);

  const res = startDaemon(sock);
  assert.equal(res.code, 2);
  assert.match(res.stderr, /daemon did not start/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'untouched\n');
  assert.equal(fs.lstatSync(tokenLink).isSymbolicLink(), true, 'the pre-existing symlink must not be removed');
  assert.equal(fs.existsSync(sock), false, 'the half-created socket must be cleaned up');

  const serveRes = cli(['daemon', 'serve', '--daemon-socket', sock], { timeout: 5000 });
  assert.notEqual(serveRes.code, 0);
  assert.match(serveRes.stderr, /not a regular file/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'untouched\n');
  assert.equal(fs.lstatSync(tokenLink).isSymbolicLink(), true, 'daemon serve must preserve the symlink');
  assert.equal(fs.existsSync(sock), false, 'daemon serve must clean up the socket it created');
});

test('createDaemonServer closes its listener and leaves a non-file token path untouched', async () => {
  const sock = freshSocket('token-dir');
  const paths = resolveDaemonPaths({ socketPath: sock, env: {} });
  fs.mkdirSync(paths.tokenFile, { recursive: true });
  const server = createDaemonServer({
    socketPath: paths.socket,
    tokenFile: paths.tokenFile,
    idle: false,
    runJob: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
  });
  await assert.rejects(() => server.ready, /not a regular file/);
  assert.equal(fs.lstatSync(paths.tokenFile).isDirectory(), true, 'pre-existing token entry must be preserved');
  assert.equal(fs.existsSync(`${paths.tokenFile}.lock`), false, 'startup lock must be released on failure');
  if (!paths.isPipe) {
    assert.equal(fs.existsSync(paths.socket), false, 'created socket must be removed on failure');
  }
  assert.equal(server.server.listening, false, 'listener must be closed on token failure');
});

test('daemon serve on an endpoint already in use exits 2 and leaves the live token intact', () => {
  const sock = freshSocket('serve-busy');
  assert.equal(startDaemon(sock).code, 0);
  const res = cli(['daemon', 'serve', '--daemon-socket', sock], { timeout: 10000 });
  assert.equal(res.code, 2);
  assert.match(res.stderr, /daemon already running at /);
  const status = statusDaemon(sock);
  assert.equal(status.code, 0, status.stderr);
});

test('pipelined requests on one connection are rejected', async () => {
  const sock = freshSocket('pipeline');
  assert.equal(startDaemon(sock).code, 0);
  const paths = resolveDaemonPaths({ socketPath: sock, env: {} });
  const token = fs.readFileSync(paths.tokenFile, 'utf8').trim();
  const line = JSON.stringify({ v: 1, token, method: 'status' });
  const response = await new Promise((resolve, reject) => {
    const socket = net.connect(paths.socket);
    let buf = '';
    socket.setEncoding('utf8');
    socket.setTimeout(5000, () => { socket.destroy(); reject(new Error('pipelined request timed out')); });
    socket.on('connect', () => socket.write(`${line}\n${line}\n`));
    socket.on('data', (chunk) => { buf += chunk; });
    socket.on('error', () => { /* daemon closes the connection */ });
    socket.on('close', () => {
      try { resolve(JSON.parse(buf.split('\n')[0])); } catch (e) { reject(e); }
    });
  });
  assert.equal(response.ok, false);
  assert.equal(response.code, 'DAEMON_BAD_REQUEST');
  assert.match(response.error, /pipelined/);
});

test('two forwarded requests run one after the other and both succeed', async () => {
  const sock = freshSocket('queue');
  assert.equal(startDaemon(sock).code, 0);
  const sample = sampleSource('queue-sample.mjs');
  const direct = cli(['digest', sample]);
  const run = () => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, '--daemon', '--daemon-socket', sock, 'digest', sample], {
      cwd: ROOT,
      env: { ...process.env, MCP_CODE_MODE_PLUGIN_DIRS: '', CODEMODE_PLUGIN_DIR: '' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  const [a, b] = await Promise.all([run(), run()]);
  assert.equal(a.code, 0);
  assert.equal(b.code, 0);
  assert.equal(a.stdout, direct.stdout);
  assert.equal(b.stdout, direct.stdout);
});

test('two sequential forwarded runs produce identical output and leave no job running', () => {
  const sock = freshSocket('sequential');
  assert.equal(startDaemon(sock).code, 0);
  const sample = sampleSource('sequential-sample.mjs');
  const direct = cli(['digest', sample]);
  const first = cli(['--daemon', '--daemon-socket', sock, 'digest', sample]);
  const second = cli(['--daemon', '--daemon-socket', sock, 'digest', sample]);
  for (const run of [first, second]) {
    assert.equal(run.code, direct.code);
    assert.equal(run.stdout, direct.stdout);
    assert.equal(run.stderr, direct.stderr);
  }
  const status = JSON.parse(statusDaemon(sock).stdout);
  assert.equal(status.jobs, 2);
  assert.equal(status.queue, 0);
  assert.equal(status.running, false);
});

test('daemon help topic is reachable and the short help still fits', () => {
  const viaSubcommand = cli(['daemon', '--help']);
  assert.equal(viaSubcommand.code, 0);
  assert.match(viaSubcommand.stdout, /daemon start\|stop\|status/);
  const viaTopic = cli(['--help', 'daemon']);
  assert.equal(viaTopic.code, 0);
  assert.match(viaTopic.stdout, /daemon start\|stop\|status/);
  const shortHelp = cli(['--help']);
  assert.equal(shortHelp.code, 0);
  assert.ok(shortHelp.stdout.length <= 2400, `short help is ${shortHelp.stdout.length} chars`);
});

test('capOutput and trimUtf8Tail bound the output without splitting a character', () => {
  const big = capOutput('a'.repeat(DAEMON_MAX_OUTPUT_BYTES + 10));
  assert.equal(big.truncated, true);
  assert.equal(Buffer.byteLength(big.text, 'utf8'), DAEMON_MAX_OUTPUT_BYTES);

  const table = 'é'.repeat(Math.ceil(DAEMON_MAX_OUTPUT_BYTES / 2) + 5);
  const capped = capOutput(table);
  assert.equal(capped.truncated, true);
  assert.ok(Buffer.byteLength(capped.text, 'utf8') <= DAEMON_MAX_OUTPUT_BYTES);
  assert.equal(capped.text.includes('\uFFFD'), false, 'no replacement character may be emitted');
  assert.equal(trimUtf8Tail(Buffer.from('ab', 'utf8')), 2);
});

test('a request larger than the cap is rejected without running a job', async () => {
  const sock = freshSocket('bigrequest');
  assert.equal(startDaemon(sock).code, 0);
  const response = await rawRequest(sock, {
    v: 1,
    token: 'x'.repeat(64),
    method: 'run',
    argv: ['digest', sampleSource('big-sample.mjs')],
    cwd: ROOT,
    env: { PAD: 'y'.repeat(DAEMON_MAX_REQUEST_BYTES + 10) },
  });
  assert.equal(response.ok, false);
  assert.equal(response.code, 'DAEMON_BAD_REQUEST');
  const status = JSON.parse(statusDaemon(sock).stdout);
  assert.equal(status.jobs, 0);
});

test('a request whose env exceeds the cap is rejected without running a job', async () => {
  const sock = freshSocket('bigenv');
  assert.equal(startDaemon(sock).code, 0);
  const token = fs.readFileSync(resolveDaemonPaths({ socketPath: sock, env: {} }).tokenFile, 'utf8').trim();
  const response = await rawRequest(sock, {
    v: 1,
    token,
    method: 'run',
    argv: ['digest', sampleSource('bigenv-sample.mjs')],
    cwd: ROOT,
    env: { PAD: 'y'.repeat(DAEMON_MAX_ENV_BYTES + 10) },
  });
  assert.equal(response.ok, false);
  assert.equal(response.code, 'DAEMON_BAD_REQUEST');
  assert.match(response.error, /env exceeds/);
  const status = JSON.parse(statusDaemon(sock).stdout);
  assert.equal(status.jobs, 0);
});

test('a forwarded job that mutates env does not leak into the next forwarded job', () => {
  const sock = freshSocket('env-leak');
  assert.equal(startDaemon(sock).code, 0);
  const baseEnv = { CODEMODE_INPROCESS: '1', CM_TEST_ENV: 'base' };
  const first = cli(['--daemon', '--daemon-socket', sock, '-e', "process.env.CM_TEST_LEAK='leaked'; process.env.CM_TEST_ENV='mutated'; return 'ok';", '--compact'], { env: baseEnv });
  assert.equal(first.code, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).result, 'ok');
  const second = cli(['--daemon', '--daemon-socket', sock, '-e', "return { leak: process.env.CM_TEST_LEAK ?? null, value: process.env.CM_TEST_ENV ?? null };", '--compact'], { env: baseEnv });
  assert.equal(second.code, 0, second.stderr);
  assert.deepEqual(JSON.parse(second.stdout).result, { leak: null, value: 'base' });
});

test('a connection that never finishes a request is closed without running a job', async () => {
  assert.equal(DAEMON_CONNECTION_TIMEOUT_MS, 30000);
  const sock = freshSocket('stalled');
  const paths = resolveDaemonPaths({ socketPath: sock, env: {} });
  let jobsRun = 0;
  const server = createDaemonServer({
    socketPath: paths.socket,
    tokenFile: paths.tokenFile,
    connectionTimeoutMs: 350,
    idle: false,
    runJob: async () => {
      jobsRun += 1;
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    },
  });
  await server.ready;
  try {
    const closedAfterMs = await new Promise((resolve, reject) => {
      const socket = net.connect(paths.socket);
      const started = Date.now();
      socket.setTimeout(5000, () => { socket.destroy(); reject(new Error('daemon did not close a stalled connection within 5 s')); });
      socket.on('connect', () => socket.write('{"v":1'));
      socket.on('close', () => resolve(Date.now() - started));
      socket.on('error', () => { /* the daemon destroys the socket */ });
    });
    assert.ok(closedAfterMs >= 250, `closed too early: ${closedAfterMs}ms`);
    assert.ok(closedAfterMs < 3000, `closed too late: ${closedAfterMs}ms`);
    assert.equal(jobsRun, 0);
  } finally {
    await server.close();
  }
});

test('two daemons in the same directory use distinct token files and stop independently', () => {
  const dir = fs.mkdtempSync(path.join(scratch, 'two-same-dir-'));
  const sockA = path.join(dir, 'a.sock');
  const sockB = path.join(dir, 'b.sock');
  sockets.push(sockA, sockB);
  const pathsA = resolveDaemonPaths({ socketPath: sockA, env: {} });
  const pathsB = resolveDaemonPaths({ socketPath: sockB, env: {} });
  assert.notEqual(pathsA.tokenFile, pathsB.tokenFile, 'each endpoint must have its own token file');
  assert.match(path.basename(pathsA.tokenFile), /^daemon-[0-9a-f]{16}\.token$/);
  assert.match(path.basename(pathsB.tokenFile), /^daemon-[0-9a-f]{16}\.token$/);

  assert.equal(startDaemon(sockA).code, 0);
  assert.equal(startDaemon(sockB).code, 0);
  const tokenA = fs.readFileSync(pathsA.tokenFile, 'utf8').trim();
  const tokenB = fs.readFileSync(pathsB.tokenFile, 'utf8').trim();
  assert.notEqual(tokenA, tokenB);

  const sample = sampleSource('two-same-dir-sample.mjs');
  assert.equal(cli(['--daemon', '--daemon-socket', sockA, 'digest', sample]).code, 0);
  assert.equal(cli(['--daemon', '--daemon-socket', sockB, 'digest', sample]).code, 0);

  assert.equal(stopDaemon(sockA).code, 0);
  assert.equal(fs.existsSync(pathsA.tokenFile), false);
  assert.equal(fs.existsSync(pathsB.tokenFile), true, 'stopping A must not remove B token');
  assert.equal(statusDaemon(sockB).code, 0, 'stopping A must leave B running');
  assert.equal(cli(['--daemon', '--daemon-socket', sockB, 'digest', sample]).code, 0);
  assert.equal(stopDaemon(sockB).code, 0);
});

test('concurrent daemon start keeps the winner alive without unlinking its socket or token', async () => {
  const sock = freshSocket('concurrent-start');
  const paths = resolveDaemonPaths({ socketPath: sock, env: {} });
  const spawnStart = () => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'daemon', 'start', '--daemon-socket', sock, '--daemon-idle-ms', '60000'], { cwd: ROOT });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  const [a, b] = await Promise.all([spawnStart(), spawnStart()]);
  const codes = [a.code, b.code].sort((x, y) => x - y);
  assert.deepEqual(codes, [0, 2], `expected one winner (0) and one loser (2), got ${JSON.stringify([a, b])}`);
  const status = statusDaemon(sock);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(fs.existsSync(paths.tokenFile), true, 'winner token file must remain intact');
  if (!paths.isPipe) assert.equal(fs.existsSync(paths.socket), true, 'winner socket must remain intact');
  assert.equal(stopDaemon(sock).code, 0);
});

test('daemonRequest separates connectTimeoutMs from job timeoutMs and does not reset on partial data', async () => {
  const sock = freshSocket('split-timeouts');
  const paths = resolveDaemonPaths({ socketPath: sock, env: {} });
  const server = createDaemonServer({
    socketPath: paths.socket,
    tokenFile: paths.tokenFile,
    idle: false,
    runJob: async () => {
      await new Promise((r) => setTimeout(r, 380));
      return { exitCode: 0, stdout: 'slow-ok', stderr: '' };
    },
  });
  await server.ready;
  try {
    const res = await daemonRequest({
      socketPath: paths.socket,
      connectTimeoutMs: 120,
      timeoutMs: 2500,
      request: {
        v: DAEMON_PROTOCOL_VERSION,
        token: server.token,
        method: 'run',
        argv: ['digest', 'x.mjs'],
        cwd: ROOT,
        env: {},
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.stdout, 'slow-ok');
  } finally {
    await server.close();
  }

  // Verify jobTimer is NOT reset by trickle/empty data chunks.
  const trickleSock = freshSocket('trickle-timeout');
  const tricklePaths = resolveDaemonPaths({ socketPath: trickleSock, env: {} });
  const trickleServer = net.createServer((socket) => {
    const iv = setInterval(() => {
      if (!socket.destroyed) socket.write(' ');
    }, 60);
    socket.on('close', () => clearInterval(iv));
    socket.on('error', () => clearInterval(iv));
  });
  await new Promise((resolve) => trickleServer.listen(tricklePaths.socket, resolve));
  try {
    await assert.rejects(
      () => daemonRequest({
        socketPath: tricklePaths.socket,
        connectTimeoutMs: 500,
        timeoutMs: 220,
        request: { v: 1, token: 'x', method: 'status' },
      }),
      (err) => err && err.code === 'DAEMON_TIMEOUT',
    );
  } finally {
    await new Promise((resolve) => trickleServer.close(resolve));
    if (!tricklePaths.isPipe) try { fs.unlinkSync(tricklePaths.socket); } catch { /* ignore */ }
  }
});

test('daemon stop returns error when the daemon still answers after the shutdown deadline', async () => {
  const sock = freshSocket('stop-timeout');
  const paths = resolveDaemonPaths({ socketPath: sock, env: {} });
  const token = writeDaemonToken(paths.tokenFile);
  const stub = net.createServer((socket) => {
    let buf = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buf += chunk;
      if (!buf.includes('\n')) return;
      socket.write(`${JSON.stringify({ ok: true, shuttingDown: true })}\n`, () => socket.end());
    });
  });
  await new Promise((resolve) => stub.listen(paths.socket, resolve));
  try {
    const res = await new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, 'daemon', 'stop', '--daemon-socket', sock], {
        cwd: ROOT,
        env: { ...process.env, MCP_CODE_MODE_PLUGIN_DIRS: '', CODEMODE_PLUGIN_DIR: '' },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => { stdout += c; });
      child.stderr.on('data', (c) => { stderr += c; });
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(res.code, 1, `expected timeout exit 1, got ${res.code}: ${res.stdout} ${res.stderr}`);
    assert.match(res.stderr, /did not stop/);
    assert.doesNotMatch(res.stdout, /daemon stopped/);
    assert.equal(token.length > 0, true);
  } finally {
    await new Promise((resolve) => stub.close(resolve));
    if (!paths.isPipe) try { fs.unlinkSync(paths.socket); } catch { /* ignore */ }
    try { fs.unlinkSync(paths.tokenFile); } catch { /* ignore */ }
  }
});

test('--daemon-socket rejects empty, whitespace, missing, and option-like values in both paths', () => {
  for (const args of [
    ['daemon', 'stop', '--daemon-socket='],
    ['daemon', 'stop', '--daemon-socket', '   '],
    ['daemon', 'stop', '--daemon-socket'],
    ['daemon', 'stop', '--daemon-socket', '--json'],
    ['daemon', 'stop', '--daemon-socket=--json'],
    ['--daemon', '--daemon-socket', '   ', 'digest', 'x.mjs'],
    ['--daemon', '--daemon-socket', '--compact', 'digest', 'x.mjs'],
    ['--daemon', '--daemon-socket=--compact', 'digest', 'x.mjs'],
  ]) {
    const res = cli(args);
    assert.equal(res.code, 2, args.join(' '));
    assert.equal(res.stdout, '', args.join(' '));
    assert.match(res.stderr, /requires a/, args.join(' '));
  }
});

test('flag values matching --daemon or --http are not misclassified', () => {
  // Direct invocation with --grep '--daemon' must NOT trigger forwarding.
  const direct = cli(['wrap', '--grep', '--daemon', '--', process.execPath, '-e', "console.log('ok')"]);
  assert.equal(direct.code, 0, direct.stderr);
  assert.match(direct.stdout, /ok/);
  assert.doesNotMatch(direct.stderr, /daemon is not running/);

  // Forwarded invocation with --grep '--http' must NOT be rejected as --http.
  const sock = freshSocket('grep-http');
  assert.equal(startDaemon(sock).code, 0);
  const fwd = cli(['--daemon', '--daemon-socket', sock, 'wrap', '--grep', '--http', '--', process.execPath, '-e', "console.log('--http')"]);
  assert.equal(fwd.code, 0, fwd.stderr);
  assert.match(fwd.stdout, /--http/);

  // Also ensure --grep '--stdin' and --grep '--plugin-dir' are allowed end-to-end.
  const fwdStdin = cli(['--daemon', '--daemon-socket', sock, 'wrap', '--grep', '--stdin', '--', process.execPath, '-e', "console.log('--stdin')"]);
  assert.equal(fwdStdin.code, 0, fwdStdin.stderr);
  const fwdPlugin = cli(['--daemon', '--daemon-socket', sock, 'wrap', '--grep', '--plugin-dir', '--', process.execPath, '-e', "console.log('--plugin-dir')"]);
  assert.equal(fwdPlugin.code, 0, fwdPlugin.stderr);
  assert.match(fwdPlugin.stdout, /--plugin-dir/);
});

test('CLI_VALUE_TAKING_FLAGS covers every value-taking flag in parseCliArgs', () => {
  const runSrc = fs.readFileSync(path.join(ROOT, 'src', 'run.mjs'), 'utf8');
  const declared = new Set([...CLI_VALUE_TAKING_FLAGS, ...CLI_OPTIONAL_VALUE_FLAGS]);

  const fnStart = runSrc.indexOf('export function parseCliArgs(');
  const fnEnd = runSrc.indexOf('\nexport ', fnStart + 10);
  const body = runSrc.slice(fnStart, fnEnd === -1 ? runSrc.length : fnEnd);
  const lines = body.split(/\r?\n/);
  const missing = [];
  let branch = '';
  for (const line of lines) {
    const m = line.match(/^\s*(?:\}\s*else\s*)?if\s*\((.+)\)\s*\{/);
    if (m && /arg\s*===|arg\.startsWith/.test(m[1])) branch = m[1];
    if (line.includes('argv[++i]')) {
      const names = [...branch.matchAll(/arg === '(--?[A-Za-z0-9-]+)'/g)].map((x) => x[1]);
      for (const n of names) {
        if (!declared.has(n)) missing.push(n);
      }
    }
  }
  assert.deepEqual([...new Set(missing)].sort(), [], 'missing value-taking flags in CLI_VALUE_TAKING_FLAGS');
});

test('server rejects forbidden raw NDJSON requests before enqueueing without blocking later jobs', async () => {
  const sock = freshSocket('server-reject');
  assert.equal(startDaemon(sock).code, 0);
  const paths = resolveDaemonPaths({ socketPath: sock, env: {} });
  const token = fs.readFileSync(paths.tokenFile, 'utf8').trim();

  const bad = await rawRequest(sock, {
    v: 1,
    token,
    method: 'run',
    argv: ['--http', '--port', '0'],
    cwd: ROOT,
    env: {},
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'DAEMON_FORWARD_REJECTED');

  const badStdin = await rawRequest(sock, {
    v: 1,
    token,
    method: 'run',
    argv: ['-'],
    cwd: ROOT,
    env: {},
  });
  assert.equal(badStdin.ok, false);
  assert.equal(badStdin.code, 'DAEMON_FORWARD_REJECTED');

  const badPluginEnv = await rawRequest(sock, {
    v: 1,
    token,
    method: 'run',
    argv: ['digest', sampleSource('srv-reject-ok.mjs')],
    cwd: ROOT,
    env: { CODEMODE_PLUGIN_DIR: '/some/plugin' },
  });
  assert.equal(badPluginEnv.ok, false);
  assert.equal(badPluginEnv.code, 'DAEMON_FORWARD_REJECTED');

  const statusBefore = JSON.parse(statusDaemon(sock).stdout);
  assert.equal(statusBefore.jobs, 0, 'rejected requests must never run a job');

  const ok = await rawRequest(sock, {
    v: 1,
    token,
    method: 'run',
    argv: ['digest', sampleSource('srv-reject-after.mjs')],
    cwd: ROOT,
    env: {},
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.exitCode, 0);
});

test('stdin program modes and plugin dirs are rejected fail-closed with --daemon', () => {
  const sock = freshSocket('reject-stdin-plugin');
  assert.equal(startDaemon(sock).code, 0);
  const sample = sampleSource('reject-plugin-sample.mjs');
  for (const args of [
    ['--daemon', '--daemon-socket', sock, '-'],
    ['--daemon', '--daemon-socket', sock, '--stdin'],
    ['--daemon', '--daemon-socket', sock, '--plugin-dir', scratch, 'digest', sample],
    ['--daemon', '--daemon-socket', sock, `--plugin-dir=${scratch}`, 'digest', sample],
  ]) {
    const res = cli(args, { input: 'return 1;' });
    assert.equal(res.code, 2, args.join(' '));
    assert.match(res.stderr, /cannot forward/);
    assert.match(res.stderr, /without --daemon/);
  }
  const envPlugin = cli(['--daemon', '--daemon-socket', sock, 'digest', sample], { env: { CODEMODE_PLUGIN_DIR: scratch } });
  assert.equal(envPlugin.code, 2);
  assert.match(envPlugin.stderr, /CODEMODE_PLUGIN_DIR/);
  const envPluginPlural = cli(['--daemon', '--daemon-socket', sock, 'digest', sample], { env: { MCP_CODE_MODE_PLUGIN_DIRS: scratch } });
  assert.equal(envPluginPlural.code, 2);
  assert.match(envPluginPlural.stderr, /MCP_CODE_MODE_PLUGIN_DIRS/);
});

test('forwarded wrap preserves split multibyte UTF-8 and raw binary bytes losslessly', () => {
  const sock = freshSocket('binary-parity');
  assert.equal(startDaemon(sock).code, 0);

  // Split multibyte UTF-8 ('€' = 0xe2 0x82 0xac) written byte-by-byte across chunks.
  const utf8Script = "const b=Buffer.from([0xe2,0x82,0xac]); let i=0; const n=()=>{ if(i<b.length){ process.stdout.write(b.subarray(i,i+1)); i++; setImmediate(n); } }; n();";
  const directUtf8 = cliRaw(['wrap', '--redact=off', '--', process.execPath, '-e', utf8Script]);
  const fwdUtf8 = cliRaw(['--daemon', '--daemon-socket', sock, 'wrap', '--redact=off', '--', process.execPath, '-e', utf8Script]);
  assert.equal(directUtf8.code, 0);
  assert.equal(fwdUtf8.code, 0);
  assert.deepEqual(fwdUtf8.stdout, Buffer.from([0xe2, 0x82, 0xac]));
  assert.deepEqual(fwdUtf8.stdout, directUtf8.stdout);

  // Raw invalid UTF-8 bytes preserved byte-for-byte.
  const binScript = 'process.stdout.write(Buffer.from([0x00,0xff,0xfe,0x41]));';
  const directBin = cliRaw(['wrap', '--redact=off', '--', process.execPath, '-e', binScript]);
  const fwdBin = cliRaw(['--daemon', '--daemon-socket', sock, 'wrap', '--redact=off', '--', process.execPath, '-e', binScript]);
  assert.equal(directBin.code, 0);
  assert.equal(fwdBin.code, 0);
  assert.deepEqual(fwdBin.stdout, Buffer.from([0x00, 0xff, 0xfe, 0x41]));
  assert.deepEqual(fwdBin.stdout, directBin.stdout);

  // Valid U+FFFD round-trips cleanly as explicit 'utf8'.
  const replacement = Buffer.from('\uFFFD', 'utf8');
  const enc = encodeStreamPayload(replacement);
  assert.equal(enc.encoding, 'utf8');
  assert.equal(enc.data, '\uFFFD');
  // Invalid byte sequence uses explicit 'base64'.
  const badBytes = Buffer.from([0x00, 0xff, 0xfe, 0x41]);
  const encBad = encodeStreamPayload(badBytes);
  assert.equal(encBad.encoding, 'base64');
  assert.deepEqual(Buffer.from(encBad.data, 'base64'), badBytes);
});

test('daemon serve shutdown uses captured original process.exit even if replaced by a sentinel', async () => {
  const sock = freshSocket('captured-exit');
  const paths = resolveDaemonPaths({ socketPath: sock, env: {} });
  const childCode = `
    import { runCliMain } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src', 'run.mjs')).href)};
    process.argv = [process.execPath, ${JSON.stringify(CLI)}, 'daemon', 'serve', '--daemon-socket', ${JSON.stringify(sock)}, '--daemon-idle-ms', '60000'];
    await runCliMain();
    // Simulate a stuck job leaving a throwing sentinel on process.exit before shutdown fires.
    process.exit = () => { throw new Error('sentinel exit called'); };
    setTimeout(() => process.emit('SIGTERM'), 150);
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
    encoding: 'utf8',
    timeout: 10000,
    cwd: ROOT,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stderr, /sentinel exit called/);
  if (!paths.isPipe) assert.equal(fs.existsSync(paths.socket), false);
  assert.equal(fs.existsSync(paths.tokenFile), false);
});

test('Windows token file DACL restricts access to the current user', () => {
  if (process.platform !== 'win32') return undefined;
  const sock = freshSocket('win-acl');
  const paths = resolveDaemonPaths({ socketPath: sock, env: {} });
  writeDaemonToken(paths.tokenFile);
  try {
    const out = execFileSync('icacls', [paths.tokenFile], { encoding: 'utf8', windowsHide: true });
    assert.ok(out.length > 0, 'icacls must return DACL info');
    assert.doesNotMatch(out, /BUILTIN\\Users|Everyone|\bTodos\b|\bUsuarios\b|S-1-1-0|S-1-5-32-545/i, `unexpected broad ACL:\n${out}`);
  } finally {
    try { fs.unlinkSync(paths.tokenFile); } catch { /* ignore */ }
  }
});

test('daemon rejects malformed and unknown-method requests', async () => {
  const sock = freshSocket('malformed');
  assert.equal(startDaemon(sock).code, 0);
  const token = fs.readFileSync(resolveDaemonPaths({ socketPath: sock, env: {} }).tokenFile, 'utf8').trim();
  const wrongVersion = await rawRequest(sock, { v: 99, token, method: 'status' });
  assert.equal(wrongVersion.ok, false);
  assert.equal(wrongVersion.code, 'DAEMON_BAD_REQUEST');
  const unknown = await rawRequest(sock, { v: 1, token, method: 'nope' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'DAEMON_BAD_REQUEST');
});

test('readDaemonToken refuses symlinks, non-files, and permissive POSIX modes', (t) => {
  const sock = freshSocket('rtok');
  const dir = path.dirname(sock);
  const tokenFile = resolveDaemonPaths({ socketPath: sock, env: {} }).tokenFile;
  writeDaemonToken(tokenFile);
  assert.ok(readDaemonToken(tokenFile), 'valid token file must be readable');

  if (process.platform !== 'win32') {
    fs.chmodSync(tokenFile, 0o644);
    assert.equal(readDaemonToken(tokenFile), null, 'world-readable token file must be rejected');
    fs.chmodSync(tokenFile, 0o600);
    fs.chmodSync(dir, 0o755);
    assert.equal(readDaemonToken(tokenFile), null, 'world-readable daemon dir must be rejected');
    fs.chmodSync(dir, 0o700);
  }

  const linkDir = fs.mkdtempSync(path.join(scratch, 'rl-'));
  const linkToken = path.join(linkDir, 'tok.token');
  try {
    fs.symlinkSync(tokenFile, linkToken, 'file');
    assert.equal(readDaemonToken(linkToken), null, 'symlink token file must be rejected');
  } catch (e) {
    if (process.platform !== 'win32') throw e;
    t.skip(`symlinks unavailable on win32: ${e.code || e.message}`);
  }
});

test('daemon CLI rejects --daemon-idle-ms above Node setTimeout limit and preserves implicit recipe tail', () => {
  const badIdle = cli(['daemon', 'start', '--daemon-idle-ms', '2147483648']);
  assert.equal(badIdle.code, 2);
  assert.match(badIdle.stderr, /2147483647/);

  // Implicit recipe command tail must not trigger --daemon extraction or forbidden-flag rejection.
  // Use `test` + `process.execPath` so the test runs identically on Node (without Bun installed) and Bun.
  const echoScript = path.join(scratch, 'echo-args.mjs');
  const seenFile = path.join(scratch, 'seen-args.txt');
  fs.writeFileSync(
    echoScript,
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(seenFile)}, process.argv.slice(2).join(',')); console.log(process.argv.slice(2).join(','));\n`,
    'utf8',
  );
  const implicitNoDaemon = cli(['test', process.execPath, echoScript, '--daemon']);
  assert.equal(implicitNoDaemon.code, 0, implicitNoDaemon.stderr);
  assert.doesNotMatch(implicitNoDaemon.stderr, /daemon is not running/);
  assert.equal(fs.readFileSync(seenFile, 'utf8'), '--daemon');

  const sock = freshSocket('imp-http');
  assert.equal(startDaemon(sock).code, 0);
  const implicitHttp = cli(['--daemon', '--daemon-socket', sock, 'test', process.execPath, echoScript, '--http']);
  assert.equal(implicitHttp.code, 0, implicitHttp.stderr);
  assert.doesNotMatch(implicitHttp.stderr, /DAEMON_FORWARD_REJECTED/);
  assert.equal(fs.readFileSync(seenFile, 'utf8'), '--http');
});

test('lib entry exports daemon constants matching types.d.ts', async () => {
  const lib = await import('../src/lib.mjs');
  assert.equal(lib.DAEMON_PROTOCOL_VERSION, DAEMON_PROTOCOL_VERSION);
  assert.equal(lib.DAEMON_MAX_OUTPUT_BYTES, DAEMON_MAX_OUTPUT_BYTES);
  assert.equal(lib.DAEMON_MAX_REQUEST_BYTES, DAEMON_MAX_REQUEST_BYTES);
  assert.equal(lib.DAEMON_CODES.FORWARD_REJECTED, 'DAEMON_FORWARD_REJECTED');
});

test('removeDaemonFiles verifies token identity/inode and refuses symlinks', async (t) => {
  const sock = freshSocket('remove-identity');
  const paths = resolveDaemonPaths({ socketPath: sock, env: {} });
  const server = createDaemonServer({
    socketPath: paths.socket,
    tokenFile: paths.tokenFile,
    idle: false,
    runJob: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
  });
  await server.ready;
  const oldToken = server.token;
  assert.ok(oldToken);

  // Simulate a new daemon replacing the token file before the old one closes.
  const newToken = writeDaemonToken(paths.tokenFile);
  assert.notEqual(newToken, oldToken);
  await server.close();
  assert.equal(fs.existsSync(paths.tokenFile), true, 'close() must not unlink a token file replaced by another daemon');
  assert.equal(readDaemonToken(paths.tokenFile), newToken);

  // Simulate an in-place overwrite (same inode, different content).
  const statBefore = fs.lstatSync(paths.tokenFile, { bigint: true });
  fs.writeFileSync(paths.tokenFile, 'different-token-content', 'utf8');
  removeDaemonFiles({ tokenFile: paths.tokenFile, expectedToken: newToken, expectedTokenStat: statBefore });
  assert.equal(fs.existsSync(paths.tokenFile), true, 'removeDaemonFiles must not unlink a token file whose content changed');
  try { fs.unlinkSync(paths.tokenFile); } catch { /* ignore */ }

  // Normal close with an untouched token file must still delete it.
  const sock2 = freshSocket('remove-normal');
  const paths2 = resolveDaemonPaths({ socketPath: sock2, env: {} });
  const server2 = createDaemonServer({
    socketPath: paths2.socket,
    tokenFile: paths2.tokenFile,
    idle: false,
    runJob: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
  });
  await server2.ready;
  await server2.close();
  assert.equal(fs.existsSync(paths2.tokenFile), false, 'normal close must remove its own token file');

  // Passing a non-bigint Stats object with a matching token must still remove the untouched file.
  const sock3 = freshSocket('remove-number-stat');
  const paths3 = resolveDaemonPaths({ socketPath: sock3, env: {} });
  const tok3 = writeDaemonToken(paths3.tokenFile);
  const numStat = fs.lstatSync(paths3.tokenFile);
  removeDaemonFiles({ tokenFile: paths3.tokenFile, expectedToken: tok3, expectedTokenStat: numStat });
  assert.equal(fs.existsSync(paths3.tokenFile), false, 'non-bigint Stats must match bigint Stats for untouched token files');

  // Symlinks at tokenFile must never be unlinked.
  const targetDir = fs.mkdtempSync(path.join(scratch, 'sym-target-'));
  const target = path.join(targetDir, 'real.token');
  fs.writeFileSync(target, 'keep-me', 'utf8');
  const sym = path.join(targetDir, 'link.token');
  try {
    fs.symlinkSync(target, sym, 'file');
  } catch (e) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(e?.code)) {
      t.skip(`symlinks unavailable on win32: ${e.code}`);
      return;
    }
    throw e;
  }
  removeDaemonFiles({ tokenFile: sym });
  assert.equal(fs.lstatSync(sym).isSymbolicLink(), true, 'removeDaemonFiles must not unlink a symlink tokenFile');
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep-me');
});
