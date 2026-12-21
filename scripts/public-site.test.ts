// Issue #77, #374: the public router on the public host (docs/public.md
// sections 2, 3, 5 and 8). The kernel runs with PUBLIC_ORIGIN
// https://example.com and its app host 127.0.0.1 (scripts/harness.ts).
// Every public request in this file goes to the kernel's own server over
// HTTP with Host: example.com, so through the asset layer and the host map
// (worker/kernel/host-dispatch.ts), the way a visitor's request arrives.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import type { Bundle } from "../contract/v0/validate.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { ERROR_TEXT, NOT_FOUND_TEXT, pageHeaders, publicTarget, servePublic } from "../worker/kernel/public-site.ts";
import { startKernel, TEST_SECRETS, type Started } from "./harness.ts";
import { api, bundle, type Session } from "./kit.ts";

const ORIGIN = "https://example.com";
const PUBLIC_HOST = "example.com";
let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let mcpToken: string;

before(async () => {
  k = await startKernel({ vars: { PUBLIC_ORIGIN: ORIGIN } });
  A = api(k);
  owner = await A.setup();
  const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "public-site" }, owner);
  assert.equal(t.status, 201, JSON.stringify(t.body));
  mcpToken = t.body.token;
  await publishFixture();
});

after(async () => {
  await k?.stop();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type Envelope = { status: number; headers: [string, string][]; setCookies: string[]; body: string; seenPath: string };
type Pub = { status: number; headers: Record<string, string>; setCookies: string[]; bytes: Buffer; text: string; seenPath: string };

const toPub = (e: Envelope): Pub => {
  const bytes = Buffer.from(e.body, "base64");
  return { status: e.status, headers: Object.fromEntries(e.headers), setCookies: e.setCookies, bytes, text: bytes.toString("utf8"), seenPath: e.seenPath };
};

// Headers the local dev server adds to every answer; not the Worker's.
const TRANSPORT = new Set(["date", "connection", "keep-alive", "transfer-encoding"]);

// A request to the public host over HTTP, the request line carrying the
// path exactly as given (fetch would resolve "..", "." and "%2e" segments
// before sending). `seenPath` is the path as sent.
// A body always goes with its Content-Length (issue #434): for DELETE,
// OPTIONS and GET, node:http neither chunks a body nor counts one written
// with write(), so "a=b" went out unframed on the kept-alive socket, and the
// next request on it arrived as "a=bOPTIONS /path ...", which the dev
// server answered 400 before the Worker saw it.
function pub(path: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Pub> {
  return new Promise((resolve, reject) => {
    const length = o.body === undefined ? {} : { "content-length": String(Buffer.byteLength(o.body)) };
    const req = httpRequest({ host: k.url.hostname, port: k.url.port, path, method: o.method ?? "GET", headers: { ...o.headers, ...length, host: PUBLIC_HOST } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const bytes = Buffer.concat(chunks);
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(res.headers)) if (!TRANSPORT.has(name) && name !== "set-cookie" && value !== undefined) headers[name] = Array.isArray(value) ? value.join(", ") : value;
        resolve({ status: res.statusCode ?? 0, headers, setCookies: res.headers["set-cookie"] ?? [], bytes, text: bytes.toString("utf8"), seenPath: path });
      });
    });
    req.on("error", reject);
    if (o.body !== undefined) req.write(o.body);
    req.end();
  });
}

// In-process through the standalone dispatcher (/test/public-loopback):
// the URL parser has resolved the path, and `seenPath` is what it became.
const pubRaw = async (rawPath: string): Promise<Pub> => toPub((await k.post("/test/public-loopback", { path: rawPath })).body);

const PLAIN_HEADERS = { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" };

// The router's own 404, fingerprinted: its fixed text and exactly its
// headers. An answer from the dev registry or an asset layer does not match.
function assertRouter404(r: Pub, what: string) {
  assert.equal(r.status, 404, `${what}: status (the site saw ${r.seenPath.slice(0, 80)})`);
  assert.equal(r.text, what.startsWith("HEAD ") ? "" : NOT_FOUND_TEXT, `${what}: the router's own 404 text`);
  const { "content-length": _length, ...headers } = r.headers;
  assert.deepEqual(headers, PLAIN_HEADERS, `${what}: the router's own 404 headers`);
  assert.deepEqual(r.setCookies, [], `${what}: no cookie`);
}

let counter = 0;
const uniqueName = () => `pub-${process.pid % 1000}-${++counter}`;
const freshPath = () => `/pub${process.pid % 1000}-${++counter}`;

function pagesBundle(name: string): Bundle {
  return bundle({ name, version: "1.0.0", scopes: ["gate.publish"] });
}

async function install(b: Bundle) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const okr = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
  assert.equal(okr.body.approval.result?.value?.ok, true, JSON.stringify(okr.body));
}

