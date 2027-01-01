// Native test-runner detection, structured failure parsing, and safe --rerun-failed argv builders.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const JUNIT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_LINE_LEN = 300;

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cmdName(bin) {
  return basename(String(bin ?? '')).toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
}

const NPX_VALUE_FLAGS = new Set(['-p', '--package', '--prefix', '--cache', '-c', '--call', '--userconfig']);
const PM_VALUE_FLAGS = new Set(['--filter', '-F', '--workspace', '-w']);

export function unwrapPackageRunner(command) {
  const bin = cmdName(command[0]);
  const args = command.slice(1).map(String);
  if (bin === 'npx' || bin === 'bunx') {
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) {
      if (NPX_VALUE_FLAGS.has(args[i]) && i + 1 < args.length) i += 2;
      else i += 1;
    }
    if (i < args.length) return { bin: cmdName(args[i]), args: args.slice(i + 1) };
  }
  if (bin === 'pnpm' || bin === 'npm') {
    let i = 0;
    // Skip package-manager flags before `exec` (e.g. `pnpm --filter app exec vitest`).
    while (i < args.length && args[i] !== 'exec') {
      if (PM_VALUE_FLAGS.has(args[i]) && i + 1 < args.length) {
        i += 2;
      } else if (args[i].startsWith('-')) {
        i += 1;
      } else {
        break;
      }
    }
    if (i < args.length && args[i] === 'exec') {
      i += 1;
      while (i < args.length && args[i].startsWith('-') && args[i] !== '--') {
        if ((PM_VALUE_FLAGS.has(args[i]) || NPX_VALUE_FLAGS.has(args[i])) && i + 1 < args.length) i += 2;
        else i += 1;
      }
      if (i < args.length && args[i] === '--') i += 1;
      if (i < args.length) return { bin: cmdName(args[i]), args: args.slice(i + 1) };
    }
  }
  return { bin, args };
}

// Index inside the full argv of the runner executable token (e.g. `jest` in `npm exec -- jest`).
// Options must be inserted after this token, never before a package manager's own `--` separator.
export function findRunnerExecutableIndex(command) {
  if (!Array.isArray(command) || command.length === 0) return -1;
  const bin = cmdName(command[0]);
  const args = command.slice(1).map(String);
  if (bin === 'npx' || bin === 'bunx') {
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) {
      if (NPX_VALUE_FLAGS.has(args[i]) && i + 1 < args.length) i += 2;
      else i += 1;
    }
    return i < args.length ? i + 1 : 0;
  }
  if (bin === 'pnpm' || bin === 'npm' || bin === 'yarn' || bin === 'bun') {
    let i = 0;
    while (i < args.length && args[i] !== 'exec' && args[i] !== 'x') {
      if (PM_VALUE_FLAGS.has(args[i]) && i + 1 < args.length) {
        i += 2;
      } else if (args[i].startsWith('-')) {
        i += 1;
      } else {
        break;
      }
    }
    if (i < args.length && (args[i] === 'exec' || args[i] === 'x')) {
      i += 1;
      while (i < args.length && args[i].startsWith('-') && args[i] !== '--') {
        if ((PM_VALUE_FLAGS.has(args[i]) || NPX_VALUE_FLAGS.has(args[i])) && i + 1 < args.length) i += 2;
        else i += 1;
      }
      if (i < args.length && args[i] === '--') i += 1;
      return i < args.length ? i + 1 : 0;
    }
    return 1;
  }
  return 0;
}

export function detectTestRunner(command) {
  if (!Array.isArray(command) || command.length === 0) return null;
  const rawBin = cmdName(command[0]);
  const rawArgs = command.slice(1).map(String);

  if (rawBin === 'node' && rawArgs.some((a) => a === '--test' || a.startsWith('--test-'))) {
    return 'node-test';
  }
  if (rawBin === 'go' && rawArgs[0] === 'test' && rawArgs.includes('-json')) {
    return 'go-test-json';
  }
  if (rawBin === 'go' && rawArgs[0] === 'test') {
    return 'go-test';
  }
  if (rawBin === 'pytest' || (rawBin.startsWith('python') && rawArgs[0] === '-m' && rawArgs[1] === 'pytest')) {
    return 'pytest';
  }
  if (rawBin === 'cargo' && rawArgs[0] === 'test') {
    return 'cargo-test';
  }
  if (rawBin === 'bun' && rawArgs[0] === 'test') {
    return 'bun-test';
  }

  const { bin, args } = unwrapPackageRunner(command);
  if (bin === 'vitest') return 'vitest';
  if (bin === 'jest') return 'jest';
  // Explicit `mcp-code-mode test -- playwright test --headed` still parses output natively;
  // auto-rewrite (recipe-rules.mjs) and --rerun-failed (buildRerunCommand) both guard interactive flags.
  if (bin === 'playwright' && args[0] === 'test') return 'playwright';
  return null;
}

function clip(text, scrubFn) {
  const safe = scrubFn(String(text ?? ''));
  return safe.length > MAX_LINE_LEN ? `${safe.slice(0, MAX_LINE_LEN)}...` : safe;
}

function parseLocation(raw) {
  if (!raw) return { file: null, line: null };
  const cleaned = String(raw).trim().replace(/^['"]|['"]$/g, '');
  const m = /^(.*?):(\d+)(?::\d+)?$/.exec(cleaned);
  if (!m) return { file: null, line: null };
  return { file: m[1].replace(/\\\\/g, '\\').replace(/\\/g, '/'), line: Number(m[2]) };
}

function tapCount(lines, key) {
  const re = new RegExp(`^#?\\s*${key}\\s+(\\d+)\\s*$`, 'i');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const m = re.exec(lines[i].trim());
    if (m) return Number(m[1]);
  }
  return null;
}

function specCount(lines, key) {
  const re = new RegExp(`^\u2139\\s+${key}\\s+(\\d+)\\s*$`, 'i');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const m = re.exec(lines[i].trim());
    if (m) return Number(m[1]);
  }
  return null;
}

