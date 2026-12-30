// Official opt-in external plugin: himalaya (read-only email triage via himalaya v3 --json).
// Load explicitly with: --plugin-dir examples/plugins/himalaya (or MCP_CODE_MODE_PLUGIN_DIRS).
// Zero external dependencies; Node.js >=20 ESM. Importing this module stays side-effect free.
import { spawn, spawnSync } from 'node:child_process';

export const apiVersion = 1;
export const capabilities = Object.freeze({ requiresExec: true, requiresNetwork: true });
export const name = 'himalaya';

const DEFAULT_MAILBOX_FALLBACK = 'INBOX';
const DEFAULT_PRESET = 'general';
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const DEFAULT_READ_TOP = 10;
const MAX_READ_TOP = 20;
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 6;
const DEFAULT_MAX_BODY_CHARS = 2500;
const MAX_BODY_CHARS_LIMIT = 12_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_ARG_CHARS = 256;
const MAX_MAILBOX_LIST = 100;

const ALLOWED_PRESETS = new Set(['general', 'jobs']);

const ALLOWED_SORTS = new Set([
  'newest-first',
  'oldest-first',
  'title',
  'sender',
  'relevance',
]);

// General inbox social/promotional noise (conservative to avoid dropping real mail).
const GENERAL_NOISE_RE = new RegExp(
  [
    'invitations@linkedin\\.com',
    'han visitado tu perfil',
    'viewed your profile',
    'podr[ií]as conocer',
    'people you may know',
    'invitaci[oó]n nueva',
    'new invitation',
    'ha aceptado tu invitaci[oó]n',
    'accepted your invitation',
    'echa un vistazo a los contactos',
    'linkedin premium',
    'weekly newsletter',
    'monthly newsletter',
    'bolet[ií]n semanal',
    'promotional offer',
  ].join('|'),
  'i',
);

// General automated alert/digest mail separated into a secondary list without fetching bodies.
const GENERAL_ALERT_RE = new RegExp(
  [
    'jobalerts-noreply@linkedin\\.com',
    'jobs-noreply@linkedin\\.com',
    'alertas de empleo',
    'job alert',
    'daily digest',
    'weekly digest',
    'resumen diario',
    'resumen semanal',
  ].join('|'),
  'i',
);

// General high-priority signals: urgent actions, security notices, invoices, interviews.
const GENERAL_HIGH_PRIORITY_RE = new RegExp(
  [
    '\\baction required\\b',
    'acci[oó]n requerida',
    '\\burgent\\b',
    '\\burgente\\b',
    'security alert',
    'alerta de seguridad',
    '\\bdeadline\\b',
    '\\binterview\\b',
    '\\bentrevista\\b',
    '\\binvoice\\b',
    '\\bfactura\\b',
    'reply needed',
    'respuesta requerida',
  ].join('|'),
  'i',
);

// Jobs preset: LinkedIn/network social noise that adds zero value to job-hunting triage.
const JOBS_NOISE_RE = new RegExp(
  [
    'invitations@linkedin\\.com',
    'han visitado tu perfil',
    'viewed your profile',
    'ha publicado contenido',
    'acaban de publicar',
    'impresiones',
    'impressions',
    'podr[ií]as conocer',
    'people you may know',
    'invitaci[oó]n nueva',
    'new invitation',
    'ha aceptado tu invitaci[oó]n',
    'accepted your invitation',
    'echa un vistazo a los contactos',
    'commented on your post',
    'comentado tu publicaci[oó]n',
    'linkedin premium',
    'es popular en tu red',
    'se ha cambiado tu foto',
    'tendencias de contrataci[oó]n',
    'appeared in \\d+ searches',
    'apareciste en \\d+ b[uú]squedas',
    'wish .+ a happy work anniversary',
    'felicita a .+ por su aniversario',
  ].join('|'),
  'i',
);

// Jobs preset: routine job alert digests (useful as secondary list, not urgent recruiter replies).
const JOBS_ALERT_RE = new RegExp(
  [
    'jobalerts-noreply@linkedin\\.com',
    'jobs-noreply@linkedin\\.com',
    'alertas de empleo',
    'job alert',
    'nuevos empleos similares',
    'empleos m[aá]s que te podr[ií]an interesar',
    'jobs you may be interested in',
    'necesita personal:',
    'busca personal para un puesto',
    'echa un vistazo a nuevos anuncios',
    'new jobs? match(?:es|ing) your',
    'top job picks for you',
    'recommended jobs for you',
  ].join('|'),
  'i',
);

// Jobs preset: high-priority recruiting signals (interviews, coding tests, offers, direct outreach).
const JOBS_HIGH_PRIORITY_RE = new RegExp(
  [
    '\\binterview\\b',
    '\\bentrevista\\b',
    'technical test',
    'coding challenge',
    'take[- ]home',
    'assessment',
    'prueba t[eé]cnica',
    'next steps',
    'siguientes pasos',
    'job offer',
    'oferta laboral',
    'talent acquisition',
    'hiring team',
    'hiring manager',
    'recruiter',
    'schedule a call',
    'availability',
    'disponibilidad',
    'your application',
    'tu candidatura',
    'proceso de selecci[oó]n',
  ].join('|'),
  'i',
);

const PRESET_RULES = Object.freeze({
  general: Object.freeze({
    noise: GENERAL_NOISE_RE,
    alert: GENERAL_ALERT_RE,
    highPriority: GENERAL_HIGH_PRIORITY_RE,
  }),
  jobs: Object.freeze({
    noise: JOBS_NOISE_RE,
    alert: JOBS_ALERT_RE,
    highPriority: JOBS_HIGH_PRIORITY_RE,
  }),
});

const ENGLISH_HINT_RE = /\b(the|and|your|with|for|interview|application|position|role|team|thanks|thank you|please|schedule|we are|we have|regards|hello|hi)\b/gi;
const SPANISH_HINT_RE = /\b(el|la|los|las|para|con|entrevista|candidatura|puesto|equipo|gracias|hola|proceso|selecci[oó]n|disponibilidad|saludos|hemos|estamos)\b/gi;

function hasControlChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function validateSafeString(value, label, { allowLeadingDash = false, maxLen = MAX_ARG_CHARS } = {}) {
  if (typeof value !== 'string') {
    throw new Error(`himalaya: ${label} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || hasControlChars(trimmed)) {
    throw new Error(`himalaya: invalid ${label}`);
  }
  if (!allowLeadingDash && trimmed.startsWith('-')) {
    throw new Error(`himalaya: ${label} must not start with '-'`);
  }
  return trimmed;
}

function validatePositiveInt(value, fallback, min, max, label) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`himalaya: ${label} must be an integer between ${min} and ${max}`);
  }
  return n;
}

export function resolveDefaultMailbox(env = process.env) {
  const raw = env?.HIMALAYA_DEFAULT_MAILBOX;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_MAILBOX_FALLBACK;
  }
  return validateSafeString(String(raw), 'HIMALAYA_DEFAULT_MAILBOX', { maxLen: 128 });
}

function validateMailbox(mailbox, env = process.env) {
  if (mailbox === undefined || mailbox === null || mailbox === '') {
    return resolveDefaultMailbox(env);
  }
  return validateSafeString(mailbox, 'mailbox', { maxLen: 128 });
}

function validateAccount(account) {
  if (account === undefined || account === null || account === '') return null;
  return validateSafeString(account, 'account', { maxLen: 128 });
}

function validatePreset(preset) {
  if (preset === undefined || preset === null || preset === '') return DEFAULT_PRESET;
  const value = validateSafeString(preset, 'preset', { maxLen: 32 }).toLowerCase();
  if (!ALLOWED_PRESETS.has(value)) {
    throw new Error(`himalaya: unsupported preset "${value}" (allowed: ${[...ALLOWED_PRESETS].join(', ')})`);
  }
  return value;
}

function validateMessageId(id) {
  const str = String(id ?? '').trim();
  if (!str || str.length > 128 || hasControlChars(str) || str.startsWith('-') || /\s/.test(str)) {
    throw new Error(`himalaya: invalid message id: ${str}`);
  }
  return str;
}

function assertObjectInput(input, toolName) {
  if (input !== null && input !== undefined && (typeof input !== 'object' || Array.isArray(input))) {
    throw new Error(`himalaya.${toolName}: input must be an object`);
  }
}

export function detectLanguage(text) {
  const sample = String(text ?? '').slice(0, 1500);
  if (!sample.trim()) return 'unknown';
  const enHits = (sample.match(ENGLISH_HINT_RE) ?? []).length;
  const esHits = (sample.match(SPANISH_HINT_RE) ?? []).length;
  if (enHits === 0 && esHits === 0) return 'unknown';
  if (enHits >= esHits + 2 || (enHits > 0 && esHits === 0)) return 'en';
  if (esHits >= enHits + 2 || (esHits > 0 && enHits === 0)) return 'es';
  return enHits >= esHits ? 'en' : 'es';
}

function extractSender(fromField) {
  const first = Array.isArray(fromField) ? fromField[0] : fromField;
  if (!first) return { name: '', addr: '' };
  if (typeof first === 'string') return { name: '', addr: first.trim() };
  const senderName = String(first.name ?? '').trim();
  const addr = String(first.email ?? first.addr ?? first.address ?? '').trim();
  return { name: senderName, addr };
}

function isSeenFlag(flags) {
  if (!Array.isArray(flags)) return false;
  return flags.some((flag) => {
    if (typeof flag === 'string') {
      const lower = flag.toLowerCase();
      return lower === 'seen' || lower === '\\seen';
    }
    if (flag && typeof flag === 'object') {
      const iana = String(flag.iana ?? '').toLowerCase();
      const raw = String(flag.raw ?? '').toLowerCase();
      return iana === 'seen' || raw === 'seen' || raw === '\\seen';
    }
    return false;
  });
}

export function classifyEnvelope(env, { preset = DEFAULT_PRESET } = {}) {
  const activePreset = validatePreset(preset);
  const ruleset = PRESET_RULES[activePreset];
  const subject = String(env?.subject ?? '');
  const { name: fromName, addr: fromAddr } = extractSender(env?.from);
  const combined = `${fromName} ${fromAddr} ${subject}`;

  let category = 'actionable';
  if (ruleset.noise.test(combined)) {
    category = 'noise';
  } else if (ruleset.alert.test(combined)) {
    category = 'alert';
  }

  const priority = category === 'actionable' && ruleset.highPriority.test(combined) ? 'high' : 'normal';
  const unread = !isSeenFlag(env?.flags);
  const sizeNum = env?.size !== undefined && env?.size !== null && env?.size !== '' ? Number(env.size) : NaN;
  const size = Number.isFinite(sizeNum) && sizeNum >= 0 ? sizeNum : null;

  return {
    id: String(env?.id ?? ''),
    date: env?.date ?? null,
    from: fromName ? `${fromName} <${fromAddr}>` : fromAddr,
    fromAddr,
    subject,
    unread,
    category,
    priority,
    lang: detectLanguage(subject),
    ...(size !== null ? { size } : {}),
  };
}

function decodeHtmlEntities(text) {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
    });
}

// Single-pass HTML-to-text conversion: each indexOf only moves forward, so the whole conversion
// is linear in the input size (the previous /<[^>]+>/g regex backtracked over the tail at every
// '<', turning repeated delimiters into quadratic work). Malformed input without a closing '>'
// is preserved literally instead of being scanned again.
function stripHtmlToText(html) {
  const source = String(html ?? '');
  const lower = source.toLowerCase();
  let out = '';
  let i = 0;
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt === -1) {
      out += source.slice(i);
      break;
    }
    out += source.slice(i, lt);
    const gt = source.indexOf('>', lt + 1);
    if (gt === -1) {
      out += source.slice(lt);
      break;
    }
    const tag = lower.slice(lt + 1, gt).trim();
    const nameMatch = /^([a-z][a-z0-9]*)/.exec(tag);
    const name = nameMatch ? nameMatch[1] : '';
    if (name === 'style' || name === 'script' || name === 'head') {
      const close = lower.indexOf(`</${name}`, gt + 1);
      const closeGt = close === -1 ? -1 : source.indexOf('>', close + 1);
      if (closeGt !== -1) {
        out += ' ';
        i = closeGt + 1;
        continue;
      }
    }
    if (name === 'br') {
      out += '\n';
    } else if (tag.startsWith('/') && /^(?:p|div|li|tr|h[1-6]|section|article|blockquote)$/.test(name)) {
      out += '\n';
    } else {
      out += ' ';
    }
    i = gt + 1;
  }
  return decodeHtmlEntities(out);
}

// Strips quoted reply history, mailing/LinkedIn/ATS boilerplate footers, and giant tracking URLs
// so the LLM receives only the actionable message content.
export function cleanEmailBody(rawText, rawHtml = '', maxChars = DEFAULT_MAX_BODY_CHARS) {
  const trimmedText = typeof rawText === 'string' ? rawText.trim() : '';
  const hasRealHtml = typeof rawHtml === 'string' && rawHtml.trim().length > 200;
  // Many ATS/HTML emails put a stub ("View in browser") in text/plain and the real content in text/html.
  const useHtml = (!trimmedText || (trimmedText.length < 60 && hasRealHtml))
    && typeof rawHtml === 'string'
    && rawHtml.trim().length > 0;
  const source = useHtml ? stripHtmlToText(rawHtml) : trimmedText;
  const rawInputChars = (typeof rawText === 'string' ? rawText.length : 0)
    + (typeof rawHtml === 'string' ? rawHtml.length : 0);

  const normalized = String(source ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u200b|\u200c|\u200d|\ufeff/g, '');

  const originalChars = Math.max(normalized.length, rawInputChars);
  const lines = normalized.split('\n');
  const kept = [];
  let stoppedAtFooter = false;

  for (const rawLine of lines) {
    const line = rawLine.replace(/[ \t]+/g, ' ').trim();

    // Decorative dash/underscore separators are ordinary section dividers: drop them and keep
    // reading. Only an explicit quoted-history or footer marker ends the message.
    const isDecorativeDivider = /^_{10,}$/.test(line) || /^-{20,}$/.test(line);
    if (isDecorativeDivider) {
      continue;
    }
    if (
      /^On .+ wrote:$/i.test(line)
      || /^El .+ escribi[oó]:$/i.test(line)
      || /^-{2,}\s*Original Message\s*-{2,}$/i.test(line)
      || /^This email was intended for /i.test(line)
      || /^Este correo estaba destinado a /i.test(line)
      || /^Este email est[aá] dirigido a /i.test(line)
      || /^You are receiving (?:LinkedIn|this) emails?/i.test(line)
      || /^Est[aá]s recibiendo emails de /i.test(line)
      || /^Recibes (?:extractos de mensajes|emails sobre alertas)/i.test(line)
      || /^©\s*\d{4}\s*LinkedIn/i.test(line)
      || /^Unsubscribe\s*\|/i.test(line)
      || /^Manage your email preferences/i.test(line)
    ) {
      stoppedAtFooter = true;
      break;
    }

    // Drop quoted lines from previous replies.
    if (line.startsWith('>')) continue;

    // Compact huge tracking URLs while preserving host visibility.
    const compacted = line.replace(/https?:\/\/[^\s)>"']{100,}/g, (url) => {
      try {
        const u = new URL(url);
        return `[link: ${u.hostname}${u.pathname.slice(0, 32)}...]`;
      } catch {
        return '[link]';
      }
    });

    kept.push(compacted);
  }

  const collapsed = kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const limit = validatePositiveInt(maxChars, DEFAULT_MAX_BODY_CHARS, 100, MAX_BODY_CHARS_LIMIT, 'maxChars');
  const truncated = collapsed.length > limit;
  const text = truncated ? `${collapsed.slice(0, limit)}...` : collapsed;

  return {
    text,
    fullText: collapsed,
    originalChars,
    cleanedChars: collapsed.length,
    truncated,
    stoppedAtFooter,
  };
}

function extractMessageBodies(payload) {
  if (!payload || typeof payload !== 'object') {
    return { text: '', html: '', attachments: [] };
  }

  // Handle himalaya v3 --json message view shapes defensively.
  const view = payload.message && typeof payload.message === 'object' ? payload.message : payload;
  let text = '';
  let html = '';

  if (typeof view.text === 'string') text = view.text;
  else if (typeof view.body === 'string') text = view.body;
  else if (Array.isArray(view.text)) text = view.text.filter((x) => typeof x === 'string').join('\n');

  if (typeof view.html === 'string') html = view.html;
  else if (Array.isArray(view.html)) html = view.html.filter((x) => typeof x === 'string').join('\n');

  const rawParts = Array.isArray(view.parts) ? view.parts : [];
  const attachments = [];
  for (const part of rawParts) {
    if (!part || typeof part !== 'object') continue;
    const role = String(part.role ?? '').toLowerCase();
    const mime = String(part.type ?? part.mime ?? '').toLowerCase();
    if (!text && role === 'body' && mime.startsWith('text/plain') && typeof part.content === 'string') {
      text = part.content;
    }
    if (!html && role === 'body' && mime.startsWith('text/html') && typeof part.content === 'string') {
      html = part.content;
    }
    if (role === 'attachment' || part.filename || part.fileName) {
      attachments.push({
        id: part.id ?? null,
        filename: part.filename ?? part.fileName ?? null,
        type: part.type ?? part.mime ?? null,
        size: part.size ?? null,
      });
    }
  }

  return { text, html, attachments };
}

const TREE_KILL_GRACE_MS = 500;

// Kill the whole process tree: a lone child.kill() leaves grandchildren holding the pipes open.
// Matches the repository teardown (taskkill /T /F on Windows, process-group signalling on POSIX).
function killHimalayaProcessTree(child, sig) {
  if (!child || !Number.isInteger(child.pid) || child.pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      /* taskkill unavailable: fall back to the direct child */
    }
    try {
      child.kill(sig);
    } catch {
      /* already gone */
    }
    return;
  }
  try {
    process.kill(-child.pid, sig);
  } catch {
    try {
      child.kill(sig);
    } catch {
      /* already gone */
    }
  }
}

export function defaultSpawnHimalaya(cmd, args, { cwd = process.cwd(), signal = null, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const stdoutChunks = [];
    const stderrChunks = [];
    let bytes = 0;
    let truncated = false;
    let timedOut = false;
    let terminated = false;
    let settled = false;
    let timer = null;
    let forceTimer = null;

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve(outcome);
    };

    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        windowsHide: true,
        // Own process group on POSIX so cancellation can tear down the whole tree.
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      finish({ exitCode: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err), truncated: false });
      return;
    }

    const terminate = () => {
      if (terminated) return;
      terminated = true;
      killHimalayaProcessTree(child, 'SIGTERM');
      if (process.platform === 'win32' || forceTimer) return;
      forceTimer = setTimeout(() => {
        forceTimer = null;
        if (child.exitCode === null && child.signalCode === null) {
          killHimalayaProcessTree(child, 'SIGKILL');
        }
      }, TREE_KILL_GRACE_MS);
      forceTimer.unref?.();
    };

    function onAbort() {
      terminate();
    }

    const onData = (bucket) => (chunk) => {
      if (truncated) return;
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) {
        truncated = true;
        terminate();
        return;
      }
      bucket.push(chunk);
    };
    child.stdout?.on('data', onData(stdoutChunks));
    child.stderr?.on('data', onData(stderrChunks));

    if (Number.isInteger(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, timeoutMs);
      timer.unref?.();
    }
    if (signal) {
      if (signal.aborted) terminate();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    child.on('error', (err) => {
      const stderrText = Buffer.concat(stderrChunks).toString('utf8');
      finish({
        exitCode: err?.code === 'ENOENT' ? 127 : 1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: stderrText || err?.message || String(err),
        truncated,
      });
    });
    child.on('close', (code, closeSignal) => {
      const stdoutText = Buffer.concat(stdoutChunks).toString('utf8');
      const stderrText = Buffer.concat(stderrChunks).toString('utf8');
      const fallback = timedOut
        ? `himalaya timed out after ${timeoutMs} ms`
        : (closeSignal ? `himalaya terminated by ${closeSignal}` : '');
      finish({
        exitCode: Number.isInteger(code) ? code : 1,
        stdout: stdoutText,
        stderr: stderrText || fallback,
        truncated,
      });
    });
  });
}

function createHimalayaExec(spawnFn = defaultSpawnHimalaya, { cwd = process.cwd() } = {}) {
  return async (args, { signal = null, account = null } = {}) => {
    const fullArgs = ['--json', ...(account ? ['-a', account] : []), ...args];
    const outcome = await spawnFn('himalaya', fullArgs, { cwd, ...(signal ? { signal } : {}) });
    const out = String(outcome?.stdout ?? '').trim();
    const errText = String(outcome?.stderr ?? '').trim();
    const exitCode = Number.isInteger(outcome?.exitCode) ? outcome.exitCode : 1;
    const truncated = Boolean(outcome?.truncated || outcome?.outputTruncated);

    if (truncated) {
      throw new Error(`himalaya ${args.slice(0, 2).join(' ')} output exceeded buffer limit`);
    }
    // Himalaya v3 exits 3 on partial listing errors while still printing valid JSON.
    if (exitCode !== 0 && exitCode !== 3) {
      const detail = (errText || out || 'himalaya command failed').slice(0, 600);
      throw new Error(`himalaya ${args.slice(0, 2).join(' ')} failed (exit ${exitCode}): ${detail}`);
    }
    try {
      const parsed = out ? JSON.parse(out) : {};
      return { exitCode, data: parsed, stderr: errText };
    } catch (parseErr) {
      throw new Error(
        `himalaya returned non-JSON output: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
      );
    }
  };
}

