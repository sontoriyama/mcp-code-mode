// Tests for the official opt-in `examples/plugins/himalaya` external plugin (`himalaya-triage`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectExtraRules,
  collectPiRules,
  isUnsafeRegexSource,
  loadExternalPlugins,
} from '../src/plugin-loader.mjs';
import { classifyNoisyCommand } from '../src/recipe-rules.mjs';
import {
  classifyEnvelope,
  cleanEmailBody,
  defaultSpawnHimalaya,
  detectLanguage,
  listEnvelopesCore,
  listMailboxesCore,
  matchNoisyHimalaya,
  parseHimalayaRecipeArgs,
  piRules,
  readMessageCore,
  recipes,
  resolveDefaultMailbox,
  scanMailboxCore,
  searchEnvelopesCore,
} from '../examples/plugins/himalaya/index.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const HIMALAYA_PLUGIN_DIR = fileURLToPath(new URL('../examples/plugins/himalaya', import.meta.url));

function tempDir(prefix = 'cmc-himalaya-plugin-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanup(root) {
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}

function waitFor(predicate, timeoutMs = 5000) {
  const started = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      let ok = false;
      try {
        ok = predicate();
      } catch {
        ok = false;
      }
      if (ok) {
        resolve(true);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        resolve(false);
        return;
      }
      setTimeout(tick, 50);
    };
    tick();
  });
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function cleanEnv() {
  const env = { ...process.env };
  for (const key of [
    'MCP_CODE_MODE_PLUGIN_DIRS',
    'MCP_CODE_MODE_PI_RULES_FILE',
    'CODEMODE_SANDBOX',
    'CODEMODE_PLUGINS',
    'CODEMODE_NO_SPILL',
    'HIMALAYA_DEFAULT_MAILBOX',
  ]) {
    delete env[key];
  }
  return env;
}

test('himalaya plugin: loads cleanly via external plugin loader with readOnlyHint and safe regexes', async () => {
  const plugins = await loadExternalPlugins({ pluginDirs: [HIMALAYA_PLUGIN_DIR] });
  assert.equal(plugins.length, 1);
  assert.equal(plugins[0].name, 'himalaya');

  const expectedTools = ['mailboxes', 'list', 'search', 'read', 'scan'];
  assert.deepEqual(Object.keys(plugins[0].tools.api).sort(), expectedTools.slice().sort());
  assert.equal(plugins[0].tools.catalog.length, expectedTools.length);
  for (const entry of plugins[0].tools.catalog) {
    assert.equal(entry.annotations.readOnlyHint, true, `${entry.name} must be readOnlyHint`);
    assert.equal(entry.annotations.idempotentHint, true, `${entry.name} must be idempotentHint`);
    assert.equal(entry.annotations.openWorldHint, true, `${entry.name} must be openWorldHint`);
  }

  assert.equal(typeof plugins[0].recipes['himalaya-triage']?.run, 'function');
  assert.equal(plugins[0].rules.length, 1);
  assert.equal(plugins[0].rules[0].canRewrite, false);
  assert.equal(plugins[0].piRules.length, 1);
  for (const rule of collectPiRules(plugins)) {
    assert.equal(isUnsafeRegexSource(rule.pattern), false);
  }
});

test('himalaya plugin: resolveDefaultMailbox and parseHimalayaRecipeArgs enforce fail-closed validation', () => {
  assert.equal(resolveDefaultMailbox({}), 'INBOX');
  assert.equal(resolveDefaultMailbox({ HIMALAYA_DEFAULT_MAILBOX: 'Work/Inbox' }), 'Work/Inbox');
  assert.throws(() => resolveDefaultMailbox({ HIMALAYA_DEFAULT_MAILBOX: '--evil' }), /HIMALAYA_DEFAULT_MAILBOX/);
  assert.throws(() => resolveDefaultMailbox({ HIMALAYA_DEFAULT_MAILBOX: 'bad\nbox' }), /HIMALAYA_DEFAULT_MAILBOX/);

  const defaults = parseHimalayaRecipeArgs([], {});
  assert.deepEqual(defaults, {
    mailbox: 'INBOX',
    account: null,
    preset: 'general',
    pageSize: 50,
    readTop: 10,
    maxBodyChars: 2500,
    concurrency: 4,
    unreadOnly: false,
  });

  const parsed = parseHimalayaRecipeArgs([
    '--unread',
    '--preset', 'jobs',
    '--mailbox', 'Recruiting',
    '--account=work',
    '--read=5',
    '--page-size', '25',
    '--max-body-chars=1200',
    '--concurrency=2',
  ], {});
  assert.deepEqual(parsed, {
    mailbox: 'Recruiting',
    account: 'work',
    preset: 'jobs',
    pageSize: 25,
    readTop: 5,
    maxBodyChars: 1200,
    concurrency: 2,
    unreadOnly: true,
  });

  const badCases = [
    ['--seen'],
    ['--unknown'],
    ['--mailbox'],
    ['--mailbox', '--inject'],
    ['--account'],
    ['--account', '-x'],
    ['--preset', 'personal'],
    ['--read', '99'],
    ['--read', '-1'],
    ['--page-size', '0'],
    ['--max-body-chars', '50'],
    ['--concurrency', '10'],
    ['bad\0token'],
  ];
  for (const bad of badCases) {
    assert.throws(() => parseHimalayaRecipeArgs(bad, {}), /himalaya/, `should reject ${JSON.stringify(bad)}`);
  }
});

