// The business graph in D1: contacts and one chronological timeline. The CRM stub (stubs.ts) and the kernel API call
// these functions; plugins reach them only through the stub, with the methods
// their scopes grant.
//
// Every input is checked here, whatever the caller. Text a person or plugin
// wrote comes back wrapped as UntrustedText (contract section 8).
import type { Contact, ContactInput, ContactQuery, HistoryEntry, HistoryInput, UntrustedSource } from "../../contract/v0/types.ts";
import { database } from "./schema.ts";
import type { KernelEnv } from "./env.ts";
import { recordContactEvent } from "./contact-events.ts";
import { emitCoreEvent, type Cause } from "./events.ts";
import { normalizeEmail } from "./identity.ts";
import { normalizePhone, phoneForms } from "./phone.ts";

export class CrmInputError extends Error {}
const bad = (message: string): never => {
  throw new CrmInputError(message);
};

const MAX_FUTURE_MS = 24 * 3600_000;

const LIMITS = { name: 200, notes: 5000, tag: 40, tags: 20, summary: 1000, title: 200, data: 16_384 };

// Phone numbers are stored in one form (phone.ts, issue #183), so
// "+1 (555) 000-1111" and "+15550001111" are the same contact. Re-exported:
// the pure rule lives in phone.ts.
export { normalizePhone };
const PHONE_BAD = "phone must be 7 to 15 digits, optionally starting with + or 00";

// A contact whose stored phone is the number in any form it may be stored in
// (phone.ts phoneForms); the full form wins when two rows hold one number.
async function contactByPhone(db: D1Database, phone: unknown): Promise<ContactRow | null> {
  const forms = phoneForms(phone);
  if (forms.length === 0) return null;
  return db.prepare(`SELECT * FROM contacts WHERE phone IN (${forms.map(() => "?").join(", ")}) ORDER BY (phone = ?) DESC, created_at LIMIT 1`).bind(...forms, forms[0]).first<ContactRow>();
}

function optText(v: unknown, field: string, max: number): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string") return bad(`${field} must be a string`);
  if (v.length > max) return bad(`${field} must be at most ${max} characters`);
  return v;
}

function checkTags(v: unknown, field = "tags"): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > LIMITS.tags) return bad(`${field} must be an array of at most ${LIMITS.tags} strings`);
  for (const t of v) if (typeof t !== "string" || t === "" || t.length > LIMITS.tag) bad(`each tag must be 1 to ${LIMITS.tag} characters`);
  return [...new Set(v as string[])];
}

function checkTimestamp(v: unknown, field: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(v) || Number.isNaN(Date.parse(v))) return bad(`${field} must be an ISO 8601 UTC timestamp`);
  return new Date(v).toISOString();
}

function checkLimit(v: unknown, dflt = 50): number {
  if (v === undefined) return dflt;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 100) return bad("limit must be an integer from 1 to 100");
  return v;
}

// contact_tags mirrors contacts.tags (issue #168): the statements that make
// one contact's rows match `tags`, for the same batch as the contact write.
function tagStatements(db: D1Database, contactId: string, tags: readonly string[]): D1PreparedStatement[] {
  return [db.prepare("DELETE FROM contact_tags WHERE contact_id = ?").bind(contactId), ...tags.map((t) => db.prepare("INSERT OR IGNORE INTO contact_tags (contact_id, tag) VALUES (?, ?)").bind(contactId, t))];
}