async function mapPool(items, concurrency, worker, signal = null, hostInterrupt = null) {
  const results = new Array(items.length);
  let nextIdx = 0;

  async function runOne() {
    while (nextIdx < items.length) {
      const interrupted = Boolean(hostInterrupt?.signal);
      if (signal?.aborted || interrupted) {
        const abortErr = new Error(interrupted ? 'himalaya scan interrupted' : 'himalaya scan aborted');
        abortErr.name = 'AbortError';
        abortErr.hostInterrupted = interrupted;
        throw abortErr;
      }
      const idx = nextIdx;
      nextIdx += 1;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const workers = [];
  const count = Math.min(concurrency, items.length);
  for (let i = 0; i < count; i += 1) {
    workers.push(runOne());
  }
  await Promise.all(workers);
  return results;
}

export async function listMailboxesCore(input = {}, { signal = null, execFn = createHimalayaExec() } = {}) {
  assertObjectInput(input, 'mailboxes');
  const account = validateAccount(input?.account);
  const { data } = await execFn(['mailbox', 'list'], { signal, account });
  const raw = Array.isArray(data)
    ? data
    : (Array.isArray(data?.mailboxes) ? data.mailboxes : []);
  const mailboxes = raw.slice(0, MAX_MAILBOX_LIST).map((mb) => {
    if (typeof mb === 'string') return { name: mb };
    return {
      name: String(mb?.name ?? ''),
      ...(mb?.desc ? { desc: String(mb.desc) } : {}),
    };
  });
  return {
    ...(account ? { account } : {}),
    total: raw.length,
    mailboxes,
    ...(raw.length > MAX_MAILBOX_LIST ? { truncated: true } : {}),
  };
}

export async function listEnvelopesCore(input = {}, { signal = null, execFn = createHimalayaExec(), env = process.env } = {}) {
  assertObjectInput(input, 'list');
  const mailbox = validateMailbox(input?.mailbox, env);
  const account = validateAccount(input?.account);
  const preset = validatePreset(input?.preset);
  const page = validatePositiveInt(input?.page, 1, 1, 1000, 'page');
  const pageSize = validatePositiveInt(input?.pageSize, DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE, 'pageSize');
  const unreadOnly = input?.unreadOnly === true;
  const includeAlerts = input?.includeAlerts !== false;
  const includeNoise = input?.includeNoise === true;

  const args = ['envelope', 'list', '-m', mailbox, '-p', String(page), '-s', String(pageSize)];
  const { data } = await execFn(args, { signal, account });
  const rawEnvelopes = Array.isArray(data?.envelopes) ? data.envelopes : (Array.isArray(data) ? data : []);

  const actionable = [];
  const alerts = [];
  const noise = [];
  let skippedBytes = 0;

  for (const envItem of rawEnvelopes) {
    const item = classifyEnvelope(envItem, { preset });
    if (unreadOnly && !item.unread) continue;
    if (item.category === 'noise') {
      noise.push(item);
      if (typeof item.size === 'number') skippedBytes += item.size;
    } else if (item.category === 'alert') {
      alerts.push(item);
      if (typeof item.size === 'number') skippedBytes += item.size;
    } else {
      actionable.push(item);
    }
  }

  // Sort high-priority actionable items first while preserving recency within each bucket.
  actionable.sort((a, b) => (a.priority === b.priority ? 0 : a.priority === 'high' ? -1 : 1));

  return {
    mailbox,
    ...(account ? { account } : {}),
    preset,
    page,
    totalFetched: rawEnvelopes.length,
    nextPage: data?.nextPage ?? null,
    counts: {
      actionable: actionable.length,
      highPriority: actionable.filter((x) => x.priority === 'high').length,
      englishActionable: actionable.filter((x) => x.lang === 'en').length,
      alerts: alerts.length,
      skippedNoise: noise.length,
    },
    skippedBytes,
    actionable,
    ...(includeAlerts ? { alerts: alerts.slice(0, 15), alertsTruncated: alerts.length > 15 } : {}),
    ...(includeNoise ? { noise: noise.slice(0, 15) } : {}),
    ...(Array.isArray(data?.errors) && data.errors.length > 0 ? { errors: data.errors.slice(0, 10) } : {}),
  };
}

export async function searchEnvelopesCore(input = {}, { signal = null, execFn = createHimalayaExec(), env = process.env } = {}) {
  assertObjectInput(input, 'search');
  const query = validateSafeString(input?.query, 'query', { allowLeadingDash: false, maxLen: 400 });
  const mailbox = validateMailbox(input?.mailbox, env);
  const account = validateAccount(input?.account);
  const preset = validatePreset(input?.preset);
  const page = validatePositiveInt(input?.page, 1, 1, 1000, 'page');
  const pageSize = validatePositiveInt(input?.pageSize, DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE, 'pageSize');

  const args = ['envelope', 'search', '-m', mailbox, '-p', String(page), '-s', String(pageSize)];
  if (input?.sort !== undefined && input?.sort !== null) {
    const sort = validateSafeString(input.sort, 'sort', { maxLen: 32 });
    if (!ALLOWED_SORTS.has(sort)) {
      throw new Error(`himalaya: unsupported sort "${sort}" (allowed: ${[...ALLOWED_SORTS].join(', ')})`);
    }
    args.push('--sort', sort);
  }
  args.push('--', query);

  const { data } = await execFn(args, { signal, account });
  const rawEnvelopes = Array.isArray(data?.envelopes) ? data.envelopes : (Array.isArray(data) ? data : []);
  const classified = rawEnvelopes.map((item) => classifyEnvelope(item, { preset }));

  return {
    mailbox,
    ...(account ? { account } : {}),
    preset,
    query,
    totalFetched: rawEnvelopes.length,
    nextPage: data?.nextPage ?? null,
    results: classified,
    ...(Array.isArray(data?.errors) && data.errors.length > 0 ? { errors: data.errors.slice(0, 10) } : {}),
  };
}

export async function readMessageCore(input = {}, { signal = null, execFn = createHimalayaExec(), env = process.env, withFullBody = false } = {}) {
  assertObjectInput(input, 'read');
  const id = validateMessageId(input?.id);
  const mailbox = validateMailbox(input?.mailbox, env);
  const account = validateAccount(input?.account);
  const preset = validatePreset(input?.preset);
  const maxChars = validatePositiveInt(input?.maxChars, DEFAULT_MAX_BODY_CHARS, 100, MAX_BODY_CHARS_LIMIT, 'maxChars');

  // Strictly read-only: NEVER pass --seen so unread flags stay untouched.
  const args = ['message', 'read', '-m', mailbox, '--', id];
  const { data } = await execFn(args, { signal, account });
  const { text, html, attachments } = extractMessageBodies(data);
  const cleaned = cleanEmailBody(text, html, maxChars);

  const envObj = data?.envelope && typeof data.envelope === 'object' ? data.envelope : data;
  const meta = classifyEnvelope({ ...envObj, id: envObj?.id ?? id }, { preset });
  const lang = detectLanguage(`${meta.subject}\n${cleaned.text}`);

  return {
    id: meta.id,
    mailbox,
    ...(account ? { account } : {}),
    date: meta.date,
    from: meta.from,
    subject: meta.subject,
    unread: meta.unread,
    category: meta.category,
    priority: meta.priority,
    lang,
    needsTranslation: lang === 'en',
    body: cleaned.text,
    ...(withFullBody ? { bodyFull: cleaned.fullText } : {}),
    bodyStats: {
      originalChars: cleaned.originalChars,
      cleanedChars: cleaned.cleanedChars,
      truncated: cleaned.truncated,
      stoppedAtFooter: cleaned.stoppedAtFooter,
    },
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

export async function scanMailboxCore(
  input = {},
  { signal = null, execFn = createHimalayaExec(), env = process.env, hostInterrupt = null, includeFullBody = false } = {},
) {
  assertObjectInput(input, 'scan');
  const readTop = validatePositiveInt(input?.readTop, DEFAULT_READ_TOP, 0, MAX_READ_TOP, 'readTop');
  const maxBodyChars = validatePositiveInt(input?.maxBodyChars, DEFAULT_MAX_BODY_CHARS, 100, MAX_BODY_CHARS_LIMIT, 'maxBodyChars');
  const concurrency = validatePositiveInt(input?.concurrency, DEFAULT_CONCURRENCY, 1, MAX_CONCURRENCY, 'concurrency');

  const listed = await listEnvelopesCore(input, { signal, execFn, env });
  const toRead = listed.actionable.slice(0, readTop);

  const readItems = await mapPool(
    toRead,
    concurrency,
    async (envItem) => {
      try {
        const full = await readMessageCore(
          {
            id: envItem.id,
            mailbox: listed.mailbox,
            ...(listed.account ? { account: listed.account } : {}),
            preset: listed.preset,
            maxChars: maxBodyChars,
          },
          { signal, execFn, env, withFullBody: includeFullBody },
        );
        return {
          ...envItem,
          lang: full.lang,
          needsTranslation: full.needsTranslation,
          body: full.body,
          ...(includeFullBody ? { bodyFull: full.bodyFull } : {}),
          bodyStats: full.bodyStats,
          ...(full.attachments ? { attachments: full.attachments } : {}),
        };
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) throw err;
        return {
          ...envItem,
          readError: err instanceof Error ? err.message : String(err),
        };
      }
    },
    signal,
    hostInterrupt,
  );

  const remainingActionable = listed.actionable.slice(readTop);
  const englishCount = readItems.filter((x) => x.lang === 'en').length
    + remainingActionable.filter((x) => x.lang === 'en').length;

  let rawBodyChars = 0;
  let cleanedBodyChars = 0;
  for (const item of readItems) {
    if (item.bodyStats) {
      rawBodyChars += item.bodyStats.originalChars ?? 0;
      cleanedBodyChars += item.bodyStats.cleanedChars ?? 0;
    }
  }
  const charsSaved = Math.max(0, rawBodyChars - cleanedBodyChars);
  const skippedBytes = listed.skippedBytes ?? 0;

  return {
    mailbox: listed.mailbox,
    ...(listed.account ? { account: listed.account } : {}),
    preset: listed.preset,
    counts: {
      ...listed.counts,
      readInDetail: readItems.length,
      englishActionable: englishCount,
    },
    savings: {
      rawBodyChars,
      cleanedBodyChars,
      charsSaved,
      skippedBytes,
      approxTokensSaved: Math.round((charsSaved + skippedBytes) / 4),
      noiseDropped: listed.counts.skippedNoise,
      alertsSeparated: listed.counts.alerts,
    },
    actionable: readItems,
    ...(remainingActionable.length > 0 ? { moreActionable: remainingActionable } : {}),
    ...(listed.alerts ? { alerts: listed.alerts, alertsTruncated: listed.alertsTruncated } : {}),
    ...(listed.errors ? { errors: listed.errors } : {}),
  };
}

/**
 * Parses and validates `himalaya-triage` recipe options fail-closed.
 */
export function parseHimalayaRecipeArgs(tokens = [], env = process.env) {
  const input = Array.isArray(tokens) ? tokens.map((item) => String(item)) : [];
  const opts = {
    // Resolved after parsing so an explicit --mailbox wins over an invalid env default.
    mailbox: null,
    account: null,
    preset: DEFAULT_PRESET,
    pageSize: DEFAULT_PAGE_SIZE,
    readTop: DEFAULT_READ_TOP,
    maxBodyChars: DEFAULT_MAX_BODY_CHARS,
    concurrency: DEFAULT_CONCURRENCY,
    unreadOnly: false,
  };

  const requireValue = (flag, nextToken) => {
    if (nextToken === undefined || nextToken === null || nextToken === '') {
      throw new Error(`himalaya-triage: ${flag} requires a value`);
    }
    return nextToken;
  };

  for (let i = 0; i < input.length; i += 1) {
    const tok = input[i];
    if (tok.length === 0 || tok.length > MAX_ARG_CHARS || hasControlChars(tok)) {
      throw new Error(`himalaya-triage: invalid argument at position ${i}`);
    }
    if (tok === '--unread' || tok === '-u') {
      opts.unreadOnly = true;
    } else if (tok === '--mailbox' || tok === '-m') {
      opts.mailbox = validateMailbox(requireValue(tok, input[i + 1]), env);
      i += 1;
    } else if (tok.startsWith('--mailbox=')) {
      opts.mailbox = validateMailbox(requireValue('--mailbox', tok.slice('--mailbox='.length)), env);
    } else if (tok === '--account' || tok === '-a') {
      opts.account = validateAccount(requireValue(tok, input[i + 1]));
      i += 1;
    } else if (tok.startsWith('--account=')) {
      opts.account = validateAccount(requireValue('--account', tok.slice('--account='.length)));
    } else if (tok === '--preset') {
      opts.preset = validatePreset(requireValue(tok, input[i + 1]));
      i += 1;
    } else if (tok.startsWith('--preset=')) {
      opts.preset = validatePreset(requireValue('--preset', tok.slice('--preset='.length)));
    } else if (tok === '--page-size' || tok === '-s') {
      opts.pageSize = validatePositiveInt(requireValue(tok, input[i + 1]), DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE, 'pageSize');
      i += 1;
    } else if (tok.startsWith('--page-size=')) {
      opts.pageSize = validatePositiveInt(requireValue('--page-size', tok.slice('--page-size='.length)), DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE, 'pageSize');
    } else if (tok === '--read' || tok === '-r') {
      opts.readTop = validatePositiveInt(requireValue(tok, input[i + 1]), DEFAULT_READ_TOP, 0, MAX_READ_TOP, 'readTop');
      i += 1;
    } else if (tok.startsWith('--read=')) {
      opts.readTop = validatePositiveInt(requireValue('--read', tok.slice('--read='.length)), DEFAULT_READ_TOP, 0, MAX_READ_TOP, 'readTop');
    } else if (tok === '--max-body-chars') {
      opts.maxBodyChars = validatePositiveInt(requireValue(tok, input[i + 1]), DEFAULT_MAX_BODY_CHARS, 100, MAX_BODY_CHARS_LIMIT, 'maxBodyChars');
      i += 1;
    } else if (tok.startsWith('--max-body-chars=')) {
      opts.maxBodyChars = validatePositiveInt(requireValue('--max-body-chars', tok.slice('--max-body-chars='.length)), DEFAULT_MAX_BODY_CHARS, 100, MAX_BODY_CHARS_LIMIT, 'maxBodyChars');
    } else if (tok === '--concurrency') {
      opts.concurrency = validatePositiveInt(requireValue(tok, input[i + 1]), DEFAULT_CONCURRENCY, 1, MAX_CONCURRENCY, 'concurrency');
      i += 1;
    } else if (tok.startsWith('--concurrency=')) {
      opts.concurrency = validatePositiveInt(requireValue('--concurrency', tok.slice('--concurrency='.length)), DEFAULT_CONCURRENCY, 1, MAX_CONCURRENCY, 'concurrency');
    } else {
      throw new Error(`himalaya-triage: unsupported or disallowed option "${tok}"`);
    }
  }
  if (opts.mailbox === null) {
    opts.mailbox = resolveDefaultMailbox(env);
  }
  return opts;
}

export const tools = {
  mailboxes: {
    description: 'Read-only list of IMAP/Maildir mailboxes via himalaya v3 --json.',
    params: {
      account: 'Optional himalaya account name',
    },
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: async (input = {}, opts = {}) => listMailboxesCore(input, { signal: opts?.signal ?? null }),
  },

  list: {
    description: 'Read-only listing of mailbox envelopes via himalaya v3 --json, separating actionable emails from alerts and social/promotional noise.',
    params: {
      mailbox: 'Optional mailbox name (default HIMALAYA_DEFAULT_MAILBOX or "INBOX")',
      account: 'Optional himalaya account name',
      preset: 'Optional triage preset: "general" (default) | "jobs"',
      page: 'Optional 1-based page number (default 1)',
      pageSize: 'Optional envelopes per page, 1..100 (default 50)',
      unreadOnly: 'Optional boolean to keep only unread messages (default false)',
      includeAlerts: 'Optional boolean to include up to 15 alerts (default true)',
      includeNoise: 'Optional boolean to include up to 15 filtered noise items (default false)',
    },
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: async (input = {}, opts = {}) => listEnvelopesCore(input, { signal: opts?.signal ?? null }),
  },

  search: {
    description: 'Read-only pimdir search inside a mailbox via himalaya v3 --json (e.g. "is:unread interview").',
    params: {
      query: 'Required pimdir query string (e.g. "is:unread", "from:example.com")',
      mailbox: 'Optional mailbox name (default HIMALAYA_DEFAULT_MAILBOX or "INBOX")',
      account: 'Optional himalaya account name',
      preset: 'Optional triage preset: "general" (default) | "jobs"',
      page: 'Optional 1-based page number (default 1)',
      pageSize: 'Optional envelopes per page, 1..100 (default 50)',
      sort: 'Optional sort order: newest-first | oldest-first | title | sender | relevance',
    },
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: async (input = {}, opts = {}) => searchEnvelopesCore(input, { signal: opts?.signal ?? null }),
  },

  read: {
    description: 'Read-only fetch of a single message (never sets --seen), stripping HTML, quoted replies, footers, and long tracking URLs.',
    params: {
      id: 'Required message ID from himalaya.list or himalaya.search',
      mailbox: 'Optional mailbox name (default HIMALAYA_DEFAULT_MAILBOX or "INBOX")',
      account: 'Optional himalaya account name',
      preset: 'Optional triage preset: "general" (default) | "jobs"',
      maxChars: 'Optional max cleaned body chars, 100..12000 (default 2500)',
    },
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: async (input = {}, opts = {}) => readMessageCore(input, { signal: opts?.signal ?? null }),
  },

  scan: {
    description: 'One-call read-only mailbox triage: lists envelopes, filters noise/alerts, reads top actionable messages in parallel (never sets --seen), cleans bodies, and reports token/byte savings.',
    params: {
      mailbox: 'Optional mailbox name (default HIMALAYA_DEFAULT_MAILBOX or "INBOX")',
      account: 'Optional himalaya account name',
      preset: 'Optional triage preset: "general" (default) | "jobs"',
      pageSize: 'Optional envelopes to inspect, 1..100 (default 50)',
      unreadOnly: 'Optional boolean to scan only unread messages (default false)',
      readTop: 'Optional number of actionable messages to read in full, 0..20 (default 10)',
      maxBodyChars: 'Optional max cleaned body chars per message, 100..12000 (default 2500)',
      concurrency: 'Optional parallel read limit, 1..6 (default 4)',
    },
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: async (input = {}, opts = {}) => scanMailboxCore(input, { signal: opts?.signal ?? null }),
  },
};

export const recipes = {
  'himalaya-triage': {
    help: [
      'usage: mcp-code-mode --plugin-dir examples/plugins/himalaya himalaya-triage [-- [options...]]',
      '',
      'Read-only email triage via himalaya v3 --json (defaults to INBOX or HIMALAYA_DEFAULT_MAILBOX):',
      '- Filters social/promotional noise and separates automated alerts from actionable emails.',
      '- Reads top actionable messages in parallel without ever passing --seen.',
      '- Strips HTML, quoted replies, English/Spanish footers, and long tracking URLs.',
      '- Reports byte/char savings and spills full cleaned bodies to disk for read_spill / spill.grep().',
      '',
      'Options (after `--`):',
      '  --preset <general|jobs>    Triage ruleset (default: general)',
      '  --mailbox, -m <name>       Target mailbox (default: HIMALAYA_DEFAULT_MAILBOX or INBOX)',
      '  --account, -a <name>       Target himalaya account',
      '  --unread, -u               Only inspect unread messages',
      '  --read, -r <0..20>         Actionable messages to read in detail (default: 10)',
      '  --page-size, -s <1..100>   Envelopes per page (default: 50)',
      '  --max-body-chars <n>       Max cleaned chars per body, 100..12000 (default: 2500)',
      '  --concurrency <1..6>       Parallel message reads (default: 4)',
    ].join('\n'),
    run: async (ctx) => {
      const tokens = [
        ...(Array.isArray(ctx.operands) ? ctx.operands : []),
        ...(Array.isArray(ctx.command) ? ctx.command : []),
      ];
      const opts = parseHimalayaRecipeArgs(tokens);
      const scrub = typeof ctx.scrubFn === 'function' ? ctx.scrubFn : (t) => String(t ?? '');
      const execFn = createHimalayaExec(ctx.spawnFn ?? defaultSpawnHimalaya, { cwd: ctx.cwd ?? process.cwd() });

      return ctx.runAudited(
        'recipe:himalaya-triage',
        opts,
        async () => {
          const hostInterrupt = ctx.hostInterrupt ?? null;
          let result;
          try {
            result = await scanMailboxCore(opts, {
              signal: ctx.signal ?? null,
              execFn,
              hostInterrupt,
              includeFullBody: true,
            });
          } catch (err) {
            if (err?.name === 'AbortError' && !err.hostInterrupted) throw err;
            return {
              exitCode: 1,
              payload: {
                ok: false,
                recipe: 'himalaya-triage',
                mailbox: opts.mailbox,
                preset: opts.preset,
                error: scrub(err instanceof Error ? err.message : String(err)).trim().slice(0, 1000),
              },
            };
          }

          let spill = null;
          if (ctx.spillFullOutput && result.actionable.length > 0) {
            const fullDump = scrub(result.actionable
              .map((m) => [
                `=== [${m.id}] ${m.subject} ===`,
                `From: ${m.from}`,
                `Date: ${m.date ?? 'unknown'} | Priority: ${m.priority} | Lang: ${m.lang}`,
                '',
                m.bodyFull ?? m.body ?? m.readError ?? '(empty)',
              ].join('\n'))
              .join('\n\n'));
            try {
              spill = await ctx.spillFullOutput({
                text: fullDump,
                label: 'himalaya-triage',
                spillDir: ctx.spillDir,
                redact: ctx.redact,
                patterns: ctx.patterns,
                noSpill: ctx.noSpill,
              });
            } catch (e) {
              spill = { path: null, error: scrub(e instanceof Error ? e.message : String(e)) };
            }
          }

          const payload = {
            ok: true,
            recipe: 'himalaya-triage',
            mailbox: scrub(result.mailbox),
            ...(result.account ? { account: scrub(result.account) } : {}),
            preset: result.preset,
            counts: result.counts,
            savings: result.savings,
            actionable: result.actionable.map((m) => ({
              id: m.id,
              date: m.date,
              from: scrub(m.from),
              subject: scrub(m.subject),
              unread: m.unread,
              priority: m.priority,
              lang: m.lang,
              needsTranslation: m.needsTranslation,
              ...(m.body !== undefined ? { body: scrub(m.body) } : {}),
              ...(m.bodyStats ? { bodyStats: m.bodyStats } : {}),
              ...(m.attachments ? {
                attachments: m.attachments.map((att) => ({
                  ...att,
                  ...(att.filename ? { filename: scrub(att.filename) } : {}),
                })),
              } : {}),
              ...(m.readError ? { readError: scrub(m.readError) } : {}),
            })),
            ...(result.moreActionable?.length ? {
              moreActionable: result.moreActionable.map((m) => ({
                id: m.id,
                date: m.date,
                from: scrub(m.from),
                subject: scrub(m.subject),
                unread: m.unread,
                priority: m.priority,
                lang: m.lang,
              })),
            } : {}),
            ...(result.alerts?.length ? {
              alerts: result.alerts.map((a) => ({
                id: a.id,
                date: a.date,
                from: scrub(a.from),
                subject: scrub(a.subject),
                unread: a.unread,
              })),
              ...(result.alertsTruncated ? { alertsTruncated: true } : {}),
            } : {}),
            ...(result.errors?.length ? { errors: result.errors.map((e) => scrub(String(e))) } : {}),
            ...(spill ? { spill } : {}),
          };

          return { exitCode: 0, payload };
        },
        (outcome) => (outcome.exitCode === 0 ? null : outcome.exitCode),
      );
    },
  },
};

export function matchNoisyHimalaya(firstSegment) {
  const trimmed = String(firstSegment ?? '').trim();
  if (!/^himalaya\s+(?:envelope\s+(?:list|search)|message\s+read)(?:\s|$)/.test(trimmed)) {
    return null;
  }
  if (/(?:^|\s)(?:--help|-h|--version)(?:\s|$)/.test(trimmed)) {
    return null;
  }
  return {
    recipe: 'himalaya-triage',
    suggestedCommand: 'mcp-code-mode himalaya-triage -- --unread',
    canRewrite: false,
  };
}

export const rules = [
  {
    recipe: 'himalaya-triage',
    match: matchNoisyHimalaya,
    canRewrite: false,
  },
];

// Conservative static regex for optional local Pi guard JSON rules (no nested quantifiers,
// leaves mailbox list, send/write commands, and --help/--version untouched).
export const piRules = [
  {
    recipe: 'himalaya-triage',
    pattern: '^himalaya\\s+(?:envelope\\s+(?:list|search)|message\\s+read)(?:\\s*$|\\s+(?!-h\\b|--help\\b|--version\\b))',
    suggestedCommand: 'mcp-code-mode himalaya-triage -- --unread',
  },
];

export default { apiVersion, capabilities, name, tools, recipes, rules, piRules };
