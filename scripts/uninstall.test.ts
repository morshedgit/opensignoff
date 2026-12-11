// Issue #166: plugin uninstall (docs/loader.md "Uninstall path"). An Owner
// asks, an Owner approves the kernel.uninstall ticket; then the plugin can no
// longer run, its waiting tickets are withdrawn, its pages and workflow runs
// stop, its keys go, and its database is kept for a set time or deleted. A
// reinstall of the same name restores the kept database or starts clean, as
// the request chose.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Bundle } from "../contract/v0/validate.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, PROBE_ACTIONS, probeWorker, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;

before(async () => {
  k = await startKernel({ vars: { PUBLIC_ORIGIN: "https://example.com" } });
  A = api(k);
  owner = await A.setup();
  marketer = await A.addUser(owner, "marketer", "marketer@example.test");
});

after(async () => {
  await k?.stop();
});

let counter = 0;
const uniqueName = () => `un-${process.pid % 1000}-${++counter}`;

// The probe worker plus `slow`: writes a "slow" note (so a test sees it has
// started), waits input.o.ms, then calls a stub, so a test can approve an
// uninstall while the call runs.
const slowWorker = (version: string) =>
  probeWorker(version).replace(
    "  actions: {",
    `  actions: {
    async slow(input: any, ctx: any) {
      ctx.sql.exec("INSERT INTO notes (body) VALUES ('slow')");
      await new Promise((r) => setTimeout(r, input.o.ms));
      const o = input.o;
      try { return { ok: true, value: await ctx.env[o.binding][o.method](...(o.args ?? [])) }; }
      catch (err: any) { return { ok: false, error: String(err?.message ?? err) }; }
    },`,
  );

// A probe plugin that can ask for sign-offs, start a sleeping workflow and
// publish pages. "later" sleeps a week; "soon" sleeps 3 seconds.
function uninstallBundle(name: string, o: { version?: string; migrations?: string[]; code?: string } = {}): Bundle {
  const files = bundle({ name, version: o.version, contractVersion: "0.2", scopes: ["approvals.request", "workflows.run", "pages.publish"], migrations: o.migrations, actions: [...PROBE_ACTIONS, "slow"], worker: slowWorker(o.code ?? "v1") });
  const m = JSON.parse(files["manifest.json"]);
  m.workflows = [
    { name: "later", description: "Waits a week, then runs.", steps: [{ sleep: "1 week" }, { call: "version" }] },
    { name: "soon", description: "Waits 3 seconds, then runs.", steps: [{ sleep: "3 seconds" }, { call: "version" }] },
  ];
  files["manifest.json"] = JSON.stringify(m);
  return files;
}

async function requestInstall(b: Bundle, keptData?: string) {
  return k.post("/test/plugins/install", { bundle: b, ...(keptData ? { keptData } : {}) });
}

async function approveOk(id: string) {
  const res = await k.post(`/test/approvals/${id}/approve`, { userId: "owner-1" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.approval.result?.value?.ok, true, JSON.stringify(res.body));
  return res.body.approval;
}

async function install(b: Bundle, keptData?: string) {
  const res = await requestInstall(b, keptData);
  assert.equal(res.status, 202, JSON.stringify(res.body));
  return approveOk(res.body.ticket.approvalId);
}

async function act(name: string, action: string, input: unknown = {}) {
  return k.post(`/test/plugins/${name}/actions/${action}`, { input });
}

async function stub(name: string, binding: string, method: string, args: unknown[]) {
  const res = await act(name, "call", { o: { binding, method, args } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.result.ok, true, JSON.stringify(res.body.result));
  return res.body.result.value;
}

const sql = async (name: string, s: string) => {
  const res = await act(name, "sql", { s });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.result;
};

// An Owner asks through the shell's route, and an Owner approves.
async function uninstall(name: string, deleteData = false) {
  const res = await A.post(`/plugins/${name}/uninstall`, { deleteData }, owner);
  assert.equal(res.status, 202, JSON.stringify(res.body));
  return approveOk(res.body.ticket.approvalId);
}

const kept = async (name: string) => (await k.get(`/test/plugins/${name}/kept-data`)).body.kept;
const ticket = async (id: string) => (await k.get(`/test/approvals/${id}`)).body;

describe("uninstall waits for an Owner's sign-off", () => {
  test("only an Owner may ask; nothing changes until the ticket is approved, and the card lists what stops", async () => {
    const name = uniqueName();
    await install(uninstallBundle(name));
    const refused = await A.post(`/plugins/${name}/uninstall`, {}, marketer);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));

    const pending = await stub(name, "APPROVALS", "request", [{ title: "Waiting", items: [{ kind: "text", label: "a", text: "b" }] }]);
    const res = await A.post(`/plugins/${name}/uninstall`, {}, owner);
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const id = res.body.ticket.approvalId;
    // A second request while one waits is refused.
    assert.equal((await A.post(`/plugins/${name}/uninstall`, {}, owner)).status, 409);
    // Still installed and running.
    assert.equal((await act(name, "version")).status, 200);

    const card = (await A.get(`/approvals/${id}`, owner)).body.approval;
    assert.equal(card.payload.kind, "plugin_uninstall");
    assert.equal(card.payload.deleteData, false);
    assert.equal(card.payload.keepDays, 30);
    assert.equal(card.payload.sameVersion, true);
    assert.equal(card.payload.pendingTickets, 1);
    // A Marketer cannot decide it.
    assert.equal((await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: "x" }, marketer)).status, 404);

    const rej = await k.post(`/test/approvals/${id}/reject`, { userId: "owner-1", comment: "no" });
    assert.equal(rej.status, 200);
    assert.equal((await act(name, "version")).status, 200);
    assert.equal((await ticket(pending.approvalId)).state, "pending");
  });
});

