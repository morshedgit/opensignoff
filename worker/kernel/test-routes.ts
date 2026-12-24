// Test-only HTTP routes for the loader, mounted under /test. They have no
// authentication, so index.ts serves them only when SPIKE_ROUTES is "1" (set
// by scripts/harness.ts, never in wrangler.jsonc). The real kernel API (MCP
// server, shell, approver UI with auth) is later work; these routes call the
// same kernel functions it will call.
import { Hono } from "hono";
import type { Bundle } from "../../contract/v0/validate.ts";
import { approvalQueue, decideApproval } from "./approvals.ts";
import { errorMessage, plugins, publicOrigin, type KernelEnv } from "./env.ts";
import { fakeCore } from "./fake-core.ts";
import { requestInstall, requestUpgrade } from "./install.ts";
import { api, API_ROUTES } from "./api.ts";
import { database, KERNEL_MIGRATIONS, migrate } from "./schema.ts";
import { removeFile } from "./media.ts";
import { sweepVersions, versionGuard } from "./media-use.ts";
import { sweepOAuthGrants } from "./mcp-oauth.ts";
import { fromBase64, removeVersion, saveVersion, uploadBase64 } from "./media.ts";
import { b64, hashPassword, unb64 } from "./identity.ts";
import { putSecret } from "./vault.ts";
import { ringReadsForTest, takeOver } from "./key-ring.ts";
import { failTicketNoticesForTest, runStatus, sweepTickets } from "./workflows.ts";
import { isPreviewId, previewSupervisor } from "./preview.ts";
import { livePage } from "./pages.ts";
import { publicApp, PUBLIC_ROUTES } from "./public-site.ts";
import { counterRows, countPost, purgeFormCounters, signCallToken, type CounterKey } from "./forms.ts";
import { recordByUser } from "./consent.ts";
import { addSuppression } from "./suppression.ts";
import { contactFieldValues } from "./contact-fields.ts";
import { searchContacts } from "./contact-search.ts";
import { deliverSends } from "./sends.ts";
import { pruneLinks } from "./engagement.ts";
import { recordContactEvent, type ContactEventRecord } from "./contact-events.ts";
import { loadEvent } from "./events.ts";
import { startFlowsFor } from "./flows.ts";
import { notifyTeamFor } from "./internal.ts";
import { tidyActivity } from "./activity.ts";
import { callInboundFromSiteWorker, INBOUND_PATH, inboundTarget, type CallInboundOptions } from "./inbound.ts";
import type { JsonValue } from "../../contract/v0/types.ts";
import { BACKED_UP_TABLES, backupCron, claimRun, durableVersionsSetForTest, emptiness, schemaExtraSetForTest, lostLeaseForTest, failNextStepForTest,
  exportHookForTest,
  readBackCallsForTest, interruptForTest, LEFT_OUT_TABLES, releaseRun, saveForTest, startBackup, stepBackups, stepPassesForTest, lateMaxForTest, lateHardForTest, copyRowsForTest, interruptCountForTest } from "./backups.ts";
import { statedLength } from "./media.ts";

const app = new Hono<{ Bindings: KernelEnv }>();

const refuse = (r: { status: 400 | 403 | 404 | 409 | 422; error: string; errors?: unknown[] }) => Response.json({ error: r.error, ...(r.errors ? { errors: r.errors } : {}) }, { status: r.status });

app.post("/plugins/install", async (c) => {
  const { bundle, keptData } = await c.req.json<{ bundle: unknown; keptData?: unknown }>();
  const r = await requestInstall(c.env, bundle, { keptData });
  return r.ok ? c.json({ ticket: r.ticket }, 202) : refuse(r);
});

// Issue #166: the supervisor's kept-data record, and its retention alarm run
// now as if the time were up.
app.get("/plugins/:name/kept-data", async (c) => c.json({ kept: await plugins(c.env, c.req.param("name")).keptData() }));
app.get("/plugins/:name/versions", async (c) => c.json({ versions: await plugins(c.env, c.req.param("name")).versions() }));
// A call that never settles, and the state its stubs would see.
app.post("/plugins/:name/calls/open", async (c) => c.json({ call: await plugins(c.env, c.req.param("name")).openCallForTest() }));
app.get("/plugins/:name/calls/:call", async (c) => c.json({ state: await plugins(c.env, c.req.param("name")).callState(c.req.param("call")) }));
// Issue #266: the plugin's next call starts cold; how many times its
// supervisor compiled code.
// Issue #394: a supervisor's tables in an older shape, then a restart; its
// schema version and _os_versions columns after.
app.post("/plugins/:name/old-shape", async (c) => {
  try {
    await plugins(c.env, c.req.param("name")).oldShapeForTest();
  } catch {
    // ctx.abort() ends the call with an error; the next call starts fresh.
  }
  return c.json(await plugins(c.env, c.req.param("name")).durableSchemaForTest());
});
app.get("/plugins/:name/compiles", async (c) => c.json({ compiles: await plugins(c.env, c.req.param("name")).compilesForTest() }));
app.post("/plugins/:name/drop-code", async (c) => {
  await plugins(c.env, c.req.param("name")).dropCodeForTest();
  return c.json({ ok: true });
});
app.post("/plugins/:name/cool", async (c) => {
  await plugins(c.env, c.req.param("name")).coolForTest();
  return c.json({ ok: true });
});
app.post("/plugins/:name/kept-data/expire", async (c) => {
  await plugins(c.env, c.req.param("name")).expireKeptDataForTest();
  return c.json({ ok: true });
});

app.post("/plugins/:name/upgrade", async (c) => {
  const { bundle } = await c.req.json<{ bundle: unknown }>();
  const r = await requestUpgrade(c.env, c.req.param("name"), bundle);
  return r.ok ? c.json({ ticket: r.ticket, report: r.report }, 202) : refuse(r);
});

// Calls the supervisor directly, skipping the queue, to test its own consent
// guard. Test-only.
app.post("/plugins/:name/swap", async (c) => {
  const { bundle, consent = false } = await c.req.json<{ bundle: Bundle; consent?: boolean }>();
  const r = await plugins(c.env, c.req.param("name")).install(bundle, { mode: "upgrade", consent });
  return r.ok ? c.json(r) : refuse(r);
});

app.post("/plugins/:name/actions/:action", async (c) => {
  // `actor` stands in for a session, so a test can name a user the session
  // routes would no longer let in (disabled, never activated).
  const { input = {}, actor } = await c.req.json<{ input?: unknown; actor?: { userId: string; role: "owner" | "marketer" | "staff" } }>();
  const r = await plugins(c.env, c.req.param("name")).callAction(c.req.param("action"), input, { origin: "ui", ...(actor ? { actor } : {}) }, null, null, false, true);
  return r.ok ? c.json({ result: r.result ?? null }) : refuse(r);
});

// Writes the vault directly, without a session. The real route is
// POST /api/plugins/:name/credentials/:credential (Owner only).
app.post("/plugins/:name/credentials", async (c) => {
  const { name, secret } = await c.req.json<{ name: string; secret: string }>();
  if (typeof name !== "string" || typeof secret !== "string") return c.json({ error: "name and secret are required" }, 400);
  await putSecret(c.env, c.req.param("name"), name, secret, { userId: "test" });
  return c.json({ ok: true });
});

