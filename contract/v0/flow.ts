// Automation flows (issue #307, docs/contract.md section 3 "approval.flow",
// docs/kernel.md section 30). One module the kernel (at the ask and while a
// flow runs), the app's approval card and the tests share: the checks, the
// most a flow can do for one person, and the plain words for each step.
//
// A flow is data in one json field of an approvable item:
//
//   { "steps": [ ...up to 50 ], "exits"?: [ { "event", "thisFlow"? } ] }
//
// Each step has an `id` and exactly one of:
//   send:  { template: "<item id>" } one of the plugin's own items holding
//                                    subject, html and text; then `next`
//   wait:  "2 days"                  a duration; then `next`
//   if:    a condition               then `then` or `else`
//   loop:  "<earlier step id>"       go back there, at most `max` times in
//                                    one person's run; then `next`
//   end:   true
//
// The run starts at the first step. `next`, `then` and `else` name a later
// step in the list; only a loop goes back, and every loop has a `max`, so a
// flow always ends. Conditions are data, never code:
//   { event, since?, thisFlow? }  an event of that type was recorded for the
//                                 person since step `since` last ran (or since
//                                 the run started); `thisFlow`: only one about
//                                 this item (an email of this flow clicked)
//   { tag }                       the contact has the tag
//   { field, is? | in? | gt?, gte?, lt?, lte? }
//                                 a core detail (name, email, phone, notes) or
//                                 a declared contact field (<plugin>.<name>)
//                                 is the value, one of the list, in the range,
//                                 or (none given) set at all
//   { not } | { all } | { any }   combined, up to 4 levels deep, lists of 1 to
//                                 10, and at most FLOW_CONDITION_LEAVES_MAX
//                                 simple conditions in one `if`
// Placeholders in an email: {{name}}, {{first_name}}, {{email}}, {{phone}},
// {{field.<plugin>.<name>}} and {{event.<name>}} (issue #460), each with an optional fallback
// ({{first_name|there}}); nothing else (FLOW_SOURCES; the grammar and its
// rules: placeholders.ts, issue #463).
//
// Issue #436: the html and the text (never the subject) may also hold
// sections, {{#list.<plugin>.<name>}} ... {{/list.<plugin>.<name>}}, each
// repeated once per item of a list a plugin provides (manifest lists), with
// {{item.<field>}} filled in (only inside a section). Sections follow one
// another, never nested; at most LIST_SECTIONS_MAX in one part. The flow
// names each list it uses and how many items it shows: `lists: {
// "<plugin>.<name>": { count? } }`. The kernel reads the items when each
// email goes; the approval covers the provider, the count and the markup,
// not the items, so new data needs no new sign-off.
//
// At the ask the kernel reads each template and freezes its subject, html
// and text into the step (send: { template, subject, html, text }): the
// frozen flow is what the card shows and what runs, and editing a template
// later changes nothing already approved.
//
// Issue #460: an email may also use {{event.<name>}} (with a fallback), a
// value the trigger's event declares (manifest events.emits[].data, issue
// #416), filled from the event that started the run. The kernel checks the
// names against the declaration at the ask and freezes their types
// (eventValueTypes); a text or number is plain text everywhere, a url only
// the whole quoted href of <a> or <area> or src of <img> (found by
// itemPlaces, as list items are), or the plain-text part.
import { isWebAddress, type EventDataDecl, type EventValueType } from "./event-data.ts";
import { eventMayCarryVisitorText } from "./internal.ts";
import { EVENT_FIELD, escapeHtml, eventPlaceProblems, eventUsesOf, fillPlaceholders, inertText, ITEM_FIELD, itemPlaces, linkLike, LIST_REF, listHtmlProblem, listSections, nameLike, placeholderProblems, quietBraces, type EventUse, type ItemPlace, type PlaceholderSources } from "./placeholders.ts";
// Issue #463: the grammar, the html scan and the value rules live in
// placeholders.ts; these names stay here for the callers that import them.
export { EVENT_FIELD, inertText, ITEM_FIELD, itemPlaces, linkLike, LIST_REF, LIST_SECTIONS_MAX, listHtmlProblem, listSections, nameLike, PLACEHOLDER, quietBraces, SCRIPT_ADDRESS, unclosedTag, type EventUse, type ItemPlace, type ListSection } from "./placeholders.ts";

export const FLOW_STEPS_MAX = 50;
export const FLOW_LOOP_MAX = 10;
export const FLOW_EXITS_MAX = 10;
// The most simple conditions one `if` may combine with all, any and not: as
// many as a person can read on the card (nesting alone would allow 10,000).
export const FLOW_CONDITION_LEAVES_MAX = 50;
// The most steps one person's run may take, counting each pass of a loop.
// Each costs up to 3 durable Workflow steps. A Workflow instance may take
// 1,024 steps on Workers Free; Workers Paid allows 10,000 by default
// (configurable up to 25,000). 300 keeps a run well inside either.
export const FLOW_RUN_STEPS_MAX = 300;
// The most the frozen flow (every template's copy in its step) may weigh as
// JSON, in bytes. A Workflow step's result is at most 1 MiB, and a run loads
// the whole frozen flow in one step: a heavier flow would pass sign-off and
// then fail every run. 900 KiB leaves room for the run's own row.
export const FLOW_FROZEN_MAX_BYTES = 900 * 1024;
const STATES_MAX = 20_000;
const SUBJECT_MAX = 200;
const HTML_MAX = 500_000;
const TEXT_MAX = 100_000;
const WAIT_MAX_DAYS = 365;

