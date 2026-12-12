// The upgrade to the store (migration 0030_store, docs/store.md section 2):
// a database made by today's migrations, with contacts, consent, the
// suppression list, segments and campaigns in it, upgraded in place.
// Nothing is lost: segments become segment things with their ids, each
// campaign a campaign thing that its send record points at, and every other
// row stays as it was.
import assert from "node:assert/strict";
import { test } from "node:test";
import { KERNEL_MIGRATIONS, migrate } from "../worker/kernel/schema.ts";
import { getSegment, listSegments } from "../worker/kernel/segments.ts";
import { getThing } from "../worker/kernel/store.ts";
import { fakeD1 } from "./fake-d1.ts";

const BEFORE_STORE = KERNEL_MIGRATIONS.slice(0, KERNEL_MIGRATIONS.findIndex((m) => m.name === "0030_store"));
const AT = "2026-12-01T10:00:00.000Z";
const RULE = { all: [{ tag: { in: ["vip"] } }] };

test("0030_store carries segments and campaigns into the store and loses nothing", async () => {
  assert.ok(BEFORE_STORE.length > 0 && BEFORE_STORE.length < KERNEL_MIGRATIONS.length);
  const db = fakeD1();
  await migrate(db as any, BEFORE_STORE);
  const run = (sql: string, ...args: unknown[]) => db.raw.prepare(sql).run(...(args as never[]));
  run("INSERT INTO users (id, email, name, role, created_at) VALUES ('u1', 'owner@example.com', 'Owner', 'owner', ?)", AT);
  run("INSERT INTO contacts (id, name, email, phone, tags, created_by, created_at, updated_at) VALUES ('c1', 'Ada', 'ada@example.com', '+15550100101', '[\"vip\"]', 'u1', ?, ?)", AT, AT);
  run("INSERT INTO contacts (id, name, email, tags, created_by, created_at, updated_at) VALUES ('c2', 'Bo', 'bo@example.com', '[]', 'u1', ?, ?)", AT, AT);
  run("INSERT INTO contact_consents (id, contact_id, purpose, channel, basis, state, source, recorded_by, given_at, created_at) VALUES ('k1', 'c1', 'marketing', 'email', 'express', 'active', 'app', 'u1', ?, ?)", AT, AT);
  run("INSERT INTO suppressions (id, channel, fingerprint, address, reason, source, created_at) VALUES ('s1', 'email', 'fp', 'bo@example.com', 'complaint', 'generic', ?)", AT);
  run("INSERT INTO segments (id, name, rule, plugin, created_by, updated_by, created_at, updated_at) VALUES ('seg-user', 'VIPs', ?, NULL, 'u1', 'u1', ?, ?)", JSON.stringify(RULE), AT, AT);
  run("INSERT INTO segments (id, name, rule, plugin, created_by, updated_by, created_at, updated_at) VALUES ('seg-plugin', 'Shade fans', ?, 'salon-walkin', NULL, NULL, ?, ?)", JSON.stringify(RULE), AT, AT);
  run("INSERT INTO campaigns (id, approval_id, name, segment_id, channel, subject, body, open_tracking, state, created_by, created_at) VALUES ('camp1', 'ap1', 'Spring', 'seg-user', 'email', 'Hello', 'Hi {{ contact.firstName }}', 1, 'sending', 'u1', ?)", AT);
  run("INSERT INTO campaigns (id, approval_id, name, segment_id, channel, subject, body, open_tracking, state, created_by, created_at) VALUES ('camp2', 'ap2', 'Gone segment', 'seg-deleted', 'sms', NULL, 'Hi', 0, 'done', 'u1', ?)", AT);
  run("INSERT INTO campaign_recipients (campaign_id, contact_id, address, name, status) VALUES ('camp1', 'c1', 'ada@example.com', 'Ada', 'queued')");
  run("INSERT INTO campaign_recipients (campaign_id, contact_id, address, name, status, at) VALUES ('camp1', 'c2', 'bo@example.com', 'Bo', 'sent', ?)", AT);
  const counts = (t: string) => (db.raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
  const before = Object.fromEntries(["users", "contacts", "contact_consents", "suppressions", "campaigns", "campaign_recipients", "segments"].map((t) => [t, counts(t)]));

  await migrate(db as any);

  for (const [t, n] of Object.entries(before)) assert.equal(counts(t), n, `${t} keeps its rows`);
  const env = { DB: db } as any;
  const user = await getSegment(env, "seg-user");
  assert.deepEqual(user && { name: user.name, rule: user.rule, plugin: user.plugin, createdBy: user.createdBy }, { name: "VIPs", rule: RULE, plugin: null, createdBy: "u1" });
  const plugin = await getSegment(env, "seg-plugin");
  assert.equal(plugin?.plugin, "salon-walkin");
  assert.deepEqual(plugin?.rule, RULE, "the rule is JSON, not a string");
  assert.equal((await listSegments(env)).length, 2);

  const c1 = await getThing(env, "camp1", "campaign");
  assert.deepEqual(c1?.data, { channel: "email", segment: "seg-user", subject: "Hello", body: "Hi {{ contact.firstName }}", openTracking: true });
  assert.equal(c1?.name, "Spring");
  const c2 = await getThing(env, "camp2", "campaign");
  assert.deepEqual(c2?.data, { channel: "sms", segment: "seg-deleted", body: "Hi", openTracking: false }, "a null subject reads as absent; a link to a deleted segment is kept");
  const rows = db.raw.prepare("SELECT id, thing_id, state, html FROM campaigns ORDER BY id").all();
  assert.deepEqual(rows.map((r: any) => [r.id, r.thing_id, r.state, r.html]), [["camp1", "camp1", "sending", null], ["camp2", "camp2", "done", null]]);
  const links = db.raw.prepare("SELECT from_id, field, to_id FROM thing_links ORDER BY from_id").all();
  assert.deepEqual(links.map((l: any) => [l.from_id, l.field, l.to_id]), [["camp1", "segment", "seg-user"], ["camp2", "segment", "seg-deleted"]]);
  const recipients = db.raw.prepare("SELECT contact_id, status FROM campaign_recipients ORDER BY contact_id").all();
  assert.deepEqual(recipients.map((r: any) => [r.contact_id, r.status]), [["c1", "queued"], ["c2", "sent"]]);
});