export const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// Issue #308: the core's contact events for one write, whoever made it (the
// app, MCP, a plugin's stub, a form post and its keep rules, a merge): the
// tags it added and removed, and the fields of an existing contact it
// changed (name, email, phone, notes, or "<plugin>.<field>"), by name, never
// a value. Every contact write in the kernel calls this after it is saved,
// with the write's own event, crm.contact.created or crm.contact.updated,
// which is raised first. The others follow it: they count with it as one
// write against the plugin's budget, and are cut when it is (events.ts).
// Like every core event, a failure is logged and never fails the write.
// `by`: the plugin that wrote, or "core".
// Issue #307: each is also recorded against the contact (contact_events,
// docs/kernel.md section 30) for flow conditions and exits, with its event's
// id when it was raised; a record that fails is logged and never fails the
// write either. crm.contact.updated is not recorded (the others say what
// changed).
export type ContactChange = { tagsAdded?: readonly string[]; tagsRemoved?: readonly string[]; fields?: readonly string[] };
export type ContactWriteEvent = { type: "crm.contact.created" | "crm.contact.updated"; payload: Record<string, unknown> };
export async function contactEvents(env: KernelEnv, write: ContactWriteEvent, contactId: string, by: string, change: ContactChange, causedBy: string | null, cause: Cause | null, lineage?: readonly string[]): Promise<void> {
  const follows = await emitCoreEvent(env, write.type, write.payload, causedBy, cause, undefined, lineage);
  const record = (type: string, eventId?: string) => recordContactEvent(env, { contactId, type, eventId });
  if (write.type === "crm.contact.created") await record(write.type, follows?.eventId);
  const tagged = change.tagsAdded?.length && follows ? await emitCoreEvent(env, "crm.contact.tagged", { contactId, tags: [...change.tagsAdded], by }, causedBy, cause, follows, lineage) : null;
  if (change.tagsAdded?.length) await record("crm.contact.tagged", tagged?.eventId);
  const untagged = change.tagsRemoved?.length && follows ? await emitCoreEvent(env, "crm.contact.untagged", { contactId, tags: [...change.tagsRemoved], by }, causedBy, cause, follows, lineage) : null;
  if (change.tagsRemoved?.length) await record("crm.contact.untagged", untagged?.eventId);
  const changed = change.fields?.length && follows ? await emitCoreEvent(env, "crm.contact.field_changed", { contactId, fields: [...change.fields], by }, causedBy, cause, follows, lineage) : null;
  if (change.fields?.length) await record("crm.contact.field_changed", changed?.eventId);
}
const minus = (a: readonly string[], b: readonly string[]) => a.filter((x) => !b.includes(x));

const wrap = (text: string | null, source: UntrustedSource) => (text === null ? null : { kind: "untrusted_text" as const, text, source });

