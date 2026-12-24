import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createDispatcher } from '../src/mcp-server.mjs';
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
  assert.equal(redactedEnvelope.redacted, 2);
  assert.equal(redactedEnvelope.result.aws, '[redacted]');

  const redactedFull = await runCodeOverMcp(['--full'], code);
  assert.equal(JSON.parse(redactedFull.result.content[0].text).stats.redaction.count, 2);

  const rawRes = await runCodeOverMcp(['--full', '--redact=off'], code);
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
  assert.deepEqual(redactText(underscoreKeySecret), { text: 'api_secret=[redacted]', count: 1 });

  const b64Secret = 'token=9kP2vL8x/Q4mN7bR+3wT6yZ1cF5hJ0dS8gA2eU4iK9o=';
  assert.deepEqual(redactText(b64Secret), { text: 'token=[redacted]', count: 1 });

  const compoundSlashSecret = 'cred: aB3kL9mN2pQ7rS4t_uV6wX8yZ1cD/hJ2kL4mN6pQ8rS0t-vW3xY5zA7bC9dE';
  assert.deepEqual(redactText(compoundSlashSecret), { text: 'cred: [redacted]', count: 1 });
});

test('D4: redactText scrubs Authorization Bearer/Basic preserving scheme and is idempotent', () => {
  assert.deepEqual(redactText('Authorization: Bearer short123'), {
    text: 'Authorization: Bearer [redacted]',
    count: 1,
  });
  assert.deepEqual(redactText('Authorization: Basic dXNlcjpwYXNz'), {
    text: 'Authorization: Basic [redacted]',
    count: 1,
  });
  assert.deepEqual(redactText('authorization: bearer my_tok_99; next=ok'), {
    text: 'authorization: bearer [redacted]; next=ok',
    count: 1,
  });
  // Idempotent on already-redacted header
  assert.deepEqual(redactText('Authorization: Bearer [redacted]'), {
    text: 'Authorization: Bearer [redacted]',
    count: 0,
  });
  // Does not bleed across newline or closing JSON quotes
  assert.deepEqual(redactText('{"h":"Authorization: Bearer tok42"}'), {
    text: '{"h":"Authorization: Bearer [redacted]"}',
    count: 1,
  });
  // Bearer carrying a JWT counts once, not twice
  const bearerJwt = 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  assert.deepEqual(redactText(bearerJwt), {
    text: 'Authorization: Bearer [redacted]',
    count: 1,
  });
});

test('D4: redactText scrubs JWT as 1 redaction and all modern credential prefixes', () => {
  // Short-header/payload JWT (including trailing hyphen in signature) -> exactly 1 redaction
  const jwt = 'token=eyJhbGciOiJub25lIn0.eyJzdWIiOiIxMjMifQ.sig12345-';
  assert.deepEqual(redactText(jwt), { text: 'token=[redacted]', count: 1 });

  const longJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  assert.deepEqual(redactText(longJwt), { text: '[redacted]', count: 1 });

  const prefixCases = [
    ['github_pat', 'github_pat_11ABCDEFGH0123456789_0123456789abcdef'],
    ['gho', 'gho_1234567890abcdefABCDEF1234567890'],
    ['ghu', 'ghu_1234567890abcdefABCDEF1234567890'],
    ['ghs', 'ghs_1234567890abcdefABCDEF1234567890'],
    ['ghr', 'ghr_1234567890abcdefABCDEF1234567890'],
    ['glpat', 'glpat-a1b2c3d4e5f6g7h8i9j0'],
    ['xoxb', 'xoxb-1234567890-1234567890-abcdef1234'],
    ['xoxp', 'xoxp-1234567890-1234567890-abcdef1234'],
    ['AIza', 'AIzaSyA1234567890abcdefghij1234567890'],
    ['npm', 'npm_1234567890abcdefABCDEF1234567890'],
    ['pypi', 'pypi-AgEIcHlwaS5vcmcCJGYwMTIzNDU2Nzg5MA'],
    ['sk_live', 'sk_live_1234567890abcdef1234'],
    ['rk_test', 'rk_test_1234567890abcdef1234'],
    ['ASIA', 'ASIAIOSFODNN7EXAMPLE'],
  ];
  for (const [label, secret] of prefixCases) {
    assert.deepEqual(redactText(`val=${secret}`), { text: 'val=[redacted]', count: 1 }, `expected ${label} prefix to redact`);
  }
});

