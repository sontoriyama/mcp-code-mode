import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadDeclarativePacks,
  parsePackPathList,
  collectRequestedPackPaths,
  validatePackObject,
  MAX_PACK_BYTES,
} from '../src/pack-loader.mjs';
import {
  projectDeclarativeProfile,
  projectEnvelopeResult,
  projectPayload,
} from '../src/project.mjs';
import { redactDeep } from '../src/redact.mjs';

function makeTmpDir(prefix = 'mcm-packs-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('validatePackObject accepts a valid full Level A pack and freezes it', () => {
  const pack = validatePackObject({
    schemaVersion: 1,
    name: 'github-slim',
    description: 'Zero-code GitHub slim pack',
    wrapPresets: {
      'gh-custom': { thresholdBytes: 4096, headLines: 10, tailLines: 5, grep: 'error|fail' },
    },
    wrapAutoRules: [
      { preset: 'gh-custom', tokens: ['gh', 'pr', 'view'] },
    ],
    guardRules: [
      { recipe: 'wrap', pattern: '^gh\\s+issue\\s+list', flags: 'i', canRewrite: false, suggestedCommand: 'mcp-code-mode wrap --preset gh-custom -- gh issue list' },
    ],
    projections: [
      {
        name: 'gh-issue-item',
        match: { keys: ['number', 'title', 'state'] },
        keepFields: ['number', 'title', 'state', 'html_url'],
        maxArrayItems: 10,
        maxStringChars: 200,
        maxDepth: 4,
      },
    ],
    manifest: {
      tools: {
        'gh.ping': { cmd: 'gh', args: ['--version'], parse: 'text' },
      },
    },
  });
  assert.equal(pack.name, 'github-slim');
  assert.equal(Object.isFrozen(pack), true);
  assert.equal(pack.wrapPresets['gh-custom'].thresholdBytes, 4096);
  assert.equal(pack.guardRules[0].re instanceof RegExp, true);
  assert.equal(pack.guardRules[0].canRewrite, false);
  assert.equal(pack.projections[0].name, 'gh-issue-item');
  assert.ok(pack.manifest);
});

test('validatePackObject rejects prototype pollution keys recursively', () => {
  const bad = JSON.parse('{"schemaVersion":1,"name":"evil","wrapPresets":{"ok":{"__proto__":{"polluted":true}}}}');
  assert.throws(() => validatePackObject(bad), /forbidden key "__proto__"/);

  const badNested = JSON.parse('{"schemaVersion":1,"name":"evil","manifest":{"tools":{"a.b":{"constructor":{"bad":1}}}}}');
  assert.throws(() => validatePackObject(badNested), /forbidden key "constructor"/);
});

test('validatePackObject rejects built-in preset collision and ReDoS regexes', () => {
  assert.throws(() => validatePackObject({
    schemaVersion: 1,
    name: 'collide',
    wrapPresets: { 'git-diff': { thresholdBytes: 1024 } },
  }), (err) => err.code === 'PACK_PRESET_COLLISION');

  assert.throws(() => validatePackObject({
    schemaVersion: 1,
    name: 'redos-wrap',
    wrapPresets: { 'my-preset': { grep: '(a+)+$' } },
  }), /unsafe nested quantifier/);

  assert.throws(() => validatePackObject({
    schemaVersion: 1,
    name: 'redos-guard',
    guardRules: [{ recipe: 'wrap', pattern: '(\\w+)*foo' }],
  }), /unsafe nested quantifier/);

  assert.throws(() => validatePackObject({
    schemaVersion: 1,
    name: 'long-guard',
    guardRules: [{ recipe: 'wrap', pattern: 'a'.repeat(1001) }],
  }), /max 1000 chars/);
});

