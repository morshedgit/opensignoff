// Issue #341: calls from outside to a plugin's inbound action, at
// /_os/h/<plugin>/<rest> on the public router (worker/kernel/inbound.ts).
// Every public request here goes through the PublicSite entrypoint (the
// /test/public-loopback route), so Authorization is lifted out exactly as on
// a real site. Each check that something was refused also checks that the
// plugin did not run: the plugin counts its own runs.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { validateBundle, type Bundle } from "../contract/v0/validate.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, type Session } from "./kit.ts";

const ORIGIN = "https://example.com";
const SITE = "https://www.example.com";
let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let counter = 0;
// The plugin whose supervisor "cannot be reached" (test-only, inbound.ts inboundLimits).
const UNREACHABLE = "hook-unreachable";
const uniqueName = () => `hook-${process.pid % 1000}-${++counter}`;

before(async () => {
  // A short call timeout, and low per-minute limits a test can reach.
  k = await startKernel({ vars: { PUBLIC_ORIGIN: ORIGIN, TEST_INBOUND_LIMITS: JSON.stringify({ keyMinute: 10, publicClientMinute: 2, sameDeployVisitorMinute: 2, tokenClientMinute: 3, timeoutMs: 1500, unreachable: UNREACHABLE }) } });
  A = api(k);
  owner = await A.setup();
});

after(async () => {
  await k?.stop();
});

// ---------------------------------------------------------------------------
// The plugin
// ---------------------------------------------------------------------------

const REQUEST_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: { method: { type: "string" }, path: { type: "string" }, query: { type: "object" }, contentType: {}, body: {}, auth: { type: "object" }, idempotencyKey: { type: "string" }, client: {} },
};

// `hook` answers by path; every run is counted first. `runs` reads the count
// and the last request (from the app, origin "ui").
const WORKER = `
export default {
  actions: {
    async hook(req: any, ctx: any) {
      ctx.sql.exec("INSERT INTO runs (req) VALUES (?)", JSON.stringify(req));
      switch (req.path) {
        case "/throw": throw new Error("internal detail zebra-7 from the plugin");
        case "/slow": await new Promise((r) => setTimeout(r, 4000)); return { body: "late" };
        case "/bad": return { status: 600 };
        case "/extra": return { status: 200, headers: { "set-cookie": "x=1" } };
        case "/big": return { body: "x".repeat(20000) };
        case "/empty": return undefined;
        case "/none": return { status: 204 };
        case "/teapot": return { status: 418, body: { error: "no" } };
        default: return { status: 201, body: { got: req, origin: ctx.origin, actor: ctx.actor ?? null, env: Object.keys(ctx.env).sort() } };
      }
    },
    runs(_input: any, ctx: any) {
      const rows = ctx.sql.exec("SELECT req FROM runs ORDER BY id").toArray();
      return { n: rows.length, last: rows.length ? JSON.parse(rows[rows.length - 1].req) : null };
    },
  },
};
`;

function hookBundle(name: string, o: { public?: boolean; scope?: boolean; inbound?: boolean } = {}): Bundle {
  const b = bundle({ name, scopes: o.scope === false ? ["crm.contacts.read"] : ["inbound.receive", "crm.contacts.read"], actions: ["hook", "runs"], worker: WORKER, migrations: ["CREATE TABLE runs (id INTEGER PRIMARY KEY, req TEXT NOT NULL);"] });
  const m = JSON.parse(b["manifest.json"]);
  m.actions[0].inputSchema = REQUEST_SCHEMA;
  m.actions[1].kind = "query";
  if (o.inbound !== false) m.inbound = { action: "hook", ...(o.public !== undefined ? { public: o.public } : {}) };
  b["manifest.json"] = JSON.stringify(m);
  return b;
}

async function install(b: Bundle) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
}

const runs = async (name: string): Promise<{ n: number; last: any }> => {
  const r = await k.post(`/test/plugins/${name}/actions/runs`, { input: {} });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.result;
};

async function newKey(name: string, label = "Website"): Promise<{ id: string; secret: string }> {
  const r = await A.post(`/plugins/${name}/inbound/keys`, { label }, owner);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { id: r.body.key.id, secret: r.body.secret };
}

