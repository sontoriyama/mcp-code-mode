// Ronda 11m (S1, S2): gh.issueTriage plugin tool and the gh-issue CLI recipe.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGhPlugin, ghCatalog, ISSUE_FIELDS, ISSUE_COMPACT_FIELDS } from '../src/plugins/gh.mjs';
import { RECIPE_NAMES, executeRecipe, recipeHelpText, recipeUsageLines } from '../src/recipes.mjs';

const REPO = 'meta/astryx';
const ISSUE = {
  number: 15578,
  title: 'Use subscribeInput instead of separate document and window listeners',
  body: 'src/components/DropdownMenu.tsx attaches its own listeners.',
  state: 'OPEN',
  author: { login: 'arshgupta340' },
  assignees: [],
  labels: [{ name: 'bug' }],
  createdAt: '2026-12-20T08:00:00Z',
  updatedAt: '2026-12-27T09:00:00Z',
  comments: [
    {
      author: { login: 'rival-user' },
      authorAssociation: 'CONTRIBUTOR',
      createdAt: '2026-12-27T09:00:00Z',
      body: 'Working on src/components/DropdownMenu.tsx in PR #15605',
    },
    {
      author: { login: 'vercel[bot]' },
      authorAssociation: 'NONE',
      createdAt: '2026-12-25T11:00:00Z',
      body: 'Deployment preview rebuilt for src/components/DropdownMenu.tsx',
    },
  ],
};

const GRAPHQL = {
  data: {
    repository: {
      defaultBranchRef: { name: 'main', target: { oid: 'a'.repeat(40) } },
      p0: { oid: 'b'.repeat(40) },
    },
  },
};

function execJsonFixture({ calls = [], issue = ISSUE, timeline = [], graphql = GRAPHQL } = {}) {
  const fn = async (_toolName, _cmd, args) => {
    calls.push(args);
    if (args[0] === 'issue' && args[1] === 'view') return issue;
    const apiPath = args[0] === 'api' ? String(args[1] ?? '') : '';
    if (apiPath.includes('/timeline')) return timeline;
    if (apiPath === 'graphql') return typeof graphql === 'function' ? graphql(args) : graphql;
    throw new Error(`unexpected gh invocation: ${args.join(' ')}`);
  };
  fn.calls = calls;
  return fn;
}

function spawnFixture({ calls = [], issue = ISSUE, timeline = [], graphql = GRAPHQL, prs = {}, fail = {} } = {}) {
  const fn = async (_cmd, args) => {
    calls.push(args);
    const apiPath = args[0] === 'api' ? String(args[1] ?? '') : '';
    if (args[0] === 'repo' && args[1] === 'view') {
      return fail.repoView
        ? { exitCode: 1, stdout: '', stderr: fail.repoView }
        : { exitCode: 0, stdout: JSON.stringify({ nameWithOwner: REPO }), stderr: '' };
    }
    if (args[0] === 'issue' && args[1] === 'view') {
      return fail.issue
        ? { exitCode: 1, stdout: '', stderr: fail.issue }
        : { exitCode: 0, stdout: JSON.stringify(issue), stderr: '' };
    }
    if (apiPath.includes('/timeline')) {
      return fail.timeline
        ? { exitCode: 1, stdout: '', stderr: fail.timeline }
        : { exitCode: 0, stdout: JSON.stringify(timeline), stderr: '' };
    }
    if (apiPath === 'graphql') {
      return fail.graphql
        ? { exitCode: 1, stdout: '', stderr: fail.graphql }
        : { exitCode: 0, stdout: JSON.stringify(graphql), stderr: '' };
    }
    if (args[0] === 'pr' && args[1] === 'view') {
      const seq = prs[Number(args[2])];
      if (!seq) return { exitCode: 1, stdout: '', stderr: `no PR fixture for ${args[2]}` };
      return { exitCode: 0, stdout: JSON.stringify(seq), stderr: '' };
    }
    return { exitCode: 1, stdout: '', stderr: `unexpected gh invocation: ${args.join(' ')}` };
  };
  fn.calls = calls;
  return fn;
}

test('gh.issueTriage returns the bounded triage payload through the plugin and stays read-only', async () => {
  const calls = [];
  const plugin = createGhPlugin({ execJsonFn: execJsonFixture({ calls }), sleepFn: async () => {} });
  const result = await plugin.issueTriage({ repo: REPO, number: 15578, me: 'sontoriyama' });

  assert.equal(result.ok, true);
  assert.equal(result.issue.number, 15578);
  assert.equal(result.issue.defaultBranch, 'main');
  assert.equal(result.issue.defaultBranchSha, 'a'.repeat(40));
  assert.deepEqual(result.claims.map((c) => c.author), ['rival-user']);
  assert.equal(result.claims[0].confirmed, false);
  assert.deepEqual(result.pathChecks, [
    { path: 'src/components/DropdownMenu.tsx', existsOnDefaultBranch: true, inIssueBody: true, checked: true },
  ]);
  assert.equal(result.maintainerSpokeLast, false);
  assert.deepEqual(result.unknowns, []);
  assert.equal(result.botComments.count, 1);
  assert.ok(calls.every((args) => args[0] !== 'comment' && args[0] !== 'issue' || args[1] === 'view'), 'only read-only gh calls');
  const issueCall = calls.find((args) => args[0] === 'issue');
  assert.equal(issueCall[1], 'view');
  assert.ok(!issueCall.includes('--json') || /\bbody\b/.test(issueCall.join(' ')));
});

