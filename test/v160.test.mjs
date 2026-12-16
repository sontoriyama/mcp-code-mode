import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT_CODES, parseCliArgs } from '../src/run.mjs';
import { buildSkillContent, CANONICAL_SKILL_VERSION, SKILL_TARGETS } from '../src/skills-source.mjs';
import { installSkill, parseSkillVersion, renderSkill, SKILL_FILES } from '../src/doctor.mjs';
import { setupMcpEntries, SetupUsageError } from '../src/setup.mjs';
import {
  ghCatalog,
  ISSUE_COMPACT_FIELDS,
  ISSUE_FIELDS,
  PR_COMPACT_FIELDS,
  PR_FIELDS,
  resolveIssueFields,
  resolvePrFields,
} from '../src/plugins/gh.mjs';
import { ToolCallError } from '../src/core.mjs';
import { startHttpServer } from '../src/http-server.mjs';
import { createRegistry } from '../src/tools.mjs';

const RUNNER = fileURLToPath(new URL('../src/run.mjs', import.meta.url));
const SYNC_SCRIPT = fileURLToPath(new URL('../scripts/sync-skills.mjs', import.meta.url));

function runNode(scriptPath, args = [], env = {}) {
  return new Promise((resolveRun) => {
    execFile(
      process.execPath,
      [scriptPath, ...args],
      { env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
        resolveRun({ code, stdout, stderr });
      },
    );
  });
}

test('v1.6.0: skills single source of truth matches all 4 SKILL.md files and sync-skills --check passes', async () => {
  for (const target of SKILL_TARGETS) {
    const onDisk = readFileSync(SKILL_FILES[target], 'utf8').replace(/\r\n/g, '\n');
    const expected = buildSkillContent(target).replace(/\r\n/g, '\n');
    assert.equal(onDisk, expected, `skill drift detected for target: ${target}`);
    assert.equal(parseSkillVersion(onDisk), CANONICAL_SKILL_VERSION);
    if (target !== 'pig') {
      assert.match(onDisk, /`signal` \(`AbortSignal`\)/, `${target} skill should document signal in inline scope`);
    }
  }
  assert.equal(renderSkill('generic').replace(/\r\n/g, '\n'), renderSkill('default').replace(/\r\n/g, '\n'));

  const checkRes = await runNode(SYNC_SCRIPT, ['--check']);
  assert.equal(checkRes.code, 0, checkRes.stderr);
  assert.match(checkRes.stdout, /All 4 SKILL\.md files match/);
});

test('v1.6.0: gh plugin compact: true omits heavy fields, preserves defaults, and rejects conflicting options', () => {
  assert.ok(PR_FIELDS.includes('reviews'));
  assert.ok(PR_FIELDS.includes('comments'));
  assert.ok(PR_FIELDS.includes('statusCheckRollup'));
  assert.ok(!PR_COMPACT_FIELDS.includes('reviews'));
  assert.ok(!PR_COMPACT_FIELDS.includes('comments'));
  assert.ok(!PR_COMPACT_FIELDS.includes('statusCheckRollup'));
  assert.deepEqual(resolvePrFields(), PR_FIELDS);
  assert.deepEqual(resolvePrFields({ compact: false }), PR_FIELDS);
  assert.deepEqual(resolvePrFields({ compact: true }), PR_COMPACT_FIELDS);
  assert.deepEqual(resolvePrFields({ fields: ['number', 'state'] }), ['number', 'state']);

  assert.ok(ISSUE_FIELDS.includes('comments'));
  assert.ok(!ISSUE_COMPACT_FIELDS.includes('comments'));
  assert.deepEqual(resolveIssueFields(), ISSUE_FIELDS);
  assert.deepEqual(resolveIssueFields({ compact: false }), ISSUE_FIELDS);
  assert.deepEqual(resolveIssueFields({ compact: true }), ISSUE_COMPACT_FIELDS);
  assert.deepEqual(resolveIssueFields({ fields: ['number', 'title'] }), ['number', 'title']);

  assert.throws(() => resolvePrFields({ compact: true, fields: ['number'] }), ToolCallError);
  assert.throws(() => resolveIssueFields({ compact: true, fields: ['number'] }), ToolCallError);
  assert.throws(() => resolvePrFields({ fields: null }), ToolCallError);
  assert.throws(() => resolveIssueFields({ fields: null }), ToolCallError);
  assert.throws(() => resolvePrFields({ compact: 'yes' }), ToolCallError);
  assert.throws(() => resolveIssueFields({ compact: 1 }), ToolCallError);

  const prEntry = ghCatalog.find((e) => e.name === 'gh.prStatus');
  const issueEntry = ghCatalog.find((e) => e.name === 'gh.issueStatus');
  assert.match(prEntry.params.compact, /boolean/);
  assert.match(issueEntry.params.compact, /boolean/);
});