test('himalaya plugin: classifyEnvelope supports himalaya v3 array from, object flags, and general vs jobs presets', () => {
  // Real himalaya v3 --json shape: from is array [{ name, email }], flags is [{ raw, iana }]
  const seenReply = classifyEnvelope({
    id: '5',
    from: [{ name: 'Hiring Team', email: 'hiring@acme.example' }],
    flags: [{ raw: '\\Seen', iana: 'seen' }],
    subject: 'Feedback on Your Application - Backend Engineer',
    size: 11923,
  }, { preset: 'jobs' });
  assert.equal(seenReply.from, 'Hiring Team <hiring@acme.example>');
  assert.equal(seenReply.unread, false);
  assert.equal(seenReply.category, 'actionable');
  assert.equal(seenReply.priority, 'high');
  assert.equal(seenReply.size, 11923);

  const jobAlert = classifyEnvelope({
    id: '1',
    from: [{ name: 'Alertas de empleo de LinkedIn', email: 'jobalerts-noreply@linkedin.com' }],
    flags: [],
    subject: 'Solution Architect at ExampleCorp',
    size: 85000,
  }, { preset: 'jobs' });
  assert.equal(jobAlert.category, 'alert');
  assert.equal(jobAlert.unread, true);

  const inviteNoise = classifyEnvelope({
    id: '3',
    from: [{ name: 'LinkedIn', email: 'invitations@linkedin.com' }],
    flags: [],
    subject: 'Echa un vistazo a los contactos de Alex',
    size: 42000,
  }, { preset: 'jobs' });
  assert.equal(inviteNoise.category, 'noise');

  // Legacy object/string shapes still work
  const legacySeen = classifyEnvelope({
    id: '4',
    from: { name: 'Security', addr: 'sec@example.com' },
    flags: ['Seen'],
    subject: 'Action required: verify your domain',
  }, { preset: 'general' });
  assert.equal(legacySeen.unread, false);
  assert.equal(legacySeen.category, 'actionable');
  assert.equal(legacySeen.priority, 'high');

  // General preset stays conservative on network posts that jobs preset treats as noise
  const networkPost = {
    id: '6',
    from: [{ name: 'Colleague', email: 'colleague@example.com' }],
    flags: [],
    subject: 'Alex ha publicado contenido nuevo',
  };
  assert.equal(classifyEnvelope(networkPost, { preset: 'general' }).category, 'actionable');
  assert.equal(classifyEnvelope(networkPost, { preset: 'jobs' }).category, 'noise');
});

test('himalaya plugin: HTML stripping is linear on malformed repeated delimiters and still removes tags', () => {
  const repeated = '<'.repeat(120_000);
  const started = Date.now();
  const cleaned = cleanEmailBody('', repeated, 1000);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2000, `repeated '<' input took ${elapsed}ms (expected linear)`);
  assert.equal(cleaned.truncated, true);
  assert.ok(cleaned.text.startsWith('<<<'), 'malformed delimiters must be preserved literally');

  const malformed = cleanEmailBody('', '<p>Hello <b world', 1000);
  assert.match(malformed.text, /Hello/);
  const wellFormed = cleanEmailBody('', '<p>Hello <b>world</b></p>', 1000);
  assert.match(wellFormed.text, /Hello\s+world/);
});

