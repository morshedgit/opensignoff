// The event bus (pillar 3). A plugin emits an event (EVENTS.emit, only types
// its manifest lists) or the core emits one (crm.*). The event is stored in
// D1 and one EventWorkflow instance per event delivers it to every
// subscriber's `events` handler, with retries. Delivery is at least once.
//
// "Plugin events trigger workflows": a subscriber's handler can start one of
// its own manifest workflows with WORKFLOWS.start.
import type { PluginEvent } from "../../contract/v0/types.ts";
import { CORE_EVENTS, effectiveScopes } from "../../contract/v0/validate.ts";
import { errorMessage, type KernelEnv } from "./env.ts";
import { installedPlugins } from "./registry.ts";
import { database } from "./schema.ts";

export class EventInputError extends Error {}

export type EventParams = { eventId: string };

const MAX_PAYLOAD = 64 * 1024;

export async function emitEvent(env: KernelEnv, source: string, type: string, payload: unknown): Promise<{ eventId: string }> {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) throw new EventInputError("payload must be an object");
  const text = JSON.stringify(payload);
  if (text.length > MAX_PAYLOAD) throw new EventInputError(`payload must be at most ${MAX_PAYLOAD} characters as JSON`);
  const db = await database(env);
  const eventId = crypto.randomUUID();
  await db.prepare("INSERT INTO events (id, type, source, payload, occurred_at) VALUES (?, ?, ?, ?, ?)").bind(eventId, type, source, text, new Date().toISOString()).run();
  await env.EVENT_DELIVERY.create({ id: eventId, params: { eventId } });
  return { eventId };
}

// Core events never fail the write that caused them; a failure is logged.
export async function emitCoreEvent(env: KernelEnv, type: string, payload: Record<string, unknown>): Promise<void> {
  try {
    await emitEvent(env, "core", type, payload);
  } catch (err) {
    console.error(`core event ${type} was not emitted: ${errorMessage(err)}`);
  }
}

export async function loadEvent(env: KernelEnv, eventId: string): Promise<PluginEvent | null> {
  const db = await database(env);
  const r = await db.prepare("SELECT * FROM events WHERE id = ?").bind(eventId).first<{ id: string; type: string; source: string; payload: string; occurred_at: string }>();
  if (!r) return null;
  return { eventId: r.id, type: r.type, source: r.source, occurredAt: r.occurred_at, payload: { kind: "untrusted_data", value: JSON.parse(r.payload), source: "event" } };
}

// Installed plugins that subscribe to `type` and still hold what it needs:
// events.subscribe, and for a core event its read scope.
export async function subscribersOf(env: KernelEnv, type: string): Promise<string[]> {
  const core = CORE_EVENTS.find((e) => e.type === type);
  return (await installedPlugins(env))
    .filter((p) => {
      const scopes = effectiveScopes(p.manifest.scopes);
      if (!scopes.includes("events.subscribe")) return false;
      if (!(p.manifest.events?.subscribes ?? []).includes(type)) return false;
      return !core || scopes.includes(core.requires);
    })
    .map((p) => p.name);
}
