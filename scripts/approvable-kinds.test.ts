// Approvable kinds (issue #244), the parts scripts/slim-core.test.ts does
// not drive end to end:
// - the validator: `approval` needs gate.send, known card fields, a samples
//   View in ui.json, exactly one of audience (a json field) or on, and `on`
//   is form.sent only, which the plugin subscribes to (PR #240 review: no
//   event the plugin or the kernel raises can set an automation off again
//   and again);
// - an automation sends only while handling a form.sent on its own page;
// - an Owner or a Marketer withdraws an active approval, in the app and over
//   MCP; Staff cannot;
// - an approved item stops sending when its plugin no longer holds gate.send,
//   and an uninstall ends its approvals and its emails not yet sent;
// - a plugin's contact search (an audience can be one) sees only its own
//   contact fields, and timeline entries only with crm.timeline.read.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { validateBundle, type Bundle } from "../contract/v0/validate.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, askMail, bundle, probeWorker, sendMail, setBusiness, type Mail, type Session } from "./kit.ts";

// ---------------------------------------------------------------------------
// The validator
// ---------------------------------------------------------------------------

describe("the validator", () => {
  const base = () => bundle({ name: "mailer", scopes: ["gate.send", "gate.publish", "events.subscribe"], mail: true, automation: true, events: { subscribes: ["form.sent"] } });
  const codes = (change: (m: any) => void, ui?: unknown) => {
    const b = base();
    const m = JSON.parse(b["manifest.json"]);
    change(m);
    b["manifest.json"] = JSON.stringify(m);
    if (ui) b["ui.json"] = JSON.stringify(ui);
    return validateBundle(b).errors.map((e) => e.code);
  };
  const kind = (m: any, name: string) => m.store.kinds.find((k: { name: string }) => k.name === name);

  test("the probe's mail, notice and automation kinds are valid", () => assert.deepEqual(codes(() => {}), []));
  test("an automation answers only form.sent", () => {
    for (const on of ["mailer.ping", "crm.contact.deleted"]) assert.ok(codes((m) => (kind(m, "thanks").approval.on = on)).includes("schema.enum"), on);
  });
  test("an automation needs form.sent in events.subscribes", () => assert.ok(codes((m) => (m.events.subscribes = [])).length > 0));
  test("approval needs gate.send", () => assert.ok(codes((m) => (m.scopes = m.scopes.filter((s: string) => s !== "gate.send"))).includes("manifest.scope-missing")));
  test("exactly one of audience and on", () => {
    assert.ok(codes((m) => (kind(m, "thanks").approval.audience = "subject")).length > 0, "both");
    assert.ok(codes((m) => delete kind(m, "mail").approval.audience).length > 0, "neither");
  });
  test("the audience is a json field; card fields are the kind's own", () => {
    assert.ok(codes((m) => (kind(m, "mail").approval.audience = "subject")).length > 0);
    assert.ok(codes((m) => kind(m, "mail").approval.card.fields.push("nothing")).length > 0);
  });
  test("samples names a View in ui.json", () => {
    assert.ok(codes((m) => (kind(m, "mail").approval.card.samples = "missing")).length > 0);
    const ui = { contractVersion: "0.7", pages: [{ id: "s", title: "S", components: [{ type: "View", id: "missing", title: "S", source: "version" }] }] };
    const asQuery = (m: any) => (m.actions.find((a: { name: string }) => a.name === "version").kind = "query");
    assert.deepEqual(codes((m) => (asQuery(m), (kind(m, "mail").approval.card.samples = "missing")), ui), []);
  });
});

// ---------------------------------------------------------------------------
// On a kernel
// ---------------------------------------------------------------------------

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let staff: Session;
const clients: Client[] = [];

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner);
  marketer = await A.addUser(owner, "marketer", "m@example.test");
  staff = await A.addUser(owner, "staff", "s@example.test");
});

after(async () => {
  for (const c of clients) await c.close().catch(() => {});
  await k?.stop();
});

async function mcpAs(s: Session) {
  const t = await A.post("/mcp/tokens", { userId: s.user.id, label: `kinds-${s.user.role}` }, owner);
  assert.equal(t.status, 201, JSON.stringify(t.body));
  const c = new Client({ name: "opensignoff-test", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } } as never);
  await c.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
  clients.push(c);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { isError: r.isError === true, value: JSON.parse(r.content.map((x) => x.text).join("")) };
  };
}

