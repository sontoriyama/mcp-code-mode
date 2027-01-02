// Local environment diagnostics (--doctor) and explicit skill installation (--install-skill).
// Zero external dependencies, strictly local (never spawns MCP upstreams); cold Node start is not sub-50 ms.
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMcpConfig } from './mcp-client.mjs';
import { DEFAULT_CATALOG_TIMEOUT_MS, parseCatalogTimeoutMs } from './mcp-server.mjs';
import { describeMcpEntry, KNOWN_MCP_TARGETS } from './setup.mjs';
import { probeInstalledHooks } from './hook-enforce.mjs';
import { probeHarnessGuards } from './pi-extension.mjs';
import { probeQuickJSSandbox } from './sandbox/index.mjs';
import { normalizeSkillTarget } from './skills-source.mjs';
import { resolveOutDirConfig, safeRealpath } from './spill.mjs';
import { isTelemetryDisabled, readLocalSavingsSummary } from './telemetry.mjs';

export const VALID_SKILLS_POLICIES = Object.freeze(['strict', 'error', 'warn', 'off']);

export const SKILL_FILES = Object.freeze(Object.assign(Object.create(null), {
  default: new URL('../SKILL.md', import.meta.url),
  pig: new URL('../skills/pig/SKILL.md', import.meta.url),
  commandcode: new URL('../skills/commandcode/SKILL.md', import.meta.url),
  antigravity: new URL('../skills/antigravity/SKILL.md', import.meta.url),
  muse: new URL('../SKILL.md', import.meta.url),
}));

// Known harness install locations relative to os.homedir().
export const KNOWN_SKILL_LOCATIONS = Object.freeze([
  Object.freeze({ target: 'commandcode', relPath: join('.commandcode', 'skills', 'mcp-code-mode', 'SKILL.md'), detectDirs: Object.freeze(['.commandcode']) }),
  Object.freeze({ target: 'antigravity', relPath: join('.gemini', 'skills', 'mcp-code-mode', 'SKILL.md'), detectDirs: Object.freeze(['.gemini']) }),
  Object.freeze({ target: 'pig', relPath: join('.pig', 'agent', 'skills', 'mcp-code-mode', 'SKILL.md'), detectDirs: Object.freeze(['.pig']) }),
  Object.freeze({ target: 'muse', relPath: join('workspace', 'custom-skills', 'mcp-code-mode', 'SKILL.md'), detectDirs: Object.freeze([join('workspace', 'custom-skills')]), requireDetected: true }),
]);

const KNOWN_LOCATION_BY_TARGET = Object.freeze(
  Object.fromEntries(KNOWN_SKILL_LOCATIONS.map((entry) => [entry.target, entry.relPath])),
);
const KNOWN_ENTRY_BY_TARGET = Object.freeze(
  Object.fromEntries(KNOWN_SKILL_LOCATIONS.map((entry) => [entry.target, entry])),
);

export function normalizeSkillContent(text) {
  return String(text).replace(/\r\n/g, '\n').trimEnd();
}

export function sha256Skill(text) {
  return createHash('sha256').update(normalizeSkillContent(text), 'utf8').digest('hex');
}

export function parseSkillVersion(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n');
  if (/^---\n---(?:\n|$)/.test(normalized)) return null;
  const fmMatch = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (!fmMatch) return null;
  const frontmatter = fmMatch[1];
  const match = /^\s*(?:skill_version|skillVersion)\s*:\s*["']?([^"'\r\n#]+?)["']?\s*(?:#.*)?$/im.exec(frontmatter);
  return match ? match[1].trim() || null : null;
}

export function redactUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const hasAuth = Boolean(u.username || u.password);
    u.username = '';
    u.password = '';
    const keys = [...u.searchParams.keys()];
    if (keys.length > 0) {
      const redactedParams = keys.map((k) => `${encodeURIComponent(k)}=[REDACTED]`).join('&');
      return `${u.origin}${u.pathname}?${redactedParams}${hasAuth ? ' (auth redacted)' : ''}`;
    }
    return `${u.origin}${u.pathname}${hasAuth ? ' (auth redacted)' : ''}`;
  } catch {
    return '[invalid-url]';
  }
}

export function getEntrypointInfo() {
  const script = resolve(fileURLToPath(new URL('./run.mjs', import.meta.url)));
  const directCommand = `${quoteFixPath(process.execPath)} ${quoteFixPath(script)}`;
  return {
    node: process.execPath,
    script,
    directCommand,
    ...(process.platform === 'win32' ? { powershellCommand: `& ${directCommand}` } : {}),
  };
}

export const SKILLS_UNAVAILABLE_MESSAGE = 'skills are only available in the npm package; install with npm i -g @sontoriyama/mcp-code-mode';

export function skillsBundled() {
  return existsSync(SKILL_FILES.default);
}

export function renderSkill(target = 'default') {
  const resolved = normalizeSkillTarget(target);
  if (!Object.hasOwn(SKILL_FILES, resolved)) {
    throw new Error(`unknown skill target: ${target} (supported: ${Object.keys(SKILL_FILES).join(', ')}, generic)`);
  }
  if (!skillsBundled()) throw new Error(SKILLS_UNAVAILABLE_MESSAGE);
  return readFileSync(SKILL_FILES[resolved], 'utf8');
}

function safeLstat(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
}

function quoteFixPath(filePath) {
  const str = String(filePath);
  if (process.platform === 'win32') {
    return `"${str.replace(/"/g, '\\"')}"`;
  }
  return `"${str.replace(/(["$`\\])/g, '\\$1')}"`;
}

function getEnvVarCaseInsensitive(env, key) {
  if (!env || typeof env !== 'object') return undefined;
  if (process.platform !== 'win32') return env[key];
  const upper = key.toUpperCase();
  const entries = Object.entries(env);
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i][0].toUpperCase() === upper) return entries[i][1];
  }
  return undefined;
}

function nearestExistingEntry(targetPath) {
  let current = resolve(targetPath);
  for (;;) {
    const st = safeLstat(current);
    if (st) return { path: current, lstat: st };
    const parent = dirname(current);
    if (parent === current) return { path: current, lstat: null };
    current = parent;
  }
}

