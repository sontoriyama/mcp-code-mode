import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RECIPE_NAMES, executeRecipe, recipeHelpText, spawnRecipeCommand, summarizeBuildOutput, summarizeGhCi, summarizeGhPrs } from '../src/recipes.mjs';
import { createRunDispatch } from '../src/audit.mjs';
import { normalizeQuotaLimits } from '../src/quota.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN = join(ROOT, 'src', 'run.mjs');

function cliResult(args, { env = {} } = {}) {
  const res = spawnSync(process.execPath, [RUN, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return { code: res.status, stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
}

function tempSpillDir() {
  return mkdtempSync(join(tmpdir(), 'cmc-recipes-'));
}

test('recipes: --help works for every recipe and exits 0', () => {
  for (const name of RECIPE_NAMES) {
    const res = cliResult([name, '--help']);
    assert.equal(res.code, 0, `${name} --help must exit 0`);
    assert.match(res.stdout, new RegExp(`^usage: mcp-code-mode ${name}`), `${name} help must start with its usage line`);
  }
  assert.equal(RECIPE_NAMES.length, 7);
});

test('recipes: test -- <cmd> reports only failures, counts and spill path, keeping the exit code', () => {
  const spillDir = tempSpillDir();
  const res = cliResult(['test', '--spill-dir', spillDir, '--', process.execPath, '-e',
    "console.log('# tests 3');console.log('# pass 2');console.log('# fail 1');console.log('ok 1 - adds');console.log('not ok 2 - adds');console.log('noise line');process.exit(1)"]);
  assert.equal(res.code, 1, 'failing command keeps exit code 1');
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.recipe, 'test');
  assert.equal(payload.ok, false);
  assert.equal(payload.exitCode, 1);
  assert.deepEqual(payload.counts, { lines: 6, failures: 1, passed: 2, failed: 1, total: 3 });
  assert.deepEqual(payload.failures, ['not ok 2 - adds'], 'only the failure line is reported');
  assert.equal(payload.omitted, 0);
  assert.ok(payload.spill.path && existsSync(payload.spill.path), 'spill file exists');
  const spilled = readFileSync(payload.spill.path, 'utf8');
  assert.match(spilled, /noise line/, 'spill keeps the full output');
  const { command: _cmd, ...summaryOnly } = payload;
  assert.doesNotMatch(JSON.stringify(summaryOnly), /noise line/, 'stdout stays free of the noise');
});

test('recipes: test -- <cmd> exits 0 when the command passes', () => {
  const spillDir = tempSpillDir();
  const res = cliResult(['test', '--spill-dir', spillDir, '--', process.execPath, '-e',
    "console.log('# tests 1');console.log('# pass 1');console.log('ok 1 - adds')"]);
  assert.equal(res.code, 0);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.failures, []);
  assert.equal(payload.counts.passed, 1);
});

test('recipes: build -- <cmd> reports only errors and warnings', () => {
  const spillDir = tempSpillDir();
  const res = cliResult(['build', '--spill-dir', spillDir, '--', process.execPath, '-e',
    "console.log('Compiling 12 modules');console.log('ERROR in main.ts:3');console.log('warning: unused var');console.log('done in 1.2s')"]);
  assert.equal(res.code, 0);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.recipe, 'build');
  assert.deepEqual(payload.counts, { lines: 4, issues: 2, errors: 1, warnings: 1 });
  assert.deepEqual(payload.issues, ['ERROR in main.ts:3', 'warning: unused var']);
  assert.ok(existsSync(payload.spill.path));
  const spilled = readFileSync(payload.spill.path, 'utf8');
  assert.match(spilled, /Compiling 12 modules/);
});

