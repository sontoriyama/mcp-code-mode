import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { safeJsonStringify } from '../src/serializer.mjs';
import { formatBoundedEnvelope, safeJsonStringify as executorSafeJsonStringify } from '../src/executor.mjs';
import { redactDeep } from '../src/redact.mjs';

const RUNNER = resolve('src/run.mjs');

function runCli(args, { env = {}, input } = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [RUNNER, ...args], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
    child.on('close', (code) => resolveRun({ code, stdout, stderr }));
  });
}

function startMcpServer(extraArgs = [], env = {}) {
  const child = spawn(process.execPath, [RUNNER, '--serve-mcp', ...extraArgs], {
    env: { ...process.env, CODEMODE_QUIET: '1', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const pending = new Map();
  let nextId = 1;
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const entry = pending.get(msg.id);
    if (entry) {
      pending.delete(msg.id);
      entry.resolve(msg);
    }
  });
  child.on('close', () => {
    try { rl.close(); } catch {}
    for (const entry of pending.values()) entry.resolve({ closed: true });
    pending.clear();
  });
  return {
    request(method, params) {
      const id = nextId++;
      return new Promise((resolveReq) => {
        pending.set(id, { resolve: resolveReq });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    close() {
      return new Promise((resolveClose) => {
        if (child.exitCode !== null) {
          resolveClose();
          return;
        }
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try { rl.close(); } catch {}
          resolveClose();
        };
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          finish();
        }, 2000);
        timer.unref?.();
        child.once('close', finish);
        try { child.stdin.end(); } catch {}
        try { child.kill(); } catch { finish(); }
      });
    },
  };
}

// Redaction is on by default; these construct synthetic values so nothing real is scrubbed.
test('S4/S1: Map result exact serialized output', async () => {
  assert.equal(
    safeJsonStringify(new Map([['a', 1], ['b', [2, 3]]])),
    '{"$type":"Map","entries":[["a",1],["b",[2,3]]]}',
  );
  assert.equal(safeJsonStringify, executorSafeJsonStringify);

  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-map-'));
  try {
    const res = await runCli(['--compact', '-e', 'return new Map([["a", 1], ["b", [2, 3]]]);'], {
      env: { CODEMODE_OUT_DIR: outDir },
    });
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.deepEqual(parsed.result, { $type: 'Map', entries: [['a', 1], ['b', [2, 3]]] });
    assert.equal(JSON.stringify(parsed.result), '{"$type":"Map","entries":[["a",1],["b",[2,3]]]}');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S4/S1: Set result exact serialized output', async () => {
  assert.equal(safeJsonStringify(new Set([1, 'two', 3n])), '{"$type":"Set","values":[1,"two","3n"]}');

  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-set-'));
  try {
    const res = await runCli(['--compact', '-e', 'return new Set([1, "two", 3n]);'], {
      env: { CODEMODE_OUT_DIR: outDir },
    });
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(JSON.stringify(parsed.result), '{"$type":"Set","values":[1,"two","3n"]}');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S4/S1: Error result exact serialized output', async () => {
  const err = new Error('boom');
  err.stack = 'Error: boom\n    at x';
  assert.equal(
    safeJsonStringify(err),
    '{"name":"Error","message":"boom","stack":"Error: boom\\n    at x"}',
  );

  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-err-'));
  try {
    const res = await runCli(['--compact', '-e', 'const e = new Error("boom"); e.stack = "Error: boom\\n    at x"; return e;'], {
      env: { CODEMODE_OUT_DIR: outDir },
    });
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.deepEqual(parsed.result, { name: 'Error', message: 'boom', stack: 'Error: boom\n    at x' });
    assert.equal(JSON.stringify(parsed.result), '{"name":"Error","message":"boom","stack":"Error: boom\\n    at x"}');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S4/S1: BigInt result exact serialized output', async () => {
  assert.equal(safeJsonStringify({ n: 42n }), '{"n":"42n"}');

  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-bigint-'));
  try {
    const res = await runCli(['--compact', '-e', 'return { n: 42n };'], {
      env: { CODEMODE_OUT_DIR: outDir },
    });
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(JSON.stringify(parsed.result), '{"n":"42n"}');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S4/S1: circular result is marked [Circular] without overflowing the stack', async () => {
  const cyclic = { name: 'a' };
  cyclic.self = cyclic;
  assert.equal(safeJsonStringify(cyclic), '{"name":"a","self":"[Circular]"}');
  const mapCycle = new Map();
  mapCycle.set('self', mapCycle);
  assert.equal(safeJsonStringify(mapCycle), '{"$type":"Map","entries":[["self","[Circular]"]]}');
  const shared = { id: 1 };
  assert.equal(safeJsonStringify({ a: shared, b: shared }), '{"a":{"id":1},"b":{"id":1}}');

  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-cycle-'));
  try {
    const res = await runCli(['--compact', '-e', 'const o = { name: "a" }; o.self = o; return o;'], {
      env: { CODEMODE_OUT_DIR: outDir },
    });
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(JSON.stringify(parsed.result), '{"name":"a","self":"[Circular]"}');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S4/S2: runtime error reports line 3 relative to the user program', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-line-'));
  try {
    const code = 'const a = 1;\nconst b = 2;\nthrow new Error("x");';
    const res = await runCli(['--compact', '-e', code], { env: { CODEMODE_OUT_DIR: outDir } });
    assert.equal(res.code, 1);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error.kind, 'exception');
    assert.equal(parsed.error.message, 'x');
    assert.equal(parsed.error.line, 3);
    assert.ok(Number.isInteger(parsed.error.column) && parsed.error.column > 0, `column: ${parsed.error.column}`);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S2: a message mentioning codemode-program.js does not shift the runtime line', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-frame-'));
  try {
    const code = 'const a = 1;\nthrow new Error("see codemode-program.js:10:5");';
    const res = await runCli(['--compact', '-e', code], { env: { CODEMODE_OUT_DIR: outDir } });
    assert.equal(res.code, 1);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.error.kind, 'exception');
    assert.equal(parsed.error.line, 2);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S4/S2: syntax error reports line and column relative to the user program', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-syntax-'));
  try {
    const code = 'const a = 1;\nconst b = ;';
    const exec = await runCli(['-e', code], { env: { CODEMODE_OUT_DIR: outDir } });
    assert.equal(exec.code, 1);
    const execEnv = JSON.parse(exec.stdout);
    assert.equal(execEnv.ok, false);
    assert.equal(execEnv.error.name, 'SyntaxError');
    assert.equal(execEnv.error.line, 2);
    assert.equal(execEnv.error.column, 11);

    const validate = await runCli(['--validate', '-e', code], { env: { CODEMODE_OUT_DIR: outDir } });
    assert.equal(validate.code, 1);
    const validateEnv = JSON.parse(validate.stdout);
    assert.equal(validateEnv.error.kind, 'syntax');
    assert.equal(validateEnv.error.line, 2);
    assert.equal(validateEnv.error.column, 11);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S2: CRLF programs keep line/column relative to the user program', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-crlf-'));
  try {
    const runtimeCode = 'const a = 1;\r\nconst b = 2;\r\nthrow new Error("x");';
    const runtimeRes = await runCli(['--compact', '-e', runtimeCode], { env: { CODEMODE_OUT_DIR: outDir } });
    assert.equal(runtimeRes.code, 1);
    const runtimeEnv = JSON.parse(runtimeRes.stdout);
    assert.equal(runtimeEnv.error.line, 3);
    assert.ok(Number.isInteger(runtimeEnv.error.column) && runtimeEnv.error.column > 0);

    const syntaxCode = 'const a = 1;\r\nconst b = ;';
    const syntaxRes = await runCli(['-e', syntaxCode], { env: { CODEMODE_OUT_DIR: outDir } });
    assert.equal(syntaxRes.code, 1);
    const syntaxEnv = JSON.parse(syntaxRes.stdout);
    assert.equal(syntaxEnv.error.name, 'SyntaxError');
    assert.equal(syntaxEnv.error.line, 2);
    assert.equal(syntaxEnv.error.column, 11);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S4/S3: truncated CLI output shows head, tail, omitted count/bytes and spill path', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-trunc-cli-'));
  try {
    const payload = 'HEAD_' + 'x'.repeat(4000) + '_TAIL';
    const res = await runCli(['--compact', '-e', `return ${JSON.stringify(payload)};`], {
      env: { CODEMODE_OUT_DIR: outDir, CODEMODE_MAX_OUTPUT_CHARS: '1000' },
    });
    assert.equal(res.code, 0, res.stderr);
    assert.ok(res.stdout.trim().length <= 1000, `stdout ${res.stdout.trim().length} > 1000`);
    const env = JSON.parse(res.stdout);
    assert.equal(env.truncated, true);
    assert.ok(typeof env.spill?.path === 'string');
    assert.ok(env.truncation && typeof env.truncation === 'object', 'expected truncation object');
    assert.equal(env.truncation.head, payload.slice(0, env.truncation.head.length));
    assert.ok(env.truncation.head.startsWith('HEAD_'));
    assert.ok(env.truncation.tail.endsWith('_TAIL'));
    assert.equal(
      env.truncation.omittedChars,
      payload.length - env.truncation.head.length - env.truncation.tail.length,
    );
    assert.ok(env.truncation.omittedChars > 0);
    assert.equal(env.truncation.omittedBytes, env.truncation.omittedChars);
    const spilled = JSON.parse(readFileSync(env.spill.path, 'utf8'));
    assert.equal(spilled.result, payload);

    // --no-spill raw bounded text still reports the omitted count between head and tail.
    const noSpill = await runCli(['--no-spill', '-e', `return ${JSON.stringify(payload)};`], {
      env: { CODEMODE_OUT_DIR: outDir, CODEMODE_MAX_OUTPUT_CHARS: '300' },
    });
    assert.equal(noSpill.code, 0, noSpill.stderr);
    assert.ok(noSpill.stdout.includes('code mode output truncated'));
    assert.match(noSpill.stdout, /\d+ chars omitted/);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S4/S3: gateway run_code truncated output uses the same format and read_spill recovers it', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-trunc-mcp-'));
  const payload = 'HEAD_' + 'g'.repeat(4000) + '_TAIL';
  const srv = startMcpServer([], {
    CODEMODE_OUT_DIR: outDir,
    CODEMODE_MAX_OUTPUT_CHARS: '1000',
  });
  try {
    await srv.request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'r3-test', version: '1.0.0' },
    });
    const res = await srv.request('tools/call', {
      name: 'run_code',
      arguments: { code: `return ${JSON.stringify(payload)};` },
    });
    assert.ok(res.result.content[0].text.length <= 1000, 'gateway text must respect maxChars');
    const env = JSON.parse(res.result.content[0].text);
    assert.equal(env.truncated, true);
    assert.ok(typeof env.spill?.path === 'string');
    assert.ok(env.truncation && typeof env.truncation === 'object');
    assert.ok(env.truncation.head.startsWith('HEAD_'));
    assert.ok(env.truncation.tail.endsWith('_TAIL'));
    assert.equal(
      env.truncation.omittedChars,
      payload.length - env.truncation.head.length - env.truncation.tail.length,
    );
    assert.equal(env.truncation.omittedBytes, env.truncation.omittedChars);

    const page = await srv.request('tools/call', {
      name: 'read_spill',
      arguments: { name: basename(env.spill.path), offset: 0, maxChars: 100000 },
    });
    const pageObj = page.result.structuredContent;
    assert.equal(pageObj.text, readFileSync(env.spill.path, 'utf8'));
    assert.equal(JSON.parse(pageObj.text).result, payload);
  } finally {
    await srv.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S1/S2: Map object keys and Error causes are redacted before serialization', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-redact-'));
  const secret = 'tvly-FAKE_' + 'A'.repeat(24);
  try {
    const mapRes = await runCli(['--compact', '-e', `const k = { token: ${JSON.stringify(secret)} }; return { m: new Map([[k, 1]]) };`], {
      env: { CODEMODE_OUT_DIR: outDir },
    });
    assert.equal(mapRes.code, 0, mapRes.stderr);
    assert.equal(mapRes.stdout.includes(secret), false);
    const mapEnv = JSON.parse(mapRes.stdout);
    assert.equal(JSON.stringify(mapEnv.result), '{"m":{"$type":"Map","entries":[[{"token":"[redacted]"},1]]}}');
    assert.ok(mapEnv.redacted >= 1);

    const errRes = await runCli(['--compact', '-e', `return new Error("boom", { cause: { token: ${JSON.stringify(secret)} } });`], {
      env: { CODEMODE_OUT_DIR: outDir },
    });
    assert.equal(errRes.code, 0, errRes.stderr);
    assert.equal(errRes.stdout.includes(secret), false);
    const errEnv = JSON.parse(errRes.stdout);
    assert.equal(errEnv.result.name, 'Error');
    assert.equal(errEnv.result.message, 'boom');
    assert.equal(typeof errEnv.result.stack, 'string');
    // The redaction count for an Error result depends on the runtime's worker clone path
    // (Node clones the Error with its cause; Bun falls back to JSON text and the cause never
    // crosses). What must hold everywhere: the secret never appears in the output.
    assert.equal(JSON.stringify(errEnv).includes(secret), false);
    assert.ok(errEnv.redacted === undefined || errEnv.redacted >= 1);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S3: multibyte truncation counts UTF-8 bytes of the preview source accurately', () => {
  const source = '\ud83d\ude00'.repeat(400);
  const outcome = {
    ok: true,
    text: JSON.stringify({ ok: true, result: source }),
    envelope: { ok: true, result: source },
    maxChars: 400,
    maxBytes: null,
    spillPath: '/tmp/emoji.json',
    truncated: true,
  };
  const parsed = JSON.parse(formatBoundedEnvelope(outcome).text);
  assert.equal(parsed.truncation.omittedChars, source.length - parsed.truncation.head.length - parsed.truncation.tail.length);
  assert.equal(
    parsed.truncation.omittedBytes,
    Buffer.byteLength(source, 'utf8')
      - Buffer.byteLength(parsed.truncation.head, 'utf8')
      - Buffer.byteLength(parsed.truncation.tail, 'utf8'),
  );
  assert.equal(/[\uD800-\uDBFF]$/.test(parsed.truncation.head), false);
  assert.equal(/^[\uDC00-\uDFFF]/.test(parsed.truncation.tail), false);
  const noSpill = formatBoundedEnvelope({ ...outcome, spillPath: null, maxChars: 300 });
  assert.match(noSpill.text, /code mode output truncated/);
  assert.match(noSpill.text, /\d+ chars omitted/);
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(noSpill.text), false);
});

