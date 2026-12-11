// Install and upgrade requests. A bundle is validated in the kernel and then
// becomes an approval ticket; nothing is compiled, loaded or migrated until
// that ticket is approved (approvals.ts calls PluginSupervisor.install).
// Every caller (the test routes now, the MCP server and git sync later) goes
// through these two functions.
import type { ApprovalItem, ApprovalTicket } from "../../contract/v0/types.ts";
import { CORE_EVENTS, credentialPlaceholder, credentialWire, effectiveScopes, SCOPES, validateBundle, validateUpgrade, type Bundle, type BundleError, type Manifest, type UpgradeReport } from "../../contract/v0/validate.ts";
import { approvalQueue } from "./approvals.ts";
import { plugins, type KernelEnv } from "./env.ts";
import { isKeptChoice, type KeptChoice } from "./uninstall.ts";

export type ConsentReport = Omit<UpgradeReport, "ok" | "errors" | "manifest">;

export type RequestResult =
  | { ok: true; ticket: ApprovalTicket; report?: ConsentReport }
  | { ok: false; status: 400 | 404 | 409 | 422; error: string; errors?: BundleError[] };

export const isBundle = (b: unknown): b is Bundle => typeof b === "object" && b !== null && !Array.isArray(b) && Object.values(b).every((v) => typeof v === "string");

// What the approver is told about permissions (contract section 4): the
// consent text of every effective scope, the hosts, each credential with its
// description and hosts, and every subscribed event type with the
// description its emitter gives. The files themselves are in request.bundle
// (and, for an upgrade, the installed bundle), so the approver UI shows the
// real files and the real diff from there. They are not copied into the
// items, so a ticket holds one copy of the bundle.
async function consentItems(env: KernelEnv, manifest: Manifest): Promise<ApprovalItem[]> {
  const items: ApprovalItem[] = effectiveScopes(manifest.scopes).map((name) => {
    const s = SCOPES.find((x) => x.name === name)!;
    return { kind: "text", label: `Permission: ${s.title}`, text: s.consent };
  });
  if (manifest.http) {
    items.push({ kind: "text", label: "Websites", text: manifest.http.allowedHosts.join(", ") });
    for (const c of (manifest.http.credentials ?? []) as { name: string; description: string; hosts: string[]; header?: string; scheme?: string }[]) {
      items.push({ kind: "text", label: `Key: ${c.name}`, text: `${c.description} Sent only to: ${c.hosts.join(", ")}, as ${credentialWire(c).header}: ${credentialPlaceholder(c)}.` });
    }
  }
  for (const type of manifest.events?.subscribes ?? []) {
    items.push({ kind: "text", label: `Receives event: ${type}`, text: await eventDescription(env, type) });
  }
  return items;
}

async function eventDescription(env: KernelEnv, type: string): Promise<string> {
  const core = CORE_EVENTS.find((e) => e.type === type);
  if (core) return `From opensignoff: ${core.description}`;
  const emitter = type.slice(0, type.indexOf("."));
  const m = emitter ? await plugins(env, emitter).manifest() : null;
  const emitted = (m?.events?.emits ?? []).find((e) => e.type === type) as { description?: string } | undefined;
  if (!m || !emitted) return `From plugin ${emitter}, which is not installed or does not announce this event yet.`;
  return `From plugin ${emitter}: ${emitted.description ?? ""}`;
}

