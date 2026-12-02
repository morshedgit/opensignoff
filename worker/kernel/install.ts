// Install and upgrade requests. A bundle is validated in the kernel and then
// becomes an approval ticket; nothing is compiled, loaded or migrated until
// that ticket is approved (approvals.ts calls PluginSupervisor.install).
// Every caller (the test routes now, the MCP server and git sync later) goes
// through these two functions.
import type { ApprovalItem, ApprovalTicket } from "../../contract/v0/types.ts";
import { effectiveScopes, SCOPES, validateBundle, validateUpgrade, type Bundle, type BundleError, type Manifest, type UpgradeReport } from "../../contract/v0/validate.ts";
import { approvalQueue } from "./approvals.ts";
import { plugins, type KernelEnv } from "./env.ts";

export type ConsentReport = Omit<UpgradeReport, "ok" | "errors" | "manifest">;

export type RequestResult =
  | { ok: true; ticket: ApprovalTicket; report?: ConsentReport }
  | { ok: false; status: 400 | 404 | 409 | 422; error: string; errors?: BundleError[] };

export const isBundle = (b: unknown): b is Bundle => typeof b === "object" && b !== null && !Array.isArray(b) && Object.values(b).every((v) => typeof v === "string");

// What the approver is told about permissions: the consent text of every
// effective scope and the hosts. The files themselves are in request.bundle
// (and, for an upgrade, the installed bundle), so the approver UI shows the
// real files and the real diff from there. They are not copied into the
// items, which keeps a ticket for a bundle near 1 MiB within one row.
function consentItems(manifest: Manifest): ApprovalItem[] {
  const items: ApprovalItem[] = effectiveScopes(manifest.scopes).map((name) => {
    const s = SCOPES.find((x) => x.name === name)!;
    return { kind: "text", label: `Permission: ${s.title}`, text: s.consent };
  });
  if (manifest.http) items.push({ kind: "text", label: "Websites", text: manifest.http.allowedHosts.join("\n") });
  return items;
}

export async function requestInstall(env: KernelEnv, bundle: unknown): Promise<RequestResult> {
  if (!isBundle(bundle)) return { ok: false, status: 400, error: "bundle must map paths to file text" };
  // The contract validator, running in the kernel Worker.
  const report = validateBundle(bundle);
  if (!report.ok || !report.manifest) return { ok: false, status: 422, error: "bundle is not valid", errors: report.errors };
  const manifest = report.manifest as Manifest & { displayName?: string };
  if (await plugins(env, manifest.name).installed()) return { ok: false, status: 409, error: `plugin ${manifest.name} is already installed; send an upgrade` };
  const ticket = await approvalQueue(env).create({
    plugin: manifest.name,
    scope: "kernel.install",
    title: `Install ${manifest.displayName ?? manifest.name} ${manifest.version}`,
    request: { bundle, items: consentItems(manifest) },
  });
  return { ok: true, ticket };
}

export async function requestUpgrade(env: KernelEnv, name: string, bundle: unknown): Promise<RequestResult> {
  if (!isBundle(bundle)) return { ok: false, status: 400, error: "bundle must map paths to file text" };
  const current = await plugins(env, name).installed();
  if (!current) return { ok: false, status: 404, error: "plugin is not installed" };
  const full = validateUpgrade(current.bundle, bundle);
  if (!full.ok || !full.manifest) return { ok: false, status: 422, error: "upgrade is not valid", errors: full.errors };
  const { ok: _ok, errors: _errors, manifest, ...report } = full;
  const ticket = await approvalQueue(env).create({
    plugin: current.name,
    scope: "kernel.upgrade",
    title: `Upgrade ${current.name} ${current.version} to ${manifest.version}${report.needsConsent ? " (new permissions)" : ""}`,
    request: { bundle, fromHash: current.hash, fromVersion: current.version, report, items: consentItems(manifest) },
  });
  return { ok: true, ticket, report };
}
