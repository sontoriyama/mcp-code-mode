// Independent verifier probes for Ronda 11m (S1-S5).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { issueTriage } from '../src/gh-issue-triage.mjs';
import { createGhPlugin, ghCatalog, ISSUE_FIELDS, ISSUE_COMPACT_FIELDS } from '../src/plugins/gh.mjs';
import { classifyNoisyCommand } from '../src/recipe-rules.mjs';
import { renderGuardExtensionSource } from '../src/pi-extension.mjs';
import { RECIPE_NAMES } from '../src/recipes.mjs';

const ISSUE = {
  number: 7, title: 't', state: 'OPEN', body: 'src/a.ts', assignees: [{ login: 'assignee1' }],
  labels: [{ name: 'bug' }], updatedAt: '2026-01-02T00:00:00Z',
  comments: [
    { author: { login: 'coderabbitai[bot]' }, authorAssociation: 'NONE', createdAt: '2026-01-01T08:00:00Z', body: 'src/secret.ts' },
    { author: { login: 'rival' }, authorAssociation: 'CONTRIBUTOR', createdAt: '2026-01-01T10:00:00Z', body: 'src/a.ts src/b.ts' },
    { author: { login: 'maint' }, authorAssociation: 'OWNER', createdAt: '2026-01-01T12:00:00Z', body: 'src/c.ts' },
  ],
};

test('S1: gh.issueTriage catalog entry is read-only and gh.issueStatus fields stay exact', () => {
  assert.deepEqual(ISSUE_FIELDS, ['number', 'state', 'labels', 'createdAt', 'updatedAt', 'comments']);
  assert.deepEqual(ISSUE_COMPACT_FIELDS, ['number', 'state', 'labels', 'createdAt', 'updatedAt']);
  const plugin = createGhPlugin({ execJsonFn: async () => ({}), sleepFn: async () => {} });
  assert.equal(typeof plugin.issueTriage, 'function');
  const entry = ghCatalog.find((e) => e.name === 'gh.issueTriage');
  assert.equal(entry.source, 'plugin:gh');
  assert.equal(entry.annotations.readOnlyHint, true);
  assert.match(entry.params.repo, /required/);
  assert.match(entry.params.number, /required/);
  assert.match(entry.params.me, /optional/);
  assert.ok(RECIPE_NAMES.includes('gh-issue'));
});

test('S3: timeline is paginated/slurped, filters pull_request cross-refs, and malformed pages are unknowns', async () => {
  const calls = [];
  const timeline = [
    [{ event: 'labeled' }, { event: 'cross-referenced', source: { issue: { number: 12 } } },
      { event: 'cross-referenced', source: { issue: { number: 11, pull_request: { url: 'u' } } } }],
  ];
  const runner = async (args) => {
    calls.push(args);
    if (args[0] === 'issue') return { ok: true, data: ISSUE };
    if (args[0] === 'api' && String(args[1]).includes('/timeline')) return { ok: true, data: timeline };
    if (args[0] === 'pr') return { ok: true, data: { number: 11, author: { login: 'rival' }, state: 'OPEN', files: [{ path: 'src/a.ts' }] } };
    if (args[0] === 'api' && args[1] === 'graphql') return { ok: true, data: { data: { repository: { defaultBranchRef: { name: 'main', target: { oid: 'f'.repeat(40) } }, p0: { oid: '1' }, p1: null, p2: { oid: '2' } } } } };
    return { ok: false, error: 'unexpected' };
  };
  const res = await issueTriage({ repo: 'meta/astryx', number: 7 }, { runGhJson: runner, sleep: async () => {} });
  assert.deepEqual(res.crossReferencedPRs.map((p) => p.number), [11]);
  assert.equal(calls.some((a) => a[0] === 'pr' && a[2] === '12'), false);
  assert.deepEqual(calls.find((a) => a[0] === 'api' && String(a[1]).includes('/timeline')),
    ['api', 'repos/meta/astryx/issues/7/timeline?per_page=100', '--paginate', '--slurp']);

  // Mixed pages (a rate-limit object beside event arrays) must fail closed to unknowns, never "no PRs".
  const mixedCalls = [];
  const mixed = async (args) => {
    mixedCalls.push(args);
    if (args[0] === 'api' && String(args[1]).includes('/timeline')) {
      return { ok: true, data: [[{ event: 'cross-referenced', source: { issue: { number: 11, pull_request: { url: 'u' } } } }], { message: 'API rate limit exceeded' }] };
    }
    return runner(args);
  };
  const res2 = await issueTriage({ repo: 'meta/astryx', number: 7 }, { runGhJson: mixed, sleep: async () => {} });
  assert.deepEqual(res2.unknowns, [{ query: 'timeline', reason: 'gh returned an unexpected timeline payload' }]);
  assert.deepEqual(res2.crossReferencedPRs, []);
  assert.equal(mixedCalls.some((a) => a[0] === 'pr'), false);
  assert.equal(res2.claims.length, 2);
});

test('S4: emitted guard has parity with recipe-rules and stays deny-only for extra edge cases', async () => {
  const cases = [
    ['gh api -X GET -f per_page=100 repos/o/r/issues/7/timeline', 'gh-issue', 'mcp-code-mode gh-issue o/r 7'],
    ['gh issue view 123 -R o/r', 'gh-issue', 'mcp-code-mode gh-issue o/r 123'],
    ['gh pr view 42 --repo=o/r', 'gh-prs', 'mcp-code-mode gh-prs o/r'],
    ['gh issue view', null, null],
    ['gh issue view 123 --help', null, null],
    ['node src/run.mjs gh-issue o/r 1', null, null],
  ];
  const dir = mkdtempSync(join(tmpdir(), 'r11m-guard-'));
  const file = join(dir, 'guard.mjs');
  writeFileSync(file, renderGuardExtensionSource({ enforce: true, enforceMode: 'rewrite' }), 'utf8');
  const mod = await import(pathToFileURL(file).href + `?t=${Date.now()}`);
  for (const [cmd, recipe, suggested] of cases) {
    const expected = recipe === null ? null : { recipe, suggestedCommand: suggested, canRewrite: false };
    assert.deepEqual(classifyNoisyCommand(cmd), expected, `rules: ${cmd}`);
    assert.deepEqual(mod.classifyGuardCommand(cmd), expected, `guard: ${cmd}`);
  }
  const handlers = [];
  mod.default({ on: (_name, fn) => handlers.push(fn) });
  const event = { toolName: 'bash', input: { command: 'gh issue view 123' } };
  const [res] = handlers.map((h) => h(event)).filter(Boolean);
  assert.equal(res.block, true);
  assert.equal(event.input.command, 'gh issue view 123');
});

test('S5: package.json scripts.test lists every new 11m suite and docs mention gh-issue', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  for (const f of ['test/round11m-gh-issue-triage.test.mjs', 'test/round11m-gh-issue-recipe.test.mjs', 'test/round11m-recipe-rules.test.mjs']) {
    assert.ok(pkg.scripts.test.includes(f), `scripts.test missing ${f}`);
  }
  for (const p of ['../README.md', '../docs/cli-recipes.md', '../docs/recipes.md', '../CHANGELOG.md']) {
    assert.match(readFileSync(new URL(p, import.meta.url), 'utf8'), /gh-issue/, p);
  }
});
