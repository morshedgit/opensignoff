// The catalog plugin backup-google-drive (issue #352): the bundle validates,
// previews in the sandbox and installs from the catalog; its Google key is an
// OAuth 2.0 client the kernel refreshes (worker/kernel/oauth.ts), so the
// plugin never sees a token; scheduled-style backups land in one Drive folder
// through resumable uploads of several chunks; list, get and delete round
// trip through retention and the self-check; and a fresh workspace restores
// from the folder through the plugin. A local server stands in for Google:
// the token endpoint and the Drive API as Google's guides describe them (the
// refresh grant, resumable uploads, search, download and delete, read
// 2026-12-17). What they leave open is a guess here: the answer to a
// deleted folder (404), and that a download never redirects. Sample data is
// made up.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { after, before, describe, test } from "node:test";
import { validateBundle, validateUpgrade } from "../../../contract/v0/validate.ts";
import { catalogTestKernel, type CatalogTestKernel } from "../../../scripts/catalog-kit.ts";
import { startKernel, type Started } from "../../../scripts/harness.ts";
import { api, type Session } from "../../../scripts/kit.ts";

const NAME = "backup-google-drive";
const FOLDER_NAME = "opensignoff-backups";
const CLIENT_ID = "client-1234.apps.example.com";
const CLIENT_SECRET = "client-secret-kq81zv";
const REFRESH = "refresh-token-7hx2pw";
const CONTACT = "drive.person@example.com";
const KIB256 = 256 * 1024;

// ---------------------------------------------------------------------------
// The fake Google
// ---------------------------------------------------------------------------

type DFile = { id: string; name: string; parents: string[]; mimeType: string; data: Buffer; created: number; trashed?: boolean; props?: Record<string, string> };
const createdTime = (f: DFile) => new Date(Date.UTC(2026, 11, 1) + f.created * 1000).toISOString();
const g = {
  files: new Map<string, DFile>(),
  sessions: new Map<string, { name: string; parents: string[]; props?: Record<string, string>; total: number; data: Buffer[]; have: number; puts: number }>(),
  // Access tokens and when each expires.
  tokens: new Map<string, number>(),
  issued: 0,
  expiresIn: 3600,
  refused401: 0,
  apiCalls: 0,
  // Chunk PUTs per finished upload, by file name.
  chunks: new Map<string, { puts: number; size: number }>(),
  // The length of every chunk PUT's body.
  putSizes: [] as number[],
  // The first chunk of an upload is taken only in part (Drive may), so the
  // plugin must go on from the Range Drive gives.
  partialFirst: true,
  // The next chunk PUT answers 503 once.
  failNextChunk: false,
  // Every chunk PUT answers 308 with the same Range and takes nothing.
  stuck: false,
  // Queries that asked for the plugin's marker.
  markedQueries: 0,
  queries: 0,
  // Every Authorization header Drive got, and every request body.
  auths: new Set<string>(),
  bodies: [] as Buffer[],
  tokenForms: [] as string[],
};
let seq = 0;
const nextId = (p: string) => `${p}${(++seq).toString(36).padStart(6, "0")}`;

const unq = (s: string) => s.replace(/\\(.)/g, "$1");
const QS = "'((?:\\\\.|[^'\\\\])*)'";
function matches(f: DFile, query: string): boolean {
  const name = new RegExp(`name = ${QS}`).exec(query);
  const mime = new RegExp(`mimeType = ${QS}`).exec(query);
  const parent = new RegExp(`${QS} in parents`).exec(query);
  if (name && f.name !== unq(name[1])) return false;
  if (mime && f.mimeType !== unq(mime[1])) return false;
  if (parent && !f.parents.includes(unq(parent[1]))) return false;
  const mark = /appProperties has \{ key='([^']*)' and value='([^']*)' \}/.exec(query);
  if (mark && f.props?.[mark[1]] !== mark[2]) return false;
  return true;
}

function send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) {
  if (body instanceof Buffer) res.writeHead(status, { "content-type": "application/octet-stream", ...headers }).end(body);
  else if (body === undefined) res.writeHead(status, headers).end();
  else res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
}

