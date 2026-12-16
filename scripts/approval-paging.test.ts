// Issue #331: the approval list's largest page still says where the next
// starts. The test lowers the most one page lists to 5
// (TEST_APPROVALS_LIST_LIMIT, honoured only with the test routes on) so a
// few tickets reach it.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, probeWorker, type Session } from "./kit.ts";

const MAX = 5;
const P = "paging-probe";
let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;

before(async () => {
  k = await startKernel({ vars: { TEST_APPROVALS_LIST_LIMIT: String(MAX) } });
  A = api(k);
  owner = await A.setup();
  const res = await k.post("/test/plugins/install", { bundle: bundle({ name: P, scopes: ["approvals.request"], worker: probeWorker() }) });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  for (let i = 0; i < MAX + 2; i++) {
    const r = await k.post(`/test/plugins/${P}/actions/call`, { input: { o: { binding: "APPROVALS", method: "request", args: [{ title: `Check ${i}`, items: [{ kind: "text", label: "Note", text: `Check ${i}` }] }] } } });
    assert.equal(r.body.result.ok, true, JSON.stringify(r.body));
  }
});

after(async () => {
  await k?.stop();
});

describe("the largest page of approvals (issue #331)", () => {
  test("a page as large as allowed, with more tickets than that, gives where the next starts, and following it reaches every ticket once", async () => {
    const first = await A.get(`/approvals?state=pending&limit=${MAX}`, owner);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.approvals.length, MAX);
    assert.notEqual(first.body.next, null, "the largest page says another follows");
    const second = await A.get(`/approvals?state=pending&limit=${MAX}&cursor=${encodeURIComponent(first.body.next)}`, owner);
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(second.body.next, null);
    const seen = [...first.body.approvals, ...second.body.approvals].map((a: { approvalId: string }) => a.approvalId);
    assert.equal(new Set(seen).size, MAX + 2);
    const counts = await A.get("/approvals/counts", owner);
    assert.equal(counts.body.counts.pending, seen.length, "the badge counts what the pages reach");
    // No limit: the default page, no larger than allowed, also says so.
    const plain = await A.get("/approvals?state=pending", owner);
    assert.equal(plain.body.approvals.length, MAX);
    assert.notEqual(plain.body.next, null);
    assert.equal((await A.get(`/approvals?limit=${MAX + 1}`, owner)).status, 400);
  });
});
