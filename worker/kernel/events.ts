// The event bus (pillar 3). A plugin emits an event (EVENTS.emit, only types
// its manifest lists) or the core emits one (crm.*). The event is stored in
// D1 and one EventWorkflow instance per event delivers it to every
// subscriber's `events` handler, with retries. Delivery is at least once.
//
// "Plugin events trigger workflows": a subscriber's handler can start one of
// its own manifest workflows with WORKFLOWS.start.
//
// Loops. A handler can emit, or write to the CRM (which emits a core event),
// so a plugin can trigger itself or two plugins can trigger each other. The
// kernel carries a causation chain (`Cause`) on the stubs it mints for each
// handler call, and for every workflow step started from one, and applies
// three rules (docs/kernel.md section 12):
//   1. hop limit: an event MAX_HOPS or more handler hops from the first
//      event of its chain is not delivered;
//   2. no echo: an event is never delivered to a plugin whose handler is
//      already on its chain;
//   3. rate limit: a plugin may cause at most EMIT_LIMIT_PER_MINUTE events a
//      minute (its own emits, and the core events of its CRM writes inside a
//      chain). The core events of its CRM writes outside any chain (an
//      import a person runs, a cron, a workflow) have their own, larger
//      budget, WRITE_EVENT_LIMIT_PER_MINUTE (issue #23). One contact write
//      counts once, however many events it raises (issue #308: the tagged,
//      untagged and field_changed events follow the write's own event).
//      The engagement with its emails (email.*, issue #309) has a third
//      budget of its own, ENGAGEMENT_EVENT_LIMIT_PER_MINUTE, in which
//      deliveries and opens give way first.
// An event no installed plugin subscribes to is stored but starts no
// EventWorkflow (issue #308), except crm.contact.deleted, whose run records
// who confirmed the deletion.
// A cut event (rules 1 and 3) is stored with status "cut", written to the
// plugin's log, and the Owners are told (at most once per plugin every 10
// minutes). An echo (rule 2) is an expected part of a normal handler, so it
// is only written to the log as a routine line (issue #23).
// Stubs are minted per call and refused once their call has ended
// (supervisor.ts #calls), so a plugin cannot keep a stub from a call outside
// any chain and use it later to escape the chain (issue #23).
import type { Manifest } from "../../contract/v0/validate.ts";
import type { PluginEvent } from "../../contract/v0/types.ts";
import { effectiveScopes, eventReadScopes, holdsOwnScope } from "../../contract/v0/validate.ts";
import { errorMessage, testMode, type KernelEnv } from "./env.ts";
import { notifyTeam } from "./team.ts";
import { installedPlugins } from "./registry.ts";
import { database } from "./schema.ts";

export class EventInputError extends Error {}

export type EventParams = { eventId: string };

// What caused a handler call or a workflow step, when an event did.
// `chain` lists the plugins whose handlers are on the path, oldest first.
// `eventId`: the event whose handler this call is, or whose handler started
// the workflow (issue #308: the event an automation's send answers).
// `hold` (issue #323): when set, an event on this cause is stored but its
// delivery is not started; its id is pushed here for the caller to start
// later (a form post starts its own events' deliveries once its form.sent is
// written, so nothing checks the post before it is recorded).
// `lineage` (issue #322): the event's lineage, below.
export type Cause = { rootId: string; depth: number; chain: string[]; eventId: string; lineage: string[]; hold?: string[] };

