// Issue #164: sending limits, in the local runtime. The Owner's settings
// (read by anyone, changed by an Owner only, every change recorded); the
// per-plugin cap on waiting send requests (notify.contact and http.write
// together), its refusal and its one notice a day; and the daily limit:
// an approved message over it waits for the next UTC day, its card says
// when, and the cron sends it then.
//
// This file has its own kernel: the limits are workspace-wide, so lowering
// them here cannot disturb other test files.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Bundle } from "../contract/v0/validate.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, setBusiness, SMS_OPT_OUT, bundle, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let staff: Session;

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner); // a marketing text message needs it (issue #199)
  marketer = await A.addUser(owner, "marketer", "m@example.test");
  staff = await A.addUser(owner, "staff", "s@example.test");
});

after(async () => {
  await k?.stop();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}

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
async function shown(id: string, as: Session = owner) {
  const r = await A.get("/approvals?state=all", as);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return (r.body.approvals as any[]).find((a) => a.approvalId === id);
}
async function approve(id: string) {
  const digest = await payloadDigest((await shown(id)).payload);
  const r = await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: digest }, owner);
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
const raw = async (id: string) => (await k.get(`/test/approvals/${id}`)).body;
const cron = () => k.request("GET", `/cdn-cgi/handler/scheduled?cron=${encodeURIComponent("* * * * *")}`);

describe("settings", () => {
  test("anyone reads the limits (defaults 2,000 / 1,000 / 50); only an Owner changes them and sees the changes", async () => {
    const s = await A.get("/settings/sending", staff);
    assert.equal(s.status, 200);
    assert.deepEqual(
      { c: s.body.settings.campaignRecipients, d: s.body.settings.dailyMessages, p: s.body.settings.pendingPerPlugin },
      { c: 2000, d: 1000, p: 50 },
    );
    assert.equal(s.body.sentToday, 0);
    assert.equal(s.body.changes, undefined, "changes are for Owners");
    assert.equal((await A.post("/settings/sending", { dailyMessages: 5000 }, marketer)).status, 403);
    assert.equal((await A.post("/settings/sending", { dailyMessages: 5000 }, staff)).status, 403);
    const bad = await A.post("/settings/sending", { dailyMessages: 0 }, owner);
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error?.code ?? bad.body.code, "input.invalid");
    const raised = await setLimits({ campaignRecipients: 2500 });
    assert.equal(raised.settings.campaignRecipients, 2500);
    const change = (raised.changes as any[])[0];
    assert.deepEqual({ setting: change.setting, from: change.from, to: change.to, raised: change.raised, by: change.by }, { setting: "campaignRecipients", from: 2000, to: 2500, raised: true, by: owner.user.id });
    assert.equal(change.byName, "Owner");
    assert.equal((await A.get("/settings/sending", owner)).body.changes.length, 1);
  });
});

describe("waiting send requests per plugin", () => {
  const p = "cap-plugin";
  const other = "cap-other";
  let contactId: string;
  before(async () => {
    const scopes = ["notify.contact", "http.write", "crm.contacts.write"];
    await install(bundle({ name: p, contractVersion: "0.3", scopes, http: { allowedHosts: ["api.partner.test"] } }));
    await install(bundle({ name: other, contractVersion: "0.3", scopes, http: { allowedHosts: ["api.partner.test"] } }));
    contactId = (await stubOk(p, "CRM", "upsertContact", [{ phone: "+15550164001", name: "Cap Client" }])).contact.id;
    assert.equal((await A.post(`/contacts/${contactId}/consent`, { channel: "sms", basis: "express" }, owner)).status, 200);
    await setLimits({ pendingPerPlugin: 2 });
  });

  const sms = (plugin: string) => stub(plugin, "NOTIFY", "contact", [{ contactId, channel: "sms", body: "Hello from the cap test." }]);
  const web = (plugin: string) => stub(plugin, "HTTP", "send", [{ url: "https://api.partner.test/x", method: "POST", body: "{}", purpose: "Tell the partner." }]);
  const title = `Plugin ${p} reached its waiting send limit`;

  test("messages and web requests count together; one over is refused with the kernel's reason and nothing is queued; the Owners get one notice", async () => {
    const first = await sms(p);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal((await web(p)).ok, true);
    const before = ((await A.get(`/approvals?plugin=${p}`, owner)).body.approvals as any[]).length;
    for (const refused of [await sms(p), await web(p)]) {
      assert.equal(refused.ok, false);
      assert.match(refused.error!, new RegExp(`Plugin ${p} already has 2 send requests waiting for sign-off, the most an Owner allows for one plugin\\. Nothing was queued\\.`));
    }
    assert.equal(((await A.get(`/approvals?plugin=${p}`, owner)).body.approvals as any[]).length, before, "no ticket was made");
    const n = await notices(title);
    assert.equal(n.length, 1, "one notice, though two were refused");
    assert.equal(n[0].source, "core");
    assert.equal(((await A.get("/notifications", staff)).body.notifications as any[]).filter((x) => x.title === title).length, 0, "Owners only");
    // Another plugin has its own count.
    assert.equal((await sms(other)).ok, true);
    // Once one is decided there is room again.
    const r = await A.post(`/approvals/${first.value.approvalId}/decision`, { decision: "reject" }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await sms(p)).ok, true);
    assert.equal((await sms(p)).ok, false);
    assert.equal((await notices(title)).length, 1, "still one notice today");
  });

  test("a raised cap applies to the next request at once", async () => {
    await setLimits({ pendingPerPlugin: 3 });
    assert.equal((await sms(p)).ok, true);
    assert.equal((await sms(p)).ok, false);
  });
});

