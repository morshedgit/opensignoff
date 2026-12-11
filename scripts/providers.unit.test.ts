// Issue #155: provider plugins described in the manifest (contract 0.4).
// The validator's rules, the request the kernel builds from a description,
// the id it reads back and the failures in kernel words, on the node:sqlite
// stand-in for D1 with fetch replaced. The example is the one in
// docs/contract.md section 3 (a fictional SMS service at api.example.com),
// read from the doc so the two cannot drift. The Worker test is
// scripts/providers.test.ts.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { validateBundle, validateUpgrade, type Bundle, type Manifest, type ProviderDecl } from "../contract/v0/validate.ts";
import { setEmailSender } from "../worker/kernel/email-channel.ts";
import { marketingSmsProblem, NO_STOP_PROVIDER_REASON, providerBody, providerChannel, providerFailure, providerMessageId, reasonFor, smsOptOutLine } from "../worker/kernel/providers.ts";
import { setPluginEventsSecret } from "../worker/kernel/provider-events.ts";
import { database } from "../worker/kernel/schema.ts";
import { putSecret } from "../worker/kernel/vault.ts";
import { outboundChannel, resolveChannel } from "../worker/kernel/outbound.ts";
import { register } from "../worker/kernel/registry.ts";
import { fakeD1 } from "./fake-d1.ts";
import { TEST_SECRETS } from "./harness.ts";
import { bundle } from "./kit.ts";
import { docExample, providerBundle } from "./provider-example.ts";

const codes = (b: Bundle) => validateBundle(b).errors.map((e) => e.code);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

test("the docs example validates as a 0.4 bundle with http and no http scope", () => {
  const r = validateBundle(providerBundle());
  assert.deepEqual(r.errors, []);
  assert.equal(r.manifest?.provider?.channel, "sms");
});

test("validator: version gate, endpoint, credential, fields, channel and callbacks", () => {
  assert.ok(codes(providerBundle({ contractVersion: "0.3" })).includes("manifest.contract-feature"));
  assert.ok(codes(providerBundle({ name: "generic" })).includes("manifest.provider"), "generic is the kernel's events path");
  const p = () => clone(docExample().provider) as any;
  const bad = (mutate: (x: any) => void, why: string) => {
    const x = p();
    mutate(x);
    assert.ok(codes(providerBundle({ provider: x })).some((c) => c === "manifest.provider" || c.startsWith("schema.")), why);
  };
  bad((x) => (x.request.url = "https://api.other.example.com/v1/messages"), "host not on allowedHosts");
  bad((x) => (x.request.url = "http://api.example.com/v1/messages"), "not https");
  bad((x) => (x.request.url = "https://api.example.com:8443/v1/messages"), "a port");
  bad((x) => (x.request.url = "https://user:pw@api.example.com/v1/messages"), "user info");
  bad((x) => (x.request.credential = "other-key"), "credential not declared");
  bad((x) => x.request.fields.push({ name: "x", from: "to", value: "y" }), "both from and value");
  bad((x) => x.request.fields.push({ name: "x" }), "neither from nor value");
  bad((x) => x.request.fields.push({ name: "to", value: "y" }), "a name twice");
  bad((x) => x.request.fields.push({ name: "other", from: "to" }), "a kernel field twice");
  bad((x) => x.request.fields.push({ name: "options", value: "y" }), "a json parent of options.kind");
  bad((x) => x.request.fields.push({ name: "subject", from: "subject" }), "an sms has no subject");
  bad((x) => (x.request.fields = x.request.fields.filter((f: any) => f.from !== "text")), "text is required");
  bad((x) => x.request.fields.push({ name: "tab", value: "a\tb" }), "a control character in a value");
  bad((x) => x.errors.push({ status: 400, reason: "rejected" }), "a status twice");
  bad((x) => x.errors.push({ status: 503, reason: "rejected" }), "only 4xx statuses");
  bad((x) => x.events.types.push({ value: "spam", event: "complaint" }), "complaint is email only");
  bad((x) => (x.request.method = "GET"), "POST or PUT only");
  // An email provider must send the Owner's sender and the subject.
  const email = p();
  email.channel = "email";
  email.events.types = [{ value: "bounced", event: "hard_bounce" }];
  assert.ok(codes(providerBundle({ provider: email })).includes("manifest.provider"), "email without subject");
  email.request.fields.push({ name: "subject", from: "subject" });
  assert.deepEqual(codes(providerBundle({ provider: email })), []);
  // A credential declared for another host may not be sent to the endpoint.
  const http = clone(docExample().http) as any;
  http.allowedHosts.push("keys.example.com");
  http.credentials[0].hosts = ["keys.example.com"];
  assert.ok(codes(providerBundle({ http })).includes("manifest.provider"));
  // http without an http scope stays refused without a provider.
  const plain = bundle({ name: "plain", contractVersion: "0.4", http: docExample().http, scopes: [] });
  assert.ok(codes(plain).includes("manifest.http-without-scope"));
});

