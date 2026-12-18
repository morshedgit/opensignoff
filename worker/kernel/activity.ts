// Activity (issue #261, docs/kernel.md section 24): one status record per
// piece of work that runs on after a tap, read the same way by the app
// (GET /api/activity) and MCP (list_activity, get_activity).
//
// Only what plugins report is stored here, in `activity` (the ACTIVITY stub,
// scope activity.report). Everything else is read where it already lives,
// and nothing here writes to it:
//
// - send:<approval id>   an active send approval (or one that ended in the
//                        last 7 days) and the emails under it (item_approvals,
//                        sends: read only, the gate is not touched);
// - workflow:<instance>  a plugin workflow run (workflow_runs);
// - approval:<ticket>    a ticket waiting for a decision that this user may read;
// - plugin:<handle>      what a plugin reported, or a line the kernel
//                        itself wrote (recordKernelActivity: plugin "core",
//                        a reserved name, shown with no plugin).
//
// States: queued, running, waiting (for approval, the daily limit or the
// plugin's next step), done, failed. The running count (the menu's badge)
// counts what is not finished, approvals left out: they have their own.
import type { ActivityFinish, ActivityProgress, ActivityStart } from "../../contract/v0/types.ts";
import type { KernelEnv } from "./env.ts";
import { approvalQueue, approvalSummaries, mayRead, type ApprovalSummaryRow } from "./approvals.ts";
import { listUsers, type User } from "./identity.ts";
import { database } from "./schema.ts";
import { lineOf } from "./approval-view.ts";
import { KERNEL_ACTIVITY } from "./kernel-activity.ts";
import { notifyUsers } from "./team.ts";

export type ActivityState = "queued" | "running" | "waiting" | "done" | "failed";
export type ActivityEntry = {
  id: string;
  kind: "plugin" | "send" | "workflow" | "approval";
  plugin: string | null;
  // A plugin's own words for a plugin record; else the kernel's, which may
  // quote an item's name or a ticket's title (people's or plugins' text).
  title: string;
  state: ActivityState;
  done: number | null;
  total: number | null;
  message: string | null;
  // The id of the store thing the work is for, when there is one.
  item: string | null;
  startedBy: string | null;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  // Where the app shows more: a #/ route.
  link: string | null;
};

export const ACTIVITY_SOURCE = "activity";
// Finished work stays listed this long.
export const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
// A plugin record that reports nothing for this long is failed by the cron.
export const STALE_MS = 24 * 60 * 60 * 1000;
// Finished plugin records are deleted after this long.
export const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
// At most this many unfinished records per plugin, and at most this many
// started by one plugin per UTC day (a plugin that starts a record per
// contact in a loop is refused, not stored).
export const OPEN_PER_PLUGIN = 50;
export const STARTS_PER_DAY = 1000;
const LIST_LIMIT = 100;
const TITLE_MAX = 120;
const MESSAGE_MAX = 200;
const COUNT_MAX = 1_000_000_000;
const ITEM_ID = /^[A-Za-z0-9_-]{1,100}$/;
const UNFINISHED: readonly ActivityState[] = ["queued", "running", "waiting"];

export class ActivityInputError extends Error {}
const bad = (m: string): never => {
  throw new ActivityInputError(m);
};

// ---------------------------------------------------------------------------
// The ACTIVITY stub's work (stubs.ts ActivityStub)
// ---------------------------------------------------------------------------

function text(v: unknown, what: string, max: number, required: boolean): string | null {
  if (v === undefined || v === null) return required ? bad(`${what} is required`) : null;
  if (typeof v !== "string") return bad(`${what} must be a string`);
  const t = v.trim();
  if (required && t === "") bad(`${what} must not be empty`);
  if (t.length > max) bad(`${what} must be at most ${max} characters`);
  return t === "" ? null : t;
}
function count(v: unknown, what: string): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > COUNT_MAX) bad(`${what} must be a whole number from 0 to ${COUNT_MAX}`);
  return v as number;
}
function only(v: unknown, keys: string[], what: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return bad(`${what} must be an object`);
  for (const k of Object.keys(v)) if (!keys.includes(k)) bad(`${what} has an unknown field ${k}`);
  return v as Record<string, unknown>;
}

