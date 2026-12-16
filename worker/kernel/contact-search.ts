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

type Scalar = string | number | boolean;
type FieldDecl = { type: string; options?: readonly string[] };
// A search as checked: what searchContacts turns into SQL, and what a
// preview applies to its own stand-in contacts (preview.ts), so both refuse
// the same searches with the same words.
export type SearchSpec = {
  tags: string[];
  excludeTags: string[];
  hasEmail?: boolean;
  hasPhone?: boolean;
  createdAfter?: string;
  createdBefore?: string;
  // `decl` null: a field a preview cannot see (another plugin's); it
  // matches no one there.
  fields: { plugin: string; field: string; decl: FieldDecl | null; is?: Scalar; in?: Scalar[]; range: { op: "gt" | "gte" | "lt" | "lte"; value: string | number }[] }[];
  event?: { kind: string; source?: string; since?: string; absent: boolean };
  limit: number;
};

// Checks a search. `declOf` gives a "<plugin>.<field>" key's declaration:
// undefined when no installed plugin declares it (refused), null when the
// caller cannot know (a preview). `by`: a plugin's call, which may search
// timeline entries only with crm.timeline.read.
export function parseSearch(input: unknown, declOf: (key: string) => FieldDecl | null | undefined, by?: { timeline: boolean }, now = Date.now()): SearchSpec {
  if (!isObj(input)) bad("the search must be an object");
  const s = input as ContactSearch & Record<string, unknown>;
  for (const k of Object.keys(s)) if (!["tags", "excludeTags", "hasEmail", "hasPhone", "createdAfter", "createdBefore", "fields", "event", "limit"].includes(k)) bad(`unknown search field ${k}`);
  const out: SearchSpec = { tags: [], excludeTags: [], fields: [], limit: SEARCH_DEFAULT_IDS };
  if (s.tags !== undefined) {
    if (!Array.isArray(s.tags) || s.tags.length > 20) bad("tags must be a list of at most 20 tags");
    out.tags = s.tags.map((t) => short(t, "a tag", 60));
  }
  if (s.excludeTags !== undefined) {
    if (!Array.isArray(s.excludeTags) || s.excludeTags.length > 20) bad("excludeTags must be a list of at most 20 tags");
    out.excludeTags = s.excludeTags.map((t) => short(t, "a tag", 60));
  }
  if (s.hasEmail !== undefined) {
    if (typeof s.hasEmail !== "boolean") bad("hasEmail must be true or false");
    out.hasEmail = s.hasEmail;
  }
  if (s.hasPhone !== undefined) {
    if (typeof s.hasPhone !== "boolean") bad("hasPhone must be true or false");
    out.hasPhone = s.hasPhone;
  }
  for (const k of ["createdAfter", "createdBefore"] as const) {
    if (s[k] === undefined) continue;
    const ts = short(s[k], k, 40);
    if (!Number.isFinite(Date.parse(ts))) bad(`${k} must be an ISO timestamp`);
    out[k] = ts;
  }
  if (s.fields !== undefined) {
    if (!Array.isArray(s.fields) || s.fields.length > 10) bad("fields must be a list of at most 10 conditions");
    for (const f of s.fields) {
      if (!isObj(f)) bad("each field condition must be an object");
      const key = short(f.field, "field", 81);
      const dot = key.indexOf(".");
      const found = declOf(key);
      if (found === undefined || dot <= 0) bad(`no installed plugin declares the contact field ${key}; name it as <plugin>.<field>`);
      const decl = found ?? null;
      const one: SearchSpec["fields"][number] = { plugin: key.slice(0, dot), field: key.slice(dot + 1), decl, range: [] };
      const cmp = (["gt", "gte", "lt", "lte"] as const).filter((op) => (f as Record<string, unknown>)[op] !== undefined);
      if ((f.is !== undefined ? 1 : 0) + (f.in !== undefined ? 1 : 0) + (cmp.length ? 1 : 0) > 1) bad(`${key}: give is, in, or range bounds (gt/gte/lt/lte)`);
      if (f.is !== undefined) {
        if (!["string", "number", "boolean"].includes(typeof f.is)) bad(`${key}: is must be text, a number or true or false`);
        one.is = f.is;
      } else if (f.in !== undefined) {
        if (!Array.isArray(f.in) || f.in.length < 1 || f.in.length > 50 || f.in.some((x: unknown) => !["string", "number", "boolean"].includes(typeof x))) bad(`${key}: in must be a list of 1 to 50 values`);
        one.in = [...f.in];
      } else {
        for (const op of cmp) {
          const val = (f as Record<string, unknown>)[op];
          if (typeof val !== "string" && !(typeof val === "number" && Number.isFinite(val))) bad(`${key}: ${op} must be a number or text`);
          one.range.push({ op, value: val as string | number });
        }
      }
      out.fields.push(one);
    }
  }
  if (s.event !== undefined) {
    const e = s.event;
    if (!isObj(e)) bad("event must be an object");
    if (by && !by.timeline) bad("searching by timeline entries needs the scope crm.timeline.read");
    const ev: NonNullable<SearchSpec["event"]> = { kind: short(e.kind, "event.kind"), absent: false };
    if (e.source !== undefined) ev.source = short(e.source, "event.source", 40);
    if (e.withinDays !== undefined) {
      if (!Number.isInteger(e.withinDays) || e.withinDays < 1 || e.withinDays > 3650) bad("event.withinDays must be a whole number from 1 to 3650");
      ev.since = new Date(now - e.withinDays * DAY_MS).toISOString();
    }
    if (e.absent !== undefined && e.absent !== true) bad("event.absent can only be true");
    ev.absent = e.absent === true;
    out.event = ev;
  }
  const limit = s.limit ?? SEARCH_DEFAULT_IDS;
  if (!Number.isInteger(limit) || limit < 1 || limit > SEARCH_MAX_IDS) bad(`limit must be a whole number from 1 to ${SEARCH_MAX_IDS}`);
  out.limit = limit;
  return out;
}

