// Issue #21, pure Node unit tests on the node:sqlite stand-in for D1
// (fake-d1.ts): the schema upgrade of a database made before migration 0008,
// two isolates racing on that migration, and the last-Owner rule of
// disableUser, which the API cannot reach because an Owner cannot disable
// themself. The Worker tests (scripts/kernel.test.ts) cover the rest on real
// D1 through the API.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { b64, checkLogin, disableUser, hashPassword, PBKDF2_ITERATIONS, sessionUser, type User } from "../worker/kernel/identity.ts";
import { database, KERNEL_MIGRATIONS, migrate } from "../worker/kernel/schema.ts";
import { sha256 } from "../worker/kernel/env.ts";
import { mcpTokenUser, TOKEN_PREFIX } from "../worker/kernel/mcp-tokens.ts";
import { fakeD1, type D1Like } from "./fake-d1.ts";

const BEFORE_0008 = KERNEL_MIGRATIONS.slice(0, KERNEL_MIGRATIONS.findIndex((m) => m.name.startsWith("0008")));
const now = () => new Date().toISOString();

async function insertUser(db: D1Like, o: { id: string; email: string; role: string; password?: string }) {
  if (!o.password) {
    db.raw.prepare("INSERT INTO users (id, email, name, role, created_at) VALUES (?, ?, ?, ?, ?)").run(o.id, o.email, o.id, o.role, now());
    return;
  }
  const salt = new Uint8Array(16).fill(7);
  const hash = await hashPassword(o.password, salt, PBKDF2_ITERATIONS);
  db.raw
    .prepare("INSERT INTO users (id, email, name, role, pw_hash, pw_salt, pw_iterations, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(o.id, o.email, o.id, o.role, b64(hash), b64(salt), PBKDF2_ITERATIONS, now());
}

describe("schema upgrade to 0008", () => {
  test("a database from before 0008 is upgraded in place: users, passwords and sessions keep working", async () => {
    const db = fakeD1();
    await migrate(db as any, BEFORE_0008);
    await insertUser(db, { id: "u1", email: "old@example.test", role: "owner", password: "old-password-123" });
    await insertUser(db, { id: "u2", email: "invited@example.test", role: "staff" });
    const token = "a-session-token-from-before";
    db.raw.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(await sha256(token), "u1", now(), new Date(Date.now() + 3600_000).toISOString());

    const env = { DB: db } as any;
    await database(env);
    const names = (db.raw.prepare("SELECT name FROM _kernel_migrations").all() as { name: string }[]).map((r) => r.name);
    assert.ok(names.some((n) => n.startsWith("0008")), names.join());
    const rows = db.raw.prepare("SELECT id, pw_algorithm, disabled_at FROM users ORDER BY id").all();
    assert.deepEqual(JSON.parse(JSON.stringify(rows)), [
      { id: "u1", pw_algorithm: "pbkdf2-sha256", disabled_at: null },
      { id: "u2", pw_algorithm: null, disabled_at: null },
    ]);
    assert.equal((await sessionUser(env, token))?.id, "u1", "an existing session still works");
    const r = await checkLogin(env, { email: "old@example.test", password: "old-password-123" });
    assert.equal(r.ok, true);
    assert.equal(r.ok && r.user.active, true);
    assert.equal((db.raw.prepare("SELECT COUNT(*) AS n FROM login_attempts").get() as { n: number }).n, 0, "the success cleared its attempt");
  });

  test("two isolates racing: the one that loses the ADD COLUMN race finds 0008 recorded and carries on", async () => {
    const db = fakeD1();
    await migrate(db as any);
    // An isolate that read _kernel_migrations before the other one wrote 0008.
    let stale = true;
    const late = {
      ...db,
      prepare(sql: string) {
        const stmt = db.prepare(sql);
        if (stale && sql.startsWith("SELECT name FROM _kernel_migrations")) {
          stale = false;
          return { ...stmt, all: async () => ({ results: BEFORE_0008.map((m) => ({ name: m.name })) }) };
        }
        return stmt;
      },
    };
    await migrate(late as any);
  });

  test("negative: a migration that fails and is not recorded still throws, and is rolled back", async () => {
    const db = fakeD1();
    await migrate(db as any);
    const bad = [{ name: "9999_bad", statements: ["CREATE TABLE IF NOT EXISTS should_roll_back (x TEXT)", "ALTER TABLE users ADD COLUMN disabled_at TEXT"] }];
    await assert.rejects(migrate(db as any, bad), /duplicate column/i);
    assert.equal(db.raw.prepare("SELECT name FROM _kernel_migrations WHERE name = '9999_bad'").get(), undefined);
    assert.equal(db.raw.prepare("SELECT name FROM sqlite_master WHERE name = 'should_roll_back'").get(), undefined);
  });
});

describe("disabled_at alone is enough", () => {
  // disableUser deletes sessions and revokes tokens, but a sign-in or a token
  // created in a race with it could survive that. These checks stop them.
  test("negative: a live session and an unrevoked token of a disabled user are refused", async () => {
    const db = fakeD1();
    const env = { DB: db } as any;
    await database(env);
    await insertUser(db, { id: "u1", email: "u1@example.test", role: "staff", password: "staff-password-1" });
    const session = "a-live-session-token";
    const token = `${TOKEN_PREFIX}a-live-mcp-token`;
    db.raw.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(await sha256(session), "u1", now(), new Date(Date.now() + 3600_000).toISOString());
    db.raw.prepare("INSERT INTO mcp_tokens (id, user_id, token_hash, label, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)").run("t1", "u1", await sha256(token), "x", "u1", now());
    assert.equal((await sessionUser(env, session))?.id, "u1");
    assert.equal((await mcpTokenUser(env, token))?.user.id, "u1");
    db.raw.prepare("UPDATE users SET disabled_at = ? WHERE id = 'u1'").run(now());
    assert.equal(await sessionUser(env, session), null);
    assert.equal(await mcpTokenUser(env, token), null);
    assert.equal((await checkLogin(env, { email: "u1@example.test", password: "staff-password-1" })).ok, false);
  });
});

describe("disableUser: the last active Owner", () => {
  // Another Owner acting, as if from a session; not in the table, so the
  // rule is checked on its own.
  const actor = { id: "someone-else", role: "owner" } as User;

  test("negative: the last active Owner cannot be disabled; an Owner who never set a password does not count", async () => {
    const db = fakeD1();
    const env = { DB: db } as any;
    await database(env);
    await insertUser(db, { id: "o1", email: "o1@example.test", role: "owner", password: "owner-password-1" });
    await insertUser(db, { id: "o-invited", email: "o2@example.test", role: "owner" });
    const r = await disableUser(env, actor, "o1");
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.code, "user.last_owner");
    assert.equal((db.raw.prepare("SELECT disabled_at FROM users WHERE id = 'o1'").get() as { disabled_at: string | null }).disabled_at, null);

    await insertUser(db, { id: "o3", email: "o3@example.test", role: "owner", password: "owner-password-3" });
    assert.equal((await disableUser(env, actor, "o1")).ok, true, "with a second active Owner it is allowed");
    const last = await disableUser(env, actor, "o3");
    assert.equal(!last.ok && last.code, "user.last_owner", "o3 is now the last one");
    assert.equal((await disableUser(env, actor, "o-invited")).ok, true, "an invited Owner can always be disabled");
  });
});
