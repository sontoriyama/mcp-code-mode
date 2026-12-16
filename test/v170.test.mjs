import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve, win32 } from 'node:path';
import test from 'node:test';
import { buildResultShape, formatBoundedEnvelope, grepSpill, resolveOutDirConfig } from '../src/executor.mjs';
import { findClosestMatch } from '../src/core.mjs';
import { runProgram } from '../src/lib.mjs';
import { createManifestTools } from '../src/manifest.mjs';
import { createDispatcher } from '../src/mcp-server.mjs';
import { createRegistry } from '../src/tools.mjs';

const RUNNER = resolve('src/run.mjs');

function runCli(args, env = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [RUNNER, ...args], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.stdin.end();
    child.on('close', (code) => {
      let envelope = null;
      try {
        envelope = JSON.parse(stdout.trim());
      } catch {
        envelope = null;
      }
      resolveRun({ code, stdout, stderr, envelope });
    });
  });
}

test('v1.7: formatBoundedEnvelope includes resultHead when budget allows and drops it on tight budgets', () => {
  const largeResult = {
    summary: { total: 400, failed: 58 },
    items: Array.from({ length: 80 }, (_, i) => ({ id: i, text: 'x'.repeat(120) })),
  };
  const envelope = {
    ok: true,
    version: '1.7.0',
    program: 'inline',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    logs: [],
    result: largeResult,
    stats: { toolCalls: 0, turnsSaved: 0, durationMs: 5 },
  };
  const text = JSON.stringify(envelope, null, 2);

  const roomy = formatBoundedEnvelope(
    { ok: true, envelope, text, maxChars: 4000, spillPath: '/tmp/spilled.json' },
    { hint: 'Truncated; inspect with spill.read("spilled.json").' },
  );
  assert.equal(roomy.truncated, true);
  const roomyParsed = JSON.parse(roomy.text);
  assert.equal(typeof roomyParsed.resultHead, 'string');
  assert.ok(roomyParsed.resultHead.includes('"total":400'));
  assert.ok(roomyParsed.resultHead.length <= 512);

  const tight = formatBoundedEnvelope(
    { ok: true, envelope, text, maxChars: 260, spillPath: '/tmp/spilled.json' },
    { hint: 'Truncated; inspect with spill.read("spilled.json").' },
  );
  assert.equal(tight.truncated, true);
  const tightParsed = JSON.parse(tight.text);
  assert.equal(tightParsed.resultHead, undefined);
  assert.equal(tightParsed.spill.path, '/tmp/spilled.json');

  const noMaxChars = formatBoundedEnvelope(
    { ok: true, envelope, text, maxChars: undefined, maxBytes: 400, spillPath: '/tmp/spilled.json' },
    { hint: 'Truncated; inspect with spill.read("spilled.json").' },
  );
  assert.equal(noMaxChars.truncated, true);
  assert.equal(JSON.parse(noMaxChars.text).resultHead, undefined);
});

