// The Segments screen (issue #158, docs/kernel.md section 24). A segment is
// a saved rule that picks contacts; the kernel evaluates it. Everyone signed
// in sees the segments, the rule in words and a count; an Owner or a
// Marketer builds, saves and deletes them (the kernel enforces both).
//
// The builder is deliberately small (the rule for a primitive, CLAUDE.md
// section 7: editors stay in plugins): clauses are added one at a time from
// one form, every clause must hold, and the draft is counted by the kernel
// before it is saved. The words come from the same describeRule the kernel
// uses (segment-rule.ts). Names, tags and values are people's or plugins'
// text: shown as text, hidden characters as markers.
import type { KernelClient, SegmentCountInfo, SegmentFieldInfo, SegmentInfo, WorkspaceUser } from "./client.ts";
import { errorBox, errorMessages } from "./common.ts";
import type { FormatOptions } from "./format.ts";
import { describeRule, FIELD_OPS, readRule, ruleProblems, type FieldDecl, type FieldOp, type SegmentClause, type SegmentRule } from "./segment-rule.ts";
import { h, hOn, type FormValues, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

export type SegmentsOptions = {
  client: KernelClient;
  onChange: () => void;
  format?: FormatOptions;
};

type Status = { kind: "ok" | "error"; messages: string[] };
type Counted = { result: SegmentCountInfo } | { error: string[] };

const CHANNEL_WORDS = { email: "email", sms: "text messages" } as const;

// The words of a count, with what the consent check left out.
export function countWords(c: SegmentCountInfo): string[] {
  const n = (v: number) => v.toLocaleString("en-US");
  const out = [`${n(c.count)} contact${c.count === 1 ? "" : "s"} in this segment now.`];
  const a = c.audience;
  if (a) {
    const e = a.excluded;
    const left = [
      e.noAddress && `${n(e.noAddress)} without ${a.channel === "sms" ? "a phone number in full international form" : "an email address"}`,
      e.suppressed && `${n(e.suppressed)} on the suppression list`,
      e.doNotContact && `${n(e.doNotContact)} on the do-not-contact list`,
      e.noConsent.none && `${n(e.noConsent.none)} without consent`,
      e.noConsent.withdrawn && `${n(e.noConsent.withdrawn)} who unsubscribed`,
      e.noConsent.pending && `${n(e.noConsent.pending)} who have not confirmed their sign-up`,
      e.noConsent.expired && `${n(e.noConsent.expired)} whose implied consent expired`,
    ].filter(Boolean);
    out.push(`${n(a.sendable)} of ${n(a.matched)} matching contacts can get marketing ${CHANNEL_WORDS[a.channel]} now${left.length ? `; left out: ${left.join(", ")}` : ""}.`);
  }
  return out;
}

export class SegmentsView {
  readonly #o: SegmentsOptions;
  #draft: SegmentClause[] = [];
  #draftName = "";
  #draftCount: Counted | undefined;
  #status: Status | undefined;
  #counts = new Map<string, Counted>();
  #confirm: string | null = null;
  #fields: readonly SegmentFieldInfo[] = [];

  constructor(o: SegmentsOptions) {
    this.#o = o;
  }

  leave(route: string): void {
    if (route !== "segments") {
      this.#status = undefined;
      this.#confirm = null;
      this.#counts.clear();
      this.#draftCount = undefined;
    }
  }

  async render(me: WorkspaceUser): Promise<VNode> {
    let data: { segments: readonly SegmentInfo[]; fields: readonly SegmentFieldInfo[] };
    try {
      data = await this.#o.client.listSegments();
    } catch (err) {
      return h("section", { class: "segments" }, h("h1", {}, "Segments"), errorBox("Could not load the segments.", errorMessages(err)));
    }
    this.#fields = data.fields;
    const editor = me.role === "owner" || me.role === "marketer";
    const title = (key: string) => {
      const f = data.fields.find((x) => x.key === key);
      return f ? `${f.title.text} (${f.displayName.text})` : null;
    };
    const one = (v: string) => reveal(v, { newlines: false });
    return h(
      "section",
      { class: "segments" },
      h("h1", {}, "Segments"),
      h("p", { class: "muted" }, "A segment is a saved rule that picks contacts, such as everyone tagged salon whose last visit was over 30 days ago. It holds only the rule; it is counted again each time, and a count with consent shows who can get marketing now."),
      this.#status ? (this.#status.kind === "ok" ? h("div", { class: "notice ok", role: "status" }, this.#status.messages.join(" ")) : errorBox("Could not save.", this.#status.messages)) : null,
      data.segments.length === 0
        ? h("p", { class: "muted", id: "segments-empty" }, "No segments yet.")
        : h(
            "ul",
            { class: "segment-list", id: "segments" },
            data.segments.map((s) =>
              h(
                "li",
                { id: `segment-${s.id}` },
                h("strong", {}, one(s.name.text)),
                " ",
                h("span", { class: "muted" }, s.plugin ? ["made by the plugin ", h("code", {}, one(s.plugin))] : "made by a workspace user"),
                h("ul", { class: "rule" }, describeRule(s.rule.value, title).map((line) => h("li", {}, one(line)))),
                this.#countLine(this.#counts.get(s.id), `segment-count-${s.id}`),
                hOn("button", { type: "button", id: `count-segment-${s.id}` }, { click: () => this.count(s.id) }, "Count"),
                editor ? this.#deleteControl(s.id) : null,
              ),
            ),
          ),
      editor ? this.#builder(data.fields, title) : h("p", { class: "muted" }, "Only an Owner or a Marketer can make segments."),
    );
  }

  #countLine(c: Counted | undefined, id: string): VNode | null {
    if (!c) return null;
    if ("error" in c) return h("div", { id }, errorBox("Could not count.", c.error));
    const sample = c.result.sample;
    return h(
      "div",
      { class: "segment-count", id, role: "status" },
      countWords(c.result).map((line) => h("p", {}, line)),
      sample.length ? h("p", { class: "muted" }, "For example: ", sample.map((x, i) => [i ? ", " : "", x.name ? reveal(x.name.text, { newlines: false }) : "a contact with no name"])) : null,
    );
  }

  #deleteControl(id: string): VNode {
    if (this.#confirm !== id) return hOn("button", { type: "button", class: "danger", id: `delete-segment-${id}` }, { click: () => ((this.#confirm = id), this.#o.onChange()) }, "Delete");
    return h(
      "span",
      { class: "confirm" },
      "Delete this segment? Its contacts stay; only the rule goes. ",
      hOn("button", { type: "button", class: "danger", id: `delete-segment-now-${id}` }, { click: () => this.deleteSegment(id) }, "Delete"),
      hOn("button", { type: "button", id: `delete-segment-cancel-${id}` }, { click: () => ((this.#confirm = null), this.#o.onChange()) }, "Cancel"),
    );
  }

  #builder(fields: readonly SegmentFieldInfo[], title: (key: string) => string | null): VNode {
    const ops = [...new Set(Object.values(FIELD_OPS).flat())];
    const words = this.#draft.length ? describeRule({ all: this.#draft }, title) : [];
    return h(
      "section",
      { class: "card", id: "segment-builder" },
      h("h2", {}, "New segment"),
      h("p", { class: "muted" }, "Add clauses one at a time. A contact is in the segment when every clause holds."),
      words.length
        ? h(
            "ol",
            { id: "segment-draft" },
            words.map((line, i) => h("li", {}, reveal(line, { newlines: false }), " ", hOn("button", { type: "button", id: `remove-clause-${i}` }, { click: () => this.removeClause(i) }, "Remove"))),
          )
        : h("p", { class: "muted", id: "segment-draft-empty" }, "No clauses yet."),
      hOn(
        "form",
        { class: "form", id: "form-segment-clause" },
        { submit: (v) => this.addClause(v) },
        h(
          "div",
          { class: "field" },
          h("label", { for: "f-clause-type" }, "Clause"),
          h(
            "select",
            { id: "f-clause-type", name: "type" },
            h("option", { value: "tag" }, "Has a tag"),
            h("option", { value: "field" }, "A detail from a plugin"),
            h("option", { value: "event" }, "History entries"),
            h("option", { value: "consent" }, "Can get marketing"),
            h("option", { value: "has" }, "Has an address"),
          ),
        ),
        h("div", { class: "field" }, h("label", { for: "f-clause-tag" }, "Tag"), h("input", { id: "f-clause-tag", name: "tag" })),
        h(
          "div",
          { class: "field" },
          h("label", { for: "f-clause-field" }, "Detail"),
          h("select", { id: "f-clause-field", name: "field" }, h("option", { value: "" }, "(choose)"), fields.map((f) => h("option", { value: f.key }, `${f.title.text} (${f.displayName.text}, ${f.type})`))),
        ),
        h("div", { class: "field" }, h("label", { for: "f-clause-op" }, "Test"), h("select", { id: "f-clause-op", name: "op" }, ops.map((o) => h("option", { value: o }, o)))),
        h("div", { class: "field" }, h("label", { for: "f-clause-value" }, "Value (for in: values separated by commas)"), h("input", { id: "f-clause-value", name: "value" })),
        h("div", { class: "field" }, h("label", { for: "f-clause-source" }, "History from (a plugin name, or core)"), h("input", { id: "f-clause-source", name: "source" })),
        h("div", { class: "field" }, h("label", { for: "f-clause-kind" }, "History kind (such as salon.visit)"), h("input", { id: "f-clause-kind", name: "kind" })),
        h(
          "div",
          { class: "field" },
          h("label", { for: "f-clause-when" }, "When"),
          h("select", { id: "f-clause-when", name: "when" }, h("option", { value: "ever" }, "ever"), h("option", { value: "withinDays" }, "in the last N days"), h("option", { value: "lastOlderThanDays" }, "the latest over N days ago")),
        ),
        h("div", { class: "field" }, h("label", { for: "f-clause-days" }, "Days"), h("input", { id: "f-clause-days", name: "days", type: "number", min: "1", step: "1" })),
        h(
          "div",
          { class: "field" },
          h("label", { for: "f-clause-channel" }, "Channel or address"),
          h("select", { id: "f-clause-channel", name: "channel" }, h("option", { value: "email" }, "email"), h("option", { value: "sms" }, "text messages (phone)")),
        ),
        h("div", { class: "field" }, h("label", {}, h("input", { type: "checkbox", name: "not" }), " Not (the opposite)")),
        h("button", { type: "submit" }, "Add clause"),
      ),
      this.#countLine(this.#draftCount, "segment-draft-count"),
      hOn(
        "form",
        { class: "form", id: "form-segment-save" },
        { submit: (v) => this.save(v) },
        h("div", { class: "field" }, h("label", { for: "f-segment-name" }, "Name"), h("input", { id: "f-segment-name", name: "name", value: this.#draftName })),
        hOn("button", { type: "button", id: "count-draft" }, { click: () => this.countDraft() }, "Count"),
        h("button", { type: "submit", class: "primary" }, "Save segment"),
      ),
    );
  }

  // Public so tests can drive them the same way the DOM applier does.
  addClause(v: FormValues): void {
    const text = (k: string) => (typeof v[k] === "string" ? (v[k] as string).trim() : "");
    const days = Number(text("days"));
    const not = v.not === true || v.not === "on" ? { not: true as const } : {};
    let clause: unknown;
    switch (text("type")) {
      case "tag":
        clause = { type: "tag", tag: text("tag"), ...not };
        break;
      case "has":
        clause = { type: "has", address: text("channel") === "sms" ? "phone" : "email", ...not };
        break;
      case "consent":
        clause = { type: "consent", channel: text("channel") === "sms" ? "sms" : "email" };
        break;
      case "event":
        clause = { type: "event", source: text("source"), kind: text("kind"), when: text("when"), ...(text("when") === "ever" ? {} : { days }), ...not };
        break;
      default: {
        const op = text("op") as FieldOp;
        const raw = text("value");
        // The value as the field's type reads it; the kernel checks it again.
        const type = this.#fields.find((f) => f.key === text("field"))?.type;
        const value: string | number | boolean = type === "number" && raw !== "" ? Number(raw) : type === "boolean" ? raw === "true" || raw === "yes" : raw;
        const arg =
          op === "set"
            ? {}
            : op === "in"
              ? { values: raw.split(",").map((x) => x.trim()).filter(Boolean) }
              : op === "olderThanDays" || op === "withinDays"
                ? { days }
                : { value };
        clause = { type: "field", field: text("field"), op, ...arg, ...not };
      }
    }
    // The kernel's own checks: the shape, then the installed fields.
    const r = readRule({ all: [...this.#draft, clause] });
    const problems = r.rule ? ruleProblems(r.rule, (k) => this.#decl(k)) : r.problems;
    if (!r.rule || problems.length) this.#status = { kind: "error", messages: problems };
    else {
      this.#draft = r.rule.all;
      this.#status = undefined;
      this.#draftCount = undefined;
    }
    this.#o.onChange();
  }

  #decl(key: string): FieldDecl | null {
    const f = this.#fields.find((x) => x.key === key);
    return f ? { type: f.type, ...(f.options ? { options: f.options.map((o) => o.text) } : {}) } : null;
  }

  removeClause(i: number): void {
    this.#draft = this.#draft.filter((_, j) => j !== i);
    this.#draftCount = undefined;
    this.#o.onChange();
  }

  async countDraft(): Promise<void> {
    if (this.#draft.length === 0) {
      this.#status = { kind: "error", messages: ["Add a clause first."] };
      return this.#o.onChange();
    }
    this.#draftCount = await this.#count({ rule: { all: this.#draft } });
    this.#o.onChange();
  }

  async count(segmentId: string): Promise<void> {
    this.#counts.set(segmentId, await this.#count({ segmentId }));
    this.#o.onChange();
  }

  async #count(input: { segmentId?: string; rule?: SegmentRule }): Promise<Counted> {
    try {
      return { result: await this.#o.client.countSegment(input) };
    } catch (err) {
      return { error: errorMessages(err) };
    }
  }

  async save(v: FormValues): Promise<void> {
    const name = typeof v.name === "string" ? v.name.trim() : "";
    this.#draftName = name;
    const problems = [...(name === "" ? ["Give the segment a name."] : []), ...(this.#draft.length === 0 ? ["Add a clause first."] : [])];
    if (problems.length) {
      this.#status = { kind: "error", messages: problems };
      return this.#o.onChange();
    }
    try {
      await this.#o.client.saveSegment({ name, rule: { all: this.#draft } });
      this.#status = { kind: "ok", messages: [`Saved ${name}.`] };
      this.#draft = [];
      this.#draftName = "";
      this.#draftCount = undefined;
    } catch (err) {
      this.#status = { kind: "error", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }

  async deleteSegment(id: string): Promise<void> {
    this.#confirm = null;
    try {
      await this.#o.client.deleteSegment(id);
      this.#counts.delete(id);
      this.#status = { kind: "ok", messages: ["The segment was deleted."] };
    } catch (err) {
      this.#status = { kind: "error", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }
}