export type FlowEmail = { subject: string; html: string; text: string };
// A send step as written: the id of one of the plugin's own items.
export type FlowTemplateRef = { template: string };
// A send step as frozen at the ask: the template's copy at that moment.
export type FrozenFlowEmail = FlowTemplateRef & FlowEmail;
export type FlowCondition =
  | { event: string; since?: string; thisFlow?: boolean }
  | { tag: string }
  | { field: string; is?: FlowValue; in?: FlowValue[]; gt?: number | string; gte?: number | string; lt?: number | string; lte?: number | string }
  | { not: FlowCondition }
  | { all: FlowCondition[] }
  | { any: FlowCondition[] };
export type FlowTagAction = { add?: string[]; remove?: string[] };
type FlowValue = string | number | boolean;
export type FlowStep<S = FlowTemplateRef> =
  | { id: string; send: S; next: string }
  | { id: string; wait: string; next: string }
  | { id: string; tag: FlowTagAction; next: string }
  | { id: string; if: FlowCondition; then: string; else: string }
  | { id: string; loop: string; max: number; next: string }
  | { id: string; end: true };
export type FlowExit = { event: string; thisFlow?: boolean };
export type FlowReentry = "active" | "once";
// Issue #436: the lists a flow's emails show, by "<plugin>.<name>", each
// with how many items (1 to 10, at most the list's max; its max when left
// out).
export type FlowLists = Record<string, { count?: number }>;
export type Flow<S = FlowTemplateRef> = { steps: FlowStep<S>[]; exits?: FlowExit[]; reentry?: FlowReentry; lists?: FlowLists };
export type FrozenFlowSteps = Flow<FrozenFlowEmail>;
export type FlowLimits = { maxEmails: number; maxSteps: number; maxDays: number };
export type FlowProblem = { path: string; message: string };

const STEP_ID = /^[a-z][a-z0-9-]{0,39}$/;
const EVENT_TYPE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const FIELD = /^[a-z][a-z0-9-]{1,39}\.[a-z][a-z0-9_]{0,39}$/;
const CORE_FIELDS = new Set(["name", "email", "phone", "notes"]);
const KINDS = ["send", "wait", "tag", "if", "loop", "end"] as const;
export const LIST_ITEMS_MAX = 10;
export const FLOW_LISTS_MAX = 5;
// One item of a list as the kernel fills it: every declared field a string
// it checked (worker/kernel/lists.ts).
export type ListItem = Readonly<Record<string, string>>;
// Issue #463: the placeholders a flow's emails may use: the contact, its
// fields, the trigger's event values, list sections and the footer's.
export const FLOW_SOURCES: PlaceholderSources = { contact: true, fields: true, event: "value", lists: true, business: true, unsubscribe: true };

const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const scalar = (v: unknown): v is FlowValue => typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));

// "2 days" (the manifest's sleep form): milliseconds, or null.
export function waitMs(text: unknown): number | null {
  if (typeof text !== "string") return null;
  const m = /^([1-9][0-9]{0,3}) (minute|hour|day|week)s?$/.exec(text);
  if (!m) return null;
  const ms = Number(m[1]) * { minute: 60_000, hour: 3_600_000, day: 86_400_000, week: 604_800_000 }[m[2] as "minute"];
  return ms <= WAIT_MAX_DAYS * 86_400_000 ? ms : null;
}

export const stepKind = (s: FlowStep<unknown>): (typeof KINDS)[number] => KINDS.find((k) => k in s)!;

const TEMPLATE_ID = /^[A-Za-z0-9_-]{1,100}$/;

// Every problem with one email's copy (a template's subject, html and text),
// each with a JSON Pointer under `at`.
export function emailProblems(e: Record<string, unknown>, at: string): FlowProblem[] {
  const out: FlowProblem[] = [];
  const bad = (path: string, message: string) => out.push({ path, message });
  if (typeof e.subject !== "string" || e.subject.trim() === "" || e.subject.length > SUBJECT_MAX || /[\r\n]/.test(e.subject)) bad(`${at}/subject`, `the subject is one line of 1 to ${SUBJECT_MAX} characters`);
  if (typeof e.html !== "string" || e.html.trim() === "" || e.html.length > HTML_MAX) bad(`${at}/html`, `the html is 1 to ${HTML_MAX} characters`);
  if (typeof e.text !== "string" || e.text.trim() === "" || e.text.length > TEXT_MAX) bad(`${at}/text`, `the text is 1 to ${TEXT_MAX} characters`);
  // Issue #463: the placeholders, as placeholders.ts checks them for the
  // flow's sources ({{unsubscribe_url}} against the purpose: the ask).
  for (const k of ["subject", "html", "text"] as const) {
    const t = e[k];
    if (typeof t !== "string") continue;
    for (const p of placeholderProblems(k, t, FLOW_SOURCES)) bad(`${at}/${k}`, p.message);
  }
  return out;
}


export function listUses(e: FlowEmail): Map<string, { fields: Set<string>; places: ItemPlace[] }> {
  const out = new Map<string, { fields: Set<string>; places: ItemPlace[] }>();
  const places = itemPlaces(e.html);
  for (const k of ["html", "text"] as const) {
    const parts = listSections(e[k]);
    if (typeof parts === "string") continue;
    for (const p of parts) {
      if (typeof p === "string") continue;
      const use = out.get(p.list) ?? out.set(p.list, { fields: new Set(), places: [] }).get(p.list)!;
      for (const m of p.inner.matchAll(ITEM_FIELD)) {
        use.fields.add(m[1]);
        if (k === "html") {
          const at = p.at + m.index!;
          const place = places.find((x) => x.at === at);
          if (place) use.places.push(place);
        }
      }
    }
  }
  return out;
}

