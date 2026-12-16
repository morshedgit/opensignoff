// The store's tables (docs/store.md section 2): `things` holds every thing of
// every kind, `thing_links` the ids its link fields hold. Only this module
// reads or writes them; what a kind means is in kinds.ts and things.ts.
import type { KernelEnv } from "./env.ts";
import { MAX_PER_KIND } from "./kinds.ts";
import { database } from "./schema.ts";

export type Thing = {
  id: string;
  kind: string;
  // "core" for a thing people or the kernel made, else the plugin's name.
  owner: string;
  name: string;
  data: Record<string, unknown>;
  createdBy: string | null;
  createdAt: string;
  updatedBy: string | null;
  updatedAt: string;
  revision: number;
};

type Row = { id: string; kind: string; owner: string; name: string; data: string; created_by: string | null; created_at: string; updated_by: string | null; updated_at: string; revision: number };

// JSON nulls (from the migration's json_object) read as absent.
function dataOf(text: string): Record<string, unknown> {
  const d = JSON.parse(text) as Record<string, unknown>;
  for (const k of Object.keys(d)) if (d[k] === null) delete d[k];
  return d;
}
const toThing = (r: Row): Thing => ({ id: r.id, kind: r.kind, owner: r.owner, name: r.name, data: dataOf(r.data), createdBy: r.created_by, createdAt: r.created_at, updatedBy: r.updated_by, updatedAt: r.updated_at, revision: r.revision });

export class StoreFull extends Error {}
export class StoreChanged extends Error {}

export async function getThing(env: Pick<KernelEnv, "DB">, id: unknown, kind?: string): Promise<Thing | null> {
  if (typeof id !== "string" || id === "" || id.length > 100) return null;
  const db = await database(env);
  const r = await db.prepare("SELECT * FROM things WHERE id = ?").bind(id).first<Row>();
  if (!r || (kind !== undefined && r.kind !== kind)) return null;
  return toThing(r);
}

