// Reference autonomous batch program for CI and audited pipelines.
// Demonstrates bounded concurrency (mapBounded with settle: true),
// zero-loss spill storage for raw details, and a compact bounded summary.
//
// Usage:
//   MCP_AUDIT_HMAC_KEY="<64-hex>" mcp-code-mode \
//     --profile ci-readonly --audit-log ./audit.ndjson \
//     examples/ci/autonomous-batch-audit.program.mjs '{"items":[{"id":"a","payload":"ok"}]}'

export default async function run({ args, mapBounded, spill }) {
  const items = Array.isArray(args?.items) ? args.items : [];
  const concurrency = Number.isInteger(args?.concurrency) && args.concurrency > 0
    ? Math.min(args.concurrency, 8)
    : 4;
  const maxSummaryItems = Number.isInteger(args?.maxSummaryItems) && args.maxSummaryItems > 0
    ? Math.min(args.maxSummaryItems, 50)
    : 10;

  const outcomes = await mapBounded(
    items,
    concurrency,
    async (item) => {
      const id = String(item?.id ?? 'unknown');
      const payload = typeof item?.payload === 'string'
        ? item.payload
        : JSON.stringify(item?.payload ?? null);
      if (item?.fail) {
        throw new Error(`item ${id} failed: ${item.fail}`);
      }
      return {
        id,
        bytes: payload.length,
        preview: payload.slice(0, 80),
      };
    },
    { settle: true },
  );

  const succeeded = [];
  const failed = [];
  for (let i = 0; i < outcomes.length; i += 1) {
    const entry = outcomes[i];
    if (entry.ok) {
      succeeded.push(entry.value);
    } else {
      failed.push({
        index: i,
        id: String(items[i]?.id ?? 'unknown'),
        error: entry.error?.message ?? 'unknown error',
      });
    }
  }

  let spillPath = null;
  if (spill && typeof spill.save === 'function' && (succeeded.length > maxSummaryItems || failed.length > 0)) {
    const saved = spill.save(JSON.stringify({ succeeded, failed }), 'ci-batch-audit');
    spillPath = saved?.path ?? null;
  }

  return {
    total: items.length,
    okCount: succeeded.length,
    failedCount: failed.length,
    sample: succeeded.slice(0, maxSummaryItems),
    failures: failed.slice(0, maxSummaryItems),
    ...(spillPath ? { spillPath } : {}),
  };
}
