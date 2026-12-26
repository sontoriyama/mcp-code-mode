// Conservative PreToolUse noisy-command classifier, hook config renderer,
// stdin->stdout hook evaluator (--hook-eval), and live hook probe for --doctor.
// Zero external dependencies; Node.js >=20 ESM.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buildSpawnSpec, resolveExecutable } from './core.mjs';

export const VALID_HOOK_TARGETS = Object.freeze(['claude', 'codex', 'gemini']);
export const ENFORCE_HOOK_TARGETS = Object.freeze(['claude', 'codex']);
export const VALID_ENFORCE_MODES = Object.freeze(['deny', 'rewrite']);

const HOOK_ADVISORY_TEXT = 'Advisory: for multi-step reads, fan-outs, pagination, or verbose CLI/MCP outputs (> 8-16 KB), prefer mcp-code-mode (run_code + mapBounded / spill.grep) instead of chaining raw tool calls.';

const COMPOUND_SHELL_RE = /&&|\|\||[;|<>`]|\$\(|[\r\n]/;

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

const VERSION_OR_HELP_ONLY_RE = /\s(?:--version|-v|--help|-h)(?:\s|$)/;

const BYPASS_VALUES = new Set(['0', 'off', 'false', 'no']);

export function isEnforceBypassed(env = process.env) {
  const raw = env?.CODEMODE_ENFORCE;
  if (raw === undefined || raw === null) return false;
  return BYPASS_VALUES.has(String(raw).trim().toLowerCase());
}

export function classifyNoisyCommand(rawCommand) {
  if (typeof rawCommand !== 'string') return null;
  const trimmed = rawCommand.trim();
  if (!trimmed) return null;
  if (ALREADY_WRAPPED_RE.test(trimmed)) return null;

  const canRewrite = !COMPOUND_SHELL_RE.test(trimmed);
  const firstSegment = trimmed.split(COMPOUND_SHELL_RE)[0].trim();
  if (!firstSegment) return null;
  if (VERSION_OR_HELP_ONLY_RE.test(firstSegment)) return null;

  for (const rule of NOISY_RULES) {
    if (rule.re.test(firstSegment)) {
      return {
        recipe: rule.recipe,
        suggestedCommand: `mcp-code-mode ${rule.recipe} -- ${trimmed}`,
        canRewrite,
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
  const baseContext = 'mcp-code-mode filters noisy output before harness caps (Claude >25k tok/50k chars, Codex ~10k tok) and saves redacted searchable spill. Set CODEMODE_ENFORCE=0 to bypass.';

  if (shouldRewrite) {
    const toolInput = payload.tool_input ?? payload.toolInput ?? payload.input ?? {};
    const updatedInput = { ...toolInput, command: match.suggestedCommand };
    const message = `Rewrote noisy ${match.recipe} command to: ${match.suggestedCommand}`;
    const output = {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput,
        additionalContext: `${message}. ${baseContext}`,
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
    const entries = Array.isArray(group?.hooks) ? group.hooks : [];
    for (const entry of entries) {
      const cmd = entry?.command;
      if (typeof cmd === 'string' && /mcp-code-mode|--hook-eval/i.test(cmd)) {
        commands.push({ command: cmd, matcher: typeof group?.matcher === 'string' ? group.matcher : '' });
      }
    }
  }
  return { error: null, commands };
}

function runLiveHookProbe(command, { cwd, env, timeoutMs = 5000 }) {
  const tokens = tokenizeCommand(command);
  if (tokens.length === 0) {
    return { ok: false, error: 'empty hook command' };
  }
  const samplePayload = JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
  });
  const cleanEnv = { ...env };
  delete cleanEnv.CODEMODE_ENFORCE;

  const [rawBin, ...rawArgs] = tokens;
  const resolved = resolveExecutable(rawBin, { env: cleanEnv, cwd, platform: process.platform });
  const spec = buildSpawnSpec(rawBin, rawArgs, cleanEnv, cwd, process.platform, resolved);
  const bin = spec.cmd;
  const args = spec.args;

  let res;
  try {
    res = spawnSync(bin, args, {
      input: samplePayload,
      encoding: 'utf8',
      cwd,
      env: cleanEnv,
      timeout: timeoutMs,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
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
    const probe = runLiveHookProbe(enforceEntry.command, { cwd, env, timeoutMs });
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
