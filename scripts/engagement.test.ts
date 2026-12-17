// Issue #309: email engagement (docs/kernel.md section 31). Tracked links in
// marketing email go through the signed redirect /_os/c/<token>, a click
// emits email.clicked once per link, and signed provider events become
// email.delivered, email.bounced and email.opened. Public requests go to the
// PublicSite entrypoint in-process (the /test/public-loopback route), as in
// scripts/unsubscribe.test.ts.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { payloadProblems } from "../src/shell/approvals.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { signClick, signOpen } from "../worker/kernel/engagement.ts";
import { NOT_FOUND_TEXT } from "../worker/kernel/public-site.ts";
import { signProviderBody } from "../worker/kernel/suppression.ts";
import { startKernel, TEST_SECRETS, type Started } from "./harness.ts";
import { api, askMail, bundle, probeWorker, sendMail, type Mail, type Session } from "./kit.ts";

const ORIGIN = "https://example.com";
const KEYS = { VAULT_KEY: TEST_SECRETS.VAULT_KEY };
const DAY = Math.floor(Date.now() / 86_400_000);
const ENGAGEMENT = ["email.clicked", "email.delivered", "email.bounced", "email.opened"];
let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let secret: string;
const P = `engage-${process.pid % 1000}`;
// Another plugin with gate.send that subscribes too: it never gets P's.
const Q = `other-${process.pid % 1000}`;

// The probe plugin, subscribed to the four events (the events of its own
// emails). It holds crm.contacts.read, which an item's audience needs (issue
// #323); the other plugin, Q, holds no contact read scope. Each handler
// keeps what it got in notes.
const worker = probeWorker("v1").replace(
  "  actions: {",
  `  events: Object.fromEntries(${JSON.stringify(ENGAGEMENT)}.map((t) => [t, (event: any, ctx: any) => { ctx.sql.exec("INSERT INTO notes (body) VALUES (?)", JSON.stringify({ type: event.type, payload: event.payload.value })); }])),\n  actions: {`,
);

before(async () => {
  k = await startKernel({ vars: { PUBLIC_ORIGIN: ORIGIN } });
  A = api(k);
  owner = await A.setup();
  assert.equal((await A.post("/settings/business", { name: "Example Studio", address: "1 Main St, Example City" }, owner)).status, 200);
  marketer = await A.addUser(owner, "marketer", "m@example.test");
  for (const name of [P, Q]) {
    const res = await k.post("/test/plugins/install", {
      bundle: bundle({ name, scopes: ["gate.send", "events.subscribe", ...(name === P ? ["crm.contacts.read"] : [])], mail: name === P, events: { subscribes: ENGAGEMENT }, worker }),
    });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
    assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
  }
  const s = await A.post("/settings/provider-events/generic/secret", {}, owner);
  assert.equal(s.status, 200, JSON.stringify(s.body));
  secret = s.body.secret;
});

