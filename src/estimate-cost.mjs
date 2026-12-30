// Offline schema-token cost estimator (`--estimate-cost <file>`, I6).
// Zero dependencies, never spawns any upstream MCP server.
import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { isSelfMcpEntry, parseCodexTomlServers } from './migrate.mjs';

export const BREAK_EVEN_TOOLS = 15;
export const CODEMODE_CATALOG_LIMIT_0_TOKENS = 1900;
export const MAX_ESTIMATE_FILE_BYTES = 5 * 1024 * 1024;
const DEFAULT_TOOLS_PER_SERVER = 10;
const EST_TOKENS_PER_TOOL = 180;

// Conservative, transparent tool-count heuristics for well-known MCP servers when only
// a harness config (not a live tools/list dump) is provided.
const KNOWN_SERVER_TOOL_ESTIMATES = [
  [/github/i, 26],
  [/playwright/i, 22],
  [/chrome[-_]?devtools|devtools/i, 26],
  [/filesystem|fs\b/i, 14],
  [/postgres|supabase|sqlite|mysql/i, 8],
  [/linear/i, 18],
  [/jira|atlassian|confluence/i, 24],
  [/notion/i, 16],
  [/slack/i, 14],
  [/sentry/i, 12],
  [/engram/i, 14],
  [/context7/i, 2],
  [/fetch|firecrawl/i, 6],
  [/tavily|brave|exa/i, 4],
];

function estimateToolsForServer(alias, entry) {
  if (Array.isArray(entry?.tools)) {
    const chars = entry.tools.reduce((acc, t) => acc + JSON.stringify(t).length, 0);
    return {
      tools: entry.tools.length,
      tokens: Math.ceil(chars / 4),
      source: 'declared-tools',
    };
  }
  if (Number.isInteger(entry?.estimatedTools) && entry.estimatedTools >= 0) {
    return {
      tools: entry.estimatedTools,
      tokens: entry.estimatedTools * EST_TOKENS_PER_TOOL,
      source: 'declared-estimate',
    };
  }
  const haystack = [
    alias,
    typeof entry?.command === 'string' ? entry.command : '',
    ...(Array.isArray(entry?.args) ? entry.args.filter((a) => typeof a === 'string') : []),
    typeof entry?.url === 'string' ? entry.url : '',
  ].join(' ');
  for (const [re, count] of KNOWN_SERVER_TOOL_ESTIMATES) {
    if (re.test(haystack)) {
      return { tools: count, tokens: count * EST_TOKENS_PER_TOOL, source: 'heuristic-known' };
    }
  }
  return {
    tools: DEFAULT_TOOLS_PER_SERVER,
    tokens: DEFAULT_TOOLS_PER_SERVER * EST_TOKENS_PER_TOOL,
    source: 'heuristic-default',
  };
}

