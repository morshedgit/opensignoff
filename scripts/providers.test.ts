// Issue #155: a provider plugin described in the manifest carries approved
// text messages (issue #199: marketing ones with the kernel's opt-out line), in the local runtime with FakeCore off (so no test channel
// stands in), and a local server standing in for the fictional
// api.example.com of docs/contract.md section 3. The pure parts (validator,
// body, id, failures, email) are in scripts/providers.unit.test.ts.
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { payloadProblems, payloadView } from "../src/shell/approvals.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { textContent } from "../src/shell/vdom.ts";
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

// Transactional unless said otherwise: a marketing text message needs a
// provider that reports STOP replies (issue #199).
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
const LINE = "Nail Studio: Reply STOP to opt out.";
const askMarketing = (body: string) => A.post(`/plugins/${SENDER}/actions/call`, { input: { o: { binding: "NOTIFY", method: "contact", args: [{ contactId, channel: "sms", body }] } } }, owner);
const refusal = (r: { body: any }) => {
  assert.equal(r.body.result.ok, false, JSON.stringify(r.body));
  return JSON.stringify(r.body.result);
};
// Issue #160 and #199: SMS campaigns through the provider.
let smsSegment: string;
async function smsCampaign(): Promise<{ status: number; body: any }> {
  return A.post("/campaigns", { name: "Spring offer", segmentId: smsSegment, channel: "sms", body: "Hi {{ contact.firstName | there }}, 20% off this week." }, marketer);
}
async function madeCampaign(): Promise<{ campaignId: string; approvalId: string }> {
  const r = await smsCampaign();
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.equal(r.body.recipients, 3);
  return { campaignId: r.body.campaignId, approvalId: r.body.ticket.approvalId };
}
const campaign = async (id: string) => (await A.get(`/campaigns/${id}`, owner)).body.campaign;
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
    // No provider that reports STOP replies is picked: no marketing ticket.
    assert.match(refusal(await askMarketing("20% off this week.")), /no provider that reports STOP replies is chosen for text messages, so a person who replies STOP to the opt-out line could not be stopped\. An Owner picks one in Settings\. Nothing was queued\./);
  });

  test("an SMS campaign is not made while no provider that reports STOP replies is picked (issues #160, #199)", async () => {
    const tag = `sms${process.pid % 1000}`;
    assert.equal((await k.post("/test/contacts/seed", { prefix: tag, count: 3, tag, channel: "sms" })).status, 200);
    const seg = await A.post("/segments", { name: "Text list", rule: { all: [{ type: "tag", tag }] } }, owner);
    assert.equal(seg.status, 201, JSON.stringify(seg.body));
    smsSegment = seg.body.segment.id;
    const r = await smsCampaign();
    assert.equal(r.status, 422, JSON.stringify(r.body));
    assert.match(JSON.stringify(r.body), /campaign\.sms-marketing/);
    assert.match(JSON.stringify(r.body), /no provider that reports STOP replies is chosen for text messages.*Nothing was created\./);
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

  test("a marketing text message (#199): refused until STOP replies can arrive, then sent with the opt-out line the card shows", async () => {
    assert.match(refusal(await askMarketing("20% off this week.")), /its callback secret is not connected, so STOP replies to the opt-out line would not reach opensignoff\. An Owner connects it in Settings\. Nothing was queued\./);
    assert.equal((await A.post(`/settings/provider-events/${PROVIDER}/secret`, { secret: HOOK_SECRET }, owner)).status, 200);
    assert.match(refusal(await askMarketing("20% off this week.")), /The business name is not set yet, and every marketing text message ends with it in its opt-out line\. An Owner sets it in Settings, Business\. Nothing was queued\./);
    assert.equal((await A.post("/settings/business", { name: "Nail Studio", address: "1 Main St, Example City" }, owner)).status, 200);
    // The line counts toward the 10000-character limit.
    assert.match(refusal(await askMarketing("x".repeat(10_000 - LINE.length))), new RegExp(`body must be at most ${10_000 - 1 - LINE.length} characters for a marketing text message`));
    assert.ok(await ask("x".repeat(10_000 - 1 - LINE.length), true), "exactly fits");
    // The card shows the line; the send adds it on a line of its own.
    const id = await ask("20% off this week.", true);
    const card = ((await A.get("/approvals?state=pending", owner)).body.approvals as any[]).find((a) => a.approvalId === id);
    assert.equal(card.payload.footer.text, LINE);
    assert.equal(card.payload.footer.business.name, "Nail Studio");
    const before = seen.length;
    const a = await approve(id);
    assert.equal(a.failure, undefined, JSON.stringify(a));
    assert.equal(JSON.parse(seen[before].body).body, `20% off this week.\n${LINE}`);
    // A transactional text message has no line.
    assert.equal((await sendAndApprove("See you at 10:00.")).failure, undefined);
    assert.equal(JSON.parse(seen[before + 1].body).body, "See you at 10:00.");
    // The business name changed while it waited (the #190 check): not sent.
    const renamed = await ask("Last day!", true);
    assert.equal((await A.post("/settings/business", { name: "Nail Studio Two", address: "1 Main St, Example City" }, owner)).status, 200);
    assert.equal((await approve(renamed)).failure.reason, "The business name in Settings, Business changed after this text message was approved, and every marketing text message ends with it in its opt-out line, so what was approved is no longer what would go out. Nothing was sent. Ask for the message again, so the new line can be approved.");
    assert.equal((await A.post("/settings/business", { name: "Nail Studio", address: "1 Main St, Example City" }, owner)).status, 200);
    // The callback secret removed while it waited: not sent.
    const waiting = await ask("Last day!", true);
    assert.equal((await A.call("DELETE", `/settings/provider-events/${PROVIDER}/secret`, { session: owner })).status, 200);
    assert.match((await approve(waiting)).failure.reason, /its callback secret is not connected, so STOP replies to the opt-out line would not reach opensignoff\. An Owner connects it in Settings\. Nothing was sent\./);
    assert.equal(seen.length, before + 2, "nothing else reached the provider");
  });

  test("a transactional text message whose class an update removed is marketing at send, and has no approved opt-out line: not sent (#199)", async () => {
    const id = await ask("See you at 10:00.");
    const up = await k.post(`/test/plugins/${SENDER}/upgrade`, { bundle: bundle({ name: SENDER, version: "1.0.1", contractVersion: "0.3", scopes: ["crm.contacts.write", "notify.contact"] }) });
    assert.equal(up.status, 202, JSON.stringify(up.body));
    assert.equal((await k.post(`/test/approvals/${up.body.ticket.approvalId}/approve`, { userId: owner.user.id })).body.approval.result?.value?.ok, true);
    const before = seen.length;
    assert.equal((await approve(id)).failure.reason, "This marketing text message was approved without the opt-out line that every marketing text message ends with, so what was approved is not what would go out. Nothing was sent. Ask for the message again, so the line can be approved.");
    assert.equal(seen.length, before);
  });

  test("an SMS campaign (#199): made only once STOP replies can arrive; every text carries the opt-out line the card shows; a removed secret stops it", async () => {
    // The previous test left the callback secret removed.
    const none = await smsCampaign();
    assert.equal(none.status, 422, JSON.stringify(none.body));
    assert.match(JSON.stringify(none.body), /its callback secret is not connected.*Nothing was created\./);
    assert.equal((await A.post(`/settings/provider-events/${PROVIDER}/secret`, { secret: HOOK_SECRET }, owner)).status, 200);
    const sending = await madeCampaign();
    const later = await madeCampaign();
    const waiting = await madeCampaign();
    // The card shows the line, from the business as it is now.
    const card = ((await A.get("/approvals?state=pending", owner)).body.approvals as any[]).find((a) => a.approvalId === sending.approvalId);
    assert.equal(card.payload.footer.text, LINE);
    assert.equal(card.payload.footer.fallbackSubject, null);
    assert.deepEqual(payloadProblems(card.payload), []);
    const shown = textContent(payloadView(card.payload, "requester"));
    assert.ok(shown.includes(`opensignoff adds this line below every message, on a line of its own:${LINE}`), shown);
    // Without the line, the card offers no Approve.
    assert.ok(payloadProblems({ ...card.payload, footer: undefined }).includes("The opt-out line every marketing text message ends with is missing."));
    // Approved and sent: each of the three texts ends with the line.
    const before = seen.length;
    assert.equal((await approve(sending.approvalId)).failure, undefined);
    for (let i = 0; i < 5 && (await campaign(sending.campaignId)).state === "sending"; i++) await k.post("/test/campaigns/run", {});
    const c = await campaign(sending.campaignId);
    assert.equal(c.state, "done", JSON.stringify(c));
    assert.equal(c.counts.sent, 3);
    const bodies = seen.slice(before).map((x) => JSON.parse(x.body).body as string);
    assert.equal(bodies.length, 3);
    for (const b of bodies) assert.match(b, new RegExp(`^Hi \\S+, 20% off this week\\.\\n${LINE.replace(/\./g, "\\.")}$`), b);
    // Approved, then the secret is removed before it sends: it stops once, nothing sent.
    assert.equal((await approve(later.approvalId)).failure, undefined);
    assert.equal((await A.call("DELETE", `/settings/provider-events/${PROVIDER}/secret`, { session: owner })).status, 200);
    await k.post("/test/campaigns/run", {});
    const stopped = await campaign(later.campaignId);
    assert.equal(stopped.state, "stopped", JSON.stringify(stopped));
    assert.match(stopped.reason, /its callback secret is not connected/);
    assert.equal(stopped.counts.sent, 0);
    // Approved with the secret gone: fails at approval and drops its list.
    assert.match((await approve(waiting.approvalId)).failure.reason, /its callback secret is not connected, so STOP replies to the opt-out line would not reach opensignoff\. An Owner connects it in Settings\. Nothing was sent\./);
    assert.equal((await campaign(waiting.campaignId)).state, "failed");
    assert.equal(seen.length, before + 3, "nothing else reached the provider");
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