test('recipes: secrets are redacted in the summary and in the spill', () => {
  const spillDir = tempSpillDir();
  const secret = 'ghp_FAKErecipeSecretValue0123456789';
  const res = cliResult(['test', '--spill-dir', spillDir, '--', process.execPath, '-e',
    `console.log('not ok 1 - leaks token=FAKE' + '${secret}');process.exit(1)`]);
  assert.equal(res.code, 1);
  const payload = JSON.parse(res.stdout);
  assert.doesNotMatch(JSON.stringify(payload), /ghp_FAKErecipeSecretValue/);
  assert.match(payload.failures[0], /\[redacted\]/);
  const spilled = readFileSync(payload.spill.path, 'utf8');
  assert.doesNotMatch(spilled, /ghp_FAKErecipeSecretValue/);
});

test('recipes: --audit-log records one receipt per recipe call', () => {
  const spillDir = tempSpillDir();
  const auditLog = join(spillDir, 'audit.ndjson');
  const res = cliResult(['test', '--spill-dir', spillDir, '--audit-log', auditLog, '--audit-actor', 'tester', '--',
    process.execPath, '-e', "console.log('ok 1 - adds')"]);
  assert.equal(res.code, 0, res.stderr);
  assert.ok(existsSync(auditLog), 'audit log created');
  const receipts = readFileSync(auditLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].actor, 'tester');
  assert.equal(receipts[0].toolName, 'recipe.test');
  assert.equal(receipts[0].status, 'ok');
});