// Issue #460: the event values a flow's emails use, by name: the first send
// step that uses each (a JSON Pointer), and where (placeholders.ts
// eventUsesOf).
export function eventUses(flow: FrozenFlowSteps): Map<string, EventUse> {
  return eventUsesOf(flow.steps.flatMap((s, i) => ("send" in s ? [{ at: `/steps/${i}/send`, ...s.send }] : [])));
}

// Issue #460: what is wrong with the event values a flow's emails use, given
// what the trigger's event declares (placeholders.ts eventPlaceProblems; a
// visitor can cause it: eventMayCarryVisitorText). A place no value may take
// is emailProblems'.
export function eventValueProblems(flow: FrozenFlowSteps, event: string, decl: EventDataDecl | undefined, own: readonly string[] = []): FlowProblem[] {
  return eventPlaceProblems(eventUses(flow), event, decl, { own, visitor: eventMayCarryVisitorText(event) }).map((p) => ({ path: p.path, message: p.message }));
}

// Issue #460: the values the emails use that may go in a subject, as the ask
// freezes them: for an event a visitor can cause, those the emitting plugin
// makes itself (`own`); for any other event, every one.
export function eventOwnValues(flow: FrozenFlowSteps, event: string, own: readonly string[] = []): string[] {
  const visitor = eventMayCarryVisitorText(event);
  return [...eventUses(flow).keys()].filter((n) => !visitor || own.includes(n)).sort();
}

// Issue #460: the type of each event value the emails use, as the ask
// freezes it (only names the declaration covers).
export function eventValueTypes(flow: FrozenFlowSteps, decl: EventDataDecl | undefined): Record<string, EventValueType> {
  const out: Record<string, EventValueType> = {};
  for (const name of eventUses(flow).keys()) {
    const type = decl?.[name] ?? decl?.["*"];
    if (type) out[name] = type;
  }
  return out;
}

// Issue #472: what an install or update card says about a plugin that marks
// event values as its own.
export const OWN_VALUES_TRUST = "You are trusting this plugin's word: if it passes on what a visitor typed, that text can appear in an email's subject.";

// Issue #460: the card's plain words for one event value an email uses
// (`own`: one the emitting plugin makes itself, which a subject may use),
// and for all of them.
export const eventValueWords = (name: string, type: EventValueType, own = false): string => `{{event.${name}}}: ${type === "url" ? "the link" : type === "number" ? "the number" : "the text"} the event carries as ${name}${own ? " (made by the plugin that emits the event, so a subject may use it)" : ""}`;
export function eventValuesCardText(eventType: string): string {
  const visitor = eventMayCarryVisitorText(eventType)
    ? " Whoever caused the event (a website visitor, for example) typed them, not your business, except those marked as made by the plugin that emits it; only those may go in a subject."
    : " opensignoff writes this event from its own records.";
  return `Some emails below fill in values the ${eventType} event carries, from the event that started each person's run, so a later step has them too. You approve where they go, not the values: new values need no new sign-off.${visitor} A text or a number goes in as plain text (in the subject, on one line), with any web address in it removed; a link only where the email puts a link's or an image's address, and only an http or https address; a link whose value is missing is left out, its text kept.`;
}

function listsProblems(v: unknown): FlowProblem[] {
  if (!obj(v) || Object.keys(v).length < 1 || Object.keys(v).length > FLOW_LISTS_MAX) return [{ path: "/lists", message: `lists is { "<plugin>.<name>": { count? } }, 1 to ${FLOW_LISTS_MAX} lists` }];
  const out: FlowProblem[] = [];
  for (const [ref, c] of Object.entries(v)) {
    const at = `/lists/${ref.replace(/~/g, "~0").replace(/\//g, "~1")}`;
    if (!LIST_REF.test(ref)) out.push({ path: at, message: "a list is named <plugin>.<name>" });
    else if (!obj(c) || Object.keys(c).some((k) => k !== "count")) out.push({ path: at, message: "a list is { count? }" });
    else if (c.count !== undefined && (!Number.isInteger(c.count) || (c.count as number) < 1 || (c.count as number) > LIST_ITEMS_MAX)) out.push({ path: `${at}/count`, message: `count is a whole number from 1 to ${LIST_ITEMS_MAX}, at most the list's max (its max when left out)` });
  }
  return out;
}

