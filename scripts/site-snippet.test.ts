// Issue #79: the site forwarding snippet (snippets/site-forward.ts) and the
// two-Worker setup of docs/public.md section 3. Part one drives the snippet
// with a fake binding, so the headers it sends are visible. Part two runs a
// stand-in business site that wraps its own pages with the real snippet,
// bound to a real opensignoff kernel's PublicSite entrypoint.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { unstable_startWorker } from "wrangler";
import { withSignoff } from "../snippets/site-forward.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { NOT_FOUND_TEXT } from "../worker/kernel/public-site.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, type Session } from "./kit.ts";

// ---------------------------------------------------------------------------
// The snippet alone, with a fake SIGNOFF binding
// ---------------------------------------------------------------------------

type Seen = { url: string; method: string; headers: Headers };
function fake(answer: () => Response) {
  const seen: Seen[] = [];
  const SIGNOFF = { fetch: async (r: Request) => (seen.push({ url: r.url, method: r.method, headers: new Headers(r.headers) }), answer()) };
  return { env: { SIGNOFF } as any, seen };
}
const ctx = {} as any;
const siteOf = (status: number, calls: string[] = []) => ({ fetch: (r: Request) => (calls.push(new URL(r.url).pathname), new Response(`site ${status}`, { status })) });
const get = (path: string, init: RequestInit = {}) => new Request(`https://example.com${path}`, init);

describe("the snippet", () => {
  test("fallback: the site's own answer wins and opensignoff is not asked", async () => {
    const { env, seen } = fake(() => new Response("page"));
    const res = await withSignoff(siteOf(200)).fetch!(get("/about"), env, ctx);
    assert.equal(await res.text(), "site 200");
    assert.equal(seen.length, 0);
    const teapot = await withSignoff(siteOf(418)).fetch!(get("/x"), env, ctx);
    assert.equal(teapot.status, 418);
    assert.equal(seen.length, 0, "only a 404 falls through");
  });

  test("fallback: a site 404 on GET and HEAD asks opensignoff, with Cookie and Authorization removed", async () => {
    for (const method of ["GET", "HEAD"]) {
      const { env, seen } = fake(() => new Response("page", { status: 200, headers: { "set-cookie": "a=1", "x-keep": "y" } }));
      const res = await withSignoff(siteOf(404)).fetch!(get("/holidays", { method, headers: { cookie: "sid=secret", authorization: "Bearer t", "x-other": "kept", "cf-connecting-ip": "203.0.113.9" } }), env, ctx);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-keep"), "y");
      assert.equal(res.headers.get("set-cookie"), null, "no Set-Cookie comes back");
      assert.equal(res.headers.getSetCookie().length, 0);
      assert.equal(seen.length, 1);
      assert.equal(seen[0].method, method);
      assert.equal(seen[0].headers.get("cookie"), null);
      assert.equal(seen[0].headers.get("authorization"), null);
      assert.equal(seen[0].headers.get("x-other"), "kept");
      assert.equal(seen[0].headers.get("cf-connecting-ip"), "203.0.113.9");
    }
  });

  test("fallback: if opensignoff answers 404, or fails, the visitor gets the site's own 404", async () => {
    const a = fake(() => new Response("nope", { status: 404 }));
    const r1 = await withSignoff(siteOf(404)).fetch!(get("/nothing"), a.env, ctx);
    assert.equal(await r1.text(), "site 404");
    const b = fake(() => { throw new Error("binding down"); });
    const r2 = await withSignoff(siteOf(404)).fetch!(get("/nothing"), b.env, ctx);
    assert.equal(await r2.text(), "site 404");
  });

  test("fallback: a POST or other method on an unknown path is not forwarded", async () => {
    const { env, seen } = fake(() => new Response("page"));
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const res = await withSignoff(siteOf(404)).fetch!(get("/holidays", { method, body: "x" }), env, ctx);
      assert.equal(res.status, 404);
    }
    assert.equal(seen.length, 0);
  });

  test("/_os/* always goes to opensignoff, for every method, without running the site", async () => {
    const calls: string[] = [];
    const { env, seen } = fake(() => new Response(null, { status: 303, headers: { location: "https://example.com/thanks", "set-cookie": "x=1" } }));
    const res = await withSignoff(siteOf(200, calls)).fetch!(get("/_os/f/abc", { method: "POST", body: "a=1", headers: { cookie: "sid=1", authorization: "Basic eA==", "content-type": "application/x-www-form-urlencoded" } }), env, ctx);
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "https://example.com/thanks");
    assert.equal(res.headers.get("set-cookie"), null);
    assert.deepEqual(calls, []);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, "POST");
    assert.equal(seen[0].headers.get("cookie"), null);
    assert.equal(seen[0].headers.get("authorization"), null);
    assert.equal(seen[0].headers.get("content-type"), "application/x-www-form-urlencoded");
  });

  test("issue #341: a call to a plugin under /_os/h/ keeps its Authorization (the key) and still loses its cookies", async () => {
    const { env, seen } = fake(() => new Response("{}", { headers: { "content-type": "application/json", "set-cookie": "x=1" } }));
    const res = await withSignoff(siteOf(200)).fetch!(get("/_os/h/example-plugin/orders", { method: "POST", body: "{}", headers: { cookie: "sid=1", authorization: "Bearer osk_x", "content-type": "application/json" } }), env, ctx);
    assert.equal(res.headers.get("set-cookie"), null);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].headers.get("cookie"), null);
    assert.equal(seen[0].headers.get("authorization"), "Bearer osk_x");
  });

  test("a path with // is never forwarded", async () => {
    const { env, seen } = fake(() => new Response("page"));
    for (const p of ["//holidays", "/a//b", "/_os//a/0f8fad5b-d9cb-469f-a165-70867728950e", "//_os/a/x"]) {
      const res = await withSignoff(siteOf(404)).fetch!(get(p), env, ctx);
      assert.equal(res.status, 404, p);
    }
    assert.equal(seen.length, 0);
    // Under /_os/ the snippet answers its own 404 and never runs the site.
    const calls: string[] = [];
    const own = await withSignoff(siteOf(200, calls)).fetch!(get("/_os//a/x"), env, ctx);
    assert.equal(own.status, 404);
    assert.equal(await own.text(), "Not found");
    assert.deepEqual(calls, []);
  });

  test("prefix mode: forwards the prefix before the site runs, and nothing else", async () => {
    const calls: string[] = [];
    const { env, seen } = fake(() => new Response("page"));
    const h = withSignoff(siteOf(404, calls), { prefix: "/p/" });
    assert.equal(await (await h.fetch!(get("/p/holidays", { headers: { cookie: "a=1" } }), env, ctx)).text(), "page");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "https://example.com/p/holidays");
    assert.equal(seen[0].headers.get("cookie"), null);
    assert.deepEqual(calls, []);
    // Outside the prefix the site decides, and a 404 is not forwarded.
    assert.equal((await h.fetch!(get("/holidays"), env, ctx)).status, 404);
    assert.equal((await h.fetch!(get("/_os/a/x"), env, ctx)).status, 200);
    assert.equal(seen.length, 2);
    assert.equal((await h.fetch!(get("/p//x"), env, ctx)).status, 404);
    assert.equal(seen.length, 2);
    assert.throws(() => withSignoff(siteOf(404), { prefix: "p" }), /prefix/);
    assert.throws(() => withSignoff(siteOf(404), { prefix: "/p" }), /prefix/);
  });
});