test('recipes: gh-prs keeps one compact row per PR and spills the raw listing', async () => {
  const raw = Array.from({ length: 60 }, (_, i) => ({
    number: 15000 + i,
    title: `feat(powersearch): a representative pull request title number ${i}`,
    reviewDecision: i % 3 === 0 ? 'APPROVED' : 'REVIEW_REQUIRED',
    statusCheckRollup: i % 4 === 0 ? [{ conclusion: 'FAILURE' }] : [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
    updatedAt: '2026-12-26T10:00:00Z',
  }));
  const outcome = await executeRecipe({
    name: 'gh-prs',
    operands: ['meta/astryx'],
    maxItems: 2,
    spawnFn: async () => ({ exitCode: 0, stdout: JSON.stringify(raw), stderr: '' }),
  });
  const { payload } = outcome;
  assert.equal(outcome.exitCode, 0);
  assert.equal(payload.total, 60);
  assert.equal(payload.showing, 2);
  assert.deepEqual(payload.rows[0], {
    number: 15000,
    title: 'feat(powersearch): a representative pull request title number 0',
    checks: '1 failing',
    review: 'APPROVED',
    updatedAt: '2026-12-26',
  });
  assert.ok(JSON.stringify(payload).length < 1000, 'summary stays tiny next to the raw listing');
  assert.ok(JSON.stringify(payload).length * 20 < JSON.stringify(raw).length, 'over 95% smaller than the raw gh payload');
  assert.ok(existsSync(payload.spill.path), 'raw listing lives in the spill file');
  assert.equal(summarizeGhPrs(raw).total, 60);
});

test('recipes: gh-ci reports run status and the failed jobs of failing runs', async () => {
  const runs = [
    { databaseId: 11, name: 'Publish', status: 'completed', conclusion: 'failure', headBranch: 'main', updatedAt: '2026-12-26T09:00:00Z' },
    { databaseId: 12, name: 'CI', status: 'completed', conclusion: 'success', headBranch: 'main', updatedAt: '2026-12-26T08:00:00Z' },
  ];
  const calls = [];
  const outcome = await executeRecipe({
    name: 'gh-ci',
    operands: ['meta/astryx'],
    spawnFn: async (cmd, args) => {
      calls.push(args.join(' '));
      if (args[0] === 'run' && args[1] === 'view') {
        return { exitCode: 0, stdout: JSON.stringify({ jobs: [
          { name: 'macos-latest', conclusion: 'success' },
          { name: 'windows-latest', conclusion: 'failure' },
        ] }), stderr: '' };
      }
      return { exitCode: 0, stdout: JSON.stringify(runs), stderr: '' };
    },
  });
  const { payload } = outcome;
  assert.equal(payload.total, 2);
  assert.deepEqual(payload.rows[0], {
    workflow: 'Publish',
    status: 'completed',
    conclusion: 'failure',
    branch: 'main',
    failedJobs: ['windows-latest'],
  });
  assert.deepEqual(payload.rows[1].failedJobs, []);
  assert.ok(calls.some((c) => c.includes('run view 11')), 'inspects failed run jobs');
  assert.equal(summarizeGhCi(runs).total, 2);
});

test('recipes: mcp-batch calls one tool per JSONL line and reports ok/error counts', async () => {
  const dir = tempSpillDir();
  const argsFile = join(dir, 'queries.jsonl');
  writeFileSync(argsFile, ['{"query":"alpha"}', '{"query":"beta"}', '{"query":"boom"}'].join('\n'));
  mkdirSync(dir, { recursive: true });
  const outcome = await executeRecipe({
    name: 'mcp-batch',
    operands: ['engram', 'search', argsFile],
    spillDir: dir,
    runtime: {
      registry: {
        call: async (name, input) => {
          assert.equal(name, 'mcp.engram.search');
          if (input.query === 'boom') throw new Error('upstream exploded');
          return { hits: input.query.length };
        },
      },
    },
  });
  const { payload } = outcome;
  assert.equal(outcome.exitCode, 1);
  assert.deepEqual(payload.counts, { calls: 3, ok: 2, errors: 1 });
  assert.equal(payload.ok, false);
  assert.deepEqual(payload.errors, [{ line: 3, error: 'upstream exploded' }]);
  assert.ok(existsSync(payload.spill.path));
  const spilled = JSON.parse(readFileSync(payload.spill.path, 'utf8'));
  assert.equal(spilled.length, 3);
  assert.equal(spilled[0].ok, true);
});

test('recipes: test and build require a command after --', () => {
  const res = cliResult(['test']);
  assert.equal(res.code, 2);
  assert.match(res.stderr, /requires a command/);
});

test('recipes: every recipe help mentions its usage line', () => {
  for (const name of RECIPE_NAMES) {
    assert.match(recipeHelpText(name), new RegExp(`^usage: mcp-code-mode ${name}`));
  }
});

test('recipes: a JSONL line that is not valid JSON is reported, not thrown', async () => {
  const dir = tempSpillDir();
  const argsFile = join(dir, 'bad.jsonl');
  writeFileSync(argsFile, ['{"query":"ok"}', '{not json'].join('\n'));
  const outcome = await executeRecipe({
    name: 'mcp-batch',
    operands: ['engram', 'search', argsFile],
    spillDir: dir,
    runtime: { registry: { call: async () => ({ hits: 1 }) } },
  });
  assert.equal(outcome.exitCode, 1);
  assert.deepEqual(outcome.payload.counts, { calls: 2, ok: 1, errors: 1 });
  assert.deepEqual(outcome.payload.errors, [{ line: 2, error: 'invalid JSON on this line' }]);
});

test('recipes: mcp-batch refuses more lines than the bounded maximum', async () => {
  const dir = tempSpillDir();
  const argsFile = join(dir, 'many.jsonl');
  writeFileSync(argsFile, Array.from({ length: 501 }, (_, i) => `{"i":${i}}`).join('\n'));
  await assert.rejects(
    () => executeRecipe({
      name: 'mcp-batch',
      operands: ['engram', 'search', argsFile],
      spillDir: dir,
      runtime: { registry: { call: async () => ({}) } },
    }),
    /at most 500 JSON lines/,
  );
});

test('recipes: a command killed by a signal reports exitCode 1 and the signal, never a pass', async () => {
  const spillDir = tempSpillDir();
  const res = cliResult(['test', '--spill-dir', spillDir, '--', process.execPath, '-e',
    "process.kill(process.pid, 'SIGTERM')"]);
  assert.equal(res.code, 1, 'signal termination must not exit 0');
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.exitCode, 1);
  // Windows reports a numeric code instead of a signal name; never a pass either way.
  assert.ok(payload.signal === undefined || typeof payload.signal === 'string');
  assert.equal(payload.recipe, 'test');
});

