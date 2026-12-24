// Identity (pillar 1): workspace users with roles, password login, sessions.
//
// Why passwords with PBKDF2: it needs no third-party service (no email
// sender for magic links), works with the Web Crypto API the Workers runtime
// has, and passkeys need a browser ceremony and a library the shell does not
// have yet. The first Owner signs up with a one-time setup token held as a
// Worker secret (SETUP_TOKEN), and only while the workspace has no users. The
// Owner then adds users; each gets a one-time invite token to set a password.
//
// Sessions: a random 256-bit token in an HttpOnly, Secure, SameSite=Strict
// cookie with the __Host- prefix. Only its SHA-256 is stored, so a database
// read does not give a usable session.
import { database } from "./schema.ts";
import type { KernelEnv } from "./env.ts";
import { sha256 } from "./env.ts";

export type Role = "owner" | "marketer" | "staff";
export const ROLES: readonly Role[] = ["owner", "marketer", "staff"];

// active: has joined (set a password or linked a sign-in provider, issue
// #375) and is not disabled. disabled: an Owner turned the account off
// (disableUser); it cannot sign in, and its sessions and MCP tokens no longer
// work. A user who is neither is invited and has not joined yet.
export type User = { id: string; email: string; name: string; role: Role; createdAt: string; active: boolean; disabled: boolean };

// PBKDF2-SHA256. 100,000 iterations is the most the deployed Workers runtime
// accepts for PBKDF2 (a known workerd limit; the local runtime accepts more).
// Current OWASP guidance for PBKDF2-SHA256 is 600,000, so this is below it;
// docs/kernel.md says so. The algorithm and the count are stored per user,
// so either can be changed: a sign-in with older parameters rehashes the
// password with these (checkLogin).
export const PW_ALGORITHM = "pbkdf2-sha256";
export const PBKDF2_ITERATIONS = 100_000;
export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 256;
export const SESSION_COOKIE = "__Host-os_session";
export const SESSION_HOURS = 12;
const INVITE_HOURS = 72;

const enc = new TextEncoder();

export function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
export function unb64(text: string): Uint8Array {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
const b64url = (bytes: Uint8Array) => b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export const randomToken = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

// Constant-time comparison of two equal-length byte strings.
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// Compares two strings without leaking where they differ: both are hashed
// first, so the comparison is over equal-length digests.
export async function sameSecret(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  return sameBytes(new Uint8Array(x), new Uint8Array(y));
}

export async function hashPassword(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256));
}

export function passwordProblem(password: unknown): string | null {
  if (typeof password !== "string") return "password must be a string";
  if (password.length < PASSWORD_MIN) return `password must be at least ${PASSWORD_MIN} characters`;
  if (password.length > PASSWORD_MAX) return `password must be at most ${PASSWORD_MAX} characters`;
  return null;
}

// NUL and other controls (Cc), format characters such as bidi controls and
// zero-width characters (Cf), and the line and paragraph separators U+2028
// and U+2029. Nothing here can be seen, so an address holding one would be a
// second contact beside the plain address. Issue #224.
export const HIDDEN_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

const EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
export function normalizeEmail(email: unknown): string | null {
  if (typeof email !== "string") return null;
  const e = email.trim().toLowerCase();
  return e.length <= 254 && !HIDDEN_CHARS.test(e) && EMAIL.test(e) ? e : null;
}

type UserRow = {
  id: string;
  email: string;
  name: string;
  role: Role;
  pw_hash: string | null;
  pw_salt: string | null;
  pw_iterations: number | null;
  pw_algorithm: string | null;
  created_at: string;
  disabled_at: string | null;
  joined_at: string | null;
};

const toUser = (r: UserRow): User => ({
  id: r.id,
  email: r.email,
  name: r.name,
  role: r.role,
  createdAt: r.created_at,
  active: r.joined_at !== null && r.disabled_at === null,
  disabled: r.disabled_at !== null,
});