// ---------------------------------------------------------------------------
// Two Workers: a stand-in business site wearing the snippet, and opensignoff
// ---------------------------------------------------------------------------

const ORIGIN = "https://example.com";
const NAME = `opensignoff-snippet-test-${process.pid}`;
const registry = mkdtempSync(join(tmpdir(), "opensignoff-registry-"));
let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let siteA: Awaited<ReturnType<typeof unstable_startWorker>>;
let siteP: Awaited<ReturnType<typeof unstable_startWorker>>;
let urlA: string;
let urlP: string;
let pagePath: string;
let shadowPath = "/shadow";
let imageId: string;

async function startSite(mode: string) {
  const w = await unstable_startWorker({
    config: fileURLToPath(new URL("./fixtures/site-snippet-worker.jsonc", import.meta.url)),
    bindings: { SIGNOFF: { type: "service", service: NAME, entrypoint: "PublicSite" }, MODE: { type: "plain_text", value: mode } },
    dev: { registry, server: { hostname: "127.0.0.1", port: 0 }, inspector: false, watch: false, persist: false, logLevel: "warn" },
  } as Parameters<typeof unstable_startWorker>[0]);
  await w.ready;
  return { w, url: (await w.url).origin };
}

before(async () => {
  k = await startKernel({ vars: { PUBLIC_ORIGIN: ORIGIN }, name: NAME, registry });
  A = api(k);
  owner = await A.setup();
  const a = await startSite("");
  siteA = a.w;
  urlA = a.url;
  const p = await startSite("prefix");
  siteP = p.w;
  urlP = p.url;
  const name = `snip-${process.pid % 1000}`;
  const res = await k.post("/test/plugins/install", { bundle: bundle({ name, version: "1.0.0", scopes: ["gate.publish"] }) });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const okr = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
  assert.equal(okr.body.approval.result?.value?.ok, true, JSON.stringify(okr.body));
  const up = await fetch(`${k.url.origin}/api/files?name=pic.png`, { method: "POST", headers: { "content-type": "application/octet-stream", origin: k.url.origin, cookie: owner.cookie }, body: Buffer.from("89504e470d0a1a0a0000000d49484452", "hex") });
  const upBody = (await up.json()) as any;
  assert.equal(up.status, 201, JSON.stringify(upBody));
  imageId = upBody.file.id;
  pagePath = `/snip${process.pid % 1000}-holidays`;
  await publish(name, pagePath, "Holidays", `<img src="/_os/m/${imageId}/pic.png" alt="pic">`);
  await publish(name, shadowPath, "Shadow");
  await publish(name, "/p/deals", "Deals");
});

