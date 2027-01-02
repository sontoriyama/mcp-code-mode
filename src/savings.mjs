// Additive savings field: bytes of upstream payloads versus bytes actually delivered.
// Monotone fixed point against the serialized payload; omitted when it cannot save bytes.
function finiteBytes(value) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function savingsFixedPoint(rawBytes, measure) {
  const raw = Math.round(Number(rawBytes));
  if (!Number.isFinite(raw) || raw <= 0) return null;
  let sent = finiteBytes(measure(null).bytes);
  if (sent === null) return null;
  if (raw <= sent) return null;
  let cand = null;
  for (let pass = 0; pass < 6; pass += 1) {
    const avoided = raw - sent;
    if (!Number.isFinite(avoided) || avoided <= 0) return null;
    if (!Number.isFinite(sent) || sent < 0) return null;
    cand = { rawBytes: raw, sentBytes: sent, avoided };
    const next = measure(cand);
    const nextSent = finiteBytes(next.bytes);
    if (nextSent === null) return null;
    if (nextSent === sent) return { savings: cand, text: next.text };
    sent = nextSent;
  }
  return null;
}

export function computeEnvelopeSavingsWithText(rawBytes, serializeCandidate) {
  return savingsFixedPoint(rawBytes, (cand) => {
    const text = serializeCandidate(cand);
    return {
      text,
      bytes: typeof text === 'string' ? Buffer.byteLength(text, 'utf8') : NaN,
    };
  });
}

export function computeEnvelopeSavings(rawBytes, measureBytes) {
  const result = savingsFixedPoint(rawBytes, (cand) => ({ text: null, bytes: measureBytes(cand) }));
  return result ? result.savings : null;
}