test('S1: depth guard and hostile getters do not crash serialization or redaction', async () => {
  let deep = {};
  const root = deep;
  for (let i = 0; i < 400; i += 1) {
    deep.next = {};
    deep = deep.next;
  }
  const deepText = safeJsonStringify(root);
  assert.ok(deepText.includes('[MaxDepth]'));
  const hostileKey = { toString() { throw new Error('nope'); }, n: 1 };
  assert.equal(
    safeJsonStringify(new Map([[hostileKey, 1]])),
    '{"$type":"Map","entries":[[{"n":1},1]]}',
  );

  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-hostile-'));
  try {
    const res = await runCli(['--compact', '-e', 'const o = {}; Object.defineProperty(o, "x", { enumerable: true, get() { throw new Error("nope"); } }); return o;'], {
      env: { CODEMODE_OUT_DIR: outDir },
    });
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.result, {});
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S1/S3: formatBoundedEnvelope no-spill truncation keeps the bounded length and omitted count', () => {
  const outcome = {
    ok: true,
    text: 'A'.repeat(500) + 'B'.repeat(500),
    envelope: { ok: true, result: 'A'.repeat(500) + 'B'.repeat(500) },
    maxChars: 300,
    maxBytes: null,
    spillPath: null,
    truncated: true,
  };
  const { text } = formatBoundedEnvelope(outcome);
  assert.ok(text.includes('code mode output truncated'));
  assert.match(text, /chars omitted/);
});

