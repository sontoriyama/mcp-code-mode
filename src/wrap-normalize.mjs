// Zero-dependency streaming normalizer for noisy CLI output (Escalón 0, v2.34.0).
//
// Separation of concerns: this module only NORMALIZES text; it never selects lines,
// clips lengths or truncates. The `wrap` recipe runs it before the head/tail/grep
// selection so the model sees signal, while the full redacted raw text stays in the
// spill on disk for exact grep. Every stage is deterministic and lossless in intent:
//   - strip ANSI SGR / OSC / 2-char escape sequences
//   - collapse carriage-return progress bars to the last state of the line
//   - dedupe consecutive identical lines with an explicit `×N` counter
//   - fold repetitive vendor stack frames (node_modules / site-packages) keeping
//     the root error line, app frames and the first vendor frame of each run

const ANSI_PATTERN = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[()][0-9A-Za-z]|\u001b[@-Z\\-_]/g;
const VENDOR_PATH = /(?:^|[\\/])(?:node_modules|site-packages|dist-packages)(?:[\\/]|$)/;
const NODE_FRAME = /^\s+at\s/;
const PYTHON_FRAME = /^\s+File ".*", line \d+/;

const DEFAULTS = Object.freeze({
  stripAnsi: true,
  collapseCarriageReturns: true,
  dedupe: true,
  foldVendorFrames: true,
});

function stripAnsiSequences(text, stats) {
  ANSI_PATTERN.lastIndex = 0;
  return text.replace(ANSI_PATTERN, () => {
    stats.ansiSequences += 1;
    return '';
  });
}

function collapseCarriageReturns(line, stats) {
  if (!line.includes('\r')) return line;
  const segments = line.split('\r');
  stats.carriageReturns += segments.length - 1;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (segments[i] !== '') return segments[i];
  }
  return '';
}

function isVendorFrame(line) {
  const trimmed = line.trimStart();
  if (NODE_FRAME.test(line)) return VENDOR_PATH.test(trimmed) ? 'node' : null;
  if (PYTHON_FRAME.test(line)) return VENDOR_PATH.test(line) ? 'python' : null;
  return null;
}

function indentOf(line) {
  return line.length - line.trimStart().length;
}

function isPythonContinuation(line, kind, frameIndent = 0) {
  if (kind !== 'python') return false;
  if (line.trim() === '') return false;
  if (PYTHON_FRAME.test(line) || NODE_FRAME.test(line)) return false;
  // Only lines deeper than the vendor frame are its continuation: in an indented
  // traceback the final `ValueError: ...` line sits at the frame's own level and must
  // survive so the exception message reaches the summary.
  return /^\s+\S/.test(line) && indentOf(line) > frameIndent;
}

/**
 * Creates a streaming normalizer. `push(chunk)` returns the normalized text that
 * became fully available; `flush()` returns the remaining normalized tail.
 * The concatenation of all outputs equals `normalizeOutput(input).text`.
 */
