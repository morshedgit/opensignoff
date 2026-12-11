// Contact fields declared by plugins (issue #168, contract 0.4; docs/kernel.md
// section 22). A plugin lists the details it keeps on contacts in
// manifest.contactFields; the Owner sees them at install. The kernel stores
// the values (contact_field_values, migration 0021_contact_fields) so that
// segments (#158) and templates (#159) can use them without asking the
// plugin, and shows them on the contact. The plugin reads and writes only its
// own fields, through CRM.getContactFields and CRM.setContactFields
// (crm.fields.write). Storage, editors and UI for anything richer stay in the
// plugin (CLAUDE.md section 7, 2026-12-11: the smallest hook).
//
// The rules:
// - A value is read only while its plugin is installed, declares the field
//   with the same type, and the value still fits the declaration. So a
//   retyped field or a failed cleanup never shows a stale value.
// - An install, upgrade or rollback deletes the values that no longer fit:
//   fields the manifest no longer declares, a changed type, a choice no
//   longer among the options (syncContactFields). A fresh install, or a
//   reinstall that starts clean, first deletes every value left under the
//   name.
// - Uninstalling keeps the values with the plugin's kept database (issue
//   #166), unseen while it is uninstalled; they are deleted with that
//   database (uninstall with deleteData, the Owner's delete, the alarm, a
//   clean reinstall) and come back with a restore.
// - Deleting a contact on request deletes its values (deletion.ts).
import { contactFieldProblem, type ContactFieldDecl, type ContactFieldValue, type Manifest } from "../../contract/v0/validate.ts";
import { CrmInputError, isPlainObject } from "./crm.ts";
import type { KernelEnv } from "./env.ts";
import { emitCoreEvent, type Cause } from "./events.ts";
import { installedPlugins } from "./registry.ts";
import { database } from "./schema.ts";

const bad = (message: string): never => {
  throw new CrmInputError(message);
};

type ValueRow = { contact_id: string; plugin: string; field: string; type: string; text_value: string | null; num_value: number | null; updated_at: string };

export const declaredFields = (m: Pick<Manifest, "contactFields"> | null | undefined): ContactFieldDecl[] => m?.contactFields ?? [];

// The stored columns of a value that already passed contactFieldProblem.
function columns(decl: ContactFieldDecl, value: ContactFieldValue): { text: string | null; num: number | null } {
  if (decl.type === "number") return { text: null, num: value as number };
  if (decl.type === "boolean") return { text: null, num: value ? 1 : 0 };
  return { text: value as string, num: null };
}

// The value of a stored row under the installed declaration, or undefined
// when it does not fit it any more.
function valueOf(decl: ContactFieldDecl | undefined, r: ValueRow): ContactFieldValue | undefined {
  if (!decl || decl.type !== r.type) return undefined;
  const v: ContactFieldValue | null = decl.type === "number" ? r.num_value : decl.type === "boolean" ? (r.num_value === null ? null : r.num_value !== 0) : r.text_value;
  return v !== null && contactFieldProblem(decl, v) === null ? v : undefined;
}

async function contactExists(env: KernelEnv, contactId: string): Promise<boolean> {
  const db = await database(env);
  return (await db.prepare("SELECT 1 FROM contacts WHERE id = ?").bind(contactId).first()) !== null;
}

// CRM.getContactFields: the plugin's own values, by field name.
export async function getOwnFields(env: KernelEnv, manifest: Manifest, contactId: unknown): Promise<Record<string, ContactFieldValue> | null> {
  if (typeof contactId !== "string") return bad("contactId must be a string");
  if (!(await contactExists(env, contactId))) return null;
  return ownValues(env, manifest, contactId);
}

async function ownValues(env: KernelEnv, manifest: Manifest, contactId: string): Promise<Record<string, ContactFieldValue>> {
  const db = await database(env);
  const decls = new Map(declaredFields(manifest).map((d) => [d.name, d]));
  const rows = (await db.prepare("SELECT * FROM contact_field_values WHERE contact_id = ? AND plugin = ? ORDER BY field").bind(contactId, manifest.name).all<ValueRow>()).results;
  const out: Record<string, ContactFieldValue> = {};
  for (const r of rows) {
    const v = valueOf(decls.get(r.field), r);
    if (v !== undefined) out[r.field] = v;
  }
  return out;
}