test('recipes: mcp-batch previews and spills circular and BigInt results without throwing', async () => {
  const dir = tempSpillDir();
  const argsFile = join(dir, 'odd.jsonl');
  writeFileSync(argsFile, '{"query":"circular"}\n{"query":"bigint"}');
  const circular = { name: 'node' };
  circular.self = circular;
  const outcome = await executeRecipe({
    name: 'mcp-batch',
    operands: ['engram', 'search', argsFile],
    spillDir: dir,
    runtime: { registry: { call: async (_n, input) => (input.query === 'bigint' ? { big: 10n } : circular) } },
  });
  assert.equal(outcome.exitCode, 0, 'serializable results stay ok');
  const payload = outcome.payload;
  assert.equal(payload.counts.ok, 2);
  assert.ok(existsSync(payload.spill.path));
  const spilled = readFileSync(payload.spill.path, 'utf8');
  assert.match(spilled, /\[Circular\]/, 'circular values are marked in the spill');
  assert.match(spilled, /10n|"10"/, 'BigInt survives serialization');
});

test('recipes: build ignores lines that report the absence of problems', () => {
  const summary = summarizeBuildOutput(
    'Build finished with 0 errors and no warnings\n0 errors\nwarning-free output\nERROR in main.ts:3\nwarning: unused var\n',
    '',
  );
  assert.deepEqual(summary.counts, { lines: 5, issues: 2, errors: 1, warnings: 1 });
  assert.deepEqual(summary.issues, ['ERROR in main.ts:3', 'warning: unused var']);
});

test('recipes: a spill write failure is reported as degraded, not silent', () => {
  const dir = tempSpillDir();
  const fileAsDir = join(dir, 'not-a-dir');
  writeFileSync(fileAsDir, 'x');
  const res = cliResult(['test', '--spill-dir', fileAsDir, '--', process.execPath, '-e', "console.log('ok 1')"]);
  assert.equal(res.code, 0, 'command exit code still wins');
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.spillDegraded, true);
  assert.equal(payload.spill.path, null);
  assert.ok(payload.spill.error);
  assert.match(res.stderr, /spill/);
});

test('recipes: gh-ci asks gh for databaseId so failed-job lookups work in production', async () => {
  const asked = [];
  const outcome = await executeRecipe({
    name: 'gh-ci',
    operands: ['meta/astryx'],
    spawnFn: async (_cmd, args) => {
      asked.push(args.join(' '));
      if (args[1] === 'view') {
        return { exitCode: 0, stdout: JSON.stringify({ jobs: [{ name: 'windows-latest', conclusion: 'failure' }] }), stderr: '' };
      }
      return { exitCode: 0, stdout: JSON.stringify([
        { databaseId: 99, name: 'Publish', status: 'completed', conclusion: 'failure', headBranch: 'main' },
      ]), stderr: '' };
    },
  });
  const listCall = asked.find((a) => a.includes('run list'));
  assert.match(listCall, /databaseId/, 'gh run list must request databaseId');
  assert.deepEqual(outcome.payload.rows[0].failedJobs, ['windows-latest']);
});

test('recipes: a rejected mcp-batch input exits 2 without running the tool', () => {
  const dir = tempSpillDir();
  const argsFile = join(dir, 'huge.jsonl');
  writeFileSync(argsFile, `${'{"a":1}\n'.repeat(400000)}`);
  const res = cliResult(['mcp-batch', 'engram', 'search', argsFile]);
  assert.equal(res.code, 2);
  assert.match(res.stderr, /over the .*byte limit/);
});

