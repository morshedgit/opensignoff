// Pure Node unit test of the business graph (worker/kernel/crm.ts) on the
// node:sqlite stand-in for D1: the lost race between two writers creating
// the same new contact. A real race could not be forced through the Worker
// (the calls were served one after another), so the test makes the lookup
// miss a row another writer already inserted. And which plugin, if any, a
// contact write names as the cause of its event, and the guard that keeps a
// contact's stored address (both issue #214).
import assert from "node:assert/strict";
import { test } from "node:test";
import { AddressKept, saveContact, upsertContact, type AddressChange, type AddressGuard } from "../worker/kernel/crm.ts";
import { setPhoneSettings } from "../worker/kernel/phone.ts";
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

// Issue #214: the guard of a kernel contact write. The caller says whether a
// contact's stored email or phone must stay exactly as it is (save_contact:
// the contact asked to stop on that channel). The write then leaves the
// stored number alone when the typed one found the contact in another form,
// and refuses any other address. The lookup matches a number loosely, so
// rewriting the stored number could move the contact to another number.
test("a guarded write leaves a kept number as stored when the typed one finds the contact, and refuses another address; other writes still store the full form", async () => {
  const db = fakeD1();
  const env = { DB: db, EVENT_DELIVERY: { create: async () => {} } } as any;
  // Stored as typed: no default country yet.
  const made = await saveContact(env, "core", { email: "kept@example.com", phone: "2025550121", name: "Kept" });
  assert.equal(made.contact.phone, "2025550121");
  await setPhoneSettings(env, { defaultCountryCode: "+1" }, "owner-1");
  const asked: AddressChange[] = [];
  const keeps: AddressGuard = async (change) => (asked.push(change), true);
  const events = async () => ((await db.prepare("SELECT COUNT(*) AS n FROM events").first()) as { n: number }).n;

  // The same number in full: the rest is saved, the stored number stays.
  const full = await saveContact(env, "core", { phone: "+1 202 555 0121", name: "Kept still" }, null, keeps);
  assert.equal(full.contact.id, made.contact.id);
  assert.deepEqual([full.contact.phone, full.contact.name?.text, full.changed, full.phoneKept], ["2025550121", "Kept still", true, true]);
  // The same digits with a "+" are another number (+20 ...) that the lookup
  // accepts: the contact is not moved there. Only the spelling differs, so
  // nothing is written and no event is raised.
  const before = await events();
  const plus = await saveContact(env, "core", { phone: "+2025550121" }, null, keeps);
  assert.deepEqual([plus.contact.id, plus.contact.phone, plus.changed, plus.phoneKept], [made.contact.id, "2025550121", false, true]);
  assert.equal(await events(), before);
  // Matched by email, with the number in another form: the same.
  const byEmail = await saveContact(env, "core", { email: "kept@example.com", phone: "(202) 555-0121" }, null, keeps);
  assert.deepEqual([byEmail.contact.phone, byEmail.changed, byEmail.phoneKept], ["2025550121", false, true]);
  assert.deepEqual(asked, [
    { contactId: made.contact.id, channel: "sms", same: true },
    { contactId: made.contact.id, channel: "sms", same: true },
    { contactId: made.contact.id, channel: "sms", same: true },
  ]);

  // Another number, or another email: refused, and nothing is written.
  await assert.rejects(
    saveContact(env, "core", { email: "kept@example.com", phone: "+12025550122", name: "Moved" }, null, keeps),
    (err: unknown) => err instanceof AddressKept && err.channel === "sms",
  );
  await assert.rejects(
    saveContact(env, "core", { phone: "2025550121", email: "other@example.com", name: "Moved" }, null, keeps),
    (err: unknown) => err instanceof AddressKept && err.channel === "email",
  );
  assert.deepEqual(asked.slice(3), [
    { contactId: made.contact.id, channel: "sms", same: false },
    { contactId: made.contact.id, channel: "email", same: false },
  ]);
  const row = (await db.prepare("SELECT name, email, phone FROM contacts WHERE id = ?").bind(made.contact.id).first()) as Record<string, unknown>;
  assert.deepEqual({ ...row }, { name: "Kept still", email: "kept@example.com", phone: "2025550121" });
  assert.equal(await events(), before);

  // The guard is not asked when the write would not change a stored address.
  asked.length = 0;
  const asStored = await saveContact(env, "core", { email: "kept@example.com", notes: "A note." }, null, keeps);
  assert.deepEqual([asStored.changed, asStored.phoneKept, asked.length], [true, false, 0]);

  // A guard that answers no, and a write without one (a plugin's): the
  // number moves to its full form, as before.
  const free = await saveContact(env, "core", { phone: "2025550121" }, null, async () => false);
  assert.deepEqual([free.contact.phone, free.changed, free.phoneKept], ["+12025550121", true, false]);
  const other = await upsertContact(env, "a", { phone: "2025550123" });
  assert.equal(other.contact.phone, "+12025550123");
  await db.prepare("UPDATE contacts SET phone = '2025550123' WHERE id = ?").bind(other.contact.id).run();
  assert.equal((await upsertContact(env, "a", { phone: "(202) 555-0123" })).contact.phone, "+12025550123");
});
