#!/usr/bin/env node
// Verify supply-chain manifest invariants and `npm pack --dry-run --json` tarball hygiene.
// Fails closed on weak/missing engines.node, missing provenance config, accidental runtime
// dependencies, lifecycle install hooks, or residual/unlisted files in the packed tarball.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MIN_ALLOWED_NODE = [20, 10, 0];

const FORBIDDEN_LIFECYCLE_SCRIPTS = [
  'preinstall',
  'install',
  'postinstall',
  'preuninstall',
  'uninstall',
  'postuninstall',
  'prepare',
  'prepublish',
  'prepack',
  'postpack',
];

const ALLOWED_ROOT_FILES = new Set([
  'package.json',
  'README.md',
  'CHANGELOG.md',
  'SECURITY.md',
  'LICENSE',
  'SKILL.md',
  'server.json',
  'types.d.ts',
  'gemini-extension.json',
]);

// Explicit dotfile allowlist: these manifests are packed by design; every other
// dotfile or dot-directory (.env.local, docs/.DS_Store, .git, ...) stays forbidden.
const ALLOWED_DOT_FILES = new Set([
  '.claude-plugin/plugin.json',
  '.claude-plugin/marketplace.json',
]);

const ALLOWED_DIR_PREFIXES = [
  'src/',
  'schemas/',
  'examples/',
  'docs/',
  'skills/',
];

const REQUIRED_TARBALL_FILES = [
  'package.json',
  'README.md',
  'LICENSE',
  'SECURITY.md',
  'SKILL.md',
  'types.d.ts',
  'src/run.mjs',
  'src/lib.mjs',
  'docs/security-threat-model.md',
  'gemini-extension.json',
  '.claude-plugin/plugin.json',
  '.claude-plugin/marketplace.json',
];

const DOTFILE_PATH_RE = /(^|\/)\./;

const FORBIDDEN_PATH_RES = [
  DOTFILE_PATH_RE, // dotfiles and dot-directories (.env, .DS_Store, .git, .agent, etc.)
  /(^|\/)node_modules(\/|$)/i,
  /\.(ndjson|log|tgz|tar|gz|zip|db|sqlite|bak|tmp|orig|rej|swp)$/i,
  /(^|\/)(respuesta-|ultima_respuesta|DIFF-|Thumbs\.db)/i,
];

