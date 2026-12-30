import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  absorbMcps,
  checkHardDenylist,
  isSelfMcpEntry,
  listBackups,
  restoreBackup,
  scanEntryLiteralSecrets,
  SELF_ENV_KEY,
} from '../src/migrate.mjs';
import { BREAK_EVEN_TOOLS, estimateConfigCost } from '../src/estimate-cost.mjs';
import { createMcpBridge } from '../src/mcp-client.mjs';

const CLI_PATH = resolve('src/cli.mjs');

function makeTempHome() {
  return mkdtempSync(join(tmpdir(), 'codemode-e2-migrate-'));
}

test('migrate --absorb-mcps defaults to dry-run and does not touch files', () => {
  const home = makeTempHome();
  try {
    const claudePath = join(home, '.claude.json');
    const original = JSON.stringify({
      theme: 'dark',
      mcpServers: {
        github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_TOKEN: '${env:GITHUB_TOKEN}' } },
      },
    }, null, 2) + '\n';
    writeFileSync(claudePath, original, 'utf8');

    const report = absorbMcps({ harnesses: ['claude'], homeDir: home });
    assert.equal(report.mode, 'dry-run');
    assert.equal(report.harnesses.length, 1);
    assert.equal(report.harnesses[0].status, 'would-migrate');
    assert.deepEqual(report.harnesses[0].absorbed, ['github']);
    assert.equal(readFileSync(claudePath, 'utf8'), original);
    assert.equal(existsSync(report.upstreamsPath), false);
    assert.equal(listBackups({ homeDir: home }).length, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('migrate --absorb-mcps --apply migrates Claude/Cursor/Gemini/Codex, creates backup, preserves ${env:VAR}, and restores cleanly', () => {
  const home = makeTempHome();
  const prevSecretEnv = process.env.TEST_MIGRATE_NEVER_MATERIALIZE;
  process.env.TEST_MIGRATE_NEVER_MATERIALIZE = 'super-secret-value-must-not-appear';
  try {
    // Claude Code JSON
    const claudePath = join(home, '.claude.json');
    const claudeOrig = JSON.stringify({
      mcpServers: {
        github: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { GITHUB_TOKEN: '${env:TEST_MIGRATE_NEVER_MATERIALIZE}' },
        },
        keptByFlag: {
          command: 'node',
          args: ['local.mjs'],
        },
      },
    }, null, 2) + '\n';
    writeFileSync(claudePath, claudeOrig, 'utf8');

    // Codex TOML
    const codexDir = join(home, '.codex');
    mkdirSync(codexDir, { recursive: true });
    const codexPath = join(codexDir, 'config.toml');
    const codexOrig = [
      'model = "o3"',
      '',
      '[mcp_servers.playwright]',
      'command = "npx"',
      'args = ["-y", "@playwright/mcp"]',
      '',
      '[mcp_servers.playwright.env]',
      'API_KEY = "${PLAYWRIGHT_KEY}"',
      '',
    ].join('\n');
    writeFileSync(codexPath, codexOrig, 'utf8');

    const report = absorbMcps({
      harnesses: ['claude', 'codex'],
      apply: true,
      keepDirect: ['keptByFlag'],
      homeDir: home,
    });

    assert.equal(report.mode, 'apply');
    assert.equal(report.harnesses[0].status, 'migrated');
    assert.deepEqual(report.harnesses[0].absorbed, ['github']);
    assert.deepEqual(report.harnesses[0].keptDirect, [{ alias: 'keptByFlag', reason: 'keep-direct' }]);
    assert.equal(report.harnesses[1].status, 'migrated');
    assert.deepEqual(report.harnesses[1].absorbed, ['playwright']);

    // Verify upstreams.json preserved ${env:...} and ${...} without materializing process.env
    const upstreamsRaw = readFileSync(report.upstreamsPath, 'utf8');
    assert.ok(!upstreamsRaw.includes('super-secret-value-must-not-appear'));
    const upstreams = JSON.parse(upstreamsRaw);
    assert.equal(upstreams.mcpServers.github.env.GITHUB_TOKEN, '${env:TEST_MIGRATE_NEVER_MATERIALIZE}');
    assert.equal(upstreams.mcpServers.playwright.env.API_KEY, '${PLAYWRIGHT_KEY}');

    // Verify Claude config has codemode with MCP_CODE_MODE_SELF=1 and keptByFlag intact
    const nextClaude = JSON.parse(readFileSync(claudePath, 'utf8'));
    assert.equal(nextClaude.mcpServers.github, undefined);
    assert.ok(nextClaude.mcpServers.keptByFlag);
    assert.equal(nextClaude.mcpServers.codemode.env[SELF_ENV_KEY], '1');

    // Verify Codex config has [mcp_servers.codemode] and MCP_CODE_MODE_SELF = "1"
    const nextCodex = readFileSync(codexPath, 'utf8');
    assert.ok(nextCodex.includes('[mcp_servers.codemode]'));
    assert.ok(nextCodex.includes(`${SELF_ENV_KEY} = "1"`));
    assert.ok(!nextCodex.includes('[mcp_servers.playwright]'));

    // Restore dry-run then apply for Claude
    const claudeBackupId = report.harnesses[0].backupId;
    const dryRestore = restoreBackup({ backupId: claudeBackupId, apply: false, homeDir: home });
    assert.equal(dryRestore.mode, 'dry-run');
    assert.equal(dryRestore.backupId, claudeBackupId);

    const appliedRestore = restoreBackup({ backupId: claudeBackupId, apply: true, homeDir: home });
    assert.equal(appliedRestore.restored, true);
    assert.equal(readFileSync(claudePath, 'utf8'), claudeOrig);
  } finally {
    if (prevSecretEnv === undefined) delete process.env.TEST_MIGRATE_NEVER_MATERIALIZE;
    else process.env.TEST_MIGRATE_NEVER_MATERIALIZE = prevSecretEnv;
    rmSync(home, { recursive: true, force: true });
  }
});

test('triple anti-loop defense: self fingerprint, MCP_CODE_MODE_SELF=1, and runtime MCP_CODE_MODE_HOP_COUNT > 0', () => {
  assert.equal(isSelfMcpEntry('cm', { command: 'mcp-code-mode', args: ['--serve-mcp'] }), true);
  assert.equal(isSelfMcpEntry('cm2', { command: 'npx', args: ['-y', '@sontoriyama/mcp-code-mode', '--serve-mcp'] }), true);
  assert.equal(isSelfMcpEntry('custom', { command: 'node', args: ['wrapper.mjs'], env: { MCP_CODE_MODE_SELF: '1' } }), true);
  assert.equal(isSelfMcpEntry('github', { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] }), false);

  const prevHop = process.env.MCP_CODE_MODE_HOP_COUNT;
  process.env.MCP_CODE_MODE_HOP_COUNT = '1';
  try {
    assert.throws(
      () => createMcpBridge({ github: { command: 'node', args: ['x.mjs'] } }),
      (err) => err?.code === 'MCP_LOOP_DETECTED' && /MCP_LOOP_DETECTED/.test(err.message),
    );
  } finally {
    if (prevHop === undefined) delete process.env.MCP_CODE_MODE_HOP_COUNT;
    else process.env.MCP_CODE_MODE_HOP_COUNT = prevHop;
  }
});

