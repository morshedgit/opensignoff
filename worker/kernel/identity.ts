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

export type User = { id: string; email: string; name: string; role: Role; createdAt: string; active: boolean };

// PBKDF2-SHA256. 100,000 iterations is the most the deployed Workers runtime
// accepts for PBKDF2 (a known workerd limit; the local runtime accepts more).
// Current OWASP guidance for PBKDF2-SHA256 is 600,000, so this is below it;
// docs/kernel.md says so. The count is stored per user so it can be raised.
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

const EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
export function normalizeEmail(email: unknown): string | null {
  if (typeof email !== "string") return null;
  const e = email.trim().toLowerCase();
  return e.length <= 254 && EMAIL.test(e) ? e : null;
}

type UserRow = {
  id: string;
  email: string;
  name: string;
  role: Role;
  pw_hash: string | null;
  pw_salt: string | null;
  pw_iterations: number | null;
  created_at: string;
};

const toUser = (r: UserRow): User => ({ id: r.id, email: r.email, name: r.name, role: r.role, createdAt: r.created_at, active: r.pw_hash !== null });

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

export type Refused = { ok: false; status: 400 | 401 | 403 | 404 | 409 | 503; code: string; message: string };
const refuse = (status: Refused["status"], code: string, message: string): Refused => ({ ok: false, status, code, message });

async function storePassword(password: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await hashPassword(password, salt, PBKDF2_ITERATIONS);
  return { pw_hash: b64(hash), pw_salt: b64(salt), pw_iterations: PBKDF2_ITERATIONS };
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
      "INSERT INTO users (id, email, name, role, pw_hash, pw_salt, pw_iterations, created_at) SELECT ?, ?, ?, 'owner', ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users)",
    )
    .bind(id, email, input.name.trim(), stored.pw_hash, stored.pw_salt, stored.pw_iterations, now)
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
  const db = await database(env);
  const tokenHash = await sha256(input.token);
  // Check the token before the KDF, so a made-up token costs no PBKDF2 run.
  const found = await db
    .prepare("SELECT id FROM users WHERE invite_hash = ? AND invite_expires_at > ? AND pw_hash IS NULL")
    .bind(tokenHash, new Date().toISOString())
    .first<{ id: string }>();
  if (!found) return refuse(403, "invite.invalid", "The invite is not valid or has expired.");
  const stored = await storePassword(input.password as string);
  // One conditional UPDATE with the same conditions: the token is used once
  // and only before it expires, even if two requests race.
  const row = await db
    .prepare(
      "UPDATE users SET pw_hash = ?, pw_salt = ?, pw_iterations = ?, invite_hash = NULL, invite_expires_at = NULL WHERE invite_hash = ? AND invite_expires_at > ? AND pw_hash IS NULL RETURNING *",
    )
    .bind(stored.pw_hash, stored.pw_salt, stored.pw_iterations, tokenHash, new Date().toISOString())
    .first<UserRow>();
  if (!row) return refuse(403, "invite.invalid", "The invite is not valid or has expired.");
  return { ok: true, user: toUser(row) };
}

// The Owner issues a new invite token for a user who has not set a password
// yet (for example after the first invite expired). The old token stops
// working. A user who already signed up cannot be reinvited this way.
export async function reissueInvite(env: KernelEnv, userId: string): Promise<{ ok: true; user: User; inviteToken: string; expiresAt: string } | Refused> {
  const db = await database(env);
  const token = randomToken();
  const expiresAt = new Date(Date.now() + INVITE_HOURS * 3600_000).toISOString();
  const row = await db
    .prepare("UPDATE users SET invite_hash = ?, invite_expires_at = ? WHERE id = ? AND pw_hash IS NULL RETURNING *")
    .bind(await sha256(token), expiresAt, userId)
    .first<UserRow>();
  if (!row) return refuse(404, "invite.unknown", "No pending invite for this user.");
  return { ok: true, user: toUser(row), inviteToken: token, expiresAt };
}

// A fixed salt for the dummy hash, so an unknown email costs the same work
// as a wrong password.
const DUMMY_SALT = new Uint8Array(16);

export async function checkLogin(env: KernelEnv, input: { email?: unknown; password?: unknown }): Promise<{ ok: true; user: User } | Refused> {
  const email = normalizeEmail(input.email);
  const password = typeof input.password === "string" && input.password.length <= PASSWORD_MAX ? input.password : "";
  const db = await database(env);
  const row = email ? await db.prepare("SELECT * FROM users WHERE email = ?").bind(email).first<UserRow>() : null;
  if (!row || row.pw_hash === null || row.pw_salt === null || row.pw_iterations === null) {
    await hashPassword(password, DUMMY_SALT, PBKDF2_ITERATIONS);
    return refuse(401, "auth.failed", "The email or password is not correct.");
  }
  const got = await hashPassword(password, unb64(row.pw_salt), row.pw_iterations);
  if (!sameBytes(got, unb64(row.pw_hash))) return refuse(401, "auth.failed", "The email or password is not correct.");
  return { ok: true, user: toUser(row) };
}

export async function createSession(env: KernelEnv, userId: string): Promise<{ token: string; expiresAt: string }> {
  const db = await database(env);
  const token = randomToken();
  const now = Date.now();
  const expiresAt = new Date(now + SESSION_HOURS * 3600_000).toISOString();
  await db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)").bind(await sha256(token), userId, new Date(now).toISOString(), expiresAt).run();
  return { token, expiresAt };
}

export async function sessionUser(env: KernelEnv, token: string): Promise<User | null> {
  const db = await database(env);
  const row = await db
    .prepare("SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ? AND u.pw_hash IS NOT NULL")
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
