import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { installAllSkills, installSkill, parseSkillVersion, redactUrl, renderSkill, runDoctor } from '../src/doctor.mjs';
import { tokenEstimate } from '../src/core.mjs';
import { normalizeError } from '../src/executor.mjs';
import { createMcpBridge, loadMcpConfig, parseMcpInlineSpec } from '../src/mcp-client.mjs';
import { EXIT_CODES, formatBoundedEnvelope, parseCliArgs, parseQuietEnv } from '../src/run.mjs';
import { CANONICAL_SKILL_VERSION } from '../src/skills-source.mjs';
import { pruneSpillDir } from '../src/spill.mjs';

const RUNNER = resolve('src/run.mjs');
const MOCK = resolve('test/fixtures/mock-mcp-server.mjs');
const REAL_CATALOG = resolve('test/fixtures/real-catalog-mcp-server.mjs');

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
    child.on('close', (code) => resolveRun({ code, stdout, stderr }));
  });
}

function startMcpServer(extraArgs = [], env = {}) {
  const child = spawn(process.execPath, [RUNNER, '--serve-mcp', ...extraArgs], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const pending = new Map();
  let nextId = 1;
  let closed = false;
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const entry = pending.get(msg.id);
    if (entry) {
      pending.delete(msg.id);
      entry.resolve(msg);
    }
  });
  child.on('close', () => { closed = true; });
  return {
    request(method, params) {
      const id = nextId++;
      return new Promise((resolveReq) => {
        pending.set(id, { resolve: resolveReq });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    async close() {
      if (closed) return;
      try { child.stdin.end(); } catch {}
      await new Promise((r) => {
        if (closed) return r();
        const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} r(); }, 2000);
        child.once('close', () => { clearTimeout(t); r(); });
      });
    },
  };
}

function listen(server) {
  return new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolveListen({ url: `http://127.0.0.1:${addr.port}`, port: addr.port });
    });
  });
}

function closeServer(server) {
  return new Promise((resolveClose) => server.close(() => resolveClose()));
}

test('opt-in error.stack via --include-stack, CODEMODE_INCLUDE_STACK=1, and MCP run_code({ includeStack })', async () => {
  // Default: error.stack is omitted
  const defaultErr = await runCli(['-e', 'throw new TypeError("boom")'], { CODEMODE_INCLUDE_STACK: '' });
  assert.equal(defaultErr.code, EXIT_CODES.PROGRAM_ERROR);
  const defJson = JSON.parse(defaultErr.stdout);
  assert.equal(defJson.error.name, 'TypeError');
  assert.equal('stack' in defJson.error, false);

  // CLI --include-stack: includes stack
  const flagErr = await runCli(['--include-stack', '-e', 'throw new TypeError("boom")'], { CODEMODE_INCLUDE_STACK: '' });
  assert.equal(flagErr.code, EXIT_CODES.PROGRAM_ERROR);
  const flagJson = JSON.parse(flagErr.stdout);
  assert.equal(flagJson.error.name, 'TypeError');
  assert.equal(typeof flagJson.error.stack, 'string');
  assert.match(flagJson.error.stack, /TypeError: boom/);

  // Env CODEMODE_INCLUDE_STACK=1: includes stack in both runtime and --validate
  const envErr = await runCli(['-e', 'throw new RangeError("oor")'], { CODEMODE_INCLUDE_STACK: '1' });
  assert.equal(envErr.code, EXIT_CODES.PROGRAM_ERROR);
  const envJson = JSON.parse(envErr.stdout);
  assert.match(envJson.error.stack, /RangeError: oor/);

  const valErr = await runCli(['--validate', '--include-stack', '-e', 'const = ;']);
  assert.equal(valErr.code, EXIT_CODES.PROGRAM_ERROR);
  const valJson = JSON.parse(valErr.stdout);
  assert.equal(valJson.error.name, 'SyntaxError');
  assert.equal(typeof valJson.error.stack, 'string');

  // Non-Error throw omits stack even with --include-stack
  const primErr = await runCli(['--include-stack', '-e', 'throw "plain"']);
  assert.equal(primErr.code, EXIT_CODES.PROGRAM_ERROR);
  assert.equal('stack' in JSON.parse(primErr.stdout).error, false);

  // MCP run_code({ includeStack: true }) includes stack while default omits it
  const srv = startMcpServer(['--catalog-limit', '0'], { CODEMODE_INCLUDE_STACK: '' });
  try {
    await srv.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    const r1 = await srv.request('tools/call', { name: 'run_code', arguments: { code: 'throw new Error("no-stack")' } });
    const e1 = JSON.parse(r1.result.content[0].text);
    assert.equal('stack' in e1.error, false);

    const r2 = await srv.request('tools/call', { name: 'run_code', arguments: { code: 'throw new Error("with-stack")', includeStack: true } });
    const e2 = JSON.parse(r2.result.content[0].text);
    assert.match(e2.error.stack, /Error: with-stack/);
  } finally {
    await srv.close();
  }
});

test('envelope stats reports toolCalls, turnsSaved, durationMs, and cumulative session stats in --serve-mcp', async () => {
  const mockSpec = `mock="${process.execPath}" "${MOCK}"`;

  // 0 tool calls => toolCalls: 0, turnsSaved: 0
  const zero = await runCli(['-e', 'return 42']);
  assert.equal(zero.code, EXIT_CODES.OK);
  const zeroEnv = JSON.parse(zero.stdout);
  assert.equal(zeroEnv.stats.toolCalls, 0);
  assert.equal(zeroEnv.stats.turnsSaved, 0);
  assert.equal(typeof zeroEnv.stats.durationMs, 'number');

  // 5 batched MCP calls => toolCalls: 5, turnsSaved: 4
  const batch = await runCli([
    '--mcp', mockSpec,
    '-e', 'const out = await mapBounded([1,2,3,4,5], 3, (id, _i, signal) => tools.mcp.mock.echo_item({ id }, { signal })); return out.length;',
  ]);
  assert.equal(batch.code, EXIT_CODES.OK, batch.stderr);
  const batchEnv = JSON.parse(batch.stdout);
  assert.equal(batchEnv.result, 5);
  assert.equal(batchEnv.stats.toolCalls, 5);
  assert.equal(batchEnv.stats.turnsSaved, 4);

  // --serve-mcp tracks per-run and cumulative session stats across runs
  const srv = startMcpServer(['--catalog-limit', '0', '--mcp', mockSpec]);
  try {
    await srv.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    const r1 = await srv.request('tools/call', {
      name: 'run_code',
      arguments: { code: 'return await mapBounded([1,2,3], 3, (id) => tools.mcp.mock.echo_item({ id }));', verbose: true },
    });
    const env1 = JSON.parse(r1.result.content[0].text);
    assert.equal(env1.stats.toolCalls, 3);
    assert.equal(env1.stats.turnsSaved, 2);
    // Los bloques de medición van siempre, con ceros cuando no se ahorró nada: condicionarlos a su
    // propio valor reintroducía la oscilación del punto fijo en el camino de --serve-mcp.
    // El ejecutor y `projectSessionStats` calculan el bloque de tokens cada uno: la atadura es que
    // los dos produzcan exactamente lo que dice la regla compartida.
    assert.deepEqual(env1.stats.tokens, tokenEstimate(env1.stats.context.avoidedChars));
    assert.deepEqual(env1.stats.session.tokens, tokenEstimate(env1.stats.session.context.avoidedChars));
    assert.deepEqual(env1.stats.session, {
      runs: 1,
      toolCalls: 3,
      turnsSaved: 2,
      context: { avoidedChars: 0 },
      tokens: { estimate: 0, charsPerToken: 4, method: 'chars/4' },
    });

    const r2 = await srv.request('tools/call', {
      name: 'run_code',
      arguments: { code: 'return await callTool("mcp.mock.echo_item", { id: 9 });', verbose: true },
    });
    const env2 = JSON.parse(r2.result.content[0].text);
    assert.equal(env2.stats.toolCalls, 1);
    assert.equal(env2.stats.turnsSaved, 0);
    assert.deepEqual(env2.stats.session, {
      runs: 2,
      toolCalls: 4,
      turnsSaved: 2,
      context: { avoidedChars: 0 },
      tokens: { estimate: 0, charsPerToken: 4, method: 'chars/4' },
    });

    // A run that moves no upstream bytes (no tool calls) must still count as exactly one run: the
    // session commit happens once, at the end, on every path. Committing early on the
    // upstreamChars === 0 branch counted those runs twice, so every later envelope inflated
    // `runs` from the second call onwards.
    const r3 = await srv.request('tools/call', { name: 'run_code', arguments: { code: 'return 1 + 1;', verbose: true } });
    const env3 = JSON.parse(r3.result.content[0].text);
    assert.equal(env3.stats.toolCalls, 0);
    assert.deepEqual(env3.stats.session, {
      runs: 3,
      toolCalls: 4,
      turnsSaved: 2,
      context: { avoidedChars: 0 },
      tokens: { estimate: 0, charsPerToken: 4, method: 'chars/4' },
    });

    // A second run with nothing from upstream exposes the corruption: the first one already left
    // the committed counter one ahead of the runs that really happened.
    const r4 = await srv.request('tools/call', { name: 'run_code', arguments: { code: 'return 2 + 2;', verbose: true } });
    const env4 = JSON.parse(r4.result.content[0].text);
    // A run that moves no upstream bytes publishes no measurement at all: without `context` there is
    // no token block to tie, and inventing one would publish a number nobody measured.
    assert.equal(env4.stats.context, undefined);
    assert.equal(env4.stats.tokens, undefined);
    assert.deepEqual(env4.stats.session.tokens, tokenEstimate(env4.stats.session.context.avoidedChars));
    assert.deepEqual(env4.stats.session, {
      runs: 4,
      toolCalls: 4,
      turnsSaved: 2,
      context: { avoidedChars: 0 },
      tokens: { estimate: 0, charsPerToken: 4, method: 'chars/4' },
    });
  } finally {
    await srv.close();
  }
});