test('S1: redactDeep keeps Error cause and extras redacted while the serializer keeps name/message/stack', () => {
  const secret = 'tvly-FAKE_' + 'E'.repeat(24);
  const err = new Error(`boom ${secret}`, { cause: { token: secret } });
  err.extra = { note: `token=${secret}` };
  const res = redactDeep(err);
  assert.ok(res.count >= 1);
  assert.ok(res.value instanceof Error);
  assert.equal(res.value.message.includes(secret), false);
  assert.equal(res.value.cause.token, '[redacted]');
  assert.deepEqual(res.value.extra, { note: 'token=[redacted]' });
  const serialized = JSON.parse(safeJsonStringify(res.value));
  assert.deepEqual(Object.keys(serialized), ['name', 'message', 'stack']);
  const forced = redactDeep({ secret: err });
  assert.ok(forced.value.secret instanceof Error);
  assert.equal(forced.value.secret.message, '[redacted]');
  assert.equal(forced.count, 3);
  assert.equal(Object.prototype.propertyIsEnumerable.call(res.value, 'cause'), false);
});

test('S1: redactDeep also redacts an Error cause inherited from the prototype', () => {
  const secret = 'tvly-FAKE_' + 'F'.repeat(24);
  class InheritedCauseError extends Error {}
  Object.defineProperty(InheritedCauseError.prototype, 'cause', {
    value: { token: secret },
    enumerable: false,
    configurable: true,
  });
  const err = new InheritedCauseError('boom');
  const res = redactDeep(err);
  assert.ok(res.count >= 1);
  assert.equal(res.value.cause.token, '[redacted]');
  assert.equal(JSON.stringify(res.value.cause).includes(secret), false);
});

