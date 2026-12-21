// Bindings the kernel's loader, stubs and approval queue use.
import type { ApprovalQueue, TicketParams } from "./approvals.ts";
import type { EventParams } from "./events.ts";
import type { PluginWorkflowParams } from "./workflows.ts";
import type { FakeCore } from "./fake-core.ts";
import type { PluginSupervisor } from "./supervisor.ts";
import type { RestoreStaging } from "./restore-staging.ts";

export interface KernelEnv {
  LOADER: WorkerLoader;
  PLUGINS: DurableObjectNamespace<PluginSupervisor>;
  APPROVAL_QUEUE: DurableObjectNamespace<ApprovalQueue>;
  // Issue #403: where a restore brings an older backup's rows forward.
  RESTORE_STAGING: DurableObjectNamespace<RestoreStaging>;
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
  // Issue #406: the OAuth authorization server's state for MCP clients
  // that sign in with OAuth (mcp-oauth.ts): registered clients, codes,
  // grants and tokens, kept by @cloudflare/workers-oauth-provider. The
  // committed config always binds it; absent means a bad deploy: the OAuth
  // routes answer 503 and log it, and /mcp takes MCP tokens only.
  OAUTH_KV?: KVNamespace;
  // Worker secrets (wrangler.jsonc secrets.required; no value is committed).
  // VAULT_KEY: base64 of 32 random bytes, the AES-256-GCM key of the vault.
  // SETUP_TOKEN: one-time token that lets the first Owner sign up.
  VAULT_KEY?: string;
  SETUP_TOKEN?: string;
  // The two hosts (issue #374, the host map in host-dispatch.ts). APP_HOST:
  // the app host, a bare host name such as crm.example.com (the shell,
  // sign-in, the API, MCP). PUBLIC_ORIGIN: the public host's origin, such as
  // https://go.example.com (pages, forms, hooks, files, email links). Both
  // are written into the deploy config from deploy.local.json, never
  // committed. Unset PUBLIC_ORIGIN: no public route answers and no public
  // link is made (publicUrl). Unset APP_HOST: no app route answers (fails
  // closed).
  APP_HOST?: string;
  PUBLIC_ORIGIN?: string;
  // Issue #374: the business's main website, which
  // opensignoff does not serve, as a comma-separated list of https origins
  // (https://example.com,https://www.example.com). They may frame the public
  // host's pages (a form embedded on the main site). Written by the deploy
  // from deploy.local.json siteOrigins (detected from the public host when
  // absent).
  SITE_ORIGINS?: string;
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
  // Test-only: how long a Workflow step waits for a restore before looking
  // again (restore-guard.ts guardSteps), only when SPIKE_ROUTES is "1".
  // Never in wrangler.jsonc.
  TEST_RESTORE_WAIT_MS?: string;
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
  // Issue #406: the front gate of OAuth registration and authorize
  // (mcp-oauth.ts), per client address and route: 30 a minute, a
  // registration counting 3 (so 10).
  OAUTH_GATE?: RateLimit;
  // Issue #156: Cloudflare Email Service, the send_email binding (unrestricted:
  // any recipient once a sending domain is onboarded). Absent: no email
  // channel (outbound.ts). The sender is an Owner setting (email-channel.ts).
  EMAIL?: SendEmail;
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
export type Refusal = { ok: false; status: 400 | 403 | 404 | 409 | 422; error: string; errors?: unknown[] };

// ---------------------------------------------------------------------------
// Hosts and links (issue #374). One parser for every host the kernel reads
// (APP_HOST, PUBLIC_ORIGIN, SITE_ORIGINS) and for
// deploy.local.json (scripts/predeploy-check.ts imports it), so the same
// value is never accepted in one place and refused in another.
// ---------------------------------------------------------------------------

const HOSTNAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

// A bare hostname (no scheme, port, path, wildcard or trailing dot),
// lowercased, or null.
export function bareHost(raw: string | undefined): string | null {
  const h = raw?.trim().toLowerCase();
  return h && h.length <= 253 && HOSTNAME.test(h) ? h : null;
}

export const isLocalHost = (host: string) => host === "localhost" || host.endsWith(".localhost");

// The host of a public origin: https: with no path, query or credentials;
// http: only for localhost (local development). Otherwise null.
export function originHost(raw: string | undefined): string | null {
  const s = raw?.trim();
  if (!s) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.username || u.password || u.search || u.hash || u.pathname !== "/") return null;
  const host = bareHost(u.hostname);
  if (!host) return null;
  return u.protocol === "https:" || (u.protocol === "http:" && isLocalHost(host)) ? host : null;
}

// The public host's origin (PUBLIC_ORIGIN), exactly as strict as the host
// map's reading of it (originHost); null when unset or not usable.
export function publicOrigin(env: Pick<KernelEnv, "PUBLIC_ORIGIN">): string | null {
  const raw = env.PUBLIC_ORIGIN;
  return originHost(raw) ? new URL(raw!.trim()).origin : null;
}

// A path a link may carry: starts with one "/" (never "//", which a browser
// reads as another host).
const linkPath = (path: unknown): path is string => typeof path === "string" && path.startsWith("/") && !path.startsWith("//");

// Every link the kernel and plugins make to a public route (a page, a form,
// a hook, a file, an unsubscribe, a share link, a tracked link, the open
// image) is made here, on the public host. Null when there is no usable
// public origin or the path is not a path: no link is made (fails closed).
// Plugins get the same through ctx.publicUrl (wrapper.ts).
export function publicUrl(env: Pick<KernelEnv, "PUBLIC_ORIGIN">, path: string): string | null {
  const origin = publicOrigin(env);
  return origin && linkPath(path) ? `${origin}${path}` : null;
}

// The app host's origin (APP_HOST), for a link into the app (the inbox in an
// MCP answer, a sign-in callback): https, or http for a localhost name.
// APP_HOST has no port, so when `from` (the request being answered) is on
// the app host, its own origin is used, port included: that is the local
// dev server and the tests. Null when APP_HOST is unset or not a bare host.
export function appOrigin(env: Pick<KernelEnv, "APP_HOST">, from?: Request | URL | string): string | null {
  const h = bareHost(env.APP_HOST);
  if (!h) return null;
  if (from !== undefined) {
    const u = new URL(typeof from === "string" ? from : from instanceof URL ? from.href : from.url);
    if (u.hostname === h) return u.origin;
  }
  const local = isLocalHost(h) || h === "127.0.0.1";
  return `${local ? "http" : "https"}://${h}`;
}

export function appUrl(env: Pick<KernelEnv, "APP_HOST">, path: string, from?: Request | URL | string): string | null {
  const origin = appOrigin(env, from);
  return origin && linkPath(path) ? `${origin}${path}` : null;
}

// One main-site origin (SITE_ORIGINS, deploy.local.json siteOrigins):
// https:// and a bare host, nothing else (no port, path, wildcard or ";").
// The origin, or null.
export function siteOrigin(raw: string): string | null {
  const m = /^https:\/\/([^/]+)$/.exec(raw.trim());
  const host = m ? bareHost(m[1]) : null;
  return host && host === m![1] ? `https://${host}` : null;
}

// The main website's origins (SITE_ORIGINS), which may frame the public
// host's pages; anything else in the list is dropped.
export function siteOrigins(env: Pick<KernelEnv, "SITE_ORIGINS">): string[] {
  const out: string[] = [];
  for (const raw of (env.SITE_ORIGINS ?? "").split(",")) {
    const o = siteOrigin(raw);
    if (o && !out.includes(o)) out.push(o);
  }
  return out;
}