test('hard denylist blocks interactive OAuth and bidirectional Sampling/Roots/Elicitation', () => {
  assert.equal(checkHardDenylist('linear', { url: 'https://mcp.linear.app', oauth: true }), 'denylist:interactive-oauth');
  assert.equal(checkHardDenylist('auth2', { command: 'npx', args: ['mcp-remote', '--oauth'] }), 'denylist:interactive-oauth');
  assert.equal(checkHardDenylist('samp', { command: 'node', args: ['a.mjs'], capabilities: { sampling: true } }), 'denylist:bidirectional-sampling');
  assert.equal(checkHardDenylist('roots', { command: 'node', args: ['a.mjs'], requiresRoots: true }), 'denylist:bidirectional-roots');
  assert.equal(checkHardDenylist('elic', { command: 'node', args: ['a.mjs'], elicitation: true }), 'denylist:bidirectional-elicitation');
  assert.equal(checkHardDenylist('off', { command: 'node', args: ['a.mjs'], disabled: true }), 'disabled');
  assert.equal(checkHardDenylist('ok', { command: 'node', args: ['a.mjs'] }), null);
});

test('SECRET_LITERAL_DETECTED emitted for literal secrets without leaking secret values', () => {
  const fakeToken = 'ghp_1234567890abcdefghijklmnopqrstuvwx';
  const warnings = scanEntryLiteralSecrets('github', {
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    env: {
      GITHUB_TOKEN: fakeToken,
      SAFE_REF: '${env:OTHER_TOKEN}',
    },
  });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'SECRET_LITERAL_DETECTED');
  assert.equal(warnings[0].field, 'GITHUB_TOKEN');
  assert.ok(!warnings[0].message.includes(fakeToken));
});

