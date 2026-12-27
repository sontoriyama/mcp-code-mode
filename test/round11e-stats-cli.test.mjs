import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeRunSavings, recordLocalSavings } from '../src/telemetry.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN_MJS = join(REPO_ROOT, 'src', 'run.mjs');
const CLI_MJS = join(REPO_ROOT, 'src', 'cli.mjs');

function runNode(script, args, { cwd, env, input } = {}) {
  const res = spawnSync(process.execPath, [script, ...args], {
    cwd,
    env,
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 20000,
  });
  const spawnFailure = res.error
    ? `\n[runNode error] ${res.error.message}`
    : (res.signal ? `\n[runNode signal] ${res.signal}` : '');
  return {
    status: res.status ?? 1,
    stdout: String(res.stdout ?? ''),
    stderr: `${String(res.stderr ?? '')}${spawnFailure}`,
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
  return { ...env, ...extra };
}

function seedTwoRuns(env, cwd) {
  recordLocalSavings(computeRunSavings({
    toolCalls: 5,
    compact: true,
    fullBytes: 10000,
    shownBytes: 2000,
    cacheStats: { hits: 3, misses: 1 },
    spillBytes: 4096,
  }), { cwd, env, now: () => '2026-12-27T01:00:00.000Z' });
  recordLocalSavings(computeRunSavings({
    toolCalls: 3,
    compact: false,
    fullBytes: 5000,
    shownBytes: 5000,
    cacheStats: { hits: 0, misses: 2 },
    spillBytes: 0,
  }), { cwd, env, now: () => '2026-12-27T01:05:00.000Z' });
}

test('R11e S1/S7: CLI stats and gain alias, --json, and cli.mjs fast path parity with run.mjs', { timeout: 120000 }, () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r11e-cli-'));
  try {
    const workspace = join(root, 'workspace');
    const telemetryDir = join(root, 'telemetry');
    mkdirSync(workspace, { recursive: true });
    const env = cliEnv({ CODEMODE_TELEMETRY_DIR: telemetryDir });
    seedTwoRuns(env, workspace);

    const stats = runNode(RUN_MJS, ['stats'], { cwd: workspace, env });
    assert.equal(stats.status, 0);
    assert.match(stats.stdout, /^mcp-code-mode stats - local savings summary/);
    assert.match(stats.stdout, /Scope      local/);
    assert.match(stats.stdout, /Tracked savings \(upper bound\)  11\.8 KB \(~3,024 tokens/);

    const gain = runNode(RUN_MJS, ['gain'], { cwd: workspace, env });
    assert.equal(gain.status, 0);
    assert.equal(gain.stdout, stats.stdout);

    const jsonRun = runNode(RUN_MJS, ['stats', '--json'], { cwd: workspace, env });
    assert.equal(jsonRun.status, 0);
    const parsed = JSON.parse(jsonRun.stdout);
    assert.equal(parsed.enabled, true);
    assert.equal(parsed.runs, 2);
    assert.equal(parsed.savings.estimatedTokens, 3024);

    // src/cli.mjs dispatches stats/gain through run.mjs byte-for-byte (never the --hook-eval fast path).
    const fastHuman = runNode(CLI_MJS, ['stats'], { cwd: workspace, env });
    assert.equal(fastHuman.status, 0);
    assert.equal(fastHuman.stdout, stats.stdout);
    const fastJson = runNode(CLI_MJS, ['stats', '--json'], { cwd: workspace, env });
    assert.equal(fastJson.status, 0);
    assert.equal(fastJson.stdout, jsonRun.stdout);
    const fastGain = runNode(CLI_MJS, ['gain'], { cwd: workspace, env });
    assert.equal(fastGain.status, 0);
    assert.equal(fastGain.stdout, gain.stdout);

    // Bare --hook-eval still takes the fast path with identical results.
    const noisy = JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'npm test' },
    });
    const fastHook = runNode(CLI_MJS, ['--hook-eval', 'claude'], { cwd: workspace, env, input: noisy });
    const slowHook = runNode(RUN_MJS, ['--hook-eval', 'claude'], { cwd: workspace, env, input: noisy });
    assert.equal(fastHook.status, slowHook.status);
    assert.equal(fastHook.stdout, slowHook.stdout);
    assert.ok(fastHook.stdout.length > 0);

    // Enabled:false through the CLI both with human output and --json.
    const noTel = runNode(RUN_MJS, ['--no-telemetry', 'stats'], { cwd: workspace, env });
    assert.equal(noTel.status, 0);
    assert.match(noTel.stdout, /Savings telemetry is disabled \(scope: local\)\./);
    const noTelJson = runNode(RUN_MJS, ['stats', '--json', '--no-telemetry'], { cwd: workspace, env });
    assert.equal(noTelJson.status, 0);
    assert.equal(JSON.parse(noTelJson.stdout).enabled, false);
    const offEnv = runNode(RUN_MJS, ['stats', '--json'], {
      cwd: workspace,
      env: cliEnv({ CODEMODE_TELEMETRY_DIR: telemetryDir, CODEMODE_TELEMETRY: 'off' }),
    });
    assert.equal(offEnv.status, 0);
    assert.equal(JSON.parse(offEnv.stdout).enabled, false);

    // Validation: stats takes no positional arguments and rejects runtime-only flags.
    const bad = runNode(RUN_MJS, ['stats', 'extra'], { cwd: workspace, env });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /stats does not take positional arguments/);
    for (const args of [['stats', '--policy', 'readonly'], ['stats', '--sandbox', 'quickjs'], ['stats', '--mcp-config', 'x.json'], ['stats', '--spill-dir', 'x'], ['stats', '--no-cache']]) {
      const rejected = runNode(RUN_MJS, args, { cwd: workspace, env });
      assert.equal(rejected.status, 2, args.join(' '));
      assert.match(rejected.stderr, /cannot be combined with stats/);
    }
    const fastBad = runNode(CLI_MJS, ['stats', '--policy', 'readonly'], { cwd: workspace, env });
    assert.equal(fastBad.status, 2);
    assert.match(fastBad.stderr, /cannot be combined with stats/);

    // CODEMODE_TELEMETRY_FILE points stats at an explicit single store.
    const explicitFile = join(root, 'explicit', 'store.json');
    recordLocalSavings(computeRunSavings({ toolCalls: 2, compact: true, fullBytes: 2000, shownBytes: 500 }), {
      cwd: workspace,
      env: {},
      filePath: explicitFile,
      now: () => '2026-12-27T03:00:00.000Z',
    });
    const fileRun = runNode(RUN_MJS, ['stats', '--json'], {
      cwd: workspace,
      env: cliEnv({ CODEMODE_TELEMETRY_FILE: explicitFile }),
    });
    assert.equal(fileRun.status, 0);
    const fileReport = JSON.parse(fileRun.stdout);
    assert.equal(fileReport.file, explicitFile);
    assert.equal(fileReport.runs, 1);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R11e S1 trap: stats rejects later mode flags instead of silently running them', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-r11e-precedence-'));
  try {
    const env = cliEnv({ CODEMODE_TELEMETRY_DIR: join(root, 't') });
    for (const args of [['stats', '--doctor'], ['stats', '--version'], ['stats', '--setup', '--dry-run'], ['stats', '--hook-eval', 'claude']]) {
      const res = runNode(RUN_MJS, args, { cwd: root, env });
      assert.equal(res.status, 2, args.join(' '));
      assert.match(res.stderr, /cannot be combined with/i, args.join(' '));
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R11e S1/S8: --help preserves existing command options while adding stats', () => {
  const res = spawnSync(process.execPath, [RUN_MJS, '--help'], { encoding: 'utf8', env: cliEnv() });
  assert.equal(res.status, 0);
  assert.match(res.stdout, /Verify\/execute signed WritePlan/);
  assert.match(res.stdout, /init \[--agents <csv\|all>\] \[--enforce-mode deny\|rewrite\]/);
  assert.match(res.stdout, /--install-skill <target\|all> \[--force\].*antigravity, commandcode, pig, muse/);
  assert.match(res.stdout, /mcp-code-mode stats\|gain \[--json\]/);
  assert.ok(res.stdout.length <= 2400, `--help output is ${res.stdout.length} chars (limit 2400)`);
});
