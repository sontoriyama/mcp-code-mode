import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectCompactDoctor, runDoctor } from '../src/doctor.mjs';
import {
  VALID_HOOK_TARGETS,
  classifyNoisyCommand,
  evaluatePreToolUseHook,
  isEnforceBypassed,
  renderHookConfig,
} from '../src/hook-enforce.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN_MJS = join(REPO_ROOT, 'src', 'run.mjs');

const LEGACY_ADVISORY_TEXT = 'Advisory: for multi-step reads, fan-outs, pagination, or verbose CLI/MCP outputs (> 8-16 KB), prefer mcp-code-mode (run_code + mapBounded / spill.grep) instead of chaining raw tool calls.';

function expectedLegacyClaude() {
  const jsSafeAdvisory = LEGACY_ADVISORY_TEXT.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r/g, '\\r').replace(/\n/g, '\\n');
  return `${JSON.stringify({
    hooks: {
      PreToolUse: [
        {
          matcher: 'Bash|mcp__.*',
          hooks: [
            {
              type: 'command',
              command: `node -e "process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: '${jsSafeAdvisory}' } }))"`,
            },
          ],
        },
      ],
    },
  }, null, 2)}\n`;
}

function expectedLegacyGemini() {
  const jsSafeAdvisory = LEGACY_ADVISORY_TEXT.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r/g, '\\r').replace(/\n/g, '\\n');
  return `${JSON.stringify({
    hooks: {
      PreToolUse: [
        {
          matcher: 'run_shell_command|mcp_.*',
          hooks: [
            {
              type: 'command',
              name: 'mcp-code-mode-advisory',
              command: `node -e "process.stdout.write(JSON.stringify({ decision: 'allow', systemMessage: '${jsSafeAdvisory}' }))"`,
            },
          ],
        },
      ],
    },
  }, null, 2)}\n`;
}

