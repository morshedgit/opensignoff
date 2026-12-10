// Issue #130: the embedded-mode dispatcher (worker/embed.ts) with the real
// kernel in workerd, through the test route POST /test/embed (a stand-in site
// and a stand-in ASSETS binding, any host). scripts/embed.unit.test.ts walks
// the full route table with stand-ins in plain Node; this file shows the real
// kernel API, MCP server and public router are the ones wired in, and that a
// real session and a real MCP token only work on the app host.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { NOT_FOUND_TEXT, SHELL_HEADERS } from "../worker/kernel/host-dispatch.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, type Session } from "./kit.ts";

const APP = "https://app.example.com";
const PUBLIC = "https://example.com";
const OTHER = "https://preview.example.org";
const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";

let k: Started;
let owner: Session;
let token: string;

type Seen = { path: string; method: string; cookie: string | null; authorization: string | null };
type Out = { status: number; headers: [string, string][]; body: string; site: Seen[]; assets: Seen[] };

const send = async (url: string, o: { method?: string; headers?: Record<string, string>; body?: string; siteStatus?: number } = {}): Promise<Out> => {
  const r = await k.post<Out>("/test/embed", { url, ...o });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};
const header = (o: Out, name: string) => o.headers.find(([k]) => k === name)?.[1] ?? null;
const mcpList = (base: string) =>
  send(`${base}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });

before(async () => {
  k = await startKernel({ vars: { PUBLIC_ORIGIN: PUBLIC } });
  const A = api(k);
  owner = await A.setup();
  const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "embed" }, owner);
  assert.equal(t.status, 201, JSON.stringify(t.body));
  token = t.body.token;
});

after(async () => {
  await k?.stop();
});

describe("embedded dispatcher with the real kernel", () => {
  test("app host: /api/me is the kernel API with the session; the site is never called", async () => {
    const me = await send(`${APP}/api/me`, { headers: { cookie: owner.cookie } });
    assert.equal(me.status, 200, me.body);
    assert.equal(JSON.parse(me.body).user.id, owner.user.id);
    assert.deepEqual(me.site, []);
    const anon = await send(`${APP}/api/me`);
    assert.equal(anon.status, 401);
    assert.equal(JSON.parse(anon.body).error.code, "auth.required");
  });

  test("app host: a state-changing call with the site's Origin is refused (docs/embed.md section 5.3)", async () => {
    const r = await send(`${APP}/api/logout`, { method: "POST", headers: { cookie: owner.cookie, origin: PUBLIC, "content-type": "application/json" }, body: "{}" });
    assert.equal(r.status, 403);
    assert.equal(JSON.parse(r.body).error.code, "csrf.origin");
  });

  test("app host: /mcp is the MCP server with the token", async () => {
    const r = await mcpList(APP);
    assert.equal(r.status, 200, r.body);
    assert.match(r.body, /"tools"/);
    assert.deepEqual(r.site, []);
  });

  test("app host: / is the shell through ASSETS with the shell's headers; a site path is 404 and no test route is reachable", async () => {
    const r = await send(`${APP}/`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.assets.map((a) => a.path), ["/_os/app/"]);
    for (const [name, value] of Object.entries(SHELL_HEADERS)) assert.equal(header(r, name), value, name);
    for (const path of ["/about", "/test/api-routes", "/spike/compile", `/_os/a/${UUID}`]) {
      const x = await send(`${APP}${path}`);
      assert.equal(x.status, 404, path);
      assert.equal(x.body, NOT_FOUND_TEXT, path);
      assert.deepEqual([x.site, x.assets], [[], []], path);
    }
  });

  test("public host: /api/me and /mcp are the site's, with its cookies, even with a real session and token", async () => {
    const me = await send(`${PUBLIC}/api/me`, { headers: { cookie: owner.cookie } });
    assert.equal(me.body, "site page");
    assert.deepEqual(me.site, [{ path: "/api/me", method: "GET", cookie: owner.cookie, authorization: null }]);
    const mcp = await mcpList(PUBLIC);
    assert.equal(mcp.body, "site page");
    assert.equal(mcp.site.length, 1);
    // A site 404 on these paths: the router is asked for /api/me (a valid
    // page path, no page there) and the site's own 404 goes back.
    const miss = await send(`${PUBLIC}/api/me`, { headers: { cookie: owner.cookie }, siteStatus: 404 });
    assert.equal(miss.status, 404);
    assert.equal(miss.body, "site page");
  });

  test("public host: /_os/a/* is the real public router, the site is not called; /_os/app/* is 404", async () => {
    const img = await send(`${PUBLIC}/_os/a/${UUID}`, { headers: { cookie: owner.cookie } });
    assert.equal(img.status, 404);
    assert.equal(img.body, NOT_FOUND_TEXT);
    assert.deepEqual(img.site, []);
    const shell = await send(`${PUBLIC}/_os/app/index.html`);
    assert.equal(shell.status, 404);
    assert.deepEqual([shell.site, shell.assets], [[], []]);
    const form = await send(`${PUBLIC}/_os/f/nobody-plugin/signup`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "a=b" });
    // The form endpoint's own refusal (no such form): only the real form
    // handler answers 400 here; the dispatcher and the site never do.
    assert.equal(form.status, 400, form.body);
    assert.notEqual(form.body, "site page");
    assert.deepEqual(form.site, []);
  });

  test("any other host: the site only, the admin app and the public routes are not there", async () => {
    for (const path of ["/", "/api/me", "/mcp"]) {
      const r = await send(`${OTHER}${path}`, { headers: { cookie: owner.cookie } });
      assert.equal(r.body, "site page", path);
      assert.deepEqual(r.assets, [], path);
    }
    for (const path of ["/_os/app/", `/_os/a/${UUID}`]) {
      const r = await send(`${OTHER}${path}`);
      assert.equal(r.status, 404, path);
      assert.deepEqual([r.site, r.assets], [[], []], path);
    }
  });
});