export async function userCount(env: KernelEnv): Promise<number> {
  const db = await database(env);
  return (await db.prepare("SELECT COUNT(*) AS n FROM users").first<{ n: number }>())!.n;
}

export async function getUser(env: KernelEnv, id: string): Promise<User | null> {
  const db = await database(env);
  const row = await db.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<UserRow>();
  return row ? toUser(row) : null;
}

export async function listUsers(env: KernelEnv, filter: { roles?: readonly Role[] } = {}): Promise<User[]> {
  const db = await database(env);
  const rows = (await db.prepare("SELECT * FROM users ORDER BY created_at, id").all<UserRow>()).results;
  return rows.map(toUser).filter((u) => !filter.roles || filter.roles.includes(u.role));
}

export type Refused = { ok: false; status: 400 | 401 | 403 | 404 | 409 | 429 | 503; code: string; message: string; retryAfter?: number };
export const refuse = (status: Refused["status"], code: string, message: string): Refused => ({ ok: false, status, code, message });

// Issue #375: whether password sign-in is allowed (an Owner's switch, on
// unless turned off; signin.ts changes it). Off: a password sign-in and an
// invite accepted with a password are refused; providers still work, and
// SETUP_TOKEN recovery turns it back on.
export async function passwordsAllowed(env: KernelEnv): Promise<boolean> {
  const db = await database(env);
  const row = await db.prepare("SELECT passwords FROM signin_settings WHERE id = 1").first<{ passwords: number }>();
  return row ? row.passwords === 1 : true;
}
const PASSWORDS_OFF = refuse(403, "auth.passwords_off", "Password sign-in is turned off for this workspace. Use a sign-in provider.");

export async function storePassword(password: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await hashPassword(password, salt, PBKDF2_ITERATIONS);
  return { pw_hash: b64(hash), pw_salt: b64(salt), pw_iterations: PBKDF2_ITERATIONS, pw_algorithm: PW_ALGORITHM };
}

// First Owner. Allowed once: only while there are no users, and only with
// the setup token from the Worker secret. Without the secret, setup is off.
export async function setupOwner(env: KernelEnv, input: { token?: unknown; email?: unknown; name?: unknown; password?: unknown }): Promise<{ ok: true; user: User } | Refused> {
  if (!env.SETUP_TOKEN) return refuse(503, "setup.unavailable", "Setup is not configured on this server.");
  if (typeof input.token !== "string" || !(await sameSecret(input.token, env.SETUP_TOKEN))) return refuse(403, "setup.token", "The setup token is not valid.");
  const email = normalizeEmail(input.email);
  if (!email) return refuse(400, "input.invalid", "A valid email is required.");
  if (typeof input.name !== "string" || input.name.trim() === "" || input.name.length > 120) return refuse(400, "input.invalid", "A name of 1 to 120 characters is required.");
  const pw = passwordProblem(input.password);
  if (pw) return refuse(400, "input.invalid", pw);
  const db = await database(env);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const stored = await storePassword(input.password as string);
  // The count check and the insert are one statement, so two setup requests
  // at once cannot both create an Owner.
  const res = await db
    .prepare(
      "INSERT INTO users (id, email, name, role, pw_hash, pw_salt, pw_iterations, pw_algorithm, created_at, joined_at) SELECT ?, ?, ?, 'owner', ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users)",
    )
    .bind(id, email, input.name.trim(), stored.pw_hash, stored.pw_salt, stored.pw_iterations, stored.pw_algorithm, now, now)
    .run();
  if (res.meta.changes !== 1) return refuse(409, "setup.done", "This workspace already has an owner.");
  return { ok: true, user: (await getUser(env, id))! };
}

