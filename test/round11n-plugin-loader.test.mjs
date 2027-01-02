// Round 11n: optional external plugins (loader, contract, recipes, extraRules, Pi local rules).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  collectExtraRules,
  collectPiRules,
  collectRequestedPluginDirs,
  isUnsafeRegexSource,
  loadExternalPlugins,
  parsePluginDirList,
} from '../src/plugin-loader.mjs';
import { BUILTIN_PLUGIN_NAMES } from '../src/builtin-plugins.mjs';
import { BUILTIN_PLUGIN_NAMES as REGISTRY_BUILTIN_PLUGIN_NAMES, createRegistry } from '../src/tools.mjs';
import { classifyNoisyCommand } from '../src/recipe-rules.mjs';
import { executeRecipe } from '../src/recipes.mjs';
import { evaluatePreToolUseHook } from '../src/hook-enforce.mjs';
import { renderGuardExtensionSource } from '../src/pi-extension.mjs';
import { runProgram } from '../src/lib.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

const DEMO_PLUGIN = `export const name = 'demo';
export const tools = {
  ping: async (input) => ({ pong: input && input.value !== undefined ? input.value : null }),
};
export const recipes = {
  'demo-echo': {
    help: 'usage: mcp-code-mode demo-echo <word>',
    run: async (ctx) => ({
      payload: { ok: true, recipe: 'demo-echo', operands: ctx.operands, maxItems: ctx.maxItems },
      exitCode: 0,
    }),
  },
};
export const rules = [{ recipe: 'demo-echo', re: /^demo\\s+echo(?:\\s|$)/, suggest: () => 'mcp-code-mode demo-echo', canRewrite: false }];
export const piRules = [{ recipe: 'demo-echo', pattern: '^demo\\s+echo(?:\\s|$)', suggestedCommand: 'mcp-code-mode demo-echo' }];
`;

function tempDir(prefix = 'cmc-plugin-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanup(root) {
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}

function writePlugin(root, dirName, source) {
  const dir = join(root, dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.mjs'), source, 'utf8');
  return dir;
}

function cleanEnv() {
  const env = { ...process.env };
  for (const key of ['MCP_CODE_MODE_PLUGIN_DIRS', 'MCP_CODE_MODE_PI_RULES_FILE', 'CODEMODE_SANDBOX', 'CODEMODE_PLUGINS']) {
    delete env[key];
  }
  return env;
}

function runCli(args, extraEnv = {}) {
  const env = { ...cleanEnv(), ...extraEnv };
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env, timeout: 60000 });
}

test('R11n loader: parses explicit plugin dir lists from separators', () => {
  assert.deepEqual(parsePluginDirList(' /a , /b '), ['/a', '/b']);
  assert.deepEqual(parsePluginDirList(''), []);
  assert.deepEqual(parsePluginDirList(null), []);
});

test('R11n loader: built-in names stay in sync between the leaf list and the registry', () => {
  assert.deepEqual([...BUILTIN_PLUGIN_NAMES], ['gh', 'engram', 'moli', 'obscura']);
  assert.deepEqual([...REGISTRY_BUILTIN_PLUGIN_NAMES], [...BUILTIN_PLUGIN_NAMES]);
});

test('R11n loader: rejects nested greedy quantifier patterns', () => {
  assert.equal(isUnsafeRegexSource('^(a+)+$'), true);
  assert.equal(isUnsafeRegexSource('^(a+?)+$'), true);
  assert.equal(isUnsafeRegexSource('^(a*?)+$'), true);
  assert.equal(isUnsafeRegexSource('^(\\w+)*$'), true);
  assert.equal(isUnsafeRegexSource('a++'), true);
  assert.equal(isUnsafeRegexSource('^(?:\\S+\\s+)*?repos\\/'), false);
  assert.equal(isUnsafeRegexSource('^demo\\s+echo(?:\\s|$)'), false);
});

