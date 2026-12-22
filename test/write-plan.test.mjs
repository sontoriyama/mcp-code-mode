import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createAuditor, currentCallScope } from '../src/audit.mjs';
import {
  createReplayGuard,
  createWritePlan,
  executeWritePlan,
  hashMcpResponse,
  normalizeMcpResponse,
  sealWritePlan,
  validateWritePlan,
  verifyWritePlan,
  verifyWritePlanSignature,
  WRITE_PLAN_CODES,
} from '../src/write-plan.mjs';

const TEST_KEY = randomBytes(32);

function makeFixture() {
  const state = { id: 'ORD-1', status: 'open', version: 1, secretToken: 'sk-live-secret-999' };
  let writes = 0;
  let sawNoCache = false;
  const annotations = {
    'mcp.erp.get': { readOnlyHint: true, destructiveHint: false },
    'mcp.erp.update': { readOnlyHint: false, destructiveHint: false },
    'mcp.erp.delete': { readOnlyHint: false, destructiveHint: true },
  };
  const invokeTool = async (tool, args, opts) => {
    const scope = currentCallScope();
    if (opts?.noCache === true && scope?.noCache === true) sawNoCache = true;
    if (tool === 'mcp.erp.get') return { structuredContent: { ...state } };
    if (tool === 'mcp.erp.update') {
      writes += 1;
      state.status = args.status;
      state.version += 1;
      return { structuredContent: { ...state } };
    }
    if (tool === 'mcp.erp.delete') {
      writes += 1;
      return { structuredContent: { deleted: true } };
    }
    throw new Error(`boom:${tool}`);
  };
  return {
    state,
    annotations,
    invokeTool,
    getWrites: () => writes,
    getSawNoCache: () => sawNoCache,
  };
}

