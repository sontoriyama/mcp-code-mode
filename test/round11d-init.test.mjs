import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  evaluatePreToolUseHook,
  renderHookConfig,
} from '../src/hook-enforce.mjs';
import { renderSlimSkill } from '../src/skills-source.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN_MJS = join(REPO_ROOT, 'src', 'run.mjs');
const CLI_MJS = join(REPO_ROOT, 'src', 'cli.mjs');
const PKG = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));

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

function makeWorkspace(prefix = 'cm-r11d-') {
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

test('R11d S4/S6: rewrite/deny messages carry the bypass hint and enforce matcher stays literal Bash', () => {
  const payload = JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
  });

  const rewritten = evaluatePreToolUseHook('codex', payload, { mode: 'rewrite', env: {} });
  assert.equal(rewritten.exitCode, 0);
  const expectedRewrite = 'Rewrote noisy test command to: mcp-code-mode test -- npm test (set CODEMODE_ENFORCE=0 to bypass).';
  assert.equal(rewritten.output.systemMessage, expectedRewrite);
  assert.equal(
    rewritten.output.hookSpecificOutput.additionalContext,
    `${expectedRewrite} mcp-code-mode filters noisy output before harness caps (Claude >25k tok/50k chars, Codex ~10k tok) and saves redacted searchable spill. Set CODEMODE_ENFORCE=0 (or off/false/no) to bypass.`,
  );
  assert.equal(rewritten.output.hookSpecificOutput.permissionDecision, 'allow');
  assert.equal(rewritten.output.hookSpecificOutput.updatedInput.command, 'mcp-code-mode test -- npm test');

  const claudeRewrite = evaluatePreToolUseHook('claude', payload, { mode: 'rewrite', env: {} });
  assert.equal(
    claudeRewrite.output.hookSpecificOutput.additionalContext.split(' mcp-code-mode filters')[0],
    expectedRewrite,
  );

  const denied = evaluatePreToolUseHook('codex', payload, { mode: 'deny', env: {} });
  assert.equal(denied.exitCode, 2);
  assert.equal(
    denied.output.systemMessage,
    'Noisy test command intercepted by mcp-code-mode enforce. Re-run via: mcp-code-mode test -- npm test (set CODEMODE_ENFORCE=0 to bypass).',
  );
  assert.equal(denied.output.hookSpecificOutput.permissionDecisionReason, denied.output.systemMessage);

  for (const value of ['0', 'off', 'false', 'no']) {
    assert.deepEqual(
      evaluatePreToolUseHook('codex', payload, { mode: 'deny', env: { CODEMODE_ENFORCE: value } }),
      { exitCode: 0, output: null },
    );
  }

  // Enforce snippets never use a wildcard matcher; advisory claude/gemini snippets are byte-identical.
  for (const target of ['claude', 'codex']) {
    const snippet = renderHookConfig(target, { enforce: true });
    const parsed = JSON.parse(snippet);
    assert.equal(parsed.hooks.PreToolUse.length, 1);
    assert.equal(parsed.hooks.PreToolUse[0].matcher, 'Bash');
    assert.equal(parsed.hooks.PreToolUse[0].matcher.includes('*'), false);
    assert.doesNotMatch(snippet, /"matcher"\s*:\s*"(?:\*|\.\*)"/);
    assert.match(parsed.hooks.PreToolUse[0].hooks[0].command, /^mcp-code-mode --hook-eval (?:claude|codex)$/);
  }
  const advisoryClaude = JSON.parse(renderHookConfig('claude'));
  assert.equal(advisoryClaude.hooks.PreToolUse[0].matcher, 'Bash|mcp__.*');
  assert.equal(advisoryClaude.hooks.PreToolUse[0].hooks[0].command.includes('--hook-eval'), false);
  const advisoryGemini = JSON.parse(renderHookConfig('gemini'));
  assert.equal(advisoryGemini.hooks.PreToolUse[0].matcher, 'run_shell_command|mcp_.*');
  assert.equal(advisoryGemini.hooks.PreToolUse[0].hooks[0].name, 'mcp-code-mode-advisory');
  assert.equal(advisoryGemini.hooks.PreToolUse[0].hooks[0].command.includes('--hook-eval'), false);
});