// A new record, running, started by `startedBy` (the person whose action or
// workflow run this is). Returns the handle.
export async function startActivity(env: KernelEnv, plugin: string, work: ActivityStart, startedBy: string | null): Promise<string> {
  const w = only(work, ["title", "total", "item"], "the work");
  const title = text(w.title, "title", TITLE_MAX, true)!;
  const total = count(w.total, "total");
  const item = w.item === undefined || w.item === null ? null : typeof w.item === "string" && ITEM_ID.test(w.item) ? w.item : bad("item must be the id of a store thing");
  const db = await database(env);
  // The status shows on the item's row, so the item must be a thing of one
  // of this plugin's own kinds ("<plugin>.<name>"): no status on another
  // plugin's rows.
  if (item !== null) {
    const own = await db.prepare("SELECT 1 AS ok FROM things WHERE id = ?1 AND substr(kind, 1, length(?2) + 1) = ?2 || '.'").bind(item, plugin).first();
    if (!own) bad("item must be the id of a thing of one of this plugin's own kinds");
  }
  const id = crypto.randomUUID();
  const now = new Date();
  const at = now.toISOString();
  const day = at.slice(0, 10) + "T00:00:00.000Z";
  // One statement, so parallel starts cannot pass either cap.
  const r = await db
    .prepare(
      `INSERT INTO activity (id, plugin, title, item, state, done, total, message, started_by, started_at, updated_at)
       SELECT ?1, ?2, ?3, ?4, 'running', NULL, ?5, NULL, ?6, ?7, ?7
       WHERE (SELECT COUNT(*) FROM activity WHERE plugin = ?2 AND state = 'running') < ${OPEN_PER_PLUGIN}
         AND (SELECT COUNT(*) FROM activity WHERE plugin = ?2 AND started_at >= ?8) < ${STARTS_PER_DAY}`,
    )
    .bind(id, plugin, title, item, total, startedBy, at, day)
    .run();
  if (r.meta.changes === 0) {
    const open = await db.prepare("SELECT COUNT(*) AS n FROM activity WHERE plugin = ? AND state = 'running'").bind(plugin).first<{ n: number }>();
    if ((open?.n ?? 0) >= OPEN_PER_PLUGIN) bad(`this plugin already has ${OPEN_PER_PLUGIN} pieces of work running; finish some first`);
    bad(`this plugin already started ${STARTS_PER_DAY} pieces of work today (UTC); report bigger pieces, not one per contact`);
  }
  return id;
}

type Row = { id: string; plugin: string; title: string; item: string | null; state: "running" | "done" | "failed"; done: number | null; total: number | null; message: string | null; started_by: string | null; started_at: string; updated_at: string; finished_at: string | null };

async function ownRow(env: KernelEnv, plugin: string, handle: unknown): Promise<Row> {
  if (typeof handle !== "string" || handle.length > 100) bad("unknown handle");
  const row = await (await database(env)).prepare("SELECT * FROM activity WHERE id = ? AND plugin = ?").bind(handle, plugin).first<Row>();
  return row ?? bad("unknown handle: it was not started by this plugin, or it is gone");
}

export async function progressActivity(env: KernelEnv, plugin: string, handle: unknown, progress: ActivityProgress): Promise<void> {
  const p = only(progress, ["done", "total", "message"], "progress");
  const done = count(p.done, "done");
  const total = count(p.total, "total");
  const message = text(p.message, "message", MESSAGE_MAX, false);
  const row = await ownRow(env, plugin, handle);
  if (row.state !== "running") bad("this work has finished");
  await (await database(env))
    .prepare("UPDATE activity SET done = COALESCE(?, done), total = COALESCE(?, total), message = COALESCE(?, message), updated_at = ? WHERE id = ? AND state = 'running'")
    .bind(done, total, message, new Date().toISOString(), row.id)
    .run();
}

