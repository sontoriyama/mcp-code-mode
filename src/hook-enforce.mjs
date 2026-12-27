// Conservative PreToolUse noisy-command classifier, hook config renderer,
// stdin->stdout hook evaluator (--hook-eval), and live hook probe for --doctor.
// Zero external dependencies; Node.js >=20 ESM.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const OWN_RUN_MJS = resolve(fileURLToPath(new URL('./run.mjs', import.meta.url)));

export const VALID_HOOK_TARGETS = Object.freeze(['claude', 'codex', 'gemini']);
export const ENFORCE_HOOK_TARGETS = Object.freeze(['claude', 'codex']);
export const VALID_ENFORCE_MODES = Object.freeze(['deny', 'rewrite']);

const HOOK_ADVISORY_TEXT = 'Advisory: for multi-step reads, fan-outs, pagination, or verbose CLI/MCP outputs (> 8-16 KB), prefer mcp-code-mode (run_code + mapBounded / spill.grep) instead of chaining raw tool calls.';

const COMPOUND_SHELL_RE = /&&|\|\||[;|<>`&]|\$\(|[\r\n]/;

const ALREADY_WRAPPED_RE = /(?:^|[\s/\\])mcp-code-mode(?:\.(?:cmd|ps1|bat|exe))?(?:\s|$)|(?:^|\s)node(?:\.exe)?\s+\S*run\.mjs\s+(?:test|build|wrap|gh-prs|gh-ci|mcp-batch)\b/i;

// Narrow, conservative list of noisy commands known to dump large outputs.
// Ordinary Bash commands (ls, git status, cat, rg, etc.) are intentionally NOT matched.
const NOISY_RULES = Object.freeze([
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

function matchGhRunLogSegment(segment) {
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

function extractGhRepo(segment) {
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

const VERSION_OR_HELP_ONLY_RE = /\s(?:--version|--help|-h)(?:\s|$)/;

const BYPASS_VALUES = new Set(['0', 'off', 'false', 'no']);

export function isEnforceBypassed(env = process.env) {
  const raw = env?.CODEMODE_ENFORCE;
  if (raw === undefined || raw === null) return false;
  return BYPASS_VALUES.has(String(raw).trim().toLowerCase());
}

function findFirstUnquotedCompoundIndex(str) {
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
    const repo = extractGhRepo(firstSegment);
    return {
      recipe: 'gh-ci',
      suggestedCommand: repo ? `mcp-code-mode gh-ci ${repo}` : 'mcp-code-mode gh-ci',
      canRewrite: false,
    };
  }

  for (const rule of NOISY_RULES) {
    if (rule.re.test(firstSegment)) {
      return {
        recipe: rule.recipe,
        suggestedCommand: `mcp-code-mode ${rule.recipe} -- ${trimmed}`,
        canRewrite: rule.canRewrite === false ? false : canRewrite,
      };
    }
  }
  return null;
}

export function renderHookConfig(target, { enforce = false, enforceMode = 'deny' } = {}) {
  if (!VALID_HOOK_TARGETS.includes(target)) {
    throw new Error(`unknown --print-hook target: ${target} (supported: ${VALID_HOOK_TARGETS.join(', ')})`);
  }
  if (enforce) {
    if (!ENFORCE_HOOK_TARGETS.includes(target)) {
      throw new Error(`--enforce is only supported for: ${ENFORCE_HOOK_TARGETS.join(', ')}`);
    }
    if (!VALID_ENFORCE_MODES.includes(enforceMode)) {
      throw new Error(`unknown --enforce-mode: ${enforceMode} (supported: ${VALID_ENFORCE_MODES.join(', ')})`);
    }
    const modeSuffix = enforceMode === 'rewrite' ? ' --enforce-mode rewrite' : '';
    const command = `mcp-code-mode --hook-eval ${target}${modeSuffix}`;
    const payload = {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              {
                type: 'command',
                command,
              },
            ],
          },
        ],
      },
    };
    return `${JSON.stringify(payload, null, 2)}\n`;
  }

  const jsSafeAdvisory = HOOK_ADVISORY_TEXT.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r/g, '\\r').replace(/\n/g, '\\n');
  if (target === 'claude') {
    const payload = {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash|mcp__.*',
            hooks: [
              {
                type: 'command',
                command: `node -e "process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: '${jsSafeAdvisory}' } }))"`,
              },
            ],
          },
        ],
      },
    };
    return `${JSON.stringify(payload, null, 2)}\n`;
  }
  if (target === 'codex') {
    const payload = {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              {
                type: 'command',
                command: `node -e "process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: '${jsSafeAdvisory}' }, systemMessage: '${jsSafeAdvisory}' }))"`,
              },
            ],
          },
        ],
      },
    };
    return `${JSON.stringify(payload, null, 2)}\n`;
  }
  // gemini advisory-only (byte-for-byte identical to v2.20.0)
  const payload = {
    hooks: {
      PreToolUse: [
        {
          matcher: 'run_shell_command|mcp_.*',
          hooks: [
            {
              type: 'command',
              name: 'mcp-code-mode-advisory',
              command: `node -e "process.stdout.write(JSON.stringify({ decision: 'allow', systemMessage: '${jsSafeAdvisory}' }))"`,
            },
          ],
        },
      ],
    },
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

function extractCommandFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const toolInput = payload.tool_input ?? payload.toolInput ?? payload.input;
  if (toolInput && typeof toolInput === 'object' && typeof toolInput.command === 'string') {
    return toolInput.command;
  }
  return null;
}

export function evaluatePreToolUseHook(target, rawInput, { mode = 'deny', env = process.env } = {}) {
  if (!ENFORCE_HOOK_TARGETS.includes(target)) {
    throw new Error(`--hook-eval only supports: ${ENFORCE_HOOK_TARGETS.join(', ')}`);
  }
  if (!VALID_ENFORCE_MODES.includes(mode)) {
    throw new Error(`unknown --enforce-mode: ${mode} (supported: ${VALID_ENFORCE_MODES.join(', ')})`);
  }
  if (isEnforceBypassed(env)) {
    return { exitCode: 0, output: null };
  }

  let payload;
  try {
    payload = typeof rawInput === 'string' ? JSON.parse(rawInput) : rawInput;
  } catch {
    // Fail-open on malformed stdin JSON so unrelated hook invocations are never broken.
    return { exitCode: 0, output: null };
  }

  const command = extractCommandFromPayload(payload);
  const match = classifyNoisyCommand(command);
  if (!match) {
    return { exitCode: 0, output: null };
  }

  const shouldRewrite = mode === 'rewrite' && match.canRewrite;
  const baseContext = 'mcp-code-mode filters noisy output before harness caps (Claude >25k tok/50k chars, Codex ~10k tok) and saves redacted searchable spill. Set CODEMODE_ENFORCE=0 (or off/false/no) to bypass.';

  const rawToolInput = payload.tool_input ?? payload.toolInput ?? payload.input;
  const toolInput = (rawToolInput && typeof rawToolInput === 'object' && !Array.isArray(rawToolInput))
    ? rawToolInput
    : null;

  if (shouldRewrite && toolInput) {
    const updatedInput = { ...toolInput, command: match.suggestedCommand };
    const message = `Rewrote noisy ${match.recipe} command to: ${match.suggestedCommand} (set CODEMODE_ENFORCE=0 to bypass).`;
    const output = {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput,
        additionalContext: `${message} ${baseContext}`,
      },
      ...(target === 'codex' ? { systemMessage: message } : {}),
    };
    return { exitCode: 0, output };
  }

  const reason = `Noisy ${match.recipe} command intercepted by mcp-code-mode enforce. Re-run via: ${match.suggestedCommand} (set CODEMODE_ENFORCE=0 to bypass).`;
  const output = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
      additionalContext: baseContext,
    },
    ...(target === 'codex' ? { systemMessage: reason } : {}),
  };
  return { exitCode: target === 'codex' ? 2 : 0, output };
}

function tokenizeCommand(command) {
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

function matcherAppliesToBash(matcher) {
  if (typeof matcher !== 'string' || !matcher.trim() || matcher.trim() === '*' || matcher.trim() === '.*') {
    return true;
  }
  const trimmed = matcher.trim();
  if (trimmed === 'Bash') return true;
  try {
    return new RegExp(`^(?:${trimmed})$`).test('Bash');
  } catch {
    return false;
  }
}

function isKnownAdvisoryCommand(rawCommand, target) {
  const expected = JSON.parse(renderHookConfig(target)).hooks?.PreToolUse?.[0]?.hooks?.[0]?.command;
  return typeof expected === 'string' && rawCommand.trim() === expected.trim();
}

function canonicalPathEquals(a, b) {
  try {
    const ra = realpathSync(a);
    const rb = realpathSync(b);
    return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
  } catch {
    const ra = resolve(a);
    const rb = resolve(b);
    return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
  }
}

function isNodeBinaryToken(token) {
  const base = basename(String(token ?? '')).toLowerCase();
  return base === 'node' || base === 'node.exe' || base === 'bun' || base === 'bun.exe';
}

function isMcpCodeModeToken(token) {
  const base = basename(String(token ?? '')).toLowerCase();
  return base === 'mcp-code-mode' || base === 'mcp-code-mode.cmd' || base === 'mcp-code-mode.ps1' || base === 'mcp-code-mode.exe';
}

function validateEnforceInvocation(tokens, expectedTarget) {
  if (tokens.length < 3) return null;
  let rest;
  if (isMcpCodeModeToken(tokens[0])) {
    rest = tokens.slice(1);
  } else if (isNodeBinaryToken(tokens[0]) && canonicalPathEquals(tokens[1], OWN_RUN_MJS)) {
    rest = tokens.slice(2);
  } else {
    return null;
  }
  if (rest[0] !== '--hook-eval') return null;
  if (rest[1] !== expectedTarget) return null;
  if (rest.length === 2) return rest;
  if (rest.length === 4 && rest[2] === '--enforce-mode' && VALID_ENFORCE_MODES.includes(rest[3])) {
    return rest;
  }
  if (rest.length === 3 && rest[2].startsWith('--enforce-mode=') && VALID_ENFORCE_MODES.includes(rest[2].slice('--enforce-mode='.length))) {
    return rest;
  }
  return null;
}

function findHookCommandsInFile(filePath) {
  if (!existsSync(filePath)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err), commands: [] };
  }
  const groups = parsed?.hooks?.PreToolUse;
  if (!Array.isArray(groups)) return { error: null, commands: [] };
  const commands = [];
  for (const group of groups) {
    const matcher = typeof group?.matcher === 'string' ? group.matcher : '';
    if (!matcherAppliesToBash(matcher)) continue;
    const entries = Array.isArray(group?.hooks) ? group.hooks : [];
    for (const entry of entries) {
      const cmd = entry?.command;
      if (typeof cmd === 'string' && /mcp-code-mode|--hook-eval/i.test(cmd)) {
        commands.push({ command: cmd, matcher });
      }
    }
  }
  return { error: null, commands };
}

function runLiveHookProbe(target, command, { cwd, env, timeoutMs = 5000 }) {
  // Recognize our exact advisory template statically without ever executing arbitrary `node -e`.
  if (isKnownAdvisoryCommand(command, target)) {
    return { ok: false, advisoryOnly: true, decision: 'allow', exitCode: 0 };
  }

  const tokens = tokenizeCommand(command);
  const safeArgs = validateEnforceInvocation(tokens, target);
  if (!safeArgs) {
    return {
      ok: false,
      untrusted: true,
      error: 'refusing to execute untrusted or unrecognized hook command in --doctor',
    };
  }

  const samplePayload = JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
  });
  const cleanEnv = { ...env };
  delete cleanEnv.CODEMODE_ENFORCE;

  // Never execute the executable named by workspace configuration: pin the probe to this
  // package's own entrypoint under the running runtime. The configured command is used only
  // to validate the invocation shape (--hook-eval <target> [--enforce-mode <mode>]).
  let res;
  try {
    res = spawnSync(process.execPath, [OWN_RUN_MJS, ...safeArgs], {
      input: samplePayload,
      encoding: 'utf8',
      cwd,
      env: cleanEnv,
      timeout: timeoutMs,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (res.error) {
    return { ok: false, error: res.error.message };
  }

  const stdout = String(res.stdout ?? '').trim();
  if (!stdout) {
    return { ok: false, exitCode: res.status ?? null, error: String(res.stderr ?? '').trim() || 'hook produced no output' };
  }
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, exitCode: res.status ?? null, error: 'hook stdout was not valid JSON' };
  }
  const hso = parsed?.hookSpecificOutput;
  const decision = hso?.permissionDecision ?? parsed?.decision ?? null;
  if (decision === 'deny') {
    return { ok: true, decision: 'deny', exitCode: res.status ?? 0 };
  }
  if (decision === 'allow' && typeof hso?.updatedInput?.command === 'string' && hso.updatedInput.command.includes('mcp-code-mode')) {
    return { ok: true, decision: 'rewrite', exitCode: res.status ?? 0 };
  }
  if (hso?.additionalContext || parsed?.systemMessage) {
    return { ok: false, advisoryOnly: true, decision: decision ?? 'allow', exitCode: res.status ?? 0 };
  }
  return { ok: false, exitCode: res.status ?? 0, error: 'hook did not deny or rewrite noisy sample command' };
}

function probeTargetHooks(target, paths, { cwd, env, timeoutMs }) {
  for (const filePath of paths) {
    if (!filePath) continue;
    const found = findHookCommandsInFile(filePath);
    if (!found) continue;
    if (found.error) {
      return {
        target,
        path: filePath,
        status: 'failed',
        liveProbe: { ok: false, error: `invalid JSON: ${found.error}` },
      };
    }
    if (found.commands.length === 0) continue;

    // Prefer enforce hooks if multiple entries exist.
    const enforceEntry = found.commands.find((c) => /--hook-eval/i.test(c.command)) ?? found.commands[0];
    if (isEnforceBypassed(env)) {
      return {
        target,
        path: filePath,
        command: enforceEntry.command,
        status: 'bypassed',
        liveProbe: { ok: false, bypassed: true, decision: 'allow', exitCode: 0 },
      };
    }
    const probe = runLiveHookProbe(target, enforceEntry.command, { cwd, env, timeoutMs });
    if (probe.ok) {
      return {
        target,
        path: filePath,
        command: enforceEntry.command,
        status: 'verified',
        liveProbe: probe,
      };
    }
    if (probe.advisoryOnly) {
      return {
        target,
        path: filePath,
        command: enforceEntry.command,
        status: 'advisory-only',
        liveProbe: probe,
      };
    }
    if (probe.untrusted) {
      return {
        target,
        path: filePath,
        command: enforceEntry.command,
        status: 'untrusted',
        liveProbe: probe,
      };
    }
    return {
      target,
      path: filePath,
      command: enforceEntry.command,
      status: 'failed',
      liveProbe: probe,
    };
  }
  return { target, status: 'not-installed' };
}

export function probeInstalledHooks({
  homeDir = homedir(),
  cwd = process.cwd(),
  env = process.env,
  timeoutMs = 5000,
} = {}) {
  const claudePaths = [
    join(cwd, '.claude', 'settings.local.json'),
    join(cwd, '.claude', 'settings.json'),
    join(homeDir, '.claude', 'settings.local.json'),
    join(homeDir, '.claude', 'settings.json'),
  ];
  const codexHome = typeof env?.CODEX_HOME === 'string' && env.CODEX_HOME.trim() ? env.CODEX_HOME.trim() : null;
  const codexPaths = [
    codexHome ? join(codexHome, 'hooks.json') : null,
    join(cwd, '.codex', 'hooks.json'),
    join(homeDir, '.codex', 'hooks.json'),
  ];

  return {
    claude: probeTargetHooks('claude', claudePaths, { cwd, env, timeoutMs }),
    codex: probeTargetHooks('codex', codexPaths, { cwd, env, timeoutMs }),
  };
}