test('v1.7: spill.grep supports limit alias and offsetsOnly mode (single-file, all, and MCP read_spill)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-v17-grep-'));
  try {
    const fileA = join(dir, 'a-2026-01-01T00-00-00-000Z-1-aaaaaaaa.json');
    const fileB = join(dir, 'b-2026-01-01T00-00-01-000Z-1-bbbbbbbb.json');
    writeFileSync(fileA, JSON.stringify({ rows: ['NEEDLE_1', 'NEEDLE_2', 'NEEDLE_3'] }), 'utf8');
    writeFileSync(fileB, JSON.stringify({ rows: ['NEEDLE_4', 'NEEDLE_5'] }), 'utf8');

    const single = grepSpill(dir, { name: 'a-2026-01-01T00-00-00-000Z-1-aaaaaaaa.json', pattern: 'NEEDLE_\\d', limit: 2, offsetsOnly: true });
    assert.equal(single.returned, 2);
    assert.equal(single.truncated, true);
    assert.equal(typeof single.matches[0].offset, 'number');
    assert.equal(Object.hasOwn(single.matches[0], 'match'), false);
    assert.equal(Object.hasOwn(single.matches[0], 'before'), false);
    assert.equal(Object.hasOwn(single.matches[0], 'after'), false);

    const allRes = grepSpill(dir, { all: true, pattern: 'NEEDLE_\\d', limit: 4, offsetsOnly: true });
    assert.equal(allRes.returned, 4);
    assert.equal(allRes.truncated, true);
    assert.equal(typeof allRes.matches[0].file, 'string');
    assert.equal(typeof allRes.matches[0].offset, 'number');
    assert.equal(Object.hasOwn(allRes.matches[0], 'match'), false);

    const streamedOffsets = grepSpill(dir, {
      name: 'a-2026-01-01T00-00-00-000Z-1-aaaaaaaa.json',
      pattern: 'NEEDLE_\\d',
      limit: 2,
      offsetsOnly: true,
      inMemoryLimitBytes: 1,
    });
    assert.equal(streamedOffsets.windowed, true);
    assert.equal(streamedOffsets.returned, 2);
    assert.equal(typeof streamedOffsets.matches[0].offset, 'number');
    assert.equal(Object.hasOwn(streamedOffsets.matches[0], 'match'), false);
    assert.equal(Object.hasOwn(streamedOffsets.matches[0], 'before'), false);
    assert.equal(Object.hasOwn(streamedOffsets.matches[0], 'after'), false);

    assert.throws(
      () => grepSpill(dir, { pattern: 'NEEDLE', offsetsOnly: 'yes' }),
      /offsetsOnly.*boolean/,
    );

    const dispatcher = createDispatcher({
      version: '1.7.0',
      registry: createRegistry({ plugins: [] }),
      outDir: dir,
    });
    await dispatcher.handleMessage({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } });
    const mcpRes = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'read_spill',
        arguments: {
          name: 'a-2026-01-01T00-00-00-000Z-1-aaaaaaaa.json',
          query: 'NEEDLE_\\d',
          maxMatches: 2,
          offsetsOnly: true,
        },
      },
    });
    const payload = JSON.parse(mcpRes.result.content[0].text);
    assert.equal(payload.returned, 2);
    assert.equal(Object.hasOwn(payload.matches[0], 'match'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v1.7: stats.cache reports cacheableTools: 0 and note when --cache has no MCP readOnlyHint tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-v17-cache-'));
  try {
    const cliRes = await runCli(['-e', 'return { ok: true };', '--cache', dir]);
    assert.equal(cliRes.code, 0, cliRes.stderr);
    assert.equal(cliRes.envelope.stats.cache.hits, 0);
    assert.equal(cliRes.envelope.stats.cache.misses, 0);
    assert.equal(cliRes.envelope.stats.cache.cacheableTools, 0);
    assert.match(cliRes.envelope.stats.cache.note, /readOnlyHint: true/);

    const libRes = await runProgram({
      code: 'return { ok: true };',
      config: { cacheDir: dir },
    });
    assert.equal(libRes.envelope.stats.cache.cacheableTools, 0);
    assert.match(libRes.envelope.stats.cache.note, /readOnlyHint: true/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v1.7: missing tool errors suggest closest match with did you mean', async () => {
  const typoRes = await runCli(['--plugins', 'gh', '-e', 'return await tools.gh.prList({});']);
  assert.equal(typoRes.code, 1);
  assert.match(typoRes.envelope.error.message, /tools\.gh\.prList does not exist; available: .*did you mean tools\.gh\.prStatus\?/);

  const snakeRes = await runCli(['--plugins', 'gh', '-e', 'return await tools.gh.pr_status({});']);
  assert.equal(snakeRes.code, 1);
  assert.match(snakeRes.envelope.error.message, /did you mean tools\.gh\.prStatus\?/);

  const callToolRes = await runCli(['--plugins', 'gh', '-e', 'return await callTool("gh.prList", {});']);
  assert.equal(callToolRes.code, 1);
  assert.match(callToolRes.envelope.error.message, /did you mean gh\.prStatus\?/);

  const unrelatedRes = await runCli(['--plugins', 'gh', '-e', 'return await tools.gh.zzzzCompletelyUnknown({});']);
  assert.equal(unrelatedRes.code, 1);
  assert.doesNotMatch(unrelatedRes.envelope.error.message, /did you mean/);
});

test('v1.7: extractMissingToolHint does not emit false does-not-exist on tools.mcp.<alias>()', async () => {
  const cacheMock = resolve('test/fixtures/cache-mock-mcp-server.mjs');
  const mcpAliasCall = await runCli([
    '--mcp', `cache=${process.execPath} "${cacheMock}"`,
    '-e', 'return await tools.mcp.cache({});',
  ]);
  assert.equal(mcpAliasCall.code, 1);
  assert.match(mcpAliasCall.envelope.error.message, /is not a function/);
  assert.doesNotMatch(mcpAliasCall.envelope.error.message, /does not exist/);

  assert.equal(findClosestMatch('ab', ['xy']), null);
  assert.equal(findClosestMatch('a', ['b']), null);
  assert.equal(findClosestMatch('ab', ['ac']), 'ac');
});

test('v1.7: createManifestTools reports path-based errors with minimal example', () => {
  assert.throws(
    () => createManifestTools(null),
    (err) => /manifest: expected object with a "tools" map, got null\. Example: /.test(err.message),
  );
  assert.throws(
    () => createManifestTools([]),
    (err) => /manifest: expected object with a "tools" map, got array\. Example: /.test(err.message),
  );
  assert.throws(
    () => createManifestTools({ tools: [{ name: 'git.log', cmd: 'git' }] }),
    (err) => /manifest\.tools: expected object mapping "ns\.tool" -> \{cmd,args,\.\.\.\}, got array\. Example: /.test(err.message),
  );
  assert.throws(
    () => createManifestTools({ tools: { 'git.log': {} } }),
    /manifest\.tools\["git\.log"\]\.cmd: expected non-empty string, got undefined/,
  );
  assert.throws(
    () => createManifestTools({ tools: { 'git.log': { cmd: 'git', args: 'status' } } }),
    /manifest\.tools\["git\.log"\]\.args: expected array of strings, got string/,
  );
  assert.throws(
    () => createManifestTools({ tools: { 'git.log': { cmd: 'git', args: ['status', 42] } } }),
    /manifest\.tools\["git\.log"\]\.args\[1\]: expected string, got number/,
  );
  assert.throws(
    () => createManifestTools({ tools: { 'git.log': { cmd: 'git', parse: 'yaml' } } }),
    /manifest\.tools\["git\.log"\]\.parse: expected "json" or "text", got "yaml"/,
  );
  assert.throws(
    () => createManifestTools({ tools: { 'git.log': { cmd: 'git', timeout: -5 } } }),
    /manifest\.tools\["git\.log"\]\.timeout: expected positive integer \(ms\), got number/,
  );
  assert.throws(
    () => createManifestTools({ tools: { 'git.log': { cmd: 'git', params: [] } } }),
    /manifest\.tools\["git\.log"\]\.params: expected object mapping paramName -> \{type\?,required\?,default\?\}, got array/,
  );
  assert.throws(
    () => createManifestTools({ tools: { 'git.log': { cmd: 'git', params: { n: 'int' } } } }),
    /manifest\.tools\["git\.log"\]\.params\["n"\]: expected object \{type\?,required\?,default\?,values\?\}, got string/,
  );
  assert.throws(
    () => createManifestTools({ tools: { 'git.log': { cmd: 'git', params: { n: { type: 'float' } } } } }),
    /manifest\.tools\["git\.log"\]\.params\["n"\]\.type: invalid type "float"/,
  );
});

test('v1.7: buildResultShape and formatBoundedEnvelope emit deterministic shape and resultHeadIsPartial', () => {
  assert.equal(buildResultShape(undefined), null);
  assert.deepEqual(buildResultShape(null), { type: 'null' });
  assert.deepEqual(buildResultShape(42), { type: 'number' });
  assert.deepEqual(buildResultShape(true), { type: 'boolean' });
  assert.deepEqual(buildResultShape('hello'), { type: 'string', length: 5 });

  assert.deepEqual(
    buildResultShape([{ id: 1, title: 'a' }, { id: 2, title: 'b' }]),
    { type: 'array', length: 2, itemKeys: ['id', 'title'], truncatedItemKeys: false },
  );

  const wideObj = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`k${i}`, i]));
  const wideShape = buildResultShape(wideObj);
  assert.equal(wideShape.type, 'object');
  assert.equal(wideShape.keys.length, 20);
  assert.equal(wideShape.truncatedKeys, true);

  const wideArrShape = buildResultShape([wideObj]);
  assert.equal(wideArrShape.type, 'array');
  assert.equal(wideArrShape.length, 1);
  assert.equal(wideArrShape.itemKeys.length, 20);
  assert.equal(wideArrShape.truncatedItemKeys, true);

  const smallResultLargeLogs = { ok: true, count: 2 };
  const largeLogsEnvelope = {
    ok: true,
    version: '1.7.2',
    program: 'inline',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    logs: Array.from({ length: 50 }, (_, i) => `log-line-${i}-${'y'.repeat(80)}`),
    result: smallResultLargeLogs,
    stats: { toolCalls: 0, turnsSaved: 0, durationMs: 5 },
  };
  const spilledSmallResult = formatBoundedEnvelope(
    {
      ok: true,
      envelope: largeLogsEnvelope,
      text: JSON.stringify(largeLogsEnvelope, null, 2),
      maxChars: 2000,
      spillPath: '/tmp/spilled-logs.json',
    },
    { hint: 'Truncated; inspect with spill.read("spilled-logs.json").' },
  );
  assert.equal(spilledSmallResult.truncated, true);
  const parsedSmall = JSON.parse(spilledSmallResult.text);
  assert.deepEqual(parsedSmall.resultShape, { type: 'object', keys: ['ok', 'count'], truncatedKeys: false });
  assert.equal(parsedSmall.resultHead, '{"ok":true,"count":2}');
  assert.equal(parsedSmall.resultHeadIsPartial, false);

  const largeArrayEnvelope = {
    ...largeLogsEnvelope,
    logs: [],
    result: Array.from({ length: 30 }, (_, i) => ({ id: i, body: 'z'.repeat(100) })),
  };
  const spilledArray = formatBoundedEnvelope(
    {
      ok: true,
      envelope: largeArrayEnvelope,
      text: JSON.stringify(largeArrayEnvelope, null, 2),
      maxChars: 2000,
      spillPath: '/tmp/spilled-arr.json',
    },
    { hint: 'Truncated; inspect with spill.read("spilled-arr.json").' },
  );
  const parsedArray = JSON.parse(spilledArray.text);
  assert.deepEqual(parsedArray.resultShape, { type: 'array', length: 30, itemKeys: ['id', 'body'], truncatedItemKeys: false });
  assert.equal(parsedArray.resultHeadIsPartial, true);

  assert.deepEqual(buildResultShape(Buffer.alloc(1024)), { type: 'bytes', length: 1024 });
  assert.deepEqual(buildResultShape(new Uint8Array(16)), { type: 'bytes', length: 16 });
  assert.deepEqual(buildResultShape([Buffer.alloc(8)]), { type: 'array', length: 1 });

  const hostileProxy = new Proxy({}, { ownKeys() { throw new Error('boom'); } });
  assert.equal(buildResultShape(hostileProxy), null);
  const proxyEnvelope = { ...largeLogsEnvelope, logs: [], result: hostileProxy };
  const spilledProxy = formatBoundedEnvelope(
    {
      ok: true,
      envelope: proxyEnvelope,
      text: 'x'.repeat(2000),
      maxChars: 500,
      spillPath: '/tmp/spilled-proxy.json',
    },
    { hint: 'Truncated; inspect with spill.read("spilled-proxy.json").' },
  );
  assert.equal(spilledProxy.truncated, true);
  assert.equal(JSON.parse(spilledProxy.text).resultShape, undefined);

  const midBudget = formatBoundedEnvelope(
    {
      ok: true,
      envelope: largeArrayEnvelope,
      text: JSON.stringify(largeArrayEnvelope, null, 2),
      maxChars: 600,
      spillPath: '/tmp/spilled-mid.json',
    },
    { hint: 'Truncated; inspect with spill.read("spilled-mid.json").' },
  );
  const parsedMid = JSON.parse(midBudget.text);
  assert.equal(parsedMid.resultHead, undefined);
  assert.deepEqual(parsedMid.resultShape, { type: 'array', length: 30, itemKeys: ['id', 'body'], truncatedItemKeys: false });
});

