import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGhPlugin } from '../src/plugins/gh.mjs';
import { SKILL_FILES } from '../src/doctor.mjs';
import { SKILL_TARGETS } from '../src/skills-source.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('gh.prStatus retries when an open PR returns UNKNOWN mergeability and resolves on retry', async () => {
  const responses = [
    { number: 413, state: 'OPEN', mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' },
    { number: 413, state: 'OPEN', mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' },
  ];
  const delays = [];
  let calls = 0;
  const plugin = createGhPlugin({
    execJsonFn: async () => responses[calls++],
    sleepFn: async (ms) => { delays.push(ms); },
    maxUnknownRetries: 2,
    retryDelayMs: 50,
  });

  const res = await plugin.prStatus({ repo: 'walidboulanouar/freefall', number: 413 });
  assert.equal(calls, 2);
  assert.deepEqual(delays, [50]);
  assert.equal(res.mergeable, 'CONFLICTING');
  assert.equal(res.mergeStateStatus, 'DIRTY');
});

test('gh.prStatus stops after maxUnknownRetries and returns UNKNOWN truthfully', async () => {
  const delays = [];
  let calls = 0;
  const plugin = createGhPlugin({
    execJsonFn: async () => {
      calls += 1;
      return { number: 413, state: 'OPEN', mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' };
    },
    sleepFn: async (ms) => { delays.push(ms); },
    maxUnknownRetries: 2,
    retryDelayMs: 50,
  });

  const res = await plugin.prStatus({ repo: 'walidboulanouar/freefall', number: 413 });
  assert.equal(calls, 3);
  assert.deepEqual(delays, [50, 100]);
  assert.equal(res.mergeable, 'UNKNOWN');
  assert.equal(res.mergeStateStatus, 'UNKNOWN');
});

test('gh.prStatus does not retry CLOSED or MERGED PRs even when mergeable is UNKNOWN', async () => {
  for (const state of ['CLOSED', 'MERGED']) {
    let calls = 0;
    let slept = false;
    const plugin = createGhPlugin({
      execJsonFn: async () => {
        calls += 1;
        return { number: 10, state, mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' };
      },
      sleepFn: async () => { slept = true; },
      maxUnknownRetries: 2,
      retryDelayMs: 50,
    });

    const res = await plugin.prStatus({ repo: 'owner/repo', number: 10 });
    assert.equal(calls, 1, `expected 1 call for ${state} PR`);
    assert.equal(slept, false);
    assert.equal(res.state, state);
  }
});

test('gh.prStatus does not retry when mergeable/mergeStateStatus are not in requested fields', async () => {
  let calls = 0;
  let slept = false;
  const plugin = createGhPlugin({
    execJsonFn: async () => {
      calls += 1;
      return { number: 10, state: 'OPEN' };
    },
    sleepFn: async () => { slept = true; },
    maxUnknownRetries: 2,
    retryDelayMs: 50,
  });

  const res = await plugin.prStatus({ repo: 'owner/repo', number: 10, fields: ['number', 'state'] });
  assert.equal(calls, 1);
  assert.equal(slept, false);
  assert.equal(res.number, 10);
});

test('gh.prStatus retries when explicit fields request mergeable without state (data.state === undefined)', async () => {
  const responses = [
    { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' },
    { mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' },
  ];
  let calls = 0;
  const plugin = createGhPlugin({
    execJsonFn: async () => responses[calls++],
    sleepFn: async () => {},
    maxUnknownRetries: 2,
    retryDelayMs: 10,
  });

  const res = await plugin.prStatus({
    repo: 'owner/repo',
    number: 10,
    fields: ['mergeable', 'mergeStateStatus'],
  });
  assert.equal(calls, 2);
  assert.equal(res.mergeable, 'MERGEABLE');
  assert.equal(res.mergeStateStatus, 'CLEAN');
});

test('gh.prStatus aborts promptly during retry backoff when AbortSignal fires', async () => {
  let calls = 0;
  const plugin = createGhPlugin({
    execJsonFn: async () => {
      calls += 1;
      return { number: 413, state: 'OPEN', mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' };
    },
    maxUnknownRetries: 2,
    retryDelayMs: 5000,
  });

  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(new Error('cancelled-by-test')), 20);
  try {
    await assert.rejects(
      () => plugin.prStatus({ repo: 'owner/repo', number: 413 }, { signal: controller.signal }),
      /cancelled-by-test/,
    );
    assert.equal(calls, 1);
  } finally {
    clearTimeout(abortTimer);
  }
});

test('gh.prStatus propagates errors thrown by execJsonFn on retry without swallowing', async () => {
  let calls = 0;
  const plugin = createGhPlugin({
    execJsonFn: async () => {
      calls += 1;
      if (calls === 1) {
        return { number: 413, state: 'OPEN', mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' };
      }
      throw new Error('gh network failure');
    },
    sleepFn: async () => {},
    maxUnknownRetries: 2,
    retryDelayMs: 10,
  });

  await assert.rejects(
    () => plugin.prStatus({ repo: 'owner/repo', number: 413 }),
    /gh network failure/,
  );
  assert.equal(calls, 2);
});

test('all 4 synced SKILL.md files warn that null/UNKNOWN fields are unverified, never clean', () => {
  for (const target of SKILL_TARGETS) {
    const content = readFileSync(SKILL_FILES[target], 'utf8');
    assert.match(content, /UNKNOWN/, `${target} skill should mention UNKNOWN`);
    assert.match(content, /unverified/, `${target} skill should state unverified`);
  }
});
