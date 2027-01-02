import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN_MJS = join(REPO_ROOT, 'src', 'run.mjs');

function runNode(script, args = [], opts = {}) {
  const res = spawnSync(process.execPath, [script, ...args], {
    cwd: opts.cwd ?? REPO_ROOT,
    env: opts.env ?? isolatedEnv(opts.home ?? tmpdir()),
    input: opts.input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 20000,
  });
  const spawnFailure = res.error
    ? `\n[runNode error] ${res.error.message}`
    : (res.signal ? `\n[runNode signal] ${res.signal}` : '');
  return {
    status: res.status ?? 1,
    stdout: String(res.stdout ?? ''),
    stderr: `${String(res.stderr ?? '')}${spawnFailure}`,
  };
}

function writeStubBin(dir) {
  mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') {
    writeFileSync(join(dir, 'mcp-code-mode.cmd'), '@echo off\r\n', 'utf8');
  } else {
    const p = join(dir, 'mcp-code-mode');
    writeFileSync(p, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(p, 0o755);
  }
}

function isolatedEnv(home, { binDir = null, extra = {} } = {}) {
  const env = { ...process.env };
  delete env.CODEX_HOME;
  delete env.CODEMODE_ENFORCE;
  delete env.XDG_CONFIG_HOME;
  delete env.CLAUDE_CONFIG_DIR;
  delete env.NODE_OPTIONS;
  delete env.Path;
  env.HOME = home;
  env.USERPROFILE = home;
  env.CODEMODE_ENFORCE = '';
  if (binDir) {
    env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ''}`;
  }
  return { ...env, ...extra };
}

function makeWorkspace(prefix = 'cm-r11l-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const home = join(root, 'home');
  const cwd = join(root, 'cwd');
  const bin = join(root, 'bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeStubBin(bin);
  return { root, home, cwd, bin };
}

function cleanup(ws) {
  rmSync(ws.root, { recursive: true, force: true });
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function hookSettingsPath(home, host) {
  return host === 'claude'
    ? join(home, '.claude', 'settings.json')
    : join(home, '.codex', 'hooks.json');
}

test('R11l S4: init installs the hook in rewrite mode by default for claude and codex', () => {
  for (const host of ['claude', 'codex']) {
    const ws = makeWorkspace(`cm-r11l-rewrite-${host}-`);
    try {
      mkdirSync(join(ws.home, `.${host}`), { recursive: true });
      const env = isolatedEnv(ws.home, { binDir: ws.bin });
      const res = runNode(RUN_MJS, ['init', '--agents', host, '--no-direct-node'], { cwd: ws.cwd, env });
      assert.equal(res.status, 0, `${host}: ${res.stderr}${res.stdout}`);
      assert.match(res.stdout, /^init: ok$/m, `${host} summary must end with init: ok`);

      const settings = readJson(hookSettingsPath(ws.home, host));
      const group = settings.hooks.PreToolUse.find((g) => g.hooks?.some((h) => h.command?.includes('--hook-eval')));
      assert.equal(group.matcher, 'Bash');
      assert.equal(group.hooks[0].command, `mcp-code-mode --hook-eval ${host} --enforce-mode rewrite`);
      assert.match(group.hooks[0].command, /--enforce-mode rewrite$/);
    } finally {
      cleanup(ws);
    }
  }
});

test('R11l S4: init --no-enforce writes an advisory hook (no --enforce-mode) and exits 0', () => {
  for (const host of ['claude', 'codex']) {
    const ws = makeWorkspace(`cm-r11l-advisory-${host}-`);
    try {
      mkdirSync(join(ws.home, `.${host}`), { recursive: true });
      const env = isolatedEnv(ws.home, { binDir: ws.bin });
      const res = runNode(RUN_MJS, ['init', '--agents', host, '--no-enforce', '--no-direct-node'], { cwd: ws.cwd, env });
      assert.equal(res.status, 0, `${host}: ${res.stderr}${res.stdout}`);
      assert.match(res.stdout, /^init: ok$/m, `${host} summary must end with init: ok`);

      const settings = readJson(hookSettingsPath(ws.home, host));
      const group = settings.hooks.PreToolUse.find((g) => g.hooks?.some((h) => h.command?.includes('mcp-code-mode')));
      const command = group.hooks[0].command;
      assert.equal(command.includes('--enforce-mode'), false, `${host} advisory hook must not carry --enforce-mode`);
      assert.equal(command.includes('--hook-eval'), false, `${host} advisory hook must not enforce`);
    } finally {
      cleanup(ws);
    }
  }
});

test('R11l S4: init --no-enforce conflicts with an explicit --enforce-mode (usage error, exit 2)', () => {
  const ws = makeWorkspace('cm-r11l-conflict-');
  try {
    mkdirSync(join(ws.home, '.claude'), { recursive: true });
    const env = isolatedEnv(ws.home, { binDir: ws.bin });
    for (const mode of ['deny', 'rewrite']) {
      const res = runNode(
        RUN_MJS,
        ['init', '--agents', 'claude', '--no-enforce', '--enforce-mode', mode, '--no-direct-node'],
        { cwd: ws.cwd, env },
      );
      assert.equal(res.status, 2, `${mode}: ${res.stderr}${res.stdout}`);
      assert.match(res.stderr, /\[codemode\] .*--no-enforce.*--enforce-mode/);
      assert.match(res.stderr, /Run "mcp-code-mode --help" for usage\./);
      assert.equal(existsSync(join(ws.home, '.claude', 'settings.json')), false, 'rejected input must write nothing');
    }
  } finally {
    cleanup(ws);
  }
});

test('R11l S4: init --enforce-mode deny still wins over the rewrite default', () => {
  const ws = makeWorkspace('cm-r11l-deny-');
  try {
    mkdirSync(join(ws.home, '.claude'), { recursive: true });
    const env = isolatedEnv(ws.home, { binDir: ws.bin });
    const res = runNode(
      RUN_MJS,
      ['init', '--agents', 'claude', '--enforce-mode', 'deny', '--json', '--no-direct-node'],
      { cwd: ws.cwd, env },
    );
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    const claude = report.results[0];
    assert.equal(claude.probe.status, 'verified');
    assert.equal(claude.probe.liveProbe.decision, 'deny');
    const settings = readJson(join(ws.home, '.claude', 'settings.json'));
    assert.equal(settings.hooks.PreToolUse[0].hooks[0].command, 'mcp-code-mode --hook-eval claude');
  } finally {
    cleanup(ws);
  }
});

test('R11l S2: init --agents pi installs and enables the guard for pi and gentle-shell, and a fresh load rewrites node --test', async () => {
  const ws = makeWorkspace('cm-r11l-guard-pi-');
  try {
    mkdirSync(join(ws.home, '.pi'), { recursive: true });
    const env = isolatedEnv(ws.home, { binDir: ws.bin });
    const res = runNode(RUN_MJS, ['init', '--agents', 'pi', '--json', '--no-direct-node'], { cwd: ws.cwd, env });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    const piResult = report.results.find((r) => r.target === 'pi');
    assert.equal(piResult.guard.status, 'added');
    assert.equal(piResult.probe.status, 'verified');

    const piFile = join(ws.home, '.pi', 'agent', 'extensions', 'mcp-code-mode-guard.js');
    const gsFile = join(ws.home, '.gentle-shell', 'agent', 'extensions', 'mcp-code-mode-guard.js');
    assert.ok(existsSync(piFile), 'pi guard must be installed');
    assert.ok(existsSync(gsFile), 'gentle-shell guard must be installed');
    assert.match(readFileSync(gsFile, 'utf8'), /codemode-guard-config \{"enforce":true,"enforceMode":"rewrite"\}/);

    // Declare temp home as ESM so Node.js 20.10.0 loads the installed .js guard as a module.
    writeFileSync(join(ws.home, 'package.json'), '{"type":"module"}\n', 'utf8');
    // Fresh Pi/Gentle Shell session: load the installed file and fire a bash tool_call.
    const mod = await import(pathToFileURL(gsFile).href + `?t=${Date.now()}${Math.random()}`);
    const handlers = [];
    mod.default({ on: (name, fn) => handlers.push({ name, fn }) });
    assert.equal(handlers[0].name, 'tool_call');
    const event = { toolName: 'bash', input: { command: 'node --test test/x.mjs' } };
    const results = handlers.map((h) => h.fn(event)).filter((r) => r !== undefined);
    assert.deepEqual(results, []);
    assert.equal(event.input.command, 'mcp-code-mode test -- node --test test/x.mjs');

    const second = runNode(RUN_MJS, ['init', '--agents', 'pi', '--json', '--no-direct-node'], { cwd: ws.cwd, env });
    assert.equal(second.status, 0, second.stderr + second.stdout);
    assert.equal(JSON.parse(second.stdout).results.find((r) => r.target === 'pi').guard.status, 'ok');
  } finally {
    cleanup(ws);
  }
});

test('R11l S2: init --agents gentle-shell installs the guard for both Pi-style harnesses and honours --no-enforce', () => {
  const ws = makeWorkspace('cm-r11l-guard-gs-');
  try {
    mkdirSync(join(ws.home, '.gentle-shell'), { recursive: true });
    const env = isolatedEnv(ws.home, { binDir: ws.bin });
    const res = runNode(RUN_MJS, ['init', '--agents', 'gentle-shell', '--no-enforce', '--json', '--no-direct-node'], { cwd: ws.cwd, env });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    const result = report.results.find((r) => r.target === 'gentle-shell');
    assert.equal(result.guard.status, 'added');
    assert.equal(result.probe.status, 'advisory-only');
    assert.ok(existsSync(join(ws.home, '.pi', 'agent', 'extensions', 'mcp-code-mode-guard.js')));
    const gsFile = join(ws.home, '.gentle-shell', 'agent', 'extensions', 'mcp-code-mode-guard.js');
    assert.ok(existsSync(gsFile));
    assert.match(readFileSync(gsFile, 'utf8'), /codemode-guard-config \{"enforce":false,"enforceMode":"rewrite"\}/);
  } finally {
    cleanup(ws);
  }
});

test('R11l S2: init --agents pi --dry-run lists both guard targets and writes nothing', () => {
  const ws = makeWorkspace('cm-r11l-guard-dry-');
  try {
    mkdirSync(join(ws.home, '.pi'), { recursive: true });
    const env = isolatedEnv(ws.home, { binDir: ws.bin });
    const res = runNode(RUN_MJS, ['init', '--agents', 'pi', '--dry-run', '--json', '--no-direct-node'], { cwd: ws.cwd, env });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    const result = report.results.find((r) => r.target === 'pi');
    assert.equal(result.guard.status, 'would-add');
    assert.deepEqual(
      result.guardTargets.map((g) => [g.target, g.status]),
      [['pi', 'would-add'], ['gentle-shell', 'would-add']],
    );
    assert.ok(result.guardTargets.every((g) => g.path.includes('extensions') && g.written === false));
    assert.match(report.summary[0], /guardTargets=pi:would-add,gentle-shell:would-add/);
    assert.equal(existsSync(join(ws.home, '.pi', 'agent', 'extensions', 'mcp-code-mode-guard.js')), false);
    assert.equal(existsSync(join(ws.home, '.gentle-shell', 'agent', 'extensions', 'mcp-code-mode-guard.js')), false);

    const text = runNode(RUN_MJS, ['init', '--agents', 'pi', '--dry-run', '--no-direct-node'], { cwd: ws.cwd, env });
    assert.equal(text.status, 0, text.stderr + text.stdout);
    assert.match(text.stdout, /guardTargets=pi:would-add,gentle-shell:would-add/);
  } finally {
    cleanup(ws);
  }
});

test('R11l S2: init --agents pi reports a sibling guard failure as guardSibling without failing the requested host', () => {
  const ws = makeWorkspace('cm-r11l-guard-sibling-');
  try {
    mkdirSync(join(ws.home, '.pi'), { recursive: true });
    mkdirSync(join(ws.home, '.gentle-shell', 'agent'), { recursive: true });
    // Make the sibling extensions path a file so writing the gentle-shell guard fails.
    writeFileSync(join(ws.home, '.gentle-shell', 'agent', 'extensions'), 'not a directory\n', 'utf8');
    const env = isolatedEnv(ws.home, { binDir: ws.bin });
    const res = runNode(RUN_MJS, ['init', '--agents', 'pi', '--json', '--no-direct-node'], { cwd: ws.cwd, env });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    const result = report.results.find((r) => r.target === 'pi');
    assert.equal(result.ok, true);
    assert.equal(result.guard.status, 'added');
    assert.equal(result.probe.status, 'verified');
    assert.equal(result.guardSibling?.target, 'gentle-shell');
    assert.equal(result.guardSibling?.code, 'GUARD_SIBLING_FAILED');
    assert.equal(result.guardSibling?.status, 'failed');
    assert.equal(report.warnings?.[0]?.code, 'GUARD_SIBLING_FAILED');
    assert.equal(report.warnings?.[0]?.target, 'gentle-shell');
    assert.match(report.summary[0], /guardSibling=gentle-shell:failed/);
    assert.ok(existsSync(join(ws.home, '.pi', 'agent', 'extensions', 'mcp-code-mode-guard.js')));
  } finally {
    cleanup(ws);
  }
});

test('R11l S2: init --dry-run treats an existing differing guard as a --force conflict and reports guardTargets', () => {
  const ws = makeWorkspace('cm-r11l-guard-conflict-');
  try {
    mkdirSync(join(ws.home, '.pi', 'agent', 'extensions'), { recursive: true });
    const piGuard = join(ws.home, '.pi', 'agent', 'extensions', 'mcp-code-mode-guard.js');
    writeFileSync(piGuard, '// old guard\n', 'utf8');
    const env = isolatedEnv(ws.home, { binDir: ws.bin });

    const blocked = runNode(RUN_MJS, ['init', '--agents', 'pi', '--dry-run', '--json', '--no-direct-node'], { cwd: ws.cwd, env });
    const blockedReport = JSON.parse(blocked.stdout);
    assert.equal(blockedReport.ok, false);
    const blockedResult = blockedReport.results.find((r) => r.target === 'pi');
    assert.equal(blockedResult.guard.status, 'differs');
    assert.equal(blockedResult.guard.requiresForce, true);
    assert.equal(blockedResult.guard.ok, false);
    assert.deepEqual(
      blockedResult.guardTargets.map((g) => [g.target, g.status, g.ok]),
      [['pi', 'differs', false], ['gentle-shell', 'would-add', true]],
    );
    assert.equal(blockedReport.summary.at(-1), 'init: would require --force');
    assert.equal(readFileSync(piGuard, 'utf8'), '// old guard\n');

    const forced = runNode(RUN_MJS, ['init', '--agents', 'pi', '--dry-run', '--force', '--json', '--no-direct-node'], { cwd: ws.cwd, env });
    const forcedReport = JSON.parse(forced.stdout);
    assert.equal(forcedReport.ok, true);
    assert.equal(forcedReport.summary.at(-1), 'init: ok');
    assert.deepEqual(
      forcedReport.results.find((r) => r.target === 'pi').guardTargets.map((g) => [g.target, g.status]),
      [['pi', 'would-update'], ['gentle-shell', 'would-add']],
    );
    assert.equal(readFileSync(piGuard, 'utf8'), '// old guard\n');
  } finally {
    cleanup(ws);
  }
});

test('R11l S4: help documents --no-enforce and the rewrite default, short --help stays <= 2400 chars', () => {
  const short = runNode(RUN_MJS, ['--help']);
  assert.equal(short.status, 0, short.stderr);
  assert.match(short.stdout, /--no-enforce/);
  assert.match(short.stdout, /rewrite default/);
  assert.ok(short.stdout.length <= 2400, `--help output is ${short.stdout.length} chars (limit 2400)`);

  const all = runNode(RUN_MJS, ['--help-all']);
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /mcp-code-mode init [^\n]*--no-enforce/);
  assert.match(all.stdout, /rewrite mode by default/);
});
