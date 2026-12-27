import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSpillHelper, executeProgram, resolveOutDirConfig } from '../src/executor.mjs';
import { writeSpillArtifact } from '../src/spill.mjs';
import { loadQuickJSModule } from '../src/sandbox/index.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN_MJS = join(REPO_ROOT, 'src', 'run.mjs');
const QUERY = 'connection retry timeout handshake';

let realQuickJS = null;
try {
  realQuickJS = await loadQuickJSModule();
} catch {
  realQuickJS = null;
}
const realOpts = realQuickJS ? {} : { skip: 'optional QuickJS-WASM peers not installed (npm install quickjs-emscripten-core @jitl/quickjs-ng-wasmfile-release-sync)' };

function runNode(args, { cwd, env } = {}) {
  const res = spawnSync(process.execPath, [RUN_MJS, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 30000,
  });
  if (res.error) throw res.error;
  return {
    status: res.status ?? 1,
    stdout: String(res.stdout ?? ''),
    stderr: String(res.stderr ?? ''),
  };
}

function buildLog(noiseLines = 900) {
  const lines = [];
  const programs = ['build', 'gh-ci', 'mcp-batch'];
  const files = ['src/run.mjs', 'src/executor.mjs', 'src/mcp-client.mjs', 'test/codemode.test.mjs', 'src/stats.mjs'];
  const words = ['request', 'sandbox', 'worker', 'quota', 'spill', 'cache', 'audit', 'policy', 'schema', 'stdio', 'timeout', 'retry', 'connection', 'socket', 'handshake'];
  for (let i = 0; i < noiseLines; i += 1) {
    const w = words[i % words.length];
    const w2 = words[(i * 7) % words.length];
    lines.push(`${programs[i % programs.length]}: ${files[i % files.length]}:${100 + i} ${w} ${w2} id=${i} latencyMs=${(i * 37) % 250} ok`);
  }
  lines.push('gh-ci: src/mcp-client.mjs:412 connection handshake retry: initial socket write timed out after 5000 ms, retrying with backoff; connection reuse failed because the handshake never completed');
  lines.push('build: src/mcp-client.mjs:590 timeout: the connection retry loop stops after 3 attempts; each handshake retry reopens the socket with a fresh connection and logs the timeout');
  lines.push('mcp-batch: src/executor.mjs:71 retry policy: on connection timeout the upstream handshake retries twice; a third timeout closes the socket and drops the cached connection');
  lines.push('gh-ci: src/mcp-client.mjs:733 connection pool: handshake timeout triggers one reconnect; retry succeeds only when the socket handshake finishes before the timeout');
  lines.push('mcp-batch: src/mcp-client.mjs:905 connection retry summary: 4 retries, 3 handshake timeouts, final socket connection established');
  lines.push('build: test/codemode.test.mjs:1204 flaky: connection handshake retry timeout reproduced when the socket closes mid-handshake');
  return lines.join('\n');
}

const isRelevant = (text) => /connection/i.test(text) && /retry/i.test(text) && /timeout/i.test(text) && /handshake/i.test(text);