test('S1: redacted Map keys that collide keep every entry', () => {
  const secretA = 'tvly-FAKE_' + 'C'.repeat(24);
  const secretB = 'tvly-FAKE_' + 'D'.repeat(24);
  const map = new Map([[secretA, 'first'], [secretB, 'second']]);
  const res = redactDeep(map);
  assert.equal(res.count, 2);
  assert.equal(res.value.size, 2);
  assert.deepEqual([...res.value.entries()], [['[redacted]', 'first'], ['[redacted]#2', 'second']]);
});

test('S3: last-resort non-compact truncation keeps valid JSON and respects maxBytes when it fits', () => {
  const spillPath = '/tmp/cm-r3-spill.json';
  const base = {
    ok: true,
    text: 'x'.repeat(4000),
    envelope: {
      ok: true,
      version: '2.12.0',
      program: 'inline',
      result: 'x'.repeat(4000),
      logs: [],
      startedAt: 't0',
      finishedAt: 't1',
    },
    maxChars: 200,
    spillPath,
    truncated: true,
  };
  const minimal = JSON.stringify({ spill: { path: spillPath }, ok: true, envelope: 'json', truncated: true });
  const bare = JSON.stringify({ spill: { path: spillPath }, ok: true, envelope: 'json', truncated: true, totalChars: 4000 });
  const tight = Buffer.byteLength(minimal, 'utf8') + 1;
  assert.ok(tight < Buffer.byteLength(bare, 'utf8'));
  const res = formatBoundedEnvelope({ ...base, maxBytes: tight });
  assert.equal(res.truncated, true);
  assert.ok(Buffer.byteLength(res.text, 'utf8') <= tight);
  assert.equal(JSON.parse(res.text).spill.path, spillPath);
  assert.equal(JSON.parse(res.text).envelope, 'json');
  // Ultra-tight cap below the minimal envelope: valid JSON with the intact spill.path wins.
  const tooTight = formatBoundedEnvelope({ ...base, maxBytes: 10 });
  assert.equal(JSON.parse(tooTight.text).spill.path, spillPath);
});

