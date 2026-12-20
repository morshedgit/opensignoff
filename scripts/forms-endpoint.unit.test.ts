// Issue #428 (F-17): the public form endpoint's refusals, one test each
// (worker/kernel/forms.ts handleFormPost, docs/public.md section 7). The
// route is public and writes contacts and consent, so every refusal is
// pinned here with its status and text, and each one writes no contact. The
// handler runs against node:sqlite (fake-d1.ts), or against a database that
// fails the test on any touch for the steps that must make no D1 query.
// A post that passes every check is covered end to end by the catalog's
// forms and landing-pages tests.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { BODY_MAX_BYTES, FORM_LIMITS, handleFormPost, MAX_AGE_MS, MAX_NAMES, MIN_AGE_MS, REFUSALS, signToken, VALUE_MAX_CHARS, type FormEnv, type RefusalCode } from "../worker/kernel/forms.ts";
import { linkLike } from "../contract/v0/flow.ts";
import { database } from "../worker/kernel/schema.ts";
import { fakeD1 } from "./fake-d1.ts";
import { TEST_SECRETS } from "./harness.ts";

const ORIGIN = "https://go.example.com";
const PATH = "/join";
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);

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

function gate(refuse = false) {
  const calls: string[] = [];
  return { calls, limit: async ({ key }: { key: string }) => (calls.push(key), { success: !refuse }) } as unknown as RateLimit & { calls: string[] };
}

function env(o: Partial<FormEnv> = {}): FormEnv {
  return { DB: noDb(), VAULT_KEY: TEST_SECRETS.VAULT_KEY, FORM_CLIENT_GATE: gate(), FORM_GATE: gate(), ...o } as FormEnv;
}

// A database with one live page holding a form at PATH.
async function withPage(): Promise<{ DB: D1Database; contacts: () => number }> {
  const db = fakeD1();
  await database({ DB: db } as never);
  db.raw
    .prepare("INSERT INTO published_pages (path, plugin, title, document, form, approval_id, published_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(PATH, "pages-plugin", "Join", "<!DOCTYPE html><html><body><form></form></body></html>", JSON.stringify({ consentText: null, tags: [], thanksPath: null, keep: [] }), "00000000-0000-4000-8000-000000000001", new Date(NOW - 86400_000).toISOString());
  return { DB: db as unknown as D1Database, contacts: () => (db.raw.prepare("SELECT COUNT(*) AS n FROM contacts").get() as { n: number }).n };
}

const token = (at = NOW - 10_000, path = PATH) => signToken({ VAULT_KEY: TEST_SECRETS.VAULT_KEY }, path, at);

async function post(e: FormEnv, body: string | Record<string, string>, o: { headers?: Record<string, string>; ip?: string | null; now?: number } = {}): Promise<Response> {
  const text = typeof body === "string" ? body : new URLSearchParams(body).toString();
  const ip = o.ip === undefined ? "203.0.113.7" : o.ip;
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, ...(ip ? { "cf-connecting-ip": ip } : {}), ...o.headers };
  const req = new Request(`${ORIGIN}/_os/f${PATH}`, { method: "POST", headers, body: text });
  return handleFormPost(req, e, PATH, ORIGIN, { now: () => o.now ?? NOW });
}

