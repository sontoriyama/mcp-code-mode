#!/usr/bin/env node
// Distribution probe: ask each locally installed agent, headlessly, to use the codemode MCP server
// and say whether it worked. Never interactive, never writes to an agent's config: the MCP entry is
// only reported through a --setup dry run, so a probe can never break a working setup.
//
//   node scripts/harness-probe.mjs --list
//   node scripts/harness-probe.mjs --print-cmd pi
//   node scripts/harness-probe.mjs --run pi --bank <dir>
//   node scripts/harness-probe.mjs --run all --timeout 240
//   node scripts/harness-probe.mjs --report [--bank <dir>] [--markdown]
//   node scripts/harness-probe.mjs --install-skill --bank <dir>
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installSkill } from '../src/doctor.mjs';
import { commandResolves, setupMcpEntries } from '../src/setup.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');
// Portable default: an absolute drive path would be created literally (`./C:/...`) on POSIX.
const DEFAULT_BANK = process.env.CODEMODE_HARNESS_BANK || join(homedir(), 'provesharneses');

// A flag that takes a value must fail loudly when the value is missing. `argv[++i]` past the end is
// `undefined`, and every caller down the line treated that as "use the default": `--prompt-file`
// with nothing after it probed once with the standard prompt, without saying so.
function requireValue(argv, index, flag) {
  const value = argv[index];
  if (value === undefined || value.trim() === '' || value.startsWith('-')) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

export function parseArgs(argv) {
  const opts = { mode: 'list', ids: [], bank: DEFAULT_BANK, timeoutMs: 240_000, manifest: null, promptFile: null, markdown: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--list') opts.mode = 'list';
    else if (arg === '--report') opts.mode = 'report';
    else if (arg === '--markdown') opts.markdown = true;
    else if (arg === '--print-cmd') { opts.mode = 'print'; opts.ids.push(...requireValue(argv, ++i, arg).split(',')); }
    else if (arg === '--run') { opts.mode = 'run'; opts.ids.push(...requireValue(argv, ++i, arg).split(',')); }
    else if (arg === '--install-skill') opts.mode = 'install-skill';
    else if (arg === '--bank') opts.bank = requireValue(argv, ++i, arg);
    else if (arg.startsWith('--bank=')) {
      const value = arg.slice('--bank='.length);
      // `--bank=` is as empty as no value at all, and used to write ./runs silently.
      if (value.trim() === '') throw new Error('--bank requires a value');
      opts.bank = value;
    }
    else if (arg === '--timeout') {
      const raw = argv[++i];
      const seconds = Number(raw);
      // NaN silently disables spawnSync's timeout, which turns a typo into a hung probe; a missing
      // value must not fall back to the default either.
      if (raw === undefined || raw.trim() === '' || !Number.isFinite(seconds) || seconds <= 0) {
        throw new Error(`--timeout requires a positive number of seconds (got ${raw ?? 'nothing'})`);
      }
      opts.timeoutMs = seconds * 1000;
    }
    else if (arg === '--manifest') opts.manifest = requireValue(argv, ++i, arg);
    else if (arg === '--prompt-file') opts.promptFile = requireValue(argv, ++i, arg);
    else if (arg === '--help' || arg === '-h') opts.mode = 'help';
    else throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

function loadManifest(manifestPath) {
  const file = manifestPath ? resolve(manifestPath) : join(REPO, 'bench', 'harnesses.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  return { file, ...manifest };
}

function select(manifest, ids) {
  const all = manifest.harnesses;
  if (ids.length === 0 || ids.includes('all')) return all;
  const unknown = ids.filter((id) => !all.some((h) => h.id === id));
  if (unknown.length > 0) {
    throw new Error(`unknown harness: ${unknown.join(', ')} (known: ${all.map((h) => h.id).join(', ')})`);
  }
  return all.filter((h) => ids.includes(h.id));
}

function loadPrompt(manifest, promptFile) {
  const file = promptFile ? resolve(promptFile) : join(dirname(manifest.file), manifest.promptFile);
  return { file, text: readFileSync(file, 'utf8').trim() };
}

// cmd.exe has no reliable way to pass a multi-line quoted argument, so on Windows the prompt is
// flattened to one line and recorded as such; POSIX hosts get it verbatim.
export function probeArgv(harness, prompt, { flatten }) {
  const text = flatten ? prompt.replace(/\s+/g, ' ').trim() : prompt;
  // A function replacement: with a string one, `$$` and `$&` in the prompt are interpreted by
  // String.replace and silently rewritten before the child ever sees them.
  return harness.headless.map((part) => part.replace('{prompt}', () => text));
}

// One shape for both --print-cmd and the run record: the command as it is actually invoked,
// executable first. Recording only the arguments left the record ambiguous about what ran.
function fullArgv(harness, prompt, { flatten }) {
  return [harness.bin, ...probeArgv(harness, prompt, { flatten })];
}

// Some agents have no headless prompt mode, but their own MCP client can still be asked what it
// loaded. That answer is the fact a distribution probe is after: the client read the entry and
// spawned the server. The verdict needs the expected word in the output, not just exit 0 — a
// command that prints nothing and exits 0 would otherwise be recorded as proof — and the expectation
// has to name the server, because the same output also lists every other server the user has.
export function isConnectProbe(harness) {
  const headless = Array.isArray(harness.headless) ? harness.headless : [];
  return headless.length === 0;
}

// An agent colourises the status word, so the raw bytes carry escape codes between the server name
// and the state; matching the text people see means stripping them first.
const ANSI = /\u001b\[[0-9;]*m/g;

export function connectVerdict(harness, { status, stdout, stderr }) {
  const expect = harness.connectExpect;
  if (typeof expect !== 'string' || expect.length === 0) return false;
  const text = `${stdout ?? ''}${stderr ?? ''}`.replace(ANSI, '');
  return status === 0 && text.includes(expect);
}

// The bundled distribution prompt ends with an explicit `DISPONIBLE: si|no` verdict, so a clean
// exit 0 is not enough: an agent that says `DISPONIBLE: no` still exits 0 when `run_code` is
// missing. Custom prompts without that line have no recognizable task outcome and are marked
// inconclusive rather than silently promoted to pass.
export function promptVerdict(record) {
  if (record.exitCode !== 0 || record.timedOut || record.error) return 'negative';
  const text = `${record.stdout ?? ''}${record.stderr ?? ''}`.replace(ANSI, '');
  const match = text.match(/DISPONIBLE\s*:\s*(si|no)\b/i);
  if (!match) return 'inconclusive';
  return match[1].toLowerCase() === 'si' ? 'pass' : 'negative';
}

// cmd.exe treats | < > & as operators, so every argument is quoted and an embedded double quote
// becomes an apostrophe: the probe prompt has no code in it, only prose.
//
// Percent signs are deliberately left alone. Measured on Windows: `cmd /c echo 100%% ok` prints
// `100%%`, while `100% ok` prints `100%` — the `%%` escape only works inside .bat/.cmd files, so
// doubling every percent corrupted the arguments this probe sends. A lone percent is literal.
export function quoteForCmd(text) {
  return `"${String(text).replace(/"/g, "'")}"`;
}

// `%NAME%` is expanded by cmd.exe before the child sees it, even inside double quotes, and no
// quoting or caret keeps it literal there. Refusing it is the only honest option: the alternative
// is a probe that runs something different from what its record says it ran.
const ENV_REFERENCE = /%[A-Za-z_][A-Za-z0-9_]*%/;

export function buildCmdLine(bin, args) {
  for (const arg of [bin, ...args]) {
    if (ENV_REFERENCE.test(arg)) {
      throw new Error(`cannot pass "${arg}" through cmd.exe: %NAME% is expanded by cmd.exe even inside double quotes, so the probe would run something else`);
    }
  }
  return [bin, ...args]
    .map((arg) => (/[\s"&|<>^]/.test(arg) || arg === '' ? quoteForCmd(arg) : arg))
    .join(' ');
}

function invocation(harness, args) {
  if (process.platform !== 'win32') return { file: harness.bin, args, shell: false };
  return { file: buildCmdLine(harness.bin, args), args: [], shell: true };
}

function runProcess(harness, args, { timeout }) {
  const inv = invocation(harness, args);
  return spawnSync(inv.file, inv.args, {
    encoding: 'utf8',
    timeout,
    maxBuffer: 8 * 1024 * 1024,
    shell: inv.shell,
    env: process.env,
  });
}

function version(harness) {
  const out = runProcess(harness, harness.versionArgs, { timeout: 20_000 });
  if (out.error) return { ok: false, message: out.error.message };
  return { ok: out.status === 0, version: String(out.stdout || out.stderr || '').trim().split('\n')[0] };
}

function mcpEntryStatus(harness) {
  const report = setupMcpEntries({ agents: [harness.mcpTarget], dryRun: true });
  const first = report.results[0] ?? {};
  return { target: harness.mcpTarget, status: first.status ?? 'unknown', written: false };
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function writeRecord(bank, runId, harness, record) {
  const dir = join(bank, 'runs', runId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${harness.id}.json`), `${JSON.stringify(record, null, 2)}\n`);
  return join(dir, `${harness.id}.json`);
}

export function buildHarnessReport(manifest, bank) {
  const runsDir = join(bank, 'runs');
  const latestByHarness = new Map();
  if (existsSync(runsDir)) {
    let runIds = [];
    try {
      runIds = readdirSync(runsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
        .reverse();
    } catch {
      runIds = [];
    }
    for (const harness of manifest.harnesses ?? []) {
      for (const runId of runIds) {
        const file = join(runsDir, runId, `${harness.id}.json`);
        if (!existsSync(file)) continue;
        try {
          const rec = JSON.parse(readFileSync(file, 'utf8'));
          if (rec && rec.skipped) continue;
          latestByHarness.set(harness.id, rec);
          break;
        } catch {
          // Ignore malformed record and continue scanning older runs.
        }
      }
    }
  }

  const rows = (manifest.harnesses ?? []).map((h) => {
    const rec = latestByHarness.get(h.id);
    if (!rec) {
      return {
        id: h.id,
        label: h.label ?? h.id,
        status: 'Unmeasured',
        probe: isConnectProbe(h) ? 'connection' : 'prompt',
        runId: null,
        finishedAt: null,
        version: null,
      };
    }
    // Prefer the probe type and expectation the record was produced with: editing the manifest
    // afterwards must not reclassify an old run's output. The manifest is a fallback for older
    // records that predate those fields.
    const probe = rec.probe === 'connection' || rec.probe === 'prompt'
      ? rec.probe
      : (isConnectProbe(h) ? 'connection' : 'prompt');
    const connect = probe === 'connection';
    const savedExpect = typeof rec.connectExpect === 'string' && rec.connectExpect.length > 0
      ? rec.connectExpect
      : null;
    const outcome = connect
      ? (connectVerdict(
        { ...h, connectExpect: savedExpect ?? h.connectExpect },
        { status: rec.exitCode, stdout: rec.stdout, stderr: rec.stderr },
      ) ? 'pass' : 'negative')
      : promptVerdict(rec);
    return {
      id: h.id,
      label: h.label ?? h.id,
      status: outcome === 'pass'
        ? 'Probed (pass)'
        : (outcome === 'negative' ? 'Probed (negative)' : 'Probed (inconclusive)'),
      probe,
      runId: rec.runId ?? null,
      finishedAt: rec.finishedAt ?? null,
      version: rec.version?.version ?? null,
    };
  });

  return {
    bank,
    generatedAt: new Date().toISOString(),
    rows,
  };
}

export function formatHarnessReportMarkdown(report) {
  const lines = [
    '| Harness | Status | Probe | Version | Run |',
    '| :--- | :--- | :--- | :--- | :--- |',
  ];
  for (const row of report.rows ?? []) {
    lines.push(
      `| ${row.label} (\`${row.id}\`) | ${row.status} | ${row.probe} | ${row.version ?? '—'} | ${row.runId ?? '—'} |`,
    );
  }
  lines.push('');
  lines.push(`*Bank: \`${report.bank}\` — rows without a non-skipped run record are explicitly labeled \`Unmeasured\`.*`);
  return lines.join('\n');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.mode === 'help') {
    console.log('usage: harness-probe.mjs [--list] [--report [--markdown]] [--print-cmd <ids|all>] [--run <ids|all>] [--install-skill] [--bank <dir>] [--timeout <s>] [--manifest <file>] [--prompt-file <file>]');
    return 0;
  }
  const manifest = loadManifest(opts.manifest);

  if (opts.mode === 'report') {
    const report = buildHarnessReport(manifest, opts.bank);
    console.log(opts.markdown ? formatHarnessReportMarkdown(report) : JSON.stringify(report, null, 2));
    return 0;
  }

  if (opts.mode === 'install-skill') {
    const results = select(manifest, opts.ids).filter((h) => h.skillTarget).map((h) => ({
      harness: h.id,
      ...installSkill({ target: h.skillTarget }),
    }));
    console.log(JSON.stringify({ bank: opts.bank, results }, null, 2));
    return results.every((r) => r.ok) ? 0 : 1;
  }

  const prompt = loadPrompt(manifest, opts.promptFile);
  const flatten = process.platform === 'win32';
  const harnesses = select(manifest, opts.ids);

  if (opts.mode === 'list') {
    console.log(JSON.stringify({
      manifest: manifest.file,
      prompt: prompt.file,
      bank: opts.bank,
      harnesses: harnesses.map((h) => {
        // Resolving the command spawns a shell probe on Windows: once is enough.
        const installed = commandResolves(h.bin);
        return {
          id: h.id,
          label: h.label,
          installed,
          version: installed ? version(h) : null,
          mcpEntry: mcpEntryStatus(h),
          skillTarget: h.skillTarget ?? null,
        };
      }),
    }, null, 2));
    return 0;
  }

  if (opts.mode === 'print') {
    console.log(JSON.stringify(harnesses.map((h) => (isConnectProbe(h) && Array.isArray(h.connectArgs)
      ? { id: h.id, argv: [h.bin, ...h.connectArgs], promptMode: 'none (connection probe)' }
      : { id: h.id, argv: fullArgv(h, prompt.text, { flatten }), promptMode: flatten ? 'single-line' : 'verbatim' })), null, 2));
    return 0;
  }

  const runId = stamp();
  const summary = [];
  for (const harness of harnesses) {
    const installed = commandResolves(harness.bin);
    const entry = mcpEntryStatus(harness);
    const base = { harness: harness.id, label: harness.label, installed, mcpEntry: entry, runId };
    if (!installed) {
      const record = { ...base, skipped: true, reason: `"${harness.bin}" is not on PATH` };
      summary.push(record);
      writeRecord(opts.bank, runId, harness, record);
      continue;
    }
    const connect = isConnectProbe(harness);
    if (connect && (!Array.isArray(harness.connectArgs) || harness.connectArgs.length === 0)) {
      const record = { ...base, skipped: true, reason: 'the manifest row declares neither `headless` nor `connectArgs`' };
      summary.push(record);
      writeRecord(opts.bank, runId, harness, record);
      continue;
    }
    const argv = connect ? [...harness.connectArgs] : probeArgv(harness, prompt.text, { flatten });
    const startedAt = new Date().toISOString();
    const startedMs = Date.now();
    const out = runProcess(harness, argv, { timeout: opts.timeoutMs });
    // The timestamps are taken before anything else spawns: `version()` starts a second process
    // (up to 20 s if `--version` hangs), and reading the clock afterwards charged that to the probe.
    const finishedAt = new Date().toISOString();
    const durationMs = Date.now() - startedMs;
    const record = {
      ...base,
      probe: connect ? 'connection' : 'prompt',
      version: version(harness),
      argv: connect ? [harness.bin, ...argv] : fullArgv(harness, prompt.text, { flatten }),
      ...(connect ? { connectExpect: harness.connectExpect ?? null } : {}),
      commandLine: invocation(harness, argv).args.length === 0 ? invocation(harness, argv).file : null,
      promptMode: connect ? 'none' : (flatten ? 'single-line' : 'verbatim'),
      startedAt,
      finishedAt,
      durationMs,
      exitCode: out.status,
      timedOut: out.error?.code === 'ETIMEDOUT',
      stdout: String(out.stdout ?? ''),
      stderr: String(out.stderr ?? ''),
      // A process killed by a signal reports exitCode null and no error: the signal is the cause.
      ...(out.signal ? { signal: out.signal } : {}),
      // Recording only code-less errors hid ENOBUFS, EACCES and ENOENT behind exitCode: null.
      ...(out.error ? { error: { message: out.error.message, code: out.error.code ?? null } } : {}),
    };
    writeRecord(opts.bank, runId, harness, record);
    summary.push({ ...record, stdout: undefined, stderr: undefined, ok: connect ? connectVerdict(harness, out) : out.status === 0 });
  }

  const dir = join(opts.bank, 'runs', runId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify({ runId, dir, summary }, null, 2));
  return summary.every((s) => s.skipped || s.ok) ? 0 : 1;
}

// Run only as a command: importing it (its own test does) must not execute a probe.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (e) {
    console.error(`[harness-probe] ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 2;
  }
}
