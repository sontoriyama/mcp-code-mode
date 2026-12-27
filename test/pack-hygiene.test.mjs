import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  runPackVerification,
  validatePackageManifest,
  validatePackTarballEntries,
} from '../scripts/verify-pack.mjs';

const PKG = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));

test('validatePackageManifest: enforces strict engines.node, provenance, zero deps, and zero install scripts', () => {
  // Valid current package.json (once provenance: true is enabled)
  assert.doesNotThrow(() => validatePackageManifest(PKG, '20.10.0'));
  assert.doesNotThrow(() => validatePackageManifest(PKG, '24.12.0'));

  // Rejects running on Node below declared >=20.10.0 floor
  assert.throws(() => validatePackageManifest(PKG, '20.9.0'), /Node\.js runtime 20\.9\.0 does not satisfy/);
  assert.throws(() => validatePackageManifest(PKG, '18.20.0'), /Node\.js runtime 18\.20\.0 does not satisfy/);

  // Accepts explicit bounded ranges (>=floor <ceiling or <=ceiling) while rejecting inverted/exceeded bounds
  assert.doesNotThrow(() => validatePackageManifest({ ...PKG, engines: { node: '>=20.10.0 <25.0.0' } }, '24.12.0'));
  assert.doesNotThrow(() => validatePackageManifest({ ...PKG, engines: { node: '>=20.10.0 <=24.12.0' } }, '24.12.0'));
  assert.throws(() => validatePackageManifest({ ...PKG, engines: { node: '>=20.10.0 <25.0.0' } }, '25.0.0'), /does not satisfy/);
  assert.throws(() => validatePackageManifest({ ...PKG, engines: { node: '>=20.10.0 <20.10.0' } }, '20.10.0'), /empty or inverted/);

  // Rejects missing, wildcard, caret/tilde, or lowered engines.node
  assert.throws(() => validatePackageManifest({ ...PKG, engines: {} }, '24.0.0'), /engines\.node/);
  assert.throws(() => validatePackageManifest({ ...PKG, engines: { node: '>=18.0.0' } }, '24.0.0'), /engines\.node/);
  assert.throws(() => validatePackageManifest({ ...PKG, engines: { node: '*' } }, '24.0.0'), /engines\.node/);
  assert.throws(() => validatePackageManifest({ ...PKG, engines: { node: '^20.10.0' } }, '24.0.0'), /engines\.node/);
  assert.throws(() => validatePackageManifest({ ...PKG, engines: { node: '~20.10.0' } }, '24.0.0'), /engines\.node/);

  // Rejects missing publishConfig.provenance
  assert.throws(
    () => validatePackageManifest({ ...PKG, publishConfig: { access: 'public' } }, '24.0.0'),
    /publishConfig\.provenance/,
  );

  // Rejects accidental runtime dependencies
  assert.throws(
    () => validatePackageManifest({ ...PKG, dependencies: { lodash: '^4.17.21' } }, '24.0.0'),
    /zero runtime dependencies/i,
  );

  // Rejects accidental lifecycle install scripts
  for (const hook of ['preinstall', 'install', 'postinstall', 'prepare', 'prepack', 'postpack']) {
    assert.throws(
      () => validatePackageManifest({ ...PKG, scripts: { ...PKG.scripts, [hook]: 'echo bad' } }, '24.0.0'),
      new RegExp(hook),
    );
  }
});

test('validatePackTarballEntries: blocks residual files, dotfiles, audit logs, and unlisted directories', () => {
  const cleanFiles = [
    { path: 'package.json', size: 1000 },
    { path: 'README.md', size: 2000 },
    { path: 'LICENSE', size: 1000 },
    { path: 'SECURITY.md', size: 1000 },
    { path: 'SKILL.md', size: 1000 },
    { path: 'types.d.ts', size: 1000 },
    { path: 'src/run.mjs', size: 5000 },
    { path: 'src/lib.mjs', size: 3000 },
    { path: 'docs/security-threat-model.md', size: 2500 },
    { path: 'schemas/compact-envelope.schema.json', size: 1200 },
    { path: '.claude-plugin/plugin.json', size: 700 },
    { path: '.claude-plugin/marketplace.json', size: 500 },
    { path: 'gemini-extension.json', size: 600 },
  ];
  assert.doesNotThrow(() => validatePackTarballEntries({ files: cleanFiles, bundled: [] }));

  for (const badPath of [
    'respuesta-gemini-001.txt',
    'DIFF-PARA-AUDITAR.TXT',
    'ultima_respuesta_gemini.txt',
    '.env.local',
    'docs/.DS_Store',
    'src/debug.ndjson',
    'docs/notes.bak',
    'test/v190-audit.test.mjs',
    'scripts/verify-pack.mjs',
    'odd/tasks/plan.md',
    'node_modules/foo/index.js',
  ]) {
    assert.throws(
      () => validatePackTarballEntries({ files: [...cleanFiles, { path: badPath, size: 10 }], bundled: [] }),
      /forbidden|unlisted/i,
      `expected ${badPath} to be rejected`,
    );
  }

  // Missing required file (e.g. docs/security-threat-model.md) is rejected
  assert.throws(
    () => validatePackTarballEntries({
      files: cleanFiles.filter((f) => f.path !== 'docs/security-threat-model.md'),
      bundled: [],
    }),
    /docs\/security-threat-model\.md/,
  );
});

test('runPackVerification: real npm pack --dry-run passes strict manifest and tarball hygiene', { timeout: 60000 }, () => {
  const report = runPackVerification();
  assert.equal(report.ok, true);
  assert.equal(report.name, '@sontoriyama/mcp-code-mode');
  assert.equal(report.engines.node, '>=20.10.0');
  assert.ok(report.entryCount > 10);
  assert.match(report.shasum, /^[0-9a-f]{40}$/);
  assert.match(report.integrity, /^sha512-/);
});
