// The parts of the shell's view of a ticket that need no Durable Object
// (issue #93), kept apart from approvals.ts so plain Node tests can count
// their D1 queries. toShell in approvals.ts builds the whole view.
//
// Issue #331: a ticket's line, the facts its one-line heading is written
// from, read from the stored request alone. The approval list sends lines,
// never payloads: no consent standing, no live page, no install facts, no
// bundle, no frozen flow. The card loads the full ticket when it is opened.
import type { FrozenTrigger } from "../../contract/v0/types.ts";
import type { Bundle, Manifest } from "../../contract/v0/validate.ts";
import type { Approval, ShellApproval } from "./approvals.ts";
import type { KernelEnv } from "./env.ts";
import { database } from "./schema.ts";
import { getUser, type User } from "./identity.ts";
import { installedPlugins, type RegistryEntry } from "./registry.ts";

// Lookups shared by every ticket of one list (issue #93): the installed
// plugins are read once and each person once, so listing 200 tickets does not
// cost hundreds of D1 queries. One request only; never kept between requests.
export type ShellLookups = { plugins?: Promise<RegistryEntry[]>; users: Map<string, Promise<User | null>> };
export const shellLookups = (): ShellLookups => ({ users: new Map() });

// The kind of each ticket scope, as the card names it (payload.kind).
export const KIND_OF_SCOPE: Readonly<Record<string, string>> = {
  "gate.send": "email_item",
  "gate.share": "share_item",
  "gate.internal": "internal_item",
  "kernel.sender": "sender_add",
  "http.write": "http_send",
  "approvals.request": "request",
  "kernel.install": "plugin_install",
  "kernel.uninstall": "plugin_uninstall",
  "kernel.upgrade": "plugin_upgrade",
  "gate.publish": "page_publish",
  "kernel.backup": "backup_destination",
};
export const kindOfScope = (scope: string) => KIND_OF_SCOPE[scope] ?? `unknown:${scope}`;

// A card field's value on a line: long text is cut, so a field that holds a
// whole email body does not travel with every line. The card shows it whole.
const FIELD_TEXT_MAX = 200;
type LineField = { name: string; title: string; type: string; value: unknown; cut?: true };
function lineField(f: { name: string; title: string; type: string; value: unknown }): LineField {
  const v = f.value;
  if (typeof v === "string" && v.length > FIELD_TEXT_MAX) return { name: f.name, title: f.title, type: f.type, value: `${v.slice(0, FIELD_TEXT_MAX)}…`, cut: true };
  if (v !== null && typeof v === "object" && JSON.stringify(v).length > FIELD_TEXT_MAX) return { name: f.name, title: f.title, type: f.type, value: null, cut: true };
  return { name: f.name, title: f.title, type: f.type, value: v };
}

// The facts a ticket's heading is written from, by kind. An item to send
// carries what its kind declares for the card (its title, the item's name,
// the card fields), never a fixed layout.
export type ApprovalLine =
  | {
      kind: "email_item";
      item: { id: string; kind: string; kindTitle: string; name: string };
      purpose: string;
      on: FrozenTrigger | null;
      sender: { address: string; name: string | null } | null;
      recipients: number;
      flow: { maxEmails: number } | null;
      fields: LineField[];
    }
  // Issue #350: an item that hands out links to files.
  | { kind: "share_item"; item: { id: string; kind: string; kindTitle: string; name: string }; files: number; fields: LineField[] }
  // Issue #367: an item that tells the team: its trigger and who is told.
  | { kind: "internal_item"; item: { id: string; kind: string; kindTitle: string; name: string }; on: FrozenTrigger | null; addresses: number; roles: string[]; fields: LineField[] }
  | { kind: "page_publish"; path: string; title: string }
  | { kind: "http_send"; method: string; url: string }
  | { kind: "request" }
  | { kind: "plugin_install"; version: string | null; keptData: "restore" | "clean" | null }
  | { kind: "plugin_upgrade"; version: string | null; installedVersion: string | null; rollback: { restoredVersion: string; fromVersion: string } | null }
  | { kind: "plugin_uninstall"; fromVersion: string; deleteData: boolean }
  | { kind: "sender_add"; channel: string; address: string; everyone: boolean }
  | { kind: "backup_destination"; destination: string; plugin: string | null; target: string }
  | { kind: `unknown:${string}` };