test('R11d S1: init subcommand parses, rejects positionals, and is documented in help', () => {
  const help = runNode(RUN_MJS, ['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /mcp-code-mode init/);
  const helpAll = runNode(RUN_MJS, ['--help-all']);
  assert.equal(helpAll.status, 0);
  assert.match(helpAll.stdout, /mcp-code-mode init/);
  assert.match(helpAll.stdout, /--enforce-mode/);
  assert.match(helpAll.stdout, /--json/);

  const extra = runNode(RUN_MJS, ['init', 'extra']);
  assert.equal(extra.status, 2);
  assert.match(extra.stderr, /init does not take positional arguments/);

  const badMode = runNode(RUN_MJS, ['init', '--enforce-mode', 'bogus']);
  assert.equal(badMode.status, 2);
  assert.match(badMode.stderr, /unknown --enforce-mode: bogus/);

  const badFlag = runNode(RUN_MJS, ['init', '--agents']);
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /--agents requires/);
});

test('R11d S1: init rejects program flags instead of letting them override the init mode', () => {
  const cases = [
    [['init', '-e', 'x'], /--code cannot be combined with init/],
    [['init', '--code', 'x'], /--code cannot be combined with init/],
    [['init', '--code=x'], /--code cannot be combined with init/],
    [['init', '--body-file', 'f.js'], /--body-file cannot be combined with init/],
    [['init', '--body-file=f.js'], /--body-file cannot be combined with init/],
    [['init', '-'], /--stdin cannot be combined with init/],
    [['init', '--stdin'], /--stdin cannot be combined with init/],
  ];
  for (const [args, pattern] of cases) {
    const res = runNode(RUN_MJS, args);
    assert.equal(res.status, 2, `${args.join(' ')} should exit 2: ${res.stdout}${res.stderr}`);
    assert.match(res.stderr, pattern, `${args.join(' ')} stderr`);
    assert.match(res.stderr, /Run "mcp-code-mode --help" for usage\./);
  }
});

test('R11d S1 package bin points at the cli dispatcher while run.mjs stays directly runnable', () => {
  assert.equal(PKG.bin['mcp-code-mode'], 'src/cli.mjs');
  assert.equal(existsSync(CLI_MJS), true);
  const version = runNode(RUN_MJS, ['--version']);
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), PKG.version);
});

test('R11d S5: cli.mjs fast path matches run.mjs --hook-eval and dispatches other commands to run.mjs', () => {
  const noisy = JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
  });
  const ws = makeWorkspace('cm-r11d-parity-');
  try {
    const env = isolatedEnv(ws.home, { binDir: ws.bin, extra: { CODEMODE_ENFORCE: '' } });

    for (const args of [['--hook-eval', 'claude'], ['--hook-eval=claude'], ['--hook-eval', 'codex'], ['--hook-eval', 'codex', '--enforce-mode', 'rewrite']]) {
      const fast = runNode(CLI_MJS, args, { cwd: ws.cwd, env, input: noisy });
      const slow = runNode(RUN_MJS, args, { cwd: ws.cwd, env, input: noisy });
      assert.equal(fast.status, slow.status, `${args.join(' ')} exit code mismatch`);
      assert.equal(fast.stdout, slow.stdout, `${args.join(' ')} stdout mismatch`);
      assert.ok(fast.stdout.length > 0);
    }

    // Bypass parity: no stdout, exit 0, for both the fast entry and run.mjs.
    const bypassEnv = isolatedEnv(ws.home, { binDir: ws.bin, extra: { CODEMODE_ENFORCE: '0' } });
    for (const entry of [CLI_MJS, RUN_MJS]) {
      const bypass = runNode(entry, ['--hook-eval', 'codex'], { cwd: ws.cwd, env: bypassEnv, input: noisy });
      assert.equal(bypass.status, 0);
      assert.equal(bypass.stdout, '');
    }

    // Unknown target and invalid mode error messages match run.mjs. A value-taking flag whose
    // next token starts with '-' must fall back to run.mjs so the baseline error text is kept.
    for (const args of [
      ['--hook-eval', 'gemini'],
      ['--hook-eval', 'claude', '--enforce-mode', 'bogus'],
      ['--hook-eval'],
      ['--hook-eval', 'claude', '--compact'],
      ['--hook-eval', 'claude', '--enforce-mode', '--help'],
      ['--hook-eval', '--help'],
    ]) {
      const fast = runNode(CLI_MJS, args, { cwd: ws.cwd, env, input: noisy });
      const slow = runNode(RUN_MJS, args, { cwd: ws.cwd, env, input: noisy });
      assert.equal(fast.status, 2, `${args.join(' ')} should exit 2`);
      assert.equal(fast.status, slow.status);
      assert.equal(fast.stderr, slow.stderr, `${args.join(' ')} stderr mismatch`);
    }

    // Non-hook arguments dispatch through run.mjs.
    const fastVersion = runNode(CLI_MJS, ['--version'], { cwd: ws.cwd, env });
    const slowVersion = runNode(RUN_MJS, ['--version'], { cwd: ws.cwd, env });
    assert.equal(fastVersion.status, 0);
    assert.equal(fastVersion.stdout, slowVersion.stdout);
    assert.equal(fastVersion.stdout.trim(), PKG.version);

    // stdin cap is identical (256 KiB) for the fast path.
    const big = 'x'.repeat(300 * 1024);
    const fastBig = runNode(CLI_MJS, ['--hook-eval', 'claude'], { cwd: ws.cwd, env, input: big });
    const slowBig = runNode(RUN_MJS, ['--hook-eval', 'claude'], { cwd: ws.cwd, env, input: big });
    assert.equal(fastBig.status, slowBig.status);
    assert.match(fastBig.stderr, /stdin exceeds limit of 262144 bytes/);
  } finally {
    cleanup(ws);
  }
});

