import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  SUPPORTED_PLUGIN_API_VERSION,
  collectPluginProjectors,
  loadExternalPlugins,
  normalizeExternalPlugin,
  validatePluginContract,
} from '../src/plugin-loader.mjs';
import { projectPayload } from '../src/project.mjs';
import { runProgram } from '../src/lib.mjs';

function makeTmpDir(prefix = 'mcm-r24-lb-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('Level B contract: defaults apiVersion to 1 and capabilities to false/false', () => {
  const plugin = normalizeExternalPlugin({ name: 'demoPlugin' });
  assert.equal(plugin.apiVersion, SUPPORTED_PLUGIN_API_VERSION);
  assert.deepEqual(plugin.capabilities, { requiresExec: false, requiresNetwork: false });
  assert.equal(plugin.projectors.length, 0);
  assert.ok(Object.isFrozen(plugin.capabilities));
  assert.ok(Object.isFrozen(plugin.projectors));
});

test('Level B contract: rejects unsupported apiVersion with PLUGIN_API_VERSION_UNSUPPORTED', () => {
  assert.throws(
    () => normalizeExternalPlugin({ name: 'badVer', apiVersion: 2 }),
    (err) => err?.code === 'PLUGIN_API_VERSION_UNSUPPORTED',
  );
  assert.throws(
    () => normalizeExternalPlugin({ name: 'strVer', apiVersion: '1' }),
    (err) => err?.code === 'PLUGIN_API_VERSION_UNSUPPORTED',
  );
});