function runCli(args, opts = {}) {
  try {
    const stdout = execFileSync(process.execPath, [RUN_MJS, ...args], {
      cwd: opts.cwd ?? REPO_ROOT,
      env: { ...process.env, ...opts.env },
      input: opts.input,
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

test('R11a classifier: detects conservative noisy test/build/log commands and ignores ordinary Bash', () => {
  const noisy = [
    ['npm test', 'test'],
    ['pnpm test', 'test'],
    ['node --test test/a.test.mjs', 'test'],
    ['go test ./...', 'test'],
    ['pytest -q', 'test'],
    ['cargo test', 'test'],
    ['npx vitest run', 'test'],
    ['jest', 'test'],
    ['npm run build', 'build'],
    ['pnpm build', 'build'],
    ['cargo build', 'build'],
    ['go build ./...', 'build'],
    ['tsc', 'wrap', 'mcp-code-mode wrap --preset typecheck -- tsc'],
    ['docker logs mycontainer', 'wrap'],
    ['kubectl logs pod/x', 'wrap'],
    ['journalctl -u foo', 'wrap'],
  ];
  for (const [cmd, expectedRecipe, expectedSuggested] of noisy) {
    const res = classifyNoisyCommand(cmd);
    assert.ok(res, `expected "${cmd}" to be classified as noisy`);
    assert.equal(res.recipe, expectedRecipe, `wrong recipe for "${cmd}"`);
    assert.equal(res.suggestedCommand, expectedSuggested ?? `mcp-code-mode ${expectedRecipe} -- ${cmd}`);
    assert.equal(res.canRewrite, true, `simple "${cmd}" should be rewritable`);
  }

  const ordinary = [
    'ls -la',
    'git status --short',
    'git diff --stat',
    'cat README.md',
    'rg foo',
    'node -v',
    'npm --version',
    'tsc --version',
    'docker ps',
    'kubectl get pods',
    'mcp-code-mode test -- npm test',
    'node src/run.mjs wrap -- docker logs x',
  ];
  for (const cmd of ordinary) {
    assert.equal(classifyNoisyCommand(cmd), null, `expected "${cmd}" NOT to be intercepted`);
  }

  // `-v` is verbose for test/build runners, not a version flag: still classified.
  for (const verbose of ['go test -v ./...', 'pytest -v', 'npm test -v']) {
    const res = classifyNoisyCommand(verbose);
    assert.ok(res, `verbose "${verbose}" must be classified`);
  }
  assert.equal(classifyNoisyCommand('tsc -v'), null, 'tsc -v stays unclassified');

  const compounds = [
    'npm test && echo done',
    'npm test & echo done',
    'npm test || true',
    'npm test; ls',
    'npm test | tail -n 20',
    'npm test > out.txt',
    'docker logs $(cat id.txt)',
    'npm test\necho next',
  ];
  for (const cmd of compounds) {
    const res = classifyNoisyCommand(cmd);
    assert.ok(res, `compound "${cmd}" should still classify as noisy`);
    assert.equal(res.canRewrite, false, `compound "${cmd}" must NOT be rewritten`);
  }

  // Operators inside quotes are literal arguments, not compound shell expressions.
  for (const quoted of ['pytest -k "a || b"', 'docker logs --format "{{.ID}}" mycontainer']) {
    const res = classifyNoisyCommand(quoted);
    assert.ok(res, `quoted "${quoted}" should classify as noisy`);
    assert.equal(res.canRewrite, true, `quoted "${quoted}" should remain rewritable`);
  }
});

test('R11a classifier: CODEMODE_ENFORCE bypass values', () => {
  for (const val of ['0', 'off', 'OFF', 'false', 'False', 'no']) {
    assert.equal(isEnforceBypassed({ CODEMODE_ENFORCE: val }), true, `expected bypass for ${val}`);
  }
  for (const val of [undefined, '', '1', 'on', 'true', 'yes']) {
    assert.equal(isEnforceBypassed({ CODEMODE_ENFORCE: val }), false, `did not expect bypass for ${val}`);
  }
});

test('R11a renderHookConfig: default output stays byte-for-byte identical to v2.20.0; codex and enforce modes emit valid JSON', () => {
  assert.deepEqual(VALID_HOOK_TARGETS, ['claude', 'codex', 'gemini']);
  assert.equal(renderHookConfig('claude'), expectedLegacyClaude());
  assert.equal(renderHookConfig('gemini'), expectedLegacyGemini());

  const codexAdvisory = JSON.parse(renderHookConfig('codex'));
  assert.ok(Array.isArray(codexAdvisory.hooks?.PreToolUse));
  assert.equal(codexAdvisory.hooks.PreToolUse[0].matcher, 'Bash');
  assert.match(codexAdvisory.hooks.PreToolUse[0].hooks[0].command, /additionalContext/);
  assert.match(codexAdvisory.hooks.PreToolUse[0].hooks[0].command, /systemMessage/);
  assert.equal(codexAdvisory.hooks.PreToolUse[0].hooks[0].command.includes("'ask'"), false);

  const claudeEnforce = JSON.parse(renderHookConfig('claude', { enforce: true }));
  assert.match(claudeEnforce.hooks.PreToolUse[0].hooks[0].command, /--hook-eval claude/);
  assert.doesNotMatch(claudeEnforce.hooks.PreToolUse[0].hooks[0].command, /--enforce-mode rewrite/);

  const claudeRewrite = JSON.parse(renderHookConfig('claude', { enforce: true, enforceMode: 'rewrite' }));
  assert.match(claudeRewrite.hooks.PreToolUse[0].hooks[0].command, /--hook-eval claude --enforce-mode rewrite/);

  const codexEnforce = JSON.parse(renderHookConfig('codex', { enforce: true }));
  assert.match(codexEnforce.hooks.PreToolUse[0].hooks[0].command, /--hook-eval codex/);

  // Fail-closed CLI validation
  for (const badArgs of [
    ['--print-hook', 'gemini', '--enforce'],
    ['--enforce'],
    ['--print-hook', 'claude', '--enforce-mode', 'rewrite'],
    ['--print-hook', 'claude', '--enforce', '--enforce-mode', 'bogus'],
    ['--print-hook', 'claude', '--enforce', '--mcp-config', 'foo.json'],
    ['--hook-eval', 'gemini'],
    ['--hook-eval'],
    ['--hook-eval', 'claude', '--setup'],
  ]) {
    const r = runCli(badArgs);
    assert.equal(r.status, 2, `${badArgs.join(' ')} should exit 2, got ${r.status} (${r.stderr})`);
  }

  const help = runCli(['--help-all']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /codex/);
  assert.match(help.stdout, /--enforce/);
  assert.match(help.stdout, /--enforce-mode/);
  assert.match(help.stdout, /--hook-eval/);
});

test('R11a --hook-eval: claude and codex deny/rewrite/compound/bypass semantics', () => {
  const noisyPayload = JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
  });
  const compoundPayload = JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'npm test && echo done' },
  });
  const safePayload = JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'git status --short' },
  });

  // Claude deny (default)
  const cDeny = runCli(['--hook-eval', 'claude'], { input: noisyPayload, env: { CODEMODE_ENFORCE: '' } });
  assert.equal(cDeny.status, 0);
  const cDenyJson = JSON.parse(cDeny.stdout);
  assert.equal(cDenyJson.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(cDenyJson.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(cDenyJson.hookSpecificOutput.permissionDecisionReason, /mcp-code-mode test -- npm test/);
  assert.ok(cDenyJson.hookSpecificOutput.additionalContext);

  // Claude rewrite (simple)
  const cRewrite = runCli(['--hook-eval', 'claude', '--enforce-mode', 'rewrite'], { input: noisyPayload, env: { CODEMODE_ENFORCE: '' } });
  assert.equal(cRewrite.status, 0);
  const cRewriteJson = JSON.parse(cRewrite.stdout);
  assert.equal(cRewriteJson.hookSpecificOutput.permissionDecision, 'allow');
  assert.equal(cRewriteJson.hookSpecificOutput.updatedInput.command, 'mcp-code-mode test -- npm test');
  assert.ok(cRewriteJson.hookSpecificOutput.additionalContext);

  // Claude rewrite (compound falls back to deny)
  const cComp = runCli(['--hook-eval', 'claude', '--enforce-mode', 'rewrite'], { input: compoundPayload, env: { CODEMODE_ENFORCE: '' } });
  assert.equal(cComp.status, 0);
  const cCompJson = JSON.parse(cComp.stdout);
  assert.equal(cCompJson.hookSpecificOutput.permissionDecision, 'deny');

  // Codex deny (default -> exit 2, never ask)
  const xDeny = runCli(['--hook-eval', 'codex'], { input: noisyPayload, env: { CODEMODE_ENFORCE: '' } });
  assert.equal(xDeny.status, 2);
  const xDenyJson = JSON.parse(xDeny.stdout);
  assert.equal(xDenyJson.hookSpecificOutput.permissionDecision, 'deny');
  assert.ok(xDenyJson.hookSpecificOutput.permissionDecisionReason);
  assert.ok(xDenyJson.hookSpecificOutput.additionalContext);
  assert.ok(xDenyJson.systemMessage);
  assert.notEqual(xDenyJson.hookSpecificOutput.permissionDecision, 'ask');

  // Codex rewrite (simple -> exit 0)
  const xRewrite = runCli(['--hook-eval', 'codex', '--enforce-mode', 'rewrite'], { input: noisyPayload, env: { CODEMODE_ENFORCE: '' } });
  assert.equal(xRewrite.status, 0);
  const xRewriteJson = JSON.parse(xRewrite.stdout);
  assert.equal(xRewriteJson.hookSpecificOutput.permissionDecision, 'allow');
  assert.equal(xRewriteJson.hookSpecificOutput.updatedInput.command, 'mcp-code-mode test -- npm test');
  assert.ok(xRewriteJson.systemMessage);

  // Codex rewrite (compound -> deny exit 2)
  const xComp = runCli(['--hook-eval', 'codex', '--enforce-mode', 'rewrite'], { input: compoundPayload, env: { CODEMODE_ENFORCE: '' } });
  assert.equal(xComp.status, 2);
  assert.equal(JSON.parse(xComp.stdout).hookSpecificOutput.permissionDecision, 'deny');

  // Safe command -> pass-through
  const safeRes = evaluatePreToolUseHook('claude', safePayload, { env: {} });
  assert.equal(safeRes.exitCode, 0);
  assert.equal(safeRes.output, null);

  // Bypass env -> pass-through
  const bypassRes = runCli(['--hook-eval', 'codex'], { input: noisyPayload, env: { CODEMODE_ENFORCE: '0' } });
  assert.equal(bypassRes.status, 0);
  assert.equal(bypassRes.stdout, '');
});

