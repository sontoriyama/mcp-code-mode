// Ronda 11m (S1-S3): shared issue triage core, fixture of the real case meta/astryx#15578.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  extractClaimPaths,
  isBotLogin,
  issueTriage,
} from '../src/gh-issue-triage.mjs';

const REPO = 'meta/astryx';
const NUMBER = 15578;
const OWN_LOGIN = 'sontoriyama';

const ISSUE = {
  number: NUMBER,
  title: 'Use subscribeInput instead of separate document and window listeners',
  body: 'Right now src/components/DropdownMenu.tsx attaches its own listeners. We should switch to subscribeInput.',
  state: 'OPEN',
  author: { login: 'arshgupta340' },
  assignees: [],
  labels: [{ name: 'bug' }, { name: 'good first issue' }],
  createdAt: '2026-12-20T08:00:00Z',
  updatedAt: '2026-12-27T09:00:00Z',
  comments: [
    {
      author: { login: OWN_LOGIN },
      authorAssociation: 'NONE',
      createdAt: '2026-12-24T10:00:00Z',
      body: '`scrollKeyboardDelegation.ts` is a new file; it does not touch src/components/DropdownMenu.tsx or src/components/Popup.tsx',
    },
    {
      author: { login: 'vercel[bot]' },
      authorAssociation: 'NONE',
      createdAt: '2026-12-25T11:00:00Z',
      body: 'Deployment ready. Preview rebuilt after touching src/components/DropdownMenu.tsx. https://vercel.example/foo/bar.ts',
    },
    {
      author: { login: 'rival-user' },
      authorAssociation: 'CONTRIBUTOR',
      createdAt: '2026-12-27T09:00:00Z',
      body: "I'm already working on src/components/DropdownMenu.tsx in PR #15605",
    },
  ],
};

const TIMELINE_PAGES = [
  [
    { event: 'labeled', label: { name: 'bug' } },
    { event: 'cross-referenced', source: { issue: { number: 15605, pull_request: { url: 'https://api.github.com/repos/meta/astryx/pulls/15605' } } } },
    { event: 'cross-referenced', source: { issue: { number: 15500 } } },
    { event: 'cross-referenced', source: { type: 'issue', issue: { number: 15400, pull_request: null } } },
  ],
  [
    { event: 'cross-referenced', source: { issue: { number: 15605, pull_request: { url: 'https://api.github.com/repos/meta/astryx/pulls/15605' } } } },
  ],
];

// p0 = src/components/DropdownMenu.tsx, p1 = scrollKeyboardDelegation.ts, p2 = src/components/Popup.tsx
const GRAPHQL_OK = {
  data: {
    repository: {
      defaultBranchRef: { name: 'main', target: { oid: 'a'.repeat(40) } },
      p0: { oid: 'b'.repeat(40) },
      p1: { oid: 'c'.repeat(40) },
      p2: null,
    },
  },
};

const PR_15605 = {
  number: 15605,
  author: { login: 'rival-user' },
  title: 'feat(menu): use subscribeInput',
  state: 'OPEN',
  isDraft: false,
  reviewDecision: 'REVIEW_REQUIRED',
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'BLOCKED',
  files: [{ path: 'src/components/DropdownMenu.tsx' }, { path: 'test/dropdown.test.tsx' }],
};

function makeRunner({
  issue = ISSUE,
  timeline = TIMELINE_PAGES,
  graphql = GRAPHQL_OK,
  prs = { 15605: [PR_15605] },
  contents = {},
  repoInfo = { default_branch: 'main' },
  branchInfo = { commit: { sha: 'd'.repeat(40) } },
  fail = {},
  calls = [],
} = {}) {
  const queues = new Map(Object.entries(prs).map(([key, value]) => [String(key), [...value]]));
  const runner = async (args) => {
    calls.push(args);
    if (args[0] === 'issue' && args[1] === 'view') {
      if (fail.issue) return { ok: false, error: fail.issue };
      return { ok: true, data: issue };
    }
    const apiPath = args[0] === 'api' ? String(args[1] ?? '') : '';
    if (apiPath.includes('/timeline')) {
      if (fail.timeline) return { ok: false, error: fail.timeline };
      return { ok: true, data: timeline };
    }
    if (apiPath === 'graphql') {
      if (fail.graphql) return { ok: false, error: fail.graphql };
      return { ok: true, data: typeof graphql === 'function' ? graphql(args) : graphql };
    }
    if (args[0] === 'pr' && args[1] === 'view') {
      const n = Number(args[2]);
      const seq = queues.get(String(n));
      if (!seq || seq.length === 0) return { ok: false, error: `no fixture for PR ${n}` };
      if (seq.length > 1) queues.set(String(n), seq.slice(1));
      return { ok: true, data: seq[0] };
    }
    if (apiPath.includes('/branches/')) {
      if (fail.branches) return { ok: false, error: fail.branches };
      return { ok: true, data: branchInfo };
    }
    if (apiPath.includes('/contents/')) {
      const path = decodeURIComponent(apiPath.slice(apiPath.indexOf('/contents/') + '/contents/'.length)).split('?')[0];
      const entry = contents[path];
      if (!entry) return { ok: false, error: 'gh: Not Found (HTTP 404)' };
      if (entry.error) return { ok: false, error: entry.error };
      return { ok: true, data: entry.data ?? { type: 'file' } };
    }
    if (/^repos\/[^/]+\/[^/]+$/.test(apiPath)) {
      if (fail.repoInfo) return { ok: false, error: fail.repoInfo };
      return { ok: true, data: repoInfo };
    }
    return { ok: false, error: `unexpected gh invocation: ${args.join(' ')}` };
  };
  runner.calls = calls;
  return runner;
}