type ContactRow = { id: string; name: string | null; email: string | null; phone: string | null; notes: string | null; tags: string; created_at: string; updated_at: string };
const toContact = (r: ContactRow): Contact => ({
  id: r.id,
  name: wrap(r.name, "plugin"),
  email: r.email,
  phone: r.phone,
  notes: wrap(r.notes, "plugin"),
  tags: JSON.parse(r.tags) as string[],
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export async function getContact(env: KernelEnv, id: unknown): Promise<Contact | null> {
  if (typeof id !== "string") return bad("id must be a string");
  const db = await database(env);
  const row = await db.prepare("SELECT * FROM contacts WHERE id = ?").bind(id).first<ContactRow>();
  return row ? toContact(row) : null;
}

// Several contacts by id, in the order given (unknown ids are left out).
export async function getContacts(env: KernelEnv, ids: readonly string[]): Promise<Contact[]> {
  if (ids.length === 0) return [];
  const db = await database(env);
  const rows = (await db.prepare("SELECT * FROM contacts WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)).all<ContactRow>()).results;
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.flatMap((id) => (byId.has(id) ? [toContact(byId.get(id)!)] : []));
}

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

// `extra`: conditions on `c` the app's list adds (issue #295,
// contact-search.ts contactListConditions); a plugin's call never has them.
export async function findContacts(env: KernelEnv, query: ContactQuery | undefined, extra: readonly { sql: string; binds: unknown[] }[] = []): Promise<Contact[]> {
  const q = (query ?? {}) as Record<string, unknown>;
  if (!isPlainObject(q)) return bad("query must be an object");
  const where: string[] = extra.map((e) => e.sql);
  const args: unknown[] = extra.flatMap((e) => e.binds);
  if (q.email !== undefined) {
    const e = normalizeEmail(q.email);
    if (!e) return [];
    where.push("email = ?"), args.push(e);
  }
  if (q.phone !== undefined) {
    const forms = phoneForms(q.phone);
    if (forms.length === 0) return [];
    where.push(`phone IN (${forms.map(() => "?").join(", ")})`), args.push(...forms);
  }
  if (q.text !== undefined) {
    const t = optText(q.text, "text", 200)!;
    where.push("(name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\')"), args.push(`%${likeEscape(t)}%`, `%${likeEscape(t)}%`);
  }
  const limit = checkLimit(q.limit);
  const db = await database(env);
  const sql = `SELECT c.* FROM contacts c ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY c.updated_at DESC, c.id LIMIT ${limit}`;
  return (await db.prepare(sql).bind(...args).all<ContactRow>()).results.map(toContact);
}

// Matches an existing contact by email first, then phone, or names it by
// `id` (contract ContactInput). Given fields replace stored ones; tags are
// added. A changed email address keeps no consent: what was recorded for
// the old address does not count for the new one (consent.ts, issue #323).
// `cause` is set when the call runs inside an event handler (or a workflow
// started from one); the core event it raises carries it (events.ts).
// `lineage` (issue #322): for a write the kernel makes for a flow's tag step,
// the run's lineage, carried by the events with no Cause, so they stay in
// the write budget and reach the plugin's own handlers.
export async function upsertContact(env: KernelEnv, source: string, input: ContactInput, cause: Cause | null = null, lineage?: readonly string[]): Promise<{ contact: Contact; created: boolean }> {
  const { contact, created } = await onceMore(() => upsertContactOnce(env, source, input, cause, { lineage }));
  return { contact, created };
}

// The same write, also saying what it did. For the kernel's own callers: a
// save by a workspace user is noted on the timeline with what it changed
// (contact-save.ts, issues #214 and #218). The contract's upsertContact
// result stays `{ contact, created }`.
// - `changed`: whether anything was written (an upsert that changes nothing
//   writes nothing);
// - `fields`: the fields whose stored value is different after the write, in
//   alphabetical order. For a new contact, the fields it was given a value
//   for. Not the fields that were sent: a field sent with the value that was
//   already stored is not one of them;
// - `before`: the contact as it was when the write read it, null for a new
//   one;
// - `matched`: which of the given addresses found the contact, the email
//   first. Empty for a new contact and for one named by its id.
// `source` "core" is the kernel writing for a workspace user (contact-save.ts):
// no plugin caused its event, so it is not counted against a plugin's write
// budget (events.ts), as in appendHistory below.
//
// `guard`, when given, is asked whenever the write would change the stored
// email of an existing contact, and answers whether that address must stay
// exactly as it is (contact-save.ts: the contact asked to stop, and a stop
// is kept with the contact). When it must, the whole write is refused
// (AddressKept) and nothing is written. A contact with no email can be given
// one, and a write without a guard (a plugin's, through the stub; an
// Owner's, on the contact's page in the app) changes the address. Either way, consent recorded for the old address does not
// count for the new one, which starts as "not yet agreed", and a stop still
// counts (consent.ts, issue #323).
export type ContactField = "email" | "name" | "notes" | "phone" | "tags";
export type ContactWrite = { contact: Contact; created: boolean; changed: boolean; fields: ContactField[]; before: Contact | null; matched: ("email" | "phone")[] };
export type AddressChange = { contactId: string; channel: "email" };
export type AddressGuard = (change: AddressChange) => Promise<boolean>;
export class AddressKept extends Error {
  readonly channel = "email";
  constructor() {
    super("the contact's stored email is kept");
  }
}
export async function saveContact(env: KernelEnv, source: string, input: ContactInput, cause: Cause | null = null, guard?: AddressGuard): Promise<ContactWrite> {
  // Two writers creating the same new contact at once: the loser's INSERT
  // hits the UNIQUE index. Run once more; it now finds the row and updates it.
  return onceMore(() => upsertContactOnce(env, source, input, cause, { guard }));
}

// The same write when it may only add (issue #218, "Add a contact" in the
// app). A given email or phone that finds a contact changes nothing: the
// answer is that contact as it is, with `created` and `changed` false and
// `matched` saying what found it. Kernel-only, like updateContact. The check
// is part of the write, so of two people adding the same new contact at
// once, one adds it and the other is told that it is already there.
export async function addContact(env: KernelEnv, source: string, input: ContactInput, cause: Cause | null = null): Promise<ContactWrite> {
  return onceMore(() => upsertContactOnce(env, source, input, cause, { addOnly: true }));
}

// A write that lost a race for a new address hits the UNIQUE index: run it
// once more, and it now finds the row the other writer made. A write whose
// contact changed between its read and its write (issue #427: another
// writer got in first) is refused by its guard (guardedBatch below) and
// runs again on the row as it is now, a few times at most, so neither write
// is lost.
const STALE_TRIES = 5;
export async function onceMore<T>(write: () => Promise<T>): Promise<T> {
  let unique = false;
  for (let attempt = 1; ; attempt++) {
    try {
      return await write();
    } catch (err) {
      if (err instanceof CrmInputError) throw err;
      if (err instanceof ContactStale) {
        if (attempt < STALE_TRIES) continue;
        throw new Error("the contact kept changing while it was being written; try again");
      }
      if (unique || !/UNIQUE/i.test(String(err))) throw err;
      unique = true;
    }
  }
}

// Issue #427 (lost updates): a batch that changes contacts read before it
// starts with one guard per contact, which fails the batch (and so nothing
// in it is written) unless the contact is still exactly as it was read.
// When the batch fails, the contacts are read again (issue #433, as
// backups.ts does with holdsRun): one that changed, or is gone, makes it
// ContactStale, and onceMore runs the write again on the row as it is now;
// otherwise the batch's own error is thrown as it is. What the error says is
// never looked at. The guards come first, so the batch's results keep their
// places after them.
type GuardRow = { id: string; name: string | null; email: string | null; phone: string | null; notes: string | null; tags: string };
export class ContactStale extends Error {
  constructor() {
    super("the contact changed while it was being written");
  }
}
function unchanged(db: D1Database, row: GuardRow): D1PreparedStatement {
  return db.prepare("SELECT CASE WHEN EXISTS (SELECT 1 FROM contacts WHERE id = ? AND name IS ? AND email IS ? AND phone IS ? AND notes IS ? AND tags = ?) THEN 1 ELSE json('contact changed') END AS ok").bind(row.id, row.name, row.email, row.phone, row.notes, row.tags);
}
async function stillAsRead(db: D1Database, row: GuardRow): Promise<boolean> {
  const now = await db.prepare("SELECT id, name, email, phone, notes, tags FROM contacts WHERE id = ?").bind(row.id).first<GuardRow>();
  return !!now && now.name === row.name && now.email === row.email && now.phone === row.phone && now.notes === row.notes && now.tags === row.tags;
}
export async function guardedBatch(db: D1Database, rows: readonly GuardRow[], statements: D1PreparedStatement[]): Promise<D1Result[]> {
  try {
    return await db.batch([...rows.map((r) => unchanged(db, r)), ...statements]);
  } catch (err) {
    // A read that fails too says nothing about the contact: the batch's own
    // error is the one passed on.
    let stale = false;
    try {
      for (const r of rows) if (!(await stillAsRead(db, r))) stale = true;
    } catch {
      throw err;
    }
    if (stale) throw new ContactStale();
    throw err;
  }
}

// The same write for one contact named by its id (issue #218, the contact's
// page in the app, MCP save_contact, a contact editor): the same checks,
// the same guard and the same event, but the contact is never matched by an
// address. An email or a phone that another contact has is refused, never
// merged, and a field left out keeps what is stored. A plugin's
// CRM.upsertContact with `id` (issue #316) takes the same path without the
// guard. A new email address starts with no consent (consent.ts, issue
// #323). Throws ContactUnknown for an id no contact has.
export class ContactUnknown extends CrmInputError {
  constructor() {
    super("no such contact");
  }
}
export async function updateContact(env: KernelEnv, source: string, id: string, input: ContactInput, cause: Cause | null = null, guard?: AddressGuard): Promise<ContactWrite> {
  // Another writer took the address between the check and the write: once
  // more, and the check now refuses it in words.
  return onceMore(() => upsertContactOnce(env, source, input, cause, { guard, id }));
}

const CONTACT_FIELDS: readonly ContactField[] = ["email", "name", "notes", "phone", "tags"];

// `how.id` names the one contact to change (updateContact); without it the
// contact is matched by email, then by phone. `how.addOnly` leaves a contact
// that was matched as it is (addContact).
async function upsertContactOnce(env: KernelEnv, source: string, input: ContactInput, cause: Cause | null, how: { guard?: AddressGuard; id?: string; addOnly?: boolean; lineage?: readonly string[] } = {}): Promise<ContactWrite> {
  const { guard } = how;
  if (!isPlainObject(input)) return bad("input must be an object");
  for (const k of Object.keys(input)) if (!["id", "email", "phone", "name", "notes", "tags", "removeTags"].includes(k)) bad(`unknown field ${k}`);
  const id = how.id ?? (input.id === undefined ? undefined : typeof input.id === "string" && input.id.trim() !== "" && input.id.length <= 100 ? input.id.trim() : bad("id must be a contact id"));
  const allowNull = source !== "core";
  const clearName = allowNull && input.name === null;
  const clearNotes = allowNull && input.notes === null;
  const clearPhone = allowNull && input.phone === null;
  const email = input.email === undefined ? undefined : (normalizeEmail(input.email) ?? bad("email is not a valid address"));
  const phone = input.phone === undefined || clearPhone ? undefined : (normalizePhone(input.phone) ?? bad(PHONE_BAD));
  // A contact named by its id already has one of the two.
  if (id === undefined && email === undefined && phone === undefined) bad("a contact needs an email or a phone");
  const name = clearName ? undefined : optText(input.name, "name", LIMITS.name);
  const notes = clearNotes ? undefined : optText(input.notes, "notes", LIMITS.notes);
  const removeTags = checkTags(input.removeTags, "removeTags") ?? [];
  const tags = checkTags(input.tags)?.filter((t) => !removeTags.includes(t));

  const db = await database(env);
  const byEmail = email ? await db.prepare("SELECT * FROM contacts WHERE email = ?").bind(email).first<ContactRow>() : null;
  const byPhone = phone ? await contactByPhone(db, input.phone) : null;
  let existing = byEmail ?? byPhone;
  if (id === undefined) {
    if (existing && byEmail && byPhone && byEmail.id !== byPhone.id) bad("the email and the phone belong to two different contacts");
  } else {
    existing = await db.prepare("SELECT * FROM contacts WHERE id = ?").bind(id).first<ContactRow>();
    if (!existing) throw new ContactUnknown();
    if (byEmail && byEmail.id !== id) bad("another contact has this email");
    if (byPhone && byPhone.id !== id) bad("another contact has this phone");
  }
  const matched: ("email" | "phone")[] = id === undefined && existing ? [...(byEmail ? (["email"] as const) : []), ...(byPhone ? (["phone"] as const) : [])] : [];
  // Add only: the contact that is already there is the answer, untouched.
  if (how.addOnly && existing) return { contact: toContact(existing), created: false, changed: false, fields: [], before: toContact(existing), matched };
  const now = new Date().toISOString();
  const causedBy = source === "core" ? null : source;
  if (!existing) {
    const id = crypto.randomUUID();
    await db.batch([
      db.prepare("INSERT INTO contacts (id, name, email, phone, notes, tags, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(id, name ?? null, email ?? null, phone ?? null, notes ?? null, JSON.stringify(tags ?? []), source, now, now),
      ...tagStatements(db, id, tags ?? []),
    ]);
    await contactEvents(env, { type: "crm.contact.created", payload: { contactId: id, by: source } }, id, source, { tagsAdded: tags ?? [] }, causedBy, cause, how.lineage);
    const given ={ email: email !== undefined, name: name !== undefined, notes: notes !== undefined, phone: phone !== undefined, tags: (tags ?? []).length > 0 };
    return { contact: (await getContact(env, id))!, created: true, changed: true, fields: CONTACT_FIELDS.filter((k) => given[k]), before: null, matched };
  }
  const oldTags = JSON.parse(existing.tags) as string[];
  const mergedTags = [...new Set([...oldTags, ...(tags ?? [])])].filter((t) => !removeTags.includes(t)).slice(0, LIMITS.tags * 2);
  const next = {
    name: clearName ? null : (name ?? existing.name),
    email: email ?? existing.email,
    phone: clearPhone ? null : (phone ?? existing.phone),
    notes: clearNotes ? null : (notes ?? existing.notes),
    tags: JSON.stringify(mergedTags),
  };
  if (next.email === null && next.phone === null) bad("a contact needs an email or a phone");
  // The guard, before anything is compared or written (saveContact above).
  if (guard && existing.email !== null && next.email !== existing.email && (await guard({ contactId: existing.id, channel: "email" }))) throw new AddressKept();
  const fields = CONTACT_FIELDS.filter((k) => next[k] !== existing[k]);
  const before = toContact(existing);
  // An upsert that changes nothing writes nothing and raises no event.
  if (fields.length === 0) return { contact: before, created: false, changed: false, fields, before, matched };
  await guardedBatch(db, [existing], [
    db.prepare("UPDATE contacts SET name = ?, email = ?, phone = ?, notes = ?, tags = ?, updated_at = ? WHERE id = ?").bind(next.name, next.email, next.phone, next.notes, next.tags, now, existing.id),
    ...(next.tags !== existing.tags ? tagStatements(db, existing.id, mergedTags) : []),
  ]);
  await contactEvents(env, { type: "crm.contact.updated", payload: { contactId: existing.id, by: source } }, existing.id, source, { tagsAdded: minus(mergedTags, oldTags), tagsRemoved: minus(oldTags, mergedTags), fields: fields.filter((f) => f !== "tags") }, causedBy, cause, how.lineage);
  // The contact as this write left it, so `before`, `fields` and `contact`
  // describe one write even when another follows at once.
  return { contact: toContact({ ...existing, ...next, updated_at: now }), created: false, changed: true, fields, before, matched };
}

// The public form mode of the contact write (issue #78, docs/public.md
// section 7, owner decision 3 of 2026-12-04). A visitor's submission is not
// proof of who they are, so:
// - it matches by email, then phone, as upsertContact does;
// - no match: the contact is created with the submitted name, email, phone;
// - a match: email and phone are never written, even when empty; name is
//   filled only when the stored one is empty; the form's tags are added;
// - email and phone matching two different contacts: the email's contact;
// - every submitted value that differs from what is stored is returned in
//   `differences`, for the timeline entry, never written on the contact.
export type PublicContactInput = { name?: string; email?: string; phone?: string; tags: readonly string[] };
export type PublicContactResult = { contactId: string; created: boolean; differences: { field: "name" | "email" | "phone"; submitted: string; stored: string | null; note: string }[] };

// `cause`: the post's own, rooted at its form.sent event (forms.ts), so
// every event this write raises names the post as its root (issue #323).
export async function publicFormContact(env: KernelEnv, plugin: string, input: PublicContactInput, cause: Cause | null = null): Promise<PublicContactResult> {
  // Two posts creating the same new contact at once: the loser's INSERT
  // hits the UNIQUE index; once more, it now matches, and so writes no
  // identifier. A contact changed by another writer meanwhile: again, on
  // the row as it is now (onceMore).
  return onceMore(() => publicFormContactOnce(env, plugin, input, cause));
}

async function publicFormContactOnce(env: KernelEnv, plugin: string, input: PublicContactInput, cause: Cause | null): Promise<PublicContactResult> {
  const email = input.email === undefined ? undefined : (normalizeEmail(input.email) ?? bad("email is not a valid address"));
  const phone = input.phone === undefined ? undefined : (normalizePhone(input.phone) ?? bad(PHONE_BAD));
  if (email === undefined && phone === undefined) bad("a contact needs an email or a phone");
  const name = input.name === undefined || input.name.trim() === "" ? undefined : optText(input.name, "name", LIMITS.name);
  const tags = checkTags([...input.tags]) ?? [];
  const db = await database(env);
  const byEmail = email ? await db.prepare("SELECT * FROM contacts WHERE email = ?").bind(email).first<ContactRow>() : null;
  const byPhone = phone ? await contactByPhone(db, input.phone) : null;
  const existing = byEmail ?? byPhone;
  const now = new Date().toISOString();
  if (!existing) {
    const id = crypto.randomUUID();
    await db.batch([
      db.prepare("INSERT INTO contacts (id, name, email, phone, notes, tags, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)").bind(id, name ?? null, email ?? null, phone ?? null, JSON.stringify(tags), plugin, now, now),
      ...tagStatements(db, id, tags),
    ]);
    await contactEvents(env, { type: "crm.contact.created", payload: { contactId: id, by: plugin } }, id, plugin, { tagsAdded: tags }, plugin, cause);
    return { contactId: id, created: true, differences: [] };
  }
  const differences: PublicContactResult["differences"] = [];
  if (email !== undefined && email !== existing.email) {
    differences.push({ field: "email", submitted: email, stored: existing.email, note: existing.email ? `submitted email ${email}, stored email ${existing.email}` : `submitted email ${email}, not added to the contact` });
  }
  if (phone !== undefined && !(existing.phone !== null && phoneForms(input.phone).includes(existing.phone))) {
    const other = byPhone && byPhone.id !== existing.id ? " (it belongs to another contact)" : "";
    differences.push({ field: "phone", submitted: phone, stored: existing.phone, note: existing.phone ? `submitted phone ${phone}${other}, stored phone ${existing.phone}` : `submitted phone ${phone}${other}, not added to the contact` });
  }
  const storedName = existing.name !== null && existing.name.trim() !== "" ? existing.name : null;
  if (name !== undefined && storedName !== null && name !== storedName) differences.push({ field: "name", submitted: name, stored: storedName, note: `submitted name ${name}, stored name ${storedName}` });
  const nextName = storedName === null && name !== undefined ? name : existing.name;
  const mergedList = [...new Set([...(JSON.parse(existing.tags) as string[]), ...tags])].slice(0, LIMITS.tags * 2);
  const mergedTags = JSON.stringify(mergedList);
  if (nextName !== existing.name || mergedTags !== existing.tags) {
    // Only the name (when empty) and the tags; never email or phone.
    await guardedBatch(db, [existing], [
      db.prepare("UPDATE contacts SET name = ?, tags = ?, updated_at = ? WHERE id = ?").bind(nextName, mergedTags, now, existing.id),
      ...(mergedTags !== existing.tags ? tagStatements(db, existing.id, mergedList) : []),
    ]);
    const oldTags = JSON.parse(existing.tags) as string[];
    await contactEvents(env, { type: "crm.contact.updated", payload: { contactId: existing.id, by: plugin } }, existing.id, plugin, { tagsAdded: minus(mergedList, oldTags), fields: nextName !== existing.name ? ["name"] : [] }, plugin, cause);
  }
  return { contactId: existing.id, created: false, differences };
}

type HistoryRow = { id: string; contact_id: string; source: string; kind: string; summary: string; data: string | null; at: string; origin?: string | null };
// An entry the kernel wrote from a public form (origin "form", issue #78)
// holds what a visitor typed: its text comes back with source "form".
const toHistory = (r: HistoryRow): HistoryEntry => {
  const from: UntrustedSource = r.origin === "form" ? "form" : r.source === "core" ? "event" : "plugin";
  return {
    id: r.id,
    contactId: r.contact_id,
    source: r.source,
    kind: r.kind,
    summary: { kind: "untrusted_text", text: r.summary, source: from },
    data: r.data === null ? null : { kind: "untrusted_data", value: JSON.parse(r.data), source: r.origin === "form" ? "form" : "plugin" },
    at: r.at,
  };
};

// Append only. `source` is the plugin name (set by the kernel from the stub's
// props, never from the input) or "core". `origin` "form" marks an entry the
// kernel wrote from a public form submission (forms.ts); no stub can set it.
// `causedBy` and `lineage` (issue #322): for an entry the kernel writes
// about a plugin's email (message.sent), the sending plugin and the send's
// lineage (events.ts), so its crm.timeline.appended keeps the cause chain.
export async function appendHistory(env: KernelEnv, source: string, contactId: unknown, entry: HistoryInput, cause: Cause | null = null, how: { origin?: "form"; causedBy?: string; lineage?: readonly string[] } = {}): Promise<HistoryEntry> {
  const origin = how.origin ?? null;
  if (typeof contactId !== "string") return bad("contactId must be a string");
  if (!isPlainObject(entry)) return bad("entry must be an object");
  for (const k of Object.keys(entry)) if (!["kind", "summary", "data", "at"].includes(k)) bad(`unknown field ${k}`);
  if (typeof entry.kind !== "string" || !/^[a-z][a-z0-9_-]{0,39}(\.[a-z][a-z0-9_-]{0,39}){0,3}$/.test(entry.kind)) bad("kind must be a short machine label such as studio.visit");
  if (typeof entry.summary !== "string" || entry.summary === "" || entry.summary.length > LIMITS.summary) bad(`summary must be 1 to ${LIMITS.summary} characters`);
  if (entry.data !== undefined && !isPlainObject(entry.data)) bad("data must be an object");
  const data = entry.data === undefined ? null : JSON.stringify(entry.data);
  if (data !== null && data.length > LIMITS.data) bad(`data must be at most ${LIMITS.data} characters as JSON`);
  const at = checkTimestamp(entry.at, "at") ?? new Date().toISOString();
  // A plugin cannot keep its entry on top of every history by dating it in
  // the future. A day of slack covers clock and time zone mistakes.
  if (Date.parse(at) > Date.now() + MAX_FUTURE_MS) bad("at must not be more than one day in the future");
  const db = await database(env);
  if (!(await db.prepare("SELECT 1 FROM contacts WHERE id = ?").bind(contactId).first())) bad(`contact ${contactId} does not exist`);
  const id = crypto.randomUUID();
  await db
    .prepare("INSERT INTO timeline (id, contact_id, source, kind, summary, data, at, seq, origin) VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM timeline), ?)")
    .bind(id, contactId, source, entry.kind, entry.summary, data, at, origin)
    .run();
  const row = await db.prepare("SELECT * FROM timeline WHERE id = ?").bind(id).first<HistoryRow>();
  await emitCoreEvent(env, "crm.timeline.appended", { contactId, entryId: id, kind: entry.kind, by: source }, how.causedBy ?? (source === "core" ? null : source), cause, undefined, how.lineage);
  return toHistory(row!);
}

// Newest first.
export async function getHistory(env: KernelEnv, contactId: unknown, options?: { limit?: number; before?: string }): Promise<HistoryEntry[]> {
  if (typeof contactId !== "string") return bad("contactId must be a string");
  const o = (options ?? {}) as Record<string, unknown>;
  if (!isPlainObject(o)) return bad("options must be an object");
  const limit = checkLimit(o.limit);
  const before = checkTimestamp(o.before, "before");
  const db = await database(env);
  const rows = before
    ? await db.prepare(`SELECT * FROM timeline WHERE contact_id = ? AND at < ? ORDER BY at DESC, seq DESC LIMIT ${limit}`).bind(contactId, before).all<HistoryRow>()
    : await db.prepare(`SELECT * FROM timeline WHERE contact_id = ? ORDER BY at DESC, seq DESC LIMIT ${limit}`).bind(contactId).all<HistoryRow>();
  return rows.results.map(toHistory);
}
