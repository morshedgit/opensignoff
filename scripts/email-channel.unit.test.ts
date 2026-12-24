// Issue #156: the Cloudflare Email Service channel (worker/kernel/
// email-channel.ts) with a fake send_email binding, on the node:sqlite
// stand-in for D1. The Worker test (scripts/email-channel.test.ts) runs the
// same channel through an approval in the local runtime.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cloudflareEmailChannel, emailFooter, EMAIL_CHANNEL_NAME, getEmailSender, NO_BUSINESS_REASON, NO_SENDER_REASON, setEmailSender } from "../worker/kernel/email-channel.ts";
import { NO_CHANNEL_REASON, resolveChannel } from "../worker/kernel/outbound.ts";
import { database } from "../worker/kernel/schema.ts";
import { addSuppression } from "../worker/kernel/suppression.ts";
import { fakeD1 } from "./fake-d1.ts";
import { TEST_SECRETS } from "./harness.ts";

type Sent = Parameters<EmailBindingLike["send"]>[0];
type EmailBindingLike = { send(m: any): Promise<{ messageId: string }> };

function fakeBinding(o: { fail?: unknown; result?: unknown } = {}) {
  const sent: Sent[] = [];
  return {
    sent,
    async send(m: Sent) {
      sent.push(m);
      if (o.fail !== undefined) throw o.fail;
      return (o.result ?? { messageId: "<m1@example.com>" }) as { messageId: string };
    },
  };
}

async function setup(o: { sender?: boolean; business?: boolean } = {}) {
  const env = { DB: fakeD1() } as any;
  const db = await database(env);
  if (o.business !== false) await db.prepare("INSERT INTO business_identity (id, name, address, updated_at, updated_by) VALUES (1, ?, ?, ?, ?)").bind("Example Studio", "1 Main St, Example City", "2026-12-11T00:00:00Z", "u1").run();
  if (o.sender !== false) await setEmailSender(env, { fromAddress: "hello@example.com", fromName: "Example Studio", replyTo: "desk@example.com" }, { userId: "u1" });
  return env;
}

const MESSAGE = { contactId: "c1", subject: "Your refill", body: "Your refill is due." };
const MARKETING = { approvalId: "a1", plugin: "p", purpose: "marketing" as const };
const TRANSACTIONAL = { approvalId: "a1", plugin: "p", purpose: "transactional" as const };

test("a sent email: the Owner's sender, the exact body, the footer with the business and an unsubscribe line, and the message id", async () => {
  const env = await setup();
  const b = fakeBinding();
  const r = await cloudflareEmailChannel(env, b).send("jane@example.com", MESSAGE, MARKETING);
  assert.deepEqual(r, { ok: true, providerRef: "<m1@example.com>" });
  assert.equal(b.sent.length, 1);
  const m = b.sent[0];
  assert.deepEqual(m.from, { email: "hello@example.com", name: "Example Studio" });
  assert.equal(m.to, "jane@example.com");
  assert.equal(m.replyTo, "desk@example.com");
  assert.equal(m.subject, "Your refill");
  assert.equal(m.html, undefined, "plain text only");
  assert.ok(m.text.startsWith("Your refill is due.\n\n-- \nExample Studio\n1 Main St, Example City\n"), m.text);
  assert.match(m.text, /To stop, reply to this email and ask to unsubscribe\./);
  assert.equal(m.headers, undefined, "no public origin or vault key here: no link and no List-Unsubscribe header (issue #162)");
});

test("a transactional email carries the business footer but no unsubscribe line", async () => {
  const env = await setup();
  const b = fakeBinding();
  assert.equal((await cloudflareEmailChannel(env, b).send("jane@example.com", MESSAGE, TRANSACTIONAL)).ok, true);
  assert.match(b.sent[0].text, /-- \nExample Studio\n1 Main St, Example City/);
  assert.doesNotMatch(b.sent[0].text, /unsubscribe/i);
});

test("the footer takes the unsubscribe link when issue #162 provides one", () => {
  assert.match(emailFooter({ name: "B", address: "A" }, true, "https://example.com/_os/u/x"), /To stop, open https:\/\/example\.com\/_os\/u\/x$/);
  assert.doesNotMatch(emailFooter({ name: "B", address: "A" }, false, "https://example.com/_os/u/x"), /To stop/);
});

test("no from address: refused with a plain reason and nothing reaches the binding", async () => {
  const env = await setup({ sender: false });
  const b = fakeBinding();
  const r = await cloudflareEmailChannel(env, b).send("jane@example.com", MESSAGE, MARKETING);
  assert.deepEqual(r, { ok: false, error: "no sender address is set; nothing was sent", reason: NO_SENDER_REASON });
  assert.equal(b.sent.length, 0);
});

test("no business name and address: refused, because every email carries them", async () => {
  const env = await setup({ business: false });
  const b = fakeBinding();
  const r = await cloudflareEmailChannel(env, b).send("jane@example.com", MESSAGE, MARKETING);
  assert.equal(r.ok, false);
  assert.equal((r as { reason: string }).reason, NO_BUSINESS_REASON);
  assert.equal(b.sent.length, 0);
});