// Every problem with `v` as a flow, each with a JSON Pointer into it. Empty
// means the flow is well formed, bounded and small enough to count.
// `own`: the plugin's name and its contact field names; a field condition
// may name only those. Without it (the app's card) any field is accepted.
// `frozen`: the flow as frozen at the ask, each send step with its copy
// (the card and the run); otherwise as written, each send step a template.
export function flowProblems(v: unknown, o: { own?: { plugin: string; fields: readonly string[] }; fields?: ReadonlySet<string>; frozen?: boolean } = {}): FlowProblem[] {
  const own = o.own;
  const fields = o.fields;
  const out: FlowProblem[] = [];
  const bad = (path: string, message: string) => out.push({ path, message });
  if (!obj(v)) return [{ path: "", message: "a flow is an object: { steps, exits? }" }];
  for (const k of Object.keys(v)) if (k !== "steps" && k !== "exits" && k !== "reentry" && k !== "lists") bad(`/${k}`, `a flow has only steps, exits, reentry and lists, not ${JSON.stringify(k).slice(0, 60)}`);
  if (v.lists !== undefined) listsProblems(v.lists).forEach((p) => out.push(p));
  if (v.reentry !== undefined && v.reentry !== "active" && v.reentry !== "once") bad("/reentry", 'reentry must be "active" (default) or "once"');
  const steps = v.steps;
  if (!Array.isArray(steps) || steps.length === 0) return [...out, { path: "/steps", message: "a flow needs a list of steps" }];
  if (steps.length > FLOW_STEPS_MAX) return [...out, { path: "/steps", message: `a flow has at most ${FLOW_STEPS_MAX} steps; this one has ${steps.length}` }];
  const index = new Map<string, number>();
  steps.forEach((s, i) => {
    if (!obj(s) || typeof s.id !== "string" || !STEP_ID.test(s.id)) return bad(`/steps/${i}/id`, "each step needs an id: lowercase letters, digits and hyphens, starting with a letter, up to 40");
    if (index.has(s.id)) return bad(`/steps/${i}/id`, `two steps are named ${s.id}`);
    index.set(s.id, i);
  });
  if (out.length) return out;
  // A later step, by id.
  const later = (i: number, key: string, target: unknown) => {
    const j = typeof target === "string" ? index.get(target) : undefined;
    if (j === undefined) bad(`/steps/${i}/${key}`, `${key} must name a step of this flow`);
    else if (j <= i) bad(`/steps/${i}/${key}`, `${key} must name a later step; only a loop goes back`);
  };
  const allowed = (s: Record<string, unknown>, i: number, keys: string[]) => {
    for (const k of Object.keys(s)) if (!keys.includes(k)) bad(`/steps/${i}/${k}`, `a ${keys[1]} step has no ${JSON.stringify(k).slice(0, 60)}`);
  };
  let sends = 0;
  (steps as Record<string, unknown>[]).forEach((s, i) => {
    const kinds = KINDS.filter((k) => k in s);
    if (kinds.length !== 1) return bad(`/steps/${i}`, "each step is exactly one of send, wait, tag, if, loop or end");
    const at = `/steps/${i}`;
    switch (kinds[0]) {
      case "send": {
        sends++;
        allowed(s, i, ["id", "send", "next"]);
        const e = s.send;
        const keys = o.frozen ? ["template", "subject", "html", "text"] : ["template"];
        if (!obj(e)) bad(`${at}/send`, o.frozen ? "a frozen send is { template, subject, html, text }" : 'send names a template: { template: "<the id of one of the plugin\'s own items>" }');
        else {
          for (const k of Object.keys(e)) if (!keys.includes(k)) bad(`${at}/send/${k}`, o.frozen ? "a frozen send has only template, subject, html and text" : 'send has only template: { template: "<item id>" }; the email is that item\'s subject, html and text');
          if (typeof e.template !== "string" || !TEMPLATE_ID.test(e.template)) bad(`${at}/send/template`, "template is the id of one of the plugin's own items");
          if (o.frozen) {
            const wrong = emailProblems(e, `${at}/send`);
            wrong.forEach((p) => out.push(p));
            if (!wrong.length) {
              for (const list of listUses(e as FlowEmail).keys()) if (!obj(v.lists) || !(list in v.lists)) bad(`${at}/send`, `this email shows the list ${list}, so the flow names it: lists: { "${list}": { count? } }`);
            }
          }
        }
        later(i, "next", s.next);
        break;
      }
      case "wait":
        allowed(s, i, ["id", "wait", "next"]);
        if (waitMs(s.wait) === null) bad(`${at}/wait`, `wait is a duration such as "2 days" (minutes, hours, days or weeks, at most ${WAIT_MAX_DAYS} days)`);
        later(i, "next", s.next);
        break;
      case "tag": {
        allowed(s, i, ["id", "tag", "next"]);
        const tg = s.tag;
        if (!obj(tg)) bad(`${at}/tag`, 'tag is { add?: ["..."], remove?: ["..."] }');
        else {
          for (const k of Object.keys(tg)) if (k !== "add" && k !== "remove") bad(`${at}/tag/${k}`, "tag has only add and remove");
          const checkTags = (key: "add" | "remove") => {
            const arr = tg[key];
            if (arr === undefined) return;
            if (!Array.isArray(arr) || arr.length < 1 || arr.length > 10 || arr.some((x) => typeof x !== "string" || x.trim() === "" || x.length > 40)) {
              bad(`${at}/tag/${key}`, `${key} is a list of 1 to 10 tags (1 to 40 characters each)`);
            }
          };
          checkTags("add");
          checkTags("remove");
          if (tg.add === undefined && tg.remove === undefined) bad(`${at}/tag`, "tag needs add, remove, or both");
        }
        later(i, "next", s.next);
        break;
      }
      case "if": {
        allowed(s, i, ["id", "if", "then", "else"]);
        const problems = conditionProblems(s.if, `${at}/if`, i, index, own, fields);
        problems.forEach((p) => out.push(p));
        const n = problems.length ? 0 : conditionLeaves(s.if as FlowCondition);
        if (n > FLOW_CONDITION_LEAVES_MAX) bad(`${at}/if`, `this condition checks ${n} things; at most ${FLOW_CONDITION_LEAVES_MAX}, so a person can read it on the card`);
        later(i, "then", s.then);
        later(i, "else", s.else);
        break;
      }
      case "loop": {
        allowed(s, i, ["id", "loop", "max", "next"]);
        const j = typeof s.loop === "string" ? index.get(s.loop) : undefined;
        if (j === undefined) bad(`${at}/loop`, "loop must name a step of this flow");
        else if (j >= i) bad(`${at}/loop`, "a loop goes back to an earlier step");
        if (s.max === undefined) bad(`${at}/max`, `every loop needs max: how many times at most it goes back, 1 to ${FLOW_LOOP_MAX}`);
        else if (!Number.isInteger(s.max) || (s.max as number) < 1 || (s.max as number) > FLOW_LOOP_MAX) bad(`${at}/max`, `max is a whole number from 1 to ${FLOW_LOOP_MAX}`);
        later(i, "next", s.next);
        break;
      }
      case "end":
        allowed(s, i, ["id", "end"]);
        if (s.end !== true) bad(`${at}/end`, "end is true");
        break;
    }
  });
  if (sends === 0) bad("/steps", "a flow sends at least one email");
  if (v.exits !== undefined) {
    if (!Array.isArray(v.exits) || v.exits.length > FLOW_EXITS_MAX) bad("/exits", `exits is a list of up to ${FLOW_EXITS_MAX} events: { event, thisFlow? }`);
    else
      v.exits.forEach((x, j) => {
        if (!obj(x) || typeof x.event !== "string" || !EVENT_TYPE.test(x.event) || x.event.length > 100 || Object.keys(x).some((k) => k !== "event" && k !== "thisFlow") || (x.thisFlow !== undefined && typeof x.thisFlow !== "boolean")) bad(`/exits/${j}`, "an exit is { event, thisFlow? }: a dotted event name such as email.clicked");
      });
  }
  if (out.length) return out;
  // Every step can be reached from the first.
  const seen = new Set<string>();
  const todo = [(steps[0] as FlowStep<unknown>).id];
  const byId = new Map((steps as FlowStep<unknown>[]).map((s) => [s.id, s]));
  while (todo.length) {
    const id = todo.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    todo.push(...successors(byId.get(id)!));
  }
  (steps as FlowStep<unknown>[]).forEach((s, i) => {
    if (!seen.has(s.id)) bad(`/steps/${i}`, `step ${s.id} can never be reached from the first step`);
  });
  if (out.length) return out;
  const limits = flowLimits(v as Flow<unknown>);
  if (!limits) bad("/steps", "the loops of this flow are too intricate to count what it can send; use fewer loops or lower max values");
  else if (limits.maxSteps > FLOW_RUN_STEPS_MAX) bad("/steps", `one person's run could take ${limits.maxSteps} steps; the limit is ${FLOW_RUN_STEPS_MAX}`);
  return out;
}

