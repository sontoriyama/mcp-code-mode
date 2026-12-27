import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectedTargets, KNOWN_MCP_TARGETS, setupMcpEntries, targetPath } from '../src/setup.mjs';
import { listSpills } from '../src/spill.mjs';
import { computeRunSavings, readLocalSavingsSummary, recordLocalSavings } from '../src/telemetry.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN_MJS = join(REPO_ROOT, 'src', 'run.mjs');

function runNode(args, { cwd, env } = {}) {
  const res = spawnSync(process.execPath, [RUN_MJS, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 20000,
  });
  return {
    status: res.status ?? 1,
    stdout: String(res.stdout ?? ''),
    stderr: String(res.stderr ?? ''),
  };
}

function cliEnv(extra = {}) {
  const env = { ...process.env };
  delete env.CODEMODE_TELEMETRY_FILE;
  delete env.CODEMODE_TELEMETRY_DIR;
  delete env.CODEMODE_NO_TELEMETRY;
  delete env.CODEMODE_TELEMETRY;
  delete env.CODEMODE_OUT_DIR;
  delete env.CODEMODE_QUIET;
  delete env.CODEMODE_SAVINGS_SUMMARY;
  delete env.CODEMODE_SANDBOX;
  return { ...env, ...extra };
}

function seedRun(env, cwd) {
  recordLocalSavings(computeRunSavings({
    toolCalls: 2,
    compact: true,
    fullBytes: 2000,
    shownBytes: 500,
    spillBytes: 0,
  }), { cwd, env, now: () => '2026-12-27T09:00:00.000Z' });
}

