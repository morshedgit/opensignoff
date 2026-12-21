// Values an event carries (issue #416, added since 0.7; docs/contract.md
// section 3, `events`). An event the plugin declares with `data` carries
// named values in its payload's `data` property: `{ "<name>": value }`,
// each of a declared type. The kernel checks them when the event is
// emitted, so a subscriber may rely on the types; the values themselves
// are still untrusted data (the whole payload reaches a subscriber
// wrapped), typed by whoever caused the event. `form.sent` carries the
// visitor's answers this way, every one as text (the row `"*": "text"`).
// Pure functions, shared by the validator, the kernel's EVENTS.emit, the
// preview's and the form endpoint, with no Worker imports.
import { HIDDEN_CLASS } from "./hidden.ts";

export const EVENT_VALUE_TYPES = ["text", "url", "number"] as const;
export type EventValueType = (typeof EVENT_VALUE_TYPES)[number];
// name -> type. "*" (form.sent only, a core row) stands for any name.
export type EventDataDecl = Readonly<Record<string, EventValueType>>;

// A value's name: what `{{event.<name>}}` and the like can name.
export const EVENT_VALUE_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
// The most values one event declares, and carries.
export const EVENT_VALUES_MAX = 20;
// The most characters of one text value, and of one url value.
export const EVENT_TEXT_MAX = 1_000;
export const EVENT_URL_MAX = 2_000;

// Hidden characters other than the line breaks and tabs a text may hold.
const HIDDEN_BUT_LINES = new RegExp(`(?![\\n\\r\\t])${HIDDEN_CLASS}`, "u");
// A web address: http or https, a host, no space, quote or angle bracket.
const URL_SHAPE = /^https?:\/\/[^\s<>"'`\\]+$/i;

export function isWebAddress(v: string): boolean {
  if (v.length > EVENT_URL_MAX || !URL_SHAPE.test(v)) return false;
  try {
    const u = new URL(v);
    return (u.protocol === "http:" || u.protocol === "https:") && u.hostname !== "";
  } catch {
    return false;
  }
}

// What is wrong with a declaration, or null.
export function eventDataDeclProblem(decl: unknown): string | null {
  if (!decl || typeof decl !== "object" || Array.isArray(decl)) return "data must be an object of value names to text, url or number";
  const entries = Object.entries(decl as Record<string, unknown>);
  if (entries.length === 0) return "data must declare at least one value";
  if (entries.length > EVENT_VALUES_MAX) return `data declares ${entries.length} values; the most is ${EVENT_VALUES_MAX}`;
  for (const [name, type] of entries) {
    if (!EVENT_VALUE_NAME.test(name)) return `${JSON.stringify(name.slice(0, 80))} is not a value name: a letter or _, then letters, digits, _ or -, at most 64`;
    if (!(EVENT_VALUE_TYPES as readonly string[]).includes(type as string)) return `the value ${name} must be text, url or number`;
  }
  return null;
}

// Issue #460 (added since 0.7): the declared values the emitting plugin
// makes itself (events.emits[].ownValues), not typed by whoever caused the
// event: a flow email's subject may use only these from an event a visitor
// can cause. What is wrong with the list, or null. The core's form.sent
// declares none: its answers are always the visitor's.
export function ownValuesProblem(decl: EventDataDecl | undefined, own: unknown): string | null {
  if (!Array.isArray(own) || own.length === 0 || own.some((n) => typeof n !== "string")) return "ownValues must be a list of the names of values in the event's data";
  if (!decl) return "ownValues names values of the event's data, but the event declares no data";
  if (new Set(own).size !== own.length) return "ownValues names a value twice";
  for (const n of own as string[]) if (n === "*" || !Object.hasOwn(decl, n)) return `ownValues names ${JSON.stringify(n.slice(0, 64))}, which is not a value in the event's data`;
  return null;
}

// What is wrong with the values an event carries, or null. A declared value
// may be left out; an undeclared one is refused.
export function eventDataProblem(decl: EventDataDecl, data: unknown): string | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return "data must be an object of declared values";
  const entries = Object.entries(data as Record<string, unknown>);
  if (entries.length > EVENT_VALUES_MAX) return `data carries ${entries.length} values; the most is ${EVENT_VALUES_MAX}`;
  for (const [name, v] of entries) {
    const type = decl[name] ?? (EVENT_VALUE_NAME.test(name) ? decl["*"] : undefined);
    if (!type) return `data.${name.slice(0, 64)} is not declared in the event's data`;
    if (type === "number") {
      if (typeof v !== "number" || !Number.isFinite(v)) return `data.${name} must be a number`;
    } else if (typeof v !== "string") {
      return `data.${name} must be ${type === "url" ? "a web address" : "text"}`;
    } else if (type === "url") {
      if (!isWebAddress(v)) return `data.${name} must be a web address starting with http:// or https://, at most ${EVENT_URL_MAX} characters, with no spaces`;
    } else {
      if (v.length > EVENT_TEXT_MAX) return `data.${name} is longer than ${EVENT_TEXT_MAX} characters`;
      if (HIDDEN_BUT_LINES.test(v)) return `data.${name} holds hidden or control characters`;
    }
  }
  return null;
}

// form.sent's values: the answers a visitor typed, as text. An answer whose
// name or value the rules above do not take is left out of `data` (it is
// still in `answers`), as is any after the first EVENT_VALUES_MAX.
export function formValues(answers: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(answers)) {
    if (Object.keys(out).length >= EVENT_VALUES_MAX) break;
    if (!EVENT_VALUE_NAME.test(k) || v.length > EVENT_TEXT_MAX || HIDDEN_BUT_LINES.test(v)) continue;
    out[k] = v;
  }
  return out;
}