// Issue #353: one backup handler of a destination plugin, called as the
// kernel calls it (callBackup, origin "backup"). `data` is base64; bytes
// come back as base64.
app.post("/plugins/:name/backup/:op", async (c) => {
  const op = c.req.param("op") as "put" | "get" | "list" | "delete";
  const input = await c.req.json<Record<string, unknown>>();
  if (typeof input.data === "string") input.data = unb64(input.data);
  try {
    const r = await plugins(c.env, c.req.param("name")).callBackup(op, input);
    return c.json({ ok: true, value: r instanceof Uint8Array ? { base64: b64(r) } : (r ?? null) });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

// Issue #392: one log line, so a test that reads the kernel's logs can show
// it does see them.
app.post("/log", async (c) => {
  const { line } = await c.req.json<{ line: string }>();
  console.error(String(line).slice(0, 200));
  return c.json({ ok: true });
});

// Issue #425: how many times the vault key ring was read from D1 since the
// last reset; and keys put in the ring as a restore would take them over.
app.post("/key-ring/reads", async (c) => {
  const { reset } = await c.req.json<{ reset?: boolean }>().catch(() => ({ reset: false }));
  return c.json({ reads: ringReadsForTest(reset === true) });
});
app.post("/key-ring/take-over", async (c) => {
  const { keys } = await c.req.json<{ keys: string[] }>();
  try {
    return c.json({ added: await takeOver(c.env, keys, { userId: "test" }) });
  } catch (err) {
    return c.json({ error: errorMessage(err) }, 409);
  }
});

// The vault's raw rows, to check what is stored at rest.
app.get("/vault/rows", async (c) => {
  const db = await database(c.env);
  return c.json({ rows: (await db.prepare("SELECT * FROM vault ORDER BY plugin, name").all()).results });
});

// The kernel API route table, and the routes Hono actually registered, so a
// test can walk every route and find any added outside route().
app.get("/api-routes", (c) => c.json({ routes: API_ROUTES, registered: api.routes.map((r) => ({ method: r.method, path: r.path })) }));

// Moves a session's or an invite's expiry into the past, to test that the
// expiry is enforced without waiting 12 or 72 hours.
app.post("/identity/expire", async (c) => {
  const { kind, email } = await c.req.json<{ kind: "sessions" | "invite"; email: string }>();
  const db = await database(c.env);
  const past = new Date(Date.now() - 60_000).toISOString();
  const sql =
    kind === "sessions"
      ? "UPDATE sessions SET expires_at = ? WHERE user_id = (SELECT id FROM users WHERE email = ?)"
      : "UPDATE users SET invite_expires_at = ? WHERE email = ? AND invite_hash IS NOT NULL";
  const r = await db.prepare(sql).bind(past, email).run();
  return c.json({ changed: r.meta.changes });
});

// Issue #21. Stores a user's password hashed with older parameters, as a
// database from before a change of PBKDF2_ITERATIONS or of the algorithm
// would hold, to test the rehash on sign-in.
app.post("/identity/legacy-hash", async (c) => {
  const { email, password, iterations, algorithm } = await c.req.json<{ email: string; password: string; iterations: number; algorithm: string | null }>();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await hashPassword(password, salt, iterations);
  const db = await database(c.env);
  const r = await db
    .prepare("UPDATE users SET pw_hash = ?, pw_salt = ?, pw_iterations = ?, pw_algorithm = ? WHERE email = ?")
    .bind(b64(hash), b64(salt), iterations, algorithm, email)
    .run();
  return c.json({ changed: r.meta.changes });
});

// The stored hash parameters and disable record of one user (never the hash).
app.get("/identity/user-row", async (c) => {
  const db = await database(c.env);
  const row = await db
    .prepare("SELECT pw_algorithm, pw_iterations, pw_salt, disabled_at, disabled_by, invite_hash FROM users WHERE email = ?")
    .bind(c.req.query("email"))
    .first();
  return c.json({ row });
});

// Row counts for the purge test, and backdating every login attempt past the
// rate-limit window.
app.get("/identity/counts", async (c) => {
  const db = await database(c.env);
  const now = new Date().toISOString();
  const n = async (sql: string, ...args: unknown[]) => (await db.prepare(sql).bind(...args).first<{ n: number }>())!.n;
  return c.json({
    sessions: await n("SELECT COUNT(*) AS n FROM sessions"),
    expiredSessions: await n("SELECT COUNT(*) AS n FROM sessions WHERE expires_at <= ?", now),
    loginAttempts: await n("SELECT COUNT(*) AS n FROM login_attempts"),
  });
});
app.post("/identity/attempts/backdate", async (c) => {
  const db = await database(c.env);
  const r = await db.prepare("UPDATE login_attempts SET at = ?").bind(new Date(Date.now() - 16 * 60_000).toISOString()).run();
  return c.json({ changed: r.meta.changes });
});

app.get("/plugins/:name/state", async (c) => c.json(await plugins(c.env, c.req.param("name")).state()));

app.get("/approvals", async (c) => {
  const plugin = c.req.query("plugin");
  return c.json({ approvals: await approvalQueue(c.env).list(plugin ? { plugin } : {}) });
});

app.get("/approvals/:id", async (c) => {
  const a = await approvalQueue(c.env).get(c.req.param("id"));
  return a ? c.json(a) : c.json({ error: "no such approval" }, 404);
});

for (const decision of ["approve", "reject"] as const) {
  app.post(`/approvals/:id/${decision}`, async (c) => {
    const { userId, comment } = await c.req.json<{ userId: string; comment?: string }>();
    if (typeof userId !== "string" || userId === "") return c.json({ error: "userId is required" }, 400);
    const r = await decideApproval(c.env, c.req.param("id"), decision === "approve" ? "approved" : "rejected", { userId }, comment);
    return c.json({ approval: r.approval }, r.status);
  });
}

// Issue #163: a suppression entry without a signed provider event, so the
// deletion test can check the entry loses its plain address.
app.post("/suppressions/add", async (c) => {
  const { channel, address, reason } = await c.req.json<{ channel: "email"; address: string; reason: "hard_bounce" | "complaint" }>();
  return c.json({ added: await addSuppression(c.env, { channel, address, reason, source: "test" }) });
});

// Issue #163: every place in the kernel's D1 tables and the approval queue
// that still holds one of `needles` (a deleted contact's id, email, phone or
// name). Walks sqlite_master, so a table added later is covered without
// changing this route. Returns { table, column, n } per hit.
app.post("/scan", async (c) => {
  const { needles } = await c.req.json<{ needles: string[] }>();
  const db = await database(c.env);
  const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'").all<{ name: string }>()).results.map((r) => r.name);
  const hits: { table: string; column: string; needle: string; n: number }[] = [];
  for (const t of tables) {
    const cols = (await db.prepare(`SELECT name FROM pragma_table_info(?)`).bind(t).all<{ name: string }>()).results.map((r) => r.name);
    for (const col of cols) {
      for (const needle of needles) {
        const { n } = (await db.prepare(`SELECT COUNT(*) AS n FROM "${t}" WHERE instr(CAST("${col}" AS TEXT), ?) > 0`).bind(needle).first<{ n: number }>())!;
        if (n > 0) hits.push({ table: t, column: col, needle, n });
      }
    }
  }
  const queue = JSON.stringify(await approvalQueue(c.env).list({ limit: 500 }));
  for (const needle of needles) if (queue.includes(needle)) hits.push({ table: "approval queue", column: "*", needle, n: 1 });
  return c.json({ tables, hits });
});

// The stored field rows of a plugin (readable or not), and two searches.
app.get("/contact-fields/rows", async (c) => {
  const db = await database(c.env);
  return c.json({ rows: (await db.prepare("SELECT * FROM contact_field_values WHERE plugin = ? ORDER BY contact_id, field").bind(c.req.query("plugin") ?? "").all()).results });
});
app.get("/contact-fields/values/:id", async (c) => c.json({ values: await contactFieldValues(c.env, c.req.param("id")) }));
// The ids whose field ("<plugin>.<field>") is value; a field the installed
// plugins do not declare finds nothing.
app.post("/contact-fields/where", async (c) => {
  const { key, value } = await c.req.json<{ key: string; value: string | number | boolean }>();
  return c.json({ ids: await idsOf(c.env, { fields: [{ field: key, is: value }] }) });
});
// Makes every delete of a plugin's field values fail (a D1 trigger), or
// stops doing so, to test what happens when that delete fails.
app.post("/contact-fields/block-delete", async (c) => {
  const { plugin, block } = await c.req.json<{ plugin: string; block: boolean }>();
  if (!/^[a-z0-9-]{1,64}$/.test(plugin)) return c.json({ error: "plugin" }, 400);
  const db = await database(c.env);
  const name = `test_block_${plugin.replace(/-/g, "_")}`;
  await db.prepare(`DROP TRIGGER IF EXISTS ${name}`).run();
  if (block) await db.prepare(`CREATE TRIGGER ${name} BEFORE DELETE ON contact_field_values WHEN OLD.plugin = '${plugin}' BEGIN SELECT RAISE(ABORT, 'delete blocked by a test'); END`).run();
  return c.json({ ok: true });
});
app.get("/contact-tags", async (c) => c.json({ ids: await idsOf(c.env, { tags: [c.req.query("tag") ?? ""] }) }));
async function idsOf(env: KernelEnv, search: unknown): Promise<string[]> {
  try {
    return [...(await searchContacts(env, { ...(search as object), limit: 100 })).ids];
  } catch {
    return [];
  }
}

// A plugin workflow run with its outcome (the plugin's WORKFLOWS.get does not
// show the outcome).
app.get("/workflow-runs/:plugin/:id", async (c) => c.json(await runStatus(c.env, c.req.param("plugin"), c.req.param("id"))));

// Marks a run done in the kernel's table without terminating its instance,
// as an uninstall whose terminate failed leaves it (issue #166), so a test
// can check that the run stops when it wakes.
app.post("/workflow-row/:id/mark-done", async (c) => {
  const db = await database(c.env);
  await db.prepare("UPDATE workflow_runs SET phase = 'done', updated_at = ? WHERE instance_id = ?").bind(new Date().toISOString(), c.req.param("id")).run();
  return c.json({ ok: true });
});

// The kernel's own row for a run (phase and outcome).
app.get("/workflow-row/:id", async (c) => {
  const db = await database(c.env);
  return c.json({ row: await db.prepare("SELECT phase, outcome FROM workflow_runs WHERE instance_id = ?").bind(c.req.param("id")).first() });
});

// Calls the queue's expiry directly, as the ticket's Workflow does when its
// wait times out, to test the guard on its own.
app.post("/approvals/:id/expire", async (c) => c.json(await approvalQueue(c.env).expire(c.req.param("id"))));

// Issue #427: the next notices to approvers fail `n` times; a ticket's
// Workflow ended (terminated) as one that failed would be; the sweep that
// starts it again, at `now`.
app.post("/tickets/fail-notices", async (c) => {
  const { n } = await c.req.json<{ n: number }>();
  failTicketNoticesForTest(n);
  return c.json({ ok: true });
});
app.post("/tickets/:id/terminate", async (c) => {
  await (await c.env.TICKETS.get(c.req.param("id"))).terminate();
  return c.json({ ok: true });
});
app.get("/tickets/:id/status", async (c) => c.json(await (await c.env.TICKETS.get(c.req.param("id"))).status()));
app.post("/tickets/sweep", async (c) => {
  const { now } = await c.req.json<{ now?: number }>().catch(() => ({}) as { now?: number });
  return c.json({ restarted: await sweepTickets(c.env, now) });
});

// Moves a ticket's expiry into the past.
app.post("/approvals/:id/backdate", async (c) => {
  const body = await c.req.json<{ expired?: boolean }>();
  const a = await approvalQueue(c.env).backdateForTest(c.req.param("id"), body);
  return a ? c.json(a) : c.json({ error: "no such approval" }, 404);
});
// Issue #160: many contacts at once, each with a tag, an email address
// (`<prefix>-<n>@example.com`) and active express consent to marketing email
// recorded by `recordedBy`, in one batch, for the send tests.
app.post("/contacts/seed", async (c) => {
  const { prefix, count, tag, recordedBy = null } = await c.req.json<{ prefix: string; count: number; tag: string; recordedBy?: string | null }>();
  const db = await database(c.env);
  const now = new Date().toISOString();
  const rows = Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${String(i).padStart(5, "0")}`,
    email: `${prefix}-${i}@example.com`,
    name: `Guest ${i}`,
  }));
  const ids: string[] = [];
  for (let i = 0; i < rows.length; i += 400) {
    const part = JSON.stringify(rows.slice(i, i + 400));
    await db.batch([
      db.prepare("INSERT INTO contacts (id, name, email, tags, created_by, created_at, updated_at) SELECT json_extract(value, '$.id'), json_extract(value, '$.name'), json_extract(value, '$.email'), json_array(?), 'test', ?, ? FROM json_each(?)").bind(tag, now, now, part),
      db.prepare("INSERT INTO contact_tags (contact_id, tag) SELECT json_extract(value, '$.id'), ? FROM json_each(?)").bind(tag, part),
      db
        .prepare("INSERT INTO contact_consents (id, contact_id, purpose, channel, basis, reason, source, recorded_by, given_at, created_at, address) SELECT json_extract(value, '$.id') || '-consent', json_extract(value, '$.id'), 'marketing', 'email', 'express', 'recorded by a workspace user', 'core', ?, ?, ?, json_extract(value, '$.email') FROM json_each(?)")
        .bind(recordedBy, now, now, part),
    ]);
  }
  for (const r of rows) ids.push(r.id);
  return c.json({ ids });
});

// One cron run of queued emails, optionally with a smaller batch or for one
// email only, and an email's claim moved into the past as if its run had
// stopped.
app.post("/sends/run", async (c) => {
  const { perRun, only } = await c.req.json<{ perRun?: number; only?: string }>().catch(() => ({ perRun: undefined, only: undefined }));
  return c.json(await deliverSends(c.env, { ...(perRun !== undefined ? { perRun } : {}), ...(only !== undefined ? { only } : {}) }));
});
app.post("/sends/:approvalId/stale", async (c) => {
  const { contactId } = await c.req.json<{ contactId: string }>();
  const db = await database(c.env);
  const r = await db
    .prepare("UPDATE sends SET status = 'sending', lease = ? WHERE contact_id = ? AND approval_id = ?")
    .bind(new Date(Date.now() - 20 * 60_000).toISOString(), contactId, c.req.param("approvalId"))
    .run();
  return c.json({ changed: r.meta.changes });
});
// Emails waiting for the next day's limit made due now.
app.post("/sends/:approvalId/due", async (c) => {
  const db = await database(c.env);
  const r = await db.prepare("UPDATE sends SET waiting_until = ? WHERE approval_id = ? AND waiting_until IS NOT NULL").bind(new Date(Date.now() - 1000).toISOString(), c.req.param("approvalId")).run();
  return c.json({ changed: r.meta.changes });
});
// Issue #336: a send ticket as an older kernel asked it, without the field
// it did not have yet.
app.post("/approvals/:id/without-track-transactional", async (c) => {
  const a = await approvalQueue(c.env).dropTrackTransactionalForTest(c.req.param("id"));
  return a ? c.json(a) : c.json({ error: "no such approval" }, 404);
});
// Every email sent (or queued) under one item approval, and the approval.
app.get("/sends/:approvalId", async (c) => {
  const db = await database(c.env);
  const approval = await db.prepare("SELECT * FROM item_approvals WHERE id = ?").bind(c.req.param("approvalId")).first();
  const sends = (await db.prepare("SELECT * FROM sends WHERE approval_id = ? ORDER BY contact_id").bind(c.req.param("approvalId")).all()).results;
  return c.json({ approval, sends });
});

// Issue #309: one send's tracked links, what the provider reported about it,
// and the engagement events emitted for it; and the cron's prune with a
// given clock.
app.get("/engagement/:sendId", async (c) => {
  const db = await database(c.env);
  const id = c.req.param("sendId");
  const links = (await db.prepare("SELECT * FROM send_links WHERE send_id = ? ORDER BY idx").bind(id).all()).results;
  const engagement = (await db.prepare("SELECT * FROM send_engagement WHERE send_id = ? ORDER BY type").bind(id).all()).results;
  const events = (await db.prepare("SELECT type, payload, caused_by, status FROM events WHERE type LIKE 'email.%' AND instr(payload, ?) > 0 ORDER BY occurred_at, rowid").bind(id).all<{ type: string; payload: string; caused_by: string; status: string }>()).results.map((e) => ({ ...e, payload: JSON.parse(e.payload) }));
  const send = await db.prepare("SELECT provider FROM sends WHERE id = ?").bind(id).first<{ provider: string | null }>();
  return c.json({ links, engagement, events, provider: send?.provider ?? null });
});
app.post("/engagement/:sendId/provider", async (c) => {
  const db = await database(c.env);
  await db.prepare("UPDATE sends SET provider = ? WHERE id = ?").bind((await c.req.json<{ provider: string }>()).provider, c.req.param("sendId")).run();
  return c.json({ ok: true });
});
app.post("/engagement/prune", async (c) => c.json({ deleted: await pruneLinks(c.env, (await c.req.json<{ now: number }>()).now) }));
// Issue #307: an event recorded against a contact, as the kernel's own
// writers record it; the
// flow runs of an item; and an event's flows started again, as a second
// delivery of the same event would.
app.post("/contact-events", async (c) => {
  await recordContactEvent(c.env, await c.req.json<ContactEventRecord>());
  return c.json({ ok: true });
});
app.get("/flow-runs", async (c) => {
  const db = await database(c.env);
  return c.json({ runs: (await db.prepare("SELECT * FROM flow_runs WHERE item_id = ? ORDER BY started_at, id").bind(c.req.query("item") ?? "").all()).results });
});
// Issue #436: the cached items of every list made old (past the 10
// minutes and the retry minute, so the next email calls the provider
// again), older than the 7 days they are kept for (`stale`), or dropped
// (as if no call ever worked).
app.post("/list-cache/age", async (c) => {
  const { drop, stale } = await c.req.json<{ drop?: boolean; stale?: boolean }>();
  const db = await database(c.env);
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  if (drop) await db.prepare("DELETE FROM list_cache").run();
  else await db.prepare("UPDATE list_cache SET ok_at = ?, tried_at = ? WHERE ok_at IS NOT NULL").bind(ago(stale ? 8 * 86_400_000 : 11 * 60_000), ago(2 * 60_000)).run();
  return c.json({ ok: true });
});
// A running flow run as a lost one leaves it (issue #307): started long ago
// and never settled, for the stale-run cleanup's test.
app.post("/flow-runs/stale", async (c) => {
  const { approvalId, itemId, plugin, contactId, daysAgo } = await c.req.json<{ approvalId: string; itemId: string; plugin: string; contactId: string; daysAgo: number }>();
  const at = new Date(Date.now() - daysAgo * 86_400_000).toISOString();
  const id = `f-stale-${crypto.randomUUID()}`;
  const db = await database(c.env);
  await db.prepare("INSERT INTO flow_runs (id, approval_id, item_id, plugin, contact_id, event_id, state, step, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'running', 'welcome', ?, ?)").bind(id, approvalId, itemId, plugin, contactId, `stale-${id}`, at, at).run();
  return c.json({ id });
});
// Issue #416: the latest event of a type about a contact delivered again to
// one plugin's handler, as a retried delivery of the same event would.
app.post("/events/redeliver", async (c) => {
  const { type, contactId, plugin } = await c.req.json<{ type: string; contactId: string; plugin: string }>();
  const db = await database(c.env);
  const row = await db.prepare("SELECT id FROM events WHERE type = ? AND instr(payload, ?) > 0 ORDER BY occurred_at DESC LIMIT 1").bind(type, `"contactId":"${contactId}"`).first<{ id: string }>();
  const ev = row ? await loadEvent(c.env, row.id) : null;
  return c.json({ eventId: row?.id ?? null, delivered: ev ? (await plugins(c.env, plugin).deliverEvent(ev)).delivered : null });
});
app.post("/flows/redeliver", async (c) => {
  const { eventId } = await c.req.json<{ eventId: string }>();
  const ev = await loadEvent(c.env, eventId);
  return c.json({ started: ev ? await startFlowsFor(c.env, ev) : null });
});

// Issue #367: an event's internal notices again, as a second delivery of
// it would; the claims of one approval; and notices already sent today by
// other events, to reach the item's daily limit.
app.post("/internal/redeliver", async (c) => {
  const { eventId } = await c.req.json<{ eventId: string }>();
  const ev = await loadEvent(c.env, eventId);
  return c.json({ sent: ev ? await notifyTeamFor(c.env, ev) : null });
});
app.get("/internal/team-sends", async (c) => {
  const db = await database(c.env);
  return c.json({ rows: (await db.prepare("SELECT * FROM team_sends WHERE approval_id = ? ORDER BY created_at, address").bind(c.req.query("approval") ?? "").all()).results });
});
app.post("/internal/seed-today", async (c) => {
  const { approvalId, itemId, plugin, n, event } = await c.req.json<{ approvalId: string; itemId: string; plugin: string; n: number; event?: string }>();
  const db = await database(c.env);
  const at = new Date().toISOString();
  for (let i = 0; i < n; i++) await db.prepare("INSERT INTO team_sends (id, approval_id, item_id, plugin, event_id, address, status, created_at, at) VALUES (?, ?, ?, ?, ?, ?, 'sent', ?, ?)").bind(crypto.randomUUID(), approvalId, itemId, plugin, event ?? `seed-${i}-${crypto.randomUUID()}`, `seed-${i}@example.com`, at, at).run();
  return c.json({ ok: true });
});

// Makes the test outbound channel fail (or work again).
app.post("/fake-core/channel-fails", async (c) => {
  const { on } = await c.req.json<{ on: boolean }>();
  await fakeCore(c.env).setChannelFails(on === true);
  return c.json({ ok: true });
});

// A pending sign-off of a plugin that is not installed, as an uninstall
// whose withdraw step failed leaves it (issue #166).
app.post("/approvals/leftover", async (c) => {
  const { plugin } = await c.req.json<{ plugin: string }>();
  const ticket = await approvalQueue(c.env).create({ plugin, scope: "approvals.request", title: "Leftover", request: { title: "Leftover", items: [{ kind: "text", label: "a", text: "b" }] } });
  return c.json({ ticket });
});

// A ticket whose expiry is already past and whose Workflow has not run its
// timeout yet, to test that the queue itself refuses a late decision.
app.post("/approvals/backdated", async (c) => {
  const { plugin } = await c.req.json<{ plugin: string }>();
  const ticket = await approvalQueue(c.env).create({ plugin, scope: "approvals.request", title: "Backdated", request: { title: "Backdated", items: [] }, expiresInMs: -60_000 });
  return c.json({ ticket });
});

// A sign-off stored the way tickets were before issue #27 (requester only
// inside the request), then a restart of the queue object: its constructor
// runs the backfill. The route never calls backfillRequesters itself, so the
// test fails if the constructor stops doing it (issue #31).
app.post("/approvals/legacy-requested", async (c) => {
  const { requester, approver } = await c.req.json<{ requester: string; approver: string }>();
  const queue = approvalQueue(c.env);
  const ticket = await queue.create({ plugin: "core", scope: "approvals.request", title: "Legacy", request: { title: "Legacy", items: [{ kind: "text", label: "a", text: "b" }], requestedBy: { userId: requester } }, approver });
  try {
    await queue.restartForTest();
  } catch {
    // ctx.abort() ends the call with an error; the next call starts fresh.
  }
  return c.json({ ticket });
});

// Runs an action of a preview as the named user, as preview_call_action does
// for a signed-in one. Test-only.
app.post("/previews/:id/actions/:action", async (c) => {
  const id = c.req.param("id");
  if (!isPreviewId(id)) return c.json({ error: "not a preview id" }, 400);
  const { input = {}, actor } = await c.req.json<{ input?: unknown; actor?: { userId: string; role: "owner" | "marketer" | "staff" } }>();
  const sup = previewSupervisor(c.env, id);
  const r = await sup.callAction(c.req.param("action"), input, { origin: "mcp", ...(actor ? { actor } : {}) }, null, null, false, true);
  const effects = await sup.previewEffects(0);
  return r.ok ? c.json({ result: r.result ?? null, effects }) : refuse(r);
});

// Runs a preview's self-deletion now instead of in an hour (preview.ts).
app.post("/previews/:id/expire", async (c) => {
  const id = c.req.param("id");
  if (!isPreviewId(id)) return c.json({ error: "not a preview id" }, 400);
  await previewSupervisor(c.env, id).disposePreview();
  return c.json({ ok: true });
});

// Issue #288: a file gone between a card and its yes (a race the delete
// guard cannot show in a test): its row goes whatever holds it.
app.post("/files/:id/vanish", async (c) => c.json({ ok: await removeFile(c.env, c.req.param("id"), { sql: "1 = 1", binds: [] }) }));
// Issue #297: the cron's sweep of old versions, now; and one guarded removal
// of a version, as the sweep makes it, with no check of the approval queue
// first (so a test sees the D1 guard alone).
app.post("/oauth/sweep", async (c) => {
  // Issue #490: every KV operation of the run is counted (list, get, put, delete).
  const kv = c.env.OAUTH_KV;
  let ops = 0;
  const counted = kv && (new Proxy(kv, { get: (target, prop) => { const v = Reflect.get(target, prop, target); return typeof v === "function" ? (...args: unknown[]) => { ops++; return v.apply(target, args); } : v; } }) as KVNamespace);
  const ended = await sweepOAuthGrants(counted ? { ...c.env, OAUTH_KV: counted } : c.env);
  return c.json({ ended, kvOps: ops });
});
// Issue #490: library grants written straight to KV: `skipped` ones the sweep
// passes over (no id) that sort first, then `dead` ones with no row. Both
// capped, to see the sweep read a second bulk batch and stop at its cap.
app.post("/oauth/seed-grants", async (c) => {
  const body = await c.req.json<{ skipped: number; dead: number }>();
  const skipped = Math.min(Math.max(0, Math.floor(body.skipped)), 500);
  const dead = Math.min(Math.max(0, Math.floor(body.dead)), 500);
  for (let i = 0; i < skipped; i++) await c.env.OAUTH_KV!.put(`grant:seed-a:s-${String(i).padStart(4, "0")}`, JSON.stringify({ metadata: {} }));
  for (let i = 0; i < dead; i++) await c.env.OAUTH_KV!.put(`grant:seed-b:d-${String(i).padStart(4, "0")}`, JSON.stringify({ id: `d-${String(i).padStart(4, "0")}`, userId: "seed-b", metadata: { grantId: "no-such-row" } }));
  return c.json({ skipped, dead });
});
app.post("/files/sweep", async (c) => c.json({ removed: await sweepVersions(c.env) }));
// Issue #350: a file uploaded by owner-1 ({ name, data: base64 }), for tests
// with no signed-in session.
app.post("/files", async (c) => c.json({ file: await uploadBase64(c.env, await c.req.json(), "owner-1") }));
// Issue #350: a new version of a file, as an editor's save makes it, without
// an editor (the bytes as base64).
app.post("/files/:id/versions", async (c) => {
  const { data } = await c.req.json<{ data: string }>();
  const bytes = fromBase64(data);
  const body = new ReadableStream<Uint8Array>({ start: (ctl) => (ctl.enqueue(bytes), ctl.close()) });
  return c.json({ file: await saveVersion(c.env, c.req.param("id"), body, bytes.length, { plugin: "test", addedBy: "owner-1" }) });
});
app.post("/files/:id/versions/:v/remove", async (c) => c.json({ ok: await removeVersion(c.env, c.req.param("id"), Number(c.req.param("v")), versionGuard(c.req.param("id"), Number(c.req.param("v")))) }));

// Issue #76: what the pages store holds live at a path, as the public router
// (#77) will read it.
app.get("/pages/live", async (c) => c.json({ page: await livePage(c.env, c.req.query("path") ?? "") }));

// Issue #77: the public router's declared route table and what Hono
// registered, for the route-table test. Served here, on the test-gated
// app host only, never on the public host.
app.get("/public-routes", (c) => c.json({ routes: PUBLIC_ROUTES, registered: publicApp.routes.map((r) => ({ method: r.method, path: r.path })) }));

// Issue #374: one request through the standalone Worker's own dispatcher
// (worker/index.ts, the host map), in-process, on the public host
// (PUBLIC_ORIGIN) or on the `origin` given, with the raw path given here.
// The test server listens on one host (the app host), so this is how a test
// reaches the public host. Answers what came back, read inside workerd.
app.post("/public-loopback", async (c) => {
  const { path, method = "GET", headers = {}, body: sent, origin } = await c.req.json<{ path: string; method?: string; headers?: Record<string, string>; body?: string; origin?: string }>();
  const { standalone } = await import("../index.ts");
  // A redirect comes back, not followed. A kernel started without a public
  // origin gets https://example.com for this request, so its public routes
  // are reachable in tests as before.
  const env = publicOrigin(c.env) ? c.env : { ...c.env, PUBLIC_ORIGIN: "https://example.com" };
  const req = new Request(`${origin ?? publicOrigin(env) ?? "https://example.com"}${path}`, { method, headers, body: sent, redirect: "manual" });
  const res = await standalone.fetch(req, env as never, c.executionCtx as unknown as ExecutionContext);
  const bytes = new Uint8Array(await res.arrayBuffer());
  let body = "";
  for (let i = 0; i < bytes.length; i += 0x8000) body += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return c.json({ status: res.status, headers: [...res.headers], setCookies: res.headers.getSetCookie(), body: btoa(body), seenPath: new URL(req.url).pathname });
});

// Issue #78: the form counters and consent records, read and set directly,
// so the counter edge cases are pinned on real D1.
app.get("/forms/counters", async (c) => {
  const db = await database(c.env);
  const prefix = c.req.query("prefix") ?? "";
  return c.json({ rows: (await db.prepare("SELECT * FROM form_counters WHERE substr(key, 1, length(?)) = ? ORDER BY key").bind(prefix, prefix).all()).results });
});
app.post("/forms/count", async (c) => {
  const { keys } = await c.req.json<{ keys: CounterKey[] }>();
  const counted = await countPost(c.env, keys);
  return c.json({ counted, rows: await counterRows(await database(c.env), keys) });
});
app.post("/forms/counters/set", async (c) => {
  const { key, windowStart, n } = await c.req.json<{ key: string; windowStart: number; n: number }>();
  const db = await database(c.env);
  await db.prepare("UPDATE form_counters SET n = ? WHERE key = ? AND window_start = ?").bind(n, key, windowStart).run();
  return c.json({ ok: true });
});
app.post("/forms/purge", async (c) => c.json({ deleted: await purgeFormCounters(c.env, (await c.req.json<{ now: number }>()).now) }));
// Issue #157: express consent or a withdrawal, as a workspace user records
// it, for tests that send a marketing message without a session.
app.post("/consent", async (c) => {
  const { contactId, channel, basis } = await c.req.json<{ contactId: string; channel: string; basis: string }>();
  return c.json(await recordByUser(c.env, contactId, { channel, basis }, { id: "test-user", role: "owner" }));
});
// Issue #297: an express email agreement on a contact as stored, now, for
// whatever address it has (the app needs one; a merge test needs a contact
// that agreed and has none). Issue #323: it counts only while the contact
// keeps that address.
app.post("/consent/seed", async (c) => {
  const { contactId } = await c.req.json<{ contactId: string }>();
  const now = new Date().toISOString();
  const db = await database(c.env);
  await db
    .prepare("INSERT INTO contact_consents (id, contact_id, purpose, channel, basis, reason, source, recorded_by, given_at, created_at, address) VALUES (?, ?, 'marketing', 'email', 'express', 'seeded by a test', 'core', NULL, ?, ?, (SELECT email FROM contacts WHERE id = ?))")
    .bind(crypto.randomUUID(), contactId, now, now, contactId)
    .run();
  return c.json({ ok: true });
});
app.get("/forms/consents", async (c) => {
  const db = await database(c.env);
  return c.json({ consents: (await db.prepare("SELECT * FROM consents WHERE contact_id = ? ORDER BY given_at").bind(c.req.query("contactId") ?? "").all()).results });
});

// Issues #361 and #374: the call the Hooks entrypoint makes for a site
// Worker, in-process with this Worker's env, test limits included. `visitor` makes the visitor's request passed as options.request.
app.post("/inbound/site-worker", async (c) => {
  const { plugin, path, body, options: sent, visitor } = await c.req.json<{ plugin: string; path: string; body?: JsonValue; options?: Omit<CallInboundOptions, "request">; visitor?: string }>();
  // `visitor`: the address of the visitor whose request the site answers.
  const options: CallInboundOptions = { ...sent, ...(visitor !== undefined ? { request: new Request("https://example.com/contact", { method: "POST", headers: { "cf-connecting-ip": visitor } }) } : {}) };
  return c.json(await callInboundFromSiteWorker(c.env, plugin, path, body, options));
});

// Issue #368: a token for a call without a key. `at`: made then (a test
// back-dates it rather than wait 3 seconds).
app.post("/inbound/token", async (c) => {
  const { plugin, path, at } = await c.req.json<{ plugin: string; path: string; at?: number }>();
  try {
    // The address as the kernel reads one over HTTP: "page" and "/page" are the same.
    const target = inboundTarget(new URL(`${INBOUND_PATH}${plugin}${path === "" || path.startsWith("/") ? "" : "/"}${path}`, "https://test.invalid").pathname);
    if (typeof plugin !== "string" || !target || target.plugin !== plugin) throw new Error(`"${String(plugin)}" and "${String(path)}" are not a plugin's inbound address`);
    return c.json({ token: await signCallToken(c.env, target.plugin, target.path, at ?? Date.now()) });
  } catch (err) {
    return c.json({ error: errorMessage(err) }, 400);
  }
});

app.get("/fake-core/log",async (c) => c.json({ entries: await fakeCore(c.env).log(c.req.query("plugin")) }));

// Activity (issue #261): plugin records written as a test needs them (old,
// or many), a workflow run's kernel row, and the cron's tidy at a given time.
app.post("/activity/seed", async (c) => {
  const b = await c.req.json<{ plugin: string; count?: number; state?: string; title?: string; message?: string; startedAt?: string; updatedAt?: string; finishedAt?: string | null; startedBy?: string | null }>();
  const db = await database(c.env);
  const at = new Date().toISOString();
  const ids: string[] = [];
  const stmts = [];
  for (let i = 0; i < (b.count ?? 1); i++) {
    const id = crypto.randomUUID();
    ids.push(id);
    stmts.push(
      db
        .prepare("INSERT INTO activity (id, plugin, title, item, state, done, total, message, started_by, started_at, updated_at, finished_at) VALUES (?, ?, ?, NULL, ?, NULL, NULL, ?, ?, ?, ?, ?)")
        .bind(id, b.plugin, b.title ?? "Seeded", b.state ?? "done", b.message ?? null, b.startedBy ?? null, b.startedAt ?? at, b.updatedAt ?? b.startedAt ?? at, b.finishedAt === undefined ? (b.state === "running" ? null : at) : b.finishedAt),
    );
  }
  for (let i = 0; i < stmts.length; i += 100) await db.batch(stmts.slice(i, i + 100));
  return c.json({ ids });
});
app.get("/activity/:id", async (c) => c.json({ row: await (await database(c.env)).prepare("SELECT * FROM activity WHERE id = ?").bind(c.req.param("id")).first() }));
app.post("/activity/tidy", async (c) => c.json({ failed: await tidyActivity(c.env, (await c.req.json<{ now: number }>()).now) }));
app.post("/workflow-row/seed", async (c) => {
  const b = await c.req.json<{ instanceId: string; plugin: string; workflow: string; phase: string; outcome?: unknown }>();
  const at = new Date().toISOString();
  await (await database(c.env)).prepare("INSERT INTO workflow_runs (instance_id, plugin, workflow, phase, outcome, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(b.instanceId, b.plugin, b.workflow, b.phase, b.outcome === undefined ? null : JSON.stringify(b.outcome), at, at).run();
  return c.json({ ok: true });
});

// Issue #351: backups. `drive` runs the schedule check at `now` (when given)
// and then steps the running run until it ends (at most `steps`), as the
// minute cron would over many invocations.
app.post("/backups/drive", async (c) => {
  const b = await c.req.json<{ now?: number; steps?: number; cron?: boolean; interruptEachPart?: boolean }>().catch(() => ({}) as { now?: number; steps?: number; cron?: boolean; interruptEachPart?: boolean });
  interruptForTest(b.interruptEachPart === true);
  if (b.cron) await backupCron(c.env, b.now ?? Date.now());
  const db = await database(c.env);
  let steps = 0;
  for (; steps < (b.steps ?? 500); steps++) {
    const r = await db.prepare("SELECT id FROM backup_runs WHERE state = 'running' LIMIT 1").first<{ id: string }>();
    if (!r) break;
    // Claims the run as the cron does: a step still holding it (the one a
    // start runs at once) is waited for, never taken over.
    let lease: string | null = null;
    for (let i = 0; i < 1200 && !lease; i++) {
      lease = await claimRun(c.env, r.id);
      if (!lease) {
        if (!(await db.prepare("SELECT 1 AS x FROM backup_runs WHERE id = ? AND state = 'running'").bind(r.id).first())) break;
        await new Promise((ok) => setTimeout(ok, 50));
      }
    }
    if (!lease) continue;
    await stepBackups(c.env, lease);
  }
  return c.json({ steps, runs: (await db.prepare("SELECT id, kind, state, phase, error, report, parts FROM backup_runs ORDER BY started_at DESC LIMIT 5").all()).results });
});
// Issue #427: statements run in D1 as they are, in one batch.
app.post("/sql", async (c) => {
  const { sql } = await c.req.json<{ sql: string[] }>();
  const db = await database(c.env);
  await db.batch(sql.map((q) => db.prepare(q)));
  return c.json({ ok: true });
});
// Issue #427: the restore's read of the workspace takes at most `n` calls
// a step (null: the usual budget).
app.post("/backups/read-back-calls", async (c) => {
  readBackCallsForTest((await c.req.json<{ n: number | null }>()).n);
  return c.json({ ok: true });
});
// Issue #404: each step of a restore's empty and reapply stages does at most
// `n` passes (null: until its deadline).
app.post("/backups/step-passes", async (c) => {
  stepPassesForTest((await c.req.json<{ n: number | null }>()).n);
  return c.json({ ok: true });
});
// Issue #404: the cap on the withdrawals a restore over keeps apart (null:
// the usual one).
app.post("/backups/late-max", async (c) => {
  lateMaxForTest((await c.req.json<{ n: number | null }>()).n);
  return c.json({ ok: true });
});
// Issue #499: the hard ceiling on the rows a restore carries in all (null:
// the usual one).
app.post("/backups/late-hard", async (c) => {
  lateHardForTest((await c.req.json<{ n: number | null }>()).n);
  return c.json({ ok: true });
});
// Issue #499: the copy-stage interruptions that fired since the last drive
// turned them on.
app.get("/backups/copy-interrupts", (c) => c.json({ n: interruptCountForTest("copy:") }));
// Issue #422: the rows of a page the restore's copy stage takes (null: the
// usual number).
app.post("/backups/copy-rows", async (c) => {
  copyRowsForTest((await c.req.json<{ n: number | null }>()).n);
  return c.json({ ok: true });
});
// Issue #427: a write while the next backup reads the workspace.
app.post("/backups/export-hook", async (c) => {
  exportHookForTest((await c.req.json<{ hooks: { table: string; rows?: number; sql: string[] }[] }>()).hooks);
  return c.json({ ok: true });
});
// Issue #400: the next step of whatever run is going fails with this message.
app.post("/backups/fail-next", async (c) => {
  const { message, times, final } = await c.req.json<{ message: string | null; times?: number; final?: boolean }>();
  failNextStepForTest(message, { times, final });
  return c.json({ ok: true });
});
// Issue #400: `n` finished dry runs, newer than every run here (what weeks
// of scheduled backups leave), so the next run's prune reaches older ones.
app.post("/backups/filler", async (c) => {
  const { n } = await c.req.json<{ n: number }>();
  const db = await database(c.env);
  const base = Date.now();
  const at = (k: number) => new Date(base + k).toISOString();
  await db.batch(Array.from({ length: n }, (_, k) => db.prepare("INSERT INTO backup_runs (id, kind, backup_id, trigger, state, phase, cursor, tallies, parts, selfcheck, started_at, updated_at, finished_at, place) VALUES (?, 'dryrun', 'filler', 'manual', 'done', 'done', '{}', '{}', '[]', 0, ?, ?, ?, '{}')").bind(`dryrun-filler-${base}-${k}`, at(k), at(k), at(k))));
  return c.json({ ok: true });
});
// A kept backup made `days` days earlier than it was (retention by age).
app.post("/backups/age", async (c) => {
  const { id, days } = await c.req.json<{ id: string; days: number }>();
  const db = await database(c.env);
  await db.prepare("UPDATE backups SET created_at = ? WHERE id = ?").bind(new Date(Date.now() - days * 86_400_000).toISOString(), id).run();
  return c.json({ ok: true });
});
// The lease of the running run: a claim, a save in the middle of a step,
// a second claim (refused while the first step holds it), and a release.
app.post("/backups/lease", async (c) => {
  const db = await database(c.env);
  // A backup started here takes no step (no waitUntil), so nothing races.
  const id = (await db.prepare("SELECT id FROM backup_runs WHERE state = 'running' LIMIT 1").first<{ id: string }>())?.id ?? (await startBackup(c.env, { trigger: "manual", userId: null }));
  const r = { id };
  await db.prepare("UPDATE backup_runs SET lease_until = 0 WHERE id = ?").bind(r.id).run();
  const first = await claimRun(c.env, r.id);
  if (!first) return c.json({ error: "no first claim" }, 500);
  await saveForTest(c.env, r.id, first);
  const second = await claimRun(c.env, r.id);
  await releaseRun(c.env, r.id, first);
  const third = await claimRun(c.env, r.id);
  if (third) await releaseRun(c.env, r.id, third);
  return c.json({ runId: r.id, first: !!first, secondDuringStep: !!second, afterRelease: !!third });
});
// What a restore would find in this workspace, and a catalog record to add.
app.get("/backups/emptiness", async (c) => c.json(await emptiness(c.env)));
app.post("/backups/catalog-record", async (c) => {
  const { name } = await c.req.json<{ name: string }>();
  const db = await database(c.env);
  await db.prepare("INSERT OR REPLACE INTO catalog_bundles (name, hash, version, recorded_at) VALUES (?, ?, '1.0.0', ?)").bind(name, `h-${name}`, new Date().toISOString()).run();
  return c.json({ ok: true });
});
// A step that lost the run and then fails: the run goes on. The first
// step's lease is taken over by a second claim; the first step throws.
app.post("/backups/stale-step", async (c) => {
  const db = await database(c.env);
  const id = (await db.prepare("SELECT id FROM backup_runs WHERE state = 'running' LIMIT 1").first<{ id: string }>())?.id ?? (await startBackup(c.env, { trigger: "manual", userId: null }));
  await db.prepare("UPDATE backup_runs SET lease_until = 0 WHERE id = ?").bind(id).run();
  const first = (await claimRun(c.env, id))!;
  await db.prepare("UPDATE backup_runs SET lease_until = 0 WHERE id = ?").bind(id).run();
  const second = (await claimRun(c.env, id))!;
  failNextStepForTest("a stale step failed");
  await stepBackups(c.env, first);
  failNextStepForTest(null);
  const r = await db.prepare("SELECT state, error, lease FROM backup_runs WHERE id = ?").bind(id).first<{ state: string; error: string | null; lease: string | null }>();
  return c.json({ runId: id, state: r?.state, error: r?.error, heldBySecond: r?.lease === second });
});
// The lost-lease path of a part: the step holding the run and a step that
// lost it both write part N, in the order asked (lostLeaseForTest).
app.post("/backups/lost-lease", async (c) => {
  const { loserFirst } = await c.req.json<{ loserFirst?: boolean }>().catch(() => ({ loserFirst: false }));
  const db = await database(c.env);
  const id = (await db.prepare("SELECT id FROM backup_runs WHERE state = 'running' LIMIT 1").first<{ id: string }>())?.id ?? (await startBackup(c.env, { trigger: "manual", userId: null }));
  await db.prepare("UPDATE backup_runs SET lease_until = 0 WHERE id = ?").bind(id).run();
  const loser = (await claimRun(c.env, id))!;
  await db.prepare("UPDATE backup_runs SET lease_until = 0 WHERE id = ?").bind(id).run();
  const winner = (await claimRun(c.env, id))!;
  const result = await lostLeaseForTest(c.env, id, winner, loser, loserFirst === true);
  await releaseRun(c.env, id, winner);
  return c.json({ runId: id, ...result });
});
// Moves a run's start back, to reach its age limit.
app.post("/backups/runs/:id/started", async (c) => {
  const db = await database(c.env);
  const { at } = await c.req.json<{ at: string }>();
  await db.prepare("UPDATE backup_runs SET started_at = ? WHERE id = ?").bind(at, c.req.param("id")).run();
  return c.json({ ok: true });
});
// The backup bucket's objects: names and sizes, one object's bytes, and a
// put or delete to tamper with them or copy them to another deploy.
app.get("/backups/bucket", async (c) => {
  const l = await c.env.BACKUP_BUCKET!.list({ prefix: c.req.query("prefix") ?? "", limit: 1000 });
  return c.json({ objects: l.objects.map((o) => ({ key: o.key, size: o.size })) });
});
app.get("/backups/bucket/object", async (c) => {
  const o = await c.env.BACKUP_BUCKET!.get(c.req.query("key") ?? "");
  return o ? new Response(o.body) : c.json({ error: "none" }, 404);
});
app.post("/backups/bucket/object", async (c) => {
  const key = c.req.query("key") ?? "";
  if (c.req.query("delete") === "1") await c.env.BACKUP_BUCKET!.delete(key);
  else await c.env.BACKUP_BUCKET!.put(key, new Uint8Array(await c.req.arrayBuffer()));
  return c.json({ ok: true });
});
// A table's rows, for comparing two deploys.
app.get("/backups/rows/:table", async (c) => {
  const t = c.req.param("table");
  const db = await database(c.env);
  if (!(await db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").bind(t).first())) return c.json({ error: "no such table" }, 404);
  return c.json({ rows: (await db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all()).results });
});
// Issue #375: a provider link, as a callback would store it, so a restore
// test can see which links a restore keeps.
app.post("/backups/user-login", async (c) => {
  const b = (await c.req.json()) as { providerId: string; subject: string; userId: string };
  await (await database(c.env)).prepare("INSERT INTO user_logins (provider_id, subject, user_id, email, linked_at) VALUES (?, ?, ?, NULL, ?)").bind(b.providerId, b.subject, b.userId, new Date().toISOString()).run();
  return c.json({ ok: true });
});
app.post("/backups/rows/:table/clear", async (c) => {
  const t = c.req.param("table");
  if (!BACKED_UP_TABLES.includes(t)) return c.json({ error: "not a backed-up table" }, 404);
  await (await database(c.env)).prepare(`DELETE FROM "${t}"`).run();
  return c.json({ ok: true });
});
app.get("/backups/approvals",async (c) => c.json({ page: await approvalQueue(c.env).backupPage(0, 500) }));
// Issue #394: the queue as a version before #394 left it (no schema version,
// #164's two columns filled in), with no restart, so it stays so until the
// queue starts again; its columns and version, after a restart when asked;
// and the Durable Object versions the next backups record (null: the real ones).
app.post("/approvals/old-shape", async (c) => {
  await approvalQueue(c.env).oldShapeForTest();
  return c.json(await approvalQueue(c.env).schemaForTest());
});
app.get("/backups/approvals/schema", async (c) => {
  if (c.req.query("restart")) {
    try {
      await approvalQueue(c.env).restartForTest();
    } catch {
      // ctx.abort() ends the call with an error; the next call starts fresh.
    }
  }
  return c.json(await approvalQueue(c.env).schemaForTest());
});
app.post("/backups/durable-versions", async (c) => {
  durableVersionsSetForTest((await c.req.json<{ versions: { approvals: number; supervisor: number } | null }>()).versions);
  return c.json({ ok: true });
});
// Issue #403: the D1 migrations the next backups say they were made at
// beyond this version's (a backup from a newer version), and a test-only
// migration that rewrites data on a backed-up table, added to this kernel's
// list and run on its database as a live upgrade runs it (its backups made
// before are then one migration behind).
app.post("/backups/schema-extra", async (c) => {
  schemaExtraSetForTest((await c.req.json<{ names: string[] }>()).names);
  return c.json({ ok: true });
});
const TEST_MIGRATION = {
  name: "9000_test_contact_note",
  statements: ["ALTER TABLE contacts ADD COLUMN test_note TEXT", "UPDATE contacts SET test_note = 'migrated ' || id"],
};
app.post("/kernel/test-migration", async (c) => {
  if (!KERNEL_MIGRATIONS.some((m) => m.name === TEST_MIGRATION.name)) KERNEL_MIGRATIONS.push(TEST_MIGRATION);
  await migrate(c.env.DB);
  return c.json({ migrations: KERNEL_MIGRATIONS.map((m) => m.name) });
});
// Issue #403: every kernel migration run in the restore's scratch database,
// its schema next to D1's, then wiped; and the tables it holds now.
// Issue #422: the scratch database is taken only by a running run's step
// holding its lease, so these checks make runs of their own in D1 (taking
// no step: nothing else runs while they do) and remove them after.
const stagingStub = (env: KernelEnv) => env.RESTORE_STAGING.get(env.RESTORE_STAGING.idFromName("restore"));
async function testRun(env: KernelEnv, id: string, o: { state?: string; lease?: string | null; startedAt?: string } = {}): Promise<void> {
  const at = o.startedAt ?? new Date().toISOString();
  await (await database(env))
    .prepare("INSERT INTO backup_runs (id, kind, backup_id, trigger, state, phase, cursor, tallies, parts, selfcheck, started_at, updated_at, place, lease, lease_until) VALUES (?, 'dryrun', 'staging-check', 'manual', ?, 'load', '{}', '{}', '[]', 0, ?, ?, '{}', ?, 0)")
    .bind(id, o.state ?? "running", at, at, o.lease === undefined ? `lease-${id}` : o.lease)
    .run();
}
async function dropTestRuns(env: KernelEnv, ids: string[]): Promise<void> {
  const db = await database(env);
  await db.batch(ids.map((id) => db.prepare("DELETE FROM backup_runs WHERE id = ?").bind(id)));
}
const firstMigration = () => KERNEL_MIGRATIONS.slice(0, 1).map((m) => ({ name: m.name, statements: [...m.statements] }));
app.get("/backups/staging/schema", async (c) => {
  const stub = stagingStub(c.env);
  await testRun(c.env, "schema-check");
  try {
    await stub.migrate("schema-check", KERNEL_MIGRATIONS.map((m) => ({ name: m.name, statements: [...m.statements] })), { lease: "lease-schema-check" });
    const staged = await stub.schemaForTest();
    await stub.wipe("schema-check");
    const d1 = (await (await database(c.env)).prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT IN ('_kernel_migrations', 'd1_migrations') ORDER BY type, name").all<{ type: string; name: string; tbl_name: string; sql: string | null }>()).results;
    return c.json({ staged, d1 });
  } finally {
    await dropTestRuns(c.env, ["schema-check"]);
  }
});
// A wipe names its run: a late one from another run leaves the rows.
app.post("/backups/staging/wipe-check", async (c) => {
  const stub = stagingStub(c.env);
  await testRun(c.env, "run-now");
  try {
    await stub.migrate("run-now", firstMigration(), { lease: "lease-run-now" });
    const late = await stub.wipe("run-ended");
    const kept = (await stub.tablesForTest()).length;
    const own = await stub.wipe("run-now");
    return c.json({ late, kept, own, left: (await stub.tablesForTest()).length });
  } finally {
    await dropTestRuns(c.env, ["run-now"]);
  }
});
// Issue #422: who may take the scratch database over, and the alarm that
// wipes it should the cron stop. Each answer is what happened, in order.
app.post("/backups/staging/claim-check", async (c) => {
  const stub = stagingStub(c.env);
  const ids = ["claim-live", "claim-ended", "claim-other", "claim-old"];
  const refused = async (run: string, lease: string) => {
    try {
      await stub.migrate(run, firstMigration(), { lease });
      return null;
    } catch (err) {
      return String((err as Error)?.message ?? err);
    }
  };
  await testRun(c.env, "claim-live");
  await testRun(c.env, "claim-ended", { state: "failed", lease: "lease-claim-ended" });
  await testRun(c.env, "claim-other", { lease: "lease-held-by-another-step" });
  await testRun(c.env, "claim-old", { startedAt: new Date(Date.now() - 25 * 3_600_000).toISOString() });
  try {
    const db = await database(c.env);
    await stub.migrate("claim-live", firstMigration(), { lease: "lease-claim-live" });
    const held = (await stub.tablesForTest()).length;
    const alarmSet = (await stub.alarmAtForTest()) !== null;
    // A step of a run that ended, and a step that lost its run's lease.
    const ended = await refused("claim-ended", "lease-claim-ended");
    const lost = await refused("claim-other", "lease-claim-other");
    const keptAfterRefusals = (await stub.tablesForTest()).length;
    // The live run's own next call still works.
    await stub.migrate("claim-live", firstMigration(), null);
    // The alarm while the run is running keeps the rows and looks again.
    await stub.alarmForTest();
    const keptWhileRunning = (await stub.tablesForTest()).length;
    const alarmAgain = (await stub.alarmAtForTest()) !== null;
    // The run ended with no wipe (the cron stopped): the alarm wipes.
    await db.prepare("UPDATE backup_runs SET state = 'failed', lease = NULL WHERE id = 'claim-live'").run();
    await stub.alarmForTest();
    const leftAfterEnd = (await stub.tablesForTest()).length;
    const alarmAfterEnd = await stub.alarmAtForTest();
    // A run still marked running past the age limit: wiped too.
    await stub.migrate("claim-old", firstMigration(), { lease: "lease-claim-old" });
    const oldHeld = (await stub.tablesForTest()).length;
    await stub.alarmForTest();
    const leftAfterAge = (await stub.tablesForTest()).length;
    return c.json({ held, alarmSet, ended, lost, keptAfterRefusals, keptWhileRunning, alarmAgain, leftAfterEnd, alarmAfterEnd, oldHeld, leftAfterAge });
  } finally {
    await stub.wipe("claim-old");
    await dropTestRuns(c.env, ids);
  }
});
app.get("/backups/staging/tables", async (c) => c.json({ tables: await c.env.RESTORE_STAGING.get(c.env.RESTORE_STAGING.idFromName("restore")).tablesForTest() }));
// The live schema's tables, and how backups.ts places each.
app.get("/backups/tables", async (c) => {
  const db = await database(c.env);
  const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'").all<{ name: string }>()).results.map((r) => r.name);
  return c.json({ tables, backedUp: BACKED_UP_TABLES, leftOut: Object.keys(LEFT_OUT_TABLES) });
});
// A new version of a file, the body its bytes (as a plugin's saveFile would).
app.post("/files/:id/version", async (c) => c.json({ file: await saveVersion(c.env, c.req.param("id"), c.req.raw.body, statedLength(c.req.raw.headers), { declaredType: c.req.header("x-file-type"), plugin: "test", addedBy: "test" }) }));

export default app;