test('skill_version frontmatter prevents false outdated drift and --doctor reports Windows direct entrypoint', () => {
  // All 4 packaged skills share unified CANONICAL_SKILL_VERSION from src/skills-source.mjs.
  assert.equal(parseSkillVersion(renderSkill('default')), CANONICAL_SKILL_VERSION);
  assert.equal(parseSkillVersion(renderSkill('commandcode')), CANONICAL_SKILL_VERSION);
  assert.equal(parseSkillVersion(renderSkill('antigravity')), CANONICAL_SKILL_VERSION);
  assert.equal(parseSkillVersion(renderSkill('pig')), CANONICAL_SKILL_VERSION);

  const fakeHome = mkdtempSync(join(tmpdir(), 'codemode-v010-skillver-'));
  try {
    const ccDir = join(fakeHome, '.commandcode', 'skills', 'mcp-code-mode');
    mkdirSync(ccDir, { recursive: true });
    const ccPath = join(ccDir, 'SKILL.md');
    // Same skill_version, slightly edited body => status: "drift" with contentDrift: true + fix (non-blocking under --skills error, blocking under --skills strict)
    writeFileSync(ccPath, `${renderSkill('commandcode')}\n<!-- local user note -->\n`, 'utf8');

    const report = runDoctor({ version: '0.10.5', homeDir: fakeHome, skillsPolicy: 'error' });
    assert.equal(report.ok, true);
    assert.equal(typeof report.entrypoint?.script, 'string');
    assert.match(report.entrypoint.script, /run\.mjs$/);
    assert.match(report.entrypoint.directCommand, /run\.mjs/);
    const ccEntry = report.skills.find((s) => s.target === 'commandcode');
    assert.equal(ccEntry.status, 'drift');
    assert.equal(ccEntry.skillVersion, CANONICAL_SKILL_VERSION);
    assert.equal(ccEntry.contentDrift, true);
    assert.match(ccEntry.fix, /--install-skill commandcode --force/);
    assert.equal(ccEntry.blocking, false);

    // --skills strict blocks on drift
    const strictReport = runDoctor({ version: '0.10.5', homeDir: fakeHome, skillsPolicy: 'strict' });
    assert.equal(strictReport.ok, false);
    const strictEntry = strictReport.skills.find((s) => s.target === 'commandcode');
    assert.equal(strictEntry.status, 'drift');
    assert.equal(strictEntry.contentDrift, true);
    assert.equal(strictEntry.blocking, true);
    assert.match(strictEntry.fix, /--install-skill commandcode --force/);

    // CLI parses --skills strict
    assert.equal(parseCliArgs(['--doctor', '--skills', 'strict']).skillsPolicy, 'strict');

    // Older skill_version: "1" => outdated
    writeFileSync(ccPath, '---\nname: mcp-code-mode\nskill_version: "1"\ndescription: old\n---\n# old\n', 'utf8');
    const oldReport = runDoctor({ version: '0.10.0', homeDir: fakeHome, skillsPolicy: 'error' });
    assert.equal(oldReport.ok, false);
    const oldEntry = oldReport.skills.find((s) => s.target === 'commandcode');
    assert.equal(oldEntry.status, 'outdated');
    assert.equal(oldEntry.skillVersion, '1');
    assert.equal(oldEntry.expectedSkillVersion, CANONICAL_SKILL_VERSION);
    assert.equal(oldEntry.blocking, true);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('McpHttpClient supports Streamable HTTP (JSON + SSE responses), session headers, DELETE close, and CLI --mcp URL', async () => {
  let sawAuth = null;
  let sawSessionOnCall = null;
  let sawDelete = false;
  const server = createServer((req, res) => {
    if (req.method === 'DELETE') {
      sawDelete = req.headers['mcp-session-id'] === 'sess-42';
      res.writeHead(204);
      res.end();
      return;
    }
    let body = '';
    req.on('data', (c) => { body += c.toString('utf8'); });
    req.on('end', () => {
      sawAuth = req.headers.authorization || sawAuth;
      const msg = JSON.parse(body);
      if (msg.method === 'server/discover') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not found' } }));
        return;
      }
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-42' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'http-mock', version: '1.0.0' } },
        }));
        return;
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'echo_http',
                description: 'Echo over Streamable HTTP',
                inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
              },
              {
                name: 'echo_sse',
                description: 'Echo via SSE response body',
                inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
              },
            ],
          },
        }));
        return;
      }
      if (msg.method === 'tools/call') {
        sawSessionOnCall = req.headers['mcp-session-id'];
        if (msg.params?.name === 'echo_sse') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(': keepalive\n\n');
          res.write(`event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: JSON.stringify({ via: 'sse', value: msg.params.arguments.value }) }] },
          })}\n\n`);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ via: 'json', value: msg.params.arguments.value }) }] },
        }));
      }
    });
  });

  const { url } = await listen(server);
  const mcpUrl = `${url}/mcp`;
  const dir = mkdtempSync(join(tmpdir(), 'codemode-v010-http-'));
  const cfgPath = join(dir, 'mcp.json');
  writeFileSync(cfgPath, JSON.stringify({
    mcpServers: {
      remote: { url: mcpUrl, headers: { Authorization: 'Bearer secret-token' } },
    },
  }), 'utf8');

  try {
    // Config + doctor check
    const loaded = loadMcpConfig(cfgPath);
    assert.equal(loaded.remote.url, mcpUrl);
    assert.equal(loaded.remote.transport, 'auto');
    const doc = runDoctor({ version: '0.10.0', mcpConfigPath: cfgPath, skillsPolicy: 'off' });
    assert.equal(doc.ok, true);
    assert.equal(doc.mcpConfig.servers[0].transport, 'auto');
    assert.equal(doc.mcpConfig.servers[0].found, true);

    // Bridge direct calls (both JSON and SSE response bodies)
    const bridge = createMcpBridge(loaded);
    const listed = await bridge.listAll();
    assert.equal(listed.length, 2);
    const rJson = await bridge.namespace.remote.echo_http({ value: 'hello' });
    assert.deepEqual(rJson, { via: 'json', value: 'hello' });
    const rSse = await bridge.namespace.remote.echo_sse({ value: 'streamed' });
    assert.deepEqual(rSse, { via: 'sse', value: 'streamed' });
    assert.equal(sawAuth, 'Bearer secret-token');
    assert.equal(sawSessionOnCall, 'sess-42');
    await bridge.closeAll();
    assert.equal(sawDelete, true);

    // Inline CLI --mcp "remote=http://..."
    const parsedInline = parseMcpInlineSpec(`remote=${mcpUrl}`);
    assert.equal(parsedInline.config.url, mcpUrl);
    const cliRun = await runCli([
      '--mcp', `remote=${mcpUrl}`,
      '-e', 'return await tools.mcp.remote.echo_http({ value: "from-cli" });',
    ]);
    assert.equal(cliRun.code, EXIT_CODES.OK, cliRun.stderr);
    const cliJson = JSON.parse(cliRun.stdout);
    assert.deepEqual(cliJson.result, { via: 'json', value: 'from-cli' });
    assert.equal(cliJson.stats.toolCalls, 1);
  } finally {
    await closeServer(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('McpHttpClient falls back automatically to legacy HTTP+SSE when POST returns 405', async () => {
  const sseClients = new Set();
  const server = createServer((req, res) => {
    if (req.url === '/sse' && req.method === 'POST') {
      res.writeHead(405, { Allow: 'GET' });
      res.end('Method Not Allowed');
      return;
    }
    if (req.url === '/sse' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      sseClients.add(res);
      res.write('event: endpoint\ndata: /messages\n\n');
      req.on('close', () => sseClients.delete(res));
      return;
    }
    if (req.url === '/messages' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c.toString('utf8'); });
      req.on('end', () => {
        const msg = JSON.parse(body);
        res.writeHead(202);
        res.end();
        if (msg.id === undefined) return;
        let result = {};
        if (msg.method === 'initialize') {
          result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'legacy-sse', version: '1.0.0' } };
        } else if (msg.method === 'tools/list') {
          result = { tools: [{ name: 'ping_sse', description: 'Legacy SSE tool', inputSchema: { type: 'object', properties: {} } }] };
        } else if (msg.method === 'tools/call') {
          result = { content: [{ type: 'text', text: JSON.stringify({ pong: true, name: msg.params.name }) }] };
        }
        const frame = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`;
        for (const client of sseClients) client.write(frame);
      });
    }
  });

  const { url } = await listen(server);
  const bridge = createMcpBridge({ legacy: { url: `${url}/sse`, transport: 'auto' } });
  try {
    const tools = await bridge.listAll();
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, 'mcp.legacy.ping_sse');
    const out = await bridge.namespace.legacy.ping_sse({});
    assert.deepEqual(out, { pong: true, name: 'ping_sse' });
  } finally {
    await bridge.closeAll();
    for (const c of sseClients) c.end();
    await closeServer(server);
  }
});

test('real GitHub+Filesystem catalog fixture exposes 42 authentic tools and collapses cleanly', async () => {
  const listRes = await runCli(['--mcp', `prod="${process.execPath}" "${REAL_CATALOG}"`, '--list-tools', '--all']);
  assert.equal(listRes.code, EXIT_CODES.OK, listRes.stderr);
  const payload = JSON.parse(listRes.stdout);
  assert.equal(payload.tools.length, 42);
  assert.ok(payload.tools.some((t) => t.name === 'mcp.prod.github_create_pull_request_review'));
  assert.ok(payload.tools.some((t) => t.name === 'mcp.prod.fs_edit_file'));
});

test('security and edge-case hardening: empty frontmatter, URL redaction, inline URL extra args, cross-origin redirect/SSE refusal', async () => {
  // Empty frontmatter must not scan into markdown body
  assert.equal(parseSkillVersion('---\n---\nskill_version: "2"\n---\n'), null);

  // URL redaction strips credentials and query values
  assert.equal(
    redactUrl('https://user:pass@api.example.com/mcp?api_key=secret123&mode=read'),
    'https://api.example.com/mcp?api_key=[REDACTED]&mode=[REDACTED] (auth redacted)',
  );

  // Inline --mcp URL rejects trailing CLI arguments instead of treating URL as stdio binary
  assert.throws(
    () => parseMcpInlineSpec('api=https://example.com/mcp --extra'),
    /does not accept extra CLI arguments/,
  );

  // loadMcpConfig accepts camelCase streamableHttp and rejects invalid header names
  const dir = mkdtempSync(join(tmpdir(), 'codemode-v010-sec-'));
  try {
    const validCfg = join(dir, 'ok.json');
    writeFileSync(validCfg, JSON.stringify({
      mcpServers: { remote: { url: 'https://example.com/mcp?token=abc', type: 'streamableHttp' } },
    }), 'utf8');
    const loaded = loadMcpConfig(validCfg);
    assert.equal(loaded.remote.transport, 'http');
    const doc = runDoctor({ version: '0.10.0', mcpConfigPath: validCfg, skillsPolicy: 'off' });
    assert.equal(doc.mcpConfig.servers[0].url, 'https://example.com/mcp?token=[REDACTED]');
    if (process.platform === 'win32') {
      assert.match(doc.entrypoint.powershellCommand, /^& /);
    }

    const badHeaderCfg = join(dir, 'bad-header.json');
    writeFileSync(badHeaderCfg, JSON.stringify({
      mcpServers: { remote: { url: 'https://example.com/mcp', headers: { 'Bad Header': 'x' } } },
    }), 'utf8');
    assert.throws(() => loadMcpConfig(badHeaderCfg), /invalid HTTP header name/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Cross-origin 302 redirect on Streamable HTTP is refused
  const redirectSrv = createServer((_req, res) => {
    res.writeHead(302, { Location: 'http://evil.invalid/steal' });
    res.end();
  });
  const { url: redirUrl } = await listen(redirectSrv);
  const redirBridge = createMcpBridge({ redir: { url: `${redirUrl}/mcp`, transport: 'http' } });
  try {
    await assert.rejects(() => redirBridge.getClient('redir').listTools(), /refusing cross-origin HTTP redirect/);
  } finally {
    await redirBridge.closeAll();
    await closeServer(redirectSrv);
  }

  // Cross-origin SSE event: endpoint followed by another event in the SAME chunk is refused immediately without dispatching the trailing event
  const evilSseSrv = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(
      'event: endpoint\ndata: http://evil.invalid/messages\n\n'
      + 'event: message\ndata: {"jsonrpc":"2.0","id":999,"result":{"hijacked":true}}\n\n',
    );
  });
  const { url: evilSseUrl } = await listen(evilSseSrv);
  const evilSseBridge = createMcpBridge({ evil: { url: `${evilSseUrl}/sse`, transport: 'sse' } });
  try {
    const evilClient = evilSseBridge.getClient('evil');
    let trailingDispatched = false;
    evilClient.pending.set(999, {
      toolName: 'mcp.evil.probe',
      resolve: () => { trailingDispatched = true; },
      reject: () => {},
      cleanup: () => {},
    });
    await assert.rejects(() => evilClient.listTools(), /refusing cross-origin SSE endpoint/);
    assert.equal(trailingDispatched, false);
  } finally {
    await evilSseBridge.closeAll();
    await closeServer(evilSseSrv);
  }

  // _initializeLegacy microtask guard: recycleIfNotReady() / close() aborting on the same tick as initialize resolves must not mark era='legacy'
  const raceBridge = createMcpBridge({ race: { url: 'http://127.0.0.1:1/mcp', transport: 'http' } });
  try {
    const raceClient = raceBridge.getClient('race');
    const ctrl = new AbortController();
    raceClient._request = async () => {
      ctrl.abort(new Error('recycled'));
      return { protocolVersion: '2025-11-25', serverInfo: { name: 'late', version: '1.0.0' } };
    };
    await assert.rejects(() => raceClient._initializeLegacy('mcp.race', { signal: ctrl.signal }), /aborted/);
    assert.equal(raceClient.era, null);
    assert.equal(raceClient.protocolVersion, null);
    assert.equal(raceClient.serverInfo, null);
  } finally {
    await raceBridge.closeAll();
  }
});

test('v0.10.1: --install-skill all installs, detects conflicts, and updates all known harnesses', async () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'codemode-install-all-'));
  try {
    // Seed detected harness home directories so --install-skill all targets all 4.
    for (const dir of ['.commandcode', '.gemini', '.pig', join('workspace', 'custom-skills')]) {
      mkdirSync(join(fakeHome, dir), { recursive: true });
    }
    // 1. Fresh install
    const first = installAllSkills({ homeDir: fakeHome });
    assert.equal(first.ok, true);
    assert.equal(first.target, 'all');
    assert.equal(first.results.length, 4);
    assert.deepEqual(first.results.map((r) => r.target), ['commandcode', 'antigravity', 'pig', 'muse']);
    assert.ok(first.results.every((r) => r.status === 'installed'));
    assert.equal(first.fix, undefined);

    // 2. Idempotent re-run via installSkill({ target: 'all' })
    const second = installSkill({ target: 'all', homeDir: fakeHome });
    assert.equal(second.ok, true);
    assert.ok(second.results.every((r) => r.status === 'up-to-date'));

    // 3. Conflict on one target without --force
    const cmdcPath = first.results[0].path;
    writeFileSync(cmdcPath, '---\nname: mcp-code-mode\nskill_version: "1"\n---\nold\n', 'utf8');
    const conflict = installSkill({ target: 'all', homeDir: fakeHome, force: false });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.results[0].status, 'conflict');
    assert.equal(conflict.results[1].status, 'up-to-date');
    assert.equal(conflict.results[2].status, 'up-to-date');
    assert.equal(conflict.fix, 'mcp-code-mode --install-skill all --force');

    // 4. Force update resolves conflict
    const forced = installSkill({ target: 'all', homeDir: fakeHome, force: true });
    assert.equal(forced.ok, true);
    assert.equal(forced.results[0].status, 'updated');
    assert.equal(forced.results[1].status, 'up-to-date');
    assert.equal(forced.results[2].status, 'up-to-date');
    assert.equal(forced.fix, undefined);

    // 5. CLI end-to-end --install-skill all with isolated HOME/USERPROFILE
    const cliHome = mkdtempSync(join(tmpdir(), 'codemode-install-all-cli-'));
    try {
      for (const dir of ['.commandcode', '.gemini', '.pig', join('workspace', 'custom-skills')]) {
        mkdirSync(join(cliHome, dir), { recursive: true });
      }
      const cliEnv = { HOME: cliHome, USERPROFILE: cliHome };
      const cliFirst = await runCli(['--install-skill', 'all'], cliEnv);
      assert.equal(cliFirst.code, EXIT_CODES.OK, cliFirst.stderr);
      const cliFirstJson = JSON.parse(cliFirst.stdout);
      assert.equal(cliFirstJson.ok, true);
      assert.equal(cliFirstJson.target, 'all');
      assert.equal(cliFirstJson.results.length, 4);
      assert.ok(cliFirstJson.results.every((r) => r.status === 'installed'));

      writeFileSync(cliFirstJson.results[0].path, '---\nname: mcp-code-mode\n---\nstale\n', 'utf8');
      const cliConflict = await runCli(['--install-skill', 'all'], cliEnv);
      assert.equal(cliConflict.code, EXIT_CODES.PROGRAM_ERROR);
      const cliConflictJson = JSON.parse(cliConflict.stdout);
      assert.equal(cliConflictJson.ok, false);
      assert.equal(cliConflictJson.results[0].status, 'conflict');
      assert.equal(cliConflictJson.fix, 'mcp-code-mode --install-skill all --force');

      const cliForced = await runCli(['--install-skill', 'all', '--force'], cliEnv);
      assert.equal(cliForced.code, EXIT_CODES.OK, cliForced.stderr);
      const cliForcedJson = JSON.parse(cliForced.stdout);
      assert.equal(cliForcedJson.ok, true);
      assert.equal(cliForcedJson.results[0].status, 'updated');
    } finally {
      rmSync(cliHome, { recursive: true, force: true });
    }

    // 6. Rejects --skill-path with all (both programmatically and via CLI)
    assert.throws(
      () => installSkill({ target: 'all', skillPath: join(fakeHome, 'custom.md'), homeDir: fakeHome }),
      /cannot be combined with --skill-path/,
    );
    assert.throws(
      () => parseCliArgs(['--install-skill', 'all', '--skill-path', join(fakeHome, 'custom.md')]),
      /cannot be combined with --skill-path/,
    );
    const badCli = await runCli(['--install-skill', 'all', '--skill-path', join(fakeHome, 'custom.md')]);
    assert.equal(badCli.code, EXIT_CODES.USAGE_ERROR);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('v0.10.1: --body-file executes top-level return body files, supports --validate, and handles errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-body-file-'));
  try {
    const bodyPath = join(dir, 'batch.js');
    // Include leading UTF-8 BOM to verify BOM stripping
    writeFileSync(
      bodyPath,
      '\uFEFFconst doubled = await mapBounded(args.nums, 2, async (n) => n * 2);\nreturn { sum: doubled.reduce((a, b) => a + b, 0), doubled };\n',
      'utf8',
    );

    const runRes = await runCli(['--body-file', bodyPath, '{"nums":[1,2,3]}'], { CODEMODE_OUT_DIR: dir });
    assert.equal(runRes.code, EXIT_CODES.OK, runRes.stderr);
    const runJson = JSON.parse(runRes.stdout);
    assert.equal(runJson.ok, true);
    assert.equal(runJson.program, 'batch.js');
    assert.deepEqual(runJson.result, { sum: 12, doubled: [2, 4, 6] });

    // --body-file=<path> equals syntax + --validate
    const valRes = await runCli([`--body-file=${bodyPath}`, '--validate'], { CODEMODE_OUT_DIR: dir });
    assert.equal(valRes.code, EXIT_CODES.OK, valRes.stderr);
    const valJson = JSON.parse(valRes.stdout);
    assert.equal(valJson.ok, true);
    assert.equal(valJson.valid, true);
    assert.equal(valJson.mode, 'body-file');
    assert.equal(valJson.syntax, 'body');
    assert.equal(valJson.program, 'batch.js');

    // Empty body file fails cleanly with exit 1
    const emptyPath = join(dir, 'empty.js');
    writeFileSync(emptyPath, '   \n', 'utf8');
    const emptyRes = await runCli(['--body-file', emptyPath], { CODEMODE_OUT_DIR: dir });
    assert.equal(emptyRes.code, EXIT_CODES.PROGRAM_ERROR);
    const emptyJson = JSON.parse(emptyRes.stdout);
    assert.equal(emptyJson.ok, false);
    assert.match(emptyJson.error.message, /body file is empty/);

    // Missing body file fails cleanly with exit 1
    const missingRes = await runCli(['--body-file', join(dir, 'nope.js')], { CODEMODE_OUT_DIR: dir });
    assert.equal(missingRes.code, EXIT_CODES.PROGRAM_ERROR);
    const missingJson = JSON.parse(missingRes.stdout);
    assert.equal(missingJson.ok, false);
    assert.match(missingJson.error.message, /ENOENT/);

    // Missing flag argument fails with exit 2
    const badUsage = await runCli(['--body-file']);
    assert.equal(badUsage.code, EXIT_CODES.USAGE_ERROR);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.10.4 / Paso 8: --list-tools --filter is supported and requires --list-tools', async () => {
  assert.equal(parseCliArgs(['--list-tools', '--filter', 'gh']).listFilter, 'gh');
  assert.equal(parseCliArgs(['--list-tools', '--filter=gh']).listFilter, 'gh');
  assert.equal(parseCliArgs(['--filter', 'gh', '--list-tools']).listFilter, 'gh');
  assert.throws(
    () => parseCliArgs(['--filter', 'gh']),
    /--filter requires --list-tools/,
  );

  const cliRes = await runCli(['--plugins', 'gh', '--list-tools', '--filter', 'prStatus']);
  assert.equal(cliRes.code, EXIT_CODES.OK, cliRes.stderr);
  const parsed = JSON.parse(cliRes.stdout);
  assert.ok(parsed.tools.some((t) => t.name === 'gh.prStatus'));
});

test('v0.10.4: spill.read() cross-CWD error prints active CODEMODE_OUT_DIR and hint', async () => {
  const dirA = mkdtempSync(join(tmpdir(), 'codemode-spill-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'codemode-spill-b-'));
  const dirC = join(dirB, 'never-created');
  try {
    const first = await runCli(['--always-spill', '-e', 'return { from: "A" };'], { CODEMODE_OUT_DIR: dirA });
    assert.equal(first.code, EXIT_CODES.OK, first.stderr);
    const spillPathA = JSON.parse(first.stdout).spill.path;

    // Existing outDir B rejects spill from dir A with actionable hint including dirB
    const fromB = await runCli(
      ['-e', 'return spill.read(args.p);', JSON.stringify({ p: spillPathA })],
      { CODEMODE_OUT_DIR: dirB },
    );
    assert.equal(fromB.code, EXIT_CODES.PROGRAM_ERROR);
    const msgB = JSON.parse(fromB.stdout).error.message;
    assert.match(msgB, /spill\.read path must stay inside CODEMODE_OUT_DIR/);
    assert.ok(msgB.includes(dirB), `expected error to include active outDir ${dirB}, got: ${msgB}`);
    assert.match(msgB, /set CODEMODE_OUT_DIR/);

    // Non-existent outDir C also reports containment hint instead of "no spill files found"
    const fromC = await runCli(
      ['-e', 'return spill.read(args.p);', JSON.stringify({ p: spillPathA })],
      { CODEMODE_OUT_DIR: dirC },
    );
    assert.equal(fromC.code, EXIT_CODES.PROGRAM_ERROR);
    const msgC = JSON.parse(fromC.stdout).error.message;
    assert.match(msgC, /spill\.read path must stay inside CODEMODE_OUT_DIR/);
    assert.ok(msgC.includes(dirC), `expected error to include active outDir ${dirC}, got: ${msgC}`);
    assert.match(msgC, /set CODEMODE_OUT_DIR/);

    // Non-existent outDir C still emits "no spill files found" for a filename inside dirC
    const missingInC = await runCli(
      ['-e', 'return spill.read("missing.json");'],
      { CODEMODE_OUT_DIR: dirC },
    );
    assert.equal(missingInC.code, EXIT_CODES.PROGRAM_ERROR);
    assert.match(JSON.parse(missingInC.stdout).error.message, /no spill files found/);

    // Setting CODEMODE_OUT_DIR to dirA succeeds
    const fromA = await runCli(
      ['-e', 'return spill.read(args.p).result;', JSON.stringify({ p: spillPathA })],
      { CODEMODE_OUT_DIR: dirA },
    );
    assert.equal(fromA.code, EXIT_CODES.OK, fromA.stderr);
    assert.deepEqual(JSON.parse(fromA.stdout).result, { from: 'A' });
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('v2.43 B1: spill.read/grep reads an absolute spill path from a sibling cwd under the user spill root', async () => {
  // realpathSync.native: Windows runners hand out an 8.3 short tmpdir (RUNNER~1) that the
  // JS realpathSync keeps, while the spill root resolves through native realpath to the
  // canonical long path, so the prefix check must compare native canonicals.
  const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), 'codemode-spill-root-')));
  const cwdA = join(scratch, 'project-a');
  const cwdB = join(scratch, 'project-b');
  mkdirSync(cwdA, { recursive: true });
  mkdirSync(cwdB, { recursive: true });
  const localAppData = join(scratch, 'localappdata');
  mkdirSync(localAppData, { recursive: true });
  // Isolate the default managed spill root: <LOCALAPPDATA>/mcp-code-mode/spills on Windows,
  // <tmpdir>/mcp-code-mode[-<uid>] elsewhere.
  const isolatedEnv = {
    CODEMODE_OUT_DIR: '',
    CODEMODE_SPILL_DIR: '',
    ...(process.platform === 'win32'
      ? { LOCALAPPDATA: localAppData }
      : { TMPDIR: scratch, TMP: scratch, TEMP: scratch }),
  };
  const runIn = (cwd, args, env = {}) => new Promise((resolveRun) => {
    const child = spawn(process.execPath, [RUNNER, ...args], {
      cwd,
      env: { ...process.env, ...isolatedEnv, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.stdin.end();
    child.on('close', (code) => resolveRun({ code, stdout, stderr }));
  });
  const norm = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  try {
    const written = await runIn(cwdA, ['--always-spill', '-e', 'return { from: "A", pad: "x".repeat(40) };']);
    assert.equal(written.code, EXIT_CODES.OK, written.stderr);
    const spillPath = JSON.parse(written.stdout).spill.path;
    assert.ok(
      norm(spillPath).startsWith(norm(scratch)),
      `expected spill under isolated root ${scratch}, got ${spillPath}`,
    );

    // A same-user spill written from project-a is readable from project-b by absolute path.
    const readFromB = await runIn(cwdB, [
      '-e',
      'return { from: spill.read(args.p).result.from, hits: spill.grep({ pattern: "from", path: args.p }).matches.length };',
      JSON.stringify({ p: spillPath }),
    ]);
    assert.equal(readFromB.code, EXIT_CODES.OK, readFromB.stdout);
    const readResult = JSON.parse(readFromB.stdout).result;
    assert.equal(readResult.from, 'A');
    assert.ok(readResult.hits >= 1);

    // Containment stays intact for relative paths, non-spill filenames, and files outside the spill root.
    const relative = await runIn(cwdB, [
      '-e',
      'return spill.read(args.p);',
      JSON.stringify({ p: join('..', 'project-a', basename(spillPath)) }),
    ]);
    assert.equal(relative.code, EXIT_CODES.PROGRAM_ERROR);
    assert.match(JSON.parse(relative.stdout).error.message, /must stay inside CODEMODE_OUT_DIR/);

    const outsideSpill = join(scratch, 'outside-2027-01-01T00-00-00-000Z-1-aaaaaaaa.json');
    writeFileSync(outsideSpill, '{"ok":true,"result":"nope"}', 'utf8');
    const outside = await runIn(cwdB, ['-e', 'return spill.read(args.p);', JSON.stringify({ p: outsideSpill })]);
    assert.equal(outside.code, EXIT_CODES.PROGRAM_ERROR);
    assert.match(JSON.parse(outside.stdout).error.message, /must stay inside CODEMODE_OUT_DIR/);

    const notSpill = await runIn(cwdB, [
      '-e',
      'return spill.read(args.p);',
      JSON.stringify({ p: join(cwdA, 'not-a-spill.json') }),
    ]);
    assert.equal(notSpill.code, EXIT_CODES.PROGRAM_ERROR);
    assert.match(JSON.parse(notSpill.stdout).error.message, /must stay inside CODEMODE_OUT_DIR/);

    // Security boundaries: extra nesting, non-12-hex hash dir, directory named like a spill, symlink.
    const spillDir = dirname(resolve(spillPath));
    const spillBase = basename(resolve(spillPath));
    const rejectPath = async (p, label) => {
      const res = await runIn(cwdB, ['-e', 'return spill.read(args.p);', JSON.stringify({ p })]);
      assert.equal(res.code, EXIT_CODES.PROGRAM_ERROR, `${label}: expected rejection, got ${res.stdout}`);
      assert.match(JSON.parse(res.stdout).error.message, /must stay inside CODEMODE_OUT_DIR/, label);
    };

    const nestedDir = join(spillDir, 'sub');
    mkdirSync(nestedDir, { recursive: true });
    const nestedSpill = join(nestedDir, spillBase);
    writeFileSync(nestedSpill, '{"ok":true,"result":"nested"}', 'utf8');
    await rejectPath(nestedSpill, 'extra nesting');

    const badHashDir = join(dirname(spillDir), 'not-a-cwd-hash');
    mkdirSync(badHashDir, { recursive: true });
    const badHashSpill = join(badHashDir, spillBase);
    writeFileSync(badHashSpill, '{"ok":true,"result":"hash"}', 'utf8');
    await rejectPath(badHashSpill, 'non-12-hex hash dir');

    const dirAsSpill = join(spillDir, 'dir-2027-01-01T00-00-00-000Z-1-bbbbbbbb.json');
    mkdirSync(dirAsSpill, { recursive: true });
    await rejectPath(dirAsSpill, 'directory named like a spill');

    const linkPath = join(spillDir, 'link-2027-01-01T00-00-00-000Z-1-cccccccc.json');
    let linked = false;
    try {
      symlinkSync(outsideSpill, linkPath, 'file');
      linked = true;
    } catch {
      linked = false; // symlink creation may be denied on unprivileged Windows
    }
    if (linked) await rejectPath(linkPath, 'symlinked spill file');

    // A permissive hash directory is rejected instead of repaired: a read never chmods anything.
    if (process.platform !== 'win32' && typeof process.getuid === 'function') {
      chmodSync(spillDir, 0o777);
      try {
        await rejectPath(spillPath, 'permissive spill directory');
        assert.equal(lstatSync(spillDir).mode & 0o777, 0o777, 'a rejected read must not chmod the directory');
      } finally {
        chmodSync(spillDir, 0o700);
      }
    }

    // A managed root replaced by a symlink to another directory must never widen containment.
    const spillRoot = dirname(spillDir);
    const movedRoot = join(scratch, 'moved-spill-root');
    const evilRoot = join(scratch, 'evil-spill-root');
    mkdirSync(join(evilRoot, basename(spillDir)), { recursive: true });
    const evilSpill = join(evilRoot, basename(spillDir), spillBase);
    writeFileSync(evilSpill, '{"ok":true,"result":"evil"}', 'utf8');
    renameSync(spillRoot, movedRoot);
    let rootLinked = false;
    try {
      symlinkSync(evilRoot, spillRoot, 'dir');
      rootLinked = true;
    } catch {
      rootLinked = false; // symlink creation may be denied on unprivileged Windows
    }
    try {
      if (rootLinked) await rejectPath(join(spillRoot, basename(spillDir), spillBase), 'symlinked managed spill root');
    } finally {
      if (rootLinked) rmSync(spillRoot, { force: true });
      renameSync(movedRoot, spillRoot);
    }

    // Rejected reads never modify the real spill bytes.
    assert.equal(JSON.parse(readFileSync(spillPath, 'utf8')).result.from, 'A');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('implicit spill.read() attaches actionable error.hint on failure, stays silent on success, and truncated hints include exact basename', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'codemode-v0105-spill-'));
  try {
    // 1. First spill: array result
    const first = await runCli(
      ['--always-spill', '-e', 'return [1, 2, 3];'],
      { CODEMODE_OUT_DIR: outDir },
    );
    assert.equal(first.code, EXIT_CODES.OK, first.stderr);
    const firstName = basename(JSON.parse(first.stdout).spill.path);

    // Small delay so mtimeMs / name clearly orders second after first
    await new Promise((r) => setTimeout(r, 25));

    // 2. Second spill (truncated): object result (different shape)
    const second = await runCli(
      ['-e', 'return { blob: "B".repeat(2000) };'],
      { CODEMODE_OUT_DIR: outDir, CODEMODE_MAX_OUTPUT_CHARS: '500' },
    );
    assert.equal(second.code, EXIT_CODES.OK, second.stderr);
    const secondEnv = JSON.parse(second.stdout);
    const secondName = basename(secondEnv.spill.path);
    assert.equal(secondEnv.truncated, true);
    assert.ok(
      secondEnv.hint.includes(`spill.read("${secondName}")`),
      `expected truncation hint to include exact basename, got: ${secondEnv.hint}`,
    );

    // Atomic write should leave no orphan .tmp.* files
    const dirEntries = readdirSync(outDir);
    assert.equal(dirEntries.some((f) => f.startsWith('.tmp.')), false);

    // 3. Implicit spill.read() fails on shape mismatch => error.hint names resolved file + recent sibling
    const failedImplicit = await runCli(
      ['-e', 'return spill.read().result.filter((x) => x > 1);'],
      { CODEMODE_OUT_DIR: outDir },
    );
    assert.equal(failedImplicit.code, EXIT_CODES.PROGRAM_ERROR);
    const failEnv = JSON.parse(failedImplicit.stdout);
    assert.equal(failEnv.error.name, 'TypeError');
    assert.equal(typeof failEnv.error.hint, 'string');
    assert.ok(failEnv.error.hint.includes(secondName), `expected hint to name ${secondName}, got: ${failEnv.error.hint}`);
    assert.ok(failEnv.error.hint.includes(firstName), `expected hint to list recent sibling ${firstName}, got: ${failEnv.error.hint}`);

    // 4. Explicit spill.read(name) failing does NOT attach implicit-spill hint
    const failedExplicit = await runCli(
      ['-e', 'return spill.read(args.name).result.filter((x) => x > 1);', JSON.stringify({ name: secondName })],
      { CODEMODE_OUT_DIR: outDir },
    );
    assert.equal(failedExplicit.code, EXIT_CODES.PROGRAM_ERROR);
    assert.equal(JSON.parse(failedExplicit.stdout).error.hint, undefined);

    // 5. Paginated implicit spill.read({ offset: 0 }) failing also attaches error.hint
    const failedPaginated = await runCli(
      ['-e', 'const page = spill.read({ offset: 0, maxChars: 20 }); return page.nonExistent.boom();'],
      { CODEMODE_OUT_DIR: outDir },
    );
    assert.equal(failedPaginated.code, EXIT_CODES.PROGRAM_ERROR);
    const pageFailEnv = JSON.parse(failedPaginated.stdout);
    assert.equal(pageFailEnv.error.name, 'TypeError');
    assert.ok(pageFailEnv.error.hint?.includes(secondName), `expected paginated implicit hint to name ${secondName}, got: ${pageFailEnv.error.hint}`);

    // 6. Implicit spill.read() succeeding has no hint noise
    const okImplicit = await runCli(
      ['-e', 'return spill.read().result.blob.length;'],
      { CODEMODE_OUT_DIR: outDir },
    );
    assert.equal(okImplicit.code, EXIT_CODES.OK, okImplicit.stderr);
    const okEnv = JSON.parse(okImplicit.stdout);
    assert.equal(okEnv.result, 2000);
    assert.equal(okEnv.hint, undefined);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('--serve-mcp truncated run_code hint names exact spill basename for read_spill', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'codemode-v0105-mcp-'));
  const srv = startMcpServer([], {
    CODEMODE_OUT_DIR: outDir,
    CODEMODE_MAX_OUTPUT_CHARS: '500',
  });
  try {
    await srv.request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'v0105-test', version: '1.0.0' },
    });
    const res = await srv.request('tools/call', {
      name: 'run_code',
      arguments: { code: 'return { blob: "X".repeat(2000) };' },
    });
    const env = JSON.parse(res.result.content[0].text);
    assert.equal(env.truncated, true);
    const expectedName = basename(env.spill.path);
    assert.ok(
      env.hint.includes(`read_spill({ name: "${expectedName}" })`),
      `expected MCP truncation hint to include exact basename, got: ${env.hint}`,
    );
  } finally {
    await srv.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('--serve-mcp truncated run_code keeps hint even with a very long spill path', async () => {
  const base = mkdtempSync(join(tmpdir(), 'codemode-longpath-'));
  const outDir = join(base, 'x'.repeat(40), 'y'.repeat(40));
  const srv = startMcpServer([], {
    CODEMODE_OUT_DIR: outDir,
    CODEMODE_MAX_OUTPUT_CHARS: '500',
  });
  try {
    await srv.request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'longpath-test', version: '1.0.0' },
    });
    const res = await srv.request('tools/call', {
      name: 'run_code',
      arguments: { code: 'return { blob: "X".repeat(2000) };' },
    });
    const env = JSON.parse(res.result.content[0].text);
    assert.equal(env.truncated, true);
    assert.ok(env.hint?.includes(`read_spill({ name: "${basename(env.spill.path)}" })`));
  } finally {
    await srv.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('loadMcpConfig honors disabled: true and normalizes Cline-style seconds timeout vs explicit timeoutMs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-v0106-cfg-'));
  try {
    const cfgPath = join(dir, 'mcp.json');
    writeFileSync(cfgPath, JSON.stringify({
      mcpServers: {
        clineStdio: { command: process.execPath, args: [MOCK], timeout: 120 },
        clineSubSecond: { command: process.execPath, args: [MOCK], timeout: 0.4 },
        msStdio: { command: process.execPath, args: [MOCK], timeout: 15000 },
        explicitMs: { command: process.execPath, args: [MOCK], timeout: 120, timeoutMs: 450 },
        clineHttp: { url: 'http://127.0.0.1:9999/mcp', timeout: 60 },
        explicitHttpMs: { url: 'http://127.0.0.1:9999/mcp', timeoutMs: 2500 },
        skippedActive: { command: process.execPath, args: [MOCK], disabled: true },
        'bad.disabled.alias': { disabled: true },
      },
    }), 'utf8');

    const loaded = loadMcpConfig(cfgPath);
    assert.deepEqual(Object.keys(loaded).sort(), [
      'clineHttp',
      'clineStdio',
      'clineSubSecond',
      'explicitHttpMs',
      'explicitMs',
      'msStdio',
    ]);
    assert.equal(loaded.clineStdio.timeout, 120000);
    assert.equal(loaded.clineSubSecond.timeout, 1000);
    assert.equal(loaded.msStdio.timeout, 15000);
    assert.equal(loaded.explicitMs.timeout, 450);
    assert.equal(loaded.clineHttp.timeout, 60000);
    assert.equal(loaded.explicitHttpMs.timeout, 2500);
    assert.equal('skippedActive' in loaded, false);
    assert.equal('bad.disabled.alias' in loaded, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--list-tools and --serve-mcp list_tools surface unavailableReasons alongside unavailable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-v0106-unavail-'));
  try {
    const hangScript = join(dir, 'hang-mcp.mjs');
    writeFileSync(hangScript, 'process.stdin.resume();\n', 'utf8');

    // 1. CLI --list-tools
    const cli = await runCli(
      ['--mcp', `hung=${process.execPath} "${hangScript}"`, '--list-tools'],
      { CODEMODE_CATALOG_TIMEOUT_MS: '1000' },
    );
    assert.equal(cli.code, EXIT_CODES.PROGRAM_ERROR);
    const cliPayload = JSON.parse(cli.stdout);
    assert.deepEqual(cliPayload.unavailable, ['hung']);
    assert.equal(typeof cliPayload.unavailableReasons?.hung, 'string');
    assert.match(cliPayload.unavailableReasons.hung, /timed out/i);
    assert.match(cliPayload.unavailableReasons.hung, /CODEMODE_CATALOG_TIMEOUT_MS/);

    // 2. --serve-mcp list_tools
    const srv = startMcpServer(
      ['--catalog-limit', '0', '--mcp', `hung=${process.execPath} "${hangScript}"`],
      { CODEMODE_CATALOG_TIMEOUT_MS: '1000' },
    );
    try {
      await srv.request('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'v0106-unavail', version: '1.0.0' },
      });
      const res = await srv.request('tools/call', { name: 'list_tools', arguments: {} });
      const payload = JSON.parse(res.result.content[0].text);
      assert.deepEqual(payload.unavailable, ['hung']);
      assert.equal(typeof payload.unavailableReasons?.hung, 'string');
      assert.match(payload.unavailableReasons.hung, /timed out/i);
    } finally {
      await srv.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--serve-mcp drains in-flight requests when piped NDJSON closes stdin immediately', async () => {
  const result = await new Promise((resolveRun) => {
    const child = spawn(process.execPath, [RUNNER, '--serve-mcp', '--catalog-limit', '0'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    const lines = [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pipe', version: '1' } },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'run_code',
          arguments: { code: 'await new Promise((r) => setTimeout(r, 40)); return { drained: true };' },
        },
      }),
    ].join('\n') + '\n';
    child.stdin.end(lines);
    child.on('close', (code) => resolveRun({ code, stdout, stderr }));
  });

  assert.equal(result.code, 0, result.stderr);
  const messages = result.stdout
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.equal(messages.length, 2, `expected 2 NDJSON responses, got ${messages.length}: ${result.stdout}`);
  assert.equal(messages[0].id, 1);
  assert.ok(messages[0].result?.protocolVersion);
  assert.equal(messages[1].id, 2);
  const env = JSON.parse(messages[1].result.content[0].text);
  assert.equal(env.ok, true);
  assert.deepEqual(env.result, { drained: true });
});

test('pruneSpillDir only removes stale atomic-write temps and explicit spill.read resets implicit hint', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'codemode-v0106-spill-'));
  try {
    // 1. Stale atomic-write temp is removed; unrelated .tmp.* file is preserved
    // Use a pid that is really gone so the orphan check never depends on the runner's pid space.
    const deadPid = await new Promise((resolveExit) => {
      const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
      child.on('exit', () => resolveExit(child.pid));
    });
    const ownStaleTmp = join(outDir, `.tmp.${deadPid}.0123456789ab`);
    const foreignTmp = join(outDir, '.tmp.other-tool.lock');
    writeFileSync(ownStaleTmp, 'partial', 'utf8');
    writeFileSync(foreignTmp, 'keep', 'utf8');
    const oldTime = new Date(Date.now() - 120_000);
    utimesSync(ownStaleTmp, oldTime, oldTime);
    utimesSync(foreignTmp, oldTime, oldTime);

    pruneSpillDir(outDir);
    assert.equal(existsSync(ownStaleTmp), false, 'stale codemode .tmp.<pid>.<12hex> should be pruned');
    assert.equal(existsSync(foreignTmp), true, 'unrelated .tmp.* file should not be touched');

    // 2. Implicit spill.read() succeeds, then explicit spill.read("missing.json") fails => no stale implicit hint
    const seed = await runCli(['--always-spill', '-e', 'return { ok: 1 };'], { CODEMODE_OUT_DIR: outDir });
    assert.equal(seed.code, EXIT_CODES.OK, seed.stderr);

    const mixed = await runCli(
      ['-e', 'spill.read(); return spill.read("does-not-exist.json");'],
      { CODEMODE_OUT_DIR: outDir },
    );
    assert.equal(mixed.code, EXIT_CODES.PROGRAM_ERROR);
    const mixedEnv = JSON.parse(mixed.stdout);
    assert.equal(mixedEnv.error.hint, undefined, `expected no stale implicit hint, got: ${mixedEnv.error.hint}`);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('CODEMODE_QUIET suppresses routine stderr summary while keeping errors', async () => {
  assert.equal(parseQuietEnv(undefined), false);
  assert.equal(parseQuietEnv('0'), false);
  assert.equal(parseQuietEnv('1'), true);
  assert.equal(parseQuietEnv('true'), true);
  assert.equal(parseQuietEnv('YES'), true);

  const loud = await runCli(['-e', 'return { ok: 1 };'], { CODEMODE_QUIET: '' });
  assert.equal(loud.code, EXIT_CODES.OK);
  assert.match(loud.stderr, /\[codemode\] v\d+\.\d+\.\d+ \d+ chars/);

  const quiet = await runCli(['-e', 'return { ok: 1 };'], { CODEMODE_QUIET: '1' });
  assert.equal(quiet.code, EXIT_CODES.OK);
  assert.equal(quiet.stderr, '');
  assert.deepEqual(JSON.parse(quiet.stdout).result, { ok: 1 });

  // Usage errors still write to stderr even when CODEMODE_QUIET=1
  const usageErr = await runCli(['--unknown-flag'], { CODEMODE_QUIET: '1' });
  assert.equal(usageErr.code, EXIT_CODES.USAGE_ERROR);
  assert.match(usageErr.stderr, /unknown flag/);
});

test('formatBoundedEnvelope preserves additive cancelled: true alongside error.kind', () => {
  const bigEnvelope = {
    ok: false,
    version: '0.10.6',
    program: 'run_code',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    logs: ['x'.repeat(2000)],
    error: { kind: 'exception', name: 'Error', message: 'run_code cancelled by client' },
    cancelled: true,
    stats: { toolCalls: 0, turnsSaved: 0, durationMs: 10 },
  };
  const outcome = {
    ok: false,
    cancelled: true,
    envelope: bigEnvelope,
    text: JSON.stringify(bigEnvelope),
    maxChars: 350,
    spillPath: '/tmp/run_code-cancelled.json',
  };
  const bounded = formatBoundedEnvelope(outcome);
  assert.equal(bounded.truncated, true);
  const parsed = JSON.parse(bounded.text);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.cancelled, true);
  assert.equal(parsed.error?.kind, 'exception');
});

test('formatBoundedEnvelope degradation chain: hint on success, error message preserved, always valid JSON', () => {
  const mk = (ok, maxChars, spillPath) => {
    const env = {
      ok,
      version: '0.10.11',
      program: 'run_code',
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:00:01.000Z',
      logs: ['x'.repeat(2000)],
      ...(ok ? {} : { error: { kind: 'exception', name: 'Error', message: 'BOOM_' + 'E'.repeat(1200) } }),
      stats: { toolCalls: 0, turnsSaved: 0, durationMs: 10 },
    };
    return { ok, envelope: env, text: JSON.stringify(env), maxChars, spillPath };
  };
  const hint = 'Truncated; page with read_spill({ name: "a.json" }).';
  const longPath = '/p/' + 'd'.repeat(120) + '/a.json';
  // success + long path + tight budget: hint survives via coreWithHint (budget includes the
  // additive envelope:"json" marker, so 380 leaves room for coreWithHint but not for richer forms)
  for (const max of [380, 500]) {
    const ok = formatBoundedEnvelope(mk(true, max, longPath), { hint });
    const parsed = JSON.parse(ok.text);
    assert.ok(ok.text.length <= max, `len ${ok.text.length} > ${max}`);
    assert.equal(parsed.hint, hint);
  }
  // error at 700: real message prefix retained, not the bare placeholder
  const err = formatBoundedEnvelope(mk(false, 700, '/tmp/a.json'), { hint });
  assert.ok(JSON.parse(err.text).error.message.startsWith('BOOM_'));
  // absurdly tight budget + long path: still valid JSON with spill path
  const tiny = formatBoundedEnvelope(mk(true, 200, longPath + longPath), { hint });
  assert.equal(JSON.parse(tiny.text).truncated, true);
  assert.equal(JSON.parse(tiny.text).spill.path, longPath + longPath);
  const tinyErr = JSON.parse(formatBoundedEnvelope(mk(false, 200, longPath + longPath), { hint }).text);
  assert.equal(tinyErr.ok, false);
  assert.equal(tinyErr.truncated, true);
  assert.equal(typeof tinyErr.error?.message, 'string');
  assert.equal(tinyErr.spill.path, longPath + longPath);
});

test('--serve-mcp list_tools scopes unavailable when filter targets a healthy alias prefix', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-v0107-list-scope-'));
  try {
    const hangScript = join(dir, 'hang-mcp.mjs');
    writeFileSync(hangScript, 'process.stdin.resume();\n', 'utf8');
    const srv = startMcpServer(
      [
        '--catalog-limit', '0',
        '--mcp', `good=${process.execPath} "${MOCK}"`,
        '--mcp', `hung=${process.execPath} "${hangScript}"`,
      ],
      { CODEMODE_CATALOG_TIMEOUT_MS: '1000' },
    );
    try {
      await srv.request('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'list-scope', version: '1.0.0' },
      });

      // Unfiltered reports hung as unavailable
      const allRes = await srv.request('tools/call', { name: 'list_tools', arguments: {} });
      const allPayload = JSON.parse(allRes.result.content[0].text);
      assert.deepEqual(allPayload.unavailable, ['hung']);
      assert.ok(allPayload.tools.some((t) => t.name.startsWith('mcp.good.')));

      // Non-alias substring filter still reports hung as unavailable (hung might have matching tools)
      const subRes = await srv.request('tools/call', { name: 'list_tools', arguments: { filter: 'echo' } });
      const subPayload = JSON.parse(subRes.result.content[0].text);
      assert.deepEqual(subPayload.unavailable, ['hung']);
      assert.ok(subPayload.tools.some((t) => t.name === 'mcp.good.echo_item'));

      // Explicit alias filter ("good" or "mcp.good") scopes unavailable to that alias only
      const scopedRes = await srv.request('tools/call', { name: 'list_tools', arguments: { filter: 'mcp.good' } });
      const scopedPayload = JSON.parse(scopedRes.result.content[0].text);
      assert.equal(scopedPayload.unavailable, undefined);
      assert.equal(scopedPayload.unavailableReasons, undefined);
      assert.ok(scopedPayload.tools.some((t) => t.name === 'mcp.good.echo_item'));
    } finally {
      await srv.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadMcpConfig accepts serverUrl/httpUrl and skips incomplete entries without aborting valid servers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-v0109-google-cfg-'));
  try {
    const cfgPath = join(dir, 'mcp.json');
    writeFileSync(cfgPath, JSON.stringify({
      mcpServers: {
        antigravityRemote: {
          serverUrl: '  https://antigravity.example.com/mcp  ',
          headers: { Authorization: 'Bearer ag-tok' },
        },
        geminiCliRemote: {
          httpUrl: 'https://gemini.example.com/mcp',
        },
        precedenceRemote: {
          url: 'https://primary.example.com/mcp',
          serverUrl: 'https://fallback.example.com/mcp',
        },
        incompleteEntry: {
          headers: { 'X-Only': '1' },
        },
        mockStdio: {
          command: process.execPath,
          args: [MOCK],
        },
      },
    }), 'utf8');

    const skipped = [];
    const loaded = loadMcpConfig(cfgPath, { onSkip: (entry) => skipped.push(entry) });
    assert.deepEqual(Object.keys(loaded).sort(), [
      'antigravityRemote',
      'geminiCliRemote',
      'mockStdio',
      'precedenceRemote',
    ]);
    assert.equal(loaded.antigravityRemote.url, 'https://antigravity.example.com/mcp');
    assert.equal(loaded.antigravityRemote.headers.Authorization, 'Bearer ag-tok');
    assert.equal(loaded.geminiCliRemote.url, 'https://gemini.example.com/mcp');
    assert.equal(loaded.precedenceRemote.url, 'https://primary.example.com/mcp');
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].alias, 'incompleteEntry');
    assert.match(skipped[0].reason, /serverUrl.*httpUrl/);

    // Specifying both command and serverUrl/httpUrl still throws
    const conflictCfg = join(dir, 'conflict.json');
    writeFileSync(conflictCfg, JSON.stringify({
      mcpServers: {
        both: { command: 'node', serverUrl: 'https://example.com/mcp' },
      },
    }), 'utf8');
    assert.throws(() => loadMcpConfig(conflictCfg), /cannot specify both "command" and "url"/);

    // Invalid serverUrl/httpUrl reports the actual source field name
    const badServerUrlCfg = join(dir, 'bad-server-url.json');
    writeFileSync(badServerUrlCfg, JSON.stringify({
      mcpServers: {
        badAg: { serverUrl: 'ftp://antigravity.example.com/mcp' },
      },
    }), 'utf8');
    assert.throws(() => loadMcpConfig(badServerUrlCfg), /MCP server "badAg" serverUrl/);

    const badHttpUrlCfg = join(dir, 'bad-http-url.json');
    writeFileSync(badHttpUrlCfg, JSON.stringify({
      mcpServers: {
        badGem: { httpUrl: 'ws://gemini.example.com/mcp' },
      },
    }), 'utf8');
    assert.throws(() => loadMcpConfig(badHttpUrlCfg), /MCP server "badGem" httpUrl/);

    // Doctor reports ok: false with hint when ALL entries are skipped (vacuous truth guard)
    const allSkippedCfg = join(dir, 'all-skipped.json');
    writeFileSync(allSkippedCfg, JSON.stringify({
      mcpServers: {
        typoOnly: { cmd: 'node', args: ['server.js'] },
      },
    }), 'utf8');
    const allSkippedDoc = runDoctor({ version: '0.10.9', mcpConfigPath: allSkippedCfg, skillsPolicy: 'off' });
    assert.equal(allSkippedDoc.ok, false);
    assert.equal(allSkippedDoc.mcpConfig.ok, false);
    assert.equal(allSkippedDoc.mcpConfig.servers.length, 0);
    assert.equal(allSkippedDoc.mcpConfig.skipped.length, 1);
    assert.equal(allSkippedDoc.mcpConfig.skipped[0].alias, 'typoOnly');
    assert.match(allSkippedDoc.mcpConfig.hint, /all MCP server entries were skipped/);

    // Doctor reports skipped entries without failing valid servers
    const doc = runDoctor({ version: '0.10.9', mcpConfigPath: cfgPath, skillsPolicy: 'off' });
    assert.equal(doc.ok, true);
    assert.equal(doc.mcpConfig.ok, true);
    assert.equal(doc.mcpConfig.servers.length, 4);
    assert.equal(doc.mcpConfig.skipped.length, 1);
    assert.equal(doc.mcpConfig.skipped[0].alias, 'incompleteEntry');

    // End-to-end CLI run with mixed config: valid stdio server works, incomplete entry warns on stderr
    const cliRun = await runCli([
      '--mcp-config', cfgPath,
      '-e', 'return await tools.mcp.mockStdio.echo_item({ id: 7, tag: "ok" });',
    ]);
    assert.equal(cliRun.code, EXIT_CODES.OK, cliRun.stderr);
    assert.match(cliRun.stderr, /skipping MCP server "incompleteEntry"/);
    const parsed = JSON.parse(cliRun.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.result.echoed, 7);
    assert.equal(parsed.result.tag, 'ok');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--doctor emits non-blocking hint suggesting --skills strict when drift is detected under error/warn policies', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'codemode-v0109-drift-hint-'));
  try {
    const ccDir = join(fakeHome, '.commandcode', 'skills', 'mcp-code-mode');
    mkdirSync(ccDir, { recursive: true });
    const rendered = renderSkill('commandcode');
    const pkgVer = parseSkillVersion(rendered);
    writeFileSync(
      join(ccDir, 'SKILL.md'),
      `${rendered}\n<!-- local edit -->\n`,
      'utf8',
    );

    const errReport = runDoctor({ version: pkgVer, homeDir: fakeHome, skillsPolicy: 'error' });
    assert.equal(errReport.ok, true);
    const errEntry = errReport.skills.find((s) => s.target === 'commandcode');
    assert.equal(errEntry.status, 'drift');
    assert.equal(errEntry.blocking, false);
    assert.match(errEntry.hint, /--skills strict/);

    const warnReport = runDoctor({ version: pkgVer, homeDir: fakeHome, skillsPolicy: 'warn' });
    assert.equal(warnReport.ok, true);
    const warnEntry = warnReport.skills.find((s) => s.target === 'commandcode');
    assert.equal(warnEntry.status, 'drift');
    assert.equal(warnEntry.blocking, false);
    assert.match(warnEntry.hint, /--skills strict/);

    const strictReport = runDoctor({ version: pkgVer, homeDir: fakeHome, skillsPolicy: 'strict' });
    assert.equal(strictReport.ok, false);
    const strictEntry = strictReport.skills.find((s) => s.target === 'commandcode');
    assert.equal(strictEntry.status, 'drift');
    assert.equal(strictEntry.blocking, true);
    assert.match(strictEntry.hint, /--skills error/);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('v0.10.10: --doctor marks URL MCP servers as reachable: "unchecked" (config validated, network not probed)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-v01010-doctor-'));
  const cfgPath = join(dir, 'mcp.json');
  writeFileSync(cfgPath, JSON.stringify({
    mcpServers: {
      remote: { serverUrl: 'http://127.0.0.1:9/mcp' },
      local: { command: process.execPath, args: ['-e', ''] },
    },
  }), 'utf8');
  try {
    const doc = runDoctor({ version: '0.10.10', mcpConfigPath: cfgPath, skillsPolicy: 'off' });
    const remote = doc.mcpConfig.servers.find((s) => s.alias === 'remote');
    const local = doc.mcpConfig.servers.find((s) => s.alias === 'local');
    assert.equal(remote.found, true);
    assert.equal(remote.reachable, 'unchecked');
    assert.equal('reachable' in local, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.10.10: file programs using an injected helper as a global get a run({ ... }) hint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-v01010-file-'));
  const programPath = join(dir, 'prog.mjs');
  writeFileSync(programPath, 'export default async function run() {\n  return await mapBounded([1, 2], 2, async (x) => x);\n}\n', 'utf8');
  try {
    const res = await runCli([programPath], { CODEMODE_OUT_DIR: dir });
    assert.notEqual(res.code, EXIT_CODES.OK);
    const env = JSON.parse(res.stdout);
    assert.equal(env.error.name, 'ReferenceError');
    assert.match(env.error.message, /run\(\{ mapBounded/);
    assert.match(env.error.message, /plain async bodies without import\/export/);

    // Same hint for inline code that uses ESM syntax (helpers are not globals there either)
    const esmInline = await runCli(['-e', 'export default async function run() { return await mapBounded([1], 1, async (x) => x); }'], { CODEMODE_OUT_DIR: dir });
    assert.match(JSON.parse(esmInline.stdout).error.message, /run\(\{ mapBounded/);

    // Plain -e body keeps globals: no false hint for unrelated identifiers
    const plain = await runCli(['-e', 'return notAHelper;'], { CODEMODE_OUT_DIR: dir });
    assert.doesNotMatch(JSON.parse(plain.stdout).error.message, /helpers are arguments/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.10.10: unfiltered --list-tools with a large catalog emits a stderr narrowing hint (stdout JSON unchanged)', async () => {
  const BIG = resolve('test/fixtures/big-catalog-mcp-server.mjs');
  const spec = `big="${process.execPath}" "${BIG}" 30`;
  const unfiltered = await runCli(['--mcp', spec, '--list-tools'], { CODEMODE_QUIET: '' });
  assert.equal(unfiltered.code, EXIT_CODES.OK);
  assert.equal(JSON.parse(unfiltered.stdout).tools.length, 30);
  assert.match(unfiltered.stderr, /list-tools: 30 tools; narrow with --list-tools <filter>/);

  const filtered = await runCli(['--mcp', spec, '--list-tools', 'tool_1'], { CODEMODE_QUIET: '' });
  assert.equal(filtered.code, EXIT_CODES.OK);
  assert.ok(Array.isArray(JSON.parse(filtered.stdout).tools));
  assert.doesNotMatch(filtered.stderr, /narrow with/);

  const quiet = await runCli(['--mcp', spec, '--list-tools'], { CODEMODE_QUIET: '1' });
  assert.equal(quiet.code, EXIT_CODES.OK);
  assert.equal(JSON.parse(quiet.stdout).tools.length, 30);
  assert.doesNotMatch(quiet.stderr, /narrow with/);
});

test('v0.10.12: shell-split plugin CSV suggests quoting and unknown tool methods list valid keys', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cmdc-nits-'));
  try {
    const split = await runCli(['--plugins', 'gh engram', '-e', 'return 1'], { CODEMODE_OUT_DIR: dir });
    assert.equal(split.code, EXIT_CODES.USAGE_ERROR);
    assert.match(split.stderr, /unknown plugin: gh engram/);
    assert.match(split.stderr, /quote it: --plugins "gh,engram"/);

    const unknown = await runCli(
      ['--plugins', 'gh', '-e', 'return tools.gh.pr_status({ repo: "a/b", number: 1 });'],
      { CODEMODE_OUT_DIR: dir },
    );
    assert.equal(unknown.code, EXIT_CODES.PROGRAM_ERROR);
    const message = JSON.parse(unknown.stdout).error.message;
    assert.match(message, /tools\.gh\.pr_status does not exist; available: /);
    assert.match(message, /prStatus/);

    const bracket = await runCli(
      ['--plugins', 'gh', '-e', 'return tools.gh["pr_status"]({ repo: "a/b", number: 1 });'],
      { CODEMODE_OUT_DIR: dir },
    );
    assert.match(JSON.parse(bracket.stdout).error.message, /tools\.gh\.pr_status does not exist/);

    const valid = await runCli(['--plugins', 'gh', '-e', 'return typeof tools.gh.prStatus;'], { CODEMODE_OUT_DIR: dir });
    assert.equal(valid.code, EXIT_CODES.OK);
    assert.equal(JSON.parse(valid.stdout).result, 'function');

    // Inherited object properties must not be mistaken for plugin names.
    const inherited = await runCli(['--plugins', 'toString', '-e', 'return 1'], { CODEMODE_OUT_DIR: dir });
    assert.equal(inherited.code, EXIT_CODES.USAGE_ERROR);
    assert.match(inherited.stderr, /unknown plugin: toString/);

    // No MCP servers configured: no truncated "available: " hint.
    const noMcp = await runCli(['-e', 'return tools.mcp.foo();'], { CODEMODE_OUT_DIR: dir });
    const noMcpMessage = JSON.parse(noMcp.stdout).error.message;
    assert.doesNotMatch(noMcpMessage, /available:\s*$/);
    assert.doesNotMatch(noMcpMessage, /does not exist/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('McpHttpClient speaks MCP 2026-07-28 stateless HTTP: Mcp-Method/Mcp-Name headers, x-mcp-header bindings, header-mismatch retry', async () => {
  const MODERN = '2026-07-28';
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c.toString('utf8'); });
    req.on('end', () => {
      const msg = JSON.parse(body);
      seen.push({ method: msg.method, mcpMethod: req.headers['mcp-method'], mcpName: req.headers['mcp-name'] });
      // This server only speaks the stateless revision: every request needs Mcp-Method.
      if (!req.headers['mcp-method']) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32020, message: 'Missing required Mcp-Method header.' } }));
        return;
      }
      if (msg.params?._meta?.['io.modelcontextprotocol/protocolVersion'] !== MODERN) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32022, message: 'Unsupported protocol version', data: { supported: [MODERN] } } }));
        return;
      }
      if (msg.method === 'server/discover') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { supportedVersions: [MODERN], capabilities: { tools: {} } } })}\n\n`);
        return;
      }
      if (msg.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [{
              name: 'lookup',
              description: 'Lookup with a header-mirrored argument',
              inputSchema: {
                type: 'object',
                properties: { tenant: { type: 'string', 'x-mcp-header': 'X-Tenant' } },
              },
            }],
          },
        }));
        return;
      }
      if (msg.method === 'tools/call') {
        // The server mirrors the annotated argument into a header and checks both sides agree.
        if (req.headers['mcp-param-x-tenant'] !== msg.params.arguments.tenant) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32020, message: 'Mcp-Param-X-Tenant header does not match body' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, tenant: msg.params.arguments.tenant }) }] },
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  const { url } = await listen(server);
  const bridge = createMcpBridge({ stateless: { url: `${url}/mcp`, transport: 'http' } });
  try {
    const client = bridge.getClient('stateless');
    const tools = await client.listTools({});
    assert.deepEqual(tools.map((t) => t.rawName), ['lookup']);

    const out = await client.callTool('lookup', { tenant: 'acme' });
    assert.equal(out.tenant, 'acme');

    const call = seen.find((s) => s.method === 'tools/call');
    assert.equal(call.mcpMethod, 'tools/call');
    assert.equal(call.mcpName, 'lookup');
    // Every request on the stateless revision carries its Mcp-Method, discover included.
    assert.ok(seen.every((s) => typeof s.mcpMethod === 'string'));
  } finally {
    await bridge.closeAll();
    await closeServer(server);
  }
});

