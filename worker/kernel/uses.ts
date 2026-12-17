// Plugin dependencies (issue #349, docs/contract.md section 3, `uses`). A
// manifest lists the other plugins it works with, and the kinds and events of
// theirs it uses. The kernel only shows them: on the install card (which are
// installed), the uninstall card (which installed plugins use this one) and
// the update card (what they lose), on the plugin's page, the Catalog tab and
// over MCP. Nothing is refused for them: an install whose required plugin is
// missing is allowed, so the order does not matter, and nothing at run time
// reads `uses`.
import { usesLosses, type Manifest } from "../../contract/v0/validate.ts";
import { approvalQueue } from "./approvals.ts";
import { catalogSource } from "./catalog.ts";
import type { KernelEnv } from "./env.ts";
import { installedPlugins, type RegistryEntry } from "./registry.ts";

// One plugin a manifest uses, with what this workspace has of it now.
// `catalog`: the catalog has a plugin of that name (an Owner can request it
// from there); `waiting`: an install of it already waits for sign-off.
export type WorksWith = { plugin: string; displayName: string | null; installed: boolean; version: string | null; required: boolean; kinds: string[]; events: string[]; catalog: boolean; waiting: boolean };

// One installed plugin that uses `name`, and what of it.
export type UsedBy = { plugin: string; displayName: string; required: boolean; kinds: string[]; events: string[] };

// What an update takes from one installed plugin that uses this one.
export type UsesLossView = { plugin: string; displayName: string; required: boolean; kinds: string[]; fields: { kind: string; field: string }[]; events: string[] };

export function worksWithOf(m: Pick<Manifest, "uses">, installed: readonly RegistryEntry[], waiting: ReadonlySet<string>): WorksWith[] {
  return (m.uses ?? []).map((u) => {
    const p = installed.find((x) => x.name === u.plugin);
    return {
      plugin: u.plugin,
      displayName: p?.displayName ?? null,
      installed: p !== undefined,
      version: p?.version ?? null,
      required: u.required === true,
      kinds: u.kinds ?? [],
      events: u.events ?? [],
      catalog: catalogSource(u.plugin) !== null,
      waiting: waiting.has(u.plugin),
    };
  });
}

export function usedByOf(name: string, manifests: readonly { name: string; displayName: string; manifest: Pick<Manifest, "uses"> }[]): UsedBy[] {
  const out: UsedBy[] = [];
  for (const p of manifests) {
    if (p.name === name) continue;
    const u = (p.manifest.uses ?? []).find((x) => x.plugin === name);
    if (u) out.push({ plugin: p.name, displayName: p.displayName, required: u.required === true, kinds: u.kinds ?? [], events: u.events ?? [] });
  }
  return out;
}

// The install and update cards' "Works with", read now.
export async function worksWith(env: KernelEnv, m: Pick<Manifest, "uses"> | null): Promise<WorksWith[]> {
  if (!m?.uses?.length) return [];
  const [installed, waiting] = await Promise.all([installedPlugins(env), approvalQueue(env).pendingPlugins("kernel.install")]);
  return worksWithOf(m, installed, new Set(waiting));
}

// The uninstall card's and the plugin page's "Used by", read now.
export async function usedBy(env: KernelEnv, name: string): Promise<UsedBy[]> {
  return usedByOf(name, await installedPlugins(env));
}

// The update card's losses: what the installed plugins that use this one
// lose with the new version.
export async function updateLosses(env: KernelEnv, before: Manifest | null, after: Manifest | null): Promise<UsesLossView[]> {
  if (!before || !after) return [];
  const others = (await installedPlugins(env)).filter((p) => p.name !== before.name);
  return usesLosses(before, after, others.map((p) => p.manifest)).map((l) => ({ ...l, displayName: others.find((p) => p.name === l.plugin)?.displayName ?? l.plugin }));
}
