import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KNOWN_MCP_TARGETS, describeMcpEntry, setupMcpEntries } from '../src/setup.mjs';
import { CANONICAL_SKILL_VERSION } from '../src/skills-source.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN_MJS = join(REPO_ROOT, 'src', 'run.mjs');
const AI_SDK_ADAPTER = join(REPO_ROOT, 'examples', 'ai-sdk-adapter.mjs');

function withFakeCliOnPath(fn) {
  const binDir = mkdtempSync(join(tmpdir(), 'cm-d6-bin-'));
  const prevPath = process.env.PATH ?? '';
  try {
    if (process.platform === 'win32') {
      writeFileSync(join(binDir, 'mcp-code-mode.cmd'), ['@echo off', ''].join('\r\n'), 'utf8');
    } else {
      const binPath = join(binDir, 'mcp-code-mode');
      writeFileSync(binPath, ['#!/bin/sh', 'exit 0', ''].join('\n'), 'utf8');
      chmodSync(binPath, 0o755);
    }
    process.env.PATH = `${binDir}${delimiter}${prevPath}`;
    return fn();
  } finally {
    process.env.PATH = prevPath;
    rmSync(binDir, { recursive: true, force: true });
  }
}

function runCli(args, opts = {}) {
  try {
    const stdout = execFileSync(process.execPath, [RUN_MJS, ...args], {
      cwd: opts.cwd ?? REPO_ROOT,
      env: { ...process.env, ...opts.env },
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 15000,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? ''),
    };
  }
}