function parseSemverTriplet(raw, label) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(String(raw ?? '').trim());
  if (!m) throw new Error(`invalid ${label} semver "${raw}"`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function validatePackageManifest(pkg, runtimeNodeVersion = process.versions.node) {
  if (!pkg || typeof pkg !== 'object') {
    throw new Error('package.json must be a JSON object');
  }
  const engineSpec = pkg.engines?.node;
  if (typeof engineSpec !== 'string') {
    throw new Error('package.json must declare a strict engines.node range (e.g. ">=20.10.0" or ">=20.10.0 <25.0.0")');
  }
  const engineMatch = /^>=(\d+\.\d+\.\d+)(?:\s+(<=?)(\d+\.\d+\.\d+))?$/.exec(engineSpec.trim());
  if (!engineMatch) {
    throw new Error(`engines.node ("${engineSpec}") must be an exact floor ">=X.Y.Z" or bounded range ">=X.Y.Z <A.B.C" without wildcards`);
  }
  const declaredFloor = parseSemverTriplet(engineMatch[1], 'engines.node');
  if (compareSemver(declaredFloor, MIN_ALLOWED_NODE) < 0) {
    throw new Error(`engines.node ("${engineSpec}") cannot be lower than >=${MIN_ALLOWED_NODE.join('.')}`);
  }
  const upperOp = engineMatch[2] ?? null;
  const declaredCeiling = engineMatch[3] ? parseSemverTriplet(engineMatch[3], 'engines.node upper bound') : null;
  if (declaredCeiling) {
    const cmpBounds = compareSemver(declaredFloor, declaredCeiling);
    if ((upperOp === '<' && cmpBounds >= 0) || (upperOp === '<=' && cmpBounds > 0)) {
      throw new Error(`engines.node ("${engineSpec}") has an empty or inverted range`);
    }
  }
  const activeRuntime = parseSemverTriplet(runtimeNodeVersion, 'process.versions.node');
  if (compareSemver(activeRuntime, declaredFloor) < 0) {
    throw new Error(`Node.js runtime ${runtimeNodeVersion} does not satisfy engines.node (${engineSpec})`);
  }
  if (declaredCeiling) {
    const cmpCeiling = compareSemver(activeRuntime, declaredCeiling);
    if ((upperOp === '<' && cmpCeiling >= 0) || (upperOp === '<=' && cmpCeiling > 0)) {
      throw new Error(`Node.js runtime ${runtimeNodeVersion} does not satisfy engines.node (${engineSpec})`);
    }
  }

  for (const field of ['dependencies', 'optionalDependencies']) {
    const val = pkg[field];
    if (val !== undefined && (typeof val !== 'object' || val === null || Object.keys(val).length > 0)) {
      throw new Error(`package.json must have zero runtime dependencies (found non-empty "${field}")`);
    }
  }
  for (const field of ['bundledDependencies', 'bundleDependencies']) {
    const val = pkg[field];
    if (val !== undefined && (!Array.isArray(val) || val.length > 0)) {
      throw new Error(`package.json must not bundle dependencies (found "${field}")`);
    }
  }

  const scripts = pkg.scripts ?? {};
  for (const hook of FORBIDDEN_LIFECYCLE_SCRIPTS) {
    if (Object.hasOwn(scripts, hook)) {
      throw new Error(`forbidden lifecycle script "${hook}" found in package.json`);
    }
  }

  if (pkg.publishConfig?.access !== 'public') {
    throw new Error('package.json must set publishConfig.access = "public"');
  }
  if (pkg.publishConfig?.provenance !== true) {
    throw new Error('package.json must set publishConfig.provenance = true for OIDC SLSA provenance');
  }
}

export function validatePackTarballEntries(packEntry) {
  if (!packEntry || typeof packEntry !== 'object' || !Array.isArray(packEntry.files) || packEntry.files.length === 0) {
    throw new Error('npm pack --dry-run --json returned no file entries');
  }
  if (Array.isArray(packEntry.bundled) && packEntry.bundled.length > 0) {
    throw new Error(`unexpected bundled dependencies in tarball: ${packEntry.bundled.join(', ')}`);
  }

  const seenPaths = new Set();
  for (const item of packEntry.files) {
    const p = String(item?.path ?? '')
      .replace(/\\/g, '/')
      .replace(/^\.\//, '')
      .replace(/\/{2,}/g, '/');
    if (!p) throw new Error('empty file path in npm pack output');
    seenPaths.add(p);

    for (const re of FORBIDDEN_PATH_RES) {
      // Only the dotfile rule is relaxed for the exact allow-listed plugin manifests.
      const allowedDot = re === DOTFILE_PATH_RE && ALLOWED_DOT_FILES.has(p);
      if (re.test(p) && !allowedDot) {
        throw new Error(`forbidden residual or sensitive file in tarball: "${p}"`);
      }
    }

    const allowed =
      ALLOWED_ROOT_FILES.has(p) ||
      ALLOWED_DOT_FILES.has(p) ||
      ALLOWED_DIR_PREFIXES.some((prefix) => p.startsWith(prefix));
    if (!allowed) {
      throw new Error(`unlisted file outside package allowlist in tarball: "${p}"`);
    }
  }

  for (const reqPath of REQUIRED_TARBALL_FILES) {
    if (!seenPaths.has(reqPath)) {
      throw new Error(`required package file missing from tarball: "${reqPath}"`);
    }
  }
}

function execNpmPackDryRunJson(cwd = ROOT) {
  const npmExecPath = process.env.npm_execpath;
  let res;
  if (npmExecPath && existsSync(npmExecPath) && /\.[cm]?js$/i.test(npmExecPath)) {
    res = spawnSync(process.execPath, [npmExecPath, 'pack', '--dry-run', '--json'], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
    });
  } else {
    const winNpmCli = resolve(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
    if (process.platform === 'win32' && existsSync(winNpmCli)) {
      res = spawnSync(process.execPath, [winNpmCli, 'pack', '--dry-run', '--json'], {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
      });
    } else if (process.platform === 'win32') {
      res = spawnSync('cmd.exe', ['/d', '/s', '/c', 'npm pack --dry-run --json'], {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
      });
    } else {
      res = spawnSync('npm', ['pack', '--dry-run', '--json'], {
        cwd,
        encoding: 'utf8',
      });
    }
  }
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`npm pack --dry-run --json failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  }
  const stdout = String(res.stdout ?? '').trim();
  // npm <=10 prints an array of pack entries; npm 11 prints an object keyed by package name.
  // CLI chatter before the JSON (an '[warn]' line, for instance) can shift the start, so try
  // every candidate opening bracket and keep the first value that really looks like a pack entry.
  // Only line-initial brackets are candidates (bounded: at most 32 attempts, so a noisy
  // prefix cannot turn this into quadratic work), and a real pack entry must carry the
  // identity fields npm emits next to its file list.
  const starts = [];
  for (let i = 0; i < stdout.length && starts.length < 32; i += 1) {
    if (i !== 0 && stdout[i - 1] !== '\n') continue;
    const ch = stdout[i];
    if (ch === '[' || ch === '{') starts.push(i);
  }
  let entry = null;
  for (const start of starts) {
    if (entry !== null) break;
    try {
      const decoded = JSON.parse(stdout.slice(start));
      const entries = Array.isArray(decoded) ? decoded : Object.values(decoded ?? {});
      const found = entries.find(
        (c) => c && Array.isArray(c.files) && typeof c.name === 'string' && typeof c.entryCount === 'number'
      );
      if (found) entry = found;
    } catch {
      // not the JSON payload; keep scanning
    }
  }
  if (entry === null) {
    throw new Error(`unexpected npm pack --dry-run --json output: ${stdout.slice(0, 200)}`);
  }
  return entry;
}

export function runPackVerification({ cwd = ROOT } = {}) {
  const pkg = JSON.parse(readFileSync(resolve(cwd, 'package.json'), 'utf8'));
  validatePackageManifest(pkg);
  const packEntry = execNpmPackDryRunJson(cwd);
  validatePackTarballEntries(packEntry);
  return {
    ok: true,
    name: pkg.name,
    version: pkg.version,
    engines: pkg.engines,
    entryCount: packEntry.entryCount ?? packEntry.files.length,
    size: packEntry.size,
    unpackedSize: packEntry.unpackedSize,
    shasum: packEntry.shasum,
    integrity: packEntry.integrity,
  };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
  }
}

if (isDirectRun()) {
  try {
    const report = runPackVerification();
    console.log(JSON.stringify(report));
  } catch (err) {
    console.error(`[pack:check] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