// The Owner adds a user. The user has no password until they accept the
// invite token, which is returned once and stored only as a hash.
export async function inviteUser(env: KernelEnv, input: { email?: unknown; name?: unknown; role?: unknown }): Promise<{ ok: true; user: User; inviteToken: string; expiresAt: string } | Refused> {
  const email = normalizeEmail(input.email);
  if (!email) return refuse(400, "input.invalid", "A valid email is required.");
  if (typeof input.name !== "string" || input.name.trim() === "" || input.name.length > 120) return refuse(400, "input.invalid", "A name of 1 to 120 characters is required.");
  if (!ROLES.includes(input.role as Role)) return refuse(400, "input.invalid", "role must be owner, marketer or staff.");
  const db = await database(env);
  const token = randomToken();
  const id = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + INVITE_HOURS * 3600_000).toISOString();
  try {
    await db
      .prepare("INSERT INTO users (id, email, name, role, invite_hash, invite_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(id, email, input.name.trim(), input.role, await sha256(token), expiresAt, new Date().toISOString())
      .run();
  } catch (err) {
    if (/UNIQUE/i.test(String(err))) return refuse(409, "user.exists", "A user with this email already exists.");
    throw err;
  }
  return { ok: true, user: (await getUser(env, id))!, inviteToken: token, expiresAt };
}

export async function acceptInvite(env: KernelEnv, input: { token?: unknown; password?: unknown }): Promise<{ ok: true; user: User } | Refused> {
  if (typeof input.token !== "string" || input.token === "") return refuse(400, "input.invalid", "token is required.");
  const pw = passwordProblem(input.password);
  if (pw) return refuse(400, "input.invalid", pw);
  if (!(await passwordsAllowed(env))) return PASSWORDS_OFF;
  const db = await database(env);
  const tokenHash = await sha256(input.token);
  // Check the token before the KDF, so a made-up token costs no PBKDF2 run.
  const found = await db
    .prepare("SELECT id FROM users WHERE invite_hash = ? AND invite_expires_at > ? AND joined_at IS NULL AND disabled_at IS NULL")
    .bind(tokenHash, new Date().toISOString())
    .first<{ id: string }>();
  if (!found) return refuse(403, "invite.invalid", "The invite is not valid or has expired.");
  const stored = await storePassword(input.password as string);
  // One conditional UPDATE with the same conditions: the token is used once
  // and only before it expires, even if two requests race.
  const row = await db
    .prepare(
      "UPDATE users SET pw_hash = ?, pw_salt = ?, pw_iterations = ?, pw_algorithm = ?, invite_hash = NULL, invite_expires_at = NULL, joined_at = ? WHERE invite_hash = ? AND invite_expires_at > ? AND joined_at IS NULL AND disabled_at IS NULL RETURNING *",
    )
    .bind(stored.pw_hash, stored.pw_salt, stored.pw_iterations, stored.pw_algorithm, new Date().toISOString(), tokenHash, new Date().toISOString())
    .first<UserRow>();
  if (!row) return refuse(403, "invite.invalid", "The invite is not valid or has expired.");
  return { ok: true, user: toUser(row) };
}

// The Owner issues a new invite token for a user who has not set a password
// yet (for example after the first invite expired). The old token stops
// working. A user who already signed up, or who is disabled, cannot be
// reinvited this way.
export async function reissueInvite(env: KernelEnv, userId: string): Promise<{ ok: true; user: User; inviteToken: string; expiresAt: string } | Refused> {
  const db = await database(env);
  const token = randomToken();
  const expiresAt = new Date(Date.now() + INVITE_HOURS * 3600_000).toISOString();
  const row = await db
    .prepare("UPDATE users SET invite_hash = ?, invite_expires_at = ? WHERE id = ? AND joined_at IS NULL AND disabled_at IS NULL RETURNING *")
    .bind(await sha256(token), expiresAt, userId)
    .first<UserRow>();
  if (!row) return refuse(404, "invite.unknown", "No pending invite for this user.");
  return { ok: true, user: toUser(row), inviteToken: token, expiresAt };
}

// A fixed salt for the dummy hash, so an unknown email costs the same work
// as a wrong password. It always uses the current parameters, so it matches
// every user who has signed in since they were last raised.
const DUMMY_SALT = new Uint8Array(16);

