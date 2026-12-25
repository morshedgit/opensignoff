// Issue #21, pure Node unit tests on the node:sqlite stand-in for D1
// (fake-d1.ts): the kernel schema a new database ends with, how a database
// that recorded the folded migrations starts (issue #294), two isolates
// racing on a migration, and the last-Owner rule of
// disableUser, which the API cannot reach because an Owner cannot disable
// themself. The Worker tests (scripts/kernel.test.ts) cover the rest on real
// D1 through the API.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { b64, beginAttempt, normalizeEmail, checkLogin, createSession, disableUser, enableUser, hashPassword, LOGIN_MAX_PER_EMAIL, LOGIN_MAX_PER_EMAIL_AND_IP, LOGIN_MAX_PER_IP, PBKDF2_ITERATIONS, PURGE_BATCH, purgeExpired, sessionUser, type User } from "../worker/kernel/identity.ts";
import { database, KERNEL_MIGRATIONS, migrate, SchemaAheadError, SchemaBehindError, schemaRefusal, SCHEMA_AHEAD_TEXT, SCHEMA_BEHIND_TEXT } from "../worker/kernel/schema.ts";
import { sha256 } from "../worker/kernel/env.ts";
import { createMcpToken, mcpTokenUser, TOKEN_PREFIX } from "../worker/kernel/mcp-tokens.ts";
import { fakeD1, type D1Like } from "./fake-d1.ts";
import { schemaOf, SNAPSHOT_PATH } from "./kernel-schema.ts";

const now = () => new Date().toISOString();

async function insertUser(db: D1Like, o: { id: string; email: string; role: string; password?: string }) {
  if (!o.password) {
    db.raw.prepare("INSERT INTO users (id, email, name, role, created_at) VALUES (?, ?, ?, ?, ?)").run(o.id, o.email, o.id, o.role, now());
    return;
  }
  const salt = new Uint8Array(16).fill(7);
  const hash = await hashPassword(o.password, salt, PBKDF2_ITERATIONS);
  // Before 0059_signin_providers (issue #375) there is no joined_at.
  const joined = (db.raw.prepare("PRAGMA table_info(users)").all() as { name: string }[]).some((c) => c.name === "joined_at");
  db.raw
    .prepare(`INSERT INTO users (id, email, name, role, pw_hash, pw_salt, pw_iterations, created_at${joined ? ", joined_at" : ""}) VALUES (?, ?, ?, ?, ?, ?, ?, ?${joined ? ", ?" : ""})`)
    .run(o.id, o.email, o.id, o.role, b64(hash), b64(salt), PBKDF2_ITERATIONS, now(), ...(joined ? [now()] : []));
}

