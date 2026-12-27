import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { boundOutput, DEFAULT_MAX_CHARS, EXIT_CODES, isDirectCliRun, MIN_MAX_CHARS, parseCliArgs, parseMaxChars, safeJsonStringify, VERSION } from '../src/run.mjs';
import { createSpillHelper, ensureOutDir, executeProgram, readSpillPage, resolveOutDirConfig, SpillSecurityError } from '../src/executor.mjs';
import { parseSpillMaxFiles, parseSpillTtlMs, pruneSpillDir, resolveSpillTarget, safeRealpath } from '../src/spill.mjs';
import { clampConcurrency, createManifestTools, createRegistry, engram, execJson, execTool, gh, mapBounded, MAX_CONCURRENCY, ToolCallError, tools } from '../src/tools.mjs';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = resolve(HERE, '../src/run.mjs');

test('parseMaxChars falls back on empty, NaN, zero, or negative values', () => {
  assert.equal(parseMaxChars(undefined), DEFAULT_MAX_CHARS);
  assert.equal(parseMaxChars(''), DEFAULT_MAX_CHARS);
  assert.equal(parseMaxChars('abc'), DEFAULT_MAX_CHARS);
  assert.equal(parseMaxChars('0'), DEFAULT_MAX_CHARS);
  assert.equal(parseMaxChars('0.5'), DEFAULT_MAX_CHARS);
  assert.equal(parseMaxChars('-5'), DEFAULT_MAX_CHARS);
  assert.equal(parseMaxChars('120'), MIN_MAX_CHARS);
  assert.equal(parseMaxChars('250'), 250);
});

test('boundOutput returns text unchanged when under limit and preserves head+tail over limit', () => {
  const ok = boundOutput('hello world', 50);
  assert.equal(ok.truncated, false);
  assert.equal(ok.text, 'hello world');

  const input = 'A'.repeat(100) + 'B'.repeat(100);
  const res = boundOutput(input, 80);
  assert.equal(res.truncated, true);
  assert.ok(res.text.startsWith('A'));
  assert.ok(res.text.endsWith('B'));
  assert.ok(res.text.includes('code mode output truncated'));
  assert.equal(res.text.length, 80);
});

test('readSpillPage streams from disk, reconstructs pages, and never splits surrogate pairs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-spill-page-'));
  const outDir = join(dir, 'out');
  mkdirSync(outDir, { recursive: true });
  try {
    const text = 'abcd😀efgh😀ijkl'.repeat(120);
    writeFileSync(join(outDir, 'big.json'), text);

    const pages = [];
    let offset = 0;
    for (let i = 0; i < 100000; i++) {
      const page = readSpillPage(outDir, { name: 'big.json', offset, maxChars: 7 });
      assert.equal(page.totalChars, text.length);
      pages.push(page.text);
      if (page.text.length > 0) {
        const last = page.text.charCodeAt(page.text.length - 1);
        assert.ok(!(last >= 0xd800 && last <= 0xdbff), 'a page must not end on a high surrogate');
      }
      if (page.nextOffset === null) break;
      assert.equal(page.nextOffset, offset + page.text.length);
      offset = page.nextOffset;
    }
    assert.equal(pages.join(''), text);

    // maxChars: 1 over astral characters must still make forward progress.
    writeFileSync(join(outDir, 'emoji.json'), '😀😀');
    const emojiPages = [];
    let eOff = 0;
    for (let i = 0; i < 10; i++) {
      const page = readSpillPage(outDir, { name: 'emoji.json', offset: eOff, maxChars: 1 });
      emojiPages.push(page.text);
      if (page.nextOffset === null) break;
      assert.ok(page.nextOffset > eOff, 'nextOffset must strictly advance');
      eOff = page.nextOffset;
    }
    assert.equal(emojiPages.join(''), '😀😀');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('safeJsonStringify handles BigInt, preserves shared non-circular refs, and marks true cycles', () => {
  const shared = { id: 1 };
  const obj = { count: 42n, a: shared, b: shared };
  obj.self = obj;
  const parsed = JSON.parse(safeJsonStringify(obj));
  assert.equal(parsed.count, '42n');
  assert.deepEqual(parsed.a, { id: 1 });
  assert.deepEqual(parsed.b, { id: 1 });
  assert.equal(parsed.self, '[Circular]');
});

test('tools validate arguments and reject flag injection with ToolCallError', async () => {
  await assert.rejects(() => tools.gh.prStatus({ repo: '-bad/repo', number: 1 }), ToolCallError);
  await assert.rejects(() => tools.gh.prStatus({ repo: 'owner/repo', number: '--web' }), ToolCallError);
  await assert.rejects(() => tools.gh.issueStatus({ repo: 'owner/repo', number: 0 }), ToolCallError);
  await assert.rejects(() => tools.gh.searchPRs({ author: '--all' }), ToolCallError);
  await assert.rejects(() => tools.gh.searchPRs({ author: 'octocat', state: 'bogus' }), ToolCallError);
  await assert.rejects(() => tools.engram.search({ query: '' }), ToolCallError);
  await assert.rejects(() => tools.engram.search({ query: 'ok', project: '--evil' }), ToolCallError);
});

test('execTool extracts stdout when stderr is empty and preserves exit code', async () => {
  await assert.rejects(
    () => execTool('test.stdout', process.execPath, ['-e', 'console.log("boom from stdout"); process.exit(3)']),
    (err) => {
      assert.ok(err instanceof ToolCallError);
      assert.equal(err.toolName, 'test.stdout');
      assert.ok(err.message.includes('boom from stdout'));
      assert.ok(err.message.includes('code:3'));
      return true;
    },
  );
});

test('execTool keeps the real cause in the message and exposes stdout/stderr', async () => {
  await assert.rejects(
    () => execTool('test.cause', process.execPath, ['-e', 'console.error("LINE1 causa\\nLINE2 detalle"); process.exit(3)']),
    (err) => {
      assert.ok(err instanceof ToolCallError);
      assert.ok(err.message.includes('LINE1 causa'), `message lost the cause: ${err.message}`);
      assert.ok(err.message.includes('LINE2 detalle'), `message lost the detail: ${err.message}`);
      assert.ok(err.message.includes('code:3'));
      assert.equal(typeof err.stdout, 'string');
      assert.equal(typeof err.stderr, 'string');
      assert.ok(err.stderr.includes('LINE1 causa'));
      return true;
    },
  );
});

test('execTool exposes the whole stdout/stderr on ToolCallError without truncating it', async () => {
  await assert.rejects(
    () => execTool('test.bound', process.execPath, ['-e', 'process.stdout.write("x".repeat(20000)); process.exit(1)']),
    (err) => {
      assert.ok(err instanceof ToolCallError);
      assert.equal(err.stdout.length, 20000);
      assert.equal(err.stdout, 'x'.repeat(20000));
      return true;
    },
  );
});

test('runner executes program, captures BigInt/circular logs, and spills full output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-'));
  const outDir = join(dir, 'out');
  const prog = join(dir, 'sample.mjs');
  writeFileSync(
    prog,
    `export async function run({ args }) {
      const c = { a: 1n }; c.self = c;
      console.log('step', args.n, c);
      return { doubled: BigInt(args.n * 2) };
    }\n`,
  );

  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [RUNNER, prog, '{"n":21}', '--always-spill'],
      { env: { ...process.env, CODEMODE_OUT_DIR: outDir } },
    );
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.result.doubled, '42n');
    assert.ok(parsed.logs[0].includes('[Circular]'));

    const match = stderr.match(/full output: (.+)$/m);
    assert.ok(match, 'stderr should report spill path');
    const spilled = JSON.parse(readFileSync(match[1].trim(), 'utf8'));
    assert.equal(spilled.result.doubled, '42n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runner handles non-Error throws (throw null / throw "") cleanly with exit code 1', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-throw-'));
  const outDir = join(dir, 'out');
  const prog = join(dir, 'throw-null.mjs');
  writeFileSync(prog, `export async function run() { throw null; }\n`);

  try {
    await assert.rejects(
      () => execFileAsync(process.execPath, [RUNNER, prog], { env: { ...process.env, CODEMODE_OUT_DIR: outDir } }),
      (err) => {
        assert.equal(err.code, 1);
        const parsed = JSON.parse(err.stdout);
        assert.equal(parsed.ok, false);
        assert.equal(parsed.error.kind, 'exception');
        assert.equal(parsed.error.message, 'null');
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runner truncates stdout on small CODEMODE_MAX_OUTPUT_CHARS and handles invalid env gracefully', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-trunc-'));
  const outDir = join(dir, 'out');
  const prog = join(dir, 'big.mjs');
  writeFileSync(prog, `export async function run() { return { payload: 'X'.repeat(500) }; }\n`);

  try {
    // Realistic small limit: stdout remains valid JSON pointing at the spill file
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [RUNNER, prog],
      { env: { ...process.env, CODEMODE_OUT_DIR: outDir, CODEMODE_MAX_OUTPUT_CHARS: '500' } },
    );
    const bounded = JSON.parse(stdout);
    assert.equal(bounded.ok, true);
    assert.equal(bounded.truncated, true);
    assert.ok(bounded.totalChars > 500);
    assert.ok(typeof bounded.spill?.path === 'string' && existsSync(bounded.spill.path));
    assert.equal(JSON.parse(readFileSync(bounded.spill.path, 'utf8')).result.payload.length, 500);
    assert.ok(stderr.includes('output-limit:'));

    // Tiny limit is floored to MIN_MAX_CHARS, so stdout stays valid JSON
    const tiny = await execFileAsync(
      process.execPath,
      [RUNNER, prog],
      { env: { ...process.env, CODEMODE_OUT_DIR: outDir, CODEMODE_MAX_OUTPUT_CHARS: '80' } },
    );
    assert.equal(JSON.parse(tiny.stdout).truncated, true);
    assert.ok(tiny.stderr.includes('output-limit:'));

    const resBad = await execFileAsync(
      process.execPath,
      [RUNNER, prog],
      { env: { ...process.env, CODEMODE_OUT_DIR: outDir, CODEMODE_MAX_OUTPUT_CHARS: 'abc' } },
    );
    const parsed = JSON.parse(resBad.stdout);
    assert.equal(parsed.result.payload.length, 500);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runner exits with code 2 on invalid jsonArgs and works via symlinked bin when permitted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-bin-'));
  const outDir = join(dir, 'out');
  const prog = join(dir, 'noop.mjs');
  writeFileSync(prog, `export async function run() { return { ok: 1 }; }\n`);
  try {
    await assert.rejects(
      () => execFileAsync(process.execPath, [RUNNER, prog, '{bad-json']),
      (err) => err.code === 2,
    );

    const linkPath = join(dir, 'bin-link.mjs');
    let linked = false;
    try {
      symlinkSync(RUNNER, linkPath);
      realpathSync(linkPath);
      linked = true;
    } catch {
      // Windows without Developer Mode / admin or restricted sandboxes cannot create/resolve file symlinks; skip symlink subcheck.
    }
    if (linked) {
      const { stdout } = await execFileAsync(
        process.execPath,
        [linkPath, prog],
        { env: { ...process.env, CODEMODE_OUT_DIR: outDir } },
      );
      assert.equal(JSON.parse(stdout).result.ok, 1);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function runWithStdin(args, stdinText, env = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [RUNNER, ...args], {
      env: { ...process.env, ...env },
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
    child.stdin.end(stdinText);
  });
}

test('mapBounded preserves order and caps in-flight concurrency', async () => {
  let active = 0;
  let peak = 0;
  const out = await mapBounded([1, 2, 3, 4, 5, 6], 2, async (n) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 15));
    active--;
    return n * 10;
  });
  assert.deepEqual(out, [10, 20, 30, 40, 50, 60]);
  assert.ok(peak <= 2, `expected peak concurrency <= 2, got ${peak}`);
});

