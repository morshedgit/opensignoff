// Issue #427: failures in a plugin's automations are seen (F-07), and one
// failed step never ends a ticket's Workflow (F-08).
//
// - A handler that fails an event after its retries, a cron that fails and
//   an approvalDecided handler that fails each write an attention line in
//   the plugin's log, mark the plugin as failing on the Plugins grid, and
//   tell the Owners, once a day per plugin.
// - A ticket whose approver notices cannot be written still waits for its
//   decision and tells its plugin; a pending ticket whose Workflow is not
//   running is started again by the sweep.
//
// Local runtime only (wrangler's workerd).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Bundle } from "../contract/v0/validate.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
});

after(async () => {
  await k?.stop();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}

async function install(b: Bundle) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
}
async function act(plugin: string, action: string, input: unknown = {}) {
  const res = await k.post(`/test/plugins/${plugin}/actions/${action}`, { input });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.result;
}
const attention = async (plugin: string) => ((await A.get(`/plugins/${plugin}/log?attention=1`, owner)).body.log as { kind: string; message: string; data: any }[]).map((l) => l.kind);
const failingNotices = async (plugin: string) => ((await A.get("/notifications", owner)).body.notifications as { title: string }[]).filter((n) => n.title === `Plugin ${plugin} is failing`);
const logOf = async (plugin: string) => ((await act(plugin, "sql", { s: "SELECT what FROM log ORDER BY id" })).value as { what: string }[]).map((r) => r.what);

// A plugin whose handlers throw when `fail` is set, and which records what
// it was told otherwise.
function plugin(name: string, fail: boolean): Bundle {
  const b = bundle({
    name,
    scopes: ["events.emit", "events.subscribe", "approvals.request"],
    actions: ["ask", "emit", "sql"],
    migrations: ["CREATE TABLE log (id INTEGER PRIMARY KEY, what TEXT NOT NULL);"],
    events: { emits: [{ type: `${name}.ping`, description: "Ping." }], subscribes: [`${name}.ping`] },
    worker: `
const FAIL = ${fail};
export default {
  actions: {
    async ask(_input: any, ctx: any) {
      const t = await ctx.env.APPROVALS.request({ title: "Alert test", items: [{ kind: "text", label: "Copy", text: "Yes?" }] });
      return { approvalId: t.approvalId };
    },
    async emit(_input: any, ctx: any) { await ctx.env.EVENTS.emit(${JSON.stringify(`${name}.ping`)}, { n: 1 }); return { ok: true }; },
    sql(input: any, ctx: any) { return { ok: true, value: ctx.sql.exec(input.s).toArray() }; },
  },
  events: {
    ${JSON.stringify(`${name}.ping`)}: async (_event: any, ctx: any) => {
      if (FAIL) throw new Error("the handler broke");
      ctx.sql.exec("INSERT INTO log (what) VALUES ('handled')");
    },
  },
  crons: {
    tick(ctx: any) {
      if (FAIL) throw new Error("the cron broke");
      ctx.sql.exec("INSERT INTO log (what) VALUES ('cron')");
    },
  },
  approvalDecided(status: any, ctx: any) {
    if (FAIL) throw new Error("the decision handler broke");
    ctx.sql.exec("INSERT INTO log (what) VALUES (?)", "decided " + status.state);
  },
};
`,
  });
  const m = JSON.parse(b["manifest.json"]);
  m.crons = [{ name: "tick", schedule: "* * * * *", description: "Every minute." }];
  b["manifest.json"] = JSON.stringify(m);
  return b;
}