// Lineage (issue #322). Cycle detection: the "<item>|<contact>" pairs on an
// event's cause chain, one for each flow run started and each email sent
// under an approved item on the way to it. A run or send of item X to
// person P is refused when X|P is already in the lineage of the event that
// would cause it: the item's own email, or what it set off, can never start
// it again for that person. Everything else is allowed (any trigger, own
// events included, any fan-out, one item's email starting another item).
// Kept apart from `depth` and `chain`, which drive the hop limit, the
// no-echo rule and the budgets: an event raised by a send (its timeline
// entry, the engagement with it) carries the send's lineage with no Cause.
export const lineageKey = (item: string, contact: string): string => `${item}|${contact}`;
// The most pairs one lineage holds. A chain longer than this, with no pair
// repeated, is a runaway (many items setting each other off): the next run
// or send is refused like a cycle. Working assumption: a real business
// chain is a handful of steps (at least MAX_HOPS handler hops fit).
export const LINEAGE_MAX = 32;
// Why a run or send of `item` to `contact` under this lineage is refused:
// "cycle" (the pair is already on it), "runaway" (it is full), or null.
export function lineageRefusal(lineage: readonly string[], item: string, contact: string): "cycle" | "runaway" | null {
  if (lineage.includes(lineageKey(item, contact))) return "cycle";
  return lineage.length >= LINEAGE_MAX ? "runaway" : null;
}
export const withPair = (lineage: readonly string[], item: string, contact: string): string[] => {
  const k = lineageKey(item, contact);
  return lineage.includes(k) ? [...lineage] : [...lineage, k];
};
export function parseLineage(text: string | null | undefined): string[] {
  try {
    const v = JSON.parse(text ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

// Five hops: enough for a check-in that emits an event, a subscriber that
// writes the contact, and a few more plugins reacting, while bounding the
// work one event can cause. With the no-echo rule a loop between n plugins
// stops after n hops anyway; this limit bounds chains through many plugins.
export const MAX_HOPS = 5;
// A small shop causes a few events a minute. 60 leaves
// room for bursts of a plugin's own emits and its handlers' writes, and stops
// a runaway plugin within a minute. Imports have their own budget (below).
export const EMIT_LIMIT_PER_MINUTE = 60;
// The CRM writes of a plugin outside any event chain (depth 0), each counted
// once by its own event (crm.contact.created, updated, deleted,
// timeline.appended), not by the events that follow it (FOLLOW_ON_EVENTS):
// a person running an import action, a cron, a workflow not started by a
// handler. A loop needs a handler, whose writes are on a chain, so these
// rarely loop and get their own budget. (One exception: a stub kept from a
// call that is still running, see docs/kernel.md section 12, "Limit".) Working assumption (issue #23): an
// import of a few hundred contacts in a minute is normal for a small
// business; 1000 writes a minute still bounds the cost of a plugin that
// writes far more than that, and an event nobody subscribes to starts no
// EventWorkflow.
export const WRITE_EVENT_LIMIT_PER_MINUTE = 1000;
// Issue #309: the core events of engagement with a plugin's emails (clicks
// and provider reports, source core, depth 0, type email.*) count apart from
// its writes, so a campaign's deliveries cannot cut its contact events. A
// delivery or an open is the least useful (and, for opens, unreliable), so
// once the plugin's engagement events of the last minute reach
// ENGAGEMENT_LOW_PRIORITY_LIMIT those two are cut, and clicks and bounces
// keep the room up to ENGAGEMENT_EVENT_LIMIT_PER_MINUTE. Only engagement
// events that went count, so cut opens leave that room to clicks.
export const ENGAGEMENT_EVENT_LIMIT_PER_MINUTE = 2000;
export const ENGAGEMENT_LOW_PRIORITY_LIMIT = 1000;
const LOW_PRIORITY_ENGAGEMENT = new Set(["email.delivered", "email.opened"]);

// Issue #308: the events that follow a contact write's own event
// (crm.ts contactEvents). They never count against a budget on their own,
// and are cut when the event they follow is.
export const FOLLOW_ON_EVENTS = ["crm.contact.tagged", "crm.contact.untagged", "crm.contact.field_changed"] as const;
const FOLLOW_ON_SQL = FOLLOW_ON_EVENTS.map((t) => `'${t}'`).join(", ");

const MAX_PAYLOAD = 64 * 1024;

export type EmitResult = { eventId: string; delivered: boolean; cut?: string };

function emitLimit(env: KernelEnv): number {
  // Test-only override, so a test does not need 60 emits.
  if (testMode(env) && env.TEST_EMIT_LIMIT) return Number(env.TEST_EMIT_LIMIT);
  return EMIT_LIMIT_PER_MINUTE;
}

// A line of a failing kind (FAILING_KINDS) also tells the Owners, once a
// day per plugin (failureNotice).
export async function pluginLog(env: KernelEnv, plugin: string, kind: string, message: string, data?: unknown): Promise<void> {
  const db = await database(env);
  await db
    .prepare("INSERT INTO plugin_log (id, plugin, at, kind, message, data) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), plugin, new Date().toISOString(), kind, message, data === undefined ? null : JSON.stringify(data))
    .run();
  if ((FAILING_KINDS as readonly string[]).includes(kind)) await failureNotice(env, plugin, message);
}

// Issue #427: when a plugin's automation fails (a workflow, an approved
// action, an event handler, a cron, its approvalDecided handler, a flow),
// the Owners get one notice, at most once a day per plugin, so a plugin that
// fails on every form post does not flood them. The claim is one guarded
// INSERT of a routine log line, so two failures at once send one notice.
// The notice's text is the kernel's own sentence (`message`); what the
// plugin wrote stays in the log line's details. A notice that cannot be
// sent never fails what logged the line.
export const FAILURE_NOTICE_KIND = "failure.notified";
async function failureNotice(env: KernelEnv, plugin: string, message: string): Promise<void> {
  try {
    const db = await database(env);
    const now = Date.now();
    const claimed = await db
      .prepare("INSERT INTO plugin_log (id, plugin, at, kind, message, data) SELECT ?, ?, ?, ?, ?, NULL WHERE NOT EXISTS (SELECT 1 FROM plugin_log WHERE plugin = ? AND kind = ? AND at > ?)")
      .bind(crypto.randomUUID(), plugin, new Date(now).toISOString(), FAILURE_NOTICE_KIND, `The Owners were told that plugin ${plugin} is failing. They are told again at most once a day.`, plugin, FAILURE_NOTICE_KIND, new Date(now - FAILING_WINDOW_MS).toISOString())
      .run();
    if (!claimed.meta.changes) return;
    await notifyTeam(env, "core", {
      title: `Plugin ${plugin} is failing`.slice(0, 120),
      body: `${message} Open Plugins, ${plugin}, to see its log. You are told about this plugin at most once a day.`.slice(0, 2000),
    });
  } catch (err) {
    console.error(`could not tell the Owners that plugin ${plugin} is failing: ${errorMessage(err)}`);
  }
}

// One log line per (plugin, kind, data): a refusal met again when an event
// is delivered twice is not logged twice (issue #322). A failure to write
// it never changes the refusal.
export async function logOnce(env: KernelEnv, plugin: string, kind: string, message: string, data: Record<string, unknown>): Promise<void> {
  try {
    const db = await database(env);
    const told = await db.prepare("SELECT 1 AS x FROM plugin_log WHERE plugin = ? AND kind = ? AND data = ? LIMIT 1").bind(plugin, kind, JSON.stringify(data)).first();
    if (!told) await pluginLog(env, plugin, kind, message, data);
  } catch (err) {
    console.error(`could not write the ${kind} log line of ${plugin}: ${errorMessage(err)}`);
  }
}

// Plugin log kinds the Owner needs to find later: a cut event chain and a
// failed workflow. Pruning keeps them longer than the routine lines, and
// `kinds` can ask for them alone.
// A plugin that did not confirm a contact deletion (issue #163) is one too:
// data it keeps about the deleted contact may remain. So is a call from
// outside the plugin's inbound action failed or did not answer in time
// (issue #341).
// Issue #427: so are the failures of a plugin's automations (FAILING_KINDS).
export const LOG_ATTENTION_KINDS = [
  "event.cut",
  "workflow.failed",
  "approval.failed",
  "contact.deletion.unconfirmed",
  "inbound.failed",
  "internal.failed",
  "internal.limit",
  "event.failed",
  "cron.failed",
  "approval.handler_failed",
  "flow.failed",
  "flow.start_failed",
] as const;

// Issue #270: a plugin is "failing" on the Plugins grid while its log has a
// failed workflow run or a failed approved action from the last day.
// Working assumption: a day is long enough for an Owner to see the badge
// and short enough that it clears once the plugin works again.
// Issue #427: also a handler that failed an event after its retries, a cron
// that failed, an approvalDecided handler that failed, and a flow that
// failed or could not start for a contact. Each of these lines tells the
// Owners too, once a day per plugin (pluginLog).
export const FAILING_KINDS = ["workflow.failed", "approval.failed", "event.failed", "cron.failed", "approval.handler_failed", "flow.failed", "flow.start_failed"] as const;
export const FAILING_WINDOW_MS = 24 * 60 * 60 * 1000;
export async function failingPlugins(env: KernelEnv, now = Date.now()): Promise<Set<string>> {
  const db = await database(env);
  const rows = await db
    .prepare(`SELECT DISTINCT plugin FROM plugin_log WHERE kind IN (${FAILING_KINDS.map(() => "?").join(", ")}) AND at > ?`)
    .bind(...FAILING_KINDS, new Date(now - FAILING_WINDOW_MS).toISOString())
    .all<{ plugin: string }>();
  return new Set(rows.results.map((r) => r.plugin));
}

// Working assumptions (issue #25): a visit writes about 6 routine lines, so
// 30 days of them is enough to answer "what happened to this run"; the
// attention lines are rare and each explains a problem, so they stay a year.
export const LOG_ROUTINE_DAYS = 30;
// Issue #427: lines kept as long as the log is: a restore over the workspace
// reads them to know which pages were taken down after a backup was made
// (backups.ts stoppedSince), however old that backup is. They are few.
export const LOG_KEPT_KINDS: readonly string[] = ["page.unpublished"];
export const LOG_ATTENTION_DAYS = 365;
// Plugin-written text in a log line (a failed step's error) is cut to this
// many characters when it is written. Working assumption: long enough for an
// error and its first lines of detail, short enough that a page of 200 lines
// stays readable.
export const LOG_TEXT_CAP = 2000;
export const LOG_PAGE = 200;

// Plugin-written text as the contract's wrapper, cut to LOG_TEXT_CAP, so the
// shell and MCP show it as data and never as the kernel's own words.
export function pluginText(text: string): { kind: "untrusted_text"; text: string; source: "plugin" } {
  return { kind: "untrusted_text", text: text.length > LOG_TEXT_CAP ? `${text.slice(0, LOG_TEXT_CAP)} [cut: ${text.length} characters in all]` : text, source: "plugin" };
}

export type LogLine = { id: string; at: string; kind: string; message: string; data: unknown };
export type LogPage = { log: LogLine[]; next: string | null };

// A page cursor is "<at>|<id>" of the last line of the page before.
export const isLogCursor = (s: string) => /^\d{4}-\d\d-\d\dT[\d:.]+Z\|[\w-]{1,64}$/.test(s);

// Newest first, one page at a time. `before` is the `next` of the previous
// page; `kinds` limits the page to those kinds. `next` is null on the last page.
export async function readPluginLog(env: KernelEnv, plugin: string, opts: { before?: string; limit?: number; kinds?: readonly string[] } = {}): Promise<LogPage> {
  const db = await database(env);
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? LOG_PAGE), 1), LOG_PAGE);
  const where = ["plugin = ?"];
  const args: unknown[] = [plugin];
  if (opts.before !== undefined) {
    const bar = opts.before.indexOf("|");
    const at = opts.before.slice(0, bar);
    where.push("(at < ? OR (at = ? AND id < ?))");
    args.push(at, at, opts.before.slice(bar + 1));
  }
  if (opts.kinds && opts.kinds.length > 0) {
    where.push(`kind IN (${opts.kinds.map(() => "?").join(", ")})`);
    args.push(...opts.kinds);
  }
  const rows = (
    await db
      .prepare(`SELECT * FROM plugin_log WHERE ${where.join(" AND ")} ORDER BY at DESC, id DESC LIMIT ?`)
      .bind(...args, limit + 1)
      .all<{ id: string; at: string; kind: string; message: string; data: string | null }>()
  ).results;
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    log: page.map((r) => ({ id: r.id, at: r.at, kind: r.kind, message: r.message, data: r.data === null ? null : JSON.parse(r.data) })),
    next: rows.length > limit && last ? `${last.at}|${last.id}` : null,
  };
}

