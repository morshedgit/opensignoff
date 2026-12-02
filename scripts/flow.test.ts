// Issue #4, part 2: the approval queue API (with shownDigest), approvers,
// request validation, assets, notify, events, plugin workflows in a real
// Cloudflare Workflow (local runtime), approval waits with approve, reject,
// request-changes and no-reply paths, and cron.
//
// Waits are short and real (seconds). Multi-day waits were not run.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Bundle } from "../contract/v0/validate.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, OPEN_INPUT, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let staff: Session;

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  marketer = await A.addUser(owner, "marketer", "m@example.test");
  staff = await A.addUser(owner, "staff", "s@example.test");
});

after(async () => {
  await k?.stop();
});

let counter = 0;
const uniqueName = (prefix = "f") => `${prefix}-${process.pid % 1000}-${++counter}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}

async function install(b: Bundle) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
}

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
async function act(plugin: string, action: string, input: unknown = {}) {
  const res = await k.post(`/test/plugins/${plugin}/actions/${action}`, { input });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.result;
}
const logOf = async (plugin: string) => ((await act(plugin, "sql", { s: "SELECT what FROM log ORDER BY id" })).value as { what: string }[]).map((r) => r.what);
const fakeLog = async (plugin: string) => (await k.get(`/test/fake-core/log?plugin=${plugin}`)).body.entries as { binding: string; method: string; args: any[] }[];

// The shell's view of one approval, as the Owner (or `as`) sees it.
async function shown(id: string, as: Session = owner) {
  const r = await A.get("/approvals?state=all", as);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return (r.body.approvals as any[]).find((a) => a.approvalId === id);
}
async function decide(id: string, decision: string, opts: { as?: Session; comment?: string; digest?: string | null } = {}) {
  const as = opts.as ?? owner;
  let digest = opts.digest;
  if (digest === undefined) digest = await payloadDigest((await shown(id, as)).payload);
  const body: Record<string, unknown> = { decision };
  if (opts.comment !== undefined) body.comment = opts.comment;
  if (digest !== null) body.shownDigest = digest;
  return A.post(`/approvals/${id}/decision`, body, as);
}

// ---------------------------------------------------------------------------
// A plugin that exercises workflows, approvals, events, crons and
// approvalDecided. Every call it runs leaves a line in its own `log` table.
// ---------------------------------------------------------------------------

function flowWorker(subscribes: string[]): string {
  const events = subscribes
    .map(
      (t) => `${JSON.stringify(t)}: async (event: any, ctx: any) => {
        ctx.sql.exec("INSERT INTO log (what) VALUES (?)", "event:" + event.type + ":" + event.source + ":" + event.payload.kind + ":" + ctx.origin);
        if (event.type.endsWith(".ping")) await ctx.env.WORKFLOWS.start("flow", { s: "from-event" });
      },`,
    )
    .join("\n");
  return `
