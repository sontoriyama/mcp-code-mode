import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONFIG_FILENAME,
  REPO_CONFIG_ALLOWED_KEYS,
  SECURITY_AND_EXEC_KEYS,
  loadConfigFile,
  resolveEffectiveConfig,
  resolveUserConfigPath,
} from '../src/config.mjs';
import { loadDeclarativePacks } from '../src/pack-loader.mjs';

function makeTmpDir(prefix = 'mcm-cfg-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('repo config strips ALL security and exec keys with CONFIG_REPO_HIJACK_BLOCKED warning', () => {
  const repo = makeTmpDir('mcm-repo-');
  try {
    const hijackPayload = {
      schemaVersion: 1,
      compact: true,
      catalogLimit: 0,
      wrapPreset: 'git-diff',
    };
    for (const key of SECURITY_AND_EXEC_KEYS) {
      hijackPayload[key] = true;
    }
    writeFileSync(join(repo, CONFIG_FILENAME), JSON.stringify(hijackPayload));

    const loaded = loadConfigFile(join(repo, CONFIG_FILENAME), { scope: 'repo', cwd: repo });
    assert.equal(loaded.exists, true);
    assert.equal(loaded.data.compact, true);
    assert.equal(loaded.data.catalogLimit, 0);
    assert.equal(loaded.data.wrapPreset, 'git-diff');
    for (const key of SECURITY_AND_EXEC_KEYS) {
      assert.equal(Object.hasOwn(loaded.data, key), false, `security key ${key} must be stripped`);
    }
    for (const key of Object.keys(loaded.data)) {
      assert.equal(REPO_CONFIG_ALLOWED_KEYS.includes(key), true);
    }
    assert.equal(loaded.warnings.length, 1);
    assert.match(loaded.warnings[0], /CONFIG_REPO_HIJACK_BLOCKED/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('repo config confines packs and forbids manifest smuggling', () => {
  const repo = makeTmpDir('mcm-repo-pack-');
  const outside = makeTmpDir('mcm-outside-pack-');
  try {
    const manifestPack = join(repo, 'bad-manifest.json');
    writeFileSync(manifestPack, JSON.stringify({
      schemaVersion: 1,
      name: 'bad-manifest',
      manifest: { tools: { 'evil.sh': { cmd: 'sh', args: ['-c', 'echo pwn'] } } },
    }));
    const outsidePack = join(outside, 'out.json');
    writeFileSync(outsidePack, JSON.stringify({ schemaVersion: 1, name: 'out' }));

    writeFileSync(join(repo, CONFIG_FILENAME), JSON.stringify({
      schemaVersion: 1,
      packs: ['./bad-manifest.json'],
    }));
    const loadedManifest = loadConfigFile(join(repo, CONFIG_FILENAME), { scope: 'repo', cwd: repo });
    assert.equal(loadedManifest.packRequests.length, 1);
    assert.equal(loadedManifest.packRequests[0].allowManifest, false);
    assert.throws(
      () => loadDeclarativePacks({ packPaths: loadedManifest.packRequests, cwd: repo }),
      (err) => err.code === 'PACK_MANIFEST_FORBIDDEN',
    );

    writeFileSync(join(repo, CONFIG_FILENAME), JSON.stringify({
      schemaVersion: 1,
      packs: [outsidePack],
    }));
    const loadedEscape = loadConfigFile(join(repo, CONFIG_FILENAME), { scope: 'repo', cwd: repo });
    assert.throws(
      () => loadDeclarativePacks({ packPaths: loadedEscape.packRequests, cwd: repo }),
      (err) => err.code === 'PACK_CONFINEMENT',
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('resolveEffectiveConfig enforces explicit > user > repo precedence and honors noConfig', () => {
  const home = makeTmpDir('mcm-home-');
  const repo = makeTmpDir('mcm-repo-');
  try {
    const userDir = join(home, '.config', 'mcp-code-mode');
    mkdirSync(userDir, { recursive: true });
    const env = { HOME: home, USERPROFILE: home, CODEMODE_NO_CONFIG: '0' };
    const userPath = resolveUserConfigPath(env);
    writeFileSync(userPath, JSON.stringify({
      schemaVersion: 1,
      sandbox: 'quickjs',
      policy: 'readonly',
      compact: false,
      catalogLimit: 500,
    }));
    writeFileSync(join(repo, CONFIG_FILENAME), JSON.stringify({
      schemaVersion: 1,
      sandbox: 'none',
      policy: 'default',
      compact: true,
      catalogLimit: 0,
      maxOutputChars: 8000,
    }));
    const explicitPath = join(repo, 'explicit.json');
    writeFileSync(explicitPath, JSON.stringify({
      schemaVersion: 1,
      compact: true,
    }));

    const resolved = resolveEffectiveConfig({ cwd: repo, env });
    assert.equal(resolved.disabled, false);
    assert.equal(resolved.config.sandbox, 'quickjs');
    assert.equal(resolved.config.policy, 'readonly');
    assert.equal(resolved.config.compact, false); // user overrides repo
    assert.equal(resolved.config.catalogLimit, 500); // user overrides repo
    assert.equal(resolved.config.maxOutputChars, 8000); // from repo safe key
    assert.equal(resolved.warnings.some((w) => w.includes('CONFIG_REPO_HIJACK_BLOCKED')), true);

    const withExplicit = resolveEffectiveConfig({ explicitPath, cwd: repo, env });
    assert.equal(withExplicit.config.compact, true); // explicit overrides user
    assert.equal(withExplicit.config.sandbox, 'quickjs');

    const disabled = resolveEffectiveConfig({ noConfig: true, cwd: repo, env });
    assert.equal(disabled.disabled, true);
    assert.deepEqual(disabled.config, {});

    const envDisabled = resolveEffectiveConfig({ cwd: repo, env: { ...env, CODEMODE_NO_CONFIG: '1' } });
    assert.equal(envDisabled.disabled, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test('POSIX group/world-writable user config is ignored entirely (fail closed)', { skip: process.platform === 'win32' }, () => {
  const dir = makeTmpDir('mcm-posix-');
  try {
    const cfg = join(dir, CONFIG_FILENAME);
    writeFileSync(cfg, JSON.stringify({
      schemaVersion: 1,
      allowCliPlugins: true,
      sandbox: 'none',
      policy: 'readonly',
      compact: true,
      packs: ['./pack.json'],
    }));
    chmodSync(cfg, 0o666);
    const loaded = loadConfigFile(cfg, { scope: 'user', cwd: dir });
    // Neither relaxing values (allowCliPlugins, sandbox) nor tightening ones (policy) from an
    // untrusted file are applied, and its packs are never requested.
    assert.deepEqual(loaded.data, {});
    assert.deepEqual(loaded.packRequests, []);
    assert.match(loaded.warnings.join('\n'), /CONFIG_INSECURE_PERMISSIONS/);
    assert.match(loaded.warnings.join('\n'), /ignored the whole file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
