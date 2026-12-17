// Backups (issue #351, docs/kernel.md section 34): a scheduled, encrypted
// export of the whole workspace, its destinations, retention, a dry run, a
// restore into an empty workspace, and the monthly self-check.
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
import { approvalQueue, CORE_REQUESTER } from "./approvals.ts";
import {
  addTally,
  BACKUP_FORMAT,
  BACKUP_ID,
  BackupKeyError,
  cellOf,
  FILE_SLICE,
  fromB64url,
  gunzip,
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
import { derivedKey } from "./forms.ts";
import { listUsers } from "./identity.ts";
import { installedPlugins } from "./registry.ts";
import { database, KERNEL_MIGRATIONS } from "./schema.ts";
import type { SupervisorState } from "./supervisor.ts";
import { notifyUsers } from "./team.ts";
import { effectiveScopes, type Manifest } from "../../contract/v0/validate.ts";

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
  _kernel_migrations: "this deploy's own record of its schema; a restore needs the same schema",
  vault: "secrets: plugins' keys and provider secrets are connected again after a restore",
  inbound_keys: "keys for calls from outside: their secrets are in the vault, so they are made again",
  mcp_tokens: "MCP tokens: each person makes a new one",
  sessions: "sign-in sessions: everyone signs in again",
  login_attempts: "rate counters",
  form_counters: "rate counters",
  send_counters: "rate counters",
  inbound_answers: "a 24-hour cache of answers to repeated calls",
  previews: "throwaway previews",
  preview_loads: "throwaway previews",
  workflow_runs: "in-flight workflow state",
  contact_tag_counts: "kept by triggers from contact_tags",
  file_tag_counts: "kept by triggers from file_field_tags",
  backup_settings: "this deploy's own backup settings",
  backup_destination: "this deploy's own backup settings",
  backup_runs: "this deploy's own backup runs",
  backups: "this deploy's own backup list",
  backup_changes: "this deploy's own backup settings",
};

// The tables that must be empty for a restore (with at most one user, the
// Owner who restores). Plugins are checked apart: only backup destinations
// may be installed.
// Every backed-up table but these: the users (checked apart), their
// notifications (the restore deletes them), the plugins (checked apart), and
// the plugin log and events a destination plugin's install leaves (their ids
// are random, so the backup's rows cannot collide with them). A setting saved
// on the new deploy (the business, file or sending limits) makes it not
// empty: the restore would collide with the backup's row.
const MAY_HOLD_ROWS = ["users", "notifications", "plugins", "plugin_log", "events"];
const MUST_BE_EMPTY = BACKED_UP_TABLES.filter((t) => !MAY_HOLD_ROWS.includes(t));

const RESTORED = "Restored from a backup. Ask again if it is still needed.";

// ---------------------------------------------------------------------------
// Limits of one step
// ---------------------------------------------------------------------------

// One step works about this long, then saves and stops; the next cron goes
// on. Well inside a cron invocation's 30 seconds of CPU and 15 minutes.
const RUN_STEP_MS = 20_000;
// A step's lease: another invocation takes the run up only after it.
const LEASE_MS = 3 * 60_000;
// A page of a table: at most these rows, or about this many bytes.
const PAGE_ROWS = 500;
const PAGE_BYTES = 1024 * 1024;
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

// A new backup key. Shown once: the kernel keeps only its public half. A
// second key replaces the first only when asked; backups made with the old
// key still need the old key.
export async function createKey(env: KernelEnv, userId: string, replace: boolean): Promise<{ key: string; publicKey: string }> {
  const s = await settingsRow(env);
  if (s.public_key && !replace) throw new BackupInputError("There is a backup key already. Replacing it means the backups made so far still need the old key.", 409, "backup.key_exists");
  const k = await newBackupKey();
  const db = await database(env);
  const now = new Date().toISOString();
  await db.prepare("UPDATE backup_settings SET public_key = ?, key_created_at = ?, key_created_by = ?, updated_at = ?, updated_by = ? WHERE id = 1").bind(k.publicKey, now, userId, now, userId).run();
  await logChange(env, userId, s.public_key ? "Replaced the backup key" : "Created the backup key");
  return k;
}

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
  if (enabled && !s.public_key) throw new BackupInputError("Create a backup key first.");
  const db = await database(env);
  const now = new Date();
  // Turning the schedule on, or changing it, starts from now: a time already
  // past today is not run at once.
  await db
    .prepare("UPDATE backup_settings SET enabled = ?, frequency = ?, day = ?, time = ?, time_zone = ?, keep_daily = ?, keep_weekly = ?, keep_monthly = ?, keep_yearly = ?, last_due = ?, updated_at = ?, updated_by = ? WHERE id = 1")
    .bind(enabled ? 1 : 0, schedule.frequency, schedule.day, schedule.time, schedule.timeZone, r.daily, r.weekly, r.monthly, r.yearly, lastDue(schedule, now.getTime()), now.toISOString(), userId)
    .run();
  const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const when = schedule.frequency === "daily" ? "daily" : schedule.frequency === "weekly" ? `weekly on ${days[schedule.day]}` : `monthly on day ${schedule.day}`;
  await logChange(env, userId, `${enabled ? "Scheduled backups" : "Turned scheduled backups off"}: ${when} at ${schedule.time} ${schedule.timeZone}; keep ${r.daily} daily, ${r.weekly} weekly, ${r.monthly} monthly, ${r.yearly} yearly`);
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

