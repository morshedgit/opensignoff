// Issue #262: one file store in R2 (docs/kernel.md section 25), in the
// local runtime. A person uploads from the app (POST /api/files, the file
// itself as the body) or over MCP (upload_file); a plugin with media.read
// lists and reads the details; a plugin with media.import copies a file from
// one of its http.allowedHosts; a file is public at /_os/m/<id>/v<n>/<name> only
// once an approved page or email uses it, and the card shows it first.
//
// This file has its own kernel: it maps a test host to a local server and
// changes the file limits.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Bundle } from "../contract/v0/validate.ts";
import { validateBundle } from "../contract/v0/validate.ts";
import { approvalProblems } from "../src/shell/approvals.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { startKernel, TEST_SECRETS, type Started } from "./harness.ts";
import { base64Length, signFileUrl } from "../worker/kernel/media.ts";
import { api, askMail, bundle, setBusiness, type Session } from "./kit.ts";

const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const PNG = Buffer.from("89504e470d0a1a0a0000000d494844520000000100000001", "hex");
const PDF = Buffer.from("%PDF-1.4\n%test\n");
// 2 MiB that streams to R2: a PNG header, then filler.
const BIG_PNG = Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024 - PNG.length, 7)]);
const SVG = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`);

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let staff: Session;
let mcp: Client;
let staffMcp: Client;
let host: Server;
const hits: string[] = [];

const LIB = "media-library";
const SRC = "media-source";
const MAIL = "media-mail";
const NONE = "media-none";

before(async () => {
  host = createServer((req, res) => {
    hits.push(req.url ?? "");
    if (req.url === "/big.png") return res.writeHead(200, { "content-type": "image/png" }).end(BIG_PNG);
    // No content-length: the body is chunked.
    if (req.url === "/chunked.pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.write(PDF.subarray(0, 4));
      res.write(PDF.subarray(4));
      res.write(Buffer.alloc(1500, 32));
      return res.end();
    }
    if ((req.url ?? "").startsWith("/bad%E0%A4%A.pdf")) return res.writeHead(200, { "content-type": "application/pdf" }).end(PDF);
    if (req.url === "/menu.pdf") return res.writeHead(200, { "content-type": "application/pdf" }).end(PDF);
    if (req.url === "/logo") return res.writeHead(200, { "content-type": "image/png" }).end(PNG);
    if (req.url === "/page.html") return res.writeHead(200, { "content-type": "text/html" }).end("<html><body>hi</body></html>");
    if (req.url === "/moved.pdf") return res.writeHead(302, { location: "https://elsewhere.example.com/menu.pdf" }).end();
    res.writeHead(404).end("no");
  });
  await new Promise<void>((r) => host.listen(0, "127.0.0.1", () => r()));
  const origin = `http://127.0.0.1:${(host.address() as AddressInfo).port}`;
  k = await startKernel({ vars: { PUBLIC_ORIGIN: "https://example.com", TEST_HTTP_ORIGINS: JSON.stringify({ "files.example.com": origin, "other.example.com": origin }) } });
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner);
  marketer = await A.addUser(owner, "marketer", "m@example.test");
  staff = await A.addUser(owner, "staff", "s@example.test");
  mcp = await connect(marketer);
  staffMcp = await connect(staff);
  await install(bundle({ name: LIB, scopes: ["media.read"] }));
  await install(bundle({ name: SRC, scopes: ["media.import"], http: { allowedHosts: ["files.example.com"] } }));
  await install(bundle({ name: MAIL, scopes: ["gate.send", "gate.publish", "crm.contacts.write"], mail: true }));
  await install(bundle({ name: NONE, scopes: [] }));
  await install(VIEW_KIT);
});

