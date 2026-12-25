// Issue #375: sign-in with outside providers (worker/kernel/signin.ts), in
// Node on the node:sqlite stand-in for D1 with fetch replaced by fake
// providers: an OpenID Connect issuer with its discovery, keys and token
// address, and a plain OAuth 2.0 provider shaped like GitHub's (an account
// details address and a list of emails). scripts/signin.test.ts runs the
// routes and the redirects in a Worker.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { acceptInvite, beginAttempt, checkLogin, createSession, disableUser, dropLoginsExcept, getUser, inviteUser, ipGroup, LOGIN_MAX_PER_EMAIL, LOGIN_MAX_PER_IP, moveLogins, reissueInvite, sessionUser, setupOwner, type User } from "../worker/kernel/identity.ts";
import { createMcpGrant, createMcpToken, mcpTokenUser, setMcpTokenMayBuild, tokenRowUser } from "../worker/kernel/mcp-tokens.ts";
import { listNotifications } from "../worker/kernel/team.ts";
import {
  addProvider,
  checkConfig,
  enabledProviders,
  finishFlow,
  forgetProviderCache,
  listProviders,
  myLogins,
  sealFlow,
  PRESETS,
  providersAvailable,
  recover,
  removeProvider,
  setPasswords,
  SigninInputError,
  START_MAX_PER_IP,
  strandedIfPasswordsOff,
  startFlow,
  unlink,
  updateProvider,
  type Purpose,
} from "../worker/kernel/signin.ts";
import { readSecret } from "../worker/kernel/vault.ts";
import { fakeD1 } from "./fake-d1.ts";

const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 3)).toString("base64");
const SETUP = "setup-token-for-tests";
const APP = "https://app.example.com";
const ISSUER = "https://id.example.com";
const CLIENT = "client-one";
const realFetch = globalThis.fetch;

const b64url = (b: Uint8Array | string) => Buffer.from(b).toString("base64url");

type Keys = { kid: string; pair: CryptoKeyPair };
async function rsaKeys(kid: string): Promise<Keys> {
  const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return { kid, pair };
}
async function ecKeys(kid: string): Promise<Keys> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return { kid, pair };
}
async function jwt(keys: Keys, claims: Record<string, unknown>, header: Record<string, unknown> = {}): Promise<string> {
  const ec = keys.pair.privateKey.algorithm.name === "ECDSA";
  const h = b64url(JSON.stringify({ alg: ec ? "ES256" : "RS256", kid: keys.kid, typ: "JWT", ...header }));
  const p = b64url(JSON.stringify(claims));
  // ECDSA in WebCrypto gives r and s side by side, as JWS (RFC 7518 3.4) wants.
  const sig = new Uint8Array(await crypto.subtle.sign(ec ? { name: "ECDSA", hash: "SHA-256" } : "RSASSA-PKCS1-v1_5", keys.pair.privateKey, new TextEncoder().encode(`${h}.${p}`)));
  return `${h}.${p}.${b64url(sig)}`;
}
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

// The fake providers. `idClaims` and `signWith` shape the next ID token;
// `gitUser` and `gitEmails` the OAuth 2.0 provider's answers. Every call is
// recorded.
type Fake = {
  calls: { url: string; body: string; headers: Headers }[];
  idClaims: (nonce: string) => Record<string, unknown>;
  idHeader: Record<string, unknown>;
  signWith: Keys;
  published: Keys[];
  lastNonce: string;
  gitUser: Record<string, unknown>;
  gitEmails: unknown[];
};
let fake: Fake;
let good: Keys;
let other: Keys;

