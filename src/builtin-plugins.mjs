// Canonical names of built-in CLI plugins and recipes (round 11n).
// Leaf module with no imports: the hook evaluator and plugin loader reuse these names without
// pulling in the full tools or recipes module graphs.
export const BUILTIN_PLUGIN_NAMES = Object.freeze(['gh', 'engram', 'moli', 'obscura']);
export const BUILTIN_RECIPE_NAMES = Object.freeze(['test', 'build', 'gh-prs', 'gh-ci', 'mcp-batch', 'wrap']);
