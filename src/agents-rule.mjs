// Non-destructive, idempotent AGENTS.md rule installer for harnesses without shell hooks.
// Uses HTML comment markers so existing user content is always preserved verbatim.
// Zero external dependencies.
import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const AGENTS_RULE_START = '<!-- mcp-code-mode:start -->';
export const AGENTS_RULE_END = '<!-- mcp-code-mode:end -->';

export function renderAgentsRuleBlock() {
  return [
    AGENTS_RULE_START,
    '## Shell output rule (mcp-code-mode)',
    '',
    'Never run `npm test`, `node --test`, `pnpm test`, `yarn test`, `bun test`, `pytest`, `cargo test`, `bun check`, `tsc`, `bun run build`, `vite build`, `biome check`/`lint`, `fly logs`, `docker logs`, `kubectl logs`, `git diff`, `git log`, `gh`, or `kubectl` raw in shell. Route them through `mcp-code-mode test -- <cmd>`, `mcp-code-mode build -- <cmd>`, `mcp-code-mode wrap --preset <p> -- <cmd>`, or `run_code` + `spill.grep()`. This rule applies to **any verbose test, build, typecheck, lint, or log command**, even if the exact command is not listed above. Raw shell is allowed only for single-file edits, `mkdir`/`mv` on owned paths, or `--help`/`--version`.',
    AGENTS_RULE_END,
  ].join('\n');
}

function countOccurrences(text, needle) {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = text.indexOf(needle, pos);
    if (idx === -1) return count;
    count += 1;
    pos = idx + needle.length;
  }
}

