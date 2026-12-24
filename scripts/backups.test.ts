// Issue #351: backups (worker/kernel/backups.ts, docs/kernel.md section 34).
// Two kernels with the same VAULT_KEY: `src` holds a workspace and backs it
// up; `dst` starts empty and restores it. A third kernel with another
// VAULT_KEY restores it too, taking the key over (issue #392). The archive is opened here, in Node, with the key the
// Owner was shown, to prove no secret is in it. A destination plugin stores
// the parts on a local server standing in for a storage service.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { after, before, describe, test } from "node:test";
import type { Bundle } from "../contract/v0/validate.ts";
import { addTally, fromB64url, gunzip, gzip, newDataKey, open, openManifest, PartWriter, readBackupKey, readHeader, readRecords, rowHash, seal, sealManifest, sha256Hex, unwrapKey, type BackupManifest, type Cell, type RecordHeader, type Tally } from "../worker/kernel/backup-format.ts";
import { keyCheck } from "../worker/kernel/key-ring.ts";
import { addressFingerprint } from "../worker/kernel/suppression.ts";
import { signUnsubscribe } from "../worker/kernel/unsubscribe.ts";
import { startKernel, TEST_SECRETS, type Started } from "./harness.ts";
import { api, bundle, type Session } from "./kit.ts";

const STORE_HOST = "store.example.com";
let server: Server;
let origin = "";
// The storage service: objects by key, and every body it was sent.
const stored = new Map<string, Buffer>();
const received: Buffer[] = [];
let storeFails = false;
// Puts that still succeed before the store goes down (-1: no limit).
let failAfterPuts = -1;
// Reads fail (a self-check that cannot read back).
let getFails = false;
// Issue #445: a manifest is stored with its signature changed.
let badSig = false;

let src: Started;
let dst: Started;
let other: Started;
// A fourth deploy, restored into by an Owner whose email the backup lacks.
let spare: Started;
// A fifth deploy, restored from a backup made with files left out.
let bare: Started;
let S: ReturnType<typeof api>;
let D: ReturnType<typeof api>;
let O: ReturnType<typeof api>;
let owner: Session;
let dstOwner: Session;
let backupKey = "";

const PART_BYTES = "65536";
// The VAULT_KEY of `other`, a deploy a backup moves to (issue #392).
const OTHER_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => 200 - i)).toString("base64");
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
      if (req.method === "PUT" && failAfterPuts === 0) {
        storeFails = true;
        res.writeHead(500).end("down");
        return;
      }
      if (req.method === "PUT" && failAfterPuts > 0) failAfterPuts--;
      if (req.method === "GET" && getFails) {
        res.writeHead(500).end("down");
        return;
      }
      if (req.method === "PUT") {
        let body = Buffer.concat(chunks);
        if (badSig && key.endsWith("/manifest.json")) {
          const h = JSON.parse(body.toString()) as { sig: string };
          h.sig = `${h.sig[0] === "A" ? "B" : "A"}${h.sig.slice(1)}`;
          body = Buffer.from(JSON.stringify(h));
        }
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
  [src, dst, other, spare, bare] = await Promise.all([
    startKernel({ r2: ["BACKUP_BUCKET"], vars }),
    startKernel({ r2: ["BACKUP_BUCKET"], vars }),
    startKernel({ r2: ["BACKUP_BUCKET"], vars, secrets: { VAULT_KEY: OTHER_KEY } }),
    startKernel({ r2: ["BACKUP_BUCKET"], vars }),
    startKernel({ r2: ["BACKUP_BUCKET"], vars }),
  ]);
  S = api(src);
  D = api(dst);
  O = api(other);
  owner = await S.setup("owner@example.com", OWNER_PASSWORD);
  dstOwner = await D.setup("owner@example.com", "restorer-password-1");
});

