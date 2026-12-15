// event-checkin's own tests (docs/contract.md section 13): check the bundle,
// install it through the approval queue, then call its actions through the
// kernel API as a person would. The kernel is real (Wrangler's local
// runtime); sample data is fake and uses example.test.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { validateBundle } from "../../../../contract/v0/validate.ts";
import { parseDuration } from "../../../../worker/kernel/time.ts";
import { pluginTestKernel, type PluginTestKernel } from "../../../plugin-test-kit.ts";

const DAY = 86_400_000;
let t: PluginTestKernel;

before(async () => {
  t = await pluginTestKernel("event-checkin");
  await t.install();
});

after(async () => {
  await t?.stop();
});

function manifest() {
  const r = validateBundle(t.bundle);
  assert.deepEqual(r.errors, []);
  return r.manifest!;
}

describe("event-checkin: the bundle", () => {
  test("is a valid bundle, and tests/ is not part of it", () => {
    manifest();
    assert.ok(Object.keys(t.bundle).every((f) => !f.startsWith("tests/")));
  });

  test("asks only for the scopes it uses; sending goes through the gate", () => {
    assert.deepEqual([...manifest().scopes].sort(), ["crm.contacts.write", "crm.timeline.write", "events.emit", "gate.send", "store.write", "workflows.run"]);
  });

  test("the follow-up asks for the thank-you at 24 hours and the reminder on day 18", () => {
    const wf = manifest().workflows?.find((w) => w.name === "followUp");
    assert.ok(wf);
    let elapsed = 0;
    const calls: [string, number][] = [];
    for (const s of wf.steps) {
      if ("sleep" in s) elapsed += parseDuration(s.sleep)!;
      else if ("call" in s) calls.push([s.call, elapsed]);
    }
    assert.deepEqual(calls, [
      ["sendThanks", 1 * DAY],
      ["sendReminder", 18 * DAY],
    ]);
  });
});

describe("event-checkin: installed", () => {
  test("checkIn adds the contact, the visit and a timeline entry", async () => {
    const r = await t.act<{ visitId: number; contactId: string }>("checkIn", { name: "Ada Visitor", phone: "+1 555 010 0101", email: "ada@example.test", session: "demo", interest: "pricing" });
    assert.ok(r.visitId >= 1);
    const c = await t.contact(r.contactId);
    assert.equal(c.contact.email, "ada@example.test");
    assert.ok(c.history.some((h: any) => h.kind === "visit"));
    const list = await t.act<{ rows: { contactId: string }[] }>("listVisits", {});
    assert.ok(list.rows.some((row) => row.contactId === r.contactId));
  });

  test("sendThanks asks for one sign-off for exactly that email; nothing is sent before it, and it goes once approved", async () => {
    const { contactId } = await t.act<{ contactId: string }>("checkIn", { name: "Ben Visitor", phone: "+1 555 010 0102", email: "ben@example.test", session: "tour", interest: "classes" });
    const { approvalId } = await t.act<{ approvalId: string }>("sendThanks", { contactId });
    const card = (await t.approvals()).find((a) => a.approvalId === approvalId);
    assert.equal(card?.state, "pending");
    assert.equal(card?.payload.kind, "email_item");
    assert.equal(card?.payload.fields.find((f: { name: string }) => f.name === "subject")?.value, "Thanks for coming");
    assert.equal(card?.payload.purpose, "transactional");
    assert.equal(card?.payload.recipients, 1);
    assert.equal((await t.sent()).length, 0);
    // Approved: the plugin's approvalDecided handler sends it.
    await t.decide(approvalId, "approve");
    await t.until("the thank-you is sent", async () => (await t.sent()).length === 1);
    assert.equal((await t.sent())[0].to, "ben@example.test");
  });
});
