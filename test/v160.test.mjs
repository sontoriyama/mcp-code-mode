import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT_CODES, parseCliArgs } from '../src/run.mjs';
import { buildSkillContent, CANONICAL_SKILL_VERSION, renderSlimSkill, SKILL_TARGETS } from '../src/skills-source.mjs';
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
    assert.match(onDisk, /QUOTA_TOOL_CALLS/, `${target} skill should document quota codes`);
    assert.match(onDisk, /DESTRUCTIVE_TOOL_BLOCKED/, `${target} skill should document destructive policy code`);
    assert.match(onDisk, /SANDBOX_ESCAPE_BLOCKED/, `${target} skill should document sandbox escape code`);
    assert.match(onDisk, /O\(N(?:²|\^2)\)/, `${target} skill should document O(N²) context-bloat defense`);
    assert.match(onDisk, /--compact --always-spill/, `${target} skill should document --compact --always-spill triage pattern`);
    if (target !== 'pig') {
      assert.match(onDisk, /`signal` \(`AbortSignal`\)/, `${target} skill should document signal in inline scope`);
    }
  }
  assert.match(renderSlimSkill(), /QUOTA_TOOL_CALLS/, 'slim skill should document quota codes');
  assert.match(renderSlimSkill(), /DESTRUCTIVE_TOOL_BLOCKED/, 'slim skill should document destructive policy code');
  assert.match(renderSlimSkill(), /SANDBOX_ESCAPE_BLOCKED/, 'slim skill should document sandbox escape code');
  assert.match(renderSlimSkill(), /O\(N(?:²|\^2)\)/, 'slim skill should document O(N²) context-bloat defense');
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

