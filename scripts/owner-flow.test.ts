// Issue #214: one Owner, end to end from an MCP client.
//
// The flow: connect an MCP client, ask it to add a contact and send that
// contact a campaign email, then accept the campaign in the app. One Owner,
// one MCP token, no second user:
//
//   1. over /mcp: save_contact, with a name, an email and "agreed" for email;
//   2. over /mcp: save_segment, then request_campaign;
//   3. over /api, as the Owner: the business details and the email sender
//      (the flow needs both, and request_campaign says so), the approval
//      card, and the approval of exactly what the card showed;
//   4. the minute cron sends: one email, with the rendered body, the
//      business footer and the person's unsubscribe link.
//
// The kernel runs in Wrangler's local runtime with FakeCore off, so no test
// channel stands in. The email leaves through an email provider plugin whose
// endpoint, the fictional api.example.com, is a local server here: it is
// handed exactly the email the kernel's own Cloudflare Email Service channel
// sends (email-channel.ts prepareEmail), which is how this test reads the
// footer and the link. Installing and picking that provider is scaffolding
// (the /test routes); a deployed site with the Email Service binding needs
// neither.
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { payloadProblems, payloadView } from "../src/shell/approvals.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { textContent } from "../src/shell/vdom.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, BUSINESS, type Session } from "./kit.ts";
import { docExample, providerBundle } from "./provider-example.ts";

const PUBLIC_ORIGIN = "https://example.com";
// What the server tells a client when it connects: the three tools of this
// flow, so a client asked for it does not start writing a plugin.
const FLOW_HINT = /Contacts and campaigns need no plugin: save_contact adds or changes a contact, save_segment saves a group of contacts, and request_campaign asks to send one message to that group\./;
const PROVIDER = "example-mail";
const KEY = "sk_example_key_never_shown";
const EMAIL = "jordan@example.com";
const SENDER = { fromAddress: "hello@example.com", fromName: "Nail Studio" };
const BODY = "Hi {{ contact.firstName | there }}, our winter colours are in.";
const MCP_MARK = "recorded by a workspace user through an MCP client";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let server: Server;
let client: Client;
// What reached the email provider.
const seen: { url: string; method: string; headers: IncomingHttpHeaders; body: string }[] = [];

// The doc's example provider, as an email service: the recipient, the
// Owner's sender, the subject, the text (the approved body and the kernel's
// footer) and the person's unsubscribe link.
function emailProvider() {
  const p = structuredClone(docExample().provider) as any;
  p.channel = "email";
  p.request.fields = [
    { name: "to", from: "to" },
    { name: "from", from: "from" },
    { name: "from_name", from: "fromName" },
    { name: "subject", from: "subject" },
    { name: "text", from: "text" },
    { name: "unsubscribe", from: "unsubscribeUrl" },
  ];
  delete p.events;
  return p;
}

type ToolOut = { isError: boolean; value: any; text: string };
async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolOut> {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
  const text = r.content.map((c) => c.text).join("");
  return { isError: r.isError === true, value: JSON.parse(text), text };
}
async function ok(name: string, args: Record<string, unknown> = {}) {
  const r = await call(name, args);
  assert.equal(r.isError, false, `${name}: ${r.text}`);
  return r.value;
}
async function refused(name: string, args: Record<string, unknown>, code: string): Promise<{ code: string; message: string; details?: any }> {
  const r = await call(name, args);
  assert.equal(r.isError, true, `${name} should be refused: ${r.text}`);
  assert.equal(r.value.error.code, code, r.text);
  return r.value.error;
}

const emailConsent = async (id: string) => (await A.get(`/contacts/${id}/consent`, owner)).body.consent.marketing.email;
const history = async (id: string) => (await A.get(`/contacts/${id}`, owner)).body.history as { kind: string; source: string; summary: { text: string }; data: { value: any } | null }[];
// A public request, as the business site forwards it.
async function pub(path: string, o: { method?: string; headers?: Record<string, string> } = {}) {
  const r = (await k.post("/test/public-loopback", { path, method: o.method ?? "GET", headers: o.headers ?? {} })).body;
  return { status: r.status as number, text: Buffer.from(r.body, "base64").toString("utf8") };
}

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ url: req.url ?? "", method: req.method ?? "", headers: req.headers, body });
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: { id: `msg_${seen.length}` } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  k = await startKernel({ fakeCore: false, vars: { TEST_HTTP_ORIGINS: JSON.stringify({ "api.example.com": origin }), PUBLIC_ORIGIN } });
  A = api(k);
  owner = await A.setup();

  // Scaffolding: the email channel this deploy sends through.
  const res = await k.post("/test/plugins/install", { bundle: providerBundle({ name: PROVIDER, provider: emailProvider() }) });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const done = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
  assert.equal(done.body.approval.result?.value?.ok, true, JSON.stringify(done.body));
  assert.equal((await A.post(`/plugins/${PROVIDER}/credentials/api-key`, { secret: KEY }, owner)).status, 200);
  assert.equal((await A.post("/settings/channels", { channel: "email", plugin: PROVIDER }, owner)).status, 200);

  // The one MCP token, for the Owner, and the client that holds it.
  const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "Phone" }, owner);
  assert.equal(t.status, 201, JSON.stringify(t.body));
  client = new Client({ name: "opensignoff-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
});

