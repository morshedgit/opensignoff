// Issue #331: what one request of the app costs the kernel. The test routes
// count each request's D1 statements and Durable Object calls
// (worker/kernel/query-count.ts) when it carries `x-test-count: 1`. The
// workspace holds tickets of every kind (installs, an upgrade, an uninstall,
// pages, sends, flows, partner calls, sign-offs, a sender), pending and
// decided. The approval counts, the lists, one ticket, /me, a store list
// and the settings reads each stay under a small fixed ceiling, and the
// lists cost the same with 12 more tickets: nothing is looked up per ticket.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { startKernel, type Started } from "./harness.ts";
import { api, askMail, bundle, probeWorker, setBusiness, type Session } from "./kit.ts";
import { COPY, exampleFlow } from "./fixtures/example-flow.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let staff: Session;

const P = "count-a";
const plugin = (name: string, version = "1.0.0") =>
  bundle({
    name,
    version,
    scopes: ["approvals.request", "http.write", "gate.publish", "gate.send", "crm.contacts.write", "crm.contacts.read", "forms.read", "events.subscribe"],
    http: { allowedHosts: ["api.partner.test"], credentials: [{ name: "partner-key", description: "Partner key.", hosts: ["api.partner.test"] }] },
    events: { subscribes: ["form.sent"] },
    worker: probeWorker().replace("export default {\n  actions: {", `export default {\n  events: { "form.sent"() {} },\n  actions: {`),
    mail: true,
    flow: true,
  });

