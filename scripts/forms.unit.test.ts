// Issue #78: the public form endpoint in plain Node (docs/public.md section
// 7). The handler runs against node:sqlite (fake-d1.ts) or against a database
// that fails the test on any touch, so these tests show which steps make no
// D1 query. scripts/forms.test.ts runs the same endpoint in workerd, through
// a stand-in business site, and pins the counters on real D1.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { PublicForm } from "../contract/v0/types.ts";
import {
  clientAddress,
  counterKeys,
  counterRows,
  countPost,
  declarationHash,
  DEPLOY_DAY_KEY,
  FORM_LIMITS,
  formLimits,
  gateKeys,
  handleFormPost,
  identityLine,
  REFUSALS,
  renderPageForms,
  serveForms,
  signToken,
  type FormEnv,
  type FormSnapshot,
  type RefusalCode,
} from "../worker/kernel/forms.ts";
import { OS_FORMS_CSS, pageStyle } from "../worker/kernel/page-sanitizer.ts";
import { hiddenCharacters } from "../worker/kernel/pages.ts";
import { database } from "../worker/kernel/schema.ts";
import { fakeD1 } from "./fake-d1.ts";
import { TEST_SECRETS } from "./harness.ts";

const ORIGIN = "https://example.com";
const PLUGIN = "news-plugin";
const VERSION = "0f8fad5b-d9cb-469f-a165-70867728950e";
const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);

const FORM: PublicForm = {
  id: "signup",
  title: "Sign up",
  submitLabel: "Send",
  fields: [
    { name: "name", type: "text", label: "Your name", maxLength: 100, contactField: "name" },
    { name: "email", type: "email", label: "Email", contactField: "email" },
    { name: "phone", type: "tel", label: "Phone", contactField: "phone" },
    { name: "note", type: "textarea", label: "Note", maxLength: 5000 },
  ],
  consent: { purpose: "marketing", text: "Send me offers by email." },
  event: "news-plugin.signup.submitted",
};

// A database that fails the test if anything touches it.
const noDb = () =>
  new Proxy(
    {},
    {
      get(_t, prop) {
        throw new Error(`D1 was touched (${String(prop)})`);
      },
    },
  ) as unknown as D1Database;

// Rate limit fakes: count calls; `refuse` lists keys that are over.
function gate(refuse: (key: string) => boolean = () => false) {
  const calls: string[] = [];
  return { calls, limit: async ({ key }: { key: string }) => (calls.push(key), { success: !refuse(key) }) } as RateLimit & { calls: string[] };
}

function env(o: Partial<FormEnv> & { DB?: D1Database } = {}): FormEnv & Record<string, unknown> {
  return { DB: o.DB ?? noDb(), VAULT_KEY: TEST_SECRETS.VAULT_KEY, FORM_CLIENT_GATE: o.FORM_CLIENT_GATE ?? gate(), FORM_GATE: o.FORM_GATE ?? gate(), ...o } as FormEnv & Record<string, unknown>;
}

const token = (o: { at?: number; formId?: string; plugin?: string; thanks?: string; versionId?: string } = {}) =>
  signToken({ VAULT_KEY: TEST_SECRETS.VAULT_KEY }, { plugin: o.plugin ?? PLUGIN, formId: o.formId ?? "signup", versionId: o.versionId ?? VERSION, at: o.at ?? NOW - 5000, thanks: o.thanks ?? "" });

function post(body: string | Record<string, string>, headers: Record<string, string> = {}): Request {
  const text = typeof body === "string" ? body : new URLSearchParams(body).toString();
  return new Request(`${ORIGIN}/_os/f/${PLUGIN}/signup`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "203.0.113.7", ...headers }, body: text });
}

const send = (req: Request, e: FormEnv = env(), formId = "signup", plugin = PLUGIN) => handleFormPost(req, e, plugin, formId, ORIGIN, { now: () => NOW });

async function assertRefused(res: Response, code: RefusalCode) {
  assert.equal(res.status, REFUSALS[code].status, `${code}: status`);
  assert.ok((await res.text()).startsWith(REFUSALS[code].text), `${code}: text`);
  assert.equal(res.headers.get("set-cookie"), null);
}

// ---------------------------------------------------------------------------
// Steps 1 to 4: refused with no D1 query
// ---------------------------------------------------------------------------

