// Issue #375: sign-in with outside providers (worker/kernel/signin.ts), in
// Node on the node:sqlite stand-in for D1 with fetch replaced by fake
// providers: an OpenID Connect issuer with its discovery, keys and token
// address, and a plain OAuth 2.0 provider shaped like GitHub's (an account
// details address and a list of emails). scripts/signin.test.ts runs the
// routes and the redirects in a Worker.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { acceptInvite, checkLogin, disableUser, inviteUser, LOGIN_MAX_PER_IP, reissueInvite, setupOwner, type User } from "../worker/kernel/identity.ts";
import {
  addProvider,
  checkConfig,
  finishFlow,
  forgetProviderCache,
  listProviders,
  myLogins,
  PRESETS,
  recover,
  removeProvider,
  setPasswords,
  SigninInputError,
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
async function jwt(keys: Keys, claims: Record<string, unknown>, header: Record<string, unknown> = {}): Promise<string> {
  const h = b64url(JSON.stringify({ alg: "RS256", kid: keys.kid, typ: "JWT", ...header }));
  const p = b64url(JSON.stringify(claims));
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.pair.privateKey, new TextEncoder().encode(`${h}.${p}`)));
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
  env = { DB: fakeD1(), VAULT_KEY: KEY, SETUP_TOKEN: SETUP };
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

const oidc = () => addProvider(env, owner, { label: "Example ID", config: { kind: "oidc", issuer: ISSUER }, clientId: CLIENT, clientSecret: "the-secret" });
const github = () => addProvider(env, owner, { label: "Git", config: { ...PRESETS.find((p) => p.id === "github")!.config, authorizeUrl: "https://git.example.com/login/oauth/authorize", tokenUrl: "https://git.example.com/login/oauth/access_token", userUrl: "https://git.example.com/user", emailsUrl: "https://git.example.com/user/emails" }, clientId: "gh-client", clientSecret: "gh-secret" });

// Starts a flow and comes back through the callback. `tamper` changes what
// comes back.
async function through(providerId: string, purpose: Purpose = "signin", o: { userId?: string; inviteToken?: string; tamper?: (p: URLSearchParams) => void; flowId?: (id: string) => string | null; ip?: string } = {}) {
  const s = await startFlow(env, { providerId, purpose, appOrigin: APP, userId: o.userId, inviteToken: o.inviteToken });
  assert.ok(s.ok, JSON.stringify(s));
  const url = new URL(s.url);
  fake.lastNonce = url.searchParams.get("nonce") ?? "";
  const flowId = /__Host-os_signin=([^;]+)/.exec(s.cookie)![1];
  const params = new URLSearchParams({ code: "code-1", state: url.searchParams.get("state")! });
  o.tamper?.(params);
  const again = () => finishFlow(env, { providerId, params, flowId: o.flowId ? o.flowId(flowId) : flowId, ip: o.ip });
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
    const s = await startFlow(env, { providerId: "example-id", purpose: "signin", appOrigin: APP });
    assert.ok(s.ok);
    const u = new URL(s.url);
    assert.equal(u.origin + u.pathname, `${ISSUER}/authorize`);
    assert.equal(u.searchParams.get("redirect_uri"), `${APP}/api/signin/example-id/callback`);
    assert.equal(u.searchParams.get("code_challenge_method"), "S256");
    assert.ok(u.searchParams.get("code_challenge")!.length >= 43);
    assert.ok(u.searchParams.get("state") && u.searchParams.get("nonce"));
    assert.equal(u.searchParams.get("scope"), "openid email");
    assert.match(s.cookie, /^__Host-os_signin=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=600$/);
    // A provider turned off cannot be started.
    await member("o2@example.com", "owner");
    await updateProvider(env, owner, "example-id", { enabled: false });
    const off = await startFlow(env, { providerId: "example-id", purpose: "signin", appOrigin: APP });
    assert.equal(off.ok, false);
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
    assert.equal((await startFlow(env, { providerId: "example-id", purpose: "invite", appOrigin: APP, inviteToken })).ok, false);
    assert.equal((await acceptInvite(env, { token: inviteToken, password: PASSWORD })).ok, false);
    // From now on the account signs them in.
    assert.ok((await through("example-id")).end.ok);
    // A made-up code starts nothing.
    assert.equal((await startFlow(env, { providerId: "example-id", purpose: "invite", appOrigin: APP, inviteToken: "made-up" })).ok, false);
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
    assert.deepEqual(await once.again(), { ok: false, purpose: null, reason: "refused" }, "the same callback again");
    // The callback of another provider's path.
    await github();
    const s = await startFlow(env, { providerId: "example-id", purpose: "signin", appOrigin: APP });
    assert.ok(s.ok);
    const state = new URL(s.url).searchParams.get("state")!;
    const flowId = /__Host-os_signin=([^;]+)/.exec(s.cookie)![1];
    assert.equal((await finishFlow(env, { providerId: "git", params: new URLSearchParams({ code: "c", state }), flowId })).ok, false);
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
    const wrong = await recover(env, { token: "wrong", email: "owner@example.com", password: "a new password 22" }, { appOrigin: APP });
    assert.ok(!wrong.ok && wrong.code === "setup.token");
    const staff = await recover(env, { token: SETUP, email: notOwner.user.email, password: "a new password 22" }, { appOrigin: APP });
    assert.ok(!staff.ok && staff.status === 404);
    const r = await recover(env, { token: SETUP, email: "owner@example.com", password: "a new password 22" }, { appOrigin: APP });
    assert.ok(r.ok && "user" in r && r.user.id === owner.id);
    assert.ok((await checkLogin(env, { email: "owner@example.com", password: "a new password 22" })).ok, "passwords are on again");
    // Relinking: a new account of the provider replaces the old link.
    fake.idClaims = (n) => ({ ...base(n), sub: "owner-new-sub", email: "x@example.com", email_verified: false });
    const start = await recover(env, { token: SETUP, email: "owner@example.com", provider: "example-id" }, { appOrigin: APP });
    assert.ok(start.ok && "url" in start);
    const u = new URL(start.url);
    fake.lastNonce = u.searchParams.get("nonce")!;
    const end = await finishFlow(env, { providerId: "example-id", params: new URLSearchParams({ code: "c", state: u.searchParams.get("state")! }), flowId: /__Host-os_signin=([^;]+)/.exec(start.cookie)![1] });
    assert.ok(end.ok && end.purpose === "recover" && end.user.id === owner.id);
    assert.ok((await through("example-id")).end.ok, "the new account signs in");
    assert.equal((await myLogins(env, owner)).logins.length, 1);
  });
});
