// Install and upgrade requests. A bundle is validated in the kernel and then
// becomes an approval ticket (its worker.ts is compiled first, issue #195);
// nothing is loaded or migrated until that ticket is approved (approvals.ts calls PluginSupervisor.install).
// Every caller (the test routes now, the MCP server and git sync later) goes
// through these two functions.
import type { ApprovalItem, ApprovalTicket } from "../../contract/v0/types.ts";
import { CORE_EVENTS, credentialPlaceholder, credentialWire, effectiveScopes, missingEventScopes, SCOPES, triggerAny, triggerEventText, triggerEvents, validateBundle, validateUpgrade, type Bundle, type BundleError, type Manifest, type UpgradeReport } from "../../contract/v0/validate.ts";
import { approvalQueue } from "./approvals.ts";
import { compilePlugin } from "./compile.ts";
import { errorMessage, plugins, type KernelEnv } from "./env.ts";
import { installedPlugins } from "./registry.ts";
import { isKeptChoice, withdrawLeftovers, type KeptChoice } from "./uninstall.ts";
import { kitErrors, logoErrors } from "./appearance.ts";
import type { PluginReview } from "./plugin-review.ts";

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
// `before` (issue #324): on an update, the installed manifest, so the
// trigger events it adds are marked new.
const websitesText = (http: NonNullable<Manifest["http"]>) => [...http.allowedHosts, ...(http.website ? [`one website of your own, which an Owner names on its page: ${http.website.label}`] : [])].join(", ");
async function consentItems(env: KernelEnv, manifest: Manifest, before?: Manifest): Promise<ApprovalItem[]> {
  const items: ApprovalItem[] = effectiveScopes(manifest.scopes).map((name) => {
    const s = SCOPES.find((x) => x.name === name)!;
    return { kind: "text", label: `Permission: ${s.title}`, text: s.consent };
  });
  if (manifest.http) {
    items.push({ kind: "text", label: "Websites", text: websitesText(manifest.http) });
    for (const c of (manifest.http.credentials ?? []) as { name: string; description: string; hosts: string[]; header?: string; scheme?: string; kind?: "s3-sigv4" }[]) {
      items.push({ kind: "text", label: `Key: ${c.name}`, text: `${c.description} Sent only to: ${c.hosts.join(", ")}, as ${credentialWire(c).header}: ${credentialPlaceholder(c)}${c.kind === "s3-sigv4" ? " (an AWS Signature Version 4 signature the core makes; the key never leaves it)" : ""}.` });
    }
  }
  const subscribed = new Set(manifest.events?.subscribes ?? []);
  for (const type of subscribed) {
    items.push({ kind: "text", label: `Receives event: ${type}`, text: await eventDescription(env, type) });
  }
  // Issue #324: every event a kind may trigger on, in plain words; on an
  // update, the ones no kind of the installed version used are marked new.
  // A kind with `on.events: "*"` (issue #344) is listed as "*", any event.
  const triggersOf = (m: Manifest | undefined) => new Set((m?.store?.kinds ?? []).flatMap((k) => (k.approval?.on ? (triggerAny(k.approval.on) ? ["*"] : triggerEvents(k.approval.on)) : [])));
  const had = before ? triggersOf(before) : null;
  for (const type of triggersOf(manifest)) {
    items.push({ kind: "text", label: `Trigger event: ${triggerEventText(type)}${had && !had.has(type) ? " (new in this update)" : ""}`, text: await eventDescription(env, type) });
  }
  // Contract 0.3 (issue #12): installed plugins that subscribe to an event
  // this plugin declares readScopes for, but lack them, stop receiving it.
  // A rollback is not refused for this (requestUpgrade), so its card names
  // the events the restored code will not receive.
  const others = (await installedPlugins(env)).filter((p) => p.name !== manifest.name).map((p) => p.manifest);
  for (const { type, missing } of missingEventScopes(manifest, [manifest, ...others])) {
    items.push({ kind: "text", label: `Withheld event: ${type}`, text: `This plugin subscribes to this event but lacks ${missing.join(", ")}, so it will not receive it.` });
  }
  for (const sub of others) {
    for (const { type, missing } of missingEventScopes(sub, [manifest])) {
      items.push({ kind: "text", label: `Withheld event: ${type}`, text: `Plugin ${sub.name} subscribes to this event but lacks ${missing.join(", ")}, so it will not receive it.` });
    }
  }
  return items;
}

