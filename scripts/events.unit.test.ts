// Pure Node unit test of event subscriber selection (worker/kernel/events.ts)
// on the node:sqlite stand-in for D1. The validator already refuses to
// install a subscriber that lacks what an event needs; this checks the
// kernel's own check at delivery time, which does not rely on it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EMIT_LIMIT_PER_MINUTE, emitEvent, mayReceiveNow, noticeWithheld, subscribersOf, WRITE_EVENT_LIMIT_PER_MINUTE, type Cause } from "../worker/kernel/events.ts";
import { register } from "../worker/kernel/registry.ts";
import { database } from "../worker/kernel/schema.ts";
import { fakeD1 } from "./fake-d1.ts";

const manifest = (name: string, scopes: string[], subscribes: string[]) =>
  ({ contractVersion: "0.1", name, displayName: name, version: "1.0.0", scopes, actions: [], events: { subscribes } }) as any;

test("subscribersOf: only plugins that subscribe, hold events.subscribe and, for a core event, its read scope", async () => {
  const env = { DB: fakeD1() } as any;
  const now = new Date().toISOString();
  await register(env, manifest("reader", ["events.subscribe", "crm.contacts.read"], ["crm.contact.created", "em.ping"]), now);
  await register(env, manifest("writer", ["events.subscribe", "crm.contacts.write"], ["crm.contact.created"]), now);
  await register(env, manifest("noread", ["events.subscribe"], ["crm.contact.created", "em.ping"]), now);
  await register(env, manifest("nosub", ["crm.contacts.read"], ["crm.contact.created", "em.ping"]), now);
  await register(env, manifest("other", ["events.subscribe"], ["em.pong"]), now);
  assert.deepEqual(await subscribersOf(env, "crm.contact.created"), ["reader", "writer"], "write implies read; no read scope, no core event");
  assert.deepEqual(await subscribersOf(env, "em.ping"), ["noread", "reader"]);
  assert.deepEqual(await subscribersOf(env, "em.none"), []);
  assert.deepEqual(await subscribersOf(env, "em.ping", ["reader"]), ["noread"], "no echo: a plugin on the chain is left out");
});

// Issue #12: a 0.3 emitter's readScopes hold every subscriber, 0.1 ones
// included, at delivery; events that declare none reach every subscriber.
test("subscribersOf: a plugin event declaring readScopes skips subscribers without them", async () => {
  const env = { DB: fakeD1() } as any;
  const now = new Date().toISOString();
  const emitter = { contractVersion: "0.3", name: "em", displayName: "em", version: "1.0.0", scopes: ["events.emit"], actions: [], events: { emits: [{ type: "em.ping", description: "x", readScopes: ["crm.contacts.read"] }, { type: "em.open", description: "y" }] } };
  await register(env, emitter as any, now);
  await register(env, manifest("old", ["events.subscribe"], ["em.ping", "em.open"]), now);
  await register(env, manifest("reader", ["events.subscribe", "crm.contacts.read"], ["em.ping", "em.open"]), now);
  assert.deepEqual(await subscribersOf(env, "em.ping"), ["reader"], "a 0.1 subscriber without the scope is skipped");
  assert.deepEqual(await subscribersOf(env, "em.open"), ["old", "reader"], "an event without readScopes reaches both");
});

// Issue #23: two rate budgets per plugin. Core events of CRM writes outside
// any chain (depth 0, an import) have their own, larger budget; the plugin's
// own emits and its writes inside a chain keep EMIT_LIMIT_PER_MINUTE.
test("emitEvent: core events of writes outside a chain have their own budget; emits and chained writes keep the plugin limit", async () => {
  const created: string[] = [];
  const env = { DB: fakeD1(), EVENT_DELIVERY: { create: async (o: { id: string }) => void created.push(o.id) } } as any;
  const chain: Cause = { rootId: "root-1", depth: 0, chain: ["other"] };

  // An import: WRITE_EVENT_LIMIT_PER_MINUTE core events, all delivered.
  for (let i = 0; i < WRITE_EVENT_LIMIT_PER_MINUTE; i++) {
    const r = await emitEvent(env, "core", "crm.contact.created", { i }, "imp", null);
    assert.equal(r.delivered, true, `write event ${i}`);
  }
  const over = await emitEvent(env, "core", "crm.contact.created", { i: "over" }, "imp", null);
  assert.equal(over.delivered, false);
  assert.match(over.cut!, /CRM writes of plugin imp caused more than 1000 events in a minute/);

  // The same plugin's own emits are on the other budget, untouched by the import.
  for (let i = 0; i < EMIT_LIMIT_PER_MINUTE; i++) assert.equal((await emitEvent(env, "imp", "imp.ping", { i }, "imp", null)).delivered, true, `emit ${i}`);
  const emitOver = await emitEvent(env, "imp", "imp.ping", {}, "imp", null);
  assert.match(emitOver.cut!, /caused more than 60 events in a minute/);

  // A write inside a chain (a handler's write) counts on the plugin budget.
  for (let i = 0; i < EMIT_LIMIT_PER_MINUTE; i++) assert.equal((await emitEvent(env, "core", "crm.contact.updated", { i }, "handler", chain)).delivered, true);
  const chained = await emitEvent(env, "core", "crm.contact.updated", {}, "handler", chain);
  assert.match(chained.cut!, /Plugin handler caused more than 60 events in a minute/);
  assert.equal(created.length, WRITE_EVENT_LIMIT_PER_MINUTE + 2 * EMIT_LIMIT_PER_MINUTE);
});

