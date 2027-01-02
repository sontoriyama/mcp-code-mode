import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WRAP_PRESETS, resolveWrapPreset } from '../src/recipes.mjs';
import { classifyNoisyCommand } from '../src/recipe-rules.mjs';

const RUN = join(process.cwd(), 'src', 'run.mjs');

function runCli(args, env = {}) {
  try {
    return { status: 0, stdout: execFileSync(process.execPath, [RUN, ...args], { encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (err) {
    return { status: err.status ?? 1, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? '') };
  }
}

test('R12 wrap presets: every documented preset is resolvable and carries its own threshold', () => {
  const expected = ['git-diff', 'git-log', 'gh-log', 'npm-build', 'docker-logs', 'kubectl', 'terraform', 'cloud-json', 'curl-v', 'sql', 'journal'];
  for (const name of expected) {
    const preset = resolveWrapPreset(name);
    assert.ok(preset, `preset ${name} missing`);
    assert.equal(typeof preset.thresholdBytes, 'number');
    assert.equal(WRAP_PRESETS[name], preset);
  }
  assert.equal(resolveWrapPreset('nope'), null);
  assert.equal(resolveWrapPreset('toString'), null);
});

test('R12 wrap presets: --preset applies its threshold and grep, and explicit flags win', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-r12-preset-'));
  try {
    // ~6 KB of 80-byte lines: under the default 8192 threshold (passthrough) but above the
    // 4096 threshold the git-diff preset sets.
    const code = 'for (let i = 0; i < 80; i++) console.log("diff --git line " + i + " " + "x".repeat(60));';
    // 6 KB stays under the default 8192-byte threshold, so the same command passes through there.
    const direct = runCli(['wrap', '--', process.execPath, '-e', code], { CODEMODE_SPILL_DIR: dir });
    assert.equal(direct.status, 0);
    assert.match(direct.stdout, /diff --git line 0/);

    const preset = runCli(['wrap', '--preset', 'git-diff', '--', process.execPath, '-e', code], { CODEMODE_SPILL_DIR: dir });
    assert.equal(preset.status, 0);
    assert.match(preset.stdout, /"thresholdBytes":4096/);
    assert.match(preset.stdout, /"spill":\{"path"/);

    const explicit = runCli(['wrap', '--preset', 'git-diff', '--threshold', '65536', '--', process.execPath, '-e', 'console.log("small");'], { CODEMODE_SPILL_DIR: dir });
    assert.equal(explicit.status, 0);
    assert.equal(explicit.stdout.trim(), 'small');

    const unknown = runCli(['wrap', '--preset', 'nope', '--', process.execPath, '-e', 'console.log(1)']);
    assert.notEqual(unknown.status, 0);
    assert.match(unknown.stderr, /unknown wrap preset/);

    const wrongRecipe = runCli(['test', '--preset', 'git-diff', '--', 'echo', 'hi']);
    assert.notEqual(wrongRecipe.status, 0);
    assert.match(wrongRecipe.stderr, /--preset requires the wrap subcommand/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R12 guard rules: git diff, git log -p, docker logs and journalctl are rewritten to wrap', () => {
  for (const cmd of ['git diff', 'git diff HEAD~1', 'git log -p', 'git log --oneline -p -n 5', 'docker logs web', 'journalctl -u nginx']) {
    const res = classifyNoisyCommand(cmd);
    assert.ok(res, `expected "${cmd}" to be classified`);
    assert.equal(res.recipe, 'wrap', `wrong recipe for "${cmd}"`);
  }
  // Already-quiet git commands stay untouched.
  for (const cmd of ['git log --oneline -n 20', 'git status --short', 'git diff --stat']) {
    const res = classifyNoisyCommand(cmd);
    if (res) assert.notEqual(res.recipe, 'wrap', `"${cmd}" must not be rewritten`);
  }
  // Long forms of git log/status are covered by the same wrap recipe.
  for (const cmd of ['git log', 'git status']) {
    assert.equal(classifyNoisyCommand(cmd)?.recipe, 'wrap', `expected "${cmd}" to be rewritten to wrap`);
  }
});