function checkOutDirWritable(outConfig) {
  const outPath = resolve(outConfig.outDir);
  let exists = false;
  try {
    const directLstat = safeLstat(outPath);
    exists = Boolean(directLstat);
    if (directLstat) {
      if (directLstat.isSymbolicLink()) {
        // Broken symlink always fails mkdir/writes; managed default dir on POSIX also rejects symlinks in spill.mjs.
        let targetStat = null;
        try { targetStat = statSync(outPath); } catch {}
        if (!targetStat || (process.platform !== 'win32' && outConfig.isManagedDefault)) {
          return {
            path: outPath,
            exists: true,
            writable: false,
            ok: false,
            error: !targetStat
              ? `broken symbolic link: ${outPath}`
              : `managed spill directory must not be a symbolic link: ${outPath}`,
          };
        }
        if (!targetStat.isDirectory()) {
          return { path: outPath, exists: true, writable: false, ok: false, error: `not a directory: ${outPath}` };
        }
        accessSync(outPath, fsConstants.W_OK);
        return { path: outPath, exists: true, writable: true, ok: true };
      }
      if (!directLstat.isDirectory()) {
        return { path: outPath, exists: true, writable: false, ok: false, error: `not a directory: ${outPath}` };
      }
      accessSync(outPath, fsConstants.W_OK);
      return { path: outPath, exists: true, writable: true, ok: true };
    }

    const nearest = nearestExistingEntry(outPath);
    if (!nearest.lstat) {
      return { path: outPath, exists: false, writable: false, ok: false, error: `no existing ancestor directory for: ${outPath}` };
    }
    if (nearest.lstat.isSymbolicLink()) {
      let targetStat = null;
      try { targetStat = statSync(nearest.path); } catch {}
      if (!targetStat || !targetStat.isDirectory()) {
        return { path: outPath, exists: false, writable: false, ok: false, error: `broken or non-directory symbolic link ancestor: ${nearest.path}` };
      }
    } else if (!nearest.lstat.isDirectory()) {
      return { path: outPath, exists: false, writable: false, ok: false, error: `not a directory: ${nearest.path}` };
    }
    accessSync(nearest.path, fsConstants.W_OK);
    return { path: outPath, exists, writable: true, ok: true };
  } catch (e) {
    return {
      path: outPath,
      exists,
      writable: false,
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

function resolveExecutable(command, env = process.env, cwd = undefined) {
  if (typeof command !== 'string' || command.trim().length === 0) return null;
  const isWin = process.platform === 'win32';
  const rawPathext = isWin ? (getEnvVarCaseInsensitive(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD') : '';
  const pathext = isWin
    ? String(rawPathext).split(';').map((e) => e.trim().toLowerCase()).filter(Boolean)
    : [''];

  const checkFile = (candidate) => {
    try {
      const st = statSync(candidate);
      if (!st.isFile()) return false;
      if (!isWin) accessSync(candidate, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  const hasKnownPathext = (name) => isWin && pathext.includes(extname(name).toLowerCase());

  if (isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    const base = cwd ? resolve(cwd, command) : resolve(command);
    if (checkFile(base)) return base;
    if (isWin && !hasKnownPathext(base)) {
      for (const ext of pathext) {
        if (checkFile(`${base}${ext}`)) return `${base}${ext}`;
      }
    }
    return null;
  }

  const pathVar = getEnvVarCaseInsensitive(env, 'PATH') ?? '';
  const dirs = String(pathVar)
    .split(delimiter)
    .map((d) => (isWin ? d.trim().replace(/^"+|"+$/g, '') : d))
    .filter(Boolean);
  const alreadyHasExt = hasKnownPathext(command);
  for (const dir of dirs) {
    const literal = join(dir, command);
    if (checkFile(literal)) return literal;
    if (isWin && !alreadyHasExt) {
      for (const ext of pathext) {
        const candidate = join(dir, `${command}${ext}`);
        if (checkFile(candidate)) return candidate;
      }
    }
  }
  return null;
}

function checkSkillFile({ target, filePath, explicit, inferTarget = false }) {
  const expectedContent = renderSkill(target);
  const expectedSha256 = sha256Skill(expectedContent);
  const expectedSkillVersion = parseSkillVersion(expectedContent);
  const fixFlag = explicit ? ` --skill-path ${quoteFixPath(filePath)}` : '';
  let lstat;
  try {
    lstat = safeLstat(filePath);
  } catch (e) {
    return {
      target,
      path: filePath,
      status: 'unreadable',
      ...(explicit ? { explicit: true } : {}),
      expectedSha256,
      ...(expectedSkillVersion ? { expectedSkillVersion } : {}),
      error: e instanceof Error ? e.message : String(e),
    };
  }
  if (!lstat) {
    return {
      target,
      path: filePath,
      status: 'missing',
      ...(explicit ? { explicit: true } : {}),
      expectedSha256,
      ...(expectedSkillVersion ? { expectedSkillVersion } : {}),
      ...(explicit ? { fix: `mcp-code-mode --install-skill ${target}${fixFlag}` } : {}),
    };
  }
  const isSymlink = lstat.isSymbolicLink();
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (e) {
    return {
      target,
      path: filePath,
      status: 'unreadable',
      ...(explicit ? { explicit: true } : {}),
      ...(isSymlink ? { isSymlink: true } : {}),
      expectedSha256,
      ...(expectedSkillVersion ? { expectedSkillVersion } : {}),
      error: e instanceof Error ? e.message : String(e),
    };
  }
  const actualSha256 = sha256Skill(raw);
  const actualSkillVersion = parseSkillVersion(raw);
  if (actualSha256 === expectedSha256) {
    return {
      target,
      path: filePath,
      status: 'ok',
      ...(explicit ? { explicit: true } : {}),
      ...(isSymlink ? { isSymlink: true } : {}),
      ...(actualSkillVersion ? { skillVersion: actualSkillVersion } : {}),
      sha256: actualSha256,
    };
  }
  if (inferTarget) {
    for (const candidateTarget of Object.keys(SKILL_FILES)) {
      if (candidateTarget === target) continue;
      if (sha256Skill(renderSkill(candidateTarget)) === actualSha256) {
        return {
          target: candidateTarget,
          path: filePath,
          status: 'ok',
          ...(explicit ? { explicit: true } : {}),
          ...(isSymlink ? { isSymlink: true } : {}),
          ...(actualSkillVersion ? { skillVersion: actualSkillVersion } : {}),
          sha256: actualSha256,
        };
      }
    }
  }
  if (expectedSkillVersion && actualSkillVersion && actualSkillVersion === expectedSkillVersion) {
    return {
      target,
      path: filePath,
      status: 'drift',
      ...(explicit ? { explicit: true } : {}),
      ...(isSymlink ? { isSymlink: true } : {}),
      skillVersion: actualSkillVersion,
      contentDrift: true,
      actualSha256,
      expectedSha256,
      ...(isSymlink ? {} : { fix: `mcp-code-mode --install-skill ${target}${fixFlag} --force` }),
    };
  }
  return {
    target,
    path: filePath,
    status: 'outdated',
    ...(explicit ? { explicit: true } : {}),
    ...(isSymlink ? { isSymlink: true } : {}),
    ...(actualSkillVersion ? { skillVersion: actualSkillVersion } : {}),
    ...(expectedSkillVersion ? { expectedSkillVersion } : {}),
    actualSha256,
    expectedSha256,
    ...(isSymlink ? {} : { fix: `mcp-code-mode --install-skill ${target}${fixFlag} --force` }),
  };
}

// Harnesses that support shell hooks but are outside the PreToolUse family. Read-only probe: it
// never writes or "fixes" their config, so a missing hook degrades to a documented note instead.
const SHELL_HOOK_HARNESSES = Object.freeze([
  Object.freeze({ id: 'cursor', file: Object.freeze(['.cursor', 'hooks.json']), key: 'beforeShellExecution' }),
]);

function probeShellHookGuards({ homeDir = homedir() } = {}) {
  const out = {};
  for (const h of SHELL_HOOK_HARNESSES) {
    if (!existsSync(join(homeDir, h.file[0]))) {
      out[h.id] = null;
      continue;
    }
    const filePath = join(homeDir, ...h.file);
    if (!existsSync(filePath)) {
      out[h.id] = { status: 'missing', path: filePath };
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    } catch {
      out[h.id] = { status: 'unreadable', path: filePath };
      continue;
    }
    const entry = parsed?.hooks?.[h.key] ?? parsed?.[h.key] ?? null;
    const serialized = JSON.stringify(entry);
    const configured = serialized.includes('mcp-code-mode') || serialized.includes('--hook-eval');
    out[h.id] = { status: configured ? 'verified' : 'missing', path: filePath };
  }
  return out;
}

export function runDoctor({
  version,
  outDir = resolveOutDirConfig(),
  mcpConfigPath = null,
  skillPath = null,
  skillTarget = null,
  skillsPolicy = skillPath ? 'error' : 'warn',
  homeDir = homedir(),
  cwd = process.cwd(),
  env = process.env,
  telemetryDisabled = isTelemetryDisabled(env),
  nowMs = undefined,
} = {}) {
  if (!VALID_SKILLS_POLICIES.includes(skillsPolicy)) {
    throw new Error(`invalid --skills policy: ${skillsPolicy} (supported: ${VALID_SKILLS_POLICIES.join(', ')})`);
  }
  const major = Number(process.versions.node.split('.')[0]);
  const nodeCheck = {
    version: process.version,
    major,
    ok: Number.isInteger(major) && major >= 20,
  };

  const rawCatalogTimeout = env.CODEMODE_CATALOG_TIMEOUT_MS;
  const hasCatalogTimeoutEnv = rawCatalogTimeout !== undefined && rawCatalogTimeout !== null && String(rawCatalogTimeout).trim() !== '';
  const effectiveCatalogTimeout = parseCatalogTimeoutMs(rawCatalogTimeout);
  const parsedRawTimeout = hasCatalogTimeoutEnv ? Number(rawCatalogTimeout) : null;
  const invalidCatalogTimeoutEnv = hasCatalogTimeoutEnv
    && !(Number.isInteger(parsedRawTimeout) && parsedRawTimeout >= 1 && parsedRawTimeout <= 600000);
  const catalogTimeoutMs = {
    value: effectiveCatalogTimeout,
    default: DEFAULT_CATALOG_TIMEOUT_MS,
    source: !hasCatalogTimeoutEnv ? 'default' : invalidCatalogTimeoutEnv ? 'default-fallback' : 'env',
    ...(invalidCatalogTimeoutEnv ? { rawValue: String(rawCatalogTimeout), warning: 'invalid CODEMODE_CATALOG_TIMEOUT_MS; fell back to default' } : {}),
  };

  const outDirCheck = checkOutDirWritable(outDir);

  let mcpConfigCheck;
  if (mcpConfigPath) {
    const resolvedConfig = resolve(mcpConfigPath);
    try {
      const skipped = [];
      const servers = loadMcpConfig(resolvedConfig, {
        onSkip: (entry) => skipped.push(entry),
      });
      const serverChecks = Object.entries(servers).map(([alias, cfg]) => {
        if (cfg.url) {
          return {
            alias,
            transport: cfg.transport || 'http',
            url: redactUrl(cfg.url),
            // `found` means "valid URL config"; --doctor never probes the network.
            found: true,
            reachable: 'unchecked',
          };
        }
        const mergedEnv = cfg.inheritEnv === false ? (cfg.env ?? {}) : { ...env, ...(cfg.env ?? {}) };
        const foundPath = resolveExecutable(cfg.command, mergedEnv, cfg.cwd);
        return {
          alias,
          transport: 'stdio',
          command: cfg.command,
          found: Boolean(foundPath),
          ...(foundPath ? { resolvedPath: foundPath } : { error: `command not found in PATH: ${cfg.command}` }),
        };
      });
      const allSkipped = serverChecks.length === 0 && skipped.length > 0;
      mcpConfigCheck = {
        path: resolvedConfig,
        ok: !allSkipped && serverChecks.every((s) => s.found),
        servers: serverChecks,
        ...(skipped.length > 0 ? { skipped } : {}),
        ...(allSkipped
          ? { hint: 'all MCP server entries were skipped (missing command/url/serverUrl/httpUrl)' }
          : {}),
      };
    } catch (e) {
      mcpConfigCheck = {
        path: resolvedConfig,
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      };
    }
  }

  const normalizeKey = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  const resolvedExplicitPath = skillPath ? resolve(skillPath) : null;
  const explicitKey = resolvedExplicitPath ? normalizeKey(resolvedExplicitPath) : null;
  const hasExplicitSkill = Boolean(resolvedExplicitPath);

  let skills = [];
  let skillsOk = true;
  const skillsUnavailable = !skillsBundled();
  if (skillsPolicy !== 'off' && !skillsUnavailable) {
    let matchedKnown = false;
    const rawSkills = KNOWN_SKILL_LOCATIONS.map((entry) => {
      const { target, relPath } = entry;
      const fullPath = resolve(join(homeDir, relPath));
      const isExplicitMatch = explicitKey !== null && normalizeKey(fullPath) === explicitKey;
      if (isExplicitMatch) matchedKnown = true;
      const checked = checkSkillFile({
        target: isExplicitMatch && skillTarget && Object.hasOwn(SKILL_FILES, skillTarget) ? skillTarget : target,
        filePath: fullPath,
        explicit: isExplicitMatch,
      });
      if (checked.status === 'missing' && !isExplicitMatch && entry.requireDetected && !isSkillHarnessDetected(entry, homeDir)) {
        return { ...checked, status: 'not-detected' };
      }
      return checked;
    });

    if (resolvedExplicitPath && !matchedKnown) {
      const hasExplicitTarget = Boolean(skillTarget && Object.hasOwn(SKILL_FILES, skillTarget));
      const target = hasExplicitTarget ? skillTarget : 'default';
      rawSkills.push(checkSkillFile({
        target,
        filePath: resolvedExplicitPath,
        explicit: true,
        inferTarget: !hasExplicitTarget,
      }));
    }

    skills = rawSkills.map((entry) => {
      const isFailingStatus = entry.status !== 'ok'
        && !((entry.status === 'missing' || entry.status === 'not-detected') && !entry.explicit)
        && !(entry.status === 'drift' && skillsPolicy !== 'strict');
      const inBlockingScope = (skillsPolicy === 'error' || skillsPolicy === 'strict')
        && (!hasExplicitSkill || Boolean(entry.explicit));
      const blocking = Boolean(isFailingStatus && inBlockingScope);
      const hint = blocking && !hasExplicitSkill && !entry.explicit
        ? entry.status === 'drift'
          ? 'pass --skills error (or warn) to allow same-version drift, or --skill-path <path> to check one'
          : (entry.status === 'outdated' || entry.status === 'unreadable')
            ? 'pass --skills warn to ignore other harnesses, or --skill-path <path> to check one'
            : undefined
        : entry.status === 'drift' && !blocking
          ? 'same-version content drift (non-blocking); pass --skills strict for byte-for-byte CI enforcement'
          : undefined;
      return {
        ...entry,
        blocking,
        ...(hint ? { hint } : {}),
      };
    });

    skillsOk = skills.every((s) => !s.blocking);
  }

  const ok = Boolean(
    nodeCheck.ok
    && outDirCheck.ok
    && (mcpConfigCheck ? mcpConfigCheck.ok : true)
    && skillsOk,
  );

  // Advisory only: whether each known agent can reach this server. A missing entry never fails
  // --doctor by itself, and this probe writes nothing. Repeated commandWarning strings (e.g. npm's
  // .cmd wrapper on Windows) are hoisted once into `mcpWarnings` so --doctor stays compact.
  const warningIds = new Map();
  const mcpWarnings = {};
  const mcpEntries = KNOWN_MCP_TARGETS.map(({ id }) => {
    try {
      const described = describeMcpEntry({ targetId: id, homeDir });
      if (!described.commandWarning) return described;
      let ref = warningIds.get(described.commandWarning);
      if (!ref) {
        ref = `w${warningIds.size + 1}`;
        warningIds.set(described.commandWarning, ref);
        mcpWarnings[ref] = described.commandWarning;
      }
      const { commandWarning: _dropped, ...rest } = described;
      return { ...rest, commandWarningRef: ref };
    } catch (e) {
      return { id, status: 'error', message: e instanceof Error ? e.message : String(e) };
    }
  });

  const sandbox = probeQuickJSSandbox();
  const hooks = probeInstalledHooks({ homeDir, cwd, env });
  const guards = probeHarnessGuards({ homeDir });
  const shellHooks = probeShellHookGuards({ homeDir, env });
  const globalMismatch = detectGlobalVersionMismatch(version, env);
  const pathShadowing = detectPathShadowing(version, env);
  const savings = readLocalSavingsSummary({
    outDir,
    cwd,
    env,
    disabled: Boolean(telemetryDisabled),
    ...(nowMs !== undefined ? { nowMs } : {}),
  });

  const warnings = [];
  if (sandbox?.quickjs?.status !== 'available') {
    warnings.push({
      code: 'QUICKJS_NOT_INSTALLED',
      message: 'Optional QuickJS-WASM sandbox peers are not installed (--sandbox quickjs will fail closed)',
      ...(sandbox?.quickjs?.install ? { fix: sandbox.quickjs.install } : {}),
    });
  }
  for (const s of skills) {
    if (s.status === 'drift' || s.status === 'outdated' || s.status === 'unreadable') {
      warnings.push({
        code: s.status === 'drift' ? 'SKILL_DRIFT' : s.status === 'outdated' ? 'SKILL_OUTDATED' : 'SKILL_UNREADABLE',
        target: s.target,
        message: `Skill "${s.target}" status is ${s.status}`,
        ...(s.fix ? { fix: s.fix } : {}),
      });
    }
  }
  if (globalMismatch) {
    warnings.push({
      code: 'GLOBAL_VERSION_MISMATCH',
      message: `Global mcp-code-mode on PATH is v${globalMismatch.version} (${globalMismatch.path}), while this runner is v${version}`,
      fix: 'npm install -g @sontoriyama/mcp-code-mode',
    });
  }
  if (pathShadowing?.shadowed) {
    const activeLabel = pathShadowing.active?.path
      ? `${pathShadowing.active.path}${pathShadowing.active.version ? ` (v${pathShadowing.active.version})` : ''}`
      : 'unknown';
    const message = pathShadowing.entries.length > 1
      ? `Multiple mcp-code-mode executables found on PATH (${pathShadowing.entries.length}); active binary is ${activeLabel}`
      : `PATH mcp-code-mode binary ${activeLabel} differs from running v${version} (${pathShadowing.runningFrom})`;
    warnings.push({
      code: 'PATH_SHADOWING',
      message,
      ...(pathShadowing.hint ? { fix: pathShadowing.hint } : {}),
    });
  }
  for (const hook of Object.values(hooks)) {
    if (hook.status === 'failed') {
      warnings.push({
        code: 'HOOK_LIVE_PROBE_FAILED',
        target: hook.target,
        message: `PreToolUse hook live probe failed for "${hook.target}": ${hook.liveProbe?.error ?? 'unknown error'}`,
      });
    } else if (hook.status === 'untrusted') {
      warnings.push({
        code: 'HOOK_UNTRUSTED_COMMAND',
        target: hook.target,
        message: `Skipped live probe for unrecognized PreToolUse hook command in "${hook.target}"`,
      });
    } else if (hook.status === 'bypassed') {
      warnings.push({
        code: 'HOOK_ENFORCE_BYPASSED',
        target: hook.target,
        message: `Enforcement is bypassed for "${hook.target}" (CODEMODE_ENFORCE disables the hook)`,
      });
    }
  }
  for (const [target, guard] of Object.entries(guards)) {
    if (guard === null) continue;
    if (guard.status === 'not-installed') {
      warnings.push({
        code: 'GUARD_NOT_INSTALLED',
        target,
        message: `No recipe guard extension installed for "${target}": noisy test/build commands are not rewritten`,
        fix: `mcp-code-mode --setup --guards-only --agents ${target}`,
      });
    } else if (guard.status === 'advisory-only') {
      warnings.push({
        code: 'GUARD_ADVISORY_ONLY',
        target,
        message: `The recipe guard for "${target}" is installed in advisory mode (it neither rewrites nor blocks)`,
        fix: `mcp-code-mode --setup --guards-only --agents ${target} --force`,
      });
    } else if (guard.status === 'modified') {
      warnings.push({
        code: 'GUARD_MODIFIED',
        target,
        message: `The recipe guard for "${target}" does not match its generated source/integrity hash`,
        fix: `mcp-code-mode --setup --guards-only --agents ${target} --force`,
      });
    } else if (guard.status === 'outdated') {
      warnings.push({
        code: 'GUARD_OUTDATED',
        target,
        message: `The recipe guard for "${target}" is from an older package version (rules changed)`,
        fix: `mcp-code-mode --setup --guards-only --agents ${target} --force`,
      });
    } else if (guard.status === 'unreadable') {
      warnings.push({
        code: 'GUARD_UNREADABLE',
        target,
        message: `The recipe guard for "${target}" could not be read: ${guard.message ?? 'unknown error'}`,
        fix: `mcp-code-mode --setup --guards-only --agents ${target} --force`,
      });
    }
  }
  for (const [harness, probe] of Object.entries(shellHooks)) {
    if (probe === null) continue;
    if (probe.status === 'missing') {
      warnings.push({
        code: 'SHELL_HOOK_NOT_INSTALLED',
        target: harness,
        message: `${harness} supports shell hooks but no mcp-code-mode guard hook is configured (${probe.path})`,
        fix: `add a beforeShellExecution hook that runs the recipe guard in ${probe.path}`,
      });
    }
  }
  if (warningIds.size > 0) {
    warnings.push({
      code: 'MCP_WRAPPER_WARNING',
      message: 'One or more agent MCP configs invoke a batch wrapper; see mcpWarnings and mcpEntries',
    });
  }
  const entriesWithoutUpstreams = [...new Set(mcpEntries.filter((e) => e.noUpstreams === true && typeof e.id === 'string' && e.id.length > 0).map((e) => e.id))];
  if (entriesWithoutUpstreams.length > 0) {
    const ids = entriesWithoutUpstreams.join(', ');
    const single = entriesWithoutUpstreams.length === 1;
    warnings.push({
      code: 'AGENT_NO_UPSTREAMS',
      ...(single ? { target: entriesWithoutUpstreams[0] } : {}),
      message: `${single ? '1 agent entry runs' : `${entriesWithoutUpstreams.length} agent entries run`} mcp-code-mode --serve-mcp without --mcp-config/--mcp/--plugins/--manifest (${ids}): run_code exposes an empty tools.* — add --mcp-config <file> to those entries`,
      fix: `add --mcp-config <file> to the mcp-code-mode args in: ${ids}`,
    });
  }
  const entriesWithDuplicates = mcpEntries.filter((e) => Array.isArray(e.duplicateEntries) && e.duplicateEntries.length > 0 && typeof e.id === 'string' && e.id.length > 0);
  if (entriesWithDuplicates.length > 0) {
    const ids = [...new Set(entriesWithDuplicates.map((e) => e.id))];
    const details = entriesWithDuplicates.map((e) => `${e.id} (${e.duplicateEntries.join(', ')})`).join('; ');
    const single = ids.length === 1;
    warnings.push({
      code: 'AGENT_DUPLICATE_MCP_ENTRY',
      ...(single ? { target: ids[0] } : {}),
      message: `${single ? '1 agent config has' : `${ids.length} agent configs have`} duplicate/alternate mcp-code-mode server key(s): ${details}`,
      // --force rewrites the canonical entry with only the arguments passed on the command line,
      // dropping working flags such as --plugins/--policy: tell the user to keep them.
      fix: `remove the duplicate/alternate server key(s) from the config (${details}), or re-run \`mcp-code-mode --setup --agents ${ids.join(',')}\` with the canonical entry's own flags (--plugins, --policy, --mcp-config, ...) and --force: --force replaces the entry with only the arguments given on the command line`,
    });
  }

  return {
    ok,
    version,
    ...(warnings.length > 0 ? { warnings } : {}),
    node: nodeCheck,
    entrypoint: getEntrypointInfo(),
    sandbox,
    hooks,
    guards,
    shellHooks,
    catalogTimeoutMs,
    outDir: outDirCheck,
    savings,
    ...(mcpConfigCheck ? { mcpConfig: mcpConfigCheck } : {}),
    pathShadowing,
    skillsPolicy,
    skills,
    ...(warningIds.size > 0 ? { mcpWarnings } : {}),
    mcpEntries,
    ...(skillsUnavailable ? { skillsNote: SKILLS_UNAVAILABLE_MESSAGE } : {}),
  };
}

export const COMPACT_DOCTOR_MAX_CHARS = 1500;

// --doctor --compact: a small projection of the full report for agent contexts. Keeps what needs
// action (warnings, failed checks, skill drift) and reduces inventories to counts.
export function projectCompactDoctor(report) {
  const countBy = (list) => list.reduce((acc, { status }) => ({ ...acc, [status]: (acc[status] ?? 0) + 1 }), {});
  const failed = [];
  if (!report.node.ok) failed.push(`node ${report.node.version} (needs >= 20)`);
  if (!report.outDir.ok) failed.push('outDir not writable');
  if (report.mcpConfig && !report.mcpConfig.ok) {
    const bad = (report.mcpConfig.servers ?? []).filter((s) => !s.found).map((s) => s.alias);
    failed.push(bad.length > 0 ? `mcpConfig: ${bad.slice(0, 5).join(', ')}` : 'mcpConfig invalid');
  }
  for (const s of report.skills) {
    if (s.blocking) failed.push(`skill ${s.target}: ${s.status}`);
  }
  const warnings = (report.warnings ?? []).map(({ code, target, fix }) => ({
    code,
    ...(target ? { target } : {}),
    ...(fix ? { fix } : {}),
  }));
  const { savings } = report;
  // differs/unsupported are per-target config nits that never affect ok: compact folds them into
  // one agentsDrift count so an untouched machine does not look broken but drift is never silent.
  const agentCounts = countBy(report.mcpEntries);
  const agentsDrift = (agentCounts.differs ?? 0) + (agentCounts.unsupported ?? 0);
  delete agentCounts.differs;
  delete agentCounts.unsupported;
  const compact = {
    ok: report.ok,
    version: report.version,
    ...(failed.length > 0 ? { failed } : {}),
    warnings,
    skills: countBy(report.skills),
    pathShadowed: Boolean(report.pathShadowing?.shadowed),
    savings: savings?.enabled
      ? {
        startedAt: savings.startedAt ?? null,
        runs: savings.runs,
        collapsedCalls: savings.collapsedCalls,
        compactBytesSaved: Math.max(0, (savings.compact?.bytesBefore ?? 0) - (savings.compact?.bytesAfter ?? 0)),
        last24h: savings.last24h ?? { runs: 0, collapsedCalls: 0, compactBytesSaved: 0, windowTruncated: false },
      }
      : { enabled: false },
    agents: agentCounts,
    ...(agentsDrift > 0 ? { agentsDrift } : {}),
    ...(report.hooks ? {
      hooks: {
        claude: report.hooks.claude?.status ?? 'not-installed',
        codex: report.hooks.codex?.status ?? 'not-installed',
      },
    } : {}),
    ...(report.guards ? {
      guards: Object.fromEntries(
        Object.entries(report.guards).filter(([, g]) => g !== null).map(([k, g]) => [k, g.status]),
      ),
    } : {}),
    ...(report.shellHooks ? {
      shellHooks: Object.fromEntries(
        Object.entries(report.shellHooks).filter(([, h]) => h !== null).map(([k, h]) => [k, h.status]),
      ),
    } : {}),
  };
  // Long fix commands are the only unbounded part: drop them (then extra warnings) to stay small.
  const tooBig = () => JSON.stringify(compact).length > COMPACT_DOCTOR_MAX_CHARS;
  if (tooBig()) {
    compact.warnings = compact.warnings.map(({ fix: _fix, ...rest }) => rest);
    compact.hint = 'run --doctor without --compact for fix commands';
  }
  if (tooBig()) compact.warnings = compact.warnings.slice(0, 8);
  if (tooBig() && compact.failed) compact.failed = compact.failed.slice(0, 5).map((f) => f.slice(0, 80));
  return compact;
}

function findOwningPackageJson(startPath, maxUp = 6) {
  let dir = dirname(resolve(startPath));
  for (let depth = 0; depth < maxUp; depth += 1) {
    const candidate = join(dir, 'package.json');
    try {
      if (existsSync(candidate)) {
        const parsed = JSON.parse(readFileSync(candidate, 'utf8'));
        if (parsed?.name === '@sontoriyama/mcp-code-mode' && typeof parsed?.version === 'string') {
          return { version: parsed.version, packagePath: resolve(candidate) };
        }
      }
    } catch {
      // Ignore unreadable or non-JSON candidate and continue climbing.
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function extractShimTargetPaths(binPath) {
  try {
    const st = statSync(binPath);
    if (!st.isFile() || st.size <= 0 || st.size > 16384) return [];
    const buf = readFileSync(binPath);
    // Skip binary executables (PE/ELF/Mach-O/NUL bytes)
    if (buf.includes(0)) return [];
    const text = buf.toString('utf8');
    const binDir = dirname(resolve(binPath));
    const targets = [];
    const isWinShim = /\.(?:cmd|bat)$/i.test(binPath);
    const tokenRe = /["']([^"'\r\n]*mcp-code-mode[^"'\r\n]*)["']|([^\s"'\r\n]*mcp-code-mode[^\s"'\r\n]*)/gi;
    for (const match of text.matchAll(tokenRe)) {
      let raw = (match[1] ?? match[2] ?? '').trim();
      if (!raw) continue;
      const hadWinVar = /^%~dp0[\\/]?/i.test(raw);
      raw = raw
        .replace(/^%~dp0[\\/]?/i, `${binDir}/`)
        .replace(/^\$dp0[\\/]?/i, `${binDir}/`)
        .replace(/^\$basedir[\\/]?/i, `${binDir}/`)
        .replace(/^\$\{basedir\}[\\/]?/i, `${binDir}/`);
      if (isWinShim || hadWinVar) {
        raw = raw.replace(/\\/g, '/');
        if (process.platform !== 'win32' && /^[A-Za-z]:\//.test(raw)) continue;
      }
      const resolved = isAbsolute(raw) ? resolve(raw) : resolve(binDir, raw);
      targets.push(resolved);
    }
    return targets;
  } catch {
    return [];
  }
}

export function readPackageVersionForBin(binPath) {
  const binDir = dirname(resolve(binPath));
  const directCandidates = [
    join(binDir, 'node_modules', '@sontoriyama', 'mcp-code-mode', 'package.json'),
    join(binDir, '..', 'lib', 'node_modules', '@sontoriyama', 'mcp-code-mode', 'package.json'),
  ];
  for (const pkgPath of directCandidates) {
    try {
      if (!existsSync(pkgPath)) continue;
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf8'));
      if (parsed?.name === '@sontoriyama/mcp-code-mode' && typeof parsed?.version === 'string') {
        return { version: parsed.version, packagePath: resolve(pkgPath) };
      }
    } catch {
      continue;
    }
  }

  try {
    const realBin = safeRealpath(binPath);
    const fromReal = findOwningPackageJson(realBin);
    if (fromReal) return fromReal;
  } catch {
    // Ignore realpath failure on shims or broken links.
  }

  const fromLexical = findOwningPackageJson(binPath);
  if (fromLexical) return fromLexical;

  for (const shimTarget of extractShimTargetPaths(binPath)) {
    try {
      const targetToWalk = existsSync(shimTarget) ? safeRealpath(shimTarget) : shimTarget;
      const fromShim = findOwningPackageJson(targetToWalk);
      if (fromShim) return fromShim;
    } catch {
      const fromShimLex = findOwningPackageJson(shimTarget);
      if (fromShimLex) return fromShimLex;
    }
  }

  return { version: null, packagePath: null };
}

export function detectPathShadowing(currentVersion, envOrOpts = process.env) {
  const isOptionsWrapper = Boolean(
    envOrOpts
    && typeof envOrOpts === 'object'
    && (Object.hasOwn(envOrOpts, 'env') || Object.hasOwn(envOrOpts, 'platform') || Object.hasOwn(envOrOpts, 'ownPackagePath')),
  );
  const env = isOptionsWrapper ? (envOrOpts.env ?? process.env) : (envOrOpts ?? process.env);
  const platform = isOptionsWrapper ? (envOrOpts.platform ?? process.platform) : process.platform;
  const isWin = platform === 'win32';
  const pathDelim = isWin ? ';' : ':';
  const ownPkgPath = resolve(
    isOptionsWrapper && envOrOpts.ownPackagePath
      ? envOrOpts.ownPackagePath
      : fileURLToPath(new URL('../package.json', import.meta.url)),
  );
  const normalizePathKey = (p) => (isWin ? resolve(p).toLowerCase() : resolve(p));
  const normalizeCanonicalKey = (p) => {
    let canonical = resolve(p);
    try {
      if (existsSync(canonical)) canonical = safeRealpath(canonical);
    } catch {
      // Keep lexical resolution when path cannot be realpathed.
    }
    return isWin ? canonical.toLowerCase() : canonical;
  };
  const ownPkgKey = normalizeCanonicalKey(ownPkgPath);

  const rawPathext = isWin
    ? ((isWin === (process.platform === 'win32') ? getEnvVarCaseInsensitive(env, 'PATHEXT') : (env.PATHEXT ?? env.Pathext ?? env.pathext)) || '.COM;.EXE;.BAT;.CMD')
    : '';
  const pathext = isWin
    ? [...new Set(String(rawPathext).split(';').map((e) => e.trim().toLowerCase()).filter(Boolean))]
    : [''];
  const rawPath = isWin
    ? (env.PATH ?? env.Path ?? env.path ?? getEnvVarCaseInsensitive(env, 'PATH') ?? '')
    : (env.PATH ?? '');
  const dirs = String(rawPath)
    .split(pathDelim)
    .map((d) => (isWin ? d.trim().replace(/^"+|"+$/g, '') : d.trim()))
    .filter(Boolean);

  const checkFile = (candidate) => {
    try {
      const st = statSync(candidate);
      if (!st.isFile()) return false;
      if (!isWin && process.platform !== 'win32') accessSync(candidate, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  const seenDirs = new Set();
  const seenBins = new Set();
  const entries = [];
  for (const dir of dirs) {
    const dirKey = normalizePathKey(dir);
    if (seenDirs.has(dirKey)) continue;
    seenDirs.add(dirKey);

    const candidatesInDir = isWin
      ? pathext.map((ext) => join(dir, ext.startsWith('.') ? `mcp-code-mode${ext}` : `mcp-code-mode.${ext}`))
      : [join(dir, 'mcp-code-mode')];

    for (const candidate of candidatesInDir) {
      if (!checkFile(candidate)) continue;
      const binKey = normalizePathKey(candidate);
      if (seenBins.has(binKey)) continue;
      seenBins.add(binKey);
      const meta = readPackageVersionForBin(candidate);
      entries.push({
        path: candidate,
        ...(meta.version ? { version: meta.version } : {}),
        ...(meta.packagePath ? { packagePath: meta.packagePath } : {}),
      });
    }
  }

  const active = entries[0] ?? null;
  const matchingIndex = entries.findIndex((e) => e.packagePath && normalizeCanonicalKey(e.packagePath) === ownPkgKey);
  const runningFrom = entries.length === 0
    ? 'unlisted'
    : matchingIndex === 0
      ? 'path-active'
      : matchingIndex > 0
        ? 'path-shadowed'
        : 'local-checkout';

  const distinctVersions = new Set(entries.map((e) => e.version).filter(Boolean));
  const hasMismatchWithCurrent = typeof currentVersion === 'string'
    && /^\d+\.\d+\.\d+/.test(currentVersion)
    && Boolean(active?.version)
    && active.version !== currentVersion;
  const shadowed = entries.length > 1 || distinctVersions.size > 1 || hasMismatchWithCurrent;

  return {
    found: entries.length,
    shadowed,
    runningFrom,
    active,
    entries,
    precedence: 'Direct local invocation (node src/run.mjs) runs the checkout directly; bare mcp-code-mode resolves entries[0] on PATH first.',
    ...(shadowed
      ? {
        hint: entries.length > 1
          ? 'Remove duplicate global installs/shims or reorder PATH so the intended mcp-code-mode binary resolves first (local checkout wins only when invoked directly via node src/run.mjs).'
          : `PATH resolves mcp-code-mode to v${active?.version ?? 'unknown'} (${active?.path ?? 'unknown'}) while this runner is v${currentVersion}; upgrade global install (npm i -g @sontoriyama/mcp-code-mode) or invoke local checkout via node src/run.mjs.`,
      }
      : {}),
  };
}

function detectGlobalVersionMismatch(currentVersion, env = process.env) {
  if (typeof currentVersion !== 'string' || !/^\d+\.\d+\.\d+/.test(currentVersion)) return null;
  const binPath = resolveExecutable('mcp-code-mode', env);
  if (!binPath) return null;

  const ownPkgPath = resolve(fileURLToPath(new URL('../package.json', import.meta.url)));
  const ownPkgKey = process.platform === 'win32' ? ownPkgPath.toLowerCase() : ownPkgPath;
  const binDir = dirname(binPath);

  const candidates = [
    join(binDir, 'node_modules', '@sontoriyama', 'mcp-code-mode', 'package.json'),
    join(binDir, '..', 'lib', 'node_modules', '@sontoriyama', 'mcp-code-mode', 'package.json'),
  ];
  try {
    const realBin = safeRealpath(binPath);
    candidates.unshift(resolve(dirname(realBin), '..', 'package.json'));
  } catch {
    // Ignore realpath failure on shims or broken links.
  }

  for (const pkgPath of candidates) {
    try {
      if (!existsSync(pkgPath)) continue;
      const resolvedPkg = resolve(pkgPath);
      const pkgKey = process.platform === 'win32' ? resolvedPkg.toLowerCase() : resolvedPkg;
      if (pkgKey === ownPkgKey) return null;
      const parsed = JSON.parse(readFileSync(resolvedPkg, 'utf8'));
      if (parsed?.name === '@sontoriyama/mcp-code-mode' && typeof parsed?.version === 'string' && parsed.version !== currentVersion) {
        return { path: binPath, version: parsed.version };
      }
      if (parsed?.name === '@sontoriyama/mcp-code-mode') return null;
    } catch {
      continue;
    }
  }
  return null;
}

export function resolveInstallTargetPath({ target, skillPath = null, dir = null, homeDir = homedir() }) {
  const resolved = normalizeSkillTarget(target);
  if (!Object.hasOwn(SKILL_FILES, resolved)) {
    throw new Error(`unknown --install-skill target: ${target} (supported: ${Object.keys(SKILL_FILES).join(', ')}, generic)`);
  }
  if (skillPath && dir) {
    throw new Error('cannot combine --skill-path and --dir');
  }
  if (skillPath) {
    return resolve(skillPath);
  }
  if (dir) {
    return join(resolve(dir), 'SKILL.md');
  }
  const rel = KNOWN_LOCATION_BY_TARGET[resolved];
  if (!rel) {
    throw new Error(`--install-skill ${target} requires --dir <dir> or --skill-path <file> (known default targets: ${Object.keys(KNOWN_LOCATION_BY_TARGET).join(', ')})`);
  }
  return join(homeDir, rel);
}

function writeAtomic(filePath, content) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.SKILL.md.tmp.${process.pid}.${randomBytes(8).toString('hex')}`);
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o644, flag: 'wx' });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

function isSkillHarnessDetected(entry, homeDir) {
  if (existsSync(join(homeDir, entry.relPath))) return true;
  return (entry.detectDirs ?? []).some((dir) => {
    try {
      return statSync(join(homeDir, dir)).isDirectory();
    } catch {
      return false;
    }
  });
}

export function installAllSkills({
  force = false,
  homeDir = homedir(),
} = {}) {
  const results = KNOWN_SKILL_LOCATIONS.map((entry) => {
    if (!isSkillHarnessDetected(entry, homeDir)) {
      return {
        ok: true,
        status: 'skipped',
        target: entry.target,
        path: join(homeDir, entry.relPath),
        reason: 'agent not detected',
      };
    }
    return installSkill({
      target: entry.target,
      force,
      homeDir,
    });
  });
  const ok = results.every((r) => r.ok);
  const hasConflict = results.some((r) => r.status === 'conflict');
  const allSkipped = results.length > 0 && results.every((r) => r.status === 'skipped');
  return {
    ok,
    target: 'all',
    results,
    ...(hasConflict ? { fix: 'mcp-code-mode --install-skill all --force' } : {}),
    ...(allSkipped
      ? { hint: 'no known skill harnesses detected; pass --install-skill <commandcode|antigravity|pig|muse> or --install-skill generic --dir <dir> to install explicitly' }
      : {}),
  };
}

export function installSkill({
  target,
  skillPath = null,
  dir = null,
  force = false,
  homeDir = homedir(),
}) {
  if (target === 'all') {
    if (skillPath) {
      throw new Error('--install-skill all cannot be combined with --skill-path');
    }
    if (dir) {
      throw new Error('--install-skill all cannot be combined with --dir');
    }
    return installAllSkills({ force, homeDir });
  }
  const destPath = resolveInstallTargetPath({ target, skillPath, dir, homeDir });
  const knownEntry = KNOWN_ENTRY_BY_TARGET[target];
  if (knownEntry?.requireDetected && !skillPath && !dir && !isSkillHarnessDetected(knownEntry, homeDir)) {
    return {
      ok: true,
      status: 'skipped',
      target,
      path: destPath,
      reason: 'agent not detected',
      hint: `expected ${join(homeDir, knownEntry.detectDirs[0])} to exist; pass --dir <dir> or --skill-path <file> to install explicitly`,
    };
  }
  const expectedContent = renderSkill(target);
  const expectedSha256 = sha256Skill(expectedContent);

  let destLstat;
  try {
    destLstat = safeLstat(destPath);
  } catch (e) {
    return {
      ok: false,
      status: 'unreadable',
      target,
      path: destPath,
      message: e instanceof Error ? e.message : String(e),
    };
  }

  if (destLstat) {
    if (destLstat.isSymbolicLink()) {
      return {
        ok: false,
        status: 'symlink',
        target,
        path: destPath,
        message: `refusing to overwrite symbolic link at ${destPath}; remove or update the symlink target manually`,
      };
    }
    if (!destLstat.isFile()) {
      return {
        ok: false,
        status: 'error',
        target,
        path: destPath,
        message: `destination exists and is not a regular file: ${destPath}`,
      };
    }
    let existing;
    try {
      existing = readFileSync(destPath, 'utf8');
    } catch (e) {
      return {
        ok: false,
        status: 'unreadable',
        target,
        path: destPath,
        message: e instanceof Error ? e.message : String(e),
      };
    }
    const actualSha256 = sha256Skill(existing);
    if (actualSha256 === expectedSha256) {
      return {
        ok: true,
        status: 'up-to-date',
        target,
        path: destPath,
        sha256: expectedSha256,
      };
    }
    if (!force) {
      const pathFlag = skillPath
        ? ` --skill-path ${quoteFixPath(destPath)}`
        : dir
          ? ` --dir ${quoteFixPath(resolve(dir))}`
          : '';
      return {
        ok: false,
        status: 'conflict',
        target,
        path: destPath,
        actualSha256,
        expectedSha256,
        message: `existing skill at ${destPath} differs from packaged ${target} skill; re-run with --force to overwrite`,
        fix: `mcp-code-mode --install-skill ${target}${pathFlag} --force`,
      };
    }
    try {
      writeAtomic(destPath, expectedContent);
    } catch (e) {
      return {
        ok: false,
        status: 'error',
        target,
        path: destPath,
        message: e instanceof Error ? e.message : String(e),
      };
    }
    return {
      ok: true,
      status: 'updated',
      target,
      path: destPath,
      sha256: expectedSha256,
    };
  }

  try {
    writeAtomic(destPath, expectedContent);
  } catch (e) {
    return {
      ok: false,
      status: 'error',
      target,
      path: destPath,
      message: e instanceof Error ? e.message : String(e),
    };
  }
  return {
    ok: true,
    status: 'installed',
    target,
    path: destPath,
    sha256: expectedSha256,
  };
}