// Ends the record once. The person who started the work is told in the app;
// work nobody started (a cron, an event) that fails is told to the Owners.
export async function finishActivity(env: KernelEnv, plugin: string, handle: unknown, result: ActivityFinish): Promise<void> {
  const r = only(result, ["ok", "message"], "the result");
  if (typeof r.ok !== "boolean") bad("ok must be true or false");
  const message = text(r.message, "message", MESSAGE_MAX, false);
  const row = await ownRow(env, plugin, handle);
  if (row.state !== "running") bad("this work has already finished");
  const now = new Date().toISOString();
  const state = r.ok ? "done" : "failed";
  const ended = await (await database(env))
    .prepare("UPDATE activity SET state = ?, message = COALESCE(?, message), done = CASE WHEN ? = 'done' AND total IS NOT NULL AND done IS NULL THEN total ELSE done END, updated_at = ?, finished_at = ? WHERE id = ? AND state = 'running'")
    .bind(state, message, state, now, now, row.id)
    .run();
  if (ended.meta.changes > 0) await tell(env, { ...row, state, message: message ?? row.message });
}

async function tell(env: KernelEnv, row: Pick<Row, "plugin" | "title" | "state" | "message" | "started_by">): Promise<void> {
  const to = row.started_by ? [row.started_by] : row.state === "failed" ? (await listUsers(env, { roles: ["owner"] })).filter((u) => u.active).map((u) => u.id) : [];
  const head = row.state === "done" ? "Finished" : "Failed";
  await notifyUsers(env, ACTIVITY_SOURCE, to, { title: `${head}: ${row.title}`.slice(0, 200), body: row.message ?? (row.state === "done" ? `The plugin ${row.plugin} finished this work.` : `The plugin ${row.plugin} could not finish this work.`), link: "#/activity" });
}

// The cron: a record that reported nothing for a day is failed (its plugin
// stopped, or forgot to finish), and old finished records are deleted.
export async function tidyActivity(env: KernelEnv, now = Date.now()): Promise<number> {
  const db = await database(env);
  const stale = new Date(now - STALE_MS).toISOString();
  const at = new Date(now).toISOString();
  const message = "It reported nothing for a day, so it was marked failed.";
  const rows = (await db.prepare("UPDATE activity SET state = 'failed', message = ?, updated_at = ?, finished_at = ? WHERE state = 'running' AND updated_at < ? RETURNING *").bind(message, at, at, stale).all<Row>()).results;
  for (const r of rows) await tell(env, r);
  await db.prepare("DELETE FROM activity WHERE state != 'running' AND finished_at < ?").bind(new Date(now - KEEP_MS).toISOString()).run();
  return rows.length;
}

