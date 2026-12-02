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
// kernel carries a causation chain (`Cause`) on every stub it hands to a
// handler, and to every workflow step started from one, and applies three
// rules (docs/kernel.md section 12):
//   1. hop limit: an event MAX_HOPS or more handler hops from the first
//      event of its chain is not delivered;
//   2. no echo: an event is never delivered to a plugin whose handler is
//      already on its chain;
//   3. rate limit: a plugin may cause at most EMIT_LIMIT_PER_MINUTE events a
//      minute (its own emits and the core events of its CRM writes).
// A cut event is stored with status "cut", written to the plugin's log, and
// the Owners are told (at most once per plugin every 10 minutes).
import type { PluginEvent } from "../../contract/v0/types.ts";
import { CORE_EVENTS, effectiveScopes } from "../../contract/v0/validate.ts";
import { errorMessage, testMode, type KernelEnv } from "./env.ts";
import { notifyTeam } from "./team.ts";
import { installedPlugins } from "./registry.ts";
import { database } from "./schema.ts";

export class EventInputError extends Error {}

export type EventParams = { eventId: string };

// What caused a handler call or a workflow step, when an event did.
// `chain` lists the plugins whose handlers are on the path, oldest first.
export type Cause = { rootId: string; depth: number; chain: string[] };

// Five hops: enough for a check-in that emits an event, a subscriber that
// writes the contact, and a few more plugins reacting, while bounding the
// work one event can cause. With the no-echo rule a loop between n plugins
// stops after n hops anyway; this limit bounds chains through many plugins.
export const MAX_HOPS = 5;
// A walk-in salon or a small shop causes a few events a minute. 60 leaves
// room for bursts (an import of a few dozen contacts) and stops a runaway
// plugin within a minute.
export const EMIT_LIMIT_PER_MINUTE = 60;

const MAX_PAYLOAD = 64 * 1024;

export type EmitResult = { eventId: string; delivered: boolean; cut?: string };

function emitLimit(env: KernelEnv): number {
  // Test-only override, so a test does not need 60 emits.
  if (testMode(env) && env.TEST_EMIT_LIMIT) return Number(env.TEST_EMIT_LIMIT);
  return EMIT_LIMIT_PER_MINUTE;
}

export async function pluginLog(env: KernelEnv, plugin: string, kind: string, message: string, data?: unknown): Promise<void> {
  const db = await database(env);
  await db
    .prepare("INSERT INTO plugin_log (id, plugin, at, kind, message, data) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), plugin, new Date().toISOString(), kind, message, data === undefined ? null : JSON.stringify(data))
    .run();
}

export async function readPluginLog(env: KernelEnv, plugin: string): Promise<{ at: string; kind: string; message: string; data: unknown }[]> {
  const db = await database(env);
  const rows = (await db.prepare("SELECT * FROM plugin_log WHERE plugin = ? ORDER BY at DESC, id LIMIT 200").bind(plugin).all<{ at: string; kind: string; message: string; data: string | null }>()).results;
  return rows.map((r) => ({ at: r.at, kind: r.kind, message: r.message, data: r.data === null ? null : JSON.parse(r.data) }));
}

// Records a cut chain and tells the Owners, at most once per plugin every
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
// started from one. A cut event is stored but not delivered.
export async function emitEvent(env: KernelEnv, source: string, type: string, payload: unknown, causedBy: string | null, cause: Cause | null): Promise<EmitResult> {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) throw new EventInputError("payload must be an object");
  const text = JSON.stringify(payload);
  if (text.length > MAX_PAYLOAD) throw new EventInputError(`payload must be at most ${MAX_PAYLOAD} characters as JSON`);
  const db = await database(env);
  const eventId = crypto.randomUUID();
  const now = Date.now();
  const depth = cause ? cause.depth + 1 : 0;
  const chain = cause?.chain ?? [];
  let cut: string | undefined;
  if (depth >= MAX_HOPS) cut = `The event ${type} was ${depth} handler steps away from the event that started the chain; the limit is ${MAX_HOPS}. It was not delivered.`;
  if (!cut && causedBy) {
    const since = new Date(now - 60_000).toISOString();
    const { n } = (await db.prepare("SELECT COUNT(*) AS n FROM events WHERE caused_by = ? AND occurred_at > ?").bind(causedBy, since).first<{ n: number }>())!;
    if (n >= emitLimit(env)) cut = `Plugin ${causedBy} caused more than ${emitLimit(env)} events in a minute. The event ${type} was not delivered.`;
  }
  await db
    .prepare("INSERT INTO events (id, type, source, payload, occurred_at, root_id, depth, chain, caused_by, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(eventId, type, source, text, new Date(now).toISOString(), cause?.rootId ?? eventId, depth, JSON.stringify(chain), causedBy, cut ? "cut" : "delivering")
    .run();
  if (cut) {
    await recordCut(env, causedBy ?? source, cut, { eventId, type, depth, chain, rootId: cause?.rootId ?? eventId });
    return { eventId, delivered: false, cut };
  }
  await env.EVENT_DELIVERY.create({ id: eventId, params: { eventId } });
  return { eventId, delivered: true };
}

// Core events never fail the write that caused them; a failure is logged.
export async function emitCoreEvent(env: KernelEnv, type: string, payload: Record<string, unknown>, causedBy: string | null, cause: Cause | null): Promise<void> {
  try {
    await emitEvent(env, "core", type, payload, causedBy, cause);
  } catch (err) {
    console.error(`core event ${type} was not emitted: ${errorMessage(err)}`);
  }
}

export type StoredEvent = { event: PluginEvent; rootId: string; depth: number; chain: string[] };

export async function loadEvent(env: KernelEnv, eventId: string): Promise<StoredEvent | null> {
  const db = await database(env);
  const r = await db
    .prepare("SELECT * FROM events WHERE id = ? AND status = 'delivering'")
    .bind(eventId)
    .first<{ id: string; type: string; source: string; payload: string; occurred_at: string; root_id: string; depth: number; chain: string }>();
  if (!r) return null;
  return {
    event: { eventId: r.id, type: r.type, source: r.source, occurredAt: r.occurred_at, payload: { kind: "untrusted_data", value: JSON.parse(r.payload), source: "event" } },
    rootId: r.root_id,
    depth: r.depth,
    chain: JSON.parse(r.chain) as string[],
  };
}

// The cause a handler for this event runs under: one more plugin on the chain.
export const causeForHandler = (ev: Pick<StoredEvent, "rootId" | "depth" | "chain">, plugin: string): Cause => ({ rootId: ev.rootId, depth: ev.depth, chain: [...ev.chain, plugin] });

// Installed plugins that subscribe to `type` and still hold what it needs:
// events.subscribe, and for a core event its read scope. Plugins in `chain`
// (whose handlers already ran on this chain) are left out: no echo.
export async function subscribersOf(env: KernelEnv, type: string, chain: readonly string[] = []): Promise<string[]> {
  const core = CORE_EVENTS.find((e) => e.type === type);
  return (await installedPlugins(env))
    .filter((p) => {
      if (chain.includes(p.name)) return false;
      const scopes = effectiveScopes(p.manifest.scopes);
      if (!scopes.includes("events.subscribe")) return false;
      if (!(p.manifest.events?.subscribes ?? []).includes(type)) return false;
      return !core || scopes.includes(core.requires);
    })
    .map((p) => p.name);
}