after(async () => {
  await Promise.all([src?.stop(), dst?.stop(), other?.stop(), spare?.stop(), bare?.stop()]);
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
async function drive(k: Started, o: { cron?: boolean; now?: number; steps?: number; interruptEachPart?: boolean } = {}) {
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
  for (const p of manifest.parts) plain.push(await gunzip(await open(raw, id, p.index, await object(k, `${prefix}/${id}/part-${String(p.index).padStart(6, "0")}-${p.tag}.bin`))));
  return { header, manifest, plain };
}

// Issue #425: a backup changed by someone who holds the Owner's key (so its
// manifest is signed again, the parts it changed listed with their new
// SHA-256, and the changed sections counted again): what the load itself
// still refuses or strips. `change` returns a record's new body, or null to
// leave it.
async function changeArchive(k: Started, id: string, key: string, change: (header: RecordHeader, body: Uint8Array) => Uint8Array | null, changeManifest?: (m: BackupManifest) => void) {
  const { header, manifest, plain } = await openArchive(k, "main", id, key);
  const owner = await readBackupKey(key);
  const raw = await unwrapKey(header.key, owner.privateKey, header.publicKey, id);
  const touched = new Set<string>();
  for (const [i, part] of plain.entries()) {
    const w = new PartWriter();
    let changed = false;
    for (const { header: h, body } of readRecords(part)) {
      const next = change(h, body);
      if (next) (changed = true), touched.add(h.s);
      w.add(h, next ?? body);
    }
    if (!changed) continue;
    plain[i] = w.bytes();
    const p = manifest.parts[i];
    const sealed = await seal(raw, id, p.index, await gzip(plain[i]));
    await putObject(k, `main/${id}/part-${String(p.index).padStart(6, "0")}-${p.tag}.bin`, sealed);
    manifest.parts[i] = { ...p, bytes: sealed.length, sha256: await sha256Hex(sealed) };
  }
  assert.ok(touched.size || changeManifest, "the change found its records");
  const tallies: Record<string, Tally> = {};
  for (const part of plain)
    for (const { header: h, body } of readRecords(part)) {
      if (!touched.has(h.s)) continue;
      tallies[h.s] = addTally(tallies[h.s], h.t === "rows" ? (JSON.parse(Buffer.from(body).toString()) as Cell[][]).map(rowHash) : [rowHash([Buffer.from(body).toString()])]);
    }
  Object.assign(manifest.sections, tallies);
  changeManifest?.(manifest);
  await putObject(k, `main/${id}/manifest.json`, await sealManifest(raw, { backupId: id, createdAt: header.createdAt, publicKey: header.publicKey, key: header.key }, manifest, owner.signKey));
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
    // Someone invited who has not accepted yet: an invite in the workspace.
    assert.equal((await S.post("/users", { email: "invited@example.com", name: "Invited", role: "staff" }, owner)).status, 201);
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
    // Issue #394: the queue as a version before #394 left it: no schema
    // version, and #164's two columns (unused since #239), filled in. It
    // stays so until it starts again, so the backup is made from it.
    const old = (await src.post("/test/approvals/old-shape", {})).body;
    assert.equal(old.version, 0);
    assert.ok(old.cols.includes("deferred_until") && old.cols.includes("deferred_lease"), JSON.stringify(old));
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
    assert.ok(manifest.schema.includes("0056_backups"));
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
    // No password and no invite: the Owner's hash and salt, the Marketer's
    // invite, are not in it.
    const people = (await src.get("/test/backups/rows/users")).body.rows as Record<string, string | null>[];
    assert.ok(people.some((u) => u.pw_hash) && people.some((u) => u.invite_hash), "the workspace has a password and an invite");
    for (const u of people) for (const k of ["pw_hash", "pw_salt", "invite_hash"]) if (u[k]) assert.ok(!text.includes(u[k]!), `${k} of ${u.email} is in the archive`);
    const sections = new Set(plain.flatMap((p) => [...readRecords(p)].map((r) => r.header.s)));
    for (const s of ["d1:vault", "d1:sessions", "d1:mcp_tokens", "d1:inbound_keys", "d1:login_attempts", "d1:workflow_runs"]) assert.ok(!sections.has(s), s);
    // Issue #394: the tickets went in the old shape, at version 0.
    const tickets = plain.flatMap((p) => [...readRecords(p)]).find((r) => r.header.s === "approvals")!;
    assert.ok(tickets.header.cols.includes("deferred_until") && tickets.header.cols.includes("deferred_lease"), JSON.stringify(tickets.header.cols));
    assert.deepEqual(manifest.durable, { approvals: 0, supervisor: 1 });
  });

  test("a dry run reads every part back; a plain restore over a non-empty workspace is refused", async () => {
    const dry = await startAndDrive(src, S, owner, "/backups/dry-run", { backupId: firstBackup, key: backupKey });
    assert.equal(dry.state, "done", JSON.stringify(dry));
    assert.equal(dry.report.ok, true, JSON.stringify(dry.report));
    // Issue #400: only a restore over this workspace fits it.
    assert.equal(dry.report.kind, "over");
    assert.equal(dry.report.canRestore, true, JSON.stringify(dry.report.checks));
    assert.match(dry.report.checks.find((c: { name: string }) => c.name === "workspace").detail, /only Restore over this workspace restores here/);
    assert.equal(dry.report.replaces.contacts, (await src.get("/test/backups/rows/contacts")).body.rows.length);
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
    assert.equal(busy.report.kind, "over");
    assert.match(busy.report.checks.find((c: { name: string }) => c.name === "workspace").detail, /business identity/);
    assert.equal((await D.post("/backups/restore", { backupId: firstBackup, key: backupKey }, dstOwner)).body.error.code, "backup.not_empty");
    assert.equal((await dst.post("/test/backups/rows/business_identity/clear", {})).status, 200);
    // Issue #375: a sign-in provider added first leaves a kernel Activity
    // line; the workspace is still empty enough.
    const provider = await D.post("/settings/signin/providers", { id: "example-id", label: "Example ID", config: { kind: "oidc", issuer: "https://id.example.com" }, clientId: "client-one", clientSecret: "the-secret" }, dstOwner);
    assert.equal(provider.status, 201, JSON.stringify(provider.body));
    const dry = await startAndDrive(dst, D, dstOwner, "/backups/dry-run", { backupId: firstBackup, key: backupKey });
    assert.equal(dry.report.ok, true, JSON.stringify(dry.report));
    assert.equal(dry.report.canRestore, true, JSON.stringify(dry.report.checks));
    assert.equal(dry.report.kind, "empty");
    assert.equal(dry.report.counts.fileVersions, 2);
    // Issue #427: the full workspace's rows all load (none left out).
    assert.deepEqual(dry.report.leftOut, { orphans: {}, repeats: {} });
    assert.equal(dry.report.checks.find((c: { name: string }) => c.name === "approvals").ok, true);

    // Every part is interrupted once after its tickets, plugin records,
    // plugin rows and file slices were written and before its D1 batch, as
    // if the isolate died there; the next step loads it again.
    await drive(dst, { interruptEachPart: true, steps: 0 });
    // Issue #375: the restorer has a provider link here, and so does someone else.
    await dst.post("/test/backups/user-login", { providerId: "example-id", subject: "restorer-sub", userId: dstOwner.user.id });
    await dst.post("/test/backups/user-login", { providerId: "example-id", subject: "ghost-sub", userId: "someone-else" });
    const started = await D.post("/backups/restore", { backupId: firstBackup, key: backupKey }, dstOwner);
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const driven = await drive(dst, { interruptEachPart: true });
    await drive(dst, { steps: 0 });
    const loaded = JSON.parse(driven.runs[0].report ?? "{}");
    // One step for each interruption (one may have run in the background
    // right after the start).
    assert.ok(driven.steps >= loaded.counts.parts - 1, `parts were loaded again (${driven.steps} steps, ${loaded.counts.parts} parts)`);

    // The people of the backup come back without passwords. The Owner who
    // restored has an account in the backup (the same email): it takes their
    // password here, so they sign in with their own, as that account.
    // Everyone else is invited again.
    assert.equal((await D.get("/backups", dstOwner)).status, 401, "their old account's session went with it");
    assert.equal((await D.post("/login", { email: "owner@example.com", password: OWNER_PASSWORD })).status, 401, "no password came back");
    const signedIn = D.sessionFrom(await D.post("/login", { email: "owner@example.com", password: "restorer-password-1" }));
    assert.equal(signedIn.user.id, owner.user.id, "as the backup's account");
    // Issue #375: the restorer's provider link moved to that account; any other link here is gone.
    assert.deepEqual(((await dst.get("/test/backups/rows/user_logins")).body.rows as Record<string, unknown>[]).map((r) => [r.provider_id, r.subject, r.user_id]), [["example-id", "restorer-sub", owner.user.id]]);
    const restore = await runOf(D, signedIn, started.body.runId);
    assert.equal(restore.state, "done", JSON.stringify(restore));
    assert.equal(restore.report.ok, true, JSON.stringify(restore.report.differences));
    // No duplicate anywhere: every count and checksum matched, and the
    // markers of the loaded records are gone from the plugin's database.
    assert.deepEqual(restore.report.differences, []);
    assert.deepEqual(await sql(dst, NOTES, "SELECT name FROM sqlite_master WHERE name = '_os_restore'"), []);
    // The people to invite again: everyone of the backup but the restorer.
    const reinvite = (restore.report.reinvite as { id: string; email: string }[]).map((p) => p.email).sort();
    assert.deepEqual(reinvite, ["invited@example.com", "marketer@example.com"]);
    const srcPeople = (await src.get("/test/backups/rows/users")).body.rows as Record<string, unknown>[];
    const dstPeople = (await dst.get("/test/backups/rows/users")).body.rows as Record<string, unknown>[];
    const SECRET_COLS = ["pw_hash", "pw_salt", "pw_iterations", "pw_algorithm", "invite_hash", "invite_expires_at", "joined_at"];
    assert.equal(dstPeople.length, srcPeople.length, "the restorer's account here was replaced by theirs in the backup");
    for (const u of srcPeople) {
      const back = dstPeople.find((x) => x.id === u.id)!;
      for (const [k, v] of Object.entries(u)) {
        if (!SECRET_COLS.includes(k)) assert.deepEqual(back[k], v, `${u.email} ${k}`);
        else if (u.email !== "owner@example.com") assert.equal(back[k], null, `${u.email} ${k}`);
      }
    }
    assert.ok(dstPeople.find((x) => x.email === "owner@example.com")!.pw_hash);
    // A new invite works for a restored person.
    const marketerId = (restore.report.reinvite as { id: string; email: string }[]).find((p) => p.email === "marketer@example.com")!.id;
    assert.equal((await D.post(`/users/${marketerId}/invite`, {}, signedIn)).status, 200);
    assert.ok(restore.report.recreate.some((l: string) => l.includes("partner-key")), JSON.stringify(restore.report.recreate));
    const told = (await D.get("/notifications", signedIn)).body.notifications as { title: string }[];
    assert.ok(told.some((n) => n.title === "The restore finished"), JSON.stringify(told));

    // Consent, suppression and the do-not-contact list, row for row.
    for (const t of ["contacts", "consents", "contact_consents", "suppressions", "do_not_contact", "contact_deletions", "files", "file_versions", "plugins"]) {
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
    // The secret was not restored: the plugin's key must be connected again
    // (the only one here is the sign-in provider's added on this deploy).
    assert.deepEqual(((await dst.get("/test/vault/rows")).body.rows as { plugin: string; name: string }[]).map((r) => `${r.plugin}/${r.name}`), ["_kernel/signin:example-id"]);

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
    // Issue #394: restored, then brought forward by the queue's migrations:
    // the old columns are gone, and the counts and checksums above matched.
    const shape = (await dst.get("/test/backups/approvals/schema")).body;
    assert.equal(shape.version, 1);
    assert.ok(!shape.cols.includes("deferred_until") && !shape.cols.includes("deferred_lease"), JSON.stringify(shape));
    for (const r of before.rows as unknown[][]) {
      const back = restored.get(r[id] as string)!;
      for (const c of now.cols as string[]) if (c !== "state" && c !== "withdrawn_reason") assert.deepEqual(back[now.cols.indexOf(c)], r[before.cols.indexOf(c)], `ticket ${r[id]} ${c}`);
    }
    // The old-shaped queue itself migrates when it starts: version 1, the old
    // columns gone, every ticket kept.
    const migrated = (await src.get("/test/backups/approvals/schema?restart=1")).body;
    assert.equal(migrated.version, 1);
    assert.ok(!migrated.cols.includes("deferred_until") && !migrated.cols.includes("deferred_lease") && migrated.cols.includes("withdrawn_reason"), JSON.stringify(migrated));
    assert.equal((await src.get("/test/backups/approvals")).body.page.rows.length, before.rows.length);
    // So does a plugin supervisor with an install and data in it (issue
    // #394): its records kept, its plugin still runs.
    const versionsBefore = (await src.get(`/test/plugins/${NOTES}/versions`)).body.versions;
    const sup = (await src.post(`/test/plugins/${NOTES}/old-shape`, {})).body;
    assert.equal(sup.version, 1, JSON.stringify(sup));
    assert.ok(sup.versionsCols.includes("code_migrations"), JSON.stringify(sup));
    assert.deepEqual((await src.get(`/test/plugins/${NOTES}/versions`)).body.versions, versionsBefore);
    assert.deepEqual(await sql(src, NOTES, "SELECT body FROM notes ORDER BY id"), [{ body: NOTE }, { body: "second" }]);
  });

  test("a restore refuses a plugin bundle that fails the install checks and brings in no password or invite, even from a backup signed with the Owner's key (issue #425)", async () => {
    const forge = await startKernel({ r2: ["BACKUP_BUCKET"], vars: { TEST_BACKUP_PART_BYTES: PART_BYTES, PUBLIC_ORIGIN: "https://example.com" } });
    try {
      const F = api(forge);
      const restorer = await F.setup("restorer@example.com", "restorer-password-2");
      await r2Destination(forge, F, restorer);
      await copyBucket(src, forge, `main/${firstBackup}/`);
      const original = new Map<string, Buffer>();
      for (const o of await bucket(forge, `main/${firstBackup}/`)) original.set(o.key, await object(forge, o.key));
      const putBack = async () => {
        for (const [key, bytes] of original) await putObject(forge, key, bytes);
      };
      const pluginsCheck = async () => {
        const r = await startAndDrive(forge, F, restorer, "/backups/dry-run", { backupId: firstBackup, key: backupKey });
        assert.equal(r.state, "done", JSON.stringify(r));
        assert.equal(r.report.ok, false);
        const gate = await F.post("/backups/restore", { backupId: firstBackup, key: backupKey }, restorer);
        assert.equal(gate.status, 409, JSON.stringify(gate.body));
        return r.report.checks.find((c: { name: string }) => c.name === "plugins") as { ok: boolean; detail: string };
      };

      // A name no plugin can have (the kernel's own vault owner) in the
      // manifest's list: refused before anything is emptied or loaded.
      await changeArchive(forge, firstBackup, backupKey, () => null, (m) => m.plugins.push("_kernel"));
      const named = await pluginsCheck();
      assert.equal(named.ok, false);
      assert.match(named.detail, /names a plugin "_kernel", which is not a name a plugin can have/);
      await putBack();

      // The list of installed plugins widened (another display name and
      // scopes) while the bundle stays: the dry run refuses the mismatch.
      await changeArchive(forge, firstBackup, backupKey, (h, body) => {
        if (h.t !== "rows" || h.s !== "d1:plugins") return null;
        const rows = JSON.parse(Buffer.from(body).toString()) as Cell[][];
        const [n, m, d] = ["name", "manifest", "display_name"].map((c) => h.cols.indexOf(c));
        return Buffer.from(JSON.stringify(rows.map((r) => (r[n] === NOTES ? r.map((c, i) => (i === d ? "Widened" : i === m ? JSON.stringify({ ...JSON.parse(String(c)), scopes: ["crm.contacts.write", "gate.send"] }) : c)) : r))));
      });
      const widened = await pluginsCheck();
      assert.equal(widened.ok, false);
      assert.match(widened.detail, new RegExp(`plugin ${NOTES}: its row in the list of installed plugins is not the one its installed bundle gives`));
      await putBack();

      // A bundle with its worker taken out (the hash it is kept under left
      // as it was): the dry run's plugins check fails, so no restore starts.
      await changeArchive(forge, firstBackup, backupKey, (h, body) => {
        if (h.t !== "plugin" || h.name !== NOTES) return null;
        const v = JSON.parse(Buffer.from(body).toString()) as { state: { install: { bundle: string } | null; versions: { bundle: string }[] } };
        const strip = (text: string) => {
          const b = JSON.parse(text) as Record<string, string>;
          delete b["worker.ts"];
          return JSON.stringify(b);
        };
        if (v.state.install) v.state.install.bundle = strip(v.state.install.bundle);
        for (const x of v.state.versions) x.bundle = strip(x.bundle);
        return Buffer.from(JSON.stringify(v));
      });
      const refused = await startAndDrive(forge, F, restorer, "/backups/dry-run", { backupId: firstBackup, key: backupKey });
      assert.equal(refused.state, "done", JSON.stringify(refused));
      const plug = refused.report.checks.find((c: { name: string }) => c.name === "plugins");
      assert.equal(plug.ok, false, JSON.stringify(plug));
      assert.match(plug.detail, new RegExp(`plugin ${NOTES}: its installed version does not pass the checks an install makes`));
      assert.equal(refused.report.ok, false);
      const gate = await F.post("/backups/restore", { backupId: firstBackup, key: backupKey }, restorer);
      assert.equal(gate.body.error?.code, "backup.dry_run_first", JSON.stringify(gate.body));

      // Every user row given a password and an invite: the dry run passes,
      // and the restore brings in neither (only the restoring Owner keeps
      // their own password).
      await putBack();
      const PLANTED = "planted-hash-7731";
      await changeArchive(forge, firstBackup, backupKey, (h, body) => {
        if (h.t !== "rows" || h.s !== "d1:users") return null;
        const rows = JSON.parse(Buffer.from(body).toString()) as Cell[][];
        const set: Record<string, Cell> = { pw_hash: PLANTED, pw_salt: "c2FsdA", pw_iterations: 1, pw_algorithm: "pbkdf2-sha256", invite_hash: `${PLANTED}-invite`, invite_expires_at: "2099-01-01T00:00:00.000Z", joined_at: "2020-01-01T00:00:00.000Z" };
        return Buffer.from(JSON.stringify(rows.map((r) => r.map((c, i) => (h.cols[i] in set ? set[h.cols[i]] : c)))));
      });
      const dry = await startAndDrive(forge, F, restorer, "/backups/dry-run", { backupId: firstBackup, key: backupKey });
      assert.equal(dry.report.ok, true, JSON.stringify(dry.report.checks));
      const started = await F.post("/backups/restore", { backupId: firstBackup, key: backupKey }, restorer);
      assert.equal(started.status, 200, JSON.stringify(started.body));
      await drive(forge);
      const done = await runOf(F, restorer, started.body.runId);
      assert.equal(done.state, "done", JSON.stringify(done));
      assert.equal(done.report.ok, true, JSON.stringify(done.report.differences));
      const people = (await forge.get("/test/backups/rows/users")).body.rows as Record<string, unknown>[];
      assert.ok(people.length > 1, "the backup's people came in");
      for (const u of people) {
        if (u.id === restorer.user.id) {
          assert.ok(u.pw_hash && u.pw_hash !== PLANTED, "the restoring Owner keeps their own password");
          continue;
        }
        for (const col of ["pw_hash", "pw_salt", "pw_iterations", "pw_algorithm", "invite_hash", "invite_expires_at", "joined_at"]) assert.equal(u[col], null, `${col} of ${u.email} came in from the backup`);
      }
      assert.ok(!JSON.stringify(people).includes(PLANTED));
      // The list of installed plugins is written from each bundle.
      const reg = (await forge.get("/test/backups/rows/plugins")).body.rows as { name: string; manifest: string }[];
      const srcReg = (await src.get("/test/backups/rows/plugins")).body.rows as { name: string; manifest: string }[];
      const byName = (rows: { name: string; manifest: string }[]) => rows.map((r) => [r.name, r.manifest]).sort();
      assert.deepEqual(byName(reg), byName(srcReg.filter((r) => r.name === NOTES || reg.some((x) => x.name === r.name))));
      assert.ok(reg.some((r) => r.name === NOTES));

      // Issue #425: a key whose signing key the vault cannot give (here its
      // row gone, as after VAULT_KEY changed by hand) says so, and no
      // backup starts until it is replaced.
      const made = await F.post("/backups/key", {}, restorer);
      assert.equal(made.status, 200, JSON.stringify(made.body));
      assert.equal((await F.get("/backups", restorer)).body.key.canSign, true);
      await forge.post("/test/sql", { sql: ["DELETE FROM vault WHERE plugin = '_kernel' AND name = 'backup-sign'"] });
      assert.equal((await F.get("/backups", restorer)).body.key.canSign, false);
      const cannot = await F.post("/backups/run", {}, restorer);
      assert.equal(cannot.status, 409, JSON.stringify(cannot.body));
      assert.equal(cannot.body.error.code, "backup.no_key");
      assert.match(cannot.body.error.message, /Replace the backup key/);
      // Every finished run has let its signing key go.
      for (const r of (await src.get("/test/backups/rows/backup_runs")).body.rows as { state: string; cursor: string }[]) if (r.state !== "running") assert.ok(!("sign" in JSON.parse(r.cursor)), "a finished run keeps no signing key");
    } finally {
      await forge.stop();
    }
  });

  test("the Owner doing a restore stays signed in all through it, as themselves when the backup lacks their email", async () => {
    const P = api(spare);
    const restorer = await P.setup("restorer@example.com", "restorer-password-1");
    await r2Destination(spare, P, restorer);
    await copyBucket(src, spare, `main/${firstBackup}/`);
    const dry = await startAndDrive(spare, P, restorer, "/backups/dry-run", { backupId: firstBackup, key: backupKey });
    assert.equal(dry.report.canRestore, true, JSON.stringify(dry.report.checks));
    await drive(spare, { interruptEachPart: true, steps: 0 });
    const started = await P.post("/backups/restore", { backupId: firstBackup, key: backupKey }, restorer);
    assert.equal(started.status, 200, JSON.stringify(started.body));
    // Part-way (a step stopped before a part's batch): still signed in, and
    // able to follow or stop it.
    await drive(spare, { interruptEachPart: true, steps: 1 });
    const midway = await runOf(P, restorer, started.body.runId);
    assert.equal(midway.state, "running", JSON.stringify(midway));
    assert.equal((await P.post("/login", { email: "restorer@example.com", password: "restorer-password-1" })).status, 200);
    await drive(spare, { interruptEachPart: true });
    await drive(spare, { steps: 0 });
    // At the end: the same session, the same account (an Owner, with their
    // password), next to the backup's people, who are all to be invited.
    const done = await runOf(P, restorer, started.body.runId);
    assert.equal(done.state, "done", JSON.stringify(done));
    assert.equal(done.report.ok, true, JSON.stringify(done.report.differences));
    assert.deepEqual((done.report.reinvite as { email: string }[]).map((p) => p.email).sort(), ["invited@example.com", "marketer@example.com", "owner@example.com"]);
    const people = (await spare.get("/test/backups/rows/users")).body.rows as Record<string, unknown>[];
    const me = people.find((u) => u.id === restorer.user.id)!;
    assert.equal(me.role, "owner");
    assert.ok(me.pw_hash);
    assert.equal(people.length, (await src.get("/test/backups/rows/users")).body.rows.length + 1);
  });

  test("a backup restores into a deploy with another VAULT_KEY: it takes the key over, the stop lists and old links keep working, new writes use its own key (issue #392)", async () => {
    // Everything this test sees from the deploys: API bodies, the runs'
    // rows, the stored objects and the kernels' log lines. No vault key may
    // be in any of them, in any spelling.
    const seen: string[] = [];
    const note = <T>(r: T): T => (seen.push(JSON.stringify(r)), r);
    const logs: string[] = [];
    const out = process.stdout.write.bind(process.stdout);
    const err = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => (logs.push(String(chunk)), out(chunk as string, ...(rest as []))) ) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => (logs.push(String(chunk)), err(chunk as string, ...(rest as []))) ) as typeof process.stderr.write;
    const THIRD_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => 90 + i)).toString("base64");
    let third: Started | undefined;
    // A deploy of its own, so `other` stays empty for the tests after.
    const moved = await startKernel({ r2: ["BACKUP_BUCKET"], vars: { TEST_BACKUP_PART_BYTES: PART_BYTES, PUBLIC_ORIGIN: "https://example.com" }, secrets: { VAULT_KEY: OTHER_KEY } });
    const M = api(moved);
    // A known line, to show the kernel's logs reach `logs` at all.
    const MARK = `log-control-${process.pid}`;
    try {
      assert.equal((await moved.post("/test/log", { line: MARK })).status, 200);
      const otherOwner = await M.setup("other@example.com", "other-password-1");
      await r2Destination(moved, M, otherOwner);
      await copyBucket(src, moved, `main/${firstBackup}/`);
      const manifestKey = `main/${firstBackup}/manifest.json`;
      const original = await object(moved, manifestKey);

      // The archive holds the source's key only sealed under the backup key:
      // not in any object as stored, not in the manifest as read; the
      // sealed field opens, with the data key, to the source's ring.
      const { header, manifest } = await openArchive(moved, "main", firstBackup, backupKey);
      assert.equal(typeof manifest.vaultKeys, "string");
      const raw = await unwrapKey(header.key, (await readBackupKey(backupKey)).privateKey, header.publicKey, firstBackup);
      assert.deepEqual(JSON.parse(Buffer.from(await open(raw, firstBackup, "vault-keys", fromB64url(manifest.vaultKeys!))).toString()), [TEST_SECRETS.VAULT_KEY]);
      seen.push(JSON.stringify(manifest), JSON.stringify(header));
      for (const o of await bucket(moved, `main/${firstBackup}/`)) seen.push((await object(moved, o.key)).toString("latin1"));
      // Without the backup key there is no way in: another key is refused.
      const wrong = note(await M.post("/backups/dry-run", { backupId: firstBackup, key: `osbk1_${Buffer.alloc(32, 9).toString("base64url")}` }, otherOwner));
      assert.equal(wrong.status, 400, JSON.stringify(wrong.body));
      assert.equal(wrong.body.error.code, "backup.key");

      // A backup that carries no vault key (signed, so only the Owner's key
      // could make it) is refused, by the dry run and the restore alike.
      const { vaultKeys: _gone, ...older } = manifest;
      await putObject(moved, manifestKey, await sealManifest(raw, { backupId: firstBackup, createdAt: header.createdAt, publicKey: header.publicKey, key: header.key }, older as BackupManifest, (await readBackupKey(backupKey)).signKey));
      const olderDry = note(await startAndDrive(moved, M, otherOwner, "/backups/dry-run", { backupId: firstBackup, key: backupKey }));
      const olderCheck = olderDry.report.checks.find((c: { name: string }) => c.name === "vaultKey");
      assert.equal(olderCheck.ok, false);
      assert.match(olderCheck.detail, /carries no vault keys/);
      assert.equal(olderDry.report.canRestore, false);
      const refused = note(await M.post("/backups/restore", { backupId: firstBackup, key: backupKey }, otherOwner));
      assert.equal(refused.body.error.code, "backup.vault_key", JSON.stringify(refused.body));
      await putObject(moved, manifestKey, original);

      // The backup as made: the dry run says the key is taken over.
      const dry = note(await startAndDrive(moved, M, otherOwner, "/backups/dry-run", { backupId: firstBackup, key: backupKey }));
      const check = dry.report.checks.find((c: { name: string }) => c.name === "vaultKey");
      assert.equal(check.ok, true, JSON.stringify(check));
      assert.match(check.detail, /^vault key: taken over from the backup/);
      assert.equal(dry.report.canRestore, true, JSON.stringify(dry.report.checks));
      assert.equal(dry.report.kind, "empty");
      const started = note(await M.post("/backups/restore", { backupId: firstBackup, key: backupKey }, otherOwner));
      assert.equal(started.status, 200, JSON.stringify(started.body));
      await drive(moved);
      const done = note(await runOf(M, otherOwner, started.body.runId));
      assert.equal(done.state, "done", JSON.stringify(done));
      assert.equal(done.report.ok, true, JSON.stringify(done.report.differences));
      assert.equal(done.report.vaultKey, "taken over");
      // Issue #425: a dry run of the same backup now says the key is already
      // held, and that nothing new is kept.
      const again = note(await startAndDrive(moved, M, otherOwner, "/backups/dry-run", { backupId: firstBackup, key: backupKey }));
      const againCheck = again.report.checks.find((c: { name: string }) => c.name === "vaultKey");
      assert.equal(againCheck.ok, true, JSON.stringify(againCheck));
      assert.match(againCheck.detail, /already took over in an earlier restore, so nothing new is kept/);

      // The key is kept in this deploy's vault, sealed under its own
      // VAULT_KEY; a credential connected now is sealed under its own key.
      assert.equal((await moved.post(`/test/plugins/${NOTES}/credentials`, { name: "partner-key", secret: PLUGIN_SECRET })).status, 200);
      const vault = (await moved.get("/test/vault/rows")).body.rows as { plugin: string; name: string; iv: string; ciphertext: string; key_version: number }[];
      seen.push(JSON.stringify(vault));
      const unseal = async (key: string, r: (typeof vault)[number]) => {
        const k = await crypto.subtle.importKey("raw", Buffer.from(key, "base64"), "AES-GCM", false, ["decrypt"]);
        return Buffer.from(await crypto.subtle.decrypt({ name: "AES-GCM", iv: Buffer.from(r.iv, "base64"), additionalData: new TextEncoder().encode(`opensignoff-vault-v${r.key_version}\n${r.plugin}\n${r.name}`) }, k, Buffer.from(r.ciphertext, "base64"))).toString();
      };
      const ring = vault.filter((r) => r.plugin === "_kernel" && r.name.startsWith("vault-key:"));
      assert.deepEqual(ring.map((r) => r.name), [`vault-key:${await keyCheck(TEST_SECRETS.VAULT_KEY)}`]);
      assert.equal(await unseal(OTHER_KEY, ring[0]), TEST_SECRETS.VAULT_KEY);
      assert.equal(await unseal(OTHER_KEY, vault.find((r) => r.plugin === NOTES && r.name === "partner-key")!), PLUGIN_SECRET);

      // The stop lists keep working for every restored entry: the deleted
      // person's address (only its fingerprint under the old key is kept)
      // and the bounced address.
      const listed = note(await M.post("/do-not-contact/check", { address: GONE_EMAIL }, otherOwner));
      assert.deepEqual(listed.body.entries.map((e: { listed: boolean }) => e.listed), [true], JSON.stringify(listed.body));
      const back = note(await M.post("/contacts", { name: "Back Again", email: GONE_EMAIL }, otherOwner));
      assert.equal(back.status, 201, JSON.stringify(back.body));
      const backConsent = note(await M.get(`/contacts/${back.body.contact.id}/consent`, otherOwner));
      assert.equal(backConsent.body.consent.marketing.email.status, "do_not_contact", JSON.stringify(backConsent.body));
      const bounced = note(await M.get(`/suppressions?address=${encodeURIComponent(SUPPRESSED)}`, otherOwner));
      assert.deepEqual(bounced.body.suppressions.map((x: { reason: string }) => x.reason), ["hard_bounce"]);
      const bouncedContact = note(await M.post("/contacts", { name: "Bounced", email: SUPPRESSED }, otherOwner));
      assert.equal(bouncedContact.status, 201, JSON.stringify(bouncedContact.body));
      const stops = note(await M.get(`/contacts/${bouncedContact.body.contact.id}/consent`, otherOwner));
      assert.deepEqual(stops.body.stops.email.suppressions.map((x: { reason: string }) => x.reason), ["hard_bounce"]);
      // A new bounce for it puts back nothing new: the old entry stands.
      assert.equal((await moved.post("/test/suppressions/add", { channel: "email", address: SUPPRESSED, reason: "hard_bounce" })).body.added, false);
      // A new entry is keyed by this deploy's own key.
      const fresh = "fresh.bounce@example.com";
      assert.equal((await moved.post("/test/suppressions/add", { channel: "email", address: fresh, reason: "hard_bounce" })).body.added, true);
      const rows = (await moved.get("/test/backups/rows/suppressions")).body.rows as { address: string | null; fingerprint: string }[];
      assert.equal(rows.length, (await src.get("/test/backups/rows/suppressions")).body.rows.length + 1, "no second entry for the restored address");
      assert.equal(rows.find((r) => r.address === fresh)!.fingerprint, await addressFingerprint({ VAULT_KEY: OTHER_KEY }, "email", fresh));
      assert.equal(rows.find((r) => r.address === SUPPRESSED)!.fingerprint, await addressFingerprint({ VAULT_KEY: TEST_SECRETS.VAULT_KEY }, "email", SUPPRESSED));

      // An unsubscribe link in an email the old deploy sent still works; a
      // link signed with a key this deploy never had does nothing.
      const unsubscribe = async (key: string) => {
        const token = await signUnsubscribe({ VAULT_KEY: key }, contactId, "email");
        const r = (await moved.post("/test/public-loopback", { path: `/_os/u/${token}`, method: "POST", headers: {}, body: "" })).body;
        assert.equal(r.status, 200, JSON.stringify(r));
      };
      const emailConsent = async () => note(await M.get(`/contacts/${contactId}/consent`, otherOwner)).body.consent.marketing.email;
      assert.equal((await emailConsent()).basis, "express");
      await unsubscribe(Buffer.alloc(32, 3).toString("base64"));
      assert.equal((await emailConsent()).basis, "express", "a forged link withdraws nothing");
      await unsubscribe(TEST_SECRETS.VAULT_KEY);
      assert.equal((await emailConsent()).status, "withdrawn", "the old deploy's link withdrew consent");

      // A backup made here carries both keys, so a third deploy restored
      // from it keeps the entries keyed by the first one.
      const key2 = note(await M.post("/backups/key", {}, otherOwner));
      assert.equal(key2.status, 200, JSON.stringify(key2.body));
      const made = note(await startAndDrive(moved, M, otherOwner, "/backups/run", {}));
      assert.equal(made.state, "done", JSON.stringify(made));
      const second = await openArchive(moved, "main", made.backupId, key2.body.key);
      const raw2 = await unwrapKey(second.header.key, (await readBackupKey(key2.body.key)).privateKey, second.header.publicKey, made.backupId);
      assert.deepEqual(JSON.parse(Buffer.from(await open(raw2, made.backupId, "vault-keys", fromB64url(second.manifest.vaultKeys!))).toString()), [OTHER_KEY, TEST_SECRETS.VAULT_KEY]);
      seen.push(JSON.stringify(second.manifest));
      for (const o of await bucket(moved, `main/${made.backupId}/`)) seen.push((await object(moved, o.key)).toString("latin1"));
      third = await startKernel({ r2: ["BACKUP_BUCKET"], vars: { TEST_BACKUP_PART_BYTES: PART_BYTES, PUBLIC_ORIGIN: "https://example.com" }, secrets: { VAULT_KEY: THIRD_KEY } });
      const T = api(third);
      const thirdOwner = await T.setup("third@example.com", "third-password-1");
      await r2Destination(third, T, thirdOwner);
      await copyBucket(moved, third, `main/${made.backupId}/`);

      // Issue #425: the ring holds at most 20 keys, its own included. With
      // 18 taken over already, the backup's two would make 21: the dry run
      // and the restore refuse it, and taking over past the cap adds none.
      const filler = Array.from({ length: 18 }, (_, i) => Buffer.alloc(32, 40 + i).toString("base64"));
      assert.equal((await third.post("/test/key-ring/take-over", { keys: filler })).body.added, 18);
      const full = await third.post("/test/key-ring/take-over", { keys: [Buffer.alloc(32, 99).toString("base64"), Buffer.alloc(32, 98).toString("base64")] });
      assert.equal(full.status, 409);
      assert.match(full.body.error, /hold 21 keys, more than the 20/);
      const capped = note(await startAndDrive(third, T, thirdOwner, "/backups/dry-run", { backupId: made.backupId, key: key2.body.key }));
      const cappedCheck = capped.report.checks.find((c: { name: string }) => c.name === "vaultKey");
      assert.equal(cappedCheck.ok, false);
      assert.match(cappedCheck.detail, /hold 21 keys, more than the 20/);
      assert.equal(capped.report.canRestore, false);
      const cappedRestore = note(await T.post("/backups/restore", { backupId: made.backupId, key: key2.body.key }, thirdOwner));
      assert.equal(cappedRestore.status, 409);
      // An Owner removes one: the first ask answers with the warning and
      // removes nothing; with confirm it goes, and is logged. Its own key
      // and an unknown check are refused.
      const listing = note(await T.get("/backups", thirdOwner)).body.vaultKeys as { own: string; taken: { check: string; opens: boolean }[]; max: number };
      assert.equal(listing.max, 20);
      assert.equal(listing.taken.length, 18);
      assert.ok(listing.taken.every((t) => t.opens));
      const drop = await keyCheck(filler[0]);
      assert.ok(listing.taken.some((t) => t.check === drop));
      const ask = note(await T.post("/backups/vault-keys/remove", { check: drop }, thirdOwner));
      assert.equal(ask.status, 409, JSON.stringify(ask.body));
      assert.equal(ask.body.error.code, "backup.confirm");
      assert.match(ask.body.error.message, /people who asked not to be contacted/);
      assert.equal((note(await T.get("/backups", thirdOwner)).body.vaultKeys.taken as unknown[]).length, 18, "nothing removed without confirm");
      assert.equal((await T.post("/backups/vault-keys/remove", { check: listing.own, confirm: true }, thirdOwner)).body.error.code, "backup.own_key");
      assert.equal((await T.post("/backups/vault-keys/remove", { check: "0".repeat(32), confirm: true }, thirdOwner)).body.error.code, "backup.unknown_key");
      const removed = note(await T.post("/backups/vault-keys/remove", { check: drop, confirm: true }, thirdOwner));
      assert.equal(removed.status, 200, JSON.stringify(removed.body));
      const after = note(await T.get("/backups", thirdOwner)).body;
      assert.equal(after.vaultKeys.taken.length, 17);
      assert.ok(!after.vaultKeys.taken.some((t: { check: string }) => t.check === drop));
      assert.ok(after.changes.some((ch: { what: string }) => ch.what.startsWith(`Removed the vault key ${drop.slice(0, 8)}`)), JSON.stringify(after.changes));
      const dry3 = note(await startAndDrive(third, T, thirdOwner, "/backups/dry-run", { backupId: made.backupId, key: key2.body.key }));
      assert.equal(dry3.report.canRestore, true, JSON.stringify(dry3.report.checks));
      const started3 = note(await T.post("/backups/restore", { backupId: made.backupId, key: key2.body.key }, thirdOwner));
      assert.equal(started3.status, 200, JSON.stringify(started3.body));
      await drive(third);
      const done3 = note(await runOf(T, thirdOwner, started3.body.runId));
      assert.equal(done3.report.ok, true, JSON.stringify(done3.report));
      const listed3 = note(await T.post("/do-not-contact/check", { address: GONE_EMAIL }, thirdOwner));
      assert.deepEqual(listed3.body.entries.map((e: { listed: boolean }) => e.listed), [true], JSON.stringify(listed3.body));
      const bounced3 = note(await T.get(`/suppressions?address=${encodeURIComponent(fresh)}`, thirdOwner));
      assert.deepEqual(bounced3.body.suppressions.map((x: { reason: string }) => x.reason), ["hard_bounce"]);
      for (const k of [moved, third!]) seen.push(JSON.stringify((await k.get("/test/backups/rows/backup_runs")).body));
    } finally {
      process.stdout.write = out;
      process.stderr.write = err;
      await Promise.all([third?.stop(), moved.stop()]);
    }
    assert.ok(logs.some((l) => l.includes(MARK)), "the kernel's log lines were captured");
    // No key in plain text anywhere: base64, base64url or hex.
    const haystack = [...seen, ...logs].join("\n");
    assert.ok(haystack.length > 10_000, "the test saw the responses, objects and logs");
    for (const key of [TEST_SECRETS.VAULT_KEY, OTHER_KEY, THIRD_KEY]) {
      const b = Buffer.from(key, "base64");
      for (const spelling of [key, b.toString("base64url"), b.toString("hex")]) assert.ok(!haystack.includes(spelling), `a vault key is in plain text (${spelling.slice(0, 4)}...)`);
    }
  });

  test("a changed or missing part is found; a manifest unsigned, signed with another key or changed is refused before anything in it is used (issue #425)", async () => {
    const otherOwner = await O.setup("other@example.com", "other-password-1");
    await r2Destination(other, O, otherOwner);
    await copyBucket(src, other, `main/${firstBackup}/`);
    // Issue #425: forgeries made only from what anyone who can write to the
    // backup storage has: the public key every header shows. Their own data
    // key, wrapped for that public key, opens with the Owner's key; the
    // signature is what refuses them, in the dry run and the restore alike.
    const manifestKey = `main/${firstBackup}/manifest.json`;
    const original = await object(other, manifestKey);
    const header = readHeader(original);
    const { raw: forgedKey, wrapped } = await newDataKey(header.publicKey, firstBackup);
    const forgedManifest = { format: 1, backupId: firstBackup, createdAt: header.createdAt, finishedAt: header.createdAt, trigger: "manual", schema: [], vaultCheck: "0".repeat(32), sections: {}, plugins: [], parts: [] } as unknown as BackupManifest;
    const signedOtherwise = await sealManifest(forgedKey, { backupId: firstBackup, createdAt: header.createdAt, publicKey: header.publicKey, key: wrapped }, forgedManifest, crypto.getRandomValues(new Uint8Array(32)));
    const { sig: _sig, ...bare } = JSON.parse(Buffer.from(signedOtherwise).toString()) as Record<string, unknown>;
    const unsigned = Buffer.from(JSON.stringify(bare));
    // A real header with one field changed (its time) keeps the real
    // signature, which no longer checks out.
    const changedHeader = Buffer.from(JSON.stringify({ ...JSON.parse(original.toString()), createdAt: "2020-01-01T00:00:00.000Z" }));
    const runsBefore = (await O.get("/backups", otherOwner)).body.runs.length;
    for (const [bytes, code] of [[unsigned, "backup.unsigned"], [Buffer.from(signedOtherwise), "backup.signature"], [changedHeader, "backup.signature"]] as const) {
      await putObject(other, manifestKey, bytes);
      for (const path of ["/backups/dry-run", "/backups/restore"]) {
        const r = await O.post(path, { backupId: firstBackup, key: backupKey }, otherOwner);
        assert.equal(r.status, 422, `${path} ${code}: ${JSON.stringify(r.body)}`);
        assert.equal(r.body.error.code, code);
        assert.match(r.body.error.message, code === "backup.unsigned" ? /is not signed, so it is refused and nothing in it was used/ : /its signature does not match this key/);
      }
    }
    assert.equal((await O.get("/backups", otherOwner)).body.runs.length, runsBefore, "no run started from a forged manifest");
    await putObject(other, manifestKey, original);
    // A part changed: the dry run fails and says which.
    const names = (await openArchive(other, "main", firstBackup, backupKey)).manifest.parts.map((p) => `main/${firstBackup}/part-${String(p.index).padStart(6, "0")}-${p.tag}.bin`);
    const part = names[1];
    const bytes = await object(other, part);
    const changed = Buffer.from(bytes);
    changed[changed.length - 1] ^= 1;
    await putObject(other, part, changed);
    const bad = await startAndDrive(other, O, otherOwner, "/backups/dry-run", { backupId: firstBackup, key: backupKey });
    assert.equal(bad.state, "failed");
    assert.match(bad.error, /part 2 is not the part the manifest lists/);
    // Two parts swapped: also found.
    const p3 = await object(other, names[2]);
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
    // all three are from today, so the newest stays; and the newest backup
    // whose self-check passed (the first; the others were not checked) is
    // always kept. Parts and manifest of the second are deleted at the
    // destination.
    const ids = new Set((await bucket(src, "main/")).map((o) => o.key.split("/")[1]));
    assert.deepEqual([...ids].sort(), [firstBackup, third].sort());
    const view = (await S.get("/backups", owner)).body;
    assert.deepEqual(view.backups.map((b: { id: string }) => b.id), [third, firstBackup]);
    assert.equal(view.lastGood.id, firstBackup, "the last good backup is the last one checked");
    assert.ok(view.changes.some((c: { what: string }) => /keep 2 daily/.test(c.what)), "the change log has it");
  });

  test("with files left out, a backup holds the files' details and no contents; a restore marks them missing", async () => {
    const off = await S.post("/backups/settings", { includeFiles: false }, owner);
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal(off.body.includeFiles, false);
    assert.equal((await S.post("/backups/settings", { includeFiles: "no" }, owner)).status, 400);
    // Self-checked, as any backup can be.
    const run = await startAndDrive(src, S, owner, "/backups/run", { selfCheck: true });
    assert.equal(run.state, "done", JSON.stringify(run));
    const checked = (await S.get("/backups", owner)).body;
    assert.equal(checked.selfCheck.ok, true, checked.selfCheck.message);
    assert.equal(checked.lastGood.id, run.backupId);
    const { manifest, plain } = await openArchive(src, "main", run.backupId, backupKey);
    assert.equal(manifest.files, false);
    assert.deepEqual(Object.keys(manifest.sections).filter((k) => k.startsWith("file:")), []);
    assert.equal(manifest.sections["d1:file_versions"].rows, 2);
    assert.ok(!plain.some((p) => [...readRecords(p)].some((r) => r.header.t === "file")), "no file slice in it");
    const total = (await bucket(src, `main/${run.backupId}/`)).reduce((n, o) => n + o.size, 0);
    assert.ok(total < 1024 * 1024, `small without the 6 MiB file (${total} bytes)`);
    assert.ok(checked.changes.some((c: { what: string }) => /files left out/.test(c.what)));

    // Into a fresh deploy: the dry run says the files were not included and
    // how many will be missing; the restore succeeds and marks them missing.
    const B = api(bare);
    const bareOwner = await B.setup("bare@example.com", "bare-password-1");
    await r2Destination(bare, B, bareOwner);
    await copyBucket(src, bare, `main/${run.backupId}/`);
    const dry = await startAndDrive(bare, B, bareOwner, "/backups/dry-run", { backupId: run.backupId, key: backupKey });
    assert.equal(dry.report.canRestore, true, JSON.stringify(dry.report.checks));
    const files = dry.report.checks.find((c: { name: string }) => c.name === "files");
    assert.equal(files.ok, false);
    assert.match(files.detail, /files were not included in this backup: after a restore its 2 file versions show as missing/);
    assert.equal(dry.report.counts.filesMissing, 2);
    const restore = await startAndDrive(bare, B, bareOwner, "/backups/restore", { backupId: run.backupId, key: backupKey });
    assert.equal(restore.state, "done", JSON.stringify(restore));
    assert.equal(restore.report.ok, true, JSON.stringify(restore.report.differences));
    assert.deepEqual(restore.report.files, { included: false, missing: 2 });
    assert.match(restore.report.recreate[0], /Files were not included in this backup: 2 file versions show as missing/);
    const versions = (await bare.get("/test/backups/rows/file_versions")).body.rows as { file_id: string; version: number; missing_since: string | null }[];
    assert.equal(versions.length, 2);
    for (const v of versions) assert.ok(v.missing_since, `version ${v.version} is marked missing`);
    // The file's record is there; its contents answer plainly, no crash.
    const list = await B.get("/files", bareOwner);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const listed = (list.body.files as { id: string; missing?: boolean }[]).find((f) => f.id === fileId);
    assert.equal(listed?.missing, true, JSON.stringify(list.body));
    const bytes = await B.get(`/files/${fileId}?v=1`, bareOwner);
    assert.equal(bytes.status, 404);
    assert.equal(bytes.body.error.code, "file.missing", JSON.stringify(bytes.body));
    const detail = await B.get(`/files/${fileId}/info`, bareOwner);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.file.missing, true);
    const kept = detail.body.uses.versions as { version: number; missing?: boolean }[];
    assert.equal(kept.length, 2);
    assert.ok(kept.every((v) => v.missing === true), JSON.stringify(kept));

    assert.equal((await S.post("/backups/settings", { includeFiles: true }, owner)).body.includeFiles, true);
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

  test("a step keeps its lease until it returns; an Owner can stop a run; a run past its age limit ends", async () => {
    // A second claim while the first step holds the run (after it saved part
    // of its work) is refused; after the step gives it back, a claim works.
    const l = (await src.post("/test/backups/lease", {})).body;
    assert.deepEqual({ first: l.first, secondDuringStep: l.secondDuringStep, afterRelease: l.afterRelease }, { first: true, secondDuringStep: false, afterRelease: true }, JSON.stringify(l));

    // A step that lost the run and then fails does not end it: the step
    // that took it over goes on.
    const stale = (await src.post("/test/backups/stale-step", {})).body;
    assert.deepEqual({ state: stale.state, error: stale.error, heldBySecond: stale.heldBySecond }, { state: "running", error: null, heldBySecond: true }, JSON.stringify(stale));
    assert.equal(stale.runId, l.runId);

    // A step that lost the run writes part N too, with other content, before
    // or after the step holding it: its save fails, the winner's part stays
    // as listed (size and SHA-256), and the loser's own object is gone.
    for (const loserFirst of [false, true]) {
      const lost = (await src.post("/test/backups/lost-lease", { loserFirst })).body;
      assert.deepEqual({ won: lost.won, lost: lost.lost, listed: lost.listed, intact: lost.intact, objects: lost.objects }, { won: "saved", lost: "lost", listed: 1, intact: true, objects: 1 }, JSON.stringify({ loserFirst, lost }));
      assert.equal(lost.runId, l.runId);
    }

    // Stop: Owner only; the run ends as failed through the same path as a
    // failure, its key wiped.
    const marketer = (await src.get("/test/backups/rows/users")).body.rows.find((u: { role: string }) => u.role === "marketer");
    assert.ok(marketer);
    assert.equal((await S.post(`/backups/runs/${l.runId}/stop`, {}, owner)).status, 200);
    const stopped = await runOf(S, owner, l.runId);
    assert.equal(stopped.state, "failed");
    assert.match(stopped.error, /an Owner stopped it/);
    assert.equal((await S.post(`/backups/runs/${l.runId}/stop`, {}, owner)).status, 409, "not running any more");
    const row = (await src.get("/test/backups/rows/backup_runs")).body.rows.find((r: { id: string }) => r.id === l.runId);
    assert.equal(row.data_key, null, "its key is wiped");
    assert.ok((await S.get("/backups", owner)).body.changes.some((c: { what: string }) => /^Stopped a backup/.test(c.what)));

    // A run older than a day is stuck: the next step ends it, so it cannot
    // hold the cron back.
    const l2 = (await src.post("/test/backups/lease", {})).body;
    await src.post(`/test/backups/runs/${l2.runId}/started`, { at: new Date(Date.now() - 25 * 3_600_000).toISOString() });
    await drive(src);
    const old = await runOf(S, owner, l2.runId);
    assert.equal(old.state, "failed");
    assert.match(old.error, /ran longer than 24 hours/);
    const notes = (await S.get("/notifications", owner)).body.notifications as { title: string }[];
    assert.ok(notes.some((n) => n.title === "A backup did not finish"), JSON.stringify(notes));
  });

  test("a destination plugin gets only encrypted bytes, needs one approval, and a change of its hosts ends it", async () => {
    await install(
      src,
      owner.user.id,
      bundle({
        name: STORE_PLUGIN,
        scopes: ["backup.destination", "crm.contacts.read"],
        actions: ["sql"],
        http: { allowedHosts: [STORE_HOST] },
        migrations: [GOT_TABLE],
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
    const got = await sql(src, STORE_PLUGIN, "SELECT DISTINCT type, origin, env FROM got");
    // In a backup call the plugin has HTTP (for transfer) and none of its
    // other stubs, though it holds crm.contacts.read.
    assert.deepEqual(got, [{ type: "[object Uint8Array]", origin: "backup", env: "HTTP" }]);
    assert.ok(received.length > 3);
    for (const body of received) for (const needle of [CONTACT_EMAIL, NOTE, PLUGIN_SECRET, "owner@example.com"]) assert.ok(!body.toString("latin1").includes(needle), needle);
    // The plugin cannot call HTTP.transfer outside a backup call.
    const outside = await src.post(`/test/plugins/${STORE_PLUGIN}/actions/sql`, { input: { o: { transfer: true } } });
    assert.match(JSON.stringify(outside.body), /backup/i);

    // A storage failure after two parts: the run fails and the Owners are
    // told. The store is still down, so its parts stay there for now; the
    // next good backup deletes them.
    failAfterPuts = 2;
    const failed = await startAndDrive(src, S, owner, "/backups/run", {});
    assert.equal(failed.state, "failed");
    const notes = (await S.get("/notifications", owner)).body.notifications as { title: string; link: string }[];
    assert.ok(notes.some((n) => n.title === "A backup did not finish" && n.link === "#/settings/backups"), JSON.stringify(notes));
    const leftovers = () => [...stored.keys()].filter((k) => k.startsWith(`site-a/${failed.backupId}/`));
    assert.ok(leftovers().length > 0, "its parts are there while the store is down");
    storeFails = false;
    failAfterPuts = -1;
    assert.equal((await startAndDrive(src, S, owner, "/backups/run", {})).state, "done");
    assert.deepEqual(leftovers(), [], "the parts of the failed run were deleted");

    // A self-check that cannot read back fails the run: the backup stays,
    // unchecked; nothing is deleted by retention; the last good backup is
    // still the last one checked.
    assert.equal((await S.post("/backups/settings", { keepDaily: 1, keepWeekly: 0, keepMonthly: 0, keepYearly: 0 }, owner)).status, 200);
    const before = [...stored.keys()].filter((k) => k.endsWith("manifest.json")).sort();
    getFails = true;
    const unchecked = await startAndDrive(src, S, owner, "/backups/run", { selfCheck: true });
    getFails = false;
    assert.equal(unchecked.state, "failed", JSON.stringify(unchecked));
    const manifests = [...stored.keys()].filter((k) => k.endsWith("manifest.json")).sort();
    assert.deepEqual(manifests, [...before, `site-a/${unchecked.backupId}/manifest.json`].sort(), "retention was skipped");
    const afterCheck = (await S.get("/backups", owner)).body;
    assert.equal(afterCheck.lastGood.id, second.backupId);
    assert.equal(afterCheck.backups.find((b: { id: string }) => b.id === unchecked.backupId).verified, 0);
    assert.equal(afterCheck.selfCheck.ok, false, "the self-check is shown as failed");
    // Issue #445: a manifest whose signature was changed after it was written
    // fails the self-check, and is not the last good backup.
    badSig = true;
    const forged = await startAndDrive(src, S, owner, "/backups/run", { selfCheck: true });
    badSig = false;
    assert.equal(forged.state, "failed", JSON.stringify(forged));
    assert.match(forged.error, /the manifest read back is not signed as it was written/);
    assert.equal((await S.get("/backups", owner)).body.lastGood.id, second.backupId);
    // The next backup checks itself again (not only a month later).
    const rechecked = await startAndDrive(src, S, owner, "/backups/run", {});
    assert.equal(rechecked.state, "done", JSON.stringify(rechecked));
    assert.equal(rechecked.selfCheck, true);
    assert.equal((await S.get("/backups", owner)).body.lastGood.id, rechecked.backupId);
    assert.equal((await S.post("/backups/settings", { keepDaily: 30 }, owner)).status, 200);

    // An upgrade that adds a host ends the approval: the next scheduled run
    // does not start, is shown as missed, and the Owners are told.
    const up = await src.post(`/test/plugins/${STORE_PLUGIN}/upgrade`, {
      bundle: bundle({ name: STORE_PLUGIN, version: "1.1.0", scopes: ["backup.destination", "crm.contacts.read"], actions: ["sql"], http: { allowedHosts: [STORE_HOST, "cdn.example.com"] }, migrations: [GOT_TABLE], worker: STORE_WORKER }),
    });
    assert.equal(up.status, 202, JSON.stringify(up.body));
    await approveOn(src, up.body.ticket.approvalId, owner.user.id);
    // Ended by the upgrade itself, before any backup tries it.
    assert.equal((await S.get("/backups", owner)).body.destination.state, "ended");
    const ended = (await S.get("/notifications", owner)).body.notifications as { title: string }[];
    assert.ok(ended.some((n) => n.title === "Backups have no destination"), JSON.stringify(ended));
    await drive(src, { cron: true, now: Date.now() + 2 * 86_400_000 + 3_600_000 });
    const view = (await S.get("/backups", owner)).body;
    assert.equal(view.destination.state, "ended");
    assert.ok(view.missedAt, "the missed run is shown");
    const after = (await S.get("/notifications", owner)).body.notifications as { title: string }[];
    assert.ok(after.some((n) => n.title === "A scheduled backup did not start"), JSON.stringify(after));

    // Approved again, then uninstalled: the uninstall ends the approval.
    const again = await S.post("/backups/destination", { kind: "plugin", plugin: STORE_PLUGIN, target: "site-a" }, owner);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    await approveOn(src, again.body.approvalId, owner.user.id);
    assert.equal((await S.get("/backups", owner)).body.destination.state, "active");
    const un = await S.post(`/plugins/${STORE_PLUGIN}/uninstall`, { deleteData: true }, owner);
    assert.equal(un.status, 202, JSON.stringify(un.body));
    await approveOn(src, un.body.ticket.approvalId, owner.user.id);
    assert.equal((await S.get("/backups", owner)).body.destination.state, "ended");

    // Installed again and approved, then upgraded to a version without
    // backup.destination: that ends the approval too.
    await install(src, owner.user.id, bundle({ name: STORE_PLUGIN, scopes: ["backup.destination"], actions: ["sql"], http: { allowedHosts: [STORE_HOST] }, migrations: [GOT_TABLE], worker: STORE_WORKER }));
    const third = await S.post("/backups/destination", { kind: "plugin", plugin: STORE_PLUGIN, target: "site-a" }, owner);
    await approveOn(src, third.body.approvalId, owner.user.id);
    assert.equal((await S.get("/backups", owner)).body.destination.state, "active");
    const dropped = await src.post(`/test/plugins/${STORE_PLUGIN}/upgrade`, {
      bundle: bundle({ name: STORE_PLUGIN, version: "2.0.0", scopes: ["crm.contacts.read"], actions: ["sql"], migrations: [GOT_TABLE], worker: SQL_WORKER }),
    });
    assert.equal(dropped.status, 202, JSON.stringify(dropped.body));
    await approveOn(src, dropped.body.ticket.approvalId, owner.user.id);
    assert.equal((await S.get("/backups", owner)).body.destination.state, "ended");
  });

  test("a destination plugin installed from the catalog leaves the workspace empty for a restore; another catalog record does not", async () => {
    await install(other, (await other.get("/test/backups/rows/users")).body.rows[0].id, bundle({ name: STORE_PLUGIN, scopes: ["backup.destination"], actions: ["sql"], http: { allowedHosts: [STORE_HOST] }, migrations: [GOT_TABLE], worker: STORE_WORKER }));
    assert.equal((await other.post("/test/backups/catalog-record", { name: STORE_PLUGIN })).status, 200);
    let e = (await other.get("/test/backups/emptiness")).body;
    assert.equal(e.empty, true, JSON.stringify(e.found));
    assert.deepEqual(e.keep, [STORE_PLUGIN]);
    assert.equal((await other.post("/test/backups/catalog-record", { name: "some-other-plugin" })).status, 200);
    e = (await other.get("/test/backups/emptiness")).body;
    assert.equal(e.empty, false);
    assert.match(e.found.join("; "), /1 catalog bundles/);
  });

  // Issue #353: the connection check runs before the place is approved, so
  // the plugin's transfer may only read during it.
  test("a dry run of a backup the restore would refuse fails: approvals newer than this version, or columns it does not know", async () => {
    const k = await startKernel({ r2: ["BACKUP_BUCKET"], vars: { TEST_BACKUP_PART_BYTES: PART_BYTES } });
    try {
      const A = api(k);
      const who = await A.setup("newer@example.com", "newer-password-1");
      const key = (await A.post("/backups/key", {}, who)).body.key as string;
      await r2Destination(k, A, who);
      assert.equal((await k.post("/test/backups/durable-versions", { versions: { approvals: 99, supervisor: 1 } })).status, 200);
      const run = await startAndDrive(k, A, who, "/backups/run", {});
      assert.equal(run.state, "done", JSON.stringify(run));
      const dry = await startAndDrive(k, A, who, "/backups/dry-run", { backupId: run.backupId, key });
      assert.equal(dry.state, "done", JSON.stringify(dry));
      assert.equal(dry.report.ok, false, JSON.stringify(dry.report));
      const check = dry.report.checks.find((c: { name: string }) => c.name === "approvals");
      assert.equal(check.ok, false);
      assert.match(check.detail, /newer than this version/);
      // Rows the migrations cannot bring to this shape are refused by the dry
      // run the way the restore refuses them: tickets with #164's columns in
      // a backup that says it is at version 1.
      assert.equal((await k.post("/test/approvals/leftover", { plugin: "core" })).status, 200);
      await k.post("/test/approvals/old-shape", {});
      await k.post("/test/backups/durable-versions", { versions: { approvals: 1, supervisor: 1 } });
      const drift = await startAndDrive(k, A, who, "/backups/run", {});
      assert.equal(drift.state, "done", JSON.stringify(drift));
      await k.get("/test/backups/approvals/schema?restart=1");
      const refused = await startAndDrive(k, A, who, "/backups/dry-run", { backupId: drift.backupId, key });
      assert.equal(refused.report.ok, false, JSON.stringify(refused.report));
      assert.match(refused.report.checks.find((c: { name: string }) => c.name === "approvals").detail, /does not know: deferred_until/);
    } finally {
      await k.stop();
    }
  });

  test("a backup made one D1 migration behind restores over the workspace brought forward by that migration; one from a newer version is refused (issue #403)", async () => {
    const k = await startKernel({ r2: ["BACKUP_BUCKET"], vars: { TEST_BACKUP_PART_BYTES: PART_BYTES } });
    try {
      const A = api(k);
      const who = await A.setup("forward@example.com", "forward-password-1");
      const key = (await A.post("/backups/key", {}, who)).body.key as string;
      await r2Destination(k, A, who);
      // The scratch database takes every kernel migration as D1 does: the
      // same tables, indexes and triggers, with the same CREATE text.
      const shapes = (await k.get("/test/backups/staging/schema")).body as { staged: unknown[]; d1: unknown[] };
      assert.ok(shapes.d1.length > 50, JSON.stringify(shapes.d1.length));
      assert.deepEqual(shapes.staged, shapes.d1);
      assert.deepEqual((await k.get("/test/backups/staging/tables")).body.tables, [], "wiped after");
      // A wipe from a run that ended leaves the next run's rows.
      const wipes = (await k.post("/test/backups/staging/wipe-check", {})).body as { late: boolean; kept: number; own: boolean; left: number };
      assert.equal(wipes.late, false);
      assert.ok(wipes.kept > 10, JSON.stringify(wipes));
      assert.deepEqual([wipes.own, wipes.left], [true, 0]);
      // Issue #422: only a running run's step holding its lease takes the
      // scratch database over; a step of a run that ended, or one that lost
      // its lease, is refused and leaves the live run's rows. The alarm keeps
      // them while the run is running and wipes them once it ended, or once
      // it is past the age limit, should the cron stop.
      const claims = (await k.post("/test/backups/staging/claim-check", {})).body as Record<string, unknown>;
      assert.ok((claims.held as number) > 3, JSON.stringify(claims));
      assert.equal(claims.alarmSet, true);
      assert.match(String(claims.ended), /only for a run that is running, from the step that holds it/);
      assert.match(String(claims.lost), /only for a run that is running, from the step that holds it/);
      assert.equal(claims.keptAfterRefusals, claims.held);
      assert.equal(claims.keptWhileRunning, claims.held);
      assert.equal(claims.alarmAgain, true);
      assert.deepEqual([claims.leftAfterEnd, claims.alarmAfterEnd], [0, null]);
      assert.ok((claims.oldHeld as number) > 3, JSON.stringify(claims));
      assert.equal(claims.leftAfterAge, 0);

      const ids: string[] = [];
      for (const n of ["Ada", "Grace", "Linus"]) {
        const r = await A.post("/contacts", { name: `${n} Before`, email: `${n.toLowerCase()}.before@example.com` }, who);
        assert.equal(r.status, 201, JSON.stringify(r.body));
        ids.push(r.body.contact.id);
      }
      const old = await startAndDrive(k, A, who, "/backups/run", {});
      assert.equal(old.state, "done", JSON.stringify(old));
      const { manifest } = await openArchive(k, "main", old.backupId, key);
      assert.ok(!manifest.schema.includes("9000_test_contact_note"));

      const before = await startAndDrive(k, A, who, "/backups/dry-run", { backupId: old.backupId, key });
      assert.equal(before.report.ok, true, JSON.stringify(before.report.checks));
      // This deploy upgrades: one migration more, which adds a column and
      // writes it on every contact. A contact made after the backup.
      const upgraded = (await k.post("/test/kernel/test-migration", {})).body.migrations as string[];
      assert.deepEqual(upgraded, [...manifest.schema, "9000_test_contact_note"]);
      const later = await A.post("/contacts", { name: "Only Later", email: "only.later@example.com" }, who);
      assert.equal(later.status, 201, JSON.stringify(later.body));

      // A dry run made before the upgrade does not count for a restore after it.
      const stale = await A.post("/backups/restore", { backupId: old.backupId, key, over: true }, who);
      assert.equal(stale.body.error?.code, "backup.dry_run_first", JSON.stringify(stale.body));
      const dry = await startAndDrive(k, A, who, "/backups/dry-run", { backupId: old.backupId, key });
      assert.equal(dry.state, "done", JSON.stringify(dry));
      assert.equal(dry.report.ok, true, JSON.stringify(dry.report.checks));
      assert.equal(dry.report.canRestore, true, JSON.stringify(dry.report.checks));
      assert.equal(dry.report.kind, "over");
      assert.match(dry.report.checks.find((c: { name: string }) => c.name === "schema").detail, /older version of opensignoff.*the 1 database migration it did not have/);
      assert.deepEqual((await k.get("/test/backups/staging/tables")).body.tables, [], "the dry run wiped its scratch rows");

      const started = await A.post("/backups/restore", { backupId: old.backupId, key, over: true }, who);
      assert.equal(started.status, 200, JSON.stringify(started.body));
      // Every part is read twice (an interruption after each): staged once.
      // Issue #422: the copy out of the scratch database goes two rows a
      // page, each page interrupted once before its batch and taken up again
      // by the next step.
      assert.equal((await k.post("/test/backups/copy-rows", { n: 2 })).status, 200);
      let runs: Awaited<ReturnType<typeof drive>>["runs"];
      try {
        runs = (await drive(k, { interruptEachPart: true })).runs;
        // Issue #499: the page interruptions fired (a key that never matched
        // would pass the rest of this test).
        assert.ok(((await k.get("/test/backups/copy-interrupts")).body as { n: number }).n > 1, "the copy's pages were interrupted");
      } finally {
        await k.post("/test/backups/copy-rows", { n: null });
      }
      const restore = runs.find((r) => r.kind === "restore");
      assert.ok(restore, JSON.stringify(runs));
      const done = await runOf(A, who, restore.id);
      assert.equal(done.state, "done", JSON.stringify(done));
      assert.equal(done.report.ok, true, JSON.stringify(done.report.differences));
      assert.deepEqual(done.report.differences, []);
      assert.equal(done.report.counts.contacts, 3);
      // The backup's contacts, in this version's shape, with the data the
      // migration writes; the contact made after the backup is gone.
      const contacts = (await k.get("/test/backups/rows/contacts")).body.rows as { id: string; test_note: string | null }[];
      assert.deepEqual(contacts.map((c) => c.id).sort(), [...ids].sort());
      for (const c of contacts) assert.equal(c.test_note, `migrated ${c.id}`);
      assert.deepEqual((await k.get("/test/backups/staging/tables")).body.tables, [], "the restore wiped its scratch rows");
      assert.equal((await A.get(`/contacts/${ids[0]}`, who)).status, 200);

      // Issue #422: the same older backup restores into an empty second
      // deploy at this version, brought forward there.
      const k2 = await startKernel({ r2: ["BACKUP_BUCKET"], vars: { TEST_BACKUP_PART_BYTES: PART_BYTES } });
      try {
        const B = api(k2);
        assert.deepEqual((await k2.post("/test/kernel/test-migration", {})).body.migrations, upgraded);
        const second = await B.setup("forward@example.com", "second-password-1");
        await r2Destination(k2, B, second);
        await copyBucket(k, k2, `main/${old.backupId}/`);
        const dry2 = await startAndDrive(k2, B, second, "/backups/dry-run", { backupId: old.backupId, key });
        assert.equal(dry2.report.ok, true, JSON.stringify(dry2.report.checks));
        assert.equal(dry2.report.kind, "empty", JSON.stringify(dry2.report.checks));
        assert.match(dry2.report.checks.find((c: { name: string }) => c.name === "schema").detail, /older version of opensignoff.*the 1 database migration it did not have/);
        const startedInto = await B.post("/backups/restore", { backupId: old.backupId, key }, second);
        assert.equal(startedInto.status, 200, JSON.stringify(startedInto.body));
        await drive(k2);
        // The backup's account with this email takes the restorer's password.
        const back = B.sessionFrom(await B.post("/login", { email: "forward@example.com", password: "second-password-1" }));
        const into = await runOf(B, back, startedInto.body.runId);
        assert.equal(into.state, "done", JSON.stringify(into));
        assert.equal(into.report.ok, true, JSON.stringify(into.report.differences));
        assert.deepEqual(into.report.differences, []);
        assert.equal(into.report.kind, "empty");
        const there = (await k2.get("/test/backups/rows/contacts")).body.rows as { id: string; test_note: string | null }[];
        assert.deepEqual(there.map((c) => c.id).sort(), [...ids].sort());
        for (const c of there) assert.equal(c.test_note, `migrated ${c.id}`);
        assert.deepEqual((await k2.get("/test/backups/staging/tables")).body.tables, []);
      } finally {
        await k2.stop();
      }

      // Issue #422: the dry run stops counting while the safety backup is
      // made, as the export reads the contacts: by aging past its 24 hours,
      // or by a deploy with other migrations (its recorded schema then is not
      // this version's). Either way the restore does not start, nothing is
      // removed, and the safety backup's line says the true cause.
      const causes = [
        { sql: `UPDATE backup_runs SET finished_at = '2000-01-01T00:00:00.000Z' WHERE kind = 'dryrun' AND backup_id = '${old.backupId}'`, words: /^the dry run of the backup passed more than 24 hours ago by the time the safety backup was made, so it no longer counts$/ },
        { sql: `UPDATE backup_runs SET report = json_set(report, '$.schema', json('["0001_other"]')) WHERE kind = 'dryrun' AND backup_id = '${old.backupId}'`, words: /^opensignoff was updated while the safety backup was made, so the dry run of the backup no longer counts$/ },
      ];
      for (const cause of causes) {
        const fresh = await startAndDrive(k, A, who, "/backups/dry-run", { backupId: old.backupId, key });
        assert.equal(fresh.report.canRestore, true, JSON.stringify(fresh.report.checks));
        const before = ((await k.get("/test/backups/rows/contacts")).body.rows as unknown[]).length;
        assert.equal((await k.post("/test/backups/export-hook", { hooks: [{ table: "contacts", sql: [cause.sql] }] })).status, 200);
        const over = await A.post("/backups/restore", { backupId: old.backupId, key, over: true }, who);
        assert.equal(over.status, 200, JSON.stringify(over.body));
        const after = await drive(k);
        const safetyRun = await runOf(A, who, over.body.runId);
        assert.equal(safetyRun.state, "done", JSON.stringify(safetyRun));
        assert.equal(safetyRun.report.restore, null);
        assert.match(safetyRun.report.restoreRefused, cause.words);
        assert.ok(!after.runs.some((r) => r.kind === "restore" && r.state === "running"), "no restore started");
        assert.equal(((await k.get("/test/backups/rows/contacts")).body.rows as unknown[]).length, before, "nothing removed");
      }

      // A backup that says it was made at a migration this version does not
      // know: refused by the dry run, and by the restore before anything.
      await k.post("/test/backups/schema-extra", { names: ["9999_from_the_future"] });
      const newer = await startAndDrive(k, A, who, "/backups/run", {});
      await k.post("/test/backups/schema-extra", { names: [] });
      assert.equal(newer.state, "done", JSON.stringify(newer));
      const refused = await startAndDrive(k, A, who, "/backups/dry-run", { backupId: newer.backupId, key });
      assert.equal(refused.report.ok, false, JSON.stringify(refused.report));
      assert.equal(refused.report.canRestore, false);
      assert.match(refused.report.checks.find((c: { name: string }) => c.name === "schema").detail, /newer version of opensignoff.*9999_from_the_future/);
      for (const over of [false, true]) {
        const r = await A.post("/backups/restore", { backupId: newer.backupId, key, over }, who);
        assert.equal(r.status, 409, JSON.stringify(r.body));
        assert.equal(r.body.error.code, "backup.schema");
        assert.match(r.body.error.message, /newer version/);
      }
    } finally {
      await k.stop();
    }
  });

  test("the connection check before a place is approved may only read: a PUT is refused and nothing is written", async () => {
    const writer = WRITER_WORKER.replace("__BASE__", `https://${STORE_HOST}/o/`);
    await install(src, owner.user.id, bundle({ name: "eager-dest", scopes: ["backup.destination"], actions: ["sql"], http: { allowedHosts: [STORE_HOST] }, worker: writer }));
    const before = received.length;
    const keys = [...stored.keys()];
    const asked = await S.post("/backups/destination", { kind: "plugin", plugin: "eager-dest", target: "eager" }, owner);
    assert.equal(asked.status, 400, JSON.stringify(asked.body));
    assert.equal(asked.body.error.code, "backup.destination_unreachable");
    assert.match(asked.body.error.message, /HTTP\.transfer may only read \(GET or HEAD\) while the kernel checks a place that is not approved yet/);
    assert.equal(received.length, before, "nothing reached the store");
    assert.deepEqual([...stored.keys()], keys);
    assert.ok(![...stored.keys()].some((k) => k.startsWith("eager/")));
  });

  test("a backup restores into the workspace it was made in while that is empty: the Owner's own account stays, a suppression made after it is kept, every count matches (issue #399)", async () => {
    const k = await startKernel({ r2: ["BACKUP_BUCKET"], vars: { TEST_BACKUP_PART_BYTES: PART_BYTES } });
    try {
      const A = api(k);
      const who = await A.setup("same@example.com", "same-password-1");
      const key = (await A.post("/backups/key", {}, who)).body.key as string;
      await r2Destination(k, A, who);
      // In the backup and still here: the same row twice.
      assert.equal((await k.post("/test/suppressions/add", { channel: "email", address: "early.bounce@example.com", reason: "hard_bounce" })).status, 200);
      const run = await startAndDrive(k, A, who, "/backups/run", {});
      assert.equal(run.state, "done", JSON.stringify(run));
      // Made after the backup: kept by the restore (issue #400).
      assert.equal((await k.post("/test/suppressions/add", { channel: "email", address: "late.bounce@example.com", reason: "complaint" })).status, 200);
      const suppressions = (await k.get("/test/backups/rows/suppressions")).body.rows;
      assert.equal(suppressions.length, 2);
      const dry = await startAndDrive(k, A, who, "/backups/dry-run", { backupId: run.backupId, key });
      assert.equal(dry.report.ok, true, JSON.stringify(dry.report));
      assert.equal(dry.report.kind, "empty", JSON.stringify(dry.report.checks));
      assert.equal(dry.report.canRestore, true, JSON.stringify(dry.report.checks));
      // Issue #427: a backup of a quiet workspace loads with nothing left out.
      assert.deepEqual(dry.report.leftOut, { orphans: {}, repeats: {} });
      const restore = await startAndDrive(k, A, who, "/backups/restore", { backupId: run.backupId, key });
      assert.equal(restore.state, "done", JSON.stringify(restore));
      assert.equal(restore.report.ok, true, JSON.stringify(restore.report.differences));
      assert.deepEqual(restore.report.differences, []);
      assert.deepEqual(restore.report.leftOut, { orphans: {}, repeats: {} });
      // The rows here kept their place, and the backup's copies were left out.
      assert.equal(restore.report.keptHere["d1:users"], 1, JSON.stringify(restore.report.keptHere));
      assert.equal(restore.report.keptHere["d1:suppressions"], 1, JSON.stringify(restore.report.keptHere));
      assert.ok(restore.report.keptHere.approvals >= 1, "the destination's own ticket is here already");
      // Still signed in, as themselves, with their own password.
      assert.equal((await A.get("/backups", who)).status, 200);
      const again = A.sessionFrom(await A.post("/login", { email: "same@example.com", password: "same-password-1" }));
      assert.equal(again.user.id, who.user.id);
      assert.equal((await k.get("/test/backups/rows/users")).body.rows.length, 1);
      assert.deepEqual((await k.get("/test/backups/rows/suppressions")).body.rows, suppressions);
    } finally {
      await k.stop();
    }
  });

  test("a restore over the workspace it came from: a safety backup first, current stop lists kept, counts matching, and the safety backup restores back (issue #400)", async () => {
    // dst holds firstBackup's workspace (restored above); its Owner is the backup's.
    const me = D.sessionFrom(await D.post("/login", { email: "owner@example.com", password: "restorer-password-1" }));
    // Here now and not in the backup: a contact, a plugin row, a
    // do-not-contact entry and a suppression.
    const extra = await D.post("/contacts", { name: "Newer Person", email: "newer.person@example.com" }, me);
    assert.equal(extra.status, 201, JSON.stringify(extra.body));
    const leaving = await D.post("/contacts", { name: "Leaving Person", email: "leaving.person@example.com" }, me);
    assert.equal((await D.post(`/contacts/${leaving.body.contact.id}/delete`, {}, me)).status, 200);
    assert.equal((await dst.post("/test/suppressions/add", { channel: "email", address: "late.complaint@example.com", reason: "complaint" })).status, 200);
    await sql(dst, NOTES, "INSERT INTO notes (body) VALUES ('only here')");
    // A contact of the backup, who had agreed, unsubscribes here after it.
    const withdrawn = await D.post(`/contacts/${contactId}/consent`, { channel: "email", basis: "withdrawn" }, me);
    assert.equal(withdrawn.status, 200, JSON.stringify(withdrawn.body));
    const consentNow = async () => (await D.get(`/contacts/${contactId}/consent`, me)).body.consent.marketing.email;
    assert.deepEqual([(await consentNow()).valid, (await consentNow()).status], [false, "withdrawn"]);
    const stops = async () => ({ dnc: (await dst.get("/test/backups/rows/do_not_contact")).body.rows, sup: (await dst.get("/test/backups/rows/suppressions")).body.rows });
    const contactsNow = (await dst.get("/test/backups/rows/contacts")).body.rows.length;
    // Issue #224: an Owner's removal of a suppression entry and of a
    // do-not-contact address, made here after the backup, is a record the
    // restore keeps with the entries it describes.
    const [lifted] = (await D.get(`/suppressions?address=${encodeURIComponent("late.complaint@example.com")}`, me)).body.suppressions as { id: string }[];
    assert.equal((await D.call("DELETE", `/suppressions/${lifted.id}`, { session: me })).status, 200);
    const brief = await D.post("/contacts", { name: "Brief Person", email: "brief.person@example.com" }, me);
    assert.equal((await D.post(`/contacts/${brief.body.contact.id}/delete`, {}, me)).status, 200);
    assert.equal((await D.post("/do-not-contact/remove", { address: "brief.person@example.com" }, me)).status, 200);
    const removalIds = async () => ({
      sup: ((await D.get("/suppressions/removals", me)).body.removals as { id: string }[]).map((r) => r.id).sort(),
      dnc: ((await D.get("/do-not-contact/removals", me)).body.removals as { id: string }[]).map((r) => r.id).sort(),
    });
    const removalsNow = await removalIds();
    assert.ok(removalsNow.sup.length >= 1 && removalsNow.dnc.length >= 1, JSON.stringify(removalsNow));
    const before = await stops();
    assert.equal(before.dnc.length, 2);
    assert.equal(before.sup.length, 2);

    // The dry run says which restore and what it replaces and keeps.
    const dry = await startAndDrive(dst, D, me, "/backups/dry-run", { backupId: firstBackup, key: backupKey });
    assert.equal(dry.report.ok, true, JSON.stringify(dry.report));
    assert.equal(dry.report.kind, "over");
    assert.equal(dry.report.canRestore, true, JSON.stringify(dry.report.checks));
    assert.equal(dry.report.replaces.contacts, contactsNow);
    assert.equal(dry.report.replaces.plugins, 1);
    assert.deepEqual(dry.report.keeps, { doNotContact: 2, suppressions: 2 });
    // A plain restore stays refused: over this workspace is an explicit choice.
    assert.equal((await D.post("/backups/restore", { backupId: firstBackup, key: backupKey }, me)).body.error.code, "backup.not_empty");

    // A safety backup that does not finish starts no restore and removes nothing.
    assert.equal((await dst.post("/test/backups/fail-next", { message: "the storage went away" })).status, 200);
    const failing = await D.post("/backups/restore", { backupId: firstBackup, key: backupKey, over: true }, me);
    assert.equal(failing.status, 200, JSON.stringify(failing.body));
    await drive(dst);
    await dst.post("/test/backups/fail-next", { message: null });
    const failed = await runOf(D, me, failing.body.runId);
    assert.equal(failed.state, "failed", JSON.stringify(failed));
    assert.match(failed.error, /the storage went away/);
    assert.ok(!(await drive(dst, { steps: 0 })).runs.some((r) => r.kind === "restore" && r.state !== "done"), "no restore started");
    assert.equal((await D.get(`/contacts/${extra.body.contact.id}`, me)).status, 200, "nothing removed");
    const warned = (await D.get("/notifications", me)).body.notifications as { body: string }[];
    assert.ok(warned.some((n) => n.body.includes("The restore over this workspace did not start, and nothing was removed")), JSON.stringify(warned));
    const noKeys = async () => {
      for (const r of (await dst.get("/test/backups/rows/backup_runs")).body.rows as { id: string; state: string; cursor: string }[]) {
        if (r.state !== "running") assert.ok(!/"key"/.test(r.cursor), `run ${r.id} keeps a key in its cursor`);
      }
    };
    await noKeys();

    // The run started is the safety backup, sealed for the key typed (this
    // deploy has no backup key of its own).
    const started = await D.post("/backups/restore", { backupId: firstBackup, key: backupKey, over: true }, me);
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const safety = started.body.safetyBackupId as string;
    assert.equal(started.body.runId, safety);
    // Step until the safety backup has ended and the restore has not yet
    // taken a step.
    let restoreRun: { id: string; kind: string; state: string; phase?: string } | undefined;
    for (let i = 0; i < 500 && !restoreRun; i++) {
      const running = (await drive(dst, { steps: 0 })).runs.find((r) => r.state === "running");
      assert.ok(running, "a run is going");
      if (running.kind === "restore") restoreRun = running;
      else await drive(dst, { steps: 1 });
    }
    assert.ok(restoreRun);
    assert.equal(restoreRun.phase, "empty");
    // Made, listed and checked before anything is removed.
    const view = (await D.get("/backups", me)).body;
    const listed = view.backups.find((b: { id: string }) => b.id === safety);
    assert.ok(listed, JSON.stringify(view.backups));
    assert.equal(listed.verified, 1);
    assert.equal(listed.trigger, "safety");
    assert.ok((await bucket(dst, `main/${safety}/`)).some((o) => o.key.endsWith("/manifest.json")));
    assert.equal((await D.get(`/contacts/${extra.body.contact.id}`, me)).status, 200, "nothing removed yet");
    const { manifest } = await openArchive(dst, "main", safety, backupKey);
    assert.equal(manifest.files, true, "the safety backup holds the files");
    assert.ok(manifest.sections[`file:${fileId}:1`]);

    await drive(dst);
    const done = await runOf(D, me, restoreRun.id);
    assert.equal(done.state, "done", JSON.stringify(done));
    assert.equal(done.report.ok, true, JSON.stringify(done.report.differences));
    assert.deepEqual(done.report.differences, []);
    assert.equal(done.report.kind, "over");
    assert.equal(done.report.safetyBackup, safety);
    assert.equal(done.report.keptHere["d1:users"], 1, "the Owner's own account stayed (issue #399)");
    assert.equal(done.report.keptHere["d1:do_not_contact"], 1, JSON.stringify(done.report.keptHere));
    // The removals made after the backup are still listed (issue #224).
    const removalsAfter = await removalIds();
    for (const id of removalsNow.sup) assert.ok(removalsAfter.sup.includes(id), "a suppression removal is kept");
    for (const id of removalsNow.dnc) assert.ok(removalsAfter.dnc.includes(id), "a do-not-contact removal is kept");
    assert.equal(done.report.keptHere["d1:suppressions"], 1, JSON.stringify(done.report.keptHere));
    // The withdrawal made here after the backup was put back: still
    // unsubscribed, not sendable; the backup's express consent is there too.
    assert.deepEqual(done.report.reapplied, { withdrawals: 1, withoutContact: 0, deletions: 0 });
    await noKeys();
    const consent = await consentNow();
    assert.equal(consent.valid, false, JSON.stringify(consent));
    assert.equal(consent.status, "withdrawn");
    assert.ok(((await dst.get("/test/backups/rows/contact_consents")).body.rows as { id: string }[]).some((r) => r.id === withdrawn.body.consentId));
    // Replaced: what was only here is gone, the backup's rows are back.
    assert.equal((await D.get(`/contacts/${extra.body.contact.id}`, me)).status, 404);
    assert.equal((await D.get(`/contacts/${contactId}`, me)).status, 200);
    assert.deepEqual(await sql(dst, NOTES, "SELECT body FROM notes ORDER BY id"), [{ body: NOTE }, { body: "second" }]);
    assert.equal(await fileBytes(dst, me, fileId, 1), bigHash);
    // Kept: every do-not-contact entry and suppression that was here.
    const after = await stops();
    assert.deepEqual(after, before);
    const check = await D.post("/do-not-contact/check", { address: "leaving.person@example.com" }, me);
    assert.deepEqual(check.body.entries.map((e: { listed: boolean }) => e.listed), [true], JSON.stringify(check.body));
    const told = (await D.get("/notifications", me)).body.notifications as { body: string }[];
    assert.ok(told.some((n) => n.body.includes(`The safety backup ${safety} holds this workspace as it was before`)), JSON.stringify(told));

    // Retention keeps the safety backup for 30 days, whatever it says.
    assert.equal((await D.post("/backups/key", {}, me)).status, 200);
    assert.equal((await D.post("/backups/settings", { keepDaily: 1, keepWeekly: 0, keepMonthly: 0, keepYearly: 0 }, me)).status, 200);
    // Self-checked, so it is the newest good backup and only the hold keeps
    // the safety backup.
    const later = await startAndDrive(dst, D, me, "/backups/run", { selfCheck: true });
    assert.equal(later.state, "done", JSON.stringify(later));
    const keptNow = (await D.get("/backups", me)).body.backups.map((b: { id: string }) => b.id);
    assert.ok(keptNow.includes(safety), `the safety backup is kept (${keptNow.join(", ")})`);

    // A contact of the safety backup is deleted on request here before it is
    // restored: the deletion is applied again after the load.
    assert.equal((await D.post(`/contacts/${contactId}/delete`, {}, me)).status, 200);
    const stopsBeforeUndo = await stops();
    // The safety backup undoes it, the same way and with the same key.
    const dry2 = await startAndDrive(dst, D, me, "/backups/dry-run", { backupId: safety, key: backupKey });
    assert.equal(dry2.report.ok, true, JSON.stringify(dry2.report));
    assert.equal(dry2.report.kind, "over");
    const back = await D.post("/backups/restore", { backupId: safety, key: backupKey, over: true }, me);
    assert.equal(back.status, 200, JSON.stringify(back.body));
    await drive(dst);
    const undone = (await drive(dst, { steps: 0 })).runs.find((r) => r.kind === "restore")!;
    const report = (await runOf(D, me, undone.id)).report;
    assert.equal(report.ok, true, JSON.stringify(report.differences));
    assert.equal(report.safetyBackup, back.body.safetyBackupId);
    assert.deepEqual(report.differences, []);
    assert.equal(report.reapplied.deletions, 1, JSON.stringify(report.reapplied));
    assert.equal((await D.get(`/contacts/${contactId}`, me)).status, 404, "deleted on request stays deleted");
    assert.equal((await D.get(`/contacts/${extra.body.contact.id}`, me)).status, 200, "the newer contact is back");
    assert.deepEqual(await sql(dst, NOTES, "SELECT body FROM notes ORDER BY id"), [{ body: NOTE }, { body: "second" }, { body: "only here" }]);
    assert.deepEqual(await stops(), stopsBeforeUndo);

    // A restore over that fails after emptying the workspace: the notice
    // names its safety backup, every other restore is refused until that
    // safety backup is restored, and restoring it brings back a withdrawal
    // made before (review of PR #402).
    const extraId = extra.body.contact.id as string;
    assert.equal((await D.post(`/contacts/${extraId}/consent`, { channel: "email", basis: "withdrawn" }, me)).status, 200);
    const third = await D.post("/backups/restore", { backupId: firstBackup, key: backupKey, over: true }, me);
    assert.equal(third.status, 200, JSON.stringify(third.body));
    const safety3 = third.body.safetyBackupId as string;
    let restore3: { id: string; kind: string; state: string; phase?: string } | undefined;
    for (let i = 0; i < 500 && !restore3; i++) {
      const running = (await drive(dst, { steps: 0 })).runs.find((r) => r.state === "running");
      assert.ok(running, "a run is going");
      if (running.kind === "restore") restore3 = running;
      else await drive(dst, { steps: 1 });
    }
    assert.ok(restore3);
    // One step: emptied, prepared, the first part loaded and stopped before its batch.
    await drive(dst, { interruptEachPart: true, steps: 1 });
    assert.equal((await runOf(D, me, restore3.id)).stage, "load");
    assert.equal((await D.get(`/contacts/${extraId}`, me)).status, 404, "the workspace was emptied");
    await dst.post("/test/backups/fail-next", { message: "the storage went away mid-load" });
    await drive(dst, { steps: 1 });
    await dst.post("/test/backups/fail-next", { message: null });
    const failed3 = await runOf(D, me, restore3.id);
    assert.equal(failed3.state, "failed", JSON.stringify(failed3));
    assert.equal(failed3.safetyBackup, safety3);
    const notes3 = (await D.get("/notifications", me)).body.notifications as { body: string }[];
    assert.ok(notes3.some((n) => n.body.includes(`may be partly emptied or replaced`) && n.body.includes(`The safety backup ${safety3} holds it as it was`)), JSON.stringify(notes3));
    // Retrying the same backup (or any other) is refused, naming the safety backup.
    const retry = await D.post("/backups/restore", { backupId: firstBackup, key: backupKey, over: true }, me);
    assert.equal(retry.status, 409, JSON.stringify(retry.body));
    assert.equal(retry.body.error.code, "backup.restore_safety_first");
    assert.match(retry.body.error.message, new RegExp(`Restore its safety backup ${safety3} over this workspace first`));
    // Weeks later: more than 50 newer runs (the prune keeps 50), and the
    // safety backup older than the 30 days hold. The failed run stays, so
    // the refusal holds, and retention still keeps that safety backup.
    assert.equal((await dst.post("/test/backups/filler", { n: 55 })).status, 200);
    assert.equal((await dst.post("/test/backups/age", { id: safety3, days: 40 })).status, 200);
    const weeks = await startAndDrive(dst, D, me, "/backups/run", { selfCheck: true });
    assert.equal(weeks.state, "done", JSON.stringify(weeks));
    assert.equal((await runOf(D, me, restore3.id)).state, "failed", "the failed restore over is not pruned");
    assert.ok((await D.get("/backups", me)).body.backups.some((b: { id: string }) => b.id === safety3), "the pending safety backup is kept past 30 days");
    assert.equal((await D.post("/backups/restore", { backupId: firstBackup, key: backupKey, over: true }, me)).body.error.code, "backup.restore_safety_first");
    const dryRetry = await startAndDrive(dst, D, me, "/backups/dry-run", { backupId: firstBackup, key: backupKey });
    assert.equal(dryRetry.report.canRestore, false);
    assert.equal(dryRetry.report.checks.find((c: { name: string }) => c.name === "pending").ok, false);
    // The safety backup restores, and the withdrawal made before is there.
    const dry3 = await startAndDrive(dst, D, me, "/backups/dry-run", { backupId: safety3, key: backupKey });
    assert.equal(dry3.report.canRestore, true, JSON.stringify(dry3.report.checks));
    const undo3 = await D.post("/backups/restore", { backupId: safety3, key: backupKey, over: true }, me);
    assert.equal(undo3.status, 200, JSON.stringify(undo3.body));
    await drive(dst);
    const undone3 = (await drive(dst, { steps: 0 })).runs.find((r) => r.kind === "restore")!;
    const report3 = (await runOf(D, me, undone3.id)).report;
    assert.equal(report3.ok, true, JSON.stringify(report3.differences));
    const c3 = (await D.get(`/contacts/${extraId}/consent`, me)).body.consent.marketing.email;
    assert.deepEqual([c3.valid, c3.status], [false, "withdrawn"]);
    // Resolved: other restores are allowed again.
    const free = await startAndDrive(dst, D, me, "/backups/dry-run", { backupId: firstBackup, key: backupKey });
    assert.equal(free.report.checks.find((c: { name: string }) => c.name === "pending").ok, true);

    // The way out when a pending safety backup could not be restored: another
    // over-restore fails at its first restore step, and an Owner restores a
    // different backup anyway; the choice is logged.
    const fourth = await D.post("/backups/restore", { backupId: firstBackup, key: backupKey, over: true }, me);
    assert.equal(fourth.status, 200, JSON.stringify(fourth.body));
    const safety4 = fourth.body.safetyBackupId as string;
    let restore4: { id: string; kind: string } | undefined;
    for (let i = 0; i < 500 && !restore4; i++) {
      const running = (await drive(dst, { steps: 0 })).runs.find((r) => r.state === "running");
      assert.ok(running, "a run is going");
      if (running.kind === "restore") restore4 = running;
      else await drive(dst, { steps: 1 });
    }
    assert.ok(restore4);
    await dst.post("/test/backups/fail-next", { message: "the storage went away" });
    await drive(dst, { steps: 1 });
    await dst.post("/test/backups/fail-next", { message: null });
    assert.equal((await runOf(D, me, restore4.id)).state, "failed");
    const refused4 = await D.post("/backups/restore", { backupId: firstBackup, key: backupKey, over: true }, me);
    assert.equal(refused4.body.error.code, "backup.restore_safety_first");
    assert.match(refused4.body.error.message, /restore this one anyway/);
    const anyway = await D.post("/backups/restore", { backupId: firstBackup, key: backupKey, over: true, anyway: true }, me);
    assert.equal(anyway.status, 200, JSON.stringify(anyway.body));
    assert.ok(anyway.body.safetyBackupId);
    await drive(dst);
    const anywayRun = (await drive(dst, { steps: 0 })).runs.find((r) => r.kind === "restore")!;
    assert.equal(anywayRun.state, "done", JSON.stringify(anywayRun));
    const logged = (await D.get("/backups", me)).body.changes as { what: string }[];
    assert.ok(logged.some((x) => x.what.startsWith(`Started restoring ${firstBackup} anyway`) && x.what.includes(safety4) && x.what.includes("may be lost")), JSON.stringify(logged));
  });

  test("a restore over the workspace resumes its empty and reapply stages across steps, keeps a withdrawal made during its safety backup, and withdraws pending installs and upgrades of the plugins it removes (issue #404)", async () => {
    const me = D.sessionFrom(await D.post("/login", { email: "owner@example.com", password: "restorer-password-1" }));
    const key = await D.post("/backups/key", { replace: true }, me);
    assert.equal(key.status, 200, JSON.stringify(key.body));
    const dstKey = key.body.key as string;
    // In the backup: a contact who will withdraw while the safety backup is
    // being made, and one deleted on request after the backup.
    const late = await D.post("/contacts", { name: "Late Person", email: "late.person@example.com" }, me);
    assert.equal(late.status, 201, JSON.stringify(late.body));
    const asked = await D.post("/contacts", { name: "Asked Person", email: "asked.person@example.com" }, me);
    assert.equal(asked.status, 201, JSON.stringify(asked.body));
    const made = await startAndDrive(dst, D, me, "/backups/run", {});
    assert.equal(made.state, "done", JSON.stringify(made));
    const base = made.backupId as string;
    assert.equal((await D.post(`/contacts/${asked.body.contact.id}/delete`, {}, me)).status, 200);
    // After the backup, a contact the backup lacks withdraws: its record is
    // in the safety backup and in what the empty stage reads (inside its
    // margin), and counts once as without a contact.
    const newest = await D.post("/contacts", { name: "Newest Person", email: "newest.person@example.com" }, me);
    assert.equal((await D.post(`/contacts/${newest.body.contact.id}/consent`, { channel: "email", basis: "withdrawn" }, me)).status, 200);

    // Waiting: an install of a plugin this workspace does not have, and an
    // upgrade of one the restore removes (and the backup brings back).
    const notes = (version: string) =>
      bundle({
        name: NOTES,
        version,
        scopes: ["http.read", "approvals.request"],
        actions: ["sql"],
        http: { allowedHosts: ["api.example.com"], credentials: [{ name: "partner-key", description: "Key.", hosts: ["api.example.com"] }] },
        migrations: ["CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL, price REAL, raw BLOB);", "CREATE INDEX notes_body ON notes (body);"],
        worker: SQL_WORKER,
      });
    const wanted = await dst.post("/test/plugins/install", { bundle: bundle({ name: "later-notes", actions: ["sql"], worker: SQL_WORKER }) });
    assert.equal(wanted.status, 202, JSON.stringify(wanted.body));
    const upgrade = await dst.post(`/test/plugins/${NOTES}/upgrade`, { bundle: notes("1.1.0") });
    assert.equal(upgrade.status, 202, JSON.stringify(upgrade.body));
    const tickets = [wanted.body.ticket.approvalId as string, upgrade.body.ticket.approvalId as string];

    const dry = await startAndDrive(dst, D, me, "/backups/dry-run", { backupId: base, key: dstKey });
    assert.equal(dry.report.canRestore, true, JSON.stringify(dry.report.checks));
    // A withdrawal written after the safety backup read its table, as a
    // Workflow step already running could (the restore mode refuses the API).
    const LATE_ID = "late-withdrawal-404";
    const hook = await dst.post("/test/backups/export-hook", {
      hooks: [
        {
          table: "contact_consents",
          sql: [`INSERT INTO contact_consents (id, contact_id, purpose, channel, basis, reason, source, recorded_by, given_at, created_at, address) VALUES ('${LATE_ID}', '${late.body.contact.id}', 'marketing', 'email', 'withdrawn', 'unsubscribed', 'core', NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'late.person@example.com')`],
        },
      ],
    });
    assert.equal(hook.status, 200, JSON.stringify(hook.body));
    const started = await D.post("/backups/restore", { backupId: base, key: dstKey, over: true }, me);
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const safety = started.body.safetyBackupId as string;
    // One pass a step in the empty and reapply stages: each resumes from
    // its cursor in the next cron step.
    assert.equal((await dst.post("/test/backups/step-passes", { n: 1 })).status, 200);
    const phases: string[] = [];
    let restoreId = "";
    try {
      for (let i = 0; i < 2000; i++) {
        const runs = (await drive(dst, { steps: 0 })).runs;
        const running = runs.find((r) => r.state === "running");
        if (!running) break;
        if (running.kind === "restore") {
          restoreId = running.id;
          phases.push((running as { phase?: string }).phase ?? "");
        }
        await drive(dst, { steps: 1 });
      }
    } finally {
      await dst.post("/test/backups/step-passes", { n: null });
    }
    assert.ok(restoreId, "the restore ran");
    const runs = (n: string) => phases.filter((p) => p === n).length;
    assert.ok(runs("empty") >= 3, `the empty stage took several steps (${phases.join(" ")})`);
    assert.ok(runs("reapply") >= 3, `the reapply stage took several steps (${phases.join(" ")})`);
    const done = await runOf(D, me, restoreId);
    assert.equal(done.state, "done", JSON.stringify(done));
    assert.equal(done.report.ok, true, JSON.stringify(done.report.differences));
    assert.deepEqual(done.report.differences, []);
    assert.equal(done.report.safetyBackup, safety);
    assert.deepEqual(
      { withdrawals: done.report.reapplied.withdrawals, withoutContact: done.report.reapplied.withoutContact, deletions: done.report.reapplied.deletions },
      { withdrawals: 1, withoutContact: 1, deletions: 1 },
      JSON.stringify(done.report.reapplied),
    );

    // The safety backup does not hold the late withdrawal; the workspace does.
    const archive = await openArchive(dst, "main", safety, dstKey);
    const inSafety = archive.plain.some((plain) => [...readRecords(plain)].some(({ header, body }) => header.s === "d1:contact_consents" && JSON.parse(Buffer.from(body).toString()).some((row: unknown[]) => row.includes(LATE_ID))));
    assert.equal(inSafety, false, "the safety backup was read before the late withdrawal");
    assert.ok(((await dst.get("/test/backups/rows/contact_consents")).body.rows as { id: string }[]).some((r) => r.id === LATE_ID));
    const consent = (await D.get(`/contacts/${late.body.contact.id}/consent`, me)).body.consent.marketing.email;
    assert.deepEqual([consent.valid, consent.status], [false, "withdrawn"]);
    assert.equal((await D.get(`/contacts/${asked.body.contact.id}`, me)).status, 404, "deleted on request stays deleted");
    assert.ok(!(((await dst.get("/test/backups/rows/backup_runs")).body.rows as { state: string; cursor: string }[]).some((r) => r.state === "done" && /"late"/.test(r.cursor))), "the late records leave the cursor");

    // The waiting install and upgrade were withdrawn, with the reason, and
    // cannot be approved.
    for (const id of tickets) {
      const t = (await dst.get(`/test/approvals/${id}`)).body;
      assert.equal(t.state, "withdrawn", JSON.stringify(t));
      assert.match(t.withdrawnReason, /replaced by a restore from a backup/);
      const approve = await dst.post(`/test/approvals/${id}/approve`, { userId: me.user.id });
      assert.equal(approve.status, 409, JSON.stringify(approve.body));
    }

    // A restore over that fails after its empty stage read such a withdrawal
    // hands it to the next restore: restoring its safety backup, which was
    // made before the withdrawal was written, puts it back.
    const LATE_ID2 = "late-withdrawal-404-b";
    const hook2 = await dst.post("/test/backups/export-hook", {
      hooks: [
        {
          table: "contact_consents",
          sql: [`INSERT INTO contact_consents (id, contact_id, purpose, channel, basis, reason, source, recorded_by, given_at, created_at, address) VALUES ('${LATE_ID2}', '${late.body.contact.id}', 'marketing', 'email', 'withdrawn', 'unsubscribed', 'core', NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'late.person@example.com')`],
        },
      ],
    });
    assert.equal(hook2.status, 200, JSON.stringify(hook2.body));
    const failing = await D.post("/backups/restore", { backupId: base, key: dstKey, over: true }, me);
    assert.equal(failing.status, 200, JSON.stringify(failing.body));
    const safety2 = failing.body.safetyBackupId as string;
    let failingRun: { id: string; kind: string; state: string } | undefined;
    for (let i = 0; i < 500 && !failingRun; i++) {
      const running = (await drive(dst, { steps: 0 })).runs.find((r) => r.state === "running");
      assert.ok(running, "a run is going");
      if (running.kind === "restore") failingRun = running;
      else await drive(dst, { steps: 1 });
    }
    assert.ok(failingRun);
    await drive(dst, { interruptEachPart: true, steps: 1 });
    assert.equal((await runOf(D, me, failingRun.id)).stage, "load");
    await dst.post("/test/backups/fail-next", { message: "the storage went away mid-load" });
    await drive(dst, { steps: 1 });
    await dst.post("/test/backups/fail-next", { message: null });
    assert.equal((await runOf(D, me, failingRun.id)).state, "failed");
    assert.ok(!((await dst.get("/test/backups/rows/contact_consents")).body.rows as { id: string }[]).some((r) => r.id === LATE_ID2), "emptied");
    const archive2 = await openArchive(dst, "main", safety2, dstKey);
    assert.equal(
      archive2.plain.some((plain) => [...readRecords(plain)].some(({ header, body }) => header.s === "d1:contact_consents" && JSON.parse(Buffer.from(body).toString()).some((row: unknown[]) => row.includes(LATE_ID2)))),
      false,
      "only the failed run holds the late withdrawal",
    );
    const dryUndo = await startAndDrive(dst, D, me, "/backups/dry-run", { backupId: safety2, key: dstKey });
    assert.equal(dryUndo.report.canRestore, true, JSON.stringify(dryUndo.report.checks));
    const undo = await D.post("/backups/restore", { backupId: safety2, key: dstKey, over: true }, me);
    assert.equal(undo.status, 200, JSON.stringify(undo.body));
    // Issue #422: the withdrawal taken over from the failed run is kept
    // whatever the cap on those recorded during this safety backup (none
    // here): with a cap of 0, the restore is not refused.
    assert.equal((await dst.post("/test/backups/late-max", { n: 0 })).status, 200);
    try {
      await drive(dst);
    } finally {
      await dst.post("/test/backups/late-max", { n: null });
    }
    const undone = (await drive(dst, { steps: 0 })).runs.find((r) => r.kind === "restore")!;
    const undoReport = (await runOf(D, me, undone.id)).report;
    assert.equal(undoReport.ok, true, JSON.stringify(undoReport.differences));
    assert.ok(undoReport.reapplied.withdrawals >= 1, JSON.stringify(undoReport.reapplied));
    assert.ok(((await dst.get("/test/backups/rows/contact_consents")).body.rows as { id: string }[]).some((r) => r.id === LATE_ID2), "the late withdrawal is back");
    const consent2 = (await D.get(`/contacts/${late.body.contact.id}/consent`, me)).body.consent.marketing.email;
    assert.deepEqual([consent2.valid, consent2.status], [false, "withdrawn"]);
    const cursors = async () => ((await dst.get("/test/backups/rows/backup_runs")).body.rows as { id: string; kind: string; state: string; cursor: string; error: string | null }[]);
    assert.deepEqual((await cursors()).filter((r) => /"late"/.test(r.cursor)).map((r) => r.id), [], "no run keeps the late withdrawals once a restore finished");
    const lateRow = (id: string) => `INSERT INTO contact_consents (id, contact_id, purpose, channel, basis, reason, source, recorded_by, given_at, created_at, address) VALUES ('${id}', '${late.body.contact.id}', 'marketing', 'email', 'withdrawn', 'unsubscribed', 'core', NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'late.person@example.com')`;
    const reachRestore = async () => {
      for (let i = 0; i < 500; i++) {
        const running = (await drive(dst, { steps: 0 })).runs.find((r) => r.state === "running");
        assert.ok(running, "a run is going");
        if (running.kind === "restore") return running;
        await drive(dst, { steps: 1 });
      }
      throw new Error("no restore started");
    };

    // More withdrawals during the safety backup than a restore keeps apart:
    // refused before anything is removed, and not an unfinished restore.
    const LATE_ID3 = "late-withdrawal-404-c";
    assert.equal((await dst.post("/test/backups/late-max", { n: 0 })).status, 200);
    try {
      assert.equal((await dst.post("/test/backups/export-hook", { hooks: [{ table: "contact_consents", sql: [lateRow(LATE_ID3)] }] })).status, 200);
      const capped = await D.post("/backups/restore", { backupId: base, key: dstKey, over: true }, me);
      assert.equal(capped.status, 200, JSON.stringify(capped.body));
      const cappedRun = await reachRestore();
      await drive(dst);
      const view = await runOf(D, me, cappedRun.id);
      assert.equal(view.state, "failed", JSON.stringify(view));
      assert.match(view.error, /withdrawals of consent were recorded here while the safety backup was being made.*so nothing was removed/);
      assert.equal(view.safetyBackup, null, "not a restore to undo");
    } finally {
      await dst.post("/test/backups/late-max", { n: null });
    }
    assert.equal((await D.get(`/contacts/${late.body.contact.id}`, me)).status, 200, "nothing removed");
    assert.ok(((await dst.get("/test/backups/rows/contact_consents")).body.rows as { id: string }[]).some((r) => r.id === LATE_ID3));
    assert.ok(!(await cursors()).some((r) => /"late"/.test(r.cursor)), "the refused run keeps none of the rows");
    const dryAfterCap = await startAndDrive(dst, D, me, "/backups/dry-run", { backupId: base, key: dstKey });
    assert.equal(dryAfterCap.report.checks.find((c: { name: string }) => c.name === "pending").ok, true, "other restores are not held back");

    // A failed restore over holds a late withdrawal in its cursor; the
    // contact's deletion on request scrubs it there.
    const LATE_ID4 = "late-withdrawal-404-d";
    assert.equal((await dst.post("/test/backups/export-hook", { hooks: [{ table: "contact_consents", sql: [lateRow(LATE_ID4)] }] })).status, 200);
    const held = await D.post("/backups/restore", { backupId: base, key: dstKey, over: true }, me);
    assert.equal(held.status, 200, JSON.stringify(held.body));
    const heldRun = await reachRestore();
    assert.equal((await dst.post("/test/backups/step-passes", { n: 1 })).status, 200);
    try {
      await drive(dst, { steps: 1 });
    } finally {
      await dst.post("/test/backups/step-passes", { n: null });
    }
    const heldCursor = (await cursors()).find((r) => r.id === heldRun.id)!.cursor;
    assert.ok(heldCursor.includes(LATE_ID4) && heldCursor.includes("late.person@example.com"), "the empty stage read the late withdrawal");
    await dst.post("/test/backups/fail-next", { message: "the storage went away" });
    await drive(dst, { steps: 1 });
    await dst.post("/test/backups/fail-next", { message: null });
    assert.equal((await runOf(D, me, heldRun.id)).state, "failed");
    // Issue #499: the rows carried from failed restores have a byte ceiling
    // (0 here). Restore anyway of another backup is refused before anything
    // is removed, names the safety backup to restore first and drops no row;
    // that safety backup's own restore is not held to it and finishes.
    const heldSafety = held.body.safetyBackupId as string;
    assert.equal((await dst.post("/test/backups/late-hard", { n: 0 })).status, 200);
    try {
      const anyway = await D.post("/backups/restore", { backupId: base, key: dstKey, over: true, anyway: true }, me);
      assert.equal(anyway.status, 200, JSON.stringify(anyway.body));
      const anywayRun = await reachRestore();
      await drive(dst);
      const anywayView = await runOf(D, me, anywayRun.id);
      assert.equal(anywayView.state, "failed", JSON.stringify(anywayView));
      assert.match(anywayView.error, /that did not finish are more than a restore keeps apart, so nothing was removed\. Restore its safety backup /);
      assert.ok(String(anywayView.error).includes(heldSafety), anywayView.error);
      assert.equal(anywayView.safetyBackup, null, "not a restore to undo");
      assert.equal((await D.get(`/contacts/${late.body.contact.id}`, me)).status, 200, "nothing removed");
      assert.ok((await cursors()).find((r) => r.id === heldRun.id)!.cursor.includes(LATE_ID4), "no row was dropped");
      const dryHeld = await startAndDrive(dst, D, me, "/backups/dry-run", { backupId: heldSafety, key: dstKey });
      assert.equal(dryHeld.report.canRestore, true, JSON.stringify(dryHeld.report.checks));
      const own = await D.post("/backups/restore", { backupId: heldSafety, key: dstKey, over: true }, me);
      assert.equal(own.status, 200, JSON.stringify(own.body));
      const ownRun = await reachRestore();
      await drive(dst);
      const ownView = await runOf(D, me, ownRun.id);
      assert.equal(ownView.state, "done", JSON.stringify(ownView));
    } finally {
      await dst.post("/test/backups/late-hard", { n: null });
    }
    assert.equal((await D.get(`/contacts/${late.body.contact.id}`, me)).status, 200);
    assert.equal((await D.post(`/contacts/${late.body.contact.id}/delete`, {}, me)).status, 200);
    for (const r of await cursors()) {
      assert.ok(!JSON.stringify(r).includes("late.person@example.com"), `run ${r.id} keeps the deleted person's address`);
      assert.ok(!r.cursor.includes(late.body.contact.id), `run ${r.id} keeps the deleted person's id`);
    }
  });
});

// A destination whose list writes first: the check must refuse the PUT.
const WRITER_WORKER = `
const BASE = "__BASE__";
export default {
  actions: { async sql() { return { ok: true, value: null }; } },
  backup: {
    async put() {},
    async get() { return null; },
    async list(i: any, ctx: any) {
      await ctx.env.HTTP.transfer({ url: BASE + encodeURIComponent(i.target + "/probe"), method: "PUT", body: "x" });
      return [];
    },
    async delete() {},
  },
};
`;

const GOT_TABLE = "CREATE TABLE got (name TEXT NOT NULL, size INTEGER NOT NULL, type TEXT NOT NULL, origin TEXT, env TEXT)";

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
      ctx.sql.exec("INSERT INTO got (name, size, type, origin, env) VALUES (?, ?, ?, ?, ?)", i.name, i.data.length, Object.prototype.toString.call(i.data), ctx.origin, Object.keys(ctx.env).sort().join(","));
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
