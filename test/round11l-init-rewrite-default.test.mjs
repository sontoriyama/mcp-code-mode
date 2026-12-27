import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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
