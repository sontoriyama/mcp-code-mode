import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { describeMcpEntry, setupMcpEntries } from '../src/setup.mjs';
import { runDoctor } from '../src/doctor.mjs';

function makeHome() {
  return mkdtempSync(join(tmpdir(), 'codemode-dedup-'));
}

function writeHomeFile(home, parts, content) {
  const filePath = join(home, ...parts);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
  return filePath;
}

const command = process.execPath;

test('setup + doctor: recognizes cli.mjs --serve-mcp under alternate key, blocks duplicate without --force, and self-heals with --force', () => {
  const home = makeHome();
  try {
    const original = JSON.stringify({
      mcpServers: {
        engram: { command: 'engram', args: ['mcp'] },
        'mcp-code-mode': {
          command: 'node',
          args: ['C:\\proves\\agent-maxicodemode\\src\\cli.mjs', '--serve-mcp'],
          disabled: false,
        },
      },
    }, null, 2) + '\n';
    const filePath = writeHomeFile(home, ['.gemini', 'config', 'mcp_config.json'], original);

    // 1. describeMcpEntry catches both duplicateEntries and noUpstreams on the cli.mjs entry.
    const desc = describeMcpEntry({ targetId: 'antigravity-cli', homeDir: home });
    assert.equal(desc.status, 'missing');
    assert.deepEqual(desc.duplicateEntries, ['mcp-code-mode']);
    assert.equal(desc.noUpstreams, true);
    assert.match(desc.fix, /--force/);

    // 2. --doctor surfaces both AGENT_DUPLICATE_MCP_ENTRY and AGENT_NO_UPSTREAMS.
    const report = runDoctor({ version: 'test', homeDir: home, skillsPolicy: 'off' });
    const dupWarn = (report.warnings ?? []).find((w) => w.code === 'AGENT_DUPLICATE_MCP_ENTRY');
    const upstreamWarn = (report.warnings ?? []).find((w) => w.code === 'AGENT_NO_UPSTREAMS');
    assert.ok(dupWarn, 'expected AGENT_DUPLICATE_MCP_ENTRY warning');
    assert.match(dupWarn.message, /antigravity-cli/);
    assert.match(dupWarn.message, /mcp-code-mode/);
    assert.match(dupWarn.fix, /--setup --agents antigravity-cli --force/);
    assert.ok(upstreamWarn, 'expected AGENT_NO_UPSTREAMS warning for cli.mjs --serve-mcp without upstreams');

    // 3. --setup without --force refuses to add a duplicate "codemode" entry next to "mcp-code-mode".
    const blocked = setupMcpEntries({ command, agents: ['antigravity-cli'], homeDir: home, directNode: false });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.results[0].status, 'conflict');
    assert.deepEqual(blocked.results[0].duplicateEntries, ['mcp-code-mode']);
    assert.match(blocked.results[0].fix, /--force/);
    assert.equal(readFileSync(filePath, 'utf8'), original, 'conflict must leave file untouched');

    // 4. --setup --force self-heals: removes "mcp-code-mode", writes canonical "codemode", preserves "engram".
    const healed = setupMcpEntries({ command, agents: ['antigravity-cli'], homeDir: home, directNode: false, force: true });
    assert.equal(healed.ok, true);
    assert.equal(healed.results[0].status, 'updated');
    assert.deepEqual(healed.results[0].removedDuplicates, ['mcp-code-mode']);
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.equal(Object.hasOwn(parsed.mcpServers, 'mcp-code-mode'), false);
    assert.ok(parsed.mcpServers.codemode);
    assert.deepEqual(parsed.mcpServers.engram, { command: 'engram', args: ['mcp'] });

    // 5. After healing, describeMcpEntry reports no duplicates.
    const after = describeMcpEntry({ targetId: 'antigravity-cli', homeDir: home, command });
    assert.equal(after.status, 'ok');
    assert.equal(after.duplicateEntries, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: when canonical codemode is already up-to-date alongside a duplicate key, --force removes the duplicate', () => {
  const home = makeHome();
  try {
    const original = JSON.stringify({
      mcpServers: {
        codemode: { command, args: ['--serve-mcp'] },
        'mcp-code-mode': { command: 'npx', args: ['-y', '@sontoriyama/mcp-code-mode@2.32.0', '--serve-mcp'] },
        other: { command: 'node', args: ['/other/cli.mjs', '--port', '3000'] },
      },
    }, null, 2) + '\n';
    const filePath = writeHomeFile(home, ['.claude.json'], original);

    // Without --force: must NOT return up-to-date; must report conflict with duplicateEntries.
    const blocked = setupMcpEntries({ command, agents: ['claude'], homeDir: home, directNode: false });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.results[0].status, 'conflict');
    assert.deepEqual(blocked.results[0].duplicateEntries, ['mcp-code-mode']);

    // With --force: removes only "mcp-code-mode", keeps "codemode" and unrelated "other" (which also uses cli.mjs!).
    const healed = setupMcpEntries({ command, agents: ['claude'], homeDir: home, directNode: false, force: true });
    assert.equal(healed.ok, true);
    assert.equal(healed.results[0].status, 'updated');
    assert.deepEqual(healed.results[0].removedDuplicates, ['mcp-code-mode']);
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.equal(Object.hasOwn(parsed.mcpServers, 'mcp-code-mode'), false);
    assert.deepEqual(parsed.mcpServers.codemode, { command, args: ['--serve-mcp'] });
    assert.deepEqual(parsed.mcpServers.other, { command: 'node', args: ['/other/cli.mjs', '--port', '3000'] });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup + doctor: ignores disabled duplicate entries in JSON configs', () => {
  const home = makeHome();
  try {
    const original = JSON.stringify({
      mcpServers: {
        'mcp-code-mode': {
          command: 'node',
          args: ['/repo/src/cli.mjs', '--serve-mcp'],
          disabled: true,
        },
      },
    }, null, 2) + '\n';
    writeHomeFile(home, ['.claude.json'], original);

    const desc = describeMcpEntry({ targetId: 'claude', homeDir: home });
    assert.equal(desc.duplicateEntries, undefined);
    assert.equal(desc.noUpstreams, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup + doctor: detects and deduplicates alternate TOML [mcp_servers.mcp-code-mode] table for Codex', () => {
  const home = makeHome();
  try {
    const original = [
      '[mcp_servers.other]',
      'command = "other-bin"',
      'args = ["--flag"]',
      '',
      '[mcp_servers.mcp-code-mode]',
      'command = "node"',
      'args = ["/repo/src/cli.mjs", "--serve-mcp"]',
      '',
    ].join('\n');
    const filePath = writeHomeFile(home, ['.codex', 'config.toml'], original);

    const desc = describeMcpEntry({ targetId: 'codex', homeDir: home });
    assert.equal(desc.status, 'missing');
    assert.deepEqual(desc.duplicateEntries, ['mcp-code-mode']);
    assert.equal(desc.noUpstreams, true);

    const blocked = setupMcpEntries({ command, agents: ['codex'], homeDir: home, directNode: false });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.results[0].status, 'conflict');
    assert.deepEqual(blocked.results[0].duplicateEntries, ['mcp-code-mode']);
    assert.equal(readFileSync(filePath, 'utf8'), original);

    const healed = setupMcpEntries({ command, agents: ['codex'], homeDir: home, directNode: false, force: true });
    assert.equal(healed.ok, true);
    assert.equal(healed.results[0].status, 'updated');
    assert.deepEqual(healed.results[0].removedDuplicates, ['mcp-code-mode']);
    const afterText = readFileSync(filePath, 'utf8');
    assert.match(afterText, /\[mcp_servers\.other\]/);
    assert.match(afterText, /\[mcp_servers\.codemode\]/);
    assert.doesNotMatch(afterText, /\[mcp_servers\.mcp-code-mode\]/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: npx with another package passing mcp-code-mode as an argument is NOT flagged as duplicate', () => {
  const home = makeHome();
  try {
    const original = JSON.stringify({
      mcpServers: {
        wrapper: {
          command: 'npx',
          args: ['-y', 'some-other-tool', 'mcp-code-mode', '--serve-mcp'],
        },
      },
    }, null, 2) + '\n';
    writeHomeFile(home, ['.claude.json'], original);

    const desc = describeMcpEntry({ targetId: 'claude', homeDir: home });
    assert.equal(desc.duplicateEntries, undefined);
    assert.equal(desc.noUpstreams, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: TOML quoted duplicate table alongside canonical codemode removes only the duplicate span', () => {
  const home = makeHome();
  try {
    const original = [
      '[mcp_servers.keep_top]',
      'command = "keep-top"',
      'args = []',
      '',
      '[mcp_servers."mcp-code-mode"]',
      'command = "node"',
      'args = ["/repo/src/cli.mjs", "--serve-mcp"]',
      '',
      '[mcp_servers.codemode]',
      `command = ${JSON.stringify(command)}`,
      'args = ["--serve-mcp"]',
      '',
      '[mcp_servers.keep_bottom]',
      'command = "keep-bottom"',
      'args = ["--ok"]',
      '',
    ].join('\n');
    const filePath = writeHomeFile(home, ['.codex', 'config.toml'], original);

    const healed = setupMcpEntries({ command, agents: ['codex'], homeDir: home, directNode: false, force: true });
    assert.equal(healed.ok, true);
    assert.equal(healed.results[0].status, 'updated');
    assert.deepEqual(healed.results[0].removedDuplicates, ['mcp-code-mode']);
    const afterText = readFileSync(filePath, 'utf8');
    assert.match(afterText, /\[mcp_servers\.keep_top\]/);
    assert.match(afterText, /\[mcp_servers\.codemode\]/);
    assert.match(afterText, /\[mcp_servers\.keep_bottom\]/);
    assert.doesNotMatch(afterText, /mcp-code-mode/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
