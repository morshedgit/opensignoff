// Bindings the kernel's loader, stubs and approval queue use.
import type { ApprovalQueue, TicketParams } from "./approvals.ts";
import type { EventParams } from "./events.ts";
import type { PluginRunParams } from "./workflows.ts";
import type { FakeCore } from "./fake-core.ts";
import type { PluginSupervisor } from "./supervisor.ts";

export interface KernelEnv {
  LOADER: WorkerLoader;
  PLUGINS: DurableObjectNamespace<PluginSupervisor>;
  APPROVAL_QUEUE: DurableObjectNamespace<ApprovalQueue>;
  // Workflows (workflows.ts): one per approval ticket, plugin workflow
  // runs, event delivery.
  TICKETS: Workflow<TicketParams>;
  PLUGIN_WORKFLOWS: Workflow<PluginRunParams>;
  EVENT_DELIVERY: Workflow<EventParams>;
  // D1: identity, vault, business graph, plugin registry (schema.ts).
  DB: D1Database;
  // Worker secrets (wrangler.jsonc secrets.required; no value is committed).
  // VAULT_KEY: base64 of 32 random bytes, the AES-256-GCM key of the vault.
  // SETUP_TOKEN: one-time token that lets the first Owner sign up.
  VAULT_KEY?: string;
  SETUP_TOKEN?: string;
  // The business's public origin, such as https://example.com (docs/public.md
  // section 10). Written into the deploy config from deploy.local.json, never
  // committed. Unset: pages cannot be checked or published (pages.ts).
  PUBLIC_ORIGIN?: string;
  // Test fake for the core CRM, events, workflows and notify delivery. See
  // fake-core.ts. Replaced by the real modules in later issues.
  FAKE_CORE: DurableObjectNamespace<FakeCore>;
  // Test-only: turns on FakeCore (with SPIKE_ROUTES). See fake-core.ts.
  FAKE_CORE_ON?: string;
  // Test-only switch, passed by scripts/harness.ts. Absent in wrangler.jsonc.
  // Turns on the /spike and /test routes and TEST_HTTP_ORIGINS.
  SPIKE_ROUTES?: string;
  // Test-only: JSON map of hostname to a local origin ("http://127.0.0.1:N").
  // The HTTP gateway applies it after the allowlist check, and only when
  // SPIKE_ROUTES is "1". See gateway.ts.
  TEST_HTTP_ORIGINS?: string;
  // Test-only: lowers the per-plugin event rate limit (events.ts), only when
  // SPIKE_ROUTES is "1".
  TEST_EMIT_LIMIT?: string;
  // Test-only: divides every plugin workflow `sleep` by this number, only
  // when SPIKE_ROUTES is "1" (time.ts testSleepMs). "86400" makes a day one
  // second. Never in wrangler.jsonc.
  TEST_TIME_SCALE?: string;
  // Test-only: the plugin call time limit in milliseconds (stubs.ts
  // callLimitMs), only when SPIKE_ROUTES is "1". Never in wrangler.jsonc.
  TEST_CALL_LIMIT_MS?: string;
  // Lowers the gateway fetch timeout (never raises it); see gateway.ts.
  TEST_GATEWAY_TIMEOUT_MS?: string;
  // Test-only: a JSON map that lowers the public form limits (forms.ts
  // formLimits), only when SPIKE_ROUTES is "1". Never in wrangler.jsonc.
  TEST_FORM_LIMITS?: string;
  // The public form endpoint's front gate (issue #78, docs/public.md section
  // 7): Workers Rate Limiting bindings, approximate and per Cloudflare
  // location. FORM_CLIENT_GATE: 10 posts a minute per client key (and per
  // form for posts without a client IP); FORM_GATE: 60 a minute per form.
  FORM_CLIENT_GATE?: RateLimit;
  FORM_GATE?: RateLimit;
}

export const testMode = (env: { SPIKE_ROUTES?: string }) => env.SPIKE_ROUTES === "1";

// Workers RPC maps `unknown` in return types to `never`, so kernel code calls
// its own Durable Objects through this plain view of their methods.
export type Remote<T> = { [K in keyof T]: T[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never };

export const plugins = (env: KernelEnv, name: string) => env.PLUGINS.getByName(name) as unknown as Remote<PluginSupervisor>;

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

// Expected refusals are returned, not thrown, so their HTTP status survives
// the RPC hop from a Durable Object.
export type Refusal = { ok: false; status: 400 | 404 | 409 | 422; error: string; errors?: unknown[] };
