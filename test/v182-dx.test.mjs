import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { mapBounded } from '../src/core.mjs';
import { createSpillHelper } from '../src/executor.mjs';
import { createMcpBridge } from '../src/mcp-client.mjs';
import { createDispatcher } from '../src/mcp-server.mjs';
import { loadQuickJSModule } from '../src/sandbox/index.mjs';
import { searchTools, tokenize } from '../src/tool-search.mjs';
import { createRegistry } from '../src/tools.mjs';

const execFileAsync = promisify(execFile);
const RUNNER = resolve('src/run.mjs');
const CACHE_MOCK = resolve('test/fixtures/cache-mock-mcp-server.mjs');

let realQuickJS = null;
try {
  realQuickJS = await loadQuickJSModule();
} catch {
  realQuickJS = null;
}

async function runCli(args, env = {}) {
  try {
    const res = await execFileAsync(process.execPath, [RUNNER, ...args], {
      env: { ...process.env, ...env },
      maxBuffer: 1024 * 1024,
    });
    return { code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

test('spill.grep rejects unknown option "context" with did-you-mean "contextChars"', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcm-dx-'));
  try {
    const spill = createSpillHelper(dir);
    assert.throws(
      () => spill.grep({ pattern: 'x', context: 0 }),
      (err) => err instanceof TypeError
        && err.message.includes('unknown option "context"')
        && err.message.includes('did you mean "contextChars"?'),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spill.read rejects unknown option "limit" and lists maxChars', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcm-dx-'));
  try {
    const spill = createSpillHelper(dir);
    assert.throws(
      () => spill.read({ offset: 0, limit: 100 }),
      (err) => err instanceof TypeError
        && err.message.includes('unknown option "limit"')
        && err.message.includes('maxChars'),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spill.read rejects inherited prototype keys like toString without leaking native code', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcm-dx-'));
  try {
    const spill = createSpillHelper(dir);
    assert.throws(
      () => spill.read({ toString: 1 }),
      (err) => err instanceof TypeError
        && err.message.includes('unknown option "toString"')
        && !err.message.includes('[native code]'),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spill.list rejects unknown options', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcm-dx-'));
  try {
    const spill = createSpillHelper(dir);
    assert.throws(
      () => spill.list({ unknownKey: 1 }),
      (err) => err instanceof TypeError && err.message.includes('unknown option "unknownKey"'),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('valid spill.grep({ contextChars: 0 }) and offsetsOnly: true work on spilled output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcm-dx-'));
  try {
    const r1 = await runCli(['--always-spill', '-e', 'return "PREFIX_" + "A".repeat(200) + "_NEEDLE_" + "B".repeat(200);'], { CODEMODE_OUT_DIR: dir });
    assert.equal(r1.code, 0);
    const env1 = JSON.parse(r1.stdout);
    assert.ok(env1.spill?.path);

    const r2 = await runCli(
      ['-e', 'return { ctx0: spill.grep({ pattern: "NEEDLE", path: args.p, contextChars: 0 }), off: spill.grep({ pattern: "NEEDLE", path: args.p, offsetsOnly: true }) };', JSON.stringify({ p: env1.spill.path })],
      { CODEMODE_OUT_DIR: dir },
    );
    assert.equal(r2.code, 0);
    const env2 = JSON.parse(r2.stdout);
    assert.equal(env2.result.ctx0.matches[0].before, '');
    assert.equal(env2.result.ctx0.matches[0].after, '');
    assert.deepEqual(Object.keys(env2.result.off.matches[0]), ['offset']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--help documents spill.grep options and stdout/stderr 2>&1 warning', async () => {
  const res = await runCli(['--help']);
  assert.equal(res.code, 0);
  const help = res.stdout + '\n' + res.stderr;
  for (const token of ['contextChars', 'maxMatches', 'offsetsOnly', 'maxChars', '2>&1', 'CODEMODE_QUIET=1']) {
    assert.ok(help.includes(token), `expected --help to include ${token}`);
  }
});

test('--print-skill --slim documents maxChars instead of limit for spill.read', async () => {
  const res = await runCli(['--print-skill', '--slim']);
  assert.equal(res.code, 0);
  assert.ok(res.stdout.includes('maxChars'));
  assert.ok(!res.stdout.includes('spill.read({ name, offset, limit })'));
});

test('-e SyntaxError with Unexpected end of input includes stdin / --body-file hint', async () => {
  const res = await runCli(['-e', "const x = 'unterminated"]);
  assert.equal(res.code, 1);
  const env = JSON.parse(res.stdout);
  assert.equal(env.error.name, 'SyntaxError');
  assert.ok(env.error.message.includes('--body-file'));
  assert.ok(env.error.message.includes('stdin'));
  assert.ok(!env.error.message.includes('TypeScript'), 'non-TS syntax error must not get TS hint');
});

test('opts.signal validation rejects mapBounded 2-arg (item, signal) mistake with actionable TypeError', async () => {
  const res = await runCli([
    '-e',
    'return await mapBounded([1, 2], 2, (x, signal) => tools.mcp.cache.read_item({ id: x }, { signal }));',
    '--mcp',
    `cache=${process.execPath} "${CACHE_MOCK}"`,
  ]);
  assert.equal(res.code, 1);
  const env = JSON.parse(res.stdout);
  assert.equal(env.ok, false);
  assert.equal(env.error.name, 'TypeError');
  assert.match(env.error.message, /AbortSignal/);
  assert.match(env.error.message, /\(item, index, signal\)/);
  assert.equal(env.stats.toolCalls, 0, 'invalid opts.signal must fail before counting or dispatching');

  const outer = await runCli([
    '-e',
    'return await mapBounded([1], 2, (x) => x, { signal: 0 });',
  ]);
  assert.equal(outer.code, 1);
  const outerEnv = JSON.parse(outer.stdout);
  assert.equal(outerEnv.error.name, 'TypeError');
  assert.match(outerEnv.error.message, /AbortSignal/);
  assert.match(outerEnv.error.message, /\(item, index, signal\)/);

  // Direct execTool also validates opts.signal before counting or dispatching.
  const execBad = await runCli([
    '-e',
    'return await mapBounded([1, 2], 2, (x, signal) => execTool("node.ver", args.bin, ["-v"], { signal }));',
    JSON.stringify({ bin: process.execPath }),
  ]);
  assert.equal(execBad.code, 1);
  const execBadEnv = JSON.parse(execBad.stdout);
  assert.equal(execBadEnv.error.name, 'TypeError');
  assert.match(execBadEnv.error.message, /AbortSignal/);
  assert.equal(execBadEnv.stats.toolCalls, 0, 'invalid opts.signal on execTool must not count as a call');

  // Duck-typed signal missing removeEventListener is rejected cleanly (no finally TypeError).
  await assert.rejects(
    () => mapBounded([1], 1, (x) => x, { signal: { aborted: false, addEventListener() {} } }),
    (err) => err instanceof TypeError && /AbortSignal/.test(err.message),
  );
});

test('tools.<alias>.<tool> and callTool("<alias>.<tool>") suggest tools.mcp.<alias>.<tool> in host and QuickJS', async () => {
  const mcpFlag = `cache=${process.execPath} "${CACHE_MOCK}"`;
  const hostDirect = await runCli(['-e', 'return await tools.cache.read_item({ id: 1 });', '--mcp', mcpFlag]);
  assert.equal(hostDirect.code, 1);
  const hostDirectEnv = JSON.parse(hostDirect.stdout);
  assert.match(hostDirectEnv.error.message, /tools\.mcp\.cache\.read_item/);

  const hostCall = await runCli(['-e', 'return await callTool("cache.read_item", { id: 1 });', '--mcp', mcpFlag]);
  assert.equal(hostCall.code, 1);
  const hostCallEnv = JSON.parse(hostCall.stdout);
  assert.match(hostCallEnv.error.message, /tools\.mcp\.cache\.read_item/);
  assert.match(hostCallEnv.error.message, /did you mean mcp\.cache\.read_item\?/);

  const trailingDot = await runCli(['-e', 'return await callTool("cache.", {});', '--mcp', mcpFlag]);
  assert.equal(trailingDot.code, 1);
  const trailingDotEnv = JSON.parse(trailingDot.stdout);
  assert.doesNotMatch(trailingDotEnv.error.message, /did you mean mcp\.cache\.\?/);

  if (realQuickJS) {
    const qjsDirect = await runCli(['--sandbox', 'quickjs', '-e', 'return await tools.cache.read_item({ id: 1 });', '--mcp', mcpFlag]);
    assert.equal(qjsDirect.code, 1);
    const qjsDirectEnv = JSON.parse(qjsDirect.stdout);
    assert.match(qjsDirectEnv.error.message, /tools\.mcp\.cache\.read_item/);
    assert.match(qjsDirectEnv.error.message, /did you mean mcp\.cache\.read_item\?/);
  }
});

test('TypeScript syntax annotations produce actionable plain-JavaScript SyntaxError hint', async () => {
  const tsSamples = [
    'const x: number = 1; return x;',
    'interface Item { id: number } return 1;',
    'const x = args as Record<string, unknown>; return x;',
    'function f(a: string) { return a; } return f("ok");',
    'const f = (x: number) => x; return f(1);',
  ];
  for (const code of tsSamples) {
    const res = await runCli(['-e', code]);
    assert.equal(res.code, 1, `expected failure for ${code}`);
    const env = JSON.parse(res.stdout);
    assert.equal(env.error.name, 'SyntaxError', code);
    assert.match(env.error.message, /plain JavaScript, not TypeScript/i, code);

    const validated = await runCli(['--validate', '-e', code]);
    assert.equal(validated.code, 1, `--validate ${code}`);
    const valEnv = JSON.parse(validated.stdout);
    assert.match(valEnv.error.message, /plain JavaScript, not TypeScript/i, `--validate ${code}`);
  }

  if (realQuickJS) {
    const qjs = await runCli(['--sandbox', 'quickjs', '-e', 'const x: number = 1; return x;']);
    assert.equal(qjs.code, 1);
    const qjsEnv = JSON.parse(qjs.stdout);
    assert.equal(qjsEnv.error.name, 'SyntaxError');
    assert.match(qjsEnv.error.message, /plain JavaScript, not TypeScript/i);
  }

  // Plain JS syntax errors (including truncated object literals, destructuring, and ESM import/export)
  // must NOT falsely trigger the TypeScript hint or shadow the -e truncation hint.
  const nonTsSamples = [
    'const x = ;',
    'const x = { a: 1, b: args, c: 2 }; const y = ;',
    'const { a, b: alias, c } = args; const y = ;',
    'const { a, b: alias = 1 } = args; const y = ;',
    'import { readFile as ReadFile } from "node:fs"; const y = ;',
    'import def, { readFile as ReadFile } from "node:fs"; const y = ;',
  ];
  for (const code of nonTsSamples) {
    const plain = await runCli(['-e', code]);
    assert.equal(plain.code, 1, code);
    const plainEnv = JSON.parse(plain.stdout);
    // Bun's import(dataUrl) reports ESM syntax failures as BuildMessage instead of SyntaxError.
    assert.ok(
      plainEnv.error.name === 'SyntaxError' || plainEnv.error.name === 'BuildMessage',
      `expected SyntaxError/BuildMessage for ${code}, got ${plainEnv.error.name}`,
    );
    assert.doesNotMatch(plainEnv.error.message, /TypeScript/, `false positive TS hint on: ${code}`);

    const validated = await runCli(['--validate', '-e', code]);
    assert.equal(validated.code, 1, `--validate ${code}`);
    const valEnv = JSON.parse(validated.stdout);
    assert.doesNotMatch(valEnv.error.message, /TypeScript/, `false positive --validate TS hint on: ${code}`);
  }

  const truncatedObj = await runCli(['-e', "spill.grep({ pattern: 'NEEDLE', all: true, offsetsOnly: true"]);
  assert.equal(truncatedObj.code, 1);
  const truncatedObjEnv = JSON.parse(truncatedObj.stdout);
  assert.equal(truncatedObjEnv.error.name, 'SyntaxError');
  assert.doesNotMatch(truncatedObjEnv.error.message, /TypeScript/);
  assert.match(truncatedObjEnv.error.message, /--body-file/);
});

test('--help, MCP initialize instructions, and run_code schema clarify tools.mcp.<alias>, mapBounded 3 args, and plain JS', async () => {
  const help = await runCli(['--help']);
  assert.equal(help.code, 0);
  const helpText = `${help.stdout}\n${help.stderr}`;
  assert.match(helpText, /tools\.mcp\.<alias>\.<tool>/);
  assert.match(helpText, /mapBounded\(items, limit, \(item, i, signal\) => \.\.\.\)/);
  assert.match(helpText, /plain JavaScript/i);
  assert.match(helpText, /0 disables/);

  const registry = createRegistry({ plugins: [] });
  for (const sandbox of ['none', 'quickjs']) {
    const dispatcher = createDispatcher({ version: '2.1.0-test', registry, sandbox });
    const init = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25' },
    });
    assert.match(init.result.instructions, /tools\.mcp\.<alias>\.<tool>/, sandbox);
    assert.match(init.result.instructions, /mapBounded\(items, limit, \(item, i, signal\) => \.\.\.\)/, sandbox);
    assert.match(init.result.instructions, /no TypeScript annotations/i, sandbox);

    const listed = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const runCode = listed.result.tools.find((t) => t.name === 'run_code');
    assert.match(runCode.description, /tools\.mcp\.<alias>\.<tool>/, sandbox);
    assert.match(runCode.description, /mapBounded\(items, limit, \(item, i, signal\) => \.\.\.\)/, sandbox);
    assert.match(runCode.description, /no TypeScript annotations/i, sandbox);
    assert.match(runCode.inputSchema.properties.code.description, /no TypeScript annotations/i, sandbox);
  }
});

test('D2: searchTools splits camelCase/PascalCase, normalizes plurals, and scores prefix matches below exact matches', () => {
  assert.deepEqual(tokenize('mcp.k8s.getPods'), ['mcp', 'k8s', 'get', 'pod']);
  assert.deepEqual(tokenize('gh.searchPRs'), ['gh', 'search', 'prs']);
  assert.deepEqual(tokenize('mcp.net.parseHTTPServer'), ['mcp', 'net', 'parse', 'http', 'server']);
  assert.deepEqual(tokenize('mcp.api.listURLs'), ['mcp', 'api', 'list', 'url']);
  assert.deepEqual(tokenize('mcp.db.listEntries'), ['mcp', 'db', 'list', 'entry']);

  const catalog = [
    { name: 'mcp.github.list_issues', description: 'List GitHub issues for a repository', params: { repo: 'string (required)' } },
    { name: 'mcp.k8s.getPods', description: 'Fetch Kubernetes pods in a namespace', params: { namespace: 'string (optional)' } },
    { name: 'gh.searchPRs', description: 'Search GitHub PRs by author and state', params: { author: 'string (required)' } },
    { name: 'gh.prStatus', description: 'Fetch GitHub PR status and checks', params: { repo: 'string (required)' } },
    { name: 'gh.searchIssues', description: 'Search GitHub issues by query', params: { query: 'string (required)' } },
    { name: 'gh.searchProfiles', description: 'Search user profiles in an organization', params: { org: 'string (required)' } },
    { name: 'mcp.api.listURLs', description: 'List configured callback URLs', params: {} },
    { name: 'mcp.net.parseHTTPServer', description: 'Parse HTTP server endpoints', params: {} },
    { name: 'mcp.db.listEntries', description: 'List database entries', params: {} },
    ...Array.from({ length: 16 }, (_, i) => ({
      name: `mcp.ledger.noise_tool_${String(i).padStart(2, '0')}`,
      description: `Synthetic accounting ledger helper ${i}`,
      params: { ledger: 'string (required)' },
    })),
  ];

  const issueHits = searchTools(catalog, 'issue').hits.map((h) => h.name);
  assert.equal(issueHits.includes('mcp.github.list_issues'), true, `expected list_issues, got ${JSON.stringify(issueHits)}`);

  const podsHits = searchTools(catalog, 'pods').hits.map((h) => h.name);
  assert.equal(podsHits[0], 'mcp.k8s.getPods');
  const podHits = searchTools(catalog, 'pod').hits.map((h) => h.name);
  assert.equal(podHits[0], 'mcp.k8s.getPods');

  const searchPrHits = searchTools(catalog, 'search pr').hits.map((h) => h.name);
  assert.equal(searchPrHits[0], 'gh.searchPRs', `expected gh.searchPRs first, got ${JSON.stringify(searchPrHits)}`);

  const searchPrsHits = searchTools(catalog, 'search prs').hits.map((h) => h.name);
  assert.equal(searchPrsHits[0], 'gh.searchPRs');

  // Exact match ('pr' in gh.prStatus) must rank ahead of prefix-only matches ('prs', 'profiles').
  const barePrHits = searchTools(catalog, 'pr').hits.map((h) => h.name);
  assert.equal(barePrHits[0], 'gh.prStatus', `expected exact match gh.prStatus first, got ${JSON.stringify(barePrHits)}`);
  assert.ok(barePrHits.indexOf('gh.searchPRs') > 0 && barePrHits.indexOf('gh.searchPRs') < barePrHits.indexOf('gh.searchProfiles'));

  assert.equal(searchTools(catalog, 'entry').hits[0]?.name, 'mcp.db.listEntries');
  assert.equal(searchTools(catalog, 'http server').hits[0]?.name, 'mcp.net.parseHTTPServer');
  assert.equal(searchTools(catalog, 'url').hits[0]?.name, 'mcp.api.listURLs');
  assert.deepEqual(searchTools(catalog, 'nonexistent zzz').hits, []);

  // Linear-time guard: long unbroken uppercase runs must not trigger quadratic regex backtracking.
  const started = Date.now();
  assert.deepEqual(tokenize('A'.repeat(50_000)), ['a'.repeat(50_000)]);
  assert.ok(Date.now() - started < 1000, 'tokenize must stay linear on long uppercase runs');
});

test('D2: describe_tool resolves unique rawName, reports ambiguous rawName, suggests via rawName, and exposes description + policy/readOnly flags', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcm-d2-describe-'));
  const bridge = createMcpBridge({
    github_enterprise: { command: process.execPath, args: [CACHE_MOCK] },
  });
  const registry = createRegistry({ mcpBridge: bridge });
  const dispatcher = createDispatcher({
    version: '2.1.0-test',
    registry,
    mcpBridge: bridge,
    outDir: dir,
    catalogLimit: 0,
    stderrWrite: () => {},
  });
  const call = async (id, name, args) => {
    const res = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        name,
        arguments: args,
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} },
      },
    });
    return res.result;
  };
  try {
    // Unique rawName resolves to full prefixed name with description and readOnly flag.
    const readRes = await call(1, 'describe_tool', { name: 'read_item' });
    assert.notEqual(readRes.isError, true, readRes.content[0].text);
    const readDesc = readRes.structuredContent;
    assert.equal(readDesc.name, 'mcp.github_enterprise.read_item');
    assert.match(readDesc.signature, /^mcp\.github_enterprise\.read_item\(/);
    assert.equal(readDesc.description, 'Reads an item (declared read-only)');
    assert.equal(readDesc.readOnly, true);
    assert.equal('destructive' in readDesc, false);
    assert.equal('policy' in readDesc, false);

    // Destructive tool reports destructive: true, policy: 'blocked', no readOnly.
    const writeRes = await call(2, 'describe_tool', { name: 'write_item' });
    assert.notEqual(writeRes.isError, true, writeRes.content[0].text);
    const writeDesc = writeRes.structuredContent;
    assert.equal(writeDesc.name, 'mcp.github_enterprise.write_item');
    assert.equal(writeDesc.description, 'Writes an item (mutating)');
    assert.equal(writeDesc.destructive, true);
    assert.equal(writeDesc.policy, 'blocked');
    assert.equal('readOnly' in writeDesc, false);

    // search_tools also surfaces readOnly and destructive/policy flags.
    const searched = await call(3, 'search_tools', { query: 'item' });
    assert.notEqual(searched.isError, true);
    const byName = Object.fromEntries(searched.structuredContent.tools.map((t) => [t.name, t]));
    assert.equal(byName['mcp.github_enterprise.read_item'].readOnly, true);
    assert.equal('destructive' in byName['mcp.github_enterprise.read_item'], false);
    assert.equal(byName['mcp.github_enterprise.write_item'].destructive, true);
    assert.equal(byName['mcp.github_enterprise.write_item'].policy, 'blocked');
    assert.equal('readOnly' in byName['mcp.github_enterprise.write_item'], false);

    // Typo on rawName with long prefix still suggests full prefixed tool name via findClosestMatch on rawName.
    const typo = await call(4, 'describe_tool', { name: 'read_itm' });
    assert.equal(typo.isError, true);
    assert.match(typo.content[0].text, /did you mean "mcp\.github_enterprise\.read_item"\?/);
  } finally {
    await bridge.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }

  // Ambiguous rawName across two upstreams fails with all exact candidate full names, and allowDestructive sets policy: 'allowed'.
  const dir2 = mkdtempSync(join(tmpdir(), 'mcm-d2-ambig-'));
  const bridge2 = createMcpBridge({
    alpha: { command: process.execPath, args: [CACHE_MOCK] },
    beta: { command: process.execPath, args: [CACHE_MOCK] },
  });
  const dispatcher2 = createDispatcher({
    version: '2.1.0-test',
    registry: createRegistry({ mcpBridge: bridge2 }),
    mcpBridge: bridge2,
    outDir: dir2,
    catalogLimit: 0,
    allowDestructive: true,
    stderrWrite: () => {},
  });
  const call2 = async (id, name, args) => (await dispatcher2.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: {
      name,
      arguments: args,
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} },
    },
  })).result;
  try {
    const ambig = await call2(1, 'describe_tool', { name: 'read_item' });
    assert.equal(ambig.isError, true);
    assert.match(ambig.content[0].text, /ambiguous/i);
    assert.match(ambig.content[0].text, /mcp\.alpha\.read_item/);
    assert.match(ambig.content[0].text, /mcp\.beta\.read_item/);

    const allowedDesc = await call2(2, 'describe_tool', { name: 'mcp.alpha.write_item' });
    assert.notEqual(allowedDesc.isError, true);
    assert.equal(allowedDesc.structuredContent.destructive, true);
    assert.equal(allowedDesc.structuredContent.policy, 'allowed');

    const allowedSearch = await call2(3, 'search_tools', { query: 'write' });
    const writeHit = allowedSearch.structuredContent.tools.find((t) => t.name === 'mcp.alpha.write_item');
    assert.equal(writeHit.destructive, true);
    assert.equal(writeHit.policy, 'allowed');
  } finally {
    await bridge2.closeAll();
    rmSync(dir2, { recursive: true, force: true });
  }

  // Contradictory annotations ({ readOnlyHint: true, destructiveHint: true }) must NEVER emit readOnly: true.
  const dir3 = mkdtempSync(join(tmpdir(), 'mcm-d2-contradict-'));
  const conflictBridge = {
    aliases: ['weird'],
    getClient: () => ({}),
    listTools: async () => [{
      name: 'mcp.weird.nuke_cached',
      rawName: 'nuke_cached',
      alias: 'weird',
      source: 'mcp:weird',
      description: 'Contradictory annotations tool',
      params: {},
      annotations: { readOnlyHint: true, destructiveHint: true },
    }],
    annotationsFor: (n) => (n === 'mcp.weird.nuke_cached' ? { readOnlyHint: true, destructiveHint: true } : undefined),
    getInferredType: () => undefined,
  };
  const conflictDisp = createDispatcher({
    version: '2.1.0-test',
    registry: createRegistry({ plugins: [] }),
    mcpBridge: conflictBridge,
    outDir: dir3,
    catalogLimit: 0,
    stderrWrite: () => {},
  });
  const call3 = async (id, name, args) => (await conflictDisp.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: {
      name,
      arguments: args,
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} },
    },
  })).result;
  try {
    const desc = (await call3(1, 'describe_tool', { name: 'nuke_cached' })).structuredContent;
    assert.equal(desc.destructive, true);
    assert.equal(desc.policy, 'blocked');
    assert.equal('readOnly' in desc, false, 'contradictory destructive tool must never expose readOnly: true');

    const hit = (await call3(2, 'search_tools', { query: 'nuke' })).structuredContent.tools[0];
    assert.equal(hit.destructive, true);
    assert.equal(hit.policy, 'blocked');
    assert.equal('readOnly' in hit, false, 'search_tools must never expose readOnly: true on destructive tool');
  } finally {
    rmSync(dir3, { recursive: true, force: true });
  }
});