describe('write-plan (TOCTOU revalidation + host receipts)', () => {
  it('normalizes structuredContent and JSON text content identically', () => {
    const a = normalizeMcpResponse({ structuredContent: { b: 2, a: 1 } });
    const b = normalizeMcpResponse({ content: [{ type: 'text', text: '{"a":1,"b":2}' }] });
    assert.deepEqual(a, b);
    assert.equal(hashMcpResponse({ structuredContent: { b: 2, a: 1 } }), hashMcpResponse({ content: [{ type: 'text', text: '{"a":1,"b":2}' }] }));
  });

  it('happy path: revalidates with noCache: true, executes once, and emits host receipt with planId', async () => {
    const fx = makeFixture();
    const dir = mkdtempSync(join(tmpdir(), 'wp-test-'));
    const auditLog = join(dir, 'audit.ndjson');
    const auditor = createAuditor({ logPath: auditLog, actor: 'tester', hmacKey: TEST_KEY });
    const auditRun = auditor.forRun({ noCache: true });
    try {
      const read = await fx.invokeTool('mcp.erp.get', { id: 'ORD-1' });
      const plan = sealWritePlan(
        createWritePlan({
          preconditions: [{ tool: 'mcp.erp.get', args: { id: 'ORD-1' }, expectedSha256: hashMcpResponse(read) }],
          action: { tool: 'mcp.erp.update', args: { id: 'ORD-1', status: 'approved' } },
        }),
        { hmacKey: TEST_KEY },
      );

      const res = await executeWritePlan(plan, {
        invokeTool: fx.invokeTool,
        getAnnotations: (t) => fx.annotations[t],
        replayGuard: createReplayGuard({ storeDir: join(dir, 'locks') }),
        auditRun,
        hmacKey: TEST_KEY,
      });

      assert.equal(res.ok, true);
      assert.equal(res.preconditionStatus, 'matched');
      assert.equal(fx.getWrites(), 1);
      assert.equal(fx.getSawNoCache(), true);

      await auditor.close();
      const lines = readFileSync(auditLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(lines.length, 1);
      assert.equal(lines[0].planId, plan.planId);
      assert.equal(lines[0].preconditionStatus, 'matched');
      assert.equal(lines[0].status, 'ok');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('TOCTOU race: aborts with STALE_WRITE_PLAN, 0 writes, no raw secret leak in error', async () => {
    const fx = makeFixture();
    const read = await fx.invokeTool('mcp.erp.get', { id: 'ORD-1' });
    const plan = sealWritePlan(
      createWritePlan({
        preconditions: [{ tool: 'mcp.erp.get', args: { id: 'ORD-1' }, expectedSha256: hashMcpResponse(read) }],
        action: { tool: 'mcp.erp.update', args: { id: 'ORD-1', status: 'approved' } },
      }),
      { hmacKey: TEST_KEY },
    );

    // Concurrent mutation
    fx.state.version = 2;

    await assert.rejects(
      () => executeWritePlan(plan, {
        invokeTool: fx.invokeTool,
        getAnnotations: (t) => fx.annotations[t],
        hmacKey: TEST_KEY,
      }),
      (err) => {
        assert.equal(err.code, WRITE_PLAN_CODES.STALE);
        assert.equal(err.details.matched, false);
        assert.equal(typeof err.details.expectedHash, 'string');
        assert.equal(typeof err.details.actualHash, 'string');
        assert.equal(JSON.stringify(err.details).includes('sk-live-secret-999'), false);
        return true;
      },
    );
    assert.equal(fx.getWrites(), 0);
  });

  it('anti-replay: rejects second execution of the same planId with WRITE_PLAN_ALREADY_EXECUTED', async () => {
    const fx = makeFixture();
    const dir = mkdtempSync(join(tmpdir(), 'wp-replay-'));
    try {
      const read = await fx.invokeTool('mcp.erp.get', { id: 'ORD-1' });
      const plan = sealWritePlan(
        createWritePlan({
          preconditions: [{ tool: 'mcp.erp.get', args: { id: 'ORD-1' }, expectedSha256: hashMcpResponse(read) }],
          action: { tool: 'mcp.erp.update', args: { id: 'ORD-1', status: 'approved' } },
        }),
        { hmacKey: TEST_KEY },
      );
      const guard = createReplayGuard({ storeDir: join(dir, 'locks') });
      await executeWritePlan(plan, { invokeTool: fx.invokeTool, getAnnotations: (t) => fx.annotations[t], replayGuard: guard, hmacKey: TEST_KEY });

      await assert.rejects(
        () => executeWritePlan(plan, { invokeTool: fx.invokeTool, getAnnotations: (t) => fx.annotations[t], replayGuard: guard, hmacKey: TEST_KEY }),
        (err) => err.code === WRITE_PLAN_CODES.ALREADY_EXECUTED,
      );
      assert.equal(fx.getWrites(), 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects tampered action or missing signature when HMAC key is configured', async () => {
    const fx = makeFixture();
    const read = await fx.invokeTool('mcp.erp.get', { id: 'ORD-1' });
    const unsigned = createWritePlan({
      preconditions: [{ tool: 'mcp.erp.get', args: { id: 'ORD-1' }, expectedSha256: hashMcpResponse(read) }],
      action: { tool: 'mcp.erp.update', args: { id: 'ORD-1', status: 'approved' } },
    });
    assert.throws(() => validateWritePlan(unsigned, { hmacKey: TEST_KEY }), (e) => e.code === WRITE_PLAN_CODES.SIGNATURE_REQUIRED);

    const signed = sealWritePlan(unsigned, { hmacKey: TEST_KEY });
    assert.equal(verifyWritePlanSignature(signed, { hmacKey: TEST_KEY }), true);

    const tampered = { ...signed, action: { tool: 'mcp.erp.update', args: { id: 'ORD-1', status: 'hacked' } } };
    assert.throws(() => validateWritePlan(tampered, { hmacKey: TEST_KEY }), (e) => e.code === WRITE_PLAN_CODES.TAMPERED);
  });

  it('enforces policy precedence: deny > readonly > destructiveHint, and preconditions must be readOnlyHint', async () => {
    const fx = makeFixture();
    const read = await fx.invokeTool('mcp.erp.get', { id: 'ORD-1' });
    const hash = hashMcpResponse(read);

    // 1. Precondition pointing to non-readonly tool -> blocked
    const badPre = createWritePlan({
      preconditions: [{ tool: 'mcp.erp.update', args: { id: 'ORD-1' }, expectedSha256: hash }],
      action: { tool: 'mcp.erp.update', args: { id: 'ORD-1', status: 'approved' } },
    });
    await assert.rejects(
      () => verifyWritePlan(badPre, { invokeTool: fx.invokeTool, getAnnotations: (t) => fx.annotations[t], requireSignature: false }),
      (e) => e.code === 'READONLY_POLICY_BLOCKED',
    );

    // 2. Action denied by --deny-tools
    const plan = createWritePlan({
      preconditions: [{ tool: 'mcp.erp.get', args: { id: 'ORD-1' }, expectedSha256: hash }],
      action: { tool: 'mcp.erp.delete', args: { id: 'ORD-1' } },
    });
    await assert.rejects(
      () => executeWritePlan(plan, {
        invokeTool: fx.invokeTool,
        getAnnotations: (t) => fx.annotations[t],
        isDenied: (t) => t === 'mcp.erp.delete',
        requireSignature: false,
      }),
      /denied by host policy/,
    );

    // 3. Action blocked under --policy readonly
    await assert.rejects(
      () => executeWritePlan(plan, {
        invokeTool: fx.invokeTool,
        getAnnotations: (t) => fx.annotations[t],
        policy: 'readonly',
        requireSignature: false,
      }),
      (e) => e.code === 'READONLY_POLICY_BLOCKED',
    );

    // 4. Destructive action blocked without allowDestructive
    await assert.rejects(
      () => executeWritePlan(plan, {
        invokeTool: fx.invokeTool,
        getAnnotations: (t) => fx.annotations[t],
        allowDestructive: false,
        requireSignature: false,
      }),
      (e) => e.code === 'DESTRUCTIVE_TOOL_BLOCKED',
    );
    assert.equal(fx.getWrites(), 0);
  });

  it('rejects expired plans and upstream revalidation failures fail-closed', async () => {
    const fx = makeFixture();
    const read = await fx.invokeTool('mcp.erp.get', { id: 'ORD-1' });
    const expired = createWritePlan({
      createdAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2026-01-01T00:05:00.000Z',
      preconditions: [{ tool: 'mcp.erp.get', args: { id: 'ORD-1' }, expectedSha256: hashMcpResponse(read) }],
      action: { tool: 'mcp.erp.update', args: { id: 'ORD-1', status: 'approved' } },
    });
    assert.throws(
      () => validateWritePlan(expired, { nowMs: Date.parse('2026-01-01T00:06:00.000Z'), requireSignature: false }),
      (e) => e.code === WRITE_PLAN_CODES.EXPIRED,
    );

    const valid = createWritePlan({
      preconditions: [{ tool: 'mcp.erp.get', args: { id: 'ORD-1' }, expectedSha256: hashMcpResponse(read) }],
      action: { tool: 'mcp.erp.update', args: { id: 'ORD-1', status: 'approved' } },
    });
    await assert.rejects(
      () => executeWritePlan(valid, {
        invokeTool: async () => { throw new Error('ECONNREFUSED'); },
        getAnnotations: (t) => fx.annotations[t],
        requireSignature: false,
      }),
      (e) => e.code === WRITE_PLAN_CODES.UNVERIFIED,
    );
  });

  it('B-1: concurrent executeWritePlan on same planId + storeDir executes exactly once', async () => {
    const fx = makeFixture();
    const dir = mkdtempSync(join(tmpdir(), 'wp-conc-'));
    try {
      const read = await fx.invokeTool('mcp.erp.get', { id: 'ORD-1' });
      const plan = sealWritePlan(
        createWritePlan({
          preconditions: [{ tool: 'mcp.erp.get', args: { id: 'ORD-1' }, expectedSha256: hashMcpResponse(read) }],
          action: { tool: 'mcp.erp.update', args: { id: 'ORD-1', status: 'approved' } },
        }),
        { hmacKey: TEST_KEY },
      );
      const guard = createReplayGuard({ storeDir: join(dir, 'locks') });
      const results = await Promise.allSettled([
        executeWritePlan(plan, { invokeTool: fx.invokeTool, getAnnotations: (t) => fx.annotations[t], replayGuard: guard, hmacKey: TEST_KEY }),
        executeWritePlan(plan, { invokeTool: fx.invokeTool, getAnnotations: (t) => fx.annotations[t], replayGuard: guard, hmacKey: TEST_KEY }),
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.ok([WRITE_PLAN_CODES.ALREADY_EXECUTED, WRITE_PLAN_CODES.STALE].includes(rejected[0].reason.code));
      assert.equal(fx.getWrites(), 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('B-2/B-3/B-4: uniform fail-closed signature, missing getAnnotations, and uncertain dispatch receipt', async () => {
    const fx = makeFixture();
    const read = await fx.invokeTool('mcp.erp.get', { id: 'ORD-1' });
    const unsigned = createWritePlan({
      preconditions: [{ tool: 'mcp.erp.get', args: { id: 'ORD-1' }, expectedSha256: hashMcpResponse(read) }],
      action: { tool: 'mcp.erp.update', args: { id: 'ORD-1', status: 'approved' } },
    });

    // B-2: verifyWritePlan & executeWritePlan both fail-closed without signature
    await assert.rejects(
      () => verifyWritePlan(unsigned, { invokeTool: fx.invokeTool, getAnnotations: (t) => fx.annotations[t] }),
      (e) => e.code === WRITE_PLAN_CODES.SIGNATURE_REQUIRED,
    );
    await assert.rejects(
      () => executeWritePlan(unsigned, { invokeTool: fx.invokeTool, getAnnotations: (t) => fx.annotations[t] }),
      (e) => e.code === WRITE_PLAN_CODES.SIGNATURE_REQUIRED,
    );

    // B-3: missing getAnnotations fails closed before replayGuard
    const signed = sealWritePlan(unsigned, { hmacKey: TEST_KEY });
    await assert.rejects(
      () => executeWritePlan(signed, { invokeTool: fx.invokeTool, hmacKey: TEST_KEY }),
      (e) => e.code === 'DESTRUCTIVE_POLICY_UNVERIFIED',
    );

    // B-4: dispatch error emits uncertain receipt with planId
    const dir = mkdtempSync(join(tmpdir(), 'wp-uncertain-'));
    const auditLog = join(dir, 'audit.ndjson');
    const auditor = createAuditor({ logPath: auditLog, actor: 'tester', hmacKey: TEST_KEY });
    const auditRun = auditor.forRun({ noCache: true });
    try {
      await assert.rejects(
        () => executeWritePlan(signed, {
          invokeTool: async (t, a) => {
            if (t === 'mcp.erp.get') return fx.invokeTool(t, a);
            throw new Error('ETIMEDOUT');
          },
          getAnnotations: (t) => fx.annotations[t],
          auditRun,
          hmacKey: TEST_KEY,
        }),
        (e) => e.code === WRITE_PLAN_CODES.DISPATCH_ERROR,
      );
      await auditor.close();
      const lines = readFileSync(auditLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(lines[0].status, 'uncertain');
      assert.equal(lines[0].errorCode, WRITE_PLAN_CODES.DISPATCH_ERROR);
      assert.equal(lines[0].planId, signed.planId);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignorePaths: ignores volatile fields (requestId, meta.fetchedAt) between t0 and t1 and executes once', async () => {
    const fx = makeFixture();
    let callCount = 0;
    const invokeWithVolatile = async (tool, args, opts) => {
      if (tool === 'mcp.erp.get') {
        callCount += 1;
        return {
          structuredContent: {
            ...fx.state,
            requestId: `req-${callCount}`,
            meta: { fetchedAt: `2026-12-22T17:00:0${callCount}Z`, region: 'eu-west-1' },
          },
        };
      }
      return fx.invokeTool(tool, args, opts);
    };

    const ignorePaths = ['requestId', 'meta.fetchedAt'];
    const readT0 = await invokeWithVolatile('mcp.erp.get', { id: 'ORD-1' });
    const snapshotBefore = structuredClone(readT0);
    const expectedSha256 = hashMcpResponse(readT0, { ignorePaths });
    // Immutability check: original object must not be mutated
    assert.deepEqual(readT0, snapshotBefore);

    const plan = sealWritePlan(
      createWritePlan({
        preconditions: [{ tool: 'mcp.erp.get', args: { id: 'ORD-1' }, expectedSha256, ignorePaths }],
        action: { tool: 'mcp.erp.update', args: { id: 'ORD-1', status: 'approved' } },
      }),
      { hmacKey: TEST_KEY },
    );

    const res = await executeWritePlan(plan, {
      invokeTool: invokeWithVolatile,
      getAnnotations: (t) => fx.annotations[t],
      hmacKey: TEST_KEY,
    });
    assert.equal(res.ok, true);
    assert.equal(res.preconditionStatus, 'matched');
    assert.equal(fx.getWrites(), 1);
  });

  it('ignorePaths: non-ignored field mutation still triggers STALE_WRITE_PLAN', async () => {
    const fx = makeFixture();
    let callCount = 0;
    const invokeWithVolatile = async (tool, args, opts) => {
      if (tool === 'mcp.erp.get') {
        callCount += 1;
        return {
          structuredContent: {
            ...fx.state,
            requestId: `req-${callCount}`,
            meta: { fetchedAt: `2026-12-22T17:00:0${callCount}Z`, region: 'eu-west-1' },
          },
        };
      }
      return fx.invokeTool(tool, args, opts);
    };

    const ignorePaths = ['requestId', 'meta.fetchedAt'];
    const readT0 = await invokeWithVolatile('mcp.erp.get', { id: 'ORD-1' });
    const plan = sealWritePlan(
      createWritePlan({
        preconditions: [{ tool: 'mcp.erp.get', args: { id: 'ORD-1' }, expectedSha256: hashMcpResponse(readT0, { ignorePaths }), ignorePaths }],
        action: { tool: 'mcp.erp.update', args: { id: 'ORD-1', status: 'approved' } },
      }),
      { hmacKey: TEST_KEY },
    );

    // Mutate a non-ignored business field
    fx.state.version = 99;

    await assert.rejects(
      () => executeWritePlan(plan, {
        invokeTool: invokeWithVolatile,
        getAnnotations: (t) => fx.annotations[t],
        hmacKey: TEST_KEY,
      }),
      (err) => err.code === WRITE_PLAN_CODES.STALE,
    );
    assert.equal(fx.getWrites(), 0);
  });

  it('ignorePaths: rejects forbidden/invalid path segments and detects tampering in signed plans', async () => {
    const fx = makeFixture();
    const read = await fx.invokeTool('mcp.erp.get', { id: 'ORD-1' });
    const hash = hashMcpResponse(read);

    for (const bad of [['__proto__'], ['meta.constructor'], ['a.prototype.b'], ['a..b'], [''], ['a[0]']]) {
      assert.throws(
        () => hashMcpResponse(read, { ignorePaths: bad }),
        (e) => e.code === WRITE_PLAN_CODES.INVALID,
      );
      assert.throws(
        () => createWritePlan({
          preconditions: [{ tool: 'mcp.erp.get', args: { id: 'ORD-1' }, expectedSha256: hash, ignorePaths: bad }],
          action: { tool: 'mcp.erp.update', args: { id: 'ORD-1', status: 'approved' } },
        }),
        (e) => e.code === WRITE_PLAN_CODES.INVALID,
      );
    }

    // Exceeds MAX_IGNORE_PATHS (32) in both hashMcpResponse and createWritePlan
    const tooMany = Array.from({ length: 33 }, (_, i) => `f${i}`);
    assert.throws(
      () => hashMcpResponse(read, { ignorePaths: tooMany }),
      (e) => e.code === WRITE_PLAN_CODES.INVALID,
    );
    assert.throws(
      () => createWritePlan({
        preconditions: [{ tool: 'mcp.erp.get', args: { id: 'ORD-1' }, expectedSha256: hash, ignorePaths: tooMany }],
        action: { tool: 'mcp.erp.update', args: { id: 'ORD-1', status: 'approved' } },
      }),
      (e) => e.code === WRITE_PLAN_CODES.INVALID,
    );

    // Arrays of objects + Object.create(null) + @/: segment keys
    const arrA = { structuredContent: { items: [{ id: 1, '@timestamp': 't1' }, { id: 2, '@timestamp': 't2' }] } };
    const arrB = { structuredContent: { items: [{ id: 1, '@timestamp': 't9' }, { id: 2, '@timestamp': 't8' }] } };
    assert.equal(
      hashMcpResponse(arrA, { ignorePaths: ['items.@timestamp'] }),
      hashMcpResponse(arrB, { ignorePaths: ['items.@timestamp'] }),
    );
    const nullProtoA = Object.assign(Object.create(null), { id: 1, traceId: 'a' });
    const nullProtoB = Object.assign(Object.create(null), { id: 1, traceId: 'b' });
    assert.equal(
      hashMcpResponse(nullProtoA, { ignorePaths: ['traceId'] }),
      hashMcpResponse(nullProtoB, { ignorePaths: ['traceId'] }),
    );

    // Tampering ignorePaths after sealing -> WRITE_PLAN_TAMPERED
    const signed = sealWritePlan(
      createWritePlan({
        preconditions: [{ tool: 'mcp.erp.get', args: { id: 'ORD-1' }, expectedSha256: hash, ignorePaths: ['requestId'] }],
        action: { tool: 'mcp.erp.update', args: { id: 'ORD-1', status: 'approved' } },
      }),
      { hmacKey: TEST_KEY },
    );
    const tampered = {
      ...signed,
      preconditions: [{ ...signed.preconditions[0], ignorePaths: ['requestId', 'version'] }],
    };
    assert.throws(
      () => validateWritePlan(tampered, { hmacKey: TEST_KEY }),
      (e) => e.code === WRITE_PLAN_CODES.TAMPERED,
    );
  });
});