test('himalaya plugin: decorative dividers keep actionable content unless a quoted-history or footer marker follows', () => {
  const dividerOnly = 'Hello,\n------------------------\nPlease attend the interview at 10 AM tomorrow.';
  const kept = cleanEmailBody(dividerOnly, '', 1000);
  assert.equal(kept.stoppedAtFooter, false);
  assert.match(kept.text, /Hello,/);
  assert.match(kept.text, /Please attend the interview at 10 AM tomorrow\./);

  const withHistory = 'Hello,\n------------------------\nOn Mon, Dec 28, 2026 Someone wrote:\n> old text';
  const stopped = cleanEmailBody(withHistory, '', 1000);
  assert.equal(stopped.stoppedAtFooter, true);
  assert.match(stopped.text, /Hello,/);
  assert.doesNotMatch(stopped.text, /old text/);

  const withFooter = 'Hello,\n------------------------\nEste email est\u00e1 dirigido a Ejemplo.';
  const footer = cleanEmailBody(withFooter, '', 1000);
  assert.equal(footer.stoppedAtFooter, true);
  assert.doesNotMatch(footer.text, /Este email est\u00e1 dirigido/);
});

test('himalaya plugin: cleanEmailBody strips HTML, quoted replies, EN/ES footers, and compacts tracking URLs', () => {
  const rawHtml = `
    <html><head><style>.x{color:red}</style></head>
    <body>
      <p>Hi there,</p>
      <p>We would love to schedule a technical interview for the Senior Engineer role.</p>
      <p>Book here: https://calendly.com/acme-recruiting/30min?utm_source=linkedin&utm_medium=email&utm_campaign=very_long_tracking_token_1234567890abcdef1234567890</p>
      <p>On Mon, Dec 28, 2026 at 10:00 AM Someone wrote:</p>
      <p>&gt; Previous quoted thread content that should be stripped</p>
      <p>This email was intended for Example User.</p>
    </body></html>
  `;
  const cleaned = cleanEmailBody('', rawHtml, 1000);
  assert.match(cleaned.text, /schedule a technical interview/);
  assert.match(cleaned.text, /\[link: calendly\.com\/acme-recruiting\/30min\.\.\.\]/);
  assert.doesNotMatch(cleaned.text, /Previous quoted thread/);
  assert.doesNotMatch(cleaned.text, /This email was intended/);
  assert.equal(cleaned.truncated, false);

  // Spanish footers, leading decorative dividers, and hex HTML entities
  const spanishMail = [
    '------------------------',
    'Hola,',
    'Nos gustaría agendar una entrevista técnica esta semana.',
    '------------------------',
    'Este email está dirigido a Ejemplo.',
    'Estás recibiendo emails de LinkedIn.',
    'Recibes extractos de mensajes.',
  ].join('\n');
  const cleanedEs = cleanEmailBody(spanishMail, '', 1000);
  assert.match(cleanedEs.text, /entrevista técnica/);
  assert.equal(cleanedEs.stoppedAtFooter, true);
  assert.doesNotMatch(cleanedEs.text, /Este email está dirigido/);
  assert.doesNotMatch(cleanedEs.text, /Estás recibiendo emails/);

  const hexHtml = '<p>We&#x27;d love to chat &#x2014; let&#x27;s schedule!</p>';
  const cleanedHex = cleanEmailBody('', hexHtml, 1000);
  assert.match(cleanedHex.text, /We'd love to chat — let's schedule!/);
  assert.equal(cleanedHex.stoppedAtFooter, false);

  // HTML fallback when text/plain is only a short stub
  const stubHtml = `<html><body><p>We reviewed your profile and invite you to a 45-minute technical interview next Tuesday.</p>${' '.repeat(160)}</body></html>`;
  const fallback = cleanEmailBody('View this email in your browser', stubHtml, 1000);
  assert.match(fallback.text, /45-minute technical interview/);
  assert.ok(fallback.originalChars > fallback.cleanedChars);

  assert.equal(detectLanguage('Thank you for your application. We would like to schedule an interview with our team.'), 'en');
  assert.equal(detectLanguage('Gracias por tu candidatura. Queremos agendar una entrevista con el equipo.'), 'es');
  assert.equal(detectLanguage('12345'), 'unknown');
});

