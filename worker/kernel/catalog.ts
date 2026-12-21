// The plugin catalog (issue #343, docs/catalog.md): proposed plugins shipped
// with the release as data (catalog-data.ts, written by scripts/catalog.ts
// from the repository's catalog/ folder). The kernel never loads one by
// itself: an Owner asks for an install or an upgrade, the kernel loads the
// catalog's bundle by name (never a caller's bundle as "the catalog's") and
// makes the normal install or upgrade ticket, which waits for sign-off.
//
// Which catalog version an installed plugin follows is worked out from bundle
// hashes. Every catalog bundle the kernel turned into a ticket is recorded in
// catalog_bundles (name, hash, version). An installed plugin whose bundle
// hash is recorded follows the catalog; otherwise it is the workspace's own
// version, based on the newest earlier installed version whose hash is
// recorded, if any (the supervisor keeps every installed version's hash).
import { effectiveScopes, SCOPES, validateUpgrade, type Bundle, type Manifest } from "../../contract/v0/validate.ts";
import { approvalQueue } from "./approvals.ts";
import { CATALOG } from "./catalog-data.ts";
import { installedState, type CatalogState } from "./catalog-state.ts";
import { plugins, sha256, type KernelEnv } from "./env.ts";
import { requestInstall, requestUpgrade, type RequestResult } from "./install.ts";
import { installedPlugins, type RegistryEntry } from "./registry.ts";
import { usedByOf, worksWithOf, type WorksWith } from "./uses.ts";
import { database } from "./schema.ts";

export type { CatalogState };

export type CatalogEntry = {
  name: string;
  displayName: string;
  description: string;
  version: string;
  author: string;
  // Each effective scope with the title of its consent text.
  scopes: { name: string; title: string; needsApproval: boolean }[];
  // The icon's address, or null for an initials tile.
  icon: string | null;
  readme: string;
  state: CatalogState;
  installedVersion: string | null;
  // "own": the catalog version the installed one was based on, if any;
  // "update": the catalog version installed.
  basedOn: string | null;
  // What an Owner may ask for now, or null; `blocked` says why not.
  offer: "install" | "upgrade" | null;
  blocked: string | null;
  // An install or upgrade of this plugin already waits for sign-off.
  waiting: boolean;
  // The id of that ticket (the newest one), or null (issue #444).
  waitingId: string | null;
  // Issue #349: the plugins its catalog version works with, and the plugins
  // that use it: installed ones (by their installed manifest) and the
  // catalog's others that are not installed.
  uses: WorksWith[];
  usedBy: { plugin: string; displayName: string; required: boolean; installed: boolean }[];
};

type Source = { name: string; bundle: Bundle; readme: string };

// The same hash as supervisor.ts bundleHash: order-independent, over the
// whole bundle.
async function bundleHash(bundle: Bundle): Promise<string> {
  const entries = Object.keys(bundle)
    .sort()
    .map((k) => [k, bundle[k]]);
  return sha256(JSON.stringify(entries));
}

const sources = (): readonly Source[] => CATALOG;
export const catalogSource = (name: string): Source | null => sources().find((s) => s.name === name) ?? null;
const manifestOf = (b: Bundle): Manifest & { displayName?: string; description?: string; author?: { name?: string } } => JSON.parse(b["manifest.json"]);
const migrationsOf = (b: Bundle) => Object.keys(b).filter((p) => p.startsWith("migrations/"));

async function recorded(env: KernelEnv, name: string): Promise<Map<string, string>> {
  const db = await database(env);
  const rows = (await db.prepare("SELECT hash, version FROM catalog_bundles WHERE name = ?").bind(name).all<{ hash: string; version: string }>()).results;
  return new Map(rows.map((r) => [r.hash, r.version]));
}

async function record(env: KernelEnv, name: string, hash: string, version: string): Promise<void> {
  const db = await database(env);
  await db.prepare("INSERT OR IGNORE INTO catalog_bundles (name, hash, version, recorded_at) VALUES (?, ?, ?, ?)").bind(name, hash, version, new Date().toISOString()).run();
}

// Why the catalog's bundle cannot replace the installed one, in plain words,
// or null. Migrations first: the workspace's version may have added its own.
function upgradeProblem(installed: Bundle, next: Bundle, installedVersion: string, nextVersion: string): string | null {
  const theirs = migrationsOf(installed).filter((m) => !Object.hasOwn(next, m));
  if (theirs.length) {
    return `This workspace's version added database migrations the catalog's version does not have (${theirs.join(", ")}), so switching would lose their changes to its database. Ask your AI client to apply the catalog's changes on top of this workspace's version and request that as a normal upgrade.`;
  }
  const r = validateUpgrade(installed, next);
  if (r.ok) return null;
  const changed = r.errors.filter((e) => e.code === "upgrade.migration-changed").map((e) => e.file);
  if (changed.length) {
    return `This workspace's version changed database migrations the catalog's version also has (${changed.join(", ")}). Ask your AI client to apply the catalog's changes on top of this workspace's version and request that as a normal upgrade.`;
  }
  if (r.errors.some((e) => e.code === "upgrade.version-not-greater")) {
    return `The installed version ${installedVersion} is not lower than the catalog's ${nextVersion}, so the catalog's cannot be installed as an upgrade. Ask your AI client to apply the catalog's changes on top of this workspace's version.`;
  }
  return `The catalog's version cannot replace the installed one: ${r.errors.map((e) => e.message).join("; ")}.`;
}

