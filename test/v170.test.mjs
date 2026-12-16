import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { formatBoundedEnvelope, grepSpill } from '../src/executor.mjs';
import { findClosestMatch } from '../src/core.mjs';
import { runProgram } from '../src/lib.mjs';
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