test('R11e-fixes S1: stats|gain --help and --help stats|gain print the stats help text', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r11e-fixes-help-'));
  try {
    const env = cliEnv({ CODEMODE_TELEMETRY_DIR: join(root, 't') });
    for (const args of [['stats', '--help'], ['gain', '--help'], ['--help', 'stats'], ['--help', 'gain']]) {
      const res = runNode(args, { cwd: root, env });
      assert.equal(res.status, 0, args.join(' '));
      assert.equal(res.stderr, '', args.join(' '));
      assert.match(res.stdout, /^usage: mcp-code-mode stats\|gain \[--json\]/, args.join(' '));
      assert.match(res.stdout, /--json\s+Print the same report as canonical JSON/, args.join(' '));
      assert.doesNotMatch(res.stdout, /cannot be combined/, args.join(' '));
    }
    // Prior behavior: other mode flags combined with stats still fail as CLI errors.
    const version = runNode(['stats', '--version'], { cwd: root, env });
    assert.equal(version.status, 2);
    assert.match(version.stderr, /stats cannot be combined with --version/);
    const doctor = runNode(['stats', '--doctor'], { cwd: root, env });
    assert.equal(doctor.status, 2);
    assert.match(doctor.stderr, /stats cannot be combined with --doctor/);
    // Plain --help is unchanged (short usage that documents stats).
    const plain = runNode(['--help'], { cwd: root, env });
    assert.equal(plain.status, 0);
    assert.match(plain.stdout, /mcp-code-mode stats\|gain \[--json\]/);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R11e-fixes S2: inherited CODEMODE_SANDBOX does not reject stats; explicit --sandbox does', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r11e-fixes-sandbox-'));
  try {
    const env = cliEnv({ CODEMODE_TELEMETRY_DIR: join(root, 't'), CODEMODE_SANDBOX: 'quickjs' });
    seedRun(env, root);
    const res = runNode(['stats', '--json'], { cwd: root, env });
    assert.equal(res.status, 0);
    assert.equal(res.stderr, '');
    assert.equal(JSON.parse(res.stdout).enabled, true);

    const explicit = runNode(['stats', '--sandbox', 'quickjs'], { cwd: root, env });
    assert.equal(explicit.status, 2);
    assert.match(explicit.stderr, /--sandbox cannot be combined with stats/);
    const explicitEquals = runNode(['stats', '--sandbox=quickjs'], { cwd: root, env });
    assert.equal(explicitEquals.status, 2);
    assert.match(explicitEquals.stderr, /--sandbox cannot be combined with stats/);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R11e-fixes S3: stats read path lists managed spill dirs without chmodding them', { skip: process.platform === 'win32' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r11e-fixes-readonly-'));
  try {
    const spillRoot = join(root, 'spill-root');
    const spillLeaf = join(spillRoot, 'cwdhash');
    mkdirSync(spillLeaf, { recursive: true, mode: 0o755 });
    chmodSync(spillRoot, 0o755);
    chmodSync(spillLeaf, 0o755);
    writeFileSync(join(spillLeaf, 'prog-111111111111-1-aaaaaaaa.json'), '{"ok":true}\n');

    const config = { outDir: spillLeaf, rootDir: spillRoot, isManagedTemp: true };
    const listed = listSpills(config);
    assert.equal(listed.length, 1);
    assert.equal(statSync(spillRoot).mode & 0o777, 0o755, 'listSpills must not repair root permissions');
    assert.equal(statSync(spillLeaf).mode & 0o777, 0o755, 'listSpills must not repair leaf permissions');

    // The stats read path (readLocalSavingsSummary -> listSpills) keeps the same no-side-effect contract.
    const telemetryFile = join(root, 'store.json');
    const summary = readLocalSavingsSummary({
      outDir: config,
      env: { CODEMODE_TELEMETRY_FILE: telemetryFile },
      cwd: root,
    });
    assert.equal(summary.spill.currentFiles, 1);
    assert.equal(statSync(spillRoot).mode & 0o777, 0o755, 'stats must not chmod the spill root');
    assert.equal(statSync(spillLeaf).mode & 0o777, 0o755, 'stats must not chmod the spill dir');
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R11e-fixes S4: spill.truncated labels live counts as a lower bound', { timeout: 60000 }, () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r11e-fixes-truncated-'));
  try {
    const workspace = join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const telemetryFile = join(root, 'store.json');
    seedRun({ CODEMODE_TELEMETRY_FILE: telemetryFile }, workspace);

    const bigOut = join(root, 'big-spills');
    mkdirSync(bigOut, { recursive: true });
    for (let i = 0; i < 501; i += 1) {
      writeFileSync(join(bigOut, `prog-111111111111-${i}-aaaaaaaa.json`), '{"ok":true}\n');
    }
    const bigEnv = cliEnv({ CODEMODE_TELEMETRY_FILE: telemetryFile, CODEMODE_OUT_DIR: bigOut });

    const human = runNode(['stats'], { cwd: workspace, env: bigEnv });
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /500 files,[^\n]*live \(lower bound: spill scan capped at 500 files\)/);

    const json = runNode(['stats', '--json'], { cwd: workspace, env: bigEnv });
    assert.equal(json.status, 0, json.stderr);
    const report = JSON.parse(json.stdout);
    assert.equal(report.spill.truncated, true);
    assert.equal(report.spill.currentFiles, 500);

    const smallOut = join(root, 'small-spills');
    mkdirSync(smallOut, { recursive: true });
    writeFileSync(join(smallOut, 'prog-111111111111-1-aaaaaaaa.json'), '{"ok":true}\n');
    const smallEnv = cliEnv({ CODEMODE_TELEMETRY_FILE: telemetryFile, CODEMODE_OUT_DIR: smallOut });
    const smallHuman = runNode(['stats'], { cwd: workspace, env: smallEnv });
    assert.equal(smallHuman.status, 0, smallHuman.stderr);
    assert.doesNotMatch(smallHuman.stdout, /lower bound/);
    const smallJson = runNode(['stats', '--json'], { cwd: workspace, env: smallEnv });
    assert.equal(JSON.parse(smallJson.stdout).spill.truncated, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R11e-fixes S5: setup target gentle-shell writes ~/.gentle-shell/agent/mcp.json', () => {
  const home = mkdtempSync(join(tmpdir(), 'cm-r11e-fixes-setup-'));
  try {
    const spec = KNOWN_MCP_TARGETS.find((t) => t.id === 'gentle-shell');
    assert.ok(spec, 'gentle-shell must be registered in KNOWN_MCP_TARGETS');
    const expected = join(home, '.gentle-shell', 'agent', 'mcp.json');
    assert.equal(targetPath(spec, home), expected);

    mkdirSync(join(home, '.gentle-shell'), { recursive: true });
    assert.ok(detectedTargets(home).map((t) => t.id).includes('gentle-shell'), 'an existing ~/.gentle-shell must be detected');

    const out = setupMcpEntries({ command: process.execPath, agents: ['gentle-shell'], homeDir: home });
    assert.equal(out.ok, true);
    assert.equal(out.results.length, 1);
    assert.equal(out.results[0].target, 'gentle-shell');
    assert.equal(out.results[0].status, 'created');
    assert.ok(existsSync(expected), 'gentle-shell mcp.json must be written');
    assert.equal(readFileSync(expected, 'utf8').includes('"codemode"'), true);
    const parsed = JSON.parse(readFileSync(expected, 'utf8'));
    assert.ok(parsed.mcpServers?.codemode, 'entry must live under mcpServers.codemode');
    assert.equal(existsSync(join(home, '.pi', 'agent', 'mcp.json')), false, 'gentle-shell must not touch the Pi home');

    const again = setupMcpEntries({ command: process.execPath, agents: ['gentle-shell'], homeDir: home });
    assert.equal(again.results[0].status, 'up-to-date');
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
