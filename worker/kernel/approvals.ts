// The approval queue. Issue #3 built the minimal queue; issue #4 adds expiry
// and the Workflow wait (workflows.ts TicketWorkflow), "changes requested",
// approvers, notifications to approvers, the plugin's approvalDecided
// handler, and the shell's view of a ticket with its digest. docs/loader.md
// and docs/kernel.md describe it.
//
// Storage: one SQLite Durable Object for the workspace ("workspace"). A
// Durable Object runs one request at a time against its own database, so
// "pending to decided" is a single conditional UPDATE and an approval cannot
// be decided twice. Expiry goes through the same kind of guarded UPDATE, so
// a decision and an expiry cannot both win.
import { DurableObject } from "cloudflare:workers";
import type { ApprovalState as ContractApprovalState, ApprovalStatus, ApprovalTicket } from "../../contract/v0/types.ts";
import { effectiveScopes, type Bundle, type Manifest } from "../../contract/v0/validate.ts";
import { payloadDigest } from "../../src/shell/digest.ts";
import { errorMessage, plugins, testMode, type KernelEnv, type Remote } from "./env.ts";
import { pluginLog, pluginText } from "./events.ts";
import { deleteSecret } from "./vault.ts";
import { gatewayFetch, gatewayTimeoutMs, SEND_ANSWER_MAX_BYTES, WEBSITE, type GatewayRequest, type PreparedRequest } from "./gateway.ts";
import { getUser, listUsers, type User } from "./identity.ts";
import { bundleNamed, kindOfScope, lineOf, preloadUsers, shellLookups, shellPeople, withInstalled, type ApprovalLine, type ShellLookups } from "./approval-view.ts";
export { shellLookups } from "./approval-view.ts";
import { notifyUsers } from "./team.ts";
import { livePage, performPublish, PUBLISH_SCOPE, type PublishTicket } from "./pages.ts";
import { database } from "./schema.ts";
import { matchers, namesContact, prefilterTerms, scrubStored, scrubText, type Needles } from "./scrub.ts";
import { endListApprovals, endUndeclaredApprovals, listApprovalsEndedBy, INTERNAL_SCOPE, isItemScope, performItemApproval, SEND_SCOPE, sendApprovalsAfter, SHARE_SCOPE, standingOf, type InternalTicket, type ItemTicket, type ShareTicket } from "./sends.ts";
import { performSenderAdd, SENDER_SCOPE, senderPayload, senderProblem, type FrozenSender, type SenderRequest } from "./senders.ts";
import { getThing } from "./store.ts";
import { destinationPayload, performDestination, reviewDestination } from "./backups.ts";
import { DAY_MS } from "./time.ts";
import { migrateDurable, rebuildTable, tableColumns } from "./durable-schema.ts";
import { keptDataView, performUninstall, uninstallPayload, UNINSTALL_SCOPE, withdrawLeftovers, type KeptChoice } from "./uninstall.ts";
import { updateLosses, worksWith } from "./uses.ts";

// Who or what created a ticket: a gated scope ("gate.send", "gate.publish",
// "http.write"), "approvals.request", or a kernel action ("kernel.install",
// "kernel.upgrade", "kernel.uninstall").
export type ApprovalScope = string;

export type Decision = "approved" | "rejected" | "changes_requested";

// The contract's states plus "withdrawn" (issue #166): the kernel closed a
// pending ticket because its plugin was uninstalled. Kernel-internal: a
// plugin is shown it as "expired" (toStatus); nobody decided it either way.
export type ApprovalState = ContractApprovalState | "withdrawn";

export type Approval = {
  approvalId: string;
  plugin: string;
  scope: ApprovalScope;
  title: string;
  // The exact request: what will be performed on approval, and what the
  // approver is shown.
  request: unknown;
  state: ApprovalState;
  createdAt: string;
  expiresAt: string;
  // A workspace user who may decide besides the Owner (approvals.request
  // only). Absent: Owners only.
  approver?: { userId: string };
  // The workspace user who asked for this sign-off (request_approval over
  // MCP, issue #27). Written by the kernel from the caller's own login, never
  // from request input. Absent on plugin and kernel tickets.
  requestedBy?: { userId: string };
  // The workspace user who ran the plugin action that queued this gated
  // request (gate.send, gate.publish, http.write; issue #52). Written by the kernel from the
  // call's actor. It lets them read the ticket and its outcome; whether they
  // may decide it depends on their role only (issue #213). Absent for
  // workflows, events and crons.
  runBy?: { userId: string };
  decidedAt?: string;
  decidedBy?: { userId: string };
  comment?: { kind: "untrusted_text"; text: string; source: "approver_comment" };
  // Set after an approved ticket was performed.
  result?: { kind: "untrusted_data"; value: unknown; source: "http" | "plugin" };
  // Kernel text: why the kernel withdrew this ticket (issue #166).
  withdrawnReason?: string;
};

type Row = {
  id: string;
  plugin: string;
  scope: string;
  title: string;
  request: string;
  state: ApprovalState;
  created_at: string;
  expires_at: string | null;
  approver: string | null;
  requested_by: string | null;
  run_by: string | null;
  decided_at: string | null;
  decided_by: string | null;
  comment: string | null;
  result: string | null;
  withdrawn_reason: string | null;
};

// Contract ApprovalRequest: "Omitted: 30 days".
export const DEFAULT_EXPIRY_MS = 30 * DAY_MS;

// Tickets created before issue #27 kept the requester inside the request.
function requesterOf(r: Row): string | null {
  if (r.requested_by) return r.requested_by;
  if (r.plugin !== CORE_REQUESTER) return null;
  const id = (JSON.parse(r.request) as { requestedBy?: { userId?: unknown } } | null)?.requestedBy?.userId;
  return typeof id === "string" ? id : null;
}

const fromRow = (r: Row): Approval => ({
  approvalId: r.id,
  plugin: r.plugin,
  scope: r.scope,
  title: r.title,
  request: JSON.parse(r.request),
  state: r.state,
  createdAt: r.created_at,
  expiresAt: r.expires_at ?? new Date(Date.parse(r.created_at) + DEFAULT_EXPIRY_MS).toISOString(),
  ...(r.approver ? { approver: { userId: r.approver } } : {}),
  ...(requesterOf(r) ? { requestedBy: { userId: requesterOf(r)! } } : {}),
  ...(r.run_by ? { runBy: { userId: r.run_by } } : {}),
  ...(r.decided_at ? { decidedAt: r.decided_at } : {}),
  ...(r.decided_by ? { decidedBy: { userId: r.decided_by } } : {}),
  ...(r.comment !== null ? { comment: { kind: "untrusted_text" as const, text: r.comment, source: "approver_comment" as const } } : {}),
  ...(r.result !== null ? { result: JSON.parse(r.result) } : {}),
  ...(r.withdrawn_reason ? { withdrawnReason: r.withdrawn_reason } : {}),
});

// What a plugin sees through APPROVALS.get / list and approvalDecided
// (contract ApprovalStatus).
export function toStatus(a: Approval): ApprovalStatus {
  return {
    approvalId: a.approvalId,
    // "withdrawn" is not a contract state: as with an expired ticket, nobody
    // decided it and nothing was performed.
    state: a.state === "withdrawn" ? "expired" : a.state,
    scope: a.scope,
    createdAt: a.createdAt,
    ...(a.decidedAt ? { decidedAt: a.decidedAt } : {}),
    ...(a.decidedBy ? { decidedBy: a.decidedBy } : {}),
    ...(a.comment ? { comment: a.comment } : {}),
    ...(a.result ? { result: a.result as ApprovalStatus["result"] } : {}),
  };
}

// Which tickets a query of the queue keeps (list, summaries, counts).
export type Who = { userId: string; role: User["role"]; view: "decide" | "requested" | "read" };
export type ListQuery = { plugin?: string; scope?: string; state?: ApprovalState; limit?: number; pluginCreated?: boolean; who?: Who; before?: { createdAt: string; id: string }; newestFirst?: boolean };