function bundleManifest(bundle: unknown): (Manifest & { displayName?: string }) | null {
  try {
    const m = JSON.parse(String((bundle as Record<string, unknown>)["manifest.json"]));
    return m && typeof m === "object" ? m : null;
  } catch {
    return null;
  }
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

// The line of a stored ticket. An upgrade's installed version is read with
// the list's plugins (withInstalled); here it is null.
export function lineOf(scope: string, request: unknown): ApprovalLine {
  const r = (request ?? {}) as Record<string, any>;
  switch (scope) {
    case "gate.send":
      return {
        kind: "email_item",
        item: r.item,
        purpose: r.purpose,
        on: r.on ?? null,
        sender: r.sender ? { address: r.sender.address, name: r.sender.name ?? null } : null,
        recipients: r.recipients,
        flow: r.flow ? { maxEmails: r.flow.maxEmails } : null,
        fields: Array.isArray(r.fields) ? r.fields.map(lineField) : [],
      };
    case "gate.share":
      return { kind: "share_item", item: r.item, files: Array.isArray(r.share) ? r.share.length : 0, fields: Array.isArray(r.fields) ? r.fields.map(lineField) : [] };
    case "gate.internal":
      return {
        kind: "internal_item",
        item: r.item,
        on: r.on ?? null,
        addresses: Array.isArray(r.team?.addresses) ? r.team.addresses.length : 0,
        roles: Array.isArray(r.team?.roles) ? r.team.roles.filter((x: unknown) => typeof x === "string") : [],
        fields: Array.isArray(r.fields) ? r.fields.map(lineField) : [],
      };
    case "gate.publish":
      return { kind: "page_publish", path: str(r.path), title: str(r.title) };
    case "http.write":
      return { kind: "http_send", method: str(r.method), url: str(r.url) };
    case "approvals.request":
      return { kind: "request" };
    case "kernel.install":
      return { kind: "plugin_install", version: bundleManifest(r.bundle)?.version ?? null, keptData: r.keptData === "restore" || r.keptData === "clean" ? r.keptData : null };
    case "kernel.upgrade":
      return {
        kind: "plugin_upgrade",
        version: bundleManifest(r.bundle)?.version ?? null,
        installedVersion: null,
        rollback: r.rollback ? { restoredVersion: str(r.rollback.restoredVersion), fromVersion: str(r.rollback.fromVersion) } : null,
      };
    case "kernel.uninstall":
      return { kind: "plugin_uninstall", fromVersion: str(r.fromVersion), deleteData: r.deleteData === true };
    case "kernel.sender":
      return { kind: "sender_add", channel: str(r.channel), address: str(r.address), everyone: !Array.isArray(r.users) };
    case "kernel.backup":
      return { kind: "backup_destination", destination: str(r.kind), plugin: typeof r.plugin === "string" ? r.plugin : null, target: str(r.target) };
    default:
      return { kind: `unknown:${scope}` };
  }
}

// The name and version a ticket's bundle gives its plugin, for a plugin that
// is not installed (an install waiting for sign-off).
export function bundleNamed(request: unknown): { displayName: string | null; version: string } | null {
  const m = bundleManifest((request as { bundle?: Bundle } | null)?.bundle);
  return m ? { displayName: typeof m.displayName === "string" ? m.displayName : null, version: typeof m.version === "string" ? m.version : "" } : null;
}

export async function pluginSummary(env: KernelEnv, name: string, named: { displayName: string | null; version: string } | null, lookups: ShellLookups): Promise<ShellApproval["plugin"]> {
  lookups.plugins ??= installedPlugins(env);
  const entry = (await lookups.plugins).find((p) => p.name === name);
  if (entry) return { name: entry.name, displayName: entry.displayName, version: entry.version };
  if (named) return { name, displayName: named.displayName ?? name, version: named.version };
  return { name, displayName: name, version: "" };
}

// The line with what it reads from the list's plugins: the version of the
// plugin an upgrade replaces, installed now.
export async function withInstalled(env: KernelEnv, plugin: string, line: ApprovalLine, lookups: ShellLookups): Promise<ApprovalLine> {
  if (line.kind !== "plugin_upgrade") return line;
  lookups.plugins ??= installedPlugins(env);
  const entry = (await lookups.plugins).find((p) => p.name === plugin);
  return { ...line, installedVersion: entry?.version ?? null };
}

// Every person of a list in one query (issue #331), before the list is
// built; personOf then finds each in the lookups.
export async function preloadUsers(env: KernelEnv, ids: readonly string[], lookups: ShellLookups): Promise<void> {
  const missing = [...new Set(ids)].filter((id) => !lookups.users.has(id));
  if (missing.length === 0) return;
  const db = await database(env);
  // The ids go as one JSON value: D1 allows at most 100 bound values a query.
  const found = db
    .prepare("SELECT id, email, name, role, joined_at, disabled_at, created_at FROM users WHERE id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(missing))
    .all<{ id: string; email: string; name: string | null; role: User["role"]; joined_at: string | null; disabled_at: string | null; created_at: string }>()
    .then((r) => new Map(r.results.map((u) => [u.id, { id: u.id, email: u.email, name: u.name, role: u.role, createdAt: u.created_at, active: u.joined_at !== null && u.disabled_at === null, disabled: u.disabled_at !== null } as User])));
  for (const id of missing) lookups.users.set(id, found.then((m) => m.get(id) ?? null));
}

export async function personOf(env: KernelEnv, userId: string, viewer: Pick<User, "id"> | undefined, lookups: ShellLookups): Promise<NonNullable<ShellApproval["requestedBy"]>> {
  let found = lookups.users.get(userId);
  if (!found) lookups.users.set(userId, (found = getUser(env, userId)));
  const u = await found;
  return { userId, email: u?.email ?? null, name: u?.name ?? null, role: u?.role ?? null, you: viewer?.id === userId, ...(u?.disabled ? { disabled: true as const } : {}) };
}

// The plugin and the people of one ticket, through the list's lookups.
export async function shellPeople(env: KernelEnv, a: Pick<Approval, "plugin" | "requestedBy" | "runBy"> & { request?: unknown }, viewer: Pick<User, "id"> | undefined, lookups: ShellLookups, named = bundleNamed(a.request)) {
  return {
    plugin: await pluginSummary(env, a.plugin, named, lookups),
    requester: a.requestedBy ? await personOf(env, a.requestedBy.userId, viewer, lookups) : undefined,
    runner: a.runBy ? await personOf(env, a.runBy.userId, viewer, lookups) : undefined,
  };
}
