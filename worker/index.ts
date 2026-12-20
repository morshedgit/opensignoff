// Spike kernel Worker for issue #1. It proves the platform pieces v0.1 needs:
// Worker Loader sandboxing, one RPC stub per plugin, Durable Object Facets,
// Workflows waitForEvent, and runtime TypeScript compilation.
// Routes live under /spike and exist only to let `npm test` drive the
// runtime over HTTP. They are not the kernel API.
import { DurableObject, WorkerEntrypoint, WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep, WorkflowTimeoutDuration } from "cloudflare:workers";
import { compilePlugin, type Compiled } from "./kernel/compile.ts";
import { Hono } from "hono";
import { testMode, type KernelEnv } from "./kernel/env.ts";
import testRoutes from "./kernel/test-routes.ts";
import kernelApi from "./kernel/api.ts";
import { serveMcp } from "./kernel/mcp.ts";
import { serveOAuth } from "./kernel/mcp-oauth.ts";
import { servePublic } from "./kernel/public-site.ts";
import { createDispatcher, hostKind, hostsOf } from "./kernel/host-dispatch.ts";
import { callInboundFromSiteWorker, type CallInboundAnswer, type CallInboundOptions } from "./kernel/inbound.ts";
import { restoreMode, RESTORE_MODE_TEXT, restoreRefusal } from "./kernel/restore-guard.ts";
import type { JsonValue } from "../contract/v0/types.ts";

// Kernel classes for issue #3. They must be exported from the main module so
// that bindings and `ctx.exports` can reach them.
export { PluginSupervisor } from "./kernel/supervisor.ts";
export { ApprovalQueue } from "./kernel/approvals.ts";
export { FakeCore } from "./kernel/fake-core.ts";
export { RestoreStaging } from "./kernel/restore-staging.ts";
export { EventWorkflow, PluginWorkflow, TicketWorkflow } from "./kernel/workflows.ts";
import { runKernelCron } from "./kernel/cron.ts";
export { ActivityStub, ApprovalsStub, CrmStub, EventsStub, HttpStub, GateStub, MediaStub, StoreStub, WorkflowsStub } from "./kernel/stubs.ts";
// Issue #7: the stubs a plugin preview gets instead (kernel/preview.ts).
export { PreviewActivityStub, PreviewApprovalsStub, PreviewCrmStub, PreviewEventsStub, PreviewHttpStub, PreviewGateStub, PreviewMediaStub, PreviewStoreStub, PreviewWorkflowsStub } from "./kernel/preview.ts";

export interface Env extends KernelEnv {
  PLUGIN_HOST: DurableObjectNamespace<PluginHost>;
  APPROVAL: Workflow<ApprovalParams>;
  // The built shell (wrangler.jsonc assets, run_worker_first), served by the
  // dispatcher on the app host only.
  ASSETS?: Fetcher;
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
// Issue #374: calls to a plugin's inbound action from a site that has its
// own Worker in the same Cloudflare account, through a service binding,
// without a key. Only the caller declares the binding; this Worker registers
// nothing:
//
//   "services": [{ "binding": "HOOKS", "service": "<this Worker's name>", "entrypoint": "Hooks" }]
//   const r = await env.HOOKS.call("site-hooks", "/contact-form", { email }, { request, idempotencyKey });
//
// A thin wrapper over callInboundFromSiteWorker (inbound.ts, issues #361 and
// #374): the same admission as a key call, per-visitor limits (from
// options.request) and answers; the plugin log says "via site-worker".
// Trust comes only from holding the binding, which only a Worker in this
// account can declare. It has no method but `call`.
// ---------------------------------------------------------------------------
export class Hooks extends WorkerEntrypoint<Env> {
  async call(plugin: string, path: string, body?: JsonValue, options?: CallInboundOptions): Promise<CallInboundAnswer> {
    // Issue #427: no call while a restore runs (kernel/restore-guard.ts).
    if (await restoreMode(this.env).catch(() => false)) return { status: 503, body: { error: "restore_running", message: RESTORE_MODE_TEXT }, headers: { "retry-after": "300" } };
    return callInboundFromSiteWorker(this.env, plugin, path, body, options);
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
      CREATE TABLE IF NOT EXISTS plugin_code (id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL, source TEXT NOT NULL, hash TEXT NOT NULL, code TEXT NOT NULL);
    `);
  }

  async install(name: string, source: string): Promise<{ hash: string }> {
    const hash = await sha256(source);
    // Compiled once here and stored, as the kernel's supervisor does
    // (issue #266), so starting the facet never compiles.
    const code = await compilePlugin(source);
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO supervisor_secrets (k, v) VALUES ('vault-key', 'do-not-leak')");
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO plugin_code (id, name, source, hash, code) VALUES (1, ?, ?, ?, ?)", name, source, hash, JSON.stringify(code));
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
      const row = this.ctx.storage.sql.exec<{ name: string; hash: string; code: string }>("SELECT name, hash, code FROM plugin_code WHERE id = 1").toArray()[0];
      if (!row) throw new Error("no plugin installed");
      const exportsObj = loopbacks(this.ctx.exports);
      const worker = this.env.LOADER.get(`facet:${row.hash}`, async () => ({
        compatibilityDate: COMPAT_DATE,
        ...(JSON.parse(row.code) as Compiled),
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

// Issue #374: the standalone Worker serves two hosts through the host map
// (kernel/host-dispatch.ts): the app host (APP_HOST) serves the shell, the API and MCP; the
// public host (PUBLIC_ORIGIN) serves pages, forms, hooks, files and email
// links; any other host, and the other family on each host, is 404.
const apiApp = new Hono<{ Bindings: KernelEnv }>().route("/api", kernelApi);
const standaloneHosts = (env: Env) => hostsOf({ appHost: env.APP_HOST, publicOrigin: env.PUBLIC_ORIGIN });
// Exported only for /test/public-loopback (kernel/test-routes.ts), which
// sends one request through this dispatcher in-process with a test's env.
export const standalone = createDispatcher<Env>({
  hosts: standaloneHosts,
  // Issue #427: while a restore runs, what would write is refused with a 503
  // (kernel/restore-guard.ts); OAuth writes only sign-in state, which no
  // backup holds.
  kernel: {
    api: async (request, env, ctx) => (await restoreRefusal(env, "api", request)) ?? apiApp.fetch(request, env, ctx),
    mcp: async (request, env) => (await restoreRefusal(env, "mcp", request)) ?? serveMcp(env, request),
    oauth: (request, env, ctx) => serveOAuth(env, request, ctx),
    public: async (request, env, ctx) => (await restoreRefusal(env, "public", request)) ?? servePublic(request, env, ctx),
  },
});

// The test-gated /spike and /test routes, on the app host only (read
// through the host map's hostKind, as every other host decision is).
const TEST_PATH = /^\/(?:spike|test)(?:\/|$)/;

// Cron Triggers (wrangler.jsonc) call this every minute; the kernel's work is
// in kernel/cron.ts.
export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
    const url = new URL(request.url);
    if (testMode(env) && TEST_PATH.test(url.pathname) && hostKind(url, standaloneHosts(env)) === "app") return app.fetch(request, env, ctx);
    return standalone.fetch(request, env, ctx);
  },
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    runKernelCron(controller, env, ctx);
  },
} satisfies ExportedHandler<Env>;
