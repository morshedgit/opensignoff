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
import { api, bundle, type Session } from "./kit.ts";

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

// A probe plugin that can ask for sign-offs, start a sleeping workflow and
// publish pages.
function uninstallBundle(name: string, o: { version?: string; migrations?: string[] } = {}): Bundle {
  const files = bundle({ name, version: o.version, contractVersion: "0.2", scopes: ["approvals.request", "workflows.run", "pages.publish"], migrations: o.migrations });
  const m = JSON.parse(files["manifest.json"]);
  m.workflows = [{ name: "later", description: "Waits a week, then runs.", steps: [{ sleep: "1 week" }, { call: "version" }] }];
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
    await uninstall(name);
    const k1 = await kept(name);
    assert.equal(k1.version, "1.0.0");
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
    assert.deepEqual({ choice: card.payload.keptData.choice, exists: card.payload.keptData.exists }, { choice: "restore", exists: true });
    await approveOk(res.body.ticket.approvalId);
    assert.deepEqual((await sql(name, "SELECT body FROM notes")).value, [{ body: "kept row" }]);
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