describe("failures in a plugin's automations are seen (issue #427, F-07)", () => {
  const name = `flaky-${process.pid % 1000}`;
  before(async () => {
    await install(plugin(name, true));
  });

  test("a handler that fails an event after its retries: an attention line, the plugin is failing, the Owners are told", async () => {
    assert.deepEqual(await act(name, "emit"), { ok: true });
    await until("the event.failed line", async () => (await attention(name)).includes("event.failed"));
    const plugins = (await A.get("/plugins", owner)).body.plugins as { name: string; failing?: boolean }[];
    assert.equal(plugins.find((p) => p.name === name)?.failing, true);
    assert.equal((await failingNotices(name)).length, 1);
  });

  test("a cron that fails and an approvalDecided handler that fails: attention lines, and still one notice that day", async () => {
    const res = await k.request("GET", `/cdn-cgi/handler/scheduled?cron=${encodeURIComponent("* * * * *")}&time=${Date.parse("2026-06-15T10:07:00Z")}`);
    assert.equal(res.status, 200, String(res.body));
    await until("the cron.failed line", async () => (await attention(name)).includes("cron.failed"));
    const { approvalId } = await act(name, "ask");
    const ok = await k.post(`/test/approvals/${approvalId}/approve`, { userId: owner.user.id });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    await until("the approval.handler_failed line", async () => (await attention(name)).includes("approval.handler_failed"));
    assert.equal((await failingNotices(name)).length, 1, "at most one notice a day per plugin");
  });
});

describe("one failed step never ends a ticket's Workflow (issue #427, F-08)", () => {
  const name = `patient-${process.pid % 1000}`;
  before(async () => {
    await install(plugin(name, false));
  });

  test("approver notices that cannot be written, even after their retries: the ticket still waits and its plugin is told", async () => {
    assert.equal((await k.post("/test/tickets/fail-notices", { n: 4 })).status, 200);
    try {
      const { approvalId } = await act(name, "ask");
      const ok = await k.post(`/test/approvals/${approvalId}/approve`, { userId: owner.user.id });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      await until("approvalDecided", async () => (await logOf(name)).includes("decided approved"), 45_000);
    } finally {
      await k.post("/test/tickets/fail-notices", { n: 0 });
    }
  });

  test("a pending ticket whose Workflow is not running is started again by the sweep, then decided as usual", async () => {
    const { approvalId } = await act(name, "ask");
    await until("the ticket's Workflow", async () => ["waiting", "running"].includes((await k.get(`/test/tickets/${approvalId}/status`)).body.status));
    assert.equal((await k.post(`/test/tickets/${approvalId}/terminate`, {})).status, 200);
    await until("the Workflow to end", async () => (await k.get(`/test/tickets/${approvalId}/status`)).body.status === "terminated");
    // Too new for the sweep: left alone.
    assert.deepEqual((await k.post("/test/tickets/sweep", { now: Date.now() })).body.restarted, []);
    const swept = await k.post("/test/tickets/sweep", { now: Date.now() + 10 * 60_000 });
    assert.ok((swept.body.restarted as string[]).includes(approvalId), JSON.stringify(swept.body));
    await until("the restarted Workflow", async () => ["waiting", "running"].includes((await k.get(`/test/tickets/${approvalId}/status`)).body.status));
    const ok = await k.post(`/test/approvals/${approvalId}/approve`, { userId: owner.user.id });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    await until("approvalDecided", async () => (await logOf(name)).filter((w) => w === "decided approved").length === 2);
  });

  test("with more pending tickets than one sweep looks at, a stopped one is still found by a later sweep", async () => {
    for (let i = 0; i < 26; i++) await act(name, "ask");
    const { approvalId } = await act(name, "ask");
    await until("the ticket's Workflow", async () => ["waiting", "running"].includes((await k.get(`/test/tickets/${approvalId}/status`)).body.status));
    assert.equal((await k.post(`/test/tickets/${approvalId}/terminate`, {})).status, 200);
    await until("the Workflow to end", async () => (await k.get(`/test/tickets/${approvalId}/status`)).body.status === "terminated");
    // At least 27 wait, so it takes two sweeps of 25 at most (one every 10 minutes).
    const later = Date.now() + 10 * 60_000;
    const found: string[] = [];
    for (let turn = 0; turn < 2; turn++) found.push(...((await k.post("/test/tickets/sweep", { now: later + turn * 10 * 60_000 })).body.restarted as string[]));
    assert.ok(found.includes(approvalId), JSON.stringify(found));
  });
});