test('validatePackObject strips g/y flags from guardRules and validates projection bounds', () => {
  const pack = validatePackObject({
    schemaVersion: 1,
    name: 'flags-ok',
    guardRules: [{ recipe: 'wrap', pattern: '^demo', flags: 'igy' }],
  });
  assert.equal(pack.guardRules[0].flags, 'i');
  assert.equal(pack.guardRules[0].re.global, false);
  assert.equal(pack.guardRules[0].re.sticky, false);

  assert.throws(() => validatePackObject({
    schemaVersion: 1,
    name: 'both-fields',
    projections: [{ name: 'bad', keepFields: ['a'], dropFields: ['b'] }],
  }), /cannot specify both keepFields and dropFields/);

  assert.throws(() => validatePackObject({
    schemaVersion: 1,
    name: 'bad-bounds',
    projections: [{ name: 'bad', maxArrayItems: 999 }],
  }), /between 1 and 500/);

  assert.throws(() => validatePackObject({
    schemaVersion: 1,
    name: 'bad-str-bounds',
    projections: [{ name: 'bad', maxStringChars: 5 }],
  }), /between 16 and 20000/);

  assert.throws(() => validatePackObject({
    schemaVersion: 1,
    name: 'bad-depth-bounds',
    projections: [{ name: 'bad', maxDepth: 20 }],
  }), /between 1 and 12/);
});

test('validatePackObject enforces PACK_MANIFEST_FORBIDDEN when allowManifest is false', () => {
  assert.throws(() => validatePackObject({
    schemaVersion: 1,
    name: 'with-manifest',
    manifest: { tools: { 'x.y': { cmd: 'echo', args: ['hi'] } } },
  }, { allowManifest: false }), (err) => err.code === 'PACK_MANIFEST_FORBIDDEN');
});

