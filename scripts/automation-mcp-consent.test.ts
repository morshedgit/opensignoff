// Issue #214: an approved automation and consent recorded through an MCP
// client (the manager's working decision of 2026-12-12, which the owner has
// not reviewed yet; docs/kernel.md section 23).
//
// An automation is approved once; from then on its messages go out without a
// sign-off each, to any contact with valid consent. Consent recorded through
// an MCP client is the one kind no person typed into the app or a form, so a
// message whose consent counts only because of such a record is not covered:
// it gets its own ticket, and the ticket says why. Consent recorded in the
// app, and a plugin's implied consent, stay covered, whatever an MCP client
// recorded on top.
//
// The plugin here welcomes every new contact by email. Its automation starts
// on the kernel's crm.contact.created event, waits two hours and sends one
// marketing email. TEST_TIME_SCALE makes the two hours six seconds, so what
// is recorded right after a contact is saved is on record when the step
// runs. The three contacts are added one after another before the first
// test, so their waits overlap. The email leaves through the test channel
// (FakeCore).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { payloadProblems, payloadView } from "../src/shell/approvals.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { textContent } from "../src/shell/vdom.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, setBusiness, type Session } from "./kit.ts";

const PLUGIN = "welcome-mail";
const AUTOMATION = "welcome";
const SUBJECT = "Welcome";
const BODY = "Thanks for joining our list. Here is what is new this month.";
const MCP_MARK = "recorded by a workspace user through an MCP client";
const NOT_COVERED = `This contact's consent to marketing email counts only because a workspace user recorded it through an MCP client, and automation ${AUTOMATION} never sends on that without a sign-off of its own.`;

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let client: Client;
// The approval that turned the automation on.
let automationApproval: string;
// The three contacts, by how their consent to marketing email was recorded.
let inApp: string;
let throughMcp: string;
let impliedToo: string;

const WORKER = `
export default {
  actions: {
    async sendWelcome(input: any, ctx: any) {
      const r = await ctx.env.NOTIFY.contact({ contactId: input.contactId, channel: "email", subject: ${JSON.stringify(SUBJECT)}, body: ${JSON.stringify(BODY)}, automation: ${JSON.stringify(AUTOMATION)} });
      return { status: r.status, approvalId: r.approvalId };
    },
    // A purchase: implied consent to marketing email, recorded by the plugin.
    bought(input: any, ctx: any) {
      return ctx.env.CRM.recordImpliedConsent({ contactId: input.contactId, channel: "email", reason: "purchase" });
    },
  },
  events: {
    "crm.contact.created": async (event: any, ctx: any) => {
      const contactId = event.payload.value.contactId;
      await ctx.env.WORKFLOWS.start("welcome", { contactId }, { key: "welcome-" + contactId });
    },
  },
};
`;

function welcomeBundle() {
  const b = bundle({
    name: PLUGIN,
    contractVersion: "0.4",
    scopes: ["events.subscribe", "crm.contacts.read", "workflows.run", "notify.contact", "crm.consent.write"],
    actions: ["sendWelcome", "bought"],
    events: { subscribes: ["crm.contact.created"] },
    worker: WORKER,
  });
  const m = JSON.parse(b["manifest.json"]);
  const input = { type: "object", required: ["contactId"], additionalProperties: false, properties: { contactId: { type: "string", minLength: 1, maxLength: 100 } } };
  m.actions = m.actions.map((a: { name: string }) => ({ ...a, inputSchema: input }));
  m.workflows = [{ name: "welcome", description: "Two hours after a contact is added, the welcome email.", steps: [{ sleep: "2 hours" }, { call: "sendWelcome" }] }];
  m.automations = [
    {
      name: AUTOMATION,
      title: "Welcome email",
      description: "One welcome email to each new contact, two hours after they are added.",
      workflow: "welcome",
      trigger: { event: "crm.contact.created" },
      messages: [{ action: "sendWelcome", channel: "email", subject: SUBJECT, body: BODY }],
    },
  ];
  b["manifest.json"] = JSON.stringify(m, null, 2);
  return b;
}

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

