// Shared noisy-command detection and rewrite rules (single source of truth).
// Consumed by the PreToolUse enforce hook (hook-enforce.mjs) and by harness
// extensions/setup generators. Zero external dependencies; Node.js >=20 ESM.
// Importing this module must stay side-effect free.

export const VALID_ENFORCE_MODES = Object.freeze(['deny', 'rewrite']);

export const COMPOUND_SHELL_RE = /&&|\|\||[;|<>`&]|\$\(|[\r\n]/;

export const ALREADY_WRAPPED_RE = /(?:^|[\s/\\])mcp-code-mode(?:\.(?:cmd|ps1|bat|exe))?(?:\s|$)|(?:^|\s)node(?:\.exe)?\s+\S*run\.mjs\s+(?:test|build|wrap|gh-prs|gh-ci|gh-issue|mcp-batch)\b/i;

// Narrow, conservative list of noisy commands known to dump large outputs.
// Ordinary Bash commands (ls, git status, cat, rg, etc.) are intentionally NOT matched.
export const NOISY_RULES = Object.freeze([
  // Test runners -> mcp-code-mode test -- <cmd>
  Object.freeze({ recipe: 'test', re: /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?:\s|$)/ }),
  Object.freeze({ recipe: 'test', re: /^node(?:\.exe)?\s+(?:--\S+\s+)*--test(?:\s|=|$)/ }),
  Object.freeze({ recipe: 'test', re: /^go\s+test(?:\s|$)/ }),
  Object.freeze({ recipe: 'test', re: /^pytest(?:\s|$)/ }),
  Object.freeze({ recipe: 'test', re: /^python[0-9.]*\s+-m\s+pytest(?:\s|$)/ }),
  Object.freeze({ recipe: 'test', re: /^cargo\s+test(?:\s|$)/ }),
  Object.freeze({ recipe: 'test', re: /^(?:npx|pnpm\s+exec|bunx)\s+(?:vitest|jest|mocha|ava|playwright\s+test)(?:\s|$)/ }),
  Object.freeze({ recipe: 'test', re: /^(?:vitest|jest|mocha|ava)(?:\s|$)/ }),

  // Build tools -> mcp-code-mode build -- <cmd>
  Object.freeze({ recipe: 'build', re: /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build(?:\s|$)/ }),
  Object.freeze({ recipe: 'build', re: /^cargo\s+build(?:\s|$)/ }),
  Object.freeze({ recipe: 'build', re: /^go\s+build(?:\s|$)/ }),
  Object.freeze({ recipe: 'build', re: /^(?:npx\s+)?tsc(?!\s+(?:--version|-v|--help|-h)\b)(?:\s|$)/ }),

  // Verbose log streamers/dumps -> mcp-code-mode wrap -- <cmd>
  Object.freeze({ recipe: 'wrap', re: /^docker\s+logs(?:\s|$)/ }),
  Object.freeze({ recipe: 'wrap', re: /^kubectl\s+logs(?:\s|$)/ }),
  Object.freeze({ recipe: 'wrap', re: /^journalctl(?:\s|$)/ }),

]);

// GitHub Actions run logs -> mcp-code-mode gh-ci [owner/repo] (deny-only; gh-ci does not accept -- <cmd>).
// Matched on parsed tokens so `--template`/`--jq` values that merely contain log text stay alone,
// and GitHub CLI's inherited `-R`/`--repo`/`--hostname` flags may precede the `run view` subcommand.
const GH_PRE_SUBCOMMAND_VALUE_FLAGS = new Set(['-R', '--repo', '--hostname']);
const GH_VIEW_VALUE_FLAGS = new Set([
  '-R', '--repo', '--hostname', '--template', '-t', '--jq', '-q', '--job', '-j', '--json', '--attempt',
]);
// Value-bearing flags accepted by \`gh issue view\` / \`gh pr view\` (same inherited \`-R\`/\`--repo\`).
const GH_ISSUE_VIEW_VALUE_FLAGS = new Set([
  '-R', '--repo', '--hostname', '--template', '-t', '--jq', '-q', '--json',
]);
// Value-bearing flags that may precede the endpoint of \`gh api\`.
const GH_API_VALUE_FLAGS = new Set([
  '-R', '--repo', '--hostname', '-X', '--method', '-f', '--raw-field', '-F', '--field',
  '-H', '--header', '-q', '--jq', '-t', '--template', '--input', '--cache', '-p', '--preview',
]);
const GH_TIMELINE_PATH_RE = /^repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)\/timeline(?:$|[/?#])/;

export const VERSION_OR_HELP_ONLY_RE = /\s(?:--version|--help|-h)(?:\s|$)/;

const BYPASS_VALUES = new Set(['0', 'off', 'false', 'no']);

export function isEnforceBypassed(env = process.env) {
  const raw = env?.CODEMODE_ENFORCE;
  if (raw === undefined || raw === null) return false;
  return BYPASS_VALUES.has(String(raw).trim().toLowerCase());
}

export function tokenizeCommand(command) {
  const tokens = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        const next = command[i + 1];
        if (next === '"' || next === '\\') {
          current += next;
          i += 1;
          continue;
        }
      }
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

// Index of the subcommand token, skipping the inherited value flags `-R`/`--repo`/`--hostname`.
function ghSubcommandPosition(tokens, subcommand) {
  if (tokens[0] !== 'gh') return -1;
  let i = 1;
  while (i < tokens.length && tokens[i] !== subcommand) {
    const tok = tokens[i];
    if (tok.startsWith('--repo=') || tok.startsWith('-R=') || tok.startsWith('--hostname=')) {
      i += 1;
      continue;
    }
    if (GH_PRE_SUBCOMMAND_VALUE_FLAGS.has(tok)) {
      i += 2;
      continue;
    }
    return -1;
  }
  return tokens[i] === subcommand ? i : -1;
}

// First positional token after `start`, skipping flags (and the value of value flags).
function ghPositionalTokens(tokens, start, valueFlags) {
  const positionals = [];
  for (let i = start; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.startsWith('-')) {
      if (!tok.includes('=') && valueFlags.has(tok)) i += 1;
      continue;
    }
    positionals.push(tok);
  }
  return positionals;
}

function matchGhViewNumber(segment, subcommand) {
  const tokens = tokenizeCommand(segment);
  const idx = ghSubcommandPosition(tokens, subcommand);
  if (idx === -1 || tokens[idx + 1] !== 'view') return null;
  // `--web`/`-w` opens the browser and dumps nothing raw, so it is never noisy.
  if (tokens.includes('--web') || tokens.includes('-w')) return null;
  const [first] = ghPositionalTokens(tokens, idx + 2, GH_ISSUE_VIEW_VALUE_FLAGS);
  if (!first || !/^\d+$/.test(first)) return null;
  return { number: first, repo: extractGhRepo(segment) };
}

export function matchGhIssueViewSegment(segment) {
  return matchGhViewNumber(segment, 'issue');
}

export function matchGhPrViewSegment(segment) {
  return matchGhViewNumber(segment, 'pr');
}

// `gh api repos/<owner>/<name>/issues/<n>/timeline…` -> { repo, number }.
export function matchGhIssueTimelineSegment(segment) {
  const tokens = tokenizeCommand(segment);
  const idx = ghSubcommandPosition(tokens, 'api');
  if (idx === -1) return null;
  const [endpoint] = ghPositionalTokens(tokens, idx + 1, GH_API_VALUE_FLAGS);
  if (!endpoint) return null;
  const match = GH_TIMELINE_PATH_RE.exec(endpoint);
  if (!match) return null;
  return { number: match[3], repo: `${match[1]}/${match[2]}` };
}

export function matchGhRunLogSegment(segment) {
  const tokens = tokenizeCommand(segment);
  const i = ghSubcommandPosition(tokens, 'run');
  if (i === -1 || tokens[i + 1] !== 'view') return false;
  for (let j = i + 2; j < tokens.length; j += 1) {
    const tok = tokens[j];
    if (tok === '--log' || tok === '--log-failed') return true;
    if (tok.startsWith('--repo=') || tok.startsWith('-R=')) continue;
    if (GH_VIEW_VALUE_FLAGS.has(tok)) j += 1;
  }
  return false;
}

export function extractGhRepo(segment) {
  const tokens = tokenizeCommand(segment);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    let candidate = null;
    if ((tok === '-R' || tok === '--repo') && i + 1 < tokens.length) {
      candidate = tokens[i + 1];
    } else if (tok.startsWith('--repo=')) {
      candidate = tok.slice('--repo='.length);
    } else if (tok.startsWith('-R=')) {
      candidate = tok.slice('-R='.length);
    }
    // GitHub CLI accepts [HOST/]OWNER/REPO and forwards the whole value to `gh --repo`.
    if (candidate && /^(?:[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function findFirstUnquotedCompoundIndex(str) {
  let quote = null;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < str.length) {
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
      // Double-quoted command substitution and backticks are still evaluated by POSIX shells.
      if (ch === '`' || (ch === '$' && str[i + 1] === '(')) return i;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '\\' && i + 1 < str.length) {
      i += 1;
      continue;
    }
    if (
      ch === ';' || ch === '<' || ch === '>' || ch === '`' || ch === '\r' || ch === '\n'
      || ch === '|'
      || ch === '&'
      || (ch === '$' && str[i + 1] === '(')
    ) {
      return i;
    }
  }
  return -1;
}