function summaryCount(lines, key) {
  const tap = tapCount(lines, key);
  return tap !== null ? tap : specCount(lines, key);
}

export function looksLikeNodeTestOutput(text) {
  const cleaned = stripAnsi(String(text ?? '')).replace(/\r\n/g, '\n');
  const lines = cleaned.split('\n');
  let specSummary = false;
  let tapTests = false;
  let tapPass = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^\u2139\s+(?:tests|pass|fail)\s+\d+\s*$/.test(line)) {
      specSummary = true;
      continue;
    }
    if (/^#\s*tests\s+\d+\s*$/.test(line)) tapTests = true;
    else if (/^#\s*pass\s+\d+\s*$/.test(line)) tapPass = true;
  }
  return specSummary || (tapTests && tapPass);
}

// Node 24 prints `test at fail.test.mjs:3:1`; Node 20 prints `test at file:/abs/dir/fail.test.mjs:3:1`.
// Strip the `file:` scheme and make an absolute location relative to the runner cwd so the
// failing test entry names the same file on every supported Node version.
function normalizeSpecFile(file, cwd) {
  if (!file) return file;
  let out = String(file);
  if (/^file:\/{2,3}/i.test(out)) {
    try {
      out = fileURLToPath(out);
    } catch {
      out = out.replace(/^file:/i, '');
    }
  } else if (/^file:/i.test(out)) {
    out = out.replace(/^file:/i, '');
  }
  // `file:/C:/dir/x.test.mjs` (one slash, Windows drive) still carries a leading separator.
  if (/^\/[A-Za-z]:\//.test(out)) out = out.slice(1);
  if (isAbsolute(out) && cwd) {
    const rel = relative(cwd, out);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) out = rel;
  }
  return out.replace(/\\/g, '/');
}

function parseNodeTest(stdout, stderr, scrubFn, cwd = null) {
  // Color codes (`FORCE_COLOR=1`, a TTY reporter) would break the `✖ failing tests:` header and
  // the `ℹ pass/fail` counters; the spill still keeps the original colored output.
  const text = stripAnsi(`${String(stdout ?? '')}\n${String(stderr ?? '')}`).replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const failingTests = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^\s*not ok \d+\s*(?:-\s*)?(.*)$/.exec(lines[i]);
    if (!m) continue;
    const rawName = m[1].trim();
    let file = null;
    let line = null;
    let message = '';
    if (lines[i + 1]?.trim() === '---') {
      for (let j = i + 2; j < lines.length; j += 1) {
        const trimmed = lines[j].trim();
        if (trimmed === '...') break;
        const locM = /^location:\s*(.+)$/.exec(trimmed);
        if (locM) {
          const parsed = parseLocation(locM[1]);
          file = parsed.file;
          line = parsed.line;
        }
        const errM = /^error:\s*(.+)$/.exec(trimmed);
        if (errM) {
          const val = errM[1].trim();
          if (/^[|>](?:[+-]\d*|\d*[+-]?)$/.test(val)) {
            const errIndent = lines[j].length - lines[j].trimStart().length;
            const bodyLines = [];
            let k = j + 1;
            while (k < lines.length) {
              const nextTrimmed = lines[k].trim();
              if (nextTrimmed === '') {
                k += 1;
                continue;
              }
              // The block ends at the first line at or left of the `error:` indent, which also
              // covers the YAML `...` document terminator. Indented `...` stays in the body.
              const lineIndent = lines[k].length - lines[k].trimStart().length;
              if (lineIndent <= errIndent) break;
              bodyLines.push(nextTrimmed);
              k += 1;
            }
            // Scrub while the original line breaks are intact so newline-sensitive rules still
            // match, then collapse the block into one summary line.
            message = bodyLines.length
              ? scrubFn(bodyLines.join('\n')).replace(/\s*\n\s*/g, ' ').trim()
              : '';
            j = k - 1;
          } else {
            message = errM[1].replace(/^['"]|['"]$/g, '');
          }
        }
      }
    }
    failingTests.push({
      name: clip(rawName, scrubFn),
      rawName,
      file: file ? clip(file, scrubFn) : null,
      line,
      message: message ? clip(message, scrubFn) : null,
    });
  }
  // Node's default spec reporter prints a `\u2716 failing tests:` section after the summary:
  // a `test at <file>:<line>:<col>` line (or `suite at ...`), then `\u2716 <name> (<ms>ms)`,
  // then the indented error block. Parse it without touching TAP `not ok` handling above.
  const failingHeaderIdx = lines.findIndex((l) => l.trim() === '\u2716 failing tests:');
  if (failingHeaderIdx >= 0) {
    let i = failingHeaderIdx + 1;
    while (i < lines.length) {
      const rawLine = lines[i];
      const trimmed = rawLine.trim();
      if (trimmed === '') {
        i += 1;
        continue;
      }
      // Block headers live at column 0; indented lines belong to the previous block.
      if (rawLine !== trimmed) {
        i += 1;
        continue;
      }
      const locM = /^(?:test|suite) at\s+(.+)$/.exec(trimmed);
      if (!locM) {
        i += 1;
        continue;
      }
      const parsedLoc = parseLocation(locM[1]);
      parsedLoc.file = normalizeSpecFile(parsedLoc.file, cwd) || null;
      let j = i + 1;
      while (j < lines.length && lines[j].trim() === '') j += 1;
      if (j >= lines.length) break;
      const nameM = /^\u2716\s+(.+)$/.exec(lines[j].trim());
      if (!nameM) {
        i = j + 1;
        continue;
      }
      const rawName = nameM[1].trim().replace(/\s+\(\d+(?:\.\d+)?\s*m?s\)$/, '');
      const bodyLines = [];
      let k = j + 1;
      while (k < lines.length) {
        const bodyRaw = lines[k];
        const bodyTrimmed = bodyRaw.trim();
        if (bodyTrimmed === '') {
          k += 1;
          continue;
        }
        const indent = bodyRaw.length - bodyRaw.trimStart().length;
        if (indent === 0) break;
        bodyLines.push(bodyTrimmed);
        k += 1;
      }
      const message = bodyLines.length
        ? scrubFn(bodyLines.join('\n')).replace(/\s*\n\s*/g, ' ').trim()
        : '';
      failingTests.push({
        name: clip(rawName, scrubFn),
        rawName,
        file: parsedLoc.file ? clip(parsedLoc.file, scrubFn) : null,
        line: parsedLoc.line,
        message: message ? clip(message, scrubFn) : null,
      });
      i = k;
    }
  }
  const passed = summaryCount(lines, 'pass');
  const failed = summaryCount(lines, 'fail');
  const total = summaryCount(lines, 'tests');
  return {
    counts: {
      passed,
      failed: failed ?? failingTests.length,
      total: total ?? (passed !== null && failed !== null ? passed + failed : null),
    },
    failingTests,
  };
}

function parseGoTestJson(stdout, stderr, scrubFn) {
  const text = `${String(stdout ?? '')}\n${String(stderr ?? '')}`.replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const outputs = new Map();
  const failingTests = [];
  let passed = 0;
  let failed = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object') continue;
    const pkg = ev.Package ? String(ev.Package) : '';
    const testName = ev.Test ? String(ev.Test) : '';
    if (!testName) continue;
    const key = pkg ? `${pkg}::${testName}` : testName;

    if (ev.Action === 'output' && typeof ev.Output === 'string') {
      const prev = outputs.get(key) ?? '';
      if (prev.length < 4096) outputs.set(key, prev + ev.Output);
    } else if (ev.Action === 'pass') {
      passed += 1;
    } else if (ev.Action === 'fail') {
      failed += 1;
      const out = outputs.get(key) ?? '';
      const locM = /([A-Za-z0-9_./-]+\.go):(\d+):?\s*(.*)/.exec(out);
      failingTests.push({
        name: clip(key, scrubFn),
        rawName: testName,
        file: locM ? clip(locM[1], scrubFn) : null,
        line: locM ? Number(locM[2]) : null,
        message: locM && locM[3] ? clip(locM[3].trim(), scrubFn) : null,
      });
    }
  }
  return {
    counts: { passed, failed, total: passed + failed },
    failingTests,
  };
}