test('R11d S2/S3: init writes MCP, slim skill, hook and probe per host, idempotently', () => {
  const ws = makeWorkspace();
  try {
    // Seed unrelated keys and an unrelated hook group; init must preserve both.
    mkdirSync(join(ws.home, '.claude'), { recursive: true });
    writeFileSync(
      join(ws.home, '.claude', 'settings.json'),
      JSON.stringify({
        theme: 'dark',
        hooks: { PreToolUse: [{ matcher: 'Read', hooks: [{ type: 'command', command: 'echo keep' }] }] },
      }, null, 2) + '\n',
      'utf8',
    );
    const env = isolatedEnv(ws.home, { binDir: ws.bin });

    const first = runNode(RUN_MJS, ['init', '--agents', 'claude,codex,gemini', '--json', '--no-direct-node'], { cwd: ws.cwd, env });
    assert.equal(first.status, 0, first.stderr + first.stdout);
    const report = JSON.parse(first.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.dryRun, false);
    assert.equal(Object.hasOwn(report, 'hosts'), false, 'report must not carry the redundant hosts alias');
    assert.deepEqual(report.results.map((r) => r.target), ['claude', 'codex', 'gemini']);
    const byHost = Object.fromEntries(report.results.map((r) => [r.target, r]));

    // MCP entries
    const claudeMcp = readJson(join(ws.home, '.claude.json'));
    assert.equal(claudeMcp.mcpServers.codemode.command, 'mcp-code-mode');
    assert.deepEqual(claudeMcp.mcpServers.codemode.args, ['--serve-mcp']);
    const codexToml = readFileSync(join(ws.home, '.codex', 'config.toml'), 'utf8');
    assert.match(codexToml, /\[mcp_servers\.codemode\]/);
    assert.match(codexToml, /args = \["--serve-mcp"\]/);
    const geminiSettings = readJson(join(ws.home, '.gemini', 'settings.json'));
    assert.deepEqual(geminiSettings.mcpServers.codemode, { command: 'mcp-code-mode', args: ['--serve-mcp'] });

    // Slim skills: claude and codex only. Gemini gets no skill because ~/.gemini/skills/mcp-code-mode
    // is antigravity's FULL skill location (a slim skill there would fail --doctor --skills strict).
    for (const host of ['claude', 'codex']) {
      const skillPath = join(ws.home, `.${host}`, 'skills', 'mcp-code-mode', 'SKILL.md');
      assert.equal(existsSync(skillPath), true, `${host} slim skill missing`);
      assert.equal(readFileSync(skillPath, 'utf8'), renderSlimSkill(host));
      assert.equal(byHost[host].skill.status, 'written');
      assert.equal(byHost[host].skill.path, skillPath);
    }
    assert.equal(byHost.gemini.skill.status, 'unsupported');
    assert.equal(byHost.gemini.skill.ok, true);
    assert.equal(byHost.gemini.skill.path, null);
    assert.equal(byHost.gemini.skill.written, false);
    assert.match(byHost.gemini.skill.message, /no skill for gemini/);
    assert.equal(existsSync(join(ws.home, '.gemini', 'skills')), false, 'init must not create ~/.gemini/skills');

    // Claude hook: merged into existing settings, preserving theme and unrelated hook group.
    const claudeSettings = readJson(join(ws.home, '.claude', 'settings.json'));
    assert.equal(claudeSettings.theme, 'dark');
    assert.equal(claudeSettings.hooks.PreToolUse[0].matcher, 'Read');
    const claudeHookGroup = claudeSettings.hooks.PreToolUse.find((g) => g.hooks?.some((h) => h.command?.includes('--hook-eval claude')));
    assert.deepEqual(claudeHookGroup, {
      matcher: 'Bash',
      hooks: [{ type: 'command', command: 'mcp-code-mode --hook-eval claude --enforce-mode rewrite' }],
    });
    assert.equal(byHost.claude.hook.status, 'added');
    assert.equal(byHost.claude.mcp.status, 'added');
    assert.equal(byHost.claude.probe.status, 'verified');

    // Codex hook
    const codexHooks = readJson(join(ws.home, '.codex', 'hooks.json'));
    assert.deepEqual(codexHooks.hooks.PreToolUse[0], {
      matcher: 'Bash',
      hooks: [{ type: 'command', command: 'mcp-code-mode --hook-eval codex --enforce-mode rewrite' }],
    });
    assert.equal(byHost.codex.hook.status, 'added');
    assert.equal(byHost.codex.probe.status, 'verified');

    // Gemini advisory hook (never enforce) and same settings file keeps mcpServers
    const geminiAfter = readJson(join(ws.home, '.gemini', 'settings.json'));
    assert.deepEqual(
      geminiAfter.hooks.PreToolUse[0],
      JSON.parse(renderHookConfig('gemini')).hooks.PreToolUse[0],
    );
    assert.deepEqual(geminiAfter.mcpServers.codemode, { command: 'mcp-code-mode', args: ['--serve-mcp'] });
    assert.equal(byHost.gemini.hook.status, 'advisory');
    assert.equal(byHost.gemini.probe.status, 'advisory-only');
    assert.equal(byHost.gemini.hook.path, join(ws.home, '.gemini', 'settings.json'));

    assert.deepEqual(report.summary, [
      'claude: mcp=added skill=written hook=added probe=verified',
      'codex: mcp=added skill=written hook=added probe=verified',
      'gemini: mcp=added skill=unsupported hook=advisory probe=advisory-only',
      'init: ok',
    ]);

    // Snapshot files and backups, then run a second time: idempotent, no writes, no new backups.
    const snapshot = [
      join(ws.home, '.claude.json'),
      join(ws.home, '.codex', 'config.toml'),
      join(ws.home, '.gemini', 'settings.json'),
      join(ws.home, '.claude', 'settings.json'),
      join(ws.home, '.codex', 'hooks.json'),
      join(ws.home, '.claude', 'skills', 'mcp-code-mode', 'SKILL.md'),
      join(ws.home, '.codex', 'skills', 'mcp-code-mode', 'SKILL.md'),
    ].map((p) => [p, readFileSync(p, 'utf8')]);
    const allFiles = () => {
      const out = [];
      const walk = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else out.push(full);
        }
      };
      walk(ws.home);
      return out;
    };
    const backupsBefore = allFiles().filter((f) => f.includes('.bak-')).length;

    const second = runNode(RUN_MJS, ['init', '--agents', 'claude,codex,gemini', '--json', '--no-direct-node'], { cwd: ws.cwd, env });
    assert.equal(second.status, 0, second.stderr + second.stdout);
    const secondReport = JSON.parse(second.stdout);
    assert.equal(secondReport.ok, true);
    const secondByHost = Object.fromEntries(secondReport.results.map((r) => [r.target, r]));
    assert.equal(secondByHost.claude.mcp.status, 'ok');
    assert.equal(secondByHost.claude.skill.status, 'ok');
    assert.equal(secondByHost.claude.hook.status, 'ok');
    assert.equal(secondByHost.claude.probe.status, 'verified');
    assert.equal(secondByHost.codex.mcp.status, 'ok');
    assert.equal(secondByHost.codex.skill.status, 'ok');
    assert.equal(secondByHost.codex.hook.status, 'ok');
    assert.equal(secondByHost.codex.probe.status, 'verified');
    assert.equal(secondByHost.gemini.mcp.status, 'ok');
    assert.equal(secondByHost.gemini.skill.status, 'unsupported');
    assert.equal(secondByHost.gemini.hook.status, 'advisory');
    assert.equal(secondByHost.gemini.probe.status, 'advisory-only');
    assert.equal(secondReport.summary.at(-1), 'init: ok');
    for (const [path, content] of snapshot) assert.equal(readFileSync(path, 'utf8'), content, `${path} changed on idempotent rerun`);
    assert.equal(allFiles().filter((f) => f.includes('.bak-')).length, backupsBefore, 'idempotent rerun must not add backups');
  } finally {
    cleanup(ws);
  }
});

