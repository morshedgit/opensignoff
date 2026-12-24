// The catalog plugin site-hooks (docs/catalog.md, issue #344): the bundle
// validates, previews in the sandbox and installs from the catalog; a keyed
// call saves the contact, records consent only when ticked, keeps the rest on
// the timeline, emits its event and answers a receipt; a call without a key
// answers only ok or an error; an off hook refuses; the receipt status works;
// the screens open on plain words with every technical detail folded. Every
// call goes through the kernel's public router (/test/public-loopback), as
// a website's would. Sample data is made up.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { uiComponents, validateBundle } from "../../../contract/v0/validate.ts";
import { catalogTestKernel, type CatalogTestKernel } from "../../../scripts/catalog-kit.ts";
import { bundle } from "../../../scripts/kit.ts";

const SITE = "https://www.example.com";
const KIND = "site-hooks.hook";
const LISTENER = "hook-listener";
let t: CatalogTestKernel;
let key: string;
const ids: Record<string, string> = {};
let ip = 0;

type Pub = { status: number; text: string; json: any };
async function call(path: string, o: { method?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<Pub> {
  const headers = { "cf-connecting-ip": `198.51.100.${++ip % 250}`, ...(o.body !== undefined ? { "content-type": "application/json" } : {}), ...o.headers };
  const r = (await t.k.post("/test/public-loopback", { path: `/_os/h/site-hooks${path}`, method: o.method ?? (o.body !== undefined ? "POST" : "GET"), headers, body: o.body !== undefined ? JSON.stringify(o.body) : undefined })).body;
  const text = Buffer.from(r.body, "base64").toString("utf8");
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, text, json };
}
const keyed = (path: string, body?: unknown, method?: string) => call(path, { body, method, headers: { authorization: `Bearer ${key}` } });
// Issue #368: a browser's call carries a token the core made for the hook's
// address, back-dated a minute (past the 3-second minimum, and any lag of the
// kernel's clock under load) rather than waited for.
const tokenFor = async (path: string): Promise<string> => (await t.k.post("/test/inbound/token", { plugin: "site-hooks", path: path.split("?")[0], at: Date.now() - 60_000 })).body.token;
const browser = async (path: string, body: unknown, origin = SITE) => call(path, { body: { ...(body as object), _os_t: await tokenFor(path), _os_hp: "" }, headers: { origin } });

async function saveHook(name: string, data: Record<string, unknown>): Promise<string> {
  const r = await t.A.post(`/store/${KIND}`, { name, data }, t.owner);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.thing.id;
}
const contactByEmail = async (email: string) => {
  const r = await t.A.get(`/contacts?text=${encodeURIComponent(email)}`, t.owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return (r.body.contacts as { id: string; email: string }[]).filter((c) => c.email === email);
};
const consentOf = async (id: string) => (await t.A.get(`/contacts/${id}/consent`, t.owner)).body.consent.marketing.email;
// What the listener heard, each as { type, payload } with the payload unwrapped.
const heard = async (): Promise<{ type: string; payload: any }[]> =>
  ((await t.A.post(`/plugins/${LISTENER}/actions/seen`, { input: {} }, t.owner)).body.result.rows as string[]).map((r) => {
    const e = JSON.parse(r);
    const p = e.payload && e.payload.kind === "untrusted_data" ? e.payload.value : e.payload;
    return { type: e.type, payload: p };
  });
const panelOf = (html: string, title: string) => html.slice(html.indexOf(`>${title}</h3>`)).split("<h3")[0];
const runs = async () => (await t.log()).filter((l) => l.kind === "inbound.call").length;

// Another plugin that listens for site-hooks.received and crm.contact.tagged,
// as an automation would.
const LISTENER_WORKER = `
export default {
  actions: {
    async seen(_input: any, ctx: any) {
      return { rows: ctx.sql.exec("SELECT payload FROM seen ORDER BY id").toArray().map((r: any) => r.payload) };
    },
  },
  events: {
    async "site-hooks.received"(event: any, ctx: any) {
      ctx.sql.exec("INSERT INTO seen (payload) VALUES (?)", JSON.stringify({ type: event.type, payload: event.payload }));
    },
    async "crm.contact.tagged"(event: any, ctx: any) {
      ctx.sql.exec("INSERT INTO seen (payload) VALUES (?)", JSON.stringify({ type: event.type, payload: event.payload }));
    },
    async "crm.contact.field_changed"(event: any, ctx: any) {
      ctx.sql.exec("INSERT INTO seen (payload) VALUES (?)", JSON.stringify({ type: event.type, payload: event.payload }));
    },
  },
};
`;

before(async () => {
  t = await catalogTestKernel("site-hooks", { vars: { PUBLIC_ORIGIN: "https://example.com" } });
  await t.installFromCatalog();
  await t.install(bundle({ name: LISTENER, scopes: ["crm.contacts.read", "events.subscribe"], events: { subscribes: ["site-hooks.received", "crm.contact.tagged", "crm.contact.field_changed"] }, uses: [{ plugin: "site-hooks", events: ["site-hooks.received"] }], actions: ["seen"], worker: LISTENER_WORKER, migrations: ["CREATE TABLE seen (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);"] }));
  const k = await t.A.post("/plugins/site-hooks/inbound/keys", { label: "Website" }, t.owner);
  assert.equal(k.status, 201, JSON.stringify(k.body));
  key = k.body.secret;
  const on = await t.A.post("/plugins/site-hooks/inbound/public", { enabled: true, origins: [SITE] }, t.owner);
  assert.equal(on.status, 200, JSON.stringify(on.body));
  ids.download = await saveHook("Download request", {
    purpose: "The guide download form.",
    status: "Live",
    slug: "download-request",
    access: "With a key, from your site's server",
    emailField: "your_email",
    consentField: "newsletter",
    phoneField: "tel",
    consentText: "Send me the monthly newsletter. I can unsubscribe at any time.",
    tags: "Download, guides",
    trigger: "Download request",
  });
  ids.signup = await saveHook("Tool sign-up", { status: "Live", slug: "tool-signup", access: "Without a key, from the browser", origins: SITE, consentText: "Email me product news." });
  ids.off = await saveHook("Old contact form", { status: "Off", slug: "old-contact" });
});

after(async () => {
  await t?.stop();
});

describe("site-hooks: the bundle", () => {
  test("validates against the contract", () => {
    const r = validateBundle(t.bundle);
    assert.deepEqual(r.errors, []);
  });

  test("previews in the sandbox, with nothing real touched", async () => {
    const p = await t.preview();
    assert.equal(p.plugin, "site-hooks");
    // Issue #467: nothing to configure, so no pages; what the kinds show is
    // in the components list, shown only under the kinds' menu entries.
    assert.deepEqual(p.ui, []);
    assert.deepEqual(p.components?.map((x) => x.id), ["stat-week", "hook-view", "hook-empty"]);
  });

  test("installed from the catalog, it follows the catalog", async () => {
    const e = (await t.A.get("/catalog", t.owner)).body.plugins.find((x: { name: string }) => x.name === "site-hooks");
    assert.equal(e.state, "catalog");
  });

  test("every technical group is folded, holds no required field, and there is one Home card", () => {
    const m = JSON.parse(t.bundle["manifest.json"]);
    const kind = m.store.kinds[0];
    const required = new Set(kind.fields.filter((f: { required?: boolean }) => f.required).map((f: { name: string }) => f.name));
    assert.equal(required.size, 0);
    assert.deepEqual(kind.detail.summary, ["purpose", "status"]);
    for (const g of kind.detail.groups) assert.equal(g.open, false, g.title);
    const ui = JSON.parse(t.bundle["ui.json"]);
    const home = uiComponents(ui).filter((c) => c.home === true);
    assert.equal(home.length, 1);
  });
});

describe("site-hooks: a call with a key", () => {
  let receiptId: string;
  let contactId: string;

  test("saves the contact with its tags, records consent when ticked, keeps the answers and answers a receipt", async () => {
    const r = await keyed("/download-request", { your_email: "reader@example.com", name: "Sam Example", newsletter: "on", guide: "Starter guide", source: "footer" });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.ok, true);
    assert.match(r.json.receiptId, /^rcpt_[0-9a-f]{24}$/);
    assert.equal(r.json.consent, "recorded");
    receiptId = r.json.receiptId;
    contactId = r.json.contactId;
    const [c] = await contactByEmail("reader@example.com");
    assert.equal(c.id, contactId);
    const shown = await t.contact(contactId);
    assert.deepEqual([...shown.contact.tags].sort(), ["download", "guides"]);
    const consent = await consentOf(contactId);
    assert.equal(consent.valid, true, JSON.stringify(consent));
    assert.equal(consent.label, "Download request");
    const entry = shown.history.find((h: { kind: string }) => h.kind === "site-hooks.received");
    assert.ok(entry, JSON.stringify(shown.history));
    const data = JSON.stringify(entry.data);
    assert.match(data, /Starter guide/);
    assert.doesNotMatch(data, /reader@example\.com/, "the mapped fields are not kept as answers");
  });

  test("emits site-hooks.received with the contact, the hook, its trigger name and emailTyped", async () => {
    const got = await t.until("the listener to hear the event", async () => (await heard()).find((e) => e.type === "site-hooks.received" && e.payload.contactId === contactId));
    assert.equal(got.payload.hook, "Download request");
    assert.equal(got.payload.trigger, "Download request");
    assert.equal(got.payload.emailTyped, true);
  });

  test("a new tag from the hook raises crm.contact.tagged for that contact, so a tag automation can start", async () => {
    const got = await t.until("the listener to hear the tag", async () => (await heard()).find((e) => e.type === "crm.contact.tagged" && e.payload.contactId === contactId));
    assert.deepEqual([...got.payload.tags].sort(), ["download", "guides"]);
  });

  test("negative: a phone that belongs to someone else never hands their contact to a new email", async () => {
    const first = await keyed("/download-request", { your_email: "first.person@example.com", name: "First Person", tel: "+12025550181" });
    assert.equal(first.status, 200, first.text);
    const other = await keyed("/download-request", { your_email: "second.person@example.com", name: "Second Person", tel: "+12025550181", newsletter: "on" });
    assert.equal(other.status, 200, other.text);
    assert.notEqual(other.json.contactId, first.json.contactId);
    const a = (await t.contact(first.json.contactId)).contact;
    assert.equal(a.email, "first.person@example.com");
    assert.equal(a.name.text ?? a.name, "First Person");
    assert.equal(a.phone, "+12025550181");
    assert.equal((await consentOf(first.json.contactId)).valid, false, "no consent for an address nobody typed");
    const b = (await t.contact(other.json.contactId)).contact;
    assert.equal(b.email, "second.person@example.com");
    assert.equal(b.phone, null, "the phone stays with its contact");
    assert.equal(other.json.consent, "recorded");
  });

  test("negative: a phone only, with the box ticked, records no consent and emits emailTyped false", async () => {
    const r = await keyed("/download-request", { tel: "+12025550182", newsletter: "on" });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.consent, "not-recorded");
    const got = await t.until("the event", async () => (await heard()).find((e) => e.type === "site-hooks.received" && e.payload.contactId === r.json.contactId));
    assert.equal(got.payload.emailTyped, false);
  });

  test("negative: a phone only, new or matched by phone, adds none of the hook's tags and emits no crm.contact.tagged", async () => {
    const known = await t.saveContact({ name: "Known By Phone", email: "known.by.phone@example.com", phone: "+12025550184" });
    const fresh = await keyed("/download-request", { tel: "+12025550183" });
    const matched = await keyed("/download-request", { tel: "+12025550184" });
    assert.equal(fresh.status, 200, fresh.text);
    assert.equal(matched.json.contactId, known);
    // A later typed email is tagged: once its tag event arrived, the earlier ones would have too.
    const typed = await keyed("/download-request", { your_email: "tag.check@example.com" });
    await t.until("the typed call's tag event", async () => (await heard()).some((e) => e.type === "crm.contact.tagged" && e.payload.contactId === typed.json.contactId));
    for (const id of [fresh.json.contactId, known]) {
      assert.deepEqual((await t.contact(id)).contact.tags, [], id);
      assert.ok(!(await heard()).some((e) => e.type === "crm.contact.tagged" && e.payload.contactId === id), id);
      assert.ok((await heard()).some((e) => e.type === "site-hooks.received" && e.payload.contactId === id && e.payload.emailTyped === false), id);
    }
  });

  test("negative: a phone-only call to a known contact with no name changes nothing and raises no crm.contact.field_changed", async () => {
    const known = await t.saveContact({ email: "no.name@example.com", phone: "+12025550186" });
    const before = (await t.contact(known)).contact;
    const r = await keyed("/download-request", { tel: "+12025550186", name: "Given Name", company: "Example Co" });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.contactId, known);
    // A later typed email is tagged: once its event arrived, an earlier field change would have too.
    const typed = await keyed("/download-request", { your_email: "fills.name@example.com", tel: "+12025550187" });
    await t.until("the typed call's tag event", async () => (await heard()).some((e) => e.type === "crm.contact.tagged" && e.payload.contactId === typed.json.contactId));
    const after = (await t.contact(known)).contact;
    assert.equal(after.name, before.name);
    assert.deepEqual(after.tags, before.tags);
    assert.equal(after.updatedAt, before.updatedAt);
    assert.ok(!(await heard()).some((e) => e.type === "crm.contact.field_changed" && e.payload.contactId === known));
  });

  test("negative: an email or phone of the wrong shape is refused before any lookup", async () => {
    assert.deepEqual((await keyed("/download-request", { your_email: "not-an-address" })).json, { error: "invalid_email" });
    assert.deepEqual((await keyed("/download-request", { tel: "call me" })).json, { error: "invalid_phone" });
    // The same answer for a known and an unknown address with a bad phone.
    const known = await keyed("/download-request", { your_email: "reader@example.com", tel: "12" });
    const unknown = await keyed("/download-request", { your_email: "nobody.yet@example.com", tel: "12" });
    assert.equal(known.text, unknown.text);
    assert.deepEqual(known.json, { error: "invalid_phone" });
  });

  test("the receipt's status, with the key only", async () => {
    const r = await keyed(`/receipts/${receiptId}`);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual({ ...r.json, at: undefined }, { ok: true, receiptId, status: "done", at: undefined, hook: "Download request", contactId, consent: "recorded", eventSent: true });
    assert.equal((await keyed("/receipts/rcpt_000000000000000000000000")).status, 404);
    const pub = await call(`/receipts/${receiptId}?_os_t=${encodeURIComponent(await tokenFor(`/receipts/${receiptId}`))}`, { headers: { origin: SITE } });
    assert.equal(pub.status, 401, "a browser cannot read a receipt");
  });

  test("negative: a box not ticked records no consent, and an existing person keeps their name", async () => {
    for (const [i, v] of [false, "false", "", "no"].entries()) {
      const email = `unticked${i}@example.com`;
      const r = await keyed("/download-request", { your_email: email, newsletter: v });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.consent, "not-given", String(v));
      assert.equal((await consentOf(r.json.contactId)).valid, false);
    }
    const again = await keyed("/download-request", { your_email: "reader@example.com", name: "Someone Else" });
    assert.equal(again.json.contactId, contactId);
    assert.equal(again.json.consent, "not-given");
    assert.equal((await t.contact(contactId)).contact.name.text ?? (await t.contact(contactId)).contact.name, "Sam Example");
  });

  test("negative: no email or phone, a body that is not an object, an unknown address, a GET on a hook", async () => {
    assert.deepEqual((await keyed("/download-request", { name: "Nobody" })).json, { error: "email_or_phone_required" });
    assert.deepEqual((await keyed("/download-request", ["a"])).json, { error: "invalid_body" });
    const unknown = await keyed("/no-such-hook", { your_email: "x@example.com" });
    assert.equal(unknown.status, 404);
    assert.equal((await keyed("/download-request")).status, 405);
  });
});