export async function getThings(env: Pick<KernelEnv, "DB">, ids: readonly string[]): Promise<Thing[]> {
  if (ids.length === 0) return [];
  const db = await database(env);
  return (await db.prepare("SELECT * FROM things WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)).all<Row>()).results.map(toThing);
}

// What is wrong with a plugin's STORE.list options, or null. `where`: up to
// 5 data properties, each equal to a text, a number or true or false;
// `linkedTo`: the id of a thing one of its link fields holds. A filter the
// kernel cannot apply is refused, never dropped, so a list is never wider
// than asked. Shared with the preview's STORE.list (preview.ts).
export const WHERE_MAX = 5;
export function listOptionsProblem(o: unknown): string | null {
  if (o === undefined || o === null) return null;
  if (typeof o !== "object" || Array.isArray(o)) return "options must be an object";
  const x = o as Record<string, unknown>;
  for (const k of Object.keys(x)) if (!["text", "where", "linkedTo", "after", "limit"].includes(k)) return `unknown list option ${k}; use text, where, linkedTo, after or limit`;
  if (x.text !== undefined && (typeof x.text !== "string" || x.text.length > 200)) return "text must be text of at most 200 characters";
  if (x.after !== undefined && (typeof x.after !== "string" || x.after.length > 200)) return "after must be the next value of the page before";
  if (x.limit !== undefined && (!Number.isInteger(x.limit) || (x.limit as number) < 1 || (x.limit as number) > 100)) return "limit must be a whole number from 1 to 100";
  if (x.where !== undefined) {
    if (!x.where || typeof x.where !== "object" || Array.isArray(x.where)) return "where must be an object of data properties and values";
    const entries = Object.entries(x.where);
    if (entries.length < 1 || entries.length > WHERE_MAX) return `where names 1 to ${WHERE_MAX} data properties`;
    for (const [k, v] of entries) {
      if (!/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(k)) return `where: ${k} is not a data property name`;
      if (typeof v !== "string" && typeof v !== "boolean" && !(typeof v === "number" && Number.isFinite(v))) return `where.${k} must be a text, a number or true or false`;
    }
  }
  if (x.linkedTo !== undefined && (typeof x.linkedTo !== "string" || x.linkedTo === "" || x.linkedTo.length > 100)) return "linkedTo must be the id of a thing";
  return null;
}

export type ListOptions = { owner?: string; text?: string; where?: Record<string, string | number | boolean>; linkedTo?: string; after?: string; limit?: number; order?: "name" | "updated" };

// The things of a kind. `after` pages by id in name order, or by the change
// time in "updated" order (newest first; `after` is then "<updated_at>|<id>").
export async function listThings(env: Pick<KernelEnv, "DB">, kind: string, o: ListOptions = {}): Promise<{ things: Thing[]; next: string | null }> {
  const db = await database(env);
  const limit = Math.max(1, Math.min(o.limit ?? MAX_PER_KIND, MAX_PER_KIND));
  const where = ["kind = ?"];
  const binds: unknown[] = [kind];
  if (o.owner !== undefined) {
    where.push("owner = ?");
    binds.push(o.owner);
  }
  if (o.text) {
    where.push("name LIKE ? ESCAPE '\\'");
    binds.push(`%${o.text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  }
  // listOptionsProblem checked a plugin's options; the name is checked again
  // here because it goes into the SQL text.
  for (const [k, v] of Object.entries(o.where ?? {})) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(k)) throw new Error(`where: ${k} is not a data property name`);
    where.push(`json_extract(data, '$.${k}') = ?`);
    binds.push(typeof v === "boolean" ? (v ? 1 : 0) : v);
  }
  if (o.linkedTo !== undefined) {
    where.push("EXISTS (SELECT 1 FROM thing_links l WHERE l.from_id = things.id AND l.to_id = ?)");
    binds.push(o.linkedTo);
  }
  let order = "name, id";
  if (o.order === "updated") {
    order = "updated_at DESC, id DESC";
    if (o.after) {
      const [at, id] = o.after.split("|");
      where.push("(updated_at < ? OR (updated_at = ? AND id < ?))");
      binds.push(at, at, id ?? "");
    }
  } else if (o.after) {
    where.push("id > ?");
    binds.push(o.after);
    order = "id";
  }
  const rows = (await db.prepare(`SELECT * FROM things WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ?`).bind(...binds, limit + 1).all<Row>()).results;
  const things = rows.slice(0, limit).map(toThing);
  const last = things[things.length - 1];
  const next = rows.length > limit && last ? (o.order === "updated" ? `${last.updatedAt}|${last.id}` : last.id) : null;
  return { things, next };
}

const linkStatements = (db: D1Database, id: string, links: { field: string; to: string }[]) => [
  db.prepare("DELETE FROM thing_links WHERE from_id = ?").bind(id),
  ...(links.length ? [db.prepare("INSERT OR IGNORE INTO thing_links (from_id, field, to_id) SELECT ?, json_extract(value, '$.f'), json_extract(value, '$.t') FROM json_each(?)").bind(id, JSON.stringify(links.map((l) => ({ f: l.field, t: l.to }))))] : []),
];

// Inserts a checked thing. The cap is checked inside the insert, so two
// writers cannot both take the last place: at most MAX_PER_KIND per kind.
export async function insertThing(
  env: Pick<KernelEnv, "DB">,
  t: { id?: string; kind: string; owner: string; name: string; data: Record<string, unknown>; by: string | null; links: { field: string; to: string }[] },
  o: { kindCap?: number } = {},
): Promise<Thing> {
  const db = await database(env);
  const id = t.id ?? crypto.randomUUID();
  const now = new Date().toISOString();
  const [r] = await db.batch([
    db
      .prepare(
        `INSERT INTO things (id, kind, owner, name, data, created_by, created_at, updated_by, updated_at, revision)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 1 WHERE (SELECT COUNT(*) FROM things WHERE kind = ?) < ?`,
      )
      .bind(id, t.kind, t.owner, t.name.trim(), JSON.stringify(t.data), t.by, now, t.by, now, t.kind, o.kindCap ?? MAX_PER_KIND),
    // Removed again below if the insert was refused.
    ...linkStatements(db, id, t.links),
  ]);
  if ((r.meta.changes ?? 0) === 0) {
    await db.prepare("DELETE FROM thing_links WHERE from_id = ? AND NOT EXISTS (SELECT 1 FROM things WHERE id = ?)").bind(id, id).run();
    throw new StoreFull(`there is no room for another ${t.kind}`);
  }
  return (await getThing(env, id))!;
}

// Replaces a thing's name and data. With `revision`, only if it is still
// that revision (StoreChanged otherwise).
export async function updateThing(env: Pick<KernelEnv, "DB">, id: string, t: { name: string; data: Record<string, unknown>; by: string | null; links: { field: string; to: string }[]; revision?: number }): Promise<Thing> {
  const db = await database(env);
  const now = new Date().toISOString();
  const [r] = await db.batch([
    db.prepare("UPDATE things SET name = ?, data = ?, updated_by = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND (? IS NULL OR revision = ?)").bind(t.name.trim(), JSON.stringify(t.data), t.by, now, id, t.revision ?? null, t.revision ?? null),
    ...linkStatements(db, id, t.links),
  ]);
  if ((r.meta.changes ?? 0) === 0) throw new StoreChanged("this thing changed since it was read; read it again");
  return (await getThing(env, id))!;
}

export async function deleteThing(env: Pick<KernelEnv, "DB">, id: string, o: { kind?: string; owner?: string } = {}): Promise<boolean> {
  const db = await database(env);
  const [r] = await db.batch([
    db.prepare("DELETE FROM things WHERE id = ? AND (? IS NULL OR kind = ?) AND (? IS NULL OR owner = ?)").bind(id, o.kind ?? null, o.kind ?? null, o.owner ?? null, o.owner ?? null),
    db.prepare("DELETE FROM thing_links WHERE from_id = ? AND NOT EXISTS (SELECT 1 FROM things WHERE id = ?)").bind(id, id),
  ]);
  return (r.meta.changes ?? 0) > 0;
}

// What links to a thing: [{ id, kind, field }].
export async function linkedFrom(env: Pick<KernelEnv, "DB">, id: string): Promise<{ id: string; kind: string; name: string; field: string }[]> {
  const db = await database(env);
  return (await db.prepare("SELECT t.id AS id, t.kind AS kind, t.name AS name, l.field AS field FROM thing_links l JOIN things t ON t.id = l.from_id WHERE l.to_id = ? ORDER BY t.kind, t.name LIMIT 100").bind(id).all<{ id: string; kind: string; name: string; field: string }>()).results;
}

// The things whose data holds `text` anywhere (an image field's file id, or a
// file's address in an html field), newest change first: for a file's
// "where it is used" (issue #288, media-use.ts).
export async function thingsHolding(env: Pick<KernelEnv, "DB">, text: string, limit = 20): Promise<{ id: string; kind: string; owner: string; name: string }[]> {
  const db = await database(env);
  return (await db.prepare("SELECT id, kind, owner, name FROM things WHERE instr(data, ?) > 0 ORDER BY updated_at DESC, id DESC LIMIT ?").bind(text, limit).all<{ id: string; kind: string; owner: string; name: string }>()).results;
}

// A plugin's things and the values of its fields on other things, when its
// data is deleted (supervisor #purge) or a clean install starts.
export async function deleteOwnerThings(env: Pick<KernelEnv, "DB">, plugin: string): Promise<number> {
  const db = await database(env);
  const prefix = `${plugin}.`;
  const r = await db.batch([
    db.prepare("DELETE FROM thing_links WHERE from_id IN (SELECT id FROM things WHERE owner = ?) OR field LIKE ? ESCAPE '\\'").bind(plugin, `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`),
    db.prepare("DELETE FROM things WHERE owner = ?").bind(plugin),
  ]);
  // The plugin's own fields on things it does not own.
  const rows = (await db.prepare("SELECT id, data FROM things WHERE instr(data, ?) > 0").bind(`"${prefix}`).all<{ id: string; data: string }>()).results;
  for (const row of rows) {
    const d = JSON.parse(row.data) as Record<string, unknown>;
    let changed = false;
    for (const k of Object.keys(d)) if (k.startsWith(prefix)) {
      delete d[k];
      changed = true;
    }
    if (changed) await db.prepare("UPDATE things SET data = ? WHERE id = ?").bind(JSON.stringify(d), row.id).run();
  }
  return r[1].meta.changes ?? 0;
}

// Every thing of a plugin's kinds ("<plugin>.<kind>"), with its links: the
// plugin's data goes with it.
export async function deletePluginThings(env: Pick<KernelEnv, "DB">, plugin: string): Promise<number> {
  const db = await database(env);
  const prefix = `${plugin}.`;
  const [, r] = await db.batch([
    db.prepare("DELETE FROM thing_links WHERE from_id IN (SELECT id FROM things WHERE substr(kind, 1, ?) = ?)").bind(prefix.length, prefix),
    db.prepare("DELETE FROM things WHERE substr(kind, 1, ?) = ?").bind(prefix.length, prefix),
  ]);
  return r.meta.changes ?? 0;
}
