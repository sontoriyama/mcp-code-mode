// Ronda 11L / T2 (S3): Pi / Gentle Shell recipe-guard extension generator and install.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { classifyNoisyCommand, isEnforceBypassed } from '../src/recipe-rules.mjs';
import {
  GUARD_EXTENSION_FILENAME,
  PI_EXTENSION_TARGETS,
  guardExtensionPath,
  probeGuardExtension,
  renderGuardExtensionSource,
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
      'pytest -q',
      'go test ./...',
      'cargo test',
      'npm run build',
      'tsc -p tsconfig.json',
      'docker logs app',
      'gh run view 123 --log',
      'gh run view 123 --log --repo owner/repo',
      'gh issue view 123',
      'gh issue view 123 -R owner/repo',
      'gh issue view 123 --repo=owner/repo',
      'gh api repos/owner/name/issues/123/timeline?per_page=100',
      'gh api --paginate repos/owner/name/issues/123/timeline',
      'gh pr view 42',
      'gh pr view 42 -R owner/repo',
      'gh issue view 1 -R o/r && echo hi',
      'gh issue list',
      'gh pr list',
      'gh issue create --title x',
      'gh api repos/o/r/issues/1/comments',
      'mcp-code-mode gh-issue owner/repo 123',
      'node /x/run.mjs gh-issue owner/repo 123',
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

    const safe = { toolName: 'bash', input: { command: 'git status' } };
    assert.deepEqual(fire(safe), []);
    assert.equal(safe.input.command, 'git status');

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
