// File fields declared by plugins (issue #295, added since contract 0.7;
// docs/kernel.md section 27), modelled on contact fields (contact-fields.ts).
// A plugin lists the details it keeps on files in manifest.media.fields
// (alt text, tags, a folder); the Owner sees them at install. The kernel
// stores the values (file_field_values, and one row per tag in
// file_field_tags), shows them on the file's details in Media under the
// plugin's name, lets people edit them there, and searches and filters
// Media by them. The plugin reads and writes only its own fields, through
// MEDIA.getFileFields and MEDIA.setFileFields (scope media.fields).
//
// The rules, as for contact fields:
// - A value is read only while its plugin is installed, declares the field
//   with the same type, and the value still fits the declaration.
// - An upgrade or rollback deletes nothing; a fresh install, or a reinstall
//   that starts clean, first deletes every value left under the name; the
//   values go with the plugin's kept data.
// - Deleting a file deletes its values (ON DELETE CASCADE, schema.ts).
import { effectiveScopes, fileFieldProblem, type FileFieldDecl, type FileFieldValue, type Manifest } from "../../contract/v0/validate.ts";
import type { KernelEnv } from "./env.ts";
import { FILE_ID, MediaInputError } from "./media.ts";
import { installedPlugins, type RegistryEntry } from "./registry.ts";
import { database } from "./schema.ts";

const bad = (message: string, status: MediaInputError["status"] = 400, code = "input.invalid"): never => {
  throw new MediaInputError(message, status, code);
};

type ValueRow = { file_id: string; plugin: string; field: string; type: string; text_value: string | null; num_value: number | null; updated_by: string | null; updated_at: string };

// A plugin's file fields, only while it holds media.fields.
export const declaredFileFields = (m: Pick<Manifest, "media" | "scopes"> | null | undefined): FileFieldDecl[] => (m && effectiveScopes(m.scopes).includes("media.fields") ? (m.media?.fields ?? []) : []);

// The stored columns of a value that already passed fileFieldProblem.
function columns(decl: FileFieldDecl, value: FileFieldValue): { text: string | null; num: number | null; tags: string[] } {
  if (decl.type === "number") return { text: null, num: value as number, tags: [] };
  if (decl.type === "boolean") return { text: null, num: value ? 1 : 0, tags: [] };
  if (decl.type === "tags") return { text: JSON.stringify(value), num: null, tags: value as string[] };
  return { text: value as string, num: null, tags: [] };
}

// The value of a stored row under the installed declaration, or undefined
// when it does not fit it any more.
function valueOf(decl: FileFieldDecl | undefined, r: ValueRow): FileFieldValue | undefined {
  if (!decl || decl.type !== r.type) return undefined;
  let v: unknown;
  if (decl.type === "number") v = r.num_value;
  else if (decl.type === "boolean") v = r.num_value === null ? null : r.num_value !== 0;
  else if (decl.type === "tags") {
    try {
      v = JSON.parse(r.text_value ?? "null");
    } catch {
      return undefined;
    }
  } else v = r.text_value;
  return v !== null && fileFieldProblem(decl, v) === null ? (v as FileFieldValue) : undefined;
}

async function fileExists(env: KernelEnv, fileId: string): Promise<boolean> {
  if (!FILE_ID.test(fileId)) return false;
  const db = await database(env);
  return (await db.prepare("SELECT 1 FROM files WHERE id = ?").bind(fileId).first()) !== null;
}

async function ownValues(env: KernelEnv, plugin: string, decls: readonly FileFieldDecl[], fileId: string): Promise<Record<string, FileFieldValue>> {
  const db = await database(env);
  const byName = new Map(decls.map((d) => [d.name, d]));
  const rows = (await db.prepare("SELECT * FROM file_field_values WHERE file_id = ? AND plugin = ? ORDER BY field").bind(fileId, plugin).all<ValueRow>()).results;
  const out: Record<string, FileFieldValue> = {};
  for (const r of rows) {
    const v = valueOf(byName.get(r.field), r);
    if (v !== undefined) out[r.field] = v;
  }
  return out;
}

// MEDIA.getFileFields: the plugin's own values, by field name; null when
// there is no such file.
export async function getOwnFileFields(env: KernelEnv, manifest: Manifest, fileId: unknown): Promise<Record<string, FileFieldValue> | null> {
  if (typeof fileId !== "string") return bad("fileId must be a string");
  if (!(await fileExists(env, fileId))) return null;
  return ownValues(env, manifest.name, declaredFileFields(manifest), fileId);
}

