// An item's trigger (issues #276 and #308): what it is frozen as when the
// item is asked for, and whether an event matches it when the plugin sends
// under the item. The events that can be a trigger are the trigger catalogue
// (contract/v0/validate.ts triggerEntry): the core's rows in scopes.json and
// the events plugins declare with a contact. sends.ts calls these.
//
// - form.sent (issue #276): "*" or page paths, each frozen with the plugin
//   that has the page live; a post matches while that page is still live.
// - Any other catalogue event: "*", or by filter field the values that
//   match. The filter field of the item holds "*", a value or a list of
//   values of the event's first filter field ("vip" for crm.contact.tagged),
//   or an object of filter fields to a value or a list.
// - The person: the catalogue row's contact property of the event's payload.
// - Who may use it: a plugin that receives it, so holds its read scopes
//   (checked at the ask, and at the send, which is when the event arrived).
import type { FrozenEventTrigger, FrozenFormTrigger, FrozenTrigger, TriggerCatalogueEntry } from "../../contract/v0/types.ts";
import { CORE_EVENTS, effectiveScopes, holdsOwnScope, knownTrigger, pagePathProblem, TRIGGER_PATHS_MAX, TRIGGER_VALUES_MAX, triggerAllows, triggerAny, triggerEntry, triggerEvents, triggerField, triggerText, type Manifest, type TriggerDecl, type TriggerEntry, type TriggerValue } from "../../contract/v0/validate.ts";
import { hasHidden } from "../../contract/v0/hidden.ts";
import type { KernelEnv } from "./env.ts";
import { livePage } from "./forms.ts";
import { installedPlugins } from "./registry.ts";

export class TriggerInputError extends Error {}
const bad = (m: string): never => {
  throw new TriggerInputError(m);
};

export const FORM_SENT = "form.sent";
// The fields every contact has, for crm.contact.field_changed (a plugin's
// contact field is "<plugin>.<field>").
export const CORE_CONTACT_FIELDS = ["name", "email", "phone", "notes"];
// The longest text value a filter may hold (a tag is at most 40).
const VALUE_MAX = 200;

// The catalogue row of `type` with the plugins installed now (and `m`, the
// asking plugin, which may be the emitter).
export async function catalogueRow(env: KernelEnv, type: string, m?: Manifest): Promise<TriggerEntry | null> {
  const installed = (await installedPlugins(env)).map((p) => p.manifest);
  return triggerEntry(type, m ? [m, ...installed.filter((x) => x.name !== m.name)] : installed);
}

// GATE.ask: the item's trigger, read from its filter/trigger field and frozen.
export async function freezeTrigger(env: KernelEnv, owner: string, m: Manifest, on: TriggerDecl, value: unknown): Promise<FrozenTrigger> {
  let event: string;
  let filterValue: unknown;
  if ("events" in on) {
    const any = triggerAny(on);
    const shape = `must be { "event": "<${any ? "an event of the trigger catalogue" : `one of ${triggerEvents(on).join(", ")}`}>", "filter": ... }`;
    if (!value || typeof value !== "object" || Array.isArray(value)) return bad(shape);
    const obj = value as Record<string, unknown>;
    const unknown = Object.keys(obj).filter((k) => k !== "event" && k !== "filter");
    if (unknown.length) return bad(`${shape}; unexpected ${unknown.map((k) => JSON.stringify(k.slice(0, 64))).join(", ")}`);
    const ev = Object.hasOwn(obj, "event") ? obj.event : undefined;
    if (typeof ev !== "string" || !ev) return bad(shape);
    if (!triggerAllows(on, ev)) return bad(`${JSON.stringify(ev.slice(0, 64))} is not one of the trigger events this kind declares (${triggerEvents(on).join(", ")}). Nothing was queued.`);
    if (!Object.hasOwn(obj, "filter") || obj.filter === undefined) return bad(`${shape}: filter is missing`);
    event = ev;
    filterValue = obj.filter;
  } else {
    event = on.event;
    filterValue = value;
  }
  const entry = await catalogueRow(env, event, m);
  if (!entry) bad(`${event} is not an event of the trigger catalogue now: its plugin is not installed, or does not declare it with a contact. Nothing was queued.`);
  const held = effectiveScopes(m.scopes);
  const missing = entry!.requires.filter((s) => !held.includes(s));
  if (event === FORM_SENT) return freezeForm(env, owner, missing.length === 0, filterValue);
  if (missing.length && !holdsOwnScope(held, event)) bad(`plugin ${owner} does not hold ${missing.join(" and ")}, which ${event} needs, so it never receives it. Add the scope through an upgrade. Nothing was queued.`);
  const frozen: FrozenEventTrigger = { event, filter: filterValue === "*" ? "*" : await eventFilter(env, entry!, filterValue) };
  if (!knownTrigger(frozen)) bad(`the trigger in ${triggerField(on)} cannot be shown in plain words on the card. Nothing was queued.`);
  return frozen;
}