test('R11n loader: loads an explicit plugin dir through the flag and the env var; built-ins stay untouched', async () => {
  const root = tempDir();
  try {
    const dir = writePlugin(root, 'demo', DEMO_PLUGIN);
    assert.deepEqual([...BUILTIN_PLUGIN_NAMES], ['gh', 'engram', 'moli', 'obscura']);

    const byFlag = runCli(['--plugin-dir', dir, '-e', 'return await tools.demo.ping({ value: 7 });']);
    assert.equal(byFlag.status, 0, byFlag.stderr);
    assert.equal(JSON.parse(byFlag.stdout).result.pong, 7);

    const byEnv = runCli(['-e', 'return await tools.demo.ping({ value: 9 });'], { MCP_CODE_MODE_PLUGIN_DIRS: dir });
    assert.equal(byEnv.status, 0, byEnv.stderr);
    assert.equal(JSON.parse(byEnv.stdout).result.pong, 9);

    const listed = runCli(['--list-tools', '--plugin-dir', dir]);
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /demo\.ping/);

    const hookPayload = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'demo echo hi' } });
    const hook = spawnSync(process.execPath, [CLI, '--hook-eval', 'claude', '--enforce-mode', 'rewrite'], {
      encoding: 'utf8',
      env: { ...cleanEnv(), MCP_CODE_MODE_PLUGIN_DIRS: dir },
      input: hookPayload,
      timeout: 60000,
    });
    assert.equal(hook.status, 0, hook.stderr);
    assert.match(hook.stdout, /demo-echo/);

    const loaded = await loadExternalPlugins({ pluginDirs: [dir] });
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].name, 'demo');
    const rules = collectExtraRules(loaded);
    assert.equal(rules.length, 1);
    assert.equal(rules[0].recipe, 'demo-echo');
    assert.equal(collectPiRules(loaded)[0].recipe, 'demo-echo');
  } finally {
    cleanup(root);
  }
});

test('R11n loader: missing plugin path fails with a clear usage error', () => {
  const root = tempDir();
  try {
    const missing = join(root, 'missing-dir');
    const res = runCli(['--plugin-dir', missing, '--list-tools']);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /plugin path not found/);
    assert.match(res.stderr, new RegExp(missing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    const noValue = runCli(['--list-tools', '--plugin-dir']);
    assert.equal(noValue.status, 2);
    assert.match(noValue.stderr, /--plugin-dir requires a directory path/);
  } finally {
    cleanup(root);
  }
});

test('R11n loader: quickjs sandbox refuses external plugins without importing them unless --allow-cli-plugins', async () => {
  const root = tempDir();
  try {
    const marker = join(root, 'imported.txt');
    const dir = writePlugin(root, 'sideeffect', `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\nexport const name = 'sideeffect';\nexport const tools = {};\n`);
    const res = runCli(['--sandbox', 'quickjs', '--plugin-dir', dir, '-e', 'return 1;']);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /external host plugins/);
    assert.equal(existsSync(marker), false, 'plugin code must not run under quickjs without --allow-cli-plugins');

    await assert.rejects(
      () => runProgram({ code: 'return 1;', config: { sandbox: 'quickjs', pluginDirs: [dir] } }),
      /external host plugins/,
    );
    assert.equal(existsSync(marker), false, 'the SDK must refuse before importing plugin code too');

    // An explicit --sandbox flag overrides CODEMODE_SANDBOX, so a non-quickjs flag still loads.
    const overrideSandbox = runCli(['--sandbox', 'none', '--plugin-dir', dir, '-e', 'return 1;'], { CODEMODE_SANDBOX: 'quickjs' });
    assert.equal(overrideSandbox.status, 0, overrideSandbox.stderr);
    assert.equal(existsSync(marker), true, 'an explicit non-quickjs --sandbox overrides CODEMODE_SANDBOX');
    rmSync(marker, { force: true });
    // Sandbox mode matching is case-insensitive, so "QuickJS" must also refuse before import.
    const upperCase = runCli(['--sandbox', 'QuickJS', '--plugin-dir', dir, '-e', 'return 1;']);
    assert.equal(upperCase.status, 2, upperCase.stderr);
    assert.equal(existsSync(marker), false, 'a case-variant quickjs sandbox must still block imports');

    // --allow-cli-plugins after "--" is positional data, never an opt-in.
    const afterDashDash = runCli(['--sandbox', 'quickjs', '--plugin-dir', dir, 'demo-echo', '--', '--allow-cli-plugins']);
    assert.equal(afterDashDash.status, 2, afterDashDash.stderr);
    assert.equal(existsSync(marker), false, 'a --allow-cli-plugins token after -- must not opt into plugin imports');

    // --allow-cli-plugins=false is not an opt-in and must never import plugin code.
    const falseOptIn = runCli(['--sandbox', 'quickjs', '--plugin-dir', dir, '--allow-cli-plugins=false', '-e', 'return 1;']);
    assert.equal(falseOptIn.status, 2, falseOptIn.stderr);
    assert.equal(existsSync(marker), false, '--allow-cli-plugins=false must not opt into plugin imports');

    // An invalid --sandbox value must fail closed and never import plugin code before parseCliArgs rejects it.
    const invalidSandbox = runCli(['--sandbox=bogus', '--plugin-dir', dir, '-e', 'return 1;'], { CODEMODE_SANDBOX: 'quickjs' });
    assert.equal(invalidSandbox.status, 2, invalidSandbox.stderr);
    assert.equal(existsSync(marker), false, 'an invalid --sandbox value must not import plugin code');
  } finally {
    cleanup(root);
  }
});