test('R11d S2: init --enforce-mode rewrite writes the mode suffix and probe verifies rewrite', () => {
  const ws = makeWorkspace();
  try {
    mkdirSync(join(ws.home, '.claude'), { recursive: true });
    const env = isolatedEnv(ws.home, { binDir: ws.bin });
    const res = runNode(
      RUN_MJS,
      ['init', '--agents', 'claude', '--enforce-mode', 'rewrite', '--json', '--no-direct-node'],
      { cwd: ws.cwd, env },
    );
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const report = JSON.parse(res.stdout);
    const claude = report.results[0];
    assert.equal(claude.hook.status, 'added');
    assert.equal(claude.probe.status, 'verified');
    assert.equal(claude.probe.liveProbe.decision, 'rewrite');
    const settings = readJson(join(ws.home, '.claude', 'settings.json'));
    assert.equal(settings.hooks.PreToolUse[0].hooks[0].command, 'mcp-code-mode --hook-eval claude --enforce-mode rewrite');
  } finally {
    cleanup(ws);
  }
});

test('R11d S2/S3: init conflict handling (--force), skill conflicts, backups, and --dry-run', () => {
  const ws = makeWorkspace();
  try {
    mkdirSync(join(ws.home, '.claude'), { recursive: true });
    const env = isolatedEnv(ws.home, { binDir: ws.bin });
    const conflictingHook = JSON.stringify({
      keep: true,
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'node custom.mjs --hook-eval claude' }] },
        ],
      },
    }, null, 2) + '\n';
    writeFileSync(join(ws.home, '.claude', 'settings.json'), conflictingHook, 'utf8');
    const skillPath = join(ws.home, '.claude', 'skills', 'mcp-code-mode', 'SKILL.md');
    mkdirSync(join(ws.home, '.claude', 'skills', 'mcp-code-mode'), { recursive: true });
    writeFileSync(skillPath, 'custom old skill\n', 'utf8');

    const blocked = runNode(RUN_MJS, ['init', '--agents', 'claude', '--json', '--no-direct-node'], { cwd: ws.cwd, env });
    assert.equal(blocked.status, 1, blocked.stderr + blocked.stdout);
    const blockedReport = JSON.parse(blocked.stdout);
    assert.equal(blockedReport.ok, false);
    const host = blockedReport.results[0];
    assert.equal(host.hook.status, 'differs');
    assert.equal(host.skill.status, 'differs');
    assert.equal(readFileSync(join(ws.home, '.claude', 'settings.json'), 'utf8'), conflictingHook);
    assert.equal(readFileSync(skillPath, 'utf8'), 'custom old skill\n');
    assert.match(blockedReport.summary[0], /skill=differs/);
    assert.match(blockedReport.summary[0], /hook=differs/);
    assert.equal(blockedReport.summary.at(-1), 'init: failed');

    const forced = runNode(RUN_MJS, ['init', '--agents', 'claude', '--json', '--force', '--no-direct-node'], { cwd: ws.cwd, env });
    assert.equal(forced.status, 0, forced.stderr + forced.stdout);
    const forcedReport = JSON.parse(forced.stdout);
    assert.equal(forcedReport.ok, true);
    const forcedHost = forcedReport.results[0];
    assert.equal(forcedHost.hook.status, 'updated');
    assert.equal(forcedHost.skill.status, 'written');
    assert.ok(forcedHost.hook.backup && existsSync(forcedHost.hook.backup));
    assert.ok(forcedHost.skill.backup && existsSync(forcedHost.skill.backup));
    const forcedSettings = readJson(join(ws.home, '.claude', 'settings.json'));
    assert.equal(forcedSettings.keep, true);
    assert.deepEqual(forcedSettings.hooks.PreToolUse, [{
      matcher: 'Bash',
      hooks: [{ type: 'command', command: 'mcp-code-mode --hook-eval claude --enforce-mode rewrite' }],
    }]);
    assert.equal(readFileSync(skillPath, 'utf8'), renderSlimSkill('claude'));

    // --dry-run writes nothing anywhere (new isolated home).
    const dry = makeWorkspace('cm-r11d-dry-');
    try {
      mkdirSync(join(dry.home, '.claude'), { recursive: true });
      const dryEnv = isolatedEnv(dry.home, { binDir: dry.bin });
      const dryRes = runNode(RUN_MJS, ['init', '--agents', 'claude', '--dry-run', '--json', '--no-direct-node'], { cwd: dry.cwd, env: dryEnv });
      assert.equal(dryRes.status, 0, dryRes.stderr + dryRes.stdout);
      const dryReport = JSON.parse(dryRes.stdout);
      assert.equal(dryReport.ok, true);
      assert.equal(dryReport.dryRun, true);
      const dryHost = dryReport.results[0];
      assert.equal(dryHost.mcp.status, 'added');
      assert.equal(dryHost.mcp.written, false);
      assert.equal(dryHost.skill.status, 'written');
      assert.equal(dryHost.skill.written, false);
      assert.equal(dryHost.hook.status, 'added');
      assert.equal(dryHost.hook.written, false);
      assert.equal(dryHost.probeSkipped, true);
      assert.equal(existsSync(join(dry.home, '.claude.json')), false);
      assert.equal(existsSync(join(dry.home, '.claude', 'settings.json')), false);
      assert.equal(existsSync(join(dry.home, '.claude', 'skills', 'mcp-code-mode', 'SKILL.md')), false);
      assert.equal(readdirSync(dry.home).filter((f) => f.includes('.bak-')).length, 0);

      // Default stdout is one summary line per host plus the final status line.
      const textRes = runNode(RUN_MJS, ['init', '--agents', 'claude', '--dry-run', '--no-direct-node'], { cwd: dry.cwd, env: dryEnv });
      assert.equal(textRes.status, 0, textRes.stderr + textRes.stdout);
      assert.deepEqual(textRes.stdout.trim().split(/\r?\n/), [
        'claude: mcp=would-add skill=would-write hook=would-add probe=skipped(not-installed)',
        'init: ok',
      ]);
    } finally {
      cleanup(dry);
    }
  } finally {
    cleanup(ws);
  }
});

