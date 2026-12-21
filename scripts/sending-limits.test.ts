// Issue #164: sending limits, in the local runtime. The Owner's settings
// (read by anyone, changed by an Owner only, every change recorded); the
// per-plugin cap on waiting send requests (gate.send and http.write
// together), its refusal and its one notice a day; and the daily limit: a
// recipient of an approved send over it stays queued until the next UTC day
// (sends.ts deliverSends), and a recipient whose run stopped is never sent.
//
// This file has its own kernel: the limits are workspace-wide, so lowering
// them here cannot disturb other test files.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Bundle } from "../contract/v0/validate.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, setBusiness, bundle, sendMail, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let staff: Session;

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner); // every email carries it
  marketer = await A.addUser(owner, "marketer", "m@example.test");
  staff = await A.addUser(owner, "staff", "s@example.test");
});

after(async () => {
  await k?.stop();
});

async function install(b: Bundle) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
}
async function stub(plugin: string, binding: string, method: string, args: unknown[] = []) {
  const res = await k.post(`/test/plugins/${plugin}/actions/call`, { input: { o: { binding, method, args } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.result as { ok: boolean; value?: any; error?: string };
}
async function stubOk(plugin: string, binding: string, method: string, args: unknown[] = []) {
  const r = await stub(plugin, binding, method, args);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.value;
}
async function approve(id: string) {
  const card = (await A.get(`/approvals/${id}`, owner)).body.approval;
  const r = await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest(card.payload) }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.approval;
}
async function setLimits(body: Record<string, unknown>) {
  const r = await A.post("/settings/sending", body, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}
const notices = async (title: string) => ((await A.get("/notifications", owner)).body.notifications as any[]).filter((n) => n.title === title);
const outbound = async (plugin: string) => ((await k.get(`/test/fake-core/log?plugin=${plugin}`)).body.entries as any[]).filter((e) => e.binding === "OUTBOUND");
// The kernel's rows for an item approval: the approval and each email sent
// under it.
const sendOf = async (id: string) => (await k.get(`/test/sends/${id}`)).body as { approval: any; sends: any[] };
// Saves a transactional email item and asks for its approval; the stub's
// answer, with the item id added.
async function email(plugin: string, to: string, subject: string) {
  const item = await stubOk(plugin, "STORE", "save", [`${plugin}.notice`, { name: subject, data: { subject, html: `<p>${subject}</p>`, text: subject, to: [to] } }]);
  const r = await stub(plugin, "GATE", "ask", [{ item: item.id }]);
  return r.ok ? { ...r, value: { ...r.value, item: item.id, subject } } : r;
}

describe("settings", () => {
  test("anyone reads the limits (defaults 2,000 / 1,000 / 50); only an Owner changes them and sees the changes", async () => {
    const s = await A.get("/settings/sending", staff);
    assert.equal(s.status, 200);
    assert.deepEqual(
      { c: s.body.settings.sendRecipients, d: s.body.settings.dailyMessages, p: s.body.settings.pendingPerPlugin },
      { c: 2000, d: 1000, p: 50 },
    );
    assert.equal(s.body.sentToday, 0);
    assert.equal(s.body.changes, undefined, "changes are for Owners");
    assert.equal((await A.post("/settings/sending", { dailyMessages: 5000 }, marketer)).status, 403);
    assert.equal((await A.post("/settings/sending", { dailyMessages: 5000 }, staff)).status, 403);
    const bad = await A.post("/settings/sending", { dailyMessages: 0 }, owner);
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error?.code ?? bad.body.code, "input.invalid");
    const raised = await setLimits({ sendRecipients: 2500 });
    assert.equal(raised.settings.sendRecipients, 2500);
    const change = (raised.changes as any[])[0];
    assert.deepEqual({ setting: change.setting, from: change.from, to: change.to, raised: change.raised, by: change.by }, { setting: "sendRecipients", from: 2000, to: 2500, raised: true, by: owner.user.id });
    assert.equal(change.byName, "Owner");
    assert.equal((await A.get("/settings/sending", owner)).body.changes.length, 1);
  });
});

describe("waiting send requests per plugin", () => {
  const p = "cap-plugin";
  const other = "cap-other";
  let contactId: string;
  before(async () => {
    const scopes = ["gate.send", "http.write", "crm.contacts.write"];
    await install(bundle({ name: p, scopes, http: { allowedHosts: ["api.partner.test"] }, mail: true }));
    await install(bundle({ name: other, scopes, http: { allowedHosts: ["api.partner.test"] }, mail: true }));
    contactId = (await stubOk(p, "CRM", "upsertContact", [{ email: "cap-client@example.com", name: "Cap Client" }])).contact.id;
    await setLimits({ pendingPerPlugin: 2 });
  });

  const mail = (plugin: string) => email(plugin, contactId, "Hello from the cap test");
  const web = (plugin: string) => stub(plugin, "HTTP", "send", [{ url: "https://api.partner.test/x", method: "POST", body: "{}", purpose: "Tell the partner." }]);
  const title = `Plugin ${p} reached its waiting send limit`;

  test("emails and web requests count together; one over is refused with the kernel's reason and nothing is queued; the Owners get one notice", async () => {
    const first = await mail(p);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal((await web(p)).ok, true);
    const before = ((await A.get(`/approvals?plugin=${p}`, owner)).body.approvals as any[]).length;
    for (const refused of [await mail(p), await web(p)]) {
      assert.equal(refused.ok, false, JSON.stringify(refused));
      assert.match(refused.error!, new RegExp(`Plugin ${p} already has 2 send requests waiting for sign-off, the most an Owner allows for one plugin\\. Nothing was queued\\.`));
    }
    assert.equal(((await A.get(`/approvals?plugin=${p}`, owner)).body.approvals as any[]).length, before, "no ticket was made");
    const n = await notices(title);
    assert.equal(n.length, 1, "one notice, though two were refused");
    assert.equal(n[0].source, "core");
    assert.equal(((await A.get("/notifications", staff)).body.notifications as any[]).filter((x) => x.title === title).length, 0, "Owners only");
    // Another plugin has its own count.
    assert.equal((await mail(other)).ok, true);
    // Once one is decided there is room again.
    const r = await A.post(`/approvals/${first.value.approvalId}/decision`, { decision: "reject" }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await mail(p)).ok, true);
    assert.equal((await mail(p)).ok, false);
    assert.equal((await notices(title)).length, 1, "still one notice today");
  });

  test("a raised cap applies to the next request at once", async () => {
    await setLimits({ pendingPerPlugin: 3 });
    assert.equal((await mail(p)).ok, true);
    assert.equal((await mail(p)).ok, false);
  });
});

describe("messages per day", () => {
  const p = "day-plugin";
  let contactId: string;
  before(async () => {
    await install(bundle({ name: p, scopes: ["gate.send", "crm.contacts.write", "crm.timeline.read"], mail: true }));
    contactId = (await stubOk(p, "CRM", "upsertContact", [{ email: "day-client@example.com", name: "Day Client" }])).contact.id;
    await setLimits({ pendingPerPlugin: 50 });
  });

  const queue = async (subject: string, to = contactId) => {
    const r = await email(p, to, subject);
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.value as { approvalId: string; item: string; subject: string };
  };
  // Approves the item in the inbox, then the plugin sends it.
  const approveAndSend = async (q: { approvalId: string; item: string; subject: string }) => {
    const a = await approve(q.approvalId);
    await sendMail((b, m, args) => stubOk(p, b, m, args), q.item, { subject: q.subject, html: `<p>${q.subject}</p>`, text: q.subject });
    return a;
  };
  const subjects = async () => (await outbound(p)).map((e) => e.args[0].message.subject);

  test("over the limit an approved send's recipient stays queued until the next UTC day, with one notice", async () => {
    const already = (await A.get("/settings/sending", owner)).body.sentToday as number;
    await setLimits({ dailyMessages: already + 1 });
    const first = await queue("First of the day");
    const second = await queue("Second of the day");
    await approveAndSend(first);
    assert.equal((await sendOf(first.approvalId)).sends[0].status, "sent");

    const waiting = await approveAndSend(second);
    assert.equal(waiting.state, "approved");
    assert.equal(waiting.failure, undefined);
    const midnight = new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 + 86_400_000).toISOString();
    const s = await sendOf(second.approvalId);
    assert.equal(s.approval.state, "active");
    assert.equal(s.sends[0].waiting_until, midnight);
    assert.equal(s.sends[0].status, "queued");
    assert.deepEqual(await subjects(), ["First of the day"], "the second was not sent");
    assert.equal((await notices("Messages reached the daily sending limit")).length, 1);

    // A cron run the same day leaves it waiting, and sends no second notice.
    await k.post("/test/sends/run", {});
    assert.equal((await sendOf(second.approvalId)).sends[0].status, "queued");
    assert.deepEqual(await subjects(), ["First of the day"]);
    assert.equal((await notices("Messages reached the daily sending limit")).length, 1, "one notice a day");
    assert.equal((await A.get("/settings/sending", staff)).body.sentToday, already + 1);
    const history = await stubOk(p, "CRM", "getHistory", [contactId]);
    assert.ok(history.some((h: any) => h.kind === "message.sent" && h.summary.text.includes(first.approvalId)));
  });

  test("negative: a send the channel refuses gives its place back", async () => {
    const already = (await A.get("/settings/sending", owner)).body.sentToday as number;
    await setLimits({ dailyMessages: already + 1 });
    const fails = await queue("Will fail");
    await k.post("/test/fake-core/channel-fails", { on: true });
    try {
      await approveAndSend(fails);
    } finally {
      await k.post("/test/fake-core/channel-fails", { on: false });
    }
    assert.equal((await sendOf(fails.approvalId)).sends[0].status, "failed");
    assert.equal((await A.get("/settings/sending", owner)).body.sentToday, already, "the failed send took no place");
    const fits = await queue("Fits");
    await approveAndSend(fits);
    assert.equal((await sendOf(fits.approvalId)).sends[0].status, "sent");
  });

  test("issue #425: a message's send step reads the vault key ring once", async () => {
    const already = (await A.get("/settings/sending", owner)).body.sentToday as number;
    await setLimits({ dailyMessages: already });
    const a = await queue("Ring read once A");
    const b = await queue("Ring read once B");
    await approveAndSend(a);
    await approveAndSend(b);
    assert.equal((await sendOf(a.approvalId)).sends[0].status, "queued", "waiting for the day");
    await setLimits({ dailyMessages: already + 10 });
    for (const q of [a, b]) await k.post(`/test/sends/${q.approvalId}/due`, {});
    await k.post("/test/key-ring/reads", { reset: true });
    await k.post("/test/sends/run", {});
    const reads = (await k.post("/test/key-ring/reads", {})).body.reads as number;
    assert.equal((await sendOf(a.approvalId)).sends[0].status, "sent");
    assert.equal((await sendOf(b.approvalId)).sends[0].status, "sent");
    // Before #425 each message read it two or three times (its suppression,
    // its consent's do-not-contact lookup, the channel's guard).
    assert.equal(reads, 2, "one ring read per message sent");
  });

  test("at most once: a recipient whose run stopped is ended by the next run and never sent", async () => {
    const id = (await stubOk(p, "CRM", "upsertContact", [{ email: "once-client@example.com", name: "Once Client" }])).contact.id as string;
    const already = (await A.get("/settings/sending", owner)).body.sentToday as number;
    await setLimits({ dailyMessages: already });
    const q = await queue("Run stopped", id);
    const t = q.approvalId;
    await approveAndSend(q);
    assert.equal((await sendOf(t)).sends[0].status, "queued", "waiting for the day");
    // As if a run had claimed it 20 minutes ago and stopped.
    assert.equal((await k.post(`/test/sends/${t}/stale`, { contactId: id })).body.changed, 1);
    await setLimits({ dailyMessages: already + 10 });
    await k.post("/test/sends/run", {});
    const s = await sendOf(t);
    assert.equal(s.sends[0].status, "unknown");
    assert.equal(s.sends[0].reason, "The run sending this email stopped before it finished, so it may have been sent. It is not sent again.");
    // A second send of the item to the same person is refused: once each.
    const again = await stub(p, "GATE", "send", [{ under: q.item, to: id, subject: q.subject, html: `<p>${q.subject}</p>`, text: q.subject }]);
    assert.equal(again.ok, false, JSON.stringify(again));
    assert.ok(!(await subjects()).includes("Run stopped"), "it was not sent");
  });
});