// A stateless 2026-07-28 server may report a JSON-RPC error with a non-2xx HTTP status
// instead of HTTP 200 + error body. The client keys every negotiation and retry decision on
// err.code, so the code has to survive the transport layer.
function modernStatelessServer({ onCall, supportedVersions = ['2026-07-28'], errorStatus = 400, listDelayMs = 0 }) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c.toString('utf8'); });
    req.on('end', () => {
      const msg = JSON.parse(body);
      seen.push({ method: msg.method, tenant: req.headers['mcp-param-x-tenant'] });
      const send = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...payload }));
      };
      const version = msg.params?._meta?.['io.modelcontextprotocol/protocolVersion'];
      if (msg.method === 'server/discover' && !supportedVersions.includes(version)) {
        return send(errorStatus, { error: { code: -32022, message: 'Unsupported protocol version', data: { supported: supportedVersions } } });
      }
      if (msg.method === 'server/discover') {
        return send(200, { result: { supportedVersions, capabilities: { tools: {} } } });
      }
      if (msg.method === 'tools/list') {
        const reply = () => send(200, { result: { tools: onCall.tools } });
        if (listDelayMs > 0) setTimeout(reply, listDelayMs);
        else reply();
        return;
      }
      if (msg.method === 'tools/call') {
        return onCall.handle(msg, req, send);
      }
      res.writeHead(404);
      res.end();
    });
  });
  return { server, seen };
}

