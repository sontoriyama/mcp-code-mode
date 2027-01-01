import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { renderAgentsRuleBlock } from '../src/agents-rule.mjs';
import { classifyNoisyCommand } from '../src/recipe-rules.mjs';
import { renderGuardExtensionSource } from '../src/pi-extension.mjs';
import {
  WRAP_PRESETS,
  executeRecipe,
  resolveAutoWrapPreset,
  summarizeBiomeOutput,
  summarizeFlyLogsOutput,
  summarizeTypecheckOutput,
  summarizeViteBuildOutput,
  summarizeWrapPreset,
} from '../src/recipes.mjs';
import { redactText } from '../src/redact.mjs';
import { parseCliArgs } from '../src/run.mjs';
import { CANONICAL_SKILL_VERSION, buildSkillContent, renderSlimSkill } from '../src/skills-source.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN = join(ROOT, 'src', 'run.mjs');

async function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'cmc-v240-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('v2.40.0 rule, skills v27, and slim skill cover universal stack and catch-all sentence', () => {
  assert.equal(CANONICAL_SKILL_VERSION, '29');
  const rule = renderAgentsRuleBlock();
  const required = ['bun test', 'bun check', 'bun run build', 'vite build', 'biome check', 'fly logs', 'yarn test', 'tsc', 'docker logs', 'kubectl logs'];
  for (const token of required) {
    assert.ok(rule.includes(token), `AGENTS rule missing "${token}"`);
  }
  assert.match(rule, /any verbose test, build, typecheck, lint, or log command/i);

  for (const target of ['default', 'commandcode', 'antigravity']) {
    const skill = buildSkillContent(target);
    for (const token of required) {
      assert.ok(skill.includes(token), `skill(${target}) missing "${token}"`);
    }
    assert.match(skill, /any verbose test, build, typecheck, lint, or log command/i);
    assert.match(skill, /typecheck.*bun-check.*vite-build.*biome.*fly-logs/);
  }
  const slim = renderSlimSkill();
  for (const token of required) {
    assert.ok(slim.includes(token), `slim skill missing "${token}"`);
  }
  assert.match(slim, /any verbose test, build, typecheck, lint, or log command/i);
});

test('v2.40.0 NOISY_RULES detects bun check, bunx tsc, vite build, biome, and fly logs with preset rewrites', () => {
  const expected = [
    ['bun check', 'wrap', 'mcp-code-mode wrap --preset typecheck -- bun check'],
    ['bun run check', 'wrap', 'mcp-code-mode wrap --preset typecheck -- bun run check'],
    ['bunx tsc --noEmit', 'wrap', 'mcp-code-mode wrap --preset typecheck -- bunx tsc --noEmit'],
    ['pnpm exec tsc --noEmit', 'wrap', 'mcp-code-mode wrap --preset typecheck -- pnpm exec tsc --noEmit'],
    ['vite build', 'wrap', 'mcp-code-mode wrap --preset vite-build -- vite build'],
    ['bunx vite build', 'wrap', 'mcp-code-mode wrap --preset vite-build -- bunx vite build'],
    ['npx vite build --mode prod', 'wrap', 'mcp-code-mode wrap --preset vite-build -- npx vite build --mode prod'],
    ['biome check src/', 'wrap', 'mcp-code-mode wrap --preset biome -- biome check src/'],
    ['biome lint .', 'wrap', 'mcp-code-mode wrap --preset biome -- biome lint .'],
    ['bunx biome ci .', 'wrap', 'mcp-code-mode wrap --preset biome -- bunx biome ci .'],
    ['fly logs -a my-app', 'wrap', 'mcp-code-mode wrap --preset fly-logs -- fly logs -a my-app'],
    ['flyctl logs --no-tail', 'wrap', 'mcp-code-mode wrap --preset fly-logs -- flyctl logs --no-tail'],
  ];
  for (const [cmd, recipe, suggested] of expected) {
    const res = classifyNoisyCommand(cmd);
    assert.ok(res, `expected "${cmd}" to match`);
    assert.equal(res.recipe, recipe, `wrong recipe for "${cmd}"`);
    assert.equal(res.suggestedCommand, suggested, `wrong suggestion for "${cmd}"`);
    assert.equal(res.canRewrite, true, `expected "${cmd}" to be rewritable`);
  }

  // Exclusions: version/help, already wrapped, non-matching subcommands
  for (const skip of [
    'bunx tsc --version',
    'bunx tsc -v',
    'vite build --help',
    'biome check --version',
    'fly logs --help',
    'fly status',
    'biome format --write .',
    'mcp-code-mode wrap --preset fly-logs -- fly logs',
  ]) {
    assert.equal(classifyNoisyCommand(skip), null, `expected "${skip}" to stay untouched`);
  }

  // Pi/Gentle Shell guard extension carries preset metadata
  const extSource = renderGuardExtensionSource({ enforce: true, enforceMode: 'rewrite' });
  assert.match(extSource, /"preset":\s*"fly-logs"/);
  assert.match(extSource, /"preset":\s*"vite-build"/);
  assert.match(extSource, /"preset":\s*"typecheck"/);
  assert.match(extSource, /"preset":\s*"biome"/);
});

