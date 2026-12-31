const PRESERVED_ENV_KEYS = new Set(['CODEMODE_REQUIRE_QUICKJS']);

export function resetCodeModeEnv(env = process.env) {
  const removed = [];
  for (const key of Object.keys(env)) {
    if (PRESERVED_ENV_KEYS.has(key)) continue;
    if (key.startsWith('MCP_CODE_MODE_') || key.startsWith('CODEMODE_')) {
      delete env[key];
      removed.push(key);
    }
  }
  return removed;
}

resetCodeModeEnv(process.env);
process.env.CODEMODE_NO_CONFIG = '1';
process.env.CODEMODE_NO_TELEMETRY = '1';