function token(req: IncomingMessage, body: Buffer, res: ServerResponse) {
  const form = new URLSearchParams(body.toString("utf8"));
  g.tokenForms.push(body.toString("utf8"));
  if (form.get("grant_type") !== "refresh_token" || form.get("client_id") !== CLIENT_ID || form.get("client_secret") !== CLIENT_SECRET || form.get("refresh_token") !== REFRESH) {
    return send(res, 400, { error: "invalid_grant", error_description: `Bad Request ${form.get("refresh_token")}` });
  }
  const t = `ya29.access-${++g.issued}-${randomBytes(6).toString("hex")}`;
  g.tokens.set(t, Date.now() + g.expiresIn * 1000);
  send(res, 200, { access_token: t, expires_in: g.expiresIn, scope: "https://www.googleapis.com/auth/drive.file", token_type: "Bearer" });
}

function driveApi(req: IncomingMessage, body: Buffer, res: ServerResponse) {
  g.apiCalls++;
  const auth = req.headers.authorization ?? "";
  g.auths.add(auth);
  const t = auth.replace(/^Bearer /, "");
  const exp = g.tokens.get(t);
  if (!exp || exp < Date.now()) {
    g.refused401++;
    return send(res, 401, { error: { code: 401, status: "UNAUTHENTICATED", errors: [{ reason: "authError" }] } });
  }
  if (body.length) g.bodies.push(body);
  const url = new URL(req.url ?? "/", "http://localhost");
  const p = url.pathname;
  if (p === "/drive/v3/files" && req.method === "GET") {
    const query = url.searchParams.get("q") ?? "";
    const parent = new RegExp(`${QS} in parents`).exec(query);
    if (parent && !g.files.has(unq(parent[1]))) return send(res, 404, { error: { code: 404, errors: [{ reason: "notFound" }] } });
    // No orderBy (Drive then has no set order): the newest-made last but
    // one, so the plugin must sort by createdTime itself.
    g.queries++;
    if (query.includes("appProperties has { key='opensignoff' and value='backup' }")) g.markedQueries++;
    const all = [...g.files.values()].filter((f) => !f.trashed && matches(f, query));
    if (all.length > 1) all.push(all.splice(all.length - 2, 1)[0]);
    // Pages of 3 at most, so the plugin must follow nextPageToken.
    const size = Math.min(Number(url.searchParams.get("pageSize") ?? 100), 3);
    const from = Number(url.searchParams.get("pageToken") ?? 0);
    const page = all.slice(from, from + size);
    return send(res, 200, { files: page.map((f) => ({ id: f.id, name: f.name, size: String(f.data.length), createdTime: createdTime(f) })), ...(from + size < all.length ? { nextPageToken: String(from + size) } : {}) });
  }
  if (p === "/drive/v3/files" && req.method === "POST") {
    const meta = JSON.parse(body.toString("utf8"));
    const f: DFile = { id: nextId("fold"), name: meta.name, parents: meta.parents ?? ["root"], mimeType: meta.mimeType, data: Buffer.alloc(0), created: ++seq, props: meta.appProperties };
    g.files.set(f.id, f);
    return send(res, 200, { id: f.id });
  }
  const one = /^\/drive\/v3\/files\/([^/]+)$/.exec(p);
  if (one) {
    const f = g.files.get(decodeURIComponent(one[1]));
    if (!f) return send(res, 404, { error: { code: 404, errors: [{ reason: "notFound" }] } });
    if (req.method === "GET" && url.searchParams.get("alt") === "media") return send(res, 200, f.data);
    if (req.method === "GET") return send(res, 200, { id: f.id, trashed: f.trashed === true, appProperties: f.props ?? {} });
    if (req.method === "DELETE") {
      g.files.delete(f.id);
      return send(res, 204);
    }
  }
  if (p === "/upload/drive/v3/files" && req.method === "POST" && url.searchParams.get("uploadType") === "resumable" && !url.searchParams.has("upload_id")) {
    const meta = JSON.parse(body.toString("utf8"));
    if (!meta.parents?.every((x: string) => g.files.has(x))) return send(res, 404, { error: { code: 404, errors: [{ reason: "notFound" }] } });
    const id = nextId("up");
    g.sessions.set(id, { name: meta.name, parents: meta.parents, props: meta.appProperties, total: Number(req.headers["x-upload-content-length"]), data: [], have: 0, puts: 0 });
    return send(res, 200, undefined, { location: `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=${id}` });
  }
  if (p === "/upload/drive/v3/files" && req.method === "PUT") {
    const s = g.sessions.get(url.searchParams.get("upload_id") ?? "");
    if (!s) return send(res, 404, { error: { code: 404 } });
    const range = String(req.headers["content-range"] ?? "");
    const progress = () => (s.have ? send(res, 308, undefined, { range: `bytes=0-${s.have - 1}` }) : send(res, 308));
    if (/^bytes \*\/\d+$/.test(range)) return progress();
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
    if (!m || Number(m[3]) !== s.total || Number(m[2]) - Number(m[1]) + 1 !== body.length) return send(res, 400, { error: { code: 400, errors: [{ reason: "badContentRange" }] } });
    const last = Number(m[2]) + 1 === s.total;
    if (!last && body.length % KIB256 !== 0) return send(res, 400, { error: { code: 400, errors: [{ reason: "chunkSize" }] } });
    if (Number(m[1]) !== s.have) return progress();
    if (g.stuck) {
      s.puts++;
      return progress();
    }
    s.puts++;
    g.putSizes.push(body.length);
    if (g.failNextChunk) {
      g.failNextChunk = false;
      // Took some whole 256 KiB blocks (maybe none) before failing.
      const took = Math.floor(body.length / 2 / KIB256) * KIB256;
      s.data.push(body.subarray(0, took));
      s.have += took;
      return send(res, 503, { error: { code: 503 } });
    }
    const take = g.partialFirst && s.puts === 1 && body.length > KIB256 ? KIB256 : body.length;
    s.data.push(body.subarray(0, take));
    s.have += take;
    if (s.have < s.total) return progress();
    const f: DFile = { id: nextId("file"), name: s.name, parents: s.parents, mimeType: "application/octet-stream", data: Buffer.concat(s.data), created: ++seq, props: s.props };
    g.files.set(f.id, f);
    g.chunks.set(s.name, { puts: s.puts, size: s.total });
    return send(res, 200, { id: f.id, name: f.name });
  }
  send(res, 400, { error: { code: 400, message: `fake drive: ${req.method} ${p}` } });
}

