import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { collectPluginProjectors, loadExternalPlugins } from '../src/plugin-loader.mjs';
import { projectPayload } from '../src/project.mjs';
import { flattenAdf } from '../examples/plugins/issue-pr-slimmer/index.mjs';
import { parseSecAuditOutput } from '../examples/plugins/sec-audit/index.mjs';

const CATALOG_DIRS = [
  'examples/plugins/issue-pr-slimmer',
  'examples/plugins/chrome-devtools',
  'examples/plugins/notion',
  'examples/plugins/sentry',
  'examples/plugins/sec-audit',
];

async function loadCatalog() {
  const plugins = await loadExternalPlugins({ pluginDirs: CATALOG_DIRS.map((d) => resolve(d)) });
  return { plugins, projectors: collectPluginProjectors(plugins) };
}

test('all 5 official catalog plugins satisfy apiVersion 1 contract', async () => {
  const { plugins } = await loadCatalog();
  assert.equal(plugins.length, 5);
  for (const p of plugins) {
    assert.equal(p.apiVersion, 1);
    assert.equal(typeof p.capabilities.requiresExec, 'boolean');
    assert.equal(typeof p.capabilities.requiresNetwork, 'boolean');
  }
  assert.equal(plugins.find((p) => p.name === 'secAudit').capabilities.requiresExec, true);
  assert.equal(plugins.find((p) => p.name === 'issuePrSlimmer').capabilities.requiresExec, false);
});

test('issue-pr-slimmer: flattens Jira ADF and strips customfield_*', async () => {
  const { projectors } = await loadCatalog();
  const adf = {
    type: 'doc',
    version: 1,
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Fix login bug ' }, { type: 'mention', attrs: { text: 'ana' } }] },
      { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Check token expiry' }] }] },
    ],
  };
  assert.match(flattenAdf(adf), /Fix login bug @ana/);
  assert.match(flattenAdf(adf), /Check token expiry/);

  const jira = {
    key: 'APP-42',
    fields: {
      summary: 'Login timeout',
      status: { name: 'In Progress' },
      priority: { name: 'High' },
      assignee: { displayName: 'Ana' },
      description: adf,
      comment: {
        comments: Array.from({ length: 10 }, (_, i) => ({
          author: { displayName: `User${i}` },
          updated: `2026-01-0${(i % 9) + 1}T00:00:00Z`,
          body: `Comment body number ${i} with extra padding text`,
        })),
      },
      customfield_10001: 'noise-a',
      customfield_10002: 'noise-b',
      customfield_10003: { nested: 'x'.repeat(200) },
    },
  };
  const res = projectPayload(jira, { pluginProjectors: projectors });
  assert.equal(res.changed, true);
  assert.equal(res.value.key, 'APP-42');
  assert.equal(res.value.status, 'In Progress');
  assert.equal(res.value.comments.length, 5);
  assert.equal(res.value.omittedComments, 5);
  assert.equal(res.value.droppedCustomFields, 3);
  assert.equal(res.value.customfield_10001, undefined);
});

