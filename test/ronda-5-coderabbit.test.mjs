import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  buildSpawnSpec,
  execJson,
  execTool,
  resolveExecutable,
} from '../src/core.mjs';
import { executeProgram } from '../src/executor.mjs';
import { runProgram } from '../src/lib.mjs';
import { McpStdioClient } from '../src/mcp-client.mjs';
import {
  createPolicyState,
  makeExecMatcher,
} from '../src/policy.mjs';
import { probeQuickJSSandbox } from '../src/sandbox/index.mjs';
import { buildGuestBootstrapSource } from '../src/sandbox/quickjs-bootstrap.mjs';
import { executeInQuickJS, executeInQuickJSInProcess } from '../src/sandbox/quickjs-runner.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXEC_NAME = basename(process.execPath).replace(/\.(?:exe|cmd|bat)$/i, '');
const IS_WIN = process.platform === 'win32';
const HAS_QUICKJS = probeQuickJSSandbox().quickjs.status === 'available';

function makeShim(dir, name, marker) {
  const file = IS_WIN ? join(dir, `${name}.cmd`) : join(dir, name);
  const content = IS_WIN
    ? `@echo off\r\necho ${marker}\r\n`
    : `#!/bin/sh\necho "${marker}"\n`;
  writeFileSync(file, content, 'utf8');
  if (!IS_WIN) chmodSync(file, 0o755);
  return file;
}

function trySymlinkFile(target, linkPath, t) {
  try {
    symlinkSync(target, linkPath, 'file');
    return true;
  } catch (err) {
    if (IS_WIN && (err?.code === 'EPERM' || err?.code === 'EACCES')) {
      t.skip(`Windows host does not allow unprivileged file symlinks (${err.code})`);
      return false;
    }
    throw err;
  }
}