async function refused(r: Response, code: RefusalCode, extra?: RegExp): Promise<string> {
  const text = await r.text();
  assert.equal(r.status, REFUSALS[code].status, `${code}: ${text}`);
  assert.ok(text.startsWith(REFUSALS[code].text), `${code}: ${text}`);
  assert.equal(r.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(r.headers.get("cache-control"), "no-store");
  if (extra) assert.match(text, extra);
  return text;
}

describe("the form endpoint: refusals before any D1 query", () => {
  test("form.origin: a post from another origin", async () => {
    await refused(await post(env(), { email: "a@example.com" }, { headers: { origin: "https://evil.example" } }), "form.origin");
  });

  test("form.content-type: anything but an ordinary web form or JSON", async () => {
    for (const type of ["text/plain", "application/xml", ""]) await refused(await post(env(), "email=a@example.com", { headers: { "content-type": type } }), "form.content-type");
  });

  test("form.too-large: a declared length over the cap, or a body that grows past it", async () => {
    await refused(await post(env(), "a=b", { headers: { "content-length": String(BODY_MAX_BYTES + 1) } }), "form.too-large");
    await refused(await post(env(), `note=${"x".repeat(BODY_MAX_BYTES + 10)}`), "form.too-large");
  });

  test("form.malformed: bad JSON, a JSON array, a repeated name, too many names, a long value, a control character in a name", async () => {
    const json = { headers: { "content-type": "application/json" } };
    await refused(await post(env(), "{not json", json), "form.malformed");
    await refused(await post(env(), "[1,2]", json), "form.malformed");
    await refused(await post(env(), JSON.stringify({ email: 5 }), json), "form.malformed");
    await refused(await post(env(), "email=a@example.com&email=b@example.com"), "form.malformed");
    await refused(await post(env(), Array.from({ length: MAX_NAMES + 1 }, (_, i) => `f${i}=x`).join("&")), "form.malformed");
    await refused(await post(env(), { note: "x".repeat(VALUE_MAX_CHARS + 1) }), "form.malformed");
    await refused(await post(env(), { "a\u0001b": "x" }), "form.malformed");
  });

  test("form.token: no token, a forged one, or one for another path", async () => {
    await refused(await post(env(), { email: "a@example.com" }), "form.token");
    await refused(await post(env(), { email: "a@example.com", _os_t: "v1.1766232000000.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }), "form.token");
    await refused(await post(env(), { email: "a@example.com", _os_t: await token(NOW - 10_000, "/other") }), "form.token");
  });

  test("form.expired: a token older than a day, or from the future", async () => {
    await refused(await post(env(), { email: "a@example.com", _os_t: await token(NOW - MAX_AGE_MS - 1) }), "form.expired");
    await refused(await post(env(), { email: "a@example.com", _os_t: await token(NOW + 120_000) }), "form.expired");
  });
});

describe("the form endpoint: refusals that read the page and the counters", () => {
  test("form.unknown: no live page at the path", async () => {
    const db = fakeD1();
    await database({ DB: db } as never);
    await refused(await post(env({ DB: db as unknown as D1Database }), { email: "a@example.com", _os_t: await token() }), "form.unknown");
  });

  test("a filled honeypot or a post faster than a person types gets the thanks and writes nothing", async () => {
    const p = await withPage();
    const hp = await post(env({ DB: p.DB }), { email: "bot@example.com", _os_t: await token(), _os_hp: "x" });
    assert.equal(hp.status, 200);
    assert.match(await hp.text(), /Thank you/);
    const fast = await post(env({ DB: p.DB }), { email: "bot@example.com", _os_t: await token(NOW - MIN_AGE_MS + 500) });
    assert.equal(fast.status, 200);
    assert.equal(p.contacts(), 0);
  });

  test("form.rate: the client gate, the form gate, then the D1 counters, each with Retry-After", async () => {
    const p = await withPage();
    const client = await post(env({ DB: p.DB, FORM_CLIENT_GATE: gate(true) }), { email: "a@example.com", _os_t: await token() });
    await refused(client, "form.rate");
    assert.equal(client.headers.get("retry-after"), "60");
    const form = await post(env({ DB: p.DB, FORM_GATE: gate(true) }), { email: "a@example.com", _os_t: await token() });
    await refused(form, "form.rate");
    assert.equal(form.headers.get("retry-after"), "60");
    // The D1 counters: one client may post one form clientForm times in its window.
    const e = env({ DB: p.DB });
    for (let i = 0; i < FORM_LIMITS.clientForm.lim; i++) await refused(await post(e, { _os_t: await token() }, { ip: "198.51.100.4" }), "form.invalid");
    const over = await post(e, { email: "a@example.com", _os_t: await token() }, { ip: "198.51.100.4" });
    await refused(over, "form.rate");
    assert.ok(Number(over.headers.get("retry-after")) > 0);
    assert.equal(p.contacts(), 0);
  });

  test("form.invalid: no email or phone, a bad email, a long or multi-line name, a name with a web address", async () => {
    const p = await withPage();
    const e = env({ DB: p.DB });
    let ip = 0;
    const send = async (body: Record<string, string>) => post(e, { ...body, _os_t: await token() }, { ip: `192.0.2.${++ip}` });
    await refused(await send({ name: "Ann" }), "form.invalid", /Email: fill in a valid email address\./);
    await refused(await send({ email: "not-an-address" }), "form.invalid", /Email: fill in a valid email address\./);
    await refused(await send({ email: "a@example.com", name: "x".repeat(201) }), "form.invalid", /Name: one line of at most 200 characters\./);
    await refused(await send({ email: "a@example.com", name: "Ann\nLee" }), "form.invalid", /Name: one line/);
    for (const name of ["https://evil.example/login", "Visit www.example", "ann evil.example", "Click evil.example/x"]) {
      await refused(await send({ email: "victim@example.com", name }), "form.invalid", /Name: write your name without a web address\./);
    }
    assert.equal(p.contacts(), 0, "no refusal wrote a contact");
  });

  test("names that are names pass the web address check", () => {
    for (const name of ["Ann O'Brien", "J.R.R. Tolkien", "Dr. Ann Lee", "Zoë Ågren-Lund", "Анна", "李 小龙", "Ann (Nails)", "J.Smith", "A.Khan", "Mohd.Ali", "Mary St.Clair", "Dr.Ann Lee"]) assert.equal(linkLike(name), false, name);
    for (const name of ["http://x", "www.x", "example.com", "Ann example.org", "evil.example/login"]) assert.equal(linkLike(name), true, name);
  });
});