// "*", a value or list of values of the first filter field, or an object
// of filter fields; each value of the field's type, at most
// TRIGGER_VALUES_MAX per field. An empty field never means any.
async function eventFilter(env: KernelEnv, entry: TriggerEntry, value: unknown): Promise<Record<string, TriggerValue[]>> {
  const names = entry.fields.map((f) => f.name);
  const shape = names.length
    ? `the trigger's filter must be "*", a value or list of values of ${names[0]}, or an object naming ${names.join(", ")}`
    : `${entry.type} has no filter fields: its trigger's filter must be "*"`;
  const isValue = (v: unknown) => typeof v === "string" || typeof v === "number" || typeof v === "boolean";
  let obj: Record<string, unknown>;
  if (isValue(value) || Array.isArray(value)) {
    if (!names.length) return bad(shape);
    obj = { [names[0]]: value };
  } else if (value && typeof value === "object") obj = value as Record<string, unknown>;
  else return bad(shape);
  const keys = Object.keys(obj);
  if (keys.length === 0) bad(shape);
  const out: Record<string, TriggerValue[]> = {};
  for (const k of keys) {
    const f = entry.fields.find((x) => x.name === k);
    if (!f) bad(`${entry.type} cannot be filtered by ${JSON.stringify(k.slice(0, 64))}; ${names.length ? `its filter fields are ${names.join(", ")}` : "it has no filter fields"}`);
    const raw = Array.isArray(obj[k]) ? (obj[k] as unknown[]) : [obj[k]];
    if (raw.length === 0 || raw.length > TRIGGER_VALUES_MAX) bad(`the filter ${k} must list 1 to ${TRIGGER_VALUES_MAX} values`);
    for (const v of raw) {
      if (f!.type === "string" ? typeof v !== "string" || v === "" || v.length > VALUE_MAX || hasHidden(v) : f!.type === "number" ? typeof v !== "number" || !Number.isFinite(v) : typeof v !== "boolean") {
        bad(`each value of the filter ${k} must be ${f!.type === "string" ? `text of 1 to ${VALUE_MAX} characters with no hidden characters` : `a ${f!.type}`}`);
      }
    }
    out[k] = [...new Set(raw as TriggerValue[])];
  }
  // A field name that no contact has would never match: refused, so a typo
  // is caught at the ask.
  if (entry.type === "crm.contact.field_changed") {
    const declared = new Set((await installedPlugins(env)).flatMap((p) => (p.manifest.contactFields ?? []).map((c) => `${p.name}.${c.name}`)));
    for (const v of out.fields ?? []) if (!CORE_CONTACT_FIELDS.includes(v as string) && !declared.has(v as string)) bad(`no contact has the field ${JSON.stringify(v)}: name one of ${CORE_CONTACT_FIELDS.join(", ")}, or "<plugin>.<field>" of a contact field an installed plugin declares`);
  }
  return out;
}

