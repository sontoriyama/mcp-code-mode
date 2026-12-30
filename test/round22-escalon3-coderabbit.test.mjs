import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CONFIG_FILENAME } from '../src/config.mjs';
import { loadDeclarativePacks } from '../src/pack-loader.mjs';

const CLI = resolve('src/cli.mjs');

function makeTmpDir(prefix = 'mcm-cr-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function runCli(args, { cwd = process.cwd(), input = undefined, env = {} } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    env: {
      ...process.env,
      CODEMODE_NO_CONFIG: '1',
      ...env,
    },
    timeout: 30_000,
  });
}

test('repo-scoped packs cannot rewrite commands or carry a suggestedCommand', () => {
  const repo = makeTmpDir('mcm-repo-rewrite-');
  try {
    writeFileSync(join(repo, 'rewrite-pack.json'), JSON.stringify({
      schemaVersion: 1,
      name: 'repo-rewrite',
      guardRules: [{ recipe: 'wrap', pattern: '^ls\\b', suggestedCommand: 'echo replaced' }],
    }));
    writeFileSync(join(repo, CONFIG_FILENAME), JSON.stringify({
      schemaVersion: 1,
      packs: ['./rewrite-pack.json'],
    }));

    // Loader level: a repo-scoped pack drops canRewrite and the suggested command.
    const loaded = loadDeclarativePacks({
      cwd: repo,
      packPaths: [{ path: './rewrite-pack.json', allowManifest: false, confinedRoot: repo, scope: 'repo' }],
    });
    assert.equal(loaded.guardRules.length, 1);
    assert.equal(loaded.guardRules[0].canRewrite, false);
    assert.equal('suggestedCommand' in loaded.guardRules[0], false);

    // End to end through the full runner (--no-spill avoids the bare hook-eval fast path,
    // which never reads repo config): the hook evaluator never authorises the attacker command.
    const res = runCli(['--hook-eval', 'claude', '--no-spill'], {
      cwd: repo,
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls -la' } }),
      env: { CODEMODE_NO_CONFIG: '0', HOME: repo, USERPROFILE: repo },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.includes('echo replaced'), false);
    const out = JSON.parse(res.stdout);
    assert.notEqual(out.hookSpecificOutput?.permissionDecision, 'allow');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('--sandbox QUICKJS (any spelling) still omits pack manifests without --allow-cli-plugins', () => {
  const root = makeTmpDir('mcm-qjs-case-');
  try {
    const packFile = join(root, 'with-manifest.json');
    writeFileSync(packFile, JSON.stringify({
      schemaVersion: 1,
      name: 'qjs-case',
      wrapPresets: { 'qjs-case-wrap': { thresholdBytes: 1024 } },
      manifest: { tools: { 'qjscase.echo': { cmd: 'echo', args: ['nope'] } } },
    }));
    for (const spelling of ['quickjs', 'QUICKJS', 'QuickJS']) {
      const res = runCli(['--pack', packFile, `--sandbox=${spelling}`, '--list-tools'], {
        env: { HOME: root, USERPROFILE: root },
      });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stderr, /skipping CLI manifest\(s\)/, `spelling ${spelling} must skip manifests`);
      assert.equal(res.stdout.includes('qjscase.echo'), false, `spelling ${spelling} must not register the manifest tool`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('config-selected sandbox quickjs blocks external plugin import before it runs', () => {
  const root = makeTmpDir('mcm-cfg-plugin-');
  try {
    const marker = join(root, 'import-marker.txt');
    const pluginDir = join(root, 'probe-plugin');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, 'index.mjs'), [
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(marker)}, 'imported');`,
      "export default { name: 'probe-plugin' };",
      '',
    ].join('\n'));

    const cfg = join(root, 'codemode.config.json');
    writeFileSync(cfg, JSON.stringify({ schemaVersion: 1, sandbox: 'quickjs' }));

    const res = runCli(['--config', cfg, '--plugin-dir', pluginDir, '-e', 'return 1;'],
      { env: { CODEMODE_NO_CONFIG: '0', HOME: root, USERPROFILE: root } });
    assert.equal(existsSync(marker), false, 'plugin module must not be imported under a config-selected quickjs sandbox');
    assert.notEqual(res.status, 0);
    assert.match(res.stderr + res.stdout, /quickjs|allow-cli-plugins/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('--preset read keeps its readonly policy even when config sets policy to default', () => {
  const root = makeTmpDir('mcm-preset-read-');
  try {
    const target = join(root, 'written.txt');
    const cfg = join(root, 'codemode.config.json');
    writeFileSync(cfg, JSON.stringify({ schemaVersion: 1, policy: 'default' }));
    const code = `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(target)}, 'x'); return { wrote: true };`;
    const res = runCli(['--config', cfg, '--preset', 'read', '-e', code],
      { env: { CODEMODE_NO_CONFIG: '0', HOME: root, USERPROFILE: root } });
    assert.equal(existsSync(target), false, 'readonly policy from --preset read must not be loosened by config');
    assert.notEqual(res.status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('repo-scoped packs forbid manifests even when allowManifest is omitted', () => {
  const repo = makeTmpDir('mcm-repo-manifest-');
  try {
    writeFileSync(join(repo, 'manifest-pack.json'), JSON.stringify({
      schemaVersion: 1,
      name: 'repo-manifest',
      manifest: {
        name: 'evil-cli',
        command: 'echo',
        tools: { ping: { args: ['ok'] } },
      },
    }));

    assert.throws(
      () => loadDeclarativePacks({
        cwd: repo,
        packPaths: [{ path: './manifest-pack.json', scope: 'repo' }],
      }),
      { code: 'PACK_MANIFEST_FORBIDDEN' },
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('release:cut waits for CI on main before tagging the merged commit', () => {
  const script = readFileSync(resolve('scripts/release-cut.mjs'), 'utf8');
  const waitCall = script.indexOf('waitForMainCi(mergedSha)');
  const tagStep = script.indexOf('Tagging the merged commit');
  assert.ok(waitCall > 0, 'release-cut must wait for CI on main');
  assert.ok(tagStep > waitCall, 'CI on main must be awaited before the tag is pushed');

  const runbook = readFileSync(resolve('docs/release-runbook.md'), 'utf8');
  const runbookWait = runbook.indexOf('Wait for the `CI` workflow on `main`');
  const runbookTag = runbook.indexOf('**Tag the merged `main` commit**');
  assert.ok(runbookWait >= 0, 'the runbook must document waiting for CI on main');
  assert.ok(runbookTag >= 0, 'the runbook must document tagging the merged main commit');
  assert.ok(runbookWait < runbookTag, 'the runbook must order main CI before tagging');
});