// mayDecide, requestedBy and ranBy as SQL (issue #331): the same tickets,
// so a count never differs from its list and a page is never cut short.
function whoSql(who: Who): [string, string[]] {
  const decide: [string, string[]] =
    who.role === "owner"
      ? ["1 = 1", []]
      : who.role === "marketer"
        ? [`(scope IN (${MARKETER_SCOPES.map(() => "?").join(", ")}) OR (scope = 'approvals.request' AND approver = ?))`, [...MARKETER_SCOPES, who.userId]]
        : ["(scope = 'approvals.request' AND approver = ?)", [who.userId]];
  const requested: [string, string[]] = ["(requested_by = ? OR run_by = ?)", [who.userId, who.userId]];
  if (who.view === "decide") return decide;
  if (who.view === "requested") return requested;
  return [`(${decide[0]} OR ${requested[0]})`, [...decide[1], ...requested[1]]];
}

function whereOf(filter: ListQuery): [string, string[]] {
  const where: string[] = [];
  const args: string[] = [];
  if (filter.plugin !== undefined) (where.push("plugin = ?"), args.push(filter.plugin));
  if (filter.pluginCreated) where.push("scope NOT LIKE 'kernel.%'");
  if (filter.scope !== undefined) (where.push("scope = ?"), args.push(filter.scope));
  if (filter.state !== undefined) (where.push("state = ?"), args.push(filter.state));
  if (filter.who !== undefined) {
    const [w, a] = whoSql(filter.who);
    where.push(w);
    args.push(...a);
  }
  if (filter.before !== undefined) {
    where.push(filter.newestFirst ? "(created_at < ? OR (created_at = ? AND id < ?))" : "(created_at > ? OR (created_at = ? AND id > ?))");
    args.push(filter.before.createdAt, filter.before.createdAt, filter.before.id);
  }
  return [where.length ? `WHERE ${where.join(" AND ")}` : "", args];
}

function listSql(select: string, filter: ListQuery): [string, string[]] {
  const [where, args] = whereOf(filter);
  const limit = Math.min(Math.max(Number(filter.limit ?? 100) || 100, 1), 500);
  const order = filter.newestFirst ? "created_at DESC, id DESC" : "created_at, id";
  return [`${select} FROM approvals ${where} ORDER BY ${order} LIMIT ${limit}`, args];
}

// One ticket as the approval list shows it (issue #331): no request, only
// the line its heading is written from.
export type ApprovalSummaryRow = Pick<Approval, "approvalId" | "plugin" | "scope" | "title" | "state" | "createdAt" | "expiresAt" | "approver" | "requestedBy" | "runBy" | "decidedAt" | "decidedBy" | "comment" | "withdrawnReason"> & {
  failure?: ShellApproval["failure"];
  // An install's or upgrade's bundle: the name and version it gives the plugin.
  named: { displayName: string | null; version: string } | null;
  line: ApprovalLine;
};

export type TicketParams = { approvalId: string; expiresAt: string };

// Issue #394: the queue's table, versioned (durable-schema.ts). Migration 1
// brings any older shape (the columns added one by one since issue #3, and
// #164's deferred_until and deferred_lease, unused since #239) to this one,
// by name; a later change is a new migration at the end. `table` is
// "approvals", or a restore's staging table, which runs the same list.
const APPROVALS_COLUMNS = `
  id TEXT PRIMARY KEY, plugin TEXT NOT NULL, scope TEXT NOT NULL, title TEXT NOT NULL, request TEXT NOT NULL,
  state TEXT NOT NULL, created_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT, comment TEXT, result TEXT,
  expires_at TEXT, approver TEXT, requested_by TEXT, run_by TEXT, withdrawn_reason TEXT`;
const APPROVALS_MIGRATIONS: readonly ((sql: SqlStorage, table: string) => void)[] = [
  (sql, table) => rebuildTable(sql, table, APPROVALS_COLUMNS, (t) => [`CREATE INDEX IF NOT EXISTS "${t}_plugin" ON "${t}" (plugin, created_at)`]),
];
// The version a backup records for its tickets (backups.ts).
export const APPROVALS_SCHEMA_VERSION = APPROVALS_MIGRATIONS.length;
const RESTORE_STAGING = "_os_restore_approvals";

export class ApprovalQueue extends DurableObject<KernelEnv> {
  constructor(ctx: DurableObjectState, env: KernelEnv) {
    super(ctx, env);
    migrateDurable(ctx.storage, APPROVALS_MIGRATIONS.map((m) => (sql: SqlStorage) => m(sql, "approvals")));
    this.backfillRequesters();
  }

  // Tickets created before issue #27 kept the requester inside the request.
  // Copied into the column, so the requester can read them. Runs on
  // every start; it touches only rows still missing the column.
  backfillRequesters(): void {
    this.ctx.storage.sql.exec(
      "UPDATE approvals SET requested_by = json_extract(request, '$.requestedBy.userId') WHERE requested_by IS NULL AND plugin = 'core' AND json_type(request, '$.requestedBy.userId') = 'text'",
    );
  }

