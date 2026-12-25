import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  buildSpawnSpec,
  resolveExecutable,
  resolveWindowsBatchTarget,
} from '../src/core.mjs';
import { executeProgram, validateProgram } from '../src/executor.mjs';
import { runProgram } from '../src/lib.mjs';
import { createDispatcher } from '../src/mcp-server.mjs';
import {
  createPolicyState,
  makeExecMatcher,
  makeReadOnlyToolMatcher,
} from '../src/policy.mjs';
import { buildGuestBootstrapSource } from '../src/sandbox/quickjs-bootstrap.mjs';
import { resolveConfinedQuickJSCwd } from '../src/sandbox/quickjs-runner.mjs';
import { createRegistry } from '../src/tools.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RUN_MJS = join(ROOT, 'src', 'run.mjs');
const EXEC_NAME = basename(process.execPath).replace(/\.(?:exe|cmd|bat)$/i, '');
const IS_BUN = typeof process.versions?.bun === 'string';
const IS_WIN = process.platform === 'win32';

function makeShim(dir, name, marker) {
  const file = IS_WIN ? join(dir, `${name}.cmd`) : join(dir, name);
  const content = IS_WIN
    ? `@echo off\r\necho ${marker}\r\n`
    : `#!/bin/sh\necho "${marker}"\n`;
  writeFileSync(file, content, 'utf8');
  if (!IS_WIN) chmodSync(file, 0o755);
  return file;
}

test('Ronda 5.1: resolveExecutable re-evaluates mutated PATH across repeated runs (no stale cache)', async () => {
  const dirA = mkdtempSync(join(tmpdir(), 'cm-r5-patha-'));
  const dirB = mkdtempSync(join(tmpdir(), 'cm-r5-pathb-'));
  const emptyCwd = mkdtempSync(join(tmpdir(), 'cm-r5-cwd-'));
  const binA = realpathSync(makeShim(dirA, 'r5tool', 'FROM_A'));
  const binB = realpathSync(makeShim(dirB, 'r5tool', 'FROM_B'));
  const prevPath = process.env.PATH;
  const prevPathext = process.env.PATHEXT;

  try {
    const envA = { PATH: `${dirA}${delimiter}${dirB}`, PATHEXT: '.CMD;.EXE' };
    const envB = { PATH: `${dirB}${delimiter}${dirA}`, PATHEXT: '.CMD;.EXE' };
    const resA = resolveExecutable('r5tool', { env: envA, cwd: emptyCwd });
    const resB = resolveExecutable('r5tool', { env: envB, cwd: emptyCwd });
    assert.equal(resA?.canonicalPath, binA);
    assert.equal(resB?.canonicalPath, binB);

    // End-to-end repeated runs (runs >= 2) with PATH mutated between runs and --allow-exec pinned to dirA
    const baseEnv = IS_WIN ? { PATHEXT: '.CMD;.EXE' } : {};
    if (IS_WIN) process.env.PATHEXT = '.CMD;.EXE';
    process.env.PATH = `${dirA}${delimiter}${prevPath ?? ''}`;

    const run1 = await runProgram({
      code: `return (await execTool('r5.one', 'r5tool', [], { cwd: args.cwd })).trim();`,
      args: { cwd: emptyCwd },
      config: { allowExec: [binA] },
    });
    assert.equal(run1.envelope.ok, true, JSON.stringify(run1.envelope.error));
    assert.equal(run1.envelope.result, 'FROM_A');

    // Mutate PATH so dirB shadows dirA
    process.env.PATH = `${dirB}${delimiter}${dirA}${delimiter}${prevPath ?? ''}`;

    const run2 = await runProgram({
      code: `return (await execTool('r5.two', 'r5tool', [], { cwd: args.cwd })).trim();`,
      args: { cwd: emptyCwd },
      config: { allowExec: [binA] },
    });
    assert.equal(run2.envelope.ok, false, 'mutated PATH pointing to dirB must be denied when only dirA is allowed');
    assert.equal(run2.envelope.error.code, 'EXEC_POLICY_DENIED');

    // Switching policy to allow dirB succeeds and executes FROM_B
    const run3 = await runProgram({
      code: `return (await execTool('r5.three', 'r5tool', [], { cwd: args.cwd })).trim();`,
      args: { cwd: emptyCwd },
      config: { allowExec: [binB] },
    });
    assert.equal(run3.envelope.ok, true, JSON.stringify(run3.envelope.error));
    assert.equal(run3.envelope.result, 'FROM_B');
    void baseEnv;
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevPathext === undefined) delete process.env.PATHEXT;
    else process.env.PATHEXT = prevPathext;
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
    rmSync(emptyCwd, { recursive: true, force: true });
  }
});

