// Digest of an approval payload, sent with the decision as `shownDigest` so
// the kernel can refuse a decision about content that changed after the
// approver saw it (docs/shell.md section 4). The kernel computes the same
// digest over the payload it stored.
//
// Canonical JSON: object keys sorted by UTF-16 code unit order, no
// whitespace, arrays in order, strings and numbers as JSON.stringify writes
// them. Then SHA-256 over the UTF-8 bytes, as lowercase hex.

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const s = JSON.stringify(value);
    if (s === undefined) throw new Error("canonicalJson: value is not JSON");
    return s;
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>)
    .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

export async function payloadDigest(payload: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(payload));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