  // Issue #351 (backups.ts): the tickets for a backup, a page at a time by
  // rowid, every column; and a restore's rows, added to what is here.
  backupPage(after: number, limit: number): { cols: string[]; rows: unknown[][]; next: number | null } {
    const cursor = this.ctx.storage.sql.exec("SELECT rowid AS _os_rowid, * FROM approvals WHERE rowid > ? ORDER BY rowid LIMIT ?", after, limit);
    const cols = cursor.columnNames.slice(1);
    const raw = [...cursor.raw()];
    return { cols, rows: raw.map((r) => r.slice(1)), next: raw.length < limit ? null : (raw[raw.length - 1][0] as number) };
  }
  // Issue #394: a backup's tickets in the backup's own shape (`version`, 0
  // for a backup that recorded none), brought to this version's shape by the
  // same migrations the queue runs, in a staging table dropped after. Throws
  // what a restore would refuse; the dry run calls it too, so it never
  // passes where the restore fails.
  migrateRows(cols: string[], rows: unknown[][], version: number): { cols: string[]; rows: unknown[][] } {
    if (version > APPROVALS_MIGRATIONS.length) throw new Error(`the approvals in the backup are from a newer version of opensignoff (their tables at version ${version}, this one has ${APPROVALS_MIGRATIONS.length})`);
    const sql = this.ctx.storage.sql;
    let out: { cols: string[]; rows: unknown[][] } = { cols: [], rows: [] };
    this.ctx.storage.transactionSync(() => {
      sql.exec(`DROP TABLE IF EXISTS "${RESTORE_STAGING}"`);
      sql.exec(`CREATE TABLE "${RESTORE_STAGING}" (${cols.map((c) => `"${c.replaceAll('"', '""')}"`).join(", ")})`);
      const insert = `INSERT INTO "${RESTORE_STAGING}" VALUES (${cols.map(() => "?").join(", ")})`;
      for (const r of rows) sql.exec(insert, ...(r as SqlStorageValue[]));
      for (let v = version; v < APPROVALS_MIGRATIONS.length; v++) APPROVALS_MIGRATIONS[v](sql, RESTORE_STAGING);
      const cursor = sql.exec(`SELECT * FROM "${RESTORE_STAGING}" ORDER BY rowid`);
      out = { cols: cursor.columnNames, rows: [...cursor.raw()] };
      this.#checkColumns(out.cols);
      sql.exec(`DROP TABLE "${RESTORE_STAGING}"`);
    });
    return out;
  }
  #checkColumns(cols: string[]): void {
    const known = new Set(tableColumns(this.ctx.storage.sql, "approvals"));
    const bad = cols.find((c) => !known.has(c));
    if (bad) throw new Error(`the approvals in the backup have a column this version does not know: ${bad}`);
  }
  // The version the queue's table is at, for a backup's manifest (0: never
  // versioned, as a queue before #394 that has not started again since).
  schemaVersion(): number {
    const sql = this.ctx.storage.sql;
    if (!sql.exec("SELECT 1 FROM sqlite_master WHERE name = '_os_schema'").toArray().length) return 0;
    return sql.exec<{ version: number }>("SELECT version FROM _os_schema WHERE id = 1").toArray()[0]?.version ?? 0;
  }
  // Rows already in this version's shape (migrateRows).
  restoreRows(cols: string[], rows: unknown[][]): number {
    this.#checkColumns(cols);
    const stmt = `INSERT OR IGNORE INTO approvals (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`;
    let n = 0;
    this.ctx.storage.transactionSync(() => {
      for (const r of rows) n += this.ctx.storage.sql.exec(stmt, ...(r as SqlStorageValue[])).rowsWritten > 0 ? 1 : 0;
    });
    return n;
  }
  // Tickets other than the given scopes (a restore's "empty workspace").
  countExcept(scopes: string[]): number {
    return this.ctx.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM approvals WHERE scope NOT IN (${scopes.map(() => "?").join(", ") || "''"})`, ...scopes).one().n;
  }
  // Issue #404: a restore over the workspace withdraws the pending installs
  // and upgrades of every plugin but `keep` (the backup destinations it
  // keeps as they are), as the plugins they name are removed. Returns the ids
  // withdrawn so with this reason since `since` (the restore's start), so a
  // step tried again signals the ones an earlier try withdrew too.
  withdrawPendingInstalls(keep: string[], reason: string, since: string): string[] {
    const list = keep.length ? keep : [""];
    const which = `scope IN ('kernel.install', 'kernel.upgrade') AND plugin NOT IN (${list.map(() => "?").join(", ")})`;
    const sql = this.ctx.storage.sql;
    sql.exec(`UPDATE approvals SET state = 'withdrawn', decided_at = ?, withdrawn_reason = ? WHERE state = 'pending' AND ${which}`, new Date().toISOString(), reason, ...list);
    return sql
      .exec<{ id: string }>(`SELECT id FROM approvals WHERE state = 'withdrawn' AND withdrawn_reason = ? AND decided_at >= ? AND ${which}`, reason, since, ...list)
      .toArray()
      .map((r) => r.id);
  }
  // Issue #400: a restore over the workspace deletes every ticket but these
  // scopes (the ones countExcept lets stay), so it is empty as above.
  deleteExcept(scopes: string[]): number {
    return this.ctx.storage.sql.exec(`DELETE FROM approvals WHERE scope NOT IN (${scopes.map(() => "?").join(", ") || "''"})`, ...scopes).rowsWritten;
  }

  // Test routes only (issue #31): resets this object, so the next call runs
  // the constructor again, as after an eviction or a deploy.
  restartForTest(): void {
    this.ctx.abort("restart for test");
  }
  // Test routes only (issue #394): the queue as a version before #394 left
  // it, with no schema version and #164's two columns, filled in.
  oldShapeForTest(): void {
    const sql = this.ctx.storage.sql;
    sql.exec("DROP TABLE _os_schema");
    sql.exec("ALTER TABLE approvals ADD COLUMN deferred_until TEXT");
    sql.exec("ALTER TABLE approvals ADD COLUMN deferred_lease TEXT");
    sql.exec("UPDATE approvals SET deferred_until = created_at, deferred_lease = 'old-lease'");
  }
  schemaForTest(): { cols: string[]; version: number } {
    return { cols: tableColumns(this.ctx.storage.sql, "approvals"), version: this.schemaVersion() };
  }

  // Stores the ticket and starts its Workflow (expiry, notifications, telling
  // the plugin). If the Workflow cannot start, the ticket is removed again:
  // a ticket that can never expire or be announced is not created.
  // `maxPending`: refuse (PENDING_LIMIT_ERROR) when this plugin already has
  // that many pending tickets of this scope, or of `pendingScopes` together
  // when given (the send cap, issue #164). Checked and inserted with no
  // await in between, so two calls cannot both take the last place.
  async create(input: { plugin: string; scope: ApprovalScope; title: string; request: unknown; approver?: string | null; requestedBy?: string | null; runBy?: string | null; expiresInMs?: number; maxPending?: number; pendingScopes?: readonly string[] }): Promise<ApprovalTicket> {
    if (input.maxPending !== undefined) {
      const scopes = input.pendingScopes?.length ? [...input.pendingScopes] : [input.scope];
      const { n } = this.ctx.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM approvals WHERE plugin = ? AND scope IN (${scopes.map(() => "?").join(", ")}) AND state = 'pending'`, input.plugin, ...scopes).one();
      if (n >= input.maxPending) throw new Error(`${PENDING_LIMIT_ERROR}: ${n}`);
    }
    const id = crypto.randomUUID();
    const now = Date.now();
    const expiresAt = new Date(now + (input.expiresInMs ?? DEFAULT_EXPIRY_MS)).toISOString();
    this.ctx.storage.sql.exec(
      "INSERT INTO approvals (id, plugin, scope, title, request, state, created_at, expires_at, approver, requested_by, run_by) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)",
      id,
      input.plugin,
      input.scope,
      input.title,
      JSON.stringify(input.request),
      new Date(now).toISOString(),
      expiresAt,
      input.approver ?? null,
      input.requestedBy ?? null,
      input.runBy ?? null,
    );
    try {
      await this.env.TICKETS.create({ id, params: { approvalId: id, expiresAt } });
    } catch (err) {
      this.ctx.storage.sql.exec("DELETE FROM approvals WHERE id = ?", id);
      throw new Error(`the approval could not be queued: ${errorMessage(err)}`);
    }
    return { status: "pending_approval", approvalId: id };
  }

  get(id: string): Approval | null {
    const row = this.ctx.storage.sql.exec<Row>("SELECT * FROM approvals WHERE id = ?", id).toArray()[0];
    return row ? fromRow(row) : null;
  }

  // `pluginCreated` leaves out the kernel's own install and upgrade tickets.
  // `who` keeps the tickets one user may decide ("decide": mayDecide), asked
  // for or ran ("requested": requestedBy or ranBy) or either ("read":
  // mayRead), in SQL, so a count and a page agree with the list (issue #331).
  // `before` pages newest first: the tickets after that one.
  list(filter: ListQuery = {}): Approval[] {
    const [sql, args] = listSql("SELECT *", filter);
    return this.ctx.storage.sql.exec<Row>(sql, ...args).toArray().map(fromRow);
  }

  // Issue #331: the same tickets as list(), each as its summary: the facts
  // its heading is written from (approval-view.ts lineOf), who asked and
  // when, never the request itself. Built here, so no bundle, document or
  // frozen flow crosses to the Worker.
  summaries(filter: ListQuery = {}): ApprovalSummaryRow[] {
    const [sql, args] = listSql("SELECT *", filter);
    return this.ctx.storage.sql
      .exec<Row>(sql, ...args)
      .toArray()
      .map((r) => {
        const a = fromRow(r);
        const failure = failureOf(a);
        return {
          approvalId: a.approvalId,
          plugin: a.plugin,
          scope: a.scope,
          state: a.state,
          title: a.title,
          createdAt: a.createdAt,
          expiresAt: a.expiresAt,
          ...(a.approver ? { approver: a.approver } : {}),
          ...(a.requestedBy ? { requestedBy: a.requestedBy } : {}),
          ...(a.runBy ? { runBy: a.runBy } : {}),
          ...(a.decidedAt ? { decidedAt: a.decidedAt } : {}),
          ...(a.decidedBy ? { decidedBy: a.decidedBy } : {}),
          ...(a.comment ? { comment: a.comment } : {}),
          ...(failure ? { failure } : {}),
          ...(a.withdrawnReason ? { withdrawnReason: a.withdrawnReason } : {}),
          named: a.scope === "kernel.install" || a.scope === "kernel.upgrade" ? bundleNamed(a.request) : null,
          line: lineOf(a.scope, a.request),
        };
      });
  }

  // Issue #331: how many tickets, by state and scope, of those list() would
  // return for this filter (no limit). Builds nothing.
  counts(filter: Omit<ListQuery, "limit" | "before" | "newestFirst"> = {}): { state: ApprovalState; scope: string; n: number }[] {
    const [where, args] = whereOf(filter);
    return this.ctx.storage.sql.exec<{ state: ApprovalState; scope: string; n: number }>(`SELECT state, scope, COUNT(*) AS n FROM approvals ${where} GROUP BY state, scope`, ...args).toArray();
  }

  // The plugins with a pending ticket of this scope, such as an upgrade
  // waiting for sign-off (the Plugins grid's badge, issue #270).
  pendingPlugins(scope: string): string[] {
    return this.ctx.storage.sql.exec<{ plugin: string }>("SELECT DISTINCT plugin FROM approvals WHERE state = 'pending' AND scope = ?", scope).toArray().map((r) => r.plugin);
  }

  // The newest pending ticket of this scope for each plugin, by plugin name
  // (issue #444: a link about one ticket opens that ticket).
  pendingTickets(scope: string): Map<string, string> {
    const rows = this.ctx.storage.sql.exec<{ plugin: string; id: string }>("SELECT plugin, id FROM approvals WHERE state = 'pending' AND scope = ? ORDER BY created_at ASC, rowid ASC", scope).toArray();
    return new Map(rows.map((r) => [r.plugin, r.id]));
  }

  // Moves a pending ticket to a decision. `changed` is false when the ticket
  // was no longer pending (decided or expired): the caller must then perform
  // nothing. A ticket past its expiry cannot be decided even if its Workflow
  // has not expired it yet. Who may decide is the API route's check (role
  // only, issue #213); this is only the state guard.
  decide(id: string, decision: Decision, by: { userId: string }, comment?: string): { changed: boolean; approval: Approval | null } {
    const now = new Date().toISOString();
    const { rowsWritten } = this.ctx.storage.sql.exec(
      "UPDATE approvals SET state = ?, decided_at = ?, decided_by = ?, comment = ? WHERE id = ? AND state = 'pending' AND (expires_at IS NULL OR expires_at > ?)",
      decision,
      now,
      by.userId,
      comment ?? null,
      id,
      now,
    );
    return { changed: rowsWritten > 0, approval: this.get(id) };
  }

  // No reply: called by the ticket's Workflow when its wait times out. Only
  // a pending ticket whose time is up (a few seconds of clock slack) expires.
  expire(id: string): { changed: boolean; approval: Approval | null } {
    const now = Date.now();
    const { rowsWritten } = this.ctx.storage.sql.exec(
      "UPDATE approvals SET state = 'expired', decided_at = ? WHERE id = ? AND state = 'pending' AND expires_at <= ?",
      new Date(now).toISOString(),
      id,
      new Date(now + 5000).toISOString(),
    );
    return { changed: rowsWritten > 0, approval: this.get(id) };
  }

  // Issue #166: closes every pending ticket of an uninstalled plugin, its own
  // sends and sign-offs and the kernel's tickets for it alike. One guarded
  // UPDATE: a ticket decided first keeps its decision, and a withdrawn ticket
  // can never be decided (decide() needs 'pending'). Returns the ids.
  // `exceptScope` leaves that scope's tickets pending (a reinstall keeps
  // other install requests of the name).
  withdrawPending(plugin: string, reason: string, exceptScope: string | null = null): string[] {
    const now = new Date().toISOString();
    return this.ctx.storage.sql
      .exec<{ id: string }>("UPDATE approvals SET state = 'withdrawn', decided_at = ?, withdrawn_reason = ? WHERE plugin = ? AND state = 'pending' AND scope IS NOT ? RETURNING id", now, reason, plugin, exceptScope)
      .toArray()
      .map((r) => r.id);
  }

  // Issue #427: pending tickets asked for before `before`, oldest first, for
  // the sweep that starts their Workflow again when it is not running.
  // `turn` picks which `limit` of them, in turn, so every one is looked at
  // over enough sweeps however many wait.
  pendingBefore(before: string, limit: number, turn = 0): { id: string; expiresAt: string }[] {
    const sql = this.ctx.storage.sql;
    const n = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM approvals WHERE state = 'pending' AND created_at < ?", before).one().n;
    if (n === 0) return [];
    const from = n <= limit ? 0 : (turn * limit) % n;
    const page = (offset: number, count: number) =>
      sql
        .exec<{ id: string; expires_at: string }>("SELECT id, expires_at FROM approvals WHERE state = 'pending' AND created_at < ? ORDER BY created_at, id LIMIT ? OFFSET ?", before, count, offset)
        .toArray()
        .map((r) => ({ id: r.id, expiresAt: r.expires_at }));
    const first = page(from, limit);
    return first.length < limit && from > 0 ? [...first, ...page(0, Math.min(limit - first.length, from))] : first;
  }

  // One pending ticket the kernel closes: the item it asks to approve was
  // changed or deleted (sends.ts). True when it was still pending.
  withdrawOne(id: string, reason: string): boolean {
    return this.ctx.storage.sql.exec("UPDATE approvals SET state = 'withdrawn', decided_at = ?, withdrawn_reason = ? WHERE id = ? AND state = 'pending'", new Date().toISOString(), reason, id).rowsWritten > 0;
  }

  // Issue #163: a contact was deleted on request. Every ticket that holds its
  // data loses it, matched as whole values only (issue #427, scrub.ts), so a
  // ticket that mentions another contact whose address contains this one's
  // is left as it is.
  // - A pending ticket that names the contact is withdrawn first, so nothing
  //   is performed for a person who is gone: its request holds the contact's
  //   id, or its email or a form of its phone as a whole value (a send
  //   card's sample, a recipient field). A pending ticket that only mentions
  //   the address inside longer text stays pending with the text rewritten;
  //   its card's digest changes, so a decision made on the card shown before
  //   is refused and the approver sees the marker.
  // - A send card's sample of recipients has the contact's entry replaced:
  //   its id and email become the marker, its name null.
  // - Every ticket's title, request, comment and result has the contact's
  //   id, email and phone replaced by the marker; the JSON columns are
  //   rewritten value by value, so they stay valid JSON.
  // Returns the ids withdrawn and how many tickets were changed.
  forgetContact(needles: Needles, marker: string, reason: string): { withdrawn: string[]; scrubbed: number } {
    const sql = this.ctx.storage.sql;
    const terms = prefilterTerms(needles);
    if (terms.length === 0) return { withdrawn: [], scrubbed: 0 };
    const cols = ["title", "request", "comment", "result"];
    const match = cols.flatMap((c) => terms.map(() => `instr(lower(COALESCE(${c}, '')), ?) > 0`)).join(" OR ");
    const rows = sql
      .exec<{ id: string; state: string; title: string; request: string; comment: string | null; result: string | null }>(`SELECT id, state, title, request, comment, result FROM approvals WHERE ${match}`, ...cols.flatMap(() => terms))
      .toArray();
    const ms = matchers(needles);
    const now = new Date().toISOString();
    const withdrawn: string[] = [];
    let scrubbed = 0;
    // One ticket at a time, with no await in between, so no decision lands
    // half way.
    for (const r of rows) {
      let request: unknown;
      try {
        request = JSON.parse(r.request);
      } catch {
        request = r.request;
      }
      if (r.state === "pending" && namesContact(request, needles)) {
        if (sql.exec("UPDATE approvals SET state = 'withdrawn', decided_at = ?, withdrawn_reason = ? WHERE id = ? AND state = 'pending'", now, reason, r.id).rowsWritten > 0) withdrawn.push(r.id);
      }
      // A send card's sample of recipients.
      if (request && typeof request === "object" && Array.isArray((request as { sample?: unknown }).sample)) {
        const q = request as { sample: unknown[] };
        q.sample = q.sample.map((e) => (e && typeof e === "object" && (e as { contactId?: unknown }).contactId === needles.id ? { ...(e as object), contactId: marker, name: null, email: marker } : e));
      }
      const next = {
        title: scrubText(r.title, ms, marker),
        request: scrubStored(typeof request === "string" ? request : JSON.stringify(request), ms, marker)!,
        comment: r.comment === null ? null : scrubText(r.comment, ms, marker),
        result: scrubStored(r.result, ms, marker),
      };
      if (next.title === r.title && next.request === r.request && next.comment === r.comment && next.result === r.result) continue;
      sql.exec("UPDATE approvals SET title = ?, request = ?, comment = ?, result = ? WHERE id = ?", next.title, next.request, next.comment, next.result, r.id);
      scrubbed++;
    }
    return { withdrawn, scrubbed };
  }

  setResult(id: string, result: NonNullable<Approval["result"]>): Approval | null {
    this.ctx.storage.sql.exec("UPDATE approvals SET result = ? WHERE id = ? AND state = 'approved' AND result IS NULL", JSON.stringify(result), id);
    return this.get(id);
  }

  // Test routes only: moves a ticket's expiry into the past, as if time had
  // gone by.
  backdateForTest(id: string, what: { expired?: boolean }): Approval | null {
    if (what.expired) this.ctx.storage.sql.exec("UPDATE approvals SET expires_at = ? WHERE id = ?", new Date(Date.now() - 1000).toISOString(), id);
    return this.get(id);
  }

  // Test routes only (issue #336): drops trackTransactional from a ticket's
  // request, as a ticket an older kernel asked lacks it.
  dropTrackTransactionalForTest(id: string): Approval | null {
    this.ctx.storage.sql.exec("UPDATE approvals SET request = json_remove(request, '$.trackTransactional') WHERE id = ?", id);
    return this.get(id);
  }
}

