// Issue #341: what the inbound action returned, checked before anything goes
// back to the caller. No imports, so the supervisor, inbound.ts and the unit
// tests share it without pulling in the rest of the kernel.

// The largest answer body, as JSON text.
export const ANSWER_MAX_BYTES = 16 * 1024;

// The outcome of one call to the inbound action (supervisor.ts callInbound).
// `detail` is for the plugin log only, never for the caller.
export type InboundOutcome =
  | { ok: true; status: number; body: string; ms: number }
  | { ok: false; reason: "unreachable" | "input" | "failed" | "timeout"; detail: string; ms?: number };

// The action returns { status?, body? }, or nothing: status an integer from
// 200 to 499 (200 when left out), body any JSON value (null when left out)
// of at most ANSWER_MAX_BYTES once serialized. Any other key, or any other
// shape, is a problem: the caller gets the fixed 502.
export function answerOf(result: unknown): { status: number; body: string } | { problem: string } {
  if (result === undefined || result === null) return { status: 200, body: "null" };
  if (typeof result !== "object" || Array.isArray(result)) return { problem: "the inbound action must return { status?, body? } or nothing" };
  const r = result as Record<string, unknown>;
  const extra = Object.keys(r).filter((k) => k !== "status" && k !== "body");
  if (extra.length) return { problem: `the inbound action returned keys other than status and body: ${extra.slice(0, 5).join(", ")}` };
  const status = r.status ?? 200;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 200 || status > 499) return { problem: "the inbound action's status must be a whole number from 200 to 499" };
  let body: string;
  try {
    body = JSON.stringify(r.body ?? null);
  } catch {
    return { problem: "the inbound action's body is not JSON" };
  }
  if (body === undefined) return { problem: "the inbound action's body is not JSON" };
  if (new TextEncoder().encode(body).byteLength > ANSWER_MAX_BYTES) return { problem: `the inbound action's body is larger than ${ANSWER_MAX_BYTES} bytes as JSON` };
  return { status, body };
}