test('S1: worker path JSON-normalizes a non-cloneable result', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-worker-'));
  try {
    const res = await runCli(['--compact', '-e', 'return { a: 1, fn: () => 2, m: new Map([["k", 1]]) };'], {
      env: { CODEMODE_OUT_DIR: outDir },
    });
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.deepEqual(parsed.result, { a: 1, m: { $type: 'Map', entries: [['k', 1]] } });
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S2: ESM program file with CRLF and spaces in its path reports the file line', async () => {
  const { runProgram } = await import('../src/lib.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'cm r3 esm '));
  try {
    const file = join(dir, 'my program.mjs');
    writeFileSync(file, 'export default async function run() {\r\n  const a = 1;\r\n  throw new Error("boom");\r\n}\r\n');
    const { envelope } = await runProgram({ file, config: { outDir: dir } });
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.kind, 'exception');
    assert.equal(envelope.error.message, 'boom');
    assert.equal(envelope.error.line, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S7: a file program message mentioning its own URL does not shift line/column', async () => {
  const { runProgram } = await import('../src/lib.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'cm r3 frame '));
  try {
    const file = join(dir, 'prog with spaces.mjs');
    writeFileSync(
      file,
      'export default async function run() {\n  const a = 1;\n  throw new Error("see " + import.meta.url + ":999:7");\n}\n',
    );
    const { envelope } = await runProgram({ file, config: { outDir: dir } });
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.kind, 'exception');
    assert.equal(envelope.error.line, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S8: returning a Symbol normalizes to null instead of a serialization error', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-symbol-'));
  try {
    const res = await runCli(['--compact', '-e', 'return Symbol("x");'], { env: { CODEMODE_OUT_DIR: outDir } });
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.result, null);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S9: the non-cloneable worker fallback keeps Map key redaction', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-mapfallback-'));
  try {
    const res = await runCli(
      ['--compact', '-e', 'return { fn: () => 1, m: new Map([["password", "short"]]) };'],
      { env: { CODEMODE_OUT_DIR: outDir } },
    );
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(res.stdout.includes('short'), false);
    assert.deepEqual(parsed.result.m, { $type: 'Map', entries: [['password', '[redacted]']] });
    assert.ok(parsed.redacted >= 1);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S10: the syntax probe uses the same parameters as the compiled program', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-probeparams-'));
  try {
    const res = await runCli(['--compact', '-e', 'let execTool = 1; return 2;'], { env: { CODEMODE_OUT_DIR: outDir } });
    assert.equal(res.code, 1);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error.name, 'SyntaxError');
    assert.equal(parsed.error.line, 1);
    assert.ok(Number.isInteger(parsed.error.column) && parsed.error.column > 0);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S11: a syntax error at the synthetic closing brace stays inside the user program', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-probebrace-'));
  try {
    const res = await runCli(['--compact', '-e', 'const a ='], { env: { CODEMODE_OUT_DIR: outDir } });
    assert.equal(res.code, 1);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error.name, 'SyntaxError');
    assert.equal(parsed.error.line, 1);
    assert.equal(parsed.error.column, 10);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S12: forceRedact applies to string Map keys under a sensitive parent field', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-mapforce-'));
  try {
    const res = await runCli(
      ['--compact', '-e', 'return { secret: new Map([["short-secret", "value"]]) };'],
      { env: { CODEMODE_OUT_DIR: outDir } },
    );
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(res.stdout.includes('short-secret'), false);
    assert.deepEqual(parsed.result.secret, { $type: 'Map', entries: [['[redacted]', '[redacted]']] });
    assert.equal(parsed.redacted, 2);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S13: Map value protection follows the original string key, not the redacted key', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-mapkey-'));
  try {
    const res = await runCli(
      ['--compact', '--redact-pattern', 'token', '-e', 'return { m: new Map([["token", "short"]]) };'],
      { env: { CODEMODE_OUT_DIR: outDir } },
    );
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(res.stdout.includes('short'), false);
    assert.deepEqual(parsed.result.m, { $type: 'Map', entries: [['[redacted]', '[redacted]']] });
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S14: a throwing Error getter serializes to a readable Error shape', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-errorgetter-'));
  try {
    const code = 'const e = new Error("boom"); Object.defineProperty(e, "message", { get() { throw new Error("nope"); }, enumerable: false, configurable: true }); return e;';
    const res = await runCli(['--compact', '-e', code], { env: { CODEMODE_OUT_DIR: outDir } });
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.result.name, 'Error');
    assert.equal(parsed.result.message, '');
    assert.equal(typeof parsed.result.stack, 'string');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S15: boxed primitives keep their native JSON representation', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-boxed-'));
  try {
    const res = await runCli(
      ['--compact', '-e', 'return { a: new Number(3), b: new Boolean(false), c: new String("hi") };'],
      { env: { CODEMODE_OUT_DIR: outDir } },
    );
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.deepEqual(parsed.result, { a: 3, b: false, c: 'hi' });
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S16: __proto__ is kept as an own data property', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-proto-'));
  try {
    const res = await runCli(
      ['--compact', '-e', 'return JSON.parse("{\\"__proto__\\":{\\"x\\":1},\\"ok\\":2}");'],
      { env: { CODEMODE_OUT_DIR: outDir } },
    );
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.stdout.includes('"__proto__"'), true);
    const parsed = JSON.parse(res.stdout);
    assert.equal(Object.hasOwn(parsed.result, '__proto__'), true);
    assert.equal(parsed.result.ok, 2);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S12: uniqueMapKey keeps many colliding Map keys distinct in linear time', () => {
  const entries = [];
  for (let i = 0; i < 2000; i += 1) entries.push(['tvly-FAKE_' + String(i).padStart(6, '0') + 'A'.repeat(20), i]);
  const res = redactDeep(new Map(entries));
  assert.equal(res.value.size, 2000);
  const keys = [...res.value.keys()];
  assert.equal(keys[0], '[redacted]');
  assert.equal(keys[1], '[redacted]#2');
  assert.equal(keys[1999], '[redacted]#2000');
  assert.equal(new Set(keys).size, 2000);
});