function conditionProblems(c: unknown, at: string, i: number, index: Map<string, number>, own?: { plugin: string; fields: readonly string[] }, fields?: ReadonlySet<string>, depth = 0): FlowProblem[] {
  const shape = "a condition is { event, since?, thisFlow? }, { tag }, { field, is? | in? | gt? | gte? | lt? | lte? }, { not }, { all } or { any }; nothing else";
  if (depth > 4) return [{ path: at, message: "conditions may be nested at most 4 levels deep" }];
  if (!obj(c)) return [{ path: at, message: shape }];
  const keys = Object.keys(c);
  if ("not" in c) {
    if (keys.length !== 1) return [{ path: at, message: shape }];
    return conditionProblems(c.not, `${at}/not`, i, index, own, fields, depth + 1);
  }
  if ("all" in c || "any" in c) {
    const key = "all" in c ? "all" : "any";
    if (keys.length !== 1) return [{ path: at, message: shape }];
    const arr = c[key];
    if (!Array.isArray(arr) || arr.length < 1 || arr.length > 10) return [{ path: `${at}/${key}`, message: `${key} is a list of 1 to 10 conditions` }];
    return arr.flatMap((sub, j) => conditionProblems(sub, `${at}/${key}/${j}`, i, index, own, fields, depth + 1));
  }
  if ("event" in c) {
    if (keys.some((k) => !["event", "since", "thisFlow"].includes(k))) return [{ path: at, message: shape }];
    if (typeof c.event !== "string" || !EVENT_TYPE.test(c.event) || c.event.length > 100) return [{ path: `${at}/event`, message: "event is a dotted event name such as email.clicked" }];
    if (c.thisFlow !== undefined && typeof c.thisFlow !== "boolean") return [{ path: `${at}/thisFlow`, message: "thisFlow is true or false" }];
    if (c.since !== undefined) {
      const j = typeof c.since === "string" ? index.get(c.since) : undefined;
      if (j === undefined || j >= i) return [{ path: `${at}/since`, message: "since names an earlier step of this flow (or leave it out: since the run started)" }];
    }
    return [];
  }
  if ("tag" in c) {
    if (keys.length !== 1 || typeof c.tag !== "string" || c.tag.trim() === "" || c.tag.length > 40) return [{ path: at, message: "a tag condition is { tag }, a tag of 1 to 40 characters" }];
    return [];
  }
  if ("field" in c) {
    const ops = ["is", "in", "gt", "gte", "lt", "lte"];
    if (keys.some((k) => k !== "field" && !ops.includes(k))) return [{ path: at, message: shape }];
    if ("is" in c && ("in" in c || "gt" in c || "gte" in c || "lt" in c || "lte" in c)) return [{ path: at, message: shape }];
    if ("in" in c && ("gt" in c || "gte" in c || "lt" in c || "lte" in c)) return [{ path: at, message: shape }];
    if (typeof c.field !== "string" || (!CORE_FIELDS.has(c.field) && !FIELD.test(c.field))) {
      return [{ path: `${at}/field`, message: "field is name, email, phone, notes, or <plugin>.<name>" }];
    }
    if (!CORE_FIELDS.has(c.field)) {
      if (fields) {
        if (!fields.has(c.field)) return [{ path: `${at}/field`, message: `field ${c.field} is not a declared contact field this plugin can read` }];
      } else if (own && (!c.field.startsWith(`${own.plugin}.`) || !own.fields.includes(c.field.slice(own.plugin.length + 1)))) {
        return [{ path: `${at}/field`, message: `field must be one of plugin ${own.plugin}'s own contact fields (manifest contactFields)` }];
      }
    }
    if ("is" in c && !scalar(c.is)) return [{ path: `${at}/is`, message: "is is a text, number or true or false" }];
    if ("in" in c && (!Array.isArray(c.in) || c.in.length < 1 || c.in.length > 20 || !c.in.every(scalar))) return [{ path: `${at}/in`, message: "in is a list of 1 to 20 texts, numbers or true or false" }];
    for (const op of ["gt", "gte", "lt", "lte"] as const) {
      if (op in c && typeof c[op] !== "string" && !(typeof c[op] === "number" && Number.isFinite(c[op]))) {
        return [{ path: `${at}/${op}`, message: `${op} is a number or text (such as a YYYY-MM-DD date)` }];
      }
    }
    return [];
  }
  return [{ path: at, message: shape }];
}

