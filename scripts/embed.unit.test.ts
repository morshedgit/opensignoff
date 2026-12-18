// Issue #130: the embedded-mode dispatcher's route table in plain Node
// (docs/embed.md section 5.1). The kernel and the site are stand-ins that
// record what reached them, so every method on every path on each of the
// three host kinds shows who answered, what they saw (cookies), and that a
// kernel failure never reaches a site route. scripts/embed.test.ts runs the
// same dispatcher with the real kernel in workerd.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  ADMIN_HOST_ROUTES,
  createDispatcher,
  embedHosts,
  ERROR_TEXT,
  FOLD_PASSES,
  foldPath,
  foldPathCounted,
  hostsOf,
  KERNEL_CRON,
  NOT_FOUND_TEXT,
  PUBLIC_HOST_ROUTES,
  PUBLIC_PREFIXES,
  SHELL_HEADERS,
  type LocalHosts,
  withLocalOrigin,
} from "../worker/kernel/host-dispatch.ts";
import { appOrigin, appUrl, EMBED_PREFIX, embeddedKernelEnv, KERNEL_ENV_NAMES, publicOrigin, publicUrl, siteOrigin, TEST_ENV_NAMES } from "../worker/kernel/env.ts";
import { PUBLIC_ROUTES } from "../worker/kernel/public-routes.ts";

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