// Issue #177: the event of a public form carries what the visitor typed, so
// it needs crm.contacts.read whatever its emitter declares; an installed
// subscriber without it is held back, told about once, and rechecked at the
// moment of delivery.
const formEmitter = (readScopes?: string[]) =>
  ({
    contractVersion: "0.3",
    name: "pg",
    displayName: "pg",
    version: "1.0.0",
    scopes: ["events.emit", "forms.collect"],
    actions: [],
    events: { emits: [{ type: "pg.lead", description: "A lead.", ...(readScopes ? { readScopes } : {}) }] },
    public: { forms: [{ id: "lead", event: "pg.lead" }] },
  }) as any;

test("a public form's event needs crm.contacts.read: subscribersOf skips others, mayReceiveNow rechecks", async () => {
  const env = { DB: fakeD1() } as any;
  const now = new Date().toISOString();
  await register(env, formEmitter(), now);
  await register(env, manifest("old", ["events.subscribe"], ["pg.lead"]), now);
  await register(env, manifest("reader", ["events.subscribe", "crm.contacts.write"], ["pg.lead"]), now);
  assert.deepEqual(await subscribersOf(env, "pg.lead"), ["reader"]);
  const old = manifest("old", ["events.subscribe"], ["pg.lead"]);
  assert.equal(await mayReceiveNow(env, old, "pg.lead"), false);
  assert.equal(await mayReceiveNow(env, manifest("reader", ["events.subscribe", "crm.contacts.write"], ["pg.lead"]), "pg.lead"), true);
  // An emitter upgrade between the find step and delivery decides at delivery.
  const plain = { ...formEmitter(), public: { forms: [] } };
  await register(env, plain, now);
  assert.equal(await mayReceiveNow(env, old, "pg.lead"), true, "no form, nothing declared: open");
  await register(env, { ...plain, events: { emits: [{ type: "pg.lead", description: "x", readScopes: ["crm.contacts.read"] }] } }, now);
  assert.equal(await mayReceiveNow(env, old, "pg.lead"), false, "the emitter now declares it");
});

test("noticeWithheld: one Owner notice and one log line per affected plugin, once", async () => {
  const env = { DB: fakeD1() } as any;
  const now = new Date().toISOString();
  const db = await database(env);
  await db.prepare("INSERT INTO users (id, email, name, role, pw_hash, pw_salt, pw_iterations, created_at) VALUES ('u1', 'o@example.com', 'O', 'owner', 'x', 'y', 1, ?)").bind(now).run();
  await register(env, formEmitter(), now);
  await register(env, manifest("old", ["events.subscribe"], ["pg.lead"]), now);
  await register(env, manifest("reader", ["events.subscribe", "crm.contacts.read"], ["pg.lead"]), now);
  const notes = async () => (await db.prepare("SELECT title, body FROM notifications").all<{ title: string; body: string }>()).results;
  await noticeWithheld(env, "pg.lead");
  await noticeWithheld(env, "pg.lead");
  const first = await notes();
  assert.equal(first.length, 1, "told once");
  assert.match(first[0].body, /old \(lacks crm\.contacts\.read\)/);
  assert.doesNotMatch(first[0].body, /reader/);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM plugin_log WHERE kind = 'event.withheld' AND plugin = 'old'").first<{ n: number }>())!.n, 1);
  await register(env, manifest("late", ["events.subscribe"], ["pg.lead"]), now);
  await noticeWithheld(env, "pg.lead");
  const second = await notes();
  assert.equal(second.length, 2, "a plugin not yet named gets its own notice");
  const lateNote = second.find((n) => /late/.test(n.body))!;
  assert.doesNotMatch(lateNote.body, /old/);
});