test('D2: describe_tool reflects B1 return type inferred from content[0].text after first run_code call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcm-d2-b1-stdio-'));
  const bridge = createMcpBridge({ cache: { command: process.execPath, args: [CACHE_MOCK] } });
  const dispatcher = createDispatcher({
    version: '2.1.0-test',
    registry: createRegistry({ mcpBridge: bridge }),
    mcpBridge: bridge,
    outDir: dir,
    catalogLimit: 0,
    stderrWrite: () => {},
  });
  const call = async (id, name, args) => (await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: {
      name,
      arguments: args,
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} },
    },
  })).result;
  try {
    const before = await call(1, 'describe_tool', { name: 'read_item' });
    assert.match(before.structuredContent.signature, /: unknown$/);

    const ran = await call(2, 'run_code', { code: 'return await tools.mcp.cache.read_item({ id: 7 });' });
    assert.notEqual(ran.isError, true);

    const after = await call(3, 'describe_tool', { name: 'read_item' });
    assert.equal(
      after.structuredContent.signature,
      'mcp.cache.read_item(id: integer (required)): { tool: string; args: { id: number }; seq: number } [inferred]',
    );
  } finally {
    await bridge.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D2: CLI --list-tools omits raw outputSchema with compact signature by default, --raw-schemas restores it, and cliListTools includes signature', async () => {
  const TYPED_MOCK = resolve('test/fixtures/typed-mcp-server.mjs');
  const SEARCH_CATALOG = resolve('test/fixtures/search-catalog-mcp-server.mjs');

  // 1. --list-tools --all on 200 typed tools omits raw outputSchema, includes compact signature, and shrinks dramatically.
  const searchSpec = `search="${process.execPath}" "${SEARCH_CATALOG}" 200 --typed`;
  const compactRes = await runCli(['--mcp', searchSpec, '--list-tools', '--all']);
  assert.equal(compactRes.code, 0, compactRes.stderr);
  const compactPayload = JSON.parse(compactRes.stdout);
  assert.equal(compactPayload.tools.length, 200);
  assert.equal('outputSchema' in compactPayload.tools[0], false, 'default --list-tools must omit raw outputSchema');
  assert.match(compactPayload.tools[0].signature, /^mcp\.search\.\w+\(.*\): /);

  // 2. --raw-schemas preserves raw outputSchema alongside signature.
  const rawRes = await runCli(['--mcp', searchSpec, '--list-tools', '--all', '--raw-schemas']);
  assert.equal(rawRes.code, 0, rawRes.stderr);
  const rawPayload = JSON.parse(rawRes.stdout);
  assert.equal(rawPayload.tools.length, 200);
  assert.equal(typeof rawPayload.tools[0].outputSchema, 'object');
  assert.equal(rawPayload.tools[0].signature, compactPayload.tools[0].signature);
  assert.ok(
    compactRes.stdout.length < rawRes.stdout.length * 0.55,
    `expected default --list-tools (${compactRes.stdout.length} B) to be much smaller than --raw-schemas (${rawRes.stdout.length} B)`,
  );

  // 3. --raw-schemas without --list-tools is a usage error (exit 2), and --help documents it.
  const badFlag = await runCli(['--raw-schemas', '-e', 'return 1;']);
  assert.equal(badFlag.code, 2);
  assert.match(badFlag.stderr, /--raw-schemas requires --list-tools/);

  const help = await runCli(['--help']);
  assert.equal(help.code, 0);
  assert.match(`${help.stdout}\n${help.stderr}`, /--raw-schemas/);

  // 4. In-program CLI listTools() (cliListTools) includes signature from outputSchema and B1 inferred JSON text.
  const typedSpec = `typed="${process.execPath}" "${TYPED_MOCK}"`;
  const cacheSpec = `cache="${process.execPath}" "${CACHE_MOCK}"`;
  const ran = await runCli([
    '--mcp', typedSpec,
    '--mcp', cacheSpec,
    '-e', [
      'await tools.mcp.cache.read_item({ id: 5 });',
      'const all = await listTools();',
      'return Object.fromEntries(all.map((t) => [t.name, t.signature]));',
    ].join('\n'),
  ]);
  assert.equal(ran.code, 0, ran.stderr);
  const env = JSON.parse(ran.stdout);
  assert.equal(
    env.result['mcp.typed.typed_echo'],
    'mcp.typed.typed_echo(id: integer (required), tag: a|b|c (optional)): { echoed: number; tag: string }',
  );
  assert.equal(
    env.result['mcp.cache.read_item'],
    'mcp.cache.read_item(id: integer (required)): { tool: string; args: { id: number }; seq: number } [inferred]',
  );
});
