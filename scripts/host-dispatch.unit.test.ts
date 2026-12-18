// Issue #374: the Worker's dispatcher and its route table in plain Node.
// The kernel is a stand-in that records what reached it, so every method on
// every path on each host kind shows who answered and what they saw
// (cookies), and that a kernel failure stays a plain answer.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, test } from "node:test";
import {
  ADMIN_HOST_ROUTES,
  createDispatcher,
  ERROR_TEXT,
  FOLD_PASSES,
  foldPath,
  foldPathCounted,
  hostsOf,
  isReserved,
  NOT_FOUND_TEXT,
  PUBLIC_HOST_ROUTES,
  PUBLIC_PREFIXES,
  SHELL_HEADERS,
} from "../worker/kernel/host-dispatch.ts";
import { appOrigin, appUrl, publicOrigin, publicUrl, siteOrigin } from "../worker/kernel/env.ts";
import { PUBLIC_ROUTES } from "../worker/kernel/public-routes.ts";
import { pagePathProblem } from "../contract/v0/validate.ts";

const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const APP = "crm.example.com";
const PUBLIC = "go.example.com";
const OTHERS = ["example.com", "www.example.com", "preview.example.org", "crm.example.com.example.net", "go.example.com.example.net"];
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const PATHS = [
  "/",
  "/api",
  "/api/me",
  "/api/pages",
  "/api/plugins/x/actions/y",
  "/mcp",
  "/mcp/x",
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/x",
  "/oauth/authorize",
  "/oauth/token",
  "/oauth/register",
  "/oauth/x",
  "/_os",
  "/_os/",
  "/_os/app",
  "/_os/app/",
  "/_os/app/index.html",
  "/_os/app/_astro/shell.abc123.css",
  "/_os/app/approvals/",
  `/_os/m/${UUID}/pic.png`,
  "/_os/m/",
  "/_os/f/event-checkin/checkin",
  "/_os/f/",
  "/_os/u/v1.email.x.y",
  "/_os/u/",
  "/_os/c/AAAAAAAAAAAAAAAAAAAAAA.0.21000.AAAAAAAAAAAAAAAAAAAAAA",
  "/_os/c/",
  "/_os/o/AAAAAAAAAAAAAAAAAAAAAA.21000.AAAAAAAAAAAAAAAAAAAAAA",
  "/_os/o/",
  "/_os/p/generic",
  "/_os/p/",
  "/_os/h/example-plugin/orders",
  "/_os/h/",
  "/_os/x",
  "/_OS/app/index.html",
  "/%5Fos/app/index.html",
  "/%5fOS/a/x",
  "//_os/app/index.html",
  `//_os/m/${UUID}/pic.png`,
  "/_os//app/index.html",
  "/about",
  "/about/",
  "/holidays",
  "/login",
  "/index.html",
  "/_astro/site.abc123.css",
  "/favicon.ico",
];

type Call = { who: string; method: string; url: string; cookie: string | null; authorization: string | null; env: unknown };