test('recipes: mcp-batch writes one audit receipt for the batch', () => {
  const dir = tempSpillDir();
  const argsFile = join(dir, 'audited.jsonl');
  const auditLog = join(dir, 'audit.ndjson');
  writeFileSync(argsFile, '{"query":"alpha"}');
  const res = cliResult(['mcp-batch', 'engram', 'search', argsFile, '--audit-log', auditLog, '--audit-actor', 'tester']);
  assert.equal(res.code, 1, 'no runtime configured, so the call fails but the batch still reports');
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.recipe, 'mcp-batch');
  assert.ok(existsSync(auditLog), 'audit log created for the batch');
  const receipts = readFileSync(auditLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(receipts[0].toolName, 'recipe.mcp-batch');
  assert.equal(receipts[0].actor, 'tester');
});

test('recipes: mcp-batch refuses a symlink pointing outside the budget', () => {
  const dir = tempSpillDir();
  const target = join(dir, 'real.jsonl');
  writeFileSync(target, '{"query":"alpha"}');
  const link = join(dir, 'link.jsonl');
  try {
    symlinkSync(target, link);
  } catch {
    return; // Windows without symlink privileges: nothing to assert here
  }
  const res = cliResult(['mcp-batch', 'engram', 'search', link]);
  assert.equal(res.code, 2);
  assert.match(res.stderr, /regular file/);
});

test('recipes: gh-prs help no longer advertises the unsupported --limit flag', () => {
  assert.doesNotMatch(recipeHelpText('gh-prs'), /--limit/);
});

test('recipes: build keeps mixed-count diagnostics and classifies them separately', () => {
  const summary = summarizeBuildOutput('1 error and 0 warnings\n0 errors, 2 warnings\n', '');
  assert.deepEqual(summary.counts, { lines: 2, issues: 2, errors: 1, warnings: 1 });
  assert.deepEqual(summary.issues, ['1 error and 0 warnings', '0 errors, 2 warnings']);
});

test('recipes: multi-byte UTF-8 output survives chunk boundaries', async () => {
  const out = await spawnRecipeCommand(process.execPath, ['-e', "process.stdout.write('€'.repeat(200000))"]);
  assert.equal(out.exitCode, 0);
  assert.equal(out.stdout.includes('\uFFFD'), false, 'no replacement characters across chunk splits');
  assert.equal(out.stdout.length, 200000);
});

test('recipes: a command writing past the output cap is terminated and marked truncated', async () => {
  const out = await spawnRecipeCommand(process.execPath, ['-e',
    "const line='x'.repeat(1024); for (let i=0;i<2000;i++) process.stdout.write(line); console.log('ok 1 - done')"
  ], { maxOutputBytes: 1024 });
  assert.notEqual(out.exitCode, 0, 'a truncated command must not exit 0');
  assert.equal(out.truncated, true);
  assert.equal(out.outputTruncated, true);
  assert.ok(out.stdout.length < 4096, 'retained text stays bounded');
});

test('recipes: a secret that straddles the title clip point is still redacted', async () => {
  const token = `ghp_${'B'.repeat(20)}`;
  const title = `${'a'.repeat(48)} ${token}`;
  assert.equal(title.length, 73);
  const outcome = await executeRecipe({
    name: 'gh-prs',
    operands: ['meta/astryx'],
    spawnFn: async () => ({
      exitCode: 0,
      stdout: JSON.stringify([{ number: 1, title, reviewDecision: 'NONE', statusCheckRollup: [], updatedAt: '2026-12-26T00:00:00Z' }]),
      stderr: '',
    }),
  });
  const row = outcome.payload.rows[0];
  assert.match(row.title, /\[redacted\]/);
  assert.doesNotMatch(row.title, /ghp_/);
});

test('recipes: gh-ci scrubs every summary string, not only PR titles', async () => {
  const token = `ghp_${'C'.repeat(24)}`;
  const runs = [{
    databaseId: 5, name: `CI ${token}`, status: 'completed', conclusion: 'failure', headBranch: `br-${token}`, updatedAt: '2026-12-26T00:00:00Z',
  }];
  const outcome = await executeRecipe({
    name: 'gh-ci',
    operands: ['meta/astryx'],
    spawnFn: async (_cmd, args) => (args[1] === 'view'
      ? { exitCode: 0, stdout: JSON.stringify({ jobs: [{ name: `job-${token}`, conclusion: 'failure' }] }), stderr: '' }
      : { exitCode: 0, stdout: JSON.stringify(runs), stderr: '' }),
  });
  const row = outcome.payload.rows[0];
  assert.doesNotMatch(JSON.stringify(outcome.payload), new RegExp(token));
  assert.match(row.workflow, /\[redacted\]/);
  assert.match(row.branch, /\[redacted\]/);
  assert.match(row.failedJobs[0], /\[redacted\]/);
});

