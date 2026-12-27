import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { formatEntryParams, formatEntrySignature } from '../src/ts-types.mjs';
import { compactInputSchema } from '../src/mcp-client.mjs';
import { runDoctor, installAllSkills, installSkill, detectPathShadowing, readPackageVersionForBin, projectCompactDoctor, COMPACT_DOCTOR_MAX_CHARS } from '../src/doctor.mjs';
import { setupMcpEntries, describeMcpEntry } from '../src/setup.mjs';
import { isAliasFullyDenied } from '../src/tools.mjs';
import { runProgram } from '../src/lib.mjs';

const RUN = resolve('src/run.mjs');

function runCli(args, env = {}) {
  return new Promise((resolveRun) => {
    execFile(process.execPath, [RUN, ...args], {
      env: { ...process.env, CODEMODE_QUIET: '1', ...env },
      maxBuffer: 10 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      resolveRun({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout,
        stderr,
      });
    });
  });
}

test('M1: formatEntryParams and formatEntrySignature omit prose descriptions and use compact TypeScript syntax', () => {
  const schema = {
    type: 'object',
    properties: {
      pageId: { type: 'integer', description: 'Targets a specific page by ID.' },
      uid: { type: 'string', description: 'The uid of an element on the page from the page content snapshot.' },
      dblClick: { type: 'boolean', description: 'Set to true for double clicks. Default is false.' },
      includeSnapshot: { type: 'boolean', default: false, description: 'Whether to include a snapshot in the response.' },
      mode: { type: 'string', enum: ['fast', 'full'], description: 'Execution mode.' },
      tags: { type: 'array', items: { type: 'integer' }, description: 'Numeric tag ids.' },
      parenDefault: { type: 'string', default: 'a)b', description: 'Default containing closing paren.' },
    },
    required: ['pageId', 'uid'],
  };
  const params = compactInputSchema(schema);
  assert.match(params.pageId, /Targets a specific page by ID\./, 'params still retains descriptions');

  const sig = formatEntrySignature({
    name: 'mcp.chrome-devtools.click',
    params,
  });
  assert.equal(
    sig,
    'mcp.chrome-devtools.click(pageId: number, uid: string, dblClick?: boolean, includeSnapshot?: boolean, mode?: fast|full, tags?: number[], parenDefault?: string): unknown',
  );
  assert.doesNotMatch(sig, /Targets a specific page/);
  assert.doesNotMatch(sig, /required/);
  assert.doesNotMatch(sig, /optional/);
  assert.doesNotMatch(sig, /default:/);

  // Plugin-style parenthetical notes (`optional; ...`) are also stripped cleanly.
  assert.equal(
    formatEntryParams({
      repo: 'owner/name (required)',
      compact: 'boolean (optional; omits reviews, comments)',
      limit: 'positive int',
    }),
    'repo: owner/name, compact?: boolean, limit: positive int',
  );
});

test('M2: --doctor omits commandWarningRef w1 on missing/missing-file entries, keeps it on configured .cmd shim entries', (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows .cmd shim warning test');
    return;
  }
  const home = mkdtempSync(join(tmpdir(), 'codemode-m2-doctor-'));
  const binDir = join(home, 'bin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, 'mcp-code-mode.cmd'), '@echo off\r\n');
  const prevPath = process.env.PATH;
  const prevPathext = process.env.PATHEXT;
  try {
    process.env.PATH = binDir;
    process.env.PATHEXT = '.EXE;.CMD;.BAT;.COM';

    // 1. Fresh home with no configured codemode entries -> zero warnings, no w1 on missing/missing-file.
    const emptyReport = runDoctor({ version: 'test', homeDir: home, skillsPolicy: 'off' });
    assert.equal(emptyReport.mcpWarnings, undefined, 'no mcpWarnings when nothing is configured with a shim');
    for (const entry of emptyReport.mcpEntries) {
      assert.equal(entry.commandWarningRef, undefined, `entry ${entry.id} (${entry.status}) must not carry w1`);
    }

    // 2. Configure one entry with --no-direct-node (writes "mcp-code-mode" -> .cmd shim) and one with --direct-node.
    const shimSetup = setupMcpEntries({ agents: ['cursor'], homeDir: home, directNode: false });
    assert.equal(shimSetup.ok, true);
    const directSetup = setupMcpEntries({ agents: ['claude'], homeDir: home, directNode: true });
    assert.equal(directSetup.ok, true);

    const mixedReport = runDoctor({ version: 'test', homeDir: home, skillsPolicy: 'off' });
    assert.ok(mixedReport.mcpWarnings && Object.keys(mixedReport.mcpWarnings).length === 1);
    assert.match(mixedReport.mcpWarnings.w1, /mcp-code-mode\.cmd/i);
    assert.match(mixedReport.mcpWarnings.w1, /--setup --direct-node/);

    const cursorEntry = mixedReport.mcpEntries.find((e) => e.id === 'cursor');
    const claudeEntry = mixedReport.mcpEntries.find((e) => e.id === 'claude');
    const otherMissing = mixedReport.mcpEntries.filter((e) => e.status === 'missing' || e.status === 'missing-file');

    assert.equal(cursorEntry.status, 'ok');
    assert.equal(cursorEntry.commandWarningRef, 'w1', 'configured .cmd shim entry keeps w1');
    assert.equal(claudeEntry.status, 'ok');
    assert.equal(claudeEntry.commandWarningRef, undefined, 'direct-node entry has no shim warning');
    assert.ok(otherMissing.length > 0);
    for (const entry of otherMissing) {
      assert.equal(entry.commandWarningRef, undefined, `missing entry ${entry.id} must not carry w1`);
    }
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevPathext === undefined) delete process.env.PATHEXT;
    else process.env.PATHEXT = prevPathext;
    rmSync(home, { recursive: true, force: true });
  }
});

