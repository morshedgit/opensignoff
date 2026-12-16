// Issue #261: one status record per piece of work that goes on after a tap,
// in the local runtime (docs/kernel.md section 24). A plugin reports through
// ACTIVITY (activity.report) from calls after the one that started the work;
// the person who started it is told when it ends; a send held by the daily
// limit shows "n of m sent, the rest tomorrow" on its item and in Activity;
// a waiting approval shows on its item; the app (GET /api/activity) and MCP
// (list_activity, get_activity) read the same records.
//
// This file has its own kernel: it lowers the daily limit.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Bundle } from "../contract/v0/validate.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, sendMail, setBusiness, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let staff: Session;
let mcp: Client;

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner);
  marketer = await A.addUser(owner, "marketer", "m@example.test");
  staff = await A.addUser(owner, "staff", "s@example.test");
  const t = await A.post("/mcp/tokens", { userId: staff.user.id, label: "staff" }, owner);
  assert.equal(t.status, 201, JSON.stringify(t.body));
  mcp = new Client({ name: "opensignoff-test", version: "1.0.0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
});

after(async () => {
  await mcp?.close().catch(() => {});
  await k?.stop();
});

async function install(b: Bundle) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
}
// A stub call in a call of its own, with no person behind it (as a workflow
// step or a cron would make it).
async function stub(plugin: string, binding: string, method: string, args: unknown[] = []) {
  const res = await k.post(`/test/plugins/${plugin}/actions/call`, { input: { o: { binding, method, args } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.result as { ok: boolean; value?: any; error?: string };
}
async function stubOk(plugin: string, binding: string, method: string, args: unknown[] = []) {
  const r = await stub(plugin, binding, method, args);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.value;
}
// The same, run by a signed-in person through the app's action route.
async function stubAs(who: Session, plugin: string, binding: string, method: string, args: unknown[] = []) {
  const res = await A.post(`/plugins/${plugin}/actions/call`, { input: { o: { binding, method, args } } }, who);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.result as { ok: boolean; value?: any; error?: string };
}
async function tool(name: string, args: Record<string, unknown> = {}) {
  const r = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  const text = r.content.map((c) => c.text).join("");
  return { isError: r.isError === true, value: JSON.parse(text) };
}
const activityOf = async (who: Session, item?: string) => {
  const r = await A.get(`/activity${item ? `?item=${item}` : ""}`, who);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body as { activity: any[]; running: number };
};
const summaryOf = async (who: Session) => (await A.get("/activity/summary", who)).body as { running: number; moving: number; notices: any[] };
const notices = async (who: Session) => ((await A.get("/notifications", who)).body.notifications as any[]).filter((n) => n.source === "activity");
// A store thing of the plugin's own notice kind, for `item`.
const thing = async (plugin: string, name: string) => (await stubOk(plugin, "STORE", "save", [`${plugin}.notice`, { name, data: { subject: name, html: `<p>${name}</p>`, text: name, to: [] } }])).id as string;
const HOUR = 60 * 60 * 1000;

describe("a plugin reports its work through ACTIVITY", () => {
  const p = "importer";
  const other = "importer-two";
  let item1: string;
  let itemMcp: string;
  let othersItem: string;
  before(async () => {
    await install(bundle({ name: p, scopes: ["activity.report", "gate.send", "crm.contacts.write"], mail: true }));
    await install(bundle({ name: other, scopes: ["activity.report", "gate.send", "crm.contacts.read"], mail: true }));
    await install(bundle({ name: "no-report", scopes: [] }));
    item1 = await thing(p, "Import one");
    itemMcp = await thing(p, "Import for MCP");
    othersItem = await thing(other, "Not yours");
  });

  test("only a plugin holding activity.report has ACTIVITY", async () => {
    const keys = async (name: string) => (await k.post(`/test/plugins/${name}/actions/envKeys`, { input: {} })).body.result as string[];
    assert.ok((await keys(p)).includes("ACTIVITY"));
    assert.deepEqual(await keys("no-report"), []);
  });

  test("an item must be a thing of the plugin's own kinds: no status on another plugin's rows", async () => {
    const r = await stub(p, "ACTIVITY", "start", [{ title: "Sneaky", item: othersItem }]);
    assert.equal(r.ok, false);
    assert.match(r.error!, /this plugin's own kinds/);
    assert.match((await stub(p, "ACTIVITY", "start", [{ title: "Nowhere", item: "no-such-thing" }])).error!, /this plugin's own kinds/);
    assert.equal((await activityOf(owner, othersItem)).activity.length, 0);
  });

  test("started by a person, reported from later calls: the row and Activity show progress, and a failure is told to that person only", async () => {
    // The action a Marketer pressed starts the work and returns at once.
    const handle = (await stubAs(marketer, p, "ACTIVITY", "start", [{ title: "Import of 3 contacts", total: 3, item: item1 }])).value as string;
    assert.match(handle, /^[0-9a-f-]{36}$/);
    let [e] = (await activityOf(staff, item1)).activity;
    assert.deepEqual(
      { id: e.id, kind: e.kind, plugin: e.plugin, state: e.state, done: e.done, total: e.total, item: e.item, startedBy: e.startedBy },
      { id: `plugin:${handle}`, kind: "plugin", plugin: p, state: "running", done: null, total: 3, item: item1, startedBy: marketer.user.id },
    );
    const s = await summaryOf(staff);
    assert.ok(s.running >= 1 && s.moving >= 1, JSON.stringify(s));

    // Later calls (no person behind them) report with the handle.
    await stubOk(p, "ACTIVITY", "progress", [handle, { done: 1, message: "Imported Ann" }]);
    [e] = (await activityOf(staff, item1)).activity;
    assert.deepEqual({ state: e.state, done: e.done, total: e.total, message: e.message }, { state: "running", done: 1, total: 3, message: "Imported Ann" });

    // Another plugin cannot touch it.
    const foreign = await stub(other, "ACTIVITY", "progress", [handle, { done: 3 }]);
    assert.equal(foreign.ok, false);
    assert.match(foreign.error!, /unknown handle/);

    await stubOk(p, "ACTIVITY", "finish", [handle, { ok: false, message: "The partner refused the second row." }]);
    [e] = (await activityOf(owner, item1)).activity;
    assert.deepEqual({ state: e.state, message: e.message, done: e.done }, { state: "failed", message: "The partner refused the second row.", done: 1 });
    assert.ok(e.finishedAt);

    // The Marketer who started it is told, in the app; nobody else.
    const told = await notices(marketer);
    assert.equal(told.length, 1);
    assert.deepEqual({ title: told[0].title, body: told[0].body, link: told[0].link }, { title: "Failed: Import of 3 contacts", body: "The partner refused the second row.", link: "#/activity" });
    assert.equal((await notices(owner)).length, 0);
    assert.equal((await notices(staff)).length, 0);
    // The menu's summary carries it until it is dismissed.
    const mine = await summaryOf(marketer);
    assert.equal(mine.notices.length, 1);
    assert.equal((await A.post(`/notifications/${mine.notices[0].id}/read`, {}, marketer)).status, 200);
    assert.equal((await summaryOf(marketer)).notices.length, 0);

    // A finished record does not change again.
    assert.match((await stub(p, "ACTIVITY", "finish", [handle, { ok: true }])).error!, /already finished/);
    assert.match((await stub(p, "ACTIVITY", "progress", [handle, { done: 2 }])).error!, /has finished/);
  });

  test("work that ends well is done, with the total as done; work nobody started that fails is told to the Owners", async () => {
    const h = (await stubOk(p, "ACTIVITY", "start", [{ title: "Nightly tidy", total: 5 }])) as string;
    await stubOk(p, "ACTIVITY", "finish", [h, { ok: true }]);
    const e = (await activityOf(staff)).activity.find((x) => x.id === `plugin:${h}`);
    assert.deepEqual({ state: e.state, done: e.done, startedBy: e.startedBy }, { state: "done", done: 5, startedBy: null });
    assert.equal((await notices(owner)).length, 0, "a success nobody started tells nobody");
    const f = (await stubOk(p, "ACTIVITY", "start", [{ title: "Nightly export" }])) as string;
    await stubOk(p, "ACTIVITY", "finish", [f, { ok: false, message: "Disk full." }]);
    assert.deepEqual((await notices(owner)).map((n) => n.title), ["Failed: Nightly export"]);
    assert.equal((await notices(staff)).length, 0);
  });

  test("negative: bad reports are refused with a reason", async () => {
    for (const [args, re] of [
      [[{ title: "" }], /title must not be empty/],
      [[{ title: "x".repeat(121) }], /at most 120/],
      [[{ title: "x", total: -1 }], /whole number/],
      [[{ title: "x", item: "../etc" }], /store thing/],
      [[{ title: "x", extra: 1 }], /unknown field extra/],
    ] as const) {
      const r = await stub(p, "ACTIVITY", "start", [...args]);
      assert.equal(r.ok, false, JSON.stringify(args));
      assert.match(r.error!, re);
    }
    const h = (await stubOk(p, "ACTIVITY", "start", [{ title: "Checks" }])) as string;
    assert.match((await stub(p, "ACTIVITY", "progress", [h, { message: "y".repeat(201) }])).error!, /at most 200/);
    assert.match((await stub(p, "ACTIVITY", "finish", [h, { message: "no ok" }])).error!, /ok must be true or false/);
    assert.equal((await A.get("/activity/plugin:nope", staff)).status, 404);
  });

  test("at most 50 running per plugin, even when started at once, and 1,000 started a day", async () => {
    const busy = "busy-reporter";
    await install(bundle({ name: busy, scopes: ["activity.report"] }));
    const results = await Promise.all(Array.from({ length: 55 }, (_, i) => stub(busy, "ACTIVITY", "start", [{ title: `Piece ${i}` }])));
    assert.equal(results.filter((r) => r.ok).length, 50, JSON.stringify(results.filter((r) => !r.ok)));
    for (const r of results.filter((x) => !x.ok)) assert.match(r.error!, /already has 50 pieces of work running/);
    // Finishing one makes room for one.
    await stubOk(busy, "ACTIVITY", "finish", [results.find((r) => r.ok)!.value, { ok: true }]);
    assert.equal((await stub(busy, "ACTIVITY", "start", [{ title: "One more" }])).ok, true);

    const daily = "daily-reporter";
    await install(bundle({ name: daily, scopes: ["activity.report"] }));
    await k.post("/test/activity/seed", { plugin: daily, count: 1000, state: "done" });
    const r = await stub(daily, "ACTIVITY", "start", [{ title: "One too many" }]);
    assert.equal(r.ok, false);
    assert.match(r.error!, /already started 1000 pieces of work today/);
  });

  test("a workflow run's error is shown to Owners only; others see that a step failed", async () => {
    await k.post("/test/workflow-row/seed", { instanceId: "run-secret-1", plugin: p, workflow: "follow-up", phase: "done", outcome: { outcome: "failed", step: 1, error: "partner said: token abc123 refused" } });
    await k.post("/test/workflow-row/seed", { instanceId: "run-stopped-1", plugin: p, workflow: "follow-up", phase: "done", outcome: { outcome: "stopped", reason: "plugin log detail" } });
    const asOwner = (await A.get("/activity/workflow:run-secret-1", owner)).body.activity;
    assert.deepEqual({ state: asOwner.state, message: asOwner.message }, { state: "failed", message: "Step 2 failed: partner said: token abc123 refused" });
    const asStaff = (await A.get("/activity/workflow:run-secret-1", staff)).body.activity;
    assert.deepEqual({ state: asStaff.state, message: asStaff.message }, { state: "failed", message: "Step 2 failed" });
    assert.equal((await A.get("/activity/workflow:run-stopped-1", staff)).body.activity.message, "Stopped");
    assert.equal((await A.get("/activity/workflow:run-stopped-1", owner)).body.activity.message, "Stopped: plugin log detail");
    for (const who of [staff, marketer]) {
      const listed = JSON.stringify((await activityOf(who)).activity);
      assert.ok(!listed.includes("abc123") && !listed.includes("plugin log detail"), "not in the list for a non-Owner");
    }
    // The Staff MCP token reads the same.
    assert.equal((await tool("get_activity", { id: "workflow:run-secret-1" })).value.activity.message.text, "Step 2 failed");
    assert.ok(!JSON.stringify((await tool("list_activity")).value).includes("abc123"));
  });

  test("the cron fails a record silent for a day (telling who started it) and deletes finished records after 30 days", async () => {
    const now = Date.now();
    const [silent] = (await k.post("/test/activity/seed", { plugin: p, state: "running", title: "Silent import", startedBy: marketer.user.id, startedAt: new Date(now - 25 * HOUR).toISOString() })).body.ids;
    const [recent] = (await k.post("/test/activity/seed", { plugin: p, state: "running", title: "Quiet import", startedAt: new Date(now - 23 * HOUR).toISOString() })).body.ids;
    const [old] = (await k.post("/test/activity/seed", { plugin: p, state: "done", finishedAt: new Date(now - 31 * 24 * HOUR).toISOString() })).body.ids;
    const [kept] = (await k.post("/test/activity/seed", { plugin: p, state: "failed", finishedAt: new Date(now - 29 * 24 * HOUR).toISOString() })).body.ids;
    assert.ok((await k.post("/test/activity/tidy", { now })).body.failed >= 1);
    const row = async (id: string) => (await k.get(`/test/activity/${id}`)).body.row;
    const s = await row(silent);
    assert.deepEqual({ state: s.state, message: s.message }, { state: "failed", message: "It reported nothing for a day, so it was marked failed." });
    assert.equal((await row(recent)).state, "running");
    assert.equal(await row(old), null, "finished more than 30 days ago: deleted");
    assert.ok(await row(kept), "finished 29 days ago: kept");
    assert.ok((await notices(marketer)).some((n) => n.title === "Failed: Silent import"));
  });

  test("uninstall ends the plugin's running work as failed and tells who started it", async () => {
    const leaving = "leaving-reporter";
    await install(bundle({ name: leaving, scopes: ["activity.report"] }));
    const h = (await stubAs(marketer, leaving, "ACTIVITY", "start", [{ title: "Long sync" }])).value as string;
    const res = await A.post(`/plugins/${leaving}/uninstall`, { deleteData: false }, owner);
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
    assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
    const e = (await A.get(`/activity/plugin:${h}`, owner)).body.activity;
    assert.deepEqual({ state: e.state, message: e.message }, { state: "failed", message: `The plugin ${leaving} was uninstalled.` });
    const told = (await notices(marketer)).find((n) => n.title === "Failed: Long sync");
    assert.ok(told, "the Marketer who started it is told");
    assert.equal(told.body, `The plugin ${leaving} was uninstalled.`);
  });

  test("deleting a contact on request sweeps their address out of activity titles and messages", async () => {
    const c = (await stubOk(p, "CRM", "upsertContact", [{ email: "gone@example.com", name: "Gone" }])).contact.id as string;
    const h = (await stubOk(p, "ACTIVITY", "start", [{ title: "Import of gone@example.com" }])) as string;
    await stubOk(p, "ACTIVITY", "progress", [h, { message: `Waiting on ${c}` }]);
    assert.equal((await A.post(`/contacts/${c}/delete`, {}, owner)).status, 200);
    const e = (await A.get(`/activity/plugin:${h}`, owner)).body.activity;
    assert.deepEqual({ title: e.title, message: e.message }, { title: "Import of [deleted contact]", message: "Waiting on [deleted contact]" });
  });

  test("a store page of 100 rows asks for their status in one call", async () => {
    // Deployed D1 refuses a query with more than 100 bound values; the local
    // runtime does not, so this checks the answer and the code passes the
    // ids as one JSON value (json_each), whatever their number.
    const ids = [item1, ...Array.from({ length: 99 }, (_, i) => `row-${i}`)];
    const r = await A.get(`/activity?${ids.map((i) => `item=${i}`).join("&")}`, staff);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.activity.length >= 1 && r.body.activity.every((e: any) => ids.includes(e.item)));
  });

  test("MCP reads the same record, its text wrapped", async () => {
    const h = (await stubAs(owner, p, "ACTIVITY", "start", [{ title: "Import for MCP", total: 10, item: itemMcp }])).value as string;
    await stubOk(p, "ACTIVITY", "progress", [h, { done: 4, message: "Four in" }]);
    const list = await tool("list_activity", { item: itemMcp });
    assert.equal(list.isError, false, JSON.stringify(list.value));
    const [e] = list.value.activity;
    assert.deepEqual({ id: e.id, state: e.state, done: e.done, total: e.total, title: e.title, message: e.message }, {
      id: `plugin:${h}`,
      state: "running",
      done: 4,
      total: 10,
      title: { kind: "untrusted_text", text: "Import for MCP", source: "plugin" },
      message: { kind: "untrusted_text", text: "Four in", source: "plugin" },
    });
    const one = await tool("get_activity", { id: `plugin:${h}` });
    assert.deepEqual(one.value.activity, e);
    const app = (await A.get(`/activity/plugin:${h}`, staff)).body.activity;
    assert.deepEqual({ ...app, title: e.title, message: e.message, link: e.link }, e, "the app reads the same record");
    assert.equal((await tool("get_activity", { id: "plugin:nope" })).isError, true);
  });
});

describe("sends: n of m sent, the rest tomorrow", () => {
  const p = "day-mailer";
  let ids: string[];
  before(async () => {
    await install(bundle({ name: p, scopes: ["gate.send", "crm.contacts.write"], mail: true }));
    ids = [];
    for (const n of [1, 2, 3]) ids.push((await stubOk(p, "CRM", "upsertContact", [{ email: `day-${n}@example.com`, name: `Day ${n}` }])).contact.id);
  });

  test("a waiting approval shows on its item; once approved, emails over the daily limit show as waiting for tomorrow, on the item, in Activity and over MCP", async () => {
    const subject = "Spring news";
    const item = await stubOk(p, "STORE", "save", [`${p}.notice`, { name: subject, data: { subject, html: `<p>${subject}</p>`, text: subject, to: ids } }]);
    const ticket = await stubAs(marketer, p, "GATE", "ask", [{ item: item.id }]);
    assert.equal(ticket.ok, true, JSON.stringify(ticket));
    const approvalId = ticket.value.approvalId as string;

    // Waiting for approval, on the item, for who may read the ticket.
    let [e] = (await activityOf(owner, item.id)).activity;
    assert.deepEqual({ id: e.id, kind: e.kind, state: e.state, message: e.message, item: e.item }, { id: `approval:${approvalId}`, kind: "approval", state: "waiting", message: "Waiting for approval", item: item.id });
    assert.equal((await activityOf(staff, item.id)).activity.length, 0, "Staff may not read this ticket");

    // Room for one email today.
    const already = (await A.get("/settings/sending", owner)).body.sentToday as number;
    assert.equal((await A.post("/settings/sending", { dailyMessages: already + 1 }, owner)).status, 200);
    const card = (await A.get(`/approvals/${approvalId}`, owner)).body.approval;
    assert.equal((await A.post(`/approvals/${approvalId}/decision`, { decision: "approve", shownDigest: await payloadDigest(card.payload) }, owner)).status, 200);
    const sent = await sendMail((b, m, args) => stubOk(p, b, m, args), item.id, { subject, html: `<p>${subject}</p>`, text: subject });
    assert.deepEqual(Object.values(sent).map((s) => s.status).sort(), ["queued", "queued", "sent"]);

    [e] = (await activityOf(staff, item.id)).activity;
    assert.deepEqual(
      { id: e.id, kind: e.kind, plugin: e.plugin, state: e.state, done: e.done, total: e.total, message: e.message, item: e.item },
      { id: `send:${approvalId}`, kind: "send", plugin: p, state: "waiting", done: 1, total: 3, message: "1 of 3 sent, the rest tomorrow", item: item.id },
    );
    assert.equal(e.title, `Emails: ${subject}`);
    const all = await activityOf(staff);
    assert.ok(all.activity.some((x) => x.id === e.id && x.message === "1 of 3 sent, the rest tomorrow"));
    assert.ok(all.running >= 1);
    // Waiting for tomorrow is not moving: the app does not poll for it.
    const s = await summaryOf(staff);
    assert.ok(s.running >= 1);
    // MCP: "how is the campaign going?"
    const viaMcp = (await tool("list_activity", { item: item.id })).value.activity[0];
    assert.equal(viaMcp.id, `send:${approvalId}`);
    assert.deepEqual(viaMcp.message, { kind: "untrusted_text", text: "1 of 3 sent, the rest tomorrow", source: "plugin" });
    assert.deepEqual((await tool("get_activity", { id: `send:${approvalId}` })).value.activity.message.text, "1 of 3 sent, the rest tomorrow");

    // Once the wait is over the queued emails are due, not held: they move.
    assert.ok((await k.post(`/test/sends/${approvalId}/due`, {})).body.changed >= 1);
    [e] = (await activityOf(staff, item.id)).activity;
    assert.deepEqual({ state: e.state, message: e.message }, { state: "running", message: "1 of 3 sent" });
  });

  test("a send waiting on the plugin is done once the people left are sent to: a deleted contact does not keep it waiting", async () => {
    assert.equal((await A.post("/settings/sending", { dailyMessages: 1000 }, owner)).status, 200);
    const pair: string[] = [];
    for (const n of [4, 5]) pair.push((await stubOk(p, "CRM", "upsertContact", [{ email: `day-${n}@example.com`, name: `Day ${n}` }])).contact.id);
    const subject = "Pair news";
    const mail = { subject, html: `<p>${subject}</p>`, text: subject };
    const item = await stubOk(p, "STORE", "save", [`${p}.notice`, { name: subject, data: { ...mail, to: pair } }]);
    const approvalId = (await stubAs(owner, p, "GATE", "ask", [{ item: item.id }])).value.approvalId as string;
    const card = (await A.get(`/approvals/${approvalId}`, owner)).body.approval;
    assert.equal((await A.post(`/approvals/${approvalId}/decision`, { decision: "approve", shownDigest: await payloadDigest(card.payload) }, owner)).status, 200);
    assert.equal((await stubOk(p, "GATE", "send", [{ under: item.id, to: pair[0], ...mail }])).status, "sent");
    let [e] = (await activityOf(owner, item.id)).activity;
    assert.deepEqual({ state: e.state, message: e.message }, { state: "waiting", message: "1 of 2 sent; the plugin has not sent the rest yet" });
    assert.equal((await A.post(`/contacts/${pair[1]}/delete`, {}, owner)).status, 200);
    [e] = (await activityOf(owner, item.id)).activity;
    assert.deepEqual({ state: e.state, done: e.done, message: e.message }, { state: "done", done: 1, message: "1 of 2 sent" });
  });
});