test('loadDeclarativePacks loads file and directory packs, deduplicates, and rejects collisions/oversize', () => {
  const root = makeTmpDir();
  try {
    const dirPack = join(root, 'dir-pack');
    mkdirSync(dirPack, { recursive: true });
    writeFileSync(join(dirPack, 'pack.json'), JSON.stringify({
      schemaVersion: 1,
      name: 'dir-pack',
      wrapPresets: { 'custom-one': { thresholdBytes: 2048 } },
    }));

    const filePack = join(root, 'extra.json');
    writeFileSync(filePack, JSON.stringify({
      schemaVersion: 1,
      name: 'file-pack',
      wrapPresets: { 'custom-two': { thresholdBytes: 4096 } },
    }));

    const loaded = loadDeclarativePacks({
      packPaths: [dirPack, join(dirPack, 'pack.json'), filePack],
      cwd: root,
    });
    assert.equal(loaded.packs.length, 2);
    assert.ok(loaded.wrapPresets['custom-one']);
    assert.ok(loaded.wrapPresets['custom-two']);
    assert.equal(Object.isFrozen(loaded), true);

    const collidePack = join(root, 'collide.json');
    writeFileSync(collidePack, JSON.stringify({
      schemaVersion: 1,
      name: 'collide-pack',
      wrapPresets: { 'custom-one': { thresholdBytes: 512 } },
    }));
    assert.throws(() => loadDeclarativePacks({ packPaths: [dirPack, collidePack], cwd: root }), (err) => err.code === 'PACK_PRESET_COLLISION');

    const hugePack = join(root, 'huge.json');
    writeFileSync(hugePack, ' '.repeat(MAX_PACK_BYTES + 1));
    assert.throws(() => loadDeclarativePacks({ packPaths: [hugePack], cwd: root }), (err) => err.code === 'PACK_TOO_LARGE');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('loadDeclarativePacks enforces confinedRoot against traversal and symlinks', () => {
  const root = makeTmpDir('mcm-confine-root-');
  const outside = makeTmpDir('mcm-confine-out-');
  try {
    const outsidePack = join(outside, 'escape.json');
    writeFileSync(outsidePack, JSON.stringify({ schemaVersion: 1, name: 'escape' }));

    assert.throws(() => loadDeclarativePacks({
      packPaths: [{ path: outsidePack, confinedRoot: root, allowManifest: false }],
      cwd: root,
    }), (err) => err.code === 'PACK_CONFINEMENT');

    const linkPath = join(root, 'linked.json');
    try {
      symlinkSync(outsidePack, linkPath);
      assert.throws(() => loadDeclarativePacks({
        packPaths: [{ path: linkPath, confinedRoot: root, allowManifest: false }],
        cwd: root,
      }), (err) => err.code === 'PACK_CONFINEMENT');
    } catch (e) {
      if (e.code === 'EPERM' || e.code === 'EACCES') {
        // Symlink creation may require elevation on some Windows setups.
        assert.ok(true);
      } else {
        throw e;
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('parsePackPathList and collectRequestedPackPaths handle env and argv', () => {
  assert.deepEqual(parsePackPathList(''), []);
  const argv = ['--pack', 'a.json', '--pack=b.json', '--', '--pack', 'ignored.json'];
  const collected = collectRequestedPackPaths(argv, { MCP_CODE_MODE_PACKS: 'env.json' });
  assert.deepEqual(collected, ['env.json', 'a.json', 'b.json']);
  assert.throws(() => collectRequestedPackPaths(['--pack'], {}), /--pack requires a path/);
});

test('projectDeclarativeProfile supports keepFields, dropFields, bounds, cycles, and idempotence', () => {
  const issue = {
    number: 42,
    title: 'Fix race condition in worker pool with very long suffix text',
    state: 'open',
    body: 'x'.repeat(200),
    user: { login: 'alice', avatar_url: 'https://example.com/a.png', followers_url: 'https://example.com/f' },
    labels: ['a', 'b', 'c', 'd', 'e'],
    deep: { l1: { l2: { l3: { l4: 'too deep' } } } },
  };
  issue.self = issue;

  const keepProfile = {
    name: 'issue-keep',
    match: { keys: ['number', 'title', 'state'] },
    keepFields: ['number', 'title', 'labels', 'self'],
    maxArrayItems: 2,
    maxStringChars: 24,
    maxDepth: 2,
  };
  const r1 = projectDeclarativeProfile(issue, keepProfile);
  assert.equal(r1.changed, true);
  assert.equal(r1.value._projected, 'declarative:issue-keep');
  assert.equal(r1.value.number, 42);
  assert.equal('body' in r1.value, false);
  assert.equal(r1.value.labels.length, 2);
  assert.equal(r1.value.title.length, 24);
  assert.equal(r1.value.title.endsWith('…'), true);
  assert.equal(r1.value.self, r1.value);

  // Idempotent on second pass
  const r2 = projectDeclarativeProfile(r1.value, keepProfile);
  assert.equal(r2.changed, false);

  const dropProfile = {
    name: 'issue-drop',
    match: { keys: ['number', 'title'] },
    dropFields: ['avatar_url', 'followers_url', 'body'],
  };
  const d1 = projectDeclarativeProfile(issue, dropProfile);
  assert.equal(d1.changed, true);
  assert.equal('body' in d1.value, false);
  assert.equal('avatar_url' in d1.value.user, false);
  assert.equal(d1.value.user.login, 'alice');
});

test('projectPayload & projectEnvelopeResult respect toolContext and Anexo B redaction order', () => {
  const secret = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz1234';
  const raw = {
    ok: true,
    result: {
      number: 7,
      title: `Leak test ${secret}`,
      state: 'open',
      extra_noise: 'drop me',
      nested: { avatar_url: 'https://example.com/x.png' },
    },
  };
  const profiles = [{
    name: 'gh-slim',
    match: { server: 'github', tool: 'get_issue', keys: ['number', 'state'] },
    keepFields: ['number', 'title', 'state'],
  }];

  // Without matching toolContext, declarative profile does not fire.
  const noMatch = projectPayload(raw.result, { profiles, toolContext: { server: 'other', tool: 'x' } });
  assert.equal(noMatch.changed, false);

  // Redact BEFORE projection (Anexo B invariant).
  const { value: redacted } = redactDeep(raw);
  const res = projectEnvelopeResult(redacted, {
    profiles,
    toolContext: { server: 'github', tool: 'get_issue' },
  });
  assert.equal(res.changed, true);
  assert.equal(res.projection.kind, 'declarative');
  assert.equal(res.envelope.result.title.includes(secret), false);
  assert.equal(res.envelope.result.title.includes('[redacted]'), true);
  assert.equal('extra_noise' in res.envelope.result, false);
});