test('S16: the non-cloneable fallback keeps an own __proto__ key', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-fallbackproto-'));
  try {
    const code = 'const p = JSON.parse(\'{"__proto__":{"x":1},"ok":2}\'); return { fn: () => 1, p };';
    const res = await runCli(['--compact', '-e', code], { env: { CODEMODE_OUT_DIR: outDir } });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.stdout.includes('"__proto__"'), true);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.result.p.ok, 2);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S9: the fallback keeps distinct Map keys and never revives ordinary $type objects', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-fallbackkeys-'));
  try {
    const keysRes = await runCli(
      ['--compact', '-e', 'return { fn: () => 1, m: new Map([[1n, "big"], ["1n", "text"]]) };'],
      { env: { CODEMODE_OUT_DIR: outDir } },
    );
    assert.equal(keysRes.code, 0, keysRes.stderr);
    const keysEnv = JSON.parse(keysRes.stdout);
    assert.deepEqual(keysEnv.result.m.entries, [['1n', 'big'], ['1n', 'text']]);

    const tagRes = await runCli(
      ['--compact', '-e', 'return { fn: () => 1, data: { $type: "Set", values: [1, 1] } };'],
      { env: { CODEMODE_OUT_DIR: outDir } },
    );
    assert.equal(tagRes.code, 0, tagRes.stderr);
    const tagEnv = JSON.parse(tagRes.stdout);
    assert.deepEqual(tagEnv.result.data, { $type: 'Set', values: [1, 1] });
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S9: a Map logged with console.log is redacted before it becomes log text', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-logmap-'));
  try {
    const code = 'console.log(new Map([["password", "short"]])); return 1;';
    for (const extraEnv of [{}, { CODEMODE_INPROCESS: '1' }]) {
      const res = await runCli(['-e', code], { env: { CODEMODE_OUT_DIR: outDir, ...extraEnv } });
      assert.equal(res.code, 0, res.stderr);
      const env = JSON.parse(res.stdout);
      const logsJson = JSON.stringify(env.logs);
      assert.equal(logsJson.includes('short'), false, logsJson);
      assert.equal(logsJson.includes('[redacted]'), true, logsJson);
      assert.ok(env.stats.redaction.count >= 1);
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S12: a boxed scalar under a sensitive Map key is redacted before serialization', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cm-r3-boxedmap-'));
  try {
    for (const extraEnv of [{}, { CODEMODE_INPROCESS: '1' }]) {
      const res = await runCli(
        ['--compact', '-e', 'return new Map([["password", new Number(1234)]])'],
        { env: { CODEMODE_OUT_DIR: outDir, ...extraEnv } },
      );
      assert.equal(res.code, 0, res.stderr);
      assert.equal(res.stdout.includes('1234'), false);
      const parsed = JSON.parse(res.stdout);
      assert.deepEqual(parsed.result, { $type: 'Map', entries: [['password', '[redacted]']] });
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('S3: bounded byte limits stay honored and well-formed with 4-byte emoji at odd limits', async () => {
  const { boundOutput } = await import('../src/executor.mjs');
  const text = '😀'.repeat(200);
  for (const maxBytes of [61, 62, 63, 101, 128, 255]) {
    const res = boundOutput(text, 100000, maxBytes);
    assert.equal(res.truncated, true);
    assert.ok(Buffer.byteLength(res.text, 'utf8') <= maxBytes, `bytes over limit ${maxBytes}`);
    assert.equal(res.text.isWellFormed(), true);
    assert.equal(res.text.includes('code mode output truncated'), true);
  }
});
