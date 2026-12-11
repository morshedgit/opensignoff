// The segment rule language (issue #158, contract 0.4; docs/kernel.md
// section 24). A segment is a saved declarative filter over contacts, never
// code. The kernel evaluates it (worker/kernel/segments.ts) with
// parameterized SQL only; this module is pure and shared, like template.ts:
// the kernel reads and checks rules with it, and the shell runs the same
// check and the same plain-English description, so a sign-off card (#160)
// can show the exact rule and prove its words come from the stored rule.
//
// A rule is flat: { all: [clause, ...] }, every clause must hold. A clause
// may say `not: true` (except consent). No nesting, no OR, no free text
// search, no clause on a name, email or phone value: a rule never holds an
// address, so storing one keeps no personal data (issue #163).
//
//   { type: "tag", tag }                                      has the tag
//   { type: "has", address: "email" | "phone" }               has an address
//   { type: "field", field: "<plugin>.<name>", op, value | values | days }
//   { type: "event", source, kind, when, days? }              timeline entries
//   { type: "consent", channel: "email" | "sms" }             can get marketing there
//
// Field operators by the field's declared type:
//   text, choice: is, in, set        number: is, lt, lte, gt, gte, set
//   boolean: is, set                 date: is, before, after, olderThanDays, withinDays, set
// Event `when`: ever (at least one entry), withinDays (one in the last N
// days), lastOlderThanDays (at least one, and none in the last N days: "last
// visit over 30 days ago").
//
// Dates are relative (days), and the kernel supplies "now" at each
// evaluation, so a saved rule keeps meaning "over 30 days ago".

import { effectiveScopes } from "../../contract/v0/validate.ts";

export type FieldType = "text" | "number" | "boolean" | "date" | "choice";
export type FieldDecl = { type: FieldType; title?: string; options?: readonly string[] };
export type FieldOp = "is" | "in" | "set" | "lt" | "lte" | "gt" | "gte" | "before" | "after" | "olderThanDays" | "withinDays";
export type EventWhen = "ever" | "withinDays" | "lastOlderThanDays";
export type SegmentChannel = "email" | "sms";

export type SegmentClause =
  | { type: "tag"; tag: string; not?: true }
  | { type: "has"; address: "email" | "phone"; not?: true }
  | { type: "field"; field: string; op: FieldOp; value?: string | number | boolean; values?: string[]; days?: number; not?: true }
  | { type: "event"; source: string; kind: string; when: EventWhen; days?: number; not?: true }
  | { type: "consent"; channel: SegmentChannel };
export type SegmentRule = { all: SegmentClause[] };

export const RULE_LIMITS = {
  clauses: 10,
  // Values of one `in` clause.
  values: 20,
  // Characters of a tag, a value, a source or a kind.
  text: 200,
  days: 3650,
  // The rule as JSON.
  bytes: 4096,
} as const;
export const SEGMENT_NAME_MAX = 80;

export const FIELD_OPS: Record<FieldType, readonly FieldOp[]> = {
  text: ["is", "in", "set"],
  choice: ["is", "in", "set"],
  number: ["is", "lt", "lte", "gt", "gte", "set"],
  boolean: ["is", "set"],
  date: ["is", "before", "after", "olderThanDays", "withinDays", "set"],
};
const ALL_OPS: readonly FieldOp[] = ["is", "in", "set", "lt", "lte", "gt", "gte", "before", "after", "olderThanDays", "withinDays"];
const WHENS: readonly EventWhen[] = ["ever", "withinDays", "lastOlderThanDays"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const FIELD_KEY = /^[a-z][a-z0-9-]{1,39}\.[a-z][a-zA-Z0-9]{0,47}$/;
const SOURCE = /^[a-z][a-z0-9-]{1,39}$/;
const KIND = /^[a-z][a-z0-9_.-]{0,79}$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isDays = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= RULE_LIMITS.days;
const textOk = (v: unknown): v is string => typeof v === "string" && v.trim() !== "" && v.length <= RULE_LIMITS.text;
const validDate = (v: string) => DATE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);