describe("messages per day", () => {
  const p = "day-plugin";
  let contactId: string;
  before(async () => {
    await install(bundle({ name: p, contractVersion: "0.3", scopes: ["notify.contact", "crm.contacts.write", "crm.timeline.read"] }));
    contactId = (await stubOk(p, "CRM", "upsertContact", [{ phone: "+15550164002", name: "Day Client" }])).contact.id;
    assert.equal((await A.post(`/contacts/${contactId}/consent`, { channel: "sms", basis: "express" }, owner)).status, 200);
    await setLimits({ pendingPerPlugin: 50 });
  });

  const queue = async (body: string) => (await stubOk(p, "NOTIFY", "contact", [{ contactId, channel: "sms", body }])).approvalId as string;

  test("over the limit an approved message waits for the next UTC day, the card says when, and the cron sends it then", async () => {
    const already = (await A.get("/settings/sending", owner)).body.sentToday as number;
    await setLimits({ dailyMessages: already + 1 });
    const first = await queue("First of the day.");
    const second = await queue("Second of the day.");
    await approve(first);
    assert.equal((await raw(first)).result.value.ok, true);

    const waiting = await approve(second);
    assert.equal(waiting.state, "approved");
    const midnight = new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 + 86_400_000).toISOString();
    const stored = await raw(second);
    assert.equal(stored.result, undefined, "not performed: no result yet");
    assert.equal(stored.deferredUntil, midnight);
    assert.deepEqual((await outbound(p)).map((e) => e.args[0].message.body), [`First of the day.\n${SMS_OPT_OUT}`], "the second was not sent");
    const card = await shown(second);
    assert.equal(card.deferredUntil, midnight, "the card says when it goes");
    assert.equal(card.failure, undefined);
    const log = ((await A.get(`/plugins/${p}/log`, owner)).body.log as any[]).find((l) => l.kind === "approval.deferred");
    assert.match(log.message, new RegExp(`Sign-off ${second} was approved\\. The daily sending limit \\(\\d+ messages a day, UTC\\) was reached, so this approved message waits and goes out after ${midnight.replace(/\./g, "\\.")} \\(UTC\\)\\.`));
    assert.equal((await notices("Messages reached the daily sending limit")).length, 1);
    // The decision route answers with the same view.
    assert.equal(waiting.deferredUntil, midnight);

    // Still the same day: when it comes due it waits again, to the next midnight.
    await k.post(`/test/approvals/${second}/deferred-due`, {});
    await cron();
    await until("waits again", async () => (await raw(second)).deferredUntil === midnight);
    assert.equal((await outbound(p)).length, 1);
    assert.equal((await notices("Messages reached the daily sending limit")).length, 1, "one notice a day");

    // A new day's room (here: a raised limit, which applies at once): the cron sends it.
    await setLimits({ dailyMessages: already + 2 });
    await k.post(`/test/approvals/${second}/deferred-due`, {});
    await cron();
    const done = await until("sent by the cron", async () => {
      const a = await raw(second);
      return a.result ? a : null;
    });
    assert.equal(done.result.value.ok, true, JSON.stringify(done.result));
    assert.equal(done.deferredUntil, undefined);
    assert.deepEqual((await outbound(p)).map((e) => e.args[0].message.body), [`First of the day.\n${SMS_OPT_OUT}`, `Second of the day.\n${SMS_OPT_OUT}`]);
    assert.equal((await shown(second)).deferredUntil, undefined);
    assert.equal((await A.get("/settings/sending", staff)).body.sentToday, already + 2);
    const history = await stubOk(p, "CRM", "getHistory", [contactId]);
    assert.ok(history.some((h: any) => h.kind === "message.sent" && h.summary.text.includes(second)));
  });

  test("negative: a send the channel refuses gives its place back, and consent is checked again before a waiting message goes", async () => {
    const already = (await A.get("/settings/sending", owner)).body.sentToday as number;
    await setLimits({ dailyMessages: already + 1 });
    const fails = await queue("Will fail.");
    await k.post("/test/fake-core/channel-fails", { on: true });
    try {
      await approve(fails);
    } finally {
      await k.post("/test/fake-core/channel-fails", { on: false });
    }
    assert.equal((await raw(fails)).result.value.ok, false);
    assert.equal((await A.get("/settings/sending", owner)).body.sentToday, already, "the failed send took no place");

    const ok = await queue("Fits.");
    await approve(ok);
    const late = await queue("Waits, then the client says stop.");
    await approve(late);
    assert.ok((await raw(late)).deferredUntil);
    assert.equal((await A.post(`/contacts/${contactId}/consent`, { channel: "sms", basis: "withdrawn" }, staff)).status, 200);
    await setLimits({ dailyMessages: already + 5 });
    await k.post(`/test/approvals/${late}/deferred-due`, {});
    await cron();
    const done = await until("performed by the cron", async () => {
      const a = await raw(late);
      return a.result ? a : null;
    });
    assert.equal(done.result.value.ok, false);
    assert.match(done.result.value.reason, /Nothing was sent\./);
    assert.ok(!(await outbound(p)).some((e) => e.args[0].approvalId === late));
  });

  test("at most once: a send whose run stopped is ended, never sent again; one past its life is ended by its Workflow, never sent", async () => {
    const id = (await stubOk(p, "CRM", "upsertContact", [{ phone: "+15550164003", name: "Once Client" }])).contact.id as string;
    assert.equal((await A.post(`/contacts/${id}/consent`, { channel: "sms", basis: "express" }, owner)).status, 200);
    const send = async (body: string) => (await stubOk(p, "NOTIFY", "contact", [{ contactId: id, channel: "sms", body }])).approvalId as string;
    const already = (await A.get("/settings/sending", owner)).body.sentToday as number;
    await setLimits({ dailyMessages: already });
    const [leasedNow, stopped, expired] = [await send("Being sent now."), await send("Run stopped."), await send("Too late.")];
    for (const t of [leasedNow, stopped, expired]) {
      await approve(t);
      assert.ok((await raw(t)).deferredUntil, "waiting");
      await k.post(`/test/approvals/${t}/deferred-due`, {});
    }
    await k.post(`/test/approvals/${leasedNow}/backdate`, { leaseMinutesAgo: 5 });
    await k.post(`/test/approvals/${stopped}/backdate`, { leaseMinutesAgo: 16 });
    await k.post(`/test/approvals/${expired}/backdate`, { expired: true });
    await setLimits({ dailyMessages: already + 10 });
    await cron();
    const ended = await until("the stopped send is ended", async () => {
      const a = await raw(stopped);
      return a.result ? a : null;
    });
    assert.deepEqual(ended.result.value, { ok: false, error: DEFERRED_STOPPED, reason: DEFERRED_STOPPED });
    assert.equal((await shown(stopped)).failure.reason, DEFERRED_STOPPED);
    await sleep(1500);
    assert.equal((await raw(leasedNow)).result, undefined, "a lease that is not stale is left alone");
    assert.equal((await raw(expired)).result, undefined, "past its life: not claimed");
    const sentNow = (await outbound(p)).map((e) => e.args[0].approvalId);
    for (const t of [leasedNow, stopped, expired]) assert.ok(!sentNow.includes(t), "none of them was sent");

    const r = await k.post(`/test/approvals/${expired}/end-expired-deferred`, {});
    assert.equal(r.body.ended, true);
    assert.deepEqual((await raw(expired)).result.value, { ok: false, error: DEFERRED_EXPIRED, reason: DEFERRED_EXPIRED });
    assert.equal((await k.post(`/test/approvals/${expired}/end-expired-deferred`, {})).body.ended, false, "once");
    const log = ((await A.get(`/plugins/${p}/log?attention=1`, owner)).body.log as any[]).filter((l) => l.kind === "approval.failed").map((l) => l.message);
    assert.ok(log.includes(`Sign-off ${stopped} was approved, but it did not go through: ${DEFERRED_STOPPED}`));
    assert.ok(log.includes(`Sign-off ${expired} was approved, but it did not go through: ${DEFERRED_EXPIRED}`));
  });
});

const DEFERRED_STOPPED = "The run sending this approved message stopped before it finished, so it may have been sent. It is not sent again; check before asking again.";
const DEFERRED_EXPIRED = "Its 30-day life ended while it waited for the daily sending limit. Nothing was sent.";
