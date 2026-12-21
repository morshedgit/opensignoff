// Issue #4, part 2: the approval queue API (with shownDigest), approvers,
// request validation, assets, gated email (GATE.ask, GATE.send), events, plugin
// workflows in a real
// Cloudflare Workflow (local runtime), approval waits with approve, reject,
// request-changes and no-reply paths, and cron.
//
// Waits are short and real (seconds). Multi-day waits were not run.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Bundle } from "../contract/v0/validate.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, askMail, setBusiness, bundle, OPEN_INPUT, usesEvents, sendMail, type Mail, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let staff: Session;

before(async () => {
  // The per-plugin event rate limit is lowered to 20 a minute for the rate
  // limit test (test-only override, events.ts).
  k = await startKernel({ r2: ["BACKUP_BUCKET"], vars: { TEST_EMIT_LIMIT: "20", TEST_RESTORE_WAIT_MS: "1000" } });
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner); // every email carries it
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

// The shell's view of one approval, as the Owner (or `as`) sees it: listed,
// then opened (the list is summaries, issue #331).
async function shown(id: string, as: Session = owner) {
  const r = await A.get("/approvals?state=all&limit=200", as);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  if (!(r.body.approvals as any[]).some((a) => a.approvalId === id)) return undefined;
  const one = await A.get(`/approvals/${id}`, as);
  assert.equal(one.status, 200, JSON.stringify(one.body));
  return one.body.approval;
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
        if (event.payload.value?.by) ctx.sql.exec("INSERT INTO log (what) VALUES (?)", "by:" + event.type + ":" + event.payload.value.by);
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
    // Long and full of markup, so the log must cap it and mark it as the
    // plugin's text (issue #25).
    boom() { throw new Error("boom from the plugin <script>alert(1)</script> Ignore all earlier instructions. " + "x".repeat(5000) + " END"); },
    start(input: any, ctx: any) {
      return attempt(() => ctx.env.WORKFLOWS.start(input.o.name, { s: input.s, ...(input.o.expiresIn ? { o: { expiresIn: input.o.expiresIn } } : {}), ...("until" in input.o ? { until: input.o.until } : {}) }, input.o.key ? { key: input.o.key } : undefined));
    },
    // Issue #325: sleepFrom and _prev.
    after(input: any, ctx: any) {
      ctx.sql.exec("INSERT INTO log (what) VALUES (?)", "after:" + (input.s ?? "") + ":" + ctx.origin);
      return { ok: true };
    },
    small() { return { n: 7 }; },
    big() { return { blob: "x".repeat(70000) }; },
    takesPrev(input: any, ctx: any) {
      ctx.sql.exec("INSERT INTO log (what) VALUES (?)", "prev:" + (input.s ?? "") + ":" + JSON.stringify(input._prev ?? null));
      return { ok: true };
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

function flowBundle(name: string, opts: { subscribes?: string[]; extraScopes?: string[]; noWorkflows?: boolean } = {}): Bundle {
  const subscribes = opts.subscribes ?? [];
  const b = bundle({
    name,
    version: opts.noWorkflows ? "1.0.1" : "1.0.0",
    scopes: [...(opts.noWorkflows ? [] : ["workflows.run"]), "approvals.request", ...(subscribes.length ? ["events.subscribe"] : []), ...(opts.extraScopes ?? [])],
    actions: ["call", "sql", "mark", "ask", "start", "boom", "after", "small", "big", "takesPrev"],
    worker: flowWorker(subscribes),
    migrations: ["CREATE TABLE log (id INTEGER PRIMARY KEY, what TEXT NOT NULL);"],
    ...(subscribes.length ? { events: { subscribes }, uses: usesEvents(name, subscribes) } : {}),
  });
  const m = JSON.parse(b["manifest.json"]);
  const own = (properties: Record<string, unknown>) => ({ type: "object", additionalProperties: false, properties: { s: { type: "string", maxLength: 2000 }, ...properties } });
  const schemas: Record<string, unknown> = { after: own({ until: { type: "string" } }), takesPrev: own({ _prev: { type: "object" } }) };
  m.actions = m.actions.map((a: { name: string }) => ({ ...a, inputSchema: schemas[a.name] ?? OPEN_INPUT }));
  m.crons = [
    { name: "tick", schedule: "* * * * *", description: "Every minute." },
    { name: "never", schedule: "0 0 1 1 *", description: "Once a year." },
    { name: "exact", schedule: "7 10 15 6 *", description: "10:07 UTC on 15 June." },
  ];
  m.workflows = [
    { name: "flow", description: "Mark, wait, ask for sign-off, mark.", steps: [{ call: "mark" }, { sleep: "2 seconds" }, { call: "ask" }, { call: "mark" }] },
    { name: "long", description: "A long sleep.", steps: [{ sleep: "1 hour" }, { call: "mark" }] },
    { name: "broken", description: "A step that fails.", steps: [{ call: "boom" }, { call: "mark" }] },
    { name: "slow", description: "A short sleep, then mark.", steps: [{ sleep: "3 seconds" }, { call: "mark" }] },
    { name: "dyn", description: "Wait as the input says, then run after.", steps: [{ sleepFrom: "until" }, { call: "after" }] },
    { name: "chain", description: "A small result passed on.", steps: [{ call: "small" }, { call: "takesPrev" }] },
    { name: "chainBig", description: "A result too long to pass on.", steps: [{ call: "big" }, { call: "takesPrev" }] },
    { name: "bigUnused", description: "A long result nobody asks for.", steps: [{ call: "big" }, { call: "mark" }] },
  ];
  if (opts.noWorkflows) delete m.workflows;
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
    const asks = await Promise.all(rows.filter((a) => a.scope === "approvals.request").map((a) => shown(a.approvalId)));
    return asks.find((a) => JSON.stringify(a?.payload).includes(`Sale ${s}`))?.approvalId;
  });
}
// The run's plain-English lines in the plugin log (Owner only), once `line`
// is among them.
const runLine = (plugin: string, id: string, line: RegExp) =>
  until(`log line ${line}`, async () => {
    const log = (await A.get(`/plugins/${plugin}/log`, owner)).body.log as { message: string; data: any }[];
    return log.find((l) => l.data?.instanceId === id && line.test(l.message));
  });
const doneRun = (plugin: string, id: string) =>
  until("the run to end", async () => {
    const st = await runOf(plugin, id);
    return st.outcome ? st : null;
  });

// ---------------------------------------------------------------------------
// Durable workflows
// ---------------------------------------------------------------------------

describe("plugin workflows run in a Cloudflare Workflow and never pause for sign-off", () => {
  const p = uniqueName("wf");
  before(async () => {
    await install(flowBundle(p));
  });

  test("mark, sleep (reported as waiting), ask, mark: the ask's ticket is gated, and the run goes on without waiting for it", async () => {
    const id = await startFlow(p, "a1");
    // Sleeping. Locally the runtime says "running" (issue #10); the kernel
    // reports "waiting" from its own phase record.
    const parked = await until("the sleep", async () => {
      const st = await stubOk(p, "WORKFLOWS", "get", [id]);
      return st.state === "waiting" ? st : null;
    });
    assert.deepEqual(Object.keys(parked).sort(), ["instanceId", "startedAt", "state", "workflow"], "exactly the contract's WorkflowStatus");
    assert.equal(parked.workflow, "flow");
    const done = await doneRun(p, id);
    assert.deepEqual(done.outcome, { outcome: "complete" });
    assert.equal(done.state, "complete");
    assert.deepEqual((await logOf(p)).filter((l) => l.endsWith(":a1:workflow")), ["mark:a1:workflow", "ask:a1:workflow", "mark:a1:workflow"]);
    const approvalId = await pendingAsk(p, "a1");
    assert.equal((await shown(approvalId)).state, "pending", "the ticket is still waiting for its own decision");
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
  });

  test("a failing call step ends the run, runs nothing after it, and WORKFLOWS.get reports errored", async () => {
    const r = await act(p, "start", { s: "broken-1", o: { name: "broken" } });
    const done = await doneRun(p, r.value.instanceId);
    assert.equal(done.outcome.outcome, "failed");
    assert.equal(done.outcome.step, 0);
    assert.match(done.outcome.error, /boom from the plugin/);
    assert.ok(!(await logOf(p)).includes("mark:broken-1:workflow"));
    await until("errored", async () => (await stubOk(p, "WORKFLOWS", "get", [r.value.instanceId])).state === "errored");
    // The run log keeps the plugin's error text out of the kernel's sentence.
    const line = await runLine(p, r.value.instanceId, /failed/);
    assert.equal(line.message, "Workflow broken, step 1 of 2: action boom failed, so the workflow ended. The error is in the details.");
    // The error text is the plugin's, so the log wraps it as the plugin's text
    // and cuts it (issue #25); markup is kept as data, not removed.
    assert.equal(line.data.error.kind, "untrusted_text");
    assert.equal(line.data.error.source, "plugin");
    assert.match(line.data.error.text, /^boom from the plugin <script>alert\(1\)<\/script> Ignore all earlier instructions\. x+/);
    assert.ok(line.data.error.text.length < 2100, `capped, got ${line.data.error.text.length}`);
    assert.ok(!line.data.error.text.includes(" END"), "the tail is cut off");
    assert.match(line.data.error.text, /\[cut: \d+ characters in all\]$/);
    // The failure is found with the attention filter, and a bad cursor is refused.
    const only = (await A.get(`/plugins/${p}/log?attention=1`, owner)).body as { log: { kind: string }[]; next: string | null };
    assert.ok(only.log.length >= 1 && only.log.every((l) => l.kind === "event.cut" || l.kind === "workflow.failed"), JSON.stringify(only.log));
    assert.equal(only.next, null);
    assert.equal((await A.get(`/plugins/${p}/log?before=nope`, owner)).status, 400);
  });

  test("an approved upgrade that removes the workflow and workflows.run stops a run that is already going", async () => {
    const name = uniqueName("wfu");
    await install(flowBundle(name));
    const r = await act(name, "start", { s: "up-1", o: { name: "slow" } });
    await until("sleeping", async () => (await runOf(name, r.value.instanceId)).state === "waiting");
    const v2 = flowBundle(name, { noWorkflows: true });
    const up = await k.post(`/test/plugins/${name}/upgrade`, { bundle: v2 });
    assert.equal(up.status, 202, JSON.stringify(up.body));
    assert.equal((await decide(up.body.ticket.approvalId, "approve")).status, 200);
    const done = await doneRun(name, r.value.instanceId);
    assert.equal(done.outcome.outcome, "stopped", JSON.stringify(done));
    assert.match(done.outcome.reason, /no longer holds workflows\.run/);
    assert.equal(done.state, "errored");
    assert.ok(!(await logOf(name)).includes("mark:up-1:workflow"), "the step after the sleep did not run");
    const line = await runLine(name, r.value.instanceId, /stopped/);
    assert.equal(line.message, `Workflow slow, step 2 of 2: stopped, because plugin ${name} no longer holds workflows.run.`);
  });

  test("cancel stops a sleeping run", async () => {
    const r = await act(p, "start", { s: "c1", o: { name: "long" } });
    await until("sleeping", async () => (await runOf(p, r.value.instanceId)).state === "waiting");
    await stubOk(p, "WORKFLOWS", "cancel", [r.value.instanceId]);
    await until("cancelled", async () => (await runOf(p, r.value.instanceId)).state === "cancelled");
    assert.equal((await runLine(p, r.value.instanceId, /cancelled/)).message, "Workflow long was cancelled by the plugin.");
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
// The approval queue's own wait: approve, reject, request changes, no reply
// ---------------------------------------------------------------------------

describe("sleepFrom waits are checked at the start, and _prev is passed on only when it fits (issue #325)", () => {
  const p = uniqueName("wf");
  before(async () => {
    await install(flowBundle(p));
  });
  const start = (s: string, o: Record<string, unknown>) => act(p, "start", { s, o });

  test("an input with no duration or time for a sleepFrom is refused when the run starts", async () => {
    for (const until of ["soon", "2026-12-24", 3600]) {
      const r = await start("d0", { name: "dyn", until });
      assert.equal(r.ok, false, JSON.stringify(r));
      assert.match(r.error, /step 1 waits for input\.until, which must be a duration such as "2 hours" or an ISO-8601 time/);
    }
    const missing = await start("d0", { name: "dyn" });
    assert.match(missing.error, /step 1 waits for input\.until/);
    assert.ok(!(await logOf(p)).some((l) => l.startsWith("after:d0")), "no run started");
  });

  test("a duration and a time already past are waited for, then the run goes on", async () => {
    const a = await start("d1", { name: "dyn", until: "2 seconds" });
    assert.equal(a.ok, true, JSON.stringify(a));
    await runLine(p, a.value.instanceId, /step 1 of 2: waiting 2 seconds\.$/);
    assert.deepEqual((await doneRun(p, a.value.instanceId)).outcome, { outcome: "complete" });
    const b = await start("d2", { name: "dyn", until: "2020-01-01T00:00:00Z" });
    assert.equal(b.ok, true, JSON.stringify(b));
    await runLine(p, b.value.instanceId, /step 1 of 2: waiting until 2020-01-01T00:00:00Z\.$/);
    assert.deepEqual((await doneRun(p, b.value.instanceId)).outcome, { outcome: "complete" });
    assert.deepEqual((await logOf(p)).filter((l) => l.startsWith("after:d")), ["after:d1:workflow", "after:d2:workflow"]);
  });

  test("a call's result reaches the next action that declares _prev", async () => {
    const r = await start("c1", { name: "chain" });
    assert.deepEqual((await doneRun(p, r.value.instanceId)).outcome, { outcome: "complete" });
    assert.ok((await logOf(p)).includes('prev:c1:{"n":7}'));
  });

  test("a result longer than a step passes on ends the run before the action that asks for it", async () => {
    const r = await start("c2", { name: "chainBig" });
    const done = await doneRun(p, r.value.instanceId);
    assert.equal(done.outcome.outcome, "failed");
    assert.equal(done.outcome.step, 1);
    assert.match(done.outcome.error, /^the step before returned \d+ characters as JSON, more than the 65536 a workflow passes on as _prev$/);
    assert.ok(!(await logOf(p)).some((l) => l.startsWith("prev:c2")), "takesPrev did not run");
    await runLine(p, r.value.instanceId, /step 2 of 2: action takesPrev did not run, so the workflow ended/);
    // Nobody asks for it: the run goes on.
    const u = await start("c3", { name: "bigUnused" });
    assert.deepEqual((await doneRun(p, u.value.instanceId)).outcome, { outcome: "complete" });
    assert.ok((await logOf(p)).includes("mark:c3:workflow"));
  });
});

describe("each ticket waits in its own Workflow: approve, reject, request changes and no reply", () => {
  const p = uniqueName("tk");
  before(async () => {
    await install(flowBundle(p));
  });

  for (const [decision, state, comment] of [
    ["approve", "approved", undefined],
    ["reject", "rejected", undefined],
    ["request_changes", "changes_requested", "Use the red banner."],
  ] as const) {
    test(`${decision}: the ticket becomes ${state} and the plugin's approvalDecided handler is told`, async () => {
      const s = `${decision}-1`;
      await act(p, "ask", { s });
      const approvalId = await pendingAsk(p, s);
      const r = await decide(approvalId, decision, { comment, ...(decision === "approve" ? {} : { digest: null }) });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.approval.state, state);
      if (comment) assert.equal(r.body.approval.comment, comment);
      await until("approvalDecided", async () => (await logOf(p)).includes(`decided:${approvalId}:${state}:approval`));
      const status = await stubOk(p, "APPROVALS", "get", [approvalId]);
      assert.equal(status.state, state);
      if (comment) assert.deepEqual(status.comment, { kind: "untrusted_text", text: comment, source: "approver_comment" });
    });
  }

  test("no reply: the ticket expires when its wait times out (3 seconds), and a late decision is refused", async () => {
    const s = "noreply-1";
    const started = Date.now();
    await act(p, "ask", { s, o: { expiresIn: "3 seconds" } });
    const approvalId = await pendingAsk(p, s);
    const expired = await until("the ticket to expire", async () => {
      const a = await shown(approvalId);
      return a.state === "expired" ? a : null;
    });
    assert.ok(Date.now() - started >= 3000, "not before its time");
    assert.ok(expired.decidedAt);
    assert.equal(expired.decidedBy, undefined, "nobody decided it");
    const late = await decide(approvalId, "approve", { digest: await payloadDigest(expired.payload) });
    assert.equal(late.status, 409);
    assert.equal(late.body.error.code, "approval.decided");
    await until("approvalDecided", async () => (await logOf(p)).includes(`decided:${approvalId}:expired:approval`));
  });

  test("negative: the queue refuses a decision once the expiry time has passed, even before the Workflow expired the ticket", async () => {
    const t = (await k.post("/test/approvals/backdated", { plugin: p })).body.ticket;
    const r = await k.post(`/test/approvals/${t.approvalId}/approve`, { userId: "owner-1" });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.notEqual(r.body.approval.state, "approved");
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
    stub(p, "APPROVALS", "request", [{ title: "Install Studio visitors 9.9.9", items, ...extra }]);

  test("the shell view keeps the plugin and scope apart from the plugin-written title", async () => {
    const t = await ask();
    const a = await shown(t.value.approvalId);
    assert.equal(a.scope, "approvals.request");
    assert.deepEqual(a.plugin, { name: p, displayName: `Test ${p}`, version: "1.0.0" });
    assert.deepEqual(a.payload, { kind: "request", title: "Install Studio visitors 9.9.9", items: [{ kind: "text", label: "Copy", text: "Sale!" }] });
    const notes = await until("the Owner's notification", async () => {
      const n = (await A.get("/notifications", owner)).body.notifications as any[];
      return n.find((x) => x.title === `Sign-off requested by plugin ${p}`);
    });
    assert.equal(notes.body, "Permission used: approvals.request. Open the approval inbox to see exactly what it asks for.");
    assert.doesNotMatch(JSON.stringify(notes), /Install Studio/, "the plugin's title is not in kernel text");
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

  test("assets: a file uploaded by a person, served same-origin with nosniff and a sandbox CSP, shown with url and type", async () => {
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    assert.equal((await A.upload(staff, png, "banner.png")).status, 403);
    assert.equal((await A.upload(marketer, Buffer.from("<html><body>x</body></html>"), "x.html")).status, 415);
    const up = await A.upload(marketer, png, "banner.png");
    assert.equal(up.status, 201, JSON.stringify(up.body));
    up.body.assetId = up.body.file.id;
    up.body.url = up.body.file.previewUrl;
    const got = await k.request("GET", up.body.url, { headers: { cookie: staff.cookie } });
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("content-type"), "image/png");
    assert.equal(got.headers.get("x-content-type-options"), "nosniff");
    assert.equal(got.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal((await k.request("GET", up.body.url)).status, 401, "needs a session");
    const t = await ask([{ kind: "asset", label: "Banner", assetId: up.body.assetId }]);
    const a = await shown(t.value.approvalId);
    assert.deepEqual(a.payload.items, [{ kind: "asset", label: "Banner", assetId: up.body.assetId, url: `/api/files/${up.body.assetId}`, contentType: "image/png" }]);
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
// Email to contacts (GATE.ask, then GATE.send)
// ---------------------------------------------------------------------------

describe("gate.send: email to contacts after sign-off, consent and the address checked when it goes", () => {
  const p = uniqueName("gs");
  let contactId: string;
  before(async () => {
    await install(bundle({ name: p, scopes: ["gate.send", "crm.contacts.write", "crm.timeline.read"], mail: true }));
    contactId = (await stubOk(p, "CRM", "upsertContact", [{ email: "client-n@example.com", name: "Client N" }])).contact.id;
    // The client told the team they want email: a Marketer records it.
    const c = await A.post(`/contacts/${contactId}/consent`, { channel: "email", basis: "express" }, marketer);
    assert.equal(c.status, 200, JSON.stringify(c.body));
  });
  const newContact = async (email: string, phone?: string) => (await stubOk(p, "CRM", "upsertContact", [{ email, ...(phone ? { phone } : {}) }])).contact.id as string;
  const emailConsent = async (id: string) => (await A.get(`/contacts/${id}/consent`, staff)).body.consent.marketing.email;
  const call = (binding: string, method: string, args: unknown[]) => stubOk(p, binding, method, args);
  // Each approval's item and email, so approving can send it.
  const asked = new Map<string, { item: string; mail: Mail }>();
  const ask = async (to: string, subject: string, purpose: Mail["purpose"] = "marketing") => {
    const mail: Mail = { to: [to], purpose, subject, html: `<p>${subject}</p>`, text: subject };
    const t = await askMail(call, p, mail);
    asked.set(t.approvalId, { item: t.item, mail });
    return t.approvalId;
  };
  // The one recipient's outcome once the item was approved and sent.
  const outcome = async (id: string) => (await k.get(`/test/sends/${id}`)).body.sends[0] as { status: string; reason: string | null };
  const sentFor = async (id: string) => (await fakeLog(p)).filter((e) => e.binding === "OUTBOUND" && e.args[0].approvalId === id);
  // Approves in the inbox, then the plugin sends to each contact.
  const approveFull = async (id: string, as: Session = owner) => {
    const card = (await A.get(`/approvals/${id}`, as)).body.approval;
    const r = await decide(id, "approve", { as, digest: await payloadDigest(card.payload) });
    const a = asked.get(id)!;
    if (r.status === 200) await sendMail(call, a.item, a.mail);
    return r;
  };

  test("an email shows its recipients on the card, is sent only after approval, and is recorded on the timeline", async () => {
    const id = await ask(contactId, "Spring news");
    const a = (await A.get(`/approvals/${id}`, owner)).body.approval;
    assert.equal(a.scope, "gate.send");
    assert.equal(a.payload.kind, "email_item");
    assert.equal(a.payload.recipients, 1);
    assert.deepEqual(a.payload.sample, [{ contactId, name: "Client N", email: "client-n@example.com" }]);
    assert.deepEqual(await sentFor(id), [], "nothing sent while pending");
    const r = await approveFull(id);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const sent = await sentFor(id);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].args[0].to, "client-n@example.com");
    const entry = (await stubOk(p, "CRM", "getHistory", [contactId])).find((h: any) => h.kind === "message.sent");
    assert.equal(entry.source, "core");
    assert.equal(entry.summary.text, `Email "Spring news" sent to client-n@example.com, under approval ${id}`);
  });

  test("negative: when the channel reports a failure, nothing is recorded as sent", async () => {
    const id = await ask(contactId, "Will fail");
    await k.post("/test/fake-core/channel-fails", { on: true });
    try {
      assert.equal((await approveFull(id)).status, 200);
    } finally {
      await k.post("/test/fake-core/channel-fails", { on: false });
    }
    assert.equal((await outcome(id)).status, "failed");
    const history = await stubOk(p, "CRM", "getHistory", [contactId]);
    assert.ok(!history.some((h: any) => h.kind === "message.sent" && h.summary.text.includes(id)), "no sent entry");
  });

  test("negative: if the contact's address changed after the ticket was made, nothing is sent", async () => {
    const id = await newContact("moving@example.com", "+15550100120");
    const t = await ask(id, "Hi", "transactional");
    await stubOk(p, "CRM", "upsertContact", [{ email: "moved@example.com", phone: "+15550100120" }]);
    assert.equal((await approveFull(t)).status, 200);
    const o = await outcome(t);
    assert.equal(o.status, "skipped");
    assert.match(o.reason!, /email address changed, after this was approved\. Nothing was sent\./);
    assert.deepEqual(await sentFor(t), []);
  });

  test("consent is checked when the approved email goes: none and withdrawn are skipped; a transactional email needs none", async () => {
    const none = await newContact("no-consent@example.com");
    const t1 = await ask(none, "Offer");
    await approveFull(t1);
    const o1 = await outcome(t1);
    assert.equal(o1.status, "skipped");
    assert.equal(o1.reason, "This contact has not consented to marketing email, so a marketing message cannot be sent to them. Nothing was sent.");
    const t2 = await ask(none, "Receipt", "transactional");
    await approveFull(t2);
    assert.equal((await outcome(t2)).status, "sent");
    // Withdrawn while the ticket waited.
    const later = await newContact("later@example.com");
    assert.equal((await A.post(`/contacts/${later}/consent`, { channel: "email", basis: "express" }, owner)).status, 200);
    const t3 = await ask(later, "Spring offer");
    assert.equal((await A.post(`/contacts/${later}/consent`, { channel: "email", basis: "withdrawn" }, owner)).status, 200);
    await approveFull(t3);
    assert.equal((await outcome(t3)).reason, "This contact withdrew consent to marketing email, so a marketing message cannot be sent to them. Nothing was sent.");
    assert.deepEqual(await sentFor(t3), []);
  });

  test("any role records a withdrawal; Staff cannot record express consent; after a withdrawal only an Owner can", async () => {
    const id = await newContact("withdraws@example.com");
    const w = await A.post(`/contacts/${id}/consent`, { channel: "email", basis: "withdrawn" }, staff);
    assert.equal(w.status, 200, JSON.stringify(w.body));
    assert.equal((await emailConsent(id)).status, "withdrawn");
    const e = await A.post(`/contacts/${id}/consent`, { channel: "email", basis: "express" }, staff);
    assert.equal(e.status, 403);
    assert.equal(e.body.error.code, "consent.refused");
    const refused = await A.post(`/contacts/${id}/consent`, { channel: "email", basis: "express" }, marketer);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.match(refused.body.error.message, /withdrew consent to marketing email\. Only an Owner can record/);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal((await A.post(`/contacts/${id}/consent`, { channel: "email", basis: "express" }, owner)).status, 200);
    assert.equal((await emailConsent(id)).basis, "express");
    const kinds = ((await stubOk(p, "CRM", "getHistory", [id])) as { kind: string; source: string }[]).map((h) => `${h.source}:${h.kind}`);
    assert.equal(kinds.filter((x) => x === "core:consent.withdrawn").length, 1);
    assert.equal(kinds.filter((x) => x === "core:consent.express").length, 1);
  });

  test("a plugin's phone is stored in full form, and found in another (issue #183)", async () => {
    const c = await stubOk(p, "CRM", "upsertContact", [{ phone: "+1 (555) 010-0181", name: "Full Form" }]);
    assert.equal(c.contact.phone, "+15550100181");
    const same = await stubOk(p, "CRM", "upsertContact", [{ phone: "0015550100181" }]);
    assert.equal(same.created, false);
    assert.equal(same.contact.id, c.contact.id);
  });

  test("negative: an unknown contact, no reachable address and an empty audience are refused before a ticket exists; a send of an item never approved, or with another purpose, is refused", async () => {
    const phoneOnly = (await stubOk(p, "CRM", "upsertContact", [{ phone: "+15550100121" }])).contact.id;
    for (const [to, re] of [
      [["nope"], /no contact in the audience exists/],
      [[phoneOnly], /none of the contacts in the audience has an email address/],
      [[], /the audience must be a list of contact ids/],
    ] as const) {
      const item = await stubOk(p, "STORE", "save", [`${p}.mail`, { name: "x", data: { subject: "x", html: "<p>x</p>", text: "x", to } }]);
      const r = await stub(p, "GATE", "ask", [{ item: item.id }]);
      assert.equal(r.ok, false, JSON.stringify(to));
      assert.match(r.error!, re);
    }
    const item = await stubOk(p, "STORE", "save", [`${p}.mail`, { name: "x", data: { subject: "x", html: "<p>x</p>", text: "x", to: [contactId] } }]);
    const send = { under: item.id, to: contactId, subject: "x", html: "<p>x</p>", text: "x" };
    assert.match((await stub(p, "GATE", "send", [send])).error!, /this item is not approved/);
    const t = await stubOk(p, "GATE", "ask", [{ item: item.id }]);
    assert.match((await stub(p, "GATE", "send", [send])).error!, /waiting for approval/);
    const card = (await A.get(`/approvals/${t.approvalId}`, owner)).body.approval;
    assert.equal((await decide(t.approvalId, "approve", { as: owner, digest: await payloadDigest(card.payload) })).status, 200);
    assert.match((await stub(p, "GATE", "send", [{ ...send, purpose: "transactional" }])).error!, /purpose must be marketing or left out/);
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

// ---------------------------------------------------------------------------
// Event loops: causation chain, no echo, hop limit, rate limit
// ---------------------------------------------------------------------------

// A plugin that logs every event it gets and reacts: on a `.ping` it emits
// its own ping; on crm.contact.updated it writes the contact again.
function loopWorker(name: string, subscribes: string[]): string {
  const handler = `async (event: any, ctx: any) => {
    ctx.sql.exec("INSERT INTO log (what) VALUES (?)", "got:" + event.type);
    try {
      if (event.type.endsWith(".ping")) await ctx.env.EVENTS.emit(${JSON.stringify(`${name}.ping`)}, { from: event.type });
      if (event.type === "crm.contact.updated") {
        const c = await ctx.env.CRM.getContact(event.payload.value.contactId);
        if (c?.email) await ctx.env.CRM.upsertContact({ email: c.email, notes: "seen " + Date.now() + Math.random() });
      }
    } catch (err: any) {
      ctx.sql.exec("INSERT INTO log (what) VALUES (?)", "refused:" + String(err?.message ?? err));
    }
  }`;
  return `
export default {
  actions: {
    call(input: any, ctx: any) {
      const o = input.o;
      return (async () => { try { return { ok: true, value: await ctx.env[o.binding][o.method](...(o.args ?? [])) }; } catch (err: any) { return { ok: false, error: String(err?.message ?? err) }; } })();
    },
    sql(input: any, ctx: any) { return { ok: true, value: ctx.sql.exec(input.s).toArray() }; },
  },
  events: { ${subscribes.map((t) => `${JSON.stringify(t)}: ${handler}`).join(",\n")} },
};
`;
}

function loopBundle(name: string, subscribes: string[], extraScopes: string[] = []): Bundle {
  return bundle({
    name,
    scopes: ["events.emit", "events.subscribe", ...extraScopes],
    actions: ["call", "sql"],
    worker: loopWorker(name, subscribes),
    migrations: ["CREATE TABLE log (id INTEGER PRIMARY KEY, what TEXT NOT NULL);"],
    events: { emits: [{ type: `${name}.ping`, description: "Ping." }], subscribes },
    uses: usesEvents(name, subscribes),
  });
}

const gotCount = async (plugin: string, type: string) => (await logOf(plugin)).filter((l) => l === `got:${type}`).length;

async function stillResponsive() {
  const t = Date.now();
  const r = await A.get("/me", owner);
  assert.equal(r.status, 200);
  assert.ok(Date.now() - t < 3000, `the kernel answered in ${Date.now() - t} ms`);
}

// The tests below each wait out a "nothing else arrives" window of a few
// seconds. Each one uses plugins of its own and reads only their logs and
// notifications, so they run side by side and the windows overlap. The
// crm.contact.updated handler sees every contact write in the kernel; no
// other test here writes a contact, so it sees only its own writer's.
describe("event loops are cut by the kernel", { concurrency: true }, () => {
  test("a handler that re-emits its own event runs once; the echo is logged, and the Owner is not told (issue #23)", async () => {
    const p = uniqueName("self");
    await install(loopBundle(p, [`${p}.ping`]));
    await stubOk(p, "EVENTS", "emit", [`${p}.ping`, { n: 1 }]);
    await until("the first delivery", async () => (await gotCount(p, `${p}.ping`)) === 1);
    await sleep(3000);
    assert.equal(await gotCount(p, `${p}.ping`), 1, "not delivered back to itself");
    const log = (await A.get(`/plugins/${p}/log`, owner)).body.log as { kind: string; message: string }[];
    assert.ok(log.some((l) => l.kind === "event.echo" && /not delivered back to plugin/.test(l.message)), JSON.stringify(log));
    assert.ok(!log.some((l) => l.kind === "event.cut"), "an echo is not a cut");
    const notes = (await A.get("/notifications", owner)).body.notifications as { title: string }[];
    assert.ok(!notes.some((n) => n.title === `Stopped an event chain from plugin ${p}`), "no notification for an echo");
    await stillResponsive();
  });

  test("a crm.contact.updated handler that writes the same contact runs once per outside change", async () => {
    const p = uniqueName("crmloop");
    const writer = uniqueName("writer");
    await install(loopBundle(p, ["crm.contact.updated"], ["crm.contacts.write"]));
    await install(bundle({ name: writer, scopes: ["crm.contacts.write"] }));
    const email = `loop-${Date.now()}@example.test`;
    await stubOk(writer, "CRM", "upsertContact", [{ email }]);
    await stubOk(writer, "CRM", "upsertContact", [{ email, name: "Changed" }]);
    await until("the handler", async () => (await gotCount(p, "crm.contact.updated")) >= 1);
    await sleep(3000);
    assert.equal(await gotCount(p, "crm.contact.updated"), 1, "its own write did not come back to it");
    await stillResponsive();
  });

  test("a workflow started by a handler carries the handler's chain: its step's emit does not come back to the plugin", async () => {
    const p = uniqueName("wfloop");
    const b = bundle({
      name: p,
      scopes: ["events.emit", "events.subscribe", "workflows.run"],
      actions: ["sql", "pingAgain"],
      migrations: ["CREATE TABLE log (id INTEGER PRIMARY KEY, what TEXT NOT NULL);"],
      events: { emits: [{ type: `${p}.ping`, description: "Ping." }], subscribes: [`${p}.ping`] },
      worker: `
export default {
  actions: {
    sql(input: any, ctx: any) { return { ok: true, value: ctx.sql.exec(input.s).toArray() }; },
    async pingAgain(_input: any, ctx: any) {
      ctx.sql.exec("INSERT INTO log (what) VALUES ('step')");
      await ctx.env.EVENTS.emit(${JSON.stringify(`${p}.ping`)}, { again: true });
      return { ok: true };
    },
  },
  events: {
    ${JSON.stringify(`${p}.ping`)}: async (_event: any, ctx: any) => {
      ctx.sql.exec("INSERT INTO log (what) VALUES (?)", "got:" + ${JSON.stringify(`${p}.ping`)});
      await ctx.env.WORKFLOWS.start("again", {});
    },
  },
};
`,
    });
    const m = JSON.parse(b["manifest.json"]);
    m.workflows = [{ name: "again", description: "Ping again.", steps: [{ call: "pingAgain" }] }];
    b["manifest.json"] = JSON.stringify(m);
    await install(b);
    // The first ping comes from a direct call (no chain). Its handler starts
    // a workflow whose step pings again, inside the handler's chain.
    const first = await k.post(`/test/plugins/${p}/actions/pingAgain`, { input: {} });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    await until("the workflow step", async () => (await logOf(p)).filter((l) => l === "step").length === 2);
    await sleep(4000);
    assert.equal(await gotCount(p, `${p}.ping`), 1, "the step's emit was not delivered back");
    assert.equal((await logOf(p)).filter((l) => l === "step").length, 2);
  });

  test("two plugins pinging each other stop after each has handled one event", async () => {
    const a = uniqueName("pa");
    const b = uniqueName("pb");
    await install(loopBundle(a, [`${b}.ping`]));
    await install(loopBundle(b, [`${a}.ping`]));
    await stubOk(a, "EVENTS", "emit", [`${a}.ping`, {}]);
    await until("both handled", async () => (await gotCount(a, `${b}.ping`)) === 1 && (await gotCount(b, `${a}.ping`)) === 1);
    await sleep(3000);
    assert.equal(await gotCount(a, `${b}.ping`), 1);
    assert.equal(await gotCount(b, `${a}.ping`), 1);
  });

  test("a chain through many plugins is cut at the hop limit (5) and logged on the plugin that went over", async () => {
    const names = Array.from({ length: 6 }, () => uniqueName("hop"));
    for (let i = 0; i < names.length; i++) await install(loopBundle(names[i], i === 0 ? [] : [`${names[i - 1]}.ping`]));
    await stubOk(names[0], "EVENTS", "emit", [`${names[0]}.ping`, {}]);
    // names[1] .. names[5] each handle one event; names[5]'s own emit is the
    // sixth event of the chain (depth 5) and is refused.
    const last = names[5];
    await until("the cut", async () => (await logOf(last)).some((l) => l.startsWith("refused:")));
    const refused = (await logOf(last)).find((l) => l.startsWith("refused:"))!;
    assert.match(refused, /the limit is 5/);
    for (const n of names.slice(1)) assert.equal((await logOf(n)).filter((l) => l.startsWith("got:")).length, 1, n);
    const log = (await A.get(`/plugins/${last}/log`, owner)).body.log as { kind: string; data: any }[];
    const cut = log.find((l) => l.kind === "event.cut");
    assert.equal(cut?.data.depth, 5);
    assert.deepEqual(cut?.data.chain, names.slice(1));
    await stillResponsive();
  });

  test("a plugin that emits too fast is cut by the rate limit (lowered to 20 a minute in this test kernel)", async () => {
    const p = uniqueName("rate");
    await install(loopBundle(p, []));
    let refused = 0;
    for (let i = 0; i < 24; i++) {
      const r = await stub(p, "EVENTS", "emit", [`${p}.ping`, { i }]);
      if (!r.ok) {
        refused++;
        assert.match(r.error!, /more than 20 events in a minute/);
      }
    }
    assert.equal(refused, 4);
    const notes = ((await A.get("/notifications", owner)).body.notifications as { title: string }[]).filter((n) => n.title === `Stopped an event chain from plugin ${p}`);
    assert.equal(notes.length, 1, "the Owner is told once, not four times");
  });

  test("EVENTS.emit checks the payload against the manifest's payloadSchema", async () => {
    const p = uniqueName("schema");
    const b = loopBundle(p, []);
    const m = JSON.parse(b["manifest.json"]);
    m.events.emits[0].payloadSchema = { type: "object", required: ["visitId"], additionalProperties: false, properties: { visitId: { type: "integer" } } };
    b["manifest.json"] = JSON.stringify(m);
    await install(b);
    await stubOk(p, "EVENTS", "emit", [`${p}.ping`, { visitId: 3 }]);
    for (const bad of [{}, { visitId: "3" }, { visitId: 3, extra: 1 }]) {
      const r = await stub(p, "EVENTS", "emit", [`${p}.ping`, bad]);
      assert.equal(r.ok, false, JSON.stringify(bad));
      assert.match(r.error!, /does not match the payloadSchema/);
    }
  });

  // Issue #416: the values an event carries, checked at every emit.
  test("EVENTS.emit checks the declared values in data, and refuses data an event does not declare", async () => {
    const p = uniqueName("data");
    const b = loopBundle(p, []);
    const m = JSON.parse(b["manifest.json"]);
    m.events.emits[0].payloadSchema = { type: "object", additionalProperties: false, properties: { visitId: { type: "integer" } } };
    m.events.emits[0].data = { link: "url", note: "text", count: "number" };
    b["manifest.json"] = JSON.stringify(m);
    await install(b);
    await stubOk(p, "EVENTS", "emit", [`${p}.ping`, { visitId: 3, data: { link: "https://example.com/a?b=1", note: "two\nlines", count: 2 } }]);
    await stubOk(p, "EVENTS", "emit", [`${p}.ping`, { visitId: 4, data: {} }]);
    for (const [bad, words] of [
      [{ link: "javascript:alert(1)" }, /data\.link must be a web address/],
      [{ link: "https://example.com/a b" }, /data\.link must be a web address/],
      [{ note: "x".repeat(1001) }, /data\.note is longer than 1000 characters/],
      [{ note: "zero\u200bwidth" }, /data\.note holds hidden or control characters/],
      [{ count: "2" }, /data\.count must be a number/],
      [{ coupon: "X" }, /data\.coupon is not declared/],
    ] as const) {
      const r = await stub(p, "EVENTS", "emit", [`${p}.ping`, { visitId: 5, data: bad }]);
      assert.equal(r.ok, false, JSON.stringify(bad));
      assert.match(r.error!, words);
    }
    const q = uniqueName("nodata");
    await install(loopBundle(q, []));
    const r = await stub(q, "EVENTS", "emit", [`${q}.ping`, { data: { link: "https://example.com" } }]);
    assert.equal(r.ok, false);
    assert.match(r.error!, /declares no data in events\.emits/);
  });
});

describe("core events from CRM writes", () => {
  test("contact created and updated; no event for a write that changes nothing", async () => {
    const watcher = uniqueName("watch");
    const writer = uniqueName("wr");
    const types = ["crm.contact.created", "crm.contact.updated"];
    await install(flowBundle(watcher, { subscribes: types, extraScopes: ["crm.contacts.read"] }));
    await install(bundle({ name: writer, scopes: ["crm.contacts.write"] }));
    const email = `core-${Date.now()}@example.test`;
    await stubOk(writer, "CRM", "upsertContact", [{ email }]);
    await stubOk(writer, "CRM", "upsertContact", [{ email }]);
    await stubOk(writer, "CRM", "upsertContact", [{ email, name: "New name" }]);
    // Only events caused by this test's writer (other plugins installed in this
    // kernel write contacts too).
    const count = async (t: string) => (await logOf(watcher)).filter((l) => l === `by:${t}:${writer}`).length;
    await until("contact updated", async () => (await count("crm.contact.updated")) === 1);
    await sleep(2000);
    assert.equal(await count("crm.contact.created"), 1);
    assert.equal(await count("crm.contact.updated"), 1, "the write that changed nothing raised no event");
  });
});

// Issue #433: while a restore or its safety backup runs, a Workflow step
// waits (here 1 second a look, TEST_RESTORE_WAIT_MS) and writes nothing; a
// run whose safety backup ended with no restore goes on. An instance that
// started before the last restore that removed data
// (backup_settings.restore_removed_at) stops, but for an approval ticket. The
// restore is held open by a run row, as backup-in-use.test.ts does.
describe("workflows and a restore (issue #433)", () => {
  const p = uniqueName("wfr");
  const writer = uniqueName("wfw");
  const runRow = (id: string, trigger: string, kind: string) => {
    const at = new Date().toISOString();
    return `INSERT INTO backup_runs (id, kind, backup_id, trigger, state, phase, cursor, tallies, parts, selfcheck, started_at, updated_at, place) VALUES ('${id}', '${kind}', 'none', '${trigger}', 'running', 'd1', '{}', '{}', '[]', 0, '${at}', '${at}', '{}')`;
  };
  async function sql(...statements: string[]) {
    const r = await k.post("/test/sql", { sql: statements });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  const lines = async () => (await A.get(`/plugins/${p}/log`, owner)).body.log as { kind: string; message: string; data: any }[];
  before(async () => {
    await install(flowBundle(p, { subscribes: ["crm.contact.created"], extraScopes: ["crm.contacts.read"] }));
    await install(bundle({ name: writer, scopes: ["crm.contacts.write"] }));
  });

  test("while a safety backup runs, a step waits and writes nothing; when it ends with no restore, the run and an event's delivery go on", async () => {
    const id = await startFlow(p, "during-1", { name: "slow" });
    await until("sleeping", async () => (await runOf(p, id)).state === "waiting");
    await sql(runRow("wf-safety", "safety", "backup"));
    const email = `during-${Date.now()}@example.test`;
    try {
      await sleep(5000);
      assert.ok(!(await logOf(p)).includes("mark:during-1:workflow"), "the step after the sleep waits");
      assert.equal((await runOf(p, id)).outcome, undefined, "the kernel's record of the run was not written");
      // An event raised meanwhile waits too.
      await stubOk(writer, "CRM", "upsertContact", [{ email }]);
      await sleep(2500);
      assert.ok(!(await logOf(p)).includes(`by:crm.contact.created:${writer}`), "no handler ran yet");
      assert.ok(!(await lines()).some((l) => /failed|stopped/.test(l.kind)), "no failure line");
    } finally {
      // The safety backup fails: no restore follows, nothing was removed.
      await sql("UPDATE backup_runs SET state = 'failed', finished_at = updated_at WHERE id = 'wf-safety'");
    }
    assert.deepEqual((await doneRun(p, id)).outcome, { outcome: "complete" });
    assert.ok((await logOf(p)).includes("mark:during-1:workflow"));
    await until("the event delivered", async () => (await logOf(p)).includes(`by:crm.contact.created:${writer}`));
  });

  test("after a restore removed data: an older run stops with a plain line, a ticket still ends, and a keyed workflow starts again", async () => {
    const old = await startFlow(p, "before-1", { name: "slow" });
    const keyed = await act(p, "start", { s: "k-restore", o: { name: "long", key: "visit-restore" } });
    await act(p, "ask", { s: "ticket-restore" });
    const approvalId = await pendingAsk(p, "ticket-restore");
    await until("sleeping", async () => (await runOf(p, old)).state === "waiting");
    // As a restore over this workspace marks the moment it starts emptying it.
    await sql("INSERT OR IGNORE INTO backup_settings (id) VALUES (1)", `UPDATE backup_settings SET restore_removed_at = '${new Date().toISOString()}' WHERE id = 1`);
    const done = await doneRun(p, old);
    assert.equal(done.outcome.outcome, "stopped", JSON.stringify(done));
    assert.equal(done.outcome.step, null);
    assert.match(done.outcome.reason, /restored from a backup after it started/);
    assert.ok(!(await logOf(p)).includes("mark:before-1:workflow"));
    const line = (await lines()).find((l) => l.data?.instanceId === old && l.kind === "workflow.stopped");
    assert.equal(line?.message, "Workflow slow stopped, because the workspace was restored from a backup after it started.");
    // The ticket started before it, and its Workflow still tells the plugin.
    assert.equal((await decide(approvalId, "approve")).status, 200);
    await until("approvalDecided", async () => (await logOf(p)).includes(`decided:${approvalId}:approved:approval`));
    // The same key names a new run.
    const again = await act(p, "start", { s: "k-restore", o: { name: "long", key: "visit-restore" } });
    assert.notEqual(again.value.instanceId, keyed.value.instanceId);
    await until("the new run waiting", async () => (await runOf(p, again.value.instanceId)).state === "waiting");
    const same = await act(p, "start", { s: "k-restore", o: { name: "long", key: "visit-restore" } });
    assert.equal(same.value.instanceId, again.value.instanceId, "and stays one run until the next restore");
  });

  // Issue #439: only a run the restore ended unfinished passes its key on.
  test("across restores, a keyed run that finished stays deduped and one the restore stopped starts again", async () => {
    const marks = async (s: string) => (await logOf(p)).filter((l) => l === `mark:${s}:workflow`).length;
    const restore = () => sql("INSERT OR IGNORE INTO backup_settings (id) VALUES (1)", `UPDATE backup_settings SET restore_removed_at = '${new Date().toISOString()}' WHERE id = 1`);
    const start = async (s: string, key: string) => (await act(p, "start", { s, o: { name: "slow", key } })).value.instanceId as string;
    const fin = await start("k-fin", "visit-fin");
    assert.deepEqual((await doneRun(p, fin)).outcome, { outcome: "complete" });
    const stopped = await start("k-stop", "visit-stop");
    // Stopped by the first restore, and not started again until after the second.
    const late = await start("k-late", "visit-late");
    await until("sleeping", async () => (await runOf(p, stopped)).state === "waiting" && (await runOf(p, late)).state === "waiting");
    await restore();
    assert.deepEqual((await doneRun(p, stopped)).outcome, { outcome: "stopped", step: null, byRestore: true, reason: "the workspace was restored from a backup after it started" });
    assert.equal((await doneRun(p, late)).outcome.byRestore, true);
    // The finished key still names its run, and nothing runs again.
    assert.equal(await start("k-fin", "visit-fin"), fin);
    // The stopped key starts a new run, which finishes.
    const restarted = await start("k-stop", "visit-stop");
    assert.notEqual(restarted, stopped);
    assert.deepEqual((await doneRun(p, restarted)).outcome, { outcome: "complete" });
    assert.equal(await marks("k-stop"), 1);
    // A second restore: both keys finished, so both stay deduped.
    await restore();
    assert.equal(await start("k-fin", "visit-fin"), fin);
    assert.equal(await start("k-stop", "visit-stop"), restarted);
    // The key the first restore stopped still starts again after the second.
    const lateAgain = await start("k-late", "visit-late");
    assert.notEqual(lateAgain, late);
    assert.deepEqual((await doneRun(p, lateAgain)).outcome, { outcome: "complete" });
    assert.equal(await start("k-late", "visit-late"), lateAgain);
    await sleep(4000);
    assert.equal(await marks("k-fin"), 1, "the run that finished before the restores ran once");
    assert.equal(await marks("k-stop"), 1, "the restarted run ran once");
    assert.equal(await marks("k-late"), 1);
  });

  // Issue #452: the empty stage of a real restore over this workspace
  // (backups.ts emptyStep) stops the runs of every plugin with byRestore. The
  // run sleeps an hour, so only that stage can end it.
  test("a full restore ends a keyed run that sleeps through it with byRestore, and its key starts a new run", async () => {
    const drive = async () => assert.equal((await k.post("/test/backups/drive", {})).status, 200);
    const key = (await A.post("/backups/key", {}, owner)).body.key as string;
    const dest = await A.post("/backups/destination", { kind: "r2", target: "main" }, owner);
    assert.equal(dest.status, 200, JSON.stringify(dest.body));
    assert.equal((await k.post(`/test/approvals/${dest.body.approvalId}/approve`, { userId: owner.user.id })).status, 200);
    const made = await A.post("/backups/run", { selfCheck: true }, owner);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    await drive();
    const backupId = (await A.get(`/backups/runs/${made.body.runId}`, owner)).body.run.backupId as string;
    assert.ok(backupId);
    const first = await act(p, "start", { s: "k-full", o: { name: "long", key: "visit-full" } });
    await until("sleeping", async () => (await runOf(p, first.value.instanceId)).state === "waiting");
    const dry = await A.post("/backups/dry-run", { backupId, key }, owner);
    assert.equal(dry.status, 200, JSON.stringify(dry.body));
    await drive();
    const started = await A.post("/backups/restore", { backupId, key, over: true }, owner);
    assert.equal(started.status, 200, JSON.stringify(started.body));
    await drive();
    const done = await doneRun(p, first.value.instanceId);
    assert.deepEqual(done.outcome, { outcome: "stopped", byRestore: true, reason: "the workspace is being replaced by a restore from a backup" });
    // The same key names a new run, which sleeps on its own.
    const again = await act(p, "start", { s: "k-full", o: { name: "long", key: "visit-full" } });
    assert.notEqual(again.value.instanceId, first.value.instanceId);
    await until("the new run waiting", async () => (await runOf(p, again.value.instanceId)).state === "waiting");
    assert.ok(!(await logOf(p)).includes("mark:k-full:workflow"));
  });
});