function hostsOf(m: Manifest | undefined): string[] {
  return [...(m?.http?.allowedHosts ?? [])].sort();
}

// The plugins that can be a destination: installed, holding the scope.
async function destinationPlugins(env: KernelEnv): Promise<{ name: string; displayName: string; version: string; hosts: string[] }[]> {
  return (await installedPlugins(env)).filter((p) => effectiveScopes(p.manifest.scopes).includes("backup.destination")).map((p) => ({ name: p.name, displayName: p.displayName, version: p.version, hosts: hostsOf(p.manifest) }));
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
    if (!env.BACKUP_BUCKET) throw new BackupInputError("This deploy has no R2 bucket bound as BACKUP_BUCKET (docs/deploy.md).", 409, "backup.no_bucket");
    req = { kind: "r2", plugin: null, version: null, target, hosts: [] };
  } else if (kind === "plugin") {
    const p = (await destinationPlugins(env)).find((x) => x.name === i.plugin);
    if (!p) throw new BackupInputError("That plugin is not installed or cannot store backups (it needs backup.destination).", 404, "plugin.unknown");
    req = { kind: "plugin", plugin: p.name, version: p.version, target, hosts: p.hosts };
  } else throw new BackupInputError("A destination is the R2 bucket (r2) or a plugin (plugin).");
  const queue = approvalQueue(env);
  if ((await queue.list({ plugin: CORE_REQUESTER, state: "pending", limit: 500 })).some((a) => a.scope === BACKUP_SCOPE)) {
    throw new BackupInputError("A backup destination is already waiting for an Owner's sign-off.", 409, "backup.destination_pending");
  }
  const where = req.kind === "r2" ? `the R2 bucket BACKUP_BUCKET, under ${target}` : `plugin ${req.plugin}, at ${target}`;
  const t = await queue.create({ plugin: CORE_REQUESTER, scope: BACKUP_SCOPE, title: `Upload scheduled encrypted backups to ${where}`, request: req, requestedBy: userId });
  const db = await database(env);
  await db
    .prepare("INSERT OR REPLACE INTO backup_destination (id, kind, plugin, target, hosts, state, approval_id, requested_by, requested_at, approved_at) VALUES (1, ?, ?, ?, ?, 'pending', ?, ?, ?, NULL)")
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
  const row = await destRow(env);
  const fail = (reason: string) => ({ ok: false, error: reason, reason });
  if (!row || row.approval_id !== a.approvalId) return fail("Another backup destination was asked for after this one, so nothing changed.");
  if (r.kind === "plugin") {
    const p = (await destinationPlugins(env)).find((x) => x.name === r.plugin);
    if (!p || p.version !== r.version || JSON.stringify(p.hosts) !== JSON.stringify(r.hosts)) return fail("The plugin changed after this was asked for (its version or its web addresses), so nothing changed. Ask again.");
  }
  const db = await database(env);
  await db.prepare("UPDATE backup_destination SET state = 'active', approved_at = ? WHERE id = 1 AND approval_id = ?").bind(new Date().toISOString(), a.approvalId).run();
  await logChange(env, a.decidedBy?.userId ?? null, `Approved the backup destination ${r.kind === "r2" ? "R2 bucket" : `plugin ${r.plugin}`} at ${r.target}`);
  return { ok: true };
}

// The active destination, checked against what is installed now. An upgrade
// that changed the plugin's hosts, or an uninstall, ends the approval.
export async function activeDestination(env: KernelEnv): Promise<Destination> {
  const row = await destRow(env);
  if (!row || row.state !== "active") throw new DestinationError("No backup destination is approved yet.");
  if (row.kind === "r2") {
    const bucket = env.BACKUP_BUCKET;
    if (!bucket) throw new DestinationError("The R2 bucket BACKUP_BUCKET is not bound in this deploy any more.");
    const key = (name: string) => `${row.target}/${name}`;
    return {
      label: `R2 bucket BACKUP_BUCKET, ${row.target}`,
      identity: `r2:${row.target}`,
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
  if (!p || JSON.stringify(p.hosts) !== JSON.stringify(JSON.parse(row.hosts))) {
    const db = await database(env);
    await db.prepare("UPDATE backup_destination SET state = 'pending', approval_id = NULL WHERE id = 1").run();
    await logChange(env, null, `The backup destination plugin ${row.plugin} was ${p ? "changed (its web addresses)" : "uninstalled"}; its approval ended`);
    throw new DestinationError(`The backup destination plugin ${row.plugin} ${p ? "changed its web addresses" : "is not installed"}; an Owner must approve a destination again.`);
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
    identity: `plugin:${p.name}:${row.target}`,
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
// the suppression lookups are keyed by it, so a restore needs the same key.
export async function vaultCheck(env: KernelEnv): Promise<string> {
  const k = await derivedKey(env, "opensignoff-backup-vault-check-v1");
  return hex(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode("check"))).slice(0, 32);
}

const schemaNow = () => KERNEL_MIGRATIONS.map((m) => m.name);

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

type Kind = "backup" | "dryrun" | "restore";
type Stage = "d1" | "approvals" | "plugins" | "files" | "manifest" | "verify" | "retention" | "prepare" | "load" | "check" | "done";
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
  // A restore: plugins already here that it leaves as they are.
  skip?: string[];
};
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
  };
}

