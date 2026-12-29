// Backups (issue #351, docs/kernel.md section 34): a scheduled, encrypted
// export of the whole workspace, its destinations, retention, a dry run, a
// restore into an empty workspace or over this one (issue #400, after a
// safety backup), and the monthly self-check.
//
// The core makes the backup, because only the core can read everything. A
// destination (the R2 binding BACKUP_BUCKET, or a plugin with
// backup.destination) only carries the sealed parts and the manifest.
//
// Every run is a row in backup_runs, advanced in steps by the minute cron
// (and at once by "Back up now"): each step claims the row with a lease,
// does at most RUN_STEP_MS of work in whole parts, and saves its cursor
// after each part, so a large workspace is exported across many
// invocations, each inside the Worker's CPU, memory and subrequest limits,
// and a step that dies is taken up again from the last part it saved.
import { approvalQueue, APPROVALS_SCHEMA_VERSION, CORE_REQUESTER, signalTicket } from "./approvals.ts";
import {
  addTally,
  BACKUP_FORMAT,
  BACKUP_ID,
  BackupKeyError,
  cellOf,
  FILE_SLICE,
  fromB64url,
  gunzip,
  headerSignature,
  gzip,
  b64url,
  hex,
  jsonBody,
  lastDue,
  manifestName,
  newBackupId,
  newBackupKey,
  newDataKey,
  open,
  openManifest,
  PART_TARGET,
  partName,
  PartWriter,
  readBackupKey,
  readHeader,
  readRecords,
  retentionProblem,
  rowHash,
  scheduleProblem,
  seal,
  sealManifest,
  sha256Hex,
  sliceHash,
  newestFirst,
  toDelete,
  unwrapKey,
  valueOf,
  wrapKey,
  type BackupManifest,
  type Cell,
  type Retention,
  type Schedule,
  type Tally,
} from "./backup-format.ts";
import { errorMessage, plugins, testMode, type KernelEnv } from "./env.ts";
import { deleteContact } from "./deletion.ts";
import { fingerprints } from "./do-not-contact.ts";
import { isVaultKey, keyCheck, removeFromRing, RING_MAX, ringChecks, ringFullWords, ringKeys, ringList, takeOver } from "./key-ring.ts";
import { dropLoginsExcept, listUsers, moveLogins } from "./identity.ts";
import { forgetInbound } from "./inbound.ts";
import { KERNEL_ACTIVITY } from "./kernel-activity.ts";
import { installedPlugins, registryFields } from "./registry.ts";
import { database, KERNEL_MIGRATIONS } from "./schema.ts";
import type { LeftOut } from "./restore-staging.ts";
import { restoredPluginProblem, SUPERVISOR_SCHEMA_VERSION, type SupervisorState } from "./supervisor.ts";
import { notifyUsers } from "./team.ts";
import { deleteSecret, listSecrets, readSecret, storeStatement, VaultSealError } from "./vault.ts";
import { stopRunsOf } from "./workflows.ts";
import { effectiveScopes, RESERVED_NAMES, type Bundle, type Manifest } from "../../contract/v0/validate.ts";
import manifestSchema from "../../contract/v0/manifest.schema.json" with { type: "json" };

export const BACKUP_SCOPE = "kernel.backup";

// ---------------------------------------------------------------------------
// What is in a backup
// ---------------------------------------------------------------------------

// Every D1 table the archive holds, in the order a restore writes them
// (a table before the tables that refer to it).
export const BACKED_UP_TABLES: readonly string[] = [
  "users",
  "contacts",
  "timeline",
  "contact_field_values",
  "contact_tags",
  "consents",
  "contact_consents",
  "suppressions",
  "contact_deletions",
  "contact_deletion_plugins",
  "do_not_contact",
  "do_not_contact_removals",
  "suppression_removals",
  "plugins",
  "kept_plugin_data",
  "plugin_log",
  "appearance",
  "events",
  "notifications",
  "activity",
  "things",
  "thing_links",
  "item_approvals",
  "item_audience",
  "sends",
  "team_sends",
  "email_sender",
  "sender_identities",
  "sending_settings",
  "sending_limit_changes",
  "business_identity",
  "published_pages",
  "files",
  "file_versions",
  "public_files",
  "media_settings",
  "file_field_values",
  "file_field_tags",
  "approval_files",
  "approval_shares",
  "contact_events",
  "flow_runs",
  "send_links",
  "send_engagement",
  "inbound_public",
  "catalog_bundles",
];

// Every other D1 table, and why it is left out. A test checks that the two
// lists name every table of the schema, so a new table must be placed.
export const LEFT_OUT_TABLES: Readonly<Record<string, string>> = {
  _kernel_migrations: "this deploy's own record of its schema; a backup's manifest lists the migrations it was made at",
  vault: "secrets: plugins' keys and provider secrets are connected again after a restore",
  inbound_keys: "keys for calls from outside: their secrets are in the vault, so they are made again",
  mcp_tokens: "MCP tokens: each person makes a new one",
  sessions: "sign-in sessions: everyone signs in again",
  login_attempts: "rate counters",
  signin_providers: "sign-in providers: kept as they are here (their client secrets are in this deploy's vault)",
  signin_settings: "whether password sign-in is allowed: kept as it is here",
  user_logins: "links to sign-in providers: each person links again (the restoring Owner keeps theirs)",
  signin_used: "sign-ins that came back, kept only to refuse a replay",
  form_counters: "rate counters",
  send_counters: "rate counters",
  inbound_answers: "a 24-hour cache of answers to repeated calls",
  list_cache: "a short cache of the items plugins' lists gave for flow emails",
  previews: "throwaway previews",
  preview_loads: "throwaway previews",
  workflow_runs: "in-flight workflow state",
  contact_tag_counts: "kept by triggers from contact_tags",
  file_tag_counts: "kept by triggers from file_field_tags",
  backup_settings: "this deploy's own backup settings",
  backup_destination: "this deploy's own backup settings",
  backup_destination_next: "this deploy's own backup settings",
  backup_runs: "this deploy's own backup runs",
  backups: "this deploy's own backup list",
  backup_changes: "this deploy's own backup settings",
};

// The tables that must be empty for a restore (with at most one user, the
// Owner who restores). Plugins are checked apart: only backup destinations
// may be installed.
// Every backed-up table but these: the users (checked apart), their
// notifications (the restore deletes them), the plugins (checked apart), the
// plugin log and events a destination plugin's install leaves, and the
// do-not-contact list and suppressions (issue #400: kept through every
// restore, so going back never un-unsubscribes anyone). A row already here
// keeps its place: the backup's row with the same key is left out of the
// load and of the check (see withoutPresent). A setting saved on the new deploy
// (the business, file or sending limits) makes it not empty: it would
// replace the backup's.
const MAY_HOLD_ROWS = ["users", "notifications", "plugins", "plugin_log", "events", "do_not_contact", "do_not_contact_removals", "suppressions", "suppression_removals"];
const MUST_BE_EMPTY = BACKED_UP_TABLES.filter((t) => !MAY_HOLD_ROWS.includes(t));
// Issue #400: what a restore over this workspace keeps as it is: the
// restoring Owner's account (the users go in prepare, with their sessions),
// the stop lists, and the destination plugins' own rows.
const KEPT_OVER = ["users", "notifications", "do_not_contact", "do_not_contact_removals", "suppressions", "suppression_removals"];
// The tickets an empty workspace may hold: backup destinations, and the
// installs and upgrades of destination plugins (a restore over this
// workspace withdraws the pending ones of every other plugin, issue #404).
const KEPT_SCOPES = [BACKUP_SCOPE, "kernel.install", "kernel.upgrade"];

// Issue #400: the stop records a restore over this workspace never undoes.
// A row of these tables that the safety backup holds and the restored
// backup does not (a withdrawal of consent recorded here after the backup)
// is put back after the load, when its contact is here. A deletion on
// request is found by the do-not-contact entry it left (kept, above): a
// restored contact whose address was listed after the backup was made is
// deleted again through the kernel's own deletion.
// `since` (issue #404): the same rows as a SQL condition on rows recorded at
// or after a time (its one bound value). The empty stage reads those made
// since the safety backup started before it removes them, since one made
// after the export read its table is in neither the safety backup nor the
// backup; the reapply stage puts them back like the safety backup's own.
const STOP_ROWS: Readonly<Record<string, { stop: (cols: string[], row: Cell[]) => boolean; since: string }>> = {
  contact_consents: { stop: (cols, row) => row[cols.indexOf("basis")] === "withdrawn", since: "basis = 'withdrawn' AND created_at >= ?" },
};
// Issue #404: at most this many stop records made during the safety backup
// are kept in the cursor, which every later pass writes again; the restore
// mode lets almost none be written then. Past it the restore is refused
// before anything is removed (the next safety backup holds them).
const LATE_MAX = 500;
let lateMax = LATE_MAX;
// Issue #499: the most bytes of stop records a restore carries in its cursor
// in all (those read now and those taken over from restores that did not
// finish), half the size D1 allows a value, since each failed restore adds
// its own. The restore of the unfinished restore's own safety backup is
// never held to it, so it is the way past (it adds at most lateMax rows).
const LATE_HARD = 1_000_000;
let lateHard = LATE_HARD;
// Test-only: another ceiling (null: LATE_HARD).
export function lateHardForTest(n: number | null): void {
  lateHard = n ?? LATE_HARD;
}
// Test-only: another cap (null: LATE_MAX).
export function lateMaxForTest(n: number | null): void {
  lateMax = n ?? LATE_MAX;
}
// Issue #404: what a restore over this workspace does to a pending install
// or upgrade of a plugin it removes: the plugin it names is no longer here in
// the form it was asked for.
const REMOVED_TICKET = "The workspace was replaced by a restore from a backup, so this request was withdrawn and nothing was performed. Ask again if it is still needed.";
// How long a safety backup is kept whatever the retention settings say.
export const SAFETY_KEPT_DAYS = 30;

const RESTORED = "Restored from a backup. Ask again if it is still needed.";

// ---------------------------------------------------------------------------
// Limits of one step
// ---------------------------------------------------------------------------

// One step works about this long, then saves and stops; the next cron goes
// on. Well inside a cron invocation's 30 seconds of CPU and 15 minutes.
const RUN_STEP_MS = 20_000;
// A step's lease: another invocation takes the run up only after it. Each
// save renews it; the step gives it back when it returns. Longer than the
// longest a step can take (RUN_STEP_MS, then one more part whose plugin
// call may take up to the 5-minute call limit), with a margin, so a live
// step is never taken over; only a step whose isolate died is.
const LEASE_MS = 8 * 60_000;
// A run older than this is stuck and is ended (a large restore takes hours,
// not days). The scratch database's alarm wipes a run's rows past it too
// (restore-staging.ts), should the cron stop.
export const RUN_MAX_AGE_MS = 24 * 3_600_000;
// A page of a table: at most these rows, or about this many bytes.
const PAGE_ROWS = 500;
const PAGE_BYTES = 1024 * 1024;
// Test-only (issue #422): the rows of a page the restore's copy stage takes
// from the scratch database (null: PAGE_ROWS), so a test copies a table in
// several pages.
let copyRows = PAGE_ROWS;
export function copyRowsForTest(n: number | null): void {
  copyRows = n ?? PAGE_ROWS;
}
// The newest runs kept in the list.
const RUNS_KEPT = 50;

function partTarget(env: KernelEnv): number {
  const n = testMode(env) ? Number(env.TEST_BACKUP_PART_BYTES) : NaN;
  return Number.isInteger(n) && n > 0 ? Math.min(n, PART_TARGET) : PART_TARGET;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export class BackupInputError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = "input.invalid") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type SettingsRow = {
  public_key: string | null;
  key_created_at: string | null;
  key_created_by: string | null;
  enabled: number;
  frequency: Schedule["frequency"];
  day: number;
  time: string;
  time_zone: string;
  keep_daily: number;
  keep_weekly: number;
  keep_monthly: number;
  keep_yearly: number;
  last_due: number | null;
  missed_at: string | null;
  selfcheck_at: string | null;
  selfcheck_backup: string | null;
  selfcheck_ok: number | null;
  selfcheck_message: string | null;
  include_files: number;
  updated_at: string | null;
  updated_by: string | null;
};

async function settingsRow(env: KernelEnv): Promise<SettingsRow> {
  const db = await database(env);
  await db.prepare("INSERT OR IGNORE INTO backup_settings (id) VALUES (1)").run();
  return (await db.prepare("SELECT * FROM backup_settings WHERE id = 1").first<SettingsRow>())!;
}

const scheduleOf = (s: SettingsRow): Schedule => ({ frequency: s.frequency, day: s.day, time: s.time, timeZone: s.time_zone });
const retentionOf = (s: SettingsRow): Retention => ({ daily: s.keep_daily, weekly: s.keep_weekly, monthly: s.keep_monthly, yearly: s.keep_yearly });

async function logChange(env: KernelEnv, by: string | null, what: string): Promise<void> {
  const db = await database(env);
  await db.prepare("INSERT INTO backup_changes (id, at, by, what) VALUES (?, ?, ?, ?)").bind(crypto.randomUUID(), new Date().toISOString(), by, what).run();
}

// A new backup key. Shown once: the kernel keeps only its public half, and
// (issue #425) the key backups made for it are signed with, in the vault
// (sealed under VAULT_KEY), since this is the only moment it holds the
// private key that signing key is derived from. A second key replaces the
// first only when asked; backups made with the old key still need the old key.
export async function createKey(env: KernelEnv, userId: string, replace: boolean): Promise<{ key: string; publicKey: string }> {
  const s = await settingsRow(env);
  if (s.public_key && !replace) throw new BackupInputError("There is a backup key already. Replacing it means the backups made so far still need the old key.", 409, "backup.key_exists");
  const k = await newBackupKey();
  const db = await database(env);
  const now = new Date().toISOString();
  // The signing key and the public key change together, in one batch.
  await db.batch([
    await storeStatement(env, SIGNER_OWNER, SIGNER_NAME, JSON.stringify({ publicKey: k.publicKey, signKey: b64url(k.signKey) }), { userId }),
    db.prepare("UPDATE backup_settings SET public_key = ?, key_created_at = ?, key_created_by = ?, updated_at = ?, updated_by = ? WHERE id = 1").bind(k.publicKey, now, userId, now, userId),
  ]);
  await logChange(env, userId, s.public_key ? "Replaced the backup key" : "Created the backup key");
  return { key: k.key, publicKey: k.publicKey };
}

// Issue #425: the signing key of the backup key now, from the vault. Null
// when there is none for that public key: a key made before backups were
// signed, or a VAULT_KEY changed by hand since (the vault row no longer
// opens).
const SIGNER_OWNER = "_kernel";
const SIGNER_NAME = "backup-sign";
async function signerFor(env: KernelEnv, publicKey: string): Promise<Uint8Array | null> {
  // A row that does not open (VAULT_KEY changed) is null; a D1 error is thrown.
  let text: string | null = null;
  try {
    text = await readSecret(env, SIGNER_OWNER, SIGNER_NAME);
  } catch (err) {
    if (err instanceof VaultSealError) return null;
    throw err;
  }
  if (!text) return null;
  try {
    const v = JSON.parse(text) as { publicKey?: unknown; signKey?: unknown };
    return v.publicKey === publicKey && typeof v.signKey === "string" ? fromB64url(v.signKey) : null;
  } catch {
    return null;
  }
}
const NO_SIGNER = "This backup key cannot sign backups: it was made before backups were signed, or this deploy's VAULT_KEY was changed since it was made. Replace the backup key (Settings, Backups), keep the new one safe, then back up again.";

export async function setSettings(env: KernelEnv, input: unknown, userId: string): Promise<void> {
  const i = (input ?? {}) as Record<string, unknown>;
  const s = await settingsRow(env);
  const schedule: Schedule = {
    frequency: (i.frequency ?? s.frequency) as Schedule["frequency"],
    day: Number(i.day ?? s.day),
    time: String(i.time ?? s.time),
    timeZone: String(i.timeZone ?? s.time_zone),
  };
  const sp = scheduleProblem(schedule);
  if (sp) throw new BackupInputError(sp);
  const r: Retention = {
    daily: Number(i.keepDaily ?? s.keep_daily),
    weekly: Number(i.keepWeekly ?? s.keep_weekly),
    monthly: Number(i.keepMonthly ?? s.keep_monthly),
    yearly: Number(i.keepYearly ?? s.keep_yearly),
  };
  const rp = retentionProblem(r);
  if (rp) throw new BackupInputError(rp);
  const enabled = i.enabled === undefined ? s.enabled === 1 : i.enabled === true;
  if (i.includeFiles !== undefined && typeof i.includeFiles !== "boolean") throw new BackupInputError("includeFiles is true or false.");
  const includeFiles = i.includeFiles === undefined ? s.include_files === 1 : i.includeFiles === true;
  if (enabled && !s.public_key) throw new BackupInputError("Create a backup key first.");
  const db = await database(env);
  const now = new Date();
  // Turning the schedule on, or changing it, starts from now: a time already
  // past today is not run at once.
  await db
    .prepare("UPDATE backup_settings SET enabled = ?, frequency = ?, day = ?, time = ?, time_zone = ?, keep_daily = ?, keep_weekly = ?, keep_monthly = ?, keep_yearly = ?, include_files = ?, last_due = ?, updated_at = ?, updated_by = ? WHERE id = 1")
    .bind(enabled ? 1 : 0, schedule.frequency, schedule.day, schedule.time, schedule.timeZone, r.daily, r.weekly, r.monthly, r.yearly, includeFiles ? 1 : 0, lastDue(schedule, now.getTime()), now.toISOString(), userId)
    .run();
  const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const when = schedule.frequency === "daily" ? "daily" : schedule.frequency === "weekly" ? `weekly on ${days[schedule.day]}` : `monthly on day ${schedule.day}`;
  await logChange(env, userId, `${enabled ? "Scheduled backups" : "Turned scheduled backups off"}: ${when} at ${schedule.time} ${schedule.timeZone}; keep ${r.daily} daily, ${r.weekly} weekly, ${r.monthly} monthly, ${r.yearly} yearly; ${includeFiles ? "files included" : "files left out"}`);
}

// ---------------------------------------------------------------------------
// Destinations
// ---------------------------------------------------------------------------

type DestRow = { kind: "r2" | "plugin"; plugin: string | null; target: string; hosts: string; state: "pending" | "active"; approval_id: string | null; requested_by: string; requested_at: string; approved_at: string | null };

export type Destination = {
  label: string;
  identity: string;
  put(name: string, data: Uint8Array): Promise<void>;
  get(name: string): Promise<Uint8Array | null>;
  list(prefix: string): Promise<string[]>;
  delete(name: string): Promise<void>;
};

export class DestinationError extends Error {}

const TARGET = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,199}$/;

async function destRow(env: KernelEnv): Promise<DestRow | null> {
  const db = await database(env);
  return db.prepare("SELECT * FROM backup_destination WHERE id = 1").first<DestRow>();
}

// Issue #366: the place asked for, kept apart from the approved one until
// its ticket is approved, and where that ticket stands now (read from the
// approval queue): waiting, approved and being switched to, or ended
// without a switch (rejected, changes asked for, withdrawn, expired, or
// approved but the switch could not be applied).
type NextRow = { kind: "r2" | "plugin"; plugin: string | null; target: string; hosts: string; approval_id: string; requested_by: string; requested_at: string };
export type NextState = "pending" | "approved" | "rejected" | "changes_requested" | "withdrawn" | "expired" | "failed";
export type NextPlace = { kind: "r2" | "plugin"; plugin: string | null; target: string; hosts: string[]; approvalId: string; requestedAt: string; state: NextState; reason: string | null };

async function nextPlace(env: KernelEnv): Promise<NextPlace | null> {
  const db = await database(env);
  const row = await db.prepare("SELECT * FROM backup_destination_next WHERE id = 1").first<NextRow>();
  if (!row) return null;
  const a = await approvalQueue(env).get(row.approval_id);
  const v = a?.result?.value as { ok?: unknown; reason?: unknown } | undefined;
  const failed = a?.state === "approved" && v !== undefined && v !== null && typeof v === "object" && v.ok === false;
  const state: NextState = !a ? "withdrawn" : failed ? "failed" : a.state;
  return {
    kind: row.kind,
    plugin: row.plugin,
    target: row.target,
    hosts: JSON.parse(row.hosts),
    approvalId: row.approval_id,
    requestedAt: row.requested_at,
    state,
    reason: failed && typeof v?.reason === "string" ? v.reason : null,
  };
}

const placeWords = (p: { kind: "r2" | "plugin"; plugin: string | null; target: string }) => (p.kind === "r2" ? `this deploy's own backup storage, in the folder ${p.target}` : `plugin ${p.plugin}, at ${p.target}`);

// What happened to a place asked for that was not switched to, in plain
// words, or null while it waits or is being switched to.
export function endedWords(n: Pick<NextPlace, "state" | "reason">): string | null {
  switch (n.state) {
    case "rejected":
      return "was rejected; ask again";
    case "changes_requested":
      return "was sent back with changes asked for; ask again";
    case "withdrawn":
      return "was withdrawn; ask again";
    case "expired":
      return "expired before anyone signed it off; ask again";
    case "failed":
      return `was approved but could not be applied${n.reason ? ` (${n.reason.replace(/\.$/, "")})` : ""}; ask again`;
    default:
      return null;
  }
}

function hostsOf(m: Manifest | undefined): string[] {
  return [...(m?.http?.allowedHosts ?? [])].sort();
}

// The plugins that can be a destination: installed, holding the scope.
// Issue #366: with how each names its place (manifest `backup`), or null.
async function destinationPlugins(env: KernelEnv): Promise<{ name: string; displayName: string; version: string; hosts: string[]; placeLabel: string | null; placeExample: string | null }[]> {
  return (await installedPlugins(env))
    .filter((p) => effectiveScopes(p.manifest.scopes).includes("backup.destination"))
    .map((p) => ({ name: p.name, displayName: p.displayName, version: p.version, hosts: hostsOf(p.manifest), placeLabel: p.manifest.backup?.placeLabel ?? null, placeExample: p.manifest.backup?.placeExample ?? null }));
}

export type DestinationRequest = { kind: "r2" | "plugin"; plugin: string | null; version: string | null; target: string; hosts: string[] };