async function stub(binding: string, method: string, args: unknown[] = []) {
  const res = await k.post(`/test/plugins/${P}/actions/call`, { input: { o: { binding, method, args } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.result.ok, true, JSON.stringify(res.body.result));
  return res.body.result.value;
}
// The plugin's `call` action run by a signed-in user, so the kernel records
// who ran what it queues.
async function runAs(s: Session, binding: string, method: string, args: unknown[] = []) {
  const r = await A.post(`/plugins/${P}/actions/call`, { input: { o: { binding, method, args } } }, s);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.result.ok, true, JSON.stringify(r.body));
  return r.body.result.value;
}
// Tickets whose people matter for who reads them.
const people: Record<string, string> = {};
const decide = async (id: string, how: "approve" | "reject") => {
  const r = await k.post(`/test/approvals/${id}/${how}`, { userId: owner.user.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
};

// What one request asked of D1 and of the Durable Objects.
async function cost(path: string, who: Session): Promise<{ d1: number; objects: number; status: number; body: any }> {
  const r = await A.call("GET", path, { session: who, headers: { "x-test-count": "1" } });
  return { d1: Number(r.headers.get("x-test-d1")), objects: Number(r.headers.get("x-test-objects")), status: r.status, body: r.body };
}

const ids: Record<string, string> = {};
let seq = 0;
// Adds one ticket of each kind the kernel makes from a plugin, `n` rounds.
async function seed(rounds: number) {
  for (let i = 0; i < rounds; i++) {
    const n = ++seq;
    ids.page = (await stub("GATE", "publish", [{ path: `/count-page-${n}`, title: `Page ${n}`, html: `<p>Page ${n}</p>` }])).approvalId;
    const contact = (await stub("CRM", "upsertContact", [{ email: `count${n}@example.com` }])).contact.id;
    ids.send = (await askMail(stub, P, { to: [contact], purpose: "transactional", subject: `Thanks ${n}`, html: `<p>Thanks ${n}</p>`, text: `Thanks ${n}` })).approvalId;
    const t: Record<string, string> = {};
    for (const [name, copy] of Object.entries(COPY)) t[name] = (await stub("STORE", "save", [`${P}.template`, { name: `${name} ${n}`, data: copy }])).id;
    const flow = await stub("STORE", "save", [`${P}.flow`, { name: `Flow ${n}`, data: { trigger: "/count-join", flow: exampleFlow(t as typeof COPY) } }]);
    ids.flow = (await stub("GATE", "ask", [{ item: flow.id }])).approvalId;
    ids.http = (await stub("HTTP", "send", [{ url: "https://api.partner.test/x", method: "POST", body: "{}", credential: "partner-key", purpose: `Tell the partner ${n}.` }])).approvalId;
    ids.request = (await stub("APPROVALS", "request", [{ title: `Check ${n}`, items: [{ kind: "text", label: "Note", text: `Please check ${n}` }] }])).approvalId;
    const install = await k.post("/test/plugins/install", { bundle: plugin(`count-new-${n}`) });
    assert.equal(install.status, 202, JSON.stringify(install.body));
    ids.install = install.body.ticket.approvalId;
  }
}

before(async () => {
  k = await startKernel({ vars: { PUBLIC_ORIGIN: "https://example.com" } });
  A = api(k);
  owner = await A.setup();
  marketer = await A.addUser(owner, "marketer", "marketer@example.test");
  staff = await A.addUser(owner, "staff", "staff@example.test");
  await setBusiness(A, owner);
  const res = await k.post("/test/plugins/install", { bundle: plugin(P) });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  await decide(res.body.ticket.approvalId, "approve");
  // The page a flow starts on.
  await decide((await stub("GATE", "publish", [{ path: "/count-join", title: "Join", html: "<p>Join</p>" }])).approvalId, "approve");
  // An upgrade, an uninstall and a sender identity, pending.
  const up = await k.post(`/test/plugins/${P}/upgrade`, { bundle: plugin(P, "1.1.0") });
  assert.equal(up.status, 202, JSON.stringify(up.body));
  ids.upgrade = up.body.ticket.approvalId;
  const un = await A.post(`/plugins/${P}/uninstall`, { deleteData: false }, owner);
  assert.equal(un.status, 202, JSON.stringify(un.body));
  ids.uninstall = un.body.ticket.approvalId;
  const sender = await A.post("/senders", { address: "count@example.com", name: "Count", users: null }, owner);
  assert.equal(sender.status, 202, JSON.stringify(sender.body));
  await seed(5);
  // A sign-off naming a Staff member as approver; a sign-off and a partner
  // call a Marketer's action asked for; a partner call and a send a Staff
  // member's action asked for.
  people.staffApprover = (await stub("APPROVALS", "request", [{ title: "For Staff", items: [{ kind: "text", label: "Note", text: "Staff decides" }], approver: { userId: staff.user.id } }])).approvalId;
  people.marketerAsk = (await runAs(marketer, "APPROVALS", "request", [{ title: "Marketer asks", items: [{ kind: "text", label: "Note", text: "Owner decides" }] }])).approvalId;
  people.marketerHttp = (await runAs(marketer, "HTTP", "send", [{ url: "https://api.partner.test/m", method: "POST", body: "{}", credential: "partner-key", purpose: "Marketer's call." }])).approvalId;
  people.staffHttp = (await runAs(staff, "HTTP", "send", [{ url: "https://api.partner.test/s", method: "POST", body: "{}", credential: "partner-key", purpose: "Staff's call." }])).approvalId;
  const staffContact = (await stub("CRM", "upsertContact", [{ email: "count-staff@example.com" }])).contact.id;
  people.staffSend = (await askMail((b, m, a) => runAs(staff, b, m, a), P, { to: [staffContact], purpose: "transactional", subject: "From Staff", html: "<p>From Staff</p>", text: "From Staff" })).approvalId;
  // Some decided: a send approved (it has a standing), a sign-off and a
  // partner call rejected.
  await decide(ids.send, "approve");
  await decide(ids.request, "reject");
  await decide(ids.http, "reject");
});

after(async () => {
  await k?.stop();
});

// What each route may cost whatever the number of tickets. Measured with
// these 35 tickets before issue #331: the pending list 31 D1 statements and
// 9 object calls, the All list 33 and 9, both growing by 5 and 1 with each
// round of 6 more tickets. Now a list is the session, the plugins once, the
// people in one query, and one call to the queue; the counts are the
// session and one call.
const CEILING: Record<string, { d1: number; objects: number }> = {
  counts: { d1: 1, objects: 1 },
  pending: { d1: 3, objects: 1 },
  all: { d1: 3, objects: 1 },
  requested: { d1: 3, objects: 1 },
  me: { d1: 1, objects: 0 },
  kinds: { d1: 4, objects: 0 },
  store: { d1: 3, objects: 0 },
  activity: { d1: 3, objects: 1 },
  business: { d1: 2, objects: 0 },
  email: { d1: 2, objects: 0 },
  sending: { d1: 4, objects: 0 },
  appearance: { d1: 3, objects: 0 },
  summary: { d1: 5, objects: 0 },
};

describe("what one request of the app costs (issue #331)", () => {
  test("the workspace holds 30 tickets or more, of every kind", async () => {
    const all = await A.get("/approvals?state=all&limit=200", owner);
    assert.equal(all.status, 200, JSON.stringify(all.body));
    assert.ok(all.body.approvals.length >= 30, `only ${all.body.approvals.length} tickets`);
    const kinds = new Set(all.body.approvals.map((a: { summary: { kind: string } }) => a.summary.kind));
    for (const kind of ["plugin_install", "plugin_upgrade", "plugin_uninstall", "page_publish", "email_item", "http_send", "request", "sender_add"]) assert.ok(kinds.has(kind), `no ${kind} ticket`);
  });

  test("the approval counts, the lists, one ticket and /me stay under a fixed ceiling", async () => {
    const seen: Record<string, { d1: number; objects: number; status: number }> = {};
    const paths: Record<string, string> = {
      counts: "/approvals/counts",
      pending: "/approvals?state=pending",
      all: "/approvals?state=all",
      requested: "/approvals?state=all&view=requested",
      me: "/me",
      kinds: "/kinds",
      store: `/store/${P}.mail`,
      business: "/settings/business",
      email: "/settings/email",
      sending: "/settings/sending",
      appearance: "/appearance",
      summary: "/activity/summary",
      activity: "/activity?item=x",
    };
    for (const [name, path] of Object.entries(paths)) {
      const c = await cost(path, owner);
      seen[name] = { d1: c.d1, objects: c.objects, status: c.status };
    }
    for (const [name, id] of Object.entries(ids)) {
      const c = await cost(`/approvals/${id}`, owner);
      seen[`ticket ${name}`] = { d1: c.d1, objects: c.objects, status: c.status };
    }
    console.log(`# costs with ${seq} rounds: ${JSON.stringify(seen)}`);
    for (const [name, c] of Object.entries(seen)) assert.equal(c.status, 200, name);
    for (const [name, c] of Object.entries(seen)) {
      if (name.startsWith("ticket ")) continue;
      assert.ok(c.d1 <= CEILING[name].d1, `${name}: ${c.d1} D1 statements`);
      assert.ok(c.objects <= CEILING[name].objects, `${name}: ${c.objects} object calls`);
    }
    // One ticket in full: its own lookups (the live page, the installed
    // version, the consent standing), never the whole queue's.
    for (const [name, c] of Object.entries(seen)) {
      if (!name.startsWith("ticket ")) continue;
      assert.ok(c.d1 <= 12, `${name}: ${c.d1} D1 statements`);
      assert.ok(c.objects <= 6, `${name}: ${c.objects} object calls`);
    }
  });

  test("the lists and the counts cost the same with more tickets", async () => {
    const before: Record<string, { d1: number; objects: number }> = {};
    const paths = ["/approvals/counts", "/approvals?state=pending", "/approvals?state=all", "/activity/summary"];
    for (const p of paths) before[p] = await cost(p, owner);
    await seed(2);
    for (const p of paths) {
      const c = await cost(p, owner);
      assert.equal(c.d1, before[p].d1, `${p}: D1 statements grew with the tickets`);
      assert.equal(c.objects, before[p].objects, `${p}: object calls grew with the tickets`);
    }
  });

  test("a list comes in pages, newest first, each ticket once", async () => {
    const all = (await A.get("/approvals?state=all&limit=200", owner)).body.approvals.map((a: { approvalId: string }) => a.approvalId);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const r: { status: number; body: { approvals: { approvalId: string }[]; next: string | null } } = await A.get(`/approvals?state=all&limit=7${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, owner);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.ok(r.body.approvals.length <= 7);
      seen.push(...r.body.approvals.map((a) => a.approvalId));
      cursor = r.body.next;
    } while (cursor);
    assert.deepEqual(seen, all);
    assert.equal((await A.get("/approvals?cursor=nonsense", owner)).status, 400);
    assert.equal((await A.get("/approvals?limit=201", owner)).status, 400);
  });

  test("the counts match the lists for each role, and each role sees only what it may", async () => {
    for (const who of [owner, marketer, staff]) {
      for (const view of ["decide", "requested"] as const) {
        const counts = await A.get(`/approvals/counts?view=${view}`, who);
        assert.equal(counts.status, 200, JSON.stringify(counts.body));
        const list = await A.get(`/approvals?state=pending&view=${view}&limit=200`, who);
        assert.equal(counts.body.counts.pending, list.body.approvals.length, `${who.user.role} ${view}`);
        const all = await A.get(`/approvals?state=all&view=${view}&limit=200`, who);
        const total = Object.values(counts.body.counts as Record<string, number>).reduce((s, n) => s + n, 0);
        assert.equal(total, all.body.approvals.length, `${who.user.role} ${view}: every state`);
      }
    }
    const idsOf = async (who: Session, query: string) => new Set(((await A.get(`/approvals?${query}&limit=200`, who)).body.approvals as { approvalId: string }[]).map((a) => a.approvalId));
    // A Marketer decides sends only, the Staff member's among them.
    const m = await A.get("/approvals?state=pending&limit=200", marketer);
    assert.ok(m.body.approvals.length > 0 && m.body.approvals.every((a: { scope: string }) => a.scope === "gate.send"), JSON.stringify(m.body.approvals.map((a: { scope: string }) => a.scope)));
    const mDecide = await idsOf(marketer, "state=all");
    assert.ok(mDecide.has(people.staffSend));
    for (const id of [people.staffApprover, people.marketerAsk, people.marketerHttp, people.staffHttp]) assert.ok(!mDecide.has(id), `a Marketer does not decide ${id}`);
    // What a Marketer's own actions asked for, and nothing a Staff member's did.
    const mAsked = await idsOf(marketer, "state=all&view=requested");
    assert.deepEqual([...mAsked].sort(), [people.marketerAsk, people.marketerHttp].sort());
    // Staff decide only the sign-off naming them, and follow what they ran.
    assert.deepEqual([...(await idsOf(staff, "state=all"))], [people.staffApprover]);
    assert.equal((await A.get("/approvals/counts", staff)).body.counts.pending, 1);
    assert.deepEqual([...(await idsOf(staff, "state=all&view=requested"))].sort(), [people.staffHttp, people.staffSend].sort());
    // A ticket a user may not read is not there for them one by one either.
    assert.equal((await A.get(`/approvals/${people.marketerHttp}`, staff)).status, 404);
    assert.equal((await A.get(`/approvals/${people.staffHttp}`, marketer)).status, 404);
    // The Owner decides every one.
    const oDecide = await idsOf(owner, "state=all");
    for (const id of Object.values(people)) assert.ok(oDecide.has(id), `the Owner decides ${id}`);
  });
});
