// Issue #218: the whole way back after an unsubscribe, through the app's own
// screens (the Shell and its real client) against the real kernel in
// Wrangler's local runtime. Every contact step here is a click or a form of
// the Contacts screens, so it makes the calls a person's browser makes;
// campaigns go through the shell's client too. FakeCore is off and an
// example provider plugin carries the email, so the unsubscribe link is the
// one the kernel put into the message.
//
// What the kernel does, as this test shows it: the unsubscribe link writes a
// withdrawal on the contact and nothing on the suppression list, so the way
// back from the link is one step, an Owner's "They agreed" after the
// confirmation. A suppression entry comes from a provider's report (here a
// spam complaint): then the way back has two steps, the Owner removes the
// entry and records that the person agreed again, in either order, and
// neither is enough alone.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { httpClient, KernelApiError, type KernelClient } from "../src/shell/client.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { parseHash, Shell } from "../src/shell/routes.ts";
import { findAll, textContent, type VElement, type VNode } from "../src/shell/vdom.ts";
import { signProviderBody } from "../worker/kernel/suppression.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, BUSINESS, type Session } from "./kit.ts";
import { docExample, providerBundle } from "./provider-example.ts";

const PUBLIC_ORIGIN = "https://example.com";
const PROVIDER = "example-mail";
const KEY = "sk_example_key_never_shown";
const SENDER = { fromAddress: "hello@example.com", fromName: "Nail Studio" };
const FORMAT = { locale: "en-US", timeZone: "UTC" };
const X = "sample.client@example.com";
const Y = "regular.guest@example.com";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let server: Server;
// Every email the provider was asked to send, as the JSON it was given.
const mail: { to: string; unsubscribe: string }[] = [];

// The example provider, carrying email, with the unsubscribe link as a field
// of its request so the test can read it.
function emailProvider() {
  const p = structuredClone(docExample().provider) as any;
  p.channel = "email";
  p.request.fields = [
    { name: "to", from: "to" },
    { name: "from", from: "from" },
    { name: "subject", from: "subject" },
    { name: "text", from: "text" },
    { name: "unsubscribe", from: "unsubscribeUrl" },
  ];
  delete p.events;
  return p;
}

// A request to the public site, as a visitor or a provider makes it.
async function pub(path: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  const r = (await k.post("/test/public-loopback", { path, method: o.method ?? "GET", headers: o.headers ?? {}, body: o.body })).body;
  return { status: r.status as number, text: Buffer.from(r.body, "base64").toString("utf8") };
}

// The shell's own client, with one person's session cookie.
function shellClient(as: Session): KernelClient {
  return httpClient(new URL("/api", k.url).href, (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("cookie", as.cookie);
    if ((init?.method ?? "GET") !== "GET") headers.set("origin", k.url.origin);
    return fetch(input, { ...init, headers });
  });
}
const byId = (n: VNode, id: string): VElement => {
  const [found] = findAll(n, (e) => e.attrs.id === id);
  assert.ok(found, `no element with id ${id}`);
  return found;
};
const has = (n: VNode, id: string) => findAll(n, (e) => e.attrs.id === id).length > 0;

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      mail.push(JSON.parse(body));
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: { id: `msg_${mail.length}` } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  k = await startKernel({ fakeCore: false, vars: { TEST_HTTP_ORIGINS: JSON.stringify({ "api.example.com": origin }), PUBLIC_ORIGIN } });
  A = api(k);
  owner = await A.setup();
  marketer = await A.addUser(owner, "marketer", "marketer@example.com");
  const res = await k.post("/test/plugins/install", { bundle: providerBundle({ name: PROVIDER, provider: emailProvider() }) });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const done = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
  assert.equal(done.body.approval.result?.value?.ok, true, JSON.stringify(done.body));
  assert.equal((await A.post(`/plugins/${PROVIDER}/credentials/api-key`, { secret: KEY }, owner)).status, 200);
  assert.equal((await A.post("/settings/channels", { channel: "email", plugin: PROVIDER }, owner)).status, 200);
  assert.equal((await A.post("/settings/business", BUSINESS, owner)).status, 200);
  assert.equal((await A.post("/settings/email", SENDER, owner)).status, 200);
});

after(async () => {
  server?.closeAllConnections();
  await new Promise((r) => server?.close(r));
  await k?.stop();
});