// An Owner asks for a destination; a kernel.backup ticket an Owner signs off.
export async function requestDestination(env: KernelEnv, input: unknown, userId: string): Promise<{ approvalId: string }> {
  const i = (input ?? {}) as Record<string, unknown>;
  const kind = i.kind;
  const target = typeof i.target === "string" ? i.target.trim() : "";
  if (!TARGET.test(target) || target.includes("..")) throw new BackupInputError("Where to keep them must be 1 to 200 letters, digits, dots, dashes, underscores or slashes, starting with a letter or digit.");
  let req: DestinationRequest;
  if (kind === "r2") {
    if (!env.BACKUP_BUCKET) throw new BackupInputError("This deploy has no backup storage of its own (docs/deploy.md says how to add it).", 409, "backup.no_bucket");
    req = { kind: "r2", plugin: null, version: null, target, hosts: [] };
  } else if (kind === "plugin") {
    const p = (await destinationPlugins(env)).find((x) => x.name === i.plugin);
    if (!p) throw new BackupInputError("That plugin is not installed or cannot store backups (it needs backup.destination).", 404, "plugin.unknown");
    req = { kind: "plugin", plugin: p.name, version: p.version, target, hosts: p.hosts };
    // Issue #353: check the connection first, with a read-only list of the
    // place, so a wrong address, bucket or key is said now, not at the
    // first run after the approval. Nothing is written: the plugin's
    // transfer may only read during this call.
    try {
      await plugins(env, p.name).callBackup("list", { target, prefix: "" }, { check: true });
    } catch (err) {
      throw new BackupInputError(`The plugin could not reach ${target}, so nothing was asked: ${errorMessage(err)}`, 400, "backup.destination_unreachable");
    }
  } else throw new BackupInputError("A destination is the R2 bucket (r2) or a plugin (plugin).");
  const queue = approvalQueue(env);
  if ((await queue.list({ plugin: CORE_REQUESTER, state: "pending", limit: 500 })).some((a) => a.scope === BACKUP_SCOPE)) {
    throw new BackupInputError("A backup destination is already waiting for an Owner's sign-off.", 409, "backup.destination_pending");
  }
  const where = placeWords(req);
  const t = await queue.create({ plugin: CORE_REQUESTER, scope: BACKUP_SCOPE, title: `Upload scheduled encrypted backups to ${where}`, request: req, requestedBy: userId });
  // Issue #366: the approved place, if any, stays as it is: backups keep
  // going there until this one is approved.
  const db = await database(env);
  await db
    .prepare("INSERT OR REPLACE INTO backup_destination_next (id, kind, plugin, target, hosts, approval_id, requested_by, requested_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?)")
    .bind(req.kind, req.plugin, req.target, JSON.stringify(req.hosts), t.approvalId, userId, new Date().toISOString())
    .run();
  await logChange(env, userId, `Asked for the backup destination ${where}`);
  return { approvalId: t.approvalId };
}

// The card of a kernel.backup ticket: what approving it allows, and whether
// it still matches what is installed now (read now, so the digest changes).
export async function destinationPayload(env: KernelEnv, a: { request: unknown; state: string }): Promise<Record<string, unknown>> {
  const r = a.request as DestinationRequest;
  let current: { version: string; hosts: string[] } | null = null;
  if (r.kind === "plugin" && a.state === "pending") {
    const p = (await destinationPlugins(env)).find((x) => x.name === r.plugin);
    current = p ? { version: p.version, hosts: p.hosts } : null;
  }
  return {
    kind: "backup_destination",
    destination: r.kind,
    plugin: r.plugin,
    version: r.version,
    target: r.target,
    hosts: r.hosts,
    ...(a.state === "pending" ? { sameAsInstalled: r.kind === "r2" ? true : current !== null && current.version === r.version && JSON.stringify(current.hosts) === JSON.stringify(r.hosts) } : {}),
  };
}

// The performer: the destination becomes active, if it is still the one
// asked for and the plugin still has the hosts the card showed.
export async function performDestination(env: KernelEnv, a: { approvalId: string; request: unknown; decidedBy?: { userId: string } | null }): Promise<unknown> {
  const r = a.request as DestinationRequest;
  const db = await database(env);
  const next = await db.prepare("SELECT * FROM backup_destination_next WHERE id = 1").first<NextRow>();
  const fail = (reason: string) => ({ ok: false, error: reason, reason });
  if (!next || next.approval_id !== a.approvalId) return fail("Another backup destination was asked for after this one, so nothing changed.");
  if (r.kind === "plugin") {
    const p = (await destinationPlugins(env)).find((x) => x.name === r.plugin);
    if (!p || p.version !== r.version || JSON.stringify(p.hosts) !== JSON.stringify(r.hosts)) return fail("The plugin changed after this was asked for (its version or its web addresses), so nothing changed. Ask again.");
  }
  // Issue #366: the switch. The approved place is replaced by this one in
  // one batch, and the place asked for is gone.
  await db.batch([
    db
      .prepare("INSERT OR REPLACE INTO backup_destination (id, kind, plugin, target, hosts, state, approval_id, requested_by, requested_at, approved_at) VALUES (1, ?, ?, ?, ?, 'active', ?, ?, ?, ?)")
      .bind(next.kind, next.plugin, next.target, next.hosts, next.approval_id, next.requested_by, next.requested_at, new Date().toISOString()),
    db.prepare("DELETE FROM backup_destination_next WHERE id = 1 AND approval_id = ?").bind(a.approvalId),
  ]);
  await logChange(env, a.decidedBy?.userId ?? null, `Approved the backup destination ${r.kind === "r2" ? "this deploy's own backup storage" : `plugin ${r.plugin}`} at ${r.target}`);
  return { ok: true };
}

// The active destination, checked against what is installed now. An upgrade
// that changed the plugin's hosts, or an uninstall, ends the approval.
// Called when a plugin is uninstalled or upgraded: the approval of a
// destination that is this plugin ends when it is gone, no longer holds
// backup.destination, or lists other web addresses than were approved.
export async function reviewDestination(env: KernelEnv, plugin: string): Promise<boolean> {
  const row = await destRow(env);
  if (!row || row.kind !== "plugin" || row.plugin !== plugin || row.state !== "active") return false;
  const p = (await destinationPlugins(env)).find((x) => x.name === plugin);
  if (p && JSON.stringify(p.hosts) === JSON.stringify(JSON.parse(row.hosts))) return false;
  const db = await database(env);
  await db.prepare("UPDATE backup_destination SET state = 'pending', approval_id = NULL WHERE id = 1 AND kind = 'plugin' AND plugin = ?").bind(plugin).run();
  const why = p ? "changed its web addresses" : "was uninstalled or no longer stores backups";
  await logChange(env, null, `The backup destination plugin ${plugin} ${why}; its approval ended`);
  await tellOwners(env, "Backups have no destination", `The backup destination plugin ${plugin} ${why}, so its approval ended. Backups stop until an Owner approves a destination again in Settings, Backups.`);
  return true;
}

// Issue #366: one place backups are kept, as approved: a run freezes it
// when it starts (backup_runs.place) and a kept backup records it
// (backups.place), so neither follows a later switch.
export type Place = { kind: "r2" | "plugin"; plugin: string | null; target: string; hosts: string[]; approvalId: string | null };

const placeIdentity = (p: Pick<Place, "kind" | "plugin" | "target">) => (p.kind === "r2" ? `r2:${p.target}` : `plugin:${p.plugin}:${p.target}`);

// The place approved now, checked against what is installed now (a plugin
// that changed its hosts or is gone ends the approval), or a plain message
// saying what to do first.
async function approvedPlace(env: KernelEnv): Promise<Place> {
  const row = await destRow(env);
  // Issue #366: what to do next, in plain words, for each way there is none.
  if (!row || row.state !== "active") {
    const next = await nextPlace(env);
    const ended = next ? endedWords(next) : null;
    if (next && !ended) throw new DestinationError(`Where backups are kept (${placeWords(next)}) is still waiting for an Owner's sign-off. Approve it in Approvals first, then back up.`);
    if (next && ended) throw new DestinationError(`The place asked for (${placeWords(next)}) ${ended}. Choose where to keep backups and approve it first.`);
    if (row) throw new DestinationError("The approval of where backups are kept ended (its plugin changed or was removed). Choose where to keep backups and approve it again first.");
    throw new DestinationError("Choose where to keep backups and approve it first: in Settings, Backups, under Where backups are kept, pick a place and ask for approval, then approve it in Approvals.");
  }
  if (row.kind === "plugin") {
    const p = (await destinationPlugins(env)).find((x) => x.name === row.plugin);
    if (!p || JSON.stringify(p.hosts) !== JSON.stringify(JSON.parse(row.hosts))) {
      const db = await database(env);
      await db.prepare("UPDATE backup_destination SET state = 'pending', approval_id = NULL WHERE id = 1").run();
      await logChange(env, null, `The backup destination plugin ${row.plugin} was ${p ? "changed (its web addresses)" : "uninstalled"}; its approval ended`);
      throw new DestinationError(`The backup destination plugin ${row.plugin} ${p ? "changed its web addresses" : "is not installed"}; an Owner must approve a destination again.`);
    }
  }
  return { kind: row.kind, plugin: row.plugin, target: row.target, hosts: JSON.parse(row.hosts), approvalId: row.approval_id };
}

export async function activeDestination(env: KernelEnv): Promise<Destination> {
  return placeDestination(env, await approvedPlace(env));
}

// The run's own place. A backup writes only while that place is still the
// one approved (the same ticket): a switch to another place, or the end of
// its approval, stops the run, so one backup never spans two places. A dry
// run and a restore only read, from the place the backup was kept.
async function runDestination(w: Work): Promise<Destination> {
  const place = w.row.place ? (JSON.parse(w.row.place) as Place) : null;
  if (!place) throw new DestinationError("this run does not say where it was going");
  if (w.row.kind === "backup") {
    const row = await destRow(w.env);
    if (!row || row.state !== "active" || row.approval_id !== place.approvalId) {
      throw new DestinationError(
        row?.state === "active"
          ? `where backups are kept was switched to ${placeWords(row)} while it ran, so it stopped and nothing of it stays at ${placeWords(place)}; the next backup goes to the new place`
          : `the approval of ${placeWords(place)} ended while it ran, so it stopped`,
      );
    }
  }
  return placeDestination(w.env, place);
}

// A place's storage: this deploy's own bucket, or the plugin, which must be
// installed with the web addresses the place was approved with.
async function placeDestination(env: KernelEnv, row: Place): Promise<Destination> {
  if (row.kind === "r2") {
    const bucket = env.BACKUP_BUCKET;
    if (!bucket) throw new DestinationError("This deploy's own backup storage is not there any more (it was removed from the deploy).");
    const key = (name: string) => `${row.target}/${name}`;
    return {
      label: `this deploy's own backup storage, folder ${row.target}`,
      identity: placeIdentity(row),
      async put(name, data) {
        await bucket.put(key(name), data);
      },
      async get(name) {
        const o = await bucket.get(key(name));
        return o ? new Uint8Array(await o.arrayBuffer()) : null;
      },
      async list(prefix) {
        const out: string[] = [];
        let cursor: string | undefined;
        do {
          const l = await bucket.list({ prefix: key(prefix), cursor, limit: 1000 });
          for (const o of l.objects) out.push(o.key.slice(row.target.length + 1));
          cursor = l.truncated ? l.cursor : undefined;
        } while (cursor);
        return out;
      },
      async delete(name) {
        await bucket.delete(key(name));
      },
    };
  }
  const p = (await destinationPlugins(env)).find((x) => x.name === row.plugin);
  if (!p || JSON.stringify(p.hosts) !== JSON.stringify(row.hosts)) {
    throw new DestinationError(`The backup destination plugin ${row.plugin} ${p ? "changed its web addresses" : "is not installed"}, so ${placeWords(row)} cannot be reached through it.`);
  }
  const sup = plugins(env, p.name);
  const call = async (op: "put" | "get" | "list" | "delete", input: Record<string, unknown>) => {
    try {
      return await sup.callBackup(op, { target: row.target, ...input });
    } catch (err) {
      throw new DestinationError(`plugin ${p.name} could not ${op} ${String(input.name ?? input.prefix ?? "")}: ${errorMessage(err)}`);
    }
  };
  return {
    label: `plugin ${p.displayName}, ${row.target}`,
    identity: placeIdentity(row),
    async put(name, data) {
      await call("put", { name, data });
    },
    async get(name) {
      const r = await call("get", { name });
      if (r === null || r === undefined) return null;
      if (r instanceof Uint8Array) return r;
      if (r instanceof ArrayBuffer) return new Uint8Array(r);
      throw new DestinationError(`plugin ${p.name} returned something other than bytes for ${name}`);
    },
    async list(prefix) {
      const r = await call("list", { prefix });
      if (!Array.isArray(r) || !r.every((x) => typeof x === "string")) throw new DestinationError(`plugin ${p.name} did not list names`);
      return r as string[];
    },
    async delete(name) {
      await call("delete", { name });
    },
  };
}

// ---------------------------------------------------------------------------
// Keys held only while a run lasts
// ---------------------------------------------------------------------------

async function runKey(env: KernelEnv): Promise<CryptoKey> {
  const secret = env.VAULT_KEY?.trim();
  if (!secret) throw new Error("the vault key (VAULT_KEY) is not configured");
  const raw = Uint8Array.from(atob(secret), (c) => c.charCodeAt(0));
  const base = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode("opensignoff-backup-run-v1") }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
async function sealRunKey(env: KernelEnv, runId: string, raw: Uint8Array): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(runId) }, await runKey(env), raw));
  return `${b64url(iv)}.${b64url(ct)}`;
}
async function openRunKey(env: KernelEnv, runId: string, sealed: string): Promise<Uint8Array> {
  const [iv, ct] = sealed.split(".");
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64url(iv), additionalData: new TextEncoder().encode(runId) }, await runKey(env), fromB64url(ct)));
}

// A check of VAULT_KEY that does not reveal it: the do-not-contact list and
// the suppression lookups are keyed by it.
export async function vaultCheck(env: KernelEnv): Promise<string> {
  const secret = env.VAULT_KEY?.trim();
  if (!secret) throw new Error("the vault key (VAULT_KEY) is not configured");
  return keyCheck(secret);
}

// Issue #392: the keys a backup carries (vaultKeys), sealed under its data
// key on their own, so the manifest as read holds none.
async function sealVaultKeys(env: KernelEnv, raw: Uint8Array, backupId: string): Promise<string> {
  return b64url(await seal(raw, backupId, "vault-keys", new TextEncoder().encode(JSON.stringify(await ringKeys(env)))));
}

// Issue #392: what a restore of this backup does about the vault key, the
// same for the dry run and the restore. `keys`: those the backup carries
// that this deploy's ring (key-ring.ts) lacks, taken over when the restore
// starts. `vault` (issue #425): "same" when it was made with this deploy's
// key, "held" when with a key this deploy took over before (nothing new is
// kept), "taken over" when its keys go into the ring now. Refused: keys that
// do not open or are not the ones it was made with, none at all, and a ring
// that would pass RING_MAX keys. The keys never go in a message, a cursor or
// a report.
type VaultState = "same" | "held" | "taken over";
type KeyPlan = { ok: true; keys: string[]; vault: VaultState } | { ok: false; why: string };
async function vaultKeyPlan(env: KernelEnv, m: BackupManifest, raw: Uint8Array): Promise<KeyPlan> {
  const here = await ringChecks(env);
  if (!m.vaultKeys) return { ok: false, why: "it carries no vault keys" };
  let keys: unknown;
  try {
    keys = JSON.parse(new TextDecoder().decode(await open(raw, m.backupId, "vault-keys", fromB64url(m.vaultKeys))));
  } catch {
    return { ok: false, why: "the vault keys it carries do not decrypt: the manifest was changed, or belongs to another backup" };
  }
  if (!Array.isArray(keys) || !keys.length || !keys.every(isVaultKey)) return { ok: false, why: "the vault keys it carries are not vault keys" };
  if ((await keyCheck(keys[0])) !== m.vaultCheck) return { ok: false, why: "the vault keys it carries are not the ones it was made with" };
  const missing: string[] = [];
  const seen = new Set(here);
  for (const k of keys as string[]) {
    const check = await keyCheck(k);
    if (seen.has(check)) continue;
    seen.add(check);
    missing.push(k.trim());
  }
  if (here.length + missing.length > RING_MAX) return { ok: false, why: ringFullWords(here.length, missing.length) };
  return { ok: true, keys: missing, vault: m.vaultCheck === here[0] ? "same" : missing.length ? "taken over" : "held" };
}
function vaultKeyWords(p: KeyPlan): string {
  if (!p.ok) return p.why;
  if (p.vault === "same") return "this deploy's VAULT_KEY is the one it was made with";
  if (p.vault === "held") return "made with another VAULT_KEY that this deploy already took over in an earlier restore, so nothing new is kept: the do-not-contact list, suppressions and links in emails already sent keep working";
  return "vault key: taken over from the backup. It was made with another VAULT_KEY; the restore keeps that key in this deploy's vault, sealed under this deploy's own VAULT_KEY, so the do-not-contact list, suppressions and links in emails already sent keep working, and everything new is signed with this deploy's key";
}

// Issue #425: every plugin a backup names (its list, its sections, its
// records) must have a name a plugin can have: the contract's pattern, and
// not one the kernel keeps for itself. Anything else (such as "_kernel") is
// refused before the restore empties, loads or removes anything by that name.
const PLUGIN_NAME = new RegExp(manifestSchema.properties.name.pattern);
const pluginNameOk = (name: unknown): name is string => typeof name === "string" && PLUGIN_NAME.test(name) && !RESERVED_NAMES.includes(name);
function pluginNamesProblem(m: BackupManifest): string | null {
  const names = [...(Array.isArray(m.plugins) ? m.plugins : [null]), ...Object.keys(m.sections ?? {}).filter((k) => k.startsWith("plugin:")).map((k) => k.split(":")[1])];
  const bad = names.find((n) => !pluginNameOk(n));
  return bad === undefined ? null : `it names a plugin ${JSON.stringify(String(bad).slice(0, 60))}, which is not a name a plugin can have`;
}

// Issue #425: the D1 list of installed plugins is a read copy of what each
// plugin's supervisor holds (registry.ts). A backup's row must be the copy
// its validated bundle gives; a dry run compares the two (by hash), and a
// restore writes the row from the bundle the supervisor took.
const registryHash = (r: { display_name: unknown; version: unknown; manifest: unknown; icon: unknown }) => sha256Hex(new TextEncoder().encode(JSON.stringify([r.display_name, r.version, r.manifest, r.icon ?? null])));

const schemaNow = () => KERNEL_MIGRATIONS.map((m) => m.name);

// Issue #403: a backup made at the same D1 migrations as this version, or at
// the first of them (an older version), can be restored here; the older one
// is brought forward through the rest (see staging). Refused: one with a
// migration this version does not know (a newer version), or out of order.
function schemaRefusal(m: BackupManifest): string | null {
  const now = schemaNow();
  const unknown = m.schema.filter((n) => !now.includes(n));
  if (unknown.length) return `it was made by a newer version of opensignoff (its database has migrations this version does not know: ${unknown.join(", ")})`;
  if (!m.schema.length || m.schema.some((n, i) => now[i] !== n)) return "its database migrations are not the ones this version of opensignoff has, in order";
  return null;
}
// The migrations this version has that the backup was not made at.
function migrationsBehind(m: BackupManifest): number {
  return schemaNow().length - m.schema.length;
}
function schemaWords(m: BackupManifest): string {
  const n = migrationsBehind(m);
  return n ? `made by an older version of opensignoff: its data is brought to this version's shape by the ${n} database ${n === 1 ? "migration" : "migrations"} it did not have` : "made by this version of opensignoff";
}

// Issue #403: the scratch database where an older backup's D1 rows are
// brought forward (restore-staging.ts). One run at a time uses it.
const staging = (env: KernelEnv) => env.RESTORE_STAGING.get(env.RESTORE_STAGING.idFromName("restore"));
const migrationList = (list: typeof KERNEL_MIGRATIONS) => list.map((m) => ({ name: m.name, statements: [...m.statements] }));
// The scratch database made as the backup's own migrations made D1.
async function stagingOpen(w: Work, m: BackupManifest): Promise<void> {
  await staging(w.env).migrate(w.row.id, migrationList(KERNEL_MIGRATIONS.slice(0, m.schema.length)), { lease: w.lease });
}
// The backup's D1 rows of one part, into the scratch database as they are.
// Issue #425: a table a backup never holds (the vault, sessions, tokens,
// sign-in links) is refused, and a user's password and invite columns are
// emptied here, whatever the backup carries, so no migration or load sees
// them.
async function stagePart(w: Work, plain: Uint8Array, part: number): Promise<void> {
  let record = 0;
  for (const { header, body } of readRecords(plain)) {
    record++;
    if (header.t !== "rows" || !header.s.startsWith("d1:")) continue;
    const table = header.s.slice(3);
    if (Object.hasOwn(LEFT_OUT_TABLES, table)) throw new Error(`it holds rows of ${table}, which no backup holds (${LEFT_OUT_TABLES[table]})`);
    let rows = jsonBody<Cell[][]>(body);
    if (table === "users") rows = rows.map((r) => stripUser(header.cols, r));
    await staging(w.env).stage(w.row.id, `${part}:${record}`, table, header.cols, rows.map((r) => r.map(valueOf)));
  }
}
// Every row of the backup is in the scratch database, then the migrations
// it did not have run there, as on a live upgrade.
// Counted once, before any of those migrations ran (`counted`): every row
// of the backup is there or was left out (issue #427: a row whose parent is
// not in the backup, or a key that came twice), and what was left out is
// kept for the report (`leftOut`).
async function stagingForward(w: Work, m: BackupManifest): Promise<void> {
  if (!w.cursor.counted) {
    await staging(w.env).dropOrphans(w.row.id);
    const tables = Object.keys(m.sections).filter((k) => k.startsWith("d1:")).map((k) => k.slice(3));
    const counts = await staging(w.env).counts(w.row.id, tables);
    const left = await staging(w.env).leftOut(w.row.id);
    const out = (t: string) => (left.orphans[t] ?? 0) + (left.repeats[t] ?? 0);
    const short = tables.filter((t) => counts[t] + out(t) !== m.sections[`d1:${t}`].rows);
    if (short.length) throw new Error(`the backup's rows did not all go into the scratch database: ${short.map((t) => `${t} ${counts[t]} of ${m.sections[`d1:${t}`].rows}${out(t) ? ` (${out(t)} left out)` : ""}`).join(", ")}`);
    w.cursor.counted = true;
    w.cursor.leftOut = left;
    await save(w);
  }
  await staging(w.env).migrate(w.row.id, migrationList(KERNEL_MIGRATIONS), null);
}