async function run(overrides = {}, runnerOptions = {}) {
  const calls = [];
  const runner = makeRunner({ ...runnerOptions, calls });
  const result = await issueTriage(
    { repo: REPO, number: NUMBER, me: OWN_LOGIN, ...overrides },
    { runGhJson: runner, sleep: async () => {} },
  );
  return { result, calls, runner };
}

test('issue triage (fixture meta/astryx#15578): claims, crossed PRs with files, path checks and unknowns', async () => {
  const { result } = await run();
  assert.equal(result.ok, true);

  assert.deepEqual(result.issue, {
    number: 15578,
    title: 'Use subscribeInput instead of separate document and window listeners',
    state: 'OPEN',
    assignees: [],
    labels: ['bug', 'good first issue'],
    updatedAt: '2026-12-27T09:00:00Z',
    defaultBranch: 'main',
    defaultBranchSha: 'a'.repeat(40),
  });

  // Claims sorted by time; the own claim (2026-12-24) and the rival claim (2026-12-27) both stay candidates.
  assert.deepEqual(result.claims, [
    {
      author: OWN_LOGIN,
      authorAssociation: 'NONE',
      at: '2026-12-24T10:00:00Z',
      paths: ['scrollKeyboardDelegation.ts', 'src/components/DropdownMenu.tsx', 'src/components/Popup.tsx'],
      kind: 'candidate',
      confirmed: false,
      mine: true,
    },
    {
      author: 'rival-user',
      authorAssociation: 'CONTRIBUTOR',
      at: '2026-12-27T09:00:00Z',
      paths: ['src/components/DropdownMenu.tsx'],
      kind: 'candidate',
      confirmed: false,
      mine: false,
    },
  ]);

  // Bot comments collapse to a counter and never become claims.
  assert.deepEqual(result.botComments, { count: 1, authors: ['vercel[bot]'] });

  assert.deepEqual(result.crossReferencedPRs, [
    {
      number: 15605,
      author: 'rival-user',
      title: 'feat(menu): use subscribeInput',
      state: 'OPEN',
      isDraft: false,
      reviewDecision: 'REVIEW_REQUIRED',
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'BLOCKED',
      files: ['src/components/DropdownMenu.tsx', 'test/dropdown.test.tsx'],
    },
  ]);

  // Recent claim paths first, bounded to 10: p0 DropdownMenu, p1 scrollKeyboardDelegation, p2 Popup.
  assert.deepEqual(result.pathChecks, [
    { path: 'src/components/DropdownMenu.tsx', existsOnDefaultBranch: true, inIssueBody: true, checked: true },
    { path: 'scrollKeyboardDelegation.ts', existsOnDefaultBranch: true, inIssueBody: false, checked: true },
    { path: 'src/components/Popup.tsx', existsOnDefaultBranch: false, inIssueBody: false, checked: true },
  ]);

  assert.equal(result.maintainerSpokeLast, false);
  assert.equal(result.lastMaintainerCommentAt, null);
  assert.deepEqual(result.unknowns, []);
});

test('issue triage reads the timeline paginated (per_page=100) and keeps only cross-referenced pull requests', async () => {
  const { calls, result } = await run();
  const timelineCall = calls.find((args) => args[0] === 'api' && String(args[1]).includes('/timeline'));
  assert.ok(timelineCall, 'timeline was requested');
  assert.deepEqual(timelineCall.slice(0, 2), ['api', `repos/${REPO}/issues/${NUMBER}/timeline?per_page=100`]);
  assert.ok(timelineCall.includes('--paginate'), 'timeline must paginate');
  assert.ok(timelineCall.includes('--slurp'), 'pages must be slurped into one array');
  // 15500 and 15400 are issue-to-issue cross references and 15605 repeats: only 15605 remains.
  assert.deepEqual(result.crossReferencedPRs.map((p) => p.number), [15605]);
});

