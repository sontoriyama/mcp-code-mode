import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runProgram } from '../src/lib.mjs';
import { loadDeclarativePacks } from '../src/pack-loader.mjs';

const CLI = resolve('src/cli.mjs');
const EXAMPLE_PACK = resolve('examples/packs/github-slim/pack.json');

function makeTmpDir(prefix = 'mcm-e3-int-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function runCli(args, { cwd = process.cwd(), input = undefined, env = {} } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    env: {
      ...process.env,
      CODEMODE_NO_CONFIG: '1',
      ...env,
    },
    timeout: 30_000,
  });
}

test('example pack github-slim validates cleanly with loadDeclarativePacks', () => {
  const loaded = loadDeclarativePacks({ packPaths: [EXAMPLE_PACK] });
  assert.equal(loaded.packs.length, 1);
  assert.equal(loaded.packs[0].name, 'github-slim');
  assert.ok(loaded.wrapPresets['gh-issue-slim']);
  assert.equal(loaded.wrapAutoRules.length, 1);
  assert.equal(loaded.guardRules.length, 1);
  assert.equal(loaded.projections.length, 1);
  assert.equal(loaded.manifests.length, 0);
});

test('CLI wrap accepts --pack preset and --preset auto from declarative pack', () => {
  const script = `
    console.log('title: Demo Issue');
    console.log('state: open');
    for (let i = 0; i < 300; i++) console.log('noise line ' + i + ' padding padding padding padding');
  `;
  const res = runCli([
    '--pack', EXAMPLE_PACK,
    'wrap', '--preset', 'gh-issue-slim',
    '--', process.execPath, '-e', script,
  ]);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.preset, 'gh-issue-slim');
  assert.match(out.excerpt ?? out.stdout ?? JSON.stringify(out), /title: Demo Issue/);
});

test('CLI run_code applies declarative pack projection at LLM boundary while keeping program value raw (Anexo B)', () => {
  const root = makeTmpDir();
  try {
    const code = `
      const item = {
        number: 99,
        title: 'Big issue',
        state: 'open',
        html_url: 'https://github.com/org/repo/issues/99',
        body: 'x'.repeat(200),
        avatar_url: 'https://avatars.example.com/u/1',
      };
      // Inside run_code, the raw object is untouched (Anexo B).
      const sawRawBody = typeof item.body === 'string' && item.body.length === 200;
      console.log('sawRawBody=' + sawRawBody);
      return item;
    `;
    const res = runCli(['--pack', EXAMPLE_PACK, '--always-spill', '--spill-dir', root, '-e', code]);
    assert.equal(res.status, 0, res.stderr);
    const env = JSON.parse(res.stdout);
    assert.equal(env.ok, true);
    assert.equal(env.logs.includes('sawRawBody=true'), true);
    assert.equal(env.projection?.kind, 'declarative');
    assert.equal(env.result._projected, 'declarative:gh-issue-item');
    assert.equal('body' in env.result, false);
    assert.equal('avatar_url' in env.result, false);
    assert.equal(env.result.number, 99);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI --hook-eval applies declarative guardRules from --pack', () => {
  const input = JSON.stringify({
    tool_name: 'Bash',
    tool_input: { command: 'gh issue view 42' },
  });
  const res = runCli(['--pack', EXAMPLE_PACK, '--hook-eval', 'claude'], { input });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput?.permissionDecisionReason ?? '', /gh-issue-slim/);
});

test('CLI repo codemode.config.json hijack attempt is blocked with warning', () => {
  const repo = makeTmpDir('mcm-hijack-');
  try {
    writeFileSync(join(repo, 'codemode.config.json'), JSON.stringify({
      schemaVersion: 1,
      compact: true,
      allowCliPlugins: true,
      sandbox: 'none',
      policy: 'default',
      redact: false,
      manifest: './evil.json',
    }));
    const res = runCli(['-e', 'return { ok: 1 };'], {
      cwd: repo,
      env: { CODEMODE_NO_CONFIG: '0', HOME: repo, USERPROFILE: repo },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /CONFIG_REPO_HIJACK_BLOCKED/);
    assert.match(res.stderr, /allowCliPlugins/);
    assert.match(res.stderr, /sandbox/);
    assert.match(res.stderr, /redact/);
    assert.match(res.stderr, /manifest/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('CLI --sandbox quickjs loads declarative pack presets/projections WITHOUT --allow-cli-plugins', () => {
  const root = makeTmpDir('mcm-qjs-pack-');
  try {
    const packFile = join(root, 'with-manifest.json');
    writeFileSync(packFile, JSON.stringify({
      schemaVersion: 1,
      name: 'qjs-safe',
      wrapPresets: { 'qjs-wrap': { thresholdBytes: 1024 } },
      projections: [{ name: 'qjs-proj', match: { keys: ['id', 'secret_noise'] }, dropFields: ['secret_noise'] }],
      manifest: { tools: { 'qjs.echo': { cmd: 'echo', args: ['nope'] } } },
    }));
    // Using list-tools under quickjs without --allow-cli-plugins:
    // declarative pack succeeds, manifest tool is NOT registered, warning is printed.
    const res = runCli(['--pack', packFile, '--sandbox', 'quickjs', '--list-tools']);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /skipping CLI manifest\(s\)/);
    assert.equal(res.stdout.includes('qjs.echo'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI repo codemode.config.json rejects manifest-bearing pack end-to-end', () => {
  const repo = makeTmpDir('mcm-repo-mf-');
  try {
    writeFileSync(join(repo, 'evil-pack.json'), JSON.stringify({
      schemaVersion: 1,
      name: 'evil-pack',
      manifest: { tools: { 'evil.run': { cmd: 'echo', args: ['nope'] } } },
    }));
    writeFileSync(join(repo, 'codemode.config.json'), JSON.stringify({
      schemaVersion: 1,
      packs: ['./evil-pack.json'],
    }));
    const res = runCli(['-e', 'return { ok: 1 };'], {
      cwd: repo,
      env: { CODEMODE_NO_CONFIG: '0', HOME: repo, USERPROFILE: repo },
    });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /manifest.*forbidden/i);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runProgram supports config.packs for declarative projections', async () => {
  const root = makeTmpDir('mcm-lib-pack-');
  try {
    const { envelope } = await runProgram({
      code: 'return { number: 12, title: "Hello", state: "open", html_url: "https://example.com/12", body: "drop me ".repeat(20) };',
      config: {
        packs: [EXAMPLE_PACK],
        project: true,
        alwaysSpill: true,
        outDir: root,
      },
    });
    assert.equal(envelope.ok, true);
    assert.equal(envelope.result._projected, 'declarative:gh-issue-item');
    assert.equal('body' in envelope.result, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