function parseGoTest(stdout, stderr, scrubFn) {
  const text = stripAnsi(`${String(stdout ?? '')}\n${String(stderr ?? '')}`).replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const failingTests = [];
  const seen = new Set();
  const runBuffers = new Map();
  let activeRun = null;
  let passed = 0;

  const isGoMarker = (line) => /^(?:=== (?:RUN|PAUSE|CONT|NAME|FAIL)|--- (?:PASS|FAIL|SKIP):)/.test(line);
  const isGoBoundary = (line) => /^(?:=== (?:RUN|PAUSE|CONT|NAME|FAIL)|--- (?:PASS|FAIL|SKIP):|PASS$|FAIL\b|ok\s+\S+|\?\s+\S+\s+\[no test files\])/.test(line);

  const extractDetail = (rawLines) => {
    const cleaned = rawLines
      .map((l) => l.trim())
      .filter((l) => l !== '');
    if (cleaned.length === 0) return { file: null, line: null, message: null };
    let file = null;
    let lineNum = null;
    for (const l of cleaned) {
      const locM = /([A-Za-z0-9_./-]+\.go):(\d+)(?::\d+)?\b/.exec(l);
      if (locM) {
        file = locM[1].replace(/\\/g, '/');
        lineNum = Number(locM[2]);
        break;
      }
    }
    const detailLines = [];
    const prioritized = cleaned.filter((l) => /^(?:Error Trace:|Error:|Messages:|Test:|panic:|fatal:)/i.test(l));
    const source = prioritized.length > 0 ? prioritized : cleaned;
    for (const l of source) {
      detailLines.push(l);
      if (detailLines.length >= 5) break;
    }
    // Scrub with original newlines intact before clipping into a summary string.
    const message = detailLines.length > 0
      ? clip(scrubFn(detailLines.join('\n')).replace(/\s*\n\s*/g, ' | ').trim(), (t) => t)
      : null;
    return {
      file: file ? clip(file, scrubFn) : null,
      line: lineNum,
      message,
    };
  };

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    // Package summary lines (including a bare FAIL) close the previous package block: the same
    // test name can run in another package, so dedupe and buffered output are scoped per package.
    if (/^(?:ok|FAIL)$/.test(trimmed) || /^(?:ok|FAIL)\s+\S+/.test(trimmed)) {
      seen.clear();
      runBuffers.clear();
      activeRun = null;
      continue;
    }

    const runM = /^=== RUN\s+(\S+)/.exec(trimmed);
    if (runM) {
      activeRun = runM[1];
      runBuffers.set(activeRun, []);
      continue;
    }
    const contM = /^=== CONT\s+(\S+)/.exec(trimmed);
    if (contM) {
      // Parallel tests resume after PAUSE; keep buffering log lines under their own name.
      activeRun = contM[1];
      if (!runBuffers.has(activeRun)) runBuffers.set(activeRun, []);
      continue;
    }
    if (/^=== (?:PAUSE|NAME)\s+/.test(trimmed)) {
      activeRun = null;
      continue;
    }
    const passM = /^--- PASS:\s+(\S+)/.exec(trimmed);
    if (passM) {
      // Subtests share their top-level test's pass line; count only top-level tests.
      if (!passM[1].includes('/')) passed += 1;
      activeRun = null;
      continue;
    }
    if (/^--- SKIP:\s+(\S+)/.test(trimmed)) {
      activeRun = null;
      continue;
    }

    const failDashM = /^--- FAIL:\s+(\S+)(?:\s+\([^)]+\))?$/.exec(trimmed);
    const failEqM = !failDashM ? /^=== FAIL:\s+(?:\S+\s+)?(\S+)(?:\s+\([^)]+\))?$/.exec(trimmed) : null;
    if (failDashM || failEqM) {
      const rawName = (failDashM ?? failEqM)[1].trim();
      activeRun = null;
      if (seen.has(rawName)) continue;
      seen.add(rawName);
      const collected = [...(runBuffers.get(rawName) ?? [])];
      let j = i + 1;
      while (j < lines.length) {
        const nextLine = lines[j];
        const nextTrimmed = nextLine.trim();
        // Indented log lines may start with words like FAIL/PASS; only test markers end a block.
        if (nextTrimmed === '' || isGoMarker(nextTrimmed)) break;
        if (!/^\s/.test(nextLine)) break;
        collected.push(nextLine);
        j += 1;
      }
      i = j - 1;
      const detail = extractDetail(collected);
      failingTests.push({
        name: clip(rawName, scrubFn),
        rawName,
        file: detail.file,
        line: detail.line,
        message: detail.message,
      });
      continue;
    }

    // Compiler errors: `path/to/file.go:410:61: cannot use ...` (never indented test logs).
    const compileM = /^([^\s:]+\.go):(\d+):(\d+):\s*(.+)$/.exec(rawLine);
    if (compileM) {
      const file = compileM[1].replace(/\\/g, '/');
      const lineNum = Number(compileM[2]);
      const col = Number(compileM[3]);
      const rawName = `${file}:${lineNum}:${col}`;
      if (!seen.has(rawName)) {
        seen.add(rawName);
        failingTests.push({
          name: clip(rawName, scrubFn),
          rawName,
          file: clip(file, scrubFn),
          line: lineNum,
          message: clip(compileM[4].trim(), scrubFn),
          suiteLevel: true,
        });
      }
      continue;
    }

    if (activeRun && trimmed !== '' && !isGoBoundary(trimmed)) {
      const buf = runBuffers.get(activeRun);
      if (buf && buf.length < 200) buf.push(rawLine);
    }
  }

  // A failing subtest also emits a parent --- FAIL line; keep the finer-grained subtest entries
  // and drop the parent regardless of which line was emitted first (single post-pass, O(n)).
  const failedRoots = new Set();
  for (const t of failingTests) {
    if (t.rawName.includes('/')) failedRoots.add(t.rawName.split('/')[0]);
  }
  const dedupedFailingTests = failingTests.filter((t) => t.rawName.includes('/') || !failedRoots.has(t.rawName));

  const finalPassed = passed > 0 ? passed : null;
  const failed = dedupedFailingTests.length;
  const total = finalPassed !== null ? finalPassed + failed : null;
  return {
    counts: { passed: finalPassed, failed, total },
    failingTests: dedupedFailingTests,
  };
}

