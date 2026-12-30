// Issue #375: sign-in through a provider, in the Worker, through the kernel
// API: an Owner adds a provider, the sign-in page lists it, the start route
// sets the flow's cookie and answers the provider's address, and the callback
// redirects to the app with a session (or with one plain refusal). The
// provider is a stand-in OpenID Connect issuer on a local port, reached
// through the test-only TEST_HTTP_ORIGINS. scripts/signin.unit.test.ts covers
// every check of the flow in Node.
import assert from "node:assert/strict";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { startKernel, TEST_SECRETS, type Started } from "./harness.ts";
import { api, type Session } from "./kit.ts";

const ISSUER = "https://id.example.com";
const CLIENT = "client-one";
let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let server: Server;
let keys: CryptoKeyPair;
let nonce = "";
let claims: (nonce: string) => Record<string, unknown>;
const tokenForms: URLSearchParams[] = [];

const b64url = (b: Uint8Array | string) => Buffer.from(b).toString("base64url");

// A request with the headers a browser sends. Node's fetch sets
// Sec-Fetch-Mode to "cors" whatever is passed, so this goes through
// node:http, which sends them as given.
function browse(method: string, path: string, headers: Record<string, string>): Promise<{ status: number; body: any; headers: Headers }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(new URL(path, k.url), { method, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () => {
        const h = new Headers();
        for (const [name, value] of Object.entries(res.headers)) for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) h.append(name, v);
        let body: unknown = text;
        try {
          body = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode!, body, headers: h });
      });
    });
    req.on("error", reject);
    req.end();
  });
}
async function idToken(c: Record<string, unknown>): Promise<string> {
  const h = b64url(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT" }));
  const p = b64url(JSON.stringify(c));
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(`${h}.${p}`)));
  return `${h}.${p}.${b64url(sig)}`;
}