let server: Server;
let origin = "";

// ---------------------------------------------------------------------------
// Kernels
// ---------------------------------------------------------------------------

let t: CatalogTestKernel;
let restoreK: Started;
let R: ReturnType<typeof api>;
let restorer: Session;
let backupKey = "";
let firstBackup = "";
let fileId = "";
let fileHash = "";

const folders = () => [...g.files.values()].filter((f) => f.mimeType === "application/vnd.google-apps.folder");
const inFolder = () => {
  const f = folders()[0];
  return f ? [...g.files.values()].filter((x) => x.parents.includes(f.id)) : [];
};
// The backups of the plugin's own files (with its marker).
const backupIds = () => [...new Set(inFolder().filter((f) => f.props?.opensignoff === "backup").map((f) => f.name.split("/")[0]))].sort();

async function driveRuns(k: Started) {
  const r = await k.post("/test/backups/drive", {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
}
async function run(A: ReturnType<typeof api>, k: Started, who: Session, path: string, body: unknown) {
  const r = await A.post(path, body, who);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await driveRuns(k);
  const got = await A.get(`/backups/runs/${r.body.runId}`, who);
  assert.equal(got.status, 200, JSON.stringify(got.body));
  return got.body.run;
}
async function connect(A: ReturnType<typeof api>, who: Session, refreshToken = REFRESH) {
  return A.post(`/plugins/${NAME}/credentials/google`, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken }, who);
}
async function chooseDrive(k: Started, A: ReturnType<typeof api>, who: Session) {
  const r = await A.post("/backups/destination", { kind: "plugin", plugin: NAME, target: FOLDER_NAME }, who);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ok = await k.post(`/test/approvals/${r.body.approvalId}/approve`, { userId: who.user.id });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
}
const view = async () => (await t.A.post(`/plugins/${NAME}/actions/driveView`, { input: {} }, t.owner)).body.result.html as string;
// Everything the plugin or the people could see that must hold no secret.
const SECRETS = () => [CLIENT_SECRET, REFRESH, ...g.tokens.keys()];

before(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (req.headers["x-test-original-host"] === "oauth2.googleapis.com" && req.url === "/token" && req.method === "POST") return token(req, body, res);
      if (req.headers["x-test-original-host"] === "www.googleapis.com") return driveApi(req, body, res);
      send(res, 404, { error: "unknown host" });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  origin = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  const vars = { TEST_HTTP_ORIGINS: JSON.stringify({ "www.googleapis.com": origin, "oauth2.googleapis.com": origin }), PUBLIC_ORIGIN: "https://example.com" };
  [t, restoreK] = await Promise.all([catalogTestKernel(NAME, { vars }), startKernel({ vars })]);
  R = api(restoreK);
  restorer = await R.setup("restorer@example.com", "restorer-password-1");
});

