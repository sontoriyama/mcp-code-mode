// Round 13: de-serie quiet presets for the command families agents hit most
// (linters, text search, git status) plus Kiri, the Rust Docker-compatible engine.
// Kiri ships its own `docker` CLI shim, so `docker logs` is already covered by the
// docker-logs preset and the guard; only Kiri's management CLI needs a preset.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { WRAP_PRESETS, resolveWrapPreset } from '../src/recipes.mjs';
import { NOISY_RULES } from '../src/recipe-rules.mjs';

test('round13: lint, rg, git-status and kiri wrap presets exist and resolve', () => {
  for (const name of ['lint', 'rg', 'git-status', 'kiri']) {
    assert.ok(Object.prototype.hasOwnProperty.call(WRAP_PRESETS, name), `missing preset: ${name}`);
    const preset = resolveWrapPreset(name);
    assert.ok(preset && typeof preset.thresholdBytes === 'number', `preset ${name} must fix a threshold`);
    assert.ok(typeof preset.grep === 'string' && preset.grep.length > 0, `preset ${name} must fix a line filter`);
  }
});

test('round13: lint preset filters compiler and linter diagnostics', () => {
  const { grep } = resolveWrapPreset('lint');
  const re = new RegExp(grep, 'i');
  assert.match('src/app.mjs(12,5): error TS2322: Type mismatch', re);
  assert.match('  12:5  warning  Unexpected console statement  no-console', re);
  assert.doesNotMatch('Compiling 42 files...', re);
});

test('round13: git-status preset keeps the porcelain summary lines', () => {
  const { grep } = resolveWrapPreset('git-status');
  const re = new RegExp(grep);
  assert.match('On branch release/v2.33.0', re);
  assert.match('\tmodified:   src/run.mjs', re);
  assert.doesNotMatch('nothing to commit, working tree clean', re);
});

test('round13: rg preset keeps file:line matches and ignores timestamp-only lines', () => {
  const { grep } = resolveWrapPreset('rg');
  const re = new RegExp(grep, 'i');
  assert.match('src/run.mjs:412:  const preset = resolveWrapPreset(name);', re);
  assert.match('test/round13-quiet-recipes.test.mjs:12:import test from', re);
  assert.doesNotMatch('12:30:45 INFO server listening on :8080', re);
});

test('round13: the synced SKILL.md copies carry the new preset list', () => {
  for (const file of ['SKILL.md', 'skills/antigravity/SKILL.md', 'skills/commandcode/SKILL.md']) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    for (const name of ['lint', 'rg', 'git-status', 'kiri']) {
      assert.ok(text.includes(name), `${file} is out of sync: missing preset ${name}`);
    }
  }
});

test('round13: the guard rewrites kiri diag logs to the wrap recipe', () => {
  const rule = NOISY_RULES.find((r) => r.re.test('kiri diag logs --ui -n 200'));
  assert.ok(rule, 'kiri diag logs must match a noisy rule');
  assert.equal(rule.recipe, 'wrap');
  assert.equal(NOISY_RULES.some((r) => r.re.test('kiri doctor --json')), false, 'kiri doctor output stays untouched');
});

test('round13: docker commands stay covered by the existing docker preset (Kiri shim)', () => {
  assert.ok(resolveWrapPreset('docker-logs'));
  assert.equal(NOISY_RULES.some((r) => r.re.test('docker logs app')), true);
});