test('D4: redactText preserves Windows/POSIX paths, UUIDs, and 40/64-char hex SHAs', () => {
  const safeValues = [
    'C:\\Users\\goku\\AppData\\Local\\Temp\\mcp-code-mode\\run_code-2026-12-20T18-56-15-000Z-12345-a1b2c3d4.json',
    'C:/Users/goku/AppData/Local/mcp-code-mode/spills/run_code-2026-12-20T18-56-15-000Z-12345-a1b2c3d4.json',
    'C:/Users/goku/.gemini/antigravity-cli/packages/sandbox/quickjs-worker-host.mjs',
    'C:/very-long-windows-root-directory-name/projects/agent-maxicodemode/src/run.mjs',
    '/home/alice/projects/agent-maxicodemode/src/sandbox/quickjs-worker-host.mjs',
    '/home/alice/.local/share/mcp-code-mode/packages/sandbox/quickjs-worker-host.mjs',
    '/very-long-posix-root-directory-name/projects/agent-maxicodemode/src/sandbox/quickjs-worker-host.mjs',
    'https://github.com/owner/my.repo/blob/main/packages/sandbox/quickjs-worker-host.mjs',
    'b95f9885-b58f-41b0-8d06-af5ea099a331',
    'B95F9885-b58f-41B0-8d06-AF5ea099A331',
    'request_id=b95f9885-b58f-41b0-8d06-af5ea099a331',
    'https://api.example.com/v1/runs?request_id=b95f9885-b58f-41b0-8d06-af5ea099a331',
    '8f3ff75a9b1c2d3e4f5061728394a5b6c7d8e9f0',
    'A1b2C3d4E5f60718293a4B5c6D7e8F9012345678',
    'commit=A1b2C3d4E5f60718293a4B5c6D7e8F9012345678',
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    'A1b2C3d4E5f60718293a4B5c6D7e8F901234567890abcdefABCDEF1234567890',
    'https://github.com/owner/repo/commit/A1b2C3d4E5f60718293a4B5c6D7e8F9012345678',
  ];
  for (const text of safeValues) {
    assert.deepEqual(redactText(text), { text, count: 0 }, `must not redact safe value: ${text}`);
  }
  // Slash-prefixed AWS secret keys must still be redacted (not mistaken for POSIX root paths).
  assert.deepEqual(
    redactText('secret: /K7MDENGbPxRfiCY/wJalrXUtnFEMIEXAMPLEKEY'),
    { text: 'secret: [redacted]', count: 1 },
  );
  assert.deepEqual(
    redactText('secret: /aK7MDENGbPxRfiCY/wJalrXUtnFEMIEXAMPLEKEY'),
    { text: 'secret: [redacted]', count: 1 },
  );
});

test('D4: redactText keeps hyphen-segmented artifact names whose entropy crosses the threshold', () => {
  const names = [
    'save-test-output-2024-07-16T19-48-39-765Z-9787-f3afb4dc',
    'run_code-2026-12-20T18-56-15-000Z-12345-a1b2c3d4',
    'save-test-output-2026-12-24T05-51-58-188Z-4212-abcdef12',
  ];
  for (const name of names) {
    assert.deepEqual(redactText(name), { text: name, count: 0 }, `must not redact artifact name: ${name}`);
  }
  // A single unsegmented high-entropy blob is still scrubbed.
  const blob = 'kR8vQ2mN7xT4wZ9pL3sY6bH1jC5fD0gA';
  assert.deepEqual(redactText(blob), { text: '[redacted]', count: 1 });
});

test('D4: handleRunCode outer catch redacts e.message when redact is true and preserves when false', async () => {
  const secretErr = () => {
    throw new Error('upstream auth failed: Authorization: Bearer topsecret99 and gho_1234567890abcdefABCDEF1234567890');
  };
  const redactedDisp = createDispatcher({
    version: '2.1.0-test',
    registry: { describe: () => [] },
    redact: true,
    ensureCacheableTools: secretErr,
    stderrWrite: () => {},
  });
  const rawDisp = createDispatcher({
    version: '2.1.0-test',
    registry: { describe: () => [] },
    redact: false,
    ensureCacheableTools: secretErr,
    stderrWrite: () => {},
  });
  try {
    const req = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { _meta: META, name: 'run_code', arguments: { code: 'return 1;' } },
    };
    const resRedacted = await redactedDisp.handleMessage(req);
    assert.equal(resRedacted.result.isError, true);
    assert.equal(
      resRedacted.result.content[0].text,
      'upstream auth failed: Authorization: Bearer [redacted] and [redacted]',
    );

    const resRaw = await rawDisp.handleMessage(req);
    assert.equal(resRaw.result.isError, true);
    assert.match(resRaw.result.content[0].text, /topsecret99/);
    assert.match(resRaw.result.content[0].text, /gho_1234567890abcdefABCDEF1234567890/);
  } finally {
    redactedDisp.close('cleanup');
    rawDisp.close('cleanup');
  }
});

