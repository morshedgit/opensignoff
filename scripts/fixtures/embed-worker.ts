// A test-only stand-in for a business's own Worker with opensignoff embedded
// (issue #131, scripts/embed-env.test.ts; config embed-worker.jsonc). Its
// entry is what docs/embed.md section 4.4 writes, with a stand-in site:
//
//   - the kernel's classes come from worker/embed-classes.ts, exactly as a
//     site re-exports them;
//   - the test sends the URL it means in the x-test-url header (the local
//     server only answers on 127.0.0.1), and this entry rebuilds the request
//     with that URL before the dispatcher sees it;
//   - the site answers "site page", with a few test paths on its own host
//     (site.example.net) that read the databases, as any site code could
//     (docs/embed.md section 5.3, R1). Never deployed.
import { opensignoff } from "../../worker/embed.ts";

export * from "../../worker/embed-classes.ts";

type Env = { DB: D1Database; OS_DB: D1Database; OS_APP_HOST?: string; OS_PUBLIC_ORIGIN?: string };

// Every table and its row count, so a test can show what was written.
async function snapshot(db: D1Database): Promise<Record<string, number>> {
  const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").all<{ name: string }>()).results;
  const out: Record<string, number> = {};
  for (const { name } of tables) out[name] = (await db.prepare(`SELECT count(*) AS n FROM "${name.replace(/"/g, '""')}"`).first<{ n: number }>())?.n ?? 0;
  return out;
}

const os = opensignoff<Env>({
  async site(request, env) {
    const url = new URL(request.url);
    if (url.hostname === "site.example.net") {
      if (url.pathname === "/tables") return Response.json({ kernel: await snapshot(env.OS_DB), site: await snapshot(env.DB) });
      // What a newer opensignoff would leave behind after a rollback of the
      // Worker: a recorded migration this kernel does not know.
      if (url.pathname === "/record-future-migration" && request.method === "POST") {
        await env.OS_DB.batch([
          env.OS_DB.prepare("CREATE TABLE IF NOT EXISTS _kernel_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)"),
          env.OS_DB.prepare("INSERT INTO _kernel_migrations (name, applied_at) VALUES ('9999_from_a_newer_version', ?)").bind(new Date().toISOString()),
        ]);
        return Response.json({ ok: true });
      }
    }
    return new Response("site page", { status: url.pathname.startsWith("/missing") ? 404 : 200 });
  },
});

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const target = request.headers.get("x-test-url");
    if (!target) return new Response("x-test-url is required", { status: 400 });
    const headers = new Headers(request.headers);
    headers.delete("x-test-url");
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : request.body;
    return os.fetch(new Request(target, { method: request.method, headers, body }), env, ctx);
  },
  scheduled: os.scheduled,
} satisfies ExportedHandler<Env>;