function setup(opts: { publicStatus?: number; publicThrows?: boolean; apiThrows?: boolean; vars?: Record<string, string | undefined> } = {}) {
  const calls: Call[] = [];
  const record = (who: string, request: Request, env: unknown) =>
    calls.push({ who, method: request.method, url: request.url, cookie: request.headers.get("cookie"), authorization: request.headers.get("authorization"), env });
  const answer = (who: string, status = 200, headers: Record<string, string> = {}) => new Response(`${who} answered\n`, { status, headers });
  const assets = {
    fetch: async (request: Request) => {
      record("assets", request, null);
      return answer("assets", 200, { "content-type": "text/html", "content-security-policy": "default-src *", "set-cookie": "a=b" });
    },
  };
  const env: Record<string, any> = {
    APP_HOST: APP,
    PUBLIC_ORIGIN: `https://${PUBLIC}`,
    ASSETS: assets,
    ...opts.vars,
  };
  const d = createDispatcher<any>({
    hosts: (e) => hostsOf({ appHost: e.APP_HOST, publicOrigin: e.PUBLIC_ORIGIN }),
    kernel: {
      api: (request, e) => {
        record("api", request, e);
        if (opts.apiThrows) throw new Error("the kernel broke");
        return answer("api");
      },
      mcp: (request, e) => (record("mcp", request, e), answer("mcp")),
      oauth: (request, e) => (record("oauth", request, e), answer("oauth")),
      public: (request, e) => {
        record("public", request, e);
        if (opts.publicThrows) throw new Error("the router broke");
        return answer("public", opts.publicStatus ?? 200, { "set-cookie": "os=1" });
      },
    },
  });
  const ctx = { waitUntil() {}, passThroughOnException() {} } as any;
  const send = async (host: string, method: string, path: string, headers: Record<string, string> = {}) => {
    calls.length = 0;
    const body = method === "GET" || method === "HEAD" ? undefined : "{}";
    const res = await d.fetch(new Request(`https://${host}${path}`, { method, headers, body }), env, ctx);
    return { res, text: method === "HEAD" ? "" : await res.text(), calls: [...calls] };
  };
  return { d, env, send, ctx, calls };
}

const COOKIES = { cookie: "__Host-os_session=s1; other=1", authorization: "Bearer t1" };

// Written out per host kind. "public" is the public router, which answers
// the kernel's /_os/ prefixes and, for GET or HEAD of a valid page path, a
// published page.
function expected(kind: "app" | "public" | "other", method: string, path: string): string {
  const raw = path;
  const folded = decodeURIComponent(path).toLowerCase().replace(/\/+/g, "/");
  const reserved = folded === "/_os" || folded.startsWith("/_os/");
  if (kind === "app") {
    if (raw === "/api" || raw.startsWith("/api/")) return "api";
    if (raw === "/mcp") return "mcp";
    if (["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp", "/oauth/authorize", "/oauth/token", "/oauth/register"].includes(raw)) return "oauth";
    if (raw === "/" || raw.startsWith("/_os/app/")) return method === "GET" || method === "HEAD" ? "shell" : "405";
    return "404";
  }
  if (kind === "other") return "404";
  if (reserved) return PUBLIC_PREFIXES.some((p) => raw.startsWith(p)) ? "public" : "404";
  return (method === "GET" || method === "HEAD") && pagePathProblem(raw) === null ? "public" : "404";
}

