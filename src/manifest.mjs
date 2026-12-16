// Generic declarative CLI manifest adapter with anti-flag-injection validation
// and progressive tool discovery.
import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import {
  assertPositiveInt,
  assertRepo,
  execJson,
  execTool,
  SAFE_TOKEN_RE,
  ToolCallError,
} from './core.mjs';

const TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)*$/;
const PLACEHOLDER_RE = /\{\{([A-Za-z0-9_]+)\}\}/g;
const RESERVED_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor', 'describe', 'call']);
const VALID_PARAM_TYPES = new Set(['string', 'int', 'repo', 'safeToken', 'enum']);
const MANIFEST_EXAMPLE = '{"tools":{"ns.tool":{"cmd":"git","args":["status"],"parse":"text"}}}';

function describeType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function validateParam(toolName, paramName, spec = {}, rawValue) {
  const value = rawValue === undefined ? spec.default : rawValue;
  if (value === undefined || value === null || value === '') {
    if (spec.required) {
      throw new ToolCallError(toolName, `missing required parameter: ${paramName}`);
    }
    return undefined;
  }

  const type = spec.type ?? 'string';
  if (type === 'int') {
    return String(assertPositiveInt(toolName, paramName, value));
  }
  if (type === 'repo') {
    return assertRepo(toolName, value);
  }
  if (type === 'safeToken') {
    if (typeof value !== 'string' || !SAFE_TOKEN_RE.test(value)) {
      throw new ToolCallError(toolName, `${paramName} must be a safe non-flag token`);
    }
    return value;
  }
  if (type === 'enum') {
    const allowed = Array.isArray(spec.values) ? spec.values : [];
    if (typeof value !== 'string' || !allowed.includes(value)) {
      throw new ToolCallError(toolName, `${paramName} must be one of: ${allowed.join(', ')}`);
    }
    return value;
  }

  // Default: string (rejects non-strings and leading '-' unless spec.allowFlag === true)
  if (typeof value !== 'string') {
    throw new ToolCallError(toolName, `${paramName} must be a string (expected string, got ${describeType(value)})`);
  }
  if (value.length === 0) {
    if (spec.required) throw new ToolCallError(toolName, `${paramName} must be non-empty`);
    return undefined;
  }
  if (spec.allowFlag !== true && value.startsWith('-')) {
    throw new ToolCallError(toolName, `${paramName} must not start with '-' (flag injection blocked)`);
  }
  return value;
}

function collectAllowedKeys(argTemplates, paramsSpec) {
  const allowed = new Set(Object.keys(paramsSpec ?? {}));
  for (const template of argTemplates) {
    if (typeof template !== 'string') continue;
    for (const match of template.matchAll(PLACEHOLDER_RE)) {
      allowed.add(match[1]);
    }
  }
  return allowed;
}

function resolveArgv(toolName, argTemplates, paramsSpec, input, allowedKeys) {
  if (input === undefined) {
    input = {};
  } else if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ToolCallError(toolName, `input must be an object (got ${describeType(input)})`);
  }

  const unknown = Object.keys(input).filter((k) => !allowedKeys.has(k));
  if (unknown.length > 0) {
    const allowedList = allowedKeys.size > 0 ? [...allowedKeys].join(', ') : '(none)';
    throw new ToolCallError(
      toolName,
      `Unknown parameter(s) for "${toolName}": ${unknown.join(', ')}. Allowed: ${allowedList}`,
    );
  }

  const validated = new Map();
  for (const [paramName, spec] of Object.entries(paramsSpec ?? {})) {
    const raw = Object.hasOwn(input, paramName) ? input[paramName] : undefined;
    validated.set(paramName, validateParam(toolName, paramName, spec, raw));
  }

  const argv = [];
  for (const template of argTemplates) {
    if (typeof template !== 'string') {
      throw new ToolCallError(toolName, 'manifest args must be strings');
    }
    // Whole-argument placeholder: omit arg if optional param is undefined
    const exactMatch = /^\{\{([A-Za-z0-9_]+)\}\}$/.exec(template);
    if (exactMatch) {
      const key = exactMatch[1];
      if (!validated.has(key)) {
        const raw = Object.hasOwn(input, key) ? input[key] : undefined;
        validated.set(key, validateParam(toolName, key, { type: 'string', required: true }, raw));
      }
      if (validated.get(key) !== undefined) argv.push(validated.get(key));
      continue;
    }

    let missingOptional = false;
    const expanded = template.replace(PLACEHOLDER_RE, (_m, key) => {
      if (!validated.has(key)) {
        const raw = Object.hasOwn(input, key) ? input[key] : undefined;
        validated.set(key, validateParam(toolName, key, { type: 'string', required: true }, raw));
      }
      if (validated.get(key) === undefined) {
        missingOptional = true;
        return '';
      }
      return validated.get(key);
    });
    if (!missingOptional) argv.push(expanded);
  }
  return argv;
}