describe("an approved uninstall stops everything the plugin had going", () => {
  test("no action runs, its sign-offs are withdrawn, its page and workflow run stop, its keys go, its log stays", async () => {
    const name = uniqueName();
    await install(uninstallBundle(name));
    await k.post(`/test/plugins/${name}/credentials`, { name: "API_KEY", secret: "never-shown" });
    const waiting = await stub(name, "APPROVALS", "request", [{ title: "Waiting", items: [{ kind: "text", label: "a", text: "b" }] }]);
    const run = await stub(name, "WORKFLOWS", "start", ["later", {}]);
    const path = `/u${process.pid % 1000}-${counter}`;
    const pub = await stub(name, "PAGES", "requestPublish", [{ path, title: "Hello", html: "<p>Hello</p>" }]);
    await approveOk(pub.approvalId);
    assert.ok((await k.get(`/test/pages/live?path=${encodeURIComponent(path)}`)).body.page);

    const done = await uninstall(name);
    const value = done.result.value;
    assert.equal(value.withdrawn, 1);
    assert.deepEqual(value.pagesTakenDown, [path]);
    assert.equal(value.workflowsStopped, 1);
    assert.equal(value.keysRemoved, 1);
    assert.ok(value.dataKeptUntil, JSON.stringify(value));

    // Nothing of the plugin runs or is listed.
    const call = await act(name, "version");
    assert.equal(call.status, 409, JSON.stringify(call.body));
    assert.ok(!(await A.get("/plugins", owner)).body.plugins.some((p: { name: string }) => p.name === name));
    assert.equal((await A.get(`/plugins/${name}/ui`, owner)).status, 404);

    // The waiting sign-off is withdrawn with the kernel's reason, and can no
    // longer be approved.
    const t = await ticket(waiting.approvalId);
    assert.equal(t.state, "withdrawn");
    assert.match(t.withdrawnReason, /was uninstalled/);
    assert.equal((await k.post(`/test/approvals/${waiting.approvalId}/approve`, { userId: "owner-1" })).status, 409);
    const shell = (await A.get(`/approvals/${waiting.approvalId}`, owner)).body.approval;
    assert.equal(shell.state, "withdrawn");
    assert.match(shell.withdrawnReason, /was uninstalled/);

    assert.equal((await k.get(`/test/pages/live?path=${encodeURIComponent(path)}`)).body.page, null);
    const status = (await k.get(`/test/workflow-runs/${name}/${run.instanceId}`)).body;
    assert.equal(status.state, "cancelled", JSON.stringify(status));
    assert.ok(!(await k.get("/test/vault/rows")).body.rows.some((r: { plugin: string }) => r.plugin === name));

    // The log stays, with the uninstall in it.
    const log = (await A.get(`/plugins/${name}/log`, owner)).body.log as { kind: string }[];
    assert.ok(log.some((l) => l.kind === "plugin.uninstalled"), JSON.stringify(log));
    assert.ok(log.some((l) => l.kind === "workflow.stopped"));
  });
});

