// Issue #351: backups (worker/kernel/backups.ts, docs/kernel.md section 33).
// Two kernels with the same VAULT_KEY: `src` holds a workspace and backs it
// up; `dst` starts empty and restores it. A third kernel with another
// VAULT_KEY is refused. The archive is opened here, in Node, with the key the
// Owner was shown, to prove no secret is in it. A destination plugin stores
// the parts on a local server standing in for a storage service.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { after, before, describe, test } from "node:test";
import type { Bundle } from "../contract/v0/validate.ts";
import { gunzip, open, openManifest, readBackupKey, readHeader, readRecords, unwrapKey, type BackupManifest } from "../worker/kernel/backup-format.ts";
import { startKernel, TEST_SECRETS, type Started } from "./harness.ts";
import { api, bundle, type Session } from "./kit.ts";

const STORE_HOST = "store.example.com";
let server: Server;
let origin = "";
// The storage service: objects by key, and every body it was sent.
const stored = new Map<string, Buffer>();
const received: Buffer[] = [];
let storeFails = false;

let src: Started;
let dst: Started;
let other: Started;
let S: ReturnType<typeof api>;
let D: ReturnType<typeof api>;
let O: ReturnType<typeof api>;
let owner: Session;
let dstOwner: Session;
let backupKey = "";

const PART_BYTES = "65536";
const OWNER_PASSWORD = "owner-password-1";
const CONTACT_EMAIL = "kept.person@example.com";
const GONE_EMAIL = "gone.person@example.com";
const SUPPRESSED = "bounced.person@example.com";
const PLUGIN_SECRET = "zebra-secret-value-4417";
const NOTE = "plugin note with a needle 8812";

before(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://x");
      if (storeFails) {
        res.writeHead(500).end("down");
        return;
      }
      if (url.pathname === "/list") {
        const prefix = url.searchParams.get("prefix") ?? "";
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([...stored.keys()].filter((k) => k.startsWith(prefix))));
        return;
      }
      const key = decodeURIComponent(url.pathname.slice(3));
      if (req.method === "PUT") {
        const body = Buffer.concat(chunks);
        received.push(body);
        stored.set(key, body);
        res.writeHead(200).end("ok");
      } else if (req.method === "GET") {
        const o = stored.get(key);
        if (o) res.writeHead(200, { "content-type": "application/octet-stream" }).end(o);
        else res.writeHead(404).end("none");
      } else if (req.method === "DELETE") {
        stored.delete(key);
        res.writeHead(204).end();
      } else res.writeHead(405).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  origin = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  const vars = { TEST_BACKUP_PART_BYTES: PART_BYTES, TEST_HTTP_ORIGINS: JSON.stringify({ [STORE_HOST]: origin }), PUBLIC_ORIGIN: "https://example.com" };
  [src, dst, other] = await Promise.all([
    startKernel({ r2: ["BACKUP_BUCKET"], vars }),
    startKernel({ r2: ["BACKUP_BUCKET"], vars }),
    startKernel({ r2: ["BACKUP_BUCKET"], vars, secrets: { VAULT_KEY: Buffer.from(Array.from({ length: 32 }, (_, i) => 200 - i)).toString("base64") } }),
  ]);
  S = api(src);
  D = api(dst);
  O = api(other);
  owner = await S.setup("owner@example.com", OWNER_PASSWORD);
  dstOwner = await D.setup("restorer@example.com", "restorer-password-1");
});