describe("the route table: every method on every path on each host kind", () => {
  const hosts: [string, "app" | "public" | "other"][] = [[APP, "app"], [PUBLIC, "public"], ["GO.EXAMPLE.COM", "public"], ...OTHERS.map((h) => [h, "other"] as [string, "other"])];
  for (const [host, kind] of hosts) {
    test(`${host} (${kind})`, async () => {
      const s = setup();
      for (const path of PATHS) {
        for (const method of METHODS) {
          const want = expected(kind, method, path);
          const { res, text, calls } = await s.send(host, method, path, COOKIES);
          const where = `${method} ${host}${path}`;
          const who = calls.map((c) => c.who);
          switch (want) {
            case "api":
            case "mcp":
            case "oauth":
              assert.deepEqual(who, [want], where);
              assert.equal(res.status, 200, where);
              // The admin app gets the request as sent.
              assert.equal(calls[0].cookie, COOKIES.cookie, where);
              assert.equal(calls[0].authorization, COOKIES.authorization, where);
              assert.equal(calls[0].env, s.env, where);
              break;
            case "public":
              assert.deepEqual(who, ["public"], where);
              assert.equal(res.status, 200, where);
              assert.equal(calls[0].cookie, null, `${where}: Cookie deleted`);
              // Issue #341: only a call to a plugin keeps Authorization, for the key check.
              assert.equal(calls[0].authorization, path.startsWith("/_os/h/") ? COOKIES.authorization : null, `${where}: Authorization deleted, except on /_os/h/`);
              assert.equal(res.headers.get("set-cookie"), null, `${where}: Set-Cookie dropped`);
              break;
            case "shell":
              assert.deepEqual(who, ["assets"], where);
              assert.equal(res.status, 200, where);
              assert.equal(new URL(calls[0].url).pathname, path === "/" ? "/_os/app/" : path, where);
              assert.equal(calls[0].method, method, where);
              assert.equal(calls[0].cookie, null, where);
              for (const [k, v] of Object.entries(SHELL_HEADERS)) assert.equal(res.headers.get(k), v, `${where}: ${k}`);
              assert.equal(res.headers.get("set-cookie"), null, where);
              break;
            case "405":
              assert.deepEqual(who, [], where);
              assert.equal(res.status, 405, where);
              assert.equal(res.headers.get("allow"), "GET, HEAD", where);
              break;
            case "404":
              assert.deepEqual(who, [], where);
              assert.equal(res.status, 404, where);
              if (method !== "HEAD") assert.equal(text, NOT_FOUND_TEXT, where);
              break;
          }
        }
      }
    });
  }

  test("the named cases: /api/me and /mcp are never the kernel API or MCP on the public host, / is the shell only on the app host", async () => {
    const s = setup({ publicStatus: 404 });
    for (const host of [PUBLIC, ...OTHERS]) {
      for (const method of METHODS) {
        for (const path of ["/api/me", "/mcp", "/"]) {
          const r = await s.send(host, method, path, COOKIES);
          const where = `${method} ${host}${path}`;
          assert.equal(r.res.status, 404, where);
          assert.ok(!r.calls.some((c) => c.who === "api" || c.who === "mcp" || c.who === "assets"), where);
        }
      }
    }
    assert.deepEqual((await s.send(APP, "GET", "/")).calls.map((c) => c.who), ["assets"]);
    assert.equal((await s.send(APP, "GET", "/about")).res.status, 404);
  });

  test("Hono registered exactly the declared routes on each host's app", () => {
    const s = setup();
    const reg = (app: { routes: { method: string; path: string }[] }) => app.routes.map((r) => `${r.method} ${r.path}`).sort();
    assert.deepEqual(reg(s.d.admin), ADMIN_HOST_ROUTES.map((r) => `${r.method} ${r.path}`).sort());
    assert.deepEqual(reg(s.d.public), PUBLIC_HOST_ROUTES.map((r) => `${r.method} ${r.path}`).sort());
  });

  test("the public host forwards exactly the public router's /_os/ prefixes (public-routes.ts)", () => {
    const fromRouter = [...new Set(PUBLIC_ROUTES.map((r) => r.path.replace(/[:*].*$/, "")).filter((p) => p.startsWith("/_os/")))].sort();
    assert.deepEqual([...PUBLIC_PREFIXES].sort(), fromRouter);
    assert.deepEqual(PUBLIC_HOST_ROUTES.map((r) => r.path.replace(/\*$/, "")).sort(), fromRouter);
  });
});

describe("published pages on the public host", () => {
  test("GET and HEAD of a valid page path ask the router, without cookies", async () => {
    for (const method of ["GET", "HEAD"]) {
      const s = setup();
      const r = await s.send(PUBLIC, method, "/holidays", COOKIES);
      assert.deepEqual(r.calls.map((c) => c.who), ["public"], method);
      assert.equal(r.calls[0].cookie, null);
      assert.equal(r.calls[0].authorization, null);
      assert.equal(r.res.status, 200);
      assert.equal(r.res.headers.get("set-cookie"), null);
      if (method === "GET") assert.equal(r.text, "public answered\n");
    }
  });

  test("the plain 404 when the router has no page, fails or throws", async () => {
    for (const o of [{ publicStatus: 404 }, { publicStatus: 500 }, { publicStatus: 503 }, { publicThrows: true }]) {
      const s = setup(o);
      const r = await s.send(PUBLIC, "GET", "/holidays");
      assert.equal(r.res.status, 404, JSON.stringify(o));
      assert.equal(r.text, NOT_FOUND_TEXT, JSON.stringify(o));
    }
  });

  test("no router for another method, an invalid page path, or another host", async () => {
    const cases: [string, string, string][] = [
      [PUBLIC, "POST", "/holidays"],
      [PUBLIC, "PUT", "/holidays"],
      [PUBLIC, "GET", "/"],
      [PUBLIC, "GET", "/Holidays"],
      [PUBLIC, "GET", "/holidays/"],
      [PUBLIC, "GET", "/a//b"],
      [PUBLIC, "GET", "/holi%64ays"],
      [PUBLIC, "GET", "/index.html"],
      [OTHERS[0], "GET", "/holidays"],
      [OTHERS[1], "GET", "/holidays"],
    ];
    for (const [host, method, path] of cases) {
      const s = setup();
      const r = await s.send(host, method, path);
      assert.deepEqual(r.calls, [], `${method} ${host}${path}`);
      assert.equal(r.res.status, 404);
    }
  });
});