// Reads a rule's shape: known keys only, every value in range. Returns the
// rule with its clauses' keys in one order (so equal rules are equal JSON),
// or the problems, each naming the clause ("clause 2: ...").
export function readRule(input: unknown): { rule: SegmentRule; problems: [] } | { rule: null; problems: string[] } {
  const problems: string[] = [];
  if (!isObj(input) || !Array.isArray(input.all) || Object.keys(input).some((k) => k !== "all")) return { rule: null, problems: ['A rule is { "all": [clause, ...] }.'] };
  if (input.all.length === 0) return { rule: null, problems: ["A rule needs at least one clause."] };
  if (input.all.length > RULE_LIMITS.clauses) return { rule: null, problems: [`A rule has at most ${RULE_LIMITS.clauses} clauses.`] };
  if (JSON.stringify(input).length > RULE_LIMITS.bytes) return { rule: null, problems: [`A rule is at most ${RULE_LIMITS.bytes} characters as JSON.`] };
  const out: SegmentClause[] = [];
  input.all.forEach((c, i) => {
    const at = `clause ${i + 1}`;
    const p = (m: string) => problems.push(`${at}: ${m}`);
    if (!isObj(c)) return p("must be an object");
    const keys = (allowed: string[]) => {
      const extra = Object.keys(c).filter((k) => !allowed.includes(k));
      if (extra.length) p(`unknown key ${extra.join(", ")}`);
    };
    const not = c.not === undefined || c.not === false ? undefined : c.not === true ? (true as const) : (p("not must be true or left out"), undefined);
    switch (c.type) {
      case "tag":
        keys(["type", "tag", "not"]);
        if (!textOk(c.tag)) return p(`tag must be 1 to ${RULE_LIMITS.text} characters`);
        out.push({ type: "tag", tag: c.tag, ...(not ? { not } : {}) });
        return;
      case "has":
        keys(["type", "address", "not"]);
        if (c.address !== "email" && c.address !== "phone") return p("address must be email or phone");
        out.push({ type: "has", address: c.address, ...(not ? { not } : {}) });
        return;
      case "consent":
        keys(["type", "channel"]);
        if (c.channel !== "email" && c.channel !== "sms") return p("channel must be email or sms");
        out.push({ type: "consent", channel: c.channel });
        return;
      case "event": {
        keys(["type", "source", "kind", "when", "days", "not"]);
        if (typeof c.source !== "string" || !SOURCE.test(c.source)) return p('source must be a plugin name or "core"');
        if (typeof c.kind !== "string" || !KIND.test(c.kind)) return p("kind must be a timeline entry kind such as salon.visit");
        if (!WHENS.includes(c.when as EventWhen)) return p(`when must be one of ${WHENS.join(", ")}`);
        if (c.when === "ever") {
          if (c.days !== undefined) return p("days is only for withinDays and lastOlderThanDays");
        } else if (!isDays(c.days)) return p(`days must be a whole number from 1 to ${RULE_LIMITS.days}`);
        out.push({ type: "event", source: c.source, kind: c.kind, when: c.when as EventWhen, ...(c.when !== "ever" ? { days: c.days as number } : {}), ...(not ? { not } : {}) });
        return;
      }
      case "field": {
        keys(["type", "field", "op", "value", "values", "days", "not"]);
        if (typeof c.field !== "string" || !FIELD_KEY.test(c.field)) return p('field must be "<plugin>.<field name>"');
        if (!ALL_OPS.includes(c.op as FieldOp)) return p(`op must be one of ${ALL_OPS.join(", ")}`);
        const op = c.op as FieldOp;
        const base = { type: "field" as const, field: c.field, op };
        const tail = not ? { not } : {};
        if (op === "set") {
          if (c.value !== undefined || c.values !== undefined || c.days !== undefined) return p("set takes no value");
          out.push({ ...base, ...tail });
        } else if (op === "in") {
          if (c.value !== undefined || c.days !== undefined) return p("in takes values, a list");
          if (!Array.isArray(c.values) || c.values.length === 0 || c.values.length > RULE_LIMITS.values || !c.values.every(textOk)) return p(`values must be 1 to ${RULE_LIMITS.values} texts of up to ${RULE_LIMITS.text} characters`);
          out.push({ ...base, values: [...new Set(c.values as string[])], ...tail });
        } else if (op === "olderThanDays" || op === "withinDays") {
          if (c.value !== undefined || c.values !== undefined) return p(`${op} takes days`);
          if (!isDays(c.days)) return p(`days must be a whole number from 1 to ${RULE_LIMITS.days}`);
          out.push({ ...base, days: c.days, ...tail });
        } else {
          if (c.values !== undefined || c.days !== undefined) return p(`${op} takes one value`);
          const v = c.value;
          const okValue = (typeof v === "string" && textOk(v)) || (typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean";
          if (!okValue) return p(`value must be a text of up to ${RULE_LIMITS.text} characters, a finite number, true or false`);
          if ((op === "before" || op === "after") && !(typeof v === "string" && validDate(v))) return p(`${op} needs a date written YYYY-MM-DD`);
          out.push({ ...base, value: v as string | number | boolean, ...tail });
        }
        return;
      }
      default:
        return p("type must be tag, has, field, event or consent");
    }
  });
  const consents = out.filter((c) => c.type === "consent");
  if (consents.length > 1) problems.push("A rule has at most one consent clause.");
  return problems.length ? { rule: null, problems } : { rule: { all: out }, problems: [] };
}

// A field clause against the field's installed declaration: the operator
// fits the type and the value could be stored in the field. `decl` null: no
// installed plugin declares the field (or its plugin is uninstalled).
export function fieldClauseProblem(c: Extract<SegmentClause, { type: "field" }>, decl: FieldDecl | null): string | null {
  if (!decl) return `${c.field} is not a contact field of an installed plugin`;
  if (!FIELD_OPS[decl.type].includes(c.op)) return `${c.field} is a ${decl.type} field; its operators are ${FIELD_OPS[decl.type].join(", ")}`;
  const one = (v: unknown): string | null => {
    switch (decl.type) {
      case "number":
        return typeof v === "number" ? null : `${c.field} is a number field, so the value must be a number`;
      case "boolean":
        return typeof v === "boolean" ? null : `${c.field} is a yes-or-no field, so the value must be true or false`;
      case "date":
        return typeof v === "string" && validDate(v) ? null : `${c.field} is a date field, so the value must be a date written YYYY-MM-DD`;
      case "choice":
        return typeof v === "string" && (decl.options ?? []).includes(v) ? null : `${c.field} has the choices ${(decl.options ?? []).join(", ")}; ${JSON.stringify(v)} is not one of them`;
      default:
        return typeof v === "string" ? null : `${c.field} is a text field, so the value must be text`;
    }
  };
  if (c.op === "in") {
    for (const v of c.values ?? []) {
      const p = one(v);
      if (p) return p;
    }
    return null;
  }
  return c.value === undefined ? null : one(c.value);
}

// Every problem of a read rule against the installed fields.
export function ruleProblems(rule: SegmentRule, fieldDecl: (key: string) => FieldDecl | null): string[] {
  const out: string[] = [];
  rule.all.forEach((c, i) => {
    if (c.type !== "field") return;
    const p = fieldClauseProblem(c, fieldDecl(c.field));
    if (p) out.push(`clause ${i + 1}: ${p}`);
  });
  return out;
}

// The rule in words, one line per clause, for the shell, MCP and a sign-off
// card. Values are quoted as given; the caller shows them as text.
// `title` names a field ("Nail shade (salon-walkin)") where known.
export function describeRule(rule: SegmentRule, title: (key: string) => string | null = () => null): string[] {
  const q = (v: unknown) => (typeof v === "string" ? `"${v}"` : String(v));
  const days = (n: number) => (n === 1 ? "1 day" : `${n} days`);
  return rule.all.map((c) => {
    const no = "not" in c && c.not === true;
    switch (c.type) {
      case "tag":
        return no ? `does not have the tag ${q(c.tag)}` : `has the tag ${q(c.tag)}`;
      case "has":
        return `${no ? "has no" : "has an"} ${c.address === "email" ? "email address" : "phone number"}`;
      case "consent":
        return `can be sent marketing ${c.channel === "sms" ? "text messages" : "email"} (consent, not unsubscribed, not suppressed, not on the do-not-contact list)`;
      case "event": {
        const what = `${q(c.kind)} entry from ${c.source}`;
        if (c.when === "ever") return no ? `has no ${what}` : `has a ${what}`;
        if (c.when === "withinDays") return no ? `has no ${what} in the last ${days(c.days!)}` : `has a ${what} in the last ${days(c.days!)}`;
        return no ? `does not have a ${what} whose latest is over ${days(c.days!)} ago` : `has a ${what}, the latest over ${days(c.days!)} ago`;
      }
      case "field": {
        const f = title(c.field) ?? c.field;
        let s: string;
        switch (c.op) {
          case "set":
            s = `has a value for ${f}`;
            break;
          case "is":
            s = `${f} is ${q(c.value)}`;
            break;
          case "in":
            s = `${f} is one of ${(c.values ?? []).map(q).join(", ")}`;
            break;
          case "lt":
            s = `${f} is less than ${q(c.value)}`;
            break;
          case "lte":
            s = `${f} is at most ${q(c.value)}`;
            break;
          case "gt":
            s = `${f} is more than ${q(c.value)}`;
            break;
          case "gte":
            s = `${f} is at least ${q(c.value)}`;
            break;
          case "before":
            s = `${f} is before ${c.value}`;
            break;
          case "after":
            s = `${f} is after ${c.value}`;
            break;
          case "olderThanDays":
            s = `${f} is over ${days(c.days!)} ago`;
            break;
          default:
            s = `${f} is in the last ${days(c.days!)}`;
        }
        return no ? `not: ${s}` : s;
      }
    }
  });
}

// A plugin's rule may read no more than its scopes do (issue #158): only its
// own contact fields (it cannot see other plugins' fields, docs/contract.md
// section 3); tags and addresses only with crm.contacts.read; timeline
// entries only with crm.timeline.read. No consent clause: with a clause that
// picks one contact (its own field set to a unique value) a count would tell
// the plugin that person's consent, suppression or do-not-contact state.
export function pluginRuleProblems(manifest: { name: string; scopes: readonly string[] }, rule: SegmentRule): string[] {
  const has = new Set(effectiveScopes(manifest.scopes));
  const out: string[] = [];
  rule.all.forEach((c, i) => {
    const at = `clause ${i + 1}`;
    if (c.type === "field" && !c.field.startsWith(`${manifest.name}.`)) out.push(`${at}: a plugin's segment may use only its own contact fields (${manifest.name}.<field>)`);
    if ((c.type === "tag" || c.type === "has") && !has.has("crm.contacts.read")) out.push(`${at}: a ${c.type} clause needs the scope crm.contacts.read`);
    if (c.type === "event" && !has.has("crm.timeline.read")) out.push(`${at}: an event clause needs the scope crm.timeline.read`);
    if (c.type === "consent") out.push(`${at}: a plugin's segment cannot use a consent clause; a send checks consent itself`);
  });
  return out;
}

// The consent clause's channel, if the rule has one.
export const consentChannel = (rule: SegmentRule): SegmentChannel | null => rule.all.find((c): c is Extract<SegmentClause, { type: "consent" }> => c.type === "consent")?.channel ?? null;