function readSafeTextFile(filePath) {
  const flags = constants.O_RDONLY
    | (typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0)
    | (typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0);
  let fd;
  try {
    if (typeof constants.O_NOFOLLOW !== 'number') {
      const st = lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile()) return null;
    }
    fd = openSync(filePath, flags);
    if (!fstatSync(fd).isFile()) return null;
    const buf = Buffer.alloc(JUNIT_MAX_BYTES + 1);
    let total = 0;
    let n = 0;
    while (total < buf.length && (n = readSync(fd, buf, total, buf.length - total, null)) > 0) total += n;
    if (total > JUNIT_MAX_BYTES) return null;
    return buf.subarray(0, total).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeXmlEntities(value) {
  return String(value).replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, body) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return Object.prototype.hasOwnProperty.call(XML_ENTITIES, body) ? XML_ENTITIES[body] : match;
  });
}

function extractXmlAttr(attrs, name) {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs);
  return m ? decodeXmlEntities(m[1]) : null;
}

function parsePytestJunitXml(xml, scrubFn) {
  const failingTests = [];
  let total = 0;
  let failed = 0;
  let skipped = 0;
  const suiteM = /<testsuite\b([^>]*)>/.exec(xml);
  if (suiteM) {
    total = Number(extractXmlAttr(suiteM[1], 'tests') ?? 0);
    failed = Number(extractXmlAttr(suiteM[1], 'failures') ?? 0) + Number(extractXmlAttr(suiteM[1], 'errors') ?? 0);
    skipped = Number(extractXmlAttr(suiteM[1], 'skipped') ?? 0);
  }
  const caseRe = /<testcase\b([^>]*?)(?:\s*\/>|>([\s\S]*?)<\/testcase>)/g;
  let m;
  while ((m = caseRe.exec(xml)) !== null) {
    const attrs = m[1];
    const body = m[2] ?? '';
    const failM = /<(?:failure|error)\b([^>]*)>([\s\S]*?)<\/(?:failure|error)>/.exec(body);
    if (!failM) continue;
    const name = extractXmlAttr(attrs, 'name') ?? 'unknown';
    const classname = extractXmlAttr(attrs, 'classname');
    const file = extractXmlAttr(attrs, 'file');
    const lineRaw = extractXmlAttr(attrs, 'line');
    const rawName = classname ? `${classname}::${name}` : name;
    const message = extractXmlAttr(failM[1], 'message') ?? failM[2].trim();
    failingTests.push({
      name: clip(rawName, scrubFn),
      rawName: name,
      file: file ? clip(file, scrubFn) : null,
      line: lineRaw ? Number(lineRaw) : null,
      message: message ? clip(message, scrubFn) : null,
    });
  }
  const finalFailed = failed || failingTests.length;
  const passed = total > 0 ? Math.max(0, total - finalFailed - skipped) : null;
  return {
    counts: { passed, failed: finalFailed, total: total || null },
    failingTests,
  };
}