test('himalaya plugin: default mailbox resolves only when no explicit --mailbox is supplied', () => {
  const badEnv = { HIMALAYA_DEFAULT_MAILBOX: '--bad' };
  assert.equal(parseHimalayaRecipeArgs(['--mailbox', 'INBOX'], badEnv).mailbox, 'INBOX');
  assert.equal(parseHimalayaRecipeArgs(['--mailbox=Recruiting'], badEnv).mailbox, 'Recruiting');
  assert.throws(() => parseHimalayaRecipeArgs([], badEnv), /HIMALAYA_DEFAULT_MAILBOX/);
  assert.throws(() => parseHimalayaRecipeArgs(['--unread'], badEnv), /HIMALAYA_DEFAULT_MAILBOX/);
});

test('himalaya plugin: cancelled spawn terminates the whole process tree', async () => {
  const scratch = tempDir('cmc-himalaya-tree-');
  const pidFile = join(scratch, 'grandchild.pid');
  const script = [
    'const { spawn } = require(\'node:child_process\');',
    'const fs = require(\'node:fs\');',
    'const grand = spawn(process.execPath, [\'-e\', \'setInterval(() => {}, 1000)\'], { stdio: \'ignore\' });',
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(grand.pid));`,
    'setInterval(() => {}, 1000);',
  ].join('\n');
  let grandPid = null;
  const controller = new AbortController();
  try {
    const outcomePromise = defaultSpawnHimalaya(process.execPath, ['-e', script], {
      cwd: scratch,
      signal: controller.signal,
      timeoutMs: 30_000,
    });
    const wrote = await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '');
    assert.equal(wrote, true, 'grandchild pid file should be written');
    grandPid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(isPidAlive(grandPid), 'grandchild should be running before cancellation');
    controller.abort();
    const outcome = await outcomePromise;
    assert.notEqual(outcome.exitCode, 0);
    const gone = await waitFor(() => !isPidAlive(grandPid), 4000);
    assert.equal(gone, true, 'grandchild must be terminated with the process tree');
  } finally {
    if (grandPid && isPidAlive(grandPid)) {
      try {
        process.kill(grandPid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
    cleanup(scratch);
  }
});

test('himalaya plugin: host interrupt stops queued reads and returns non-success', async () => {
  const reads = [];
  const hostInterrupt = { signal: null };
  const fakeSpawn = async (_cmd, args) => {
    if (args.includes('envelope') && args.includes('list')) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          envelopes: [
            { id: '1', date: '2026-12-28', from: [{ name: 'A', email: 'a@example.com' }], subject: 'First interview', flags: [] },
            { id: '2', date: '2026-12-28', from: [{ name: 'B', email: 'b@example.com' }], subject: 'Second interview', flags: [] },
            { id: '3', date: '2026-12-28', from: [{ name: 'C', email: 'c@example.com' }], subject: 'Third interview', flags: [] },
          ],
        }),
        stderr: '',
        truncated: false,
      };
    }
    if (args.includes('message') && args.includes('read')) {
      const id = args[args.length - 1];
      reads.push(id);
      hostInterrupt.signal = 'SIGINT';
      return {
        exitCode: 0,
        stdout: JSON.stringify({ envelope: { id, subject: id, flags: [] }, text: `body ${id}` }),
        stderr: '',
        truncated: false,
      };
    }
    throw new Error(`unexpected spawn: ${args.join(' ')}`);
  };
  const ctx = {
    operands: [],
    command: ['--read', '3', '--concurrency', '1', '--mailbox', 'INBOX'],
    signal: null,
    hostInterrupt,
    spawnFn: fakeSpawn,
    scrubFn: (t) => String(t ?? ''),
    noSpill: true,
    runAudited: async (_label, _input, invoke) => invoke(),
    spillFullOutput: async () => ({ path: null }),
  };
  const { exitCode, payload } = await recipes['himalaya-triage'].run(ctx);
  assert.notEqual(exitCode, 0);
  assert.equal(payload.ok, false);
  assert.deepEqual(reads, ['1'], 'queued reads must stop after the host interrupt');
});

test('himalaya plugin: core operations validate inputs, never pass --seen, and compute skippedBytes', async () => {
  const calls = [];
  const fakeExec = async (args, opts) => {
    calls.push({ args, account: opts?.account ?? null });
    if (args[0] === 'mailbox' && args[1] === 'list') {
      return { exitCode: 0, data: [{ name: 'INBOX' }, { name: 'Archive', desc: 'Archived' }] };
    }
    if (args[0] === 'envelope' && args[1] === 'list') {
      return {
        exitCode: 0,
        data: {
          envelopes: [
            { id: '10', date: '2026-12-28', from: [{ name: 'LinkedIn', email: 'invitations@linkedin.com' }], subject: '5 people viewed your profile', flags: [], size: 50000 },
            { id: '11', date: '2026-12-28', from: [{ name: 'LinkedIn', email: 'jobalerts-noreply@linkedin.com' }], subject: 'Alertas de empleo: 10 nuevos puestos', flags: [], size: 80000 },
            { id: '12', date: '2026-12-28', from: [{ name: 'Jane Recruiter', email: 'jane@company.example' }], subject: 'Next steps: Technical interview', flags: [], size: 25000 },
            { id: '13', date: '2026-12-27', from: [{ name: 'HR Team', email: 'hr@empresa.example' }], subject: 'Confirmación recibida', flags: [{ raw: '\\Seen', iana: 'seen' }], size: 12000 },
          ],
          nextPage: null,
          errors: [],
        },
      };
    }
    if (args[0] === 'envelope' && args[1] === 'search') {
      assert.equal(args[args.length - 2], '--');
      return {
        exitCode: 0,
        data: {
          envelopes: [
            { id: '12', date: '2026-12-28', from: [{ name: 'Jane Recruiter', email: 'jane@company.example' }], subject: 'Next steps: Technical interview', flags: [] },
          ],
        },
      };
    }
    if (args[0] === 'message' && args[1] === 'read') {
      assert.equal(args.includes('--seen'), false, 'must never mark messages as seen');
      assert.equal(args[args.length - 2], '--');
      const id = args[args.length - 1];
      return {
        exitCode: 0,
        data: {
          envelope: { id, subject: id === '12' ? 'Next steps: Technical interview' : 'Confirmación recibida', flags: [] },
          text: id === '12'
            ? 'Hello! Please share your availability for a technical interview.\n\nOn Sun wrote:\n> old text'
            : 'Hola, hemos recibido tu CV para el puesto.',
          parts: id === '12' ? [{ id: '2', role: 'attachment', filename: 'challenge.pdf', type: 'application/pdf', size: 42000 }] : [],
        },
      };
    }
    throw new Error(`unexpected args: ${args.join(' ')}`);
  };

  const boxes = await listMailboxesCore({ account: 'work' }, { execFn: fakeExec });
  assert.equal(boxes.total, 2);
  assert.equal(boxes.account, 'work');

  const searchRes = await searchEnvelopesCore({ query: 'is:unread interview', sort: 'newest-first' }, { execFn: fakeExec, env: {} });
  assert.equal(searchRes.mailbox, 'INBOX');
  assert.equal(searchRes.results.length, 1);

  const scanRes = await scanMailboxCore({ preset: 'jobs', readTop: 5, concurrency: 2 }, { execFn: fakeExec, env: {} });
  assert.equal(scanRes.mailbox, 'INBOX');
  assert.equal(scanRes.preset, 'jobs');
  assert.equal(scanRes.counts.skippedNoise, 1);
  assert.equal(scanRes.counts.alerts, 1);
  assert.equal(scanRes.counts.actionable, 2);
  assert.equal(scanRes.counts.highPriority, 1);
  assert.equal(scanRes.counts.readInDetail, 2);
  assert.equal(scanRes.savings.skippedBytes, 130000);
  assert.ok(scanRes.savings.approxTokensSaved >= 32500);
  assert.equal(scanRes.actionable[0].id, '12');
  assert.equal(scanRes.actionable[0].attachments[0].filename, 'challenge.pdf');

  // Input validation rejects non-objects and flag injections
  await assert.rejects(() => listEnvelopesCore('bad', { execFn: fakeExec }), /input must be an object/);
  await assert.rejects(() => searchEnvelopesCore({ query: '--flag' }, { execFn: fakeExec }), /must not start with/);
  await assert.rejects(() => searchEnvelopesCore({ query: 'test', sort: 'invalid' }, { execFn: fakeExec }), /unsupported sort/);
  await assert.rejects(() => readMessageCore({ id: '--seen' }, { execFn: fakeExec }), /invalid message id/);
});

test('himalaya plugin: himalaya-triage recipe scrubs secrets, spills cleaned bodies, and tolerates exit code 3', async () => {
  const spillDir = tempDir('cmc-himalaya-spill-');
  const spillCalls = [];
  try {
    const fakeSpawn = async (cmd, args) => {
      assert.equal(cmd, 'himalaya');
      assert.equal(args[0], '--json');
      if (args.includes('envelope') && args.includes('list')) {
        // Exit code 3 = partial listing error with valid JSON
        return {
          exitCode: 3,
          stdout: JSON.stringify({
            envelopes: [
              {
                id: '42',
                date: '2026-12-28',
                from: [{ name: 'Recruiter', email: 'recruiter@example.com' }],
                subject: 'Interview token=SECRET123',
                flags: [],
                size: 8000,
              },
            ],
            errors: ['partial warning token=SECRET123'],
          }),
          stderr: '',
          truncated: false,
        };
      }
      if (args.includes('message') && args.includes('read')) {
        assert.equal(args.includes('--seen'), false);
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            envelope: { id: '42', subject: 'Interview token=SECRET123', flags: [] },
            text: 'Please join the call with token=SECRET123.',
            parts: [{ id: '1', role: 'attachment', filename: 'SECRET123.pdf', type: 'application/pdf', size: 1024 }],
          }),
          stderr: '',
          truncated: false,
        };
      }
      throw new Error(`unexpected spawn: ${args.join(' ')}`);
    };

    const scrubFn = (t) => String(t ?? '').replace(/SECRET123/g, '[redacted]');
    const ctx = {
      operands: [],
      command: ['--preset', 'jobs', '--mailbox', 'INBOX', '--unread'],
      cwd: spillDir,
      signal: null,
      spawnFn: fakeSpawn,
      scrubFn,
      spillDir,
      redact: true,
      patterns: [],
      noSpill: false,
      runAudited: async (_label, _input, invoke) => invoke(),
      spillFullOutput: async (opts) => {
        spillCalls.push(opts);
        const outPath = join(spillDir, 'himalaya-triage.txt');
        const { writeFileSync } = await import('node:fs');
        writeFileSync(outPath, scrubFn(opts.text), 'utf8');
        return { path: outPath, bytes: opts.text.length };
      },
    };

    const { exitCode, payload } = await recipes['himalaya-triage'].run(ctx);
    assert.equal(exitCode, 0);
    assert.equal(payload.ok, true);
    assert.equal(payload.recipe, 'himalaya-triage');
    assert.equal(payload.mailbox, 'INBOX');
    assert.equal(payload.preset, 'jobs');
    assert.equal(payload.actionable.length, 1);
    assert.equal(payload.actionable[0].subject, 'Interview token=[redacted]');
    assert.match(payload.actionable[0].body, /\[redacted\]/);
    assert.doesNotMatch(payload.actionable[0].body, /SECRET123/);
    assert.equal(payload.actionable[0].attachments[0].filename, '[redacted].pdf');
    assert.equal(payload.errors[0], 'partial warning token=[redacted]');
    assert.equal(spillCalls.length, 1);
    assert.doesNotMatch(spillCalls[0].text, /SECRET123/, 'fullDump must be pre-scrubbed before spillFullOutput');
    assert.ok(payload.spill?.path && existsSync(payload.spill.path));
    assert.doesNotMatch(readFileSync(payload.spill.path, 'utf8'), /SECRET123/);
  } finally {
    cleanup(spillDir);
  }
});

test('himalaya plugin: himalaya-triage spills the full cleaned body while inline preview stays capped', async () => {
  const spillDir = tempDir('cmc-himalaya-spill-full-');
  const spillCalls = [];
  try {
    const longBody = `${'A'.repeat(400)}TAIL_MARKER_XYZ${'B'.repeat(200)}`;
    const fakeSpawn = async (_cmd, args) => {
      if (args.includes('envelope') && args.includes('list')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            envelopes: [
              { id: '7', date: '2026-12-28', from: [{ name: 'Recruiter', email: 'r@example.com' }], subject: 'Long interview email', flags: [] },
            ],
          }),
          stderr: '',
          truncated: false,
        };
      }
      if (args.includes('message') && args.includes('read')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            envelope: { id: '7', subject: 'Long interview email', flags: [] },
            text: longBody,
          }),
          stderr: '',
          truncated: false,
        };
      }
      throw new Error(`unexpected spawn: ${args.join(' ')}`);
    };
    const ctx = {
      operands: [],
      command: ['--max-body-chars', '100', '--mailbox', 'INBOX'],
      cwd: spillDir,
      signal: null,
      spawnFn: fakeSpawn,
      scrubFn: (t) => String(t ?? ''),
      spillDir,
      redact: false,
      patterns: [],
      noSpill: false,
      runAudited: async (_label, _input, invoke) => invoke(),
      spillFullOutput: async (opts) => {
        spillCalls.push(opts);
        return { path: null, bytes: opts.text.length };
      },
    };
    const { exitCode, payload } = await recipes['himalaya-triage'].run(ctx);
    assert.equal(exitCode, 0);
    const inlineBody = payload.actionable[0].body;
    assert.ok(inlineBody.length <= 104, `inline preview should stay capped, got ${inlineBody.length} chars`);
    assert.doesNotMatch(inlineBody, /TAIL_MARKER_XYZ/);
    assert.equal(payload.actionable[0].bodyStats.cleanedChars, longBody.length);
    assert.equal(spillCalls.length, 1);
    assert.match(spillCalls[0].text, /TAIL_MARKER_XYZ/, 'spill must carry the full cleaned body');
  } finally {
    cleanup(spillDir);
  }
});

test('himalaya plugin: rules and piRules match noisy read commands conservatively with canRewrite: false', async () => {
  const plugins = await loadExternalPlugins({ pluginDirs: [HIMALAYA_PLUGIN_DIR] });
  const extraRules = collectExtraRules(plugins);

  for (const noisy of [
    'himalaya envelope list',
    'himalaya envelope list -m INBOX -s 50',
    'himalaya envelope search is:unread',
    'himalaya message read 42',
  ]) {
    const match = classifyNoisyCommand(noisy, { extraRules });
    assert.equal(match?.recipe, 'himalaya-triage', `expected match for ${noisy}`);
    assert.equal(match?.canRewrite, false, `must not auto-rewrite ${noisy}`);
  }

  for (const nonNoisy of [
    'himalaya mailbox list',
    'himalaya message send',
    'himalaya envelope list --help',
    'himalaya message read -h',
    'himalaya --version',
    'git status --short',
  ]) {
    assert.equal(classifyNoisyCommand(nonNoisy, { extraRules }), null, `should not match ${nonNoisy}`);
    assert.equal(matchNoisyHimalaya(nonNoisy), null);
  }

  const piRe = new RegExp(piRules[0].pattern, piRules[0].flags || '');
  assert.equal(piRe.test('himalaya envelope list'), true);
  assert.equal(piRe.test('himalaya envelope search is:unread'), true);
  assert.equal(piRe.test('himalaya message read 12'), true);
  assert.equal(piRe.test('himalaya envelope list --help'), false);
  assert.equal(piRe.test('himalaya message read -h'), false);
  assert.equal(piRe.test('himalaya mailbox list'), false);
  assert.equal(piRe.test('himalaya message send'), false);
});

test('himalaya plugin: CLI loads recipe help, rejects disallowed flags, and exposes tools.himalaya in -e', () => {
  const helpRes = spawnSync(
    process.execPath,
    [CLI, '--plugin-dir', HIMALAYA_PLUGIN_DIR, 'himalaya-triage', '--help'],
    { encoding: 'utf8', env: cleanEnv(), timeout: 60000 },
  );
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /himalaya-triage/);
  assert.match(helpRes.stdout, /--preset <general\|jobs>/);

  const badFlag = spawnSync(
    process.execPath,
    [CLI, '--plugin-dir', HIMALAYA_PLUGIN_DIR, 'himalaya-triage', '--', '--seen'],
    { encoding: 'utf8', env: cleanEnv(), timeout: 60000 },
  );
  assert.notEqual(badFlag.status, 0);

  const toolCheck = spawnSync(
    process.execPath,
    [
      CLI,
      '--plugin-dir',
      HIMALAYA_PLUGIN_DIR,
      '-e',
      [
        'const keys = Object.keys(tools.himalaya).sort();',
        'let rejected = false;',
        'try { await tools.himalaya.read({ id: "--seen" }); } catch (e) { rejected = /invalid message id/.test(e.message); }',
        'return { keys, rejected };',
      ].join('\n'),
    ],
    { encoding: 'utf8', env: cleanEnv(), timeout: 60000 },
  );
  assert.equal(toolCheck.status, 0, toolCheck.stderr);
  const parsed = JSON.parse(toolCheck.stdout);
  assert.deepEqual(parsed.result.keys, ['list', 'mailboxes', 'read', 'scan', 'search']);
  assert.equal(parsed.result.rejected, true);
});
