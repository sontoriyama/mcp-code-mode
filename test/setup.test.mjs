import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  buildServerEntry,
  commandCandidates,
  commandResolves,
  DEFAULT_RUN_SCRIPT,
  describeMcpEntry,
  detectedTargets,
  resolveDirectNodeEntry,
  scriptWrapperCommand,
  setupMcpEntries,
  SetupUsageError,
  targetPath,
  KNOWN_MCP_TARGETS,
} from '../src/setup.mjs';
import { runDoctor } from '../src/doctor.mjs';
import { parseCliArgs } from '../src/run.mjs';

function makeHome() {
  return mkdtempSync(join(tmpdir(), 'codemode-setup-'));
}

function writeHomeFile(home, parts, content) {
  return writeFileAt(join(home, ...parts), content);
}

// The platform-dependent targets have to be driven through targetPath(): hardcoding an
// `AppData/Roaming` tail here would make the test write one file and assert about another one on
// Linux and macOS, which is how a green suite hides a broken path.
function writeFileAt(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
  return filePath;
}

const command = process.execPath; // absolute and always present, so the command check passes
const tq = (v) => `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const entry = buildServerEntry({ command });

test('setup: adds the entry to an existing Claude config, preserving foreign keys and formatting', () => {
  const home = makeHome();
  try {
    const original = JSON.stringify({
      mcpServers: {
        other: { command: 'other-server', args: ['--x'] },
      },
      projects: { '/repo': { allowedTools: [] } },
      theme: 'dark',
    }, null, 4) + '\n';
    const filePath = writeHomeFile(home, ['.claude.json'], original);

    const out = setupMcpEntries({ command,  agents: ['claude'], homeDir: home });
    assert.equal(out.ok, true);
    assert.equal(out.results.length, 1);
    const result = out.results[0];
    assert.equal(result.status, 'added');
    assert.equal(result.written, true);
    assert.ok(result.backup && existsSync(result.backup), 'a backup must exist before the first write');

    const text = readFileSync(filePath, 'utf8');
    assert.ok(text.includes('\n    "mcpServers"'), 'the file indentation (4 spaces) must be preserved');
    const parsed = JSON.parse(text);
    assert.deepEqual(parsed.mcpServers.codemode, entry);
    assert.deepEqual(parsed.mcpServers.other, { command: 'other-server', args: ['--x'] });
    assert.deepEqual(parsed.projects, { '/repo': { allowedTools: [] } });
    assert.equal(parsed.theme, 'dark');

    const second = setupMcpEntries({ command,  agents: ['claude'], homeDir: home });
    assert.equal(second.results[0].status, 'up-to-date');
    assert.equal(second.results[0].written, false);
    assert.equal(readFileSync(filePath, 'utf8'), text, 'an up-to-date entry must not rewrite the file');
    assert.equal(readdirSync(home).filter((f) => f.includes('.bak-')).length, 1, 'no second backup when nothing changed');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: an existing different entry is a conflict, and --force replaces it without touching other servers', () => {
  const home = makeHome();
  try {
    const original = JSON.stringify({
      mcpServers: { codemode: { command: '/old/path', args: [] }, keep: { url: 'http://x' } },
    }, null, 2) + '\n';
    const filePath = writeHomeFile(home, ['.claude.json'], original);

    const blocked = setupMcpEntries({ command,  agents: ['claude'], homeDir: home });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.results[0].status, 'conflict');
    assert.match(blocked.results[0].fix, /--force/);
    assert.equal(readFileSync(filePath, 'utf8'), original, 'a conflict must leave the file untouched');

    const forced = setupMcpEntries({ command,  agents: ['claude'], homeDir: home, force: true });
    assert.equal(forced.ok, true);
    assert.equal(forced.results[0].status, 'updated');
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.deepEqual(parsed.mcpServers.codemode, entry);
    assert.deepEqual(parsed.mcpServers.keep, { url: 'http://x' });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: --dry-run reports the status and writes nothing', () => {
  const home = makeHome();
  try {
    const original = '{\n  "mcpServers": {}\n}\n';
    const filePath = writeHomeFile(home, ['.claude.json'], original);
    const out = setupMcpEntries({ command,  agents: ['claude'], homeDir: home, dryRun: true });
    assert.equal(out.ok, true);
    assert.equal(out.dryRun, true);
    assert.equal(out.results[0].status, 'added');
    assert.equal(out.results[0].written, false);
    assert.ok(out.results[0].preview.bytesAfter > out.results[0].preview.bytesBefore);
    assert.equal(readFileSync(filePath, 'utf8'), original);
    assert.equal(readdirSync(home).filter((f) => f.includes('.bak-')).length, 0, 'dry-run must not write a backup');

    const created = setupMcpEntries({ command,  agents: ['pi'], homeDir: home, dryRun: true });
    assert.equal(created.results[0].status, 'created');
    assert.equal(existsSync(join(home, '.pi', 'agent', 'mcp.json')), false, 'dry-run must not create files');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: refuses to rewrite a config it cannot parse, and leaves it untouched', () => {
  const home = makeHome();
  try {
    const original = '{ "mcpServers": { "bad": true, } }';
    const filePath = writeHomeFile(home, ['.claude.json'], original);
    const out = setupMcpEntries({ command,  agents: ['claude'], homeDir: home });
    assert.equal(out.ok, false);
    assert.equal(out.results[0].status, 'unparseable');
    assert.equal(readFileSync(filePath, 'utf8'), original);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: CRLF configs keep CRLF', () => {
  const home = makeHome();
  try {
    const filePath = writeHomeFile(home, ['.cursor', 'mcp.json'], '{\r\n  "mcpServers": {}\r\n}\r\n');
    setupMcpEntries({ command,  agents: ['cursor'], homeDir: home });
    const text = readFileSync(filePath, 'utf8');
    assert.ok(text.includes('\r\n'), 'line endings must stay CRLF');
    assert.equal(text.includes('\n') && !text.includes('\r\n'), false);
    assert.deepEqual(JSON.parse(text).mcpServers.codemode, entry);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: TOML configs get an [mcp_servers.codemode] table and keep every other line', () => {
  const home = makeHome();
  try {
    const original = 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other"\n';
    const filePath = writeHomeFile(home, ['.codex', 'config.toml'], original);
    const out = setupMcpEntries({ command,  agents: ['codex'], homeDir: home });
    assert.equal(out.ok, true);
    assert.equal(out.results[0].status, 'added');
    const text = readFileSync(filePath, 'utf8');
    assert.ok(text.startsWith(original), 'existing content must be preserved at the top');
    assert.ok(text.startsWith(`${original}\n`), 'our table must be separated from the previous one');
    assert.ok(text.includes(`[mcp_servers.codemode]\ncommand = ${tq(command)}\nargs = [${tq('--serve-mcp')}]\n`));

    const again = setupMcpEntries({ command,  agents: ['codex'], homeDir: home });
    assert.equal(again.results[0].status, 'up-to-date');
    assert.equal(readFileSync(filePath, 'utf8'), text);

    const conflicting = 'model = "x"\n\n[mcp_servers.codemode]\ncommand = "/old"\nargs = []\n\n[mcp_servers.other]\ncommand = "other"\n';
    writeFileSync(filePath, conflicting);
    const blocked = setupMcpEntries({ command,  agents: ['codex'], homeDir: home });
    assert.equal(blocked.results[0].status, 'conflict');
    assert.equal(readFileSync(filePath, 'utf8'), conflicting);

    const forced = setupMcpEntries({ command,  agents: ['codex'], homeDir: home, force: true });
    assert.equal(forced.results[0].status, 'updated');
    const replaced = readFileSync(filePath, 'utf8');
    assert.ok(replaced.startsWith(`model = "x"\n\n[mcp_servers.codemode]\ncommand = ${tq(command)}\n`), replaced);
    assert.match(replaced, /\[mcp_servers\.other\]\ncommand = "other"\n$/, 'the following table must survive');

    const dotted = 'model = "x"\nmcp_servers.codemode.command = "old"\n';
    writeFileSync(filePath, dotted);
    const refused = setupMcpEntries({ command,  agents: ['codex'], homeDir: home, force: true });
    assert.equal(refused.results[0].status, 'conflict');
    assert.equal(readFileSync(filePath, 'utf8'), dotted);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: without --agents only the agents actually present are touched', () => {
  const home = makeHome();
  try {
    mkdirSync(join(home, '.pi'), { recursive: true });
    const detected = detectedTargets(home).map((t) => t.id);
    assert.deepEqual(detected, ['pi']);

    const out = setupMcpEntries({ command,  homeDir: home });
    assert.equal(out.detected, true);
    assert.deepEqual(out.results.map((r) => r.target), ['pi']);
    assert.equal(out.results[0].status, 'created');
    assert.ok(existsSync(targetPath(KNOWN_MCP_TARGETS.find((t) => t.id === 'pi'), home)));
    assert.equal(existsSync(join(home, '.claude.json')), false, 'undetected agents must not be created');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: unsupported and unknown targets are reported, never written', () => {
  const home = makeHome();
  try {
    const filePath = writeHomeFile(home, ['.config', 'opencode', 'opencode.jsonc'], '{\n  // comment\n  "mcp": {}\n}\n');
    const out = setupMcpEntries({ command,  agents: ['opencode'], homeDir: home });
    assert.equal(out.ok, true, 'an unsupported agent is reported, not counted as a failure');
    assert.equal(out.results[0].status, 'unsupported');
    assert.match(out.results[0].message, /comments/);
    assert.equal(readFileSync(filePath, 'utf8'), '{\n  // comment\n  "mcp": {}\n}\n');

    assert.throws(() => setupMcpEntries({ command, agents: ['nope'], homeDir: home }), /unknown --agents value: nope/);
    const all = setupMcpEntries({ command,  agents: ['all'], homeDir: home, dryRun: true });
    assert.equal(all.results.length, KNOWN_MCP_TARGETS.length);
    assert.equal(all.results.find((r) => r.target === 'opencode').status, 'unsupported');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('describeMcpEntry: reports ok, missing, differs and unsupported without writing', () => {
  const home = makeHome();
  try {
    assert.equal(describeMcpEntry({ command,  targetId: 'claude', homeDir: home }).status, 'missing-file');

    writeHomeFile(home, ['.claude.json'], '{\n  "mcpServers": {}\n}\n');
    const missing = describeMcpEntry({ command,  targetId: 'claude', homeDir: home });
    assert.equal(missing.status, 'missing');
    assert.match(missing.fix, /--setup --agents claude$/);

    setupMcpEntries({ command,  agents: ['claude'], homeDir: home });
    assert.equal(describeMcpEntry({ command,  targetId: 'claude', homeDir: home }).status, 'ok');

    writeHomeFile(home, ['.claude.json'], '{\n  "mcpServers": { "codemode": { "command": "/old" } }\n}\n');
    const differs = describeMcpEntry({ command,  targetId: 'claude', homeDir: home });
    assert.equal(differs.status, 'differs');
    assert.match(differs.fix, /--force$/);

    assert.equal(describeMcpEntry({ command,  targetId: 'opencode', homeDir: home }).status, 'unsupported');
    assert.throws(() => describeMcpEntry({ command,  targetId: 'nope', homeDir: home }), /unknown agent/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: a command that only resolves to a Windows batch wrapper is reported, not rewritten', () => {
  const home = makeHome();
  const bin = join(home, 'bin');
  const env = { PATH: `${join(home, 'no-such-dir')};${bin}`, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  try {
    mkdirSync(bin, { recursive: true });
    // Upper-cased on purpose: PATHEXT builds `mcp-code-mode.CMD`, and a case-sensitive filesystem (the Linux
    // runner) only matches the name it is asked for.
    writeFileAt(join(bin, 'mcp-code-mode.CMD'), '@echo off\r\n');
    const shim = scriptWrapperCommand('mcp-code-mode', env, { platform: 'win32' });
    assert.equal(shim.ext, '.cmd', 'the name resolves to the .cmd npm installs on Windows, which is not an executable image');
    // Windows resolves names case-insensitively, so the candidate PATHEXT builds may come back upper-cased.
    assert.equal(shim.path.toLowerCase(), join(bin, 'mcp-code-mode.cmd').toLowerCase());
    assert.equal(
      scriptWrapperCommand('mcp-code-mode', env, { platform: 'linux' }),
      null,
      'on POSIX the same file is a runnable script, not a wrapper: nothing to report',
    );
    // The loader tries PATHEXT in order, so a machine that also has a real image is not warned about.
    writeFileAt(join(bin, 'mcp-code-mode.EXE'), '');
    assert.equal(scriptWrapperCommand('mcp-code-mode', env, { platform: 'win32' }), null, '.EXE wins over .CMD');
    rmSync(join(bin, 'mcp-code-mode.EXE'));
    assert.equal(
      scriptWrapperCommand(join(bin, 'mcp-code-mode.CMD'), env, { platform: 'win32' }).ext,
      '.cmd',
      'an absolute path is inspected the same way',
    );
    // A name the caller wrote with an extension of its own is taken as it is, even when PATHEXT does not list
    // that extension: `foo.ps1` on PATH is there, and reporting it is the point.
    writeFileAt(join(bin, 'script-only.ps1'), 'Write-Output 1\n');
    assert.equal(
      scriptWrapperCommand('script-only.ps1', env, { platform: 'win32' }).ext,
      '.ps1',
      'an explicit extension is not filtered through PATHEXT',
    );
    // A file with no extension at all is what npm also installs on Windows; the loader cannot run it.
    writeFileAt(join(bin, 'extensionless-only'), '#!/bin/sh\n');
    assert.equal(scriptWrapperCommand('extensionless-only', env, { platform: 'win32' }), null, 'no extension, no match');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: --setup and --doctor warn about a wrapper-only command and still write it as asked', { skip: process.platform !== 'win32' ? 'the wrapper is a Windows-only shape' : false }, () => {
  const home = makeHome();
  const bin = join(home, 'bin');
  const previousPath = process.env.PATH;
  const previousExt = process.env.PATHEXT;
  try {
    mkdirSync(bin, { recursive: true });
    writeFileAt(join(bin, 'wrapper-only.cmd'), '@echo off\r\n');
    // A real image for `node`, so the assertions below that the file's own command is *not* a wrapper come
    // from resolving an executable, not from the name failing to resolve at all.
    writeFileAt(join(bin, 'node.EXE'), '');
    process.env.PATH = bin;
    process.env.PATHEXT = '.COM;.EXE;.BAT;.CMD';

    const out = setupMcpEntries({ command: 'wrapper-only', agents: ['jan'], homeDir: home });
    assert.equal(out.ok, true);
    assert.equal(out.results[0].status, 'created');
    assert.match(out.commandWarning, /wrapper-only\.cmd/i, 'the report names the file that cannot be spawned');
    assert.match(out.commandWarning, /program not found/, 'and the failure an agent reports for it');

    const written = JSON.parse(readFileSync(out.results[0].path, 'utf8'));
    assert.deepEqual(
      written.mcpServers.codemode,
      { command: 'wrapper-only', args: ['--serve-mcp'] },
      'the entry keeps the command the operator asked for: the warning is not a rewrite',
    );

    const described = describeMcpEntry({ command: 'wrapper-only', targetId: 'jan', homeDir: home });
    assert.equal(described.status, 'ok');
    assert.match(described.commandWarning, /wrapper-only\.cmd/i, '--doctor reports it too, from the same helper');

    // The warning describes the command the file actually names: an entry the user already pointed at an
    // image is not a false positive just because --setup's default command is a wrapper here.
    writeFileAt(targetPath(janSpec, home), JSON.stringify({ mcpServers: { codemode: { command: 'node', args: ['--serve-mcp'] } } }, null, 2) + '\n');
    const rewritten = describeMcpEntry({ command: 'wrapper-only', targetId: 'jan', homeDir: home });
    assert.equal(rewritten.status, 'differs');
    assert.equal(rewritten.commandWarning, undefined, 'the file names node, which is an executable image');
    assert.equal(
      describeMcpEntry({ command: 'wrapper-only', targetId: 'cherry-studio', homeDir: home }).commandWarning,
      undefined,
      'a target that is never written is not warned about a command it does not hold',
    );

    // A TOML target states its command in its own syntax: a Windows path in a basic string escapes its
    // backslashes, and the report must name the path the app would actually run.
    const shim = join(bin, 'wrapper-only.cmd');
    writeHomeFile(home, ['.codex', 'config.toml'], `[mcp_servers.codemode]\ncommand = "${shim.replace(/\\/g, '\\\\')}"\nargs = ["--serve-mcp"]\n`);
    const toml = describeMcpEntry({ command: 'wrapper-only', targetId: 'codex', homeDir: home });
    assert.match(toml.commandWarning ?? '', /wrapper-only\.cmd/i, 'the TOML command line is read, not assumed');
    assert.equal(toml.commandWarning.includes('\\\\'), false, 'and it is unescaped before it is reported');

    // Kilo Code states the command as an argv array; the program is its first element.
    writeHomeFile(
      home,
      ['.config', 'kilo', 'kilo.json'],
      JSON.stringify({ mcp: { codemode: { type: 'local', command: ['node', '--serve-mcp'] } } }, null, 2) + '\n',
    );
    const kilo = describeMcpEntry({ command: 'wrapper-only', targetId: 'kilo-code', homeDir: home });
    assert.equal(kilo.commandWarning, undefined, 'an argv array names its program in the first element');
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousExt === undefined) delete process.env.PATHEXT;
    else process.env.PATHEXT = previousExt;
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: an entry whose command does not resolve is refused, and --force writes it with the truth reported', () => {
  const home = makeHome();
  const missing = 'codemode-not-installed-xyz';
  try {
    const out = setupMcpEntries({ agents: ['claude'], homeDir: home, command: missing });
    assert.equal(out.ok, false);
    assert.equal(out.commandResolved, false);
    assert.equal(out.results[0].status, 'command-not-found');
    assert.equal(out.results[0].written, false);
    assert.match(out.message, /does not resolve on PATH/);
    assert.equal(existsSync(join(home, '.claude.json')), false, 'nothing may be created for a missing command');

    const forced = setupMcpEntries({ agents: ['claude'], homeDir: home, command: missing, force: true });
    assert.equal(forced.ok, true);
    assert.equal(forced.commandResolved, false);
    assert.equal(JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')).mcpServers.codemode.command, missing);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: the backup holds the exact bytes of the file it replaced (S2)', () => {
  const home = makeHome();
  try {
    const original = '{\n  "mcpServers": { "codemode": { "command": "/old" } },\n  "theme": "dark"\n}\n';
    const filePath = writeHomeFile(home, ['.claude.json'], original);
    const hash = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
    const before = hash(filePath);
    const out = setupMcpEntries({ command, agents: ['claude'], homeDir: home, force: true });
    assert.equal(out.results[0].status, 'updated');
    assert.equal(hash(out.results[0].backup), before);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: a write leaves no .mcp-setup.tmp file behind (S2 atomic write)', () => {
  const home = makeHome();
  try {
    writeHomeFile(home, ['.claude.json'], '{\n  "mcpServers": {}\n}\n');
    setupMcpEntries({ command, agents: ['claude'], homeDir: home });
    assert.deepEqual(readdirSync(home).filter((f) => f.startsWith('.mcp-setup.tmp')), []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: a dry run on a conflicting entry reports the conflict and writes no backup (S2)', () => {
  const home = makeHome();
  try {
    const original = '{\n  "mcpServers": { "codemode": { "command": "/old" } }\n}\n';
    const filePath = writeHomeFile(home, ['.claude.json'], original);
    const out = setupMcpEntries({ command, agents: ['claude'], homeDir: home, dryRun: true });
    assert.equal(out.ok, false);
    assert.equal(out.results[0].status, 'conflict');
    assert.equal(readFileSync(filePath, 'utf8'), original);
    assert.equal(readdirSync(home).filter((f) => f.includes('.bak-')).length, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: the CLI prints one JSON object and exits non-zero on a conflict (S2)', () => {
  const home = makeHome();
  try {
    writeHomeFile(home, ['.claude.json'], '{\n  "mcpServers": { "codemode": { "command": "/old" } }\n}\n');
    // The conflict is only reachable when the command we would write actually resolves. On a machine
    // without the package installed globally (CI) this stopped earlier at `command-not-found`, so
    // the test passed locally for the wrong reason: its stub now puts the command on PATH.
    const binDir = join(home, 'bin');
    mkdirSync(binDir, { recursive: true });
    const stub = join(binDir, process.platform === 'win32' ? 'mcp-code-mode.cmd' : 'mcp-code-mode');
    writeFileSync(stub, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    // PATH holds the stub alone: the inherited PATH would still find a globally installed copy and
    // hide a stub that never resolved, which is how the original version of this test lied.
    const path = binDir;
    const run = spawnSync(process.execPath, [resolve('src/run.mjs'), '--setup', '--agents', 'claude'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, USERPROFILE: home, PATH: path, Path: path },
    });
    assert.notEqual(run.status, 0);
    const report = JSON.parse(run.stdout);
    assert.equal(report.results[0].status, 'conflict');
    assert.equal(report.results[0].written, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: a command that already carries its extension still resolves (Gemini audit, PATHEXT)', () => {
  const win = { platform: 'win32', pathext: '.EXE;.CMD;.BAT' };
  assert.ok(commandCandidates('tool.cmd', win).includes('tool.cmd'), 'tool.cmd must be probed as-is');
  assert.ok(commandCandidates('node.exe', win).includes('node.exe'));
  assert.ok(commandCandidates('tool', win).some((n) => n.toLowerCase() === 'tool.cmd'), 'PATHEXT extensions are probed');
  assert.deepEqual(commandCandidates('tool', { platform: 'linux', pathext: '.EXE' }), ['tool']);
});

test('setup: a directory on PATH is not a runnable command (Gemini audit)', () => {
  const home = makeHome();
  try {
    const binDir = join(home, 'bin');
    mkdirSync(join(binDir, 'shadowed'), { recursive: true });
    const env = { ...process.env, PATH: binDir, Path: binDir };
    assert.equal(commandResolves('shadowed', env), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: an entry whose keys are in a different order is still the same entry (Gemini audit)', () => {
  const home = makeHome();
  try {
    const same = { args: entry.args, command: entry.command };
    writeHomeFile(home, ['.claude.json'], `${JSON.stringify({ mcpServers: { codemode: same } }, null, 2)}\n`);
    const out = setupMcpEntries({ command, agents: ['claude'], homeDir: home });
    assert.equal(out.results[0].status, 'up-to-date');
    assert.equal(out.ok, true);
    assert.equal(describeMcpEntry({ command, targetId: 'claude', homeDir: home }).status, 'ok');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: a CRLF TOML config is reported ok right after --setup writes it (Gemini audit)', () => {
  const home = makeHome();
  try {
    const original = 'model = "gpt-5"\r\n\r\n[mcp_servers.other]\r\ncommand = "other"\r\n';
    const filePath = writeHomeFile(home, ['.codex', 'config.toml'], original);
    const out = setupMcpEntries({ command, agents: ['codex'], homeDir: home });
    assert.equal(out.results[0].status, 'added');
    assert.ok(readFileSync(filePath, 'utf8').includes('\r\n'), 'CRLF must survive');
    const described = describeMcpEntry({ command, targetId: 'codex', homeDir: home });
    assert.equal(described.status, 'ok', '--doctor must not report differs after a successful write');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: a symlinked config is refused instead of being replaced (Gemini audit)', (t) => {
  const home = makeHome();
  try {
    const real = writeHomeFile(home, ['dotfiles', 'claude.json'], '{\n  "mcpServers": {}\n}\n');
    const link = join(home, '.claude.json');
    try {
      symlinkSync(real, link);
    } catch {
      t.skip('this host does not allow creating symlinks');
      return;
    }
    const out = setupMcpEntries({ command, agents: ['claude'], homeDir: home, force: true });
    assert.equal(out.results[0].status, 'symlink');
    assert.equal(out.results[0].written, false);
    // statSync follows the link, so it can never report a symlink: lstatSync is the one that can.
    assert.equal(lstatSync(link).isSymbolicLink(), true, 'the symlink must still be a symlink');
    assert.equal(readFileSync(real, 'utf8'), '{\n  "mcpServers": {}\n}\n');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: an unsupported agent does not make the whole run fail (Gemini audit)', () => {
  const home = makeHome();
  try {
    mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
    writeHomeFile(home, ['.config', 'opencode', 'opencode.jsonc'], '{}\n');
    mkdirSync(join(home, '.pi'), { recursive: true });
    const out = setupMcpEntries({ command, agents: ['all'], homeDir: home });
    assert.equal(out.ok, true, 'ok:true means no actionable failure; opencode is reported, not failed');
    assert.equal(out.results.find((r) => r.target === 'opencode').status, 'unsupported');
    assert.equal(out.results.find((r) => r.target === 'pi').status, 'created');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: a table header with a trailing comment is still recognised (Gemini audit)', () => {
  const home = makeHome();
  try {
    const original = `model = "x"\n\n[mcp_servers.codemode] # el runner\ncommand = ${tq(command)}\nargs = [${tq('--serve-mcp')}]\n`;
    const filePath = writeHomeFile(home, ['.codex', 'config.toml'], original);
    const out = setupMcpEntries({ command, agents: ['codex'], homeDir: home, force: true });
    assert.equal(out.results[0].status, 'up-to-date', 'the commented header is the same table, not a new one');
    const text = readFileSync(filePath, 'utf8');
    assert.equal(text.match(/\[mcp_servers\.codemode\]/g).length, 1, 'a second table would make the TOML invalid');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('describeMcpEntry: a broken config reports unparseable, not missing (Gemini audit)', () => {
  const home = makeHome();
  try {
    writeHomeFile(home, ['.claude.json'], '{\n  "mcpServers": []\n}\n');
    assert.equal(describeMcpEntry({ command, targetId: 'claude', homeDir: home }).status, 'unparseable');
    writeHomeFile(home, ['.codex', 'config.toml'], 'mcp_servers.codemode.command = "old"\n');
    const dotted = describeMcpEntry({ command, targetId: 'codex', homeDir: home });
    assert.equal(dotted.status, 'differs', 'a dotted-key definition exists; it is not missing');
    assert.match(dotted.message, /by hand/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: a TOML without a trailing newline is written, not rejected (Gemini audit)', () => {
  const home = makeHome();
  try {
    const filePath = writeHomeFile(home, ['.codex', 'config.toml'], 'model = "gpt-5"');
    const out = setupMcpEntries({ command, agents: ['codex'], homeDir: home });
    assert.equal(out.results[0].status, 'added', out.results[0].message ?? '');
    assert.equal(out.results[0].written, true);
    const text = readFileSync(filePath, 'utf8');
    assert.ok(text.startsWith('model = "gpt-5"'), 'the existing line must survive untouched');
    assert.ok(text.includes('[mcp_servers.codemode]'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('describeMcpEntry: a commented TOML header is ok, not differs (Gemini audit)', () => {
  const home = makeHome();
  try {
    writeHomeFile(
      home,
      ['.codex', 'config.toml'],
      `model = "x"\n\n[mcp_servers.codemode] # el runner\ncommand = ${tq(command)}\nargs = [${tq('--serve-mcp')}]\n`,
    );
    const described = describeMcpEntry({ command, targetId: 'codex', homeDir: home });
    assert.equal(described.status, 'ok', '--doctor must agree with --setup on a commented header');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: an indented foreign TOML table survives --force (Gemini audit)', () => {
  const home = makeHome();
  try {
    const original = `[mcp_servers.codemode]\ncommand = "/old"\n\n  [mcp_servers.other]\ncommand = "other"\n`;
    const filePath = writeHomeFile(home, ['.codex', 'config.toml'], original);
    const out = setupMcpEntries({ command, agents: ['codex'], homeDir: home, force: true });
    assert.equal(out.results[0].status, 'updated');
    const text = readFileSync(filePath, 'utf8');
    assert.ok(text.includes('command = "other"'), 'the indented foreign table must not be deleted');
    assert.match(text, /\[mcp_servers\.other\]/);
    assert.equal(text.match(/\[mcp_servers\.codemode\]/g).length, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('commandResolves: a PATH file without execute permission is not runnable (POSIX)', (t) => {
  if (process.platform === 'win32') {
    t.skip('executable permission is a POSIX concept');
    return;
  }
  const home = makeHome();
  try {
    const binDir = join(home, 'bin');
    mkdirSync(binDir, { recursive: true });
    const tool = join(binDir, 'tool');
    writeFileSync(tool, '#!/bin/sh\necho ok\n', { mode: 0o644 });
    const env = { ...process.env, PATH: binDir };
    assert.equal(commandResolves('tool', env), false, 'a non-executable file is not a command');
    chmodSync(tool, 0o755);
    assert.equal(commandResolves('tool', env), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const vscodeSpec = KNOWN_MCP_TARGETS.find((t) => t.id === 'vscode');
const copilotSpec = KNOWN_MCP_TARGETS.find((t) => t.id === 'copilot');

test('setup: VS Code keeps its servers under "servers" and carries the stdio transport field', () => {
  const home = makeHome();
  try {
    const filePath = targetPath(vscodeSpec, home);
    mkdirSync(join(filePath, '..'), { recursive: true });
    writeFileSync(filePath, JSON.stringify({
      servers: { other: { type: 'stdio', command: 'other-server', args: ['--x'] } },
      inputs: [{ id: 'token', type: 'promptString' }],
    }, null, 2) + '\n');

    const out = setupMcpEntries({ command, agents: ['vscode'], homeDir: home });
    assert.equal(out.ok, true);
    assert.equal(out.results[0].status, 'added');
    assert.equal(out.results[0].path, filePath);

    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.deepEqual(parsed.servers.codemode, { command, args: ['--serve-mcp'], type: 'stdio' });
    assert.deepEqual(parsed.servers.other, { type: 'stdio', command: 'other-server', args: ['--x'] });
    assert.deepEqual(parsed.inputs, [{ id: 'token', type: 'promptString' }], 'a foreign top-level key must survive');
    assert.equal(parsed.mcpServers, undefined, 'VS Code does not read mcpServers');

    assert.equal(setupMcpEntries({ command, agents: ['vscode'], homeDir: home }).results[0].status, 'up-to-date');
    assert.equal(describeMcpEntry({ command, targetId: 'vscode', homeDir: home }).status, 'ok');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: a VS Code entry without its type field is a conflict, not silently accepted', () => {
  const home = makeHome();
  try {
    const filePath = targetPath(vscodeSpec, home);
    mkdirSync(join(filePath, '..'), { recursive: true });
    writeFileSync(filePath, JSON.stringify({
      servers: { codemode: { command, args: ['--serve-mcp'] } },
    }, null, 2) + '\n');

    const blocked = setupMcpEntries({ command, agents: ['vscode'], homeDir: home });
    assert.equal(blocked.results[0].status, 'conflict');
    assert.equal(JSON.parse(readFileSync(filePath, 'utf8')).servers.codemode.type, undefined, 'a conflict writes nothing');

    const forced = setupMcpEntries({ command, agents: ['vscode'], homeDir: home, force: true });
    assert.equal(forced.results[0].status, 'updated');
    assert.equal(JSON.parse(readFileSync(filePath, 'utf8')).servers.codemode.type, 'stdio');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: the VS Code config path follows each platform layout', () => {
  const home = makeHome();
  try {
    assert.equal(targetPath(vscodeSpec, home, 'win32'), join(home, 'AppData', 'Roaming', 'Code', 'User', 'mcp.json'));
    assert.equal(targetPath(vscodeSpec, home, 'darwin'), join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json'));
    assert.equal(targetPath(vscodeSpec, home, 'linux'), join(home, '.config', 'Code', 'User', 'mcp.json'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: a redirected APPDATA decides the VS Code path on Windows', () => {
  const home = makeHome();
  const appData = join(home, 'redirected-appdata');
  const previous = process.env.APPDATA;
  try {
    process.env.APPDATA = appData;
    assert.equal(
      targetPath(vscodeSpec, homedir(), 'win32'),
      join(appData, 'Code', 'User', 'mcp.json'),
      'a roaming profile or OneDrive redirect moves the real APPDATA outside the profile',
    );
    assert.equal(
      targetPath(vscodeSpec, home, 'win32'),
      join(home, 'AppData', 'Roaming', 'Code', 'User', 'mcp.json'),
      'an injected home must never reach outside itself',
    );
  } finally {
    if (previous === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: the Copilot harness gets a portable entry in its own mcp-config.json', () => {
  const home = makeHome();
  try {
    const filePath = writeFileAt(targetPath(copilotSpec, home), JSON.stringify({
      mcpServers: { other: { command: 'other-server' } },
    }, null, 2) + '\n');

    const out = setupMcpEntries({ command, agents: ['copilot'], homeDir: home });
    assert.equal(out.results[0].status, 'added');
    assert.equal(out.results[0].path, filePath);

    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.deepEqual(
      parsed.mcpServers.codemode,
      { command, args: ['--serve-mcp'], type: 'local' },
      'the Copilot CLI documents `local` for a command server, and a live mcp-config.json uses it',
    );
    assert.deepEqual(parsed.mcpServers.other, { command: 'other-server' }, 'a foreign server must survive');
    assert.equal(parsed.servers, undefined, 'the editor-managed servers key is not the portable one');
    assert.equal(describeMcpEntry({ command, targetId: 'copilot', homeDir: home }).status, 'ok');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: COPILOT_HOME decides the Copilot path, and an injected home never escapes it', () => {
  const home = makeHome();
  const redirect = join(home, 'redirected-copilot-home');
  const previous = process.env.COPILOT_HOME;
  try {
    process.env.COPILOT_HOME = redirect;
    assert.equal(
      targetPath(copilotSpec, homedir(), process.platform),
      join(redirect, 'mcp-config.json'),
      'the harness reads $COPILOT_HOME directly, so the entry has to follow it',
    );
    assert.equal(
      targetPath(copilotSpec, home),
      join(home, '.copilot', 'mcp-config.json'),
      'an injected home must never reach outside itself',
    );
  } finally {
    if (previous === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: Windsurf (Devin Desktop) gets the entry in the Devin mcp_config.json', () => {
  const spec = KNOWN_MCP_TARGETS.find((t) => t.id === 'windsurf');
  const home = makeHome();
  try {
    const filePath = writeFileAt(targetPath(spec, home), JSON.stringify({
      mcpServers: { other: { command: 'other-server' } },
    }, null, 2) + '\n');

    const out = setupMcpEntries({ command, agents: ['windsurf'], homeDir: home });
    assert.equal(out.results[0].status, 'added');
    assert.equal(out.results[0].path, filePath);

    assert.equal(
      targetPath(spec, home, 'win32'),
      join(home, 'AppData', 'Roaming', 'devin', 'mcp_config.json'),
      'Devin Desktop reads its Cortex-managed config from the Devin directory, not from .codeium',
    );
    assert.equal(targetPath(spec, home, 'darwin'), join(home, '.config', 'devin', 'mcp_config.json'));
    assert.equal(targetPath(spec, home, 'linux'), join(home, '.config', 'devin', 'mcp_config.json'));

    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.deepEqual(parsed.mcpServers.codemode, entry);
    assert.deepEqual(parsed.mcpServers.other, { command: 'other-server' });
    assert.equal(describeMcpEntry({ command, targetId: 'windsurf', homeDir: home }).status, 'ok');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: a Windsurf-era mcp_config.json keeps being the file written', () => {
  const spec = KNOWN_MCP_TARGETS.find((t) => t.id === 'windsurf');
  const home = makeHome();
  try {
    // A build that still reads the old location must not be migrated behind its user's back.
    const legacyPath = writeHomeFile(home, ['.codeium', 'windsurf', 'mcp_config.json'], JSON.stringify({
      mcpServers: { other: { command: 'other-server' } },
    }, null, 2) + '\n');

    const out = setupMcpEntries({ command, agents: ['windsurf'], homeDir: home });
    assert.equal(out.results[0].status, 'added');
    assert.equal(out.results[0].path, legacyPath);

    const devinCandidates = [
      join(home, '.config', 'devin', 'mcp_config.json'),
      join(home, 'AppData', 'Roaming', 'devin', 'mcp_config.json'),
    ];
    assert.ok(devinCandidates.every((p) => !existsSync(p)), 'no second config is created next to the one already in use');

    const parsed = JSON.parse(readFileSync(legacyPath, 'utf8'));
    assert.deepEqual(parsed.mcpServers.codemode, entry);
    assert.equal(describeMcpEntry({ command, targetId: 'windsurf', homeDir: home }).status, 'ok');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: the install directory alone is enough to target VS Code', () => {
  const home = makeHome();
  try {
    // VS Code is installed but has not written its mcp.json yet: detection has to come from the
    // application directory, not from the config file.
    mkdirSync(join(home, 'AppData', 'Roaming', 'Code'), { recursive: true });
    assert.equal(existsSync(targetPath(vscodeSpec, home, 'win32')), false, 'the config file does not exist yet');
    assert.deepEqual(detectedTargets(home, 'win32').map((t) => t.id), ['vscode']);

    mkdirSync(join(home, '.config', 'Code'), { recursive: true });
    assert.ok(detectedTargets(home, 'linux').map((t) => t.id).includes('vscode'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: a VS Code install is targeted without --agents', () => {
  const home = makeHome();
  try {
    const filePath = targetPath(vscodeSpec, home);
    mkdirSync(join(filePath, '..'), { recursive: true });
    writeFileSync(filePath, '{}\n');

    assert.deepEqual(detectedTargets(home).map((t) => t.id), ['vscode']);
    const out = setupMcpEntries({ command, homeDir: home });
    assert.deepEqual(out.results.map((r) => r.target), ['vscode']);
    assert.equal(out.results[0].status, 'added');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// --- Familia B: the VS Code extension agents (Roo Code, Cline, Kilo Code) ---

const specFor = (id) => KNOWN_MCP_TARGETS.find((t) => t.id === id);
const rooSpec = specFor('roo-code');
const clineSpec = specFor('cline');
const kiloSpec = specFor('kilo-code');

test('setup: Roo Code gets the entry in its global mcp_settings.json and keeps the user servers', () => {
  const home = makeHome();
  try {
    assert.equal(
      targetPath(rooSpec, home, 'win32'),
      join(home, 'AppData', 'Roaming', 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'settings', 'mcp_settings.json'),
    );
    assert.equal(
      targetPath(rooSpec, home, 'darwin'),
      join(home, 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'settings', 'mcp_settings.json'),
    );
    assert.equal(
      targetPath(rooSpec, home, 'linux'),
      join(home, '.config', 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'settings', 'mcp_settings.json'),
    );
    const filePath = writeFileAt(targetPath(rooSpec, home), JSON.stringify({
      mcpServers: { artemis: { command: 'python.exe', args: ['-m', 'mcp_server'], alwaysAllow: [], timeout: 120 } },
    }, null, 2) + '\n');

    const out = setupMcpEntries({ command, agents: ['roo-code'], homeDir: home });
    assert.equal(out.ok, true);
    assert.equal(out.results[0].status, 'added');
    assert.equal(out.results[0].path, filePath);

    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.deepEqual(parsed.mcpServers.codemode, { command, args: ['--serve-mcp'] }, 'Roo takes command + args');
    assert.deepEqual(parsed.mcpServers.artemis, { command: 'python.exe', args: ['-m', 'mcp_server'], alwaysAllow: [], timeout: 120 });
    assert.equal(parsed.mcpServers.codemode.alwaysAllow, undefined, 'no MCP tool is auto-approved on the user behalf');

    assert.equal(setupMcpEntries({ command, agents: ['roo-code'], homeDir: home }).results[0].status, 'up-to-date');
    assert.equal(describeMcpEntry({ command, targetId: 'roo-code', homeDir: home }).status, 'ok');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: Cline writes cline_mcp_settings.json and leaves the Roo Code file alone', () => {
  const home = makeHome();
  try {
    const rooPath = writeFileAt(targetPath(rooSpec, home), JSON.stringify({ mcpServers: {} }, null, 2) + '\n');
    const rooBefore = readFileSync(rooPath, 'utf8');

    const out = setupMcpEntries({ command, agents: ['cline'], homeDir: home });
    assert.equal(out.results[0].status, 'created', 'the file did not exist yet');
    const clinePath = targetPath(clineSpec, home);
    assert.equal(out.results[0].path, clinePath);
    assert.ok(clinePath.includes(join('.cline', 'data', 'settings', 'cline_mcp_settings.json')));
    assert.equal(
      clinePath.includes('globalStorage'),
      false,
      'since Cline 4.0.0 the file is shared by the extension, the CLI and JetBrains, and the globalStorage copy is only a one-time import source',
    );

    const parsed = JSON.parse(readFileSync(clinePath, 'utf8'));
    assert.deepEqual(
      parsed.mcpServers.codemode,
      { transport: { type: 'stdio', command, args: ['--serve-mcp'] } },
      'Cline 4.x reads the transport-wrapped entry, which is what its own migration writes',
    );
    assert.equal(parsed.mcpServers.codemode.autoApprove, undefined, 'autoApprove is the user choice');
    assert.equal(readFileSync(rooPath, 'utf8'), rooBefore, 'a target writes only its own file');
    assert.equal(describeMcpEntry({ command, targetId: 'cline', homeDir: home }).status, 'ok');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: a transport-wrapped Cline entry is the same entry, not a conflict', () => {
  const home = makeHome();
  try {
    // Cline's own migration rewrites an entry into this shape, so a real installation holds it.
    writeFileAt(targetPath(clineSpec, home), JSON.stringify({
      mcpServers: { codemode: { transport: { type: 'stdio', command, args: ['--serve-mcp'] } } },
    }, null, 2) + '\n');

    assert.equal(describeMcpEntry({ command, targetId: 'cline', homeDir: home }).status, 'ok');
    assert.equal(setupMcpEntries({ command, agents: ['cline'], homeDir: home }).results[0].status, 'up-to-date');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: Cline still accepts the flat entry it wrote before 4.x', () => {
  const home = makeHome();
  try {
    // The flat shape is the legacy arm of Cline's own schema and stays valid, so an existing entry in
    // that shape is not something --setup should call a conflict and overwrite.
    writeFileAt(targetPath(clineSpec, home), JSON.stringify({
      mcpServers: { codemode: { command, args: ['--serve-mcp'] } },
    }, null, 2) + '\n');

    assert.equal(describeMcpEntry({ command, targetId: 'cline', homeDir: home }).status, 'ok');
    assert.equal(setupMcpEntries({ command, agents: ['cline'], homeDir: home }).results[0].status, 'up-to-date');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: Kilo Code gets a local server under "mcp" in argv form, keeping the other keys', () => {
  const home = makeHome();
  try {
    const filePath = writeHomeFile(home, ['.config', 'kilo', 'kilo.jsonc'], JSON.stringify({
      $schema: 'https://app.kilo.ai/config.json',
      permission: { bash: 'allow' },
    }, null, 2));

    const out = setupMcpEntries({ command, agents: ['kilo-code'], homeDir: home });
    assert.equal(out.ok, true);
    assert.equal(out.results[0].status, 'added');
    assert.equal(out.results[0].path, filePath);

    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.deepEqual(parsed.mcp.codemode, { type: 'local', command: [command, '--serve-mcp'] });
    assert.equal(parsed.mcp.codemode.args, undefined, 'Kilo takes one argv array, not command + args');
    assert.equal(parsed.$schema, 'https://app.kilo.ai/config.json');
    assert.deepEqual(parsed.permission, { bash: 'allow' });
    assert.equal(parsed.mcpServers, undefined, 'Kilo 7.x does not read mcpServers');

    assert.equal(setupMcpEntries({ command, agents: ['kilo-code'], homeDir: home }).results[0].status, 'up-to-date');
    assert.equal(describeMcpEntry({ command, targetId: 'kilo-code', homeDir: home }).status, 'ok');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: a Kilo config carrying comments is reported unsupported and left byte-identical', () => {
  const home = makeHome();
  try {
    const original = '{\n  // the CLI recommends this file\n  "permission": { "bash": "allow" }\n}\n';
    const filePath = writeHomeFile(home, ['.config', 'kilo', 'kilo.jsonc'], original);

    const out = setupMcpEntries({ command, agents: ['kilo-code'], homeDir: home });
    assert.equal(out.ok, true, 'an unsupported target does not fail the run');
    assert.equal(out.results[0].status, 'unsupported');
    assert.equal(out.results[0].written, false);
    assert.match(out.results[0].message, /may hold comments/);
    assert.equal(readFileSync(filePath, 'utf8'), original, 'rewriting it would drop the comment');

    const probe = describeMcpEntry({ command, targetId: 'kilo-code', homeDir: home });
    assert.equal(probe.status, 'unsupported');
    assert.match(probe.message, /may hold comments/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: Kilo prefers the kilo.json the user already has over the default kilo.jsonc', () => {
  const home = makeHome();
  try {
    assert.equal(targetPath(kiloSpec, home), join(home, '.config', 'kilo', 'kilo.jsonc'), 'the packaged default');
    const userFile = writeHomeFile(home, ['.config', 'kilo', 'kilo.json'], '{\n  "mcp": {}\n}\n');
    assert.equal(targetPath(kiloSpec, home), userFile, 'the file that already exists wins');

    const out = setupMcpEntries({ command, agents: ['kilo-code'], homeDir: home });
    assert.equal(out.results[0].path, userFile);
    assert.deepEqual(JSON.parse(readFileSync(userFile, 'utf8')).mcp.codemode, { type: 'local', command: [command, '--serve-mcp'] });
    assert.equal(existsSync(join(home, '.config', 'kilo', 'kilo.jsonc')), false, 'no second config is created');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: an installed extension is enough to target Roo Code and Cline without --agents', () => {
  const home = makeHome();
  try {
    // No config files exist yet: only the extension directories are there, as on a fresh install.
    mkdirSync(join(home, '.vscode', 'extensions', 'rooveterinaryinc.roo-cline-3.54.0'), { recursive: true });
    mkdirSync(join(home, '.vscode', 'extensions', 'saoudrizwan.claude-dev-4.1.28'), { recursive: true });
    assert.deepEqual(detectedTargets(home).map((t) => t.id), ['roo-code', 'cline']);

    const out = setupMcpEntries({ command, homeDir: home });
    assert.deepEqual(out.results.map((r) => `${r.target}:${r.status}`), ['roo-code:created', 'cline:created']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// --- Familia C: Zed and Kiro ---

const zedSpec = specFor('zed');
const kiroSpec = specFor('kiro');

test('setup: Zed gets the entry under "context_servers" in its own settings.json', () => {
  const home = makeHome();
  try {
    // The file lives where targetPath says on this platform (its own test pins every layout), so the
    // assertion does not turn red just because the suite runs on Linux or macOS.
    const filePath = targetPath(zedSpec, home);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify({
      theme: 'One Dark',
      vim_mode: true,
      context_servers: { context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] } },
    }, null, 2) + '\n');

    const out = setupMcpEntries({ command, agents: ['zed'], homeDir: home });
    assert.equal(out.ok, true);
    assert.equal(out.results[0].status, 'added');
    assert.equal(out.results[0].path, filePath);

    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.deepEqual(parsed.context_servers.codemode, { command, args: ['--serve-mcp'] }, 'Zed takes command + args');
    assert.equal(parsed.context_servers.codemode.type, undefined, 'no transport field: Zed infers stdio from command');
    assert.equal(parsed.mcpServers, undefined, 'Zed reads context_servers, not mcpServers');
    assert.deepEqual(parsed.context_servers.context7, { command: 'npx', args: ['-y', '@upstash/context7-mcp'] });
    assert.equal(parsed.theme, 'One Dark', 'settings keys outside the server map are untouched');
    assert.equal(parsed.vim_mode, true);

    assert.equal(setupMcpEntries({ command, agents: ['zed'], homeDir: home }).results[0].status, 'up-to-date');
    assert.equal(describeMcpEntry({ command, targetId: 'zed', homeDir: home }).status, 'ok');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: the Zed settings path follows each platform layout, and a redirected APPDATA is followed', () => {
  const home = makeHome();
  const appData = join(home, 'redirected-appdata');
  const xdg = join(home, 'xdg-config');
  const previous = process.env.APPDATA;
  const previousXdg = process.env.XDG_CONFIG_HOME;
  try {
    assert.equal(targetPath(zedSpec, home, 'win32'), join(home, 'AppData', 'Roaming', 'Zed', 'settings.json'));
    assert.equal(targetPath(zedSpec, home, 'darwin'), join(home, '.config', 'zed', 'settings.json'), 'Zed keeps ~/.config on macOS');
    assert.equal(targetPath(zedSpec, home, 'linux'), join(home, '.config', 'zed', 'settings.json'));

    process.env.APPDATA = appData;
    assert.equal(
      targetPath(zedSpec, homedir(), 'win32'),
      join(appData, 'Zed', 'settings.json'),
      'a roaming profile or OneDrive redirect moves the real APPDATA outside the profile',
    );
    assert.equal(
      targetPath(zedSpec, home, 'win32'),
      join(home, 'AppData', 'Roaming', 'Zed', 'settings.json'),
      'an injected home must never reach outside itself',
    );

    // XDG_CONFIG_HOME is honoured on Linux and deliberately not on macOS: Zed's own `config_dir()`
    // reads it only for Linux/FreeBSD and hardcodes `~/.config/zed` everywhere else.
    process.env.XDG_CONFIG_HOME = xdg;
    assert.equal(
      targetPath(zedSpec, homedir(), 'linux'),
      join(xdg, 'zed', 'settings.json'),
      'XDG_CONFIG_HOME wins over ~/.config on Linux',
    );
    assert.equal(
      targetPath(zedSpec, homedir(), 'darwin'),
      join(homedir(), '.config', 'zed', 'settings.json'),
      'macOS must not follow XDG: Zed never reads that file there',
    );
  } finally {
    if (previous === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = previous;
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousXdg;
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: Zed settings carrying comments are reported unsupported and left byte-identical', () => {
  const home = makeHome();
  try {
    const original = '{\n  // Zed settings are JSONC\n  "theme": "One Dark"\n}\n';
    const filePath = targetPath(zedSpec, home);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, original);

    const out = setupMcpEntries({ command, agents: ['zed'], homeDir: home });
    assert.equal(out.ok, true, 'an unsupported target does not fail the run');
    assert.equal(out.results[0].status, 'unsupported');
    assert.equal(out.results[0].written, false);
    assert.match(out.results[0].message, /may hold comments/);
    assert.equal(readFileSync(filePath, 'utf8'), original, 'rewriting it would drop the comment');

    const probe = describeMcpEntry({ command, targetId: 'zed', homeDir: home });
    assert.equal(probe.status, 'unsupported');
    assert.match(probe.message, /may hold comments/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: Kiro gets the entry in ~/.kiro/settings/mcp.json and keeps the user servers', () => {
  const home = makeHome();
  try {
    const foreign = {
      fetch: { command: 'uvx', args: ['mcp-server-fetch'], env: {}, disabled: true, autoApprove: [] },
      exa: { command: 'npx', args: ['-y', 'exa-mcp-server'], env: { EXA_API_KEY: 'placeholder' }, autoApprove: ['web_search'] },
    };
    const filePath = writeHomeFile(home, ['.kiro', 'settings', 'mcp.json'], JSON.stringify({ mcpServers: foreign }, null, 2) + '\n');

    const out = setupMcpEntries({ command, agents: ['kiro'], homeDir: home });
    assert.equal(out.ok, true);
    assert.equal(out.results[0].status, 'added');
    assert.equal(out.results[0].path, filePath);
    assert.equal(out.results[0].path, targetPath(kiroSpec, home), 'the user-level file every platform shares');

    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.deepEqual(parsed.mcpServers.codemode, { command, args: ['--serve-mcp'] });
    assert.equal(parsed.mcpServers.codemode.autoApprove, undefined, 'auto-approving its tools is the user decision');
    assert.equal(parsed.mcpServers.codemode.disabled, undefined, 'a new entry is not written disabled');
    assert.deepEqual(parsed.mcpServers.fetch, foreign.fetch, 'a foreign entry keeps env, disabled and autoApprove');
    assert.deepEqual(parsed.mcpServers.exa, foreign.exa);

    assert.equal(setupMcpEntries({ command, agents: ['kiro'], homeDir: home }).results[0].status, 'up-to-date');
    assert.equal(describeMcpEntry({ command, targetId: 'kiro', homeDir: home }).status, 'ok');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: a Zed config directory or a Kiro settings directory is enough to target them without --agents', () => {
  const home = makeHome();
  try {
    // Neither agent has written its config file yet: the directories are there, as on a fresh install.
    mkdirSync(dirname(targetPath(zedSpec, home)), { recursive: true });
    mkdirSync(join(home, '.kiro', 'settings'), { recursive: true });
    assert.deepEqual(detectedTargets(home).map((t) => t.id), ['zed', 'kiro']);

    const out = setupMcpEntries({ command, homeDir: home });
    assert.deepEqual(out.results.map((r) => `${r.target}:${r.status}`), ['zed:created', 'kiro:created']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const janSpec = specFor('jan');
const lmStudioSpec = specFor('lm-studio');
const cherrySpec = specFor('cherry-studio');

// The data folder each OS gives Jan, written out here so the assertion names the real address instead of
// repeating whatever the layout code happens to compute.
const JAN_DATA_TAIL = {
  win32: ['AppData', 'Roaming', 'Jan', 'data', 'mcp_config.json'],
  darwin: ['Library', 'Application Support', 'Jan', 'data', 'mcp_config.json'],
  linux: ['.local', 'share', 'Jan', 'data', 'mcp_config.json'],
};

test('setup: the Jan path is its data folder on every platform, not the Electron user data directory', () => {
  const home = makeHome();
  try {
    assert.equal(targetPath(janSpec, home, 'win32'), join(home, ...JAN_DATA_TAIL.win32));
    assert.equal(targetPath(janSpec, home, 'darwin'), join(home, ...JAN_DATA_TAIL.darwin));
    assert.equal(targetPath(janSpec, home, 'linux'), join(home, ...JAN_DATA_TAIL.linux));
    assert.equal(targetPath(janSpec, home), join(home, ...JAN_DATA_TAIL[process.platform]));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: Jan gets the entry in mcp_config.json and keeps mcpSettings and the servers it had', () => {
  const home = makeHome();
  try {
    const bundled = {
      command: 'npx',
      args: ['-y', 'search-mcp-server@latest'],
      env: { BRIDGE_HOST: '127.0.0.1', BRIDGE_PORT: '17389' },
      active: false,
      official: true,
    };
    const mcpSettings = { timeout: 30, proxyUrl: 'http://127.0.0.1:1080' };
    const filePath = writeFileAt(
      targetPath(janSpec, home),
      JSON.stringify({ mcpSettings, mcpServers: { 'Jan Browser MCP': bundled } }, null, 2) + '\n',
    );

    const out = setupMcpEntries({ command, agents: ['jan'], homeDir: home });
    assert.equal(out.ok, true);
    assert.equal(out.results[0].status, 'added');
    assert.equal(out.results[0].path, filePath);

    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.deepEqual(parsed.mcpServers.codemode, { command, args: ['--serve-mcp'] });
    assert.equal(parsed.mcpServers.codemode.type, undefined, 'Jan branches on type only for http and sse');
    assert.equal(parsed.mcpServers.codemode.active, undefined, 'Jan runs an entry without active; enabling servers is the user decision');
    assert.deepEqual(parsed.mcpServers['Jan Browser MCP'], bundled, 'a bundled entry keeps env and its own active flag');
    assert.deepEqual(parsed.mcpSettings, mcpSettings, 'the sibling mcpSettings object must survive untouched');

    assert.equal(setupMcpEntries({ command, agents: ['jan'], homeDir: home }).results[0].status, 'up-to-date');
    assert.equal(describeMcpEntry({ command, targetId: 'jan', homeDir: home }).status, 'ok');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: JAN_DATA_FOLDER and XDG_DATA_HOME decide the Jan path, and an injected home never escapes it', () => {
  const home = makeHome();
  const moved = join(home, 'moved-data');
  const xdg = join(home, 'xdg');
  const previousJan = process.env.JAN_DATA_FOLDER;
  const previousXdg = process.env.XDG_DATA_HOME;
  try {
    process.env.JAN_DATA_FOLDER = moved;
    assert.equal(
      targetPath(janSpec, homedir(), process.platform),
      join(moved, 'mcp_config.json'),
      'Jan reads $JAN_DATA_FOLDER as the data folder itself',
    );
    process.env.XDG_DATA_HOME = xdg;
    assert.equal(
      targetPath(janSpec, homedir(), 'linux'),
      join(moved, 'mcp_config.json'),
      '$JAN_DATA_FOLDER wins over $XDG_DATA_HOME',
    );
    delete process.env.JAN_DATA_FOLDER;
    assert.equal(
      targetPath(janSpec, homedir(), 'linux'),
      join(xdg, 'Jan', 'data', 'mcp_config.json'),
      'on Linux the data directory follows $XDG_DATA_HOME',
    );
    assert.equal(
      targetPath(janSpec, home),
      join(home, ...JAN_DATA_TAIL[process.platform]),
      'an injected home must never reach outside itself',
    );

    // Windows moves %APPDATA% with a roaming profile or a OneDrive redirect, and the data folder follows it.
    const appData = join(home, 'roaming');
    const previousAppData = process.env.APPDATA;
    try {
      process.env.APPDATA = appData;
      assert.equal(
        targetPath(janSpec, homedir(), 'win32'),
        join(appData, 'Jan', 'data', 'mcp_config.json'),
        'a redirected %APPDATA% must be followed, as VS Code and Zed already do',
      );
      process.env.JAN_DATA_FOLDER = moved;
      assert.equal(
        targetPath(janSpec, homedir(), 'win32'),
        join(moved, 'mcp_config.json'),
        '$JAN_DATA_FOLDER still wins over %APPDATA%',
      );
      delete process.env.JAN_DATA_FOLDER;
    } finally {
      if (previousAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = previousAppData;
    }
  } finally {
    if (previousJan === undefined) delete process.env.JAN_DATA_FOLDER;
    else process.env.JAN_DATA_FOLDER = previousJan;
    if (previousXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = previousXdg;
    rmSync(home, { recursive: true, force: true });
  }
});

// Jan's Settings > General > Jan Data Folder does not move an environment variable: it writes `data_folder`
// into `settings.json`, beside the default data folder, and `resolve_jan_data_folder()` reads that field
// between `$JAN_DATA_FOLDER` and `dirs::data_dir()/Jan/data`. A user who relocated the folder therefore has
// a Jan that reads a file the default path never sees, while the default path being complete and correct
// used to make `--doctor` call the target `ok`.
const JAN_SETTINGS_TAIL = {
  win32: ['AppData', 'Roaming', 'Jan', 'settings.json'],
  darwin: ['Library', 'Application Support', 'Jan', 'settings.json'],
  linux: ['.local', 'share', 'Jan', 'settings.json'],
};

test('setup: the data folder Jan recorded in its own settings.json decides where its entry goes', () => {
  const home = makeHome();
  const relocated = join(home, 'relocated-data');
  try {
    writeHomeFile(home, JAN_SETTINGS_TAIL.win32, JSON.stringify({ data_folder: relocated }));
    assert.equal(
      targetPath(janSpec, home, 'win32'),
      join(relocated, 'mcp_config.json'),
      'Jan reads <data_folder>/mcp_config.json, and data_folder is the folder its own settings name',
    );
    assert.equal(
      targetPath(janSpec, home, 'darwin'),
      join(home, ...JAN_DATA_TAIL.darwin),
      'each platform reads its own settings file: this one was only written for Windows',
    );
    writeHomeFile(home, JAN_SETTINGS_TAIL.darwin, JSON.stringify({ data_folder: relocated }));
    assert.equal(targetPath(janSpec, home, 'darwin'), join(relocated, 'mcp_config.json'));
    writeHomeFile(home, JAN_SETTINGS_TAIL.linux, JSON.stringify({ data_folder: relocated }));
    assert.equal(targetPath(janSpec, home, 'linux'), join(relocated, 'mcp_config.json'));
    // Windows editors save UTF-8 with a byte-order mark, which is not part of the JSON and would otherwise
    // hide the recorded folder and drop the entry back into the default one.
    writeHomeFile(home, JAN_SETTINGS_TAIL.win32, '\uFEFF' + JSON.stringify({ data_folder: join(home, 'bom-data') }));
    assert.equal(targetPath(janSpec, home, 'win32'), join(home, 'bom-data', 'mcp_config.json'), 'a BOM is not part of the JSON');
    writeHomeFile(home, JAN_SETTINGS_TAIL.win32, JSON.stringify({ data_folder: relocated }));

    // --setup writes and --doctor reads, so both must resolve the same file.
    const out = setupMcpEntries({ command, agents: ['jan'], homeDir: home });
    assert.equal(out.ok, true);
    assert.equal(out.results[0].status, 'created');
    assert.equal(out.results[0].path, join(relocated, 'mcp_config.json'));
    assert.equal(
      existsSync(join(home, ...JAN_DATA_TAIL[process.platform])),
      false,
      'nothing may be written into the default folder Jan does not read',
    );
    assert.equal(describeMcpEntry({ command, targetId: 'jan', homeDir: home }).status, 'ok');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: a settings.json that records nothing usable leaves Jan in its default data folder', () => {
  const home = makeHome();
  const fallback = join(home, ...JAN_DATA_TAIL[process.platform]);
  try {
    const unusable = [
      '{}',
      '{ not json',
      JSON.stringify({ data_folder: '' }),
      '   ',
      JSON.stringify({ data_folder: 'relative/folder' }),
      JSON.stringify({ data_folder: 42 }),
    ];
    for (const settings of unusable) {
      writeHomeFile(home, JAN_SETTINGS_TAIL[process.platform], settings);
      assert.equal(targetPath(janSpec, home), fallback, `"${settings}" must not move the path`);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: $JAN_DATA_FOLDER still wins over the data folder Jan recorded', () => {
  const home = makeHome();
  const moved = join(home, 'env-wins');
  const previousJan = process.env.JAN_DATA_FOLDER;
  try {
    process.env.JAN_DATA_FOLDER = moved;
    // Jan checks the variable before it opens settings.json, so the answer cannot depend on what the
    // record holds on the machine running this test.
    assert.equal(targetPath(janSpec, homedir(), process.platform), join(moved, 'mcp_config.json'));
    assert.equal(targetPath(janSpec, homedir(), 'win32'), join(moved, 'mcp_config.json'));
    assert.equal(targetPath(janSpec, homedir(), 'linux'), join(moved, 'mcp_config.json'));
  } finally {
    if (previousJan === undefined) delete process.env.JAN_DATA_FOLDER;
    else process.env.JAN_DATA_FOLDER = previousJan;
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: LM Studio follows ~/.lmstudio-home-pointer, and ~/.lmstudio when there is no pointer', () => {
  const home = makeHome();
  const moved = join(home, '.cache', 'lm-studio');
  try {
    assert.equal(
      targetPath(lmStudioSpec, home, 'darwin'),
      join(home, '.lmstudio', 'mcp.json'),
      'the home is ~/.lmstudio on every platform, because the path is built from the user home',
    );
    assert.equal(targetPath(lmStudioSpec, home, 'linux'), join(home, '.lmstudio', 'mcp.json'));

    // A moved installation records the new home in a one-line file; a CRLF ending must not end up in the path.
    writeHomeFile(home, ['.lmstudio-home-pointer'], moved + '\r\n');
    assert.equal(targetPath(lmStudioSpec, home), join(moved, 'mcp.json'));

    const filePath = writeFileAt(join(moved, 'mcp.json'), JSON.stringify({ mcpServers: { existing: { command: 'other' } } }, null, 2) + '\n');
    const out = setupMcpEntries({ command, agents: ['lm-studio'], homeDir: home });
    assert.equal(out.ok, true);
    assert.equal(out.results[0].status, 'added');
    assert.equal(out.results[0].path, filePath, 'the entry goes where the pointer says the app reads');

    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.deepEqual(parsed.mcpServers.codemode, { command, args: ['--serve-mcp'] });
    assert.equal(parsed.mcpServers.codemode.type, undefined, 'LM Studio follows the Cursor notation: no transport field');
    assert.deepEqual(parsed.mcpServers.existing, { command: 'other' }, 'a server the user already had must survive');
    assert.equal(existsSync(join(home, '.lmstudio', 'mcp.json')), false, 'no file in the default directory the app does not read');
    assert.equal(describeMcpEntry({ command, targetId: 'lm-studio', homeDir: home }).status, 'ok');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: an empty or relative LM Studio pointer leaves the default home in charge', () => {
  const home = makeHome();
  try {
    const fallback = join(home, '.lmstudio', 'mcp.json');
    writeHomeFile(home, ['.lmstudio-home-pointer'], '   \n');
    assert.equal(targetPath(lmStudioSpec, home), fallback);
    writeHomeFile(home, ['.lmstudio-home-pointer'], '');
    assert.equal(targetPath(lmStudioSpec, home), fallback);
    // A relative path would resolve against the working directory, so the entry would land wherever the
    // command happened to be run from; the default home is the only safe answer.
    writeHomeFile(home, ['.lmstudio-home-pointer'], join('relative', 'lm-studio'));
    assert.equal(targetPath(lmStudioSpec, home), fallback, 'a relative pointer must not be followed');
    writeHomeFile(home, ['.lmstudio-home-pointer'], 'not a path at all');
    assert.equal(targetPath(lmStudioSpec, home), fallback, 'nor must anything that is not an absolute path');
    // Windows editors like to save UTF-8 with a byte-order mark, which would hide the path from isAbsolute
    // and drop the entry into the default directory the app does not read.
    writeHomeFile(home, ['.lmstudio-home-pointer'], '\uFEFF' + join(home, 'moved-home') + '\n');
    assert.equal(targetPath(lmStudioSpec, home), join(home, 'moved-home', 'mcp.json'), 'a BOM is not part of the path');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: Cherry Studio is reported unsupported and nothing is written for it', () => {
  const home = makeHome();
  try {
    const out = setupMcpEntries({ command, agents: ['cherry-studio'], homeDir: home });
    assert.equal(out.ok, true, 'an unsupported agent is reported, never a failed run');
    assert.equal(out.results[0].status, 'unsupported');
    assert.equal(out.results[0].written, false);
    assert.match(out.results[0].message, /Import from JSON/);
    assert.equal(existsSync(targetPath(cherrySpec, home)), false, 'its database is never created or touched');
    assert.equal(describeMcpEntry({ command, targetId: 'cherry-studio', homeDir: home }).status, 'unsupported');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: the LM Studio pointer alone is enough to detect it, before its mcp.json exists', () => {
  const home = makeHome();
  const moved = join(home, 'moved-home');
  try {
    // A moved installation that has never written mcp.json: no ~/.lmstudio and, on macOS or Linux, no
    // application-data directory either. The pointer is the only trace it left in the home.
    writeHomeFile(home, ['.lmstudio-home-pointer'], moved + '\n');
    assert.deepEqual(detectedTargets(home).map((t) => t.id), ['lm-studio']);

    const out = setupMcpEntries({ command, homeDir: home });
    assert.deepEqual(out.results.map((r) => `${r.target}:${r.status}`), ['lm-studio:created']);
    assert.equal(out.results[0].path, join(moved, 'mcp.json'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: a Jan data folder, an LM Studio home or a Cherry Studio install is enough to target them', () => {
  const home = makeHome();
  try {
    mkdirSync(join(home, 'AppData', 'Roaming', 'Jan'), { recursive: true });
    mkdirSync(join(home, '.lmstudio'), { recursive: true });
    mkdirSync(join(home, '.config', 'CherryStudio'), { recursive: true });
    assert.deepEqual(detectedTargets(home).map((t) => t.id), ['jan', 'lm-studio', 'cherry-studio']);

    const out = setupMcpEntries({ command, homeDir: home });
    assert.deepEqual(
      out.results.map((r) => `${r.target}:${r.status}`),
      ['jan:created', 'lm-studio:created', 'cherry-studio:unsupported'],
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const claudeDesktopSpec = KNOWN_MCP_TARGETS.find((t) => t.id === 'claude-desktop');
const CLAUDE_DESKTOP_TAIL = {
  win32: ['AppData', 'Roaming', 'Claude', 'claude_desktop_config.json'],
  darwin: ['Library', 'Application Support', 'Claude', 'claude_desktop_config.json'],
  linux: ['.config', 'Claude', 'claude_desktop_config.json'],
};

test('setup: claude-desktop resolves platform paths, detects install dir, and writes flat mcpServers', () => {
  const home = makeHome();
  try {
    assert.ok(claudeDesktopSpec, 'claude-desktop must be registered in KNOWN_MCP_TARGETS');
    assert.equal(targetPath(claudeDesktopSpec, home, 'win32'), join(home, ...CLAUDE_DESKTOP_TAIL.win32));
    assert.equal(targetPath(claudeDesktopSpec, home, 'darwin'), join(home, ...CLAUDE_DESKTOP_TAIL.darwin));
    assert.equal(targetPath(claudeDesktopSpec, home, 'linux'), join(home, ...CLAUDE_DESKTOP_TAIL.linux));

    const installDir = dirname(targetPath(claudeDesktopSpec, home));
    mkdirSync(installDir, { recursive: true });
    assert.deepEqual(detectedTargets(home).map((t) => t.id), ['claude-desktop']);

    const filePath = writeFileAt(
      targetPath(claudeDesktopSpec, home),
      JSON.stringify({ preferences: { theme: 'dark' }, mcpServers: { existing: { command: 'other', args: [] } } }, null, 2) + '\n',
    );
    const out = setupMcpEntries({ command, agents: ['claude-desktop'], homeDir: home });
    assert.equal(out.ok, true);
    assert.equal(out.results[0].status, 'added');
    assert.equal(out.results[0].path, filePath);

    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.deepEqual(parsed.mcpServers.codemode, { command, args: ['--serve-mcp'] });
    assert.equal(parsed.mcpServers.codemode.type, undefined);
    assert.deepEqual(parsed.mcpServers.existing, { command: 'other', args: [] });
    assert.deepEqual(parsed.preferences, { theme: 'dark' });

    assert.equal(setupMcpEntries({ command, agents: ['claude-desktop'], homeDir: home }).results[0].status, 'up-to-date');
    assert.equal(describeMcpEntry({ command, targetId: 'claude-desktop', homeDir: home }).status, 'ok');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: --direct-node writes node executable + absolute run.mjs across target shapes without commandWarning', () => {
  const home = makeHome();
  try {
    const out = setupMcpEntries({
      agents: ['jan', 'kilo-code', 'cline', 'codex'],
      homeDir: home,
      directNode: true,
    });
    assert.equal(out.ok, true);
    assert.equal(out.directNode, true);
    assert.equal(out.commandWarning, undefined, 'node executable image must not emit a batch-wrapper warning');
    assert.equal(out.entry.command, process.execPath);
    assert.deepEqual(out.entry.args, [DEFAULT_RUN_SCRIPT, '--serve-mcp']);

    const janParsed = JSON.parse(readFileSync(out.results[0].path, 'utf8'));
    assert.deepEqual(janParsed.mcpServers.codemode, { command: process.execPath, args: [DEFAULT_RUN_SCRIPT, '--serve-mcp'] });

    const kiloParsed = JSON.parse(readFileSync(out.results[1].path, 'utf8'));
    assert.deepEqual(kiloParsed.mcp.codemode, { type: 'local', command: [process.execPath, DEFAULT_RUN_SCRIPT, '--serve-mcp'] });

    const clineParsed = JSON.parse(readFileSync(out.results[2].path, 'utf8'));
    assert.deepEqual(clineParsed.mcpServers.codemode, {
      transport: { type: 'stdio', command: process.execPath, args: [DEFAULT_RUN_SCRIPT, '--serve-mcp'] },
    });

    const codexText = readFileSync(out.results[3].path, 'utf8');
    assert.ok(codexText.includes(`command = ${tq(process.execPath)}`));
    assert.ok(codexText.includes(tq(DEFAULT_RUN_SCRIPT)));

    // Idempotent on second run
    const second = setupMcpEntries({ agents: ['jan', 'codex'], homeDir: home, directNode: true });
    assert.deepEqual(second.results.map((r) => r.status), ['up-to-date', 'up-to-date']);

    // --doctor recognizes direct-node entries as ok (never differs, never commandWarning)
    const janDoc = describeMcpEntry({ targetId: 'jan', homeDir: home });
    assert.equal(janDoc.status, 'ok');
    assert.equal(janDoc.mode, 'direct-node');
    assert.equal(janDoc.commandWarning, undefined);
    const codexDoc = describeMcpEntry({ targetId: 'codex', homeDir: home });
    assert.equal(codexDoc.status, 'ok');
    assert.equal(codexDoc.mode, 'direct-node');
    assert.equal(codexDoc.commandWarning, undefined);

    // Conflict fix hint preserves --direct-node
    writeFileAt(out.results[0].path, JSON.stringify({ mcpServers: { codemode: { command: 'other', args: [] } } }, null, 2) + '\n');
    const conflict = setupMcpEntries({ agents: ['jan'], homeDir: home, directNode: true });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.results[0].status, 'conflict');
    assert.match(conflict.results[0].fix, /--direct-node --force/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: CLI --direct-node requires --setup and resolveDirectNodeEntry rejects missing script', () => {
  assert.throws(() => parseCliArgs(['--direct-node']), /--direct-node.*requires --setup/);
  assert.throws(() => parseCliArgs(['--no-direct-node']), /--no-direct-node requires --setup/);
  const parsed = parseCliArgs(['--setup', '--direct-node', '--agents', 'jan']);
  assert.equal(parsed.mode, 'setup');
  assert.equal(parsed.directNode, true);
  assert.equal(parsed.setupAgents, 'jan');
  const optedOut = parseCliArgs(['--setup', '--no-direct-node', '--agents', 'jan']);
  assert.equal(optedOut.directNode, false);

  if (process.platform === 'win32') {
    const home = makeHome();
    try {
      const defOut = setupMcpEntries({ agents: ['jan'], homeDir: home });
      assert.equal(defOut.ok, true);
      assert.equal(defOut.directNode, true);
      assert.equal(defOut.entry.command, process.execPath);
      const optOut = setupMcpEntries({ agents: ['claude'], homeDir: home, directNode: false, force: true });
      assert.equal(optOut.directNode, undefined);
      assert.equal(optOut.entry.command, 'mcp-code-mode');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  assert.throws(
    () => resolveDirectNodeEntry({ scriptPath: join(tmpdir(), 'definitely-missing-run-mjs-99999.mjs') }),
    (err) => err instanceof SetupUsageError && /npm package/.test(err.message),
  );
});

test('doctor: deduplicates repeated commandWarning strings into top-level mcpWarnings', (t) => {
  const home = makeHome();
  try {
    if (process.platform !== 'win32') {
      const report = runDoctor({ version: 'test', homeDir: home, skillsPolicy: 'off' });
      assert.equal(report.mcpWarnings, undefined, 'POSIX has no Windows batch wrappers');
      return;
    }
    const binDir = join(home, 'bin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, 'mcp-code-mode.cmd'), '@echo off\r\n');
    const prevPath = process.env.PATH;
    const prevPathext = process.env.PATHEXT;
    try {
      process.env.PATH = binDir;
      process.env.PATHEXT = '.EXE;.CMD;.BAT;.COM';
      // Configure two targets with the .cmd shim (--no-direct-node) so deduplication is exercised
      // on real configured entries (missing/missing-file entries never emit shim warnings).
      const seeded = setupMcpEntries({ agents: ['cursor', 'claude'], homeDir: home, directNode: false });
      assert.equal(seeded.ok, true);
      const report = runDoctor({ version: 'test', homeDir: home, skillsPolicy: 'off' });
      assert.ok(report.mcpWarnings && Object.keys(report.mcpWarnings).length === 1, 'identical warnings are hoisted once');
      assert.match(report.mcpWarnings.w1, /mcp-code-mode\.cmd/i);
      const warned = report.mcpEntries.filter((e) => e.commandWarningRef);
      assert.equal(warned.length, 2, 'only configured shim entries share the single warning ref');
      for (const entry of warned) {
        assert.equal(entry.commandWarningRef, 'w1');
        assert.equal(entry.commandWarning, undefined, 'full warning text is not duplicated per entry');
      }
      const unconfigured = report.mcpEntries.filter((e) => e.status === 'missing' || e.status === 'missing-file' || e.status === 'unsupported');
      for (const entry of unconfigured) {
        assert.equal(entry.commandWarningRef, undefined);
      }
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevPathext === undefined) delete process.env.PATHEXT;
      else process.env.PATHEXT = prevPathext;
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const anythingllmSpec = KNOWN_MCP_TARGETS.find((t) => t.id === 'anythingllm');
const ANYTHINGLLM_TAIL = {
  win32: ['AppData', 'Roaming', 'anythingllm-desktop', 'storage', 'plugins', 'anythingllm_mcp_servers.json'],
  darwin: ['Library', 'Application Support', 'anythingllm-desktop', 'storage', 'plugins', 'anythingllm_mcp_servers.json'],
  linux: ['.config', 'anythingllm-desktop', 'storage', 'plugins', 'anythingllm_mcp_servers.json'],
};

test('setup: anythingllm resolves platform paths, detects install dir, and writes flat mcpServers', () => {
  const home = makeHome();
  try {
    assert.ok(anythingllmSpec, 'anythingllm must be registered in KNOWN_MCP_TARGETS');
    assert.equal(targetPath(anythingllmSpec, home, 'win32'), join(home, ...ANYTHINGLLM_TAIL.win32));
    assert.equal(targetPath(anythingllmSpec, home, 'darwin'), join(home, ...ANYTHINGLLM_TAIL.darwin));
    assert.equal(targetPath(anythingllmSpec, home, 'linux'), join(home, ...ANYTHINGLLM_TAIL.linux));

    // Detection triggers on the anythingllm-desktop directory even before plugins/ exists
    const installDir = dirname(dirname(dirname(targetPath(anythingllmSpec, home))));
    mkdirSync(installDir, { recursive: true });
    assert.deepEqual(detectedTargets(home).map((t) => t.id), ['anythingllm']);

    const filePath = writeFileAt(
      targetPath(anythingllmSpec, home),
      JSON.stringify({ mcpServers: { context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] } } }, null, 2) + '\n',
    );
    const out = setupMcpEntries({ command, agents: ['anythingllm'], homeDir: home });
    assert.equal(out.ok, true);
    assert.equal(out.results[0].status, 'added');
    assert.equal(out.results[0].path, filePath);

    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.deepEqual(parsed.mcpServers.codemode, { command, args: ['--serve-mcp'] });
    assert.equal(parsed.mcpServers.codemode.type, undefined);
    assert.deepEqual(parsed.mcpServers.context7, { command: 'npx', args: ['-y', '@upstash/context7-mcp'] });

    assert.equal(setupMcpEntries({ command, agents: ['anythingllm'], homeDir: home }).results[0].status, 'up-to-date');
    assert.equal(describeMcpEntry({ command, targetId: 'anythingllm', homeDir: home }).status, 'ok');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const chatboxSpec = KNOWN_MCP_TARGETS.find((t) => t.id === 'chatbox');
const CHATBOX_TAIL = {
  win32: ['AppData', 'Roaming', 'xyz.chatboxapp.app', 'config.json'],
  darwin: ['Library', 'Application Support', 'xyz.chatboxapp.app', 'config.json'],
  linux: ['.config', 'xyz.chatboxapp.app', 'config.json'],
};
const chatboxServer = (parsed, name = 'codemode') => parsed.settings.mcp.servers.find((s) => s.name === name);

test('setup: Chatbox writes settings.mcp.servers as an array, idempotently and with a stable id', () => {
  const home = makeHome();
  try {
    assert.ok(chatboxSpec, 'chatbox must be registered in KNOWN_MCP_TARGETS');
    assert.equal(targetPath(chatboxSpec, home, 'win32'), join(home, ...CHATBOX_TAIL.win32));
    assert.equal(targetPath(chatboxSpec, home, 'darwin'), join(home, ...CHATBOX_TAIL.darwin));
    assert.equal(targetPath(chatboxSpec, home, 'linux'), join(home, ...CHATBOX_TAIL.linux));

    const out = setupMcpEntries({ command, agents: ['chatbox'], homeDir: home });
    assert.equal(out.ok, true, out.results[0].message ?? '');
    assert.equal(out.results[0].status, 'created');
    const filePath = targetPath(chatboxSpec, home);
    assert.equal(out.results[0].path, filePath);

    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.equal(Array.isArray(parsed.settings.mcp.servers), true, 'Chatbox keeps an array, not a server map');
    assert.equal(parsed.settings.mcp.servers.length, 1);
    const codemode = chatboxServer(parsed);
    assert.equal(codemode.name, 'codemode');
    assert.equal(codemode.enabled, true);
    assert.equal(typeof codemode.id, 'string');
    assert.ok(codemode.id.length >= 8);
    assert.deepEqual(codemode.transport, { type: 'stdio', command, args: ['--serve-mcp'] }, 'no shell is involved, so the transport carries command + args');

    const before = readFileSync(filePath, 'utf8');
    const second = setupMcpEntries({ command, agents: ['chatbox'], homeDir: home });
    assert.equal(second.results[0].status, 'up-to-date');
    assert.equal(readFileSync(filePath, 'utf8'), before, 'an up-to-date entry must not rewrite the file');
    assert.equal(chatboxServer(JSON.parse(before)).id, codemode.id, 'the app id survives a refresh');
    assert.equal(describeMcpEntry({ command, targetId: 'chatbox', homeDir: home }).status, 'ok');

    mkdirSync(dirname(filePath), { recursive: true });
    assert.deepEqual(detectedTargets(home).map((t) => t.id), ['chatbox']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: Chatbox keeps foreign servers, user keys and a switched-off codemode; --force keeps its id', () => {
  const home = makeHome();
  try {
    const other = { id: 'keep-1', name: 'other', enabled: true, transport: { type: 'stdio', command: 'other', args: ['--x'] } };
    const original = JSON.stringify({
      settings: {
        theme: 'dark',
        mcp: {
          servers: [other, { id: 'off-1', name: 'codemode', enabled: false, transport: { type: 'stdio', command: '/old', args: [] } }],
          enabledBuiltinServers: ['fetch'],
        },
      },
      windowState: { width: 1 },
    }, null, 2) + '\n';
    const filePath = writeFileAt(targetPath(chatboxSpec, home), original);

    const blocked = setupMcpEntries({ command, agents: ['chatbox'], homeDir: home });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.results[0].status, 'conflict');
    assert.match(blocked.results[0].fix, /--force/);
    assert.equal(readFileSync(filePath, 'utf8'), original, 'a conflict must leave the file untouched');

    const forced = setupMcpEntries({ command, agents: ['chatbox'], homeDir: home, force: true });
    assert.equal(forced.ok, true, forced.results[0].message ?? '');
    assert.equal(forced.results[0].status, 'updated');
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    const codemode = chatboxServer(parsed);
    assert.equal(codemode.id, 'off-1', 'the app id is the app key, not something --force should churn');
    assert.equal(codemode.enabled, false, 'enabled is the user on/off switch, not part of the entry identity');
    assert.deepEqual(codemode.transport, { type: 'stdio', command, args: ['--serve-mcp'] });
    assert.deepEqual(parsed.settings.mcp.servers.find((s) => s.name === 'other'), other);
    assert.deepEqual(parsed.settings.mcp.enabledBuiltinServers, ['fetch']);
    assert.equal(parsed.settings.theme, 'dark');
    assert.deepEqual(parsed.windowState, { width: 1 });

    assert.equal(describeMcpEntry({ command, targetId: 'chatbox', homeDir: home }).status, 'ok', 'a switched-off entry is still a correct entry');
    assert.equal(setupMcpEntries({ command, agents: ['chatbox'], homeDir: home }).results[0].status, 'up-to-date');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: Chatbox --direct-node writes node plus the absolute script, and --doctor recognises it', () => {
  const home = makeHome();
  try {
    const direct = resolveDirectNodeEntry();
    const out = setupMcpEntries({ agents: ['chatbox'], homeDir: home, directNode: true });
    assert.equal(out.ok, true, out.results[0].message ?? '');
    const parsed = JSON.parse(readFileSync(targetPath(chatboxSpec, home), 'utf8'));
    const transport = chatboxServer(parsed).transport;
    assert.equal(transport.command, direct.command);
    assert.deepEqual(transport.args, direct.args, 'a host that spawns without a shell needs node, not the .cmd shim');
    const described = describeMcpEntry({ targetId: 'chatbox', homeDir: home });
    assert.equal(described.status, 'ok');
    assert.equal(described.mode, 'direct-node');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup: Chatbox refuses a path that is not the expected array and leaves the file untouched', () => {
  const home = makeHome();
  try {
    const original = JSON.stringify({ settings: { mcp: { servers: { codemode: {} } } } }, null, 2) + '\n';
    const filePath = writeFileAt(targetPath(chatboxSpec, home), original);
    const out = setupMcpEntries({ command, agents: ['chatbox'], homeDir: home });
    assert.equal(out.ok, false);
    assert.equal(out.results[0].status, 'unparseable');
    assert.match(out.results[0].message, /settings\.mcp\.servers is not an array/);
    assert.equal(readFileSync(filePath, 'utf8'), original);
    assert.equal(describeMcpEntry({ command, targetId: 'chatbox', homeDir: home }).status, 'unparseable');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('describeMcpEntry: Chatbox reports missing-file, missing and differs without writing', () => {
  const home = makeHome();
  try {
    assert.equal(describeMcpEntry({ command, targetId: 'chatbox', homeDir: home }).status, 'missing-file');
    writeFileAt(targetPath(chatboxSpec, home), JSON.stringify({ settings: { mcp: { servers: [] } } }, null, 2) + '\n');
    assert.equal(describeMcpEntry({ command, targetId: 'chatbox', homeDir: home }).status, 'missing');
    const filePath = targetPath(chatboxSpec, home);
    writeFileAt(filePath, JSON.stringify({ settings: { mcp: { servers: [{ id: 'x', name: 'codemode', enabled: true, transport: { type: 'stdio', command: '/old', args: [] } }] } } }, null, 2) + '\n');
    const differs = describeMcpEntry({ command, targetId: 'chatbox', homeDir: home });
    assert.equal(differs.status, 'differs');
    assert.match(differs.fix, /--force$/);
    assert.equal(readFileSync(filePath, 'utf8').includes('/old'), true);

    // Non-array transport.args must not be coerced to [] and falsely treated as matching.
    writeFileAt(filePath, JSON.stringify({ settings: { mcp: { servers: [{ id: 'x', name: 'codemode', enabled: true, transport: { type: 'stdio', command, args: null } }] } } }, null, 2) + '\n');
    assert.equal(describeMcpEntry({ command, args: [], targetId: 'chatbox', homeDir: home }).status, 'differs');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setupMcpEntries and describeMcpEntry support --sandbox quickjs on JSON, TOML, and direct-node', () => {
  const home = makeHome();
  try {
    // 1. JSON + TOML + Chatbox with default command + sandbox: 'quickjs'
    const res = setupMcpEntries({
      agents: 'claude,codex,chatbox',
      homeDir: home,
      command,
      sandbox: 'quickjs',
    });
    assert.equal(res.ok, true);
    assert.equal(res.sandbox, 'quickjs');
    assert.deepEqual(res.entry.args, ['--serve-mcp', '--sandbox', 'quickjs']);

    const claudeDesc = describeMcpEntry({ command, targetId: 'claude', homeDir: home });
    assert.equal(claudeDesc.status, 'ok');
    assert.equal(claudeDesc.sandbox, 'quickjs');

    const codexDesc = describeMcpEntry({ command, targetId: 'codex', homeDir: home });
    assert.equal(codexDesc.status, 'ok');
    assert.equal(codexDesc.sandbox, 'quickjs');

    const chatboxDesc = describeMcpEntry({ command, targetId: 'chatbox', homeDir: home });
    assert.equal(chatboxDesc.status, 'ok');
    assert.equal(chatboxDesc.sandbox, 'quickjs');

    // 2. directNode: true + sandbox: 'quickjs' (JSON + Chatbox)
    const dnRes = setupMcpEntries({
      agents: 'claude,chatbox',
      homeDir: home,
      directNode: true,
      sandbox: 'quickjs',
      force: true,
    });
    assert.equal(dnRes.ok, true);
    assert.equal(dnRes.sandbox, 'quickjs');
    assert.equal(dnRes.directNode, true);
    assert.deepEqual(dnRes.entry.args.slice(1), ['--serve-mcp', '--sandbox', 'quickjs']);

    const dnDesc = describeMcpEntry({ targetId: 'claude', homeDir: home });
    assert.equal(dnDesc.status, 'ok');
    assert.equal(dnDesc.mode, 'direct-node');
    assert.equal(dnDesc.sandbox, 'quickjs');

    const dnChatboxDesc = describeMcpEntry({ targetId: 'chatbox', homeDir: home });
    assert.equal(dnChatboxDesc.status, 'ok');
    assert.equal(dnChatboxDesc.mode, 'direct-node');
    assert.equal(dnChatboxDesc.sandbox, 'quickjs');

    // 3. Custom args with sandbox: 'quickjs' does not inject --sandbox quickjs or report sandbox: 'quickjs'
    const customRes = setupMcpEntries({
      agents: 'claude',
      homeDir: home,
      command,
      args: ['--serve-mcp', '--allow-tools', 'mcp.a.*'],
      sandbox: 'quickjs',
      force: true,
    });
    assert.equal(customRes.ok, true);
    assert.equal(customRes.sandbox, undefined);
    assert.deepEqual(customRes.entry.args, ['--serve-mcp', '--allow-tools', 'mcp.a.*']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('describeMcpEntry: codex (TOML) includes commandResolved across missing, ok, and differs', async () => {
  const { describeMcpEntry, setupMcpEntries } = await import('../src/setup.mjs');
  const home = mkdtempSync(join(tmpdir(), 'cm-setup-toml-'));
  try {
    const codexDir = join(home, '.codex');
    mkdirSync(codexDir, { recursive: true });
    const tomlPath = join(codexDir, 'config.toml');
    writeFileSync(tomlPath, '# empty\n', 'utf8');

    const command = process.execPath;
    const missing = describeMcpEntry({ targetId: 'codex', homeDir: home, command });
    assert.equal(missing.status, 'missing');
    assert.equal(missing.commandResolved, true);

    setupMcpEntries({ agents: 'codex', homeDir: home, command });
    const okEntry = describeMcpEntry({ targetId: 'codex', homeDir: home, command });
    assert.equal(okEntry.status, 'ok');
    assert.equal(okEntry.commandResolved, true);

    writeFileSync(tomlPath, '[mcp_servers.codemode]\ncommand = "other-cmd"\nargs = []\n', 'utf8');
    const differs = describeMcpEntry({ targetId: 'codex', homeDir: home, command });
    assert.equal(differs.status, 'differs');
    assert.equal(differs.commandResolved, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
