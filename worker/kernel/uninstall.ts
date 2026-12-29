// Uninstalling a plugin (issue #166, docs/loader.md "Uninstall path"). An
// Owner asks (the shell, on the plugin's own page, or MCP request_uninstall); the ask
// becomes a kernel.uninstall ticket that only an Owner can approve, like an
// install or an upgrade. Approving it stops the plugin, withdraws its pending
// tickets, ends its workflow runs and removes
// its keys. Its log stays. Its database is kept for KEEP_DATA_DAYS (the
// supervisor's alarm deletes it then), or deleted at once when the ticket
// says so. A later install of the same name chooses to restore that database
// or to start clean (install.ts, keptData).
import type { Bundle } from "../../contract/v0/validate.ts";
import { approvalQueue, signalTicket, type Approval } from "./approvals.ts";
import { missedDeletions } from "./deletion.ts";
import { errorMessage, plugins, type KernelEnv } from "./env.ts";
import { pluginLog } from "./events.ts";
import type { RequestResult } from "./install.ts";
import { forgetKeptData, KEEP_DATA_DAYS, recordKeptData, unregister } from "./registry.ts";
import { forgetAppearance } from "./appearance.ts";
import { DAY_MS } from "./time.ts";
import { deleteSecret, listSecrets } from "./vault.ts";
import { WEBSITE } from "./gateway.ts";
import { forgetInbound } from "./inbound.ts";
import { database } from "./schema.ts";
import { stopRunsOf } from "./workflows.ts";
import { endActivityOf } from "./activity.ts";
import { livePages, unpublishAllOf } from "./pages.ts";
import { activeApprovalsOf, endApprovalsOf, endListApprovals, listApprovalsEndedBy } from "./sends.ts";
import { usedBy } from "./uses.ts";
import { reviewDestination } from "./backups.ts";

export const UNINSTALL_SCOPE = "kernel.uninstall";

// What a reinstall does with a kept database.
export type KeptChoice = "restore" | "clean";
export const isKeptChoice = (v: unknown): v is KeptChoice => v === "restore" || v === "clean";

type UninstallRequest = { fromHash: string; fromVersion: string; displayName: string; deleteData: boolean };

export async function requestUninstall(env: KernelEnv, name: string, opts: { deleteData?: unknown } = {}): Promise<RequestResult> {
  if (opts.deleteData !== undefined && typeof opts.deleteData !== "boolean") return { ok: false, status: 400, error: "deleteData must be true or false" };
  const deleteData = opts.deleteData === true;
  const current = await plugins(env, name).installed();
  if (!current) return { ok: false, status: 404, error: "plugin is not installed" };
  const queue = approvalQueue(env);
  if ((await queue.list({ plugin: name, state: "pending", limit: 500 })).some((a) => a.scope === UNINSTALL_SCOPE)) {
    return { ok: false, status: 409, error: `an uninstall of ${name} is already waiting for sign-off` };
  }
  const manifest = JSON.parse(current.bundle["manifest.json"]) as { displayName?: string };
  const displayName = manifest.displayName ?? name;
  const request: UninstallRequest = { fromHash: current.hash, fromVersion: current.version, displayName, deleteData };
  const ticket = await queue.create({
    plugin: name,
    scope: UNINSTALL_SCOPE,
    title: `Uninstall ${displayName} ${current.version}${deleteData ? " and delete its data now" : ""}`,
    request,
  });
  return { ok: true, ticket };
}

// What approving the ticket would do now, read when the card is shown, so
// the approver sees the real tickets and runs (CLAUDE.md risk 3).
async function uninstallFacts(env: KernelEnv, plugin: string, self: string) {
  const db = await database(env);
  const runs = await db.prepare("SELECT COUNT(*) AS n FROM workflow_runs WHERE plugin = ? AND phase != 'done'").bind(plugin).first<{ n: number }>();
  const pending = (await approvalQueue(env).list({ plugin, state: "pending", limit: 500 })).filter((a) => a.approvalId !== self);
  return {
    // Its public pages, which the uninstall takes down (issue #255).
    livePages: (await livePages(env)).filter((p) => p.plugin === plugin).map((p) => p.path),
    pendingTickets: pending.length,
    runningWorkflows: runs?.n ?? 0,
    // Its approved items that may still send; the uninstall ends them.
    activeSendApprovals: await activeApprovalsOf(env, plugin),
    credentials: (await listSecrets(env, plugin)).map((s) => (s.name === WEBSITE ? "the website you named" : s.name)),
    // Issue #349: the installed plugins that use this one, and what of it.
    usedBy: await usedBy(env, plugin),
  };
}

