// Issue #224: an Owner's removal of a suppression entry is kept for good
// (suppression_removals: who, when, the reason; never the address), the way
// the do-not-contact list keeps its removals, and shown to an Owner only. A
// later report of the same reason puts the entry back without erasing the
// record. An email address with a hidden character is refused.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { startKernel, type Started } from "./harness.ts";
import { api, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let staff: Session;
const EMAIL = "bounced.person@example.com";

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  marketer = await A.addUser(owner, "marketer", "marketer@example.test");
  staff = await A.addUser(owner, "staff", "staff@example.test");
});

after(async () => {
  await k?.stop();
});

const add = async (reason: "hard_bounce" | "complaint") => (await k.post("/test/suppressions/add", { channel: "email", address: EMAIL, reason })).body.added;
const entries = async () => (await A.get(`/suppressions?address=${encodeURIComponent(EMAIL)}`, owner)).body.suppressions as { id: string; reason: string }[];
const removals = async () => (await A.get("/suppressions/removals", owner)).body.removals as { id: string; reason: string; removedBy: string; removedByName: string | null; removedAt: string; listedAt: string }[];

describe("suppression removals", () => {
  test("a removal is recorded with who and when, and survives the same reason being reported again", async () => {
    assert.deepEqual(await removals(), []);
    assert.equal(await add("hard_bounce"), true);
    const [entry] = await entries();
    const before = Date.now();
    assert.equal((await A.call("DELETE", `/suppressions/${entry.id}`, { session: owner })).status, 200);
    assert.deepEqual(await entries(), []);
    const first = await removals();
    assert.equal(first.length, 1);
    assert.equal(first[0].reason, "hard_bounce");
    assert.equal(first[0].removedBy, owner.user.id);
    assert.ok(first[0].removedByName);
    assert.ok(Date.parse(first[0].removedAt) >= before - 1000 && Date.parse(first[0].listedAt) <= Date.parse(first[0].removedAt));

    // Reported again: the entry is back, and the record of the removal stays.
    assert.equal(await add("hard_bounce"), true);
    assert.equal((await entries()).length, 1);
    assert.deepEqual(await removals(), first);

    // Removed again: a second record, the newest first.
    assert.equal((await A.call("DELETE", `/suppressions/${(await entries())[0].id}`, { session: owner })).status, 200);
    const both = await removals();
    assert.equal(both.length, 2);
    assert.equal(both[1].id, first[0].id);
  });

  test("the record holds no address and no fingerprint", async () => {
    const text = JSON.stringify((await A.get("/suppressions/removals", owner)).body);
    assert.ok(!text.includes("bounced.person"), text);
    assert.deepEqual(Object.keys((await removals())[0]).sort(), ["channel", "id", "listedAt", "reason", "removedAt", "removedBy", "removedByName"]);
    const rows = (await k.get("/test/backups/rows/suppression_removals")).body.rows as Record<string, unknown>[];
    assert.ok(rows.length >= 2 && rows.every((r) => !JSON.stringify(r).includes("bounced.person")));
  });

  test("a removal that finds no entry in force records nothing", async () => {
    const count = (await removals()).length;
    assert.equal((await A.call("DELETE", "/suppressions/no-such-entry", { session: owner })).status, 404);
    assert.equal(await add("complaint"), true);
    const [entry] = await entries();
    assert.equal((await A.call("DELETE", `/suppressions/${entry.id}`, { session: owner })).status, 200);
    assert.equal((await A.call("DELETE", `/suppressions/${entry.id}`, { session: owner })).status, 404);
    assert.equal((await removals()).length, count + 1);
  });

  test("only an Owner reads the record or removes an entry", async () => {
    for (const as of [marketer, staff]) {
      assert.equal((await A.get("/suppressions/removals", as)).status, 403);
      assert.equal((await A.call("DELETE", "/suppressions/anything", { session: as })).status, 403);
    }
  });
});

describe("searching the list", () => {
  test("a search for something that is not an address is refused, not answered as \"not on the list\"", async () => {
    for (const bad of ["not an address", "pat\u200b@example.com", ""]) {
      const r = await A.get(`/suppressions?address=${encodeURIComponent(bad)}`, owner);
      assert.equal(r.status, 400, JSON.stringify(bad) + JSON.stringify(r.body));
    }
    assert.deepEqual((await A.get("/suppressions?address=nobody%40example.com", owner)).body.suppressions, []);
  });
});

describe("hidden characters in an email address (issue #224)", () => {
  test("a contact cannot be added with NUL, a bidi control or a zero-width character before the @", async () => {
    for (const hidden of ["\u0000", "​", "‍", "⁠", "﻿", "‮", "⁦", " "]) {
      const r = await A.post("/contacts", { name: "Hidden", email: `pat${hidden}@example.com` }, owner);
      assert.equal(r.status, 400, JSON.stringify(hidden) + JSON.stringify(r.body));
    }
    const plain = await A.post("/contacts", { name: "Plain", email: "pat@example.com" }, owner);
    assert.ok(plain.status === 200 || plain.status === 201, JSON.stringify(plain.body));
  });
});