async function running(env: KernelEnv): Promise<RunRow | null> {
  const db = await database(env);
  return db.prepare("SELECT * FROM backup_runs WHERE state = 'running' ORDER BY started_at LIMIT 1").first<RunRow>();
}

export async function restoreRunning(env: KernelEnv): Promise<boolean> {
  const db = await database(env);
  return (await db.prepare("SELECT 1 FROM backup_runs WHERE state = 'running' AND kind = 'restore' LIMIT 1").first()) !== null;
}

async function insertRun(env: KernelEnv, r: { kind: Kind; backupId: string; trigger: string; cursor: Cursor; dataKey: Uint8Array | null; selfcheck: boolean; startedBy: string | null; tallies?: Tallies }): Promise<string> {
  const db = await database(env);
  const id = r.kind === "backup" ? r.backupId : `${r.kind}-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  const sealed = r.dataKey ? await sealRunKey(env, id, r.dataKey) : null;
  // Only one run at a time: the insert happens only while none is running.
  const res = await db
    .prepare(
      "INSERT INTO backup_runs (id, kind, backup_id, trigger, state, phase, cursor, tallies, parts, data_key, selfcheck, started_by, started_at, updated_at) SELECT ?, ?, ?, ?, 'running', ?, ?, ?, '[]', ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM backup_runs WHERE state = 'running')",
    )
    .bind(id, r.kind, r.backupId, r.trigger, r.cursor.stage, JSON.stringify(r.cursor), JSON.stringify(r.tallies ?? {}), sealed, r.selfcheck ? 1 : 0, r.startedBy, now, now)
    .run();
  if (!res.meta.changes) throw new BackupInputError("A backup, dry run or restore is already running. Wait for it to finish.", 409, "backup.busy");
  // Old finished runs go.
  await db.prepare(`DELETE FROM backup_runs WHERE state <> 'running' AND id NOT IN (SELECT id FROM backup_runs ORDER BY started_at DESC LIMIT ${RUNS_KEPT})`).run();
  return id;
}

// Starts a backup now ("Back up now", or the schedule).
export async function startBackup(env: KernelEnv, opts: { trigger: "scheduled" | "manual"; userId: string | null; selfCheck?: boolean }): Promise<string> {
  const s = await settingsRow(env);
  if (!s.public_key) throw new BackupInputError("Create a backup key first.", 409, "backup.no_key");
  await activeDestination(env).catch((err) => {
    throw new BackupInputError(errorMessage(err), 409, "backup.no_destination");
  });
  const backupId = newBackupId();
  const { raw } = await newDataKey(s.public_key, backupId);
  const monthAgo = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const selfcheck = opts.selfCheck === true || !s.selfcheck_at || s.selfcheck_at < monthAgo;
  return insertRun(env, { kind: "backup", backupId, trigger: opts.trigger, cursor: { stage: "d1", i: 0, after: 0 }, dataKey: raw, selfcheck, startedBy: opts.userId });
}

// A dry run: every part of a backup is read back, checked and counted.
export async function startDryRun(env: KernelEnv, input: unknown, userId: string): Promise<string> {
  const { backupId, raw } = await openBackup(env, input);
  return insertRun(env, { kind: "dryrun", backupId, trigger: "manual", cursor: { stage: "verify", i: 0, after: 0 }, dataKey: raw, selfcheck: false, startedBy: userId });
}

async function openBackup(env: KernelEnv, input: unknown): Promise<{ backupId: string; raw: Uint8Array; manifest: BackupManifest }> {
  const i = (input ?? {}) as Record<string, unknown>;
  const backupId = String(i.backupId ?? "");
  if (!BACKUP_ID.test(backupId)) throw new BackupInputError("Name a backup by its id (bk-...).");
  const dest = await activeDestination(env).catch((err) => {
    throw new BackupInputError(errorMessage(err), 409, "backup.no_destination");
  });
  const bytes = await dest.get(manifestName(backupId));
  if (!bytes) throw new BackupInputError(`There is no backup ${backupId} at ${dest.label}.`, 404, "backup.unknown");
  try {
    const h = readHeader(bytes);
    if (h.backupId !== backupId) throw new Error("the manifest names another backup");
    const key = await readBackupKey(String(i.key ?? ""));
    if (key.publicKey !== h.publicKey) throw new BackupKeyError("This is not the key this backup was made with.");
    const raw = await unwrapKey(h.key, key.privateKey, h.publicKey, backupId);
    return { backupId, raw, manifest: await openManifest(raw, h) };
  } catch (err) {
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
  const counts = await db.batch(MUST_BE_EMPTY.map((t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`)));
  MUST_BE_EMPTY.forEach((t, i) => {
    const n = (counts[i].results[0] as { n: number }).n;
    if (n > 0) found.push(`${n} ${t.replace(/_/g, " ")}`);
  });
  const users = ((await db.prepare("SELECT COUNT(*) AS n FROM users").first<{ n: number }>())?.n ?? 0) as number;
  if (users > 1) found.push(`${users} users`);
  const installed = await installedPlugins(env);
  const keep = installed.filter((p) => effectiveScopes(p.manifest.scopes).includes("backup.destination")).map((p) => p.name);
  const others = installed.filter((p) => !keep.includes(p.name));
  if (others.length) found.push(`installed plugins (${others.map((p) => p.name).join(", ")})`);
  const tickets = await approvalQueue(env).countExcept([BACKUP_SCOPE, "kernel.install", "kernel.upgrade"]);
  if (tickets > 0) found.push(`${tickets} approvals`);
  return { empty: found.length === 0, found, keep };
}

