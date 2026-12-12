// Standing rules and what stops a send (PR #240 review):
// - a rule answers only form.sent, so no event the plugin or the kernel
//   raises can set it off again and again;
// - an Owner or a Marketer switches an active rule off, in the app and over
//   MCP; Staff cannot;
// - an approved send stops when its plugin no longer holds gate.send, and an
//   uninstall ends the plugin's rules and its sends not yet sent.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Bundle } from "../contract/v0/validate.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, probeWorker, setBusiness, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let staff: Session;
let mcp: Client;

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner);
  marketer = await A.addUser(owner, "marketer", "m@example.test");
  staff = await A.addUser(owner, "staff", "s@example.test");
  const t = await A.post("/mcp/tokens", { userId: marketer.user.id, label: "rules" }, owner);
  assert.equal(t.status, 201, JSON.stringify(t.body));
  mcp = new Client({ name: "opensignoff-test", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } } as never);
  await mcp.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
});

after(async () => {
  await mcp?.close().catch(() => {});
  await k?.stop();
});

// The probe plugin, also receiving form.sent.
const plugin = (name: string, scopes: string[], version = "1.0.0"): Bundle =>
  bundle({
    name,
    version,
    scopes: [...scopes, "gate.publish", "crm.contacts.write", "events.emit", "events.subscribe"],
    events: { emits: [{ type: `${name}.ping`, description: "A ping." }], subscribes: ["form.sent", `${name}.ping`] },
    worker: probeWorker().replace("export default {\n  actions: {", `export default {\n  events: { "form.sent"() {}, "${name}.ping"() {} },\n  actions: {`),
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
async function approve(id: string) {
  const card = (await A.get(`/approvals/${id}`, owner)).body.approval;
  const r = await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest(card.payload) }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.approval;
}
const thanks = { purpose: "transactional", subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks" };
const sendOf = async (id: string) => (await k.get(`/test/sends/${id}`)).body as { send: any; recipients: any[] };
async function tool(name: string, args: Record<string, unknown> = {}) {
  const r = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { isError: r.isError === true, value: JSON.parse(r.content.map((c) => c.text).join("")) };
}

describe("standing rules", () => {
  const p = "rules-probe";
  before(() => install(plugin(p, ["gate.send"])));

  test("a rule on any event other than form.sent is refused", async () => {
    for (const on of [`${p}.ping`, "crm.timeline.appended", "crm.contact.deleted"]) {
      const r = await stub(p, "GATE", "rule", [{ on, send: thanks }]);
      assert.equal(r.ok, false, on);
      assert.match(r.error!, /on must be form\.sent/);
    }
  });

  test("an Owner or a Marketer switches an active rule off, in the app and over MCP; Staff cannot", async () => {
    const one = (await stubOk(p, "GATE", "rule", [{ on: "form.sent", send: thanks }])).approvalId as string;
    await approve(one);
    assert.deepEqual((await A.get("/rules", staff)).body.rules.map((r: { id: string }) => r.id), [one]);
    assert.equal((await A.post(`/rules/${one}/stop`, {}, staff)).status, 403);
    assert.equal((await A.post(`/rules/${one}/stop`, {}, marketer)).status, 200);
    assert.equal((await stubOk(p, "GATE", "ruleStatus", [one])).state, "stopped");
    assert.equal((await A.post(`/rules/${one}/stop`, {}, owner)).status, 404, "it is no longer active");

    const two = (await stubOk(p, "GATE", "rule", [{ on: "form.sent", send: { ...thanks, subject: "Thanks again" } }])).approvalId as string;
    await approve(two);
    const listed = await tool("list_rules");
    assert.deepEqual(listed.value.rules.map((r: { id: string }) => r.id), [two]);
    assert.equal((await tool("stop_rule", { ruleId: two })).isError, false);
    assert.equal((await stubOk(p, "GATE", "ruleStatus", [two])).state, "stopped");
    assert.equal((await tool("stop_rule", { ruleId: two })).value.error.code, "rule.unknown");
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
});

describe("a send stops with its plugin's grant", () => {
  // Two recipients, a daily limit that lets one through: the second waits,
  // and is made due by a test route.
  async function waitingSend(name: string) {
    const ids: string[] = [];
    for (const e of ["a", "b"]) ids.push((await stubOk(name, "CRM", "upsertContact", [{ email: `${name}-${e}@example.com` }])).contact.id);
    const sent = (await A.get("/settings/sending", owner)).body.sentToday as number;
    assert.equal((await A.post("/settings/sending", { dailyMessages: sent + 1 }, owner)).status, 200);
    const id = (await stubOk(name, "GATE", "send", [{ to: ids, ...thanks }])).approvalId as string;
    await approve(id);
    const s = await sendOf(id);
    assert.deepEqual(s.recipients.map((r) => r.status).sort(), ["queued", "sent"]);
    assert.equal((await A.post("/settings/sending", { dailyMessages: 1000 }, owner)).status, 200);
    return id;
  }

  const approveTest = async (id: string) => {
    const ok = await k.post(`/test/approvals/${id}/approve`, { userId: "owner-1" });
    assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
  };

  test("an upgrade that drops gate.send stops what is still queued", async () => {
    const p = "grant-probe";
    await install(plugin(p, ["gate.send"]));
    const id = await waitingSend(p);
    const up = await k.post(`/test/plugins/${p}/upgrade`, { bundle: plugin(p, [], "1.1.0") });
    assert.equal(up.status, 202, JSON.stringify(up.body));
    await approveTest(up.body.ticket.approvalId);
    assert.equal((await k.post(`/test/sends/${id}/due`, {})).body.changed, 1);
    await k.post("/test/sends/run", {});
    const s = await sendOf(id);
    assert.equal(s.send.state, "stopped");
    assert.deepEqual(s.recipients.map((r) => r.status).sort(), ["cancelled", "sent"]);
    assert.match(s.send.reason, /no longer holds gate\.send/);
  });

  test("an uninstall ends the plugin's rules and its sends not yet sent", async () => {
    const p = "gone-probe";
    await install(plugin(p, ["gate.send"]));
    const rule = (await stubOk(p, "GATE", "rule", [{ on: "form.sent", send: thanks }])).approvalId as string;
    await approve(rule);
    const id = await waitingSend(p);
    const u = await A.post(`/plugins/${p}/uninstall`, { deleteData: false }, owner);
    assert.equal(u.status, 202, JSON.stringify(u.body));
    await approveTest(u.body.ticket.approvalId);
    const s = await sendOf(id);
    assert.equal(s.send.state, "withdrawn");
    assert.deepEqual(s.recipients.map((r) => r.status).sort(), ["cancelled", "sent"]);
    assert.ok(!(await A.get("/rules", owner)).body.rules.some((r: { id: string }) => r.id === rule), "the rule ended");
  });
});
