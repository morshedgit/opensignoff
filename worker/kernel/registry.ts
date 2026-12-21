// The list of installed plugins, kept in D1 as a read copy of what each
// PluginSupervisor holds. Supervisors are addressed by name only, so the
// kernel needs this list to show installed plugins and, later, to find event
// subscribers and crons. The supervisor writes it after every successful
// install or upgrade; the supervisor stays the source of truth.
import { bundleIcon } from "../../contract/v0/icon.ts";
import type { Bundle, Manifest } from "../../contract/v0/validate.ts";
import type { KernelEnv } from "./env.ts";
import { database } from "./schema.ts";

// `icon`: the content type of the bundle's icon (issue #270), or null.
export type RegistryEntry = { name: string; displayName: string; version: string; manifest: Manifest; installedAt: string; icon: string | null };

// The row a bundle gives (as register writes it), but its install time.
// Issue #425: a restore writes the row from the bundle, not from the backup.
export function registryFields(bundle: Bundle): { display_name: string; version: string; manifest: string; icon: string | null } {
  const manifest = JSON.parse(bundle["manifest.json"]) as Manifest & { displayName?: string };
  return { display_name: manifest.displayName ?? manifest.name, version: manifest.version, manifest: JSON.stringify(manifest), icon: bundleIcon(bundle)?.contentType ?? null };
}

export async function register(env: KernelEnv, manifest: Manifest, installedAt: string, icon: string | null = null): Promise<void> {
  const db = await database(env);
  const displayName = (manifest as Manifest & { displayName?: string }).displayName ?? manifest.name;
  await db
    .prepare(
      "INSERT INTO plugins (name, display_name, version, manifest, installed_at, icon) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (name) DO UPDATE SET display_name = excluded.display_name, version = excluded.version, manifest = excluded.manifest, installed_at = excluded.installed_at, icon = excluded.icon",
    )
    .bind(manifest.name, displayName, manifest.version, JSON.stringify(manifest), installedAt, icon)
    .run();
}

export async function installedPlugins(env: KernelEnv): Promise<RegistryEntry[]> {
  const db = await database(env);
  const rows = (await db.prepare("SELECT * FROM plugins ORDER BY name").all<{ name: string; display_name: string; version: string; manifest: string; installed_at: string; icon: string | null }>()).results;
  return rows.map((r) => ({ name: r.name, displayName: r.display_name, version: r.version, manifest: JSON.parse(r.manifest) as Manifest, installedAt: r.installed_at, icon: r.icon ?? null }));
}

export async function registryEntry(env: KernelEnv, name: string): Promise<RegistryEntry | null> {
  return (await installedPlugins(env)).find((p) => p.name === name) ?? null;
}

// Issue #166: an uninstalled plugin leaves the list, so no event reaches it,
// no cron runs it and the shell and MCP no longer show it.
export async function unregister(env: KernelEnv, name: string): Promise<void> {
  const db = await database(env);
  await db.prepare("DELETE FROM plugins WHERE name = ?").bind(name).run();
}

// How long an uninstalled plugin's database is kept before the supervisor's
// alarm deletes it, unless the Owner deletes it sooner or a reinstall takes it
// over (issue #166). Working assumption: the same 30 days as an unanswered
// sign-off.
export const KEEP_DATA_DAYS = 30;

export type KeptDataEntry = { name: string; displayName: string; version: string; uninstalledAt: string; deleteAfter: string; uninstalledBy: string };

// The read copy of which supervisors hold a kept database. The supervisor
// stays the source of truth (`keptData()`); this list is what the shell shows.
export async function recordKeptData(env: KernelEnv, e: KeptDataEntry): Promise<void> {
  const db = await database(env);
  await db
    .prepare(
      "INSERT INTO kept_plugin_data (name, display_name, version, uninstalled_at, delete_after, uninstalled_by) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (name) DO UPDATE SET display_name = excluded.display_name, version = excluded.version, uninstalled_at = excluded.uninstalled_at, delete_after = excluded.delete_after, uninstalled_by = excluded.uninstalled_by",
    )
    .bind(e.name, e.displayName, e.version, e.uninstalledAt, e.deleteAfter, e.uninstalledBy)
    .run();
}

export async function forgetKeptData(env: KernelEnv, name: string): Promise<void> {
  const db = await database(env);
  await db.prepare("DELETE FROM kept_plugin_data WHERE name = ?").bind(name).run();
}

export async function keptPluginData(env: KernelEnv): Promise<KeptDataEntry[]> {
  const db = await database(env);
  const rows = (await db.prepare("SELECT * FROM kept_plugin_data ORDER BY name").all<{ name: string; display_name: string; version: string; uninstalled_at: string; delete_after: string; uninstalled_by: string }>()).results;
  return rows.map((r) => ({ name: r.name, displayName: r.display_name, version: r.version, uninstalledAt: r.uninstalled_at, deleteAfter: r.delete_after, uninstalledBy: r.uninstalled_by }));
}
