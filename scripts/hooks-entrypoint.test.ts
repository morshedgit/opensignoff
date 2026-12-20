// Issue #374: the Hooks entrypoint. A site with its own Worker in the same
// account calls a plugin's inbound action through a service binding,
// without a key: { service: <the kernel>, entrypoint: "Hooks" }, declared
// by the caller only. The kernel runs under its own Worker name in a private
// dev registry, and a stand-in site (scripts/fixtures/site-worker.ts) binds
// to it the way a real site does. Hooks is a thin wrapper over
// callInboundFromSiteWorker (issue #361): the same admission, per-visitor
// limits and answers, which this file checks against the same call made
// in-process (/test/inbound/site-worker).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { unstable_startWorker } from "wrangler";
import type { Bundle } from "../contract/v0/validate.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle } from "./kit.ts";

const NAME = `opensignoff-hooks-test-${process.pid}`;
const registry = mkdtempSync(join(tmpdir(), "opensignoff-registry-"));
let k: Started;
let site: Awaited<ReturnType<typeof unstable_startWorker>>;
let siteUrl: URL;
let counter = 0;
const uniqueName = () => `hooks-${process.pid % 1000}-${++counter}`;

before(async () => {
  k = await startKernel({ vars: { PUBLIC_ORIGIN: "https://go.example.com", TEST_INBOUND_LIMITS: JSON.stringify({ siteWorkerVisitorMinute: 2 }) }, name: NAME, registry });
  site = await unstable_startWorker({
    config: fileURLToPath(new URL("./fixtures/site-worker.jsonc", import.meta.url)),
    bindings: { HOOKS: { type: "service", service: NAME, entrypoint: "Hooks" } },
    dev: { registry, server: { hostname: "127.0.0.1", port: 0 }, inspector: false, watch: false, persist: false, logLevel: "warn" },
  } as Parameters<typeof unstable_startWorker>[0]);
  await site.ready;
  siteUrl = await site.url;
});

after(async () => {
  await site?.dispose();
  await k?.stop();
  rmSync(registry, { recursive: true, force: true });
});

const WORKER = `
export default {
  actions: {
    async hook(req: any, ctx: any) {
      ctx.sql.exec("INSERT INTO runs (req) VALUES (?)", JSON.stringify(req));
      if (req.path === "/teapot") return { status: 418, body: { error: "no" } };
      return { status: 201, body: { got: req, origin: ctx.origin } };
    },
    runs(_input: any, ctx: any) {
      const links = ["/forms/newsletter", "//evil.example", "forms/newsletter", "", null, 5].map((p) => ctx.publicUrl(p));
      return { n: ctx.sql.exec("SELECT count(*) AS n FROM runs").toArray()[0].n, links };
    },
  },
};
`;

function hookBundle(name: string): Bundle {
  const b = bundle({ name, scopes: ["inbound.receive"], actions: ["hook", "runs"], worker: WORKER, migrations: ["CREATE TABLE runs (id INTEGER PRIMARY KEY, req TEXT NOT NULL);"] });
  const m = JSON.parse(b["manifest.json"]);
  m.actions[0].inputSchema = { type: "object", additionalProperties: false, properties: { method: { type: "string" }, path: { type: "string" }, query: { type: "object" }, contentType: {}, body: {}, auth: { type: "object" }, idempotencyKey: { type: "string" }, client: {} } };
  m.actions[1].kind = "query";
  m.inbound = { action: "hook" };
  b["manifest.json"] = JSON.stringify(m);
  return b;
}

async function install(b: Bundle) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
}

const runs = async (name: string): Promise<number> => (await k.post(`/test/plugins/${name}/actions/runs`, { input: {} })).body.result.n;

type Answer = { status: number; body: any; headers: Record<string, string> };
type Call = { plugin: string; path: string; body?: unknown; options?: { method?: "GET" | "POST"; idempotencyKey?: string }; visitor?: string };

// Through the stand-in site's binding.
async function viaHooks(c: Call): Promise<Answer> {
  const res = await fetch(siteUrl, { method: "POST", body: JSON.stringify(c) });
  const body = (await res.json()) as Answer & { error?: string };
  assert.equal(res.status, 200, `the stand-in site failed: ${body.error}`);
  return body;
}

