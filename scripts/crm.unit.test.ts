// Pure Node unit test of the business graph (worker/kernel/crm.ts) on the
// node:sqlite stand-in for D1: the lost race between two writers creating
// the same new contact. A real race could not be forced through the Worker
// (the calls were served one after another), so the test makes the lookup
// miss a row another writer already inserted. And which plugin, if any, a
// contact write names as the cause of its event, and the guard that keeps a
// contact's stored address (both issue #214).
import assert from "node:assert/strict";
import { test } from "node:test";
import { AddressKept, publicFormContact, saveContact, upsertContact, type AddressChange, type AddressGuard } from "../worker/kernel/crm.ts";
import { WRITE_EVENT_LIMIT_PER_MINUTE } from "../worker/kernel/events.ts";
import { database } from "../worker/kernel/schema.ts";
import { fakeD1, type D1Like } from "./fake-d1.ts";

// An installed plugin that subscribes to the contact events, so they start
// an EventWorkflow (an event nobody subscribes to starts none, issue #308).
async function subscriber(env: any): Promise<void> {
  const db = await database(env);
  const manifest = { name: "w", scopes: ["events.subscribe", "crm.contacts.read"], events: { subscribes: ["crm.contact.created", "crm.contact.updated", "crm.contact.tagged", "crm.contact.field_changed"] } };
  await db.prepare("INSERT INTO plugins (name, display_name, version, manifest, installed_at) VALUES ('w', 'W', '1.0.0', ?, ?)").bind(JSON.stringify(manifest), new Date().toISOString()).run();
}
const statuses = async (db: D1Like) => (await db.prepare("SELECT status, COUNT(*) AS n FROM events GROUP BY status ORDER BY status").all()).results.map((r: any) => `${r.status}:${r.n}`);

test("an upsert that loses the race to create a contact updates the winner's row instead of failing", async () => {
  const db = fakeD1();
  const env = { DB: db } as any;
  const first = await upsertContact(env, "a", { email: "race@example.test", name: "Winner" });
  assert.equal(first.created, true);
  // The next email lookup misses, as if it ran just before the winner's
  // INSERT committed.
  const prepare = db.prepare.bind(db);
  let missed = false;
  db.prepare = (sql: string) => {
    const stmt = prepare(sql);
    if (!missed && sql.startsWith("SELECT * FROM contacts WHERE email")) {
      missed = true;
      return { ...stmt, bind: () => ({ first: async () => null }) };
    }
    return stmt;
  };
  const second = await upsertContact(env, "b", { email: "race@example.test", tags: ["late"] });
  assert.ok(missed, "the race was simulated");
  assert.equal(second.created, false);
  assert.equal(second.contact.id, first.contact.id);
  assert.deepEqual(second.contact.tags, ["late"]);
});

// Issue #214: the MCP save_contact tool writes a contact as "core", the
// kernel acting for a workspace user. No plugin caused that write, so its
// event names none and is not counted against a plugin's write budget
// (events.ts): past 1,000 in a minute it would not be delivered, and the
// Owners would be told about a plugin named core.
test("a contact the kernel saves for a workspace user names no plugin as the cause of its event; a plugin's write names the plugin", async () => {
  const db = fakeD1();
  const delivered: string[] = [];
  const env = { DB: db, EVENT_DELIVERY: { create: async (o: { id: string }) => void delivered.push(o.id) } } as any;
  await subscriber(env);
  const made = await saveContact(env, "core", { email: "core@example.com" });
  assert.equal(made.created, true);
  const changed = await saveContact(env, "core", { email: "core@example.com", name: "Changed" });
  assert.equal(changed.changed, true);
  await upsertContact(env, "a", { email: "plugin@example.com" });
  await upsertContact(env, "a", { email: "plugin@example.com", name: "Changed" });
  const events = (await db.prepare("SELECT type, source, caused_by, status FROM events ORDER BY rowid").all()).results as Record<string, unknown>[];
  assert.deepEqual(
    events.map((e) => ({ ...e })),
    [
      { type: "crm.contact.created", source: "core", caused_by: null, status: "delivering" },
      { type: "crm.contact.updated", source: "core", caused_by: null, status: "delivering" },
      { type: "crm.contact.field_changed", source: "core", caused_by: null, status: "delivering" },
      { type: "crm.contact.created", source: "core", caused_by: "a", status: "delivering" },
      { type: "crm.contact.updated", source: "core", caused_by: "a", status: "delivering" },
      { type: "crm.contact.field_changed", source: "core", caused_by: "a", status: "delivering" },
    ],
  );
  assert.equal(delivered.length, 6, "each event is handed to delivery");
});

