// The parts of the shell's view of a ticket that need no Durable Object
// (issue #93), kept apart from approvals.ts so plain Node tests can count
// their D1 queries. toShell in approvals.ts builds the whole view.
import type { Bundle, Manifest } from "../../contract/v0/validate.ts";
import type { Approval, ShellApproval } from "./approvals.ts";
import type { KernelEnv } from "./env.ts";
import { getUser, type User } from "./identity.ts";
import type { PreparedPage } from "./page-check.ts";
import { installedPlugins, type RegistryEntry } from "./registry.ts";

// Lookups shared by every ticket of one list (issue #93): the installed
// plugins are read once and each person once, so listing 200 tickets does not
// cost hundreds of D1 queries. One request only; never kept between requests.
export type ShellLookups = { plugins?: Promise<RegistryEntry[]>; users: Map<string, Promise<User | null>> };
export const shellLookups = (): ShellLookups => ({ users: new Map() });

export async function pluginSummary(env: KernelEnv, a: Approval, lookups: ShellLookups): Promise<ShellApproval["plugin"]> {
  lookups.plugins ??= installedPlugins(env);
  const entry = (await lookups.plugins).find((p) => p.name === a.plugin);
  if (entry) return { name: entry.name, displayName: entry.displayName, version: entry.version };
  const bundle = (a.request as { bundle?: Bundle }).bundle;
  if (bundle?.["manifest.json"]) {
    try {
      const m = JSON.parse(bundle["manifest.json"]) as Manifest & { displayName?: string };
      return { name: a.plugin, displayName: m.displayName ?? a.plugin, version: m.version };
    } catch {}
  }
  return { name: a.plugin, displayName: a.plugin, version: "" };
}

export async function personOf(env: KernelEnv, userId: string, viewer: Pick<User, "id"> | undefined, lookups: ShellLookups): Promise<NonNullable<ShellApproval["requestedBy"]>> {
  let found = lookups.users.get(userId);
  if (!found) lookups.users.set(userId, (found = getUser(env, userId)));
  const u = await found;
  return { userId, email: u?.email ?? null, name: u?.name ?? null, role: u?.role ?? null, you: viewer?.id === userId, ...(u?.disabled ? { disabled: true as const } : {}) };
}

// The inbox list's stand-in for a page sign-off (issue #93): what the stored
// ticket says, with no D1 query. The whole page, its diff against the live
// page, the links, forms and images come from GET /api/approvals/:id when the
// approver opens the card. A shell that does not know this kind offers no
// Approve for it, so it fails closed.
export function pageSummary(a: Approval): Record<string, unknown> {
  const page = (a.request as { page: PreparedPage }).page;
  return { kind: "page_publish_summary", url: page.url, path: page.path, title: page.title };
}

// The plugin and the people of one ticket, through the list's lookups.
export async function shellPeople(env: KernelEnv, a: Approval, viewer: Pick<User, "id"> | undefined, lookups: ShellLookups) {
  return {
    plugin: await pluginSummary(env, a, lookups),
    requester: a.requestedBy ? await personOf(env, a.requestedBy.userId, viewer, lookups) : undefined,
    runner: a.runBy ? await personOf(env, a.runBy.userId, viewer, lookups) : undefined,
  };
}