// Issue #427: what the load left out, in plain words, or null.
function leftOutWords(left: LeftOut | undefined): string | null {
  if (!left) return null;
  const sum = (r: Record<string, number>) => Object.values(r).reduce((a, b) => a + b, 0);
  const list = (r: Record<string, number>) => Object.entries(r).map(([t, n]) => `${n} in ${t.replace(/_/g, " ")}`).join(", ");
  const parts: string[] = [];
  if (sum(left.orphans)) parts.push(`${sum(left.orphans)} rows refer to a record that is not in the backup (written while it was being made) and are left out (${list(left.orphans)})`);
  if (sum(left.repeats)) parts.push(`${sum(left.repeats)} rows repeat a key already in the backup (changed while it was being made) and are left out (${list(left.repeats)})`);
  return parts.length ? parts.join("; ") : null;
}
// A run's scratch rows go when it ends (a backup's are its self-check's).
async function stagingWipe(env: KernelEnv, row: Pick<RunRow, "id" | "kind">): Promise<void> {
  await staging(env)
    .wipe(row.id)
    .catch((err: unknown) => console.error(`could not wipe the restore's scratch database: ${errorMessage(err)}`));
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

type Kind = "backup" | "dryrun" | "restore";
type Stage = "d1" | "approvals" | "plugins" | "files" | "manifest" | "verify" | "retention" | "empty" | "prepare" | "load" | "forward" | "copy" | "check" | "reapply" | "done";
type Cursor = {
  stage: Stage;
  i: number;
  after: number;
  // Plugins: their names; the tables of the one being read.
  plugins?: string[];
  tables?: string[];
  t?: number;
  // Files: the version being read and where.
  file?: { id: string; version: number } | null;
  lastFile?: { id: string; version: number };
  offset?: number;
  // A restore's file upload across parts.
  upload?: { key: string; uploadId: string; parts: { partNumber: number; etag: string }[] } | null;
  // A backup: false when files are left out (the setting at its start).
  files?: boolean;
  // A restore: plugins already here that it leaves as they are.
  skip?: string[];
  // A restore: the account of the Owner doing it, kept through the restore.
  keep?: { id: string; email: string } | null;
  // A dry run: why the backup's tickets could not be brought to this
  // version's shape (issue #394), the restore's own refusal.
  refused?: string;
  // Issue #425: a dry run: why a plugin's bundle in it fails the checks an
  // install makes; and, per plugin, the hashes of its row in the list of
  // installed plugins and of the row its installed bundle gives.
  pluginRefused?: string;
  registry?: Record<string, { row?: string; bundle?: string }>;
  // A backup: the public key it is sealed for (issue #400: the settings'
  // key, or for a safety backup the key typed for the restore after it).
  publicKey?: string;
  // Issue #425: a backup: the key its manifest is signed with (the signing
  // key of `publicKey`), sealed like the data key for `sign:<backup id>`.
  sign?: string;
  // Issue #425: a restore: what it did about the vault key (the report's
  // `vaultKey`), decided before any row was loaded.
  vaultKey?: VaultState;
  // A safety backup (issue #400): the restore over this workspace that
  // starts once it is made and its self-check passed, with that restore's
  // data key sealed for the restore's run id.
  then?: { restoreId: string; backupId: string; place: Place; key: string; asItWas?: boolean };
  // A restore over this workspace: the safety backup made before it, with
  // its data key (sealed for the restore's run id) and place, so the stop
  // records made here after the backup can be put back (STOP_ROWS).
  safety?: string;
  undo?: { key: string; place: Place };
  // The load's own check (its differences), made before the stop records
  // are put back; and what putting them back did.
  diff?: string[];
  // Issue #404: the stop records (STOP_ROWS) made here since the safety
  // backup started, read by the empty stage before it removes them (at most
  // LATE_MAX in all), put back by the reapply stage, dropped from the cursor
  // when the restore finishes (and from the failed restores it took them
  // from); a deletion on request scrubs them (deletion.ts SWEPT).
  late?: Record<string, { cols: string[]; rows: Cell[][] }>;
  // Of those, the ones whose contact was not here (`<table>:<id>`), so the
  // safety backup's pass does not count them again. `lateDone`: they were
  // put back (they stay in the cursor until the run finishes).
  lateWithout?: string[];
  lateDone?: boolean;
  // Counts, and what failed (at most 20 lines), never the rows themselves.
  reapplied?: { withdrawals: number; withoutContact: number; deletions: number; failures: string[] };
  // The contacts of one page to delete again (at most PAGE_ROWS).
  batch?: string[];
  // A restore: the D1 tables (but users) that held rows before the load,
  // and the tickets here then, by id. A row here keeps its place: the
  // backup's row with the same key is left out of the load and the check.
  present?: string[];
  tickets?: string[];
  // A restore: the backup's rows left out because a row with the same key
  // was here, per section.
  keptHere?: Record<string, number>;
  // Issue #403: a dry run or restore of a backup made at fewer D1
  // migrations: its D1 rows go through the scratch database (staging).
  // A dry run: why they could not be brought to this version's shape.
  staged?: boolean;
  counted?: boolean;
  stagingRefused?: string;
  // Issue #427: the backup's rows the scratch database left out (a parent
  // missing, a key twice), for the report.
  leftOut?: LeftOut;
  // Issue #427: a restore over this workspace: what was stopped here after
  // the backup was made, read before anything was removed: the send
  // approvals here that are no longer active (`ended`) and the pages taken
  // down (`down`, from the plugin log, and not live again). A backup's
  // approval active in it and ended here is loaded withdrawn, and its page
  // taken down here is not put back (`stopped` counts and lists them); an
  // approval or a page this workspace never had is loaded as it is.
  // `asItWas`: the backup is the safety backup of an unfinished restore
  // over this workspace, which undoes it: loaded as it is.
  before?: Before;
  // Issue #427: a read back of the workspace in progress (readBackStep),
  // and the failed steps since the last one that ended well.
  rb?: { i: number; after: number; out: Tallies };
  retries?: number;
  asItWas?: boolean;
  stopped?: Stopped;
};
// What a restore over this workspace keeps stopped: counts, and the first
// STOPPED_LISTED of each. `capped` (issue #433): only the newest BEFORE_MAX
// approvals ended here, or pages taken down here, were looked at, as there
// were more; older ones the backup has active or live come back so.
type Stopped = { approvals: number; pages: number; approvalIds: string[]; paths: string[]; capped?: { approvals: boolean; pages: boolean; max: number } };
type Before = { ended: string[]; down: string[]; more?: { approvals: boolean; pages: boolean } };
// At most this many of each are kept in the cursor (newest first).
const BEFORE_MAX = 2000;
const emptyStopped = (before?: Before): Stopped => ({ approvals: 0, pages: 0, approvalIds: [], paths: [], ...(before?.more && (before.more.approvals || before.more.pages) ? { capped: { ...before.more, max: BEFORE_MAX } } : {}) });

// Issue #427: what was stopped here after a backup made at `since`, newest
// first. One more than BEFORE_MAX is read, to tell whether there were more.
async function stoppedSince(db: D1Database, since: string): Promise<Before> {
  const ended = (await db.prepare("SELECT id FROM item_approvals WHERE state <> 'active' AND approved_at IS NOT NULL AND (ended_at IS NULL OR ended_at >= ?) ORDER BY ended_at IS NULL DESC, ended_at DESC LIMIT ?").bind(since, BEFORE_MAX + 1).all<{ id: string }>()).results.map((r) => r.id);
  const down = (
    await db
      .prepare("SELECT json_extract(l.data, '$.path') AS path FROM plugin_log l WHERE l.kind = 'page.unpublished' AND l.at >= ? AND NOT EXISTS (SELECT 1 FROM published_pages p WHERE p.path = json_extract(l.data, '$.path')) GROUP BY path ORDER BY MAX(l.at) DESC LIMIT ?")
      .bind(since, BEFORE_MAX + 1)
      .all<{ path: string | null }>()
  ).results.flatMap((r) => (typeof r.path === "string" ? [r.path] : []));
  const more = { approvals: ended.length > BEFORE_MAX, pages: down.length > BEFORE_MAX };
  return { ended: ended.slice(0, BEFORE_MAX), down: down.slice(0, BEFORE_MAX), ...(more.approvals || more.pages ? { more } : {}) };
}
const STOPPED_LISTED = 20;
// Issue #433: the report's words when the cap was reached.
function cappedWords(c: NonNullable<Stopped["capped"]>): string {
  const what = [c.approvals ? "send approvals ended" : "", c.pages ? "pages taken down" : ""].filter(Boolean).join(" and ");
  return `Only the newest ${c.max.toLocaleString("en-US")} ${what} here after the backup were looked at, as there were more: older ones come back as the backup has them.`;
}
const STOPPED_REASON = "Stopped here after the backup was made, so the restore did not make it active again. Ask again if it is still needed.";
type RunRow = {
  id: string;
  kind: Kind;
  backup_id: string;
  trigger: string;
  state: "running" | "done" | "failed";
  phase: string;
  cursor: string;
  tallies: string;
  parts: string;
  data_key: string | null;
  selfcheck: number;
  report: string | null;
  error: string | null;
  started_by: string | null;
  started_at: string;
  updated_at: string;
  finished_at: string | null;
  lease_until: number;
  lease: string | null;
  // Issue #366: the place the run was started for (Place as JSON), frozen:
  // every step uses it, never the place approved now.
  place: string | null;
};

type Tallies = Record<string, Tally>;
type Parts = BackupManifest["parts"];

export type RunView = {
  id: string;
  kind: Kind;
  backupId: string;
  trigger: string;
  state: RunRow["state"];
  stage: string;
  parts: number;
  bytes: number;
  selfCheck: boolean;
  report: unknown;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  // Issue #400: a restore over this workspace: the safety backup made before
  // it (so a run that did not finish says how to undo it).
  safetyBackup: string | null;
};

function viewOf(r: RunRow): RunView {
  const parts = JSON.parse(r.parts) as Parts;
  return {
    id: r.id,
    kind: r.kind,
    backupId: r.backup_id,
    trigger: r.trigger,
    state: r.state,
    stage: (JSON.parse(r.cursor) as Cursor).stage,
    parts: parts.length,
    bytes: parts.reduce((n, p) => n + p.bytes, 0),
    selfCheck: r.selfcheck === 1,
    report: r.report ? JSON.parse(r.report) : null,
    error: r.error,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    safetyBackup: (JSON.parse(r.cursor) as Cursor).safety ?? null,
  };
}

async function running(env: KernelEnv): Promise<RunRow | null> {
  const db = await database(env);
  return db.prepare("SELECT * FROM backup_runs WHERE state = 'running' ORDER BY started_at LIMIT 1").first<RunRow>();
}


// `log` (issue #404): a line for the backup change log, written in the same
// D1 batch as the run and only when the run was inserted, so the log and the
// API's answer always say the same thing.
async function insertRun(env: KernelEnv, r: { kind: Kind; backupId: string; trigger: string; cursor: Cursor; dataKey: Uint8Array | null; selfcheck: boolean; startedBy: string | null; tallies?: Tallies; place: Place; log?: string }): Promise<string> {
  const db = await database(env);
  const id = r.kind === "backup" ? r.backupId : `${r.kind}-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  const sealed = r.dataKey ? await sealRunKey(env, id, r.dataKey) : null;
  // Only one run at a time: the insert happens only while none is running.
  const insert = db
    .prepare(
      "INSERT INTO backup_runs (id, kind, backup_id, trigger, state, phase, cursor, tallies, parts, data_key, selfcheck, started_by, started_at, updated_at, place) SELECT ?, ?, ?, ?, 'running', ?, ?, ?, '[]', ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM backup_runs WHERE state = 'running')",
    )
    .bind(id, r.kind, r.backupId, r.trigger, r.cursor.stage, JSON.stringify(r.cursor), JSON.stringify(r.tallies ?? {}), sealed, r.selfcheck ? 1 : 0, r.startedBy, now, now, JSON.stringify(r.place));
  const log = r.log
    ? [db.prepare("INSERT INTO backup_changes (id, at, by, what) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM backup_runs WHERE id = ? AND state = 'running')").bind(crypto.randomUUID(), now, r.startedBy, r.log, id)]
    : [];
  const [res] = await db.batch([insert, ...log]);
  if (!res.meta.changes) throw new BackupInputError("A backup, dry run or restore is already running. Wait for it to finish.", 409, "backup.busy");
  // Old finished runs go.
  // Issue #400: an unfinished restore over this workspace stays until a
  // restore finishes (pendingSafety reads it).
  // Issue #404: the run started, so a failure here does not change the
  // answer; the next run's prune does it.
  try {
    await db
      .prepare(
        `DELETE FROM backup_runs WHERE state <> 'running' AND id NOT IN (SELECT id FROM backup_runs ORDER BY started_at DESC LIMIT ${RUNS_KEPT}) AND NOT (kind = 'restore' AND state = 'failed' AND json_extract(cursor, '$.safety') IS NOT NULL AND started_at > (SELECT COALESCE(MAX(started_at), '') FROM backup_runs WHERE kind = 'restore' AND state = 'done'))`,
      )
      .run();
  } catch (err) {
    console.error(`could not prune old backup runs: ${errorMessage(err)}`);
  }
  return id;
}

// Starts a backup now ("Back up now", or the schedule).
export async function startBackup(env: KernelEnv, opts: { trigger: "scheduled" | "manual"; userId: string | null; selfCheck?: boolean }): Promise<string> {
  const s = await settingsRow(env);
  if (!s.public_key) throw new BackupInputError("Create a backup key first.", 409, "backup.no_key");
  // Issue #366: the run is for the place approved now, and only that one.
  const place = await approvedPlace(env)
    .then(async (p) => (await placeDestination(env, p), p))
    .catch((err) => {
      throw new BackupInputError(errorMessage(err), 409, "backup.no_destination");
    });
  const signKey = await signerFor(env, s.public_key);
  if (!signKey) throw new BackupInputError(NO_SIGNER, 409, "backup.no_key");
  const backupId = newBackupId();
  const { raw } = await newDataKey(s.public_key, backupId);
  const monthAgo = new Date(Date.now() - 30 * 86_400_000).toISOString();
  // Checked when asked, monthly, and after a self-check that failed, until
  // one passes.
  const selfcheck = opts.selfCheck === true || !s.selfcheck_at || s.selfcheck_at < monthAgo || s.selfcheck_ok !== 1;
  return insertRun(env, { kind: "backup", backupId, trigger: opts.trigger, cursor: { stage: "d1", i: 0, after: 0, files: s.include_files === 1, publicKey: s.public_key, sign: await sealRunKey(env, `sign:${backupId}`, signKey) }, dataKey: raw, selfcheck, startedBy: opts.userId, place });
}

// A dry run: every part of a backup is read back, checked and counted.
export async function startDryRun(env: KernelEnv, input: unknown, userId: string): Promise<string> {
  const { backupId, raw, place } = await openBackup(env, input);
  return insertRun(env, { kind: "dryrun", backupId, trigger: "manual", cursor: { stage: "verify", i: 0, after: 0 }, dataKey: raw, selfcheck: false, startedBy: userId, place });
}

// Issue #366: where a backup is kept: the place its record names (it
// stays there after a switch), else (a fresh workspace has no records) the
// place approved now.
async function backupPlace(env: KernelEnv, backupId: string): Promise<Place> {
  const db = await database(env);
  const kept = await db.prepare("SELECT place FROM backups WHERE id = ? AND place IS NOT NULL").bind(backupId).first<{ place: string }>();
  return kept ? (JSON.parse(kept.place) as Place) : approvedPlace(env);
}

// Issue #425: the manifest's signature is checked here, before its wrapped
// key, its manifest or anything they name is used, for the dry run and the
// restore alike. What a run reads after (the manifest again, each part, the
// vault keys) is sealed under the data key this checked header holds, which
// only the Owner's key opens, so it cannot be swapped at the destination
// either: AES-GCM fails on anything not sealed under it, and each part must
// have the SHA-256 the signed manifest lists.
async function openBackup(env: KernelEnv, input: unknown): Promise<{ backupId: string; raw: Uint8Array; manifest: BackupManifest; place: Place; publicKey: string; signKey: Uint8Array }> {
  const i = (input ?? {}) as Record<string, unknown>;
  const backupId = String(i.backupId ?? "");
  if (!BACKUP_ID.test(backupId)) throw new BackupInputError("Name a backup by its id (bk-...).");
  const place = await backupPlace(env, backupId).catch((err) => {
    throw new BackupInputError(errorMessage(err), 409, "backup.no_destination");
  });
  const dest = await placeDestination(env, place).catch((err) => {
    throw new BackupInputError(errorMessage(err), 409, "backup.no_destination");
  });
  const bytes = await dest.get(manifestName(backupId));
  if (!bytes) throw new BackupInputError(`There is no backup ${backupId} at ${dest.label}.`, 404, "backup.unknown");
  try {
    const h = readHeader(bytes);
    if (h.backupId !== backupId) throw new Error("the manifest names another backup");
    const key = await readBackupKey(String(i.key ?? ""));
    if (key.publicKey !== h.publicKey) throw new BackupKeyError("This is not the key this backup was made with.");
    const signed = await headerSignature(key.signKey, h);
    if (signed === "unsigned") throw new BackupInputError(`Backup ${backupId} is not signed, so it is refused and nothing in it was used. Backups made before backups were signed cannot be restored; one that someone who can write to the backup storage made is refused the same way.`, 422, "backup.unsigned");
    if (signed === "wrong") throw new BackupInputError(`Backup ${backupId} is refused, and nothing in it was used: its signature does not match this key. It was changed at the backup storage after it was made, or made there by someone who does not hold this key.`, 422, "backup.signature");
    const raw = await unwrapKey(h.key, key.privateKey, h.publicKey, backupId);
    return { backupId, raw, manifest: await openManifest(raw, h), place, publicKey: h.publicKey, signKey: key.signKey };
  } catch (err) {
    if (err instanceof BackupInputError) throw err;
    if (err instanceof BackupKeyError) throw new BackupInputError(err.message, 400, "backup.key");
    throw new BackupInputError(`Backup ${backupId} cannot be read: ${errorMessage(err)}`, 422, "backup.unreadable");
  }
}

// Whether this workspace is empty enough to restore into: no row in any
// backed-up table but those MAY_HOLD_ROWS names, no plugin but backup
// destinations, at most one user, and no tickets but backup destinations and
// the installs of destination plugins.
export async function emptiness(env: KernelEnv): Promise<{ empty: boolean; found: string[]; keep: string[] }> {
  const db = await database(env);
  const found: string[] = [];
  const installed = await installedPlugins(env);
  const keep = installed.filter((p) => effectiveScopes(p.manifest.scopes).includes("backup.destination")).map((p) => p.name);
  // A destination plugin installed from the catalog has its catalog record:
  // that does not make the workspace non-empty. Nor do the kernel's own
  // Activity lines (a sign-in provider added before the restore, say): their
  // ids are random, so they cannot collide with the backup's.
  const keepList = keep.length ? keep : [""];
  const counts = await db.batch(
    MUST_BE_EMPTY.map((t) =>
      t === "catalog_bundles"
        ? db.prepare(`SELECT COUNT(*) AS n FROM catalog_bundles WHERE name NOT IN (${keepList.map(() => "?").join(", ")})`).bind(...keepList)
        : t === "activity"
          ? db.prepare("SELECT COUNT(*) AS n FROM activity WHERE plugin <> ?").bind(KERNEL_ACTIVITY)
          : db.prepare(`SELECT COUNT(*) AS n FROM ${t}`),
    ),
  );
  MUST_BE_EMPTY.forEach((t, i) => {
    const n = (counts[i].results[0] as { n: number }).n;
    if (n > 0) found.push(`${n} ${t.replace(/_/g, " ")}`);
  });
  const users = ((await db.prepare("SELECT COUNT(*) AS n FROM users").first<{ n: number }>())?.n ?? 0) as number;
  if (users > 1) found.push(`${users} users`);
  const others = installed.filter((p) => !keep.includes(p.name));
  if (others.length) found.push(`installed plugins (${others.map((p) => p.name).join(", ")})`);
  const tickets = await approvalQueue(env).countExcept(KEPT_SCOPES);
  if (tickets > 0) found.push(`${tickets} approvals`);
  return { empty: found.length === 0, found, keep };
}

// What a restore over this workspace replaces (issue #400), for the dry
// run: counted from the same tables the empty stage clears, and what it
// keeps (the stop lists).
async function replacedHere(env: KernelEnv, keep: string[]): Promise<{ replaces: Record<string, number>; keeps: Record<string, number> }> {
  const db = await database(env);
  const count = (t: string) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`);
  const names = ["contacts", "timeline", "consents", "contact_consents", "things", "sends", "file_versions", "users", "do_not_contact", "suppressions"];
  const res = await db.batch(names.map(count));
  const n = Object.fromEntries(names.map((t, i) => [t, (res[i].results[0] as { n: number }).n]));
  const plugins = (await installedPlugins(env)).filter((p) => !keep.includes(p.name)).length;
  return {
    replaces: {
      contacts: n.contacts,
      timeline: n.timeline,
      consents: n.consents + n.contact_consents,
      things: n.things,
      sends: n.sends,
      fileVersions: n.file_versions,
      plugins,
      approvals: await approvalQueue(env).countExcept(KEPT_SCOPES),
      // Everyone but the Owner doing the restore.
      users: Math.max(0, n.users - 1),
    },
    keeps: { doNotContact: n.do_not_contact, suppressions: n.suppressions },
  };
}

// A dry run of the backup passed in the last 24 hours, at this version's D1
// migrations: one made by another version (before an upgrade) did not bring
// the backup through these migrations, so it does not count.
async function dryRunPassedHere(env: KernelEnv, backupId: string): Promise<boolean> {
  return (await dryRunProblem(env, backupId)) === null;
}
// Issue #422: why no dry run of the backup counts now, or null when one
// does: the newest finished one in the last 24 hours did not pass
// ("failed"), passed at other migrations than this version's ("updated"),
// or there is none in that time ("aged": the last passed longer ago, or
// was pruned).
type DryRunProblem = "aged" | "updated" | "failed";
async function dryRunProblem(env: KernelEnv, backupId: string): Promise<DryRunProblem | null> {
  const db = await database(env);
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const dry = await db.prepare("SELECT report FROM backup_runs WHERE kind = 'dryrun' AND backup_id = ? AND state = 'done' AND finished_at > ? ORDER BY finished_at DESC LIMIT 1").bind(backupId, since).first<{ report: string }>();
  if (!dry) return "aged";
  const report = JSON.parse(dry.report) as { ok?: boolean; schema?: string[] };
  if (report.ok !== true) return "failed";
  return JSON.stringify(report.schema) === JSON.stringify(schemaNow()) ? null : "updated";
}
// The hand-off's refusal, in words true to its cause.
const HANDOFF_REFUSED: Record<DryRunProblem, string> = {
  updated: "opensignoff was updated while the safety backup was made, so the dry run of the backup no longer counts",
  aged: "the dry run of the backup passed more than 24 hours ago by the time the safety backup was made, so it no longer counts",
  failed: "the last dry run of the backup did not pass",
};