// Issue #294: the steps before 0043_schema were folded into it.
const FOLDED = [
  "0001_identity", "0002_vault", "0003_business_graph", "0004_plugin_registry", "0005_events_workflows_notify", "0006_mcp_tokens",
  "0007_previews", "0008_user_disable_login_limit", "0009_plugin_log_indexes", "0010_pages", "0011_forms", "0012_live_page_assets",
  "0013_contact_consents", "0015_uninstall_kept_data", "0016_email_sender", "0017_suppressions", "0018_sending_limits",
  "0019_contact_deletion", "0020_phone_settings", "0021_contact_fields", "0023_automations", "0024_do_not_contact_removals",
  "0025_segments", "0026_channel_providers", "0028_campaigns", "0029_automation_sends_event", "0030_store", "0031_email_assets",
  "0032_drop_old_model", "0033_slim_core", "0034_thing_drafts", "0035_drop_thing_drafts", "0036_approved_items",
  "0037_sender_identities", "0038_activity", "0039_media", "0040_appearance", "0041_plugin_icons", "0042_automation_triggers",
];
const recorded = (db: D1Like) => (db.raw.prepare("SELECT name FROM _kernel_migrations ORDER BY name").all() as { name: string }[]).map((r) => r.name);
const master = (db: D1Like) => JSON.stringify(db.raw.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY name").all());

describe("schema (issue #294)", () => {
  test("a new database ends with the committed schema (scripts/fixtures/kernel-schema.json)", async () => {
    const db = fakeD1();
    await migrate(db as any);
    assert.deepEqual(schemaOf(db), JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8")), "if the schema changed on purpose, run node scripts/kernel-schema.ts");
    assert.deepEqual(recorded(db), KERNEL_MIGRATIONS.map((m) => m.name));
  });

  test("a database that recorded the folded steps starts without running anything, and keeps its rows", async () => {
    // What every step through 0042 left: the tables 0043_schema makes, with
    // their names recorded. Steps after 0043_schema (0044_file_fields, issue
    // #295) then run as on any database.
    const db = fakeD1();
    await migrate(db as any, KERNEL_MIGRATIONS.slice(0, 1));
    db.raw.prepare("DELETE FROM _kernel_migrations").run();
    for (const n of FOLDED) db.raw.prepare("INSERT INTO _kernel_migrations (name, applied_at) VALUES (?, ?)").run(n, now());
    await insertUser(db, { id: "u1", email: "old@example.test", role: "owner", password: "old-password-123" });
    db.raw.prepare("INSERT INTO contacts (id, email, tags, created_by, created_at, updated_at) VALUES ('c1', 'c@example.test', '[\"vip\"]', 'u1', 'a', 'a')").run();
    db.raw.prepare("INSERT INTO things (id, kind, owner, name, data, created_at, updated_at) VALUES ('t1', 'shop.item', 'shop', 'One', '{}', 'a', 'a')").run();
    // users without joined_at, which 0059_signin_providers adds (issue #375).
    const rows = () =>
      JSON.stringify(["users", "contacts", "things"].map((t) => (db.raw.prepare(`SELECT * FROM ${t}`).all() as Record<string, unknown>[]).map(({ joined_at: _, ...r }) => r)));
    const before = { rows: rows(), master: master(db) };
    const env = { DB: db } as any;
    await database(env);
    await migrate(db as any);
    // 0043_schema did not run: everything it made is as it was; only the
    // later steps added tables, indexes and triggers of their own, and
    // changed the two tables 0045_file_versions changes (issue #297) and
    // the two 0046_flows adds a column to (issue #307), and the three
    // 0047_email_engagement adds a column to (issue #309), contact_consents,
    // which 0048_consent_address adds a column to (issue #323), and events
    // and flow_runs, which 0049_cause_lineage adds a column to (issue #322),
    // mcp_tokens, which 0060_mcp_oauth adds a column to (issue #406), and
    // appearance, which 0065_design_kit makes again with a third slot.
    const after = new Set((JSON.parse(master(db)) as unknown[]).map((r) => JSON.stringify(r)));
    const changedLater = new Set(["files", "public_files", "item_approvals", "sends", "sending_settings", "contact_consents", "events", "flow_runs", "users", "mcp_tokens", "appearance"]);
    for (const r of JSON.parse(before.master) as { name: string }[]) {
      if (changedLater.has(r.name)) continue;
      assert.ok(after.has(JSON.stringify(r)), `0043_schema did not run: ${JSON.stringify(r)}`);
    }
    assert.deepEqual(schemaOf(db), JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8")), "the later steps ran");
    assert.equal(rows(), before.rows);
    assert.deepEqual(recorded(db), [...FOLDED, ...KERNEL_MIGRATIONS.map((m) => m.name)].sort());
    assert.equal((await checkLogin(env, { email: "old@example.test", password: "old-password-123" })).ok, true);
  });

  test("negative: a database stopped part way through the folded steps is refused before anything is written, with a 503", async () => {
    const db = fakeD1();
    await migrate(db as any);
    db.raw.prepare("DELETE FROM _kernel_migrations").run();
    for (const n of FOLDED.slice(0, 20)) db.raw.prepare("INSERT INTO _kernel_migrations (name, applied_at) VALUES (?, ?)").run(n, now());
    const before = master(db);
    await assert.rejects(migrate(db as any), (err: unknown) => err instanceof SchemaBehindError);
    assert.deepEqual(recorded(db), FOLDED.slice(0, 20));
    assert.equal(master(db), before);
    const r = await schemaRefusal({ DB: db } as any);
    assert.equal(r?.status, 503);
    assert.equal(await r?.text(), SCHEMA_BEHIND_TEXT);
    assert.equal(SCHEMA_BEHIND_TEXT, "This database is from before 0.11.0. Update to 0.12.0 first, or start a new database.\n");
    assert.match(r?.headers.get("content-type") ?? "", /^text\/plain/);
  });

  test("two isolates racing: the one that loses finds the migration recorded and carries on", async () => {
    const db = fakeD1();
    await migrate(db as any);
    // An isolate that read _kernel_migrations before the other one wrote it.
    let stale = true;
    const late = {
      ...db,
      prepare(sql: string) {
        const stmt = db.prepare(sql);
        if (stale && sql.startsWith("SELECT name FROM _kernel_migrations")) {
          stale = false;
          return { ...stmt, all: async () => ({ results: [] }) };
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
    await assert.rejects(migrate(db as any, [...KERNEL_MIGRATIONS, ...bad]), /duplicate column/i);
    assert.equal(db.raw.prepare("SELECT name FROM _kernel_migrations WHERE name = '9999_bad'").get(), undefined);
    assert.equal(db.raw.prepare("SELECT name FROM sqlite_master WHERE name = 'should_roll_back'").get(), undefined);
  });
});

describe("schema guard (issue #131): a recorded migration this kernel does not know", () => {
  const tables = (db: ReturnType<typeof fakeD1>) => JSON.stringify(db.raw.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY name").all());

  test("migrate throws SchemaAheadError before applying anything", async () => {
    const db = fakeD1();
    // A newer kernel recorded a migration this version has never heard of
    // (and, here, nothing else).
    db.raw.exec("CREATE TABLE _kernel_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
    db.raw.prepare("INSERT INTO _kernel_migrations (name, applied_at) VALUES ('9999_from_a_newer_version', ?)").run(now());
    const before = tables(db);
    await assert.rejects(migrate(db as any), (err: unknown) => err instanceof SchemaAheadError && (err as SchemaAheadError).unknown.join() === "9999_from_a_newer_version");
    assert.equal(tables(db), before, "nothing was applied");
  });

  test("schemaRefusal answers a plain 503 then, and null for a known schema", async () => {
    const db = fakeD1();
    assert.equal(await schemaRefusal({ DB: db } as any), null);
    const ahead = fakeD1();
    await migrate(ahead as any);
    ahead.raw.prepare("INSERT INTO _kernel_migrations (name, applied_at) VALUES ('9999_from_a_newer_version', ?)").run(now());
    const r = await schemaRefusal({ DB: ahead } as any);
    assert.equal(r?.status, 503);
    assert.equal(await r?.text(), SCHEMA_AHEAD_TEXT);
    assert.match(r?.headers.get("content-type") ?? "", /^text\/plain/);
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

describe("enableUser (issue #36)", () => {
  const actor = { id: "someone-else", role: "owner" } as User;

  test("clears the disable and nothing else; a second call is refused", async () => {
    const db = fakeD1();
    const env = { DB: db } as any;
    await database(env);
    await insertUser(db, { id: "u1", email: "u1@example.test", role: "staff", password: "staff-password-1" });
    const token = `${TOKEN_PREFIX}tok`;
    db.raw.prepare("INSERT INTO mcp_tokens (id, user_id, token_hash, label, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)").run("t1", "u1", await sha256(token), "x", "u1", now());
    assert.equal((await disableUser(env, actor, "u1")).ok, true);
    const r = await enableUser(env, "u1");
    assert.equal(r.ok, true);
    assert.equal(r.ok && r.user.active, true);
    assert.equal((db.raw.prepare("SELECT disabled_at, disabled_by FROM users WHERE id = 'u1'").get() as { disabled_at: string | null; disabled_by: string | null }).disabled_at, null);
    assert.equal(await mcpTokenUser(env, token), null, "the token revoked at disable stays revoked");
    assert.equal((await checkLogin(env, { email: "u1@example.test", password: "staff-password-1" })).ok, true);
    const twice = await enableUser(env, "u1");
    assert.equal(!twice.ok && twice.code, "user.not_disabled");
    const none = await enableUser(env, "nobody");
    assert.equal(!none.ok && none.status, 404);
  });
});

// A database handle that runs `before` once, just before the first statement
// that starts with `prefix`: the moment between a caller's check and its insert.
function racing(db: D1Like, prefix: string, before: () => void): any {
  let armed = true;
  return {
    ...db,
    prepare(sql: string) {
      if (armed && sql.startsWith(prefix)) {
        armed = false;
        before();
      }
      return db.prepare(sql);
    },
  };
}

describe("a disable racing a sign-in or a token create (issue #38)", () => {
  const actor = { id: "someone-else", role: "owner" } as User;
  const rows = (db: D1Like, table: string) => (db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

  test("negative: a session created after the disable is not inserted, so Enable cannot revive it", async () => {
    const db = fakeD1();
    await database({ DB: db } as any);
    await insertUser(db, { id: "u1", email: "u1@example.test", role: "staff", password: "staff-password-1" });
    const env = { DB: racing(db, "INSERT INTO sessions", () => db.raw.prepare("UPDATE users SET disabled_at = ? WHERE id = 'u1'").run(now())) } as any;
    assert.equal(await createSession(env, "u1"), null);
    assert.equal(rows(db, "sessions"), 0);
    assert.equal((await enableUser({ DB: db } as any, "u1")).ok, true);
    assert.equal(rows(db, "sessions"), 0, "nothing to come back after Enable");
    assert.notEqual(await createSession({ DB: db } as any, "u1"), null, "an enabled user can get a session");
  });

  test("negative: an MCP token created after the disable is not inserted, so Enable cannot revive it", async () => {
    const db = fakeD1();
    await database({ DB: db } as any);
    await insertUser(db, { id: "u1", email: "u1@example.test", role: "staff", password: "staff-password-1" });
    const env = { DB: racing(db, "INSERT INTO mcp_tokens", () => db.raw.prepare("UPDATE users SET disabled_at = ? WHERE id = 'u1'").run(now())) } as any;
    const r = await createMcpToken(env, { userId: "u1", label: "x" }, { userId: "someone-else" });
    assert.equal(!r.ok && r.status, 404);
    assert.equal(rows(db, "mcp_tokens"), 0);
    assert.equal((await enableUser({ DB: db } as any, "u1")).ok, true);
    assert.equal(rows(db, "mcp_tokens"), 0, "nothing to come back after Enable");
    const again = await createMcpToken({ DB: db } as any, { userId: "u1", label: "x" }, { userId: "someone-else" });
    assert.equal(again.ok, true);
  });

  test("a disabled Owner can be enabled again, signs in with the old password and keeps the Owner role", async () => {
    const db = fakeD1();
    const env = { DB: db } as any;
    await database(env);
    await insertUser(db, { id: "o1", email: "o1@example.test", role: "owner", password: "owner-password-1" });
    await insertUser(db, { id: "o2", email: "o2@example.test", role: "owner", password: "owner-password-2" });
    assert.equal((await disableUser(env, actor, "o1")).ok, true);
    assert.equal((await checkLogin(env, { email: "o1@example.test", password: "owner-password-1" })).ok, false);
    const r = await enableUser(env, "o1");
    assert.equal(r.ok && r.user.role, "owner");
    assert.equal(r.ok && r.user.active, true);
    const login = await checkLogin(env, { email: "o1@example.test", password: "owner-password-1" });
    assert.equal(login.ok && login.user.role, "owner");
    assert.equal((await disableUser(env, actor, "o2")).ok, true, "o1 counts as an active Owner again, so o2 can be disabled");
    const last = await disableUser(env, actor, "o1");
    assert.equal(!last.ok && last.code, "user.last_owner", "and o1 is now the last one");
  });
});

describe("login limit: a refused attempt is not recorded (issue #35)", () => {
  const count = (db: ReturnType<typeof fakeD1>) => (db.raw.prepare("SELECT COUNT(*) AS n FROM login_attempts").get() as { n: number }).n;

  test("negative: retries against a blocked email do not use up the IP's limit for other people behind it", async () => {
    const db = fakeD1();
    const env = { DB: db } as any;
    await database(env);
    await insertUser(db, { id: "u1", email: "blocked@example.test", role: "staff", password: "staff-password-1" });
    await insertUser(db, { id: "u2", email: "other@example.test", role: "staff", password: "staff-password-2" });
    const office = { ip: "198.51.100.7" };
    for (let i = 0; i < LOGIN_MAX_PER_EMAIL_AND_IP; i++) assert.equal((await checkLogin(env, { email: "blocked@example.test", password: "wrong" }, office)).ok, false);
    const before = count(db);
    for (let i = 0; i < LOGIN_MAX_PER_IP + 10; i++) {
      const r = await checkLogin(env, { email: "blocked@example.test", password: "wrong" }, office);
      assert.equal(!r.ok && r.status, 429);
    }
    assert.equal(count(db), before, "refused attempts wrote nothing");
    const other = await checkLogin(env, { email: "other@example.test", password: "staff-password-2" }, office);
    assert.equal(other.ok, true, "someone else behind the same IP can still sign in");
  });

  test("negative: when the IP is the one over its limit, the email row just written is removed", async () => {
    const db = fakeD1();
    const env = { DB: db } as any;
    await database(env);
    await insertUser(db, { id: "u1", email: "u1@example.test", role: "staff", password: "staff-password-1" });
    const ip = { ip: "198.51.100.8" };
    // Fill the IP's limit with attempts under many different emails.
    for (let i = 0; i < LOGIN_MAX_PER_IP; i++) await checkLogin(env, { email: `x${i}@example.test`, password: "wrong" }, ip);
    const before = count(db);
    const r = await checkLogin(env, { email: "u1@example.test", password: "staff-password-1" }, ip);
    assert.equal(!r.ok && r.status, 429);
    assert.equal(count(db), before, "the refused attempt left no email row");
    // Without the removal each refused attempt would leave an email row, and
    // the email would be blocked by its own limit for everyone.
    for (let i = 0; i < LOGIN_MAX_PER_EMAIL_AND_IP + 2; i++) assert.equal((await checkLogin(env, { email: "u1@example.test", password: "staff-password-1" }, ip)).ok === false, true);
    assert.equal(count(db), before, "repeated refusals left no email rows");
    assert.equal((await checkLogin(env, { email: "u1@example.test", password: "staff-password-1" }, { ip: "198.51.100.9" })).ok, true, "and the email is not penalised");
  });
});

// Issue #428 (F-04): failures counted per email alone let anyone who knows
// an Owner's email block their password sign-in. The tight limit is per email
// and address together; the email alone has a much higher ceiling.
describe("login limit: per email and address, with a ceiling for the email (issue #428)", () => {
  const owner = { id: "o1", email: "owner@example.test", role: "owner", password: "owner-password-1" } as const;

  test("negative: failed guesses for an Owner's email from one address do not block the Owner at another", async () => {
    const db = fakeD1();
    const env = { DB: db } as any;
    await database(env);
    await insertUser(db, owner);
    const stranger = { ip: "203.0.113.5" };
    for (let i = 0; i < LOGIN_MAX_PER_EMAIL_AND_IP; i++) assert.equal((await checkLogin(env, { email: owner.email, password: "wrong" }, stranger)).ok, false);
    const blocked = await checkLogin(env, { email: owner.email, password: owner.password }, stranger);
    assert.equal(!blocked.ok && blocked.status, 429, "the stranger's address is blocked for this email");
    assert.equal((await checkLogin(env, { email: owner.email, password: owner.password }, { ip: "198.51.100.20" })).ok, true, "the Owner signs in from elsewhere");
    // One /64 is one address: the stranger's other IPv6 addresses in it count together.
    for (let i = 0; i < LOGIN_MAX_PER_EMAIL_AND_IP; i++) await checkLogin(env, { email: owner.email, password: "wrong" }, { ip: `2001:db8:1:2::${i + 1}` });
    const same64 = await checkLogin(env, { email: owner.email, password: owner.password }, { ip: "2001:db8:1:2::ff" });
    assert.equal(!same64.ok && same64.status, 429);
  });

  test("negative: guesses spread over many addresses stop at the email's ceiling, and a refused pair writes nothing toward it", async () => {
    const db = fakeD1();
    const env = { DB: db } as any;
    await database(env);
    await insertUser(db, owner);
    assert.ok(LOGIN_MAX_PER_EMAIL >= 10 * LOGIN_MAX_PER_EMAIL_AND_IP, "much higher than the pair's");
    // A blocked pair retrying writes no email rows.
    for (let i = 0; i < LOGIN_MAX_PER_EMAIL_AND_IP + 20; i++) await checkLogin(env, { email: owner.email, password: "wrong" }, { ip: "203.0.113.1" });
    const rows = () => (db.raw.prepare("SELECT COUNT(*) AS n FROM login_attempts WHERE key LIKE 'email:%'").get() as { n: number }).n;
    assert.equal(rows(), LOGIN_MAX_PER_EMAIL_AND_IP);
    let ip = 0;
    // Each a failed attempt (begun, never succeeded), with no KDF to wait for.
    while (rows() < LOGIN_MAX_PER_EMAIL) assert.equal((await beginAttempt(env, { email: owner.email, ip: `198.51.100.${++ip}` })).ok, true);
    const r = await checkLogin(env, { email: owner.email, password: owner.password }, { ip: "192.0.2.77" });
    assert.equal(!r.ok && r.status, 429, "at the ceiling the email waits, from any address");
  });

  test("a success clears the pair and the email; with no client address the pair limit still applies", async () => {
    const db = fakeD1();
    const env = { DB: db } as any;
    await database(env);
    await insertUser(db, owner);
    for (let i = 0; i < LOGIN_MAX_PER_EMAIL_AND_IP - 1; i++) await checkLogin(env, { email: owner.email, password: "wrong" }, { ip: "203.0.113.9" });
    assert.equal((await checkLogin(env, { email: owner.email, password: owner.password }, { ip: "203.0.113.9" })).ok, true);
    assert.equal((db.raw.prepare("SELECT COUNT(*) AS n FROM login_attempts WHERE key LIKE 'email%'").get() as { n: number }).n, 0);
    for (let i = 0; i < LOGIN_MAX_PER_EMAIL_AND_IP; i++) await checkLogin(env, { email: owner.email, password: "wrong" });
    const r = await checkLogin(env, { email: owner.email, password: owner.password });
    assert.equal(!r.ok && r.status, 429);
  });
});

describe("purgeExpired is bounded per run (issue #35)", () => {
  test("deletes at most `limit` rows of each table per run, then the next run takes the rest", async () => {
    const db = fakeD1();
    const env = { DB: db } as any;
    await database(env);
    await insertUser(db, { id: "u1", email: "u1@example.test", role: "owner", password: "owner-password-1" });
    const old = new Date(Date.now() - 3600_000).toISOString();
    const live = new Date(Date.now() + 3600_000).toISOString();
    for (let i = 0; i < 7; i++) {
      db.raw.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(`old${i}`, "u1", old, old);
      db.raw.prepare("INSERT INTO login_attempts (key, at) VALUES (?, ?)").run(`k${i}`, old);
    }
    db.raw.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run("live", "u1", old, live);
    db.raw.prepare("INSERT INTO login_attempts (key, at) VALUES (?, ?)").run("fresh", new Date().toISOString());
    assert.deepEqual(await purgeExpired(env, new Date(), 3), { sessions: 3, loginAttempts: 3 });
    assert.deepEqual(await purgeExpired(env, new Date(), 3), { sessions: 3, loginAttempts: 3 });
    assert.deepEqual(await purgeExpired(env, new Date(), 3), { sessions: 1, loginAttempts: 1 });
    assert.deepEqual(await purgeExpired(env, new Date(), 3), { sessions: 0, loginAttempts: 0 });
    assert.equal((db.raw.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n, 1, "the live session stays");
    assert.equal((db.raw.prepare("SELECT COUNT(*) AS n FROM login_attempts").get() as { n: number }).n, 1, "the fresh attempt stays");
    assert.equal(PURGE_BATCH, 1000);
  });
});

describe("normalizeEmail (issue #224)", () => {
  test("refuses NUL, bidi controls, zero-width and other invisible characters, anywhere in the address", () => {
    assert.equal(normalizeEmail(" Pat@Example.com "), "pat@example.com");
    for (const c of ["\u0000", "\u0007", "\u007f", "​", "‌", "‍", "⁠", "﻿", "‎", "‮", "⁦", "⁩", " ", " ", "­"]) {
      assert.equal(normalizeEmail(`pa${c}t@example.com`), null, JSON.stringify(c));
      assert.equal(normalizeEmail(`pat@exa${c}mple.com`), null, JSON.stringify(c));
    }
  });
});