test('cold tools/call rejected with -32020 in an HTTP 400 body re-lists tools once and retries', async () => {
  let calls = 0;
  const { server, seen } = modernStatelessServer({
    onCall: {
      tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: { tenant: { type: 'string', 'x-mcp-header': 'X-Tenant' } } } }],
      handle: (msg, req, send) => {
        calls += 1;
        if (calls === 1) {
          return send(400, { error: { code: -32020, message: 'Mcp-Param-X-Tenant header does not match body' } });
        }
        return send(200, { result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, tenant: msg.params.arguments.tenant }) }] } });
      },
    },
  });
  const { url } = await listen(server);
  const bridge = createMcpBridge({ cold: { url: `${url}/mcp`, transport: 'http' } });
  try {
    const client = bridge.getClient('cold');
    // No listTools() first: this is the CLI cold path, where err.code decides everything.
    const out = await client.callTool('lookup', { tenant: 'acme' });
    assert.equal(out.tenant, 'acme');
    assert.equal(calls, 2, 'the failed call is retried exactly once');
    assert.equal(seen.filter((s) => s.method === 'tools/list').length, 1, 'the retry re-lists once');
    assert.equal(seen.filter((s) => s.method === 'tools/call')[1].tenant, 'acme', 'the retry carries the mirrored header');
  } finally {
    await bridge.closeAll();
    await closeServer(server);
  }
});

