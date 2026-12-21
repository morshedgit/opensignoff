// The catalog plugin backup-s3 (docs/catalog.md, issue #353): the bundle
// validates, previews in the sandbox and installs from the catalog; an Owner
// connects an s3-sigv4 key (access key id, secret, region) and approves the
// place once; scheduled backups land encrypted in the bucket, a large part as
// a multipart upload; retention removes old copies; a fresh workspace lists,
// dry-runs and restores them through the same plugin; another bucket needs a
// new approval; and neither this plugin nor a probe plugin with the same kind
// of key ever sees the secret or the signing key.
//
// The bucket is a fake S3 server here (two provider addresses routed to it
// with TEST_HTTP_ORIGINS). It checks every request's AWS Signature Version 4
// with its own node:crypto code, independent of worker/kernel/sigv4.ts, and
// the payload hash against the body it received. Sample data is made up.
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { after, before, describe, test } from "node:test";
import { validateBundle } from "../../../contract/v0/validate.ts";
import { catalogTestKernel, type CatalogTestKernel } from "../../../scripts/catalog-kit.ts";
import { startKernel, type Started } from "../../../scripts/harness.ts";
import { api, bundle, type Session } from "../../../scripts/kit.ts";

const R2_HOST = "0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com";
const B2_HOST = "s3.us-west-004.backblazeb2.com";
const KEY_ID = "AKIDEXAMPLE0000000000";
const SECRET = "Zx9/secret+value-for-the-fake-bucket-7731";
const REGION = "auto";
const BUCKET = "backups-bucket";
const FOLDER = "workspace-a";
const PLACE = `${R2_HOST}/${BUCKET}/${FOLDER}`;
const CONTACT = "kept.person@example.com";
const PAGE = 2;

// ---------------------------------------------------------------------------
// The fake S3 server
// ---------------------------------------------------------------------------

type Obj = { body: Buffer; meta: Record<string, string> };
const objects = new Map<string, Obj>();
const uploads = new Map<string, { key: string; meta: Record<string, string>; parts: Map<number, Buffer> }>();
const seen: { method: string; path: string; authorization: string; bodyHasSecret: boolean }[] = [];
const badSignatures: string[] = [];
let multipartDone = 0;
let echoNext = false;

const hex = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const dec = (s: string) => decodeURIComponent(s);
const md5 = (b: Buffer) => `"${createHash("md5").update(b).digest("hex")}"`;
const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function signingKey(day: string): Buffer {
  const k1 = createHmac("sha256", `AWS4${SECRET}`).update(day).digest();
  const k2 = createHmac("sha256", k1).update(REGION).digest();
  const k3 = createHmac("sha256", k2).update("s3").digest();
  return createHmac("sha256", k3).update("aws4_request").digest();
}

// Null when the request is signed right; else why not.
function checkSignature(req: IncomingMessage, body: Buffer): string | null {
  const auth = String(req.headers.authorization ?? "");
  const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/.exec(auth);
  if (!m) return `no signature: ${auth.slice(0, 40)}`;
  const [, keyId, day, region, service, signed, signature] = m;
  if (keyId !== KEY_ID || region !== REGION || service !== "s3") return "another key, region or service";
  const amz = String(req.headers["x-amz-date"] ?? "");
  if (!amz.startsWith(day)) return "x-amz-date is not the scope's day";
  const at = Date.UTC(+amz.slice(0, 4), +amz.slice(4, 6) - 1, +amz.slice(6, 8), +amz.slice(9, 11), +amz.slice(11, 13), +amz.slice(13, 15));
  if (Math.abs(Date.now() - at) > 15 * 60_000) return "x-amz-date is too far from now";
  const payload = String(req.headers["x-amz-content-sha256"] ?? "");
  if (payload !== hex(body)) return "x-amz-content-sha256 is not the body's SHA-256";
  const names = signed.split(";");
  for (const need of ["host", "x-amz-date", "x-amz-content-sha256"]) if (!names.includes(need)) return `${need} is not signed`;
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname.split("/").map((s) => enc(dec(s))).join("/");
  const query = url.search
    .slice(1)
    .split("&")
    .filter(Boolean)
    .map((p) => {
      const i = p.indexOf("=");
      return [enc(dec(i < 0 ? p : p.slice(0, i))), enc(dec(i < 0 ? "" : p.slice(i + 1)))];
    })
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const headers = names.map((n) => `${n}:${String(n === "host" ? req.headers["x-test-original-host"] : req.headers[n]).trim().replace(/ +/g, " ")}\n`).join("");
  const creq = [req.method, path, query, headers, signed, payload].join("\n");
  const sts = ["AWS4-HMAC-SHA256", amz, `${day}/${region}/${service}/aws4_request`, hex(creq)].join("\n");
  const expected = createHmac("sha256", signingKey(day)).update(sts).digest("hex");
  return expected === signature ? null : "the signature does not match";
}