test('R11d S2: init --force conflict coverage for codex, gemini stays advisory with no skill', () => {
  const ws = makeWorkspace('cm-r11d-codex-');
  try {
    mkdirSync(join(ws.home, '.codex'), { recursive: true });
    mkdirSync(join(ws.home, '.gemini'), { recursive: true });
    const env = isolatedEnv(ws.home, { binDir: ws.bin });
    const conflictingHook = JSON.stringify({
      keep: true,
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'node custom.mjs --hook-eval codex' }] },
        ],
      },
    }, null, 2) + '\n';
    const codexHooksPath = join(ws.home, '.codex', 'hooks.json');
    writeFileSync(codexHooksPath, conflictingHook, 'utf8');

    const blocked = runNode(
      RUN_MJS,
      ['init', '--agents', 'codex,gemini', '--json', '--no-direct-node'],
      { cwd: ws.cwd, env },
    );
    assert.equal(blocked.status, 1, blocked.stderr + blocked.stdout);
    const blockedReport = JSON.parse(blocked.stdout);
    assert.equal(blockedReport.ok, false);
    const blockedByHost = Object.fromEntries(blockedReport.results.map((r) => [r.target, r]));
    assert.equal(blockedByHost.codex.hook.status, 'differs');
    assert.match(blockedByHost.codex.hook.message, /--force/);
    assert.equal(readFileSync(codexHooksPath, 'utf8'), conflictingHook);
    // gemini stays advisory (never enforce) and still gets no skill.
    assert.equal(blockedByHost.gemini.hook.status, 'advisory');
    assert.equal(blockedByHost.gemini.skill.status, 'unsupported');
    assert.equal(existsSync(join(ws.home, '.gemini', 'skills')), false);
    assert.equal(blockedReport.summary.at(-1), 'init: failed');

    const forced = runNode(
      RUN_MJS,
      ['init', '--agents', 'codex,gemini', '--json', '--force', '--no-direct-node'],
      { cwd: ws.cwd, env },
    );
    assert.equal(forced.status, 0, forced.stderr + forced.stdout);
    const forcedReport = JSON.parse(forced.stdout);
    assert.equal(forcedReport.ok, true);
    const forcedByHost = Object.fromEntries(forcedReport.results.map((r) => [r.target, r]));
    assert.equal(forcedByHost.codex.hook.status, 'updated');
    assert.ok(forcedByHost.codex.hook.backup && existsSync(forcedByHost.codex.hook.backup));
    const forcedHooks = readJson(codexHooksPath);
    assert.equal(forcedHooks.keep, true);
    assert.deepEqual(forcedHooks.hooks.PreToolUse, [{
      matcher: 'Bash',
      hooks: [{ type: 'command', command: 'mcp-code-mode --hook-eval codex --enforce-mode rewrite' }],
    }]);
    assert.equal(forcedByHost.gemini.hook.status, 'advisory');
    assert.equal(forcedByHost.gemini.skill.status, 'unsupported');
    assert.equal(existsSync(join(ws.home, '.gemini', 'skills')), false);
  } finally {
    cleanup(ws);
  }
});

