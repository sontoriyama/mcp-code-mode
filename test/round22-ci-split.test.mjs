import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const PKG = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));
const CI_YML = readFileSync(resolve('.github/workflows/ci.yml'), 'utf8').replace(/\r\n/g, '\n');

// Test files that intentionally stay outside `npm test`: binary.test.mjs runs through
// `npm run test:binary`, and the two remaining files are legacy suites kept on disk but
// never wired into the npm scripts.
const OUTSIDE_SUITE = new Set([
  'binary.test.mjs',
  'ronda-4-cr-hardening.test.mjs',
  'round12-noise-presets.test.mjs',
]);

function testFilesIn(script) {
  return (PKG.scripts[script] ?? '').split(/\s+/).filter((part) => part.startsWith('test/'));
}

test('npm test: runs the fast unit group, then the slow group, and lists every suite file exactly once', () => {
  assert.equal(PKG.scripts.test, 'npm run test:fast && npm run test:slow');

  const fast = testFilesIn('test:fast');
  const slow = testFilesIn('test:slow');
  assert.ok(fast.length > 0, 'test:fast must list files explicitly');
  assert.ok(slow.length > 0, 'test:slow must list files explicitly');

  const overlap = fast.filter((file) => slow.includes(file));
  assert.deepEqual(overlap, [], 'fast and slow groups must be disjoint');

  const listed = new Set([...fast, ...slow]);
  const onDisk = readdirSync(resolve('test'))
    .filter((name) => name.endsWith('.test.mjs'))
    .map((name) => `test/${name}`);
  const expected = onDisk.filter((file) => !OUTSIDE_SUITE.has(file.slice('test/'.length)));

  assert.deepEqual([...listed].sort(), expected.sort(),
    'every test/*.test.mjs (except the documented exclusions) must appear in test:fast or test:slow');

  // Both groups must keep the shared harness flags so a split never loses isolation.
  for (const script of ['test:fast', 'test:slow']) {
    assert.match(PKG.scripts[script], /^node --test --import \.\/test\/setup-env\.mjs --test-concurrency=2 /,
      `${script} must invoke node --test with the shared setup-env import`);
  }
});

test('CI runs a reduced matrix on pull requests and the full matrix on main', () => {
  // Fast feedback job exists, is pull-request only, and runs the unit group.
  assert.match(CI_YML, /\n  unit:\n    if: github\.event_name == 'pull_request'\n/);
  assert.match(CI_YML, /run: npm run test:fast/);

  // The test matrix keeps Node 20.10.0 / 22 / 24 and macOS for main pushes.
  assert.match(CI_YML, /fromJSON\('\["20\.10\.0", "22", "24"\]'\)/);
  assert.match(CI_YML, /fromJSON\('\["ubuntu-latest", "macos-15-intel", "windows-latest"\]'\)/);

  // Pull requests drop macOS and stay on Node 24 only.
  assert.match(CI_YML, /github\.event_name == 'pull_request' && fromJSON\('\["ubuntu-latest", "windows-latest"\]'\)/);
  assert.match(CI_YML, /github\.event_name == 'pull_request' && fromJSON\('\["24"\]'\)/);

  // Main pushes (not PRs) still run the OS-specific Bun, binary, and QuickJS jobs.
  assert.match(CI_YML, /on:\n  push:\n    branches: \[main\]\n  pull_request:/);
  assert.equal((CI_YML.match(/github\.event_name == 'pull_request' && fromJSON/g) ?? []).length, 5,
    'all five matrix axes (os/node for test, bun-test, pack-binary, quickjs-sandbox) must reduce on PRs');
});
