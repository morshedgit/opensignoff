// Issue #366: an Owner asks for a plugin as the backup destination on
// Settings, Backups, finds the sign-off in the inbox, approves it and backs
// up, all through the shell's own screens and the routes they call. The
// destination plugin is the catalog's backup-s3, its bucket a small fake S3
// server (the plugin's own tests check the signing; this one checks the
// screens). Covers: the request the screen sends, a refused place said in
// plain words next to the form with what was typed kept, the pending state
// and its link, the ticket in the inbox, on Home, in the count and in
// GET /api/approvals, a rejected place said plainly, Back up now before any
// place is approved saying what to do first, backups kept going to the
// approved place while another waits (then switched over), and a plugin's
// place named in its own words (manifest backup.placeLabel, placeExample).
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, describe, test } from "node:test";
import { ApprovalInbox } from "../src/shell/approvals.ts";
import { httpClient } from "../src/shell/client.ts";
import { parseHash, Shell } from "../src/shell/routes.ts";
import { findAll, textContent, type VElement, type VNode } from "../src/shell/vdom.ts";
import { validateBundle } from "../contract/v0/validate.ts";
import { catalogBundle, catalogTestKernel, type CatalogTestKernel } from "./catalog-kit.ts";

const HOST = "0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com";
const BUCKET = "site-backups";
const PLACE = `${HOST}/${BUCKET}/workspace`;
const EXAMPLE = "0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/my-backups/backups";
// The plugin by the name people know it by.
const SHOWN = "Backup to S3-compatible storage";
const byTagIn = (n: VNode, tag: string) => findAll(n, (e) => e.tag === tag)[0];

// The fake bucket: keeps what is put, lists it, reads it back (with a byte
// range) and deletes it. Any other bucket does not exist.
const objects = new Map<string, { body: Buffer; meta: Record<string, string> }>();
let server: Server;
let t: CatalogTestKernel;
const sentToDestination: unknown[] = [];
let onPartPut: ((key: string) => Promise<void>) | null = null;
let hookError: unknown = null;
const seenReqs: string[] = [];

before(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      seenReqs.push(`${req.method} ${req.url}`);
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
        // A test's hook runs while the first part of a backup is being put
        // (the run is in progress), and the answer waits for it.
        const hook = /\/part-/.test(key) ? onPartPut : null;
        if (hook) {
          onPartPut = null;
          hook(key).then(
            () => res.writeHead(200, { etag: '"0"' }).end(),
            (err) => (hookError = err, res.writeHead(500).end()),
          );
          return;
        }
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
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The shell's own client, signed in as the Owner. Every request the Backups
// screen sends for a destination is recorded as sent.
const ownerClient = () =>
  httpClient(`${t.k.url.origin}/api`, async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("cookie", t.owner.cookie);
    headers.set("origin", t.k.url.origin);
    if (String(input).endsWith("/api/backups/destination")) sentToDestination.push(JSON.parse(String(init?.body)));
    return fetch(input, { ...init, headers });
  });