// A View plugin without media.read whose html names a file's address it
// was given: the kernel leaves it unsigned.
const NO_READ_VIEW = "media-noread";
const noReadViewKit = (id: string): Bundle => ({
  "manifest.json": JSON.stringify({
    contractVersion: "0.7",
    name: NO_READ_VIEW,
    displayName: "No media.read",
    version: "1.0.0",
    description: "A View without media.read.",
    author: { name: "morshedgit" },
    scopes: [],
    actions: [{ name: "pic", kind: "query", description: "One image.", inputSchema: { type: "object", additionalProperties: false, properties: { id: { type: "string" } } } }],
  }),
  "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [{ id: "main", title: "Main", components: [{ type: "View", id: "pic", title: "Pic", source: "pic" }] }] }),
  "worker.ts": `export default { actions: { async pic() { return { html: '<img alt="x" src="/api/files/${id}">' }; } } };`,
});

// Issue #278: a media library's View, a grid of every file's previewUrl.
const VIEW = "media-grid";
const VIEW_KIT: Bundle = {
  "manifest.json": JSON.stringify({
    contractVersion: "0.7",
    name: VIEW,
    displayName: "Media grid",
    version: "1.0.0",
    description: "Thumbnails.",
    author: { name: "morshedgit" },
    scopes: ["media.read"],
    actions: [{ name: "grid", kind: "query", description: "Thumbnails.", inputSchema: { type: "object", additionalProperties: false, properties: { id: { type: "string" } } } }],
  }),
  "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [{ id: "main", title: "Main", components: [{ type: "View", id: "grid", title: "Grid", source: "grid" }] }] }),
  "worker.ts":
    'export default { actions: { async grid(_i: unknown, ctx: { env: Record<string, any> }) { const r = await ctx.env.MEDIA.list({ limit: 100 }); return { html: r.files.map((f: any) => `<img alt="${f.name}" src="${f.previewUrl}">`).join("") }; } } };',
};

after(async () => {
  await mcp?.close().catch(() => {});
  await staffMcp?.close().catch(() => {});
  host?.closeAllConnections();
  await new Promise((r) => host?.close(r));
  await k?.stop();
});