test('gh.issueTriage validates repo, number and me before touching gh', async () => {
  let called = false;
  const plugin = createGhPlugin({
    execJsonFn: async () => { called = true; return {}; },
    sleepFn: async () => {},
  });
  await assert.rejects(() => plugin.issueTriage({ repo: 'nope', number: 1 }), /repo must be a valid owner\/name/);
  await assert.rejects(() => plugin.issueTriage({ repo: REPO, number: 0 }), /number must be a positive integer/);
  await assert.rejects(() => plugin.issueTriage({ repo: REPO, number: 1, me: '--flag' }), /me must be/);
  await assert.rejects(() => plugin.issueTriage({ repo: REPO, number: 1, me: '   ' }), /me must be/);
  assert.equal(called, false);
});

test('gh.issueTriage trims the caller login and marks its own claims', async () => {
  const issue = {
    ...ISSUE,
    comments: [
      { author: { login: 'sontoriyama' }, authorAssociation: 'NONE', createdAt: '2026-12-24T10:00:00Z', body: 'see src/components/DropdownMenu.tsx' },
    ],
  };
  const plugin = createGhPlugin({ execJsonFn: execJsonFixture({ issue }), sleepFn: async () => {} });
  const result = await plugin.issueTriage({ repo: REPO, number: 15578, me: '  sontoriyama  ' });
  assert.equal(result.claims[0].mine, true);
  assert.equal(result.claims[0].author, 'sontoriyama');
});

test('gh.issueTriage surfaces an unreadable issue as a ToolCallError', async () => {
  const plugin = createGhPlugin({
    execJsonFn: async () => { throw new Error('gh: Not Found (HTTP 404)'); },
    sleepFn: async () => {},
  });
  await assert.rejects(
    () => plugin.issueTriage({ repo: REPO, number: 999999 }),
    (e) => e.name === 'ToolCallError' && e.toolName === 'gh.issueTriage' && /Not Found/.test(e.message),
  );
});

test('gh.issueStatus contract is not widened by issueTriage', () => {
  assert.deepEqual(ISSUE_FIELDS, ['number', 'state', 'labels', 'createdAt', 'updatedAt', 'comments']);
  assert.deepEqual(ISSUE_COMPACT_FIELDS, ['number', 'state', 'labels', 'createdAt', 'updatedAt']);
  const entry = ghCatalog.find((e) => e.name === 'gh.issueTriage');
  assert.ok(entry, 'gh.issueTriage is in the catalog');
  assert.equal(entry.annotations.readOnlyHint, true);
  assert.equal(entry.source, 'plugin:gh');
  assert.match(entry.params.repo, /required/);
  assert.match(entry.params.number, /required/);
  assert.match(entry.params.me, /optional/);
});

test('recipes: gh-issue is registered, documented and prints bounded JSON with the raw gh calls in the spill', async () => {
  assert.ok(RECIPE_NAMES.includes('gh-issue'));
  assert.match(recipeHelpText('gh-issue'), /^usage: mcp-code-mode gh-issue <owner\/repo> <number>/);
  assert.ok(recipeUsageLines().join('\n').includes('gh-issue'));

  const spillDir = mkdtempSync(join(tmpdir(), 'cmc-gh-issue-'));
  const calls = [];
  const outcome = await executeRecipe({
    name: 'gh-issue',
    operands: [REPO, '15578'],
    spillDir,
    spawnFn: spawnFixture({ calls }),
  });
  const { payload } = outcome;
  assert.equal(outcome.exitCode, 0);
  assert.equal(payload.ok, true);
  assert.equal(payload.recipe, 'gh-issue');
  assert.equal(payload.repo, REPO);
  assert.equal(payload.number, 15578);
  assert.equal(payload.issue.number, 15578);
  assert.ok(Array.isArray(payload.crossReferencedPRs));
  assert.ok(existsSync(payload.spill.path), 'spill file written');
  const spilled = readFileSync(payload.spill.path, 'utf8');
  assert.match(spilled, /vercel\[bot\]/, 'raw gh responses (bots included) live in the spill');
  assert.equal(JSON.stringify(payload).includes('Deployment preview rebuilt'), false, 'comment bodies never reach stdout');
  assert.ok(calls.some((args) => args[0] === 'issue' && args[1] === 'view'));
});

test('recipes: gh-issue reports a failed issue lookup without throwing and keeps exit code 1', async () => {
  const spillDir = mkdtempSync(join(tmpdir(), 'cmc-gh-issue-fail-'));
  const outcome = await executeRecipe({
    name: 'gh-issue',
    operands: [REPO, '15578'],
    spillDir,
    spawnFn: spawnFixture({ fail: { issue: 'gh: API rate limit exceeded (HTTP 403)' } }),
  });
  assert.equal(outcome.exitCode, 1);
  assert.equal(outcome.payload.ok, false);
  assert.equal(outcome.payload.recipe, 'gh-issue');
  assert.match(outcome.payload.error, /rate limit exceeded/);
  assert.deepEqual(outcome.payload.unknowns, [{ query: 'issue', reason: 'gh: API rate limit exceeded (HTTP 403)' }]);
});

