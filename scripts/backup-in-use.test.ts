// Issue #427: backups of a workspace in use, and restores over it.
// - F-02: a backup read while the workspace changed can hold a row whose
//   parent is not in it, and one key twice; it still loads, the rows are
//   left out and counted, and the dry run and the restore say so.
// - F-05: a send approval withdrawn and a page taken down after the backup
//   stay stopped after a restore over this workspace, and both reports list
//   them.
// - F-06: while a restore runs, every entry point that writes refuses with
//   a 503 and a plain message; reads, sign-in and the backup routes go on.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { startKernel, type Started } from "./harness.ts";
import { api, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let key = "";

const NOW = "2026-12-01T00:00:00.000Z";

async function sql(...statements: string[]) {
  const r = await k.post("/test/sql", { sql: statements });
  assert.equal(r.status, 200, JSON.stringify(r.body));
}
async function rows(table: string) {
  return (await k.get(`/test/backups/rows/${table}`)).body.rows as Record<string, unknown>[];
}
async function drive(): Promise<{ steps: number }> {
  const r = await k.post("/test/backups/drive", {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}
async function run(id: string) {
  return (await A.get(`/backups/runs/${id}`, owner)).body.run;
}
async function startAndDrive(path: string, body: unknown) {
  const r = await A.post(path, body, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await drive();
  return run(r.body.runId);
}
const approval = (id: string, state: string) =>
  `INSERT INTO item_approvals (id, item_id, kind, plugin, digest, purpose, business, recipients, state, created_at, approved_at) VALUES ('${id}', 'item-${id}', 'x.mail', 'x', 'd', 'marketing', 'b', 1, '${state}', '${NOW}', '${NOW}')`;
const page = (path: string) => `INSERT INTO published_pages (path, plugin, title, document, form, approval_id, published_at) VALUES ('${path}', 'x', 'T', '{}', '{}', 'a', '${NOW}')`;

before(async () => {
  k = await startKernel({ r2: ["BACKUP_BUCKET"], vars: { TEST_BACKUP_PART_BYTES: "65536" } });
  A = api(k);
  owner = await A.setup("owner@example.com", "owner-password-1");
  key = (await A.post("/backups/key", {}, owner)).body.key as string;
  const r = await A.post("/backups/destination", { kind: "r2", target: "main" }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await k.post(`/test/approvals/${r.body.approvalId}/approve`, { userId: owner.user.id })).status, 200);
});
after(async () => {
  await k?.stop();
});

describe("a backup made while the workspace changes, restored over it", () => {
  let backupId = "";
  let tagged = "";
  let safety = "";

  before(async () => {
    const c = await A.post("/contacts", { name: "Tagged Person", email: "tagged@example.com" }, owner);
    assert.equal(c.status, 201, JSON.stringify(c.body));
    tagged = c.body.contact.id;
    await sql(`UPDATE contacts SET tags = '["vip"]' WHERE id = '${tagged}'`, `INSERT INTO contact_tags (contact_id, tag) VALUES ('${tagged}', 'vip')`);
    await sql(approval("kept-on", "active"), approval("stopped-later", "active"), page("/still-live"), page("/taken-down"));
    // While the backup reads: a contact is made with its tag after the
    // contacts were read (its tag is in the backup, the contact is not),
    // and a tag is written again after its first page was read (its key
    // comes twice).
    const hook = await k.post("/test/backups/export-hook", {
      hooks: [
        {
          table: "contacts",
          sql: [`INSERT INTO contacts (id, name, email, tags, created_by, created_at, updated_at) VALUES ('late-contact', 'Late', 'late@example.com', '["late"]', 'core', '${NOW}', '${NOW}')`, "INSERT INTO contact_tags (contact_id, tag) VALUES ('late-contact', 'late')"],
        },
        { table: "contact_tags", rows: 1, sql: ["UPDATE contact_tags SET rowid = (SELECT MAX(rowid) FROM contact_tags) + 1 WHERE rowid = (SELECT MIN(rowid) FROM contact_tags)"] },
      ],
    });
    assert.equal(hook.status, 200);
    const made = await startAndDrive("/backups/run", { selfCheck: true });
    assert.equal(made.state, "done", JSON.stringify(made));
    backupId = made.backupId;
    // After the backup: one approval withdrawn, one page taken down, and
    // an approval and a page the backup does not have.
    await sql(`UPDATE item_approvals SET state = 'withdrawn', reason = 'by hand', ended_at = '${new Date().toISOString()}' WHERE id = 'stopped-later'`, approval("added-after", "active"), page("/added-after"));
    assert.equal((await A.post("/pages/unpublish", { path: "/taken-down" }, owner)).status, 200);
  });

  test("the backup's self-check loaded its rows and says what it left out", async () => {
    const s = (await rows("backup_settings"))[0];
    assert.equal(s.selfcheck_backup, backupId);
    assert.equal(s.selfcheck_ok, 1, String(s.selfcheck_message));
    assert.match(String(s.selfcheck_message), /Read back and loaded all .*1 rows refer to a record that is not in the backup/);
    assert.equal((await rows("backups")).find((b) => b.id === backupId)?.verified, 1);
  });

  test("the dry run passes, counts the rows it leaves out, and lists what stays stopped", async () => {
    const dry = await startAndDrive("/backups/dry-run", { backupId, key });
    assert.equal(dry.state, "done", JSON.stringify(dry));
    assert.equal(dry.report.ok, true, JSON.stringify(dry.report));
    assert.equal(dry.report.kind, "over");
    assert.deepEqual(dry.report.leftOut, { orphans: { contact_tags: 1 }, repeats: { contact_tags: 1 } });
    const line = dry.report.checks.find((c: { name: string }) => c.name === "rows");
    assert.match(line.detail, /1 rows refer to a record that is not in the backup.*1 in contact tags.*1 rows repeat a key/);
    assert.deepEqual(dry.report.staysStopped, { approvals: 1, pages: 1, approvalIds: ["stopped-later"], paths: ["/taken-down"] });
    // Issue #433: only a restore that removes data marks it.
    assert.equal((await rows("backup_settings"))[0].restore_removed_at, null);
  });

  test("the restore over loads it, leaves those rows out, and keeps what was stopped here stopped", async () => {
    const started = await A.post("/backups/restore", { backupId, key, over: true }, owner);
    assert.equal(started.status, 200, JSON.stringify(started.body));
    await drive();
    // The run started is the safety backup; the restore follows it.
    assert.equal((await run(started.body.runId)).state, "done");
    const restore = (await rows("backup_runs")).filter((r) => r.kind === "restore").at(-1)!;
    const done = await run(String(restore.id));
    assert.equal(done.state, "done", JSON.stringify(done));
    assert.equal(done.report.ok, true, JSON.stringify(done.report.differences));
    assert.deepEqual(done.report.leftOut, { orphans: { contact_tags: 1 }, repeats: { contact_tags: 1 } });
    assert.deepEqual(done.report.stopped, { approvals: 1, pages: 1, approvalIds: ["stopped-later"], paths: ["/taken-down"] });
    // Issue #433: when it started removing this workspace, after it started.
    const removedAt = String((await rows("backup_settings"))[0].restore_removed_at);
    assert.ok(removedAt >= String(restore.started_at), `${removedAt} after ${restore.started_at}`);
    // The contact made while the backup was read is not in it, nor its tag.
    assert.deepEqual((await rows("contact_tags")).map((r) => [r.contact_id, r.tag]), [[tagged, "vip"]]);
    assert.ok(!(await rows("contacts")).some((r) => r.id === "late-contact"));
    const states = Object.fromEntries((await rows("item_approvals")).filter((r) => String(r.id).match(/kept-on|stopped-later/)).map((r) => [r.id, r.state]));
    assert.deepEqual(states, { "kept-on": "active", "stopped-later": "withdrawn" });
    assert.deepEqual((await rows("published_pages")).map((r) => r.path), ["/still-live"]);
    safety = String(done.report.safetyBackup);
  });

  test("restoring the safety backup goes back: what the backup did not have comes back as it was", async () => {
    const dry = await startAndDrive("/backups/dry-run", { backupId: safety, key });
    assert.equal(dry.report.ok, true, JSON.stringify(dry.report));
    assert.deepEqual(dry.report.staysStopped, { approvals: 0, pages: 0, approvalIds: [], paths: [] });
    const started = await A.post("/backups/restore", { backupId: safety, key, over: true }, owner);
    assert.equal(started.status, 200, JSON.stringify(started.body));
    // The restore's reads of the whole workspace take 3 calls a step here,
    // so they go on over many steps from where each stopped.
    assert.equal((await k.post("/test/backups/read-back-calls", { n: 3 })).status, 200);
    let steps = 0;
    try {
      steps = (await drive()).steps;
    } finally {
      await k.post("/test/backups/read-back-calls", { n: null });
    }
    assert.ok(steps >= 20, `the reads took ${steps} steps`);
    const restore = (await rows("backup_runs")).filter((r) => r.kind === "restore").at(-1)!;
    const done = await run(String(restore.id));
    assert.equal(done.state, "done", JSON.stringify(done));
    assert.equal(done.report.ok, true, JSON.stringify(done.report.differences));
    const states = Object.fromEntries((await rows("item_approvals")).filter((r) => String(r.id).match(/kept-on|stopped-later|added-after/)).map((r) => [r.id, r.state]));
    assert.deepEqual(states, { "kept-on": "active", "stopped-later": "withdrawn", "added-after": "active" });
    assert.deepEqual((await rows("published_pages")).map((r) => r.path).sort(), ["/added-after", "/still-live"]);
    assert.ok((await rows("contacts")).some((r) => r.id === "late-contact"));
  });
});

// Issue #433: what was stopped here is read up to 2,000 of each, newest
// first; past that, the dry run and the restore say so.
describe("more stopped here than a restore looks at", () => {
  test("the dry run says that only the newest 2,000 were looked at", async () => {
    const made = await startAndDrive("/backups/run", {});
    assert.equal(made.state, "done", JSON.stringify(made));
    const at = new Date(Date.now() + 1000).toISOString();
    await sql(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2001) INSERT INTO item_approvals (id, item_id, kind, plugin, digest, purpose, business, recipients, state, created_at, approved_at, ended_at) SELECT 'many-' || i, 'item-many-' || i, 'x.mail', 'x', 'd', 'marketing', 'b', 1, 'withdrawn', '${NOW}', '${NOW}', '${at}' FROM n`,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2001) INSERT INTO plugin_log (id, plugin, at, kind, message, data) SELECT 'down-' || i, 'x', '${at}', 'page.unpublished', 'down', json_object('path', '/down-' || i) FROM n`,
    );
    try {
      const dry = await startAndDrive("/backups/dry-run", { backupId: made.backupId, key });
      assert.equal(dry.state, "done", JSON.stringify(dry));
      assert.deepEqual(dry.report.staysStopped.capped, { approvals: true, pages: true, max: 2000 });
    } finally {
      await sql("DELETE FROM item_approvals WHERE id LIKE 'many-%'", "DELETE FROM plugin_log WHERE id LIKE 'down-%'");
    }
  });
});

describe("a step that fails", () => {
  test("a plain error is tried again by the next steps and the run goes on; the third in a row ends it", async () => {
    assert.equal((await k.post("/test/backups/fail-next", { message: "the store did not answer", times: 2, final: false })).status, 200);
    const ok = await startAndDrive("/backups/run", {});
    assert.equal(ok.state, "done", JSON.stringify(ok));
    assert.equal((await k.post("/test/backups/fail-next", { message: "the store did not answer", times: 3, final: false })).status, 200);
    const failed = await startAndDrive("/backups/run", {});
    assert.equal(failed.state, "failed", JSON.stringify(failed));
    assert.match(failed.error, /the store did not answer/);
  });
});

describe("while a restore runs, nothing writes", () => {
  before(async () => {
    await sql(`INSERT INTO backup_runs (id, kind, backup_id, trigger, state, phase, cursor, tallies, parts, selfcheck, started_at, updated_at, place) VALUES ('restore-held', 'restore', 'none', 'manual', 'running', 'load', '{"stage":"load","i":0,"after":0}', '{}', '[]', 0, '${NOW}', '${NOW}', '{}')`);
  });
  after(async () => {
    await sql("UPDATE backup_runs SET state = 'failed', finished_at = updated_at WHERE id = 'restore-held'");
  });

  test("the API refuses a write with a 503 and a plain message; reads, sign-in and the backup screen go on", async () => {
    const refused = await A.post("/contacts", { name: "During", email: "during@example.com" }, owner);
    assert.equal(refused.status, 503, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, "restore.running");
    assert.match(refused.body.error.message, /being restored from a backup/);
    assert.equal((await A.get("/contacts", owner)).status, 200);
    assert.equal((await A.post("/login", { email: "owner@example.com", password: "owner-password-1" })).status, 200);
    assert.equal((await A.get("/backups", owner)).status, 200);
    assert.equal((await A.post("/backups/settings", { includeFiles: false }, owner)).status, 503);
    assert.ok(!(await rows("contacts")).some((r) => r.email === "during@example.com"));
  });

  test("MCP, the public forms and calls from outside are refused too", async () => {
    const mcp = await fetch(new URL("/mcp", k.url), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(mcp.status, 503);
    const pub = async (path: string, method: string) => (await k.post("/test/public-loopback", { path, method, headers: { "content-type": "application/x-www-form-urlencoded" }, body: method === "GET" ? undefined : "a=1" })).body.status;
    assert.equal(await pub("/_os/f/some-page", "POST"), 503);
    assert.equal(await pub("/_os/h/some-plugin/hook", "GET"), 503);
    // A page is still served (here: none is live at this path).
    assert.equal(await pub("/no-such-page", "GET"), 404);
  });

  test("the Owner can still stop the run", async () => {
    const r = await A.post("/backups/runs/restore-held/stop", {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await run("restore-held")).state, "failed");
  });
});