test('v1.7: --print-skill --slim outputs concise skill and rejects --slim without --print-skill', async () => {
  const fullRes = await runCli(['--print-skill']);
  assert.equal(fullRes.code, 0, fullRes.stderr);

  const slimRes = await runCli(['--print-skill', '--slim']);
  assert.equal(slimRes.code, 0, slimRes.stderr);
  assert.ok(slimRes.stdout.length < 1800, `expected slim skill < 1800 chars, got ${slimRes.stdout.length}`);
  assert.ok(slimRes.stdout.length < fullRes.stdout.length * 0.35);
  assert.match(slimRes.stdout, /mapBounded/);
  assert.match(slimRes.stdout, /spill\.grep/);
  assert.match(slimRes.stdout, /resultShape/);

  const genericSlim = await runCli(['--print-skill', 'generic', '--slim']);
  assert.equal(genericSlim.code, 0, genericSlim.stderr);
  assert.equal(genericSlim.stdout, slimRes.stdout);

  const badSlim = await runCli(['--slim', '-e', 'return 1;']);
  assert.equal(badSlim.code, 2);
  assert.match(badSlim.stderr, /--slim requires --print-skill/);

  const doctorSlim = await runCli(['--doctor', '--slim']);
  assert.equal(doctorSlim.code, 2);
  assert.match(doctorSlim.stderr, /--slim requires --print-skill/);

  const invalidTargetSlim = await runCli(['--print-skill', 'invalid-target', '--slim']);
  assert.equal(invalidTargetSlim.code, 2);
  assert.match(invalidTargetSlim.stderr, /unknown --print-skill target/);
});