test('runner executes inline --code / -e without temp files and spills output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-inline-'));
  const outDir = join(dir, 'out');
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'console.log("inline"); return await mapBounded(args.nums, 2, async (x) => x * 3);', '{"nums":[2,4,6]}', '--always-spill'],
      { env: { ...process.env, CODEMODE_OUT_DIR: outDir } },
    );
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.program, 'inline');
    assert.deepEqual(parsed.logs, ['inline']);
    assert.deepEqual(parsed.result, [6, 12, 18]);

    const match = stderr.match(/full output: (.+)$/m);
    assert.ok(match, 'stderr should report spill path for inline execution');
    const spilled = JSON.parse(readFileSync(match[1].trim(), 'utf8'));
    assert.deepEqual(spilled.result, [6, 12, 18]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runner executes stdin (-) for both snippet and ESM export forms and rejects empty stdin', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-stdin-'));
  const outDir = join(dir, 'out');
  try {
    const snippet = await runWithStdin(['-', '{"n":7}'], 'return { triple: args.n * 3 };', { CODEMODE_OUT_DIR: outDir });
    assert.equal(snippet.code, 0);
    const p1 = JSON.parse(snippet.stdout);
    assert.equal(p1.program, 'stdin');
    assert.equal(p1.result.triple, 21);

    const esm = await runWithStdin(
      ['--stdin', '{"n":9}'],
      'export async function run({ args }) { return { quad: args.n * 4 }; }',
      { CODEMODE_OUT_DIR: outDir },
    );
    assert.equal(esm.code, 0);
    assert.equal(JSON.parse(esm.stdout).result.quad, 36);

    const empty = await runWithStdin(['-'], '   \n', { CODEMODE_OUT_DIR: outDir });
    assert.equal(empty.code, 1);
    assert.equal(JSON.parse(empty.stdout).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('declarative CLI manifest validates params, blocks flag injection & prototype segments, and executes custom tools', async () => {
  assert.throws(
    () => createManifestTools({ tools: { '__proto__.pwn': { cmd: 'echo', args: [] } } }),
    /invalid manifest tool name/,
  );
  assert.throws(
    () => createManifestTools({ tools: { 'constructor.pwn': { cmd: 'echo', args: [] } } }),
    /reserved segment/,
  );

  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-manifest-'));
  const outDir = join(dir, 'out');
  const manifestPath = join(dir, 'codemode.tools.json');
  writeFileSync(
    manifestPath,
    JSON.stringify({
      tools: {
        'demo.echoJson': {
          description: 'Echo a validated token as JSON via node',
          cmd: process.execPath,
          args: ['-e', 'console.log(JSON.stringify({ tag: process.argv[1], count: Number(process.argv[2]) }))', '{{tag}}', '{{count}}'],
          params: {
            tag: { type: 'safeToken', required: true },
            count: { type: 'int', default: 3 },
          },
          parse: 'json',
        },
      },
    }),
  );

  try {
    const cleanEnv = { ...process.env, CODEMODE_OUT_DIR: outDir };
    delete cleanEnv.CODEMODE_PLUGINS;

    // Progressive discovery via --list-tools (built-in plugins are opt-in since 0.5.0)
    const listed = await execFileAsync(
      process.execPath,
      [RUNNER, '--manifest', manifestPath, '--list-tools', 'demo'],
      { env: cleanEnv },
    );
    const catalog = JSON.parse(listed.stdout).tools;
    assert.equal(catalog.length, 1);
    assert.equal(catalog[0].name, 'demo.echoJson');

    // Execute custom manifest tool inline with no built-in plugins loaded by default
    const ran = await execFileAsync(
      process.execPath,
      [
        RUNNER,
        '--manifest', manifestPath,
        '-e', 'return { hasGh: Boolean(tools.gh), out: await tools.demo.echoJson({ tag: "alpha" }) };',
      ],
      { env: cleanEnv },
    );
    const parsed = JSON.parse(ran.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.result.hasGh, false);
    assert.deepEqual(parsed.result.out, { tag: 'alpha', count: 3 });

    // Flag injection and missing required params are rejected with ToolCallError
    const reg = createRegistry({ plugins: [], manifestPath });
    await assert.rejects(() => reg.demo.echoJson({ tag: '--evil' }), ToolCallError);
    await assert.rejects(() => reg.demo.echoJson({}), ToolCallError);
    await assert.rejects(() => reg.call('nonexistent.tool'), ToolCallError);
    assert.equal(reg.describe('echo').length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseCliArgs handles opt-in plugin defaults, env precedence, deduplication, and compat flags cleanly', () => {
  // Default is [] across all modes when neither CLI flags nor CODEMODE_PLUGINS are set
  assert.deepEqual(parseCliArgs(['-e', 'return 1'], {}).plugins, []);
  assert.deepEqual(parseCliArgs(['-'], {}).plugins, []);
  assert.deepEqual(parseCliArgs(['prog.mjs'], {}).plugins, []);
  assert.deepEqual(parseCliArgs(['--list-tools'], {}).plugins, []);
  assert.deepEqual(parseCliArgs(['--serve-mcp'], {}).plugins, []);

  // Explicit --plugins + manifest + argsJson
  const parsed = parseCliArgs(['--plugins', 'gh', '--manifest', 'tools.json', '-e', 'return 1', '{"a":1}'], {});
  assert.equal(parsed.mode, 'code');
  assert.deepEqual(parsed.plugins, ['gh']);
  assert.equal(parsed.manifestPath, 'tools.json');
  assert.equal(parsed.argsJson, '{"a":1}');

  // CODEMODE_PLUGINS normalization: whitespace, empty, commas, duplicates
  assert.deepEqual(parseCliArgs(['--list-tools'], { CODEMODE_PLUGINS: 'gh,engram' }).plugins, ['gh', 'engram']);
  assert.deepEqual(parseCliArgs(['--list-tools'], { CODEMODE_PLUGINS: '' }).plugins, []);
  assert.deepEqual(parseCliArgs(['--list-tools'], { CODEMODE_PLUGINS: '   ' }).plugins, []);
  assert.deepEqual(parseCliArgs(['--list-tools'], { CODEMODE_PLUGINS: ',,' }).plugins, []);
  assert.deepEqual(parseCliArgs(['--list-tools'], { CODEMODE_PLUGINS: ' gh , engram , gh ' }).plugins, ['gh', 'engram']);

  // CLI flag overrides CODEMODE_PLUGINS (including explicit empty string and deprecated --no-default-plugins)
  const envWithPlugins = { CODEMODE_PLUGINS: 'gh,engram' };
  assert.deepEqual(parseCliArgs(['--plugins', '', '--list-tools'], envWithPlugins).plugins, []);
  assert.deepEqual(parseCliArgs(['--plugins=', '--list-tools'], envWithPlugins).plugins, []);
  assert.deepEqual(parseCliArgs(['--plugins', 'engram', '--list-tools'], envWithPlugins).plugins, ['engram']);
  assert.deepEqual(parseCliArgs(['--plugins', 'gh', '--plugins', 'engram', '--list-tools'], envWithPlugins).plugins, ['gh', 'engram']);
  assert.deepEqual(parseCliArgs(['--plugins', 'gh', '--plugins', 'engram,gh', '--list-tools'], {}).plugins, ['gh', 'engram']);
  assert.deepEqual(parseCliArgs(['--plugins', 'gh', '--plugins', 'none', '--list-tools'], {}).plugins, []);
  assert.deepEqual(parseCliArgs(['--no-default-plugins', '--list-tools'], envWithPlugins).plugins, []);

  // Malformed --plugins without a value (end of argv or followed by another flag)
  assert.throws(() => parseCliArgs(['--plugins'], {}), /--plugins requires/);
  assert.throws(() => parseCliArgs(['--plugins', '--list-tools'], {}), /--plugins requires/);
});

test('CLI defaults to zero built-in plugins and honors CODEMODE_PLUGINS / --plugins / --no-default-plugins', async () => {
  const cleanEnv = { ...process.env };
  delete cleanEnv.CODEMODE_PLUGINS;

  const defaultList = await execFileAsync(process.execPath, [RUNNER, '--list-tools'], { env: cleanEnv });
  assert.deepEqual(JSON.parse(defaultList.stdout).tools, []);

  const envList = await execFileAsync(process.execPath, [RUNNER, '--list-tools'], {
    env: { ...cleanEnv, CODEMODE_PLUGINS: ' gh , gh ' },
  });
  const envNames = JSON.parse(envList.stdout).tools.map((t) => t.name);
  assert.ok(envNames.length > 0 && envNames.every((n) => n.startsWith('gh.')));
  assert.equal(new Set(envNames).size, envNames.length);

  const overrideEmpty = await execFileAsync(process.execPath, [RUNNER, '--plugins=', '--list-tools'], {
    env: { ...cleanEnv, CODEMODE_PLUGINS: 'gh,engram' },
  });
  assert.deepEqual(JSON.parse(overrideEmpty.stdout).tools, []);

  const compatOverride = await execFileAsync(process.execPath, [RUNNER, '--no-default-plugins', '--list-tools'], {
    env: { ...cleanEnv, CODEMODE_PLUGINS: 'gh,engram' },
  });
  assert.deepEqual(JSON.parse(compatOverride.stdout).tools, []);
  assert.match(compatOverride.stderr, /--no-default-plugins is deprecated/);

  await assert.rejects(
    () => execFileAsync(process.execPath, [RUNNER, '--plugins'], { env: cleanEnv }),
    (err) => err.code === 2,
  );
});

test('clampConcurrency bounds invalid, negative, and infinite values to 1..MAX_CONCURRENCY', () => {
  assert.equal(clampConcurrency(undefined), 4);
  assert.equal(clampConcurrency(0), 1);
  assert.equal(clampConcurrency(-5), 1);
  assert.equal(clampConcurrency(Number.NaN), 1);
  assert.equal(clampConcurrency(Infinity), MAX_CONCURRENCY);
  assert.equal(clampConcurrency(999), MAX_CONCURRENCY);
  assert.equal(clampConcurrency(6), 6);
});

test('mapBounded aborts in-flight execTool child processes on first failure', async () => {
  let aborted = false;
  await assert.rejects(
    () => mapBounded(['slow', 'fail'], 2, async (item, _idx, signal) => {
      if (item === 'fail') {
        await new Promise((r) => setTimeout(r, 30));
        throw new Error('boom');
      }
      signal.addEventListener('abort', () => { aborted = true; });
      return execTool('test.slow', process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { signal });
    }),
    /boom/,
  );
  assert.equal(aborted, true);
});

test('registry uses null-prototype frozen namespaces, defaults to empty plugins, and deduplicates', () => {
  const emptyReg = createRegistry();
  assert.deepEqual(emptyReg.describe(), []);
  assert.equal(emptyReg.gh, undefined);
  assert.equal(emptyReg.engram, undefined);

  const dupReg = createRegistry({ plugins: ['gh', 'gh'] });
  const dupNames = dupReg.describe().map((t) => t.name);
  assert.equal(new Set(dupNames).size, dupNames.length);

  const reg = createRegistry({ plugins: ['gh'] });
  assert.equal(Object.getPrototypeOf(reg), null);
  assert.equal(Object.isFrozen(reg), true);
  assert.equal(Object.isFrozen(reg.gh), true);
  assert.throws(() => { reg.gh.injected = () => {}; }, TypeError);
});

test('runner enforces CODEMODE_MAX_STDIN_BYTES and ignores commented export lines in snippets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-harden-'));
  const outDir = join(dir, 'out');
  try {
    const tooBig = await runWithStdin(
      ['-'],
      'return "' + 'A'.repeat(200) + '";',
      { CODEMODE_OUT_DIR: outDir, CODEMODE_MAX_STDIN_BYTES: '64' },
    );
    assert.equal(tooBig.code, 1);
    const errEnv = JSON.parse(tooBig.stdout);
    assert.equal(errEnv.ok, false);
    assert.ok(errEnv.error.message.includes('stdin exceeds limit'));

    const commented = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', '// export async function run() {}\nreturn args.ok;', '{"ok":true}'],
      { env: { ...process.env, CODEMODE_OUT_DIR: outDir } },
    );
    assert.equal(JSON.parse(commented.stdout).result, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('manifest tools forward AbortSignal via mapBounded, cancel in-flight children, and tolerate opts=null', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-abort-'));
  const readyFile = join(dir, 'started.flag');
  const reg = createRegistry({
    plugins: [],
    manifest: {
      tools: {
        'demo.sleep': {
          cmd: process.execPath,
          args: [
            '-e',
            'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => console.log("done"), 5000);',
            '{{ready}}',
          ],
          params: { ready: { type: 'string', required: true } },
          parse: 'text',
        },
        'demo.jsonEcho': {
          cmd: process.execPath,
          args: ['-e', 'console.log(JSON.stringify({ ok: true }))'],
          parse: 'json',
        },
      },
    },
  });

  try {
    // opts = null must not throw TypeError
    assert.deepEqual(await reg.call('demo.jsonEcho', {}, null), { ok: true });
    assert.deepEqual(await reg.demo.jsonEcho({}, null), { ok: true });

    // Pre-aborted signal rejects immediately on parse: 'json' branch too
    await assert.rejects(
      () => reg.call('demo.jsonEcho', {}, { signal: AbortSignal.abort() }),
      ToolCallError,
    );

    // Wait for child process to actually start before triggering fail-fast abort,
    // and verify the slow call itself rejects with ToolCallError.
    let slowRejected = null;
    const started = performance.now();
    await assert.rejects(
      () => mapBounded(['slow', 'fail'], 2, async (item, _idx, signal) => {
        if (item === 'fail') {
          const deadline = performance.now() + 3000;
          while (!existsSync(readyFile) && performance.now() < deadline) {
            await new Promise((r) => setTimeout(r, 15));
          }
          throw new Error('fail-fast');
        }
        try {
          return await reg.call('demo.sleep', { ready: readyFile }, { signal });
        } catch (err) {
          slowRejected = err;
          throw err;
        }
      }),
      /fail-fast/,
    );
    assert.ok(existsSync(readyFile), 'child should have started before abort');
    assert.ok(slowRejected instanceof ToolCallError, 'in-flight manifest call should reject with ToolCallError on abort');
    assert.ok(performance.now() - started < 4000, 'manifest child process should abort well before 5s sleep');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spill.read() filters previous spilled JSON in -e and blocks path traversal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-spill-read-'));
  const outDir = join(dir, 'out');
  try {
    await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'return { items: [1, 2, 3, 4, 5] };', '--always-spill'],
      { env: { ...process.env, CODEMODE_OUT_DIR: outDir } },
    );

    const filtered = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'const prev = spill.read(); return prev.result.items.filter((x) => x > 3);', '--always-spill'],
      { env: { ...process.env, CODEMODE_OUT_DIR: outDir } },
    );
    assert.deepEqual(JSON.parse(filtered.stdout).result, [4, 5]);

    // A failed follow-up turn spills ok:false; next spill.read() must still return last ok:true spill.
    await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'throw new Error("typo-retry");', '--always-spill'],
      { env: { ...process.env, CODEMODE_OUT_DIR: outDir } },
    ).catch((e) => e);
    const afterFailedTurn = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'return spill.read().result;'],
      { env: { ...process.env, CODEMODE_OUT_DIR: outDir } },
    );
    assert.deepEqual(JSON.parse(afterFailedTurn.stdout).result, [4, 5]);

    const escaped = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'return spill.read("../outside.json");'],
      { env: { ...process.env, CODEMODE_OUT_DIR: outDir } },
    ).catch((e) => e);
    assert.equal(escaped.code, 1);
    assert.match(JSON.parse(escaped.stdout).error.message, /must stay inside/);

    const selfDir = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'return spill.read(".");'],
      { env: { ...process.env, CODEMODE_OUT_DIR: outDir } },
    ).catch((e) => e);
    assert.equal(selfDir.code, 1);
    assert.match(JSON.parse(selfDir.stdout).error.message, /must stay inside/);

    const missingOut = join(dir, 'does-not-exist');
    const missing = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'return spill.read();'],
      { env: { ...process.env, CODEMODE_OUT_DIR: missingOut } },
    ).catch((e) => e);
    assert.equal(missing.code, 1);
    assert.match(JSON.parse(missing.stdout).error.message, /no spill files found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--version prints the package version and --help prints usage to stdout, both exiting 0', async () => {
  const version = await execFileAsync(process.execPath, [RUNNER, '--version']);
  assert.equal(version.stdout.trim(), VERSION);
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);

  const help = await execFileAsync(process.execPath, [RUNNER, '--help']);
  assert.match(help.stdout, /^usage:/m);
  assert.match(help.stdout, /--version/);
  assert.equal(help.stderr, '');
});

