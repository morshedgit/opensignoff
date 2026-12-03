// The call time limit (issue #46). A separate file so plain Node tests can
// import it; stubs.ts re-exports it.
import { testMode } from "./env.ts";

// How long a call's stubs work after the call starts (issue #46). The
// Cloudflare runtime puts no wall-clock limit on a Durable Object RPC call
// into a Dynamic Worker while its caller is connected, so without this a call
// that never settles keeps its stubs alive until the supervisor restarts.
// Working assumption: 5 minutes, the most CPU time a Worker invocation can be
// given, and half the default 10-minute Workflows step timeout that bounds
// event deliveries and workflow call steps. Tests lower it (never raise it) with the
// test-only TEST_CALL_LIMIT_MS, honoured only when SPIKE_ROUTES is "1".
export const CALL_LIMIT_MS = 5 * 60_000;
export function callLimitMs(env: { SPIKE_ROUTES?: string; TEST_CALL_LIMIT_MS?: string }): number {
  if (testMode(env) && env.TEST_CALL_LIMIT_MS) {
    const ms = Number(env.TEST_CALL_LIMIT_MS);
    if (Number.isFinite(ms) && ms > 0) return Math.min(ms, CALL_LIMIT_MS);
  }
  return CALL_LIMIT_MS;
}