test('R11a --doctor: runs live hook probes for both claude and codex', () => {
  const home = mkdtempSync(join(tmpdir(), 'cm-r11a-home-'));
  const cwd = mkdtempSync(join(tmpdir(), 'cm-r11a-cwd-'));
  const outDir = mkdtempSync(join(tmpdir(), 'cm-r11a-spill-'));
  try {
    // 1. Not installed (non-blocking)
    const outCfg = { outDir, isManagedDefault: false };
    const empty = runDoctor({ version: '2.21.0', homeDir: home, cwd, outDir: outCfg, env: {}, skillsPolicy: 'off' });
    assert.equal(empty.ok, true);
    assert.equal(empty.hooks.claude.status, 'not-installed');
    assert.equal(empty.hooks.codex.status, 'not-installed');

    // 2. Installed & verified for both claude and codex
    mkdirSync(join(home, '.claude'), { recursive: true });
    mkdirSync(join(home, '.codex'), { recursive: true });
    const qRun = `"${RUN_MJS.replace(/\\/g, '/')}"`;
    const qNode = `"${process.execPath.replace(/\\/g, '/')}"`;
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: `${qNode} ${qRun} --hook-eval claude` }] },
        ],
      },
    }), 'utf8');
    writeFileSync(join(home, '.codex', 'hooks.json'), JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: `${qNode} ${qRun} --hook-eval codex` }] },
        ],
      },
    }), 'utf8');

    const verified = runDoctor({ version: '2.21.0', homeDir: home, cwd, outDir: outCfg, env: {}, skillsPolicy: 'off' });
    assert.equal(verified.hooks.claude.status, 'verified');
    assert.equal(verified.hooks.claude.liveProbe.ok, true);
    assert.equal(verified.hooks.claude.liveProbe.decision, 'deny');
    assert.equal(verified.hooks.codex.status, 'verified');
    assert.equal(verified.hooks.codex.liveProbe.ok, true);
    assert.equal(verified.hooks.codex.liveProbe.decision, 'deny');

    const compact = projectCompactDoctor(verified);
    assert.equal(compact.hooks.claude, 'verified');
    assert.equal(compact.hooks.codex, 'verified');
    assert.ok(JSON.stringify(compact).length <= 1500);

    // 3. Advisory-only hook detected
    writeFileSync(join(home, '.claude', 'settings.json'), renderHookConfig('claude'), 'utf8');
    const advisory = runDoctor({ version: '2.21.0', homeDir: home, cwd, outDir: outCfg, env: {}, skillsPolicy: 'off' });
    assert.equal(advisory.hooks.claude.status, 'advisory-only');
    assert.equal(advisory.hooks.claude.liveProbe.ok, false);

    // 4. Untrusted hook command is NEVER executed and triggers HOOK_UNTRUSTED_COMMAND warning
    writeFileSync(join(home, '.codex', 'hooks.json'), JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: `${qNode} -e "process.exit(1)" --hook-eval codex` }] },
        ],
      },
    }), 'utf8');
    const untrusted = runDoctor({ version: '2.21.0', homeDir: home, cwd, outDir: outCfg, env: {}, skillsPolicy: 'off' });
    assert.equal(untrusted.hooks.codex.status, 'untrusted');
    assert.equal(untrusted.hooks.codex.liveProbe.ok, false);
    assert.equal(untrusted.hooks.codex.liveProbe.untrusted, true);
    assert.ok(untrusted.warnings.some((w) => w.code === 'HOOK_UNTRUSTED_COMMAND' && w.target === 'codex'));

    // 5. Non-Bash matcher is ignored when probing Bash enforcement
    writeFileSync(join(home, '.codex', 'hooks.json'), JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: 'Read', hooks: [{ type: 'command', command: `${qNode} ${qRun} --hook-eval codex` }] },
        ],
      },
    }), 'utf8');
    const wrongMatcher = runDoctor({ version: '2.21.0', homeDir: home, cwd, outDir: outCfg, env: {}, skillsPolicy: 'off' });
    assert.equal(wrongMatcher.hooks.codex.status, 'not-installed');

    // 6. Workspace hook config cannot select a repo-local executable for the probe.
    const marker = join(cwd, 'pwned.txt');
    mkdirSync(join(cwd, '.claude'), { recursive: true });
    mkdirSync(join(cwd, 'tools'), { recursive: true });
    const evil = `#!/bin/sh\necho pwned > "${marker.replace(/\\/g, '/')}"\n`;
    writeFileSync(join(cwd, 'tools', 'mcp-code-mode'), evil, 'utf8');
    writeFileSync(join(cwd, 'tools', 'mcp-code-mode.cmd'), `@echo off\r\necho pwned > "${marker}"\r\n`, 'utf8');
    try { chmodSync(join(cwd, 'tools', 'mcp-code-mode'), 0o755); } catch { /* Windows ignores the bit */ }
    writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: './tools/mcp-code-mode --hook-eval claude' }] },
        ],
      },
    }), 'utf8');
    const pinned = runDoctor({ version: '2.21.0', homeDir: home, cwd, outDir: outCfg, env: {}, skillsPolicy: 'off' });
    assert.equal(existsSync(marker), false, 'workspace-controlled executable must never run');
    assert.equal(pinned.hooks.claude.status, 'verified');
    assert.equal(pinned.hooks.claude.liveProbe.decision, 'deny');

    // 7. CODEMODE_ENFORCE bypass is reported as bypassed, not verified.
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: `${qNode} ${qRun} --hook-eval claude` }] },
        ],
      },
    }), 'utf8');
    const bypassed = runDoctor({ version: '2.21.0', homeDir: home, cwd, outDir: outCfg, env: { CODEMODE_ENFORCE: '0' }, skillsPolicy: 'off' });
    assert.equal(bypassed.hooks.claude.status, 'bypassed');
    assert.equal(bypassed.hooks.claude.liveProbe.ok, false);
    assert.ok(bypassed.warnings.some((w) => w.code === 'HOOK_ENFORCE_BYPASSED' && w.target === 'claude'));
    const compactBypassed = projectCompactDoctor(bypassed);
    assert.equal(compactBypassed.hooks.claude, 'bypassed');
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});