function parsePytest(command, stdout, stderr, cwd, scrubFn) {
  let junitArg = null;
  for (let i = 0; i < command.length; i += 1) {
    const arg = String(command[i]);
    if (arg.startsWith('--junitxml=')) {
      junitArg = arg.slice('--junitxml='.length);
      break;
    }
    if (arg === '--junitxml' && i + 1 < command.length) {
      junitArg = String(command[i + 1]);
      break;
    }
  }
  if (junitArg) {
    const xml = readSafeTextFile(resolve(cwd, junitArg));
    if (xml) return parsePytestJunitXml(xml, scrubFn);
  }
  const text = `${String(stdout ?? '')}\n${String(stderr ?? '')}`.replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const failingTests = [];
  for (const line of lines) {
    const m = /^FAILED\s+(\S+?)(?:::(\S+))?(?:\s+-\s+(.*))?$/.exec(line.trim());
    if (!m) continue;
    const file = m[1];
    const testName = m[2] ?? m[1];
    const msg = m[3] ?? null;
    failingTests.push({
      name: clip(m[2] ? `${file}::${m[2]}` : file, scrubFn),
      rawName: testName,
      file: clip(file, scrubFn),
      line: null,
      message: msg ? clip(msg, scrubFn) : null,
    });
  }
  const passedM = /(\d+)\s+passed\b/i.exec(text);
  const failedM = /(\d+)\s+failed\b/i.exec(text);
  const skippedM = /(\d+)\s+skipped\b/i.exec(text);
  const passed = passedM ? Number(passedM[1]) : null;
  const failed = failedM ? Number(failedM[1]) : failingTests.length;
  const skipped = skippedM ? Number(skippedM[1]) : 0;
  const total = passed !== null || failedM || skippedM ? (passed ?? 0) + failed + skipped : null;
  return { counts: { passed, failed, total }, failingTests };
}

function parseCargoTest(stdout, stderr, scrubFn) {
  const text = `${String(stdout ?? '')}\n${String(stderr ?? '')}`.replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const failedNames = [];
  const locations = new Map();

  for (const line of lines) {
    const m = /^test\s+(\S+)\s+\.\.\.\s+FAILED\s*$/.exec(line.trim());
    if (m) failedNames.push(m[1]);
    const p = /^thread '([^']+)'(?:\s+\(\d+\))?\s+panicked at (.*?):(\d+)(?::\d+)?:?\s*(.*)$/.exec(line.trim());
    if (p) {
      locations.set(p[1], { file: p[2], line: Number(p[3]), message: p[4] || null });
    }
  }
  const failingTests = failedNames.map((name) => {
    const loc = locations.get(name);
    return {
      name: clip(name, scrubFn),
      rawName: name,
      file: loc?.file ? clip(loc.file, scrubFn) : null,
      line: loc?.line ?? null,
      message: loc?.message ? clip(loc.message, scrubFn) : null,
    };
  });
  let passedSum = null;
  let failedSum = null;
  const summaryRe = /test result:\s+\w+\.\s+(\d+)\s+passed;\s+(\d+)\s+failed/g;
  let summaryM;
  while ((summaryM = summaryRe.exec(text)) !== null) {
    passedSum = (passedSum ?? 0) + Number(summaryM[1]);
    failedSum = (failedSum ?? 0) + Number(summaryM[2]);
  }
  const passed = passedSum;
  const failed = failedSum ?? failingTests.length;
  return {
    counts: { passed, failed, total: passed !== null ? passed + failed : null },
    failingTests,
  };
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]/g;
function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_RE, '');
}

const JSON_REPORT_MAX_CHARS = 4 * 1024 * 1024;

function tryParseJsonReport(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed || trimmed.length > JSON_REPORT_MAX_CHARS) return null;
  // Fast path: whole stdout is a single JSON document.
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* fall through to line scan */ }
  }
  // Mixed logs + JSON report: scan lines from the end for a standalone JSON object
  // so leading log lines containing `{` do not corrupt the slice.
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* continue */ }
  }
  return null;
}

function parseJestOrVitestJson(report, scrubFn) {
  if (!Array.isArray(report.testResults)) return null;
  if (typeof report.numPassedTests !== 'number' && typeof report.numFailedTests !== 'number') return null;
  const failingTests = [];
  for (const suite of report.testResults) {
    if (!suite || typeof suite !== 'object') continue;
    const file = typeof suite.name === 'string' ? suite.name.replace(/\\/g, '/') : null;
    const assertions = Array.isArray(suite.assertionResults) ? suite.assertionResults : [];
    for (const a of assertions) {
      if (!a || a.status !== 'failed') continue;
      const rawName = String(a.fullName || a.title || file || 'unknown').trim();
      const firstMsg = Array.isArray(a.failureMessages) && a.failureMessages.length > 0
        ? String(a.failureMessages[0]).split('\n')[0].trim()
        : null;
      const line = typeof a.location?.line === 'number' ? a.location.line : null;
      failingTests.push({
        name: clip(rawName, scrubFn),
        rawName,
        file: file ? clip(file, scrubFn) : null,
        line,
        message: firstMsg ? clip(firstMsg, scrubFn) : null,
        fromJson: true,
      });
    }
    // Suite-level crash with no assertionResults (e.g. syntax/import error)
    if (suite.status === 'failed' && assertions.length === 0 && file) {
      const msg = typeof suite.message === 'string' ? suite.message.split('\n')[0].trim() : null;
      // A suite that crashed before running any test (import/syntax error) has only a file name,
      // not a test title: a `-t <pattern>` rerun can never match it.
      failingTests.push({
        name: clip(file, scrubFn),
        rawName: file,
        file: clip(file, scrubFn),
        line: null,
        message: msg ? clip(msg, scrubFn) : null,
        suiteLevel: true,
      });
    }
  }
  const passed = typeof report.numPassedTests === 'number' ? report.numPassedTests : null;
  const failed = typeof report.numFailedTests === 'number'
    ? Math.max(report.numFailedTests, failingTests.length)
    : failingTests.length;
  const total = typeof report.numTotalTests === 'number'
    ? Math.max(report.numTotalTests, (passed ?? 0) + failed)
    : (passed !== null ? passed + failed : null);
  return { counts: { passed, failed, total }, failingTests };
}

