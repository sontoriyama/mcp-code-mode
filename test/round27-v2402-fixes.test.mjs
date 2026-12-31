import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyNoisyCommand } from '../src/recipe-rules.mjs';
import { resolveAutoWrapPreset } from '../src/recipes.mjs';
import { redactText } from '../src/redact.mjs';
import { summarizeFlyLogsOutput } from '../src/wrap-presets.mjs';

test('v2.40.2 redactText scrubs empty-username URL userinfo and leaves host:port intact', () => {
  const redis = redactText('redis://:s3cr3tCachePass99@cache.internal:6379');
  assert.equal(redis.text, 'redis://[redacted]@cache.internal:6379');
  assert.ok(redis.count >= 1);

  const amqps = redactText('amqps://:myPassWord123@broker.internal:5671/vhost');
  assert.equal(amqps.text, 'amqps://[redacted]@broker.internal:5671/vhost');
  assert.ok(amqps.count >= 1);

  const plainUrl = redactText('https://example.com:8080/path');
  assert.equal(plainUrl.text, 'https://example.com:8080/path');
  assert.equal(plainUrl.count, 0);
});

test('v2.40.2 redactText scrubs standalone Fly.io tokens and Stripe/Clerk keys with _ or -', () => {
  const fo1 = redactText('fo1_abcDEF0123456789');
  assert.equal(fo1.text, '[redacted]');
  assert.ok(fo1.count >= 1);

  const fm2 = redactText('fm2_abcDEF0123456789==');
  assert.equal(fm2.text, '[redacted]');
  assert.ok(fm2.count >= 1);

  const fm1r = redactText('fm1r_abcDEF0123456789');
  assert.equal(fm1r.text, '[redacted]');
  assert.ok(fm1r.count >= 1);

  const fo1Comma = redactText('fo1_abcDEF0123456789,status=failed');
  assert.equal(fo1Comma.text, '[redacted],status=failed');

  const skLive = redactText('sk_live_abc_123-def_4567890');
  assert.equal(skLive.text, '[redacted]');
  assert.ok(skLive.count >= 1);

  const rkTest = redactText('rk_test_foo-bar_1234567890');
  assert.equal(rkTest.text, '[redacted]');
  assert.ok(rkTest.count >= 1);
});

test('v2.40.2 redactText preserves benign git branches while still scrubbing slash secrets', () => {
  const mergeMsg = 'Merge pull request #61 from owner/fix/redact-whsec-flyv1-review';
  const rMerge = redactText(mergeMsg);
  assert.equal(rMerge.text, mergeMsg);
  assert.equal(rMerge.count, 0);

  const branch = 'feat/add-structured-typecheck-preset';
  const rBranch = redactText(branch);
  assert.equal(rBranch.text, branch);
  assert.equal(rBranch.count, 0);

  const ambiguousSlash = redactText('abc-def/q7w8e9r1t2y3u4i5o6p7a8s9');
  assert.equal(ambiguousSlash.text, '[redacted]');
  assert.ok(ambiguousSlash.count >= 1);

  const awsLike = redactText('wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY');
  assert.equal(awsLike.text, '[redacted]');
  assert.ok(awsLike.count >= 1);

  const randomSlash = redactText('a9f8d7e6c5b4a3f2/3k2j1h0g9f8e7d6c5b4a');
  assert.equal(randomSlash.text, '[redacted]');
  assert.ok(randomSlash.count >= 1);

  const branchWithRandomTail = redactText('feature/k9Q2mX7vL4pR8nW1zB6yT3jH5dF0cS2a');
  assert.equal(branchWithRandomTail.text.includes('k9Q2mX7vL4pR8nW1zB6yT3jH5dF0cS2a'), false);
  assert.ok(branchWithRandomTail.count >= 1);
});