// How many simple conditions (event, tag, field) a condition holds.
export const conditionLeaves = (c: FlowCondition): number => ("not" in c ? conditionLeaves(c.not) : "all" in c ? c.all.reduce((n, x) => n + conditionLeaves(x), 0) : "any" in c ? c.any.reduce((n, x) => n + conditionLeaves(x), 0) : 1);

const successors = (s: FlowStep<unknown>): string[] => ("send" in s || "wait" in s || "tag" in s ? [s.next] : "if" in s ? [s.then, s.else] : "loop" in s ? [s.loop, s.next] : []);

// The step a loop leads to, and its count: a loop goes back while it has
// gone back fewer than `max` times in this run, then on to `next`. Counts
// never reset within a run.
export function loopTarget(s: { loop: string; max: number; next: string }, done: number): { to: string; back: boolean } {
  return done < s.max ? { to: s.loop, back: true } : { to: s.next, back: false };
}

// The most one person's run can do, over every path the branches allow and
// every pass the loops allow: emails sent, steps taken, and days waited.
// Null when counting would take too long (the validator refuses that flow).
export function flowLimits(flow: Flow<unknown>): FlowLimits | null {
  const byId = new Map(flow.steps.map((s) => [s.id, s]));
  const loops = flow.steps.filter((s) => "loop" in s).map((s) => s.id);
  const memo = new Map<string, FlowLimits>();
  let states = 0;
  const walk = (id: string, counts: number[]): FlowLimits | null => {
    const key = `${id}|${counts.join(",")}`;
    const hit = memo.get(key);
    if (hit) return hit;
    if (++states > STATES_MAX) return null;
    const s = byId.get(id)!;
    let best: FlowLimits | null;
    if ("end" in s) best = { maxEmails: 0, maxSteps: 0, maxDays: 0 };
    else if ("loop" in s) {
      const li = loops.indexOf(s.id);
      const t = loopTarget(s, counts[li]);
      const next = t.back ? counts.map((c, k) => (k === li ? c + 1 : c)) : counts;
      best = walk(t.to, next);
    } else {
      best = null;
      for (const n of successors(s)) {
        const r = walk(n, counts);
        if (!r) return null;
        best = best ? { maxEmails: Math.max(best.maxEmails, r.maxEmails), maxSteps: Math.max(best.maxSteps, r.maxSteps), maxDays: Math.max(best.maxDays, r.maxDays) } : r;
      }
    }
    if (!best) return null;
    const own: FlowLimits = { maxEmails: best.maxEmails + ("send" in s ? 1 : 0), maxSteps: best.maxSteps + 1, maxDays: best.maxDays + ("wait" in s ? (waitMs(s.wait) ?? 0) / 86_400_000 : 0) };
    memo.set(key, own);
    return own;
  };
  const r = walk(flow.steps[0].id, loops.map(() => 0));
  return r ? { ...r, maxDays: Math.round(r.maxDays * 100) / 100 } : null;
}

// Every text of the flow's emails, for the file checks (media.ts).
export const flowTexts = (flow: FrozenFlowSteps): string[] => flow.steps.flatMap((s) => ("send" in s ? [s.send.subject, s.send.html, s.send.text] : []));

// What an event name means, in plain words, for the card.
const EVENT_WORDS: Record<string, string> = {
  "email.clicked": "clicked a link in an email",
  "email.opened": "opened an email (unreliable: mail apps load images ahead of time)",
  "email.delivered": "had an email delivered",
  "email.bounced": "had an email bounce",
  "email.sent": "was sent an email",
  "form.sent": "sent a form",
  "crm.contact.tagged": "was given a tag",
  "crm.contact.untagged": "had a tag removed",
  "crm.contact.field_changed": "had a contact detail changed",
  "crm.contact.created": "was added as a contact",
  "crm.contact.updated": "had their contact details updated",
  "crm.contact.unsubscribed": "unsubscribed from marketing",
  "crm.timeline.appended": "had a timeline entry recorded",
};
export const eventWords = (type: string): string => EVENT_WORDS[type] ?? `had the event ${type}`;

const showValue = (v: FlowValue) => (typeof v === "string" ? JSON.stringify(v) : String(v));

