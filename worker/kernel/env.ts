// Bindings the kernel's loader, stubs and approval queue use.
import type { ApprovalQueue, TicketParams } from "./approvals.ts";
import type { EventParams } from "./events.ts";
import type { PluginWorkflowParams } from "./workflows.ts";
import type { FakeCore } from "./fake-core.ts";
import type { PluginSupervisor } from "./supervisor.ts";

export interface KernelEnv {
  LOADER: WorkerLoader;
  PLUGINS: DurableObjectNamespace<PluginSupervisor>;
  APPROVAL_QUEUE: DurableObjectNamespace<ApprovalQueue>;
  // Workflows (workflows.ts): one per approval ticket, plugin workflow
  // runs, event delivery.
  TICKETS: Workflow<TicketParams>;
  PLUGIN_WORKFLOWS: Workflow<PluginWorkflowParams>;
  EVENT_DELIVERY: Workflow<EventParams>;
  // D1: identity, vault, business graph, plugin registry (schema.ts).
  DB: D1Database;
  // R2: the workspace's files, one object per file (media.ts, issue #262).
  // Absent: nothing can be uploaded, imported or served (fails closed).
  FILES?: R2Bucket;
  // Issue #351: the built-in backup destination, an R2 bucket the Owner
  // binds in the deploy config (docs/deploy.md). Absent: only a plugin with
  // backup.destination can hold backups.
  BACKUP_BUCKET?: R2Bucket;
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
  // Test-only: lowers the most approvals one page lists (approvals.ts
  // listLimit), only when SPIKE_ROUTES is "1", so a test reaches the
  // largest page with a few tickets.
  TEST_APPROVALS_LIST_LIMIT?: string;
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
  // Test-only: a JSON map that lowers the inbound endpoint's limits and its
  // call timeout ("timeoutMs") (inbound.ts inboundLimits), only when
  // SPIKE_ROUTES is "1". Never in wrangler.jsonc.
  TEST_INBOUND_LIMITS?: string;
  // Test-only: the size a backup part is filled to (backups.ts partTarget),
  // lower than PART_TARGET, only when SPIKE_ROUTES is "1", so a test gets
  // many parts from a small workspace.
  TEST_BACKUP_PART_BYTES?: string;
  // The public form endpoint's front gate (issue #78, docs/public.md section
  // 7): Workers Rate Limiting bindings, approximate and per Cloudflare
  // location. FORM_CLIENT_GATE: 10 posts a minute per client key (and per
  // form for posts without a client IP); FORM_GATE: 60 a minute per form.
  FORM_CLIENT_GATE?: RateLimit;
  FORM_GATE?: RateLimit;
  // Issue #341: the front gate of calls from outside (inbound.ts): 120 a
  // minute per plugin and client, before any key check or D1 read.
  INBOUND_GATE?: RateLimit;
  // Issue #156: Cloudflare Email Service, the send_email binding (unrestricted:
  // any recipient once a sending domain is onboarded). Absent: no email
  // channel (outbound.ts). The sender is an Owner setting (email-channel.ts).
  EMAIL?: SendEmail;
}

export const testMode = (env: { SPIKE_ROUTES?: string }) => env.SPIKE_ROUTES === "1";

// Issue #131 (docs/embed.md section 4.3): embedded in a business's own Worker,
// every binding, var and secret the kernel reads is named with this prefix in
// the site's env (OS_DB, OS_VAULT_KEY, ...), because the site may already have
// a DB or a SETUP_TOKEN of its own.
export const EMBED_PREFIX = "OS_";

// The one list of what the kernel reads from env outside tests, and so what
// embedded mode maps. scripts/embed.unit.test.ts compares it with
// wrangler.jsonc (bindings and secrets) plus PUBLIC_ORIGIN, which a deploy
// writes from deploy.local.json.
export const KERNEL_ENV_NAMES = [
  "LOADER",
  "PLUGINS",
  "APPROVAL_QUEUE",
  "TICKETS",
  "PLUGIN_WORKFLOWS",
  "EVENT_DELIVERY",
  "DB",
  "FILES",
  "BACKUP_BUCKET",
  "VAULT_KEY",
  "SETUP_TOKEN",
  "PUBLIC_ORIGIN",
  "FORM_CLIENT_GATE",
  "FORM_GATE",
  "INBOUND_GATE",
  "EMAIL",
] as const satisfies readonly (keyof KernelEnv)[];

// Test-only names. Never mapped, so embedded mode can never turn on the test
// routes, FakeCore or a test limit, whatever the site's env holds.
export const TEST_ENV_NAMES = [
  "FAKE_CORE",
  "FAKE_CORE_ON",
  "SPIKE_ROUTES",
  "TEST_HTTP_ORIGINS",
  "TEST_EMIT_LIMIT",
  "TEST_TIME_SCALE",
  "TEST_APPROVALS_LIST_LIMIT",
  "TEST_CALL_LIMIT_MS",
  "TEST_GATEWAY_TIMEOUT_MS",
  "TEST_FORM_LIMITS",
  "TEST_INBOUND_LIMITS",
  "TEST_BACKUP_PART_BYTES",
] as const satisfies readonly (keyof KernelEnv)[];

// Every KernelEnv name is in exactly one of the two lists (tsc fails here
// otherwise), so a new binding has to be classified.
type Listed = (typeof KERNEL_ENV_NAMES)[number] | (typeof TEST_ENV_NAMES)[number];
const everyNameListed: [Exclude<keyof KernelEnv, Listed>] extends [never] ? true : never = true;
void everyNameListed;

const mappedEnvs = new WeakMap<object, KernelEnv>();

// The env kernel code sees in embedded mode, made from the site's env: each
// name in KERNEL_ENV_NAMES from its OS_ name, and nothing else. A site's own
// DB, SETUP_TOKEN or PUBLIC_ORIGIN is never read under the kernel's name, and
// a missing OS_ name stays missing (the kernel fails closed: no setup without
// OS_SETUP_TOKEN, no vault without OS_VAULT_KEY). Used by the embedded
// dispatcher (worker/embed.ts) and the embedded classes
// (worker/embed-classes.ts); the standalone Worker never calls it.
export function embeddedKernelEnv(env: object): KernelEnv {
  const known = mappedEnvs.get(env);
  if (known) return known;
  const from = env as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const name of KERNEL_ENV_NAMES) {
    const value = from[EMBED_PREFIX + name];
    if (value !== undefined) out[name] = value;
  }
  const mapped = Object.freeze(out) as unknown as KernelEnv;
  mappedEnvs.set(env, mapped);
  return mapped;
}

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
export type Refusal = { ok: false; status: 400 | 403 | 404 | 409 | 422; error: string; errors?: unknown[] };

// The business site's own origin (PUBLIC_ORIGIN), https only (http for
// localhost); null when unset or not usable.
export function publicOrigin(env: Pick<KernelEnv, "PUBLIC_ORIGIN">): string | null {
  const raw = env.PUBLIC_ORIGIN?.trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    const local = u.hostname === "localhost" || u.hostname.endsWith(".localhost");
    return u.protocol === "https:" || (u.protocol === "http:" && local) ? u.origin : null;
  } catch {
    return null;
  }
}
