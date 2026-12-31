// Structured compact summarizers for wrap presets (v2.40.0).
// Operates on already-redacted, normalized text so secrets never leak and line counts stay bounded.
// Zero external dependencies.

const DEFAULT_MAX_ITEMS = 12;
const DEFAULT_MAX_LINE_CHARS = 300;

function clip(line, maxLineChars) {
  const s = String(line ?? '').trim();
  return s.length > maxLineChars ? `${s.slice(0, maxLineChars)}...` : s;
}

function sizeToKb(value, unit) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const u = String(unit || 'kB').toLowerCase();
  if (u === 'b') return n / 1024;
  if (u === 'mb') return n * 1024;
  if (u === 'gb') return n * 1024 * 1024;
  return n;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

/**
 * Group TypeScript / `bun check` diagnostics by error code and by file.
 * Supports both `file.ts(line,col): error TS2322: msg` and `file.ts:line:col - error TS2322: msg`.
 */
export function summarizeTypecheckOutput(text, {
  maxItems = DEFAULT_MAX_ITEMS,
  maxLineChars = DEFAULT_MAX_LINE_CHARS,
} = {}) {
  const lines = String(text ?? '').split('\n');
  const parenRe = /^(.+?)\((\d+),(\d+)\):\s*(?:error|warning)\s+(TS\d+):\s*(.+)$/;
  const colonRe = /^(.+?):(\d+):(\d+)\s*-\s*(?:error|warning)\s+(TS\d+):\s*(.+)$/;
  const byCode = new Map();
  const byFile = new Map();
  let totalErrors = 0;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const m = parenRe.exec(line) || colonRe.exec(line);
    if (!m) continue;
    const file = m[1].trim().replace(/\\/g, '/');
    const code = m[4];
    const message = clip(m[5], maxLineChars);
    totalErrors += 1;

    const codeEntry = byCode.get(code) || { code, count: 0, sample: message };
    codeEntry.count += 1;
    byCode.set(code, codeEntry);

    const fileEntry = byFile.get(file) || { file, count: 0, codes: new Set(), sample: `${code}: ${message}` };
    fileEntry.count += 1;
    fileEntry.codes.add(code);
    byFile.set(file, fileEntry);
  }

  if (totalErrors === 0) return null;

  const sortedCodes = [...byCode.values()].sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
  const sortedFiles = [...byFile.values()]
    .sort((a, b) => b.count - a.count || a.file.localeCompare(b.file))
    .map((entry) => ({
      file: clip(entry.file, maxLineChars),
      count: entry.count,
      codes: [...entry.codes].sort().slice(0, 6),
      sample: clip(entry.sample, maxLineChars),
    }));

  return {
    kind: 'typecheck',
    totalErrors,
    totalFiles: byFile.size,
    byCode: sortedCodes.slice(0, maxItems),
    omittedCodes: Math.max(0, sortedCodes.length - maxItems),
    topFiles: sortedFiles.slice(0, maxItems),
    omittedFiles: Math.max(0, sortedFiles.length - maxItems),
  };
}

/**
 * Summarize Vite / Rollup build output: duration, chunk count, top 5 largest chunks, warnings/errors.
 */