test('R11d S2: init refuses to write through a symlinked host settings file', (t) => {
  const ws = makeWorkspace('cm-r11d-symlink-');
  try {
    mkdirSync(join(ws.home, '.claude'), { recursive: true });
    const realTarget = join(ws.root, 'real-settings.json');
    const realContent = JSON.stringify({ theme: 'light' }, null, 2) + '\n';
    writeFileSync(realTarget, realContent, 'utf8');
    const linkPath = join(ws.home, '.claude', 'settings.json');
    try {
      symlinkSync(realTarget, linkPath, 'file');
    } catch (e) {
      t.skip(`symlinks unavailable: ${e.code || e.message}`);
      return;
    }
    const env = isolatedEnv(ws.home, { binDir: ws.bin });
    const res = runNode(RUN_MJS, ['init', '--agents', 'claude', '--json', '--no-direct-node'], { cwd: ws.cwd, env });
    assert.equal(res.status, 1, res.stderr + res.stdout);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, false);
    const host = report.results[0];
    assert.equal(host.hook.status, 'differs');
    assert.equal(host.hook.ok, false);
    assert.match(host.hook.message, /refusing to modify symbolic link/);
    assert.equal(readFileSync(realTarget, 'utf8'), realContent, 'symlink target must be untouched');
    assert.equal(
      readdirSync(join(ws.home, '.claude')).some((f) => f.includes('.bak-')),
      false,
      'no backup may be written for a refused symlink',
    );
    assert.equal(report.summary.at(-1), 'init: failed');
  } finally {
    cleanup(ws);
  }
});