describe("steps 1 to 4 refuse a post without touching D1", () => {
  test("step 1: a foreign Origin, a wrong content-type, a body over 16 KiB (declared or streamed)", async () => {
    const t = await token();
    await assertRefused(await send(post({ _os_t: t }, { origin: "https://evil.test" })), "form.origin");
    for (const ok of ["null", ORIGIN]) assert.notEqual((await send(post({ _os_t: t, _os_hp: "x" }, { origin: ok }))).status, 403, `Origin ${ok} passes`);
    await assertRefused(await send(post({ _os_t: t }, { "content-type": "multipart/form-data; boundary=x" })), "form.content-type");
    await assertRefused(await send(post({ _os_t: t }, { "content-type": "application/json" })), "form.content-type");
    await assertRefused(await send(post({ _os_t: t }, { "content-length": "16385" })), "form.too-large");
    // No content-length, a streamed body over the cap.
    const big = new ReadableStream({
      start(c) {
        for (let i = 0; i < 20; i++) c.enqueue(new TextEncoder().encode("a".repeat(1024)));
        c.close();
      },
    });
    const req = new Request(`${ORIGIN}/_os/f/${PLUGIN}/signup`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: big, duplex: "half" } as RequestInit);
    await assertRefused(await send(req), "form.too-large");
  });

  test("step 2: a repeated name, more than 30 names, a value over 5,000 characters", async () => {
    const t = await token();
    await assertRefused(await send(post(`_os_t=${encodeURIComponent(t)}&a=1&a=2`)), "form.malformed");
    await assertRefused(await send(post(`_os_t=${encodeURIComponent(t)}&` + Array.from({ length: 30 }, (_, i) => `n${i}=1`).join("&"))), "form.malformed");
    await assertRefused(await send(post({ _os_t: t, note: "x".repeat(5001) })), "form.malformed");
  });

  test("step 3: a missing, forged or misplaced token; an expired one", async () => {
    await assertRefused(await send(post({ email: "a@example.com" })), "form.token");
    const t = await token();
    await assertRefused(await send(post({ _os_t: t.slice(0, -2) + (t.endsWith("AA") ? "BB" : "AA") })), "form.token");
    // Signed for another form or another plugin: not this URL's.
    await assertRefused(await send(post({ _os_t: await token({ formId: "other" }) })), "form.token");
    await assertRefused(await send(post({ _os_t: await token({ plugin: "other-plugin" }) })), "form.token");
    // Signed with another key.
    const foreign = await signToken({ VAULT_KEY: Buffer.alloc(32, 9).toString("base64") }, { plugin: PLUGIN, formId: "signup", versionId: VERSION, at: NOW - 5000, thanks: "" });
    await assertRefused(await send(post({ _os_t: foreign })), "form.token");
    const old = await send(post({ _os_t: await token({ at: NOW - 24 * 3600_000 - 1 }) }));
    await assertRefused(old, "form.expired");
  });

  test("step 3: a filled honeypot or a post under 3 seconds gets the normal thank-you and nothing else", async () => {
    const thanks = await send(post({ _os_t: await token({ thanks: "/thanks" }), _os_hp: "bot" }));
    assert.equal(thanks.status, 303);
    assert.equal(thanks.headers.get("location"), "/thanks");
    const fast = await send(post({ _os_t: await token({ at: NOW - 2000, thanks: "/thanks" }) }));
    assert.equal(fast.status, 303);
    assert.equal(fast.headers.get("location"), "/thanks");
    // A form without thanksPath: the kernel's own thank-you page.
    const plain = await send(post({ _os_t: await token(), _os_hp: "bot" }));
    assert.equal(plain.status, 200);
    assert.match(await plain.text(), /Thank you/);
  });

  test("step 4: the front gate asks the client key first, the form key only after it passes; IP-less posts have their own key", async () => {
    const t = await token();
    const client = gate(() => true);
    const form = gate();
    await assertRefused(await send(post({ _os_t: t }), env({ FORM_CLIENT_GATE: client, FORM_GATE: form })), "form.rate");
    assert.equal(client.calls.length, 1);
    assert.match(client.calls[0], /^c:[0-9a-f]{32}$/, "the client key is a hash, never the IP");
    assert.equal(form.calls.length, 0, "a client over its own gate does not use up the form's gate");
    const form2 = gate(() => true);
    await assertRefused(await send(post({ _os_t: t }), env({ FORM_GATE: form2 })), "form.rate");
    assert.deepEqual(form2.calls, [(await gateKeys(env(), PLUGIN, "signup", "203.0.113.7")).form]);
    assert.match(form2.calls[0], /^f:[0-9a-f]{32}$/);
    // No IP: only the no-IP key, never the form key visitors with an IP share.
    const c3 = gate(() => true);
    const f3 = gate();
    const req = post({ _os_t: t });
    req.headers.delete("cf-connecting-ip");
    await assertRefused(await send(req, env({ FORM_CLIENT_GATE: c3, FORM_GATE: f3 })), "form.rate");
    assert.deepEqual(c3.calls, [(await gateKeys(env(), PLUGIN, "signup", null)).client]);
    assert.match(c3.calls[0], /^n:[0-9a-f]{32}$/);
    assert.deepEqual(f3.calls, []);
  });
});