after(async () => {
  await Promise.all([src?.stop(), dst?.stop(), other?.stop()]);
  server?.close();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function approveOn(k: Started, id: string, userId: string) {
  const r = await k.post(`/test/approvals/${id}/approve`, { userId });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.approval;
}

async function install(k: Started, userId: string, b: Bundle) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const a = await approveOn(k, res.body.ticket.approvalId, userId);
  assert.equal(a.result?.value?.ok, true, JSON.stringify(a));
}

async function sql(k: Started, plugin: string, s: string) {
  const r = await k.post(`/test/plugins/${plugin}/actions/sql`, { input: { s } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.result.ok, true, JSON.stringify(r.body));
  return r.body.result.value as Record<string, unknown>[];
}

// Runs the running run to its end, as the minute cron would.
async function drive(k: Started, o: { cron?: boolean; now?: number } = {}) {
  const r = await k.post("/test/backups/drive", o);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body as { steps: number; runs: { id: string; kind: string; state: string; error: string | null; report: string | null }[] };
}

async function runOf(A: ReturnType<typeof api>, who: Session, id: string) {
  const r = await A.get(`/backups/runs/${id}`, who);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.run;
}

async function startAndDrive(k: Started, A: ReturnType<typeof api>, who: Session, path: string, body: unknown) {
  const r = await A.post(path, body, who);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await drive(k);
  return runOf(A, who, r.body.runId);
}

async function bucket(k: Started, prefix = "") {
  return (await k.get(`/test/backups/bucket?prefix=${encodeURIComponent(prefix)}`)).body.objects as { key: string; size: number }[];
}
async function object(k: Started, key: string): Promise<Buffer> {
  const res = await fetch(new URL(`/test/backups/bucket/object?key=${encodeURIComponent(key)}`, k.url));
  assert.equal(res.status, 200, key);
  return Buffer.from(await res.arrayBuffer());
}
async function putObject(k: Started, key: string, bytes: Uint8Array) {
  const res = await fetch(new URL(`/test/backups/bucket/object?key=${encodeURIComponent(key)}`, k.url), { method: "POST", body: new Uint8Array(bytes) });
  assert.equal(res.status, 200);
}
async function deleteObject(k: Started, key: string) {
  const res = await fetch(new URL(`/test/backups/bucket/object?key=${encodeURIComponent(key)}&delete=1`, k.url), { method: "POST" });
  assert.equal(res.status, 200);
}
// Copies every object under `prefix` from one deploy's bucket to another's.
async function copyBucket(from: Started, to: Started, prefix: string) {
  for (const o of await bucket(from, prefix)) await putObject(to, o.key, await object(from, o.key));
}

async function r2Destination(k: Started, A: ReturnType<typeof api>, who: Session, target = "main") {
  const r = await A.post("/backups/destination", { kind: "r2", target }, who);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await approveOn(k, r.body.approvalId, who.user.id);
}

// Opens a backup in Node with the Owner's key: the manifest, and every
// record of every part.
async function openArchive(k: Started, prefix: string, id: string, key: string) {
  const header = readHeader(await object(k, `${prefix}/${id}/manifest.json`));
  const owner = await readBackupKey(key);
  const raw = await unwrapKey(header.key, owner.privateKey, header.publicKey, id);
  const manifest: BackupManifest = await openManifest(raw, header);
  const plain: Uint8Array[] = [];
  for (const p of manifest.parts) plain.push(await gunzip(await open(raw, id, p.index, await object(k, `${prefix}/${id}/part-${String(p.index).padStart(6, "0")}.bin`))));
  return { header, manifest, plain };
}

const fileBytes = async (k: Started, who: Session, id: string, v: number) => {
  const res = await fetch(new URL(`/api/files/${id}?v=${v}`, k.url), { headers: { cookie: who.cookie } });
  assert.equal(res.status, 200, `file ${id} v${v}`);
  return createHash("sha256").update(Buffer.from(await res.arrayBuffer())).digest("hex");
};

// ---------------------------------------------------------------------------
// The workspace that is backed up
// ---------------------------------------------------------------------------

const NOTES = "notes-keeper";
const STORE_PLUGIN = "store-dest";
let contactId = "";
let fileId = "";
let bigHash = "";
let smallHash = "";
let pendingTicket = "";
let firstBackup = "";

describe("backups", () => {
  test("every D1 table is either backed up or left out with a reason", async () => {
    const r = (await src.get("/test/backups/tables")).body as { tables: string[]; backedUp: string[]; leftOut: string[] };
    assert.deepEqual([...r.backedUp, ...r.leftOut].sort(), [...r.tables].sort());
    assert.equal(new Set([...r.backedUp, ...r.leftOut]).size, r.tables.length, "no table in both lists");
    for (const secret of ["vault", "sessions", "mcp_tokens", "inbound_keys"]) assert.ok(r.leftOut.includes(secret), secret);
  });

  test("a workspace with consent, suppression, a deletion, a plugin database, file versions and approvals", async () => {
    const c = await S.post("/contacts", { name: "Kept Person", email: CONTACT_EMAIL }, owner);
    assert.equal(c.status, 201, JSON.stringify(c.body));
    contactId = c.body.contact.id;
    assert.equal((await S.post(`/contacts/${contactId}/consent`, { channel: "email", basis: "express" }, owner)).status, 200);
    const gone = await S.post("/contacts", { name: "Gone Person", email: GONE_EMAIL }, owner);
    assert.equal((await S.post(`/contacts/${gone.body.contact.id}/delete`, {}, owner)).status, 200);
    assert.equal((await src.post("/test/suppressions/add", { channel: "email", address: SUPPRESSED, reason: "hard_bounce" })).status, 200);

    await install(
      src,
      owner.user.id,
      bundle({
        name: NOTES,
        scopes: ["http.read", "approvals.request"],
        actions: ["sql"],
        http: { allowedHosts: ["api.example.com"], credentials: [{ name: "partner-key", description: "Key.", hosts: ["api.example.com"] }] },
        migrations: ["CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL, price REAL, raw BLOB);", "CREATE INDEX notes_body ON notes (body);"],
        worker: SQL_WORKER,
      }),
    );
    await sql(src, NOTES, `INSERT INTO notes (body, price, raw) VALUES ('${NOTE}', 12.5, x'00ff10'), ('second', NULL, NULL)`);
    assert.equal((await src.post(`/test/plugins/${NOTES}/credentials`, { name: "partner-key", secret: PLUGIN_SECRET })).status, 200);

    // A file of two versions, the first larger than one slice (5 MiB).
    const big = Buffer.from(randomBytes(5 * 1024 * 1024).toString("base64").slice(0, 6 * 1024 * 1024 + 123));
    const up = await S.upload(owner, big, "big.txt", "text/plain");
    assert.equal(up.status, 201, JSON.stringify(up.body));
    fileId = up.body.file.id;
    const v2 = await fetch(new URL(`/test/files/${fileId}/version`, src.url), { method: "POST", headers: { "x-file-type": "text/plain", "content-length": "11" }, body: "small text\n" });
    assert.equal(v2.status, 200, await v2.text());
    bigHash = await fileBytes(src, owner, fileId, 1);
    smallHash = await fileBytes(src, owner, fileId, 2);
    assert.equal(bigHash, createHash("sha256").update(big).digest("hex"));

    // A ticket still waiting: a restore withdraws it rather than resume it.
    pendingTicket = (await src.post("/test/approvals/leftover", { plugin: NOTES })).body.ticket.approvalId;
  });

  test("Settings, Backups is Owner only, and the key is shown once", async () => {
    const marketer = await S.addUser(owner, "marketer", "marketer@example.com");
    assert.equal((await S.get("/backups", marketer)).status, 403);
    assert.equal((await S.post("/backups/key", {}, marketer)).status, 403);
    const k = await S.post("/backups/key", {}, owner);
    assert.equal(k.status, 200, JSON.stringify(k.body));
    backupKey = k.body.key;
    assert.match(backupKey, /^osbk1_[A-Za-z0-9_-]{43}$/);
    assert.equal((await S.post("/backups/key", {}, owner)).status, 409, "a second key only when asked to replace");
    const view = await S.get("/backups", owner);
    assert.equal(view.body.key.set, true);
    assert.ok(!JSON.stringify(view.body).includes(backupKey.slice(6)), "the key is never shown again");
    // No destination yet: nothing runs.
    const none = await S.post("/backups/run", {}, owner);
    assert.equal(none.status, 409);
    assert.equal(none.body.error.code, "backup.no_destination");
  });

  test("the R2 destination needs an Owner's sign-off once; Back up now makes an encrypted archive with a correct manifest and self-check", async () => {
    const asked = await S.post("/backups/destination", { kind: "r2", target: "main" }, owner);
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    assert.equal((await S.post("/backups/run", {}, owner)).status, 409, "not before the sign-off");
    const ticket = (await src.get(`/test/approvals/${asked.body.approvalId}`)).body;
    assert.equal(ticket.scope ?? ticket.approval?.scope, "kernel.backup");
    await approveOn(src, asked.body.approvalId, owner.user.id);

    const run = await startAndDrive(src, S, owner, "/backups/run", {});
    assert.equal(run.state, "done", JSON.stringify(run));
    assert.equal(run.selfCheck, true, "the first backup is self-checked");
    firstBackup = run.backupId;
    const view = (await S.get("/backups", owner)).body;
    assert.equal(view.lastGood.id, firstBackup);
    assert.equal(view.selfCheck.ok, true, JSON.stringify(view.selfCheck));
    assert.equal(view.selfCheck.backupId, firstBackup);

    const objects = await bucket(src, `main/${firstBackup}/`);
    assert.ok(objects.length > 3, "many parts at a small part size");
    const { header, manifest, plain } = await openArchive(src, "main", firstBackup, backupKey);
    assert.equal(header.backupId, firstBackup);
    assert.equal(manifest.parts.length, objects.length - 1);
    assert.equal(manifest.format, 1);
    assert.ok(manifest.schema.includes("0055_backups"));
    assert.equal(manifest.sections["d1:contacts"].rows, (await src.get("/test/backups/rows/contacts")).body.rows.length);
    assert.ok(manifest.plugins.includes(NOTES));
    assert.equal(manifest.sections[`plugin:${NOTES}:notes`].rows, 2);
    assert.equal(manifest.sections[`file:${fileId}:1`].bytes, 6 * 1024 * 1024 + 123);
    assert.equal(manifest.sections[`file:${fileId}:2`].bytes, 11);

    // Encrypted at rest: no object holds a readable needle.
    for (const o of objects) {
      const bytes = (await object(src, `main/${firstBackup}/${o.key.split("/").pop()}`)).toString("latin1");
      for (const needle of [CONTACT_EMAIL, NOTE, "owner@example.com", "big.txt"]) assert.ok(!bytes.includes(needle), `${o.key} holds ${needle}`);
    }

    // No secrets: the vault, sessions, tokens and Worker secrets are not in it.
    const text = Buffer.concat(plain.map((p) => Buffer.from(p))).toString("latin1");
    assert.ok(text.includes(NOTE) && text.includes(CONTACT_EMAIL), "the archive opens to the data");
    for (const secret of [PLUGIN_SECRET, TEST_SECRETS.VAULT_KEY, TEST_SECRETS.SETUP_TOKEN, owner.cookie.split("=")[1], backupKey]) assert.ok(!text.includes(secret), `a secret is in the archive: ${secret.slice(0, 6)}`);
    const sections = new Set(plain.flatMap((p) => [...readRecords(p)].map((r) => r.header.s)));
    for (const s of ["d1:vault", "d1:sessions", "d1:mcp_tokens", "d1:inbound_keys", "d1:login_attempts", "d1:workflow_runs"]) assert.ok(!sections.has(s), s);
  });

  test("a dry run reads every part back; a restore over a non-empty workspace is refused", async () => {
    const dry = await startAndDrive(src, S, owner, "/backups/dry-run", { backupId: firstBackup, key: backupKey });
    assert.equal(dry.state, "done", JSON.stringify(dry));
    assert.equal(dry.report.ok, true, JSON.stringify(dry.report));
    assert.equal(dry.report.canRestore, false);
    assert.equal(dry.report.checks.find((c: { name: string }) => c.name === "empty").ok, false);
    const r = await S.post("/backups/restore", { backupId: firstBackup, key: backupKey }, owner);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, "backup.not_empty", JSON.stringify(r.body));
  });

  test("a full restore into an empty workspace round-trips consent, suppression, plugin databases, media versions and approvals", async () => {
    await r2Destination(dst, D, dstOwner);
    await copyBucket(src, dst, `main/${firstBackup}/`);
    const listed = await D.get("/backups/available", dstOwner);
    assert.deepEqual(listed.body.backups, [{ id: firstBackup }]);

    // The key is checked, and a dry run comes first.
    const wrong = await D.post("/backups/dry-run", { backupId: firstBackup, key: `osbk1_${Buffer.alloc(32, 7).toString("base64url")}` }, dstOwner);
    assert.equal(wrong.status, 400, JSON.stringify(wrong.body));
    assert.equal((await D.post("/backups/restore", { backupId: firstBackup, key: backupKey }, dstOwner)).body.error.code, "backup.dry_run_first");
    // A setting saved on the new deploy makes it not empty (the restore
    // would collide with the backup's row): refused, before anything changes.
    assert.equal((await D.post("/settings/business", { name: "Other Studio", address: "2 Main St, Example City" }, dstOwner)).status, 200);
    const busy = await startAndDrive(dst, D, dstOwner, "/backups/dry-run", { backupId: firstBackup, key: backupKey });
    assert.equal(busy.report.canRestore, false);
    assert.match(busy.report.checks.find((c: { name: string }) => c.name === "empty").detail, /business identity/);
    assert.equal((await D.post("/backups/restore", { backupId: firstBackup, key: backupKey }, dstOwner)).body.error.code, "backup.not_empty");
    assert.equal((await dst.post("/test/backups/rows/business_identity/clear", {})).status, 200);
    const dry = await startAndDrive(dst, D, dstOwner, "/backups/dry-run", { backupId: firstBackup, key: backupKey });
    assert.equal(dry.report.ok, true, JSON.stringify(dry.report));
    assert.equal(dry.report.canRestore, true, JSON.stringify(dry.report.checks));
    assert.equal(dry.report.counts.fileVersions, 2);

    const started = await D.post("/backups/restore", { backupId: firstBackup, key: backupKey }, dstOwner);
    assert.equal(started.status, 200, JSON.stringify(started.body));
    await drive(dst);

    // The people of the backup replace the restoring account; the restored
    // Owner signs in with their own password.
    assert.equal((await D.get("/backups", dstOwner)).status, 401, "the restoring session is gone");
    assert.equal((await D.post("/login", { email: "restorer@example.com", password: "restorer-password-1" })).status, 401, "the restoring account was replaced");
    const signedIn = D.sessionFrom(await D.post("/login", { email: "owner@example.com", password: OWNER_PASSWORD }));
    const restore = await runOf(D, signedIn, started.body.runId);
    assert.equal(restore.state, "done", JSON.stringify(restore));
    assert.equal(restore.report.ok, true, JSON.stringify(restore.report.differences));
    assert.ok(restore.report.recreate.some((l: string) => l.includes("partner-key")), JSON.stringify(restore.report.recreate));
    const told = (await D.get("/notifications", signedIn)).body.notifications as { title: string }[];
    assert.ok(told.some((n) => n.title === "The restore finished"), JSON.stringify(told));

    // Consent, suppression and the do-not-contact list, row for row.
    for (const t of ["contacts", "consents", "contact_consents", "suppressions", "do_not_contact", "contact_deletions", "files", "file_versions", "users", "plugins"]) {
      assert.deepEqual((await dst.get(`/test/backups/rows/${t}`)).body.rows, (await src.get(`/test/backups/rows/${t}`)).body.rows, t);
    }
    // The lists keyed by VAULT_KEY still work.
    const check = await D.post("/do-not-contact/check", { address: GONE_EMAIL }, signedIn);
    assert.deepEqual(check.body.entries.map((e: { listed: boolean }) => e.listed), [true], JSON.stringify(check.body));
    const consent = await D.get(`/contacts/${contactId}`, signedIn);
    assert.equal(consent.status, 200);
    assert.match(JSON.stringify(consent.body), /express/);

    // The plugin's own database: rows, a REAL, a BLOB and its index.
    assert.deepEqual(await sql(dst, NOTES, "SELECT id, body, price, hex(raw) AS raw FROM notes ORDER BY id"), await sql(src, NOTES, "SELECT id, body, price, hex(raw) AS raw FROM notes ORDER BY id"));
    assert.deepEqual(await sql(dst, NOTES, "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'notes_body'"), [{ name: "notes_body" }]);
    // The secret was not restored: the plugin's key must be connected again.
    assert.equal((await dst.get("/test/vault/rows")).body.rows?.length ?? 0, 0);

    // Both versions of the file, byte for byte.
    assert.equal(await fileBytes(dst, signedIn, fileId, 1), bigHash);
    assert.equal(await fileBytes(dst, signedIn, fileId, 2), smallHash);

    // Approvals: decided ones as they were; a waiting one is withdrawn.
    const before = (await src.get("/test/backups/approvals")).body.page;
    const now = (await dst.get("/test/backups/approvals")).body.page;
    const id = before.cols.indexOf("id");
    const state = now.cols.indexOf("state");
    const restored = new Map<string, unknown[]>(now.rows.map((r: unknown[]) => [r[id] as string, r]));
    for (const r of before.rows as unknown[][]) assert.ok(restored.has(r[id] as string), `ticket ${r[id]} restored`);
    assert.equal(restored.get(pendingTicket)![state], "withdrawn");
  });

  test("a backup made with another VAULT_KEY is refused, and a changed or missing part is found", async () => {
    const otherOwner = await O.setup("other@example.com", "other-password-1");
    await r2Destination(other, O, otherOwner);
    await copyBucket(src, other, `main/${firstBackup}/`);
    const dry = await startAndDrive(other, O, otherOwner, "/backups/dry-run", { backupId: firstBackup, key: backupKey });
    assert.equal(dry.report.checks.find((c: { name: string }) => c.name === "vaultKey").ok, false);
    assert.equal(dry.report.canRestore, false);
    const r = await O.post("/backups/restore", { backupId: firstBackup, key: backupKey }, otherOwner);
    assert.equal(r.body.error.code, "backup.vault_key", JSON.stringify(r.body));

    // A part changed: the dry run fails and says which.
    const part = `main/${firstBackup}/part-000002.bin`;
    const bytes = await object(other, part);
    const changed = Buffer.from(bytes);
    changed[changed.length - 1] ^= 1;
    await putObject(other, part, changed);
    const bad = await startAndDrive(other, O, otherOwner, "/backups/dry-run", { backupId: firstBackup, key: backupKey });
    assert.equal(bad.state, "failed");
    assert.match(bad.error, /part 2 is not the part the manifest lists/);
    // Two parts swapped: also found.
    const p3 = await object(other, `main/${firstBackup}/part-000003.bin`);
    await putObject(other, part, p3);
    assert.match((await startAndDrive(other, O, otherOwner, "/backups/dry-run", { backupId: firstBackup, key: backupKey })).error, /part 2/);
    // A part missing.
    await deleteObject(other, part);
    assert.match((await startAndDrive(other, O, otherOwner, "/backups/dry-run", { backupId: firstBackup, key: backupKey })).error, /part 2 of \d+ is missing/);
    // A failed run tells the Owners.
    const notes = (await O.get("/notifications", otherOwner)).body.notifications as { title: string }[];
    assert.ok(notes.some((n) => n.title === "A backup dry run did not finish"), JSON.stringify(notes));
  });

  test("retention keeps the newest backups by the rules and deletes the rest at the destination", async () => {
    const set = await S.post("/backups/settings", { keepDaily: 2, keepWeekly: 0, keepMonthly: 0, keepYearly: 0 }, owner);
    assert.equal(set.status, 200, JSON.stringify(set.body));
    const second = (await startAndDrive(src, S, owner, "/backups/run", {})).backupId;
    const third = (await startAndDrive(src, S, owner, "/backups/run", {})).backupId;
    assert.notEqual(second, third);
    // Keep 2 daily is the newest of each of the last 2 days that have one:
    // all three are from today, so only the newest stays. Parts and manifest
    // of the others are deleted at the destination.
    const ids = new Set((await bucket(src, "main/")).map((o) => o.key.split("/")[1]));
    assert.deepEqual([...ids], [third]);
    const view = (await S.get("/backups", owner)).body;
    assert.deepEqual(view.backups.map((b: { id: string }) => b.id), [third]);
    assert.ok(view.changes.some((c: { what: string }) => /keep 2 daily/.test(c.what)), "the change log has it");
  });

  test("the schedule runs from the cron, once for each due time", async () => {
    const set = await S.post("/backups/settings", { enabled: true, frequency: "daily", time: "03:00", timeZone: "UTC" }, owner);
    assert.equal(set.status, 200, JSON.stringify(set.body));
    const tomorrow = Date.now() + 86_400_000;
    const r = await drive(src, { cron: true, now: tomorrow });
    const run = r.runs[0];
    assert.equal(run.kind, "backup");
    assert.equal(run.state, "done", JSON.stringify(run));
    assert.equal((await runOf(S, owner, run.id)).trigger, "scheduled");
    // The same due time does not start a second one.
    const again = await drive(src, { cron: true, now: tomorrow + 60_000 });
    assert.equal(again.runs[0].id, run.id);
  });

  test("a destination plugin gets only encrypted bytes, needs one approval, and a change of its hosts ends it", async () => {
    await install(
      src,
      owner.user.id,
      bundle({
        name: STORE_PLUGIN,
        scopes: ["backup.destination"],
        actions: ["sql"],
        http: { allowedHosts: [STORE_HOST] },
        migrations: ["CREATE TABLE got (name TEXT NOT NULL, size INTEGER NOT NULL, type TEXT NOT NULL, origin TEXT)"],
        worker: STORE_WORKER,
      }),
    );
    const asked = await S.post("/backups/destination", { kind: "plugin", plugin: STORE_PLUGIN, target: "site-a" }, owner);
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    assert.equal((await S.post("/backups/destination", { kind: "r2", target: "x" }, owner)).status, 409, "one waiting at a time");
    await approveOn(src, asked.body.approvalId, owner.user.id);
    received.length = 0;
    const first = await startAndDrive(src, S, owner, "/backups/run", {});
    assert.equal(first.state, "done", JSON.stringify(first));
    // Self-checked: read back through the plugin's get, as bytes.
    const second = await startAndDrive(src, S, owner, "/backups/run", { selfCheck: true });
    assert.equal(second.state, "done", "no second approval");
    const checked = (await S.get("/backups", owner)).body.selfCheck;
    assert.equal(checked.backupId, second.backupId);
    assert.equal(checked.ok, true, checked.message);
    assert.ok([...stored.keys()].some((k) => k === `site-a/${second.backupId}/manifest.json`));
    // What the plugin was handed: bytes, from the kernel, and nothing readable.
    const got = await sql(src, STORE_PLUGIN, "SELECT DISTINCT type, origin FROM got");
    assert.deepEqual(got, [{ type: "[object Uint8Array]", origin: "backup" }]);
    assert.ok(received.length > 3);
    for (const body of received) for (const needle of [CONTACT_EMAIL, NOTE, PLUGIN_SECRET, "owner@example.com"]) assert.ok(!body.toString("latin1").includes(needle), needle);
    // The plugin cannot call HTTP.transfer outside a backup call.
    const outside = await src.post(`/test/plugins/${STORE_PLUGIN}/actions/sql`, { input: { o: { transfer: true } } });
    assert.match(JSON.stringify(outside.body), /backup/i);

    // A storage failure: the run fails and the Owners are told.
    storeFails = true;
    const failed = await startAndDrive(src, S, owner, "/backups/run", {});
    storeFails = false;
    assert.equal(failed.state, "failed");
    const notes = (await S.get("/notifications", owner)).body.notifications as { title: string; link: string }[];
    assert.ok(notes.some((n) => n.title === "A backup did not finish" && n.link === "#/settings/backups"), JSON.stringify(notes));

    // An upgrade that adds a host ends the approval: the next scheduled run
    // does not start, is shown as missed, and the Owners are told.
    const up = await src.post(`/test/plugins/${STORE_PLUGIN}/upgrade`, {
      bundle: bundle({ name: STORE_PLUGIN, version: "1.1.0", scopes: ["backup.destination"], actions: ["sql"], http: { allowedHosts: [STORE_HOST, "cdn.example.com"] }, migrations: ["CREATE TABLE got (name TEXT NOT NULL, size INTEGER NOT NULL, type TEXT NOT NULL, origin TEXT)"], worker: STORE_WORKER }),
    });
    assert.equal(up.status, 202, JSON.stringify(up.body));
    await approveOn(src, up.body.ticket.approvalId, owner.user.id);
    await drive(src, { cron: true, now: Date.now() + 2 * 86_400_000 + 3_600_000 });
    const view = (await S.get("/backups", owner)).body;
    assert.equal(view.destination.state, "pending");
    assert.ok(view.missedAt, "the missed run is shown");
    const after = (await S.get("/notifications", owner)).body.notifications as { title: string }[];
    assert.ok(after.some((n) => n.title === "A scheduled backup did not start"), JSON.stringify(after));
  });
});

// A plugin with one action: run SQL on its own database.
const SQL_WORKER = `
export default {
  actions: {
    sql(input: any, ctx: any) {
      try { return { ok: true, value: ctx.sql.exec(input.s).toArray() }; }
      catch (err: any) { return { ok: false, error: String(err?.message ?? err) }; }
    },
  },
};
`;

// A destination plugin that keeps the parts on the storage service, through
// the kernel's gateway, and notes what it was handed.
const STORE_WORKER = `
const BASE = "https://${STORE_HOST}/o/";
const url = (i: any) => BASE + encodeURIComponent(i.target + "/" + i.name);
export default {
  actions: {
    async sql(input: any, ctx: any) {
      try {
        if (input.o) return { ok: true, value: await ctx.env.HTTP.transfer({ url: BASE + "x", method: "GET" }) };
        return { ok: true, value: ctx.sql.exec(input.s).toArray() };
      } catch (err: any) { return { ok: false, error: String(err?.message ?? err) }; }
    },
  },
  backup: {
    async put(i: any, ctx: any) {
      ctx.sql.exec("INSERT INTO got (name, size, type, origin) VALUES (?, ?, ?, ?)", i.name, i.data.length, Object.prototype.toString.call(i.data), ctx.origin);
      const r = await ctx.env.HTTP.transfer({ url: url(i), method: "PUT", body: i.data });
      if (r.status !== 200) throw new Error("the store answered " + r.status);
    },
    async get(i: any, ctx: any) {
      const r = await ctx.env.HTTP.transfer({ url: url(i), method: "GET", response: "bytes" });
      if (r.status === 404) return null;
      if (r.status !== 200) throw new Error("the store answered " + r.status);
      return r.bytes;
    },
    async list(i: any, ctx: any) {
      const r = await ctx.env.HTTP.transfer({ url: "https://${STORE_HOST}/list?prefix=" + encodeURIComponent(i.target + "/" + i.prefix), method: "GET" });
      if (r.status !== 200) throw new Error("the store answered " + r.status);
      return JSON.parse(r.body.text).map((k: string) => k.slice(i.target.length + 1));
    },
    async delete(i: any, ctx: any) {
      await ctx.env.HTTP.transfer({ url: url(i), method: "DELETE" });
    },
  },
};
`;
