// Unified one-command install (`mcp-code-mode init`): MCP entry + slim skill + PreToolUse hook
// per host, followed by the --doctor live hook probe. Zero external dependencies.
import { randomBytes } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  KNOWN_MCP_TARGETS,
  SetupUsageError,
  detectedTargets,
  resolveSetupTargets,
  setupMcpEntries,
} from './setup.mjs';
import { resolveInstallTargetPath } from './doctor.mjs';
import { renderSlimSkill } from './skills-source.mjs';
import { probeInstalledHooks, renderHookConfig } from './hook-enforce.mjs';
import { PI_EXTENSION_TARGETS, probeGuardExtension } from './pi-extension.mjs';

export const INIT_HOSTS = Object.freeze(['claude', 'codex', 'gemini', 'pi', 'gentle-shell']);

// Gemini gets no skill: ~/.gemini/skills/mcp-code-mode/SKILL.md is antigravity's FULL skill location
// (--doctor detects it as antigravity), so a slim skill there would make `--doctor --skills strict` fail.
const HOST_SKILL_DIRS = Object.freeze({
  claude: ['.claude', 'skills', 'mcp-code-mode'],
  codex: ['.codex', 'skills', 'mcp-code-mode'],
});
const NO_SKILL_HOSTS = Object.freeze(['gemini', 'pi', 'gentle-shell']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function normalizeText(text) {
  return String(text).replace(/\r\n/g, '\n').trimEnd();
}

function writeAtomic(filePath, text) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.mcp-init.tmp.${process.pid}.${randomBytes(8).toString('hex')}`);
  try {
    writeFileSync(tmpPath, text, { encoding: 'utf8', mode: 0o644, flag: 'wx' });
    renameSync(tmpPath, filePath);
  } catch (e) {
    try { unlinkSync(tmpPath); } catch {}
    throw e;
  }
}

function backupFile(filePath) {
  mkdirSync(dirname(filePath), { recursive: true });
  const backup = `${filePath}.bak-${stamp()}-${randomBytes(3).toString('hex')}`;
  copyFileSync(filePath, backup);
  return backup;
}

function resolveInitTargets({ agents = null, dir = null, homeDir = homedir() }) {
  if (agents === null || agents === undefined || (Array.isArray(agents) && agents.length === 0)) {
    if (dir) {
      throw new SetupUsageError('--dir is only supported with --target generic --dir <dir>');
    }
    return { targets: detectedTargets(homeDir).filter((t) => INIT_HOSTS.includes(t.id)), detected: true };
  }
  const list = Array.isArray(agents) ? agents : String(agents).split(',');
  const ids = list.map((a) => String(a).trim()).filter(Boolean);
  if (ids.length === 1 && ids[0] === 'all') {
    if (dir) {
      throw new SetupUsageError('--dir is only supported with --target generic --dir <dir>');
    }
    return { targets: KNOWN_MCP_TARGETS.filter((t) => INIT_HOSTS.includes(t.id)), detected: false };
  }
  if (ids.includes('generic')) {
    return resolveSetupTargets({ agents: ids, dir, homeDir });
  }
  if (dir) {
    // Let setup report its own --dir-without-generic usage error.
    return resolveSetupTargets({ agents: ids.join(','), dir, homeDir });
  }
  const unsupported = ids.filter((id) => !INIT_HOSTS.includes(id));
  if (unsupported.length > 0) {
    throw new SetupUsageError(
      `init only supports: ${INIT_HOSTS.join(', ')} (got: ${unsupported.join(', ')}); use --setup for other agents`,
    );
  }
  return resolveSetupTargets({ agents: ids, dir, homeDir });
}

function mapMcpResult(result) {
  if (!result) {
    return { status: 'missing', ok: false, written: false, path: null };
  }
  const statusMap = {
    created: 'added',
    added: 'added',
    updated: 'updated',
    'up-to-date': 'ok',
    conflict: 'differs',
    'command-not-found': 'command-not-found',
    unsupported: 'unsupported',
  };
  const status = statusMap[result.status] ?? 'differs';
  const ok = status === 'unsupported' ? true : Boolean(result.ok);
  return {
    status,
    ok,
    path: result.path ?? null,
    written: Boolean(result.written),
    ...(result.status === 'conflict' ? { requiresForce: true } : {}),
    ...(result.backup ? { backup: result.backup } : {}),
    ...(result.preview ? { preview: result.preview } : {}),
    ...(result.message ? { message: result.message } : {}),
    ...(result.status ? { rawStatus: result.status } : {}),
  };
}

function skillDestination(target, { homeDir, dir }) {
  if (target === 'generic') {
    return resolveInstallTargetPath({ target: 'generic', dir, homeDir });
  }
  const parts = HOST_SKILL_DIRS[target];
  if (!parts) return null;
  return resolveInstallTargetPath({
    target: 'generic',
    dir: join(homeDir, ...parts),
    homeDir,
  });
}

function writeSlimSkill({ target, homeDir, dir, force, dryRun }) {
  if (NO_SKILL_HOSTS.includes(target)) {
    return {
      status: 'unsupported',
      ok: true,
      path: null,
      written: false,
      message: target === 'gemini'
        ? `no skill for ${target}: --install-skill has no ${target} target (use --install-skill antigravity for ~/.gemini/skills)`
        : `no slim skill for ${target}: Pi-style harnesses keep their own skills (use --install-skill generic --dir <dir> or --print-skill)`,
    };
  }
  const destPath = skillDestination(target, { homeDir, dir });
  if (!destPath) {
    return { status: 'missing', ok: false, path: null, written: false, message: `no skill destination for ${target}` };
  }
  const expected = renderSlimSkill(target);
  let destLstat;
  try {
    destLstat = lstatSync(destPath);
  } catch (e) {
    if (e?.code !== 'ENOENT') {
      return { status: 'differs', ok: false, path: destPath, written: false, message: `could not inspect ${destPath}: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
  if (destLstat) {
    if (destLstat.isSymbolicLink()) {
      return { status: 'differs', ok: false, path: destPath, written: false, message: `refusing to overwrite symbolic link at ${destPath}` };
    }
    if (!destLstat.isFile()) {
      return { status: 'differs', ok: false, path: destPath, written: false, message: `destination exists and is not a regular file: ${destPath}` };
    }
    let existing;
    try {
      existing = readFileSync(destPath, 'utf8');
    } catch (e) {
      return { status: 'differs', ok: false, path: destPath, written: false, message: `could not read ${destPath}: ${e instanceof Error ? e.message : String(e)}` };
    }
    if (normalizeText(existing) === normalizeText(expected)) {
      return { status: 'ok', ok: true, path: destPath, written: false };
    }
    if (!force) {
      return {
        status: 'differs',
        ok: false,
        requiresForce: true,
        path: destPath,
        written: false,
        message: `existing slim skill at ${destPath} differs from the packaged one; re-run with --force to overwrite`,
      };
    }
    if (dryRun) {
      return { status: 'written', ok: true, path: destPath, written: false, dryRun: true, updated: true };
    }
    let backup;
    try {
      backup = backupFile(destPath);
      writeAtomic(destPath, expected);
    } catch (e) {
      return { status: 'differs', ok: false, path: destPath, written: false, message: `could not write ${destPath}: ${e instanceof Error ? e.message : String(e)}` };
    }
    return { status: 'written', ok: true, path: destPath, written: true, updated: true, backup };
  }
  if (dryRun) {
    return { status: 'written', ok: true, path: destPath, written: false, dryRun: true };
  }
  try {
    mkdirSync(dirname(destPath), { recursive: true });
    writeAtomic(destPath, expected);
  } catch (e) {
    return { status: 'differs', ok: false, path: destPath, written: false, message: `could not write ${destPath}: ${e instanceof Error ? e.message : String(e)}` };
  }
  return { status: 'written', ok: true, path: destPath, written: true };
}