// A restore: only into an empty workspace, only after a dry run of the same
// backup passed in the last 24 hours, and only with the same schema and
// VAULT_KEY.
export async function startRestore(env: KernelEnv, input: unknown, userId: string): Promise<string> {
  const { backupId, raw, manifest } = await openBackup(env, input);
  const db = await database(env);
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const dry = await db.prepare("SELECT report FROM backup_runs WHERE kind = 'dryrun' AND backup_id = ? AND state = 'done' AND finished_at > ? ORDER BY finished_at DESC LIMIT 1").bind(backupId, since).first<{ report: string }>();
  if (!dry || (JSON.parse(dry.report) as { ok?: boolean }).ok !== true) throw new BackupInputError("Run a dry run of this backup first; a restore starts only after one passed in the last 24 hours.", 409, "backup.dry_run_first");
  if (JSON.stringify(manifest.schema) !== JSON.stringify(schemaNow())) throw new BackupInputError("This backup was made by another version of opensignoff (its database schema differs). Deploy that version to restore it.", 409, "backup.schema");
  if (manifest.vaultCheck !== (await vaultCheck(env))) throw new BackupInputError("This deploy's VAULT_KEY is not the one the backup was made with. The do-not-contact list and the suppression lookups are keyed by it, so set the same VAULT_KEY first.", 409, "backup.vault_key");
  const e = await emptiness(env);
  if (!e.empty) throw new BackupInputError(`A restore goes only into an empty workspace, never over live data. This one has: ${e.found.join("; ")}.`, 409, "backup.not_empty");
  return insertRun(env, { kind: "restore", backupId, trigger: "manual", cursor: { stage: "prepare", i: 0, after: 0, skip: e.keep }, dataKey: raw, selfcheck: false, startedBy: userId });
}

// ---------------------------------------------------------------------------
// One step of the running run
// ---------------------------------------------------------------------------

type Work = { env: KernelEnv; row: RunRow; cursor: Cursor; tallies: Tallies; parts: Parts; raw: Uint8Array; deadline: number };

// Called every minute by the cron, and at once after a start.
export async function stepBackups(env: KernelEnv): Promise<void> {
  const r = await running(env);
  if (!r) return;
  const db = await database(env);
  const now = Date.now();
  const claimed = await db.prepare("UPDATE backup_runs SET lease_until = ? WHERE id = ? AND state = 'running' AND lease_until < ?").bind(now + LEASE_MS, r.id, now).run();
  if (!claimed.meta.changes) return;
  const w: Work = { env, row: r, cursor: JSON.parse(r.cursor), tallies: JSON.parse(r.tallies), parts: JSON.parse(r.parts), raw: new Uint8Array(0), deadline: now + RUN_STEP_MS };
  try {
    if (!r.data_key) throw new Error("the run's key is gone");
    w.raw = await openRunKey(env, r.id, r.data_key);
    if (r.kind === "backup") await backupStep(w);
    else if (r.kind === "dryrun") await dryRunStep(w);
    else await restoreStep(w);
    if (w.cursor.stage !== "done") await save(w);
  } catch (err) {
    await fail(w, errorMessage(err));
  }
}

async function save(w: Work): Promise<void> {
  const db = await database(w.env);
  await db
    .prepare("UPDATE backup_runs SET phase = ?, cursor = ?, tallies = ?, parts = ?, updated_at = ?, lease_until = 0 WHERE id = ?")
    .bind(w.cursor.stage, JSON.stringify(w.cursor), JSON.stringify(w.tallies), JSON.stringify(w.parts), new Date().toISOString(), w.row.id)
    .run();
}

async function finish(w: Work, report: unknown): Promise<void> {
  w.cursor.stage = "done";
  const db = await database(w.env);
  await db
    .prepare("UPDATE backup_runs SET state = 'done', phase = 'done', cursor = ?, tallies = ?, parts = ?, report = ?, data_key = NULL, updated_at = ?, finished_at = ?, lease_until = 0 WHERE id = ?")
    .bind(JSON.stringify(w.cursor), JSON.stringify(w.tallies), JSON.stringify(w.parts), JSON.stringify(report), new Date().toISOString(), new Date().toISOString(), w.row.id)
    .run();
}

const RUN_WORDS: Record<Kind, string> = { backup: "A backup", dryrun: "A backup dry run", restore: "A restore from a backup" };