test("validateUpgrade: a changed, added or removed description needs consent", () => {
  const before = providerBundle();
  const same = providerBundle({ version: "1.0.1" });
  const r0 = validateUpgrade(before, same);
  assert.equal(r0.changedProvider, false);
  assert.equal(r0.needsConsent, false);
  const p = clone(docExample().provider) as any;
  p.request.fields.push({ name: "ref", value: "x" });
  const r1 = validateUpgrade(before, providerBundle({ version: "1.0.1", provider: p }));
  assert.equal(r1.changedProvider, true);
  assert.equal(r1.needsConsent, true);
  const plain = bundle({ name: "example-sms", contractVersion: "0.4", version: "1.0.1", actions: [] });
  assert.equal(validateUpgrade(before, plain).changedProvider, true, "removed");
  assert.equal(validateUpgrade(bundle({ name: "example-sms", contractVersion: "0.4", actions: [] }), providerBundle({ version: "1.0.1" })).changedProvider, true, "added");
});

test("providerBody: kernel fields and fixed values only, nested by dots in json, left out when missing", () => {
  const p = docExample().provider;
  const json = providerBody(p, { to: "+15550100123", from: "+15550100100", text: "Hi" });
  assert.equal(json.contentType, "application/json");
  assert.equal(json.body, JSON.stringify({ to: "+15550100123", from: "+15550100100", body: "Hi", options: { kind: "sms" } }));
  assert.equal(JSON.parse(providerBody(p, { to: "+15550100123", text: "Hi" }).body).from, undefined, "no sender: the field is left out");
  const form = providerBody({ ...p, request: { ...p.request, format: "form" } }, { to: "+15550100123", from: "+15550100100", text: "Hi & bye" });
  assert.equal(form.contentType, "application/x-www-form-urlencoded");
  assert.equal(form.body, "to=%2B15550100123&from=%2B15550100100&body=Hi+%26+bye&options.kind=sms");
});

test("field names cannot reach Object.prototype: the validator refuses them, and the body builder skips them", () => {
  const p = docExample().provider;
  for (const name of ["constructor.prototype.polluted", "__proto__.polluted", "a.prototype"]) {
    const bad = { ...p, request: { ...p.request, fields: [...p.request.fields, { name, value: "yes" }] } };
    const r = validateBundle(providerBundle({ provider: bad }));
    // `__proto__` already fails the schema's name pattern (a letter first);
    // the kernel check refuses the others by name.
    const code = name.startsWith("__") ? "schema.pattern" : "manifest.provider";
    assert.ok(r.errors.some((x: any) => x.code === code && x.path.startsWith("/provider/request/fields/")), `${name}: ${JSON.stringify(r.errors)}`);
    const body = providerBody(bad, { to: "+15550100123", from: "+15550100100", text: "Hi" });
    assert.equal(({} as any).polluted, undefined, name);
    assert.equal((Object.prototype as any).polluted, undefined, name);
    assert.equal(body.body, JSON.stringify({ to: "+15550100123", from: "+15550100100", body: "Hi", options: { kind: "sms" } }), name);
  }
  // A value field and a parent of the same name: the later one never descends into a string.
  const clash = { ...p, request: { ...p.request, fields: [...p.request.fields, { name: "to.x", value: "y" }] } };
  assert.equal(providerBody(clash, { to: "+15550100123", text: "Hi" }).body, JSON.stringify({ to: "+15550100123", body: "Hi", options: { kind: "sms" } }));
});