test('unknown long flags are usage errors (exit 2) instead of being imported as program paths', async () => {
  await assert.rejects(
    () => execFileAsync(process.execPath, [RUNNER, '--nope']),
    (err) => {
      assert.equal(err.code, 2);
      assert.match(err.stderr, /unknown flag: --nope/);
      assert.match(err.stderr, /^usage:/m);
      const lines = err.stderr.trim().split(/\r?\n/);
      assert.equal(lines[lines.length - 1], '[codemode] unknown flag: --nope');
      assert.equal(err.stdout, '');
      return true;
    },
  );
});

test('unknown long flags suggest the closest supported flag or environment knob', async () => {
  await assert.rejects(
    () => execFileAsync(process.execPath, [RUNNER, '--timeout', '5000']),
    (err) => {
      assert.equal(err.code, 2);
      assert.match(err.stderr, /unknown flag: --timeout \(did you mean "--timeout-ms"\?\)/);
      return true;
    },
  );
  await assert.rejects(
    () => execFileAsync(process.execPath, [RUNNER, '--max-output', '4000']),
    (err) => {
      assert.equal(err.code, 2);
      assert.match(err.stderr, /unknown flag: --max-output \(use the environment variable CODEMODE_MAX_OUTPUT_CHARS\)/);
      return true;
    },
  );
});

test('unknown junk flags stay unsuggested and env hints match whole knob segments', async () => {
  for (const flag of ['--nope', '--a', '--e', '--x', '--abc', '--zzzzzzzzzz']) {
    await assert.rejects(
      () => execFileAsync(process.execPath, [RUNNER, flag]),
      (err) => {
        assert.equal(err.code, 2);
        assert.match(err.stderr, new RegExp(`unknown flag: ${flag}\\s*$`, 'm'));
        assert.doesNotMatch(err.stderr, /did you mean|use the environment variable/);
        return true;
      },
    );
  }
  await assert.rejects(
    () => execFileAsync(process.execPath, [RUNNER, '--comapct']),
    (err) => {
      assert.equal(err.code, 2);
      assert.match(err.stderr, /unknown flag: --comapct \(did you mean "--compact"\?\)/);
      return true;
    },
  );
  await assert.rejects(
    () => execFileAsync(process.execPath, [RUNNER, '--quiet']),
    (err) => {
      assert.equal(err.code, 2);
      assert.match(err.stderr, /unknown flag: --quiet \(use the environment variable CODEMODE_QUIET\)/);
      return true;
    },
  );
});

test('value and combination usage errors (exit 2) print concise error without dumping full usage', async () => {
  for (const args of [
    ['--sandbox-memory-mb', '4'],
    ['--sandbox', 'quickjs', '--plugins', 'gh'],
    ['--setup', '--agents', 'nonexistent'],
  ]) {
    await assert.rejects(
      () => execFileAsync(process.execPath, [RUNNER, ...args]),
      (err) => {
        assert.equal(err.code, 2);
        assert.match(err.stderr, /^\[codemode\] /m);
        assert.match(err.stderr, /Run "mcp-code-mode --help" for usage\./);
        assert.doesNotMatch(err.stderr, /^usage:/m);
        assert.equal(err.stdout, '');
        return true;
      },
    );
  }
});

test('envelope keeps version always and adds spill.path only when stdout was truncated', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-envelope-'));
  const outDir = join(dir, 'out');
  try {
    const small = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'return { nested: { ok: true } };'],
      { env: { ...process.env, CODEMODE_OUT_DIR: outDir } },
    );
    const smallEnvelope = JSON.parse(small.stdout);
    assert.equal(smallEnvelope.version, VERSION);
    assert.equal('spill' in smallEnvelope, false, 'non-truncated envelopes stay compact');
    assert.ok(small.stderr.includes(`v${VERSION}`));
    assert.equal(small.stderr.includes('full output:'), false, 'small output does not spill by default');
    assert.equal(existsSync(outDir), false, 'outDir is not created when output is not spilled');

    const big = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'return { payload: "X".repeat(600) };'],
      { env: { ...process.env, CODEMODE_OUT_DIR: outDir, CODEMODE_MAX_OUTPUT_CHARS: '500' } },
    );
    const bigStdout = JSON.parse(big.stdout);
    assert.equal(bigStdout.ok, true);
    assert.equal(bigStdout.truncated, true);
    const bigPath = big.stderr.match(/full output: (.+)$/m)[1].trim();
    assert.equal(bigStdout.spill.path, bigPath);
    const spilled = JSON.parse(readFileSync(bigPath, 'utf8'));
    assert.equal(spilled.version, VERSION);
    assert.equal(spilled.spill.path, bigPath);
    assert.equal(spilled.result.payload.length, 600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('module syntax is detected from the parser, not from export-like strings in a snippet', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-esm-'));
  const outDir = join(dir, 'out');
  const env = { ...process.env, CODEMODE_OUT_DIR: outDir };
  try {
    const quoted = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'const doc = "\\nexport default 1";\nconst notImport = "import x from y";\nreturn doc.length + notImport.length;'],
      { env },
    );
    assert.equal(JSON.parse(quoted.stdout).result, 17 + 15);

    const module = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'export default async () => ({ mode: "module" });'],
      { env },
    );
    assert.equal(JSON.parse(module.stdout).result.mode, 'module');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('no-spill by default keeps CWD clean and does not create temp spill dir', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'maxicodemode-nospill-cwd-'));
  const cleanEnv = { ...process.env };
  delete cleanEnv.CODEMODE_OUT_DIR;
  const expectedOut = resolveOutDirConfig(cleanEnv, workDir).outDir;
  rmSync(expectedOut, { recursive: true, force: true });
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'return 1 + 1;'],
      { cwd: workDir, env: cleanEnv },
    );
    assert.equal(JSON.parse(stdout).result, 2);
    assert.equal(existsSync(join(workDir, '.agent')), false);
    assert.equal(existsSync(expectedOut), false);
    assert.equal(stderr.includes('full output:'), false);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(expectedOut, { recursive: true, force: true });
  }
});

test('CODEMODE_OUT_DIR orthogonality and empty CODEMODE_OUT_DIR fallback', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'maxicodemode-ortho-'));
  const explicitOut = join(workDir, 'explicit-out');
  const fallbackOut = resolveOutDirConfig({ LOCALAPPDATA: process.env.LOCALAPPDATA }, workDir).outDir;
  rmSync(fallbackOut, { recursive: true, force: true });
  try {
    // Explicit CODEMODE_OUT_DIR does not force spill on small output.
    const smallExplicit = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'return 42;'],
      { cwd: workDir, env: { ...process.env, CODEMODE_OUT_DIR: explicitOut } },
    );
    assert.equal(JSON.parse(smallExplicit.stdout).result, 42);
    assert.equal(existsSync(explicitOut), false);

    // Empty CODEMODE_OUT_DIR falls back to managed tmpdir, never writing to CWD.
    const emptyEnv = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'return { big: "Z".repeat(400) };'],
      { cwd: workDir, env: { ...process.env, CODEMODE_OUT_DIR: '', CODEMODE_MAX_OUTPUT_CHARS: '120' } },
    );
    const match = emptyEnv.stderr.match(/full output: (.+)$/m);
    assert.ok(match);
    const spillPath = match[1].trim();
    assert.ok(spillPath.startsWith(fallbackOut));
    assert.equal(existsSync(join(workDir, '.agent')), false);
    if (process.platform !== 'win32') {
      assert.equal(statSync(fallbackOut).mode & 0o777, 0o700);
      assert.equal(statSync(spillPath).mode & 0o777, 0o600);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(fallbackOut, { recursive: true, force: true });
  }
});

test('spill.read() in clean env fails cleanly without creating spill dir', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'maxicodemode-clean-read-'));
  const cleanOut = join(workDir, 'never-created');
  try {
    const res = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'return spill.read();'],
      { env: { ...process.env, CODEMODE_OUT_DIR: cleanOut } },
    ).catch((e) => e);
    assert.equal(res.code, 1);
    assert.match(JSON.parse(res.stdout).error.message, /no spill files found/);
    assert.equal(existsSync(cleanOut), false);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('default temp spill isolates concurrent projects by canonical CWD', async () => {
  const base = mkdtempSync(join(tmpdir(), 'maxicodemode-cross-cwd-'));
  const dirA = join(base, 'repo-a');
  const dirB = join(base, 'repo-b');
  mkdirSync(dirA);
  mkdirSync(dirB);
  const cleanEnv = { ...process.env, CODEMODE_MAX_OUTPUT_CHARS: '120' };
  delete cleanEnv.CODEMODE_OUT_DIR;
  const outA = resolveOutDirConfig(cleanEnv, dirA).outDir;
  const outB = resolveOutDirConfig(cleanEnv, dirB).outDir;
  try {
    await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'return { repo: "A", pad: "A".repeat(400) };'],
      { cwd: dirA, env: cleanEnv },
    );
    await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'return { repo: "B", pad: "B".repeat(400) };'],
      { cwd: dirB, env: cleanEnv },
    );
    const readEnv = { ...cleanEnv };
    delete readEnv.CODEMODE_MAX_OUTPUT_CHARS;
    const readA = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'return spill.read().result.repo;'],
      { cwd: dirA, env: readEnv },
    );
    assert.equal(JSON.parse(readA.stdout).result, 'A');
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(outA, { recursive: true, force: true });
    rmSync(outB, { recursive: true, force: true });
  }
});

