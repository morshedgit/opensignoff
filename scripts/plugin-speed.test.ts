// Issue #266: faster plugin calls. A plugin call reports where its time went
// (Server-Timing), the code is compiled when it is installed so a cold call
// never compiles, and the app fetches a page's queries in one request.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { startKernel, type Started } from "./harness.ts";
import { api, exampleBundle, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
const P = "event-checkin";

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  const res = await k.post("/test/plugins/install", { bundle: exampleBundle() });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
});

after(async () => {
  await k?.stop();
});

const compiles = async (): Promise<number> => (await k.get(`/test/plugins/${P}/compiles`)).body.compiles;

function timing(header: string | null): Map<string, string> {
  assert.ok(header, "no Server-Timing header");
  return new Map(header.split(", ").map((p) => p.split(";") as [string, string?]).map(([name, v]) => [name, v ?? ""]));
}

describe("server timing", () => {
  test("a plugin call answers with the split of its time", async () => {
    const r = await A.post(`/plugins/${P}/actions/visitStats`, { input: {} }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const t = timing(r.headers.get("server-timing"));
    for (const part of ["kernel", "rpc", "supervisor", "read", "stubs", "facet", "handler"]) assert.match(t.get(part) ?? "", /^dur=\d+$/, part);
  });
});

describe("compiled at install", () => {
  test("a cold call starts the sandbox from the stored code and does not compile", async () => {
    const before = await compiles();
    await k.post(`/test/plugins/${P}/cool`, {});
    const r = await A.post(`/plugins/${P}/actions/visitStats`, { input: {} }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(timing(r.headers.get("server-timing")).has("cold"), "the call should have started the sandbox");
    assert.equal(await compiles(), before);
    // The next call finds it warm.
    const warm = await A.post(`/plugins/${P}/actions/visitStats`, { input: {} }, owner);
    assert.ok(!timing(warm.headers.get("server-timing")).has("cold"));
  });

  test("a version stored without its compiled code compiles once at its first start, and never again", async () => {
    await k.post(`/test/plugins/${P}/drop-code`, {});
    const before = await compiles();
    const first = await A.post(`/plugins/${P}/actions/visitStats`, { input: {} }, owner);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const t = timing(first.headers.get("server-timing"));
    assert.ok(t.has("cold"));
    assert.match(t.get("compile") ?? "", /^dur=\d+$/);
    assert.equal(await compiles(), before + 1);
    await k.post(`/test/plugins/${P}/cool`, {});
    const next = await A.post(`/plugins/${P}/actions/visitStats`, { input: {} }, owner);
    assert.equal(next.status, 200, JSON.stringify(next.body));
    assert.ok(timing(next.headers.get("server-timing")).has("cold"));
    assert.ok(!timing(next.headers.get("server-timing")).has("compile"));
    assert.equal(await compiles(), before + 1);
  });

  test("an upgrade compiles once, at the install", async () => {
    const before = await compiles();
    const b = exampleBundle();
    const m = JSON.parse(b["manifest.json"]);
    m.version = "9.9.9";
    const res = await k.post(`/test/plugins/${P}/upgrade`, { bundle: { ...b, "manifest.json": JSON.stringify(m) } });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
    assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
    assert.equal(await compiles(), before + 1);
    await k.post(`/test/plugins/${P}/cool`, {});
    const r = await A.post(`/plugins/${P}/actions/visitStats`, { input: {} }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(await compiles(), before + 1);
  });
});

describe("a page's queries in one request", () => {
  test("each query answers in its own entry, and one refused item leaves the others", async () => {
    const r = await A.post(`/plugins/${P}/queries`, { sources: ["visitStats", "listVisits", "checkIn", "nope", "visitStats"] }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const one = await A.post(`/plugins/${P}/actions/visitStats`, { input: {} }, owner);
    assert.deepEqual(r.body.results.visitStats, { result: one.body.result });
    assert.ok("result" in r.body.results.listVisits, JSON.stringify(r.body.results.listVisits));
    assert.equal(r.body.results.checkIn.error.code, "action.refused");
    assert.match(r.body.results.checkIn.error.message, /not a query/);
    assert.equal(r.body.results.nope.error.code, "action.unknown");
    assert.deepEqual(Object.keys(r.body.results).sort(), ["checkIn", "listVisits", "nope", "visitStats"]);
    const t = timing(r.headers.get("server-timing"));
    for (const part of ["kernel", "rpc", "supervisor", "facet"]) assert.match(t.get(part) ?? "", /^dur=\d+$/, part);
  });

  test("a request without a list of names is refused, and so is an unknown plugin", async () => {
    for (const sources of [undefined, [], "visitStats", [1], Array.from({ length: 21 }, (_, i) => `q${i}`)]) {
      const r = await A.post(`/plugins/${P}/queries`, { sources }, owner);
      assert.equal(r.status, 400, JSON.stringify(sources));
    }
    const none = await A.post(`/plugins/not-installed/queries`, { sources: ["x"] }, owner);
    assert.equal(none.status, 404);
    assert.equal(none.body.error.code, "plugin.unknown");
    const anon = await A.post(`/plugins/${P}/queries`, { sources: ["visitStats"] }, null);
    assert.equal(anon.status, 401);
  });

  test("an action's roles hold for each item: Staff gets action.forbidden for an Owner-only query, and the others answer", async () => {
    const b = exampleBundle();
    const m = JSON.parse(b["manifest.json"]);
    m.version = "9.9.10";
    m.actions.find((a: { name: string }) => a.name === "visitStats").roles = ["owner"];
    const res = await k.post(`/test/plugins/${P}/upgrade`, { bundle: { ...b, "manifest.json": JSON.stringify(m) } });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
    assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
    const staff = await A.addUser(owner, "staff", "staff@example.test");
    const r = await A.post(`/plugins/${P}/queries`, { sources: ["visitStats", "listVisits"] }, staff);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.results.visitStats.error.code, "action.forbidden");
    assert.ok("result" in r.body.results.listVisits, JSON.stringify(r.body.results.listVisits));
    const asOwner = await A.post(`/plugins/${P}/queries`, { sources: ["visitStats"] }, owner);
    assert.ok("result" in asOwner.body.results.visitStats, JSON.stringify(asOwner.body));
  });
});
