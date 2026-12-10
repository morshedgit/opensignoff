// Issue #130: the embedded-mode dispatcher's route table in plain Node
// (docs/embed.md section 5.1). The kernel and the site are stand-ins that
// record what reached them, so every method on every path on each of the
// three host kinds shows who answered, what they saw (cookies), and that a
// kernel failure never reaches a site route. scripts/embed.test.ts runs the
// same dispatcher with the real kernel in workerd.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  ADMIN_HOST_ROUTES,
  createDispatcher,
  embedHosts,
  ERROR_TEXT,
  KERNEL_CRON,
  NOT_FOUND_TEXT,
  PUBLIC_HOST_ROUTES,
  SHELL_HEADERS,
} from "../worker/kernel/host-dispatch.ts";

const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const APP = "app.example.com";
const PUBLIC = "example.com";
const ALIAS = "www.example.com";
const OTHERS = ["preview.example.org", "preview.example.com", "app.example.com.example.net", "example.com.example.net"];
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const PATHS = [
  "/",
  "/api",
  "/api/me",
  "/api/pages",
  "/api/plugins/x/actions/y",
  "/mcp",
  "/mcp/x",
  "/_os",
  "/_os/",
  "/_os/app",
  "/_os/app/",
  "/_os/app/index.html",
  "/_os/app/_astro/shell.abc123.css",
  "/_os/app/approvals/",
  `/_os/a/${UUID}`,
  "/_os/a/",
  "/_os/f/salon-walkin/checkin",
  "/_os/f/",
  "/_os/x",
  "/_OS/app/index.html",
  "/%5Fos/app/index.html",
  "/%5fOS/a/x",
  "//_os/app/index.html",
  `//_os/a/${UUID}`,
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

function setup(opts: { siteStatus?: number; publicStatus?: number; publicThrows?: boolean; apiThrows?: boolean; vars?: Record<string, string | undefined>; siteScheduled?: boolean; cronThrows?: boolean } = {}) {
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
  const scheduled: string[] = [];
  const env: Record<string, unknown> = {
    OS_APP_HOST: APP,
    OS_PUBLIC_ORIGIN: `https://${PUBLIC}`,
    OS_PUBLIC_ALIASES: ` ${ALIAS} , not a host`,
    ASSETS: assets,
    ...opts.vars,
  };
  const mapped = { mapped: true };
  const d = createDispatcher<any, any>({
    site: (request, e) => {
      record("site", request, e);
      return answer("site", opts.siteStatus ?? 200, { "set-cookie": "site=1" });
    },
    scheduled: opts.siteScheduled === false ? undefined : (c) => void scheduled.push(`site ${c.cron}`),
    kernelEnv: (e) => {
      assert.equal(e, env);
      return mapped;
    },
    kernel: {
      api: (request, e) => {
        record("api", request, e);
        if (opts.apiThrows) throw new Error("the kernel broke");
        return answer("api");
      },
      mcp: (request, e) => (record("mcp", request, e), answer("mcp")),
      public: (request, e) => {
        record("public", request, e);
        if (opts.publicThrows) throw new Error("the router broke");
        return answer("public", opts.publicStatus ?? 200, { "set-cookie": "os=1" });
      },
      cron: (c, e) => {
        assert.equal(e, mapped);
        if (opts.cronThrows) throw new Error("cron broke");
        scheduled.push(`kernel ${c.cron}`);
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
  return { d, env, mapped, send, scheduled, ctx, calls };
}

const COOKIES = { cookie: "__Host-os_session=s1; site=1", authorization: "Bearer t1" };

// docs/embed.md section 5.1, written out per host kind. "site+public" is the
// site first, then the public router only after a site 404 (tested below).
function expected(kind: "app" | "public" | "other", method: string, path: string): string {
  const raw = path;
  const folded = decodeURIComponent(path).toLowerCase().replace(/\/+/g, "/");
  const reserved = folded === "/_os" || folded.startsWith("/_os/");
  if (kind === "app") {
    if (raw === "/api" || raw.startsWith("/api/")) return "api";
    if (raw === "/mcp") return "mcp";
    if (raw === "/" || raw.startsWith("/_os/app/")) return method === "GET" || method === "HEAD" ? "shell" : "405";
    return "404";
  }
  if (reserved) {
    if (kind === "public" && (raw.startsWith("/_os/a/") || raw.startsWith("/_os/f/"))) return "public";
    return "404";
  }
  return "site";
}

describe("the route table: every method on every path on each host kind", () => {
  const hosts: [string, "app" | "public" | "other"][] = [[APP, "app"], [PUBLIC, "public"], [ALIAS, "public"], ["EXAMPLE.COM", "public"], ...OTHERS.map((h) => [h, "other"] as [string, "other"])];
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
            case "site":
              assert.deepEqual(who, [want], where);
              assert.equal(res.status, 200, where);
              // The admin app and the site get the request as sent.
              assert.equal(calls[0].cookie, COOKIES.cookie, where);
              assert.equal(calls[0].authorization, COOKIES.authorization, where);
              assert.equal(calls[0].env, want === "site" ? s.env : s.mapped, where);
              break;
            case "public":
              assert.deepEqual(who, ["public"], where);
              assert.equal(res.status, 200, where);
              assert.equal(calls[0].cookie, null, `${where}: Cookie deleted`);
              assert.equal(calls[0].authorization, null, `${where}: Authorization deleted`);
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

  test("the named cases: /api/me and /mcp are never the kernel's on the public host, / is the shell only on the app host", async () => {
    const s = setup();
    for (const host of [PUBLIC, ALIAS, ...OTHERS]) {
      for (const path of ["/api/me", "/mcp"]) {
        const r = await s.send(host, "GET", path, COOKIES);
        assert.deepEqual(r.calls.map((c) => c.who), ["site"], `${host}${path}`);
      }
      assert.deepEqual((await s.send(host, "GET", "/")).calls.map((c) => c.who), ["site"]);
    }
    // With a site that answers 404 there: the site's own 404, and the kernel
    // API and MCP server are never called, with a session cookie and a token.
    // (/api/me is a valid page path, so GET and HEAD also ask the public
    // router, which has no page there.)
    const s404 = setup({ siteStatus: 404, publicStatus: 404 });
    for (const host of [PUBLIC, ALIAS, ...OTHERS]) {
      for (const method of METHODS) {
        for (const path of ["/api/me", "/mcp"]) {
          const r = await s404.send(host, method, path, COOKIES);
          const where = `${method} ${host}${path}`;
          assert.equal(r.res.status, 404, where);
          if (method !== "HEAD") assert.equal(r.text, "site answered\n", where);
          assert.ok(!r.calls.some((c) => c.who === "api" || c.who === "mcp"), where);
          assert.equal(r.calls[0].who, "site", where);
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
});

describe("the site's 404 and the public router (public host only)", () => {
  test("GET and HEAD of a valid page path ask the router, without cookies, after a site 404", async () => {
    for (const method of ["GET", "HEAD"]) {
      const s = setup({ siteStatus: 404 });
      const r = await s.send(PUBLIC, method, "/holidays", COOKIES);
      assert.deepEqual(r.calls.map((c) => c.who), ["site", "public"], method);
      assert.equal(r.calls[0].cookie, COOKIES.cookie);
      assert.equal(r.calls[1].cookie, null);
      assert.equal(r.calls[1].authorization, null);
      assert.equal(r.res.status, 200);
      assert.equal(r.res.headers.get("set-cookie"), null);
      if (method === "GET") assert.equal(r.text, "public answered\n");
    }
  });

  test("the site's own 404 goes back when the router has no page, fails or throws", async () => {
    for (const o of [{ publicStatus: 404 }, { publicStatus: 500 }, { publicStatus: 503 }, { publicThrows: true }]) {
      const s = setup({ siteStatus: 404, ...o });
      const r = await s.send(PUBLIC, "GET", "/holidays");
      assert.equal(r.res.status, 404, JSON.stringify(o));
      assert.equal(r.text, "site answered\n", JSON.stringify(o));
    }
  });

  test("no router for another method, an invalid page path, a site answer other than 404, or another host", async () => {
    const cases: [string, string, string, number][] = [
      [PUBLIC, "POST", "/holidays", 404],
      [PUBLIC, "PUT", "/holidays", 404],
      [PUBLIC, "GET", "/", 404],
      [PUBLIC, "GET", "/Holidays", 404],
      [PUBLIC, "GET", "/holidays/", 404],
      [PUBLIC, "GET", "/a//b", 404],
      [PUBLIC, "GET", "/holi%64ays", 404],
      [PUBLIC, "GET", "/index.html", 404],
      [PUBLIC, "GET", "/holidays", 410],
      [PUBLIC, "GET", "/holidays", 500],
      [OTHERS[0], "GET", "/holidays", 404],
      [OTHERS[1], "GET", "/holidays", 404],
    ];
    for (const [host, method, path, siteStatus] of cases) {
      const s = setup({ siteStatus });
      const r = await s.send(host, method, path);
      assert.deepEqual(r.calls.map((c) => c.who), ["site"], `${method} ${host}${path} site ${siteStatus}`);
      assert.equal(r.res.status, siteStatus);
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

  test("no ASSETS binding: 404, not a site page", async () => {
    const s = setup({ vars: { ASSETS: undefined } });
    const r = await s.send(APP, "GET", "/");
    assert.equal(r.res.status, 404);
    assert.deepEqual(r.calls, []);
  });

  test("SHELL_HEADERS are exactly public/_headers", () => {
    const lines = readFileSync(new URL("../public/_headers", import.meta.url), "utf8").split(/\r?\n/);
    assert.equal(lines[0].trim(), "/*");
    const fromFile = Object.fromEntries(
      lines
        .slice(1)
        .filter((l) => l.trim())
        .map((l) => {
          const i = l.indexOf(":");
          return [l.slice(0, i).trim().toLowerCase(), l.slice(i + 1).trim()];
        }),
    );
    assert.deepEqual(fromFile, SHELL_HEADERS);
  });
});

describe("hosts from config: fail closed", () => {
  test("embedHosts reads the three vars and refuses bad values", () => {
    assert.deepEqual(embedHosts({ OS_APP_HOST: "App.Example.com", OS_PUBLIC_ORIGIN: "https://Example.com/", OS_PUBLIC_ALIASES: "www.example.com,, shop.example.com " }), {
      app: "app.example.com",
      public: ["example.com", "www.example.com", "shop.example.com"],
    });
    assert.deepEqual(embedHosts({}), { app: null, public: [] });
    for (const bad of ["https://app.example.com", "app.example.com/", "app.example.com:8443", "app.example.com.", "app example.com", "*.example.com", ""]) {
      assert.equal(embedHosts({ OS_APP_HOST: bad, OS_PUBLIC_ORIGIN: "https://example.com" }).app, null, bad);
    }
    for (const bad of ["http://example.com", "example.com", "https://example.com/site", "https://example.com/?a", "https://u:p@example.com", "ftp://example.com", "not a url"]) {
      assert.deepEqual(embedHosts({ OS_PUBLIC_ORIGIN: bad, OS_PUBLIC_ALIASES: "www.example.com" }).public, [], bad);
    }
    // Local development only: http: for localhost.
    assert.deepEqual(embedHosts({ OS_APP_HOST: "app.localhost", OS_PUBLIC_ORIGIN: "http://localhost:4321" }), { app: "app.localhost", public: ["localhost"] });
    // The admin app never shares a host with the site.
    assert.equal(embedHosts({ OS_APP_HOST: "example.com", OS_PUBLIC_ORIGIN: "https://example.com" }).app, null);
    assert.equal(embedHosts({ OS_APP_HOST: "www.example.com", OS_PUBLIC_ORIGIN: "https://example.com", OS_PUBLIC_ALIASES: "www.example.com" }).app, null);
  });

  test("with no app host, nothing serves the admin app; with no public origin, nothing serves the public router", async () => {
    let s = setup({ vars: { OS_APP_HOST: undefined } });
    for (const path of ["/", "/api/me", "/mcp", "/_os/app/index.html"]) {
      const r = await s.send(APP, "GET", path, COOKIES);
      assert.ok(!r.calls.some((c) => c.who !== "site"), path);
    }
    s = setup({ vars: { OS_APP_HOST: PUBLIC } });
    assert.deepEqual((await s.send(PUBLIC, "GET", "/api/me")).calls.map((c) => c.who), ["site"]);
    s = setup({ vars: { OS_PUBLIC_ORIGIN: undefined }, siteStatus: 404 });
    assert.deepEqual((await s.send(PUBLIC, "GET", `/_os/a/${UUID}`)).calls, []);
    assert.deepEqual((await s.send(PUBLIC, "GET", "/holidays")).calls.map((c) => c.who), ["site"]);
    assert.deepEqual((await s.send(ALIAS, "GET", "/holidays")).calls.map((c) => c.who), ["site"]);
    // The admin app still answers on its own host.
    assert.deepEqual((await s.send(APP, "GET", "/api/me")).calls.map((c) => c.who), ["api"]);
  });
});

describe("kernel errors stay in the kernel (risk R5)", () => {
  test("a throwing kernel API is a plain 500 on the app host; the site is untouched", async () => {
    const s = setup({ apiThrows: true });
    const r = await s.send(APP, "GET", "/api/me");
    assert.equal(r.res.status, 500);
    assert.equal(r.text, ERROR_TEXT);
    assert.ok(!r.text.includes("the kernel broke"));
    assert.deepEqual((await s.send(PUBLIC, "GET", "/about")).res.status, 200);
  });

  test("a throwing public router on /_os is a plain 500, and the site's pages keep working", async () => {
    const s = setup({ publicThrows: true });
    const r = await s.send(PUBLIC, "GET", `/_os/a/${UUID}`);
    assert.equal(r.res.status, 500);
    assert.equal(r.text, ERROR_TEXT);
    const page = await s.send(PUBLIC, "GET", "/about");
    assert.equal(page.res.status, 200);
    assert.equal(page.text, "site answered\n");
  });

  test("a site error is the site's own: it is not turned into a kernel answer", async () => {
    const d = createDispatcher<any, any>({
      site: () => {
        throw new Error("site broke");
      },
      kernelEnv: (e) => e,
      kernel: { api: () => new Response(), mcp: () => new Response(), public: () => new Response(), cron: () => {} },
    });
    const env = { OS_APP_HOST: APP, OS_PUBLIC_ORIGIN: `https://${PUBLIC}` };
    await assert.rejects(d.fetch(new Request(`https://${PUBLIC}/about`), env, {} as any), /site broke/);
  });
});

describe("scheduled", () => {
  test("the kernel's work runs only on the kernel's own cron; the site's handler runs on every cron", async () => {
    const s = setup();
    await s.d.scheduled({ cron: KERNEL_CRON, scheduledTime: 0, noRetry() {} } as any, s.env, s.ctx);
    await s.d.scheduled({ cron: "0 * * * *", scheduledTime: 0, noRetry() {} } as any, s.env, s.ctx);
    await s.d.scheduled({ cron: "*/5 * * * *", scheduledTime: 0, noRetry() {} } as any, s.env, s.ctx);
    assert.deepEqual(s.scheduled, [`kernel ${KERNEL_CRON}`, `site ${KERNEL_CRON}`, "site 0 * * * *", "site */5 * * * *"]);
  });

  test("without a site handler only the kernel runs; a failing kernel cron does not stop the site's", async () => {
    let s = setup({ siteScheduled: false });
    await s.d.scheduled({ cron: KERNEL_CRON, scheduledTime: 0 } as any, s.env, s.ctx);
    await s.d.scheduled({ cron: "0 * * * *", scheduledTime: 0 } as any, s.env, s.ctx);
    assert.deepEqual(s.scheduled, [`kernel ${KERNEL_CRON}`]);
    s = setup({ cronThrows: true });
    await s.d.scheduled({ cron: KERNEL_CRON, scheduledTime: 0 } as any, s.env, s.ctx);
    assert.deepEqual(s.scheduled, [`site ${KERNEL_CRON}`]);
  });

  test("KERNEL_CRON is the cron in wrangler.jsonc", () => {
    const m = /"crons"\s*:\s*\[([^\]]*)\]/.exec(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
    assert.ok(m);
    assert.deepEqual(JSON.parse(`[${m[1]}]`), [KERNEL_CRON]);
  });
});