test('v1.7: resolveOutDirConfig uses LOCALAPPDATA on win32 with tmpdir fallback and respects overrides', () => {
  const fakeLocalAppData = process.platform === 'win32'
    ? mkdtempSync(join(tmpdir(), 'codemode-localappdata-'))
    : 'C:\\Users\\demo\\AppData\\Local';
  try {
    const winCfg = resolveOutDirConfig({ LOCALAPPDATA: fakeLocalAppData }, 'C:\\repo', null, 'win32');
    assert.equal(winCfg.isManagedTemp, true);
    assert.ok(winCfg.rootDir.endsWith(win32.join('mcp-code-mode', 'spills')));
    assert.ok(winCfg.outDir.startsWith(winCfg.rootDir));

    const uncCfg = resolveOutDirConfig({ LOCALAPPDATA: '\\\\server\\share' }, 'C:\\repo', null, 'win32');
    assert.equal(uncCfg.isManagedTemp, true);
    assert.ok(!uncCfg.rootDir.includes('server'));

    const driveRelCfg = resolveOutDirConfig({ LOCALAPPDATA: '\\foo\\bar' }, 'C:\\repo', null, 'win32');
    assert.equal(driveRelCfg.isManagedTemp, true);
    assert.ok(!driveRelCfg.rootDir.includes('foo'));

    if (process.platform === 'win32') {
      const missingCfg = resolveOutDirConfig({ LOCALAPPDATA: join(fakeLocalAppData, 'missing-dir') }, 'C:\\repo', null, 'win32');
      assert.equal(missingCfg.isManagedTemp, true);
      assert.ok(!missingCfg.rootDir.includes('missing-dir'));
    }

    const relCfg = resolveOutDirConfig({ LOCALAPPDATA: 'relative\\path' }, 'C:\\repo', null, 'win32');
    assert.equal(relCfg.isManagedTemp, true);
    assert.ok(!relCfg.rootDir.includes('relative'));

    const emptyCfg = resolveOutDirConfig({}, 'C:\\repo', null, 'win32');
    assert.equal(emptyCfg.isManagedTemp, true);

    const overrideCfg = resolveOutDirConfig(
      { LOCALAPPDATA: fakeLocalAppData, CODEMODE_OUT_DIR: 'C:\\custom-spill' },
      'C:\\repo',
      null,
      'win32',
    );
    assert.equal(overrideCfg.isManagedTemp, false);
    assert.equal(overrideCfg.outDir, win32.resolve('C:\\custom-spill'));

    const linuxCfg = resolveOutDirConfig({ LOCALAPPDATA: '/should/be/ignored' }, '/repo', null, 'linux');
    assert.equal(linuxCfg.isManagedTemp, true);
    assert.ok(!linuxCfg.rootDir.includes('/should/be/ignored'));

    const linuxOverrideCfg = resolveOutDirConfig(
      { CODEMODE_OUT_DIR: '/custom-spill' },
      '/repo',
      null,
      'linux',
    );
    assert.equal(linuxOverrideCfg.isManagedTemp, false);
    assert.equal(linuxOverrideCfg.outDir, posix.resolve('/custom-spill'));
  } finally {
    if (process.platform === 'win32') {
      rmSync(fakeLocalAppData, { recursive: true, force: true });
    }
  }
});
