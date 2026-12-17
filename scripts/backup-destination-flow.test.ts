// Issue #366: an Owner asks for a plugin as the backup destination on
// Settings, Backups, finds the sign-off in the inbox, approves it and backs
// up, all through the shell's own screens and the routes they call. The
// destination plugin is the catalog's backup-s3, its bucket a small fake S3
// server (the plugin's own tests check the signing; this one checks the
// screens). Covers: the request the screen sends, a refused place said in
// plain words next to the form with what was typed kept, the pending state
// and its link, the ticket in the inbox, on Home, in the count and in
// GET /api/approvals, and Back up now before any place is approved saying
// what to do first.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, describe, test } from "node:test";
import { ApprovalInbox } from "../src/shell/approvals.ts";
import { httpClient } from "../src/shell/client.ts";
import { parseHash, Shell } from "../src/shell/routes.ts";
import { findAll, textContent, type VElement, type VNode } from "../src/shell/vdom.ts";
import { catalogTestKernel, type CatalogTestKernel } from "./catalog-kit.ts";

const HOST = "0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com";
const BUCKET = "site-backups";
const PLACE = `${HOST}/${BUCKET}/workspace`;

// The fake bucket: keeps what is put, lists it, reads it back (with a byte
// range) and deletes it. Any other bucket does not exist.
const objects = new Map<string, { body: Buffer; meta: Record<string, string> }>();
let server: Server;
let t: CatalogTestKernel;
const sentToDestination: unknown[] = [];

before(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? "/", "http://localhost");
      const [bucket, ...rest] = url.pathname.slice(1).split("/").map(decodeURIComponent);
      const key = rest.join("/");
      if (bucket !== BUCKET) return res.writeHead(404, { "content-type": "application/xml" }).end(`<?xml version="1.0"?><Error><Code>NoSuchBucket</Code></Error>`);
      if (req.method === "GET" && key === "" && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
        return res
          .writeHead(200, { "content-type": "application/xml" })
          .end(`<?xml version="1.0"?><ListBucketResult><KeyCount>${keys.length}</KeyCount><IsTruncated>false</IsTruncated>${keys.map((k) => `<Contents><Key>${k}</Key><Size>${objects.get(k)!.body.length}</Size></Contents>`).join("")}</ListBucketResult>`);
      }
      if (req.method === "PUT") {
        const meta: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) if (k.startsWith("x-amz-meta-")) meta[k] = String(v);
        objects.set(key, { body, meta });
        return res.writeHead(200, { etag: '"0"' }).end();
      }
      const o = objects.get(key);
      if (req.method === "GET") {
        if (!o) return res.writeHead(404, { "content-type": "application/xml" }).end(`<?xml version="1.0"?><Error><Code>NoSuchKey</Code></Error>`);
        const range = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ""));
        if (range) return res.writeHead(206, { ...o.meta, "content-type": "application/octet-stream" }).end(o.body.subarray(+range[1], +range[2] + 1));
        return res.writeHead(200, { ...o.meta, "content-type": "application/octet-stream" }).end(o.body);
      }
      if (req.method === "DELETE") {
        objects.delete(key);
        return res.writeHead(204).end();
      }
      res.writeHead(405).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const origin = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  t = await catalogTestKernel("backup-s3", { vars: { TEST_HTTP_ORIGINS: JSON.stringify({ [HOST]: origin }), TEST_BACKUP_PART_BYTES: "65536", PUBLIC_ORIGIN: "https://example.com" } });
});

after(async () => {
  await t?.stop();
  server?.close();
});

const byId = (n: VNode, id: string): VElement => {
  const found = findAll(n, (e) => e.attrs.id === id)[0];
  assert.ok(found, `#${id} is on the page`);
  return found;
};
// A kernel.backup ticket as the shell's list gives it (kernel scopes are
// not named there; its summary says what it is).
const isBackupTicket = (a: { summary?: { kind?: string } }) => a.summary?.kind === "backup_destination";
const has = (n: VNode, id: string) => findAll(n, (e) => e.attrs.id === id).length > 0;

