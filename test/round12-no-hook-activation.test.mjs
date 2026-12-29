import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AGENTS_RULE_END,
  AGENTS_RULE_START,
  GLOBAL_RULE_TARGETS,
  installAgentsRule,
  installGlobalAgentsRules,
  mergeAgentsRuleBlock,
  renderAgentsRuleBlock,
} from '../src/agents-rule.mjs';
import { buildSkillContent, CANONICAL_SKILL_VERSION, renderSlimSkill } from '../src/skills-source.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN_MJS = join(ROOT, 'src', 'run.mjs');

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-agents-rule-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('renderAgentsRuleBlock emits bounded marker block with binary shell rule and zero private refs', () => {
  const block = renderAgentsRuleBlock();
  assert.ok(block.startsWith(AGENTS_RULE_START));
  assert.ok(block.endsWith(AGENTS_RULE_END));
  assert.match(block, /Never run `npm test`/);
  assert.match(block, /mcp-code-mode test -- <cmd>/);
  assert.match(block, /wrap --preset <p> -- <cmd>/);
  assert.doesNotMatch(block, /proves|ego-lite|gemini neon|gate externo/i);
});

test('mergeAgentsRuleBlock creates, appends non-destructively, updates in place, and is idempotent', () => {
  // 1. Missing file -> created
  const created = mergeAgentsRuleBlock(null);
  assert.equal(created.ok, true);
  assert.equal(created.status, 'created');
  assert.equal(created.changed, true);
  assert.ok(created.content.includes(AGENTS_RULE_START));

  // 2. Existing user file without markers -> preserves 100% of user content
  const userDoc = '# My Project Rules\n\n- Keep commits atomic.\n- Never touch prod.\n';
  const appended = mergeAgentsRuleBlock(userDoc);
  assert.equal(appended.ok, true);
  assert.equal(appended.status, 'appended');
  assert.equal(appended.changed, true);
  assert.ok(appended.content.startsWith('# My Project Rules\n\n- Keep commits atomic.\n- Never touch prod.\n\n<!-- mcp-code-mode:start -->'));

  // 3. Idempotent re-run -> up-to-date, no change
  const second = mergeAgentsRuleBlock(appended.content);
  assert.equal(second.ok, true);
  assert.equal(second.status, 'up-to-date');
  assert.equal(second.changed, false);
  assert.equal(second.content, appended.content);

  // 4. Existing outdated block sandwiched between user sections -> replaces only inside markers
  const sandwiched = [
    '# Top User Section',
    '',
    AGENTS_RULE_START,
    'old stale rule',
    AGENTS_RULE_END,
    '',
    '# Bottom User Section',
    '',
  ].join('\n');
  const updated = mergeAgentsRuleBlock(sandwiched);
  assert.equal(updated.ok, true);
  assert.equal(updated.status, 'updated');
  assert.equal(updated.changed, true);
  assert.ok(updated.content.startsWith('# Top User Section\n\n<!-- mcp-code-mode:start -->'));
  assert.ok(updated.content.endsWith('<!-- mcp-code-mode:end -->\n\n# Bottom User Section\n'));
  assert.ok(!updated.content.includes('old stale rule'));
});

test('mergeAgentsRuleBlock keeps trailing newlines and whitespace-only content verbatim when appending', () => {
  const trailing = mergeAgentsRuleBlock('# Rules\n\n\n');
  assert.equal(trailing.ok, true);
  assert.equal(trailing.status, 'appended');
  assert.ok(trailing.content.startsWith('# Rules\n\n\n'), 'trailing newlines must stay a prefix');
  assert.ok(trailing.content.includes(AGENTS_RULE_START));
  assert.equal(mergeAgentsRuleBlock(trailing.content).status, 'up-to-date');

  for (const whitespace of ['   ', '\n\n']) {
    const res = mergeAgentsRuleBlock(whitespace);
    assert.equal(res.ok, true);
    assert.ok(res.content.startsWith(whitespace), 'existing whitespace must stay a prefix');
    assert.ok(res.content.includes(AGENTS_RULE_START));
    assert.equal(mergeAgentsRuleBlock(res.content).status, 'up-to-date');
  }
});

test('mergeAgentsRuleBlock preserves CRLF line endings on Windows files', () => {
  const crlfDoc = '# Rules\r\n\r\nKeep things clean.\r\n';
  const res = mergeAgentsRuleBlock(crlfDoc);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'appended');
  assert.ok(!/(?<!\r)\n/.test(res.content), 'should contain only CRLF line endings');
});

