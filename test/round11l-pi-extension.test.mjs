// Ronda 11L / T2 (S3): Pi / Gentle Shell recipe-guard extension generator and install.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { classifyNoisyCommand, isEnforceBypassed } from '../src/recipe-rules.mjs';
import {
  GUARD_EXTENSION_FILENAME,
  PI_EXTENSION_TARGETS,
  guardExtensionPath,
  probeGuardExtension,
  renderGuardExtensionSource,
  setupGuardExtensions,
} from '../src/pi-extension.mjs';
import { setupMcpEntries } from '../src/setup.mjs';

function tempDir(prefix = 'mcm-guard-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function loadGenerated(options) {
  const dir = tempDir();
  const file = join(dir, 'guard.mjs');
  writeFileSync(file, renderGuardExtensionSource(options), 'utf8');
  const mod = await import(pathToFileURL(file).href + `?t=${Date.now()}${Math.random()}`);
  return { dir, file, mod };
}

test('generated extension is autonomous: standalone temp import rewrites and blocks without dangling references', async () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'guard.mjs');
    writeFileSync(file, renderGuardExtensionSource({ enforce: true, enforceMode: 'rewrite' }), 'utf8');
    const mod = await import(pathToFileURL(file).href + `?t=${Date.now()}${Math.random()}`);
    const handlers = [];
    mod.default({ on: (name, fn) => handlers.push({ name, fn }) });
    assert.equal(handlers.length, 1);
    assert.equal(handlers[0].name, 'tool_call');

    const rewriteEvent = { toolName: 'bash', input: { command: 'node --test x' } };
    assert.equal(handlers[0].fn(rewriteEvent), undefined);
    assert.equal(rewriteEvent.input.command, 'mcp-code-mode test -- node --test x');

    const blockEvent = { toolName: 'bash', input: { command: 'npm run test:fast | tail -60' } };
    const result = handlers[0].fn(blockEvent);
    assert.equal(result?.block, true);
    assert.match(result.reason, /mcp-code-mode test -- npm run test:fast'/);
    assert.doesNotMatch(result.reason, /tail -60/);
    assert.equal(blockEvent.input.command, 'npm run test:fast | tail -60');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compound commands with a noisy second segment are canRewrite:false in both classifiers and block in the generated guard', async () => {
  const { dir, mod } = await loadGenerated({ enforce: true, enforceMode: 'rewrite' });
  try {
    for (const cmd of ['cd repo && npm test', 'echo $(echo ")") && npm test', "cat <<'EOF'\nbody\nEOF\nnpm test"]) {
      const shared = classifyNoisyCommand(cmd);
      const guard = mod.classifyGuardCommand(cmd);
      assert.equal(shared?.canRewrite, false, `shared must block ${JSON.stringify(cmd)}`);
      assert.equal(guard?.canRewrite, false, `guard must block ${JSON.stringify(cmd)}`);
      assert.deepEqual(guard, shared, `parity for ${JSON.stringify(cmd)}`);

      const { pi, fire } = makePi();
      mod.default(pi);
      const event = { toolName: 'bash', input: { command: cmd } };
      const results = fire(event);
      assert.equal(results[0]?.block, true, `generated guard must block ${JSON.stringify(cmd)}`);
      assert.equal(event.input.command, cmd, 'blocked command must stay unchanged');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('setupGuardExtensions treats a broken symlink as unreadable and probe reports it', (t) => {
  const home = tempDir();
  try {
    const dir = join(home, '.pi', 'agent', 'extensions');
    mkdirSync(dir, { recursive: true });
    const link = guardExtensionPath('pi', home);
    try {
      symlinkSync(join(home, 'missing-guard-target.js'), link, 'file');
    } catch (e) {
      t.skip(`symlinks unavailable: ${e.code || e.message}`);
      return;
    }
    const res = setupGuardExtensions({ targets: ['pi'], homeDir: home, force: true });
    assert.equal(res.results[0].ok, false);
    assert.equal(res.results[0].status, 'unreadable');
    assert.equal(probeGuardExtension({ targetId: 'pi', homeDir: home }).status, 'unreadable');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('generated extension is self-contained: parses as ESM and imports nothing from the repo', async () => {
  const { dir, file, mod } = await loadGenerated();
  try {
    const text = readFileSync(file, 'utf8');
    assert.equal(/\bfrom\s+['"]\.\.?\//.test(text), false, 'must not import repo-relative paths');
    assert.equal(/\bfrom\s+['"]@?[\w-]+\//.test(text), false, 'must not import package paths');
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    assert.equal(typeof mod.classifyGuardCommand, 'function');
    assert.equal(typeof mod.default, 'function');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('classifier parity with the shared recipe rules', async () => {
  const { dir, mod } = await loadGenerated();
  try {
    const cases = [
      'npm test',
      'npm run test -- --watch',
      'npm run test:fast',
      'npm run test:unit:ci',
      'npm run build:prod:us',
      'npm run lint:ci',
      'pnpm run test:unit',
      'npm run lint:fix',
      'printf done # CI: lint && npm test',
      'echo foo#bar && npm test',
      'echo ${#var} && npm test',
      '# header comment && lint\nnpm test',
      'npm test # not --version',
      'git log',
      'git status',
      'git status --short',
      'grep -r needle src',
      'gh pr list --json number,title',
      'gh pr create --title x',
      'gh auth status',
      'git status --ignored --short',
      'git log -n 5 --patch',
      'cd repo && npm test',
      'echo $(printf "a && b") && npm test',
      'echo $(echo $(date && echo hi)) && npm test',
      'echo `printf "a; b"` && npm test',
      "cat <<'EOF'\nfoo && npm test;\nEOF\nnpm test",
      'npm test <<EOF\nmissing terminator',
      'npm test "unterminated && echo hi',
      'pytest -q',
      'go test ./...',
      'cargo test',
      'npm run build',
      'tsc -p tsconfig.json',
      'docker logs app',
      'gh run view 123 --log',
      'gh run view 123 --log --repo owner/repo',
      'mcp-code-mode test -- npm test',
      'npm test && echo hi',
      'npm test --version',
      'ls -la',
      '',
    ];
    for (const c of cases) {
      assert.deepEqual(mod.classifyGuardCommand(c), classifyNoisyCommand(c), `parity for ${JSON.stringify(c)}`);
    }
    // The guard is deliberately more conservative than the hook rules: `--no-*` commands pass through.
    assert.equal(mod.classifyGuardCommand('npm test --no-color'), null);
    assert.notEqual(classifyNoisyCommand('npm test --no-color'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makePi() {
  const handlers = [];
  return {
    handlers,
    pi: { on: (name, fn) => handlers.push({ name, fn }) },
    fire: (event) => handlers.map((h) => h.fn(event)).filter((r) => r !== undefined),
  };
}

test('rewrite mode rewrites a noisy bash command in place and leaves safe commands alone', async () => {
  const { dir, mod } = await loadGenerated({ enforce: true, enforceMode: 'rewrite' });
  try {
    const { pi, fire } = makePi();
    mod.default(pi);
    const event = { toolName: 'bash', input: { command: 'npm test' } };
    assert.deepEqual(fire(event), []);
    assert.equal(event.input.command, 'mcp-code-mode test -- npm test');

    const safe = { toolName: 'bash', input: { command: 'git status --short' } };
    assert.deepEqual(fire(safe), []);
    assert.equal(safe.input.command, 'git status --short');

    const wrapped = { toolName: 'bash', input: { command: 'mcp-code-mode test -- npm test' } };
    assert.deepEqual(fire(wrapped), []);
    assert.equal(wrapped.input.command, 'mcp-code-mode test -- npm test');

    const noFlag = { toolName: 'bash', input: { command: 'npm test --no-color' } };
    assert.deepEqual(fire(noFlag), []);
    assert.equal(noFlag.input.command, 'npm test --no-color');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rewrite mode blocks a non-rewritable noisy command with the exact recipe', async () => {
  const { dir, mod } = await loadGenerated({ enforce: true, enforceMode: 'rewrite' });
  try {
    const { pi, fire } = makePi();
    mod.default(pi);
    const compound = { toolName: 'bash', input: { command: 'npm test && echo hi' } };
    const [result] = fire(compound);
    assert.equal(result.block, true);
    assert.match(result.reason, /mcp-code-mode test -- npm test/);
    assert.equal(compound.input.command, 'npm test && echo hi');

    for (const cmd of [
      'npm run test:fast | tail -60',
      'cd repo && npm test',
      'echo hi; git status',
      'echo $(echo $(date && echo hi)) && npm test',
      "cat <<'EOF'\nfoo && npm test;\nEOF\nnpm test",
      'npm test <<EOF\nmissing terminator',
      'npm test "unterminated && echo hi',
    ]) {
      const event = { toolName: 'bash', input: { command: cmd } };
      const [blocked] = fire(event);
      assert.equal(blocked?.block, true, `expected ${cmd} to block`);
      assert.match(blocked.reason, /mcp-code-mode/);
      assert.equal(event.input.command, cmd, 'blocked command must stay unchanged');
    }
    const quoted = { toolName: 'bash', input: { command: 'pytest -k "a || b"' } };
    assert.deepEqual(fire(quoted), []);
    assert.equal(quoted.input.command, 'mcp-code-mode test -- pytest -k "a || b"');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rewrite mode rewrites colon test scripts and blocks internal failures fail-open', async () => {
  const { dir, mod } = await loadGenerated({ enforce: true, enforceMode: 'rewrite' });
  try {
    const { pi, fire } = makePi();
    mod.default(pi);
    const event = { toolName: 'bash', input: { command: 'npm run test:fast' } };
    assert.deepEqual(fire(event), []);
    assert.equal(event.input.command, 'mcp-code-mode test -- npm run test:fast');

    // Malformed events must never throw out of the tool_call hook.
    assert.deepEqual(fire(null), []);
    assert.deepEqual(fire({ toolName: 'bash', input: null }), []);
    assert.deepEqual(fire({ toolName: 'bash', input: { command: 42 } }), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deny mode blocks instead of rewriting', async () => {
  const { dir, mod } = await loadGenerated({ enforce: true, enforceMode: 'deny' });
  try {
    const { pi, fire } = makePi();
    mod.default(pi);
    const event = { toolName: 'bash', input: { command: 'npm test' } };
    const [result] = fire(event);
    assert.equal(result.block, true);
    assert.match(result.reason, /mcp-code-mode test -- npm test/);
    assert.equal(event.input.command, 'npm test');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('advisory mode registers nothing and bypass env disables the guard', async () => {
  const advisory = await loadGenerated({ enforce: false, enforceMode: 'rewrite' });
  try {
    const { pi, handlers } = makePi();
    advisory.mod.default(pi);
    assert.equal(handlers.length, 0);
  } finally {
    rmSync(advisory.dir, { recursive: true, force: true });
  }
  const enforcing = await loadGenerated({ enforce: true, enforceMode: 'rewrite' });
  const previous = process.env.CODEMODE_ENFORCE;
  try {
    const { pi, fire } = makePi();
    enforcing.mod.default(pi);
    process.env.CODEMODE_ENFORCE = '0';
    const bypassed = { toolName: 'bash', input: { command: 'npm test' } };
    assert.deepEqual(fire(bypassed), []);
    assert.equal(bypassed.input.command, 'npm test');
    assert.equal(enforcing.mod.isGuardBypassed({ CODEMODE_ENFORCE: 'off' }), isEnforceBypassed({ CODEMODE_ENFORCE: 'off' }));
  } finally {
    if (previous === undefined) delete process.env.CODEMODE_ENFORCE;
    else process.env.CODEMODE_ENFORCE = previous;
    rmSync(enforcing.dir, { recursive: true, force: true });
  }
});

test('setup installs the guard extension for pi and gentle-shell, idempotently', () => {
  const home = tempDir();
  try {
    const first = setupMcpEntries({ agents: ['pi', 'gentle-shell'], homeDir: home, force: true });
    assert.equal(first.ok, true);
    for (const id of Object.keys(PI_EXTENSION_TARGETS)) {
      const file = guardExtensionPath(id, home);
      assert.equal(existsSync(file), true, `${id} extension written at ${file}`);
      assert.equal(file.endsWith(GUARD_EXTENSION_FILENAME), true);
    }
    const guardOf = (res, id) => res.results.find((r) => r.target === id).guard;
    assert.equal(guardOf(first, 'pi').status, 'added');
    const second = setupMcpEntries({ agents: ['pi', 'gentle-shell'], homeDir: home, force: true });
    assert.equal(guardOf(second, 'pi').status, 'ok');
    assert.equal(guardOf(second, 'pi').written, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup does not install the guard for harnesses without Pi extensions', () => {
  const home = tempDir();
  try {
    const res = setupMcpEntries({ agents: ['claude'], homeDir: home, force: true });
    assert.equal(res.ok, true);
    assert.equal(res.results.every((r) => r.guard === undefined), true);
    assert.equal(existsSync(join(home, '.pi', 'agent', 'extensions')), false);
    assert.equal(existsSync(join(home, '.gentle-shell', 'agent', 'extensions')), false);
    assert.equal(res.guard, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('probeGuardExtension flags a tampered extension as modified, not as an older version', () => {
  const home = tempDir();
  try {
    setupMcpEntries({ agents: ['pi'], homeDir: home, force: true });
    const file = guardExtensionPath('pi', home);
    const tampered = readFileSync(file, 'utf8').replace('mcp-code-mode guard:', 'mcp-code-mode GUARD:');
    writeFileSync(file, tampered, 'utf8');
    const probe = probeGuardExtension({ targetId: 'pi', homeDir: home });
    assert.equal(probe.status, 'modified');
    assert.match(probe.message, /integrity hash/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('probeGuardExtension reports not-installed, verified and advisory-only', () => {
  const home = tempDir();
  try {
    assert.equal(probeGuardExtension({ targetId: 'pi', homeDir: home }).status, 'not-installed');
    setupMcpEntries({ agents: ['pi'], homeDir: home, force: true });
    const verified = probeGuardExtension({ targetId: 'pi', homeDir: home });
    assert.equal(verified.status, 'verified');
    assert.equal(verified.enforceMode, 'rewrite');
    writeFileSync(guardExtensionPath('pi', home), renderGuardExtensionSource({ enforce: false }), 'utf8');
    assert.equal(probeGuardExtension({ targetId: 'pi', homeDir: home }).status, 'advisory-only');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setupGuardExtensions creates a backup on forced update and never touches symlink targets', (t) => {
  const home = tempDir();
  try {
    const file = guardExtensionPath('pi', home);
    mkdirSync(join(home, '.pi', 'agent', 'extensions'), { recursive: true });
    const oldContent = '// custom old guard content\n';
    writeFileSync(file, oldContent, 'utf8');

    const refused = setupGuardExtensions({ targets: ['pi'], homeDir: home, force: false });
    assert.equal(refused.results[0].ok, false);
    assert.equal(refused.results[0].status, 'differs');
    assert.match(refused.results[0].fix, /--setup --guards-only --agents pi --force/);

    const updated = setupGuardExtensions({ targets: ['pi'], homeDir: home, force: true });
    assert.equal(updated.results[0].ok, true);
    assert.equal(updated.results[0].status, 'updated');
    assert.ok(updated.results[0].backup, 'forced update must report a backup path');
    assert.equal(readFileSync(updated.results[0].backup, 'utf8'), oldContent);
    assert.match(updated.results[0].backup, /\.bak-\d{8}-\d{6}-[0-9a-f]{6}$/);

    // Symlink target must never be modified or backed up.
    const realTarget = join(home, 'dotfile-guard.js');
    const targetContent = '// dotfile managed guard\n';
    writeFileSync(realTarget, targetContent, 'utf8');
    const gsFile = guardExtensionPath('gentle-shell', home);
    mkdirSync(join(home, '.gentle-shell', 'agent', 'extensions'), { recursive: true });
    try {
      symlinkSync(realTarget, gsFile, 'file');
    } catch (e) {
      t.skip(`symlinks unavailable: ${e.code || e.message}`);
      return;
    }
    const symDryRun = setupGuardExtensions({ targets: ['gentle-shell'], homeDir: home, force: true, dryRun: true });
    assert.equal(symDryRun.results[0].ok, false);
    assert.equal(symDryRun.results[0].status, 'symlink');
    const symRes = setupGuardExtensions({ targets: ['gentle-shell'], homeDir: home, force: true });
    assert.equal(symRes.results[0].ok, false);
    assert.equal(symRes.results[0].status, 'symlink');
    assert.equal(symRes.results[0].backup, undefined);
    assert.equal(readFileSync(realTarget, 'utf8'), targetContent);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('CLI --setup --guards-only repairs guards with backup while preserving MCP config byte-identically and never creating missing MCP files', () => {
  const runMjs = resolve(fileURLToPath(new URL('..', import.meta.url)), 'src', 'run.mjs');
  const home = tempDir('mcm-guards-only-');
  try {
    // (b) When no MCP config exists, --setup --guards-only --agents pi must not create one.
    const mcpPath = join(home, '.pi', 'agent', 'mcp.json');
    const guardPath = guardExtensionPath('pi', home);
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    const first = spawnSync(process.execPath, [runMjs, '--setup', '--guards-only', '--agents', 'pi'], {
      env,
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(first.status, 0, first.stderr + first.stdout);
    const firstReport = JSON.parse(first.stdout);
    assert.equal(firstReport.ok, true);
    assert.equal(firstReport.guardsOnly, true);
    assert.equal(existsSync(guardPath), true, 'guard extension should be created');
    assert.equal(existsSync(mcpPath), false, 'MCP config must NOT be created by --guards-only');

    // (a) Existing custom MCP config must stay byte-identical when repairing a modified guard with --force.
    const customMcp = JSON.stringify({
      mcpServers: {
        codemode: {
          command: 'mcp-code-mode',
          args: [
            '--serve-mcp',
            '--mcp-config', '/path/to/upstreams.json',
            '--policy', 'readonly',
            '--sandbox', 'quickjs',
          ],
        },
      },
    }, null, 2) + '\n';
    writeFileSync(mcpPath, customMcp, 'utf8');
    const outdatedGuard = '// outdated guard body\n';
    writeFileSync(guardPath, outdatedGuard, 'utf8');

    const repaired = spawnSync(process.execPath, [runMjs, '--setup', '--guards-only', '--agents', 'pi', '--force'], {
      env,
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(repaired.status, 0, repaired.stderr + repaired.stdout);
    const repairReport = JSON.parse(repaired.stdout);
    assert.equal(repairReport.ok, true);
    assert.equal(repairReport.results[0].status, 'updated');
    assert.ok(repairReport.results[0].backup, 'guard repair must create a backup');
    assert.equal(readFileSync(repairReport.results[0].backup, 'utf8'), outdatedGuard);
    assert.equal(readFileSync(mcpPath, 'utf8'), customMcp, 'MCP config must stay byte-identical');
    assert.equal(probeGuardExtension({ targetId: 'pi', homeDir: home }).status, 'verified');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