// MEDIA.setFileFields, and a person saving the plugin's fields in Media
// (`by`: their user id; null for the plugin). All or nothing; `null`
// clears a field.
export async function setFileFields(env: KernelEnv, manifest: Manifest, fileId: unknown, values: unknown, by: string | null): Promise<Record<string, FileFieldValue>> {
  if (typeof fileId !== "string") return bad("fileId must be a string");
  if (!values || typeof values !== "object" || Array.isArray(values)) return bad("values must be an object of field names to values");
  const decls = new Map(declaredFileFields(manifest).map((d) => [d.name, d]));
  const entries = Object.entries(values as Record<string, unknown>);
  if (entries.length === 0) return bad("values names no field");
  for (const [name, v] of entries) {
    const decl = decls.get(name);
    if (!decl) bad(`${name} is not one of the file fields ${manifest.name} declares (${[...decls.keys()].join(", ") || "none"})`);
    if (v !== null) {
      const problem = fileFieldProblem(decl!, v);
      if (problem) bad(problem);
    }
  }
  if (!(await fileExists(env, fileId))) return bad("No such file.", 404, "file.unknown");
  const db = await database(env);
  const before = await ownValues(env, manifest.name, [...decls.values()], fileId);
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const changed = entries.filter(([name, v]) => (v === null ? name in before : !same(before[name], v))).map(([name]) => name);
  if (changed.length === 0) return before;
  const now = new Date().toISOString();
  const stmts: D1PreparedStatement[] = [];
  for (const name of changed) {
    stmts.push(db.prepare("DELETE FROM file_field_tags WHERE file_id = ? AND plugin = ? AND field = ?").bind(fileId, manifest.name, name));
    const v = (values as Record<string, FileFieldValue | null>)[name];
    if (v === null) {
      stmts.push(db.prepare("DELETE FROM file_field_values WHERE file_id = ? AND plugin = ? AND field = ?").bind(fileId, manifest.name, name));
      continue;
    }
    const decl = decls.get(name)!;
    const c = columns(decl, v);
    stmts.push(
      db
        .prepare(
          "INSERT INTO file_field_values (file_id, plugin, field, type, text_value, num_value, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (file_id, plugin, field) DO UPDATE SET type = excluded.type, text_value = excluded.text_value, num_value = excluded.num_value, updated_by = excluded.updated_by, updated_at = excluded.updated_at",
        )
        .bind(fileId, manifest.name, name, decl.type, c.text, c.num, by, now),
    );
    for (const tag of c.tags) stmts.push(db.prepare("INSERT INTO file_field_tags (file_id, plugin, field, tag) VALUES (?, ?, ?, ?)").bind(fileId, manifest.name, name, tag));
  }
  // A file deleted since the check: the inserts fail on the foreign key and
  // nothing is written.
  try {
    await db.batch(stmts);
  } catch (err) {
    if (!(await fileExists(env, fileId))) return bad("No such file.", 404, "file.unknown");
    throw err;
  }
  return ownValues(env, manifest.name, [...decls.values()], fileId);
}

// What the file's details in Media show: each installed plugin that keeps
// file fields, with every field it declares and the value it holds (null:
// none). Titles, names and values are the plugin's text: the app shows them
// as text.
export type FileFieldView = FileFieldDecl & { value: FileFieldValue | null; updatedAt: string | null };
export type PluginFileFields = { plugin: string; displayName: string; fields: FileFieldView[] };

export async function fileFieldsView(env: KernelEnv, fileId: string, installed?: RegistryEntry[]): Promise<PluginFileFields[]> {
  const keepers = (installed ?? (await installedPlugins(env))).filter((p) => declaredFileFields(p.manifest).length > 0);
  if (keepers.length === 0) return [];
  const db = await database(env);
  const rows = (await db.prepare("SELECT * FROM file_field_values WHERE file_id = ?").bind(fileId).all<ValueRow>()).results;
  return keepers.map((p) => ({
    plugin: p.name,
    displayName: p.displayName,
    fields: declaredFileFields(p.manifest).map((d) => {
      const r = rows.find((x) => x.plugin === p.name && x.field === d.name);
      const v = r ? valueOf(d, r) : undefined;
      return { ...d, value: v ?? null, updatedAt: v !== undefined ? r!.updated_at : null };
    }),
  }));
}

// The filters Media's filter bar offers (issue #295): each choice field with
// its options, and each tags field with the tags in use (the 50 most used).
export type FileFilter = { plugin: string; displayName: string; field: string; title: string; type: "choice" | "tags"; values: string[] };
export async function fileFilters(env: KernelEnv, installed?: RegistryEntry[]): Promise<FileFilter[]> {
  const out: FileFilter[] = [];
  const db = await database(env);
  for (const p of installed ?? (await installedPlugins(env))) {
    for (const d of declaredFileFields(p.manifest)) {
      if (d.type === "choice") out.push({ plugin: p.name, displayName: p.displayName, field: d.name, title: d.title, type: "choice", values: d.options ?? [] });
      if (d.type === "tags") {
        // The 50 tags most files hold, from the counts the triggers keep
        // (schema 0044_file_fields), read through their index.
        const tags = (await db.prepare("SELECT tag FROM file_tag_counts WHERE plugin = ? AND field = ? ORDER BY n DESC, tag LIMIT 50").bind(p.name, d.name).all<{ tag: string }>()).results.map((r) => r.tag);
        out.push({ plugin: p.name, displayName: p.displayName, field: d.name, title: d.title, type: "tags", values: tags.sort() });
      }
    }
  }
  return out;
}

