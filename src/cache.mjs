// Call cache for read-only tool calls (M5, see odd/tasks/sprint-3-final.md S2).
//
// One entry per (alias, tool, canonical args) key, stored as a single JSON file
// under the cache directory. Entries are written atomically with mode 0o600 and
// are never trusted blindly: an unreadable, malformed or foreign entry is a miss,
// never an error. Age is the file mtime, so the TTL is a property of the file and
// not of anything parsed out of it.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { currentCallScope, noteCacheHit } from './audit.mjs';

export const CACHE_ENTRY_VERSION = 1;
export const DEFAULT_PLUGIN_CACHE_TTL_MS = 60_000;

const cacheStatsStorage = new AsyncLocalStorage();

export function runWithCacheStatsScope(fn) {
  return cacheStatsStorage.run(new WeakMap(), fn);
}

// Capture the active stats scope so a later callback (a worker RPC handler, whose event
// emitter may not inherit the async context on every runtime) records into the same run.
export function captureCacheStatsScope() {
  const map = cacheStatsStorage.getStore();
  return (fn) => (map ? cacheStatsStorage.run(map, fn) : fn());
}

// Deterministic JSON: object keys sorted at every depth, cycles and unsupported
// values collapsed to null. Two programs that pass the same arguments in a
// different key order must produce the same cache key.
export function canonicalJson(value) {
  const seen = new Set();
  const walk = (input) => {
    if (input === null) return null;
    const kind = typeof input;
    if (kind === 'string' || kind === 'boolean') return input;
    if (kind === 'number') return Number.isFinite(input) ? input : null;
    if (kind === 'bigint') return input.toString();
    if (kind === 'undefined' || kind === 'function' || kind === 'symbol') return null;
    if (Array.isArray(input)) return input.map(walk);
    if (kind === 'object') {
      if (seen.has(input)) return null;
      seen.add(input);
      const out = {};
      for (const key of Object.keys(input).sort()) out[key] = walk(input[key]);
      seen.delete(input);
      return out;
    }
    return null;
  };
  const encoded = JSON.stringify(walk(value ?? {}));
  return encoded === undefined ? '{}' : encoded;
}

export function cacheKey(alias, tool, args) {
  return createHash('sha256')
    .update(`${alias}|${tool}|${canonicalJson(args ?? {})}`)
    .digest('hex');
}

export function createCallCache({ dir, ttlMs = 0, now = () => Date.now() } = {}) {
  if (typeof dir !== 'string' || dir.trim() === '') throw new Error('cache dir is required');
  const root = resolve(dir);
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 0;
  let hits = 0;
  let misses = 0;
  let maxHitAgeMs = null;
  const scopeToken = {};

  const fileFor = (key) => resolve(root, `${key}.json`);

  const getScope = () => {
    const map = cacheStatsStorage.getStore();
    if (!map) return null;
    let s = map.get(scopeToken);
    if (!s) {
      s = { hits: 0, misses: 0, maxAgeMs: null };
      map.set(scopeToken, s);
    }
    return s;
  };

  const recordMiss = () => {
    misses += 1;
    const scope = getScope();
    if (scope) scope.misses += 1;
  };

  const get = (key, { defaultTtlMs = 0 } = {}) => {
    // Per-run noCache: bypass reads without touching the hit/miss counters.
    if (currentCallScope()?.noCache) return { hit: false };
    const path = fileFor(key);
    let stat;
    try {
      stat = statSync(path);
    } catch {
      recordMiss();
      return { hit: false };
    }
    const effectiveTtl = ttl > 0 ? ttl : (Number.isFinite(defaultTtlMs) && defaultTtlMs > 0 ? defaultTtlMs : 0);
    const elapsedMs = now() - stat.mtimeMs;
    if (!stat.isFile() || (effectiveTtl > 0 && elapsedMs >= effectiveTtl)) {
      recordMiss();
      return { hit: false };
    }
    let entry;
    try {
      entry = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      recordMiss();
      return { hit: false };
    }
    if (!entry || entry.v !== CACHE_ENTRY_VERSION || !Object.hasOwn(entry, 'value')) {
      recordMiss();
      return { hit: false };
    }
    const ageMs = Math.max(0, Math.floor(elapsedMs));
    hits += 1;
    maxHitAgeMs = maxHitAgeMs === null ? ageMs : Math.max(maxHitAgeMs, ageMs);
    const scope = getScope();
    if (scope) {
      scope.hits += 1;
      scope.maxAgeMs = scope.maxAgeMs === null ? ageMs : Math.max(scope.maxAgeMs, ageMs);
    }
    noteCacheHit();
    return { hit: true, value: entry.value, ageMs };
  };

  const set = (key, value) => {
    if (currentCallScope()?.noCache) return false;
    try {
      mkdirSync(root, { recursive: true });
      const tmp = resolve(root, `.tmp.${process.pid}.${randomBytes(6).toString('hex')}`);
      writeFileSync(tmp, JSON.stringify({ v: CACHE_ENTRY_VERSION, key, createdAt: now(), value }), {
        mode: 0o600,
        flag: 'wx',
      });
      renameSync(tmp, fileFor(key));
      return true;
    } catch {
      return false;
    }
  };

  const stats = () => {
    const scope = getScope();
    if (scope) {
      return {
        hits: scope.hits,
        misses: scope.misses,
        ...(scope.hits > 0 && scope.maxAgeMs !== null ? { ageMs: scope.maxAgeMs } : {}),
      };
    }
    return {
      hits,
      misses,
      ...(hits > 0 && maxHitAgeMs !== null ? { ageMs: maxHitAgeMs } : {}),
    };
  };

  return { dir: root, ttlMs: ttl, fileFor, key: cacheKey, get, set, stats };
}