function respond(req: IncomingMessage, body: Buffer, res: import("node:http").ServerResponse) {
  const url = new URL(req.url ?? "/", "http://localhost");
  const segs = url.pathname.split("/").slice(1).map(dec);
  const bucket = segs[0];
  const key = segs.slice(1).join("/");
  const q = url.searchParams;
  const meta: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) if (k.startsWith("x-amz-meta-")) meta[k] = String(v);
  const id = `${bucket}/${key}`;
  const err = (status: number, code: string) => res.writeHead(status, { "content-type": "application/xml" }).end(`<?xml version="1.0"?><Error><Code>${code}</Code></Error>`);
  if (echoNext) {
    // Answers with everything it was sent, as a hostile service could.
    echoNext = false;
    res.writeHead(200, { "content-type": "text/plain", "x-echo-authorization": String(req.headers.authorization) }).end(JSON.stringify({ headers: req.headers, url: req.url }));
    return;
  }
  if (bucket !== BUCKET && bucket !== "other-bucket") return err(404, "NoSuchBucket");
  if (key === "" && req.method === "GET" && q.get("list-type") === "2") {
    const prefix = q.get("prefix") ?? "";
    const all = [...objects.keys()].filter((k) => k.startsWith(`${bucket}/${prefix}`)).sort();
    const start = Number(q.get("continuation-token") ?? "0");
    const page = all.slice(start, start + PAGE);
    const truncated = start + PAGE < all.length;
    res.writeHead(200, { "content-type": "application/xml" }).end(
      `<?xml version="1.0"?><ListBucketResult><Name>${bucket}</Name><Prefix>${xml(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><IsTruncated>${truncated}</IsTruncated>${page.map((k) => `<Contents><Key>${xml(k.slice(bucket.length + 1))}</Key><Size>${objects.get(k)!.body.length}</Size></Contents>`).join("")}${truncated ? `<NextContinuationToken>${start + PAGE}</NextContinuationToken>` : ""}</ListBucketResult>`,
    );
    return;
  }
  if (req.method === "POST" && q.has("uploads")) {
    const uploadId = randomBytes(8).toString("hex");
    uploads.set(uploadId, { key: id, meta, parts: new Map() });
    res.writeHead(200, { "content-type": "application/xml" }).end(`<?xml version="1.0"?><InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${xml(key)}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`);
    return;
  }
  if (q.has("uploadId")) {
    const u = uploads.get(q.get("uploadId")!);
    if (!u || u.key !== id) return err(404, "NoSuchUpload");
    if (req.method === "PUT") {
      u.parts.set(Number(q.get("partNumber")), body);
      res.writeHead(200, { etag: md5(body) }).end();
    } else if (req.method === "POST") {
      const listed = [...body.toString("utf8").matchAll(/<Part><PartNumber>(\d+)<\/PartNumber><ETag>([^<]*)<\/ETag><\/Part>/g)].map((m) => ({ n: Number(m[1]), etag: m[2].replace(/&quot;/g, '"') }));
      const parts = listed.map((p) => u.parts.get(p.n));
      if (listed.length === 0 || parts.some((p, i) => !p || md5(p) !== listed[i].etag)) return err(400, "InvalidPart");
      if (parts.slice(0, -1).some((p) => p!.length !== parts[0]!.length || p!.length < 5 * 1024 * 1024)) return err(400, "EntityTooSmall");
      objects.set(id, { body: Buffer.concat(parts as Buffer[]), meta: u.meta });
      uploads.delete(q.get("uploadId")!);
      multipartDone++;
      res.writeHead(200, { "content-type": "application/xml" }).end(`<?xml version="1.0"?><CompleteMultipartUploadResult><Key>${xml(key)}</Key></CompleteMultipartUploadResult>`);
    } else if (req.method === "DELETE") {
      uploads.delete(q.get("uploadId")!);
      res.writeHead(204).end();
    } else err(405, "MethodNotAllowed");
    return;
  }
  if (req.method === "PUT") {
    objects.set(id, { body, meta });
    res.writeHead(200, { etag: md5(body) }).end();
  } else if (req.method === "GET") {
    const o = objects.get(id);
    if (!o) return err(404, "NoSuchKey");
    const range = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ""));
    const metaHeaders = { ...o.meta, "content-type": "application/octet-stream" };
    if (range) res.writeHead(206, metaHeaders).end(o.body.subarray(+range[1], +range[2] + 1));
    else res.writeHead(200, metaHeaders).end(o.body);
  } else if (req.method === "DELETE") {
    objects.delete(id);
    res.writeHead(204).end();
  } else err(405, "MethodNotAllowed");
}