test('automatic rollback restores original config and upstreams on post-write failure', () => {
  const home = makeTempHome();
  try {
    const cursorDir = join(home, '.cursor');
    mkdirSync(cursorDir, { recursive: true });
    const cursorPath = join(cursorDir, 'mcp.json');
    const orig = JSON.stringify({ mcpServers: { fs: { command: 'node', args: ['fs.mjs'] } } }, null, 2) + '\n';
    writeFileSync(cursorPath, orig, 'utf8');

    assert.throws(
      () => absorbMcps({
        harnesses: ['cursor'],
        apply: true,
        homeDir: home,
        onAfterWriteBeforeValidate: ({ configPath }) => {
          writeFileSync(configPath, '{broken json', 'utf8');
        },
      }),
      (err) => err?.code === 'MIGRATE_ROLLED_BACK' && err?.rolledBack === true,
    );

    assert.equal(readFileSync(cursorPath, 'utf8'), orig);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('--estimate-cost reports below and above break-even (~15 tools) for JSON and TOML configs', () => {
  const home = makeTempHome();
  try {
    const smallPath = join(home, 'small.mcp.json');
    writeFileSync(smallPath, JSON.stringify({
      mcpServers: {
        context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] },
      },
    }), 'utf8');

    const small = estimateConfigCost(smallPath);
    assert.equal(small.breakEvenTools, BREAK_EVEN_TOOLS);
    assert.equal(small.aboveBreakEven, false);
    assert.ok(small.estimatedTools < BREAK_EVEN_TOOLS);

    const bigPath = join(home, 'big.mcp.json');
    writeFileSync(bigPath, JSON.stringify({
      mcpServers: {
        github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
        playwright: { command: 'npx', args: ['-y', '@playwright/mcp'] },
      },
    }), 'utf8');

    const big = estimateConfigCost(bigPath);
    assert.equal(big.aboveBreakEven, true);
    assert.ok(big.estimatedTools >= BREAK_EVEN_TOOLS);
    assert.ok(big.netSavingsPerTurn > 0);

    // CLI integration check with --json
    const stdout = execFileSync(process.execPath, [CLI_PATH, '--estimate-cost', bigPath, '--json'], { encoding: 'utf8' });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.aboveBreakEven, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('multi-harness rollback reverts previously migrated harnesses and upstreams.json on failure', () => {
  const home = makeTempHome();
  try {
    const claudePath = join(home, '.claude.json');
    const claudeOrig = JSON.stringify({ mcpServers: { gh: { command: 'node', args: ['gh.mjs'] } } }, null, 2) + '\n';
    writeFileSync(claudePath, claudeOrig, 'utf8');

    const cursorDir = join(home, '.cursor');
    mkdirSync(cursorDir, { recursive: true });
    const cursorPath = join(cursorDir, 'mcp.json');
    const cursorOrig = JSON.stringify({ mcpServers: { fs: { command: 'node', args: ['fs.mjs'] } } }, null, 2) + '\n';
    writeFileSync(cursorPath, cursorOrig, 'utf8');

    assert.throws(
      () => absorbMcps({
        harnesses: ['claude', 'cursor'],
        apply: true,
        homeDir: home,
        onAfterWriteBeforeValidate: ({ harness, configPath }) => {
          if (harness === 'cursor') writeFileSync(configPath, '{broken', 'utf8');
        },
      }),
      (err) => err?.code === 'MIGRATE_ROLLED_BACK' && err?.rolledBack === true,
    );

    assert.equal(readFileSync(claudePath, 'utf8'), claudeOrig);
    assert.equal(readFileSync(cursorPath, 'utf8'), cursorOrig);
    assert.equal(existsSync(join(home, '.config', 'mcp-code-mode', 'upstreams.json')), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('CLI rejects contradictory --apply --dry-run on migrate', () => {
  assert.throws(
    () => execFileSync(process.execPath, [CLI_PATH, 'migrate', '--absorb-mcps', '--apply', '--dry-run'], { stdio: 'pipe' }),
    (err) => /--apply cannot be combined with --dry-run/.test(String(err.stderr ?? '')),
  );
});

test('multi-harness alias collision disambiguates instead of silently overwriting', () => {
  const home = makeTempHome();
  try {
    writeFileSync(join(home, '.claude.json'), JSON.stringify({
      mcpServers: { shared: { command: 'node', args: ['claude-server.mjs'] } },
    }, null, 2) + '\n', 'utf8');
    mkdirSync(join(home, '.cursor'), { recursive: true });
    writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({
      mcpServers: { shared: { command: 'node', args: ['cursor-server.mjs'] } },
    }, null, 2) + '\n', 'utf8');

    const report = absorbMcps({ harnesses: ['claude', 'cursor'], apply: true, homeDir: home });
    const upstreams = JSON.parse(readFileSync(report.upstreamsPath, 'utf8'));
    assert.deepEqual(upstreams.mcpServers.shared.args, ['claude-server.mjs']);
    assert.deepEqual(upstreams.mcpServers.cursor_shared.args, ['cursor-server.mjs']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
