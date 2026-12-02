// Pure Node unit test of the business graph (worker/kernel/crm.ts) on the
// node:sqlite stand-in for D1: the lost race between two writers creating
// the same new contact. A real race could not be forced through the Worker
// (the calls were served one after another), so the test makes the lookup
// miss a row another writer already inserted.
import assert from "node:assert/strict";
import { test } from "node:test";
import { upsertContact } from "../worker/kernel/crm.ts";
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
