import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { mapBounded } from '../src/core.mjs';
import { createSpillHelper } from '../src/executor.mjs';
import { createDispatcher } from '../src/mcp-server.mjs';
import { loadQuickJSModule } from '../src/sandbox/index.mjs';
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