test('R11d S2: init default detection is restricted to claude/codex/gemini and generic --dir works', () => {
  const ws = makeWorkspace();
  try {
    mkdirSync(join(ws.home, '.claude'), { recursive: true });
    mkdirSync(join(ws.home, '.cursor'), { recursive: true });
    const env = isolatedEnv(ws.home, { binDir: ws.bin });
    const res = runNode(RUN_MJS, ['init', '--json', '--no-direct-node'], { cwd: ws.cwd, env });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const report = JSON.parse(res.stdout);
    assert.deepEqual(report.results.map((r) => r.target), ['claude']);
    assert.equal(existsSync(join(ws.home, '.cursor', 'mcp.json')), false);

    const dir = join(ws.root, 'generic-host');
    mkdirSync(dir, { recursive: true });
    const generic = runNode(RUN_MJS, ['init', '--target', 'generic', '--dir', dir, '--json', '--no-direct-node'], { cwd: ws.cwd, env });
    assert.equal(generic.status, 0, generic.stderr + generic.stdout);
    const genericReport = JSON.parse(generic.stdout);
    assert.equal(genericReport.ok, true);
    assert.equal(genericReport.results[0].target, 'generic');
    assert.equal(existsSync(join(dir, 'mcp.json')), true);
    assert.equal(existsSync(join(dir, 'SKILL.md')), true);
    assert.match(genericReport.summary[0], /^generic: mcp=added skill=written hook=unsupported /);
    assert.equal(genericReport.summary.at(-1), 'init: ok');
  } finally {
    cleanup(ws);
  }
});

test('R11d S2/S4: hook written by init --enforce-mode deny really denies npm test and CODEMODE_ENFORCE=0 bypasses it', () => {
  const ws = makeWorkspace();
  try {
    mkdirSync(join(ws.home, '.claude'), { recursive: true });
    const env = isolatedEnv(ws.home, { binDir: ws.bin });
    const initRes = runNode(RUN_MJS, ['init', '--agents', 'claude', '--enforce-mode', 'deny', '--json', '--no-direct-node'], { cwd: ws.cwd, env });
    assert.equal(initRes.status, 0, initRes.stderr + initRes.stdout);

    const settings = readJson(join(ws.home, '.claude', 'settings.json'));
    const group = settings.hooks.PreToolUse.find((g) => g.hooks?.some((h) => h.command?.includes('--hook-eval claude')));
    assert.equal(group.matcher, 'Bash');
    const command = group.hooks[0].command;
    assert.equal(command, 'mcp-code-mode --hook-eval claude');
    const tokens = command.split(/\s+/);
    assert.equal(tokens[0], 'mcp-code-mode');

    const noisy = JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'npm test' },
    });
    const denyEnv = isolatedEnv(ws.home, { binDir: ws.bin });
    const denied = runNode(RUN_MJS, tokens.slice(1), { cwd: ws.cwd, env: denyEnv, input: noisy });
    assert.equal(denied.status, 0);
    const output = JSON.parse(denied.stdout);
    assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(
      output.hookSpecificOutput.permissionDecisionReason,
      'Noisy test command intercepted by mcp-code-mode enforce. Re-run via: mcp-code-mode test -- npm test (set CODEMODE_ENFORCE=0 to bypass).',
    );

    const bypassEnv = isolatedEnv(ws.home, { binDir: ws.bin, extra: { CODEMODE_ENFORCE: '0' } });
    const bypassed = runNode(RUN_MJS, tokens.slice(1), { cwd: ws.cwd, env: bypassEnv, input: noisy });
    assert.equal(bypassed.status, 0);
    assert.equal(bypassed.stdout, '');
    assert.equal(bypassed.stderr, '');
  } finally {
    cleanup(ws);
  }
});

test('R11d S1/S7 regression: short --help stays <= 2400 chars and documents init', () => {
  const res = runNode(RUN_MJS, ['--help']);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.stdout.length <= 2400, `--help output is ${res.stdout.length} chars (limit 2400)`);
  assert.match(res.stdout, /mcp-code-mode init/);
  assert.match(res.stdout, /Run as stdio MCP proxy \(5 static tools, ~1\.9k tok, 0 spawns until use\)/);
  assert.match(res.stdout, /--setup \[--agents <csv\|all>\] \[--guards-only\] \[--dry-run\]  Wire MCP \(or guards only\)/);
  assert.match(res.stdout, /Verify environment, node command, skill drift/);
  assert.match(res.stdout, /defaults: stdout is pure JSON; stderr carries \[codemode\] summary; secrets are redacted \(\[redacted\]\)\./);
  assert.match(res.stdout, /Run "mcp-code-mode --help-all" for all 50\+ flags, guardrails, and runtime details\./);
});