test("a from address without a name is a plain string", async () => {
  const env = await setup();
  await setEmailSender(env, { fromAddress: "hello@example.com" }, { userId: "u1" });
  const b = fakeBinding();
  assert.equal((await cloudflareEmailChannel(env, b).send("jane@example.com", MESSAGE, MARKETING)).ok, true);
  assert.equal(b.sent[0].from, "hello@example.com");
  assert.equal(b.sent[0].replyTo, undefined);
});

test("Email Service errors become kernel reasons; the service's message never appears", async () => {
  const env = await setup();
  const err = (code: string | undefined, message = "SECRET upstream text <script>") => Object.assign(new Error(message), code === undefined ? {} : { code });
  const cases: [unknown, RegExp][] = [
    [err("E_RECIPIENT_SUPPRESSED"), /suppression list/],
    [err("E_SENDER_DOMAIN_NOT_AVAILABLE"), /not on a domain set up for Cloudflare Email Sending/],
    [err("E_SENDER_NOT_VERIFIED"), /not on a domain set up/],
    [err("E_RECIPIENT_PLAN_RESTRICTED"), /verified addresses/],
    [err("E_DAILY_LIMIT_EXCEEDED"), /sending limit was reached/],
    [err("E_ACCOUNT_SUSPENDED"), /paused email sending/],
    [err("E_INTERNAL_SERVER_ERROR"), /may not have been sent/],
    [err("E_HEADER_VALUE_INVALID"), /malformed/],
    [err("E_SOMETHING_NEW"), /^Cloudflare Email Service refused the message\. Nothing was sent\.$/],
    [err(undefined), /^Cloudflare Email Service refused the message\. Nothing was sent\.$/],
    [new TypeError("SECRET bad argument"), /^Cloudflare Email Service refused the message\. Nothing was sent\.$/],
    [err("not a code; SECRET"), /^Cloudflare Email Service refused the message\. Nothing was sent\.$/],
  ];
  for (const [thrown, want] of cases) {
    const r = (await cloudflareEmailChannel(env, fakeBinding({ fail: thrown })).send("jane@example.com", MESSAGE, MARKETING)) as { ok: false; error: string; reason: string };
    assert.equal(r.ok, false);
    assert.match(r.reason, want, String((thrown as Error).message));
    assert.doesNotMatch(r.reason + r.error, /SECRET|script/, "no provider text in the reason or the stored error");
  }
  const r = (await cloudflareEmailChannel(env, fakeBinding({ fail: err("E_RECIPIENT_SUPPRESSED") })).send("jane@example.com", MESSAGE, MARKETING)) as { error: string };
  assert.equal(r.error, "Cloudflare Email Service refused the message (E_RECIPIENT_SUPPRESSED); nothing was sent");
  for (const code of ["E_DELIVERY_FAILED", "E_INTERNAL_SERVER_ERROR"]) {
    const u = (await cloudflareEmailChannel(env, fakeBinding({ fail: err(code) })).send("jane@example.com", MESSAGE, MARKETING)) as { error: string };
    assert.equal(u.error, `Cloudflare Email Service refused the message (${code}); it may not have been sent`);
  }
});

test("a send that resolves without a message id is not counted as sent", async () => {
  const env = await setup();
  const r = await cloudflareEmailChannel(env, fakeBinding({ result: {} })).send("jane@example.com", MESSAGE, MARKETING);
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /returned no message id/);
});

test("a subject with a line break is refused before the binding", async () => {
  const env = await setup();
  const b = fakeBinding();
  const r = await cloudflareEmailChannel(env, b).send("jane@example.com", { ...MESSAGE, subject: "Hi\r\nBcc: x@example.com" }, MARKETING);
  assert.equal(r.ok, false);
  assert.equal(b.sent.length, 0);
});

test("resolveChannel: the binding is the switch; without it email has no channel", async () => {
  const env = await setup();
  assert.deepEqual(await resolveChannel(env), { ok: false, error: "no email channel is configured; nothing was sent", reason: NO_CHANNEL_REASON });
  const r = await resolveChannel({ ...env, EMAIL: fakeBinding() });
  assert.equal(r.ok && r.channel.name, EMAIL_CHANNEL_NAME);
});

