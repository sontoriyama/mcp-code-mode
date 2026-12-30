import test from 'node:test';
import assert from 'node:assert/strict';
import { computeNextVersion, bumpVersionInText, sealChangelog } from '../scripts/release-cut.mjs';

test('release-cut computes the next semantic version', () => {
  assert.equal(computeNextVersion('2.36.2', 'patch'), '2.36.3');
  assert.equal(computeNextVersion('2.36.2', 'minor'), '2.37.0');
  assert.equal(computeNextVersion('2.36.2', 'major'), '3.0.0');
  assert.throws(() => computeNextVersion('2.36.2', 'huge'));
});

test('release-cut replaces the previous version string in manifests only', () => {
  assert.equal(
    bumpVersionInText('"@sontoriyama/mcp-code-mode@2.36.2"', '2.36.2', '2.36.3'),
    '"@sontoriyama/mcp-code-mode@2.36.3"',
  );
  assert.equal(bumpVersionInText('no version here', '2.36.2', '2.36.3'), 'no version here');
});

test('release-cut seals the Unreleased changelog section with the new version', () => {
  const input = '# Changelog\n\n## [Unreleased]\n\n### Changed\n\n- x\n\n## [2.36.1] - 2026-12-01\n';
  const out = sealChangelog(input, '2.36.3', '2026-12-30');
  assert.match(out, /## \[2\.36\.3\] - 2026-12-30/);
  assert.doesNotMatch(out, /\[Unreleased\]/);
  assert.match(out, /## \[2\.36\.1\] - 2026-12-01/);
});