function parseVitest(stdout, stderr, scrubFn) {
  const report = tryParseJsonReport(stdout);
  if (report) {
    const parsed = parseJestOrVitestJson(report, scrubFn);
    if (parsed) return parsed;
  }
  const text = stripAnsi(`${String(stdout ?? '')}\n${String(stderr ?? '')}`).replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const failingTests = [];
  // Two Vitest output shapes describe the same failure (inline `× suite > name` before the
  // detailed `FAIL file > suite > name`). Index by name so the detail enriches the inline entry
  // instead of adding a duplicate that eats the bounded failure list.
  const seen = new Set();
  const byName = new Map();

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    // Vitest summary: "FAIL  src/a.test.ts > suite > test name"
    const failM = /^FAIL\s+(\S+\.[cm]?[jt]sx?)\s*>\s*(.+)$/.exec(trimmed);
    if (failM) {
      const file = failM[1].replace(/\\/g, '/');
      const rawName = failM[2].trim();
      const key = `${file}::${rawName}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const nextLine = lines[i + 1]?.trim() ?? '';
      const msg = nextLine && !nextLine.startsWith('FAIL') && !nextLine.startsWith('❯') ? nextLine : null;
      const existing = byName.get(rawName);
      if (existing) {
        if (!existing.file) {
          existing.file = clip(file, scrubFn);
          if (msg && !existing.message) existing.message = clip(msg, scrubFn);
        }
        continue;
      }
      const entry = {
        name: clip(rawName, scrubFn),
        rawName,
        file: clip(file, scrubFn),
        line: null,
        message: msg ? clip(msg, scrubFn) : null,
      };
      byName.set(rawName, entry);
      failingTests.push(entry);
      continue;
    }
    // Vitest inline failure: "× suite > test name 12ms"
    const crossM = /^[×✗✕]\s+(.+?)(?:\s+\d+\s*ms)?$/.exec(trimmed);
    if (crossM) {
      const rawName = crossM[1].trim();
      if (byName.has(rawName)) continue;
      const entry = {
        name: clip(rawName, scrubFn),
        rawName,
        file: null,
        line: null,
        message: null,
      };
      byName.set(rawName, entry);
      failingTests.push(entry);
    }
  }

  let passed = null;
  let failed = null;
  let total = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trim();
    if (!/^Tests\s+/i.test(trimmed)) continue;
    const fM = /(\d+)\s+failed\b/i.exec(trimmed);
    const pM = /(\d+)\s+passed\b/i.exec(trimmed);
    const tM = /\((\d+)\)\s*$/.exec(trimmed);
    if (fM || pM || tM) {
      failed = fM ? Number(fM[1]) : 0;
      passed = pM ? Number(pM[1]) : 0;
      total = tM ? Number(tM[1]) : passed + failed;
      break;
    }
  }
  return {
    counts: { passed, failed: failed ?? failingTests.length, total },
    failingTests,
  };
}

function parseJest(stdout, stderr, scrubFn) {
  const report = tryParseJsonReport(stdout);
  if (report) {
    const parsed = parseJestOrVitestJson(report, scrubFn);
    if (parsed) return parsed;
  }
  const text = stripAnsi(`${String(stdout ?? '')}\n${String(stderr ?? '')}`).replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const failingTests = [];
  const seen = new Set();
  let currentFile = null;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    const fileM = /^FAIL\s+(\S+)$/.exec(trimmed);
    if (fileM) {
      currentFile = fileM[1].replace(/\\/g, '/');
      continue;
    }
    const bulletM = /^●\s+(.+)$/.exec(trimmed);
    if (bulletM) {
      const rawName = bulletM[1].replace(/\s+›\s+/g, ' ').trim();
      const key = `${currentFile ?? ''}::${rawName}`;
      if (seen.has(key)) continue;
      seen.add(key);
      let msg = null;
      for (let j = i + 1; j < Math.min(i + 6, lines.length); j += 1) {
        const cand = lines[j].trim();
        if (cand && !cand.startsWith('●')) {
          msg = cand;
          break;
        }
      }
      failingTests.push({
        name: clip(rawName, scrubFn),
        rawName,
        file: currentFile ? clip(currentFile, scrubFn) : null,
        line: null,
        message: msg ? clip(msg, scrubFn) : null,
      });
    }
  }

  let passed = null;
  let failed = null;
  let total = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trim();
    if (!/^Tests:\s+/i.test(trimmed)) continue;
    const fM = /(\d+)\s+failed\b/i.exec(trimmed);
    const pM = /(\d+)\s+passed\b/i.exec(trimmed);
    const tM = /(\d+)\s+total\b/i.exec(trimmed);
    if (fM || pM || tM) {
      failed = fM ? Number(fM[1]) : 0;
      passed = pM ? Number(pM[1]) : 0;
      total = tM ? Number(tM[1]) : passed + failed;
      break;
    }
  }
  return {
    counts: { passed, failed: failed ?? failingTests.length, total },
    failingTests,
  };
}

function collectPlaywrightSuites(suites, failingTests, seen, counts, scrubFn) {
  for (const suite of suites) {
    if (!suite || typeof suite !== 'object') continue;
    if (Array.isArray(suite.specs)) {
      for (const spec of suite.specs) {
        if (!spec || typeof spec !== 'object') continue;
        const file = typeof spec.file === 'string' ? spec.file.replace(/\\/g, '/') : null;
        const line = typeof spec.line === 'number' ? spec.line : null;
        const tests = Array.isArray(spec.tests) ? spec.tests : [];
        for (const t of tests) {
          const results = Array.isArray(t.results) ? t.results : [];
          const last = results[results.length - 1];
          // `t.status` is the test outcome (`expected` / `unexpected` / `flaky` / `skipped`);
          // `last.status` is only the last attempt, so an expected failure (last=failed) and an
          // unexpectedly passing test (t.status=unexpected, last=passed) would both be misread.
          const status = typeof t.status === 'string' ? t.status : last?.status;
          if (status === 'passed' || status === 'expected' || status === 'flaky') {
            counts.passed += 1;
          } else if (status === 'failed' || status === 'timedOut' || status === 'interrupted' || status === 'unexpected') {
            counts.failed += 1;
            const rawName = String(spec.title || file || 'unknown').trim();
            const key = `${file ?? ''}:${line ?? ''}:${rawName}`;
            if (!seen.has(key)) {
              seen.add(key);
              const msg = last?.error?.message ? String(last.error.message).split('\n')[0].trim() : null;
              failingTests.push({
                name: clip(rawName, scrubFn),
                rawName,
                file: file ? clip(file, scrubFn) : null,
                line,
                message: msg ? clip(msg, scrubFn) : null,
              });
            }
          } else if (status === 'skipped') {
            counts.skipped += 1;
          }
        }
      }
    }
    if (Array.isArray(suite.suites)) {
      collectPlaywrightSuites(suite.suites, failingTests, seen, counts, scrubFn);
    }
  }
}

function isPlaywrightJsonReport(report) {
  if (!report || !Array.isArray(report.suites)) return false;
  if (report.suites.length === 0) return typeof report.stats === 'object' || typeof report.config === 'object';
  return report.suites.some((s) => s && typeof s === 'object' && (Array.isArray(s.specs) || Array.isArray(s.suites)));
}

function parsePlaywright(stdout, stderr, scrubFn) {
  const report = tryParseJsonReport(stdout);
  if (isPlaywrightJsonReport(report)) {
    const failingTests = [];
    const seen = new Set();
    const counts = { passed: 0, failed: 0, skipped: 0 };
    collectPlaywrightSuites(report.suites, failingTests, seen, counts, scrubFn);
    return {
      counts: {
        passed: counts.passed,
        failed: counts.failed,
        total: counts.passed + counts.failed + counts.skipped,
      },
      failingTests,
    };
  }
  const text = stripAnsi(`${String(stdout ?? '')}\n${String(stderr ?? '')}`).replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const failingTests = [];
  const seen = new Set();

  for (const line of lines) {
    const trimmed = line.trim();
    // "1) [chromium] › tests/a.spec.ts:12:5 › suite › test name"
    // "✘  1 [chromium] › tests/a.spec.ts:12:5 › suite › test name (1.2s)"
    const m = /^(?:\d+\)|[✘✗×]\s+\d+)\s+(?:\[[^\]]+\]\s+)?›\s+([^:›]+):(\d+)(?::\d+)?\s+›\s+(.+?)(?:\s+\([^)]+\))?$/.exec(trimmed);
    if (!m) continue;
    const file = m[1].trim().replace(/\\/g, '/');
    const lineNum = Number(m[2]);
    const rawName = m[3].trim();
    const key = `${file}:${lineNum}:${rawName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    failingTests.push({
      name: clip(rawName, scrubFn),
      rawName,
      file: clip(file, scrubFn),
      line: lineNum,
      message: null,
    });
  }

  const failedM = /(\d+)\s+failed\b/i.exec(text);
  const passedM = /(\d+)\s+passed\b/i.exec(text);
  const skippedM = /(\d+)\s+skipped\b/i.exec(text);
  const passed = passedM ? Number(passedM[1]) : null;
  const failed = failedM ? Number(failedM[1]) : failingTests.length;
  const skipped = skippedM ? Number(skippedM[1]) : 0;
  const total = passed !== null || failedM || skippedM ? (passed ?? 0) + failed + skipped : null;
  return { counts: { passed, failed, total }, failingTests };
}

function parseBunTest(stdout, stderr, scrubFn) {
  const text = stripAnsi(`${String(stdout ?? '')}\n${String(stderr ?? '')}`).replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const failingTests = [];

  for (const line of lines) {
    const trimmed = line.trim();
    // Bun prints: "(fail) suite > test name [1.23ms]" or "✗ suite > test name [1.23ms]"
    const m = /^(?:\(fail\)|[✗×])\s+(.+?)(?:\s+\[\d+(?:\.\d+)?m?s\])?$/.exec(trimmed);
    if (!m) continue;
    const rawName = m[1].trim();
    failingTests.push({
      name: clip(rawName, scrubFn),
      rawName,
      file: null,
      line: null,
      message: null,
    });
  }

  let passed = null;
  let failed = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trim();
    const pM = /^(\d+)\s+pass\b/i.exec(trimmed);
    if (pM && passed === null) passed = Number(pM[1]);
    const fM = /^(\d+)\s+fail\b/i.exec(trimmed);
    if (fM && failed === null) failed = Number(fM[1]);
  }
  const finalFailed = failed ?? failingTests.length;
  const total = passed !== null ? passed + finalFailed : null;
  return { counts: { passed, failed: finalFailed, total }, failingTests };
}