type Status = { entry: CatalogEntry; source: Source; hash: string; basedOn: string | null };

type Context = { installed: Set<string>; list: RegistryEntry[]; waiting: Set<string>; installs: Set<string>; tickets: Map<string, string> };

// Issue #349: who uses `name`: the installed plugins by their installed
// manifests, then the catalog's plugins that are not installed.
function catalogUsedBy(name: string, c: Context): CatalogEntry["usedBy"] {
  const installed = usedByOf(name, c.list).map((u) => ({ plugin: u.plugin, displayName: u.displayName, required: u.required, installed: true }));
  const available = sources()
    .filter((s) => !c.installed.has(s.name))
    .flatMap((s) => {
      const m = manifestOf(s.bundle);
      return usedByOf(name, [{ name: s.name, displayName: m.displayName ?? s.name, manifest: m }]);
    })
    .map((u) => ({ plugin: u.plugin, displayName: u.displayName, required: u.required, installed: false }));
  return [...installed, ...available];
}

async function status(env: KernelEnv, source: Source, c: Context): Promise<Status> {
  const installedNames = c.installed;
  const waiting = c.waiting;
  const m = manifestOf(source.bundle);
  const hash = await bundleHash(source.bundle);
  const icon = source.bundle["icon.svg"] !== undefined || source.bundle["icon.png"] !== undefined ? `/api/catalog/${source.name}/icon?v=${encodeURIComponent(m.version)}` : null;
  const entry: CatalogEntry = {
    name: source.name,
    displayName: m.displayName ?? m.name,
    description: m.description ?? "",
    version: m.version,
    author: m.author?.name ?? "",
    scopes: effectiveScopes(m.scopes).map((name) => {
      const s = SCOPES.find((x) => x.name === name);
      return { name, title: s?.title ?? name, needsApproval: s?.requiresApproval === true };
    }),
    icon,
    readme: source.readme,
    state: "available",
    installedVersion: null,
    basedOn: null,
    offer: "install",
    blocked: null,
    waiting: waiting.has(source.name),
    waitingId: c.tickets.get(source.name) ?? null,
    uses: worksWithOf(m, c.list, c.installs),
    usedBy: catalogUsedBy(source.name, c),
  };
  if (!installedNames.has(source.name)) return { entry, source, hash, basedOn: null };
  const sup = plugins(env, source.name);
  const inst = await sup.installed();
  if (!inst) return { entry, source, hash, basedOn: null };
  entry.installedVersion = inst.version;
  const known = await recorded(env, source.name);
  known.set(hash, m.version);
  const earlier = known.has(inst.hash) ? [] : (await sup.versions()).filter((v) => !v.current).map((v) => v.hash);
  Object.assign(entry, installedState(inst.hash, earlier, known, m.version));
  if (entry.offer === "upgrade") {
    const problem = upgradeProblem(inst.bundle, source.bundle, inst.version, m.version);
    if (problem) {
      entry.offer = null;
      entry.blocked = problem;
    }
  }
  return { entry, source, hash, basedOn: entry.basedOn };
}

async function context(env: KernelEnv): Promise<Context> {
  const q = approvalQueue(env);
  const [list, installs, upgrades, installTickets, upgradeTickets] = await Promise.all([installedPlugins(env), q.pendingPlugins("kernel.install"), q.pendingPlugins("kernel.upgrade"), q.pendingTickets("kernel.install"), q.pendingTickets("kernel.upgrade")]);
  return { installed: new Set(list.map((p) => p.name)), list, waiting: new Set([...installs, ...upgrades]), installs: new Set(installs), tickets: new Map([...installTickets, ...upgradeTickets]) };
}

// Every catalog plugin with what this workspace has of it.
export async function catalogEntries(env: KernelEnv): Promise<CatalogEntry[]> {
  if (sources().length === 0) return [];
  const c = await context(env);
  return Promise.all(sources().map(async (s) => (await status(env, s, c)).entry));
}

export type CatalogRequest = RequestResult & { mode?: "install" | "upgrade" };

// An Owner's request for the catalog's version of `name`: an install ticket
// when it is not installed, an upgrade ticket when it is (a newer catalog
// version, or the switch from the workspace's own version, which the card
// says replaces it). Nothing is installed until an Owner approves.
export async function requestFromCatalog(env: KernelEnv, name: string, opts: { keptData?: unknown } = {}): Promise<CatalogRequest> {
  const source = catalogSource(name);
  if (!source) return { ok: false, status: 404, error: `the catalog has no plugin named ${name}` };
  const c = await context(env);
  const s = await status(env, source, c);
  const e = s.entry;
  if (e.waiting) return { ok: false, status: 409, error: `an install or upgrade of ${name} already waits for sign-off in the approval inbox` };
  if (e.blocked) return { ok: false, status: 409, error: e.blocked };
  if (e.offer === null) return { ok: false, status: 409, error: `${name} ${e.installedVersion} is already the catalog's version` };
  const r =
    e.offer === "install"
      ? await requestInstall(env, source.bundle, { keptData: opts.keptData, catalog: { version: e.version } })
      : await requestUpgrade(env, name, source.bundle, undefined, { version: e.version, replacesOwn: e.state === "own", basedOn: e.state === "own" ? s.basedOn : null });
  if (r.ok) await record(env, name, s.hash, e.version);
  return { ...r, mode: e.offer };
}