// form.sent (issue #276): "*" (any form on the site), or each path named
// with the plugin that has a page live there now. A path with no live page,
// or a filter of another shape, is refused: an empty field never means any
// form. A plugin without forms.read and crm.contacts.read receives only the
// posts on its own pages, so the card says only what it can answer: "*" is
// frozen with its own name, and another plugin's page is refused.
async function freezeForm(env: KernelEnv, owner: string, readsForms: boolean, value: unknown): Promise<FrozenFormTrigger> {
  if (value === "*") return readsForms ? { event: FORM_SENT, filter: "*" } : { event: FORM_SENT, filter: "*", plugin: owner };
  const raw = value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 1 && "path" in value ? (value as { path: unknown }).path : value;
  const shape = `the trigger's filter must hold a page path (such as "/spring-sale"), a list of paths, or "*" for any form on the site`;
  const list = typeof raw === "string" ? [raw] : Array.isArray(raw) && raw.length > 0 && raw.every((x) => typeof x === "string") ? [...new Set(raw as string[])] : bad(shape);
  if (list.length > TRIGGER_PATHS_MAX) bad(`the trigger names ${list.length} pages; the limit is ${TRIGGER_PATHS_MAX}`);
  const pages: { path: string; plugin: string }[] = [];
  for (const path of list) {
    const problem = pagePathProblem(path);
    if (problem) bad(`the trigger path ${JSON.stringify(path.slice(0, 100))}: ${problem}`);
    const live = await livePage(env, path);
    if (!live) bad(`no page is live at ${path}, so no form there could fire this trigger. Publish the page first. Nothing was queued.`);
    if (!readsForms && live!.plugin !== owner) bad(`the page at ${path} is published by plugin ${live!.plugin}, and plugin ${owner} does not hold forms.read and crm.contacts.read, so it never receives posts on another plugin's pages. Add those scopes, or name only its own pages. Nothing was queued.`);
    pages.push({ path, plugin: live!.plugin });
  }
  return { event: FORM_SENT, filter: pages };
}

// GATE.send: whether the event being handled matches the frozen trigger,
// and the contact it is about (null when it does not match). The event's
// type is the trigger's (the caller checks); `causedBy` is the event's
// caused_by. The catalogue row is read now: an emitter uninstalled since,
// or one that no longer declares the event with a contact, matches nothing.
export async function triggerContact(env: KernelEnv, t: FrozenTrigger, payload: Record<string, unknown>, causedBy: string | null): Promise<string | null> {
  const entry = await catalogueRow(env, t.event);
  if (!entry) return null;
  const contact = payload[entry.contact];
  if (typeof contact !== "string") return null;
  if (t.event === FORM_SENT) return (await formMatches(env, t as FrozenFormTrigger, payload.path, causedBy)) ? contact : null;
  const f = (t as FrozenEventTrigger).filter;
  if (f === "*") return contact;
  for (const [k, values] of Object.entries(f)) {
    const v = payload[k];
    if (!(Array.isArray(v) ? v : [v]).some((x) => values.includes(x as TriggerValue))) return null;
  }
  return contact;
}

// Whether a post at `path` on a page of `publisher` (the event's caused_by)
// matches a frozen form trigger: a path it names, published by the plugin it
// was frozen with, and that page still live now (a page taken down stops
// matching). For "*", any page still live from the plugin that had it.
async function formMatches(env: KernelEnv, t: FrozenFormTrigger, path: unknown, publisher: string | null): Promise<boolean> {
  if (typeof path !== "string" || !publisher) return false;
  if (t.plugin !== undefined && t.plugin !== publisher) return false;
  if (t.filter !== "*" && !t.filter.some((p) => p.path === path && p.plugin === publisher)) return false;
  return (await livePage(env, path))?.plugin === publisher;
}

// GATE.triggers (issue #344): the trigger catalogue as plugin `m` may use it
// now: every core row and every event an installed plugin declares with a
// contact, each only when `m` holds its read scopes (or the core event's own
// scope). Labels are the kernel's words; nothing a plugin wrote is passed on
// but its event and field names. Read-only: the ask (freezeTrigger) stays
// the authority.
export async function triggerCatalogue(env: KernelEnv, m: Manifest): Promise<TriggerCatalogueEntry[]> {
  const installed = (await installedPlugins(env)).map((p) => p.manifest);
  const emitters = [m, ...installed.filter((x) => x.name !== m.name)];
  const types = [...CORE_EVENTS.filter((e) => e.trigger).map((e) => e.type), ...emitters.flatMap((x) => (x.events?.emits ?? []).filter((e) => e.contact !== undefined).map((e) => e.type))];
  const held = effectiveScopes(m.scopes);
  const out: TriggerCatalogueEntry[] = [];
  for (const type of new Set(types)) {
    const entry = triggerEntry(type, emitters);
    if (!entry) continue;
    if (entry.requires.some((s) => !held.includes(s)) && !holdsOwnScope(held, type)) continue;
    out.push({ event: type, label: triggerText({ event: type, filter: "*" }), fields: entry.fields.map((f) => ({ name: f.name, type: f.type })), emitter: entry.emitter, ...(entry.data ? { data: { ...entry.data } } : {}), ...(entry.ownValues?.length ? { ownValues: [...entry.ownValues] } : {}) });
  }
  return out;
}
