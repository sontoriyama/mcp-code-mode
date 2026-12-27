#!/usr/bin/env node
// Package bin dispatcher: the hook evaluator is short-circuited before the full CLI
// module graph (MCP bridge, sandbox, plugins) is imported; everything else loads run.mjs.
const argv = process.argv.slice(2);
// Only a bare hook-eval invocation takes the fast path: any other flag combination falls back to
// run.mjs so parse/validation error messages stay byte-identical to the full CLI.
function isBareHookEval(args) {
  let expectValue = false;
  let sawHook = false;
  for (const arg of args) {
    if (expectValue) {
      // A value-taking flag whose next token is another flag is a malformed invocation; run.mjs
      // owns the baseline error text for those, so fall back instead of evaluating.
      if (arg.startsWith('-')) return false;
      expectValue = false;
      continue;
    }
    if (arg === '--hook-eval' || arg === '--enforce-mode') {
      if (arg === '--hook-eval') sawHook = true;
      expectValue = true;
      continue;
    }
    if (/^--hook-eval=/.test(arg)) { sawHook = true; continue; }
    if (/^--enforce-mode=/.test(arg)) continue;
    return false;
  }
  return sawHook;
}
const isHookEval = isBareHookEval(argv);

try {
  if (isHookEval) {
    const { runHookEvalCli } = await import('./hook-eval-cli.mjs');
    await runHookEvalCli();
  } else {
    const { runCliMain } = await import('./run.mjs');
    await runCliMain();
  }
} catch (e) {
  console.error(`[codemode] fatal: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
}
