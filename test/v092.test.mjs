import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { createMcpBridge } from '../src/mcp-client.mjs';
import { EXIT_CODES } from '../src/run.mjs';

const RUNNER = resolve('src/run.mjs');
const MOCK = resolve('test/fixtures/mock-mcp-server.mjs');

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

function meta(version = '2026-07-28') {
  return {
    'io.modelcontextprotocol/protocolVersion': version,
    'io.modelcontextprotocol/clientCapabilities': {},
    'io.modelcontextprotocol/clientInfo': { name: 'v092-test-client', version: '0.0.0' },
  };
}

function startMcpServer(extraArgs = [], env = {}) {
  const child = spawn(process.execPath, [RUNNER, '--serve-mcp', ...extraArgs], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const pending = new Map();
  const stderrChunks = [];
  let nextId = 1;
  let closed = false;

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const entry = pending.get(msg.id);
    if (entry) {
      pending.delete(msg.id);
      entry.resolve(msg);
    }
  });
  child.stderr.on('data', (chunk) => stderrChunks.push(String(chunk)));
  child.on('close', (code) => {
    closed = true;
    for (const entry of pending.values()) {
      entry.reject(new Error(`server exited with code ${code}; stderr:\n${stderrChunks.join('')}`));
    }
    pending.clear();
  });

  function request(method, params) {
    const id = nextId++;
    return new Promise((resolveReq, rejectReq) => {
      pending.set(id, { resolve: resolveReq, reject: rejectReq });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async function close() {
    if (closed) return;
    try { child.stdin.end(); } catch {}
    await new Promise((r) => {
      if (closed) return r();
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} r(); }, 2000);
      child.once('close', () => { clearTimeout(t); r(); });
    });
  }

  return { request, close, getStderr: () => stderrChunks.join('') };
}

test('CLI --list-tools reports sorted unavailable on partial and total upstream failures', async () => {
  const healthySpec = `mock="${process.execPath}" "${MOCK}"`;
  const hungA = `hungA="${process.execPath}" -e "setInterval(() => {}, 10000)"`;
  const hungB = `hungB="${process.execPath}" -e "setInterval(() => {}, 10000)"`;

  // Partial failure: healthy + hung => exit 0, tools present + unavailable: ["hungA"]
  const partial = await runCli(
    ['--mcp', healthySpec, '--mcp', hungA, '--list-tools'],
    { CODEMODE_CATALOG_TIMEOUT_MS: '1500' },
  );
  assert.equal(partial.code, EXIT_CODES.OK, `stderr: ${partial.stderr}`);
  const partialJson = JSON.parse(partial.stdout);
  assert.ok(Array.isArray(partialJson.tools) && partialJson.tools.length > 0);
  assert.deepEqual(partialJson.unavailable, ['hungA']);
  assert.match(partial.stderr, /CODEMODE_CATALOG_TIMEOUT_MS/);

  // Total failure: two hung upstreams in parallel => exit 1, tools: [], unavailable sorted
  const started = Date.now();
  const total = await runCli(
    ['--mcp', hungB, '--mcp', hungA, '--list-tools'],
    { CODEMODE_CATALOG_TIMEOUT_MS: '500' },
  );
  const elapsed = Date.now() - started;
  assert.equal(total.code, EXIT_CODES.PROGRAM_ERROR);
  const totalJson = JSON.parse(total.stdout);
  assert.deepEqual(totalJson.tools, []);
  assert.deepEqual(totalJson.unavailable, ['hungA', 'hungB']);
  assert.ok(elapsed < 10000, `expected parallel discovery timeout well below default 15s, took ${elapsed}ms`);
});

test('CLI program envelope includes unavailable only when listTools() saw failed upstreams', async () => {
  const hungSpec = `hung="${process.execPath}" -e "setInterval(() => {}, 10000)"`;

  const withList = await runCli(
    ['--mcp', hungSpec, '-e', 'return await listTools();'],
    { CODEMODE_CATALOG_TIMEOUT_MS: '250' },
  );
  assert.equal(withList.code, EXIT_CODES.OK, `stderr: ${withList.stderr}`);
  const envWithList = JSON.parse(withList.stdout);
  assert.equal(envWithList.ok, true);
  assert.deepEqual(envWithList.result, []);
  assert.deepEqual(envWithList.unavailable, ['hung']);

  const withoutList = await runCli(
    ['--mcp', hungSpec, '-e', 'return 42;'],
    { CODEMODE_CATALOG_TIMEOUT_MS: '250' },
  );
  assert.equal(withoutList.code, EXIT_CODES.OK, `stderr: ${withoutList.stderr}`);
  const envWithoutList = JSON.parse(withoutList.stdout);
  assert.equal(envWithoutList.ok, true);
  assert.equal(envWithoutList.result, 42);
  assert.equal('unavailable' in envWithoutList, false);
});