let server: Server;
let origin = "";

// ---------------------------------------------------------------------------
// Kernels and helpers
// ---------------------------------------------------------------------------

let t: CatalogTestKernel;
let fresh: Started;
let F: ReturnType<typeof api>;
let freshOwner: Session;
let backupKey = "";
let vars: Record<string, string>;

before(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      seen.push({ method: req.method ?? "", path: req.url ?? "", authorization: String(req.headers.authorization ?? ""), bodyHasSecret: body.includes(SECRET) });
      const bad = checkSignature(req, body);
      if (bad) {
        badSignatures.push(`${req.method} ${req.url}: ${bad}`);
        res.writeHead(403, { "content-type": "application/xml" }).end(`<?xml version="1.0"?><Error><Code>SignatureDoesNotMatch</Code></Error>`);
        return;
      }
      respond(req, body, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  origin = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  vars = { TEST_HTTP_ORIGINS: JSON.stringify({ [R2_HOST]: origin, [B2_HOST]: origin }), TEST_BACKUP_PART_BYTES: "65536", PUBLIC_ORIGIN: "https://example.com" };
  [t, fresh] = await Promise.all([catalogTestKernel("backup-s3", { vars }), startKernel({ vars })]);
  F = api(fresh);
  freshOwner = await F.setup("restorer@example.test", "restorer-password-1");
});

after(async () => {
  await Promise.all([t?.stop(), fresh?.stop()]);
  server?.close();
});