// Login rate limit. Every sign-in attempt is first recorded under the
// submitted email and the client address together (Cloudflare's
// cf-connecting-ip, an IPv6 address by its /64, ipGroup), under the email
// alone and under the client IP, each stored as a SHA-256 so the table holds
// no emails or addresses. The insert happens only while the key has fewer
// than its limit of rows in the window, in one statement, so parallel
// guesses cannot all slip through. Issue #428: the tight limit is the pair's,
// so someone who knows an Owner's email cannot lock the Owner out from
// another address; the email alone has a much higher ceiling, which only
// guesses spread over many addresses reach. A successful sign-in removes the
// pair's and the email's rows and its own IP row, so only failures count.
// The email keys are used whether or not the email exists, so a 429 says
// nothing about which emails have accounts. The refusal happens before the
// KDF, so a flood of guesses costs no PBKDF2 work. purgeExpired deletes rows
// older than the window.
export const LOGIN_WINDOW_MINUTES = 15;
export const LOGIN_MAX_PER_EMAIL_AND_IP = 5;
export const LOGIN_MAX_PER_EMAIL = 100;
export const LOGIN_MAX_PER_IP = 30;
const WINDOW_MS = LOGIN_WINDOW_MINUTES * 60_000;

type Attempt = { ok: true; id: number } | { ok: false; retryAfter: number };

async function recordAttempt(db: D1Database, key: string, max: number, now: number): Promise<Attempt> {
  const since = new Date(now - WINDOW_MS).toISOString();
  const row = await db
    .prepare("INSERT INTO login_attempts (key, at) SELECT ?, ? WHERE (SELECT COUNT(*) FROM login_attempts WHERE key = ? AND at > ?) < ? RETURNING id")
    .bind(key, new Date(now).toISOString(), key, since, max)
    .first<{ id: number }>();
  if (row) return { ok: true, id: row.id };
  const oldest = await db.prepare("SELECT MIN(at) AS at FROM login_attempts WHERE key = ? AND at > ?").bind(key, since).first<{ at: string | null }>();
  const until = (oldest?.at ? Date.parse(oldest.at) : now) + WINDOW_MS;
  return { ok: false, retryAfter: Math.max(1, Math.ceil((until - now) / 1000)) };
}

const tooMany = (retryAfter: number): Refused => ({
  ...refuse(429, "auth.rate_limited", "Too many failed sign-in attempts. Wait a few minutes and try again."),
  retryAfter,
});

// One sign-in attempt under the login limits, recorded before any work (the
// rules above checkLogin). `succeeded` removes what a successful attempt
// recorded, so only failures count. Used by a password sign-in, a provider's
// callback and SETUP_TOKEN recovery (issue #375; recovery counts only the IP
// before the token is checked, issue #428).
export type Attempted = { ok: true; succeeded: () => Promise<void> };
export async function beginAttempt(env: KernelEnv, from: { ip?: string | null; email?: string | null }): Promise<Attempted | Refused> {
  const db = await database(env);
  const now = Date.now();
  const ipKey = from.ip ? `ip:${await sha256(from.ip)}` : null;
  const emailKey = from.email ? `email:${await sha256(from.email)}` : null;
  // With no client address (never on Cloudflare), the pair is the email with
  // an empty address: the tight limit still applies.
  const pairKey = from.email ? `emailip:${await sha256(`${from.email}\n${from.ip ? ipGroup(from.ip) : ""}`)}` : null;
  // The pair, the email alone, then the IP, each with its limit. A refused
  // attempt is recorded under none of them: a later key's refusal removes
  // the rows just written. So retries against a blocked pair cannot use up
  // the email's ceiling, and retries against a blocked email cannot use up
  // the IP's limit for others behind the same address.
  const written: number[] = [];
  const undo = async () => {
    for (const id of written) await db.prepare("DELETE FROM login_attempts WHERE id = ?").bind(id).run();
  };
  for (const [key, max] of [[pairKey, LOGIN_MAX_PER_EMAIL_AND_IP], [emailKey, LOGIN_MAX_PER_EMAIL], [ipKey, LOGIN_MAX_PER_IP]] as const) {
    if (!key) continue;
    const a = await recordAttempt(db, key, max, now);
    if (!a.ok) {
      await undo();
      return tooMany(a.retryAfter);
    }
    written.push(a.id);
  }
  const ipAttempt = ipKey ? written[written.length - 1] : null;
  return {
    ok: true,
    succeeded: async () => {
      for (const key of [pairKey, emailKey]) if (key) await db.prepare("DELETE FROM login_attempts WHERE key = ?").bind(key).run();
      if (ipAttempt !== null) await db.prepare("DELETE FROM login_attempts WHERE id = ?").bind(ipAttempt).run();
    },
  };
}

