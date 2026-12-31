// Shared noisy-command detection and rewrite rules (single source of truth).
// Consumed by the PreToolUse enforce hook (hook-enforce.mjs) and by harness
// extensions/setup generators. Zero external dependencies; Node.js >=20 ESM.
// Importing this module must stay side-effect free.

import { isUnsafeRegexSource } from './plugin-loader.mjs';

export const VALID_ENFORCE_MODES = Object.freeze(['deny', 'rewrite']);

export const COMPOUND_SHELL_RE = /&&|\|\||[;|<>`&]|\$\(|[\r\n]/;

export const ALREADY_WRAPPED_RE = /(?:^|[\s/\\])mcp-code-mode(?:\.(?:cmd|ps1|bat|exe))?(?:\s|$)|(?:^|\s)node(?:\.exe)?\s+\S*run\.mjs\s+(?:test|build|wrap|gh-prs|gh-ci|mcp-batch)\b/i;

// Disjoint alternatives prevent catastrophic backtracking on repeated flags.
const BUN_FLAG_VAL = '(?:"[^"]+"|\'[^\']+\'|[^\\s"\']\\S*)';
const BUN_FLAGS = `(?:\\s+(?:--(?:cwd|filter)|-F)(?:=${BUN_FLAG_VAL}|\\s+${BUN_FLAG_VAL}))*`;
const BUN_TEST_RE = new RegExp(`^(?:(?:npm|pnpm|yarn)\\s+(?:run\\s+)?test|bun${BUN_FLAGS}\\s+(?:run${BUN_FLAGS}\\s+)?test)(?:\\s|$)`);
const BUN_BUILD_RE = new RegExp(`^(?:(?:npm|pnpm|yarn)\\s+(?:run\\s+)?build|bun${BUN_FLAGS}\\s+(?:run${BUN_FLAGS}\\s+)?build)(?:\\s|$)`);
const BUN_CHECK_RE = new RegExp(`^bun${BUN_FLAGS}\\s+(?:run${BUN_FLAGS}\\s+)?check(?:\\s|$)`);

// Narrow, conservative list of noisy commands known to dump large outputs.
// Ordinary Bash commands (ls, git status, cat, rg, etc.) are intentionally NOT matched.
export const NOISY_RULES = Object.freeze([
  // Test runners -> mcp-code-mode test -- <cmd>
  Object.freeze({ recipe: 'test', re: BUN_TEST_RE }),
  Object.freeze({ recipe: 'test', re: /^node(?:\.exe)?\s+(?:--\S+\s+)*--test(?:\s|=|$)/ }),
  Object.freeze({ recipe: 'test', re: /^go\s+test(?:\s|$)/ }),
  Object.freeze({ recipe: 'test', re: /^pytest(?:\s|$)/ }),
  Object.freeze({ recipe: 'test', re: /^python[0-9.]*\s+-m\s+pytest(?:\s|$)/ }),
  Object.freeze({ recipe: 'test', re: /^cargo\s+test(?:\s|$)/ }),
  Object.freeze({ recipe: 'test', re: /^(?:npx|pnpm\s+exec|bunx)\s+(?:vitest|jest|mocha|ava)(?:\s|$)/ }),
  Object.freeze({ recipe: 'test', re: /^(?:(?:npx|pnpm\s+exec|bunx)\s+)?playwright\s+test(?![^\n]*\s--(?:headed|ui|debug)(?:=|\s|$))(?:\s|$)/ }),
  Object.freeze({ recipe: 'test', re: /^(?:vitest|jest|mocha|ava)(?:\s|$)/ }),

  // Build tools -> mcp-code-mode build -- <cmd>
  Object.freeze({ recipe: 'build', re: BUN_BUILD_RE }),
  Object.freeze({ recipe: 'build', re: /^cargo\s+build(?:\s|$)/ }),
  Object.freeze({ recipe: 'build', re: /^go\s+build(?:\s|$)/ }),
  Object.freeze({ recipe: 'wrap', preset: 'typecheck', re: /^(?:(?:npx|bunx|pnpm\s+exec)\s+)?tsc(?!\s+(?:--version|-v|--help|-h)\b)(?:\s|$)/ }),
  Object.freeze({ recipe: 'wrap', preset: 'typecheck', re: BUN_CHECK_RE }),
  Object.freeze({ recipe: 'wrap', preset: 'vite-build', re: /^(?:(?:npx|bunx|pnpm\s+exec)\s+)?vite\s+build(?:\s|$)/ }),
  Object.freeze({ recipe: 'wrap', preset: 'biome', re: /^(?:(?:npx|bunx|pnpm\s+exec)\s+)?biome\s+(?:check|lint|ci)(?:\s|$)/ }),

  // Verbose log streamers/dumps -> mcp-code-mode wrap -- <cmd>
  Object.freeze({ recipe: 'wrap', preset: 'fly-logs', re: /^(?:fly|flyctl)\s+logs(?:\s|$)/ }),
  Object.freeze({ recipe: 'wrap', re: /^docker\s+logs(?:\s|$)/ }),
  Object.freeze({ recipe: 'wrap', re: /^kubectl\s+logs(?:\s|$)/ }),
  Object.freeze({ recipe: 'wrap', re: /^journalctl(?:\s|$)/ }),
  // Kiri is a drop-in Docker engine: docker commands keep working through its context,
  // so only Kiri's own log dumper is a new noise class.
  Object.freeze({ recipe: 'wrap', re: /^kiri\s+(?:logs|diag\s+(?:logs|dump))(?:\s|$)/ }),
  // Large diffs and patch-form history (git log -p / --patch) are the same noise class.
  // Already-quiet diff forms (--stat, --name-only, ...) shrink the output in place and stay untouched.
  Object.freeze({ recipe: 'wrap', re: /^git\s+(?:diff|show)(?:\s|$)(?![^\n]*(?:--(?:stat|numstat|shortstat|dirstat|name-only|name-status|quiet|exit-code|check|no-index|output)|-q)(?:=|\s|$))/ }),
  Object.freeze({ recipe: 'wrap', re: /^git\s+log\b(?=[^\n]*\s(?:-p|--patch)(?:\s|$))/ }),

]);

// GitHub Actions run logs -> mcp-code-mode gh-ci [owner/repo] (deny-only; gh-ci does not accept -- <cmd>).
// Matched on parsed tokens so `--template`/`--jq` values that merely contain log text stay alone,
// and GitHub CLI's inherited `-R`/`--repo`/`--hostname` flags may precede the `run view` subcommand.
const GH_PRE_SUBCOMMAND_VALUE_FLAGS = new Set(['-R', '--repo', '--hostname']);
const GH_VIEW_VALUE_FLAGS = new Set([
  '-R', '--repo', '--hostname', '--template', '-t', '--jq', '-q', '--job', '-j', '--json', '--attempt',
]);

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

export function matchGhRunLogSegment(segment) {
  const tokens = tokenizeCommand(segment);
  if (tokens[0] !== 'gh') return false;
  let i = 1;
  while (i < tokens.length && tokens[i] !== 'run') {
    const tok = tokens[i];
    if (tok.startsWith('--repo=') || tok.startsWith('-R=')) {
      i += 1;
      continue;
    }
    if (GH_PRE_SUBCOMMAND_VALUE_FLAGS.has(tok)) {
      i += 2;
      continue;
    }
    return false;
  }
  if (tokens[i] !== 'run' || tokens[i + 1] !== 'view') return false;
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
export function buildWrapperCommand(recipe, rawCommand, preset = null) {
  const cmd = String(rawCommand ?? '').trim();
  if (preset && recipe === 'wrap') {
    return `mcp-code-mode wrap --preset ${preset} -- ${cmd}`;
  }
  return `mcp-code-mode ${recipe} -- ${cmd}`;
}

export function buildGhCiSuggestion(rawCommand) {
  const repo = extractGhRepo(String(rawCommand ?? '').trim());
  return repo ? `mcp-code-mode gh-ci ${repo}` : 'mcp-code-mode gh-ci';
}

export function classifyNoisyCommand(rawCommand, options = {}) {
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

  const extraRules = Array.isArray(options?.extraRules) ? options.extraRules : [];
  // Plugins that model a command with a match() function own it: they run before the built-in
  // defaults, while plain regex extra rules stay additive fallbacks after them.
  const evalExtraRule = (rule) => {
    if (!rule || typeof rule !== 'object') return null;
    const ruleRecipe = typeof rule.recipe === 'string' ? rule.recipe.trim() : '';
    if (typeof rule.match === 'function') {
      let outcome;
      try {
        outcome = rule.match(firstSegment, { rawCommand: trimmed, canRewrite });
      } catch {
        return null;
      }
      if (!outcome) return null;
      if (typeof outcome === 'string') {
        if (!ruleRecipe || outcome.trim() === '') return null;
        return { recipe: ruleRecipe, suggestedCommand: outcome, canRewrite: false };
      }
      if (typeof outcome === 'object' && typeof outcome.suggestedCommand === 'string' && outcome.suggestedCommand.trim() !== '') {
        const matchedRecipe = typeof outcome.recipe === 'string' && outcome.recipe.trim() !== ''
          ? outcome.recipe.trim()
          : ruleRecipe;
        if (!matchedRecipe) return null;
        return {
          recipe: matchedRecipe,
          suggestedCommand: outcome.suggestedCommand,
          canRewrite: outcome.canRewrite === undefined ? false : Boolean(outcome.canRewrite),
        };
      }
      return null;
    }
    if (!ruleRecipe || !(rule.re instanceof RegExp)) return null;
    if (rule.re.source.length > 1000 || isUnsafeRegexSource(rule.re.source)) return null;
    const testRe = (rule.re.global || rule.re.sticky)
      ? new RegExp(rule.re.source, rule.re.flags.replace(/[gy]/g, ''))
      : rule.re;
    if (!testRe.test(firstSegment)) return null;
    let suggestedCommand;
    try {
      if (typeof rule.suggest === 'function') {
        const suggested = rule.suggest({ rawCommand: trimmed, firstSegment, canRewrite });
        if (typeof suggested !== 'string' || suggested.trim() === '') return null;
        suggestedCommand = suggested;
      } else {
        suggestedCommand = rule.canRewrite === false
          ? `mcp-code-mode ${ruleRecipe}`
          : buildWrapperCommand(ruleRecipe, trimmed);
      }
    } catch {
      return null;
    }
    const ruleCanRewrite = rule.canRewrite === undefined
      ? (typeof rule.suggest === 'function' ? false : canRewrite)
      : Boolean(rule.canRewrite);
    return {
      recipe: ruleRecipe,
      suggestedCommand,
      canRewrite: ruleCanRewrite,
    };
    return null;
  };
  for (const rule of extraRules) {
    if (!rule || typeof rule !== "object" || typeof rule.match !== "function") continue;
    const hit = evalExtraRule(rule);
    if (hit) return hit;
  }
  for (const rule of NOISY_RULES) {
    if (rule.re.test(firstSegment)) {
      return {
        recipe: rule.recipe,
        suggestedCommand: buildWrapperCommand(rule.recipe, trimmed, rule.preset ?? null),
        canRewrite: rule.canRewrite === false ? false : canRewrite,
      };
    }
  }
  for (const rule of extraRules) {
    if (!rule || typeof rule !== "object" || typeof rule.match === "function") continue;
    const hit = evalExtraRule(rule);
    if (hit) return hit;
  }
  return null;
}
