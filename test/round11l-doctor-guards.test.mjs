// Ronda 11L / T4 (S5, S6): --doctor reports the recipe guard installed per harness.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDoctor, projectCompactDoctor } from '../src/doctor.mjs';
import { setupMcpEntries } from '../src/setup.mjs';
import { renderGuardExtensionSource } from '../src/pi-extension.mjs';

function sandbox() {
  const home = mkdtempSync(join(tmpdir(), 'cm-11l-home-'));
  const cwd = mkdtempSync(join(tmpdir(), 'cm-11l-cwd-'));
  const outDir = mkdtempSync(join(tmpdir(), 'cm-11l-spill-'));
  return {
    home, cwd,
    doctor: () => runDoctor({
      version: '2.30.0',
      homeDir: home,
      cwd,
      outDir: { outDir, isManagedDefault: false },
      env: {},
      skillsPolicy: 'off',
    }),
    cleanup: () => {
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
      rmSync(outDir, { recursive: true, force: true });
    },
  };
}

test('doctor omits guards for harnesses that are not installed', () => {
  const s = sandbox();
  try {
    const report = s.doctor();
    assert.equal(report.guards.pi, null);
    assert.equal(report.guards['gentle-shell'], null);
    assert.equal(report.shellHooks.cursor, null);
    const codes = (report.warnings ?? []).map((w) => w.code);
    assert.equal(codes.includes('GUARD_NOT_INSTALLED'), false);
  } finally {
    s.cleanup();
  }
});

test('doctor flags a Pi harness without the guard, then verifies it once installed', () => {
  const s = sandbox();
  try {
    mkdirSync(join(s.home, '.pi', 'agent'), { recursive: true });
    const missing = s.doctor();
    assert.equal(missing.guards.pi.status, 'not-installed');
    assert.equal(missing.guards.pi.installed, false);
    assert.equal(missing.guards.pi.enabled, false);
    assert.equal(missing.guards.pi.path, join(s.home, '.pi', 'agent', 'extensions', 'mcp-code-mode-guard.js'));
    assert.equal(missing.guards.pi.expectedPath, missing.guards.pi.path);
    const warn = (missing.warnings ?? []).find((w) => w.code === 'GUARD_NOT_INSTALLED');
    assert.ok(warn, 'GUARD_NOT_INSTALLED warning expected');
    assert.equal(warn.target, 'pi');
    assert.equal(warn.fix, 'mcp-code-mode --setup --guards-only --agents pi');
    assert.equal(projectCompactDoctor(missing).guards.pi, 'not-installed');

    setupMcpEntries({ agents: ['pi'], homeDir: s.home, force: true });
    const installed = s.doctor();
    assert.equal(installed.guards.pi.status, 'verified');
    assert.equal(installed.guards.pi.installed, true);
    assert.equal(installed.guards.pi.enabled, true);
    assert.equal((installed.warnings ?? []).some((w) => w.code === 'GUARD_NOT_INSTALLED'), false);
    assert.equal(projectCompactDoctor(installed).guards.pi, 'verified');
  } finally {
    s.cleanup();
  }
});

test('doctor warns when the guard is advisory-only', () => {
  const s = sandbox();
  try {
    mkdirSync(join(s.home, '.gentle-shell', 'agent'), { recursive: true });
    setupMcpEntries({ agents: ['gentle-shell'], homeDir: s.home, force: true });
    writeFileSync(
      join(s.home, '.gentle-shell', 'agent', 'extensions', 'mcp-code-mode-guard.js'),
      renderGuardExtensionSource({ enforce: false, enforceMode: 'rewrite' }),
      'utf8',
    );
    const report = s.doctor();
    assert.equal(report.guards['gentle-shell'].status, 'advisory-only');
    assert.equal(report.guards['gentle-shell'].installed, true);
    assert.equal(report.guards['gentle-shell'].enabled, false);
    const warn = (report.warnings ?? []).find((w) => w.code === 'GUARD_ADVISORY_ONLY');
    assert.ok(warn, 'GUARD_ADVISORY_ONLY warning expected');
    assert.equal(warn.fix, 'mcp-code-mode --setup --guards-only --agents gentle-shell --force');
  } finally {
    s.cleanup();
  }
});

