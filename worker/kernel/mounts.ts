// What plugins add to the app's own Media and Contacts screens (issue #295,
// added since contract 0.7; docs/contract.md section 3): actions on a file
// (manifest.media.actions, run with { fileId, ...input }) and on a contact
// (manifest.contacts.actions, { contactId, ...input }). They run through the
// plugin action route like any action (supervisor.ts callAction), with the
// action's roles and input checks; this module lists them for the app and
// names the id each one takes.
import type { FieldDecl } from "./kinds.ts";
import type { Manifest } from "../../contract/v0/validate.ts";
import type { RegistryEntry } from "./registry.ts";

export type Mount = "media" | "contacts";
export const MOUNT_ID: Record<Mount, "fileId" | "contactId"> = { media: "fileId", contacts: "contactId" };

// An action as the app shows it: the plugin and the name it shows, the
// action's title, the roles that may run it, and its input fields (a link
// input's kind by its full name).
export type MountAction = { plugin: string; displayName: string; name: string; title: string; roles?: string[]; input?: FieldDecl[] };

export function mountActions(installed: readonly RegistryEntry[], where: Mount): MountAction[] {
  return installed.flatMap((p) => {
    const names = p.manifest[where]?.actions ?? [];
    const defs = new Map((p.manifest.actions as { name: string; title?: string; roles?: string[]; input?: FieldDecl[] }[]).map((a) => [a.name, a]));
    return names.flatMap((n) => {
      const a = defs.get(n);
      if (!a) return [];
      const input = a.input?.map((f) => ({ ...f, ...(f.to ? { to: f.to.includes(".") ? f.to : `${p.name}.${f.to}` } : {}) }));
      return [{ plugin: p.name, displayName: p.displayName, name: a.name, title: a.title ?? a.name, ...(a.roles ? { roles: a.roles } : {}), ...(input ? { input } : {}) }];
    });
  });
}

// The mounts an action of `manifest` is declared on, with the input key
// each one names the id under.
export function mountsOf(manifest: Pick<Manifest, "media" | "contacts">, action: string): ("fileId" | "contactId")[] {
  const out: ("fileId" | "contactId")[] = [];
  if (manifest.media?.actions?.includes(action)) out.push("fileId");
  if (manifest.contacts?.actions?.includes(action)) out.push("contactId");
  return out;
}