test('serve-mcp isolates run_code unavailable per run and propagates unavailable during backoff', async () => {
  const hungSpec = `hung="${process.execPath}" -e "setInterval(() => {}, 10000)"`;
  const srv = startMcpServer(
    ['--catalog-limit', '0', '--mcp', hungSpec],
    { CODEMODE_CATALOG_TIMEOUT_MS: '250' },
  );
  try {
    // Launch two run_code requests concurrently: one calls listTools(), one just returns 42
    const [resList, resPure] = await Promise.all([
      srv.request('tools/call', {
        _meta: meta(),
        name: 'run_code',
        arguments: { code: 'return await listTools();' },
      }),
      srv.request('tools/call', {
        _meta: meta(),
        name: 'run_code',
        arguments: { code: 'return 42;' },
      }),
    ]);

    const envList = JSON.parse(resList.result.content[0].text);
    const envPure = JSON.parse(resPure.result.content[0].text);

    assert.equal(envList.ok, true);
    assert.deepEqual(envList.result, []);
    assert.deepEqual(envList.unavailable, ['hung']);

    assert.equal(envPure.ok, true);
    assert.equal(envPure.result, 42);
    assert.equal('unavailable' in envPure, false);

    // Second listTools() inside the 10s backoff window must be fast and STILL report unavailable
    const t0 = Date.now();
    const resBackoff = await srv.request('tools/call', {
      _meta: meta(),
      name: 'run_code',
      arguments: { code: 'return await listTools();' },
    });
    const elapsed = Date.now() - t0;
    const envBackoff = JSON.parse(resBackoff.result.content[0].text);
    assert.equal(envBackoff.ok, true);
    assert.deepEqual(envBackoff.unavailable, ['hung']);
    assert.ok(elapsed < 500, `expected backoff hit to be fast, took ${elapsed}ms`);
  } finally {
    await srv.close();
  }
});

test('listAllWithStatus recycles hung MCP child process immediately on catalog timeout', async () => {
  const bridge = createMcpBridge({
    hung: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 60000)'] },
  });
  try {
    const pending = bridge.listAllWithStatus(null, { timeout: 400 });
    const client = bridge.getClient('hung');
    const childPid = client.child?.pid;
    assert.ok(Number.isInteger(childPid) && childPid > 0, 'hung child should have been spawned');

    const res = await pending;
    assert.deepEqual(res.tools, []);
    assert.deepEqual(res.unavailable, ['hung']);
    assert.equal(client.child, null, 'client should reset child reference after recycle');

    // Wait briefly for OS to reap the SIGKILLed child before closeAll() is ever called
    let alive = true;
    for (let i = 0; i < 40; i++) {
      try {
        process.kill(childPid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        alive = false;
        break;
      }
    }
    assert.equal(alive, false, `expected hung child PID ${childPid} to be killed on timeout`);
  } finally {
    await bridge.closeAll();
  }
});