// Issue #195: the code is compiled when the request is made, the way a
// preview compiles it (compile.ts), so code that cannot compile never reaches
// an approver. The compile at approval (supervisor.ts) stays as the second
// check. The compiler's message is the plugin's text: it goes in a BundleError
// message, which the MCP server and the shell show as untrusted text.
async function compileErrors(bundle: Bundle): Promise<BundleError[]> {
  try {
    await compilePlugin(bundle["worker.ts"]);
    return [];
  } catch (err) {
    return [{ code: "worker.compile-failed", file: "worker.ts", path: "", message: errorMessage(err) }];
  }
}

// Contract 0.3 (issue #12): a plugin may not subscribe to an event whose
// installed emitter declares readScopes it does not hold. Delivery
// (events.ts subscribersOf) withholds such events anyway; this refuses early
// with a reason. Decided by the scopes held, not by contractVersion, so a 0.1
// or 0.2 subscriber is held to it too.
async function eventScopeErrors(env: KernelEnv, manifest: Manifest): Promise<BundleError[]> {
  const emitters = [manifest, ...(await installedPlugins(env)).filter((p) => p.name !== manifest.name).map((p) => p.manifest)];
  return missingEventScopes(manifest, emitters).map(({ type, missing }) => ({
    code: "manifest.event-scope-missing",
    file: "manifest.json",
    path: `/events/subscribes/${(manifest.events?.subscribes ?? []).indexOf(type)}`,
    message: `the event ${type} carries data that needs ${missing.join(", ")}; add ${missing.length > 1 ? "those scopes" : "that scope"} or stop subscribing`,
  }));
}

// Contract 0.3 (issue #177): events whose read scopes this upgrade drops or
// loosens. Subscribers without them receive the event again.
const loosenedItems = (types: readonly string[]): ApprovalItem[] =>
  types.map((type) => ({ kind: "text", label: `Loosened event: ${type}`, text: "This update drops or loosens the read scopes of this event, so plugins without those scopes receive it again." }));