// The same call made in-process, without the binding.
async function viaCallInbound(c: Call): Promise<Answer> {
  const r = await k.post("/test/inbound/site-worker", c);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

describe("the Hooks entrypoint (issue #374)", () => {
  let name: string;
  before(async () => {
    name = uniqueName();
    await install(hookBundle(name));
  });

  test("a call through the binding needs no key and gets exactly the answer the in-process call gives", async () => {
    const c: Call = { plugin: name, path: "/orders/new?ref=spring", body: { item: "A1" } };
    const hooks = await viaHooks(c);
    const direct = await viaCallInbound(c);
    assert.equal(hooks.status, 201, JSON.stringify(hooks));
    assert.deepEqual(hooks, direct);
    assert.deepEqual(hooks.body.got.auth, { kind: "key", label: "site-worker" });
    assert.equal(hooks.body.origin, "inbound");
    const teapot = await viaHooks({ plugin: name, path: "/teapot" });
    assert.deepEqual(teapot, await viaCallInbound({ plugin: name, path: "/teapot" }));
    assert.equal(teapot.status, 418);
  });

  test("refusals are the same answers: a plugin that is not installed, a path that leaves the plugin, a method it does not take", async () => {
    for (const c of [{ plugin: uniqueName(), path: "/x" }, { plugin: name, path: "/../other" }, { plugin: name, path: "/x", options: { method: "PUT" as "GET" } }]) {
      const hooks = await viaHooks(c);
      assert.ok(hooks.status >= 400, JSON.stringify(hooks));
      assert.deepEqual(hooks, await viaCallInbound(c), JSON.stringify(c));
    }
  });

  test("an idempotency key: a repeat through the binding gets the stored answer and the action runs once", async () => {
    const before = await runs(name);
    const first = await viaHooks({ plugin: name, path: "/pay", body: { amount: 5 }, options: { idempotencyKey: "site-order-7" } });
    const again = await viaHooks({ plugin: name, path: "/pay", body: { amount: 5 }, options: { idempotencyKey: "site-order-7" } });
    assert.equal(first.status, 201);
    assert.deepEqual(again.body, first.body);
    assert.equal(again.headers["idempotent-replayed"], "true");
    assert.equal(await runs(name), before + 1);
  });

  test("per-visitor limits: the visitor's request passed through the binding; one visitor flooding is refused before the plugin runs, another still gets in", async () => {
    const own = uniqueName();
    await install(hookBundle(own));
    const a = "198.51.100.90";
    const b = "198.51.100.91";
    const first = await viaHooks({ plugin: own, path: "/v", visitor: a });
    assert.equal(first.status, 201, JSON.stringify(first));
    assert.match(first.body.got.client, /^[0-9a-f]{32}$/, "an HMAC of the visitor's address");
    let refused: Answer | null = null;
    for (let i = 0; i < 6 && !refused; i++) {
      const r = await viaHooks({ plugin: own, path: "/v", visitor: a });
      if (r.status === 429) refused = r;
      else assert.equal(r.status, 201);
    }
    assert.ok(refused, "at most 2 a minute per visitor (lowered for the test)");
    assert.deepEqual(refused.body, { error: "rate_limited" });
    const n = await runs(own);
    assert.equal((await viaHooks({ plugin: own, path: "/v", visitor: a })).status, 429);
    assert.equal(await runs(own), n, "refused before the plugin runs");
    const other = await viaHooks({ plugin: own, path: "/v", visitor: b });
    assert.equal(other.status, 201, "another visitor still gets in");
    assert.notEqual(other.body.got.client, first.body.got.client);
  });

  test("the plugin log marks a call through the binding via site-worker", async () => {
    await viaHooks({ plugin: name, path: "/logged-binding", body: { a: 1 } });
    const A = api(k);
    const owner = await A.setup();
    const log = (await A.get(`/plugins/${name}/log`, owner)).body.log as { kind: string; message: string; data: any }[];
    const binding = log.find((l) => l.kind === "inbound.call" && l.data.path === "/logged-binding");
    assert.equal(binding?.data.via, "site-worker", JSON.stringify(log));
    assert.match(binding!.message, /your site's Worker through the Hooks binding/);
  });

  test("ctx.publicUrl: a path on the public host; null for //, a path without its leading /, or no string (issue #374)", async () => {
    const r = (await k.post(`/test/plugins/${name}/actions/runs`, { input: {} })).body.result;
    assert.deepEqual(r.links, ["https://go.example.com/forms/newsletter", null, null, null, null, null]);
  });

  test("the binding offers nothing but call: no fetch", async () => {
    const res = await fetch(new URL("/fetch", siteUrl), { method: "POST" });
    const body = (await res.json()) as { status?: number; error?: string };
    assert.equal(body.status, undefined, JSON.stringify(body));
    assert.ok(body.error, "fetch on the Hooks binding fails");
  });
});

// Issue #427: while a restore runs, the entrypoint answers 503 and the
// plugin never runs.
describe("the Hooks entrypoint while a restore runs", () => {
  let name: string;
  const at = new Date().toISOString();
  before(async () => {
    name = uniqueName();
    await install(hookBundle(name));
    const r = await k.post("/test/sql", { sql: [`INSERT INTO backup_runs (id, kind, backup_id, trigger, state, phase, cursor, tallies, parts, selfcheck, started_at, updated_at, place) VALUES ('hooks-restore', 'restore', 'none', 'manual', 'running', 'load', '{"stage":"load","i":0,"after":0}', '{}', '[]', 0, '${at}', '${at}', '{}')`] });
    assert.equal(r.status, 200);
  });
  after(async () => {
    await k.post("/test/sql", { sql: ["UPDATE backup_runs SET state = 'failed', finished_at = updated_at WHERE id = 'hooks-restore'"] });
  });

  test("a call is refused with a 503 and a plain message, and the action does not run", async () => {
    const before = await runs(name);
    const a = await viaHooks({ plugin: name, path: "/orders/new", body: { item: "A1" } });
    assert.equal(a.status, 503, JSON.stringify(a));
    assert.match(a.body.message, /being restored from a backup/);
    assert.equal(await runs(name), before);
  });
});