export function parseRunnerOutput(runner, command, stdout, stderr, { cwd = process.cwd(), scrubFn = (t) => String(t ?? '') } = {}) {
  if (runner === 'node-test') return parseNodeTest(stdout, stderr, scrubFn, cwd);
  if (runner === 'go-test-json') return parseGoTestJson(stdout, stderr, scrubFn);
  if (runner === 'go-test') return parseGoTest(stdout, stderr, scrubFn);
  if (runner === 'pytest') return parsePytest(command, stdout, stderr, cwd, scrubFn);
  if (runner === 'cargo-test') return parseCargoTest(stdout, stderr, scrubFn);
  if (runner === 'vitest') return parseVitest(stdout, stderr, scrubFn);
  if (runner === 'jest') return parseJest(stdout, stderr, scrubFn);
  if (runner === 'playwright') return parsePlaywright(stdout, stderr, scrubFn);
  if (runner === 'bun-test') return parseBunTest(stdout, stderr, scrubFn);
  return null;
}

function insertAfterTestFlag(command, flag) {
  const idx = command.findIndex((a) => String(a) === '--test');
  return idx >= 0 ? [...command.slice(0, idx + 1), flag, ...command.slice(idx + 1)] : [...command, flag];
}

export function ensureNodeTapReporter(command) {
  if (!Array.isArray(command)) return command;
  if (command.some((a) => String(a).startsWith('--test-reporter'))) return command;
  return insertAfterTestFlag(command, '--test-reporter=tap');
}