test('issue triage degrades to unknowns when the timeline fails (partial rate limit)', async () => {
  const { calls, result } = await run({}, { fail: { timeline: 'gh: API rate limit exceeded (HTTP 403)' } });
  assert.equal(result.ok, true);
  assert.deepEqual(result.crossReferencedPRs, []);
  assert.deepEqual(result.unknowns, [{ query: 'timeline', reason: 'gh: API rate limit exceeded (HTTP 403)' }]);
  assert.equal(calls.some((args) => args[0] === 'pr'), false, 'no PR lookups without a timeline');
  // The rest of the envelope is still fully populated.
  assert.equal(result.claims.length, 2);
  assert.equal(result.pathChecks.length, 3);
});

test('issue triage marks a crossed PR that cannot be read as an unknown instead of dropping it silently', async () => {
  const timeline = [
    [...TIMELINE_PAGES[0]],
    [...TIMELINE_PAGES[1], {
      event: 'cross-referenced',
      source: { issue: { number: 15606, pull_request: { url: 'https://api.github.com/repos/meta/astryx/pulls/15606' } } },
    }],
  ];
  const { result } = await run({}, { timeline, prs: { 15605: [PR_15605] } });
  assert.deepEqual(result.unknowns, [
    { query: 'pr:15606', reason: 'no fixture for PR 15606' },
  ]);
  assert.deepEqual(result.crossReferencedPRs.map((p) => p.number), [15605]);
});

test('issue triage retries UNKNOWN mergeability on an open crossed PR', async () => {
  const prs = {
    15605: [
      { ...PR_15605, mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' },
      PR_15605,
    ],
  };
  const { calls, result } = await run({}, { prs });
  const prCalls = calls.filter((args) => args[0] === 'pr' && args[1] === 'view').map((args) => args[2]);
  assert.deepEqual(prCalls, ['15605', '15605']);
  assert.equal(result.crossReferencedPRs[0].mergeable, 'MERGEABLE');
  assert.equal(result.crossReferencedPRs[0].mergeStateStatus, 'BLOCKED');
});

test('issue triage falls back to contents per path when GraphQL fails', async () => {
  const contents = {
    'src/components/DropdownMenu.tsx': { data: { type: 'file' } },
    'scrollKeyboardDelegation.ts': { error: 'gh: Not Found (HTTP 404)' },
    'src/components/Popup.tsx': { error: 'gh: API rate limit exceeded (HTTP 403)' },
  };
  const { calls, result } = await run({}, {
    fail: { graphql: 'gh: graphql unavailable' },
    contents,
  });
  assert.equal(result.issue.defaultBranch, 'main');
  assert.equal(result.issue.defaultBranchSha, 'd'.repeat(40));
  assert.deepEqual(result.pathChecks, [
    { path: 'src/components/DropdownMenu.tsx', existsOnDefaultBranch: true, inIssueBody: true, checked: true },
    { path: 'scrollKeyboardDelegation.ts', existsOnDefaultBranch: false, inIssueBody: false, checked: true },
    { path: 'src/components/Popup.tsx', existsOnDefaultBranch: null, inIssueBody: false, checked: false },
  ]);
  assert.deepEqual(result.unknowns.map((u) => u.query), ['path-checks', 'contents:src/components/Popup.tsx']);
  assert.ok(calls.some((args) => args[0] === 'api' && /\/contents\/scrollKeyboardDelegation\.ts\?ref=main$/.test(String(args[1]))));
});

test('issue triage reports default-branch unknown explicitly when both GraphQL and the repo lookup fail', async () => {
  const { result } = await run({}, {
    fail: { graphql: 'gh: graphql unavailable', repoInfo: 'gh: API rate limit exceeded (HTTP 403)' },
    contents: {},
  });
  assert.equal(result.issue.defaultBranch, null);
  assert.equal(result.issue.defaultBranchSha, null);
  assert.deepEqual(result.unknowns.map((u) => u.query), [
    'path-checks',
    'default-branch',
    'contents:src/components/DropdownMenu.tsx',
    'contents:scrollKeyboardDelegation.ts',
    'contents:src/components/Popup.tsx',
  ]);
});

test('issue triage confirms a claim only from a maintainer comment or an assignee', async () => {
  const issue = {
    ...ISSUE,
    assignees: [{ login: 'rival-user' }],
    comments: [
      ...ISSUE.comments,
      {
        author: { login: 'maintainer-one' },
        authorAssociation: 'OWNER',
        createdAt: '2026-12-27T12:00:00Z',
        body: 'Confirmed: scrollKeyboardDelegation.ts is untouched, see src/components/DropdownMenu.tsx',
      },
    ],
  };
  const { result } = await run({}, { issue });
  const byAuthor = Object.fromEntries(result.claims.map((c) => [c.author, c]));
  assert.equal(byAuthor[OWN_LOGIN].confirmed, false);
  assert.equal(byAuthor['rival-user'].confirmed, true, 'assignee confirms');
  assert.equal(byAuthor['maintainer-one'].confirmed, true, 'maintainer association confirms');
  assert.equal(result.maintainerSpokeLast, true);
  assert.equal(result.lastMaintainerCommentAt, '2026-12-27T12:00:00Z');
});

test('issue triage fails the call when the issue itself cannot be read', async () => {
  const { result } = await run({}, { fail: { issue: 'gh: Not Found (HTTP 404)' } });
  assert.equal(result.ok, false);
  assert.match(result.error, /Not Found/);
  assert.deepEqual(result.unknowns, [{ query: 'issue', reason: 'gh: Not Found (HTTP 404)' }]);
});

test('issue triage caps path checks at 10 and never sends raw comment bodies', async () => {
  const manyPaths = Array.from({ length: 14 }, (_, i) => `src/file${i}.ts`).join(' ');
  const issue = {
    ...ISSUE,
    comments: [{ author: { login: 'rival-user' }, authorAssociation: 'NONE', createdAt: '2026-12-27T09:00:00Z', body: `Touches ${manyPaths}` }],
  };
  const graphql = () => ({
    data: {
      repository: {
        defaultBranchRef: { name: 'main', target: { oid: 'a'.repeat(40) } },
        ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`p${i}`, { oid: 'b'.repeat(40) }])),
      },
    },
  });
  const { result } = await run({}, { issue, graphql });
  assert.equal(result.pathChecks.length, 10);
  assert.deepEqual(result.pathChecks[0].path, 'src/file0.ts');
  assert.equal(JSON.stringify(result).includes('Touches src/file0.ts'), false, 'comment bodies stay out of the payload');
});