describe("site-hooks: a call without a key", () => {
  test("answers only ok, the same for a new and a known person", async () => {
    const first = await browser("/tool-signup", { email: "visitor@example.com", consent: true });
    assert.equal(first.status, 200, first.text);
    assert.deepEqual(first.json, { ok: true });
    const again = await browser("/tool-signup", { email: "visitor@example.com" });
    assert.equal(again.status, 200);
    assert.equal(again.text, first.text);
    const [c] = await contactByEmail("visitor@example.com");
    assert.equal((await consentOf(c.id)).valid, true);
  });

  test("negative: without the core's token, with the honeypot filled, or a token used before, the hook never runs (issue #368)", async () => {
    const calls = await runs();
    const none = await call("/tool-signup", { body: { email: "notoken@example.com" }, headers: { origin: SITE } });
    assert.deepEqual([none.status, none.json], [400, { error: "token.missing" }]);
    const filled = await call("/tool-signup", { body: { email: "notoken@example.com", _os_t: await tokenFor("/tool-signup"), _os_hp: "x" }, headers: { origin: SITE } });
    assert.deepEqual([filled.status, filled.json], [400, { error: "token.honeypot" }]);
    const token = await tokenFor("/tool-signup");
    assert.equal((await call("/tool-signup", { body: { email: "once@example.com", _os_t: token }, headers: { origin: SITE } })).status, 200);
    const replay = await call("/tool-signup", { body: { email: "notoken@example.com", _os_t: token }, headers: { origin: SITE } });
    assert.deepEqual([replay.status, replay.json], [409, { error: "token.used" }]);
    assert.equal((await contactByEmail("notoken@example.com")).length, 0, "nobody was saved");
    assert.equal(await runs(), calls + 1, "only the call with a fresh token reached the hook");
  });

  // Issue #428 (F-03): anyone can make this call with someone else's address,
  // so it never fills a detail of a contact already there; a key call does.
  test("negative: it never fills an empty name or phone of a contact already there; a call with the key does", async () => {
    const known = await t.saveContact({ email: "known.empty@example.com" });
    const before = (await t.contact(known)).contact;
    const r = await browser("/tool-signup", { email: "known.empty@example.com", name: "https://evil.example.com/login", phone: "+12025550191" });
    assert.equal(r.status, 200, r.text);
    const after = (await t.contact(known)).contact;
    assert.equal(after.name, before.name);
    assert.equal(after.phone, before.phone);
    const k = await keyed("/download-request", { your_email: "known.empty@example.com", name: "Kay Example", tel: "+12025550192" });
    assert.equal(k.status, 200, k.text);
    const filled = (await t.contact(known)).contact;
    assert.equal(filled.name?.text ?? filled.name, "Kay Example");
    assert.equal(filled.phone, "+12025550192");
  });

  test("negative: a hook that takes keys only refuses it, and so does a website the hook does not list", async () => {
    const before = (await contactByEmail("blocked@example.com")).length;
    const r = await browser("/download-request", { your_email: "blocked@example.com" });
    assert.equal(r.status, 401);
    assert.deepEqual(r.json, { error: "key_required" });
    await t.A.post("/plugins/site-hooks/inbound/public", { enabled: true, origins: [SITE, "https://shop.example.com"] }, t.owner);
    const other = await browser("/tool-signup", { email: "blocked@example.com" }, "https://shop.example.com");
    assert.equal(other.status, 403);
    assert.deepEqual(other.json, { error: "origin_not_allowed" });
    assert.equal((await contactByEmail("blocked@example.com")).length, before, "nobody was saved");
  });
});

