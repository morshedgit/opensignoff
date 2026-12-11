// The switch and the handle for FakeCore (fake-core.ts), FOR TESTS ONLY,
// kept apart so that loading them never loads cloudflare:workers.
import type { FakeCore } from "./fake-core.ts";
import { testMode, type KernelEnv, type Remote } from "./env.ts";

// Usable only when the test harness turns it on (SPIKE_ROUTES and FAKE_CORE
// both "1"; neither is in wrangler.jsonc). In any other build the EVENTS,
// WORKFLOWS and NOTIFY stubs refuse every call, and the CRM does not log here.
export const fakeCoreOn = (env: KernelEnv) => testMode(env) && env.FAKE_CORE_ON === "1";

export function fakeCore(env: KernelEnv): Remote<FakeCore> {
  if (!fakeCoreOn(env)) throw new Error("this core module is not available yet");
  return env.FAKE_CORE.getByName("core") as unknown as Remote<FakeCore>;
}
