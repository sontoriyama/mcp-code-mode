import test from 'node:test';
import assert from 'node:assert/strict';

const load = async (name) => (await import(`../examples/${name}.program.mjs`)).default;
const fakeSpill = () => {
  const saved = [];
  return { saved, save: (payload, label) => { saved.push(payload); return { path: `/spill/${label}-${saved.length}` }; } };
};
const exitError = (code, stdout) => Object.assign(new Error('exit ' + code), { cause: { code, stdout, stderr: '' } });

test('ci-triage: failing checks -> failed step log saved raw, only error lines returned', async () => {
  const run = await load('ci-triage');
  const checks = [
    { name: 'build', bucket: 'pass', link: 'https://github.com/o/r/actions/runs/1/job/2' },
    { name: 'unit', bucket: 'fail', link: 'https://github.com/o/r/actions/runs/1/job/3' },
    { name: 'external', bucket: 'fail', link: 'https://ci.example/9' },
  ];
  const log = 'unit\tRun tests\t2026-01-01T00:00:00.000Z noise\nunit\tRun tests\t2026-01-01T00:00:01.000Z \x1b[31mnot ok 1 - boom\x1b[0m\nunit\tRun tests\t2026-01-01T00:00:02.000Z ##[error]Process completed with exit code 1.\n';
  const calls = [];
  const execTool = async (_n, _cmd, argv) => {
    calls.push(argv);
    if (argv[0] === 'pr') throw exitError(1, JSON.stringify(checks));
    return log;
  };
  const spill = fakeSpill();
  const out = await run({ args: { repo: 'o/r', pr: 7 }, execTool, spill });
  assert.deepEqual(out.checks, { pass: 1, fail: 2 });
  assert.deepEqual(out.failed[0], {
    name: 'unit', errors: ['not ok 1 - boom', '##[error]Process completed with exit code 1.'], errorLines: 2, logPath: '/spill/ci-log-1',
  });
  assert.deepEqual(out.failed[1], { name: 'external', link: 'https://ci.example/9' });
  assert.deepEqual(spill.saved, [log]);
  assert.deepEqual(calls[1], ['run', 'view', '1', '--repo', 'o/r', '--job', '3', '--log-failed']);
});

test('ci-triage: an unavailable log is reported per job; a gh failure without JSON throws', async () => {
  const run = await load('ci-triage');
  const checks = [{ name: 'unit', bucket: 'fail', link: 'https://github.com/o/r/actions/runs/1/job/3' }];
  const execTool = async (_n, _cmd, argv) => {
    if (argv[0] === 'pr') return JSON.stringify(checks);
    throw new Error('run 1 is still in progress');
  };
  const out = await run({ args: { repo: 'o/r', pr: 7 }, execTool, spill: fakeSpill() });
  assert.equal(out.failed[0].unavailable, 'run 1 is still in progress');
  await assert.rejects(run({ args: { repo: 'o/r', pr: 7 }, execTool: async () => { throw exitError(1, ''); }, spill: fakeSpill() }), /exit 1/);
});

test('pr-comments: every page is flattened, saved raw, and summarized', async () => {
  const run = await load('pr-comments');
  const comment = (login, body) => ({ user: { login }, author_association: 'MEMBER', path: 'src/a.mjs', line: 3, body });
  const execJson = async (_n, _cmd, argv) => (argv[1].endsWith('/comments') && argv[1].includes('/pulls/')
    ? [[comment('ana', 'x'.repeat(300))], [comment('bo', 'second\npage')]]
    : [[]]);
  const spill = fakeSpill();
  const out = await run({ args: { repo: 'o/r', pr: 7, limit: 1 }, execJson, spill });
  assert.deepEqual(out.totals, { review: 0, inline: 2, conversation: 0 });
  assert.equal(out.items.length, 1);
  assert.equal(out.omitted, 1);
  assert.equal(out.items[0].body.length, 160);
  assert.equal(spill.saved[0].inline.length, 2);
});

test('snapshot-refs: returns matching refs from Playwright and Chrome DevTools formats', async () => {
  const run = await load('snapshot-refs');
  const cases = [
    ['- generic [ref=e1]:\n  - button "Send" [ref=e12] [cursor=pointer]\n  - text: hi', 'e12'],
    ['uid=1_0 RootWebArea "x"\n  uid=1_3 button "Send"', '1_3'],
  ];
  for (const [text, ref] of cases) {
    const spill = fakeSpill();
    const tools = { mcp: { playwright: { browser_snapshot: async () => text } } };
    const out = await run({ args: { pattern: 'button' }, tools, spill });
    assert.deepEqual(out.hits, [{ ref, role: 'button', name: 'Send' }]);
    assert.equal(out.total, 1);
    assert.deepEqual(spill.saved, [text]);
  }
});

test('snapshot-refs: an invalid pattern fails before the browser is called', async () => {
  const run = await load('snapshot-refs');
  let calls = 0;
  const tools = { mcp: { playwright: { browser_snapshot: async () => { calls++; return ''; } } } };
  await assert.rejects(run({ args: { pattern: '[oops' }, tools, spill: fakeSpill() }), SyntaxError);
  assert.equal(calls, 0);
});