export function createManifestTools(manifest, sourceLabel = 'manifest') {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error(
      `manifest: expected object with a "tools" map, got ${describeType(manifest)}. Example: ${MANIFEST_EXAMPLE}`,
    );
  }
  if (!manifest.tools || typeof manifest.tools !== 'object' || Array.isArray(manifest.tools)) {
    throw new Error(
      `manifest.tools: expected object mapping "ns.tool" -> {cmd,args,...}, got ${describeType(manifest.tools)}. Example: ${MANIFEST_EXAMPLE}`,
    );
  }

  const flat = new Map();
  const catalog = [];

  for (const [name, def] of Object.entries(manifest.tools)) {
    const toolPath = `manifest.tools[${JSON.stringify(name)}]`;
    if (!TOOL_NAME_RE.test(name)) {
      throw new Error(
        `${toolPath}: invalid manifest tool name ${JSON.stringify(name)} (expected dot-separated identifiers like "ns.tool")`,
      );
    }
    const segments = name.split('.');
    if (segments.some((s) => RESERVED_SEGMENTS.has(s))) {
      throw new Error(`${toolPath}: reserved segment in manifest tool name ${JSON.stringify(name)}`);
    }
    if (!def || typeof def !== 'object' || Array.isArray(def)) {
      throw new Error(
        `${toolPath}: expected object {cmd,args?,params?,parse?,timeout?}, got ${describeType(def)}`,
      );
    }
    if (typeof def.cmd !== 'string' || def.cmd.trim().length === 0) {
      throw new Error(`${toolPath}.cmd: expected non-empty string, got ${describeType(def.cmd)}`);
    }
    if (def.args !== undefined) {
      if (!Array.isArray(def.args)) {
        throw new Error(`${toolPath}.args: expected array of strings, got ${describeType(def.args)}`);
      }
      for (let i = 0; i < def.args.length; i += 1) {
        if (typeof def.args[i] !== 'string') {
          throw new Error(
            `${toolPath}.args[${i}]: expected string, got ${describeType(def.args[i])}`,
          );
        }
      }
    }
    if (def.parse !== undefined && def.parse !== 'json' && def.parse !== 'text') {
      throw new Error(
        `${toolPath}.parse: expected "json" or "text", got ${typeof def.parse === 'string' ? JSON.stringify(def.parse) : describeType(def.parse)}`,
      );
    }
    if (def.timeout !== undefined && (!Number.isInteger(def.timeout) || def.timeout <= 0)) {
      throw new Error(
        `${toolPath}.timeout: expected positive integer (ms), got ${describeType(def.timeout)}`,
      );
    }
    if (def.params !== undefined) {
      if (!def.params || typeof def.params !== 'object' || Array.isArray(def.params)) {
        throw new Error(
          `${toolPath}.params: expected object mapping paramName -> {type?,required?,default?}, got ${describeType(def.params)}`,
        );
      }
      for (const [paramName, spec] of Object.entries(def.params)) {
        const paramPath = `${toolPath}.params[${JSON.stringify(paramName)}]`;
        if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
          throw new Error(
            `${paramPath}: expected object {type?,required?,default?,values?}, got ${describeType(spec)}`,
          );
        }
        if (spec.type !== undefined && !VALID_PARAM_TYPES.has(spec.type)) {
          const gotType = typeof spec.type === 'string' ? JSON.stringify(spec.type) : describeType(spec.type);
          throw new Error(
            `${paramPath}.type: invalid type ${gotType} (allowed: ${[...VALID_PARAM_TYPES].join(', ')})`,
          );
        }
      }
    }
    const argTemplates = def.args ?? [];
    const parse = def.parse === 'json' ? 'json' : 'text';
    const timeout = def.timeout ?? 180000;
    const paramsSpec = def.params ?? {};
    const allowedKeys = collectAllowedKeys(argTemplates, paramsSpec);

    const fn = async (input, opts) => {
      const signal = opts?.signal;
      const argv = resolveArgv(name, argTemplates, paramsSpec, input, allowedKeys);
      if (parse === 'json') {
        return execJson(name, def.cmd, argv, { timeout, signal });
      }
      return (await execTool(name, def.cmd, argv, { timeout, signal })).trim();
    };

    flat.set(name, fn);
    catalog.push({
      name,
      source: sourceLabel,
      description: typeof def.description === 'string' ? def.description : `Run ${def.cmd}`,
      params: Object.fromEntries(
        Object.entries(paramsSpec).map(([k, spec]) => [
          k,
          `${spec.type ?? 'string'}${spec.required ? ' (required)' : spec.default !== undefined ? ` (default: ${spec.default})` : ' (optional)'}`,
        ]),
      ),
      parse,
    });
  }

  return { flat, catalog };
}

export function loadManifest(manifestPath) {
  const fullPath = resolve(manifestPath);
  const raw = readFileSync(fullPath, 'utf8');
  const parsed = JSON.parse(raw);
  return createManifestTools(parsed, `manifest:${basename(fullPath)}`);
}