test('v2.40.0 resolveAutoWrapPreset resolves new presets cleanly', () => {
  for (const name of ['typecheck', 'bun-check', 'vite-build', 'biome', 'fly-logs']) {
    assert.ok(Object.hasOwn(WRAP_PRESETS, name), `missing preset ${name}`);
  }
  assert.equal(resolveAutoWrapPreset(['bun', 'check']).name, 'typecheck');
  assert.equal(resolveAutoWrapPreset(['bun', 'run', 'check']).name, 'typecheck');
  assert.equal(resolveAutoWrapPreset(['bunx', 'vite', 'build']).name, 'vite-build');
  assert.equal(resolveAutoWrapPreset(['npx', 'vite', 'build']).name, 'vite-build');
  assert.equal(resolveAutoWrapPreset(['biome', 'check', '.']).name, 'biome');
  assert.equal(resolveAutoWrapPreset(['biome', 'lint', 'src']).name, 'biome');
  assert.equal(resolveAutoWrapPreset(['biome', 'ci']).name, 'biome');
  assert.equal(resolveAutoWrapPreset(['fly', 'logs', '-a', 'app']).name, 'fly-logs');
  assert.equal(resolveAutoWrapPreset(['flyctl', 'logs']).name, 'fly-logs');
});

test('v2.40.0 typecheck / bun-check summarizer groups TS errors by code and file', () => {
  const fixture = [
    'src/app.ts(10,5): error TS2322: Type "string" is not assignable to type "number".',
    'src/app.ts(14,9): error TS2322: Type "boolean" is not assignable to type "number".',
    'src/api.ts:22:3 - error TS2345: Argument of type "null" is not assignable.',
    'src/app.ts(28,1): error TS7006: Parameter "x" implicitly has an "any" type.',
    'Found 4 errors in 2 files.',
  ].join('\n');
  const summary = summarizeTypecheckOutput(fixture);
  assert.ok(summary);
  assert.equal(summary.kind, 'typecheck');
  assert.equal(summary.totalErrors, 4);
  assert.equal(summary.totalFiles, 2);
  assert.equal(summary.byCode[0].code, 'TS2322');
  assert.equal(summary.byCode[0].count, 2);
  assert.equal(summary.topFiles[0].file, 'src/app.ts');
  assert.equal(summary.topFiles[0].count, 3);
  assert.deepEqual(summarizeWrapPreset('bun-check', fixture), summary);
  assert.equal(summarizeTypecheckOutput('All good, 0 errors.'), null);
});

test('v2.40.0 vite-build summarizer reports duration, chunk count, top 5 largest, warnings and errors', () => {
  const fixture = [
    'vite v6.1.0 building for production...',
    'transforming (128) src/index.ts',
    'dist/index.html                  0.45 kB │ gzip:   0.29 kB',
    'dist/assets/index-abc.js       420.50 kB │ gzip: 132.10 kB',
    'dist/assets/vendor-def.js      612.25 kB │ gzip: 198.40 kB',
    'dist/assets/ui-ghi.js          120.00 kB │ gzip:  35.00 kB',
    'dist/assets/i18n-en.js          12.00 kB │ gzip:   4.00 kB',
    'dist/assets/i18n-es.js          14.00 kB │ gzip:   4.50 kB',
    'dist/assets/i18n-fr.js          11.00 kB │ gzip:   3.80 kB',
    'dist/assets/style-xyz.css       48.00 kB │ gzip:   9.20 kB',
    '(!) Some chunks are larger than 500 kB after minification.',
    '✓ built in 2.34s',
  ].join('\n');
  const summary = summarizeViteBuildOutput(fixture);
  assert.ok(summary);
  assert.equal(summary.kind, 'vite-build');
  assert.equal(summary.duration, '2.34s');
  assert.equal(summary.chunkCount, 8);
  assert.equal(summary.largestChunks.length, 5);
  assert.equal(summary.largestChunks[0].file, 'dist/assets/vendor-def.js');
  assert.equal(summary.largestChunks[0].sizeKb, 612.25);
  assert.equal(summary.largestChunks[0].gzipKb, 198.4);
  assert.equal(summary.warnings.length, 1);
  assert.equal(summary.errors.length, 0);
});