// Issue #214: the guard of a kernel contact write. The caller says whether a
// contact's stored email must stay exactly as it is (save_contact: the
// contact asked to stop). The write then refuses another email address.
test("a guarded write refuses another email address and writes nothing; the guard is asked only when the stored email would change", async () => {
  const db = fakeD1();
  const env = { DB: db, EVENT_DELIVERY: { create: async () => {} } } as any;
  const made = await saveContact(env, "core", { email: "kept@example.com", phone: "+12025550121", name: "Kept" });
  const asked: AddressChange[] = [];
  const keeps: AddressGuard = async (change) => (asked.push(change), true);
  const events = async () => ((await db.prepare("SELECT COUNT(*) AS n FROM events").first()) as { n: number }).n;
  const before = await events();
  await assert.rejects(
    saveContact(env, "core", { phone: "+12025550121", email: "other@example.com", name: "Moved" }, null, keeps),
    (err: unknown) => err instanceof AddressKept && err.channel === "email",
  );
  assert.deepEqual(asked, [{ contactId: made.contact.id, channel: "email" }]);
  const row = (await db.prepare("SELECT name, email, phone FROM contacts WHERE id = ?").bind(made.contact.id).first()) as Record<string, unknown>;
  assert.deepEqual({ ...row }, { name: "Kept", email: "kept@example.com", phone: "+12025550121" });
  assert.equal(await events(), before);
  // Not asked when the write would not change the stored email.
  asked.length = 0;
  const asStored = await saveContact(env, "core", { email: "kept@example.com", phone: "+12025550129", notes: "A note." }, null, keeps);
  assert.deepEqual([asStored.changed, asStored.contact.phone, asked.length], [true, "+12025550129", 0]);
  // A guard that answers no: the email changes.
  const free = await saveContact(env, "core", { phone: "+12025550129", email: "new@example.com" }, null, async () => false);
  assert.equal(free.contact.email, "new@example.com");
});

// Issue #308: one contact write counts once against a plugin's write budget
// however many events it raises (updated, tagged, field_changed), so an
// import of 500 contacts in a minute, each changing a tag and a name, is not
// cut; and an event nobody subscribes to starts no EventWorkflow.
test("an import of 500 contact changes in a minute is not cut, though it raises 1,500 events", async () => {
  const db = fakeD1();
  const delivered: string[] = [];
  const env = { DB: db, EVENT_DELIVERY: { create: async (o: { id: string }) => void delivered.push(o.id) } } as any;
  // The contacts exist already, saved by a person (no plugin's budget).
  for (let i = 0; i < 500; i++) await saveContact(env, "core", { email: `p${i}@example.com` });
  assert.equal(delivered.length, 0, "no subscriber: no EventWorkflow");
  await subscriber(env);
  await db.prepare("DELETE FROM events").run();
  for (let i = 0; i < 500; i++) await upsertContact(env, "a", { email: `p${i}@example.com`, name: `P ${i}`, tags: ["imported"] });
  assert.ok(500 < WRITE_EVENT_LIMIT_PER_MINUTE && 1500 > WRITE_EVENT_LIMIT_PER_MINUTE, "more events than the budget, fewer writes");
  assert.deepEqual(await statuses(db), ["delivering:1500"]);
  assert.equal(delivered.length, 1500);
});

test("past the write budget, a write's event is cut and so are the events that follow it, with one log line", async () => {
  const db = fakeD1();
  const env = { DB: db, EVENT_DELIVERY: { create: async () => {} }, TEAM: undefined } as any;
  await subscriber(env);
  const at = new Date().toISOString();
  // A full budget of writes already this minute.
  const sql = "INSERT INTO events (id, type, source, payload, occurred_at, root_id, depth, chain, caused_by, status) VALUES (?, 'crm.contact.updated', 'core', '{}', ?, ?, 0, '[]', 'a', 'delivering')";
  await db.batch(Array.from({ length: WRITE_EVENT_LIMIT_PER_MINUTE }, (_, i) => db.prepare(sql).bind(`old${i}`, at, `old${i}`)));
  await upsertContact(env, "a", { email: "over@example.com", tags: ["x"] });
  const rows = (await db.prepare("SELECT type, status FROM events WHERE id NOT LIKE 'old%' ORDER BY rowid").all()).results.map((r: any) => `${r.type}:${r.status}`);
  assert.deepEqual(rows, ["crm.contact.created:cut", "crm.contact.tagged:cut"]);
  const cuts = (await db.prepare("SELECT message FROM plugin_log WHERE plugin = 'a' AND kind = 'event.cut'").all()).results as { message: string }[];
  assert.equal(cuts.length, 1, "the follower is not logged again");
  assert.match(cuts[0].message, /made more than 1000 CRM writes in a minute/);
});

