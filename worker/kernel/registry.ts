// The list of installed plugins, kept in D1 as a read copy of what each
// PluginSupervisor holds. Supervisors are addressed by name only, so the
// kernel needs this list to show installed plugins and, later, to find event
// subscribers and crons. The supervisor writes it after every successful
// install or upgrade; the supervisor stays the source of truth.
import type { Manifest } from "../../contract/v0/validate.ts";
import type { KernelEnv } from "./env.ts";
import { database } from "./schema.ts";

export type RegistryEntry = { name: string; displayName: string; version: string; manifest: Manifest; installedAt: string };

export async function register(env: KernelEnv, manifest: Manifest, installedAt: string): Promise<void> {
  const db = await database(env);
  const displayName = (manifest as Manifest & { displayName?: string }).displayName ?? manifest.name;
  await db
    .prepare(
      "INSERT INTO plugins (name, display_name, version, manifest, installed_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (name) DO UPDATE SET display_name = excluded.display_name, version = excluded.version, manifest = excluded.manifest, installed_at = excluded.installed_at",
    )
    .bind(manifest.name, displayName, manifest.version, JSON.stringify(manifest), installedAt)
    .run();
}

export async function installedPlugins(env: KernelEnv): Promise<RegistryEntry[]> {
  const db = await database(env);
  const rows = (await db.prepare("SELECT * FROM plugins ORDER BY name").all<{ name: string; display_name: string; version: string; manifest: string; installed_at: string }>()).results;
  return rows.map((r) => ({ name: r.name, displayName: r.display_name, version: r.version, manifest: JSON.parse(r.manifest) as Manifest, installedAt: r.installed_at }));
}

export async function registryEntry(env: KernelEnv, name: string): Promise<RegistryEntry | null> {
  return (await installedPlugins(env)).find((p) => p.name === name) ?? null;
}
