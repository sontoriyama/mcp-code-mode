// Shared CLI flag metadata for argument pre-scanners (plugin loader, pack loader,
// daemon forwarder, and help/positional detection). Imports only node:path so the
// fast --hook-eval path never pulls in the full CLI module graph.
import { basename } from 'node:path';

export const RECIPE_IMPLICIT_COMMANDS = Object.freeze(new Set([
  'npm', 'pnpm', 'yarn', 'bun', 'bunx', 'npx',
  'vitest', 'jest', 'mocha', 'ava', 'playwright', 'pytest', 'python', 'python3', 'uv', 'poetry', 'pip',
  'cargo', 'go', 'dotnet', 'mvn', 'gradle', 'gradlew', 'bazel',
  'tsc', 'vite', 'next', 'nuxt', 'astro', 'nx', 'turbo', 'biome', 'eslint', 'oxlint', 'ruff', 'mypy',
  'fly', 'flyctl', 'wrangler', 'docker', 'docker-compose', 'kubectl', 'helm', 'journalctl', 'kiri',
  'git', 'gh', 'terraform', 'aws', 'gcloud', 'az', 'curl', 'psql', 'mysql', 'sqlite3', 'rg',
  'make', 'just', 'deno',
]));

export const CLI_VALUE_TAKING_FLAGS = Object.freeze(new Set([
  '--agents', '--allow-exec', '--allow-tools', '--args-file', '--audit-actor', '--audit-log',
  '--backup', '--backup-dir', '--body-file', '--cache', '--cache-ttl', '--call-trace-limit',
  '--catalog-limit', '--check-profile', '--code', '-e', '--config', '--daemon-idle-ms',
  '--daemon-socket', '--deny-exec', '--deny-servers', '--deny-tools', '--dir', '--enforce-mode',
  '--estimate-cost', '--execute-plan', '--filter', '--format', '--grep', '--head', '--hook-eval',
  '--host', '--hostname', '--http-lock', '--http-token', '--install-skill', '--keep-direct', '--limit',
  '--manifest', '--max-inflight', '--max-items', '--max-line-chars', '--max-tool-calls',
  '--max-upstream-bytes', '--mcp', '--mcp-config', '--name', '--offset', '--pack', '--path',
  '--plugin-dir', '--plugins', '--policy', '--port', '--preset', '--print-hook', '--profile',
  '-R', '--readonly-tools', '--redact-pattern', '--replay-store', '--repo', '--sandbox',
  '--sandbox-memory-mb', '--sandbox-stack-kb', '--since', '--skill-path', '--skills', '--spill-dir',
  '--subcall-timeout-ms', '--tail', '--target', '--threshold', '--timeout-ms',
  '--upstreams-file', '--verify-audit', '--verify-plan',
]));

export const CLI_OPTIONAL_VALUE_FLAGS = Object.freeze(new Set([
  '--agents-rule', '--list-tools', '--print-profile', '--print-skill',
]));

export function cliOptionConsumesNextValue(token, nextToken) {
  if (CLI_VALUE_TAKING_FLAGS.has(token)) return true;
  if (CLI_OPTIONAL_VALUE_FLAGS.has(token)) {
    return typeof nextToken === 'string' && !nextToken.startsWith('-') && nextToken.trim().length > 0;
  }
  return false;
}

export function isImplicitRecipeBoundary(tokens, index, state) {
  const tok = tokens[index];
  if (typeof tok !== 'string') return false;
  if (!state.recipe) {
    if (!state.seenCommand && !tok.startsWith('-')) {
      state.seenCommand = true;
      if (tok === 'test' || tok === 'build' || tok === 'wrap') {
        state.recipe = tok;
      }
    }
    return false;
  }
  if (tok.startsWith('-')) return false;
  const cmdBase = basename(tok).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
  return RECIPE_IMPLICIT_COMMANDS.has(cmdBase) || (cmdBase === 'node' && state.recipe === 'test');
}
