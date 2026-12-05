// Spike kernel Worker for issue #1. It proves the platform pieces v0.1 needs:
// Worker Loader sandboxing, one RPC stub per plugin, Durable Object Facets,
// Workflows waitForEvent, and runtime TypeScript compilation.
// Routes live under /spike and exist only to let `npm test` drive the
// runtime over HTTP. They are not the kernel API.
import { DurableObject, WorkerEntrypoint, WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep, WorkflowTimeoutDuration } from "cloudflare:workers";
import { compilePlugin } from "./kernel/compile.ts";
import { Hono } from "hono";
import type { KernelEnv } from "./kernel/env.ts";
import testRoutes from "./kernel/test-routes.ts";
import kernelApi from "./kernel/api.ts";
import { serveMcp } from "./kernel/mcp.ts";
import { servePublic } from "./kernel/public-site.ts";

// Kernel classes for issue #3. They must be exported from the main module so
// that bindings and `ctx.exports` can reach them.
export { PluginSupervisor } from "./kernel/supervisor.ts";
export { ApprovalQueue } from "./kernel/approvals.ts";
export { FakeCore } from "./kernel/fake-core.ts";
export { EventWorkflow, PluginWorkflow, TicketWorkflow } from "./kernel/workflows.ts";
import { runCrons } from "./kernel/workflows.ts";
import { prunePluginLog } from "./kernel/events.ts";
import { purgeExpired } from "./kernel/identity.ts";
import { purgeFormCounters } from "./kernel/forms.ts";
export { ApprovalsStub, CrmStub, EventsStub, HttpStub, NotifyStub, PagesStub, WorkflowsStub } from "./kernel/stubs.ts";
// Issue #7: the stubs a plugin preview gets instead (kernel/preview.ts).
export { PreviewApprovalsStub, PreviewCrmStub, PreviewEventsStub, PreviewHttpStub, PreviewNotifyStub, PreviewPagesStub, PreviewWorkflowsStub } from "./kernel/preview.ts";

export interface Env extends KernelEnv {
  PLUGIN_HOST: DurableObjectNamespace<PluginHost>;
  APPROVAL: Workflow<ApprovalParams>;
}

type CoreProps = { plugin: string };

// `ctx.exports` loopback stubs. Typed by hand because `wrangler types` is not
// part of this spike.
type Loopbacks = {
  CoreApi(opts: { props: CoreProps }): Fetcher;
  DenyAllGateway(opts: { props: Record<string, never> }): Fetcher;
};
const loopbacks = (exportsObj: unknown) => exportsObj as Loopbacks;

const COMPAT_DATE = "2026-11-25";

// 5. Compile TypeScript plugin source inside the Worker: see kernel/compile.ts.

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------
// 2. The single capability a plugin receives. Runs in the kernel; the plugin
//    only holds a stub. `props` are set by the kernel and never seen by the
//    plugin.
// ---------------------------------------------------------------------------
export class CoreApi extends WorkerEntrypoint<Env, CoreProps> {
  async whoami(): Promise<{ plugin: string }> {
    return { plugin: this.ctx.props.plugin };
  }

  async echo(text: string): Promise<string> {
    return `core heard ${this.ctx.props.plugin}: ${text}`;
  }
}

// Positive control for point 1: a globalOutbound that answers every request
// itself. It shows plugin fetch() is routed by the loader config, so the
// `null` case failing is the config doing its job, not a broken network.
export class DenyAllGateway extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    return new Response(`gateway refused ${new URL(request.url).hostname}`, { status: 451 });
  }
}

// ---------------------------------------------------------------------------
// Issue #77: the public site. The business site's Worker binds to this named
// entrypoint ({ "service": "<this Worker>", "entrypoint": "PublicSite" }) and
// forwards published page paths and /_os/* to it (docs/public.md section 3).
// It serves only the public router (kernel/public-site.ts): no /api, no /mcp,
// no shell, no test routes. It has no method but fetch, so the binding offers
// nothing else over RPC.
// ---------------------------------------------------------------------------
export class PublicSite extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    return servePublic(request, this.env, this.ctx);
  }
}

// ---------------------------------------------------------------------------
// 3. Supervisor Durable Object. Holds plugin source and its own secrets in its
//    SQLite database and runs the plugin's DO class as a facet.
// ---------------------------------------------------------------------------
const FACET = "app";

