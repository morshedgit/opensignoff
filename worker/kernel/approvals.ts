// The minimal approval queue the loader's gates need (issue #3). Issue #4
// builds the full queue (Workflows waits, expiry, "changes requested",
// notifications, the approver UI) by extending this interface. docs/loader.md
// describes it.
//
// Storage: one SQLite Durable Object for the workspace ("workspace"). A
// Durable Object runs one request at a time against its own database, so
// "pending to decided" is a single conditional UPDATE and an approval cannot
// be decided twice. D1 would need its own migration tooling and gives no
// stronger guarantee for a queue of this size.
import { DurableObject } from "cloudflare:workers";
import type { ApprovalState, ApprovalStatus, ApprovalTicket, ContactMessage } from "../../contract/v0/types.ts";
import { effectiveScopes, type Bundle, type Manifest } from "../../contract/v0/validate.ts";
import { errorMessage, plugins, type KernelEnv, type Remote } from "./env.ts";
import { fakeCore } from "./fake-core.ts";
import { gatewayFetch, type GatewayRequest, type PreparedRequest } from "./gateway.ts";

// Who or what created a ticket: a gated scope ("notify.contact",
// "http.write"), "approvals.request", or a kernel action ("kernel.install",
// "kernel.upgrade").
export type ApprovalScope = string;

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
  decidedAt?: string;
  decidedBy?: { userId: string };
  comment?: { kind: "untrusted_text"; text: string; source: "approver_comment" };
  // Set after an approved ticket was performed.
  result?: { kind: "untrusted_data"; value: unknown; source: "http" | "plugin" };
};

type Row = {
  id: string;
  plugin: string;
  scope: string;
  title: string;
  request: string;
  state: ApprovalState;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
  comment: string | null;
  result: string | null;
};

const fromRow = (r: Row): Approval => ({
  approvalId: r.id,
  plugin: r.plugin,
  scope: r.scope,
  title: r.title,
  request: JSON.parse(r.request),
  state: r.state,
  createdAt: r.created_at,
  ...(r.decided_at ? { decidedAt: r.decided_at } : {}),
  ...(r.decided_by ? { decidedBy: { userId: r.decided_by } } : {}),
  ...(r.comment !== null ? { comment: { kind: "untrusted_text" as const, text: r.comment, source: "approver_comment" as const } } : {}),
  ...(r.result !== null ? { result: JSON.parse(r.result) } : {}),
});

// What a plugin sees through APPROVALS.get / list (contract ApprovalStatus).
export function toStatus(a: Approval): ApprovalStatus {
  return {
    approvalId: a.approvalId,
    state: a.state,
    scope: a.scope,
    createdAt: a.createdAt,
    ...(a.decidedAt ? { decidedAt: a.decidedAt } : {}),
    ...(a.decidedBy ? { decidedBy: a.decidedBy } : {}),
    ...(a.comment ? { comment: a.comment } : {}),
    ...(a.result ? { result: a.result as ApprovalStatus["result"] } : {}),
  };
}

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
  }

  create(input: { plugin: string; scope: ApprovalScope; title: string; request: unknown }): ApprovalTicket {
    const id = crypto.randomUUID();
    this.ctx.storage.sql.exec(
      "INSERT INTO approvals (id, plugin, scope, title, request, state, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)",
      id,
      input.plugin,
      input.scope,
      input.title,
      JSON.stringify(input.request),
      new Date().toISOString(),
    );
    return { status: "pending_approval", approvalId: id };
  }

  get(id: string): Approval | null {
    const row = this.ctx.storage.sql.exec<Row>("SELECT * FROM approvals WHERE id = ?", id).toArray()[0];
    return row ? fromRow(row) : null;
  }

  // `pluginCreated` leaves out the kernel's own install and upgrade tickets.
  list(filter: { plugin?: string; state?: ApprovalState; limit?: number; pluginCreated?: boolean } = {}): Approval[] {
    const where: string[] = [];
    const args: string[] = [];
    if (filter.plugin !== undefined) (where.push("plugin = ?"), args.push(filter.plugin));
    if (filter.pluginCreated) where.push("scope NOT LIKE 'kernel.%'");
    if (filter.state !== undefined) (where.push("state = ?"), args.push(filter.state));
    const limit = Math.min(Math.max(Number(filter.limit ?? 100) || 100, 1), 500);
    const sql = `SELECT * FROM approvals ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at, id LIMIT ${limit}`;
    return this.ctx.storage.sql.exec<Row>(sql, ...args).toArray().map(fromRow);
  }

  // Moves a pending ticket to approved or rejected. `changed` is false when
  // the ticket was already decided: the caller must then perform nothing.
  decide(id: string, decision: "approved" | "rejected", by: { userId: string }, comment?: string): { changed: boolean; approval: Approval | null } {
    const { rowsWritten } = this.ctx.storage.sql.exec(
      "UPDATE approvals SET state = ?, decided_at = ?, decided_by = ?, comment = ? WHERE id = ? AND state = 'pending'",
      decision,
      new Date().toISOString(),
      by.userId,
      comment ?? null,
      id,
    );
    return { changed: rowsWritten > 0, approval: this.get(id) };
  }

  setResult(id: string, result: NonNullable<Approval["result"]>): Approval | null {
    this.ctx.storage.sql.exec("UPDATE approvals SET result = ? WHERE id = ? AND state = 'approved' AND result IS NULL", JSON.stringify(result), id);
    return this.get(id);
  }
}