// What every restore checks before it starts, the dry run's checks too:
// D1 migrations and Durable Object tables this version has or can bring it
// forward from (a backup from a newer version is refused), a dry run of the
// same backup passed in the last 24 hours, and the same VAULT_KEY.
async function restoreGate(env: KernelEnv, backupId: string, manifest: BackupManifest, raw: Uint8Array): Promise<void> {
  const db = await database(env);
  const refused = schemaRefusal(manifest) ?? durableRefusal(manifest);
  if (refused) throw new BackupInputError(`This backup cannot be restored here: ${refused}. Deploy that version or a newer one to restore it.`, 409, "backup.schema");
  const names = pluginNamesProblem(manifest);
  if (names) throw new BackupInputError(`This backup cannot be restored: ${names}.`, 409, "backup.plugins");
  if (!(await dryRunPassedHere(env, backupId))) throw new BackupInputError("Run a dry run of this backup first; a restore starts only after one passed in the last 24 hours.", 409, "backup.dry_run_first");
  const keys = await vaultKeyPlan(env, manifest, raw);
  if (!keys.ok) throw new BackupInputError(`This backup cannot be restored here: ${keys.why}.`, 409, "backup.vault_key");
}

// Issue #400: the safety backup to restore first, or null. A restore over
// this workspace that did not finish (failed or stopped, at any stage) may
// have emptied or partly replaced it, and its stop records (STOP_ROWS) were
// not applied again; another restore now would make a new safety backup of
// that half state and lose them. So until a restore finishes, only the
// safety backup of the earliest such run since the last restore that
// finished may be restored.
async function pendingSafety(env: KernelEnv): Promise<{ backupId: string; runId: string } | null> {
  const db = await database(env);
  const last = (await db.prepare("SELECT MAX(started_at) AS at FROM backup_runs WHERE kind = 'restore' AND state = 'done'").first<{ at: string | null }>())?.at ?? "";
  const failed = (await db.prepare("SELECT id, cursor FROM backup_runs WHERE kind = 'restore' AND state = 'failed' AND started_at > ? ORDER BY started_at").bind(last).all<{ id: string; cursor: string }>()).results;
  for (const r of failed) {
    const safety = (JSON.parse(r.cursor) as Cursor).safety;
    if (safety) return { backupId: safety, runId: r.id };
  }
  return null;
}
function pendingWords(p: { backupId: string; runId: string }): string {
  return `an earlier restore over this workspace did not finish, so it may be partly replaced, and withdrawals of consent and deletions on request made since that backup may not be applied again. Restore its safety backup ${p.backupId} over this workspace first (a dry run of it, then Restore over this workspace, with the same key)`;
}

// Where a safety backup goes: the place approved now (every backup goes
// there), or a plain message saying what to do first.
async function safetyPlace(env: KernelEnv): Promise<Place> {
  return approvedPlace(env)
    .then(async (p) => (await placeDestination(env, p), p))
    .catch((err) => {
      throw new BackupInputError(`A restore over this workspace first makes a safety backup of it, and it cannot be made: ${errorMessage(err)}`, 409, "backup.no_destination");
    });
}

// A restore, only after the checks above. Into an empty workspace; or, as
// an Owner's explicit choice (`over`, issue #400), over this one: a safety
// backup of what is here is made first, at the place backups go now and
// sealed for the key typed (so the same key undoes it), self-checked; only
// when it passed does the restore start, empty the workspace down to what a
// restore into an empty one accepts, and load the backup.
export async function startRestore(env: KernelEnv, input: unknown, userId: string): Promise<{ runId: string; safetyBackupId?: string }> {
  const pending = await pendingSafety(env);
  const started = await startRestoreRun(env, input, userId, pending);
  return { runId: started.runId, ...(started.safetyBackupId ? { safetyBackupId: started.safetyBackupId } : {}) };
}

async function startRestoreRun(env: KernelEnv, input: unknown, userId: string, pending: { backupId: string; runId: string } | null): Promise<{ runId: string; safetyBackupId?: string; backupId: string }> {
  const { backupId, raw, manifest, place, publicKey, signKey } = await openBackup(env, input);
  const i = (input ?? {}) as Record<string, unknown>;
  if (pending && pending.backupId !== backupId) {
    // The way out when that safety backup cannot be restored any more (its
    // parts lost, its place gone): an Owner's explicit "anyway", logged.
    if (i.anyway !== true) throw new BackupInputError(`This backup cannot be restored yet: ${pendingWords(pending)}. If that safety backup cannot be restored any more, restore this one anyway: withdrawals of consent and deletions on request made since the backup of that earlier restore may be lost.`, 409, "backup.restore_safety_first");
  }
  // An Owner chose to lose what the safety backup of an unfinished restore
  // holds: logged with the run it starts (issue #404), in the same batch.
  const log = pending && pending.backupId !== backupId ? `Started restoring ${backupId} anyway, without first restoring the safety backup ${pending.backupId} of an unfinished restore over this workspace: withdrawals of consent and deletions on request made since that restore's backup may be lost` : undefined;
  await restoreGate(env, backupId, manifest, raw);
  if (i.over !== true) {
    const e = await emptiness(env);
    if (!e.empty) throw new BackupInputError(`This workspace is not empty (${e.found.join("; ")}). Restore into an empty workspace, or choose Restore over this workspace: it first makes a safety backup of what is here, then replaces it.`, 409, "backup.not_empty");
    return { backupId, runId: await insertRun(env, { kind: "restore", backupId, trigger: "manual", cursor: { stage: "prepare", i: 0, after: 0, skip: e.keep }, dataKey: raw, selfcheck: false, startedBy: userId, place, log }) };
  }
  const at = await safetyPlace(env);
  const restoreId = `restore-${crypto.randomUUID()}`;
  const safetyId = newBackupId();
  const { raw: safetyKey } = await newDataKey(publicKey, safetyId);
  // Files always go in: without them, restoring the safety backup could not
  // undo the restore.
  // Issue #427: restoring the safety backup of an unfinished restore puts
  // the workspace back as it was, stopped items included.
  const then = { restoreId, backupId, place, key: await sealRunKey(env, restoreId, raw), ...(pending?.backupId === backupId ? { asItWas: true } : {}) };
  const runId = await insertRun(env, { kind: "backup", backupId: safetyId, trigger: "safety", cursor: { stage: "d1", i: 0, after: 0, files: true, publicKey, sign: await sealRunKey(env, `sign:${safetyId}`, signKey), then }, dataKey: safetyKey, selfcheck: true, startedBy: userId, place: at, log });
  return { backupId, runId, safetyBackupId: safetyId };
}

// ---------------------------------------------------------------------------
// One step of the running run
// ---------------------------------------------------------------------------

// `lease`: the token of the step holding the run. Every write of the run's
// state names it, so a step that lost the run (stopped, or taken over after
// its lease ran out) writes nothing more.
type Work = { env: KernelEnv; row: RunRow; cursor: Cursor; tallies: Tallies; parts: Parts; raw: Uint8Array; deadline: number; lease: string };

// The step lost the run: it stops without writing anything.
class LeaseLost extends Error {}
// Issue #427: an error no later step can mend ends the run at once.
class FinalError extends Error {}
const STEP_RETRIES = 2;
// Test-only: an interruption, as if the isolate died mid-step (no fail(),
// the lease left to run out). See interruptForTest.
export class TestInterrupt extends Error {}

// Takes the running run for one step: a token, or null when another step
// holds it (its lease has not run out) or nothing runs.
export async function claimRun(env: KernelEnv, runId: string, now = Date.now()): Promise<string | null> {
  const db = await database(env);
  const token = crypto.randomUUID();
  const claimed = await db.prepare("UPDATE backup_runs SET lease = ?, lease_until = ? WHERE id = ? AND state = 'running' AND lease_until < ?").bind(token, now + LEASE_MS, runId, now).run();
  return claimed.meta.changes ? token : null;
}

// Gives the run back when the step returns (only if this step holds it).
export async function releaseRun(env: KernelEnv, runId: string, token: string): Promise<void> {
  const db = await database(env);
  await db.prepare("UPDATE backup_runs SET lease = NULL, lease_until = 0 WHERE id = ? AND lease = ?").bind(runId, token).run();
}

// Test-only (test routes): the next step throws this.
let failNextStep: string | null = null;
// Issue #427: `times` steps fail in a row; `final` (the default) ends the
// run at the first, else each is a plain error a later step tries again.
let failTimes = 0;
let failFinal = true;
export function failNextStepForTest(message: string | null, o: { times?: number; final?: boolean } = {}): void {
  failNextStep = message;
  failTimes = message ? (o.times ?? 1) : 0;
  failFinal = o.final ?? true;
}

// Called every minute by the cron, and at once after a start. `stale`
// (test routes only): step with this lease token instead of claiming one.
export async function stepBackups(env: KernelEnv, stale?: string): Promise<void> {
  const r = await running(env);
  if (!r) return;
  // A run older than RUN_MAX_AGE_MS is stuck: it ends, so it never blocks
  // the cron (a restore holds everything else back while it runs).
  if (Date.now() - Date.parse(r.started_at) > RUN_MAX_AGE_MS) {
    await endRun(env, r, `it ran longer than ${RUN_MAX_AGE_MS / 3_600_000} hours, so it was stopped.`);
    return;
  }
  const now = Date.now();
  const lease = stale ?? (await claimRun(env, r.id, now));
  if (!lease) return;
  const w: Work = { env, row: r, cursor: JSON.parse(r.cursor), tallies: JSON.parse(r.tallies), parts: JSON.parse(r.parts), raw: new Uint8Array(0), deadline: now + RUN_STEP_MS, lease };
  try {
    if (failNextStep) {
      const message = failNextStep;
      if (--failTimes <= 0) failNextStep = null;
      throw failFinal ? new FinalError(message) : new Error(message);
    }
    if (!r.data_key) throw new Error("the run's key is gone");
    w.raw = await openRunKey(env, r.id, r.data_key);
    if (r.kind === "backup") await backupStep(w);
    else if (r.kind === "dryrun") await dryRunStep(w);
    else await restoreStep(w);
    if (w.cursor.stage !== "done") {
      delete w.cursor.retries;
      await save(w);
    }
  } catch (err) {
    if (err instanceof LeaseLost) return;
    // Test-only: the lease is given back so the next test step can claim it.
    if (err instanceof TestInterrupt) {
      await releaseRun(env, r.id, lease);
      return;
    }
    // A step that lost the run (taken over after its lease ran out, or
    // stopped) never ends it: the step that holds it goes on.
    if (!(await holdsRun(w))) return;
    // Issue #427: a failed step (a destination or D1 call that failed once)
    // is tried again from what the run saved, by the next STEP_RETRIES
    // steps, before the run ends as failed. Each step saves only what it
    // finished, so a step tried again repeats nothing.
    const tries = (JSON.parse(r.cursor) as Cursor).retries ?? 0;
    if (!(err instanceof FinalError) && tries < STEP_RETRIES) {
      const db = await database(env);
      await db.prepare("UPDATE backup_runs SET cursor = json_set(cursor, '$.retries', ?), lease = NULL, lease_until = 0 WHERE id = ? AND state = 'running' AND lease = ?").bind(tries + 1, r.id, lease).run();
      console.error(`backup run ${r.id}: step failed (try ${tries + 1} of ${STEP_RETRIES + 1}): ${errorMessage(err)}`);
      return;
    }
    await fail(w, errorMessage(err));
    return;
  }
  await releaseRun(env, r.id, lease);
}

// The statement that saves the run's state, renewing this step's lease. In
// a restore it goes in the same batch as a part's rows.
async function saveStatement(w: Work): Promise<D1PreparedStatement> {
  const db = await database(w.env);
  return db
    .prepare("UPDATE backup_runs SET phase = ?, cursor = ?, tallies = ?, parts = ?, updated_at = ?, lease_until = ? WHERE id = ? AND state = 'running' AND lease = ?")
    .bind(w.cursor.stage, JSON.stringify(w.cursor), JSON.stringify(w.tallies), JSON.stringify(w.parts), new Date().toISOString(), Date.now() + LEASE_MS, w.row.id, w.lease);
}

async function save(w: Work): Promise<void> {
  const r = await (await saveStatement(w)).run();
  if (!r.meta.changes) throw new LeaseLost();
}

// Test-only: one save in the middle of a step, then a second claim, as the
// lease check test needs (a second claim during a step is refused).
export async function saveForTest(env: KernelEnv, runId: string, lease: string): Promise<void> {
  const db = await database(env);
  const r = (await db.prepare("SELECT * FROM backup_runs WHERE id = ?").bind(runId).first<RunRow>())!;
  await save({ env, row: r, cursor: JSON.parse(r.cursor), tallies: JSON.parse(r.tallies), parts: JSON.parse(r.parts), raw: new Uint8Array(0), deadline: 0, lease });
}

async function finish(w: Work, report: unknown): Promise<void> {
  w.cursor.stage = "done";
  // Issue #400: the data keys a safety backup and a restore over carry go
  // with the run, as its own key does.
  delete w.cursor.then;
  delete w.cursor.undo;
  // Issue #425: so does the signing key.
  delete w.cursor.sign;
  // Issue #404: the stop records read before the workspace was emptied,
  // put back by now.
  for (const k of ["late", "lateWithout", "lateDone"] as const) delete w.cursor[k];
  const db = await database(w.env);
  const r = await db
    .prepare("UPDATE backup_runs SET state = 'done', phase = 'done', cursor = ?, tallies = ?, parts = ?, report = ?, data_key = NULL, updated_at = ?, finished_at = ?, lease = NULL, lease_until = 0 WHERE id = ? AND state = 'running' AND lease = ?")
    .bind(JSON.stringify(w.cursor), JSON.stringify(w.tallies), JSON.stringify(w.parts), JSON.stringify(report), new Date().toISOString(), new Date().toISOString(), w.row.id, w.lease)
    .run();
  if (!r.meta.changes) throw new LeaseLost();
  // Only the step that held the run: one that lost it leaves the scratch
  // database to the step that took over.
  await stagingWipe(w.env, w.row);
}

const RUN_WORDS: Record<Kind, string> = { backup: "A backup", dryrun: "A backup dry run", restore: "A restore from a backup" };

async function fail(w: Work, error: string): Promise<void> {
  if (w.row.kind === "backup" && w.cursor.stage === "verify") {
    // A self-check that could not read the backup back failed: the next
    // backup checks itself again.
    const db = await database(w.env);
    await db.prepare("UPDATE backup_settings SET selfcheck_at = ?, selfcheck_backup = ?, selfcheck_ok = 0, selfcheck_message = ? WHERE id = 1").bind(new Date().toISOString(), w.row.backup_id, `It could not read the backup back: ${error.slice(0, 500)}`).run();
  }
  await endRun(w.env, w.row, error);
}

// Ends a run as failed: its key is wiped, a backup's parts are deleted
// where they were written, a missed schedule is shown, and the Owners are
// told. Used by a failed step, the age limit and an Owner's Stop.
async function endRun(env: KernelEnv, row: RunRow, error: string): Promise<boolean> {
  const db = await database(env);
  const ended = await db
    .prepare("UPDATE backup_runs SET state = 'failed', data_key = NULL, cursor = json_remove(cursor, '$.then', '$.undo', '$.sign'), error = ?, updated_at = ?, finished_at = ?, lease = NULL, lease_until = 0 WHERE id = ? AND state = 'running'")
    .bind(error.slice(0, 1000), new Date().toISOString(), new Date().toISOString(), row.id)
    .run();
  if (!ended.meta.changes) return false;
  await stagingWipe(env, row);
  if (row.kind === "backup") {
    if (row.trigger === "scheduled") await db.prepare("UPDATE backup_settings SET missed_at = ? WHERE id = 1").bind(row.started_at).run();
    // Parts written before the manifest are of no use: they go (and if this
    // fails, cleanFailed tries again after the next good backup). A backup
    // whose manifest was written stays, unverified, for the Owner to see.
    if (!(await keptRow(env, row.backup_id))) {
      try {
        await removeBackup(env, row.backup_id, row.place ? (JSON.parse(row.place) as Place) : undefined);
        await db.prepare("UPDATE backup_runs SET cleaned = 1 WHERE id = ?").bind(row.id).run();
      } catch (err) {
        console.error(`could not delete the parts of ${row.backup_id}: ${errorMessage(err)}`);
      }
    }
  }
  // The reason as one or more sentences, ending with a full stop.
  const why = error.slice(0, 500).trim();
  // Issue #400: a safety backup that did not finish: the restore after it
  // never starts.
  const cur = JSON.parse(row.cursor) as Cursor;
  const halted = cur.then
    ? " The restore over this workspace did not start, and nothing was removed."
    : cur.safety
      ? ` This workspace may be partly emptied or replaced, and withdrawals of consent and deletions on request made since the backup may not be applied again. The safety backup ${cur.safety} holds it as it was: run a dry run of it, then Restore over this workspace with the same key.`
      : "";
  await tellOwners(env, `${RUN_WORDS[row.kind]} did not finish`, `${RUN_WORDS[row.kind]} (${row.backup_id}) stopped: ${why}${/[.!?]$/.test(why) ? "" : "."}${halted} See Settings, Backups.`);
  return true;
}

// Deletes one backup where it is kept: the parts first, the manifest last,
// so a half-deleted backup is never offered.
// Issue #366: at its own place (the run's, or the one its record names),
// not the place approved now.
async function removeBackup(env: KernelEnv, backupId: string, place?: Place): Promise<void> {
  const dest = await placeDestination(env, place ?? (await backupPlace(env, backupId)));
  const names = await dest.list(`${backupId}/`);
  for (const n of names.filter((n) => n !== manifestName(backupId))) await dest.delete(n);
  if (names.includes(manifestName(backupId))) await dest.delete(manifestName(backupId));
  const db = await database(env);
  await db.prepare("UPDATE backups SET state = 'deleted', deleted_at = ? WHERE id = ? AND state = 'kept'").bind(new Date().toISOString(), backupId).run();
}

async function keptRow(env: KernelEnv, backupId: string): Promise<boolean> {
  const db = await database(env);
  return !!(await db.prepare("SELECT 1 AS x FROM backups WHERE id = ? AND state = 'kept'").bind(backupId).first());
}

// The parts of failed backups (no manifest written) that are still at the
// destination, for example because the isolate died mid-run.
export async function cleanFailed(env: KernelEnv): Promise<number> {
  const db = await database(env);
  const runs = (await db.prepare("SELECT id, backup_id, place FROM backup_runs WHERE kind = 'backup' AND state = 'failed' AND cleaned = 0 AND backup_id NOT IN (SELECT id FROM backups WHERE state = 'kept') LIMIT 20").all<{ id: string; backup_id: string; place: string | null }>()).results;
  for (const r of runs) {
    await removeBackup(env, r.backup_id, r.place ? (JSON.parse(r.place) as Place) : undefined);
    await db.prepare("UPDATE backup_runs SET cleaned = 1 WHERE id = ?").bind(r.id).run();
  }
  return runs.length;
}

// An Owner's Stop: the running run ends as failed.
export async function stopRun(env: KernelEnv, runId: string, userId: string): Promise<void> {
  const db = await database(env);
  const r = await db.prepare("SELECT * FROM backup_runs WHERE id = ?").bind(runId).first<RunRow>();
  if (!r) throw new BackupInputError("No such backup run.", 404, "backup.run_unknown");
  if (r.state !== "running" || !(await endRun(env, r, "an Owner stopped it."))) throw new BackupInputError("That run is not running.", 409, "backup.not_running");
  await logChange(env, userId, `Stopped ${RUN_WORDS[r.kind].toLowerCase()} (${r.backup_id})`);
}

