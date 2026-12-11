// Test-only HTTP routes for the loader, mounted under /test. They have no
// authentication, so index.ts serves them only when SPIKE_ROUTES is "1" (set
// by scripts/harness.ts, never in wrangler.jsonc). The real kernel API (MCP
// server, shell, approver UI with auth) is later work; these routes call the
// same kernel functions it will call.
import { Hono } from "hono";
import type { Bundle } from "../../contract/v0/validate.ts";
import { approvalQueue, decideApproval, endExpiredDeferred } from "./approvals.ts";
import { EMBED_PREFIX, KERNEL_ENV_NAMES, plugins, type KernelEnv } from "./env.ts";
import { fakeCore } from "./fake-core.ts";
import { requestInstall, requestUpgrade } from "./install.ts";
import { api, API_ROUTES } from "./api.ts";
import { database } from "./schema.ts";
import { b64, hashPassword } from "./identity.ts";
import { putSecret } from "./vault.ts";
import { runStatus } from "./workflows.ts";
import { isPreviewId, previewSupervisor } from "./preview.ts";
import { livePage } from "./pages.ts";
import { LIVE_IMAGE_SQL, publicApp, PUBLIC_ROUTES } from "./public-site.ts";
import { counterRows, countPost, purgeFormCounters, type CounterKey } from "./forms.ts";
import { recordByUser } from "./consent.ts";
import { addSuppression } from "./suppression.ts";
import { contactFieldValues } from "./contact-fields.ts";
import { memberIds, SegmentInputError } from "./segments.ts";
import { sendCampaigns } from "./campaigns.ts";
import { opensignoff } from "../embed.ts";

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
  const r = await plugins(c.env, c.req.param("name")).callAction(c.req.param("action"), input, { origin: "ui", ...(actor ? { actor } : {}) });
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
  const { channel, address, reason } = await c.req.json<{ channel: "email" | "sms"; address: string; reason: "hard_bounce" | "complaint" | "stop" }>();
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