test('issue-pr-slimmer: slims Linear GraphQL edges and GitHub PR payloads', async () => {
  const { projectors } = await loadCatalog();
  const linear = {
    edges: [
      {
        node: {
          identifier: 'ENG-10',
          title: 'Add cache',
          state: { name: 'Todo', color: '#fff', type: 'unstarted' },
          priority: 2,
          priorityLabel: 'High',
          assignee: { id: 'u-1', name: 'Bob', avatarUrl: 'https://example.com/a.png'.repeat(4) },
          cycle: { id: 'c-1', name: 'Cycle 9', number: 9 },
          labels: { nodes: [{ id: 'l-1', name: 'perf', description: 'performance'.repeat(5) }] },
        },
      },
    ],
  };
  const linRes = projectPayload(linear, { pluginProjectors: projectors });
  assert.equal(linRes.changed, true);
  assert.equal(linRes.value.count, 1);
  assert.equal(linRes.value.issues[0].identifier, 'ENG-10');
  assert.equal(linRes.value.issues[0].state, 'Todo');
  assert.deepEqual(linRes.value.issues[0].labels, ['perf']);

  const gh = {
    number: 99,
    title: 'Refactor auth',
    state: 'open',
    html_url: 'https://github.com/org/repo/pull/99',
    url: 'https://api.github.com/repos/org/repo/pulls/99',
    comments_url: 'https://api.github.com/repos/org/repo/issues/99/comments',
    commits_url: 'https://api.github.com/repos/org/repo/pulls/99/commits',
    review_comments_url: 'https://api.github.com/repos/org/repo/pulls/99/comments',
    user: { login: 'alice', avatar_url: 'https://avatars.githubusercontent.com/u/1?v=4' },
    head: { ref: 'feat/auth', sha: 'deadbeef' },
    base: { ref: 'main', sha: 'cafebabe' },
    labels: [{ name: 'security', color: 'ff0000', id: 1 }],
    checks: [
      { name: 'lint', conclusion: 'success' },
      { name: 'unit', conclusion: 'failure' },
    ],
    reviewThreads: [{ isResolved: false }, { isResolved: true }],
  };
  const ghRes = projectPayload(gh, { pluginProjectors: projectors });
  assert.equal(ghRes.changed, true);
  assert.equal(ghRes.value.author, 'alice');
  assert.equal(ghRes.value.headRef, 'feat/auth');
  assert.equal(ghRes.value.failingChecks.length, 1);
  assert.equal(ghRes.value.unresolvedThreads, 1);
  assert.equal(ghRes.value.comments_url, undefined);
});

test('chrome-devtools: keeps anomalous network requests and deduplicates console logs', async () => {
  const { projectors } = await loadCatalog();
  const net = {
    requests: [
      { method: 'GET', url: 'https://example.com/a.js', status: 200, durationMs: 40, headers: { 'x-pad': 'a'.repeat(120) } },
      { method: 'GET', url: 'https://example.com/b.css', status: 200, durationMs: 35, headers: { 'x-pad': 'b'.repeat(120) } },
      { method: 'POST', url: 'https://example.com/api/login', status: 500, durationMs: 120, errorText: 'Internal Server Error' },
      { method: 'GET', url: 'https://example.com/api/slow', status: 200, durationMs: 1850 },
    ],
  };
  const netRes = projectPayload(net, { pluginProjectors: projectors });
  assert.equal(netRes.changed, true);
  assert.equal(netRes.value.foldedNormal2xx, 2);
  assert.equal(netRes.value.anomalies.length, 2);

  const logs = {
    messages: [
      { level: 'error', text: 'Failed to fetch /api/items', stackTrace: ['f1', 'f2', 'f3', 'f4', 'f5'] },
      { level: 'error', text: 'Failed to fetch /api/items', stackTrace: ['f1', 'f2', 'f3', 'f4', 'f5'] },
      { level: 'error', text: 'Failed to fetch /api/items', stackTrace: ['f1', 'f2', 'f3', 'f4', 'f5'] },
      { level: 'warn', text: 'Deprecated API usage' },
    ],
  };
  const logRes = projectPayload(logs, { pluginProjectors: projectors });
  assert.equal(logRes.changed, true);
  assert.equal(logRes.value.uniqueMessages, 2);
  assert.equal(logRes.value.messages[0].count, 3);
  assert.equal(logRes.value.messages[0].topFrames.length, 3);
});

test('notion: recursively flattens block tree and removes author metadata noise', async () => {
  const { projectors } = await loadCatalog();
  const page = {
    results: [
      {
        object: 'block',
        id: 'b-1',
        type: 'heading_1',
        created_by: { object: 'user', id: 'u-123' },
        last_edited_by: { object: 'user', id: 'u-456' },
        archived: false,
        in_trash: false,
        parent: { type: 'page_id', page_id: 'p-1' },
        heading_1: { rich_text: [{ plain_text: 'Roadmap', annotations: { bold: false, italic: false } }] },
        children: [
          {
            object: 'block',
            id: 'b-2',
            type: 'to_do',
            created_by: { object: 'user', id: 'u-123' },
            to_do: { checked: true, rich_text: [{ plain_text: 'Ship Level B' }] },
          },
        ],
      },
    ],
  };
  const res = projectPayload(page, { pluginProjectors: projectors });
  assert.equal(res.changed, true);
  assert.equal(res.value.blocks[0].type, 'heading_1');
  assert.equal(res.value.blocks[0].text, 'Roadmap');
  assert.equal(res.value.blocks[0].children[0].checked, true);
  assert.equal(res.value.blocks[0].created_by, undefined);
});