// `by`: a plugin's call (CRM.searchContacts, or an item's audience; both
// need crm.contacts.read). It may match any installed plugin's declared
// contact fields (issue #316; the crm.fields.write consent text says so,
// issue #323), and timeline entries only with crm.timeline.read.
export async function searchContacts(env: KernelEnv, input: unknown, by?: { plugin: string; timeline: boolean }, now = Date.now()): Promise<ContactSearchResult> {
  let declared: Map<string, FieldDecl> | undefined;
  if (isObj(input) && input.fields !== undefined) {
    declared = new Map();
    for (const p of await installedPlugins(env)) for (const f of p.manifest.contactFields ?? []) declared.set(`${p.name}.${f.name}`, f);
  }
  const spec = parseSearch(input, (key) => declared?.get(key), by, now);
  const where: string[] = [];
  const binds: unknown[] = [];
  for (const t of spec.tags) {
    where.push("EXISTS (SELECT 1 FROM contact_tags g WHERE g.contact_id = c.id AND g.tag = ?)");
    binds.push(t);
  }
  for (const t of spec.excludeTags) {
    where.push("NOT EXISTS (SELECT 1 FROM contact_tags g WHERE g.contact_id = c.id AND g.tag = ?)");
    binds.push(t);
  }
  if (spec.hasEmail !== undefined) where.push(spec.hasEmail ? "c.email IS NOT NULL AND c.email != ''" : "(c.email IS NULL OR c.email = '')");
  if (spec.hasPhone !== undefined) where.push(spec.hasPhone ? "c.phone IS NOT NULL AND c.phone != ''" : "(c.phone IS NULL OR c.phone = '')");
  if (spec.createdAfter !== undefined) {
    where.push("c.created_at >= ?");
    binds.push(spec.createdAfter);
  }
  if (spec.createdBefore !== undefined) {
    where.push("c.created_at <= ?");
    binds.push(spec.createdBefore);
  }
  for (const f of spec.fields) {
    const decl = f.decl!;
    // A value kept from before an upgrade changed the field's type or
    // options is not read (contact-fields.ts), so it is not found either.
    const base = `SELECT 1 FROM contact_field_values v WHERE v.contact_id = c.id AND v.plugin = ? AND v.field = ? AND v.type = ?${decl.options ? " AND v.text_value IN (SELECT value FROM json_each(?))" : ""}`;
    binds.push(f.plugin, f.field, decl.type, ...(decl.options ? [JSON.stringify(decl.options)] : []));
    const col = decl.type === "number" || decl.type === "boolean" ? "v.num_value" : "v.text_value";
    const num = (x: Scalar) => (typeof x === "boolean" ? (x ? 1 : 0) : x);
    if (f.is !== undefined) {
      where.push(`EXISTS (${base} AND ${col} = ?)`);
      binds.push(num(f.is));
    } else if (f.in !== undefined) {
      where.push(`EXISTS (${base} AND ${col} IN (SELECT value FROM json_each(?)))`);
      binds.push(JSON.stringify(f.in.map(num)));
    } else if (f.range.length) {
      const sqlOps = { gt: ">", gte: ">=", lt: "<", lte: "<=" };
      where.push(`EXISTS (${base} AND ${f.range.map((r) => `${col} ${sqlOps[r.op]} ?`).join(" AND ")})`);
      binds.push(...f.range.map((r) => r.value));
    } else {
      where.push(`EXISTS (${base} AND (v.text_value IS NOT NULL OR v.num_value IS NOT NULL))`);
    }
  }
  if (spec.event) {
    const e = spec.event;
    let sql = "SELECT 1 FROM timeline t WHERE t.contact_id = c.id AND t.kind = ?";
    binds.push(e.kind);
    if (e.source !== undefined) {
      sql += " AND t.source = ?";
      binds.push(e.source);
    }
    if (e.since !== undefined) {
      sql += " AND t.at >= ?";
      binds.push(e.since);
    }
    where.push(`${e.absent ? "NOT " : ""}EXISTS (${sql})`);
  }
  const limit = spec.limit;
  const db = await database(env);
  const cond = where.length ? where.join(" AND ") : "1";
  const ids = (await db.prepare(`SELECT c.id FROM contacts c WHERE ${cond} ORDER BY c.id LIMIT ?`).bind(...binds, limit + 1).all<{ id: string }>()).results.map((r) => r.id);
  const count = (await db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM contacts c WHERE ${cond} LIMIT ?)`).bind(...binds, SEARCH_MAX_COUNT).first<{ n: number }>())?.n ?? 0;
  return { ids: ids.slice(0, limit), count, more: ids.length > limit };
}

// Whether one contact matches a checked search, in memory (a preview's
// stand-in contacts). `fieldsOf` gives a plugin's field values for it;
// `entries` its timeline entries.
export function matchesSearch(
  spec: SearchSpec,
  c: { email: string | null; phone: string | null; tags: readonly string[]; createdAt: string },
  fieldsOf: (plugin: string) => Record<string, unknown>,
  entries: readonly { kind: string; source: string; at: string }[],
): boolean {
  if (!spec.tags.every((t) => c.tags.includes(t))) return false;
  if (spec.excludeTags.some((t) => c.tags.includes(t))) return false;
  if (spec.hasEmail !== undefined && spec.hasEmail !== !!c.email) return false;
  if (spec.hasPhone !== undefined && spec.hasPhone !== !!c.phone) return false;
  if (spec.createdAfter !== undefined && !(c.createdAt >= spec.createdAfter)) return false;
  if (spec.createdBefore !== undefined && !(c.createdAt <= spec.createdBefore)) return false;
  for (const f of spec.fields) {
    if (!f.decl) return false;
    const v = fieldsOf(f.plugin)[f.field];
    if (v === undefined || v === null) return false;
    const x = v as Scalar;
    if (f.is !== undefined && x !== f.is) return false;
    if (f.in !== undefined && !f.in.includes(x)) return false;
    const n = typeof x === "boolean" ? (x ? 1 : 0) : x;
    for (const r of f.range) {
      const ok = r.op === "gt" ? n > r.value : r.op === "gte" ? n >= r.value : r.op === "lt" ? n < r.value : n <= r.value;
      if (!ok) return false;
    }
  }
  if (spec.event) {
    const e = spec.event;
    const has = entries.some((t) => t.kind === e.kind && (e.source === undefined || t.source === e.source) && (e.since === undefined || t.at >= e.since));
    if (has === e.absent) return false;
  }
  return true;
}

