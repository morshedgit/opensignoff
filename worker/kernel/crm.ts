// The business graph (pillar 2) in D1: contacts, companies, deals and one
// chronological timeline. The CRM stub (stubs.ts) and the kernel API call
// these functions; plugins reach them only through the stub, with the methods
// their scopes grant.
//
// Every input is checked here, whatever the caller. Text a person or plugin
// wrote comes back wrapped as UntrustedText (contract section 8).
import type { Contact, ContactInput, ContactQuery, Deal, DealInput, DealQuery, HistoryEntry, HistoryInput, UntrustedSource } from "../../contract/v0/types.ts";
import { database } from "./schema.ts";
import type { KernelEnv } from "./env.ts";
import { emitCoreEvent, type Cause } from "./events.ts";
import { normalizeEmail } from "./identity.ts";
import { defaultCountryCode, normalizePhone, phoneForms } from "./phone.ts";

export class CrmInputError extends Error {}
const bad = (message: string): never => {
  throw new CrmInputError(message);
};

const MAX_FUTURE_MS = 24 * 3600_000;

const LIMITS = { name: 200, notes: 5000, tag: 40, tags: 20, summary: 1000, title: 200, data: 16_384 };

// Phone numbers are stored in full international form (phone.ts, issue #183),
// so "(555) 000-1111" and "555 000 1111" are the same contact. Re-exported:
// the pure rule lives in phone.ts.
export { normalizePhone };
const PHONE_BAD = "phone must be 7 to 15 digits, optionally starting with + or 00";

// A contact whose stored phone is the number in any form it may be stored in
// (phone.ts phoneForms); the full form wins when two rows hold one number.
async function contactByPhone(db: D1Database, phone: unknown, cc: string | null): Promise<ContactRow | null> {
  const forms = phoneForms(phone, cc);
  if (forms.length === 0) return null;
  return db.prepare(`SELECT * FROM contacts WHERE phone IN (${forms.map(() => "?").join(", ")}) ORDER BY (phone = ?) DESC, created_at LIMIT 1`).bind(...forms, forms[0]).first<ContactRow>();
}

function optText(v: unknown, field: string, max: number): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string") return bad(`${field} must be a string`);
  if (v.length > max) return bad(`${field} must be at most ${max} characters`);
  return v;
}

function checkTags(v: unknown): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > LIMITS.tags) return bad(`tags must be an array of at most ${LIMITS.tags} strings`);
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