export function estimateConfigCost(filePath) {
  const fullPath = resolve(filePath);
  const fd = openSync(fullPath, 'r');
  let raw;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`config path is not a regular file: ${fullPath}`);
    }
    if (st.size > MAX_ESTIMATE_FILE_BYTES) {
      throw new Error(`config file exceeds maximum size (${MAX_ESTIMATE_FILE_BYTES} bytes): ${fullPath}`);
    }
    raw = readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
  const ext = extname(fullPath).toLowerCase();

  let serversMap = null;
  let directToolsArray = null;

  if (ext === '.toml') {
    serversMap = parseCodexTomlServers(raw).servers;
  } else {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`invalid JSON in ${fullPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (Array.isArray(parsed?.tools)) {
      directToolsArray = parsed.tools;
    } else if (parsed && typeof parsed === 'object') {
      serversMap = parsed.mcpServers ?? parsed.servers ?? null;
    }
  }

  if (directToolsArray) {
    const totalChars = directToolsArray.reduce((acc, t) => acc + JSON.stringify(t).length, 0);
    const estimatedSchemaTokensPerTurn = Math.ceil(totalChars / 4);
    const estimatedTools = directToolsArray.length;
    const aboveBreakEven = estimatedSchemaTokensPerTurn > CODEMODE_CATALOG_LIMIT_0_TOKENS;
    const netSavingsPerTurn = Math.max(0, estimatedSchemaTokensPerTurn - CODEMODE_CATALOG_LIMIT_0_TOKENS);
    return {
      ok: true,
      file: fullPath,
      mode: 'tools-list',
      serverCount: 1,
      estimatedTools,
      estimatedSchemaTokensPerTurn,
      codeModeTokensPerTurn: CODEMODE_CATALOG_LIMIT_0_TOKENS,
      netSavingsPerTurn,
      breakEvenTools: BREAK_EVEN_TOOLS,
      aboveBreakEven,
      servers: [],
      recommendation: aboveBreakEven
        ? `Above break-even (schema ~${estimatedSchemaTokensPerTurn} tok/turn > ~${CODEMODE_CATALOG_LIMIT_0_TOKENS}, ~${BREAK_EVEN_TOOLS}-tool guidance): mcp-code-mode --catalog-limit 0 saves ~${netSavingsPerTurn} est. tokens/turn.`
        : `Below break-even (schema ~${estimatedSchemaTokensPerTurn} tok/turn <= ~${CODEMODE_CATALOG_LIMIT_0_TOKENS}, ~${BREAK_EVEN_TOOLS}-tool guidance): direct MCP is lighter than mcp-code-mode for this catalog.`,
    };
  }

  if (!serversMap || typeof serversMap !== 'object' || Array.isArray(serversMap)) {
    throw new Error(`unsupported MCP config format in ${fullPath} (expected mcpServers, servers, tools[], or TOML [mcp_servers.*])`);
  }

  const servers = [];
  let estimatedTools = 0;
  let estimatedSchemaTokensPerTurn = 0;

  for (const [alias, entry] of Object.entries(serversMap)) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.disabled === true || entry.enabled === false) continue;
    if (isSelfMcpEntry(alias, entry)) continue;
    const est = estimateToolsForServer(alias, entry);
    estimatedTools += est.tools;
    estimatedSchemaTokensPerTurn += est.tokens;
    servers.push({
      alias,
      estimatedTools: est.tools,
      estimatedTokensPerTurn: est.tokens,
      source: est.source,
    });
  }

  const aboveBreakEven = estimatedSchemaTokensPerTurn > CODEMODE_CATALOG_LIMIT_0_TOKENS;
  const netSavingsPerTurn = Math.max(0, estimatedSchemaTokensPerTurn - CODEMODE_CATALOG_LIMIT_0_TOKENS);

  return {
    ok: true,
    file: fullPath,
    mode: 'config',
    serverCount: servers.length,
    estimatedTools,
    estimatedSchemaTokensPerTurn,
    codeModeTokensPerTurn: CODEMODE_CATALOG_LIMIT_0_TOKENS,
    netSavingsPerTurn,
    breakEvenTools: BREAK_EVEN_TOOLS,
    aboveBreakEven,
    servers,
    recommendation: aboveBreakEven
      ? `Above break-even (schema ~${estimatedSchemaTokensPerTurn} tok/turn > ~${CODEMODE_CATALOG_LIMIT_0_TOKENS}, ~${BREAK_EVEN_TOOLS}-tool guidance): absorbing ${servers.length} server(s) behind mcp-code-mode --catalog-limit 0 saves ~${netSavingsPerTurn} est. tokens/turn.`
      : `Below break-even (schema ~${estimatedSchemaTokensPerTurn} tok/turn <= ~${CODEMODE_CATALOG_LIMIT_0_TOKENS}, ~${BREAK_EVEN_TOOLS}-tool guidance): direct MCP is lighter than mcp-code-mode for this config.`,
  };
}

export function formatEstimateCostReport(report) {
  const lines = [
    `[codemode] --estimate-cost ${report.file}`,
    `  servers:          ${report.serverCount}`,
    `  est. tools:       ${report.estimatedTools} (break-even: ~${report.breakEvenTools})`,
    `  est. schema/turn: ~${report.estimatedSchemaTokensPerTurn} tok (vs ~${report.codeModeTokensPerTurn} tok with --catalog-limit 0)`,
    `  est. savings:     ~${report.netSavingsPerTurn} tok/turn`,
    `  verdict:          ${report.aboveBreakEven ? 'ABOVE BREAK-EVEN' : 'BELOW BREAK-EVEN'}`,
    `  recommendation:   ${report.recommendation}`,
  ];
  if (report.servers.length > 0) {
    lines.push('  breakdown:');
    for (const s of report.servers) {
      lines.push(`    - ${s.alias}: ~${s.estimatedTools} tools, ~${s.estimatedTokensPerTurn} est. tok/turn (${s.source})`);
    }
  }
  return lines.join('\n');
}