async function publishTicket(name: string, page: Record<string, unknown>): Promise<string> {
  const res = await k.post(`/test/plugins/${name}/actions/call`, { input: { o: { binding: "GATE", method: "publish", args: [page] } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const r = res.body.result;
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.value.status, "pending_approval", JSON.stringify(r.value));
  return r.value.approvalId;
}

async function approve(id: string) {
  const list = (await A.get("/approvals?state=all", owner)).body.approvals as { approvalId: string; payload: any }[];
  assert.ok(list.some((x) => x.approvalId === id), `approval ${id} is in the inbox`);
  // The digest of the card as opened: the list carries a page sign-off as a summary (issue #93).
  const a = (await A.get(`/approvals/${id}`, owner)).body.approval as { payload: any };
  const r = await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest(a.payload) }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.approval.state, "approved");
  assert.equal(r.body.approval.failure, undefined, JSON.stringify(r.body));
}

const publishLive = async (name: string, page: Record<string, unknown>) => approve(await publishTicket(name, page));
const live = async (path: string) => (await k.get(`/test/pages/live?path=${encodeURIComponent(path)}`)).body.page;
const unpublish = async (path: string) => assert.equal((await A.post("/pages/unpublish", { path }, owner)).status, 200);

// A real (if tiny) PNG and a second, different one.
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const PNG2 = Buffer.from("89504e470d0a1a0a0000000d4948445200", "hex");
// Issue #262: the file itself as the body; returns the file's id.
const EXT: Record<string, string> = { "image/png": "png", "image/svg+xml": "svg", "application/pdf": "pdf", "text/plain": "txt" };
const names = new Map<string, string>();
async function upload(contentType = "image/png", bytes: Buffer = PNG): Promise<string> {
  const res = await fetch(`${k.url.origin}/api/files?name=pic.${EXT[contentType]}`, { method: "POST", headers: { "content-type": "application/octet-stream", origin: k.url.origin, cookie: owner.cookie }, body: bytes });
  const body = (await res.json()) as any;
  assert.equal(res.status, 201, JSON.stringify(body));
  names.set(body.file.id, body.file.name);
  return body.file.id;
}
// A file's public path, /_os/m/<id>/v<n>/<name> (issue #297).
const fp = (id: string) => `/_os/m/${id}/v1/${names.get(id) ?? "pic.png"}`;

// One page live for the tests that only read.
let plugin: string;
let pagePath: string;
let pageImage: string;
let cssImage: string;
async function publishFixture() {
  plugin = uniqueName();
  await install(pagesBundle(plugin));
  pagePath = freshPath();
  pageImage = await upload();
  cssImage = await upload("image/png", PNG2);
  await publishLive(plugin, {
    path: pagePath,
    title: "Holidays",
    html: `<h1>Holidays</h1><p>Book &amp; save</p><img src="${fp(pageImage)}" alt="pic"><p><a href="https://evil.test/x">x</a></p>`,
    css: `h1 { color: red } p { background: url(${fp(cssImage)}) }`,
  });
}

// ---------------------------------------------------------------------------
// The route table
// ---------------------------------------------------------------------------