test('recipes: gh-issue scrubs secrets from the summary while the spill keeps the redacted raw calls', async () => {
  const secret = 'ghp_FAKEissueTriageSecret0123456789';
  const issue = {
    ...ISSUE,
    comments: [
      { author: { login: 'rival-user' }, authorAssociation: 'NONE', createdAt: '2026-12-27T09:00:00Z', body: 'see src/components/DropdownMenu.tsx' },
    ],
  };
  const prs = {
    15605: {
      number: 15605,
      author: { login: 'rival-user' },
      title: `feat(menu): use subscribeInput token=${secret}`,
      state: 'OPEN',
      isDraft: false,
      reviewDecision: 'REVIEW_REQUIRED',
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'BLOCKED',
      files: [{ path: 'src/components/DropdownMenu.tsx' }],
    },
  };
  const timeline = [[{
    event: 'cross-referenced',
    source: { issue: { number: 15605, pull_request: { url: 'https://api.github.com/repos/meta/astryx/pulls/15605' } } },
  }]];
  const spillDir = mkdtempSync(join(tmpdir(), 'cmc-gh-issue-redact-'));
  const outcome = await executeRecipe({
    name: 'gh-issue',
    operands: [REPO, '15578'],
    spillDir,
    spawnFn: spawnFixture({ issue, timeline, prs }),
  });
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.payload.crossReferencedPRs.length, 1);
  assert.doesNotMatch(JSON.stringify(outcome.payload), /ghp_FAKEissueTriageSecret/);
  assert.match(outcome.payload.crossReferencedPRs[0].title, /\[redacted\]/);
  const spilled = readFileSync(outcome.payload.spill.path, 'utf8');
  assert.doesNotMatch(spilled, /ghp_FAKEissueTriageSecret/);
});

test('recipes: gh-issue rejects a missing repo or a non-positive issue number', async () => {
  await assert.rejects(
    () => executeRecipe({ name: 'gh-issue', operands: [], spawnFn: spawnFixture() }),
    /gh-issue requires <owner\/repo> <number>/,
  );
  await assert.rejects(
    () => executeRecipe({ name: 'gh-issue', operands: ['meta/astryx'], spawnFn: spawnFixture() }),
    /gh-issue requires <owner\/repo> <number>/,
  );
  await assert.rejects(
    () => executeRecipe({ name: 'gh-issue', operands: ['meta/astryx', 'abc'], spawnFn: spawnFixture() }),
    /positive issue number/,
  );
});

test('recipes: gh-issue keeps an unavailable timeline as an unknown instead of an empty "no rival PRs" answer', async () => {
  const spillDir = mkdtempSync(join(tmpdir(), 'cmc-gh-issue-unknowns-'));
  const outcome = await executeRecipe({
    name: 'gh-issue',
    operands: [REPO, '15578'],
    spillDir,
    spawnFn: spawnFixture({ fail: { timeline: 'gh: API rate limit exceeded (HTTP 403)' } }),
  });
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(outcome.payload.crossReferencedPRs, []);
  assert.deepEqual(outcome.payload.unknowns.map((u) => u.query), ['timeline']);
  assert.equal(outcome.payload.claims.length, 1);
});

test('recipes: gh-issue <number> resolves the repository from the current directory', async () => {
  const spillDir = mkdtempSync(join(tmpdir(), 'cmc-gh-issue-cwd-'));
  const calls = [];
  const outcome = await executeRecipe({
    name: 'gh-issue',
    operands: ['15578'],
    spillDir,
    spawnFn: spawnFixture({ calls }),
  });
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.payload.ok, true);
  assert.equal(outcome.payload.repo, REPO);
  assert.equal(outcome.payload.number, 15578);
  assert.ok(calls.some((args) => args[0] === 'repo' && args[1] === 'view'), 'repository resolved with gh repo view');
  assert.ok(calls.some((args) => args[0] === 'issue' && args[1] === 'view' && args.includes(REPO)));
});

test('recipes: gh-issue reports an unresolvable current repository instead of guessing one', async () => {
  const spillDir = mkdtempSync(join(tmpdir(), 'cmc-gh-issue-norepo-'));
  const outcome = await executeRecipe({
    name: 'gh-issue',
    operands: ['15578'],
    spillDir,
    spawnFn: spawnFixture({ fail: { repoView: 'gh: not a git repository' } }),
  });
  assert.equal(outcome.exitCode, 1);
  assert.equal(outcome.payload.ok, false);
  assert.equal(outcome.payload.repo, null);
  assert.match(outcome.payload.error, /could not resolve the repository.*pass <owner\/repo>/);
  assert.deepEqual(outcome.payload.unknowns, [{ query: 'repo', reason: 'gh: not a git repository' }]);
});
