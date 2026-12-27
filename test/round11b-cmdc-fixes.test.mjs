import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRunnerOutput } from '../src/recipe-runners.mjs';
import { classifyNoisyCommand, evaluatePreToolUseHook } from '../src/hook-enforce.mjs';

test('R11b parseNodeTest: reads YAML block scalar error body (|-, |+, >)', () => {
  const tap = [
    'TAP version 13',
    'not ok 1 - strict equality',
    '  ---',
    '  duration_ms: 1.23',
    '  location: \'test/math.test.mjs:10:3\'',
    '  error: |-',
    '    Expected values to be strictly equal:',
    '',
    '    2 !== 99',
    '  code: \'ERR_ASSERTION\'',
    '  ...',
    'not ok 2 - folded block',
    '  ---',
    '  error: >',
    '    First line',
    '    second line',
    '  ...',
    'not ok 3 - keep chomp',
    '  ---',
    '  error: |+',
    '    Alpha error',
    '    beta detail',
    '',
    '  ...',
    'not ok 4 - empty block',
    '  ---',
    '  error: |-',
    '  code: \'ERR_ASSERTION\'',
    '  ...',
    'not ok 5 - single line unchanged',
    '  ---',
    '  error: \'boom\'',
    '  ...',
    'not ok 6 - nested location and error text do not overwrite metadata',
    '  ---',
    '  location: \'test/real.test.mjs:42:5\'',
    '  error: |-',
    '    mismatch details',
    '    location: fake.test.mjs:1:1',
    '    error: inner text',
    '  ...',
    '# tests 6',
    '# pass 0',
    '# fail 6',
  ].join('\n');

  const res = parseRunnerOutput('node-test', ['node', '--test'], tap, '');
  assert.equal(res.failingTests.length, 6);
  assert.equal(res.failingTests[0].message, 'Expected values to be strictly equal: 2 !== 99');
  assert.equal(res.failingTests[1].message, 'First line second line');
  assert.equal(res.failingTests[2].message, 'Alpha error beta detail');
  assert.equal(res.failingTests[3].message, null);
  assert.equal(res.failingTests[4].message, 'boom');
  assert.equal(res.failingTests[5].file, 'test/real.test.mjs');
  assert.equal(res.failingTests[5].line, 42);
  assert.equal(
    res.failingTests[5].message,
    'mismatch details location: fake.test.mjs:1:1 error: inner text',
  );
});

test('R11b parseNodeTest: redacts secrets inside multiline YAML error block', () => {
  const fakeSecret = 'tvly-FAKE1234567890abcdef';
  const tap = [
    'TAP version 13',
    'not ok 1 - leaks fake key',
    '  ---',
    '  error: |-',
    '    AssertionError:',
    `    got token ${fakeSecret}`,
    '  ...',
    '# tests 1',
    '# pass 0',
    '# fail 1',
  ].join('\n');

  const scrubFn = (t) => String(t).replaceAll(fakeSecret, '[redacted]');
  const res = parseRunnerOutput('node-test', ['node', '--test'], tap, '', { scrubFn });
  assert.equal(res.failingTests[0].message, 'AssertionError: got token [redacted]');
  assert.ok(!res.failingTests[0].message.includes(fakeSecret));
});

test('R11b parseLocation: unescapes doubled Windows backslashes before normalizing', () => {
  const tap = [
    'TAP version 13',
    'not ok 1 - single-quoted escaped win path',
    '  ---',
    "  location: 'C:\\\\proves\\\\agent-maxicodemode\\\\test\\\\math.test.mjs:5:1'",
    '  ...',
    'not ok 2 - double-quoted escaped win path',
    '  ---',
    '  location: "C:\\\\proves\\\\agent-maxicodemode\\\\test\\\\math.test.mjs:12:3"',
    '  ...',
    'not ok 3 - posix path',
    '  ---',
    "  location: '/tmp/math.test.mjs:9:2'",
    '  ...',
    'not ok 4 - unescaped win path',
    '  ---',
    "  location: 'C:\\proves\\a.test.mjs:4:1'",
    '  ...',
    '# tests 4',
    '# pass 0',
    '# fail 4',
  ].join('\n');

  const res = parseRunnerOutput('node-test', ['node', '--test'], tap, '');
  assert.equal(res.failingTests[0].file, 'C:/proves/agent-maxicodemode/test/math.test.mjs');
  assert.equal(res.failingTests[0].line, 5);
  assert.equal(res.failingTests[1].file, 'C:/proves/agent-maxicodemode/test/math.test.mjs');
  assert.equal(res.failingTests[1].line, 12);
  assert.equal(res.failingTests[2].file, '/tmp/math.test.mjs');
  assert.equal(res.failingTests[2].line, 9);
  assert.equal(res.failingTests[3].file, 'C:/proves/a.test.mjs');
  assert.equal(res.failingTests[3].line, 4);
});

