import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { mapBounded, ToolCallError } from '../src/core.mjs';
import {
  compactInputSchema,
  createMcpBridge,
  loadMcpConfig,
  McpHttpClient,
  parseMcpInlineSpec,
  quoteCmdArg,
} from '../src/mcp-client.mjs';
import { createInferredTypeCache, formatEntrySignature, recordInferredType } from '../src/ts-types.mjs';

const execFileAsync = promisify(execFile);
const MOCK_SERVER = resolve('test/fixtures/mock-mcp-server.mjs');
const CACHE_MOCK = resolve('test/fixtures/cache-mock-mcp-server.mjs');
const DYNAMIC_MOCK = resolve('test/fixtures/dynamic-catalog-mcp-server.mjs');
const RUNNER = resolve('src/run.mjs');

test('parseMcpInlineSpec preserves empty quoted args and compactInputSchema handles union types', () => {
  const parsed = parseMcpInlineSpec(`mock="${process.execPath}" --sep "" "${MOCK_SERVER}"`);
  assert.equal(parsed.alias, 'mock');
  assert.equal(parsed.config.command, process.execPath);
  assert.deepEqual(parsed.config.args, ['--sep', '', MOCK_SERVER]);

  assert.throws(() => parseMcpInlineSpec('__proto__=node x.mjs'), /invalid MCP server alias/);
  assert.throws(() => parseMcpInlineSpec('noequals'), /expects/);

  const compact = compactInputSchema({
    type: 'object',
    required: ['id'],
    properties: {
      id: { type: 'integer', description: 'Numeric identifier' },
      mode: { type: 'string', enum: ['fast', 'deep'] },
      nullable: { type: ['string', 'null'] },
      tags: { type: 'array', items: { type: 'string' } },
    },
  });
  assert.match(compact.id, /^integer \(required\)/);
  assert.match(compact.mode, /^fast\|deep \(optional\)/);
  assert.match(compact.nullable, /^string\|null \(optional\)/);
  assert.match(compact.tags, /^string\[\] \(optional\)/);
});

test('MCP proxy ignores JSON/string coercion traps and pre-aborted signal does not spawn child', async () => {
  const bridge = createMcpBridge({
    mock: { command: process.execPath, args: [MOCK_SERVER] },
  });
  try {
    // Accessing toJSON / toString / valueOf must NOT spawn or invoke a tool
    assert.equal(bridge.namespace.mock.toJSON, undefined);
    assert.equal(bridge.namespace.mock.toString, undefined);
    assert.equal(bridge.namespace.mock.valueOf, undefined);
    assert.equal(JSON.stringify(bridge.namespace.mock), '{}');

    // Pre-aborted signal must reject immediately without spawning
    await assert.rejects(
      () => bridge.namespace.mock.echo_item({ id: 1 }, { signal: AbortSignal.abort() }),
      ToolCallError,
    );
    assert.equal(bridge.getClient('mock').child, null);
  } finally {
    await bridge.closeAll();
  }
});

