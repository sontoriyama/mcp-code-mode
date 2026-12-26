// Native test-runner detection, structured failure parsing, and safe --rerun-failed argv builders.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { basename, resolve } from 'node:path';

const JUNIT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_LINE_LEN = 300;

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cmdName(bin) {
  return basename(String(bin ?? '')).toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
}

export function detectTestRunner(command) {
  if (!Array.isArray(command) || command.length === 0) return null;
  const bin = cmdName(command[0]);
  const args = command.slice(1).map(String);

  if (bin === 'node' && args.some((a) => a === '--test' || a.startsWith('--test-'))) {
    return 'node-test';
  }
  if (bin === 'go' && args[0] === 'test' && args.includes('-json')) {
    return 'go-test-json';
  }
  if (bin === 'go' && args[0] === 'test') {
    return 'go-test';
  }
  if (bin === 'pytest' || (bin.startsWith('python') && args[0] === '-m' && args[1] === 'pytest')) {
    return 'pytest';
  }
  if (bin === 'cargo' && args[0] === 'test') {
    return 'cargo-test';
  }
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

function parseNodeTest(stdout, stderr, scrubFn) {
  const text = `${String(stdout ?? '')}\n${String(stderr ?? '')}`.replace(/\r\n/g, '\n');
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

export function parseRunnerOutput(runner, command, stdout, stderr, { cwd = process.cwd(), scrubFn = (t) => String(t ?? '') } = {}) {
  if (runner === 'node-test') return parseNodeTest(stdout, stderr, scrubFn);
  if (runner === 'go-test-json') return parseGoTestJson(stdout, stderr, scrubFn);
  if (runner === 'pytest') return parsePytest(command, stdout, stderr, cwd, scrubFn);
  if (runner === 'cargo-test') return parseCargoTest(stdout, stderr, scrubFn);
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
  const names = [...new Set(entries
    .map((entry) => (typeof entry === 'string' ? entry : (entry?.rawName ?? entry?.name ?? '')))
    .map((s) => String(s).trim())
    .filter(Boolean))];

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
  return { command, filtered: false, fallbackFullCommand: true };
}
