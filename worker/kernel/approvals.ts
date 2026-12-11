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
import { errorMessage, plugins, type KernelEnv, type Remote } from "./env.ts";
import { pluginLog, pluginText } from "./events.ts";
import { gatewayFetch, gatewayTimeoutMs, type GatewayRequest, type PreparedRequest } from "./gateway.ts";
import { getUser, listUsers, type User } from "./identity.ts";
import { pageSummary, shellLookups, shellPeople, type ShellLookups } from "./approval-view.ts";
export { shellLookups } from "./approval-view.ts";
import { deliverContactMessage, notifyUsers, type StoredContactMessage } from "./notify.ts";
import { affectedPages, pagePayload, publishFromTicket, PUBLISH_SCOPE, type PreparedPage } from "./pages.ts";
import { database } from "./schema.ts";
import { deferredText, SendDeferred } from "./send-limits.ts";
import { DAY_MS } from "./time.ts";
import { automationPayload, endChangedAutomations, performAutomation } from "./automations.ts";
import { campaignPayload, performCampaign, type CampaignRequest } from "./campaigns.ts";
import { keptDataView, performUninstall, uninstallPayload, UNINSTALL_SCOPE, withdrawLeftovers, type KeptChoice } from "./uninstall.ts";

// Who or what created a ticket: a gated scope ("notify.contact",
// "http.write"), "approvals.request", or a kernel action ("kernel.install",
// "kernel.upgrade").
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
  // The workspace user who ran the plugin action that queued this gated send
  // (notify.contact, http.write; issue #52). Written by the kernel from the
  // call's actor. It lets them read the ticket and its outcome. Unlike
  // requestedBy it does not stop an Owner from approving a send their own
  // action asked for, but a Marketer cannot approve a send they ran
  // (issue #165). Absent for workflows, events and crons.
  runBy?: { userId: string };
  decidedAt?: string;
  decidedBy?: { userId: string };
  comment?: { kind: "untrusted_text"; text: string; source: "approver_comment" };
  // Set after an approved ticket was performed.
  result?: { kind: "untrusted_data"; value: unknown; source: "http" | "plugin" };
  // An approved send over the daily sending limit (issue #164): not
  // performed yet, it waits until this time and the cron sends it then.
  deferredUntil?: string;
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
  deferred_until: string | null;
  deferred_lease: string | null;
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
  ...(r.deferred_until && r.result === null ? { deferredUntil: r.deferred_until } : {}),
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

export type TicketParams = { approvalId: string; expiresAt: string };