test('v1.6.0: --install-skill generic --dir <dir> installs, detects conflicts, and --force overwrites', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-v160-skill-'));
  try {
    const skillDest = join(dir, 'SKILL.md');
    const first = installSkill({ target: 'generic', dir });
    assert.equal(first.ok, true);
    assert.equal(first.status, 'installed');
    assert.equal(first.path, skillDest);
    assert.ok(existsSync(skillDest));

    const second = installSkill({ target: 'generic', dir });
    assert.equal(second.ok, true);
    assert.equal(second.status, 'up-to-date');

    writeFileSync(skillDest, '# custom edit\n', 'utf8');
    const conflict = installSkill({ target: 'generic', dir });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.status, 'conflict');
    assert.match(conflict.fix, /--install-skill generic --dir .* --force/);

    const forced = installSkill({ target: 'generic', dir, force: true });
    assert.equal(forced.ok, true);
    assert.equal(forced.status, 'updated');

    const printRes = await runNode(RUNNER, ['--print-skill', 'generic']);
    assert.equal(printRes.code, EXIT_CODES.OK, printRes.stderr);
    assert.equal(printRes.stdout.replace(/\r\n/g, '\n'), renderSkill('default').replace(/\r\n/g, '\n'));

    assert.throws(() => parseCliArgs(['--install-skill', 'generic']), /requires --dir <dir> or --skill-path <file>/);
    assert.throws(() => parseCliArgs(['--install-skill', 'generic', '--dir', dir, '--skill-path', skillDest]), /cannot be combined/);
    assert.throws(() => parseCliArgs(['--install-skill', 'all', '--dir', dir]), /cannot be combined with --dir/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v1.6.0: --setup --target generic --dir <dir> writes <dir>/mcp.json and preserves foreign servers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-v160-setup-'));
  try {
    const mcpPath = join(dir, 'mcp.json');
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: { other: { command: 'echo', args: ['hi'] } } }, null, 2), 'utf8');

    const dry = setupMcpEntries({ agents: 'generic', dir, dryRun: true, force: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.results[0].status, 'added');
    assert.equal(dry.results[0].written, false);
    assert.equal(dry.results[0].path, mcpPath);

    const cliRes = await runNode(RUNNER, ['--setup', '--target', 'generic', '--dir', dir, '--force']);
    assert.equal(cliRes.code, EXIT_CODES.OK, cliRes.stderr);
    const parsed = JSON.parse(readFileSync(mcpPath, 'utf8'));
    assert.deepEqual(parsed.mcpServers.other, { command: 'echo', args: ['hi'] });
    assert.ok(parsed.mcpServers.codemode);

    assert.throws(() => setupMcpEntries({ agents: 'generic' }), SetupUsageError);
    assert.throws(() => setupMcpEntries({ agents: 'claude', dir }), SetupUsageError);
    assert.throws(() => parseCliArgs(['--setup', '--target', 'generic', '--agents', 'claude', '--dir', dir]), /cannot be combined/);
    assert.throws(() => parseCliArgs(['--target', 'generic']), /--target requires --setup/);
    assert.throws(() => parseCliArgs(['--dir', dir, '-e', 'return 1']), /--dir requires --setup or --install-skill/);
    assert.throws(() => parseCliArgs(['--print-skill', 'generic', '--dir', dir]), /--dir requires --setup or --install-skill/);
    assert.throws(() => parseCliArgs(['--print-skill', 'generic', '--target', 'foo']), /--target requires --setup/);
    assert.throws(() => parseCliArgs(['--doctor', '--dir', dir]), /--dir requires --setup or --install-skill/);
    assert.throws(() => parseCliArgs(['--doctor', '--target', 'foo']), /--target requires --setup/);
    assert.throws(() => parseCliArgs(['--install-skill', 'generic', '--dir', dir, '--target', 'foo']), /--target requires --setup/);

    // Symlink refusal
    const symDir = join(dir, 'sym');
    mkdirSync(symDir);
    const symTarget = join(symDir, 'real.json');
    const symLink = join(symDir, 'mcp.json');
    writeFileSync(symTarget, '{}', 'utf8');
    let symlinkCreated = false;
    try {
      symlinkSync(symTarget, symLink);
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode may disallow symlinks
    }
    if (symlinkCreated) {
      const symRes = setupMcpEntries({ agents: 'generic', dir: symDir, force: true });
      assert.equal(symRes.ok, false);
      assert.equal(symRes.results[0].status, 'symlink');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v1.6.0: startHttpServer emits no-auth warning when --allow-remote binds beyond loopback', async () => {
  const stderrLines = [];
  const handle = await startHttpServer({
    host: '0.0.0.0',
    port: 0,
    allowRemote: true,
    version: '1.6.0',
    registry: createRegistry({}),
    stderrWrite: (chunk) => stderrLines.push(String(chunk)),
  });
  try {
    const joined = stderrLines.join('');
    assert.match(joined, /--allow-remote/);
    assert.match(joined, /NO built-in authentication/i);
  } finally {
    await handle.close();
  }
});
