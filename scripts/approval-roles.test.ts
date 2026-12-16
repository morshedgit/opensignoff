// Who may decide a sign-off depends on role and on being named approver, not on
// who asked or whose action queued it (issue #213). Pinned here:
// - a Staff member whose plugin action asks for a sign-off naming themselves
//   can approve it; another Staff member and an unnamed Marketer get 404;
//   when the action names another Staff member, the runner gets 404 and the
//   named one can approve;
// - the Marketer whose action asked for a send (GATE.ask) is told it waits, and
//   so is another Marketer; a Marketer who recorded the consent it relies on
//   is told like any Marketer and may approve it.
// Local runtime with FakeCore.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { payloadDigest } from "../src/shell/digest.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, askMail, bundle, setBusiness, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let marketer2: Session;
let staff: Session;
let staff2: Session;

const tag = process.pid % 1000;
const ASK = `roles-ask-${tag}`;
const SEND_A = `roles-send-a-${tag}`;
const SEND_B = `roles-send-b-${tag}`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, fn: () => Promise<boolean>, ms = 20_000) {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}

async function install(b: unknown) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
}

// Runs the plugin's `call` action as a signed-in user, so the kernel records who ran it.
async function runOk(s: Session, plugin: string, binding: string, method: string, args: unknown[]) {
  const r = await A.post(`/plugins/${plugin}/actions/call`, { input: { o: { binding, method, args } } }, s);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.result.ok, true, JSON.stringify(r.body));
  return r.body.result.value;
}

const list = async (s: Session) => (await A.get("/approvals?state=pending", s)).body.approvals as { approvalId: string }[];
// The list is summaries (issue #331): the card shown is the full ticket.
const full = async (s: Session, id: string) => (await A.get(`/approvals/${id}`, s)).body.approval as { payload: never };
const waitNotes = async (s: Session, plugin: string) => ((await A.get("/notifications", s)).body.notifications as { title: string }[]).filter((n) => n.title === `Sign-off requested by plugin ${plugin}`).length;
const decide = (s: Session, id: string, decision: "approve" | "reject", shownDigest?: string) => A.post(`/approvals/${id}/decision`, { decision, ...(shownDigest ? { shownDigest } : {}) }, s);
const ask = (userId: string, title: string) => ({ title, items: [{ kind: "text", label: "Note", text: "Please check" }], approver: { userId } });

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner);
  marketer = await A.addUser(owner, "marketer", "marketer@example.test");
  marketer2 = await A.addUser(owner, "marketer", "marketer2@example.test");
  staff = await A.addUser(owner, "staff", "staff@example.test");
  staff2 = await A.addUser(owner, "staff", "staff2@example.test");
  await install(bundle({ name: ASK, scopes: ["approvals.request"] }));
  for (const name of [SEND_A, SEND_B]) await install(bundle({ name, scopes: ["gate.send", "crm.contacts.write"], mail: true }));
});

after(async () => {
  await k?.stop();
});

describe("a sign-off a plugin action asks for", () => {
  test("Staff names themselves: they approve it; another Staff member and an unnamed Marketer get 404", async () => {
    const t = await runOk(staff, ASK, "APPROVALS", "request", [ask(staff.user.id, "Staff asks staff")]);
    const card = (await list(staff)).find((a) => a.approvalId === t.approvalId);
    assert.ok(card, "in the named approver's own list");
    const shown = await payloadDigest((await full(staff, t.approvalId)).payload);
    assert.equal((await decide(staff2, t.approvalId, "approve", shown)).status, 404);
    assert.equal((await decide(marketer, t.approvalId, "approve", shown)).status, 404);
    const r = await decide(staff, t.approvalId, "approve", shown);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.approval.state, "approved");
  });

  test("Staff names another Staff member: the runner gets 404, the named one approves", async () => {
    const t = await runOk(staff, ASK, "APPROVALS", "request", [ask(staff2.user.id, "Staff asks staff2")]);
    const card = (await list(staff2)).find((a) => a.approvalId === t.approvalId);
    assert.ok(card);
    const shown = await payloadDigest((await full(staff2, t.approvalId)).payload);
    assert.equal((await list(staff)).some((a) => a.approvalId === t.approvalId), false, "not in the runner's decide list");
    assert.equal((await decide(staff, t.approvalId, "approve", shown)).status, 404);
    assert.equal((await decide(staff, t.approvalId, "reject")).status, 404);
    assert.equal((await decide(staff2, t.approvalId, "approve", shown)).status, 200);
  });
});

describe("who is told that a send waits", () => {
  test("the Marketer whose action queued it is told, and so is another Marketer; Staff is not", async () => {
    const contactId = (await runOk(owner, SEND_A, "CRM", "upsertContact", [{ email: "note-client@example.com", name: "Note Client" }])).contact.id;
    assert.equal((await A.post(`/contacts/${contactId}/consent`, { channel: "email", basis: "express" }, owner)).status, 200);
    const base = { owner: await waitNotes(owner, SEND_A), marketer: await waitNotes(marketer, SEND_A), marketer2: await waitNotes(marketer2, SEND_A), staff: await waitNotes(staff, SEND_A) };
    await askMail((b, m, a) => runOk(marketer, SEND_A, b, m, a), SEND_A, { to: [contactId], purpose: "marketing", subject: "Note", html: "<p>Note</p>", text: "Note" });
    await until("the Owner's notice", async () => (await waitNotes(owner, SEND_A)) === base.owner + 1);
    await sleep(1500);
    assert.equal((await waitNotes(marketer, SEND_A)) - base.marketer, 1, "the Marketer who ran it is told");
    assert.equal((await waitNotes(marketer2, SEND_A)) - base.marketer2, 1, "another Marketer is told");
    assert.equal((await waitNotes(staff, SEND_A)) - base.staff, 0, "Staff is not");
  });

  test("a Marketer who recorded the consent is told like any Marketer, and may approve", async () => {
    const contactId = (await runOk(owner, SEND_B, "CRM", "upsertContact", [{ email: "consent-client@example.com", name: "Consent Client" }])).contact.id;
    assert.equal((await A.post(`/contacts/${contactId}/consent`, { channel: "email", basis: "express" }, marketer2)).status, 200);
    const base = { owner: await waitNotes(owner, SEND_B), marketer2: await waitNotes(marketer2, SEND_B) };
    const t = await askMail((b, m, a) => runOk(marketer2, SEND_B, b, m, a), SEND_B, { to: [contactId], purpose: "marketing", subject: "Own consent", html: "<p>Own consent</p>", text: "Own consent" });
    await until("the Owner's notice", async () => (await waitNotes(owner, SEND_B)) === base.owner + 1);
    await until("the Marketer's notice", async () => (await waitNotes(marketer2, SEND_B)) === base.marketer2 + 1);
    assert.ok((await list(marketer2)).some((a) => a.approvalId === t.approvalId));
    const card = (await A.get(`/approvals/${t.approvalId}`, marketer2)).body.approval;
    const r = await decide(marketer2, t.approvalId, "approve", await payloadDigest(card.payload));
    assert.equal(r.status, 200, JSON.stringify(r.body));
  });

});
