// Issue #4, part 1: identity, CSRF, roles, the vault and the business graph,
// through the kernel API (/api) and the CRM stub. Starts the kernel Worker in
// Wrangler's local runtime with test values for the Worker secrets
// (harness.ts TEST_SECRETS). Run with `npm test`.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { Bundle } from "../contract/v0/validate.ts";
import { startKernel, TEST_SECRETS, type Started } from "./harness.ts";
import { api, bundle, exampleBundle, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let staff: Session;
let target: Server;
const hits: { host: string; authorization: string | null }[] = [];

before(async () => {
  target = createServer((req, res) => {
    hits.push({ host: String(req.headers["x-test-original-host"] ?? ""), authorization: (req.headers.authorization as string | undefined) ?? null });
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", () => r()));
  const origin = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
  k = await startKernel({ vars: { TEST_HTTP_ORIGINS: JSON.stringify({ "api.partner.test": origin }) } });
  A = api(k);
});

after(async () => {
  await k?.stop();
  await new Promise((r) => target?.close(r));
});

let counter = 0;
const uniqueName = (prefix = "k") => `${prefix}-${process.pid % 1000}-${++counter}`;

async function install(b: Bundle) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
}

// Calls one stub method through the probe plugin's `call` action.
async function stub(plugin: string, binding: string, method: string, args: unknown[] = []) {
  const res = await k.post(`/test/plugins/${plugin}/actions/call`, { input: { o: { binding, method, args } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.result as { ok: boolean; value?: any; error?: string };
}
async function stubOk(plugin: string, binding: string, method: string, args: unknown[] = []) {
  const r = await stub(plugin, binding, method, args);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.value;
}
async function stubFails(plugin: string, binding: string, method: string, args: unknown[], pattern: RegExp) {
  const r = await stub(plugin, binding, method, args);
  assert.equal(r.ok, false, `${method} should fail: ${JSON.stringify(r)}`);
  assert.match(r.error!, pattern);
}

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

describe("identity: first Owner, login, sessions, invites", () => {
  test("negative: setup needs the setup token and valid input", async () => {
    const body = { token: TEST_SECRETS.SETUP_TOKEN, email: "owner@example.test", name: "Owner", password: "owner-password-1" };
    const bad = [
      [{ ...body, token: "wrong" }, 403, "setup.token"],
      [{ ...body, token: undefined }, 403, "setup.token"],
      [{ ...body, email: "not-an-email" }, 400, "input.invalid"],
      [{ ...body, password: "short" }, 400, "input.invalid"],
      [{ ...body, name: "" }, 400, "input.invalid"],
    ] as const;
    for (const [b, status, code] of bad) {
      const r = await A.post("/setup", b);
      assert.equal(r.status, status, JSON.stringify(r.body));
      assert.equal(r.body.error.code, code);
    }
  });

  test("setup creates the first Owner with a secure session cookie", async () => {
    const r = await A.post("/setup", { token: TEST_SECRETS.SETUP_TOKEN, email: "Owner@Example.test", name: "Owner", password: "owner-password-1" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.user.role, "owner");
    assert.equal(r.body.user.email, "owner@example.test");
    const cookie = r.headers.get("set-cookie")!;
    assert.match(cookie, /^__Host-os_session=[A-Za-z0-9_-]{43};/);
    for (const attr of ["Path=/", "HttpOnly", "Secure", "SameSite=Strict"]) assert.ok(cookie.split("; ").includes(attr), `${attr} in ${cookie}`);
    assert.doesNotMatch(JSON.stringify(r.body), /password/i);
    owner = A.sessionFrom(r);
  });

  test("negative: setup works only once", async () => {
    const r = await A.post("/setup", { token: TEST_SECRETS.SETUP_TOKEN, email: "second@example.test", name: "Second", password: "second-password-1" });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, "setup.done");
  });

  test("login: right password signs in; a wrong password and an unknown email get the same answer", async () => {
    const ok = await A.post("/login", { email: "owner@example.test", password: "owner-password-1" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const s = A.sessionFrom(ok);
    assert.equal((await A.get("/me", s)).body.user.role, "owner");
    const wrong = await A.post("/login", { email: "owner@example.test", password: "owner-password-2" });
    const unknown = await A.post("/login", { email: "nobody@example.test", password: "owner-password-1" });
    for (const r of [wrong, unknown]) {
      assert.equal(r.status, 401);
      assert.equal(r.body.error.code, "auth.failed");
      assert.equal(r.headers.get("set-cookie"), null);
    }
    assert.equal(wrong.body.error.message, unknown.body.error.message);
  });

  test("negative: no session, a made-up session and a logged-out session are refused", async () => {
    assert.equal((await A.get("/me")).status, 401);
    assert.equal((await A.get("/me", { cookie: "__Host-os_session=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", user: owner.user })).status, 401);
    const s = A.sessionFrom(await A.post("/login", { email: "owner@example.test", password: "owner-password-1" }));
    assert.equal((await A.get("/me", s)).status, 200);
    const out = await A.post("/logout", {}, s);
    assert.equal(out.status, 200);
    assert.match(out.headers.get("set-cookie")!, /Max-Age=0/);
    assert.equal((await A.get("/me", s)).status, 401);
    assert.equal((await A.get("/me", owner)).status, 200, "other sessions stay valid");
  });

  test("the Owner invites a marketer and a staff member; each sets a password with a one-time token", async () => {
    marketer = await A.addUser(owner, "marketer", "marketer@example.test");
    staff = await A.addUser(owner, "staff", "staff@example.test");
    assert.equal((await A.get("/me", marketer)).body.user.role, "marketer");
    assert.equal((await A.get("/me", staff)).body.user.role, "staff");
    const users = (await A.get("/users", owner)).body.users as { email: string; role: string; active: boolean }[];
    assert.deepEqual(users.map((u) => [u.email, u.role, u.active]), [
      ["owner@example.test", "owner", true],
      ["marketer@example.test", "marketer", true],
      ["staff@example.test", "staff", true],
    ]);
  });

  test("negative: an invite token works once; an invited user cannot sign in before accepting", async () => {
    const inv = await A.post("/users", { email: "late@example.test", name: "Late", role: "staff" }, owner);
    assert.equal(inv.status, 201);
    assert.equal((await A.post("/login", { email: "late@example.test", password: "" })).status, 401);
    const first = await A.post("/invites/accept", { token: inv.body.inviteToken, password: "late-password-1" });
    assert.equal(first.status, 200);
    const again = await A.post("/invites/accept", { token: inv.body.inviteToken, password: "late-password-2" });
    assert.equal(again.status, 403);
    assert.equal(again.body.error.code, "invite.invalid");
    assert.equal((await A.post("/login", { email: "late@example.test", password: "late-password-1" })).status, 200);
    assert.equal((await A.post("/invites/accept", { token: "made-up", password: "late-password-3" })).status, 403);
  });

  test("negative: an expired session is refused", async () => {
    const s = await A.addUser(owner, "staff", "sess@example.test");
    assert.equal((await A.get("/me", s)).status, 200);
    const r = await k.post("/test/identity/expire", { kind: "sessions", email: "sess@example.test" });
    assert.equal(r.body.changed, 1);
    const me = await A.get("/me", s);
    assert.equal(me.status, 401);
    assert.equal(me.body.error.code, "auth.required");
    assert.equal((await A.post("/login", { email: "sess@example.test", password: "staff-password-1" })).status, 200, "a new login works");
  });

  test("negative: an expired invite is refused; the Owner can reissue it, and the old token stops working", async () => {
    const inv = await A.post("/users", { email: "inv-exp@example.test", name: "Late", role: "staff" }, owner);
    assert.equal((await k.post("/test/identity/expire", { kind: "invite", email: "inv-exp@example.test" })).body.changed, 1);
    const expired = await A.post("/invites/accept", { token: inv.body.inviteToken, password: "late-password-1" });
    assert.equal(expired.status, 403);
    assert.equal(expired.body.error.code, "invite.invalid");
    assert.equal((await A.post("/users", { email: "inv-exp@example.test", name: "Again", role: "staff" }, owner)).body.error.code, "user.exists");
    const again = await A.post(`/users/${inv.body.user.id}/invite`, {}, owner);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.notEqual(again.body.inviteToken, inv.body.inviteToken);
    assert.equal((await A.post("/invites/accept", { token: inv.body.inviteToken, password: "late-password-1" })).status, 403, "the old token is dead");
    assert.equal((await A.post("/invites/accept", { token: again.body.inviteToken, password: "late-password-1" })).status, 200);
    const active = await A.post(`/users/${inv.body.user.id}/invite`, {}, owner);
    assert.equal(active.status, 404, "a user who signed up cannot be reinvited");
    assert.equal(active.body.error.code, "invite.unknown");
  });

  test("negative: a duplicate email and a bad role are refused", async () => {
    assert.equal((await A.post("/users", { email: "staff@example.test", name: "Dup", role: "staff" }, owner)).body.error.code, "user.exists");
    assert.equal((await A.post("/users", { email: "x@example.test", name: "X", role: "admin" }, owner)).status, 400);
  });
});

// ---------------------------------------------------------------------------
// Issue #21: disable users, purge expired sessions, rehash, login rate limit
// ---------------------------------------------------------------------------

describe("users: disable, purge, rehash and the login rate limit (issue #21)", () => {
  const login = (email: string, password: string, ip?: string) =>
    A.call("POST", "/login", { body: { email, password }, headers: ip ? { "cf-connecting-ip": ip } : {} });
  const mcp = (token: string) =>
    k.request("POST", "/mcp", {
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
      body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    });
  const userRow = async (email: string) => (await k.get(`/test/identity/user-row?email=${encodeURIComponent(email)}`)).body.row;
  async function until(what: string, check: () => Promise<boolean>) {
    for (let i = 0; i < 50; i++) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.fail(`timed out waiting for ${what}`);
  }
  // Each rate-limit test starts with no recorded attempts.
  const clearAttempts = () => k.post("/test/identity/attempts/backdate", {}).then(() => k.request("GET", "/cdn-cgi/handler/scheduled?cron=*+*+*+*+*"));

  test("the Owner disables a user: every session and MCP token of theirs stops working, and they cannot sign in", async () => {
    const first = await A.addUser(owner, "marketer", "dis@example.test");
    const second = A.sessionFrom(await login("dis@example.test", "marketer-password-1"));
    const tok = await A.post("/mcp/tokens", { userId: first.user.id, label: "laptop" }, owner);
    assert.equal(tok.status, 201);
    assert.notEqual((await mcp(tok.body.token)).status, 401, "the token works before");

    const r = await A.post(`/users/${first.user.id}/disable`, {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.user.disabled, true);
    assert.equal(r.body.user.active, false);
    assert.equal(r.body.sessionsEnded, 2);
    assert.equal(r.body.tokensRevoked, 1);

    for (const s of [first, second]) assert.equal((await A.get("/me", s)).status, 401);
    assert.equal((await mcp(tok.body.token)).status, 401, "the token is refused");
    const tokens = (await A.get("/mcp/tokens", owner)).body.tokens as { id: string; revokedAt: string | null }[];
    assert.ok(tokens.find((t) => t.id === tok.body.info.id)!.revokedAt, "the token is listed as revoked");

    const denied = await login("dis@example.test", "marketer-password-1");
    const unknown = await login("nobody-here@example.test", "marketer-password-1");
    assert.equal(denied.status, 401);
    assert.equal(denied.body.error.code, "auth.failed");
    assert.equal(denied.body.error.message, unknown.body.error.message, "a disabled user gets the same answer as an unknown email");
    assert.equal(denied.headers.get("set-cookie"), null);

    const listed = ((await A.get("/users", owner)).body.users as { email: string; active: boolean; disabled: boolean }[]).find((u) => u.email === "dis@example.test")!;
    assert.deepEqual([listed.active, listed.disabled], [false, true]);
    assert.equal((await userRow("dis@example.test")).disabled_by, owner.user.id);
    assert.equal((await A.post("/mcp/tokens", { userId: first.user.id, label: "again" }, owner)).status, 404, "no new token for a disabled user");
    const twice = await A.post(`/users/${first.user.id}/disable`, {}, owner);
    assert.equal(twice.status, 409);
    assert.equal(twice.body.error.code, "user.disabled");
    assert.equal((await A.get("/me", owner)).status, 200, "the Owner's own session is untouched");
  });

  test("negative: an Owner cannot disable themself; an unknown user is 404; another Owner can be disabled", async () => {
    const self = await A.post(`/users/${owner.user.id}/disable`, {}, owner);
    assert.equal(self.status, 409);
    assert.equal(self.body.error.code, "user.self");
    assert.equal((await A.get("/me", owner)).status, 200);
    const none = await A.post("/users/no-such-user/disable", {}, owner);
    assert.equal(none.status, 404);
    assert.equal(none.body.error.code, "user.unknown");
    const owner2 = await A.addUser(owner, "owner", "owner2@example.test");
    assert.equal((await A.post(`/users/${owner.user.id}/disable`, {}, staff)).status, 403, "staff cannot disable");
    assert.equal((await A.post(`/users/${owner2.user.id}/disable`, {}, owner)).status, 200);
    assert.equal((await A.get("/me", owner2)).status, 401);
    assert.equal((await A.post(`/users/${owner.user.id}/disable`, {}, owner2)).status, 401, "the disabled Owner can no longer act");
  });

  test("negative: a disabled user who was only invited cannot accept the invite or be reinvited", async () => {
    const inv = await A.post("/users", { email: "inv-dis@example.test", name: "Never", role: "staff" }, owner);
    assert.equal((await A.post(`/users/${inv.body.user.id}/disable`, {}, owner)).status, 200);
    assert.equal((await userRow("inv-dis@example.test")).invite_hash, null);
    const accept = await A.post("/invites/accept", { token: inv.body.inviteToken, password: "never-password-1" });
    assert.equal(accept.status, 403);
    assert.equal(accept.body.error.code, "invite.invalid");
    assert.equal((await A.post(`/users/${inv.body.user.id}/invite`, {}, owner)).status, 404);
  });

  test("the Owner enables a disabled user: they sign in again with the same password; old sessions and tokens stay dead (issue #36)", async () => {
    const first = await A.addUser(owner, "marketer", "en@example.test");
    const tok = await A.post("/mcp/tokens", { userId: first.user.id, label: "laptop" }, owner);
    assert.equal((await A.post(`/users/${first.user.id}/disable`, {}, owner)).status, 200);
    assert.equal((await login("en@example.test", "marketer-password-1")).status, 401, "cannot sign in while disabled");

    const r = await A.post(`/users/${first.user.id}/enable`, {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([r.body.user.disabled, r.body.user.active], [false, true]);
    const row = await userRow("en@example.test");
    assert.deepEqual([row.disabled_at, row.disabled_by], [null, null]);

    assert.equal((await A.get("/me", first)).status, 401, "the old session stays ended");
    assert.equal((await mcp(tok.body.token)).status, 401, "the old token stays revoked");
    const again = await login("en@example.test", "marketer-password-1");
    assert.equal(again.status, 200, JSON.stringify(again.body));
    const fresh = A.sessionFrom(again);
    assert.equal((await A.get("/me", fresh)).status, 200);
    const next = await A.post("/mcp/tokens", { userId: first.user.id, label: "new" }, owner);
    assert.equal(next.status, 201, "a new token can be made");
    assert.notEqual((await mcp(next.body.token)).status, 401);
    assert.equal((await mcp(tok.body.token)).status, 401, "the old token is still refused");
  });

  test("negative: enabling is Owner only; an enabled or unknown user is refused", async () => {
    const u = await A.addUser(owner, "staff", "en2@example.test");
    assert.equal((await A.post(`/users/${u.user.id}/disable`, {}, owner)).status, 200);
    assert.equal((await A.post(`/users/${u.user.id}/enable`, {}, staff)).status, 403, "staff cannot enable");
    assert.equal((await A.post(`/users/${u.user.id}/enable`, {})).status, 401, "nobody signed in");
    assert.notEqual((await userRow("en2@example.test")).disabled_at, null, "still disabled");
    assert.equal((await A.post(`/users/${u.user.id}/enable`, {}, owner)).status, 200);
    const twice = await A.post(`/users/${u.user.id}/enable`, {}, owner);
    assert.equal(twice.status, 409);
    assert.equal(twice.body.error.code, "user.not_disabled");
    const none = await A.post("/users/no-such-user/enable", {}, owner);
    assert.equal(none.status, 404);
    assert.equal(none.body.error.code, "user.unknown");
  });

  test("a user disabled before accepting their invite is invited again by Enable; the old code stays dead, a new code works (issue #36)", async () => {
    const inv = await A.post("/users", { email: "inv-en@example.test", name: "Never", role: "staff" }, owner);
    assert.equal((await A.post(`/users/${inv.body.user.id}/disable`, {}, owner)).status, 200);
    const en = await A.post(`/users/${inv.body.user.id}/enable`, {}, owner);
    assert.equal(en.status, 200);
    assert.deepEqual([en.body.user.disabled, en.body.user.active], [false, false], "enabled, but without a password");
    assert.equal((await login("inv-en@example.test", "never-password-1")).status, 401);
    const old = await A.post("/invites/accept", { token: inv.body.inviteToken, password: "never-password-1" });
    assert.equal(old.status, 403, "the invite cleared at disable stays cleared");
    const fresh = await A.post(`/users/${inv.body.user.id}/invite`, {}, owner);
    assert.equal(fresh.status, 200);
    const ok = await A.post("/invites/accept", { token: fresh.body.inviteToken, password: "never-password-1" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await login("inv-en@example.test", "never-password-1")).status, 200);
  });

  test("expired sessions and old login attempts are purged by the scheduled handler", async () => {
    const s = await A.addUser(owner, "staff", "purge@example.test");
    assert.equal((await k.post("/test/identity/expire", { kind: "sessions", email: "purge@example.test" })).body.changed, 1);
    await login("purge@example.test", "wrong-password-xx");
    await k.post("/test/identity/attempts/backdate", {});
    const before = (await k.get("/test/identity/counts")).body;
    assert.ok(before.expiredSessions >= 1, JSON.stringify(before));
    assert.ok(before.loginAttempts >= 1, JSON.stringify(before));
    const res = await k.request("GET", `/cdn-cgi/handler/scheduled?cron=${encodeURIComponent("* * * * *")}`);
    assert.equal(res.status, 200);
    await until("the purge", async () => {
      const c = (await k.get("/test/identity/counts")).body;
      return c.expiredSessions === 0 && c.loginAttempts === 0;
    });
    assert.equal((await A.get("/me", s)).status, 401);
    assert.equal((await A.get("/me", owner)).status, 200, "live sessions are kept");
  });

  test("a sign-in with older hash parameters rehashes the password with today's, and only on success", async () => {
    await A.addUser(owner, "staff", "rehash@example.test");
    for (const [iterations, algorithm] of [
      [1000, null],
      [50_000, "pbkdf2-sha256"],
    ] as const) {
      assert.equal((await k.post("/test/identity/legacy-hash", { email: "rehash@example.test", password: "staff-password-1", iterations, algorithm })).body.changed, 1);
      const old = await userRow("rehash@example.test");
      assert.equal(old.pw_iterations, iterations);
      assert.equal((await login("rehash@example.test", "staff-password-2")).status, 401);
      assert.equal((await userRow("rehash@example.test")).pw_iterations, iterations, "a wrong password changes nothing");
      assert.equal((await login("rehash@example.test", "staff-password-1")).status, 200);
      const now = await userRow("rehash@example.test");
      assert.equal(now.pw_algorithm, "pbkdf2-sha256");
      assert.equal(now.pw_iterations, 100_000);
      assert.notEqual(now.pw_salt, old.pw_salt, "a fresh salt");
      assert.equal((await login("rehash@example.test", "staff-password-1")).status, 200, "the new hash verifies");
      assert.equal((await login("rehash@example.test", "staff-password-2")).status, 401);
    }
    // An algorithm the kernel does not know cannot be checked: refused, not an error.
    await k.post("/test/identity/legacy-hash", { email: "rehash@example.test", password: "staff-password-1", iterations: 1000, algorithm: "argon2id" });
    assert.equal((await login("rehash@example.test", "staff-password-1")).status, 401);
    await clearAttempts();
  });

  test("negative: repeated failed sign-ins for one email are refused with 429 and Retry-After, known or unknown email; success resets the count", async () => {
    await clearAttempts();
    await A.addUser(owner, "staff", "limit@example.test");
    for (let i = 0; i < 4; i++) assert.equal((await login("limit@example.test", "wrong-password-xx")).status, 401);
    assert.equal((await login("limit@example.test", "staff-password-1")).status, 200, "a success clears the failures");
    for (let i = 0; i < 5; i++) assert.equal((await login("limit@example.test", "wrong-password-xx")).status, 401, `failure ${i + 1}`);
    const blocked = await login("limit@example.test", "staff-password-1");
    assert.equal(blocked.status, 429, "even the right password waits");
    assert.equal(blocked.body.error.code, "auth.rate_limited");
    const wait = Number(blocked.headers.get("retry-after"));
    assert.ok(wait > 0 && wait <= 900, `retry-after ${wait}`);
    assert.equal(blocked.headers.get("set-cookie"), null);

    for (let i = 0; i < 5; i++) assert.equal((await login("ghost@example.test", "wrong-password-xx")).status, 401);
    assert.equal((await login("ghost@example.test", "wrong-password-xx")).status, 429, "an unknown email is limited the same way");

    assert.equal((await login("owner@example.test", "owner-password-1")).status, 200, "other emails are not affected");
    await k.post("/test/identity/attempts/backdate", {});
    assert.equal((await login("limit@example.test", "staff-password-1")).status, 200, "after the window it works again");
    await clearAttempts();
  });

  test("negative: repeated failed sign-ins from one IP are refused across emails; successful sign-ins do not count", async () => {
    await clearAttempts();
    for (let i = 0; i < 35; i++) assert.equal((await login("owner@example.test", "owner-password-1", "198.51.100.8")).status, 200, `success ${i + 1}`);
    for (let i = 0; i < 30; i++) assert.equal((await login(`spray-${i}@example.test`, "wrong-password-xx", "198.51.100.7")).status, 401, `failure ${i + 1}`);
    const blocked = await login("owner@example.test", "owner-password-1", "198.51.100.7");
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error.code, "auth.rate_limited");
    assert.equal((await login("owner@example.test", "owner-password-1", "198.51.100.9")).status, 200, "another address is not affected");
    await clearAttempts();
  });
});

// ---------------------------------------------------------------------------
// CSRF and roles
// ---------------------------------------------------------------------------

describe("CSRF: every state-changing route needs JSON and a same-origin Origin", () => {
  test("negative: a form post, a missing Origin and a foreign Origin are refused before anything changes", async () => {
    const before = (await A.get("/users", owner)).body.users.length;
    const body = { email: "csrf@example.test", name: "Csrf", role: "owner" };
    const attempts = [
      { headers: { "content-type": "application/x-www-form-urlencoded", origin: k.url.origin }, status: 415, code: "request.content_type" },
      { headers: { "content-type": "text/plain", origin: k.url.origin }, status: 415, code: "request.content_type" },
      { headers: { "content-type": "application/json", origin: "" }, status: 403, code: "csrf.origin" },
      { headers: { "content-type": "application/json", origin: "https://evil.example" }, status: 403, code: "csrf.origin" },
      { headers: { "content-type": "application/json", origin: "null" }, status: 403, code: "csrf.origin" },
    ];
    for (const a of attempts) {
      const headers: Record<string, string> = { cookie: owner.cookie, "content-type": a.headers["content-type"] };
      if (a.headers.origin) headers.origin = a.headers.origin;
      const r = await k.request("POST", "/api/users", { body: JSON.stringify(body), headers });
      assert.equal(r.status, a.status, JSON.stringify([a, r.body]));
      assert.equal(r.body.error.code, a.code);
    }
    assert.equal((await A.get("/users", owner)).body.users.length, before, "no user was created");
  });

  test("negative: login and setup are CSRF-checked too (no login CSRF)", async () => {
    const r = await k.request("POST", "/api/login", { body: JSON.stringify({ email: "owner@example.test", password: "owner-password-1" }), headers: { "content-type": "application/json", origin: "https://evil.example" } });
    assert.equal(r.status, 403);
    assert.equal(r.headers.get("set-cookie"), null);
  });

  test("a JSON body that is not an object is refused", async () => {
    const r = await k.request("POST", "/api/logout", { body: "[1]", headers: { "content-type": "application/json", origin: k.url.origin, cookie: staff.cookie } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, "request.json");
  });
});

describe("roles: every route declares who may call it", () => {
  let routes: { method: string; path: string; access: "public" | string[] }[];
  before(async () => {
    routes = (await k.get("/test/api-routes")).body.routes;
  });
  const concrete = (path: string) => path.replace(":name", "nobody-plugin").replace(":action", "x").replace(":credential", "x").replace(":id", "x");

  test("every route Hono registered under /api was declared through route(), with its access rule", async () => {
    const registered = (await k.get("/test/api-routes")).body.registered as { method: string; path: string }[];
    // The CSRF middleware and the 404 catch-all are the only other entries.
    const others = registered.filter((r) => !(r.method === "ALL" && r.path === "/*"));
    assert.equal(registered.length - others.length, 2, JSON.stringify(registered));
    assert.deepEqual(
      others.map((r) => `${r.method} ${r.path}`).sort(),
      routes.map((r) => `${r.method} ${r.path}`).sort(),
    );
  });

  test("negative: every state-changing route, and PUT and PATCH on every path, refuse a foreign Origin and a non-JSON body", async () => {
    const paths = [...new Set(routes.map((r) => concrete(r.path)))];
    const targets = [
      ...routes.filter((r) => r.method !== "GET").map((r) => [r.method, concrete(r.path)] as const),
      ...paths.flatMap((p) => (["POST", "PUT", "PATCH", "DELETE"] as const).map((m) => [m, p] as const)),
    ];
    for (const [method, path] of targets) {
      const foreign = await k.request(method, `/api${path}`, { body: "{}", headers: { "content-type": "application/json", origin: "https://evil.example", cookie: owner.cookie } });
      assert.equal(foreign.status, 403, `${method} ${path} foreign origin`);
      assert.equal(foreign.body.error.code, "csrf.origin");
      const form = await k.request(method, `/api${path}`, { body: "a=b", headers: { "content-type": "application/x-www-form-urlencoded", origin: k.url.origin, cookie: owner.cookie } });
      assert.equal(form.status, 415, `${method} ${path} form body`);
      const none = await k.request(method, `/api${path}`, { body: "{}", headers: { "content-type": "application/json", cookie: owner.cookie } });
      assert.equal(none.status, 403, `${method} ${path} no origin`);
    }
  });

  test("only setup, login, accepting an invite, the theme's stylesheet (issue #259) and sign-in through a provider (issue #375) are public", () => {
    assert.deepEqual(routes.filter((r) => r.access === "public").map((r) => `${r.method} ${r.path}`).sort(), [
      "GET /signin/:id/callback",
      "GET /signin/providers",
      "GET /theme.css",
      "POST /invites/accept",
      "POST /login",
      "POST /setup",
      "POST /signin/:id/start",
      "POST /signin/recover",
    ]);
  });

  test("negative: every other route answers 401 without a session", async () => {
    for (const r of routes.filter((r) => r.access !== "public")) {
      const res = await A.call(r.method, concrete(r.path));
      assert.equal(res.status, 401, `${r.method} ${r.path}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error.code, "auth.required");
    }
  });

  test("negative: Owner-only routes answer 403 to a marketer and to staff", async () => {
    const ownerOnly = routes.filter((r) => Array.isArray(r.access) && r.access.length === 1 && r.access[0] === "owner");
    assert.deepEqual(ownerOnly.map((r) => `${r.method} ${r.path}`).sort(), [
      "DELETE /plugins/:name/credentials/:credential",
      "DELETE /plugins/:name/inbound/keys/:id",
      "DELETE /settings/provider-events/:name/secret",
      "DELETE /settings/signin/providers/:id",
      "DELETE /suppressions/:id",
      "GET /backups",
      "GET /backups/available",
      "GET /backups/runs/:id",
      "GET /contact-deletions",
      "GET /do-not-contact/removals",
      "GET /kept-data",
      "GET /mcp/tokens",
      "GET /plugins/:name/credentials",
      "GET /plugins/:name/inbound",
      "GET /plugins/:name/log",
      "GET /settings/provider-events",
      "GET /settings/signin",
      "GET /suppressions",
      "GET /suppressions/removals",
      "GET /users",
      "POST /appearance",
      "POST /backups/destination",
      "POST /backups/dry-run",
      "POST /backups/key",
      "POST /backups/restore",
      "POST /backups/run",
      "POST /backups/runs/:id/stop",
      "POST /backups/settings",
      "POST /backups/vault-keys/remove",
      "POST /catalog/:name/request",
      "POST /contacts/:id/delete",
      "POST /do-not-contact/check",
      "POST /do-not-contact/remove",
      "POST /kept-data/:name/delete",
      "POST /mcp/tokens",
      "POST /mcp/tokens/:id/approve-switch",
      "POST /mcp/tokens/:id/build-switch",
      "POST /mcp/tokens/:id/revoke",
      "POST /plugins/:name/credentials/:credential",
      "POST /plugins/:name/inbound/keys",
      "POST /plugins/:name/inbound/public",
      "POST /plugins/:name/uninstall",
      "POST /settings/business",
      "POST /settings/email",
      "POST /settings/files",
      "POST /settings/provider-events/:name/secret",
      "POST /settings/sending",
      "POST /settings/signin/passwords",
      "POST /settings/signin/providers",
      "POST /settings/signin/providers/:id",
      "POST /users",
      "POST /users/:id/disable",
      "POST /users/:id/enable",
      "POST /users/:id/invite",
    ]);
    for (const r of ownerOnly) {
      for (const s of [marketer, staff]) {
        const res = await A.call(r.method, concrete(r.path), { session: s, body: {} });
        assert.equal(res.status, 403, `${r.method} ${r.path} as ${s.user.role}`);
        assert.equal(res.body.error.code, "auth.forbidden");
      }
    }
  });

  // Issue #428 (F-17): every access list, not only the Owner's: a role not on
  // a route's list is refused before the handler runs.
  test("negative: every route with an access list answers 403 to each role not on it", async () => {
    const ALL = ["owner", "marketer", "staff"];
    const limited = routes.filter((r) => Array.isArray(r.access) && ALL.some((role) => !r.access.includes(role)));
    const sessions = { owner, marketer, staff } as Record<string, typeof owner>;
    for (const r of routes) if (Array.isArray(r.access)) for (const role of r.access) assert.ok(ALL.includes(role), `${r.method} ${r.path}: unknown role ${role}`);
    const ownerMarketer = limited.filter((r) => r.access.length === 2 && r.access.includes("owner") && r.access.includes("marketer")).map((r) => `${r.method} ${r.path}`);
    for (const known of ["POST /pages/unpublish", "POST /store/:kind", "POST /store/:kind/:id", "POST /store/:kind/:id/delete"]) assert.ok(ownerMarketer.includes(known), `${known} is for Owners and Marketers: ${ownerMarketer.join(", ")}`);
    let checked = 0;
    for (const r of limited) {
      for (const role of ALL.filter((x) => !r.access.includes(x))) {
        const res = await A.call(r.method, concrete(r.path), { session: sessions[role], body: {} });
        assert.equal(res.status, 403, `${r.method} ${r.path} as ${role}: ${JSON.stringify(res.body)}`);
        assert.equal(res.body.error.code, "auth.forbidden", `${r.method} ${r.path} as ${role}`);
        checked++;
      }
    }
    assert.ok(checked > limited.length, "Staff, at least, is refused on every list");
  });

  test("an unknown /api route is 404", async () => {
    const r = await A.get("/nothing-here", owner);
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, "route.unknown");
  });
});

// ---------------------------------------------------------------------------
// Plugins through the shell API
// ---------------------------------------------------------------------------

describe("plugins: the shell API (docs/shell.md section 4)", () => {
  const probe = uniqueName("probe");
  before(async () => {
    await install(exampleBundle());
    await install(bundle({ name: probe, scopes: [] }));
  });

  test("GET /api/plugins lists installed plugins for every role", async () => {
    for (const s of [owner, marketer, staff]) {
      const r = await A.get("/plugins", s);
      assert.equal(r.status, 200);
      const studio = r.body.plugins.find((p: { name: string }) => p.name === "event-checkin");
      // The badges' facts are an Owner's (issue #270).
      assert.deepEqual(studio, { name: "event-checkin", displayName: "Event check-in", version: "1.3.0", icon: null, ...(s === owner ? { updateWaiting: false, failing: false } : {}) });
    }
  });

  test("GET /api/plugins/:name/ui returns the installed ui.json; unknown is 404 plugin.unknown", async () => {
    const r = await A.get("/plugins/event-checkin/ui", staff);
    assert.equal(r.status, 200);
    assert.equal(r.body.displayName, "Event check-in");
    assert.deepEqual(r.body.ui, JSON.parse(exampleBundle()["ui.json"]));
    for (const name of ["not-installed", "Bad_Name", "x"]) {
      const u = await A.get(`/plugins/${name}/ui`, staff);
      assert.equal(u.status, 404);
      assert.equal(u.body.error.code, "plugin.unknown");
    }
  });

  test("an action runs with origin ui and the signed-in user as actor; a body cannot set the actor", async () => {
    const r = await A.post(`/plugins/${probe}/actions/context`, { input: {}, actor: { userId: "forged", role: "owner" } }, staff);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.result, { origin: "ui", actor: { userId: staff.user.id, role: "staff" } });
  });

  test("negative: unknown action 404 action.unknown, bad input 400 input.invalid with issues, unknown plugin 404", async () => {
    const unknown = await A.post("/plugins/event-checkin/actions/deleteEverything", { input: {} }, staff);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error.code, "action.unknown");
    const bad = await A.post("/plugins/event-checkin/actions/checkIn", { input: { name: "A", phone: "5550100111", session: "party", interest: "x" } }, staff);
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, "input.invalid");
    assert.equal(bad.body.error.issues[0].path, "/session");
    const none = await A.post("/plugins/not-installed/actions/x", { input: {} }, staff);
    assert.equal(none.status, 404);
    assert.equal(none.body.error.code, "plugin.unknown");
  });

  test("checkIn through the API writes the contact and its timeline to the business graph", async () => {
    const r = await A.post("/plugins/event-checkin/actions/checkIn", { input: { name: "Visitor <b>", phone: "(555) 010-2020", session: "demo", interest: "pricing" } }, staff);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const c = await A.get(`/contacts/${r.body.result.contactId}`, marketer);
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.equal(c.body.contact.phone, "5550102020");
    assert.deepEqual(c.body.contact.name, { kind: "untrusted_text", text: "Visitor <b>", source: "plugin" });
    assert.deepEqual(c.body.contact.tags, ["visitor"]);
    const visits = c.body.history;
    assert.equal(visits.length, 1);
    assert.equal(visits[0].source, "event-checkin");
    assert.equal(visits[0].kind, "visit");
    assert.equal(visits[0].summary.text, "Visit: demo, interested in pricing");
    const found = await A.get("/contacts?text=Visitor", staff);
    assert.ok(found.body.contacts.some((x: { id: string }) => x.id === r.body.result.contactId));
    assert.equal((await A.get("/contacts/does-not-exist", staff)).status, 404);
    assert.equal((await A.get("/contacts?limit=1000", staff)).status, 400);
  });
});

// ---------------------------------------------------------------------------
// Vault
// ---------------------------------------------------------------------------

describe("vault: the Owner connects keys; stored encrypted; only the gateway reads them", () => {
  const name = uniqueName("vault");
  const SECRET = "sk_vault_secret_never_shown";
  before(async () => {
    await install(
      bundle({
        name,
        scopes: ["http.read"],
        http: { allowedHosts: ["api.partner.test"], credentials: [{ name: "partner-key", description: "Partner key.", hosts: ["api.partner.test"] }] },
      }),
    );
  });

  test("the Owner connects a declared key; the API never returns it", async () => {
    const before = await A.get(`/plugins/${name}/credentials`, owner);
    assert.deepEqual(before.body.credentials, [{ name: "partner-key", description: "Partner key.", hosts: ["api.partner.test"], sentAs: "authorization: Bearer <credential partner-key>", kind: "secret", fields: ["secret"], connected: false }]);
    const put = await A.post(`/plugins/${name}/credentials/partner-key`, { secret: SECRET }, owner);
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const after = await A.get(`/plugins/${name}/credentials`, owner);
    assert.equal(after.body.credentials[0].connected, true);
    assert.equal(after.body.credentials[0].updatedBy, owner.user.id);
    assert.doesNotMatch(JSON.stringify(after.body), new RegExp(SECRET));
  });

  test("at rest the secret is AES-GCM ciphertext, not the secret", async () => {
    const rows = (await k.get("/test/vault/rows")).body.rows.filter((r: { plugin: string }) => r.plugin === name);
    assert.equal(rows.length, 1);
    assert.doesNotMatch(JSON.stringify(rows), /sk_vault/);
    assert.equal(Buffer.from(rows[0].iv, "base64").length, 12);
  });

  test("the gateway adds the vault secret; the plugin never sees it", async () => {
    const r = await stubOk(name, "HTTP", "get", [{ url: "https://api.partner.test/v", credential: "partner-key" }]);
    assert.equal(r.status, 200);
    assert.equal(hits.at(-1)!.authorization, `Bearer ${SECRET}`);
    assert.doesNotMatch(JSON.stringify(r), new RegExp(SECRET));
    const env = await k.post(`/test/plugins/${name}/actions/envKeys`, { input: {} });
    assert.deepEqual(env.body.result, ["HTTP"]);
  });

  test("negative: an undeclared key, an unknown plugin and an empty secret are refused", async () => {
    assert.equal((await A.post(`/plugins/${name}/credentials/other-key`, { secret: "x" }, owner)).body.error.code, "credential.unknown");
    assert.equal((await A.post(`/plugins/not-installed/credentials/partner-key`, { secret: "x" }, owner)).body.error.code, "plugin.unknown");
    assert.equal((await A.post(`/plugins/${name}/credentials/partner-key`, { secret: "" }, owner)).status, 400);
  });

  test("the Owner can disconnect a key; the gateway then refuses to send with it", async () => {
    const del = await A.call("DELETE", `/plugins/${name}/credentials/partner-key`, { session: owner });
    assert.equal(del.status, 200, JSON.stringify(del.body));
    await stubFails(name, "HTTP", "get", [{ url: "https://api.partner.test/v", credential: "partner-key" }], /not connected yet/);
  });
});

describe("vault without VAULT_KEY fails closed", () => {
  let nokey: Started;
  before(async () => {
    nokey = await startKernel({ secrets: { VAULT_KEY: null, SETUP_TOKEN: null } });
  });
  after(async () => {
    await nokey?.stop();
  });

  test("negative: no setup without SETUP_TOKEN, and no key can be stored without VAULT_KEY", async () => {
    const B = api(nokey);
    const setup = await B.post("/setup", { token: "", email: "o@example.test", name: "O", password: "owner-password-1" });
    assert.equal(setup.status, 503);
    assert.equal(setup.body.error.code, "setup.unavailable");
    const name = "nokey-plugin";
    const res = await nokey.post("/test/plugins/install", {
      bundle: bundle({ name, scopes: ["http.read"], http: { allowedHosts: ["api.partner.test"], credentials: [{ name: "k", description: "K.", hosts: ["api.partner.test"] }] } }),
    });
    await nokey.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "o" });
    const put = await nokey.post(`/test/plugins/${name}/credentials`, { name: "k", secret: "x" });
    assert.equal(put.status, 500);
    assert.match(JSON.stringify(put.body), /VAULT_KEY/);
    assert.deepEqual((await nokey.get("/test/vault/rows")).body.rows, []);
  });
});

// ---------------------------------------------------------------------------
// Business graph through the CRM stub
// ---------------------------------------------------------------------------

describe("business graph: the CRM stub on D1", () => {
  const name = uniqueName("crm");
  const reader = uniqueName("crmread");
  before(async () => {
    await install(bundle({ name, scopes: ["crm.contacts.write", "crm.timeline.write", "crm.timeline.read"] }));
    await install(bundle({ name: reader, scopes: ["crm.contacts.read"] }));
  });

  test("upsertContact creates, then matches by email first and phone second", async () => {
    const a = await stubOk(name, "CRM", "upsertContact", [{ email: "Ann@Example.test", name: "Ann", tags: ["a"] }]);
    assert.equal(a.created, true);
    assert.equal(a.contact.email, "ann@example.test");
    const byEmail = await stubOk(name, "CRM", "upsertContact", [{ email: "ann@example.test", phone: "+1 555 000 3333", tags: ["b"] }]);
    assert.equal(byEmail.created, false);
    assert.equal(byEmail.contact.id, a.contact.id);
    assert.equal(byEmail.contact.phone, "+15550003333");
    assert.deepEqual(byEmail.contact.tags, ["a", "b"]);
    assert.deepEqual(byEmail.contact.name, { kind: "untrusted_text", text: "Ann", source: "plugin" }, "name kept when not given");
    const byPhone = await stubOk(name, "CRM", "upsertContact", [{ phone: "+1-555-000-3333", notes: "prefers mornings" }]);
    assert.equal(byPhone.contact.id, a.contact.id);
    assert.equal(byPhone.contact.notes.text, "prefers mornings");
    const read = await stubOk(reader, "CRM", "getContact", [a.contact.id]);
    assert.equal(read.email, "ann@example.test");
    assert.equal((await stubOk(reader, "CRM", "findContacts", [{ phone: "+15550003333" }]))[0].id, a.contact.id);
  });

  test("negative: invalid contact input is refused and stores nothing", async () => {
    const cases: [unknown, RegExp][] = [
      [{ name: "No key" }, /needs an email or a phone/],
      [{ email: "not an email" }, /not a valid address/],
      [{ phone: "12" }, /7 to 15 digits/],
      [{ email: "x@example.test", source: "core" }, /unknown field source/],
      [{ email: "x@example.test", tags: ["a".repeat(41)] }, /tag/],
      [{ email: "x@example.test", name: "n".repeat(201) }, /name/],
    ];
    for (const [input, re] of cases) await stubFails(name, "CRM", "upsertContact", [input], re);
    assert.deepEqual(await stubOk(reader, "CRM", "findContacts", [{ email: "x@example.test" }]), []);
  });

  test("negative: an email and a phone that belong to two different contacts are refused", async () => {
    await stubOk(name, "CRM", "upsertContact", [{ email: "b1@example.test" }]);
    await stubOk(name, "CRM", "upsertContact", [{ phone: "5550004444" }]);
    await stubFails(name, "CRM", "upsertContact", [{ email: "b1@example.test", phone: "5550004444" }], /two different contacts/);
  });

  test("parallel upserts of the same new contact all succeed with one contact (the lost-race path itself is in crm.unit.test.ts)", async () => {
    for (let i = 0; i < 3; i++) {
      const email = `race-${i}-${Date.now()}@example.test`;
      const results = await Promise.all([1, 2, 3, 4].map(() => stub(name, "CRM", "upsertContact", [{ email }])));
      for (const r of results) assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(new Set(results.map((r) => r.value.contact.id)).size, 1);
      assert.equal(results.filter((r) => r.value.created).length, 1);
    }
  });

  test("findContacts text search treats % and _ as text", async () => {
    await stubOk(name, "CRM", "upsertContact", [{ email: "pct@example.test", name: "100% Offers" }]);
    const hit = await stubOk(reader, "CRM", "findContacts", [{ text: "100%" }]);
    assert.deepEqual(hit.map((c: { email: string }) => c.email), ["pct@example.test"]);
    const none = await stubOk(reader, "CRM", "findContacts", [{ text: "%" }]);
    assert.ok(none.every((c: { name: { text: string } | null }) => c.name?.text.includes("%")), JSON.stringify(none));
  });

  test("the timeline is append only, marked with the plugin's name, newest first", async () => {
    const { contact } = await stubOk(name, "CRM", "upsertContact", [{ email: "t@example.test" }]);
    const e1 = await stubOk(name, "CRM", "appendHistory", [contact.id, { kind: "studio.visit", summary: "first", at: "2026-01-01T10:00:00Z" }]);
    await stubOk(name, "CRM", "appendHistory", [contact.id, { kind: "studio.visit", summary: "second", data: { n: 2 }, at: "2026-01-02T10:00:00Z" }]);
    assert.equal(e1.source, name);
    const h = await stubOk(name, "CRM", "getHistory", [contact.id]);
    assert.deepEqual(h.map((e: { summary: { text: string } }) => e.summary.text), ["second", "first"]);
    assert.deepEqual(h[0].data, { kind: "untrusted_data", value: { n: 2 }, source: "plugin" });
    const older = await stubOk(name, "CRM", "getHistory", [contact.id, { before: "2026-01-02T00:00:00Z" }]);
    assert.deepEqual(older.map((e: { summary: { text: string } }) => e.summary.text), ["first"]);
    await stubFails(name, "CRM", "appendHistory", [contact.id, { kind: "x", summary: "s", source: "core" }], /unknown field source/);
    await stubFails(name, "CRM", "appendHistory", ["no-such-contact", { kind: "x", summary: "s" }], /does not exist/);
    await stubFails(name, "CRM", "appendHistory", [contact.id, { kind: "Bad Kind", summary: "s" }], /kind/);
    await stubFails(name, "CRM", "appendHistory", [contact.id, { kind: "x", summary: "s", at: "yesterday" }], /ISO 8601/);
    await stubFails(name, "CRM", "appendHistory", [contact.id, { kind: "x", summary: "s", at: "9999-01-01T00:00:00Z" }], /more than one day in the future/);
    const soon = new Date(Date.now() + 3600_000).toISOString();
    assert.equal((await stubOk(name, "CRM", "appendHistory", [contact.id, { kind: "x", summary: "soon", at: soon }])).at, soon, "an hour ahead is allowed");
  });

  test("negative: a read-only plugin cannot write", async () => {
    await stubFails(reader, "CRM", "upsertContact", [{ email: "ro@example.test" }], /not granted/);
    await stubFails(reader, "CRM", "appendHistory", ["x", { kind: "x", summary: "s" }], /not granted/);
  });
});