test('McpStdioClient tolerates dirty stdout, lists tools, batches calls via mapBounded, and unwraps errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-mcp-'));
  const cfgPath = join(dir, 'mcp.json');
  writeFileSync(
    cfgPath,
    JSON.stringify({
      mcpServers: {
        mock: { command: process.execPath, args: [MOCK_SERVER] },
      },
    }),
  );

  const bridge = createMcpBridge(loadMcpConfig(cfgPath));
  try {
    const listed = await bridge.listAll('mock');
    assert.equal(listed.length, 3);
    assert.equal(listed[0].name, 'mcp.mock.echo_item');
    assert.match(listed[0].params.id, /^integer \(required\)/);

    const batched = await mapBounded([1, 2, 3, 4], 2, (id, _i, signal) =>
      bridge.namespace.mock.echo_item({ id, tag: 'b' }, { signal }),
    );
    assert.deepEqual(batched, [
      { echoed: 1, tag: 'b' },
      { echoed: 2, tag: 'b' },
      { echoed: 3, tag: 'b' },
      { echoed: 4, tag: 'b' },
    ]);

    await assert.rejects(
      () => bridge.namespace.mock.fail_op({}),
      (err) => err instanceof ToolCallError && /boom from mock mcp/.test(err.message),
    );
  } finally {
    await bridge.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('McpStdioClient cancels in-flight MCP calls via AbortSignal and enforces per-call timeout', async () => {
  const bridge = createMcpBridge({
    mock: { command: process.execPath, args: [MOCK_SERVER] },
  });

  try {
    const started = Date.now();
    await assert.rejects(
      () => mapBounded(['slow', 'fail'], 2, async (kind, _i, signal) => {
        if (kind === 'fail') {
          await new Promise((r) => setTimeout(r, 30));
          throw new Error('fail-fast');
        }
        return bridge.namespace.mock.slow_op({ ms: 5000 }, { signal });
      }),
      /fail-fast/,
    );
    assert.ok(Date.now() - started < 2000, 'in-flight MCP call should abort promptly');

    await assert.rejects(
      () => bridge.namespace.mock.slow_op({ ms: 5000 }, { timeout: 100 }),
      (err) => err instanceof ToolCallError && /timed out/.test(err.message),
    );
  } finally {
    await bridge.closeAll();
  }
});

test('CLI --mcp supports --list-tools progressive discovery and inline -e batching with clean shutdown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-mcp-cli-'));
  const outDir = join(dir, 'out');
  const mcpSpec = `mock="${process.execPath}" "${MOCK_SERVER}"`;

  try {
    const listed = await execFileAsync(
      process.execPath,
      [RUNNER, '--no-default-plugins', '--mcp', mcpSpec, '--list-tools', 'mock'],
    );
    const catalog = JSON.parse(listed.stdout).tools;
    assert.equal(catalog.length, 3);
    assert.equal(catalog[0].name, 'mcp.mock.echo_item');

    const ran = await execFileAsync(
      process.execPath,
      [
        RUNNER,
        '--no-default-plugins',
        '--mcp', mcpSpec,
        '-e', 'return await mapBounded(args.ids, 2, (id, _i, signal) => tools.mcp.mock.echo_item({ id }, { signal }));',
        '{"ids":[10,20,30]}',
      ],
      { env: { ...process.env, CODEMODE_OUT_DIR: outDir } },
    );
    const env = JSON.parse(ran.stdout);
    assert.equal(env.ok, true);
    assert.deepEqual(env.result, [
      { echoed: 10, tag: 'a' },
      { echoed: 20, tag: 'a' },
      { echoed: 30, tag: 'a' },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quoteCmdArg safely quotes npm .cmd edge cases and rejects forbidden chars', () => {
  assert.equal(quoteCmdArg(''), '""');
  assert.equal(quoteCmdArg('plain'), 'plain');
  assert.equal(quoteCmdArg('foo)'), '"foo)"');
  assert.equal(quoteCmdArg('a,b;c=d'), '"a,b;c=d"');
  assert.equal(quoteCmdArg('C:\\my dir\\'), '"C:\\my dir\\\\"');
  assert.throws(() => quoteCmdArg('http://x/%20'), /forbidden character/);
  assert.throws(() => quoteCmdArg('bad"arg'), /forbidden character/);
  assert.throws(() => quoteCmdArg('bad\narg'), /forbidden character/);
});

test('McpStdioClient respawns cleanly after initialize timeout without stale close interference', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-mcp-respawn-'));
  const marker = join(dir, 'first.done');
  const script = join(dir, 'flaky-mcp.mjs');
  writeFileSync(
    script,
    `import { existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const marker = process.argv[2];
const slowFirst = !existsSync(marker);
if (slowFirst) writeFileSync(marker, String(process.pid));
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    if (slowFirst) return; // hang first child to trigger initialize timeout
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }) + '\\n');
  } else if (req.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: JSON.stringify({ pid: process.pid }) }] } }) + '\\n');
  }
});
`,
  );

  const bridge = createMcpBridge({
    flaky: { command: process.execPath, args: [script, marker], timeout: 800 },
  });
  try {
    await assert.rejects(() => bridge.namespace.flaky.ping_tool({}), ToolCallError);
    // Immediate respawn without sleep must succeed on a fresh child PID
    const res = await bridge.namespace.flaky.ping_tool({}, { timeout: 3000 });
    assert.equal(typeof res.pid, 'number');
  } finally {
    await bridge.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D2: B1 return-type inference records parsed JSON object/array from content[0].text without structuredContent', async () => {
  const cache = createInferredTypeCache();
  recordInferredType(cache, 'a', 'json_obj', { content: [{ type: 'text', text: '  {"ok":true,"count":3}  ' }] });
  assert.equal(cache.get('a', 'json_obj'), '{ ok: boolean; count: number }');

  recordInferredType(cache, 'a', 'json_arr', { content: [{ type: 'text', text: '[{"id":1,"name":"x"}]' }] });
  assert.equal(cache.get('a', 'json_arr'), '{ id: number; name: string }[]');

  recordInferredType(cache, 'a', 'plain_text', { content: [{ type: 'text', text: 'just plain text' }] });
  assert.equal(cache.get('a', 'plain_text'), undefined);

  recordInferredType(cache, 'a', 'bad_json', { content: [{ type: 'text', text: '{broken json}' }] });
  assert.equal(cache.get('a', 'bad_json'), undefined);

  recordInferredType(cache, 'a', 'multi_block', { content: [{ type: 'text', text: '{"ok":true}' }, { type: 'text', text: 'extra' }] });
  assert.equal(cache.get('a', 'multi_block'), undefined);

  recordInferredType(cache, 'a', 'err_json', { isError: true, content: [{ type: 'text', text: '{"err":"boom"}' }] });
  assert.equal(cache.get('a', 'err_json'), undefined);

  // 5-arg unwrapped fast path records objects/arrays and ignores primitive/null unwrapped values.
  recordInferredType(cache, 'a', 'unwrapped_arr', { content: [{ type: 'text', text: '[1,2]' }] }, [1, 2]);
  assert.equal(cache.get('a', 'unwrapped_arr'), 'number[]');
  recordInferredType(cache, 'a', 'unwrapped_str', { content: [{ type: 'text', text: 'plain' }] }, 'plain');
  assert.equal(cache.get('a', 'unwrapped_str'), undefined);
  recordInferredType(cache, 'a', 'unwrapped_null', { content: [{ type: 'text', text: 'null' }] }, null);
  assert.equal(cache.get('a', 'unwrapped_null'), undefined);

  // End-to-end stdio bridge against cache-mock (returns JSON only in content[0].text, no structuredContent).
  const bridge = createMcpBridge({ cache: { command: process.execPath, args: [CACHE_MOCK] } });
  try {
    const listed = await bridge.listTools('cache');
    const readEntry = listed.find((t) => t.rawName === 'read_item');
    assert.equal(formatEntrySignature(readEntry, { getInferredType: bridge.getInferredType }), 'mcp.cache.read_item(id: number): unknown');

    const res = await bridge.namespace.cache.read_item({ id: 7 });
    assert.equal(res.tool, 'read_item');
    assert.equal(bridge.getInferredType('cache', 'read_item'), '{ tool: string; args: { id: number }; seq: number }');
    assert.equal(
      formatEntrySignature(readEntry, { getInferredType: bridge.getInferredType }),
      'mcp.cache.read_item(id: number): { tool: string; args: { id: number }; seq: number } [inferred]',
    );
  } finally {
    await bridge.closeAll();
  }
});

test('D3: McpStdioClient and createMcpBridge handle notifications/tools/list_changed and invalidate knownAnnotations per alias', async () => {
  const seenFromOpt = [];
  const seenFromSub = [];
  const bridge = createMcpBridge(
    {
      dyn: { command: process.execPath, args: [DYNAMIC_MOCK] },
      other: { command: process.execPath, args: [MOCK_SERVER] },
    },
    { onToolsListChanged: (alias) => seenFromOpt.push(alias) },
  );
  // A throwing listener must not break subsequent listeners or pending JSON-RPC responses.
  const unsubThrowing = bridge.onToolsListChanged(() => {
    throw new Error('listener boom');
  });
  const unsubSub = bridge.onToolsListChanged((alias) => seenFromSub.push(alias));
  try {
    await bridge.listTools('dyn');
    await bridge.listTools('other');
    assert.deepEqual(bridge.annotationsFor('mcp.dyn.ping_item'), { readOnlyHint: true });
    assert.equal(bridge.annotationsFor('mcp.other.echo_item'), null);

    const added = await bridge.namespace.dyn.mutate_catalog({ action: 'add_beta' });
    assert.equal(added.ok, true);
    assert.equal(added.hasBeta, true);
    assert.deepEqual(seenFromOpt, ['dyn']);
    assert.deepEqual(seenFromSub, ['dyn']);
    // Only the affected alias's annotations are cleared; sibling aliases stay intact.
    assert.equal(bridge.annotationsFor('mcp.dyn.ping_item'), undefined);
    assert.equal(bridge.annotationsFor('mcp.other.echo_item'), null);

    const refreshed = await bridge.listTools('dyn');
    assert.equal(refreshed.some((t) => t.name === 'mcp.dyn.beta_search'), true);
    assert.deepEqual(bridge.annotationsFor('mcp.dyn.beta_search'), { readOnlyHint: true });

    // Removing a tool and re-listing must not leave stale annotations behind.
    unsubThrowing();
    unsubSub();
    await bridge.namespace.dyn.mutate_catalog({ action: 'remove_beta' });
    assert.deepEqual(seenFromSub, ['dyn'], 'unsubscribed listener is not called again');
    assert.deepEqual(seenFromOpt, ['dyn', 'dyn']);
    assert.equal(bridge.annotationsFor('mcp.dyn.beta_search'), undefined);
    const afterRemove = await bridge.listTools('dyn');
    assert.equal(afterRemove.some((t) => t.name === 'mcp.dyn.beta_search'), false);
    assert.equal(bridge.annotationsFor('mcp.dyn.beta_search'), undefined);
  } finally {
    await bridge.closeAll();
  }
});

test('stdio command, args and cwd expand ${env:VAR}, ${VAR} and $VAR at spawn time', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-mcp-env-'));
  const cfgPath = join(dir, 'mcp.json');
  writeFileSync(
    cfgPath,
    JSON.stringify({
      mcpServers: {
        mock: {
          command: '${env:MCM_TEST_NODE}',
          args: ['${MCM_TEST_SCRIPT_DIR}/mock-mcp-server.mjs'],
          cwd: '$MCM_TEST_CWD',
        },
      },
    }),
  );
  const saved = {
    node: process.env.MCM_TEST_NODE,
    scriptDir: process.env.MCM_TEST_SCRIPT_DIR,
    cwd: process.env.MCM_TEST_CWD,
  };
  process.env.MCM_TEST_NODE = process.execPath;
  process.env.MCM_TEST_SCRIPT_DIR = dirname(MOCK_SERVER);
  process.env.MCM_TEST_CWD = dir;
  // The config on disk keeps the raw references; resolution happens only when spawning.
  const loaded = loadMcpConfig(cfgPath);
  assert.equal(loaded.mock.command, '${env:MCM_TEST_NODE}');
  assert.equal(loaded.mock.cwd, '$MCM_TEST_CWD');
  const bridge = createMcpBridge(loaded);
  try {
    const listed = await bridge.listAll('mock');
    assert.equal(listed.length, 3);
    const echoed = await bridge.namespace.mock.echo_item({ id: 7 }, {});
    assert.equal(echoed.echoed, 7);
  } finally {
    await bridge.closeAll();
    for (const [key, value] of [
      ['MCM_TEST_NODE', saved.node],
      ['MCM_TEST_SCRIPT_DIR', saved.scriptDir],
      ['MCM_TEST_CWD', saved.cwd],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stdio command, args and cwd fail closed when a referenced variable is unset', async () => {
  const previous = process.env.MCM_MISSING_VAR;
  delete process.env.MCM_MISSING_VAR;
  const cases = [
    {
      config: { command: '${env:MCM_MISSING_VAR}', args: [MOCK_SERVER] },
      pattern: /MCP server "mock" command references unset environment variable: MCM_MISSING_VAR/,
    },
    {
      config: { command: process.execPath, args: ['${MCM_MISSING_VAR}/bin/mcp.mjs'] },
      pattern: /MCP server "mock" args\[0\] references unset environment variable: MCM_MISSING_VAR/,
    },
    {
      config: { command: process.execPath, args: [MOCK_SERVER], cwd: '$MCM_MISSING_VAR' },
      pattern: /MCP server "mock" cwd references unset environment variable: MCM_MISSING_VAR/,
    },
  ];
  try {
    for (const { config, pattern } of cases) {
      const bridge = createMcpBridge({ mock: config });
      try {
        await assert.rejects(
          () => bridge.namespace.mock.echo_item({ id: 1 }),
          (err) => err instanceof ToolCallError && pattern.test(err.message),
        );
        assert.equal(bridge.getClient('mock').child, null);
      } finally {
        await bridge.closeAll();
      }
    }
    delete process.env.MCM_MISSING_VAR;
  } finally {
    if (previous !== undefined) process.env.MCM_MISSING_VAR = previous;
  }
});

test('stdio env and HTTP headers keep resolving environment placeholders', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-mcp-env2-'));
  const cfgPath = join(dir, 'mcp.json');
  writeFileSync(
    cfgPath,
    JSON.stringify({
      mcpServers: {
        mock: {
          command: process.execPath,
          args: [MOCK_SERVER],
          env: { MCM_ENV_TOKEN: '${env:MCM_TEST_TOKEN}' },
        },
        remote: {
          url: 'https://example.test/mcp',
          headers: { Authorization: 'Bearer ${env:MCM_TEST_TOKEN}' },
        },
      },
    }),
  );
  const previousToken = process.env.MCM_TEST_TOKEN;
  const bridge = createMcpBridge(loadMcpConfig(cfgPath));
  try {
    process.env.MCM_TEST_TOKEN = 'tok-from-env';
    const listed = await bridge.listAll('mock');
    assert.equal(listed.length, 3);
    const remote = new McpHttpClient('remote', {
      url: 'https://example.test/mcp',
      headers: { Authorization: 'Bearer ${env:MCM_TEST_TOKEN}' },
    });
    assert.equal(remote._baseHeaders().get('authorization'), 'Bearer tok-from-env');

    // A missing variable still fails closed for headers.
    delete process.env.MCM_TEST_TOKEN;
    const remoteUnset = new McpHttpClient('remote', {
      url: 'https://example.test/mcp',
      headers: { Authorization: 'Bearer ${env:MCM_TEST_TOKEN}' },
    });
    assert.throws(
      () => remoteUnset._baseHeaders(),
      /MCP server "remote" header "Authorization" references unset environment variable: MCM_TEST_TOKEN/,
    );
  } finally {
    await bridge.closeAll();
    if (previousToken === undefined) delete process.env.MCM_TEST_TOKEN;
    else process.env.MCM_TEST_TOKEN = previousToken;
    rmSync(dir, { recursive: true, force: true });
  }
});