export function mergeAgentsRuleBlock(existingText, block = renderAgentsRuleBlock()) {
  const eol = typeof existingText === 'string' && existingText.includes('\r\n') ? '\r\n' : '\n';
  const normalizedBlock = String(block).replace(/\r\n/g, '\n').replace(/\n/g, eol);

  if (existingText === null || existingText === undefined) {
    return { ok: true, status: 'created', changed: true, content: `${normalizedBlock}${eol}` };
  }

  const text = String(existingText);
  const startCount = countOccurrences(text, AGENTS_RULE_START);
  const endCount = countOccurrences(text, AGENTS_RULE_END);

  if (startCount === 0 && endCount === 0) {
    // Append only: every byte of the existing file stays a prefix (including whitespace-only
    // files and trailing blank lines). Add just the separator the block needs after that text.
    const separator = text === '' || text.endsWith(`${eol}${eol}`) ? '' : text.endsWith(eol) ? eol : `${eol}${eol}`;
    return {
      ok: true,
      status: 'appended',
      changed: true,
      content: `${text}${separator}${normalizedBlock}${eol}`,
    };
  }

  if (startCount === 1 && endCount === 1) {
    const startIdx = text.indexOf(AGENTS_RULE_START);
    const endIdx = text.indexOf(AGENTS_RULE_END);
    if (startIdx < endIdx) {
      const before = text.slice(0, startIdx);
      const after = text.slice(endIdx + AGENTS_RULE_END.length);
      const next = `${before}${normalizedBlock}${after}`;
      if (next === text) {
        return { ok: true, status: 'up-to-date', changed: false, content: text };
      }
      return { ok: true, status: 'updated', changed: true, content: next };
    }
  }

  return {
    ok: false,
    status: 'malformed-markers',
    changed: false,
    message: `refusing to modify file: unpaired, reversed, or duplicate ${AGENTS_RULE_START} / ${AGENTS_RULE_END} markers`,
  };
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function writeAtomic(filePath, text, mode = 0o644, preserveMode = false) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.mcp-agents-rule.tmp.${process.pid}.${randomBytes(8).toString('hex')}`);
  try {
    writeFileSync(tmpPath, text, { encoding: 'utf8', mode, flag: 'wx' });
    // The requested mode is filtered by the process umask, so an existing file would silently
    // lose permissions (0644 -> 0600 under umask 0077). Apply the saved mode explicitly.
    if (preserveMode) chmodSync(tmpPath, mode);
    renameSync(tmpPath, filePath);
  } catch (e) {
    try { unlinkSync(tmpPath); } catch {}
    throw e;
  }
}

function backupFile(filePath) {
  const backup = `${filePath}.bak-${stamp()}-${randomBytes(3).toString('hex')}`;
  copyFileSync(filePath, backup);
  return backup;
}

export function installAgentsRule({
  filePath = null,
  cwd = process.cwd(),
  dryRun = false,
  block = renderAgentsRuleBlock(),
} = {}) {
  const targetPath = filePath ? resolve(cwd, filePath) : resolve(cwd, 'AGENTS.md');
  let existingText = null;
  let stat = null;
  try {
    stat = lstatSync(targetPath);
  } catch (e) {
    if (e?.code !== 'ENOENT') {
      return {
        ok: false,
        status: 'error',
        path: targetPath,
        written: false,
        message: `could not inspect ${targetPath}: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
  }

  if (stat) {
    if (stat.isSymbolicLink()) {
      return {
        ok: false,
        status: 'error',
        path: targetPath,
        written: false,
        message: `refusing to modify symbolic link at ${targetPath}`,
      };
    }
    if (!stat.isFile()) {
      return {
        ok: false,
        status: 'error',
        path: targetPath,
        written: false,
        message: `destination exists and is not a regular file: ${targetPath}`,
      };
    }
    try {
      existingText = readFileSync(targetPath, 'utf8');
    } catch (e) {
      return {
        ok: false,
        status: 'error',
        path: targetPath,
        written: false,
        message: `could not read ${targetPath}: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
  }

  const merged = mergeAgentsRuleBlock(existingText, block);
  if (!merged.ok) {
    return {
      ok: false,
      status: merged.status,
      path: targetPath,
      written: false,
      message: merged.message,
    };
  }

  if (!merged.changed) {
    return {
      ok: true,
      status: 'up-to-date',
      path: targetPath,
      written: false,
    };
  }

  if (dryRun) {
    const dryStatus = merged.status === 'created'
      ? 'would-create'
      : merged.status === 'appended'
        ? 'would-append'
        : 'would-update';
    return {
      ok: true,
      status: dryStatus,
      path: targetPath,
      written: false,
      dryRun: true,
    };
  }

  let backup = null;
  try {
    if (stat) backup = backupFile(targetPath);
    const mode = stat ? (stat.mode & 0o777) : 0o644;
    writeAtomic(targetPath, merged.content, mode, Boolean(stat));
  } catch (e) {
    return {
      ok: false,
      status: 'error',
      path: targetPath,
      written: false,
      message: `could not write ${targetPath}: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  return {
    ok: true,
    status: merged.status,
    path: targetPath,
    written: true,
    ...(backup ? { backup } : {}),
  };
}

export const GLOBAL_RULE_TARGETS = Object.freeze([
  Object.freeze({
    id: 'claude',
    label: 'Claude Code',
    resolvePath: ({ homeDir }) => join(homeDir, '.claude', 'CLAUDE.md'),
    detectDir: ({ homeDir }) => join(homeDir, '.claude'),
  }),
  Object.freeze({
    id: 'codex',
    label: 'Codex CLI',
    resolvePath: ({ homeDir, env }) => {
      const codexHome = typeof env?.CODEX_HOME === 'string' && env.CODEX_HOME.trim() ? env.CODEX_HOME.trim() : null;
      return join(codexHome || join(homeDir, '.codex'), 'AGENTS.md');
    },
    detectDir: ({ homeDir, env }) => {
      const codexHome = typeof env?.CODEX_HOME === 'string' && env.CODEX_HOME.trim() ? env.CODEX_HOME.trim() : null;
      return codexHome || join(homeDir, '.codex');
    },
  }),
  Object.freeze({
    id: 'gemini',
    label: 'Gemini CLI',
    resolvePath: ({ homeDir }) => join(homeDir, '.gemini', 'GEMINI.md'),
    detect: ({ homeDir }) => existsSync(join(homeDir, '.gemini', 'settings.json')) || existsSync(join(homeDir, '.gemini', 'GEMINI.md')),
  }),
  Object.freeze({
    id: 'antigravity',
    label: 'Antigravity',
    resolvePath: ({ homeDir }) => join(homeDir, '.gemini', 'config', 'rules', 'mcp-code-mode-shell-rule.md'),
    detect: ({ homeDir }) => existsSync(join(homeDir, '.gemini', 'config', 'rules')),
  }),
  Object.freeze({
    id: 'opencode',
    label: 'OpenCode',
    resolvePath: ({ homeDir }) => join(homeDir, '.config', 'opencode', 'AGENTS.md'),
    detect: ({ homeDir }) => existsSync(join(homeDir, '.config', 'opencode')),
  }),
]);

export function installGlobalAgentsRules({
  agents = null,
  homeDir = homedir(),
  env = process.env,
  dryRun = false,
  block = renderAgentsRuleBlock(),
} = {}) {
  const ctx = { homeDir, env };
  let selected;
  let detected = false;

  if (agents === null || agents === undefined) {
    detected = true;
    selected = GLOBAL_RULE_TARGETS.filter((spec) => (spec.detect ? spec.detect(ctx) : existsSync(spec.detectDir(ctx))));
  } else {
    const ids = (Array.isArray(agents) ? agents : String(agents).split(','))
      .map((s) => String(s).trim().toLowerCase())
      .filter(Boolean);
    if (ids.length === 0) {
      return {
        ok: false,
        global: true,
        detected: false,
        dryRun: Boolean(dryRun),
        results: [],
        message: `--agents requires a non-empty list (supported: ${GLOBAL_RULE_TARGETS.map((t) => t.id).join(', ')}, all)`,
      };
    }
    if (ids.length === 1 && ids[0] === 'all') {
      selected = [...GLOBAL_RULE_TARGETS];
    } else {
      const knownIds = new Set(GLOBAL_RULE_TARGETS.map((t) => t.id));
      const unknown = ids.filter((id) => !knownIds.has(id));
      if (unknown.length > 0) {
        return {
          ok: false,
          global: true,
          detected: false,
          dryRun: Boolean(dryRun),
          results: [],
          message: `unknown --agents-rule --global target(s): ${unknown.join(', ')} (supported: ${GLOBAL_RULE_TARGETS.map((t) => t.id).join(', ')}, all)`,
        };
      }
      const wanted = new Set(ids);
      selected = GLOBAL_RULE_TARGETS.filter((t) => wanted.has(t.id));
    }
  }

  const results = selected.map((spec) => {
    const targetPath = spec.resolvePath(ctx);
    const outcome = installAgentsRule({ filePath: targetPath, dryRun, block });
    return { target: spec.id, label: spec.label, ...outcome };
  });

  const ok = results.every((r) => r.ok);
  return {
    ok,
    global: true,
    detected,
    dryRun: Boolean(dryRun),
    ...(results.length === 0 ? { message: 'no supported global harness directory was detected; pass --agents claude,codex,gemini,antigravity,opencode or --agents-rule <path>' } : {}),
    results,
  };
}
