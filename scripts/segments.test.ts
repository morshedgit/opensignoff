// Issue #158 (contract 0.4): segments, saved filters over contacts
// (docs/kernel.md section 24, docs/contract.md section 4).
// Done when: "tag = salon AND last visit over 30 days ago AND email consent"
// returns the right contacts on test data, with its count in the API (the
// shell's screen, scripts/shell.test.ts) and over MCP.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Bundle } from "../contract/v0/validate.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let staff: Session;

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  // An email carries the business name and address; the ask refuses one without them.
  assert.equal((await A.post("/settings/business", { name: "Nail Studio", address: "1 Main St, Example City" }, owner)).status, 200);
  marketer = await A.addUser(owner, "marketer", "marketer@example.test");
  staff = await A.addUser(owner, "staff", "staff@example.test");
});

after(async () => {
  await k?.stop();
});

let counter = 0;
const uniqueName = () => `sg-${process.pid % 1000}-${++counter}`;
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const dayAgo = (days: number) => ago(days).slice(0, 10);

const FIELDS = [
  { name: "visits", title: "Visits", type: "number" },
  { name: "member", title: "Member", type: "boolean" },
  { name: "lastVisit", title: "Last visit", type: "date" },
  { name: "tier", title: "Membership", type: "choice", options: ["silver", "gold"] },
];
const ALL_SCOPES = ["crm.contacts.write", "crm.timeline.write", "crm.consent.write", "crm.fields.write", "crm.segments.write", "notify.contact"];

