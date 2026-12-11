// Issue #155: a provider plugin described in the manifest carries approved
// text messages, in the local runtime with FakeCore off (so no test channel
// stands in), and a local server standing in for the fictional
// api.example.com of docs/contract.md section 3. The pure parts (validator,
// body, id, failures, email) are in scripts/providers.unit.test.ts.
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { payloadDigest } from "../src/shell/digest.ts";
import { signPluginEvents } from "../worker/kernel/provider-events.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, type Session } from "./kit.ts";
import { providerBundle as exampleProvider } from "./provider-example.ts";

const KEY = "sk_example_key_never_shown";
const HOOK_SECRET = "hook_secret_from_the_provider";
const UPSTREAM = "UPSTREAM-PROVIDER-TEXT-NEVER-SHOWN";
const PROVIDER = `example-sms-${process.pid % 1000}`;
const SENDER = `sender-${process.pid % 1000}`;
const TO = "+15550100123";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let server: Server;
let contactId: string;
let answer: () => { status: number; body: string } = () => ({ status: 201, body: JSON.stringify({ message: { id: "msg_1" } }) });
const seen: { url: string; method: string; headers: IncomingHttpHeaders; body: string }[] = [];

const providerBundle = () => exampleProvider({ name: PROVIDER });

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ url: req.url ?? "", method: req.method ?? "", headers: req.headers, body });
      const a = answer();
      res.writeHead(a.status, { "content-type": "application/json" });
      res.end(a.body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  k = await startKernel({ fakeCore: false, vars: { TEST_HTTP_ORIGINS: JSON.stringify({ "api.example.com": origin }) } });
  A = api(k);
  owner = await A.setup();
  marketer = await A.addUser(owner, "marketer", "marketer@example.test");
  const res = await k.post("/test/plugins/install", { bundle: bundle({ name: SENDER, contractVersion: "0.3", scopes: ["crm.contacts.write", "notify.contact"], transactionalMessages: [{ name: "reminder", title: "Appointment reminder", description: "The time of a booked appointment." }] }) });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  assert.equal((await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id })).body.approval.result?.value?.ok, true);
  contactId = (await run("CRM", "upsertContact", [{ phone: TO, name: "Jane" }])).contact.id;
  assert.equal((await A.post(`/contacts/${contactId}/consent`, { channel: "sms", basis: "express" }, owner)).status, 200);
});

after(async () => {
  server?.closeAllConnections();
  await new Promise((r) => server?.close(r));
  await k?.stop();
});

async function run(binding: string, method: string, args: unknown[]) {
  const r = await A.post(`/plugins/${SENDER}/actions/call`, { input: { o: { binding, method, args } } }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.result.ok, true, JSON.stringify(r.body));
  return r.body.result.value;
}

// Transactional unless said otherwise: a marketing text message is refused
// while a provider carries SMS (manager decision on PR #198).
async function ask(body: string, marketing = false): Promise<string> {
  return (await run("NOTIFY", "contact", [{ contactId, channel: "sms", body, ...(marketing ? {} : { messageClass: "reminder" }) }])).approvalId;
}
async function approve(id: string) {
  const card = ((await A.get("/approvals?state=pending", owner)).body.approvals as any[]).find((a) => a.approvalId === id);
  const r = await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest(card.payload) }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.approval;
}
const sendAndApprove = async (body = "Your appointment is at 10:00 tomorrow.") => approve(await ask(body));
let waitingMarketing: string;
// Issue #160: SMS campaigns made before the pick (a campaign is always
// marketing).
const MARKETING_SMS = "Marketing text messages are not sent yet: they need an opt-out line, which is not built.";
let smsSegment: string;
let campaignSending: { campaignId: string; approvalId: string };
let campaignWaiting: { campaignId: string; approvalId: string };
async function smsCampaign(): Promise<{ status: number; body: any }> {
  return A.post("/campaigns", { name: "Spring offer", segmentId: smsSegment, channel: "sms", body: "Hi {{ contact.firstName | there }}, 20% off this week." }, marketer);
}
const sentEntries = async () => ((await A.get(`/contacts/${contactId}`, owner)).body.history as any[]).filter((h) => h.kind === "message.sent");
const channels = async (s: Session = owner) => (await A.get("/settings/channels", s)).body.channels as any[];