async function tellOwners(env: KernelEnv, title: string, body: string): Promise<void> {
  try {
    const owners = (await listUsers(env, { roles: ["owner"] })).filter((u) => u.active).map((u) => u.id);
    await notifyUsers(env, "core", owners, { title: title.slice(0, 120), body: body.slice(0, 2000), link: "#/settings/backups" });
  } catch (err) {
    console.error(`could not tell the Owners about a backup: ${errorMessage(err)}`);
  }
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

async function d1Page(env: KernelEnv, table: string, after: number, limit = PAGE_ROWS): Promise<{ cols: string[]; rows: unknown[][]; next: number | null }> {
  const db = await database(env);
  const raw = (await db.prepare(`SELECT rowid AS _os_rowid, * FROM ${quote(table)} WHERE rowid > ? ORDER BY rowid LIMIT ?`).bind(after, limit).raw({ columnNames: true })) as unknown as unknown[][];
  const [names, ...rows] = raw as [string[], ...unknown[][]];
  const cols = (names ?? []).slice(1);
  let size = 0;
  const out: unknown[][] = [];
  let last = after;
  for (const r of rows) {
    // No passwords and no invites leave in a backup (nor count in its check).
    out.push(table === "users" ? stripUser(cols, r.slice(1) as Cell[]) : r.slice(1));
    last = r[0] as number;
    for (const v of r) size += typeof v === "string" ? v.length * 2 : 8;
    if (size >= PAGE_BYTES) break;
  }
  return { cols, rows: out, next: out.length < limit && size < PAGE_BYTES ? null : last };
}

// Test-only (issue #427): a write while a backup reads the workspace. After
// the export reads its first page of a hook's `table` (`rows` rows a page
// for that page), its `sql` runs once in D1.
type ExportHook = { table: string; rows?: number; sql: string[] };
let exportHooks: ExportHook[] = [];
export function exportHookForTest(hooks: ExportHook[]): void {
  exportHooks = hooks;
}

function addRows(writer: PartWriter, tallies: Tallies, section: string, cols: string[], rows: unknown[][]): void {
  const cells = rows.map((r) => r.map(cellOf));
  tallies[section] = addTally(tallies[section], cells.map(rowHash));
  if (cells.length) writer.addJson({ t: "rows", s: section, cols }, cells);
}

// Seals one part and writes it, then saves where the next one starts.
async function flushPart(w: Work, dest: Destination, writer: PartWriter, cursor: Cursor, tallies: Tallies): Promise<void> {
  const index = w.parts.length + 1;
  // Each write of a part has its own object name: a step that lost the run
  // and wrote part N too never overwrites (or deletes) the part the step
  // holding the run wrote and listed.
  const tag = [...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const name = partName(w.row.backup_id, index, tag);
  const sealed = await seal(w.raw, w.row.backup_id, index, await gzip(writer.bytes()));
  await dest.put(name, sealed);
  w.parts = [...w.parts, { index, bytes: sealed.length, sha256: await sha256Hex(sealed), tag }];
  w.cursor = cursor;
  w.tallies = tallies;
  try {
    await save(w);
  } catch (err) {
    // Lost the run: this write's own object is listed nowhere, so it goes.
    if (err instanceof LeaseLost) await dest.delete(name).catch(() => {});
    throw err;
  }
}

// Test-only (test routes): two steps that read the run at the same point
// (so both write part N), one holding the lease and one that lost it, each
// writing different content, in the order given. Returns what each save did
// and whether every part the run lists is at the destination with the size
// and SHA-256 listed.
export async function lostLeaseForTest(env: KernelEnv, runId: string, winner: string, loser: string, loserFirst: boolean): Promise<Record<string, unknown>> {
  const db = await database(env);
  const r = (await db.prepare("SELECT * FROM backup_runs WHERE id = ?").bind(runId).first<RunRow>())!;
  const raw = await openRunKey(env, r.id, r.data_key!);
  const dest = await activeDestination(env);
  const index = (JSON.parse(r.parts) as unknown[]).length + 1;
  const flush = async (lease: string, text: string): Promise<"saved" | "lost"> => {
    const w: Work = { env, row: r, cursor: JSON.parse(r.cursor), tallies: JSON.parse(r.tallies), parts: JSON.parse(r.parts), raw, deadline: 0, lease };
    const writer = new PartWriter();
    writer.addJson({ t: "rows", s: "test", cols: ["x"] }, [[text]]);
    try {
      await flushPart(w, dest, writer, w.cursor, w.tallies);
      return "saved";
    } catch (err) {
      if (err instanceof LeaseLost) return "lost";
      throw err;
    }
  };
  const won = loserFirst ? undefined : await flush(winner, "the winner's part");
  const lost = await flush(loser, "the loser's part, longer than the winner's");
  const won2 = won ?? (await flush(winner, "the winner's part"));
  const parts = JSON.parse((await db.prepare("SELECT parts FROM backup_runs WHERE id = ?").bind(runId).first<{ parts: string }>())!.parts) as BackupManifest["parts"];
  let intact = true;
  for (const p of parts) {
    const bytes = await dest.get(partName(r.backup_id, p.index, p.tag));
    if (!bytes || bytes.length !== p.bytes || (await sha256Hex(bytes)) !== p.sha256) intact = false;
  }
  const objects = (await dest.list(`${r.backup_id}/`)).filter((n) => n.includes(`/part-${String(index).padStart(6, "0")}-`));
  return { won: won2, lost, listed: parts.filter((p) => p.index === index).length, intact, objects: objects.length };
}

async function backupStep(w: Work): Promise<void> {
  const env = w.env;
  if (["d1", "approvals", "plugins", "files"].includes(w.cursor.stage)) {
    const dest = await runDestination(w);
    while (Date.now() < w.deadline && ["d1", "approvals", "plugins", "files"].includes(w.cursor.stage)) {
      // Work on copies; they become the run's state when the part is written.
      const cursor: Cursor = JSON.parse(JSON.stringify(w.cursor));
      const tallies: Tallies = JSON.parse(JSON.stringify(w.tallies));
      const writer = new PartWriter();
      while (writer.size < partTarget(env) && cursor.stage !== "manifest") await nextRecords(env, cursor, tallies, writer);
      if (writer.size > 0) await flushPart(w, dest, writer, cursor, tallies);
      else {
        w.cursor = cursor;
        w.tallies = tallies;
      }
    }
  }
  if (w.cursor.stage === "manifest" && Date.now() < w.deadline) await writeManifest(w);
  if (w.cursor.stage === "verify" && Date.now() < w.deadline) await verifyStep(w, true);
  if (w.cursor.stage === "retention" && Date.now() < w.deadline) {
    // A safety backup deletes no other backup: the one to restore stays.
    if (!w.cursor.then) await applyRetention(env, w.row.place ? (JSON.parse(w.row.place) as Place) : undefined).catch((err) => console.error(`backup retention failed: ${errorMessage(err)}`));
    await cleanFailed(env).catch((err) => console.error(`could not clean up failed backups: ${errorMessage(err)}`));
    await finishBackup(w);
  }
}

// Adds the next records to a part, moving the cursor on.
async function nextRecords(env: KernelEnv, c: Cursor, tallies: Tallies, writer: PartWriter): Promise<void> {
  if (c.stage === "d1") {
    const table = BACKED_UP_TABLES[c.i];
    if (table === undefined) return void Object.assign(c, { stage: "approvals", i: 0, after: 0 });
    const hook = exportHooks.find((h) => h.table === table);
    const page = await d1Page(env, table, c.after, hook?.rows);
    if (hook) {
      exportHooks = exportHooks.filter((h) => h !== hook);
      const db = await database(env);
      await db.batch(hook.sql.map((q) => db.prepare(q)));
    }
    addRows(writer, tallies, `d1:${table}`, page.cols, page.rows);
    tallies[`d1:${table}`] ??= { rows: 0, sum: "0" };
    if (page.next === null) Object.assign(c, { i: c.i + 1, after: 0 });
    else c.after = page.next;
    return;
  }
  if (c.stage === "approvals") {
    const page = await approvalQueue(env).backupPage(c.after, PAGE_ROWS);
    addRows(writer, tallies, "approvals", page.cols, page.rows);
    tallies.approvals ??= { rows: 0, sum: "0" };
    if (page.next === null) {
      const db = await database(env);
      const names = new Set<string>([
        ...(await db.prepare("SELECT name FROM plugins").all<{ name: string }>()).results.map((r) => r.name),
        ...(await db.prepare("SELECT name FROM kept_plugin_data").all<{ name: string }>()).results.map((r) => r.name),
      ]);
      Object.assign(c, { stage: "plugins", i: 0, after: 0, plugins: [...names].sort(), tables: undefined, t: 0 });
    } else c.after = page.next;
    return;
  }
  if (c.stage === "plugins") {
    const name = c.plugins![c.i];
    // Files left out: their rows are in the D1 tables already; no bytes.
    if (name === undefined) return void Object.assign(c, { stage: c.files === false ? "manifest" : "files", i: 0, after: 0, file: null, offset: 0, plugins: undefined, tables: undefined });
    const sup = plugins(env, name);
    if (c.tables === undefined) {
      const state = (await sup.backupState()) as SupervisorState;
      const schema = state.install || state.uninstalled ? ((await sup.backupSchema()) ?? []) : [];
      const body = { state, schema };
      tallies[`plugin:${name}`] = addTally(undefined, [rowHash([JSON.stringify(body)])]);
      writer.addJson({ t: "plugin", s: `plugin:${name}`, name }, body);
      c.tables = schema.filter((s) => s.type === "table").map((s) => s.name);
      c.t = 0;
      c.after = 0;
      return;
    }
    const table = c.tables[c.t!];
    if (table === undefined) return void Object.assign(c, { i: c.i + 1, tables: undefined, t: 0, after: 0 });
    const page = await sup.backupDump(table, c.after, PAGE_ROWS, PAGE_BYTES);
    const section = `plugin:${name}:${table}`;
    addRows(writer, tallies, section, page.cols, page.rows);
    tallies[section] ??= { rows: 0, sum: "0" };
    if (page.next === null) Object.assign(c, { t: c.t! + 1, after: 0 });
    else c.after = page.next;
    return;
  }
  if (c.stage === "files") {
    const db = await database(env);
    type FileRow = { file_id: string; version: number; object_key: string };
    if (!c.file) {
      // The next version after the last one done.
      const last = c.lastFile ?? { id: "", version: 0 };
      const next = await db.prepare("SELECT file_id, version FROM file_versions WHERE file_id > ? OR (file_id = ? AND version > ?) ORDER BY file_id, version LIMIT 1").bind(last.id, last.id, last.version).first<FileRow>();
      if (!next) return void Object.assign(c, { stage: "manifest", file: null, offset: 0 });
      c.file = { id: next.file_id, version: next.version };
      c.offset = 0;
    }
    const f = await db.prepare("SELECT file_id, version, object_key FROM file_versions WHERE file_id = ? AND version = ?").bind(c.file.id, c.file.version).first<FileRow>();
    if (!f) {
      // Deleted while it was being read: left out.
      delete tallies[`file:${c.file.id}:${c.file.version}`];
      return void Object.assign(c, { lastFile: c.file, file: null, offset: 0 });
    }
    const section = `file:${f.file_id}:${f.version}`;
    const obj = env.FILES ? await env.FILES.get(f.object_key, { range: { offset: c.offset ?? 0, length: FILE_SLICE } }) : null;
    const total = obj?.size ?? 0;
    const bytes = obj ? new Uint8Array(await obj.arrayBuffer()) : new Uint8Array(0);
    if (obj && (bytes.length > 0 || total === 0)) {
      writer.add({ t: "file", s: section, fileId: f.file_id, version: f.version, key: f.object_key, offset: c.offset ?? 0, total }, bytes);
      tallies[section] = addTally(tallies[section], [sliceHash(c.offset ?? 0, bytes)], bytes.length);
    } else {
      // The object is gone from R2: recorded as missing, so the dry run says so.
      tallies[section] = { rows: 0, sum: "0", bytes: 0, missing: true };
    }
    const next = (c.offset ?? 0) + bytes.length;
    if (!obj || next >= total) Object.assign(c, { lastFile: c.file, file: null, offset: 0 });
    else c.offset = next;
    return;
  }
}

async function writeManifest(w: Work): Promise<void> {
  const env = w.env;
  const s = await settingsRow(env);
  const dest = await runDestination(w);
  const missing = Object.entries(w.tallies).filter(([, t]) => (t as Tally & { missing?: boolean }).missing).map(([k]) => k);
  const manifest: BackupManifest & { missing: string[] } = {
    format: BACKUP_FORMAT,
    backupId: w.row.backup_id,
    createdAt: w.row.started_at,
    finishedAt: new Date().toISOString(),
    trigger: w.row.trigger as BackupManifest["trigger"],
    schema: [...schemaNow(), ...schemaExtraForTest],
    vaultCheck: await vaultCheck(env),
    vaultKeys: await sealVaultKeys(env, w.raw, w.row.backup_id),
    sections: w.tallies,
    plugins: Object.keys(w.tallies).filter((k) => /^plugin:[^:]+$/.test(k)).map((k) => k.slice(7)),
    parts: w.parts,
    missing,
    files: w.cursor.files !== false,
    durable: durableVersionsForTest ?? { approvals: await approvalQueue(env).schemaVersion(), supervisor: SUPERVISOR_SCHEMA_VERSION },
  };
  // The key it was made for: the run's data key wrapped again for the
  // public key the run started with (the settings' key then, or for a
  // safety backup the key typed for the restore).
  const publicKey = w.cursor.publicKey ?? s.public_key!;
  const wrapped = await wrapKey(w.raw, publicKey, w.row.backup_id);
  // Issue #425: signed with the key the run started with.
  if (!w.cursor.sign) throw new FinalError(NO_SIGNER);
  const signKey = await openRunKey(env, `sign:${w.row.backup_id}`, w.cursor.sign);
  await dest.put(manifestName(w.row.backup_id), await sealManifest(w.raw, { backupId: w.row.backup_id, createdAt: w.row.started_at, publicKey, key: wrapped }, manifest, signKey));
  const db = await database(env);
  const bytes = w.parts.reduce((n, p) => n + p.bytes, 0);
  await db
    .prepare("INSERT OR REPLACE INTO backups (id, created_at, finished_at, trigger, parts, bytes, destination, state, place) VALUES (?, ?, ?, ?, ?, ?, ?, 'kept', ?)")
    .bind(w.row.backup_id, w.row.started_at, manifest.finishedAt, w.row.trigger, w.parts.length, bytes, dest.identity, w.row.place)
    .run();
  await db.prepare("UPDATE backup_settings SET missed_at = CASE WHEN ? = 'scheduled' THEN NULL ELSE missed_at END WHERE id = 1").bind(w.row.trigger).run();
  // The signing key stays for the self-check, which checks the signature
  // as written (issue #425), and goes after it.
  w.cursor = { stage: w.row.selfcheck === 1 ? "verify" : "retention", i: 0, after: 0, then: w.cursor.then, ...(w.row.selfcheck === 1 ? { sign: w.cursor.sign } : {}) };
  w.tallies = {};
  await save(w);
}

async function finishBackup(w: Work): Promise<void> {
  const parts = w.parts;
  const report = { ok: true, parts: parts.length, bytes: parts.reduce((n, p) => n + p.bytes, 0) };
  const then = w.cursor.then;
  if (!then) return finish(w, report);
  // Issue #403: this version changed while the safety backup was made (a
  // deploy with another migration list), or (issue #422) the dry run aged
  // past its 24 hours meanwhile: it no longer stands for what the restore
  // would do, so it does not start and nothing is emptied.
  const problem = await dryRunProblem(w.env, then.backupId);
  if (problem) {
    const why = HANDOFF_REFUSED[problem];
    await finish(w, { ...report, restore: null, restoreRefused: why });
    await tellOwners(w.env, "The restore did not start", `${why}. The restore over this workspace did not start, and nothing was removed. Run a dry run of ${then.backupId} again, then restore it. See Settings, Backups.`);
    return;
  }
  // Issue #400: the safety backup is made, listed and its self-check passed:
  // the restore over this workspace starts, in the same batch that ends this
  // run, so no other run comes between them.
  w.cursor.stage = "done";
  const db = await database(w.env);
  const now = new Date().toISOString();
  const cursor: Cursor = { stage: "empty", i: 0, after: 0, safety: w.row.backup_id, undo: { key: await sealRunKey(w.env, then.restoreId, w.raw), place: JSON.parse(w.row.place!) as Place }, ...(then.asItWas ? { asItWas: true } : {}) };
  // The guard first: a run stopped (or taken over) meanwhile starts nothing.
  const [, ended] = await db.batch([
    leaseGuard(db, w),
    db
      .prepare("UPDATE backup_runs SET state = 'done', phase = 'done', cursor = ?, tallies = ?, parts = ?, report = ?, data_key = NULL, updated_at = ?, finished_at = ?, lease = NULL, lease_until = 0 WHERE id = ? AND state = 'running' AND lease = ?")
      .bind(JSON.stringify({ stage: "done", i: 0, after: 0 }), JSON.stringify(w.tallies), JSON.stringify(w.parts), JSON.stringify({ ...report, restore: then.restoreId }), now, now, w.row.id, w.lease),
    db
      .prepare(
        "INSERT INTO backup_runs (id, kind, backup_id, trigger, state, phase, cursor, tallies, parts, data_key, selfcheck, started_by, started_at, updated_at, place) SELECT ?, 'restore', ?, 'manual', 'running', ?, ?, '{}', '[]', ?, 0, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM backup_runs WHERE state = 'running')",
      )
      .bind(then.restoreId, then.backupId, cursor.stage, JSON.stringify(cursor), then.key, w.row.started_by, now, now, JSON.stringify(then.place)),
  ]);
  if (!ended.meta.changes) throw new LeaseLost();
}

// ---------------------------------------------------------------------------
// Reading a backup back: the self-check and the dry run
// ---------------------------------------------------------------------------

// `selfCheck`: a backup reading back what it wrote. A dry run and a restore
// checked the signature with the key typed when they opened the backup.
async function readManifest(w: Work, dest: Destination, selfCheck: boolean): Promise<BackupManifest & { missing?: string[] }> {
  const bytes = await dest.get(manifestName(w.row.backup_id));
  if (!bytes) throw new Error(`the manifest of ${w.row.backup_id} is not at ${dest.label}`);
  const h = readHeader(bytes);
  // Issue #425: a backup's self-check reads its manifest back with the key
  // it was signed with, so a manifest not signed as written fails it.
  // Issue #445: a self-check without that key fails too, never skips it.
  if (selfCheck) {
    if (!w.cursor.sign) throw new FinalError("the self-check cannot check the signature, because the run holds no signing key");
    if ((await headerSignature(await openRunKey(w.env, `sign:${w.row.backup_id}`, w.cursor.sign), h)) !== "ok") throw new Error("the manifest read back is not signed as it was written");
  }
  return openManifest(w.raw, h);
}

async function readPart(w: Work, dest: Destination, m: BackupManifest, index: number): Promise<Uint8Array> {
  return readPartOf(w.raw, w.row.backup_id, dest, m, index);
}
async function readPartOf(raw: Uint8Array, backupId: string, dest: Destination, m: BackupManifest, index: number): Promise<Uint8Array> {
  const p = m.parts[index - 1];
  const bytes = await dest.get(partName(backupId, index, p.tag));
  if (!bytes) throw new Error(`part ${index} of ${m.parts.length} is missing at ${dest.label}`);
  if (bytes.length !== p.bytes || (await sha256Hex(bytes)) !== p.sha256) throw new Error(`part ${index} is not the part the manifest lists (changed or replaced)`);
  return gunzip(await open(raw, backupId, index, bytes));
}

function tallyRecords(plain: Uint8Array, tallies: Tallies): void {
  for (const { header, body } of readRecords(plain)) {
    if (header.t === "rows") tallies[header.s] = addTally(tallies[header.s], jsonBody<Cell[][]>(body).map(rowHash));
    else if (header.t === "plugin") tallies[header.s] = addTally(tallies[header.s], [rowHash([new TextDecoder().decode(body)])]);
    else tallies[header.s] = addTally(tallies[header.s], [sliceHash(header.offset, body)], body.length);
  }
}

// What differs between two sets of tallies, in plain words. Empty sections
// (a table with no rows) count as the same as no section.
function differences(expected: Tallies, actual: Tallies, only?: (k: string) => boolean): string[] {
  const out: string[] = [];
  const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  for (const k of [...keys].sort()) {
    if (only && !only(k)) continue;
    const e = expected[k] ?? { rows: 0, sum: "0" };
    const a = actual[k] ?? { rows: 0, sum: "0" };
    if (e.rows !== a.rows || e.sum !== a.sum || (e.bytes ?? 0) !== (a.bytes ?? 0)) out.push(`${k}: expected ${e.rows} rows${e.bytes ? ` (${e.bytes} bytes)` : ""}, found ${a.rows}${a.bytes ? ` (${a.bytes} bytes)` : ""}${e.rows === a.rows ? " with different content" : ""}`);
  }
  return out;
}

// Plain counts for the people deciding: how many of each thing.
function summary(m: BackupManifest): Record<string, number> {
  const n = (k: string) => m.sections[k]?.rows ?? 0;
  const files = Object.keys(m.sections).filter((k) => k.startsWith("file:"));
  return {
    contacts: n("d1:contacts"),
    timeline: n("d1:timeline"),
    consents: n("d1:consents") + n("d1:contact_consents"),
    suppressions: n("d1:suppressions"),
    doNotContact: n("d1:do_not_contact"),
    things: n("d1:things"),
    approvals: n("approvals"),
    sends: n("d1:sends"),
    users: n("d1:users"),
    plugins: m.plugins.length,
    fileVersions: n("d1:file_versions"),
    // File versions whose bytes are not in it (left out, or missing).
    filesMissing: m.files === false ? n("d1:file_versions") : (((m as { missing?: string[] }).missing ?? []).length),
    fileBytes: files.reduce((s, k) => s + (m.sections[k].bytes ?? 0), 0),
    parts: m.parts.length,
  };
}

// Reads parts back and tallies them; at the end compares with the manifest.
// `selfCheck`: the step of a backup (the monthly self-check), else a dry run.
async function verifyStep(w: Work, selfCheck: boolean): Promise<void> {
  const dest = await runDestination(w);
  const m = await readManifest(w, dest, selfCheck);
  // Issue #403: an older backup's D1 rows are brought forward as the restore
  // brings them (staging), so it never passes where the restore would fail.
  // Issue #427: every backup's rows are loaded there, by the dry run and the
  // self-check alike, as every restore loads them: a backup that would not
  // load is never listed as verified, and what the load leaves out is said.
  const stage = !schemaRefusal(m);
  if (stage && !w.cursor.staged) {
    await stagingOpen(w, m);
    w.cursor.staged = true;
    await save(w);
  }
  if (!selfCheck) w.cursor.pluginRefused ??= pluginNamesProblem(m) ?? undefined;
  while (Date.now() < w.deadline && w.cursor.i < m.parts.length) {
    const plain = await readPart(w, dest, m, w.cursor.i + 1);
    tallyRecords(plain, w.tallies);
    if (stage && !w.cursor.stagingRefused) {
      try {
        await stagePart(w, plain, w.cursor.i + 1);
      } catch (err) {
        w.cursor.stagingRefused = errorMessage(err);
      }
    }
    // A dry run brings the tickets forward as the restore does (issue #394),
    // so it never passes where the restore would fail.
    if (!selfCheck && !w.cursor.refused) {
      for (const { header, body } of readRecords(plain)) {
        if (header.t !== "rows" || header.s !== "approvals") continue;
        try {
          await approvalQueue(w.env).migrateRows(header.cols, jsonBody<Cell[][]>(body).map((r) => r.map(valueOf)), durableOf(m).approvals);
        } catch (err) {
          w.cursor.refused = errorMessage(err);
          break;
        }
      }
    }
    // Issue #425: each plugin's bundles pass the checks an install makes,
    // as the restore asks before it loads them.
    if (!selfCheck && !w.cursor.pluginRefused) {
      const regs = (w.cursor.registry ??= {});
      for (const { header, body } of readRecords(plain)) {
        if (header.t === "rows" && header.s === "d1:plugins") {
          for (const row of jsonBody<Cell[][]>(body)) {
            const r = Object.fromEntries(header.cols.map((c, i) => [c, row[i]]));
            (regs[String(r.name)] ??= {}).row = await registryHash(r as never);
          }
          continue;
        }
        if (header.t !== "plugin") continue;
        const state = jsonBody<{ state: SupervisorState }>(body).state;
        const problem = await restoredPluginProblem(header.name, state);
        if (problem) {
          w.cursor.pluginRefused = `plugin ${header.name}: ${problem}`;
          break;
        }
        if (state.install) (regs[header.name] ??= {}).bundle = await registryHash(registryFields(JSON.parse(state.install.bundle) as Bundle));
      }
    }
    // Issue #427: what a restore over this workspace would keep stopped.
    if (!selfCheck) await stoppedHere(w, m, plain);
    w.cursor.i++;
    await save(w);
  }
  if (w.cursor.i < m.parts.length) return;
  // Issue #425: each plugin's row in the list of installed plugins is the
  // copy its bundle gives, and there is no row without an installed bundle.
  if (!selfCheck && !w.cursor.pluginRefused) {
    const off = Object.entries(w.cursor.registry ?? {}).find(([, v]) => v.row !== undefined && v.row !== v.bundle);
    if (off) w.cursor.pluginRefused = `plugin ${off[0]}: its row in the list of installed plugins is not the one its installed bundle gives`;
  }
  if (stage && !w.cursor.stagingRefused) {
    try {
      await stagingForward(w, m);
    } catch (err) {
      w.cursor.stagingRefused = errorMessage(err);
    }
  }
  // The scratch rows go now; what was left out is kept in the cursor.
  if (stage) await stagingWipe(w.env, w.row);
  const diff = differences(m.sections, w.tallies);
  // A self-check whose backup could not be loaded fails (issue #427).
  if (selfCheck && w.cursor.stagingRefused) diff.push(`its rows could not be loaded into a scratch database: ${w.cursor.stagingRefused}`);
  const missing = m.missing ?? [];
  const ok = diff.length === 0;
  const left = leftOutWords(w.cursor.leftOut);
  const db = await database(w.env);
  if (selfCheck) {
    const message = ok ? `Read back and loaded all ${m.parts.length} parts of ${m.backupId}; every count and checksum matched${missing.length ? `; ${missing.length} file versions were missing from storage when it was made` : ""}${left ? `; ${left}` : ""}.` : `${diff.length} sections did not match: ${diff.slice(0, 5).join("; ")}`;
    await db.prepare("UPDATE backup_settings SET selfcheck_at = ?, selfcheck_backup = ?, selfcheck_ok = ?, selfcheck_message = ? WHERE id = 1").bind(new Date().toISOString(), m.backupId, ok ? 1 : 0, message).run();
    if (!ok) {
      // A backup that failed its check is not good: retention waits for a
      // backup that passes, so nothing older is deleted because of it.
      // A safety backup that failed its check: the restore after it does not
      // start, and nothing here is removed.
      const halted = w.cursor.then ? " The restore over this workspace did not start, and nothing was removed." : "";
      await tellOwners(w.env, "The backup self-check found a problem", `${message}${halted} See Settings, Backups.`);
      await finish(w, { ok: false, parts: m.parts.length, bytes: m.parts.reduce((n, p) => n + p.bytes, 0), selfCheck: message, retention: "skipped", ...(w.cursor.then ? { restore: null } : {}) });
      return;
    }
    await db.prepare("UPDATE backups SET verified = 1 WHERE id = ?").bind(m.backupId).run();
    w.cursor = { stage: "retention", i: 0, after: 0, then: w.cursor.then };
    w.tallies = {};
    await save(w);
    return;
  }
  const keyPlan = await vaultKeyPlan(w.env, m, w.raw);
  const vault = keyPlan.ok;
  const schemaNo = schemaRefusal(m) ?? (w.cursor.stagingRefused ? `its data could not be brought to this version's shape: ${w.cursor.stagingRefused}` : null);
  const schema = !schemaNo;
  const e = await emptiness(w.env);
  const refused = durableRefusal(m) ?? w.cursor.refused;
  const pluginRefused = w.cursor.pluginRefused;
  // Issue #400: which restore this would be. Into an empty workspace; or
  // only over this one, which needs a safety backup first (a place approved
  // now) and replaces what the counts say, keeping the stop lists.
  const over = e.empty ? null : { ...(await replacedHere(w.env, e.keep)), found: e.found };
  const safety = over ? await safetyPlace(w.env).then(() => null, (err: unknown) => errorMessage(err)) : null;
  const pending = await pendingSafety(w.env);
  const blocked = pending && pending.backupId !== m.backupId ? pending : null;
  const checks = [
    { name: "parts", ok: true, detail: `all ${m.parts.length} parts are there, unchanged, and decrypt` },
    { name: "counts", ok, detail: ok ? "every count and checksum matches the manifest" : diff.slice(0, 20).join("; ") },
    // Issue #427: rows the load leaves out do not stop a restore.
    { name: "rows", ok: true, detail: left ?? "every row loads" },
    { name: "approvals", ok: !refused, detail: refused ? `its approvals cannot be restored here: ${refused}` : "its approvals can be brought to this version's shape" },
    { name: "plugins", ok: !pluginRefused, detail: pluginRefused ? `a plugin in it does not pass the checks an install makes, so it cannot be restored: ${pluginRefused}` : "every plugin in it passes the checks an install makes" },
    { name: "schema", ok: schema, detail: schemaNo ? `${schemaNo}: deploy that version or a newer one to restore it` : schemaWords(m) },
    { name: "vaultKey", ok: vault, detail: vaultKeyWords(keyPlan) },
    {
      name: "files",
      ok: m.files !== false && missing.length === 0,
      detail:
        m.files === false
          ? `files were not included in this backup: after a restore its ${summary(m).fileVersions} file versions show as missing (their details come back, their contents do not)`
          : missing.length
            ? `${missing.length} file versions were missing from storage when it was made`
            : "every file version is in it",
    },
    {
      name: "workspace",
      ok: safety === null,
      detail: !over
        ? "this workspace is empty, so it is restored into it as it is"
        : safety
          ? safety
          : `this workspace is not empty (${e.found.join("; ")}): only Restore over this workspace restores here; it first makes a safety backup of this workspace, then replaces it, keeping its do-not-contact list and suppressions`,
    },
    { name: "pending", ok: !blocked, detail: blocked ? `not yet: ${pendingWords(blocked)}` : "no earlier restore over this workspace is left unfinished" },
  ];
  await finish(w, {
    ok: ok && !refused && !pluginRefused && schema,
    canRestore: checks.every((c) => c.ok || c.name === "files"),
    kind: over ? "over" : "empty",
    ...(over ? { replaces: over.replaces, keeps: over.keeps } : {}),
    // Issue #427: over this workspace, what was stopped here after the
    // backup stays stopped (none when it is the safety backup that undoes an
    // unfinished restore: that one is put back as it was).
    ...(over ? { staysStopped: pending?.backupId === m.backupId ? emptyStopped() : (w.cursor.stopped ?? emptyStopped(w.cursor.before)) } : {}),
    backupId: m.backupId,
    createdAt: m.createdAt,
    // Issue #403: the migrations this dry run checked against; a restore
    // needs a dry run made at its own.
    schema: schemaNow(),
    counts: summary(m),
    leftOut: w.cursor.leftOut ?? { orphans: {}, repeats: {} },
    checks,
    plugins: m.plugins,
  });
}

// Issue #427 (dry run): the backup's send approvals active in it and ended
// here after it was made, and its pages taken down here after it, counted
// into the cursor (`stopped`) part by part: a restore over this workspace
// loads them withdrawn and down (keepStopped).
async function stoppedHere(w: Work, m: BackupManifest, plain: Uint8Array): Promise<void> {
  const db = await database(w.env);
  const before = (w.cursor.before ??= await stoppedSince(db, m.createdAt));
  const ended = new Set(before.ended);
  const down = new Set(before.down);
  const st = (w.cursor.stopped ??= emptyStopped(before));
  for (const { header, body } of readRecords(plain)) {
    if (header.t !== "rows" || (header.s !== "d1:item_approvals" && header.s !== "d1:published_pages")) continue;
    const rows = jsonBody<Cell[][]>(body);
    if (header.s === "d1:published_pages") {
      for (const r of rows) {
        const path = String(valueOf(r[header.cols.indexOf("path")]));
        if (!down.has(path)) continue;
        st.pages++;
        if (st.paths.length < STOPPED_LISTED) st.paths.push(path);
      }
    } else {
      for (const r of rows) {
        const id = String(valueOf(r[header.cols.indexOf("id")]));
        if (valueOf(r[header.cols.indexOf("state")]) !== "active" || !ended.has(id)) continue;
        st.approvals++;
        if (st.approvalIds.length < STOPPED_LISTED) st.approvalIds.push(id);
      }
    }
  }
}

async function dryRunStep(w: Work): Promise<void> {
  await verifyStep(w, false);
}

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

// The backups kept at one place (the run's, else the place approved now),
// each deleted there.
export async function applyRetention(env: KernelEnv, at?: Place): Promise<string[]> {
  const s = await settingsRow(env);
  const place = at ?? (await approvedPlace(env));
  const db = await database(env);
  const kept = (await db.prepare("SELECT id, created_at, verified, trigger FROM backups WHERE state = 'kept' AND destination = ?").bind(placeIdentity(place)).all<{ id: string; created_at: string; verified: number; trigger: string }>()).results;
  // Issue #400: a safety backup is kept until SAFETY_KEPT_DAYS after it was
  // made, whatever the retention settings say: it is how a restore over
  // this workspace is undone.
  const keptUntil = Date.now() - SAFETY_KEPT_DAYS * 86_400_000;
  const held = new Set(kept.filter((b) => b.trigger === "safety" && Date.parse(b.created_at) > keptUntil).map((b) => b.id));
  // And, whatever its age, the one a restore must start from (pendingSafety).
  const pending = await pendingSafety(env);
  if (pending) held.add(pending.backupId);
  // The newest backup whose self-check passed is always kept, whatever the
  // retention settings say: it is the one known to restore.
  const newestGood = kept.filter((b) => b.verified === 1).map((b) => ({ id: b.id, createdAt: b.created_at })).sort(newestFirst)[0]?.id;
  const gone = toDelete(kept.map((b) => ({ id: b.id, createdAt: b.created_at })), retentionOf(s), s.time_zone).filter((id) => id !== newestGood && !held.has(id));
  for (const id of gone) {
    // The parts first, the manifest last: a half-deleted backup has no
    // manifest and is never offered for a restore.
    await removeBackup(env, id, place);
  }
  return gone;
}

// ---------------------------------------------------------------------------
// Restore
// ---------------------------------------------------------------------------

// What a restored row becomes: work that was waiting is not resumed.
function settle(table: string, cols: string[], row: unknown[]): unknown[] {
  const at = (c: string) => cols.indexOf(c);
  const r = [...row];
  if (table === "sends" && ["queued", "sending"].includes(r[at("status")] as string)) {
    r[at("status")] = "cancelled";
    r[at("reason")] = RESTORED;
    r[at("lease")] = null;
  } else if (table === "flow_runs" && ["running", "waiting"].includes(r[at("state")] as string)) {
    r[at("state")] = "exited";
    r[at("reason")] = RESTORED;
  } else if (table === "item_approvals" && r[at("state")] === "pending") {
    r[at("state")] = "withdrawn";
    r[at("reason")] = RESTORED;
  } else if (table === "approvals" && r[at("state")] === "pending") {
    r[at("state")] = "withdrawn";
    r[at("withdrawn_reason")] = RESTORED;
  } else if (table === "activity" && ["queued", "running"].includes(r[at("state")] as string)) {
    r[at("state")] = "failed";
    r[at("message")] = RESTORED;
  }
  return r;
}

async function restoreStep(w: Work): Promise<void> {
  const env = w.env;
  const db = await database(env);
  const dest = await runDestination(w);
  const m = await readManifest(w, dest, false);
  const names = pluginNamesProblem(m);
  if (names) throw new FinalError(`this backup cannot be restored: ${names}`);
  if (w.cursor.stage === "empty") await emptyStep(w, m);
  if (w.cursor.stage === "empty") return;
  const skip = new Set(w.cursor.skip ?? []);
  // Issue #427: what is here already is read over as many steps as it takes.
  const here = w.cursor.stage === "prepare" ? await readBackStep(w, null, skip) : null;
  if (w.cursor.stage === "prepare" && here) {
    // The people of the backup come in next to the Owner doing the restore,
    // whose account and sign-in stay all through it (so they can follow it
    // and stop it, and are never locked out if it fails). A backup holds no
    // passwords: they keep theirs, on the backup's account with their email
    // if there is one (see loadPart), and everyone else is invited again.
    const keep = w.row.started_by ? await db.prepare("SELECT id, email FROM users WHERE id = ?").bind(w.row.started_by).first<{ id: string; email: string }>() : null;
    // Issue #392: the backup's vault keys this deploy lacks go into its key
    // ring before any row is loaded, so every lookup and link of the
    // restored data works from the first part on. Safe to repeat.
    const keys = await vaultKeyPlan(env, m, w.raw);
    if (!keys.ok) throw new FinalError(keys.why);
    // Saved before the keys go in, so a step taken up again after that
    // still reports what this one found.
    if (!w.cursor.vaultKey) {
      w.cursor.vaultKey = keys.vault;
      await save(w);
    }
    await takeOver(env, keys.keys, { userId: w.row.started_by ?? CORE_REQUESTER });
    const keepId = keep?.id ?? "";
    // What is here already (the destination plugins' rows, the restorer's
    // account), so the check after the load can add it to what the backup
    // holds; the notices the batch below deletes count as none.
    const tickets = await approvalsHere(env);
    w.tallies = { ...here, "approvals:before": tickets.tally };
    delete w.tallies["d1:notifications"];
    // Issue #400: what is here keeps its place; the load leaves out the
    // backup's rows with the same keys (these tables and tickets only).
    const present = Object.keys(w.tallies).filter((k) => k.startsWith("d1:") && k !== "d1:users").map((k) => k.slice(3));
    // Issue #403: a backup's D1 rows go into a scratch database shaped by
    // its own migrations, the ones it did not have run there, and the rows
    // come out in this version's shape (forward, copy). Issue #427: every
    // backup's, so a row whose parent is not in it, or a key it holds twice,
    // is left out there and counted, never failing the load into D1.
    const staged = true;
    await stagingOpen(w, m);
    w.cursor = { ...w.cursor, stage: "load", i: 0, keep, present, tickets: tickets.ids, keptHere: {}, staged };
    await db.batch([leaseGuard(db, w), ...dropOtherAccounts(db, keepId), await saveStatement(w)]);
  }
  while (w.cursor.stage === "load" && Date.now() < w.deadline && w.cursor.i < m.parts.length) {
    const plain = await readPart(w, dest, m, w.cursor.i + 1);
    if (w.cursor.staged) await stagePart(w, plain, w.cursor.i + 1);
    const statements = await loadPart(w, plain, skip, w.cursor.i + 1, noBytes(m), durableOf(m).approvals, w.cursor.staged === true);
    if (interruptBefore(`load:${w.cursor.i + 1}`)) throw new TestInterrupt();
    w.cursor.i++;
    // The part's D1 rows and the cursor past it are one transaction: a part
    // is in D1 exactly when the run says so. The guard first: a step that
    // lost the run writes nothing.
    try {
      await db.batch([leaseGuard(db, w), ...statements, await saveStatement(w)]);
    } catch (err) {
      if (!(await holdsRun(w))) throw new LeaseLost();
      throw err;
    }
  }
  if (w.cursor.stage === "load" && w.cursor.i >= m.parts.length) {
    w.cursor = { ...w.cursor, stage: w.cursor.staged ? "forward" : "check", i: 0 };
    await db.batch([leaseGuard(db, w), await saveStatement(w)]);
  }
  if (w.cursor.stage === "forward" && Date.now() < w.deadline) {
    await stagingForward(w, m);
    w.cursor = { ...w.cursor, stage: "copy", t: 0, after: 0 };
    await save(w);
  }
  // The brought-forward rows, a page at a time in the order a restore writes
  // the tables, each page in one batch with the cursor past it.
  while (w.cursor.stage === "copy" && Date.now() < w.deadline) {
    const table = BACKED_UP_TABLES[w.cursor.t ?? 0];
    if (table === undefined) {
      // Not fatal: finish wipes again.
      await stagingWipe(env, w.row);
      w.cursor = { ...w.cursor, stage: "check", t: 0, after: 0 };
      await db.batch([leaseGuard(db, w), await saveStatement(w)]);
      break;
    }
    const page = await staging(env).page(w.row.id, table, w.cursor.after, copyRows, PAGE_BYTES);
    const statements = page.rows.length ? await d1Rows(w, db, table, page.cols, page.rows.map((r) => r.map(cellOf)), skip, noBytes(m)) : [];
    if (page.rows.length && interruptBefore(`copy:${table}:${w.cursor.after}`)) throw new TestInterrupt();
    w.cursor = page.next === null ? { ...w.cursor, t: (w.cursor.t ?? 0) + 1, after: 0 } : { ...w.cursor, after: page.next };
    try {
      await db.batch([leaseGuard(db, w), ...statements, await saveStatement(w)]);
    } catch (err) {
      if (!(await holdsRun(w))) throw new LeaseLost();
      throw err;
    }
  }
  const actual = w.cursor.stage === "check" && Date.now() < w.deadline ? await readBackStep(w, m, skip) : null;
  if (w.cursor.stage === "check" && actual) {
    const expected = w.tallies;
    const diff = differences(expected, actual, (k) => !k.startsWith("approvals"));
    // The tickets that were here plus the restored ones (a sum adds up).
    const now = await approvalsTally(env);
    const before = expected["approvals:before"] ?? { rows: 0, sum: "0" };
    const restored = expected.approvals ?? { rows: 0, sum: "0" };
    const sum = ((BigInt(before.sum) + BigInt(restored.sum)) & ((1n << 64n) - 1n)).toString();
    if (now.rows !== before.rows + restored.rows || now.sum !== sum) diff.push(`approvals: expected ${before.rows + restored.rows}, found ${now.rows}${now.rows === before.rows + restored.rows ? " with different content" : ""}`);
    for (const name of m.plugins.filter((p) => !skip.has(p))) await plugins(env, name).restoreDone();
    w.cursor = { ...w.cursor, stage: w.cursor.undo ? "reapply" : "done", i: 0, t: 0, after: 0, diff };
    if (w.cursor.undo) await save(w);
  }
  if (w.cursor.stage === "reapply") await reapplyStep(w, m);
  if (w.cursor.stage === "done") await finishRestore(w, m, skip);
}

// The restore's report and the Owners' notice. The load's check is strict
// (`diff`); the stop records put back after it are checked on their own and
// listed (`reapplied`).
async function finishRestore(w: Work, m: BackupManifest, skip: Set<string>): Promise<void> {
  const env = w.env;
  const diff = [...(w.cursor.diff ?? [])];
  const r = w.cursor.reapplied;
  if (r) diff.push(...r.failures);
  const ok = diff.length === 0;
  const counts = summary(m);
  const files = { included: m.files !== false, missing: counts.filesMissing };
  const recreate = await recreateList(env);
  if (files.missing) recreate.unshift(files.included ? `${files.missing} file versions were missing when the backup was made; they show as missing. Upload them again if you have them.` : `Files were not included in this backup: ${files.missing} file versions show as missing. Upload the ones you need again.`);
  const safety = w.cursor.safety ?? null;
  const reapplied = r ? { withdrawals: r.withdrawals, withoutContact: r.withoutContact, deletions: r.deletions } : null;
  // Issue #392: whether the backup was made with another vault key, now in this deploy's ring.
  const vaultKey = w.cursor.vaultKey ?? (m.vaultCheck === (await vaultCheck(env)) ? "same" : "held");
  const leftOut = w.cursor.leftOut ?? { orphans: {}, repeats: {} };
  const stopped = w.cursor.stopped ?? emptyStopped(w.cursor.before);
  await finish(w, { ok, kind: safety ? "over" : "empty", safetyBackup: safety, reapplied, backupId: m.backupId, vaultKey, counts, files, keptHere: w.cursor.keptHere ?? {}, leftOut, stopped, differences: diff.slice(0, 50), skipped: [...skip], recreate, reinvite: await reinviteList(env) });
  // Issue #404: the stop records the failed restores before it read (taken
  // over by this one, or no longer needed) leave their cursors too. The run
  // ended already: a failure here is logged, and the next restore that
  // finishes clears them (issue #422).
  try {
    await (await database(env)).prepare("UPDATE backup_runs SET cursor = json_remove(cursor, '$.late', '$.lateWithout', '$.lateDone') WHERE kind = 'restore' AND state = 'failed' AND json_extract(cursor, '$.late') IS NOT NULL").run();
  } catch (err) {
    console.error(`could not clear the late records of earlier restore runs: ${errorMessage(err)}`);
  }
  const undo = safety ? ` The safety backup ${safety} holds this workspace as it was before.` : "";
  const again =
    (reapplied && (reapplied.withdrawals || reapplied.deletions) ? ` ${reapplied.withdrawals} withdrawals of consent and ${reapplied.deletions} deletions on request made here after the backup were applied again.` : "") +
    (stopped.approvals || stopped.pages ? ` ${stopped.approvals} send approvals and ${stopped.pages} pages stopped here after the backup stay stopped.` : "") +
    (stopped.capped ? ` ${cappedWords(stopped.capped)}` : "") +
    (leftOutWords(leftOut) ? ` From the backup, ${leftOutWords(leftOut)}.` : "");
  await tellOwners(env, ok ? "The restore finished" : "The restore finished with differences", ok ? `Backup ${m.backupId} was restored and every count and checksum matched.${again}${undo} Settings, Backups lists what to set up again.` : `Backup ${m.backupId} was restored, but ${diff.length} sections differ.${again}${undo} See Settings, Backups.`);
}

// Issue #400: after the load (and its check), what was stopped here after
// the backup stays stopped. `t` 0 reads the safety backup's stop records
// (STOP_ROWS) part by part and puts back those the load did not bring
// whose contact is here; then (`t` 1, and 2 for the last page) a page at a
// time, the restored contacts whose address was put on the do-not-contact
// list after the backup was made are deleted again through the kernel's
// deletion. Each piece is checked as it is done: what failed is a line of
// the report, so the run keeps counts, not lists.
// Which of these values `table`.`col` holds, 90 at a time.
async function idsThere(db: D1Database, table: string, col: string, values: unknown[]): Promise<Set<unknown>> {
  const out = new Set<unknown>();
  const list = [...new Set(values)];
  for (let i = 0; i < list.length; i += 90) {
    const chunk = list.slice(i, i + 90);
    for (const row of (await db.prepare(`SELECT ${quote(col)} AS v FROM ${quote(table)} WHERE ${quote(col)} IN (${chunk.map(() => "?").join(", ")})`).bind(...chunk).all<{ v: unknown }>()).results) out.add(row.v);
  }
  return out;
}

// The rows of one table of stop records to put back: those not here by id,
// whose contact is here.
// `counted`: ids already counted as without a contact (issue #404: the late
// pass before the safety backup's, as strings), not counted again.
async function putBackRows(db: D1Database, r: NonNullable<Cursor["reapplied"]>, table: string, cols: string[], rows: Cell[][], counted: Set<string> = new Set()): Promise<{ statements: D1PreparedStatement[]; put: { table: string; id: unknown }[]; without: unknown[] }> {
  const statements: D1PreparedStatement[] = [];
  const put: { table: string; id: unknown }[] = [];
  const without: unknown[] = [];
  const id = cols.indexOf("id");
  const contact = cols.indexOf("contact_id");
  // Issue #427: looked up a group at a time, not a row at a time.
  const there = await idsThere(db, table, "id", rows.map((row) => valueOf(row[id])));
  const contacts = contact >= 0 ? await idsThere(db, "contacts", "id", rows.map((row) => valueOf(row[contact]))) : null;
  for (const row of rows) {
    if (there.has(valueOf(row[id]))) continue;
    if (contacts && !contacts.has(valueOf(row[contact]))) {
      if (!counted.has(String(valueOf(row[id])))) r.withoutContact++;
      counted.add(String(valueOf(row[id])));
      without.push(valueOf(row[id]));
      continue;
    }
    there.add(valueOf(row[id]));
    statements.push(db.prepare(`INSERT INTO ${quote(table)} (${cols.map(quote).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).bind(...row.map(valueOf)));
    put.push({ table, id: valueOf(row[id]) });
  }
  return { statements, put, without };
}

// Test-only (issue #404): each step of the empty and reapply stages does at
// most this many passes (null: until its deadline), so a test resumes them
// across steps.
let stepPasses: number | null = null;
export function stepPassesForTest(n: number | null): void {
  stepPasses = n;
}
const passesSeen = new WeakMap<Work, number>();
function stepGoesOn(w: Work): boolean {
  if (Date.now() >= w.deadline) return false;
  if (stepPasses === null) return true;
  const n = (passesSeen.get(w) ?? 0) + 1;
  passesSeen.set(w, n);
  return n <= stepPasses;
}

async function reapplyStep(w: Work, m: BackupManifest): Promise<void> {
  const env = w.env;
  const db = await database(env);
  const c = w.cursor;
  const r = (c.reapplied ??= { withdrawals: 0, withoutContact: 0, deletions: 0, failures: [] });
  const failed = (line: string) => {
    if (r.failures.length < 20) r.failures.push(line);
  };
  const undo = c.undo!;
  const lastStop = Math.max(...Object.keys(STOP_ROWS).map((t) => BACKED_UP_TABLES.indexOf(t)));
  // The rows and the cursor past them in one batch, as the load does; then
  // each is checked.
  const putAndCheck = async (statements: D1PreparedStatement[], put: { table: string; id: unknown }[]) => {
    r.withdrawals += put.length;
    await db.batch([leaseGuard(db, w), ...statements, await saveStatement(w)]);
    const lines = r.failures.length;
    for (const table of new Set(put.map((x) => x.table))) {
      const ids = put.filter((x) => x.table === table).map((x) => x.id);
      const back = await idsThere(db, table, "id", ids);
      for (const x of ids) if (!back.has(x)) failed(`a stop record made here after the backup (${table} ${String(x)}) was not put back`);
    }
    if (r.failures.length > lines) await save(w);
  };
  while (c.stage === "reapply" && stepGoesOn(w)) {
    if (c.t === 0 && !c.lateDone && c.late) {
      // Issue #404: first the stop records made while the safety backup was
      // being made, which it may not hold.
      const statements: D1PreparedStatement[] = [];
      const put: { table: string; id: unknown }[] = [];
      const without: string[] = [];
      for (const [table, late] of Object.entries(c.late ?? {})) {
        const one = await putBackRows(db, r, table, late.cols, late.rows);
        statements.push(...one.statements);
        put.push(...one.put);
        without.push(...one.without.map((x) => `${table}:${String(x)}`));
      }
      if (without.length) c.lateWithout = without;
      // Kept until the restore finishes: a restore that fails after this
      // still hands them to the next one (lateStops).
      c.lateDone = true;
      await putAndCheck(statements, put);
    } else if (c.t === 0) {
      const dest = await placeDestination(env, undo.place);
      const raw = await openRunKey(env, w.row.id, undo.key);
      const sm = await openManifest(raw, readHeader((await dest.get(manifestName(c.safety!)))!));
      if (c.i >= sm.parts.length) {
        Object.assign(c, { t: 1, i: 0, after: 0, batch: [] });
        await save(w);
        continue;
      }
      const plain = await readPartOf(raw, c.safety!, dest, sm, c.i + 1);
      const statements: D1PreparedStatement[] = [];
      const put: { table: string; id: unknown }[] = [];
      let past = false;
      for (const { header, body } of readRecords(plain)) {
        if (header.t !== "rows" || !header.s.startsWith("d1:") || BACKED_UP_TABLES.indexOf(header.s.slice(3)) > lastStop) {
          past = true;
          break;
        }
        const table = header.s.slice(3);
        const stop = STOP_ROWS[table];
        if (!stop) continue;
        const counted = new Set<string>((c.lateWithout ?? []).filter((x) => x.startsWith(`${table}:`)).map((x) => x.slice(table.length + 1)));
        const one = await putBackRows(db, r, table, header.cols, jsonBody<Cell[][]>(body).filter((row) => stop.stop(header.cols, row)), counted);
        statements.push(...one.statements);
        put.push(...one.put);
      }
      if (past) Object.assign(c, { t: 1, i: 0, after: 0, batch: [] });
      else c.i++;
      await putAndCheck(statements, put);
    } else if ((c.batch ?? []).length > c.i) {
      // The kernel's own deletion, done again: the contact and what refers
      // to it go, a deletion is recorded, the plugins are told. A contact
      // already gone (a step that stopped after deleting it) counts too.
      const id = c.batch![c.i];
      await deleteContact(env, id, { userId: w.row.started_by ?? "" });
      if (await db.prepare("SELECT 1 AS x FROM contacts WHERE id = ?").bind(id).first()) failed(`a contact deleted on request here after the backup (${id}) is still here`);
      r.deletions++;
      c.i++;
      await save(w);
    } else if (c.t === 2) {
      c.stage = "done";
    } else {
      const listed = new Set((await db.prepare("SELECT fingerprint FROM do_not_contact WHERE channel = 'email' AND added_at > ?").bind(m.createdAt).all<{ fingerprint: string }>()).results.map((x) => x.fingerprint));
      const page = listed.size ? (await db.prepare("SELECT rowid AS r, id, email FROM contacts WHERE rowid > ? AND email IS NOT NULL ORDER BY rowid LIMIT ?").bind(c.after, PAGE_ROWS).all<{ r: number; id: string; email: string }>()).results : [];
      const batch: string[] = [];
      // Issue #392: an entry made under any key of the ring.
      const keys = await ringKeys(env);
      for (const p of page) if ((await fingerprints(env, "email", p.email, keys)).some((f) => listed.has(f))) batch.push(p.id);
      Object.assign(c, { batch, i: 0, after: page.length ? page[page.length - 1].r : c.after, t: page.length < PAGE_ROWS ? 2 : 1 });
      await save(w);
    }
  }
}

// The columns of a user that a backup leaves out: a password, and an invite.
const USER_SECRETS = ["pw_hash", "pw_salt", "pw_iterations", "pw_algorithm", "invite_hash", "invite_expires_at", "joined_at"];
function stripUser(cols: string[], row: Cell[]): Cell[] {
  return row.map((c, i) => (USER_SECRETS.includes(cols[i]) ? null : c)) as Cell[];
}

// The backup's account with the restoring Owner's email takes their
// password and is an Owner; it replaces their account here, in the same
// batch (what refers to that account goes first: sessions, tokens, notices).
// Every other account comes back with no password. Changes `rows` in place
// and returns the statements that go before the rows.
async function keepLogin(w: Work, db: D1Database, cols: string[], rows: Cell[][]): Promise<D1PreparedStatement[]> {
  const k = w.cursor.keep;
  if (!k) return [];
  const at = rows.findIndex((r) => String(r[cols.indexOf("email")] ?? "").toLowerCase() === k.email.toLowerCase());
  if (at < 0) return [];
  const kept = await db.prepare("SELECT * FROM users WHERE id = ?").bind(k.id).first<Record<string, unknown>>();
  if (!kept) return [];
  // Issue #399: the backup's account is their own (a restore into the
  // workspace the backup came from): theirs here stays as it is (password,
  // sessions), and the backup's row is not loaded a second time.
  if (rows[at][cols.indexOf("id")] === k.id) {
    rows.splice(at, 1);
    keptHere(w, "d1:users", 1);
    return [];
  }
  rows[at] = rows[at].map((c, i) => {
    const name = cols[i];
    if (USER_SECRETS.includes(name)) return cellOf(kept[name]);
    if (name === "role") return "owner";
    if (name === "disabled_at" || name === "disabled_by") return null;
    return c;
  }) as Cell[];
  // Their account here leaves what was here before the load.
  const keys = Object.keys(kept);
  const before = w.tallies["d1:users"] ?? { rows: 0, sum: "0" };
  const h = rowHash(stripUser(keys, keys.map((c) => cellOf(kept[c]))));
  w.tallies["d1:users"] = { rows: before.rows - 1, sum: ((BigInt(before.sum) - h) & ((1n << 64n) - 1n)).toString() };
  return [
    db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(k.id),
    db.prepare("DELETE FROM mcp_tokens WHERE user_id = ?").bind(k.id),
    db.prepare("DELETE FROM notifications WHERE user_id = ?").bind(k.id),
    moveLogins(db, k.id, String(rows[at][cols.indexOf("id")])),
    db.prepare("DELETE FROM users WHERE id = ?").bind(k.id),
  ];
}

// The people to invite again after a restore (they have no way to sign in).
async function reinviteList(env: KernelEnv): Promise<{ id: string; name: string; email: string; role: string }[]> {
  const db = await database(env);
  return (await db.prepare("SELECT id, name, email, role FROM users WHERE joined_at IS NULL AND disabled_at IS NULL ORDER BY name").all<{ id: string; name: string; email: string; role: string }>()).results;
}

// The first statement of a batch that writes a run's state: it fails (and
// with it the batch) unless this step still holds the run.
function leaseGuard(db: D1Database, w: Work): D1PreparedStatement {
  return db.prepare("SELECT CASE WHEN (SELECT lease FROM backup_runs WHERE id = ? AND state = 'running') = ? THEN 1 ELSE json('lease lost') END AS ok").bind(w.row.id, w.lease);
}
async function holdsRun(w: Work): Promise<boolean> {
  const db = await database(w.env);
  return !!(await db.prepare("SELECT 1 AS x FROM backup_runs WHERE id = ? AND state = 'running' AND lease = ?").bind(w.row.id, w.lease).first());
}
// Test-only (test routes): a restore's step stops after a part was loaded
// everywhere but D1 and before its batch, as if the isolate died there; once
// for each part, so every part is loaded twice. Issue #422: the same before
// the batch of each page the copy stage takes from the scratch database.
let interruptEach = false;
const interrupted = new Set<string>();
export function interruptForTest(on: boolean): void {
  if (on && !interruptEach) interrupted.clear();
  interruptEach = on;
}
// Issue #499: how many interruptions fired at a place starting with `prefix`.
export function interruptCountForTest(prefix: string): number {
  return [...interrupted].filter((a) => a.startsWith(prefix)).length;
}
function interruptBefore(at: string): boolean {
  if (!interruptEach || interrupted.has(at)) return false;
  interrupted.add(at);
  return true;
}

// Issue #394: the versions of the Durable Objects' tables a backup was made
// at (0 when it recorded none), and why this version cannot take them: only
// a newer one is refused; an older one is brought forward by migrations.
function durableOf(m: BackupManifest): { approvals: number; supervisor: number } {
  return { approvals: m.durable?.approvals ?? 0, supervisor: m.durable?.supervisor ?? 0 };
}
function durableRefusal(m: BackupManifest): string | null {
  const d = durableOf(m);
  if (d.approvals > APPROVALS_SCHEMA_VERSION) return `its approvals are at version ${d.approvals}, newer than this version of opensignoff knows (${APPROVALS_SCHEMA_VERSION})`;
  if (d.supervisor > SUPERVISOR_SCHEMA_VERSION) return `its plugin records are at version ${d.supervisor}, newer than this version of opensignoff knows (${SUPERVISOR_SCHEMA_VERSION})`;
  return null;
}
// Test-only (test routes): migrations the next backups say they were made
// at beyond this version's own (issue #403: a backup from a newer version).
let schemaExtraForTest: string[] = [];
export function schemaExtraSetForTest(names: string[]): void {
  schemaExtraForTest = names;
}
// Test-only (test routes): the versions the next backups record.
let durableVersionsForTest: { approvals: number; supervisor: number } | null = null;
export function durableVersionsSetForTest(v: { approvals: number; supervisor: number } | null): void {
  durableVersionsForTest = v;
}

async function approvalsTally(env: KernelEnv): Promise<Tally> {
  return (await approvalsHere(env)).tally;
}
// The tickets here: their tally, and their ids.
async function approvalsHere(env: KernelEnv): Promise<{ tally: Tally; ids: string[] }> {
  let t: Tally = { rows: 0, sum: "0" };
  const ids: string[] = [];
  let after = 0;
  for (;;) {
    const page = await approvalQueue(env).backupPage(after, PAGE_ROWS);
    t = addTally(t, page.rows.map((r) => rowHash(r.map(cellOf))));
    const id = page.cols.indexOf("id");
    for (const r of page.rows) ids.push(String(r[id]));
    if (page.next === null) return { tally: t, ids };
    after = page.next;
  }
}

// Issue #400: the backup's rows left out because a row with the same key
// was here before the load, counted per section for the report.
function keptHere(w: Work, section: string, n: number): void {
  if (n <= 0) return;
  w.cursor.keptHere = { ...(w.cursor.keptHere ?? {}), [section]: (w.cursor.keptHere?.[section] ?? 0) + n };
}

// A table's keys: its primary key and each unique index, by column names.
const keysOf = new Map<string, string[][]>();
async function uniqueKeys(db: D1Database, table: string): Promise<string[][]> {
  const known = keysOf.get(table);
  if (known) return known;
  const cols = (await db.prepare(`PRAGMA table_info(${quote(table)})`).all<{ name: string; pk: number }>()).results;
  const pk = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
  const keys = pk.length ? [pk] : [];
  for (const i of (await db.prepare(`PRAGMA index_list(${quote(table)})`).all<{ name: string; unique: number; origin: string; partial: number }>()).results) {
    // A partial unique index binds only some rows: not a key of every row.
    if (i.unique !== 1 || i.origin === "pk" || i.partial === 1) continue;
    const k = (await db.prepare(`PRAGMA index_info(${quote(i.name)})`).all<{ name: string | null }>()).results.map((c) => c.name);
    if (k.length && k.every((c): c is string => typeof c === "string")) keys.push(k);
  }
  keysOf.set(table, keys);
  return keys;
}

// The backup's rows but those whose primary key or a unique key is taken by
// a row here: that row keeps its place, and the check counts it (it is in
// the tallies read before the load). Only tables that held rows before the
// load are asked, so a restore into an empty workspace asks nothing more.
async function withoutPresent(w: Work, db: D1Database, table: string, cols: string[], rows: Cell[][]): Promise<Cell[][]> {
  const taken = new Set<number>();
  for (const key of await uniqueKeys(db, table)) {
    const at = key.map((k) => cols.indexOf(k));
    if (at.some((i) => i < 0)) continue;
    const asked = rows.map((r, i) => ({ i, v: at.map((j) => valueOf(r[j])) })).filter((x) => !taken.has(x.i) && x.v.every((v) => v !== null && v !== undefined));
    const per = Math.max(1, Math.floor(100 / key.length));
    const list = key.map(quote).join(", ");
    for (let n = 0; n < asked.length; n += per) {
      const chunk = asked.slice(n, n + per);
      const found = (await db
        .prepare(`SELECT ${list} FROM ${quote(table)} WHERE (${list}) IN (VALUES ${chunk.map(() => `(${key.map(() => "?").join(", ")})`).join(", ")})`)
        .bind(...chunk.flatMap((x) => x.v))
        .raw()) as unknown[][];
      const here = new Set(found.map((r) => JSON.stringify(r)));
      for (const x of chunk) if (here.has(JSON.stringify(x.v))) taken.add(x.i);
    }
  }
  keptHere(w, `d1:${table}`, taken.size);
  return taken.size ? rows.filter((_, i) => !taken.has(i)) : rows;
}

// Every account but the restoring Owner's goes, with what refers to it, and
// every notice (statements for one batch).
function dropOtherAccounts(db: D1Database, keepId: string): D1PreparedStatement[] {
  return [
    db.prepare("DELETE FROM sessions WHERE user_id <> ?").bind(keepId),
    db.prepare("DELETE FROM mcp_tokens WHERE user_id <> ?").bind(keepId),
    db.prepare("DELETE FROM notifications"),
    db.prepare("DELETE FROM login_attempts"),
    dropLoginsExcept(db, keepId),
    db.prepare("DELETE FROM users WHERE id <> ?").bind(keepId),
  ];
}

// Issue #400: the tables a restore over this workspace clears, those that
// refer to others first; plugins and their catalog records but the
// destinations'. What it keeps is KEPT_OVER.
const EMPTIED = [...BACKED_UP_TABLES].reverse().filter((t) => !KEPT_OVER.includes(t));

// Issue #404: the stop records (STOP_ROWS) made since the safety backup
// `safety` started (its run's start, or else this run's), newest first, at
// most lateMax in all; `more` when there were more.
// The unfinished restores over this workspace since the last one that
// finished (those pendingSafety looks at) may hold such records they read and
// never put back (they failed before their reapply stage), which no safety
// backup holds: they are taken over too, once by id. Issue #422: always, and
// outside the cap, since no later safety backup holds them either (the cap's
// refusal says the next one does) and only a restore that finishes clears
// them; each failed run read at most lateMax of its own.
async function lateStops(db: D1Database, safety: string, fallback: string): Promise<{ late: Record<string, { cols: string[]; rows: Cell[][] }>; more: boolean; bytes: number }> {
  const started = (await db.prepare("SELECT started_at FROM backup_runs WHERE id = ?").bind(safety).first<{ started_at: string }>())?.started_at ?? fallback;
  const since = new Date(Date.parse(started) - 60_000).toISOString();
  const last = (await db.prepare("SELECT MAX(started_at) AS at FROM backup_runs WHERE kind = 'restore' AND state = 'done'").first<{ at: string | null }>())?.at ?? "";
  const earlier = (await db.prepare("SELECT cursor FROM backup_runs WHERE kind = 'restore' AND state = 'failed' AND started_at > ? AND json_extract(cursor, '$.late') IS NOT NULL ORDER BY started_at DESC").bind(last).all<{ cursor: string }>()).results.map((r) => JSON.parse(r.cursor) as Cursor);
  const out: Record<string, { cols: string[]; rows: Cell[][] }> = {};
  let more = false;
  let total = 0;
  for (const [table, s] of Object.entries(STOP_ROWS)) {
    const raw = (await db.prepare(`SELECT * FROM ${quote(table)} WHERE ${s.since} ORDER BY rowid DESC LIMIT ?`).bind(since, lateMax + 1).raw({ columnNames: true })) as unknown as unknown[][];
    const [names, ...rows] = raw as [string[] | undefined, ...unknown[][]];
    if (total + rows.length > lateMax) more = true;
    // An empty result may come without its column names.
    const cols = names?.length ? names : ((await db.prepare(`SELECT name FROM pragma_table_info(?)`).bind(table).all<{ name: string }>()).results.map((r) => r.name));
    const cells = rows.slice(0, Math.max(0, lateMax - total)).map((row) => row.map(cellOf));
    total += cells.length;
    const seen = new Set(cells.map((row) => row[cols.indexOf("id")]));
    for (const c of earlier) {
      const theirs = c.late?.[table];
      if (!theirs) continue;
      for (const row of theirs.rows) {
        const id = row[theirs.cols.indexOf("id")];
        if (seen.has(id)) continue;
        seen.add(id);
        // In this version's columns, by name: a column it lacks is null.
        cells.push(cols.map((col) => (theirs.cols.includes(col) ? row[theirs.cols.indexOf(col)] : null)));
      }
    }
    if (cells.length) out[table] = { cols, rows: cells };
  }
  return { late: out, more, bytes: JSON.stringify(out).length };
}

// A restore over this workspace empties it first, down to what a restore
// into an empty workspace accepts (checked by emptiness at the end): every
// plugin but the backup destinations (its workflow runs stopped, its keys,
// its database and its records gone), every ticket but those KEPT_SCOPES
// names (a pending install or upgrade of a plugin it removes is withdrawn,
// issue #404), the files' contents, the rows of every backed-up table but the
// stop lists, and every account but the restoring Owner's. Only after the
// safety backup was made and checked (finishBackup starts this run). Each
// piece is safe to do again, and the cursor says how far it got.
// `m`: the backup to restore. Its plugins are cleared too: a restore that
// did not finish may have written their records already.
async function emptyStep(w: Work, m: BackupManifest): Promise<void> {
  const env = w.env;
  const db = await database(env);
  const c = w.cursor;
  while (c.stage === "empty" && stepGoesOn(w)) {
    if (c.i === 0) {
      // Issue #427: what is active and live here, before anything goes.
      // Saved below, before the next pass removes anything.
      if (!c.asItWas && !c.before) {
        c.before = await stoppedSince(db, m.createdAt);
        c.stopped = emptyStopped(c.before);
      }
      // Issue #404: the stop records made since the safety backup started
      // (a minute's margin; one the safety backup holds too is put back
      // once, by id).
      if (!c.late) {
        const late = await lateStops(db, c.safety!, w.row.started_at);
        if (late.more) {
          // Nothing was removed yet: the run ends as a refusal, not as an
          // unfinished restore over this workspace (no safety backup to
          // restore first), and keeps none of the rows.
          delete c.safety;
          await save(w);
          w.row.cursor = JSON.stringify(c);
          throw new FinalError(`more than ${lateMax.toLocaleString("en-US")} withdrawals of consent were recorded here while the safety backup was being made, more than a restore keeps apart, so nothing was removed. Start the restore again: the next safety backup holds them.`);
        }
        // Issue #499: the taken-over rows are outside lateMax, so a hard
        // ceiling on all of them keeps the cursor under D1's value size. No
        // row is dropped: the way out is the safety backup of the earliest
        // restore that did not finish, whose restore finishes and clears them.
        if (late.bytes > lateHard && !c.asItWas) {
          const first = await pendingSafety(env);
          delete c.safety;
          await save(w);
          w.row.cursor = JSON.stringify(c);
          throw new FinalError(`the withdrawals of consent recorded here since earlier restores over this workspace that did not finish are more than a restore keeps apart, so nothing was removed. ${first ? `Restore its safety backup ${first.backupId} first (a dry run of it, then Restore over this workspace, with the same key): that restore keeps them and clears them when it finishes.` : "Restore the safety backup of the earliest of them first."}`);
        }
        c.late = late.late;
      }
      const keep = (await installedPlugins(env)).filter((p) => effectiveScopes(p.manifest.scopes).includes("backup.destination")).map((p) => p.name);
      const names = new Set<string>([
        ...(await db.prepare("SELECT name FROM plugins").all<{ name: string }>()).results.map((r) => r.name),
        ...(await db.prepare("SELECT name FROM kept_plugin_data").all<{ name: string }>()).results.map((r) => r.name),
        ...m.plugins,
      ]);
      // Issue #433: from here on the workspace is being removed. Workflow
      // instances that started before now never go on (restore-guard.ts).
      const at = new Date().toISOString();
      await db.batch([leaseGuard(db, w), db.prepare("INSERT OR IGNORE INTO backup_settings (id) VALUES (1)"), db.prepare("UPDATE backup_settings SET restore_removed_at = ? WHERE id = 1").bind(at)]);
      Object.assign(c, { i: 1, t: 0, after: 0, skip: keep, plugins: [...names].filter((n) => !keep.includes(n)).sort() });
    } else if (c.i === 1) {
      const name = c.plugins?.[c.t ?? 0];
      if (name === undefined) Object.assign(c, { i: 2, t: 0 });
      else {
        const why = "the workspace is being replaced by a restore from a backup";
        await stopRunsOf(env, name, why, { byRestore: true });
        for (const k of await listSecrets(env, name)) await deleteSecret(env, name, k.name);
        await forgetInbound(env, name);
        await plugins(env, name).clearForRestore();
        c.t = (c.t ?? 0) + 1;
      }
    } else if (c.i === 2) {
      // Issue #404: a pending install or upgrade of a plugin removed here is
      // withdrawn, so approving it later cannot act on a plugin that is no
      // longer here in the form it was asked for; those of the destinations
      // kept stay pending. Every other ticket but KEPT_SCOPES goes.
      // A step tried again signals again the ones this run withdrew.
      const queue = approvalQueue(env);
      for (const id of await queue.withdrawPendingInstalls(c.skip ?? [], REMOVED_TICKET, w.row.started_at)) await signalTicket(env, id);
      await queue.deleteExcept(KEPT_SCOPES);
      Object.assign(c, { i: 3, after: 0 });
    } else if (c.i === 3) {
      // The files' contents: the restore puts back the backup's.
      const page = (await db.prepare("SELECT rowid AS r, object_key FROM file_versions WHERE rowid > ? ORDER BY rowid LIMIT ?").bind(c.after, PAGE_ROWS).all<{ r: number; object_key: string }>()).results;
      if (page.length && env.FILES) await env.FILES.delete(page.map((f) => f.object_key));
      if (page.length < PAGE_ROWS) Object.assign(c, { i: 4, t: 0, after: 0 });
      else c.after = page[page.length - 1].r;
    } else if (c.i === 4) {
      const table = EMPTIED[c.t ?? 0];
      if (table === undefined) Object.assign(c, { i: 5 });
      else {
        const keep = c.skip ?? [];
        const named = table === "plugins" || table === "catalog_bundles";
        const where = named ? `WHERE name NOT IN (${keep.map(() => "?").join(", ") || "''"})` : "";
        const [, gone] = await db.batch([leaseGuard(db, w), db.prepare(`DELETE FROM ${quote(table)} WHERE rowid IN (SELECT rowid FROM ${quote(table)} ${where} LIMIT ${PAGE_ROWS})`).bind(...(named ? keep : []))]);
        if (!gone.meta.changes) c.t = (c.t ?? 0) + 1;
      }
    } else {
      await db.batch([leaseGuard(db, w), ...dropOtherAccounts(db, w.row.started_by ?? "")]);
      const e = await emptiness(env);
      if (!e.empty) throw new Error(`this workspace could not be emptied for the restore (${e.found.join("; ")}); the safety backup ${c.safety} holds it as it was`);
      Object.assign(c, { stage: "prepare", i: 0, t: 0, after: 0, plugins: undefined, skip: e.keep });
    }
    await save(w);
  }
}

// The tallies of the restored tables, read back: D1 tables, and with a
// manifest, each restored plugin's tables and its file versions. Without
// one, what is here before the load (the destination plugins' rows in D1).
// Issue #427: a page or a group of files at a time, from the run's cursor
// (`rb`), until the step's deadline or READ_BACK_CALLS calls: null when it
// is not done (the cursor holds where it got to, saved with the step).
const READ_BACK_CALLS = 200;
// Test-only: a smaller budget, so a small workspace's read takes many steps.
let readBackCalls = READ_BACK_CALLS;
export function readBackCallsForTest(n: number | null): void {
  readBackCalls = n ?? READ_BACK_CALLS;
}
const READ_BACK_FILES = 50;
type ReadJob = { d1: string } | { plugin: string; table: string } | { files: string[] };
function readJobs(m: BackupManifest | null, skip: Set<string>): ReadJob[] {
  const jobs: ReadJob[] = BACKED_UP_TABLES.map((d1) => ({ d1 }));
  if (!m) return jobs;
  for (const name of m.plugins.filter((p) => !skip.has(p)))
    for (const k of Object.keys(m.sections).filter((k) => k.startsWith(`plugin:${name}:`))) jobs.push({ plugin: name, table: k.slice(`plugin:${name}:`.length) });
  const files = Object.keys(m.sections).filter((k) => k.startsWith("file:"));
  for (let i = 0; i < files.length; i += READ_BACK_FILES) jobs.push({ files: files.slice(i, i + READ_BACK_FILES) });
  return jobs;
}
async function readBackStep(w: Work, m: BackupManifest | null, skip: Set<string>): Promise<Tallies | null> {
  const env = w.env;
  const jobs = readJobs(m, skip);
  const rb = (w.cursor.rb ??= { i: 0, after: 0, out: {} });
  const out = rb.out;
  let calls = 0;
  while (rb.i < jobs.length) {
    if (Date.now() >= w.deadline || calls >= readBackCalls) return null;
    const job = jobs[rb.i];
    let next: number | null = null;
    if ("d1" in job) {
      const page = await d1Page(env, job.d1, rb.after);
      calls++;
      if (page.rows.length) out[`d1:${job.d1}`] = addTally(out[`d1:${job.d1}`], page.rows.map((r) => rowHash(r.map(cellOf))));
      next = page.next;
    } else if ("plugin" in job) {
      const page = await plugins(env, job.plugin).backupDump(job.table, rb.after, PAGE_ROWS, PAGE_BYTES);
      calls++;
      const k = `plugin:${job.plugin}:${job.table}`;
      if (page.rows.length) out[k] = addTally(out[k], page.rows.map((r) => rowHash(r.map(cellOf))));
      next = page.next;
    } else {
      const db = await database(env);
      const pairs = job.files.map((k) => k.split(":"));
      const found = (await db.prepare(`SELECT file_id, version, object_key FROM file_versions WHERE ${pairs.map(() => "(file_id = ? AND version = ?)").join(" OR ")}`).bind(...pairs.flatMap(([, id, v]) => [id, Number(v)])).all<{ file_id: string; version: number; object_key: string }>()).results;
      calls++;
      const keys = new Map(found.map((f) => [`file:${f.file_id}:${f.version}`, f.object_key]));
      for (const k of job.files) {
        const key = keys.get(k);
        const head = key && env.FILES ? await env.FILES.head(key) : null;
        calls++;
        // Files are compared by their size (their bytes were checked when read).
        if (head) out[k] = { ...(m!.sections[k] as Tally), bytes: head.size };
      }
    }
    if (next === null) {
      rb.i++;
      rb.after = 0;
    } else rb.after = next;
  }
  delete w.cursor.rb;
  return out;
}

// Loads one part. Everything outside D1 is safe to repeat (a part replayed
// after an interruption): tickets are added by id with INSERT OR IGNORE, a
// plugin's records count as done when the same ones are there, its rows
// carry a marker per record, and file slices are written again. The D1
// statements are returned, for the batch that also saves the cursor.
// The file versions of a backup whose bytes are not in it: all of them
// when files were left out, else those missing when it was made.
function noBytes(m: BackupManifest): (fileId: unknown, version: unknown) => boolean {
  if (m.files === false) return () => true;
  const missing = new Set((m as { missing?: string[] }).missing ?? []);
  return (fileId, version) => missing.has(`file:${fileId}:${version}`);
}

// Issue #427: a restore over this workspace. A send approval active in the
// backup and ended here after it was made is loaded withdrawn (its sends
// and automations stay stopped); a page live in the backup and taken down
// here after it is not put back. Both are counted for the report.
function keepStopped(w: Work, table: string, cols: string[], rows: Cell[][], before: Before): Cell[][] {
  const st = (w.cursor.stopped ??= emptyStopped(before));
  if (table === "item_approvals") {
    const [id, state, reason, endedAt] = ["id", "state", "reason", "ended_at"].map((c) => cols.indexOf(c));
    const ended = new Set(before.ended);
    const at = new Date().toISOString();
    return rows.map((r) => {
      if (r[state] !== "active" || !ended.has(r[id] as string)) return r;
      st.approvals++;
      if (st.approvalIds.length < STOPPED_LISTED) st.approvalIds.push(String(r[id]));
      return r.map((c, i) => (i === state ? "withdrawn" : i === reason ? STOPPED_REASON : i === endedAt ? at : c)) as Cell[];
    });
  }
  if (table === "published_pages") {
    const path = cols.indexOf("path");
    const down = new Set(before.down);
    return rows.filter((r) => {
      if (!down.has(r[path] as string)) return true;
      st.pages++;
      if (st.paths.length < STOPPED_LISTED) st.paths.push(String(r[path]));
      return false;
    });
  }
  return rows;
}

// The statements that write one table's rows of a backup in this version's
// shape, what a restore makes of them first (settled, the restoring Owner's
// login, missing files marked, plugins left as they are, rows here before
// the load keeping their place), and their tally for the check.
async function d1Rows(w: Work, db: D1Database, table: string, cols: string[], cells: Cell[][], skip: Set<string>, absent: (fileId: unknown, version: unknown) => boolean): Promise<D1PreparedStatement[]> {
  if (!BACKED_UP_TABLES.includes(table)) throw new Error(`the backup holds a table this version does not restore: ${table}`);
  const statements: D1PreparedStatement[] = [];
  let rows = cells.map((r) => settle(table, cols, r) as Cell[]);
  // Issue #425: no password or invite comes in from a backup; only the
  // restoring Owner's own (keepLogin) is put on their account.
  if (table === "users") rows = rows.map((r) => stripUser(cols, r));
  if (table === "users") statements.push(...(await keepLogin(w, db, cols, rows)));
  // A version without its bytes is marked missing, never left pointing at
  // an object that is not there.
  if (table === "file_versions") {
    const [fi, vi, mi] = ["file_id", "version", "missing_since"].map((c) => cols.indexOf(c));
    const at = new Date().toISOString();
    if (mi >= 0) rows = rows.map((r) => (absent(r[fi], r[vi]) && r[mi] === null ? r.map((c, i) => (i === mi ? at : c)) : r) as Cell[]);
  }
  // A plugin left as it is here keeps its own records (and catalog record).
  if (table === "plugins" || table === "catalog_bundles") rows = rows.filter((r) => !skip.has(r[cols.indexOf("name")] as string));
  // Issue #425: the list of installed plugins is written from the bundle
  // each supervisor took (validated), never as the backup has it; a row
  // with no installed bundle is left out. Rows are copied after every
  // plugin record was loaded (staging), so the supervisors are there.
  if (table === "plugins") rows = await registryRows(w.env, cols, rows);
  // Issue #427: over this workspace, what was stopped here after the backup
  // stays stopped.
  if (w.cursor.before) rows = keepStopped(w, table, cols, rows, w.cursor.before);
  // Issue #400: a row here before the load keeps its place.
  if (w.cursor.present?.includes(table)) rows = await withoutPresent(w, db, table, cols, rows);
  const section = `d1:${table}`;
  w.tallies[section] = addTally(w.tallies[section], (table === "users" ? rows.map((r) => stripUser(cols, r)) : rows).map(rowHash));
  // As many rows a statement as 100 bound values allow.
  const per = Math.max(1, Math.floor(100 / cols.length));
  const list = cols.map(quote).join(", ");
  for (let i = 0; i < rows.length; i += per) {
    const chunk = rows.slice(i, i + per);
    statements.push(db.prepare(`INSERT INTO ${quote(table)} (${list}) VALUES ${chunk.map(() => `(${cols.map(() => "?").join(", ")})`).join(", ")}`).bind(...chunk.flat().map((c) => valueOf(c))));
  }
  return statements;
}

async function registryRows(env: KernelEnv, cols: string[], rows: Cell[][]): Promise<Cell[][]> {
  const out: Cell[][] = [];
  for (const r of rows) {
    const name = r[cols.indexOf("name")];
    if (!pluginNameOk(name)) continue;
    const inst = await plugins(env, name).installed();
    if (!inst) continue;
    const f = registryFields(inst.bundle) as Record<string, Cell>;
    out.push(r.map((c, i) => (cols[i] in f ? f[cols[i]] : c)) as Cell[]);
  }
  return out;
}

// `staged` (issue #403): the part's D1 rows went into the scratch database
// (stagePart), so they are left out here.
async function loadPart(w: Work, plain: Uint8Array, skip: Set<string>, part: number, absent: (fileId: unknown, version: unknown) => boolean, approvalsVersion: number, staged: boolean): Promise<D1PreparedStatement[]> {
  const env = w.env;
  const db = await database(env);
  const statements: D1PreparedStatement[] = [];
  const expect = (section: string, rows: Cell[][]) => (w.tallies[section] = addTally(w.tallies[section], rows.map(rowHash)));
  let record = 0;
  for (const { header, body } of readRecords(plain)) {
    record++;
    if (header.t === "rows" && header.s.startsWith("d1:")) {
      if (!staged) statements.push(...(await d1Rows(w, db, header.s.slice(3), header.cols, jsonBody<Cell[][]>(body), skip, absent)));
    } else if (header.t === "rows" && header.s === "approvals") {
      // Issue #394: the tickets in the backup's own shape, brought to this
      // version's by the queue's migrations, then settled and counted in
      // that shape (the shape the check reads back).
      const t = await approvalQueue(env).migrateRows(header.cols, jsonBody<Cell[][]>(body).map((r) => r.map(valueOf)), approvalsVersion);
      // Issue #400: a ticket here before the load keeps its place.
      const here = new Set(w.cursor.tickets ?? []);
      const id = t.cols.indexOf("id");
      const all = t.rows.map((r) => settle("approvals", t.cols, r.map(cellOf)) as Cell[]);
      const rows = all.filter((r) => !here.has(r[id] as string));
      keptHere(w, "approvals", all.length - rows.length);
      expect("approvals", rows);
      await approvalQueue(env).restoreRows(t.cols, rows.map((r) => r.map(valueOf)));
    } else if (header.t === "plugin") {
      if (!pluginNameOk(header.name)) throw new FinalError("the backup holds a plugin with a name no plugin can have");
      if (skip.has(header.name)) continue;
      const { state, schema } = jsonBody<{ state: SupervisorState; schema: { type: string; sql: string }[] }>(body);
      // Issue #425: the same checks as an install, before it can run.
      const problem = await restoredPluginProblem(header.name, state);
      if (problem) throw new FinalError(`plugin ${header.name} could not be restored: ${problem}`);
      const r = await plugins(env, header.name).restoreState(state, schema.map((s) => s.sql));
      if (!r.ok) throw new Error(`plugin ${header.name} could not be restored: ${r.error}`);
    } else if (header.t === "rows" && header.s.startsWith("plugin:")) {
      const [, name, ...rest] = header.s.split(":");
      if (!pluginNameOk(name)) throw new FinalError("the backup holds a plugin with a name no plugin can have");
      if (skip.has(name)) continue;
      const rows = jsonBody<Cell[][]>(body);
      expect(header.s, rows);
      await plugins(env, name).restoreRows(rest.join(":"), header.cols, rows.map((r) => r.map(valueOf)), `${w.row.backup_id}:${part}:${record}`);
    } else if (header.t === "file") {
      await restoreSlice(w, header, body);
    }
  }
  return statements;
}

// A file comes in slices of FILE_SLICE bytes (the last one shorter): one
// slice is put at once; more go through an R2 multipart upload, whose parts
// are all FILE_SLICE bytes but the last, as R2 needs.
async function restoreSlice(w: Work, h: { s: string; key: string; offset: number; total: number }, body: Uint8Array): Promise<void> {
  const files = w.env.FILES;
  if (!files) throw new Error("this deploy has no FILES bucket to restore files into");
  w.tallies[h.s] = { ...addTally(w.tallies[h.s], [sliceHash(h.offset, body)], body.length) };
  if (h.offset === 0 && body.length >= h.total) {
    await files.put(h.key, body);
    return;
  }
  const c = w.cursor;
  if (h.offset === 0) {
    const up = await files.createMultipartUpload(h.key);
    c.upload = { key: h.key, uploadId: up.uploadId, parts: [] };
  }
  if (!c.upload || c.upload.key !== h.key) throw new Error(`a slice of ${h.key} came without its start`);
  const up = files.resumeMultipartUpload(h.key, c.upload.uploadId);
  const partNumber = Math.floor(h.offset / FILE_SLICE) + 1;
  const last = h.offset + body.length >= h.total;
  try {
    const part = await up.uploadPart(partNumber, body);
    c.upload.parts = [...c.upload.parts.filter((p) => p.partNumber !== partNumber), { partNumber, etag: part.etag }];
    if (last) await up.complete(c.upload.parts);
  } catch (err) {
    // The part loaded again after an interruption that came after the
    // upload was completed: the whole file is there already.
    const head = last ? await files.head(h.key) : null;
    if (!head || head.size !== h.total) throw err;
  }
  if (last) c.upload = null;
}

// What to set up again after a restore: nothing secret is in a backup.
async function recreateList(env: KernelEnv): Promise<string[]> {
  const out = ["A backup holds no passwords: invite again each person listed under People to invite (Settings, Users, new invite). Each person who uses an AI client makes a new MCP token."];
  for (const p of await installedPlugins(env)) {
    const creds = (p.manifest.http?.credentials ?? []).map((c) => c.name);
    if (creds.length) out.push(`Connect the keys of ${p.displayName}: ${creds.join(", ")}.`);
    if (p.manifest.http?.website) out.push(`Give ${p.displayName} its website again, on its page.`);
    if (p.manifest.inbound) out.push(`Make new keys for calls from outside to ${p.displayName}.`);
  }
  out.push("Set the signing secrets of provider events again (Settings, Email), if any were set.");
  out.push("Create a new backup key here; backups made before still need the old key.");
  return out;
}

// ---------------------------------------------------------------------------
// The schedule, on every cron
// ---------------------------------------------------------------------------

export async function backupCron(env: KernelEnv, now = Date.now()): Promise<void> {
  const s = await settingsRow(env);
  if (s.enabled === 1 && s.public_key) {
    const due = lastDue(scheduleOf(s), now);
    if (due > (s.last_due ?? 0)) {
      const db = await database(env);
      // Claimed first, so two crons do not both start it.
      const claimed = await db.prepare("UPDATE backup_settings SET last_due = ? WHERE id = 1 AND (last_due IS NULL OR last_due < ?)").bind(due, due).run();
      if (claimed.meta.changes) {
        // Late by more than half an hour: the cron did not run at its time.
        if (now - due > 30 * 60_000) await db.prepare("UPDATE backup_settings SET missed_at = ? WHERE id = 1").bind(new Date(due).toISOString()).run();
        try {
          await startBackup(env, { trigger: "scheduled", userId: null });
        } catch (err) {
          await db.prepare("UPDATE backup_settings SET missed_at = ? WHERE id = 1").bind(new Date(due).toISOString()).run();
          await tellOwners(env, "A scheduled backup did not start", `${errorMessage(err)} See Settings, Backups.`);
        }
      }
    }
  }
  await stepBackups(env);
}

// ---------------------------------------------------------------------------
// The Settings screen
// ---------------------------------------------------------------------------

export async function backupOverview(env: KernelEnv): Promise<Record<string, unknown>> {
  const s = await settingsRow(env);
  const db = await database(env);
  const row = await destRow(env);
  const lastGood = await db.prepare("SELECT id, finished_at, parts, bytes FROM backups WHERE state = 'kept' AND verified = 1 ORDER BY finished_at DESC LIMIT 1").first<{ id: string; finished_at: string; parts: number; bytes: number }>();
  const runs = (await db.prepare("SELECT * FROM backup_runs ORDER BY started_at DESC LIMIT 20").all<RunRow>()).results.map(viewOf);
  const kept = (await db.prepare("SELECT id, created_at, finished_at, trigger, parts, bytes, destination, verified FROM backups WHERE state = 'kept' ORDER BY created_at DESC, id DESC LIMIT 200").all()).results;
  const changes = (await db.prepare("SELECT at, by, what FROM backup_changes ORDER BY at DESC LIMIT 20").all()).results;
  return {
    // Issue #425: `canSign`: backups can be signed with the key now (false:
    // a key made before signing, or VAULT_KEY changed since; replace it).
    key: { set: s.public_key !== null, createdAt: s.key_created_at, canSign: s.public_key !== null && (await signerFor(env, s.public_key)) !== null },
    schedule: { enabled: s.enabled === 1, ...scheduleOf(s) },
    includeFiles: s.include_files === 1,
    retention: retentionOf(s),
    // The approved place ('active'), or one whose approval ended ('ended');
    // `next` is the place asked for since, and where its ticket stands.
    destination: row ? { kind: row.kind, plugin: row.plugin, target: row.target, hosts: JSON.parse(row.hosts), state: row.state === "active" ? "active" : "ended", approvalId: row.approval_id, approvedAt: row.approved_at } : null,
    next: await nextPlace(env),
    available: { r2: env.BACKUP_BUCKET !== undefined, plugins: await destinationPlugins(env) },
    lastGood: lastGood ? { id: lastGood.id, finishedAt: lastGood.finished_at, parts: lastGood.parts, bytes: lastGood.bytes } : null,
    missedAt: s.missed_at,
    selfCheck: s.selfcheck_at ? { at: s.selfcheck_at, backupId: s.selfcheck_backup, ok: s.selfcheck_ok === 1, message: s.selfcheck_message } : null,
    runs,
    backups: kept,
    changes,
    // Issue #425: the vault keys taken over from backups, by their checks.
    vaultKeys: await ringList(env),
  };
}

// Issue #425: an Owner removes a vault key taken over from a backup, by its
// check. What was keyed or signed under it stops working, so the first ask
// only answers with that warning (409 backup.confirm); `confirm: true` removes it.
export const REMOVE_KEY_WARNING =
  "Removing this key cannot be undone. Do-not-contact entries and suppressions that a restore brought under it stop matching, so people who asked not to be contacted, or whose address bounced, may get email again; and unsubscribe links and tracked links in emails sent before that restore stop working. Remove it only when you know nothing made under it is needed.";
export async function removeVaultKey(env: KernelEnv, input: unknown, userId: string): Promise<{ removed: string }> {
  const i = (input ?? {}) as Record<string, unknown>;
  const check = typeof i.check === "string" ? i.check : "";
  const ring = await ringList(env);
  if (check === ring.own) throw new BackupInputError("This is this deploy's own VAULT_KEY, which cannot be removed.", 400, "backup.own_key");
  if (!ring.taken.some((t) => t.check === check)) throw new BackupInputError("There is no vault key taken over with that check.", 404, "backup.unknown_key");
  if (i.confirm !== true) throw new BackupInputError(REMOVE_KEY_WARNING, 409, "backup.confirm");
  if (!(await removeFromRing(env, check))) throw new BackupInputError("There is no vault key taken over with that check.", 404, "backup.unknown_key");
  await logChange(env, userId, `Removed the vault key ${check.slice(0, 8)} taken over from a backup: what was keyed or signed under it no longer works`);
  return { removed: check };
}

// The backups at the destination, from its own list (a fresh deploy has no
// list of its own): each id with a manifest.
export async function backupsAtDestination(env: KernelEnv): Promise<{ id: string }[]> {
  const dest = await activeDestination(env).catch((err) => {
    throw new BackupInputError(errorMessage(err), 409, "backup.no_destination");
  });
  const names = await dest.list("");
  return names.filter((n) => n.endsWith("/manifest.json")).map((n) => n.split("/")[0]).filter((id) => BACKUP_ID.test(id)).sort().reverse().map((id) => ({ id }));
}

export async function runView(env: KernelEnv, id: string): Promise<RunView | null> {
  const db = await database(env);
  const r = await db.prepare("SELECT * FROM backup_runs WHERE id = ?").bind(id).first<RunRow>();
  return r ? viewOf(r) : null;
}