type Pub = { status: number; headers: Record<string, string>; text: string; json: any };
async function call(path: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Pub> {
  const r = (await k.post("/test/public-loopback", { path, method: o.method ?? "GET", headers: o.headers ?? {}, body: o.body })).body;
  const text = Buffer.from(r.body, "base64").toString("utf8");
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, headers: Object.fromEntries(r.headers), text, json };
}
// Issue #368: a call without a key carries a token the core made, here
// back-dated a minute (past the 3-second minimum, and any lag of the
// kernel's clock under load) rather than waited for.
async function tokenFor(plugin: string, path: string, ageMs = 60_000): Promise<string> {
  const r = await k.post("/test/inbound/token", { plugin, path, at: Date.now() - ageMs });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.token;
}
// A JSON body with a fresh token for the address it is sent to.
async function withToken(address: string, body = "{}"): Promise<string> {
  const t = /^\/_os\/h\/([^/]+)(\/[^?]*)?/.exec(address)!;
  return JSON.stringify({ ...JSON.parse(body), _os_t: await tokenFor(t[1], t[2] ?? "/") });
}
const withKey = (secret: string, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${secret}`, ...extra });
const postJson = (secret: string, body: unknown, extra: Record<string, string> = {}) => ({ method: "POST", headers: withKey(secret, { "content-type": "application/json", ...extra }), body: JSON.stringify(body) });

// ---------------------------------------------------------------------------
// The contract
// ---------------------------------------------------------------------------

describe("the manifest's inbound and the scope inbound.receive", () => {
  const codes = (b: Bundle) => validateBundle(b).errors.map((e) => `${e.code} ${e.path}`);
  test("a valid inbound plugin passes", () => {
    assert.deepEqual(codes(hookBundle("hook-valid", { public: true })), []);
  });
  test("negative: inbound without the scope, the scope without inbound, an unknown action, a workflow calling it", () => {
    assert.ok(codes(hookBundle("hook-a", { scope: false })).includes("manifest.scope-missing /inbound"), codes(hookBundle("hook-a", { scope: false })).join());
    assert.ok(codes(hookBundle("hook-b", { inbound: false })).includes("manifest.inbound /scopes"));
    const unknown = hookBundle("hook-c");
    const m = JSON.parse(unknown["manifest.json"]);
    m.inbound.action = "nope";
    unknown["manifest.json"] = JSON.stringify(m);
    assert.ok(codes(unknown).includes("manifest.inbound /inbound/action"));
    const wf = hookBundle("hook-d");
    const w = JSON.parse(wf["manifest.json"]);
    w.scopes.push("workflows.run");
    w.workflows = [{ name: "again", description: "Again.", steps: [{ call: "hook" }] }];
    wf["manifest.json"] = JSON.stringify(w);
    assert.ok(codes(wf).includes("manifest.inbound /workflows/0/steps/0/call"), codes(wf).join());
  });
});

// ---------------------------------------------------------------------------
// Key calls
// ---------------------------------------------------------------------------

describe("a call with a key", () => {
  let name: string;
  let key: { id: string; secret: string };
  before(async () => {
    name = uniqueName();
    await install(hookBundle(name));
    key = await newKey(name);
  });

  test("reaches the action as the system principal inbound, and its answer comes back as JSON", async () => {
    const r = await call(`/_os/h/${name}/orders/new?ref=spring&n=2`, postJson(key.secret, { item: { sku: "A1", qty: 2 }, note: "hi" }, { cookie: "sid=site-cookie", "cf-connecting-ip": "203.0.113.9" }));
    assert.equal(r.status, 201, r.text);
    assert.equal(r.headers["content-type"], "application/json; charset=utf-8");
    assert.equal(r.headers["cache-control"], "no-store");
    assert.equal(r.headers["x-content-type-options"], "nosniff");
    assert.equal(r.headers["set-cookie"], undefined);
    assert.equal(r.headers["access-control-allow-origin"], undefined, "a key call gets no CORS headers");
    const got = r.json.got;
    assert.equal(got.method, "POST");
    assert.equal(got.path, "/orders/new");
    assert.deepEqual(got.query, { ref: "spring", n: "2" });
    assert.equal(got.contentType, "application/json");
    assert.deepEqual(got.body, { item: { sku: "A1", qty: 2 }, note: "hi" });
    assert.deepEqual(got.auth, { kind: "key", label: "Website" });
    assert.match(got.client, /^[0-9a-f]{32}$/, "an HMAC of the address");
    assert.equal(got.idempotencyKey, undefined);
    assert.equal(r.json.origin, "inbound");
    assert.equal(r.json.actor, null);
    assert.deepEqual(r.json.env, ["CRM"], "only the plugin's own scopes");
    // The plugin never sees the key, the cookie or the address.
    const seen = JSON.stringify(r.json);
    for (const secret of [key.secret, key.secret.slice(-20), "site-cookie", "203.0.113.9"]) assert.ok(!seen.includes(secret), secret);
  });

  test("GET without a body, form fields, and the answers the action may give", async () => {
    const g = await call(`/_os/h/${name}`, { headers: withKey(key.secret) });
    assert.equal(g.status, 201);
    assert.equal(g.json.got.path, "/");
    assert.equal(g.json.got.body, null);
    assert.equal(g.json.got.contentType, null);
    const f = await call(`/_os/h/${name}/f`, { method: "POST", headers: withKey(key.secret, { "content-type": "application/x-www-form-urlencoded" }), body: "a=1&b=two" });
    assert.deepEqual(f.json.got.body, { a: "1", b: "two" });
    const empty = await call(`/_os/h/${name}/empty`, { headers: withKey(key.secret) });
    assert.equal(empty.status, 200);
    assert.equal(empty.text, "null");
    const none = await call(`/_os/h/${name}/none`, { headers: withKey(key.secret) });
    assert.equal(none.status, 204);
    assert.equal(none.text, "");
    const teapot = await call(`/_os/h/${name}/teapot`, { headers: withKey(key.secret) });
    assert.equal(teapot.status, 418);
    assert.deepEqual(teapot.json, { error: "no" });
  });

  test("each call is in the plugin log with method, path, status, time and key label, never the body", async () => {
    await call(`/_os/h/${name}/logged`, postJson(key.secret, { secretWord: "marmalade" }));
    const log = (await A.get(`/plugins/${name}/log`, owner)).body.log as { kind: string; message: string; data: any }[];
    const line = log.find((l) => l.kind === "inbound.call" && l.data.path === "/logged");
    assert.ok(line, JSON.stringify(log));
    assert.equal(line.data.method, "POST");
    assert.equal(line.data.status, 201);
    assert.equal(line.data.key, "Website");
    assert.equal(typeof line.data.ms, "number");
    assert.ok(!JSON.stringify(log).includes("marmalade"), "the body is never logged");
  });

  test("negative: a missing, malformed, wrong, foreign or revoked key is 401 and the plugin does not run", async () => {
    const other = uniqueName();
    await install(hookBundle(other));
    const foreign = await newKey(other);
    const doomed = await newKey(name, "Old");
    assert.equal((await call(`/_os/h/${name}/x`, { headers: withKey(doomed.secret) })).status, 201, "works before it is revoked");
    assert.equal((await A.call("DELETE", `/plugins/${name}/inbound/keys/${doomed.id}`, { session: owner })).status, 200);
    const wrong = key.secret.slice(0, -4) + (key.secret.endsWith("AAAA") ? "BBBB" : "AAAA");
    const before = (await runs(name)).n;
    const cases: [string, Record<string, string>][] = [
      ["no key", {}],
      ["not a bearer", { authorization: `Basic ${Buffer.from("a:b").toString("base64")}` }],
      ["malformed", { authorization: "Bearer nope" }],
      ["wrong secret", { authorization: `Bearer ${wrong}` }],
      ["another plugin's key", { authorization: `Bearer ${foreign.secret}` }],
      ["revoked", { authorization: `Bearer ${doomed.secret}` }],
      // A key call never falls back to a public call, even from a listed origin.
      ["wrong key with an origin", { authorization: `Bearer ${wrong}`, origin: SITE }],
    ];
    for (const [what, headers] of cases) {
      const r = await call(`/_os/h/${name}/x`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{}" });
      assert.equal(r.status, 401, what);
      assert.deepEqual(r.json, { error: "unauthorized" }, what);
      assert.equal(r.headers["www-authenticate"], "Bearer", what);
    }
    assert.equal((await runs(name)).n, before, "the plugin never ran");
  });

  test("negative: a key is shown once; the list and the log never carry it", async () => {
    const info = await A.get(`/plugins/${name}/inbound`, owner);
    assert.equal(info.status, 200);
    assert.deepEqual(info.body.declared, { action: "hook", public: false });
    assert.equal(info.body.endpoint, `${ORIGIN}/_os/h/${name}`);
    assert.ok(info.body.keys.some((x: any) => x.id === key.id && x.label === "Website" && x.lastUsedAt));
    const all = JSON.stringify(info.body) + JSON.stringify((await A.get(`/plugins/${name}/log`, owner)).body);
    assert.ok(!all.includes(key.secret.slice(-20)));
    assert.equal((await A.post(`/plugins/${name}/inbound/keys`, { label: "" }, owner)).status, 400);
    assert.equal((await A.post(`/plugins/${name}/inbound/keys`, { label: "a‮b" }, owner)).status, 400);
  });

  test("negative: the inbound action cannot be run from the app, and a call from outside runs nothing else", async () => {
    const r = await k.post(`/test/plugins/${name}/actions/hook`, { input: { method: "GET", path: "/", query: {}, contentType: null, body: null, auth: { kind: "key", label: "forged" }, client: null } });
    assert.equal(r.status, 403, JSON.stringify(r.body));
    assert.match(r.body.error, /answers only calls from outside/);
  });

  test("negative: HEAD, PUT and a bad address run nothing", async () => {
    const before = (await runs(name)).n;
    assert.equal((await call(`/_os/h/${name}/x`, { method: "HEAD", headers: withKey(key.secret) })).status, 405);
    assert.equal((await call(`/_os/h/${name}/x`, { method: "PUT", headers: withKey(key.secret), body: "{}" })).status, 404);
    assert.equal((await call(`/_os/h/NotAName/x`, { headers: withKey(key.secret) })).status, 404);
    assert.equal((await call(`/_os/h/${name}/${"a".repeat(501)}`, { headers: withKey(key.secret) })).status, 404);
    assert.equal((await runs(name)).n, before);
  });
});

// ---------------------------------------------------------------------------
// Reachability
// ---------------------------------------------------------------------------

describe("a plugin that takes no calls from outside cannot be reached", () => {
  test("negative: without inbound.receive and inbound, or not installed, no key can be made, so every call is 401", async () => {
    const plain = uniqueName();
    await install(bundle({ name: plain, scopes: ["crm.contacts.read"] }));
    assert.equal((await A.post(`/plugins/${plain}/inbound/keys`, { label: "x" }, owner)).status, 409);
    assert.equal((await A.get(`/plugins/${plain}/inbound`, owner)).body.declared, null);
    assert.equal((await A.post(`/plugins/nobody-${process.pid}/inbound/keys`, { label: "x" }, owner)).status, 404);
    for (const p of [plain, `nobody-${process.pid}`]) {
      const r = await call(`/_os/h/${p}/x`, { headers: { authorization: "Bearer osk_0123456789abcdef_" + "A".repeat(43) } });
      assert.equal(r.status, 401, "no key of it exists");
      assert.deepEqual(r.json, { error: "unauthorized" });
    }
  });

  test("an upgrade that drops inbound.receive makes its keys useless (404), and an uninstall deletes them", async () => {
    const name = uniqueName();
    await install(hookBundle(name));
    const key = await newKey(name);
    assert.equal((await call(`/_os/h/${name}/x`, { headers: withKey(key.secret) })).status, 201);
    const down = hookBundle(name, { scope: false, inbound: false });
    down["manifest.json"] = JSON.stringify({ ...JSON.parse(down["manifest.json"]), version: "1.1.0" });
    const up = await k.post(`/test/plugins/${name}/upgrade`, { bundle: down });
    assert.equal(up.status, 202, JSON.stringify(up.body));
    assert.equal((await k.post(`/test/approvals/${up.body.ticket.approvalId}/approve`, { userId: "owner-1" })).body.approval.result?.value?.ok, true);
    const before = (await runs(name)).n;
    const r = await call(`/_os/h/${name}/x`, { headers: withKey(key.secret) });
    assert.equal(r.status, 404);
    assert.deepEqual(r.json, { error: "not_found" });
    assert.equal((await runs(name)).n, before);

    const u = await A.post(`/plugins/${name}/uninstall`, { deleteData: true }, owner);
    assert.equal(u.status, 202, JSON.stringify(u.body));
    assert.equal((await k.post(`/test/approvals/${u.body.ticket.approvalId}/approve`, { userId: "owner-1" })).status, 200);
    await install(hookBundle(name));
    assert.deepEqual((await A.get(`/plugins/${name}/inbound`, owner)).body.keys, [], "a reinstall starts with no keys");
    assert.equal((await call(`/_os/h/${name}/x`, { headers: withKey(key.secret) })).status, 401);
    const rows = (await k.get("/test/vault/rows")).body.rows as { plugin: string; name: string }[];
    assert.ok(!rows.some((r) => r.name.startsWith(`inbound:${name}:`)), "its secret left the vault");
  });
});

// ---------------------------------------------------------------------------
// Public calls
// ---------------------------------------------------------------------------

describe("calls without a key", () => {
  let name: string;
  before(async () => {
    name = uniqueName();
    await install(hookBundle(name, { public: true }));
  });
  const pub = async (path: string, o: { origin?: string; ip?: string; method?: string; body?: string } = {}) =>
    call(path, { method: o.method ?? "POST", headers: { ...(o.origin ? { origin: o.origin } : {}), "cf-connecting-ip": o.ip ?? "198.51.100.1", "content-type": "application/json" }, body: await withToken(path, o.body) });

  test("negative: refused until an Owner turns them on, and only for a plugin whose manifest allows them", async () => {
    const before = (await runs(name)).n;
    const r = await pub(`/_os/h/${name}/signup`, { origin: SITE });
    assert.equal(r.status, 401);
    assert.equal(r.headers["access-control-allow-origin"], undefined);
    const keyed = uniqueName();
    await install(hookBundle(keyed));
    const refused = await A.post(`/plugins/${keyed}/inbound/public`, { enabled: true, origins: [SITE] }, owner);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, "inbound.not-public");
    assert.equal((await runs(name)).n, before);
  });

  test("on, from a listed origin: the call runs with CORS for that origin only", async () => {
    for (const bad of [["http://www.example.com"], ["https://www.example.com/"], ["https://www.example.com/path"], []]) {
      assert.equal((await A.post(`/plugins/${name}/inbound/public`, { enabled: true, origins: bad }, owner)).status, 400, JSON.stringify(bad));
    }
    const on = await A.post(`/plugins/${name}/inbound/public`, { enabled: true, origins: [SITE] }, owner);
    assert.equal(on.status, 200, JSON.stringify(on.body));
    const r = await pub(`/_os/h/${name}/signup`, { origin: SITE, ip: "198.51.100.20", body: JSON.stringify({ email: "visitor@example.com" }) });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.headers["access-control-allow-origin"], SITE);
    assert.equal(r.headers.vary, "Origin");
    assert.deepEqual(r.json.got.auth, { kind: "public", origin: SITE });
    const pre = await call(`/_os/h/${name}/signup`, { method: "OPTIONS", headers: { origin: SITE, "access-control-request-method": "POST", "access-control-request-headers": "content-type" } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers["access-control-allow-origin"], SITE);
    assert.equal(pre.headers["access-control-allow-methods"], "GET, POST");
    const before = (await runs(name)).n;
    for (const origin of ["https://evil.example", "null", undefined]) {
      const x = await pub(`/_os/h/${name}/signup`, { origin, ip: "198.51.100.21" });
      assert.equal(x.status, 401, String(origin));
      assert.equal(x.headers["access-control-allow-origin"], undefined);
    }
    const badPre = await call(`/_os/h/${name}/signup`, { method: "OPTIONS", headers: { origin: "https://evil.example" } });
    assert.equal(badPre.headers["access-control-allow-origin"], undefined);
    assert.equal((await runs(name)).n, before, "refused calls never ran");
    // An idempotency key belongs to key calls.
    const idem = await call(`/_os/h/${name}/signup`, { method: "POST", headers: { origin: SITE, "cf-connecting-ip": "198.51.100.22", "content-type": "application/json", "idempotency-key": "k1" }, body: await withToken(`/_os/h/${name}/signup`) });
    assert.equal(idem.status, 400);
  });

  test("off again: refused", async () => {
    assert.equal((await A.post(`/plugins/${name}/inbound/public`, { enabled: false, origins: [SITE] }, owner)).status, 200);
    assert.equal((await pub(`/_os/h/${name}/signup`, { origin: SITE, ip: "198.51.100.30" })).status, 401);
    assert.equal((await A.post(`/plugins/${name}/inbound/public`, { enabled: true, origins: [SITE] }, owner)).status, 200);
  });

  test("negative: at most 2 a minute per client (lowered for the test), 429 with Retry-After, and the plugin does not run", async () => {
    let refused: Pub | null = null;
    let ran = 0;
    for (let i = 0; i < 10 && !refused; i++) {
      const r = await pub(`/_os/h/${name}/rate`, { origin: SITE, ip: "198.51.100.40" });
      if (r.status === 429) refused = r;
      else (assert.equal(r.status, 201), ran++);
    }
    assert.ok(refused, "a client is refused within ten calls");
    assert.deepEqual(refused.json, { error: "rate_limited" });
    assert.ok(Number(refused.headers["retry-after"]) >= 1);
    assert.equal(refused.headers["access-control-allow-origin"], SITE, "the browser can read the refusal");
    const before = (await runs(name)).n;
    assert.equal((await pub(`/_os/h/${name}/rate`, { origin: SITE, ip: "198.51.100.40" })).status, 429);
    assert.equal((await runs(name)).n, before);
    // Another client is counted on its own.
    assert.equal((await pub(`/_os/h/${name}/rate`, { origin: SITE, ip: "198.51.100.41" })).status, 201);
  });
});

describe("bot protection for calls without a key (issue #368)", () => {
  let name: string;
  let other: string;
  before(async () => {
    name = uniqueName();
    other = uniqueName();
    for (const n of [name, other]) {
      await install(hookBundle(n, { public: true }));
      assert.equal((await A.post(`/plugins/${n}/inbound/public`, { enabled: true, origins: [SITE] }, owner)).status, 200);
    }
  });
  const send = (path: string, body: unknown, ip: string) =>
    call(path, { method: "POST", headers: { origin: SITE, "cf-connecting-ip": ip, "content-type": "application/json" }, body: JSON.stringify(body) });
  const tokenGet = (path: string, headers: Record<string, string>) => call(path, { method: "GET", headers });
  // A real token, sent after its 3 seconds. Local workerd's clock can lag
  // under load, so a token.too_fast is sent again a second later (safe: a
  // token refused as too fast is not spent).
  const sendWhenReady = async (path: string, body: unknown, ip: string): Promise<Pub> => {
    await new Promise((res) => setTimeout(res, 3100));
    let r = await send(path, body, ip);
    for (let i = 0; i < 20 && r.json?.error === "token.too_fast"; i++) {
      await new Promise((res) => setTimeout(res, 1000));
      r = await send(path, body, ip);
    }
    return r;
  };

  test("a valid token: the plugin runs once and never sees the token or the honeypot", async () => {
    const before = (await runs(name)).n;
    const r = await send(`/_os/h/${name}/signup`, { email: "visitor@example.com", _os_t: await tokenFor(name, "/signup"), _os_hp: "" }, "198.51.100.70");
    assert.equal(r.status, 201, r.text);
    assert.deepEqual(r.json.got.body, { email: "visitor@example.com" });
    assert.equal((await runs(name)).n, before + 1);
    // Form fields and a GET's query carry it the same way.
    const form = await call(`/_os/h/${name}/signup`, { method: "POST", headers: { origin: SITE, "cf-connecting-ip": "198.51.100.71", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ email: "visitor@example.com", _os_t: await tokenFor(name, "/signup"), _os_hp: "" }).toString() });
    assert.equal(form.status, 201, form.text);
    assert.deepEqual(form.json.got.body, { email: "visitor@example.com" });
    const get = await call(`/_os/h/${name}/status?a=1&_os_t=${encodeURIComponent(await tokenFor(name, "/status"))}`, { method: "GET", headers: { origin: SITE, "cf-connecting-ip": "198.51.100.72" } });
    assert.equal(get.status, 201, get.text);
    assert.deepEqual(get.json.got.query, { a: "1" });
  });

  test("negative: no token, a forged one, or one for another path or plugin is refused before the limits and the plugin", async () => {
    const before = [(await runs(name)).n, (await runs(other)).n];
    const cases: [string, unknown, string][] = [
      ["no token", { email: "a@example.com" }, "token.missing"],
      ["an empty token", { _os_t: "" }, "token.missing"],
      ["not a string", { _os_t: 12 }, "token.invalid"],
      ["made up", { _os_t: "x".repeat(22) + ".v1.1700000000000." + "A".repeat(43) }, "token.invalid"],
      ["a page form's token shape", { _os_t: "v1.1700000000000." + "A".repeat(43) }, "token.invalid"],
      ["another path", { _os_t: await tokenFor(name, "/other") }, "token.invalid"],
      ["another plugin", { _os_t: await tokenFor(other, "/signup") }, "token.invalid"],
    ];
    // Ten refusals from one client: more than its 2 a minute, so none was counted.
    for (let i = 0; i < 10; i++) {
      const [what, body, code] = cases[i % cases.length];
      const r = await send(`/_os/h/${name}/signup`, body, "198.51.100.73");
      assert.equal(r.status, 400, what);
      assert.deepEqual(r.json, { error: code }, what);
      assert.equal(r.headers["access-control-allow-origin"], SITE, "the page can read the refusal");
    }
    const ok = await send(`/_os/h/${name}/signup`, { _os_t: await tokenFor(name, "/signup") }, "198.51.100.73");
    assert.equal(ok.status, 201, "refused calls were not counted against the client's limit");
    assert.equal((await runs(name)).n, before[0] + 1);
    assert.equal((await runs(other)).n, before[1]);
  });

  test("negative: a replay, a token too old, a call too fast and a filled honeypot are refused, and the plugin does not run", async () => {
    const token = await tokenFor(name, "/once");
    assert.equal((await send(`/_os/h/${name}/once`, { _os_t: token }, "198.51.100.74")).status, 201);
    const before = (await runs(name)).n;
    const replay = await send(`/_os/h/${name}/once`, { _os_t: token }, "198.51.100.75");
    assert.equal(replay.status, 409);
    assert.deepEqual(replay.json, { error: "token.used" });
    const old = await send(`/_os/h/${name}/once`, { _os_t: await tokenFor(name, "/once", 2 * 3600_000 + 1000) }, "198.51.100.75");
    assert.deepEqual([old.status, old.json], [400, { error: "token.expired" }]);
    const fast = await send(`/_os/h/${name}/once`, { _os_t: await tokenFor(name, "/once", 1000) }, "198.51.100.75");
    assert.deepEqual([fast.status, fast.json], [400, { error: "token.too_fast" }]);
    for (const hp of ["me", true, 1]) {
      const filled = await send(`/_os/h/${name}/once`, { _os_t: await tokenFor(name, "/once"), _os_hp: hp }, "198.51.100.75");
      assert.deepEqual([filled.status, filled.json], [400, { error: "token.honeypot" }], String(hp));
    }
    const filledForm = await call(`/_os/h/${name}/once`, { method: "POST", headers: { origin: SITE, "cf-connecting-ip": "198.51.100.75", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _os_t: await tokenFor(name, "/once"), _os_hp: "https://spam.example" }).toString() });
    assert.deepEqual([filledForm.status, filledForm.json], [400, { error: "token.honeypot" }]);
    assert.equal((await runs(name)).n, before, "none of them ran");
  });

  test("the token endpoint: a token for a listed origin, refused too fast, accepted after 3 seconds, spent once", async () => {
    const r = await tokenGet(`/_os/h/_token/${name}/later`, { origin: SITE, "cf-connecting-ip": "198.51.100.80" });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.headers["access-control-allow-origin"], SITE);
    assert.equal(r.headers["cache-control"], "no-store");
    assert.equal(r.json.field, "_os_t");
    assert.equal(r.json.honeypot, "_os_hp");
    const before = (await runs(name)).n;
    const fast = await send(`/_os/h/${name}/later`, { _os_t: r.json.token, _os_hp: "" }, "198.51.100.80");
    assert.deepEqual(fast.json, { error: "token.too_fast" });
    const ok = await sendWhenReady(`/_os/h/${name}/later`, { _os_t: r.json.token, _os_hp: "" }, "198.51.100.80");
    assert.equal(ok.status, 201, ok.text);
    assert.equal((await send(`/_os/h/${name}/later`, { _os_t: r.json.token }, "198.51.100.80")).json.error, "token.used");
    assert.equal((await runs(name)).n, before + 1);
  });

  test("the token endpoint: a same-origin GET (no Origin) counts its Referer's origin; anything else is refused; it has its own limit", async () => {
    const same = await tokenGet(`/_os/h/_token/${name}/signup`, { referer: `${SITE}/contact`, "sec-fetch-site": "same-origin", "cf-connecting-ip": "198.51.100.81" });
    assert.equal(same.status, 200, same.text);
    for (const [what, headers] of [
      ["no origin", {}],
      ["another origin", { origin: "https://evil.example" }],
      ["another referer", { referer: "https://evil.example/x" }],
      ["a broken referer", { referer: "not a url" }],
    ] as [string, Record<string, string>][]) {
      const x = await tokenGet(`/_os/h/_token/${name}/signup`, { ...headers, "cf-connecting-ip": "198.51.100.82" });
      assert.equal(x.status, 401, what);
      assert.equal(x.headers["access-control-allow-origin"], undefined, what);
    }
    assert.equal((await tokenGet(`/_os/h/_token/${name}/signup`, { origin: SITE, "cf-connecting-ip": "198.51.100.82" })).status, 200);
    assert.equal((await call(`/_os/h/_token/${name}/signup`, { method: "POST", headers: { origin: SITE }, body: "{}" })).status, 405);
    assert.equal((await tokenGet(`/_os/h/_token/NotAPlugin/signup`, { origin: SITE })).status, 404);
    // Public calls not turned on: no token either.
    const off = uniqueName();
    await install(hookBundle(off, { public: true }));
    assert.equal((await tokenGet(`/_os/h/_token/${off}/signup`, { origin: SITE })).status, 401);
    // 3 a minute per client (lowered for the test), then 429 with Retry-After.
    let refused: Pub | null = null;
    for (let i = 0; i < 6 && !refused; i++) {
      const x = await tokenGet(`/_os/h/_token/${name}/signup`, { origin: SITE, "cf-connecting-ip": "198.51.100.83" });
      if (x.status === 429) refused = x;
      else assert.equal(x.status, 200);
    }
    assert.ok(refused, "a client is refused within six tokens");
    assert.ok(Number(refused.headers["retry-after"]) >= 1);
    assert.equal(refused.headers["access-control-allow-origin"], SITE);
  });

  test("a page in the same deploy: inboundFormToken from opensignoff/worker makes a token that works once", async () => {
    const r = await k.post("/test/inbound/token", { plugin: name, path: "page-form", embedded: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const fast = await send(`/_os/h/${name}/page-form`, { _os_t: r.body.token }, "198.51.100.84");
    assert.deepEqual(fast.json, { error: "token.too_fast" });
    assert.equal((await sendWhenReady(`/_os/h/${name}/page-form`, { _os_t: r.body.token }, "198.51.100.84")).status, 201);
    assert.equal((await send(`/_os/h/${name}/page-form`, { _os_t: r.body.token }, "198.51.100.84")).json.error, "token.used");
    for (const [plugin, path] of [["NotAPlugin", "/x"], [name, "/" + "x".repeat(600)]]) {
      assert.equal((await k.post("/test/inbound/token", { plugin, path, embedded: true })).status, 400, `${plugin} ${path.slice(0, 20)}`);
    }
  });

  test("key calls and same-deploy calls need no token, and what they send reaches the plugin as sent", async () => {
    const key = await newKey(name);
    const r = await call(`/_os/h/${name}/keyed`, postJson(key.secret, { _os_t: "anything", _os_hp: "x" }));
    assert.equal(r.status, 201, r.text);
    assert.deepEqual(r.json.got.body, { _os_t: "anything", _os_hp: "x" });
    const s = await k.post("/test/inbound/same-deploy", { plugin: name, path: "/same", body: { _os_hp: "x" } });
    assert.equal(s.body.status, 201, JSON.stringify(s.body));
    assert.deepEqual(s.body.body.got.body, { _os_hp: "x" });
  });
});

// ---------------------------------------------------------------------------
// Sizes, limits and idempotency
// ---------------------------------------------------------------------------

describe("sizes, limits and idempotency", () => {
  let name: string;
  before(async () => {
    name = uniqueName();
    await install(hookBundle(name));
  });

  test("negative: a body over 16 KiB, too many names, too long a value, too deep, another type: refused before the plugin runs", async () => {
    const key = await newKey(name, "Sizes");
    const before = (await runs(name)).n;
    const wide = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, "v"]));
    let deep: unknown = "x";
    for (let i = 0; i < 10; i++) deep = { d: deep };
    const cases: [string, { method: string; headers: Record<string, string>; body: string }, number][] = [
      ["over 16 KiB", postJson(key.secret, { a: "x".repeat(17000) }), 413],
      ["51 names", postJson(key.secret, wide), 400],
      ["a long value", postJson(key.secret, { a: "x".repeat(5001) }), 400],
      ["too deep", postJson(key.secret, deep), 400],
      ["not JSON", { ...postJson(key.secret, {}), body: "{oops" }, 400],
      ["text/plain", { method: "POST", headers: withKey(key.secret, { "content-type": "text/plain" }), body: "hello" }, 415],
      ["a repeated form name", { method: "POST", headers: withKey(key.secret, { "content-type": "application/x-www-form-urlencoded" }), body: "a=1&a=2" }, 400],
    ];
    for (const [what, o, status] of cases) {
      // A fresh key each time, so the per-minute limit is not what refuses.
      const fresh = await newKey(name, what.slice(0, 20));
      const r = await call(`/_os/h/${name}/size`, { ...o, headers: { ...o.headers, authorization: `Bearer ${fresh.secret}` } });
      assert.equal(r.status, status, what);
      assert.equal(Object.keys(r.json).join(), "error", what);
    }
    const q = await newKey(name, "Query");
    const many = Array.from({ length: 51 }, (_, i) => `q${i}=1`).join("&");
    assert.equal((await call(`/_os/h/${name}/size?${many}`, { headers: withKey(q.secret) })).status, 400);
    assert.equal((await runs(name)).n, before, "the plugin never ran");
  });

  test("negative: a key is held to its per-minute limit (lowered for the test), and the plugin does not run when refused", async () => {
    const key = await newKey(name, "Rate");
    let refused: Pub | null = null;
    for (let i = 0; i < 25 && !refused; i++) {
      const r = await call(`/_os/h/${name}/rate`, { headers: withKey(key.secret) });
      if (r.status === 429) refused = r;
      else assert.equal(r.status, 201);
    }
    assert.ok(refused);
    assert.ok(Number(refused.headers["retry-after"]) >= 1);
    const before = (await runs(name)).n;
    assert.equal((await call(`/_os/h/${name}/rate`, { headers: withKey(key.secret) })).status, 429);
    assert.equal((await runs(name)).n, before);
  });

  test("a key's daily cap: 429, and one notice to the Owners that day", async () => {
    const key = await newKey(name, "Daily");
    assert.equal((await call(`/_os/h/${name}/day`, { headers: withKey(key.secret) })).status, 201);
    const day = Math.floor(Date.now() / 86400_000) * 86400_000;
    assert.equal((await k.post("/test/forms/counters/set", { key: `hkd:${key.id}`, windowStart: day, n: 5000 })).status, 200);
    const before = (await runs(name)).n;
    assert.equal((await call(`/_os/h/${name}/day`, { headers: withKey(key.secret) })).status, 429);
    assert.equal((await call(`/_os/h/${name}/day`, { headers: withKey(key.secret) })).status, 429);
    assert.equal((await runs(name)).n, before);
    const notices = ((await A.get("/notifications", owner)).body.notifications as { title: string }[]).filter((n) => n.title === `Calls to the plugin ${name} reached their daily limit`);
    assert.equal(notices.length, 1);
  });

  test("an Idempotency-Key repeat gets the stored answer without running the action again", async () => {
    const key = await newKey(name, "Idem");
    const before = (await runs(name)).n;
    const first = await call(`/_os/h/${name}/pay`, postJson(key.secret, { amount: 5 }, { "idempotency-key": "order-1" }));
    assert.equal(first.status, 201);
    assert.equal(first.json.got.idempotencyKey, "order-1");
    const again = await call(`/_os/h/${name}/pay`, postJson(key.secret, { amount: 5 }, { "idempotency-key": "order-1" }));
    assert.equal(again.status, 201);
    assert.equal(again.text, first.text);
    assert.equal(again.headers["idempotent-replayed"], "true");
    assert.equal((await runs(name)).n, before + 1, "ran once");
    const other = await call(`/_os/h/${name}/pay`, postJson(key.secret, { amount: 5 }, { "idempotency-key": "order-2" }));
    assert.equal(other.status, 201);
    assert.equal((await runs(name)).n, before + 2);
    // Another key's same Idempotency-Key is its own.
    const second = await newKey(name, "Idem 2");
    assert.equal((await call(`/_os/h/${name}/pay`, postJson(second.secret, { amount: 5 }, { "idempotency-key": "order-1" }))).headers["idempotent-replayed"], undefined);
    const long = await newKey(name, "Idem long");
    assert.equal((await call(`/_os/h/${name}/pay`, postJson(long.secret, {}, { "idempotency-key": "x".repeat(101) }))).status, 400);
  });

  test("negative: a repeat while the first call still runs is 409, and the action runs once", async () => {
    const key = await newKey(name, "Idem busy");
    const before = (await runs(name)).n;
    const first = call(`/_os/h/${name}/slow`, { headers: withKey(key.secret, { "idempotency-key": "busy-1" }) });
    await new Promise((r) => setTimeout(r, 400));
    const second = await call(`/_os/h/${name}/slow`, { headers: withKey(key.secret, { "idempotency-key": "busy-1" }) });
    assert.equal(second.status, 409);
    assert.deepEqual(second.json, { error: "in_progress" });
    assert.equal((await first).status, 504);
    // The timed-out action may still be running: a retry gets the kept 504
    // and never runs it a second time.
    const retry = await call(`/_os/h/${name}/slow`, { headers: withKey(key.secret, { "idempotency-key": "busy-1" }) });
    assert.equal(retry.status, 504);
    assert.deepEqual(retry.json, { error: "gateway_timeout" });
    assert.equal(retry.headers["idempotent-replayed"], "true");
    assert.equal((await runs(name)).n, before + 1);
  });

  test("multipart form fields reach the action as fields", async () => {
    const key = await newKey(name, "Multipart");
    const b = "----osboundary";
    const body = `--${b}\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n--${b}\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello\r\n--${b}--\r\n`;
    const r = await call(`/_os/h/${name}/mp`, { method: "POST", headers: withKey(key.secret, { "content-type": `multipart/form-data; boundary=${b}` }), body });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.json.got.contentType, "multipart/form-data");
    assert.deepEqual(r.json.got.body, { a: "1", note: "hello" });
  });
});

// ---------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------

describe("negative: a failing action leaks no detail", () => {
  let name: string;
  before(async () => {
    name = uniqueName();
    await install(hookBundle(name));
  });
  const cases: [string, number, string][] = [
    ["/throw", 502, "bad_gateway"],
    ["/bad", 502, "bad_gateway"],
    ["/extra", 502, "bad_gateway"],
    ["/big", 502, "bad_gateway"],
    ["/slow", 504, "gateway_timeout"],
  ];
  for (const [path, status, error] of cases) {
    test(`${path}: a fixed ${status}, the detail only in the plugin log`, async () => {
      const key = await newKey(name, path.slice(1));
      const r = await call(`/_os/h/${name}${path}`, { headers: withKey(key.secret) });
      assert.equal(r.status, status, r.text);
      assert.deepEqual(r.json, { error });
      assert.equal(r.headers["set-cookie"], undefined);
      assert.ok(!r.text.includes("zebra") && !r.text.includes(name), r.text);
      const log = (await A.get(`/plugins/${name}/log`, owner)).body.log as { kind: string; data: any; message: string }[];
      const line = log.find((l) => l.kind === "inbound.failed" && l.data.path === path);
      assert.ok(line, JSON.stringify(log));
      assert.equal(line.data.status, status);
      if (path === "/throw") assert.match(line.message, /zebra-7/);
    });
  }
  test("a failed call's 502 is kept for its Idempotency-Key: a retry never runs the action again", async () => {
    const key = await newKey(name, "retry");
    const before = (await runs(name)).n;
    assert.equal((await call(`/_os/h/${name}/throw`, { headers: withKey(key.secret, { "idempotency-key": "t-1" }) })).status, 502);
    const again = await call(`/_os/h/${name}/throw`, { headers: withKey(key.secret, { "idempotency-key": "t-1" }) });
    assert.equal(again.status, 502);
    assert.deepEqual(again.json, { error: "bad_gateway" });
    assert.equal(again.headers["idempotent-replayed"], "true");
    assert.equal((await runs(name)).n, before + 1);
  });

  test("negative: when the plugin cannot be reached, the call is 503 and its Idempotency-Key is released, never stuck at 409", async () => {
    await install(hookBundle(UNREACHABLE));
    const key = await newKey(UNREACHABLE, "down");
    for (let i = 0; i < 2; i++) {
      const r = await call(`/_os/h/${UNREACHABLE}/x`, { headers: withKey(key.secret, { "idempotency-key": "down-1" }) });
      assert.equal(r.status, 503, r.text);
      assert.deepEqual(r.json, { error: "unavailable" });
    }
    assert.equal((await runs(UNREACHABLE)).n, 0);
  });
});

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

describe("preview_plugin simulates a call from outside against the sandbox", () => {
  test("the answer the caller would get, and the failure as the caller sees it", async () => {
    const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "inbound-preview" }, owner);
    assert.equal(t.status, 201, JSON.stringify(t.body));
    const client = new Client({ name: "opensignoff-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
    const tool = async (name: string, args: Record<string, unknown>) => {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
      const text = r.content.map((c) => c.text).join("");
      let body: any = text;
      try {
        body = JSON.parse(text);
      } catch {}
      return { error: r.isError === true, body };
    };
    try {
      const pv = await tool("preview_plugin", { bundle: hookBundle(uniqueName(), { public: true }), inbound: { method: "POST", path: "/orders", query: { a: "1" }, body: { sku: "A1" } } });
      assert.equal(pv.error, false, JSON.stringify(pv.body));
      assert.equal(pv.body.inbound.status, 201);
      const got = pv.body.inbound.body.value.got;
      assert.equal(got.path, "/orders");
      assert.deepEqual(got.body, { sku: "A1" });
      assert.deepEqual(got.auth, { kind: "key", label: "preview" });
      assert.equal(pv.body.inbound.body.value.origin, "inbound");
      const pub = await tool("preview_call_action", { previewId: pv.body.previewId, inbound: { method: "GET", path: "/x", auth: "public", origin: SITE } });
      assert.deepEqual(pub.body.inbound.body.value.got.auth, { kind: "public", origin: SITE });
      // Issue #368: a simulated call without a key loses its token and
      // honeypot, as a real one does; a key call keeps what it sent.
      const stripped = await tool("preview_call_action", { previewId: pv.body.previewId, inbound: { method: "POST", path: "/x", query: { a: "1", _os_t: "t" }, body: { email: "a@example.com", _os_t: "t", _os_hp: "" }, auth: "public", origin: SITE } });
      assert.deepEqual(stripped.body.inbound.body.value.got.body, { email: "a@example.com" });
      assert.deepEqual(stripped.body.inbound.body.value.got.query, { a: "1" });
      const keyedPreview = await tool("preview_call_action", { previewId: pv.body.previewId, inbound: { method: "POST", path: "/x", body: { _os_t: "t" } } });
      assert.deepEqual(keyedPreview.body.inbound.body.value.got.body, { _os_t: "t" });
      const thrown = await tool("preview_call_action", { previewId: pv.body.previewId, inbound: { path: "/throw" } });
      assert.equal(thrown.body.inbound.status, 502);
      assert.deepEqual(thrown.body.inbound.body, { error: "bad_gateway" });
      assert.match(thrown.body.inbound.logged.text, /zebra-7/);
      const direct = await tool("preview_call_action", { previewId: pv.body.previewId, action: "hook", input: {} });
      assert.equal(direct.error, true, "the inbound action is not run as an ordinary action");
      const both = await tool("preview_call_action", { previewId: pv.body.previewId, action: "runs", inbound: { path: "/" } });
      assert.equal(both.error, true);
    } finally {
      await client.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Daily caps for calls without a key, and for the deploy. Last in the file:
// the deploy cap refuses every later call.
// ---------------------------------------------------------------------------

// Issue #361: the site's own server code, in the same deploy, calls the
// inbound action in-process through callInbound, without a key.
type SameDeploy = { status: number; body: any; headers: Record<string, string> };
async function sameDeploy(plugin: string, path: string, body?: unknown, options: { method?: "GET" | "POST"; idempotencyKey?: string } = {}, embedded = false, visitor?: string): Promise<SameDeploy> {
  const r = await k.post("/test/inbound/same-deploy", { plugin, path, body, options, embedded, visitor });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

describe("a call from code in the same deploy (issue #361)", () => {
  let name: string;
  let key: { id: string; secret: string };
  before(async () => {
    name = uniqueName();
    await install(hookBundle(name, { public: true }));
    key = await newKey(name);
  });

  test("needs no key and gets the answer a key call gets, through the embedded package and the kernel alike", async () => {
    const keyed = await call(`/_os/h/${name}/orders/new?ref=spring`, postJson(key.secret, { item: "A1" }));
    assert.equal(keyed.status, 201, keyed.text);
    for (const embedded of [false, true]) {
      const r = await sameDeploy(name, "/orders/new?ref=spring", { item: "A1" }, {}, embedded);
      assert.equal(r.status, 201, JSON.stringify(r));
      assert.equal(r.headers["content-type"], "application/json; charset=utf-8");
      // The same answer, but for who the kernel let in and the client.
      const { auth, client, ...rest } = r.body.got;
      const { auth: keyedAuth, client: _c, ...keyedRest } = keyed.json.got;
      assert.deepEqual(rest, keyedRest);
      assert.deepEqual(keyedAuth, { kind: "key", label: "Website" });
      assert.deepEqual(auth, { kind: "key", label: "same-deploy" }, "a key call to the plugin, so it gets the receipt");
      assert.equal(client, null, "no visitor request given");
      assert.equal(r.body.origin, "inbound");
      assert.equal(r.body.actor, null);
      assert.deepEqual(r.body.env, keyed.json.env, "only the plugin's own scopes");
    }
    const g = await sameDeploy(name, "", undefined, { method: "GET" });
    assert.equal(g.status, 201);
    assert.equal(g.body.got.method, "GET");
    assert.equal(g.body.got.path, "/");
    assert.equal(g.body.got.body, null);
    const teapot = await sameDeploy(name, "/teapot");
    assert.equal(teapot.status, 418);
    assert.deepEqual(teapot.body, { error: "no" });
  });

  test("is in the plugin log as via same-deploy, without a key and never the body", async () => {
    await sameDeploy(name, "/logged-site", { secretWord: "quince" });
    const log = (await A.get(`/plugins/${name}/log`, owner)).body.log as { kind: string; message: string; data: any }[];
    const line = log.find((l) => l.kind === "inbound.call" && l.data.path === "/logged-site");
    assert.ok(line, JSON.stringify(log));
    assert.equal(line.data.via, "same-deploy");
    assert.equal(line.data.key, undefined);
    assert.equal(line.data.status, 201);
    assert.match(line.message, /same deploy/);
    assert.ok(!JSON.stringify(log).includes("quince"), "the body is never logged");
  });

  test("an idempotency key: a repeat gets the stored answer and the action runs once; a key's same idempotency key is its own", async () => {
    const before = (await runs(name)).n;
    const first = await sameDeploy(name, "/pay", { amount: 5 }, { idempotencyKey: "site-order-1" });
    assert.equal(first.status, 201);
    assert.equal(first.body.got.idempotencyKey, "site-order-1");
    const again = await sameDeploy(name, "/pay", { amount: 5 }, { idempotencyKey: "site-order-1" }, true);
    assert.equal(again.status, 201);
    assert.deepEqual(again.body, first.body);
    assert.equal(again.headers["idempotent-replayed"], "true");
    assert.equal((await runs(name)).n, before + 1, "ran once");
    const keyed = await call(`/_os/h/${name}/pay`, postJson(key.secret, { amount: 5 }, { "idempotency-key": "site-order-1" }));
    assert.equal(keyed.status, 201);
    assert.equal(keyed.headers["idempotent-replayed"], undefined);
    for (const bad of ["x".repeat(101), "", "line\nbreak", "café"]) assert.equal((await sameDeploy(name, "/pay", {}, { idempotencyKey: bad })).status, 400, JSON.stringify(bad));
    assert.equal((await runs(name)).n, before + 2, "a refused idempotency key runs nothing");
  });

  test("a path without its leading slash is the same address", async () => {
    const r = await sameDeploy(name, "contact-form?ref=footer", { a: 1 });
    assert.equal(r.status, 201, JSON.stringify(r));
    assert.equal(r.body.got.path, "/contact-form");
    assert.deepEqual(r.body.got.query, { ref: "footer" });
  });

  test("negative: an Owner cannot name a key same-deploy", async () => {
    for (const label of ["same-deploy", "Same-Deploy"]) {
      const r = await A.post(`/plugins/${name}/inbound/keys`, { label }, owner);
      assert.equal(r.status, 400, JSON.stringify(r.body));
    }
  });

  test("negative: the request's bounds, the address and an undeclared or unknown plugin still refuse, and nothing runs", async () => {
    const before = (await runs(name)).n;
    let deep: unknown = "x";
    for (let i = 0; i < 10; i++) deep = { d: deep };
    const wide = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, "v"]));
    const cases: [string, Promise<SameDeploy>, number][] = [
      ["over 16 KiB", sameDeploy(name, "/size", { a: "x".repeat(17000) }), 413],
      ["51 names", sameDeploy(name, "/size", wide), 400],
      ["too deep", sameDeploy(name, "/size", deep), 400],
      ["51 query names", sameDeploy(name, `/size?${Array.from({ length: 51 }, (_, i) => `q${i}=1`).join("&")}`), 400],
      ["a path that leaves the plugin", sameDeploy(name, "/../other"), 404],
      ["a path without a slash that leaves the plugin", sameDeploy(name, "../other"), 404],
      ["an invalid plugin name", sameDeploy("Not A Name", "/x"), 404],
      ["not installed", sameDeploy(uniqueName(), "/x"), 404],
      ["PUT", sameDeploy(name, "/x", null, { method: "PUT" as "GET" }), 405],
    ];
    for (const [what, p, status] of cases) {
      const r = await p;
      assert.equal(r.status, status, what);
      assert.equal(Object.keys(r.body).join(), "error", what);
    }
    assert.equal((await runs(name)).n, before, "the plugin never ran");
    // A plugin that declares no inbound action cannot be reached this way either.
    const plain = uniqueName();
    await install(hookBundle(plain, { inbound: false, scope: false }));
    assert.equal((await sameDeploy(plain, "/x")).status, 404);
    assert.equal((await runs(plain)).n, 0);
  });

  test("negative: its own limits refuse before the plugin runs, a key's calls are not counted against them, and the daily cap tells the Owners once", async () => {
    const own = uniqueName();
    await install(hookBundle(own));
    const ownKey = await newKey(own);
    let refused: SameDeploy | null = null;
    for (let i = 0; i < 3 && !refused; i++) {
      assert.equal((await sameDeploy(own, "/m")).status, 201);
      const minute = Math.floor(Date.now() / 60_000) * 60_000;
      assert.equal((await k.post("/test/forms/counters/set", { key: `hsm:${own}`, windowStart: minute, n: 300 })).status, 200);
      const r = await sameDeploy(own, "/m");
      if (r.status === 429) refused = r;
    }
    assert.ok(refused, "300 a minute");
    assert.deepEqual(refused.body, { error: "rate_limited" });
    assert.ok(Number(refused.headers["retry-after"]) >= 1);
    const before = (await runs(own)).n;
    assert.equal((await call(`/_os/h/${own}/m`, { headers: withKey(ownKey.secret) })).status, 201, "a key has its own bucket");
    assert.equal((await runs(own)).n, before + 1);

    const daily = uniqueName();
    await install(hookBundle(daily));
    assert.equal((await sameDeploy(daily, "/d")).status, 201);
    const day = Math.floor(Date.now() / 86400_000) * 86400_000;
    assert.equal((await k.post("/test/forms/counters/set", { key: `hsd:${daily}`, windowStart: day, n: 20000 })).status, 200);
    const n = (await runs(daily)).n;
    assert.equal((await sameDeploy(daily, "/d")).status, 429);
    assert.equal((await sameDeploy(daily, "/d")).status, 429);
    assert.equal((await runs(daily)).n, n);
    const notices = ((await A.get("/notifications", owner)).body.notifications as { title: string; body: string }[]).filter((x) => x.title === `Calls to the plugin ${daily} reached their daily limit`);
    assert.equal(notices.length, 1);
    assert.match(notices[0].body, /your site's own code/);
  });

  test("with the visitor's request: the plugin gets client, and one visitor flooding is refused while another still gets through", async () => {
    const site = uniqueName();
    await install(hookBundle(site));
    const a = "198.51.100.80";
    const b = "198.51.100.81";
    const first = await sameDeploy(site, "/v", {}, {}, false, a);
    assert.equal(first.status, 201, JSON.stringify(first));
    assert.match(first.body.got.client, /^[0-9a-f]{32}$/, "an HMAC of the visitor's address");
    assert.ok(!JSON.stringify(first.body).includes(a), "never the address");
    const viaPackage = await sameDeploy(site, "/v", {}, {}, true, b);
    assert.match(viaPackage.body.got.client, /^[0-9a-f]{32}$/);
    assert.notEqual(viaPackage.body.got.client, first.body.got.client, "each visitor their own");
    // At most 2 a minute per visitor (lowered for the test): the flood is
    // refused before the plugin runs, another visitor still gets in.
    let refused: SameDeploy | null = null;
    for (let i = 0; i < 6 && !refused; i++) {
      const r = await sameDeploy(site, "/v", {}, {}, false, a);
      if (r.status === 429) refused = r;
      else assert.equal(r.status, 201);
    }
    assert.ok(refused, "the visitor is held to their own limit");
    assert.deepEqual(refused.body, { error: "rate_limited" });
    assert.ok(Number(refused.headers["retry-after"]) >= 1);
    const before = (await runs(site)).n;
    assert.equal((await sameDeploy(site, "/v", {}, {}, false, a)).status, 429);
    assert.equal((await runs(site)).n, before);
    const other = await sameDeploy(site, "/v", {}, {}, false, "198.51.100.82");
    assert.equal(other.status, 201, "another visitor still gets through");
    assert.equal((await runs(site)).n, before + 1);
  });

  test("negative: no header on /_os/h/ turns on the no-key path: forged headers still need a key, and the plugin does not run", async () => {
    const before = (await runs(name)).n;
    const forged: [string, Record<string, string>][] = [
      ["no headers", {}],
      ["the deploy's own origin", { origin: ORIGIN }],
      ["the deploy's own host", { host: "example.com", "x-forwarded-host": "example.com" }],
      ["a loopback address", { "cf-connecting-ip": "127.0.0.1", "x-forwarded-for": "127.0.0.1", "x-real-ip": "127.0.0.1" }],
      ["a same-origin fetch", { "sec-fetch-site": "same-origin", "sec-fetch-mode": "same-origin", referer: `${ORIGIN}/contact` }],
      ["a worker marker", { "cf-worker": "example.com", "cf-ew-via": "15" }],
      ["a made-up switch", { "x-opensignoff-via": "same-deploy", "x-same-deploy": "1", "x-os-inbound": "same-deploy", via: "same-deploy" }],
      ["a cookie", { cookie: "os_session=anything; same-deploy=1" }],
      ["an empty bearer", { authorization: "Bearer " }],
      ["a same-deploy bearer", { authorization: "Bearer same-deploy" }],
    ];
    for (const [what, headers] of forged) {
      const r = await call(`/_os/h/${name}/forged`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{}" });
      assert.equal(r.status, 401, what);
      assert.deepEqual(r.json, { error: "unauthorized" }, what);
    }
    assert.equal((await runs(name)).n, before, "the plugin never ran");
    // With calls without a key on, the site's own origin is a public call,
    // never a key call.
    assert.equal((await A.post(`/plugins/${name}/inbound/public`, { enabled: true, origins: [ORIGIN] }, owner)).status, 200);
    const pub = await call(`/_os/h/${name}/forged`, { method: "POST", headers: { origin: ORIGIN, "x-opensignoff-via": "same-deploy", "content-type": "application/json" }, body: await withToken(`/_os/h/${name}/forged`) });
    assert.equal(pub.status, 201, pub.text);
    assert.deepEqual(pub.json.got.auth, { kind: "public", origin: ORIGIN });
    assert.equal((await A.post(`/plugins/${name}/inbound/public`, { enabled: false, origins: [ORIGIN] }, owner)).status, 200);
  });
});

describe("negative: the daily caps refuse before the plugin runs", () => {
  const day = () => Math.floor(Date.now() / 86400_000) * 86400_000;
  test("calls without a key: 1,000 a day per plugin", async () => {
    const name = uniqueName();
    await install(hookBundle(name, { public: true }));
    assert.equal((await A.post(`/plugins/${name}/inbound/public`, { enabled: true, origins: [SITE] }, owner)).status, 200);
    const pub = async () => call(`/_os/h/${name}/d`, { method: "POST", headers: { origin: SITE, "cf-connecting-ip": "198.51.100.60", "content-type": "application/json" }, body: await withToken(`/_os/h/${name}/d`) });
    assert.equal((await pub()).status, 201);
    assert.equal((await k.post("/test/forms/counters/set", { key: `hpd:${name}`, windowStart: day(), n: 1000 })).status, 200);
    const before = (await runs(name)).n;
    const r = await pub();
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers["retry-after"]) >= 1);
    assert.equal((await runs(name)).n, before);
  });
  test("the front gate: a flood of wrong keys from one client turns to 429 before any key check, and other clients still get in", async () => {
    const name = uniqueName();
    await install(hookBundle(name));
    const key = await newKey(name);
    const wrong = { authorization: "Bearer osk_0123456789abcdef_" + "A".repeat(43), "cf-connecting-ip": "198.51.100.70" };
    // The local gate counts in windows of one wall-clock minute (miniflare's
    // rate limiter, the same as Cloudflare's fixed windows), and no clock can
    // be given to it. A flood that crosses a minute starts a new count, so
    // it starts with at least 30 s of its minute left.
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 30_000) await new Promise((r) => setTimeout(r, left + 50));
    const started = Date.now();
    let gated: Pub | null = null;
    let letThrough = 0;
    for (let i = 0; i < 200 && !gated; i++) {
      const r = await call(`/_os/h/${name}/x`, { headers: wrong });
      if (r.status === 429) gated = r;
      else {
        assert.equal(r.status, 401);
        letThrough++;
      }
    }
    assert.ok(Date.now() - started < 30_000, "the flood stayed in one minute");
    assert.ok(gated, "the gate refuses within 200 calls");
    assert.equal(letThrough, 120, "the gate lets exactly its limit (120 a minute) through, then refuses");
    assert.deepEqual(gated.json, { error: "rate_limited" });
    assert.equal(gated.headers["retry-after"], "60");
    // The right key from the same client is gated too; from another client it works.
    assert.equal((await call(`/_os/h/${name}/x`, { headers: withKey(key.secret, { "cf-connecting-ip": "198.51.100.70" }) })).status, 429);
    assert.equal((await call(`/_os/h/${name}/x`, { headers: withKey(key.secret, { "cf-connecting-ip": "198.51.100.71" }) })).status, 201);
  });
  test("the deploy-wide cap refuses a key call too", async () => {
    const name = uniqueName();
    await install(hookBundle(name));
    const key = await newKey(name);
    assert.equal((await call(`/_os/h/${name}/d`, { headers: withKey(key.secret) })).status, 201);
    assert.equal((await k.post("/test/forms/counters/set", { key: "hdd:all", windowStart: day(), n: 20000 })).status, 200);
    const before = (await runs(name)).n;
    const r = await call(`/_os/h/${name}/d`, { headers: withKey(key.secret) });
    assert.equal(r.status, 429);
    assert.deepEqual(r.json, { error: "rate_limited" });
    assert.equal((await runs(name)).n, before);
  });
});