test('Ronda 5.1: symlinks cannot bypass --allow-exec or --deny-exec, and buildSpawnSpec uses canonical path', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-r5-sym-'));
  const target = realpathSync(process.execPath);
  const linkName = IS_WIN ? 'git.exe' : 'git';
  const linkPath = join(dir, linkName);
  let created = false;
  try {
    symlinkSync(target, linkPath, 'file');
    created = true;
  } catch (err) {
    if (IS_WIN && (err?.code === 'EPERM' || err?.code === 'EACCES')) {
      rmSync(dir, { recursive: true, force: true });
      t.skip(`Windows host does not allow unprivileged file symlinks (${err.code})`);
      return;
    }
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }

  try {
    assert.equal(created, true);
    const resolved = resolveExecutable(linkPath, { env: process.env, cwd: dir });
    assert.equal(resolved?.canonicalPath, target);

    const spec = buildSpawnSpec(linkPath, ['-v'], process.env, dir, process.platform, resolved);
    assert.equal(spec.cmd, target, 'spawn spec must receive canonical realpath, not symlink');

    // Symlink named "git" pointing to node MUST be rejected by --allow-exec git
    const bypassAllow = await runProgram({
      code: `return await execTool('fake.git', args.link, ['-e', 'process.stdout.write("bypass")']);`,
      args: { link: linkPath },
      config: { allowExec: ['git'] },
    });
    assert.equal(bypassAllow.envelope.ok, false);
    assert.equal(bypassAllow.envelope.error.code, 'EXEC_POLICY_DENIED');

    // Symlink named "git" pointing to node MUST be blocked by --deny-exec <node>
    const hitDeny = await runProgram({
      code: `return await execTool('fake.git', args.link, ['-e', 'process.stdout.write("bypass")']);`,
      args: { link: linkPath },
      config: { denyExec: [EXEC_NAME] },
    });
    assert.equal(hitDeny.envelope.ok, false);
    assert.equal(hitDeny.envelope.error.code, 'EXEC_POLICY_DENIED');

    // Symlink target allowed by canonical name succeeds
    const allowedByCanon = await runProgram({
      code: `return await execTool('real.node', args.link, ['-e', 'process.stdout.write("ok")']);`,
      args: { link: linkPath },
      config: { allowExec: [EXEC_NAME] },
    });
    assert.equal(allowedByCanon.envelope.ok, true);
    assert.equal(allowedByCanon.envelope.result, 'ok');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Ronda 5.1: explicit directory .cmd is rejected, missing binary fails closed under --allow-exec, and win32 path rules normalize ..', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-r5-batch-'));
  try {
    const fakeDir = join(dir, 'fake.cmd');
    mkdirSync(fakeDir);
    assert.equal(resolveWindowsBatchTarget(fakeDir, { PATH: dir, PATHEXT: '.CMD' }, dir), null);
    assert.equal(resolveWindowsBatchTarget('./fake.cmd', { PATH: dir, PATHEXT: '.CMD' }, dir), null);

    // Regular .cmd resolves canonically
    const realCmd = join(dir, 'real.cmd');
    writeFileSync(realCmd, '@echo off\r\necho ok\r\n', 'utf8');
    const relCmd = `./${relative(dir, realCmd).replace(/\\/g, '/')}`;
    assert.equal(resolveWindowsBatchTarget(relCmd, { PATH: dir, PATHEXT: '.CMD' }, dir), realpathSync(realCmd));

    // Missing executable fails closed under --allow-exec even if name matches
    const policy = createPolicyState({ allowExec: ['does-not-exist-r5'] });
    assert.throws(
      () => policy.checkExec('t', 'does-not-exist-r5', { env: { PATH: dir, PATHEXT: '.CMD;.EXE' }, cwd: dir }),
      (err) => err?.code === 'EXEC_POLICY_DENIED',
    );

    // Windows path normalization collapses ./ and .. segments
    const winMatcher = makeExecMatcher(['C:\\bin\\node.exe'], '--allow-exec', 'win32');
    assert.equal(winMatcher('C:\\bin\\..\\bin\\.\\node.exe'), true);
    assert.equal(winMatcher('c:/bin/node.exe'), true);
    assert.equal(winMatcher('C:\\other\\node.exe'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Ronda 5.2: --policy readonly blocks fs.watch/watchFile/unwatchFile and fs/promises.watch while allowing opendir and createReadStream', { skip: IS_BUN }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-r5-watch-'));
  const file = join(dir, 'sample.txt');
  writeFileSync(file, 'readonly-stream-ok', 'utf8');

  try {
    const res = await runProgram({
      code: `
        const fs = await import('node:fs');
        const fsDefault = fs.default;
        const fsp = await import('node:fs/promises');
        const fspDefault = fsp.default;
        const checks = {};
        const capture = (label, fn) => {
          try {
            fn();
            checks[label] = 'allowed';
          } catch (err) {
            checks[label] = err?.code ?? err?.name ?? 'error';
          }
        };
        capture('fs.watch', () => fs.watch(args.dir));
        capture('fs.watchFile', () => fs.watchFile(args.file, () => {}));
        capture('fs.unwatchFile', () => fs.unwatchFile(args.file));
        capture('fsDefault.watch', () => fsDefault.watch(args.dir));
        capture('fsDefault.watchFile', () => fsDefault.watchFile(args.file, () => {}));
        capture('fsDefault.unwatchFile', () => fsDefault.unwatchFile(args.file));
        capture('fs.promises.watch', () => fs.promises.watch(args.dir));
        capture('fsp.watch', () => fsp.watch(args.dir));
        capture('fspDefault.watch', () => fspDefault.watch(args.dir));
        try {
          for await (const _e of fsp.watch(args.dir)) { break; }
          checks['fsp.watch.forAwait'] = 'allowed';
        } catch (err) {
          checks['fsp.watch.forAwait'] = err?.code ?? err?.name ?? 'error';
        }

        // Pure reads must remain allowed
        const entries = [];
        const d = await fsp.opendir(args.dir);
        for await (const ent of d) entries.push(ent.name);
        const streamed = await new Promise((res, rej) => {
          let buf = '';
          const s = fs.createReadStream(args.file, 'utf8');
          s.on('data', (c) => { buf += c; });
          s.on('end', () => res(buf));
          s.on('error', rej);
        });
        return { checks, entries, streamed };
      `,
      args: { dir, file },
      config: { policy: 'readonly' },
    });

    assert.equal(res.envelope.ok, true, JSON.stringify(res.envelope.error));
    for (const [k, v] of Object.entries(res.envelope.result.checks)) {
      assert.equal(v, 'READONLY_POLICY_BLOCKED', `${k} should be blocked with READONLY_POLICY_BLOCKED`);
    }
    assert.deepEqual(res.envelope.result.entries, ['sample.txt']);
    assert.equal(res.envelope.result.streamed, 'readonly-stream-ok');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Ronda 5.2: --policy readonly fails closed when inline worker script is missing (compiled binary simulation)', async () => {
  const readonlyPolicy = createPolicyState({ policy: 'readonly' });
  const roOutcome = await executeProgram({
    mode: 'code',
    source: 'return 1 + 1;',
    version: '2.15.0-test',
    policy: readonlyPolicy,
    inlineWorker: true,
    workerScriptExists: () => false,
    log: () => {},
  });
  assert.equal(roOutcome.ok, false);
  assert.equal(roOutcome.envelope.error.code, 'READONLY_POLICY_BLOCKED');
  assert.match(roOutcome.envelope.error.message, /inline worker script is missing/i);

  const defaultOutcome = await executeProgram({
    mode: 'code',
    source: 'return 1 + 1;',
    version: '2.15.0-test',
    policy: createPolicyState({ policy: 'default' }),
    inlineWorker: true,
    workerScriptExists: () => false,
    log: () => {},
  });
  assert.equal(defaultOutcome.ok, true);
  assert.equal(defaultOutcome.envelope.result, 2);
});

