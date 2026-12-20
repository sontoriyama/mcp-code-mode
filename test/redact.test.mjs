import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseCliArgs } from '../src/run.mjs';
import { redactText } from '../src/redact.mjs';
import { SECRETS } from './fixtures/secret-output-fixture.mjs';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = resolve(HERE, '../src/run.mjs');
const FIXTURE = resolve(HERE, 'fixtures/secret-output-fixture.mjs');
const RAW = Object.values(SECRETS);

test('parseCliArgs exposes --redact (default on) and --redact=off escape', () => {
  assert.equal(parseCliArgs([]).redact, true);
  assert.equal(parseCliArgs(['--redact']).redact, true);
  assert.equal(parseCliArgs(['--redact=on']).redact, true);
  assert.equal(parseCliArgs(['--redact=off']).redact, false);
  assert.throws(() => parseCliArgs(['--redact=maybe']), /--redact/);
});

test('default redaction scrubs stdout envelope and spill file and counts 4', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-redact-'));
  const outDir = join(dir, 'out');
  try {
    const res = await execFileAsync(process.execPath, [RUNNER, FIXTURE, '--always-spill'], {
      env: { ...process.env, CODEMODE_OUT_DIR: outDir, CODEMODE_QUIET: '1' },
    });
    for (const raw of RAW) assert.equal(res.stdout.includes(raw), false);
    assert.match(res.stdout, /\[redacted\]/);
    const envelope = JSON.parse(res.stdout);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.stats.redaction.count, 4);
    assert.equal(envelope.result.aws, '[redacted]');
    assert.equal(envelope.result.github, '[redacted]');
    assert.equal(envelope.result.token, '[redacted]');
    assert.equal(envelope.result.url, 'https://[redacted]@example.com/repo.git');
    assert.ok(envelope.spill && envelope.spill.path);
    const spillText = readFileSync(envelope.spill.path, 'utf8');
    for (const raw of RAW) assert.equal(spillText.includes(raw), false);
    assert.match(spillText, /\[redacted\]/);
    assert.equal(JSON.parse(spillText).stats.redaction.count, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bounded envelope preview (resultHead) is redacted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-redact-preview-'));
  const outDir = join(dir, 'out');
  try {
    const res = await execFileAsync(process.execPath, [RUNNER, FIXTURE], {
      env: {
        ...process.env,
        CODEMODE_OUT_DIR: outDir,
        CODEMODE_MAX_OUTPUT_CHARS: '1200',
        SECRET_FIXTURE_PAD: '2000',
        CODEMODE_QUIET: '1',
      },
    });
    for (const raw of RAW) assert.equal(res.stdout.includes(raw), false);
    const preview = JSON.parse(res.stdout);
    assert.equal(preview.ok, true);
    assert.equal(preview.truncated, true);
    assert.equal(preview.stats.redaction.count, 4);
    assert.equal(typeof preview.resultHead, 'string');
    assert.match(preview.resultHead, /\[redacted\]/);
    assert.ok(preview.spill && preview.spill.path);
    const spillText = readFileSync(preview.spill.path, 'utf8');
    for (const raw of RAW) assert.equal(spillText.includes(raw), false);
    assert.match(spillText, /\[redacted\]/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--redact=off leaves output and spill untouched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-redact-off-'));
  const outDir = join(dir, 'out');
  try {
    const res = await execFileAsync(process.execPath, [RUNNER, FIXTURE, '--always-spill', '--redact=off'], {
      env: { ...process.env, CODEMODE_OUT_DIR: outDir, CODEMODE_QUIET: '1' },
    });
    const envelope = JSON.parse(res.stdout);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.stats.redaction, undefined);
    assert.equal(envelope.result.aws, SECRETS.aws);
    for (const raw of RAW) assert.equal(res.stdout.includes(raw), true);
    assert.equal(res.stdout.includes('[redacted]'), false);
    const spillText = readFileSync(envelope.spill.path, 'utf8');
    for (const raw of RAW) assert.equal(spillText.includes(raw), true);
    assert.equal(spillText.includes('[redacted]'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('invalid --redact value exits 2 before executing or spilling', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-redact-bad-'));
  const outDir = join(dir, 'out');
  try {
    const res = await execFileAsync(process.execPath, [RUNNER, FIXTURE, '--redact=maybe'], {
      env: { ...process.env, CODEMODE_OUT_DIR: outDir },
    }).catch((e) => e);
    assert.equal(res.code, 2);
    assert.match(res.stderr, /--redact/);
    assert.equal(existsSync(outDir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
};

function mcpCall(serverArgs, method, params) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [RUNNER, '--serve-mcp', ...serverArgs], {
      env: { ...process.env, CODEMODE_QUIET: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`serve-mcp timeout: ${err}`));
    }, 15000);
    child.stdout.on('data', (chunk) => { out += String(chunk); });
    child.stderr.on('data', (chunk) => { err += String(chunk); });
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      if (exitCode !== 0) {
        reject(new Error(`serve-mcp exited ${exitCode}: ${err}`));
        return;
      }
      try {
        resolvePromise(JSON.parse(out.trim().split('\n')[0]));
      } catch (e) {
        reject(new Error(`invalid serve-mcp response (${e.message}): ${out} :: ${err}`));
      }
    });
    const message = { jsonrpc: '2.0', id: 1, method, params };
    child.stdin.write(`${JSON.stringify(message)}\n`);
    child.stdin.end();
  });
}

function runCodeOverMcp(serverArgs, code) {
  return mcpCall(serverArgs, 'tools/call', {
    _meta: META,
    name: 'run_code',
    arguments: { code },
  });
}

test('initialize documents host-side redaction and run_code keeps it host-owned', async () => {
  const discovered = await mcpCall([], 'server/discover', { _meta: META });
  assert.match(discovered.result.instructions, /\[redacted\]/);
  assert.match(discovered.result.instructions, /--redact=off/);
  assert.match(discovered.result.instructions, /never a run_code argument/);
  const listed = await mcpCall([], 'tools/list', { _meta: META });
  const runTool = listed.result.tools.find((tool) => tool.name === 'run_code');
  assert.equal(runTool.inputSchema.additionalProperties, false);
  assert.equal(Object.prototype.hasOwnProperty.call(runTool.inputSchema.properties ?? {}, 'redact'), false);
});

test('serve-mcp run_code envelope is redacted, and --redact=off is honored', async () => {
  const code = `return { aws: "${SECRETS.aws}", github: "${SECRETS.github}" };`;
  const redacted = await runCodeOverMcp([], code);
  const redactedText = redacted.result.content[0].text;
  assert.equal(redacted.result.isError, undefined);
  for (const raw of RAW) assert.equal(redactedText.includes(raw), false);
  const redactedEnvelope = JSON.parse(redactedText);
  assert.equal(redactedEnvelope.stats.redaction.count, 2);
  assert.equal(redactedEnvelope.result.aws, '[redacted]');

  const rawRes = await runCodeOverMcp(['--redact=off'], code);
  const rawText = rawRes.result.content[0].text;
  for (const raw of [SECRETS.aws, SECRETS.github]) assert.equal(rawText.includes(raw), true);
  assert.equal(rawText.includes('[redacted]'), false);
  assert.equal(JSON.parse(rawText).stats.redaction, undefined);
});

test('redactText preserves POSIX/macOS paths and clean URLs while redacting embedded and base64 secrets', () => {
  const macTmp = 'CODEMODE_OUT_DIR (/var/folders/td/609dj45d7gl546wl1mn7dsbh0000gn/T/codemode-spill-b-2WTyue)';
  assert.deepEqual(redactText(macTmp), { text: macTmp, count: 0 });

  const ghUrl = 'https://github.com/sontoriyama/mcp-code-mode/actions/runs/50583725531';
  assert.deepEqual(redactText(ghUrl), { text: ghUrl, count: 0 });

  const plainUrl = 'https://github.com/owner/repo/actions/runs/50583725531';
  assert.deepEqual(redactText(plainUrl), { text: plainUrl, count: 0 });

  const urlWithSecret = `https://api.example.com/v1/webhooks/${SECRETS.token}`;
  assert.deepEqual(redactText(urlWithSecret), {
    text: 'https://api.example.com/v1/webhooks/[redacted]',
    count: 1,
  });

  const awsSecret = 'secret: wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
  assert.deepEqual(redactText(awsSecret), { text: 'secret: [redacted]', count: 1 });

  const underscoreKeySecret = 'api_secret=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
  assert.deepEqual(redactText(underscoreKeySecret), { text: '[redacted]', count: 1 });

  const b64Secret = 'token=9kP2vL8x/Q4mN7bR+3wT6yZ1cF5hJ0dS8gA2eU4iK9o=';
  assert.deepEqual(redactText(b64Secret), { text: '[redacted]', count: 1 });

  const compoundSlashSecret = 'cred: aB3kL9mN2pQ7rS4t_uV6wX8yZ1cD/hJ2kL4mN6pQ8rS0t-vW3xY5zA7bC9dE';
  assert.deepEqual(redactText(compoundSlashSecret), { text: 'cred: [redacted]', count: 1 });
});