test('POSIX managed temp dir rejects symlinks and tightens 0o755 to 0o700', { skip: process.platform === 'win32' }, () => {
  const base = mkdtempSync(join(tmpdir(), 'maxicodemode-posix-sec-'));
  try {
    const realTarget = join(base, 'target');
    mkdirSync(realTarget);
    const rootLink = join(base, 'root-link');
    symlinkSync(realTarget, rootLink);

    assert.throws(
      () => ensureOutDir({ outDir: join(rootLink, 'cwdhash'), rootDir: rootLink, isManagedTemp: true }),
      SpillSecurityError,
    );

    const rootFile = join(base, 'root-file');
    writeFileSync(rootFile, 'not-a-dir');
    assert.throws(
      () => ensureOutDir({ outDir: join(rootFile, 'cwdhash'), rootDir: rootFile, isManagedTemp: true }),
      SpillSecurityError,
    );

    const danglingRoot = join(base, 'root-dangling');
    symlinkSync(join(base, 'does-not-exist'), danglingRoot);
    assert.throws(
      () => ensureOutDir({ outDir: join(danglingRoot, 'cwdhash'), rootDir: danglingRoot, isManagedTemp: true }),
      SpillSecurityError,
    );

    const ownedRoot = join(base, 'owned-root');
    const ownedLeaf = join(ownedRoot, 'cwdhash');
    mkdirSync(ownedLeaf, { recursive: true, mode: 0o755 });
    chmodSync(ownedRoot, 0o755);
    chmodSync(ownedLeaf, 0o755);

    ensureOutDir({ outDir: ownedLeaf, rootDir: ownedRoot, isManagedTemp: true });
    assert.equal(statSync(ownedRoot).mode & 0o777, 0o700);
    assert.equal(statSync(ownedLeaf).mode & 0o777, 0o700);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('CLI spill.read() works through symlinked CODEMODE_OUT_DIR prefix and blocks escape', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-cli-sym-'));
  const realOut = join(dir, 'real-out');
  const linkOut = join(dir, 'link-out');
  mkdirSync(realOut);
  try {
    try {
      symlinkSync(realOut, linkOut, process.platform === 'win32' ? 'junction' : 'dir');
      realpathSync(linkOut);
    } catch (e) {
      t.skip(`directory symlinks unavailable: ${e.code || e.message}`);
      return;
    }

    await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'return { ok: "sym" };', '--always-spill'],
      { env: { ...process.env, CODEMODE_OUT_DIR: linkOut } },
    );

    const readBack = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'return spill.read().result;'],
      { env: { ...process.env, CODEMODE_OUT_DIR: linkOut } },
    );
    assert.deepEqual(JSON.parse(readBack.stdout).result, { ok: 'sym' });

    const escaped = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'return spill.read("../escape.json");'],
      { env: { ...process.env, CODEMODE_OUT_DIR: linkOut } },
    ).catch((e) => e);
    assert.equal(escaped.code, 1);
    assert.match(JSON.parse(escaped.stdout).error.message, /must stay inside/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('safeRealpath falls back on Windows UNKNOWN and resolveSpillTarget fails closed on unresolvable symlinks', () => {
  const unknownErr = Object.assign(new Error('UNKNOWN: unknown error, realpath'), { code: 'UNKNOWN' });
  const enoentErr = Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });

  // Falls back from realpathSync.native UNKNOWN to JS realpathSync.
  assert.equal(
    safeRealpath('/fake/link', {
      realpathNative: () => { throw unknownErr; },
      realpathFallback: () => '/real/target',
    }),
    '/real/target',
  );

  // Does not swallow ENOENT into fallback.
  let fallbackCalled = false;
  assert.throws(
    () => safeRealpath('/fake/missing', {
      realpathNative: () => { throw enoentErr; },
      realpathFallback: () => { fallbackCalled = true; return '/never'; },
    }),
    (err) => err.code === 'ENOENT',
  );
  assert.equal(fallbackCalled, false);

  // resolveSpillTarget fails closed with the containment contract message when realpath throws UNKNOWN on a symlink.
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-spill-unknown-'));
  try {
    const targetFile = join(dir, 'escape.json');
    writeFileSync(targetFile, '{}');
    assert.throws(
      () => resolveSpillTarget(dir, targetFile, {
        realpathFn: () => { throw unknownErr; },
        lstatFn: () => ({ isSymbolicLink: () => true, isFile: () => false }),
      }),
      /must stay inside/,
    );

    // Non-symlink missing file still surfaces ENOENT cleanly.
    assert.throws(
      () => resolveSpillTarget(dir, join(dir, 'does-not-exist.json')),
      (err) => err.code === 'ENOENT',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('operational spill I/O failure degrades cleanly while preserving stdout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-spill-iofail-'));
  const fileNotDir = join(dir, 'occupied-file');
  writeFileSync(fileNotDir, 'blocker');
  try {
    const trunc = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'return { big: "Q".repeat(400) };'],
      { env: { ...process.env, CODEMODE_OUT_DIR: fileNotDir, CODEMODE_MAX_OUTPUT_CHARS: '120' } },
    );
    assert.ok(trunc.stdout.includes('code mode output truncated'));
    assert.match(trunc.stderr, /spill-failed:/);

    const forced = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', 'return { ok: true };', '--always-spill'],
      { env: { ...process.env, CODEMODE_OUT_DIR: fileNotDir } },
    );
    assert.deepEqual(JSON.parse(forced.stdout).result, { ok: true });
    assert.match(forced.stderr, /spill-failed:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isDirectCliRun handles direct match and catch fallback without ReferenceError', () => {
  const runnerUrl = pathToFileURL(RUNNER).href;
  assert.equal(isDirectCliRun('', runnerUrl), false);
  assert.equal(isDirectCliRun(RUNNER, runnerUrl), true);

  // Non-existent path forces realpathSync() to throw and exercises the resolve() fallback.
  const ghostPath = join(tmpdir(), 'maxicodemode-nonexistent-entry-071.mjs');
  assert.equal(isDirectCliRun(ghostPath, runnerUrl), false);
  assert.equal(isDirectCliRun(ghostPath, pathToFileURL(resolve(ghostPath)).href), true);
});

test('--print-skill prints packaged SKILL.md targets verbatim and rejects unknown targets or extra args', async () => {
  const expectedSkills = {
    default: readFileSync(resolve('SKILL.md'), 'utf8'),
    pig: readFileSync(resolve('skills/pig/SKILL.md'), 'utf8'),
    commandcode: readFileSync(resolve('skills/commandcode/SKILL.md'), 'utf8'),
    antigravity: readFileSync(resolve('skills/antigravity/SKILL.md'), 'utf8'),
    muse: readFileSync(resolve('SKILL.md'), 'utf8'),
  };

  const implicit = await execFileAsync(process.execPath, [RUNNER, '--print-skill']);
  assert.equal(implicit.stdout, expectedSkills.default);
  assert.equal(implicit.stderr, '');

  for (const [target, expected] of Object.entries(expectedSkills)) {
    const byArg = await execFileAsync(process.execPath, [RUNNER, '--print-skill', target]);
    assert.equal(byArg.stdout, expected);
    assert.equal(byArg.stderr, '');

    const byEq = await execFileAsync(process.execPath, [RUNNER, `--print-skill=${target}`]);
    assert.equal(byEq.stdout, expected);
    assert.equal(byEq.stderr, '');
  }

  const repeatedReset = await execFileAsync(process.execPath, [RUNNER, '--print-skill', 'pig', '--print-skill']);
  assert.equal(repeatedReset.stdout, expectedSkills.default);

  const help = await execFileAsync(process.execPath, [RUNNER, '--help-all']);
  assert.match(help.stdout, /--print-skill \[default\|pig\|commandcode\|antigravity\|muse\|generic\]/);
  const shortHelp = await execFileAsync(process.execPath, [RUNNER, '--help']);
  assert.ok(shortHelp.stdout.length < 3000, `expected compact --help (<3000 chars), got ${shortHelp.stdout.length}`);
  assert.match(shortHelp.stdout, /--help-all/);

  for (const badArgs of [
    ['--print-skill', '../package.json'],
    ['--print-skill', '__proto__'],
    ['--print-skill', ''],
    ['--print-skill='],
  ]) {
    await assert.rejects(
      () => execFileAsync(process.execPath, [RUNNER, ...badArgs]),
      (err) => {
        assert.equal(err.code, 2);
        assert.match(err.stderr, /unknown --print-skill target/);
        assert.equal(err.stdout, '');
        return true;
      },
    );
  }

  await assert.rejects(
    () => execFileAsync(process.execPath, [RUNNER, '--print-skill', 'default', 'extra']),
    (err) => {
      assert.equal(err.code, 2);
      assert.match(err.stderr, /--print-skill takes at most one target/);
      assert.equal(err.stdout, '');
      return true;
    },
  );
});

test('--catalog-limit and CODEMODE_CATALOG_LIMIT validate strictly and follow CLI > env > default precedence', async () => {
  assert.equal(parseCliArgs(['--serve-mcp'], {}).catalogLimit, 6000);
  assert.equal(parseCliArgs(['--serve-mcp'], { CODEMODE_CATALOG_LIMIT: '' }).catalogLimit, 6000);
  assert.equal(parseCliArgs(['--serve-mcp'], { CODEMODE_CATALOG_LIMIT: '0' }).catalogLimit, 0);
  assert.equal(parseCliArgs(['--serve-mcp'], { CODEMODE_CATALOG_LIMIT: '2048' }).catalogLimit, 2048);
  assert.equal(parseCliArgs(['--serve-mcp', '--catalog-limit', '0'], { CODEMODE_CATALOG_LIMIT: '4096' }).catalogLimit, 0);
  assert.equal(parseCliArgs(['--serve-mcp', '--catalog-limit=512'], { CODEMODE_CATALOG_LIMIT: 'invalid' }).catalogLimit, 512);
  assert.equal(parseCliArgs(['--version'], { CODEMODE_CATALOG_LIMIT: 'invalid' }).mode, 'version');
  // Invalid CODEMODE_CATALOG_LIMIT env var must not break non-serve-mcp CLI modes,
  // whereas an explicit --catalog-limit CLI flag still validates strictly in any mode.
  assert.equal(parseCliArgs(['-e', 'return 1;'], { CODEMODE_CATALOG_LIMIT: 'invalid' }).mode, 'code');
  assert.equal(parseCliArgs(['--list-tools'], { CODEMODE_CATALOG_LIMIT: 'invalid' }).mode, 'list-tools');
  assert.equal(parseCliArgs(['--print-skill'], { CODEMODE_CATALOG_LIMIT: 'invalid' }).mode, 'print-skill');
  assert.throws(() => parseCliArgs(['-e', 'return 1;', '--catalog-limit', 'bad'], {}), /--catalog-limit/);

  for (const bad of ['-1', '1.5', 'NaN', 'Infinity', '6k', '1e3', '01', '1000001', '']) {
    assert.throws(() => parseCliArgs(['--serve-mcp', '--catalog-limit', bad], {}), /--catalog-limit/);
    assert.throws(() => parseCliArgs(['--serve-mcp', `--catalog-limit=${bad}`], {}), /--catalog-limit/);
  }
  assert.throws(() => parseCliArgs(['--serve-mcp', '--catalog-limit'], {}), /--catalog-limit/);
  assert.throws(() => parseCliArgs(['--catalog-limit', '--serve-mcp'], {}), /--catalog-limit/);
  assert.throws(() => parseCliArgs(['--serve-mcp'], { CODEMODE_CATALOG_LIMIT: '-5' }), /CODEMODE_CATALOG_LIMIT/);
  assert.throws(() => parseCliArgs(['--serve-mcp'], { CODEMODE_CATALOG_LIMIT: '1.5' }), /CODEMODE_CATALOG_LIMIT/);

  const help = await execFileAsync(process.execPath, [RUNNER, '--help']);
  assert.match(help.stdout, /--catalog-limit/);

  await assert.rejects(
    () => execFileAsync(process.execPath, [RUNNER, '--serve-mcp', '--catalog-limit', '-1']),
    (err) => {
      assert.equal(err.code, 2);
      assert.match(err.stderr, /--catalog-limit/);
      assert.equal(err.stdout, '');
      return true;
    },
  );
  await assert.rejects(
    () => execFileAsync(process.execPath, [RUNNER, '--serve-mcp'], { env: { ...process.env, CODEMODE_CATALOG_LIMIT: 'bad' } }),
    (err) => {
      assert.equal(err.code, 2);
      assert.match(err.stderr, /CODEMODE_CATALOG_LIMIT/);
      assert.equal(err.stdout, '');
      return true;
    },
  );
});

test('empty or whitespace-only --code/-e fails fast with exit 2 and Windows stdin hint', async () => {
  for (const argv of [['-e', ''], ['-e', '   \n\t  '], ['--code', ''], ['--code=']]) {
    assert.throws(() => parseCliArgs(argv, {}), /non-empty code string/i);
    await assert.rejects(
      () => execFileAsync(process.execPath, [RUNNER, ...argv]),
      (err) => {
        assert.equal(err.code, 2);
        assert.match(err.stderr, /non-empty code string/i);
        assert.match(err.stderr, /stdin/i);
        assert.equal(err.stdout, '');
        return true;
      },
    );
  }
});

test('execTool and execJson fail with clear signature ToolCallError on invalid args and tolerate opts=null', async () => {
  for (const badCall of [
    () => execTool('gh', ['--version']),
    () => execJson('gh', ['api', 'repos/sontoriyama/mcp-code-mode']),
    () => execTool('', 'node', ['-v']),
    () => execTool('   ', 'node', ['-v']),
    () => execTool('test.node', '', ['-v']),
    () => execTool('test.node', '   ', ['-v']),
    () => execTool('test.node', 'node'),
    () => execTool('test.node', 'node', '-v'),
    () => execTool('test.node', 'node', ['-v', undefined]),
    () => execTool('test.node', 'node', ['-v'], 'bad-opts'),
  ]) {
    await assert.rejects(badCall, (err) => {
      assert.ok(err instanceof ToolCallError);
      assert.match(err.message, /expected signature:.*toolName, cmd, args/i);
      return true;
    });
  }

  await assert.rejects(
    () => execTool('   ', 'node', ['-v']),
    (err) => {
      assert.ok(err instanceof ToolCallError);
      assert.equal(err.toolName, 'execTool');
      return true;
    },
  );

  const out = await execTool('test.node', process.execPath, ['-v'], null);
  assert.match(out.trim(), /^v?\d+\./);
});

test('mapBounded propagates parent signal abort to worker signals and stops scheduling', async () => {
  const parent = new AbortController();
  let sawAbort = false;
  let started = 0;

  await assert.rejects(
    () => mapBounded([1, 2, 3, 4], 1, async (_item, _idx, signal) => {
      started += 1;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          sawAbort = true;
          reject(signal.reason);
        }, { once: true });
        setTimeout(() => parent.abort(new Error('parent-cancelled')), 30);
      });
    }, { signal: parent.signal }),
    /parent-cancelled/,
  );

  assert.equal(sawAbort, true);
  assert.equal(started, 1);

  const already = new AbortController();
  already.abort(new Error('pre-aborted'));
  let ran = false;
  await assert.rejects(
    () => mapBounded([1], 1, async () => { ran = true; }, { signal: already.signal }),
    /pre-aborted/,
  );
  assert.equal(ran, false);
});

