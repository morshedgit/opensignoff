// Issue #167 (contract 0.4): an automation approved as a whole, through the
// real kernel in Wrangler's local runtime, on salon-walkin's follow-up
// (acceptance demo 1). Owner decision 2026-12-11, design review Q6 and Q7.
//
// - Declared, nothing is on: each text is its own ticket, which says why.
// - A Marketer asks to turn it on with a daily cap and an end date; the card
//   shows the trigger, every step, every exact text, the cap and the end
//   date; the Marketer cannot approve their own request; another Marketer
//   approves it.
// - Covered sends go out with no ticket each, logged per contact; over the
//   automation's own cap each message gets its own ticket.
// - A new approval replaces the old one; a message sent outside a step of
//   its workflow, a paused automation and a past end date all fall back to
//   a ticket; consent is still checked (a withdrawn contact gets nothing).
// - An update that changes a text ends the approval; the changed text comes
//   back for approval.
//
// Time: TEST_TIME_SCALE=172800, so a day lasts half a second: the aftercare
// step runs one second after a check-in, the refill step about 9.5 seconds
// after.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { parseHash, Shell } from "../src/shell/routes.ts";
import { findAll, textContent, type VElement, type VNode } from "../src/shell/vdom.ts";
import { SMS_OPT_OUT, type Session } from "./kit.ts";
import { pluginTestKernel, type PluginTestKernel } from "./plugin-test-kit.ts";

const AFTERCARE = "Thanks for visiting! Keep your nails dry for the next few hours and use cuticle oil daily.";
const REFILL = "It has been a little over two weeks since your visit. Reply to book your refill.";
// Issue #199: the refill text is marketing, so it goes out with the kernel's
// opt-out line on a line of its own; the aftercare text is transactional.
const REFILL_SENT = `${REFILL}\n${SMS_OPT_OUT}`;
const NEW_REFILL = "It has been about two weeks since your visit. Reply to book your refill.";
const SCALE = 172_800;
const FORMAT = { locale: "en-US", timeZone: "UTC" };
const PLUGIN = "salon-walkin";

let t: PluginTestKernel;
let marketer: Session;
let marketer2: Session;
// The bundle installed last, for the tests that update it again.
let latest: Record<string, string>;

before(async () => {
  t = await pluginTestKernel(PLUGIN, { timeScale: SCALE });
  await t.install();
  marketer = await t.A.addUser(t.owner, "marketer", "marketer@example.test");
  marketer2 = await t.A.addUser(t.owner, "marketer", "marketer-two@example.test");
});

after(async () => {
  await t?.stop();
});

const byId = (n: VNode, id: string): VElement => {
  const [found] = findAll(n, (e) => e.attrs.id === id);
  assert.ok(found, `no element with id ${id}`);
  return found;
};
const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);
const messagesFor = async (contactId: string) => (await t.approvals()).filter((a) => a.scope === "notify.contact" && a.payload.message.contactId === contactId) as any[];
const list = async (as: Session = t.owner) => {
  const r = await t.A.get(`/plugins/${PLUGIN}/automations`, as);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.automations as any[];
};
const ask = (body: Record<string, unknown>, as: Session = marketer, name = "followUp") => t.A.post(`/plugins/${PLUGIN}/automations/${name}/request`, body, as);
const checkIn = async (name: string, phone: string) => (await t.act("checkIn", { name, phone, service: "gel", shade: "Coral" })) as { contactId: string; workflow: string };
const sentFor = async (contactId: string) => (await t.sent()).filter((s) => s.message.contactId === contactId);
// The ticket for one text of one contact, once the step that asks for it ran.
const ticketFor = (contactId: string, body: string, ms = 15_000) =>
  t.until(`a ticket for ${body.slice(0, 20)}`, async () => (await messagesFor(contactId)).find((a) => a.payload.message.body === body), ms);

