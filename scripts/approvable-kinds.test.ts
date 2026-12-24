// Approvable kinds (issue #244), the parts scripts/slim-core.test.ts does
// not drive end to end:
// - the validator: `approval` needs gate.send, known card fields, a samples
//   View in ui.json, exactly one of audience (a json field) or on, and
//   `on.event` is form.sent only, which the plugin subscribes to (PR #240
//   review: no event the plugin or the kernel raises can set an automation
//   off again and again), with its filter in a json field (issue #276);
// - an automation sends only while handling a form.sent that matches its
//   trigger;
// - issue #276: plugin B, holding forms.read, runs an automation on a post
//   from a page plugin A published; a post on another path does not fire
//   it; a plugin without forms.read never receives another plugin's posts,
//   while the publisher still receives its own; changing the trigger needs
//   a new approval;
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
  const base = () => bundle({ name: "mailer", scopes: ["gate.send", "gate.publish", "events.subscribe", "crm.contacts.read"], mail: true, automation: true, events: { subscribes: ["form.sent"] } });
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
  // Issue #308: any event of the trigger catalogue; a core event with no
  // trigger row, or a malformed event type, is refused.
  test("an automation answers only an event of the trigger catalogue", () => {
    assert.ok(codes((m) => (kind(m, "thanks").approval.on = { event: "crm.contact.deleted", filter: "trigger" })).includes("manifest.store"));
    assert.ok(codes((m) => (kind(m, "thanks").approval.on = { event: "Not An Event", filter: "trigger" })).length > 0);
  });
  test("an automation names its trigger: an object with the event and a json filter field, not the bare event", () => {
    assert.ok(codes((m) => (kind(m, "thanks").approval.on = "form.sent")).length > 0, "the bare event name");
    assert.ok(codes((m) => delete kind(m, "thanks").approval.on.filter).length > 0, "no filter");
    assert.ok(codes((m) => (kind(m, "thanks").approval.on.filter = "subject")).includes("manifest.store"), "a text field");
    assert.ok(codes((m) => (kind(m, "thanks").approval.on.filter = "nothing")).includes("manifest.store"), "no such field");
  });
  test("an automation needs form.sent in events.subscribes", () => assert.ok(codes((m) => (m.events.subscribes = [])).length > 0));
  test("subscribing to form.sent needs gate.publish (its own pages) or forms.read with crm.contacts.read", () => {
    const sub = (scopes: string[]) => validateBundle(bundle({ name: "listener", scopes: ["events.subscribe", ...scopes], events: { subscribes: ["form.sent"] } })).errors.map((e) => e.code);
    assert.ok(sub([]).includes("manifest.scope-missing"));
    assert.ok(sub(["forms.read"]).includes("manifest.scope-missing"), "forms.read alone lacks the contact read scope");
    assert.deepEqual(sub(["forms.read", "crm.contacts.read"]), []);
    assert.deepEqual(sub(["gate.publish"]), []);
  });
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

  test("an approved automation sends nothing outside a form.sent handler", async () => {
    const id = (await stubOk(p, "CRM", "upsertContact", [{ email: "auto@example.com" }])).contact.id;
    const item = await stubOk(p, "STORE", "save", [`${p}.thanks`, { name: "Thanks", data: { subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks", trigger: "*" } }]);
    const t = await stubOk(p, "GATE", "ask", [{ item: item.id }]);
    const card = (await A.get(`/approvals/${t.approvalId}`, owner)).body.approval;
    assert.deepEqual(card.payload.on, { event: "form.sent", filter: "*", plugin: p });
    assert.equal(card.payload.recipients, 0);
    await approve(t.approvalId);
    assert.deepEqual((await stubOk(p, "GATE", "status", [item.id])).on, { event: "form.sent", filter: "*", plugin: p });
    const r = await stub(p, "GATE", "send", [{ under: item.id, to: id, subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks" }]);
    assert.equal(r.ok, false);
    assert.match(r.error!, /this item sends only when its trigger fires: while handling a form\.sent event that matches its trigger/);
  });

  test("the ask refuses a trigger that is empty, of another shape, or names a path with no live page", async () => {
    const ask = async (trigger: unknown) => {
      const item = await stubOk(p, "STORE", "save", [`${p}.thanks`, { name: `T ${Math.random()}`, data: { subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks", trigger } }]);
      return (await stub(p, "GATE", "ask", [{ item: item.id }])).error ?? "";
    };
    for (const bad of [[], [1], { path: "/x" }, "spring"]) assert.match(await ask(bad), /trigger/, JSON.stringify(bad));
    assert.match(await ask("/no-such-page"), /no page is live at \/no-such-page/);
    assert.match(await ask(Array.from({ length: 21 }, (_, i) => `/p${i}`)), /the limit is 20/);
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

  // Issue #324: the thing's screen reads where its latest approval stands,
  // the state only, and a kind without approval gets nothing.
  test("GET /api/store/:kind/:id answers the item's latest approval state, and its ticket id while it waits or stands (issue #447)", async () => {
    const kind = `${p}.notice`;
    const item = await stubOk(p, "STORE", "save", [kind, { name: "Never asked", data: { subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks", to: [contact] } }]);
    const read = async (id: string) => (await A.get(`/store/${kind}/${id}`, owner)).body;
    assert.equal((await read(item.id)).approval, null, "never asked");
    const t = await askMail(caller(p), p, thanks([contact]));
    assert.deepEqual((await read(t.item)).approval, { state: "pending", approvalId: t.approvalId });
    await approve(t.approvalId);
    assert.deepEqual((await read(t.item)).approval, { state: "active", approvalId: t.approvalId });
    assert.equal((await A.post(`/approvals/${t.approvalId}/withdraw`, {}, owner)).status, 200);
    assert.deepEqual((await read(t.item)).approval, { state: "withdrawn" });
    // Asked again: the newest approval is the one shown.
    const again = await stubOk(p, "GATE", "ask", [{ item: t.item }]);
    assert.ok(again.approvalId);
    assert.deepEqual((await read(t.item)).approval, { state: "pending", approvalId: again.approvalId });
    // Staff did not ask for it and cannot open it: the state, never the id.
    assert.equal((await A.get(`/approvals/${again.approvalId}`, staff)).status, 404);
    assert.deepEqual((await A.get(`/store/${kind}/${t.item}`, staff)).body.approval, { state: "pending" });
  });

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
      assert.deepEqual((await A.get(`/approvals/${up.body.ticket.approvalId}`, owner)).body.approval.payload.sendApprovals, { stay: 0, end: 1 }, `${p}: the upgrade card says what ends`);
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
    const auto = await stubOk(p, "STORE", "save", [`${p}.thanks`, { name: "Thanks", data: { subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks", trigger: "*" } }]);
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
  test("matches declared contact fields across plugins (with crm.contacts.read), and timeline entries only with crm.timeline.read", async () => {
    const own = "search-own";
    const other = "search-other";
    const fields = [{ name: "level", title: "Level", type: "text" }];
    await install(bundle({ name: other, scopes: ["crm.contacts.write", "crm.fields.write"], contactFields: fields }));
    await install(bundle({ name: own, scopes: ["crm.contacts.write", "crm.fields.write"], contactFields: fields }));
    const id = (await stubOk(own, "CRM", "upsertContact", [{ email: "searched@example.com" }])).contact.id;
    await stubOk(own, "CRM", "setContactFields", [id, { level: "gold" }]);
    await stubOk(other, "CRM", "setContactFields", [id, { level: "vip" }]);
    assert.deepEqual((await stubOk(own, "CRM", "searchContacts", [{ fields: [{ field: `${own}.level`, is: "gold" }] }])).ids, [id]);
    assert.deepEqual((await stubOk(own, "CRM", "searchContacts", [{ fields: [{ field: `${other}.level`, is: "vip" }] }])).ids, [id]);
    assert.match((await stub(own, "CRM", "searchContacts", [{ fields: [{ field: `${other}.nope`, is: "vip" }] }])).error!, /no installed plugin declares the contact field/);
    assert.match((await stub(own, "CRM", "searchContacts", [{ event: { kind: "form.sent" } }])).error!, /needs the scope crm\.timeline\.read/);
  });

  test("an audience that is a contact search is resolved with the plugin's own rights, at the ask", async () => {
    const p = "audience-probe";
    await install(plugin(p, ["gate.send"]));
    for (const e of ["x", "y"]) await stubOk(p, "CRM", "upsertContact", [{ email: `aud-${e}@example.com`, tags: ["aud"] }]);
    const item = await stubOk(p, "STORE", "save", [`${p}.notice`, { name: "To a tag", data: { subject: "Hi", html: "<p>Hi</p>", text: "Hi", to: { tags: ["aud"] } } }]);
    const t = await stubOk(p, "GATE", "ask", [{ item: item.id }]);
    const card = (await A.get(`/approvals/${t.approvalId}`, owner)).body.approval.payload;
    assert.equal(card.recipients, 2);
    assert.deepEqual(card.search, { tags: ["aud"] }, "the card shows the search, though card.fields does not list the audience");
    // A contact tagged later is not in the approved audience.
    const later = (await stubOk(p, "CRM", "upsertContact", [{ email: "aud-z@example.com", tags: ["aud"] }])).contact.id;
    await approve(t.approvalId);
    assert.equal((await stubOk(p, "GATE", "status", [item.id])).unsent.length, 2);
    assert.match((await stub(p, "GATE", "send", [{ under: item.id, to: later, subject: "Hi", html: "<p>Hi</p>", text: "Hi" }])).error!, /not one this item was approved for/);
    // A cross-plugin contact field works in audience search (with crm.contacts.read); an undeclared field is refused.
    const cross = await stubOk(p, "STORE", "save", [`${p}.notice`, { name: "Other fields", data: { subject: "Hi", html: "<p>Hi</p>", text: "Hi", to: { fields: [{ field: "search-own.level", is: "gold" }] } } }]);
    const tCross = await stubOk(p, "GATE", "ask", [{ item: cross.id }]);
    assert.equal((await A.get(`/approvals/${tCross.approvalId}`, owner)).body.approval.payload.recipients, 1);
    const refused = await stubOk(p, "STORE", "save", [`${p}.notice`, { name: "Bad field", data: { subject: "Hi", html: "<p>Hi</p>", text: "Hi", to: { fields: [{ field: "search-own.nope", is: "gold" }] } } }]);
    assert.match((await stub(p, "GATE", "ask", [{ item: refused.id }])).error!, /the audience search: .*no installed plugin declares the contact field/);
  });
});

describe("once per contact counts only what went (PR #253 review)", () => {
  const mail = { subject: "Hello", html: "<p>Hello</p>", text: "Hello" };
  const contactIn = async (p: string, e: string) => (await stubOk(p, "CRM", "upsertContact", [{ email: `${p}-${e}@example.com` }])).contact.id as string;
  const sendTo = (p: string, item: string, to: string) => stub(p, "GATE", "send", [{ under: item, to, ...mail }]);

  test("(a) an edit cancels what waits on the daily limit; after re-approval those emails go, and nobody gets two", async () => {
    const p = "once-edit";
    await install(plugin(p, ["gate.send"]));
    const ids = [await contactIn(p, "a"), await contactIn(p, "b")];
    const t = await askMail(caller(p), p, thanks(ids));
    await approve(t.approvalId);
    const sent = (await A.get("/settings/sending", owner)).body.sentToday as number;
    assert.equal((await A.post("/settings/sending", { dailyMessages: sent + 1 }, owner)).status, 200);
    const first = await sendMail(caller(p), t.item, thanks(ids));
    assert.deepEqual(Object.values(first).map((x) => x.status).sort(), ["queued", "sent"]);
    const waited = Object.keys(first).find((id) => first[id].status === "queued")!;
    assert.equal((await A.post("/settings/sending", { dailyMessages: 1000 }, owner)).status, 200);
    // The edit ends the approval and cancels the queued email.
    await stubOk(p, "STORE", "save", [`${p}.notice`, { id: t.item, name: "Thanks, edited", data: { subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks", to: ids } }]);
    assert.deepEqual((await sendOf(t.approvalId)).sends.map((r) => r.status).sort(), ["cancelled", "sent"]);
    // Asked and approved again: the cancelled one is unsent again; the sent one is not.
    const again = await stubOk(p, "GATE", "ask", [{ item: t.item }]);
    await approve(again.approvalId);
    assert.deepEqual((await stubOk(p, "GATE", "status", [t.item])).unsent, [waited]);
    const second = await sendMail(caller(p), t.item, thanks(ids));
    assert.deepEqual(Object.keys(second), [waited]);
    assert.equal(second[waited].status, "sent");
  });

  test("(c) a changed business address refuses the send before anything is recorded; once it is back, the email goes", async () => {
    const p = "once-business";
    await install(plugin(p, ["gate.send"]));
    const id = await contactIn(p, "a");
    const t = await askMail(caller(p), p, thanks([id]));
    await approve(t.approvalId);
    assert.equal((await A.post("/settings/business", { name: "Example Studio", address: "2 Other St, Example City" }, owner)).status, 200);
    const r = await sendTo(p, t.item, id);
    assert.equal(r.ok, false);
    assert.match(r.error!, /business name or address in Settings changed/);
    assert.deepEqual((await sendOf(t.approvalId)).sends, [], "no row was used");
    await setBusiness(A, owner);
    assert.equal((await stubOk(p, "GATE", "send", [{ under: t.item, to: id, ...mail }])).status, "sent");
  });

  test("a failed email frees the contact: sent again once the channel works", async () => {
    const p = "once-failed";
    await install(plugin(p, ["gate.send"]));
    const id = await contactIn(p, "a");
    const t = await askMail(caller(p), p, thanks([id]));
    await approve(t.approvalId);
    await k.post("/test/fake-core/channel-fails", { on: true });
    try {
      assert.equal((await stubOk(p, "GATE", "send", [{ under: t.item, to: id, ...mail }])).status, "failed");
    } finally {
      await k.post("/test/fake-core/channel-fails", { on: false });
    }
    assert.deepEqual((await stubOk(p, "GATE", "status", [t.item])).unsent, [id]);
    assert.equal((await stubOk(p, "GATE", "send", [{ under: t.item, to: id, ...mail }])).status, "sent");
    const r = await sendTo(p, t.item, id);
    assert.match(r.error!, /already sent to this contact/);
  });

  test("a marketing email skipped for no consent goes once the person opts in", async () => {
    const p = "once-optin";
    await install(plugin(p, ["gate.send"]));
    const id = await contactIn(p, "a");
    const t = await askMail(caller(p), p, { ...thanks([id]), purpose: "marketing" });
    await approve(t.approvalId);
    const skipped = await stubOk(p, "GATE", "send", [{ under: t.item, to: id, ...mail }]);
    assert.equal(skipped.status, "skipped");
    assert.match(skipped.reason, /consent/);
    assert.equal((await A.post(`/contacts/${id}/consent`, { channel: "email", basis: "express" }, owner)).status, 200);
    assert.equal((await stubOk(p, "GATE", "send", [{ under: t.item, to: id, ...mail }])).status, "sent");
  });

  test("two sends to one contact at the same moment: one goes", async () => {
    const p = "once-race";
    await install(plugin(p, ["gate.send"]));
    const id = await contactIn(p, "a");
    const t = await askMail(caller(p), p, thanks([id]));
    await approve(t.approvalId);
    const both = await Promise.all([sendTo(p, t.item, id), sendTo(p, t.item, id)]);
    assert.equal(both.filter((r) => r.ok).length, 1, JSON.stringify(both));
    assert.match(both.find((r) => !r.ok)!.error!, /already sent to this contact, or is waiting to go/);
    assert.equal((await sendOf(t.approvalId)).sends.length, 1);
  });
});

// Issue #412: a send that answered "queued" settles later; the plugin that
// made it reads how it ended, and no other plugin can.
describe("GATE.sendStatus: how a plugin's own send ended", () => {
  test("a queued send reads queued with when it goes, then cancelled with the kernel's reason once the item changes; a sent one reads sent", async () => {
    const p = "status-own";
    const other = "status-other";
    await install(plugin(p, ["gate.send"]));
    await install(plugin(other, ["gate.send"]));
    const ids = [(await stubOk(p, "CRM", "upsertContact", [{ email: `${p}-a@example.com` }])).contact.id, (await stubOk(p, "CRM", "upsertContact", [{ email: `${p}-b@example.com` }])).contact.id];
    const t = await askMail(caller(p), p, thanks(ids));
    await approve(t.approvalId);
    const sentToday = (await A.get("/settings/sending", owner)).body.sentToday as number;
    assert.equal((await A.post("/settings/sending", { dailyMessages: sentToday + 1 }, owner)).status, 200);
    let first: Record<string, { status: string; sendId: string }>;
    try {
      first = await sendMail(caller(p), t.item, thanks(ids));
    } finally {
      assert.equal((await A.post("/settings/sending", { dailyMessages: 1000 }, owner)).status, 200);
    }
    const sent = Object.values(first).find((x) => x.status === "sent")!;
    const queued = Object.values(first).find((x) => x.status === "queued")!;
    assert.ok(sent && queued, JSON.stringify(first));
    const waiting = await stubOk(p, "GATE", "sendStatus", [queued.sendId]);
    assert.equal(waiting.sendId, queued.sendId);
    assert.equal(waiting.status, "queued");
    assert.match(waiting.reason, /daily sending limit/);
    assert.equal(waiting.at, undefined, "not settled yet");
    const went = await stubOk(p, "GATE", "sendStatus", [sent.sendId]);
    assert.equal(went.status, "sent");
    assert.equal(typeof went.at, "string");
    assert.deepEqual(Object.keys(went).sort(), ["at", "sendId", "status"], "never the address or the contact");
    // The edit ends the approval and the kernel cancels the queued email.
    await stubOk(p, "STORE", "save", [`${p}.notice`, { id: t.item, name: "Hello, edited", data: { subject: "Hello", html: "<p>Hello</p>", text: "Hello", to: ids } }]);
    const ended = await stubOk(p, "GATE", "sendStatus", [queued.sendId]);
    assert.equal(ended.status, "cancelled");
    assert.equal(typeof ended.reason, "string");
    assert.equal(typeof ended.at, "string");
    // Negative: another plugin, even one holding gate.send, reads nothing of it,
    // the same answer as for an id never made.
    assert.equal(await stubOk(other, "GATE", "sendStatus", [queued.sendId]), null);
    assert.equal(await stubOk(other, "GATE", "sendStatus", [sent.sendId]), null);
    assert.equal(await stubOk(p, "GATE", "sendStatus", [crypto.randomUUID()]), null);
    const badId = await stub(p, "GATE", "sendStatus", [42]);
    assert.equal(badId.ok, false);
    assert.match(badId.error!, /sendId must be/);
  });

  test("negative: a plugin without gate.send has no sendStatus", async () => {
    const p = "status-none";
    await install(plugin(p, []));
    const r = await stub(p, "GATE", "sendStatus", [crypto.randomUUID()]);
    assert.equal(r.ok, false);
  });
});

describe("what a send is refused under", () => {
  test("plugin B cannot send under plugin A's item", async () => {
    const a = "owner-a";
    const b = "other-b";
    await install(plugin(a, ["gate.send"]));
    await install(plugin(b, ["gate.send"]));
    const id = (await stubOk(a, "CRM", "upsertContact", [{ email: "shared@example.com" }])).contact.id;
    const t = await askMail(caller(a), a, thanks([id]));
    await approve(t.approvalId);
    const r = await stub(b, "GATE", "send", [{ under: t.item, to: id, subject: "x", html: "<p>x</p>", text: "x" }]);
    assert.equal(r.ok, false);
    assert.match(r.error!, /not one of plugin other-b's kinds/);
    assert.match((await stub(b, "GATE", "status", [t.item])).value === null ? "null" : "seen", /null/, "nor read its approval");
  });

  test("a kind without approval: nothing can be asked for or sent under its items", async () => {
    const p = "plain-kind";
    const b = plugin(p, ["gate.send"]);
    const m = JSON.parse(b["manifest.json"]);
    delete m.store.kinds.find((x: { name: string }) => x.name === "notice").approval;
    b["manifest.json"] = JSON.stringify(m);
    await install(b);
    const id = (await stubOk(p, "CRM", "upsertContact", [{ email: "plain@example.com" }])).contact.id;
    const item = await stubOk(p, "STORE", "save", [`${p}.notice`, { name: "Plain", data: { subject: "x", html: "<p>x</p>", text: "x", to: [id] } }]);
    assert.match((await stub(p, "GATE", "ask", [{ item: item.id }])).error!, /does not declare approval/);
    assert.match((await stub(p, "GATE", "send", [{ under: item.id, to: id, subject: "x", html: "<p>x</p>", text: "x" }])).error!, /does not declare approval/);
  });
});

describe("the ask and the card", () => {
  test("an audience id whose contact no longer exists is skipped and counted, not a failure", async () => {
    const p = "gone-contact";
    await install(plugin(p, ["gate.send"]));
    const id = (await stubOk(p, "CRM", "upsertContact", [{ email: "kept@example.com" }])).contact.id;
    const t = await askMail(caller(p), p, thanks([id, "no-such-contact"]));
    const card = (await A.get(`/approvals/${t.approvalId}`, owner)).body.approval.payload;
    assert.equal(card.recipients, 1);
    assert.equal(card.missing, 1);
    assert.equal(card.search, null);
  });

  // A plugin whose samples View tries every write and says which were refused.
  const samplesProbe = (p: string, ui: unknown): Bundle => {
    const b = plugin(p, ["gate.send"]);
    const m = JSON.parse(b["manifest.json"]);
    m.actions.push({ name: "samples", kind: "query", description: "Samples.", inputSchema: { type: "object", properties: { id: { type: "string" } }, additionalProperties: false } });
    m.store.kinds.find((x: { name: string }) => x.name === "notice").approval.card.samples = "samples";
    b["manifest.json"] = JSON.stringify(m);
    b["ui.json"] = JSON.stringify(ui);
    b["worker.ts"] = b["worker.ts"].replace(
      "  actions: {",
      `  actions: {
    async samples(input: { id?: string }, ctx: Ctx) {
      const tries: Record<string, () => unknown> = {
        "GATE.send": () => ctx.env.GATE.send({ under: input.id, to: "x", subject: "x", html: "<p>x</p>", text: "x" }),
        "GATE.ask": () => ctx.env.GATE.ask({ item: input.id }),
        "GATE.status": () => ctx.env.GATE.status(input.id),
        "GATE.sendStatus": () => ctx.env.GATE.sendStatus("no-such-send"),
        "STORE.save": () => ctx.env.STORE.save("${p}.notice", { name: "sneaky", data: { subject: "x", html: "<p>x</p>", text: "x", to: [] } }),
        "STORE.get": () => ctx.env.STORE.get("${p}.notice", input.id),
        "EVENTS.emit": () => ctx.env.EVENTS.emit("${p}.ping", {}),
        "CRM.upsertContact": () => ctx.env.CRM.upsertContact({ email: "sneaky@example.com" }),
      };
      const out: string[] = [];
      for (const [name, fn] of Object.entries(tries)) out.push(name + "=" + ((await attempt(fn)).ok ? "ok" : "refused"));
      return { html: "<p>" + out.join(" ") + "</p>" };
    },`,
    );
    return b;
  };
  const SAMPLES_VIEW = { type: "View", id: "samples", title: "Samples", source: "samples" };
  const readOnlySamples = async (p: string, b: Bundle, paths: (approvalId: string) => string[]) => {
    assert.deepEqual(validateBundle(b).errors, []);
    await install(b);
    const id = (await stubOk(p, "CRM", "upsertContact", [{ email: "samples@example.com" }])).contact.id;
    const t = await askMail(caller(p), p, thanks([id]));
    for (const path of paths(t.approvalId)) {
      const res = await fetch(new URL(path, k.url), { headers: { cookie: owner.cookie } });
      assert.equal(res.status, 200, path);
      const html = await res.text();
      for (const ok of ["GATE.status", "GATE.sendStatus", "STORE.get"]) assert.match(html, new RegExp(`${ok.replace(".", "\\.")}=ok`), html);
      for (const no of ["GATE.send", "GATE.ask", "STORE.save", "EVENTS.emit", "CRM.upsertContact"]) assert.match(html, new RegExp(`${no.replace(".", "\\.")}=refused`), `${path}: ${html}`);
    }
    assert.equal((await stubOk(p, "STORE", "list", [`${p}.notice`])).things.length, 1, "no thing was saved");
    assert.equal((await stubOk(p, "CRM", "findContacts", [{ email: "sneaky@example.com" }])).contacts?.length ?? 0, 0);
  };

  test("the samples View runs read-only: no GATE.send or ask, no store writes, no emits; GATE.status, GATE.sendStatus (issue #412) and reads work", async () => {
    const p = "samples-probe";
    await readOnlySamples(p, samplesProbe(p, { contractVersion: "0.7", pages: [{ id: "look", title: "Look", components: [SAMPLES_VIEW] }] }), (id) => [`/api/approvals/${id}/samples`]);
  });

  // Issue #467: a samples View in the components list is served from there,
  // and runs read-only from the plugin's view route too, as a slot does.
  test("a samples View in the components list: no pages, served to the card and read-only wherever it is drawn", async () => {
    const p = "samples-listed";
    await readOnlySamples(p, samplesProbe(p, { contractVersion: "0.7", pages: [], components: [SAMPLES_VIEW] }), (id) => [`/api/approvals/${id}/samples`, `/api/plugins/${p}/views/samples`]);
  });
});
