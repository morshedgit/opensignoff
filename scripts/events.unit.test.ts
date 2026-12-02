// Pure Node unit test of event subscriber selection (worker/kernel/events.ts)
// on the node:sqlite stand-in for D1. The validator already refuses to
// install a subscriber that lacks what an event needs; this checks the
// kernel's own check at delivery time, which does not rely on it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { subscribersOf } from "../worker/kernel/events.ts";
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