export class ApprovalQueue extends DurableObject<KernelEnv> {
  constructor(ctx: DurableObjectState, env: KernelEnv) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY, plugin TEXT NOT NULL, scope TEXT NOT NULL, title TEXT NOT NULL, request TEXT NOT NULL,
        state TEXT NOT NULL, created_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT, comment TEXT, result TEXT
      );
      CREATE INDEX IF NOT EXISTS approvals_plugin ON approvals (plugin, created_at);
    `);
    // Columns added in issue #4 to the table issue #3 created.
    const cols = new Set(ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(approvals)").toArray().map((c) => c.name));
    if (!cols.has("expires_at")) ctx.storage.sql.exec("ALTER TABLE approvals ADD COLUMN expires_at TEXT");
    if (!cols.has("approver")) ctx.storage.sql.exec("ALTER TABLE approvals ADD COLUMN approver TEXT");
    // Issue #27: who asked for an ad-hoc sign-off.
    if (!cols.has("requested_by")) ctx.storage.sql.exec("ALTER TABLE approvals ADD COLUMN requested_by TEXT");
    // Issue #52: who ran the plugin action that queued a gated send.
    if (!cols.has("run_by")) ctx.storage.sql.exec("ALTER TABLE approvals ADD COLUMN run_by TEXT");
    // Issue #164: an approved send waiting for the next day's sending limit,
    // and the cron's claim on it while it sends.
    if (!cols.has("deferred_until")) ctx.storage.sql.exec("ALTER TABLE approvals ADD COLUMN deferred_until TEXT");
    if (!cols.has("deferred_lease")) ctx.storage.sql.exec("ALTER TABLE approvals ADD COLUMN deferred_lease TEXT");
    // Issue #166: why the kernel withdrew a ticket.
    if (!cols.has("withdrawn_reason")) ctx.storage.sql.exec("ALTER TABLE approvals ADD COLUMN withdrawn_reason TEXT");
    this.backfillRequesters();
  }

  // Tickets created before issue #27 kept the requester inside the request.
  // Copied into the column, so the guard in decide() covers them too. Runs on
  // every start; it touches only rows still missing the column.
  backfillRequesters(): void {
    this.ctx.storage.sql.exec(
      "UPDATE approvals SET requested_by = json_extract(request, '$.requestedBy.userId') WHERE requested_by IS NULL AND plugin = 'core' AND json_type(request, '$.requestedBy.userId') = 'text'",
    );
  }

  // Test routes only (issue #31): resets this object, so the next call runs
  // the constructor again, as after an eviction or a deploy.
  restartForTest(): void {
    this.ctx.abort("restart for test");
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
  // `approver` keeps only tickets that name this user as approver.
  // `requester` keeps only tickets this user asked for (requested_by) or
  // whose send their action queued (run_by).
  // `decider` keeps tickets that name this user as approver or have one of
  // these scopes (a Marketer's sends, issue #165).
  list(filter: { plugin?: string; state?: ApprovalState; limit?: number; pluginCreated?: boolean; approver?: string; requester?: string; decider?: { userId: string; scopes: string[] }; newestFirst?: boolean } = {}): Approval[] {
    const where: string[] = [];
    const args: string[] = [];
    if (filter.plugin !== undefined) (where.push("plugin = ?"), args.push(filter.plugin));
    if (filter.pluginCreated) where.push("scope NOT LIKE 'kernel.%'");
    if (filter.state !== undefined) (where.push("state = ?"), args.push(filter.state));
    if (filter.approver !== undefined) (where.push("approver = ?"), args.push(filter.approver));
    if (filter.requester !== undefined) (where.push("(requested_by = ? OR run_by = ?)"), args.push(filter.requester, filter.requester));
    if (filter.decider !== undefined) {
      where.push(`(approver = ?${filter.decider.scopes.map(() => " OR scope = ?").join("")})`);
      args.push(filter.decider.userId, ...filter.decider.scopes);
    }
    const limit = Math.min(Math.max(Number(filter.limit ?? 100) || 100, 1), 500);
    const order = filter.newestFirst ? "created_at DESC, id DESC" : "created_at, id";
    const sql = `SELECT * FROM approvals ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${order} LIMIT ${limit}`;
    return this.ctx.storage.sql.exec<Row>(sql, ...args).toArray().map(fromRow);
  }

  // Moves a pending ticket to a decision. `changed` is false when the ticket
  // was no longer pending (decided or expired): the caller must then perform
  // nothing. A ticket past its expiry cannot be decided even if its Workflow
  // has not expired it yet. The user who asked for a sign-off cannot approve
  // it (issue #27), and nobody but an Owner can approve a send their own
  // action queued (run_by, issue #165); the API route refuses both first with
  // a clear error, and this guard holds for every other caller. `by.role` is
  // the decider's role now, looked up by decideApproval.
  decide(id: string, decision: Decision, by: { userId: string; role: string | null }, comment?: string): { changed: boolean; approval: Approval | null } {
    const now = new Date().toISOString();
    const { rowsWritten } = this.ctx.storage.sql.exec(
      "UPDATE approvals SET state = ?, decided_at = ?, decided_by = ?, comment = ? WHERE id = ? AND state = 'pending' AND (expires_at IS NULL OR expires_at > ?) AND NOT (? = 'approved' AND requested_by IS NOT NULL AND requested_by = ?) AND NOT (? = 'approved' AND run_by IS NOT NULL AND run_by = ? AND ? <> 'owner')",
      decision,
      now,
      by.userId,
      comment ?? null,
      id,
      now,
      decision,
      by.userId,
      decision,
      by.userId,
      by.role ?? "",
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

  // Issue #163: a contact was deleted on request. Every ticket that holds its
  // data loses it, and every such ticket still pending is withdrawn first, so
  // nothing is ever performed from altered content.
  // - A contact message to it (request.recipient.contactId) has its recipient
  //   and its message replaced wholesale by the marker (types kept: strings
  //   stay strings, the address fields become null). The template it was
  //   written from, with the placeholder values (issue #159), is removed.
  // - Then every ticket's title, request, comment and result has each of
  //   `needles` (the contact id, its email and phone, exactly as stored)
  //   replaced by the marker. None of them, nor the marker, holds a quote or
  //   a backslash, so the stored JSON stays valid.
  // Returns the ids withdrawn and how many tickets were changed.
  // - An approved message to it still waiting for the daily sending limit
  //   (issue #164) is ended with `endedResult`, kernel text, and is never
  //   sent; its ids come back in `ended` so the caller wakes their Workflows.
  forgetContact(contactId: string, needles: string[], marker: string, reason: string, endedResult: NonNullable<Approval["result"]>): { withdrawn: string[]; ended: string[]; scrubbed: number } {
    const sql = this.ctx.storage.sql;
    const terms = needles.filter((n) => n !== "");
    const match = terms.map(() => "(instr(title, ?) > 0 OR instr(request, ?) > 0 OR instr(COALESCE(comment, ''), ?) > 0 OR instr(COALESCE(result, ''), ?) > 0)").join(" OR ");
    const args = terms.flatMap((t) => [t, t, t, t]);
    const ids = sql.exec<{ id: string }>(`SELECT id FROM approvals WHERE json_extract(request, '$.recipient.contactId') = ?${match ? ` OR ${match}` : ""}`, contactId, ...args).toArray().map((r) => r.id);
    if (ids.length === 0) return { withdrawn: [], ended: [], scrubbed: 0 };
    const now = new Date().toISOString();
    const withdrawn: string[] = [];
    const ended: string[] = [];
    // One ticket at a time: no statement binds more than a few values, and
    // the object runs these with no await in between, so no decision lands
    // half way.
    for (const id of ids) {
      if (sql.exec("UPDATE approvals SET state = 'withdrawn', decided_at = ?, withdrawn_reason = ? WHERE id = ? AND state = 'pending'", now, reason, id).rowsWritten > 0) withdrawn.push(id);
      if (
        sql.exec(
          "UPDATE approvals SET result = ?, deferred_until = NULL, deferred_lease = NULL WHERE id = ? AND state = 'approved' AND result IS NULL AND deferred_until IS NOT NULL AND json_extract(request, '$.recipient.contactId') = ?",
          JSON.stringify(endedResult),
          id,
          contactId,
        ).rowsWritten > 0
      )
        ended.push(id);
      // The contact message itself.
      sql.exec(`UPDATE approvals SET request = json_set(request, '$.message.subject', ?) WHERE id = ? AND json_extract(request, '$.recipient.contactId') = ? AND json_type(request, '$.message.subject') = 'text'`, marker, id, contactId);
      sql.exec(
        `UPDATE approvals SET request = json_remove(json_set(request, '$.recipient', json_object('contactId', ?, 'name', NULL, 'email', NULL, 'phone', NULL), '$.message.contactId', ?, '$.message.body', ?), '$.template')
          WHERE id = ? AND json_extract(request, '$.recipient.contactId') = ?`,
        marker,
        marker,
        marker,
        id,
        contactId,
      );
      for (const t of terms) {
        sql.exec(
          "UPDATE approvals SET title = replace(title, ?, ?), request = replace(request, ?, ?), comment = CASE WHEN comment IS NULL THEN NULL ELSE replace(comment, ?, ?) END, result = CASE WHEN result IS NULL THEN NULL ELSE replace(result, ?, ?) END WHERE id = ?",
          t,
          marker,
          t,
          marker,
          t,
          marker,
          t,
          marker,
          id,
        );
      }
    }
    return { withdrawn, ended, scrubbed: ids.length };
  }

  setResult(id: string, result: NonNullable<Approval["result"]>): Approval | null {
    this.ctx.storage.sql.exec("UPDATE approvals SET result = ?, deferred_until = NULL, deferred_lease = NULL WHERE id = ? AND state = 'approved' AND result IS NULL", JSON.stringify(result), id);
    return this.get(id);
  }

  // Issue #164: an approved send over the daily limit waits until `until`.
  defer(id: string, until: string): Approval | null {
    this.ctx.storage.sql.exec("UPDATE approvals SET deferred_until = ?, deferred_lease = NULL WHERE id = ? AND state = 'approved' AND result IS NULL", until, id);
    return this.get(id);
  }

  // The cron's claim on the oldest deferred send that is due and still
  // inside its life, taken right before it is sent. Selected and leased with
  // no await in between, so two cron runs never both take it. A leased
  // ticket is never claimed again: a run that stopped part-way may have sent
  // it, so endStaleDeferred ends it instead, and a message is never sent
  // twice. defer() clears the lease, which is safe: the daily limit refuses
  // (SendDeferred) before the channel is called.
  claimDeferred(): Approval | null {
    const now = new Date().toISOString();
    const row = this.ctx.storage.sql
      .exec<Row>(
        "SELECT * FROM approvals WHERE state = 'approved' AND result IS NULL AND deferred_until IS NOT NULL AND deferred_until <= ? AND deferred_lease IS NULL AND (expires_at IS NULL OR expires_at > ?) ORDER BY deferred_until, decided_at, id LIMIT 1",
        now,
        now,
      )
      .toArray()[0];
    if (!row) return null;
    this.ctx.storage.sql.exec("UPDATE approvals SET deferred_lease = ? WHERE id = ?", now, row.id);
    return fromRow(row);
  }

  // Waiting sends whose run stopped before it finished (a lease older than
  // DEFERRED_STALE_MS, with no result): each gets `result` as its outcome,
  // once, and is never sent again.
  endStaleDeferred(result: NonNullable<Approval["result"]>): Approval[] {
    const cutoff = new Date(Date.now() - DEFERRED_STALE_MS).toISOString();
    const rows = this.ctx.storage.sql
      .exec<Row>("SELECT * FROM approvals WHERE state = 'approved' AND result IS NULL AND deferred_lease IS NOT NULL AND deferred_lease <= ?", cutoff)
      .toArray();
    for (const r of rows) {
      this.ctx.storage.sql.exec("UPDATE approvals SET result = ?, deferred_until = NULL, deferred_lease = NULL WHERE id = ? AND result IS NULL", JSON.stringify(result), r.id);
    }
    return rows.map((r) => this.get(r.id)!);
  }

  // Called by the ticket's Workflow when its wait ends: a send still waiting
  // for the daily limit, not leased, and past its life gets `result` and is
  // never sent. True when it did.
  endExpiredDeferred(id: string, result: NonNullable<Approval["result"]>): boolean {
    const { rowsWritten } = this.ctx.storage.sql.exec(
      "UPDATE approvals SET result = ?, deferred_until = NULL WHERE id = ? AND state = 'approved' AND result IS NULL AND deferred_until IS NOT NULL AND deferred_lease IS NULL AND expires_at <= ?",
      JSON.stringify(result),
      id,
      new Date(Date.now() + 5000).toISOString(),
    );
    return rowsWritten > 0;
  }

  // Test routes only (issue #164): moves a ticket's expiry or lease into the
  // past, as if time had gone by.
  backdateForTest(id: string, what: { expired?: boolean; leaseMinutesAgo?: number }): Approval | null {
    if (what.expired) this.ctx.storage.sql.exec("UPDATE approvals SET expires_at = ? WHERE id = ?", new Date(Date.now() - 1000).toISOString(), id);
    if (typeof what.leaseMinutesAgo === "number") this.ctx.storage.sql.exec("UPDATE approvals SET deferred_lease = ? WHERE id = ?", new Date(Date.now() - what.leaseMinutesAgo * 60_000).toISOString(), id);
    return this.get(id);
  }
}

// A lease this old belongs to a run that stopped: a cron run sends for at
// most DEFERRED_RUN_MS, and each send is bounded by the gateway timeout.
const DEFERRED_STALE_MS = 15 * 60_000;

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
// approvals.request tickets that name them as approver. The requester of a
// sign-off may still not approve it (requestedBy below), and a Marketer may
// not approve a send they ran (ranOwnSend below); ApprovalQueue.decide and
// the decision route refuse both. They may still reject it.
export function mayDecide(user: Pick<User, "id" | "role">, a: Approval): boolean {
  if (user.role === "owner") return true;
  if (user.role === "marketer" && MARKETER_SCOPES.includes(a.scope)) return true;
  return a.scope === "approvals.request" && a.approver?.userId === user.id;
}

// The ticket scopes a Marketer may decide (owner decision 2026-12-11, Q7,
// issue #165: Owners and Marketers approve sends, campaigns and
// automations; installs, upgrades and spending stay Owner only). Today that
// is a message to a contact. http.write stays Owner only: a call to a
// partner is the one path that can spend money, and the contract cannot
// tell a spend from a send. pages.publish stays Owner only (a21). Turning
// on an automation (contract 0.4, issue #167) is a Marketer's too, and so is
// a campaign, one message to a segment (issue #160).
export const AUTOMATION_SCOPE = "kernel.automation";
export const CAMPAIGN_SCOPE = "kernel.campaign";
export const MARKETER_SCOPES: readonly string[] = ["notify.contact", AUTOMATION_SCOPE, CAMPAIGN_SCOPE];

// Whether this user ran the action that queued this send and is not an
// Owner (issue #165): they may not approve it. An Owner may, so a
// one-person business still works.
export const ranOwnSend = (user: Pick<User, "id" | "role">, a: Approval): boolean => user.role !== "owner" && ranBy(user, a);

// Whether this non-Owner recorded, themselves, the consent a marketing
// message relies on (PR #175 review): they may not approve that send, so one
// Marketer cannot both say a contact agreed and send them marketing. An Owner
// may. They may still reject it. Kept out of mayDecide, which also decides
// who may read the ticket.
// A campaign (issue #160) relies on many consents: a Marketer who recorded
// any of them may not approve it.
export const recordedOwnConsent = (user: Pick<User, "id" | "role">, a: Approval): boolean => {
  if (user.role === "owner") return false;
  if (a.scope === CAMPAIGN_SCOPE) return ((a.request as Partial<CampaignRequest> | null)?.consentRecorders ?? []).includes(user.id);
  if (a.scope !== "notify.contact") return false;
  const consent = (a.request as { consent?: { recordedBy?: { userId?: unknown } | null } | null } | null)?.consent;
  return consent?.recordedBy?.userId === user.id;
};

// The plugin value of a sign-off a workspace user asked for directly (over
// MCP, issue #7) rather than through a plugin. "core" is a reserved name
// (contract scopes.json reservedNames), so no plugin can own these tickets.
export const CORE_REQUESTER = "core";

// Whether this user asked for this ticket themselves: request_approval over
// MCP, or a plugin action they ran that called APPROVALS.request. They may
// see it. They may never approve it, even as an Owner (issue #27):
// ApprovalQueue.decide and the decision route both refuse.
export const requestedBy = (user: Pick<User, "id">, a: Approval): boolean => a.requestedBy?.userId === user.id;

// Whether this user ran the plugin action that queued this gated send
// (issue #52). It never grants a decision; for a Marketer it blocks
// approving (ranOwnSend above, issue #165).
export const ranBy = (user: Pick<User, "id">, a: Approval): boolean => a.runBy?.userId === user.id;

// Whether this user may read this ticket (its request, decision and outcome).
export const mayRead = (user: Pick<User, "id" | "role">, a: Approval): boolean => mayDecide(user, a) || requestedBy(user, a) || ranBy(user, a);

type ListFilter = { state?: ApprovalState; plugin?: string };
const LIST_LIMIT = 200;

// The tickets a user may decide, newest first: the shell inbox's Waiting and
// All tabs (GET /api/approvals) and the plugin page's ApprovalCard.
export async function decidableApprovals(env: KernelEnv, user: Pick<User, "id" | "role">, filter: ListFilter = {}): Promise<Approval[]> {
  // Not an Owner: only tickets that name this user as approver, and for a
  // Marketer the sends they may decide.
  const notOwner = user.role === "marketer" ? { decider: { userId: user.id, scopes: [...MARKETER_SCOPES] } } : { approver: user.id };
  const rows = await approvalQueue(env).list({ ...filter, newestFirst: true, limit: LIST_LIMIT, ...(user.role !== "owner" ? notOwner : {}) });
  return rows.filter((a) => mayDecide(user, a));
}

// The tickets this user asked for or whose send their action queued, newest
// first, whether or not they may decide them: the inbox's "Requested by you"
// tab (GET /api/approvals?view=requested), read only.
export async function requestedApprovals(env: KernelEnv, user: Pick<User, "id">, filter: ListFilter = {}): Promise<Approval[]> {
  const rows = await approvalQueue(env).list({ ...filter, newestFirst: true, limit: LIST_LIMIT, requester: user.id });
  return rows.filter((a) => requestedBy(user, a) || ranBy(user, a));
}

// Every ticket this user may read, newest first: MCP list_approvals.
export async function readableApprovals(env: KernelEnv, user: Pick<User, "id" | "role">, filter: ListFilter = {}): Promise<Approval[]> {
  const out = await decidableApprovals(env, user, filter);
  const seen = new Set(out.map((a) => a.approvalId));
  for (const a of await requestedApprovals(env, user, filter)) if (!seen.has(a.approvalId)) out.push(a);
  out.sort((x, y) => (x.createdAt < y.createdAt ? 1 : x.createdAt > y.createdAt ? -1 : x.approvalId < y.approvalId ? 1 : -1));
  return out.slice(0, LIST_LIMIT);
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
  // `you` is true when the viewer asked for it; they cannot approve it.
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
  // Set when the ticket was approved but the send waits for the daily
  // sending limit (issue #164): when it goes out. Outside the payload, so
  // the digest does not change.
  deferredUntil?: string;
  // Kernel text, set when the kernel withdrew the ticket (issue #166).
  withdrawnReason?: string;
};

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
export async function shellPayload(env: KernelEnv, a: Approval): Promise<Record<string, unknown>> {
  const req = a.request as Record<string, unknown>;
  switch (a.scope) {
    case "notify.contact": {
      const s = req as unknown as StoredContactMessage;
      // Issues #157, #161: the purpose (marketing, or a transactional class
      // the Owner approved at install) and the consent it relied on when the
      // ticket was created; stored, so the digest covers them. A ticket from
      // before contract 0.3 has neither and counts as marketing.
      // Issue #159: a message written from a template also carries the
      // template and every placeholder's value, as rendered when the ticket
      // was created; `message` is still exactly what is sent. Issue #167: a
      // message that named an automation its approval did not cover says
      // which one and why (kernel text).
      return { kind: "contact_message", message: s.message, recipient: s.recipient, purpose: s.purpose ?? { kind: "marketing" }, consent: s.consent ?? null, ...(s.template ? { template: s.template } : {}), ...(s.footer ? { footer: s.footer } : {}), ...(s.automation ? { automation: s.automation } : {}) };
    }
    case AUTOMATION_SCOPE:
      return automationPayload(env, a);
    case CAMPAIGN_SCOPE:
      return campaignPayload(env, a);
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
        ...(a.state === "pending" ? await keptDataView(env, a.plugin, req.keptData as KeptChoice | undefined, req.bundle as Bundle) : req.keptData ? { keptData: { choice: req.keptData } } : {}),
      };
    case UNINSTALL_SCOPE:
      return uninstallPayload(env, a);
    case "kernel.upgrade": {
      const installed = await plugins(env, a.plugin).installed();
      const rb = req.rollback as { restoredVersion: string; fromVersion: string; newerMigrations: string[] } | undefined;
      // A rollback (MCP rollback_plugin) says so, with the migrations that
      // are newer than the restored code (issue #27). Kernel-written.
      // Issue #76: the live pages whose forms stop working after this
      // upgrade (docs/public.md section 9). Kernel-built; present only when
      // there are some, so other upgrade payloads are unchanged.
      const affected = await affectedPages(env, a.plugin, installed?.bundle, req.bundle as Bundle);
      return {
        kind: "plugin_upgrade",
        installed: installed?.bundle ?? {},
        next: req.bundle,
        ...(rb ? { rollback: { restoredVersion: rb.restoredVersion, fromVersion: rb.fromVersion, newerMigrations: rb.newerMigrations } } : {}),
        ...(affected.length ? { affectedPages: affected } : {}),
      };
    }
    // Issue #76: the page exactly as it will be served, the page live at that
    // path now, the forms, links and images (docs/public.md section 6).
    case PUBLISH_SCOPE:
      return pagePayload(env, a.approvalId, a.plugin, (req as { page: PreparedPage }).page);
    default:
      return { kind: `unknown:${a.scope}` };
  }
}

// `viewer` with a role other than Owner gets the page sign-off without the
// form declarations (as on the install and upgrade cards, #84, form details
// are Owner only). The decision route computes the digest with no viewer, and
// only Owners decide page tickets, so this never changes what is approved.
// `summary` (the inbox list) gives a page sign-off as pageSummary above.
export async function toShell(env: KernelEnv, a: Approval, viewer?: Pick<User, "id"> & { role?: User["role"] }, opts: { summary?: boolean; lookups?: ShellLookups } = {}): Promise<{ approval: ShellApproval; digest: string }> {
  const lookups = opts.lookups ?? shellLookups();
  let payload = opts.summary && a.scope === PUBLISH_SCOPE ? pageSummary(a) : await shellPayload(env, a);
  const { plugin, requester, runner } = await shellPeople(env, a, viewer, lookups);
  if (a.scope === PUBLISH_SCOPE && viewer?.role !== undefined && viewer.role !== "owner" && Array.isArray(payload.forms)) {
    payload = { ...payload, forms: (payload.forms as { id: string }[]).map((f) => ({ id: f.id })) };
  }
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
    ...(failureOf(a) ? { failure: failureOf(a) } : {}),
    ...(a.deferredUntil ? { deferredUntil: a.deferredUntil } : {}),
    ...(a.withdrawnReason ? { withdrawnReason: a.withdrawnReason } : {}),
  };
  return { approval, digest: await payloadDigest(payload) };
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
    const r = await plugins(env, a.plugin).install(bundle, { mode: "upgrade", consent: true, fromHash, ...(rollback?.codeMigrations ? { codeMigrations: rollback.codeMigrations } : {}) });
    // Issue #167: an automation the update changed needs a new approval. The
    // send path compares definitions anyway; this marks them ended for the
    // Owner. A failure here never undoes the install.
    if ((r as { ok?: unknown }).ok === true) {
      try {
        await endChangedAutomations(env, a.plugin);
      } catch (err) {
        console.error(`could not end the changed automations of ${a.plugin}: ${errorMessage(err)}`);
      }
    }
    return r;
  },
  // Issue #167: turns the automation on with the stored cap and end date.
  [AUTOMATION_SCOPE]: async (env, a) => performAutomation(env, a),
  // Issue #160: starts the campaign; the cron sends to its frozen list.
  [CAMPAIGN_SCOPE]: async (env, a) => performCampaign(env, a),
  // Sends through an outbound channel to the recipient stored in the ticket.
  // No real provider is connected yet (notify.ts).
  "notify.contact": async (env, a) => {
    const manifest = await stillGranted(env, a);
    return deliverContactMessage(env, a.plugin, a.approvalId, a.request as StoredContactMessage, manifest);
  },
  // Sends exactly the stored (already normalized) request, after checking it
  // against the plugin's current manifest: scope, host and credential.
  "http.write": async (env, a) => {
    const manifest = await stillGranted(env, a);
    const { purpose: _purpose, ...stored } = a.request as PreparedRequest & { purpose: string };
    const limit = gatewayTimeoutMs(env);
    try {
      const res = await gatewayFetch(env, a.plugin, manifest.http ?? null, stored as GatewayRequest, stored, limit);
      // A 4xx or 5xx answer is a failed send (issue #52, owner decision
      // 2026-12-04): the request reached the partner and was not accepted.
      // The reason is kernel text with the host and the status code only. The
      // partner's answer (status, headers, body as untrusted text) stays in
      // the result as quoted data, never in the reason. A 3xx is not a
      // failure: the gateway does not follow redirects (redirect: "manual"),
      // so a 3xx is returned as the partner's answer and counted as sent.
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
  // The decision is the outcome; there is nothing to perform.
  "approvals.request": async () => ({ ok: true }),
  // Issue #76: the ticket's own serialized page becomes the live version at
  // its path, after the store checks run again (pages.ts publishFromTicket).
  [PUBLISH_SCOPE]: async (env, a) => {
    await stillGranted(env, a);
    const r = await publishFromTicket(env, a.plugin, a.approvalId, (a.request as { page: PreparedPage }).page, a.decidedBy ?? { userId: "unknown" });
    if (!r.ok) throw new PerformFailure(`The page was not published: ${r.problems.map((p) => p.message).join(" ")}`);
    return r;
  },
};

// ---------------------------------------------------------------------------
// Telling people that an approved action failed (issue #52)
// ---------------------------------------------------------------------------

// At most one failure notice per plugin every 10 minutes, the same window as
// a cut event chain (events.ts recordCut), so a plugin whose sends all fail
// (for example with no SMS or email channel connected) does not flood anyone.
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
  // The queue's own-send guard needs the decider's role (issue #165): looked
  // up here, never taken from the caller.
  const role = (await getUser(env, by.userId))?.role ?? null;
  const { changed, approval } = await queue.decide(id, decision, { userId: by.userId, role }, comment);
  if (!approval) return { status: 404, approval: null };
  if (!changed) return { status: 409, approval };
  if (decision !== "approved") {
    await signalTicket(env, id);
    return { status: 200, approval };
  }
  return { status: 200, approval: await performApproved(env, approval, by) };
}

// Performs an approved ticket and records what happened: the result, a
// failure's log line and notice, and the signal to its Workflow. A send over
// the daily sending limit (issue #164) is not performed: the ticket keeps no
// result, waits with `deferredUntil`, gets a log line saying when it goes,
// and its Workflow is told only once it has gone (sendDeferredApprovals), so
// the plugin's approvalDecided sees the real outcome.
async function performApproved(env: KernelEnv, approval: Approval, by: { userId: string }): Promise<Approval | null> {
  const queue = approvalQueue(env);
  const id = approval.approvalId;
  let value: unknown;
  try {
    const perform = PERFORMERS[approval.scope];
    value = perform ? await perform(env, approval) : { ok: false, error: `no performer for ${approval.scope}` };
  } catch (err) {
    if (err instanceof SendDeferred) {
      const waiting = await queue.defer(id, err.until);
      try {
        await pluginLog(env, approval.plugin, "approval.deferred", `Sign-off ${id} was approved. ${deferredText(err.until, err.limit)}`, { approvalId: id, scope: approval.scope, until: err.until });
      } catch (logErr) {
        console.error(`could not log the deferral of approval ${id}: ${errorMessage(logErr)}`);
      }
      return waiting;
    }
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

// Kernel text for a waiting send that will never go (issue #164).
export const DEFERRED_STOPPED_REASON = "The run sending this approved message stopped before it finished, so it may have been sent. It is not sent again; check before asking again.";
export const DEFERRED_EXPIRED_REASON = "Its 30-day life ended while it waited for the daily sending limit. Nothing was sent.";
export const DEFERRED_CONTACT_DELETED_REASON = "The contact was deleted on request before this message went out. Nothing was sent.";
export const deferredFailure = (reason: string) => ({ kind: "untrusted_data" as const, value: { ok: false, error: reason, reason }, source: "plugin" as const });

async function logDeferredEnd(env: KernelEnv, a: Approval, reason: string): Promise<void> {
  try {
    await pluginLog(env, a.plugin, "approval.failed", `Sign-off ${a.approvalId} was approved, but it did not go through: ${reason}`, { approvalId: a.approvalId, scope: a.scope });
  } catch (err) {
    console.error(`could not log the end of waiting approval ${a.approvalId}: ${errorMessage(err)}`);
  }
}

// The cron (issue #164): approved sends whose waiting time is up, oldest
// first, each claimed right before it is sent, at most DEFERRED_PER_RUN and
// for at most DEFERRED_RUN_MS a run, so runs a minute apart never overlap.
// Each goes through the same performer, so its grant and the contact's
// consent are checked again now. One still over the limit waits again until
// the next day, and the run stops: the day is full. First, a send whose run
// stopped part-way is ended with a failure and never sent again, so a
// message is sent at most once.
export const DEFERRED_PER_RUN = 50;
const DEFERRED_RUN_MS = 50_000;
export async function sendDeferredApprovals(env: KernelEnv): Promise<{ sent: number; waiting: number; stopped: number }> {
  const queue = approvalQueue(env);
  const stale = await queue.endStaleDeferred(deferredFailure(DEFERRED_STOPPED_REASON));
  for (const a of stale) {
    await logDeferredEnd(env, a, DEFERRED_STOPPED_REASON);
    await signalTicket(env, a.approvalId);
  }
  const start = Date.now();
  let sent = 0;
  for (let i = 0; i < DEFERRED_PER_RUN && Date.now() - start < DEFERRED_RUN_MS; i++) {
    const a = await queue.claimDeferred();
    if (!a) break;
    const after = await performApproved(env, a, a.decidedBy ?? { userId: "unknown" });
    if (after?.deferredUntil) return { sent, waiting: 1, stopped: stale.length };
    sent++;
  }
  return { sent, waiting: 0, stopped: stale.length };
}

// The ticket's Workflow, when its wait ends (issue #164): a send that was
// still waiting for the daily limit is ended, never sent.
export async function endExpiredDeferred(env: KernelEnv, a: Pick<Approval, "approvalId" | "plugin" | "scope">): Promise<boolean> {
  const ended = await approvalQueue(env).endExpiredDeferred(a.approvalId, deferredFailure(DEFERRED_EXPIRED_REASON));
  if (ended) await logDeferredEnd(env, a as Approval, DEFERRED_EXPIRED_REASON);
  return ended;
}
