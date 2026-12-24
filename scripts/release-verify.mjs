#!/usr/bin/env node
// Verifies that a release actually landed: merged to main, published by the tag workflow, and
// visible on the npm registry. Exits non-zero when any evidence is missing.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const version = pkg.version;
const tag = `v${version}`;

function run(cmd, args) {
  // npm is a .cmd shim on Windows, so it needs a shell there.
  const shell = process.platform === 'win32' && cmd === 'npm';
  return execFileSync(cmd, args, { encoding: 'utf8', shell }).trim();
}

const checks = [];
function check(name, fn) {
  try {
    const detail = fn();
    checks.push({ name, ok: true, detail });
  } catch (error) {
    checks.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
  }
}

check('main has the released version', () => {
  const repo = run('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']);
  const raw = run('gh', ['api', `repos/${repo}/contents/package.json?ref=main`, '--jq', '.content']);
  const onMain = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')).version;
  if (onMain !== version) throw new Error(`main has ${onMain}, expected ${version}`);
  return onMain;
});

check(`Publish workflow for ${tag} succeeded`, () => {
  const raw = run('gh', ['run', 'list', '--workflow', 'Publish', '--limit', '30',
    '--json', 'headBranch,conclusion,url']);
  const runs = JSON.parse(raw).filter((entry) => entry.headBranch === tag);
  if (runs.length === 0) throw new Error(`no Publish run found for ${tag}`);
  const latest = runs[0];
  if (latest.conclusion !== 'success') throw new Error(`latest Publish run is ${latest.conclusion} (${latest.url})`);
  return latest.url;
});

check('npm registry serves the released version', () => {
  const published = run('npm', ['view', pkg.name, 'version']).split('\n').pop();
  if (published !== version) throw new Error(`registry has ${published}, expected ${version}`);
  return published;
});

for (const entry of checks) {
  console.log(`${entry.ok ? 'ok  ' : 'FAIL'} ${entry.name}${entry.ok ? ` — ${entry.detail}` : ` — ${entry.detail}`}`);
}
const failed = checks.filter((entry) => !entry.ok).length;
console.log(JSON.stringify({ ok: failed === 0, version, checks: checks.length, failed }));
process.exit(failed === 0 ? 0 : 1);