after(async () => {
  await siteA?.dispose();
  await siteP?.dispose();
  await k?.stop();
  rmSync(registry, { recursive: true, force: true });
});

async function publish(plugin: string, path: string, title: string, extra = "") {
  const call = await k.post(`/test/plugins/${plugin}/actions/call`, { input: { o: { binding: "GATE", method: "publish", args: [{ path, title, html: `<h1>${title}</h1>${extra}` }] } } });
  assert.equal(call.status, 200, JSON.stringify(call.body));
  assert.equal(call.body.result.ok, true, JSON.stringify(call.body));
  const id = call.body.result.value.approvalId;
  const list = (await A.get("/approvals?state=all", owner)).body.approvals as { approvalId: string; payload: any }[];
  assert.ok(list.some((x) => x.approvalId === id), `approval ${id} is in the inbox`);
  // The digest of the card as opened: the list carries a page sign-off as a summary (issue #93).
  const a = (await A.get(`/approvals/${id}`, owner)).body.approval as { payload: any };
  const r = await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest(a.payload) }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.approval.state, "approved");
}

const hit = (base: string, path: string, init: RequestInit = {}) => fetch(base + path, { redirect: "manual", ...init });

describe("two Workers: the site wearing the snippet, and opensignoff", () => {
  test("the site's own pages win, even where a page is published at the same path", async () => {
    assert.equal(await (await hit(urlA, "/about")).text(), "about");
    const res = await hit(urlA, shadowPath);
    assert.equal(await res.text(), "the site's own page");
    // The site's own cookie is the site's business and passes through.
    assert.match((await hit(urlA, "/")).headers.get("set-cookie") ?? "", /site=1/);
  });

  test("an unknown path falls through to the published page", async () => {
    const res = await hit(urlA, pagePath);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /<h1>Holidays<\/h1>/);
    assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'self'/);
    assert.equal(res.headers.get("set-cookie"), null);
    const head = await hit(urlA, pagePath, { method: "HEAD" });
    assert.equal(head.status, 200);
  });

  test("a path nobody has gets the site's own 404", async () => {
    const res = await hit(urlA, "/nobody-has-this");
    assert.equal(res.status, 404);
    assert.equal(await res.text(), "site 404");
    assert.equal(res.headers.get("x-from"), "site");
  });

  test("/_os/* always reaches opensignoff", async () => {
    const asset = await hit(urlA, `/_os/m/${imageId}/v1/pic.png`);
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get("content-type"), "image/png");
    const none = await hit(urlA, "/_os/m/0f8fad5b-d9cb-469f-a165-70867728950e/pic.png");
    assert.equal(none.status, 404);
    assert.equal(await none.text(), NOT_FOUND_TEXT, "opensignoff's own 404, not the site's");
  });

  test("no cookie crosses, either way", async () => {
    const res = await hit(urlA, pagePath, { headers: { cookie: "sid=secret", authorization: "Bearer secret" } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.getSetCookie().length, 0);
    assert.equal(res.headers.get("set-cookie"), null);
    const asset = await hit(urlA, `/_os/m/${imageId}/v1/pic.png`, { headers: { cookie: "sid=secret" } });
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.getSetCookie().length, 0);
  });

  test("a path with // gets 404 and is never served as the page", async () => {
    for (const p of [`/${pagePath}`, pagePath.replace("-holidays", "//holidays"), `/_os//m/${imageId}/pic.png`]) {
      const res = await hit(urlA, p);
      assert.equal(res.status, 404, p);
      assert.doesNotMatch(await res.text(), /Holidays/);
    }
  });

  test("prefix mode: the prefix goes to opensignoff, the rest is the site's", async () => {
    const res = await hit(urlP, "/p/deals");
    assert.equal(res.status, 200);
    assert.match(await res.text(), /<h1>Deals<\/h1>/);
    assert.equal(await (await hit(urlP, "/about")).text(), "about");
    // Outside the prefix an unknown path is not forwarded, so a published page there stays hidden.
    assert.equal(await (await hit(urlP, pagePath)).text(), "site 404");
    assert.equal((await hit(urlP, "/p//deals")).status, 404);
    assert.equal((await hit(urlP, `/_os/m/${imageId}/v1/pic.png`)).status, 200);
  });
});