export const isKernelScope = (scope: string) => scope.startsWith("kernel.");

export const PENDING_LIMIT_ERROR = "pending-limit";

export const approvalQueue = (env: KernelEnv) => env.APPROVAL_QUEUE.getByName("workspace") as unknown as Remote<ApprovalQueue>;

// ---------------------------------------------------------------------------
// Who may see and decide a ticket
// ---------------------------------------------------------------------------

// Two separate questions (issue #52):
// - who may DECIDE a ticket (mayDecide, decidableApprovals): the inbox's
//   Waiting and All tabs, and the decision route;
// - who may READ a ticket (mayRead, requestedApprovals): the decider, plus
//   the user who asked for it or whose plugin action queued it. Reading never
//   grants a decision.

// Owners decide every ticket. Marketers also decide sends to contacts
// (MARKETER_SCOPES, issue #165). Any other user decides only
// approvals.request tickets that name them as approver. Who asked for a
// ticket or ran its action does not matter: role only (issue #213).
export function mayDecide(user: Pick<User, "id" | "role">, a: Pick<Approval, "scope" | "approver">): boolean {
  if (user.role === "owner") return true;
  if (user.role === "marketer" && MARKETER_SCOPES.includes(a.scope)) return true;
  return a.scope === "approvals.request" && a.approver?.userId === user.id;
}