test('v2.40.2 summarizeFlyLogsOutput handles Pino string levels safely', () => {
  const fixture = [
    '2026-12-31T01:00:00Z app[e82d945f603489] cdg [info] {"level":"info","msg":"request ok"}',
    '2026-12-31T01:00:01Z app[e82d945f603489] cdg [info] {"level":"debug","msg":"cache hit"}',
    '2026-12-31T01:00:02Z app[e82d945f603489] cdg [info] {"level":"warn","msg":"slow query"}',
    '2026-12-31T01:00:03Z app[e82d945f603489] cdg [info] {"level":"error","msg":"webhook failed"}',
    '2026-12-31T01:00:04Z app[e82d945f603489] cdg [info] {"level":"FATAL","msg":"unhandled"}',
    '2026-12-31T01:00:05Z app[e82d945f603489] cdg [info] {"level":"info","msg":"Out of memory detected"}',
    '2026-12-31T01:00:06Z app[e82d945f603489] cdg [info] {"level":"constructor","msg":"request ok"}',
    '2026-12-31T01:00:07Z app[e82d945f603489] cdg [info] {"level":"__proto__","msg":"request ok"}',
    '2026-12-31T01:00:08Z app[e82d945f603489] cdg [error] {"level":"info","msg":"db connection refused"}',
    '2026-12-31T01:00:09Z app[e82d945f603489] cdg [info] {"level":"info","msg":"ERROR db connection refused"}',
  ].join('\n');
  const summary = summarizeFlyLogsOutput(fixture);
  assert.equal(summary.kind, 'fly-logs');
  assert.equal(summary.omittedPinoInfoLines, 2);
  assert.equal(summary.omittedNoiseLines, 2);
  assert.equal(summary.events.length, 5);
  assert.equal(summary.ooms.length, 1);
});

test('v2.40.2 classifyNoisyCommand and resolveAutoWrapPreset handle Bun monorepo flags and tsc typecheck', () => {
  const expected = [
    ['bun --cwd apps/server test', 'test', 'mcp-code-mode test -- bun --cwd apps/server test'],
    ['bun --cwd=apps/server run test', 'test', 'mcp-code-mode test -- bun --cwd=apps/server run test'],
    ['bun -F web test', 'test', 'mcp-code-mode test -- bun -F web test'],
    ['bun run --filter web test', 'test', 'mcp-code-mode test -- bun run --filter web test'],
    ['bun --filter client build', 'build', 'mcp-code-mode build -- bun --filter client build'],
    ['bun --filter=client run build', 'build', 'mcp-code-mode build -- bun --filter=client run build'],
    ['bun -F web build', 'build', 'mcp-code-mode build -- bun -F web build'],
    ['bun run --cwd app build', 'build', 'mcp-code-mode build -- bun run --cwd app build'],
    ['bun --cwd apps/client --filter web check', 'wrap', 'mcp-code-mode wrap --preset typecheck -- bun --cwd apps/client --filter web check'],
    ['bun -F web check', 'wrap', 'mcp-code-mode wrap --preset typecheck -- bun -F web check'],
    ['bun run --filter web check', 'wrap', 'mcp-code-mode wrap --preset typecheck -- bun run --filter web check'],
    ['tsc --noEmit', 'wrap', 'mcp-code-mode wrap --preset typecheck -- tsc --noEmit'],
    ['bunx tsc --noEmit', 'wrap', 'mcp-code-mode wrap --preset typecheck -- bunx tsc --noEmit'],
    ['npx tsc -p tsconfig.json', 'wrap', 'mcp-code-mode wrap --preset typecheck -- npx tsc -p tsconfig.json'],
    ['pnpm exec tsc --noEmit', 'wrap', 'mcp-code-mode wrap --preset typecheck -- pnpm exec tsc --noEmit'],
  ];
  for (const [cmd, recipe, suggested] of expected) {
    const res = classifyNoisyCommand(cmd);
    assert.ok(res, `expected "${cmd}" to match`);
    assert.equal(res.recipe, recipe, `wrong recipe for "${cmd}"`);
    assert.equal(res.suggestedCommand, suggested, `wrong suggestion for "${cmd}"`);
  }

  for (const skip of ['tsc --version', 'tsc -v', 'bun --cwd apps/server test --version']) {
    assert.equal(classifyNoisyCommand(skip), null, `expected "${skip}" to stay untouched`);
  }

  const start = performance.now();
  const stress = classifyNoisyCommand(`bun${' --cwd "x"'.repeat(25)} other`);
  const elapsedMs = performance.now() - start;
  assert.equal(stress, null);
  assert.ok(elapsedMs < 100, `expected fast classification, took ${elapsedMs.toFixed(1)}ms`);

  assert.equal(resolveAutoWrapPreset(['tsc', '--noEmit']).name, 'typecheck');
  assert.equal(resolveAutoWrapPreset(['bunx', 'tsc', '--noEmit']).name, 'typecheck');
  assert.equal(resolveAutoWrapPreset(['bun', '--cwd', 'apps/server', 'check']).name, 'typecheck');
  assert.equal(resolveAutoWrapPreset(['bun', 'run', '--filter', 'web', 'check']).name, 'typecheck');
  assert.equal(resolveAutoWrapPreset(['bun', '--filter', 'client', 'run', 'build']).name, 'npm-build');
  assert.equal(resolveAutoWrapPreset(['bun', 'run', '--filter', 'client', 'build']).name, 'npm-build');
});