// `keptData` (issue #166): when an uninstalled plugin of the same name left
// its database, the install must say whether to restore it or start clean.
// Restore is checked here (every applied migration unchanged in the bundle)
// and again when the ticket is approved.
export async function requestInstall(env: KernelEnv, bundle: unknown, opts: { keptData?: unknown } = {}): Promise<RequestResult> {
  if (!isBundle(bundle)) return { ok: false, status: 400, error: "bundle must map paths to file text" };
  if (opts.keptData !== undefined && !isKeptChoice(opts.keptData)) return { ok: false, status: 400, error: 'keptData must be "restore" or "clean"' };
  // The contract validator, running in the kernel Worker.
  const report = validateBundle(bundle);
  if (!report.ok || !report.manifest) return { ok: false, status: 422, error: "bundle is not valid", errors: report.errors };
  const manifest = report.manifest as Manifest & { displayName?: string };
  const sup = plugins(env, manifest.name);
  if (await sup.installed()) return { ok: false, status: 409, error: `plugin ${manifest.name} is already installed; send an upgrade` };
  const kept = await sup.keptData();
  let keptData: KeptChoice | undefined;
  if (kept) {
    if (opts.keptData === undefined) {
      return { ok: false, status: 409, error: `plugin ${manifest.name} ${kept.version} was uninstalled and its database is kept until ${kept.deleteAfter}; ask again with keptData "restore" to take that data over or "clean" to delete it and start with an empty database` };
    }
    keptData = opts.keptData as KeptChoice;
    if (keptData === "restore") {
      const problems = await sup.restoreProblems(bundle);
      if (problems.length) return { ok: false, status: 409, error: `the kept database cannot be restored with this bundle: ${problems.join("; ")}. Ask again with keptData "clean", or send a bundle that keeps those migrations` };
    }
  } else if (opts.keptData === "restore") {
    return { ok: false, status: 409, error: `no database of an uninstalled ${manifest.name} is kept, so there is nothing to restore` };
  }
  const ticket = await approvalQueue(env).create({
    plugin: manifest.name,
    scope: "kernel.install",
    title: `Install ${manifest.displayName ?? manifest.name} ${manifest.version}${keptData === "restore" ? " with its kept data" : keptData === "clean" ? ", deleting its kept data" : ""}`,
    request: { bundle, items: await consentItems(env, manifest), ...(keptData ? { keptData } : {}) },
  });
  return { ok: true, ticket };
}

// A rollback (MCP rollback_plugin, docs/mcp.md section 5) is an upgrade whose
// files are an earlier version's. Only the kernel's rollback path passes this,
// never a caller's input: the inbox and the MCP results label the ticket as a
// rollback from it, and list the migrations newer than the restored code,
// which stay applied (issue #27).
// `codeMigrations` are the migrations the restored code was written for; the
// install keeps them with the new version, so a later rollback to it knows.
export type RollbackInfo = { restoredVersion: string; newerMigrations: string[]; codeMigrations: string[] };

export async function requestUpgrade(env: KernelEnv, name: string, bundle: unknown, rollback?: RollbackInfo): Promise<RequestResult> {
  if (!isBundle(bundle)) return { ok: false, status: 400, error: "bundle must map paths to file text" };
  const current = await plugins(env, name).installed();
  if (!current) return { ok: false, status: 404, error: "plugin is not installed" };
  const full = validateUpgrade(current.bundle, bundle);
  if (!full.ok || !full.manifest) return { ok: false, status: 422, error: "upgrade is not valid", errors: full.errors };
  const { ok: _ok, errors: _errors, manifest, ...report } = full;
  const ticket = await approvalQueue(env).create({
    plugin: current.name,
    scope: "kernel.upgrade",
    title: rollback
      ? `Roll back ${current.name} ${current.version} to the code of ${rollback.restoredVersion}, as ${manifest.version}${report.needsConsent ? " (new permissions)" : ""}`
      : `Upgrade ${current.name} ${current.version} to ${manifest.version}${report.needsConsent ? " (new permissions)" : ""}`,
    request: {
      bundle,
      fromHash: current.hash,
      fromVersion: current.version,
      report,
      items: await consentItems(env, manifest),
      ...(rollback ? { rollback: { restoredVersion: rollback.restoredVersion, fromVersion: current.version, newerMigrations: rollback.newerMigrations, codeMigrations: rollback.codeMigrations } } : {}),
    },
  });
  return { ok: true, ticket, report };
}