describe("the kept database and a reinstall", () => {
  test("a reinstall must choose; restore takes the kept data over and clean starts empty", async () => {
    const name = uniqueName();
    const b = uninstallBundle(name);
    await install(b);
    await sql(name, "INSERT INTO notes (body) VALUES ('kept row')");
    // Two versions in its history before the uninstall.
    const up = await k.post(`/test/plugins/${name}/upgrade`, { bundle: uninstallBundle(name, { version: "1.1.0" }) });
    assert.equal(up.status, 202, JSON.stringify(up.body));
    await approveOk(up.body.ticket.approvalId);
    await uninstall(name);
    const k1 = await kept(name);
    assert.equal(k1.version, "1.1.0");
    assert.ok((await A.get("/kept-data", owner)).body.kept.some((e: { name: string }) => e.name === name));
    assert.equal((await A.get("/kept-data", marketer)).status, 403);

    // No choice: refused, nothing queued.
    const none = await requestInstall(b);
    assert.equal(none.status, 409, JSON.stringify(none.body));
    assert.match(none.body.error, /keptData/);
    // Restore with a bundle whose applied migration changed: refused.
    const changed = await requestInstall(uninstallBundle(name, { migrations: ["CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL, x TEXT);"] }), "restore");
    assert.equal(changed.status, 409, JSON.stringify(changed.body));

    // Restore: the card says so, and the row is back.
    const res = await requestInstall(b, "restore");
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const card = (await A.get(`/approvals/${res.body.ticket.approvalId}`, owner)).body.approval;
    const kd = card.payload.keptData;
    assert.deepEqual(
      { choice: kd.choice, exists: kd.exists, displayName: kd.displayName, author: kd.author, sameCode: kd.sameCode },
      { choice: "restore", exists: true, displayName: `Test ${name}`, author: "morshedgit", sameCode: true },
    );
    // Different code over the same data is flagged on its card.
    const other = await requestInstall(uninstallBundle(name, { code: "v2" }), "restore");
    assert.equal(other.status, 202, JSON.stringify(other.body));
    assert.equal((await A.get(`/approvals/${other.body.ticket.approvalId}`, owner)).body.approval.payload.keptData.sameCode, false);
    assert.equal((await k.post(`/test/approvals/${other.body.ticket.approvalId}/reject`, { userId: "owner-1" })).status, 200);
    await approveOk(res.body.ticket.approvalId);
    assert.deepEqual((await sql(name, "SELECT body FROM notes")).value, [{ body: "kept row" }]);
    // A restore starts a new version history: rollback cannot reach the
    // uninstalled plugin's code.
    const versions = (await k.get(`/test/plugins/${name}/versions`)).body.versions as { current: boolean }[];
    assert.equal(versions.length, 1, JSON.stringify(versions));
    // Once decided, the card keeps the choice and does not claim the data is gone.
    const decided = (await A.get(`/approvals/${res.body.ticket.approvalId}`, owner)).body.approval;
    assert.deepEqual(decided.payload.keptData, { choice: "restore" });
    assert.equal(await kept(name), null);
    assert.ok(!(await A.get("/kept-data", owner)).body.kept.some((e: { name: string }) => e.name === name));

    // Clean: the kept data is deleted and the plugin starts empty.
    await uninstall(name);
    await install(b, "clean");
    assert.deepEqual((await sql(name, "SELECT body FROM notes")).value, []);
    assert.equal(await kept(name), null);
  });

  test("deleteData on the ticket deletes the database at once; a reinstall then needs no choice", async () => {
    const name = uniqueName();
    const b = uninstallBundle(name);
    await install(b);
    await sql(name, "INSERT INTO notes (body) VALUES ('gone')");
    const done = await uninstall(name, true);
    assert.equal(done.result.value.dataKeptUntil, null);
    assert.equal(await kept(name), null);
    assert.equal((await requestInstall(b, "restore")).status, 409);
    await install(b);
    assert.deepEqual((await sql(name, "SELECT body FROM notes")).value, []);
  });

  test("kept data is deleted when its time is up, or sooner on an Owner's request", async () => {
    const timed = uniqueName();
    await install(uninstallBundle(timed));
    await uninstall(timed);
    await k.post(`/test/plugins/${timed}/kept-data/expire`, {});
    assert.equal(await kept(timed), null);
    assert.ok(!(await A.get("/kept-data", owner)).body.kept.some((e: { name: string }) => e.name === timed));
    const timedLog = (await A.get(`/plugins/${timed}/log`, owner)).body.log as { kind: string }[];
    assert.ok(timedLog.some((l) => l.kind === "plugin.data-deleted"));

    const asked = uniqueName();
    await install(uninstallBundle(asked));
    await uninstall(asked);
    assert.equal((await A.post(`/kept-data/${asked}/delete`, {}, marketer)).status, 403);
    assert.equal((await A.post(`/kept-data/${asked}/delete`, {}, owner)).status, 200);
    assert.equal(await kept(asked), null);
    assert.equal((await A.post(`/kept-data/${asked}/delete`, {}, owner)).status, 404);
  });
});