async function eventDescription(env: KernelEnv, type: string): Promise<string> {
  if (type === "*") return "Each item it asks for may name any event of the trigger catalogue that this plugin's permissions let it read: the core's, and any plugin's event declared about a contact, including plugins installed later. The approval card of each item shows its event in plain words.";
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
// `catalog` (issue #343): set only by the kernel's catalog path (catalog.ts), which
// loads the bundle itself; the card then says it is the catalog's.
export async function requestInstall(env: KernelEnv, bundle: unknown, opts: { keptData?: unknown; catalog?: CatalogTicket; review?: PluginReview } = {}): Promise<RequestResult> {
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
  const scopeErrors = [...(await eventScopeErrors(env, manifest)), ...(await logoErrors(env, manifest)), ...kitErrors(bundle)];
  if (scopeErrors.length > 0) return { ok: false, status: 422, error: "bundle is not valid", errors: scopeErrors };
  const compile = await compileErrors(bundle);
  if (compile.length > 0) return { ok: false, status: 422, error: "worker.ts does not compile, so no sign-off was requested", errors: compile };
  // Issue #166: a pending ticket left by an earlier install of this name (the
  // uninstall's withdraw step is best effort) must never be performed under
  // the new install. Withdrawn here, and again when the install is approved.
  await withdrawLeftovers(env, manifest.name);
  const ticket = await approvalQueue(env).create({
    plugin: manifest.name,
    scope: "kernel.install",
    title: `Install ${manifest.displayName ?? manifest.name} ${manifest.version}${opts.catalog ? " from the catalog" : ""}${keptData === "restore" ? " with its kept data" : keptData === "clean" ? ", deleting its kept data" : ""}`,
    request: { bundle, items: await consentItems(env, manifest), ...(keptData ? { keptData } : {}), ...(opts.catalog ? { catalog: catalogLabel(opts.catalog) } : {}), ...(opts.review ? { review: opts.review } : {}) },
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

// Issue #343: an install or upgrade from the catalog. `replacesOwn`: the
// installed plugin is the workspace's own version (changed in the workspace,
// or never installed from the catalog), which the catalog's replaces;
// `basedOn`, the catalog version it was based on, if any.
export type CatalogTicket = { version: string; replacesOwn?: boolean; basedOn?: string | null };

// Stored with the ticket and shown on its card as a notice in the kernel's
// words (src/shell/approvals.ts catalogNotice), above the files' diff.
function catalogLabel(c: CatalogTicket): CatalogTicket {
  return { version: c.version, replacesOwn: c.replacesOwn === true, basedOn: c.basedOn ?? null };
}

export async function requestUpgrade(env: KernelEnv, name: string, bundle: unknown, rollback?: RollbackInfo, catalog?: CatalogTicket, review?: PluginReview): Promise<RequestResult> {
  if (!isBundle(bundle)) return { ok: false, status: 400, error: "bundle must map paths to file text" };
  const current = await plugins(env, name).installed();
  if (!current) return { ok: false, status: 404, error: "plugin is not installed" };
  const full = validateUpgrade(current.bundle, bundle);
  if (!full.ok || !full.manifest) return { ok: false, status: 422, error: "upgrade is not valid", errors: full.errors };
  const { ok: _ok, errors: _errors, manifest, ...report } = full;
  if (!rollback) {
    const scopeErrors = [...(await eventScopeErrors(env, manifest)), ...(await logoErrors(env, manifest)), ...kitErrors(bundle)];
    if (scopeErrors.length > 0) return { ok: false, status: 422, error: "upgrade is not valid", errors: scopeErrors };
  }
  const compile = await compileErrors(bundle);
  if (compile.length > 0) return { ok: false, status: 422, error: "worker.ts does not compile, so no sign-off was requested", errors: compile };
  const ticket = await approvalQueue(env).create({
    plugin: current.name,
    scope: "kernel.upgrade",
    title: rollback
      ? `Roll back ${current.name} ${current.version} to the code of ${rollback.restoredVersion}, as ${manifest.version}${report.needsConsent ? " (new permissions)" : ""}`
      : catalog?.replacesOwn
        ? `Switch ${current.name} ${current.version} to the catalog version ${manifest.version}, replacing this workspace's own version${report.needsConsent ? " (new permissions)" : ""}`
        : `Upgrade ${current.name} ${current.version} to ${manifest.version}${catalog ? " from the catalog" : ""}${report.needsConsent ? " (new permissions)" : ""}`,
    request: {
      bundle,
      fromHash: current.hash,
      fromVersion: current.version,
      report,
      items: [...(await consentItems(env, manifest, installedManifest(current.bundle))), ...loosenedItems(report.loosenedEvents)],
      ...(catalog ? { catalog: catalogLabel(catalog) } : {}),
      ...(review ? { review } : {}),
      ...(rollback ? { rollback: { restoredVersion: rollback.restoredVersion, fromVersion: current.version, newerMigrations: rollback.newerMigrations, codeMigrations: rollback.codeMigrations } } : {}),
    },
  });
  return { ok: true, ticket, report };
}

// The installed bundle's manifest, or undefined when it does not parse.
function installedManifest(bundle: Bundle): Manifest | undefined {
  try {
    return JSON.parse(bundle["manifest.json"] ?? "") as Manifest;
  } catch {
    return undefined;
  }
}