describe("the shell on the app host", () => {
  test("a shell path with an escape, a backslash spelling or an odd character never reaches ASSETS", async () => {
    const s = setup();
    for (const path of ["/_os/app/%2e%2e%2fabout", "/_os/app/..%2Fabout", "/_os/app/a%20b", "/_os/app/a:b", "/_os/app/a~b", "/_os/app//x"]) {
      const r = await s.send(APP, "GET", path);
      assert.deepEqual(r.calls.map((c) => c.who), [], path);
      assert.equal(r.res.status, 404, path);
    }
  });

  test("no ASSETS binding: 404", async () => {
    const s = setup({ vars: { ASSETS: undefined } });
    const r = await s.send(APP, "GET", "/");
    assert.equal(r.res.status, 404);
    assert.deepEqual(r.calls, []);
  });

  test("the shell's headers are set in code only: no _headers file is built into the shell (issue #374)", () => {
    // A _headers file under the shell's base would be served as a file.
    assert.equal(existsSync(new URL("../public/_headers", import.meta.url)), false);
    assert.equal(SHELL_HEADERS["x-frame-options"], "DENY");
    assert.match(SHELL_HEADERS["content-security-policy"], /frame-ancestors 'none'/);
  });
});

describe("hosts from config: fail closed", () => {
  test("hostsOf reads the two hosts and refuses bad values", () => {
    assert.deepEqual(hostsOf({ appHost: "CRM.Example.com", publicOrigin: "https://Go.Example.com/" }), { app: "crm.example.com", public: "go.example.com" });
    assert.deepEqual(hostsOf({}), { app: null, public: null });
    for (const bad of ["https://crm.example.com", "crm.example.com/", "crm.example.com:8443", "crm.example.com.", "crm example.com", "*.example.com", ""]) {
      assert.equal(hostsOf({ appHost: bad, publicOrigin: "https://go.example.com" }).app, null, bad);
    }
    for (const bad of ["http://go.example.com", "go.example.com", "https://go.example.com/site", "https://go.example.com/?a", "https://u:p@go.example.com", "ftp://go.example.com", "not a url"]) {
      assert.equal(hostsOf({ publicOrigin: bad }).public, null, bad);
    }
    // Local development only: http: for localhost.
    assert.deepEqual(hostsOf({ appHost: "localhost", publicOrigin: "http://go.localhost:8787" }), { app: "localhost", public: "go.localhost" });
    // The app host is never the public host.
    assert.equal(hostsOf({ appHost: "go.example.com", publicOrigin: "https://go.example.com" }).app, null);
  });

  test("with no app host, nothing serves the admin app; with no public origin, nothing serves the public router", async () => {
    let s = setup({ vars: { APP_HOST: undefined } });
    for (const path of ["/", "/api/me", "/mcp", "/_os/app/index.html"]) {
      const r = await s.send(APP, "GET", path, COOKIES);
      assert.deepEqual([r.res.status, r.calls], [404, []], path);
    }
    s = setup({ vars: { APP_HOST: PUBLIC } });
    assert.ok(!(await s.send(PUBLIC, "GET", "/api/me")).calls.some((c) => c.who === "api"));
    s = setup({ vars: { PUBLIC_ORIGIN: undefined } });
    assert.deepEqual((await s.send(PUBLIC, "GET", `/_os/m/${UUID}/pic.png`)).calls, []);
    assert.deepEqual((await s.send(PUBLIC, "GET", "/holidays")).calls, []);
    // The admin app still answers on its own host.
    assert.deepEqual((await s.send(APP, "GET", "/api/me")).calls.map((c) => c.who), ["api"]);
  });
});