test('issue triage rejects invalid repo or issue number', async () => {
  const runner = makeRunner();
  await assert.rejects(() => issueTriage({ repo: 'not-a-repo', number: 1 }, { runGhJson: runner }), /repo/);
  await assert.rejects(() => issueTriage({ repo: REPO, number: 0 }, { runGhJson: runner }), /number/);
});

test('claim path extraction keeps repo paths and ignores URLs, versions and ordinary words', () => {
  assert.deepEqual(
    extractClaimPaths("`scrollKeyboardDelegation.ts` is new; see src/components/DropdownMenu.tsx and https://example.com/a/b.ts plus node 20.11.1"),
    ['scrollKeyboardDelegation.ts', 'src/components/DropdownMenu.tsx'],
  );
  assert.deepEqual(extractClaimPaths('no paths here, just text (v2.30.0)'), []);
  assert.deepEqual(extractClaimPaths(''), []);
  assert.deepEqual(extractClaimPaths('duplicate src/a.ts and src/a.ts again'), ['src/a.ts']);
});

test('issue triage orders comments by instant even when timestamps carry different UTC offsets', async () => {
  const issue = {
    ...ISSUE,
    assignees: [],
    comments: [
      { author: { login: 'maintainer-one' }, authorAssociation: 'OWNER', createdAt: '2026-12-27T10:00:00+02:00', body: 'see src/components/DropdownMenu.tsx' },
      { author: { login: 'rival-user' }, authorAssociation: 'NONE', createdAt: '2026-12-27T09:00:00Z', body: 'working on src/components/DropdownMenu.tsx' },
    ],
  };
  const { result } = await run({}, { issue });
  assert.deepEqual(result.claims.map((c) => c.author), ['maintainer-one', 'rival-user'], '08:00Z sorts before 09:00Z');
  assert.equal(result.maintainerSpokeLast, false, 'the rival spoke last at 09:00Z');
  assert.equal(result.lastMaintainerCommentAt, '2026-12-27T10:00:00+02:00');
});