// Uninstall: the plugin's running records end as failed, and whoever
// started each is told.
export async function endActivityOf(env: KernelEnv, plugin: string): Promise<number> {
  const at = new Date().toISOString();
  const rows = (await (await database(env)).prepare("UPDATE activity SET state = 'failed', message = ?, updated_at = ?, finished_at = ? WHERE plugin = ? AND state = 'running' RETURNING *").bind(`The plugin ${plugin} was uninstalled.`, at, at, plugin).all<Row>()).results;
  for (const r of rows) await tell(env, r);
  return rows.length;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

const pluginEntry = (r: Row): ActivityEntry => ({
  id: `plugin:${r.id}`,
  kind: "plugin",
  plugin: r.plugin === KERNEL_ACTIVITY ? null : r.plugin,
  title: r.title,
  state: r.state,
  done: r.done,
  total: r.total,
  message: r.message,
  item: r.item,
  startedBy: r.started_by,
  startedAt: r.started_at,
  updatedAt: r.updated_at,
  finishedAt: r.finished_at,
  link: null,
});

type SendRow = { id: string; item_id: string; kind: string; plugin: string; recipients: number; state: string; created_at: string; approved_at: string; ended_at: string | null; item_name: string | null; sent: number; moving: number; held: number; settled: number; unsent: number; last_at: string | null };

// "n of m sent": the people sent to under this approval, of the contacts it
// was approved for. Emails held by the daily limit wait for the next UTC
// day. `unsent` counts the people still in its audience (a deleted contact
// leaves it) with no settled email, so deleting contacts cannot leave it
// waiting for ever.
export function sendEntry(r: SendRow): ActivityEntry {
  const of = `${r.sent} of ${r.recipients} sent`;
  let state: ActivityState;
  let message: string;
  if (r.held > 0) [state, message] = ["waiting", `${of}, the rest tomorrow`];
  else if (r.moving > 0) [state, message] = ["running", of];
  else if (r.state !== "active") [state, message] = ["done", `${of}; the approval ended (${r.state})`];
  else if (r.unsent === 0) [state, message] = ["done", r.settled > r.sent ? `${of}; ${r.settled - r.sent} not sent (see the item's approval)` : of];
  else [state, message] = ["waiting", `${of}; the plugin has not sent the rest yet`];
  const finished = state === "done" ? (r.ended_at ?? r.last_at ?? r.approved_at) : null;
  return {
    id: `send:${r.id}`,
    kind: "send",
    plugin: r.plugin,
    title: `Emails: ${r.item_name ?? r.kind}`,
    state,
    done: r.sent,
    total: r.recipients,
    message,
    item: r.item_id,
    startedBy: null,
    startedAt: r.approved_at,
    updatedAt: [r.last_at, r.ended_at, r.approved_at].filter((x): x is string => !!x).sort().at(-1)!,
    finishedAt: finished,
    link: "#/approvals/all",
  };
}

// Approvals that cover a list of people (one with a trigger has no end, so
// it is not work), active or ended lately, with the people counted (a person
// can have more than one send row: a skipped one, then a sent one). `items`
// keeps the approvals of those store things.
const SETTLED = "('sent', 'skipped', 'failed', 'unknown', 'cancelled')";
async function sendRows(env: KernelEnv, o: { since: string; now: string; approvalId?: string; items?: readonly string[] }): Promise<SendRow[]> {
  const db = await database(env);
  const binds: string[] = [o.now];
  let where: string;
  if (o.approvalId) {
    binds.push(o.approvalId);
    where = "a.id = ?2";
  } else {
    binds.push(o.since);
    where = "(a.state = 'active' OR a.ended_at > ?2)";
    if (o.items) {
      // One JSON value, not one bound value per id: D1 allows 100 per query.
      where += " AND a.item_id IN (SELECT value FROM json_each(?3))";
      binds.push(JSON.stringify(o.items));
    }
  }
  return (
    await db
      .prepare(
        `SELECT a.id, a.item_id, a.kind, a.plugin, a.recipients, a.state, a.created_at, a.approved_at, a.ended_at, t.name AS item_name,
          (SELECT COUNT(DISTINCT s.contact_id) FROM sends s WHERE s.approval_id = a.id AND s.status = 'sent') AS sent,
          (SELECT COUNT(DISTINCT s.contact_id) FROM sends s WHERE s.approval_id = a.id AND s.status IN ('queued', 'sending')) AS moving,
          (SELECT COUNT(DISTINCT s.contact_id) FROM sends s WHERE s.approval_id = a.id AND s.status = 'queued' AND s.waiting_until > ?1) AS held,
          (SELECT COUNT(DISTINCT s.contact_id) FROM sends s WHERE s.approval_id = a.id AND s.status IN ${SETTLED}) AS settled,
          (SELECT COUNT(*) FROM item_audience au WHERE au.approval_id = a.id
            AND NOT EXISTS (SELECT 1 FROM sends s WHERE s.approval_id = a.id AND s.contact_id = au.contact_id AND s.status IN ${SETTLED})) AS unsent,
          (SELECT MAX(COALESCE(s.at, s.created_at)) FROM sends s WHERE s.approval_id = a.id) AS last_at
        FROM item_approvals a LEFT JOIN things t ON t.id = a.item_id
        WHERE a.on_trigger IS NULL AND a.approved_at IS NOT NULL AND ${where}
        ORDER BY a.approved_at DESC LIMIT ${LIST_LIMIT}`,
      )
      .bind(...binds)
      .all<SendRow>()
  ).results;
}

type RunRow = { instance_id: string; plugin: string; workflow: string; phase: string; outcome: string | null; started_at: string; updated_at: string };
// The error and stop reason are the plugin log's (Owner only): other roles
// see that a step failed, not why.
function runEntry(r: RunRow, owner: boolean): ActivityEntry {
  const out = r.outcome ? (JSON.parse(r.outcome) as { outcome?: string; step?: number; error?: string; reason?: string }) : null;
  let state: ActivityState = r.phase === "sleeping" ? "waiting" : "running";
  let message = r.phase === "sleeping" ? "Waiting for its next step" : "Running";
  if (r.phase === "done") {
    const step = `Step ${(out?.step ?? 0) + 1} failed`;
    if (out?.outcome === "failed") [state, message] = ["failed", owner ? `${step}: ${out.error ?? "no reason given"}` : step];
    else if (out?.outcome === "stopped") [state, message] = ["failed", owner ? `Stopped: ${out.reason ?? "no reason given"}` : "Stopped"];
    else if (out?.outcome === "cancelled") [state, message] = ["done", "Cancelled"];
    else [state, message] = ["done", "Finished"];
  }
  return {
    id: `workflow:${r.instance_id}`,
    kind: "workflow",
    plugin: r.plugin,
    title: `Workflow ${r.workflow}`,
    state,
    done: null,
    total: null,
    message: message.slice(0, 300),
    item: null,
    startedBy: null,
    startedAt: r.started_at,
    updatedAt: r.updated_at,
    finishedAt: r.phase === "done" ? r.updated_at : null,
    link: null,
  };
}

// A ticket waiting for a decision, from its summary (issue #331): the item
// a send is for comes from its line.
function approvalEntry(a: Pick<ApprovalSummaryRow, "approvalId" | "plugin" | "title" | "runBy" | "requestedBy" | "createdAt" | "line">): ActivityEntry {
  const item = (a.line.kind === "email_item" || a.line.kind === "share_item" || a.line.kind === "internal_item") && typeof a.line.item?.id === "string" ? a.line.item.id : null;
  return {
    id: `approval:${a.approvalId}`,
    kind: "approval",
    plugin: a.plugin,
    title: a.title,
    state: "waiting",
    done: null,
    total: null,
    message: "Waiting for approval",
    item,
    startedBy: a.runBy?.userId ?? a.requestedBy?.userId ?? null,
    startedAt: a.createdAt,
    updatedAt: a.createdAt,
    finishedAt: null,
    link: "#/approvals",
  };
}

const newestFirst = (x: ActivityEntry, y: ActivityEntry) => (x.startedAt < y.startedAt ? 1 : x.startedAt > y.startedAt ? -1 : x.id < y.id ? 1 : -1);
const counts = (e: ActivityEntry) => e.kind !== "approval" && UNFINISHED.includes(e.state);

// Everything running and what finished in the last 7 days, newest first,
// with the running count. `items` keeps the entries for those store things
// (at most 100), looked up by item: the newest few of each, so one busy
// item cannot crowd out another's.
export const ITEMS_MAX = 100;
const PER_ITEM = 5;
export async function listActivity(env: KernelEnv, user: Pick<User, "id" | "role">, o: { items?: readonly string[]; now?: number } = {}): Promise<{ activity: ActivityEntry[]; running: number }> {
  const db = await database(env);
  const now = o.now ?? Date.now();
  const since = new Date(now - RECENT_MS).toISOString();
  const items = o.items?.filter((i) => ITEM_ID.test(i)).slice(0, ITEMS_MAX);
  const ownSql = items
    ? `SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY item ORDER BY started_at DESC) AS nth FROM activity
        WHERE (state = 'running' OR finished_at > ?) AND item IN (SELECT value FROM json_each(?))) WHERE nth <= ${PER_ITEM}`
    : `SELECT * FROM activity WHERE state = 'running' OR finished_at > ? ORDER BY started_at DESC LIMIT ${LIST_LIMIT}`;
  const [own, runs, sends, waiting] = await Promise.all([
    // The ids go as one JSON value: D1 allows at most 100 bound values a query.
    (items ? db.prepare(ownSql).bind(since, JSON.stringify(items)) : db.prepare(ownSql).bind(since)).all<Row>(),
    // Workflow runs are for no item.
    items ? Promise.resolve({ results: [] as RunRow[] }) : db.prepare(`SELECT * FROM workflow_runs WHERE phase != 'done' OR updated_at > ? ORDER BY started_at DESC LIMIT ${LIST_LIMIT}`).bind(since).all<RunRow>(),
    sendRows(env, { since, now: new Date(now).toISOString(), items }),
    approvalSummaries(env, user, "read", { state: "pending" }),
  ]);
  const owner = user.role === "owner";
  let all = [...own.results.map(pluginEntry), ...runs.results.map((r) => runEntry(r, owner)), ...sends.map(sendEntry), ...waiting.map(approvalEntry)];
  if (items) all = all.filter((e) => e.item !== null && items.includes(e.item));
  all.sort(newestFirst);
  return { activity: items ? all : all.slice(0, LIST_LIMIT), running: all.filter(counts).length };
}

// One entry by its id, or null (an approval this user may not read is null).
export async function getActivity(env: KernelEnv, user: Pick<User, "id" | "role">, id: string): Promise<ActivityEntry | null> {
  const m = /^(plugin|send|workflow|approval):([A-Za-z0-9_-]{1,100})$/.exec(id);
  if (!m) return null;
  const [, kind, key] = m;
  const db = await database(env);
  if (kind === "plugin") {
    const r = await db.prepare("SELECT * FROM activity WHERE id = ?").bind(key).first<Row>();
    return r ? pluginEntry(r) : null;
  }
  if (kind === "workflow") {
    const r = await db.prepare("SELECT * FROM workflow_runs WHERE instance_id = ?").bind(key).first<RunRow>();
    return r ? runEntry(r, user.role === "owner") : null;
  }
  if (kind === "send") {
    const [r] = await sendRows(env, { since: "", now: new Date().toISOString(), approvalId: key });
    return r ? sendEntry(r) : null;
  }
  const a = await approvalQueue(env).get(key);
  return a && a.state === "pending" && mayRead(user, a) ? approvalEntry({ ...a, line: lineOf(a.scope, a.request) }) : null;
}

// For the menu, on every render: the running count (D1 only, no approval
// queue), how many of those are moving (queued or running: the app polls
// only while one is) and this user's unread notices about work that ended.
export type ActivitySummary = { running: number; moving: number; notices: { id: string; title: string; body: string; createdAt: string }[] };
export async function activitySummary(env: KernelEnv, userId: string, now = Date.now()): Promise<ActivitySummary> {
  const db = await database(env);
  const since = new Date(now - RECENT_MS).toISOString();
  const [own, runs, sends, notices] = await Promise.all([
    db.prepare("SELECT COUNT(*) AS n FROM activity WHERE state = 'running'").first<{ n: number }>(),
    db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(phase = 'running'), 0) AS moving FROM workflow_runs WHERE phase != 'done'").first<{ n: number; moving: number }>(),
    sendRows(env, { since, now: new Date(now).toISOString() }),
    db.prepare("SELECT id, title, body, created_at FROM notifications WHERE user_id = ? AND source = ? AND read_at IS NULL ORDER BY created_at DESC LIMIT 5").bind(userId, ACTIVITY_SOURCE).all<{ id: string; title: string; body: string; created_at: string }>(),
  ]);
  const sendWork = sends.map(sendEntry);
  const running = (own?.n ?? 0) + (runs?.n ?? 0) + sendWork.filter(counts).length;
  const moving = (own?.n ?? 0) + (runs?.moving ?? 0) + sendWork.filter((e) => e.state === "running" || e.state === "queued").length;
  return { running, moving, notices: notices.results.map((n) => ({ id: n.id, title: n.title, body: n.body, createdAt: n.created_at })) };
}