// Several contacts by id, in the order given (unknown ids are left out). For
// a page of a segment's members (issue #158).
export async function getContacts(env: KernelEnv, ids: readonly string[]): Promise<Contact[]> {
  if (ids.length === 0) return [];
  const db = await database(env);
  const rows = (await db.prepare("SELECT * FROM contacts WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)).all<ContactRow>()).results;
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.flatMap((id) => (byId.has(id) ? [toContact(byId.get(id)!)] : []));
}

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export async function findContacts(env: KernelEnv, query: ContactQuery | undefined): Promise<Contact[]> {
  const q = (query ?? {}) as Record<string, unknown>;
  if (!isPlainObject(q)) return bad("query must be an object");
  const where: string[] = [];
  const args: unknown[] = [];
  if (q.email !== undefined) {
    const e = normalizeEmail(q.email);
    if (!e) return [];
    where.push("email = ?"), args.push(e);
  }
  if (q.phone !== undefined) {
    const forms = phoneForms(q.phone, await defaultCountryCode(env));
    if (forms.length === 0) return [];
    where.push(`phone IN (${forms.map(() => "?").join(", ")})`), args.push(...forms);
  }
  if (q.text !== undefined) {
    const t = optText(q.text, "text", 200)!;
    where.push("(name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\')"), args.push(`%${likeEscape(t)}%`, `%${likeEscape(t)}%`);
  }
  const limit = checkLimit(q.limit);
  const db = await database(env);
  const sql = `SELECT * FROM contacts ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC, id LIMIT ${limit}`;
  return (await db.prepare(sql).bind(...args).all<ContactRow>()).results.map(toContact);
}

// Matches an existing contact by email first, then phone (contract
// ContactInput). Given fields replace stored ones; tags are added.
// `cause` is set when the call runs inside an event handler (or a workflow
// started from one); the core event it raises carries it (events.ts).
export async function upsertContact(env: KernelEnv, source: string, input: ContactInput, cause: Cause | null = null): Promise<{ contact: Contact; created: boolean }> {
  const { contact, created } = await saveContact(env, source, input, cause);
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
//   already stored is not one of them, and neither is a phone the guard
//   kept;
// - `before`: the contact as it was when the write read it, null for a new
//   one;
// - `matched`: which of the given addresses found the contact, the email
//   first. Empty for a new contact and for one named by its id;
// - `phoneKept`: the stored number was left as it is (the guard, below).
// `source` "core" is the kernel writing for a workspace user (contact-save.ts):
// no plugin caused its event, so it is not counted against a plugin's write
// budget (events.ts), as in appendHistory below.
//
// `guard`, when given, is asked whenever the write would change the stored
// email or phone of an existing contact, and answers whether that address
// must stay exactly as it is (contact-save.ts: the contact asked to stop on
// that channel, and a stop is kept with the contact). When it must:
// - a typed number that found the contact, in any form the lookup accepts
//   (phone.ts phoneForms; `same` in the question), leaves the stored number
//   as it is, and the rest of the write goes on (`phoneKept` in the result).
//   The number is not even moved to its full form: the lookup matches
//   loosely on purpose, so a number stored without its "+" is found by more
//   than one full number, and settling the contact on one of them would
//   leave the other free to be saved as a new contact. For a contact named
//   by its id it is the same question: the typed number is the stored one in
//   another form;
// - any other email or phone refuses the whole write (AddressKept), and
//   nothing is written.
// An email finds a contact only when it is the stored one, so a different
// email is always another address. A contact with no address on the channel
// can be given one, and a write without a guard (a plugin's, through the
// stub; an Owner's, on the contact's page in the app) changes addresses as
// before.
export type ContactField = "email" | "name" | "notes" | "phone" | "tags";
export type ContactWrite = { contact: Contact; created: boolean; changed: boolean; fields: ContactField[]; before: Contact | null; matched: ("email" | "phone")[]; phoneKept: boolean };
export type AddressChange = { contactId: string; channel: "email" | "sms"; same: boolean };
export type AddressGuard = (change: AddressChange) => Promise<boolean>;
export class AddressKept extends Error {
  readonly channel: "email" | "sms";
  constructor(channel: "email" | "sms") {
    super(`the contact's stored ${channel === "sms" ? "phone" : "email"} is kept`);
    this.channel = channel;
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
// once more, and it now finds the row the other writer made.
async function onceMore<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (err) {
    if (err instanceof CrmInputError || !/UNIQUE/i.test(String(err))) throw err;
    return write();
  }
}

// The same write for one contact named by its id (issue #218, the contact's
// page in the app): the same checks, the same guard and the same event, but
// the contact is never matched by an address. An email or a phone that
// another contact has is refused, never merged, and a field left out keeps
// what is stored. Kernel-only: the id is an argument, not a field of the
// input, so no plugin stub reaches it. Throws ContactUnknown for an id no
// contact has.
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
async function upsertContactOnce(env: KernelEnv, source: string, input: ContactInput, cause: Cause | null, how: { guard?: AddressGuard; id?: string; addOnly?: boolean } = {}): Promise<ContactWrite> {
  const { guard, id } = how;
  if (!isPlainObject(input)) return bad("input must be an object");
  for (const k of Object.keys(input)) if (!["email", "phone", "name", "notes", "tags"].includes(k)) bad(`unknown field ${k}`);
  const email = input.email === undefined ? undefined : (normalizeEmail(input.email) ?? bad("email is not a valid address"));
  const cc = await defaultCountryCode(env);
  const phone = input.phone === undefined ? undefined : (normalizePhone(input.phone, cc) ?? bad(PHONE_BAD));
  // A contact named by its id already has one of the two.
  if (id === undefined && email === undefined && phone === undefined) bad("a contact needs an email or a phone");
  const name = optText(input.name, "name", LIMITS.name);
  const notes = optText(input.notes, "notes", LIMITS.notes);
  const tags = checkTags(input.tags);

  const db = await database(env);
  const byEmail = email ? await db.prepare("SELECT * FROM contacts WHERE email = ?").bind(email).first<ContactRow>() : null;
  const byPhone = phone ? await contactByPhone(db, input.phone, cc) : null;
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
  if (how.addOnly && existing) return { contact: toContact(existing), created: false, changed: false, fields: [], before: toContact(existing), matched, phoneKept: false };
  const now = new Date().toISOString();
  const causedBy = source === "core" ? null : source;
  if (!existing) {
    const id = crypto.randomUUID();
    await db.batch([
      db.prepare("INSERT INTO contacts (id, name, email, phone, notes, tags, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(id, name ?? null, email ?? null, phone ?? null, notes ?? null, JSON.stringify(tags ?? []), source, now, now),
      ...tagStatements(db, id, tags ?? []),
    ]);
    await emitCoreEvent(env, "crm.contact.created", { contactId: id, by: source }, causedBy, cause);
    const given = { email: email !== undefined, name: name !== undefined, notes: notes !== undefined, phone: phone !== undefined, tags: (tags ?? []).length > 0 };
    return { contact: (await getContact(env, id))!, created: true, changed: true, fields: CONTACT_FIELDS.filter((k) => given[k]), before: null, matched, phoneKept: false };
  }
  const mergedTags = [...new Set([...(JSON.parse(existing.tags) as string[]), ...(tags ?? [])])].slice(0, LIMITS.tags * 2);
  const next = { name: name ?? existing.name, email: email ?? existing.email, phone: phone ?? existing.phone, notes: notes ?? existing.notes, tags: JSON.stringify(mergedTags) };
  // The guard, before anything is compared or written (saveContact above).
  let phoneKept = false;
  if (guard) {
    if (existing.email !== null && next.email !== existing.email && (await guard({ contactId: existing.id, channel: "email", same: false }))) throw new AddressKept("email");
    if (existing.phone !== null && next.phone !== existing.phone) {
      // The typed number found this contact: the stored one in another form.
      const same = phoneForms(input.phone, cc).includes(existing.phone);
      if (await guard({ contactId: existing.id, channel: "sms", same })) {
        if (!same) throw new AddressKept("sms");
        next.phone = existing.phone;
        phoneKept = true;
      }
    }
  }
  // What this write changes, after the guard: a number it kept is not one of
  // the fields, so a save that only respells a kept number writes nothing.
  const fields = CONTACT_FIELDS.filter((k) => next[k] !== existing[k]);
  const before = toContact(existing);
  // An upsert that changes nothing writes nothing and raises no event.
  if (fields.length === 0) return { contact: before, created: false, changed: false, fields, before, matched, phoneKept };
  await db.batch([
    db.prepare("UPDATE contacts SET name = ?, email = ?, phone = ?, notes = ?, tags = ?, updated_at = ? WHERE id = ?").bind(next.name, next.email, next.phone, next.notes, next.tags, now, existing.id),
    ...(next.tags !== existing.tags ? tagStatements(db, existing.id, mergedTags) : []),
  ]);
  await emitCoreEvent(env, "crm.contact.updated", { contactId: existing.id, by: source }, causedBy, cause);
  // The contact as this write left it, so `before`, `fields` and `contact`
  // describe one write even when another follows at once.
  return { contact: toContact({ ...existing, ...next, updated_at: now }), created: false, changed: true, fields, before, matched, phoneKept };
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

export async function publicFormContact(env: KernelEnv, plugin: string, input: PublicContactInput): Promise<PublicContactResult> {
  try {
    return await publicFormContactOnce(env, plugin, input);
  } catch (err) {
    // Two posts creating the same new contact at once: the loser's INSERT
    // hits the UNIQUE index; once more, it now matches, and so writes no
    // identifier.
    if (err instanceof CrmInputError || !/UNIQUE/i.test(String(err))) throw err;
    return publicFormContactOnce(env, plugin, input);
  }
}

async function publicFormContactOnce(env: KernelEnv, plugin: string, input: PublicContactInput): Promise<PublicContactResult> {
  const email = input.email === undefined ? undefined : (normalizeEmail(input.email) ?? bad("email is not a valid address"));
  const cc = await defaultCountryCode(env);
  const phone = input.phone === undefined ? undefined : (normalizePhone(input.phone, cc) ?? bad(PHONE_BAD));
  if (email === undefined && phone === undefined) bad("a contact needs an email or a phone");
  const name = input.name === undefined || input.name.trim() === "" ? undefined : optText(input.name, "name", LIMITS.name);
  const tags = checkTags([...input.tags]) ?? [];
  const db = await database(env);
  const byEmail = email ? await db.prepare("SELECT * FROM contacts WHERE email = ?").bind(email).first<ContactRow>() : null;
  const byPhone = phone ? await contactByPhone(db, input.phone, cc) : null;
  const existing = byEmail ?? byPhone;
  const now = new Date().toISOString();
  if (!existing) {
    const id = crypto.randomUUID();
    await db.batch([
      db.prepare("INSERT INTO contacts (id, name, email, phone, notes, tags, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)").bind(id, name ?? null, email ?? null, phone ?? null, JSON.stringify(tags), plugin, now, now),
      ...tagStatements(db, id, tags),
    ]);
    await emitCoreEvent(env, "crm.contact.created", { contactId: id, by: plugin }, plugin, null);
    return { contactId: id, created: true, differences: [] };
  }
  const differences: PublicContactResult["differences"] = [];
  if (email !== undefined && email !== existing.email) {
    differences.push({ field: "email", submitted: email, stored: existing.email, note: existing.email ? `submitted email ${email}, stored email ${existing.email}` : `submitted email ${email}, not added to the contact` });
  }
  if (phone !== undefined && !(existing.phone !== null && phoneForms(input.phone, cc).includes(existing.phone))) {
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
    await db.batch([
      db.prepare("UPDATE contacts SET name = ?, tags = ?, updated_at = ? WHERE id = ?").bind(nextName, mergedTags, now, existing.id),
      ...(mergedTags !== existing.tags ? tagStatements(db, existing.id, mergedList) : []),
    ]);
    await emitCoreEvent(env, "crm.contact.updated", { contactId: existing.id, by: plugin }, plugin, null);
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
export async function appendHistory(env: KernelEnv, source: string, contactId: unknown, entry: HistoryInput, cause: Cause | null = null, origin: "form" | null = null): Promise<HistoryEntry> {
  if (typeof contactId !== "string") return bad("contactId must be a string");
  if (!isPlainObject(entry)) return bad("entry must be an object");
  for (const k of Object.keys(entry)) if (!["kind", "summary", "data", "at"].includes(k)) bad(`unknown field ${k}`);
  if (typeof entry.kind !== "string" || !/^[a-z][a-z0-9_-]{0,39}(\.[a-z][a-z0-9_-]{0,39}){0,3}$/.test(entry.kind)) bad("kind must be a short machine label such as salon.visit");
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
  await emitCoreEvent(env, "crm.timeline.appended", { contactId, entryId: id, kind: entry.kind, by: source }, source === "core" ? null : source, cause);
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

type DealRow = { id: string; contact_id: string; title: string; stage: string; amount: number | null; currency: string | null; updated_at: string };
const toDeal = (r: DealRow): Deal => ({
  id: r.id,
  contactId: r.contact_id,
  title: { kind: "untrusted_text", text: r.title, source: "plugin" },
  stage: r.stage,
  amount: r.amount,
  currency: r.currency,
  updatedAt: r.updated_at,
});

export async function getDeal(env: KernelEnv, id: unknown): Promise<Deal | null> {
  if (typeof id !== "string") return bad("id must be a string");
  const db = await database(env);
  const row = await db.prepare("SELECT * FROM deals WHERE id = ?").bind(id).first<DealRow>();
  return row ? toDeal(row) : null;
}

export async function findDeals(env: KernelEnv, query: DealQuery | undefined): Promise<Deal[]> {
  const q = (query ?? {}) as Record<string, unknown>;
  if (!isPlainObject(q)) return bad("query must be an object");
  const where: string[] = [];
  const args: unknown[] = [];
  if (q.contactId !== undefined) where.push("contact_id = ?"), args.push(optText(q.contactId, "contactId", 100));
  if (q.stage !== undefined) where.push("stage = ?"), args.push(optText(q.stage, "stage", 40));
  const limit = checkLimit(q.limit);
  const db = await database(env);
  const sql = `SELECT * FROM deals ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC, id LIMIT ${limit}`;
  return (await db.prepare(sql).bind(...args).all<DealRow>()).results.map(toDeal);
}

export async function upsertDeal(env: KernelEnv, source: string, input: DealInput, cause: Cause | null = null): Promise<{ deal: Deal; created: boolean; stageChanged: boolean }> {
  if (!isPlainObject(input)) return bad("input must be an object");
  for (const k of Object.keys(input)) if (!["id", "contactId", "title", "stage", "amount", "currency"].includes(k)) bad(`unknown field ${k}`);
  if (typeof input.contactId !== "string") bad("contactId must be a string");
  if (typeof input.title !== "string" || input.title === "" || input.title.length > LIMITS.title) bad(`title must be 1 to ${LIMITS.title} characters`);
  if (typeof input.stage !== "string" || !/^[a-z][a-z0-9_-]{0,39}$/.test(input.stage)) bad("stage must be a short label: lowercase letters, digits, - and _");
  if (input.amount !== undefined && (!Number.isSafeInteger(input.amount) || input.amount < 0)) bad("amount must be a whole number of minor units (for example cents), 0 or more");
  if (input.currency !== undefined && (typeof input.currency !== "string" || !/^[A-Z]{3}$/.test(input.currency))) bad("currency must be a three-letter ISO 4217 code");
  const db = await database(env);
  if (!(await db.prepare("SELECT 1 FROM contacts WHERE id = ?").bind(input.contactId).first())) bad(`contact ${input.contactId} does not exist`);
  const now = new Date().toISOString();
  if (input.id === undefined) {
    const id = crypto.randomUUID();
    await db
      .prepare("INSERT INTO deals (id, contact_id, title, stage, amount, currency, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, input.contactId, input.title, input.stage, input.amount ?? null, input.currency ?? null, source, now, now)
      .run();
    await emitCoreEvent(env, "crm.deal.created", { dealId: id, contactId: input.contactId, by: source }, source, cause);
    return { deal: (await getDeal(env, id))!, created: true, stageChanged: false };
  }
  if (typeof input.id !== "string") bad("id must be a string");
  const old = await db.prepare("SELECT * FROM deals WHERE id = ?").bind(input.id).first<DealRow>();
  if (!old) return bad(`deal ${input.id} does not exist`);
  await db
    .prepare("UPDATE deals SET contact_id = ?, title = ?, stage = ?, amount = ?, currency = ?, updated_at = ? WHERE id = ?")
    .bind(input.contactId, input.title, input.stage, input.amount ?? old.amount, input.currency ?? old.currency, now, input.id)
    .run();
  const stageChanged = old.stage !== input.stage;
  const amountChanged = input.amount !== undefined && input.amount !== old.amount;
  // crm.deal.updated: "A deal or order changed stage or amount."
  if (stageChanged || amountChanged) await emitCoreEvent(env, "crm.deal.updated", { dealId: input.id, contactId: input.contactId, stageChanged, amountChanged, by: source }, source, cause);
  return { deal: (await getDeal(env, input.id))!, created: false, stageChanged };
}