test('a persistent -32020 stops after one retry and keeps the JSON-RPC code on the error', async () => {
  const { server, seen } = modernStatelessServer({
    onCall: {
      tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: { tenant: { type: 'string', 'x-mcp-header': 'X-Tenant' } } } }],
      handle: (msg, req, send) => send(400, { error: { code: -32020, message: 'still wrong' } }),
    },
  });
  const { url } = await listen(server);
  const bridge = createMcpBridge({ stubborn: { url: `${url}/mcp`, transport: 'http' } });
  try {
    const client = bridge.getClient('stubborn');
    await assert.rejects(() => client.callTool('lookup', { tenant: 'acme' }), (err) => {
      assert.equal(err.code, -32020, 'the JSON-RPC code survives the HTTP 400 body');
      // Composed message: the HTTP status and the method stay visible ("Bad Request" alone is
      // useless to a log or a model), and the raw server text travels in err.rpcMessage.
      assert.equal(err.message, 'MCP HTTP 400 for "tools/call" (JSON-RPC -32020): still wrong');
      assert.equal(err.rpcMessage, 'still wrong');
      assert.equal(err.httpStatus, 400);
      return true;
    });
    assert.equal(seen.filter((s) => s.method === 'tools/call').length, 2, 'no loop: one call, one retry');
  } finally {
    await bridge.closeAll();
    await closeServer(server);
  }
});