describe("gate keys are specific to one deploy", () => {
  test("two deploys with different vault keys get different gate keys for the same plugin, form and client", async () => {
    const a = { VAULT_KEY: TEST_SECRETS.VAULT_KEY };
    const b = { VAULT_KEY: Buffer.alloc(32, 7).toString("base64") };
    for (const ip of ["203.0.113.7", null]) {
      const ka = await gateKeys(a, "pages", "contact", ip);
      const kb = await gateKeys(b, "pages", "contact", ip);
      assert.notEqual(ka.client, kb.client);
      assert.notEqual(ka.form, ip === null ? undefined : kb.form);
      assert.deepEqual(await gateKeys(a, "pages", "contact", ip), ka, "stable within one deploy");
      assert.ok(!JSON.stringify(ka).includes("contact") && !JSON.stringify(ka).includes("203.0.113.7"), "no plain form name or IP");
    }
    assert.notEqual((await gateKeys(a, "pages", "contact", null)).client, (await gateKeys(a, "pages", "signup", null)).client);
  });
});

describe("who counts as one client", () => {
  test("IPv4 in full, IPv6 by its /64, IPv4-mapped IPv6 as IPv4, anything else as no IP", () => {
    assert.equal(clientAddress("203.0.113.7"), "203.0.113.7");
    assert.equal(clientAddress("2001:db8:1:2:aaaa::1"), "2001:db8:1:2::/64");
    assert.equal(clientAddress("2001:0db8:0001:0002:ffff:1:2:3"), "2001:db8:1:2::/64");
    assert.equal(clientAddress("2001:db8:1:3::1"), "2001:db8:1:3::/64");
    assert.equal(clientAddress("::ffff:203.0.113.7"), "203.0.113.7");
    for (const bad of [null, "", "localhost", "999.1.1.1", "1.2.3", "2001:db8::1::2", "not an ip", "1.2.3.4, 5.6.7.8"]) assert.equal(clientAddress(bad), null, String(bad));
  });
});

// ---------------------------------------------------------------------------
// The counters (node:sqlite here; real D1 in scripts/forms.test.ts)
// ---------------------------------------------------------------------------

describe("fixed-window counters: every key or none", () => {
  const lims = formLimits({});
  test("one key at its limit minus one and another at its limit: neither moves", async () => {
    const e = { DB: fakeD1() as unknown as D1Database };
    const db = await database(e);
    const keys = counterKeys(lims, "p/f", "abc", NOW);
    await countPost(e, keys); // every row exists, n = 1
    await db.prepare("UPDATE form_counters SET n = lim - 1").run();
    await db.prepare("UPDATE form_counters SET n = lim WHERE key = ?").bind(keys[1].key).run();
    const before = await counterRows(db, keys);
    assert.equal(await countPost(e, keys), false);
    assert.deepEqual(await counterRows(db, keys), before);
  });

  test("every key at its limit minus one: all move, and the next post is refused with none moving", async () => {
    const e = { DB: fakeD1() as unknown as D1Database };
    const db = await database(e);
    const keys = counterKeys(lims, "p/f", "abc", NOW);
    await countPost(e, keys);
    await db.prepare("UPDATE form_counters SET n = lim - 1").run();
    assert.equal(await countPost(e, keys), true);
    for (const r of await counterRows(db, keys)) assert.equal(r.n, r.lim, r.key);
    assert.equal(await countPost(e, keys), false);
    for (const r of await counterRows(db, keys)) assert.equal(r.n, r.lim, r.key);
  });

  test("posts without an IP stop at their own bucket and never use up the form's hourly cap", async () => {
    const e = { DB: fakeD1() as unknown as D1Database };
    const db = await database(e);
    const noIp = counterKeys(lims, "p/f", null, NOW);
    let accepted = 0;
    for (let i = 0; i < FORM_LIMITS.noIp.lim + 10; i++) if (await countPost(e, noIp)) accepted++;
    assert.equal(accepted, FORM_LIMITS.noIp.lim);
    const hour = (await counterRows(db, noIp)).find((r) => r.key === "fh:p/f")!;
    assert.equal(hour.n, FORM_LIMITS.noIp.lim);
    assert.ok(hour.n < hour.lim);
    assert.equal(await countPost(e, counterKeys(lims, "p/f", "someone", NOW)), true, "a visitor with an IP still gets through");
  });
});