async function connect(who: Session): Promise<Client> {
  const t = await A.post("/mcp/tokens", { userId: who.user.id, label: who.user.role }, owner);
  assert.equal(t.status, 201, JSON.stringify(t.body));
  const c = new Client({ name: "opensignoff-test", version: "1.0.0" });
  await c.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
  return c;
}
async function tool(c: Client, name: string, args: Record<string, unknown>) {
  const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { isError: r.isError === true, value: JSON.parse(r.content.map((x) => x.text).join("")) };
}
async function install(b: Bundle) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
}
async function stub(plugin: string, binding: string, method: string, args: unknown[] = []) {
  const res = await k.post(`/test/plugins/${plugin}/actions/call`, { input: { o: { binding, method, args } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.result as { ok: boolean; value?: any; error?: string };
}
async function stubOk(plugin: string, binding: string, method: string, args: unknown[] = []) {
  const r = await stub(plugin, binding, method, args);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.value;
}
const mailCall = (binding: string, method: string, args: unknown[]) => stubOk(MAIL, binding, method, args);
// A public request, through the public host.
async function pub(path: string) {
  const e = (await k.post("/test/public-loopback", { path })).body as { status: number; headers: [string, string][]; body: string };
  return { status: e.status, headers: Object.fromEntries(e.headers) as Record<string, string>, bytes: Buffer.from(e.body, "base64") };
}
async function card(id: string) {
  const r = await A.get(`/approvals/${id}`, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.approval;
}
async function approve(id: string) {
  const c = await card(id);
  const r = await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest(c.payload) }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.approval.state, "approved");
}
async function uploaded(who: Session, bytes: Buffer, name: string) {
  const r = await A.upload(who, bytes, name);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.file;
}

describe("uploads land in R2 and list for a plugin with media.read", () => {
  test("from the app and over MCP; the plugin sees details and a preview URL, no bytes", async () => {
    const app = await uploaded(owner, PNG, "Shop front.png");
    assert.match(app.id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(
      { name: app.name, contentType: app.contentType, size: app.size, source: app.source, addedBy: app.addedBy, previewUrl: app.previewUrl, publicPath: app.publicPath, public: app.public },
      { name: "Shop-front.png", contentType: "image/png", size: PNG.length, source: "upload", addedBy: owner.user.id, previewUrl: `/api/files/${app.id}`, publicPath: `/_os/m/${app.id}/v1/Shop-front.png`, public: false },
    );
    const viaMcp = await tool(mcp, "upload_file", { name: "menu.pdf", data: PDF.toString("base64") });
    assert.equal(viaMcp.isError, false, JSON.stringify(viaMcp.value));
    const m = viaMcp.value.file;
    assert.equal(m.contentType, "application/pdf");
    assert.equal(m.addedBy, marketer.user.id);

    // The bytes are in R2, read back through the app's own route.
    for (const [f, bytes] of [[app, PNG], [m, PDF]] as const) {
      const res = await fetch(`${k.url.origin}${f.previewUrl}`, { headers: { cookie: staff.cookie } });
      assert.equal(res.status, 200);
      assert.ok(Buffer.from(await res.arrayBuffer()).equals(bytes));
      assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    }
    assert.equal((await fetch(`${k.url.origin}${app.previewUrl}`)).status, 401, "needs a session");

    const listed = await stubOk(LIB, "MEDIA", "list", [{}]);
    const ids = listed.files.map((f: any) => f.id);
    assert.ok(ids.includes(app.id) && ids.includes(m.id), JSON.stringify(ids));
    assert.ok(ids.indexOf(m.id) < ids.indexOf(app.id), "newest first");
    assert.deepEqual((await stubOk(LIB, "MEDIA", "list", [{ type: "pdf" }])).files.map((f: any) => f.id).includes(app.id), false);
    assert.deepEqual((await stubOk(LIB, "MEDIA", "list", [{ text: "SHOP" }])).files.map((f: any) => f.id), [app.id]);
    const one = await stubOk(LIB, "MEDIA", "get", [m.id]);
    assert.equal(one.previewUrl, `/api/files/${m.id}`);
    assert.equal("bytes" in one || "data" in one, false);
    assert.equal(await stubOk(LIB, "MEDIA", "get", ["00000000-0000-4000-8000-000000000000"]), null);
    // Paging: one at a time, the cursor is the last id.
    const p1 = await stubOk(LIB, "MEDIA", "list", [{ limit: 1 }]);
    assert.equal(p1.files.length, 1);
    const p2 = await stubOk(LIB, "MEDIA", "list", [{ limit: 1, after: p1.next }]);
    assert.notEqual(p2.files[0].id, p1.files[0].id);
  });

  test("negative: Staff cannot upload, an unknown type is refused, and a plugin without media.read has no MEDIA", async () => {
    assert.equal((await A.upload(staff, PNG, "x.png")).status, 403);
    const st = await tool(staffMcp, "upload_file", { name: "x.png", data: PNG.toString("base64") });
    assert.equal(st.isError, true);
    const html = await A.upload(owner, Buffer.from("<html><body>x</body></html>"), "x.html");
    assert.equal(html.status, 415, JSON.stringify(html.body));
    assert.equal((await A.upload(owner, Buffer.alloc(0), "empty.png")).status, 400);
    // A JSON body to the upload route, or one without the Origin, is refused.
    assert.equal((await A.post("/files", { name: "x" }, owner)).status, 415);
    const noOrigin = await fetch(`${k.url.origin}/api/files?name=x.png`, { method: "POST", headers: { "content-type": "application/octet-stream", cookie: owner.cookie }, body: PNG });
    assert.equal(noOrigin.status, 403);
    const keys = async (name: string) => (await k.post(`/test/plugins/${name}/actions/envKeys`, { input: {} })).body.result as string[];
    assert.ok((await keys(LIB)).includes("MEDIA"));
    assert.equal((await keys(NONE)).includes("MEDIA"), false);
    assert.match((await stub(LIB, "MEDIA", "import", [{ url: "https://files.example.com/menu.pdf" }])).error!, /import/);
  });

  test("an SVG is stored, but served as a download with a sandbox CSP, never as active content", async () => {
    const svg = await uploaded(owner, SVG, "logo.svg");
    assert.equal(svg.contentType, "image/svg+xml");
    const res = await fetch(`${k.url.origin}${svg.previewUrl}`, { headers: { cookie: owner.cookie } });
    assert.equal(res.headers.get("content-disposition"), `attachment; filename="logo.svg"`);
    assert.equal(res.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    // A raster type is shown inline.
    const png = await uploaded(owner, PNG, "a.png");
    assert.match((await fetch(`${k.url.origin}${png.previewUrl}`, { headers: { cookie: owner.cookie } })).headers.get("content-disposition")!, /^inline/);
  });
});

describe("a View shows images through short-lived signed URLs (issue #278)", () => {
  const srcOf = (html: string, name: string) => /src="([^"]+)"/.exec(html.split(`alt="${name}"`)[1] ?? "")?.[1];
  test("the View's frame gets a signed URL for a raster image; it loads with no cookie, inline, nosniff and sandboxed", async () => {
    const png = await uploaded(owner, PNG, "thumb.png");
    const svg = await uploaded(owner, SVG, "thumb.svg");
    // The plugin itself only ever sees the plain URL.
    assert.equal((await stubOk(LIB, "MEDIA", "get", [png.id])).previewUrl, `/api/files/${png.id}`);
    const html = String((await A.get(`/plugins/${VIEW}/views/grid`, staff)).body);
    const src = srcOf(html, "thumb.png")!;
    assert.match(src, new RegExp(`^/api/files/${png.id}\\?exp=\\d+&sig=[A-Za-z0-9_-]{43}$`));
    const exp = Number(new URL(src, k.url).searchParams.get("exp"));
    const now = Date.now() / 1000;
    assert.ok(exp > now + 9 * 60 && exp <= now + 10 * 60 + 5, String(exp - now));
    // Not an image shown in place: the SVG's URL stays plain.
    assert.equal(srcOf(html, "thumb.svg"), `/api/files/${svg.id}`);
    const res = await fetch(`${k.url.origin}${src}`);
    assert.equal(res.status, 200);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG);
    assert.match(res.headers.get("content-disposition")!, /^inline/);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    // The details route never takes a signature.
    assert.equal((await fetch(`${k.url.origin}/api/files/${png.id}/info${new URL(src, k.url).search}`)).status, 401);
  });

  test("negative: a View of a plugin without media.read gets the plain, unsigned URL", async () => {
    const png = await uploaded(owner, PNG, "unread.png");
    await install(noReadViewKit(png.id));
    const html = String((await A.get(`/plugins/${NO_READ_VIEW}/views/pic`, staff)).body);
    assert.match(html, new RegExp(`src="/api/files/${png.id}"`));
    assert.doesNotMatch(html, /sig=/);
  });

  test("negative: no session and no signature is 401; a tampered, moved or expired signature is 403; a signed SVG is not served", async () => {
    const png = await uploaded(owner, PNG, "guarded.png");
    const other = await uploaded(owner, PNG, "other.png");
    const svg = await uploaded(owner, SVG, "guarded.svg");
    const get = (path: string, cookie?: string) => fetch(`${k.url.origin}${path}`, cookie ? { headers: { cookie } } : {});
    const plain = await get(`/api/files/${png.id}`);
    assert.equal(plain.status, 401);
    assert.equal((await plain.json()).error.code, "auth.required");
    const now = Math.floor(Date.now() / 1000);
    const good = await signFileUrl(TEST_SECRETS, png.id, now + 600);
    assert.equal((await get(good)).status, 200);
    const sig = new URL(good, k.url).searchParams.get("sig")!;
    const bad = [
      `/api/files/${png.id}?exp=${now + 600}&sig=${sig[0] === "A" ? "B" : "A"}${sig.slice(1)}`,
      // The same bytes spelled another way: the last character's unused
      // low bits set differently.
      `/api/files/${png.id}?exp=${now + 600}&sig=${sig.slice(0, -1)}${B64URL[B64URL.indexOf(sig.at(-1)!) ^ 1]}`,
      `/api/files/${png.id}?exp=${now + 601}&sig=${sig}`,
      `/api/files/${other.id}?exp=${now + 600}&sig=${sig}`,
      await signFileUrl(TEST_SECRETS, png.id, now - 1),
      await signFileUrl(TEST_SECRETS, png.id, now + 24 * 3600),
      `/api/files/${png.id}?sig=${sig}`,
      `/api/files/${png.id}?exp=${now + 600}`,
    ];
    for (const path of bad) {
      const r = await get(path);
      assert.equal(r.status, 403, path);
      assert.equal((await r.json()).error.code, "file.signature");
      // A session does not rescue a bad signature.
      assert.equal((await get(path, owner.cookie)).status, 403, path);
    }
    // Issue #374: a good signature on a file that is not shown in place, or
    // on no file at all, is a 404; it never goes on to the session check,
    // so the cookie never gets such a file served through a signed address.
    const signedSvg = await signFileUrl(TEST_SECRETS, svg.id, now + 600);
    assert.equal((await get(signedSvg)).status, 404);
    const withCookie = await get(signedSvg, owner.cookie);
    assert.equal(withCookie.status, 404);
    assert.equal((await withCookie.json()).error.code, "file.unknown");
    const gone = await signFileUrl(TEST_SECRETS, "00000000-0000-4000-8000-000000000000", now + 600);
    assert.equal((await get(gone, owner.cookie)).status, 404);
  });

  test("a page on another host of this site (Sec-Fetch-Site same-site or cross-site) gets a signed raster file and nothing else (issue #374)", async () => {
    const png = await uploaded(owner, PNG, "framed.png");
    const svg = await uploaded(owner, SVG, "framed.svg");
    const now = Math.floor(Date.now() / 1000);
    const get = (path: string, site: string) => fetch(`${k.url.origin}${path}`, { headers: { cookie: owner.cookie, "sec-fetch-site": site } });
    for (const site of ["same-site", "cross-site"]) {
      assert.equal((await get(await signFileUrl(TEST_SECRETS, png.id, now + 600), site)).status, 200, site);
      const unsigned = await get(`/api/files/${png.id}`, site);
      assert.equal(unsigned.status, 403, site);
      assert.equal((await unsigned.json()).error.code, "csrf.site");
      const expOnly = await get(`/api/files/${png.id}?exp=${now + 600}`, site);
      assert.equal(expOnly.status, 403, site);
      assert.equal((await expOnly.json()).error.code, "file.signature");
      const nonRaster = await get(await signFileUrl(TEST_SECRETS, svg.id, now + 600), site);
      assert.equal(nonRaster.status, 404, site);
      assert.equal((await nonRaster.json()).error.code, "file.unknown");
      assert.equal((await get(await signFileUrl(TEST_SECRETS, "00000000-0000-4000-8000-000000000000", now + 600), site)).status, 404, site);
    }
  });
});

describe("MEDIA.import copies a file from an allowed host", () => {
  test("from http.allowedHosts: fetched once, type checked, stored with its source", async () => {
    hits.length = 0;
    const f = await stubOk(SRC, "MEDIA", "import", [{ url: "https://files.example.com/menu.pdf" }]);
    assert.deepEqual(hits, ["/menu.pdf"]);
    assert.deepEqual(
      { name: f.name, contentType: f.contentType, size: f.size, source: f.source, plugin: f.plugin, sourceUrl: f.sourceUrl, public: f.public },
      { name: "menu.pdf", contentType: "application/pdf", size: PDF.length, source: "import", plugin: SRC, sourceUrl: "https://files.example.com/menu.pdf", public: false },
    );
    const named = await stubOk(SRC, "MEDIA", "import", [{ url: "https://files.example.com/logo", name: "logo" }]);
    assert.equal(named.name, "logo.png", "the extension follows the type found in the bytes");
    const res = await fetch(`${k.url.origin}${f.previewUrl}`, { headers: { cookie: owner.cookie } });
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(PDF), "the copy is in R2");
    assert.ok((await stubOk(LIB, "MEDIA", "list", [{}])).files.some((x: any) => x.id === f.id));
  });

  test("a large file with a stated length streams to R2; a chunked one is read with no length; a bad %-escape and a query do not break the name or stay in sourceUrl", async () => {
    const big = await stubOk(SRC, "MEDIA", "import", [{ url: "https://files.example.com/big.png" }]);
    assert.deepEqual([big.contentType, big.size], ["image/png", BIG_PNG.length]);
    const back = await fetch(`${k.url.origin}${big.previewUrl}`, { headers: { cookie: owner.cookie } });
    assert.ok(Buffer.from(await back.arrayBuffer()).equals(BIG_PNG), "the streamed bytes, whole");
    const chunked = await stubOk(SRC, "MEDIA", "import", [{ url: "https://files.example.com/chunked.pdf" }]);
    assert.deepEqual([chunked.contentType, chunked.size], ["application/pdf", PDF.length + 1500]);
    const bad = await stubOk(SRC, "MEDIA", "import", [{ url: "https://files.example.com/bad%E0%A4%A.pdf?token=secret#part" }]);
    assert.match(bad.name, /^[A-Za-z0-9][A-Za-z0-9._-]*\.pdf$/);
    assert.equal(bad.sourceUrl, "https://files.example.com/bad%E0%A4%A.pdf", "no query or fragment kept");
    // From the app: a streamed body with no length, and a large one with a length.
    const stream = await fetch(`${k.url.origin}/api/files?name=s.pdf`, { method: "POST", headers: { "content-type": "application/octet-stream", origin: k.url.origin, cookie: owner.cookie }, body: new Blob([PDF]).stream(), duplex: "half" } as RequestInit);
    assert.equal(stream.status, 201, await stream.clone().text());
    const up = await A.upload(owner, BIG_PNG, "big.png");
    assert.equal(up.status, 201, JSON.stringify(up.body));
    assert.equal(up.body.file.size, BIG_PNG.length);
  });

  test("negative: any other host, plain http, a redirect, an unknown type or a missing file is refused and nothing is stored", async () => {
    const before = (await stubOk(LIB, "MEDIA", "list", [{ limit: 100 }])).files.length;
    hits.length = 0;
    const cases: [string, RegExp][] = [
      ["https://other.example.com/menu.pdf", /allowed hosts/],
      ["http://files.example.com/menu.pdf", /https/],
      ["https://files.example.com/moved.pdf", /redirect/],
      ["https://files.example.com/page.html", /type/],
      ["https://files.example.com/none.pdf", /404/],
    ];
    for (const [url, re] of cases) {
      const r = await stub(SRC, "MEDIA", "import", [{ url }]);
      assert.equal(r.ok, false, url);
      assert.match(r.error!, re, url);
    }
    assert.equal(hits.includes("/menu.pdf"), false, "the other host was never fetched");
    assert.equal((await stubOk(LIB, "MEDIA", "list", [{ limit: 100 }])).files.length, before);
    assert.match((await stub(SRC, "MEDIA", "import", [{ url: "https://files.example.com/menu.pdf", credential: "k" }])).error!, /unknown field credential/);
    assert.match((await stub(SRC, "MEDIA", "list", [{}])).error!, /list/);
  });
});