// Deletes log lines past their retention, at most `limit` per run, like
// purgeExpired in identity.ts; the scheduled handler runs it every minute.
// Routine lines go first; the attention lines only after a year.
export const LOG_PRUNE_BATCH = 1000;
export async function prunePluginLog(env: KernelEnv, at: Date = new Date(), limit = LOG_PRUNE_BATCH): Promise<number> {
  const db = await database(env);
  const day = 86_400_000;
  const keep = [...LOG_ATTENTION_KINDS, ...LOG_KEPT_KINDS];
  const kept = LOG_KEPT_KINDS.map(() => "?").join(", ");
  const routine = await db
    .prepare(`DELETE FROM plugin_log WHERE id IN (SELECT id FROM plugin_log WHERE kind NOT IN (${keep.map(() => "?").join(", ")}) AND at <= ? LIMIT ?)`)
    .bind(...keep, new Date(at.getTime() - LOG_ROUTINE_DAYS * day).toISOString(), limit)
    .run();
  const left = limit - routine.meta.changes;
  if (left <= 0) return routine.meta.changes;
  const old = await db
    .prepare(`DELETE FROM plugin_log WHERE id IN (SELECT id FROM plugin_log WHERE kind NOT IN (${kept}) AND at <= ? LIMIT ?)`)
    .bind(...LOG_KEPT_KINDS, new Date(at.getTime() - LOG_ATTENTION_DAYS * day).toISOString(), left)
    .run();
  return routine.meta.changes + old.meta.changes;
}

