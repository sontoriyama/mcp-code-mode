// Shared user-program wrapper text (v2.12.0, round 3).
// Keeping the compile wrapper and the syntax-error probe in one place makes the
// line offsets (CODE_BODY_WRAPPER_LINES / SYNTAX_PROBE_WRAPPER_LINES) explicit and
// prevents the compiled source and the parser probe from drifting apart.

export const CODE_SOURCE_URL = '\n//# sourceURL=codemode-program.js';

// Body passed to AsyncFunction(): AsyncFunction adds 2 header lines before the body
// (`async function anonymous(...\n) {`), and `"use strict";\n` occupies 1 line, so
// user line 1 is compiled line 4 and the offset is 3.
export const CODE_BODY_WRAPPER_LINES = 3;

export function buildUserProgramBody(source) {
  return `"use strict";\n${source}${CODE_SOURCE_URL}`;
}

// Standalone function wrapper used only to ask the JS parser for a caret position.
// The parameter list mirrors the compiled AsyncFunction parameters (src/inline-worker.mjs
// and the in-process runner) so duplicate declarations such as `let execTool = 1;` fail
// in the probe exactly as they fail at compile time.
const SYNTAX_PROBE_HEADER = 'async function anonymous(tools, args, mapBounded, execTool, execJson, spill, state, listTools, callTool, signal, console) {\n"use strict";\n';

// Header lines before user line 1 in the probe below: the function line and the
// `"use strict";` line (2).
export const SYNTAX_PROBE_WRAPPER_LINES = 2;

export function buildSyntaxProbeProgram(source) {
  return `${SYNTAX_PROBE_HEADER}${source}\n}`;
}