// The address a limit counts by: an IPv4 address as it is, an IPv6 address
// by its /64 (one home or one server usually has a whole /64, so counting
// single addresses would let it start sign-ins without end). An IPv4 address
// written as IPv6 (::ffff:a.b.c.d) counts as the IPv4 address.
export function ipGroup(ip: string): string {
  const s = ip.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (!s.includes(":")) return s;
  let text = s;
  const dotted = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number);
    if ([a, b, c, d].some((x) => x > 255)) return s;
    text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return s;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return s;
  const parts = [...head, ...Array<string>(fill).fill("0"), ...tail];
  if (parts.length !== 8 || parts.some((p) => !/^[0-9a-f]{1,4}$/.test(p))) return s;
  const n = parts.map((p) => parseInt(p, 16));
  if (n.slice(0, 5).every((x) => x === 0) && n[5] === 0xffff) return `${n[6] >> 8}.${n[6] & 255}.${n[7] >> 8}.${n[7] & 255}`;
  return `${n.slice(0, 4).map((x) => x.toString(16)).join(":")}::/64`;
}

// A count of its own under the same window, for work that is not a sign-in
// attempt but must not be repeated without end (starting a provider's
// sign-in, issue #375). Every call counts; nothing clears it.
export async function limitByIp(env: KernelEnv, kind: string, ip: string | null | undefined, max: number): Promise<{ ok: true } | Refused> {
  if (!ip) return { ok: true };
  const a = await recordAttempt(await database(env), `${kind}:${await sha256(ipGroup(ip))}`, max, Date.now());
  return a.ok ? { ok: true } : { ...refuse(429, "auth.rate_limited", "Too many sign-ins were started from here. Wait a few minutes and try again."), retryAfter: a.retryAfter };
}

export async function checkLogin(env: KernelEnv, input: { email?: unknown; password?: unknown }, from: { ip?: string | null } = {}): Promise<{ ok: true; user: User } | Refused> {
  // Turned off: refused before anything is counted or hashed, the same for
  // every email, so it says nothing about who has an account.
  if (!(await passwordsAllowed(env))) return PASSWORDS_OFF;
  const email = normalizeEmail(input.email);
  const password = typeof input.password === "string" && input.password.length <= PASSWORD_MAX ? input.password : "";
  const db = await database(env);
  const attempt = await beginAttempt(env, { ip: from.ip, email });
  if (!attempt.ok) return attempt;

  const failed = refuse(401, "auth.failed", "The email or password is not correct.");
  const row = email ? await db.prepare("SELECT * FROM users WHERE email = ?").bind(email).first<UserRow>() : null;
  // Rows from before the algorithm was recorded can only be PBKDF2-SHA256.
  const algorithm = row?.pw_algorithm ?? PW_ALGORITHM;
  if (row && row.pw_hash !== null && algorithm !== PW_ALGORITHM) console.error(`user ${row.id} has a password hash with unknown algorithm ${algorithm}`);
  // An unknown email, an invited user without a password and a disabled
  // user, and someone invited again after losing every way in (joined_at
  // NULL, an old password still stored; issue #375), all run the dummy hash
  // and get the same answer as a wrong password.
  if (!row || row.pw_hash === null || row.pw_salt === null || row.pw_iterations === null || row.disabled_at !== null || row.joined_at === null || algorithm !== PW_ALGORITHM) {
    await hashPassword(password, DUMMY_SALT, PBKDF2_ITERATIONS);
    return failed;
  }
  const got = await hashPassword(password, unb64(row.pw_salt), row.pw_iterations);
  if (!sameBytes(got, unb64(row.pw_hash))) {
    // A hash with fewer iterations than today's is quicker to check; top it
    // up so a wrong password takes as long as an unknown email.
    if (row.pw_iterations < PBKDF2_ITERATIONS) await hashPassword(password, DUMMY_SALT, PBKDF2_ITERATIONS - row.pw_iterations);
    return failed;
  }

  // Signed in: these attempts were not failures.
  await attempt.succeeded();

  // Rehash with today's parameters and a fresh salt. Only if the stored hash
  // is still the one just checked, so a password set meanwhile is kept.
  if (row.pw_algorithm !== PW_ALGORITHM || row.pw_iterations !== PBKDF2_ITERATIONS) {
    const stored = await storePassword(password);
    await db
      .prepare("UPDATE users SET pw_hash = ?, pw_salt = ?, pw_iterations = ?, pw_algorithm = ? WHERE id = ? AND pw_hash = ?")
      .bind(stored.pw_hash, stored.pw_salt, stored.pw_iterations, stored.pw_algorithm, row.id, row.pw_hash)
      .run();
  }
  return { ok: true, user: toUser(row) };
}