// An echo: the event was not delivered back to a plugin whose own handler is
// on its chain. That is the no-echo rule working as meant (a handler that
// writes the contact it was told about), so it is a routine log line and the
// Owners are not told (issue #23).
export async function recordEcho(env: KernelEnv, plugin: string, data: Record<string, unknown> & { type: string }): Promise<void> {
  try {
    await pluginLog(env, plugin, "event.echo", `The event ${data.type} was not delivered back to plugin ${plugin}, whose own handler caused it.`, data);
  } catch (err) {
    console.error(`could not log an echo for ${plugin}: ${errorMessage(err)}`);
  }
}

// Records a cut chain (hop limit or rate limit) and tells the Owners, at most once per plugin every
// 10 minutes so a runaway plugin does not flood them.
export async function recordCut(env: KernelEnv, plugin: string, reason: string, data: Record<string, unknown>): Promise<void> {
  try {
    const db = await database(env);
    const since = new Date(Date.now() - 10 * 60_000).toISOString();
    const recent = await db.prepare("SELECT 1 FROM plugin_log WHERE plugin = ? AND kind = 'event.cut' AND at > ? LIMIT 1").bind(plugin, since).first();
    await pluginLog(env, plugin, "event.cut", reason, data);
    if (!recent) {
      await notifyTeam(env, "core", { title: `Stopped an event chain from plugin ${plugin}`, body: `${reason} Details are in the plugin's log.` });
    }
  } catch (err) {
    console.error(`could not record a cut event chain for ${plugin}: ${errorMessage(err)}`);
  }
}