function install() {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = typeof init?.body === "string" ? init.body : "";
    fake.calls.push({ url: url.toString(), body, headers: new Headers(init?.headers) });
    if (url.origin === ISSUER) {
      if (url.pathname === "/.well-known/openid-configuration")
        return json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/keys` });
      if (url.pathname === "/keys") return json({ keys: await Promise.all(fake.published.map(async (k) => ({ ...(await crypto.subtle.exportKey("jwk", k.pair.publicKey)), kid: k.kid, use: "sig" }))) });
      if (url.pathname === "/token") {
        const form = new URLSearchParams(body);
        if (form.get("code") === "bad-code") return json({ error: "invalid_grant" }, 400);
        return json({ access_token: "at-1", token_type: "Bearer", id_token: await jwt(fake.signWith, fake.idClaims(fake.lastNonce), fake.idHeader) });
      }
    }
    if (url.origin === "https://git.example.com") {
      if (url.pathname === "/login/oauth/access_token") return json({ access_token: "gho-1", token_type: "bearer" });
      if (url.pathname === "/user") return json(fake.gitUser);
      if (url.pathname === "/user/emails") return json(fake.gitEmails);
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

let env: any;
let owner: User;
beforeEach(async () => {
  forgetProviderCache();
  good ??= await rsaKeys("k1");
  other ??= await rsaKeys("k2");
  fake = {
    calls: [],
    idClaims: (nonce) => ({ iss: ISSUER, aud: CLIENT, sub: "sub-1", email: "staff@example.com", email_verified: true, nonce, exp: Math.floor(Date.now() / 1000) + 300, iat: Math.floor(Date.now() / 1000) }),
    idHeader: {},
    signWith: good,
    published: [good],
    lastNonce: "",
    gitUser: { id: 4242, login: "someone" },
    gitEmails: [
      { email: "nobody@example.com", verified: false, primary: true },
      { email: "staff@example.com", verified: true, primary: false },
    ],
  };
  install();
  env = { DB: fakeD1(), VAULT_KEY: KEY, SETUP_TOKEN: SETUP, APP_HOST: "app.example.com" };
  const r = await setupOwner(env, { token: SETUP, email: "owner@example.com", name: "Owner", password: "owner password 1" });
  assert.ok(r.ok);
  owner = r.user;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const PASSWORD = "a long password 1";
async function member(email: string, role: "owner" | "marketer" | "staff" = "staff", join = true): Promise<{ user: User; inviteToken: string }> {
  const inv = await inviteUser(env, { email, name: email, role });
  assert.ok(inv.ok);
  if (!join) return { user: inv.user, inviteToken: inv.inviteToken };
  const a = await acceptInvite(env, { token: inv.inviteToken, password: PASSWORD });
  assert.ok(a.ok);
  return { user: a.user, inviteToken: inv.inviteToken };
}

const oidc = (trustEmails = true) => addProvider(env, owner, { label: "Example ID", config: { kind: "oidc", issuer: ISSUER }, clientId: CLIENT, clientSecret: "the-secret", trustEmails });
const github = () => addProvider(env, owner, { label: "Git", config: { ...PRESETS.find((p) => p.id === "github")!.config, authorizeUrl: "https://git.example.com/login/oauth/authorize", tokenUrl: "https://git.example.com/login/oauth/access_token", userUrl: "https://git.example.com/user", emailsUrl: "https://git.example.com/user/emails" }, clientId: "gh-client", clientSecret: "gh-secret", trustEmails: true });

// Starts a flow and comes back through the callback. `tamper` changes what
// comes back.
async function through(providerId: string, purpose: Purpose = "signin", o: { userId?: string; inviteToken?: string; tamper?: (p: URLSearchParams) => void; flowId?: (id: string) => string | null; ip?: string } = {}) {
  const s = await startFlow(env, { providerId, purpose, from: APP, userId: o.userId, inviteToken: o.inviteToken });
  assert.ok(s.ok, JSON.stringify(s));
  const url = new URL(s.url);
  fake.lastNonce = url.searchParams.get("nonce") ?? "";
  const flowId = /__Host-os_signin=([^;]+)/.exec(s.cookie)![1];
  const params = new URLSearchParams({ code: "code-1", state: url.searchParams.get("state")! });
  o.tamper?.(params);
  const again = () => finishFlow(env, { providerId, params, cookie: o.flowId ? o.flowId(flowId) : flowId, ip: o.ip });
  return { start: s, url, end: await again(), again };
}

describe("sign-in providers: settings", () => {
  test("a provider's secret goes to the vault and is never listed; settings are checked", async () => {
    const p = await oidc();
    assert.equal(p.id, "example-id");
    const listed = await listProviders(env);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].secretSet, true);
    assert.ok(!JSON.stringify(listed).includes("the-secret"));
    assert.equal(await readSecret(env, "_kernel", "signin:example-id"), "the-secret");
    assert.throws(() => checkConfig({ kind: "oidc", issuer: "http://id.example.com" }), SigninInputError);
    assert.throws(() => checkConfig({ kind: "oauth2", authorizeUrl: "https://a.example.com", tokenUrl: "https://a.example.com/t", userUrl: "https://a.example.com/u" }), /Account id field is required/);
    assert.throws(() => checkConfig({ kind: "oauth2", authorizeUrl: "https://a.example.com", tokenUrl: "https://a.example.com/t", userUrl: "https://a.example.com/u", subjectField: "id", emailsUrl: "https://a.example.com/e" }), /email list address/);
    assert.throws(() => checkConfig({ kind: "saml" }), SigninInputError);
    // Every preset is one of the two kinds, accepted as it is (the
    // placeholders aside).
    for (const preset of PRESETS.filter((x) => x.id === "github" || x.id === "google")) assert.deepEqual(checkConfig(preset.config), preset.config);
    // Edit: the label and the secret change; a secret left out stays.
    await updateProvider(env, owner, "example-id", { label: "Example", clientSecret: "" });
    assert.equal(await readSecret(env, "_kernel", "signin:example-id"), "the-secret");
    await updateProvider(env, owner, "example-id", { clientSecret: "new-secret" });
    assert.equal(await readSecret(env, "_kernel", "signin:example-id"), "new-secret");
    await removeProvider(env, "example-id");
    assert.equal(await readSecret(env, "_kernel", "signin:example-id"), null);
    assert.deepEqual(await listProviders(env), []);
  });

  test("the address to sign in carries PKCE, state, nonce and the app's own callback", async () => {
    await oidc();
    const s = await startFlow(env, { providerId: "example-id", purpose: "signin", from: APP });
    assert.ok(s.ok);
    const u = new URL(s.url);
    assert.equal(u.origin + u.pathname, `${ISSUER}/authorize`);
    assert.equal(u.searchParams.get("redirect_uri"), `${APP}/api/signin/example-id/callback`);
    assert.equal(u.searchParams.get("code_challenge_method"), "S256");
    assert.ok(u.searchParams.get("code_challenge")!.length >= 43);
    assert.ok(u.searchParams.get("state") && u.searchParams.get("nonce"));
    assert.equal(u.searchParams.get("scope"), "openid email");
    assert.match(s.cookie, /^__Host-os_signin=[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=600$/);
    // A provider turned off cannot be started.
    await member("o2@example.com", "owner");
    await updateProvider(env, owner, "example-id", { enabled: false });
    const off = await startFlow(env, { providerId: "example-id", purpose: "signin", from: APP });
    assert.equal(off.ok, false);
  });

  test("the callback is on the app host whatever host asked; without an app host no provider can be used", async () => {
    await oidc();
    const s = await startFlow(env, { providerId: "example-id", purpose: "signin", from: "https://go.example.com/api/signin/example-id/start" });
    assert.ok(s.ok);
    assert.equal(new URL(s.url).searchParams.get("redirect_uri"), `${APP}/api/signin/example-id/callback`);
    assert.equal((await enabledProviders(env)).length, 1);
    const none = { ...env, APP_HOST: undefined };
    const r = await startFlow(none, { providerId: "example-id", purpose: "signin", from: APP });
    assert.ok(!r.ok && r.status === 503 && r.code === "signin.unavailable");
    assert.deepEqual(await enabledProviders(none), []);
    assert.equal(providersAvailable(none), false);
  });
});

describe("sign-in providers: matching", () => {
  test("a confirmed email finds the person; the verifier and redirect go to the token address", async () => {
    const { user } = await member("staff@example.com");
    await oidc();
    const { end } = await through("example-id");
    assert.ok(end.ok && end.user.id === user.id, JSON.stringify(end));
    const token = fake.calls.find((c) => c.url === `${ISSUER}/token`)!;
    const form = new URLSearchParams(token.body);
    assert.equal(form.get("grant_type"), "authorization_code");
    assert.equal(form.get("redirect_uri"), `${APP}/api/signin/example-id/callback`);
    assert.ok(form.get("code_verifier")!.length >= 43);
    assert.equal(form.get("client_secret"), "the-secret");
  });

  test("an unconfirmed email, an unknown person and a disabled user are refused the same way", async () => {
    const { user } = await member("staff@example.com");
    await oidc();
    const base = fake.idClaims;
    fake.idClaims = (n) => ({ ...base(n), email_verified: false });
    assert.deepEqual((await through("example-id")).end, { ok: false, purpose: "signin", reason: "refused" });
    fake.idClaims = (n) => ({ ...base(n), email: "stranger@example.com" });
    assert.deepEqual((await through("example-id")).end, { ok: false, purpose: "signin", reason: "refused" });
    fake.idClaims = base;
    assert.ok((await disableUser(env, owner, user.id)).ok);
    assert.deepEqual((await through("example-id")).end, { ok: false, purpose: "signin", reason: "refused" });
  });

  test("an invited person who has not joined is not signed in by their email", async () => {
    await member("staff@example.com", "staff", false);
    await oidc();
    assert.deepEqual((await through("example-id")).end, { ok: false, purpose: "signin", reason: "refused" });
  });

  test("linking: after it the subject id decides, whatever the email", async () => {
    const { user } = await member("staff@example.com");
    await oidc();
    const base = fake.idClaims;
    fake.idClaims = (n) => ({ ...base(n), email: "elsewhere@example.com", email_verified: false });
    assert.equal((await through("example-id")).end.ok, false, "not linked yet, no confirmed email");
    const link = await through("example-id", "link", { userId: user.id });
    assert.ok(link.end.ok && link.end.purpose === "link");
    const signin = await through("example-id");
    assert.ok(signin.end.ok && signin.end.user.id === user.id);
    const mine = await myLogins(env, user);
    assert.deepEqual(mine.logins.map((l) => l.providerId), ["example-id"]);
    // The same account cannot be linked to someone else.
    const { user: two } = await member("two@example.com");
    assert.deepEqual((await through("example-id", "link", { userId: two.id })).end, { ok: false, reason: "taken", purpose: "link" });
    // A linked account whose person is disabled is refused, not matched by email.
    assert.ok((await disableUser(env, owner, user.id)).ok);
    assert.equal((await through("example-id")).end.ok, false);
  });

  test("accepting an invite through a provider joins the person", async () => {
    const { user, inviteToken } = await member("new@example.com", "marketer", false);
    await oidc();
    const base = fake.idClaims;
    fake.idClaims = (n) => ({ ...base(n), sub: "new-sub", email: "personal@example.com" });
    const r = await through("example-id", "invite", { inviteToken });
    assert.ok(r.end.ok && r.end.purpose === "invite" && r.end.user.id === user.id && r.end.user.active, JSON.stringify(r.end));
    // The code is used.
    assert.equal((await startFlow(env, { providerId: "example-id", purpose: "invite", from: APP, inviteToken })).ok, false);
    assert.equal((await acceptInvite(env, { token: inviteToken, password: PASSWORD })).ok, false);
    // From now on the account signs them in.
    assert.ok((await through("example-id")).end.ok);
    // A made-up code starts nothing.
    assert.equal((await startFlow(env, { providerId: "example-id", purpose: "invite", from: APP, inviteToken: "made-up" })).ok, false);
  });

  test("a plain OAuth 2.0 provider (the GitHub preset's shape): a numeric id and only confirmed emails from the list", async () => {
    const { user } = await member("staff@example.com");
    await github();
    const r = await through("git");
    assert.ok(r.end.ok && r.end.user.id === user.id, JSON.stringify(r.end));
    assert.equal(r.url.searchParams.get("nonce"), null);
    assert.equal(r.url.searchParams.get("scope"), "read:user user:email");
    const userCall = fake.calls.find((c) => c.url === "https://git.example.com/user")!;
    assert.equal(userCall.headers.get("authorization"), "Bearer gho-1");
    assert.equal(userCall.headers.get("user-agent"), "opensignoff");
    // The confirmed email is someone else's; the unconfirmed one is ours: refused.
    fake.gitEmails = [{ email: "staff@example.com", verified: false }, { email: "nobody@example.com", verified: true }];
    assert.equal((await through("git")).end.ok, false);
    // Linked: the id decides.
    await through("git", "link", { userId: user.id });
    assert.ok((await through("git")).end.ok);
    const mine = await myLogins(env, user);
    assert.equal(mine.logins[0].providerId, "git");
  });
});

describe("sign-in providers: the flow's checks", () => {
  test("a wrong state, a missing cookie and a replayed callback are refused", async () => {
    await member("staff@example.com");
    await oidc();
    assert.equal((await through("example-id", "signin", { tamper: (p) => p.set("state", "wrong") })).end.ok, false);
    assert.equal((await through("example-id", "signin", { flowId: () => null })).end.ok, false);
    const once = await through("example-id");
    assert.ok(once.end.ok);
    assert.deepEqual(await once.again(), { ok: false, purpose: "signin", reason: "refused" }, "the same callback again");
    // A cookie changed by one character, or cut, is refused.
    const flip = (c: string) => c.slice(0, -2) + (c.at(-2) === "A" ? "B" : "A") + c.at(-1);
    assert.deepEqual((await through("example-id", "signin", { flowId: flip })).end, { ok: false, purpose: null, reason: "refused" }, "a changed cookie");
    assert.equal((await through("example-id", "signin", { flowId: (c) => c.split(".")[0] })).end.ok, false, "half a cookie");
    // A cookie past its time, or sealed under another vault key, is refused.
    const flowOf = async (env2: typeof env, expires: number) => {
      const s = await startFlow(env, { providerId: "example-id", purpose: "signin", from: APP });
      assert.ok(s.ok);
      const u = new URL(s.url);
      fake.lastNonce = u.searchParams.get("nonce")!;
      const state = u.searchParams.get("state")!;
      const cookie = await sealFlow(env2, { provider: "example-id", purpose: "signin", state, nonce: fake.lastNonce, verifier: "v".repeat(43), redirectUri: `${APP}/api/signin/example-id/callback`, userId: null, expires });
      return finishFlow(env, { providerId: "example-id", params: new URLSearchParams({ code: "c", state }), cookie });
    };
    assert.deepEqual(await flowOf(env, Date.now() - 1000), { ok: false, purpose: null, reason: "refused" }, "an expired cookie");
    const otherKey = { ...env, VAULT_KEY: Buffer.from(Array.from({ length: 32 }, (_, i) => i + 9)).toString("base64") };
    assert.deepEqual(await flowOf(otherKey, Date.now() + 60_000), { ok: false, purpose: null, reason: "refused" }, "another key");
    assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM signin_used").first())!.n, 1, "only the callback that went through left a mark");
    // The callback of another provider's path.
    await github();
    const s = await startFlow(env, { providerId: "example-id", purpose: "signin", from: APP });
    assert.ok(s.ok);
    const state = new URL(s.url).searchParams.get("state")!;
    const flowId = /__Host-os_signin=([^;]+)/.exec(s.cookie)![1];
    assert.equal((await finishFlow(env, { providerId: "git", params: new URLSearchParams({ code: "c", state }), cookie: flowId })).ok, false);
    // A code the provider refuses.
    assert.equal((await through("example-id", "signin", { tamper: (p) => p.set("code", "bad-code") })).end.ok, false);
    // The provider said no.
    assert.equal((await through("example-id", "signin", { tamper: (p) => (p.delete("code"), p.set("error", "access_denied")) })).end.ok, false);
  });

  test("ID tokens: a wrong nonce, a bad signature, another audience, expired, another issuer or alg none are refused", async () => {
    await member("staff@example.com");
    await oidc();
    const base = fake.idClaims;
    const refusedWith = async (claims: (n: string) => Record<string, unknown>, setup: () => void = () => {}) => {
      fake.idClaims = claims;
      setup();
      const r = await through("example-id");
      fake.idClaims = base;
      fake.signWith = good;
      fake.idHeader = {};
      return r.end;
    };
    const no = { ok: false, purpose: "signin", reason: "refused" };
    assert.deepEqual(await refusedWith((n) => ({ ...base(n), nonce: "another" })), no, "nonce");
    // Signed by a key the issuer does not publish, under the published kid.
    assert.deepEqual(await refusedWith(base, () => ((fake.signWith = other), (fake.idHeader = { kid: "k1" }))), no, "signature");
    assert.deepEqual(await refusedWith((n) => ({ ...base(n), aud: "someone-else" })), no, "audience");
    assert.deepEqual(await refusedWith((n) => ({ ...base(n), aud: ["someone-else", CLIENT], azp: "someone-else" })), no, "azp");
    assert.deepEqual(await refusedWith((n) => ({ ...base(n), exp: Math.floor(Date.now() / 1000) - 3600 })), no, "expired");
    assert.deepEqual(await refusedWith((n) => ({ ...base(n), iss: "https://other.example.com" })), no, "issuer");
    assert.deepEqual(await refusedWith(base, () => (fake.idHeader = { alg: "none" })), no, "alg none");
    assert.deepEqual(await refusedWith(base, () => (fake.idHeader = { alg: "HS256" })), no, "a shared-secret algorithm");
    // A key rotated in: the unknown kid reads the keys again once.
    fake.published = [good, other];
    fake.signWith = other;
    const rotated = await through("example-id");
    assert.ok(rotated.end.ok, JSON.stringify(rotated.end));
  });

  test("the keys are kept: a second sign-in does not read discovery or keys again", async () => {
    await member("staff@example.com");
    await oidc();
    await through("example-id");
    const reads = () => fake.calls.filter((c) => c.url.endsWith("/keys") || c.url.endsWith("openid-configuration")).length;
    const before = reads();
    await through("example-id");
    assert.equal(reads(), before);
  });

  test("callbacks count against the login limit per IP", async () => {
    await member("staff@example.com");
    await oidc();
    for (let i = 0; i < LOGIN_MAX_PER_IP; i++) assert.equal((await through("example-id", "signin", { ip: "203.0.113.9", tamper: (p) => p.set("state", "x") })).end.ok, false);
    const limited = await through("example-id", "signin", { ip: "203.0.113.9" });
    assert.equal(limited.end.ok, false);
    assert.equal(!limited.end.ok && limited.end.reason, "limited");
    // Another address is not limited, and a success clears its own row.
    assert.ok((await through("example-id", "signin", { ip: "203.0.113.10" })).end.ok);
  });
});

describe("sign-in providers: the password switch and recovery", () => {
  // Issue #428 (F-04): anyone can fail password sign-ins for the Owner's
  // email; that must not block the recovery. The token is checked first,
  // under the client address's limit only.
  test("recovery works while the Owner's email is blocked by failed sign-ins; wrong tokens are limited per address", async () => {
    for (let i = 0; i < LOGIN_MAX_PER_EMAIL; i++) assert.equal((await beginAttempt(env, { email: "owner@example.com", ip: `198.51.100.${(i % 250) + 1}` })).ok, true);
    const blocked = await checkLogin(env, { email: "owner@example.com", password: "owner password 1" }, { ip: "192.0.2.10" });
    assert.ok(!blocked.ok && blocked.status === 429, "the email is at its ceiling");
    const r = await recover(env, { token: SETUP, email: "owner@example.com", password: "a new password 22" }, { request: APP, ip: "192.0.2.10" });
    assert.ok(r.ok && "user" in r && r.user.id === owner.id, JSON.stringify(r));
    // Guessing the token: limited per address, before the token is checked.
    const guesser = { request: APP, ip: "203.0.113.66" };
    for (let i = 0; i < LOGIN_MAX_PER_IP; i++) {
      const w = await recover(env, { token: `guess-${i}`, email: "owner@example.com", password: "a new password 22" }, guesser);
      assert.ok(!w.ok && w.code === "setup.token", JSON.stringify(w));
    }
    const late = await recover(env, { token: SETUP, email: "owner@example.com", password: "a new password 23" }, guesser);
    assert.ok(!late.ok && late.status === 429, "even the right token waits at that address");
  });

  test("password sign-in can be turned off only when every Owner has a link, and the guards hold after", async () => {
    await oidc();
    await assert.rejects(setPasswords(env, owner, false), /Every Owner needs a linked sign-in provider/);
    const base = fake.idClaims;
    fake.idClaims = (n) => ({ ...base(n), sub: "owner-sub", email: "owner@example.com" });
    assert.ok((await through("example-id", "link", { userId: owner.id })).end.ok);
    assert.deepEqual(await setPasswords(env, owner, false), { passwords: false });
    // Off: no password sign-in and no invite accepted with a password.
    const pw = await checkLogin(env, { email: "owner@example.com", password: "owner password 1" });
    assert.ok(!pw.ok && pw.code === "auth.passwords_off");
    const { inviteToken } = await member("late@example.com", "staff", false);
    const acc = await acceptInvite(env, { token: inviteToken, password: PASSWORD });
    assert.ok(!acc.ok && acc.code === "auth.passwords_off");
    // The provider still signs the Owner in.
    assert.ok((await through("example-id")).end.ok);
    // The Owner's only way in cannot go: not unlinked, not turned off, not removed.
    await assert.rejects(unlink(env, owner, "example-id"), /only way to sign in/);
    await assert.rejects(updateProvider(env, owner, "example-id", { enabled: false }), /leave an Owner with no way to sign in/);
    await assert.rejects(removeProvider(env, "example-id"), /leave an Owner with no way to sign in/);
    // On again: the password works and the link may go.
    await setPasswords(env, owner, true);
    assert.ok((await checkLogin(env, { email: "owner@example.com", password: "owner password 1" })).ok);
    await unlink(env, owner, "example-id");
    assert.deepEqual((await myLogins(env, owner)).logins, []);
  });

  test("someone who joined through a provider cannot unlink it; removing the provider makes them invited again", async () => {
    const { user, inviteToken } = await member("new@example.com", "staff", false);
    await oidc();
    fake.idClaims = ((base) => (n: string) => ({ ...base(n), sub: "new-sub", email: "new@example.com" }))(fake.idClaims);
    assert.ok((await through("example-id", "invite", { inviteToken })).end.ok);
    await assert.rejects(unlink(env, user, "example-id"), /only way to sign in/);
    assert.deepEqual(await removeProvider(env, "example-id"), { unlinked: 1 });
    const again = await reissueInvite(env, user.id);
    assert.ok(again.ok && !again.user.active, "invited again");
  });

  test("SETUP_TOKEN recovers an Owner: a new password turns passwords back on, or a provider is linked", async () => {
    await oidc();
    const notOwner = await member("staff@example.com");
    const base = fake.idClaims;
    fake.idClaims = (n) => ({ ...base(n), sub: "owner-sub", email: "owner@example.com" });
    await through("example-id", "link", { userId: owner.id });
    await setPasswords(env, owner, false);
    const wrong = await recover(env, { token: "wrong", email: "owner@example.com", password: "a new password 22" }, { request: APP });
    assert.ok(!wrong.ok && wrong.code === "setup.token");
    const staff = await recover(env, { token: SETUP, email: notOwner.user.email, password: "a new password 22" }, { request: APP });
    assert.ok(!staff.ok && staff.status === 404);
    const r = await recover(env, { token: SETUP, email: "owner@example.com", password: "a new password 22" }, { request: APP });
    assert.ok(r.ok && "user" in r && r.user.id === owner.id);
    assert.ok((await checkLogin(env, { email: "owner@example.com", password: "a new password 22" })).ok, "passwords are on again");
    // Relinking: a new account of the provider replaces the old link.
    fake.idClaims = (n) => ({ ...base(n), sub: "owner-new-sub", email: "x@example.com", email_verified: false });
    const start = await recover(env, { token: SETUP, email: "owner@example.com", provider: "example-id" }, { request: APP });
    assert.ok(start.ok && "url" in start);
    const u = new URL(start.url);
    fake.lastNonce = u.searchParams.get("nonce")!;
    const end = await finishFlow(env, { providerId: "example-id", params: new URLSearchParams({ code: "c", state: u.searchParams.get("state")! }), cookie: /__Host-os_signin=([^;]+)/.exec(start.cookie)![1] });
    assert.ok(end.ok && end.purpose === "recover" && end.user.id === owner.id);
    assert.ok((await through("example-id")).end.ok, "the new account signs in");
    assert.equal((await myLogins(env, owner)).logins.length, 1);
  });
});

// Review of PR #378: what a link, the email setting, a change of provider,
// the limits and a recovery must not allow.
describe("sign-in providers: links, trust and changes", () => {
  test("a link is never overridden by an email: another account with the linked person's confirmed email is refused", async () => {
    const { user } = await member("staff@example.com");
    await oidc();
    const base = fake.idClaims;
    fake.idClaims = (n) => ({ ...base(n), sub: "sub-A" });
    assert.ok((await through("example-id", "link", { userId: user.id })).end.ok);
    fake.idClaims = (n) => ({ ...base(n), sub: "sub-B" });
    assert.deepEqual((await through("example-id")).end, { ok: false, purpose: "signin", reason: "refused" });
    fake.idClaims = (n) => ({ ...base(n), sub: "sub-A" });
    assert.ok((await through("example-id")).end.ok);
  });

  test("with the provider's emails not trusted, only linked accounts sign in; turning trust on lets the email find the person", async () => {
    const { user } = await member("staff@example.com");
    await oidc(false);
    assert.equal((await listProviders(env))[0].trustEmails, false);
    assert.deepEqual((await through("example-id")).end, { ok: false, purpose: "signin", reason: "refused" });
    await updateProvider(env, owner, "example-id", { trustEmails: true });
    const r = await through("example-id");
    assert.ok(r.end.ok && r.end.user.id === user.id);
    // The presets: GitHub and Google trusted, Microsoft and the blank ones not.
    assert.deepEqual(Object.fromEntries(PRESETS.map((p) => [p.id, p.trustEmails])), { github: true, google: true, microsoft: false, oidc: false, oauth2: false });
    await assert.rejects(updateProvider(env, owner, "example-id", { trustEmails: "yes" }), SigninInputError);
  });

  test("linking an account tells the person in the app", async () => {
    const { user } = await member("staff@example.com");
    await oidc();
    assert.ok((await through("example-id", "link", { userId: user.id })).end.ok);
    const [n] = await listNotifications(env, user.id, true);
    assert.equal(n.title, "Example ID was linked to your account");
    assert.match(n.body, /staff@example\.com.*If you did not do this/);
    assert.equal(n.link, "#/profile");
  });

  test("changing who a provider's accounts are ends its links, needs the secret again, and is refused when it would lock out an Owner", async () => {
    await oidc();
    const { user: staff } = await member("staff@example.com");
    const { user, inviteToken } = await member("joiner@example.com", "staff", false);
    const base = fake.idClaims;
    fake.idClaims = (n) => ({ ...base(n), sub: "joiner-sub", email: "joiner@example.com" });
    assert.ok((await through("example-id", "invite", { inviteToken })).end.ok);
    fake.idClaims = (n) => ({ ...base(n), sub: "staff-sub" });
    assert.ok((await through("example-id", "link", { userId: staff.id })).end.ok);
    const session = (await createSession(env, user.id))!;
    const token = await createMcpToken(env, { userId: user.id, label: "laptop" }, { userId: owner.id });
    assert.ok(token.ok);
    const moved = { kind: "oidc", issuer: "https://id2.example.com" };
    // The label alone keeps every link; a new issuer needs the secret.
    assert.equal((await updateProvider(env, owner, "example-id", { label: "Example" })).unlinked, 0);
    await assert.rejects(updateProvider(env, owner, "example-id", { config: moved }), /enter the client secret again/);
    assert.equal((await listProviders(env))[0].linked, 2, "nothing changed");
    const r = await updateProvider(env, owner, "example-id", { config: moved, clientSecret: "secret-2" });
    assert.equal(r.unlinked, 2);
    assert.equal(r.config.issuer, "https://id2.example.com");
    // The person who had only that link is invited again, without their session or MCP token.
    assert.equal((await getUser(env, user.id))!.active, false);
    assert.equal(await sessionUser(env, session.token), null);
    assert.equal(await mcpTokenUser(env, token.token), null);
    assert.ok((await reissueInvite(env, user.id)).ok);
    // The staff member with a password stays joined.
    assert.equal((await getUser(env, staff.id))!.active, true);
    // With password sign-in off and the Owner linked only to it, such a change is refused.
    await updateProvider(env, owner, "example-id", { config: { kind: "oidc", issuer: ISSUER }, clientSecret: "the-secret" });
    fake.idClaims = (n) => ({ ...base(n), sub: "owner-sub", email: "owner@example.com" });
    assert.ok((await through("example-id", "link", { userId: owner.id })).end.ok);
    await setPasswords(env, owner, false);
    await assert.rejects(updateProvider(env, owner, "example-id", { config: moved, clientSecret: "secret-3" }), /leave an Owner with no way to sign in/);
    assert.equal((await myLogins(env, owner)).logins.length, 1, "the Owner's link is kept");
    assert.equal(await readSecret(env, "_kernel", "signin:example-id"), "the-secret", "the secret is unchanged");
  });

  test("daily work only stays when an AI app signs in again, under the same client id or a new one", async () => {
    const first = (await createMcpGrant(env, owner.id, "client-1", "Some AI"))!;
    assert.equal(first.mayBuild, true);
    assert.ok((await setMcpTokenMayBuild(env, first.id, { mayBuild: false })).ok);
    assert.equal((await createMcpGrant(env, owner.id, "client-1", "Some AI"))!.mayBuild, false);
    assert.equal((await createMcpGrant(env, owner.id, "client-2", "Some AI"))!.mayBuild, false, "it registered afresh");
    assert.equal((await createMcpGrant(env, owner.id, "client-3", "Another AI"))!.mayBuild, true);
  });

  test("removing a provider ends the sessions and MCP tokens of the people it leaves with no way in", async () => {
    await oidc();
    const { user, inviteToken } = await member("joiner@example.com", "marketer", false);
    fake.idClaims = ((base) => (n: string) => ({ ...base(n), sub: "joiner-sub", email: "joiner@example.com" }))(fake.idClaims);
    assert.ok((await through("example-id", "invite", { inviteToken })).end.ok);
    const session = (await createSession(env, user.id))!;
    const token = await createMcpToken(env, { userId: user.id, label: "laptop" }, { userId: owner.id });
    assert.ok(token.ok);
    // Issue #406: an AI app signed in with OAuth is a row beside the tokens.
    const grant = (await createMcpGrant(env, user.id, "client-1", "Some AI"))!;
    assert.ok(await tokenRowUser(env, { grantId: grant.id }));
    await removeProvider(env, "example-id");
    assert.equal(await sessionUser(env, session.token), null);
    assert.equal(await mcpTokenUser(env, token.token), null);
    assert.equal(await tokenRowUser(env, { grantId: grant.id }), null, "the OAuth grant ended too");
    // Joining again brings neither back.
    const again = await reissueInvite(env, user.id);
    assert.ok(again.ok);
    assert.ok((await acceptInvite(env, { token: again.inviteToken, password: PASSWORD })).ok);
    assert.equal(await sessionUser(env, session.token), null);
    assert.equal(await mcpTokenUser(env, token.token), null);
  });
});

describe("sign-in providers: the password switch with more people", () => {
  test("two Owners, one unlinked: passwords cannot be turned off", async () => {
    await oidc();
    const { user: second } = await member("second@example.com", "owner");
    const base = fake.idClaims;
    fake.idClaims = (n) => ({ ...base(n), sub: "owner-sub", email: "owner@example.com" });
    assert.ok((await through("example-id", "link", { userId: owner.id })).end.ok);
    await assert.rejects(setPasswords(env, owner, false), /Every Owner needs a linked sign-in provider/);
    fake.idClaims = (n) => ({ ...base(n), sub: "second-sub", email: "second@example.com" });
    assert.ok((await through("example-id", "link", { userId: second.id })).end.ok);
    assert.deepEqual(await setPasswords(env, owner, false), { passwords: false });
  });

  test("turning passwords off lists, then invites again, everyone without a link; they rejoin through a provider", async () => {
    await oidc();
    const { user: staff } = await member("staff@example.com");
    const { user: marketer } = await member("m@example.com", "marketer");
    const base = fake.idClaims;
    fake.idClaims = (n) => ({ ...base(n), sub: "owner-sub", email: "owner@example.com" });
    assert.ok((await through("example-id", "link", { userId: owner.id })).end.ok);
    fake.idClaims = (n) => ({ ...base(n), sub: "m-sub", email: "m@example.com" });
    assert.ok((await through("example-id", "link", { userId: marketer.id })).end.ok);
    assert.deepEqual((await strandedIfPasswordsOff(env)).map((u) => u.email), ["staff@example.com"]);
    const session = (await createSession(env, staff.id))!;
    await setPasswords(env, owner, false);
    assert.equal((await getUser(env, staff.id))!.active, false);
    assert.equal((await getUser(env, marketer.id))!.active, true);
    assert.equal(await sessionUser(env, session.token), null);
    // Invited again, and joined through the provider.
    const again = await reissueInvite(env, staff.id);
    assert.ok(again.ok);
    fake.idClaims = (n) => ({ ...base(n), sub: "staff-sub", email: "staff@example.com" });
    const joined = await through("example-id", "invite", { inviteToken: again.inviteToken });
    assert.ok(joined.end.ok && joined.end.user.id === staff.id && joined.end.user.active);
    assert.deepEqual(await strandedIfPasswordsOff(env), []);
  });

  test("someone invited again keeps no way in through their old password when passwords come back on", async () => {
    await oidc();
    const { user: staff } = await member("staff@example.com");
    fake.idClaims = ((base) => (n: string) => ({ ...base(n), sub: "owner-sub", email: "owner@example.com" }))(fake.idClaims);
    assert.ok((await through("example-id", "link", { userId: owner.id })).end.ok);
    await setPasswords(env, owner, false);
    await setPasswords(env, owner, true);
    const old = await checkLogin(env, { email: "staff@example.com", password: PASSWORD });
    assert.ok(!old.ok && old.code === "auth.failed", JSON.stringify(old));
    assert.equal(await createSession(env, staff.id), null, "no session for someone who has not joined");
    // A new invite, accepted with a new password, works.
    const again = await reissueInvite(env, staff.id);
    assert.ok(again.ok);
    assert.ok((await acceptInvite(env, { token: again.inviteToken, password: "another password 3" })).ok);
    assert.ok((await checkLogin(env, { email: "staff@example.com", password: "another password 3" })).ok);
  });
});

describe("sign-in providers: seen by the other Owners", () => {
  test("adding a provider, changing it and trusting its emails write an Activity line and tell the other Owners", async () => {
    const { user: second } = await member("second@example.com", "owner");
    const { user: staff } = await member("staff@example.com");
    await oidc(false);
    await updateProvider(env, owner, "example-id", { label: "Example Login" });
    await updateProvider(env, owner, "example-id", { trustEmails: true });
    const lines = (await env.DB.prepare("SELECT plugin, title, message, started_by FROM activity ORDER BY started_at, rowid").all()).results.map((r: object) => ({ ...r }));
    assert.deepEqual(lines, [
      { plugin: "core", title: "A sign-in provider was added", message: "Sign-in provider Example ID was added.", started_by: owner.id },
      { plugin: "core", title: "A sign-in provider was changed", message: "Sign-in provider Example Login was renamed from Example ID.", started_by: owner.id },
      { plugin: "core", title: "A sign-in provider now trusts its emails", message: "Sign-in provider Example Login now trusts its confirmed emails.", started_by: owner.id },
    ]);
    const told = await listNotifications(env, second.id, true);
    assert.deepEqual(told.map((n) => n.title).sort(), ["A sign-in provider now trusts its emails", "A sign-in provider was added", "A sign-in provider was changed"]);
    assert.ok(told.every((n) => n.link === "#/settings/signin" && n.body.startsWith("owner@example.com: ")));
    assert.deepEqual(await listNotifications(env, owner.id, true), [], "not the Owner who did it");
    assert.deepEqual(await listNotifications(env, staff.id, true), [], "only Owners");
  });
});

describe("sign-in providers: limits", () => {
  test("a callback with no live sign-in counts against nothing", async () => {
    await member("staff@example.com");
    await oidc();
    const ip = "203.0.113.20";
    for (let i = 0; i < LOGIN_MAX_PER_IP + 5; i++) assert.equal((await finishFlow(env, { providerId: "example-id", params: new URLSearchParams({ code: "c", state: "s" }), cookie: i % 2 ? null : "made-up", ip })).ok, false);
    assert.ok((await through("example-id", "signin", { ip })).end.ok);
  });

  test("starting a sign-in is limited per address, an IPv6 one by its /64", async () => {
    await oidc();
    const start = (ip: string) => startFlow(env, { providerId: "example-id", purpose: "signin", from: APP, ip });
    const ip = "203.0.113.30";
    for (let i = 0; i < START_MAX_PER_IP; i++) assert.ok((await start(ip)).ok);
    const limited = await start(ip);
    assert.ok(!limited.ok && limited.status === 429 && limited.retryAfter! > 0);
    assert.ok((await start("203.0.113.31")).ok, "another address");
    // Every address of one /64 counts as one.
    for (let i = 1; i <= START_MAX_PER_IP; i++) assert.ok((await start(`2001:db8:1:2::${i.toString(16)}`)).ok);
    const six = await start("2001:db8:1:2:ffff:ffff:ffff:ffff");
    assert.ok(!six.ok && six.status === 429, "the same /64");
    assert.ok((await start("2001:db8:1:3::1")).ok, "the next /64");
  });

  test("the address a limit counts by", () => {
    assert.equal(ipGroup("203.0.113.7"), "203.0.113.7");
    assert.equal(ipGroup("2001:db8:1:2::1"), "2001:db8:1:2::/64");
    assert.equal(ipGroup("2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd"), "2001:db8:1:2::/64");
    assert.equal(ipGroup("[2001:db8::5%eth0]"), "2001:db8:0:0::/64");
    assert.equal(ipGroup("::1"), "0:0:0:0::/64");
    assert.equal(ipGroup("::ffff:203.0.113.7"), "203.0.113.7");
  });

  test("many sign-ins started by strangers stop no link and no recovery", async () => {
    await oidc();
    for (let i = 0; i < 1500; i++) assert.ok((await startFlow(env, { providerId: "example-id", purpose: "signin", from: APP })).ok);
    assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM signin_used").first())!.n, 0, "starting stores nothing");
    const base = fake.idClaims;
    fake.idClaims = (n) => ({ ...base(n), sub: "owner-sub", email: "owner@example.com" });
    assert.ok((await through("example-id", "link", { userId: owner.id })).end.ok, "a link");
    const r = await recover(env, { token: SETUP, email: "owner@example.com", provider: "example-id" }, { request: APP });
    assert.ok(r.ok && "url" in r, "a recovery");
  });
});

describe("sign-in providers: ID token details", () => {
  test("an ES256 ID token is accepted; a token not yet valid, issued in the future or without an issue time is refused", async () => {
    await member("staff@example.com");
    await oidc();
    const ec = await ecKeys("e1");
    fake.published = [good, ec];
    fake.signWith = ec;
    const r = await through("example-id");
    assert.ok(r.end.ok, JSON.stringify(r.end));
    fake.signWith = good;
    const base = fake.idClaims;
    const now = Math.floor(Date.now() / 1000);
    for (const [name, claims] of [
      ["nbf", (n: string) => ({ ...base(n), nbf: now + 3600 })],
      ["iat", (n: string) => ({ ...base(n), iat: now + 3600 })],
      ["no iat", (n: string) => ({ ...base(n), iat: undefined })],
      ["azp of another client", (n: string) => ({ ...base(n), azp: "someone-else" })],
    ] as const) {
      fake.idClaims = claims;
      assert.deepEqual((await through("example-id")).end, { ok: false, purpose: "signin", reason: "refused" }, name);
    }
  });
});

describe("sign-in providers: recovery and restores", () => {
  test("recovery ends the Owner's sessions, a new password removes their links, and the other Owners are told", async () => {
    await oidc();
    const { user: second } = await member("second@example.com", "owner");
    const base = fake.idClaims;
    fake.idClaims = (n) => ({ ...base(n), sub: "owner-sub", email: "owner@example.com" });
    assert.ok((await through("example-id", "link", { userId: owner.id })).end.ok);
    const old = (await createSession(env, owner.id))!;
    const r = await recover(env, { token: SETUP, email: "owner@example.com", password: "a new password 22" }, { request: APP });
    assert.ok(r.ok);
    assert.equal(await sessionUser(env, old.token), null, "the old session ended");
    assert.deepEqual((await myLogins(env, owner)).logins, [], "the provider link is gone");
    const told = await listNotifications(env, second.id, true);
    assert.equal(told.length, 1);
    assert.equal(told[0].title, "An Owner's sign-in was reset with the setup token");
    assert.match(told[0].body, /owner@example\.com's sign-in was reset with a new password/);
    assert.deepEqual((await listNotifications(env, owner.id, true)).filter((x) => /reset/.test(x.title)), [], "not the Owner who recovered");
    const activity = await env.DB.prepare("SELECT plugin, title, state, started_by FROM activity WHERE title LIKE '%reset%'").all();
    assert.deepEqual(activity.results.map((r: object) => ({ ...r })), [{ plugin: "core", title: "An Owner's sign-in was reset with the setup token", state: "done", started_by: null }], "a line naming nobody");
    // Through a provider: the sessions and MCP tokens end too, every other
    // link goes, and the Owners are told again.
    await github();
    fake.idClaims = (n) => ({ ...base(n), sub: "owner-sub", email: "owner@example.com" });
    assert.ok((await through("example-id", "link", { userId: owner.id })).end.ok);
    fake.gitUser = { id: 4242, login: "owner" };
    assert.ok((await through("git", "link", { userId: owner.id })).end.ok);
    assert.equal((await myLogins(env, owner)).logins.length, 2);
    const mcp = await createMcpToken(env, { userId: owner.id, label: "laptop" }, { userId: owner.id });
    const grant = (await createMcpGrant(env, owner.id, "client-1", "Some AI"))!;
    const mid = (await createSession(env, owner.id))!;
    const start = await recover(env, { token: SETUP, email: "owner@example.com", provider: "example-id" }, { request: APP });
    assert.ok(start.ok && "url" in start);
    const u = new URL(start.url);
    fake.lastNonce = u.searchParams.get("nonce")!;
    const end = await finishFlow(env, { providerId: "example-id", params: new URLSearchParams({ code: "c", state: u.searchParams.get("state")! }), cookie: /__Host-os_signin=([^;]+)/.exec(start.cookie)![1] });
    assert.ok(end.ok && end.purpose === "recover");
    assert.equal(await sessionUser(env, mid.token), null);
    assert.equal(await mcpTokenUser(env, mcp.token), null, "the MCP token ended");
    assert.equal(await tokenRowUser(env, { grantId: grant.id }), null, "the OAuth grant ended (issue #406)");
    assert.deepEqual((await myLogins(env, owner)).logins.map((l) => l.providerId), ["example-id"], "only the account used to recover is linked");
    assert.equal((await listNotifications(env, second.id, true)).filter((x) => /reset/.test(x.title)).length, 2);
  });

  test("recovery through an account linked to someone else is refused and changes nothing", async () => {
    await oidc();
    await github();
    const { user: staff } = await member("staff@example.com");
    const base = fake.idClaims;
    fake.idClaims = (n) => ({ ...base(n), sub: "staff-sub", email: "staff@example.com" });
    assert.ok((await through("example-id", "link", { userId: staff.id })).end.ok);
    fake.gitUser = { id: 4242, login: "owner" };
    assert.ok((await through("git", "link", { userId: owner.id })).end.ok);
    const mcp = await createMcpToken(env, { userId: owner.id, label: "laptop" }, { userId: owner.id });
    const session = (await createSession(env, owner.id))!;
    const start = await recover(env, { token: SETUP, email: "owner@example.com", provider: "example-id" }, { request: APP });
    assert.ok(start.ok && "url" in start);
    const u = new URL(start.url);
    fake.lastNonce = u.searchParams.get("nonce")!;
    const end = await finishFlow(env, { providerId: "example-id", params: new URLSearchParams({ code: "c", state: u.searchParams.get("state")! }), cookie: /__Host-os_signin=([^;]+)/.exec(start.cookie)![1] });
    assert.deepEqual(end, { ok: false, purpose: "recover", reason: "taken" });
    assert.ok(await sessionUser(env, session.token), "the session stays");
    assert.ok(await mcpTokenUser(env, mcp.token), "the MCP token stays");
    assert.deepEqual((await myLogins(env, owner)).logins.map((l) => l.providerId), ["git"], "the link stays");
  });

  test("a restore keeps the restoring Owner's links under their new id and drops everyone else's", async () => {
    await oidc();
    const { user: staff } = await member("staff@example.com");
    const base = fake.idClaims;
    fake.idClaims = (n) => ({ ...base(n), sub: "owner-sub", email: "owner@example.com" });
    assert.ok((await through("example-id", "link", { userId: owner.id })).end.ok);
    fake.idClaims = (n) => ({ ...base(n), sub: "staff-sub", email: "staff@example.com" });
    assert.ok((await through("example-id", "link", { userId: staff.id })).end.ok);
    const db = env.DB;
    await db.batch([moveLogins(db, owner.id, "restored-owner-id"), dropLoginsExcept(db, "restored-owner-id")]);
    assert.deepEqual((await db.prepare("SELECT provider_id, subject, user_id FROM user_logins").all()).results.map((r: object) => ({ ...r })), [{ provider_id: "example-id", subject: "owner-sub", user_id: "restored-owner-id" }]);
  });
});