before(async () => {
  keys = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "k1", use: "sig" };
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", async () => {
      const send = (v: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(v));
      };
      if (req.url === "/.well-known/openid-configuration") return send({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/keys` });
      if (req.url === "/keys") return send({ keys: [jwk] });
      if (req.url === "/token") {
        tokenForms.push(new URLSearchParams(body));
        return send({ access_token: "at", token_type: "Bearer", id_token: await idToken(claims(nonce)) });
      }
      send({ error: "not_found" }, 404);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  k = await startKernel({ vars: { TEST_HTTP_ORIGINS: JSON.stringify({ "id.example.com": origin }) } });
  A = api(k);
  owner = await A.setup();
  claims = (n) => ({ iss: ISSUER, aud: CLIENT, sub: "sub-1", email: "member@example.test", email_verified: true, nonce: n, exp: Math.floor(Date.now() / 1000) + 300, iat: Math.floor(Date.now() / 1000) });
});

after(async () => {
  await k?.stop();
  await new Promise((r) => server?.close(r));
});

const cookieOf = (r: { headers: Headers }, name: string) =>
  r.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .find((c) => c.startsWith(`${name}=`)) ?? null;

// Starts a sign-in (or another flow through `path` and `session`), then
// comes back through the callback as the browser would.
async function through(start: { path: string; body?: unknown; session?: Session }, tamper: (p: URLSearchParams) => void = () => {}) {
  const s = await A.call("POST", start.path, { body: start.body ?? {}, session: start.session });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  const flow = cookieOf(s, "__Host-os_signin");
  assert.ok(flow);
  assert.match(s.headers.get("set-cookie")!, /HttpOnly; Secure; SameSite=Lax; Max-Age=600/);
  const url = new URL(s.body.url);
  nonce = url.searchParams.get("nonce")!;
  const back = new URL(url.searchParams.get("redirect_uri")!);
  const params = new URLSearchParams({ code: "the-code", state: url.searchParams.get("state")! });
  tamper(params);
  // As a browser comes back from the provider's site: a cross-site,
  // top-level navigation (issue #374's Sec-Fetch-Site check lets exactly this
  // through to the callback).
  const cb = await browse("GET", `${back.pathname}?${params}`, { cookie: flow, "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" });
  return { start: s, url, cb };
}

describe("sign-in through a provider, in the Worker", () => {
  test("an Owner adds a provider; its secret is never sent back; the sign-in page lists it", async () => {
    const add = await A.post("/settings/signin/providers", { id: "example", label: "Example ID", config: { kind: "oidc", issuer: ISSUER }, clientId: CLIENT, clientSecret: "the-secret", trustEmails: true }, owner);
    assert.equal(add.status, 201, JSON.stringify(add.body));
    assert.equal(add.body.provider.callbackUrl, `${k.url.origin}/api/signin/example/callback`);
    const settings = await A.get("/settings/signin", owner);
    assert.equal(settings.status, 200);
    assert.ok(!JSON.stringify(settings.body).includes("the-secret"));
    assert.ok(settings.body.presets.some((p: { id: string }) => p.id === "github"));
    assert.equal(settings.body.callbackPattern, `${k.url.origin}/api/signin/{id}/callback`);
    // With password sign-in off, nobody linked yet would have a way in.
    assert.deepEqual(settings.body.strandedIfOff.map((u: { email: string }) => u.email), ["owner@example.test"]);
    const page = await A.get("/signin/providers");
    assert.deepEqual(page.body, { passwords: true, providers: [{ id: "example", label: "Example ID" }] });
  });

  test("a confirmed email signs the invited person in: a session and a redirect to the app", async () => {
    const member = await A.addUser(owner, "staff", "member@example.test");
    const r = await through({ path: "/signin/example/start" });
    assert.equal(r.url.origin + r.url.pathname, `${ISSUER}/authorize`);
    assert.equal(r.cb.status, 303);
    assert.equal(r.cb.headers.get("location"), "/#/");
    const session = cookieOf(r.cb, "__Host-os_session");
    assert.ok(session);
    assert.match(r.cb.headers.getSetCookie().find((c) => c.startsWith("__Host-os_signin="))!, /Max-Age=0/);
    const me = await A.get("/me", { cookie: session!, user: member.user });
    assert.equal(me.body.user.id, member.user.id);
    // The PKCE verifier and the app's own callback reached the token address.
    const form = tokenForms.at(-1)!;
    assert.equal(form.get("redirect_uri"), `${k.url.origin}/api/signin/example/callback`);
    assert.ok(form.get("code_verifier"));
  });

  test("issue #409: a sign-in started from the consent page comes back to it; any other next is ignored", async () => {
    const handle = "h".repeat(24);
    const ok = await through({ path: "/signin/example/start", body: { next: `authorize/${handle}` } });
    assert.equal(ok.cb.headers.get("location"), `/#/authorize/${handle}`);
    assert.ok(cookieOf(ok.cb, "__Host-os_session"));
    // Never an open redirect or another page: anything but a consent handle is dropped.
    for (const next of ["//evil.example.com", "https://evil.example.com/", "authorize/short", "authorize/../team", `authorize/${handle}/x`, "profile", 7]) {
      const r = await through({ path: "/signin/example/start", body: { next } });
      assert.equal(r.cb.headers.get("location"), "/#/", String(next));
    }
  });

  test("negative: a wrong state, no cookie, a replay and an unknown person all come back to the same refusal", async () => {
    const wrong = await through({ path: "/signin/example/start" }, (p) => p.set("state", "nope"));
    assert.equal(wrong.cb.headers.get("location"), "/#/sign-in/refused");
    assert.equal(cookieOf(wrong.cb, "__Host-os_session"), null);
    const ok = await through({ path: "/signin/example/start" });
    assert.equal(ok.cb.headers.get("location"), "/#/");
    const replay = await k.request("GET", `/api/signin/example/callback?${new URLSearchParams({ code: "the-code", state: ok.url.searchParams.get("state")! })}`, { headers: { cookie: cookieOf(ok.start, "__Host-os_signin")! } });
    assert.equal(replay.headers.get("location"), "/#/sign-in/refused");
    const none = await k.request("GET", "/api/signin/example/callback?code=c&state=s");
    assert.equal(none.headers.get("location"), "/#/sign-in/refused");
    // Opened without a design (/?plain), it comes back without one.
    const plain = await k.request("GET", "/api/signin/example/callback?code=c&state=s", { headers: { cookie: "os_plain=1" } });
    assert.equal(plain.headers.get("location"), "/?plain#/sign-in/refused");
    // From another site, only a top-level navigation reaches the callback:
    // a fetch, an image or a frame is refused like any other /api request.
    for (const mode of ["cors", "no-cors", "nested-navigate"]) {
      const r = await browse("GET", "/api/signin/example/callback?code=c&state=s", { cookie: cookieOf(ok.start, "__Host-os_signin")!, "sec-fetch-site": "cross-site", "sec-fetch-mode": mode });
      assert.equal(r.status, 403, mode);
      assert.equal(r.body.error.code, "csrf.site", mode);
    }
    const posted = await browse("POST", "/api/signin/example/callback", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" });
    assert.equal(posted.status, 403, "only a GET");
    const before = claims;
    claims = (n) => ({ ...before(n), sub: "stranger", email: "stranger@example.test" });
    const stranger = await through({ path: "/signin/example/start" });
    claims = before;
    assert.equal(stranger.cb.headers.get("location"), "/#/sign-in/refused");
  });

  test("Profile: link, then the account signs in whatever its email; the last way in cannot be removed while passwords are off", async () => {
    const before = claims;
    claims = (n) => ({ ...before(n), sub: "owner-sub", email: "else@example.test", email_verified: false });
    const link = await through({ path: "/me/signin/example/link", session: owner });
    assert.equal(link.cb.headers.get("location"), "/#/profile/linked");
    assert.equal(cookieOf(link.cb, "__Host-os_session"), null, "a link makes no new session");
    const mine = await A.get("/me/signin", owner);
    assert.deepEqual(mine.body.logins.map((l: { providerId: string }) => l.providerId), ["example"]);
    const signin = await through({ path: "/signin/example/start" });
    assert.equal(signin.cb.headers.get("location"), "/#/");
    // Passwords off: every Owner (one here) has a link.
    assert.equal((await A.post("/settings/signin/passwords", { on: false }, owner)).status, 200);
    const pw = await A.post("/login", { email: "owner@example.test", password: "owner-password-1" });
    assert.equal(pw.status, 403);
    assert.equal(pw.body.error.code, "auth.passwords_off");
    const unlink = await A.call("DELETE", "/me/signin/example", { session: owner });
    assert.equal(unlink.status, 409);
    const off = await A.post("/settings/signin/providers/example", { enabled: false }, owner);
    assert.equal(off.status, 409);
    // SETUP_TOKEN recovery: a new password, and passwords are on again.
    const rec = await A.post("/signin/recover", { token: TEST_SECRETS.SETUP_TOKEN, email: "owner@example.test", password: "a recovered password" });
    assert.equal(rec.status, 200, JSON.stringify(rec.body));
    assert.ok(cookieOf(rec, "__Host-os_session"));
    // Recovery ended every other session of the Owner and removed their link.
    assert.equal((await A.get("/me", owner)).status, 401);
    owner = { cookie: cookieOf(rec, "__Host-os_session")!, user: owner.user };
    assert.deepEqual((await A.get("/me/signin", owner)).body.logins, []);
    // Activity has a line for it, naming no person and no plugin.
    const line = (await A.get("/activity", owner)).body.activity.find((e: { title: string }) => e.title === "An Owner's sign-in was reset with the setup token");
    assert.equal(line?.plugin, null);
    assert.equal(line?.state, "done");
    assert.equal((await A.post("/login", { email: "owner@example.test", password: "a recovered password" })).status, 200);
    claims = before;
  });

  test("an invite accepted through a provider", async () => {
    const inv = await A.post("/users", { email: "joiner@example.test", name: "Joiner", role: "marketer" }, owner);
    const before = claims;
    claims = (n) => ({ ...before(n), sub: "joiner-sub", email: "joiner-personal@example.test" });
    const r = await through({ path: "/signin/example/start", body: { purpose: "invite", inviteToken: inv.body.inviteToken } });
    claims = before;
    assert.equal(r.cb.headers.get("location"), "/#/");
    const session = cookieOf(r.cb, "__Host-os_session")!;
    const me = await A.get("/me", { cookie: session, user: inv.body.user });
    assert.equal(me.body.user.email, "joiner@example.test");
    assert.equal(me.body.user.active, true);
  });
});