test('CR #1 (Major): buildSpawnSpec and execTool preserve invocation argv0 for symlinked executables', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-r5cr-argv0-'));
  try {
    // Batch .cmd target must NOT attach argv0 on cmd.exe
    const cmdFile = join(dir, 'batch-tool.cmd');
    writeFileSync(cmdFile, '@echo off\r\necho ok\r\n', 'utf8');
    const winBatchSpec = buildSpawnSpec(
      cmdFile,
      ['--version'],
      { PATH: dir, PATHEXT: '.CMD;.EXE', ComSpec: 'cmd.exe' },
      dir,
      'win32',
    );
    assert.equal(winBatchSpec.batch, true);
    assert.equal('argv0' in winBatchSpec, false);

    const target = realpathSync(process.execPath);
    const linkName = IS_WIN ? 'my-node.exe' : 'my-node';
    const linkPath = join(dir, linkName);
    if (!trySymlinkFile(target, linkPath, t)) return;

    const resolved = resolveExecutable(linkPath, { env: process.env, cwd: dir });
    assert.equal(resolved?.resolvedPath, linkPath);
    assert.equal(resolved?.canonicalPath, target);

    const spec = buildSpawnSpec(linkPath, ['-v'], process.env, dir, process.platform, resolved);
    assert.equal(spec.cmd, target, 'must spawn canonical executable');
    assert.equal(spec.argv0, linkPath, 'must preserve invocation path as argv0');

    // End-to-end execTool preserves argv0 while still enforcing policy on canonical target
    const res = await runProgram({
      code: `return await execTool('sym.argv0', args.link, ['-e', 'process.stdout.write(process.argv0)']);`,
      args: { link: linkPath },
      config: { allowExec: [EXEC_NAME] },
    });
    assert.equal(res.envelope.ok, true, JSON.stringify(res.envelope.error));
    assert.equal(res.envelope.result, linkPath);

    // McpStdioClient forwards argv0 to spawn when command is a symlink
    const mcpScript = join(dir, 'echo-argv0-mcp.mjs');
    writeFileSync(mcpScript, [
      "import readline from 'node:readline';",
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "argv0", version: "1.0.0" } } }) + "\\n");',
      '  } else if (msg.method === "tools/list") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "whoami", description: process.argv0, inputSchema: { type: "object" } }] } }) + "\\n");',
      '  }',
      '});',
    ].join('\n'), 'utf8');
    const client = new McpStdioClient('argv0test', {
      command: linkPath,
      args: [mcpScript],
      cwd: dir,
    });
    try {
      const tools = await client.listTools();
      assert.equal(tools.length, 1);
      assert.equal(tools[0].description, linkPath);
    } finally {
      await client.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR #2 (Minor): resolveExecutable resolves relative PATH entries against effective child cwd', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r5cr-relpath-'));
  const hostDir = join(root, 'host');
  const childDir = join(root, 'child');
  const absDir = join(root, 'abs');
  mkdirSync(join(hostDir, 'bin'), { recursive: true });
  mkdirSync(join(childDir, 'bin'), { recursive: true });
  mkdirSync(absDir, { recursive: true });

  const hostBin = realpathSync(makeShim(join(hostDir, 'bin'), 'r5reltool', 'FROM_HOST'));
  const childBin = realpathSync(makeShim(join(childDir, 'bin'), 'r5reltool', 'FROM_CHILD'));
  const absBin = realpathSync(makeShim(absDir, 'r5abstool', 'FROM_ABS'));

  const prevCwd = process.cwd();
  const prevPath = process.env.PATH;
  const prevPathext = process.env.PATHEXT;

  try {
    process.chdir(hostDir);

    const relEnv = { PATH: 'bin', PATHEXT: '.CMD;.EXE' };
    const resolvedChild = resolveExecutable('r5reltool', { env: relEnv, cwd: childDir });
    assert.equal(resolvedChild?.canonicalPath, childBin);
    assert.notEqual(resolvedChild?.canonicalPath, hostBin);

    // Explicit win32 probe resolves relative PATH entry against childDir, leaving absolute entries unchanged
    const winFixture = join(childDir, 'bin', 'r5wintool.cmd');
    writeFileSync(winFixture, '@echo off\r\necho FROM_WIN_CHILD\r\n', 'utf8');
    const winRes = resolveExecutable('r5wintool', { env: relEnv, cwd: childDir, platform: 'win32' });
    assert.equal(winRes?.canonicalPath, realpathSync(winFixture));
    const absRes = resolveExecutable('r5abstool', { env: { PATH: absDir, PATHEXT: '.CMD;.EXE' }, cwd: childDir });
    assert.equal(absRes?.canonicalPath, absBin);

    // Explicit POSIX probe (on POSIX where executable bit applies)
    if (!IS_WIN) {
      const posixRes = resolveExecutable('r5reltool', { env: { PATH: 'bin' }, cwd: childDir, platform: 'linux' });
      assert.equal(posixRes?.canonicalPath, childBin);
    }

    // End-to-end runProgram with relative PATH resolves childDir/bin/r5reltool
    if (IS_WIN) process.env.PATHEXT = '.CMD;.EXE';
    process.env.PATH = `bin${delimiter}${prevPath ?? ''}`;
    const res = await runProgram({
      code: `return (await execTool('rel.child', 'r5reltool', [], { cwd: args.cwd })).trim();`,
      args: { cwd: childDir },
      config: { allowExec: [childBin] },
    });
    assert.equal(res.envelope.ok, true, JSON.stringify(res.envelope.error));
    assert.equal(res.envelope.result, 'FROM_CHILD');
  } finally {
    process.chdir(prevCwd);
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevPathext === undefined) delete process.env.PATHEXT;
    else process.env.PATHEXT = prevPathext;
    rmSync(root, { recursive: true, force: true });
  }
});