test('D6 setup: gemini, antigravity, and antigravity-cli have independent paths and detection', () => {
  withFakeCliOnPath(() => {
  const home = mkdtempSync(join(tmpdir(), 'cm-d6-targets-'));
  try {
    const ids = new Set(KNOWN_MCP_TARGETS.map((t) => t.id));
    assert.equal(ids.has('gemini'), true);
    assert.equal(ids.has('antigravity'), true);
    assert.equal(ids.has('antigravity-cli'), true);

    // Only create antigravity-cli dir; antigravity should not be auto-detected.
    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    const detected = setupMcpEntries({ homeDir: home, dryRun: true, directNode: false });
    assert.equal(detected.ok, true);
    const detectedTargets = detected.results.map((r) => r.target);
    assert.equal(detectedTargets.includes('antigravity-cli'), true);
    assert.equal(detectedTargets.includes('antigravity'), false);

    // Writing all three targets writes three distinct files without clobbering each other.
    const res = setupMcpEntries({
      agents: 'gemini,antigravity,antigravity-cli',
      homeDir: home,
      directNode: false,
    });
    assert.equal(res.ok, true);
    assert.equal(res.results.length, 3);
    const paths = new Set(res.results.map((r) => r.path));
    assert.equal(paths.size, 3);

    const geminiPath = join(home, '.gemini', 'settings.json');
    const agPath = join(home, '.gemini', 'antigravity', 'mcp_config.json');
    // `agy` reads `~/.gemini/config/mcp_config.json`; the older
    // `~/.gemini/antigravity-cli/mcp_config.json` path is no longer written.
    const agCliPath = join(home, '.gemini', 'config', 'mcp_config.json');
    assert.equal(JSON.parse(readFileSync(geminiPath, 'utf8')).mcpServers.codemode.command, 'mcp-code-mode');
    assert.equal(JSON.parse(readFileSync(agPath, 'utf8')).mcpServers.codemode.command, 'mcp-code-mode');
    assert.equal(JSON.parse(readFileSync(agCliPath, 'utf8')).mcpServers.codemode.command, 'mcp-code-mode');

    for (const targetId of ['gemini', 'antigravity', 'antigravity-cli']) {
      const desc = describeMcpEntry({ targetId, homeDir: home });
      assert.equal(desc.status, 'ok', `${targetId} should be ok`);
    }
    assert.equal(describeMcpEntry({ targetId: 'antigravity-cli', homeDir: home }).path, agCliPath);
    assert.equal(existsSync(join(home, '.gemini', 'antigravity-cli', 'mcp_config.json')), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  });
});

test('D6 setup: server-flag passthrough canonical order, absolute --mcp-config, fix hint, and direct-node', () => {
  withFakeCliOnPath(() => {
  const home = mkdtempSync(join(tmpdir(), 'cm-d6-pass-'));
  try {
    const relConfig = './examples/upstreams.example.json';
    const absConfig = resolve(relConfig);
    const opts = {
      agents: 'antigravity',
      homeDir: home,
      directNode: false,
      sandbox: 'quickjs',
      mcpConfig: relConfig,
      catalogLimit: 0,
      policy: 'readonly',
      plugins: ['gh', 'engram'],
      allowTools: ['mcp.a.*'],
      denyTools: ['mcp.a.delete_*'],
      callTraceLimit: 0,
    };

    const first = setupMcpEntries(opts);
    assert.equal(first.ok, true);
    assert.deepEqual(first.entry.args, [
      '--serve-mcp',
      '--sandbox',
      'quickjs',
      '--mcp-config',
      absConfig,
      '--catalog-limit',
      '0',
      '--policy',
      'readonly',
      '--plugins',
      'gh,engram',
      '--allow-tools',
      'mcp.a.*',
      '--deny-tools',
      'mcp.a.delete_*',
      '--call-trace-limit',
      '0',
    ]);

    const desc = describeMcpEntry({ targetId: 'antigravity', homeDir: home });
    assert.equal(desc.status, 'ok');
    assert.equal(desc.sandbox, 'quickjs');

    // Conflict without --force emits a coherent fix hint containing passthrough flags.
    const conflict = setupMcpEntries({
      ...opts,
      catalogLimit: 10,
      force: false,
    });
    assert.equal(conflict.results[0].status, 'conflict');
    assert.match(conflict.results[0].fix, /--agents antigravity/);
    assert.match(conflict.results[0].fix, /--sandbox quickjs/);
    assert.match(conflict.results[0].fix, /--catalog-limit 10/);
    assert.match(conflict.results[0].fix, /--policy readonly/);
    assert.match(conflict.results[0].fix, /--force/);

    // Direct-node mode preserves canonical passthrough args after script path.
    const dn = setupMcpEntries({
      ...opts,
      agents: 'antigravity-cli',
      directNode: true,
    });
    assert.equal(dn.ok, true);
    assert.equal(dn.directNode, true);
    assert.deepEqual(dn.entry.args.slice(1), first.entry.args);
    const dnDesc = describeMcpEntry({ targetId: 'antigravity-cli', homeDir: home });
    assert.equal(dnDesc.status, 'ok');
    assert.equal(dnDesc.mode, 'direct-node');
    assert.equal(dnDesc.sandbox, 'quickjs');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  });
});

test('D6 setup/doctor: describeMcpEntry accepts valid passthrough in JSON/TOML/Chatbox and flags invalid/altered entries', () => {
  withFakeCliOnPath(() => {
  const home = mkdtempSync(join(tmpdir(), 'cm-d6-doc-'));
  try {
    mkdirSync(join(home, '.codex'), { recursive: true });
    mkdirSync(join(home, '.config', 'chatbox'), { recursive: true });
    writeFileSync(join(home, '.config', 'chatbox', 'config.json'), JSON.stringify({ mcp: { servers: [] } }), 'utf8');

    const res = setupMcpEntries({
      agents: 'claude,codex,chatbox',
      homeDir: home,
      directNode: false,
      catalogLimit: 0,
      policy: 'readonly',
      denyTools: ['mcp.x.drop'],
    });
    assert.equal(res.ok, true);

    for (const targetId of ['claude', 'codex', 'chatbox']) {
      const desc = describeMcpEntry({ targetId, homeDir: home });
      assert.equal(desc.status, 'ok', `${targetId} with valid passthrough must be ok`);
    }

    // Unknown flag in JSON entry -> differs
    const claudePath = join(home, '.claude.json');
    const claudeJson = JSON.parse(readFileSync(claudePath, 'utf8'));
    claudeJson.mcpServers.codemode.args.push('--bogus-flag');
    writeFileSync(claudePath, JSON.stringify(claudeJson, null, 2), 'utf8');
    assert.equal(describeMcpEntry({ targetId: 'claude', homeDir: home }).status, 'differs');

    // Invalid policy value in TOML entry -> differs
    const codexPath = join(home, '.codex', 'config.toml');
    writeFileSync(
      codexPath,
      '[mcp_servers.codemode]\ncommand = "mcp-code-mode"\nargs = ["--serve-mcp", "--policy", "invalid"]\n',
      'utf8',
    );
    assert.equal(describeMcpEntry({ targetId: 'codex', homeDir: home }).status, 'differs');

    // Altered command in Chatbox entry -> differs
    const chatboxPath = res.results.find((r) => r.target === 'chatbox').path;
    const chatboxJson = JSON.parse(readFileSync(chatboxPath, 'utf8'));
    chatboxJson.settings.mcp.servers[0].transport.command = 'other-binary';
    writeFileSync(chatboxPath, JSON.stringify(chatboxJson, null, 2), 'utf8');
    assert.equal(describeMcpEntry({ targetId: 'chatbox', homeDir: home }).status, 'differs');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  });
});

test('D6 CLI: --print-hook claude|gemini outputs valid advisory PreToolUse JSON and fails closed on invalid input', () => {
  for (const args of [
    ['--print-hook', 'claude'],
    ['--print-hook=claude'],
    ['--print-hook', 'gemini'],
    ['--print-hook=gemini'],
  ]) {
    const r = runCli(args);
    assert.equal(r.status, 0, `${args.join(' ')} failed: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout);
    assert.ok(Array.isArray(parsed.hooks?.PreToolUse), 'must define hooks.PreToolUse array');
    assert.ok(parsed.hooks.PreToolUse.length >= 1);
    const cmd = parsed.hooks.PreToolUse[0].hooks[0].command;
    assert.match(cmd, /mcp-code-mode/i);
    assert.match(cmd, /Advisory:/i);
    // Ensure the embedded node -e "..." command has no unescaped double quotes and executes cleanly.
    const inner = cmd.replace(/^node -e "/, '').replace(/"$/, '');
    assert.equal(inner.includes('"'), false, 'hook command must not contain unescaped double quotes');
    const hookOut = JSON.parse(execFileSync(process.execPath, ['-e', inner], { encoding: 'utf8', timeout: 5000 }));
    assert.ok(hookOut.hookSpecificOutput?.additionalContext || hookOut.systemMessage);
  }

  // Fail-closed exit 2 on unknown target, missing target, or incompatible flags.
  for (const badArgs of [
    ['--print-hook', 'unknown'],
    ['--print-hook'],
    ['--print-hook', '--setup'],
    ['--print-hook', 'claude', '--setup'],
    ['--print-hook', 'claude', '--mcp-config', 'foo.json'],
    ['--print-hook', 'gemini', '-e', 'return 1'],
  ]) {
    const r = runCli(badArgs);
    assert.equal(r.status, 2, `${badArgs.join(' ')} should exit 2, got ${r.status}`);
  }
});

test('D6 CLI: --setup fails closed (exit 2) on invalid --mcp-config or conflicting policy flags', () => {
  for (const badArgs of [
    ['--setup', '--agents', 'antigravity', '--dry-run', '--mcp-config', ''],
    ['--setup', '--agents', 'antigravity', '--dry-run', '--mcp-config', '--force'],
    ['--setup', '--agents', 'antigravity', '--dry-run', '--policy', 'readonly', '--allow-destructive'],
  ]) {
    const r = runCli(badArgs);
    assert.equal(r.status, 2, `${badArgs.join(' ')} should exit 2, got ${r.status}`);
  }
});

test('D6 example: examples/ai-sdk-adapter.mjs runs offline and exports createCodeModeTool', async () => {
  const stdout = execFileSync(process.execPath, [AI_SDK_ADAPTER], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 15000,
  });
  const parsed = JSON.parse(stdout);
  assert.deepEqual(parsed.result, [
    { ok: true, value: 2 },
    { ok: true, value: 4 },
    { ok: true, value: 6 },
  ]);

  const { createCodeModeTool } = await import('../examples/ai-sdk-adapter.mjs');
  const tool = createCodeModeTool();
  assert.equal(typeof tool.description, 'string');
  assert.equal(tool.parameters.type, 'object');
  const out = await tool.execute({ code: 'return args.n + 1;', args: { n: 41 } });
  assert.equal(out.result, 42);
});

test('D6 skills: canonical skill matches CANONICAL_SKILL_VERSION and documents D1-D5 features and ~1.9k overhead', () => {
  const skill = readFileSync(join(REPO_ROOT, 'SKILL.md'), 'utf8');
  assert.match(skill, new RegExp(`skill_version:\\s*"${CANONICAL_SKILL_VERSION}"`));
  assert.match(skill, /~1\.9k/);
  assert.match(skill, /settle/);
  assert.match(skill, /\bstate\b/);
  assert.match(skill, /--deny-tools/);
  assert.match(skill, /--policy readonly/);
  assert.match(skill, /--call-trace-limit 0/);
});
