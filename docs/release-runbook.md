# Release runbook

The order below is the only one that has produced green, verifiable releases in this repository.
Skipping a step is what makes a release look done when it is not.

**A merged PR is released, not parked.** Unless the user explicitly says not to release, the flow
ends at step 7 with a published, verified version. Never stop after the merge saying the change is
pushed but unreleased, and never ask whether to release: bump the version (`package.json`,
`CHANGELOG.md`, `server.json`, and any doc quoting the version) on the PR branch so the merged
`main` commit already carries it.

## One command

```bash
npm run release:cut -- patch     # or minor / major
npm run release:cut -- --version 2.37.0
npm run release:cut -- patch --dry-run    # plan only
npm run release:cut -- patch --no-merge   # stop after the PR is open
```

`release:cut` does the whole list below in one run: it bumps `package.json`, `server.json`,
`gemini-extension.json`, `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` and the
README snippets, seals the `## [Unreleased]` section of `CHANGELOG.md` with the new version and
today's date, commits on `release/vX.Y.Z`, opens the PR, waits for CI, merges with `--admin`,
tags the merged commit, waits for `Publish`, and finishes with `npm run release:verify`.
It refuses to start on a dirty tree or off `main`. The manual steps below are the fallback when
something needs to be done by hand.

## Steps (manual fallback)

1. **Branch work is pushed, then a PR is opened.** CI (`ci.yml`) only triggers on `pull_request`
   and `push` to `main`; pushing a branch alone produces no CI run. The version bump for the release
   belongs to this branch, so the merge lands a `main` that is already releasable.
2. **Wait for every PR check to be green.** Pull requests run the reduced CI matrix (`unit`,
   Linux + Windows on Node 24, and one OS per auxiliary job), so the full Node 20 / 22 / 24 and
   macOS coverage comes from the `CI` run on `main` in step 6. Branch protection refuses the merge
   while any check is not `pass`. Auto-merge is disabled in this repo (`enablePullRequestAutoMerge`), so the merge
   has to be issued after the checks finish.
   - Hosted macOS runners sometimes cancel a queued job without ever starting it
     (`conclusion: cancelled`, empty `steps`, 15-minute wall clock, `startedAt` = queue time).
     That is infrastructure, not the code: rerun with `gh run rerun <run-id> --failed`.
   - Rerunning a cancelled macOS job is cheaper than pushing a new commit.
3. **Merge the PR into `main`.** Verify the merge commit: `git log --oneline -1` after
   `git checkout main && git pull --ff-only origin main`.
4. **Wait for the `CI` workflow on `main` for that merge commit** to reach `success`. Pull
   requests run the reduced matrix, so this run is the one that proves Node 20 / 22 and macOS on
   the released code. Tagging before it finishes would publish an unverified version.
5. **Tag the merged `main` commit** (`git tag -a vX.Y.Z && git push origin vX.Y.Z`).
   Tagging before the merge tags the wrong commit; the `Publish` workflow then fails its
   `tag vs package.json` guard and nothing is published.
6. **Wait for the `Publish` workflow** of that tag to reach `success`. Publishing is asynchronous.
7. **Verify the three evidences** with `npm run release:verify`:
   - `main` carries `package.json` with the released version (merge landed),
   - the `Publish` run for `vX.Y.Z` is `success`,
   - `npm view @sontoriyama/mcp-code-mode version` returns that version.
8. **Update the local install** (`npm i -g .` from the merged checkout), then
   `mcp-code-mode --install-skill all --force` and `mcp-code-mode --doctor --compact`.

## Gotchas

- **`min-release-age=3`** (see the supply-chain policy) rejects installing a version published
  moments ago from the registry. Install from the local checkout (`npm i -g .`) instead of
  relaxing the policy with `--min-release-age=0`.
- **Never tag before the merge** and never reuse a tag after a failed `Publish`: delete it
  (`git tag -d vX.Y.Z && git push origin :refs/tags/vX.Y.Z`) and retag the merged commit.
- **`gh run rerun --failed`** reruns only failed/cancelled jobs; a full rerun costs another
  full matrix (14 jobs on `main`, 7 on a pull request).
- **The fast group fails first.** `npm test` runs `npm run test:fast` before `npm run test:slow`;
  when a PR's unit test fails, run `npm run test:fast` alone to iterate in under a minute.
- **A release is not done** until step 7 prints `ok` for every check.