test('a -32020 with unchanged headers rethrows the first error without a duplicate request', async () => {
  const { server, seen } = modernStatelessServer({
    onCall: {
      // No x-mcp-header annotation: a re-list cannot change the headers, so the retry would be identical.
      tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: { tenant: { type: 'string' } } } }],
      handle: (msg, req, send) => send(400, { error: { code: -32020, message: 'unfixable' } }),
    },
  });
  const { url } = await listen(server);
  const bridge = createMcpBridge({ stuck: { url: `${url}/mcp`, transport: 'http' } });
  try {
    const client = bridge.getClient('stuck');
    await assert.rejects(() => client.callTool('lookup', { tenant: 'acme' }), (err) => err.code === -32020);
    assert.equal(seen.filter((s) => s.method === 'tools/call').length, 1, 'the doomed request is not sent twice');
  } finally {
    await bridge.closeAll();
    await closeServer(server);
  }
});

test('a -32022 in an HTTP 200 body drives the protocol-version fallback', async () => {
  // Conforming stateless servers answer a JSON-RPC error with 200 OK and an error body: the transport
  // sets no httpStatus, so a numeric-4xx-only guard made this path dead code.
  const { server } = modernStatelessServer({
    supportedVersions: ['2026-09-15'],
    errorStatus: 200,
    onCall: { tools: [], handle: (msg, req, send) => send(200, { result: { content: [] } }) },
  });
  const { url } = await listen(server);
  const bridge = createMcpBridge({ newer200: { url: `${url}/mcp`, transport: 'http' } });
  try {
    const client = bridge.getClient('newer200');
    assert.deepEqual(await client.listTools({}), []);
    assert.equal(client.era, 'modern');
    assert.equal(client.protocolVersion, '2026-09-15', 'the version in the 200 body is adopted');
  } finally {
    await bridge.closeAll();
    await closeServer(server);
  }
});

