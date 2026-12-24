// Read every page of a PR's reviews and comments in one turn; keep the raw JSON on disk.
// Usage: mcp-code-mode examples/pr-comments.program.mjs '{"repo":"owner/repo","pr":123}'

export default async function run({ args, execJson, spill }) {
  const { repo, pr, limit = 20 } = args;
  // --slurp wraps all pages in one array (it cannot be combined with --jq).
  const all = async (route) => (await execJson('gh.api', 'gh', ['api', `repos/${repo}/${route}`, '--paginate', '--slurp'])).flat();
  const [review, inline, conversation] = await Promise.all([
    all(`pulls/${pr}/reviews`),
    all(`pulls/${pr}/comments`),
    all(`issues/${pr}/comments`),
  ]);
  const { path } = spill.save({ review, inline, conversation }, 'pr-comments');

  const items = Object.entries({ review, inline, conversation }).flatMap(([kind, list]) => list
    .filter((c) => c.body?.trim())
    .map((c) => ({
      kind,
      author: c.user?.login,
      association: c.author_association,
      at: c.submitted_at ?? c.created_at,
      ...(c.path ? { where: `${c.path}:${c.line ?? c.original_line}` } : {}),
      body: c.body.replace(/\s+/g, ' ').trim().slice(0, 160),
    })));
  items.sort((a, b) => String(b.at).localeCompare(String(a.at))); // newest first

  return {
    totals: { review: review.length, inline: inline.length, conversation: conversation.length },
    items: items.slice(0, limit),
    omitted: Math.max(0, items.length - limit),
    rawPath: path,
  };
}
