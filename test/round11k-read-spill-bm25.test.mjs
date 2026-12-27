import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const RUNNER = resolve('src/run.mjs');

function meta() {
  return {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
    'io.modelcontextprotocol/clientInfo': { name: 'raw-test-client', version: '0.0.0' },
  };
}

function startServer(env) {
  const child = spawn(process.execPath, [RUNNER, '--serve-mcp'], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const pending = new Map();
  const stderrChunks = [];
  let nextId = 1;
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const entry = pending.get(msg.id);
    if (entry) {
      pending.delete(msg.id);
      entry.resolve(msg);
    }
  });
  child.stderr.on('data', (chunk) => stderrChunks.push(String(chunk)));
  child.on('close', (code) => {
    for (const entry of pending.values()) {
      entry.reject(new Error(`server exited (code ${code}): ${stderrChunks.join('')}`));
    }
    pending.clear();
  });
  return {
    call(method, params, timeoutMs = 20000) {
      const id = nextId++;
      const promise = new Promise((resolveCall, rejectCall) => {
        const timer = setTimeout(() => {
          if (pending.delete(id)) rejectCall(new Error(`timeout waiting for response ${id}: ${stderrChunks.join('')}`));
        }, timeoutMs);
        timer.unref?.();
        pending.set(id, {
          resolve: (msg) => { clearTimeout(timer); resolveCall(msg); },
          reject: (err) => { clearTimeout(timer); rejectCall(err); },
        });
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return promise;
    },
    async close() {
      child.stdin.end();
      return new Promise((resolveClose) => {
        if (child.exitCode !== null) { resolveClose(child.exitCode); return; }
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          resolveClose(child.exitCode ?? -1);
        }, 3000);
        timer.unref?.();
        child.on('close', (code) => { clearTimeout(timer); resolveClose(code); });
      });
    },
  };
}

