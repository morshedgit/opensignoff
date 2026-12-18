// opensignoff inside a business's own Worker (embedded mode, issue #130,
// docs/embed.md sections 4.4 and 5). The site's Worker entry does:
//
//   import { cf, finalize } from "@astrojs/cloudflare/fetch";
//   import { FetchState, astro } from "astro/fetch";
//   import { opensignoff } from "opensignoff/worker";
//   export * from "opensignoff/worker/classes";   // worker/embed-classes.ts
//   import local from "virtual:opensignoff/local";  // null in every build
//
//   async function site(request, env, ctx) {
//     const state = new FetchState(request);
//     return (await cf(state, env, ctx)) ?? finalize(state, await astro(state));
//   }
//   const os = opensignoff({ site, local });
//   export default { fetch: os.fetch, scheduled: os.scheduled };
//
// The site is served through the adapter's cf() helper, not handle(): with
// run_worker_first, handle() serves no public/ files under astro dev (spike
// E2, docs/embed.md section 4.4).
//
// The routing is in kernel/host-dispatch.ts; this file hands it the real
// kernel: the kernel API (kernel/api.ts), the MCP server (kernel/mcp.ts), the
// public router (kernel/public-site.ts) and the cron work (kernel/cron.ts).
// None of the standalone Worker's test or spike routes is reachable here.
//
// The standalone Worker (worker/index.ts) does not use this file.
import { Hono } from "hono";
import type { JsonValue } from "../contract/v0/types.ts";
import kernelApi from "./kernel/api.ts";
import { runKernelCron } from "./kernel/cron.ts";
import { embeddedKernelEnv, type KernelEnv } from "./kernel/env.ts";
import { createDispatcher, withLocalOrigin, type EmbedVars, type Handler, type LocalHosts, type ScheduledHandler } from "./kernel/host-dispatch.ts";
import { callInbound as kernelCallInbound, inboundFormToken as kernelInboundFormToken, type CallInboundAnswer, type CallInboundOptions } from "./kernel/inbound.ts";
import { serveMcp } from "./kernel/mcp.ts";
import { servePublic } from "./kernel/public-site.ts";

export { KERNEL_CRON, SHELL_HEADERS } from "./kernel/host-dispatch.ts";
export type { CallInboundAnswer, CallInboundOptions } from "./kernel/inbound.ts";

// The env kernel code sees, made from the site's env (issue #131): OS_DB as
// DB and so on, and nothing else (env.ts embeddedKernelEnv). The embedded
// classes (worker/embed-classes.ts) map the env the runtime hands them the
// same way.
export function kernelEnv<E extends object>(env: E): KernelEnv {
  return embeddedKernelEnv(env);
}

// The kernel API with its paths under /api, as the standalone Worker mounts it.
const apiApp = new Hono<{ Bindings: KernelEnv }>().route("/api", kernelApi);

export type OpensignoffOptions<E> = {
  // The site's own handler (section 4.4: the adapter's cf() helper).
  site: Handler<E>;
  // The local hosts under astro dev, null in every build (docs/embed.md
  // section 4.5). When given, they replace OS_APP_HOST and OS_PUBLIC_ORIGIN
  // for the dispatcher, with the same checks, and the kernel API, MCP server
  // and public router see the local origin as PUBLIC_ORIGIN.
  local?: LocalHosts | null;
  // The site's own scheduled handler, if it has one. It runs on every cron;
  // the kernel's work runs only on the kernel's own expression.
  scheduled?: ScheduledHandler<E>;
};

export function opensignoff<E extends EmbedVars>(options: OpensignoffOptions<E>): {
  fetch(request: Request, env: E, ctx: ExecutionContext): Promise<Response>;
  scheduled(controller: ScheduledController, env: E, ctx: ExecutionContext): Promise<void>;
} {
  const local = options.local ?? null;
  const d = createDispatcher<E, KernelEnv>({
    site: options.site,
    scheduled: options.scheduled,
    local,
    kernelEnv: withLocalOrigin(kernelEnv, local),
    kernel: {
      api: (request, env, ctx) => apiApp.fetch(request, env, ctx),
      mcp: (request, env) => serveMcp(env, request),
      public: servePublic,
      cron: runKernelCron,
    },
  });
  return { fetch: d.fetch, scheduled: d.scheduled };
}

// Issue #361: the site's own server code calls a plugin's inbound action
// in-process, without a key, and gets the answer a key call gets (for Site
// hooks, the receipt):
//
//   import { env } from "cloudflare:workers";
//   import { callInbound } from "opensignoff/worker";
//   const r = await callInbound(env, "site-hooks", "/contact-form", { email: "person@example.com" });
//
// Trust comes only from holding this deploy's env: no header or request can
// reach this path (kernel/inbound.ts). Every other check still runs.
export function callInbound<E extends object>(env: E, plugin: string, path: string, body?: JsonValue, options?: CallInboundOptions): Promise<CallInboundAnswer> {
  return kernelCallInbound(kernelEnv(env), plugin, path, body, options);
}

// Issue #368: a token for a form on the site's own server-rendered page that
// a visitor's browser sends to a plugin without a key. The page puts it in
// the hidden field _os_t, with an empty honeypot field _os_hp:
//
//   import { env } from "cloudflare:workers";
//   import { inboundFormToken } from "opensignoff/worker";
//   const token = await inboundFormToken(env, "site-hooks", "/contact-form");
//
// Each token is for that plugin and path, works once, from 3 seconds to 2
// hours after it was made.
export function inboundFormToken<E extends object>(env: E, plugin: string, path: string): Promise<string> {
  return kernelInboundFormToken(kernelEnv(env), plugin, path);
}
