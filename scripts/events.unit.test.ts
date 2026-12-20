// Pure Node unit test of event subscriber selection (worker/kernel/events.ts)
// on the node:sqlite stand-in for D1. The validator already refuses to
// install a subscriber that lacks what an event needs; this checks the
// kernel's own check at delivery time, which does not rely on it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EMIT_LIMIT_PER_MINUTE, ENGAGEMENT_EVENT_LIMIT_PER_MINUTE, LOG_ATTENTION_KINDS, ENGAGEMENT_LOW_PRIORITY_LIMIT, emitEvent, FAILING_KINDS, LINEAGE_MAX, lineageRefusal, MAX_HOPS, withPair, FAILING_WINDOW_MS, failingPlugins, mayReceiveNow, noticeWithheld, releasingHeld, subscribersOf, WRITE_EVENT_LIMIT_PER_MINUTE, type Cause } from "../worker/kernel/events.ts";
import { installedPlugins, register } from "../worker/kernel/registry.ts";
import { database } from "../worker/kernel/schema.ts";
import { fakeD1 } from "./fake-d1.ts";

// Issue #322: a pair already on the lineage is a cycle; a full lineage is a
// runaway; anything else is allowed.
test("lineageRefusal: a cycle, a runaway at LINEAGE_MAX pairs, otherwise allowed", () => {
  assert.ok(LINEAGE_MAX >= MAX_HOPS);
  assert.equal(lineageRefusal([], "i1", "c1"), null);
  assert.equal(lineageRefusal(withPair([], "i1", "c1"), "i1", "c1"), "cycle");
  assert.equal(lineageRefusal(withPair([], "i1", "c1"), "i2", "c1"), null);
  const full = Array.from({ length: LINEAGE_MAX }, (_, i) => `i${i}|c1`);
  assert.equal(lineageRefusal(full.slice(1), "x", "c1"), null);
  assert.equal(lineageRefusal(full, "x", "c1"), "runaway");
  assert.equal(lineageRefusal(full, "i0", "c1"), "cycle");
});

const manifest = (name: string, scopes: string[], subscribes: string[]) =>
  ({ name, displayName: name, version: "1.0.0", scopes, actions: [], events: { subscribes } }) as any;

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
  const emitter = { name: "em", displayName: "em", version: "1.0.0", scopes: ["events.emit"], actions: [], events: { emits: [{ type: "em.ping", description: "x", readScopes: ["crm.contacts.read"] }, { type: "em.open", description: "y" }] } };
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
  const chain: Cause = { rootId: "root-1", depth: 0, chain: ["other"], eventId: "root-1", lineage: [] };
  // An event nobody subscribes to starts no EventWorkflow (issue #308).
  assert.equal((await emitEvent(env, "core", "crm.contact.created", {}, null, null)).delivered, true);
  assert.equal(created.length, 0, "no subscriber, no EventWorkflow");
  await register(env, manifest("sub", ["events.subscribe", "crm.contacts.read"], ["crm.contact.created", "crm.contact.updated", "imp.ping"]), new Date().toISOString());

  // An import: WRITE_EVENT_LIMIT_PER_MINUTE core events, all delivered.
  for (let i = 0; i < WRITE_EVENT_LIMIT_PER_MINUTE; i++) {
    const r = await emitEvent(env, "core", "crm.contact.created", { i }, "imp", null);
    assert.equal(r.delivered, true, `write event ${i}`);
  }
  const over = await emitEvent(env, "core", "crm.contact.created", { i: "over" }, "imp", null);
  assert.equal(over.delivered, false);
  assert.match(over.cut!, /Plugin imp made more than 1000 CRM writes in a minute/);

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

// Issue #309: engagement with a plugin's emails has its own budget, so a
// campaign's provider reports cannot cut its contact events; deliveries and
// opens give way first, so clicks and bounces still go.
test("emitEvent: a 1,000-email run with deliveries and opens cuts neither the plugin's contact events nor its clicks", async () => {
  let created = 0;
  const env = { DB: fakeD1(), EVENT_DELIVERY: { create: async () => void created++ } } as any;
  // A subscriber, so every event that goes starts its delivery.
  await register(env, manifest("sub", ["events.subscribe", "crm.contacts.read"], ["crm.contact.updated", "email.delivered", "email.opened", "email.clicked", "email.bounced"]), new Date().toISOString());
  const went: Record<string, number> = {};
  const cutBy: Record<string, number> = {};
  const emit = async (type: string, i: number) => {
    const r = await emitEvent(env, "core", type, { sendId: `s${i}` }, "mail", null);
    (r.delivered ? went : cutBy)[type] = ((r.delivered ? went : cutBy)[type] ?? 0) + 1;
    return r;
  };
  let openCut: string | undefined;
  for (let i = 0; i < 1000; i++) {
    await emit("email.delivered", i);
    const o = await emit("email.opened", i);
    openCut ??= o.cut;
    await emit("crm.contact.updated", i);
    await emit("email.clicked", i);
  }
  assert.equal(went["crm.contact.updated"], 1000, "every contact event went");
  assert.equal(went["email.clicked"], 1000, "every click went");
  const low = (went["email.delivered"] ?? 0) + (went["email.opened"] ?? 0);
  assert.ok(low > 0 && low < ENGAGEMENT_LOW_PRIORITY_LIMIT, "deliveries and opens go while engagement is under their share");
  assert.ok((cutBy["email.opened"] ?? 0) + (cutBy["email.delivered"] ?? 0) > 0);
  assert.match(openCut!, /Deliveries and opens give way first/);
  // A bounce still goes; past the whole budget, clicks are cut too.
  assert.equal((await emit("email.bounced", 0)).delivered, true);
  for (let i = low + 1000 + 1; i < ENGAGEMENT_EVENT_LIMIT_PER_MINUTE; i++) assert.equal((await emit("email.clicked", i)).delivered, true);
  assert.equal((await emit("email.clicked", -1)).delivered, false);
  assert.equal(created, 1000 + ENGAGEMENT_EVENT_LIMIT_PER_MINUTE);
});