export function summarizeViteBuildOutput(text, {
  maxItems = DEFAULT_MAX_ITEMS,
  maxLineChars = DEFAULT_MAX_LINE_CHARS,
} = {}) {
  const lines = String(text ?? '').split('\n');
  const durationRe = /\bbuilt in\s+([0-9]+(?:\.[0-9]+)?\s*(?:ms|s|m))/i;
  const chunkRe = /^(\S+)\s+(\d+(?:,\d{3})*(?:\.\d+)?)\s*(B|kB|MB|GB)\s*(?:[│|]\s*gzip:\s*(\d+(?:,\d{3})*(?:\.\d+)?)\s*(B|kB|MB|GB))?/i;
  const warningRe = /^\(!\)|\bwarning\b|chunks are larger than/i;
  const errorRe = /\berror\b|RollupError|^[✗✕×]\s|build failed/i;

  let duration = null;
  const chunks = [];
  const warnings = [];
  const errors = [];

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (!duration) {
      const dm = durationRe.exec(line);
      if (dm) duration = dm[1];
    }

    const cm = chunkRe.exec(line);
    if (cm && (cm[1].includes('/') || /\.[a-z0-9]{1,8}$/i.test(cm[1]))) {
      const sizeKb = sizeToKb(cm[2].replace(/,/g, ''), cm[3]);
      const gzipKb = cm[4] ? sizeToKb(cm[4].replace(/,/g, ''), cm[5]) : null;
      chunks.push({
        file: clip(cm[1], maxLineChars),
        sizeKb: round2(sizeKb),
        ...(gzipKb !== null ? { gzipKb: round2(gzipKb) } : {}),
      });
      continue;
    }

    if (errorRe.test(line)) {
      errors.push(clip(line, maxLineChars));
    } else if (warningRe.test(line)) {
      warnings.push(clip(line, maxLineChars));
    }
  }

  if (!duration && chunks.length === 0 && warnings.length === 0 && errors.length === 0) {
    return null;
  }

  const totalKb = round2(chunks.reduce((sum, c) => sum + c.sizeKb, 0));
  const largestChunks = [...chunks]
    .sort((a, b) => b.sizeKb - a.sizeKb || a.file.localeCompare(b.file))
    .slice(0, 5);

  return {
    kind: 'vite-build',
    duration,
    chunkCount: chunks.length,
    totalKb,
    largestChunks,
    warnings: warnings.slice(0, maxItems),
    errors: errors.slice(0, maxItems),
    omittedWarnings: Math.max(0, warnings.length - maxItems),
    omittedErrors: Math.max(0, errors.length - maxItems),
  };
}

/**
 * Group Biome check/lint/ci diagnostics by rule and by file.
 */
export function summarizeBiomeOutput(text, {
  maxItems = DEFAULT_MAX_ITEMS,
  maxLineChars = DEFAULT_MAX_LINE_CHARS,
} = {}) {
  const lines = String(text ?? '').split('\n');
  const ruleGroup = '(?:lint\\/[A-Za-z0-9_/-]+|assist\\/[A-Za-z0-9_/-]+|format|parse|organizeImports|suppressions\\/[A-Za-z0-9_/-]+)';
  const locatedHeaderRe = new RegExp(`^([^\\s:]+):(\\d+):(\\d+)\\s+(${ruleGroup})(?:\\s|$)`);
  const unlocatedHeaderRe = new RegExp(`^([^\\s:]+)\\s+(${ruleGroup})\\s+(?:FIXABLE\\s+)?[━─=]{3,}`);
  const byRule = new Map();
  const byFile = new Map();
  let totalDiagnostics = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    const located = locatedHeaderRe.exec(line);
    const unlocated = located ? null : unlocatedHeaderRe.exec(line);
    if (!located && !unlocated) continue;
    const file = (located ? located[1] : unlocated[1]).replace(/\\/g, '/');
    const rule = located ? located[4] : unlocated[2];
    totalDiagnostics += 1;

    let sample = '';
    for (let j = i + 1; j < Math.min(i + 4, lines.length); j += 1) {
      const next = lines[j].trim();
      if (!next) continue;
      if (/^[×!ℹ✖]\s+/.test(next)) {
        sample = clip(next.replace(/^[×!ℹ✖]\s+/, ''), maxLineChars);
        break;
      }
      if (locatedHeaderRe.test(next) || unlocatedHeaderRe.test(next)) break;
    }

    const ruleEntry = byRule.get(rule) || { rule, count: 0, sample };
    ruleEntry.count += 1;
    if (!ruleEntry.sample && sample) ruleEntry.sample = sample;
    byRule.set(rule, ruleEntry);

    const fileEntry = byFile.get(file) || { file, count: 0, rules: new Set() };
    fileEntry.count += 1;
    fileEntry.rules.add(rule);
    byFile.set(file, fileEntry);
  }

  if (totalDiagnostics === 0) return null;

  const sortedRules = [...byRule.values()].sort((a, b) => b.count - a.count || a.rule.localeCompare(b.rule));
  const sortedFiles = [...byFile.values()]
    .sort((a, b) => b.count - a.count || a.file.localeCompare(b.file))
    .map((entry) => ({
      file: clip(entry.file, maxLineChars),
      count: entry.count,
      rules: [...entry.rules].sort().slice(0, 6),
    }));

  return {
    kind: 'biome',
    totalDiagnostics,
    totalFiles: byFile.size,
    byRule: sortedRules.slice(0, maxItems),
    omittedRules: Math.max(0, sortedRules.length - maxItems),
    topFiles: sortedFiles.slice(0, maxItems),
    omittedFiles: Math.max(0, sortedFiles.length - maxItems),
  };
}