test('v2.40.0 biome summarizer groups diagnostics by rule and top files', () => {
  const fixture = [
    'src/foo.ts:12:4 lint/correctness/noUnusedVariables  FIXABLE ━━━━━━━',
    '  ! This variable is unused.',
    'src/bar.ts:3:1 lint/correctness/noUnusedVariables  FIXABLE ━━━━━━━',
    '  ! This variable is unused.',
    'src/foo.ts:20:1 format ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '  × Formatter would have printed the following content:',
    'src/baz.ts format ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '  × Formatter would have printed the following content:',
    'Cannot parse file',
    'The format is wrong',
    'Checked 15 files in 42ms. Found 4 errors.',
  ].join('\n');
  const summary = summarizeBiomeOutput(fixture);
  assert.ok(summary);
  assert.equal(summary.kind, 'biome');
  assert.equal(summary.totalDiagnostics, 4);
  assert.equal(summary.totalFiles, 3);
  assert.equal(summary.byRule[0].rule, 'format');
  assert.equal(summary.byRule[0].count, 2);
  assert.equal(summary.byRule[1].rule, 'lint/correctness/noUnusedVariables');
  assert.equal(summary.byRule[1].count, 2);
  assert.equal(summary.topFiles[0].file, 'src/foo.ts');
  assert.equal(summary.topFiles[0].count, 2);
});

test('v2.40.0 fly-logs summarizer collapses Pino info and healthchecks, keeps level>=40, alloc_id, OOMs, restarts', () => {
  const fixture = [
    '2026-12-31T01:00:00Z app[148ed11a6e9408] mad [info] {"level":30,"msg":"server started"}',
    '2026-12-31T01:00:01Z app[148ed11a6e9408] mad [info] {"level":30,"msg":"request ok"}',
    '2026-12-31T01:00:02Z app[148ed11a6e9408] mad [info] GET /healthz 200 OK',
    '2026-12-31T01:00:02Z app[148ed11a6e9408] mad [info] GET /healthz 200 OK error=null',
    '2026-12-31T01:00:03Z app[148ed11a6e9408] mad [info] {"level":40,"msg":"slow query","ms":1200}',
    '2026-12-31T01:00:04Z app[148ed11a6e9408] mad [error] {"level":50,"alloc_id":"148ed11a6e9408","msg":"db error"}',
    '2026-12-31T01:00:04Z app[148ed11a6e9408] mad [error] db connection refused',
    '2026-12-31T01:00:05Z runner[148ed11a6e9408] mad [info] Out of memory: Killed process 42 (node)',
    '2026-12-31T01:00:06Z runner[148ed11a6e9408] mad [info] Main child exited normally with code: 137',
    '2026-12-31T01:00:07Z app[148ed11a6e9408] mad [info] {"level":30,"msg":"Starting machine"}',
    '2026-12-31T01:00:08Z app[148ed11a6e9408] mad [info] {"level":30,"msg":"Main child exited normally with code: 137"}',
    '2026-12-31T01:00:09Z app[148ed11a6e9408] mad [info] {"level":30,"msg":"Out of memory detected"}',
  ].join('\n');
  const summary = summarizeFlyLogsOutput(fixture);
  assert.equal(summary.kind, 'fly-logs');
  assert.equal(summary.totalLines, 12);
  assert.equal(summary.omittedPinoInfoLines, 2);
  assert.equal(summary.omittedHealthcheckLines, 2);
  assert.equal(summary.omittedNoiseLines, 4);
  assert.deepEqual(summary.allocIds, ['148ed11a6e9408']);
  assert.equal(summary.ooms.length, 2);
  assert.equal(summary.restarts.length, 3);
  assert.equal(summary.events.length, 3);
});

test('v2.40.0 executeRecipe wrap emits structuredSummary and preserves spill', async () => {
  await withTempDir(async (spillDir) => {
    const padding = Array.from({ length: 120 }, (_, i) => `src/f${i % 3}.ts(${i + 1},1): error TS2322: bad assignment`).join('\n');
    const res = await executeRecipe({
      name: 'wrap',
      command: ['bun', 'check'],
      resolvedPreset: 'typecheck',
      thresholdBytes: 256,
      spillDir,
      spawnFn: async () => ({ exitCode: 1, stdout: padding, stderr: '' }),
    });
    assert.equal(res.exitCode, 1);
    assert.equal(res.passthrough, false);
    assert.equal(res.payload.preset, 'typecheck');
    assert.equal(res.payload.structuredSummary.kind, 'typecheck');
    assert.equal(res.payload.structuredSummary.totalErrors, 120);
    assert.equal(res.payload.structuredSummary.totalFiles, 3);
    assert.ok(readFileSync(res.payload.spill.path, 'utf8').includes('src/f0.ts(1,1)'));
  });
});