type LogLine = { kind: string; message: string; data?: { instanceId?: string } };
const logOf = async (name: string) => (await A.get(`/plugins/${name}/log`, owner)).body.log as LogLine[];
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("nothing of the plugin outlives an approved uninstall", () => {
  test("a call still running when the uninstall is approved cannot ask for a sign-off or start a run", async () => {
    const name = uniqueName();
    await install(uninstallBundle(name));
    const ask = { binding: "APPROVALS", method: "request", args: [{ title: "Late", items: [{ kind: "text", label: "a", text: "b" }] }] };
    const start = { binding: "WORKFLOWS", method: "start", args: ["later", {}] };
    // A call the kernel counts as running (its stubs work) until the uninstall.
    const open = (await k.post(`/test/plugins/${name}/calls/open`, {})).body.call as string;
    assert.equal((await k.get(`/test/plugins/${name}/calls/${open}`)).body.state, "running");
    const began = Date.now();
    const calls = [act(name, "slow", { o: { ...ask, ms: 3000 } }), act(name, "slow", { o: { ...start, ms: 3000 } })];
    // Both calls have started (each writes a note first) before the uninstall.
    for (let i = 0; i < 50; i++) {
      const r = await act(name, "sql", { s: "SELECT COUNT(*) AS n FROM notes WHERE body = 'slow'" });
      if (r.body.result?.value?.[0]?.n === 2) break;
      await pause(100);
    }
    await uninstall(name);
    // Every stub of a call that was running is refused from now on.
    assert.equal((await k.get(`/test/plugins/${name}/calls/${open}`)).body.state, "ended");
    for (const res of await Promise.all(calls)) {
      // The call either ended with the plugin (local workerd aborts it with
      // the facet: "plugin uninstalled"), or its stub refused.
      if (res.status === 200) assert.equal(res.body.result.ok, false, JSON.stringify(res.body));
      else assert.match(JSON.stringify(res.body), /plugin uninstalled/);
    }
    // Past the moment the plugin's code makes its stub calls, whether or not
    // the kernel still waited for it.
    await pause(Math.max(0, began + 4500 - Date.now()));
    const left = (await k.get(`/test/approvals?plugin=${name}`)).body.approvals as { state: string }[];
    assert.deepEqual(left.filter((a) => a.state === "pending"), [], JSON.stringify(left));
    assert.ok(!(await logOf(name)).some((l) => l.kind === "workflow.started"), "no run was started");
  });

  test("a run the kernel marked done without terminating it stops when it wakes", async () => {
    const name = uniqueName();
    await install(uninstallBundle(name));
    const run = await stub(name, "WORKFLOWS", "start", ["soon", {}]);
    const id = run.instanceId as string;
    const row = async () => (await k.get(`/test/workflow-row/${id}`)).body.row as { phase: string; outcome: string | null };
    for (let i = 0; i < 40 && (await row()).phase !== "sleeping"; i++) await pause(100);
    assert.equal((await row()).phase, "sleeping");
    await k.post(`/test/workflow-row/${id}/mark-done`, {});
    let stopped: LogLine | undefined;
    for (let i = 0; i < 100 && !stopped; i++) {
      stopped = (await logOf(name)).find((l) => l.kind === "workflow.stopped" && l.data?.instanceId === id);
      if (!stopped) await pause(200);
    }
    assert.ok(stopped, "the run logged that it stopped");
    assert.match(stopped.message, /the kernel already ended this run/);
    assert.ok(!(await logOf(name)).some((l) => l.kind === "workflow.ran" && l.data?.instanceId === id), "its action never ran");
    assert.equal((await row()).phase, "done");
  });

  test("a sign-off left pending by an uninstalled plugin is withdrawn by a reinstall, when asked and when approved", async () => {
    const name = uniqueName();
    const b = uninstallBundle(name);
    await install(b);
    await uninstall(name);
    const first = (await k.post("/test/approvals/leftover", { plugin: name })).body.ticket;
    const req = await requestInstall(b, "restore");
    assert.equal(req.status, 202, JSON.stringify(req.body));
    const t1 = await ticket(first.approvalId);
    assert.equal(t1.state, "withdrawn");
    assert.match(t1.withdrawnReason, /was uninstalled/);
    // The install request itself stays pending; a leftover made after it is
    // withdrawn when it is approved.
    assert.equal((await ticket(req.body.ticket.approvalId)).state, "pending");
    const second = (await k.post("/test/approvals/leftover", { plugin: name })).body.ticket;
    await approveOk(req.body.ticket.approvalId);
    assert.equal((await ticket(second.approvalId)).state, "withdrawn");
    assert.equal((await k.post(`/test/approvals/${second.approvalId}/approve`, { userId: "owner-1" })).status, 409);
  });
});
