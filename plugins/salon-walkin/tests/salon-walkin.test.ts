// salon-walkin's own tests (docs/contract.md section 13). Every plugin
// carries tests like these (CLAUDE.md risk 1), and the plugin builder writes
// them in this same shape: check the bundle, install it through the
// approval queue, then call each action through the kernel API and check
// what the Owner would see. The kernel is real (Wrangler's local runtime);
// sample data is fake and uses example.test.
//
// The timed follow-up (24 hours, then day 18) is driven end to end in
// scripts/demo1.test.ts with the test-only time scale. Here the workflow is
// checked as declared and as started.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { validateBundle } from "../../../contract/v0/validate.ts";
import { parseDuration } from "../../../worker/kernel/time.ts";
import { BUSINESS, SMS_OPT_OUT } from "../../../scripts/kit.ts";
import { pluginTestKernel, type PluginTestKernel } from "../../../scripts/plugin-test-kit.ts";

// The exact texts the Owner signs off. Written out here, not read from
// worker.ts, so a changed message fails this test until it is changed on
// purpose.
const AFTERCARE = "Thanks for visiting! Keep your nails dry for the next few hours and use cuticle oil daily.";
const REFILL = "It has been a little over two weeks since your visit. Reply to book your refill.";
const DAY = 86_400_000;

let t: PluginTestKernel;

before(async () => {
  t = await pluginTestKernel("salon-walkin");
  await t.install();
});

after(async () => {
  await t?.stop();
});

describe("salon-walkin: the bundle", () => {
  test("is a valid contract v0 bundle, and tests/ is not part of it", () => {
    const report = validateBundle(t.bundle);
    assert.deepEqual(report.errors, []);
    assert.ok(Object.keys(t.bundle).every((f) => !f.startsWith("tests/")));
    // Sent with its tests, a bundle is refused.
    const withTests = validateBundle({ ...t.bundle, "tests/salon-walkin.test.ts": "" });
    assert.deepEqual([...new Set(withTests.errors.map((e) => e.code))], ["bundle.unknown-file"]);
  });

  test("the follow-up is the aftercare text at 24 hours and the refill reminder 18 days after the visit, with no wait for sign-off", () => {
    const wf = report().workflows?.find((w) => w.name === "aftercare");
    assert.ok(wf, "workflow aftercare is declared");
    let elapsed = 0;
    const calls: [string, number][] = [];
    for (const s of wf.steps) {
      if ("sleep" in s) elapsed += parseDuration(s.sleep)!;
      else calls.push([s.call, elapsed]);
    }
    // "Count from the visit": each call's time is its distance from the
    // start of the run, which checkIn starts at the visit.
    assert.deepEqual(calls, [
      ["sendAftercare", 1 * DAY],
      ["sendRefillReminder", 18 * DAY],
    ]);
    assert.ok(wf.steps.every((s) => "sleep" in s || "call" in s), "only sleep and call steps; waiting for approval is not a step");
  });

  test("asks only for the scopes it uses; sending a text needs the Owner's approval", () => {
    assert.deepEqual([...report().scopes].sort(), ["crm.consent.write", "crm.contacts.write", "crm.timeline.write", "events.emit", "notify.contact", "workflows.run"]);
  });

  test("declares the aftercare text transactional; the refill reminder is marketing (issue #161)", () => {
    assert.deepEqual(report().transactionalMessages?.map((c) => c.name), ["aftercare"]);
  });
});

function report() {
  const r = validateBundle(t.bundle);
  assert.ok(r.ok && r.manifest);
  return r.manifest;
}