test('issue triage stops immediately when the signal is already aborted', async () => {
  const calls = [];
  const controller = new AbortController();
  controller.abort(new Error('cancelled-by-test'));
  await assert.rejects(
    () => issueTriage({ repo: REPO, number: NUMBER }, { runGhJson: makeRunner({ calls }), signal: controller.signal }),
    /cancelled-by-test/,
  );
  assert.deepEqual(calls, []);
});

test('bot login detection collapses vercel, *-bot and [bot] logins', () => {
  assert.equal(isBotLogin('vercel'), true);
  assert.equal(isBotLogin('vercel[bot]'), true);
  assert.equal(isBotLogin('coderabbitai[bot]'), true);
  assert.equal(isBotLogin('renovate-bot'), true);
  assert.equal(isBotLogin('Rival-User'), false);
  assert.equal(isBotLogin(''), false);
  assert.equal(isBotLogin(null), false);
});

test('issue triage retry sleep keeps a standalone process alive until the retry happens (R3-001/R4-001)', () => {
  const moduleUrl = new URL('../src/gh-issue-triage.mjs', import.meta.url).href;
  const child = `
import { issueTriage } from ${JSON.stringify(moduleUrl)};
const issue = ${JSON.stringify(ISSUE)};
const timeline = ${JSON.stringify(TIMELINE_PAGES)};
const graphql = ${JSON.stringify(GRAPHQL_OK)};
const base = ${JSON.stringify(PR_15605)};
let prCalls = 0;
const runGhJson = async (args) => {
  if (args[0] === 'issue' && args[1] === 'view') return { ok: true, data: issue };
  const api = args[0] === 'api' ? String(args[1] ?? '') : '';
  if (api.includes('/timeline')) return { ok: true, data: timeline };
  if (api === 'graphql') return { ok: true, data: graphql };
  if (args[0] === 'pr' && args[1] === 'view') {
    prCalls += 1;
    return { ok: true, data: prCalls === 1 ? { ...base, mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' } : base };
  }
  return { ok: false, error: 'unexpected gh invocation: ' + args.join(' ') };
};
const result = await issueTriage({ repo: ${JSON.stringify(REPO)}, number: ${NUMBER} }, { runGhJson, retryDelayMs: 30 });
process.stdout.write('DONE:' + result.crossReferencedPRs.length + ':' + prCalls);
`;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', child], { encoding: 'utf8', timeout: 30000 });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, 'DONE:1:2', `standalone retry must survive its delay; stderr: ${out.stderr}`);
});

test('claim path extraction rejects current and parent directory segments (R3-004/R2-003)', () => {
  assert.deepEqual(extractClaimPaths('see ../secrets.ts and src/../x.ts and ./src/./a.ts'), []);
  assert.deepEqual(extractClaimPaths('./src/a.ts and src/b.ts'), ['src/a.ts', 'src/b.ts']);
});

test('issue triage throws when the signal aborts during a sub-query (R3-003/R4-003)', async () => {
  const controller = new AbortController();
  const runner = makeRunner({ fail: { timeline: 'cancelled' } });
  const wrapped = async (args, flags) => {
    const res = await runner(args, flags);
    if (args[0] === 'api' && String(args[1] ?? '').includes('/timeline')) {
      controller.abort(new Error('cancelled-during-timeline'));
    }
    return res;
  };
  await assert.rejects(
    () => issueTriage({ repo: REPO, number: NUMBER }, { runGhJson: wrapped, sleep: async () => {}, signal: controller.signal }),
    /cancelled-during-timeline/,
  );
});

test('issue triage never resolves a cross-repository reference as a local PR of the same number', async () => {
  const timeline = [[
    {
      event: 'cross-referenced',
      source: {
        type: 'issue',
        issue: { number: 15605, pull_request: {}, html_url: 'https://github.com/other/repo/pull/15605' },
      },
    },
    {
      event: 'cross-referenced',
      source: {
        type: 'issue',
        issue: { number: 15605, pull_request: {}, repository_url: 'https://api.github.com/repos/meta/astryx' },
      },
    },
  ]];
  const { result, calls } = await run({}, { timeline });
  assert.equal(result.ok, true);
  const prViews = calls.filter((args) => args[0] === 'pr' && args[1] === 'view');
  assert.deepEqual(prViews.map((args) => args[2]), ['15605'], 'only the same-repository reference is resolved');
  assert.equal(prViews[0][4], REPO);
  assert.deepEqual(result.crossReferencedPRs.map((pr) => pr.number), [15605]);
  assert.deepEqual(result.unknowns.filter((u) => String(u.query).startsWith('cross-reference:')), [
    {
      query: 'cross-reference:other/repo#15605',
      reason: 'reference from another repository; not resolved against this repository',
    },
  ]);
});
