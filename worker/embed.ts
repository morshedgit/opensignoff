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
import kernelApi from "./kernel/api.ts";
import { runKernelCron } from "./kernel/cron.ts";
import { embeddedKernelEnv, type KernelEnv } from "./kernel/env.ts";
import { createDispatcher, originHost, type EmbedVars, type Handler, type LocalHosts, type ScheduledHandler } from "./kernel/host-dispatch.ts";
import { serveMcp } from "./kernel/mcp.ts";
import { servePublic } from "./kernel/public-site.ts";

export { KERNEL_CRON, SHELL_HEADERS } from "./kernel/host-dispatch.ts";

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
  // The local public origin reaches the kernel only when it passes the same
  // check as the hosts; otherwise the kernel has no public origin (fail closed).
  const localOrigin = local && originHost(local.publicOrigin) ? new URL(local.publicOrigin.trim()).origin : undefined;
  const d = createDispatcher<E, KernelEnv>({
    site: options.site,
    scheduled: options.scheduled,
    local,
    kernelEnv: local ? (env) => ({ ...kernelEnv(env), PUBLIC_ORIGIN: localOrigin }) : kernelEnv,
    kernel: {
      api: (request, env, ctx) => apiApp.fetch(request, env, ctx),
      mcp: (request, env) => serveMcp(env, request),
      public: servePublic,
      cron: runKernelCron,
    },
  });
  return { fetch: d.fetch, scheduled: d.scheduled };
}
