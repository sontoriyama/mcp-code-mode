#!/usr/bin/env node
// Fast PreToolUse hook evaluator (--hook-eval). Imports only Node builtins + hook-enforce.mjs
// so the module graph of the full CLI (MCP bridge, sandbox, plugins) is never evaluated.
import { writeSync } from 'node:fs';
import { ENFORCE_HOOK_TARGETS, VALID_ENFORCE_MODES, evaluatePreToolUseHook } from './hook-enforce.mjs';
import { collectExtraRules, collectRequestedPluginDirs, loadExternalPlugins } from './plugin-loader.mjs';
import { BUILTIN_PLUGIN_NAMES } from './builtin-plugins.mjs';

const STDIN_CAP_BYTES = 256 * 1024;
const EXIT_USAGE = 2;
const EXIT_ERROR = 1;

class HookEvalUsageError extends Error {}

function usageError(message) {
  return new HookEvalUsageError(message);
}

function parseHookEvalArgs(argv) {
  let target = null;
  let mode = null;
  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--hook-eval') {
      if (i + 1 >= argv.length || String(argv[i + 1]).trim() === '' || argv[i + 1].startsWith('-')) {
        throw usageError(`--hook-eval requires a target (${ENFORCE_HOOK_TARGETS.join(', ')})`);
      }
      target = argv[++i];
    } else if (arg.startsWith('--hook-eval=')) {
      const value = arg.slice('--hook-eval='.length);
      if (value.trim() === '' || value.startsWith('-')) {
        throw usageError(`--hook-eval requires a target (${ENFORCE_HOOK_TARGETS.join(', ')})`);
      }
      target = value;
    } else if (arg === '--enforce-mode') {
      if (i + 1 >= argv.length || String(argv[i + 1]).trim() === '' || argv[i + 1].startsWith('-')) {
        throw usageError(`--enforce-mode requires a mode (${VALID_ENFORCE_MODES.join(', ')})`);
      }
      mode = argv[++i];
    } else if (arg.startsWith('--enforce-mode=')) {
      const value = arg.slice('--enforce-mode='.length);
      if (value.trim() === '' || value.startsWith('-')) {
        throw usageError(`--enforce-mode requires a mode (${VALID_ENFORCE_MODES.join(', ')})`);
      }
      mode = value;
    } else if (arg.startsWith('-')) {
      // Flags that run.mjs rejects when combined with --hook-eval.
      throw usageError('--hook-eval cannot be combined with execution, setup, or server flags');
    } else {
      positional.push(arg);
    }
  }

  if (mode !== null && !VALID_ENFORCE_MODES.includes(mode)) {
    throw usageError(`unknown --enforce-mode: ${mode} (supported: ${VALID_ENFORCE_MODES.join(', ')})`);
  }
  if (positional.length > 0) {
    throw usageError(`--hook-eval takes one target (${ENFORCE_HOOK_TARGETS.join(', ')})`);
  }
  if (!ENFORCE_HOOK_TARGETS.includes(target)) {
    throw usageError(`unknown --hook-eval target: ${target} (supported: ${ENFORCE_HOOK_TARGETS.join(', ')})`);
  }
  return { target, mode: mode ?? 'deny' };
}

async function readStdinCapped(maxBytes = STDIN_CAP_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > maxBytes) {
      // Stop the upstream producer before reporting: the rest of the payload is never read.
      process.stdin.destroy();
      throw new Error(`stdin exceeds limit of ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Synchronous write to fd 1: precedence over `await` so a closed consumer pipe (EPIPE) exits
// with the evaluated code instead of crashing the hook. Backpressure is a no-op for a blocking write.
function writeStdout(text) {
  try {
    writeSync(1, text);
  } catch (e) {
    if (e?.code === 'EPIPE') return;
    throw e;
  }
}

export async function runHookEvalCli(argv = process.argv.slice(2), options = {}) {
  const env = options && options.env ? options.env : process.env;
  let parsed;
  try {
    parsed = parseHookEvalArgs(argv);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[codemode] ${msg}`);
    console.error('[codemode] Run "mcp-code-mode --help" for usage.');
    process.exitCode = EXIT_USAGE;
    return;
  }

  const rawInput = await readStdinCapped();
  let extraRules = [];
  try {
    const externalPlugins = await loadExternalPlugins({
      pluginDirs: collectRequestedPluginDirs(argv, env),
      builtinNames: BUILTIN_PLUGIN_NAMES,
    });
    extraRules = collectExtraRules(externalPlugins);
  } catch (e) {
    // Hooks fail open, but surface the broken optional plugin configuration.
    console.error(`[codemode] external plugin rules unavailable: ${e instanceof Error ? e.message : String(e)}`);
    extraRules = [];
  }
  const evaluated = evaluatePreToolUseHook(parsed.target, rawInput, {
    mode: parsed.mode,
    env,
    extraRules,
  });
  if (evaluated.output !== null) {
    writeStdout(`${JSON.stringify(evaluated.output)}\n`);
  }
  process.exitCode = evaluated.exitCode;
}

if (typeof process.argv[1] === 'string' && /hook-eval-cli\.mjs$/i.test(process.argv[1])) {
  runHookEvalCli().catch((e) => {
    console.error(`[codemode] fatal: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = EXIT_ERROR;
  });
}
