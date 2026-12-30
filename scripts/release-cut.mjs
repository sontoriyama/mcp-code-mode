#!/usr/bin/env node
// One-shot release: bump the version everywhere, open and merge the PR, tag the merged commit,
// wait for Publish, and verify the release landed. Implements docs/release-runbook.md in one call.
//
// Usage:
//   npm run release:cut -- patch|minor|major   # bump relative to package.json
//   npm run release:cut -- --version 2.37.0    # explicit version
//   npm run release:cut -- patch --dry-run     # show the plan, change nothing
//   npm run release:cut -- patch --no-merge    # stop after the PR is opened
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const ROOT = new URL('..', import.meta.url);
const MANIFEST_FILES = [
  'package.json',
  'server.json',
  'gemini-extension.json',
  '.claude-plugin/plugin.json',
  '.claude-plugin/marketplace.json',
  'README.md',
];

export function computeNextVersion(current, bump) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(current);
  if (!match) throw new Error(`not a semver version: ${current}`);
  const [major, minor, patch] = match.slice(1).map(Number);
  if (bump === 'patch') return `${major}.${minor}.${patch + 1}`;
  if (bump === 'minor') return `${major}.${minor + 1}.0`;
  if (bump === 'major') return `${major + 1}.0.0`;
  throw new Error(`unknown bump type: ${bump} (use patch, minor or major)`);
}

export function bumpVersionInText(text, from, to) {
  if (from === to) return text;
  return text.split(from).join(to);
}

export function headingFor(version, date) {
  return `## [${version}] - ${date}`;
}

export function sealChangelog(text, version, date) {
  const heading = headingFor(version, date);
  if (/^## \[Unreleased\]$/m.test(text)) {
    return text.replace(/^## \[Unreleased\]$/m, heading);
  }
  const firstSection = text.search(/^## \[/m);
  const insertAt = firstSection === -1 ? text.length : firstSection;
  const section = `${heading}\n\n### Changed\n\n- Version release.\n\n`;
  return text.slice(0, insertAt) + section + text.slice(insertAt);
}

function run(cmd, args, options = {}) {
  const shell = process.platform === 'win32' && cmd === 'npm';
  return execFileSync(cmd, args, { encoding: 'utf8', shell, cwd: ROOT, ...options }).trim();
}

function runGh(args) {
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      return execFileSync('gh', args, { encoding: 'utf8', cwd: ROOT }).trim();
    } catch (error) {
      const detail = String(error?.stderr ?? error?.message ?? error);
      const transient = /error connecting to api\.github\.com|HTTP 5\d\d|timeout|EAI_AGAIN|ECONNRESET/i.test(detail);
      if (attempt === 4 || !transient) throw error;
      console.error(`gh ${args[0]} ${args[1] ?? ''} failed transiently, retrying (${attempt}/4)`);
      sleep(5000);
    }
  }
  throw new Error('unreachable');
}

function step(message) {
  console.log(`\n== ${message}`);
}

function read(file) {
  return readFileSync(new URL(file, ROOT), 'utf8');
}

function write(file, text) {
  writeFileSync(new URL(file, ROOT), text);
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function waitForCi(pr) {
  for (let attempt = 0; attempt < 90; attempt += 1) {
    const raw = runGh(['pr', 'view', String(pr), '--json', 'statusCheckRollup']);
    const rollup = JSON.parse(raw).statusCheckRollup ?? [];
    const pending = rollup.filter((check) => {
      const state = check.status ?? check.state;
      return state !== 'COMPLETED' && state !== 'SUCCESS' && state !== 'SKIPPING';
    });
    const failed = rollup.filter((check) => {
      const state = check.status ?? check.state;
      const conclusion = check.conclusion ?? check.state;
      return state === 'COMPLETED' && !['SUCCESS', 'NEUTRAL', 'SKIPPED', 'SKIPPING'].includes(conclusion);
    });
    if (failed.length > 0) {
      throw new Error(`CI failed: ${failed.map((c) => c.name ?? c.context).join(', ')}`);
    }
    if (pending.length === 0 && rollup.length > 0) return;
    sleep(20000);
  }
  throw new Error(`timed out waiting for CI on PR #${pr}`);
}

function waitForMainCi(sha) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const raw = runGh(['run', 'list', '--workflow', 'CI', '--branch', 'main', '--limit', '20',
      '--json', 'headSha,status,conclusion,url']);
    const entry = JSON.parse(raw).find((runEntry) => runEntry.headSha === sha);
    if (entry && entry.status === 'completed') {
      if (entry.conclusion !== 'success') {
        throw new Error(`CI on main for ${sha} ended ${entry.conclusion}: ${entry.url}`);
      }
      return entry.url;
    }
    sleep(20000);
  }
  throw new Error(`timed out waiting for CI on main for ${sha}`);
}