// Issue #177: an event that needs crm.contacts.read is rechecked at the
// moment of delivery, and an installed subscriber without it is told once.
const formEmitter = (readScopes: string[] = ["crm.contacts.read"]) =>
  ({ name: "pg", displayName: "pg", version: "1.0.0", scopes: ["events.emit"], actions: [], events: { emits: [{ type: "pg.lead", description: "A lead.", readScopes }] } }) as any;

test("mayReceiveNow rechecks the emitter's read scopes at delivery", async () => {
  const env = { DB: fakeD1() } as any;
  const now = new Date().toISOString();
  await register(env, formEmitter(), now);
  const old = manifest("old", ["events.subscribe"], ["pg.lead"]);
  assert.equal(await mayReceiveNow(env, old, "pg.lead", "pg"), false);
  assert.equal(await mayReceiveNow(env, manifest("reader", ["events.subscribe", "crm.contacts.write"], ["pg.lead"]), "pg.lead", "pg"), true);
  // An emitter upgrade between the find step and delivery decides at delivery.
  await register(env, formEmitter([]), now);
  assert.equal(await mayReceiveNow(env, old, "pg.lead", "pg"), true, "nothing declared: open");
});

test("noticeWithheld: one Owner notice and one log line per affected plugin, once", async () => {
  const env = { DB: fakeD1() } as any;
  const now = new Date().toISOString();
  const db = await database(env);
  await db.prepare("INSERT INTO users (id, email, name, role, pw_hash, pw_salt, pw_iterations, created_at, joined_at) VALUES ('u1', 'o@example.com', 'O', 'owner', 'x', 'y', 1, ?, ?)").bind(now, now).run();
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

// Issue #276: form.sent reaches every subscriber holding forms.read and
// crm.contacts.read, and the plugin whose page it is (causedBy) with
// gate.publish alone; a gate.publish-only subscriber is not told it is
// withheld, since it still gets its own pages' posts.
test("form.sent: forms.read with crm.contacts.read, or the page's own plugin with gate.publish", async () => {
  const env = { DB: fakeD1() } as any;
  const now = new Date().toISOString();
  const db = await database(env);
  await db.prepare("INSERT INTO users (id, email, name, role, pw_hash, pw_salt, pw_iterations, created_at, joined_at) VALUES ('u1', 'o@example.com', 'O', 'owner', 'x', 'y', 1, ?, ?)").bind(now, now).run();
  await register(env, manifest("pages", ["events.subscribe", "gate.publish"], ["form.sent"]), now);
  await register(env, manifest("other-pages", ["events.subscribe", "gate.publish"], ["form.sent"]), now);
  await register(env, manifest("auto", ["events.subscribe", "forms.read", "crm.contacts.read"], ["form.sent"]), now);
  await register(env, manifest("half", ["events.subscribe", "forms.read"], ["form.sent"]), now);
  await register(env, manifest("deaf", ["forms.read", "crm.contacts.read"], ["form.sent"]), now);
  assert.deepEqual(await subscribersOf(env, "form.sent", [], "pages"), ["auto", "pages"], "another plugin's page reaches only forms.read holders");
  assert.deepEqual(await subscribersOf(env, "form.sent", [], "other-pages"), ["auto", "other-pages"]);
  assert.deepEqual(await subscribersOf(env, "form.sent", [], null), ["auto"]);
  const pages = manifest("pages", ["events.subscribe", "gate.publish"], ["form.sent"]);
  assert.equal(await mayReceiveNow(env, pages, "form.sent", "pages"), true);
  assert.equal(await mayReceiveNow(env, pages, "form.sent", "other-pages"), false, "the recheck at delivery keeps the same rule");
  await noticeWithheld(env, "form.sent");
  const body = (await db.prepare("SELECT body FROM notifications").all<{ body: string }>()).results.map((n) => n.body).join("\n");
  assert.match(body, /half \(lacks crm\.contacts\.read\)/);
  assert.doesNotMatch(body, /pages/, "a publisher is not withheld");
});

// Issue #270: the Plugins grid's "Failing" badge, and the icon's content
// type in the plugin list.
test("failingPlugins: a failed run or approved action in the last day; registry keeps the icon type", async () => {
  const env = { DB: fakeD1() } as any;
  const now = Date.parse("2026-12-10T12:00:00Z");
  const db = await database(env);
  const line = (plugin: string, kind: string, at: number) => db.prepare("INSERT INTO plugin_log (id, plugin, at, kind, message) VALUES (?, ?, ?, ?, 'x')").bind(crypto.randomUUID(), plugin, new Date(at).toISOString(), kind).run();
  await line("wf", "workflow.failed", now - 60_000);
  await line("ap", "approval.failed", now - FAILING_WINDOW_MS + 60_000);
  await line("old", "workflow.failed", now - FAILING_WINDOW_MS - 60_000);
  await line("cut", "event.cut", now - 60_000);
  assert.deepEqual([...(await failingPlugins(env, now))].sort(), ["ap", "wf"]);
  assert.deepEqual([...FAILING_KINDS], ["workflow.failed", "approval.failed", "event.failed", "cron.failed", "approval.handler_failed", "flow.failed", "flow.start_failed"]);
  // Issue #427: every failing kind is also an attention kind.
  for (const k of FAILING_KINDS) assert.ok((LOG_ATTENTION_KINDS as readonly string[]).includes(k), k);

  await register(env, manifest("with-icon", [], []), new Date(now).toISOString(), "image/svg+xml");
  await register(env, manifest("plain", [], []), new Date(now).toISOString());
  assert.deepEqual((await installedPlugins(env)).map((p) => [p.name, p.icon]), [["plain", null], ["with-icon", "image/svg+xml"]]);
  // An upgrade without the icon clears it.
  await register(env, manifest("with-icon", [], []), new Date(now).toISOString(), null);
  assert.equal((await installedPlugins(env)).find((p) => p.name === "with-icon")!.icon, null);
});

// Issue #323: a form post's own events (its tags, its keep rules, its
// timeline entry) are stored at once but their deliveries are held until
// the post's form.sent is written, so nothing that reacts to them checks the
// post before it is recorded. They sit at depth 0, rooted at the post.
test("emitEvent: a cause with hold stores the event at depth 0 and holds its delivery for the caller", async () => {
  const created: string[] = [];
  const env = { DB: fakeD1(), EVENT_DELIVERY: { create: async (o: { id: string }) => void created.push(o.id) } } as any;
  await register(env, manifest("sub", ["events.subscribe", "crm.contacts.read"], ["crm.contact.tagged"]), new Date().toISOString());
  const post: Cause = { rootId: "post-1", depth: -1, chain: [], eventId: "post-1", hold: [] };
  const r = await emitEvent(env, "core", "crm.contact.tagged", { contactId: "c1", tags: ["t"], by: "core" }, "core", post);
  assert.equal(r.delivered, true);
  assert.deepEqual(created, [], "no delivery started before the post is written");
  assert.deepEqual(post.hold, [r.eventId]);
  const db = await database(env);
  const row = (await db.prepare("SELECT root_id, depth FROM events WHERE id = ?").bind(r.eventId).first()) as { root_id: string; depth: number };
  assert.deepEqual({ ...row }, { root_id: "post-1", depth: 0 });
  // Without hold, the same event's delivery starts at once.
  const now = await emitEvent(env, "core", "crm.contact.tagged", { contactId: "c1", tags: ["u"], by: "core" }, "core", null);
  assert.deepEqual(created, [now.eventId]);
});

// Issue #323: held deliveries start also when the post fails after its
// contact write (its form.sent emit throws), so none stays undelivered; the
// send gate refuses email for a post whose form.sent was never written.
test("releasingHeld: held deliveries start when the work throws, and one failed start does not stop the rest", async () => {
  const created: string[] = [];
  let failOnce = true;
  const env = {
    DB: fakeD1(),
    EVENT_DELIVERY: {
      create: async (o: { id: string }) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("busy");
        }
        created.push(o.id);
      },
    },
  } as any;
  await register(env, manifest("sub", ["events.subscribe", "crm.contacts.read"], ["crm.contact.tagged"]), new Date().toISOString());
  const post: Cause = { rootId: "post-2", depth: -1, chain: [], eventId: "post-2", hold: [] };
  const ids: string[] = [];
  await assert.rejects(
    releasingHeld(env, post, async () => {
      for (const tag of ["a", "b", "c"]) ids.push((await emitEvent(env, "core", "crm.contact.tagged", { contactId: "c1", tags: [tag], by: "core" }, "core", post)).eventId);
      assert.deepEqual(created, [], "nothing starts while the post runs");
      throw new Error("form.sent emit failed");
    }),
    /form\.sent emit failed/,
  );
  assert.deepEqual(created, ids.slice(1), "the first start failed; the others still started");
  assert.deepEqual(post.hold, [], "released once");
});
