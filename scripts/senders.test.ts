// Sender identities per channel (issue #258, docs/kernel.md section 23):
// - the validator: approval.sender names one of the kind's text fields;
// - an Owner adds a second email identity through an approval (a Marketer
//   may ask, only an Owner decides);
// - a campaign item that names it is approved with the sender on the card,
//   and sends from it; a send with another sender is refused;
// - an identity limited to one user is refused on another user's item, and
//   on an item a plugin made;
// - an item with no sender uses the default, shown on the card, and a
//   change to the default stops what was approved with the old one;
// - list_senders over MCP gives the identities the caller may use.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { validateBundle, type Bundle } from "../contract/v0/validate.ts";
import { approvalProblems } from "../src/shell/approvals.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, setBusiness, type Session } from "./kit.ts";

const P = "sender-probe";
const DEFAULT = "hello@example.com";
const SARA = "sara@example.com";
const TEAM = "team@example.com";

// The probe's marketing kind "mail", with a text field "from" named as its
// sender field.
function withSender(b: Bundle): Bundle {
  const m = JSON.parse(b["manifest.json"]);
  const mail = m.store.kinds.find((k: { name: string }) => k.name === "mail");
  mail.fields.push({ name: "from", title: "From", type: "text" });
  mail.approval.sender = "from";
  mail.approval.purpose = "transactional";
  b["manifest.json"] = JSON.stringify(m);
  return b;
}
const probe = () => withSender(bundle({ name: P, scopes: ["gate.send", "crm.contacts.write"], mail: true }));

describe("the validator", () => {
  const codes = (change: (m: any) => void) => {
    const b = probe();
    const m = JSON.parse(b["manifest.json"]);
    change(m.store.kinds.find((k: { name: string }) => k.name === "mail").approval);
    b["manifest.json"] = JSON.stringify(m);
    return validateBundle(b).errors.map((e) => e.code);
  };
  test("a kind's sender names one of its text fields", () => {
    assert.deepEqual(codes(() => {}), []);
    assert.ok(codes((a) => (a.sender = "to")).length > 0, "a json field");
    assert.ok(codes((a) => (a.sender = "nothing")).length > 0, "no such field");
  });
});

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let sara: Session;
let staff: Session;
let contact: string;
const clients: Client[] = [];

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner);
  marketer = await A.addUser(owner, "marketer", "m@example.test");
  sara = await A.addUser(owner, "marketer", "sara@example.test");
  staff = await A.addUser(owner, "staff", "s@example.test");
  assert.equal((await A.post("/settings/email", { fromAddress: DEFAULT, fromName: "Example Studio" }, owner)).status, 200);
  const res = await k.post("/test/plugins/install", { bundle: probe() });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  await approveTest(res.body.ticket.approvalId);
  contact = (await stubOk("CRM", "upsertContact", [{ email: "reader@example.com" }])).contact.id;
});

after(async () => {
  for (const c of clients) await c.close().catch(() => {});
  await k?.stop();
});