test("providerMessageId: plain ids only, at the pointer", () => {
  assert.equal(providerMessageId("/message/id", '{"message":{"id":"msg_01-AB.c"}}'), "msg_01-AB.c");
  assert.equal(providerMessageId("/message/id", '{"message":{"id":42}}'), "42");
  assert.equal(providerMessageId("/items/0/id", '{"items":[{"id":"x1"}]}'), "x1");
  for (const body of ['{"message":{"id":"<script>alert(1)</script>"}}', '{"message":{"id":""}}', '{"message":{"id":{"a":1}}}', '{"message":{}}', "not json", '{"message":{"id":"' + "a".repeat(201) + '"}}', '{"message":{"id":-1}}']) {
    assert.equal(providerMessageId("/message/id", body), null, body);
  }
  assert.equal(providerMessageId("/toString", "{}"), null, "no inherited properties");
});

test("failures: the description's 4xx list, the defaults, and every 5xx unavailable; kernel words only", () => {
  const p = docExample().provider;
  assert.equal(reasonFor(p, 400), "invalid_recipient");
  assert.equal(reasonFor(p, 402), "account");
  assert.equal(reasonFor(p, 401), "auth");
  assert.equal(reasonFor(p, 403), "auth");
  assert.equal(reasonFor(p, 429), "rate_limited");
  assert.equal(reasonFor(p, 418), "rejected");
  assert.equal(reasonFor({ errors: [{ status: 404, reason: "invalid_recipient" }] }, 500), "unavailable");
  assert.equal(reasonFor(p, 302), "rejected");
  const f = providerFailure(p, "example-sms", "sms", 402);
  assert.equal(f.error, "provider example-sms answered 402 (account); nothing was sent");
  assert.match(f.reason, /^The provider example-sms refused the text message because of the account there .* Nothing was sent\.$/);
  assert.match(providerFailure(p, "example-sms", "sms", 503).error, /it may not have been sent$/);
});

// ---------------------------------------------------------------------------
// The channel, with fetch replaced
// ---------------------------------------------------------------------------

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Seen = { url: string; method: string; headers: Record<string, string>; body: string };
function fakeFetch(answer: () => Response | Promise<Response>): Seen[] {
  const seen: Seen[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    seen.push({ url: String(input), method: String(init?.method), headers, body: String(init?.body ?? "") });
    return answer();
  }) as typeof fetch;
  return seen;
}

async function env(o: { key?: boolean } = {}) {
  const e = { DB: fakeD1(), VAULT_KEY: TEST_SECRETS.VAULT_KEY } as any;
  const db = await database(e);
  await db.prepare("INSERT INTO business_identity (id, name, address, updated_at, updated_by) VALUES (1, ?, ?, ?, ?)").bind("Nail Studio", "1 Main St, Example City", "2026-12-11T00:00:00Z", "u1").run();
  if (o.key !== false) await putSecret(e, "example-sms", "api-key", "sk_example_secret", { userId: "u1" });
  return e;
}
const manifest = (provider?: ProviderDecl): Manifest => ({ ...validateBundle(providerBundle(provider ? { provider } : {})).manifest!, ...(provider ? { provider } : {}) });
const SMS = { contactId: "c1", channel: "sms" as const, body: "Your refill is due." };
const REF = { approvalId: "a1", plugin: "salon", purpose: "transactional" as const };
const MARKETING = { ...REF, purpose: "marketing" as const };
const UPSTREAM = "UPSTREAM-TEXT-NEVER-SHOWN <b>";

test("an SMS: the endpoint, the key in its header, the exact body, the id", async () => {
  const e = await env();
  const seen = fakeFetch(() => Response.json({ message: { id: "msg_1" } }, { status: 201 }));
  const ch = providerChannel(e, "example-sms", manifest(), { sender: "+15550100100" });
  assert.equal(ch.name, "plugin:example-sms");
  assert.equal(ch.dailyLimit, 500);
  const r = await ch.send("+15550100123", SMS, REF);
  assert.deepEqual(r, { ok: true, providerRef: "msg_1" });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "https://api.example.com/v1/messages");
  assert.equal(seen[0].method, "POST");
  assert.equal(seen[0].headers["x-api-key"], "sk_example_secret");
  assert.equal(seen[0].headers["content-type"], "application/json");
  assert.equal(seen[0].headers.authorization, undefined);
  assert.equal(seen[0].body, JSON.stringify({ to: "+15550100123", from: "+15550100100", body: "Your refill is due.", options: { kind: "sms" } }), "nothing added to an SMS");
});

