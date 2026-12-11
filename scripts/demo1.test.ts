// Issue #5: acceptance demo 1 end to end, through the real kernel in
// Wrangler's local runtime and the shell's own renderer against the real
// kernel API. "People drop in for nails and I have no way to add them and
// follow up."
//
// Owner signs in, installs salon-walkin (install ticket approved in the
// shell's inbox, which sends the digest of what it showed), Staff checks in
// walk-ins on the shell's front desk page, the contact and its timeline are
// in the CRM, the shade is in the plugin's own database, and each visit's
// workflow prepares the aftercare text after 24 hours and the refill
// reminder 18 days after the visit, each as its own approval-gated ticket.
//
// Time: the manifest's real durations ("24 hours", "17 days") are kept, and
// this kernel runs with the test-only TEST_TIME_SCALE=172800, so a day lasts
// half a second (a workflow sleep never lasts under one second, so the
// 24-hour wait takes one). Real 24-hour and 18-day sleeps were not run.
//
// No browser: the shell's renderer returns a node tree (src/shell/vdom.ts),
// and the test calls the form handlers the DOM applier would call.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { parseHash, Shell } from "../src/shell/routes.ts";
import { findAll, textContent, type VElement, type VNode } from "../src/shell/vdom.ts";
import { pluginTestKernel, type PluginTestKernel } from "./plugin-test-kit.ts";

const AFTERCARE = "Thanks for visiting! Keep your nails dry for the next few hours and use cuticle oil daily.";
const REFILL = "It has been a little over two weeks since your visit. Reply to book your refill.";
const FORMAT = { locale: "en-US", timeZone: "UTC" };
// One day lasts half a second in this test kernel (issue #112: the refill
// reminder arrives about 9.5 seconds after the visit, not 18). The steps
// between the visits and the "no refill ticket yet" check take a few seconds.
const SCALE = 172_800;

let t: PluginTestKernel;

before(async () => {
  t = await pluginTestKernel("salon-walkin", { timeScale: SCALE });
});

after(async () => {
  await t?.stop();
});

const byTag = (n: VNode, tag: string) => findAll(n, (e) => e.tag === tag);
const byId = (n: VNode, id: string): VElement => {
  const [found] = findAll(n, (e) => e.attrs.id === id);
  assert.ok(found, `no element with id ${id}`);
  return found;
};
const tableRows = (table: VElement) => byTag(byTag(table, "tbody")[0], "tr").map((tr) => byTag(tr, "td").map(textContent));
const messagesFor = async (contactId: string) =>
  (await t.approvals()).filter((a) => a.scope === "notify.contact" && a.payload.message.contactId === contactId) as any[];