export class PluginHost extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS supervisor_secrets (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS plugin_code (id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL, source TEXT NOT NULL, hash TEXT NOT NULL);
    `);
  }

  async install(name: string, source: string): Promise<{ hash: string }> {
    const hash = await sha256(source);
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO supervisor_secrets (k, v) VALUES ('vault-key', 'do-not-leak')");
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO plugin_code (id, name, source, hash) VALUES (1, ?, ?, ?)", name, source, hash);
    // New code: stop any running facet so the next get() loads the new class.
    this.ctx.facets.abort(FACET, new Error("plugin code replaced"));
    return { hash };
  }

  supervisorTables(): string[] {
    return this.ctx.storage.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .toArray()
      .map((r) => r.name);
  }

  #facet() {
    return this.ctx.facets.get(FACET, async () => {
      const row = this.ctx.storage.sql.exec<{ name: string; source: string; hash: string }>("SELECT name, source, hash FROM plugin_code WHERE id = 1").toArray()[0];
      if (!row) throw new Error("no plugin installed");
      const exportsObj = loopbacks(this.ctx.exports);
      const worker = this.env.LOADER.get(`facet:${row.hash}`, async () => ({
        compatibilityDate: COMPAT_DATE,
        ...(await compilePlugin(row.source)),
        env: { CORE: exportsObj.CoreApi({ props: { plugin: row.name } }) },
        globalOutbound: null,
      }));
      return { class: worker.getDurableObjectClass("App") };
    });
  }

  async callFacet(method: string, args: unknown[]): Promise<unknown> {
    const facet = this.#facet() as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const fn = facet[method];
    return fn(...args);
  }

  deleteFacet(): void {
    this.ctx.facets.delete(FACET);
  }
}

// ---------------------------------------------------------------------------
// 4. Approval workflow: pauses on waitForEvent until a sign-off arrives or the
//    timeout fires.
// ---------------------------------------------------------------------------
export type ApprovalParams = { timeout: string };
export type ApprovalOutput = { outcome: "decided"; decision: string } | { outcome: "timed-out"; error: string };

// Local runtime (wrangler 4.170.0) throws an error named "Error" whose message
// is "WorkflowTimeoutError: Execution timed out after <n>ms". Accept that or a
// proper WorkflowTimeoutError name, and nothing else.
function isWaitTimeout(err: unknown): boolean {
  // Duck-typed: the error comes from the Workflows engine, so do not rely on
  // its prototype.
  const e = err as { name?: unknown; message?: unknown } | null;
  if (typeof e?.message !== "string") return false;
  return e.name === "WorkflowTimeoutError" || /^WorkflowTimeoutError: Execution timed out after \d+ms$/.test(e.message);
}

export class ApprovalWorkflow extends WorkflowEntrypoint<Env, ApprovalParams> {
  async run(event: WorkflowEvent<ApprovalParams>, step: WorkflowStep): Promise<ApprovalOutput> {
    await step.do("request sign-off", async () => ({ requestedAt: Date.now() }));
    // Only the wait is guarded: a timeout is an expected outcome, any other
    // failure should fail the instance.
    let signOff: { payload: { decision: string } };
    try {
      signOff = await step.waitForEvent<{ decision: string }>("wait for sign-off", {
        type: "sign-off",
        timeout: event.payload.timeout as WorkflowTimeoutDuration,
      });
    } catch (err) {
      if (!isWaitTimeout(err)) throw err;
      return { outcome: "timed-out", error: String((err as { message: string }).message) };
    }
    const decision = await step.do("record decision", async () => signOff.payload.decision);
    return { outcome: "decided", decision };
  }
}

// ---------------------------------------------------------------------------
// HTTP surface for the tests.
// ---------------------------------------------------------------------------
const app = new Hono<{ Bindings: Env }>();

app.get("/", (c) => c.text("opensignoff spike"));

// The spike routes compile and run caller-supplied code. Mount them only when
// the test harness asks for them.
const testGate = async (c: { env: Env; notFound(): Response | Promise<Response> }, next: () => Promise<void>) => {
  if (c.env.SPIKE_ROUTES !== "1") return c.notFound();
  await next();
};
app.use("/spike/*", testGate);
// Loader test routes (issue #3): same gate. See kernel/test-routes.ts.
app.use("/test/*", testGate);
app.route("/test", testRoutes);
// The kernel API (issue #4): sign-in, the shell's routes, vault. See
// kernel/api.ts and docs/kernel.md.
app.route("/api", kernelApi);
app.all("/mcp", (c) => serveMcp(c.env, c.req.raw));

app.post("/spike/compile", async (c) => {
  const { source } = await c.req.json<{ source: string }>();
  try {
    const { mainModule, modules } = await compilePlugin(source);
    const main = modules[mainModule];
    const code = typeof main === "string" ? main : (main?.js ?? "");
    return c.json({ ok: true, mainModule, moduleNames: Object.keys(modules), code });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 422);
  }
});

// Load the plugin in a Dynamic Worker and call one RPC method on its `Probe`
// entrypoint. `outbound` picks the sandbox's network: "none" (null) or
// "gateway" (the DenyAllGateway control).
app.post("/spike/sandbox/:method", async (c) => {
  const { source, plugin, args = [], outbound = "none" } = await c.req.json<{
    source: string;
    plugin: string;
    args?: unknown[];
    outbound?: "none" | "gateway";
  }>();
  const exportsObj = loopbacks(c.executionCtx.exports);
  const hash = await sha256(`${outbound}\n${plugin}\n${source}`);
  const worker = c.env.LOADER.get(`sandbox:${hash}`, async () => ({
    compatibilityDate: COMPAT_DATE,
    ...(await compilePlugin(source)),
    env: { CORE: exportsObj.CoreApi({ props: { plugin } }) },
    globalOutbound: outbound === "gateway" ? exportsObj.DenyAllGateway({ props: {} }) : null,
  }));
  const probe = worker.getEntrypoint("Probe") as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const result = await probe[c.req.param("method")](...args);
  return c.json({ result });
});

// Default (fetch) entrypoint of the same plugin, to show HTTP also works.
// `compile: false` hands the raw TypeScript to the loader, to show the
// compile step is required.
app.post("/spike/sandbox-http", async (c) => {
  const { source, plugin, compile = true } = await c.req.json<{ source: string; plugin: string; compile?: boolean }>();
  const exportsObj = loopbacks(c.executionCtx.exports);
  const code = compile ? await compilePlugin(source) : { mainModule: "worker.js", modules: { "worker.js": source } };
  try {
    const worker = c.env.LOADER.load({
      compatibilityDate: COMPAT_DATE,
      ...code,
      env: { CORE: exportsObj.CoreApi({ props: { plugin } }) },
      globalOutbound: null,
    });
    return await worker.getEntrypoint().fetch("http://plugin/");
  } catch (err) {
    return c.json({ loadError: err instanceof Error ? `${err.name}: ${err.message}` : String(err) }, 422);
  }
});

app.post("/spike/facet/:host/install", async (c) => {
  const { source, plugin } = await c.req.json<{ source: string; plugin: string }>();
  const host = c.env.PLUGIN_HOST.getByName(c.req.param("host"));
  return c.json(await host.install(plugin, source));
});

app.post("/spike/facet/:host/call/:method", async (c) => {
  const { args = [] } = await c.req.json<{ args?: unknown[] }>().catch(() => ({ args: [] }));
  const host = c.env.PLUGIN_HOST.getByName(c.req.param("host"));
  return c.json({ result: await host.callFacet(c.req.param("method"), args) });
});

app.get("/spike/facet/:host/supervisor-tables", async (c) => {
  const host = c.env.PLUGIN_HOST.getByName(c.req.param("host"));
  return c.json({ result: await host.supervisorTables() });
});

app.post("/spike/facet/:host/delete", async (c) => {
  const host = c.env.PLUGIN_HOST.getByName(c.req.param("host"));
  await host.deleteFacet();
  return c.json({ ok: true });
});

app.post("/spike/workflow", async (c) => {
  const { timeout } = await c.req.json<{ timeout: string }>();
  const instance = await c.env.APPROVAL.create({ params: { timeout } });
  return c.json({ id: instance.id });
});

app.get("/spike/workflow/:id", async (c) => {
  const instance = await c.env.APPROVAL.get(c.req.param("id"));
  return c.json(await instance.status());
});

app.post("/spike/workflow/:id/sign-off", async (c) => {
  const { decision } = await c.req.json<{ decision: string }>();
  const instance = await c.env.APPROVAL.get(c.req.param("id"));
  await instance.sendEvent({ type: "sign-off", payload: { decision } });
  return c.json({ ok: true });
});

app.onError((err, c) => c.json({ error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) }, 500));

// Cron Triggers (wrangler.jsonc) call this every minute; it runs the plugin
// crons whose schedule matches (kernel/workflows.ts runCrons), and deletes
// expired sessions and old login attempts (kernel/identity.ts purgeExpired) and
// old plugin log lines (kernel/events.ts prunePluginLog).
export default {
  fetch: app.fetch,
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runCrons(env, new Date(controller.scheduledTime)).then((runs) => {
      for (const r of runs) if (!r.ok) console.error(`cron ${r.plugin}/${r.cron} failed: ${r.error}`);
    }));
    // The wall clock, not scheduledTime: a test can set scheduledTime to any
    // date, and a future one would delete live sessions.
    ctx.waitUntil(purgeExpired(env).catch((err) => console.error(`purge failed: ${err}`)));
    ctx.waitUntil(prunePluginLog(env).catch((err) => console.error(`log prune failed: ${err}`)));
    // Issue #78: form counter windows that have ended.
    ctx.waitUntil(purgeFormCounters(env).catch((err) => console.error(`form counter purge failed: ${err}`)));
  },
} satisfies ExportedHandler<Env>;