function setup(opts: { siteStatus?: number; publicStatus?: number; publicThrows?: boolean; apiThrows?: boolean; vars?: Record<string, string | undefined>; siteScheduled?: boolean; cronThrows?: boolean; local?: LocalHosts | null } = {}) {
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
    local: opts.local,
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
    if (kind === "public" && ["/_os/m/", "/_os/f/", "/_os/u/", "/_os/c/", "/_os/o/", "/_os/p/", "/_os/h/", "/_os/s/"].some((p) => raw.startsWith(p))) return "public";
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

  test("the public host forwards exactly the public router's /_os/ prefixes (public-routes.ts)", () => {
    const fromRouter = [...new Set(PUBLIC_ROUTES.map((r) => r.path.replace(/[:*].*$/, "")).filter((p) => p.startsWith("/_os/")))].sort();
    assert.deepEqual([...PUBLIC_PREFIXES].sort(), fromRouter);
    assert.deepEqual(PUBLIC_HOST_ROUTES.map((r) => r.path.replace(/\*$/, "")).sort(), fromRouter);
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

  test("the shell's headers are set in code only: no _headers file is built into the shell (issue #374)", () => {
    // A _headers file under the shell's base would be served as a file.
    assert.equal(existsSync(new URL("../public/_headers", import.meta.url)), false);
    assert.equal(SHELL_HEADERS["x-frame-options"], "DENY");
    assert.match(SHELL_HEADERS["content-security-policy"], /frame-ancestors 'none'/);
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
    assert.deepEqual((await s.send(PUBLIC, "GET", `/_os/m/${UUID}/pic.png`)).calls, []);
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
    const r = await s.send(PUBLIC, "GET", `/_os/m/${UUID}/pic.png`);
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

// ---------------------------------------------------------------------------
// Issue #139: the reserved prefix in any spelling, and the app host with a
// trailing dot.
// ---------------------------------------------------------------------------

describe("reserved paths that do not decode as a whole (issue #139)", () => {
  // A bad escape elsewhere in the path, a lone UTF-8 lead byte, a
  // double-encoded underscore or slash: still /_os, never the site's.
  const URLS = [
    "/%5Fos/app/index.html%ZZ",
    "/%5Fos/app/%E0",
    "/%255Fos/app/index.html",
    "/%25255Fos/a/x",
    "/%2F_os/app/index.html",
    "/%5F%6F%73/app/%",
  ];
  for (const [host, kind] of [[PUBLIC, "public"], [ALIAS, "public"], [OTHERS[0], "other"], [APP, "app"]] as const) {
    test(`${host} (${kind}): 404 without calling the site`, async () => {
      const s = setup({ siteStatus: 404 });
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
    const s = setup({ siteStatus: 200 });
    for (const host of [PUBLIC, ALIAS, OTHERS[0], APP]) {
      for (const path of [chain, over, "/about%" + "25".repeat(FOLD_PASSES) + "41"]) {
        for (const method of METHODS) {
          const { res, calls } = await s.send(host, method, path, COOKIES);
          assert.equal(res.status, 404, `${method} ${host}${path.slice(0, 40)}`);
          assert.deepEqual(calls, [], `${method} ${host}`);
        }
      }
    }
  });

  test("legitimate paths still reach the site, in few passes (issue #142)", async () => {
    assert.deepEqual(foldPathCounted("/_osaka"), { path: "/_osaka", passes: 0 });
    assert.deepEqual(foldPathCounted("/%5Fosaka"), { path: "/_osaka", passes: 1 });
    assert.equal(foldPath("/about%20us"), "/about us");
    const s = setup({ siteStatus: 200 });
    for (const path of ["/_osaka", "/%5Fosaka", "/_osaka/x", "/about%20us"]) {
      const { res, calls } = await s.send(PUBLIC, "GET", path, COOKIES);
      assert.deepEqual([res.status, calls.map((c) => c.who)], [200, ["site"]], path);
    }
  });

  test("the app host with a trailing dot serves nothing: plain 404, no site, no kernel", async () => {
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

// ---------------------------------------------------------------------------
// docs/embed.md section 4.5: the local hosts under astro dev.
// ---------------------------------------------------------------------------

describe("the local option", () => {
  const LOCAL = { appHost: "app.localhost", publicOrigin: "http://localhost:4321" };

  test("given, its hosts replace OS_APP_HOST and OS_PUBLIC_ORIGIN", async () => {
    const s = setup({ local: LOCAL });
    assert.deepEqual((await s.send("app.localhost", "GET", "/api/me")).calls.map((c) => c.who), ["api"]);
    assert.deepEqual((await s.send("localhost", "GET", `/_os/m/${UUID}/pic.png`)).calls.map((c) => c.who), ["public"]);
    // The configured hosts no longer serve the kernel.
    assert.deepEqual((await s.send(APP, "GET", "/api/me")).calls.map((c) => c.who), ["site"]);
    const r = await s.send(PUBLIC, "GET", `/_os/m/${UUID}/pic.png`);
    assert.deepEqual([r.res.status, r.calls], [404, []]);
  });

  test("null or absent: the configured hosts, unchanged", async () => {
    for (const local of [null, undefined]) {
      const s = setup({ local });
      assert.deepEqual((await s.send(APP, "GET", "/api/me")).calls.map((c) => c.who), ["api"]);
      assert.deepEqual((await s.send("app.localhost", "GET", "/api/me")).calls.map((c) => c.who), ["site"]);
    }
  });

  test("withLocalOrigin: the local origin becomes PUBLIC_ORIGIN and the local app host APP_HOST; a bad one leaves it undefined; no local keeps the mapper (issue #142)", () => {
    const map = (env: { a: number }) => ({ a: env.a, PUBLIC_ORIGIN: "https://deploy.example.com" });
    assert.equal(withLocalOrigin(map, null), map);
    assert.equal(withLocalOrigin(map, undefined), map);
    assert.deepEqual(withLocalOrigin(map, LOCAL)({ a: 1 }), { a: 1, APP_HOST: "app.localhost", PUBLIC_ORIGIN: "http://localhost:4321" });
    assert.equal(withLocalOrigin(map, { appHost: "app.localhost:4321", publicOrigin: "http://localhost:4321" })({ a: 3 }).APP_HOST, undefined);
    for (const publicOrigin of ["http://localhost:4321/x", "http://example.com", "not a url", ""]) {
      const env = withLocalOrigin(map, { appHost: "app.localhost", publicOrigin })({ a: 2 });
      assert.deepEqual(env, { a: 2, APP_HOST: "app.localhost", PUBLIC_ORIGIN: undefined }, publicOrigin);
      assert.ok("PUBLIC_ORIGIN" in env);
    }
  });

  test("the same fail-closed checks: bad local values serve no admin app and no public router", async () => {
    assert.deepEqual(embedHosts({}, LOCAL), { app: "app.localhost", public: ["localhost"] });
    assert.deepEqual(embedHosts({ OS_APP_HOST: APP, OS_PUBLIC_ORIGIN: `https://${PUBLIC}` }, { appHost: "http://app.localhost", publicOrigin: "http://example.com" }), { app: null, public: [] });
    assert.equal(embedHosts({}, { appHost: "localhost", publicOrigin: "http://localhost:4321" }).app, null, "the admin app never shares the site's host");
    const s = setup({ local: { appHost: "app.localhost:4321", publicOrigin: "http://localhost:4321/x" } });
    for (const host of ["app.localhost", "localhost", APP, PUBLIC]) {
      for (const path of ["/api/me", "/mcp", `/_os/m/${UUID}/pic.png`]) assert.ok(!(await s.send(host, "GET", path)).calls.some((c) => c.who !== "site"), `${host}${path}`);
    }
  });
});

// ---------------------------------------------------------------------------
// Issue #131: the OS_ names (docs/embed.md section 4.3).
// ---------------------------------------------------------------------------

const wrangler = () => JSON.parse(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, ""));

describe("the OS_ env mapping", () => {
  test("embeddedKernelEnv maps each kernel name from its OS_ name and nothing else", () => {
    const site: Record<string, unknown> = {};
    for (const n of KERNEL_ENV_NAMES) site[EMBED_PREFIX + n] = { kernel: n };
    // The site's own names, test switches under both spellings, and other vars.
    Object.assign(site, { DB: "site db", SETUP_TOKEN: "site token", PUBLIC_ORIGIN: "https://decoy.example.net", ASSETS: "assets", APP_HOST: "decoy.example.net", SPIKE_ROUTES: "1", OS_SPIKE_ROUTES: "1", OS_FAKE_CORE_ON: "1", OS_TEST_TIME_SCALE: "86400" });
    const env = embeddedKernelEnv(site) as unknown as Record<string, unknown>;
    assert.deepEqual(Object.keys(env).sort(), [...KERNEL_ENV_NAMES].sort());
    for (const n of KERNEL_ENV_NAMES) assert.deepEqual(env[n], { kernel: n }, n);
    assert.equal(embeddedKernelEnv(site), env, "one mapped env per site env");
  });

  test("a missing OS_ name stays missing: the site's plain name never fills it", () => {
    const env = embeddedKernelEnv({ DB: "site db", SETUP_TOKEN: "site token", VAULT_KEY: "site key", OS_PUBLIC_ORIGIN: "https://example.com" }) as unknown as Record<string, unknown>;
    assert.deepEqual(env, { PUBLIC_ORIGIN: "https://example.com" });
  });

  test("KERNEL_ENV_NAMES is wrangler.jsonc's kernel bindings and secrets, plus APP_HOST and PUBLIC_ORIGIN from the deploy config", () => {
    const c = wrangler();
    // Standalone-only: the spike's classes and the test fake. Classify any
    // new binding here or in KERNEL_ENV_NAMES.
    const STANDALONE_ONLY = ["PLUGIN_HOST", "FAKE_CORE", "APPROVAL"];
    const names = [
      ...c.worker_loaders.map((b: { binding: string }) => b.binding),
      ...c.d1_databases.map((b: { binding: string }) => b.binding),
      ...(c.r2_buckets ?? []).map((b: { binding: string }) => b.binding),
      ...c.durable_objects.bindings.map((b: { name: string }) => b.name),
      ...c.workflows.map((b: { binding: string }) => b.binding),
      ...c.ratelimits.map((b: { name: string }) => b.name),
      ...(c.send_email ?? []).map((b: { name: string }) => b.name),
      ...c.secrets.required,
      ...Object.keys(c.vars ?? {}),
    ];
    const unclassified = names.filter((n) => !STANDALONE_ONLY.includes(n) && !(KERNEL_ENV_NAMES as readonly string[]).includes(n));
    assert.deepEqual(unclassified, [], "a binding in wrangler.jsonc that embedded mode would not map");
    // EMAIL (issue #156) is commented out in wrangler.jsonc: it needs Email
    // Routing on the account, so a deploy turns it on by hand.
    assert.match(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"), /^\s*\/\/ "send_email": \[\{ "name": "EMAIL" \}\],$/m);
    // BACKUP_BUCKET (issue #351) is commented out too: the Owner makes the
    // bucket and turns it on.
    assert.match(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"), /^\s*\/\/ , \{ "binding": "BACKUP_BUCKET", "bucket_name": "opensignoff-backups" \}$/m);
    assert.deepEqual([...KERNEL_ENV_NAMES].sort(), [...names.filter((n) => !STANDALONE_ONLY.includes(n) && n !== "EMAIL"), "APP_HOST", "PUBLIC_ORIGIN", "EMAIL", "BACKUP_BUCKET"].sort());
    // No test-only name is ever mapped.
    for (const n of TEST_ENV_NAMES) assert.ok(!(KERNEL_ENV_NAMES as readonly string[]).includes(n), n);
    // The binding `--backup-bucket` writes reaches the kernel as BACKUP_BUCKET.
    const bucket = { put() {} };
    assert.equal((embeddedKernelEnv({ OS_BACKUP_BUCKET: bucket }) as unknown as Record<string, unknown>).BACKUP_BUCKET, bucket);
  });

  test("worker/embed-classes.ts exports every kernel class worker/index.ts exports, under the same name, and no test class", () => {
    const exportsOf = (file: string, re: RegExp) => [...readFileSync(new URL(file, import.meta.url), "utf8").matchAll(re)].flatMap((m) => m[1].split(",").map((x) => x.trim()).filter(Boolean));
    const kernel = exportsOf("../worker/index.ts", /^export \{([^}]*)\} from "\.\/kernel\//gm).filter((n) => n !== "FakeCore");
    const embedded = [...readFileSync(new URL("../worker/embed-classes.ts", import.meta.url), "utf8").matchAll(/^export class (\w+) extends Base(\w+) \{/gm)].map((m) => {
      assert.equal(m[1], m[2], `${m[1]} must extend the kernel class of the same name`);
      return m[1];
    });
    assert.deepEqual([...embedded].sort(), [...kernel].sort());
    // Every one of them maps the env.
    const src = readFileSync(new URL("../worker/embed-classes.ts", import.meta.url), "utf8");
    assert.equal(src.match(/super\(ctx, embeddedKernelEnv\(env\)\);/g)?.length, embedded.length);
  });
});

describe("links on each host (issue #374)", () => {
  test("publicOrigin is exactly as strict as the host map's reading of the public origin", () => {
    assert.equal(publicOrigin({ PUBLIC_ORIGIN: "https://go.example.com" }), "https://go.example.com");
    assert.equal(publicOrigin({ PUBLIC_ORIGIN: " https://go.example.com/ " }), "https://go.example.com");
    assert.equal(publicOrigin({ PUBLIC_ORIGIN: "http://go.localhost:8787" }), "http://go.localhost:8787");
    for (const bad of ["http://go.example.com", "https://go.example.com/x", "https://go.example.com?x", "https://user@go.example.com", "https://*.example.com", "https://go.example.com.", "go.example.com", "", undefined]) {
      assert.equal(publicOrigin({ PUBLIC_ORIGIN: bad }), null, String(bad));
      assert.equal(hostsOf({ publicOrigin: bad }).public.length, 0, String(bad));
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