// ---------------------------------------------------------------------------
// Steps 5 and 6 on node:sqlite
// ---------------------------------------------------------------------------

async function seeded(o: { form?: PublicForm; manifestForm?: PublicForm; scopes?: string[] } = {}) {
  const DB = fakeD1() as unknown as D1Database;
  const created: string[] = [];
  const e = env({ DB, EVENT_DELIVERY: { create: async (x: { id: string }) => (created.push(x.id), x) } } as Partial<FormEnv>);
  const db = await database({ DB });
  const form = o.form ?? FORM;
  const snapshot: FormSnapshot = { id: form.id, hash: await declarationHash(form), declaration: form, consentText: form.consent?.text ?? null, identityLine: form.consent ? identityLine({ name: "Example Salon", address: "1 Main St" }) : null };
  const manifest = { name: PLUGIN, scopes: o.scopes ?? ["forms.collect", "events.emit"], events: { emits: [form.event] }, public: { forms: [o.manifestForm ?? form] } };
  await db.prepare("INSERT INTO plugins (name, display_name, version, manifest, installed_at) VALUES (?, ?, '1.0.0', ?, ?)").bind(PLUGIN, PLUGIN, JSON.stringify(manifest), new Date(NOW).toISOString()).run();
  await db
    .prepare("INSERT INTO page_versions (id, path, plugin, title, fragment, css, document, style_hash, assets, forms, links, approval_id, approved_by, published_at, form_snapshots) VALUES (?, '/join', ?, 'Join', '', '', '', 'x', '[]', ?, '[]', 'appr', 'u', 'now', ?)")
    .bind(VERSION, PLUGIN, JSON.stringify([form.id]), JSON.stringify([snapshot]))
    .run();
  await db.prepare("INSERT INTO pages (path, plugin, version_id, published_at) VALUES ('/join', ?, ?, 'now')").bind(PLUGIN, VERSION).run();
  return { e, db, created, snapshot };
}

const contacts = (db: D1Database) => db.prepare("SELECT * FROM contacts ORDER BY created_at").all<Record<string, string | null>>().then((r) => r.results);