test('R11g S2/S4: CLI spill.search --json is deterministic with the stable schema', { timeout: 120000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-r11g-cli-'));
  try {
    writeSpillArtifact({ outDir: dir, isManagedTemp: false }, {
      label: 'cli-log',
      text: JSON.stringify({ ok: true, result: buildLog(200) }),
    });

    const first = runNode(['spill.search', QUERY, '--json', '--spill-dir', dir], { cwd: dir });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stderr, '');
    const parsed = JSON.parse(first.stdout);
    assert.deepEqual(Object.keys(parsed), ['matches', 'total', 'query']);
    assert.equal(parsed.query, QUERY);
    assert.ok(parsed.total >= 6);
    assert.deepEqual(Object.keys(parsed.matches[0]), ['index', 'score', 'text', 'offset']);
    const again = runNode(['spill.search', QUERY, '--json', '--spill-dir', dir], { cwd: dir });
    assert.equal(again.stdout, first.stdout, 'CLI --json output must be deterministic');

    const limited = runNode(['spill.search', QUERY, '--json', '--limit', '1', '--spill-dir', dir], { cwd: dir });
    assert.equal(JSON.parse(limited.stdout).matches.length, 1);
    const offs = runNode(['spill.search', QUERY, '--json', '--limit', '1', '--offset', '1', '--spill-dir', dir], { cwd: dir });
    assert.equal(JSON.parse(offs.stdout).matches[0].index, 1);

    const human = runNode(['spill.search', QUERY, '--spill-dir', dir], { cwd: dir });
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /^spill\.search "connection retry timeout handshake" - \d+ matching snippet\(s\)/);
    assert.match(human.stdout, /#1 score \d+\.\d{4} @\d+/);

    const printName = writeSpillArtifact({ outDir: dir, isManagedTemp: false }, { label: 'named', text: '{"ok":true,"result":"connection retry timeout handshake"}' });
    const named = runNode(['spill.search', QUERY, '--json', '--name', printName.name, '--spill-dir', dir], { cwd: dir });
    assert.equal(named.status, 0, named.stderr);
    assert.ok(JSON.parse(named.stdout).matches.length >= 1);

    // Values starting with a dash are passed through to containment checks, not rejected by the parser.
    // Written directly (not via writeSpillArtifact) because the artifact writer sanitizes labels.
    writeFileSync(join(dir, '-dash.json'), JSON.stringify({ ok: true, result: 'connection retry timeout handshake' }), 'utf8');
    const dashed = runNode(['spill.search', QUERY, '--json', '--name', '-dash.json', '--spill-dir', dir], { cwd: dir });
    assert.equal(dashed.status, 0, dashed.stderr);
    assert.ok(JSON.parse(dashed.stdout).matches.length >= 1);
    const missingName = runNode(['spill.search', QUERY, '--name'], { cwd: dir });
    assert.equal(missingName.status, 2);
    assert.match(missingName.stderr, /--name requires a non-empty spill name/);
    const flagAsName = runNode(['spill.search', QUERY, '--name', '--json', '--spill-dir', dir], { cwd: dir });
    assert.equal(flagAsName.status, 2);
    assert.match(flagAsName.stderr, /--name requires a non-empty spill name/);
    const flagAsPath = runNode(['spill.search', QUERY, '--path', '--json', '--spill-dir', dir], { cwd: dir });
    assert.equal(flagAsPath.status, 2);
    assert.match(flagAsPath.stderr, /--path requires a non-empty spill path/);
    const spillIndex = runNode(['spill.search', QUERY, '--spill-index', '--spill-dir', dir], { cwd: dir });
    assert.equal(spillIndex.status, 2);
    assert.match(spillIndex.stderr, /--spill-index cannot be combined with spill\.search/);

    const empty = runNode(['spill.search', '', '--spill-dir', dir], { cwd: dir });
    assert.equal(empty.status, 2);
    assert.match(empty.stderr, /spill\.search requires a non-empty query argument/);
    const extra = runNode(['spill.search', 'a', 'b', '--spill-dir', dir], { cwd: dir });
    assert.equal(extra.status, 2);
    assert.match(extra.stderr, /spill\.search takes a single query argument/);
    const policy = runNode(['spill.search', 'q', '--policy', 'readonly', '--spill-dir', dir], { cwd: dir });
    assert.equal(policy.status, 2);
    assert.match(policy.stderr, /--policy cannot be combined with spill\.search/);
    const both = runNode(['spill.search', 'q', '--name', 'a.json', '--path', 'b.json', '--spill-dir', dir], { cwd: dir });
    assert.equal(both.status, 2);
    assert.match(both.stderr, /pass either --name or --path/);
    const stray = runNode(['--name', 'a.json', '--spill-dir', dir], { cwd: dir });
    assert.equal(stray.status, 2);
    assert.match(stray.stderr, /--name \/ --path require spill\.search/);
    const help = runNode(['--help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /mcp-code-mode spill\.search <query>/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R11g S2: run_code (host runner) exposes spill.search with the same schema', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-r11g-runcode-'));
  try {
    writeSpillArtifact({ outDir: dir, isManagedTemp: false }, {
      label: 'runcode-log',
      text: JSON.stringify({ ok: true, result: buildLog(50) }),
    });
    const res = runNode(['-e', `return spill.search(${JSON.stringify(QUERY)}, { limit: 2 });`, '--spill-dir', dir, '--compact'], { cwd: dir });
    assert.equal(res.status, 0, res.stderr);
    const envelope = JSON.parse(res.stdout);
    assert.equal(envelope.ok, true);
    assert.deepEqual(Object.keys(envelope.result), ['matches', 'total', 'query']);
    assert.equal(envelope.result.matches.length, 2);
    assert.equal(envelope.result.query, QUERY);
    assert.equal(isRelevant(envelope.result.matches[0].text), true);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('R11g S2: --sandbox quickjs can call spill.search', realOpts, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-r11g-quickjs-'));
  try {
    const outConfig = resolveOutDirConfig({}, process.cwd(), dir);
    writeFileSync(join(dir, 'sample.json'), JSON.stringify({ ok: true, result: buildLog(40) }), 'utf8');
    const spill = createSpillHelper(outConfig);
    const outcome = await executeProgram({
      mode: 'code',
      source: `
        const res = spill.search(${JSON.stringify(QUERY)}, { name: 'sample.json', limit: 2 });
        return { total: res.total, query: res.query, firstIndex: res.matches[0] && res.matches[0].index, hasText: typeof (res.matches[0] && res.matches[0].text) === 'string' };
      `,
      spill,
      outDir: outConfig,
      version: '1.1.0',
      sandbox: 'quickjs',
    });
    assert.equal(outcome.ok, true, JSON.stringify(outcome.envelope.error));
    const result = outcome.envelope.result;
    assert.equal(result.query, QUERY);
    assert.ok(result.total >= 6);
    assert.equal(result.firstIndex, 0);
    assert.equal(result.hasText, true);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