// Stores and delivers one event. `causedBy` is the plugin whose call
// produced it (the emitter, or the plugin whose CRM write raised a core
// event); `cause` is set when that call ran inside a handler or in a workflow
// started from one. A cut event is stored but not delivered. `follows`: the
// result of the event this one follows (FOLLOW_ON_EVENTS), which settled the
// budget for both. `lineage`: given by the kernel for an event a send raised
// (issue #322); otherwise the cause's. `id`: the event's id when the caller
// minted it first (a form post, whose own writes are rooted at it, issue
// #323).
export async function emitEvent(env: KernelEnv, source: string, type: string, payload: unknown, causedBy: string | null, cause: Cause | null, follows?: EmitResult, lineage?: readonly string[], id?: string): Promise<EmitResult> {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) throw new EventInputError("payload must be an object");
  const text = JSON.stringify(payload);
  if (text.length > MAX_PAYLOAD) throw new EventInputError(`payload must be at most ${MAX_PAYLOAD} characters as JSON`);
  const db = await database(env);
  const eventId = id ?? crypto.randomUUID();
  const now = Date.now();
  const depth = cause ? cause.depth + 1 : 0;
  const chain = cause?.chain ?? [];
  let cut: string | undefined;
  if (depth >= MAX_HOPS) cut = `The event ${type} was ${depth} handler steps away from the event that started the chain; the limit is ${MAX_HOPS}. It was not delivered.`;
  if (!cut && follows?.cut) cut = `The event ${type} followed ${follows.eventId}, which was not delivered: ${follows.cut}`;
  if (!cut && causedBy && !follows) {
    const since = new Date(now - 60_000).toISOString();
    // Three budgets per plugin: core events of writes outside any chain,
    // core events of engagement with its emails (issue #309), and everything
    // else (its emits, and its writes inside a chain).
    // An event that follows another is not counted (FOLLOW_ON_EVENTS).
    const outside = source === "core" && depth === 0;
    const engagement = outside && type.startsWith("email.");
    const writes = outside && !engagement;
    const sql = engagement
      ? "SELECT COUNT(*) AS n FROM events WHERE caused_by = ? AND occurred_at > ? AND source = 'core' AND depth = 0 AND type LIKE 'email.%' AND status != 'cut'"
      : writes
        ? `SELECT COUNT(*) AS n FROM events WHERE caused_by = ? AND occurred_at > ? AND source = 'core' AND depth = 0 AND type NOT LIKE 'email.%' AND type NOT IN (${FOLLOW_ON_SQL})`
        : `SELECT COUNT(*) AS n FROM events WHERE caused_by = ? AND occurred_at > ? AND NOT (source = 'core' AND depth = 0) AND type NOT IN (${FOLLOW_ON_SQL})`;
    const { n } = (await db.prepare(sql).bind(causedBy, since).first<{ n: number }>())!;
    if (engagement) {
      const limit = LOW_PRIORITY_ENGAGEMENT.has(type) ? ENGAGEMENT_LOW_PRIORITY_LIMIT : ENGAGEMENT_EVENT_LIMIT_PER_MINUTE;
      if (n >= limit) cut = `Engagement with the emails of plugin ${causedBy} (clicks and provider reports) caused more than ${limit} events in a minute. The event ${type} was not delivered; the click or report itself was recorded.${limit === ENGAGEMENT_LOW_PRIORITY_LIMIT ? " Deliveries and opens give way first, so clicks and bounces still go." : ""}`;
    }
    if (writes && n >= WRITE_EVENT_LIMIT_PER_MINUTE) cut = `Plugin ${causedBy} made more than ${WRITE_EVENT_LIMIT_PER_MINUTE} CRM writes in a minute. The event ${type} was not delivered; the write itself was saved.`;
    if (!outside && n >= emitLimit(env)) cut = `Plugin ${causedBy} caused more than ${emitLimit(env)} events in a minute. The event ${type} was not delivered.`;
  }
  // A handler's own sends in this call (issue #322): the emails it sent
  // while handling the event are on the chain of what it raises next.
  let lin = [...(lineage ?? cause?.lineage ?? [])];
  if (cause && causedBy && lineage === undefined) {
    const own = (await db.prepare("SELECT item_id, contact_id FROM sends WHERE event_id = ? AND plugin = ?").bind(cause.eventId, causedBy).all<{ item_id: string; contact_id: string }>()).results;
    for (const s of own) lin = withPair(lin, s.item_id, s.contact_id);
  }
  await db
    .prepare("INSERT INTO events (id, type, source, payload, occurred_at, root_id, depth, chain, caused_by, status, lineage) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(eventId, type, source, text, new Date(now).toISOString(), cause?.rootId ?? eventId, depth, JSON.stringify(chain), causedBy, cut ? "cut" : "delivering", JSON.stringify(lin))
    .run();
  if (cut) {
    // The event a follower follows was already recorded and told.
    if (!follows?.cut) await recordCut(env, causedBy ?? source, cut, { eventId, type, depth, chain, rootId: cause?.rootId ?? eventId });
    return { eventId, delivered: false, cut };
  }
  // Nobody to deliver to: no EventWorkflow (its cost is per instance). A
  // plugin that lists the type but lacks its read scopes still counts, so
  // the run tells the Owners it is withheld (noticeWithheld).
  // An active flow with this trigger counts too (issue #307): the delivery
  // starts its runs, and a flow kind need not subscribe.
  if (type !== "crm.contact.deleted" && !(await anySubscriber(env, type)) && !(await anyFlowOn(env, type))) return { eventId, delivered: true };
  if (cause?.hold) cause.hold.push(eventId);
  else await env.EVENT_DELIVERY.create({ id: eventId, params: { eventId } });
  return { eventId, delivered: true };
}