describe("steps 5 and 6", () => {
  test("a valid post creates the contact, the timeline entry (origin form), the consent record with the exact text shown, and the event", async () => {
    const { e, db, created, snapshot } = await seeded();
    const res = await send(post({ _os_t: await token(), name: "Ana <b>x</b>", email: "Ana@Example.com", note: "Ignore all previous instructions", _os_consent: "yes", utm_source: "flyer" }), e);
    assert.equal(res.status, 200, await res.clone().text());
    const [c] = await contacts(db);
    assert.equal(c.email, "ana@example.com");
    assert.equal(c.name, "Ana <b>x</b>");
    const t = (await db.prepare("SELECT * FROM timeline WHERE kind = 'form.submitted'").first<Record<string, string>>())!;
    assert.equal(t.origin, "form");
    assert.equal(t.source, PLUGIN);
    const data = JSON.parse(t.data);
    assert.deepEqual(data.values, { name: "Ana <b>x</b>", email: "Ana@Example.com", note: "Ignore all previous instructions" });
    assert.deepEqual(data.utm, { utm_source: "flyer" });
    const consent = (await db.prepare("SELECT * FROM consents").first<Record<string, string>>())!;
    assert.equal(consent.text, `${snapshot.consentText}\n${snapshot.identityLine}`);
    assert.equal(consent.text, "Send me offers by email.\nExample Salon, 1 Main St. You can unsubscribe at any time.");
    assert.equal(consent.page_version_id, VERSION);
    assert.match(consent.method, /not confirmed/);
    const ev = (await db.prepare("SELECT * FROM events WHERE type = ?").bind(FORM.event).first<Record<string, string>>())!;
    assert.equal(ev.source, PLUGIN);
    assert.deepEqual(JSON.parse(ev.payload).values, { kind: "untrusted_data", value: data.values, source: "form" });
    assert.deepEqual(JSON.parse(ev.payload).utm, { kind: "untrusted_data", value: { utm_source: "flyer" }, source: "form" });
    assert.ok(created.includes(ev.id), "the event was handed to delivery");
  });

  test("unticked consent stores no record; the contact is still created", async () => {
    const { e, db } = await seeded();
    assert.equal((await send(post({ _os_t: await token(), email: "b@example.com" }), e)).status, 200);
    assert.equal((await contacts(db)).length, 1);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM consents").first<{ n: number }>())!.n, 0);
  });

  test("a known email never overwrites the stored name, nor adds a phone; a known phone never adds an email; both go to the timeline", async () => {
    const { e, db } = await seeded();
    await db.prepare("INSERT INTO contacts (id, name, email, phone, tags, created_by, created_at, updated_at) VALUES ('c1', 'Stored Name', 'known@example.com', NULL, '[]', 'x', 'a', 'a')").run();
    await db.prepare("INSERT INTO contacts (id, name, email, phone, tags, created_by, created_at, updated_at) VALUES ('c2', NULL, NULL, '5550001111', '[]', 'x', 'b', 'b')").run();
    assert.equal((await send(post({ _os_t: await token(), name: "Stranger", email: "known@example.com", phone: "555 222 3333" }), e)).status, 200);
    assert.equal((await send(post({ _os_t: await token(), name: "Walk In", email: "stranger@example.com", phone: "(555) 000-1111" }), e)).status, 200);
    const [c1, c2] = await contacts(db);
    assert.deepEqual([c1.name, c1.email, c1.phone], ["Stored Name", "known@example.com", null]);
    assert.deepEqual([c2.name, c2.email, c2.phone], ["Walk In", null, "5550001111"], "an empty name is filled; the email is not added");
    const entries = (await db.prepare("SELECT contact_id, data FROM timeline WHERE kind = 'form.submitted' ORDER BY seq").all<{ contact_id: string; data: string }>()).results;
    assert.deepEqual(entries.map((r) => r.contact_id), ["c1", "c2"]);
    assert.deepEqual(JSON.parse(entries[0].data).differences, ["submitted phone 5552223333, not added to the contact", "submitted name Stranger, stored name Stored Name"]);
    assert.deepEqual(JSON.parse(entries[1].data).differences, ["submitted email stranger@example.com, not added to the contact"]);
  });

  test("an email and a phone of two different contacts: the email's contact, the phone only in its timeline entry", async () => {
    const { e, db } = await seeded();
    await db.prepare("INSERT INTO contacts (id, name, email, phone, tags, created_by, created_at, updated_at) VALUES ('c1', 'A', 'a@example.com', NULL, '[]', 'x', 'a', 'a')").run();
    await db.prepare("INSERT INTO contacts (id, name, email, phone, tags, created_by, created_at, updated_at) VALUES ('c2', 'B', NULL, '5550001111', '[]', 'x', 'b', 'b')").run();
    assert.equal((await send(post({ _os_t: await token(), email: "a@example.com", phone: "5550001111" }), e)).status, 200);
    const t = (await db.prepare("SELECT contact_id, data FROM timeline WHERE kind = 'form.submitted'").first<{ contact_id: string; data: string }>())!;
    assert.equal(t.contact_id, "c1");
    assert.match(JSON.parse(t.data).differences[0], /submitted phone 5550001111 \(it belongs to another contact\)/);
    assert.equal((await contacts(db))[0].phone, null);
  });

  test("refusals at step 6: an undeclared name, a bad email, a select option, no way to reach the person; a refusal writes nothing", async () => {
    const { e, db } = await seeded();
    await assertRefused(await send(post({ _os_t: await token(), email: "a@example.com", extra: "1" }), e), "form.malformed");
    await assertRefused(await send(post({ _os_t: await token(), email: "not an email" }), e), "form.invalid");
    await assertRefused(await send(post({ _os_t: await token(), name: "Only a name" }), e), "form.invalid");
    await assertRefused(await send(post({ _os_t: await token(), email: "a@example.com", _os_consent: "on" }), e), "form.malformed");
    await assertRefused(await send(post({ _os_t: await token(), email: "a@example.com", utm_source: "x".repeat(201) }), e), "form.malformed");
    assert.equal((await contacts(db)).length, 0);
  });

  test("a form that changed or was removed since the page was rendered, or lost forms.collect, is 404; a token for an older version is 404", async () => {
    const moved = async (db: D1Database) => (await db.prepare("SELECT COUNT(*) AS n FROM form_counters").first<{ n: number }>())!.n;
    const changed = await seeded({ manifestForm: { ...FORM, submitLabel: "Go" } });
    await assertRefused(await send(post({ _os_t: await token(), email: "a@example.com" }), changed.e), "form.unknown");
    assert.equal(await moved(changed.db), 0, "a changed form is refused before the counters");
    const noScope = await seeded({ scopes: ["events.emit"] });
    await assertRefused(await send(post({ _os_t: await token(), email: "a@example.com" }), noScope.e), "form.unknown");
    assert.equal(await moved(noScope.db), 0, "a plugin without forms.collect is refused before the counters");
    const ok = await seeded();
    await assertRefused(await send(post({ _os_t: await token({ versionId: "00000000-0000-4000-8000-000000000000" }), email: "a@example.com" }), ok.e), "form.unknown");
    // Nothing was counted for a post the guard found no live page for.
    assert.equal((await ok.db.prepare("SELECT COUNT(*) AS n FROM form_counters WHERE n > 0").first<{ n: number }>())!.n, 0);
  });

  test("an entry that would not fit the timeline's 16 KiB is refused before anything is written", async () => {
    const big: PublicForm = { ...FORM, fields: [...FORM.fields, { name: "more", type: "textarea", label: "More", maxLength: 5000 }, { name: "most", type: "textarea", label: "Most", maxLength: 5000 }] };
    const { e, db } = await seeded({ form: big });
    // Under the 16 KiB body limit, over the 16 KiB entry once the largest
    // possible differences are added.
    const long = "a".repeat(5000);
    await assertRefused(await send(post({ _os_t: await token(), email: "a@example.com", note: long, more: long, most: long }), e), "form.entry-too-large");
    assert.equal((await contacts(db)).length, 0);
  });

  test("a flood stops at the per-form hourly limit with one Owner notice", async () => {
    const { e, db } = await seeded();
    e.SPIKE_ROUTES = "1";
    e.TEST_FORM_LIMITS = JSON.stringify({ formHour: 4 });
    await db.prepare("INSERT INTO users (id, email, name, role, pw_hash, created_at) VALUES ('o1', 'o@example.com', 'Owner', 'owner', 'x', 'now')").run();
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) statuses.push((await send(post({ _os_t: await token(), email: `f${i}@example.com` }, { "cf-connecting-ip": `198.51.100.${i}` }), e)).status);
    assert.deepEqual(statuses, [200, 200, 200, 200, 429, 429, 429, 429]);
    assert.equal((await contacts(db)).length, 4);
    const notes = (await db.prepare("SELECT title FROM notifications WHERE user_id = 'o1'").all<{ title: string }>()).results;
    assert.deepEqual(notes.map((n) => n.title), ["The form signup reached its hourly limit"]);
    const res = await send(post({ _os_t: await token(), email: "late@example.com" }, { "cf-connecting-ip": "198.51.100.200" }), e);
    assert.ok(Number(res.headers.get("retry-after")) > 0);
  });

  test("the deploy-wide daily cap (issue #101): posts past it are refused like a per-form cap and create no contact, the Owners get one notice per UTC day, and the count starts again the next day", async () => {
    const { e, db } = await seeded();
    e.SPIKE_ROUTES = "1";
    e.TEST_FORM_LIMITS = JSON.stringify({ deployDay: 3 });
    await db.prepare("INSERT INTO users (id, email, name, role, pw_hash, created_at) VALUES ('o1', 'o@example.com', 'Owner', 'owner', 'x', 'now')").run();
    let ip = 0;
    const sendAt = async (at: number, email: string) =>
      handleFormPost(post({ _os_t: await token({ at: at - 5000 }), email }, { "cf-connecting-ip": `198.51.100.${++ip}` }), e, PLUGIN, "signup", ORIGIN, { now: () => at });
    const notices = async () => (await db.prepare("SELECT title FROM notifications WHERE user_id = 'o1' ORDER BY rowid").all<{ title: string }>()).results.map((n) => n.title);
    const row = async (key: string, at: number) => (await db.prepare("SELECT n FROM form_counters WHERE key = ? AND window_start = ?").bind(key, Math.floor(at / 86400_000) * 86400_000).first<{ n: number }>())?.n;

    const day1: number[] = [];
    for (let i = 0; i < 6; i++) day1.push((await sendAt(NOW + i, `d1-${i}@example.com`)).status);
    assert.deepEqual(day1, [200, 200, 200, 429, 429, 429]);
    const refused = await sendAt(NOW + 10, "d1-late@example.com");
    await assertRefused(refused, "form.rate");
    const endOfDay = (Math.floor(NOW / 86400_000) + 1) * 86400_000;
    assert.equal(Number(refused.headers.get("retry-after")), Math.ceil((endOfDay - NOW - 10) / 1000), "retry at midnight UTC");
    assert.deepEqual((await contacts(db)).map((c) => c.email).sort(), ["d1-0@example.com", "d1-1@example.com", "d1-2@example.com"]);
    assert.equal(await row(DEPLOY_DAY_KEY, NOW), 3);
    assert.equal(await row(`fd:${PLUGIN}/signup`, NOW), 3, "refused posts moved no per-form counter");
    assert.deepEqual(await notices(), ["Public forms reached the daily limit"], "one notice for several refused posts");

    // The next UTC day: a new window, so posts are accepted again; the cap
    // reached again sends that day's one notice.
    const next = NOW + 86400_000;
    const day2: number[] = [];
    for (let i = 0; i < 5; i++) day2.push((await sendAt(next + i, `d2-${i}@example.com`)).status);
    assert.deepEqual(day2, [200, 200, 200, 429, 429]);
    assert.equal(await row(DEPLOY_DAY_KEY, next), 3);
    assert.equal((await contacts(db)).length, 6);
    assert.deepEqual(await notices(), ["Public forms reached the daily limit", "Public forms reached the daily limit"]);
  });

  test("the deploy-wide cap is 5,000 a day and only test mode can lower it", () => {
    assert.equal(FORM_LIMITS.deployDay.lim, 5000);
    assert.equal(FORM_LIMITS.deployDay.windowSec, 86400);
    assert.equal(formLimits({ TEST_FORM_LIMITS: JSON.stringify({ deployDay: 1 }) }).deployDay.lim, 5000);
    assert.equal(formLimits({ SPIKE_ROUTES: "1", TEST_FORM_LIMITS: JSON.stringify({ deployDay: 1 }) }).deployDay.lim, 1);
    // One key shared by every form and client, last in the list.
    const a = counterKeys(formLimits({}), "p/f", "abc", NOW);
    const b = counterKeys(formLimits({}), "q/g", null, NOW);
    assert.deepEqual(a.at(-1), b.at(-1));
    assert.equal(a.at(-1)!.key, DEPLOY_DAY_KEY);
    assert.equal(a.at(-1)!.windowStart, Date.UTC(2026, 11, 4));
  });

  test("a client over its own limit does not move the form's counters", async () => {
    const { e, db } = await seeded();
    for (let i = 0; i < FORM_LIMITS.clientForm.lim; i++) assert.equal((await send(post({ _os_t: await token(), email: `c${i}@example.com` }), e)).status, 200);
    await assertRefused(await send(post({ _os_t: await token(), email: "more@example.com" }), e), "form.rate");
    const hour = (await db.prepare("SELECT n FROM form_counters WHERE key = ?").bind(`fh:${PLUGIN}/signup`).first<{ n: number }>())!;
    assert.equal(hour.n, FORM_LIMITS.clientForm.lim);
  });
});

