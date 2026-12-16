// Issue #255: the kernel and the shell must agree on every approval card.
// This starts the real kernel, makes each kind of ticket it can make
// (install, upgrade, uninstall, a send approval, publish, an http.write and
// a plugin's own sign-off request), reads each card from the API the shell
// uses, and runs it through the shell's approvalProblems. A valid case shows
// Approve, so it has no problems. The shell tests build payloads by hand, so
// only a test like this one sees a drift between the two.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { approvalProblems } from "../src/shell/approvals.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { startKernel, type Started } from "./harness.ts";
import { lineOfPayload } from "./fixtures/approval-line.ts";
import { api, askMail, bundle, probeWorker, setBusiness, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;

const P = "cards-probe";
const plugin = (name: string, version = "1.0.0") =>
  bundle({
    name,
    version,
    scopes: ["approvals.request", "http.write", "gate.publish", "gate.send", "crm.contacts.write", "events.subscribe"],
    http: { allowedHosts: ["api.partner.test"], credentials: [{ name: "partner-key", description: "Partner key.", hosts: ["api.partner.test"] }] },
    events: { subscribes: ["form.sent"] },
    worker: probeWorker().replace("export default {\n  actions: {", `export default {\n  events: { "form.sent"() {} },\n  actions: {`),
    mail: true,
    automation: true,
  });

before(async () => {
  k = await startKernel({ vars: { PUBLIC_ORIGIN: "https://example.com" } });
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner);
  const res = await k.post("/test/plugins/install", { bundle: plugin(P) });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  await approve(res.body.ticket.approvalId);
});

after(async () => {
  await k?.stop();
});

async function stub(binding: string, method: string, args: unknown[] = []) {
  const res = await k.post(`/test/plugins/${P}/actions/call`, { input: { o: { binding, method, args } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.result.ok, true, JSON.stringify(res.body.result));
  return res.body.result.value;
}

// The card as the shell gets it, checked as the shell checks it.
async function card(id: string) {
  const r = await A.get(`/approvals/${id}`, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.approval;
}
async function assertApprovable(id: string, kind: string) {
  const c = await card(id);
  assert.equal(c.payload.kind, kind);
  assert.deepEqual(approvalProblems(c), [], `the shell offers Approve on the ${kind} card: ${JSON.stringify(c.payload).slice(0, 400)}`);
  // Issue #331: the list's line for the ticket is the full ticket's, so the
  // closed line reads as the card does, and the shell tests' fixture makes
  // the same line from the payload.
  const listed = await A.get(`/approvals?state=all&limit=200`, owner);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const line = listed.body.approvals.find((a: { approvalId: string }) => a.approvalId === id);
  assert.ok(line, `${id} is listed`);
  assert.equal(line.payload, undefined, "the list carries no payload");
  assert.deepEqual(line.summary, c.summary, `the ${kind} line`);
  assert.deepEqual(c.summary, lineOfPayload(c.payload), `the fixture's ${kind} line`);
  return c;
}
async function approve(id: string) {
  const c = await card(id);
  const r = await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest(c.payload) }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.approval;
}

describe("every card the kernel makes passes the shell's checks", () => {
  test("install", async () => {
    const res = await k.post("/test/plugins/install", { bundle: plugin("cards-other") });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    await assertApprovable(res.body.ticket.approvalId, "plugin_install");
  });

  test("upgrade", async () => {
    const res = await k.post(`/test/plugins/${P}/upgrade`, { bundle: plugin(P, "1.1.0") });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    await assertApprovable(res.body.ticket.approvalId, "plugin_upgrade");
  });

  test("a plugin's own sign-off request", async () => {
    const t = await stub("APPROVALS", "request", [{ title: "Check this", items: [{ kind: "text", label: "Note", text: "Please check" }] }]);
    await assertApprovable(t.approvalId, "request");
  });

  test("an http.write", async () => {
    const t = await stub("HTTP", "send", [{ url: "https://api.partner.test/x", method: "POST", body: "{}", credential: "partner-key", purpose: "Tell the partner." }]);
    await assertApprovable(t.approvalId, "http_send");
  });

  const path = "/cards-hello";
  test("publish", async () => {
    const t = await stub("GATE", "publish", [{ path, title: "Hello", html: "<p>Hello</p>" }]);
    await assertApprovable(t.approvalId, "page_publish");
    await approve(t.approvalId);
  });

  // Issue #276: an automation's card shows its trigger, frozen with the
  // plugin that published the page.
  test("an automation with its trigger", async () => {
    const item = await stub("STORE", "save", [`${P}.thanks`, { name: "Hello thanks", data: { subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks", trigger: path } }]);
    const t = await stub("GATE", "ask", [{ item: item.id }]);
    const c = await assertApprovable(t.approvalId, "email_item");
    assert.deepEqual(c.payload.on, { event: "form.sent", filter: [{ path, plugin: P }] });
    const any = await stub("STORE", "save", [`${P}.thanks`, { name: "Any thanks", data: { subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks", trigger: "*" } }]);
    const c2 = await assertApprovable((await stub("GATE", "ask", [{ item: any.id }])).approvalId, "email_item");
    assert.deepEqual(c2.payload.on, { event: "form.sent", filter: "*", plugin: P }, "without forms.read, \"*\" is its own pages");
  });

  let sendItem = "";
  test("a send approval", async () => {
    const contact = (await stub("CRM", "upsertContact", [{ email: "cards@example.com" }])).contact.id;
    const t = await askMail(stub, P, { to: [contact], purpose: "transactional", subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks" });
    await assertApprovable(t.approvalId, "email_item");
    await approve(t.approvalId);
    sendItem = t.item;
  });

  test("a sender identity to add (issue #258), and a send approval with a sender", async () => {
    const res = await A.post("/senders", { address: "cards@example.com", name: "Cards", users: [owner.user.id] }, owner);
    assert.equal(res.status, 202, JSON.stringify(res.body));
    await assertApprovable(res.body.ticket.approvalId, "sender_add");
    assert.equal((await A.post("/settings/email", { fromAddress: "hello@example.com", replyTo: "replies@example.com" }, owner)).status, 200);
    const contact = (await stub("CRM", "upsertContact", [{ email: "cards-sender@example.com" }])).contact.id;
    const t = await askMail(stub, P, { to: [contact], purpose: "transactional", subject: "From", html: "<p>From</p>", text: "From" });
    const c = await assertApprovable(t.approvalId, "email_item");
    assert.equal(c.payload.sender.address, "hello@example.com");
    assert.equal(c.payload.sender.replyTo, "replies@example.com");
  });

  test("uninstall: it lists the plugin's live pages and its active send approvals", async () => {
    assert.ok(sendItem, "the send approval test ran first");
    const res = await A.post(`/plugins/${P}/uninstall`, {}, owner);
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const c = await assertApprovable(res.body.ticket.approvalId, "plugin_uninstall");
    assert.deepEqual(c.payload.livePages, [path]);
    assert.equal(c.payload.activeSendApprovals, 1);
  });
});