test('cold tools/call rejected with -32020 in an HTTP 200 body re-lists tools once and retries', async () => {
  let calls = 0;
  const { server, seen } = modernStatelessServer({
    onCall: {
      tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: { tenant: { type: 'string', 'x-mcp-header': 'X-Tenant' } } } }],
      handle: (msg, req, send) => {
        calls += 1;
        if (calls === 1) {
          return send(200, { error: { code: -32020, message: 'Mcp-Param-X-Tenant header does not match body' } });
        }
        return send(200, { result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, tenant: msg.params.arguments.tenant }) }] } });
      },
    },
  });
  const { url } = await listen(server);
  const bridge = createMcpBridge({ cold200: { url: `${url}/mcp`, transport: 'http' } });
  try {
    const client = bridge.getClient('cold200');
    const out = await client.callTool('lookup', { tenant: 'acme' });
    assert.equal(out.tenant, 'acme');
    assert.equal(calls, 2, 'the failed call is retried exactly once');
    assert.equal(seen.filter((s) => s.method === 'tools/list').length, 1, 'the retry re-lists once');
    assert.equal(seen.filter((s) => s.method === 'tools/call')[1].tenant, 'acme', 'the retry carries the mirrored header');
  } finally {
    await bridge.closeAll();
    await closeServer(server);
  }
});

test('aborting one caller of a shared tools/list does not cancel the other', async () => {
  // Single-flight must share the promise, not the first caller's signal: with the signal shared, the
  // abort of whichever caller started the listing used to kill the request every other caller needs.
  const { server } = modernStatelessServer({
    listDelayMs: 150,
    onCall: { tools: [{ name: 'lookup', inputSchema: { type: 'object' } }], handle: (msg, req, send) => send(200, { result: { content: [] } }) },
  });
  const { url } = await listen(server);
  const bridge = createMcpBridge({ shared: { url: `${url}/mcp`, transport: 'http' } });
  try {
    const client = bridge.getClient('shared');
    const ctrl = new AbortController();
    const first = client.listTools({ signal: ctrl.signal });
    const second = client.listTools({});
    setTimeout(() => ctrl.abort(), 20);
    await assert.rejects(() => first, (err) => /aborted/.test(String(err?.message)), 'the aborted caller fails with its own signal');
    const tools = await second;
    assert.deepEqual(tools.map((t) => t.rawName), ['lookup'], 'the surviving caller still gets the listing');
  } finally {
    await bridge.closeAll();
    await closeServer(server);
  }
});

test('a tool already demoted by a concurrent caller is rejected without a second listing', async () => {
  // Cold callers have no cached bindings, so their signature is '' both before the request and at the
  // catch: the fast path cannot tell that the cache never had anything. Without an explicit
  // `invalidTools` check at the top of the catch, that caller fires a redundant tools/list whose only
  // outcome is the exclusion it could already have thrown.
  let listed = 0;
  const { server, seen } = modernStatelessServer({
    onCall: {
      get tools() {
        listed += 1;
        // First listing: a plain, valid tool with no header bindings. Later listings: the annotation
        // became invalid, so the tool is demoted while `toolHeaders` stays empty.
        return listed === 1
          ? [{ name: 'lookup', inputSchema: { type: 'object', properties: { tenant: { type: 'string' } } } }]
          : [{ name: 'lookup', inputSchema: { type: 'object', properties: { tenant: { type: 'string', 'x-mcp-header': 'not a header!' } } } }];
      },
      handle: (msg, req, send) => {
        // Both cold calls are rejected before any listing happened.
        if (seen.filter((s) => s.method === 'tools/call').length === 2) {
          return setTimeout(() => send(400, { error: { code: -32020, message: 'cold' } }), 100);
        }
        return send(400, { error: { code: -32020, message: 'cold' } });
      },
    },
  });
  const { url } = await listen(server);
  const bridge = createMcpBridge({ demoted: { url: `${url}/mcp`, transport: 'http' } });
  try {
    const client = bridge.getClient('demoted');
    await client.listTools();
    const results = await Promise.allSettled([
      client.callTool('lookup', { tenant: 'acme' }),
      client.callTool('lookup', { tenant: 'globex' }),
    ]);
    for (const r of results) {
      assert.equal(r.status, 'rejected');
      assert.match(String(r.reason?.message), /Excluded MCP tool "lookup"/);
    }
    assert.equal(
      seen.filter((s) => s.method === 'tools/list').length,
      2,
      'the prime plus a single re-list: the demoted tool must not trigger another',
    );
  } finally {
    await bridge.closeAll();
    await closeServer(server);
  }
});