// A condition in plain words: "they clicked a link in an email of this flow
// since step welcome".
export function conditionWords(c: FlowCondition): string {
  if ("not" in c) return `not (${conditionWords(c.not)})`;
  if ("all" in c) return c.all.map((x) => `(${conditionWords(x)})`).join(" and ");
  if ("any" in c) return c.any.map((x) => `(${conditionWords(x)})`).join(" or ");
  if ("event" in c) {
    const what = eventWords(c.event);
    const own = c.thisFlow ? (c.event.startsWith("email.") ? " (an email of this flow)" : " (about this flow)") : "";
    return `the person ${what}${own} ${c.since ? `since step ${c.since} last ran` : "since this run started"} [event ${c.event}]`;
  }
  if ("tag" in c) return `the contact has the tag ${JSON.stringify(c.tag)}`;
  if ("in" in c && c.in) return `the contact detail ${c.field} is one of ${c.in.map(showValue).join(", ")}`;
  if ("is" in c && c.is !== undefined) return `the contact detail ${c.field} is ${showValue(c.is)}`;
  const cmp: string[] = [];
  if (c.gt !== undefined) cmp.push(`greater than ${showValue(c.gt)}`);
  if (c.gte !== undefined) cmp.push(`at least ${showValue(c.gte)}`);
  if (c.lt !== undefined) cmp.push(`less than ${showValue(c.lt)}`);
  if (c.lte !== undefined) cmp.push(`at most ${showValue(c.lte)}`);
  if (cmp.length) return `the contact detail ${c.field} is ${cmp.join(" and ")}`;
  return `the contact detail ${c.field} is set`;
}

// One step in plain words. The email itself is shown in full beside it.
export function stepWords(s: FlowStep<FlowTemplateRef>): string {
  if ("send" in s) return `Send the email below (as template ${s.send.template} read when this was asked for), then go to step ${s.next}.`;
  if ("wait" in s) return `Wait ${s.wait}, then go to step ${s.next}.`;
  if ("tag" in s) {
    const parts: string[] = [];
    if (s.tag.add?.length) parts.push(`add tag${s.tag.add.length === 1 ? "" : "s"} ${s.tag.add.map((t) => JSON.stringify(t)).join(", ")}`);
    if (s.tag.remove?.length) parts.push(`remove tag${s.tag.remove.length === 1 ? "" : "s"} ${s.tag.remove.map((t) => JSON.stringify(t)).join(", ")}`);
    return `Update the contact (${parts.join(" and ")}), then go to step ${s.next}.`;
  }
  if ("if" in s) return `If ${conditionWords(s.if)}, go to step ${s.then}; otherwise go to step ${s.else}.`;
  if ("loop" in s) return `Go back to step ${s.loop}, at most ${s.max} time${s.max === 1 ? "" : "s"} in one person's run; after that, go to step ${s.next}.`;
  return "End.";
}

export const exitWords = (x: FlowExit): string => `the person ${eventWords(x.event)}${x.thisFlow ? (x.event.startsWith("email.") ? " (an email of this flow)" : " (about this flow)") : ""} [event ${x.event}]`;


// The email as it goes to one person: each placeholder filled with the
// contact's details (HTML-escaped in the html), or its fallback, or nothing.
// A contact's values may be what a visitor typed (issue #428): a name with a
// web address or a host name in it is left out everywhere, and the subject
// takes a value only when it looks like a name (else its fallback, or
// nothing).
//
// Issue #436: `lists` fill the list sections, each section's markup once per
// item (a list without items: the section is left out). Each value goes in
// once, HTML-escaped in the html, and nothing put in is read again: an item
// "{{email}}" or a name "{{item.url}}" stays as written.
//
// Issue #460: `events` fill {{event.<name>}} (eventValue): the values of the
// event that started the run, as the kernel checked them by their frozen
// types (a text already through lists.ts cleanText).
export function renderFlowEmail(
  e: FlowEmail,
  contact: { name: string | null; email?: string | null; phone?: string | null; fields?: Readonly<Record<string, FlowValue>> },
  lists: Readonly<Record<string, readonly ListItem[]>> = {},
  events: EventValues = {},
): FlowEmail {
  const clean = (s: string | null | undefined) => (s ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 200);
  const typed = clean(contact.name).slice(0, 100);
  const name = linkLike(typed) ? "" : typed;
  const first = name.split(" ")[0] ?? "";
  const fill = (t: string, esc: boolean, subject = false) =>
    fillPlaceholders(t, FLOW_SOURCES, (which, fallback) => {
      // Only the subject reaches here with one: withLists fills the others.
      if (which.startsWith("event.")) return quietBraces(eventValue(events, which.slice(6), fallback, "subject"), false);
      let raw = "";
      if (which === "name") raw = name;
      else if (which === "first_name") raw = first;
      else if (which === "email") raw = clean(contact.email);
      else if (which === "phone") raw = clean(contact.phone);
      else if (which.startsWith("field.") && contact.fields) {
        const fv = contact.fields[which.slice(6)];
        raw = fv === undefined || fv === null ? "" : clean(String(fv));
      }
      const v = (subject && raw && !nameLike(raw) ? "" : raw) || (fallback ?? "").trim();
      return quietBraces(esc ? escapeHtml(v) : v, esc);
    });
  // Issue #460: filled, the subject is still at most SUBJECT_MAX characters.
  return { subject: Array.from(fill(e.subject, false, true)).slice(0, SUBJECT_MAX).join("").trimEnd(), html: withLists(e.html, lists, true, (t) => fill(t, true), events), text: withLists(e.text, lists, false, (t) => fill(t, false), events) };
}

// Issue #460: the values of the event that started a run, by name, each with
// its type as frozen at the ask (FrozenFlow.events in the kernel) and as the
// kernel checked it: a text through cleanText (one line, no web address), a
// url an http or https address, a number as text.
// `own`: a value the subject may show (FrozenFlow.ownValues in the kernel);
// a subject never shows any other.
export type EventValues = Readonly<Record<string, { type: EventValueType; value: string; own?: boolean }>>;