// The ticket scopes a Marketer may decide: email to contacts (gate.send, an
// approvable item) and links to approved files (gate.share). Installs, upgrades, publishing and spending stay
// Owner only. http.write stays Owner only: a call to a partner is the one
// path that can spend money, and the contract cannot tell a spend from a
// send.
export const MARKETER_SCOPES: readonly string[] = [SEND_SCOPE, SHARE_SCOPE];

// The plugin value of a sign-off a workspace user asked for directly (over
// MCP, issue #7) rather than through a plugin. "core" is a reserved name
// (contract scopes.json reservedNames), so no plugin can own these tickets.
export const CORE_REQUESTER = "core";

// Whether this user asked for this ticket themselves: request_approval over
// MCP, or a plugin action they ran that called APPROVALS.request. They may
// see it. Asking for it neither grants nor removes a decision (issue #213).
export const requestedBy = (user: Pick<User, "id">, a: Pick<Approval, "requestedBy">): boolean => a.requestedBy?.userId === user.id;

// Whether this user ran the plugin action that queued this gated send
// (issue #52). It never grants a decision.
export const ranBy = (user: Pick<User, "id">, a: Pick<Approval, "runBy">): boolean => a.runBy?.userId === user.id;

// Whether this user may read this ticket (its request, decision and outcome).
export const mayRead = (user: Pick<User, "id" | "role">, a: Pick<Approval, "scope" | "approver" | "requestedBy" | "runBy">): boolean => mayDecide(user, a) || requestedBy(user, a) || ranBy(user, a);

type ListFilter = { state?: ApprovalState; plugin?: string };
export const LIST_LIMIT = 200;
// The most one page lists: LIST_LIMIT, or lower in a test.
export function listLimit(env: { SPIKE_ROUTES?: string; TEST_APPROVALS_LIST_LIMIT?: string }): number {
  if (testMode(env) && env.TEST_APPROVALS_LIST_LIMIT) {
    const n = Number(env.TEST_APPROVALS_LIST_LIMIT);
    if (Number.isInteger(n) && n > 0) return Math.min(n, LIST_LIMIT);
  }
  return LIST_LIMIT;
}

const whoOf = (user: Pick<User, "id" | "role">, view: Who["view"]): Who => ({ userId: user.id, role: user.role, view });
const keeps = (user: Pick<User, "id" | "role">, view: Who["view"]) => (a: Pick<Approval, "scope" | "approver" | "requestedBy" | "runBy">) =>
  view === "decide" ? mayDecide(user, a) : view === "requested" ? requestedBy(user, a) || ranBy(user, a) : mayRead(user, a);

// Every ticket this user may read, newest first: MCP list_approvals.
export async function readableApprovals(env: KernelEnv, user: Pick<User, "id" | "role">, filter: ListFilter = {}): Promise<Approval[]> {
  const rows = await approvalQueue(env).list({ ...filter, newestFirst: true, limit: LIST_LIMIT, who: whoOf(user, "read") });
  return rows.filter(keeps(user, "read"));
}

// Issue #331: one page of the tickets this user may decide ("decide": the
// inbox's Waiting and All tabs, the plugin page's ApprovalCard, Home), asked
// for or ran ("requested": "Requested by you", read only) or may read
// ("read": Activity), newest first, as summaries. The SQL keeps exactly
// these (whoSql); the check here is the same rule again. At most
// LIST_LIMIT + 1: a full page and one more, to know whether another follows.
export async function approvalSummaries(env: KernelEnv, user: Pick<User, "id" | "role">, view: Who["view"], filter: ListFilter & { limit?: number; before?: ListQuery["before"] } = {}): Promise<ApprovalSummaryRow[]> {
  const rows = await approvalQueue(env).summaries({ ...filter, limit: Math.min(filter.limit ?? LIST_LIMIT, LIST_LIMIT + 1), newestFirst: true, who: whoOf(user, view) });
  return rows.filter(keeps(user, view));
}

export const APPROVAL_STATES: readonly ApprovalState[] = ["pending", "approved", "rejected", "changes_requested", "expired", "withdrawn"];

// Issue #331: how many tickets of a view there are in each state, and the
// pending ones by kind (the card's payload.kind). One query; builds nothing.
export async function approvalCounts(env: KernelEnv, user: Pick<User, "id" | "role">, view: Who["view"], filter: { plugin?: string } = {}): Promise<{ counts: Record<ApprovalState, number>; pendingByKind: Record<string, number> }> {
  const rows = await approvalQueue(env).counts({ ...filter, who: whoOf(user, view) });
  const counts = Object.fromEntries(APPROVAL_STATES.map((s) => [s, 0])) as Record<ApprovalState, number>;
  const pendingByKind: Record<string, number> = {};
  for (const r of rows) {
    counts[r.state] = (counts[r.state] ?? 0) + r.n;
    if (r.state === "pending") pendingByKind[kindOfScope(r.scope)] = (pendingByKind[kindOfScope(r.scope)] ?? 0) + r.n;
  }
  return { counts, pendingByKind };
}

// ---------------------------------------------------------------------------
// The shell's view (docs/shell.md section 4) and its digest
// ---------------------------------------------------------------------------

export type ShellApproval = {
  approvalId: string;
  state: ApprovalState;
  scope: string | null;
  plugin: { name: string; displayName: string; version: string };
  createdAt: string;
  expiresAt: string;
  decidedAt?: string;
  decidedBy?: { userId: string };
  comment?: string;
  // Who asked for an ad-hoc sign-off (issue #27), from the users table.
  // `you` is true when the viewer asked for it.
  // Kept outside the payload because `you` depends on the viewer.
  requestedBy?: { userId: string; email: string | null; name: string | null; role: string | null; you: boolean; disabled?: true };
  // Who ran the plugin action that queued this gated send (issue #52), the
  // same shape. It does not stop anyone from approving.
  runBy?: { userId: string; email: string | null; name: string | null; role: string | null; you: boolean; disabled?: true };
  payload: Record<string, unknown>;
  // Set when the ticket was approved but performing it failed (issue #50).
  // `reason` is kernel text; `detail` is the error text, capped and wrapped as
  // untrusted. The state stays "approved": the decision happened, the action did not.
  failure?: { reason: string; detail?: { kind: "untrusted_text"; text: string; source: "plugin" } };
  // Kernel text, set when the kernel withdrew the ticket (issue #166).
  withdrawnReason?: string;
  // A gate.send ticket: where the item's approval stands now (active, or
  // why it ended) and how many emails went out under it. Outside the
  // payload: it changes after the decision.
  standing?: { state: string; reason: string | null; sent: number };
  // Issue #331: the facts the card's heading is written from, the same as
  // the ticket's line in the list.
  summary: ApprovalLine;
};