describe("public only once an approved page or email uses it", () => {
  test("a file used in an approved email becomes public and is served from R2; a file used nowhere approved is not", async () => {
    const used = await uploaded(owner, PNG, "banner.png");
    const doc = await uploaded(owner, PDF, "terms.pdf");
    const unused = await uploaded(owner, PNG, "unused.png");
    const contact = (await mailCall("CRM", "upsertContact", [{ email: "media@example.com" }])).contact.id;
    const html = `<p>Hello</p><img src="https://example.com${used.publicPath}" alt="b"><a href="https://example.com${doc.publicPath}">Terms</a>`;
    const t = await askMail(mailCall, MAIL, { to: [contact], purpose: "transactional", subject: "Your visit", html, text: "Hello" });

    // The card lists the files before anyone approves; nothing is public yet.
    const c = await card(t.approvalId);
    assert.deepEqual(c.payload.files.map((f: any) => [f.id, f.name, f.contentType, f.size]), [
      [used.id, "banner.png", "image/png", PNG.length],
      [doc.id, "terms.pdf", "application/pdf", PDF.length],
    ]);
    assert.deepEqual(approvalProblems(c), [], "the shell offers Approve on the card");
    for (const f of [used, doc]) assert.equal((await pub(f.publicPath)).status, 404, `${f.name} before approval`);
    const got = await tool(mcp, "get_approval", { approvalId: t.approvalId });
    assert.ok(JSON.stringify(got.value).includes("banner.png"), "MCP shows the files too");

    await approve(t.approvalId);
    const img = await pub(used.publicPath);
    assert.equal(img.status, 200);
    assert.ok(img.bytes.equals(PNG), "the bytes from R2");
    assert.equal(img.headers["content-type"], "image/png");
    assert.equal(img.headers["cache-control"], "public, max-age=86400");
    assert.equal(img.headers["set-cookie"], undefined);
    const pdf = await pub(doc.publicPath);
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers["content-disposition"], `attachment; filename="terms.pdf"`, "a non-image is a download");
    assert.equal((await stubOk(LIB, "MEDIA", "get", [used.id])).public, true);

    assert.equal((await pub(unused.publicPath)).status, 404, "used nowhere approved");
    assert.equal((await pub(`/_os/m/${used.id}/v1/other.png`)).status, 404, "only under its own name");
  });

  test("a file in an approved page becomes public; one only in a pending page does not", async () => {
    const live = await uploaded(owner, PNG, "hero.png");
    const pending = await uploaded(owner, PNG, "draft.png");
    const t1 = await stubOk(MAIL, "GATE", "publish", [{ path: "/media-live", title: "Live", html: `<img src="${live.publicPath}" alt="x">` }]);
    assert.deepEqual((await card(t1.approvalId)).payload.files.map((f: any) => f.id), [live.id]);
    await approve(t1.approvalId);
    await stubOk(MAIL, "GATE", "publish", [{ path: "/media-pending", title: "Pending", html: `<img src="${pending.publicPath}" alt="x">` }]);
    assert.equal((await pub(live.publicPath)).status, 200);
    assert.equal((await pub(pending.publicPath)).status, 404);
  });
});