// The shell's payload for a kernel.uninstall ticket. Kernel facts only;
// `displayName` and versions are the plugin's text and the shell marks them.
export async function uninstallPayload(env: KernelEnv, a: Approval): Promise<Record<string, unknown>> {
  const req = a.request as UninstallRequest;
  const base = { kind: "plugin_uninstall", fromVersion: req.fromVersion, deleteData: req.deleteData, keepDays: KEEP_DATA_DAYS };
  if (a.state !== "pending") return base;
  const installed = await plugins(env, a.plugin).installed();
  return {
    ...base,
    // The version installed now; if it is not the one the ticket was made
    // against, approving it is refused (the supervisor checks fromHash).
    installedVersion: installed?.version ?? null,
    sameVersion: installed?.hash === req.fromHash,
    ...(await uninstallFacts(env, a.plugin, a.approvalId)),
    // Issue #436: the automation approvals (any plugin's) it ends, because
    // their emails show a list it provides.
    ...(await listEndsAfterUninstall(env, a.plugin)),
  };
}

// The kept-data part of an install payload (issue #166): present only when
// there is kept data or the ticket chose what to do with it.
// It names the uninstalled plugin (its display name and author, the plugin's
// own text) and says whether the new bundle's worker.ts is the code that
// was uninstalled, so the approver can tell a reinstall from a different
// plugin under the same name taking the data over.
export async function keptDataView(env: KernelEnv, plugin: string, choice: KeptChoice | undefined, next: Bundle): Promise<Record<string, unknown>> {
  const sup = plugins(env, plugin);
  const kept = await sup.keptData();
  if (!kept && !choice) return {};
  let about: Record<string, unknown> = {};
  if (kept) {
    const old = await sup.versionBundle(kept.hash);
    let m: { displayName?: unknown; author?: { name?: unknown } } = {};
    try {
      m = JSON.parse(old?.["manifest.json"] ?? "{}");
    } catch {}
    about = {
      version: kept.version,
      uninstalledAt: kept.uninstalledAt,
      deleteAfter: kept.deleteAfter,
      displayName: typeof m.displayName === "string" ? m.displayName : plugin,
      author: typeof m.author?.name === "string" ? m.author.name : null,
      sameCode: old !== null && old["worker.ts"] === next["worker.ts"],
      // Contacts deleted on request while it was uninstalled: it was never
      // told, so restored data may still hold them (issue #163).
      missedDeletions: await missedDeletions(env, plugin, kept.uninstalledAt),
    };
  }
  return { keptData: { choice: choice ?? null, exists: kept !== null, ...about } };
}

// Issue #166: withdraws every pending ticket an earlier install of `name`
// left behind (other install requests stay). Only while the name is not
// installed: a live plugin's tickets are its own.
export async function withdrawLeftovers(env: KernelEnv, name: string): Promise<string[]> {
  if (await plugins(env, name).installed()) return [];
  const reason = `The plugin ${name} was uninstalled before this request was decided, so it was withdrawn and nothing was performed.`;
  const ids = await approvalQueue(env).withdrawPending(name, reason, "kernel.install");
  for (const id of ids) await signalTicket(env, id);
  return ids;
}