test('doctor warns when the guard extension was tampered with', () => {
  const s = sandbox();
  try {
    mkdirSync(join(s.home, '.pi', 'agent'), { recursive: true });
    setupMcpEntries({ agents: ['pi'], homeDir: s.home, force: true });
    writeFileSync(
      join(s.home, '.pi', 'agent', 'extensions', 'mcp-code-mode-guard.js'),
      renderGuardExtensionSource({ enforce: true, enforceMode: 'rewrite' }).replace('mcp-code-mode guard:', 'mcp-code-mode GUARD:'),
      'utf8',
    );
    const report = s.doctor();
    assert.equal(report.guards.pi.status, 'modified');
    assert.equal(report.guards.pi.installed, true);
    assert.equal(report.guards.pi.enabled, true, 'enabled reflects the installed config marker');
    const warn = (report.warnings ?? []).find((w) => w.code === 'GUARD_MODIFIED');
    assert.ok(warn, 'GUARD_MODIFIED warning expected');
    assert.equal(warn.fix, 'mcp-code-mode --setup --guards-only --agents pi --force');
  } finally {
    s.cleanup();
  }
});

test('doctor reports an older intact guard as outdated but keeps enabled from its config', () => {
  const s = sandbox();
  try {
    mkdirSync(join(s.home, '.pi', 'agent', 'extensions'), { recursive: true });
    const file = join(s.home, '.pi', 'agent', 'extensions', 'mcp-code-mode-guard.js');
    for (const enforce of [true, false]) {
      const current = renderGuardExtensionSource({ enforce, enforceMode: 'rewrite' });
      const lines = current.split(/\r?\n/);
      const hashIndex = lines.findIndex((line) => line.startsWith('// codemode-guard-hash '));
      const withoutHash = lines.filter((_line, i) => i !== hashIndex);
      const older = withoutHash.map((line) => (
        line.includes('// Compiled once at load time')
          ? line.replace('// Compiled once at load time', '// Compiled once at load time (older rules)')
          : line
      ));
      const hash = createHash('sha256').update(older.join('\n')).digest('hex');
      const content = [...older.slice(0, 5), `// codemode-guard-hash ${hash}`, ...older.slice(5)].join('\n');
      writeFileSync(file, content, 'utf8');
      const report = s.doctor();
      assert.equal(report.guards.pi.status, 'outdated');
      assert.equal(report.guards.pi.installed, true);
      assert.equal(report.guards.pi.enabled, enforce, `enabled must mirror enforce=${enforce}`);
      assert.equal(report.guards.pi.enforce, enforce);
      assert.equal(report.guards.pi.enforceMode, 'rewrite');
      const warn = (report.warnings ?? []).find((w) => w.code === 'GUARD_OUTDATED');
      assert.ok(warn, 'GUARD_OUTDATED warning expected');
      assert.equal(warn.fix, 'mcp-code-mode --setup --guards-only --agents pi --force');
    }
  } finally {
    s.cleanup();
  }
});

test('doctor reports a Cursor shell-hook gap without writing its config', () => {
  const s = sandbox();
  try {
    mkdirSync(join(s.home, '.cursor'), { recursive: true });
    const missing = s.doctor();
    assert.equal(missing.shellHooks.cursor.status, 'missing');
    const warn = (missing.warnings ?? []).find((w) => w.code === 'SHELL_HOOK_NOT_INSTALLED');
    assert.ok(warn, 'SHELL_HOOK_NOT_INSTALLED warning expected');
    assert.equal(warn.target, 'cursor');

    writeFileSync(join(s.home, '.cursor', 'hooks.json'), JSON.stringify({
      hooks: { beforeShellExecution: [{ command: 'mcp-code-mode --hook-eval cursor' }] },
    }), 'utf8');
    const configured = s.doctor();
    assert.equal(configured.shellHooks.cursor.status, 'verified');
    assert.equal((configured.warnings ?? []).some((w) => w.code === 'SHELL_HOOK_NOT_INSTALLED'), false);
  } finally {
    s.cleanup();
  }
});
