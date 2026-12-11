// Issue #167: the pure rules of automations (worker/kernel/automation-rules.ts),
// in Node with no runtime: which declared message a prepared message is
// (plain text byte for byte, or a template with only the kernel's blanks),
// the trigger check, and the bounds of a cap and an end date.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { AutomationInputError, checkCap, checkEndsAt, matchMessage, triggerMatches } from "../worker/kernel/automation-rules.ts";
import type { AutomationMessage } from "../contract/v0/validate.ts";

const declared: AutomationMessage[] = [
  { action: "sendAftercare", channel: "sms", body: "Keep your nails dry.", messageClass: "aftercare" },
  { action: "sendNote", channel: "email", subject: "Thanks", body: "Thank you for visiting." },
  { action: "sendHello", channel: "email", template: { subject: "Hi {{ contact.firstName | there }}", body: "Hello {{ contact.firstName | there }}, from {{ business.name }}." } },
];
const plain = (m: Record<string, unknown>) => ({ message: { contactId: "c1", ...m } as never });
const fromTemplate = (subject: string | undefined, body: string, sources: string[]) => ({
  message: { contactId: "c1", channel: "email", subject: "Hi Ana", body: "Hello Ana, from Example Salon." } as never,
  template: { ...(subject !== undefined ? { subject } : {}), body, vars: sources.map((source, i) => ({ tag: `t${i}`, name: `n${i}`, value: "v", source })) as never },
});

describe("matchMessage", () => {
  test("a plain message must be byte for byte a declared one of this step", () => {
    assert.equal(matchMessage(declared, "sendAftercare", plain({ channel: "sms", body: "Keep your nails dry.", messageClass: "aftercare" })), 0);
    assert.equal(matchMessage(declared, "sendNote", plain({ channel: "email", subject: "Thanks", body: "Thank you for visiting." })), 1);
    for (const m of [
      { channel: "sms", body: "Keep your nails dry. ", messageClass: "aftercare" },
      { channel: "sms", body: "Keep your nails dry." },
      { channel: "email", body: "Keep your nails dry.", messageClass: "aftercare" },
    ]) assert.equal(matchMessage(declared, "sendAftercare", plain(m)), -1, JSON.stringify(m));
    assert.equal(matchMessage(declared, "sendNote", plain({ channel: "sms", body: "Keep your nails dry.", messageClass: "aftercare" })), -1, "another step's message");
    assert.equal(matchMessage(declared, "sendNote", plain({ channel: "email", body: "Thank you for visiting." })), -1, "the subject is part of it");
  });
  test("a template message must carry the declared template, with only the kernel's blanks", () => {
    const t = declared[2].template!;
    assert.equal(matchMessage(declared, "sendHello", fromTemplate(t.subject, t.body, ["contact", "business"])), 2);
    assert.equal(matchMessage(declared, "sendHello", fromTemplate(t.subject, t.body, ["default", "business"])), 2, "a default is the template's own text");
    assert.equal(matchMessage(declared, "sendHello", fromTemplate(t.subject, t.body, ["contact", "plugin"])), -1, "a value the plugin wrote");
    assert.equal(matchMessage(declared, "sendHello", fromTemplate(t.subject, `${t.body} `, ["contact"])), -1);
    assert.equal(matchMessage(declared, "sendHello", fromTemplate(undefined, t.body, ["contact"])), -1);
    assert.equal(matchMessage(declared, "sendHello", plain({ channel: "email", subject: "Hi Ana", body: "Hello Ana, from Example Salon." })), -1, "the rendered text sent as plain text is not the template");
    assert.equal(matchMessage(declared, "sendNote", fromTemplate("Thanks", "Thank you for visiting.", [])), -1, "a declared plain text sent as a template is not covered");
  });
});

describe("triggerMatches", () => {
  test("the run's recorded start must be the declared trigger", () => {
    assert.equal(triggerMatches({ action: "checkIn" }, { kind: "action", name: "checkIn" }), true);
    assert.equal(triggerMatches({ action: "checkIn" }, { kind: "action", name: "other" }), false);
    assert.equal(triggerMatches({ action: "checkIn" }, { kind: "cron", name: "checkIn" }), false);
    assert.equal(triggerMatches({ event: "a.b" }, { kind: "event", name: "a.b" }), true);
    assert.equal(triggerMatches({ cron: "nightly" }, null), false, "a run started before this version");
  });
});

describe("cap and end date", () => {
  const now = Date.parse("2026-12-11T12:00:00Z");
  test("the cap is a whole number from 1 to 100,000", () => {
    assert.equal(checkCap(1), 1);
    assert.equal(checkCap(100_000), 100_000);
    for (const v of [0, 100_001, 1.5, "5", null]) assert.throws(() => checkCap(v), AutomationInputError, String(v));
  });
  test("a date is the end of that day UTC; it must be in the future and at most 365 days ahead", () => {
    assert.equal(checkEndsAt("2026-12-11", now), "2026-12-11T23:59:59.999Z");
    assert.equal(checkEndsAt("2027-01-01T08:00:00Z", now), "2027-01-01T08:00:00.000Z");
    assert.throws(() => checkEndsAt("2026-12-10", now), /future/);
    assert.throws(() => checkEndsAt("2027-12-12", now), /365 days/);
    assert.throws(() => checkEndsAt("soon", now), /date/);
    assert.throws(() => checkEndsAt(20271231, now), /date/);
  });
});