// Issue #331: one ticket in the approval list. What it is (the line), who
// asked and when, its state and how it ended; never the payload, the digest
// or the standing. The card loads the full ticket when it is opened, and
// Approve is offered only on that.
export type ShellApprovalSummary = Omit<ShellApproval, "payload" | "standing"> & {
  // The ticket's title as the plugin or the requester wrote it.
  title: { kind: "untrusted_text"; text: string; source: "plugin" | "form" };
};

export async function shellSummary(env: KernelEnv, s: ApprovalSummaryRow, viewer: Pick<User, "id">, lookups: ShellLookups): Promise<ShellApprovalSummary> {
  const [{ plugin, requester, runner }, summary] = await Promise.all([shellPeople(env, s, viewer, lookups, s.named), withInstalled(env, s.plugin, s.line, lookups)]);
  return {
    approvalId: s.approvalId,
    state: s.state,
    scope: isKernelScope(s.scope) ? null : s.scope,
    plugin,
    title: { kind: "untrusted_text", text: s.title, source: s.plugin === CORE_REQUESTER ? "form" : "plugin" },
    createdAt: s.createdAt,
    expiresAt: s.expiresAt,
    ...(s.decidedAt ? { decidedAt: s.decidedAt } : {}),
    ...(s.decidedBy ? { decidedBy: s.decidedBy } : {}),
    ...(s.comment ? { comment: s.comment.text } : {}),
    ...(requester ? { requestedBy: requester } : {}),
    ...(runner ? { runBy: runner } : {}),
    ...(s.failure ? { failure: s.failure } : {}),
    ...(s.withdrawnReason ? { withdrawnReason: s.withdrawnReason } : {}),
    summary,
  };
}

// A page of summaries: the plugins once, the people in one query.
export async function shellSummaries(env: KernelEnv, rows: readonly ApprovalSummaryRow[], viewer: Pick<User, "id">): Promise<ShellApprovalSummary[]> {
  const lookups = shellLookups();
  await preloadUsers(env, rows.flatMap((r) => [r.requestedBy?.userId, r.runBy?.userId].filter((x): x is string => !!x)), lookups);
  return Promise.all(rows.map((r) => shellSummary(env, r, viewer, lookups)));
}

const FAILED_REASON = "The approved action did not complete.";

// What went wrong when an approved action ran, read from the stored result.
function failureOf(a: Approval): ShellApproval["failure"] | undefined {
  const v = a.result?.value as { ok?: unknown; error?: unknown; reason?: unknown } | undefined;
  if (!v || typeof v !== "object" || v.ok !== false) return undefined;
  const reason = typeof v.reason === "string" ? v.reason : FAILED_REASON;
  const error = typeof v.error === "string" && v.error !== reason ? v.error : undefined;
  return { reason, ...(error !== undefined ? { detail: pluginText(error) } : {}) };
}

// The payload the approver is shown, built from the stored request. For an
// upgrade, `installed` is the bundle installed now: if another version is
// installed while the ticket waits, the payload (and its digest) changes, so
// an approval of the old view is refused.
// The manifest of a stored bundle, or null when it does not parse.
function nextManifest(bundle: unknown): Manifest | null {
  try {
    return JSON.parse(String((bundle as Record<string, unknown>)["manifest.json"])) as Manifest;
  } catch {
    return null;
  }
}

// Issue #219: while an email approval waits, the sender it froze may stop
// holding (the default in Settings changed, or the identity or its users
// did). The card then says so in the kernel's words and, being part of the
// payload, its digest changes, so an approval of the old view is refused.
// Nothing is added while the sender still holds.
async function senderNote(env: KernelEnv, a: Approval, sender: FrozenSender | null | undefined, item: { id: string }): Promise<{ senderChanged?: string }> {
  if (a.state !== "pending") return {};
  const thing = await getThing(env, item.id);
  if (!thing) return {};
  const why = await senderProblem(env, sender ?? null, thing, true);
  return why ? { senderChanged: why } : {};
}

export async function shellPayload(env: KernelEnv, a: Approval): Promise<Record<string, unknown>> {
  const req = a.request as Record<string, unknown>;
  switch (a.scope) {
    // The item as it was asked for: the fields its kind lists on the card,
    // its purpose, who it goes to (or the trigger it sends on), and
    // whether the plugin's samples View shows it (a frame, outside the
    // payload). The digest covers all of it.
    case SEND_SCOPE: {
      const r = req as unknown as ItemTicket;
      return { kind: "email_item", item: r.item, purpose: r.purpose, on: r.on, fields: r.fields, samples: r.samples !== null, recipients: r.recipients, leftOut: r.leftOut, missing: r.missing, search: r.search, sample: r.sample, business: r.business, sender: r.sender ?? null, ...(await senderNote(env, a, r.sender, r.item)), files: r.files ?? [], flow: r.flow ?? null, ...(r.listsPreview ? { listsPreview: r.listsPreview } : {}), trackClicks: r.trackClicks, trackOpens: r.trackOpens, trackTransactional: r.trackTransactional === true };
    }
    // Issue #350: an item that hands out links to files: the item, the
    // fields its kind lists, and each file at the version the ask froze.
    // Issue #461: and how long each link works, as the ask froze it.
    case SHARE_SCOPE: {
      const r = req as unknown as ShareTicket;
      return { kind: "share_item", item: r.item, fields: r.fields, share: r.share, minutes: r.minutes };
    }
    // Issue #367: an item that tells the team: who is told (every address
    // and role, and who holds each role as asked), the email as written, the
    // trigger and the daily limit. The digest covers all of it.
    case INTERNAL_SCOPE: {
      const r = req as unknown as InternalTicket;
      return { kind: "internal_item", item: r.item, purpose: "internal", on: r.on, fields: r.fields, team: r.team, members: r.members, template: r.template, perDay: r.perDay, business: r.business, sender: r.sender ?? null, ...(await senderNote(env, a, r.sender, r.item)) };
    }
    // Issue #258: a sender identity to add, and how its domain was checked.
    case SENDER_SCOPE:
      return senderPayload(env, req as unknown as SenderRequest);
    // Issue #351: a backup destination to approve once.
    case "kernel.backup":
      return destinationPayload(env, a);
    case "http.write":
      return { kind: "http_send", request: req };
    case "approvals.request":
      return { kind: "request", title: req.title, items: req.items };
    case "kernel.install":
      // Issue #166: a reinstall over a kept database says what happens to
      // it. The kept record is read now, so if it is deleted or changes while
      // the ticket waits, the payload (and its digest) changes too.
      // A decided ticket shows only the stored choice.
      return {
        kind: "plugin_install",
        next: req.bundle,
        // Issue #343: from the catalog (kernel-written, install.ts).
        ...(req.catalog ? { catalog: req.catalog } : {}),
        // The review that came with it (plugin-review.ts).
        ...(req.review ? { review: req.review } : {}),
        ...(a.state === "pending" ? await keptDataView(env, a.plugin, req.keptData as KeptChoice | undefined, req.bundle as Bundle) : req.keptData ? { keptData: { choice: req.keptData } } : {}),
        // Issue #349: the plugins it works with, and whether each is
        // installed, read now (so the digest changes if that does).
        ...(a.state === "pending" ? { worksWith: await worksWith(env, nextManifest(req.bundle)) } : {}),
        // Issue #436: the lists it provides other plugins' emails.
        ...listsOf(a.plugin, nextManifest(req.bundle)),
      };
    case UNINSTALL_SCOPE:
      return uninstallPayload(env, a);
    case "kernel.upgrade": {
      const installed = await plugins(env, a.plugin).installed();
      const rb = req.rollback as { restoredVersion: string; fromVersion: string; newerMigrations: string[] } | undefined;
      // A rollback (MCP rollback_plugin) says so, with the migrations that
      // are newer than the restored code (issue #27). Kernel-written.
      return {
        kind: "plugin_upgrade",
        installed: installed?.bundle ?? {},
        next: req.bundle,
        ...(rb ? { rollback: { restoredVersion: rb.restoredVersion, fromVersion: rb.fromVersion, newerMigrations: rb.newerMigrations } } : {}),
        // Issue #343: from the catalog, and whether it replaces the
        // workspace's own version (kernel-written, install.ts).
        ...(req.catalog ? { catalog: req.catalog } : {}),
        // The review that came with it (plugin-review.ts).
        ...(req.review ? { review: req.review } : {}),
        // Issue #244: the plugin's active send approvals, read now (so the
        // digest changes if they do): how many stay active under the new
        // code, and how many it ends.
        ...(a.state === "pending" ? { sendApprovals: await sendApprovalsAfter(env, a.plugin, nextManifest(req.bundle)) } : {}),
        // Issue #349: the plugins the new version works with, and what the
        // installed plugins that use this one lose with it, read now.
        ...(a.state === "pending" ? { worksWith: await worksWith(env, nextManifest(req.bundle)), usesLosses: await updateLosses(env, installed ? nextManifest(installed.bundle) : null, nextManifest(req.bundle)) } : {}),
        // Issue #436: the lists it provides, and the flows (read now) whose
        // approval the new version would end because a list they show
        // changes or goes.
        ...listsOf(a.plugin, nextManifest(req.bundle)),
        ...(a.state === "pending" ? await listEndsOf(env, a.plugin, nextManifest(req.bundle)) : {}),
      };
    }
    // The page exactly as it will be served, and whether it replaces the page
    // live at that path now (read now, so the digest changes if that does).
    case PUBLISH_SCOPE: {
      const p = req as unknown as PublishTicket;
      const live = a.state === "pending" ? await livePage(env, p.path) : null;
      return { kind: "page_publish", path: p.path, title: p.title, document: p.document, form: p.form, replaces: live ? { approvalId: live.approvalId, plugin: live.plugin } : null, files: p.files ?? [] };
    }
    default:
      return { kind: `unknown:${a.scope}` };
  }
}