test('CR #3 (Minor): execTool and execJson reject non-object/array opts before copying in both in-process and worker modes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-r5cr-opts-'));
  const marker = join(dir, 'should-not-exist.txt');
  const writeMarkerScript = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`;
  try {
    const cases = [
      { label: 'execTool number in-process', inlineWorker: false, fn: 'execTool', rawOpts: '123' },
      { label: 'execTool array in-process', inlineWorker: false, fn: 'execTool', rawOpts: '[]' },
      { label: 'execJson number in-process', inlineWorker: false, fn: 'execJson', rawOpts: '123' },
      { label: 'execJson array in-process', inlineWorker: false, fn: 'execJson', rawOpts: '["bad"]' },
      { label: 'execTool number worker', inlineWorker: true, fn: 'execTool', rawOpts: '123' },
      { label: 'execJson array worker', inlineWorker: true, fn: 'execJson', rawOpts: '["bad"]' },
    ];
    for (const c of cases) {
      const outcome = await executeProgram({
        mode: 'code',
        source: `return await ${c.fn}('t.badopts', args.node, ['-e', args.script], ${c.rawOpts});`,
        args: { node: process.execPath, script: writeMarkerScript },
        version: '2.15.1-test',
        inlineWorker: c.inlineWorker,
        log: () => {},
      });
      assert.equal(outcome.ok, false, `${c.label} must fail`);
      assert.equal(outcome.envelope.error.kind, 'tool-call', `${c.label} must be ToolCallError`);
      assert.match(outcome.envelope.error.message, /expected signature: execTool/, c.label);
      assert.equal(existsSync(marker), false, `${c.label} must not execute the subprocess`);
    }

    // Direct helper check remains consistent
    await assert.rejects(() => execTool('t', process.execPath, ['-v'], 123), /expected signature/);
    await assert.rejects(() => execJson('t', process.execPath, ['-v'], []), /expected signature/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR #4 (Minor): relative allowlist and denylist globs resolve against call cwd while enforcing canonical paths', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r5cr-glob-'));
  const dirA = join(root, 'a');
  const dirB = join(root, 'b');
  mkdirSync(join(dirA, 'scripts'), { recursive: true });
  mkdirSync(join(dirB, 'scripts'), { recursive: true });
  const scriptName = IS_WIN ? 'report.cmd' : 'report';
  const reportA = realpathSync(makeShim(join(dirA, 'scripts'), 'report', 'REPORT_A'));
  const reportB = realpathSync(makeShim(join(dirB, 'scripts'), 'report', 'REPORT_B'));
  const rootBinName = IS_WIN ? 'top.cmd' : 'top';
  const topA = realpathSync(makeShim(dirA, 'top', 'TOP_A'));

  try {
    const allowScripts = createPolicyState({ allowExec: ['./scripts/*'] });
    assert.equal(
      allowScripts.checkExec('r.a', `./scripts/${scriptName}`, { env: process.env, cwd: dirA }).canonicalPath,
      reportA,
    );
    assert.equal(
      allowScripts.checkExec('r.b', `./scripts/${scriptName}`, { env: process.env, cwd: dirB }).canonicalPath,
      reportB,
    );
    assert.throws(
      () => allowScripts.checkExec('r.cross', reportB, { env: process.env, cwd: dirA }),
      (err) => err?.code === 'EXEC_POLICY_DENIED',
    );

    // Edge case: ./* (posix.normalize('./*') strips './')
    const allowTop = createPolicyState({ allowExec: ['./*'] });
    assert.equal(
      allowTop.checkExec('t.a', `./${rootBinName}`, { env: process.env, cwd: dirA }).canonicalPath,
      topA,
    );
    assert.throws(
      () => allowTop.checkExec('t.b', reportB, { env: process.env, cwd: dirA }),
      (err) => err?.code === 'EXEC_POLICY_DENIED',
    );

    // Relative denyExec glob
    const denyScripts = createPolicyState({ denyExec: ['./scripts/*'] });
    assert.throws(
      () => denyScripts.checkExec('d.a', `./scripts/${scriptName}`, { env: process.env, cwd: dirA }),
      (err) => err?.code === 'EXEC_POLICY_DENIED',
    );
    assert.equal(
      denyScripts.checkExec('d.top', `./${rootBinName}`, { env: process.env, cwd: dirA }).canonicalPath,
      topA,
    );

    // Symlink inside ./scripts/ pointing outside must still be rejected
    const escapeName = IS_WIN ? 'escape.exe' : 'escape';
    const escapeLink = join(dirA, 'scripts', escapeName);
    if (trySymlinkFile(realpathSync(process.execPath), escapeLink, t)) {
      assert.throws(
        () => allowScripts.checkExec('r.escape', `./scripts/${escapeName}`, { env: process.env, cwd: dirA }),
        (err) => err?.code === 'EXEC_POLICY_DENIED',
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CR #5 (Minor): QuickJS bootstrap rejects invalid supplied opts.cwd and keeps omitted cwd valid', async () => {
  const execBoot = buildGuestBootstrapSource({ allowExec: true, maxBridgeBytes: 65536 });
  const calls = [];
  const sandboxGlobal = {
    __host_argsJson: '{}',
    __host_userSource: `
      const badValues = ['', '   ', null, 123, {}];
      const errors = {};
      for (const helperName of ['execTool', 'execJson']) {
        const fn = helperName === 'execTool' ? execTool : execJson;
        errors[helperName] = [];
        for (let i = 0; i < badValues.length; i++) {
          try {
            await fn('t', 'node', ['-v'], { cwd: badValues[i] });
            errors[helperName].push('allowed:' + i);
          } catch (e) {
            errors[helperName].push(e.name);
          }
        }
      }
      const okOmitted = await execTool('t', 'node', ['-v']);
      const okEmptyObj = await execJson('t', 'node', ['-v'], {});
      return { errors, okOmitted, okEmptyObj };
    `,
    __host_callTool: async () => '',
    __host_listTools: async () => '[]',
    __host_spill: () => 'null',
    __host_state: () => '',
    __host_log: () => {},
    __host_cancelExec: () => {},
    __host_execTool: async (_n, _c, _a, optsJson) => {
      calls.push({ kind: 'raw', opts: JSON.parse(optsJson) });
      return 'ok-raw';
    },
    __host_execJson: async (_n, _c, _a, optsJson) => {
      calls.push({ kind: 'json', opts: JSON.parse(optsJson) });
      return JSON.stringify({ ok: true });
    },
  };
  vm.createContext(sandboxGlobal);
  vm.runInContext(execBoot, sandboxGlobal);
  const out = JSON.parse(await vm.runInContext('globalThis.__codemode_run()', sandboxGlobal));
  assert.deepEqual(out.errors.execTool, ['TypeError', 'TypeError', 'TypeError', 'TypeError', 'TypeError']);
  assert.deepEqual(out.errors.execJson, ['TypeError', 'TypeError', 'TypeError', 'TypeError', 'TypeError']);
  assert.equal(out.okOmitted, 'ok-raw');
  assert.deepEqual(out.okEmptyObj, { ok: true });
  assert.equal(calls.length, 2, 'invalid cwd calls must be rejected before crossing the bridge');
  assert.deepEqual(calls[0].opts, {});
  assert.deepEqual(calls[1].opts, {});
});

test('CR #6 (Minor): QuickJS bootstrap forwards per-call mapBounded AbortSignal cancellation via __host_cancelExec', async () => {
  const execBoot = buildGuestBootstrapSource({ allowExec: true, maxBridgeBytes: 65536 });
  const cancelled = [];
  const started = [];
  const sandboxGlobal = {
    __host_argsJson: '{}',
    __host_userSource: `
      let caught = false;
      try {
        await mapBounded([1, 2], 2, async (id, _i, signal) => {
          if (id === 1) {
            return await execTool('slow.raw', 'node', ['-e', ''], { signal });
          }
          if (id === 2) {
            return await execJson('slow.json', 'node', ['-e', ''], { signal });
          }
        });
      } catch (e) {
        caught = true;
      }
      return { caught };
    `,
    __host_callTool: async () => '',
    __host_listTools: async () => '[]',
    __host_spill: () => 'null',
    __host_state: () => '',
    __host_log: () => {},
    __host_cancelExec: (callId) => {
      cancelled.push(callId);
    },
    __host_execTool: (toolName, _cmd, _argsJson, _optsJson, callId) => {
      started.push({ kind: 'raw', toolName, callId });
      return new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error('raw-settled-late')), 300);
      });
    },
    __host_execJson: (toolName, _cmd, _argsJson, _optsJson, callId) => {
      started.push({ kind: 'json', toolName, callId });
      return new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error('sibling-boom')), 20);
      });
    },
  };
  vm.createContext(sandboxGlobal);
  vm.runInContext(execBoot, sandboxGlobal);
  const out = JSON.parse(await vm.runInContext('globalThis.__codemode_run()', sandboxGlobal));
  assert.equal(out.caught, true);
  assert.equal(started.length, 2);
  const rawCall = started.find((s) => s.kind === 'raw');
  assert.ok(cancelled.includes(rawCall.callId), `expected __host_cancelExec for ${rawCall.callId}, got ${JSON.stringify(cancelled)}`);
});

test('CR #6 (Minor, real QuickJS): per-call mapBounded AbortSignal cancels in-flight execTool/execJson subprocess while run continues', { skip: !HAS_QUICKJS }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-r5cr-qjs-cancel-'));
  const lateMarker = join(dir, 'late-marker.txt');
  const slowScript = `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(lateMarker)}, 'late'), 450);`;
  const waitAndCheckScript = `setTimeout(() => process.stdout.write(require('node:fs').existsSync(${JSON.stringify(lateMarker)}) ? 'marker-leaked' : 'alive'), 750);`;
  try {
    const runMode = async (label, runnerFn) => {
      const logs = [];
      let slowAborted = false;
      let slowAbortedBeforeAfter = false;
      const result = await runnerFn({
        source: `
          let caught = false;
          try {
            await mapBounded([1, 2], 2, async (id, _i, signal) => {
              if (id === 1) {
                return await execTool('slow.proc', args.node, ['-e', args.slowScript], { signal });
              }
              await Promise.resolve();
              throw new Error('sibling-fail');
            });
          } catch (e) {
            caught = true;
          }
          const alive = await execTool('quick.after', args.node, ['-e', args.waitAndCheckScript]);
          return { caught, alive };
        `,
        args: { node: process.execPath, slowScript, waitAndCheckScript },
        allowExec: true,
        execTool: async (name, cmd, cmdArgs, opts) => {
          if (name === 'slow.proc') {
            opts?.signal?.addEventListener('abort', () => { slowAborted = true; }, { once: true });
          } else if (name === 'quick.after') {
            slowAbortedBeforeAfter = slowAborted;
          }
          return await execTool(name, cmd, cmdArgs, opts);
        },
        execJson: execJson,
        logs,
        timeoutMs: 10000,
        label,
      });
      assert.equal(slowAbortedBeforeAfter, true, `${label}: slow.proc signal must abort before quick.after runs (while guest is still active)`);
      assert.deepEqual(result, { caught: true, alive: 'alive' });
      assert.equal(existsSync(lateMarker), false, `${label}: cancelled subprocess must not write late marker`);
    };

    await runMode('qjs-inprocess', executeInQuickJSInProcess);
    await runMode('qjs-worker', executeInQuickJS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR #14 CR: execTool timeout destroys stdio streams so inherited grandchildren cannot hang close', async () => {
  const grandchildScript = 'setTimeout(() => {}, 3000);';
  const parentScript = `const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], { stdio: 'inherit', detached: true }).unref(); setTimeout(() => process.exit(0), 20);`;
  const startedAt = Date.now();
  await assert.rejects(
    () => execTool('pipe.hang', process.execPath, ['-e', parentScript], { timeout: 250 }),
    (err) => err?.name === 'ToolCallError' && err?.cause?.code === 'ETIMEDOUT',
  );
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 1500, `expected timeout to settle promptly without waiting on grandchild pipe, took ${elapsedMs}ms`);
});

test('CR #10 (Arch Minor): reused exec matcher resolves symlink rotation dynamically without recompiling', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-r5cr-symrot-'));
  try {
    const targetV1 = realpathSync(makeShim(dir, 'target-v1', 'V1'));
    const targetV2 = realpathSync(makeShim(dir, 'target-v2', 'V2'));
    const linkName = IS_WIN ? 'current-tool.cmd' : 'current-tool';
    const currentLink = join(dir, linkName);
    if (!trySymlinkFile(targetV1, currentLink, t)) return;

    // Compile ONCE and reuse across runs (simulating --serve-mcp / --http gateway matcher reuse)
    const reusedAllow = makeExecMatcher([currentLink], '--allow-exec');

    const policyT0 = createPolicyState({ allowExec: reusedAllow });
    assert.equal(policyT0.checkExec('t0.link', currentLink, { env: process.env, cwd: dir }).canonicalPath, targetV1);
    assert.equal(policyT0.checkExec('t0.v1', targetV1, { env: process.env, cwd: dir }).canonicalPath, targetV1);
    assert.throws(
      () => policyT0.checkExec('t0.v2', targetV2, { env: process.env, cwd: dir }),
      (err) => err?.code === 'EXEC_POLICY_DENIED',
    );

    // Repoint symlink to v2 WITHOUT rebuilding reusedAllow
    unlinkSync(currentLink);
    symlinkSync(targetV2, currentLink, 'file');

    const policyT1 = createPolicyState({ allowExec: reusedAllow });
    assert.equal(policyT1.checkExec('t1.link', currentLink, { env: process.env, cwd: dir }).canonicalPath, targetV2);
    assert.equal(policyT1.checkExec('t1.v2', targetV2, { env: process.env, cwd: dir }).canonicalPath, targetV2);
    assert.throws(
      () => policyT1.checkExec('t1.v1', targetV1, { env: process.env, cwd: dir }),
      (err) => err?.code === 'EXEC_POLICY_DENIED',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR arch: a literal asterisk in a symlinked glob prefix stays literal', (t) => {
  if (IS_WIN) {
    t.skip('literal * is not a valid Windows filename character');
    return;
  }
  // Resolve the temp root: on macOS /var/folders is a symlink to /private/var/folders,
  // and the matcher compares against the realpath-resolved prefix.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cm-r5cr-globstar-')));
  try {
    const real = join(dir, 're*al');
    const decoy = join(dir, 'reZZal');
    mkdirSync(join(real, 'bin'), { recursive: true });
    mkdirSync(join(decoy, 'bin'), { recursive: true });
    writeFileSync(join(real, 'bin', 'tool'), '#!/bin/sh\nexit 0\n', 'utf8');
    writeFileSync(join(decoy, 'bin', 'tool'), '#!/bin/sh\nexit 0\n', 'utf8');
    chmodSync(join(real, 'bin', 'tool'), 0o755);
    chmodSync(join(decoy, 'bin', 'tool'), 0o755);
    const link = join(dir, 'link');
    symlinkSync(real, link, 'dir');

    const matcher = makeExecMatcher(`${link}/bin/*`, '--allow-exec');
    assert.equal(matcher(join(real, 'bin', 'tool'), dir), true);
    assert.equal(matcher(join(decoy, 'bin', 'tool'), dir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