describe("the route table", () => {
  test("Hono registered exactly the declared routes, the form posts among them", async () => {
    const r = (await k.get("/test/public-routes")).body as { routes: { method: string; path: string }[]; registered: { method: string; path: string }[] };
    const declared = r.routes.map((x) => `${x.method} ${x.path}`).sort();
    assert.deepEqual(declared, ["GET /*", "GET /_os/c/:token", "GET /_os/h/*", "GET /_os/m/:fileId/:version/:name", "GET /_os/o/:token", "GET /_os/s/:token", "GET /_os/u/:token", "OPTIONS /_os/h/*", "POST /_os/f/*", "POST /_os/h/*", "POST /_os/p/:provider", "POST /_os/u/:token"]);
    assert.deepEqual(r.registered.map((x) => `${x.method} ${x.path}`).sort(), declared);
  });

  test("publicTarget classifies raw paths: only an exact page path or an exact file path", () => {
    const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
    assert.deepEqual(publicTarget("/holidays"), { kind: "page", path: "/holidays" });
    assert.deepEqual(publicTarget("/a/b-2"), { kind: "page", path: "/a/b-2" });
    assert.deepEqual(publicTarget(`/_os/m/${id}/v1/pic.png`), { kind: "file", fileId: id, version: 1, name: "pic.png" });
    assert.deepEqual(publicTarget(`/_os/m/${id}/v12/Menu-2026_v2.pdf`), { kind: "file", fileId: id, version: 12, name: "Menu-2026_v2.pdf" });
    for (const p of [
      "/",
      "",
      "/Holidays",
      "/HOLIDAYS",
      "/holidays/",
      "//holidays",
      "/a//b",
      "/holidays%2f",
      "/a%2Fb",
      "/a%2fb",
      "/holi%64ays",
      "/%2e%2e/holidays",
      "/a/%2E%2E/holidays",
      "/a/../holidays",
      "/./holidays",
      "/holidays.",
      "/holidays.html",
      "/holidays?x",
      "/holidays#x",
      "/holi days",
      "/holi_days",
      "/_os",
      "/_os/",
      "/_os/f/signup",
      "/_os/m/",
      `/_os/m/${id}`,
      `/_os/m/${id}/`,
      `/_os/m/${id.toUpperCase()}/pic.png`,
      `/_os/m/${id}x/pic.png`,
      `/_os/m/%30${id.slice(1)}/pic.png`,
      `/_os/m//${id}/pic.png`,
      `/_os/m/../m/${id}/pic.png`,
      `/_os/m/${id}/pic.png`,
      `/_os/m/${id}/v0/pic.png`,
      `/_os/m/${id}/v01/pic.png`,
      `/_os/m/${id}/V1/pic.png`,
      `/_os/m/${id}/pic.png/`,
      `/_os/m/${id}/pic.png/x`,
      `/_os/m/${id}/.png`,
      `/_os/m/${id}/pic%20x.png`,
      `/_os/a/${id}`,
      `/_OS/m/${id}/pic.png`,
      "/index.html",
      "/_astro/x.js",
      "/\\holidays",
      `/${"a".repeat(100)}`,
      `/${"a".repeat(10_000)}`,
    ]) {
      assert.equal(publicTarget(p), null, JSON.stringify(p.length > 60 ? `${p.slice(0, 60)}... (${p.length})` : p));
    }
    // Paths such as /api/me or /mcp are valid page paths on the public host:
    // the router looks them up as pages and finds none (the host tests below
    // show the kernel API is never behind them there).
    assert.deepEqual(publicTarget("/api/me"), { kind: "page", path: "/api/me" });
    assert.deepEqual(publicTarget(`/${"a".repeat(99)}`), { kind: "page", path: `/${"a".repeat(99)}` }, "100 characters is the longest page path");
  });
});

// ---------------------------------------------------------------------------
// Nothing but the public routes on the public host (docs/public.md 2, 12)
// ---------------------------------------------------------------------------

