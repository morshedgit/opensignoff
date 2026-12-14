// Contact search (contract CrmContactsRead.searchContacts): one verb over
// contacts for plugins with contact read access and for AI clients. Every
// condition given must hold: tags, contact field values a plugin declares,
// and a timeline entry of a kind within a time window (or its absence). It
// returns ids and a count, never the people, with a cap on both.
import type { ContactSearch, ContactSearchResult } from "../../contract/v0/types.ts";
import type { KernelEnv } from "./env.ts";
import { installedPlugins } from "./registry.ts";
import { database } from "./schema.ts";

export const SEARCH_DEFAULT_IDS = 1000;
export const SEARCH_MAX_IDS = 10_000;
export const SEARCH_MAX_COUNT = 100_000;
const DAY_MS = 86_400_000;

export class SearchInputError extends Error {}
const bad = (m: string): never => {
  throw new SearchInputError(m);
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const short = (v: unknown, what: string, max = 100): string => (typeof v === "string" && v.length >= 1 && v.length <= max ? v : bad(`${what} must be text of 1 to ${max} characters`));

// Issue #295: the filters of the app's contact list (GET /api/contacts):
// a tag, and a value of any installed plugin's choice contact field
// ("<plugin>.<field>"). Conditions on `c`, the contacts row. A value kept
// from before its field's type changed is not read, so it is not matched.
export type ContactListFilters = { tag?: string; fields?: Record<string, string> };
export async function contactListConditions(env: KernelEnv, q: ContactListFilters): Promise<{ sql: string; binds: unknown[] }[]> {
  const out: { sql: string; binds: unknown[] }[] = [];
  if (q.tag !== undefined) out.push({ sql: "EXISTS (SELECT 1 FROM contact_tags g WHERE g.contact_id = c.id AND g.tag = ?)", binds: [short(q.tag, "tag", 60)] });
  const entries = Object.entries(q.fields ?? {});
  if (entries.length === 0) return out;
  if (entries.length > 10) bad("at most 10 field filters");
  const declared = new Map<string, { type: string; options?: readonly string[] }>();
  for (const p of await installedPlugins(env)) for (const f of p.manifest.contactFields ?? []) declared.set(`${p.name}.${f.name}`, f);
  for (const [key, value] of entries) {
    const d = declared.get(key) ?? bad(`no installed plugin declares the contact field ${key}; name it as <plugin>.<field>`);
    if (d.type !== "choice") bad(`${key} is a ${d.type} field; the list filters by choice fields`);
    if (!(d.options ?? []).includes(value)) bad(`${key}: ${value} is not one of its options`);
    const dot = key.indexOf(".");
    out.push({ sql: "EXISTS (SELECT 1 FROM contact_field_values v WHERE v.contact_id = c.id AND v.plugin = ? AND v.field = ? AND v.type = 'choice' AND v.text_value = ?)", binds: [key.slice(0, dot), key.slice(dot + 1), value] });
  }
  return out;
}

// What the contact list's filter bar offers: the 50 most used tags, and
// each installed plugin's choice contact fields with their options.
export type ContactFilterInfo = { tags: string[]; fields: { plugin: string; displayName: string; field: string; title: string; values: string[] }[] };
export async function contactFilters(env: KernelEnv): Promise<ContactFilterInfo> {
  const db = await database(env);
  // The 50 tags most contacts hold, from the counts the triggers keep
  // (schema 0044_file_fields), read through their index.
  const tags = (await db.prepare("SELECT tag FROM contact_tag_counts ORDER BY n DESC, tag LIMIT 50").all<{ tag: string }>()).results.map((r) => r.tag).sort();
  const fields: ContactFilterInfo["fields"] = [];
  for (const p of await installedPlugins(env)) for (const f of p.manifest.contactFields ?? []) if (f.type === "choice") fields.push({ plugin: p.name, displayName: p.displayName, field: f.name, title: f.title, values: f.options ?? [] });
  return { tags, fields };
}

// `by`: a plugin's call (CRM.searchContacts). It may match only its own
// contact fields, and timeline entries only with crm.timeline.read.
export async function searchContacts(env: KernelEnv, input: unknown, by?: { plugin: string; timeline: boolean }, now = Date.now()): Promise<ContactSearchResult> {
  if (!isObj(input)) bad("the search must be an object");
  const s = input as ContactSearch & Record<string, unknown>;
  for (const k of Object.keys(s)) if (!["tags", "fields", "event", "limit"].includes(k)) bad(`unknown search field ${k}`);
  const where: string[] = [];
  const binds: unknown[] = [];
  if (s.tags !== undefined) {
    if (!Array.isArray(s.tags) || s.tags.length > 20) bad("tags must be a list of at most 20 tags");
    for (const t of s.tags) {
      where.push("EXISTS (SELECT 1 FROM contact_tags g WHERE g.contact_id = c.id AND g.tag = ?)");
      binds.push(short(t, "a tag", 60));
    }
  }
  if (s.fields !== undefined) {
    if (!Array.isArray(s.fields) || s.fields.length > 10) bad("fields must be a list of at most 10 conditions");
    const declared = new Map<string, { type: string; options?: readonly string[] }>();
    for (const p of await installedPlugins(env)) for (const f of p.manifest.contactFields ?? []) declared.set(`${p.name}.${f.name}`, f);
    for (const f of s.fields) {
      if (!isObj(f)) bad("each field condition must be an object");
      const key = short(f.field, "field", 81);
      if (by && !key.startsWith(`${by.plugin}.`)) bad(`${key} is not one of this plugin's contact fields; a plugin searches only its own (${by.plugin}.<field>)`);
      const decl = declared.get(key) ?? bad(`no installed plugin declares the contact field ${key}; name it as <plugin>.<field>`);
      const type = decl.type;
      const dot = key.indexOf(".");
      // A value kept from before an upgrade changed the field's type or
      // options is not read (contact-fields.ts), so it is not found either.
      const base = `SELECT 1 FROM contact_field_values v WHERE v.contact_id = c.id AND v.plugin = ? AND v.field = ? AND v.type = ?${decl.options ? " AND v.text_value IN (SELECT value FROM json_each(?))" : ""}`;
      binds.push(key.slice(0, dot), key.slice(dot + 1), type, ...(decl.options ? [JSON.stringify(decl.options)] : []));
      const num = type === "number" || type === "boolean";
      if (f.is !== undefined && f.in !== undefined) bad(`${key}: give is or in, not both`);
      if (f.is !== undefined) {
        if (!["string", "number", "boolean"].includes(typeof f.is)) bad(`${key}: is must be text, a number or true or false`);
        where.push(`EXISTS (${base} AND ${num ? "v.num_value" : "v.text_value"} = ?)`);
        binds.push(typeof f.is === "boolean" ? (f.is ? 1 : 0) : f.is);
      } else if (f.in !== undefined) {
        if (!Array.isArray(f.in) || f.in.length < 1 || f.in.length > 50 || f.in.some((x: unknown) => typeof x !== "string")) bad(`${key}: in must be a list of 1 to 50 values`);
        where.push(`EXISTS (${base} AND v.text_value IN (SELECT value FROM json_each(?)))`);
        binds.push(JSON.stringify(f.in));
      } else {
        where.push(`EXISTS (${base} AND (v.text_value IS NOT NULL OR v.num_value IS NOT NULL))`);
      }
    }
  }
  if (s.event !== undefined) {
    const e = s.event;
    if (!isObj(e)) bad("event must be an object");
    if (by && !by.timeline) bad("searching by timeline entries needs the scope crm.timeline.read");
    let sql = "SELECT 1 FROM timeline t WHERE t.contact_id = c.id AND t.kind = ?";
    binds.push(short(e.kind, "event.kind"));
    if (e.source !== undefined) {
      sql += " AND t.source = ?";
      binds.push(short(e.source, "event.source", 40));
    }
    if (e.withinDays !== undefined) {
      if (!Number.isInteger(e.withinDays) || e.withinDays < 1 || e.withinDays > 3650) bad("event.withinDays must be a whole number from 1 to 3650");
      sql += " AND t.at >= ?";
      binds.push(new Date(now - e.withinDays * DAY_MS).toISOString());
    }
    if (e.absent !== undefined && e.absent !== true) bad("event.absent can only be true");
    where.push(`${e.absent ? "NOT " : ""}EXISTS (${sql})`);
  }
  const limit = s.limit ?? SEARCH_DEFAULT_IDS;
  if (!Number.isInteger(limit) || limit < 1 || limit > SEARCH_MAX_IDS) bad(`limit must be a whole number from 1 to ${SEARCH_MAX_IDS}`);
  const db = await database(env);
  const cond = where.length ? where.join(" AND ") : "1";
  const ids = (await db.prepare(`SELECT c.id FROM contacts c WHERE ${cond} ORDER BY c.id LIMIT ?`).bind(...binds, limit + 1).all<{ id: string }>()).results.map((r) => r.id);
  const count = (await db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM contacts c WHERE ${cond} LIMIT ?)`).bind(...binds, SEARCH_MAX_COUNT).first<{ n: number }>())?.n ?? 0;
  return { ids: ids.slice(0, limit), count, more: ids.length > limit };
}