test('recipes: gh-ci marks an unavailable failed-job lookup instead of an empty list', async () => {
  const runs = [{ databaseId: 77, name: 'Publish', status: 'completed', conclusion: 'failure', headBranch: 'main' }];
  const outcome = await executeRecipe({
    name: 'gh-ci',
    operands: ['meta/astryx'],
    spawnFn: async (_cmd, args) => (args[1] === 'view'
      ? { exitCode: 1, stdout: '', stderr: 'lookup failed' }
      : { exitCode: 0, stdout: JSON.stringify(runs), stderr: '' }),
  });
  assert.deepEqual(outcome.payload.failedJobsUnavailable, [77]);
  assert.equal(outcome.payload.rows[0].failedJobsUnavailable, true);
  assert.deepEqual(outcome.payload.rows[0].failedJobs, []);
});

test('recipes: gh-ci spill holds the enriched failedJobs of each run', async () => {
  const spillDir = tempSpillDir();
  const runs = [{ databaseId: 78, name: 'CI', status: 'completed', conclusion: 'failure', headBranch: 'main' }];
  const outcome = await executeRecipe({
    name: 'gh-ci',
    operands: ['meta/astryx'],
    spillDir,
    spawnFn: async (_cmd, args) => (args[1] === 'view'
      ? { exitCode: 0, stdout: JSON.stringify({ jobs: [{ name: 'windows-latest', conclusion: 'failure' }] }), stderr: '' }
      : { exitCode: 0, stdout: JSON.stringify(runs), stderr: '' }),
  });
  const spilled = JSON.parse(readFileSync(outcome.payload.spill.path, 'utf8'));
  assert.deepEqual(spilled[0].failedJobs, ['windows-latest']);
});

test('recipes: a batch response over the per-entry cap stays valid JSON in the spill', async () => {
  const dir = tempSpillDir();
  const argsFile = join(dir, 'big.jsonl');
  writeFileSync(argsFile, '{"query":"big"}');
  const outcome = await executeRecipe({
    name: 'mcp-batch',
    operands: ['engram', 'search', argsFile],
    spillDir: dir,
    runtime: { registry: { call: async () => ({ message: 'a'.repeat(70000) }) } },
  });
  assert.equal(outcome.exitCode, 0);
  const spilled = JSON.parse(readFileSync(outcome.payload.spill.path, 'utf8'));
  assert.equal(spilled.length, 1);
  assert.equal(spilled[0].line, 1);
  assert.equal(spilled[0].truncated, true);
  assert.equal(typeof spilled[0].preview, 'string');
});

test('recipes: mcp-batch enforces the CLI policy before calling the tool', async () => {
  const dir = tempSpillDir();
  const argsFile = join(dir, 'denied.jsonl');
  writeFileSync(argsFile, '{"query":"x"}');
  let called = 0;
  const outcome = await executeRecipe({
    name: 'mcp-batch',
    operands: ['filesystem', 'delete_file', argsFile],
    spillDir: dir,
    authorize: async () => { throw new Error('denied by policy'); },
    runtime: { registry: { call: async () => { called += 1; return {}; } } },
  });
  assert.equal(called, 0, 'policy denial must happen before dispatch');
  assert.equal(outcome.exitCode, 1);
  assert.equal(outcome.payload.counts.ok, 0);
  assert.match(outcome.payload.errors[0].error, /denied by policy/);
});

