import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { execTool, quoteCmdArg, resolveWindowsBatchTarget } from '../src/core.mjs';
import { runProgram } from '../src/lib.mjs';
import { makeReadOnlyToolMatcher } from '../src/policy.mjs';
import { searchTools, sortToolsForFilter } from '../src/tool-search.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RUN_MJS = join(ROOT, 'src', 'run.mjs');
// The runtime executing this suite: `node` on Node.js, `bun` on Bun.
const EXEC_NAME = basename(process.execPath).replace(/\.(?:exe|cmd|bat)$/i, '');
const IS_BUN = typeof process.versions?.bun === 'string';

function runCli(args, { cwd = ROOT } = {}) {
  try {
    const stdout = execFileSync(process.execPath, [RUN_MJS, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { exitCode: 0, stdout, json: JSON.parse(stdout) };
  } catch (err) {
    const stdout = String(err.stdout ?? '');
    let json = null;
    try { json = JSON.parse(stdout); } catch {}
    return {
      exitCode: err.status ?? 1,
      stdout,
      stderr: String(err.stderr ?? ''),
      json,
    };
  }
}

test('Muse #3: spill.save redacts secrets in label before naming or writing the artifact', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-r4-spill-'));
  try {
    const secretA = 'tvly-FAKE123456789012345678901234';
    const secretB = 'password=FAKE_SUPER_SECRET_999';
    const { envelope } = await runProgram({
      code: `
        const a = spill.save('plain-body', args.secretA);
        const b = spill.save('plain-body', args.secretB);
        return { a, b };
      `,
      args: { secretA, secretB },
      config: { outDir: dir },
    });
    assert.equal(envelope.ok, true);
    for (const [entry, secret] of [[envelope.result.a, secretA], [envelope.result.b, 'FAKE_SUPER_SECRET_999']]) {
      assert.ok(!entry.label.includes(secret), `label leaked secret: ${entry.label}`);
      assert.ok(!entry.name.includes(secret), `filename leaked secret: ${entry.name}`);
      assert.ok(!entry.path.includes(secret), `path leaked secret: ${entry.path}`);
      assert.ok(entry.redactions >= 1, `expected redactions >= 1, got ${entry.redactions}`);
      const raw = readFileSync(entry.path, 'utf8');
      assert.ok(!raw.includes(secret), 'disk artifact leaked secret');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Muse #1: skills and README do not promise literal lossless spill', () => {
  const files = [
    'src/skills-source.mjs',
    'SKILL.md',
    'skills/antigravity/SKILL.md',
    'skills/commandcode/SKILL.md',
    'README.md',
  ];
  for (const rel of files) {
    const text = readFileSync(join(ROOT, rel), 'utf8');
    assert.ok(!/\blossless(?:ly)?\b/i.test(text), `${rel} still promises literal "lossless" spill`);
  }
});

test('Ronda 4D: searchTools and sortToolsForFilter put exact name matches first', () => {
  const small = [
    { name: 'mcp.cbm.a_search_graph', description: 'search_graph helper', params: {} },
    { name: 'mcp.cbm.batch_search_graph', description: 'search_graph batch', params: {} },
    { name: 'mcp.cbm.search_graph', description: 'query the graph', params: {} },
  ];
  const sortedSmall = sortToolsForFilter(small, 'search_graph');
  assert.equal(sortedSmall[0].name, 'mcp.cbm.search_graph');

  const smallSearch = searchTools(small, 'search_graph');
  assert.equal(smallSearch.hits[0].name, 'mcp.cbm.search_graph');

  const large = [
    ...small,
    ...Array.from({ length: 25 }, (_, i) => ({
      name: `mcp.cbm.other_tool_${i}`,
      description: 'search_graph search_graph unrelated description',
      params: { search_graph: 'string' },
    })),
  ];
  const largeSearch = searchTools(large, 'search_graph', 5);
  assert.equal(largeSearch.hits[0].name, 'mcp.cbm.search_graph');

  const fullExact = searchTools(large, 'mcp.cbm.search_graph', 5);
  assert.equal(fullExact.hits[0].name, 'mcp.cbm.search_graph');
});

test('Ronda 4B: --allow-exec and --deny-exec enforce deny > allow > policy by executable, not label', async () => {
  const nodeBin = process.execPath;

  // 1. deny-exec blocks even when label looks innocent and records stats.policy.execDenied
  const denied = await runProgram({
    code: `return await execTool('gh.ok', args.node, ['-e', 'process.stdout.write("hi")']);`,
    args: { node: nodeBin },
    config: { denyExec: [EXEC_NAME], verbose: true },
  });
  assert.equal(denied.envelope.ok, false);
  assert.equal(denied.envelope.error.code, 'EXEC_POLICY_DENIED');
  assert.deepEqual(denied.envelope.stats?.policy?.execDenied, [nodeBin]);

  // 2. allow-exec denies non-listed executables
  const notAllowed = await runProgram({
    code: `return await execTool('git.status', args.node, ['-e', 'process.stdout.write("hi")']);`,
    args: { node: nodeBin },
    config: { allowExec: ['git'] },
  });
  assert.equal(notAllowed.envelope.ok, false);
  assert.equal(notAllowed.envelope.error.code, 'EXEC_POLICY_DENIED');

  // 3. allow-exec permits matching executable regardless of label
  const allowed = await runProgram({
    code: `return await execTool('custom.label', args.node, ['-e', 'process.stdout.write("ok")']);`,
    args: { node: nodeBin },
    config: { allowExec: [EXEC_NAME] },
  });
  assert.equal(allowed.envelope.ok, true);
  assert.equal(allowed.envelope.result, 'ok');

  // 4. precedence: deny-exec > allow-exec
  const denyWins = await runProgram({
    code: `return await execTool('custom.label', args.node, ['-e', 'process.stdout.write("ok")']);`,
    args: { node: nodeBin },
    config: { allowExec: [EXEC_NAME], denyExec: [EXEC_NAME] },
  });
  assert.equal(denyWins.envelope.ok, false);
  assert.equal(denyWins.envelope.error.code, 'EXEC_POLICY_DENIED');

  // 5. precedence: allow-exec > --policy readonly
  const allowOverReadonly = await runProgram({
    code: `return await execTool('custom.label', args.node, ['-e', 'process.stdout.write("ok")']);`,
    args: { node: nodeBin },
    config: { policy: 'readonly', allowExec: [EXEC_NAME] },
  });
  assert.equal(allowOverReadonly.envelope.ok, true);
  assert.equal(allowOverReadonly.envelope.result, 'ok');

  // 6. --policy readonly without allow-exec still returns READONLY_POLICY_BLOCKED
  const readonlyBlocks = await runProgram({
    code: `return await execTool('custom.label', args.node, ['-e', 'process.stdout.write("ok")']);`,
    args: { node: nodeBin },
    config: { policy: 'readonly' },
  });
  assert.equal(readonlyBlocks.envelope.ok, false);
  assert.equal(readonlyBlocks.envelope.error.code, 'READONLY_POLICY_BLOCKED');

  // 7. CLI flags --allow-exec / --deny-exec work end-to-end
  const cliDenied = runCli([
    '--deny-exec', EXEC_NAME,
    '-e', `return await execTool('gh.ok', process.execPath, ['-e', 'process.stdout.write("hi")']);`,
  ]);
  assert.equal(cliDenied.exitCode, 1);
  assert.equal(cliDenied.json?.error?.code, 'EXEC_POLICY_DENIED');

  // 8. Ronda 2 regression: --deny-tools does not block execTool by itself
  const denyToolsOnly = await runProgram({
    code: `return await execTool('node.ok', args.node, ['-e', 'process.stdout.write("still-ok")']);`,
    args: { node: nodeBin },
    config: { denyTools: ['node.*'] },
  });
  assert.equal(denyToolsOnly.envelope.ok, true);
  assert.equal(denyToolsOnly.envelope.result, 'still-ok');
});

test('Ronda 4C: --policy readonly blocks fs writes, child_process, and fetch while allowing fs reads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-r4-ro-'));
  const probeFile = join(dir, 'probe.txt');
  const writeTarget = join(dir, 'blocked.txt');
  writeFileSync(probeFile, 'hello-readonly', 'utf8');
  try {
    // fs.writeFileSync blocked (needs Node's ESM loader hooks; Bun has none)
    if (!IS_BUN) {
      const fsWrite = await runProgram({
        code: `
          const fs = await import('node:fs');
          fs.writeFileSync(args.target, 'nope');
          return 'wrote';
        `,
        args: { target: writeTarget },
        config: { policy: 'readonly' },
      });
      assert.equal(fsWrite.envelope.ok, false);
      assert.equal(fsWrite.envelope.error.code, 'READONLY_POLICY_BLOCKED');

      // fs/promises writeFile blocked
      const fspWrite = await runProgram({
        code: `
          const fsp = await import('node:fs/promises');
          await fsp.writeFile(args.target, 'nope');
          return 'wrote';
        `,
        args: { target: writeTarget },
        config: { policy: 'readonly' },
      });
      assert.equal(fspWrite.envelope.ok, false);
      assert.equal(fspWrite.envelope.error.code, 'READONLY_POLICY_BLOCKED');

      // child_process blocked (import-time on Node hooks, call-time on stub)
      const cp = await runProgram({
        code: `
          const cp = await import('node:child_process');
          cp.execFileSync(process.execPath, ['-e', '0']);
          return 'spawned';
        `,
        config: { policy: 'readonly' },
      });
      assert.equal(cp.envelope.ok, false);
      assert.equal(cp.envelope.error.code, 'READONLY_POLICY_BLOCKED');
    }

    // fetch blocked
    const netFetch = await runProgram({
      code: `return await fetch('https://example.com');`,
      config: { policy: 'readonly' },
    });
    assert.equal(netFetch.envelope.ok, false);
    assert.equal(netFetch.envelope.error.code, 'READONLY_POLICY_BLOCKED');

    // fs.readFileSync still works in readonly
    const fsRead = await runProgram({
      code: `
        const fs = await import('node:fs');
        return fs.readFileSync(args.probe, 'utf8');
      `,
      args: { probe: probeFile },
      config: { policy: 'readonly' },
    });
    assert.equal(fsRead.envelope.ok, true);
    assert.equal(fsRead.envelope.result, 'hello-readonly');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Ronda 4A: readOnlyTools allows unannotated MCP tools in --policy readonly but never overrides destructiveHint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-r4-mcp-'));
  const serverPath = join(dir, 'mock-mcp.mjs');
  const configPath = join(dir, 'mcp.json');
  writeFileSync(serverPath, `
    import { createInterface } from 'node:readline';
    const tools = [
      { name: 'a_search_graph', description: 'helper before exact match', inputSchema: { type: 'object', properties: {} } },
      { name: 'search_graph', description: 'exact search graph', inputSchema: { type: 'object', properties: {} } },
      { name: 'mutate_graph', description: 'no annotations', inputSchema: { type: 'object', properties: {} } },
      { name: 'drop_graph', description: 'destructive', annotations: { destructiveHint: true }, inputSchema: { type: 'object', properties: {} } },
    ];
    const rl = createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0.0' } } }) + '\\n');
      } else if (msg.method === 'tools/list') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools } }) + '\\n');
      } else if (msg.method === 'tools/call') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ called: msg.params.name }) }] } }) + '\\n');
      }
    });
  `, 'utf8');
  writeFileSync(configPath, JSON.stringify({
    mcpServers: {
      cbm: {
        command: process.execPath,
        args: [serverPath],
        readOnlyTools: ['search_graph'],
      },
    },
  }), 'utf8');

  try {
    // Allowed via config readOnlyTools
    const ok = await runProgram({
      code: `
        const listed = await listTools('search_graph');
        const res = await tools.mcp.cbm.search_graph({});
        return { first: listed[0]?.name, res };
      `,
      config: { mcpConfigPath: configPath, policy: 'readonly' },
    });
    assert.equal(ok.envelope.ok, true);
    assert.equal(ok.envelope.result.first, 'mcp.cbm.search_graph');
    assert.deepEqual(ok.envelope.result.res, { called: 'search_graph' });

    // Unlisted tool still blocked
    const blocked = await runProgram({
      code: `return await tools.mcp.cbm.mutate_graph({});`,
      config: { mcpConfigPath: configPath, policy: 'readonly' },
    });
    assert.equal(blocked.envelope.ok, false);
    assert.equal(blocked.envelope.error.code, 'READONLY_POLICY_BLOCKED');

    // Wildcard --readonly-tools cbm:* allows mutate_graph, but NEVER overrides destructiveHint: true
    const wildcardOk = await runProgram({
      code: `return await tools.mcp.cbm.mutate_graph({});`,
      config: { mcpConfigPath: configPath, policy: 'readonly', readOnlyTools: ['cbm:*'] },
    });
    assert.equal(wildcardOk.envelope.ok, true);

    const destructiveStillBlocked = await runProgram({
      code: `return await tools.mcp.cbm.drop_graph({});`,
      config: { mcpConfigPath: configPath, policy: 'readonly', readOnlyTools: ['cbm:*'] },
    });
    assert.equal(destructiveStillBlocked.envelope.ok, false);
    assert.equal(destructiveStillBlocked.envelope.error.code, 'READONLY_POLICY_BLOCKED');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Ronda 4E: execTool resolves npm (.cmd) on Windows without shell: true and quoteCmdArg rejects dangerous chars', { skip: process.platform !== 'win32' }, async () => {
  const ver = await execTool('npm.ver', 'npm', ['--version']);
  assert.match(ver.trim(), /^\d+\.\d+\.\d+/);

  const verCmd = await execTool('npm.cmd.ver', 'npm.cmd', ['--version']);
  assert.match(verCmd.trim(), /^\d+\.\d+\.\d+/);

  await assert.rejects(
    () => execTool('npm.bad', 'npm.cmd', ['%PATH%']),
    /forbidden character/i,
  );
});

test('Ronda 4 unit: quoteCmdArg rejects dangerous characters and readOnlyTools escapes regex metacharacters', () => {
  assert.throws(() => quoteCmdArg('bad%env%'), /forbidden character/i);
  assert.throws(() => quoteCmdArg('bad"quote'), /forbidden character/i);
  assert.throws(() => quoteCmdArg('line1\nline2'), /forbidden character/i);
  assert.equal(quoteCmdArg('hello world'), '"hello world"');

  const match = makeReadOnlyToolMatcher(['codebase-memory:tool.v1+beta,search_*']);
  assert.equal(match('mcp.codebase-memory.tool.v1+beta'), true);
  assert.equal(match('mcp.codebase-memory.toolXv1+beta'), false);
  assert.equal(match('mcp.codebase-memory.search_graph'), true);
  assert.equal(match('mcp.other.search_graph'), false);

  // resolveWindowsBatchTarget ignores directories that happen to match a .cmd name
  const dir = mkdtempSync(join(tmpdir(), 'cm-r4-batchdir-'));
  try {
    mkdirSync(join(dir, 'fakedir.cmd'));
    assert.equal(resolveWindowsBatchTarget('fakedir', { PATH: dir, PATHEXT: '.CMD' }, dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Ronda 4C: --policy readonly blocks Bun runtime write and spawn APIs', { skip: !IS_BUN }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-r4-bun-'));
  try {
    const write = await runProgram({
      code: `await Bun.write(args.target, 'nope'); return 'wrote';`,
      args: { target: join(dir, 'nope.txt') },
      config: { policy: 'readonly' },
    });
    assert.equal(write.envelope.ok, false);
    assert.equal(write.envelope.error.code, 'READONLY_POLICY_BLOCKED');

    const spawn = await runProgram({
      code: `Bun.spawnSync(['echo', 'hi']); return 'spawned';`,
      config: { policy: 'readonly' },
    });
    assert.equal(spawn.envelope.ok, false);
    assert.equal(spawn.envelope.error.code, 'READONLY_POLICY_BLOCKED');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Ronda 4C hardening: --policy readonly enforces worker guard even when CODEMODE_INPROCESS=1', async () => {
  const prev = process.env.CODEMODE_INPROCESS;
  process.env.CODEMODE_INPROCESS = '1';
  const dir = mkdtempSync(join(tmpdir(), 'cm-r4-inproc-'));
  try {
    if (!IS_BUN) {
      const res = await runProgram({
        code: `
          const fs = await import('node:fs');
          fs.writeFileSync(args.target, 'blocked');
          return 'wrote';
        `,
        args: { target: join(dir, 'nope.txt') },
        config: { policy: 'readonly' },
      });
      assert.equal(res.envelope.ok, false);
      assert.equal(res.envelope.error.code, 'READONLY_POLICY_BLOCKED');
    } else {
      // Bun has no ESM loader hook, but the in-process guard still blocks global network APIs.
      const res = await runProgram({
        code: `return await fetch('https://example.com');`,
        config: { policy: 'readonly' },
      });
      assert.equal(res.envelope.ok, false);
      assert.equal(res.envelope.error.code, 'READONLY_POLICY_BLOCKED');
    }
  } finally {
    if (prev === undefined) delete process.env.CODEMODE_INPROCESS;
    else process.env.CODEMODE_INPROCESS = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});
