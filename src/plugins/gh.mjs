// Optional GitHub CLI (gh) read-only plugin.
import {
  assertFields,
  assertPositiveInt,
  assertRepo,
  execJson,
  SAFE_TOKEN_RE,
  ToolCallError,
} from '../core.mjs';

const ALLOWED_PR_STATES = new Set(['open', 'closed', 'merged', 'all']);

export const PR_FIELDS = [
  'number', 'state', 'isDraft', 'reviewDecision', 'mergeable', 'mergeStateStatus',
  'createdAt', 'updatedAt', 'labels', 'reviews', 'comments',
  'statusCheckRollup', 'reviewRequests',
];

const PR_HEAVY_FIELDS = new Set(['reviews', 'comments', 'statusCheckRollup']);
export const PR_COMPACT_FIELDS = PR_FIELDS.filter((f) => !PR_HEAVY_FIELDS.has(f));

export const ISSUE_FIELDS = ['number', 'state', 'labels', 'createdAt', 'updatedAt', 'comments'];

export const ISSUE_COMPACT_FIELDS = ISSUE_FIELDS.filter((f) => f !== 'comments');

function resolveStatusFields(toolName, { fields, compact } = {}, defaultFields, compactFields) {
  if (compact !== undefined && typeof compact !== 'boolean') {
    throw new ToolCallError(toolName, 'compact must be a boolean');
  }
  if (compact === true && fields !== undefined) {
    throw new ToolCallError(toolName, 'cannot combine compact: true with explicit fields; pass one or the other');
  }
  const selectedFields = fields !== undefined ? fields : (compact ? compactFields : defaultFields);
  return assertFields(toolName, selectedFields);
}

export function resolvePrFields(opts = {}) {
  return resolveStatusFields('gh.prStatus', opts, PR_FIELDS, PR_COMPACT_FIELDS);
}

export function resolveIssueFields(opts = {}) {
  return resolveStatusFields('gh.issueStatus', opts, ISSUE_FIELDS, ISSUE_COMPACT_FIELDS);
}

function hasUnknownMergeability(data, requestedFields) {
  if (!data || typeof data !== 'object') return false;
  if (typeof data.state === 'string' && data.state !== 'OPEN') return false;
  return (
    (requestedFields.includes('mergeable') && data.mergeable === 'UNKNOWN')
    || (requestedFields.includes('mergeStateStatus') && data.mergeStateStatus === 'UNKNOWN')
  );
}

function sleepWithSignal(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new ToolCallError('gh.prStatus', 'aborted'));
  }
  return new Promise((resolve, reject) => {
    let timer;
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new ToolCallError('gh.prStatus', 'aborted'));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createGhPlugin({
  execJsonFn = execJson,
  sleepFn = sleepWithSignal,
  maxUnknownRetries = 2,
  retryDelayMs = 800,
} = {}) {
  return {
    async prStatus({ repo, number, fields, compact } = {}, opts) {
      const signal = opts?.signal;
      const validRepo = assertRepo('gh.prStatus', repo);
      const validNumber = assertPositiveInt('gh.prStatus', 'number', number);
      const validFields = resolvePrFields({ fields, compact });
      const args = [
        'pr', 'view', String(validNumber), '-R', validRepo, '--json', validFields.join(','),
      ];
      for (let attempt = 0; attempt <= maxUnknownRetries; attempt += 1) {
        const data = await execJsonFn('gh.prStatus', 'gh', args, { signal });
        if (attempt === maxUnknownRetries || !hasUnknownMergeability(data, validFields)) {
          return data;
        }
        await sleepFn(retryDelayMs * (attempt + 1), signal);
      }
    },

    async issueStatus({ repo, number, fields, compact } = {}, opts) {
      const signal = opts?.signal;
      const validRepo = assertRepo('gh.issueStatus', repo);
      const validNumber = assertPositiveInt('gh.issueStatus', 'number', number);
      const validFields = resolveIssueFields({ fields, compact });
      return execJsonFn('gh.issueStatus', 'gh', [
        'issue', 'view', String(validNumber), '-R', validRepo, '--json', validFields.join(','),
      ], { signal });
    },

    async searchPRs({ author, state = 'open', limit = 50 } = {}, opts) {
      const signal = opts?.signal;
      if (typeof author !== 'string' || (author !== '@me' && !SAFE_TOKEN_RE.test(author))) {
        throw new ToolCallError('gh.searchPRs', 'author must be @me or a valid non-flag username');
      }
      if (!ALLOWED_PR_STATES.has(state)) {
        throw new ToolCallError('gh.searchPRs', 'state must be one of: open, closed, merged, all');
      }
      const validLimit = assertPositiveInt('gh.searchPRs', 'limit', limit);
      const args = [
        'search', 'prs', '--author', author, '--limit', String(validLimit),
        '--json', 'repository,number,title,state,closedAt,url',
      ];
      if (state === 'merged') args.push('--merged');
      else if (state !== 'all') args.push('--state', state);
      return execJsonFn('gh.searchPRs', 'gh', args, { signal });
    },
  };
}

export const gh = createGhPlugin();

export const ghCatalog = [
  {
    name: 'gh.prStatus',
    source: 'plugin:gh',
    description: 'Fetch GitHub PR status, reviews, comments, and CI rollup via gh CLI (retries lazy UNKNOWN mergeability on open PRs)',
    params: { repo: 'owner/name (required)', number: 'positive int (required)', fields: 'string[] (optional)', compact: 'boolean (optional; omits reviews, comments, statusCheckRollup)' },
    parse: 'json',
    annotations: { readOnlyHint: true },
  },
  {
    name: 'gh.issueStatus',
    source: 'plugin:gh',
    description: 'Fetch GitHub issue status, labels, and comments via gh CLI',
    params: { repo: 'owner/name (required)', number: 'positive int (required)', fields: 'string[] (optional)', compact: 'boolean (optional; omits comments)' },
    parse: 'json',
    annotations: { readOnlyHint: true },
  },
  {
    name: 'gh.searchPRs',
    source: 'plugin:gh',
    description: 'Search GitHub PRs by author and state via gh CLI',
    params: { author: '@me or username (required)', state: 'open|closed|merged|all', limit: 'positive int' },
    parse: 'json',
    annotations: { readOnlyHint: true },
  },
];