// The probe plugin with the mail kinds and the automation kind, receiving
// form.sent and its own ping.
const plugin = (name: string, scopes: string[], version = "1.0.0"): Bundle =>
  bundle({
    name,
    version,
    scopes: [...scopes, "gate.publish", "crm.contacts.write", "events.emit", "events.subscribe"],
    events: { emits: [{ type: `${name}.ping`, description: "A ping." }], subscribes: ["form.sent", `${name}.ping`] },
    worker: probeWorker().replace("export default {\n  actions: {", `export default {\n  events: { "form.sent"() {}, "${name}.ping"() {} },\n  actions: {`),
    mail: scopes.includes("gate.send"),
    automation: scopes.includes("gate.send"),
  });

async function install(b: Bundle) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
}
async function stub(name: string, binding: string, method: string, args: unknown[] = []) {
  const res = await k.post(`/test/plugins/${name}/actions/call`, { input: { o: { binding, method, args } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.result as { ok: boolean; value?: any; error?: string };
}
async function stubOk(name: string, binding: string, method: string, args: unknown[] = []) {
  const r = await stub(name, binding, method, args);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.value;
}
const caller = (name: string) => (binding: string, method: string, args: unknown[]) => stubOk(name, binding, method, args);
async function approve(id: string) {
  const card = (await A.get(`/approvals/${id}`, owner)).body.approval;
  const r = await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest(card.payload) }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.approval;
}
const approveTest = async (id: string) => {
  const ok = await k.post(`/test/approvals/${id}/approve`, { userId: "owner-1" });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
};
const sendOf = async (id: string) => (await k.get(`/test/sends/${id}`)).body as { approval: any; sends: any[] };
const thanks = (to: string[]): Mail => ({ to, purpose: "transactional", subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks" });

describe("automations", () => {
  const p = "auto-probe";
  before(() => install(plugin(p, ["gate.send"])));

  test("an approved automation sends nothing outside a form.sent handler on its own page", async () => {
    const id = (await stubOk(p, "CRM", "upsertContact", [{ email: "auto@example.com" }])).contact.id;
    const item = await stubOk(p, "STORE", "save", [`${p}.thanks`, { name: "Thanks", data: { subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks" } }]);
    const t = await stubOk(p, "GATE", "ask", [{ item: item.id }]);
    const card = (await A.get(`/approvals/${t.approvalId}`, owner)).body.approval;
    assert.equal(card.payload.on, "form.sent");
    assert.equal(card.payload.recipients, 0);
    await approve(t.approvalId);
    const r = await stub(p, "GATE", "send", [{ under: item.id, to: id, subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks" }]);
    assert.equal(r.ok, false);
    assert.match(r.error!, /it sends only while handling a form\.sent event on this plugin's page/);
  });
});

describe("withdrawing an approval", () => {
  const p = "withdraw-probe";
  let contact: string;
  before(async () => {
    await install(plugin(p, ["gate.send"]));
    contact = (await stubOk(p, "CRM", "upsertContact", [{ email: "withdraw@example.com" }])).contact.id;
  });
  const active = async () => {
    const m = thanks([contact]);
    const t = await askMail(caller(p), p, m);
    await approve(t.approvalId);
    return t;
  };

  test("in the app: an Owner or a Marketer withdraws an active approval; Staff cannot; a pending one is not withdrawn this way", async () => {
    const t = await active();
    assert.equal((await A.post(`/approvals/${t.approvalId}/withdraw`, {}, staff)).status, 403);
    const w = await A.post(`/approvals/${t.approvalId}/withdraw`, {}, marketer);
    assert.equal(w.status, 200, JSON.stringify(w.body));
    assert.equal(w.body.approval.standing.state, "withdrawn");
    assert.equal((await A.post(`/approvals/${t.approvalId}/withdraw`, {}, owner)).status, 409, "it is no longer active");
    assert.match((await stub(p, "GATE", "send", [{ under: t.item, to: contact, subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks" }])).error!, /approval was withdrawn/);
    assert.equal((await stubOk(p, "GATE", "status", [t.item])).state, "withdrawn");
    const pending = await askMail(caller(p), p, thanks([contact]));
    assert.equal((await A.post(`/approvals/${pending.approvalId}/withdraw`, {}, owner)).status, 409);
  });

  test("over MCP: a Marketer withdraws; Staff cannot; list_approvals shows where it stands", async () => {
    const t = await active();
    const staffTool = await mcpAs(staff);
    assert.equal((await staffTool("withdraw_approval", { approvalId: t.approvalId })).isError, true);
    const tool = await mcpAs(marketer);
    const listed = (await tool("list_approvals", { state: "approved" })).value.approvals.find((a: { approvalId: string }) => a.approvalId === t.approvalId);
    assert.equal(listed.standing.state, "active");
    assert.equal((await tool("withdraw_approval", { approvalId: t.approvalId })).isError, false);
    assert.equal((await tool("get_approval", { approvalId: t.approvalId })).value.approval.standing.state, "withdrawn");
  });
});

describe("sending stops with the plugin's grant", () => {
  // Two recipients, a daily limit that lets one through: the second waits,
  // and is made due by a test route.
  async function waiting(name: string) {
    const ids: string[] = [];
    for (const e of ["a", "b"]) ids.push((await stubOk(name, "CRM", "upsertContact", [{ email: `${name}-${e}@example.com` }])).contact.id);
    const t = await askMail(caller(name), name, thanks(ids));
    await approve(t.approvalId);
    const sent = (await A.get("/settings/sending", owner)).body.sentToday as number;
    assert.equal((await A.post("/settings/sending", { dailyMessages: sent + 1 }, owner)).status, 200);
    const r = await sendMail(caller(name), t.item, thanks(ids));
    assert.deepEqual(Object.values(r).map((x) => x.status).sort(), ["queued", "sent"]);
    assert.equal((await A.post("/settings/sending", { dailyMessages: 1000 }, owner)).status, 200);
    return t.approvalId;
  }

  test("an upgrade that drops gate.send stops what is still queued", async () => {
    const p = "grant-probe";
    await install(plugin(p, ["gate.send"]));
    const id = await waiting(p);
    const up = await k.post(`/test/plugins/${p}/upgrade`, { bundle: plugin(p, [], "1.1.0") });
    assert.equal(up.status, 202, JSON.stringify(up.body));
    await approveTest(up.body.ticket.approvalId);
    // Ended by the upgrade itself, with no delivery run.
    const s = await sendOf(id);
    assert.equal(s.approval.state, "withdrawn");
    assert.deepEqual(s.sends.map((r) => r.status).sort(), ["cancelled", "sent"]);
    assert.match(s.sends.find((r) => r.status === "cancelled").reason, /no longer holds gate\.send/);
  });

  test("an upgrade that drops the kind, or its approval, ends the item's approval and cancels what is queued", async () => {
    // Without the approval on the kinds, keeping gate.send and the kinds.
    const noApproval = (name: string) => {
      const b = plugin(name, ["gate.send"], "1.1.0");
      const m = JSON.parse(b["manifest.json"]);
      for (const k of m.store.kinds) delete k.approval;
      b["manifest.json"] = JSON.stringify(m);
      return b;
    };
    // Without the kinds at all, keeping gate.send.
    const noKinds = (name: string) => {
      const b = plugin(name, ["gate.send"], "1.1.0");
      const m = JSON.parse(b["manifest.json"]);
      delete m.store;
      m.scopes = m.scopes.filter((s: string) => s !== "store.write");
      b["manifest.json"] = JSON.stringify(m);
      return b;
    };
    for (const [p, next] of [["undeclared-probe", noApproval], ["dropped-probe", noKinds]] as const) {
      await install(plugin(p, ["gate.send"]));
      const id = await waiting(p);
      const up = await k.post(`/test/plugins/${p}/upgrade`, { bundle: next(p) });
      assert.equal(up.status, 202, `${p}: ${JSON.stringify(up.body)}`);
      await approveTest(up.body.ticket.approvalId);
      const s = await sendOf(id);
      assert.equal(s.approval.state, "withdrawn", p);
      assert.match(s.approval.reason, /no longer declares .* with approval/, p);
      assert.deepEqual(s.sends.map((r) => r.status).sort(), ["cancelled", "sent"], p);
    }
  });

  test("an uninstall ends the plugin's approvals, its automation included, and its emails not yet sent", async () => {
    const p = "gone-probe";
    await install(plugin(p, ["gate.send"]));
    const auto = await stubOk(p, "STORE", "save", [`${p}.thanks`, { name: "Thanks", data: { subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks" } }]);
    const autoTicket = await stubOk(p, "GATE", "ask", [{ item: auto.id }]);
    await approve(autoTicket.approvalId);
    const id = await waiting(p);
    const u = await A.post(`/plugins/${p}/uninstall`, { deleteData: false }, owner);
    assert.equal(u.status, 202, JSON.stringify(u.body));
    await approveTest(u.body.ticket.approvalId);
    const s = await sendOf(id);
    assert.equal(s.approval.state, "withdrawn");
    assert.match(s.approval.reason, /was uninstalled/);
    assert.deepEqual(s.sends.map((r) => r.status).sort(), ["cancelled", "sent"]);
    assert.equal((await sendOf(autoTicket.approvalId)).approval.state, "withdrawn", "the automation ended");
  });
});

describe("a plugin's contact search", () => {
  test("matches only its own contact fields, and timeline entries only with crm.timeline.read", async () => {
    const own = "search-own";
    const other = "search-other";
    const fields = [{ name: "level", title: "Level", type: "text" }];
    await install(bundle({ name: other, scopes: ["crm.contacts.write", "crm.fields.write"], contactFields: fields }));
    await install(bundle({ name: own, scopes: ["crm.contacts.write", "crm.fields.write"], contactFields: fields }));
    const id = (await stubOk(own, "CRM", "upsertContact", [{ email: "searched@example.com" }])).contact.id;
    await stubOk(own, "CRM", "setContactFields", [id, { level: "gold" }]);
    assert.deepEqual((await stubOk(own, "CRM", "searchContacts", [{ fields: [{ field: `${own}.level`, is: "gold" }] }])).ids, [id]);
    assert.match((await stub(own, "CRM", "searchContacts", [{ fields: [{ field: `${other}.level`, is: "gold" }] }])).error!, /not one of this plugin's contact fields/);
    assert.match((await stub(own, "CRM", "searchContacts", [{ event: { kind: "form.sent" } }])).error!, /needs the scope crm\.timeline\.read/);
  });

  test("an audience that is a contact search is resolved with the plugin's own rights, at the ask", async () => {
    const p = "audience-probe";
    await install(plugin(p, ["gate.send"]));
    for (const e of ["x", "y"]) await stubOk(p, "CRM", "upsertContact", [{ email: `aud-${e}@example.com`, tags: ["aud"] }]);
    const item = await stubOk(p, "STORE", "save", [`${p}.notice`, { name: "To a tag", data: { subject: "Hi", html: "<p>Hi</p>", text: "Hi", to: { tags: ["aud"] } } }]);
    const t = await stubOk(p, "GATE", "ask", [{ item: item.id }]);
    assert.equal((await A.get(`/approvals/${t.approvalId}`, owner)).body.approval.payload.recipients, 2);
    // A contact tagged later is not in the approved audience.
    const later = (await stubOk(p, "CRM", "upsertContact", [{ email: "aud-z@example.com", tags: ["aud"] }])).contact.id;
    await approve(t.approvalId);
    assert.equal((await stubOk(p, "GATE", "status", [item.id])).unsent.length, 2);
    assert.match((await stub(p, "GATE", "send", [{ under: item.id, to: later, subject: "Hi", html: "<p>Hi</p>", text: "Hi" }])).error!, /not one this item was approved for/);
    const refused = await stubOk(p, "STORE", "save", [`${p}.notice`, { name: "Other fields", data: { subject: "Hi", html: "<p>Hi</p>", text: "Hi", to: { fields: [{ field: "search-own.level", is: "gold" }] } } }]);
    assert.match((await stub(p, "GATE", "ask", [{ item: refused.id }])).error!, /the audience search: .*not one of this plugin's contact fields/);
  });
});