// Contract 0.4 (issue #168): the stored field rows of a plugin (readable or
// not), and the helpers segments and templates will use.
app.get("/contact-fields/rows", async (c) => {
  const db = await database(c.env);
  return c.json({ rows: (await db.prepare("SELECT * FROM contact_field_values WHERE plugin = ? ORDER BY contact_id, field").bind(c.req.query("plugin") ?? "").all()).results });
});
app.get("/contact-fields/values/:id", async (c) => c.json({ values: await contactFieldValues(c.env, c.req.param("id")) }));
// The ids a one-clause segment ("<plugin>.<field>" is value) finds (issue
// #158); a rule the installed fields refuse finds nothing.
app.post("/contact-fields/where", async (c) => {
  const { key, value } = await c.req.json<{ key: string; value: string | number | boolean }>();
  return c.json({ ids: await idsOf(c.env, { all: [{ type: "field", field: key, op: "is", value }] }) });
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
app.get("/contact-tags", async (c) => c.json({ ids: await idsOf(c.env, { all: [{ type: "tag", tag: c.req.query("tag") ?? "" }] }) }));
async function idsOf(env: KernelEnv, rule: unknown): Promise<string[]> {
  try {
    return (await memberIds(env, rule, { limit: 100 })).ids;
  } catch (err) {
    if (err instanceof SegmentInputError) return [];
    throw err;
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

// Issue #164: makes a waiting approved send due now, as if the next UTC day
// had come, so the next cron run sends it.
app.post("/approvals/:id/deferred-due", async (c) => {
  const a = await approvalQueue(c.env).defer(c.req.param("id"), new Date(Date.now() - 1000).toISOString());
  return a ? c.json(a) : c.json({ error: "no such approval" }, 404);
});

// Issue #167: an automation approval's end date moves into the past, and
// the kernel's rows for a plugin's automations, as stored.
app.post("/automations/:id/expire", async (c) => {
  const db = await database(c.env);
  const r = await db.prepare("UPDATE automations SET ends_at = ? WHERE id = ?").bind(new Date(Date.now() - 1000).toISOString(), c.req.param("id")).run();
  return c.json({ changed: r.meta.changes });
});
app.get("/automations/:plugin", async (c) => {
  const db = await database(c.env);
  const rows = (await db.prepare("SELECT id, name, state, daily_cap, ends_at, reason FROM automations WHERE plugin = ? ORDER BY approved_at").bind(c.req.param("plugin")).all()).results;
  const sends = (await db.prepare("SELECT s.automation_id, s.step, s.message, s.status, s.counted FROM automation_sends s JOIN automations a ON a.id = s.automation_id WHERE a.plugin = ? ORDER BY s.at").bind(c.req.param("plugin")).all()).results;
  return c.json({ rows, sends });
});

// Issue #164: moves a ticket's expiry or its send lease into the past, and
// runs what the ticket's Workflow does when its wait ends for a waiting send.
app.post("/approvals/:id/backdate", async (c) => {
  const body = await c.req.json<{ expired?: boolean; leaseMinutesAgo?: number }>();
  const a = await approvalQueue(c.env).backdateForTest(c.req.param("id"), body);
  return a ? c.json(a) : c.json({ error: "no such approval" }, 404);
});
app.post("/approvals/:id/end-expired-deferred", async (c) => {
  const a = await approvalQueue(c.env).get(c.req.param("id"));
  return a ? c.json({ ended: await endExpiredDeferred(c.env, a) }) : c.json({ error: "no such approval" }, 404);
});

// Issue #160: many contacts at once, each with a tag, an email address
// (`<prefix>-<n>@example.com`) and active express consent to marketing email
// recorded by `recordedBy`, in one batch, for the campaign tests.
app.post("/contacts/seed", async (c) => {
  // `channel: "sms"`: each contact gets a fictional number (+1 555 010
  // 0000 and up) and a consent to marketing text messages instead.
  const { prefix, count, tag, recordedBy = null, channel = "email" } = await c.req.json<{ prefix: string; count: number; tag: string; recordedBy?: string | null; channel?: "email" | "sms" }>();
  const db = await database(c.env);
  const now = new Date().toISOString();
  const rows = Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${String(i).padStart(5, "0")}`,
    email: channel === "email" ? `${prefix}-${i}@example.com` : null,
    phone: channel === "sms" ? `+1555010${String(i).padStart(4, "0")}` : null,
    name: `Guest ${i}`,
  }));
  const ids: string[] = [];
  for (let i = 0; i < rows.length; i += 400) {
    const part = JSON.stringify(rows.slice(i, i + 400));
    await db.batch([
      db.prepare("INSERT INTO contacts (id, name, email, phone, tags, created_by, created_at, updated_at) SELECT json_extract(value, '$.id'), json_extract(value, '$.name'), json_extract(value, '$.email'), json_extract(value, '$.phone'), json_array(?), 'test', ?, ? FROM json_each(?)").bind(tag, now, now, part),
      db.prepare("INSERT INTO contact_tags (contact_id, tag) SELECT json_extract(value, '$.id'), ? FROM json_each(?)").bind(tag, part),
      db
        .prepare("INSERT INTO contact_consents (id, contact_id, purpose, channel, basis, state, reason, source, recorded_by, given_at, created_at) SELECT json_extract(value, '$.id') || '-consent', json_extract(value, '$.id'), 'marketing', ?, 'express', 'active', 'recorded by a workspace user', 'core', ?, ?, ? FROM json_each(?)")
        .bind(channel, recordedBy, now, now, part),
    ]);
  }
  for (const r of rows) ids.push(r.id);
  return c.json({ ids });
});

// Issue #160: one cron run of campaign sending, with a smaller batch, and a
// recipient's claim moved into the past as if its run had stopped.
app.post("/campaigns/run", async (c) => {
  const { perRun } = await c.req.json<{ perRun?: number }>().catch(() => ({ perRun: undefined }));
  return c.json(await sendCampaigns(c.env, perRun !== undefined ? { perRun } : {}));
});
app.post("/campaigns/:id/stale", async (c) => {
  const { contactId } = await c.req.json<{ contactId: string }>();
  const db = await database(c.env);
  const r = await db.prepare("UPDATE campaign_recipients SET status = 'sending', lease = ? WHERE campaign_id = ? AND contact_id = ?").bind(new Date(Date.now() - 20 * 60_000).toISOString(), c.req.param("id"), contactId).run();
  return c.json({ changed: r.meta.changes });
});
app.post("/campaigns/:id/due", async (c) => {
  const db = await database(c.env);
  const r = await db.prepare("UPDATE campaigns SET waiting_until = ? WHERE id = ? AND waiting_until IS NOT NULL").bind(new Date(Date.now() - 1000).toISOString(), c.req.param("id")).run();
  return c.json({ changed: r.meta.changes });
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
  const r = await sup.callAction(c.req.param("action"), input, { origin: "mcp", ...(actor ? { actor } : {}) });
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

// Issue #76: what the pages store holds live at a path, as the public router
// (#77) will read it.
app.get("/pages/live", async (c) => c.json({ page: await livePage(c.env, c.req.query("path") ?? "") }));

// Issue #97: the live_page_assets rows (all, or one path's), and SQLite's
// plan for the public router's image lookup, read on real D1.
app.get("/pages/live-assets", async (c) => {
  const db = await database(c.env);
  const path = c.req.query("path");
  const q = path === undefined ? db.prepare("SELECT * FROM live_page_assets ORDER BY path, asset_id") : db.prepare("SELECT * FROM live_page_assets WHERE path = ? ORDER BY asset_id").bind(path);
  return c.json({ rows: (await q.all()).results });
});
app.get("/pages/image-plan", async (c) => {
  const db = await database(c.env);
  return c.json({ plan: (await db.prepare(`EXPLAIN QUERY PLAN ${LIVE_IMAGE_SQL}`).bind(c.req.query("assetId") ?? "").all()).results });
});

// Issue #77: the public router's declared route table and what Hono
// registered, for the route-table test. Served here, on the test-gated
// default entrypoint, never by PublicSite itself.
app.get("/public-routes", (c) => c.json({ routes: PUBLIC_ROUTES, registered: publicApp.routes.map((r) => ({ method: r.method, path: r.path })) }));

// Issue #77: one request to the PublicSite entrypoint in-process, through the
// ctx.exports loopback (no dev registry hop), with the raw path given here.
// Answers what came back, read inside workerd.
app.post("/public-loopback", async (c) => {
  const { path, method = "GET", headers = {}, body: sent } = await c.req.json<{ path: string; method?: string; headers?: Record<string, string>; body?: string }>();
  const site = (c.executionCtx as unknown as { exports: { PublicSite: Fetcher } }).exports.PublicSite;
  const req = new Request(`https://example.com${path}`, { method, headers, body: sent });
  const res = await site.fetch(req);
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
app.get("/forms/consents", async (c) => {
  const db = await database(c.env);
  return c.json({ consents: (await db.prepare("SELECT * FROM consents WHERE contact_id = ? ORDER BY given_at").bind(c.req.query("contactId") ?? "").all()).results });
});

// Issue #130: one request through the embedded-mode dispatcher
// (worker/embed.ts) with the real kernel, a stand-in site and a stand-in
// ASSETS binding, on any URL (host) given here. The site's env is this
// Worker's kernel bindings under their OS_ names (issue #131) plus the hosts;
// none of the plain names, so the kernel only works if the dispatcher maps
// them. Answers what came back and what the stand-ins saw.
app.post("/embed", async (c) => {
  const { url, method = "GET", headers = {}, body, siteStatus = 200 } = await c.req.json<{ url: string; method?: string; headers?: Record<string, string>; body?: string; siteStatus?: number }>();
  type Seen = { path: string; method: string; cookie: string | null; authorization: string | null };
  const seen = (r: Request): Seen => ({ path: new URL(r.url).pathname, method: r.method, cookie: r.headers.get("cookie"), authorization: r.headers.get("authorization") });
  const site: Seen[] = [];
  const assets: Seen[] = [];
  const prefixed: Record<string, unknown> = {};
  for (const name of KERNEL_ENV_NAMES) if (c.env[name] !== undefined) prefixed[EMBED_PREFIX + name] = c.env[name];
  const env = {
    ...prefixed,
    OS_APP_HOST: "app.example.com",
    OS_PUBLIC_ORIGIN: "https://example.com",
    ASSETS: { fetch: async (r: Request) => (assets.push(seen(r)), new Response("shell file", { headers: { "content-type": "text/html" } })) } as unknown as Fetcher,
  };
  const os = opensignoff<typeof env>({ site: (r) => (site.push(seen(r)), new Response("site page", { status: siteStatus })) });
  const res = await os.fetch(new Request(url, { method, headers, body }), env, c.executionCtx as unknown as ExecutionContext);
  return c.json({ status: res.status, headers: [...res.headers], body: method === "HEAD" ? "" : await res.text(), site, assets });
});

app.get("/fake-core/log", async (c) => c.json({ entries: await fakeCore(c.env).log(c.req.query("plugin")) }));

export default app;
