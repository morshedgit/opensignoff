// Transactional Email: each person gets their own message (contract 0.7).
// Two approvable kinds, both `purpose: "transactional"`:
//  - message ("Triggered email"): `on` a trigger of the catalogue. The
//    plugin subscribes to each event its kind lists; the handler sends every
//    approved item whose frozen trigger is that event to the event's person.
//  - listMessage ("Email to a list"): an `audience` of contact ids or a
//    search; Send now mails the next 50 approved people not yet sent it.
// Each email is filled in from the person's own contact: name, email, phone,
// and the details this plugin keeps on contacts (link, code, details). A
// person whose email needs a detail they lack, with no fallback, is held,
// not sent a blank. A list: once per person per item, as the kernel keeps it.
// A trigger (1.1, issue 416): once per triggering event, as the kernel keeps
// it (a retried delivery of the same event sends nothing again), so each hook
// call, form post or tag added sends its own email. The plugin's own
// `deliveries` table keeps the last result per person, for the People list.
// Nothing is saved on an item after it is asked for: a save ends its approval.
// 1.1 (issue 416): a triggered email may also use the values its triggering
// event carries (the event's `data`, declared by its emitter with a type
// each and checked by the kernel at the emit): {{event.<name>}}, such as the
// link a website hook passed on. Only a web address value may be a link's
// address; a text value is never made a link. A value the event did not
// carry, with no fallback, holds the email as a missing detail does. The ask
// refuses a name the event does not declare.
// 1.2 (issue 428): a contact's name, email and phone may be what a visitor
// typed on a public form, so they are treated like an event's text: never
// made a link in the HTML made from the text, a name with a web address or a
// host name in it is left out, and a subject takes them only when they look
// like a name, and an event's value only when it holds no web address (else
// its fallback, or nothing).
// 1.5 (issue 463): the ask checks the message with the kernel's one
// placeholder checker (GATE.checkPlaceholders, checkEmail below) instead of
// a copy: for an event a visitor can cause, a subject takes only a value the
// emitting plugin makes itself, a web address value never goes in a subject
// or the HTML's text, a value only in text or a quoted href of <a> or <area>
// or src of <img>, and a fallback is at most 40 characters. Each event
// value of the HTML is filled by the place the kernel gives for it (its
// `places`), never by a scan of its own. The render (hold on a missing
// value, the HTML made from the text) stays here.
// 1.6 (issue 412): a send the kernel answered "queued" (the workspace's
// daily limit) settles later, and may not go after all: cancelled when its
// approval ends, skipped when the address changed, failed. The plugin reads
// how each queued send of its own ended (GATE.sendStatus) before it shows
// People or its counts and before it sends the item to that person again, so
// such an email is recorded as not delivered, never as waiting for ever.
import type { Plugin, PluginContext, PluginEvent, StoredThing, JsonObject, ContactSearch, FrozenTrigger, EventValueType, PlaceholderPlace, PlaceholderReport } from "@opensignoff/contract/v0";

type Scopes = "store.write" | "gate.send" | "crm.contacts.read" | "crm.fields.write" | "forms.read" | "events.subscribe";
type Ctx = PluginContext<Scopes>;
const TRIGGERED = "transactional-email.message";
const LISTED = "transactional-email.listMessage";
const BATCH = 50;
// The kernel's longest subject.
const SUBJECT_MAX = 200;
// The statuses that mean the person has the email, or it is on its way.
const HAS = new Set(["sent", "queued", "sending", "unknown"]);
const MERGE = /\{\{\s*((?:event\.)?[A-Za-z_][A-Za-z0-9_-]*)\s*(?:\|([^}]*))?\}\}/g;
const EVENT_PREFIX = "event.";
const FIELDS = ["first_name", "name", "email", "phone", "link", "code", "details"];
const OWN_FIELDS = ["link", "code", "details"];
// The contact's own values, which a visitor may have typed (issue 428).
const TYPED = new Set(["first_name", "name", "email", "phone"]);
// Looks like a person's name: letters, digits, spaces and . ' ’ - , only,
// and no host name in it (a letter or digit, a dot, then two lower-case
// letters; the same rule as contract/v0/flow.ts linkLike, kept identical).
const NAME_CHARS = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} .,'\u2019-]*$/u;
const HOST_LIKE = /[\p{L}\p{N}]\.\p{Ll}{2,}/u;
// A web address or a host name: "://", "www.", or a host such as example.com.
const linkLike = (s: string): boolean => /:\/\/|www\./i.test(s) || HOST_LIKE.test(s);
const nameLike = (s: string): boolean => s.length <= 100 && NAME_CHARS.test(s) && !linkLike(s);

function plain(v: unknown): unknown {
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const o = v as { kind?: string; text?: unknown; value?: unknown };
    if (o.kind === "untrusted_text") return o.text;
    if (o.kind === "untrusted_data") return o.value;
  }
  return v;
}
const str = (v: unknown): string => {
  const p = plain(v);
  return typeof p === "string" ? p : "";
};
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