test('v2.40.0 redactText scrubs whsec_ and FlyV1/flyv1 while preserving Chrome extension IDs', () => {
  const whsec = 'whsec_1234567890abcdef1234567890abcdef';
  const flyHeader = 'FlyV1 fm2_lJPECAAAAAAAG_fake_token_value_1234567890';
  const flyUnderscore = 'flyv1_abcdef1234567890abcdef1234567890';
  const chromeId = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';
  const chromeUrl = `chrome-extension://${chromeId}/popup.html`;

  const r1 = redactText(`STRIPE_WEBHOOK=${whsec}`);
  assert.equal(r1.text, 'STRIPE_WEBHOOK=[redacted]');
  assert.ok(r1.count >= 1);

  const r2 = redactText(`Authorization: ${flyHeader}`);
  assert.equal(r2.text.includes('fm2_lJPEC'), false);
  assert.match(r2.text, /\[redacted\]/);

  const r3 = redactText(`FLY_API_TOKEN=${flyUnderscore}`);
  assert.equal(r3.text.includes(flyUnderscore), false);
  assert.match(r3.text, /\[redacted\]/);

  const r4 = redactText(`Bare ${flyHeader} token`);
  assert.equal(r4.text, 'Bare [redacted] token');

  // Base64 webhook secrets with +, /, = must redact completely
  const r5 = redactText('whsec_AbCdEfGhIjKlMnOp+QrStUvWxYz12345');
  assert.equal(r5.text, '[redacted]');
  const r6 = redactText('whsec_AbCdEfGhIjKlMnOp/QrStUvWxYz123==');
  assert.equal(r6.text, '[redacted]');

  // FlyV1 single and multi-member tokens must not consume trailing fields
  const r7 = redactText('FlyV1 fm2_abcdefghijklmnop,status=failed');
  assert.equal(r7.text, '[redacted],status=failed');
  const r8 = redactText('FlyV1 fm2_abcdefghijklmnop==,fm1r_1234567890abcdef');
  assert.equal(r8.text, '[redacted]');
  const r9 = redactText('FlyV1 fm2_abcdefghijklmnop,very_long_api_key=supersecretvalue');
  assert.equal(r9.text, '[redacted],very_long_api_key=[redacted]');

  // Chrome extension IDs must NOT be redacted (32 lowercase chars a-p)
  const neg1 = redactText(chromeId);
  assert.equal(neg1.text, chromeId);
  assert.equal(neg1.count, 0);

  const neg2 = redactText(chromeUrl);
  assert.equal(neg2.text, chromeUrl);
  assert.equal(neg2.count, 0);
});

test('v2.40.0 PowerShell DX allows omitting -- before known recipe commands without breaking wrap node hint', () => {
  const testNpm = parseCliArgs(['test', 'npm', 'test']);
  assert.equal(testNpm.mode, 'recipe');
  assert.equal(testNpm.recipeName, 'test');
  assert.deepEqual(testNpm.recipeCommand, ['npm', 'test']);

  const testBun = parseCliArgs(['test', 'bun', 'test', '--bail']);
  assert.deepEqual(testBun.recipeCommand, ['bun', 'test', '--bail']);

  const testNode = parseCliArgs(['test', 'node', '--test']);
  assert.deepEqual(testNode.recipeCommand, ['node', '--test']);

  const buildVite = parseCliArgs(['build', 'vite', 'build']);
  assert.equal(buildVite.recipeName, 'build');
  assert.deepEqual(buildVite.recipeCommand, ['vite', 'build']);

  const wrapFly = parseCliArgs(['wrap', '--preset', 'fly-logs', 'fly', 'logs', '-a', 'my-app']);
  assert.equal(wrapFly.recipeName, 'wrap');
  assert.equal(wrapFly.recipePreset, 'fly-logs');
  assert.deepEqual(wrapFly.recipeCommand, ['fly', 'logs', '-a', 'my-app']);

  // Unknown flag before command still fails with usage error
  const badFlag = spawnSync(process.execPath, [RUN, 'wrap', '--bogus-flag', 'fly', 'logs'], { encoding: 'utf8' });
  assert.equal(badFlag.status, 2);

  // `wrap node x.mjs` still produces the PowerShell `--` hint
  const wrapNode = spawnSync(process.execPath, [RUN, 'wrap', 'node', 'x.mjs'], { encoding: 'utf8' });
  assert.equal(wrapNode.status, 2);
  assert.match(wrapNode.stderr, /wrap takes its command after "--"/);
  assert.match(wrapNode.stderr, /PowerShell/);
});
