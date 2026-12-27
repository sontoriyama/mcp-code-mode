// Ronda 11m / T3 (S4): loose `gh issue view`, `gh pr view` and `gh api .../timeline`
// commands are routed to the deny-only `gh-issue` and `gh-prs` recipes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyNoisyCommand } from '../src/recipe-rules.mjs';

test('R11m recipe-rules: loose `gh issue view` routes to gh-issue (deny-only)', () => {
  assert.deepEqual(classifyNoisyCommand('gh issue view 123'), {
    recipe: 'gh-issue',
    suggestedCommand: 'mcp-code-mode gh-issue 123',
    canRewrite: false,
  });

  const withRepo = [
    'gh issue view 123 -R owner/repo',
    'gh -R owner/repo issue view 123',
    'gh issue view 123 --repo owner/repo',
    'gh issue view --repo=owner/repo 123',
    'gh issue view 123 -R=owner/repo',
  ];
  for (const cmd of withRepo) {
    assert.deepEqual(
      classifyNoisyCommand(cmd),
      { recipe: 'gh-issue', suggestedCommand: 'mcp-code-mode gh-issue owner/repo 123', canRewrite: false },
      `wrong classification for ${JSON.stringify(cmd)}`,
    );
  }

  // Other flags (with and without values) keep the real issue number.
  assert.deepEqual(classifyNoisyCommand('gh issue view 123 --json title,body'), {
    recipe: 'gh-issue',
    suggestedCommand: 'mcp-code-mode gh-issue 123',
    canRewrite: false,
  });
  assert.deepEqual(classifyNoisyCommand('gh issue view 123 -R owner/repo --comments'), {
    recipe: 'gh-issue',
    suggestedCommand: 'mcp-code-mode gh-issue owner/repo 123',
    canRewrite: false,
  });

  // A `-R` value that is not a valid repo is ignored, the number still survives.
  assert.deepEqual(classifyNoisyCommand('gh issue view 123 -R not-a-repo'), {
    recipe: 'gh-issue',
    suggestedCommand: 'mcp-code-mode gh-issue 123',
    canRewrite: false,
  });
});

test('R11m recipe-rules: loose `gh api .../issues/<n>/timeline` routes to gh-issue (deny-only)', () => {
  const expected = {
    recipe: 'gh-issue',
    suggestedCommand: 'mcp-code-mode gh-issue owner/name 123',
    canRewrite: false,
  };
  const cases = [
    'gh api repos/owner/name/issues/123/timeline',
    'gh api repos/owner/name/issues/123/timeline?per_page=100&page=2',
    'gh api --paginate --slurp repos/owner/name/issues/123/timeline',
    'gh api repos/owner/name/issues/123/timeline --paginate',
    'gh api -f per_page=100 repos/owner/name/issues/123/timeline',
  ];
  for (const cmd of cases) {
    assert.deepEqual(classifyNoisyCommand(cmd), expected, `wrong classification for ${JSON.stringify(cmd)}`);
  }
});

test('R11m recipe-rules: loose `gh pr view` routes to gh-prs (deny-only)', () => {
  assert.deepEqual(classifyNoisyCommand('gh pr view 42'), {
    recipe: 'gh-prs',
    suggestedCommand: 'mcp-code-mode gh-prs',
    canRewrite: false,
  });

  const withRepo = [
    'gh pr view 42 -R owner/repo',
    'gh pr view 42 --repo owner/repo',
    'gh pr view 42 --repo=owner/repo',
    'gh -R owner/repo pr view 42',
  ];
  for (const cmd of withRepo) {
    assert.deepEqual(
      classifyNoisyCommand(cmd),
      { recipe: 'gh-prs', suggestedCommand: 'mcp-code-mode gh-prs owner/repo', canRewrite: false },
      `wrong classification for ${JSON.stringify(cmd)}`,
    );
  }

  assert.deepEqual(classifyNoisyCommand('gh pr view 42 --json title,files -R owner/repo'), {
    recipe: 'gh-prs',
    suggestedCommand: 'mcp-code-mode gh-prs owner/repo',
    canRewrite: false,
  });
});

test('R11m recipe-rules: already-wrapped and untouched gh commands stay null', () => {
  const untouched = [
    'gh issue list',
    'gh issue list -R owner/repo',
    'gh issue create --title "x"',
    'gh pr list',
    'gh pr create --fill',
    'gh api repos/o/r/issues/1/comments',
    'gh api repos/o/r/issues/1',
    'gh repo view owner/repo',
    'mcp-code-mode gh-issue owner/repo 123',
    'mcp-code-mode gh-prs owner/repo',
    'node C:/x/run.mjs gh-issue owner/repo 123',
    'node run.mjs gh-prs owner/repo',
  ];
  for (const cmd of untouched) {
    assert.equal(classifyNoisyCommand(cmd), null, `expected null for ${JSON.stringify(cmd)}`);
  }

  // gh-ci keeps its previous behaviour.
  assert.deepEqual(classifyNoisyCommand('gh run view 123 --log -R owner/repo'), {
    recipe: 'gh-ci',
    suggestedCommand: 'mcp-code-mode gh-ci owner/repo',
    canRewrite: false,
  });
});

test('R11m recipe-rules: compound gh issue view command is still classified and never rewritable', () => {
  const compound = classifyNoisyCommand('gh issue view 1 -R o/r && echo hi');
  assert.deepEqual(compound, {
    recipe: 'gh-issue',
    suggestedCommand: 'mcp-code-mode gh-issue o/r 1',
    canRewrite: false,
  });

  const compoundPr = classifyNoisyCommand('gh pr view 1 -R o/r && echo hi');
  assert.deepEqual(compoundPr, {
    recipe: 'gh-prs',
    suggestedCommand: 'mcp-code-mode gh-prs o/r',
    canRewrite: false,
  });
});

test('R11m recipe-rules: browser-mode gh issue/pr view is never classified (--web/-w)', async () => {
  const browser = [
    'gh issue view 123 --web',
    'gh pr view 42 --web',
    'gh issue view 123 -w',
    'gh pr view 42 -R owner/repo -w',
  ];
  for (const cmd of browser) {
    assert.equal(classifyNoisyCommand(cmd), null, `expected null for ${JSON.stringify(cmd)}`);
  }

  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const { renderGuardExtensionSource } = await import('../src/pi-extension.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'mcm-web-'));
  const file = join(dir, 'guard.mjs');
  try {
    writeFileSync(file, renderGuardExtensionSource(), 'utf8');
    const mod = await import(pathToFileURL(file).href + `?t=${Date.now()}${Math.random()}`);
    for (const cmd of browser) {
      assert.equal(mod.classifyGuardCommand(cmd), null, `guard must leave ${JSON.stringify(cmd)} alone`);
    }
    assert.deepEqual(mod.classifyGuardCommand('gh issue view 123'), {
      recipe: 'gh-issue',
      suggestedCommand: 'mcp-code-mode gh-issue 123',
      canRewrite: false,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
