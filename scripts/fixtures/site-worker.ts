// A stand-in for a business site that has its own Worker (issue #374,
// scripts/hooks-entrypoint.test.ts; see site-worker.jsonc). Its one binding,
// HOOKS, reaches the kernel's Hooks entrypoint through a service binding;
// the test sets the service name to the kernel it started. The test posts
//   { plugin, path, body?, options?, visitor? }
// and this Worker makes the call the way a site's own code does, with the
// visitor's request (cf-connecting-ip set to `visitor`) as options.request,
// and answers with what came back. POST /fetch tries the binding's fetch
// instead, which Hooks does not have.
type CallInboundAnswer = { status: number; body: unknown; headers: Record<string, string> };
interface Env {
  HOOKS: Fetcher & { call(plugin: string, path: string, body?: unknown, options?: { method?: "GET" | "POST"; idempotencyKey?: string; request?: Request }): Promise<CallInboundAnswer> };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname === "/fetch") {
      try {
        const r = await env.HOOKS.fetch("https://example.com/_os/h/x/y");
        return Response.json({ status: r.status });
      } catch (err) {
        return Response.json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
    const { plugin, path, body, options = {}, visitor } = (await request.json()) as { plugin: string; path: string; body?: unknown; options?: { method?: "GET" | "POST"; idempotencyKey?: string }; visitor?: string };
    const visitorRequest = visitor === undefined ? undefined : new Request("https://www.example.com/contact", { method: "POST", headers: { "cf-connecting-ip": visitor } });
    try {
      return Response.json(await env.HOOKS.call(plugin, path, body, { ...options, ...(visitorRequest ? { request: visitorRequest } : {}) }));
    } catch (err) {
      return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