// The conditions the app's file list adds (media.ts listFiles, `app`): a
// search over the names also matches the text of every installed plugin's
// file fields, and each filter `<plugin>.<field>` = value keeps the files
// whose choice field holds that value or whose tags field holds that tag.
// Only fields still declared with the same type count. A plugin's own
// MEDIA.list never gets these, so it learns nothing of another plugin's
// fields.
export type FileFieldQuery = { text?: string; filters?: Record<string, string> };
export async function fileFieldConditions(env: KernelEnv, q: FileFieldQuery): Promise<{ text: { sql: string; binds: unknown[] } | null; filters: { sql: string; binds: unknown[] }[] }> {
  const installed = await installedPlugins(env);
  const declared = new Map<string, FileFieldDecl>();
  for (const p of installed) for (const d of declaredFileFields(p.manifest)) declared.set(`${p.name}.${d.name}`, d);
  let text: { sql: string; binds: unknown[] } | null = null;
  if (q.text !== undefined) {
    // Text, longtext and choice values by their text; a tags value by its
    // tags (file_field_tags), never its JSON, so "[" or a quote matches
    // nothing it should not.
    const keys = [...declared].filter(([, d]) => ["text", "longtext", "choice"].includes(d.type)).map(([k, d]) => `${k}:${d.type}`);
    const tagKeys = [...declared].filter(([, d]) => d.type === "tags").map(([k]) => k);
    const parts: string[] = [];
    const binds: unknown[] = [];
    if (keys.length) {
      parts.push("EXISTS (SELECT 1 FROM file_field_values v WHERE v.file_id = f.id AND (v.plugin || '.' || v.field || ':' || v.type) IN (SELECT value FROM json_each(?)) AND instr(lower(v.text_value), lower(?)) > 0)");
      binds.push(JSON.stringify(keys), q.text);
    }
    if (tagKeys.length) {
      parts.push("EXISTS (SELECT 1 FROM file_field_tags t JOIN file_field_values v ON v.file_id = t.file_id AND v.plugin = t.plugin AND v.field = t.field WHERE t.file_id = f.id AND v.type = 'tags' AND (t.plugin || '.' || t.field) IN (SELECT value FROM json_each(?)) AND instr(lower(t.tag), lower(?)) > 0)");
      binds.push(JSON.stringify(tagKeys), q.text);
    }
    if (parts.length) text = { sql: `(${parts.join(" OR ")})`, binds };
  }
  const filters: { sql: string; binds: unknown[] }[] = [];
  const entries = Object.entries(q.filters ?? {});
  if (entries.length > 10) bad("at most 10 field filters");
  for (const [key, value] of entries) {
    const d = declared.get(key) ?? bad(`no installed plugin keeps the file field ${key}; name it as <plugin>.<field>`);
    const dot = key.indexOf(".");
    const [plugin, field] = [key.slice(0, dot), key.slice(dot + 1)];
    if (typeof value !== "string" || value.length < 1 || value.length > 80) bad(`${key}: the value must be text of 1 to 80 characters`);
    if (d.type === "choice") {
      if (!(d.options ?? []).includes(value)) bad(`${key}: ${value} is not one of its options`);
      filters.push({ sql: "EXISTS (SELECT 1 FROM file_field_values v WHERE v.file_id = f.id AND v.plugin = ? AND v.field = ? AND v.type = 'choice' AND v.text_value = ?)", binds: [plugin, field, value] });
    } else if (d.type === "tags") {
      filters.push({ sql: "EXISTS (SELECT 1 FROM file_field_tags t JOIN file_field_values v ON v.file_id = t.file_id AND v.plugin = t.plugin AND v.field = t.field WHERE t.file_id = f.id AND t.plugin = ? AND t.field = ? AND t.tag = ? AND v.type = 'tags')", binds: [plugin, field, value] });
    } else bad(`${key} is a ${d.type} field; Media filters by choice and tags fields`);
  }
  return { text, filters };
}

// Before a first install, or a reinstall that does not restore kept data:
// nothing of an earlier plugin under this name may stay.
export const clearLeftoverFileFields = (env: KernelEnv, plugin: string): Promise<number> => deleteFileFieldValuesOf(env, plugin);

// Every value a plugin name holds: its data was deleted (issue #166).
export async function deleteFileFieldValuesOf(env: KernelEnv, plugin: string): Promise<number> {
  const db = await database(env);
  const [, r] = await db.batch([db.prepare("DELETE FROM file_field_tags WHERE plugin = ?").bind(plugin), db.prepare("DELETE FROM file_field_values WHERE plugin = ?").bind(plugin)]);
  return r.meta.changes ?? 0;
}