describe("kernel errors stay plain", () => {
  test("a throwing kernel API is a plain 500 on the app host", async () => {
    const s = setup({ apiThrows: true });
    const r = await s.send(APP, "GET", "/api/me");
    assert.equal(r.res.status, 500);
    assert.equal(r.text, ERROR_TEXT);
    assert.ok(!r.text.includes("the kernel broke"));
  });

  test("a throwing public router on /_os is a plain 500", async () => {
    const s = setup({ publicThrows: true });
    const r = await s.send(PUBLIC, "GET", `/_os/m/${UUID}/pic.png`);
    assert.equal(r.res.status, 500);
    assert.equal(r.text, ERROR_TEXT);
  });
});

// ---------------------------------------------------------------------------
// Issue #139: the reserved prefix in any spelling, and the app host with a
// trailing dot.
// ---------------------------------------------------------------------------

describe("reserved paths that do not decode as a whole (issue #139)", () => {
  // A bad escape elsewhere in the path, a lone UTF-8 lead byte, a
  // double-encoded underscore or slash: still /_os, never a page.
  const URLS = [
    "/%5Fos/app/index.html%ZZ",
    "/%5Fos/app/%E0",
    "/%255Fos/app/index.html",
    "/%25255Fos/a/x",
    "/%2F_os/app/index.html",
    "/%5F%6F%73/app/%",
  ];
  for (const [host, kind] of [[PUBLIC, "public"], [OTHERS[0], "other"], [APP, "app"]] as const) {
    test(`${host} (${kind}): 404 without calling the kernel`, async () => {
      const s = setup();
      for (const path of URLS) {
        for (const method of METHODS) {
          const { res, text, calls } = await s.send(host, method, path, COOKIES);
          assert.equal(res.status, 404, `${method} ${host}${path}`);
          assert.deepEqual(calls, [], `${method} ${host}${path}`);
          if (method !== "HEAD") assert.equal(text, NOT_FOUND_TEXT);
        }
      }
    });
  }

  test("a deeply nested escape chain stops at the pass cap and is reserved (issue #142)", async () => {
    // 16 KB, each "25" costs one pass: uncapped, about 8,000 passes.
    const chain = "/%" + "25".repeat(8000) + "5Fos/a/x";
    assert.ok(chain.length > 16000);
    assert.deepEqual(foldPathCounted(chain), { path: "/_os", passes: FOLD_PASSES });
    // The deepest chain within the cap still folds to its real spelling.
    const within = "/%" + "25".repeat(FOLD_PASSES - 1) + "5Fos/a";
    assert.deepEqual(foldPathCounted(within), { path: "/_os/a", passes: FOLD_PASSES });
    const over = "/%" + "25".repeat(FOLD_PASSES) + "5Fos/a";
    assert.equal(foldPathCounted(over).path, "/_os");
    const s = setup();
    for (const host of [PUBLIC, OTHERS[0], APP]) {
      for (const path of [chain, over, "/about%" + "25".repeat(FOLD_PASSES) + "41"]) {
        for (const method of METHODS) {
          const { res, calls } = await s.send(host, method, path, COOKIES);
          assert.equal(res.status, 404, `${method} ${host}${path.slice(0, 40)}`);
          assert.deepEqual(calls, [], `${method} ${host}`);
        }
      }
    }
  });

  test("legitimate paths are not reserved, in few passes (issue #142)", () => {
    assert.deepEqual(foldPathCounted("/_osaka"), { path: "/_osaka", passes: 0 });
    assert.deepEqual(foldPathCounted("/%5Fosaka"), { path: "/_osaka", passes: 1 });
    assert.equal(foldPath("/about%20us"), "/about us");
    for (const path of ["/_osaka", "/%5Fosaka", "/_osaka/x", "/about%20us"]) assert.equal(isReserved(path), false, path);
  });

  test("the app host with a trailing dot serves nothing: plain 404, no kernel", async () => {
    const s = setup();
    for (const path of ["/", "/about", "/api/me", "/mcp", "/_os/app/index.html", `/_os/m/${UUID}/pic.png`]) {
      for (const method of METHODS) {
        const { res, calls } = await s.send(`${APP}.`, method, path, COOKIES);
        assert.equal(res.status, 404, `${method} ${APP}.${path}`);
        assert.deepEqual(calls, [], `${method} ${APP}.${path}`);
      }
    }
  });
});