test('recipes: a failing run records an error audit receipt, not ok', () => {
  const spillDir = tempSpillDir();
  const auditLog = join(spillDir, 'audit.ndjson');
  const res = cliResult(['test', '--spill-dir', spillDir, '--audit-log', auditLog, '--',
    process.execPath, '-e', "console.log('not ok 1 - fails');process.exit(1)"]);
  assert.equal(res.code, 1);
  const receipts = readFileSync(auditLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].status, 'error');
});

test('recipes: --no-spill skips the recipe spill artifact', () => {
  const spillDir = tempSpillDir();
  const res = cliResult(['test', '--spill-dir', spillDir, '--no-spill', '--', process.execPath, '-e', "console.log('ok 1')"]);
  assert.equal(res.code, 0, res.stderr);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.spill.path, null);
  assert.equal(payload.spill.skipped, true);
  assert.equal(payload.spillDegraded, undefined);
  assert.deepEqual(readdirSync(spillDir), []);
});

test('recipes: --validate and --dry-run are rejected for recipes', () => {
  const res = cliResult(['test', '--validate', '--', process.execPath, '-e', "console.log('ok 1')"]);
  assert.equal(res.code, 2);
  assert.match(res.stderr, /cannot be combined with the test recipe/);
  assert.equal(res.stdout.trim(), '');
});

test('recipes: --timeout-ms stops a slow recipe command', () => {
  const spillDir = tempSpillDir();
  const started = Date.now();
  const res = cliResult(['test', '--timeout-ms', '300', '--spill-dir', spillDir, '--',
    process.execPath, '-e', 'setTimeout(() => {}, 15000)']);
  assert.equal(res.code, 1, res.stderr);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.timedOut, true);
  assert.ok(Date.now() - started < 8000, 'timeout fired well before the command ended');
});

test('recipes: mcp-batch honours the configured per-run quotas', async () => {
  const dir = tempSpillDir();
  const argsFile = join(dir, 'quota.jsonl');
  writeFileSync(argsFile, ['{"query":"a"}', '{"query":"b"}'].join('\n'));
  const dispatch = createRunDispatch({ quotas: normalizeQuotaLimits({ maxToolCalls: 1 }) });
  assert.ok(dispatch, 'quota dispatch is created');
  const outcome = await executeRecipe({
    name: 'mcp-batch',
    operands: ['engram', 'search', argsFile],
    spillDir: dir,
    dispatch,
    runtime: { registry: { call: async () => ({ hits: 1 }) } },
  });
  assert.equal(outcome.exitCode, 1);
  assert.deepEqual(outcome.payload.counts, { calls: 2, ok: 1, errors: 1 });
  assert.match(outcome.payload.errors[0].error, /quota exceeded/);
});

test('recipes: a timed-out mcp-batch stops dispatching and marks the spill partial', async () => {
  const dir = tempSpillDir();
  const argsFile = join(dir, 'slow.jsonl');
  writeFileSync(argsFile, ['{"query":"a"}', '{"query":"b"}', '{"query":"c"}', '{"query":"d"}', '{"query":"e"}'].join('\n'));
  const outcome = await executeRecipe({
    name: 'mcp-batch',
    operands: ['engram', 'search', argsFile],
    spillDir: dir,
    timeoutMs: 120,
    runtime: { registry: { call: async () => { await new Promise((r) => setTimeout(r, 200)); return { ok: 1 }; } } },
  });
  assert.equal(outcome.exitCode, 1);
  assert.equal(outcome.payload.cancelled, true);
  assert.equal(outcome.payload.timedOut, true);
  assert.equal(outcome.payload.counts.calls, 5);
  assert.equal(outcome.payload.counts.dispatched, 4);
  const spilled = JSON.parse(readFileSync(outcome.payload.spill.path, 'utf8'));
  const note = spilled[spilled.length - 1];
  assert.equal(note.cancelled, true);
  assert.equal(note.dispatched, 4);
  assert.equal(note.total, 5);
  assert.equal(note.reason, 'timeout');
});