// One ticket in full: the card, opened. Its lookups (the payload's live
// facts, the people, the standing of a send) run side by side.
export async function toShell(env: KernelEnv, a: Approval, viewer?: Pick<User, "id"> & { role?: User["role"] }): Promise<{ approval: ShellApproval; digest: string }> {
  const lookups = shellLookups();
  const [payload, { plugin, requester, runner }, standing, summary] = await Promise.all([
    shellPayload(env, a),
    shellPeople(env, a, viewer, lookups),
    isItemScope(a.scope) ? standingOf(env, a.approvalId) : null,
    withInstalled(env, a.plugin, lineOf(a.scope, a.request), lookups),
  ]);
  const digest = await payloadDigest(payload);
  const failure = failureOf(a);
  const approval: ShellApproval = {
    approvalId: a.approvalId,
    state: a.state,
    scope: isKernelScope(a.scope) ? null : a.scope,
    plugin,
    createdAt: a.createdAt,
    expiresAt: a.expiresAt,
    ...(a.decidedAt ? { decidedAt: a.decidedAt } : {}),
    ...(a.decidedBy ? { decidedBy: a.decidedBy } : {}),
    ...(a.comment ? { comment: a.comment.text } : {}),
    ...(requester ? { requestedBy: requester } : {}),
    ...(runner ? { runBy: runner } : {}),
    payload,
    ...(failure ? { failure } : {}),
    ...(a.withdrawnReason ? { withdrawnReason: a.withdrawnReason } : {}),
    ...(standing ? { standing } : {}),
    summary,
  };
  return { approval, digest };
}

// ---------------------------------------------------------------------------
// Performing
// ---------------------------------------------------------------------------

// What approving each kind of ticket does. A scope with requiresApproval
// and no entry here performs nothing: the ticket is approved but nothing runs,
// and the result says so. scripts/loader.test.ts checks every gated scope.
type Performer = (env: KernelEnv, a: Approval) => Promise<unknown>;

// A ticket queued before an upgrade that removed its scope must not keep
// working: the owner took that permission away.
async function stillGranted(env: KernelEnv, a: Approval): Promise<Manifest> {
  const manifest = await plugins(env, a.plugin).manifest();
  if (!manifest) throw new Error(`plugin ${a.plugin} is not installed`);
  if (!effectiveScopes(manifest.scopes).includes(a.scope)) throw new Error(`plugin ${a.plugin} no longer holds ${a.scope}; nothing was performed`);
  return manifest;
}

// A failure whose message is the kernel's own words (not upstream text).
class PerformFailure extends Error {}

const PERFORMERS: Record<string, Performer> = {
  "kernel.install": async (env, a) => {
    const { bundle, keptData } = a.request as { bundle: Bundle; keptData?: KeptChoice };
    // Issue #166: nothing left pending by an earlier install of this name
    // may be performed under this one.
    await withdrawLeftovers(env, a.plugin);
    return plugins(env, a.plugin).install(bundle, { mode: "install", consent: true, ...(keptData ? { keptData } : {}) });
  },
  "kernel.upgrade": async (env, a) => {
    const { bundle, fromHash, rollback } = a.request as { bundle: Bundle; fromHash: string; rollback?: { codeMigrations?: string[] } };
    const result = await plugins(env, a.plugin).install(bundle, { mode: "upgrade", consent: true, fromHash, ...(rollback?.codeMigrations ? { codeMigrations: rollback.codeMigrations } : {}) });
    // A website it no longer declares is forgotten, so a later version that
    // declares one again asks an Owner again.
    if (result.ok && !(JSON.parse(bundle["manifest.json"]) as Manifest).http?.website) await deleteSecret(env, a.plugin, WEBSITE);
    // Issue #244: a kind dropped, or no longer approvable, ends its approvals.
    await endUndeclaredApprovals(env, a.plugin);
    // Issue #436: a list it provides that changed ends the flows showing it.
    await endListApprovals(env, a.plugin);
    // Issue #351: other web addresses, or no backup.destination, end its
    // approval as the backup destination.
    await reviewDestination(env, a.plugin).catch((err) => console.error(`could not review the backup destination: ${errorMessage(err)}`));
    return result;
  },
  // Makes the item's approval active (sends.ts).
  [SEND_SCOPE]: async (env, a) => performItemApproval(env, a),
  // Issue #350: makes a share item's approval active (sends.ts).
  [SHARE_SCOPE]: async (env, a) => performItemApproval(env, a),
  // Issue #367: makes an internal item's approval active (sends.ts).
  [INTERNAL_SCOPE]: async (env, a) => performItemApproval(env, a),
  // Sends exactly the stored (already normalized) request, after checking it
  // against the plugin's current manifest: scope, host and credential.
  "http.write": async (env, a) => {
    const manifest = await stillGranted(env, a);
    const { purpose: _purpose, ...stored } = a.request as PreparedRequest & { purpose: string };
    const limit = gatewayTimeoutMs(env);
    try {
      const res = await gatewayFetch(env, a.plugin, manifest.http ?? null, stored as GatewayRequest, stored, limit, { maxBytes: SEND_ANSWER_MAX_BYTES, over: "cut" });
      // A 4xx or 5xx answer is a failed send (issue #52, owner decision
      // 2026-12-04): the request reached the partner and was not accepted.
      // The reason is kernel text with the host and the status code only. The
      // partner's answer (status, headers, body as untrusted text) stays in
      // the result as quoted data, never in the reason. A 3xx is not a
      // failure: the gateway does not follow redirects (redirect: "manual"),
      // so a 3xx is returned as the partner's answer and counted as sent.
      // Issue #442: an answer over SEND_ANSWER_MAX_BYTES is kept cut
      // (bodyCut), and the status decides as for any other.
      if (res.status >= 400) {
        const host = (() => { try { return new URL(stored.url).host; } catch { return "the other service"; } })();
        const reason = `${host} answered ${res.status}. The request reached it but was not accepted; check there before asking again.`;
        return { ok: false, error: reason, reason, ...res };
      }
      return { ok: true, ...res };
    } catch (err) {
      // The gateway timeout (30 s) bounds an approved send too. The request
      // may still have reached the other side, so the text does not claim
      // that it was not sent. Kernel text only: no upstream text, no secret.
      if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
        const host = (() => { try { return new URL(stored.url).host; } catch { return "the other service"; } })();
        throw new PerformFailure(`${host} did not answer within ${limit / 1000} seconds. The request may still have reached it, so check there before asking again.`);
      }
      throw err;
    }
  },
  // Issue #166: stops the plugin, withdraws its tickets, takes its pages
  // down, ends its runs; keeps or deletes its database (uninstall.ts).
  [UNINSTALL_SCOPE]: async (env, a) => performUninstall(env, a),
  // Issue #258: the sender identity is added (senders.ts).
  [SENDER_SCOPE]: async (env, a) => performSenderAdd(env, a),
  // Issue #351: the backup destination becomes active (backups.ts).
  "kernel.backup": async (env, a) => performDestination(env, a),
  // The decision is the outcome; there is nothing to perform.
  "approvals.request": async () => ({ ok: true }),
  // The ticket's own document becomes the live page at its path.
  [PUBLISH_SCOPE]: async (env, a) => performPublish(env, a),
};

