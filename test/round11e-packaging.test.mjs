import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validatePackTarballEntries } from '../scripts/verify-pack.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const readJson = (relPath) => JSON.parse(readFileSync(resolve(REPO_ROOT, relPath), 'utf8'));

const PKG = readJson('package.json');
const PLUGIN = readJson('.claude-plugin/plugin.json');
const MARKETPLACE = readJson('.claude-plugin/marketplace.json');
const GEMINI = readJson('gemini-extension.json');

const MANIFESTS = [
  ['.claude-plugin/plugin.json', PLUGIN, PLUGIN.version],
  ['.claude-plugin/marketplace.json', MARKETPLACE, MARKETPLACE.plugins?.[0]?.version],
  ['gemini-extension.json', GEMINI, GEMINI.version],
];

test('native packaging manifests: valid JSON with name "mcp-code-mode" and package version', () => {
  for (const [label, manifest, version] of MANIFESTS) {
    assert.equal(manifest.name, 'mcp-code-mode', `${label} name`);
    assert.equal(version, PKG.version, `${label} version matches package.json`);
    assert.ok(typeof manifest.description === 'string' && manifest.description.length > 0, `${label} description`);
  }
});

test('plugin and gemini manifests expose the codemode MCP server via npx --serve-mcp', () => {
  for (const [label, manifest] of [
    ['.claude-plugin/plugin.json', PLUGIN],
    ['gemini-extension.json', GEMINI],
  ]) {
    const server = manifest.mcpServers?.codemode;
    assert.ok(server, `${label} mcpServers.codemode`);
    assert.equal(server.command, 'npx', `${label} command`);
    assert.ok(Array.isArray(server.args), `${label} args array`);
    assert.deepEqual(server.args, ['-y', `@sontoriyama/mcp-code-mode@${PKG.version}`, '--serve-mcp'], `${label} args are pinned to the package version`);
  }
});

test('marketplace lists the single mcp-code-mode plugin with matching version', () => {
  assert.equal(MARKETPLACE.owner?.name, 'sontoriyama');
  assert.ok(Array.isArray(MARKETPLACE.plugins));
  assert.equal(MARKETPLACE.plugins.length, 1);
  const entry = MARKETPLACE.plugins[0];
  assert.equal(entry.name, PLUGIN.name);
  assert.equal(entry.version, PKG.version);
  assert.ok(typeof entry.source === 'string' && entry.source.length > 0);
});

test('validatePackTarballEntries accepts a tarball containing the native packaging manifests', () => {
  const cleanFiles = [
    'package.json',
    'README.md',
    'LICENSE',
    'SECURITY.md',
    'SKILL.md',
    'types.d.ts',
    'src/run.mjs',
    'src/lib.mjs',
    'docs/security-threat-model.md',
    'schemas/compact-envelope.schema.json',
    '.claude-plugin/plugin.json',
    '.claude-plugin/marketplace.json',
    'gemini-extension.json',
  ].map((path) => ({ path, size: 100 }));

  assert.doesNotThrow(() => validatePackTarballEntries({ files: cleanFiles, bundled: [] }));

  // Path normalization: './' prefixes, duplicate slashes and Windows separators are accepted.
  const normalized = cleanFiles.map((f) => (f.path.startsWith('.claude-plugin/')
    ? { ...f, path: `./${f.path.replace(/\//g, '\\')}` }
    : f));
  assert.doesNotThrow(() => validatePackTarballEntries({ files: normalized, bundled: [] }));

  // Arbitrary dotfiles stay forbidden even though the three manifests are allow-listed.
  for (const badPath of ['.env.local', 'docs/.DS_Store', '.git/config', 'odd/tasks/plan.md']) {
    assert.throws(
      () => validatePackTarballEntries({ files: [...cleanFiles, { path: badPath, size: 10 }], bundled: [] }),
      /forbidden|unlisted/i,
      `expected ${badPath} to be rejected`,
    );
  }
});