async function saveContact(args: Record<string, unknown>): Promise<string> {
  const r = (await client.callTool({ name: "save_contact", arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
  const text = r.content.map((c) => c.text).join("");
  assert.equal(r.isError === true, false, text);
  return JSON.parse(text).contact.id as string;
}
// The tickets for a message to one contact, and what the channel was given
// for them.
const ticketsFor = async (contactId: string) => ((await A.get("/approvals?state=all", owner)).body.approvals as any[]).filter((a) => a.scope === "notify.contact" && a.payload.message?.contactId === contactId);
const sentTo = async (contactId: string) =>
  ((await k.get(`/test/fake-core/log?plugin=${PLUGIN}`)).body.entries as { binding: string; args: any[] }[])
    .filter((e) => e.binding === "OUTBOUND")
    .map((e) => e.args[0] as { to: string; channel: string; approvalId: string; message: { contactId: string; subject?: string; body: string } })
    .filter((s) => s.message.contactId === contactId);
// Once the welcome step ran for the contact: it sent, or it asked.
const settled = (contactId: string) => until(`the welcome step for ${contactId}`, async () => ((await sentTo(contactId)).length > 0 || (await ticketsFor(contactId)).length > 0 ? true : null));
const consentOf = async (contactId: string) => (await A.get(`/contacts/${contactId}/consent`, owner)).body.consent.marketing.email;
const history = async (contactId: string) => (await A.get(`/contacts/${contactId}`, owner)).body.history as { kind: string; summary: { text: string } }[];

async function approve(approvalId: string) {
  const shown = await A.get(`/approvals/${approvalId}`, owner);
  assert.equal(shown.status, 200, JSON.stringify(shown.body));
  const r = await A.post(`/approvals/${approvalId}/decision`, { decision: "approve", shownDigest: await payloadDigest(shown.body.approval.payload) }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.approval.failure, undefined, JSON.stringify(r.body));
  return r.body.approval;
}

before(async () => {
  k = await startKernel({ vars: { TEST_TIME_SCALE: "1200" } });
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner);
  const res = await k.post("/test/plugins/install", { bundle: welcomeBundle() });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const done = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
  assert.equal(done.body.approval.result?.value?.ok, true, JSON.stringify(done.body));

  // The Owner turns the automation on, once.
  const asked = await A.post(`/plugins/${PLUGIN}/automations/${AUTOMATION}/request`, { dailyCap: 20, endsAt: new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10) }, owner);
  assert.equal(asked.status, 202, JSON.stringify(asked.body));
  automationApproval = asked.body.ticket.approvalId;
  await approve(automationApproval);

  const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "Phone" }, owner);
  assert.equal(t.status, 201, JSON.stringify(t.body));
  client = new Client({ name: "opensignoff-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));

  // Each contact is added over MCP, which starts its welcome run, and its
  // consent is recorded at once, well inside the run's wait.
  // 1. Consent a person recorded in the app.
  inApp = await saveContact({ name: "Avery Example", email: "avery@example.com" });
  assert.equal((await A.post(`/contacts/${inApp}/consent`, { channel: "email", basis: "express" }, owner)).status, 200);
  // 2. Consent recorded through the MCP client, and nothing else.
  throughMcp = await saveContact({ name: "Blake Example", email: "blake@example.com", consent: { email: "agreed" } });
  // 3. The same, and a purchase the plugin recorded: implied consent.
  impliedToo = await saveContact({ name: "Carter Example", email: "carter@example.com", consent: { email: "agreed" } });
  const bought = await A.post(`/plugins/${PLUGIN}/actions/bought`, { input: { contactId: impliedToo } }, owner);
  assert.equal(bought.status, 200, JSON.stringify(bought.body));
});

after(async () => {
  await client?.close().catch(() => {});
  await k?.stop();
});

describe("an approved automation and consent recorded through an MCP client", () => {
  test("consent recorded in the app: the welcome email goes out under the automation's approval, with no ticket of its own", async () => {
    const id = inApp;
    assert.equal((await consentOf(id)).how, "recorded by a workspace user");
    await settled(id);
    assert.deepEqual(
      (await sentTo(id)).map((s) => [s.to, s.approvalId, s.message.subject, s.message.body]),
      [["avery@example.com", automationApproval, SUBJECT, BODY]],
    );
    assert.deepEqual(await ticketsFor(id), [], "no ticket for a covered message");
    const entry = (await history(id)).find((h) => h.kind === "message.sent");
    assert.equal(entry?.summary.text, `Sent via test-email to avery@example.com by automation ${AUTOMATION} of plugin ${PLUGIN}, approved in ${automationApproval}`);
  });

  test("consent recorded through an MCP client: nothing goes out under the automation; the email waits as its own ticket, which says why", async () => {
    const id = throughMcp;
    assert.equal((await consentOf(id)).how, MCP_MARK);
    await settled(id);
    assert.deepEqual(await sentTo(id), [], "nothing is sent without a sign-off");
    const [ticket, ...more] = await ticketsFor(id);
    assert.ok(ticket, "the message became a ticket");
    assert.deepEqual(more, []);
    assert.equal(ticket.state, "pending");
    const p = ticket.payload;
    assert.deepEqual(p.message, { contactId: id, channel: "email", subject: SUBJECT, body: BODY });
    assert.deepEqual(p.purpose, { kind: "marketing" });
    assert.deepEqual(p.automation, { name: AUTOMATION, reason: NOT_COVERED });
    // The card names the record the message relies on, and who made it.
    assert.equal(p.consent.how, MCP_MARK);
    assert.deepEqual(p.consent.recordedBy, { userId: owner.user.id, name: "Owner" });
    assert.deepEqual(payloadProblems(p), []);
    const card = textContent(payloadView(p));
    assert.ok(card.includes(NOT_COVERED), card);
    assert.match(card, /\(recorded by Owner through an MCP client\)/);

    // A person approves that one message, and it goes out under that ticket.
    await approve(ticket.approvalId);
    assert.deepEqual(
      (await sentTo(id)).map((s) => [s.to, s.approvalId, s.message.body]),
      [["blake@example.com", ticket.approvalId, BODY]],
    );
  });

  test("a plugin's implied consent keeps the message covered, whatever an MCP client recorded on top of it", async () => {
    const id = impliedToo;
    // The rule's answer is the MCP record (express outranks implied), yet the
    // consent does not depend on it: the purchase alone would do.
    assert.equal((await consentOf(id)).how, MCP_MARK);
    assert.ok((await history(id)).some((h) => h.kind === "consent.implied"), "the plugin's purchase is on record");
    await settled(id);
    assert.deepEqual(
      (await sentTo(id)).map((s) => [s.to, s.approvalId]),
      [["carter@example.com", automationApproval]],
    );
    assert.deepEqual(await ticketsFor(id), []);
  });
});