describe("automations: approve a follow-up once, then its texts go out without a ticket each", () => {
  let first: string;

  test("declared, it is off: an Owner or a Marketer sees it, Staff does not, and a visit's texts still get their own tickets, which say why", async () => {
    const [a] = await list(marketer);
    assert.equal(a.name, "followUp");
    assert.deepEqual(a.trigger, { action: "checkIn" });
    assert.deepEqual(
      a.messages.map((m: any) => m.body),
      [AFTERCARE, REFILL],
    );
    assert.equal(a.current, null);
    assert.equal((await t.A.get(`/plugins/${PLUGIN}/automations`, t.staff)).status, 403);
    const v = await checkIn("Sample Off", "+15550200001");
    const ticket = await ticketFor(v.contactId, AFTERCARE);
    assert.equal(ticket.state, "pending");
    assert.deepEqual(ticket.payload.automation, { name: "followUp", reason: "Automation followUp is not turned on." });
    assert.deepEqual(ticket.payload.message, { contactId: v.contactId, channel: "sms", body: AFTERCARE, messageClass: "aftercare" }, "the stored message never carries the automation name");
  });

  test("asking checks the cap and the end date, Staff cannot ask, and one request waits at a time", async () => {
    for (const [body, why] of [
      [{ dailyCap: 0, endsAt: inDays(30) }, /dailyCap/],
      [{ dailyCap: 2, endsAt: "2020-01-01" }, /future/],
      [{ dailyCap: 2, endsAt: inDays(400) }, /365 days/],
      [{ dailyCap: 2, endsAt: inDays(30), extra: 1 }, /Unknown field/],
    ] as const) {
      const r = await ask(body as Record<string, unknown>);
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.match(r.body.error.message, why);
    }
    assert.equal((await ask({ dailyCap: 2, endsAt: inDays(30) }, t.staff)).status, 403);
    assert.equal((await ask({ dailyCap: 2, endsAt: inDays(30) }, marketer, "nothing")).status, 404);
    const r = await ask({ dailyCap: 2, endsAt: inDays(30) });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    first = r.body.ticket.approvalId;
    assert.equal((await ask({ dailyCap: 5, endsAt: inDays(30) })).status, 409);
    assert.equal((await list())[0].pendingApprovalId, first);
  });

  test("the card shows the trigger, every step, every exact text, the cap and the end date; the Marketer who asked cannot approve it", async () => {
    const one = await t.A.get(`/approvals/${first}`, t.owner);
    const p = one.body.approval.payload;
    assert.equal(one.body.approval.scope, null, "a kernel ticket");
    assert.equal(p.kind, "automation");
    assert.deepEqual(p.trigger, { action: "checkIn" });
    assert.equal(p.workflow, "aftercare");
    assert.deepEqual(p.steps, [{ sleep: "24 hours" }, { call: "sendAftercare" }, { sleep: "17 days" }, { call: "sendRefillReminder" }]);
    assert.deepEqual(p.messages, [
      { action: "sendAftercare", channel: "sms", body: AFTERCARE, messageClass: "aftercare" },
      { action: "sendRefillReminder", channel: "sms", body: REFILL },
    ]);
    assert.equal(p.dailyCap, 2);
    assert.equal(p.sameAsInstalled, true);
    // The shell's card, as an Owner sees it.
    const shell = new Shell(t.shellClient(t.owner), () => {}, FORMAT);
    const card = byId(await shell.render(parseHash("#/approvals")), `approval-${first}`);
    const text = textContent(card);
    assert.match(text, /Turn on automation followUp of plugin salon-walkin/);
    assert.match(text, /someone runs the plugin's action checkIn/);
    assert.match(text, /Step 1: wait 24 hours\./);
    assert.match(text, /Step 4: run the action sendRefillReminder/);
    assert.ok(text.includes(AFTERCARE) && text.includes(REFILL), "both texts in full");
    assert.match(textContent(byId(card, "automation-cap")), /At most 2 messages a day/);
    // Issue #199: the marketing refill text says the opt-out line is added; the transactional aftercare text does not.
    const optOut = findAll(card, (e) => typeof e.attrs.class === "string" && e.attrs.class.includes("automation-sms-opt-out"));
    assert.equal(optOut.length, 1, "one note, for the one marketing text");
    assert.match(textContent(optOut[0]), /your business name from Settings, then "Reply STOP to opt out\."/);
    assert.match(textContent(byId(card, "automation-ends")), new RegExp(p.endsAt.slice(0, 10)));
    // Q7: a Marketer may approve automations, but not their own request.
    const own = await t.decide(first, "approve", { as: marketer });
    assert.equal(own.status, 403);
    assert.equal(own.body.error.code, "approval.own_send");
    // The other Marketer finds it in their inbox, with the same card.
    assert.ok((await t.approvals(marketer2)).some((a) => a.approvalId === first), "in the other Marketer's inbox");
    const theirs = new Shell(t.shellClient(marketer2), () => {}, FORMAT);
    assert.ok(textContent(byId(await theirs.render(parseHash("#/approvals")), `approval-${first}`)).includes(REFILL));
    const r = await t.decide(first, "approve", { as: marketer2 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.approval.state, "approved");
    const [a] = await list();
    assert.equal(a.current.state, "active");
    assert.equal(a.current.approvalId, first);
    assert.equal(a.current.dailyCap, 2);
    assert.equal(a.current.covers, true);
  });

  test("three visits: two aftercare texts go out with no ticket each and are logged on the contact; the third is over the cap and gets its own ticket", async () => {
    const visits = [await checkIn("Sample One", "+15550200011"), await checkIn("Sample Two", "+15550200012"), await checkIn("Sample Three", "+15550200013")];
    await t.until("two automated sends", async () => ((await t.sent()).filter((s) => s.approvalId === first).length === 2 ? true : null));
    const sentTo = [];
    for (const v of visits) if ((await sentFor(v.contactId)).length) sentTo.push(v);
    assert.equal(sentTo.length, 2);
    const over = visits.find((v) => !sentTo.includes(v))!;
    const ticket = await ticketFor(over.contactId, AFTERCARE);
    assert.match(ticket.payload.automation.reason, /reached its daily cap of 2 messages/);
    for (const v of sentTo) {
      assert.deepEqual(await messagesFor(v.contactId), [], "no ticket for a covered text");
      const [s] = await sentFor(v.contactId);
      assert.deepEqual(s.message, { contactId: v.contactId, channel: "sms", body: AFTERCARE, messageClass: "aftercare" });
      const { history } = await t.contact(v.contactId);
      const entry = history.find((h) => h.kind === "message.sent");
      assert.equal(entry.summary.text, `Sent via test-sms to ${s.to} by automation followUp of plugin salon-walkin, approved in ${first}`);
      assert.ok(history.some((h) => h.kind === "salon.aftercare_sent"), "the plugin's own note");
    }
    assert.ok((await t.log()).some((l) => l.kind === "automation.sent"));
    // The refill reminders 18 days later: the day's cap is spent, so each
    // gets its own ticket.
    for (const v of visits) {
      const refill = await ticketFor(v.contactId, REFILL, 20_000);
      assert.match(refill.payload.automation.reason, /daily cap/);
      assert.deepEqual(refill.payload.purpose, { kind: "marketing" });
    }
    assert.equal((await list())[0].current.sentToday, 2);
  });

  let second: string;
  test("a new approval replaces the old one; then a visit gets both texts with no ticket, and a contact who withdrew gets no refill at all", async () => {
    const r = await ask({ dailyCap: 10, endsAt: inDays(60) });
    assert.equal(r.status, 202);
    second = r.body.ticket.approvalId;
    const shown = (await t.A.get(`/approvals/${second}`, t.owner)).body.approval.payload;
    assert.deepEqual(shown.replaces, { approvalId: first, state: "active", dailyCap: 2, endsAt: shown.replaces.endsAt });
    // An Owner may approve a request a Marketer made.
    assert.equal((await t.decide(second, "approve")).status, 200);
    const rows = (await t.k.get(`/test/automations/${PLUGIN}`)).body.rows as any[];
    assert.deepEqual(
      rows.map((x) => [x.id, x.state]),
      [
        [first, "stopped"],
        [second, "active"],
      ],
    );
    const v = await checkIn("Sample Four", "+15550200014");
    const w = await checkIn("Sample Five", "+15550200015");
    await t.until("the aftercare of both", async () => ((await sentFor(v.contactId)).length && (await sentFor(w.contactId)).length ? true : null));
    // Five withdraws marketing texts; the refill is marketing.
    const wd = await t.A.post(`/contacts/${w.contactId}/consent`, { channel: "sms", basis: "withdrawn" }, t.staff);
    assert.equal(wd.status, 200, JSON.stringify(wd.body));
    await t.until("the refill of Four", async () => ((await sentFor(v.contactId)).length === 2 ? true : null), 20_000);
    assert.deepEqual(
      (await sentFor(v.contactId)).map((s) => [s.approvalId, s.message.body]),
      [
        [second, AFTERCARE],
        [second, REFILL_SENT],
      ],
    );
    assert.deepEqual(await messagesFor(v.contactId), [], "one approval, no ticket per text");
    // Five: the refill step was refused before anything was sent or queued.
    const run = await t.until("the run of Five to end", async () => {
      const st = await t.run(w.workflow);
      return st.outcome ? st : null;
    });
    assert.equal(run.outcome.outcome, "failed");
    assert.match(run.outcome.error, /has withdrawn consent|withdrew|withdrawn/i);
    assert.equal((await sentFor(w.contactId)).length, 1, "only the transactional aftercare text");
    assert.deepEqual(await messagesFor(w.contactId), []);
  });

  test("a covered text sent any other way, while paused, or after the end date gets its own ticket; resuming works", async () => {
    // Run by a person, not by a step of the workflow.
    const v = await checkIn("Sample Six", "+15550200016");
    await t.until("the automated aftercare of Six", async () => ((await sentFor(v.contactId)).length ? true : null));
    await t.act("sendAftercare", { contactId: v.contactId });
    const manual = await ticketFor(v.contactId, AFTERCARE);
    assert.match(manual.payload.automation.reason, /not sent from a step of workflow aftercare/);
    // Paused.
    const shell = new Shell(t.shellClient(marketer), () => {}, FORMAT);
    const page = await shell.render(parseHash(`#/automations/${PLUGIN}`));
    assert.match(textContent(byId(page, "automation-state-followUp")), /On: at most 10 messages a day/);
    await byId(page, "automation-pause-followUp").on.submit!({});
    assert.equal((await list())[0].current.state, "paused");
    const p = await checkIn("Sample Seven", "+15550200017");
    assert.match((await ticketFor(p.contactId, AFTERCARE)).payload.automation.reason, /is paused/);
    assert.equal((await t.A.post(`/automations/${second}/resume`, {}, marketer)).status, 200);
    assert.equal((await list())[0].current.state, "active");
    // Past its end date.
    assert.equal((await t.k.post(`/test/automations/${second}/expire`, {})).body.changed, 1);
    const e = await checkIn("Sample Eight", "+15550200018");
    assert.match((await ticketFor(e.contactId, AFTERCARE)).payload.automation.reason, /end date .* has passed/);
    assert.equal((await t.A.post(`/automations/${second}/resume`, {}, marketer)).status, 409, "only a paused one resumes");
    assert.equal((await t.A.post(`/automations/${second}/stop`, {}, t.staff)).status, 403);
  });

  test("an update that changes a text ends the approval, and the changed text comes back for approval", async () => {
    const next = { ...t.bundle };
    next["manifest.json"] = next["manifest.json"].replace('"version": "1.3.0"', '"version": "1.3.1"').replace(REFILL, NEW_REFILL);
    next["worker.ts"] = next["worker.ts"].replace(REFILL, NEW_REFILL);
    const up = await t.k.post(`/test/plugins/${PLUGIN}/upgrade`, { bundle: next });
    assert.equal(up.status, 202, JSON.stringify(up.body));
    assert.deepEqual(up.body.report.changedAutomations, ["followUp"]);
    assert.equal((await t.decide(up.body.ticket.approvalId, "approve")).status, 200);
    const rows = (await t.k.get(`/test/automations/${PLUGIN}`)).body.rows as any[];
    assert.equal(rows.find((x) => x.id === second).state, "ended");
    assert.equal((await list())[0].current, null);
    const v = await checkIn("Sample Nine", "+15550200019");
    assert.match((await ticketFor(v.contactId, AFTERCARE)).payload.automation.reason, /not turned on/);
    // Asking again shows the new text.
    const r = await ask({ dailyCap: 10, endsAt: inDays(30) });
    assert.equal(r.status, 202);
    const p = (await t.A.get(`/approvals/${r.body.ticket.approvalId}`, t.owner)).body.approval.payload;
    assert.equal(p.messages[1].body, NEW_REFILL);
    assert.equal(p.pluginVersion, "1.3.1");
    assert.equal(p.replaces, undefined);
  });

  test("a message written from a template (issue #159) is covered when the template is the declared one and only the kernel fills its blanks", async () => {
    const pending = (await list())[0].pendingApprovalId;
    if (pending) assert.equal((await t.decide(pending, "reject")).status, 200);
    const TPL = "Hi {{ contact.firstName | there }}, it has been about two weeks since your visit. Reply to book your refill.";
    const next = { ...t.bundle };
    const m = JSON.parse(next["manifest.json"]);
    m.version = "1.3.2";
    m.automations[0].messages[1] = { action: "sendRefillReminder", channel: "sms", template: { body: TPL } };
    next["manifest.json"] = JSON.stringify(m, null, 2);
    next["worker.ts"] = next["worker.ts"].replace("body: MESSAGES[which],", `...(which === "refill" ? { template: { body: ${JSON.stringify(TPL)} } } : { body: MESSAGES[which] }),`);
    assert.notEqual(next["worker.ts"], t.bundle["worker.ts"], "the worker sends the template");
    const up = await t.k.post(`/test/plugins/${PLUGIN}/upgrade`, { bundle: next });
    assert.equal(up.status, 202, JSON.stringify(up.body));
    assert.equal((await t.decide(up.body.ticket.approvalId, "approve")).status, 200);
    latest = next;
    const r = await ask({ dailyCap: 10, endsAt: inDays(30) });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    const id = r.body.ticket.approvalId;
    // The card shows the template and says who fills its blanks.
    const shell = new Shell(t.shellClient(t.owner), () => {}, FORMAT);
    const card = textContent(byId(await shell.render(parseHash("#/approvals")), `approval-${id}`));
    assert.ok(card.includes(TPL), "the template in full");
    assert.match(card, /opensignoff fills its blanks for each contact/);
    assert.equal((await t.decide(id, "approve", { as: marketer2 })).status, 200);
    const v = await checkIn("Sample Ten", "+15550200020");
    await t.until("both texts of Ten", async () => ((await sentFor(v.contactId)).length === 2 ? true : null), 20_000);
    const [, refill] = await sentFor(v.contactId);
    assert.equal(refill.approvalId, id);
    assert.equal(refill.message.body, `Hi Sample, it has been about two weeks since your visit. Reply to book your refill.\n${SMS_OPT_OUT}`);
    assert.deepEqual(await messagesFor(v.contactId), [], "no ticket for either text");
  });

  // Manager decision on PR #193: the run's trigger (an action) names no
  // contact, so each declared message covers one contact per run step.
  test("a covered message goes to one contact per run step; the same text to another contact in that step gets its own ticket", async () => {
    const other = await checkIn("Sample Other", "+15550200021");
    await t.until("the automated aftercare of Other", async () => ((await sentFor(other.contactId)).length ? true : null));
    const next = { ...latest };
    next["manifest.json"] = next["manifest.json"].replace('"version": "1.3.2"', '"version": "1.3.3"');
    const to = JSON.stringify(other.contactId);
    next["worker.ts"] = next["worker.ts"].replace("    sendAftercare(input", "    async sendAftercare(input").replace(
      'return prepare(ctx, input.contactId, "aftercare", "Aftercare text");',
      `const r = await prepare(ctx, input.contactId, "aftercare", "Aftercare text");\n      if (input.contactId !== ${to}) await prepare(ctx, ${to}, "aftercare", "Aftercare text");\n      return r;`,
    );
    assert.notEqual(next["worker.ts"], latest["worker.ts"], "the worker sends to a second contact");
    assert.notEqual(next["manifest.json"], latest["manifest.json"]);
    const up = await t.k.post(`/test/plugins/${PLUGIN}/upgrade`, { bundle: next });
    assert.equal(up.status, 202, JSON.stringify(up.body));
    assert.deepEqual(up.body.report.changedAutomations, [], "the automation itself is unchanged");
    assert.equal((await t.decide(up.body.ticket.approvalId, "approve")).status, 200);
    latest = next;
    const v = await checkIn("Sample Eleven", "+15550200022");
    await t.until("the automated aftercare of Eleven", async () => ((await sentFor(v.contactId)).length ? true : null));
    assert.match((await ticketFor(other.contactId, AFTERCARE)).payload.automation.reason, /one contact per run/);
    assert.equal((await sentFor(other.contactId)).filter((s) => s.message.body === AFTERCARE).length, 1, "Other got only the aftercare of its own run");
  });

  test("a run started before an update keeps its old steps and timing, so an approval of the new ones does not cover it", async () => {
    const v = await checkIn("Sample Twelve", "+15550200023");
    const next = { ...latest };
    const m = JSON.parse(next["manifest.json"]);
    m.version = "1.3.4";
    m.workflows[0].steps[2] = { sleep: "16 days" };
    next["manifest.json"] = JSON.stringify(m, null, 2);
    const up = await t.k.post(`/test/plugins/${PLUGIN}/upgrade`, { bundle: next });
    assert.equal(up.status, 202, JSON.stringify(up.body));
    assert.deepEqual(up.body.report.changedAutomations, ["followUp"]);
    assert.equal((await t.decide(up.body.ticket.approvalId, "approve")).status, 200);
    latest = next;
    const r = await ask({ dailyCap: 10, endsAt: inDays(30) });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.equal((await t.decide(r.body.ticket.approvalId, "approve", { as: marketer2 })).status, 200);
    const refill = await t.until("the refill ticket of Twelve", async () => (await messagesFor(v.contactId)).find((a) => String(a.payload.message.body).includes("two weeks since your visit")), 20_000);
    assert.match(refill.payload.automation.reason, /other steps or timing/);
  });
});
