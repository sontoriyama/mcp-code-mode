import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import * as core from '../src/core.mjs';
import { execJson, execTool } from '../src/core.mjs';
import { EXIT_CODES, parseCliArgs } from '../src/run.mjs';
import { detectedTargets, KNOWN_MCP_TARGETS, setupMcpEntries, targetPath } from '../src/setup.mjs';
import { buildSkillContent } from '../src/skills-source.mjs';
import { makeDenyMatcher, TOOL_DENIED } from '../src/tools.mjs';

const execFileAsync = promisify(execFile);
const RUNNER = resolve('src/run.mjs');
const CACHE_MOCK = resolve('test/fixtures/cache-mock-mcp-server.mjs');
const SEARCH_CATALOG = resolve('test/fixtures/search-catalog-mcp-server.mjs');

async function runCli(args, envOverrides = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [RUNNER, ...args], {
      env: { ...process.env, ...envOverrides },
      maxBuffer: 16 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
    };
  }
}

test('Paso 8 P0: makeDenyMatcher matches short tool names when pattern has no dot, while keeping namespaced patterns scoped', () => {
  const shortExact = makeDenyMatcher(['read_item']);
  assert.equal(shortExact('mcp.cache.read_item'), true);
  assert.equal(shortExact('mcp.other.read_item'), true);
  assert.equal(shortExact('read_item'), true);
  assert.equal(shortExact('mcp.cache.read_item_2'), false);
  assert.equal(shortExact('mcp.cache.write_item'), false);

  const shortGlob = makeDenyMatcher(['search*']);
  assert.equal(shortGlob('gh.searchPRs'), true);
  assert.equal(shortGlob('mcp.github.search_issues'), true);
  assert.equal(shortGlob('search_all'), true);
  assert.equal(shortGlob('gh.prStatus'), false);

  const namespaced = makeDenyMatcher(['mcp.cache.read_item']);
  assert.equal(namespaced('mcp.cache.read_item'), true);
  assert.equal(namespaced('mcp.other.read_item'), false);
  assert.equal(namespaced('read_item'), false);
});

test('Paso 8 P0: CLI --deny-tools with short name blocks execution (TOOL_DENIED) and hides from --list-tools', async () => {
  const cacheSpec = `cache="${process.execPath}" "${CACHE_MOCK}"`;

  // 1. Short exact name hides mcp.cache.read_item from --list-tools and blocks direct call with TOOL_DENIED.
  const listed = await runCli(['--mcp', cacheSpec, '--deny-tools', 'read_item', '--list-tools']);
  assert.equal(listed.code, 0, listed.stderr);
  const listedJson = JSON.parse(listed.stdout);
  assert.equal(listedJson.tools.some((t) => t.name === 'mcp.cache.read_item'), false);

  const blocked = await runCli([
    '--mcp', cacheSpec,
    '--deny-tools', 'read_item',
    '-e', 'return await tools.mcp.cache.read_item({ id: 1 });',
  ]);
  assert.equal(blocked.code, 1);
  const blockedEnv = JSON.parse(blocked.stdout);
  assert.equal(blockedEnv.ok, false);
  assert.equal(blockedEnv.error.code, TOOL_DENIED);

  // 2. Short glob blocks gh.searchPRs while leaving gh.prStatus visible.
  const ghListed = await runCli(['--plugins', 'gh', '--deny-tools', 'search*', '--list-tools']);
  assert.equal(ghListed.code, 0, ghListed.stderr);
  const ghTools = JSON.parse(ghListed.stdout).tools.map((t) => t.name);
  assert.equal(ghTools.includes('gh.searchPRs'), false);
  assert.equal(ghTools.includes('gh.prStatus'), true);
});

