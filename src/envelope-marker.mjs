// Single source of the additive response-envelope marker.
//
// Every JSON envelope emitted by the runner (program envelopes in full/compact/truncated form,
// `--serve-mcp` run_code envelopes and every recipe payload) must carry `envelope: "json"`
// immediately after `ok`. Spread this constant instead of writing the literal again: the key is
// inserted at the spread position, so `{ ok, ...JSON_ENVELOPE_MARKER, ... }` keeps the documented
// order and one edit changes every envelope (or proves, by its absence, an unmarked shape).
//
// The `wrap` recipe passthrough wrapper under `--format json` is the only envelope whose marker is
// `"passthrough"`; it is built in one place (src/recipes.mjs) and is deliberately not this constant.
export const JSON_ENVELOPE_MARKER = Object.freeze({ envelope: 'json' });