test('sentry: keeps app frames, folds vendor frames, and keeps last 5 breadcrumbs', async () => {
  const { projectors } = await loadCatalog();
  const event = {
    issueId: 'SEN-12',
    eventID: 'evt-abc',
    culprit: 'src/auth.js in verify',
    title: 'TypeError: cannot read token',
    level: 'error',
    count: 42,
    userCount: 11,
    exception: {
      values: [
        {
          type: 'TypeError',
          value: 'cannot read token',
          stacktrace: {
            frames: [
              { filename: 'node_modules/pkg/a.js', function: 'wrap', in_app: false },
              { filename: 'node_modules/pkg/b.js', function: 'call', in_app: false },
              { filename: 'src/auth.js', function: 'verify', lineno: 77, in_app: true },
            ],
          },
        },
      ],
    },
    breadcrumbs: {
      values: Array.from({ length: 20 }, (_, i) => ({
        timestamp: i,
        category: 'http',
        level: 'info',
        message: `GET /step/${i}`,
      })),
    },
  };
  const res = projectPayload(event, { pluginProjectors: projectors });
  assert.equal(res.changed, true);
  assert.equal(res.value.appFrames.length, 1);
  assert.equal(res.value.appFrames[0].line, 77);
  assert.equal(res.value.vendorFramesFolded, 2);
  assert.equal(res.value.breadcrumbs.length, 5);
  assert.equal(res.value.omittedBreadcrumbs, 15);
});

test('sec-audit: parses trivy, semgrep, gitleaks, npm-audit with dedup and severity sorting', () => {
  const trivy = parseSecAuditOutput('trivy', {
    Results: [
      {
        Target: 'package-lock.json',
        Vulnerabilities: [
          { VulnerabilityID: 'CVE-LOW', Severity: 'LOW', PkgName: 'a', Title: 'Low issue' },
          { VulnerabilityID: 'CVE-CRIT', Severity: 'CRITICAL', PkgName: 'b', Title: 'Crit issue' },
          { VulnerabilityID: 'CVE-CRIT', Severity: 'CRITICAL', PkgName: 'b', Title: 'Dup crit issue' },
        ],
      },
    ],
  });
  assert.equal(trivy.totalRaw, 3);
  assert.equal(trivy.totalUnique, 2);
  assert.equal(trivy.deduplicated, 1);
  assert.equal(trivy.findings[0].severity, 'CRITICAL');
  assert.equal(trivy.findings[0].occurrences, 2);

  const semgrep = parseSecAuditOutput('semgrep', {
    results: [{ check_id: 'js.eval', path: 'a.js', start: { line: 4 }, extra: { severity: 'ERROR', message: 'eval used' } }],
  });
  assert.equal(semgrep.findings[0].severity, 'HIGH');

  const gitleaks = parseSecAuditOutput('gitleaks', [
    { RuleID: 'aws-key', File: '.env', StartLine: 1, Description: 'AWS key' },
  ]);
  assert.equal(gitleaks.totalUnique, 1);
  assert.equal(gitleaks.findings[0].severity, 'HIGH');

  const npmAudit = parseSecAuditOutput('npm-audit', {
    vulnerabilities: {
      lodash: { severity: 'moderate', name: 'lodash', via: [{ source: 1234, title: 'Prototype pollution' }] },
    },
  });
  assert.equal(npmAudit.findings[0].severity, 'MEDIUM');
  assert.equal(npmAudit.findings[0].ruleId, '1234');
});