export function buildRerunCommand(runner, command, failingTests) {
  const entries = Array.isArray(failingTests) ? failingTests : [];
  if (entries.some((entry) => entry && typeof entry === 'object' && entry.identityChanged)) {
    return { command, filtered: false, fallbackFullCommand: true };
  }
  // A suite that crashed on import/syntax has only a file name, which no `-t` pattern can match.
  if (entries.some((entry) => entry && typeof entry === 'object' && entry.suiteLevel === true)) {
    return { command, filtered: false, fallbackFullCommand: true };
  }
  const nameEntries = entries
    .map((entry) => (typeof entry === 'string'
      ? { name: String(entry).trim(), fromJson: false }
      : { name: String(entry?.rawName ?? entry?.name ?? '').trim(), fromJson: entry?.fromJson === true }))
    .filter((entry) => entry.name);
  const fromJsonNames = new Set(nameEntries.filter((entry) => entry.fromJson).map((entry) => entry.name));
  const names = [...new Set(nameEntries.map((entry) => entry.name))];

  if (!runner || names.length === 0) {
    return { command, filtered: false, fallbackFullCommand: true };
  }

  if (runner === 'node-test') {
    const pattern = `^(?:${names.map(escapeRegex).join('|')})$`;
    const filtered = [];
    for (let i = 0; i < command.length; i += 1) {
      const arg = String(command[i]);
      if (arg.startsWith('--test-name-pattern=')) continue;
      if (arg === '--test-name-pattern') {
        i += 1;
        continue;
      }
      filtered.push(command[i]);
    }
    return { command: insertAfterTestFlag(filtered, `--test-name-pattern=${pattern}`), filtered: true, fallbackFullCommand: false };
  }
  if (runner === 'go-test' || runner === 'go-test-json') {
    let resolvedNames = names;
    if (runner === 'go-test') {
      const extracted = [];
      for (const name of names) {
        const failLine = /^---\s+FAIL:\s+(\S+)/.exec(name);
        if (failLine) extracted.push(failLine[1]);
        else if (/^[A-Za-z_][\w/.-]*$/.test(name)) extracted.push(name);
        else return { command, filtered: false, fallbackFullCommand: true };
      }
      resolvedNames = [...new Set(extracted)];
    }
    const pattern = `^(?:${resolvedNames.map(escapeRegex).join('|')})$`;
    return { command: [...command, '-run', pattern], filtered: true, fallbackFullCommand: false };
  }
  if (runner === 'pytest') {
    if (!names.every((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) {
      return { command, filtered: false, fallbackFullCommand: true };
    }
    const expr = names.join(' or ');
    return { command: [...command, '-k', expr], filtered: true, fallbackFullCommand: false };
  }
  if (runner === 'cargo-test') {
    const hasSep = command.includes('--');
    const tail = ['--exact', ...names];
    return {
      command: hasSep ? [...command, ...tail] : [...command, '--', ...tail],
      filtered: true,
      fallbackFullCommand: false,
    };
  }
  if (runner === 'vitest' || runner === 'jest') {
    // Locate the executor inside the argv: for `npm exec -- jest`, options belong after `jest`,
    // never before npm's own `--` separator (npm would consume the filter as its own option).
    const exeIdx = findRunnerExecutableIndex(command);
    // Keep a leading runner subcommand (`vitest run`) ahead of the injected filter.
    const subcommands = new Set(['run', 'watch', 'test', 'related']);
    let insertAt = exeIdx >= 0 ? exeIdx + 1 : 0;
    if (exeIdx >= 0 && insertAt < command.length && subcommands.has(String(command[insertAt]))) insertAt += 1;
    const headWithSub = command.slice(0, insertAt);
    const tailArgs = command.slice(insertAt);
    const strippedTail = [];
    for (let i = 0; i < tailArgs.length; i += 1) {
      const arg = String(tailArgs[i]);
      if (arg === '-t' || arg === '--testNamePattern') {
        i += 1;
        continue;
      }
      if (arg.startsWith('--testNamePattern=')) continue;
      strippedTail.push(tailArgs[i]);
    }
    // Avoid rigid ^...$ anchors: Vitest/Jest -t matches against the full suite+test name
    // which may differ in separator formatting (` > ` vs ` `) from text summary lines.
    // Names taken from a JSON report are literal: keep their characters intact.
    // Strip control chars/newlines so raw names cannot inject multiline patterns.
    const normalizedNames = names
      // eslint-disable-next-line no-control-regex
      .map((n) => {
        const clean = n.replace(/[\x00-\x1f\x7f]+/g, ' ');
        return fromJsonNames.has(n) ? clean.replace(/\s+/g, ' ').trim() : clean.replace(/\s*>\s*/g, ' ').trim();
      })
      .filter(Boolean);
    if (normalizedNames.length === 0) {
      return { command, filtered: false, fallbackFullCommand: true };
    }
    const pattern = `(?:${normalizedNames.map(escapeRegex).join('|')})`;
    const nextCmd = [...headWithSub, '-t', pattern, ...strippedTail];
    return {
      command: nextCmd,
      filtered: true,
      fallbackFullCommand: false,
    };
  }
  if (runner === 'playwright') {
    const interactive = new Set(['--headed', '--ui', '--debug']);
    if (command.some((a) => interactive.has(String(a)))) {
      return { command, filtered: false, fallbackFullCommand: true };
    }
    // Playwright's `--last-failed` reads the shared `.last-run.json` of the output directory, which
    // any other Playwright command can overwrite; filter by the recorded failing files instead.
    const files = [...new Set(entries
      .map((entry) => (entry && typeof entry === 'object' ? entry.file : null))
      .filter((f) => typeof f === 'string' && f.trim()))];
    if (files.length === 0) {
      return { command, filtered: false, fallbackFullCommand: true };
    }
    const base = command.filter((a) => String(a) !== '--last-failed');
    return {
      command: [...base, ...files],
      filtered: true,
      fallbackFullCommand: false,
    };
  }
  if (runner === 'bun-test') {
    // bun test does not guarantee semantic equivalence for filtered reruns (shared state / test.serial).
    return { command, filtered: false, fallbackFullCommand: true };
  }
  return { command, filtered: false, fallbackFullCommand: true };
}
