import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSkillContent, renderSlimSkill, SKILL_TARGETS } from '../src/skills-source.mjs';
import { projectCompactDoctor, runDoctor, SKILL_FILES } from '../src/doctor.mjs';
import { reviveWorkerError } from '../src/sandbox/quickjs-runner.mjs';

const RUNNER = fileURLToPath(new URL('../src/run.mjs', import.meta.url));
const AGENTS_MD = fileURLToPath(new URL('../AGENTS.md', import.meta.url));
const CONTRIBUTING_MD = fileURLToPath(new URL('../CONTRIBUTING.md', import.meta.url));

function runCli(args, env = {}) {
  return new Promise((resolveRun) => {
    execFile(
      process.execPath,
      [RUNNER, ...args],
      { env: { ...process.env, CODEMODE_QUIET: '1', ...env }, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
        resolveRun({ code, stdout, stderr });
      },
    );
  });
}

test('M1: generated skills omit repo-local self-testing bootstrap rule while AGENTS.md and CONTRIBUTING.md keep it', () => {
  for (const target of SKILL_TARGETS) {
    const built = buildSkillContent(target);
    const onDisk = readFileSync(SKILL_FILES[target], 'utf8');
    for (const content of [built, onDisk]) {
      assert.doesNotMatch(content, /Self-testing bootstrap/i, `${target} skill must not include repo bootstrap rule`);
      assert.doesNotMatch(content, /git archive/i, `${target} skill must not mention git archive bootstrap`);
    }
  }
  const slim = renderSlimSkill();
  assert.doesNotMatch(slim, /Self-testing bootstrap/i);
  assert.doesNotMatch(slim, /git archive/i);

  assert.match(readFileSync(AGENTS_MD, 'utf8'), /git archive/i);
  assert.match(readFileSync(CONTRIBUTING_MD, 'utf8'), /Self-Testing Bootstrap/i);
  assert.match(readFileSync(CONTRIBUTING_MD, 'utf8'), /git archive/i);
});

test('M3: ReferenceError for log/logs includes console.log and scope helpers hint without shadowing const log', async () => {
  for (const extraEnv of [{ CODEMODE_INPROCESS: '0' }, { CODEMODE_INPROCESS: '1' }]) {
    const modeLabel = extraEnv.CODEMODE_INPROCESS === '1' ? 'in-process' : 'worker';

    const logErr = await runCli(['-e', 'log("hi")', '--compact'], extraEnv);
    assert.notEqual(logErr.code, 0, `${modeLabel}: log() should fail`);
    const logParsed = JSON.parse(logErr.stdout);
    assert.equal(logParsed.ok, false);
    assert.match(logParsed.error.message, /log is not defined/);
    assert.match(logParsed.error.message, /use console\.log\(\.\.\.\) to emit logs/);
    assert.match(logParsed.error.message, /available scope helpers:.*console/);

    const logsErr = await runCli(['-e', 'return logs;', '--compact'], extraEnv);
    assert.notEqual(logsErr.code, 0, `${modeLabel}: logs should fail`);
    const logsParsed = JSON.parse(logsErr.stdout);
    assert.equal(logsParsed.ok, false);
    assert.match(logsParsed.error.message, /use console\.log\(\.\.\.\) to emit logs/);

    // ESM module syntax: helpers like tools/args are run() arguments, not globals.
    const esmLogErr = await runCli(['-e', 'export default async function run() { log("hi"); }', '--compact'], extraEnv);
    assert.notEqual(esmLogErr.code, 0, `${modeLabel}: ESM log() should fail`);
    const esmLogParsed = JSON.parse(esmLogErr.stdout);
    assert.equal(esmLogParsed.ok, false);
    assert.match(esmLogParsed.error.message, /use console\.log\(\.\.\.\) to emit logs/);
    assert.match(esmLogParsed.error.message, /arguments of export default async function run.*not globals/);
    assert.doesNotMatch(esmLogParsed.error.message, /available scope helpers:/);

    // QuickJS-style single-quoted ReferenceError (and revived generic Error with name='ReferenceError').
    const qjsStyledErr = await runCli(
      ['-e', "throw Object.assign(new Error(\"'log' is not defined\"), { name: 'ReferenceError' });", '--compact'],
      extraEnv,
    );
    assert.notEqual(qjsStyledErr.code, 0, `${modeLabel}: QuickJS-styled ReferenceError should fail`);
    const qjsStyledParsed = JSON.parse(qjsStyledErr.stdout);
    assert.equal(qjsStyledParsed.ok, false);
    assert.match(qjsStyledParsed.error.message, /use console\.log\(\.\.\.\) to emit logs/);

    // Must not inject a global `log` that would collide with user code declaring `const log = ...`.
    const userLog = await runCli(['-e', 'const log = 42; return log;', '--compact'], extraEnv);
    assert.equal(userLog.code, 0, `${modeLabel}: const log must still work: ${userLog.stderr}`);
    assert.equal(JSON.parse(userLog.stdout).result, 42);
  }

  // QuickJS worker error revival must preserve ReferenceError instance type.
  const revived = reviveWorkerError({ name: 'ReferenceError', message: "'log' is not defined" });
  assert.ok(revived instanceof ReferenceError, 'reviveWorkerError must revive ReferenceError');
  assert.equal(revived.name, 'ReferenceError');
  assert.equal(revived.message, "'log' is not defined");
});

test('M4: doctor marks requireDetected target (muse) as not-detected when detectDirs are absent, and missing when present', () => {
  const emptyHome = mkdtempSync(join(tmpdir(), 'mcm-m4-absent-'));
  try {
    const report = runDoctor({ homeDir: emptyHome, skillsPolicy: 'warn' });
    const muse = report.skills.find((s) => s.target === 'muse');
    assert.ok(muse, 'muse entry should remain present in full doctor report');
    assert.equal(muse.status, 'not-detected');
    assert.equal(muse.blocking, false);

    const compact = projectCompactDoctor(report);
    assert.equal(compact.skills['not-detected'], 1);
    // Only the 3 non-requireDetected harnesses (commandcode, antigravity, pig) count as missing.
    assert.equal(compact.skills.missing, 3);

    // When ~/workspace/custom-skills exists, muse IS detected and counts as missing if SKILL.md is absent.
    mkdirSync(join(emptyHome, 'workspace', 'custom-skills'), { recursive: true });
    const detectedReport = runDoctor({ homeDir: emptyHome, skillsPolicy: 'warn' });
    const detectedMuse = detectedReport.skills.find((s) => s.target === 'muse');
    assert.equal(detectedMuse.status, 'missing');
    const detectedCompact = projectCompactDoctor(detectedReport);
    assert.equal(detectedCompact.skills['not-detected'], undefined);
    assert.equal(detectedCompact.skills.missing, 4);
  } finally {
    rmSync(emptyHome, { recursive: true, force: true });
  }
});