test('M3: --install-skill all installs/updates only detected harnesses without creating orphan directories', async () => {
  const emptyHome = mkdtempSync(join(tmpdir(), 'codemode-m3-empty-'));
  const partialHome = mkdtempSync(join(tmpdir(), 'codemode-m3-partial-'));
  try {
    // 1. Empty home: skips all 4 harnesses, creates no orphan directories, returns hint.
    const emptyRes = installAllSkills({ homeDir: emptyHome });
    assert.equal(emptyRes.ok, true);
    assert.equal(emptyRes.target, 'all');
    assert.equal(emptyRes.results.length, 4);
    assert.ok(emptyRes.results.every((r) => r.status === 'skipped' && r.ok === true));
    assert.match(emptyRes.hint, /no known skill harnesses detected/i);
    assert.equal(existsSync(join(emptyHome, '.commandcode')), false);
    assert.equal(existsSync(join(emptyHome, '.gemini')), false);
    assert.equal(existsSync(join(emptyHome, '.pig')), false);
    assert.equal(existsSync(join(emptyHome, 'workspace')), false);

    // 1b. Explicit --install-skill muse skips without creating orphan ~/workspace/custom-skills when undetected.
    const skippedMuse = installSkill({ target: 'muse', homeDir: emptyHome });
    assert.equal(skippedMuse.ok, true);
    assert.equal(skippedMuse.status, 'skipped');
    assert.equal(skippedMuse.reason, 'agent not detected');
    assert.equal(existsSync(join(emptyHome, 'workspace')), false);

    // 1c. When ~/workspace/custom-skills exists, --install-skill muse installs idempotently with name/description frontmatter.
    mkdirSync(join(emptyHome, 'workspace', 'custom-skills'), { recursive: true });
    const installedMuse = installSkill({ target: 'muse', homeDir: emptyHome });
    assert.equal(installedMuse.ok, true);
    assert.equal(installedMuse.status, 'installed');
    assert.equal(existsSync(installedMuse.path), true);
    const museContent = readFileSync(installedMuse.path, 'utf8');
    assert.match(museContent, /^---\r?\nname:\s*mcp-code-mode\r?\n/);
    assert.match(museContent, /\ndescription:/);
    const repeatMuse = installSkill({ target: 'muse', homeDir: emptyHome });
    assert.equal(repeatMuse.ok, true);
    assert.equal(repeatMuse.status, 'up-to-date');

    // 2. Partial home: only .gemini exists -> installs antigravity, skips commandcode, pig & muse.
    mkdirSync(join(partialHome, '.gemini'), { recursive: true });
    const partialRes = installAllSkills({ homeDir: partialHome });
    assert.equal(partialRes.ok, true);
    assert.equal(partialRes.hint, undefined);
    const byTarget = Object.fromEntries(partialRes.results.map((r) => [r.target, r]));
    assert.equal(byTarget.antigravity.status, 'installed');
    assert.equal(byTarget.commandcode.status, 'skipped');
    assert.equal(byTarget.pig.status, 'skipped');
    assert.equal(byTarget.muse.status, 'skipped');
    assert.equal(existsSync(byTarget.antigravity.path), true);
    assert.equal(existsSync(join(partialHome, '.commandcode')), false);
    assert.equal(existsSync(join(partialHome, '.pig')), false);
    assert.equal(existsSync(join(partialHome, 'workspace')), false);

    // 3. Explicit single target still creates its folder even when undetected.
    const explicitPig = installSkill({ target: 'pig', homeDir: partialHome });
    assert.equal(explicitPig.ok, true);
    assert.equal(explicitPig.status, 'installed');
    assert.equal(existsSync(explicitPig.path), true);

    // 4. --help-all documents the detected-only behavior of --install-skill all.
    const help = await runCli(['--help-all']);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /--install-skill[\s\S]*detected harnesses/i);
  } finally {
    rmSync(emptyHome, { recursive: true, force: true });
    rmSync(partialHome, { recursive: true, force: true });
  }
});