test('Level B contract: validates capabilities keys and boolean types strictly', () => {
  const ok = validatePluginContract({
    name: 'capOk',
    apiVersion: 1,
    capabilities: { requiresExec: true, requiresNetwork: false },
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.plugin.capabilities, { requiresExec: true, requiresNetwork: false });

  assert.throws(
    () => normalizeExternalPlugin({ name: 'capBadKey', capabilities: { requiresFs: true } }),
    (err) => err?.code === 'PLUGIN_INVALID_CAPABILITIES',
  );
  assert.throws(
    () => normalizeExternalPlugin({ name: 'capBadType', capabilities: { requiresExec: 'yes' } }),
    (err) => err?.code === 'PLUGIN_INVALID_CAPABILITIES',
  );
});

test('Level B contract: validates projectors and rejects duplicates/invalid entries', () => {
  const plugin = normalizeExternalPlugin({
    name: 'projPlugin',
    apiVersion: 1,
    projectors: [
      {
        name: 'custom-slim',
        match: (node) => Boolean(node?.big),
        project: (node) => ({ value: { small: node.small }, changed: true, stats: { foldedNodes: 1 } }),
      },
    ],
  });
  assert.equal(plugin.projectors.length, 1);
  assert.equal(plugin.projectors[0].name, 'custom-slim');
  assert.equal(plugin.projectors[0].plugin, 'projPlugin');

  assert.throws(() => normalizeExternalPlugin({
    name: 'dupProj',
    projectors: [
      { name: 'same', match: () => false, project: (x) => x },
      { name: 'same', match: () => false, project: (x) => x },
    ],
  }), /duplicate projector/);

  assert.throws(() => normalizeExternalPlugin({
    name: 'noFn',
    projectors: [{ name: 'bad', match: () => true }],
  }), /project\(\) function/);
});

test('projectPayload: pluginProjectors run before declarative profiles, are idempotent, and fail safe on throw', () => {
  const pluginProjectors = collectPluginProjectors([
    normalizeExternalPlugin({
      name: 'orderTest',
      projectors: [
        {
          name: 'boom',
          match: (n) => Boolean(n?.triggerBoom),
          project: () => { throw new Error('projector crash'); },
        },
        {
          name: 'custom-first',
          match: (n) => Boolean(n?.tag === 'hit' && n?.noise),
          project: (n) => ({
            value: { tag: n.tag },
            changed: true,
            stats: { foldedNodes: 1 },
          }),
        },
      ],
    }),
  ]);

  const input = { tag: 'hit', noise: 'x'.repeat(200), triggerBoom: true };
  const projected = projectPayload(input, {
    pluginProjectors,
    profiles: [
      {
        name: 'decl-second',
        match: { keys: ['tag'] },
        keepFields: ['tag', 'noise'],
      },
    ],
  });
  assert.equal(projected.changed, true);
  assert.equal(projected.kind, 'plugin');
  assert.equal(projected.value._projected, 'plugin:custom-first');
  assert.equal(projected.value.noise, undefined);

  // Idempotent second pass
  const second = projectPayload(projected.value, { pluginProjectors });
  assert.equal(second.changed, false);
});

test('Anexo B invariants: run_code sees raw payload while envelope result is projected and redacted', async () => {
  const dir = makeTmpDir();
  try {
    const pluginDir = join(dir, 'slim-plugin');
    const pluginFile = join(dir, 'slim-plugin.mjs');
    writeFileSync(pluginFile, `
      export const apiVersion = 1;
      export const name = 'anexoTest';
      export const capabilities = { requiresExec: false, requiresNetwork: false };
      export const tools = {
        getRaw: {
          annotations: { readOnlyHint: true },
          handler: async () => ({
            kind: 'huge',
            keep: 'hello',
            noise: 'z'.repeat(250),
            secret: 'sk-1234567890abcdefghijklmnopqrstuvwxyz',
          }),
        },
      };
      export const projectors = [
        {
          name: 'anexo-slim',
          match: (n) => n && typeof n === 'object' && n.kind === 'huge',
          project: (n) => ({
            value: { keep: n.keep, secret: n.secret },
            changed: true,
            stats: { foldedNodes: 1 },
          }),
        },
      ];
      export default { apiVersion, name, capabilities, tools, projectors };
    `);

    const outcome = await runProgram({
      code: `
        const raw = await tools.anexoTest.getRaw({});
        return { sawNoise: typeof raw.noise === 'string' && raw.noise.length === 250, data: raw };
      `,
      config: {
        pluginDirs: [pluginFile],
        project: true,
        outDir: dir,
        redact: true,
      },
    });
    const env = outcome.envelope ?? outcome;
    assert.equal(env.ok, true, JSON.stringify(env));
    assert.equal(env.result.sawNoise, true, 'inside run_code tool must see raw unprojected payload');
    assert.equal(env.result.data._projected, 'plugin:anexo-slim');
    assert.equal(env.result.data.noise, undefined);
    assert.equal(env.result.data.secret.includes('sk-1234567890'), false, 'secret must be redacted');
    assert.equal(env.projection?.kind, 'plugin');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Official plugins git and himalaya declare apiVersion 1 and explicit capabilities', async () => {
  const plugins = await loadExternalPlugins({
    pluginDirs: [
      resolve('examples/plugins/git'),
      resolve('examples/plugins/himalaya'),
    ],
  });
  const git = plugins.find((p) => p.name === 'git');
  const himalaya = plugins.find((p) => p.name === 'himalaya');
  assert.ok(git);
  assert.equal(git.apiVersion, 1);
  assert.deepEqual(git.capabilities, { requiresExec: true, requiresNetwork: false });
  assert.ok(himalaya);
  assert.equal(himalaya.apiVersion, 1);
  assert.deepEqual(himalaya.capabilities, { requiresExec: true, requiresNetwork: true });
});

test('QuickJS guard: external ESM plugin is rejected without --allow-cli-plugins', () => {
  const cli = resolve('src/cli.mjs');
  const plugin = resolve('examples/plugins/issue-pr-slimmer');
  let failed = false;
  let stderr = '';
  try {
    execFileSync(process.execPath, [cli, '--sandbox', 'quickjs', '--plugin-dir', plugin, '-e', 'return 1'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    failed = true;
    stderr = `${e.stderr ?? ''}${e.stdout ?? ''}`;
  }
  assert.equal(failed, true);
  assert.match(stderr, /--allow-cli-plugins/);
});