// Issue #427 (F-11): two writers add a tag to the same contact at once.
// Each reads the contact, merges its tag in, and writes; the later write must
// not put back the list it read before the other's tag was there. The test
// lets the second writer in between the first one's read and its write.
async function racedTagAdd(db: D1Like, first: () => Promise<unknown>, second: () => Promise<unknown>): Promise<void> {
  const prepare = db.prepare.bind(db);
  let raced = false;
  db.prepare = (sql: string) => {
    const stmt = prepare(sql);
    if (!raced && sql.startsWith("SELECT * FROM contacts WHERE email")) {
      raced = true;
      return {
        ...stmt,
        bind: (...a: unknown[]) => {
          const bound = stmt.bind(...a);
          return {
            ...bound,
            // The first writer's read, then the second writer's whole write.
            first: async () => {
              const row = await bound.first();
              db.prepare = prepare;
              await second();
              return row;
            },
          };
        },
      };
    }
    return stmt;
  };
  await first();
  assert.ok(raced, "the race was simulated");
}
const tagsOf = async (db: D1Like, email: string) => {
  const row = (await db.prepare("SELECT id, tags FROM contacts WHERE email = ?").bind(email).first()) as { id: string; tags: string };
  const index = ((await db.prepare("SELECT tag FROM contact_tags WHERE contact_id = ? ORDER BY tag").bind(row.id).all()).results as { tag: string }[]).map((r) => r.tag);
  return { tags: (JSON.parse(row.tags) as string[]).sort(), index };
};

test("two tag adds to one contact at once keep both tags, on the contact and in the tag index (issue #427)", async () => {
  const db = fakeD1();
  const env = { DB: db, EVENT_DELIVERY: { create: async () => {} } } as any;
  await upsertContact(env, "a", { email: "both@example.com", tags: ["first"] });
  await racedTagAdd(db, () => upsertContact(env, "a", { email: "both@example.com", tags: ["from-a"] }), () => upsertContact(env, "b", { email: "both@example.com", tags: ["from-b"] }));
  assert.deepEqual(await tagsOf(db, "both@example.com"), { tags: ["first", "from-a", "from-b"], index: ["first", "from-a", "from-b"] });
});

test("a form post's tag and a plugin's tag added at once are both kept (issue #427)", async () => {
  const db = fakeD1();
  const env = { DB: db, EVENT_DELIVERY: { create: async () => {} } } as any;
  await upsertContact(env, "a", { email: "form@example.com" });
  await racedTagAdd(db, () => publicFormContact(env, "forms", { email: "form@example.com", tags: ["signed-up"] }), () => upsertContact(env, "b", { email: "form@example.com", tags: ["from-b"] }));
  assert.deepEqual(await tagsOf(db, "form@example.com"), { tags: ["from-b", "signed-up"], index: ["from-b", "signed-up"] });
});

// Issue #433: whether a failed contact batch is run again depends on the
// contact, read again, never on what the error says.
test("a failed contact batch whose contact changed meanwhile runs again, whatever its error says (issue #433)", async () => {
  const db = fakeD1();
  const env = { DB: db, EVENT_DELIVERY: { create: async () => {} } } as any;
  await upsertContact(env, "a", { email: "plain@example.com", tags: ["first"] });
  const batch = db.batch.bind(db);
  let calls = 0;
  db.batch = async (statements: any[]) => {
    if (++calls === 1) {
      // Another writer gets in, and the batch fails with a message that
      // names no guard.
      db.batch = batch;
      await upsertContact(env, "b", { email: "plain@example.com", tags: ["from-b"] });
      throw new Error("D1_ERROR: the database is busy");
    }
    return batch(statements);
  };
  await upsertContact(env, "a", { email: "plain@example.com", tags: ["from-a"] });
  assert.equal(calls, 1);
  assert.deepEqual(await tagsOf(db, "plain@example.com"), { tags: ["first", "from-a", "from-b"], index: ["first", "from-a", "from-b"] });
});

test("a failed contact batch whose contact did not change is not run again, even when its error names the guard (issue #433)", async () => {
  const db = fakeD1();
  const env = { DB: db, EVENT_DELIVERY: { create: async () => {} } } as any;
  await upsertContact(env, "a", { email: "same@example.com", tags: ["first"] });
  const batch = db.batch.bind(db);
  let calls = 0;
  db.batch = async (statements: any[]) => {
    calls++;
    throw new Error("D1_ERROR: bad JSON path: 'the contact changed'");
  };
  await assert.rejects(upsertContact(env, "a", { email: "same@example.com", tags: ["from-a"] }), /bad JSON path/);
  assert.equal(calls, 1, "tried once");
  db.batch = batch;
  assert.deepEqual(await tagsOf(db, "same@example.com"), { tags: ["first"], index: ["first"] });
});

test("a failed contact batch whose contact cannot be read again passes on the batch's own error (issue #433)", async () => {
  const db = fakeD1();
  const env = { DB: db, EVENT_DELIVERY: { create: async () => {} } } as any;
  await upsertContact(env, "a", { email: "gone-read@example.com" });
  const prepare = db.prepare.bind(db);
  db.batch = async () => {
    // From now on the guard's read again fails as well.
    db.prepare = (sql: string) => (sql.startsWith("SELECT id, name, email, phone, notes, tags FROM contacts") ? { bind: () => ({ first: async () => { throw new Error("D1_ERROR: read failed"); } }) } : prepare(sql));
    throw new Error("D1_ERROR: the batch failed");
  };
  await assert.rejects(upsertContact(env, "a", { email: "gone-read@example.com", tags: ["x"] }), /the batch failed/);
});
