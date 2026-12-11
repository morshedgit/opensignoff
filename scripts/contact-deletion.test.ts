// Issue #163: an Owner deletes a contact on request (docs/kernel.md section
// 20). Done when: no kernel table holds the contact's data afterwards; a
// plugin that does not confirm is listed; the same address added again is
// blocked from marketing sends.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Bundle } from "../contract/v0/validate.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, setBusiness, bundle, PROBE_ACTIONS, probeWorker, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner); // a marketing text message needs it (issue #199)
  marketer = await A.addUser(owner, "marketer", "marketer@example.test");
});

after(async () => {
  await k?.stop();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}

const SCOPES = ["crm.contacts.write", "crm.timeline.write", "crm.deals.write", "crm.consent.write", "notify.contact", "notify.team", "events.subscribe"];

// The probe plugin plus a crm.contact.deleted handler: `ok` writes a note,
// `throw` fails every time.
function subscriber(name: string, handler: "ok" | "throw"): Bundle {
  const body = handler === "ok" ? `ctx.sql.exec("INSERT INTO notes (body) VALUES ('forgot ' || ?)", String(event.payload.value.deletionId));` : `throw new Error("cannot forget");`;
  const worker = probeWorker("v1").replace("  actions: {", `  events: {\n    "crm.contact.deleted"(event: any, ctx: any) { ${body} },\n  },\n  actions: {`);
  return bundle({ name, contractVersion: "0.3", scopes: SCOPES, events: { subscribes: ["crm.contact.deleted"] }, worker });
}

async function install(b: Bundle) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
}

