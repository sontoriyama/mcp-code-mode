// Shared GitHub issue triage core (read-only).
//
// One bounded call answers "what is claimed about this issue, which crossed PRs
// touch which files, and do the cited paths exist on the default branch?".
// Consumed by the `gh.issueTriage` plugin tool and by the `gh-issue` CLI recipe,
// so both share a single implementation. Zero external dependencies; Node.js
// >=20 ESM. Importing this module is side-effect free.

export const TRIAGE_MAX_PATHS = 10;
export const TRIAGE_MAX_CROSS_REFERENCES = 10;
export const TRIAGE_MAX_CLAIM_PATHS = 10;

export const ISSUE_TRIAGE_FIELDS = Object.freeze([
  'number', 'title', 'body', 'state', 'assignees', 'labels', 'createdAt', 'updatedAt', 'author', 'comments',
]);

export const PR_TRIAGE_FIELDS = Object.freeze([
  'number', 'author', 'title', 'state', 'isDraft', 'reviewDecision', 'mergeable', 'mergeStateStatus', 'files',
]);

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const PATH_EXTENSIONS = [
  'tsx', 'ts', 'jsx', 'js', 'mjs', 'cjs', 'json', 'mdx', 'md', 'css', 'scss', 'sass', 'less',
  'html', 'vue', 'svelte', 'py', 'go', 'rs', 'java', 'kt', 'rb', 'php', 'cpp', 'hpp', 'cs',
  'swift', 'yml', 'yaml', 'toml', 'sql', 'sh', 'bash', 'ps1', 'txt',
];

// Repo-relative paths with a known source/config extension. The lookbehind keeps
// URLs (https://host/a/b.ts) and version-like tokens from being read as paths.
const CLAIM_PATH_RE = new RegExp(
  `(?<![\\w./:@-])((?:[\\w.-]+\\/)*[\\w.-]+\\.(?:${PATH_EXTENSIONS.join('|')}))(?![\\w/])`,
  'g',
);

const BOT_LOGINS = new Set([
  'vercel', 'dependabot', 'dependabot-preview', 'renovate', 'github-actions',
  'codecov', 'netlify', 'mergify', 'greenkeeper', 'snyk-bot',
]);

const MAINTAINER_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/** Bots: `[bot]` logins, `*-bot` logins, and the well-known deploy/CI accounts. */
export function isBotLogin(login) {
  if (typeof login !== 'string' || login.trim() === '') return false;
  const value = login.trim();
  if (/\[bot\]$/i.test(value)) return true;
  if (/-bot$/i.test(value)) return true;
  return BOT_LOGINS.has(value.toLowerCase());
}

/** Extracts unique repo-relative paths cited in a comment body, in order, bounded. */
export function extractClaimPaths(body, { max = TRIAGE_MAX_CLAIM_PATHS } = {}) {
  if (typeof body !== 'string' || body.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const match of body.matchAll(CLAIM_PATH_RE)) {
    const path = match[1].replace(/^\.\//, '');
    if (!path || !isSafeRepoPath(path) || seen.has(path)) continue;
    seen.add(path);
    out.push(path);
    if (out.length >= max) break;
  }
  return out;
}

function isMaintainerAssociation(association) {
  return typeof association === 'string' && MAINTAINER_ASSOCIATIONS.has(association.toUpperCase());
}

// Defense in depth: every path is already produced by extractClaimPaths, but nothing
// else may reach a GraphQL variable or a REST URL.
const SAFE_REPO_PATH_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;

// A `.` or `..` segment would normalize to a different REST endpoint or GraphQL
// expression than the one the claim cites, so those segments are rejected outright.
function isSafeRepoPath(path) {
  return typeof path === 'string'
    && SAFE_REPO_PATH_RE.test(path)
    && !path.split('/').some((segment) => segment === '.' || segment === '..');
}
const TRIAGE_CONCURRENCY = 4;

function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return new Error(typeof reason === 'string' && reason !== '' ? reason : 'aborted');
}