test('R11n loader: rejects reserved names, invalid contracts and duplicate names', async () => {
  const root = tempDir();
  try {
    const reserved = writePlugin(root, 'reserved', "export const name = 'gh';\nexport const tools = {};\n");
    const res = runCli(['--plugin-dir', reserved, '--list-tools']);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /reserved/i);

    const noRun = writePlugin(root, 'norun', `export const name = 'norun';
export const recipes = { 'norun-run': { help: 'usage: x' } };
`);
    await assert.rejects(() => loadExternalPlugins({ pluginDirs: [noRun] }), /run/);

    const dupA = writePlugin(root, 'dup-a', "export const name = 'dup';\nexport const tools = {};\n");
    const dupB = writePlugin(root, 'dup-b', "export const name = 'dup';\nexport const tools = {};\n");
    await assert.rejects(() => loadExternalPlugins({ pluginDirs: [dupA, dupB] }), /duplicate plugin name/i);

    const reservedNamespace = writePlugin(root, 'describe-ns', "export const name = 'describe';\nexport const tools = {};\n");
    await assert.rejects(() => loadExternalPlugins({ pluginDirs: [reservedNamespace] }), /reserved/i);

    const reservedRecipe = writePlugin(root, 'reserved-recipe', `export const name = 'resrec';
export const recipes = { test: { help: 'usage: x', run: async () => ({ payload: {}, exitCode: 0 }) } };
`);
    await assert.rejects(() => loadExternalPlugins({ pluginDirs: [reservedRecipe] }), /collides with a built-in recipe/i);

    // Direct registry callers cannot register a dotted plugin namespace.
    assert.throws(
      () => createRegistry({ externalPlugins: [{ name: 'foo.bar', tools: { api: { ping: () => 1 }, catalog: [{ name: 'foo.bar.ping', description: 'x', source: 'plugin:foo' }] } }] }),
      /cannot register external plugin namespace/,
    );
    // Direct registry callers cannot register a catalog entry with an empty tool name.
    assert.throws(
      () => createRegistry({ externalPlugins: [{ name: 'demo', tools: { api: { '': () => 1 }, catalog: [{ name: 'demo.', description: 'x', source: 'plugin:demo' }] } }] }),
      /invalid tool name/,
    );

    const unsafeRule = writePlugin(root, 'unsafe-rule', `export const name = 'unsafe';
export const rules = [{ recipe: 'unsafe-run', re: /^(a+)+$/ }];
`);
    await assert.rejects(() => loadExternalPlugins({ pluginDirs: [unsafeRule] }), /nested greedy quantifier/i);

    const unsafePi = writePlugin(root, 'unsafe-pi', `export const name = 'unsafepi';
export const piRules = [{ recipe: 'unsafe-run', pattern: '^(a+)+$' }];
`);
    await assert.rejects(() => loadExternalPlugins({ pluginDirs: [unsafePi] }), /nested greedy quantifier/i);

    // The hook evaluator fails open on a broken plugin, but reports it and keeps built-in rules.
    const hookReserved = spawnSync(process.execPath, [CLI, '--hook-eval', 'claude', '--enforce-mode', 'rewrite'], {
      encoding: 'utf8',
      env: { ...cleanEnv(), MCP_CODE_MODE_PLUGIN_DIRS: reserved },
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npm test' } }),
      timeout: 60000,
    });
    assert.equal(hookReserved.status, 0, hookReserved.stderr);
    assert.match(hookReserved.stderr, /external plugin rules unavailable/);
    assert.match(hookReserved.stdout, /test/);
  } finally {
    cleanup(root);
  }
});