type Email = { subject: string; html: string; text: string };
type Person = Record<string, string>;
// The values the triggering event carries (its `data`), and their declared
// types, when known ("*": any name). Empty for an email to a list.
type EventValues = { values: Record<string, string>; types: Record<string, EventValueType> | null; event?: string };
const NO_EVENT: EventValues = { values: {}, types: null };
const typeOf = (ev: EventValues, name: string): EventValueType | undefined => ev.types?.[name] ?? ev.types?.["*"];
const isWebAddress = (v: string) => /^https?:\/\/[^\s<>"'`\\]+$/i.test(v);
// Where each event value sits in the HTML, as the kernel reads it (1.5,
// issue 463: GATE.checkPlaceholders), by where its "{{" starts:
// - "href" or "src": the whole quoted address: only a web address;
// - "path": after a fixed http or https host in an address: any value,
//   URL-encoded;
// - "text": the text, escaped;
// - "bad", or a value the kernel did not place: never (held as missing).
type Places = ReadonlyMap<number, PlaceholderPlace["where"]>;
const NO_PLACES: Places = new Map();
const report = (ctx: Ctx, e: Email, event: string | undefined): Promise<PlaceholderReport> =>
  ctx.env.GATE.checkPlaceholders({ ...e, names: FIELDS, purpose: "transactional", ...(event ? { event } : {}) });
// The places of the event values in the HTML; none when it holds none, or
// when the kernel cannot be asked (then every one is held).
async function placesOf(ctx: Ctx, e: Email, event: string | undefined): Promise<Places> {
  if (!event || !/\{\{\s*event\./.test(e.html)) return NO_PLACES;
  try {
    return new Map((await report(ctx, e, event)).places.map((p) => [p.at, p.where]));
  } catch {
    return NO_PLACES;
  }
}
// The event values an email uses, each with whether it is a link's or an
// image's whole address in the HTML.
function eventNames(e: Email, places: Places): { name: string; address: boolean }[] {
  const out = new Map<string, boolean>();
  for (const [s, html] of [[e.subject, false], [e.text, false], [e.html, true]] as const) {
    for (const m of s.matchAll(MERGE)) {
      if (!m[1].startsWith(EVENT_PREFIX)) continue;
      const name = m[1].slice(EVENT_PREFIX.length);
      const where = html ? places.get(m.index!) : undefined;
      out.set(name, (out.get(name) ?? false) || where === "href" || where === "src");
    }
  }
  return [...out].map(([name, address]) => ({ name, address }));
}

// --- merge fields ------------------------------------------------------------
// Fills in one text; `missing` collects fields used with no value and no
// fallback. In HTML, an event value at the start of a link's address must be
// a web address (else it is missing), and one inside an address is encoded.
// `hold`, when given, replaces each event value of type text and each of the
// contact's own values with a marker (for htmlFromText, so a visitor's words
// never become a link). In a subject (`subject`), a contact's typed detail
// that does not look like a name, or an event value with a web address in
// it, gives way to its fallback, or to nothing (issue 428).
function merge(s: string, p: Person, ev: EventValues, html: boolean, missing: Set<string>, hold?: string[], subject = false, places: Places = NO_PLACES): string {
  return s.replace(MERGE, (_m, k: string, fb: string | undefined, at: number) => {
    const fallback = (fb ?? "").trim();
    if (subject) {
      // A contact's typed details only when they look like a name; an
      // event's value (whoever caused the event typed it) when it holds no
      // web address or host name. The owner's own details are kept.
      const fromEvent = k.startsWith(EVENT_PREFIX);
      const raw = fromEvent ? (ev.values[k.slice(EVENT_PREFIX.length)] ?? "").trim() : (p[k] ?? "").trim();
      if (raw && (fromEvent ? linkLike(raw) : TYPED.has(k) && !nameLike(raw))) return fallback;
    }
    if (k.startsWith(EVENT_PREFIX)) {
      const name = k.slice(EVENT_PREFIX.length);
      let val = (ev.values[name] ?? "").trim() || fallback;
      const place = html ? (places.get(at) ?? "bad") : "text";
      const ty = typeOf(ev, name);
      if (place === "bad" || ((place === "href" || place === "src") && (!isWebAddress(val) || (ty !== undefined && ty !== "url")))) val = "";
      if (!val) {
        missing.add(k);
        return "";
      }
      if (place === "path") return esc(encodeURIComponent(val));
      if (hold && !(ev.values[name] && typeOf(ev, name) === "url" && isWebAddress(val))) {
        hold.push(val);
        return `\uE000${hold.length - 1}\uE001`;
      }
      return html ? esc(val) : val;
    }
    const own = (p[k] ?? "").trim();
    const val = own || fallback;
    if (!val) missing.add(k);
    if (hold && own && TYPED.has(k)) {
      hold.push(val);
      return `\uE000${hold.length - 1}\uE001`;
    }
    return html ? esc(val) : val;
  });
}
// Simple HTML made from the plain text: paragraphs, line breaks, links.
function htmlFromText(text: string): string {
  const paras = text.split(/\n\s*\n/).map((para) => {
    // Links are found in the raw text, then every piece is escaped.
    const raw = para.trim();
    let body = "";
    let last = 0;
    // A link ends before a held value (\uE000n\uE001), so a value typed by
    // whoever caused the event never becomes part of a link's address.
    for (const m of raw.matchAll(/https?:\/\/[^\s<>"'\uE000\uE001]+/g)) {
      const tail = (m[0].match(/[.,;:!?)]+$/) ?? [""])[0];
      const href = m[0].slice(0, m[0].length - tail.length);
      body += esc(raw.slice(last, m.index)) + `<a href="${esc(href)}">${esc(href)}</a>`;
      last = m.index! + href.length;
    }
    body = (body + esc(raw.slice(last))).replace(/\n/g, "<br>");
    return `<p style="margin:0 0 16px">${body}</p>`;
  });
  return `<!DOCTYPE html><html><body style="margin:0;padding:24px;font-size:16px;line-height:1.5">${paras.join("")}</body></html>`;
}
function render(e: Email, p: Person, ev: EventValues = NO_EVENT, places: Places = NO_PLACES): { email: Email; missing: string[] } {
  const missing = new Set<string>();
  const subject = merge(e.subject, p, ev, false, missing, undefined, true).replace(/\s+/g, " ").trim();
  const text = merge(e.text, p, ev, false, missing);
  let html: string;
  if (e.html.trim()) html = merge(e.html, p, ev, true, missing, undefined, false, places);
  else {
    // Event values that are not web addresses go in after the links are
    // found, so they are never made links.
    const held: string[] = [];
    html = htmlFromText(merge(e.text, p, ev, false, new Set(), held)).replace(/\uE000(\d+)\uE001/g, (_m, i: string) => esc(held[Number(i)] ?? "").replace(/\n/g, "<br>"));
  }
  return { email: { subject, html, text }, missing: [...missing] };
}
const emailOf = (t: StoredThing): Email => ({ subject: str(t.data.subject), html: str(t.data.html), text: str(t.data.text) });

// A contact's merge values, or null when the contact is gone.
async function person(ctx: Ctx, id: string): Promise<Person | null> {
  const c = await ctx.env.CRM.getContact(id);
  if (!c) return null;
  // A name with a web address or a host name in it (typed as a name on a
  // public form) is left out, as if the person had none.
  const typed = c.name ? c.name.text.trim() : "";
  const name = linkLike(typed) ? "" : typed;
  const own = (await ctx.env.CRM.getContactFields(id)) ?? {};
  const p: Person = { first_name: name.split(/\s+/)[0] ?? "", name, email: c.email ?? "", phone: c.phone ?? "" };
  for (const f of OWN_FIELDS) p[f] = own[f] === undefined ? "" : String(own[f]);
  return p;
}

// --- items -------------------------------------------------------------------
async function allOf(ctx: Ctx, kind: string): Promise<StoredThing[]> {
  const out: StoredThing[] = [];
  let after: string | undefined = undefined;
  for (;;) {
    const page = await ctx.env.STORE.list(kind, { after, limit: 100 });
    out.push(...page.things);
    if (!page.next || out.length >= 500) break;
    after = page.next;
  }
  return out;
}
async function itemOf(ctx: Ctx, id: string): Promise<StoredThing | null> {
  return (await ctx.env.STORE.get(TRIGGERED, id)) ?? (await ctx.env.STORE.get(LISTED, id));
}
const typeWords: Record<EventValueType, string> = { text: "text", url: "a web address", number: "a number" };
// The values the trigger's event declares, as GATE.triggers() gives them, or
// null when the catalogue does not list the event for this plugin (the ask
// then refuses the trigger itself).
async function declaredValues(ctx: Ctx, event: string): Promise<Record<string, EventValueType> | null | undefined> {
  const row = (await ctx.env.GATE.triggers()).find((r) => r.event === event);
  if (!row) return undefined;
  return row.data ? { ...row.data } : null;
}
// The ask's check (1.5, issue 463): the kernel's one placeholder checker
// (GATE.checkPlaceholders), with the merge fields this plugin fills and, for
// a triggered email, the trigger's event; refused in this plugin's words.
// Each name must be a merge field or a value the event declares, a link's or
// an image's address only a web address value (after a fixed address such
// as https://example.com/ any value, URL-encoded), and nothing else in a tag.
async function checkEmail(ctx: Ctx, t: StoredThing, event?: string) {
  const e = emailOf(t);
  if (!e.subject.trim() || !e.text.trim()) throw new Error("Write a subject and a message first.");
  const triggered = t.kind === TRIGGERED;
  const { problems } = await report(ctx, e, triggered ? event : undefined);
  const bad = [...new Set(problems.filter((p) => p.code === "unknown").map((p) => p.placeholder ?? "{{"))];
  if (bad.length) throw new Error(`${bad.join(", ")} ${bad.length === 1 ? "is not a merge field" : "are not merge fields"}. Use ${FIELDS.map((f) => `{{${f}}}`).join(", ")}${triggered ? ", or {{event.<name>}} for a value the trigger's event carries" : ""}.`);
  const none = [...new Set(problems.filter((p) => p.code === "event.none").map((p) => p.placeholder))];
  if (none.length) throw new Error(`${none.join(", ")}: the event ${event} carries no values, so nothing can fill ${none.length === 1 ? "it" : "them"} in.`);
  // The event's own values, for the words (as GATE.triggers() gives them).
  const declared = problems.some((p) => p.code === "event.undeclared" || p.code === "event.address") && event ? await declaredValues(ctx, event) : null;
  const typeOfName = (ph: string) => declared?.[ph.slice(8, -2)] ?? declared?.["*"];
  for (const p of problems) {
    const ph = p.placeholder ?? "";
    // The ask refuses a trigger the catalogue does not list for this plugin.
    if (p.code === "event.unknown") continue;
    if (p.code === "event.undeclared") {
      const offered = Object.entries(declared ?? {}).filter(([n]) => n !== "*").map(([n, ty]) => `{{event.${n}}} (${typeWords[ty]})`);
      throw new Error(`${ph} is not a value the event ${event} carries.${offered.length ? ` It carries ${offered.join(", ")}.` : ""}`);
    }
    if (p.code === "place" && ph.startsWith("{{event.")) throw new Error(`${ph} is inside an HTML tag other than a quoted href or src, or inside a style or script, where a value could change what the tag does. Put it in the text, or in a quoted href or src.`);
    if (p.code === "event.address") {
      const ty = typeOfName(ph);
      throw new Error(`${ph} is ${ty ? typeWords[ty] : "not a web address"}, so it cannot be a link's or an image's address, or choose its host: only a web address value can. After a fixed address such as https://example.com/ it may follow.`);
    }
    throw new Error(`${p.message.charAt(0).toUpperCase()}${p.message.slice(1)}.`);
  }
}
function stateWords(state: string): string {
  const w: Record<string, string> = { active: "approved", pending: "waiting for approval", changed: "changed since it was approved, so ask again", withdrawn: "withdrawn", rejected: "turned down", expired: "expired", replaced: "replaced by a newer approval" };
  return w[state] ?? state;
}

// --- one delivery ------------------------------------------------------------
type Row = { status: string; why: string; at: string };
// How many queued rows one call reads back from the kernel, at most.
const SETTLE_MAX = 50;
// Issue 412: the queued rows (of one item, or of one item and person), each
// set to how the kernel's send ended once it has. Only a row still on that
// send and still queued changes, so an outcome a later delivery wrote is
// never covered. A send the kernel no longer keeps is recorded as unknown.
async function settle(ctx: Ctx, item?: string, contact?: string): Promise<void> {
  const rows = ctx.sql
    .exec<{ item: string; contact: string; send_id: string }>(
      `SELECT item, contact, send_id FROM deliveries WHERE status = 'queued' AND send_id != ''${item ? " AND item = ?" : ""}${contact ? " AND contact = ?" : ""} ORDER BY at LIMIT ${SETTLE_MAX}`,
      ...[item, contact].filter((x): x is string => typeof x === "string"),
    )
    .toArray();
  for (const r of rows) {
    const s = await ctx.env.GATE.sendStatus(r.send_id as string);
    if (s && (s.status === "queued" || s.status === "sending")) continue;
    const [status, why] = s ? [s.status, s.reason ?? ""] : ["unknown", "opensignoff no longer keeps a record of this email, so it may or may not have gone"];
    ctx.sql.exec("UPDATE deliveries SET status = ?, why = ?, at = ? WHERE item = ? AND contact = ? AND send_id = ? AND status = 'queued'", status, why.slice(0, 300), s?.at ?? new Date().toISOString(), r.item, r.contact, r.send_id);
  }
}
const rowOf = (ctx: Ctx, item: string, contact: string): Row | null =>
  (ctx.sql.exec<Row>("SELECT status, why, at FROM deliveries WHERE item = ? AND contact = ?", item, contact).toArray()[0] as Row | undefined) ?? null;
// sendId: the kernel's id of the send, kept for a later read of how it ended.
// "sending" only marks a delivery that has no outcome yet: two deliveries of
// one event run side by side, and the later "sending" must not cover a "sent"
// the other has written. Every other status replaces the row.
function record(ctx: Ctx, item: string, contact: string, status: string, why = "", sendId = "") {
  if (status === "sending") {
    ctx.sql.exec(
      "INSERT INTO deliveries (item, contact, status, why, send_id, at) VALUES (?, ?, 'sending', '', '', ?) ON CONFLICT (item, contact) DO UPDATE SET status = 'sending', why = '', send_id = '', at = excluded.at WHERE status NOT IN ('sent', 'queued', 'unknown')",
      item, contact, new Date().toISOString(),
    );
    return;
  }
  ctx.sql.exec("INSERT OR REPLACE INTO deliveries (item, contact, status, why, send_id, at) VALUES (?, ?, ?, ?, ?, ?)", item, contact, status, why.slice(0, 300), sendId, new Date().toISOString());
}

// Sends item `t` to contact `to`. Returns what happened, in one word.
// For a trigger the kernel keeps one email per event: a second delivery of
// the same event is refused and changes nothing here. For a list the kernel
// keeps one per person and
// its `unsent` is the truth (a queued email it later skipped or cancelled
// is unsent again), so the plugin's row is only a record there.
async function deliver(ctx: Ctx, t: StoredThing, to: string, triggered: boolean, ev: EventValues = NO_EVENT): Promise<string> {
  const p = await person(ctx, to);
  if (!p) return "gone";
  const e = emailOf(t);
  const { email, missing } = render(e, p, ev, triggered ? await placesOf(ctx, e, ev.event) : NO_PLACES);
  if (!missing.length && email.subject.length > SUBJECT_MAX) {
    record(ctx, t.id, to, "held", `the subject is longer than ${SUBJECT_MAX} characters with this person's values`);
    return "held";
  }
  if (missing.length) {
    const own = missing.filter((f) => !f.startsWith(EVENT_PREFIX));
    const fromEvent = missing.filter((f) => f.startsWith(EVENT_PREFIX));
    const why = [
      ...(own.length ? [`needs ${own.map((f) => `{{${f}}}`).join(", ")}, which this person does not have`] : []),
      ...(fromEvent.length ? [`needs ${fromEvent.map((f) => `{{${f}}}`).join(", ")}, which the event did not carry${fromEvent.length === 1 ? "" : " (or not as a web address)"}`] : []),
    ].join("; ");
    record(ctx, t.id, to, "held", why);
    return "held";
  }
  await settle(ctx, t.id, to);
  const before = rowOf(ctx, t.id, to);
  record(ctx, t.id, to, "sending");
  try {
    const r = await ctx.env.GATE.send({ under: t.id, to, purpose: "transactional", ...email });
    record(ctx, t.id, to, r.status, r.reason ?? "", r.sendId);
    return r.status;
  } catch (err) {
    const msg = errText(err);
    // A trigger event this item's filter does not take (another tag, another
    // page), or the same event delivered again, is not an attempt: put back
    // what was there.
    if (triggered && /does not match the item's trigger|already sent for this/.test(msg)) {
      // Only while the row is still this delivery's "sending": a delivery
      // running beside it may have written its outcome since.
      if (before) ctx.sql.exec("UPDATE deliveries SET status = ?, why = ?, at = ? WHERE item = ? AND contact = ? AND status = 'sending'", before.status, before.why, before.at, t.id, to);
      else ctx.sql.exec("DELETE FROM deliveries WHERE item = ? AND contact = ? AND status = 'sending'", t.id, to);
      return "not-matched";
    }
    // A list: the kernel says this person has it already (its once-per-person key).
    if (!triggered && /already sent to this contact/.test(msg)) {
      record(ctx, t.id, to, HAS.has(before?.status ?? "") ? before!.status : "sent", before?.why ?? "");
      return "already";
    }
    record(ctx, t.id, to, "refused", msg);
    return "refused";
  }
}

// Whether an event's payload matches a frozen trigger's filter, as the
// kernel checks it at the send (which stays the authority): "*", a form's
// pages, or for each filter field one of its values (a list field: any).
function matches(on: FrozenTrigger, payload: Record<string, unknown>): boolean {
  const f = on.filter as unknown;
  if (f === "*") return true;
  if (Array.isArray(f)) return f.some((x) => x && typeof x === "object" && (x as { path?: unknown }).path === payload.path);
  if (!f || typeof f !== "object") return false;
  return Object.entries(f as Record<string, unknown>).every(([k, want]) => {
    const wanted = Array.isArray(want) ? want : [want];
    const got = Array.isArray(payload[k]) ? (payload[k] as unknown[]) : [payload[k]];
    return got.some((g) => wanted.includes(g));
  });
}

// Every approved triggered email whose frozen trigger is this event, to its person.
// The values an event carries, as text, with their declared types.
async function eventValues(ctx: Ctx, event: PluginEvent, p: Record<string, unknown>): Promise<EventValues> {
  const data = plain(p.data);
  if (!data || typeof data !== "object" || Array.isArray(data)) return { ...NO_EVENT, event: event.type };
  const values: Record<string, string> = {};
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    const x = plain(v);
    if (typeof x === "string") values[k] = x;
    else if (typeof x === "number" && Number.isFinite(x)) values[k] = String(x);
  }
  let types: Record<string, EventValueType> | null = null;
  try {
    types = (await declaredValues(ctx, event.type)) ?? null;
  } catch {
    // Unknown types: no value is taken as a web address but by its shape.
  }
  return { values, types, event: event.type };
}

async function onTrigger(event: PluginEvent, ctx: Ctx) {
  const p = plain(event.payload) as Record<string, unknown> | null;
  const to = p && typeof p.contactId === "string" ? p.contactId : "";
  if (!p || !to) return;
  let ev: EventValues | null = null;
  for (const t of await allOf(ctx, TRIGGERED)) {
    const trig = plain(t.data.trigger) as { event?: unknown } | null;
    if (!trig || typeof trig !== "object" || trig.event !== event.type) continue;
    const s = await ctx.env.GATE.status(t.id);
    if (s?.state !== "active" || s.on?.event !== event.type || !matches(s.on, p)) continue;
    ev ??= await eventValues(ctx, event, p);
    await deliver(ctx, t, to, true, ev);
  }
}

// --- the samples View ----------------------------------------------------------
const NOTE =
  "Transactional email: each person gets their own message about their own matter (a booking, a link, an account): a triggered email once each time its trigger fires for them, an email to a list once. It is sent without checking marketing consent, so it must not carry promotions. An address that hard-bounced is still never emailed, and the per-person daily limit still applies.";
// Shown for the values an event carries: the card cannot know them ahead.
const exampleValue = (name: string, ty: EventValueType | undefined) => (ty === "url" ? `https://example.com/${encodeURIComponent(name)}` : ty === "number" ? "42" : `(${name} from the event)`);
const EXAMPLE: Person = { first_name: "Ann", name: "Ann Lee", email: "ann@example.com", phone: "", link: "https://example.com/your-booking", code: "A1B2C3", details: "Tuesday at 10:00" };

// Who an email to a list goes to, in words.
function whoWords(audience: unknown): string {
  const aud = plain(audience);
  if (Array.isArray(aud)) return aud.length === 1 ? "one contact" : `${aud.length} contacts`;
  if (!aud || typeof aud !== "object") return "nobody yet";
  const { tags, ...rest } = aud as Record<string, unknown>;
  const named = Array.isArray(tags) ? tags.filter((x): x is string => typeof x === "string") : [];
  const more = Object.keys(rest).some((k) => k !== "hasEmail" && k !== "limit");
  if (!named.length) return "the contacts a search finds";
  return `everyone tagged ${named.join(" and ")}${more ? ", narrowed by a search" : ""}`;
}

async function samplePeople(ctx: Ctx, t: StoredThing): Promise<string[]> {
  const ids = new Set<string>();
  // Real people first: the ones it went to.
  for (const r of ctx.sql.exec<{ contact: string }>("SELECT contact FROM deliveries WHERE item = ? ORDER BY at DESC LIMIT 3", t.id).toArray()) ids.add(r.contact as string);
  if (ids.size < 3 && t.kind === LISTED) {
    const s = await ctx.env.GATE.status(t.id);
    const aud = plain(t.data.audience);
    const listed = s ? [...s.unsent] : Array.isArray(aud) ? aud.filter((x): x is string => typeof x === "string") : [];
    for (const id of listed.slice(0, 3)) ids.add(id);
    if (!s && aud && typeof aud === "object" && !Array.isArray(aud)) {
      try {
        for (const id of (await ctx.env.CRM.searchContacts({ ...(aud as ContactSearch), limit: 3 })).ids) ids.add(id);
      } catch {
        // A search the kernel refuses shows the example person; the ask says why.
      }
    }
  }
  if (ids.size < 3 && t.kind === TRIGGERED) {
    const trig = plain(t.data.trigger) as { event?: unknown; filter?: unknown } | null;
    const f = trig?.filter;
    const tag = trig?.event === "crm.contact.tagged" ? (typeof f === "string" && f !== "*" ? f : Array.isArray(f) && typeof f[0] === "string" ? f[0] : "") : "";
    // People who have the tag already, then people with a personal link set.
    const searches: ContactSearch[] = [...(tag ? [{ tags: [tag], hasEmail: true, limit: 3 }] : []), { fields: [{ field: "transactional-email.link" }], hasEmail: true, limit: 3 }];
    for (const search of searches) {
      if (ids.size >= 3) break;
      try {
        for (const id of (await ctx.env.CRM.searchContacts(search)).ids) ids.add(id);
      } catch {
        // No sample people from this search: the example person may show.
      }
    }
  }
  return [...ids].slice(0, 3);
}

function view(body: string, box = "kit-page") {
  return { html: `<div class="${box}">${body}</div>` };
}

// The notes, each person's text and the email as the first of them sees it. On
// an approval, the card around it says the state and the sender.
async function drawSamples(input: { id?: string }, ctx: Ctx, approval = false): Promise<{ html: string }> {
  if (!input.id) return view(`<h2 class="kit-title">Transactional email</h2><p class="kit-note">${esc(NOTE)}</p><p class="kit-quiet">Open a triggered email or an email to a list to see it as its people get it.</p>`);
  const t = await itemOf(ctx, input.id);
  if (!t) return view(`<h2 class="kit-title">Not found</h2><p class="kit-quiet">No transactional email has that id.</p>`);
  const e = emailOf(t);
  const ids = await samplePeople(ctx, t);
  const people: { label: string; p: Person }[] = [];
  for (const id of ids) {
    const p = await person(ctx, id);
    if (p) people.push({ label: p.name || p.email || "(no name)", p });
  }
  if (people.length === 0) people.push({ label: `${EXAMPLE.name} (an example person)`, p: EXAMPLE });
  const s = await ctx.env.GATE.status(t.id);
  const state = s ? stateWords(s.state) : "not asked for approval yet";
  // The event values it uses, with example values: each person's come
  // with the event that sends them their email.
  const trigEvent = t.kind === TRIGGERED ? (plain(t.data.trigger) as { event?: unknown } | null)?.event : undefined;
  let checked: PlaceholderReport | null = null;
  try {
    checked = await report(ctx, e, typeof trigEvent === "string" ? trigEvent : undefined);
  } catch {
    // The card shows the email without the check.
  }
  const places: Places = new Map((checked?.places ?? []).map((p) => [p.at, p.where]));
  const used = t.kind === TRIGGERED ? eventNames(e, places) : [];
  let ev: EventValues = NO_EVENT;
  let usesLine = "";
  if (used.length) {
    const event = typeof trigEvent === "string" ? trigEvent : "";
    let types: Record<string, EventValueType> | null = null;
    try {
      types = event ? ((await declaredValues(ctx, event)) ?? null) : null;
    } catch {
      // The card shows the names without their types.
    }
    ev = { values: Object.fromEntries(used.map((u) => [u.name, exampleValue(u.name, types?.[u.name] ?? types?.["*"] ?? (u.address ? "url" : undefined))])), types };
    const words = used.map((u) => {
      const ty = types?.[u.name] ?? types?.["*"];
      return `{{event.${u.name}}}${ty ? ` (${typeWords[ty]})` : ""}`;
    });
    usesLine = `<p class="kit-note" id="event-values">Uses values from the event that sends it: ${esc(words.join(", "))}. They come with each event, from whoever caused it (your website through a hook, or a visitor who sent a form), not from the contact; the examples below stand in for them. An event that does not carry one holds the email for that person.</p>`;
  }
  const blocks = people.map(({ label, p }) => {
    const r = render(e, p, ev, places);
    return `<h3 class="kit-title small">To ${esc(label)}${p.email ? ` &lt;${esc(p.email)}&gt;` : ""}</h3><p class="kit-quiet">Subject: ${esc(r.email.subject)}</p>${
      r.missing.length ? `<p class="kit-note bad">Held for this person: it ${esc(`needs ${r.missing.map((f) => `{{${f}}}`).join(", ")}`)}, which they do not have.</p>` : ""
    }<pre class="kit-text">${esc(r.email.text)}</pre>`;
  });
  const first = render(e, people[0].p, ev, places).email;
  const bad = [...new Set((checked?.problems ?? []).filter((p) => p.code === "unknown").map((p) => p.placeholder ?? "{{"))];
  const tone = s?.state === "active" ? "good" : s?.state === "pending" ? "wait" : "";
  const head = `${approval ? "" : `<p><span class="kit-status ${tone}">${esc(state[0].toUpperCase() + state.slice(1))}</span> <span class="kit-quiet">From ${esc(str(t.data.sender) || "the default sender")}</span></p>`}${t.kind === LISTED ? `<p>Goes to ${esc(whoWords(t.data.audience))}.</p>` : ""}<p class="kit-note">${esc(NOTE)}</p>${usesLine}${
    bad.length ? `<p class="kit-note bad">${esc(bad.join(", "))} ${bad.length === 1 ? "is not a merge field" : "are not merge fields"}.</p>` : ""
  }`;
  // The chrome goes just inside the email's own body, as the campaigns plugin does.
  const bar = view(head + blocks.join("") + `<h3 class="kit-title small">The email as ${esc(people[0].label)} sees it</h3>`, "kit-above").html;
  const open = first.html.match(/<body[^>]*>/i);
  const out = open && open.index !== undefined ? first.html.slice(0, open.index + open[0].length) + bar + first.html.slice(open.index + open[0].length) : bar + first.html;
  return { html: out.length > 200000 ? view(head + blocks.join("")).html : out };
}

// An approval's preview gets no design kit (another plugin's rules could hide
// part of what is signed off), so what stands above the email there brings its
// own few styles. The email is on white, as mail apps show it.
const OWN_STYLE = `<style>html{color-scheme:light;background:Canvas}.kit-page,.kit-above{box-sizing:border-box;display:flex;flex-direction:column;gap:var(--os-space-sm);padding:var(--os-space-md);background:var(--os-surface);color:var(--os-text);font-family:var(--os-font);font-size:var(--os-size-base);line-height:1.55;text-align:left}.kit-above{border-bottom:1px solid var(--os-border)}.kit-above p,.kit-page p{margin:0}.kit-title{margin:0;color:var(--os-text);font-family:var(--os-font);font-size:var(--os-size-base);line-height:1.25}.kit-quiet{color:var(--os-muted);font-size:var(--os-size-sm)}.kit-note{padding:var(--os-space-sm) var(--os-space-md);border-radius:var(--os-radius);background:var(--os-fill);font-size:var(--os-size-sm)}.kit-note.bad{background:var(--os-danger-soft)}.kit-text{margin:0;padding:var(--os-space-md);border-radius:var(--os-radius);background:var(--os-fill);color:var(--os-text);font-family:var(--os-font-mono);font-size:var(--os-size-sm);white-space:pre-wrap;overflow-wrap:anywhere}</style>`;

export default {
  actions: {
    async setDetails(input: { contactId: string; link?: string; code?: string; details?: string }, ctx: Ctx) {
      const values: Record<string, string> = {};
      for (const f of OWN_FIELDS) {
        const v = (input as Record<string, string | undefined>)[f]?.trim();
        if (v) values[f] = v;
      }
      if (Object.keys(values).length === 0) throw new Error("Give a personal link, a code or details.");
      if (values.link && !/^https?:\/\/[^\s<>"]+$/i.test(values.link)) throw new Error("The personal link must be a web address starting with https:// (or http://), with no spaces.");
      const c = await ctx.env.CRM.getContact(input.contactId);
      if (!c) throw new Error("No contact has that id.");
      await ctx.env.CRM.setContactFields(input.contactId, values);
      const words: Record<string, string> = { link: "personal link", code: "personal code", details: "details" };
      return { message: `Saved ${c.name ? c.name.text.trim() + "'s" : "this contact's"} ${Object.keys(values).map((k) => words[k]).join(", ")}.` };
    },
    async askMessage(input: { id: string }, ctx: Ctx) {
      const t = await ctx.env.STORE.get(TRIGGERED, input.id);
      if (!t) throw new Error("No triggered email has that id.");
      const trig = plain(t.data.trigger) as { event?: unknown } | null;
      const event = trig && typeof trig === "object" && typeof trig.event === "string" ? trig.event : undefined;
      if (!event) throw new Error('Say when it goes first, for example {"event": "crm.contact.tagged", "filter": "booked"}.');
      await checkEmail(ctx, t, event);
      const ticket = await ctx.env.GATE.ask({ item: t.id });
      return { message: "Asked for approval. Once an Owner or a Marketer approves it, each person it fires for gets it, once each time it fires.", approvalId: ticket.approvalId };
    },
    async askList(input: { id: string }, ctx: Ctx) {
      const t = await ctx.env.STORE.get(LISTED, input.id);
      if (!t) throw new Error("No email to a list has that id.");
      await checkEmail(ctx, t);
      const aud = plain(t.data.audience);
      if (!aud || (Array.isArray(aud) && aud.length === 0)) throw new Error('Say who gets it first: a list of contact ids, or a search such as {"tags": ["booked"]}.');
      const ticket = await ctx.env.GATE.ask({ item: t.id });
      return { message: "Asked for approval. Nothing is sent until an Owner or a Marketer approves it; then press Send now.", approvalId: ticket.approvalId };
    },
    async sendList(input: { id: string }, ctx: Ctx): Promise<JsonObject> {
      const t = await ctx.env.STORE.get(LISTED, input.id);
      if (!t) throw new Error("No email to a list has that id.");
      const s = await ctx.env.GATE.status(t.id);
      if (!s || s.state !== "active") throw new Error(s ? `This email is ${stateWords(s.state)}, so it cannot send.` : "This email is not approved yet: Ask for approval first.");
      if (s.unsent.length === 0) return { message: `Everyone it was approved for has it (${s.sent} sent).`, sent: 0, left: 0 };
      // People not tried yet go first, so a few held ones do not block the rest.
      const tried = new Set(ctx.sql.exec<{ contact: string }>("SELECT contact FROM deliveries WHERE item = ?", t.id).toArray().map((r) => r.contact as string));
      const order = [...s.unsent.filter((id) => !tried.has(id)), ...s.unsent.filter((id) => tried.has(id))];
      const counts: Record<string, number> = {};
      for (const to of order.slice(0, BATCH)) {
        const r = await deliver(ctx, t, to, false);
        counts[r] = (counts[r] ?? 0) + 1;
      }
      const left = Math.max(0, order.length - BATCH);
      const parts = [`${counts.sent ?? 0} sent`];
      if (counts.queued) parts.push(`${counts.queued} waiting for tomorrow's daily limit`);
      if (counts.held) parts.push(`${counts.held} held for a missing detail`);
      const other = (counts.skipped ?? 0) + (counts.failed ?? 0) + (counts.refused ?? 0) + (counts.cancelled ?? 0) + (counts.unknown ?? 0);
      if (other) parts.push(`${other} not sent (see People)`);
      return { message: parts.join(", ") + "." + (left ? ` ${plural(left, "person is", "people are")} left: press Send now again.` : ""), sent: counts.sent ?? 0, left };
    },
    async messagePeople(input: { id: string }, ctx: Ctx): Promise<JsonObject> {
      const words: Record<string, string> = { sent: "Sent", queued: "Waiting", sending: "Sending", unknown: "Unknown", held: "Held", skipped: "Skipped", failed: "Failed", cancelled: "Cancelled", refused: "Refused" };
      await settle(ctx, input.id);
      const rows: JsonObject[] = [];
      for (const r of ctx.sql.exec<{ contact: string; status: string; why: string; at: string }>("SELECT contact, status, why, at FROM deliveries WHERE item = ? ORDER BY at DESC LIMIT 200", input.id).toArray()) {
        const c = await ctx.env.CRM.getContact(r.contact as string);
        rows.push({ contactId: r.contact as string, name: c?.name ? c.name.text : "(deleted contact)", email: c?.email ?? "", result: words[r.status as string] ?? (r.status as string), why: r.why as string, at: r.at as string });
      }
      return { rows };
    },
    async stats(_input: Record<string, never>, ctx: Ctx) {
      await settle(ctx);
      const n = (q: string) => (ctx.sql.exec<{ n: number }>(q).one().n as number) ?? 0;
      return { sent: n("SELECT COUNT(*) AS n FROM deliveries WHERE status = 'sent'"), held: n("SELECT COUNT(*) AS n FROM deliveries WHERE status IN ('held', 'skipped', 'failed', 'refused', 'cancelled')") };
    },
    // Each item's own screen.
    async samples(input: { id?: string }, ctx: Ctx) {
      return drawSamples(input, ctx);
    },
    // The approval's preview: the same, with its own styles.
    async approvalSamples(input: { id?: string }, ctx: Ctx) {
      const r = await drawSamples(input, ctx, true);
      return { html: OWN_STYLE + r.html };
    },
  },
  events: {
    "crm.contact.tagged": onTrigger,
    "crm.contact.created": onTrigger,
    "crm.contact.field_changed": onTrigger,
    "form.sent": onTrigger,
    "site-hooks.received": onTrigger,
    async "crm.contact.deleted"(event, ctx: Ctx) {
      const p = plain(event.payload) as { contactId?: unknown } | null;
      if (p && typeof p.contactId === "string") ctx.sql.exec("DELETE FROM deliveries WHERE contact = ?", p.contactId);
    },
  },
} satisfies Plugin<Scopes>;