test("refusals before the request: no key connected, no sender for a description that sends one", async () => {
  const seen = fakeFetch(() => Response.json({ message: { id: "x" } }));
  const noKey = await providerChannel(await env({ key: false }), "example-sms", manifest(), { sender: "+15550100100" }).send("+15550100123", SMS, REF);
  assert.equal(noKey.ok, false);
  assert.match((noKey as any).reason, /^The key api-key of the provider example-sms is not connected yet\./);
  const noSender = await providerChannel(await env(), "example-sms", manifest(), { sender: null }).send("+15550100123", SMS, REF);
  assert.match((noSender as any).reason, /^No sender number or name is set for the provider example-sms yet\./);
  assert.equal(seen.length, 0);
});

test("a marketing text message goes only through a provider that reports STOP replies with its callback secret connected (#199)", async () => {
  const seen = fakeFetch(() => Response.json({ message: { id: "msg_2" } }));
  const e = await env();
  const ch = providerChannel(e, "example-sms", manifest(), { sender: "+15550100100" });
  const noSecret = await ch.send("+15550100123", SMS, MARKETING);
  assert.equal(noSecret.ok, false);
  assert.equal((noSecret as any).reason, "Marketing text messages are not sent through the provider example-sms yet: its callback secret is not connected, so STOP replies to the opt-out line would not reach opensignoff. An Owner connects it in Settings. Nothing was sent.");
  assert.equal(seen.length, 0);
  assert.deepEqual(await ch.send("+15550100123", SMS, REF), { ok: true, providerRef: "msg_2" }, "a transactional one goes");
  await setPluginEventsSecret(e, "example-sms", "whsec_example", "u1");
  const body = "20% off this week.\nNail Studio: Reply STOP to opt out.";
  assert.deepEqual(await ch.send("+15550100123", { ...SMS, body }, MARKETING), { ok: true, providerRef: "msg_2" });
  assert.equal(JSON.parse(seen[1].body).body, body, "sent exactly as handed over, with the line");
  // A description with callbacks but no stop type, or no callbacks at all.
  const ex = docExample().provider;
  const noStop = { ...ex, events: { ...ex.events!, types: ex.events!.types.filter((t) => t.event !== "stop") } };
  for (const p of [noStop, { ...ex, events: undefined }]) {
    const r = await providerChannel(e, "example-sms", manifest(p as ProviderDecl), { sender: "+15550100100" }).send("+15550100123", SMS, MARKETING);
    assert.equal((r as any).reason, "Marketing text messages are not sent through the provider example-sms: its description does not report STOP replies, so a person who replies STOP to the opt-out line could not be stopped. An Owner picks a provider that reports them in Settings. Nothing was sent.");
  }
  assert.equal(seen.length, 2);
});

test("marketingSmsProblem: no provider picked is refused outside tests; a picked one is judged by its description and secret (#199)", async () => {
  const e = await env();
  assert.equal(await marketingSmsProblem(e), NO_STOP_PROVIDER_REASON);
  assert.equal(smsOptOutLine("Nail Studio"), "Nail Studio: Reply STOP to opt out.");
  await register(e, manifest(), "2026-12-11T00:00:00Z");
  await (await database(e)).prepare("INSERT INTO channel_providers (channel, plugin, sender, updated_at, updated_by) VALUES ('sms', 'example-sms', '+15550100100', '2026-12-11T00:00:00Z', 'u1')").run();
  assert.match((await marketingSmsProblem(e))!, /its callback secret is not connected/);
  await setPluginEventsSecret(e, "example-sms", "whsec_example", "u1");
  assert.equal(await marketingSmsProblem(e), null);
});