// Issue #361: an in-process call through the Hooks path, without a key.
async function sameSite(path: string, body?: unknown, options: { method?: "GET" | "POST"; idempotencyKey?: string } = {}): Promise<{ status: number; body: any }> {
  const r = await t.k.post("/test/inbound/site-worker", { plugin: "site-hooks", path, body, options });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

describe("site-hooks: an in-process call without a key", () => {
  test("needs no key, gets the receipt as a key call does, and the receipt's status", async () => {
    const r = await sameSite("/download-request", { your_email: "same-site@example.com", name: "Sam Example", newsletter: "on" }, { idempotencyKey: "same-site-1" });
    assert.equal(r.status, 200, JSON.stringify(r));
    assert.equal(r.body.ok, true);
    assert.match(r.body.receiptId, /^rcpt_[0-9a-f]{24}$/);
    assert.equal(r.body.consent, "recorded");
    const [c] = await contactByEmail("same-site@example.com");
    assert.equal(c.id, r.body.contactId);
    assert.equal((await consentOf(c.id)).valid, true);
    const again = await sameSite("/download-request", { your_email: "same-site@example.com", name: "Sam Example", newsletter: "on" }, { idempotencyKey: "same-site-1" });
    assert.deepEqual(again.body, r.body, "a repeat gets the stored answer");
    const s = await sameSite(`/receipts/${r.body.receiptId}`, undefined, { method: "GET" });
    assert.equal(s.status, 200, JSON.stringify(s));
    assert.equal(s.body.receiptId, r.body.receiptId);
    assert.equal(s.body.eventSent, true);
    const line = (await t.log()).find((l) => l.kind === "inbound.call" && (l as { data?: { via?: string } }).data?.via === "site-worker");
    assert.ok(line, "the log marks it via site-worker");
  });

  test("negative: a phone only still records no consent and emits emailTyped false; an off hook still refuses", async () => {
    const r = await sameSite("/download-request", { tel: "+12025550190", newsletter: "on" });
    assert.equal(r.status, 200, JSON.stringify(r));
    assert.equal(r.body.consent, "not-recorded");
    const got = await t.until("the event", async () => (await heard()).find((e) => e.type === "site-hooks.received" && e.payload.contactId === r.body.contactId));
    assert.equal(got.payload.emailTyped, false);
    const off = await sameSite("/old-contact", { your_email: "off@example.com" });
    assert.equal(off.status, 403);
    assert.deepEqual(off.body, { error: "hook_off" });
  });
});

describe("site-hooks: an off hook", () => {
  test("negative: refuses every call and saves nobody", async () => {
    const r = await keyed("/old-contact", { email: "late@example.com" });
    assert.equal(r.status, 403);
    assert.deepEqual(r.json, { error: "hook_off" });
    assert.equal((await contactByEmail("late@example.com")).length, 0);
    assert.ok((await runs()) > 0, "calls are in the plugin log");
  });
});

describe("site-hooks: the screens", () => {
  test("a hook's screen shows its full address on the public host, the example call from there and the Hooks binding snippet (issue #374)", async () => {
    const html = (await t.act("hookView", { id: ids.download })).html as string;
    assert.match(panelOf(html, "Endpoint address"), /<pre class="kit-text">https:\/\/example\.com\/_os\/h\/site-hooks\/download-request<\/pre>/);
    assert.doesNotMatch(panelOf(html, "Endpoint address"), /go\.example\.com|Replace/, "no placeholder when the workspace has a public address");
    assert.match(panelOf(html, "Example call"), /curl -X POST https:\/\/example\.com\/_os\/h\/site-hooks\/download-request/);
    const binding = panelOf(html, "Example call");
    assert.match(binding, /&quot;binding&quot;: &quot;HOOKS&quot;, &quot;service&quot;: &quot;&lt;opensignoff Worker&gt;&quot;, &quot;entrypoint&quot;: &quot;Hooks&quot;/);
    assert.match(binding, /Another name binds another workspace/);
    assert.match(binding, /env\.HOOKS\.call\(&quot;site-hooks&quot;, &quot;\/download-request&quot;/);
  });

  test("a hook's screen opens on plain words and the last 7 days, with every technical detail folded", async () => {
    const v = await t.act("hookView", { id: ids.download });
    const html: string = v.html;
    assert.match(html, /Saves the person as a contact, records their consent to marketing email when they type their email and tick the box and tags them <em>download<\/em>, <em>guides<\/em>\./);
    assert.match(html, /Automations in the Automations plugin can start each time someone sends <em>Download request<\/em>\. Or start them when the tag <em>download<\/em> or <em>guides<\/em> is added, only the first time\./);
    assert.match(panelOf(html, "Event for automations"), /emailTyped is false and the kernel sends no email because of it/);
    // Issue #361: the three kinds of caller, in plain words.
    assert.match(html, /Who can send to it: your site&#39;s own Worker, through a binding in the same Cloudflare account, with no key; another server, with a key an Owner makes\. Visitors&#39; browsers cannot: this hook takes calls from servers only\./);
    const signup = (await t.act("hookView", { id: ids.signup })).html as string;
    assert.match(signup, /with a key an Owner makes; and visitors&#39; browsers, without a key, only on the websites listed for this hook\. Each form on your site must carry a one-time pass that opensignoff gives the page, and a hidden field left empty/);
    // Issue #368: the bot check, folded, with how to get a token.
    assert.match(panelOf(signup, "Keys and allowed websites"), /Bot check/);
    assert.match(panelOf(signup, "Example call"), /\/_os\/h\/_token\/site-hooks\/tool-signup/);
    assert.match(panelOf(signup, "Example call"), /name=&quot;_os_hp&quot;/);
    assert.doesNotMatch(panelOf(html, "Keys and allowed websites"), /Bot check/);
    for (const word of ["_os_t", "inboundFormToken"]) assert.ok(!signup.slice(0, signup.indexOf("<details")).includes(word), word);
    assert.match(panelOf(html, "Keys and allowed websites"), /Site Worker/);
    assert.doesNotMatch(html, /opensignoff\/worker|callInboundFromSiteWorker|inboundFormToken/);
    assert.doesNotMatch(html, /listening for/);
    assert.doesNotMatch(html, /consentChannel|consentPurpose/);
    assert.match(html, /class="kit-status good">Live/);
    assert.match(html, /times? sent this week/);
    // One fold holds every technical part, closed.
    assert.deepEqual([...html.matchAll(/<details([^>]*)><summary>([^<]+)<\/summary>/g)].map((f) => [f[1].includes("open"), f[2]]), [[false, "Details for your developer"]]);
    assert.deepEqual([...html.matchAll(/<h3[^>]*>([^<]+)<\/h3>/g)].map((f) => f[1]), ["Endpoint address", "Field mapping", "Keys and allowed websites", "Event for automations", "Answer to the call", "Example call"]);
    const panel = (title: string) => panelOf(html, title);
    assert.match(panel("Field mapping"), /Consent wording/);
    assert.doesNotMatch(panel("Keys and allowed websites"), /Consent wording/);
    // Technical words stay inside the folds.
    const top = html.slice(0, html.indexOf("<details"));
    for (const word of ["/_os/h/", "your_email", "Bearer", "Send me the monthly newsletter", "site-hooks.received", "emailTyped"]) assert.ok(!top.includes(word), word);
    assert.ok(html.includes("/_os/h/site-hooks/download-request"));
    const empty = await t.act("hookView", {});
    assert.match(empty.html, /Open one under Website, Connected forms/);
  });

  test("the cards show name, status, last call and calls this week, and the kernel shows every one", async () => {
    const r = await t.A.post(`/kinds/${KIND}/cards`, { ids: [ids.download, ids.signup, ids.off] }, t.owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.refused ?? {}, {});
    assert.deepEqual(Object.keys(r.body.cards).sort(), [ids.download, ids.signup, ids.off].sort());
    const raw = await t.act("hookCards", { ids: [ids.download, ids.off] });
    assert.match(raw.cards[ids.download].html, /Live<\/span>.*Last sent<\/dt><dd>\d{4}-\d\d-\d\d \d\d:\d\d UTC<\/dd><dt>This week<\/dt><dd>\d+ times<\/dd>/);
    assert.match(raw.cards[ids.off].html, /Off<\/span>.*<dd>never<\/dd>.*<dd>0 times<\/dd>/);
  });

  test("the Home card counts calls and new contacts this week", async () => {
    const s = await t.act("hookStats", {});
    assert.ok(s.calls >= 8, JSON.stringify(s));
    assert.ok(s.newContacts >= 6, JSON.stringify(s));
    assert.equal(s.week, `${s.calls} sent, ${s.newContacts} new contacts`);
  });

  test("negative: the inbound action cannot be run from the app", async () => {
    const r = await t.tryAct("receive", { method: "POST", path: "/download-request", query: {}, contentType: "application/json", body: { your_email: "forged@example.com" }, auth: { kind: "key", label: "forged" }, client: null }, t.owner);
    assert.equal(r.status, 403, JSON.stringify(r.body));
    assert.equal((await contactByEmail("forged@example.com")).length, 0);
  });

  test("negative: two live hooks with the same trigger name are not ready, so one automation never starts for both", async () => {
    const dup = await saveHook("Second download", { status: "Live", slug: "second-download", trigger: "download request" });
    const v = await t.act("hookView", { id: ids.download });
    assert.match(v.html, /Not ready: The hook Second download has the same trigger name/);
    const r = await keyed("/download-request", { your_email: "twice@example.com" });
    assert.equal(r.status, 409);
    assert.deepEqual(r.json, { error: "hook_not_ready" });
    assert.equal((await contactByEmail("twice@example.com")).length, 0);
    const del = await t.A.post(`/store/${KIND}/${dup}/delete`, {}, t.owner);
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.equal((await keyed("/download-request", { your_email: "twice@example.com" })).status, 200);
  });
});

// Issue #416 (1.6): values passed on with the event.
describe("site-hooks: values passed on with the event", () => {
  before(async () => {
    ids.pass = await saveHook("Link ready", { status: "Live", slug: "link-ready", access: "With a key, from your site's server", linkField: "download_url", codeField: "order_id", detailsField: "when" });
  });

  test("a call's link, code and details go in the event's data, and stay on the timeline", async () => {
    const link = "https://example.com/files/abc?sig=1";
    const r = await keyed("/link-ready", { email: "linked@example.com", download_url: link, order_id: "A-17", when: "Tuesday\n10:00", other: "kept" });
    assert.equal(r.status, 200, r.text);
    const got = await t.until("the event with data", async () => (await heard()).find((e) => e.type === "site-hooks.received" && e.payload.contactId === r.json.contactId));
    assert.deepEqual(got.payload.data, { link, code: "A-17", details: "Tuesday\n10:00" });
    const entry = (await t.contact(r.json.contactId)).history.find((h: { kind: string }) => h.kind === "site-hooks.received");
    assert.match(JSON.stringify(entry.data), /A-17/);
  });

  test("a value the call leaves out is not passed on, and a hook passing nothing on carries no data", async () => {
    const r = await keyed("/link-ready", { email: "nolink@example.com", order_id: "B-2" });
    assert.equal(r.status, 200, r.text);
    const got = await t.until("the event", async () => (await heard()).find((e) => e.type === "site-hooks.received" && e.payload.contactId === r.json.contactId));
    assert.deepEqual(got.payload.data, { code: "B-2" });
    const plainCall = await keyed("/download-request", { your_email: "nodata@example.com" });
    const ev = await t.until("the event", async () => (await heard()).find((e) => e.type === "site-hooks.received" && e.payload.contactId === plainCall.json.contactId));
    assert.equal(ev.payload.data, undefined);
  });

  test("negative: a link that is not a web address, or a code with hidden characters, is refused before anything is saved", async () => {
    for (const [body, error] of [
      [{ email: "badlink@example.com", download_url: "javascript:alert(1)" }, "invalid_link"],
      [{ email: "badlink@example.com", download_url: "ftp://example.com/x" }, "invalid_link"],
      [{ email: "badlink@example.com", download_url: "https://example.com/a b" }, "invalid_link"],
      [{ email: "badlink@example.com", order_id: "A\u200b17" }, "invalid_code"],
      [{ email: "badlink@example.com", when: "x".repeat(1001) }, "invalid_details"],
    ] as const) {
      const r = await keyed("/link-ready", body);
      assert.equal(r.status, 400, r.text);
      assert.deepEqual(r.json, { error });
    }
    assert.equal((await contactByEmail("badlink@example.com")).length, 0);
  });

  test("negative: a hook called from the browser cannot pass values on, so it is not ready", async () => {
    const id = await saveHook("Browser link", { status: "Live", slug: "browser-link", access: "Without a key, from the browser", origins: SITE, linkField: "download_url" });
    const v = await t.act("hookView", { id });
    assert.match(v.html, /Not ready: Values passed on with the event need calls with a key/);
    const r = await browser("/browser-link", { email: "browserlink@example.com", download_url: "https://example.com/x" });
    assert.equal(r.status, 409, r.text);
    assert.deepEqual(r.json, { error: "hook_not_ready" });
    assert.equal((await contactByEmail("browserlink@example.com")).length, 0);
    assert.equal((await t.A.post(`/store/${KIND}/${id}/delete`, {}, t.owner)).status, 200);
  });
});

// Issue #388 (1.10): the unmapped answers ride on the event, cut.
describe("site-hooks: answers on the event", () => {
  test("an unmapped field shows in event.answers, still on the timeline; an oversize value is cut and non-scalars are left off", async () => {
    const big: Record<string, unknown> = { email: "answers@example.com", message: "Hello there", long: "x".repeat(5000), flag: true, count: 3, nested: { a: 1 }, list: [1] };
    for (let i = 0; i < 43; i++) big[`k${String(i).padStart(2, "0")}`] = `v${i}`;
    const r = await keyed("/link-ready", big);
    assert.equal(r.status, 200, r.text);
    const got = await t.until("the event with answers", async () => (await heard()).find((e) => e.type === "site-hooks.received" && e.payload.contactId === r.json.contactId));
    const a = got.payload.answers;
    assert.equal(a.message, "Hello there");
    assert.equal(a.flag, true);
    assert.equal(a.count, 3);
    assert.equal(a.long.length, 1000);
    assert.equal(a.nested, undefined);
    assert.equal(a.list, undefined);
    // The kernel already refuses a body of more than 50 names, so the
    // plugin's own cap of 50 keys is a second line; the 47 unmapped scalars
    // here all arrive.
    assert.ok(Object.keys(a).length <= 50);
    assert.equal(Object.keys(a).length, 47);
    assert.equal(a.k42, "v42");
    const entry = (await t.contact(r.json.contactId)).history.find((h: { kind: string }) => h.kind === "site-hooks.received");
    const kept = entry.data && entry.data.kind === "untrusted_data" ? entry.data.value : entry.data;
    assert.equal(kept.answers.long.length, 5000, "the timeline keeps the whole value");
    assert.deepEqual(kept.answers.nested, { a: 1 });
  });

  test("a call with no unmapped field carries no answers", async () => {
    const r = await keyed("/link-ready", { email: "noanswers@example.com" });
    assert.equal(r.status, 200, r.text);
    const got = await t.until("the event", async () => (await heard()).find((e) => e.type === "site-hooks.received" && e.payload.contactId === r.json.contactId));
    assert.equal(got.payload.answers, undefined);
  });
});

// Issue #350 (1.1): the answer to the visitor.
describe("site-hooks: answer with a message, a page or a file", () => {
  const PDF = Buffer.from("%PDF-1.4\n%guide\n");
  const PDF_2 = Buffer.from("%PDF-1.4\n%guide, edited\n");
  async function upload(bytes: Buffer, name: string): Promise<string> {
    const r = await t.A.upload(t.owner, bytes, name);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.file.id;
  }
  async function fetchLink(url: string) {
    const r = (await t.k.post("/test/public-loopback", { path: new URL(url).pathname })).body as { status: number; headers: [string, string][]; body: string };
    return { status: r.status, headers: Object.fromEntries(r.headers) as Record<string, string>, bytes: Buffer.from(r.body, "base64") };
  }

  test("a message and a page come back to the browser; a page elsewhere is refused", async () => {
    const id = await saveHook("Contact form", { status: "Live", slug: "contact-form", access: "Without a key, from the browser", origins: SITE, answerMessage: "Thanks, we will write back within a day.", answerRedirect: "/thanks" });
    const r = await browser("/contact-form", { email: "ann@example.com", message: "Hi" });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json, { ok: true, message: "Thanks, we will write back within a day.", redirect: "/thanks" });
    const v = await t.act("hookView", { id });
    assert.match(v.html, /answers the visitor at once: it shows the message <em>Thanks, we will write back within a day.<\/em> and sends them to <em>\/thanks<\/em>/);
    assert.match(panelOf(v.html, "Answer to the call"), /<dt>redirect<\/dt><dd><code>\/thanks<\/code>/);
    assert.match(panelOf(v.html, "Example call"), /textContent = answer.message\), never as HTML/);
    // A full address on the hook's own website is fine; any other site is not.
    const site = await saveHook("Shop form", { status: "Live", slug: "shop-form", answerRedirect: `${SITE}/shop/thanks`, origins: SITE });
    assert.deepEqual((await keyed("/shop-form", { email: "shop@example.com" })).json.redirect, `${SITE}/shop/thanks`);
    for (const bad of ["https://elsewhere.example.com/thanks", "//elsewhere.example.com", "javascript:alert(1)"]) {
      await t.A.post(`/store/${KIND}/${site}`, { name: "Shop form", data: { status: "Live", slug: "shop-form", answerRedirect: bad, origins: SITE } }, t.owner);
      const x = await keyed("/shop-form", { email: "shop@example.com" });
      assert.equal(x.status, 409, bad);
      assert.deepEqual(x.json, { error: "hook_not_ready" });
    }
  });

  test("a file answer: refused until approved, then a link to exactly the approved version, stopped by a change", async () => {
    const fileId = await upload(PDF, "guide.pdf");
    const data = { status: "Live", slug: "guide", access: "With a key, from your site's server", answerMessage: "Here is your guide.", download: fileId };
    const id = await saveHook("Guide download", data);

    // Not approved: refused before anything is saved.
    const before = await keyed("/guide", { email: "early@example.com" });
    assert.equal(before.status, 409);
    assert.deepEqual(before.json, { error: "download_not_approved" });
    assert.equal((await contactByEmail("early@example.com")).length, 0);
    let v = await t.act("hookView", { id });
    assert.match(v.html, /class="kit-note wait" id="download-state">The file needs approval/);
    assert.match(v.html, /gives them a download link to <em>the chosen file<\/em> that works for 15 minutes/);

    // Staff cannot ask; an Owner asks; the card shows the file.
    assert.equal((await t.tryAct("askDownload", { id })).status, 403);
    const asked = await t.act("askDownload", { id }, t.owner);
    assert.match(asked.message, /Asked for approval/);
    assert.equal((await keyed("/guide", { email: "early@example.com" })).json.error, "download_not_approved", "still pending");
    const card = (await t.A.get(`/approvals/${asked.approvalId}`, t.owner)).body.approval;
    assert.equal(card.payload.kind, "share_item");
    assert.deepEqual(card.payload.fields.map((f: { name: string }) => f.name), ["purpose", "answerMessage", "answerRedirect"]);
    assert.deepEqual(card.payload.share.map((f: { id: string; name: string }) => [f.id, f.name]), [[fileId, "guide.pdf"]]);
    const yes = await t.decide(asked.approvalId, "approve");
    assert.equal(yes.status, 200, JSON.stringify(yes.body));

    // Approved: each call gets its own link to the approved bytes.
    const r = await keyed("/guide", { email: "reader@example.com" });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.message, "Here is your guide.");
    assert.equal(r.json.download.name, "guide.pdf");
    assert.match(r.json.download.url, /^https:\/\/example\.com\/_os\/s\//);
    const left = Date.parse(r.json.download.expiresAt) - Date.now();
    assert.ok(left > 14 * 60_000 && left <= 15 * 60_000 + 5000, String(left));
    assert.ok(r.json.receiptId && r.json.contactId);
    const got = await fetchLink(r.json.download.url);
    assert.equal(got.status, 200);
    assert.deepEqual(got.bytes, PDF);
    assert.equal(got.headers["cache-control"], "no-store");
    // A browser call gets the answer too, and nothing about the person.
    await t.A.post(`/store/${KIND}/${id}`, { name: "Guide download", data: { ...data, access: "Without a key, from the browser", origins: SITE } }, t.owner);
    assert.equal((await keyed("/guide", { email: "x@example.com" })).json.error, "download_not_approved", "the change ended the approval");
    const again = await t.act("askDownload", { id }, t.owner);
    assert.equal((await t.decide(again.approvalId, "approve")).status, 200);
    const b = await browser("/guide", { email: "visitor@example.com" });
    assert.equal(b.status, 200, b.text);
    assert.deepEqual(Object.keys(b.json).sort(), ["download", "message", "ok"]);
    v = await t.act("hookView", { id });
    assert.match(v.html, /id="download-state">The file is approved: each visitor gets their own link to exactly the version approved. 1 link given out so far./);
    assert.match(v.html, /gives them a download link to <em>guide.pdf<\/em>/);

    // A new version of the file in Media: links still give the approved one.
    const saved = await t.k.post(`/test/files/${fileId}/versions`, { data: PDF_2.toString("base64") });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const later = await browser("/guide", { email: "later@example.com" });
    assert.deepEqual((await fetchLink(later.json.download.url)).bytes, PDF);

    // A change to the hook stops the links already given out and new ones.
    await t.A.post(`/store/${KIND}/${id}`, { name: "Guide download", data: { ...data, access: "Without a key, from the browser", origins: SITE, answerMessage: "Changed." } }, t.owner);
    assert.equal((await fetchLink(later.json.download.url)).status, 404);
    const after = await browser("/guide", { email: "after@example.com" });
    assert.equal(after.status, 409);
    assert.deepEqual(after.json, { error: "download_not_approved" });
  });

  // Issue #462: the link is made before the event, for as long as the
  // approval says, and goes on with it as the hook's own link and details.
  test("a file hook passes its download link and the file's name on with its event, for the approved lifetime", async () => {
    const fileId = await upload(PDF, "price-list.pdf");
    const data = { status: "Live", slug: "price-file", access: "With a key, from your site's server", download: fileId, linkMinutes: 10080, codeField: "order" };
    const id = await saveHook("Price file", data);
    const asked = await t.act("askDownload", { id }, t.owner);
    const card = (await t.A.get(`/approvals/${asked.approvalId}`, t.owner)).body.approval;
    assert.equal(card.payload.minutes, 10080);
    assert.equal((await t.decide(asked.approvalId, "approve")).status, 200);
    const r = await keyed("/price-file", { email: "price.file@example.com", order: "A-7" });
    assert.equal(r.status, 200, r.text);
    const left = Date.parse(r.json.download.expiresAt) - Date.now();
    assert.ok(left > 10079 * 60_000 && left <= 10080 * 60_000 + 5000, String(left));
    const ev = (await heard()).filter((e) => e.type === "site-hooks.received" && e.payload.receipt === r.json.receiptId);
    assert.equal(ev.length, 1);
    assert.deepEqual(ev[0].payload.data, { code: "A-7", link: r.json.download.url, details: "price-list.pdf" });
    // The link the event carries is the same working link.
    const got = await fetchLink(ev[0].payload.data.link);
    assert.equal(got.status, 200);
    assert.deepEqual(got.bytes, PDF);
    const v = await t.act("hookView", { id });
    assert.match(v.html, /gives them a download link to <em>price-list.pdf<\/em> that works for 7 days, and passes the link and the file&#39;s name on with the event|gives them a download link to <em>price-list.pdf<\/em> that works for 7 days, and passes the link and the file's name on with the event/);
    assert.match(panelOf(v.html, "Event for automations"), /<dt>data.link<\/dt><dd>the download link this hook makes for the call, working for 7 days; made by the hook/);
    assert.match(panelOf(v.html, "Answer to the call"), /works for 7 days and gives exactly/);
    // Issue #462: with a title for the file, details is that title, not the
    // file's name; the title is part of the hook, so it needs a new approval.
    await t.A.post(`/store/${KIND}/${id}`, { name: "Price file", data: { ...data, downloadTitle: "Price List 2027" } }, t.owner);
    assert.equal((await keyed("/price-file", { email: "price.file@example.com" })).json.error, "download_not_approved", "the title is part of the approval");
    const again = await t.act("askDownload", { id }, t.owner);
    assert.equal((await t.decide(again.approvalId, "approve")).status, 200);
    const titled = await keyed("/price-file", { email: "price.title@example.com", order: "A-8" });
    assert.equal(titled.status, 200, titled.text);
    const ev2 = (await heard()).filter((e) => e.type === "site-hooks.received" && e.payload.receipt === titled.json.receiptId);
    assert.deepEqual(ev2[0].payload.data, { code: "A-8", link: titled.json.download.url, details: "Price List 2027" });
    assert.equal(titled.json.download.name, "price-list.pdf", "the site's answer keeps the file's name");
    const v2 = await t.act("hookView", { id });
    assert.match(v2.html, /passes the link and the title <em>Price List 2027<\/em> on with the event/);
    assert.match(panelOf(v2.html, "Event for automations"), /<dt>data.details<\/dt><dd>the title <code>Price List 2027<\/code> the hook gives/);
    // The manifest declares both as the plugin's own values.
    const emits = JSON.parse(t.bundle["manifest.json"]).events.emits[0];
    assert.deepEqual(emits.ownValues, ["link", "details"]);
  });

  test("negative: a file hook that also takes a link or details from the site is not ready, so the site cannot override the hook's own values", async () => {
    const fileId = await upload(PDF, "own.pdf");
    for (const field of ["linkField", "detailsField"]) {
      const id = await saveHook(`Own values ${field}`, { status: "Live", slug: `own-${field.toLowerCase()}`, download: fileId, [field]: "from_site" });
      const r = await keyed(`/own-${field.toLowerCase()}`, { email: "own@example.com", from_site: "https://elsewhere.example.com/x" });
      assert.equal(r.status, 409, field);
      assert.deepEqual(r.json, { error: "hook_not_ready" });
      const v = await t.act("hookView", { id });
      assert.match(v.html, /A hook with a file passes its own download link and the file&#39;s title|A hook with a file passes its own download link and the file's title/);
    }
    assert.equal((await contactByEmail("own@example.com")).length, 0);
  });

  test("negative: another plugin cannot hand out the hook's file", async () => {
    const fileId = await upload(PDF, "other.pdf");
    const id = await saveHook("Other download", { status: "Live", slug: "other-download", download: fileId });
    const asked = await t.act("askDownload", { id }, t.owner);
    assert.equal((await t.decide(asked.approvalId, "approve")).status, 200);
    const thief = "share-thief";
    const tb = bundle({ name: thief, scopes: ["gate.share", "store.write"] });
    const tm = JSON.parse(tb["manifest.json"]);
    tm.store = { kinds: [{ name: "doc", title: "Doc", plural: "Docs", fields: [{ name: "file", title: "File", type: "file" }], approval: { card: { fields: ["file"] }, share: ["file"] } }] };
    await t.install({ ...tb, "manifest.json": JSON.stringify(tm) });
    const r = await t.k.post(`/test/plugins/${thief}/actions/call`, { input: { o: { binding: "GATE", method: "shareLink", args: [id, fileId] } } });
    assert.equal(r.body.result.ok, false, JSON.stringify(r.body));
  });
});