function hookPathForHost(target, { homeDir, env }) {
  if (target === 'claude') return join(homeDir, '.claude', 'settings.json');
  if (target === 'gemini') return join(homeDir, '.gemini', 'settings.json');
  if (target === 'codex') {
    const codexHome = typeof env?.CODEX_HOME === 'string' && env.CODEX_HOME.trim() ? env.CODEX_HOME.trim() : null;
    return codexHome ? join(codexHome, 'hooks.json') : join(homeDir, '.codex', 'hooks.json');
  }
  return null;
}

function isMcpCodeModeGroup(group) {
  const hooks = group?.hooks;
  if (!Array.isArray(hooks)) return false;
  return hooks.some((entry) => typeof entry?.command === 'string' && /mcp-code-mode|--hook-eval/i.test(entry.command));
}

function mergeHostHook({ target, homeDir, env, enforceMode, noEnforce, force, dryRun }) {
  const filePath = hookPathForHost(target, { homeDir, env });
  if (!filePath) {
    return {
      status: 'unsupported',
      ok: true,
      path: null,
      written: false,
      message: `${target} has no known PreToolUse hook settings file`,
    };
  }
  // Gemini has no enforce-capable hook; --no-enforce opts claude/codex into the same advisory form.
  const advisory = target === 'gemini' || Boolean(noEnforce);
  const desiredPayload = JSON.parse(
    renderHookConfig(target, advisory ? {} : { enforce: true, enforceMode }),
  );
  const desiredGroup = desiredPayload.hooks.PreToolUse[0];

  let text = null;
  let fileLstat = null;
  try {
    fileLstat = lstatSync(filePath);
  } catch (e) {
    if (e?.code !== 'ENOENT') {
      return { status: 'differs', ok: false, path: filePath, written: false, message: `could not inspect ${filePath}: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
  if (fileLstat) {
    if (fileLstat.isSymbolicLink()) {
      return { status: 'differs', action: 'differs', ok: false, path: filePath, written: false, message: `refusing to modify symbolic link at ${filePath}` };
    }
    try {
      text = readFileSync(filePath, 'utf8');
    } catch (e) {
      return { status: 'differs', ok: false, path: filePath, written: false, message: `could not read ${filePath}: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  let root = {};
  if (text !== null) {
    try {
      root = JSON.parse(text);
    } catch (e) {
      return { status: 'differs', ok: false, path: filePath, written: false, message: `refusing to modify ${filePath}: not valid JSON (${e instanceof Error ? e.message : String(e)})` };
    }
    if (!isPlainObject(root)) {
      return { status: 'differs', ok: false, path: filePath, written: false, message: `refusing to modify ${filePath}: the document root is not a JSON object` };
    }
    if (root.hooks !== undefined && !isPlainObject(root.hooks)) {
      return { status: 'differs', ok: false, path: filePath, written: false, message: `refusing to modify ${filePath}: hooks is not an object` };
    }
    if (root.hooks?.PreToolUse !== undefined && !Array.isArray(root.hooks.PreToolUse)) {
      return { status: 'differs', ok: false, path: filePath, written: false, message: `refusing to modify ${filePath}: hooks.PreToolUse is not an array` };
    }
  }

  const groups = Array.isArray(root.hooks?.PreToolUse) ? root.hooks.PreToolUse : [];
  const mine = groups.filter(isMcpCodeModeGroup);
  const exact = mine.some((group) => canonicalJson(group) === canonicalJson(desiredGroup));

  let action;
  let nextGroups;
  if (exact) {
    action = 'ok';
    nextGroups = groups;
  } else if (mine.length > 0) {
    if (!force) {
      return {
        status: 'differs',
        action: 'differs',
        ok: false,
        requiresForce: true,
        path: filePath,
        written: false,
        message: `an existing mcp-code-mode hook entry in ${filePath} differs from the packaged one; re-run with --force to replace it`,
      };
    }
    let replaced = false;
    nextGroups = groups.flatMap((group) => {
      if (!isMcpCodeModeGroup(group)) return [group];
      if (replaced) return [];
      replaced = true;
      return [desiredGroup];
    });
    if (!replaced) nextGroups = [...nextGroups, desiredGroup];
    action = 'updated';
  } else {
    nextGroups = [...groups, desiredGroup];
    action = 'added';
  }

  const status = action === 'ok'
    ? (advisory ? 'advisory' : 'ok')
    : (advisory ? 'advisory' : action);

  if (action === 'ok') {
    return { status, action, ok: true, path: filePath, written: false };
  }

  const nextHooks = {
    ...(isPlainObject(root.hooks) ? root.hooks : {}),
    PreToolUse: nextGroups,
  };
  const nextRoot = { ...root, hooks: nextHooks };
  const indentMatch = text !== null ? /^([\t ]+)"/m.exec(text) : null;
  const indent = indentMatch ? indentMatch[1] : '  ';
  const eol = text !== null && text.includes('\r\n') ? '\r\n' : '\n';
  let serialized = JSON.stringify(nextRoot, null, indent);
  if (eol === '\r\n') serialized = serialized.replace(/\n/g, '\r\n');
  serialized += eol;
  try {
    const verify = JSON.parse(serialized);
    if (canonicalJson(verify) !== canonicalJson(nextRoot)) {
      return { status: 'differs', action: 'differs', ok: false, path: filePath, written: false, message: `refusing to write ${filePath}: serialized config did not round-trip` };
    }
  } catch {
    return { status: 'differs', action: 'differs', ok: false, path: filePath, written: false, message: `refusing to write ${filePath}: serialized config does not parse` };
  }

  if (dryRun) {
    return { status, action, ok: true, path: filePath, written: false, dryRun: true };
  }
  let backup;
  try {
    if (text !== null) backup = backupFile(filePath);
    writeAtomic(filePath, serialized);
  } catch (e) {
    return { status: 'differs', action: 'differs', ok: false, path: filePath, written: false, message: `could not write ${filePath}: ${e instanceof Error ? e.message : String(e)}` };
  }
  return { status, action, ok: true, path: filePath, written: true, ...(backup ? { backup } : {}) };
}

function probeGeminiAdvisory({ homeDir, env }) {
  const filePath = hookPathForHost('gemini', { homeDir, env });
  const expected = JSON.parse(renderHookConfig('gemini')).hooks.PreToolUse[0];
  try {
    const root = JSON.parse(readFileSync(filePath, 'utf8'));
    const groups = root?.hooks?.PreToolUse;
    if (!Array.isArray(groups)) return { status: 'not-installed', path: filePath };
    const mine = groups.filter(isMcpCodeModeGroup);
    if (mine.length === 0) return { status: 'not-installed', path: filePath };
    if (mine.some((group) => canonicalJson(group) === canonicalJson(expected))) {
      return { status: 'advisory-only', path: filePath };
    }
    return { status: 'failed', path: filePath };
  } catch {
    return { status: 'not-installed', path: filePath };
  }
}

export function runInit({
  agents = null,
  dir = null,
  homeDir = homedir(),
  cwd = process.cwd(),
  env = process.env,
  sandbox = 'none',
  mcpConfig = null,
  catalogLimit = null,
  policy = 'default',
  plugins = null,
  allowTools = null,
  denyTools = null,
  readOnlyTools = null,
  allowExec = null,
  denyExec = null,
  callTraceLimit = null,
  directNode = undefined,
  force = false,
  dryRun = false,
  enforceMode = 'rewrite',
  noEnforce = false,
  json = false,
} = {}) {
  const { targets, detected } = resolveInitTargets({ agents, dir, homeDir });
  const targetIds = targets.map((t) => t.id);
  const generic = targetIds.includes('generic');
  const hasPiStyle = targetIds.some((id) => Object.hasOwn(PI_EXTENSION_TARGETS, id));

  let mcpReport = { ok: true, results: [] };
  if (targetIds.length > 0) {
    mcpReport = setupMcpEntries({
      agents: generic ? ['generic'] : targetIds,
      dir: generic ? dir : null,
      homeDir,
      sandbox,
      mcpConfig,
      catalogLimit,
      policy,
      plugins,
      allowTools,
      denyTools,
      readOnlyTools,
      allowExec,
      denyExec,
      callTraceLimit,
      directNode,
      force,
      dryRun,
      // Pi and Gentle Shell share the same guard extension contract: install it
      // for both harness paths whenever init targets either one.
      ...(hasPiStyle ? {
        guardTargets: Object.keys(PI_EXTENSION_TARGETS),
        guardEnforce: !noEnforce,
        guardEnforceMode: enforceMode,
      } : {}),
    });
  }
  const mcpById = new Map((mcpReport.results ?? []).map((r) => [r.target, r]));
  const guardResults = Array.isArray(mcpReport.guard?.results) ? mcpReport.guard.results : [];

  const written = [];
  for (const spec of targets) {
    const target = spec.id;
    const rawMcp = mcpById.get(target);
    const mcp = mapMcpResult(rawMcp);
    const guard = rawMcp && rawMcp.guard ? { ...rawMcp.guard } : undefined;
    const guardTargets = Object.hasOwn(PI_EXTENSION_TARGETS, target) && guardResults.length > 0
      ? guardResults.map((g) => ({
          target: g.target,
          path: g.path,
          status: g.status,
          ok: g.ok !== false,
          written: g.written,
          ...(g.requiresForce ? { requiresForce: true } : {}),
          ...(g.message ? { message: g.message } : {}),
          ...(g.fix ? { fix: g.fix } : {}),
        }))
      : undefined;
    const skill = writeSlimSkill({ target, homeDir, dir, force, dryRun });
    const hook = mergeHostHook({ target, homeDir, env, enforceMode, noEnforce, force, dryRun });
    written.push({
      target,
      id: target,
      label: spec.label ?? target,
      mcp,
      skill,
      hook,
      ...(guard ? { guard } : {}),
      ...(guardTargets ? { guardTargets } : {}),
    });
  }

  const liveProbe = probeInstalledHooks({ homeDir, cwd, env });
  const geminiProbe = written.some((r) => r.target === 'gemini')
    ? probeGeminiAdvisory({ homeDir, env })
    : null;

  const results = [];
  const summary = [];
  const warnings = [];
  for (const entry of written) {
    const { target } = entry;
    let probe;
    if (target === 'claude' || target === 'codex') {
      const p = liveProbe[target] ?? { status: 'not-installed' };
      probe = {
        status: p.status ?? 'not-installed',
        ...(p.path ? { path: p.path } : {}),
        ...(p.command ? { command: p.command } : {}),
        ...(p.liveProbe ? { liveProbe: p.liveProbe } : {}),
      };
    } else if (target === 'gemini') {
      probe = { ...geminiProbe };
    } else if (Object.hasOwn(PI_EXTENSION_TARGETS, target)) {
      const p = probeGuardExtension({ targetId: target, homeDir });
      probe = {
        status: p.status ?? 'not-installed',
        ...(p.path ? { path: p.path } : {}),
        ...(p.expectedPath ? { expectedPath: p.expectedPath } : {}),
        ...(p.installed !== undefined ? { installed: p.installed } : {}),
        ...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
        ...(p.enforce !== undefined ? { enforce: p.enforce } : {}),
        ...(p.enforceMode ? { enforceMode: p.enforceMode } : {}),
        ...(p.fix ? { fix: p.fix } : {}),
        ...(p.message ? { message: p.message } : {}),
      };
    } else {
      probe = { status: 'not-installed', ...(entry.hook.path ? { path: entry.hook.path } : {}) };
    }

    // A host that is not installed has nothing to probe: that is a skip, never an init failure.
    const probeSkipped = probe.status === 'not-installed';
    let probeOk = true;
    if (!dryRun && !probeSkipped) {
      if (target === 'claude' || target === 'codex') {
        // With --no-enforce the installed hook is advisory, so advisory-only is the expected probe.
        probeOk = noEnforce
          ? (probe.status === 'advisory-only' || probe.status === 'bypassed')
          : (probe.status === 'verified' || probe.status === 'bypassed');
      } else if (target === 'gemini') {
        probeOk = probe.status === 'advisory-only';
      } else if (Object.hasOwn(PI_EXTENSION_TARGETS, target)) {
        probeOk = noEnforce
          ? (probe.status === 'advisory-only' || probe.status === 'bypassed')
          : (probe.status === 'verified' || probe.status === 'bypassed');
      }
    }
    const ok = Boolean(entry.mcp.ok && entry.skill.ok && entry.hook.ok && (entry.guard?.ok ?? true) && probeOk);
    const failedSiblings = Array.isArray(entry.guardTargets)
      ? entry.guardTargets.filter((g) => g.target !== target && g.ok === false)
      : [];
    const guardSibling = failedSiblings.length > 0
      ? {
          code: 'GUARD_SIBLING_FAILED',
          target: failedSiblings[0].target,
          path: failedSiblings[0].path,
          status: failedSiblings[0].status,
          ...(failedSiblings[0].message ? { message: failedSiblings[0].message } : {}),
        }
      : undefined;
    if (guardSibling) {
      warnings.push({
        ...guardSibling,
        requested: target,
        message: `guard install for sibling target "${guardSibling.target}" failed (${guardSibling.message ?? guardSibling.status}); requested host "${target}" is unaffected`,
      });
    }
    results.push({
      ...entry,
      ok,
      probe,
      ...(guardSibling ? { guardSibling, guardSiblings: failedSiblings, guardWarning: warnings[warnings.length - 1] } : {}),
      ...(probeSkipped ? { probeSkipped: true } : {}),
    });
    // --dry-run writes nothing, so planned changes speak in the future tense. A `differs`
    // status is a refusal (conflict without --force), so it stays as-is.
    const word = (status) => {
      if (!dryRun) return status;
      if (status === 'written') return 'would-write';
      if (status === 'added') return 'would-add';
      if (status === 'updated') return 'would-update';
      if (status === 'merged') return 'would-merge';
      return status;
    };
    const probeWord = probeSkipped ? 'skipped(not-installed)' : probe.status;
    const guardPart = entry.guard ? ` guard=${word(entry.guard.status)}` : '';
    const guardTargetsPart = Array.isArray(entry.guardTargets) && entry.guardTargets.length > 1
      ? ` guardTargets=${entry.guardTargets.map((g) => `${g.target}:${word(g.status)}`).join(',')}`
      : '';
    const guardSiblingPart = guardSibling ? ` guardSibling=${guardSibling.target}:${word(guardSibling.status)}` : '';
    summary.push(
      `${target}: mcp=${word(entry.mcp.status)} skill=${word(entry.skill.status)} hook=${word(entry.hook.status)}${guardPart}${guardTargetsPart}${guardSiblingPart} probe=${probeWord}`,
    );
  }

  const ok = results.every((r) => r.ok);
  const onlyForceConflicts = !ok && Boolean(dryRun) && results.every((r) => {
    const parts = [r.mcp, r.skill, r.hook, r.guard, ...(r.guardTargets ?? [])];
    return parts.every((p) => !p || p.ok || (p.status === 'differs' && p.requiresForce === true));
  });
  summary.push(`init: ${ok ? 'ok' : (onlyForceConflicts ? 'would require --force' : 'failed')}`);
  // Claude, Codex and Pi-style guards can enforce; a gemini-only run never reports an enforce mode.
  const anyEnforcedHost = !noEnforce && results.some((r) => r.target === 'claude' || r.target === 'codex' || Object.hasOwn(PI_EXTENSION_TARGETS, r.target));
  return {
    ok,
    dryRun: Boolean(dryRun),
    enforceMode: anyEnforcedHost ? enforceMode : null,
    detected,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(results.length === 0 ? { message: 'no supported host configuration was detected; pass --agents claude,codex,gemini (or --target generic --dir <dir>)' } : {}),
    results,
    summary,
  };
}