test('R11d regression: --enforce-mode misuse keeps the baseline error message', () => {
  for (const args of [['--setup', '--enforce-mode', 'deny'], ['--doctor', '--enforce-mode', 'deny']]) {
    const res = runNode(RUN_MJS, args);
    assert.equal(res.status, 2, `${args.join(' ')}: ${res.stdout}${res.stderr}`);
    assert.match(res.stderr, /--enforce-mode can only be used with --print-hook --enforce or --hook-eval/);
  }
});

test('R11d S2/S3 regression: init --agents gemini never creates ~/.gemini/skills and --doctor --skills strict stays green', () => {
  const ws = makeWorkspace();
  try {
    mkdirSync(join(ws.home, '.gemini'), { recursive: true });
    const env = isolatedEnv(ws.home, { binDir: ws.bin });
    const initRes = runNode(RUN_MJS, ['init', '--agents', 'gemini', '--json', '--no-direct-node'], { cwd: ws.cwd, env });
    assert.equal(initRes.status, 0, initRes.stderr + initRes.stdout);
    const report = JSON.parse(initRes.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.results[0].skill.status, 'unsupported');
    assert.equal(existsSync(join(ws.home, '.gemini', 'skills')), false, 'init must not create ~/.gemini/skills');

    const doctor = runNode(RUN_MJS, ['--doctor', '--skills', 'strict'], { cwd: ws.cwd, env });
    assert.equal(doctor.status, 0, doctor.stderr + doctor.stdout);
    const doctorReport = JSON.parse(doctor.stdout);
    assert.equal(doctorReport.ok, true);
    assert.equal(existsSync(join(ws.home, '.gemini', 'skills')), false, '--doctor must not create ~/.gemini/skills');
  } finally {
    cleanup(ws);
  }
});

test('R11k review: init --dry-run keeps refused conflicts as differs and plans updates in the future tense', () => {
  const ws = makeWorkspace('cm-r11k-dry-conflict-');
  try {
    mkdirSync(join(ws.home, '.claude'), { recursive: true });
    const conflictingHook = JSON.stringify({
      keep: true,
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'mcp-code-mode --hook-eval claude --old' }] },
        ],
      },
    });
    writeFileSync(join(ws.home, '.claude', 'settings.json'), conflictingHook);
    const skillDir = join(ws.home, '.claude', 'skills', 'mcp-code-mode');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), 'custom old skill\n');
    const env = isolatedEnv(ws.home, { binDir: ws.bin });

    const blocked = runNode(RUN_MJS, ['init', '--agents', 'claude', '--dry-run', '--json', '--no-direct-node'], { cwd: ws.cwd, env });
    const blockedReport = JSON.parse(blocked.stdout);
    assert.equal(blockedReport.ok, false);
    assert.equal(blockedReport.results[0].skill.status, 'differs');
    assert.equal(blockedReport.results[0].hook.status, 'differs');
    assert.match(blockedReport.summary[0], /skill=differs/);
    assert.match(blockedReport.summary[0], /hook=differs/);
    assert.equal(blockedReport.summary.at(-1), 'init: would require --force');

    const forced = runNode(RUN_MJS, ['init', '--agents', 'claude', '--dry-run', '--force', '--json', '--no-direct-node'], { cwd: ws.cwd, env });
    assert.equal(forced.status, 0, forced.stderr + forced.stdout);
    const forcedReport = JSON.parse(forced.stdout);
    assert.equal(forcedReport.ok, true);
    assert.match(forcedReport.summary[0], /skill=would-write/);
    assert.match(forcedReport.summary[0], /hook=would-update/);
    assert.equal(readFileSync(join(ws.home, '.claude', 'settings.json'), 'utf8'), conflictingHook);
    assert.equal(readFileSync(join(skillDir, 'SKILL.md'), 'utf8'), 'custom old skill\n');
  } finally {
    cleanup(ws);
  }
});

test('R11d S7: README and SKILL document init, the hook fast path, and no sub-50 ms promise', () => {
  for (const file of ['README.md', 'SKILL.md']) {
    const text = readFileSync(join(REPO_ROOT, file), 'utf8');
    assert.match(text, /mcp-code-mode init/, `${file} must document init`);
    assert.match(text, /CODEMODE_ENFORCE=0/, `${file} must document the bypass`);
    assert.match(text, /src\/cli\.mjs|--hook-eval/, `${file} must document the hook fast entry`);
    assert.match(text, /cold Node start is not sub-50 ms/i, `${file} must be honest about cold start`);
    assert.match(text, /tool-name-level/i, `${file} must explain the matcher level`);
    assert.doesNotMatch(text, /<\s*50\s*ms|(?:under|below)\s+50\s*ms/i, `${file} must not promise sub-50 ms`);
  }
});