// ---------------------------------------------------------------------------
// Telling people that an approved action failed (issue #52)
// ---------------------------------------------------------------------------

// At most one failure notice per plugin every 10 minutes, the same window as
// a cut event chain (events.ts recordCut), so a plugin whose sends all fail
// (for example with no email channel connected) does not flood anyone.
// Every failure still gets its approval.failed line in the plugin log and its
// notice in the approver's inbox. The window counts from the last notice
// sent, not the last failure, so steady failures still notify every 10
// minutes.
export const FAILURE_NOTICE_QUIET_MS = 10 * 60_000;

const failureTitle = (plugin: string) => (plugin === CORE_REQUESTER ? "An approved sign-off did not go through" : `An approved action of plugin ${plugin} did not go through`);

async function failureNoticeSentRecently(env: KernelEnv, plugin: string): Promise<boolean> {
  try {
    const db = await database(env);
    const since = new Date(Date.now() - FAILURE_NOTICE_QUIET_MS).toISOString();
    return (await db.prepare("SELECT 1 FROM notifications WHERE source = 'core' AND title = ? AND created_at > ? LIMIT 1").bind(failureTitle(plugin), since).first()) !== null;
  } catch (err) {
    console.error(`could not read the failure throttle of plugin ${plugin}: ${errorMessage(err)}`);
    return false;
  }
}

// An in-app notification (core.notify) to the person who approved, every
// active Owner, the workspace user who ran the plugin action that queued the
// send (runBy) and the requester of a sign-off (requestedBy), each once and
// only while active. Kernel text only: the plugin name (validated), the
// ticket id, the scope and the kernel-written reason. Never the error detail,
// upstream text or a secret. A failure here never undoes the decision.
async function notifyFailure(env: KernelEnv, a: Approval, by: { userId: string }, reason: string): Promise<void> {
  try {
    const owners = (await listUsers(env, { roles: ["owner"] })).filter((u) => u.active).map((u) => u.id);
    const approver = await getUser(env, by.userId);
    const involved: string[] = [];
    for (const id of [a.runBy?.userId, a.requestedBy?.userId]) {
      if (!id) continue;
      const u = await getUser(env, id);
      if (u && u.active) involved.push(u.id);
    }
    const to = [...new Set([...(approver && approver.active ? [approver.id] : []), ...owners, ...involved])];
    const who = a.plugin === CORE_REQUESTER ? "a sign-off a workspace user asked for" : `plugin ${a.plugin}`;
    await notifyUsers(env, "core", to, {
      title: failureTitle(a.plugin),
      body: `Sign-off ${a.approvalId} (${a.scope}) from ${who} was approved, but it did not go through: ${reason} Nothing will retry it; it needs a new sign-off. Further failures of the same plugin in the next 10 minutes are only in the inbox and the plugin's log.`,
      link: "#/approvals/all",
    });
  } catch (err) {
    console.error(`could not notify about the failure of approval ${a.approvalId}: ${errorMessage(err)}`);
  }
}

// Tells the ticket's Workflow that it was decided, so it stops waiting and
// tells waiting plugin workflows and the plugin. A failure here never undoes
// the decision: the Workflow then finds out when its wait times out.
export async function signalTicket(env: KernelEnv, id: string): Promise<void> {
  try {
    await (await env.TICKETS.get(id)).sendEvent({ type: "decided", payload: {} });
  } catch (err) {
    console.error(`could not signal the workflow of approval ${id}: ${errorMessage(err)}`);
  }
}

export async function decideApproval(
  env: KernelEnv,
  id: string,
  decision: Decision,
  by: { userId: string },
  comment?: string,
): Promise<{ status: 200 | 404 | 409; approval: Approval | null }> {
  const queue = approvalQueue(env);
  const { changed, approval } = await queue.decide(id, decision, { userId: by.userId }, comment);
  if (!approval) return { status: 404, approval: null };
  if (!changed) return { status: 409, approval };
  if (decision !== "approved") {
    await signalTicket(env, id);
    return { status: 200, approval };
  }
  return { status: 200, approval: await performApproved(env, approval, by) };
}

// Performs an approved ticket and records what happened: the result, a
// failure's log line and notice, and the signal to its Workflow.
async function performApproved(env: KernelEnv, approval: Approval, by: { userId: string }): Promise<Approval | null> {
  const queue = approvalQueue(env);
  const id = approval.approvalId;
  let value: unknown;
  try {
    const perform = PERFORMERS[approval.scope];
    value = perform ? await perform(env, approval) : { ok: false, error: `no performer for ${approval.scope}` };
  } catch (err) {
    const msg = errorMessage(err);
    value = err instanceof PerformFailure ? { ok: false, error: msg, reason: msg } : { ok: false, error: msg.length > 300 ? `${msg.slice(0, 300)} [cut]` : msg };
  }
  // The decision stands, but the action did not happen: say so where the
  // owner and the plugin's people look (inbox card, plugin log, result).
  if (value && typeof value === "object" && (value as { ok?: unknown }).ok === false && typeof (value as { error?: unknown }).error === "string") {
    const e = (value as { error: string }).error;
    if (e.length > 300) value = { ...(value as object), error: `${e.slice(0, 300)} [cut]` };
  }
  const failed = failureOf({ ...approval, result: { kind: "untrusted_data", value, source: "plugin" } });
  if (failed) {
    const quiet = await failureNoticeSentRecently(env, approval.plugin);
    try {
      await pluginLog(env, approval.plugin, "approval.failed", `Sign-off ${id} was approved, but it did not go through: ${failed.reason}`, { approvalId: id, scope: approval.scope, ...(failed.detail ? { error: failed.detail } : {}) });
    } catch (err) {
      console.error(`could not log the failure of approval ${id}: ${errorMessage(err)}`);
    }
    if (!quiet) await notifyFailure(env, approval, by, failed.reason);
  }
  const result = { kind: "untrusted_data" as const, value, source: approval.scope === "http.write" ? ("http" as const) : ("plugin" as const) };
  const done = await queue.setResult(id, result);
  await signalTicket(env, id);
  return done;
}

// Issue #436: a plugin's declared lists, as the install and update cards
// name them.
function providedLists(plugin: string, m: Manifest | null): { list: string; title: string; fields: { name: string; type: string }[] }[] {
  return (m?.lists ?? []).map((l) => ({ list: `${plugin}.${l.name}`, title: l.title, fields: l.fields.map((f) => ({ name: f.name, type: f.type })) }));
}
const listsOf = (plugin: string, m: Manifest | null) => {
  const l = providedLists(plugin, m);
  return l.length ? { providedLists: l } : {};
};
async function listEndsOf(env: KernelEnv, plugin: string, m: Manifest | null) {
  const e = await listApprovalsEndedBy(env, plugin, m);
  return e.length ? { listEnds: e } : {};
}