// The performer of an approved kernel.uninstall ticket. The supervisor goes
// first: once its install row is gone nothing of the plugin runs. The rest
// cleans up what is keyed by the plugin's name; a step that fails is listed
// in `warnings` and does not undo the uninstall.
export async function performUninstall(env: KernelEnv, a: Approval): Promise<Record<string, unknown>> {
  const req = a.request as UninstallRequest;
  const by = a.decidedBy?.userId ?? "unknown";
  const keepUntil = new Date(Date.now() + KEEP_DATA_DAYS * DAY_MS).toISOString();
  const r = await plugins(env, a.plugin).uninstall({ fromHash: req.fromHash, deleteData: req.deleteData, keepUntil });
  if (!r.ok) {
    const reason = `The plugin was not uninstalled: ${r.error}.`;
    return { ok: false, error: reason, reason };
  }
  const warnings: string[] = [];
  const step = async <T>(what: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      warnings.push(`${what}: ${errorMessage(err)}`);
      return fallback;
    }
  };
  const name = a.plugin;
  await step("remove from the plugin list", () => unregister(env, name), undefined);
  await step("give back the theme and layout", () => forgetAppearance(env, name), undefined);
  // Its pages come down and its send approvals end, so a later install of
  // the name starts with neither.
  await step("take its pages down", () => unpublishAllOf(env, name), 0);
  await step("end its send approvals", () => endApprovalsOf(env, name), undefined);
  // Issue #436: and every flow whose emails show a list it provided.
  await step("end the flows showing its lists", () => endListApprovals(env, name), undefined);
  // Issue #351: its approval as the backup destination ends with it.
  await step("end its approval as the backup destination", () => reviewDestination(env, name), false);
  const reason = `The plugin ${name} was uninstalled (sign-off ${a.approvalId}), so this request was withdrawn and nothing was performed.`;
  const withdrawn = await step("withdraw its waiting sign-offs", async () => approvalQueue(env).withdrawPending(name, reason), [] as string[]);
  for (const id of withdrawn) await signalTicket(env, id);
  const runs = await step("stop its workflow runs", () => stopRunsOf(env, name, `plugin ${name} was uninstalled`), 0);
  await step("end its reported activity", () => endActivityOf(env, name), 0);
  // Keys are not kept with the data: a reinstall asks the Owner for them
  // again, so a key never outlives the plugin it was given to.
  const keys = await step(
    "remove its keys",
    async () => {
      let n = 0;
      for (const s of await listSecrets(env, name)) if (await deleteSecret(env, name, s.name)) n++;
      // Issue #341: the keys outside systems call it with, and its public
      // call setting, so a later install of the name starts with neither.
      return n + (await forgetInbound(env, name));
    },
    0,
  );
  await step(
    "record the kept data",
    () => (r.dataKeptUntil ? recordKeptData(env, { name, displayName: req.displayName, version: r.version, uninstalledAt: new Date().toISOString(), deleteAfter: r.dataKeptUntil, uninstalledBy: by }) : forgetKeptData(env, name)),
    undefined,
  );
  const data = r.dataKeptUntil ? `Its database is kept until ${r.dataKeptUntil}.` : "Its database was deleted.";
  await step(
    "write the log",
    () =>
      pluginLog(
        env,
        name,
        "plugin.uninstalled",
        `Plugin ${name} ${r.version} was uninstalled by workspace user ${by} (sign-off ${a.approvalId}). ${withdrawn.length} waiting sign-off${withdrawn.length === 1 ? " was" : "s were"} withdrawn, ${runs} workflow run${runs === 1 ? " was" : "s were"} stopped and ${keys} key${keys === 1 ? " was" : "s were"} removed. ${data}`,
        // A step that failed is in the log too, so the Owner can find it.
        { approvalId: a.approvalId, version: r.version, withdrawn, workflowsStopped: runs, keysRemoved: keys, dataKeptUntil: r.dataKeptUntil, ...(warnings.length ? { warnings: [...warnings] } : {}) },
      ),
    undefined,
  );
  return { ok: true, version: r.version, withdrawn: withdrawn.length, workflowsStopped: runs, keysRemoved: keys, dataKeptUntil: r.dataKeptUntil, ...(warnings.length ? { warnings } : {}) };
}

// An Owner deletes a kept database now (issue #166). Returns false when there
// was none (the plugin is installed again, or it was already deleted).
export async function deleteKeptData(env: KernelEnv, name: string, by: { userId: string }): Promise<boolean> {
  const kept = await plugins(env, name).deleteKeptData();
  // The list entry goes either way: it only mirrors the supervisor.
  await forgetKeptData(env, name);
  if (!kept) return false;
  try {
    await pluginLog(env, name, "plugin.data-deleted", `The kept database of plugin ${name} ${kept.version} was deleted by workspace user ${by.userId}.`, { version: kept.version, by: by.userId });
  } catch (err) {
    console.error(`could not log the deletion of the kept data of ${name}: ${errorMessage(err)}`);
  }
  return true;
}

async function listEndsAfterUninstall(env: KernelEnv, plugin: string): Promise<Record<string, unknown>> {
  const e = await listApprovalsEndedBy(env, plugin, null);
  return e.length ? { listEnds: e } : {};
}