test('a 40 KiB JSON-RPC error message is capped inside err.message and kept whole in err.rpcMessage', async () => {
  const { server } = modernStatelessServer({
    onCall: {
      tools: [],
      handle: (msg, req, send) => send(400, { error: { code: -32603, message: 'X'.repeat(40000) } }),
    },
  });
  const { url } = await listen(server);
  const bridge = createMcpBridge({ bigmsg: { url: `${url}/mcp`, transport: 'http' } });
  try {
    const client = bridge.getClient('bigmsg');
    await assert.rejects(() => client.callTool('lookup', {}), (err) => {
      assert.ok(err.message.length < 2000, `err.message must stay small, got ${err.message.length}`);
      assert.match(err.message, /^MCP HTTP 400 for "tools\/call" \(JSON-RPC -32603\): X+/);
      assert.equal(err.rpcMessage.length, 40000, 'the raw server text stays available verbatim');
      // The envelope the model reads is built from normalizeError, which whitelists its fields: the
      // 40 KiB copy must never leak through to stdout just because it lives on the error object.
      const payload = normalizeError(err);
      assert.equal(Object.hasOwn(payload, 'rpcMessage'), false, 'the envelope must not serialize rpcMessage');
      assert.ok(JSON.stringify(payload).length < 2000, 'the serialized error payload must stay small');
      return true;
    });
  } finally {
    await bridge.closeAll();
    await closeServer(server);
  }
});

test('an empty JSON-RPC error message leaves no dangling colon in err.message', async () => {
  const { server } = modernStatelessServer({
    onCall: {
      tools: [],
      handle: (msg, req, send) => send(400, { error: { code: -32603, message: '' } }),
    },
  });
  const { url } = await listen(server);
  const bridge = createMcpBridge({ emptymsg: { url: `${url}/mcp`, transport: 'http' } });
  try {
    const client = bridge.getClient('emptymsg');
    await assert.rejects(() => client.callTool('lookup', {}), (err) => {
      assert.equal(err.message, 'MCP HTTP 400 for "tools/call" (JSON-RPC -32603)');
      return true;
    });
  } finally {
    await bridge.closeAll();
    await closeServer(server);
  }
});

test('a -32022 in an HTTP 400 body drives the protocol-version fallback', async () => {
  const { server } = modernStatelessServer({
    supportedVersions: ['2026-09-15'],
    onCall: { tools: [], handle: (msg, req, send) => send(200, { result: { content: [] } }) },
  });
  const { url } = await listen(server);
  const bridge = createMcpBridge({ newer: { url: `${url}/mcp`, transport: 'http' } });
  try {
    const client = bridge.getClient('newer');
    assert.deepEqual(await client.listTools({}), []);
    assert.equal(client.era, 'modern');
    assert.equal(client.protocolVersion, '2026-09-15', 'the version advertised in the 400 body is adopted');
  } finally {
    await bridge.closeAll();
    await closeServer(server);
  }
});

test('one tool with an invalid x-mcp-header does not cost the server its other tools', async () => {
  const { server } = modernStatelessServer({
    onCall: {
      tools: [
        { name: 'broken', inputSchema: { type: 'object', properties: { tenant: { type: 'string', 'x-mcp-header': 'not a header!' } } } },
        { name: 'lookup', inputSchema: { type: 'object', properties: { tenant: { type: 'string', 'x-mcp-header': 'X-Tenant' } } } },
      ],
      handle: (msg, req, send) => send(200, { result: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] } }),
    },
  });
  const { url } = await listen(server);
  const bridge = createMcpBridge({ mixed: { url: `${url}/mcp`, transport: 'http' } });
  try {
    const client = bridge.getClient('mixed');
    const tools = await client.listTools({});
    assert.deepEqual(tools.map((t) => t.rawName), ['broken', 'lookup'], 'both tools stay listed');
    await assert.rejects(() => client.callTool('broken', { tenant: 'acme' }), /Excluded MCP tool "broken"/);
    const out = await client.callTool('lookup', { tenant: 'acme' });
    assert.equal(out.ok, true, 'the healthy tool keeps working');
  } finally {
    await bridge.closeAll();
    await closeServer(server);
  }
});

test('two cold concurrent calls rejected with -32020 both succeed and list tools exactly once', async () => {
  // The stateless server refuses any call whose Mcp-Param-* header does not mirror the body, which is
  // the exact shape of the cold `mapBounded` fan-out. The mock is strict on purpose: a mock that only
  // rejected the first request and then returned 200 to everything used to pass even with `sentSignature`
  // read after the await, because the second call never entered the retry path at all.
  let calls = 0;
  const { server, seen } = modernStatelessServer({
    onCall: {
      tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: { tenant: { type: 'string', 'x-mcp-header': 'X-Tenant' } } } }],
      handle: (msg, req, send) => {
        calls += 1;
        const mismatch = req.headers['mcp-param-x-tenant'] !== msg.params.arguments.tenant;
        if (!mismatch) {
          return send(200, { result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, tenant: msg.params.arguments.tenant }) }] } });
        }
        const reject = () => send(400, { error: { code: -32020, message: 'Mcp-Param-X-Tenant header does not match body' } });
        // The second rejection is delayed on purpose: that way its catch runs after the first caller
        // has already refreshed the cache, which is the only window where reading the header signature
        // after the await changes the outcome (it would see "nothing changed" and re-list again).
        if (calls === 2) setTimeout(reject, 100);
        else reject();
      },
    },
  });
  const { url } = await listen(server);
  const bridge = createMcpBridge({ fanout: { url: `${url}/mcp`, transport: 'http' } });
  try {
    const client = bridge.getClient('fanout');
    // Both go out before any listing happened. With `before` measured after the await, the second
    // call would read the cache the first one already refreshed and never retry.
    const [a, b] = await Promise.all([
      client.callTool('lookup', { tenant: 'acme' }),
      client.callTool('lookup', { tenant: 'globex' }),
    ]);
    assert.deepEqual([a.tenant, b.tenant], ['acme', 'globex']);
    assert.equal(
      seen.filter((s) => s.method === 'tools/list').length,
      1,
      'the re-list is single-flight: one tools/list for both callers',
    );
    // Two cold rejections + two retries: the second caller must actually replay, not just ride along
    // on the 200 the old mock handed out for free.
    assert.equal(seen.filter((s) => s.method === 'tools/call').length, 4, 'both callers are rejected once and retried once');
    assert.equal(
      seen.filter((s) => s.method === 'tools/call' && s.tenant === undefined).length,
      2,
      'both cold calls go out without the mirrored header',
    );
  } finally {
    await bridge.closeAll();
    await closeServer(server);
  }
});

test('a tool that loses its annotation after the re-list is excluded instead of being called again', async () => {
  let listed = 0;
  let calls = 0;
  const { server, seen } = modernStatelessServer({
    onCall: {
      // First listing: a valid binding. Every later listing: the annotation became invalid, so the
      // tool is excluded while `toolHeaders` has an entry from the first listing still in flight.
      get tools() {
        listed += 1;
        return [{
          name: 'lookup',
          inputSchema: {
            type: 'object',
            properties: {
              tenant: listed === 1
                ? { type: 'string', 'x-mcp-header': 'X-Tenant' }
                : { type: 'string', 'x-mcp-header': 'not a header!' },
            },
          },
        }];
      },
      handle: (msg, req, send) => {
        calls += 1;
        return send(400, { error: { code: -32020, message: 'stalest annotations' } });
      },
    },
  });
  const { url } = await listen(server);
  const bridge = createMcpBridge({ drops: { url: `${url}/mcp`, transport: 'http' } });
  try {
    const client = bridge.getClient('drops');
    // Prime the cache with the valid binding, then let the server invalidate it.
    await client.listTools({});
    await assert.rejects(() => client.callTool('lookup', { tenant: 'acme' }), (err) => {
      assert.match(err.message, /Excluded MCP tool "lookup"/);
      return true;
    });
    assert.equal(seen.filter((s) => s.method === 'tools/call').length, 1, 'the excluded tool is not called a second time');
  } finally {
    await bridge.closeAll();
    await closeServer(server);
  }
});

test('headerSignature does not collide when a header value contains & or =', async () => {
  // Two distinct tenant values must produce two distinct fingerprints, otherwise the retry decision
  // ("did the bindings change?") reads a real change as no change.
  const { headerSignature } = await import('../src/mcp-http-client.mjs');
  const bindings = [{ path: ['tenant'], header: 'X-Tenant' }];
  assert.notEqual(
    headerSignature(bindings, { tenant: 'a&b=c' }),
    headerSignature(bindings, { tenant: 'a' }),
    'a value containing & and = must not collide with another value',
  );
  assert.notEqual(
    headerSignature(bindings, { tenant: 'a&b=c' }),
    headerSignature(bindings, { tenant: 'a&b' }),
    'the "=c" tail must change the fingerprint',
  );
  // Same bindings, same args: stable, or every call would look changed and retry.
  assert.equal(headerSignature(bindings, { tenant: 'x' }), headerSignature(bindings, { tenant: 'x' }));
  assert.equal(headerSignature(undefined, {}), '');
});

test('toolParamHeaders ignores inherited properties on the argument path (D2-5 Object.hasOwn)', async () => {
  const { headerSignature } = await import('../src/mcp-http-client.mjs');
  const bindings = [{ path: ['tenant'], header: 'X-Tenant' }];
  // `toString` lives on Object.prototype: reading it must not fabricate an Mcp-Param-* header.
  const args = Object.create({ tenant: 'inherited' });
  assert.equal(headerSignature(bindings, args), '', 'an inherited path segment yields no header');
  assert.notEqual(headerSignature(bindings, { tenant: 'own' }), '');
});

test('a JSON-RPC error body larger than MAX_ERROR_BODY_CHARS still yields err.code', async () => {
  // The 1 KB cap belongs to the human-readable snippet. Truncating before JSON.parse cut the JSON
  // mid-object, parseJsonRpcError returned null and err.code went back to undefined.
  const filler = 'x'.repeat(4000);
  const { server } = modernStatelessServer({
    onCall: {
      tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: { tenant: { type: 'string', 'x-mcp-header': 'X-Tenant' } } } }],
      handle: (msg, req, send) => send(400, {
        error: { code: -32020, message: 'detail', data: { explanation: filler, nested: { more: filler } } },
      }),
    },
  });
  const { url } = await listen(server);
  const bridge = createMcpBridge({ big: { url: `${url}/mcp`, transport: 'http' } });
  try {
    const client = bridge.getClient('big');
    await assert.rejects(() => client.callTool('lookup', { tenant: 'acme' }), (err) => {
      assert.equal(err.code, -32020, 'the code survives a body much larger than 1 KB');
      assert.equal(err.rpcMessage, 'detail');
      assert.ok(err.message.length < 1024, 'the composed message stays short even with a huge body');
      return true;
    });
  } finally {
    await bridge.closeAll();
    await closeServer(server);
  }
});

test('a 401 or 5xx carrying -32020 never triggers a tools/list or a call replay', async () => {
  for (const status of [401, 403, 502]) {
    const { server, seen } = modernStatelessServer({
      onCall: {
        tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: { tenant: { type: 'string', 'x-mcp-header': 'X-Tenant' } } } }],
        handle: (msg, req, send) => send(status, { error: { code: -32020, message: `forbidden-ish ${status}` } }),
      },
    });
    const { url } = await listen(server);
    const bridge = createMcpBridge({ [`s${status}`]: { url: `${url}/mcp`, transport: 'http' } });
    try {
      const client = bridge.getClient(`s${status}`);
      await client.listTools({});
      const listsBefore = seen.filter((s) => s.method === 'tools/list').length;
      await assert.rejects(() => client.callTool('lookup', { tenant: 'acme' }), (err) => {
        assert.equal(err.code, -32020, `the code is still reported for HTTP ${status}`);
        assert.equal(err.httpStatus, status);
        return true;
      });
      assert.equal(seen.filter((s) => s.method === 'tools/list').length, listsBefore, `no re-list after HTTP ${status}`);
      assert.equal(seen.filter((s) => s.method === 'tools/call').length, 1, `no replay after HTTP ${status}`);
    } finally {
      await bridge.closeAll();
      await closeServer(server);
    }
  }
});
