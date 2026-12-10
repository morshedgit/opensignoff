// opensignoff inside a business's own Worker (embedded mode, issue #130,
// docs/embed.md sections 4.4 and 5). The site's Worker entry does:
//
//   import { handle } from "@astrojs/cloudflare/handler";
//   import { opensignoff } from "opensignoff/worker";
//   const os = opensignoff({ site: handle });
//   export default { fetch: os.fetch, scheduled: os.scheduled };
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
import type { KernelEnv } from "./kernel/env.ts";
import { createDispatcher, type EmbedVars, type Handler, type ScheduledHandler } from "./kernel/host-dispatch.ts";
import { serveMcp } from "./kernel/mcp.ts";
import { servePublic } from "./kernel/public-site.ts";

export { KERNEL_CRON, SHELL_HEADERS } from "./kernel/host-dispatch.ts";

// The env kernel code sees, made from the site's env. The one seam for issue
// #131 (E4), which maps OS_DB to DB and so on here. Until then the site's env
// goes through unchanged, so a test sets the kernel's own names.
export function kernelEnv<E>(env: E): KernelEnv {
  return env as unknown as KernelEnv;
}

// The kernel API with its paths under /api, as the standalone Worker mounts it.
const apiApp = new Hono<{ Bindings: KernelEnv }>().route("/api", kernelApi);

export type OpensignoffOptions<E> = {
  // The site's own handler, for example Astro's handle(request, env, ctx).
  site: Handler<E>;
  // The site's own scheduled handler, if it has one. It runs on every cron;
  // the kernel's work runs only on the kernel's own expression.
  scheduled?: ScheduledHandler<E>;
};

export function opensignoff<E extends EmbedVars>(options: OpensignoffOptions<E>): {
  fetch(request: Request, env: E, ctx: ExecutionContext): Promise<Response>;
  scheduled(controller: ScheduledController, env: E, ctx: ExecutionContext): Promise<void>;
} {
  const d = createDispatcher<E, KernelEnv>({
    site: options.site,
    scheduled: options.scheduled,
    kernelEnv,
    kernel: {
      api: (request, env, ctx) => apiApp.fetch(request, env, ctx),
      mcp: (request, env) => serveMcp(env, request),
      public: servePublic,
      cron: runKernelCron,
    },
  });
  return { fetch: d.fetch, scheduled: d.scheduled };
}
