import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  absorbMcps,
  isSelfMcpEntry,
  listBackups,
  parseCodexTomlServers,
  restoreBackup,
} from '../src/migrate.mjs';
import { projectFetchDocument } from '../src/project.mjs';
import { resetCodeModeEnv } from './setup-env.mjs';

function makeTempHome(prefix = 'cm-r20-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeJson(path, obj) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

test('R20 migrate: pre-existing codemode self-entry in JSON allows dry-run, in-place apply, and exact restore', () => {
  const home = makeTempHome('cm-r20-json-');
  const backupDir = join(home, '.codemode-backups');
  const upstreamsPath = join(home, '.codemode', 'upstreams.json');
  const claudeConfig = join(home, '.claude.json');
  const original = {
    mcpServers: {
      codemode: {
        command: 'mcp-code-mode',
        args: ['--serve-mcp', '--catalog-limit', '0'],
        env: {
          MCP_CODE_MODE_SELF: '1',
          CUSTOM_FLAG: 'keep-me',
          BAD_NON_STRING: 123,
        },
      },
      github: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: { GITHUB_TOKEN: '${env:GITHUB_TOKEN}' },
      },
    },
  };
  writeJson(claudeConfig, original);
  const originalRaw = readFileSync(claudeConfig, 'utf8');

  try {
    const dry = absorbMcps({
      homeDir: home,
      backupDir,
      upstreamsPath,
      harnesses: ['claude'],
      apply: false,
    });
    assert.equal(dry.harnesses[0].status, 'would-migrate');
    assert.deepEqual(dry.harnesses[0].absorbed, ['github']);
    assert.deepEqual(dry.harnesses[0].keptDirect, [{ alias: 'codemode', reason: 'self-mcp-code-mode' }]);
    assert.equal(listBackups({ homeDir: home, backupDir }).length, 0);

    const applied = absorbMcps({
      homeDir: home,
      backupDir,
      upstreamsPath,
      harnesses: ['claude'],
      apply: true,
    });
    assert.equal(applied.harnesses[0].status, 'migrated');
    assert.deepEqual(applied.harnesses[0].absorbed, ['github']);
    assert.deepEqual(applied.harnesses[0].keptDirect, [{ alias: 'codemode', reason: 'self-mcp-code-mode' }]);

    const updated = JSON.parse(readFileSync(claudeConfig, 'utf8'));
    assert.deepEqual(Object.keys(updated.mcpServers), ['codemode']);
    assert.equal(updated.mcpServers.codemode.command, 'mcp-code-mode');
    assert.deepEqual(updated.mcpServers.codemode.args, ['--serve-mcp', '--mcp-config', upstreamsPath, '--catalog-limit', '0']);
    assert.equal(updated.mcpServers.codemode.env.MCP_CODE_MODE_SELF, '1');
    assert.equal(updated.mcpServers.codemode.env.CUSTOM_FLAG, 'keep-me');
    assert.equal('BAD_NON_STRING' in updated.mcpServers.codemode.env, false);

    const restored = restoreBackup({
      homeDir: home,
      backupDir,
      backupId: applied.harnesses[0].backupId,
      apply: true,
    });
    assert.equal(restored.restored, true);
    assert.equal(readFileSync(claudeConfig, 'utf8'), originalRaw);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('R20 migrate: pre-existing codemode self-entry in Codex TOML with comments and .env table updates cleanly and restores verbatim', () => {
  const home = makeTempHome('cm-r20-codex-');
  const backupDir = join(home, '.codemode-backups');
  const upstreamsPath = join(home, '.codemode', 'upstreams.json');
  const codexDir = join(home, '.codex');
  const codexConfig = join(codexDir, 'config.toml');
  mkdirSync(codexDir, { recursive: true });
  const originalToml = [
    '# User global Codex config',
    'model = "o3"',
    '',
    '[mcp_servers.codemode]',
    'command = "mcp-code-mode"',
    'args = ["--serve-mcp", "--catalog-limit", "0"]',
    '',
    '[mcp_servers.codemode.env]',
    'MCP_CODE_MODE_SELF = "1"',
    '',
    '# Upstream server to absorb',
    '[mcp_servers.docs]',
    'command = "npx"',
    'args = ["-y", "docs-mcp"]',
    '',
  ].join('\n');
  writeFileSync(codexConfig, originalToml, 'utf8');

  try {
    const dry = absorbMcps({
      homeDir: home,
      backupDir,
      upstreamsPath,
      harnesses: ['codex'],
      apply: false,
    });
    assert.equal(dry.harnesses[0].status, 'would-migrate');
    assert.deepEqual(dry.harnesses[0].absorbed, ['docs']);
    assert.deepEqual(dry.harnesses[0].keptDirect, [{ alias: 'codemode', reason: 'self-mcp-code-mode' }]);

    const applied = absorbMcps({
      homeDir: home,
      backupDir,
      upstreamsPath,
      harnesses: ['codex'],
      apply: true,
    });
    assert.equal(applied.harnesses[0].status, 'migrated');
    const updatedText = readFileSync(codexConfig, 'utf8');
    const parsed = parseCodexTomlServers(updatedText);
    assert.deepEqual(Object.keys(parsed.servers), ['codemode']);
    assert.equal(updatedText.match(/\[mcp_servers\.codemode\]/g)?.length, 1);
    assert.equal(updatedText.match(/\[mcp_servers\.codemode\.env\]/g)?.length, 1);
    assert.match(updatedText, /# User global Codex config/);
    assert.equal(parsed.servers.codemode.env.MCP_CODE_MODE_SELF, '1');

    restoreBackup({
      homeDir: home,
      backupDir,
      backupId: applied.harnesses[0].backupId,
      apply: true,
    });
    assert.equal(readFileSync(codexConfig, 'utf8'), originalToml);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('R20 migrate: noop without backup when only pre-existing codemode self-entry exists', () => {
  const home = makeTempHome('cm-r20-noop-');
  const backupDir = join(home, '.codemode-backups');
  const upstreamsPath = join(home, '.codemode', 'upstreams.json');
  const claudeConfig = join(home, '.claude.json');
  writeJson(claudeConfig, {
    mcpServers: {
      codemode: {
        command: 'mcp-code-mode',
        args: ['--serve-mcp', '--catalog-limit', '0'],
        env: { MCP_CODE_MODE_SELF: '1' },
      },
    },
  });
  const before = readFileSync(claudeConfig, 'utf8');

  try {
    const res = absorbMcps({
      homeDir: home,
      backupDir,
      upstreamsPath,
      harnesses: ['claude'],
      apply: true,
    });
    assert.equal(res.harnesses[0].status, 'noop');
    assert.equal(res.harnesses[0].backupId, null);
    assert.equal(res.harnesses[0].backupPath, null);
    assert.equal(listBackups({ homeDir: home, backupDir }).length, 0);
    assert.equal(existsSync(upstreamsPath), false);
    assert.equal(readFileSync(claudeConfig, 'utf8'), before);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('R20 migrate: isSelfMcpEntry rejects foreign server named codemode even with --serve-mcp', () => {
  assert.equal(
    isSelfMcpEntry('codemode', { command: 'node', args: ['/foreign/server.mjs', '--serve-mcp'] }),
    false,
  );
  assert.equal(
    isSelfMcpEntry('codemode', { command: 'custom-bin', args: ['--serve-mcp'] }),
    false,
  );
});

test('R20 migrate: foreign codemode with --serve-mcp is absorbed safely; non-absorbable or --keep-direct throws actionable MIGRATE_CONFLICT', () => {
  const home = makeTempHome('cm-r20-conflict-');
  const backupDir = join(home, '.codemode-backups');
  const upstreamsPath = join(home, '.codemode', 'upstreams.json');
  const claudeConfig = join(home, '.claude.json');

  try {
    // 1. Foreign server named codemode WITH --serve-mcp is NOT treated as self-entry,
    // is absorbed into upstreams.json, and its env does NOT leak onto the generated self-entry.
    writeJson(claudeConfig, {
      mcpServers: {
        codemode: {
          command: 'node',
          args: ['/foreign/server.mjs', '--serve-mcp'],
          env: { FOREIGN_SECRET_KEY: 'do-not-copy' },
        },
        docs: { command: 'npx', args: ['-y', 'docs-mcp'] },
      },
    });
    const absorbedRes = absorbMcps({
      homeDir: home,
      backupDir,
      upstreamsPath,
      harnesses: ['claude'],
      apply: true,
    });
    assert.equal(absorbedRes.harnesses[0].status, 'migrated');
    assert.deepEqual(absorbedRes.harnesses[0].absorbed, ['codemode', 'docs']);
    const upstreams = JSON.parse(readFileSync(upstreamsPath, 'utf8'));
    assert.deepEqual(upstreams.mcpServers.codemode.args, ['/foreign/server.mjs', '--serve-mcp']);
    const updatedClaude = JSON.parse(readFileSync(claudeConfig, 'utf8'));
    assert.equal(updatedClaude.mcpServers.codemode.command, 'mcp-code-mode');
    assert.equal('FOREIGN_SECRET_KEY' in updatedClaude.mcpServers.codemode.env, false);

    // 2. Non-absorbable foreign server named codemode (oauth/disabled) throws actionable MIGRATE_CONFLICT
    writeJson(claudeConfig, {
      mcpServers: {
        codemode: { command: 'npx', args: ['-y', '@acme/other-mcp'], oauth: true },
        docs: { command: 'npx', args: ['-y', 'docs-mcp'] },
      },
    });
    assert.throws(
      () => absorbMcps({ homeDir: home, backupDir, upstreamsPath, harnesses: ['claude'], apply: false }),
      (err) => err.code === 'MIGRATE_CONFLICT' && /rename or remove/i.test(err.message),
    );

    // 3. Real self-entry explicitly passed in --keep-direct codemode
    writeJson(claudeConfig, {
      mcpServers: {
        codemode: {
          command: 'mcp-code-mode',
          args: ['--serve-mcp'],
          env: { MCP_CODE_MODE_SELF: '1' },
        },
        docs: { command: 'npx', args: ['-y', 'docs-mcp'] },
      },
    });
    assert.throws(
      () => absorbMcps({
        homeDir: home,
        backupDir,
        upstreamsPath,
        harnesses: ['claude'],
        keepDirect: ['codemode'],
        apply: false,
      }),
      (err) => err.code === 'MIGRATE_CONFLICT' && /--keep-direct/.test(err.message),
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('R20 setup-env: resetCodeModeEnv strips MCP_CODE_MODE_ and CODEMODE_ prefixes while preserving required keys', () => {
  const env = {
    MCP_CODE_MODE_PLUGIN_DIRS: '/tmp/local-plugins',
    MCP_CODE_MODE_FOO: 'bar',
    CODEMODE_ENFORCE: '1',
    CODEMODE_REQUIRE_QUICKJS: '1',
    HOME: '/home/tester',
    PATH: '/usr/bin',
  };
  const removed = resetCodeModeEnv(env);
  assert.deepEqual(removed.sort(), ['CODEMODE_ENFORCE', 'MCP_CODE_MODE_FOO', 'MCP_CODE_MODE_PLUGIN_DIRS']);
  assert.equal('MCP_CODE_MODE_PLUGIN_DIRS' in env, false);
  assert.equal('MCP_CODE_MODE_FOO' in env, false);
  assert.equal('CODEMODE_ENFORCE' in env, false);
  assert.equal(env.CODEMODE_REQUIRE_QUICKJS, '1');
  assert.equal(env.HOME, '/home/tester');
  assert.equal(env.PATH, '/usr/bin');
});

test('R20 project: list-only Markdown recovers safe deduplicated non-boilerplate links in deterministic order', () => {
  const listItems = [
    '- [API Docs](https://docs.example.com/api)',
    '- [API Docs Duplicate](https://docs.example.com/api)',
    '- [Bad JS](javascript:void_0)',
    '- [Email](mailto:support@example.com)',
    '- [Anchor](#overview)',
    '- [Data URL](data:text/html,hi)',
    '- [Privacy Policy](https://docs.example.com/privacy)',
    '- [Cookie Policy](https://docs.example.com/cookies)',
    '- [SDK Guide](https://docs.example.com/sdk)',
    '- [CLI Reference](https://docs.example.com/cli)',
    '- [Security](https://docs.example.com/security)',
  ];
  const md = [
    '# Documentation Index',
    'URL: https://docs.example.com',
    '',
    ...listItems,
    '',
    'A'.repeat(4200),
  ].join('\n');

  const res = projectFetchDocument(md, { maxLinks: 3 });
  assert.equal(res.changed, true);
  assert.equal(res.stats.linksKept, 3);
  assert.match(res.text, /Key links:\n- API Docs: https:\/\/docs\.example\.com\/api\n- SDK Guide: https:\/\/docs\.example\.com\/sdk\n- CLI Reference: https:\/\/docs\.example\.com\/cli/);
  assert.doesNotMatch(res.text, /javascript:/);
  assert.doesNotMatch(res.text, /mailto:/);
  assert.doesNotMatch(res.text, /data:/);
  assert.doesNotMatch(res.text, /privacy/i);
  assert.doesNotMatch(res.text, /cookies/i);
});

test('R20 project: Markdown with inline body links does not reintroduce discarded navbar/footer list links', () => {
  const nav = Array.from({ length: 5 }, (_, i) => `- [Nav ${i + 1}](https://docs.example.com/nav-${i + 1})`).join('\n');
  const footer = Array.from({ length: 5 }, (_, i) => `- [Footer ${i + 1}](https://docs.example.com/footer-${i + 1})`).join('\n');
  const md = [
    '# Architecture',
    'URL: https://docs.example.com/arch',
    '',
    nav,
    '',
    '## Body',
    'Read the [Core Spec](https://docs.example.com/spec) for details.',
    '',
    'Details '.repeat(700),
    '',
    footer,
  ].join('\n');

  const res = projectFetchDocument(md, { maxLinks: 10 });
  assert.equal(res.changed, true);
  assert.equal(res.stats.linksKept, 1);
  assert.match(res.text, /Core Spec: https:\/\/docs\.example\.com\/spec/);
  assert.doesNotMatch(res.text, /nav-1/);
  assert.doesNotMatch(res.text, /footer-1/);
});