describe("the way back after an unsubscribe, through the Contacts screens", () => {
  let client: KernelClient;
  let shell: Shell;
  let segmentId: string;
  let x: string;
  let y: string;
  let link: string;

  const page = (hash: string, s: Shell = shell) => s.render(parseHash(hash));
  const contactPage = (id: string, s: Shell = shell) => page(`#/contacts/${id}`, s);
  const emailCard = async (id: string, s: Shell = shell) => byId(await contactPage(id, s), "consent-email");

  // The Add a contact form, then "They agreed" on the new contact's page.
  async function addWithConsent(name: string, email: string): Promise<string> {
    await byId(await page("#/contacts"), "contact-add").on.click!();
    await byId(await page("#/contacts"), "form-contact-add").on.submit!({ name, email, phone: "" });
    const list = await page("#/contacts");
    assert.match(textContent(byId(list, "contacts-status")), /^The contact was added\. Nothing was sent, and no consent was recorded\./);
    const id = byId(list, "contact-added-open").attrs.href!.slice("#/contacts/".length);
    assert.match(textContent(await emailCard(id)), /None recorded/);
    await byId(await contactPage(id), "consent-email-agree").on.click!();
    const card = textContent(await emailCard(id));
    assert.match(card, /Agreed/);
    assert.match(card, /Marketing email can go to this person\./);
    assert.match(card, /Recorded byOwnerHowThey told your team/);
    return id;
  }

  // A campaign to the segment, made and approved through the shell's client
  // (the card's digest, as the inbox sends it), then the minute cron.
  async function send() {
    const from = mail.length;
    const made = await client.createCampaign({ name: "Winter colours", segmentId, channel: "email", subject: "New shades", body: "Hi {{ contact.firstName | there }}, our winter colours are in." });
    const shown = await client.getApproval(made.ticket.approvalId);
    const decided = await client.decide(made.ticket.approvalId, "approve", undefined, await payloadDigest(shown.payload));
    assert.equal(decided.failure, undefined, JSON.stringify(decided));
    await k.post("/test/campaigns/run", {});
    const sent = mail.slice(from);
    return { audience: (shown.payload as any).audience, sent, to: sent.map((m) => m.to).sort() };
  }

  test("the Owner adds two contacts in the app and records that they agreed; a campaign email reaches both", async () => {
    client = shellClient(owner);
    shell = new Shell(client, () => {}, FORMAT);
    x = await addWithConsent("Sample Client", X);
    y = await addWithConsent("Regular Guest", Y);
    segmentId = (await client.saveSegment({ name: "Everyone with an email", rule: { all: [{ type: "has", address: "email" }] } })).id;
    const s = await send();
    assert.deepEqual(s.to, [Y, X]);
    assert.equal(s.audience.recipients, 2);
    link = s.sent.find((m) => m.to === X)!.unsubscribe;
    assert.ok(link.startsWith(`${PUBLIC_ORIGIN}/_os/u/v1.email.${x}.`), link);
  });

  test("the contact presses the unsubscribe link: their page shows the stop, and the suppression list stays empty", async () => {
    assert.equal((await pub(new URL(link).pathname, { method: "POST", headers: { origin: PUBLIC_ORIGIN } })).status, 200);
    const card = textContent(await emailCard(x));
    assert.match(card, /Asked to stop/);
    assert.match(card, /No marketing email goes to this person\./);
    assert.match(card, /Recorded byopensignoffHowThey pressed the unsubscribe link in an email/);
    assert.ok(!card.includes("On the suppression list"), card);
    // The link is a withdrawal on the contact, not an entry on the list, and the list's page says where to look.
    const list = await page("#/contacts/suppressions");
    assert.match(textContent(byId(list, "suppressions-empty")), /No address is on the suppression list\./);
    assert.match(textContent(byId(list, "suppressions-not-unsubscribes")), /An unsubscribe by the link in an email is not on this list\. It is kept with the contact as a stop/);
  });

  test("the next campaign leaves them out, and the card says why", async () => {
    const s = await send();
    assert.deepEqual(s.to, [Y]);
    assert.equal(s.audience.recipients, 1);
    assert.equal(s.audience.matched, 2);
    assert.equal(s.audience.excluded.noConsent.withdrawn, 1);
  });

  test("negative: a Marketer is not offered \"They agreed\" after the stop, and the kernel refuses it", async () => {
    const theirs = shellClient(marketer);
    const view = await contactPage(x, new Shell(theirs, () => {}, FORMAT));
    assert.ok(!has(view, "consent-email-agree"));
    assert.match(textContent(byId(view, "consent-email-hint")), /Only an Owner can record that this person agreed again\./);
    await assert.rejects(theirs.recordConsent(x, "email", "express"), (err) => err instanceof KernelApiError && err.status === 403 && err.code === "consent.refused");
    assert.match(textContent(await emailCard(x)), /Asked to stop/);
  });

  test("the Owner records that they agreed again, after a confirmation that says what it lifts", async () => {
    await byId(await contactPage(x), "consent-email-agree").on.click!();
    const asked = await contactPage(x);
    const confirm = textContent(byId(asked, "consent-email-confirm"));
    assert.match(confirm, /Record that this person agreed again\?/);
    assert.match(confirm, /they pressed the unsubscribe link in an email/);
    assert.match(confirm, /lifts that stop, and marketing email can go to them again/);
    assert.match(textContent(byId(asked, "consent-email")), /Asked to stop/, "nothing is recorded before the confirmation");
    await byId(asked, "consent-email-agree-now").on.click!();
    const view = await contactPage(x);
    assert.match(textContent(byId(view, "contact-status")), /^Recorded: this person agreed to marketing email\.$/);
    const card = textContent(byId(view, "consent-email"));
    assert.match(card, /Agreed/);
    assert.match(card, /Recorded byOwnerHowThey told your team/);
  });

  test("the campaign after that includes them again", async () => {
    const s = await send();
    assert.deepEqual(s.to, [Y, X]);
    assert.equal(s.audience.recipients, 2);
  });

  // The suppression list: an entry comes from a provider's report.
  let entry: string;
  let secret: string;

  // The provider's signed report that X marked an email as spam.
  async function complaint() {
    secret ??= (await A.post("/settings/provider-events/generic/secret", {}, owner)).body.secret as string;
    const raw = JSON.stringify({ events: [{ type: "complaint", channel: "email", address: X }] });
    const ts = Math.floor(Date.now() / 1000);
    const told = await pub("/_os/p/generic", { method: "POST", headers: { "content-type": "application/json", "x-opensignoff-timestamp": String(ts), "x-opensignoff-signature": await signProviderBody(secret, ts, raw) }, body: raw });
    assert.equal(told.status, 200, told.text);
  }

  test("a spam complaint from the provider: the address is on the suppression list, the contact is stopped, and the next campaign leaves them out", async () => {
    await complaint();

    const card = textContent(await emailCard(x));
    assert.match(card, /Asked to stop/);
    assert.match(card, /On the suppression list\. This person marked an earlier email as spam, so no marketing email is sent to this address\./);
    assert.match(card, /HowThey marked an email as spam/);

    const list = await page("#/contacts/suppressions");
    assert.match(textContent(byId(list, "suppressions-no-consent")), /Removing an entry gives no consent by itself/);
    const [row] = findAll(list, (e) => (e.attrs.id ?? "").startsWith("suppression-") && e.attrs.class === "card");
    assert.ok(row, "the entry is on the Owner's list");
    entry = row.attrs.id!.slice("suppression-".length);
    const text = textContent(row);
    assert.ok(text.includes(X), text);
    assert.match(text, /Marked as spam/);
    assert.equal(findAll(row, (e) => e.tag === "a")[0].attrs.href, `#/contacts/${x}`);
    // A Marketer sees the reason on the contact's page, not the list, and has no Remove.
    const theirs = new Shell(shellClient(marketer), () => {}, FORMAT);
    assert.match(textContent(await page("#/contacts/suppressions", theirs)), /Only an Owner can see the suppression list/);
    const seen = await contactPage(x, theirs);
    assert.match(textContent(byId(seen, "consent-email")), /On the suppression list\./);
    assert.equal(findAll(seen, (e) => (e.attrs.id ?? "").startsWith("suppression-remove")).length, 0);

    assert.deepEqual((await send()).to, [Y]);
  });

  test("the Owner removes the entry after a confirmation; that alone gives no consent, and they are still left out", async () => {
    await byId(await page("#/contacts/suppressions"), `suppression-remove-${entry}`).on.click!();
    const asked = await page("#/contacts/suppressions");
    assert.ok(has(asked, `suppression-${entry}`), "nothing is removed before the confirmation");
    await byId(asked, `suppression-remove-now-${entry}`).on.click!();
    const list = await page("#/contacts/suppressions");
    assert.match(textContent(byId(list, "suppressions-status")), /Removed from the suppression list\. That gives no consent by itself/);
    assert.ok(has(list, "suppressions-empty"));

    const card = textContent(await emailCard(x));
    assert.match(card, /Asked to stop/);
    assert.ok(!card.includes("On the suppression list"), card);
    const count = await client.countSegment({ segmentId, channel: "email" });
    assert.equal(count.audience?.sendable, 1);
    assert.equal(count.audience?.excluded.suppressed, 0);
    assert.equal(count.audience?.excluded.noConsent.withdrawn, 1);
  });

  test("then the Owner records that they agreed again, and the campaign after that includes them", async () => {
    await byId(await contactPage(x), "consent-email-agree").on.click!();
    await byId(await contactPage(x), "consent-email-agree-now").on.click!();
    assert.match(textContent(await emailCard(x)), /Agreed/);
    const s = await send();
    assert.deepEqual(s.to, [Y, X]);
    assert.equal(s.audience.recipients, 2);
  });

  test("the other order, on the contact's own page: \"agreed\" first is recorded but the address stays blocked until the entry is removed", async () => {
    await complaint();
    await byId(await contactPage(x), "consent-email-agree").on.click!();
    const asked = await contactPage(x);
    assert.match(textContent(byId(asked, "consent-email-confirm")), /Their email address is also on the suppression list, so marketing email stays blocked until you remove that entry\./);
    await byId(asked, "consent-email-agree-now").on.click!();
    const agreed = await contactPage(x);
    assert.equal(textContent(byId(agreed, "contact-status")), "Recorded: this person agreed to marketing email. Their email address is still on the suppression list, so marketing email stays blocked until an Owner removes that entry.");
    assert.match(textContent(byId(agreed, "consent-email")), /^EmailAgreedOn the suppression listNo marketing email goes to this person while the email address is on the suppression list\./);
    const blocked = await client.countSegment({ segmentId, channel: "email" });
    assert.equal(blocked.audience?.sendable, 1);
    assert.equal(blocked.audience?.excluded.suppressed, 1);
    assert.equal(blocked.audience?.excluded.noConsent.withdrawn, 0);

    // Remove, on the contact's page: the button, then the confirmation.
    const [remove] = findAll(byId(agreed, "consent-email"), (e) => (e.attrs.id ?? "").startsWith("suppression-remove-"));
    assert.ok(remove, "an Owner has Remove beside the entry");
    await remove.on.click!();
    const now = remove.attrs.id!.replace("suppression-remove-", "suppression-remove-now-");
    await byId(await contactPage(x), now).on.click!();
    const view = await contactPage(x);
    assert.match(textContent(byId(view, "contact-status")), /^Removed from the suppression list\. That gives no consent by itself/);
    assert.match(textContent(byId(view, "consent-email")), /^EmailAgreedMarketing email can go to this person\./);
    const s = await send();
    assert.deepEqual(s.to, [Y, X]);
    assert.equal(s.audience.recipients, 2);
  });
});