function waitForWorkflow(workflow, tag) {
  for (let attempt = 0; attempt < 90; attempt += 1) {
    const raw = runGh(['run', 'list', '--workflow', workflow, '--limit', '30',
      '--json', 'headBranch,status,conclusion,url']);
    const runs = JSON.parse(raw).filter((entry) => entry.headBranch === tag);
    const latest = runs[0];
    if (latest && latest.status === 'completed') {
      if (latest.conclusion !== 'success') throw new Error(`${workflow} for ${tag} ended ${latest.conclusion}: ${latest.url}`);
      return latest.url;
    }
    sleep(20000);
  }
  throw new Error(`timed out waiting for ${workflow} on ${tag}`);
}

function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const noMerge = argv.includes('--no-merge');
  const versionFlag = argv.indexOf('--version');
  const bumpArg = argv.find((arg) => ['patch', 'minor', 'major'].includes(arg));
  const current = JSON.parse(read('package.json')).version;
  const version = versionFlag !== -1
    ? argv[versionFlag + 1]
    : computeNextVersion(current, bumpArg ?? 'patch');
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`invalid version: ${version}`);
  const tag = `v${version}`;
  const today = new Date().toISOString().slice(0, 10);

  step(`Release ${tag} (was ${current})${dryRun ? ' [dry run]' : ''}`);
  const dirty = run('git', ['status', '--porcelain']);
  if (dirty) throw new Error(`working tree is dirty:\n${dirty}`);
  const branch = run('git', ['branch', '--show-current']);
  if (branch !== 'main' && !dryRun) throw new Error(`switch to main first (currently on ${branch})`);
  if (!dryRun) run('git', ['pull', '--ff-only', 'origin', 'main']);

  if (dryRun) {
    step(`Would bump ${MANIFEST_FILES.join(', ')} from ${current} to ${version}`);
    step(`Would seal CHANGELOG.md with ${headingFor(version, today)}`);
    step('Dry run complete: no commit, PR, tag or publish was created.');
    return;
  }

  for (const file of MANIFEST_FILES) {
    write(file, bumpVersionInText(read(file), current, version));
  }
  write('CHANGELOG.md', sealChangelog(read('CHANGELOG.md'), version, today));

  step('Committing the version bump on a release branch');
  run('git', ['checkout', '-b', `release/${tag}`]);
  run('git', ['add', '-A']);
  run('git', ['commit', '-m', `chore(release): ${tag}`]);
  run('git', ['push', '-u', 'origin', `release/${tag}`]);

  step('Opening the pull request');
  const prUrl = runGh(['pr', 'create', '--base', 'main', '--head', `release/${tag}`,
    '--title', `chore(release): ${tag}`,
    '--body', `Version bump to ${version}. No source changes beyond the release bump.`]);
  console.log(prUrl);
  const prNumber = prUrl.split('/').pop();
  if (noMerge) {
    step(`PR #${prNumber} opened. Merge it when CI is green, then tag ${tag}.`);
    return;
  }

  step('Waiting for CI on the pull request');
  waitForCi(prNumber);

  step('Merging the pull request');
  runGh(['pr', 'merge', prNumber, '--merge', '--admin']);
  const state = JSON.parse(runGh(['pr', 'view', prNumber, '--json', 'state'])).state;
  if (state !== 'MERGED') throw new Error(`PR #${prNumber} is ${state}, not MERGED`);
  run('git', ['checkout', 'main']);
  run('git', ['pull', '--ff-only', 'origin', 'main']);

  // Pull requests run the reduced matrix, so the full Node 20 / 22 / 24 and macOS
  // coverage lands with the CI run on main. Wait for it before tagging: the tag must
  // not publish a version whose full-matrix checks have not passed yet.
  const mergedSha = run('git', ['rev-parse', 'HEAD']);
  step(`Waiting for CI on main for the merged commit ${mergedSha.slice(0, 12)}`);
  console.log(waitForMainCi(mergedSha));

  step(`Tagging the merged commit ${tag}`);
  run('git', ['tag', '-a', tag, '-m', tag]);
  run('git', ['push', 'origin', tag]);

  step(`Waiting for the Publish workflow of ${tag}`);
  const publishUrl = waitForWorkflow('Publish', tag);
  console.log(publishUrl);

  step('Verifying the release landed (waiting for npm registry propagation)');
  let verified = false;
  for (let attempt = 1; attempt <= 15; attempt += 1) {
    try {
      console.log(run('npm', ['run', '--silent', 'release:verify']));
      verified = true;
      break;
    } catch (error) {
      const detail = String(error?.stdout ?? error?.message ?? '');
      if (attempt === 15 || !/npm registry serves the released version/.test(detail)) throw error;
      console.error(`registry has not propagated ${version} yet (${attempt}/15), waiting 20s`);
      sleep(20000);
    }
  }
  if (!verified) throw new Error('release:verify did not pass');

  step('Done. Next: npm i -g . && mcp-code-mode --install-skill all --force && mcp-code-mode --doctor --compact');
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