test('M4: fully denied MCP servers (--deny-servers and --deny-tools mcp.<alias>.*) are never spawned in --list-tools or run_code', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-m4-nospawn-'));
  try {
    const markerFile = join(dir, 'canary-spawned.txt');
    const canaryServer = join(dir, 'canary-mcp.mjs');
    writeFileSync(
      canaryServer,
      [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(markerFile)}, 'SPAWNED', 'utf8');`,
        'process.exit(1);',
      ].join('\n'),
      'utf8',
    );
    const cacheMock = resolve('test/fixtures/cache-mock-mcp-server.mjs');
    const mcpConfigPath = join(dir, 'mcp_config.json');
    writeFileSync(
      mcpConfigPath,
      JSON.stringify({
        mcpServers: {
          canary: { command: process.execPath, args: [canaryServer] },
          cache: { command: process.execPath, args: [cacheMock] },
        },
      }),
      'utf8',
    );

    // 1. --deny-tools "mcp.canary.*" in --list-tools: cache is listed, canary is NEVER spawned.
    const listedByToolDeny = await runCli([
      '--mcp-config', mcpConfigPath,
      '--deny-tools', 'mcp.canary.*',
      '--list-tools',
    ]);
    assert.equal(listedByToolDeny.code, 0, listedByToolDeny.stderr);
    assert.equal(existsSync(markerFile), false, 'canary server must NOT be spawned when denied via --deny-tools mcp.canary.*');
    const payload1 = JSON.parse(listedByToolDeny.stdout);
    assert.ok(payload1.tools.some((t) => t.name === 'mcp.cache.read_item'));
    assert.equal(payload1.unavailable, undefined);

    // 2. --deny-servers canary in --list-tools: cache is listed, canary is NEVER spawned.
    const listedByServerDeny = await runCli([
      '--mcp-config', mcpConfigPath,
      '--deny-servers', 'canary',
      '--list-tools',
    ]);
    assert.equal(listedByServerDeny.code, 0, listedByServerDeny.stderr);
    assert.equal(existsSync(markerFile), false, 'canary server must NOT be spawned when denied via --deny-servers canary');
    const payload2 = JSON.parse(listedByServerDeny.stdout);
    assert.ok(payload2.tools.some((t) => t.name === 'mcp.cache.read_item'));
    assert.equal(payload2.unavailable, undefined);

    // 3. Direct call in -e fails with TOOL_DENIED and NEVER spawns canary.
    const directCall = await runCli([
      '--mcp-config', mcpConfigPath,
      '--deny-servers', 'canary',
      '-e', 'return await tools.mcp.canary.ping({});',
    ]);
    assert.equal(directCall.code, 1);
    assert.equal(existsSync(markerFile), false, 'canary server must NOT be spawned on denied direct call');
    const errEnv = JSON.parse(directCall.stdout);
    assert.equal(errEnv.ok, false);
    assert.match(errEnv.error.message, /denied/i);

    // 4. listTools() inside -e skips canary without spawning it.
    const inProgramList = await runCli([
      '--mcp-config', mcpConfigPath,
      '--deny-servers', 'canary',
      '-e', 'const list = await listTools(); return list.map((t) => t.name);',
    ]);
    assert.equal(inProgramList.code, 0, inProgramList.stderr);
    assert.equal(existsSync(markerFile), false, 'canary server must NOT be spawned by in-program listTools()');
    const listEnv = JSON.parse(inProgramList.stdout);
    assert.ok(listEnv.result.includes('mcp.cache.read_item'));

    // 5. Invalid --deny-servers values (missing or metacharacters) fail closed with exit 2.
    const badFlag = await runCli(['--deny-servers']);
    assert.equal(badFlag.code, 2);
    assert.match(badFlag.stderr, /--deny-servers/);

    for (const badAlias of ['*', 'foo.bar', 'chrome*', '__proto__']) {
      const res = await runCli(['--deny-servers', badAlias, '--list-tools']);
      assert.equal(res.code, 2, `expected exit 2 for --deny-servers ${badAlias}`);
      assert.match(res.stderr, /invalid MCP server alias/i);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M4: isAliasFullyDenied edge cases and lib runProgram denyServers skip spawn', async () => {
  assert.equal(isAliasFullyDenied('chrome-devtools', null), false);
  assert.equal(isAliasFullyDenied('chrome-devtools', []), false);
  assert.equal(isAliasFullyDenied('chrome-devtools', ['mcp.chrome-devtools.*']), true);
  assert.equal(isAliasFullyDenied('chrome-devtools', ['mcp.*']), true);
  assert.equal(isAliasFullyDenied('chrome-devtools', ['*']), true);
  assert.equal(isAliasFullyDenied('chrome-devtools', ['mcp.chrome-*']), true);
  assert.equal(isAliasFullyDenied('chrome-devtools', ['mcp.chrome-devtools.click']), false);
  assert.equal(isAliasFullyDenied('chrome-devtools', ['mcp.chrome-devtools.click*']), false);
  assert.equal(isAliasFullyDenied('chrome-devtools-2', ['mcp.chrome-devtools.*']), false);
  assert.equal(isAliasFullyDenied('chrome-devtools', ['click*']), false);
  assert.throws(() => isAliasFullyDenied('chrome-devtools', 'mcp.chrome-devtools.*'), TypeError);

  await assert.rejects(
    () => runProgram({ code: 'return 1;', config: { denyServers: 'canary' } }),
    TypeError,
  );

  for (const badAlias of ['*', 'foo.bar', 'chrome*', '__proto__']) {
    await assert.rejects(
      () => runProgram({ code: 'return 1;', config: { denyServers: [badAlias] } }),
      /invalid MCP server alias/i,
    );
  }

  // Regular file named .gemini / .commandcode / .pig must NOT be treated as a detected harness directory.
  const fileHome = mkdtempSync(join(tmpdir(), 'codemode-m3-regfile-'));
  try {
    writeFileSync(join(fileHome, '.gemini'), 'not-a-directory', 'utf8');
    writeFileSync(join(fileHome, '.commandcode'), 'not-a-directory', 'utf8');
    writeFileSync(join(fileHome, '.pig'), 'not-a-directory', 'utf8');
    const regFileRes = installAllSkills({ homeDir: fileHome });
    assert.equal(regFileRes.ok, true);
    assert.ok(regFileRes.results.every((r) => r.status === 'skipped'));
    assert.match(regFileRes.hint, /no known skill harnesses detected/i);
  } finally {
    rmSync(fileHome, { recursive: true, force: true });
  }

  const dir = mkdtempSync(join(tmpdir(), 'codemode-m4-lib-'));
  try {
    const markerFile = join(dir, 'lib-canary.txt');
    const canaryServer = join(dir, 'canary.mjs');
    writeFileSync(
      canaryServer,
      [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(markerFile)}, 'SPAWNED', 'utf8');`,
        'process.exit(1);',
      ].join('\n'),
      'utf8',
    );
    const cacheMock = resolve('test/fixtures/cache-mock-mcp-server.mjs');
    const { envelope } = await runProgram({
      code: 'const items = await listTools(); return items.map((t) => t.name);',
      config: {
        mcpServers: {
          canary: { command: process.execPath, args: [canaryServer] },
          cache: { command: process.execPath, args: [cacheMock] },
        },
        denyServers: ['canary'],
      },
    });
    assert.equal(envelope.ok, true);
    assert.equal(existsSync(markerFile), false, 'lib runProgram with denyServers must not spawn canary');
    assert.ok(envelope.result.includes('mcp.cache.read_item'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor: additive top-level warnings highlight QuickJS, skill drift, and global PATH version mismatch without breaking ok:true', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-doctor-warnings-'));
  try {
    const fakeHome = join(dir, 'home');
    const fakeBinDir = join(dir, 'global-bin');
    const fakePkgDir = join(fakeBinDir, 'node_modules', '@sontoriyama', 'mcp-code-mode');
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(fakePkgDir, { recursive: true });

    // 1. Seed a drifted skill (same skill_version, modified body)
    const installed = installSkill({ target: 'antigravity', homeDir: fakeHome });
    assert.equal(installed.ok, true);
    const original = readFileSync(installed.path, 'utf8');
    writeFileSync(installed.path, `${original}\n<!-- local drift -->\n`, 'utf8');

    // 2. Seed a fake global mcp-code-mode binary on PATH with an older package.json version (1.8.3)
    const binName = process.platform === 'win32' ? 'mcp-code-mode.cmd' : 'mcp-code-mode';
    const fakeBin = join(fakeBinDir, binName);
    writeFileSync(fakeBin, '#!/bin/sh\necho 1.8.3\n', 'utf8');
    if (process.platform !== 'win32') chmodSync(fakeBin, 0o755);
    writeFileSync(join(fakePkgDir, 'package.json'), JSON.stringify({ name: '@sontoriyama/mcp-code-mode', version: '1.8.3' }), 'utf8');

    const envMismatch = process.platform === 'win32'
      ? { PATH: fakeBinDir, PATHEXT: '.CMD;.EXE;.BAT' }
      : { PATH: fakeBinDir };

    const report = runDoctor({
      version: '2.6.0',
      homeDir: fakeHome,
      skillsPolicy: 'warn',
      env: envMismatch,
    });

    assert.equal(report.ok, true, 'advisory warnings must preserve ok: true');
    assert.ok(Array.isArray(report.warnings), 'warnings summary must be present');
    const codes = report.warnings.map((w) => w.code);
    assert.ok(codes.includes('SKILL_DRIFT'), `expected SKILL_DRIFT in ${JSON.stringify(codes)}`);
    assert.ok(codes.includes('GLOBAL_VERSION_MISMATCH'), `expected GLOBAL_VERSION_MISMATCH in ${JSON.stringify(codes)}`);
    if (report.sandbox?.quickjs?.status !== 'available') {
      assert.ok(codes.includes('QUICKJS_NOT_INSTALLED'), `expected QUICKJS_NOT_INSTALLED in ${JSON.stringify(codes)}`);
    }
    const mismatchWarn = report.warnings.find((w) => w.code === 'GLOBAL_VERSION_MISMATCH');
    assert.match(mismatchWarn.message, /v1\.8\.3/);
    assert.match(mismatchWarn.message, /v2\.6\.0/);

    // 3. Matching global version must NOT emit GLOBAL_VERSION_MISMATCH
    writeFileSync(join(fakePkgDir, 'package.json'), JSON.stringify({ name: '@sontoriyama/mcp-code-mode', version: '2.6.0' }), 'utf8');
    const matching = runDoctor({
      version: '2.6.0',
      homeDir: fakeHome,
      skillsPolicy: 'warn',
      env: envMismatch,
    });
    assert.equal(matching.ok, true);
    assert.ok(!(matching.warnings ?? []).some((w) => w.code === 'GLOBAL_VERSION_MISMATCH'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0.2: detectPathShadowing covers empty PATH, duplicate dirs, win32 PATHEXT order, pnpm/npm shims, and local-checkout vs path-active', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-path-shadow-'));
  try {
    // 1. Empty PATH
    const empty = detectPathShadowing('2.8.2', { env: { PATH: '' }, platform: 'linux' });
    assert.equal(empty.found, 0);
    assert.equal(empty.shadowed, false);
    assert.equal(empty.runningFrom, 'unlisted');
    assert.equal(empty.active, null);
    assert.deepEqual(empty.entries, []);

    // 2. pnpm/volta style external store shim ($basedir / %~dp0 pointing outside node_modules sibling)
    const pnpmBin = join(dir, 'pnpm-bin');
    const pnpmStorePkg = join(dir, 'pnpm-store', '5', 'node_modules', '@sontoriyama', 'mcp-code-mode');
    mkdirSync(pnpmBin, { recursive: true });
    mkdirSync(join(pnpmStorePkg, 'src'), { recursive: true });
    const pnpmPkgJson = join(pnpmStorePkg, 'package.json');
    writeFileSync(pnpmPkgJson, JSON.stringify({ name: '@sontoriyama/mcp-code-mode', version: '2.7.1' }), 'utf8');
    writeFileSync(join(pnpmStorePkg, 'src', 'run.mjs'), '// stub\n', 'utf8');

    const relToStoreRun = '../pnpm-store/5/node_modules/@sontoriyama/mcp-code-mode/src/run.mjs';
    // Extensionless POSIX shim (ignored on win32 unless PATHEXT has "", resolved on linux)
    const posixShim = join(pnpmBin, 'mcp-code-mode');
    writeFileSync(posixShim, `#!/bin/sh\nbasedir=$(dirname "$0")\nexec node "$basedir/${relToStoreRun}" "$@"\n`, 'utf8');
    if (process.platform !== 'win32') chmodSync(posixShim, 0o755);
    // Windows .cmd shim using %~dp0
    const cmdShim = join(pnpmBin, 'mcp-code-mode.cmd');
    writeFileSync(cmdShim, `@ECHO off\r\nnode "%~dp0\\${relToStoreRun.replace(/\//g, '\\')}" %*\r\n`, 'utf8');

    assert.equal(readPackageVersionForBin(cmdShim).version, '2.7.1');
    assert.equal(readPackageVersionForBin(posixShim).version, '2.7.1');

    // Windows drive-letter absolute path inside a .cmd shim must not be joined against binDir on POSIX
    const winDriveShim = join(pnpmBin, 'mcp-code-mode-drive.cmd');
    writeFileSync(winDriveShim, '@ECHO off\r\nnode "C:\\nonexistent\\node_modules\\@sontoriyama\\mcp-code-mode\\src\\run.mjs" %*\r\n', 'utf8');
    assert.equal(readPackageVersionForBin(winDriveShim).version, null);

    // 3. Second global bin directory with newer v2.8.2 + same-dir .exe vs .cmd precedence on win32
    const npmBin = join(dir, 'npm-bin');
    const npmPkg = join(npmBin, 'node_modules', '@sontoriyama', 'mcp-code-mode');
    mkdirSync(npmPkg, { recursive: true });
    const npmPkgJson = join(npmPkg, 'package.json');
    writeFileSync(npmPkgJson, JSON.stringify({ name: '@sontoriyama/mcp-code-mode', version: '2.8.2' }), 'utf8');
    writeFileSync(join(npmBin, 'mcp-code-mode'), '#!/bin/sh\n', 'utf8');
    if (process.platform !== 'win32') chmodSync(join(npmBin, 'mcp-code-mode'), 0o755);
    writeFileSync(join(npmBin, 'mcp-code-mode.cmd'), '@ECHO off\r\n', 'utf8');
    writeFileSync(join(npmBin, 'mcp-code-mode.exe'), Buffer.from([0x4d, 0x5a, 0x90, 0x00])); // binary PE header (NUL byte safe)

    // On win32: duplicate quoted pnpmBin + npmBin; extensionless `mcp-code-mode` must NOT be picked,
    // and inside npmBin `.exe` must precede `.cmd` per PATHEXT='.COM;.EXE;.BAT;.CMD'.
    const winShadow = detectPathShadowing('2.8.2', {
      env: {
        PATH: `"${pnpmBin}";${pnpmBin.toUpperCase()};${npmBin}`,
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
      },
      platform: 'win32',
      ownPackagePath: npmPkgJson,
    });
    assert.equal(winShadow.found, 3, `expected [pnpm .cmd, npm .exe, npm .cmd], got ${JSON.stringify(winShadow.entries)}`);
    assert.equal(winShadow.shadowed, true);
    assert.equal(winShadow.entries[0].path, cmdShim);
    assert.equal(winShadow.entries[0].version, '2.7.1');
    assert.equal(winShadow.entries[1].path, join(npmBin, 'mcp-code-mode.exe'));
    assert.equal(winShadow.entries[2].path, join(npmBin, 'mcp-code-mode.cmd'));
    assert.equal(winShadow.runningFrom, 'path-shadowed');
    assert.match(winShadow.hint, /Remove duplicate global installs/);

    // Single matching entry on PATH -> shadowed: false, runningFrom: 'path-active'
    const cleanActive = detectPathShadowing('2.7.1', {
      env: { PATH: `${pnpmBin};"${pnpmBin}"`, PATHEXT: '.CMD' },
      platform: 'win32',
      ownPackagePath: pnpmPkgJson,
    });
    assert.equal(cleanActive.found, 1);
    assert.equal(cleanActive.shadowed, false);
    assert.equal(cleanActive.runningFrom, 'path-active');
    assert.equal(cleanActive.hint, undefined);

    // Local checkout v2.8.2 while single PATH entry is v2.7.1 -> shadowed: true, runningFrom: 'local-checkout'
    const localVsOldGlobal = detectPathShadowing('2.8.2', {
      env: { PATH: pnpmBin, PATHEXT: '.CMD' },
      platform: 'win32',
    });
    assert.equal(localVsOldGlobal.found, 1);
    assert.equal(localVsOldGlobal.shadowed, true);
    assert.equal(localVsOldGlobal.runningFrom, 'local-checkout');
    assert.match(localVsOldGlobal.hint, /v2\.7\.1/);

    // runDoctor surfaces PATH_SHADOWING warning when multiple binaries exist on PATH
    const fakeHome = join(dir, 'home');
    mkdirSync(fakeHome, { recursive: true });
    const doc = runDoctor({
      version: '2.8.2',
      homeDir: fakeHome,
      skillsPolicy: 'off',
      env: process.platform === 'win32'
        ? { PATH: `${pnpmBin};${npmBin}`, PATHEXT: '.CMD;.EXE' }
        : { PATH: `${pnpmBin}:${npmBin}` },
    });
    assert.equal(doc.ok, true);
    assert.equal(doc.pathShadowing.shadowed, true);
    const shadowWarn = (doc.warnings ?? []).find((w) => w.code === 'PATH_SHADOWING');
    assert.ok(shadowWarn, `expected PATH_SHADOWING in ${JSON.stringify(doc.warnings)}`);
    assert.match(shadowWarn.message, /Multiple mcp-code-mode executables found on PATH/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1.5: types.d.ts declares CompactEnvelope, SpillReadResult, SpillGrepMatch, SpillGrepResult, and RunProgramConfig compact/verbose', () => {
  const dts = readFileSync(resolve('types.d.ts'), 'utf8');
  for (const needle of [
    'export interface CompactEnvelope {',
    'export interface SpillReadResult {',
    'nextOffset: number | null;',
    'export interface SpillGrepMatch {',
    'export interface SpillGrepResult {',
    'compact?: boolean;',
    'verbose?: boolean;',
  ]) {
    assert.ok(dts.includes(needle), `types.d.ts missing: ${needle}`);
  }
});

test('doctor compact projection stays under 1.5 KB and drops fix commands when they are too long', () => {
  const report = {
    ok: false,
    version: '9.9.9',
    node: { ok: true },
    outDir: { ok: false },
    warnings: Array.from({ length: 12 }, (_, i) => ({ code: 'SKILL_OUTDATED', target: `t${i}`, message: 'm', fix: 'x'.repeat(300) })),
    skills: [{ target: 'a', status: 'outdated', blocking: true }, { target: 'b', status: 'ok', blocking: false }],
    pathShadowing: { shadowed: true },
    savings: { enabled: false },
    mcpEntries: [{ status: 'ok' }, { status: 'missing' }, { status: 'ok' }],
  };
  const compact = projectCompactDoctor(report);
  assert.ok(JSON.stringify(compact).length <= COMPACT_DOCTOR_MAX_CHARS);
  assert.deepEqual(compact.failed, ['outDir not writable', 'skill a: outdated']);
  assert.deepEqual(compact.agents, { ok: 2, missing: 1 });
  assert.deepEqual(compact.skills, { outdated: 1, ok: 1 });
  assert.equal(compact.pathShadowed, true);
  assert.equal(compact.warnings[0].fix, undefined);
  assert.match(compact.hint, /--doctor without --compact/);
});

test('doctor compact projection hides per-target differs/unsupported noise from agents', () => {
  const report = {
    ok: true,
    version: '9.9.9',
    node: { ok: true },
    outDir: { ok: true },
    warnings: [],
    skills: [],
    pathShadowing: { shadowed: false },
    savings: { enabled: false },
    mcpEntries: [
      { status: 'ok' },
      { status: 'differs' },
      { status: 'differs' },
      { status: 'unsupported' },
    ],
  };
  const compact = projectCompactDoctor(report);
  assert.deepEqual(compact.agents, { ok: 1 });
  assert.equal(compact.agentsDrift, 3);
});

test('doctor reports mcp-code-mode --serve-mcp entries missing upstream flags (JSON and TOML)', () => {
  const home = mkdtempSync(join(tmpdir(), 'codemode-doctor-upstreams-'));
  try {
    // cursor: JSON target, entry that starts the server with no tool source.
    mkdirSync(join(home, '.cursor'), { recursive: true });
    const cursorCfg = join(home, '.cursor', 'mcp.json');
    writeFileSync(cursorCfg, JSON.stringify({ mcpServers: { codemode: { command: 'mcp-code-mode', args: ['--serve-mcp'] } } }));
    // codex: TOML target, same gap.
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(join(home, '.codex', 'config.toml'), '[mcp_servers.codemode]\ncommand = "mcp-code-mode"\nargs = ["--serve-mcp"]\n');
    // claude: healthy entry that carries --mcp-config.
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { codemode: { command: 'mcp-code-mode', args: ['--serve-mcp', '--mcp-config', '/abs/up.json'] } } }));

    const report = runDoctor({ version: 'test', homeDir: home, skillsPolicy: 'off' });
    const noUpstream = (report.warnings ?? []).filter((w) => w.code === 'AGENT_NO_UPSTREAMS');
    assert.equal(noUpstream.length, 1, 'one aggregated warning for entries serving without upstreams');
    assert.match(noUpstream[0].message, /cursor/);
    assert.match(noUpstream[0].message, /codex/);
    assert.doesNotMatch(noUpstream[0].message, /claude/);
    assert.match(noUpstream[0].message, /tools\.\*/);
    assert.match(noUpstream[0].message, /--mcp-config/);
    assert.match(noUpstream[0].fix, /--mcp-config/);

    assert.equal(report.mcpEntries.find((e) => e.id === 'cursor').noUpstreams, true);
    assert.equal(report.mcpEntries.find((e) => e.id === 'codex').noUpstreams, true);
    assert.equal(report.mcpEntries.find((e) => e.id === 'claude').noUpstreams, undefined);
    assert.equal(report.mcpEntries.find((e) => e.id === 'claude').status, 'ok');
    assert.equal(report.ok, true, 'the finding stays advisory and never fails --doctor');

    // Adding --mcp-config clears the finding for that agent.
    writeFileSync(cursorCfg, JSON.stringify({ mcpServers: { codemode: { command: 'mcp-code-mode', args: ['--serve-mcp', '--mcp-config', '/abs/up.json'] } } }));
    const fixed = runDoctor({ version: 'test', homeDir: home, skillsPolicy: 'off' });
    const after = (fixed.warnings ?? []).filter((w) => w.code === 'AGENT_NO_UPSTREAMS');
    assert.equal(after.length, 1);
    assert.doesNotMatch(after[0].message, /cursor/);
    assert.match(after[0].message, /codex/);
    assert.equal(fixed.mcpEntries.find((e) => e.id === 'cursor').noUpstreams, undefined);

    // Compact projection keeps the cause and its actionable fix within budget.
    const compact = projectCompactDoctor(fixed);
    const compactWarning = compact.warnings.find((w) => w.code === 'AGENT_NO_UPSTREAMS');
    assert.ok(compactWarning, 'compact keeps the AGENT_NO_UPSTREAMS warning');
    assert.match(compactWarning.fix, /codex/);
    assert.equal(compact.ok, true);
    assert.ok(JSON.stringify(compact).length <= COMPACT_DOCTOR_MAX_CHARS);

    // Any other server command that happens to use --serve-mcp is never flagged.
    writeFileSync(cursorCfg, JSON.stringify({ mcpServers: { codemode: { command: 'my-wrapper', args: ['--serve-mcp'] } } }));
    assert.equal(describeMcpEntry({ targetId: 'cursor', homeDir: home }).noUpstreams, undefined, 'non mcp-code-mode command is never flagged');
    // --serve-mcp swallowed as another flag's value is not a serve invocation.
    writeFileSync(cursorCfg, JSON.stringify({ mcpServers: { codemode: { command: 'mcp-code-mode', args: ['--catalog-limit', '--serve-mcp'] } } }));
    assert.equal(describeMcpEntry({ targetId: 'cursor', homeDir: home }).noUpstreams, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