describe("salon-walkin: installed through the loader", () => {
  test("is listed with its pages for Staff", async () => {
    const list = await t.A.get("/plugins", t.staff);
    assert.ok(list.body.plugins.some((p: any) => p.name === "salon-walkin" && p.version === report().version));
    const ui = await t.A.get("/plugins/salon-walkin/ui", t.staff);
    assert.deepEqual(ui.body.ui.pages.map((p: any) => p.id), ["front-desk", "history"]);
  });

  test("checkIn adds the contact, stores the visit with shade and service, notes it on the timeline and starts the follow-up", async () => {
    const r = await t.act("checkIn", { name: "Sample Client One", phone: "(555) 010-0001", email: "one@example.test", service: "gel", shade: "Coral" });
    const { contact, history } = await t.contact(r.contactId);
    assert.equal(contact.phone, "5550100001");
    assert.equal(contact.email, "one@example.test");
    assert.equal(contact.name.text, "Sample Client One");
    assert.deepEqual(contact.tags, ["walk-in"]);
    assert.deepEqual(
      history.filter((h) => h.kind !== "consent.implied").map((h) => [h.source, h.kind, h.summary.text]),
      [["salon-walkin", "salon.visit", "Walk-in: gel, shade Coral"]],
    );
    // The implied SMS consent the visit recorded is on the timeline too.
    assert.equal(history.filter((h) => h.kind === "consent.implied" && h.source === "salon-walkin").length, 1);

    const { rows } = await t.act("listVisits", {});
    const visit = rows.find((v: any) => v.id === r.visitId);
    assert.deepEqual({ ...visit, visitedAt: typeof visit.visitedAt }, { id: r.visitId, contactId: r.contactId, name: "Sample Client One", service: "gel", shade: "Coral", status: "waiting", visitedAt: "string" });

    // One run per visit, keyed by the visit, parked in its first sleep.
    assert.equal(r.workflow, t.runId("aftercare", `visit-${r.visitId}`));
    const run = await t.until("the run to sleep", async () => {
      const st = await t.run(r.workflow);
      return st.state === "waiting" ? st : null;
    });
    assert.equal(run.workflow, "aftercare");
    const lines = (await t.log()).filter((l) => l.data?.instanceId === r.workflow).map((l) => l.message);
    assert.ok(lines.includes("Workflow aftercare, step 1 of 4: waiting 24 hours."), JSON.stringify(lines));
  });

  test("a second visit by the same person updates the same contact and adds a visit", async () => {
    const a = await t.act("checkIn", { name: "Sample Client Two", phone: "+15550100002", service: "manicure", shade: "Nude" });
    const b = await t.act("checkIn", { name: "Sample Client Two", phone: "+1 555.010.0002", service: "pedicure", shade: "Ruby" });
    assert.equal(a.contactId, b.contactId);
    assert.notEqual(a.visitId, b.visitId);
    assert.notEqual(a.workflow, b.workflow, "each visit has its own follow-up");
    const kinds = (await t.contact(a.contactId)).history.filter((h) => h.kind === "salon.visit").map((h) => h.summary.text);
    assert.deepEqual(kinds, ["Walk-in: pedicure, shade Ruby", "Walk-in: manicure, shade Nude"]);
  });

  test("visitStats counts today's walk-ins, and setVisitStatus moves a visit", async () => {
    const before = (await t.act("visitStats", {})).today;
    const r = await t.act("checkIn", { name: "Sample Client Three", phone: "+15550100003", service: "acrylic", shade: "Black" });
    assert.equal((await t.act("visitStats", {})).today, before + 1);
    assert.deepEqual(await t.act("setVisitStatus", { id: r.visitId, to: "in_chair" }), { updated: true });
    const { rows } = await t.act("listVisits", {});
    assert.equal(rows.find((v: any) => v.id === r.visitId).status, "in_chair");
    assert.deepEqual(await t.act("setVisitStatus", { id: 99_999, to: "done" }), { updated: false });
  });

  for (const [action, body, label, kind] of [
    ["sendAftercare", AFTERCARE, "Aftercare text", "salon.aftercare_prepared"],
    ["sendRefillReminder", REFILL, "Refill reminder", "salon.refill_prepared"],
  ] as const) {
    test(`${action} prepares the exact text for the Owner's approval, sends nothing, and notes it on the timeline`, async () => {
      const r = await t.act("checkIn", { name: `Sample ${action}`, phone: action === "sendAftercare" ? "+15550100004" : "+15550100005", service: "gel", shade: "Pink" });
      const sentBefore = (await t.sent()).length;
      const { approvalId } = await t.act(action, { contactId: r.contactId });
      const a = (await t.approvals()).find((x) => x.approvalId === approvalId);
      assert.equal(a.state, "pending");
      assert.equal(a.scope, "notify.contact");
      const { purpose, consent, automation, ...rest } = a.payload;
      // Issue #167: run by a person, not by the follow-up workflow, so the
      // automation it names never covers it.
      assert.equal(automation.name, "followUp");
      assert.deepEqual(rest, {
        kind: "contact_message",
        message: { contactId: r.contactId, channel: "sms", body, ...(action === "sendAftercare" ? { messageClass: "aftercare" } : {}) },
        recipient: { contactId: r.contactId, name: `Sample ${action}`, email: null, phone: action === "sendAftercare" ? "+15550100004" : "+15550100005" },
        // Issue #199: a marketing text message ends with the kernel's opt-out line.
        ...(action === "sendAftercare" ? {} : { footer: { business: BUSINESS, text: SMS_OPT_OUT, fallbackSubject: null } }),
      });
      if (action === "sendAftercare") {
        assert.equal(purpose.kind, "transactional");
        assert.equal(purpose.class, "aftercare");
        assert.equal(consent, null, "a transactional message relies on no consent");
      } else {
        // Marketing, on the implied consent the check-in recorded.
        assert.deepEqual(purpose, { kind: "marketing" });
        assert.equal(consent.basis, "implied");
        assert.equal(consent.source, "salon-walkin");
        assert.equal(consent.how, "purchase");
      }
      assert.equal((await t.sent()).length, sentBefore, "nothing sent while it waits");
      // Staff cannot see or decide it: contact messages are Owner only.
      assert.ok(!(await t.approvals(t.staff)).some((x) => x.approvalId === approvalId));
      const entry = (await t.contact(r.contactId)).history.find((h) => h.kind === kind);
      assert.equal(entry.summary.text, `${label} prepared; it waits for approval ${approvalId} before it is sent`);
    });
  }

  // Issue #157: on day 18 the reminder step for a contact who unsubscribed
  // fails with the kernel's reason; nothing is queued or noted as prepared.
  test("negative: the refill reminder to a contact who withdrew consent is refused; no ticket, no prepared entry", async () => {
    const r = await t.act("checkIn", { name: "Sample Withdrawn", phone: "+15550100007", service: "gel", shade: "Red" });
    assert.equal((await t.A.post(`/contacts/${r.contactId}/consent`, { channel: "sms", basis: "withdrawn" }, t.owner)).status, 200);
    const before = (await t.approvals()).length;
    const res = await t.tryAct("sendRefillReminder", { contactId: r.contactId });
    assert.equal(res.status, 500, JSON.stringify(res.body));
    assert.equal(res.body.error.code, "action.failed");
    assert.equal((await t.approvals()).length, before);
    assert.ok(!(await t.contact(r.contactId)).history.some((h) => h.kind === "salon.refill_prepared"));
    // The aftercare text is transactional and still goes to the queue.
    assert.ok((await t.act("sendAftercare", { contactId: r.contactId })).approvalId);
  });

  test("negative: input the manifest does not allow is refused before the plugin runs", async () => {
    for (const [action, input, path] of [
      ["checkIn", { name: "X", phone: "+15550100006", service: "laser", shade: "Red" }, "/service"],
      ["checkIn", { name: "X", phone: "+15550100006", service: "gel" }, ""],
      ["checkIn", { name: "X", phone: "+15550100006", service: "gel", shade: "Red", tip: 5 }, "/tip"],
      ["setVisitStatus", { id: 1, to: "gone" }, "/to"],
      ["sendAftercare", {}, ""],
    ] as const) {
      const r = await t.tryAct(action, input);
      assert.equal(r.status, 400, `${action} ${JSON.stringify(input)}`);
      assert.equal(r.body.error.code, "input.invalid");
      assert.ok(r.body.error.issues.some((i: any) => i.path === path), JSON.stringify(r.body.error.issues));
    }
  });

  test("negative: a phone number the CRM cannot read fails the check-in and stores no visit", async () => {
    const before = (await t.act("listVisits", { limit: 100 })).rows.length;
    const r = await t.tryAct("checkIn", { name: "X", phone: "not-a-phone", service: "gel", shade: "Red" });
    assert.equal(r.status, 500);
    assert.equal(r.body.error.code, "action.failed");
    assert.equal((await t.act("listVisits", { limit: 100 })).rows.length, before);
  });

  test("negative: a text for a contact that does not exist is refused, and no ticket is made", async () => {
    const before = (await t.approvals()).length;
    const r = await t.tryAct("sendAftercare", { contactId: "no-such-contact" });
    assert.equal(r.status, 500);
    assert.match(r.body.error.message, /does not exist/);
    assert.equal((await t.approvals()).length, before);
  });
});