test('bare Bearer with short or long token is redacted without breaking normal prose', () => {
  assert.deepEqual(redactText('Bearer short123'), { text: 'Bearer [redacted]', count: 1 });
  assert.deepEqual(redactText('Bearer tok_99'), { text: 'Bearer [redacted]', count: 1 });
  assert.deepEqual(redactText('Bearer my-short'), { text: 'Bearer [redacted]', count: 1 });
  assert.deepEqual(redactText('Bearer shorttok'), { text: 'Bearer [redacted]', count: 1 });
  assert.deepEqual(redactText('bearer abc123'), { text: 'bearer [redacted]', count: 1 });
  assert.deepEqual(redactText('{"h":"Bearer s3cr3t"}'), { text: '{"h":"Bearer [redacted]"}', count: 1 });
  // Long JWT or known-prefix token after bare Bearer counts once, not twice
  const bareJwt = 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  assert.deepEqual(redactText(bareJwt), { text: 'Bearer [redacted]', count: 1 });
  assert.deepEqual(redactText('Bearer sk-proj12345678'), { text: 'Bearer [redacted]', count: 1 });
  // Idempotent on already-redacted bare Bearer
  assert.deepEqual(redactText('Bearer [redacted]'), { text: 'Bearer [redacted]', count: 0 });
  // Normal prose with the word bearer without a token stays intact
  const safeProse = [
    'the bearer of bad news',
    'ring bearer',
    'Bearer token is required',
    'Requires Bearer token.',
    'Bearer authentication failed',
    'Bearer header missing',
    'Use Bearer <token> in the header',
    'Bearer -',
    'The bearer passed the check',
  ];
  for (const text of safeProse) {
    assert.deepEqual(redactText(text), { text, count: 0 }, `must not redact prose: ${text}`);
  }
});

test('bare short Bearer in tool result, spill on disk, logs, and audit receipt is never leaked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-bare-bearer-'));
  const outDir = join(dir, 'out');
  const auditPath = join(dir, 'audit.jsonl');
  const bareSecret = 'tok9x7k';
  const prog = [
    `const raw = await execTool("demo.secret", process.execPath, ["-e", "process.stdout.write('Bearer ${bareSecret}')"]);`,
    `console.log("log line: " + raw + " and the bearer of bad news");`,
    `return { toolOut: raw, prose: "Requires Bearer token." };`,
  ].join('\n');
  try {
    const res = await execFileAsync(
      process.execPath,
      [RUNNER, '-e', prog, '--always-spill', '--audit-log', auditPath],
      {
        env: {
          ...process.env,
          CODEMODE_OUT_DIR: outDir,
          CODEMODE_AUDIT_HMAC_KEY: 'test-key-bare-bearer',
          CODEMODE_QUIET: '1',
        },
      },
    );
    assert.equal(res.stdout.includes(bareSecret), false, 'stdout envelope must not contain bare short Bearer token');
    const envelope = JSON.parse(res.stdout);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.result.toolOut, 'Bearer [redacted]');
    assert.equal(envelope.result.prose, 'Requires Bearer token.');
    assert.equal(envelope.logs[0], 'log line: Bearer [redacted] and the bearer of bad news');
    assert.equal(envelope.stats.redaction.count, 2);

    assert.ok(envelope.spill && envelope.spill.path);
    const spillText = readFileSync(envelope.spill.path, 'utf8');
    assert.equal(spillText.includes(bareSecret), false, 'spill on disk must not contain bare short Bearer token');
    assert.match(spillText, /Bearer \[redacted\]/);

    assert.equal(existsSync(auditPath), true, 'audit log must be written for the tool call');
    const auditText = readFileSync(auditPath, 'utf8');
    assert.ok(auditText.trim().length > 0, 'audit log must contain at least one receipt');
    assert.equal(auditText.includes(bareSecret), false, 'audit log receipt must not contain bare short Bearer token');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