describe("the public host serves only the public router (issue #374)", () => {
  test("positive control: the app host serves the shell's files and the API", async () => {
    const files = readdirSync(fileURLToPath(new URL("../dist/_os/app/_astro/", import.meta.url)));
    assert.ok(files.length > 0, "the shell is built (npm run build) so the asset checks below are not vacuous");
    const index = await k.request("GET", "/");
    assert.equal(index.status, 200);
    assert.match(String(index.body), /<!DOCTYPE html>|<!doctype html>/);
    for (const f of files) assert.equal((await k.request("GET", `/_os/app/_astro/${f}`)).status, 200, `/_os/app/_astro/${f} on the app host`);
    assert.equal((await A.get("/me", owner)).status, 200, "the owner's cookie is a working session");
  });

  test("static assets, /api, /mcp, /test and /spike are the router's 404 on the public host, even with a valid session and token", async () => {
    const files = readdirSync(fileURLToPath(new URL("../dist/_os/app/_astro/", import.meta.url)));
    const creds = { cookie: owner.cookie, authorization: `Bearer ${mcpToken}` };
    const paths = ["/", "/index.html", "/_os/app/", "/_os/app/index.html", ...files.map((f) => `/_os/app/_astro/${f}`), "/api/me", "/api/pages", "/mcp", "/test/public-routes", `/test/pages/live?path=${pagePath}`, "/spike/compile"];
    for (const p of paths) {
      assertRouter404(await pub(p), `GET ${p}`);
      assertRouter404(await pub(p, { headers: creds }), `GET ${p} with a session and a token`);
    }
    const mcp = await pub("/mcp", { method: "POST", headers: { ...creds, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    assertRouter404(mcp, "POST /mcp with a token");
    const write = await pub("/api/pages/unpublish", { method: "POST", headers: { ...creds, "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ path: pagePath }) });
    assertRouter404(write, "POST /api/pages/unpublish with a session");
    assert.ok(await live(pagePath), "the page is still live");
  });

  test("every method on a page or image path: only GET and HEAD of a live page or image answer", async () => {
    const targets = [pagePath, fp(pageImage), "/nothing-here"];
    for (const path of targets) {
      for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
        const body = method === "OPTIONS" ? undefined : "a=b";
        const r = await pub(path, { method, body, headers: body ? { "content-type": "application/x-www-form-urlencoded" } : undefined });
        assertRouter404(r, `${method} ${path}`);
      }
    }
    assertRouter404(await pub("/_os/f/signup"), "GET /_os/f/signup");
    assertRouter404(await pub("/nothing-here"), "GET /nothing-here");
    assertRouter404(await pub("/nothing-here", { method: "HEAD" }), "HEAD /nothing-here");
  });

  test("the app host serves no public route: pages, files, forms, hooks and email links are 404", async () => {
    for (const p of [pagePath, fp(pageImage), `/_os/f${pagePath}`, "/_os/h/x/y", "/_os/h/_token/x/y", "/_os/u/t", "/_os/c/t", "/_os/o/t", "/_os/p/generic", "/_os/s/t"]) {
      for (const method of ["GET", "POST"]) assert.equal((await k.request(method, p, method === "POST" ? { body: "a=b", headers: { "content-type": "application/x-www-form-urlencoded" } } : {})).status, 404, `${method} ${p} on the app host`);
    }
  });

  test("any other host serves nothing", async () => {
    const other = (path: string) =>
      new Promise<number>((resolve, reject) => {
        const req = httpRequest({ host: k.url.hostname, port: k.url.port, path, headers: { host: "other.example.net" } }, (res) => (res.resume(), resolve(res.statusCode ?? 0)));
        req.on("error", reject);
        req.end();
      });
    for (const p of ["/", "/api/me", "/mcp", pagePath, fp(pageImage)]) assert.equal(await other(p), 404, p);
  });

  test("a state-changing API request from another origin is refused, even with a valid session", async () => {
    const r = await k.request("POST", "/api/pages/unpublish", { body: { path: pagePath }, headers: { "content-type": "application/json", cookie: owner.cookie, origin: ORIGIN } });
    assert.equal(r.status, 403, JSON.stringify(r.body));
    assert.equal(r.body.error.code, "csrf.origin");
    assert.ok(await live(pagePath), "the page is still live");
    const sameOrigin = await k.request("GET", "/api/me", { headers: { cookie: owner.cookie } });
    assert.equal(sameOrigin.status, 200, "the session itself works on the app host");
  });

  test("the public host ignores the sign-in cookie: a page answers the same with and without it, and sets none", async () => {
    const plain = await pub(pagePath);
    const withCookie = await pub(pagePath, { headers: { cookie: owner.cookie } });
    assert.equal(withCookie.status, 200);
    assert.deepEqual(withCookie.headers, plain.headers);
    assert.ok(withCookie.bytes.equals(plain.bytes));
    assert.deepEqual(withCookie.setCookies, []);
  });
});

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

describe("a published page", () => {
  test("serves the stored bytes with exactly the page header set", async () => {
    const page = await live(pagePath);
    const r = await pub(pagePath);
    assert.equal(r.status, 200);
    assert.equal(r.text, page.document, "the approved bytes, unchanged");
    assert.deepEqual(r.headers, pageHeaders());
    assert.deepEqual(r.setCookies, []);
  });

  test("HEAD answers like GET with no body; a query string (UTM) does not change the page", async () => {
    const get = await pub(pagePath);
    const head = await pub(pagePath, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.bytes.length, 0);
    assert.deepEqual(head.headers, get.headers);
    const utm = await pub(`${pagePath}?utm_source=news&utm_campaign=x`);
    assert.equal(utm.status, 200);
    assert.equal(utm.text, get.text);
  });

  test("a request with business cookies and credentials gets exactly what one without gets", async () => {
    const jar = { cookie: `${owner.cookie}; shop_session=abc; cart=1`, authorization: `Bearer ${mcpToken}` };
    for (const p of [pagePath, fp(pageImage), "/nothing-here", "/api/me", "/_os/f/signup"]) {
      const plain = await pub(p);
      const withCookies = await pub(p, { headers: jar });
      assert.equal(withCookies.status, plain.status, p);
      assert.deepEqual(withCookies.headers, plain.headers, p);
      assert.ok(withCookies.bytes.equals(plain.bytes), p);
      assert.deepEqual(withCookies.setCookies, [], p);
    }
  });

  test("an unpublished page is 404 on the next request", async () => {
    const name = uniqueName();
    await install(pagesBundle(name));
    const path = freshPath();
    await publishLive(name, { path, title: "Gone soon", html: "<p>Soon gone</p>" });
    assert.equal((await pub(path)).status, 200);
    await unpublish(path);
    assertRouter404(await pub(path), "the page right after unpublish");
  });

  test("a pending page is not served; a replaced version serves the new bytes", async () => {
    const name = uniqueName();
    await install(pagesBundle(name));
    const path = freshPath();
    await publishTicket(name, { path, title: "Pending", html: "<p>Pending</p>" });
    assertRouter404(await pub(path), "a page whose ticket waits");
    await publishLive(name, { path, title: "One", html: "<p>One</p>" });
    await publishLive(name, { path, title: "Two", html: "<p>Two</p>" });
    const r = await pub(path);
    assert.equal(r.status, 200);
    assert.match(r.text, /<p>Two<\/p>/);
    assert.doesNotMatch(r.text, /<p>One<\/p>/);
  });
});

// ---------------------------------------------------------------------------
// Path spellings: nothing but the exact canonical path serves a page
// ---------------------------------------------------------------------------

describe("path spellings on the public host", () => {
  test("case, trailing slash, double slash, encoded characters and long paths are 404", async () => {
    const enc = (s: string) => s.replace(/-/g, "%2d");
    const spellings = [
      pagePath.toUpperCase(),
      pagePath.replace("pub", "Pub"),
      `${pagePath}/`,
      `${pagePath}//`,
      enc(pagePath),
      `${pagePath}%2f`,
      `${pagePath}%2F`,
      `/pub%2F${pagePath.slice(4)}`,
      `${pagePath}.html`,
      `${pagePath}%00`,
      `${pagePath};x`,
      `${pagePath}/index.html`,
      `/${"a".repeat(101)}`,
      `/${"a".repeat(8000)}`,
    ];
    for (const s of spellings) assertRouter404(await pub(s), JSON.stringify(s.length > 80 ? `${s.slice(0, 80)}... (${s.length})` : s));
  });

  test("a double slash is the router's 404, in-process too, and the page header set is the same", async () => {
    for (const s of [`/${pagePath}`, `${pagePath}//`, `/pub/${pagePath}`.replace("/pub/", "/pub//"), fp(pageImage).replace("/_os/m/", "/_os/m//")]) {
      const r = await pubRaw(s);
      assert.equal(r.seenPath, s, "the double slash reached the dispatcher");
      assertRouter404(r, `in-process ${s}`);
    }
    const overHttp = await pub(pagePath);
    const inProcess = await pubRaw(pagePath);
    assert.equal(inProcess.status, 200);
    assert.deepEqual(inProcess.headers, overHttp.headers);
    assert.ok(inProcess.bytes.equals(overHttp.bytes));
  });

  test("dot segments, also as %2e, are resolved by the URL parser before the router, as a browser resolves them", async () => {
    // The request line carries these bytes; the router sees the parsed URL.
    const seg = pagePath.slice(1);
    for (const raw of [`/x/../${seg}`, `/x/%2e%2e/${seg}`, `/x/%2E%2E/${seg}`, `/./${seg}`, `/%2e/${seg}`]) {
      const r = await pubRaw(raw);
      assert.equal(r.seenPath, pagePath, `${raw} is parsed to ${pagePath} before any Worker code runs`);
      assert.equal(r.status, 200, raw);
    }
    // The same resolution cannot reach outside the public routes.
    for (const raw of ["/_os/../api/me", "/_os/%2e%2e/mcp", `/_os/m/../../index.html`, "/x/../_astro/"]) assertRouter404(await pubRaw(raw), raw);
  });
});

// ---------------------------------------------------------------------------
// Images (docs/public.md section 5)
// ---------------------------------------------------------------------------

describe("images", () => {
  const imageHeaders = (id: string, bytes: Buffer) => ({
    "content-type": "image/png",
    "content-length": String(bytes.length),
    "content-disposition": `inline; filename="${names.get(id)}"`,
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "cache-control": "public, max-age=86400",
  });

  test("an image in an approved page's HTML, and one only in its CSS, serve their bytes with the image headers", async () => {
    for (const [id, bytes] of [[pageImage, PNG], [cssImage, PNG2]] as const) {
      const r = await pub(fp(id));
      assert.equal(r.status, 200, id);
      assert.ok(r.bytes.equals(bytes), "the uploaded bytes");
      assert.deepEqual(r.headers, imageHeaders(id, bytes));
      assert.deepEqual(r.setCookies, []);
      const head = await pub(fp(id), { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(head.bytes.length, 0);
    }
  });

  test("negative: an image no approved page links is 404: unused, only in a pending ticket, an SVG, an unknown id, another spelling", async () => {
    const unused = await upload();
    assertRouter404(await pub(fp(unused)), "an uploaded image no page uses");
    const name = uniqueName();
    await install(pagesBundle(name));
    const pending = await upload();
    await publishTicket(name, { path: freshPath(), title: "Pending", html: `<img src="${fp(pending)}" alt="x">` });
    assertRouter404(await pub(fp(pending)), "an image only in a pending ticket");
    const svg = await upload("image/svg+xml", Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"));
    assertRouter404(await pub(fp(svg)), "an SVG no page uses");
    const pdf = await upload("application/pdf", Buffer.from("%PDF-1.4"));
    assertRouter404(await pub(fp(pdf)), "a PDF no page uses");
    assertRouter404(await pub("/_os/m/00000000-0000-4000-8000-000000000000/pic.png"), "an unknown id");
    assertRouter404(await pub(`/_os/m/${pageImage}/other.png`), "the id with another name");
    assertRouter404(await pub(`/_os/a/${pageImage}`), "the old address");
    assertRouter404(await pub(fp(pageImage).replace(pageImage, pageImage.toUpperCase())), "the id in upper case");
    assertRouter404(await pub(`${fp(pageImage)}/`), "a trailing slash");
    assertRouter404(await pub(`${fp(pageImage)}.png`), "an extension");
    assertRouter404(await pub(`/api/files/${unused}`), "the kernel's own file route");
  });

});

// ---------------------------------------------------------------------------
// In Node: the error handler and the checks that need no database
// ---------------------------------------------------------------------------

describe("servePublic without workerd", () => {
  // A database that fails on any use, with a detail that must not leak.
  const throwingDb = new Proxy({}, { get: () => { throw new Error("secret detail: D1 is down at db-7"); } });
  const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
  const env = (o: Record<string, unknown> = {}) => ({ PUBLIC_ORIGIN: ORIGIN, DB: throwingDb, ...o }) as never;

  test("an error is a fixed plain 500 with no detail and no cookie", async () => {
    const errors: unknown[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.join(" "));
    try {
      for (const p of ["/holidays", `/_os/m/0f8fad5b-d9cb-469f-a165-70867728950e/v1/pic.png`]) {
        const r = await servePublic(new Request(`${ORIGIN}${p}`, { headers: { cookie: "a=b" } }), env(), ctx);
        assert.equal(r.status, 500, p);
        const text = await r.text();
        assert.equal(text, ERROR_TEXT);
        assert.ok(!text.includes("secret detail"));
        assert.deepEqual(Object.fromEntries(r.headers), PLAIN_HEADERS);
      }
    } finally {
      console.error = orig;
    }
    assert.ok(errors.some((e) => String(e).includes("secret detail")), "the detail goes to the Worker's log");
    assert.ok(!errors.some((e) => String(e).includes("a=b")), "the cookie is never logged");
  });

  test("a path that is not a page or an image, and any page without an https PUBLIC_ORIGIN, are 404 before the database", async () => {
    for (const p of ["/Holidays", "/holidays/", "//holidays", "/a//b", "/_os/m//0f8fad5b-d9cb-469f-a165-70867728950e/pic.png", "/_os/f/x", "/_os/m/x", "/_os/a/0f8fad5b-d9cb-469f-a165-70867728950e", "/index.html", "/"]) {
      const r = await servePublic(new Request(`${ORIGIN}${p}`), env(), ctx);
      assert.equal(r.status, 404, p);
    }
    const orig = console.error;
    console.error = () => {};
    try {
      for (const origin of [undefined, "", "http://example.com", "not a url"]) {
        const r = await servePublic(new Request(`${ORIGIN}/holidays`), env({ PUBLIC_ORIGIN: origin }), ctx);
        assert.equal(r.status, 404, String(origin));
      }
    } finally {
      console.error = orig;
    }
  });
});

// Issue #374: a real same-site pair. The app host crm.example.test and the
// public host go.example.test share example.test, so a browser sends the
// app's SameSite=Strict cookie with a request a public page makes. Every
// request goes over HTTP with the host's name, as a browser's would.
describe("the app host refuses requests from its same-site public host (issue #374)", () => {
  const APP = "crm.example.test";
  const PUB = "https://go.example.test";
  let s: Started;
  let cookie = "";
  const call = (method: string, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<{ status: number; body: any; setCookie: string }> =>
    new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = httpRequest({ host: s.url.hostname, port: s.url.port, path, method, headers: { ...headers, host: APP, ...(data ? { "content-type": "application/json" } : {}) } }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          let parsed: any = text;
          try {
            parsed = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode ?? 0, body: parsed, setCookie: String(res.headers["set-cookie"] ?? "") });
        });
      });
      req.on("error", reject);
      req.end(data);
    });
  before(async () => {
    s = await startKernel({ vars: { APP_HOST: APP, PUBLIC_ORIGIN: PUB } });
    const r = await call("POST", "/api/setup", { origin: `http://${APP}` }, { token: TEST_SECRETS.SETUP_TOKEN, email: "owner@example.test", name: "Owner", password: "owner-password-1" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    cookie = r.setCookie.split(";")[0];
  });
  after(async () => {
    await s?.stop();
  });

  test("same-origin works; a GET a public-host page makes (Sec-Fetch-Site: same-site) is refused, cookie and all", async () => {
    assert.equal((await call("GET", "/api/me", { cookie, "sec-fetch-site": "same-origin" })).status, 200);
    assert.equal((await call("GET", "/api/me", { cookie })).status, 200, "no header: not a browser's request");
    for (const site of ["same-site", "cross-site"]) {
      const r = await call("GET", "/api/me", { cookie, "sec-fetch-site": site, origin: PUB });
      assert.equal(r.status, 403, site);
      assert.equal(r.body.error.code, "csrf.site", site);
    }
  });

  test("a state-changing request from the public host's origin is refused (same-site is not same-origin)", async () => {
    const r = await call("POST", "/api/users", { cookie, origin: PUB }, { email: "x@example.test", name: "X", role: "staff" });
    assert.equal(r.status, 403, JSON.stringify(r.body));
    assert.equal(r.body.error.code, "csrf.origin");
    const signed = await call("POST", "/api/users", { cookie, origin: PUB, "sec-fetch-site": "same-site" }, { email: "x@example.test", name: "X", role: "staff" });
    assert.equal(signed.body.error.code, "csrf.site");
  });
});

describe("page headers and the main site's origins (issue #374)", () => {
  test("frame-ancestors is 'self' plus each listed main-site origin, and only well-formed ones", async () => {
    const { siteOrigins } = await import("../worker/kernel/env.ts");
    assert.equal(pageHeaders({})["content-security-policy"], "base-uri 'self'; frame-ancestors 'self'");
    assert.equal(pageHeaders({ SITE_ORIGINS: "https://example.com,https://www.example.com" } as never)["content-security-policy"], "base-uri 'self'; frame-ancestors 'self' https://example.com https://www.example.com");
    assert.deepEqual(
      siteOrigins({ SITE_ORIGINS: " https://example.com , https://*.example.com,https://example.com;script-src *,http://example.net,https://example.org/x,https://example.org:8443,https://EXAMPLE.org,https://example.com,'self',*" }),
      ["https://example.com"],
    );
    assert.equal(pageHeaders({ SITE_ORIGINS: "https://*.example.com,https://example.com; script-src *" } as never)["content-security-policy"], "base-uri 'self'; frame-ancestors 'self'");
  });
});