after(async () => {
  await client?.close().catch(() => {});
  server?.closeAllConnections();
  await new Promise((r) => server?.close(r));
  await k?.stop();
});

describe("one Owner, from an MCP client to an email in the channel", () => {
  let contactId: string;
  let segmentId: string;
  let campaign: { campaignId: string; approvalId: string; recipients: number; inbox: string };
  let unsubscribe: string;
  const args = () => ({ name: "Winter colours", segmentId, channel: "email", subject: "New shades at {{ business.name }}", body: BODY });

  test("1. over MCP: save_contact adds the contact, with the consent the Owner stated recorded under the Owner's name", async () => {
    assert.match(client.getInstructions() ?? "", FLOW_HINT);
    const r = await ok("save_contact", { name: "Jordan Example", email: EMAIL, tags: ["newsletter"], consent: { email: "agreed" } });
    assert.equal(r.created, true);
    contactId = r.contact.id;
    // What a person typed comes back as data, never as the kernel's words.
    assert.deepEqual(r.contact.name, { kind: "untrusted_text", text: "Jordan Example", source: "plugin" });
    assert.deepEqual(r.contact.email, { kind: "untrusted_text", text: EMAIL, source: "plugin" });
    assert.deepEqual(r.contact.tags, { kind: "untrusted_data", value: ["newsletter"], source: "plugin" });
    assert.equal(r.consent.email.statement, "agreed");
    assert.equal(typeof r.consent.email.consentId, "string");

    // The record: express consent, the token's user as the recorder, and the
    // mark that it came through an MCP client.
    const consent = await emailConsent(contactId);
    assert.equal(consent.valid, true, JSON.stringify(consent));
    assert.equal(consent.basis, "express");
    assert.equal(consent.consentId, r.consent.email.consentId);
    assert.equal(consent.source, "core");
    assert.equal(consent.how, MCP_MARK);
    assert.deepEqual(consent.recordedBy, { userId: owner.user.id, name: "Owner" });

    // The timeline says who saved the contact and that it came through an
    // MCP client, and the same for the consent.
    const entries = await history(contactId);
    const saved = entries.find((h) => h.kind === "contact.saved");
    assert.ok(saved, JSON.stringify(entries));
    assert.equal(saved.source, "core");
    assert.equal(saved.summary.text, "A workspace user added this contact through an MCP client");
    assert.deepEqual(saved.data?.value, { by: owner.user.id, via: "mcp", created: true, fields: ["email", "name", "tags"] });
    const express = entries.find((h) => h.kind === "consent.express");
    assert.ok(express, JSON.stringify(entries));
    assert.equal(express.summary.text, "A workspace user recorded through an MCP client that the contact agreed to marketing email");
    assert.deepEqual(express.data?.value, { consentId: consent.consentId, channel: "email", recordedBy: owner.user.id, via: "mcp" });
  });

  test("2. over MCP: save_segment holds the contact; request_campaign names what only the Owner can set in the app", async () => {
    const seg = await ok("save_segment", { name: "Newsletter", rule: { all: [{ type: "tag", tag: "newsletter" }, { type: "consent", channel: "email" }] } });
    segmentId = seg.segment.id;
    const count = await ok("count_segment", { segmentId });
    assert.equal(count.count, 1, JSON.stringify(count));
    assert.equal(count.audience.sendable, 1);

    // Every email carries the business name and address: not set yet.
    const noBusiness = await refused("request_campaign", args(), "campaign.no-business");
    assert.equal(noBusiness.message, "Every email carries the business name and address, and they are not set. Nothing was created. An Owner sets them in Settings, Business.");
    assert.equal((await A.post("/settings/business", BUSINESS, owner)).status, 200);

    // Every email leaves from the Owner's sender address: not set yet either.
    // Without this refusal the campaign would be approved and then stop at
    // its first send.
    const noSender = await refused("request_campaign", args(), "campaign.no-sender");
    assert.equal(noSender.message, "Every email is sent from your sender address, and it is not set. Nothing was created. An Owner sets it in Settings, Business, under Email sender.");
    assert.equal((await A.get("/approvals?state=pending", owner)).body.approvals.length, 0, "no ticket yet");
    const set = await A.post("/settings/email", SENDER, owner);
    assert.equal(set.status, 200, JSON.stringify(set.body));

    campaign = await ok("request_campaign", args());
    assert.equal(campaign.recipients, 1);
    assert.equal(campaign.inbox, `${k.url.origin}/#/approvals`);
    assert.equal(seen.length, 0, "asking sends nothing");
  });

  test("3. in the app: the card shows the message, the footer and who recorded the consent through an MCP client; the Owner approves what was shown", async () => {
    const shown = await A.get(`/approvals/${campaign.approvalId}`, owner);
    assert.equal(shown.status, 200, JSON.stringify(shown.body));
    const p = shown.body.approval.payload;
    assert.equal(p.kind, "campaign");
    assert.equal(p.channelConnected, true);
    assert.equal(p.audience.recipients, 1);
    assert.deepEqual(
      p.samples.map((s: any) => [s.address, s.message.subject, s.message.body]),
      [[EMAIL, "New shades at Nail Studio", "Hi Jordan, our winter colours are in."]],
    );
    assert.match(p.footer.text, /^-- \nNail Studio\n1 Main St, Example City\n\nYou are getting this email because you agreed to hear from Nail Studio\. To stop, open /);
    // Next to what the card already says about consent: this recipient's was
    // recorded through an MCP client, and by whom.
    assert.deepEqual(p.consentThroughMcp, [{ userId: owner.user.id, name: "Owner", recipients: 1 }]);
    assert.deepEqual(payloadProblems(p), []);
    const card = textContent(payloadView(p, "requester"));
    assert.match(card, /the consent of 1 of its contacts had been recorded through an MCP client/);
    assert.match(card, /Owner: 1 contact/);

    // The Owner asked for it through their own token, and approves it in the
    // app (issue #213).
    const r = await A.post(`/approvals/${campaign.approvalId}/decision`, { decision: "approve", shownDigest: await payloadDigest(p) }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.approval.failure, undefined, JSON.stringify(r.body));
    assert.equal((await A.get(`/campaigns/${campaign.campaignId}`, owner)).body.campaign.state, "sending");
    assert.equal(seen.length, 0, "nothing is sent inside the decision; the cron sends");
  });

  test("4. the minute cron sends exactly one email: the rendered body, the business footer and the unsubscribe link", async () => {
    const ran = await k.post("/test/campaigns/run", {});
    assert.equal(ran.body.handled, 1, JSON.stringify(ran.body));
    assert.equal(seen.length, 1);
    const [req] = seen;
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/v1/messages");
    assert.equal(req.headers["x-api-key"], KEY);
    const mail = JSON.parse(req.body);
    assert.deepEqual(Object.keys(mail).sort(), ["from", "from_name", "subject", "text", "to", "unsubscribe"]);
    assert.equal(mail.to, EMAIL);
    assert.equal(mail.from, SENDER.fromAddress);
    assert.equal(mail.from_name, SENDER.fromName);
    assert.equal(mail.subject, "New shades at Nail Studio");
    unsubscribe = mail.unsubscribe;
    assert.ok(unsubscribe.startsWith(`${PUBLIC_ORIGIN}/_os/u/v1.email.${contactId}.`), unsubscribe);
    assert.equal(mail.text, `Hi Jordan, our winter colours are in.\n\n-- \nNail Studio\n1 Main St, Example City\n\nYou are getting this email because you agreed to hear from Nail Studio. To stop, open ${unsubscribe}\n`);

    // Once: another run sends nothing more, and the campaign is done.
    assert.equal((await k.post("/test/campaigns/run", {})).body.handled, 0);
    assert.equal(seen.length, 1);
    const view = (await A.get(`/campaigns/${campaign.campaignId}`, owner)).body.campaign;
    assert.equal(view.state, "done");
    assert.equal(view.counts.sent, 1);
    const sent = (await history(contactId)).filter((h) => h.kind === "message.sent");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].summary.text, `Sent via plugin:${PROVIDER} to ${EMAIL} in campaign ${campaign.campaignId}, approved in ${campaign.approvalId}`);
  });

  test("the link in that email stops the messages, and an MCP client cannot undo it, even with the Owner's token", async () => {
    const path = new URL(unsubscribe).pathname;
    assert.equal((await pub(path)).status, 200);
    assert.equal((await emailConsent(contactId)).basis, "express", "opening the link changes nothing");
    assert.equal((await pub(path, { method: "POST", headers: { origin: PUBLIC_ORIGIN } })).status, 200);
    assert.equal((await emailConsent(contactId)).status, "withdrawn");

    const before = (await history(contactId)).filter((h) => h.kind === "consent.express").length;
    const no = await refused("save_contact", { email: EMAIL, consent: { email: "agreed" } }, "consent.refused");
    assert.match(no.message, /asked to stop getting marketing email/);
    assert.match(no.message, /An MCP client cannot undo that/);
    assert.match(no.message, /a person must record it in the opensignoff app/);
    assert.equal((await emailConsent(contactId)).status, "withdrawn", "the stop stands");
    assert.equal((await history(contactId)).filter((h) => h.kind === "consent.express").length, before, "no consent record was written");

    // So the same campaign again reaches nobody.
    const again = await refused("request_campaign", args(), "campaign.empty");
    assert.match(again.message, /Nobody in this segment may get a marketing message on this channel now/);
    assert.equal(seen.length, 1);
  });
});