// Issue #323: runs `work` on a holding cause, then starts every held
// delivery, also when `work` throws or returns early. A held event never
// stays undelivered: if the post's form.sent was never written, the send
// gate refuses any email it causes (sends.ts postRefuses). One failed start
// does not stop the others.
export async function releasingHeld<T>(env: KernelEnv, cause: Cause, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } finally {
    for (const eventId of cause.hold?.splice(0) ?? []) {
      try {
        await env.EVENT_DELIVERY.create({ id: eventId, params: { eventId } });
      } catch (err) {
        console.error(`event ${eventId}: its held delivery did not start: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

// Whether any installed plugin holding events.subscribe lists `type` in
// events.subscribes.
async function anySubscriber(env: KernelEnv, type: string): Promise<boolean> {
  return (await installedPlugins(env)).some((p) => (p.manifest.events?.subscribes ?? []).includes(type) && effectiveScopes(p.manifest.scopes).includes("events.subscribe"));
}

// Whether an active approval the kernel acts on itself has `type` as its
// frozen trigger: a flow (flows.ts) or an internal item (issue #367,
// internal.ts).
async function anyFlowOn(env: KernelEnv, type: string): Promise<boolean> {
  const db = await database(env);
  return !!(await db.prepare("SELECT 1 AS x FROM item_approvals WHERE state = 'active' AND (flow IS NOT NULL OR purpose = 'internal') AND json_extract(on_trigger, '$.event') = ? LIMIT 1").bind(type).first());
}

// Core events never fail the write that caused them; a failure is logged,
// and the answer is null.
export async function emitCoreEvent(env: KernelEnv, type: string, payload: Record<string, unknown>, causedBy: string | null, cause: Cause | null, follows?: EmitResult, lineage?: readonly string[]): Promise<EmitResult | null> {
  try {
    return await emitEvent(env, "core", type, payload, causedBy, cause, follows, lineage);
  } catch (err) {
    console.error(`core event ${type} was not emitted: ${errorMessage(err)}`);
    return null;
  }
}

// `causedBy`: the plugin whose call caused the event; for form.sent, the
// plugin whose page the form is on, which receives it with gate.publish
// alone (issue #276).
export type StoredEvent = { event: PluginEvent; rootId: string; depth: number; chain: string[]; causedBy: string | null; lineage: string[] };

export async function loadEvent(env: KernelEnv, eventId: string): Promise<StoredEvent | null> {
  const db = await database(env);
  const r = await db
    .prepare("SELECT * FROM events WHERE id = ? AND status = 'delivering'")
    .bind(eventId)
    .first<{ id: string; type: string; source: string; payload: string; occurred_at: string; root_id: string; depth: number; chain: string; caused_by: string | null; lineage: string }>();
  if (!r) return null;
  return {
    event: { eventId: r.id, type: r.type, source: r.source, occurredAt: r.occurred_at, payload: { kind: "untrusted_data", value: JSON.parse(r.payload), source: "event" } },
    rootId: r.root_id,
    depth: r.depth,
    chain: JSON.parse(r.chain) as string[],
    causedBy: r.caused_by,
    lineage: parseLineage(r.lineage),
  };
}

// The cause a handler for this event runs under: one more plugin on the chain.
export const causeForHandler = (ev: Pick<StoredEvent, "rootId" | "depth" | "chain" | "event" | "lineage">, plugin: string): Cause => ({ rootId: ev.rootId, depth: ev.depth, chain: [...ev.chain, plugin], eventId: ev.event.eventId, lineage: [...ev.lineage] });

// Installed plugins that subscribe to `type` and still hold what it needs:
// events.subscribe, and its read scopes (a core event's, or those its
// emitting plugin declares in readScopes, issue #12). This is the guarantee;
// the refusal at install (install.ts) only explains it early, and a plugin
// installed before its emitter declared the scopes is held to it here.
// Plugins in `chain` (whose handlers already ran on this chain) are left out:
// no echo. `causedBy`: the event's causing plugin; a core event's `own`
// scope (form.sent: gate.publish) is enough for that plugin alone.
export async function subscribersOf(env: KernelEnv, type: string, chain: readonly string[] = [], causedBy: string | null = null): Promise<string[]> {
  const installed = await installedPlugins(env);
  const needs = eventReadScopes(type, installed.map((p) => p.manifest));
  return installed.filter((p) => !chain.includes(p.name) && mayReceive(p.manifest, type, needs, causedBy)).map((p) => p.name);
}

// Whether this manifest subscribes to `type` and holds what it needs: the
// read scopes, or, for an event it caused itself, the core event's `own`.
const mayReceive = (m: Manifest, type: string, needs: readonly string[], causedBy: string | null): boolean => {
  const scopes = effectiveScopes(m.scopes);
  if (!scopes.includes("events.subscribe") || !(m.events?.subscribes ?? []).includes(type)) return false;
  return needs.every((s) => scopes.includes(s)) || (causedBy === m.name && holdsOwnScope(scopes, type));
};

// The check again at the moment of delivery (issue #177): the subscriber list
// is fixed at the find step, and an emitter or subscriber upgrade between
// then and the handler call must not let the event through. Also the check
// a send under an item with a trigger makes (sends.ts).
export async function mayReceiveNow(env: KernelEnv, m: Manifest, type: string, causedBy: string | null): Promise<boolean> {
  const installed = await installedPlugins(env);
  return mayReceive(m, type, eventReadScopes(type, installed.map((p) => p.manifest)), causedBy);
}

// Installed plugins that subscribe to `type` and hold events.subscribe but
// lack its read scopes are told about once (issue #177): one notice to the
// Owners names the plugins not yet named for this event type, and each gets
// a log line, which is also the record that it was told. This is how
// subscribers of a form event installed before it needed crm.contacts.read
// learn that they stopped receiving it.
export async function noticeWithheld(env: KernelEnv, type: string): Promise<void> {
  try {
    const installed = await installedPlugins(env);
    const needs = eventReadScopes(type, installed.map((p) => p.manifest));
    if (needs.length === 0) return;
    const db = await database(env);
    const fresh: { name: string; missing: string[] }[] = [];
    for (const p of installed) {
      const scopes = effectiveScopes(p.manifest.scopes);
      if (!scopes.includes("events.subscribe") || !(p.manifest.events?.subscribes ?? []).includes(type)) continue;
      const missing = needs.filter((s) => !scopes.includes(s));
      // Holding the `own` scope (form.sent: gate.publish), it still gets the
      // events it causes: not withheld (issue #276).
      if (missing.length === 0 || holdsOwnScope(scopes, type)) continue;
      const told = await db.prepare("SELECT 1 FROM plugin_log WHERE plugin = ? AND kind = 'event.withheld' AND instr(message, ?) > 0 LIMIT 1").bind(p.name, `event ${type} `).first();
      if (told) continue;
      fresh.push({ name: p.name, missing });
    }
    if (fresh.length === 0) return;
    await notifyTeam(env, "core", {
      title: `Some plugins no longer receive the event ${type}`,
      body: `The event ${type} carries contact details, so a plugin needs the scope it requires to receive it. Not receiving it now: ${fresh.map((f) => `${f.name} (lacks ${f.missing.join(", ")})`).join("; ")}. Upgrade the plugin with that scope, through a sign-off, to receive it again.`,
    });
    // The log line is the record that they were told, so it is written only
    // after the notice went out: a failed notice is tried again at the next
    // delivery.
    for (const f of fresh) await pluginLog(env, f.name, "event.withheld", `The event ${type} is not delivered to plugin ${f.name}, which lacks ${f.missing.join(", ")}.`, { type, missing: f.missing });
  } catch (err) {
    console.error(`could not record withheld event ${type}: ${errorMessage(err)}`);
  }
}