// One event value as it goes in at `where` (unescaped): a place in the html
// (itemPlaces), "plain" (the plain-text part) or "subject". A text or number
// is inert text everywhere (inertText) and never a link's address; a url only
// a whole href or src, or the plain-text part, and an http or https address
// there (isWebAddress, checked again). Missing or not allowed there: the
// fallback (in an href or src only a web address), or nothing.
function eventValue(events: EventValues, name: string, fallback: string | undefined, where: ItemPlace["where"] | "plain" | "subject"): string {
  const e = Object.hasOwn(events, name) ? events[name] : undefined;
  const fb = (fallback ?? "").trim();
  if (where === "bad") return "";
  if (where === "href" || where === "src") return e?.type === "url" && isWebAddress(e.value) ? e.value : isWebAddress(fb) ? fb : "";
  if (e?.type === "url") return where === "plain" && isWebAddress(e.value) ? e.value : fb;
  if (where === "subject" && !e?.own) return fb;
  const v = e ? inertText(e.value.replace(/\s+/g, " ").trim()) : "";
  return v || fb;
}

// Issue #460: an <a> or <area> whose href is an event value that is missing
// (no value and no web address as fallback) is dropped, the link's text
// kept: the start tag, and for <a> the first </a> after it.
function dropEmptyLinks(t: string, events: EventValues): string {
  if (listHtmlProblem(t)) return t;
  const fallbacks = new Map([...t.matchAll(EVENT_FIELD)].map((m) => [m.index!, m[2]]));
  const drop = new Map<number, { name: string; from: number; to: number }>();
  for (const p of itemPlaces(t, EVENT_FIELD)) {
    if (p.where === "href" && p.tag && eventValue(events, p.field, fallbacks.get(p.at), "href") === "") drop.set(p.tag.from, p.tag);
  }
  let out = t;
  for (const tag of [...drop.values()].sort((a, b) => b.from - a.from)) {
    if (tag.name === "a") {
      const close = /<\/a(?=[\s/>])[^>]*>?/i.exec(out.slice(tag.to));
      if (close) out = out.slice(0, tag.to + close.index) + out.slice(tag.to + close.index + close[0].length);
    }
    out = out.slice(0, tag.from) + out.slice(tag.to);
  }
  return out;
}


// One part with its list sections filled: `other` fills (or keeps) the text
// around and between the item values, which go in as they are (escaped when
// `esc`) and are never read again. The approval frame's preview keeps the
// other placeholders.
//
// Issue #460: with `events`, the {{event.<name>}} placeholders too, in the
// same pass (eventValue), each by its place in the html; an <a> or <area>
// whose event href is missing is dropped first (dropEmptyLinks). Without
// them (the card's frame) they are left to `other`.
export function withLists(t: string, lists: Readonly<Record<string, readonly ListItem[]>>, esc: boolean, other: (t: string) => string = (x) => x, events?: EventValues): string {
  if (events && esc) t = dropEmptyLinks(t, events);
  const parts = listSections(t);
  // The html checked again where each value goes (the ask refused the
  // rest): nothing outside text and a whole href or src value, and there
  // only an https address (an event's url: http or https).
  // A part the ask would refuse whole (listHtmlProblem) gets no value
  // anywhere.
  const scanned = esc && !listHtmlProblem(t);
  const places = esc ? new Map(scanned ? itemPlaces(t).map((p) => [p.at, p.where]) : []) : null;
  const eventPlaces = new Map(scanned && events ? itemPlaces(t, EVENT_FIELD).map((p) => [p.at, p.where]) : []);
  const eventAt = events ? [...t.matchAll(EVENT_FIELD)] : [];
  // The text from `from` to `to` of the part, with its event values (when
  // given) and `other` around them.
  const span = (from: number, to: number) => {
    let out = "";
    let last = from;
    for (const m of eventAt) {
      if (m.index! < from || m.index! >= to) continue;
      out += other(t.slice(last, m.index));
      const v = eventValue(events!, m[1], m[2], esc ? (eventPlaces.get(m.index!) ?? "bad") : "plain");
      out += quietBraces(esc ? escapeHtml(v) : v, esc);
      last = m.index! + m[0].length;
    }
    return out + other(t.slice(last, to));
  };
  if (typeof parts === "string") return span(0, t.length);
  const one = (inner: string, from: number, item: ListItem) => {
    let out = "";
    let last = 0;
    for (const m of inner.matchAll(ITEM_FIELD)) {
      out += span(from + last, from + m.index!);
      let v = Object.hasOwn(item, m[1]) ? item[m[1]] : "";
      const where = places?.get(from + m.index!);
      if (places && where !== "text" && !(where && where !== "bad" && /^https:\/\/[^\s"'<>]+$/.test(v))) v = "";
      // A value in text never works as an address, even if a scanner
      // mistake put it in an attribute: no javascript:, vbscript: or data:
      // anywhere, and a leading scheme or "//" broken.
      if (places && where === "text") v = inertText(v);
      out += quietBraces(esc ? escapeHtml(v) : v, esc);
      last = m.index! + m[0].length;
    }
    return out + span(from + last, from + inner.length);
  };
  let at = 0;
  return parts
    .map((p) => {
      if (typeof p === "string") {
        at += p.length;
        return span(at - p.length, at);
      }
      at = p.end;
      return (lists[p.list] ?? []).map((item) => one(p.inner, p.at, item)).join("");
    })
    .join("");
}
