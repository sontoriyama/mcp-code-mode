import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EXIT_CODES } from '../src/run.mjs';
import { executeProgram, validateProgram } from '../src/executor.mjs';

const RUNNER = resolve('src/run.mjs');

async function runCli(args, env = {}, input = undefined) {
  const mergedEnv = { ...process.env, ...env };
  return new Promise((resolveRun) => {
    const child = execFile(
      process.execPath,
      [RUNNER, ...args],
      { env: mergedEnv, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
        resolveRun({ code, stdout, stderr });
      },
    );
    if (input !== undefined && child.stdin) {
      child.stdin.end(input);
    }
  });
}

test('v1.5.1: signal is injected as AbortSignal in -e, stdin (-), --body-file, and --validate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-v151-signal-'));
  try {
    const bodyFile = join(dir, 'body.js');
    const prog = [
      'const hasSignal = signal instanceof AbortSignal;',
      'const out = await execTool("node.ver", process.execPath, ["-e", "process.stdout.write(\\"ok\\")"], { signal });',
      'const mapped = await mapBounded([1], 1, async (n, _i, sig) => ({ n, same: sig instanceof AbortSignal }), { signal });',
      'return { hasSignal, out, mapped };',
    ].join('\n');
    writeFileSync(bodyFile, prog, 'utf8');

    const inlineRes = await runCli(['-e', prog]);
    assert.equal(inlineRes.code, EXIT_CODES.OK, inlineRes.stderr);
    const inlineJson = JSON.parse(inlineRes.stdout);
    assert.equal(inlineJson.ok, true);
    assert.equal(inlineJson.result.hasSignal, true);
    assert.equal(inlineJson.result.out, 'ok');
    assert.deepEqual(inlineJson.result.mapped, [{ n: 1, same: true }]);

    const stdinRes = await runCli(['-'], {}, prog);
    assert.equal(stdinRes.code, EXIT_CODES.OK, stdinRes.stderr);
    const stdinJson = JSON.parse(stdinRes.stdout);
    assert.equal(stdinJson.ok, true);
    assert.equal(stdinJson.result.hasSignal, true);
    assert.equal(stdinJson.result.out, 'ok');

    const bodyRes = await runCli(['--body-file', bodyFile]);
    assert.equal(bodyRes.code, EXIT_CODES.OK, bodyRes.stderr);
    const bodyJson = JSON.parse(bodyRes.stdout);
    assert.equal(bodyJson.ok, true);
    assert.equal(bodyJson.result.hasSignal, true);

    const validateRes = await runCli(['--validate', '-e', 'return signal instanceof AbortSignal;']);
    assert.equal(validateRes.code, EXIT_CODES.OK, validateRes.stderr);
    const validateJson = JSON.parse(validateRes.stdout);
    assert.equal(validateJson.ok, true);
    assert.equal(validateJson.valid, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v1.5.1: --help-all documents execTool raw stdout, execJson, signal, and -e vs .mjs contract', async () => {
  const res = await runCli(['--help-all']);
  assert.equal(res.code, EXIT_CODES.OK);
  assert.match(res.stdout, /await execTool\(toolName, cmd, args: string\[\], opts\?\)/);
  assert.match(res.stdout, /raw stdout string, NOT \{ stdout \}/);
  assert.match(res.stdout, /await execJson\(toolName, cmd, args: string\[\], opts\?\)/);
  assert.match(res.stdout, /signal \(AbortSignal\)/);
  assert.match(res.stdout, /<program\.mjs> ESM modules, helpers arrive as arguments/);
  assert.match(res.stdout, /under --sandbox quickjs, global signal is omitted.*execTool and execJson are omitted unless --allow-exec is configured/);
});

test('v1.5.1: --list-tools includes transversal helpers and respects --sandbox quickjs', async () => {
  const emptyRes = await runCli(['--list-tools'], { CODEMODE_PLUGINS: '', CODEMODE_MCP_CONFIG: '', CODEMODE_MANIFEST: '' });
  assert.equal(emptyRes.code, EXIT_CODES.OK);
  assert.equal(emptyRes.stderr, '');
  const emptyJson = JSON.parse(emptyRes.stdout);
  assert.deepEqual(emptyJson.tools, []);
  assert.deepEqual(emptyJson.helpers.map((h) => h.name), ['execTool', 'execJson', 'callTool']);
  assert.match(emptyJson.helpers[0].signature, /^await execTool\(/);
  assert.match(emptyJson.helpers[1].signature, /^await execJson\(/);
  assert.match(emptyJson.helpers[2].signature, /^await callTool\(/);
  assert.match(emptyJson.helpers[0].description, /raw stdout string \(NOT \{ stdout \}\)/);
  assert.match(emptyJson.hint, /no tool sources configured/);

  const pluginRes = await runCli(['--plugins', 'gh', '--list-tools']);
  assert.equal(pluginRes.code, EXIT_CODES.OK);
  const pluginJson = JSON.parse(pluginRes.stdout);
  assert.ok(pluginJson.tools.length > 0);
  assert.deepEqual(pluginJson.helpers.map((h) => h.name), ['execTool', 'execJson', 'callTool']);
  assert.equal(pluginJson.hint, undefined);

  const qjsRes = await runCli(['--sandbox', 'quickjs', '--list-tools'], { CODEMODE_PLUGINS: '', CODEMODE_MCP_CONFIG: '', CODEMODE_MANIFEST: '' });
  assert.equal(qjsRes.code, EXIT_CODES.OK);
  const qjsJson = JSON.parse(qjsRes.stdout);
  assert.deepEqual(qjsJson.helpers.map((h) => h.name), ['callTool']);
  assert.match(qjsJson.helpers[0].signature, /^await callTool\(/);
});

test('v1.5.1: SANDBOX_IMPORT_ERROR includes actionable --body-file / -e / stdin workaround', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemode-v151-import-'));
  const file = join(dir, 'with-import.mjs');
  writeFileSync(file, "import fs from 'node:fs';\nexport default async function run() { return 1; }\n", 'utf8');
  try {
    const fileOutcome = await executeProgram({
      mode: 'file',
      programPath: file,
      version: '1.5.1',
      sandbox: 'quickjs',
    });
    assert.equal(fileOutcome.ok, false);
    assert.equal(fileOutcome.envelope.error.code, 'SANDBOX_IMPORT_ERROR');
    assert.match(fileOutcome.envelope.error.message, /--body-file/);
    assert.match(fileOutcome.envelope.error.message, /-e/);
    assert.match(fileOutcome.envelope.error.message, /stdin \(-\)/);
    assert.match(fileOutcome.envelope.error.message, /MCP run_code/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const esmOutcome = validateProgram({
    mode: 'code',
    source: 'import fs from "node:fs"; export default async function run() { return 1; }',
    sandbox: 'quickjs',
  });
  assert.equal(esmOutcome.ok, false);
  assert.equal(esmOutcome.error.code, 'SANDBOX_IMPORT_ERROR');
  assert.match(esmOutcome.error.message, /--body-file/);
  assert.match(esmOutcome.error.message, /-e/);
  assert.match(esmOutcome.error.message, /stdin \(-\)/);
  assert.match(esmOutcome.error.message, /MCP run_code/);
});