// A stop that no person asked for: when an Owner takes an address off the
// do-not-contact list, the kernel writes a stop for every contact that holds
// it, so that taking it off gives no consent (docs/kernel.md section 20).
// The page of such a contact says so in words, not in the kernel's reason.
describe("an address taken off the do-not-contact list, through the Contacts screens", () => {
  test("the contact that holds the address reads as stopped, with the reason in words; an Owner records that they agreed after the confirmation", async () => {
    const shell = new Shell(shellClient(owner), () => {}, FORMAT);
    const page = (hash: string) => shell.render(parseHash(hash));
    const Z = "deleted.guest@example.com";
    const add = async () => {
      await byId(await page("#/contacts"), "contact-add").on.click!();
      await byId(await page("#/contacts"), "form-contact-add").on.submit!({ name: "Deleted Guest", email: Z, phone: "" });
      return byId(await page("#/contacts"), "contact-added-open").attrs.href!.slice("#/contacts/".length);
    };
    const emailCard = async (id: string) => textContent(byId(await page(`#/contacts/${id}`), "consent-email"));

    // Deleted on request, on the contact's page: the address goes on the list.
    const first = await add();
    await byId(await page(`#/contacts/${first}`), "contact-delete").on.click!();
    await byId(await page(`#/contacts/${first}`), "contact-delete-now").on.click!();
    // Added again: nothing can be recorded for the address while it is listed.
    const again = await add();
    assert.notEqual(again, first);
    assert.match(await emailCard(again), /^EmailOn the do-not-contact list/);

    // The Owner checks the address on the Do-not-contact tab and takes it
    // off, after the confirmation.
    await byId(await page("#/contacts/do-not-contact"), "form-dnc-check").on.submit!({ address: Z });
    await byId(await page("#/contacts/do-not-contact"), "dnc-remove").on.click!();
    await byId(await page("#/contacts/do-not-contact"), "dnc-remove-now").on.click!();

    // That gives no consent: the contact reads as stopped, and the page says why.
    assert.match(await emailCard(again), /^EmailAsked to stopNo marketing email goes to this person\.Addressdeleted\.guest@example\.comRecorded byOwnerHowTheir address was taken off the do-not-contact list, which gives no consentWhen/);
    await byId(await page(`#/contacts/${again}`), "consent-email-agree").on.click!();
    // The confirmation says what the stop is: the kernel's, from the removal,
    // and not something the person said.
    const confirm = textContent(byId(await page(`#/contacts/${again}`), "consent-email-confirm"));
    assert.match(confirm, /^Record that this person agreed again\?A stop on marketing email was recorded for this person on .+, when their email address was taken off the do-not-contact list, which gives no consent\. Recording that they agreed lifts that stop, and marketing email can go to them again\./);
    assert.doesNotMatch(confirm, /asked to stop/);
    await byId(await page(`#/contacts/${again}`), "consent-email-agree-now").on.click!();
    assert.match(await emailCard(again), /^EmailAgreedMarketing email can go to this person\./);
  });
});