describe("links on each host (issue #374)", () => {
  test("publicOrigin is exactly as strict as the host map's reading of the public origin", () => {
    assert.equal(publicOrigin({ PUBLIC_ORIGIN: "https://go.example.com" }), "https://go.example.com");
    assert.equal(publicOrigin({ PUBLIC_ORIGIN: " https://go.example.com/ " }), "https://go.example.com");
    assert.equal(publicOrigin({ PUBLIC_ORIGIN: "http://go.localhost:8787" }), "http://go.localhost:8787");
    for (const bad of ["http://go.example.com", "https://go.example.com/x", "https://go.example.com?x", "https://user@go.example.com", "https://*.example.com", "https://go.example.com.", "go.example.com", "", undefined]) {
      assert.equal(publicOrigin({ PUBLIC_ORIGIN: bad }), null, String(bad));
      assert.equal(hostsOf({ publicOrigin: bad }).public, null, String(bad));
    }
  });

  test("publicUrl: a path that starts with one /; null for //, no leading /, or no public origin", () => {
    const env = { PUBLIC_ORIGIN: "https://go.example.com" };
    assert.equal(publicUrl(env, "/forms/newsletter"), "https://go.example.com/forms/newsletter");
    assert.equal(publicUrl(env, "//evil.example/x"), null);
    assert.equal(publicUrl(env, "forms/newsletter"), null);
    assert.equal(publicUrl({}, "/forms/newsletter"), null);
  });

  test("appOrigin and appUrl: https on the app host, http for localhost; the request's own origin (its port) when it is on the app host", () => {
    assert.equal(appOrigin({ APP_HOST: "crm.example.com" }), "https://crm.example.com");
    assert.equal(appUrl({ APP_HOST: "crm.example.com" }, "/api/auth/callback"), "https://crm.example.com/api/auth/callback");
    assert.equal(appOrigin({ APP_HOST: "localhost" }), "http://localhost");
    assert.equal(appOrigin({ APP_HOST: "127.0.0.1" }), "http://127.0.0.1");
    assert.equal(appUrl({ APP_HOST: "localhost" }, "/x", "http://localhost:8787/api/me"), "http://localhost:8787/x");
    assert.equal(appUrl({ APP_HOST: "127.0.0.1" }, "/x", new Request("http://127.0.0.1:61234/mcp")), "http://127.0.0.1:61234/x");
    assert.equal(appUrl({ APP_HOST: "crm.example.com" }, "/x", new URL("https://go.example.com:444/y")), "https://crm.example.com/x", "another host's request never sets the origin");
    assert.equal(appUrl({ APP_HOST: "crm.example.com" }, "//evil.example"), null);
    for (const bad of [undefined, "", "crm.example.com:8443", "https://crm.example.com", "*.example.com"]) assert.equal(appOrigin({ APP_HOST: bad }), null, String(bad));
  });

  test("siteOrigin: https:// and a bare host only", () => {
    assert.equal(siteOrigin("https://example.com"), "https://example.com");
    for (const bad of ["https://*.example.com", "https://example.com;", "https://example.com/", "https://example.com:8443", "http://example.com", "https://Example.com", "*", "'self'"]) assert.equal(siteOrigin(bad), null, bad);
  });
});