// CRM.setContactFields: all or nothing. `null` clears a field. The contact's
// updated_at moves and crm.contact.updated names the changed fields
// ("<plugin>.<field>"), never their values.
export async function setOwnFields(env: KernelEnv, manifest: Manifest, contactId: unknown, values: unknown, cause: Cause | null = null): Promise<Record<string, ContactFieldValue>> {
  if (typeof contactId !== "string") return bad("contactId must be a string");
  if (!isPlainObject(values)) return bad("values must be an object of field names to values");
  const decls = new Map(declaredFields(manifest).map((d) => [d.name, d]));
  const entries = Object.entries(values);
  if (entries.length === 0) return bad("values names no field");
  for (const [name, v] of entries) {
    const decl = decls.get(name);
    if (!decl) bad(`${name} is not one of the contact fields this plugin declares (${[...decls.keys()].join(", ") || "none"})`);
    if (v !== null) {
      const problem = contactFieldProblem(decl!, v);
      if (problem) bad(problem);
    }
  }
  if (!(await contactExists(env, contactId))) return bad(`contact ${contactId} does not exist`);
  const db = await database(env);
  const before = await ownValues(env, manifest, contactId);
  const changed = entries.filter(([name, v]) => (v === null ? name in before : before[name] !== v)).map(([name]) => name);
  if (changed.length === 0) return before;
  const now = new Date().toISOString();
  const stmts = changed.map((name) => {
    const v = (values as Record<string, ContactFieldValue | null>)[name];
    if (v === null) return db.prepare("DELETE FROM contact_field_values WHERE contact_id = ? AND plugin = ? AND field = ?").bind(contactId, manifest.name, name);
    const decl = decls.get(name)!;
    const c = columns(decl, v);
    return db
      .prepare(
        "INSERT INTO contact_field_values (contact_id, plugin, field, type, text_value, num_value, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (contact_id, plugin, field) DO UPDATE SET type = excluded.type, text_value = excluded.text_value, num_value = excluded.num_value, updated_at = excluded.updated_at",
      )
      .bind(contactId, manifest.name, name, decl.type, c.text, c.num, now);
  });
  // A contact deleted since the check: the insert fails on its foreign key
  // and nothing is written.
  await db.batch([...stmts, db.prepare("UPDATE contacts SET updated_at = ? WHERE id = ?").bind(now, contactId)]);
  await emitCoreEvent(env, "crm.contact.updated", { contactId, by: manifest.name, fields: changed.map((n) => `${manifest.name}.${n}`) }, manifest.name, cause);
  return ownValues(env, manifest, contactId);
}

// What the contact view (shell and MCP) shows: every installed plugin's
// values on each contact, in plugin and declaration order. Titles, display
// names and values are the plugin's text, so they leave the kernel wrapped
// (contract section 8): the shell shows them as text, MCP as data.
export type ContactFieldView = { plugin: string; displayName: string; name: string; title: string; type: ContactFieldDecl["type"]; value: ContactFieldValue; updatedAt: string };

export async function contactFieldsViews(env: KernelEnv, contactIds: readonly string[]): Promise<Map<string, ContactFieldView[]>> {
  const out = new Map<string, ContactFieldView[]>(contactIds.map((id) => [id, []]));
  if (contactIds.length === 0) return out;
  const db = await database(env);
  const rows: ValueRow[] = [];
  // Within D1's 100 bound values per statement.
  for (let i = 0; i < contactIds.length; i += 90) {
    const ids = contactIds.slice(i, i + 90);
    rows.push(...(await db.prepare(`SELECT * FROM contact_field_values WHERE contact_id IN (${ids.map(() => "?").join(", ")})`).bind(...ids).all<ValueRow>()).results);
  }
  if (rows.length === 0) return out;
  const installed = await installedPlugins(env);
  for (const id of contactIds) {
    const mine = rows.filter((r) => r.contact_id === id);
    for (const p of installed) {
      for (const decl of declaredFields(p.manifest)) {
        const r = mine.find((x) => x.plugin === p.name && x.field === decl.name);
        const v = r ? valueOf(decl, r) : undefined;
        if (r && v !== undefined) out.get(id)!.push({ plugin: p.name, displayName: p.displayName, name: decl.name, title: decl.title, type: decl.type, value: v, updatedAt: r.updated_at });
      }
    }
  }
  return out;
}

export async function contactFieldsView(env: KernelEnv, contactId: string): Promise<ContactFieldView[]> {
  return (await contactFieldsViews(env, [contactId])).get(contactId) ?? [];
}

export const wrapFieldView = (f: ContactFieldView) => ({
  plugin: f.plugin,
  displayName: { kind: "untrusted_text" as const, text: f.displayName, source: "plugin" as const },
  name: f.name,
  title: { kind: "untrusted_text" as const, text: f.title, source: "plugin" as const },
  type: f.type,
  value: { kind: "untrusted_data" as const, value: f.value, source: "plugin" as const },
  updatedAt: f.updatedAt,
});