test("failures after the request carry no provider text", async () => {
  const e = await env();
  const cases: [() => Response, RegExp, RegExp][] = [
    [() => new Response(UPSTREAM, { status: 400 }), /refused the recipient's number\. Nothing was sent\.$/, /answered 400 \(invalid_recipient\); nothing was sent$/],
    [() => new Response(UPSTREAM, { status: 429 }), /sending limit was reached/, /\(rate_limited\)/],
    [() => new Response(UPSTREAM, { status: 502 }), /was unavailable \(it answered 502\), so the text message may not have been sent/, /it may not have been sent$/],
    [() => Response.json({ message: { id: UPSTREAM } }), /answered without a message id where its description says/, /without a message id/],
    [() => new Response(UPSTREAM, { status: 200 }), /answered without a message id/, /without a message id/],
  ];
  for (const [answer, reason, error] of cases) {
    fakeFetch(answer);
    const r = (await providerChannel(e, "example-sms", manifest(), { sender: "+15550100100" }).send("+15550100123", SMS, REF)) as any;
    assert.equal(r.ok, false);
    assert.match(r.reason, reason);
    assert.match(r.error, error);
    assert.ok(!JSON.stringify(r).includes("UPSTREAM"), JSON.stringify(r));
  }
  globalThis.fetch = (async () => {
    throw new TypeError(`connect failed ${UPSTREAM}`);
  }) as typeof fetch;
  const down = (await providerChannel(e, "example-sms", manifest(), { sender: "+15550100100" }).send("+15550100123", SMS, REF)) as any;
  assert.match(down.reason, /could not be reached, so the text message may not have been sent/);
  assert.ok(!JSON.stringify(down).includes("UPSTREAM"));
  globalThis.fetch = (async () => {
    throw new DOMException("timed out", "TimeoutError");
  }) as typeof fetch;
  const slow = (await providerChannel(e, "example-sms", manifest(), { sender: "+15550100100" }).send("+15550100123", SMS, REF)) as any;
  assert.match(slow.reason, /did not answer within 30 seconds\. The text message may still have been sent/);
});

test("an email provider sends the same email as the kernel's own channel: sender, subject, body and footer, unsubscribe link", async () => {
  const e = Object.assign(await env(), { PUBLIC_ORIGIN: "https://example.com" });
  await setEmailSender(e, { fromAddress: "hello@example.com", fromName: "Nail Studio" }, { userId: "u1" });
  const p = clone(docExample().provider) as any;
  p.channel = "email";
  p.request.format = "form";
  p.request.fields = [
    { name: "to", from: "to" },
    { name: "from", from: "from" },
    { name: "from_name", from: "fromName" },
    { name: "reply_to", from: "replyTo" },
    { name: "subject", from: "subject" },
    { name: "text", from: "text" },
    { name: "unsubscribe", from: "unsubscribeUrl" },
  ];
  delete p.events;
  const seen = fakeFetch(() => Response.json({ message: { id: "e1" } }));
  const r = await providerChannel(e, "example-sms", manifest(p), { sender: null }).send("jane@example.com", { contactId: "c1", channel: "email", body: "Your refill is due." }, MARKETING);
  assert.deepEqual(r, { ok: true, providerRef: "e1" });
  const sent = new URLSearchParams(seen[0].body);
  assert.equal(sent.get("from"), "hello@example.com");
  assert.equal(sent.get("from_name"), "Nail Studio");
  assert.equal(sent.get("reply_to"), null, "no reply-to set: left out");
  assert.equal(sent.get("subject"), "A message from Nail Studio");
  const unsub = sent.get("unsubscribe")!;
  assert.match(unsub, /^https:\/\/example\.com\/_os\/u\/v1\.email\.c1\./);
  assert.equal(sent.get("text"), `Your refill is due.\n\n-- \nNail Studio\n1 Main St, Example City\n\nYou are getting this email because you agreed to hear from Nail Studio. To stop, open ${unsub}\n`);
});

test("a pick whose plugin is gone, or no longer serves the channel, is no channel at all, never another provider", async () => {
  const e = Object.assign(await env(), { EMAIL: { send: async () => ({ messageId: "x" }) } });
  const db = await database(e);
  await db.prepare("INSERT INTO channel_providers (channel, plugin, sender, updated_at, updated_by) VALUES ('email', 'gone-mail', NULL, '2026-12-11T00:00:00Z', 'u1')").run();
  const r = await resolveChannel(e, "email");
  assert.equal(r.ok, false);
  assert.equal((r as { reason: string }).reason, "The provider chosen for email, gone-mail, is not installed or no longer serves them. An Owner picks one again in Settings. Nothing was sent.");
  assert.equal(await outboundChannel(e, "email"), null, "not Cloudflare Email Service instead");
  // An installed SMS provider picked for email does not serve it either.
  await register(e, manifest(), "2026-12-11T00:00:00Z");
  await db.prepare("UPDATE channel_providers SET plugin = 'example-sms' WHERE channel = 'email'").run();
  assert.equal((await resolveChannel(e, "email")).ok, false);
  await db.prepare("INSERT INTO channel_providers (channel, plugin, sender, updated_at, updated_by) VALUES ('sms', 'example-sms', '+15550100100', '2026-12-11T00:00:00Z', 'u1')").run();
  const sms = await resolveChannel(e, "sms");
  assert.equal(sms.ok && sms.channel.name, "plugin:example-sms");
  assert.equal(sms.ok && sms.channel.dailyLimit, 500, "the provider's own daily limit reaches the send limits");
});

// Issue #200: the one-click unsubscribe pair, named by the description and
// filled by the kernel.
const emailWithUnsub = (unsubscribe: unknown, format: "json" | "form" = "json") => {
  const p = clone(docExample().provider) as any;
  p.channel = "email";
  p.request.format = format;
  p.request.fields = [{ name: "to", from: "to" }, { name: "from", from: "from" }, { name: "subject", from: "subject" }, { name: "text", from: "text" }];
  if (unsubscribe !== undefined) p.request.unsubscribe = unsubscribe;
  delete p.events;
  return p;
};
const MAIL = { contactId: "c1", channel: "email" as const, body: "Your refill is due." };

test("validator: the unsubscribe pair names two targets and never a header that could carry a key", () => {
  const ok = (u: unknown, format: "json" | "form" = "json") => assert.deepEqual(codes(providerBundle({ provider: emailWithUnsub(u, format) })), []);
  const refused = (u: unknown, why: string, format: "json" | "form" = "json") => assert.ok(codes(providerBundle({ provider: emailWithUnsub(u, format) })).some((c) => c === "manifest.provider" || c.startsWith("schema.")), why);
  ok({ in: "headers", listUnsubscribe: "List-Unsubscribe", listUnsubscribePost: "List-Unsubscribe-Post" });
  ok({ in: "fields", listUnsubscribe: "headers.List-Unsubscribe", listUnsubscribePost: "headers.List-Unsubscribe-Post" });
  ok({ in: "fields", listUnsubscribe: "unsub", listUnsubscribePost: "unsub_post" }, "form");
  for (const bad of ["Authorization", "proxy-authorization", "Cookie", "Host", "Content-Type", "X-Forwarded-For", "x-api-key"]) {
    refused({ in: "headers", listUnsubscribe: bad, listUnsubscribePost: "List-Unsubscribe-Post" }, `${bad} as the first header`);
    refused({ in: "headers", listUnsubscribe: "List-Unsubscribe", listUnsubscribePost: bad.toUpperCase() }, `${bad} as the second header`);
  }
  refused({ in: "headers", listUnsubscribe: "X-Same", listUnsubscribePost: "x-same" }, "the same name twice");
  refused({ in: "headers", listUnsubscribe: "bad name", listUnsubscribePost: "X-B" }, "not a token");
  refused({ in: "headers", listUnsubscribe: "X-A", listUnsubscribePost: "X-B", extra: 1 }, "no free-form extras");
  refused({ in: "fields", listUnsubscribe: "to", listUnsubscribePost: "x" }, "a body field name already used");
  refused({ in: "fields", listUnsubscribe: "a.__proto__", listUnsubscribePost: "x" }, "a forbidden name part");
  refused({ in: "fields", listUnsubscribe: "subject.x", listUnsubscribePost: "y" }, "nests inside a body field in json");
  // An SMS provider has no unsubscribe pair.
  const sms = clone(docExample().provider) as any;
  sms.request.unsubscribe = { in: "headers", listUnsubscribe: "List-Unsubscribe", listUnsubscribePost: "List-Unsubscribe-Post" };
  assert.ok(codes(providerBundle({ provider: sms })).includes("manifest.provider"));
});

test("an email provider with declared headers sends both, filled by the kernel, for marketing over https only", async () => {
  const decl = { in: "headers", listUnsubscribe: "X-Unsub", listUnsubscribePost: "X-Unsub-Post" };
  const e = Object.assign(await env(), { PUBLIC_ORIGIN: "https://example.com" });
  await setEmailSender(e, { fromAddress: "hello@example.com", fromName: "Nail Studio" }, { userId: "u1" });
  const seen = fakeFetch(() => Response.json({ message: { id: "e1" } }));
  const ch = providerChannel(e, "example-sms", manifest(emailWithUnsub(decl)), { sender: null });
  assert.deepEqual(await ch.send("jane@example.com", MAIL, MARKETING), { ok: true, providerRef: "e1" });
  const url = JSON.parse(seen[0].body).text.match(/https:\/\/example\.com\/_os\/u\/\S+/)[0];
  assert.equal(seen[0].headers["x-unsub"], `<${url}>`);
  assert.equal(seen[0].headers["x-unsub-post"], "List-Unsubscribe=One-Click");
  assert.equal(seen[0].headers["x-api-key"], "sk_example_secret", "the key still goes in its own header");
  // Transactional: no link, no headers.
  await ch.send("jane@example.com", MAIL, REF);
  assert.equal(seen[1].headers["x-unsub"], undefined);
  assert.equal(seen[1].headers["x-unsub-post"], undefined);
  // An origin that is not https: the link has no headers, so none are sent.
  const plain = Object.assign(await env(), { PUBLIC_ORIGIN: "http://localhost:8787" });
  await setEmailSender(plain, { fromAddress: "hello@example.com", fromName: "Nail Studio" }, { userId: "u1" });
  await providerChannel(plain, "example-sms", manifest(emailWithUnsub(decl)), { sender: null }).send("jane@example.com", MAIL, MARKETING);
  assert.equal(seen[2].headers["x-unsub"], undefined);
  // No declaration: no extra headers.
  await providerChannel(e, "example-sms", manifest(emailWithUnsub(undefined)), { sender: null }).send("jane@example.com", MAIL, MARKETING);
  assert.equal(seen[3].headers["x-unsub"], undefined);
});

test("an email provider with declared body fields gets the pair as fields, in json and form", async () => {
  const e = Object.assign(await env(), { PUBLIC_ORIGIN: "https://example.com" });
  await setEmailSender(e, { fromAddress: "hello@example.com", fromName: "Nail Studio" }, { userId: "u1" });
  const seen = fakeFetch(() => Response.json({ message: { id: "e1" } }));
  await providerChannel(e, "example-sms", manifest(emailWithUnsub({ in: "fields", listUnsubscribe: "headers.List-Unsubscribe", listUnsubscribePost: "headers.List-Unsubscribe-Post" })), { sender: null }).send("jane@example.com", MAIL, MARKETING);
  const json = JSON.parse(seen[0].body);
  assert.match(json.headers["List-Unsubscribe"], /^<https:\/\/example\.com\/_os\/u\/v1\.email\.c1\.[^>]+>$/);
  assert.equal(json.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  const form = emailWithUnsub({ in: "fields", listUnsubscribe: "unsub", listUnsubscribePost: "unsub_post" }, "form");
  await providerChannel(e, "example-sms", manifest(form), { sender: null }).send("jane@example.com", MAIL, MARKETING);
  const sent = new URLSearchParams(seen[1].body);
  assert.match(sent.get("unsub")!, /^<https:\/\//);
  assert.equal(sent.get("unsub_post"), "List-Unsubscribe=One-Click");
  await providerChannel(e, "example-sms", manifest(form), { sender: null }).send("jane@example.com", MAIL, REF);
  assert.equal(new URLSearchParams(seen[2].body).get("unsub"), null, "transactional: left out");
});
