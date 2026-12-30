import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  absorbMcps,
  isSelfMcpEntry,
  listBackups,
  parseCodexTomlServers,
  restoreBackup,
} from '../src/migrate.mjs';
import { BREAK_EVEN_TOOLS, CODEMODE_CATALOG_LIMIT_0_TOKENS, estimateConfigCost } from '../src/estimate-cost.mjs';
import { createMcpBridge, loadMcpConfig } from '../src/mcp-client.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('S1: parseCodexTomlServers parses TOML inline tables into objects and migrated config keeps env', () => {
  const toml = [
    '[mcp_servers.inline]',
    'command = "npx"',
    'args = ["-y", "pkg"]',
    'env = { SAFE = "yes", TOKEN = "${env:TOKEN}" }',
    '',
  ].join('\n');

  const parsed = parseCodexTomlServers(toml);
  assert.deepEqual(parsed.servers.inline.env, { SAFE: 'yes', TOKEN: '${env:TOKEN}' });

  const home = makeTempDir('codemode-r17-s1-');
  try {
    const codexDir = join(home, '.codex');
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(join(codexDir, 'config.toml'), toml, 'utf8');
    const report = absorbMcps({ harnesses: ['codex'], apply: true, homeDir: home });
    const loaded = loadMcpConfig(report.upstreamsPath);
    assert.equal(loaded.inline.env.SAFE, 'yes');
    assert.equal(loaded.inline.env.TOKEN, '${env:TOKEN}');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('S2: parseCodexTomlServers treats [[array.of.tables]] as a section boundary', () => {
  const toml = [
    '[mcp_servers.after]',
    'command = "node"',
    'args = ["a.mjs"]',
    '',
    '[[profiles.list]]',
    'name = "x"',
    '',
    '[other]',
    'foo = "bar"',
    '',
  ].join('\n');

  const { servers, spansByAlias } = parseCodexTomlServers(toml);
  const span = spansByAlias.get('after')[0];
  assert.equal(toml.slice(span.start, span.end).includes('profiles'), false);
  assert.equal(servers.after.name, undefined);

  const home = makeTempDir('codemode-r17-s2-');
  try {
    const codexDir = join(home, '.codex');
    mkdirSync(codexDir, { recursive: true });
    const codexPath = join(codexDir, 'config.toml');
    writeFileSync(codexPath, toml, 'utf8');
    absorbMcps({ harnesses: ['codex'], apply: true, homeDir: home });
    const out = readFileSync(codexPath, 'utf8');
    assert.ok(out.includes('[[profiles.list]]'));
    assert.ok(out.includes('name = "x"'));
    assert.ok(out.includes('[other]'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('S3: malformed harness aborts before any write and backup failures roll back prior harnesses', () => {
  const home = makeTempDir('codemode-r17-s3-');
  try {
    const claudePath = join(home, '.claude.json');
    const claudeOrig = JSON.stringify({
      mcpServers: { gh: { command: 'node', args: ['gh.mjs'] } },
    }, null, 2) + '\n';
    writeFileSync(claudePath, claudeOrig, 'utf8');

    const cursorDir = join(home, '.cursor');
    mkdirSync(cursorDir, { recursive: true });
    const cursorPath = join(cursorDir, 'mcp.json');
    const cursorOrig = '{not valid json';
    writeFileSync(cursorPath, cursorOrig, 'utf8');

    assert.throws(
      () => absorbMcps({ harnesses: ['claude', 'cursor'], apply: true, homeDir: home }),
      /JSON|parse|Unexpected/i,
    );
    assert.equal(readFileSync(claudePath, 'utf8'), claudeOrig);
    assert.equal(existsSync(join(home, '.config', 'mcp-code-mode', 'upstreams.json')), false);
    assert.equal(listBackups({ homeDir: home }).length, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }

  const home2 = makeTempDir('codemode-r17-s3b-');
  try {
    const claudePath = join(home2, '.claude.json');
    const claudeOrig = JSON.stringify({
      mcpServers: { gh: { command: 'node', args: ['gh.mjs'] } },
    }, null, 2) + '\n';
    writeFileSync(claudePath, claudeOrig, 'utf8');

    const cursorDir = join(home2, '.cursor');
    mkdirSync(cursorDir, { recursive: true });
    const cursorPath = join(cursorDir, 'mcp.json');
    const cursorOrig = JSON.stringify({
      mcpServers: { fs: { command: 'node', args: ['fs.mjs'] } },
    }, null, 2) + '\n';
    writeFileSync(cursorPath, cursorOrig, 'utf8');

    const backupsDir = join(home2, '.config', 'mcp-code-mode', 'backups');
    assert.throws(
      () => absorbMcps({
        harnesses: ['claude', 'cursor'],
        apply: true,
        homeDir: home2,
        onAfterWriteBeforeValidate: ({ harness }) => {
          if (harness !== 'claude') return;
          rmSync(backupsDir, { recursive: true, force: true });
          writeFileSync(backupsDir, 'not a directory', 'utf8');
        },
      }),
      (err) => err?.code === 'MIGRATE_ROLLED_BACK' && err?.rolledBack === true,
    );
    assert.equal(readFileSync(claudePath, 'utf8'), claudeOrig);
    assert.equal(readFileSync(cursorPath, 'utf8'), cursorOrig);
    assert.equal(existsSync(join(home2, '.config', 'mcp-code-mode', 'upstreams.json')), false);
  } finally {
    rmSync(home2, { recursive: true, force: true });
  }
});

test('S4: migration aborts when a kept-direct codemode entry would be overwritten', () => {
  const home = makeTempDir('codemode-r17-s4-');
  try {
    const claudePath = join(home, '.claude.json');
    const keepDirectOrig = JSON.stringify({
      mcpServers: {
        codemode: { command: 'node', args: ['local-codemode.mjs'] },
        github: { command: 'node', args: ['github.mjs'] },
      },
    }, null, 2) + '\n';
    writeFileSync(claudePath, keepDirectOrig, 'utf8');

    assert.throws(
      () => absorbMcps({ harnesses: ['claude'], apply: true, keepDirect: ['codemode'], homeDir: home }),
      /codemode/,
    );
    assert.equal(readFileSync(claudePath, 'utf8'), keepDirectOrig);
    assert.equal(existsSync(join(home, '.config', 'mcp-code-mode', 'upstreams.json')), false);
    assert.equal(listBackups({ homeDir: home }).length, 0);

    const disabledOrig = JSON.stringify({
      mcpServers: {
        codemode: { command: 'node', args: ['local-codemode.mjs'], disabled: true },
        github: { command: 'node', args: ['github.mjs'] },
      },
    }, null, 2) + '\n';
    writeFileSync(claudePath, disabledOrig, 'utf8');

    assert.throws(
      () => absorbMcps({ harnesses: ['claude'], apply: true, homeDir: home }),
      /codemode/,
    );
    assert.equal(readFileSync(claudePath, 'utf8'), disabledOrig);
    assert.equal(existsSync(join(home, '.config', 'mcp-code-mode', 'upstreams.json')), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('S5: codex replacement deduplicates removal spans for a server literally named codemode', () => {
  const home = makeTempDir('codemode-r17-s5-');
  try {
    const codexDir = join(home, '.codex');
    mkdirSync(codexDir, { recursive: true });
    const codexPath = join(codexDir, 'config.toml');
    const original = [
      'model = "o3"',
      '',
      '[profiles.default]',
      'name = "keep-me"',
      '',
      '[mcp_servers.codemode]',
      'command = "node"',
      'args = ["local.mjs"]',
      '',
      '[other.keep]',
      'value = "must-survive"',
      '',
    ].join('\n');
    writeFileSync(codexPath, original, 'utf8');

    const report = absorbMcps({ harnesses: ['codex'], apply: true, homeDir: home });
    const out = readFileSync(codexPath, 'utf8');
    assert.ok(out.includes('[profiles.default]'));
    assert.ok(out.includes('name = "keep-me"'));
    assert.ok(out.includes('[other.keep]'));
    assert.ok(out.includes('value = "must-survive"'));
    assert.ok(out.includes('MCP_CODE_MODE_SELF = "1"'));

    const upstreams = JSON.parse(readFileSync(report.upstreamsPath, 'utf8'));
    assert.deepEqual(upstreams.mcpServers.codemode, { command: 'node', args: ['local.mjs'] });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('S6: invalid upstream aliases are normalized, disambiguated, recorded in renamed, and loader-valid', () => {
  const home = makeTempDir('codemode-r17-s6-');
  try {
    const claudePath = join(home, '.claude.json');
    writeFileSync(claudePath, JSON.stringify({
      mcpServers: {
        'my.server': { command: 'node', args: ['one.mjs'] },
        my_server: { command: 'node', args: ['two.mjs'] },
        list: { command: 'node', args: ['reserved.mjs'] },
      },
    }, null, 2) + '\n', 'utf8');

    const report = absorbMcps({ harnesses: ['claude'], apply: true, homeDir: home });
    const upstreams = JSON.parse(readFileSync(report.upstreamsPath, 'utf8'));
    assert.ok(upstreams.mcpServers.my_server);
    assert.ok(upstreams.mcpServers.claude_my_server);
    assert.ok(upstreams.mcpServers.mcp_list);
    assert.deepEqual(upstreams.mcpServers.my_server.args, ['one.mjs']);
    assert.deepEqual(upstreams.mcpServers.claude_my_server.args, ['two.mjs']);

    const loaded = loadMcpConfig(report.upstreamsPath);
    assert.ok(loaded.my_server);
    assert.ok(loaded.claude_my_server);
    assert.ok(loaded.mcp_list);

    const renamed = report.harnesses[0].renamed;
    assert.ok(renamed.some((r) => r.from === 'my.server' && r.to === 'my_server'));
    assert.ok(renamed.some((r) => r.from === 'my_server' && r.to === 'claude_my_server'));
    assert.ok(renamed.some((r) => r.from === 'list' && r.to === 'mcp_list'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('S7: restore only removes upstream aliases owned by that migration', () => {
  const home = makeTempDir('codemode-r17-s7-');
  try {
    const configRoot = join(home, '.config', 'mcp-code-mode');
    mkdirSync(configRoot, { recursive: true });
    const upstreamsPath = join(configRoot, 'upstreams.json');
    writeFileSync(upstreamsPath, JSON.stringify({
      mcpServers: {
        shared: { command: 'node', args: ['claude-server.mjs'] },
      },
    }, null, 2) + '\n', 'utf8');

    writeFileSync(join(home, '.claude.json'), JSON.stringify({
      mcpServers: {
        shared: { command: 'node', args: ['claude-server.mjs'] },
        claudeonly: { command: 'node', args: ['claude-only.mjs'] },
      },
    }, null, 2) + '\n', 'utf8');
    mkdirSync(join(home, '.cursor'), { recursive: true });
    writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({
      mcpServers: {
        cursoronly: { command: 'node', args: ['cursor-only.mjs'] },
      },
    }, null, 2) + '\n', 'utf8');

    const report = absorbMcps({ harnesses: ['claude', 'cursor'], apply: true, homeDir: home });
    const claudeBackupId = report.harnesses[0].backupId;
    const manifest = listBackups({ homeDir: home }).find((b) => b.id === claudeBackupId);
    assert.deepEqual(manifest.createdUpstreams, ['claudeonly']);

    restoreBackup({ backupId: claudeBackupId, apply: true, homeDir: home });
    const afterRestore = JSON.parse(readFileSync(upstreamsPath, 'utf8'));
    assert.ok(afterRestore.mcpServers.shared);
    assert.ok(afterRestore.mcpServers.cursoronly);
    assert.equal(afterRestore.mcpServers.claudeonly, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('S8: restore propagates upstream write failures and still recovers from malformed JSON via backup', () => {
  const home = makeTempDir('codemode-r17-s8-');
  try {
    writeFileSync(join(home, '.claude.json'), JSON.stringify({
      mcpServers: { claudeonly: { command: 'node', args: ['claude-only.mjs'] } },
    }, null, 2) + '\n', 'utf8');

    const report = absorbMcps({ harnesses: ['claude'], apply: true, homeDir: home });
    const backupId = report.harnesses[0].backupId;
    const upstreamsPath = report.upstreamsPath;

    // Simulate another runner adding an alias after this backup (so a write, not unlink, is attempted).
    const current = JSON.parse(readFileSync(upstreamsPath, 'utf8'));
    current.mcpServers.otherowner = { command: 'node', args: ['other.mjs'] };
    writeFileSync(upstreamsPath, `${JSON.stringify(current, null, 2)}\n`, 'utf8');

    if (process.platform === 'win32') {
      chmodSync(upstreamsPath, 0o444);
    } else {
      chmodSync(dirname(upstreamsPath), 0o500);
    }
    try {
      assert.throws(
        () => restoreBackup({ backupId, apply: true, homeDir: home }),
        /EPERM|EACCES|permission/i,
      );
    } finally {
      if (process.platform === 'win32') {
        chmodSync(upstreamsPath, 0o600);
      } else {
        chmodSync(dirname(upstreamsPath), 0o700);
      }
    }
    const afterFailedRestore = JSON.parse(readFileSync(upstreamsPath, 'utf8'));
    assert.ok(afterFailedRestore.mcpServers.claudeonly, 'failed write must not pretend the alias was removed');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }

  // Parse recovery still falls back to the backed-up upstreams snapshot.
  const home2 = makeTempDir('codemode-r17-s8b-');
  try {
    const configRoot = join(home2, '.config', 'mcp-code-mode');
    mkdirSync(configRoot, { recursive: true });
    const upstreamsPath = join(configRoot, 'upstreams.json');
    writeFileSync(upstreamsPath, JSON.stringify({
      mcpServers: { before: { command: 'node', args: ['before.mjs'] } },
    }, null, 2) + '\n', 'utf8');
    writeFileSync(join(home2, '.claude.json'), JSON.stringify({
      mcpServers: { added: { command: 'node', args: ['added.mjs'] } },
    }, null, 2) + '\n', 'utf8');

    const report = absorbMcps({ harnesses: ['claude'], apply: true, homeDir: home2 });
    writeFileSync(upstreamsPath, '{broken json', 'utf8');
    assert.doesNotThrow(() => restoreBackup({ backupId: report.harnesses[0].backupId, apply: true, homeDir: home2 }));
    const restored = JSON.parse(readFileSync(upstreamsPath, 'utf8'));
    assert.ok(restored.mcpServers.before);
    assert.equal(restored.mcpServers.added, undefined);
  } finally {
    rmSync(home2, { recursive: true, force: true });
  }
});

test('S9: ${env:VAR} / ${VAR} references in env and headers resolve at use time and fail closed when unset', async () => {
  const home = makeTempDir('codemode-r17-s9-');
  const prevToken = process.env.ROUND17_MCP_TOKEN;
  const prevHttpToken = process.env.ROUND17_HTTP_TOKEN;
  const prevMissing = process.env.ROUND17_HTTP_MISSING;
  try {
    const serverScript = join(home, 'env-server.mjs');
    writeFileSync(serverScript, `import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  let req; try { req = JSON.parse(line); } catch { return; }
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'env-mock', version: '0.0.1' } } }) + '\\n');
  } else if (req.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'show_env', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');
  } else if (req.method === 'tools/call') {
    const payload = { token: process.env.TEST_TOKEN, literal: process.env.LITERAL };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } }) + '\\n');
  } else if (req.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'method not found' } }) + '\\n');
  }
});
`, 'utf8');

    const cfgPath = join(home, 'mcp.json');
    writeFileSync(cfgPath, JSON.stringify({
      mcpServers: {
        envtest: {
          command: process.execPath,
          args: [serverScript],
          env: { TEST_TOKEN: '${env:ROUND17_MCP_TOKEN}', LITERAL: 'plain' },
        },
      },
    }), 'utf8');

    delete process.env.ROUND17_MCP_TOKEN;
    const unsetBridge = createMcpBridge(loadMcpConfig(cfgPath));
    try {
      await assert.rejects(
        () => unsetBridge.namespace.envtest.show_env({}),
        /unset|ROUND17_MCP_TOKEN/i,
      );
    } finally {
      await unsetBridge.closeAll();
    }

    process.env.ROUND17_MCP_TOKEN = 'resolved-token-value';
    const bridge = createMcpBridge(loadMcpConfig(cfgPath));
    try {
      const res = await bridge.namespace.envtest.show_env({});
      assert.equal(res.token, 'resolved-token-value');
      assert.equal(res.literal, 'plain');
    } finally {
      await bridge.closeAll();
    }
    assert.ok(readFileSync(cfgPath, 'utf8').includes('${env:ROUND17_MCP_TOKEN}'));

    const seenHeaders = [];
    const httpServer = createServer((req, res) => {
      seenHeaders.push({ ...req.headers });
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        if (!body) {
          res.statusCode = 202;
          res.end();
          return;
        }
        let msg;
        try { msg = JSON.parse(body); } catch { res.statusCode = 400; res.end(); return; }
        res.setHeader('content-type', 'application/json');
        if (msg.method === 'initialize') {
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'http-mock', version: '1' } },
          }));
        } else if (msg.method === 'notifications/initialized') {
          res.statusCode = 202;
          res.end();
        } else if (msg.method === 'tools/list') {
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { tools: [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }] },
          }));
        } else if (msg.method === 'tools/call') {
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] },
          }));
        } else {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } }));
        }
      });
    });
    await new Promise((resolveListen) => httpServer.listen(0, '127.0.0.1', resolveListen));
    try {
      const port = httpServer.address().port;
      const url = `http://127.0.0.1:${port}/mcp`;

      delete process.env.ROUND17_HTTP_TOKEN;
      delete process.env.ROUND17_HTTP_MISSING;
      // Exercise the fail-closed branch for an unset header variable.
      const missingBridge = createMcpBridge({
        httpmock: {
          url,
          transport: 'http',
          headers: { 'X-Missing': '${ROUND17_HTTP_MISSING}' },
        },
      });
      try {
        await assert.rejects(
          () => missingBridge.namespace.httpmock.ping({}),
          /unset|ROUND17_HTTP_MISSING/i,
        );
      } finally {
        await missingBridge.closeAll();
      }
      const beforeCount = seenHeaders.length;

      process.env.ROUND17_HTTP_TOKEN = 'http-secret-token';
      const httpBridge = createMcpBridge({
        httpmock: {
          url,
          transport: 'http',
          headers: { Authorization: 'Bearer ${env:ROUND17_HTTP_TOKEN}' },
        },
      });
      try {
        const res = await httpBridge.namespace.httpmock.ping({});
        assert.deepEqual(res, { ok: true });
      } finally {
        await httpBridge.closeAll();
      }
      assert.equal(seenHeaders.length > beforeCount, true);
      const authHeader = seenHeaders.slice(-1)[0].authorization;
      assert.equal(authHeader, 'Bearer http-secret-token');
      assert.equal(seenHeaders.slice(beforeCount).some((h) => String(h.authorization ?? '').includes('${env:')), false);
    } finally {
      await new Promise((resolveClose) => httpServer.close(resolveClose));
    }
  } finally {
    if (prevToken === undefined) delete process.env.ROUND17_MCP_TOKEN;
    else process.env.ROUND17_MCP_TOKEN = prevToken;
    if (prevHttpToken === undefined) delete process.env.ROUND17_HTTP_TOKEN;
    else process.env.ROUND17_HTTP_TOKEN = prevHttpToken;
    if (prevMissing === undefined) delete process.env.ROUND17_HTTP_MISSING;
    else process.env.ROUND17_HTTP_MISSING = prevMissing;
    rmSync(home, { recursive: true, force: true });
  }
});

test('S10: break-even verdict follows estimated schema tokens vs catalog limit on both config paths', () => {
  const home = makeTempDir('codemode-r17-s10-');
  try {
    const tinyTools = Array.from({ length: BREAK_EVEN_TOOLS }, (_, i) => ({ name: `t${i}`, inputSchema: { type: 'object', properties: {} } }));
    const tinyPath = join(home, 'tiny-tools.json');
    writeFileSync(tinyPath, JSON.stringify({ tools: tinyTools }), 'utf8');
    const tiny = estimateConfigCost(tinyPath);
    assert.equal(tiny.estimatedTools, BREAK_EVEN_TOOLS);
    assert.ok(tiny.estimatedSchemaTokensPerTurn <= CODEMODE_CATALOG_LIMIT_0_TOKENS);
    assert.equal(tiny.aboveBreakEven, false);
    assert.match(tiny.recommendation, /Below break-even/i);

    const hugeTools = [
      { name: 'h1', description: 'x'.repeat(5000) },
      { name: 'h2', description: 'y'.repeat(5000) },
    ];
    const hugePath = join(home, 'huge-tools.json');
    writeFileSync(hugePath, JSON.stringify({ tools: hugeTools }), 'utf8');
    const huge = estimateConfigCost(hugePath);
    assert.ok(huge.estimatedTools < BREAK_EVEN_TOOLS);
    assert.ok(huge.estimatedSchemaTokensPerTurn > CODEMODE_CATALOG_LIMIT_0_TOKENS);
    assert.equal(huge.aboveBreakEven, true);
    assert.match(huge.recommendation, /Above break-even/i);

    const tinyConfigPath = join(home, 'tiny-config.json');
    writeFileSync(tinyConfigPath, JSON.stringify({
      mcpServers: { many: { command: 'node', args: ['many.mjs'], tools: tinyTools } },
    }), 'utf8');
    const tinyConfig = estimateConfigCost(tinyConfigPath);
    assert.equal(tinyConfig.estimatedTools, BREAK_EVEN_TOOLS);
    assert.equal(tinyConfig.aboveBreakEven, false);

    const hugeConfigPath = join(home, 'huge-config.json');
    writeFileSync(hugeConfigPath, JSON.stringify({
      mcpServers: { few: { command: 'node', args: ['few.mjs'], tools: hugeTools } },
    }), 'utf8');
    const hugeConfig = estimateConfigCost(hugeConfigPath);
    assert.ok(hugeConfig.estimatedTools < BREAK_EVEN_TOOLS);
    assert.equal(hugeConfig.aboveBreakEven, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('S11: isSelfMcpEntry verifies package identity instead of matching cli.mjs basename', () => {
  assert.equal(isSelfMcpEntry('other', { command: 'node', args: ['/other-package/cli.mjs', '--serve-mcp'] }), false);
  assert.equal(isSelfMcpEntry('other2', { command: 'node', args: ['/other-package/run.mjs', '--serve-mcp'] }), false);
  assert.equal(isSelfMcpEntry('self', { command: 'node', args: [resolve('src/cli.mjs'), '--serve-mcp'] }), true);
  assert.equal(isSelfMcpEntry('self2', { command: 'node', args: [resolve('src/run.mjs'), '--serve-mcp'] }), true);

  const foreign = makeTempDir('other-package-');
  try {
    writeFileSync(join(foreign, 'package.json'), JSON.stringify({ name: 'other-package', version: '1.0.0' }), 'utf8');
    writeFileSync(join(foreign, 'cli.mjs'), '', 'utf8');
    assert.equal(isSelfMcpEntry('foreign', { command: 'node', args: [join(foreign, 'cli.mjs'), '--serve-mcp'] }), false);
  } finally {
    rmSync(foreign, { recursive: true, force: true });
  }
});