test('mergeAgentsRuleBlock fails closed on unpaired, reversed, or duplicate markers', () => {
  const onlyStart = `# Rules\n${AGENTS_RULE_START}\nfoo\n`;
  assert.equal(mergeAgentsRuleBlock(onlyStart).ok, false);
  assert.equal(mergeAgentsRuleBlock(onlyStart).status, 'malformed-markers');

  const reversed = `${AGENTS_RULE_END}\nfoo\n${AGENTS_RULE_START}\n`;
  assert.equal(mergeAgentsRuleBlock(reversed).ok, false);

  const duplicate = `${AGENTS_RULE_START}\na\n${AGENTS_RULE_END}\n${AGENTS_RULE_START}\nb\n${AGENTS_RULE_END}\n`;
  assert.equal(mergeAgentsRuleBlock(duplicate).ok, false);
});

test('installAgentsRule writes atomically, creates backup on existing file, supports dry-run, and refuses symlinks', () => {
  withTempDir((dir) => {
    const file = join(dir, 'AGENTS.md');
    writeFileSync(file, '# Custom User Instructions\n\nDo not lose this.\n', 'utf8');

    // Dry-run does not modify disk
    const dry = installAgentsRule({ filePath: file, dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.status, 'would-append');
    assert.equal(dry.written, false);
    assert.equal(readFileSync(file, 'utf8'), '# Custom User Instructions\n\nDo not lose this.\n');

    // Real run appends and creates backup
    const first = installAgentsRule({ filePath: file });
    assert.equal(first.ok, true);
    assert.equal(first.status, 'appended');
    assert.equal(first.written, true);
    assert.ok(first.backup);
    assert.equal(readFileSync(first.backup, 'utf8'), '# Custom User Instructions\n\nDo not lose this.\n');
    const after = readFileSync(file, 'utf8');
    assert.ok(after.includes('Do not lose this.'));
    assert.ok(after.includes(AGENTS_RULE_START));

    // Second run is up-to-date and does not write
    const second = installAgentsRule({ filePath: file });
    assert.equal(second.ok, true);
    assert.equal(second.status, 'up-to-date');
    assert.equal(second.written, false);

    // Symlink refusal (best-effort on Windows if developer mode allows symlinks)
    const linkPath = join(dir, 'LINK_AGENTS.md');
    let linkCreated = false;
    try {
      symlinkSync(file, linkPath);
      linkCreated = true;
    } catch {
      linkCreated = false;
    }
    if (linkCreated) {
      const sym = installAgentsRule({ filePath: linkPath });
      assert.equal(sym.ok, false);
      assert.match(sym.message, /symbolic link/i);
    }
  });
});

test('CLI --agents-rule --global accepts explicit --agents targets and still requires --global', () => {
  withTempDir((dir) => {
    const env = { ...process.env, HOME: dir, USERPROFILE: dir, CODEX_HOME: '' };
    const explicit = spawnSync(process.execPath, [RUN_MJS, '--agents-rule', '--global', '--agents', 'codex', '--dry-run'], {
      cwd: dir,
      env,
      encoding: 'utf8',
    });
    assert.equal(explicit.status, 0, explicit.stderr || explicit.stdout);
    const parsed = JSON.parse(explicit.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.dryRun, true);
    assert.deepEqual(parsed.results.map((r) => r.target), ['codex']);

    const all = spawnSync(process.execPath, [RUN_MJS, '--agents-rule', '--global', '--agents=all', '--dry-run'], {
      cwd: dir,
      env,
      encoding: 'utf8',
    });
    assert.equal(all.status, 0, all.stderr || all.stdout);
    assert.equal(JSON.parse(all.stdout).results.length, GLOBAL_RULE_TARGETS.length);

    const noGlobal = spawnSync(process.execPath, [RUN_MJS, '--agents-rule', '--agents', 'codex', '--dry-run'], {
      cwd: dir,
      env,
      encoding: 'utf8',
    });
    assert.equal(noGlobal.status, 2);
    assert.match(noGlobal.stderr, /--agents with --agents-rule requires --global/);

    const globalAlone = spawnSync(process.execPath, [RUN_MJS, '--global', '--dry-run'], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(globalAlone.status, 2);
    assert.match(globalAlone.stderr, /--global is only supported with --agents-rule/);
  });
});

test('installAgentsRule restores the existing file mode under a restrictive umask', (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX file modes');
    return;
  }
  withTempDir((dir) => {
    const file = join(dir, 'CLAUDE.md');
    writeFileSync(file, '# Rules\n', 'utf8');
    chmodSync(file, 0o644);
    const res = spawnSync('/bin/sh', ['-c', `umask 077; "${process.execPath}" "${RUN_MJS}" --agents-rule "${file}"`], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.ok(readFileSync(file, 'utf8').includes(AGENTS_RULE_START));
    assert.equal(statSync(file).mode & 0o777, 0o644, 'existing 0644 mode must survive umask 0077');
  });
});

test('CLI --agents-rule works end-to-end with default AGENTS.md and explicit path', () => {
  withTempDir((dir) => {
    const raw = execFileSync(process.execPath, [RUN_MJS, '--agents-rule', '--dry-run'], {
      cwd: dir,
      encoding: 'utf8',
    });
    const parsed = JSON.parse(raw);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.status, 'would-create');
    // macOS reports the canonical cwd (/private/var/...), so compare the real directory.
    assert.equal(basename(parsed.path), 'AGENTS.md');
    assert.equal(realpathSync(dirname(parsed.path)), realpathSync(dir));

    const custom = join(dir, 'RULES.md');
    writeFileSync(custom, '# Existing\n', 'utf8');
    const raw2 = execFileSync(process.execPath, [RUN_MJS, '--agents-rule', custom], {
      cwd: dir,
      encoding: 'utf8',
    });
    const parsed2 = JSON.parse(raw2);
    assert.equal(parsed2.ok, true);
    assert.equal(parsed2.status, 'appended');
    assert.equal(parsed2.written, true);
    const body = readFileSync(custom, 'utf8');
    assert.ok(body.includes('# Existing'));
    assert.ok(body.includes(AGENTS_RULE_START));
  });
});

test('installGlobalAgentsRules auto-detects installed harnesses, coexists with Gentle AI markers/files, and skips uninstalled hosts', () => {
  withTempDir((home) => {
    // Seed only claude + antigravity (leave codex, gemini, opencode absent)
    mkdirSync(join(home, '.claude'), { recursive: true });
    const claudeMd = join(home, '.claude', 'CLAUDE.md');
    writeFileSync(
      claudeMd,
      '# User Claude Rules\n\n<!-- gentle-ai:remote-authorization -->\nKeep remote checks.\n<!-- /gentle-ai:remote-authorization -->\n',
      'utf8',
    );
    const agyRulesDir = join(home, '.gemini', 'config', 'rules');
    mkdirSync(agyRulesDir, { recursive: true });
    const gentlePersona = join(agyRulesDir, 'gentle-ai-01-persona.md');
    writeFileSync(gentlePersona, '# Gentle AI Persona\n', 'utf8');

    const report = installGlobalAgentsRules({ homeDir: home, env: {} });
    assert.equal(report.ok, true);
    assert.equal(report.global, true);
    assert.equal(report.detected, true);
    const targets = report.results.map((r) => r.target).sort();
    // Only claude & antigravity are detected: .gemini/config/rules alone must NOT falsely trigger gemini CLI
    assert.deepEqual(targets, ['antigravity', 'claude']);

    // Gentle AI block in CLAUDE.md is 100% untouched
    const claudeAfter = readFileSync(claudeMd, 'utf8');
    assert.ok(claudeAfter.includes('<!-- gentle-ai:remote-authorization -->'));
    assert.ok(claudeAfter.includes('Keep remote checks.'));
    assert.ok(claudeAfter.includes(AGENTS_RULE_START));

    // Gentle AI sibling rule file in Antigravity is 100% untouched, and our rule is in its own file
    assert.equal(readFileSync(gentlePersona, 'utf8'), '# Gentle AI Persona\n');
    const agyRule = join(agyRulesDir, 'mcp-code-mode-shell-rule.md');
    assert.ok(readFileSync(agyRule, 'utf8').includes(AGENTS_RULE_START));

    // Explicit empty agents list fails closed instead of falling back to auto-detect
    const empty = installGlobalAgentsRules({ agents: '', homeDir: home, env: {} });
    assert.equal(empty.ok, false);
    assert.match(empty.message, /non-empty/);

    // Unknown target fails cleanly
    const bad = installGlobalAgentsRules({ agents: 'unknown-host', homeDir: home, env: {} });
    assert.equal(bad.ok, false);
    assert.match(bad.message, /unknown --agents-rule --global target/);
  });
});

test('Packaged skills v24 and slim skill carry binary shell output rule without fuzzy > 8-16 KB frontmatter gate', () => {
  assert.equal(CANONICAL_SKILL_VERSION, '25');
  for (const target of ['default', 'commandcode', 'antigravity']) {
    const content = buildSkillContent(target);
    assert.match(content, /Never run npm test, node --test/);
    assert.match(content, /mcp-code-mode test -- <cmd>/);
  }
  const slim = renderSlimSkill();
  assert.match(slim, /Never run `npm test`, `node --test`/);
});