// An Owner disables a user. In one conditional statement: the user is not
// already disabled, and if they are an active Owner, another active Owner
// remains. Then every session of theirs is deleted and every MCP token of
// theirs is revoked. sessionUser, mcpTokenUser and checkLogin also check
// disabled_at, and createSession and createMcpToken insert only for a user who
// is not disabled, so a session or token created in a race never exists.
// enableUser undoes it.
export async function disableUser(
  env: KernelEnv,
  actor: User,
  targetId: string,
): Promise<{ ok: true; user: User; sessionsEnded: number; tokensRevoked: number } | Refused> {
  if (targetId === actor.id) return refuse(409, "user.self", "You cannot disable your own account. Another Owner can.");
  const db = await database(env);
  const now = new Date().toISOString();
  const row = await db
    .prepare(
      `UPDATE users SET disabled_at = ?, disabled_by = ?, invite_hash = NULL, invite_expires_at = NULL
       WHERE id = ? AND disabled_at IS NULL
         AND (role <> 'owner' OR joined_at IS NULL
              OR EXISTS (SELECT 1 FROM users o WHERE o.id <> users.id AND o.role = 'owner' AND o.joined_at IS NOT NULL AND o.disabled_at IS NULL))
       RETURNING *`,
    )
    .bind(now, actor.id, targetId)
    .first<UserRow>();
  if (!row) {
    const current = await db.prepare("SELECT * FROM users WHERE id = ?").bind(targetId).first<UserRow>();
    if (!current) return refuse(404, "user.unknown", "No user with this id.");
    if (current.disabled_at !== null) return refuse(409, "user.disabled", "This user is already disabled.");
    return refuse(409, "user.last_owner", "This is the last active Owner, so it cannot be disabled.");
  }
  const sessions = await db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(targetId).run();
  const tokens = await db.prepare("UPDATE mcp_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(now, targetId).run();
  return { ok: true, user: toUser(row), sessionsEnded: sessions.meta.changes, tokensRevoked: tokens.meta.changes };
}

// An Owner enables a user who was disabled. One conditional statement clears
// disabled_at and disabled_by, only if the user is disabled. Nothing else is
// restored: sessions stay deleted, MCP tokens stay revoked and the invite
// cleared at disable stays cleared. A user with a password signs in again with
// it; a user who never set one is "invited" again and needs a new invite code
// (reissueInvite).
export async function enableUser(env: KernelEnv, targetId: string): Promise<{ ok: true; user: User } | Refused> {
  const db = await database(env);
  const row = await db
    .prepare("UPDATE users SET disabled_at = NULL, disabled_by = NULL WHERE id = ? AND disabled_at IS NOT NULL RETURNING *")
    .bind(targetId)
    .first<UserRow>();
  if (!row) {
    const current = await db.prepare("SELECT id FROM users WHERE id = ?").bind(targetId).first();
    if (!current) return refuse(404, "user.unknown", "No user with this id.");
    return refuse(409, "user.not_disabled", "This user is not disabled.");
  }
  return { ok: true, user: toUser(row) };
}

// Deletes expired sessions and login attempts older than the rate-limit
// window, at most `limit` of each per run, so one run stays short even after
// a flood of attempts; the next run (a minute later) takes the rest. The
// Worker's scheduled handler runs it every minute.
export const PURGE_BATCH = 1000;
export async function purgeExpired(env: KernelEnv, at: Date = new Date(), limit = PURGE_BATCH): Promise<{ sessions: number; loginAttempts: number }> {
  const db = await database(env);
  const sessions = await db
    .prepare("DELETE FROM sessions WHERE token_hash IN (SELECT token_hash FROM sessions WHERE expires_at <= ? LIMIT ?)")
    .bind(at.toISOString(), limit)
    .run();
  const attempts = await db
    .prepare("DELETE FROM login_attempts WHERE id IN (SELECT id FROM login_attempts WHERE at <= ? LIMIT ?)")
    .bind(new Date(at.getTime() - WINDOW_MS).toISOString(), limit)
    .run();
  // Provider sign-ins started and never finished (issue #375).
  await db.prepare("DELETE FROM signin_used WHERE state_hash IN (SELECT state_hash FROM signin_used WHERE expires_at <= ? LIMIT ?)").bind(at.toISOString(), limit).run();
  return { sessions: sessions.meta.changes, loginAttempts: attempts.meta.changes };
}

// A restore (backups.ts) keeps the restoring Owner's sign-in: their linked
// provider accounts (issue #375) move to the backup's account with their
// email, and everyone else's are dropped, as their sessions are.
export const moveLogins = (db: D1Database, from: string, to: string) => db.prepare("UPDATE user_logins SET user_id = ? WHERE user_id = ?").bind(to, from);
export const dropLoginsExcept = (db: D1Database, keep: string) => db.prepare("DELETE FROM user_logins WHERE user_id <> ?").bind(keep);

// Inserts only while the user is not disabled, in the same statement, so a
// sign-in that passed its check before a disable cannot add a session after
// the disable deleted them (it would come back valid on Enable). Null when no
// row was inserted; callers answer as they do for a disabled user.
export async function createSession(env: KernelEnv, userId: string): Promise<{ token: string; expiresAt: string } | null> {
  const db = await database(env);
  const token = randomToken();
  const now = Date.now();
  const expiresAt = new Date(now + SESSION_HOURS * 3600_000).toISOString();
  const r = await db
    .prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) SELECT ?, id, ?, ? FROM users WHERE id = ? AND joined_at IS NOT NULL AND disabled_at IS NULL")
    .bind(await sha256(token), new Date(now).toISOString(), expiresAt, userId)
    .run();
  return r.meta.changes > 0 ? { token, expiresAt } : null;
}

export async function sessionUser(env: KernelEnv, token: string): Promise<User | null> {
  const db = await database(env);
  const row = await db
    .prepare("SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ? AND u.joined_at IS NOT NULL AND u.disabled_at IS NULL")
    .bind(await sha256(token), new Date().toISOString())
    .first<UserRow>();
  return row ? toUser(row) : null;
}

export async function endSession(env: KernelEnv, token: string): Promise<void> {
  const db = await database(env);
  await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(token)).run();
}

export const sessionCookie = (token: string) => `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_HOURS * 3600}`;
export const clearedCookie = () => `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;

export function cookieToken(header: string | undefined | null): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === SESSION_COOKIE) return v.join("=") || null;
  }
  return null;
}