async function attempt(fn: () => unknown) {
  try { return { ok: true, value: await fn() }; }
  catch (err: any) { return { ok: false, error: String(err?.message ?? err) }; }
}
export default {
  actions: {
    call(input: any, ctx: any) {
      const o = input.o;
      return attempt(() => ctx.env[o.binding][o.method](...(o.args ?? [])));
    },
    sql(input: any, ctx: any) { return attempt(() => ctx.sql.exec(input.s).toArray()); },
    mark(input: any, ctx: any) {
      ctx.sql.exec("INSERT INTO log (what) VALUES (?)", "mark:" + (input.s ?? "") + ":" + ctx.origin);
      return { ok: true };
    },
    async ask(input: any, ctx: any) {
      const t = await ctx.env.APPROVALS.request({
        title: "Holiday design " + (input.s ?? ""),
        items: [{ kind: "text", label: "Copy", text: "Sale " + (input.s ?? "") }],
        ...(input.o?.expiresIn ? { expiresIn: input.o.expiresIn } : {}),
      });
      ctx.sql.exec("INSERT INTO log (what) VALUES (?)", "ask:" + (input.s ?? "") + ":" + ctx.origin);
      return { approvalId: t.approvalId };
    },
    borrow(input: any) { return { approvalId: input.s }; },
    boom() { throw new Error("boom from the plugin"); },
    start(input: any, ctx: any) {
      return attempt(() => ctx.env.WORKFLOWS.start(input.o.name, { s: input.s, ...(input.o.expiresIn ? { o: { expiresIn: input.o.expiresIn } } : {}) }, input.o.key ? { key: input.o.key } : undefined));
    },
  },
  events: {
    ${events}
  },
  crons: {
    tick(ctx: any) { ctx.sql.exec("INSERT INTO log (what) VALUES (?)", "cron:tick:" + ctx.origin); },
    never(ctx: any) { ctx.sql.exec("INSERT INTO log (what) VALUES (?)", "cron:never:" + ctx.origin); },
    exact(ctx: any) { ctx.sql.exec("INSERT INTO log (what) VALUES (?)", "cron:exact:" + ctx.origin); },
  },
  approvalDecided(status: any, ctx: any) {
    ctx.sql.exec("INSERT INTO log (what) VALUES (?)", "decided:" + status.approvalId + ":" + status.state + ":" + ctx.origin);
  },
};
`;
}

function flowBundle(name: string, opts: { subscribes?: string[]; extraScopes?: string[] } = {}): Bundle {
  const subscribes = opts.subscribes ?? [];
  const b = bundle({
    name,
    scopes: ["workflows.run", "approvals.request", ...(subscribes.length ? ["events.subscribe"] : []), ...(opts.extraScopes ?? [])],
    actions: ["call", "sql", "mark", "ask", "start", "borrow", "boom"],
    worker: flowWorker(subscribes),
    migrations: ["CREATE TABLE log (id INTEGER PRIMARY KEY, what TEXT NOT NULL);"],
    ...(subscribes.length ? { events: { subscribes } } : {}),
  });
  const m = JSON.parse(b["manifest.json"]);
  m.actions = m.actions.map((a: { name: string }) => ({ ...a, inputSchema: OPEN_INPUT }));
  m.crons = [
    { name: "tick", schedule: "* * * * *", description: "Every minute." },
    { name: "never", schedule: "0 0 1 1 *", description: "Once a year." },
    { name: "exact", schedule: "7 10 15 6 *", description: "10:07 UTC on 15 June." },
  ];
  m.workflows = [
    { name: "flow", description: "Mark, wait, ask for sign-off, mark.", steps: [{ call: "mark" }, { sleep: "2 seconds" }, { call: "ask" }, { call: "mark" }] },
    { name: "long", description: "A long sleep.", steps: [{ sleep: "1 hour" }, { call: "mark" }] },
    { name: "broken", description: "A step that fails.", steps: [{ call: "boom" }, { call: "mark" }] },
    { name: "borrow", description: "Returns some approval id, then marks.", steps: [{ call: "borrow" }, { call: "mark" }] },
  ];
  b["manifest.json"] = JSON.stringify(m, null, 2);
  return b;
}

async function startFlow(plugin: string, s: string, o: Record<string, unknown> = {}) {
  const r = await act(plugin, "start", { s, o: { name: "flow", ...o } });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.value.instanceId as string;
}
// The kernel's view of a run, with its outcome (test route). The plugin's own
// WORKFLOWS.get returns only the contract's WorkflowStatus fields.
const runOf = async (plugin: string, id: string) => (await k.get(`/test/workflow-runs/${plugin}/${id}`)).body;
async function pendingAsk(plugin: string, s: string): Promise<string> {
  return until(`the ask of ${s}`, async () => {
    const rows = (await A.get(`/approvals?plugin=${plugin}`, owner)).body.approvals as any[];
    return rows.find((a) => a.scope === "approvals.request" && JSON.stringify(a.payload).includes(`Sale ${s}`))?.approvalId;
  });
}

// ---------------------------------------------------------------------------
// Durable workflows with approval waits
// ---------------------------------------------------------------------------

describe("plugin workflows run in a Cloudflare Workflow and wait for sign-off", () => {
  const p = uniqueName("wf");
  before(async () => {
    await install(flowBundle(p));
  });

  test("approve: mark, sleep, ask, then the run is parked (reported as waiting) until approved, then continues", async () => {
    const id = await startFlow(p, "a1");
    const approvalId = await pendingAsk(p, "a1");
    assert.deepEqual(await logOf(p), ["mark:a1:workflow", "ask:a1:workflow"]);
    // Parked in waitForEvent. Locally the runtime says "running" (issue #10);
    // the kernel reports "waiting" from its own phase record.
    await sleep(1500);
    const parked = await stubOk(p, "WORKFLOWS", "get", [id]);
    assert.equal(parked.state, "waiting", JSON.stringify(parked));
    assert.deepEqual(Object.keys(parked).sort(), ["instanceId", "startedAt", "state", "workflow"], "exactly the contract's WorkflowStatus");
    assert.equal(parked.workflow, "flow");
    assert.deepEqual(await logOf(p), ["mark:a1:workflow", "ask:a1:workflow"], "nothing ran while waiting");
    const r = await decide(approvalId, "approve");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.approval.state, "approved");
    const done = await until("the run to complete", async () => {
      const s = await runOf(p, id);
      return s.state === "complete" ? s : null;
    });
    assert.deepEqual(done.outcome, { outcome: "complete" });
    const log = await logOf(p);
    assert.deepEqual(log.filter((l) => l.startsWith("mark") || l.startsWith("ask")), ["mark:a1:workflow", "ask:a1:workflow", "mark:a1:workflow"]);
    await until("approvalDecided", async () => (await logOf(p)).includes(`decided:${approvalId}:approved:approval`));
  });

  for (const [decision, state, comment] of [
    ["reject", "rejected", undefined],
    ["request_changes", "changes_requested", "Use the red banner."],
  ] as const) {
    test(`${decision}: the run stops at the approval and the last step never runs`, async () => {
      const s = `${decision}-1`;
      const id = await startFlow(p, s);
      const approvalId = await pendingAsk(p, s);
      const r = await decide(approvalId, decision, { comment });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.approval.state, state);
      if (comment) assert.equal(r.body.approval.comment, comment);
      const done = await until("the run to stop", async () => {
        const st = await runOf(p, id);
        return st.state === "complete" ? st : null;
      });
      assert.deepEqual(done.outcome, { outcome: "stopped", step: 2, approvalId, state });
      assert.deepEqual((await logOf(p)).filter((l) => l.endsWith(`:${s}:workflow`)), [`mark:${s}:workflow`, `ask:${s}:workflow`]);
      await until("approvalDecided", async () => (await logOf(p)).includes(`decided:${approvalId}:${state}:approval`));
      const status = await stubOk(p, "APPROVALS", "get", [approvalId]);
      assert.equal(status.state, state);
      if (comment) assert.deepEqual(status.comment, { kind: "untrusted_text", text: comment, source: "approver_comment" });
    });
  }

  test("no reply: the ticket expires after its wait times out (3 seconds), the run stops, and a late decision is refused", async () => {
    const s = "noreply-1";
    const started = Date.now();
    const id = await startFlow(p, s, { expiresIn: "3 seconds" });
    const approvalId = await pendingAsk(p, s);
    const expired = await until("the ticket to expire", async () => {
      const a = await shown(approvalId);
      return a.state === "expired" ? a : null;
    });
    assert.ok(Date.now() - started >= 3000, "not before its time");
    assert.ok(expired.decidedAt);
    assert.equal(expired.decidedBy, undefined, "nobody decided it");
    const done = await until("the run to stop", async () => {
      const st = await runOf(p, id);
      return st.state === "complete" ? st : null;
    });
    assert.deepEqual(done.outcome, { outcome: "stopped", step: 2, approvalId, state: "expired" });
    const late = await decide(approvalId, "approve", { digest: await payloadDigest(expired.payload) });
    assert.equal(late.status, 409);
    assert.equal(late.body.error.code, "approval.decided");
    await until("approvalDecided", async () => (await logOf(p)).includes(`decided:${approvalId}:expired:approval`));
  });

  test("a start with the same key returns the same run; the run belongs to its plugin only", async () => {
    const key = `visit-${Date.now()}`;
    const a = await act(p, "start", { s: "k1", o: { name: "long", key } });
    const b = await act(p, "start", { s: "k1", o: { name: "long", key } });
    assert.equal(a.value.instanceId, b.value.instanceId);
    const other = uniqueName("wf");
    await install(flowBundle(other));
    const c = await act(other, "start", { s: "k1", o: { name: "long", key } });
    assert.notEqual(c.value.instanceId, a.value.instanceId, "another plugin's key does not collide");
    assert.equal(await stubOk(other, "WORKFLOWS", "get", [a.value.instanceId]), null, "cannot see another plugin's run");
    const cancel = await stub(other, "WORKFLOWS", "cancel", [a.value.instanceId]);
    assert.equal(cancel.ok, false);
    assert.match(cancel.error!, /no such workflow run/);
    assert.equal((await runOf(p, a.value.instanceId)).state === "cancelled", false);
  });

  test("negative: a run waits only for a ticket its own plugin created", async () => {
    const other = uniqueName("wf");
    await install(flowBundle(other));
    const foreign = (await stubOk(other, "APPROVALS", "request", [{ title: "Other", items: [{ kind: "text", label: "x", text: "y" }] }])).approvalId;
    const r = await act(p, "start", { s: foreign, o: { name: "borrow" } });
    await until("the run to complete without waiting", async () => (await runOf(p, r.value.instanceId)).state === "complete");
    assert.ok((await logOf(p)).includes(`mark:${foreign}:workflow`));
    assert.equal((await shown(foreign)).state, "pending");
  });

  test("a failing call step ends the run as failed and runs nothing after it", async () => {
    const r = await act(p, "start", { s: "broken-1", o: { name: "broken" } });
    const done = await until("the run to end", async () => {
      const st = await runOf(p, r.value.instanceId);
      return st.state === "complete" ? st : null;
    });
    assert.equal(done.outcome.outcome, "failed");
    assert.equal(done.outcome.step, 0);
    assert.match(done.outcome.error, /boom from the plugin/);
    assert.ok(!(await logOf(p)).includes("mark:broken-1:workflow"));
  });

  test("cancel stops a sleeping run", async () => {
    const r = await act(p, "start", { s: "c1", o: { name: "long" } });
    await until("sleeping", async () => (await runOf(p, r.value.instanceId)).state === "waiting");
    await stubOk(p, "WORKFLOWS", "cancel", [r.value.instanceId]);
    await until("cancelled", async () => (await runOf(p, r.value.instanceId)).state === "cancelled");
  });

  test("negative: an undeclared workflow, a non-object input and an empty key are refused", async () => {
    for (const [args, re] of [
      [["nope", {}], /not declared/],
      [["flow", "x"], /input must be an object/],
      [["flow", {}, { key: "" }], /key must be/],
    ] as const) {
      const r = await stub(p, "WORKFLOWS", "start", args as unknown as unknown[]);
      assert.equal(r.ok, false, JSON.stringify(args));
      assert.match(r.error!, re);
    }
  });
});

// ---------------------------------------------------------------------------
// Approval API: digest, decisions, approvers, item checks
// ---------------------------------------------------------------------------

describe("approval API: shownDigest, decisions and who may decide", () => {
  const p = uniqueName("ap");
  before(async () => {
    await install(flowBundle(p));
  });
  const ask = async (items: unknown[] = [{ kind: "text", label: "Copy", text: "Sale!" }], extra: Record<string, unknown> = {}) =>
    stub(p, "APPROVALS", "request", [{ title: "Install Salon walk-ins 9.9.9", items, ...extra }]);

  test("the shell view keeps the plugin and scope apart from the plugin-written title", async () => {
    const t = await ask();
    const a = await shown(t.value.approvalId);
    assert.equal(a.scope, "approvals.request");
    assert.deepEqual(a.plugin, { name: p, displayName: `Test ${p}`, version: "1.0.0" });
    assert.deepEqual(a.payload, { kind: "request", title: "Install Salon walk-ins 9.9.9", items: [{ kind: "text", label: "Copy", text: "Sale!" }] });
    const notes = await until("the Owner's notification", async () => {
      const n = (await A.get("/notifications", owner)).body.notifications as any[];
      return n.find((x) => x.title === `Sign-off requested by plugin ${p}`);
    });
    assert.equal(notes.body, "Permission used: approvals.request. Open the approval inbox to see exactly what it asks for.");
    assert.doesNotMatch(JSON.stringify(notes), /Install Salon/, "the plugin's title is not in kernel text");
  });

  test("negative: approve without a digest, with a wrong digest, and request_changes without a comment are refused", async () => {
    const t = await ask();
    const id = t.value.approvalId;
    const none = await decide(id, "approve", { digest: null });
    assert.equal(none.status, 400);
    assert.equal(none.body.error.code, "digest.required");
    const wrong = await decide(id, "approve", { digest: "0".repeat(64) });
    assert.equal(wrong.status, 409);
    assert.equal(wrong.body.error.code, "approval.changed");
    const noComment = await decide(id, "request_changes", { comment: "  " });
    assert.equal(noComment.status, 400);
    assert.equal(noComment.body.error.code, "comment.required");
    const bad = await A.post(`/approvals/${id}/decision`, { decision: "maybe" }, owner);
    assert.equal(bad.status, 400);
    assert.equal((await shown(id)).state, "pending", "nothing was decided");
  });

  test("negative: decided twice is refused; reject works without a digest", async () => {
    const t = await ask();
    const id = t.value.approvalId;
    assert.equal((await decide(id, "reject", { digest: null })).status, 200);
    const again = await decide(id, "approve");
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, "approval.decided");
    assert.equal((await A.post(`/approvals/does-not-exist/decision`, { decision: "reject" }, owner)).body.error.code, "approval.unknown");
  });

  test("negative: an upgrade view goes stale when another version is installed first; its old digest is refused", async () => {
    const name = uniqueName("up");
    await install(bundle({ name }));
    const r1 = await k.post(`/test/plugins/${name}/upgrade`, { bundle: bundle({ name, version: "1.0.1" }) });
    const r2 = await k.post(`/test/plugins/${name}/upgrade`, { bundle: bundle({ name, version: "1.0.2" }) });
    const first = await shown(r1.body.ticket.approvalId);
    assert.equal(first.scope, null);
    assert.equal(first.payload.kind, "plugin_upgrade");
    assert.match(first.payload.installed["manifest.json"], /"1\.0\.0"/);
    const oldDigest = await payloadDigest(first.payload);
    assert.equal((await decide(r2.body.ticket.approvalId, "approve")).status, 200);
    const stale = await decide(r1.body.ticket.approvalId, "approve", { digest: oldDigest });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, "approval.changed");
  });

  test("an install ticket shows the bundle; only the Owner sees or decides it", async () => {
    const name = uniqueName("inst");
    const r = await k.post("/test/plugins/install", { bundle: bundle({ name }) });
    const a = await shown(r.body.ticket.approvalId);
    assert.equal(a.scope, null);
    assert.equal(a.payload.kind, "plugin_install");
    assert.deepEqual(Object.keys(a.payload.next).sort(), ["manifest.json", "migrations/0001_m1.sql", "ui.json", "worker.ts"]);
    for (const s of [marketer, staff]) {
      assert.equal(await shown(r.body.ticket.approvalId, s), undefined);
      const d = await A.post(`/approvals/${r.body.ticket.approvalId}/decision`, { decision: "approve", shownDigest: await payloadDigest(a.payload) }, s);
      assert.equal(d.status, 404, "not visible, so not decidable");
    }
    assert.equal((await decide(r.body.ticket.approvalId, "approve")).status, 200);
    const list = (await A.get("/plugins", staff)).body.plugins.map((x: { name: string }) => x.name);
    assert.ok(list.includes(name));
  });

  test("a named approver who is a workspace user sees and decides it; others cannot", async () => {
    const t = await ask(undefined, { approver: { userId: marketer.user.id } });
    assert.equal(t.ok, true, JSON.stringify(t));
    const id = t.value.approvalId;
    assert.equal(await shown(id, staff), undefined);
    assert.equal((await A.post(`/approvals/${id}/decision`, { decision: "reject" }, staff)).status, 404);
    const mine = await shown(id, marketer);
    assert.equal(mine.state, "pending");
    await until("the approver's notification", async () => ((await A.get("/notifications", marketer)).body.notifications as any[]).some((n) => n.title === `Sign-off requested by plugin ${p}`));
    const r = await decide(id, "approve", { as: marketer });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.approval.decidedBy, { userId: marketer.user.id });
  });

  test("negative: an approver who is not an active workspace user is refused at creation", async () => {
    const inv = await A.post("/users", { email: "pending@example.test", name: "Pending", role: "staff" }, owner);
    for (const approver of [{ userId: "no-such-user" }, { userId: inv.body.user.id }, { email: "client@example.test" }]) {
      const r = await ask(undefined, { approver });
      assert.equal(r.ok, false, JSON.stringify(approver));
      assert.match(r.error!, /approver/);
    }
  });

  test("negative: APPROVALS.request checks items at creation: kinds, fields, links, assets", async () => {
    const cases: [unknown, unknown, RegExp][] = [
      [[{ kind: "video", label: "Clip", url: "/x" }], undefined, /kind must be/],
      [[{ kind: "text", label: "No text" }], undefined, /text must be/],
      [[{ kind: "text", label: "", text: "x" }], undefined, /label must be/],
      [[{ kind: "text", label: "x", text: "y", extra: 1 }], undefined, /unknown field extra/],
      [[{ kind: "link", label: "x", url: "javascript:alert(1)" }], undefined, /http or https/],
      [[{ kind: "diff", label: "x", before: "a" }], undefined, /after must be/],
      [[{ kind: "asset", label: "x", assetId: "00000000-0000-0000-0000-000000000000" }], undefined, /no such asset/],
      [[{ kind: "asset", label: "x", assetId: "../../etc" }], undefined, /not an asset id/],
      [[{ kind: "asset", label: "x", assetId: "00000000-0000-0000-0000-000000000000", url: "https://evil.example/x.png" }], undefined, /unknown field url/],
      [[], undefined, /items must be/],
      [[{ kind: "text", label: "x", text: "y" }], { expiresIn: "2 years" }, /expiresIn/],
      [[{ kind: "text", label: "x", text: "y" }], { title: "t".repeat(201) }, /title must be/],
    ];
    for (const [items, extra, re] of cases) {
      const r = await ask(items as unknown[], (extra ?? {}) as Record<string, unknown>);
      assert.equal(r.ok, false, JSON.stringify(items));
      assert.match(r.error!, re);
    }
  });

  test("assets: uploaded by a person, served same-origin with nosniff and a sandbox CSP, shown with url and type", async () => {
    const png = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
    assert.equal((await A.post("/assets", { contentType: "image/png", data: png }, staff)).status, 403);
    assert.equal((await A.post("/assets", { contentType: "text/html", data: png }, marketer)).status, 400);
    const up = await A.post("/assets", { contentType: "image/png", data: png }, marketer);
    assert.equal(up.status, 201, JSON.stringify(up.body));
    const got = await k.request("GET", up.body.url, { headers: { cookie: staff.cookie } });
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("content-type"), "image/png");
    assert.equal(got.headers.get("x-content-type-options"), "nosniff");
    assert.equal(got.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal((await k.request("GET", up.body.url)).status, 401, "needs a session");
    const t = await ask([{ kind: "asset", label: "Banner", assetId: up.body.assetId }]);
    const a = await shown(t.value.approvalId);
    assert.deepEqual(a.payload.items, [{ kind: "asset", label: "Banner", assetId: up.body.assetId, url: `/api/assets/${up.body.assetId}`, contentType: "image/png" }]);
  });

  test("negative: expiry changes only a pending ticket whose time is up", async () => {
    const early = await ask();
    const e = await k.post(`/test/approvals/${early.value.approvalId}/expire`, {});
    assert.equal(e.body.changed, false, "not before expiresAt");
    const decided = await ask([{ kind: "text", label: "x", text: "y" }], { expiresIn: "2 seconds" });
    assert.equal((await decide(decided.value.approvalId, "approve")).status, 200);
    await sleep(2500);
    const late = await k.post(`/test/approvals/${decided.value.approvalId}/expire`, {});
    assert.equal(late.body.changed, false);
    assert.equal(late.body.approval.state, "approved", "a decided ticket stays decided");
  });

  test("state filter and newest first", async () => {
    const r = await A.get("/approvals?state=rejected", owner);
    assert.ok(r.body.approvals.length >= 1);
    assert.ok(r.body.approvals.every((a: { state: string }) => a.state === "rejected"));
    assert.equal((await A.get("/approvals?state=weird", owner)).status, 400);
    const all = (await A.get("/approvals?state=all", owner)).body.approvals as { createdAt: string }[];
    assert.deepEqual([...all].sort((x, y) => y.createdAt.localeCompare(x.createdAt)).map((x) => x.createdAt), all.map((x) => x.createdAt));
  });
});

// ---------------------------------------------------------------------------
// Notify
// ---------------------------------------------------------------------------

describe("notify: team notifications and approval-gated contact messages", () => {
  const p = uniqueName("nt");
  let contactId: string;
  before(async () => {
    await install(bundle({ name: p, scopes: ["notify.team", "notify.contact", "crm.contacts.write", "crm.timeline.read"] }));
    contactId = (await stubOk(p, "CRM", "upsertContact", [{ phone: "5550101010", name: "Client N" }])).contact.id;
  });

  test("NOTIFY.team reaches the chosen roles only; each user marks only their own as read", async () => {
    await stubOk(p, "NOTIFY", "team", [{ title: "Staff only note", body: "Restock gel.", roles: ["staff"] }]);
    const staffNotes = (await A.get("/notifications", staff)).body.notifications as any[];
    const n = staffNotes.find((x) => x.title === "Staff only note");
    assert.equal(n.source, p);
    assert.ok(!((await A.get("/notifications", owner)).body.notifications as any[]).some((x) => x.title === "Staff only note"));
    assert.equal((await A.post(`/notifications/${n.id}/read`, {}, owner)).status, 404, "not the Owner's");
    assert.equal((await A.post(`/notifications/${n.id}/read`, {}, staff)).status, 200);
    assert.ok(!((await A.get("/notifications?unread=1", staff)).body.notifications as any[]).some((x) => x.id === n.id));
    await stubOk(p, "NOTIFY", "team", [{ title: "Default to owners", body: "" }]);
    assert.ok(((await A.get("/notifications", owner)).body.notifications as any[]).some((x) => x.title === "Default to owners"));
    for (const bad of [{ title: "", body: "x" }, { title: "x", body: "y", roles: ["admin"] }, { title: "x", body: "y", userId: "u" }, { title: "x", body: "y", link: "https://evil.example" }]) {
      const r = await stub(p, "NOTIFY", "team", [bad]);
      assert.equal(r.ok, false, JSON.stringify(bad));
    }
  });

  test("a contact message shows its recipient, is sent only through a channel after approval, and is recorded on the timeline", async () => {
    const t = await stubOk(p, "NOTIFY", "contact", [{ contactId, channel: "sms", body: "Your refill is due." }]);
    const a = await shown(t.approvalId);
    assert.deepEqual(a.payload, {
      kind: "contact_message",
      message: { contactId, channel: "sms", body: "Your refill is due." },
      recipient: { contactId, name: "Client N", email: null, phone: "5550101010" },
    });
    assert.deepEqual((await fakeLog(p)).filter((e) => e.binding === "OUTBOUND"), [], "nothing sent while pending");
    const r = await decide(t.approvalId, "approve");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const sent = (await fakeLog(p)).filter((e) => e.binding === "OUTBOUND");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].args[0].to, "5550101010");
    assert.equal(sent[0].args[0].message.body, "Your refill is due.");
    const history = await stubOk(p, "CRM", "getHistory", [contactId]);
    const entry = history.find((h: any) => h.kind === "message.sent");
    assert.equal(entry.source, "core");
    assert.equal(entry.summary.text, `Sent via test-sms to 5550101010, approved in ${t.approvalId}`);
  });

  test("negative: if the contact's phone changed after the ticket was made, nothing is sent", async () => {
    const { contact } = await stubOk(p, "CRM", "upsertContact", [{ email: "moving@example.test", phone: "5550202020" }]);
    const t = await stubOk(p, "NOTIFY", "contact", [{ contactId: contact.id, channel: "sms", body: "Hi" }]);
    await stubOk(p, "CRM", "upsertContact", [{ email: "moving@example.test", phone: "5550303030" }]);
    const r = await decide(t.approvalId, "approve");
    assert.equal(r.status, 200);
    const after = await A.get("/approvals?state=approved", owner);
    assert.ok(after.body.approvals.some((x: { approvalId: string }) => x.approvalId === t.approvalId));
    const raw = (await k.get(`/test/approvals/${t.approvalId}`)).body;
    assert.equal(raw.result.value.ok, false);
    assert.match(raw.result.value.error, /changed after this was approved; nothing was sent/);
    assert.ok(!(await fakeLog(p)).some((e) => e.binding === "OUTBOUND" && e.args[0].approvalId === t.approvalId));
  });

  test("negative: unknown contact, a channel the contact cannot receive, and unknown fields are refused at creation", async () => {
    for (const [msg, re] of [
      [{ contactId: "nope", channel: "sms", body: "x" }, /does not exist/],
      [{ contactId, channel: "email", body: "x" }, /no email address/],
      [{ contactId, channel: "sms", body: "x", to: "+15550000000" }, /unknown field to/],
      [{ contactId, channel: "fax", body: "x" }, /channel/],
    ] as const) {
      const r = await stub(p, "NOTIFY", "contact", [msg]);
      assert.equal(r.ok, false, JSON.stringify(msg));
      assert.match(r.error!, re);
    }
  });

  test("negative: http.send refuses a header with a line break or control character, or a bad name, before a ticket exists", async () => {
    const name = uniqueName("hd");
    await install(bundle({ name, scopes: ["http.write"], http: { allowedHosts: ["api.partner.test"] } }));
    for (const headers of [{ "X-A": "1\r\n\r\n{\"fake\":1}" }, { "X-A": "a\u0001b" }, { "X-A": "a\u007fb" }, { "X A": "v" }]) {
      const r = await stub(name, "HTTP", "send", [{ url: "https://api.partner.test/x", method: "POST", headers, purpose: "x" }]);
      assert.equal(r.ok, false, JSON.stringify(headers));
    }
    assert.equal(((await A.get(`/approvals?plugin=${name}`, owner)).body.approvals as any[]).filter((a) => a.scope === "http.write").length, 0);
  });
});

// ---------------------------------------------------------------------------
// Events and cron
// ---------------------------------------------------------------------------

describe("events trigger workflows; core events; cron", () => {
  const emitter = uniqueName("em");
  const sub = uniqueName("sub");
  before(async () => {
    await install(bundle({ name: emitter, scopes: ["events.emit", "crm.contacts.write"], events: { emits: [{ type: `${emitter}.ping`, description: "Ping." }] } }));
    await install(flowBundle(sub, { subscribes: [`${emitter}.ping`, "crm.contact.created"], extraScopes: ["crm.contacts.read"] }));
  });

  test("an emitted event reaches the subscriber's handler, which starts one of its workflows", async () => {
    const r = await stubOk(emitter, "EVENTS", "emit", [`${emitter}.ping`, { n: 1 }]);
    assert.match(r.eventId, /^[0-9a-f-]{36}$/);
    await until("the event handler", async () => (await logOf(sub)).includes(`event:${emitter}.ping:${emitter}:untrusted_data:event`));
    await until("the workflow it started", async () => (await logOf(sub)).includes("mark:from-event:workflow"));
  });

  test("a core event (crm.contact.created) reaches a subscriber that holds crm.contacts.read", async () => {
    await stubOk(emitter, "CRM", "upsertContact", [{ email: `ev-${Date.now()}@example.test` }]);
    await until("the core event", async () => (await logOf(sub)).includes("event:crm.contact.created:core:untrusted_data:event"));
  });

  test("negative: an event payload that is not an object is refused", async () => {
    const r = await stub(emitter, "EVENTS", "emit", [`${emitter}.ping`, "text"]);
    assert.equal(r.ok, false);
    assert.match(r.error!, /payload must be an object/);
  });

  test("the scheduled handler runs crons whose schedule matches the minute, with origin cron", async () => {
    const res = await k.request("GET", `/cdn-cgi/handler/scheduled?cron=${encodeURIComponent("* * * * *")}&time=${Date.parse("2026-06-15T10:07:00Z")}`);
    assert.equal(res.status, 200, String(res.body));
    await until("the tick cron", async () => (await logOf(sub)).includes("cron:tick:cron"));
    await until("the cron for exactly that minute", async () => (await logOf(sub)).includes("cron:exact:cron"));
    await sleep(500);
    assert.ok(!(await logOf(sub)).includes("cron:never:cron"), "a cron for another minute did not run");
  });
});