async function stub(plugin: string, binding: string, method: string, ...args: unknown[]) {
  const r = await k.post(`/test/plugins/${plugin}/actions/call`, { input: { o: { binding, method, args } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.result as { ok: boolean; value?: any; error?: string };
}
async function stubOk(plugin: string, binding: string, method: string, ...args: unknown[]) {
  const r = await stub(plugin, binding, method, ...args);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.value;
}

describe("contact deletion on request", () => {
  const keeper = `keeper-${process.pid % 1000}`;
  const failer = `failer-${process.pid % 1000}`;
  const deaf = `deaf-${process.pid % 1000}`;
  const EMAIL = "erase.me@example.com";
  const PHONE = "+15550107788";
  const NAME = "Quentin Erasable";
  const NOTES = "prefers the window seat";
  let contactId = "";
  let otherId = "";
  let ticketId = "";
  let deletionId = "";

  before(async () => {
    await install(subscriber(keeper, "ok"));
    await install(subscriber(failer, "throw"));
    await install(bundle({ name: deaf, scopes: ["crm.contacts.read"] }));
    const c = await stubOk(keeper, "CRM", "upsertContact", { email: EMAIL, phone: PHONE, name: NAME, notes: NOTES, tags: ["walk-in"] });
    contactId = c.contact.id;
    await stubOk(keeper, "CRM", "appendHistory", contactId, { kind: "salon.visit", summary: `Visit by ${NAME}`, data: { email: EMAIL } });
    await stubOk(keeper, "CRM", "upsertDeal", { contactId, title: `Gel set for ${NAME}`, stage: "won", amount: 4500, currency: "CAD" });
    await stubOk(keeper, "CRM", "recordImpliedConsent", { contactId, channel: "sms", reason: "purchase" });
    // Another contact whose history mentions this one's phone and email.
    const other = await stubOk(keeper, "CRM", "upsertContact", { email: "someone.else@example.com", name: "Someone Else" });
    otherId = other.contact.id;
    await stubOk(keeper, "CRM", "appendHistory", otherId, { kind: "note.referral", summary: `Referred by ${PHONE}`, data: { referrer: EMAIL, id: contactId } });
    // A team notification that names the address, and a waiting text message.
    await stubOk(keeper, "NOTIFY", "team", { title: "New walk-in", body: `Call back ${PHONE} or ${EMAIL}` });
    const t = await stubOk(keeper, "NOTIFY", "contact", { contactId, channel: "sms", body: `Hi ${NAME}, your refill is due.` });
    ticketId = t.approvalId;
    // A suppression entry for the address (issue #162): it stays, without the plain address.
    assert.equal((await k.post("/test/suppressions/add", { channel: "email", address: EMAIL, reason: "hard_bounce" })).body.added, true);
  });

  test("only an Owner can delete a contact", async () => {
    const r = await A.post(`/contacts/${contactId}/delete`, {}, marketer);
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, "auth.forbidden");
    assert.equal((await A.get(`/contacts/${contactId}`, owner)).status, 200, "the contact is still there");
    assert.equal((await A.post("/contacts/no-such-contact/delete", {}, owner)).status, 404);
  });

  test("the Owner's deletion removes the contact and lists who must confirm", async () => {
    const r = await A.post(`/contacts/${contactId}/delete`, {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const d = r.body.deletion;
    deletionId = d.id;
    assert.equal(d.deletedBy, owner.user.id);
    assert.deepEqual(d.counts, { timelineEntries: 3, deals: 1, consentRecords: 1, approvalsWithdrawn: 1, sendsEnded: 0, approvalsCleaned: 1 });
    const status = Object.fromEntries(d.plugins.map((p: { plugin: string; status: string }) => [p.plugin, p.status]));
    assert.equal(status[keeper], "waiting");
    assert.equal(status[failer], "waiting");
    assert.equal(status[deaf], "not_subscribed");
    assert.ok(!JSON.stringify(d).includes(EMAIL) && !JSON.stringify(d).includes(NAME), "the deletion record has no personal detail");
    assert.equal((await A.get(`/contacts/${contactId}`, owner)).status, 404);
    assert.equal((await A.post(`/contacts/${contactId}/delete`, {}, owner)).status, 404, "a second deletion finds nothing");
  });

  test("the waiting message to the contact is withdrawn and keeps none of its data", async () => {
    const t = (await k.get(`/test/approvals/${ticketId}`)).body;
    assert.equal(t.state, "withdrawn");
    assert.match(t.withdrawnReason, /deleted on request/);
    for (const s of [EMAIL, PHONE, NAME, contactId]) assert.ok(!JSON.stringify(t).includes(s), `the ticket still holds ${s}`);
    // It still renders for the Owner.
    const one = await A.get(`/approvals/${ticketId}`, owner);
    assert.equal(one.status, 200, JSON.stringify(one.body));
    assert.equal(one.body.approval.state, "withdrawn");
  });

  test("no kernel table holds the contact's data", async () => {
    const scan = (await k.post("/test/scan", { needles: [EMAIL, PHONE, NAME, NOTES] })).body;
    for (const t of ["contacts", "timeline", "deals", "events", "plugin_log", "notifications", "do_not_contact"]) assert.ok(scan.tables.includes(t), `the scan covers ${t}`);
    assert.deepEqual(scan.hits, [], JSON.stringify(scan.hits));
    // The contact's random id stays only in the crm.contact.deleted event,
    // which plugins need to find their own rows.
    const ids = (await k.post("/test/scan", { needles: [contactId] })).body.hits;
    assert.deepEqual(ids.map((h: { table: string; column: string; n: number }) => `${h.table}.${h.column}:${h.n}`), ["events.payload:1"], JSON.stringify(ids));
    // The suppression entry stays in force, keyed by its fingerprint only.
    const sup = (await A.get(`/suppressions?address=${encodeURIComponent(EMAIL)}`, owner)).body.suppressions;
    assert.equal(sup.length, 1, JSON.stringify(sup));
    assert.equal(sup[0].address, null);
    // The other contact keeps their history, with the marker in place.
    const h = (await A.get(`/contacts/${otherId}`, owner)).body.history;
    const referral = h.find((e: { kind: string }) => e.kind === "note.referral");
    assert.equal(referral.summary.text, "Referred by [deleted contact]");
  });

  test("a plugin that confirms is listed as confirmed; one that fails or does not subscribe is listed as not confirmed", async () => {
    const d = await until("the confirmations", async () => {
      const list = (await A.get("/contact-deletions", owner)).body.deletions;
      const one = list.find((x: { id: string }) => x.id === deletionId);
      return one && one.plugins.every((p: { status: string }) => p.status !== "waiting") ? one : null;
    });
    const status = Object.fromEntries(d.plugins.map((p: { plugin: string; status: string }) => [p.plugin, p.status]));
    assert.deepEqual(status, { [deaf]: "not_subscribed", [failer]: "failed", [keeper]: "confirmed" });
    const keptNote = await k.post(`/test/plugins/${keeper}/actions/sql`, { input: { s: "SELECT body FROM notes" } });
    assert.deepEqual(keptNote.body.result.value, [{ body: `forgot ${deletionId}` }]);
    for (const [p, reason] of [
      [failer, "handler failed"],
      [deaf, "not subscribed"],
    ]) {
      const log = (await A.get(`/plugins/${p}/log?attention=1`, owner)).body.log;
      const line = log.find((l: { kind: string }) => l.kind === "contact.deletion.unconfirmed");
      assert.ok(line, `${p} has an attention line`);
      assert.equal(line.data.reason, reason);
      assert.equal(line.data.deletionId, deletionId);
    }
    const ok = (await A.get(`/plugins/${keeper}/log`, owner)).body.log;
    assert.ok(ok.some((l: { kind: string }) => l.kind === "contact.deletion.confirmed"));
  });

  test("the same address added again cannot be sent marketing", async () => {
    const again = await stubOk(keeper, "CRM", "upsertContact", { email: EMAIL.toUpperCase(), phone: "+1 555 010 7788", name: "Back Again" });
    const id = again.contact.id;
    assert.notEqual(id, contactId);
    await stubOk(keeper, "CRM", "recordImpliedConsent", { contactId: id, channel: "sms", reason: "purchase" });
    await stubOk(keeper, "CRM", "recordImpliedConsent", { contactId: id, channel: "email", reason: "purchase" });
    const consent = (await A.get(`/contacts/${id}/consent`, owner)).body.consent.marketing;
    assert.equal(consent.sms.status, "do_not_contact");
    assert.equal(consent.email.status, "do_not_contact");
    const sms = await stub(keeper, "NOTIFY", "contact", { contactId: id, channel: "sms", body: "Refill time!" });
    assert.equal(sms.ok, false);
    assert.match(sms.error!, /do-not-contact list/);
    const email = await stub(keeper, "NOTIFY", "contact", { contactId: id, channel: "email", subject: "Offer", body: "Ten percent off." });
    // The hard bounce recorded before the deletion stops this one first.
    assert.equal(email.ok, false);
    assert.match(email.error!, /bounced permanently/);
    // Not even an Owner can record consent that could never count.
    const rec = await A.post(`/contacts/${id}/consent`, { channel: "email", basis: "express" }, owner);
    assert.equal(rec.status, 403);
    assert.equal(rec.body.error.code, "consent.refused");
    // The list holds fingerprints, never the address.
    const scan = (await k.post("/test/scan", { needles: [EMAIL, "15550107788"] })).body.hits;
    assert.ok(scan.every((h: { table: string }) => h.table !== "do_not_contact"), JSON.stringify(scan));
  });

  test("a deletion does not touch other contacts' consent", async () => {
    const c = await stubOk(keeper, "CRM", "upsertContact", { email: "unrelated@example.com" });
    await stubOk(keeper, "CRM", "recordImpliedConsent", { contactId: c.contact.id, channel: "email", reason: "enquiry" });
    const consent = (await A.get(`/contacts/${c.contact.id}/consent`, owner)).body.consent.marketing;
    assert.equal(consent.email.valid, true);
  });
});

describe("an uninstalled plugin whose data is kept (issue #166)", () => {
  const stash = `stash-${process.pid % 1000}`;
  const b = bundle({ name: stash, scopes: ["crm.contacts.read"] });

  test("is listed as not told, gets an attention line, and its reinstall card lists the deletions it missed", async () => {
    await install(b);
    const un = await A.post(`/plugins/${stash}/uninstall`, { deleteData: false }, owner);
    assert.equal(un.status, 202, JSON.stringify(un.body));
    const done = await k.post(`/test/approvals/${un.body.ticket.approvalId}/approve`, { userId: owner.user.id });
    assert.equal(done.body.approval.result?.value?.ok, true, JSON.stringify(done.body));

    const helper = `helper-${process.pid % 1000}`;
    await install(bundle({ name: helper, scopes: ["crm.contacts.write"] }));
    const c = await stubOk(helper, "CRM", "upsertContact", { email: "kept.data@example.com", name: "Kept Data" });
    const r = await A.post(`/contacts/${c.contact.id}/delete`, {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const d = r.body.deletion;
    assert.equal(d.plugins.find((p: { plugin: string }) => p.plugin === stash)?.status, "kept_data", JSON.stringify(d.plugins));
    const log = (await A.get(`/plugins/${stash}/log?attention=1`, owner)).body.log;
    const line = log.find((l: { kind: string; data: { deletionId?: string } }) => l.kind === "contact.deletion.unconfirmed" && l.data.deletionId === d.id);
    assert.ok(line, JSON.stringify(log));
    assert.equal(line.data.reason, "uninstalled, data kept");

    // The reinstall that restores the data says what it missed: a count and
    // dates, nothing about the person.
    const req = await k.post("/test/plugins/install", { bundle: b, keptData: "restore" });
    assert.equal(req.status, 202, JSON.stringify(req.body));
    const card = (await A.get(`/approvals/${req.body.ticket.approvalId}`, owner)).body.approval;
    assert.deepEqual(card.payload.keptData.missedDeletions, { count: 1, dates: [d.deletedAt] });
    assert.ok(!JSON.stringify(card).includes("kept.data@example.com") && !JSON.stringify(card).includes(c.contact.id));
    const ok = await k.post(`/test/approvals/${req.body.ticket.approvalId}/approve`, { userId: owner.user.id });
    assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
  });
});

describe("an approved message waiting for the daily sending limit (issue #164)", () => {
  const waiter = `waiter-${process.pid % 1000}`;
  const raw = async (id: string) => (await k.get(`/test/approvals/${id}`)).body;
  const setLimits = async (body: Record<string, unknown>) => assert.equal((await A.post("/settings/sending", body, owner)).status, 200);

  test("ends with the kernel's reason, is never sent, and no failure notice goes out", async () => {
    await install(bundle({ name: waiter, contractVersion: "0.3", scopes: ["notify.contact", "crm.contacts.write"] }));
    const c = await stubOk(waiter, "CRM", "upsertContact", { phone: "+15550164777", name: "Waiting Client" });
    const id = c.contact.id as string;
    assert.equal((await A.post(`/contacts/${id}/consent`, { channel: "sms", basis: "express" }, owner)).status, 200);
    const already = (await A.get("/settings/sending", owner)).body.sentToday as number;
    await setLimits({ dailyMessages: Math.max(1, already) });
    if (already === 0) {
      // Use up the one place so the next approved message waits.
      const first = await stubOk(waiter, "NOTIFY", "contact", { contactId: id, channel: "sms", body: "Takes the place." });
      await k.post(`/test/approvals/${first.approvalId}/approve`, { userId: owner.user.id });
    }
    const t = (await stubOk(waiter, "NOTIFY", "contact", { contactId: id, channel: "sms", body: "Waits for tomorrow." })).approvalId as string;
    await k.post(`/test/approvals/${t}/approve`, { userId: owner.user.id });
    assert.ok((await raw(t)).deferredUntil, "the message waits");

    const r = await A.post(`/contacts/${id}/delete`, {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.deletion.counts.sendsEnded, 1);
    const ended = await raw(t);
    assert.equal(ended.state, "approved");
    assert.equal(ended.deferredUntil, undefined);
    const reason = "The contact was deleted on request before this message went out. Nothing was sent.";
    assert.deepEqual(ended.result.value, { ok: false, error: reason, reason });
    assert.ok(!JSON.stringify(ended).includes("Waits for tomorrow") && !JSON.stringify(ended).includes(id));

    // A new day's room and a cron run send nothing.
    await setLimits({ dailyMessages: 1000 });
    await k.request("GET", `/cdn-cgi/handler/scheduled?cron=${encodeURIComponent("* * * * *")}`);
    await sleep(1000);
    const sent = ((await k.get(`/test/fake-core/log?plugin=${waiter}`)).body.entries as any[]).filter((e) => e.binding === "OUTBOUND" && e.args?.[0]?.approvalId === t);
    assert.deepEqual(sent, []);
    // No approval.failed line and no failure notice for it.
    const log = (await A.get(`/plugins/${waiter}/log`, owner)).body.log as { kind: string; data?: { approvalId?: string } }[];
    assert.ok(!log.some((l) => l.kind === "approval.failed" && l.data?.approvalId === t), JSON.stringify(log));
    const notes = (await A.get("/notifications", owner)).body.notifications as { title: string }[];
    assert.ok(!notes.some((n) => n.title === `An approved action of plugin ${waiter} did not go through`), JSON.stringify(notes));
  });
});