describe("a provider plugin for text messages", () => {
  test("its install card shows the endpoint, the key and what leaves; it installs with no http scope", async () => {
    const res = await k.post("/test/plugins/install", { bundle: providerBundle() });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const ticket = (await k.get(`/test/approvals/${res.body.ticket.approvalId}`)).body;
    const item = (ticket.request.items as { label: string; text: string }[]).find((i) => i.label === "Provider for text messages");
    assert.ok(item, JSON.stringify(ticket.request.items));
    assert.match(item.text, /every approved text message goes to POST https:\/\/api\.example\.com\/v1\/messages\./);
    assert.match(item.text, /What leaves for api\.example\.com: the recipient's address or number, your sender, the message text\./);
    assert.match(item.text, /Fixed values it adds: options\.kind=sms\. Sent with the key api-key\. At most 500 messages a day/);
    const done = (await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id })).body;
    assert.equal(done.approval.result?.value?.ok, true, JSON.stringify(done));
    assert.equal((await A.post(`/plugins/${PROVIDER}/credentials/api-key`, { secret: KEY }, owner)).status, 200);
  });

  test("installing it changes nothing: until an Owner picks it, a text message has no channel", async () => {
    const a = await sendAndApprove();
    assert.equal(a.failure.reason, "No text message (SMS) channel is connected yet, so nothing was sent.");
    assert.equal(seen.length, 0);
    // A marketing text asked for before any provider is picked; approved later.
    waitingMarketing = await ask("20% off this week.", true);
  });

  test("an SMS campaign made before any provider is picked waits for sign-off as usual (issue #160)", async () => {
    const tag = `sms${process.pid % 1000}`;
    assert.equal((await k.post("/test/contacts/seed", { prefix: tag, count: 3, tag, channel: "sms" })).status, 200);
    const seg = await A.post("/segments", { name: "Text list", rule: { all: [{ type: "tag", tag }] } }, owner);
    assert.equal(seg.status, 201, JSON.stringify(seg.body));
    smsSegment = seg.body.segment.id;
    for (const which of ["sending", "waiting"] as const) {
      const r = await smsCampaign();
      assert.equal(r.status, 202, JSON.stringify(r.body));
      assert.equal(r.body.recipients, 3);
      const c = { campaignId: r.body.campaignId, approvalId: r.body.ticket.approvalId };
      if (which === "sending") campaignSending = c;
      else campaignWaiting = c;
    }
    // Approved now; nothing is sent until the cron runs.
    const a = await approve(campaignSending.approvalId);
    assert.equal(a.failure, undefined, JSON.stringify(a));
    assert.equal((await A.get(`/campaigns/${campaignSending.campaignId}`, owner)).body.campaign.state, "sending");
  });

  test("Settings list it; only an Owner picks it, for its own channel, with a valid sender", async () => {
    const sms = (await channels()).find((c) => c.channel === "sms");
    assert.equal(sms.choice, null);
    assert.deepEqual(sms.providers.map((p: any) => [p.plugin, p.host]), [[PROVIDER, "api.example.com"]]);
    const seenByMarketer = (await channels(marketer)).find((c) => c.channel === "sms");
    assert.deepEqual(seenByMarketer.providers, [{ plugin: PROVIDER, displayName: `Test ${PROVIDER}` }], "hosts are an Owner's business (issue #61)");
    assert.equal((await A.post("/settings/channels", { channel: "sms", plugin: PROVIDER }, marketer)).status, 403);
    assert.equal((await A.post("/settings/channels", { channel: "email", plugin: PROVIDER }, owner)).status, 400, "an SMS provider cannot carry email");
    assert.equal((await A.post("/settings/channels", { channel: "sms", plugin: SENDER }, owner)).status, 400, "not a provider");
    assert.equal((await A.post("/settings/channels", { channel: "sms", plugin: PROVIDER, sender: "5550100100" }, owner)).status, 400, "not full international form");
    assert.equal((await A.post("/settings/channels", { channel: "sms", plugin: PROVIDER, extra: 1 }, owner)).status, 400);
    const r = await A.post("/settings/channels", { channel: "sms", plugin: PROVIDER, sender: "+15550100100" }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const now = r.body.channels.find((c: any) => c.channel === "sms");
    assert.equal(now.choice.plugin, PROVIDER);
    assert.equal(now.choice.sender, "+15550100100");
  });

  test("an approved text message goes to the endpoint with the key in its header and exactly the approved body; message.sent names the provider", async () => {
    const a = await sendAndApprove();
    assert.equal(a.failure, undefined, JSON.stringify(a));
    assert.equal(seen.length, 1);
    const s = seen[0];
    assert.equal(s.method, "POST");
    assert.equal(s.url, "/v1/messages");
    assert.equal(s.headers["x-api-key"], KEY);
    assert.equal(s.headers.authorization, undefined);
    assert.equal(s.headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(s.body), { to: TO, from: "+15550100100", body: "Your appointment is at 10:00 tomorrow.", options: { kind: "sms" } });
    const entries = await sentEntries();
    assert.equal(entries.length, 1);
    assert.match(entries[0].summary.text, new RegExp(`^Sent via plugin:${PROVIDER} to \\+15550100123, approved in `));
    assert.equal(entries[0].data.value?.providerRef ?? entries[0].data.providerRef, "msg_1");
  });

  test("marketing text messages are refused while a provider carries SMS: no ticket now, and a waiting one is not sent", async () => {
    const r = await A.post(`/plugins/${SENDER}/actions/call`, { input: { o: { binding: "NOTIFY", method: "contact", args: [{ contactId, channel: "sms", body: "20% off this week." }] } } }, owner);
    assert.equal(r.body.result.ok, false, JSON.stringify(r.body));
    assert.match(JSON.stringify(r.body.result), /Marketing text messages are not sent yet: they need an opt-out line, which is not built\. Nothing was queued\./);
    const before = seen.length;
    const a = await approve(waitingMarketing);
    assert.equal(a.failure.reason, "Marketing text messages are not sent yet: they need an opt-out line, which is not built. Nothing was sent.");
    assert.equal(seen.length, before, "nothing reached the provider");
  });

  test("SMS campaigns through the provider are refused: not made, failed at approval, and one already sending stops once with nothing sent (issue #160)", async () => {
    const before = seen.length;
    const made = await smsCampaign();
    assert.equal(made.status, 422, JSON.stringify(made.body));
    assert.match(JSON.stringify(made.body), /campaign\.sms-marketing/);
    assert.ok(JSON.stringify(made.body).includes(`${MARKETING_SMS} Nothing was created.`), JSON.stringify(made.body));

    const a = await approve(campaignWaiting.approvalId);
    assert.equal(a.failure.reason, `${MARKETING_SMS} Nothing was sent.`);
    const waiting = (await A.get(`/campaigns/${campaignWaiting.campaignId}`, owner)).body.campaign;
    assert.equal(waiting.state, "failed");
    assert.equal(waiting.counts.total, 0, "its list is dropped");

    const notices = async () => ((await A.get("/notifications", owner)).body.notifications as { title: string; body: string }[]).filter((x) => x.title === "A campaign did not reach everyone" && x.body.includes(campaignSending.campaignId));
    const noticesBefore = (await notices()).length;
    const run = (await k.post("/test/campaigns/run", {})).body;
    assert.equal(run.handled, 1, "the first recipient's refusal stops the campaign");
    const c = (await A.get(`/campaigns/${campaignSending.campaignId}`, owner)).body.campaign;
    assert.equal(c.state, "stopped");
    assert.match(c.reason, /^Marketing text messages are not sent yet/);
    assert.equal(c.counts.sent, 0);
    assert.equal(c.counts.cancelled, 3);
    assert.equal((await k.post("/test/campaigns/run", {})).body.handled, 0, "a stopped campaign sends nothing more");
    assert.equal(seen.length, before, "nothing reached the provider");
    assert.equal((await notices()).length, noticesBefore + 1, "one notice");
  });

  test("a refusal is in kernel words, by the description's mapping; no provider text anywhere", async () => {
    answer = () => ({ status: 402, body: JSON.stringify({ error: UPSTREAM }) });
    const a = await sendAndApprove("Second message.");
    assert.ok(a.failure, JSON.stringify(a));
    assert.match(a.failure.reason, new RegExp(`^The provider ${PROVIDER} refused the text message because of the account there`));
    answer = () => ({ status: 201, body: JSON.stringify({ message: { id: `${UPSTREAM} <b>` } }) });
    const b = await sendAndApprove("Third message.");
    assert.match(b.failure.reason, /answered without a message id where its description says/);
    const everything = JSON.stringify([
      (await A.get("/approvals?state=all", owner)).body,
      (await A.get(`/plugins/${SENDER}/log`, owner)).body,
      (await A.get(`/contacts/${contactId}`, owner)).body,
      (await k.get(`/test/approvals/${a.approvalId}`)).body,
      (await k.get(`/test/approvals/${b.approvalId}`)).body,
    ]);
    assert.ok(!everything.includes(UPSTREAM), "provider text shown");
    assert.ok(!everything.includes(KEY), "the key leaked");
    assert.equal((await sentEntries()).length, 1, "failed sends are not on the timeline");
    answer = () => ({ status: 201, body: JSON.stringify({ message: { id: "msg_2" } }) });
  });

  test("signed delivery callbacks put the number on the suppression list; a bad signature gets the one refusal", async () => {
    assert.equal((await A.post(`/settings/provider-events/${PROVIDER}/secret`, { secret: HOOK_SECRET }, marketer)).status, 403);
    const set = await A.post(`/settings/provider-events/${PROVIDER}/secret`, { secret: HOOK_SECRET }, owner);
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal(set.body.secret, undefined, "a pasted secret is not repeated");
    const status = (await A.get("/settings/provider-events", owner)).body.providers as any[];
    assert.equal(status.find((p) => p.provider === PROVIDER)?.connected, true);
    const body = JSON.stringify({ events: [{ status: "opted_out", to: TO, note: UPSTREAM }, { status: "delivered", to: TO }] });
    const ts = Math.floor(Date.now() / 1000);
    const post = async (sig: string, t = ts) => {
      const r = (await k.post("/test/public-loopback", { path: `/_os/p/${PROVIDER}`, method: "POST", headers: { "content-type": "application/json", "x-example-signature": sig, "x-example-timestamp": String(t) }, body })).body;
      return { status: r.status, text: Buffer.from(r.body, "base64").toString("utf8") };
    };
    const good = `v1=${await signPluginEvents(HOOK_SECRET, body, ts, "hex")}`;
    assert.equal((await post(`v1=${await signPluginEvents("wrong", body, ts, "hex")}`)).status, 401);
    assert.equal((await post(good, ts - 3600)).status, 401, "stale timestamp");
    assert.equal((await post(good.slice(3))).status, 401, "missing prefix");
    const ok = await post(good);
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual(JSON.parse(ok.text), { accepted: 1, ignored: 1 });
    const list = (await A.get(`/suppressions?address=${encodeURIComponent(TO)}`, owner)).body.suppressions as any[];
    assert.equal(list.length, 1, JSON.stringify(list));
    assert.equal(list[0].reason, "stop");
    assert.equal(list[0].source, PROVIDER);
    assert.ok(!JSON.stringify(list).includes(UPSTREAM));
    // A STOP withdraws the contact's consent to marketing text messages.
    const consent = (await A.get(`/contacts/${contactId}/consent`, owner)).body.consent.marketing.sms;
    assert.equal(consent.valid, false, JSON.stringify(consent));
    assert.equal(consent.status, "withdrawn");
  });

  test("uninstalling it clears the pick and its callback secret", async () => {
    const u = await A.post(`/plugins/${PROVIDER}/uninstall`, { deleteData: true }, owner);
    assert.equal(u.status, 202, JSON.stringify(u.body));
    assert.equal((await k.post(`/test/approvals/${u.body.ticket.approvalId}/approve`, { userId: owner.user.id })).body.approval.result?.value?.ok, true);
    const sms = (await channels()).find((c) => c.channel === "sms");
    assert.equal(sms.choice, null);
    assert.deepEqual(sms.providers, []);
    assert.equal((await A.get("/settings/provider-events", owner)).body.providers.some((p: any) => p.provider === PROVIDER), false);
  });
});