describe("a plugin form's file field", () => {
  test("validates in a real bundle: the field is a string property of the action, which gets the file's id", () => {
    const b = bundle({ name: "menu-forms", scopes: ["media.read"], actions: ["saveMenu"] });
    const m = JSON.parse(b["manifest.json"]);
    m.actions[0].inputSchema = { type: "object", properties: { menu: { type: "string" } }, required: ["menu"], additionalProperties: false };
    b["manifest.json"] = JSON.stringify(m);
    b["ui.json"] = JSON.stringify({ contractVersion: "0.7", pages: [{ id: "menus", title: "Menus", components: [{ type: "Form", id: "menu", action: "saveMenu", fields: [{ name: "menu", label: "Menu", input: "file", required: true }] }] }] });
    const r = validateBundle(b);
    assert.deepEqual(r.errors, []);
    b["ui.json"] = b["ui.json"].replace('"input":"file"', '"input":"upload"');
    assert.equal(validateBundle(b).ok, false, "an unknown input is refused");
  });
});

describe("limits are settings", () => {
  test("25 MiB is the most an Owner can set; over the limit, a chunked import and a long base64 upload are refused before they are read or decoded", async () => {
    const now = (await A.get("/settings/files", owner)).body.settings;
    assert.equal((await A.post("/settings/files", { maxFileBytes: 25 * 1024 * 1024 + 1 }, owner)).status, 400);
    assert.equal((await A.post("/settings/files", { maxFileBytes: 1024 }, owner)).status, 200);
    try {
      const r = await stub(SRC, "MEDIA", "import", [{ url: "https://files.example.com/chunked.pdf" }]);
      assert.match(r.error!, /at most 1 KiB/);
      // Not base64 at all, but too long: the length is refused first.
      const long = await tool(mcp, "upload_file", { name: "x.png", data: "!".repeat(base64Length(1024) + 4) });
      assert.equal(long.isError, true);
      assert.equal(long.value.error.code, "file.too_large", JSON.stringify(long.value));
      const fits = await tool(mcp, "upload_file", { name: "x.pdf", data: PDF.toString("base64") });
      assert.equal(fits.isError, false, JSON.stringify(fits.value));
      assert.equal((await tool(mcp, "upload_file", { name: "x.pdf", data: "!!!!" })).value.error.code, "input.invalid");
    } finally {
      await A.post("/settings/files", { maxFileBytes: now.maxFileBytes }, owner);
    }
    const t = (await mcp.listTools()).tools.find((x) => x.name === "upload_file")!;
    assert.equal((t.inputSchema.properties as any).data.maxLength, base64Length(25 * 1024 * 1024));
  });

  test("an Owner sets the size per file and the quota; a larger file is refused", async () => {
    const now = await A.get("/settings/files", marketer);
    assert.equal(now.status, 200);
    assert.equal(now.body.settings.maxFileBytes, 25 * 1024 * 1024);
    assert.ok(now.body.usage.files > 0 && now.body.usage.bytes > 0, JSON.stringify(now.body));
    assert.equal((await A.post("/settings/files", { maxFileBytes: 16, quotaBytes: now.body.settings.quotaBytes }, marketer)).status, 403);
    assert.equal((await A.post("/settings/files", { maxFileBytes: 200 * 1024 * 1024, quotaBytes: now.body.settings.quotaBytes }, owner)).status, 400);
    const set = await A.post("/settings/files", { maxFileBytes: 1024, quotaBytes: now.body.settings.quotaBytes }, owner);
    assert.equal(set.status, 200, JSON.stringify(set.body));
    const big = await A.upload(owner, Buffer.concat([PNG, Buffer.alloc(1024)]), "big.png");
    assert.equal(big.status, 413);
    assert.equal(big.body.error.code, "file.too_large");
    assert.equal((await A.upload(owner, Buffer.concat([PNG, Buffer.alloc(900)]), "fits.png")).status, 201, "under the limit");
    // The quota: the workspace already holds over 1 KiB, so the smallest quota is full.
    const q = await A.post("/settings/files", { maxFileBytes: 1024, quotaBytes: 1024 }, owner);
    assert.equal(q.status, 200, JSON.stringify(q.body));
    const over = await A.upload(owner, Buffer.from("tiny text"), "t.txt");
    assert.equal(over.status, 413);
    assert.equal(over.body.error.code, "files.quota");
    assert.match((await stub(SRC, "MEDIA", "import", [{ url: "https://files.example.com/menu.pdf" }])).error!, /quota|limit|space/);
    await A.post("/settings/files", { maxFileBytes: now.body.settings.maxFileBytes, quotaBytes: now.body.settings.quotaBytes }, owner);
  });
});