export function createNormalizer(options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const stats = {
    ansiSequences: 0,
    carriageReturns: 0,
    duplicateLines: 0,
    vendorFramesFolded: 0,
  };
  const state = {
    pending: '',
    lines: [], // normalized lines not yet rendered (released on every delta)
    terminated: true,
    open: false, // the last rendered delta ended mid-line (no trailing newline)
    lastLine: null,
    repeat: 0,
    vendor: null, // { first, folded, kind }
    inOsc: false,
    oscSawEsc: false,
    pendingEsc: false,
  };

  function stripCrossChunkOsc(input) {
    if (!input && !state.pendingEsc && !state.inOsc) return '';
    let out = '';
    for (let i = 0; i < input.length; i += 1) {
      const ch = input[i];
      if (state.inOsc) {
        if (state.oscSawEsc) {
          state.oscSawEsc = false;
          if (ch === '\\') {
            state.inOsc = false;
          } else if (ch === '\u001b') {
            state.oscSawEsc = true;
          } else if (ch === '\u0007') {
            state.inOsc = false;
          }
          continue;
        }
        if (ch === '\u0007') {
          state.inOsc = false;
          continue;
        }
        if (ch === '\u001b') {
          state.oscSawEsc = true;
        }
        continue;
      }
      if (state.pendingEsc) {
        state.pendingEsc = false;
        if (ch === ']') {
          state.inOsc = true;
          state.oscSawEsc = false;
          stats.ansiSequences += 1;
          continue;
        }
        out += '\u001b' + ch;
        continue;
      }
      if (ch === '\u001b') {
        state.pendingEsc = true;
        continue;
      }
      out += ch;
    }
    return out;
  }

  // Renders only what became available since the previous call: the lines already
  // delivered are dropped, so long outputs stay linear in time and flat in memory
  // (join-whole-history was quadratic; the concatenation still equals `normalizeOutput`).
  const delta = () => {
    const lines = state.lines;
    if (lines.length === 0) {
      if (state.terminated && state.open) {
        state.open = false;
        return '\n';
      }
      return '';
    }
    state.lines = [];
    let text = state.open ? '\n' : '';
    state.open = false;
    text += lines.join('\n');
    if (state.terminated) {
      text += '\n';
    } else {
      state.open = true;
    }
    return text;
  };

  function flushDedup() {
    if (state.lastLine === null) return;
    state.lines.push(state.lastLine);
    if (state.repeat > 1) state.lines.push(`  … (×${state.repeat})`);
    state.lastLine = null;
    state.repeat = 0;
  }

  function emit(line) {
    if (!opts.dedupe) {
      state.lines.push(line);
      return;
    }
    if (state.lastLine === line) {
      state.repeat += 1;
      stats.duplicateLines += 1;
      return;
    }
    flushDedup();
    state.lastLine = line;
    state.repeat = 1;
  }

  function flushVendor() {
    const run = state.vendor;
    if (!run) return;
    state.vendor = null;
    emit(run.first);
    if (run.folded > 0) {
      stats.vendorFramesFolded += run.folded;
      emit(`  … (${run.folded} more vendor frames folded)`);
    }
  }

  function processLine(rawLine) {
    let line = opts.stripAnsi ? stripAnsiSequences(rawLine, stats) : rawLine;
    line = opts.collapseCarriageReturns ? collapseCarriageReturns(line, stats) : line;
    if (!opts.foldVendorFrames) {
      emit(line);
      return;
    }
    const vendorKind = isVendorFrame(line);
    if (vendorKind) {
      if (state.vendor) {
        state.vendor.folded += 1;
        state.vendor.kind = vendorKind;
      } else {
        state.vendor = { first: line, folded: 0, kind: vendorKind, frameIndent: indentOf(line) };
      }
      return;
    }
    if (state.vendor && isPythonContinuation(line, state.vendor.kind, state.vendor.frameIndent)) {
      state.vendor.folded += 1;
      return;
    }
    flushVendor();
    emit(line);
  }

  function consumeTerminatedLines() {
    // Scan with an offset and slice the buffered remainder once per chunk: slicing the
    // whole remaining buffer per line copied the same bytes over and over (quadratic).
    const buffered = state.pending;
    let start = 0;
    let newlineIndex = buffered.indexOf('\n');
    while (newlineIndex !== -1) {
      const rawLine = buffered.slice(start, newlineIndex);
      start = newlineIndex + 1;
      state.terminated = true;
      processLine(rawLine);
      newlineIndex = buffered.indexOf('\n', start);
    }
    if (start > 0) state.pending = buffered.slice(start);
  }

  return {
    stats,
    push(chunk) {
      const raw = String(chunk ?? '');
      state.pending += opts.stripAnsi ? stripCrossChunkOsc(raw) : raw;
      consumeTerminatedLines();
      return delta();
    },
    flush() {
      if (opts.stripAnsi) {
        if (state.pendingEsc) {
          state.pendingEsc = false;
          state.pending += '\u001b';
        }
        // Unterminated OSC at EOF: discard state cleanly without leaking its payload.
        if (state.inOsc) {
          state.inOsc = false;
          state.oscSawEsc = false;
        }
      }
      if (state.pending.length > 0) {
        const rawLine = state.pending;
        state.pending = '';
        state.terminated = false;
        processLine(rawLine);
      }
      flushVendor();
      flushDedup();
      return delta();
    },
  };
}

/**
 * One-shot normalization for a complete text.
 * @returns {{ text: string, changed: boolean, stats: { ansiSequences: number, carriageReturns: number, duplicateLines: number, vendorFramesFolded: number } }}
 */
export function normalizeOutput(text, options = {}) {
  const input = String(text ?? '');
  const normalizer = createNormalizer(options);
  const output = normalizer.push(input) + normalizer.flush();
  return {
    text: output,
    changed: output !== input,
    stats: normalizer.stats,
  };
}