function segBundle(name: string, scopes = ALL_SCOPES, o: { fields?: unknown[] } = {}): Bundle {
  return bundle({ name, contractVersion: "0.4", scopes, ...(scopes.includes("crm.fields.write") ? { contactFields: (o.fields ?? FIELDS) as never } : {}) });
}
async function approveOk(id: string) {
  const res = await k.post(`/test/approvals/${id}/approve`, { userId: owner.user.id });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.approval.result?.value?.ok, true, JSON.stringify(res.body));
}
async function install(b: Bundle) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  await approveOk(res.body.ticket.approvalId);
}
async function stub(plugin: string, method: string, ...args: unknown[]) {
  const r = await k.post(`/test/plugins/${plugin}/actions/call`, { input: { o: { binding: "CRM", method, args } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.result as { ok: boolean; value?: any; error?: string };
}
async function stubOk(plugin: string, method: string, ...args: unknown[]) {
  const r = await stub(plugin, method, ...args);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.value;
}
async function contact(plugin: string, email: string, tags: string[] = []): Promise<string> {
  return (await stubOk(plugin, "upsertContact", { email, tags })).contact.id;
}
const visit = (plugin: string, id: string, daysAgo: number) => stubOk(plugin, "appendHistory", id, { kind: "salon.visit", summary: "Walk-in", at: ago(daysAgo) });
const count = (body: unknown, who = owner) => A.post("/segments/count", body, who);

async function mcp(session: Session) {
  const t = await A.post("/mcp/tokens", { userId: session.user.id, label: "segments" }, owner);
  assert.equal(t.status, 201, JSON.stringify(t.body));
  const client = new Client({ name: "opensignoff-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
  const tool = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { isError: r.isError === true, body: JSON.parse(r.content.map((c) => c.text).join("")) };
  };
  return { client, tool };
}

describe("tag = salon AND last visit over 30 days ago AND email consent", () => {
  const p = uniqueName();
  const tag = `salon-${p}`;
  const ids: Record<string, string> = {};
  let rule: unknown;

  before(async () => {
    await install(segBundle(p));
    // in: tagged, last visit 40 days ago, implied consent from a purchase.
    ids.lapsed = await contact(p, `lapsed.${p}@example.com`, [tag]);
    await visit(p, ids.lapsed, 40);
    await stubOk(p, "recordImpliedConsent", { contactId: ids.lapsed, channel: "email", reason: "purchase", at: ago(40) });
    // out: visited again 10 days ago.
    ids.recent = await contact(p, `recent.${p}@example.com`, [tag]);
    await visit(p, ids.recent, 40);
    await visit(p, ids.recent, 10);
    await stubOk(p, "recordImpliedConsent", { contactId: ids.recent, channel: "email", reason: "purchase" });
    // out: never visited.
    ids.never = await contact(p, `never.${p}@example.com`, [tag]);
    await stubOk(p, "recordImpliedConsent", { contactId: ids.never, channel: "email", reason: "purchase" });
    // out: not tagged.
    ids.untagged = await contact(p, `untagged.${p}@example.com`, ["other"]);
    await visit(p, ids.untagged, 40);
    // matched but excluded: no consent, a withdrawal, a suppressed address,
    // a phone-only contact (no email address).
    ids.noConsent = await contact(p, `noconsent.${p}@example.com`, [tag]);
    await visit(p, ids.noConsent, 45);
    ids.withdrew = await contact(p, `withdrew.${p}@example.com`, [tag]);
    await visit(p, ids.withdrew, 50);
    await stubOk(p, "recordImpliedConsent", { contactId: ids.withdrew, channel: "email", reason: "purchase" });
    assert.equal((await A.post(`/contacts/${ids.withdrew}/consent`, { channel: "email", basis: "withdrawn" }, staff)).status, 200);
    ids.bounced = await contact(p, `bounced.${p}@example.com`, [tag]);
    await visit(p, ids.bounced, 60);
    await stubOk(p, "recordImpliedConsent", { contactId: ids.bounced, channel: "email", reason: "purchase" });
    assert.equal((await k.post("/test/suppressions/add", { channel: "email", address: `bounced.${p}@example.com`, reason: "hard_bounce" })).status, 200);
    ids.phoneOnly = (await stubOk(p, "upsertContact", { phone: "+15550100155", tags: [tag] })).contact.id;
    await visit(p, ids.phoneOnly, 70);
    // An address deleted on request (issue #163) and brought back with consent.
    const gone = await contact(p, `gone.${p}@example.com`, [tag]);
    assert.equal((await A.post(`/contacts/${gone}/delete`, {}, owner)).status, 200);
    ids.back = await contact(p, `gone.${p}@example.com`, [tag]);
    await visit(p, ids.back, 35);
    await stubOk(p, "recordImpliedConsent", { contactId: ids.back, channel: "email", reason: "purchase" });
    rule = {
      all: [
        { type: "tag", tag },
        { type: "event", source: p, kind: "salon.visit", when: "lastOlderThanDays", days: 30 },
        { type: "consent", channel: "email" },
      ],
    };
  });

  test("the API count, the exclusions and the sample", async () => {
    const r = await count({ rule });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.count, 1, JSON.stringify(r.body));
    assert.deepEqual(r.body.sample.map((x: { id: string }) => x.id), [ids.lapsed]);
    assert.equal(r.body.sample[0].name, null);
    const a = r.body.audience;
    assert.equal(a.channel, "email");
    assert.equal(a.matched, 6, "lapsed, no consent, withdrew, bounced, the phone-only and the returned contact match the other clauses");
    assert.equal(a.sendable, 1);
    assert.deepEqual(a.excluded, { noAddress: 1, suppressed: 1, doNotContact: 1, noConsent: { none: 1, withdrawn: 1, pending: 0, expired: 0 } });
    assert.deepEqual(r.body.description, [`has the tag "${tag}"`, `has a "salon.visit" entry from ${p}, the latest over 30 days ago`, "can be sent marketing email (consent, not unsubscribed, not suppressed, not on the do-not-contact list)"]);
  });

  test("the count is what the send path accepts: a marketing message is queued only for the sendable contact", async () => {
    for (const [name, id] of Object.entries(ids)) {
      if (["recent", "never", "untagged"].includes(name)) continue;
      const r = await k.post(`/test/plugins/${p}/actions/call`, { input: { o: { binding: "NOTIFY", method: "contact", args: [{ contactId: id, channel: "email", body: "Come back soon." }] } } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.result.ok, name === "lapsed", `${name}: ${JSON.stringify(r.body.result)}`);
    }
  });

  test("without the consent clause the rule finds the six, and a channel gives the same audience", async () => {
    const plain = { all: (rule as { all: unknown[] }).all.slice(0, 2) };
    const r = await count({ rule: plain });
    assert.equal(r.body.count, 6);
    assert.equal(r.body.audience, null);
    const sms = await count({ rule: plain, channel: "sms" });
    assert.equal(sms.body.count, 6);
    assert.equal(sms.body.audience.sendable, 0);
    assert.equal(sms.body.audience.excluded.noAddress, 5, "only the phone-only contact has a phone");
    assert.equal(sms.body.audience.excluded.noConsent.none, 1);
    const mismatch = await count({ rule, channel: "sms" });
    assert.equal(mismatch.status, 400);
    assert.match(mismatch.body.error.message, /consent to email/);
  });

  test("saved by a Marketer, counted by Staff, paged, and counted over MCP", async () => {
    assert.equal((await A.post("/segments", { name: "Lapsed salon clients", rule }, staff)).status, 403);
    const saved = await A.post("/segments", { name: "Lapsed salon clients", rule }, marketer);
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const seg = saved.body.segment;
    assert.deepEqual([seg.name.kind, seg.name.text, seg.rule.kind, seg.plugin, seg.createdBy], ["untrusted_text", "Lapsed salon clients", "untrusted_data", null, marketer.user.id]);
    const byId = await count({ segmentId: seg.id }, staff);
    assert.equal(byId.body.count, 1);
    const members = await A.get(`/segments/${seg.id}/members`, staff);
    assert.deepEqual(members.body.contacts.map((c: { id: string }) => c.id), [ids.lapsed]);
    assert.equal(members.body.next, null);
    const list = await A.get("/segments", staff);
    assert.ok(list.body.segments.some((s: { id: string }) => s.id === seg.id));
    // The shapes the shell reads (src/shell/client.ts SegmentFieldInfo, SegmentInfo).
    const tier = list.body.fields.find((f: { key: string }) => f.key === `${p}.tier`);
    assert.deepEqual(tier, {
      key: `${p}.tier`,
      plugin: p,
      displayName: { kind: "untrusted_text", text: tier.displayName.text, source: "plugin" },
      title: { kind: "untrusted_text", text: "Membership", source: "plugin" },
      type: "choice",
      options: ["silver", "gold"].map((text) => ({ kind: "untrusted_text", text, source: "plugin" })),
    });
    const listed = list.body.segments.find((s: { id: string }) => s.id === seg.id);
    assert.deepEqual(listed.description[0], { kind: "untrusted_text", text: `has the tag "${tag}"`, source: "form" });

    const { client, tool } = await mcp(staff);
    try {
      const c = await tool("count_segment", { segmentId: seg.id });
      assert.equal(c.isError, false, JSON.stringify(c.body));
      assert.equal(c.body.count, 1);
      assert.equal(c.body.audience.sendable, 1);
      assert.equal(c.body.description[0].kind, "untrusted_text");
      const l = await tool("list_segments", {});
      assert.ok(l.body.segments.some((s: { id: string }) => s.id === seg.id));
      const no = await tool("save_segment", { name: "x", rule });
      assert.equal(no.isError, true, "Staff cannot save over MCP");
    } finally {
      await client.close();
    }
    const m = await mcp(owner);
    try {
      const s = await m.tool("save_segment", { segmentId: seg.id, name: "Lapsed (renamed)", rule });
      assert.equal(s.isError, false, JSON.stringify(s.body));
      assert.equal(s.body.segment.name.text, "Lapsed (renamed)");
      const bad = await m.tool("count_segment", { rule: { all: [{ type: "field", field: `${p}.tier`, op: "is", value: "platinum" }] } });
      assert.equal(bad.isError, true);
      assert.match(JSON.stringify(bad.body), /platinum/);
    } finally {
      await m.client.close();
    }
    assert.equal((await A.post(`/segments/${seg.id}/delete`, {}, staff)).status, 403);
    assert.equal((await A.post(`/segments/${seg.id}/delete`, {}, marketer)).status, 200);
    assert.equal((await count({ segmentId: seg.id })).status, 404);
  });

  test("the rule is re-evaluated: a new visit moves a contact out", async () => {
    await visit(p, ids.lapsed, 1);
    assert.equal((await count({ rule })).body.count, 0);
  });
});

describe("field, tag, address and event clauses", () => {
  const p = uniqueName();
  const tag = `f-${p}`;
  const ids: Record<string, string> = {};
  const n = async (...clauses: unknown[]) => {
    const r = await count({ rule: { all: [{ type: "tag", tag }, ...clauses] } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.count as number;
  };

  before(async () => {
    await install(segBundle(p));
    ids.a = await contact(p, `a.${p}@example.com`, [tag]);
    ids.b = await contact(p, `b.${p}@example.com`, [tag]);
    ids.c = (await stubOk(p, "upsertContact", { phone: "+15550100166", tags: [tag] })).contact.id;
    await stubOk(p, "setContactFields", ids.a, { visits: 5, member: true, lastVisit: dayAgo(40), tier: "gold" });
    await stubOk(p, "setContactFields", ids.b, { visits: 1, member: false, lastVisit: dayAgo(3), tier: "silver" });
    await visit(p, ids.b, 2);
  });

  test("each operator by type, and not", async () => {
    assert.equal(await n(), 3);
    assert.equal(await n({ type: "field", field: `${p}.visits`, op: "gte", value: 5 }), 1);
    assert.equal(await n({ type: "field", field: `${p}.visits`, op: "lt", value: 5 }), 1);
    assert.equal(await n({ type: "field", field: `${p}.visits`, op: "is", value: 1 }), 1);
    assert.equal(await n({ type: "field", field: `${p}.member`, op: "is", value: false }), 1);
    assert.equal(await n({ type: "field", field: `${p}.tier`, op: "in", values: ["gold", "silver"] }), 2);
    assert.equal(await n({ type: "field", field: `${p}.tier`, op: "set" }), 2);
    assert.equal(await n({ type: "field", field: `${p}.tier`, op: "set", not: true }), 1, "not: includes the contact without a value");
    assert.equal(await n({ type: "field", field: `${p}.lastVisit`, op: "olderThanDays", days: 30 }), 1);
    assert.equal(await n({ type: "field", field: `${p}.lastVisit`, op: "withinDays", days: 7 }), 1);
    assert.equal(await n({ type: "field", field: `${p}.lastVisit`, op: "after", value: dayAgo(10) }), 1);
    assert.equal(await n({ type: "has", address: "phone" }), 1);
    assert.equal(await n({ type: "has", address: "email", not: true }), 1);
    assert.equal(await n({ type: "event", source: p, kind: "salon.visit", when: "withinDays", days: 7 }), 1);
    assert.equal(await n({ type: "event", source: p, kind: "salon.visit", when: "ever", not: true }), 2);
    assert.equal(await n({ type: "event", source: "another-plugin", kind: "salon.visit", when: "ever" }), 0, "the source must match");
  });

  test("refused rules name each problem", async () => {
    const cases: [unknown, RegExp][] = [
      [{ all: [] }, /at least one clause/],
      [{ all: [{ type: "field", field: `${p}.colour`, op: "is", value: "red" }] }, /not a contact field of an installed plugin/],
      [{ all: [{ type: "field", field: `${p}.visits`, op: "in", values: ["1"] }] }, /number field; its operators/],
      [{ all: [{ type: "field", field: `${p}.visits`, op: "gt", value: "five" }] }, /must be a number/],
      [{ all: [{ type: "field", field: `${p}.tier`, op: "is", value: "platinum" }] }, /not one of them/],
      [{ all: [{ type: "consent", channel: "email", not: true }] }, /unknown key not/],
      [{ all: [{ type: "sql", where: "1=1" }] }, /type must be/],
      [{ all: Array.from({ length: 11 }, () => ({ type: "tag", tag: "x" })) }, /at most 10 clauses/],
      [{ all: [{ type: "event", source: p, kind: "salon.visit", when: "withinDays" }] }, /days must be/],
    ];
    for (const [rule, re] of cases) {
      const r = await count({ rule });
      assert.equal(r.status, 400, JSON.stringify(rule));
      assert.equal(r.body.error.code, "segment.invalid");
      assert.match(r.body.error.message, re, JSON.stringify(rule));
    }
  });

  test("a field no installed plugin declares is refused, not matched as nothing", async () => {
    const gone = await count({ rule: { all: [{ type: "field", field: "no-such-plugin.visits", op: "set" }] } });
    assert.equal(gone.status, 400);
    assert.match(gone.body.error.message, /not a contact field of an installed plugin/);
  });
});

describe("a plugin's segments", () => {
  const p = uniqueName();
  const q = uniqueName();
  const tag = `pl-${p}`;

  before(async () => {
    // p may read contacts; q holds fields and segments only.
    await install(segBundle(p));
    await install(segBundle(q, ["crm.fields.write", "crm.segments.write"]));
    const id = await contact(p, `pl.${p}@example.com`, [tag]);
    await stubOk(p, "setContactFields", id, { tier: "gold" });
    await stubOk(q, "setContactFields", id, { tier: "silver" });
  });

  test("saves, counts, lists and deletes its own; its rules stay within its scopes", async () => {
    const own = await stubOk(q, "saveSegment", { name: "Silver", rule: { all: [{ type: "field", field: `${q}.tier`, op: "is", value: "silver" }] } });
    assert.equal(own.plugin, q);
    assert.deepEqual(own.name, { kind: "untrusted_text", text: "Silver", source: "plugin" });
    const counted = await stubOk(q, "countSegment", own.id);
    assert.deepEqual(Object.keys(counted).sort(), ["count", "evaluatedAt"], "never an audience");
    assert.equal(counted.count, 1);
    // No consent oracle: a plugin cannot ask who may get marketing, by a
    // channel or by a consent clause, about the one contact its field picks.
    for (const channel of ["email", "sms"]) {
      const r = await stub(q, "countSegment", own.id, { channel });
      assert.equal(r.ok, false);
      assert.match(r.error!, /takes no options: a plugin cannot ask who may get marketing/);
    }
    for (const [rule, re] of [
      [{ all: [{ type: "field", field: `${q}.tier`, op: "is", value: "silver" }, { type: "consent", channel: "email" }] }, /cannot use a consent clause/],
      [{ all: [{ type: "tag", tag }] }, /needs the scope crm\.contacts\.read/],
      [{ all: [{ type: "field", field: `${p}.tier`, op: "set" }] }, /only its own contact fields/],
      [{ all: [{ type: "event", source: p, kind: "salon.visit", when: "ever" }] }, /needs the scope crm\.timeline\.read/],
    ] as const) {
      const r = await stub(q, "saveSegment", { name: "x", rule });
      assert.equal(r.ok, false);
      assert.match(r.error!, re);
      const c = await stub(q, "countSegment", rule);
      assert.equal(c.ok, false);
      assert.match(c.error!, re);
    }
    // A user's segment with a tag clause is not visible to q, and cannot be counted by id.
    const user = await A.post("/segments", { name: "Tagged", rule: { all: [{ type: "tag", tag }] } }, owner);
    assert.equal(user.status, 201);
    const seen = (await stubOk(q, "listSegments")).map((s: { id: string }) => s.id);
    assert.ok(seen.includes(own.id));
    assert.ok(!seen.includes(user.body.segment.id));
    assert.match((await stub(q, "countSegment", user.body.segment.id)).error!, /may read/);
    // p may read it.
    assert.equal((await stubOk(p, "countSegment", user.body.segment.id)).count, 1);
    // A person's segment with a consent clause is hidden from every plugin.
    const withConsent = await A.post("/segments", { name: "Tagged, email", rule: { all: [{ type: "tag", tag }, { type: "consent", channel: "email" }] } }, owner);
    assert.equal(withConsent.status, 201);
    assert.ok(!(await stubOk(p, "listSegments")).some((s: { id: string }) => s.id === withConsent.body.segment.id));
    assert.match((await stub(p, "countSegment", withConsent.body.segment.id)).error!, /may read/);
    // A user cannot change the plugin's segment, but can delete it; the plugin cannot touch the user's.
    const change = await A.post("/segments", { id: own.id, name: "Mine now", rule: { all: [{ type: "tag", tag }] } }, owner);
    assert.equal(change.status, 400);
    assert.match(change.body.error.message, /only it can change it/);
    assert.equal(await stubOk(p, "deleteSegment", own.id), false, "another plugin's segment");
    assert.equal(await stubOk(q, "deleteSegment", user.body.segment.id), false, "a user's segment");
    const renamed = await stubOk(q, "saveSegment", { id: own.id, name: "Silver members", rule: { all: [{ type: "field", field: `${q}.tier`, op: "in", values: ["silver", "gold"] }] } });
    assert.equal(renamed.name.text, "Silver members");
    assert.equal(await stubOk(q, "deleteSegment", own.id), true);
  });

  test("the methods need the segment scopes", async () => {
    const plain = uniqueName();
    await install(bundle({ name: plain, contractVersion: "0.4", scopes: ["crm.contacts.read"] }));
    const r = await stub(plain, "listSegments");
    assert.equal(r.ok, false);
    assert.match(r.error!, /not granted/);
  });

  test("its segments go with its data, and a clean reinstall starts with none", async () => {
    await stubOk(q, "saveSegment", { name: "Gold", rule: { all: [{ type: "field", field: `${q}.tier`, op: "is", value: "gold" }] } });
    const mine = async () => ((await A.get("/segments", owner)).body.segments as { plugin: string | null }[]).filter((s) => s.plugin === q).length;
    assert.equal(await mine(), 1);
    const u = await A.post(`/plugins/${q}/uninstall`, { deleteData: true }, owner);
    assert.equal(u.status, 202, JSON.stringify(u.body));
    await approveOk(u.body.ticket.approvalId);
    assert.equal(await mine(), 0);
  });
});

describe("a preview never counts real contacts", () => {
  test("countSegment answers 0 over the preview; saveSegment checks the rule and keeps nothing", async () => {
    const p = uniqueName();
    const { client, tool } = await mcp(owner);
    try {
      const pv = await tool("preview_plugin", { bundle: segBundle(p, ["crm.fields.write", "crm.segments.write"]) });
      assert.equal(pv.isError, false, JSON.stringify(pv.body));
      const call = async (method: string, ...args: unknown[]) =>
        (await tool("preview_call_action", { previewId: pv.body.previewId, action: "call", input: { o: { binding: "CRM", method, args } } })).body.result.value as { ok: boolean; value?: any; error?: string };
      const rule = { all: [{ type: "field", field: `${p}.tier`, op: "is", value: "gold" }] };
      const c = await call("countSegment", rule);
      assert.equal(c.ok, true, JSON.stringify(c));
      assert.deepEqual([c.value.count, c.value.preview, c.value.audience], [0, true, undefined]);
      assert.match((await call("countSegment", rule, { channel: "email" })).error!, /takes no options/);
      assert.match((await call("countSegment", { all: [...rule.all, { type: "consent", channel: "email" }] })).error!, /cannot use a consent clause/);
      const s = await call("saveSegment", { name: "Gold", rule });
      assert.equal(s.ok, true, JSON.stringify(s));
      assert.match(s.value.id, /^preview-/);
      assert.match((await call("saveSegment", { name: "x", rule: { all: [{ type: "tag", tag: "a" }] } })).error!, /crm\.contacts\.read/);
      assert.deepEqual((await call("listSegments")).value, []);
      assert.ok(!((await A.get("/segments", owner)).body.segments as { plugin: string | null }[]).some((x) => x.plugin === p), "nothing real is saved");
    } finally {
      await client.close();
    }
  });
});