// For templates (#159): the contact's readable values by "<plugin>.<field>".
export async function contactFieldValues(env: KernelEnv, contactId: string): Promise<Record<string, ContactFieldValue>> {
  return Object.fromEntries((await contactFieldsView(env, contactId)).map((f) => [`${f.plugin}.${f.name}`, f.value]));
}

// For templates (#159): `{{ contact.fields.<name> }}` in a plugin's message
// reads that plugin's own declared fields on the contact, as text: every
// declared name, null where there is no value. A boolean is "yes" or "no".
export const fieldText = (v: ContactFieldValue): string => (typeof v === "boolean" ? (v ? "yes" : "no") : String(v));
export async function templateFields(env: KernelEnv, manifest: Manifest, contactId: string): Promise<Record<string, string | null>> {
  const own = await ownValues(env, manifest, contactId);
  return Object.fromEntries(declaredFields(manifest).map((d) => [d.name, d.name in own ? fieldText(own[d.name]) : null]));
}

// For segments (#158): the ids of contacts whose field `key`
// ("<plugin>.<field>") equals `value`, through the index on (plugin, field,
// value). Only a field an installed plugin declares with a fitting value
// matches. Newest change first, at most `limit`.
export async function contactIdsWhereField(env: KernelEnv, key: string, value: ContactFieldValue, limit = 100): Promise<string[]> {
  const dot = key.indexOf(".");
  const plugin = key.slice(0, dot);
  const field = key.slice(dot + 1);
  const decl = dot > 0 ? declaredFields((await installedPlugins(env)).find((p) => p.name === plugin)?.manifest).find((d) => d.name === field) : undefined;
  if (!decl || contactFieldProblem(decl, value) !== null) return [];
  const db = await database(env);
  const c = columns(decl, value);
  const rows = (
    await db
      .prepare(`SELECT contact_id FROM contact_field_values WHERE plugin = ? AND field = ? AND type = ? AND ${c.num === null ? "text_value = ?" : "num_value = ?"} ORDER BY updated_at DESC LIMIT ?`)
      .bind(plugin, field, decl.type, c.num ?? c.text, limit)
      .all<{ contact_id: string }>()
  ).results;
  return rows.map((r) => r.contact_id);
}

// For segments (#158): the ids of contacts with `tag`, through contact_tags.
export async function contactIdsWithTag(env: KernelEnv, tag: string, limit = 100): Promise<string[]> {
  const db = await database(env);
  return (await db.prepare("SELECT contact_id FROM contact_tags WHERE tag = ? ORDER BY contact_id LIMIT ?").bind(tag, limit).all<{ contact_id: string }>()).results.map((r) => r.contact_id);
}

// After an install, upgrade or rollback: deletes the values of `manifest`'s
// plugin that its declaration no longer allows. `fresh`: nothing of an
// earlier install under this name may stay (a first install, or a reinstall
// that did not restore kept data). Returns how many values were deleted.
export async function syncContactFields(env: KernelEnv, manifest: Manifest, fresh: boolean): Promise<number> {
  if (fresh) return deleteFieldValuesOf(env, manifest.name);
  const db = await database(env);
  const decls = declaredFields(manifest);
  const marks = (n: number) => Array(n).fill("?").join(", ");
  const stmts = [
    // Fields the manifest no longer declares.
    db.prepare(`DELETE FROM contact_field_values WHERE plugin = ?${decls.length ? ` AND field NOT IN (${marks(decls.length)})` : ""}`).bind(manifest.name, ...decls.map((d) => d.name)),
    // A changed type.
    ...decls.map((d) => db.prepare("DELETE FROM contact_field_values WHERE plugin = ? AND field = ? AND type != ?").bind(manifest.name, d.name, d.type)),
    // A choice no longer among the options (at most 50 of them).
    ...decls.filter((d) => d.type === "choice").map((d) => db.prepare(`DELETE FROM contact_field_values WHERE plugin = ? AND field = ? AND text_value NOT IN (${marks(d.options!.length)})`).bind(manifest.name, d.name, ...d.options!)),
  ];
  return (await db.batch(stmts)).reduce((n, r) => n + (r.meta.changes ?? 0), 0);
}

// Every value a plugin name holds: its data was deleted (issue #166).
export async function deleteFieldValuesOf(env: KernelEnv, plugin: string): Promise<number> {
  const db = await database(env);
  const r = await db.prepare("DELETE FROM contact_field_values WHERE plugin = ?").bind(plugin).run();
  return r.meta.changes ?? 0;
}