describe("a plugin as the backup destination, through the shell (issue #366)", () => {
  test("install, connect the key, ask for the place, find it in the inbox, reject it, ask again, approve it, back up", async () => {
    const client = ownerClient();
    const shell = new Shell(client, () => {});
    const page = (hash: string) => shell.render(parseHash(hash));

    // 1. Installed from the catalog with one sign-off.
    await t.installFromCatalog();

    // 2. The key, on the plugin's page, under Keys it uses.
    let p = await page("#/plugins/backup-s3");
    assert.equal(textContent(byId(p, "plugin-state")), "Needs a key");
    await byId(p, "form-key-backup-s3-storage").on.submit!({ accessKeyId: "AKIDEXAMPLE0000000000", secretAccessKey: "made-up-secret-for-a-fake-bucket", region: "auto", service: "s3" }, {});
    p = await page("#/plugins/backup-s3");
    assert.match(textContent(byId(p, "keys-status")), /The key storage is connected/);
    assert.equal(textContent(byId(p, "plugin-state")), "Working");

    // A backup key, before any place: turning it on and Back up now wait for
    // one, and the kernel says what to do first.
    let b = await page("#/settings/backups");
    await byId(b, "form-backup-key").on.submit!({}, {});
    b = await page("#/settings/backups");
    assert.ok(!has(b, "form-backup-now"));
    assert.equal(byTagIn(byId(b, "form-backup-on"), "button").attrs.disabled, "");
    const early = await t.A.post("/backups/run", {}, t.owner);
    assert.match(early.body.error.message, /^Choose where to keep backups and approve it first/);

    // The form offers the plugin and asks for its place in its own words
    // (manifest backup.placeLabel and placeExample), with no made-up folder.
    const where = byId(b, "f-backup-where");
    assert.deepEqual(findAll(where, (e) => e.tag === "option").map((o) => o.attrs.value), ["plugin:backup-s3"]);
    const field = byId(b, "f-backup-target");
    assert.equal(field.attrs.value, "");
    assert.equal(field.attrs.placeholder, EXAMPLE);
    assert.match(textContent(byId(b, "backup-destination")), /Address, bucket and folder/);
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
    const ask = async (target: string) => {
      const form = byId(await page("#/settings/backups"), "form-backup-destination");
      await form.on.submit!({ where: "plugin:backup-s3", target }, {});
      assert.deepEqual(sentToDestination.at(-1), { kind: "plugin", plugin: "backup-s3", target });
      const listed = await t.A.get("/approvals", t.owner);
      assert.equal(listed.status, 200, JSON.stringify(listed.body));
      const ticket = listed.body.approvals.find((a: { state: string; summary?: { kind?: string; target?: string } }) => isBackupTicket(a) && a.state === "pending" && a.summary?.target === target);
      assert.ok(ticket, JSON.stringify(listed.body));
      return ticket.approvalId as string;
    };
    let id = await ask(PLACE);
    b = await page("#/settings/backups");
    assert.match(textContent(byId(b, "backup-status-destination")), /^Asked\. It waits in Approvals/);
    assert.equal(textContent(byId(b, "backup-destination-now")), `Plugin ${SHOWN}, at ${PLACE}. Waiting for an Owner's sign-off: open it in Approvals.`);
    const link = String(byId(b, "backup-destination-open").attrs.href);
    assert.deepEqual(parseHash(link), { kind: "approvals", filter: "pending" }, "the link opens the inbox, not a missing page");

    // 4. The ticket, as an Owner: the inbox, its count, Home.
    const inboxPage = await page(link);
    assert.match(textContent(inboxPage), new RegExp(`Keep encrypted backups with plugin backup-s3, at ${esc(PLACE)}`));
    assert.match(textContent(byId(inboxPage, "sidebar")), /Approvals1/);
    const home = await page("#/");
    assert.match(textContent(home), /Waiting for a decision1/);
    assert.match(textContent(home), /Keep encrypted backups with plugin backup-s3/);

    // Rejected in the inbox: the screen and Back up now say so, in plain
    // words, and ask again.
    const inbox = new ApprovalInbox({ client, onChange() {} });
    const decide = async (approvalId: string, decision: "approve" | "reject") => {
      await inbox.render();
      inbox.openLine(approvalId);
      await inbox.render();
      await inbox.decide(approvalId, { decision, comment: decision === "reject" ? "Not this bucket." : "" });
      const one = await t.A.get(`/approvals/${approvalId}`, t.owner);
      assert.equal(one.body.approval.state, decision === "approve" ? "approved" : "rejected", JSON.stringify(one.body));
    };
    await decide(id, "reject");
    b = await page("#/settings/backups");
    assert.equal(textContent(byId(b, "backup-destination-ended")), `The place asked for, plugin ${SHOWN}, at ${PLACE}, was rejected; ask again.`);
    assert.equal(textContent(byId(b, "backup-destination-now")), "A plugin keeps them for you, such as your Google Drive.");
    assert.equal((await t.A.post("/backups/run", {}, t.owner)).body.error.message, `The place asked for (plugin backup-s3, at ${PLACE}) was rejected; ask again. Choose where to keep backups and approve it first.`);

    // 5. Asked again and approved in the inbox.
    id = await ask(PLACE);
    await decide(id, "approve");
    b = await page("#/settings/backups");
    assert.match(textContent(byId(b, "backup-destination-now")), new RegExp(`^Backing up to plugin ${SHOWN}, at ${esc(PLACE)}, approved .*\\.$`));
    // Step three: every night, in the browser's own time zone.
    await byId(b, "form-backup-on").on.submit!({}, {});
    const on = (await t.A.get("/backups", t.owner)).body.schedule;
    assert.deepEqual([on.enabled, on.frequency, on.timeZone], [true, "daily", Intl.DateTimeFormat().resolvedOptions().timeZone]);
    b = await page("#/settings/backups");
    assert.ok(!has(b, "form-backup-on") && has(b, "backup-last-good"));
    assert.ok(!has(b, "backup-destination-ended"));

    // 6. Back up now: it starts, runs, and lands in the bucket.
    const backUp = async () => {
      await byId(await page("#/settings/backups"), "form-backup-now").on.submit!({}, {});
      assert.match(textContent(byId(await page("#/settings/backups"), "backup-status-now")), /The backup started/);
      const driven = await t.k.post("/test/backups/drive", {});
      assert.equal(driven.status, 200, JSON.stringify(driven.body));
      const run = (await t.A.get("/backups", t.owner)).body.runs[0];
      assert.equal(run.state, "done", JSON.stringify(run));
      return run.backupId as string;
    };
    const made = await backUp();
    assert.ok(objects.has(`workspace/${made}/manifest.json`), JSON.stringify([...objects.keys()]));
  });

  test("asking for another place keeps backing up to the approved one until the new one is approved", async () => {
    const OTHER = `${HOST}/${BUCKET}/second`;
    const id = await (async () => {
      const r = await t.A.post("/backups/destination", { kind: "plugin", plugin: "backup-s3", target: OTHER }, t.owner);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body.approvalId as string;
    })();
    const shell = new Shell(ownerClient(), () => {});
    let b = await shell.render(parseHash("#/settings/backups"));
    assert.match(textContent(byId(b, "backup-destination-now")), new RegExp(`^Backing up to plugin ${SHOWN}, at ${esc(PLACE)}, approved .*\\. Waiting for an Owner's sign-off to switch to plugin ${SHOWN}, at ${esc(OTHER)}: open it in Approvals\\.$`));
    assert.equal(byId(b, "f-backup-target").attrs.value, OTHER, "the form shows the place asked for");

    // A backup now still goes to the approved place.
    const run = async () => {
      const r = await t.A.post("/backups/run", {}, t.owner);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal((await t.k.post("/test/backups/drive", {})).status, 200);
      const done = (await t.A.get(`/backups/runs/${r.body.runId}`, t.owner)).body.run;
      assert.equal(done.state, "done", JSON.stringify(done));
      return done.backupId as string;
    };
    const still = await run();
    assert.ok(objects.has(`workspace/${still}/manifest.json`));
    assert.ok(![...objects.keys()].some((k) => k.startsWith("second/")));

    // Approving the new place switches to it.
    assert.equal((await t.decide(id, "approve")).status, 200);
    const view = (await t.A.get("/backups", t.owner)).body;
    assert.equal(view.destination.state, "active");
    assert.equal(view.destination.target, OTHER);
    assert.equal(view.next, null);
    const moved = await run();
    assert.ok(objects.has(`second/${moved}/manifest.json`), JSON.stringify([...objects.keys()]));
    b = await shell.render(parseHash("#/settings/backups"));
    assert.match(textContent(byId(b, "backup-destination-now")), new RegExp(`^Backing up to plugin ${SHOWN}, at ${esc(OTHER)}, approved [^.]*\\.$`));
  });

  test("a new place approved while a backup runs: the run stops, its parts go from its own place, and nothing lands at the new one", async () => {
    const OLD = `${HOST}/${BUCKET}/second`;
    const NEW = `${HOST}/${BUCKET}/third`;
    assert.equal((await t.A.get("/backups", t.owner)).body.destination.target, OLD, "the previous test switched to it");
    const asked = await t.A.post("/backups/destination", { kind: "plugin", plugin: "backup-s3", target: NEW }, t.owner);
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    let firstPart = "";
    onPartPut = async (key) => {
      firstPart = key;
      assert.equal((await t.decide(asked.body.approvalId, "approve")).status, 200);
    };
    const started = await t.A.post("/backups/run", {}, t.owner);
    assert.equal(started.status, 200, JSON.stringify(started.body));
    assert.equal((await t.k.post("/test/backups/drive", {})).status, 200);
    assert.equal(hookError, null, String(hookError));
    const runId = started.body.runId as string;
    assert.ok(firstPart.startsWith(`second/${runId}/part-`), `its first part went to its own place: ${firstPart}`);
    const run = (await t.A.get(`/backups/runs/${runId}`, t.owner)).body.run;
    assert.equal(run.state, "failed", JSON.stringify(run));
    assert.match(run.error, new RegExp(`where backups are kept was switched to plugin backup-s3, at ${esc(NEW)} while it ran, so it stopped and nothing of it stays at plugin backup-s3, at ${esc(OLD)}`));
    const of = (id: string) => [...objects.keys()].filter((k) => k.includes(`/${id}/`));
    // The run ends first; its parts are deleted right after, in the same
    // step.
    for (let i = 0; i < 100 && of(runId).length; i++) await new Promise((ok) => setTimeout(ok, 100));
    assert.deepEqual(of(runId), [], "its parts were deleted at its own place, and none went to the new one");
    assert.ok(!seenReqs.some((r) => r.includes(`/third/${runId}/`)), "nothing of it was sent to the new place");
    const view = (await t.A.get("/backups", t.owner)).body;
    assert.equal(view.destination.target, NEW);
    assert.ok(!view.backups.some((b: { id: string }) => b.id === runId), "no backup record");

    // The next backup goes wholly to the new place; the old backups stay
    // where they were made, with their records.
    const next = await t.A.post("/backups/run", {}, t.owner);
    assert.equal(next.status, 200, JSON.stringify(next.body));
    assert.equal((await t.k.post("/test/backups/drive", {})).status, 200);
    const done = (await t.A.get(`/backups/runs/${next.body.runId}`, t.owner)).body.run;
    assert.equal(done.state, "done", JSON.stringify(done));
    assert.ok(of(done.backupId).length > 1 && of(done.backupId).every((k) => k.startsWith(`third/${done.backupId}/`)), JSON.stringify(of(done.backupId)));
    const kept = (await t.A.get("/backups", t.owner)).body.backups as { id: string; destination: string }[];
    assert.equal(kept.find((b) => b.id === done.backupId)?.destination, `plugin:backup-s3:${NEW}`);
    assert.ok(kept.some((b) => b.destination === `plugin:backup-s3:${OLD}`), "the old place's backups keep their place");
  });

  test("a plugin names its place with backup.placeLabel and placeExample: plain text, only with backup.destination", () => {
    const s3 = catalogBundle("backup-s3");
    const m = JSON.parse(s3["manifest.json"]);
    assert.deepEqual(m.backup, { placeLabel: "Address, bucket and folder", placeExample: EXAMPLE });
    assert.deepEqual(JSON.parse(catalogBundle("backup-google-drive")["manifest.json"]).backup, { placeLabel: "Folder name in your Drive", placeExample: "opensignoff-backups" });
    assert.equal(validateBundle(s3).ok, true);
    const withBackup = (backup: unknown, scopes = m.scopes) => validateBundle({ ...s3, "manifest.json": JSON.stringify({ ...m, scopes, backup }) });
    const codes = (r: ReturnType<typeof validateBundle>) => r.errors.map((e) => `${e.code} ${e.path}`);
    assert.ok(codes(withBackup({ placeLabel: "Line one\nline two" })).includes("manifest.backup /backup/placeLabel"));
    assert.ok(codes(withBackup({ placeExample: "<b>bucket</b>" })).includes("manifest.backup /backup/placeExample"));
    assert.ok(codes(withBackup({ placeLabel: "Bucket​" })).includes("manifest.backup /backup/placeLabel"));
    assert.equal(withBackup({ placeLabel: "x".repeat(61) }).ok, false, "at most 60 characters");
    assert.equal(withBackup({ placeExample: "x".repeat(201) }).ok, false, "at most 200 characters");
    assert.equal(withBackup({ other: "x" }).ok, false, "no other fields");
    assert.ok(codes(withBackup({ placeLabel: "Bucket" }, ["crm.contacts.read"])).some((c) => c.startsWith("manifest.scope-missing /backup")));
  });

  test("available plugins carry their place label and example", async () => {
    const view = (await t.A.get("/backups", t.owner)).body;
    const p = view.available.plugins.find((x: { name: string }) => x.name === "backup-s3");
    assert.equal(p.placeLabel, "Address, bucket and folder");
    assert.equal(p.placeExample, EXAMPLE);
  });
});