/**
 * Collapse Fly.io Pino info logs and healthcheck noise; surface level >= 40, alloc_id, OOMs, and restarts.
 */
export function summarizeFlyLogsOutput(text, {
  maxItems = DEFAULT_MAX_ITEMS,
  maxLineChars = DEFAULT_MAX_LINE_CHARS,
} = {}) {
  const lines = String(text ?? '').split('\n').filter((l) => l.trim() !== '');
  if (lines.length === 0) return null;
  const allocRe = /\[([0-9a-f]{8,})\]/i;
  const flyPrefixRe = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+\S+\[([^\]]+)\]\s+\S+\s+\[([^\]]+)\]\s*(.*)$/;
  const healthcheckRe = /(?:\bGET\s+\/healthz?\b|"url"\s*:\s*"\/healthz?"|"path"\s*:\s*"\/healthz?"|\bhealth\s*check\b.*\b(?:ok|passed|200|healthy)\b)/i;
  const oomRe = /\b(?:OOM|out of memory|oom-kill(?:ed)?|killed process)\b/i;
  const restartRe = /\b(?:restarting|Main child exited|Starting machine|Stopping machine|exit code)\b/i;
  const levelTextRe = /\b(?:ERROR|FATAL|WARN(?:ING)?|PANIC|CRITICAL)\b|\[(?:error|ERROR|fatal|FATAL|warn|WARN|warning|WARNING|panic|PANIC|critical|CRITICAL)\]/;
  const pinoStringLevels = {
    trace: 10,
    debug: 20,
    info: 30,
    warn: 40,
    warning: 40,
    error: 50,
    fatal: 60,
    panic: 60,
    critical: 60,
  };

  const allocSet = new Set();
  const ooms = [];
  const restarts = [];
  const events = [];
  let omittedPinoInfoLines = 0;
  let omittedHealthcheckLines = 0;

  for (const raw of lines) {
    const line = raw.trim();
    const prefixM = flyPrefixRe.exec(line);
    const prefixLevel = prefixM ? prefixM[2].trim().toLowerCase() : '';
    const body = prefixM ? prefixM[3].trim() : line;
    const isPrefixAlert = /^(?:error|fatal|warn(?:ing)?|panic|critical)$/.test(prefixLevel);
    const hasAlertLevel = isPrefixAlert || levelTextRe.test(line);
    const allocM = prefixM ? [null, prefixM[1]] : allocRe.exec(line);
    if (allocM && allocM[1]) allocSet.add(allocM[1]);

    let parsed = null;
    if (body.startsWith('{') && body.endsWith('}')) {
      try {
        const obj = JSON.parse(body);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsed = obj;
      } catch { /* not JSON */ }
    }

    if (parsed && typeof parsed.alloc_id === 'string' && parsed.alloc_id.trim()) {
      allocSet.add(parsed.alloc_id.trim());
    }

    let parsedLevel = null;
    if (parsed) {
      if (typeof parsed.level === 'number' && Number.isFinite(parsed.level)) {
        parsedLevel = parsed.level;
      } else if (typeof parsed.level === 'string') {
        const levelKey = parsed.level.trim().toLowerCase();
        if (Object.hasOwn(pinoStringLevels, levelKey)) {
          parsedLevel = pinoStringLevels[levelKey];
        }
      }
    }
    if (parsedLevel !== null) {
      if (oomRe.test(body)) {
        ooms.push(clip(line, maxLineChars));
        continue;
      }
      if (restartRe.test(body)) {
        restarts.push(clip(line, maxLineChars));
        continue;
      }
      if (parsedLevel < 40 && !hasAlertLevel) {
        omittedPinoInfoLines += 1;
        continue;
      }
      events.push(clip(line, maxLineChars));
      continue;
    }

    if (oomRe.test(line)) {
      ooms.push(clip(line, maxLineChars));
      continue;
    }
    if (restartRe.test(line)) {
      restarts.push(clip(line, maxLineChars));
      continue;
    }
    if (healthcheckRe.test(line) && !hasAlertLevel) {
      omittedHealthcheckLines += 1;
      continue;
    }
    if (hasAlertLevel) {
      events.push(clip(line, maxLineChars));
    }
  }

  return {
    kind: 'fly-logs',
    totalLines: lines.length,
    omittedNoiseLines: omittedPinoInfoLines + omittedHealthcheckLines,
    omittedPinoInfoLines,
    omittedHealthcheckLines,
    allocIds: [...allocSet].slice(0, maxItems),
    omittedAllocIds: Math.max(0, allocSet.size - maxItems),
    ooms: ooms.slice(0, maxItems),
    omittedOoms: Math.max(0, ooms.length - maxItems),
    restarts: restarts.slice(0, maxItems),
    omittedRestarts: Math.max(0, restarts.length - maxItems),
    events: events.slice(0, maxItems),
    omittedEvents: Math.max(0, events.length - maxItems),
  };
}