test('--doctor and --install-skill lifecycle with isolated HOME', async () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'cm-home-'));
  const outDir = join(fakeHome, 'spills');
  const env = {
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    CODEMODE_OUT_DIR: outDir,
    CODEMODE_CATALOG_TIMEOUT_MS: '',
  };

  try {
    // 1. Fresh --doctor: all known skills missing (informational), environment healthy => exit 0
    const docFresh = await runCli(['--doctor'], env);
    assert.equal(docFresh.code, EXIT_CODES.OK, `stderr: ${docFresh.stderr}`);
    const docFreshJson = JSON.parse(docFresh.stdout);
    assert.equal(docFreshJson.ok, true);
    assert.equal(docFreshJson.node.ok, true);
    assert.equal(docFreshJson.catalogTimeoutMs.value, 15000);
    assert.equal(docFreshJson.catalogTimeoutMs.source, 'default');
    assert.equal(docFreshJson.outDir.ok, true);
    assert.equal(existsSync(outDir), false, '--doctor must not create outDir');
    assert.ok(docFreshJson.skills.every((s) => s.status === 'missing' || (s.target === 'muse' && s.status === 'not-detected')));

    // 2. --install-skill commandcode => installs atomically, exit 0
    const inst1 = await runCli(['--install-skill', 'commandcode'], env);
    assert.equal(inst1.code, EXIT_CODES.OK, `stderr: ${inst1.stderr}`);
    const inst1Json = JSON.parse(inst1.stdout);
    assert.equal(inst1Json.ok, true);
    assert.equal(inst1Json.status, 'installed');
    assert.ok(existsSync(inst1Json.path));

    // 3. Re-running --install-skill commandcode => idempotent up-to-date, exit 0
    const inst2 = await runCli(['--install-skill', 'commandcode'], env);
    assert.equal(inst2.code, EXIT_CODES.OK);
    const inst2Json = JSON.parse(inst2.stdout);
    assert.equal(inst2Json.ok, true);
    assert.equal(inst2Json.status, 'up-to-date');

    // 4. --doctor now reports commandcode ok, exit 0
    const docOk = await runCli(['--doctor'], env);
    assert.equal(docOk.code, EXIT_CODES.OK);
    const docOkJson = JSON.parse(docOk.stdout);
    assert.equal(docOkJson.ok, true);
    const ccEntry = docOkJson.skills.find((s) => s.target === 'commandcode');
    assert.equal(ccEntry.status, 'ok');

    // 5. Modify installed skill => --doctor detects drift (outdated + fix; warn by default => exit 0, --skills error => exit 1)
    writeFileSync(inst1Json.path, '# stale skill\n', 'utf8');
    const docDrift = await runCli(['--doctor'], env);
    assert.equal(docDrift.code, EXIT_CODES.OK);
    const docDriftJson = JSON.parse(docDrift.stdout);
    assert.equal(docDriftJson.ok, true);
    assert.equal(docDriftJson.skillsPolicy, 'warn');
    const ccDrift = docDriftJson.skills.find((s) => s.target === 'commandcode');
    assert.equal(ccDrift.status, 'outdated');
    assert.equal(ccDrift.blocking, false);
    assert.match(ccDrift.fix, /--install-skill commandcode --force/);

    const docDriftStrict = await runCli(['--doctor', '--skills', 'error'], env);
    assert.equal(docDriftStrict.code, EXIT_CODES.PROGRAM_ERROR);
    const docDriftStrictJson = JSON.parse(docDriftStrict.stdout);
    assert.equal(docDriftStrictJson.ok, false);
    assert.equal(docDriftStrictJson.skills.find((s) => s.target === 'commandcode').blocking, true);

    // 6. --install-skill without --force => conflict, exit 1, preserves user file
    const instConflict = await runCli(['--install-skill', 'commandcode'], env);
    assert.equal(instConflict.code, EXIT_CODES.PROGRAM_ERROR);
    const instConflictJson = JSON.parse(instConflict.stdout);
    assert.equal(instConflictJson.ok, false);
    assert.equal(instConflictJson.status, 'conflict');
    assert.equal(readFileSync(inst1Json.path, 'utf8'), '# stale skill\n');

    // 7. --install-skill --force => updated, exit 0, restores --doctor ok
    const instForce = await runCli(['--install-skill', 'commandcode', '--force'], env);
    assert.equal(instForce.code, EXIT_CODES.OK);
    const instForceJson = JSON.parse(instForce.stdout);
    assert.equal(instForceJson.ok, true);
    assert.equal(instForceJson.status, 'updated');

    const docRestored = await runCli(['--doctor'], env);
    assert.equal(docRestored.code, EXIT_CODES.OK);
    assert.equal(JSON.parse(docRestored.stdout).ok, true);

    // 8. --doctor with explicit missing --skill-path => exit 1
    const missingSkill = join(fakeHome, 'custom', 'SKILL.md');
    const docExplicitMissing = await runCli(['--doctor', '--skill-path', missingSkill], env);
    assert.equal(docExplicitMissing.code, EXIT_CODES.PROGRAM_ERROR);
    const explicitJson = JSON.parse(docExplicitMissing.stdout);
    assert.equal(explicitJson.ok, false);
    const explicitEntry = explicitJson.skills.find((s) => s.explicit === true);
    assert.equal(explicitEntry.status, 'missing');

    // 9. --doctor --mcp-config with missing executable => exit 1
    const badCfgPath = join(fakeHome, 'mcp.json');
    writeFileSync(
      badCfgPath,
      JSON.stringify({ mcpServers: { ghost: { command: 'definitely-nonexistent-cmd-v092' } } }),
      'utf8',
    );
    const docBadMcp = await runCli(['--doctor', '--mcp-config', badCfgPath], env);
    assert.equal(docBadMcp.code, EXIT_CODES.PROGRAM_ERROR);
    const badMcpJson = JSON.parse(docBadMcp.stdout);
    assert.equal(badMcpJson.ok, false);
    assert.equal(badMcpJson.mcpConfig.ok, false);
    assert.equal(badMcpJson.mcpConfig.servers[0].found, false);

    // 10. --doctor --skill-path on a custom path with antigravity skill infers target without false drift,
    //     and passing a known path deduplicates it cleanly.
    const customSkill = join(fakeHome, 'my-custom', 'SKILL.md');
    const instCustom = await runCli(['--install-skill', 'antigravity', '--skill-path', customSkill], env);
    assert.equal(instCustom.code, EXIT_CODES.OK);
    const docCustom = await runCli(['--doctor', '--skill-path', customSkill], env);
    assert.equal(docCustom.code, EXIT_CODES.OK);
    const docCustomJson = JSON.parse(docCustom.stdout);
    assert.equal(docCustomJson.ok, true);
    const customEntry = docCustomJson.skills.find((s) => s.explicit === true);
    assert.equal(customEntry.target, 'antigravity');
    assert.equal(customEntry.status, 'ok');

    const docDedup = await runCli(['--doctor', '--skill-path', inst1Json.path], env);
    assert.equal(docDedup.code, EXIT_CODES.OK);
    const docDedupJson = JSON.parse(docDedup.stdout);
    assert.equal(docDedupJson.skills.filter((s) => s.path === inst1Json.path).length, 1);

    // 11. Invalid CODEMODE_CATALOG_TIMEOUT_MS surfaces default-fallback warning in --doctor
    const docInvalidTimeout = await runCli(['--doctor'], { ...env, CODEMODE_CATALOG_TIMEOUT_MS: 'not-a-number' });
    assert.equal(docInvalidTimeout.code, EXIT_CODES.OK);
    const invalidTimeoutJson = JSON.parse(docInvalidTimeout.stdout);
    assert.equal(invalidTimeoutJson.catalogTimeoutMs.source, 'default-fallback');
    assert.equal(invalidTimeoutJson.catalogTimeoutMs.value, 15000);
    assert.ok(invalidTimeoutJson.catalogTimeoutMs.warning);

    // 12. CLI usage validation for --install-skill default without --skill-path, empty/flag --skill-path,
    //     and JSON error contract when destination is a directory.
    const defaultNoPath = await runCli(['--install-skill', 'default'], env);
    assert.equal(defaultNoPath.code, EXIT_CODES.USAGE_ERROR);

    const emptySkillPath = await runCli(['--install-skill', 'default', '--skill-path', ''], env);
    assert.equal(emptySkillPath.code, EXIT_CODES.USAGE_ERROR);

    const flagSkillPath = await runCli(['--install-skill', 'default', '--skill-path', '--force'], env);
    assert.equal(flagSkillPath.code, EXIT_CODES.USAGE_ERROR);

    const dirAsDest = join(fakeHome, 'dir-dest');
    mkdirSync(dirAsDest, { recursive: true });
    const instDirDest = await runCli(['--install-skill', 'default', '--skill-path', dirAsDest], env);
    assert.equal(instDirDest.code, EXIT_CODES.PROGRAM_ERROR);
    const instDirJson = JSON.parse(instDirDest.stdout);
    assert.equal(instDirJson.ok, false);
    assert.equal(instDirJson.status, 'error');

    // 13. --doctor keeps valid JSON contract when CODEMODE_OUT_DIR has a file ancestor (ENOTDIR)
    const fileAncestor = join(fakeHome, 'not-a-dir');
    writeFileSync(fileAncestor, 'file', 'utf8');
    const docBadOutDir = await runCli(['--doctor'], { ...env, CODEMODE_OUT_DIR: join(fileAncestor, 'sub') });
    assert.equal(docBadOutDir.code, EXIT_CODES.PROGRAM_ERROR);
    const badOutDirJson = JSON.parse(docBadOutDir.stdout);
    assert.equal(badOutDirJson.ok, false);
    assert.equal(badOutDirJson.outDir.ok, false);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('unavailable survives formatBoundedEnvelope truncation with small CODEMODE_MAX_OUTPUT_CHARS', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-trunc-unavail-'));
  const hungSpec = `hung="${process.execPath}" -e "setInterval(() => {}, 10000)"`;
  try {
    const res = await runCli(
      ['--mcp', hungSpec, '-e', 'await listTools(); return "x".repeat(5000);'],
      {
        CODEMODE_OUT_DIR: dir,
        CODEMODE_CATALOG_TIMEOUT_MS: '250',
        CODEMODE_MAX_OUTPUT_CHARS: '350',
      },
    );
    assert.equal(res.code, EXIT_CODES.OK, `stderr: ${res.stderr}`);
    const env = JSON.parse(res.stdout);
    assert.equal(env.ok, true);
    assert.equal(env.truncated, true);
    assert.deepEqual(env.unavailable, ['hung']);
    assert.ok(env.spill?.path && existsSync(env.spill.path));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
