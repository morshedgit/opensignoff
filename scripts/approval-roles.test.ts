// Who may decide a sign-off depends on role and on being named approver, not on
// who asked or whose action queued it (issue #213). Pinned here:
// - a Staff member whose plugin action asks for a sign-off naming themselves
//   can approve it; another Staff member and an unnamed Marketer get 404;
//   when the action names another Staff member, the runner gets 404 and the
//   named one can approve;
// - the Marketer whose action queued a send is told it waits; a Marketer who
//   recorded the consent it relies on is not (and may not approve it).
// Local runtime with FakeCore.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { payloadDigest } from "../src/shell/digest.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, setBusiness, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let marketer2: Session;
let staff: Session;
let staff2: Session;

const tag = process.pid % 1000;
const ASK = `roles-ask-${tag}`;
const SMS_A = `roles-sms-a-${tag}`;
const SMS_B = `roles-sms-b-${tag}`;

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

const list = async (s: Session) => (await A.get("/approvals?state=pending", s)).body.approvals as { approvalId: string; payload: never }[];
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
  for (const name of [SMS_A, SMS_B]) await install(bundle({ name, contractVersion: "0.3", scopes: ["notify.contact", "crm.contacts.write"] }));
});

after(async () => {
  await k?.stop();
});

describe("a sign-off a plugin action asks for", () => {
  test("Staff names themselves: they approve it; another Staff member and an unnamed Marketer get 404", async () => {
    const t = await runOk(staff, ASK, "APPROVALS", "request", [ask(staff.user.id, "Staff asks staff")]);
    const card = (await list(staff)).find((a) => a.approvalId === t.approvalId);
    assert.ok(card, "in the named approver's own list");
    const shown = await payloadDigest(card.payload);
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
    const shown = await payloadDigest(card.payload);
    assert.equal((await list(staff)).some((a) => a.approvalId === t.approvalId), false, "not in the runner's decide list");
    assert.equal((await decide(staff, t.approvalId, "approve", shown)).status, 404);
    assert.equal((await decide(staff, t.approvalId, "reject")).status, 404);
    assert.equal((await decide(staff2, t.approvalId, "approve", shown)).status, 200);
  });
});

describe("who is told that a send waits", () => {
  test("the Marketer whose action queued it is told, and so is another Marketer; Staff is not", async () => {
    const contactId = (await runOk(owner, SMS_A, "CRM", "upsertContact", [{ phone: "+15550100102", name: "Note Client" }])).contact.id;
    assert.equal((await A.post(`/contacts/${contactId}/consent`, { channel: "sms", basis: "express" }, owner)).status, 200);
    const base = { owner: await waitNotes(owner, SMS_A), marketer: await waitNotes(marketer, SMS_A), marketer2: await waitNotes(marketer2, SMS_A), staff: await waitNotes(staff, SMS_A) };
    await runOk(marketer, SMS_A, "NOTIFY", "contact", [{ contactId, channel: "sms", body: "Note" }]);
    await until("the Owner's notice", async () => (await waitNotes(owner, SMS_A)) === base.owner + 1);
    await sleep(1500);
    assert.equal((await waitNotes(marketer, SMS_A)) - base.marketer, 1, "the Marketer who ran it is told");
    assert.equal((await waitNotes(marketer2, SMS_A)) - base.marketer2, 1, "another Marketer is told");
    assert.equal((await waitNotes(staff, SMS_A)) - base.staff, 0, "Staff is not");
  });

  test("a Marketer who recorded the consent is not told, and may not approve", async () => {
    const contactId = (await runOk(owner, SMS_B, "CRM", "upsertContact", [{ phone: "+15550100103", name: "Consent Client" }])).contact.id;
    assert.equal((await A.post(`/contacts/${contactId}/consent`, { channel: "sms", basis: "express" }, marketer2)).status, 200);
    const base = { owner: await waitNotes(owner, SMS_B), marketer: await waitNotes(marketer, SMS_B), marketer2: await waitNotes(marketer2, SMS_B) };
    const t = await runOk(marketer2, SMS_B, "NOTIFY", "contact", [{ contactId, channel: "sms", body: "Own consent" }]);
    await until("the Owner's notice", async () => (await waitNotes(owner, SMS_B)) === base.owner + 1);
    await sleep(1500);
    assert.equal((await waitNotes(marketer, SMS_B)) - base.marketer, 1, "the other Marketer is told");
    assert.equal((await waitNotes(marketer2, SMS_B)) - base.marketer2, 0, "the Marketer who recorded the consent is not");
    const card = (await list(marketer2)).find((a) => a.approvalId === t.approvalId);
    assert.ok(card);
    const r = await decide(marketer2, t.approvalId, "approve", await payloadDigest(card.payload));
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, "approval.own_consent");
  });
});