async function withServer(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'maxicodemode-bm25-'));
  const outDir = join(dir, 'out');
  mkdirSync(outDir, { recursive: true });
  const spillPath = join(outDir, 'big.log');
  const lines = [];
  for (let i = 0; i < 60; i += 1) {
    lines.push(`filler line ${i}: unrelated corpus text about build pipelines and caches`);
  }
  lines.push('spill search BM25 ranks matches with score and exact offset');
  lines.push('another BM25 mention: spill.search query terms produce ranked hits');
  lines.push('a third line mentioning spill and search separately in the same sentence');
  writeFileSync(spillPath, lines.join('\n'));
  const srv = startServer({ CODEMODE_OUT_DIR: outDir, CODEMODE_MAX_OUTPUT_CHARS: '300' });
  try {
    await fn({ srv, dir, outDir, spillPath });
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function callReadSpill(srv, args) {
  const msg = await srv.call('tools/call', { _meta: meta(), name: 'read_spill', arguments: args });
  return { msg, isError: msg.result.isError === true, text: msg.result.content[0].text };
}

test('read_spill mode bm25 ranks multi-word matches in one call', async () => {
  await withServer(async ({ srv, spillPath }) => {
    const { isError, text } = await callReadSpill(srv, {
      path: spillPath,
      query: 'spill search BM25',
      mode: 'bm25',
    });
    assert.equal(isError, false, text);
    const payload = JSON.parse(text);
    assert.equal(payload.query, 'spill search BM25');
    assert.ok(payload.total >= 2, `expected at least 2 ranked hits, got ${payload.total}`);
    assert.equal(payload.returned, payload.matches.length);
    assert.equal(payload.truncated, payload.total > payload.returned);
    assert.ok(payload.matches.length > 0);
    for (const match of payload.matches) {
      assert.equal(typeof match.index, 'number');
      assert.equal(typeof match.score, 'number');
      assert.equal(typeof match.text, 'string');
      assert.equal(typeof match.offset, 'number');
      assert.ok(match.score > 0);
    }
    for (let i = 1; i < payload.matches.length; i += 1) {
      assert.ok(payload.matches[i - 1].score >= payload.matches[i].score, 'matches must be ranked by descending score');
    }
    assert.match(payload.matches[0].text, /BM25|spill|search/);
  });
});

test('read_spill rank: true aliases bm25 and maxMatches caps returned hits', async () => {
  await withServer(async ({ srv, spillPath }) => {
    const { isError, text } = await callReadSpill(srv, {
      path: spillPath,
      query: 'spill BM25',
      rank: true,
      maxMatches: 1,
    });
    assert.equal(isError, false, text);
    const payload = JSON.parse(text);
    assert.equal(payload.matches.length, 1);
    assert.equal(payload.returned, 1);
    assert.equal(payload.truncated, true);
    assert.ok(payload.total > 1);
  });
});

test('read_spill bm25 rejects a missing query, invalid mode, and all: true', async () => {
  await withServer(async ({ srv, spillPath }) => {
    const missingQuery = await callReadSpill(srv, { path: spillPath, mode: 'bm25' });
    assert.equal(missingQuery.isError, true);
    assert.match(missingQuery.text, /mode "bm25" requires a non-empty query/);

    const badMode = await callReadSpill(srv, { path: spillPath, query: 'x', mode: 'fuzzy' });
    assert.equal(badMode.isError, true);
    assert.match(badMode.text, /mode must be "grep" or "bm25"/);

    const conflict = await callReadSpill(srv, { path: spillPath, query: 'x', rank: true, mode: 'grep' });
    assert.equal(conflict.isError, true);
    assert.match(conflict.text, /rank: true conflicts with mode: "grep"/);

    const allBm25 = await callReadSpill(srv, { query: 'spill', mode: 'bm25', all: true });
    assert.equal(allBm25.isError, true);
    assert.match(allBm25.text, /all: true is only supported in grep mode/);
  });
});

test('read_spill bm25 keeps spill directory containment', async () => {
  await withServer(async ({ srv }) => {
    const escaped = await callReadSpill(srv, { path: '../escape.json', query: 'secret', mode: 'bm25' });
    assert.equal(escaped.isError, true);
    assert.match(escaped.text, /must stay inside/);
  });
});

test('read_spill grep mode is unchanged and its multi-word miss hint points at bm25', async () => {
  await withServer(async ({ srv, spillPath }) => {
    const grep = await callReadSpill(srv, { path: spillPath, query: 'BM25 ranks matches' });
    assert.equal(grep.isError, false, grep.text);
    const grepPayload = JSON.parse(grep.text);
    assert.ok(grepPayload.returned >= 1, 'regex grep still matches');
    assert.equal(grepPayload.matches[0].match, 'BM25 ranks matches');

    const missed = await callReadSpill(srv, { path: spillPath, query: 'zzz unrelated terms' });
    assert.equal(missed.isError, false, missed.text);
    const missedPayload = JSON.parse(missed.text);
    assert.equal(missedPayload.returned, 0);
    assert.match(missedPayload.hint, /read_spill\(\{ query: "zzz unrelated terms", mode: "bm25" \}\)/);
  });
});

test('read_spill schema advertises mode bm25', async () => {
  await withServer(async ({ srv }) => {
    const listed = await srv.call('tools/list', { _meta: meta() });
    const readSpill = listed.result.tools.find((tool) => tool.name === 'read_spill');
    assert.ok(readSpill, 'read_spill must be listed');
    const props = readSpill.inputSchema.properties;
    assert.deepEqual(props.mode.enum, ['grep', 'bm25']);
  });
});

test('read_spill bm25 validates maxMatches and caps oversized payloads', async () => {
  await withServer(async ({ srv, spillPath }) => {
    const zero = await callReadSpill(srv, { path: spillPath, query: 'BM25', mode: 'bm25', maxMatches: 0 });
    assert.equal(zero.isError, true);
    assert.match(zero.text, /maxMatches must be a positive integer/);

    const negative = await callReadSpill(srv, { path: spillPath, query: 'BM25', mode: 'bm25', maxMatches: -3 });
    assert.equal(negative.isError, true);
    assert.match(negative.text, /maxMatches must be a positive integer/);

    const paged = await callReadSpill(srv, { path: spillPath, query: 'BM25', mode: 'bm25', offset: 0 });
    assert.equal(paged.isError, true);
    assert.match(paged.text, /offset\/maxChars are not supported with mode "bm25"/);

    const rankConflict = await callReadSpill(srv, { path: spillPath, query: 'BM25', mode: 'bm25', rank: false });
    assert.equal(rankConflict.isError, true);
    assert.match(rankConflict.text, /rank: false conflicts with mode: "bm25"/);

    // Long matching lines: the serialized payload must stay bounded and say so.
    const capPath = spillPath.replace(/.log$/, '-cap.log');
    const longLine = `BM25 ${'x'.repeat(600)} tail`;
    writeFileSync(capPath, Array.from({ length: 60 }, (_, i) => `${longLine} ${i}`).join('\n'));
    const capped = await callReadSpill(srv, { path: capPath, query: 'BM25', mode: 'bm25', maxMatches: 60 });
    assert.equal(capped.isError, false, capped.text);
    const payload = JSON.parse(capped.text);
    // Chunks are capped at 200 chars and searchSpill limits to 50 matches, so the payload stays bounded.
    assert.ok(capped.text.length <= 21000, `payload must stay bounded, got ${capped.text.length}`);
    assert.equal(payload.truncated, true);
    assert.ok(payload.matches.length >= 1 && payload.matches.length <= 50);
    assert.equal(payload.returned, payload.matches.length);
    assert.ok(payload.matches.every((m) => m.text.length <= 400));
  });
});