/**
 * Recursively prune noisy metadata keys from GitHub API / `gh` JSON output.
 * Drops `node_id`, `gravatar_id`, `performed_via_github_app`, `site_admin`, `user_view_type`,
 * and any `*_url` key except `html_url`. Preserves `author_association`.
 */
const GH_PRUNED_KEYS = new Set([
  'node_id',
  'gravatar_id',
  'performed_via_github_app',
  'site_admin',
  'user_view_type',
]);
const GH_MAX_DEPTH = 32;

export function summarizeGhJsonOutput(text, {
  maxItems = DEFAULT_MAX_ITEMS,
} = {}) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;

  let prunedKeys = 0;
  const prune = (value, depth) => {
    if (depth > GH_MAX_DEPTH || value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map((item) => prune(item, depth + 1));
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (GH_PRUNED_KEYS.has(key) || (key.endsWith('_url') && key !== 'html_url')) {
        prunedKeys += 1;
        continue;
      }
      out[key] = prune(val, depth + 1);
    }
    return out;
  };

  const pruned = prune(parsed, 0);
  if (Array.isArray(pruned)) {
    return {
      kind: 'gh',
      prunedKeys,
      totalItems: pruned.length,
      omittedItems: Math.max(0, pruned.length - maxItems),
      data: pruned.slice(0, maxItems),
    };
  }
  return {
    kind: 'gh',
    prunedKeys,
    data: pruned,
  };
}

/**
 * Dispatch to the structured summarizer matching a named wrap preset, if any.
 */
export function summarizeWrapPreset(presetName, text, opts = {}) {
  switch (presetName) {
    case 'typecheck':
    case 'bun-check':
      return summarizeTypecheckOutput(text, opts);
    case 'vite-build':
      return summarizeViteBuildOutput(text, opts);
    case 'biome':
      return summarizeBiomeOutput(text, opts);
    case 'fly-logs':
      return summarizeFlyLogsOutput(text, opts);
    case 'gh':
      return summarizeGhJsonOutput(text, opts);
    default:
      return null;
  }
}