test('P2: --sandbox quickjs supports single-file .mjs without imports and rejects import/named-export', async () => {
  const { validateProgram, executeProgram } = await import('../src/executor.mjs');
  const { loadQuickJSModule } = await import('../src/sandbox/index.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'codemode-p2-qjs-mjs-'));
  try {
    const validFile = join(dir, 'valid.mjs');
    writeFileSync(validFile, 'export default async function run({ args }) { return { doubled: (args.n || 0) * 2 }; }\n', 'utf8');
    const val = validateProgram({ mode: 'file', programPath: validFile, sandbox: 'quickjs' });
    assert.equal(val.ok, true);
    assert.equal(val.syntax, 'module');

    let hasQuickJS = false;
    try {
      await loadQuickJSModule();
      hasQuickJS = true;
    } catch {
      hasQuickJS = false;
    }
    if (hasQuickJS) {
      const execRes = await executeProgram({
        mode: 'file',
        programPath: validFile,
        args: { n: 21 },
        version: '1.6.0',
        sandbox: 'quickjs',
      });
      assert.equal(execRes.ok, true);
      assert.deepEqual(execRes.envelope.result, { doubled: 42 });
    }

    const forbiddenCases = [
      "import fs from 'node:fs';\nexport default async function run() { return 1; }\n",
      "export default async function run() { return await import('node:fs'); }\n",
      "export default async function run() { return import.meta.url; }\n",
      "export { foo } from './other.mjs';\nexport default async function run() { return 1; }\n",
      "export const helper = 1;\nexport default async function run() { return helper; }\n",
      "/* c */ import fs from 'node:fs';\nexport default async function run() { return 1; }\n",
      "export{foo};\nexport default async function run() { return 1; }\n",
      "export{\nfoo\n}from'./x.mjs';\nexport default async function run() { return 1; }\n",
      "if (true) { export default async function run() { return 1; } }\n",
    ];
    for (let i = 0; i < forbiddenCases.length; i += 1) {
      const badFile = join(dir, `bad-${i}.mjs`);
      writeFileSync(badFile, forbiddenCases[i], 'utf8');
      const badVal = validateProgram({ mode: 'file', programPath: badFile, sandbox: 'quickjs' });
      assert.equal(badVal.ok, false, `case ${i} must fail`);
      assert.equal(badVal.error.code, 'SANDBOX_IMPORT_ERROR', `case ${i} must return SANDBOX_IMPORT_ERROR`);
    }

    const topReturnFile = join(dir, 'top-return.mjs');
    writeFileSync(topReturnFile, 'return 1;\nexport default async function run() { return 2; }\n', 'utf8');
    const topReturnVal = validateProgram({ mode: 'file', programPath: topReturnFile, sandbox: 'quickjs' });
    assert.equal(topReturnVal.ok, false);
    assert.equal(topReturnVal.error.kind, 'syntax');

    const regressionCases = [
      {
        name: 'strings-and-templates',
        code: "export default async function run({ args }) { const a = 'import('; const b = `import.meta\\nexport default 1`; return { n: args.n, ok: a.length > 0 && b.length > 0 }; }\n",
        expected: { n: 21, ok: true },
      },
      {
        name: 'comments-with-import-export',
        code: "// import fs from 'node:fs'\n/*\nimport x from 'y'\nexport default 1\n*/\nexport default async function run({ args }) { return { n: args.n }; }\n",
        expected: { n: 21 },
      },
      {
        name: 'top-level-args-no-shadow',
        code: 'const args = { limit: 10 };\nexport default async function run({ args: input }) { return { limit: args.limit, n: input.n }; }\n',
        expected: { limit: 10, n: 21 },
      },
      {
        name: 'no-space-after-default',
        code: 'export default({ args }) => ({ n: args.n });\n',
        expected: { n: 21 },
      },
      {
        name: 'leading-block-comment',
        code: '/* entry */ export default async function run({ args }) { return { n: args.n }; }\n',
        expected: { n: 21 },
      },
      {
        name: 'shebang',
        code: '#!/usr/bin/env node\nexport default async function run({ args }) { return { n: args.n }; }\n',
        expected: { n: 21 },
      },
      {
        name: 'asi-and-named-binding',
        code: "export default async function run({ args }) { return { tag: run.name + ':' + args.n }; }\n[1, 2].map((x) => x);\n",
        expected: { tag: 'run:21' },
      },
      {
        name: 'anonymous-function-asi',
        code: 'export default async function({ args }) { return { n: args.n }; }\n[1].map((x) => x);\n',
        expected: { n: 21 },
      },
    ];
    for (const rc of regressionCases) {
      const f = join(dir, `${rc.name}.mjs`);
      writeFileSync(f, rc.code, 'utf8');
      const v = validateProgram({ mode: 'file', programPath: f, sandbox: 'quickjs' });
      assert.equal(v.ok, true, `${rc.name} must validate`);
      if (hasQuickJS) {
        const res = await executeProgram({
          mode: 'file',
          programPath: f,
          args: { n: 21 },
          version: '1.6.0',
          sandbox: 'quickjs',
        });
        assert.equal(res.ok, true, `${rc.name} must execute`);
        assert.deepEqual(res.envelope.result, rc.expected);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2: stats.context.compressionRatio reports orthogonal savings on 1-to-1 filtered calls while keeping turnsSaved: 0', async () => {
  const { executeProgram } = await import('../src/executor.mjs');
  let upstreamChars = 0;
  let calls = 0;
  const registry = {
    mock: {
      big: async () => {
        calls += 1;
        const payload = { items: Array.from({ length: 200 }, (_, i) => ({ id: i, text: 'x'.repeat(180) })) };
        upstreamChars += JSON.stringify(payload).length;
        return payload;
      },
      tiny: async () => {
        calls += 1;
        const payload = { ok: true };
        upstreamChars += JSON.stringify(payload).length;
        return payload;
      },
    },
  };

  const filtered = await executeProgram({
    mode: 'code',
    source: 'const d = await tools.mock.big(); return { count: d.items.length };',
    registry,
    getToolCallCount: () => calls,
    getUpstreamChars: () => upstreamChars,
    version: '1.6.0',
    maxChars: 32000,
  });
  assert.equal(filtered.ok, true);
  assert.equal(filtered.envelope.stats.turnsSaved, 0);
  const ctx = filtered.envelope.stats.context;
  assert.equal(ctx.compressionRatio, Number((ctx.avoidedChars / ctx.upstreamChars).toFixed(3)));
  assert.ok(ctx.compressionRatio > 0.9);

  upstreamChars = 0;
  calls = 0;
  const tiny = await executeProgram({
    mode: 'code',
    source: 'return await tools.mock.tiny();',
    registry,
    getToolCallCount: () => calls,
    getUpstreamChars: () => upstreamChars,
    version: '1.6.0',
    maxChars: 32000,
  });
  assert.equal(tiny.ok, true);
  assert.equal(tiny.envelope.stats.turnsSaved, 0);
  assert.equal(tiny.envelope.stats.context.avoidedChars, 0);
  assert.equal(tiny.envelope.stats.context.compressionRatio, 0);
});

test('P2: --help-all mentions multiline -e Windows .cmd workaround (stdin, --body-file, --direct-node)', async () => {
  const stdout = await new Promise((resolve, reject) => {
    execFile(process.execPath, [RUNNER, '--help-all'], (err, out) => (err ? reject(err) : resolve(out)));
  });
  assert.match(stdout, /multiline -e scripts/i);
  assert.match(stdout, /Windows \.cmd/i);
  assert.match(stdout, /stdin \(-\)/);
  assert.match(stdout, /--body-file/);
  assert.match(stdout, /--direct-node/);
});