test("sender settings: a plain address is required; name and reply-to are optional and checked", async () => {
  const env = await setup({ sender: false });
  assert.equal(await getEmailSender(env), null);
  for (const bad of [{}, { fromAddress: "Example Studio <hello@example.com>" }, { fromAddress: "hello@example.com\r\nBcc: x@example.com" }, { fromAddress: "hello" }, { fromAddress: "hello@example.com", replyTo: "nope" }, { fromAddress: "hello@example.com", fromName: "Example\nStudio" }, { fromAddress: "hello@example.com", fromName: "Example‮Studio" }, { fromAddress: "hello@example.com", extra: 1 }]) {
    await assert.rejects(setEmailSender(env, bad, { userId: "u1" }), undefined, JSON.stringify(bad));
  }
  const s = await setEmailSender(env, { fromAddress: " hello@example.com ", fromName: "", replyTo: null }, { userId: "u1" });
  assert.deepEqual({ ...s, updatedAt: "" }, { fromAddress: "hello@example.com", fromName: null, replyTo: null, updatedAt: "", updatedBy: "u1" });
  assert.equal((await getEmailSender(env))?.fromAddress, "hello@example.com");
});

// Issue #162.
test("a marketing email carries the signed unsubscribe link and the one-click List-Unsubscribe headers; a transactional one neither", async () => {
  const env = Object.assign(await setup(), { VAULT_KEY: TEST_SECRETS.VAULT_KEY, PUBLIC_ORIGIN: "https://example.com" });
  const b = fakeBinding();
  assert.equal((await cloudflareEmailChannel(env, b).send("jane@example.com", MESSAGE, MARKETING)).ok, true);
  const m = b.sent[0];
  const url = /To stop, open (https:\/\/example\.com\/_os\/u\/v1\.email\.c1\.[A-Za-z0-9_-]{43})$/m.exec(m.text)?.[1];
  assert.ok(url, m.text);
  assert.deepEqual(m.headers, { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
  assert.equal((await cloudflareEmailChannel(env, b).send("jane@example.com", MESSAGE, TRANSACTIONAL)).ok, true);
  assert.equal(b.sent[1].headers, undefined);
  assert.doesNotMatch(b.sent[1].text, /_os\/u\//);
});

test("resolveChannel wraps the email channel in the suppression list: nothing reaches the binding for a suppressed address", async () => {
  const env = Object.assign(await setup(), { VAULT_KEY: TEST_SECRETS.VAULT_KEY });
  const b = fakeBinding();
  const r0 = await resolveChannel({ ...env, EMAIL: b });
  assert.ok(r0.ok);
  const ch = r0.channel;
  await addSuppression(env, { channel: "email", address: "Gone@Example.com", reason: "hard_bounce", source: "generic" });
  await addSuppression(env, { channel: "email", address: "spam@example.com", reason: "complaint", source: "generic" });
  const r = await ch.send("gone@example.com", MESSAGE, TRANSACTIONAL);
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /bounced permanently.*Nothing was sent\.$/);
  assert.equal((await ch.send("spam@example.com", MESSAGE, MARKETING)).ok, false);
  assert.equal(b.sent.length, 0);
  assert.equal((await ch.send("spam@example.com", MESSAGE, TRANSACTIONAL)).ok, true, "a complaint stops marketing only");
  assert.equal(b.sent.length, 1);
});

// Issue #224: a stored address with a hidden character cannot be found on the
// stop lists, so the channel refuses it rather than treating "not found" as
// "not stopped".
test("resolveChannel refuses an address that does not normalize, for every purpose, and sends nothing", async () => {
  const env = Object.assign(await setup(), { VAULT_KEY: TEST_SECRETS.VAULT_KEY });
  const b = fakeBinding();
  const r0 = await resolveChannel({ ...env, EMAIL: b });
  assert.ok(r0.ok);
  await addSuppression(env, { channel: "email", address: "gone@example.com", reason: "hard_bounce", source: "generic" });
  for (const to of ["gone\u200b@example.com", "gone\u0000@example.com", "gone\u202e@example.com", "not an address"]) {
    for (const ref of [MARKETING, TRANSACTIONAL]) {
      const r = await r0.channel.send(to, MESSAGE, ref);
      assert.equal(r.ok, false, JSON.stringify(to));
      assert.match((r as { reason: string }).reason, /not valid.*Nothing was sent\./);
    }
  }
  assert.equal(b.sent.length, 0);
  assert.equal((await r0.channel.send("fine@example.com", MESSAGE, TRANSACTIONAL)).ok, true);
});

// Issue #229 (docs/store.md section 6): an approved HTML version goes to the
// binding as html next to the text, and both end with the kernel's footer.
test("an HTML email: html and text together, each with the business footer and the unsubscribe line", async () => {
  const env = await setup();
  const b = fakeBinding();
  const r = await cloudflareEmailChannel(env, b).send("jane@example.com", MESSAGE, { ...MARKETING, html: "<h1>Hi Jane</h1><p>Your refill is due.</p>" });
  assert.equal(r.ok, true);
  const m = b.sent[0];
  assert.ok(m.text.startsWith("Your refill is due.\n\n-- \nExample Studio\n"), m.text);
  assert.ok(m.html.startsWith("<h1>Hi Jane</h1><p>Your refill is due.</p><div "), m.html);
  assert.match(m.html, /Example Studio<br>1 Main St, Example City/);
  assert.match(m.html, /To stop, reply to this email and ask to unsubscribe\./);
});