async function approveTest(id: string) {
  const ok = await k.post(`/test/approvals/${id}/approve`, { userId: "owner-1" });
}
async function stub(binding: string, method: string, args: unknown[] = []) {
  const res = await k.post(`/test/plugins/${P}/actions/call`, { input: { o: { binding, method, args } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.result as { ok: boolean; value?: any; error?: string };
}
async function stubOk(binding: string, method: string, args: unknown[] = []) {
  const r = await stub(binding, method, args);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.value;
}
const card = async (id: string, as: Session = owner) => (await A.get(`/approvals/${id}`, as)).body.approval;
async function decide(id: string, as: Session = owner) {
  const c = await card(id, as);
  return A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest(c.payload) }, as);
}
// An item of the mail kind, made in the app by `as`.
async function itemBy(as: Session, name: string, from?: string): Promise<string> {
  const r = await A.post(`/store/${P}.mail`, { name, data: { subject: name, html: `<p>${name}</p>`, text: name, to: [contact], ...(from !== undefined ? { from } : {}) } }, as);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.thing.id;
}
const mail = (item: string, extra: Record<string, unknown> = {}) => ({ under: item, to: contact, subject: "Hi", html: "<p>Hi</p>", text: "Hi", ...extra });
const outbound = async (approvalId: string) => ((await k.get(`/test/fake-core/log?plugin=${P}`)).body.entries as any[]).filter((e) => e.binding === "OUTBOUND" && e.args?.[0]?.approvalId === approvalId);

async function addSender(input: Record<string, unknown>, asker: Session = owner) {
  const r = await A.post("/senders", input, asker);
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const c = await card(r.body.ticket.approvalId);
  assert.equal(c.payload.kind, "sender_add");
  assert.deepEqual(approvalProblems(c), [], "the shell offers Approve");
  const ok = await decide(r.body.ticket.approvalId);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  return c;
}

describe("sender identities", () => {
  test("an Owner adds a second email identity through an approval; a Marketer may ask but not decide; Staff may not ask", async () => {
    assert.equal((await A.post("/senders", { address: SARA }, staff)).status, 403);
    assert.equal((await A.post("/senders", { address: "not an address" }, owner)).status, 400);
    assert.equal((await A.post("/senders", { address: DEFAULT }, owner)).status, 400, "the default is already one");
    const asked = await A.post("/senders", { address: SARA, name: "Sara", replyTo: "replies@example.com", users: [sara.user.id] }, marketer);
    assert.equal(asked.status, 202, JSON.stringify(asked.body));
    const id = asked.body.ticket.approvalId;
    assert.equal((await A.post("/senders", { address: SARA }, owner)).status, 400, "already waiting");
    assert.equal((await A.get("/senders", owner)).body.senders.length, 1, "not added before the yes");
    assert.equal((await decide(id, marketer)).status, 404, "a Marketer does not decide a sender");
    const c = await card(id);
    assert.equal(c.payload.address, SARA);
    assert.deepEqual(c.payload.users, [{ id: sara.user.id, email: "sara@example.test" }]);
    assert.equal(c.payload.domain, "example.com");
    assert.match(c.payload.checkedText, /cannot ask Cloudflare Email Service/);
    assert.deepEqual(approvalProblems(c), []);
    const ok = await decide(id);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const all = (await A.get("/senders", owner)).body.senders;
    assert.deepEqual(all.map((s: { address: string; default: boolean }) => [s.address, s.default]), [[DEFAULT, true], [SARA, false]]);
    // Only Sara may use it.
    assert.deepEqual((await A.get("/senders", sara)).body.senders.map((s: { address: string }) => s.address), [DEFAULT, SARA]);
    assert.deepEqual((await A.get("/senders", marketer)).body.senders.map((s: { address: string }) => s.address), [DEFAULT]);
    await addSender({ address: TEAM, name: "The team" });
    assert.ok((await A.get("/senders", marketer)).body.senders.some((s: { address: string }) => s.address === TEAM), "open to everyone");
  });

  test("an item that sets the identity is approved with the sender shown, and sends from it; a send with another sender is refused", async () => {
    const item = await itemBy(sara, "From Sara", SARA);
    const t = await stubOk("GATE", "ask", [{ item }]);
    const c = await card(t.approvalId);
    assert.deepEqual(c.payload.sender, { id: c.payload.sender.id, channel: "email", address: SARA, name: "Sara", replyTo: "replies@example.com", default: false, checked: "declared" });
    assert.deepEqual(approvalProblems(c), []);
    assert.equal((await decide(t.approvalId, marketer)).status, 200);
    assert.equal((await stubOk("GATE", "status", [item])).from, SARA);
    const wrong = await stub("GATE", "send", [mail(item, { from: TEAM })]);
    assert.equal(wrong.ok, false);
    assert.match(wrong.error!, /approved to be sent from sara@example\.com/);
    assert.equal((await stub("GATE", "send", [mail(item, { from: DEFAULT })])).ok, false, "nor the default");
    const sent = await stubOk("GATE", "send", [mail(item, { from: "Sara@Example.com" })]);
    assert.equal(sent.status, "sent", JSON.stringify(sent));
    const out = await outbound(t.approvalId);
    assert.equal(out.length, 1);
    assert.deepEqual(out[0].args[0].from, { address: SARA, name: "Sara", replyTo: "replies@example.com" });
  });

  test("an identity limited to one user is refused on another user's item, and on an item a plugin made", async () => {
    const theirs = await itemBy(marketer, "Not Sara's", SARA);
    const r = await stub("GATE", "ask", [{ item: theirs }]);
    assert.equal(r.ok, false);
    assert.match(r.error!, /limited to named users, and the person who created this item is not one of them/);
    const made = await stubOk("STORE", "save", [`${P}.mail`, { name: "By the plugin", data: { subject: "x", html: "<p>x</p>", text: "x", to: [contact], from: SARA } }]);
    assert.match((await stub("GATE", "ask", [{ item: made.id }])).error!, /created by a plugin, not by one of them/);
    // An identity open to everyone is fine on either.
    const open = await stubOk("STORE", "save", [`${P}.mail`, { name: "Team", data: { subject: "x", html: "<p>x</p>", text: "x", to: [contact], from: TEAM } }]);
    assert.equal((await stub("GATE", "ask", [{ item: open.id }])).ok, true);
    const unknown = await itemBy(owner, "Unknown sender", "nobody@example.com");
    assert.match((await stub("GATE", "ask", [{ item: unknown }])).error!, /is not a sender identity for email/);
  });

  test("PR #263 review: a Marketer or a plugin who changes someone's item cannot use an identity limited to that someone", async () => {
    // Bob (another Marketer) sets Sara's identity on Sara's item.
    const sarasItem = await itemBy(sara, "Sara's, then Bob's");
    const edit = await A.post(`/store/${P}.mail/${sarasItem}`, { data: { from: SARA } }, marketer);
    assert.equal(edit.status, 200, JSON.stringify(edit.body));
    const r = await stub("GATE", "ask", [{ item: sarasItem }]);
    assert.equal(r.ok, false);
    assert.match(r.error!, /limited to named users, and the person who last changed this item is not one of them/);
    // A plugin's save of Sara's item holds it to identities open to everyone.
    const another = await itemBy(sara, "Sara's, then the plugin's", SARA);
    await stubOk("STORE", "save", [`${P}.mail`, { id: another, name: "Changed by the plugin", data: { subject: "y" } }]);
    assert.match((await stub("GATE", "ask", [{ item: another }])).error!, /last changed by a plugin, not by one of them/);
    // Sara's own item, untouched by others, still asks.
    assert.equal((await stub("GATE", "ask", [{ item: await itemBy(sara, "Only Sara's", SARA) }])).ok, true);
  });

  test("PR #263 review: an identity limited to a user who is now disabled is not usable", async () => {
    const dana = await A.addUser(owner, "marketer", "dana@example.test");
    await addSender({ address: "dana@example.com", users: [dana.user.id] });
    const before = await itemBy(dana, "Dana's, approved", "dana@example.com");
    const t = await stubOk("GATE", "ask", [{ item: before }]);
    assert.equal((await decide(t.approvalId)).status, 200);
    const later = await itemBy(dana, "Dana's, asked later", "dana@example.com");
    assert.equal((await A.post(`/users/${dana.user.id}/disable`, {}, owner)).status, 200);
    assert.match((await stub("GATE", "ask", [{ item: later }])).error!, /the person who created this item is no longer an active user/);
    const r = await stub("GATE", "send", [mail(before)]);
    assert.equal(r.ok, false);
    assert.match(r.error!, /no longer an active user/);
  });

  test("an item with no sender uses the default, shown on the card; a changed default stops it", async () => {
    const item = await itemBy(marketer, "Default sender");
    const t = await stubOk("GATE", "ask", [{ item }]);
    const c = await card(t.approvalId);
    assert.equal(c.payload.sender.address, DEFAULT);
    assert.equal(c.payload.sender.default, true);
    assert.equal(c.payload.sender.name, "Example Studio");
    assert.equal((await decide(t.approvalId)).status, 200);
    assert.equal((await stubOk("GATE", "send", [mail(item)])).status, "sent");
    assert.deepEqual((await outbound(t.approvalId))[0].args[0].from, { address: DEFAULT, name: "Example Studio", replyTo: null });

    const later = await itemBy(marketer, "Before the default changed");
    const t2 = await stubOk("GATE", "ask", [{ item: later }]);
    assert.equal((await decide(t2.approvalId)).status, 200);
    assert.equal((await A.post("/settings/email", { fromAddress: "new@example.com" }, owner)).status, 200);
    try {
      const r = await stub("GATE", "send", [mail(later)]);
      assert.equal(r.ok, false);
      assert.match(r.error!, /no longer a sender identity as it was approved/);
    } finally {
      assert.equal((await A.post("/settings/email", { fromAddress: DEFAULT, fromName: "Example Studio" }, owner)).status, 200);
    }
    assert.equal((await stubOk("GATE", "send", [mail(later)])).status, "sent", "back as it was approved");
  });

  // Issue #219: the sender changes after the ticket is made and before it is approved.
  test("a sender that changes while the ticket waits is said on the card, and the send does not go out under the old approval", async () => {
    const item = await itemBy(marketer, "Sender changes while waiting");
    const t = await stubOk("GATE", "ask", [{ item }]);
    const before = await card(t.approvalId);
    assert.equal(before.payload.senderChanged, undefined, "nothing to say while the sender holds");
    assert.deepEqual(approvalProblems(before), []);
    assert.equal((await A.post("/settings/email", { fromAddress: "moved@example.com" }, owner)).status, 200);
    try {
      const now = await card(t.approvalId);
      assert.match(now.payload.senderChanged, /no longer a sender identity as it was asked/);
      assert.equal(now.payload.sender.address, DEFAULT, "the card still shows the sender it was asked with");
      assert.notEqual(await payloadDigest(now.payload), await payloadDigest(before.payload));
      assert.ok(approvalProblems(now).some((p) => /no longer holds/.test(p)), "the shell does not offer Approve");
      const old = await A.post(`/approvals/${t.approvalId}/decision`, { decision: "approve", shownDigest: await payloadDigest(before.payload) }, owner);
      assert.equal(old.status, 409, "approving the view the sender change replaced is refused");
      // Even approved on the new view, it is withdrawn and nothing goes out.
      await decide(t.approvalId);
      const ended = await card(t.approvalId);
      assert.equal(ended.standing.state, "withdrawn");
      assert.match(ended.failure.reason, /no longer a sender identity as it was approved/);
      assert.match(ended.standing.reason, /Nothing was sent/);
      const r = await stub("GATE", "send", [mail(item)]);
      assert.equal(r.ok, false);
      assert.equal((await outbound(t.approvalId)).length, 0);
    } finally {
      assert.equal((await A.post("/settings/email", { fromAddress: DEFAULT, fromName: "Example Studio" }, owner)).status, 200);
    }
    assert.equal((await stub("GATE", "send", [mail(item)])).ok, false, "putting the sender back does not revive the old approval");
  });

  // Issue #219: MCP approve asks on the same card the app shows.
  async function mcpApprover(label: string, asked: string[]): Promise<Client> {
    const tok = await A.post("/mcp/tokens", { userId: owner.user.id, label, mayApprove: true }, owner);
    assert.equal(tok.status, 201, JSON.stringify(tok.body));
    const c = new Client({ name: "opensignoff-test", version: "1.0.0" }, { versionNegotiation: { mode: "auto" }, capabilities: { elicitation: {} } } as never);
    c.setRequestHandler("elicitation/create", async (req: { params: { message: string } }) => {
      asked.push(req.params.message);
      return { action: "accept", content: { approve: true } };
    });
    await c.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${tok.body.token}` } } }));
    clients.push(c);
    return c;
  }

  test("the MCP approve question shows the sender: From with the name and address, and Reply-To", async () => {
    const item = await itemBy(sara, "MCP sender shown", SARA);
    const t = await stubOk("GATE", "ask", [{ item }]);
    const asked: string[] = [];
    const c = await mcpApprover("sender-shown", asked);
    const r = (await c.callTool({ name: "approve", arguments: { approvalId: t.approvalId } })) as { isError?: boolean };
    assert.notEqual(r.isError, true, JSON.stringify(r));
    assert.equal(asked.length, 1);
    assert.match(asked[0], new RegExp(`^From: Sara <${SARA}>$`, "m"));
    assert.match(asked[0], /^Reply-To: replies@example\.com$/m);
    assert.equal((await card(t.approvalId)).standing.state, "active");
  });

  test("a sender that changed while the ticket waits: MCP approve asks nothing and gives the inbox link", async () => {
    const item = await itemBy(marketer, "MCP sender changed");
    const t = await stubOk("GATE", "ask", [{ item }]);
    const asked: string[] = [];
    const c = await mcpApprover("sender-changed", asked);
    assert.equal((await A.post("/settings/email", { fromAddress: "moved2@example.com" }, owner)).status, 200);
    try {
      const r = (await c.callTool({ name: "approve", arguments: { approvalId: t.approvalId } })) as { content: { text: string }[] };
      assert.equal(asked.length, 0, "no question on a card the app offers no Approve on");
      assert.match(r.content.map((x) => x.text).join(""), /inbox/i);
      assert.equal((await card(t.approvalId)).state, "pending");
    } finally {
      assert.equal((await A.post("/settings/email", { fromAddress: DEFAULT, fromName: "Example Studio" }, owner)).status, 200);
    }
  });

  test("list_senders over MCP gives the identities the caller may use", async () => {
    const t = await A.post("/mcp/tokens", { userId: sara.user.id, label: "senders" }, owner);
    assert.equal(t.status, 201, JSON.stringify(t.body));
    const c = new Client({ name: "opensignoff-test", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } } as never);
    await c.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
    clients.push(c);
    const r = (await c.callTool({ name: "list_senders", arguments: {} })) as { isError?: boolean; content: { text: string }[] };
    assert.notEqual(r.isError, true);
    const v = JSON.parse(r.content.map((x) => x.text).join(""));
    assert.deepEqual(v.senders.map((s: { address: string; limitedToNamedUsers: boolean }) => [s.address, s.limitedToNamedUsers]), [[DEFAULT, false], [SARA, true], [TEAM, false]]);
  });
});
