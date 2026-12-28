// Canonical names of built-in CLI plugins (round 11n).
// Leaf module with no imports: the hook evaluator reuses these names without pulling in the
// full tools module graph, and tools.mjs asserts its plugin table matches this list.
export const BUILTIN_PLUGIN_NAMES = Object.freeze(['gh', 'engram', 'moli', 'obscura']);