describe("demo 1: salon walk-ins, end to end through the real kernel", () => {
  const visits: Record<"approved" | "rejected" | "undecided", { contactId: string; phone: string; name: string; workflow: string }> = {} as any;
  let ownerShell: Shell;
  let staffShell: Shell;

  test("the test time scale is test-only: wrangler.jsonc does not set it", () => {
    const config = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
    assert.doesNotMatch(config, /TEST_TIME_SCALE/);
  });

  test("the Owner logs in and installs salon-walkin from the shell's inbox, which sends the digest of what it showed", async () => {
    // A real login with the Owner's email and password (the kit's Owner was
    // created through the one-time setup token).
    const login = await t.A.post("/login", { email: "owner@example.test", password: "owner-password-1" });
    const owner = t.A.sessionFrom(login);
    assert.equal(owner.user.role, "owner");
    ownerShell = new Shell(t.shellClient(owner), () => {}, FORMAT);
    staffShell = new Shell(t.shellClient(t.staff), () => {}, FORMAT);
    const res = await t.k.post("/test/plugins/install", { bundle: t.bundle });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const id = res.body.ticket.approvalId as string;
    // Staff does not see the install ticket at all.
    assert.equal(findAll(await staffShell.render(parseHash("#/approvals")), (e) => e.attrs.id === `approval-${id}`).length, 0);

    const card = byId(await ownerShell.render(parseHash("#/approvals")), `approval-${id}`);
    assert.match(textContent(card), /Install plugin salon-walkin version 1\.3\.0/);
    assert.match(textContent(card), /Prepare emails or text messages to your contacts\. Nothing is sent until an Owner or a Marketer approves it/);
    assert.match(textContent(card), /use cuticle oil daily/, "the files are shown in full");
    // Issues #157, #161: the consent screen shows the implied-consent scope and
    // the transactional class the Owner approves.
    assert.match(textContent(card), /Record that a contact did business with you/);
    assert.match(textContent(card), /Aftercare instructions/);
    await byId(card, `decide-${id}`).on.submit!({ decision: "approve", comment: "" });
    const decided = (await t.approvals()).find((a) => a.approvalId === id);
    assert.equal(decided.state, "approved");
    const list = await staffShell.render(parseHash("#/plugins"));
    assert.match(textContent(list), /Salon walk-ins/);
  });

  test("Staff checks in a walk-in on the front desk page; the contact, its timeline and the shade are stored", async () => {
    const front = await staffShell.render(parseHash("#/plugins/salon-walkin/front-desk"));
    assert.equal(textContent(byId(front, "stat-today")), "Walk-ins today0");
    await byId(front, "form-check-in").on.submit!({ name: "Sample Walk-in A", phone: "+1 555 010 1001", email: "a@example.test", service: "gel", shade: "Coral <b>crush</b>" });
    const after = await staffShell.render(parseHash("#/plugins/salon-walkin/front-desk"));
    assert.match(textContent(byId(after, "form-check-in")), /Saved\./);
    assert.equal(textContent(byId(after, "stat-today")), "Walk-ins today1");
    assert.match(textContent(byId(after, "kanban-chairs")), /Waiting \(1\)Sample Walk-in A/);

    // History page: the shade from the plugin's own database, as text.
    const history = await staffShell.render(parseHash("#/plugins/salon-walkin/history"));
    const rows = tableRows(byId(history, "table-visits"));
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].slice(1), ["Sample Walk-in A", "gel", "Coral <b>crush</b>"]);
    assert.equal(byTag(byId(history, "table-visits"), "b").length, 0, "markup stays text");

    // The plugin's own database, through its query action.
    const { rows: stored } = await t.act("listVisits", {});
    assert.equal(stored.length, 1);
    assert.equal(stored[0].shade, "Coral <b>crush</b>");
    assert.equal(stored[0].service, "gel");

    // The CRM: one contact, with the visit on its timeline.
    const found = await t.A.get("/contacts?text=Sample Walk-in A", t.owner);
    assert.equal(found.body.contacts.length, 1);
    const { contact, history: timeline } = await t.contact(found.body.contacts[0].id);
    assert.equal(contact.phone, "+15550101001");
    assert.equal(contact.email, "a@example.test");
    assert.deepEqual(timeline.filter((h) => h.kind !== "consent.implied").map((h) => [h.source, h.kind, h.summary.text]), [["salon-walkin", "salon.visit", "Walk-in: gel, shade Coral <b>crush</b>"]]);

    // One workflow run for the visit, keyed by it.
    const workflow = t.runId("aftercare", `visit-${stored[0].id}`);
    const run = await t.run(workflow);
    assert.equal(run.workflow, "aftercare");
    visits.approved = { contactId: contact.id, phone: "+15550101001", name: "Sample Walk-in A", workflow };
  });

  test("two more walk-ins check in (through the same API route the shell uses)", async () => {
    for (const [key, name, phone] of [
      ["rejected", "Sample Walk-in B", "+15550101002"],
      ["undecided", "Sample Walk-in C", "+15550101003"],
    ] as const) {
      const r = await t.act("checkIn", { name, phone, service: "manicure", shade: "Nude" });
      visits[key] = { contactId: r.contactId, phone, name, workflow: r.workflow };
    }
    assert.equal(new Set(Object.values(visits).map((v) => v.workflow)).size, 3);
  });

  test("after 24 hours each visit has its aftercare ticket with the exact text and recipient, and no refill ticket yet", async () => {
    for (const v of Object.values(visits)) {
      const [a] = await t.until(`the aftercare ticket of ${v.name}`, async () => {
        const m = await messagesFor(v.contactId);
        return m.length > 0 ? m : null;
      });
      assert.equal(a.state, "pending");
      assert.deepEqual(a.payload, {
        kind: "contact_message",
        message: { contactId: v.contactId, channel: "sms", body: AFTERCARE, messageClass: "aftercare" },
        recipient: { contactId: v.contactId, name: v.name, email: v.name.endsWith("A") ? "a@example.test" : null, phone: v.phone },
        purpose: { kind: "transactional", class: "aftercare", title: "Aftercare instructions", description: "How to look after the nails just done, sent the day after a visit. No offers." },
        consent: null,
        // Issue #167: salon-walkin names its automation, which is not on here.
        automation: { name: "followUp", reason: "Automation followUp is not turned on." },
      });
    }
    // The refill reminder is 17 more days (8.5 seconds here) away.
    for (const v of Object.values(visits)) assert.equal((await messagesFor(v.contactId)).length, 1, `only the aftercare ticket for ${v.name}`);
    assert.deepEqual(await t.sent(), [], "nothing is sent before a decision");
    // Issue #165: a send a workflow step queued names, as run_by, the person
    // whose check-in started the run, so a Marketer cannot approve their own.
    const [a] = await messagesFor(visits.approved.contactId);
    assert.deepEqual((await t.k.get(`/test/approvals/${a.approvalId}`)).body.runBy, { userId: t.staff.user.id });
  });

  test("approving the aftercare text in the shell's inbox sends it, only through the test channel, and records it as sent", async () => {
    const v = visits.approved;
    const [a] = await messagesFor(v.contactId);
    const card = byId(await ownerShell.render(parseHash("#/approvals")), `approval-${a.approvalId}`);
    assert.equal(textContent(byTag(card, "h2")[0]), "Text message to a contact, requested by plugin salon-walkin");
    assert.equal(textContent(byTag(card, "pre")[0]), AFTERCARE);
    assert.match(textContent(card), new RegExp(`${v.name}, ${v.phone.replace("+", "\\+")}`));
    assert.match(textContent(card), /PurposeTransactional, a message class you approved when you installed the plugin: Written by the plugin: the class title and descriptionAftercare instructions/);
    assert.match(textContent(card), /ConsentNot needed for a transactional message\./);
    await byId(card, `decide-${a.approvalId}`).on.submit!({ decision: "approve", comment: "" });

    const sent = await t.sent();
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0], { to: v.phone, channel: "sms", approvalId: a.approvalId, message: { contactId: v.contactId, channel: "sms", body: AFTERCARE, messageClass: "aftercare" } });
    const raw = (await t.k.get(`/test/approvals/${a.approvalId}`)).body;
    assert.deepEqual(raw.result.value, { ok: true, channel: "test-sms", providerRef: raw.result.value.providerRef });
    const { history } = await t.contact(v.contactId);
    const entry = history.find((h) => h.kind === "message.sent");
    assert.equal(entry.source, "core");
    assert.equal(entry.summary.text, `Sent via test-sms to ${v.phone}, approved in ${a.approvalId}`);
  });

  test("rejecting the aftercare text sends nothing", async () => {
    const v = visits.rejected;
    const [a] = await messagesFor(v.contactId);
    const r = await t.decide(a.approvalId, "reject");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.approval.state, "rejected");
    assert.ok(!(await t.sent()).some((s) => s.approvalId === a.approvalId));
    assert.ok(!(await t.contact(v.contactId)).history.some((h) => h.kind === "message.sent"));
  });

  test("the refill reminder ticket arrives 18 days after the visit for every visit, whatever happened to the aftercare text", async () => {
    const tickets = new Map<string, any[]>();
    const ticketsOf = (v: { contactId: string }) => tickets.get(v.contactId)!;
    for (const v of Object.values(visits)) {
      const both = await t.until(`the refill ticket of ${v.name}`, async () => {
        const m = await messagesFor(v.contactId);
        return m.length === 2 ? m : null;
      }, 45_000);
      tickets.set(v.contactId, both);
      const refill = both.find((a) => a.payload.message.body === REFILL);
      assert.ok(refill, JSON.stringify(both));
      assert.equal(refill.state, "pending");
      assert.deepEqual(refill.payload.recipient, { contactId: v.contactId, name: v.name, email: v.name.endsWith("A") ? "a@example.test" : null, phone: v.phone });
      // Marketing, on the implied SMS consent the check-in recorded (#157).
      assert.deepEqual(refill.payload.purpose, { kind: "marketing" });
      assert.equal(refill.payload.consent.basis, "implied");
      assert.equal(refill.payload.consent.source, "salon-walkin");
    }
    // Counted from the visit: at this scale 24 hours is 1 second (the
    // shortest sleep) and 17 more days 8.5 seconds, so the refill ticket is
    // at least 18 days (9 seconds) after the check-in, whatever the
    // aftercare decision was.
    const { rows } = await t.act("listVisits", {});
    for (const v of Object.values(visits)) {
      const visitedAt = Date.parse(rows.find((r: any) => r.contactId === v.contactId).visitedAt);
      const at = (body: string) => Date.parse(ticketsOf(v).find((a) => a.payload.message.body === body).createdAt) - visitedAt;
      assert.ok(at(AFTERCARE) >= (1 * 86_400_000) / SCALE, `aftercare for ${v.name} after ${at(AFTERCARE)} ms`);
      assert.ok(at(REFILL) >= (18 * 86_400_000) / SCALE, `refill for ${v.name} after ${at(REFILL)} ms`);
      assert.ok(at(REFILL) < (19 * 86_400_000) / SCALE + 2500, `refill for ${v.name} after ${at(REFILL)} ms`);
    }
    // The aftercare decisions are unchanged: approved, rejected, still waiting.
    const states = await Promise.all(
      Object.values(visits).map(async (v) => (await messagesFor(v.contactId)).find((a) => a.payload.message.body === AFTERCARE).state),
    );
    assert.deepEqual(states, ["approved", "rejected", "pending"]);
    // Rejecting a refill reminder sends nothing either.
    const refillA = (await messagesFor(visits.approved.contactId)).find((a) => a.payload.message.body === REFILL);
    assert.equal((await t.decide(refillA.approvalId, "reject")).status, 200);
    assert.equal((await t.sent()).length, 1, "still only the approved aftercare text");
  });

  test("each run completes, and the Owner reads it in plain English in the plugin's log", async () => {
    for (const v of Object.values(visits)) {
      const run = await t.until(`the run of ${v.name} to end`, async () => {
        const st = await t.run(v.workflow);
        return st.outcome ? st : null;
      });
      assert.deepEqual(run.outcome, { outcome: "complete" });
      const lines = (await t.log())
        .filter((l) => l.data?.instanceId === v.workflow)
        .map((l) => l.message)
        .sort();
      assert.deepEqual(lines, [
        "Workflow aftercare finished.",
        "Workflow aftercare started with 4 steps.",
        "Workflow aftercare, step 1 of 4: waiting 24 hours.",
        "Workflow aftercare, step 2 of 4: ran action sendAftercare.",
        "Workflow aftercare, step 3 of 4: waiting 17 days.",
        "Workflow aftercare, step 4 of 4: ran action sendRefillReminder.",
      ]);
    }
    // The plugin's own readable lines are on each contact's timeline.
    const { history } = await t.contact(visits.rejected.contactId);
    assert.deepEqual(
      history.map((h) => h.kind).sort(),
      ["consent.implied", "salon.aftercare_prepared", "salon.refill_prepared", "salon.visit"],
    );
    // The log is for the Owner.
    assert.equal((await t.A.get("/plugins/salon-walkin/log", t.staff)).status, 403);
  });

  test("the history page's ApprovalCard lists the texts still waiting, for the Owner", async () => {
    const page = await ownerShell.render(parseHash("#/plugins/salon-walkin/history"));
    const card = byId(page, "approvals-pending-messages");
    // Pending: C's aftercare, B's and C's refill reminders.
    const items = byTag(card, "li").map(textContent);
    assert.equal(items.length, 3, JSON.stringify(items));
    for (const i of items) assert.match(i, /^Waiting.*salon-walkin/);
  });
});