after(async () => {
  await k?.stop();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function stubOk(binding: string, method: string, args: unknown[] = []) {
  const res = await k.post(`/test/plugins/${P}/actions/call`, { input: { o: { binding, method, args } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.result.ok, true, JSON.stringify(res.body.result));
  return res.body.result.value;
}
type Pub = { status: number; headers: Record<string, string>; text: string; bytes: Buffer };
async function pub(path: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Pub> {
  const r = (await k.post("/test/public-loopback", { path, method: o.method ?? "GET", headers: o.headers ?? {}, body: o.body })).body;
  const bytes = Buffer.from(r.body, "base64");
  return { status: r.status, headers: Object.fromEntries(r.headers), text: bytes.toString("utf8"), bytes };
}
let n = 0;
async function contact(): Promise<{ id: string; email: string }> {
  const email = `engaged${process.pid % 1000}-${++n}@example.com`;
  const { contact } = (await A.post("/contacts", { email, name: "Example Person" }, owner)).body;
  assert.equal((await A.post(`/contacts/${contact.id}/consent`, { channel: "email", basis: "express" }, owner)).status, 200);
  return { id: contact.id, email };
}
const HTML = `<p>Hi</p><p><a href="https://shop.example.org/sale?a=1&amp;b=2">Sale</a> <a href="https://example.com/offer">Offer</a> <a href="mailto:hi@example.com">Write</a> <a href="https://shop.example.org/unsubscribe">Leave the shop list</a></p>`;
const TEXT = "Hi. The sale: https://shop.example.org/sale?a=1&b=2. Write to hi@example.com.";

type Sent = { approvalId: string; item: string; card: any; sendId: string; providerRef: string; html: string; text: string };
// Asks for an email to one contact, approves it (after `between`), sends it,
// and returns the card, the send and the email as the channel got it.
async function sendOne(contactId: string, o: { purpose?: "marketing" | "transactional"; between?: () => Promise<void>; html?: string; text?: string } = {}): Promise<Sent> {
  const mail: Mail = { to: [contactId], purpose: o.purpose ?? "marketing", subject: `Offer ${++n}`, html: o.html ?? HTML, text: o.text ?? TEXT };
  const t = await askMail(stubOk, P, mail);
  const card = (await A.get(`/approvals/${t.approvalId}`, owner)).body.approval;
  await o.between?.();
  const r = await A.post(`/approvals/${t.approvalId}/decision`, { decision: "approve", shownDigest: await payloadDigest(card.payload) }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const out = await sendMail(stubOk, t.item, mail);
  assert.equal(out[contactId].status, "sent", JSON.stringify(out));
  const s = (await k.get(`/test/sends/${t.approvalId}`)).body.sends[0];
  const log = ((await k.get(`/test/fake-core/log?plugin=${P}`)).body.entries as { binding: string; args: any[] }[]).filter((e) => e.binding === "OUTBOUND");
  const email = log.map((e) => e.args[0]).find((a) => a.approvalId === t.approvalId);
  return { approvalId: t.approvalId, item: t.item, card, sendId: s.id, providerRef: s.provider_ref, html: email.html, text: email.text };
}
const engagement = async (sendId: string) => (await k.get(`/test/engagement/${sendId}`)).body as { provider: string | null; links: any[]; engagement: any[]; events: { type: string; payload: any; caused_by: string; status: string }[] };
const clickLinks = (html: string) => [...html.matchAll(/href="https:\/\/example\.com(\/_os\/c\/[^"]+)"/g)].map((m) => m[1]);
// What the plugin's handlers received, once delivery caught up.
async function received(sendId: string, count: number, plugin = P, tries = 100): Promise<{ type: string; payload: any }[]> {
  let got: { type: string; payload: any }[] = [];
  for (let i = 0; i < tries; i++) {
    const r = await k.post(`/test/plugins/${plugin}/actions/sql`, { input: { s: "SELECT body FROM notes ORDER BY id" } });
    got = (r.body.result.value as { body: string }[]).map((x) => JSON.parse(x.body)).filter((x) => x.payload.sendId === sendId);
    if (got.length >= count) return got;
    await new Promise((res) => setTimeout(res, 100));
  }
  return got;
}
async function providerEvents(list: unknown[]) {
  const raw = JSON.stringify({ events: list });
  const ts = Math.floor(Date.now() / 1000);
  const r = await pub("/_os/p/generic", { method: "POST", headers: { "content-type": "application/json", "x-opensignoff-timestamp": String(ts), "x-opensignoff-signature": await signProviderBody(secret, ts, raw) }, body: raw });
  assert.equal(r.status, 200, r.text);
  return JSON.parse(r.text) as { accepted: number; ignored: number };
}
const setTracking = async (on: boolean) => {
  const r = await A.post("/settings/sending", { trackClicks: on }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.settings.trackClicks, on);
};

// ---------------------------------------------------------------------------
// Clicks
// ---------------------------------------------------------------------------

describe("tracked links", () => {
  test("a marketing email's links go out as signed redirects; the card says so; unsubscribe links and mailto: are left as written", async () => {
    assert.equal((await A.get("/settings/sending", marketer)).body.settings.trackClicks, true, "on by default");
    const c = await contact();
    const s = await sendOne(c.id);
    assert.equal(s.card.payload.trackClicks, true);
    const links = clickLinks(s.html);
    assert.equal(links.length, 2, s.html);
    assert.ok(!s.html.includes("https://shop.example.org/sale"), "the sale link is tracked");
    assert.ok(s.html.includes(`<a href="mailto:hi@example.com">`));
    assert.ok(s.html.includes(`<a href="https://shop.example.org/unsubscribe">`), "a link that mentions unsubscribe is left as written");
    assert.match(s.html, /<a href="https:\/\/example\.com\/_os\/u\/v1\.email\.[^"]+">unsubscribe<\/a>/, "the kernel's unsubscribe link is not tracked");
    assert.match(s.text, /To stop, open https:\/\/example\.com\/_os\/u\/v1\.email\./);
    // The text part: the short redirect, the same one as the HTML's sale link.
    assert.ok(s.text.startsWith(`Hi. The sale: https://example.com${links[0]}. Write`), s.text);
    const e = await engagement(s.sendId);
    assert.deepEqual(
      e.links.map((l) => [l.idx, l.url]),
      [
        [0, "https://shop.example.org/sale?a=1&b=2"],
        [1, `https://example.com/offer?os_s=${s.sendId}`],
      ],
    );
  });

  test("a click is recorded, emits email.clicked once per link, and redirects with no referrer to exactly the sent link", async () => {
    const c = await contact();
    const s = await sendOne(c.id);
    const [sale, offer] = clickLinks(s.html);
    const head = await pub(sale, { method: "HEAD" });
    assert.equal(head.status, 302);
    assert.equal((await engagement(s.sendId)).links[0].clicks, 0, "HEAD records nothing");
    const r = await pub(sale);
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, "https://shop.example.org/sale?a=1&b=2");
    assert.equal(r.headers["referrer-policy"], "no-referrer");
    assert.equal(r.headers["cache-control"], "no-store");
    assert.equal(r.headers["set-cookie"], undefined);
    // Clicked again at once: redirected, not written again, no second event.
    assert.equal((await pub(sale)).headers.location, "https://shop.example.org/sale?a=1&b=2");
    const o = await pub(offer);
    assert.equal(o.headers.location, `https://example.com/offer?os_s=${s.sendId}`, "the business site's link keeps its send marker");
    const e = await engagement(s.sendId);
    assert.deepEqual(e.links.map((l) => l.clicks), [1, 1]);
    assert.deepEqual(
      e.events.map((x) => [x.type, x.caused_by, x.payload]),
      [
        ["email.clicked", P, { contactId: c.id, item: s.item, step: null, sendId: s.sendId, approvalId: s.approvalId, link: { index: 0, url: "https://shop.example.org/sale" } }],
        ["email.clicked", P, { contactId: c.id, item: s.item, step: null, sendId: s.sendId, approvalId: s.approvalId, link: { index: 1, url: "https://example.com/offer" } }],
      ],
    );
    // The sending plugin receives them; another plugin with gate.send and
    // no contact read scope does not.
    const got = await received(s.sendId, 2);
    assert.deepEqual(got.map((g) => [g.type, g.payload.link.index]), [["email.clicked", 0], ["email.clicked", 1]]);
    assert.deepEqual(await received(s.sendId, 1, Q, 3), [], "delivered with P's, so not still on the way");
    // One timeline entry for the email, however many links.
    const history = (await A.get(`/contacts/${c.id}`, owner)).body.history as { kind: string; summary: string }[];
    assert.equal(history.filter((h) => h.kind === "email.clicked").length, 1);
  });

  test("first clicks on two links at once still make one timeline entry", async () => {
    const c = await contact();
    const s = await sendOne(c.id);
    const [sale, offer] = clickLinks(s.html);
    const rs = await Promise.all([pub(sale), pub(offer)]);
    assert.deepEqual(rs.map((r) => r.status), [302, 302]);
    assert.equal((await engagement(s.sendId)).events.length, 2, "one event per link");
    const history = (await A.get(`/contacts/${c.id}`, owner)).body.history as { kind: string }[];
    assert.equal(history.filter((h) => h.kind === "email.clicked").length, 1);
  });

  test("a link to a file the workspace serves is tracked: the click is recorded once and lands on that version, served with the file's own headers (issue #335)", async () => {
    const pdf = "%PDF-1.4\n%test\n";
    const up = await A.upload(owner, Buffer.from(pdf), "Price list.pdf");
    assert.equal(up.status, 201, JSON.stringify(up.body));
    const file = up.body.file as { id: string; publicPath: string };
    assert.match(file.publicPath, /^\/_os\/m\/[0-9a-f-]{36}\/v1\/Price-list\.pdf$/);
    const c = await contact();
    // Written at another version: the send pins the one the card showed.
    const written = file.publicPath.replace("/v1/", "/v9/");
    const s = await sendOne(c.id, { html: `<p><a href="${ORIGIN}${written}">Prices</a></p>`, text: `Prices: ${ORIGIN}${written}` });
    assert.deepEqual(s.card.payload.files.map((f: { id: string }) => f.id), [file.id], "the card shows the file");
    assert.ok(!s.html.includes("/_os/m/") && !s.text.includes("/_os/m/"), "the file link goes through the redirect");
    assert.match(s.html, /<a href="https:\/\/example\.com\/_os\/u\/v1\.email\.[^"]+">unsubscribe<\/a>/, "the kernel's unsubscribe link in the same email is not tracked");
    const [link] = clickLinks(s.html);
    assert.ok(s.text.includes(`${ORIGIN}${link}`), "the text part has the same redirect");
    const marked = `${ORIGIN}${file.publicPath}?os_s=${s.sendId}`;
    assert.deepEqual((await engagement(s.sendId)).links.map((l) => [l.idx, l.url]), [[0, marked]], "the exact version, with the send marker");
    const r = await pub(link);
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, marked);
    assert.equal((await pub(link)).headers.location, marked, "a second click redirects too");
    // The redirect lands on the file, with the same headers as its plain address.
    const landed = await pub(`${file.publicPath}?os_s=${s.sendId}`);
    const plain = await pub(file.publicPath);
    assert.equal(landed.status, 200);
    assert.equal(landed.text, pdf);
    for (const h of ["content-type", "content-disposition", "cache-control", "x-content-type-options"]) assert.equal(landed.headers[h], plain.headers[h], h);
    assert.equal(landed.headers["content-type"], "application/pdf");
    assert.equal(landed.headers["content-disposition"], `attachment; filename="Price-list.pdf"`);
    // One click recorded, one event, its url without the query.
    const e = await engagement(s.sendId);
    assert.deepEqual(e.links.map((l) => l.clicks), [1]);
    assert.deepEqual(
      e.events.map((x) => [x.type, x.payload.link]),
      [["email.clicked", { index: 0, url: `${ORIGIN}${file.publicPath}` }]],
    );
  });

  test("negative: the kernel's control links on the business site are never tracked", async () => {
    const c = await contact();
    const control = ["/_os/u/v1.email.c-1.sig", "/_os/c/abc", "/_os/f/holidays", "/_os/p/generic", "/_os/h/example-plugin/orders?id=1", "/_os/%75/v1.email.c-1.sig"].map((p) => `${ORIGIN}${p}`);
    const html = control.map((u, i) => `<a href="${u}">${i}</a>`).join(" ") + ` <a href="https://shop.example.org/">Shop</a>`;
    const s = await sendOne(c.id, { html, text: control.join(" ") });
    for (const u of control) assert.ok(s.html.includes(u) && s.text.includes(u), u);
    assert.deepEqual((await engagement(s.sendId)).links.map((l) => l.url), ["https://shop.example.org/"], "only the shop link is tracked");
  });

  test("negative: a forged, edited or expired token, or one naming a link that was not sent, gets the plain 404 and records nothing", async () => {
    const c = await contact();
    const s = await sendOne(c.id);
    const [sale] = clickLinks(s.html);
    const token = sale.slice("/_os/c/".length);
    const [id, idx, day, sig] = token.split(".");
    const flip = (x: string) => (x[0] === "A" ? "B" : "A") + x.slice(1);
    const forged = await signClick({ VAULT_KEY: Buffer.from(Array.from({ length: 32 }, () => 7)).toString("base64") }, s.sendId, 0, DAY + 10);
    for (const bad of [
      forged,
      [id, "1", day, sig].join("."),
      [id, idx, String(Number(day) + 1), sig].join("."),
      [id, idx, day, flip(sig)].join("."),
      [flip(id), idx, day, sig].join("."),
      await signClick(KEYS, s.sendId, 0, DAY - 1),
      await signClick(KEYS, s.sendId, 9, DAY + 10),
      await signClick(KEYS, "1f8fad5b-d9cb-469f-a165-70867728950e", 0, DAY + 10),
      `${token}/x`,
      "",
    ]) {
      const r = await pub(`/_os/c/${bad}`);
      assert.equal(r.status, 404, bad);
      assert.equal(r.text, NOT_FOUND_TEXT, bad);
      assert.equal(r.headers.location, undefined);
    }
    const e = await engagement(s.sendId);
    assert.deepEqual(e.links.map((l) => l.clicks), [0, 0]);
    assert.deepEqual(e.events, []);
    // The real one still works.
    assert.equal((await pub(sale)).status, 302);
  });

  test("with the setting off, links go as written and the card says so; turning it off after an approval stops tracking that approval too", async () => {
    assert.equal((await A.post("/settings/sending", { trackClicks: false }, marketer)).status, 403, "only an Owner changes it");
    assert.equal((await A.post("/settings/sending", { trackClicks: "no" }, owner)).status, 400);
    const c = await contact();
    // Asked with tracking on, sent after it was turned off.
    const late = await sendOne(c.id, { between: () => setTracking(false) });
    assert.equal(late.card.payload.trackClicks, true);
    assert.ok(late.html.includes(`<a href="https://shop.example.org/sale?a=1&amp;b=2">`), late.html);
    assert.deepEqual(clickLinks(late.html), []);
    assert.deepEqual((await engagement(late.sendId)).links, []);
    // Asked with it off: the card says links are not tracked.
    const off = await sendOne(c.id);
    assert.equal(off.card.payload.trackClicks, false);
    assert.ok(off.text.includes("https://shop.example.org/sale?a=1&b=2"), off.text);
    assert.deepEqual(clickLinks(off.html), []);
    // Turned on again: an approval asked while it was off stays untracked.
    await setTracking(true);
    const changes = (await A.get("/settings/sending", owner)).body.changes as { setting: string; from: number; to: number }[];
    assert.deepEqual(changes.slice(0, 2).map((x) => [x.setting, x.from, x.to]), [["trackClicks", 0, 1], ["trackClicks", 1, 0]]);
  });

  test("transactional email's links are not tracked while tracking on transactional email is off (the default)", async () => {
    const c = await contact();
    const s = await sendOne(c.id, { purpose: "transactional" });
    assert.equal(s.card.payload.trackClicks, false);
    assert.ok(s.html.includes(`<a href="https://shop.example.org/sale?a=1&amp;b=2">`));
    assert.deepEqual((await engagement(s.sendId)).links, []);
  });

  test("deleting the contact deletes the links its emails carried: the redirect is 404", async () => {
    const c = await contact();
    const s = await sendOne(c.id);
    const [sale] = clickLinks(s.html);
    assert.equal((await A.post(`/contacts/${c.id}/delete`, {}, owner)).status, 200);
    assert.equal((await pub(sale)).status, 404);
    assert.deepEqual((await engagement(s.sendId)).links, []);
  });

  test("the cron deletes links past their last day", async () => {
    const c = await contact();
    const s = await sendOne(c.id);
    assert.equal((await engagement(s.sendId)).links.length, 2);
    await k.post("/test/engagement/prune", { now: Date.now() + 500 * 86_400_000 });
    assert.deepEqual((await engagement(s.sendId)).links, []);
  });
});

// ---------------------------------------------------------------------------
// Provider events
// ---------------------------------------------------------------------------

describe("provider events", () => {
  test("delivered, opened and bounced map to their events, once per email, for the send the message id names", async () => {
    const c = await contact();
    const s = await sendOne(c.id);
    const ev = (type: string, extra: Record<string, unknown> = {}) => ({ type, channel: "email", address: c.email.toUpperCase(), messageId: s.providerRef, ...extra });
    assert.deepEqual(await providerEvents([ev("delivered"), ev("opened"), ev("soft_bounce"), ev("delivered")]), { accepted: 4, ignored: 0 });
    const base = { contactId: c.id, item: s.item, step: null, sendId: s.sendId, approvalId: s.approvalId };
    const e = await engagement(s.sendId);
    assert.deepEqual(
      e.events.map((x) => [x.type, x.payload]),
      [
        ["email.delivered", base],
        ["email.opened", base],
        ["email.bounced", { ...base, bounce: "soft" }],
      ],
      "a repeated report emits nothing more",
    );
    assert.deepEqual(e.engagement.map((x) => x.type).sort(), ["bounced_soft", "delivered", "opened"]);
    assert.equal(e.provider, "generic", "the send records the provider that reports on it");
    const got = await received(s.sendId, 3);
    assert.deepEqual(got.map((g) => g.type).sort(), ["email.bounced", "email.delivered", "email.opened"]);
    // A soft bounce suppresses nothing.
    assert.equal((await A.get(`/suppressions?address=${encodeURIComponent(c.email)}`, owner)).body.suppressions.length, 0);
  });

  test("a hard bounce with a message id is email.bounced and still suppresses the address", async () => {
    const c = await contact();
    const s = await sendOne(c.id);
    assert.deepEqual(await providerEvents([{ type: "hard_bounce", channel: "email", address: c.email, messageId: s.providerRef }]), { accepted: 1, ignored: 0 });
    const e = await engagement(s.sendId);
    assert.deepEqual(e.events.map((x) => [x.type, x.payload.bounce]), [["email.bounced", "hard"]]);
    assert.equal((await A.get(`/suppressions?address=${encodeURIComponent(c.email)}`, owner)).body.suppressions.length, 1);
  });

  test("a hard bounce after a soft one is reported too, once per kind", async () => {
    const c = await contact();
    const s = await sendOne(c.id);
    const ev = (type: string) => ({ type, channel: "email", address: c.email, messageId: s.providerRef });
    assert.deepEqual(await providerEvents([ev("soft_bounce"), ev("soft_bounce")]), { accepted: 2, ignored: 0 });
    assert.deepEqual(await providerEvents([ev("hard_bounce"), ev("hard_bounce"), ev("soft_bounce")]), { accepted: 3, ignored: 0 });
    const e = await engagement(s.sendId);
    assert.deepEqual(e.events.map((x) => [x.type, x.payload.bounce]), [["email.bounced", "soft"], ["email.bounced", "hard"]]);
    assert.deepEqual(e.engagement.map((x) => x.type).sort(), ["bounced_hard", "bounced_soft"]);
  });

  test("negative: a report matches only an email that provider sent", async () => {
    const c = await contact();
    const s = await sendOne(c.id);
    // As if this email had gone through another provider with the same message id.
    await k.post(`/test/engagement/${s.sendId}/provider`, { provider: "other" });
    assert.deepEqual(await providerEvents([{ type: "opened", channel: "email", address: c.email, messageId: s.providerRef }]), { accepted: 0, ignored: 1 });
    assert.deepEqual((await engagement(s.sendId)).events, []);
  });

  test("negative: a report without a message id, for an unknown message, or naming another address does nothing", async () => {
    const c = await contact();
    const s = await sendOne(c.id);
    const r = await providerEvents([
      { type: "delivered", channel: "email", address: c.email },
      { type: "opened", channel: "email", address: c.email, messageId: "no-such-message" },
      { type: "opened", channel: "email", address: "someone.else@example.com", messageId: s.providerRef },
      { type: "opened", channel: "email", address: c.email, messageId: "x".repeat(301) },
      { type: "opened", channel: "sms", address: c.email, messageId: s.providerRef },
    ]);
    assert.deepEqual(r, { accepted: 0, ignored: 5 });
    assert.deepEqual((await engagement(s.sendId)).events, []);
    // Unsigned: refused before anything is read.
    const raw = JSON.stringify({ events: [{ type: "opened", channel: "email", address: c.email, messageId: s.providerRef }] });
    const u = await pub("/_os/p/generic", { method: "POST", headers: { "content-type": "application/json", "x-opensignoff-timestamp": String(Math.floor(Date.now() / 1000)) }, body: raw });
    assert.equal(u.status, 401);
    assert.deepEqual((await engagement(s.sendId)).events, []);
  });
});

// ---------------------------------------------------------------------------
// Opens (issue #335)
// ---------------------------------------------------------------------------

describe("the open image", () => {
  const openPaths = (html: string) => [...html.matchAll(/<img src="https:\/\/example\.com(\/_os\/o\/[^"]+)" width="1" height="1" alt=""/g)].map((m) => m[1]);
  const setOpens = async (on: boolean) => {
    const r = await A.post("/settings/sending", { trackOpens: on }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.settings.trackOpens, on);
  };
  const assertImage = (r: Pub, what: string) => {
    assert.equal(r.status, 200, what);
    assert.equal(r.headers["content-type"], "image/gif", what);
    assert.equal(r.headers["cache-control"], "no-store, no-cache, must-revalidate, max-age=0", what);
    assert.equal(r.headers.pragma, "no-cache", what);
    assert.equal(r.headers["set-cookie"], undefined, what);
    if (what !== "HEAD") assert.equal(r.bytes.subarray(0, 6).toString("latin1"), "GIF89a", what);
  };

  test("an HTML marketing email carries one open image (the text part none); loading it records email.opened once, and a provider's open after it adds nothing", async () => {
    assert.equal((await A.get("/settings/sending", marketer)).body.settings.trackOpens, true, "on by default");
    const c = await contact();
    const s = await sendOne(c.id);
    assert.equal(s.card.payload.trackOpens, true, "the card says opens are tracked");
    const [img, ...more] = openPaths(s.html);
    assert.ok(img, s.html);
    assert.deepEqual(more, [], "one image");
    assert.ok(!s.text.includes("/_os/o/"), "the text part has none");
    assert.deepEqual(clickLinks(s.html).length, 2, "the image is not a tracked link");
    // HEAD answers the image and records nothing.
    assertImage(await pub(img, { method: "HEAD" }), "HEAD");
    assert.deepEqual((await engagement(s.sendId)).events, []);
    assertImage(await pub(img), "first load");
    assertImage(await pub(img), "second load");
    const base = { contactId: c.id, item: s.item, step: null, sendId: s.sendId, approvalId: s.approvalId };
    let e = await engagement(s.sendId);
    assert.deepEqual(e.events.map((x) => [x.type, x.caused_by, x.payload]), [["email.opened", P, base]], "once per send");
    assert.deepEqual(e.engagement.map((x) => x.type), ["opened"]);
    const got = await received(s.sendId, 1);
    assert.deepEqual(got.map((g) => g.type), ["email.opened"], "the sending plugin receives it");
    // The provider reports the same open: one event, whichever came first.
    await providerEvents([{ type: "opened", channel: "email", address: c.email, messageId: s.providerRef }]);
    e = await engagement(s.sendId);
    assert.deepEqual(e.events.map((x) => x.type), ["email.opened"]);
  });

  test("negative: once the contact is deleted on request, loading the image records nothing", async () => {
    const c = await contact();
    const s = await sendOne(c.id);
    const [img] = openPaths(s.html);
    assert.equal((await A.post(`/contacts/${c.id}/delete`, {}, owner)).status, 200);
    assertImage(await pub(img), "after deletion");
    const e = await engagement(s.sendId);
    assert.deepEqual(e.engagement, []);
    assert.deepEqual(e.events.filter((x) => x.type === "email.opened"), []);
  });

  test("negative: a forged, edited, expired or foreign token answers the same image and records nothing", async () => {
    const c = await contact();
    const s = await sendOne(c.id);
    const [img] = openPaths(s.html);
    const token = img.slice("/_os/o/".length);
    const [id, day, sig] = token.split(".");
    const flip = (x: string) => (x[0] === "A" ? "B" : "A") + x.slice(1);
    const otherKey = { VAULT_KEY: Buffer.from(Array.from({ length: 32 }, () => 7)).toString("base64") };
    for (const bad of [
      await signOpen(otherKey, s.sendId, DAY + 10),
      [id, String(Number(day) + 1), sig].join("."),
      [id, day, flip(sig)].join("."),
      [flip(id), day, sig].join("."),
      await signOpen(KEYS, s.sendId, DAY - 1),
      await signOpen(KEYS, "1f8fad5b-d9cb-469f-a165-70867728950e", DAY + 10),
      await signClick(KEYS, s.sendId, 0, DAY + 10),
      `${token}x`,
      "x",
    ]) {
      assertImage(await pub(`/_os/o/${bad}`), bad);
    }
    assert.deepEqual((await engagement(s.sendId)).events, []);
    assert.deepEqual((await engagement(s.sendId)).engagement, []);
    // The real one still records.
    await pub(img);
    assert.deepEqual((await engagement(s.sendId)).events.map((x) => x.type), ["email.opened"]);
  });

  test("with trackOpens off there is no image and the card says so; turning it off after an approval stops it for that approval too; only an Owner changes it", async () => {
    assert.equal((await A.post("/settings/sending", { trackOpens: false }, marketer)).status, 403);
    assert.equal((await A.post("/settings/sending", { trackOpens: "no" }, owner)).status, 400);
    const c = await contact();
    const late = await sendOne(c.id, { between: () => setOpens(false) });
    assert.equal(late.card.payload.trackOpens, true);
    assert.deepEqual(openPaths(late.html), [], late.html);
    assert.ok(!late.html.includes("/_os/o/"));
    const off = await sendOne(c.id);
    assert.equal(off.card.payload.trackOpens, false);
    assert.ok(!off.html.includes("/_os/o/"));
    assert.equal(clickLinks(off.html).length, 2, "links are still tracked");
    await setOpens(true);
    const changes = (await A.get("/settings/sending", owner)).body.changes as { setting: string; from: number; to: number }[];
    assert.deepEqual(changes.slice(0, 2).map((x) => [x.setting, x.from, x.to]), [["trackOpens", 0, 1], ["trackOpens", 1, 0]]);
  });

  test("transactional email does not carry it while tracking on transactional email is off (the default)", async () => {
    const c = await contact();
    const s = await sendOne(c.id, { purpose: "transactional" });
    assert.equal(s.card.payload.trackOpens, false);
    assert.ok(!s.html.includes("/_os/o/"));
  });
});

// Issue #336: the Owner's "track clicks and opens on transactional email",
// off by default. Each test turns it back off, as the kernel is shared.
describe("tracking on transactional email", () => {
  const openPaths = (html: string) => [...html.matchAll(/<img src="https:\/\/example\.com(\/_os\/o\/[^"]+)" width="1" height="1" alt=""/g)].map((m) => m[1]);
  const setTx = async (on: boolean) => {
    const r = await A.post("/settings/sending", { trackTransactional: on }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.settings.trackTransactional, on);
  };

  test("off by default, and only an Owner turns it on; the change is recorded", async () => {
    assert.equal((await A.get("/settings/sending", marketer)).body.settings.trackTransactional, false, "off by default");
    assert.equal((await A.post("/settings/sending", { trackTransactional: true }, marketer)).status, 403, "only an Owner changes it");
    assert.equal((await A.post("/settings/sending", { trackTransactional: "yes" }, owner)).status, 400);
    assert.equal((await A.get("/settings/sending", owner)).body.settings.trackTransactional, false);
    try {
      await setTx(true);
    } finally {
      await setTx(false);
    }
    const changes = (await A.get("/settings/sending", owner)).body.changes as { setting: string; from: number; to: number }[];
    assert.deepEqual(changes.slice(0, 2).map((x) => [x.setting, x.from, x.to]), [["trackTransactional", 1, 0], ["trackTransactional", 0, 1]]);
  });

  test("off: a transactional email goes as written and its card says it is not tracked", async () => {
    const c = await contact();
    const s = await sendOne(c.id, { purpose: "transactional" });
    assert.deepEqual([s.card.payload.trackClicks, s.card.payload.trackOpens, s.card.payload.trackTransactional], [false, false, false]);
    assert.ok(!/\/_os\/[co]\//.test(s.html), s.html);
    assert.ok(!s.text.includes("/_os/c/"), s.text);
    assert.deepEqual((await engagement(s.sendId)).links, []);
  });

  test("on: its links are tracked and it carries the open image; following them records email.clicked and email.opened", async () => {
    const c = await contact();
    let s: Sent;
    try {
      await setTx(true);
      s = await sendOne(c.id, { purpose: "transactional" });
    } finally {
      await setTx(false);
    }
    assert.deepEqual([s.card.payload.trackClicks, s.card.payload.trackOpens, s.card.payload.trackTransactional], [true, true, true], "the card says both are tracked");
    const links = clickLinks(s.html);
    assert.equal(links.length, 2, s.html);
    assert.ok(s.html.includes(`<a href="mailto:hi@example.com">`) && s.html.includes(`<a href="https://shop.example.org/unsubscribe">`), "control and unsubscribe links stay as written");
    assert.match(s.text, /https:\/\/example\.com\/_os\/c\//, "the text part's link is the redirect");
    const [img, ...more] = openPaths(s.html);
    assert.ok(img, s.html);
    assert.deepEqual(more, []);
    // The setting is off again now: what already went still records.
    const r = await pub(links[0]);
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, "https://shop.example.org/sale?a=1&b=2");
    await pub(img);
    const base = { contactId: c.id, item: s.item, step: null, sendId: s.sendId, approvalId: s.approvalId };
    const e = await engagement(s.sendId);
    assert.deepEqual(
      e.events.map((x) => [x.type, x.caused_by, x.payload]),
      [
        ["email.clicked", P, { ...base, link: { index: 0, url: "https://shop.example.org/sale" } }],
        ["email.opened", P, base],
      ],
    );
    assert.deepEqual((await received(s.sendId, 2)).map((g) => g.type), ["email.clicked", "email.opened"]);
  });

  test("a ticket asked before the setting existed (no trackTransactional) still offers Approve in the app and over MCP, and is decided and sent", async () => {
    // An MCP client on a token with the approve switch on, answering yes.
    const tok = await A.post("/mcp/tokens", { userId: owner.user.id, label: "older tickets", mayApprove: true }, owner);
    assert.equal(tok.status, 201, JSON.stringify(tok.body));
    const client = new Client({ name: "opensignoff-test", version: "1.0.0" }, { versionNegotiation: { mode: "auto" }, capabilities: { elicitation: {} } } as never);
    client.setRequestHandler("elicitation/create", async () => ({ action: "accept", content: { approve: true } }));
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${tok.body.token}` } } }));
    try {
      for (const purpose of ["marketing", "transactional"] as const) {
        for (const via of ["app", "mcp"] as const) {
          const what = `${purpose} in the ${via}`;
          const c = await contact();
          const mail: Mail = { to: [c.id], purpose, subject: `Older ${++n}`, html: HTML, text: TEXT };
          const t = await askMail(stubOk, P, mail);
          const drop = await k.post(`/test/approvals/${t.approvalId}/without-track-transactional`, {});
          assert.equal(drop.status, 200, JSON.stringify(drop));
          assert.equal("trackTransactional" in drop.body.request, false, "a ticket without the field");
          const card = (await A.get(`/approvals/${t.approvalId}`, owner)).body.approval;
          assert.equal(card.payload.trackTransactional, false, what);
          assert.deepEqual(payloadProblems(card.payload), [], `${what}: the app offers Approve`);
          if (via === "app") {
            const r = await A.post(`/approvals/${t.approvalId}/decision`, { decision: "approve", shownDigest: await payloadDigest(card.payload) }, owner);
            assert.equal(r.status, 200, JSON.stringify(r.body));
          } else {
            const r = (await client.callTool({ name: "approve", arguments: { approvalId: t.approvalId } })) as { isError?: boolean; content: { text: string }[] };
            const text = r.content.map((x) => x.text).join("");
            assert.equal(r.isError === true, false, text);
            assert.equal(JSON.parse(text).state, "approved", text);
          }
          const out = await sendMail(stubOk, t.item, mail);
          assert.equal(out[c.id].status, "sent", `${what}: ${JSON.stringify(out)}`);
        }
      }
    } finally {
      await client.close().catch(() => {});
    }
  });

  test("turning it off after an approval stops it for that approval; one asked while it was off stays untracked after it is turned on", async () => {
    const c = await contact();
    try {
      await setTx(true);
      const late = await sendOne(c.id, { purpose: "transactional", between: () => setTx(false) });
      assert.deepEqual([late.card.payload.trackClicks, late.card.payload.trackOpens], [true, true]);
      assert.ok(!/\/_os\/[co]\//.test(late.html), late.html);
      assert.ok(!late.text.includes("/_os/c/"), late.text);
      const early = await sendOne(c.id, { purpose: "transactional", between: () => setTx(true) });
      assert.deepEqual([early.card.payload.trackClicks, early.card.payload.trackOpens, early.card.payload.trackTransactional], [false, false, false]);
      assert.ok(!/\/_os\/[co]\//.test(early.html), early.html);
      // Marketing email is tracked as before, whatever this setting.
      const m = await sendOne(c.id);
      assert.equal(m.card.payload.trackTransactional, true);
      assert.equal(clickLinks(m.html).length, 2);
    } finally {
      await setTx(false);
    }
  });
});

// Issue #323 review: the own-scope path (`own: gate.send`). A plugin with
// only gate.send and gate.publish (no contact read scope, so no audience)
// sends under an item its own page's posts trigger, and still receives
// email.clicked for that email.
describe("a sender without contact read access", () => {
  const R = `own-${process.pid % 1000}`;
  const PAGE = `/own-${process.pid % 1000}`;
  const call = async (binding: string, method: string, args: unknown[] = []) => {
    const res = await k.post(`/test/plugins/${R}/actions/call`, { input: { o: { binding, method, args } } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.result.ok, true, JSON.stringify(res.body.result));
    return res.body.result.value;
  };
  const approve = async (id: string) => {
    const card = (await A.get(`/approvals/${id}`, owner)).body.approval;
    const r = await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest(card.payload) }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };

  test("receives email.clicked for the email its own page's post triggered", async () => {
    const worker = probeWorker("v1").replace(
      "  actions: {",
      `  events: {
    async "form.sent"(event: any, ctx: any) {
      const p = event.payload.value;
      for (const t of (await ctx.env.STORE.list("${R}.auto")).things) {
        if ((await ctx.env.GATE.status(t.id))?.state !== "active") continue;
        await ctx.env.GATE.send({ under: t.id, to: p.contactId, subject: "Offer", html: ${JSON.stringify(HTML)}, text: ${JSON.stringify(TEXT)} });
      }
    },
    "email.clicked"(event: any, ctx: any) {
      ctx.sql.exec("INSERT INTO notes (body) VALUES (?)", JSON.stringify({ type: event.type, payload: event.payload.value }));
    },
  },
  actions: {`,
    );
    const b = bundle({ name: R, scopes: ["store.write", "gate.send", "gate.publish", "events.subscribe"], events: { subscribes: ["form.sent", "email.clicked"] }, worker });
    const m = JSON.parse(b["manifest.json"]);
    m.store = {
      kinds: [
        {
          name: "auto",
          title: "Automation",
          plural: "Automations",
          fields: [{ name: "trigger", title: "Trigger", type: "json", required: true }],
          approval: { purpose: "marketing", card: { fields: ["trigger"] }, on: { event: "form.sent", filter: "trigger" } },
        },
      ],
    };
    const res = await k.post("/test/plugins/install", { bundle: { ...b, "manifest.json": JSON.stringify(m) } });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    assert.equal((await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" })).body.approval.result?.value?.ok, true);
    const html = `<form method="post" action="/_os/f${PAGE}"><input name="email" type="email"><button>Go</button></form>`;
    await approve((await call("GATE", "publish", [{ path: PAGE, title: "Own", html }])).approvalId);
    const item = (await call("STORE", "save", [`${R}.auto`, { name: "Offer", data: { trigger: PAGE } }])).id;
    const ask = await call("GATE", "ask", [{ item }]);
    await approve(ask.approvalId);
    const c = await contact();
    const page = await pub(PAGE);
    const token = /name="_os_t" value="([^"]+)"/.exec(page.text)![1].replace(/&quot;/g, '"').replace(/&amp;/g, "&");
    await new Promise((r) => setTimeout(r, 3100));
    const post = await pub(`/_os/f${PAGE}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }, body: new URLSearchParams({ _os_t: token, email: c.email }).toString() });
    assert.ok([200, 303].includes(post.status), post.text);
    let s: { id: string; status: string } | undefined;
    for (let i = 0; i < 100 && !s; i++) {
      s = ((await k.get(`/test/sends/${ask.approvalId}`)).body.sends as { id: string; status: string }[]).find((x) => x.status === "sent");
      if (!s) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(s, "the triggered email was sent");
    const email = ((await k.get(`/test/fake-core/log?plugin=${R}`)).body.entries as { binding: string; args: any[] }[]).filter((e) => e.binding === "OUTBOUND").map((e) => e.args[0]).find((a) => a.approvalId === ask.approvalId);
    const [sale] = clickLinks(email.html);
    assert.equal((await pub(sale)).status, 302);
    const got = await received(s!.id, 1, R);
    assert.deepEqual(got.map((g) => g.type), ["email.clicked"]);
  });
});
