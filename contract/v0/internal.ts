// Internal notifications (issue #367, docs/kernel.md section 35): an item of
// a kind with `approval.purpose: "internal"` tells the workspace's own team
// each time its trigger fires. The kernel freezes who is told (the item's
// team field) and the email (its subject and text fields) when approval is
// asked for, and sends it itself; nothing here reads a plugin's input at
// send time. Pure functions, shared by the kernel (the ask and the send) and
// the app (the card's check), with no Worker imports.
//
// - Who: fixed addresses (each a plain address) and workspace roles, which
//   become the active users' sign-in addresses when each email goes. Never
//   an address from the event, the contact or the plugin.
// - What: plain text only. Placeholders take values from the event that
//   fired it ({{event.<path>}}) and its contact ({{contact.name}},
//   {{contact.email}}, {{contact.phone}}). Every value is data: hidden and
//   control characters are removed, a value is cut to VALUE_MAX characters,
//   and the subject is one line (any line break becomes a space).
import { HIDDEN_CLASS, hasHidden } from "./hidden.ts";

export const TEAM_ROLES = ["owner", "marketer", "staff"] as const;
export type TeamRole = (typeof TEAM_ROLES)[number];
// Who an internal item tells, as frozen at the ask.
export type Team = { addresses: string[]; roles: TeamRole[] };
// Its email, as frozen at the ask, before the placeholders are filled.
export type InternalTemplate = { subject: string; text: string };

// The most fixed addresses an item names, and the most people one notice
// goes to (fixed addresses and role holders together; the rest are left out
// and the plugin log says so).
export const TEAM_ADDRESSES_MAX = 20;
export const TEAM_RECIPIENTS_MAX = 50;
// The most notices (events) one item sends per UTC day; each goes to every
// recipient. What is over it is skipped and logged, never held for later.
export const INTERNAL_PER_ITEM_DAILY = 100;
// The most emails one item sends per UTC day, all its notices together: a
// flood of events cannot use up the workspace's daily sending limit.
export const INTERNAL_EMAILS_PER_ITEM_DAILY = 200;
// Added at the end of an email whose template fills in event fields from
// an event a visitor may have caused (a form, a plugin's event such as a
// website hook call): those parts were not written by the business.
export const VISITOR_LINE = "Parts of this message were typed by a website visitor.";
// Events the core makes from its own records, whose fields no visitor
// types: the contact events and the email events. Any other event (form.sent,
// a plugin's) may carry visitor text.
export function eventMayCarryVisitorText(type: string): boolean {
  return !/^(crm\.contact|email)\./.test(type);
}
// Whether a template fills in any field of the event.
export function usesEventFields(t: InternalTemplate): boolean {
  return [t.subject, t.text].some((s) => [...s.matchAll(INTERNAL_PLACEHOLDER)].some((m) => m[1].startsWith("event.")));
}
export const INTERNAL_SUBJECT_MAX = 200;
export const INTERNAL_TEXT_MAX = 10_000;
// The most characters one filled-in value adds.
export const VALUE_MAX = 1_000;

