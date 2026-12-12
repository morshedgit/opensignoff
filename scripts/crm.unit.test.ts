// Pure Node unit test of the business graph (worker/kernel/crm.ts) on the
// node:sqlite stand-in for D1: the lost race between two writers creating
// the same new contact. A real race could not be forced through the Worker
// (the calls were served one after another), so the test makes the lookup
// miss a row another writer already inserted. And which plugin, if any, a
// contact write names as the cause of its event (issue #214).
import assert from "node:assert/strict";
import { test } from "node:test";
import { saveContact, upsertContact } from "../worker/kernel/crm.ts";
import { fakeD1 } from "./fake-d1.ts";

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
      { type: "crm.contact.created", source: "core", caused_by: "a", status: "delivering" },
      { type: "crm.contact.updated", source: "core", caused_by: "a", status: "delivering" },
    ],
  );
  assert.equal(delivered.length, 4, "each event is handed to delivery");
});