export const isKernelScope = (scope: string) => scope.startsWith("kernel.");

export const approvalQueue = (env: KernelEnv) => env.APPROVAL_QUEUE.getByName("workspace") as unknown as Remote<ApprovalQueue>;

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

const PERFORMERS: Record<string, Performer> = {
  "kernel.install": async (env, a) => {
    const { bundle } = a.request as { bundle: Bundle };
    return plugins(env, a.plugin).install(bundle, { mode: "install", consent: true });
  },
  "kernel.upgrade": async (env, a) => {
    const { bundle, fromHash } = a.request as { bundle: Bundle; fromHash: string };
    return plugins(env, a.plugin).install(bundle, { mode: "upgrade", consent: true, fromHash });
  },
  // FAKE delivery: recorded in FakeCore, nothing is sent. Real delivery is
  // the notify module's job (later issue).
  "notify.contact": async (env, a) => {
    await stillGranted(env, a);
    await fakeCore(env).record(a.plugin, "NOTIFY", "deliver", [a.request as ContactMessage]);
    return { ok: true, delivered: "fake" };
  },
  // Sends exactly the stored (already normalized) request, after checking it
  // against the plugin's current manifest: scope, host and credential.
  "http.write": async (env, a) => {
    const manifest = await stillGranted(env, a);
    const { purpose: _purpose, ...stored } = a.request as PreparedRequest & { purpose: string };
    const res = await gatewayFetch(env, a.plugin, manifest.http ?? null, stored as GatewayRequest, stored);
    return { ok: true, ...res };
  },
  // The decision is the outcome; there is nothing to perform.
  "approvals.request": async () => ({ ok: true }),
};

export async function decideApproval(
  env: KernelEnv,
  id: string,
  decision: "approved" | "rejected",
  by: { userId: string },
  comment?: string,
): Promise<{ status: 200 | 404 | 409; approval: Approval | null }> {
  const queue = approvalQueue(env);
  const { changed, approval } = await queue.decide(id, decision, by, comment);
  if (!approval) return { status: 404, approval: null };
  if (!changed) return { status: 409, approval };
  if (decision === "rejected") return { status: 200, approval };
  let value: unknown;
  try {
    const perform = PERFORMERS[approval.scope];
    value = perform ? await perform(env, approval) : { ok: false, error: `no performer for ${approval.scope}` };
  } catch (err) {
    value = { ok: false, error: errorMessage(err) };
  }
  const result = { kind: "untrusted_data" as const, value, source: approval.scope === "http.write" ? ("http" as const) : ("plugin" as const) };
  return { status: 200, approval: await queue.setResult(id, result) };
}