// A plain address: the shape the email channel's sender setting takes.
const ADDRESS = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}@(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

// {{event.<path>}} (one to three property names into the event's payload),
// {{contact.name}}, {{contact.email}} or {{contact.phone}}, each with an
// optional fallback ({{contact.name|someone}}).
export const INTERNAL_PLACEHOLDER = /\{\{\s*(event(?:\.[A-Za-z_][A-Za-z0-9_-]{0,63}){1,3}|contact\.(?:name|email|phone))\s*(?:\|([^{}|\r\n]{0,40}))?\}\}/g;

// Issue #477: the footer's business name and address, which the email
// channel fills in the text (contract/v0/footer.ts).
const BUSINESS_PLACEHOLDER = /\{\{\s*business\.(?:name|address)\s*\}\}/g;

const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

// The item's team field as frozen, or the problem with it (kernel words).
export function teamOf(v: unknown): Team | string {
  const shape = 'the team must be { "addresses": [email addresses], "roles": ["owner", "marketer", "staff"] }, with at least one address or role';
  if (!obj(v)) return shape;
  const extra = Object.keys(v).filter((k) => k !== "addresses" && k !== "roles");
  if (extra.length) return `${shape}; unexpected ${extra.map((k) => JSON.stringify(k.slice(0, 40))).join(", ")}`;
  const rawA = v.addresses ?? [];
  const rawR = v.roles ?? [];
  if (!Array.isArray(rawA) || !Array.isArray(rawR)) return shape;
  if (rawA.length > TEAM_ADDRESSES_MAX) return `the team names ${rawA.length} addresses; the most is ${TEAM_ADDRESSES_MAX}`;
  const addresses: string[] = [];
  for (const a of rawA) {
    if (typeof a !== "string" || hasHidden(a) || !ADDRESS.test(a.trim())) return `${JSON.stringify(String(a).slice(0, 80))} is not a plain email address, such as team@example.com`;
    const n = a.trim().toLowerCase();
    if (!addresses.includes(n)) addresses.push(n);
  }
  const roles: TeamRole[] = [];
  for (const r of rawR) {
    if (!TEAM_ROLES.includes(r as TeamRole)) return `${JSON.stringify(String(r).slice(0, 40))} is not a role; the roles are owner, marketer and staff`;
    if (!roles.includes(r as TeamRole)) roles.push(r as TeamRole);
  }
  if (addresses.length === 0 && roles.length === 0) return shape;
  return { addresses, roles };
}

// What is wrong with the email's subject and text as written, or null.
export function templateProblem(subject: unknown, text: unknown): string | null {
  if (typeof subject !== "string" || subject.trim() === "" || subject.length > INTERNAL_SUBJECT_MAX) return `the subject must be 1 to ${INTERNAL_SUBJECT_MAX} characters`;
  if (hasHidden(subject)) return "the subject must be one line with no hidden or control characters";
  if (typeof text !== "string" || text.trim() === "" || text.length > INTERNAL_TEXT_MAX) return `the text must be 1 to ${INTERNAL_TEXT_MAX.toLocaleString("en-US")} characters`;
  if (hasHidden(text.replace(/\r?\n/g, ""))) return "the text may hold line breaks but no other hidden or control characters";
  // Issue #477: the text may place the footer's business name and address
  // ({{business.name}}, {{business.address}}); a notice to the team carries
  // no unsubscribe link.
  if (/\{\{\s*unsubscribe_url\s*\}\}/.test(`${subject}${text}`)) return "{{unsubscribe_url}} is for marketing email only; an email to your team carries no unsubscribe link";
  for (const [part, t] of [["subject", subject], ["text", text.replace(BUSINESS_PLACEHOLDER, "")]] as const) {
    if (t.replace(INTERNAL_PLACEHOLDER, "").includes("{{")) return `the ${part} has a placeholder opensignoff does not know: use {{event.<name>}} (up to three names, such as {{event.answers.message}}), {{contact.name}}, {{contact.email}} or {{contact.phone}}, each with an optional fallback such as {{contact.name|someone}}${part === "text" ? "; and {{business.name}} or {{business.address}} for the business in its footer" : ""}`;
  }
  return null;
}

// A value as text, for a plain-text email: a string, number or boolean, or a
// list of them joined with commas; anything else is empty (the fallback
// shows). Hidden and control characters are removed (in the text, a line
// break is kept); in the subject every line break becomes a space.
function asText(v: unknown, oneLine: boolean): string {
  const scalar = (x: unknown) => typeof x === "string" || typeof x === "boolean" || (typeof x === "number" && Number.isFinite(x));
  const raw = scalar(v) ? String(v) : Array.isArray(v) && v.every(scalar) ? v.map(String).join(", ") : "";
  const hidden = new RegExp(HIDDEN_CLASS, "gu");
  const s = raw
    .replace(/\r\n?/g, "\n")
    .replace(hidden, (ch) => (ch === "\n" ? (oneLine ? " " : "\n") : ch === "\t" ? " " : ""))
    .slice(0, VALUE_MAX);
  return oneLine ? s.replace(/\s+/g, " ").trim() : s.trim();
}

// The value at a dotted path of the payload (own properties only).
function at(payload: unknown, path: string[]): unknown {
  let v: unknown = payload;
  for (const p of path) {
    if (!obj(v) || !Object.hasOwn(v, p)) return undefined;
    v = v[p];
  }
  return v;
}

// The email of one notice: the template with each placeholder filled from
// the event's payload and its contact, as plain text. The subject is one
// line of at most INTERNAL_SUBJECT_MAX characters (never empty), the text at
// most INTERNAL_TEXT_MAX.
// With `visitor`, VISITOR_LINE ends the text (after the cut, so it is
// always there).
export function renderInternal(t: InternalTemplate, payload: unknown, contact: { name: string | null; email: string | null; phone: string | null } | null, visitor = false): InternalTemplate {
  const fill = (s: string, oneLine: boolean) =>
    s.replace(INTERNAL_PLACEHOLDER, (_m, which: string, fallback: string | undefined) => {
      const v = which.startsWith("contact.") ? (contact ? contact[which.slice(8) as "name" | "email" | "phone"] : null) : at(payload, which.split(".").slice(1));
      // Issue #477: a value never reads as a placeholder afterwards (the
      // email channel fills {{business.name}} and {{business.address}}).
      return (asText(v, oneLine) || asText(fallback ?? "", oneLine)).replace(/^\{/, " {").replace(/\{(?=\{|$)/g, "{ ");
    });
  const subject = fill(t.subject, true).replace(/\s+/g, " ").trim().slice(0, INTERNAL_SUBJECT_MAX).trim();
  const text = fill(t.text, false).slice(0, INTERNAL_TEXT_MAX);
  return { subject: subject || "A notice from your workspace", text: visitor ? `${text.trimEnd()}\n\n${VISITOR_LINE}` : text };
}

// The card's sentence, in the kernel's words (the app shows it, and MCP's
// approve summary says it).
export function internalCardText(perDay = INTERNAL_PER_ITEM_DAILY): string {
  return `This email goes only to your own team: the addresses and roles shown here, never to contacts and never to an address that an event or the plugin gives. It is not marketing, so it needs no consent and carries no unsubscribe link. Each time the trigger fires, opensignoff fills in the subject and text from the event as plain text and sends it, at most ${perDay} times a day for this item; a role means each active user who has it when the email goes. Any change to the item ends this approval.`;
}