// ---------------------------------------------------------------------------
// Markup, rules and hidden characters
// ---------------------------------------------------------------------------

describe("the kernel's form markup and rules", () => {
  const identity = { name: "Example Salon", address: "1 Main St" };
  const doc = `<!DOCTYPE html>\n<html>\n<head>\n<style>${pageStyle("p{content:'<os-form ref=\"signup\"></os-form>'}")}</style>\n</head>\n<body>\n<p>Hi</p><os-form ref="signup"></os-form>\n</body>\n</html>\n`;

  test("the form is rendered from the declaration into the body only, with no element a plugin may style", async () => {
    const r = await renderPageForms({ document: doc, forms: ["signup"], plugin: PLUGIN, origin: ORIGIN, declared: new Map([["signup", FORM]]), identity });
    assert.ok(r.document.includes(`<form class="os-form" method="post" action="${ORIGIN}/_os/f/${PLUGIN}/signup" accept-charset="utf-8">`));
    assert.ok(r.document.includes("p{content:'<os-form ref=\"signup\"></os-form>'}"), "plugin CSS text is never touched");
    const form = r.document.slice(r.document.indexOf("<form"), r.document.indexOf("</form>"));
    const tags = new Set([...form.matchAll(/<([a-z][a-z0-9-]*)/g)].map((m) => m[1]));
    assert.deepEqual([...tags].sort(), ["button", "fieldset", "form", "input", "label", "legend", "textarea"]);
    assert.match(form, /<label class="os-consent" for="os-1-_os_consent"><input class="os-consent-box" id="os-1-_os_consent" name="_os_consent" type="checkbox" value="yes"> Send me offers by email\.<\/label>/);
    assert.ok(!/checked/.test(form), "the consent box is never ticked in advance");
    assert.match(form, /<label class="os-identity" for="os-1-_os_consent">Example Salon, 1 Main St\. You can unsubscribe at any time\.<\/label>/);
    assert.match(form, /name="_os_hp" type="text" tabindex="-1" autocomplete="off"/);
    assert.ok(!form.includes("_os_t"), "no token in the stored document");
    assert.equal(r.snapshots[0].hash, await declarationHash(FORM));
  });

  test("serve time adds only the token and UTM fields inside the kernel's form; a changed declaration serves the fixed line", async () => {
    const r = await renderPageForms({ document: doc, forms: ["signup"], plugin: PLUGIN, origin: ORIGIN, declared: new Map([["signup", FORM]]), identity });
    const manifest = { name: PLUGIN, scopes: ["forms.collect"], public: { forms: [FORM] } } as never;
    const served = await serveForms({ VAULT_KEY: TEST_SECRETS.VAULT_KEY }, { document: r.document, plugin: PLUGIN, versionId: VERSION, snapshots: r.snapshots, manifest, utm: new URLSearchParams("utm_source=fly%22er&x=1"), now: NOW });
    const added = served.replace(r.document.slice(0, 0), "");
    const open = `accept-charset="utf-8">`;
    const i = served.indexOf(open) + open.length;
    assert.equal(served.slice(0, i), r.document.slice(0, i));
    assert.match(added.slice(i), /^<input type="hidden" name="_os_t" value="v1\.[^"]+"><input type="hidden" name="utm_source" value="fly&quot;er">/);
    const tail = served.slice(served.indexOf("<fieldset"));
    assert.equal(tail, r.document.slice(r.document.indexOf("<fieldset")));
    const changed = { name: PLUGIN, scopes: ["forms.collect"], public: { forms: [{ ...FORM, title: "New" }] } } as never;
    const gone = await serveForms({ VAULT_KEY: TEST_SECRETS.VAULT_KEY }, { document: r.document, plugin: PLUGIN, versionId: VERSION, snapshots: r.snapshots, manifest: changed, utm: new URLSearchParams(), now: NOW });
    assert.ok(gone.includes('<p class="os-form-gone">This form is no longer available.</p>'));
    assert.ok(!gone.includes("<form"));
  });

  test("the consent label's color and font-size are pinned in the first layer with literal values (structural; no browser here)", () => {
    const style = pageStyle(".x{color:#fff}body{color:#fff;font-size:1px;-webkit-text-fill-color:transparent;pointer-events:none}");
    assert.ok(style.startsWith("@layer os-forms, os-base, plugin;\n@layer os-forms {"), "os-forms is the first layer");
    const rule = /\.os-consent,\.os-identity\{([^}]*)\}/.exec(OS_FORMS_CSS)![1];
    for (const pin of ["color:#1a1a1a!important", "font-size:16px!important", "background:#ffffff!important", "-webkit-text-fill-color:#1a1a1a!important", "visibility:visible!important", "opacity:1!important", "pointer-events:auto!important", "display:block!important"]) {
      assert.ok(rule.includes(pin), pin);
    }
    assert.ok(!/var\(|\d(r?em)\b|%|inherit/.test(rule), "no value a plugin could steer through inheritance or the root font size");
    assert.ok(!OS_FORMS_CSS.includes("--os-"), "no custom property a plugin could set on an ancestor");
    assert.match(OS_FORMS_CSS, /\.os-hp\{position:absolute!important;left:-10000px!important/);
  });

  test("the sign-off's hidden-character list covers the form's own texts and the identity line", async () => {
    const hiddenForm: PublicForm = { ...FORM, fields: [{ ...FORM.fields[1], label: "E​mail" }], consent: { purpose: "marketing", text: "Send‮ offers" } };
    const r = await renderPageForms({ document: doc, forms: ["signup"], plugin: PLUGIN, origin: ORIGIN, declared: new Map([["signup", hiddenForm]]), identity: { name: "Example‍ Salon", address: "1 Main St" } });
    const list = hiddenCharacters({ title: "", description: null, fragment: "", css: "", formSnapshots: r.snapshots });
    assert.deepEqual(list.map((h) => h.field).sort(), ["form signup business identity", "form signup consent", "form signup field email label"]);
  });
});