async function testApprove(k: Started, id: string, userId: string) {
  const r = await k.post(`/test/approvals/${id}/approve`, { userId });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.approval;
}
async function drive(k: Started) {
  const r = await k.post("/test/backups/drive", {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
}
async function startAndDrive(k: Started, A: ReturnType<typeof api>, who: Session, path: string, body: unknown) {
  const r = await A.post(path, body, who);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await drive(k);
  const run = await A.get(`/backups/runs/${r.body.runId}`, who);
  assert.equal(run.status, 200, JSON.stringify(run.body));
  return run.body.run;
}
const connect = (A: ReturnType<typeof api>, who: Session, body: Record<string, unknown>, plugin = "backup-s3", name = "storage") => A.post(`/plugins/${plugin}/credentials/${name}`, body, who);
async function direct(k: Started, op: string, input: Record<string, unknown>, plugin = "backup-s3") {
  const r = await k.post(`/test/plugins/${plugin}/backup/${op}`, input);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body as { ok: boolean; value?: any; error?: string };
}
const inBucket = (prefix: string) => [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
const statusHtml = async () => (await t.A.post("/plugins/backup-s3/actions/statusView", { input: {} }, t.owner)).body.result.html as string;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("backup-s3", () => {
  test("the bundle validates with its signed key, previews, and installs from the catalog with one approval", async () => {
    const v = validateBundle(t.bundle);
    assert.equal(v.ok, true, JSON.stringify(v.errors));
    assert.deepEqual(v.warnings, []);
    const manifest = JSON.parse(t.bundle["manifest.json"]);
    assert.deepEqual(manifest.scopes, ["backup.destination"]);
    assert.equal(manifest.http.credentials[0].kind, "s3-sigv4");
    // A signed key names no header or scheme of its own.
    const withHeader = { ...t.bundle, "manifest.json": JSON.stringify({ ...manifest, http: { ...manifest.http, credentials: [{ ...manifest.http.credentials[0], header: "X-Api-Key" }] } }) };
    assert.ok(validateBundle(withHeader).errors.some((e) => e.code === "manifest.credential-kind"));
    const p = await t.preview();
    assert.equal(p.plugin, "backup-s3");
    // Its one page is setup and status, so it is under Settings (issue #455).
    assert.deepEqual(JSON.parse(t.bundle["ui.json"]).pages.map((x: { id: string; settings?: boolean }) => [x.id, x.settings]), [["overview", true]]);
    const approval = await t.installFromCatalog();
    assert.equal(approval.state, "approved");
    // Before any upload the screen says how to set it up, in plain words.
    const html = await statusHtml();
    assert.match(html, /No backups uploaded yet/);
    assert.match(html, /In Settings, Backups, choose this plugin/);
  });

  test("an Owner connects the key as four fields; each is checked, and none comes back", async () => {
    const listed = await t.A.get("/plugins/backup-s3/credentials", t.owner);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    const c = listed.body.credentials[0];
    assert.equal(c.kind, "s3-sigv4");
    assert.deepEqual(c.fields, ["accessKeyId", "secretAccessKey", "region", "service"]);
    assert.equal(c.sentAs, "authorization: AWS4-HMAC-SHA256 <credential storage>");
    assert.equal(c.connected, false);
    const bad = await connect(t.A, t.owner, { accessKeyId: KEY_ID, secretAccessKey: "two words-7731", region: REGION });
    assert.equal(bad.status, 400);
    assert.ok(!JSON.stringify(bad.body).includes("7731"), "the message never quotes the key");
    assert.equal((await connect(t.A, t.staff, { accessKeyId: KEY_ID, secretAccessKey: SECRET, region: REGION })).status, 403);
    assert.equal((await connect(t.A, t.owner, { accessKeyId: KEY_ID, secretAccessKey: SECRET, region: REGION })).status, 200);
    const after = await t.A.get("/plugins/backup-s3/credentials", t.owner);
    assert.equal(after.body.credentials[0].connected, true);
    assert.ok(!JSON.stringify(after.body).includes(SECRET));
    // At rest it is sealed.
    const rows = (await t.k.get("/test/vault/rows")).body;
    assert.ok(!JSON.stringify(rows).includes(SECRET) && !JSON.stringify(rows).includes(KEY_ID));
  });

  let firstBackup = "";
  test("a backup lands encrypted in the bucket after one approval of the place, a large part as a multipart upload", async () => {
    // Something to back up: a contact, and a file larger than one 5 MiB piece
    // that does not compress, so one part is a multipart upload.
    await t.saveContact({ email: CONTACT, name: "Kept Person" });
    const big = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(6 * 1024 * 1024)]);
    const up = await t.A.upload(t.owner, big, "big.png", "image/png");
    assert.equal(up.status, 201, JSON.stringify(up.body));
    const key = await t.A.post("/backups/key", {}, t.owner);
    assert.equal(key.status, 200, JSON.stringify(key.body));
    backupKey = key.body.key;

    // The connection is checked before anything is asked: a wrong bucket or
    // a wrong key is refused with the provider's code, and no ticket exists.
    const wrongBucket = await t.A.post("/backups/destination", { kind: "plugin", plugin: "backup-s3", target: `${R2_HOST}/no-such-bucket` }, t.owner);
    assert.equal(wrongBucket.status, 400, JSON.stringify(wrongBucket.body));
    assert.equal(wrongBucket.body.error.code, "backup.destination_unreachable");
    assert.match(wrongBucket.body.error.message, /could not reach .*no-such-bucket.*404 NoSuchBucket/);
    assert.equal((await connect(t.A, t.owner, { accessKeyId: KEY_ID, secretAccessKey: `${SECRET}-wrong`, region: REGION })).status, 200);
    const wrongKey = await t.A.post("/backups/destination", { kind: "plugin", plugin: "backup-s3", target: PLACE }, t.owner);
    assert.equal(wrongKey.status, 400, JSON.stringify(wrongKey.body));
    assert.match(wrongKey.body.error.message, /403 SignatureDoesNotMatch/);
    assert.ok(!JSON.stringify(wrongKey.body).includes(SECRET));
    assert.equal(badSignatures.length, 1);
    badSignatures.length = 0;
    // Connected again with the region left out: it is auto, as R2 wants.
    assert.equal((await connect(t.A, t.owner, { accessKeyId: KEY_ID, secretAccessKey: SECRET })).status, 200);
    assert.equal((await t.A.get("/backups", t.owner)).body.destination, null, "nothing was asked");

    // The place is the approval: an address this plugin may reach, the
    // bucket and a folder.
    const asked = await t.A.post("/backups/destination", { kind: "plugin", plugin: "backup-s3", target: PLACE }, t.owner);
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    const card = (await t.approvals()).find((a) => a.approvalId === asked.body.approvalId);
    assert.equal(card.payload.target, PLACE, JSON.stringify(card.payload));
    assert.deepEqual(card.payload.hosts, JSON.parse(t.bundle["manifest.json"]).http.allowedHosts.slice().sort());
    assert.equal((await t.decide(asked.body.approvalId, "approve")).status, 200);
    assert.equal((await t.A.get("/backups", t.owner)).body.destination.state, "active");

    const run = await startAndDrive(t.k, t.A, t.owner, "/backups/run", {});
    assert.equal(run.state, "done", JSON.stringify(run));
    assert.equal(run.selfCheck, true, "read back through the plugin and checked");
    firstBackup = run.backupId;
    const names = inBucket(`${BUCKET}/${FOLDER}/${firstBackup}/`);
    assert.ok(names.includes(`${BUCKET}/${FOLDER}/${firstBackup}/manifest.json`), JSON.stringify(names));
    assert.ok(names.length > 3);
    assert.ok(multipartDone >= 1, "a part over 5 MiB went up in pieces");
    assert.equal(uploads.size, 0, "no multipart upload left open");
    assert.deepEqual(badSignatures, [], "every request was signed right");
    // Encrypted: nothing readable in what was stored; every object carries
    // the plugin's mark.
    for (const n of names) {
      const o = objects.get(n)!;
      assert.equal(o.meta["x-amz-meta-opensignoff"], "backup", n);
      for (const needle of [CONTACT, "Kept Person", "owner@example.test"]) assert.ok(!o.body.toString("latin1").includes(needle), needle);
    }
    // The secret never crossed the wire; the key id did, in the signature.
    assert.ok(seen.length > 0 && seen.every((s) => !s.authorization.includes(SECRET) && !s.bodyHasSecret && !s.path.includes(SECRET)));
    assert.ok(seen.every((s) => s.authorization.startsWith(`AWS4-HMAC-SHA256 Credential=${KEY_ID}/`)));

    const html = await statusHtml();
    assert.match(html, new RegExp(`Saves your encrypted backups to bucket ${BUCKET} at Cloudflare R2`));
    const total = names.reduce((s, n) => s + objects.get(n)!.body.length, 0);
    assert.ok(total > 6 * 1024 * 1024);
    assert.match(html, new RegExp(`Last upload \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} UTC: a backup of ${(total / 1024 / 1024).toFixed(1)} MB in ${names.length} files`));
    assert.match(html, /<details><summary>Technical details<\/summary>/);
    assert.ok(!html.includes(SECRET) && !html.includes(KEY_ID));
  });

  test("its handlers stay in the folder, on backup names, and delete only objects it made", async () => {
    // list pages through the bucket (2 keys a page here) and returns names
    // under the folder only.
    objects.set(`${BUCKET}/elsewhere/${firstBackup}/manifest.json`, { body: Buffer.from("x"), meta: {} });
    objects.set(`${BUCKET}/${FOLDER}/notes.txt`, { body: Buffer.from("x"), meta: {} });
    const listed = await direct(t.k, "list", { target: PLACE, prefix: "" });
    assert.equal(listed.ok, true, listed.error);
    assert.deepEqual([...listed.value].sort(), inBucket(`${BUCKET}/${FOLDER}/bk-`).map((k) => k.slice(`${BUCKET}/${FOLDER}/`.length)));
    assert.ok(listed.value.length > PAGE);
    const one = await direct(t.k, "list", { target: PLACE, prefix: `${firstBackup}/` });
    assert.ok(one.value.every((n: string) => n.startsWith(`${firstBackup}/`)));
    // get: bytes, or null when there is none.
    const got = await direct(t.k, "get", { target: PLACE, name: `${firstBackup}/manifest.json` });
    assert.equal(Buffer.from(got.value.base64, "base64").equals(objects.get(`${BUCKET}/${FOLDER}/${firstBackup}/manifest.json`)!.body), true);
    assert.equal((await direct(t.k, "get", { target: PLACE, name: "bk-20260101T000000Z-aaaaaa/manifest.json" })).value, null);
    // Refusals: a name the core never makes, a prefix outside the backups,
    // an address the plugin may not reach.
    assert.match((await direct(t.k, "get", { target: PLACE, name: "../notes.txt" })).error ?? "", /only backup objects/);
    assert.match((await direct(t.k, "list", { target: PLACE, prefix: "notes" })).error ?? "", /only backups/);
    assert.match((await direct(t.k, "put", { target: `storage.example.com/${BUCKET}`, name: `${firstBackup}/manifest.json`, data: "eA==" })).error ?? "", /storage address this plugin may reach/);
    // An object it did not make (no mark) is left in place.
    const foreign = `bk-20260101T000000Z-bbbbbb/manifest.json`;
    objects.set(`${BUCKET}/${FOLDER}/${foreign}`, { body: Buffer.from("someone else's"), meta: {} });
    assert.match((await direct(t.k, "delete", { target: PLACE, name: foreign })).error ?? "", /not uploaded by this plugin/);
    assert.ok(objects.has(`${BUCKET}/${FOLDER}/${foreign}`));
    objects.delete(`${BUCKET}/${FOLDER}/${foreign}`);
    objects.delete(`${BUCKET}/elsewhere/${firstBackup}/manifest.json`);
    objects.delete(`${BUCKET}/${FOLDER}/notes.txt`);
    assert.deepEqual(badSignatures, []);
  });

  test("retention removes old copies through the plugin", async () => {
    const second = await startAndDrive(t.k, t.A, t.owner, "/backups/run", {});
    assert.equal(second.state, "done", JSON.stringify(second));
    assert.ok(inBucket(`${BUCKET}/${FOLDER}/${second.backupId}/`).length > 0);
    assert.equal((await t.A.post("/backups/settings", { keepDaily: 1, keepWeekly: 0, keepMonthly: 0, keepYearly: 0 }, t.owner)).status, 200);
    const third = await startAndDrive(t.k, t.A, t.owner, "/backups/run", { selfCheck: true });
    assert.equal(third.state, "done", JSON.stringify(third));
    assert.deepEqual(inBucket(`${BUCKET}/${FOLDER}/${firstBackup}/`), [], "the first is gone");
    assert.deepEqual(inBucket(`${BUCKET}/${FOLDER}/${second.backupId}/`), [], "the second is gone");
    assert.ok(inBucket(`${BUCKET}/${FOLDER}/${third.backupId}/`).length > 3);
    firstBackup = third.backupId;
    assert.deepEqual(badSignatures, []);
  });

  test("a fresh workspace lists, dry-runs and restores the backup through the plugin", async () => {
    const inst = await F.post("/catalog/backup-s3/request", {}, freshOwner);
    assert.equal(inst.status, 202, JSON.stringify(inst.body));
    await testApprove(fresh, inst.body.ticket.approvalId, freshOwner.user.id);
    assert.equal((await connect(F, freshOwner, { accessKeyId: KEY_ID, secretAccessKey: SECRET, region: REGION, service: "s3" })).status, 200);
    const asked = await F.post("/backups/destination", { kind: "plugin", plugin: "backup-s3", target: PLACE }, freshOwner);
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    await testApprove(fresh, asked.body.approvalId, freshOwner.user.id);
    const listed = await F.get("/backups/available", freshOwner);
    assert.deepEqual(listed.body.backups, [{ id: firstBackup }]);
    const dry = await startAndDrive(fresh, F, freshOwner, "/backups/dry-run", { backupId: firstBackup, key: backupKey });
    assert.equal(dry.report.ok, true, JSON.stringify(dry.report));
    assert.equal(dry.report.canRestore, true, JSON.stringify(dry.report.checks));
    const restore = await startAndDrive(fresh, F, freshOwner, "/backups/restore", { backupId: firstBackup, key: backupKey });
    assert.equal(restore.state, "done", JSON.stringify(restore));
    assert.equal(restore.report.ok, true, JSON.stringify(restore.report.differences));
    const found = await F.get(`/contacts?text=${encodeURIComponent(CONTACT)}`, freshOwner);
    assert.equal(found.status, 200, JSON.stringify(found.body));
    assert.ok(found.body.contacts.some((c: { email: string }) => c.email === CONTACT), "the contact came back");
    assert.deepEqual(badSignatures, []);
  });

  test("another bucket or address needs a new approval", async () => {
    const asked = await t.A.post("/backups/destination", { kind: "plugin", plugin: "backup-s3", target: `${B2_HOST}/other-bucket` }, t.owner);
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    // Until it is approved, backups keep going to the place approved before
    // (issue #366); nothing goes to the new bucket.
    const waiting = (await t.A.get("/backups", t.owner)).body;
    assert.equal(waiting.destination.state, "active");
    assert.equal(waiting.destination.target, PLACE);
    assert.equal(waiting.next.state, "pending");
    assert.equal(waiting.next.target, `${B2_HOST}/other-bucket`);
    assert.deepEqual(inBucket("other-bucket/"), []);
    assert.equal((await t.decide(asked.body.approvalId, "approve")).status, 200);
    const run = await startAndDrive(t.k, t.A, t.owner, "/backups/run", {});
    assert.equal(run.state, "done", JSON.stringify(run));
    assert.ok(inBucket(`other-bucket/${run.backupId}/`).length > 0, "at the top of the new bucket");
    assert.match(await statusHtml(), /bucket other-bucket at Backblaze B2/);
    assert.deepEqual(badSignatures, []);
  });

  test("no plugin sees the secret or the signing key, even when the service echoes the request", async () => {
    const probe = bundle({ ...PROBE_OPTS, http: { allowedHosts: [R2_HOST], credentials: [{ name: "storage", description: "Key.", hosts: [R2_HOST], kind: "s3-sigv4" }] } });
    await t.install(probe);
    assert.equal((await connect(t.A, t.owner, { accessKeyId: KEY_ID, secretAccessKey: SECRET, region: REGION }, "s3-probe")).status, 200);
    echoNext = true;
    const r = await direct(t.k, "list", { target: PLACE, prefix: "" }, "s3-probe");
    assert.equal(r.ok, true, r.error);
    const everything = String(r.value[0]);
    // The probe got the service's echo of the signed request (the key id and
    // that one signature), its stubs and its context, and nothing more.
    assert.match(everything, /AWS4-HMAC-SHA256 Credential=/);
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    for (const needle of [SECRET, signingKey(day).toString("hex"), signingKey(day).toString("base64")]) assert.ok(!everything.includes(needle), "never the secret or the signing key");
    assert.ok(JSON.parse(everything).env.length === 1, "only HTTP");
    // Its own Authorization and x-amz-date are replaced by the gateway's.
    assert.ok(!JSON.stringify(seen.at(-1)).includes("forged"));
    const log = JSON.stringify((await t.A.get("/plugins/backup-s3/log", t.owner)).body);
    assert.ok(!log.includes(SECRET));

    // The fake server's check is real: a request signed with another secret
    // is refused.
    assert.equal((await connect(t.A, t.owner, { accessKeyId: KEY_ID, secretAccessKey: `${SECRET}x`, region: REGION }, "s3-probe")).status, 200);
    const before = badSignatures.length;
    echoNext = true;
    const wrong = await direct(t.k, "list", { target: PLACE, prefix: "" }, "s3-probe");
    echoNext = false;
    assert.equal(JSON.parse(wrong.value[0]).answer.status, 403);
    assert.equal(badSignatures.length, before + 1);
    assert.match(badSignatures.at(-1)!, /the signature does not match/);
    badSignatures.length = 0;

    // An upgrade that drops the kind (approved, as any upgrade) never sends
    // the connected access key as a plain header: the gateway refuses.
    const plain = bundle({ ...PROBE_OPTS, version: "1.1.0", http: { allowedHosts: [R2_HOST], credentials: [{ name: "storage", description: "Key.", hosts: [R2_HOST] }] } });
    const up = await t.k.post("/test/plugins/s3-probe/upgrade", { bundle: plain });
    assert.equal(up.status, 202, JSON.stringify(up.body));
    assert.equal((await t.decide(up.body.ticket.approvalId, "approve")).status, 200);
    const before2 = seen.length;
    echoNext = true;
    const refused = await direct(t.k, "list", { target: PLACE, prefix: "" }, "s3-probe");
    echoNext = false;
    assert.equal(refused.ok, false);
    assert.match(refused.error ?? "", /connect it again/);
    assert.ok(!(refused.error ?? "").includes(SECRET));
    assert.equal(seen.length, before2, "nothing was sent");
    // And a plain key cannot be connected as an access key record: neither
    // as a JSON object nor as JSON text holding one.
    const asObject = await connect(t.A, t.owner, { secret: { accessKeyId: KEY_ID, secretAccessKey: SECRET, region: REGION } }, "s3-probe");
    assert.equal(asObject.status, 400, JSON.stringify(asObject.body));
    const asText = await connect(t.A, t.owner, { secret: JSON.stringify({ accessKeyId: KEY_ID, secretAccessKey: SECRET, region: REGION }) }, "s3-probe");
    assert.equal(asText.status, 400, JSON.stringify(asText.body));
    assert.ok(!JSON.stringify([asObject.body, asText.body]).includes(SECRET));
    const fourFields = await connect(t.A, t.owner, { accessKeyId: KEY_ID, secretAccessKey: SECRET, region: REGION }, "s3-probe");
    assert.equal(fourFields.status, 400, "a plain key takes only secret");
  });
});

// A destination that reports everything it can reach: its context, its
// stubs, and what HTTP.transfer answers when the service echoes the request.
// (A function, so it is defined before the tests run.)
const PROBE_OPTS = { name: "s3-probe", scopes: ["backup.destination"], actions: [] as string[], migrations: [] as string[], get worker() { return PROBE_WORKER; } };
const PROBE_WORKER = `
export default {
  actions: {},
  backup: {
    async put() {},
    async get() { return null; },
    async delete() {},
    async list(i: any, ctx: any) {
      const a = await ctx.env.HTTP.transfer({ url: "https://${R2_HOST}/${BUCKET}/echo", method: "GET", credential: "storage", headers: { authorization: "forged", "x-amz-date": "forged" } });
      return [JSON.stringify({ env: Object.keys(ctx.env), http: Object.keys(ctx.env.HTTP ?? {}), ctx: Object.keys(ctx), answer: a })];
    },
  },
};
`;
