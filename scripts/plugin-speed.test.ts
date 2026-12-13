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