test('Paso 8 P1.1: execTool and execJson honor opts.cwd and reject invalid cwd with TypeError', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-cwd-'));
  try {
    const realDir = realpathSync(dir);
    const out = await execTool('node.cwd', process.execPath, ['-e', 'process.stdout.write(process.cwd())'], { cwd: dir });
    assert.equal(realpathSync(out.trim()), realDir);

    const parsed = await execJson(
      'node.cwdJson',
      process.execPath,
      ['-e', 'process.stdout.write(JSON.stringify({ cwd: process.cwd() }))'],
      { cwd: dir },
    );
    assert.equal(realpathSync(parsed.cwd), realDir);

    for (const bad of ['', '   ', 123, null, {}]) {
      await assert.rejects(
        () => execTool('node.cwd', process.execPath, ['-e', ''], { cwd: bad }),
        { name: 'TypeError', message: /opts\.cwd must be a non-empty string/ },
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Paso 8 P1.2: --args-file loads large JSON (>40 KB), validates in --validate, and fails closed (exit 2) on invalid usage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-argsfile-'));
  try {
    // 1. Large JSON payload (>40 KB) works without hitting Windows argv limits.
    const bigFile = join(dir, 'big-args.json');
    const items = Array.from({ length: 1200 }, (_, i) => ({ id: i, pad: 'x'.repeat(24) }));
    writeFileSync(bigFile, JSON.stringify({ items, tag: 'paso8' }), 'utf8');
    assert.ok(readFileSync(bigFile).length > 40_000);

    const res = await runCli([
      '--args-file', bigFile,
      '-e', 'return { count: args.items.length, tag: args.tag };',
    ]);
    assert.equal(res.code, 0, res.stderr);
    const env = JSON.parse(res.stdout);
    assert.deepEqual(env.result, { count: 1200, tag: 'paso8' });

    // 2. Non-existent file -> exit 2
    const missing = await runCli(['--args-file', join(dir, 'nope.json'), '-e', 'return args;']);
    assert.equal(missing.code, EXIT_CODES.USAGE_ERROR);
    assert.match(missing.stderr, /cannot read --args-file/);

    // 3. Invalid JSON -> exit 2 (also under --validate)
    const badJson = join(dir, 'bad.json');
    writeFileSync(badJson, '{not-json', 'utf8');
    const badRes = await runCli(['--args-file', badJson, '-e', 'return args;']);
    assert.equal(badRes.code, EXIT_CODES.USAGE_ERROR);
    assert.match(badRes.stderr, /invalid JSON in --args-file/);

    const badVal = await runCli(['--validate', '--args-file', badJson, '-e', 'return args;']);
    assert.equal(badVal.code, EXIT_CODES.USAGE_ERROR);
    assert.match(badVal.stderr, /invalid JSON in --args-file/);

    // 4. Directory -> exit 2
    const dirRes = await runCli(['--args-file', dir, '-e', 'return args;']);
    assert.equal(dirRes.code, EXIT_CODES.USAGE_ERROR);

    // 5. Exceeds CODEMODE_MAX_STDIN_BYTES -> exit 2
    const overLimit = await runCli(
      ['--args-file', bigFile, '-e', 'return args;'],
      { CODEMODE_MAX_STDIN_BYTES: '1024' },
    );
    assert.equal(overLimit.code, EXIT_CODES.USAGE_ERROR);
    assert.match(overLimit.stderr, /--args-file exceeds limit/);

    // 6. Combined with positional jsonArgs -> exit 2
    assert.throws(
      () => parseCliArgs(['--args-file', bigFile, '-e', 'return args;', '{"a":1}']),
      /--args-file cannot be combined with positional jsonArgs/,
    );
    assert.throws(
      () => parseCliArgs(['--args-file']),
      /--args-file requires a file path/,
    );
    assert.throws(
      () => parseCliArgs(['--args-file', bigFile, '--list-tools']),
      /--args-file requires a program/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Paso 8 P1.3: execJson on non-JSON output includes actionable hint and bounded <=80-char excerpt', async () => {
  const longPlain = 'plain-text-line-' + 'A'.repeat(200);
  await assert.rejects(
    () => execJson('node.plain', process.execPath, ['-e', `process.stdout.write(${JSON.stringify(longPlain)})`]),
    (err) => {
      assert.equal(err.name, 'ToolCallError');
      assert.match(err.message, /invalid JSON from /);
      assert.match(err.message, /use execTool\(\) for plain-text output/);
      assert.match(err.message, /--json/);
      const gotMatch = err.message.match(/\(got: "([^"]+)"\)/);
      assert.ok(gotMatch, `expected bounded got excerpt in: ${err.message}`);
      assert.ok(gotMatch[1].length <= 80, `excerpt must be <= 80 chars, got ${gotMatch[1].length}`);
      assert.ok(gotMatch[1].endsWith('...'));
      return true;
    },
  );

  await assert.rejects(
    () => execJson('node.empty', process.execPath, ['-e', 'process.stdout.write("   ")']),
    (err) => {
      assert.equal(err.name, 'ToolCallError');
      assert.match(err.message, /<empty output>/);
      assert.match(err.message, /use execTool\(\)/);
      return true;
    },
  );
});

test('Paso 8 P1.4: CLI --list-tools caps 200 tools by default with truncated+hint, and supports --filter, --limit, --offset, --all', async () => {
  const searchSpec = `search="${process.execPath}" "${SEARCH_CATALOG}" 200 --typed`;

  // 1. Default --list-tools caps output instead of dumping ~259 KB.
  const defRes = await runCli(['--mcp', searchSpec, '--list-tools']);
  assert.equal(defRes.code, 0, defRes.stderr);
  assert.ok(defRes.stdout.length < 48_000, `expected bounded output (<48 KB), got ${defRes.stdout.length}`);
  const defJson = JSON.parse(defRes.stdout);
  assert.equal(defJson.total, 200);
  assert.equal(defJson.offset, 0);
  assert.equal(defJson.truncated, true);
  assert.equal(defJson.nextOffset, defJson.tools.length);
  assert.ok(defJson.tools.length > 0 && defJson.tools.length <= 50);
  assert.match(defJson.hint, /--filter.*--offset.*--limit.*--all/);

  // 2. Explicit pagination --limit / --offset
  const pageRes = await runCli(['--mcp', searchSpec, '--list-tools', '--limit', '5', '--offset', '10']);
  assert.equal(pageRes.code, 0, pageRes.stderr);
  const pageJson = JSON.parse(pageRes.stdout);
  assert.equal(pageJson.tools.length, 5);
  assert.equal(pageJson.total, 200);
  assert.equal(pageJson.offset, 10);
  assert.equal(pageJson.truncated, true);
  assert.equal(pageJson.nextOffset, 15);

  // 3. --all returns all 200 tools with truncated: false
  const allRes = await runCli(['--mcp', searchSpec, '--list-tools', '--all']);
  assert.equal(allRes.code, 0, allRes.stderr);
  const allJson = JSON.parse(allRes.stdout);
  assert.equal(allJson.tools.length, 200);
  assert.equal(allJson.total, 200);
  assert.equal(allJson.truncated, false);
  assert.equal(allJson.hint, undefined);

  // 4. Invalid flag combinations fail closed
  assert.throws(() => parseCliArgs(['--list-tools', '--all', '--limit', '5']), /--all cannot be combined with --limit/);
  assert.throws(() => parseCliArgs(['--limit', '5', '-e', 'return 1;']), /--limit requires --list-tools/);
  assert.throws(() => parseCliArgs(['--offset', '5', '-e', 'return 1;']), /--offset requires --list-tools/);
  assert.throws(() => parseCliArgs(['--all', '-e', 'return 1;']), /--all requires --list-tools/);
  assert.throws(
    () => parseCliArgs(['--list-tools', 'foo', '--filter', 'bar']),
    /--filter cannot be combined with a positional --list-tools filter/,
  );
});

test('Paso 8 P2: spill hint and skills reinforce passing spill.path, and commandcode setup target is opt-in only', async () => {
  // 1. Truncated envelope hint reinforces passing spill.path
  const spillDir = mkdtempSync(join(tmpdir(), 'codemode-p8-spill-'));
  try {
    const res = await runCli(
      ['--spill-dir', spillDir, '-e', 'return "z".repeat(5000);'],
      { CODEMODE_MAX_OUTPUT_CHARS: '600' },
    );
    assert.equal(res.code, 0, res.stderr);
    const env = JSON.parse(res.stdout);
    assert.equal(env.truncated, true);
    assert.match(env.hint, /always pass spill\.path/);
  } finally {
    rmSync(spillDir, { recursive: true, force: true });
  }

  // 2. Packaged skill reinforces passing spill.path instead of bare spill.read()
  const skill = buildSkillContent('default');
  assert.match(skill, /Always pass spill\.path/);
  assert.doesNotMatch(skill, /return spill\.read\(\)\./);

  // 3. commandcode target is opt-in: never auto-detected even if ~/.commandcode/mcp.json exists,
  //    but works when explicitly passed via --agents commandcode.
  const ccSpec = KNOWN_MCP_TARGETS.find((t) => t.id === 'commandcode');
  assert.ok(ccSpec, 'commandcode must be registered in KNOWN_MCP_TARGETS');
  assert.equal(ccSpec.optIn, true);

  const fakeHome = mkdtempSync(join(tmpdir(), 'codemode-cc-home-'));
  try {
    mkdirSync(join(fakeHome, '.commandcode'), { recursive: true });
    writeFileSync(join(fakeHome, '.commandcode', 'mcp.json'), JSON.stringify({ mcpServers: {} }, null, 2), 'utf8');

    const detected = detectedTargets(fakeHome);
    assert.equal(detected.some((t) => t.id === 'commandcode'), false, 'commandcode must not be auto-detected');

    const autoSetup = setupMcpEntries({ command: process.execPath, homeDir: fakeHome, dryRun: true });
    assert.equal(autoSetup.results.some((r) => r.target === 'commandcode'), false);

    const explicit = setupMcpEntries({ command: process.execPath, agents: ['commandcode'], homeDir: fakeHome });
    assert.equal(explicit.results.length, 1);
    assert.equal(explicit.results[0].target, 'commandcode');
    assert.equal(explicit.results[0].status, 'added');
    const writtenPath = targetPath(ccSpec, fakeHome);
    assert.equal(writtenPath, join(fakeHome, '.commandcode', 'mcp.json'));
    const written = JSON.parse(readFileSync(writtenPath, 'utf8'));
    assert.ok(written.mcpServers?.codemode, 'expected codemode entry in ~/.commandcode/mcp.json');
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('CLI --help and --help-all document write-plan flags, all built-in plugins, and --deny-servers in usage lines', async () => {
  const shortRes = await runCli(['--help']);
  assert.equal(shortRes.code, 0, shortRes.stderr);
  assert.ok(shortRes.stdout.length <= 2400, `expected compact --help (<=2400 chars), got ${shortRes.stdout.length}`);
  for (const token of ['--verify-plan', '--execute-plan', '--replay-store', 'gh,engram,moli,obscura']) {
    assert.ok(shortRes.stdout.includes(token), `expected --help to include ${token}`);
  }

  const fullRes = await runCli(['--help-all']);
  assert.equal(fullRes.code, 0, fullRes.stderr);
  for (const token of ['--verify-plan', '--execute-plan', '--replay-store', 'gh,engram,moli,obscura']) {
    assert.ok(fullRes.stdout.includes(token), `expected --help-all to include ${token}`);
  }

  const usageLinesWithDenyTools = fullRes.stdout
    .split(/\r?\n/)
    .filter((line) => /^ {2}mcp-code-mode /.test(line) && line.includes('--deny-tools <csv>'));
  assert.ok(usageLinesWithDenyTools.length >= 6, `expected >=6 usage lines with --deny-tools, got ${usageLinesWithDenyTools.length}`);
  for (const line of usageLinesWithDenyTools) {
    assert.ok(line.includes('--deny-servers <csv>'), `expected usage line to include --deny-servers <csv>: ${line}`);
  }
});

test('execTool adds actionable Windows .cmd/.bat hint only on win32 ENOENT for extensionless commands', async () => {
  assert.equal(typeof core.formatExecErrorDetail, 'function', 'expected formatExecErrorDetail helper export');

  const enoent = Object.assign(new Error('spawn npm ENOENT'), { code: 'ENOENT' });
  const winHint = core.formatExecErrorDetail(enoent, 'npm', 'win32');
  assert.match(winHint, /code:ENOENT/);
  assert.match(winHint, /\.cmd\/\.bat/i);
  assert.match(winHint, /npm\.cmd/);

  // Directory segment with dot, extensionless executable -> still gets hint
  const dotDirHint = core.formatExecErrorDetail(enoent, 'C:\\tools.v1\\pnpm', 'win32');
  assert.match(dotDirHint, /pnpm\.cmd/);

  // Command already has extension -> no shim hint
  const hasExt = core.formatExecErrorDetail(enoent, 'npm.cmd', 'win32');
  assert.doesNotMatch(hasExt, /\.cmd\/\.bat/i);
  const exeExt = core.formatExecErrorDetail(enoent, 'tool.exe', 'win32');
  assert.doesNotMatch(exeExt, /\.cmd\/\.bat/i);

  // Non-win32 platforms -> no Windows shim hint
  const linuxMsg = core.formatExecErrorDetail(enoent, 'npm', 'linux');
  assert.doesNotMatch(linuxMsg, /\.cmd\/\.bat/i);

  // Non-ENOENT error on win32 -> no Windows shim hint
  const eacces = Object.assign(new Error('spawn npm EACCES'), { code: 'EACCES' });
  assert.doesNotMatch(core.formatExecErrorDetail(eacces, 'npm', 'win32'), /\.cmd\/\.bat/i);

  // Live execTool check on Windows (no shell: true, real ENOENT)
  if (process.platform === 'win32') {
    await assert.rejects(
      () => execTool('win.shim', '__codemode_missing_shim_xyz__', []),
      (err) => {
        assert.equal(err.name, 'ToolCallError');
        assert.match(err.message, /code:ENOENT/);
        assert.match(err.message, /\.cmd\/\.bat/i);
        assert.match(err.message, /__codemode_missing_shim_xyz__\.cmd/);
        return true;
      },
    );
    await assert.rejects(
      () => execTool('win.exe', '__codemode_missing_bin_xyz__.exe', []),
      (err) => {
        assert.equal(err.name, 'ToolCallError');
        assert.match(err.message, /code:ENOENT/);
        assert.doesNotMatch(err.message, /\.cmd\/\.bat/i);
        return true;
      },
    );
  }
});