async function fail(w: Work, error: string): Promise<void> {
  const db = await database(w.env);
  await db
    .prepare("UPDATE backup_runs SET state = 'failed', data_key = NULL, error = ?, updated_at = ?, finished_at = ?, lease_until = 0 WHERE id = ?")
    .bind(error.slice(0, 1000), new Date().toISOString(), new Date().toISOString(), w.row.id)
    .run();
  if (w.row.kind === "backup" && w.row.trigger === "scheduled") await db.prepare("UPDATE backup_settings SET missed_at = ? WHERE id = 1").bind(w.row.started_at).run();
  await tellOwners(w.env, `${RUN_WORDS[w.row.kind]} did not finish`, `${RUN_WORDS[w.row.kind]} (${w.row.backup_id}) stopped: ${error.slice(0, 500)} See Settings, Backups.`);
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

async function d1Page(env: KernelEnv, table: string, after: number): Promise<{ cols: string[]; rows: unknown[][]; next: number | null }> {
  const db = await database(env);
  const raw = (await db.prepare(`SELECT rowid AS _os_rowid, * FROM ${quote(table)} WHERE rowid > ? ORDER BY rowid LIMIT ?`).bind(after, PAGE_ROWS).raw({ columnNames: true })) as unknown as unknown[][];
  const [names, ...rows] = raw as [string[], ...unknown[][]];
  const cols = (names ?? []).slice(1);
  let size = 0;
  const out: unknown[][] = [];
  let last = after;
  for (const r of rows) {
    out.push(r.slice(1));
    last = r[0] as number;
    for (const v of r) size += typeof v === "string" ? v.length * 2 : 8;
    if (size >= PAGE_BYTES) break;
  }
  return { cols, rows: out, next: out.length < PAGE_ROWS && size < PAGE_BYTES ? null : last };
}

function addRows(writer: PartWriter, tallies: Tallies, section: string, cols: string[], rows: unknown[][]): void {
  const cells = rows.map((r) => r.map(cellOf));
  tallies[section] = addTally(tallies[section], cells.map(rowHash));
  if (cells.length) writer.addJson({ t: "rows", s: section, cols }, cells);
}

// Seals one part and writes it, then saves where the next one starts.
async function flushPart(w: Work, dest: Destination, writer: PartWriter, cursor: Cursor, tallies: Tallies): Promise<void> {
  const index = w.parts.length + 1;
  const sealed = await seal(w.raw, w.row.backup_id, index, await gzip(writer.bytes()));
  await dest.put(partName(w.row.backup_id, index), sealed);
  w.parts = [...w.parts, { index, bytes: sealed.length, sha256: await sha256Hex(sealed) }];
  w.cursor = cursor;
  w.tallies = tallies;
  await save(w);
  const db = await database(w.env);
  await db.prepare("UPDATE backup_runs SET lease_until = ? WHERE id = ?").bind(Date.now() + LEASE_MS, w.row.id).run();
}

async function backupStep(w: Work): Promise<void> {
  const env = w.env;
  if (["d1", "approvals", "plugins", "files"].includes(w.cursor.stage)) {
    const dest = await activeDestination(env);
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
    await applyRetention(env).catch((err) => console.error(`backup retention failed: ${errorMessage(err)}`));
    await finishBackup(w);
  }
}

// Adds the next records to a part, moving the cursor on.
async function nextRecords(env: KernelEnv, c: Cursor, tallies: Tallies, writer: PartWriter): Promise<void> {
  if (c.stage === "d1") {
    const table = BACKED_UP_TABLES[c.i];
    if (table === undefined) return void Object.assign(c, { stage: "approvals", i: 0, after: 0 });
    const page = await d1Page(env, table, c.after);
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
    if (name === undefined) return void Object.assign(c, { stage: "files", i: 0, after: 0, file: null, offset: 0, plugins: undefined, tables: undefined });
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
  const dest = await activeDestination(env);
  const missing = Object.entries(w.tallies).filter(([, t]) => (t as Tally & { missing?: boolean }).missing).map(([k]) => k);
  const manifest: BackupManifest & { missing: string[] } = {
    format: BACKUP_FORMAT,
    backupId: w.row.backup_id,
    createdAt: w.row.started_at,
    finishedAt: new Date().toISOString(),
    trigger: w.row.trigger as BackupManifest["trigger"],
    schema: schemaNow(),
    vaultCheck: await vaultCheck(env),
    sections: w.tallies,
    plugins: Object.keys(w.tallies).filter((k) => /^plugin:[^:]+$/.test(k)).map((k) => k.slice(7)),
    parts: w.parts,
    missing,
  };
  // The key it was made for: the run's data key wrapped again for the
  // public key in the settings at the start of the run.
  const wrapped = await wrapKey(w.raw, s.public_key!, w.row.backup_id);
  await dest.put(manifestName(w.row.backup_id), await sealManifest(w.raw, { backupId: w.row.backup_id, createdAt: w.row.started_at, publicKey: s.public_key!, key: wrapped }, manifest));
  const db = await database(env);
  const bytes = w.parts.reduce((n, p) => n + p.bytes, 0);
  await db
    .prepare("INSERT OR REPLACE INTO backups (id, created_at, finished_at, trigger, parts, bytes, destination, state) VALUES (?, ?, ?, ?, ?, ?, ?, 'kept')")
    .bind(w.row.backup_id, w.row.started_at, manifest.finishedAt, w.row.trigger, w.parts.length, bytes, dest.identity)
    .run();
  await db.prepare("UPDATE backup_settings SET missed_at = CASE WHEN ? = 'scheduled' THEN NULL ELSE missed_at END WHERE id = 1").bind(w.row.trigger).run();
  w.cursor = { stage: w.row.selfcheck === 1 ? "verify" : "retention", i: 0, after: 0 };
  w.tallies = {};
  await save(w);
}

async function finishBackup(w: Work): Promise<void> {
  const parts = w.parts;
  await finish(w, { ok: true, parts: parts.length, bytes: parts.reduce((n, p) => n + p.bytes, 0) });
}

// ---------------------------------------------------------------------------
// Reading a backup back: the self-check and the dry run
// ---------------------------------------------------------------------------

async function readManifest(w: Work, dest: Destination): Promise<BackupManifest & { missing?: string[] }> {
  const bytes = await dest.get(manifestName(w.row.backup_id));
  if (!bytes) throw new Error(`the manifest of ${w.row.backup_id} is not at ${dest.label}`);
  return openManifest(w.raw, readHeader(bytes));
}

async function readPart(w: Work, dest: Destination, m: BackupManifest, index: number): Promise<Uint8Array> {
  const p = m.parts[index - 1];
  const bytes = await dest.get(partName(w.row.backup_id, index));
  if (!bytes) throw new Error(`part ${index} of ${m.parts.length} is missing at ${dest.label}`);
  if (bytes.length !== p.bytes || (await sha256Hex(bytes)) !== p.sha256) throw new Error(`part ${index} is not the part the manifest lists (changed or replaced)`);
  return gunzip(await open(w.raw, w.row.backup_id, index, bytes));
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
    fileVersions: files.length,
    fileBytes: files.reduce((s, k) => s + (m.sections[k].bytes ?? 0), 0),
    parts: m.parts.length,
  };
}

// Reads parts back and tallies them; at the end compares with the manifest.
// `selfCheck`: the step of a backup (the monthly self-check), else a dry run.
async function verifyStep(w: Work, selfCheck: boolean): Promise<void> {
  const dest = await activeDestination(w.env);
  const m = await readManifest(w, dest);
  while (Date.now() < w.deadline && w.cursor.i < m.parts.length) {
    tallyRecords(await readPart(w, dest, m, w.cursor.i + 1), w.tallies);
    w.cursor.i++;
    await save(w);
  }
  if (w.cursor.i < m.parts.length) return;
  const diff = differences(m.sections, w.tallies);
  const missing = m.missing ?? [];
  const ok = diff.length === 0;
  const db = await database(w.env);
  if (selfCheck) {
    const message = ok ? `Read back all ${m.parts.length} parts of ${m.backupId}; every count and checksum matched${missing.length ? `; ${missing.length} file versions were missing from storage when it was made` : ""}.` : `${diff.length} sections did not match: ${diff.slice(0, 5).join("; ")}`;
    await db.prepare("UPDATE backup_settings SET selfcheck_at = ?, selfcheck_backup = ?, selfcheck_ok = ?, selfcheck_message = ? WHERE id = 1").bind(new Date().toISOString(), m.backupId, ok ? 1 : 0, message).run();
    if (!ok) await tellOwners(w.env, "The backup self-check found a problem", `${message} See Settings, Backups.`);
    w.cursor = { stage: "retention", i: 0, after: 0 };
    w.tallies = {};
    await save(w);
    return;
  }
  const vault = m.vaultCheck === (await vaultCheck(w.env));
  const schema = JSON.stringify(m.schema) === JSON.stringify(schemaNow());
  const e = await emptiness(w.env);
  const checks = [
    { name: "parts", ok: true, detail: `all ${m.parts.length} parts are there, unchanged, and decrypt` },
    { name: "counts", ok, detail: ok ? "every count and checksum matches the manifest" : diff.slice(0, 20).join("; ") },
    { name: "schema", ok: schema, detail: schema ? "made by this version of opensignoff" : "made by another version: deploy that version to restore it" },
    { name: "vaultKey", ok: vault, detail: vault ? "this deploy's VAULT_KEY is the one it was made with" : "this deploy's VAULT_KEY differs: the do-not-contact list and suppression lookups would not work; set the same VAULT_KEY" },
    { name: "files", ok: missing.length === 0, detail: missing.length ? `${missing.length} file versions were missing from storage when it was made` : "every file version is in it" },
    { name: "empty", ok: e.empty, detail: e.empty ? "this workspace is empty, so it can be restored here" : `this workspace is not empty (${e.found.join("; ")}), so it cannot be restored here` },
  ];
  await finish(w, { ok: ok && checks.slice(0, 2).every((c) => c.ok), canRestore: checks.every((c) => c.ok || c.name === "files"), backupId: m.backupId, createdAt: m.createdAt, counts: summary(m), checks, plugins: m.plugins });
}

async function dryRunStep(w: Work): Promise<void> {
  await verifyStep(w, false);
}

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

export async function applyRetention(env: KernelEnv): Promise<string[]> {
  const s = await settingsRow(env);
  const dest = await activeDestination(env);
  const db = await database(env);
  const kept = (await db.prepare("SELECT id, created_at FROM backups WHERE state = 'kept' AND destination = ?").bind(dest.identity).all<{ id: string; created_at: string }>()).results;
  const gone = toDelete(kept.map((b) => ({ id: b.id, createdAt: b.created_at })), retentionOf(s), s.time_zone);
  for (const id of gone) {
    // The parts first, the manifest last: a half-deleted backup has no
    // manifest and is never offered for a restore.
    const names = await dest.list(`${id}/`);
    for (const n of names.filter((n) => n !== manifestName(id))) await dest.delete(n);
    await dest.delete(manifestName(id));
    await db.prepare("UPDATE backups SET state = 'deleted', deleted_at = ? WHERE id = ?").bind(new Date().toISOString(), id).run();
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
  const dest = await activeDestination(env);
  const m = await readManifest(w, dest);
  const skip = new Set(w.cursor.skip ?? []);
  if (w.cursor.stage === "prepare") {
    // The people of the backup replace the one who set up this deploy;
    // everyone signs in again with the restored accounts.
    await db.batch([db.prepare("DELETE FROM sessions"), db.prepare("DELETE FROM mcp_tokens"), db.prepare("DELETE FROM notifications"), db.prepare("DELETE FROM login_attempts"), db.prepare("DELETE FROM users")]);
    // What is here already (the destination plugins' rows), so the check
    // after the load can add it to what the backup holds.
    w.tallies = { ...(await readBack(env, null, skip)), "approvals:before": await approvalsTally(env) };
    w.cursor = { ...w.cursor, stage: "load", i: 0 };
    await save(w);
  }
  while (w.cursor.stage === "load" && Date.now() < w.deadline && w.cursor.i < m.parts.length) {
    const plain = await readPart(w, dest, m, w.cursor.i + 1);
    await loadPart(w, plain, skip);
    w.cursor.i++;
    await save(w);
  }
  if (w.cursor.stage === "load" && w.cursor.i >= m.parts.length) {
    w.cursor = { ...w.cursor, stage: "check", i: 0 };
    await save(w);
  }
  if (w.cursor.stage === "check" && Date.now() < w.deadline) {
    const actual = await readBack(env, m, skip);
    const expected = w.tallies;
    const diff = differences(expected, actual, (k) => !k.startsWith("approvals"));
    // The tickets that were here plus the restored ones (a sum adds up).
    const now = await approvalsTally(env);
    const before = expected["approvals:before"] ?? { rows: 0, sum: "0" };
    const restored = expected.approvals ?? { rows: 0, sum: "0" };
    const sum = ((BigInt(before.sum) + BigInt(restored.sum)) & ((1n << 64n) - 1n)).toString();
    if (now.rows !== before.rows + restored.rows || now.sum !== sum) diff.push(`approvals: expected ${before.rows + restored.rows}, found ${now.rows}${now.rows === before.rows + restored.rows ? " with different content" : ""}`);
    const ok = diff.length === 0;
    await finish(w, { ok, backupId: m.backupId, counts: summary(m), differences: diff.slice(0, 50), skipped: [...skip], recreate: await recreateList(env) });
    await tellOwners(env, ok ? "The restore finished" : "The restore finished with differences", ok ? `Backup ${m.backupId} was restored and every count and checksum matched. Settings, Backups lists what to set up again.` : `Backup ${m.backupId} was restored, but ${diff.length} sections differ. See Settings, Backups.`);
  }
}

async function approvalsTally(env: KernelEnv): Promise<Tally> {
  let t: Tally = { rows: 0, sum: "0" };
  let after = 0;
  for (;;) {
    const page = await approvalQueue(env).backupPage(after, PAGE_ROWS);
    t = addTally(t, page.rows.map((r) => rowHash(r.map(cellOf))));
    if (page.next === null) return t;
    after = page.next;
  }
}

// The tallies of the restored tables, read back: D1 tables, and with a
// manifest, each restored plugin's tables. Without one, what is here before
// the load (the destination plugins' rows in D1).
async function readBack(env: KernelEnv, m: BackupManifest | null, skip: Set<string>): Promise<Tallies> {
  const out: Tallies = {};
  for (const table of BACKED_UP_TABLES) {
    let after = 0;
    for (;;) {
      const page = await d1Page(env, table, after);
      if (page.rows.length) out[`d1:${table}`] = addTally(out[`d1:${table}`], page.rows.map((r) => rowHash(r.map(cellOf))));
      if (page.next === null) break;
      after = page.next;
    }
  }
  if (!m) return out;
  for (const name of m.plugins.filter((p) => !skip.has(p))) {
    const tables = Object.keys(m.sections).filter((k) => k.startsWith(`plugin:${name}:`)).map((k) => k.slice(`plugin:${name}:`.length));
    for (const table of tables) {
      let after = 0;
      for (;;) {
        const page = await plugins(env, name).backupDump(table, after, PAGE_ROWS, PAGE_BYTES);
        if (page.rows.length) out[`plugin:${name}:${table}`] = addTally(out[`plugin:${name}:${table}`], page.rows.map((r) => rowHash(r.map(cellOf))));
        if (page.next === null) break;
        after = page.next;
      }
    }
  }
  for (const k of Object.keys(m.sections).filter((k) => k.startsWith("file:"))) {
    const [, id, v] = k.split(":");
    const db = await database(env);
    const f = await db.prepare("SELECT object_key FROM file_versions WHERE file_id = ? AND version = ?").bind(id, Number(v)).first<{ object_key: string }>();
    const head = f && env.FILES ? await env.FILES.head(f.object_key) : null;
    // Files are compared by their size (their bytes were checked when read).
    if (head) out[k] = { ...(m.sections[k] as Tally), bytes: head.size };
  }
  return out;
}

async function loadPart(w: Work, plain: Uint8Array, skip: Set<string>): Promise<void> {
  const env = w.env;
  const db = await database(env);
  const statements: D1PreparedStatement[] = [];
  const expect = (section: string, rows: Cell[][]) => (w.tallies[section] = addTally(w.tallies[section], rows.map(rowHash)));
  for (const { header, body } of readRecords(plain)) {
    if (header.t === "rows" && header.s.startsWith("d1:")) {
      const table = header.s.slice(3);
      if (!BACKED_UP_TABLES.includes(table)) throw new Error(`the backup holds a table this version does not restore: ${table}`);
      let rows = jsonBody<Cell[][]>(body).map((r) => settle(table, header.cols, r) as Cell[]);
      if (table === "plugins") rows = rows.filter((r) => !skip.has(r[header.cols.indexOf("name")] as string));
      expect(header.s, rows);
      // As many rows a statement as 100 bound values allow.
      const per = Math.max(1, Math.floor(100 / header.cols.length));
      const cols = header.cols.map(quote).join(", ");
      for (let i = 0; i < rows.length; i += per) {
        const chunk = rows.slice(i, i + per);
        statements.push(
          db.prepare(`INSERT INTO ${quote(table)} (${cols}) VALUES ${chunk.map(() => `(${header.cols.map(() => "?").join(", ")})`).join(", ")}`).bind(...chunk.flat().map((c) => valueOf(c))),
        );
      }
    } else if (header.t === "rows" && header.s === "approvals") {
      const rows = jsonBody<Cell[][]>(body).map((r) => settle("approvals", header.cols, r) as Cell[]);
      expect("approvals", rows);
      await approvalQueue(env).restoreRows(header.cols, rows.map((r) => r.map(valueOf)));
    } else if (header.t === "plugin") {
      if (skip.has(header.name)) continue;
      const { state, schema } = jsonBody<{ state: SupervisorState; schema: { type: string; sql: string }[] }>(body);
      const r = await plugins(env, header.name).restoreState(state, schema.map((s) => s.sql));
      if (!r.ok) throw new Error(`plugin ${header.name} could not be restored: ${r.error}`);
    } else if (header.t === "rows" && header.s.startsWith("plugin:")) {
      const [, name, ...rest] = header.s.split(":");
      if (skip.has(name)) continue;
      const rows = jsonBody<Cell[][]>(body);
      expect(header.s, rows);
      await plugins(env, name).restoreRows(rest.join(":"), header.cols, rows.map((r) => r.map(valueOf)));
    } else if (header.t === "file") {
      await restoreSlice(w, header, body);
    }
  }
  // The D1 rows of one part go in one transaction.
  if (statements.length) await db.batch(statements);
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
  const part = await up.uploadPart(partNumber, body);
  c.upload.parts.push({ partNumber, etag: part.etag });
  if (h.offset + body.length >= h.total) {
    await up.complete(c.upload.parts);
    c.upload = null;
  }
}

// What to set up again after a restore: nothing secret is in a backup.
async function recreateList(env: KernelEnv): Promise<string[]> {
  const out = ["Everyone signs in again (sessions are not in a backup), and each person who uses an AI client makes a new MCP token."];
  for (const p of await installedPlugins(env)) {
    const creds = (p.manifest.http?.credentials ?? []).map((c) => c.name);
    if (creds.length) out.push(`Connect the keys of ${p.displayName}: ${creds.join(", ")}.`);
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
  const lastGood = await db.prepare("SELECT id, finished_at, parts, bytes FROM backups WHERE state = 'kept' ORDER BY finished_at DESC LIMIT 1").first<{ id: string; finished_at: string; parts: number; bytes: number }>();
  const runs = (await db.prepare("SELECT * FROM backup_runs ORDER BY started_at DESC LIMIT 20").all<RunRow>()).results.map(viewOf);
  const kept = (await db.prepare("SELECT id, created_at, finished_at, trigger, parts, bytes, destination FROM backups WHERE state = 'kept' ORDER BY created_at DESC LIMIT 200").all()).results;
  const changes = (await db.prepare("SELECT at, by, what FROM backup_changes ORDER BY at DESC LIMIT 20").all()).results;
  return {
    key: { set: s.public_key !== null, createdAt: s.key_created_at },
    schedule: { enabled: s.enabled === 1, ...scheduleOf(s) },
    retention: retentionOf(s),
    destination: row ? { kind: row.kind, plugin: row.plugin, target: row.target, hosts: JSON.parse(row.hosts), state: row.state, approvalId: row.approval_id, approvedAt: row.approved_at } : null,
    available: { r2: env.BACKUP_BUCKET !== undefined, plugins: await destinationPlugins(env) },
    lastGood: lastGood ? { id: lastGood.id, finishedAt: lastGood.finished_at, parts: lastGood.parts, bytes: lastGood.bytes } : null,
    missedAt: s.missed_at,
    selfCheck: s.selfcheck_at ? { at: s.selfcheck_at, backupId: s.selfcheck_backup, ok: s.selfcheck_ok === 1, message: s.selfcheck_message } : null,
    runs,
    backups: kept,
    changes,
  };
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