after(async () => {
  await Promise.all([t?.stop(), restoreK?.stop()]);
  server?.close();
});

describe("backup-google-drive", () => {
  test("the bundle validates and previews; a changed token address needs consent; a token address that is not https is refused", async () => {
    const report = validateBundle(t.bundle);
    assert.deepEqual(report.errors, []);
    const p = await t.preview();
    assert.equal(p.plugin, NAME);
    assert.deepEqual(p.appliedMigrations, ["migrations/0001_init.sql"]);
    // Its one page is setup and status, so it is under Settings (issue #455).
    assert.deepEqual(JSON.parse(t.bundle["ui.json"]).pages.map((x: { id: string; settings?: boolean }) => [x.id, x.settings]), [["overview", true]]);
    const m = JSON.parse(t.bundle["manifest.json"]);
    const moved = structuredClone(m);
    const [maj, min, pat] = m.version.split(".").map(Number);
    moved.version = `${maj}.${min}.${pat + 1}`;
    moved.http.credentials[0].oauth2.tokenUrl = "https://tokens.example.com/token";
    const up = validateUpgrade(t.bundle, { ...t.bundle, "manifest.json": JSON.stringify(moved) });
    assert.deepEqual(up.errors, []);
    assert.deepEqual(up.changedCredentials, ["google"]);
    assert.equal(up.needsConsent, true);
    const plain = structuredClone(m);
    plain.http.credentials[0].oauth2.tokenUrl = "http://oauth2.googleapis.com/token";
    assert.deepEqual(
      validateBundle({ ...t.bundle, "manifest.json": JSON.stringify(plain) }).errors.map((e) => e.code),
      ["manifest.credential-oauth2"],
    );
  });

  test("installs from the catalog; its key is connected as an OAuth 2.0 client and never given back", async () => {
    await t.installFromCatalog();
    const before = await view();
    assert.match(before, /Nothing backed up yet/);
    assert.match(before, /<details class="kit-more" id="drive-setup"><summary>How to set it up<\/summary>/);
    // Not a plain secret, and every part is required.
    const plain = await t.A.post(`/plugins/${NAME}/credentials/google`, { secret: "x" }, t.owner);
    assert.equal(plain.status, 400, JSON.stringify(plain.body));
    const partial = await t.A.post(`/plugins/${NAME}/credentials/google`, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }, t.owner);
    assert.equal(partial.status, 400);
    assert.match(partial.body.error.message, /refresh token is required/);
    assert.equal((await connect(t.A, t.staff)).status, 403, "an Owner connects keys");
    assert.equal((await connect(t.A, t.owner)).status, 200);
    const listed = await t.A.get(`/plugins/${NAME}/credentials`, t.owner);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.credentials.map((c: any) => [c.name, c.kind, c.fields, c.connected, c.oauth2?.tokenUrl]), [["google", "oauth2", ["clientId", "clientSecret", "refreshToken"], true, "https://oauth2.googleapis.com/token"]]);
    const rows = (await t.k.get("/test/vault/rows")).body.rows as Record<string, unknown>[];
    const text = JSON.stringify(listed.body) + JSON.stringify(rows);
    for (const s of [CLIENT_ID, CLIENT_SECRET, REFRESH]) assert.ok(!text.includes(s), "no part of the key in the answer or stored in clear");
  });

  test("a backup lands encrypted in the Drive folder through resumable uploads of several chunks, with one access token", async () => {
    // A file larger than one 4 MiB chunk after compression: random bytes.
    const big = Buffer.concat([Buffer.from("%PDF-1.4\n"), randomBytes(6 * 1024 * 1024)]);
    const up = await t.A.upload(t.owner, big, "brochure.pdf", "application/pdf");
    assert.equal(up.status, 201, JSON.stringify(up.body));
    fileId = up.body.file.id;
    fileHash = createHash("sha256").update(big).digest("hex");
    await t.saveContact({ email: CONTACT, name: "Drive Person" });

    const key = await t.A.post("/backups/key", {}, t.owner);
    assert.equal(key.status, 200, JSON.stringify(key.body));
    backupKey = key.body.key;
    await chooseDrive(t.k, t.A, t.owner);
    g.failNextChunk = true;
    const first = await run(t.A, t.k, t.owner, "/backups/run", {});
    assert.equal(first.state, "done", JSON.stringify(first));
    assert.equal(first.selfCheck, true, "read back through get");
    firstBackup = first.backupId;

    // Every file it made carries its marker, and every search asked for it.
    for (const x of g.files.values()) assert.deepEqual(x.props, { opensignoff: "backup" }, x.name);
    assert.equal(g.markedQueries, g.queries);
    // One folder, made by the plugin, holding the manifest and the parts.
    assert.deepEqual(folders().map((f) => f.name), [FOLDER_NAME]);
    const names = inFolder().map((f) => f.name);
    assert.ok(names.includes(`${firstBackup}/manifest.json`), names.join(", "));
    assert.ok(names.filter((n) => n.startsWith(`${firstBackup}/part-`)).length >= 2, names.join(", "));
    // The big part went in several chunks, after a partial first chunk and
    // a 503 that was resumed.
    assert.ok([...g.chunks.values()].some((c) => c.size > 4 * 1024 * 1024 && c.puts >= 2), JSON.stringify([...g.chunks]));
    // In chunks of 4 MiB at most, whole 256 KiB blocks but the last.
    assert.equal(Math.max(...g.putSizes), 4 * 1024 * 1024, JSON.stringify(g.putSizes));
    assert.equal(g.failNextChunk, false, "the 503 happened");
    // Nothing readable in what Drive got.
    for (const b of g.bodies) for (const needle of [CONTACT, "Drive Person", "%PDF-1.4", CLIENT_SECRET, REFRESH]) assert.ok(!b.toString("latin1").includes(needle), needle);
    // One token for the whole backup and its self-check.
    assert.equal(g.issued, 1);
    assert.ok(g.apiCalls > 10, String(g.apiCalls));
    assert.equal(g.refused401, 0);
    assert.match(g.tokenForms[0], /grant_type=refresh_token/);

    const screen = await view();
    assert.match(screen, new RegExp(`Saves your encrypted backups to the folder <b>${FOLDER_NAME}</b> in Google Drive`));
    // The whole backup's size (its file alone is 6 MB), not its manifest's.
    assert.match(screen, /Last backup [^<]*<\/span> <span class="kit-quiet">[6-9]\.\d MB/);
    assert.match(screen, /<details class="kit-more" id="drive-technical"><summary>Details for your developer<\/summary>/);
  });

  test("an access token is refreshed before it expires, and once again when Google refuses it", async () => {
    // Tokens that live 8 seconds: used for 4 seconds, then replaced
    // before Drive would refuse them.
    g.expiresIn = 8;
    for (const k of g.tokens.keys()) g.tokens.set(k, Date.now() - 1);
    const a = await run(t.A, t.k, t.owner, "/backups/run", {});
    assert.equal(a.state, "done", JSON.stringify(a));
    assert.equal(g.refused401, 1, "the old token was refused once, then refreshed");
    const issued = g.issued;
    await new Promise((r) => setTimeout(r, 4500));
    const b = await run(t.A, t.k, t.owner, "/backups/run", { selfCheck: true });
    assert.equal(b.state, "done", JSON.stringify(b));
    assert.ok(g.issued > issued, "a new token before the old one expired");
    assert.equal(g.refused401, 1, "no request went out with an expired token");
    g.expiresIn = 3600;
  });

  test("retention deletes old backups in the folder through the plugin; list and get round trip", async () => {
    // Every backup uploaded so far (three runs), and what the folder holds:
    // the default retention keeps the newest of the day (and the newest
    // verified one), so the rest were deleted through the plugin.
    const made = () => [...new Set([...g.chunks.keys()].filter((n) => n.endsWith("/manifest.json")).map((n) => n.split("/")[0]))];
    assert.ok(made().length >= 3, made().join(", "));
    const listed = await t.A.get("/backups/available", t.owner);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.deepEqual(listed.body.backups.map((b: { id: string }) => b.id).sort(), backupIds());
    // A Drive that keeps answering the same Range: the upload gives up after
    // its tries instead of looping, and the run fails.
    g.stuck = true;
    const stuck = await run(t.A, t.k, t.owner, "/backups/run", {});
    g.stuck = false;
    assert.equal(stuck.state, "failed", JSON.stringify(stuck));
    assert.match(stuck.error, /kept taking none of/);
    // Files in its folder it did not make (no marker), and another folder of
    // the same name: never listed, read or deleted.
    const own = folders()[0];
    g.files.set("foreign-file", { id: "foreign-file", name: `${made()[0]}/manifest.json`, parents: [own.id], mimeType: "application/octet-stream", data: Buffer.from("not ours"), created: 0 });
    g.files.set("foreign-folder", { id: "foreign-folder", name: FOLDER_NAME, parents: ["root"], mimeType: "application/vnd.google-apps.folder", data: Buffer.alloc(0), created: 0 });
    assert.equal((await t.A.post("/backups/settings", { keepDaily: 1, keepWeekly: 0, keepMonthly: 0, keepYearly: 0 }, t.owner)).status, 200);
    const last = await run(t.A, t.k, t.owner, "/backups/run", { selfCheck: true });
    assert.equal(last.state, "done", JSON.stringify(last));
    const kept = backupIds();
    assert.deepEqual(kept, [last.backupId], "only the newest, which is also the newest verified");
    const gone = made().filter((id) => !kept.includes(id));
    assert.ok(gone.length >= 3);
    for (const id of gone) assert.deepEqual(inFolder().filter((f) => f.props && f.name.startsWith(`${id}/`)), [], `${id} is wholly deleted`);
    assert.ok(inFolder().some((f) => f.name === `${last.backupId}/manifest.json`));
    assert.ok(g.files.has("foreign-file") && g.files.has("foreign-folder"), "files it did not make are left alone");
    g.files.delete("foreign-file");
    g.files.delete("foreign-folder");
    assert.equal(folders().length, 1, "no other folder made");
    firstBackup = last.backupId;
    // The folder put in the trash in Drive: the next upload goes to a new
    // folder of the name, not into the trash. Then back as it was.
    const folder = folders()[0];
    folder.trashed = true;
    const moved = await run(t.A, t.k, t.owner, "/backups/run", {});
    assert.equal(moved.state, "done", JSON.stringify(moved));
    const fresh = folders().filter((x) => !x.trashed);
    assert.equal(fresh.length, 1);
    assert.ok([...g.files.values()].some((x) => x.parents.includes(fresh[0].id) && x.name === `${moved.backupId}/manifest.json`), "uploaded into the new folder");
    for (const x of [...g.files.values()]) if (x.parents.includes(fresh[0].id) || x.id === fresh[0].id) g.files.delete(x.id);
    folder.trashed = false;
    // An older file of the same name (Drive names are not unique, and a
    // repeated upload leaves one): get takes the newest, and the restore
    // below reads the right manifest.
    g.files.set("file-older", { id: "file-older", name: `${firstBackup}/manifest.json`, parents: [folders()[0].id], mimeType: "application/octet-stream", data: Buffer.from("stale"), created: 0, props: { opensignoff: "backup" } });
  });

  test("a fresh workspace restores from the folder through the plugin", async () => {
    const req = await R.post(`/catalog/${NAME}/request`, {}, restorer);
    assert.equal(req.status, 202, JSON.stringify(req.body));
    assert.equal((await restoreK.post(`/test/approvals/${req.body.ticket.approvalId}/approve`, { userId: restorer.user.id })).status, 200);
    assert.equal((await connect(R, restorer)).status, 200);
    await chooseDrive(restoreK, R, restorer);
    const listed = await R.get("/backups/available", restorer);
    assert.ok(listed.body.backups.some((b: { id: string }) => b.id === firstBackup), JSON.stringify(listed.body));
    const dry = await run(R, restoreK, restorer, "/backups/dry-run", { backupId: firstBackup, key: backupKey });
    assert.equal(dry.report.ok, true, JSON.stringify(dry.report));
    assert.equal(dry.report.canRestore, true, JSON.stringify(dry.report.checks));
    const done = await run(R, restoreK, restorer, "/backups/restore", { backupId: firstBackup, key: backupKey });
    assert.equal(done.state, "done", JSON.stringify(done));
    assert.equal(done.report.ok, true, JSON.stringify(done.report.differences));
    const people = await R.get(`/contacts?text=${encodeURIComponent(CONTACT)}`, restorer);
    assert.deepEqual(people.body.contacts.map((c: { email: string }) => c.email), [CONTACT]);
    const res = await fetch(new URL(`/api/files/${fileId}`, restoreK.url), { headers: { cookie: restorer.cookie } });
    assert.equal(res.status, 200);
    assert.equal(createHash("sha256").update(Buffer.from(await res.arrayBuffer())).digest("hex"), fileHash);
    // The plugin is kept as it was, with its own key.
    assert.equal(folders().length, 1, "it found the folder it made and made no other");
  });

  test("a revoked refresh token fails the backup in plain words and tells the Owners; no secret shows anywhere", async () => {
    assert.equal((await connect(t.A, t.owner, "refresh-token-revoked")).status, 200);
    const failed = await run(t.A, t.k, t.owner, "/backups/run", {});
    assert.equal(failed.state, "failed", JSON.stringify(failed));
    assert.match(failed.error, /could not get an access token: the token address answered 400 \(invalid_grant\)\. The refresh token was revoked or has expired\. Connect the key google again on the plugin's page, under Keys it uses\.$/);
    const notes = (await t.A.get("/notifications", t.owner)).body.notifications as { title: string }[];
    assert.ok(notes.some((n) => n.title === "A backup did not finish" && JSON.stringify(n).includes("Keys it uses. See Settings, Backups.")), JSON.stringify(notes));
    // The fake's error text quotes the refresh token: it is never passed on.
    const seen = [JSON.stringify(failed), JSON.stringify(notes), await view(), JSON.stringify(await t.log()), JSON.stringify((await t.A.get("/backups", t.owner)).body)].join("\n");
    for (const s of [...SECRETS(), "refresh-token-revoked"]) assert.ok(!seen.includes(s), `a secret is visible: ${s.slice(0, 12)}`);
    assert.match(await view(), /The last try did not work/);
    // Every request Drive got carried a token the kernel added.
    for (const a of g.auths) assert.match(a, /^Bearer ya29\.access-/);
  });
});
