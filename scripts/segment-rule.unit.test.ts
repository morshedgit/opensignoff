// Issue #158: the segment rule language (src/shell/segment-rule.ts), pure
// and shared by the kernel and the shell.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { consentChannel, describeRule, fieldClauseProblem, pluginRuleProblems, readRule, RULE_LIMITS, ruleProblems, type SegmentRule } from "../src/shell/segment-rule.ts";

const ok = (input: unknown): SegmentRule => {
  const r = readRule(input);
  assert.deepEqual(r.problems, []);
  return r.rule!;
};
const problems = (input: unknown) => readRule(input).problems.join(" ");

describe("readRule", () => {
  test("reads every clause type in one key order, drops not: false, and dedupes values", () => {
    const rule = ok({
      all: [
        { tag: "salon", type: "tag" },
        { type: "has", address: "phone", not: false },
        { op: "in", type: "field", field: "salon-walkin.tier", values: ["gold", "gold", "silver"] },
        { type: "event", source: "core", kind: "consent.withdrawn", when: "ever", not: true },
        { type: "consent", channel: "sms" },
      ],
    });
    assert.equal(
      JSON.stringify(rule),
      '{"all":[{"type":"tag","tag":"salon"},{"type":"has","address":"phone"},{"type":"field","field":"salon-walkin.tier","op":"in","values":["gold","silver"]},{"type":"event","source":"core","kind":"consent.withdrawn","when":"ever","not":true},{"type":"consent","channel":"sms"}]}',
    );
    assert.equal(consentChannel(rule), "sms");
  });

  test("refuses what is not the language, naming the clause", () => {
    assert.match(problems(null), /\{ "all"/);
    assert.match(problems({ all: [], any: [] }), /\{ "all"/);
    assert.match(problems({ all: Array.from({ length: RULE_LIMITS.clauses + 1 }, () => ({ type: "tag", tag: "a" })) }), /at most 10/);
    assert.match(problems({ all: [{ type: "tag", tag: "x".repeat(RULE_LIMITS.text + 1) }] }), /clause 1: tag must be/);
    assert.match(problems({ all: [{ type: "tag", tag: "a" }, { type: "field", field: "Bad Key", op: "set" }] }), /clause 2: field must be/);
    assert.match(problems({ all: [{ type: "field", field: "pl.f", op: "like", value: "%" }] }), /op must be one of/);
    assert.match(problems({ all: [{ type: "field", field: "pl.f", op: "set", value: 1 }] }), /set takes no value/);
    assert.match(problems({ all: [{ type: "field", field: "pl.f", op: "before", value: "2026-02-30" }] }), /YYYY-MM-DD/);
    assert.match(problems({ all: [{ type: "field", field: "pl.f", op: "olderThanDays", days: 0 }] }), /days must be/);
    assert.match(problems({ all: [{ type: "event", source: "pl", kind: "a", when: "ever", days: 3 }] }), /days is only for/);
    assert.match(problems({ all: [{ type: "consent", channel: "email" }, { type: "consent", channel: "sms" }] }), /at most one consent clause/);
    assert.match(problems({ all: [{ type: "tag", tag: "a", not: "yes" }] }), /not must be true/);
    assert.match(problems({ all: [{ type: "tag", tag: "a", where: "1=1" }] }), /unknown key where/);
    assert.match(problems({ all: [{ type: "tag", tag: "a".repeat(200) }, ...Array.from({ length: 9 }, () => ({ type: "field", field: "pl.f", op: "in", values: Array(20).fill("b".repeat(30)) }))] }), /at most 4096/);
  });
});

describe("field clauses against the declaration", () => {
  const clause = (op: string, v: Record<string, unknown>) => ({ type: "field" as const, field: "pl.f", op: op as never, ...v });
  test("operators follow the type, values must fit", () => {
    assert.equal(fieldClauseProblem(clause("gte", { value: 3 }), { type: "number" }), null);
    assert.match(fieldClauseProblem(clause("in", { values: ["3"] }), { type: "number" })!, /operators are is, lt/);
    assert.match(fieldClauseProblem(clause("is", { value: "3" }), { type: "number" })!, /must be a number/);
    assert.match(fieldClauseProblem(clause("is", { value: 1 }), { type: "boolean" })!, /true or false/);
    assert.equal(fieldClauseProblem(clause("olderThanDays", { days: 30 }), { type: "date" }), null);
    assert.match(fieldClauseProblem(clause("olderThanDays", { days: 30 }), { type: "text" })!, /operators are is, in, set/);
    assert.match(fieldClauseProblem(clause("in", { values: ["gold", "platinum"] }), { type: "choice", options: ["gold"] })!, /"platinum" is not one of them/);
    assert.match(fieldClauseProblem(clause("set", {}), null)!, /not a contact field of an installed plugin/);
    const rule = ok({ all: [{ type: "tag", tag: "a" }, clause("is", { value: "x" })] });
    assert.deepEqual(ruleProblems(rule, () => ({ type: "number" })), ["clause 2: pl.f is a number field, so the value must be a number"]);
  });
});

describe("a plugin's rule stays within its scopes", () => {
  const rule = ok({ all: [{ type: "tag", tag: "a" }, { type: "field", field: "other.f", op: "set" }, { type: "field", field: "mine.f", op: "set" }, { type: "event", source: "mine", kind: "k", when: "ever" }, { type: "consent", channel: "email" }] });
  test("own fields only; tags with crm.contacts.read (a write scope counts); events with crm.timeline.read; never consent", () => {
    assert.deepEqual(pluginRuleProblems({ name: "mine", scopes: ["crm.segments.read"] }, rule), [
      "clause 1: a tag clause needs the scope crm.contacts.read",
      "clause 2: a plugin's segment may use only its own contact fields (mine.<field>)",
      "clause 4: an event clause needs the scope crm.timeline.read",
      "clause 5: a plugin's segment cannot use a consent clause; a send checks consent itself",
    ]);
    assert.deepEqual(pluginRuleProblems({ name: "mine", scopes: ["crm.contacts.write", "crm.timeline.read"] }, rule), [
      "clause 2: a plugin's segment may use only its own contact fields (mine.<field>)",
      "clause 5: a plugin's segment cannot use a consent clause; a send checks consent itself",
    ]);
  });
});

describe("describeRule", () => {
  test("one line per clause, with field titles where known", () => {
    const rule = ok({
      all: [
        { type: "tag", tag: "salon", not: true },
        { type: "field", field: "pl.lastVisit", op: "olderThanDays", days: 1 },
        { type: "field", field: "pl.tier", op: "in", values: ["gold", "silver"] },
        { type: "event", source: "pl", kind: "salon.visit", when: "withinDays", days: 7, not: true },
      ],
    });
    assert.deepEqual(describeRule(rule, (k) => (k === "pl.lastVisit" ? "Last visit (Salon)" : null)), [
      'does not have the tag "salon"',
      "Last visit (Salon) is over 1 day ago",
      'pl.tier is one of "gold", "silver"',
      'has no "salon.visit" entry from pl in the last 7 days',
    ]);
  });
});
