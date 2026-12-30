// Official opt-in Level B plugin: sentry (app vs vendor frames & breadcrumbs slimmer).
// Load explicitly with: --plugin-dir examples/plugins/sentry
// Zero external dependencies; Node.js >=20 ESM. Side-effect free on import.

export const apiVersion = 1;
export const capabilities = Object.freeze({ requiresExec: false, requiresNetwork: false });
export const name = 'sentry';

const DEFAULT_MAX_BREADCRUMBS = 5;

function serializedLen(value) {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

function isSentryPayload(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
  const hasId = Boolean(node.eventID || node.event_id || node.issueId || node.id);
  const hasSignal = Boolean(node.exception || node.breadcrumbs || node.culprit);
  return hasId && hasSignal;
}

function projectSentryEvent(node, options = {}) {
  const inputChars = serializedLen(node);
  const maxBreadcrumbs = Number.isInteger(options?.maxBreadcrumbs) ? options.maxBreadcrumbs : DEFAULT_MAX_BREADCRUMBS;

  const exceptions = Array.isArray(node.exception?.values) ? node.exception.values : [];
  const appFrames = [];
  let vendorFrameCount = 0;

  for (const exc of exceptions) {
    const frames = Array.isArray(exc?.stacktrace?.frames) ? exc.stacktrace.frames : [];
    for (const frame of frames) {
      if (frame?.in_app === true) {
        appFrames.push({
          file: frame.filename ?? frame.abs_path ?? null,
          fn: frame.function ?? '<anonymous>',
          ...(Number.isInteger(frame.lineno) ? { line: frame.lineno } : {}),
        });
      } else {
        vendorFrameCount += 1;
      }
    }
  }

  const rawBreadcrumbs = Array.isArray(node.breadcrumbs?.values)
    ? node.breadcrumbs.values
    : (Array.isArray(node.breadcrumbs) ? node.breadcrumbs : []);
  const keptBreadcrumbs = rawBreadcrumbs.slice(-maxBreadcrumbs).map((b) => ({
    ...(b?.timestamp ? { ts: b.timestamp } : {}),
    ...(b?.category ? { category: b.category } : {}),
    ...(b?.level ? { level: b.level } : {}),
    message: String(b?.message ?? '').slice(0, 200),
  }));
  const omittedBreadcrumbs = Math.max(0, rawBreadcrumbs.length - keptBreadcrumbs.length);

  const primaryExc = exceptions[exceptions.length - 1];
  const out = {
    ...(node.issueId ? { issueId: node.issueId } : {}),
    ...(node.eventID || node.event_id || node.id ? { eventId: node.eventID ?? node.event_id ?? node.id } : {}),
    ...(node.culprit ? { culprit: node.culprit } : {}),
    ...(node.title ? { title: node.title } : {}),
    ...(node.level ? { level: node.level } : {}),
    ...(node.count !== undefined ? { count: node.count } : {}),
    ...(node.userCount !== undefined ? { userCount: node.userCount } : {}),
    ...(primaryExc ? { exception: { type: primaryExc.type, value: String(primaryExc.value ?? '').slice(0, 300) } } : {}),
    ...(appFrames.length > 0 ? { appFrames } : {}),
    ...(vendorFrameCount > 0 ? { vendorFramesFolded: vendorFrameCount } : {}),
    ...(keptBreadcrumbs.length > 0 ? { breadcrumbs: keptBreadcrumbs } : {}),
    ...(omittedBreadcrumbs > 0 ? { omittedBreadcrumbs } : {}),
  };

  const outputChars = serializedLen(out);
  if (outputChars >= inputChars) {
    return { value: node, changed: false, stats: { inputChars, outputChars: inputChars, foldedNodes: 0 } };
  }
  return {
    value: out,
    changed: true,
    stats: {
      inputChars,
      outputChars,
      foldedNodes: vendorFrameCount + omittedBreadcrumbs,
    },
  };
}

export const projectors = [
  {
    name: 'sentry-event',
    match: isSentryPayload,
    project: projectSentryEvent,
  },
];

export default { apiVersion, capabilities, name, projectors };
