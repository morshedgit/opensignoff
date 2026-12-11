// Issue #194: an event can be delivered twice and each delivery starts its own
// run. A covered send is unique per automation approval, declared message,
// contact and triggering event, so a second run of the same event gets
// `not_sent` and a kernel reason that says how the first one ended. Pure Node
// on the node:sqlite stand-in for D1 (fake-d1.ts): the rule text, the event id
// a run records, and the unique index of migration 0029. The send itself is not
// run here: no plugin that ships starts an automation from an event.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { eventEntry, repeatReason } from "../worker/kernel/automation-rules.ts";
import { database } from "../worker/kernel/schema.ts";
import { fakeD1 } from "./fake-d1.ts";

const day = Math.floor(Date.now() / 86_400_000);

async function seed(env: { DB: unknown }, status: string, eventId: string, runId: string, contact = "c1") {
  const db = await database(env as never);
  await db
    .prepare("INSERT INTO automation_sends (id, automation_id, day, run_id, step, message, contact_id, counted, status, at, event_id) VALUES (?, 'ap1', ?, ?, 1, 0, ?, 1, ?, 'a', ?)")
    .bind(`s-${runId}`, day, runId, contact, status, eventId)
    .run();
}

describe("a covered send is once per event (issue #194)", () => {
  test("a run started by an event records its id", () => {
    assert.deepEqual(eventEntry({ type: "x.y", eventId: "ev1", payload: { value: { contactId: "c1" } } }), { kind: "event", name: "x.y", contactId: "c1", eventId: "ev1" });
    assert.deepEqual(eventEntry({ type: "x.y", payload: {} }), { kind: "event", name: "x.y" });
  });

  test("the reason says how the earlier send ended, not always 'already sent'", () => {
    const cases: [string, RegExp][] = [
      ["sent", /already sent this message/],
      ["sending", /already started sending this message/],
      ["not_sent", /already tried to send this message to this contact and it did not go/],
      ["ticketed", /already turned this message into a ticket for its own sign-off/],
    ];
    for (const [status, words] of cases) {
      assert.match(repeatReason(status, true), /delivered more than once/);
      assert.match(repeatReason(status, true), words);
      assert.match(repeatReason(status, false), /^This step of the run /);
      assert.match(repeatReason(status, false), words);
      assert.doesNotMatch(repeatReason(status, false), /delivered more than once/);
    }
  });

  test("the database refuses a second row for the same approval, message, contact and event, in another run; not another event, contact or a run with no event", async () => {
    const env = { DB: fakeD1() } as never;
    await seed(env, "sent", "ev1", "run-1");
    await assert.rejects(seed(env, "sent", "ev1", "run-2"), /UNIQUE/);
    await seed(env, "sent", "ev2", "run-3");
    await seed(env, "sent", "ev1", "run-6", "c2");
    await seed(env, "sent", "", "run-4");
    await seed(env, "sent", "", "run-5");
  });
});