test('R11n loader: external recipes run through the CLI with operands, options and --help', async () => {
  const root = tempDir();
  try {
    const dir = writePlugin(root, 'demo', DEMO_PLUGIN);
    const run = runCli(['demo-echo', 'alpha', '--max-items', '3', '--plugin-dir', dir]);
    assert.equal(run.status, 0, run.stderr);
    const payload = JSON.parse(run.stdout);
    assert.deepEqual(payload, { ok: true, recipe: 'demo-echo', operands: ['alpha'], maxItems: 3 });

    const help = runCli(['demo-echo', '--help', '--plugin-dir', dir]);
    assert.equal(help.status, 0, help.stderr);
    assert.equal(help.stdout.trim(), 'usage: mcp-code-mode demo-echo <word>');

    const helpFlagFirst = runCli(['--plugin-dir', dir, 'demo-echo', '--help']);
    assert.equal(helpFlagFirst.status, 0, helpFlagFirst.stderr);
    assert.equal(helpFlagFirst.stdout.trim(), 'usage: mcp-code-mode demo-echo <word>');

    const viaEnv = runCli(['demo-echo', 'beta'], { MCP_CODE_MODE_PLUGIN_DIRS: dir });
    assert.equal(viaEnv.status, 0, viaEnv.stderr);
    assert.deepEqual(JSON.parse(viaEnv.stdout).operands, ['beta']);

    const loaded = await loadExternalPlugins({ pluginDirs: [dir] });
    await assert.rejects(
      () => executeRecipe({ name: 'nope-recipe', externalPlugins: loaded, spillDir: null }),
      /unknown recipe: nope-recipe/,
    );
    const fractionalExit = [{ name: 'frac', recipes: { 'frac-recipe': { help: 'usage: x', run: async () => ({ payload: {}, exitCode: 0.5 }) } } }];
    await assert.rejects(
      () => executeRecipe({ name: 'frac-recipe', externalPlugins: fractionalExit, spillDir: null }),
      /invalid result/,
    );
  } finally {
    cleanup(root);
  }
});

test('R11n recipes: the host-signal bridge names SIGINT so external recipes can abort', () => {
  const root = tempDir();
  try {
    const dir = writePlugin(root, 'wait', `export const name = 'demowait';
export const recipes = {
  'demo-wait': {
    help: 'usage: mcp-code-mode demo-wait',
    run: async (ctx) => {
      const pending = ctx.spawnFn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { cwd: ctx.cwd });
      await new Promise((resolve) => setImmediate(resolve));
      process.emit('SIGINT');
      await pending;
      return { payload: { ok: true, signal: ctx.hostInterrupt.signal }, exitCode: 0 };
    },
  },
};
`);
    // The synthetic SIGINT is emitted in an isolated child process so it cannot reach other listeners.
    const script = join(root, 'run-wait.mjs');
    const loaderUrl = new URL('../src/plugin-loader.mjs', import.meta.url).href;
    const recipesUrl = new URL('../src/recipes.mjs', import.meta.url).href;
    writeFileSync(script, `import { loadExternalPlugins } from ${JSON.stringify(loaderUrl)};
import { executeRecipe } from ${JSON.stringify(recipesUrl)};
const [plugin] = await loadExternalPlugins({ pluginDirs: [${JSON.stringify(dir)}] });
const result = await executeRecipe({ name: 'demo-wait', externalPlugins: [plugin], spillDir: null });
process.stdout.write(JSON.stringify(result.payload));
`, 'utf8');
    const res = spawnSync(process.execPath, [script], { encoding: 'utf8', env: cleanEnv(), timeout: 60000 });
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), { ok: true, signal: 'SIGINT' });
  } finally {
    cleanup(root);
  }
});

