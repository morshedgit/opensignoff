// Pure Node unit test of event subscriber selection (worker/kernel/events.ts)
// on the node:sqlite stand-in for D1. The validator already refuses to
// install a subscriber that lacks what an event needs; this checks the
// kernel's own check at delivery time, which does not rely on it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EMIT_LIMIT_PER_MINUTE, emitEvent, subscribersOf, WRITE_EVENT_LIMIT_PER_MINUTE, type Cause } from "../worker/kernel/events.ts";
import { register } from "../worker/kernel/registry.ts";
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