// Builds the canonical rewrite target, e.g. `mcp-code-mode test -- npm test`.
export function buildWrapperCommand(recipe, rawCommand) {
  return `mcp-code-mode ${recipe} -- ${String(rawCommand ?? '').trim()}`;
}

export function buildGhCiSuggestion(rawCommand) {
  const repo = extractGhRepo(String(rawCommand ?? '').trim());
  return repo ? `mcp-code-mode gh-ci ${repo}` : 'mcp-code-mode gh-ci';
}

export function classifyNoisyCommand(rawCommand) {
  if (typeof rawCommand !== 'string') return null;
  const trimmed = rawCommand.trim();
  if (!trimmed) return null;
  if (ALREADY_WRAPPED_RE.test(trimmed)) return null;

  const compoundIdx = findFirstUnquotedCompoundIndex(trimmed);
  const canRewrite = compoundIdx === -1;
  const firstSegment = (compoundIdx === -1 ? trimmed : trimmed.slice(0, compoundIdx)).trim();
  if (!firstSegment) return null;
  if (VERSION_OR_HELP_ONLY_RE.test(firstSegment)) return null;

  if (matchGhRunLogSegment(firstSegment)) {
    return {
      recipe: 'gh-ci',
      suggestedCommand: buildGhCiSuggestion(firstSegment),
      canRewrite: false,
    };
  }

  // Loose GitHub issue/PR reads -> deny-only triage recipes (they take operands, not `-- <cmd>`).
  const issueView = matchGhIssueViewSegment(firstSegment);
  if (issueView) {
    return {
      recipe: 'gh-issue',
      suggestedCommand: issueView.repo
        ? `mcp-code-mode gh-issue ${issueView.repo} ${issueView.number}`
        : `mcp-code-mode gh-issue ${issueView.number}`,
      canRewrite: false,
    };
  }

  const timeline = matchGhIssueTimelineSegment(firstSegment);
  if (timeline) {
    return {
      recipe: 'gh-issue',
      suggestedCommand: `mcp-code-mode gh-issue ${timeline.repo} ${timeline.number}`,
      canRewrite: false,
    };
  }

  const prView = matchGhPrViewSegment(firstSegment);
  if (prView) {
    return {
      recipe: 'gh-prs',
      suggestedCommand: prView.repo ? `mcp-code-mode gh-prs ${prView.repo}` : 'mcp-code-mode gh-prs',
      canRewrite: false,
    };
  }

  for (const rule of NOISY_RULES) {
    if (rule.re.test(firstSegment)) {
      return {
        recipe: rule.recipe,
        suggestedCommand: buildWrapperCommand(rule.recipe, trimmed),
        canRewrite: rule.canRewrite === false ? false : canRewrite,
      };
    }
  }
  return null;
}