test('mapBounded({ settle: true }) collects per-item outcomes without aborting siblings while external abort/timeout still aborts immediately', async () => {
  const { ToolDeniedError } = await import('../src/tools.mjs');
  let siblingSawAborted = false;

  const settled = await mapBounded([1, 2, 3, 4], 2, async (item, _idx, signal) => {
    if (item === 2) throw new ToolDeniedError('mcp.cat.rm', 'denied rm');
    if (item === 3) throw 'raw-failure';
    if (item === 4) {
      await new Promise((r) => setTimeout(r, 25));
      siblingSawAborted = signal.aborted;
    }
    return item * 10;
  }, { settle: true });

  assert.equal(siblingSawAborted, false, 'sibling errors must not abort batch signal in settle mode');
  assert.deepEqual(settled, [
    { ok: true, value: 10 },
    {
      ok: false,
      error: {
        name: 'ToolDeniedError',
        message: 'denied rm',
        code: 'TOOL_DENIED',
        toolName: 'mcp.cat.rm',
      },
    },
    { ok: false, error: { name: 'Error', message: 'raw-failure' } },
    { ok: true, value: 40 },
  ]);
  assert.equal('code' in settled[2].error, false);
  assert.equal('toolName' in settled[2].error, false);

  // Explicit settle: false preserves fail-fast and aborts sibling signal.
  let failFastAborted = false;
  await assert.rejects(
    () => mapBounded(['slow', 'fail'], 2, async (kind, _idx, signal) => {
      if (kind === 'fail') throw new Error('boom-fast');
      return new Promise((_res, rej) => {
        signal.addEventListener('abort', () => {
          failFastAborted = true;
          rej(signal.reason);
        }, { once: true });
      });
    }, { settle: false }),
    /boom-fast/,
  );
  assert.equal(failFastAborted, true);

  // External signal abort still aborts immediately in settle mode (even when fn ignores signal).
  const ac = new AbortController();
  let scheduled = 0;
  setTimeout(() => ac.abort(new Error('external-stop')), 25);
  const startedAt = Date.now();
  await assert.rejects(
    () => mapBounded([1, 2, 3, 4], 1, async () => {
      scheduled += 1;
      await new Promise((r) => setTimeout(r, 500));
      return 'late';
    }, { settle: true, signal: ac.signal }),
    /external-stop/,
  );
  assert.equal(scheduled, 1);
  assert.ok(Date.now() - startedAt < 400, 'external abort must reject promptly');

  // External timeout in executeProgram still aborts mapBounded({ settle: true }).
  const timedOut = await executeProgram({
    mode: 'code',
    source: 'return await mapBounded([1, 2], 1, async (_x, _i, signal) => new Promise((_res, rej) => { signal.addEventListener("abort", () => rej(signal.reason), { once: true }); }), { settle: true });',
    registry: createRegistry(),
    timeoutMs: 80,
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.timedOut, true);

  // Non-boolean settle option fails fast with TypeError.
  await assert.rejects(
    () => mapBounded([1], 1, async (x) => x, { settle: 'true' }),
    /TypeError|boolean/,
  );
});

test('executeProgram timeout aborts mapBounded and terminates execTool children without orphans', { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-timeout-orphan-'));
  const markerA = join(dir, 'orphan-a.txt');
  const markerB = join(dir, 'orphan-b.txt');
  // Keep child delay well above worst-case Windows CreateProcessW spawn stalls
  // (up to ~2s under Bun when spawning two children back-to-back) so child A
  // cannot finish before child B finishes spawning and the 300ms timer fires.
  const childScript = 'setTimeout(() => require("node:fs").writeFileSync(process.argv[1], "survived"), 3500);';

  try {
    const outcome = await executeProgram({
      mode: 'code',
      source: `
        return await mapBounded(args.markers, 2, (marker, _i, signal) =>
          execTool('sleep.child', args.node, ['-e', args.script, marker], { signal })
        );
      `,
      args: { node: process.execPath, script: childScript, markers: [markerA, markerB] },
      registry: createRegistry(),
      outDir: dir,
      timeoutMs: 300,
    });

    assert.equal(outcome.ok, false);
    assert.match(outcome.envelope.error.message, /timed out after 300ms/);

    // Also verify direct execTool without an explicit { signal } is cancelled on timeout.
    const markerDirect = join(dir, 'orphan-direct.txt');
    const directOutcome = await executeProgram({
      mode: 'code',
      source: `return await execTool('sleep.direct', args.node, ['-e', args.script, args.marker]);`,
      args: { node: process.execPath, script: childScript, marker: markerDirect },
      registry: createRegistry(),
      outDir: dir,
      timeoutMs: 300,
    });
    assert.equal(directOutcome.ok, false);
    assert.match(directOutcome.envelope.error.message, /timed out after 300ms/);

    // Wait past the child's 3500ms timer to prove no orphan process survived.
    await new Promise((r) => setTimeout(r, 3800));
    assert.equal(existsSync(markerA), false, 'mapBounded child A should not survive timeout');
    assert.equal(existsSync(markerB), false, 'mapBounded child B should not survive timeout');
    assert.equal(existsSync(markerDirect), false, 'direct execTool child should not survive timeout');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pruneSpillDir enforces maxFiles and ttlMs while preserving keepPath and non-spill files', () => {
  assert.equal(parseSpillMaxFiles(undefined), 50);
  assert.equal(parseSpillMaxFiles('0'), 0);
  assert.equal(parseSpillMaxFiles('10'), 10);
  assert.equal(parseSpillMaxFiles('-1'), 50);
  assert.equal(parseSpillTtlMs(undefined), 7 * 24 * 60 * 60 * 1000);
  assert.equal(parseSpillTtlMs('0'), 0);
  assert.equal(parseSpillTtlMs('1000'), 1000);
  assert.equal(parseSpillTtlMs('bad'), 7 * 24 * 60 * 60 * 1000);

  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-prune-'));
  try {
    const now = Date.now();
    const unrelated = join(dir, 'user-notes.json');
    writeFileSync(unrelated, '{"keep":true}');

    const names = [
      'inline-2026-01-01T00-00-00-000Z-100-aaaaaaaa.json',
      'inline-2026-01-02T00-00-00-000Z-100-bbbbbbbb.json',
      'inline-2026-01-03T00-00-00-000Z-100-cccccccc.json',
      'inline-2026-01-04T00-00-00-000Z-100-dddddddd.json',
    ];
    const paths = names.map((name, i) => {
      const p = join(dir, name);
      writeFileSync(p, `{"idx":${i}}`);
      // Make file 0 expired (10 days old), files 1..3 recent (3, 2, 1 min old).
      const ageMs = i === 0 ? 10 * 24 * 60 * 60 * 1000 : (4 - i) * 60 * 1000;
      const t = new Date(now - ageMs);
      utimesSync(p, t, t);
      return p;
    });

    // Pruning disabled when both limits are 0.
    assert.deepEqual(pruneSpillDir(dir, { maxFiles: 0, ttlMs: 0, now }), { removed: 0 });
    assert.equal(readdirSync(dir).length, 5);

    // Keep at most 2 spill files and drop anything older than 7 days; always keep paths[3].
    const res = pruneSpillDir(dir, { maxFiles: 2, ttlMs: 7 * 24 * 60 * 60 * 1000, minAgeMs: 0, now, keepPath: paths[3] });
    assert.equal(res.removed, 2);
    assert.equal(existsSync(unrelated), true, 'unrelated json must never be pruned');
    assert.equal(existsSync(paths[0]), false, 'expired spill must be pruned');
    assert.equal(existsSync(paths[1]), false, 'spill over maxFiles must be pruned');
    assert.equal(existsSync(paths[2]), true);
    assert.equal(existsSync(paths[3]), true);

    // Even when keepPath is older than newer spills, total retained count must not exceed maxFiles.
    const resOlderKeep = pruneSpillDir(dir, { maxFiles: 1, ttlMs: 0, minAgeMs: 0, now, keepPath: paths[2] });
    assert.equal(resOlderKeep.removed, 1);
    assert.equal(existsSync(paths[2]), true, 'older keepPath must be preserved');
    assert.equal(existsSync(paths[3]), false, 'newer spill pruned so total stays within maxFiles');
    assert.equal(existsSync(unrelated), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function assertStrictYamlFrontmatter(text, label) {
  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  assert.ok(fmMatch, `${label} must start with YAML frontmatter delimited by ---`);
  const lines = fmMatch[1].split(/\r?\n/);
  const keys = new Map();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') continue;
    assert.equal(line.includes('\t'), false, `${label} frontmatter line ${i + 1} must not contain tabs`);
    const kv = line.match(/^([A-Za-z0-9_-]+):(?:\s+(.*))?$/);
    assert.ok(kv, `${label} frontmatter line ${i + 1} must be a simple "key: value" mapping`);
    const [, key, rawVal = ''] = kv;
    const val = rawVal.trim();
    assert.ok(val.length > 0, `${label} frontmatter "${key}" must not be empty`);

    if (val.startsWith('"')) {
      assert.ok(val.length >= 2 && val.endsWith('"'), `${label} frontmatter "${key}" has unterminated double quote`);
      const inner = val.slice(1, -1);
      for (let j = 0; j < inner.length; j++) {
        if (inner[j] === '\\') {
          const next = inner[j + 1];
          assert.ok(
            next !== undefined && /["\\/bfnrt0abveN_LPxuU]/.test(next),
            `${label} frontmatter "${key}" has invalid YAML escape \\${next ?? ''}`,
          );
          j++;
        } else {
          assert.notEqual(inner[j], '"', `${label} frontmatter "${key}" has unescaped double quote`);
        }
      }
    } else if (val.startsWith("'")) {
      assert.ok(val.length >= 2 && val.endsWith("'"), `${label} frontmatter "${key}" has unterminated single quote`);
      const inner = val.slice(1, -1);
      assert.equal(inner.replace(/''/g, '').includes("'"), false, `${label} frontmatter "${key}" has unescaped single quote`);
    } else {
      assert.equal(
        /^[\[\]{}*&!@`%|>'"#]|^[-?:](?:\s|$)/.test(val),
        false,
        `${label} frontmatter "${key}" plain scalar starts with reserved YAML indicator`,
      );
      assert.equal(
        /:\s|:$/.test(val),
        false,
        `${label} frontmatter "${key}" plain scalar contains unquoted ": " (quote the value for strict YAML 1.2 parsers)`,
      );
      assert.equal(
        /\s#/.test(val),
        false,
        `${label} frontmatter "${key}" plain scalar contains unquoted inline comment " #"`,
      );
    }
    assert.equal(keys.has(key), false, `${label} frontmatter has duplicate key "${key}"`);
    keys.set(key, val);
  }

  assert.ok(keys.has('name') && keys.has('description'), `${label} frontmatter must define name and description`);
}

test('all packaged SKILL.md files have valid frontmatter and only reference existing plugin APIs', () => {
  const skillPaths = [
    resolve(HERE, '../SKILL.md'),
    resolve(HERE, '../skills/pig/SKILL.md'),
    resolve(HERE, '../skills/commandcode/SKILL.md'),
    resolve(HERE, '../skills/antigravity/SKILL.md'),
  ];
  const validPlugins = {
    gh: new Set(Object.keys(gh)),
    engram: new Set(Object.keys(engram)),
  };

  for (const file of skillPaths) {
    const buf = readFileSync(file);
    assert.equal(buf.includes(0), false, `${file} must not contain NUL bytes`);
    const text = buf.toString('utf8');
    assert.ok(text.split(/\r?\n/).length > 10, `${file} must be multi-line`);
    assertStrictYamlFrontmatter(text, file);

    for (const match of text.matchAll(/\btools\.(gh|engram)\.([A-Za-z0-9_]+)\b/g)) {
      const [, ns, method] = match;
      assert.ok(
        validPlugins[ns].has(method),
        `${file} references nonexistent plugin method tools.${ns}.${method} (valid: ${[...validPlugins[ns]].join(', ')})`,
      );
    }

    assert.doesNotMatch(
      text,
      /node\s+(?:<repo>|\.\.\.\/[^\s]+)\/src\/run\.mjs/,
      `${file} must instruct users to run mcp-code-mode / npx, not a placeholder repo src/run.mjs path`,
    );
    if (text.includes('.agent/out')) {
      assert.ok(
        text.includes('CODEMODE_OUT_DIR'),
        `${file} mentions .agent/out without explaining CODEMODE_OUT_DIR (default spill dir is in tmpdir)`,
      );
    }
  }

  // Synthetic negative cases to verify the YAML frontmatter guardrail itself
  assert.throws(
    () => assertStrictYamlFrontmatter('---\nname: test\ndescription: Foo. Trigger: bar\n---\n', 'unquoted-colon'),
    /unquoted ": "/,
  );
  assert.throws(
    () => assertStrictYamlFrontmatter('---\nname: test\ndescription: Foo # comment\n---\n', 'inline-comment'),
    /inline comment/,
  );
  assert.throws(
    () => assertStrictYamlFrontmatter('---\n\tname: test\ndescription: Foo\n---\n', 'tab-indent'),
    /tabs/,
  );
  assert.throws(
    () => assertStrictYamlFrontmatter('---\nname: test\ndescription: [a, b]\n---\n', 'indicator'),
    /reserved YAML indicator/,
  );
  assert.throws(
    () => assertStrictYamlFrontmatter('---\nname: test\ndescription: "bad \\C escape"\n---\n', 'bad-escape'),
    /invalid YAML escape/,
  );
  assert.throws(
    () => assertStrictYamlFrontmatter('---\nname: test\ndescription: # comment-only\n---\n', 'leading-hash'),
    /reserved YAML indicator/,
  );
  assert.throws(
    () => assertStrictYamlFrontmatter('---\nname: test\nname: dup\ndescription: ok\n---\n', 'dup-key'),
    /duplicate key/,
  );
  assert.throws(
    () => assertStrictYamlFrontmatter("---\nname: test\ndescription: 'bad ''' quote'\n---\n", 'odd-single-quotes'),
    /unescaped single quote/,
  );
  // CRLF valid quoted frontmatter passes
  assertStrictYamlFrontmatter('---\r\nname: test\r\ndescription: "Valid: with colon # and hash"\r\n---\r\nbody\r\n', 'crlf-valid');
});

test('CLI truncated error envelope stays valid JSON with ok:false, bounded error, spill.path, and exit code 1', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-trunc-err-'));
  const outDir = join(dir, 'out');
  try {
    let failed;
    try {
      await execFileAsync(
        process.execPath,
        [RUNNER, '-e', 'throw new Error("BOOM_" + "E".repeat(1200));'],
        { env: { ...process.env, CODEMODE_OUT_DIR: outDir, CODEMODE_MAX_OUTPUT_CHARS: '700' } },
      );
    } catch (e) {
      failed = e;
    }
    assert.ok(failed, 'expected non-zero exit code');
    assert.equal(failed.code, 1);
    const parsed = JSON.parse(failed.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.truncated, true);
    assert.ok(parsed.error && typeof parsed.error.message === 'string');
    assert.ok(parsed.error.message.startsWith('BOOM_'));
    assert.ok(parsed.error.message.length <= 405);
    assert.ok(typeof parsed.spill?.path === 'string' && existsSync(parsed.spill.path));
    const spilled = JSON.parse(readFileSync(parsed.spill.path, 'utf8'));
    assert.equal(spilled.ok, false);
    assert.ok(spilled.error.message.length > 1200);

    // Tighter limit (400 chars) falls back to the bare error envelope and still stays valid JSON
    let failedTight;
    try {
      await execFileAsync(
        process.execPath,
        [RUNNER, '-e', 'throw new Error("BOOM_" + "E".repeat(1200));'],
        { env: { ...process.env, CODEMODE_OUT_DIR: outDir, CODEMODE_MAX_OUTPUT_CHARS: '400' } },
      );
    } catch (e) {
      failedTight = e;
    }
    assert.ok(failedTight, 'expected non-zero exit code on tight limit');
    assert.equal(failedTight.code, 1);
    const parsedTight = JSON.parse(failedTight.stdout);
    assert.equal(parsedTight.ok, false);
    assert.equal(parsedTight.truncated, true);
    assert.equal(parsedTight.error?.message, 'Error truncated; see spill.path');
    assert.ok(typeof parsedTight.spill?.path === 'string' && existsSync(parsedTight.spill.path));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('manifest strictly validates string type, rejects unknown/prototype params, non-object inputs, and invalid spec.type', async () => {
  const { flat } = createManifestTools({
    tools: {
      'node.argv': {
        description: 'Echo argv',
        cmd: process.execPath,
        args: ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '{{v}}', '{{opt}}'],
        params: {
          v: { type: 'string', required: true },
          opt: { type: 'string' },
        },
        parse: 'json',
      },
    },
  });
  const fn = flat.get('node.argv');

  assert.deepEqual(await fn({ v: 'ok' }), ['ok']);

  await assert.rejects(
    () => fn({ v: { a: 1 } }),
    (err) => err instanceof ToolCallError && /expected string, got object/.test(err.message),
  );
  await assert.rejects(
    () => fn({ v: 123 }),
    (err) => err instanceof ToolCallError && /expected string, got number/.test(err.message),
  );
  await assert.rejects(
    () => fn({ v: 'ok', vv: 'typo' }),
    (err) => err instanceof ToolCallError && /Unknown parameter\(s\) for "node\.argv": vv\. Allowed: v, opt/.test(err.message),
  );
  await assert.rejects(
    () => fn({ v: 'ok', toString: 'proto' }),
    (err) => err instanceof ToolCallError && /Unknown parameter\(s\) for "node\.argv": toString/.test(err.message),
  );
  await assert.rejects(
    () => fn(null),
    (err) => err instanceof ToolCallError && /input must be an object \(got null\)/.test(err.message),
  );
  await assert.rejects(
    () => fn(['ok']),
    (err) => err instanceof ToolCallError && /input must be an object \(got array\)/.test(err.message),
  );

  assert.throws(
    () => createManifestTools({
      tools: {
        'bad.type': {
          cmd: process.execPath,
          args: ['-v'],
          params: { x: { type: 'strng' } },
        },
      },
    }),
    /invalid type "strng"/,
  );
});

test('spill.read() supports paginated object options and rejects invalid arguments with TypeError', () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-spill-type-'));
  try {
    const helper = createSpillHelper(dir);
    writeFileSync(join(dir, 'sample.json'), JSON.stringify({ ok: true, result: { text: '0123456789abcdefghij' } }));

    // Paginated object mode mirrors MCP read_spill({ name, path, offset, maxChars })
    const page1 = helper.read({ name: 'sample.json', offset: 0, maxChars: 12 });
    assert.equal(page1.offset, 0);
    assert.equal(page1.truncated, true);
    assert.equal(page1.text.length, 12);
    assert.equal(page1.nextOffset, 12);

    const page2 = helper.read({ path: join(dir, 'sample.json'), offset: page1.nextOffset, maxChars: 200 });
    assert.equal(page2.truncated, false);
    assert.equal(page2.nextOffset, null);
    assert.deepEqual(JSON.parse(page1.text + page2.text), { ok: true, result: { text: '0123456789abcdefghij' } });

    // Empty options object pages the latest spill
    const latestPage = helper.read({});
    assert.equal(latestPage.offset, 0);
    assert.equal(latestPage.truncated, false);

    // Invalid types (including non-plain objects like Date/RegExp) still throw TypeError
    assert.throws(() => helper.read(null), (err) => err instanceof TypeError);
    assert.throws(() => helper.read(123), (err) => err instanceof TypeError);
    assert.throws(() => helper.read([]), (err) => err instanceof TypeError);
    assert.throws(() => helper.read(new Date()), (err) => err instanceof TypeError);
    assert.throws(() => helper.read(/abc/), (err) => err instanceof TypeError);
    assert.throws(() => helper.read(''), (err) => err instanceof TypeError && /non-empty string/.test(err.message));
    assert.throws(() => helper.read('   '), (err) => err instanceof TypeError && /non-empty string/.test(err.message));
    assert.throws(() => helper.read({ name: '' }), (err) => err instanceof TypeError && /non-empty string/.test(err.message));
    assert.throws(() => helper.read({ path: '   ' }), (err) => err instanceof TypeError && /non-empty string/.test(err.message));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI E2E harness invariant: stdout is always valid JSON and exit codes follow contract', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-cli-contract-'));
  const env = { ...process.env, CODEMODE_OUT_DIR: join(dir, 'out') };
  const runCli = (cliArgs) => new Promise((resolveRun) => {
    const child = spawn(process.execPath, [RUNNER, ...cliArgs], { env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('close', (code) => resolveRun({ code, stdout, stderr }));
  });

  try {
    // 1. console.info/debug/dir/trace/table/assert + process.stdout.write must not corrupt JSON stdout
    const noisy = await runCli([
      '-e',
      "console.info('INFO-LINE'); console.debug('DEBUG-LINE'); console.dir({ a: 1 }); console.trace('TRACE-STDERR'); console.table([{ k: 1 }]); console.assert(false, 'ASSERT-FAIL'); process.stdout.write('RAW-STDOUT'); return 42;",
    ]);
    assert.equal(noisy.code, EXIT_CODES.OK);
    const noisyEnv = JSON.parse(noisy.stdout);
    assert.equal(noisyEnv.ok, true);
    assert.equal(noisyEnv.result, 42);
    assert.ok(noisyEnv.logs.includes('INFO-LINE'));
    assert.ok(noisyEnv.logs.includes('DEBUG-LINE'));
    assert.ok(noisyEnv.logs.some((l) => l.includes('a: 1')));
    assert.ok(noisyEnv.logs.includes('RAW-STDOUT'));

    // 2. process.exit(0), process.exit(42), process.exit('1'), and non-coercible Symbol() are blocked -> exit code 3 + ok:false JSON envelope
    for (const [expr, expected] of [['0', 0], ['42', 42], ["'1'", 1], ['Symbol()', 0]]) {
      const blocked = await runCli(['-e', `process.exit(${expr}); return 99;`]);
      assert.equal(blocked.code, EXIT_CODES.EXIT_BLOCKED);
      const blockedEnv = JSON.parse(blocked.stdout);
      assert.equal(blockedEnv.ok, false);
      assert.equal(blockedEnv.error.kind, 'process-exit');
      assert.equal(blockedEnv.error.exitCode, expected);
    }

    // 3. --timeout-ms is enforced in CLI -> exit code 124 + ok:false + timedOut:true
    const timed = await runCli(['--timeout-ms', '120', '-e', 'await new Promise(() => {}); return 1;']);
    assert.equal(timed.code, EXIT_CODES.TIMEOUT);
    const timedEnv = JSON.parse(timed.stdout);
    assert.equal(timedEnv.ok, false);
    assert.equal(timedEnv.timedOut, true);
    assert.equal(timedEnv.error.kind, 'timeout');
    assert.match(timedEnv.error.message, /timed out after 120ms/);

    // 4. Late timers (including late process.exit(0), Symbol(), and null-proto objects) and floating promises must not corrupt stdout or exit early
    const late = await runCli([
      '-e',
      "setTimeout(() => { console.log('LATE-LOG'); process.stdout.write('LATE-RAW'); process.exit(0); process.exit(Symbol('late')); process.exit(Object.create(null)); }, 0); Promise.resolve().then(() => { console.info('LATE-MICRO'); process.exit(Symbol('micro')); }); return 4;",
    ]);
    assert.equal(late.code, EXIT_CODES.OK);
    const lateEnv = JSON.parse(late.stdout);
    assert.equal(lateEnv.ok, true);
    assert.equal(lateEnv.result, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('executeProgram isolates concurrent calls without cross-talking console or stdout logs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-concurrent-exec-'));
  try {
    const outDir = join(dir, 'out');
    const [a, b] = await Promise.all([
      executeProgram({
        mode: 'code',
        source: `
          console.log('a-1');
          process.stdout.write('a-raw');
          await new Promise((r) => setTimeout(r, 30));
          console.info('a-2');
          return 'A';
        `,
        outDir,
        label: 'run-a',
        version: VERSION,
        isolateProcess: true,
      }),
      executeProgram({
        mode: 'code',
        source: `
          console.log('b-1');
          await new Promise((r) => setTimeout(r, 10));
          process.stdout.write('b-raw');
          console.debug('b-2');
          return 'B';
        `,
        outDir,
        label: 'run-b',
        version: VERSION,
        isolateProcess: true,
      }),
    ]);

    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(a.envelope.result, 'A');
    assert.equal(b.envelope.result, 'B');
    assert.deepEqual(a.logs, ['a-1', 'a-raw', 'a-2']);
    assert.deepEqual(b.logs, ['b-1', 'b-raw', 'b-2']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('escaped global hook references remain callable after executeProgram releases hooks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-escaped-hooks-'));
  const origDir = console.dir;
  const origStdoutWrite = process.stdout.write;
  const origProcessExit = process.exit;
  const calls = { dir: [], stdout: [], exit: [] };
  let captured = null;

  console.dir = (obj) => { calls.dir.push(obj); };
  process.stdout.write = (chunk, encoding, cb) => {
    if (chunk === 'post-run-escaped') {
      calls.stdout.push(chunk);
      if (typeof encoding === 'function') encoding();
      else if (typeof cb === 'function') cb();
      return true;
    }
    return origStdoutWrite.call(process.stdout, chunk, encoding, cb);
  };
  process.exit = (code) => { calls.exit.push(code); };

  try {
    const outcome = await executeProgram({
      mode: 'code',
      source: `
        args.capture({
          dir: console.dir,
          write: process.stdout.write,
          exit: process.exit,
        });
        return 'ok';
      `,
      args: { capture: (refs) => { captured = refs; } },
      outDir: join(dir, 'out'),
      label: 'escaped-hooks',
      version: VERSION,
      isolateProcess: true,
    });
    assert.equal(outcome.ok, true);
    assert.ok(captured, 'expected captured hook references');

    // Hooks have been released (saved* module refs are now null); calling escaped refs must delegate cleanly.
    captured.dir({ x: 1 });
    captured.write('post-run-escaped');
    captured.exit(7);

    assert.deepEqual(calls.dir, [{ x: 1 }]);
    assert.deepEqual(calls.stdout, ['post-run-escaped']);
    assert.deepEqual(calls.exit, [7]);
  } finally {
    console.dir = origDir;
    process.stdout.write = origStdoutWrite;
    process.exit = origProcessExit;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --validate / --dry-run checks syntax without executing code or side effects', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-validate-'));
  const marker = join(dir, 'should-not-exist.txt');
  const validFile = join(dir, 'valid.mjs');
  const invalidFile = join(dir, 'invalid.mjs');
  writeFileSync(
    validFile,
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\nexport async function run() { return 1; }\n`,
  );
  writeFileSync(invalidFile, 'export async function run( { return 1; }\n');

  try {
    // Valid inline snippet with side effect that must NOT execute
    const okInline = await execFileAsync(process.execPath, [
      RUNNER,
      '--validate',
      '-e',
      `const fs = await import('node:fs'); fs.writeFileSync(${JSON.stringify(marker)}, 'ran'); return 1;`,
    ]);
    const okInlineJson = JSON.parse(okInline.stdout);
    assert.equal(okInlineJson.ok, true);
    assert.equal(okInlineJson.valid, true);
    assert.equal(okInlineJson.syntax, 'body');
    assert.equal(existsSync(marker), false);

    // Invalid inline syntax -> exit 1 + valid:false
    await assert.rejects(
      () => execFileAsync(process.execPath, [RUNNER, '--dry-run', '-e', 'return (']),
      (err) => {
        assert.equal(err.code, EXIT_CODES.PROGRAM_ERROR);
        const parsed = JSON.parse(err.stdout);
        assert.equal(parsed.ok, false);
        assert.equal(parsed.valid, false);
        assert.equal(parsed.error.kind, 'syntax');
        return true;
      },
    );

    // Valid ESM file -> exit 0, top-level side effect must NOT execute
    const okFile = await execFileAsync(process.execPath, [RUNNER, '--validate', validFile]);
    const okFileJson = JSON.parse(okFile.stdout);
    assert.equal(okFileJson.ok, true);
    assert.equal(okFileJson.valid, true);
    assert.equal(okFileJson.syntax, 'module');
    assert.equal(existsSync(marker), false);

    // Invalid ESM file -> exit 1
    await assert.rejects(
      () => execFileAsync(process.execPath, [RUNNER, '--validate', invalidFile]),
      (err) => {
        assert.equal(err.code, EXIT_CODES.PROGRAM_ERROR);
        const parsed = JSON.parse(err.stdout);
        assert.equal(parsed.ok, false);
        assert.equal(parsed.valid, false);
        assert.equal(parsed.error.kind, 'syntax');
        return true;
      },
    );

    // Valid inline ESM snippet -> exit 0, syntax:'module', side effects NOT executed
    const okInlineEsm = await execFileAsync(process.execPath, [
      RUNNER,
      '--validate',
      '-e',
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran'); export async function run() { return 1; }`,
    ]);
    const okInlineEsmJson = JSON.parse(okInlineEsm.stdout);
    assert.equal(okInlineEsmJson.ok, true);
    assert.equal(okInlineEsmJson.valid, true);
    assert.equal(okInlineEsmJson.syntax, 'module');
    assert.equal(existsSync(marker), false);

    // Invalid inline ESM snippet -> exit 1
    await assert.rejects(
      () => execFileAsync(process.execPath, [RUNNER, '--validate', '-e', 'export async function run( { return 1; }']),
      (err) => {
        assert.equal(err.code, EXIT_CODES.PROGRAM_ERROR);
        const parsed = JSON.parse(err.stdout);
        assert.equal(parsed.ok, false);
        assert.equal(parsed.valid, false);
        assert.equal(parsed.error.kind, 'syntax');
        return true;
      },
    );

    // Valid & empty --validate --stdin
    const runStdin = (input) => new Promise((resolveRun) => {
      const child = spawn(process.execPath, [RUNNER, '--validate', '--stdin'], { windowsHide: true });
      let stdout = '';
      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.on('close', (code) => resolveRun({ code, stdout }));
      child.stdin.end(input);
    });
    const okStdin = await runStdin('return 123;');
    assert.equal(okStdin.code, EXIT_CODES.OK);
    assert.equal(JSON.parse(okStdin.stdout).valid, true);
    const emptyStdin = await runStdin('   ');
    assert.equal(emptyStdin.code, EXIT_CODES.PROGRAM_ERROR);
    assert.equal(JSON.parse(emptyStdin.stdout).valid, false);

    // --validate with invalid jsonArgs -> exit 2
    await assert.rejects(
      () => execFileAsync(process.execPath, [RUNNER, '--validate', '-e', 'return 1', '{not json']),
      (err) => err.code === EXIT_CODES.USAGE_ERROR,
    );

    // --validate combined with --serve-mcp or --list-tools -> exit 2 with specific message
    await assert.rejects(
      () => execFileAsync(process.execPath, [RUNNER, '--validate', '--serve-mcp']),
      (err) => err.code === EXIT_CODES.USAGE_ERROR && /cannot be combined with --serve-mcp/.test(err.stderr),
    );
    await assert.rejects(
      () => execFileAsync(process.execPath, [RUNNER, '--validate', '--list-tools']),
      (err) => err.code === EXIT_CODES.USAGE_ERROR && /cannot be combined with --list-tools/.test(err.stderr),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --allow-tools enforces allowlist across --list-tools, tools.*, tools.call, tools.mcp.*.call, tools.describe, listTools, and callTool', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-cli-allow-'));
  const mockPath = resolve('test/fixtures/mock-mcp-server.mjs');
  const mockSpec = `mock="${process.execPath}" "${mockPath}"`;
  const env = { ...process.env, CODEMODE_OUT_DIR: join(dir, 'out') };
  const runCli = (cliArgs) => new Promise((resolveRun) => {
    const child = spawn(process.execPath, [RUNNER, ...cliArgs], { env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('close', (code) => resolveRun({ code, stdout, stderr }));
  });

  try {
    // 1. --list-tools filters by --allow-tools and returns deterministic binary-sorted order
    const listed = await runCli(['--mcp', mockSpec, '--plugins', 'gh', '--allow-tools', 'mcp.mock.echo_item,gh.prStatus', '--list-tools']);
    assert.equal(listed.code, EXIT_CODES.OK);
    const listedNames = JSON.parse(listed.stdout).tools.map((t) => t.name);
    assert.deepEqual(listedNames, ['gh.prStatus', 'mcp.mock.echo_item']);

    // 2. Allowed tool works via namespace, tools.call, tools.mcp.mock.call, and callTool; listTools and tools.describe are filtered
    const allowed = await runCli([
      '--mcp', mockSpec,
      '--plugins', 'gh',
      '--allow-tools', 'mcp.mock.echo_item,gh.prStatus',
      '-e',
      `
        const a = await tools.mcp.mock.echo_item({ id: 1, tag: 'ns' });
        const b = await tools.call('mcp.mock.echo_item', { id: 2, tag: 'root-call' });
        const c = await tools.mcp.mock.call('echo_item', { id: 3, tag: 'alias-call' });
        const d = await callTool('mcp.mock.echo_item', { id: 4, tag: 'scope-call' });
        const discovered = (await listTools()).map((t) => t.name);
        const described = tools.describe().map((t) => t.name);
        return { a, b, c, d, discovered, described };
      `,
    ]);
    assert.equal(allowed.code, EXIT_CODES.OK);
    const allowedEnv = JSON.parse(allowed.stdout);
    assert.equal(allowedEnv.ok, true);
    assert.equal(allowedEnv.result.a.echoed, 1);
    assert.equal(allowedEnv.result.b.echoed, 2);
    assert.equal(allowedEnv.result.c.echoed, 3);
    assert.equal(allowedEnv.result.d.echoed, 4);
    assert.deepEqual(allowedEnv.result.discovered, ['gh.prStatus', 'mcp.mock.echo_item']);
    assert.deepEqual(allowedEnv.result.described, ['gh.prStatus']);

    // 3. Denied tool fails across namespace, tools.call, tools.mcp.mock.call, and callTool
    for (const expr of [
      'return await tools.mcp.mock.slow_op({ ms: 1 });',
      'return await tools.call("mcp.mock.slow_op", { ms: 1 });',
      'return await tools.mcp.mock.call("slow_op", { ms: 1 });',
      'return await callTool("mcp.mock.slow_op", { ms: 1 });',
    ]) {
      const denied = await runCli(['--mcp', mockSpec, '--allow-tools', 'mcp.mock.echo_item', '-e', expr]);
      assert.equal(denied.code, EXIT_CODES.PROGRAM_ERROR);
      const envJson = JSON.parse(denied.stdout);
      assert.equal(envJson.ok, false);
      assert.equal(envJson.error.kind, 'tool-call');
      assert.match(envJson.error.message, /not allowed by --allow-tools/);
    }

    // 4. Explicit empty --allow-tools "" denies everything in CLI mode
    const emptyDeny = await runCli(['--mcp', mockSpec, '--allow-tools', '', '-e', 'return await tools.mcp.mock.echo_item({ id: 1 });']);
    assert.equal(emptyDeny.code, EXIT_CODES.PROGRAM_ERROR);
    const emptyJson = JSON.parse(emptyDeny.stdout);
    assert.equal(emptyJson.ok, false);
    assert.match(emptyJson.error.message, /not allowed by --allow-tools/);

    // 5. CLI --timeout-ms propagates AbortSignal into callTool()
    const timedCall = await runCli([
      '--mcp', mockSpec,
      '--timeout-ms', '200',
      '-e', 'return await callTool("mcp.mock.slow_op", { ms: 5000 });',
    ]);
    assert.equal(timedCall.code, EXIT_CODES.TIMEOUT);
    const timedJson = JSON.parse(timedCall.stdout);
    assert.equal(timedJson.ok, false);
    assert.equal(timedJson.timedOut, true);

    // 6. CLI --list-tools honors CODEMODE_CATALOG_TIMEOUT_MS against a hanging upstream
    const hungSpec = `hung="${process.execPath}" -e "setInterval(() => {}, 10000)"`;
    const started = Date.now();
    const hungListed = await new Promise((resolveRun) => {
      const child = spawn(
        process.execPath,
        [RUNNER, '--mcp', hungSpec, '--list-tools'],
        { env: { ...env, CODEMODE_CATALOG_TIMEOUT_MS: '300' }, windowsHide: true },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      child.on('close', (code) => resolveRun({ code, stdout, stderr }));
    });
    const elapsed = Date.now() - started;
    assert.equal(hungListed.code, EXIT_CODES.PROGRAM_ERROR);
    const hungPayload = JSON.parse(hungListed.stdout);
    assert.deepEqual(hungPayload.tools, []);
    assert.deepEqual(hungPayload.unavailable, ['hung']);
    assert.ok(elapsed < 5000, `expected --list-tools to time out near 300ms, took ${elapsed}ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spill.grep searches a spilled payload by regex without re-running the program', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-spill-grep-'));
  const runCli = async (cliArgs, extraEnv = {}) => {
    try {
      const r = await execFileAsync(process.execPath, [RUNNER, ...cliArgs], { env: { ...process.env, ...extraEnv } });
      return r;
    } catch (e) {
      return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', code: e.code };
    }
  };
  try {
    const rows = Array.from({ length: 2500 }, (_, i) => `row-${i} ${i % 400 === 0 ? 'NEEDLE_HERE' : 'noise'}`);
    const program = join(dir, 'gen.mjs');
    writeFileSync(program, `export default async function run() {\n  return { text: ${JSON.stringify(rows.join('\n'))} };\n}\n`);
    const first = await runCli([program, '--always-spill'], { CODEMODE_OUT_DIR: dir, CODEMODE_MAX_OUTPUT_CHARS: '500' });
    const envelope = JSON.parse(first.stdout);
    assert.equal(envelope.ok, true);
    assert.ok(envelope.spill?.path, 'expected a spill path');
    const spillName = basename(envelope.spill.path);

    // Same spill, searched: matches carry absolute offsets usable with spill.read.
    const grep = await runCli(
      ['-e', `const g = spill.grep({ name: ${JSON.stringify(spillName)}, pattern: "NEEDLE_HERE", maxMatches: 2, contextChars: 8 }); return g;`, '--always-spill'],
      { CODEMODE_OUT_DIR: dir },
    );
    const found = JSON.parse(grep.stdout).result;
    assert.equal(found.returned, 2);
    assert.equal(found.truncated, true);
    assert.equal(found.windowed, false);
    assert.ok(found.matches.every((m) => m.match === 'NEEDLE_HERE'));
    assert.match(found.matches[0].before, /row-0 $/);

    const page = await runCli(
      ['-e', `const r = spill.read({ name: ${JSON.stringify(spillName)}, offset: ${found.matches[0].offset}, maxChars: 11 }); return r.text;`, '--always-spill'],
      { CODEMODE_OUT_DIR: dir },
    );
    assert.equal(JSON.parse(page.stdout).result, 'NEEDLE_HERE');

    // Bad regex and bad flags fail loudly instead of silently matching nothing.
    const badRe = await runCli(['-e', 'return spill.grep({ pattern: "(" });'], { CODEMODE_OUT_DIR: dir });
    assert.equal(JSON.parse(badRe.stdout).ok, false);
    assert.match(JSON.parse(badRe.stdout).error.message, /not a valid regular expression/);

    const badFlags = await runCli(['-e', 'return spill.grep({ pattern: "x", flags: "zz" });'], { CODEMODE_OUT_DIR: dir });
    assert.equal(JSON.parse(badFlags.stdout).ok, false);
    assert.match(JSON.parse(badFlags.stdout).error.message, /subset of "imsu"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spill.grep finds a match straddling internal read windows and survives UTF-8 chunk borders', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-spill-grep2-'));
  const runCli = async (cliArgs, extraEnv = {}) => {
    try {
      const r = await execFileAsync(process.execPath, [RUNNER, ...cliArgs], { env: { ...process.env, ...extraEnv } });
      return r;
    } catch (e) {
      return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', code: e.code };
    }
  };
  try {
    // A long multi-byte prefix puts NEEDLE far from the start, across chunk borders.
    const big = `ñ${'é'.repeat(200000)}NEEDLE${'ü'.repeat(5)}`;
    const program = join(dir, 'gen.mjs');
    writeFileSync(program, `export default async function run() {\n  return { text: ${JSON.stringify(big)} };\n}\n`);
    const first = await runCli([program, '--always-spill'], { CODEMODE_OUT_DIR: dir, CODEMODE_MAX_OUTPUT_CHARS: '500' });
    assert.equal(JSON.parse(first.stdout).ok, true);
    const spillName = basename(JSON.parse(first.stdout).spill.path);

    const grep = await runCli(
      ['-e', `return spill.grep({ name: ${JSON.stringify(spillName)}, pattern: "NEEDLE", contextChars: 6 });`],
      { CODEMODE_OUT_DIR: dir },
    );
    const found = JSON.parse(grep.stdout).result;
    assert.equal(found.returned, 1);
    assert.equal(found.matches[0].match, 'NEEDLE');
    assert.match(found.matches[0].before, /é{6}$/);
    assert.match(found.matches[0].after, /^ü{5}/);
    // The offset is in characters, so slicing by it lands exactly on the match.
    const page = await runCli(
      ['-e', `return spill.read({ name: ${JSON.stringify(spillName)}, offset: ${found.matches[0].offset}, maxChars: 6 }).text;`, '--always-spill'],
      { CODEMODE_OUT_DIR: dir },
    );
    assert.equal(JSON.parse(page.stdout).result, 'NEEDLE');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spill.grep streaming path: match straddling a chunk border, full context, and no leaked fd', async () => {
  const { grepSpill } = await import(pathToFileURL(resolve('src/executor.mjs')).href);
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-spill-grep-stream-'));
  try {
    const CHUNK = 64 * 1024;
    const header = '{"ok":true,"result":"';
    const pad = CHUNK - header.length - 5; // NEEDLE starts 5 bytes before the chunk border
    const head = `😀${'a'.repeat(pad - 4)}`;
    const text = `${header}${head}NEEDLE${'ü'.repeat(30)}${'z'.repeat(200000)}"}`;
    const name = 'inline-2026-01-01T00-00-00-000Z-1234-abcdef01.json';
    const file = join(dir, name);
    writeFileSync(file, text);
    const expectedOffset = text.indexOf('NEEDLE');
    assert.ok(Buffer.byteLength(text.slice(0, expectedOffset), 'utf8') < CHUNK, 'the match must start inside the first chunk');
    assert.ok(Buffer.byteLength(text.slice(0, expectedOffset + 6), 'utf8') > CHUNK, 'and spill into the second one');

    const found = grepSpill(dir, {
      path: file,
      pattern: 'NEEDLE',
      contextChars: 40,
      inMemoryLimitBytes: 1,
      windowKeepChars: 8192,
    });
    assert.equal(found.windowed, true, 'the streaming path must actually run');
    assert.equal(found.returned, 1);
    const m = found.matches[0];
    assert.equal(m.match, 'NEEDLE');
    assert.equal(m.offset, expectedOffset, 'offset counts UTF-16 code units');
    assert.equal(text.slice(m.offset, m.offset + 6), 'NEEDLE');
    assert.equal(m.before.length, 40, 'the whole before-context survives the window');
    assert.equal(m.after.length, 40, 'the whole after-context survives the window');
    assert.equal(m.before, 'a'.repeat(40));
    assert.ok(m.after.startsWith('ü'), 'after-context starts right after the match');
    assert.ok(!`${m.before}${m.after}`.includes('\uFFFD'), 'no broken surrogate pair in the contexts');

    // A still-open handle would block deletion on Windows (EBUSY), so this catches the fd leak.
    unlinkSync(file);
    assert.equal(existsSync(file), false, 'the spill file is not held open after grepping it');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Ronda 2 de gate: el bucle streaming de grepSpill -------------------------
// El gate demostró que `scanned` solo avanzaba dentro del while de matches, así que
// sin matches la ventana no se recortaba nunca (OOM) y el regex re-escaneaba desde 0
// en cada chunk (O(N^2)). Estos tests instrumentan el tamaño máximo de la ventana y
// exigen matches completos que cruzan `scanLimit`.
const GREP_CHUNK_CHARS = 64 * 1024;

function assertWindowBounded(stats, windowKeepChars, label) {
  assert.ok(stats, 'the streaming path must report stats');
  assert.ok(stats.chunks > 1, `${label}: the file must span several chunks, saw ${stats.chunks}`);
  const ceiling = windowKeepChars + GREP_CHUNK_CHARS * 2;
  assert.ok(
    stats.windowPeakChars <= ceiling,
    `${label}: the carried window must stay bounded (peak ${stats.windowPeakChars} > ${ceiling}); ` +
    'an unbounded window is the OOM/O(N^2) regression',
  );
}

test('spill.grep streaming: a late match after a long matchless prefix keeps the window bounded', async () => {
  const { grepSpill } = await import(pathToFileURL(resolve('src/executor.mjs')).href);
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-grep-late-'));
  try {
    // ~600 KB with zero matches before the only hit: with the bug, `scanned` froze at 0,
    // `dropTo` never advanced and the whole file piled up in `window`.
    const prefix = 'a'.repeat(600 * 1024);
    const text = `${prefix}NEEDLE${'z'.repeat(1000)}`;
    const file = join(dir, 'late.json');
    writeFileSync(file, text);
    const stats = {};
    const found = grepSpill(dir, {
      path: file,
      pattern: 'NEEDLE',
      contextChars: 20,
      inMemoryLimitBytes: 1,
      windowKeepChars: 8192,
      stats,
    });
    assert.equal(found.windowed, true, 'the streaming path must actually run');
    assert.equal(found.returned, 1, 'the late match is still found');
    assert.equal(found.matches[0].offset, text.indexOf('NEEDLE'));
    assert.equal(found.matches[0].before.length, 20, 'the before-context is complete');
    assertWindowBounded(stats, 8192, 'late match');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spill.grep streaming: a match deferred by its trailing context does not retain an extra chunk', async () => {
  const { grepSpill } = await import(pathToFileURL(resolve('src/executor.mjs')).href);
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-grep-ctx-'));
  try {
    const windowKeepChars = 8192;
    const context = 20;
    // The first and only match is 8185 chars long: too long to be decided before the window ends
    // (`absStart + 8185 + context > end`), short enough to be known before the hold-back margin
    // (`< windowKeepChars`). That is exactly the deferral branch. While `scanned` stayed frozen at 0
    // there, `dropTo` could not move either, so the whole first chunk was carried into the next one.
    const offset = 57336; // inside (end - 8185 - context, end - 8192) for end = 64 KiB
    const text = `${'b'.repeat(offset)}${'a'.repeat(8185)}${'b'.repeat(100_000)}`;
    const file = join(dir, 'deferred.txt');
    writeFileSync(file, text);
    const stats = {};
    const found = grepSpill(dir, {
      path: file,
      pattern: 'a{8185}',
      contextChars: context,
      inMemoryLimitBytes: 1,
      windowKeepChars,
      stats,
    });
    assert.equal(found.windowed, true, 'the streaming path must actually run');
    assert.equal(found.returned, 1, 'the deferred match is reported once its context is readable');
    assert.equal(found.matches[0].offset, offset);
    assert.equal(found.matches[0].before.length, context, 'the before-context survives the deferral');
    assert.equal(found.matches[0].after.length, context, 'the after-context survives the deferral');
    // Tighter than `assertWindowBounded`: a deferral may keep `context` chars before the match, never
    // a whole extra chunk. With `scanned` frozen the peak reached two full chunks (131072).
    const ceiling = windowKeepChars + GREP_CHUNK_CHARS + context * 2;
    assert.ok(
      stats.windowPeakChars <= ceiling,
      `a deferred match must not retain an extra chunk (peak ${stats.windowPeakChars} > ${ceiling})`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spill.grep streaming: a quantifier that starts exactly at scanLimit is not cut short', async () => {
  const { grepSpill } = await import(pathToFileURL(resolve('src/executor.mjs')).href);
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-grep-scanlimit-'));
  try {
    const windowKeepChars = 8192;
    const context = 20;
    const margin = Math.max(context + 1, windowKeepChars);
    const scanLimit = GREP_CHUNK_CHARS - margin; // first chunk is exactly GREP_CHUNK_CHARS of ASCII
    // `NEEDLE\d+` begins right at scanLimit, so a `hay = window.slice(0, scanLimit)` view
    // sees an artificial end-of-string and matches only `NEEDLE` (or nothing at all).
    const text = `${'a'.repeat(scanLimit)}NEEDLE12345${'b'.repeat(200)}`;
    const file = join(dir, 'quantifier.json');
    writeFileSync(file, text);
    const stats = {};
    const found = grepSpill(dir, {
      path: file,
      pattern: 'NEEDLE\\d+',
      contextChars: context,
      inMemoryLimitBytes: 1,
      windowKeepChars,
      stats,
    });
    assert.equal(found.windowed, true);
    assert.equal(found.returned, 1);
    assert.equal(found.matches[0].match, 'NEEDLE12345', 'the quantifier must not be cut at scanLimit');
    assert.equal(found.matches[0].offset, scanLimit);
    assertWindowBounded(stats, windowKeepChars, 'quantifier at scanLimit');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spill.grep streaming: a literal split exactly at scanLimit is still matched', async () => {
  const { grepSpill } = await import(pathToFileURL(resolve('src/executor.mjs')).href);
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-grep-split-'));
  try {
    const windowKeepChars = 8192;
    const context = 20;
    const margin = Math.max(context + 1, windowKeepChars);
    const scanLimit = GREP_CHUNK_CHARS - margin;
    // "NEE" ends exactly at scanLimit and "DLE" starts there: once `scanned` advances to
    // `windowStart + scanLimit`, the first half must not be skipped for good.
    const text = `${'a'.repeat(scanLimit - 3)}NEEDLE${'b'.repeat(400)}`;
    const file = join(dir, 'split.json');
    writeFileSync(file, text);
    const stats = {};
    const found = grepSpill(dir, {
      path: file,
      pattern: 'NEEDLE',
      contextChars: context,
      inMemoryLimitBytes: 1,
      windowKeepChars,
      stats,
    });
    assert.equal(found.windowed, true);
    assert.equal(found.returned, 1, 'a literal straddling scanLimit must not be lost');
    assert.equal(found.matches[0].offset, scanLimit - 3);
    assert.equal(found.matches[0].match, 'NEEDLE');
    assertWindowBounded(stats, windowKeepChars, 'literal split at scanLimit');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spill.grep streaming: trimming the window never leaves a lone surrogate in the contexts', async () => {
  const { grepSpill } = await import(pathToFileURL(resolve('src/executor.mjs')).href);
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-grep-surrogate-'));
  try {
    // Emojis (2 code units each) everywhere, so any odd-character cut lands mid-pair.
    const body = '😀'.repeat(200 * 1024);
    const text = `${body}NEEDLE${body}`;
    const file = join(dir, 'emoji.json');
    writeFileSync(file, text);
    const found = grepSpill(dir, {
      path: file,
      pattern: 'NEEDLE',
      contextChars: 40,
      inMemoryLimitBytes: 1,
      windowKeepChars: 8191, // odd on purpose: an unguarded cut would split a surrogate pair
    });
    assert.equal(found.windowed, true);
    assert.equal(found.returned, 1);
    const m = found.matches[0];
    const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    assert.equal(LONE.test(m.before), false, 'before-context must not start with a low surrogate');
    assert.equal(LONE.test(m.after), false, 'after-context must not end with a high surrogate');
    assert.equal(m.offset, text.indexOf('NEEDLE'), 'the offset stays exact');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spill.grep: invalid regex/empty pattern does not attach spill.read hint, and implicit grep hint names spill.grep', async () => {
  const { createSpillHelper } = await import('../src/executor.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'cm-grep-hint-'));
  try {
    const spill = createSpillHelper(dir);
    await executeProgram({
      mode: 'code',
      source: 'return "hello NEEDLE_ONE world";',
      outDir: dir,
      alwaysSpill: true,
      spill,
    });

    const badRegex = await executeProgram({
      mode: 'code',
      source: 'return spill.grep({ pattern: "[unclosed" });',
      outDir: dir,
      spill,
    });
    assert.equal(badRegex.envelope.ok, false);
    assert.equal(badRegex.envelope.error.name, 'TypeError');
    assert.equal(badRegex.envelope.error.hint, undefined);

    const emptyPat = await executeProgram({
      mode: 'code',
      source: 'return spill.grep({ pattern: "" });',
      outDir: dir,
      spill,
    });
    assert.equal(emptyPat.envelope.ok, false);
    assert.equal(emptyPat.envelope.error.name, 'TypeError');
    assert.equal(emptyPat.envelope.error.hint, undefined);

    const afterImplicitGrep = await executeProgram({
      mode: 'code',
      source: 'spill.grep({ pattern: "NEEDLE_ONE" }); throw new Error("boom");',
      outDir: dir,
      spill,
    });
    assert.equal(afterImplicitGrep.envelope.ok, false);
    assert.match(afterImplicitGrep.envelope.error.hint ?? '', /spill\.grep\(\)/);
    assert.doesNotMatch(afterImplicitGrep.envelope.error.hint ?? '', /spill\.read\(\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