function timeRank(value) {
  const parsed = Date.parse(value ?? '');
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

// Timestamps are compared as instants, not lexicographically, so offsets still order correctly.
function compareByAt(a, b) {
  const ra = timeRank(a.at);
  const rb = timeRank(b.at);
  if (ra !== rb) return ra < rb ? -1 : 1;
  return a.at < b.at ? -1 : a.at > b.at ? 1 : 0;
}

// Bounded fan-out that keeps result order identical to input order.
async function runBounded(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next;
      if (index >= items.length) return;
      next += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function defaultSleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(abortError(signal)); };
    // Referenced on purpose: a standalone recipe run has no other pending handle,
    // so an unref'd timer lets Node exit before the retry delay completes.
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
}

function normalizeTimelinePages(data) {
  if (!Array.isArray(data)) return null;
  if (data.length === 0) return [];
  if (data.every((page) => Array.isArray(page))) return data.flat();
  if (data.every((ev) => ev && typeof ev === 'object' && !Array.isArray(ev))) return data;
  return null;
}

function buildGraphqlArgs(owner, name, paths) {
  const vars = ['$owner: String!', '$name: String!', ...paths.map((_, i) => `$path${i}: String!`)].join(', ');
  const fields = paths.map((_, i) => `p${i}: object(expression: $path${i}) { oid }`).join(' ');
  const query = `query(${vars}) { repository(owner: $owner, name: $name) { defaultBranchRef { name target { oid } } ${fields} } }`;
  const args = ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`];
  paths.forEach((path, i) => { args.push('-f', `path${i}=HEAD:${path}`); });
  return args;
}

function isOpenPrState(state) {
  return String(state ?? '').toUpperCase() === 'OPEN';
}

// The timeline names the repository the cross-reference comes from. A reference
// from another repository must never be resolved as a same-number PR here.
function sourceIssueRepo(sourceIssue) {
  for (const value of [sourceIssue?.repository_url, sourceIssue?.html_url]) {
    if (typeof value !== 'string' || value === '') continue;
    const api = /\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/.exec(value);
    if (api) return `${api[1]}/${api[2]}`;
    const web = /^https?:\/\/[^/]+\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\//.exec(value);
    if (web) return `${web[1]}/${web[2]}`;
  }
  return null;
}

function mapCrossReferencedPr(pr, fallbackNumber) {
  const parsedNumber = Number(pr?.number);
  return {
    number: Number.isInteger(parsedNumber) && parsedNumber > 0 ? parsedNumber : fallbackNumber,
    author: pr?.author && typeof pr.author.login === 'string' ? pr.author.login : null,
    title: typeof pr?.title === 'string' ? pr.title : '',
    state: typeof pr?.state === 'string' ? pr.state : null,
    isDraft: Boolean(pr?.isDraft),
    reviewDecision: typeof pr?.reviewDecision === 'string' ? pr.reviewDecision : null,
    mergeable: typeof pr?.mergeable === 'string' ? pr.mergeable : null,
    mergeStateStatus: typeof pr?.mergeStateStatus === 'string' ? pr.mergeStateStatus : null,
    files: Array.isArray(pr?.files)
      ? pr.files.map((f) => (typeof f === 'string' ? f : f?.path)).filter((p) => typeof p === 'string' && p !== '')
      : [],
  };
}

/**
 * Reads one issue and verifies its claims in a single bounded call.
 *
 * @param {{repo: string, number: number, me?: string|null}} target
 * @param {{runGhJson: (args: string[], flags?: {signal?: AbortSignal}) => Promise<{ok: true, data: any}|{ok: false, error: string}>,
 *          sleep?: (ms: number, signal?: AbortSignal) => Promise<void>, maxUnknownRetries?: number,
 *          retryDelayMs?: number, signal?: AbortSignal}} opts
 */
export async function issueTriage({ repo, number, me = null } = {}, opts = {}) {
  const {
    runGhJson,
    sleep = defaultSleep,
    maxUnknownRetries = 2,
    retryDelayMs = 800,
    signal,
  } = opts;
  if (typeof repo !== 'string' || !REPO_RE.test(repo) || repo.startsWith('-')) {
    throw new Error('repo must be a valid owner/name string');
  }
  const issueNumber = Number(number);
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
    throw new Error('number must be a positive integer');
  }
  if (typeof runGhJson !== 'function') throw new Error('runGhJson is required');
  if (signal?.aborted) throw abortError(signal);
  const flags = signal ? { signal } : {};
  const unknowns = [];
  const [owner, name] = repo.split('/');

  // 1. Issue + comments.
  const issueArgs = ['issue', 'view', String(issueNumber), '-R', repo, '--json', ISSUE_TRIAGE_FIELDS.join(',')];
  const issueRes = await runGhJson(issueArgs, flags);
  throwIfAborted(signal);
  if (!issueRes?.ok) {
    const reason = issueRes?.error ?? 'gh issue view failed';
    return { ok: false, error: reason, unknowns: [{ query: 'issue', reason }] };
  }
  const issue = issueRes.data ?? {};
  const comments = Array.isArray(issue.comments) ? issue.comments : [];
  const assignees = (Array.isArray(issue.assignees) ? issue.assignees : [])
    .map((a) => (typeof a === 'string' ? a : a?.login))
    .filter((v) => typeof v === 'string' && v !== '');
  const assigneeSet = new Set(assignees.map((a) => a.toLowerCase()));
  const labels = (Array.isArray(issue.labels) ? issue.labels : [])
    .map((l) => (typeof l === 'string' ? l : l?.name))
    .filter((v) => typeof v === 'string' && v !== '');
  const issueBody = typeof issue.body === 'string' ? issue.body : '';
  const meLogin = typeof me === 'string' && me.trim() !== '' ? me.trim() : null;

  const botAuthors = [];
  let botCount = 0;
  const claims = [];
  const humanComments = [];
  for (const comment of comments) {
    const author = typeof comment?.author?.login === 'string' ? comment.author.login : '';
    if (isBotLogin(author)) {
      botCount += 1;
      if (author && !botAuthors.includes(author)) botAuthors.push(author);
      continue;
    }
    const association = typeof comment?.authorAssociation === 'string' ? comment.authorAssociation : 'NONE';
    const at = typeof comment?.createdAt === 'string' ? comment.createdAt : '';
    const confirmed = isMaintainerAssociation(association) || (author !== '' && assigneeSet.has(author.toLowerCase()));
    humanComments.push({ author, at, confirmed });
    const paths = extractClaimPaths(comment?.body ?? '');
    if (paths.length === 0) continue;
    claims.push({
      author,
      authorAssociation: association,
      at,
      paths,
      kind: 'candidate',
      confirmed,
      mine: Boolean(meLogin && author.toLowerCase() === meLogin.toLowerCase()),
    });
  }
  claims.sort(compareByAt);

  const orderedHumans = [...humanComments].sort(compareByAt);
  const lastHuman = orderedHumans.length > 0 ? orderedHumans[orderedHumans.length - 1] : null;
  const maintainerSpokeLast = Boolean(lastHuman && lastHuman.confirmed);
  const maintainerComments = humanComments.filter((c) => c.confirmed);
  const lastMaintainerCommentAt = maintainerComments.length > 0
    ? maintainerComments.reduce((max, c) => (timeRank(c.at) > timeRank(max) ? c.at : max), maintainerComments[0].at)
    : null;

  // 2. Path checks first: the most recent claim paths, deduped and bounded.
  const checkPaths = [];
  for (const claim of [...claims].reverse()) {
    for (const path of claim.paths) {
      if (!isSafeRepoPath(path)) continue;
      if (!checkPaths.includes(path)) checkPaths.push(path);
      if (checkPaths.length >= TRIAGE_MAX_PATHS) break;
    }
    if (checkPaths.length >= TRIAGE_MAX_PATHS) break;
  }

  // 3. Timeline (paginated): only `cross-referenced` events that carry a pull request.
  const timelineArgs = ['api', `repos/${repo}/issues/${issueNumber}/timeline?per_page=100`, '--paginate', '--slurp'];
  const timelineRes = await runGhJson(timelineArgs, flags);
  throwIfAborted(signal);
  let prNumbers = [];
  if (!timelineRes?.ok) {
    unknowns.push({ query: 'timeline', reason: timelineRes?.error ?? 'timeline lookup failed' });
  } else {
    const events = normalizeTimelinePages(timelineRes.data);
    if (events === null) {
      unknowns.push({ query: 'timeline', reason: 'gh returned an unexpected timeline payload' });
    } else {
      const seen = new Set();
      for (const ev of events) {
        if (!ev || ev.event !== 'cross-referenced') continue;
        const sourceIssue = ev.source && typeof ev.source === 'object' ? ev.source.issue : null;
        if (!sourceIssue || !sourceIssue.pull_request) continue;
        const n = Number(sourceIssue.number);
        if (!Number.isInteger(n) || n <= 0) continue;
        const sourceRepo = sourceIssueRepo(sourceIssue);
        if (sourceRepo !== null && sourceRepo.toLowerCase() !== repo.toLowerCase()) {
          unknowns.push({
            query: `cross-reference:${sourceRepo}#${n}`,
            reason: 'reference from another repository; not resolved against this repository',
          });
          continue;
        }
        if (seen.has(n)) continue;
        seen.add(n);
        prNumbers.push(n);
      }
    }
  }
  let omittedCrossReferencedPRs = 0;
  if (prNumbers.length > TRIAGE_MAX_CROSS_REFERENCES) {
    omittedCrossReferencedPRs = prNumbers.length - TRIAGE_MAX_CROSS_REFERENCES;
    prNumbers = prNumbers.slice(0, TRIAGE_MAX_CROSS_REFERENCES);
  }

  // 4. Cross-referenced PRs with their files (UNKNOWN mergeability is retried like gh.prStatus).
  // Sub-queries run a few at a time and are assembled in input order.
  const prResults = await runBounded(prNumbers, TRIAGE_CONCURRENCY, async (prNumber) => {
    if (signal?.aborted) throw abortError(signal);
    const args = ['pr', 'view', String(prNumber), '-R', repo, '--json', PR_TRIAGE_FIELDS.join(',')];
    const lastReason = 'gh pr view failed';
    for (let attempt = 0; attempt <= maxUnknownRetries; attempt += 1) {
      if (signal?.aborted) throw abortError(signal);
      const res = await runGhJson(args, flags);
      if (!res?.ok) return { ok: false, reason: res?.error ?? lastReason };
      const data = res.data ?? {};
      const unknownMergeability = isOpenPrState(data.state)
        && (data.mergeable === 'UNKNOWN' || data.mergeStateStatus === 'UNKNOWN');
      if (!unknownMergeability || attempt === maxUnknownRetries) {
        return { ok: true, pr: mapCrossReferencedPr(data, prNumber) };
      }
      await sleep(retryDelayMs * (attempt + 1), signal);
    }
    return { ok: false, reason: lastReason };
  });
  throwIfAborted(signal);
  const crossReferencedPRs = [];
  prResults.forEach((entry, i) => {
    if (entry.ok) crossReferencedPRs.push(entry.pr);
    else unknowns.push({ query: `pr:${prNumbers[i]}`, reason: entry.reason });
  });

  // 5. Path existence on the default branch: one GraphQL query, REST contents as fallback.
  let defaultBranch = null;
  let defaultBranchSha = null;
  const pathResults = new Map();
  const graphqlRes = await runGhJson(buildGraphqlArgs(owner, name, checkPaths), flags);
  throwIfAborted(signal);
  let graphqlOk = false;
  const repository = graphqlRes?.ok && graphqlRes.data && graphqlRes.data.data ? graphqlRes.data.data.repository : null;
  if (repository && typeof repository === 'object') {
    const ref = repository.defaultBranchRef;
    if (ref && typeof ref.name === 'string') {
      defaultBranch = ref.name;
      defaultBranchSha = ref.target && typeof ref.target.oid === 'string' ? ref.target.oid : null;
      graphqlOk = true;
      checkPaths.forEach((path, i) => {
        const alias = `p${i}`;
        const entry = Object.prototype.hasOwnProperty.call(repository, alias) ? repository[alias] : null;
        pathResults.set(path, { exists: Boolean(entry && typeof entry.oid === 'string'), checked: true });
      });
    }
  }
  if (!graphqlOk) {
    unknowns.push({
      query: 'path-checks',
      reason: graphqlRes?.ok ? 'gh returned an unexpected graphql payload' : (graphqlRes?.error ?? 'graphql lookup failed'),
    });
    const repoRes = await runGhJson(['api', `repos/${repo}`], flags);
    throwIfAborted(signal);
    if (repoRes?.ok && repoRes.data && typeof repoRes.data.default_branch === 'string' && repoRes.data.default_branch !== '') {
      defaultBranch = repoRes.data.default_branch;
    } else {
      unknowns.push({
        query: 'default-branch',
        reason: repoRes?.ok ? 'gh returned an unexpected repository payload' : (repoRes?.error ?? 'repository lookup failed'),
      });
    }
    if (defaultBranch) {
      const branchRes = await runGhJson(['api', `repos/${repo}/branches/${defaultBranch}`], flags);
      throwIfAborted(signal);
      const sha = branchRes?.ok ? branchRes.data?.commit?.sha : null;
      if (typeof sha === 'string' && sha !== '') {
        defaultBranchSha = sha;
      } else {
        unknowns.push({
          query: 'default-branch-sha',
          reason: branchRes?.ok ? 'gh returned an unexpected branch payload' : (branchRes?.error ?? 'branch lookup failed'),
        });
      }
      const contentResults = await runBounded(checkPaths, TRIAGE_CONCURRENCY, async (path) => {
        if (signal?.aborted) throw abortError(signal);
        const encoded = path.split('/').map(encodeURIComponent).join('/');
        const res = await runGhJson(['api', `repos/${repo}/contents/${encoded}?ref=${encodeURIComponent(defaultBranch)}`], flags);
        if (res?.ok) return { path, entry: { exists: true, checked: true }, unknown: null };
        const reason = res?.error ?? 'contents lookup failed';
        if (/404|not found/i.test(reason)) return { path, entry: { exists: false, checked: true }, unknown: null };
        return { path, entry: { exists: null, checked: false }, unknown: { query: `contents:${path}`, reason } };
      });
      throwIfAborted(signal);
      for (const result of contentResults) {
        pathResults.set(result.path, result.entry);
        if (result.unknown) unknowns.push(result.unknown);
      }
    } else {
      for (const path of checkPaths) {
        pathResults.set(path, { exists: null, checked: false });
        unknowns.push({ query: `contents:${path}`, reason: 'default branch unknown' });
      }
    }
  }

  const pathChecks = checkPaths.map((path) => {
    const entry = pathResults.get(path) ?? { exists: null, checked: false };
    return {
      path,
      existsOnDefaultBranch: entry.exists,
      inIssueBody: issueBody.includes(path),
      checked: entry.checked,
    };
  });

  const parsedIssueNumber = Number(issue.number);
  return {
    ok: true,
    repo,
    number: issueNumber,
    issue: {
      number: Number.isInteger(parsedIssueNumber) && parsedIssueNumber > 0 ? parsedIssueNumber : issueNumber,
      title: typeof issue.title === 'string' ? issue.title : '',
      state: typeof issue.state === 'string' ? issue.state : null,
      assignees,
      labels,
      updatedAt: typeof issue.updatedAt === 'string' ? issue.updatedAt : null,
      defaultBranch,
      defaultBranchSha,
    },
    crossReferencedPRs,
    ...(omittedCrossReferencedPRs > 0 ? { omittedCrossReferencedPRs } : {}),
    claims,
    pathChecks,
    maintainerSpokeLast,
    lastMaintainerCommentAt,
    botComments: { count: botCount, authors: botAuthors },
    unknowns,
  };
}