test('R11b hook-enforce: classifies gh run view --log / --log-failed as gh-ci without rewrite', () => {
  const noisy = [
    ['gh run view --log', 'mcp-code-mode gh-ci'],
    ['gh run view --log-failed', 'mcp-code-mode gh-ci'],
    ['gh run view 12345 --log', 'mcp-code-mode gh-ci'],
    ['gh run view 12345 --log-failed', 'mcp-code-mode gh-ci'],
    ['gh run view -R owner/repo 12345 --log-failed', 'mcp-code-mode gh-ci owner/repo'],
    ['gh run view --repo owner/repo --log', 'mcp-code-mode gh-ci owner/repo'],
    ['gh run view --repo=owner/repo 12345 --log', 'mcp-code-mode gh-ci owner/repo'],
  ];

  for (const [cmd, expectedSuggestion] of noisy) {
    const res = classifyNoisyCommand(cmd);
    assert.ok(res, `expected "${cmd}" to be classified`);
    assert.equal(res.recipe, 'gh-ci', `wrong recipe for "${cmd}"`);
    assert.equal(res.suggestedCommand, expectedSuggestion, `wrong suggestedCommand for "${cmd}"`);
    assert.equal(res.canRewrite, false, `gh-ci must NOT be rewritten for "${cmd}"`);
  }

  const ordinary = [
    'gh run view 12345',
    'gh run view 12345 --json status,conclusion',
    'gh run view --log --help',
    'gh run list',
    'cat build.log',
    'cat /var/log/app.log',
    'mcp-code-mode gh-ci owner/repo',
  ];
  for (const cmd of ordinary) {
    assert.equal(classifyNoisyCommand(cmd), null, `expected "${cmd}" NOT to be intercepted`);
  }
  // Round 11m: loose `gh pr view <n>` is routed to gh-prs (deny-only) instead of dumping raw output.
  const prView = classifyNoisyCommand('gh pr view 20');
  assert.deepEqual(prView, { recipe: 'gh-prs', suggestedCommand: 'mcp-code-mode gh-prs', canRewrite: false });
});

test('R11b hook-enforce: gh run view --log-failed always denies in deny and rewrite modes', () => {
  const payload = JSON.stringify({
    tool_input: { command: 'gh run view -R owner/repo 12345 --log-failed' },
  });

  for (const mode of ['deny', 'rewrite']) {
    const claude = evaluatePreToolUseHook('claude', payload, { mode, env: {} });
    assert.equal(claude.exitCode, 0);
    assert.equal(claude.output.hookSpecificOutput.permissionDecision, 'deny');
    assert.ok(claude.output.hookSpecificOutput.permissionDecisionReason.includes('mcp-code-mode gh-ci owner/repo'));
    assert.ok(!claude.output.hookSpecificOutput.permissionDecisionReason.includes('gh-ci --'));

    const codex = evaluatePreToolUseHook('codex', payload, { mode, env: {} });
    assert.equal(codex.exitCode, 2);
    assert.equal(codex.output.hookSpecificOutput.permissionDecision, 'deny');
    assert.ok(codex.output.systemMessage.includes('mcp-code-mode gh-ci owner/repo'));
  }

  const bypassed = evaluatePreToolUseHook('claude', payload, { mode: 'deny', env: { CODEMODE_ENFORCE: '0' } });
  assert.equal(bypassed.exitCode, 0);
  assert.equal(bypassed.output, null);
});

test('R11b parseNodeTest: keeps indented "..." lines inside the error body', () => {
  const tap = [
    'TAP version 13',
    'not ok 1 - dotted error body',
    '  ---',
    '  error: |-',
    '    before',
    '    ...',
    '    after',
    '  ...',
    '# tests 1',
    '# pass 0',
    '# fail 1',
  ].join('\n');

  const res = parseRunnerOutput('node-test', ['node', '--test'], tap, '');
  assert.equal(res.failingTests[0].message, 'before ... after');
});

test('R11b parseNodeTest: scrubs a newline-sensitive pattern before collapsing the error body', () => {
  const tap = [
    'TAP version 13',
    'not ok 1 - multiline secret',
    '  ---',
    '  error: |-',
    '    failed with block:',
    '    -----BEGIN PRIVATE KEY-----',
    '    FAKEBODYLINE',
    '    -----END PRIVATE KEY-----',
    '  ...',
    '# tests 1',
    '# pass 0',
    '# fail 1',
  ].join('\n');

  const scrubFn = (t) => String(t).replace(
    /-----BEGIN PRIVATE KEY-----\n[\s\S]*?\n-----END PRIVATE KEY-----/g,
    '[redacted]',
  );
  const res = parseRunnerOutput('node-test', ['node', '--test'], tap, '', { scrubFn });
  assert.equal(res.failingTests[0].message, 'failed with block: [redacted]');
  assert.ok(!res.failingTests[0].message.includes('FAKEBODYLINE'));
});

test('R11b hook-enforce: inherited repo flags, hostname repos, and template text', () => {
  const noisy = [
    ['gh -R owner/repo run view 12345 --log-failed', 'mcp-code-mode gh-ci owner/repo'],
    ['gh --repo owner/repo run view 12345 --log', 'mcp-code-mode gh-ci owner/repo'],
    ['gh run view --repo github.example.com/team/service 123 --log', 'mcp-code-mode gh-ci github.example.com/team/service'],
    ['gh run view 12345 --log --repo=github.example.com/team/service', 'mcp-code-mode gh-ci github.example.com/team/service'],
  ];
  for (const [cmd, expectedSuggestion] of noisy) {
    const res = classifyNoisyCommand(cmd);
    assert.ok(res, `expected "${cmd}" to be classified`);
    assert.equal(res.recipe, 'gh-ci', `wrong recipe for "${cmd}"`);
    assert.equal(res.suggestedCommand, expectedSuggestion, `wrong suggestedCommand for "${cmd}"`);
    assert.equal(res.canRewrite, false, `gh-ci must NOT be rewritten for "${cmd}"`);
  }

  const ordinary = [
    "gh run view 12345 --template 'a --log b'",
    "gh run view 12345 --jq '.log'",
    'gh run view --repo owner/repo 12345 --json status',
    'gh run list --log',
  ];
  for (const cmd of ordinary) {
    assert.equal(classifyNoisyCommand(cmd), null, `expected "${cmd}" NOT to be intercepted`);
  }
});