test('Ronda 5.3: QuickJS bootstrap, MCP tools/list, validateProgram, and --list-tools respect opt-in --allow-exec', async () => {
  // 1. Default bootstrap keeps execTool/execJson blocked
  const defaultBoot = buildGuestBootstrapSource({ allowExec: false });
  assert.match(defaultBoot, /"execTool"/);
  assert.match(defaultBoot, /"execJson"/);
  assert.doesNotMatch(defaultBoot, /__host_execTool/);

  // 2. Opt-in allowExec bootstrap exposes execTool/execJson, keeps process/fetch/require/WebAssembly blocked,
  //    sanitizes opts, deletes __host_exec*, and revives EXEC_POLICY_DENIED
  const captured = [];
  const execBoot = buildGuestBootstrapSource({ allowExec: true, maxBridgeBytes: 65536 });
  const sandboxGlobal = {
    __host_argsJson: JSON.stringify({ ok: true }),
    __host_userSource: `
      const raw = await execTool('t.raw', 'node', ['-v'], { timeout: 5000, cwd: '/tmp', evil: true });
      const parsed = await execJson('t.json', 'node', ['-e', '1'], { timeout: 1200 });
      let procErr = null;
      try { void globalThis.process; } catch (e) { procErr = e.code; }
      let fetchErr = null;
      try { await fetch('https://example.com'); } catch (e) { fetchErr = e.code; }
      let deniedErr = null;
      try { await execTool('t.deny', 'rm', ['-rf', '/']); } catch (e) { deniedErr = { name: e.name, code: e.code }; }
      const leakedHostHooks = typeof globalThis.__host_execTool !== 'undefined' || typeof globalThis.__host_execJson !== 'undefined';
      return { raw, parsed, procErr, fetchErr, deniedErr, leakedHostHooks };
    `,
    __host_callTool: async () => '',
    __host_listTools: async () => '[]',
    __host_spill: () => 'null',
    __host_state: () => '',
    __host_log: () => {},
    __host_execTool: async (toolName, cmd, argsJson, optsJson) => {
      captured.push({ kind: 'raw', toolName, cmd, args: JSON.parse(argsJson), opts: JSON.parse(optsJson) });
      if (cmd === 'rm') {
        throw JSON.stringify({
          __mcpErr: true,
          isToolCallError: true,
          name: 'ExecPolicyDeniedError',
          toolName,
          code: 'EXEC_POLICY_DENIED',
          message: 'blocked by --deny-exec',
        });
      }
      return 'v24.0.0';
    },
    __host_execJson: async (toolName, cmd, argsJson, optsJson) => {
      captured.push({ kind: 'json', toolName, cmd, args: JSON.parse(argsJson), opts: JSON.parse(optsJson) });
      return JSON.stringify({ answer: 42 });
    },
  };
  vm.createContext(sandboxGlobal);
  vm.runInContext(execBoot, sandboxGlobal);
  const out = JSON.parse(await vm.runInContext('globalThis.__codemode_run()', sandboxGlobal));
  assert.deepEqual(out, {
    raw: 'v24.0.0',
    parsed: { answer: 42 },
    procErr: 'SANDBOX_ESCAPE_BLOCKED',
    fetchErr: 'SANDBOX_ESCAPE_BLOCKED',
    deniedErr: { name: 'ExecPolicyDeniedError', code: 'EXEC_POLICY_DENIED' },
    leakedHostHooks: false,
  });
  assert.deepEqual(captured[0].opts, { timeout: 5000, cwd: '/tmp' });
  assert.deepEqual(captured[1].opts, { timeout: 1200 });

  // 3. MCP tools/list description reflects --allow-exec in QuickJS
  const registry = createRegistry({ plugins: [] });
  const dispatcher = createDispatcher({
    version: '2.15.0-test',
    registry,
    sandbox: 'quickjs',
    allowExec: ['git'],
  });
  await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25' },
  });
  const listResp = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const runCode = listResp.result.tools.find((tool) => tool.name === 'run_code');
  assert.match(runCode.description, /execTool\/execJson restricted to host-enforced --allow-exec/);

  // 4. --list-tools --sandbox quickjs --allow-exec exposes execTool/execJson helpers
  const cliOut = execFileSync(
    process.execPath,
    [RUN_MJS, '--list-tools', '--sandbox', 'quickjs', '--allow-exec', 'git'],
    { cwd: ROOT, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const listed = JSON.parse(cliOut);
  const helperNames = listed.helpers.map((h) => h.name);
  assert.ok(helperNames.includes('execTool'));
  assert.ok(helperNames.includes('execJson'));

  // 5. validateProgram accepts single-file QuickJS module using execTool when allowExec is true
  const dir = mkdtempSync(join(tmpdir(), 'cm-r5-qjs-val-'));
  try {
    const file = join(dir, 'prog.mjs');
    writeFileSync(file, 'export default async function run({ execTool }) { return await execTool("g", "git", ["--version"]); }\n', 'utf8');
    const valid = validateProgram({ mode: 'file', programPath: file, sandbox: 'quickjs', allowExec: true });
    assert.equal(valid.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Ronda 5.4: pre-compiled readOnlyTools and exec matchers are reused without recompilation', () => {
  const ro = makeReadOnlyToolMatcher(['cbm:search_graph,list_*']);
  assert.equal(makeReadOnlyToolMatcher(ro), ro);
  assert.equal(makeReadOnlyToolMatcher([ro]), ro);
  const policy = createPolicyState({ readOnlyTools: ro });
  assert.equal(policy.isReadOnlyOverride, ro);

  const execM = makeExecMatcher(['git', 'npm'], '--allow-exec');
  assert.equal(makeExecMatcher(execM, '--allow-exec'), execM);
  // Different platform does not blindly reuse a matcher compiled for another platform
  const otherPlatform = process.platform === 'win32' ? 'linux' : 'win32';
  assert.notEqual(makeExecMatcher(execM, '--allow-exec', otherPlatform), execM);

  // Merged array combining bridge specs + precompiled matcher preserves behavior
  const combined = makeReadOnlyToolMatcher(['mcp.other.read_one', ro]);
  assert.equal(combined('mcp.other.read_one'), true);
  assert.equal(combined('mcp.cbm.search_graph'), true);
  assert.equal(combined('mcp.cbm.write_one'), false);
});

test('Ronda 5 Gate fixes: relative path rules track call cwd, readonly+allowExec precedence, QuickJS cwd confinement, and trimmed rawCmd', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r5-gate-'));
  const dirA = join(root, 'a');
  const dirB = join(root, 'b');
  const sub = join(dirA, 'sub');
  mkdirSync(sub, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  const binName = IS_WIN ? 'reltool.cmd' : 'reltool';
  makeShim(dirA, 'reltool', 'REL_A');
  makeShim(dirB, 'reltool', 'REL_B');

  try {
    // 1. Relative path rule is NOT frozen at compile-time process.cwd()
    const relPolicy = createPolicyState({ allowExec: [`./${binName}`] });
    const resolvedA = relPolicy.checkExec('rel.a', `./${binName}`, { env: process.env, cwd: dirA });
    assert.equal(resolvedA.canonicalPath, realpathSync(join(dirA, binName)));
    const resolvedB = relPolicy.checkExec('rel.b', `./${binName}`, { env: process.env, cwd: dirB });
    assert.equal(resolvedB.canonicalPath, realpathSync(join(dirB, binName)));

    // Calling dirB's binary with cwd=dirA must be denied against dirA's relative rule
    assert.throws(
      () => relPolicy.checkExec('rel.cross', join(dirB, binName), { env: process.env, cwd: dirA }),
      (err) => err?.code === 'EXEC_POLICY_DENIED',
    );

    // 2. rawCmd matches trimmed command
    const trimmed = resolveExecutable(`  ./${binName}  `, { env: process.env, cwd: dirA });
    assert.equal(trimmed?.rawCmd, `./${binName}`);

    // 3. --policy readonly combined with --allow-exec
    const roAllowed = await runProgram({
      code: `return await execTool('ro.ok', args.node, ['-e', 'process.stdout.write("ro-exec-ok")']);`,
      args: { node: process.execPath },
      config: { policy: 'readonly', allowExec: [EXEC_NAME] },
    });
    assert.equal(roAllowed.envelope.ok, true, JSON.stringify(roAllowed.envelope.error));
    assert.equal(roAllowed.envelope.result, 'ro-exec-ok');

    const roDenied = await runProgram({
      code: `return await execTool('ro.no', args.bin, []);`,
      args: { bin: join(dirA, binName) },
      config: { policy: 'readonly', allowExec: ['git'] },
    });
    assert.equal(roDenied.envelope.ok, false);
    assert.equal(roDenied.envelope.error.code, 'EXEC_POLICY_DENIED');

    // 4. QuickJS opts.cwd confinement rejects escapes and non-directories
    assert.equal(resolveConfinedQuickJSCwd('sub', dirA), realpathSync(sub));
    assert.equal(resolveConfinedQuickJSCwd('.', dirA), realpathSync(dirA));
    assert.throws(
      () => resolveConfinedQuickJSCwd('../b', dirA),
      (err) => err?.code === 'SANDBOX_ESCAPE_BLOCKED',
    );
    assert.throws(
      () => resolveConfinedQuickJSCwd(dirB, dirA),
      (err) => err?.code === 'SANDBOX_ESCAPE_BLOCKED',
    );
    assert.throws(
      () => resolveConfinedQuickJSCwd(join(dirA, binName), dirA),
      (err) => err?.code === 'SANDBOX_ESCAPE_BLOCKED',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