test('R11n rules: classifyNoisyCommand and the hook evaluator accept extraRules', () => {
  const extraRules = [{ recipe: 'demo-echo', re: /^demo\s+echo(?:\s|$)/, suggest: () => 'mcp-code-mode demo-echo', canRewrite: false }];
  assert.equal(classifyNoisyCommand('demo echo hi'), null);
  const match = classifyNoisyCommand('demo echo hi', { extraRules });
  assert.deepEqual(match, { recipe: 'demo-echo', suggestedCommand: 'mcp-code-mode demo-echo', canRewrite: false });
  // A rule may also expose match(segment) for token-aware classification.
  const matchRules = [{ recipe: 'demo-echo', match: (segment) => (/^demo\s+echo\s+/.test(segment) ? { suggestedCommand: 'mcp-code-mode demo-echo token', canRewrite: false } : null) }];
  assert.deepEqual(classifyNoisyCommand('demo echo token', { extraRules: matchRules }), {
    recipe: 'demo-echo', suggestedCommand: 'mcp-code-mode demo-echo token', canRewrite: false,
  });
  assert.equal(classifyNoisyCommand('other command', { extraRules: matchRules }), null);
  // Built-in behavior still works when external rules are present, and built-ins win over external ones.
  assert.equal(classifyNoisyCommand('npm test', { extraRules }).recipe, 'test');
  const shadowRule = [{ recipe: 'demo-echo', re: /^npm\s+test/ }];
  assert.equal(classifyNoisyCommand('npm test', { extraRules: shadowRule }).recipe, 'test');
  // A suggest() function that returns a non-string must not produce "null"/"undefined" commands.
  const nullSuggest = [{ recipe: 'demo-echo', re: /^demo\s+echo/, suggest: () => null }];
  assert.equal(classifyNoisyCommand('demo echo hi', { extraRules: nullSuggest }), null);
  // Missing recipe names, empty suggested commands, or unsafe regexes in raw extraRules are ignored.
  assert.equal(classifyNoisyCommand('demo echo hi', { extraRules: [{ recipe: '', re: /^demo\s+echo/ }] }), null);
  assert.equal(classifyNoisyCommand('demo echo hi', { extraRules: [{ recipe: 'demo-echo', match: () => '' }] }), null);
  assert.equal(classifyNoisyCommand('demo echo hi', { extraRules: [{ recipe: 'demo-echo', match: () => ({ suggestedCommand: '   ' }) }] }), null);
  assert.equal(classifyNoisyCommand('aaaaaaaaaa', { extraRules: [{ recipe: 'demo-echo', re: /^(a+)+$/ }] }), null);

  const blocked = evaluatePreToolUseHook('claude', { tool_name: 'Bash', tool_input: { command: 'demo echo hi' } }, { mode: 'rewrite', env: {}, extraRules });
  assert.equal(blocked.exitCode, 0);
  assert.equal(blocked.output.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(blocked.output.hookSpecificOutput.permissionDecisionReason, /demo-echo/);
});

test('R11n Pi guard: reads optional local JSON rules from the env path without embedding them', async () => {
  const root = tempDir();
  try {
    const source = renderGuardExtensionSource();
    assert.equal(source.includes('demo-echo'), false, 'private rules must not be embedded in the generated source');

    const rulesFile = join(root, 'pi-rules.json');
    writeFileSync(rulesFile, JSON.stringify({
      rules: [
        { recipe: 'demo-echo', pattern: '^demo\\s+echo\\s+(\\w+)', flags: 'i', suggestedCommand: 'mcp-code-mode demo-echo $1' },
        { recipe: 'bad', pattern: '[', suggestedCommand: 'x' },
        { recipe: 'unsafe', pattern: '^(a+)+$', suggestedCommand: 'x' },
        { recipe: 'demo-two', pattern: '^demo\\s+two$', suggestedCommand: 'mcp-code-mode demo-two' },
      ],
    }), 'utf8');
    const file = join(root, 'guard.mjs');
    writeFileSync(file, source, 'utf8');

    const prev = process.env.MCP_CODE_MODE_PI_RULES_FILE;
    process.env.MCP_CODE_MODE_PI_RULES_FILE = rulesFile;
    let importSeq = 0;
    try {
      const mod = await import(pathToFileURL(file).href + `?n=${(importSeq += 1)}`);
      assert.deepEqual(mod.classifyGuardCommand('DEMO echo alpha'), {
        recipe: 'demo-echo',
        suggestedCommand: 'mcp-code-mode demo-echo alpha',
        canRewrite: false,
      });
      // Built-in rules still work alongside local rules.
      assert.equal(mod.classifyGuardCommand('npm test').recipe, 'test');
      // An invalid regex and an unsafe nested-quantifier pattern are skipped without aborting the list.
      assert.equal(mod.classifyGuardCommand('demo two').recipe, 'demo-two');
      assert.equal(mod.classifyGuardCommand('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), null);

      const handlers = [];
      mod.default({ on: (name, fn) => handlers.push({ name, fn }) });
      const results = handlers.map((h) => h.fn({ toolName: 'bash', input: { command: 'demo echo alpha' } })).filter((r) => r !== undefined);
      assert.equal(results.length, 1);
      assert.equal(results[0].block, true);
      assert.match(results[0].reason, /mcp-code-mode demo-echo alpha/);
    } finally {
      if (prev === undefined) delete process.env.MCP_CODE_MODE_PI_RULES_FILE;
      else process.env.MCP_CODE_MODE_PI_RULES_FILE = prev;
    }

    // Malformed JSON fails open: built-in classification survives and no local rule applies.
    const badFile = join(root, 'bad-rules.json');
    writeFileSync(badFile, '{not json', 'utf8');
    const badGuard = join(root, 'guard-bad.mjs');
    writeFileSync(badGuard, source, 'utf8');
    process.env.MCP_CODE_MODE_PI_RULES_FILE = badFile;
    try {
      const mod = await import(pathToFileURL(badGuard).href + `?n=${(importSeq += 1)}`);
      assert.equal(mod.classifyGuardCommand('demo echo alpha'), null);
      assert.equal(mod.classifyGuardCommand('npm test').recipe, 'test');
    } finally {
      if (prev === undefined) delete process.env.MCP_CODE_MODE_PI_RULES_FILE;
      else process.env.MCP_CODE_MODE_PI_RULES_FILE = prev;
    }
  } finally {
    cleanup(root);
  }
});

test('R11n loader: collectRequestedPluginDirs skips values of other options and stops at recipe boundaries', () => {
  assert.deepEqual(
    collectRequestedPluginDirs(['wrap', '--grep', '--plugin-dir', '--', 'node'], {}),
    [],
  );
  assert.deepEqual(
    collectRequestedPluginDirs(['wrap', '--grep', '--plugin-dir=missing', '--', 'node'], {}),
    [],
  );
  assert.deepEqual(
    collectRequestedPluginDirs(['--list-tools', '--plugin-dir', '/tmp/a'], {}),
    ['/tmp/a'],
  );
  assert.deepEqual(
    collectRequestedPluginDirs(['test', 'node', 'x.mjs', '--plugin-dir'], {}),
    [],
  );
  // Operands of non-recipe commands like mcp-batch must not activate recipe parsing.
  assert.deepEqual(
    collectRequestedPluginDirs(['mcp-batch', 'test', 'git', 'calls.jsonl', '--plugin-dir', '/tmp/b'], {}),
    ['/tmp/b'],
  );

  const grepPluginDir = runCli(['wrap', '--grep', '--plugin-dir', '--', process.execPath, '-e', "console.log('--plugin-dir')"]);
  assert.equal(grepPluginDir.status, 0, grepPluginDir.stderr);
  assert.match(grepPluginDir.stdout, /--plugin-dir/);

  const grepPluginDirEq = runCli(['wrap', '--grep', '--plugin-dir=missing', '--', process.execPath, '-e', "console.log('--plugin-dir=missing')"]);
  assert.equal(grepPluginDirEq.status, 0, grepPluginDirEq.stderr);
  assert.match(grepPluginDirEq.stdout, /--plugin-dir=missing/);
});
