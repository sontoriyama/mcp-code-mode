import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { describeMcpEntry, KNOWN_MCP_TARGETS, setupMcpEntries, targetPath } from '../src/setup.mjs';
import { runDoctor } from '../src/doctor.mjs';

const specFor = (id) => KNOWN_MCP_TARGETS.find((t) => t.id === id);
// The script that really belongs to this package: the identity check now verifies it.
const CLI_SCRIPT = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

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
          args: [CLI_SCRIPT, '--serve-mcp'],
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
    assert.match(dupWarn.fix, /--setup --agents antigravity-cli/);
    assert.match(dupWarn.fix, /canonical/i);
    assert.doesNotMatch(dupWarn.fix, /^mcp-code-mode --setup --agents [^ ]+ --force$/);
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
          args: [CLI_SCRIPT, '--serve-mcp'],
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
      `args = [${JSON.stringify(CLI_SCRIPT)}, "--serve-mcp"]`,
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
      `args = [${JSON.stringify(CLI_SCRIPT)}, "--serve-mcp"]`,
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

test('setup + doctor: a script outside the mcp-code-mode package is not treated as our duplicate', () => {
  const home = makeHome();
  try {
    const foreign = join(home, 'other-tool', 'cli.mjs');
    mkdirSync(dirname(foreign), { recursive: true });
    writeFileSync(foreign, '// another tool\n');
    const original = JSON.stringify({
      mcpServers: {
        foreign: { command: process.execPath, args: [foreign, '--serve-mcp'] },
      },
    }, null, 2) + '\n';
    const filePath = writeHomeFile(home, ['.claude.json'], original);

    const desc = describeMcpEntry({ targetId: 'claude', homeDir: home, command: process.execPath });
    assert.equal(desc.duplicateEntries, undefined);
    assert.equal(desc.noUpstreams, undefined);

    const report = runDoctor({ version: 'test', homeDir: home, skillsPolicy: 'off' });
    assert.equal((report.warnings ?? []).some((w) => w.code === 'AGENT_DUPLICATE_MCP_ENTRY'), false);
    assert.equal((report.warnings ?? []).some((w) => w.code === 'AGENT_NO_UPSTREAMS'), false);

    const out = setupMcpEntries({ command: process.execPath, agents: ['claude'], homeDir: home, force: true });
    assert.equal(out.ok, true);
    assert.equal(out.results[0].removedDuplicates, undefined);
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.deepEqual(parsed.mcpServers.foreign, { command: process.execPath, args: [foreign, '--serve-mcp'] });
    assert.deepEqual(parsed.mcpServers.codemode, { command: process.execPath, args: ['--serve-mcp'] });

    // A relocated install of this same package is ours: its own package.json names it.
    const installed = join(home, 'relocated', 'node_modules', '@sontoriyama', 'mcp-code-mode');
    mkdirSync(join(installed, 'src'), { recursive: true });
    writeFileSync(join(installed, 'package.json'), JSON.stringify({ name: '@sontoriyama/mcp-code-mode' }));
    const installedCli = join(installed, 'src', 'cli.mjs');
    writeFileSync(installedCli, '// our package\n');
    writeHomeFile(home, ['.claude.json'], JSON.stringify({
      mcpServers: { legacy: { command: process.execPath, args: [installedCli, '--serve-mcp'] } },
    }, null, 2) + '\n');
    const relocated = describeMcpEntry({ targetId: 'claude', homeDir: home, command: process.execPath });
    assert.deepEqual(relocated.duplicateEntries, ['legacy']);

    // A tool nested inside a directory whose package.json happens to be named mcp-code-mode is
    // not our entry script: ours only live in that package's own src/ directory.
    const repoRoot = join(home, 'repo-named-like-pkg');
    const nested = join(repoRoot, 'tools', 'other', 'cli.mjs');
    mkdirSync(dirname(nested), { recursive: true });
    writeFileSync(join(repoRoot, 'package.json'), JSON.stringify({ name: 'mcp-code-mode' }));
    writeFileSync(nested, '// nested tool, not our src/cli.mjs\n');
    writeHomeFile(home, ['.claude.json'], JSON.stringify({
      mcpServers: { nestedTool: { command: process.execPath, args: [nested, '--serve-mcp'] } },
    }, null, 2) + '\n');
    const nestedDesc = describeMcpEntry({ targetId: 'claude', homeDir: home, command: process.execPath });
    assert.equal(nestedDesc.duplicateEntries, undefined);
    assert.equal(nestedDesc.noUpstreams, undefined);

    // A relative script path cannot prove ownership (it resolves against this process's cwd).
    writeHomeFile(home, ['.claude.json'], JSON.stringify({
      mcpServers: { relative: { command: process.execPath, args: ['src/cli.mjs', '--serve-mcp'] } },
    }, null, 2) + '\n');
    const relativeDesc = describeMcpEntry({ targetId: 'claude', homeDir: home, command: process.execPath });
    assert.equal(relativeDesc.duplicateEntries, undefined);
    assert.equal(relativeDesc.noUpstreams, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: Jan entries with active: false are disabled and preserved', () => {
  const home = makeHome();
  try {
    const janPath = targetPath(specFor('jan'), home);
    const entry = { command: process.execPath, args: [CLI_SCRIPT, '--serve-mcp'], active: false };
    mkdirSync(dirname(janPath), { recursive: true });
    writeFileSync(janPath, JSON.stringify({ mcpServers: { 'mcp-code-mode': entry } }, null, 2) + '\n');

    const desc = describeMcpEntry({ targetId: 'jan', homeDir: home, command: process.execPath });
    assert.equal(desc.duplicateEntries, undefined);
    assert.equal(desc.noUpstreams, undefined);

    const out = setupMcpEntries({ command: process.execPath, agents: ['jan'], homeDir: home, force: true });
    assert.equal(out.ok, true);
    assert.equal(out.results[0].removedDuplicates, undefined);
    const parsed = JSON.parse(readFileSync(janPath, 'utf8'));
    assert.deepEqual(parsed.mcpServers['mcp-code-mode'], entry);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: Kilo argv entry keeps its argument vector when it carries extra settings', () => {
  const home = makeHome();
  try {
    const filePath = writeHomeFile(home, ['.config', 'kilo', 'kilo.jsonc'], JSON.stringify({
      mcp: {
        legacy: { type: 'local', command: ['mcp-code-mode', '--serve-mcp'], enabled: true, environment: { A: '1' } },
        off: { type: 'local', command: ['mcp-code-mode', '--serve-mcp'], enabled: false },
      },
    }, null, 2) + '\n');

    const desc = describeMcpEntry({ targetId: 'kilo-code', homeDir: home, command: process.execPath });
    assert.deepEqual(desc.duplicateEntries, ['legacy']);

    const healed = setupMcpEntries({ command: process.execPath, agents: ['kilo-code'], homeDir: home, force: true });
    assert.equal(healed.ok, true);
    assert.deepEqual(healed.results[0].removedDuplicates, ['legacy']);
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.equal(Object.hasOwn(parsed.mcp, 'legacy'), false);
    assert.deepEqual(parsed.mcp.off, { type: 'local', command: ['mcp-code-mode', '--serve-mcp'], enabled: false });
    assert.deepEqual(parsed.mcp.codemode, { type: 'local', command: [process.execPath, '--serve-mcp'] });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: TOML table-looking text inside a multiline string is never selected for removal', () => {
  const home = makeHome();
  try {
    const original = [
      "developer_instructions = '''",
      '[mcp_servers.fake]',
      'command = "node"',
      `args = [${JSON.stringify(CLI_SCRIPT)}, "--serve-mcp"]`,
      '',
      '[not_a_table_either]',
      'still inside the string',
      "'''",
      '',
      '[mcp_servers.codemode]',
      `command = ${JSON.stringify(process.execPath)}`,
      'args = ["--serve-mcp"]',
      '',
    ].join('\n');
    const filePath = writeHomeFile(home, ['.codex', 'config.toml'], original);

    const desc = describeMcpEntry({ targetId: 'codex', homeDir: home, command: process.execPath });
    assert.equal(desc.duplicateEntries, undefined);
    assert.equal(desc.noUpstreams, undefined);

    const out = setupMcpEntries({ command: process.execPath, agents: ['codex'], homeDir: home });
    assert.equal(out.ok, true);
    assert.equal(out.results[0].status, 'up-to-date');
    assert.equal(readFileSync(filePath, 'utf8'), original, 'the multiline string must survive untouched');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: TOML basic-string unicode escapes are decoded for duplicate detection', () => {
  const home = makeHome();
  try {
    const original = [
      '[mcp_servers.escaped]',
      'command = "node"',
      `args = [${JSON.stringify(CLI_SCRIPT)}, "--serve\\u002dmcp"]`,
      '',
    ].join('\n');
    writeHomeFile(home, ['.codex', 'config.toml'], original);
    const desc = describeMcpEntry({ targetId: 'codex', homeDir: home, command: process.execPath });
    assert.deepEqual(desc.duplicateEntries, ['escaped']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: duplicate TOML server subtables are removed together with their parent table', () => {
  const home = makeHome();
  try {
    const original = [
      '[mcp_servers.other]',
      'command = "other-bin"',
      'args = ["--flag"]',
      '',
      '[mcp_servers.old]',
      'command = "node"',
      `args = [${JSON.stringify(CLI_SCRIPT)}, "--serve-mcp"]`,
      '',
      '[mcp_servers.old.env]',
      'FOO = "bar"',
      '',
      '[mcp_servers.keep]',
      'command = "keep"',
      'args = []',
      '',
    ].join('\n');
    const filePath = writeHomeFile(home, ['.codex', 'config.toml'], original);

    // A subtable is an extra removal span for the same duplicate: the reported key appears once.
    const desc = describeMcpEntry({ targetId: 'codex', homeDir: home, command: process.execPath });
    assert.deepEqual(desc.duplicateEntries, ['old']);

    const healed = setupMcpEntries({ command: process.execPath, agents: ['codex'], homeDir: home, force: true });
    assert.equal(healed.ok, true);
    assert.deepEqual(healed.results[0].removedDuplicates, ['old']);
    const afterText = readFileSync(filePath, 'utf8');
    assert.match(afterText, /\[mcp_servers\.other\]/);
    assert.match(afterText, /\[mcp_servers\.keep\]/);
    assert.doesNotMatch(afterText, /mcp_servers\.old/);
    assert.doesNotMatch(afterText, /FOO = "bar"/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: multiline TOML args arrays are still detected as our duplicate', () => {
  const home = makeHome();
  try {
    const original = [
      '[mcp_servers.multi]',
      'command = "node"',
      'args = [',
      `  ${JSON.stringify(CLI_SCRIPT)},`,
      '  "--serve-mcp",',
      ']',
      '',
    ].join('\n');
    const filePath = writeHomeFile(home, ['.codex', 'config.toml'], original);

    const desc = describeMcpEntry({ targetId: 'codex', homeDir: home, command: process.execPath });
    assert.deepEqual(desc.duplicateEntries, ['multi']);

    const healed = setupMcpEntries({ command: process.execPath, agents: ['codex'], homeDir: home, force: true });
    assert.equal(healed.ok, true);
    assert.deepEqual(healed.results[0].removedDuplicates, ['multi']);
    assert.doesNotMatch(readFileSync(filePath, 'utf8'), /mcp_servers\.multi/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: an own __proto__ server key is copied without invoking the prototype setter', () => {
  const home = makeHome();
  try {
    const original = '{\n  "mcpServers": {\n    "__proto__": {\n      "command": "other",\n      "args": ["--x"]\n    }\n  }\n}\n';
    const filePath = writeHomeFile(home, ['.claude.json'], original);

    const out = setupMcpEntries({ command: process.execPath, agents: ['claude'], homeDir: home });
    assert.equal(out.ok, true);
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.equal(Object.hasOwn(parsed.mcpServers, '__proto__'), true);
    assert.deepEqual(Object.getOwnPropertyDescriptor(parsed.mcpServers, '__proto__').value, { command: 'other', args: ['--x'] });
    assert.equal(Object.getPrototypeOf(parsed.mcpServers), Object.prototype);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('doctor: the duplicate repair guidance requires the canonical arguments instead of a bare destructive --force', () => {
  const home = makeHome();
  try {
    writeHomeFile(home, ['.claude.json'], JSON.stringify({
      mcpServers: {
        codemode: { command: 'mcp-code-mode', args: ['--serve-mcp', '--plugins', 'engram', '--policy', 'readonly'] },
        'mcp-code-mode': { command: 'node', args: [CLI_SCRIPT, '--serve-mcp'] },
      },
    }, null, 2) + '\n');

    const report = runDoctor({ version: 'test', homeDir: home, skillsPolicy: 'off' });
    const warn = (report.warnings ?? []).find((w) => w.code === 'AGENT_DUPLICATE_MCP_ENTRY');
    assert.ok(warn, 'expected AGENT_DUPLICATE_MCP_ENTRY warning');
    assert.match(warn.fix, /canonical/i);
    assert.match(warn.fix, /--setup --agents claude/);
    assert.doesNotMatch(warn.fix, /^mcp-code-mode --setup --agents \S+ --force$/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