describe("a plugin as the backup destination, through the shell (issue #366)", () => {
  test("install, connect the key, ask for the place, find it in the inbox, approve it, back up", async () => {
    // The shell's own client, signed in as the Owner. Every request the
    // Backups screen sends for a destination is recorded as sent.
    const client = httpClient(`${t.k.url.origin}/api`, async (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("cookie", t.owner.cookie);
      headers.set("origin", t.k.url.origin);
      if (String(input).endsWith("/api/backups/destination")) sentToDestination.push(JSON.parse(String(init?.body)));
      return fetch(input, { ...init, headers });
    });
    const shell = new Shell(client, () => {});
    const page = (hash: string) => shell.render(parseHash(hash));

    // 1. Installed from the catalog with one sign-off.
    await t.installFromCatalog();

    // 2. The key, on the plugin's page: About this plugin, Keys it uses.
    let p = await page("#/plugins/backup-s3");
    (byId(p, "plugin-about").on.toggle as (open: boolean) => void)(true);
    p = await page("#/plugins/backup-s3");
    await byId(p, "form-key-backup-s3-storage").on.submit!({ accessKeyId: "AKIDEXAMPLE0000000000", secretAccessKey: "made-up-secret-for-a-fake-bucket", region: "auto", service: "s3" }, {});
    p = await page("#/plugins/backup-s3");
    assert.match(textContent(byId(p, "keys-status")), /The key storage is connected/);

    // A backup key, then Back up now before any place: what to do first, in
    // plain words, next to the button, not a failure.
    let b = await page("#/settings/backups");
    await byId(b, "form-backup-key").on.submit!({}, {});
    b = await page("#/settings/backups");
    assert.match(textContent(byId(b, "backup-now-needs")), /needs a place approved first/);
    await byId(b, "form-backup-now").on.submit!({}, {});
    b = await page("#/settings/backups");
    const first = textContent(byId(b, "backup-status-now"));
    assert.match(first, /^Choose where to keep backups and approve it first/);
    assert.doesNotMatch(textContent(b), /That did not work/);

    // The form offers the plugin and, for a plugin, no made-up folder.
    const where = byId(b, "f-backup-where");
    assert.deepEqual(findAll(where, (e) => e.tag === "option").map((o) => o.attrs.value), ["plugin:backup-s3"]);
    assert.equal(byId(b, "f-backup-target").attrs.value, "");
    assert.doesNotMatch(textContent(byId(b, "backup-destination")), /\bFolder\b/);

    // 3a. A place the plugin cannot reach: refused by the connection check,
    // said next to the form, what was typed kept, and no ticket.
    await byId(b, "form-backup-destination").on.submit!({ where: "plugin:backup-s3", target: "backups" }, {});
    b = await page("#/settings/backups");
    const refused = textContent(byId(b, "backup-status-destination"));
    assert.match(refused, /^Nothing was asked for approval\./);
    assert.match(refused, /could not reach backups, so nothing was asked/);
    assert.equal(byId(b, "f-backup-target").attrs.value, "backups", "what was typed stays");
    assert.ok(!has(b, "backup-status"), "nothing at the top of the page, out of sight");
    assert.ok(!(await t.A.get("/approvals?state=all", t.owner)).body.approvals.some(isBackupTicket), "no ticket");

    // 3b. The right place: the request is exactly what the API expects.
    await byId(b, "form-backup-destination").on.submit!({ where: "plugin:backup-s3", target: PLACE }, {});
    assert.deepEqual(sentToDestination.at(-1), { kind: "plugin", plugin: "backup-s3", target: PLACE });
    b = await page("#/settings/backups");
    assert.match(textContent(byId(b, "backup-status-destination")), /^Asked\. It waits in Approvals/);
    assert.match(textContent(byId(b, "backup-destination-now")), new RegExp(`Plugin backup-s3, at ${PLACE.replace(/\./g, "\\.")}\\. Waiting for an Owner's sign-off: open it in Approvals\\.`));
    const link = String(byId(b, "backup-destination-open").attrs.href);
    assert.deepEqual(parseHash(link), { kind: "approvals", filter: "pending" }, "the link opens the inbox, not a missing page");

    // 4. The ticket, as an Owner: GET /api/approvals, the inbox, its count, Home.
    const listed = await t.A.get("/approvals", t.owner);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    const ticket = listed.body.approvals.find(isBackupTicket);
    assert.ok(ticket, JSON.stringify(listed.body));
    assert.equal(ticket.state, "pending");
    const inboxPage = await page(link);
    assert.match(textContent(inboxPage), new RegExp(`Keep encrypted backups with plugin backup-s3, at ${PLACE.replace(/\./g, "\\.")}`));
    assert.match(textContent(byId(inboxPage, "sidebar")), /Approvals1/);
    const home = await page("#/");
    assert.match(textContent(home), /Waiting for a decision1/);
    assert.match(textContent(home), /Keep encrypted backups with plugin backup-s3/);

    // 5. Approved in the inbox, on its card.
    const inbox = new ApprovalInbox({ client, onChange() {} });
    await inbox.render();
    inbox.openLine(ticket.approvalId);
    await inbox.render();
    await inbox.decide(ticket.approvalId, { decision: "approve", comment: "" });
    b = await page("#/settings/backups");
    assert.match(textContent(byId(b, "backup-destination-now")), /, approved /);
    assert.ok(!has(b, "backup-now-needs"));

    // 6. Back up now: it starts, runs, and lands in the bucket.
    await byId(b, "form-backup-now").on.submit!({}, {});
    b = await page("#/settings/backups");
    assert.match(textContent(byId(b, "backup-status-now")), /The backup started/);
    const driven = await t.k.post("/test/backups/drive", {});
    assert.equal(driven.status, 200, JSON.stringify(driven.body));
    const view = await t.A.get("/backups", t.owner);
    const run = view.body.runs[0];
    assert.equal(run.state, "done", JSON.stringify(run));
    assert.ok([...objects.keys()].some((k) => k === `workspace/${run.backupId}/manifest.json`), JSON.stringify([...objects.keys()]));
  });
});
