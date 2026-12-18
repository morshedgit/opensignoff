// The embedded-mode dispatcher (issue #130, docs/embed.md sections 4.4, 5.1
// and 5.2): one Worker serves the business's site and opensignoff, and this
// file decides, per request, which of them answers.
//
// It chooses by hostname first and only then by path:
//   - the app host (OS_APP_HOST): the admin app, a Hono app with the kernel
//     API under /api, the MCP server at /mcp and the shell's files at / and
//     /_os/app/*. Anything else is a plain 404, never a site page;
//   - the public host (the host of OS_PUBLIC_ORIGIN, and OS_PUBLIC_ALIASES):
//     /_os/m/*, /_os/f/*, /_os/u/*, /_os/c/*, /_os/o/*, /_os/p/* and /_os/h/* go to the public app (the public router, with
//     Cookie and Authorization deleted first, except Authorization on /_os/h/); any other /_os path is 404;
//     everything else is the site's, and a site 404 for GET or HEAD of a
//     valid page path asks the public router before it goes back;
//   - the app host with a trailing dot: a plain 404 for everything;
//   - any other host: the site only, with /_os paths 404.
//
// The Host header is only ever compared with the configured hosts. Bad or
// missing config fails closed: no admin app without a valid OS_APP_HOST (or
// when it equals a public host), no public routes without a valid
// OS_PUBLIC_ORIGIN.
//
// This file imports no kernel module, so the route table is tested in plain
// Node with stand-ins (scripts/embed.unit.test.ts). worker/embed.ts hands it
// the real kernel; scripts/embed.test.ts runs that wiring in workerd.
import { Hono, type Context } from "hono";
import { pagePathProblem } from "../../contract/v0/validate.ts";

export type Handler<E> = (request: Request, env: E, ctx: ExecutionContext) => Response | Promise<Response>;
export type ScheduledHandler<E> = (controller: ScheduledController, env: E, ctx: ExecutionContext) => void | Promise<void>;

// The vars and the binding the dispatcher itself reads from the site's env.
export type EmbedVars = {
  OS_APP_HOST?: string;
  OS_PUBLIC_ORIGIN?: string;
  OS_PUBLIC_ALIASES?: string;
  // The combined static assets (the site's and the shell's), with
  // run_worker_first: true (docs/embed.md section 6).
  ASSETS?: Fetcher;
};

// What the kernel provides. `api` is the kernel API with its paths under
// /api, `public` the public router (today's servePublic), `cron` the kernel's
// scheduled work.
export type KernelHandlers<K> = {
  api: Handler<K>;
  mcp: Handler<K>;
  public: Handler<K>;
  cron: ScheduledHandler<K>;
};

// The local hosts under astro dev (docs/embed.md section 4.5): the site's
// entry imports them from virtual:opensignoff/local, which is null in every
// build. When given, they replace OS_APP_HOST and OS_PUBLIC_ORIGIN and go
// through the same fail-closed checks.
export type LocalHosts = { appHost: string; publicOrigin: string };

export type DispatcherOptions<E, K> = {
  // The site's own handler (embedded). Absent (standalone): no site, so
  // any host that is neither the app host nor the public host gets 404,
  // and the public host serves pages straight from the public router.
  site?: Handler<E>;
  // The two hosts from the env (hostsOf). Absent: the embedded OS_ vars
  // (embedHosts, with the local option).
  hosts?: (env: E) => Hosts;
  local?: LocalHosts | null;
  scheduled?: ScheduledHandler<E>;
  kernel: KernelHandlers<K>;
  // The env kernel code sees: the OS_ names mapped to the kernel's own
  // (issue #131, env.ts embeddedKernelEnv). The site handler gets the site's
  // env unchanged.
  kernelEnv: (env: E) => K;
};

// The kernel's own cron expression (wrangler.jsonc triggers.crons). A site
// cron never runs the kernel's work a second time in that minute.
export const KERNEL_CRON = "* * * * *";

// The shell's security headers, set in code on every shell answer, in both
// modes (issue #374): this is the only place they are defined. In embedded
// mode a _headers file in the combined output is the site's (docs/embed.md
// section 5.3).
export const SHELL_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-src 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
};

// The shell is built with Astro base "/_os/app/" (docs/embed.md section 5.1).
export const SHELL_BASE = "/_os/app/";

// The host map (issue #374): every route family the kernel serves, and the
// one host that serves it. "app" is the app host (the shell, sign-in, the
// kernel API and MCP); "public" is the public host (everything a visitor or
// an email reaches). Routing reads this table and nothing else: the
// dispatcher registers exactly these routes on each host (a test compares
// them with what Hono registered), and the other host answers them 404.
// Published pages are the public host's too: there they come after the
// site, when there is one (a site 404 for GET or HEAD of a valid page path
// asks the public router), and straight from the router when there is none
// (standalone).
//
// Standalone, the two hosts are two subdomains (crm.example.com and
// go.example.com); embedded, the public host is the site's own host.
export type HostFamily = "app" | "public";
export type HostRoute = { family: HostFamily; method: "ALL" | "GET"; path: string; serves: string };
export const HOST_MAP: readonly HostRoute[] = [
  { family: "app", method: "ALL", path: "/api", serves: "the kernel API (its own 404 for /api itself)" },
  { family: "app", method: "ALL", path: "/api/*", serves: "the kernel API" },
  { family: "app", method: "ALL", path: "/mcp", serves: "the MCP server" },
  { family: "app", method: "GET", path: "/", serves: "the shell's index.html" },
  { family: "app", method: "GET", path: "/_os/app/*", serves: "the shell's files" },
  { family: "app", method: "ALL", path: "/", serves: "405 for any other method" },
  { family: "app", method: "ALL", path: "/_os/app/*", serves: "405 for any other method" },
  { family: "public", method: "ALL", path: "/_os/m/*", serves: "the public router: a file an approved page or email uses" },
  { family: "public", method: "ALL", path: "/_os/f/*", serves: "the public router: a form post" },
  { family: "public", method: "ALL", path: "/_os/u/*", serves: "the public router: the unsubscribe link and the one-click unsubscribe" },
  { family: "public", method: "ALL", path: "/_os/c/*", serves: "the public router: a tracked link in an email" },
  { family: "public", method: "ALL", path: "/_os/o/*", serves: "the public router: the open image in an HTML email" },
  { family: "public", method: "ALL", path: "/_os/p/*", serves: "the public router: signed provider events" },
  { family: "public", method: "ALL", path: "/_os/h/*", serves: "the public router: a call from outside to a plugin, and its bot-check token (Authorization kept for the key check)" },
  { family: "public", method: "ALL", path: "/_os/s/*", serves: "the public router: a signed link to a file of an approved share item (issue #350)" },
];

// Per host, what Hono registered must be exactly this (a test compares).
export const ADMIN_HOST_ROUTES = HOST_MAP.filter((r) => r.family === "app");
export const PUBLIC_HOST_ROUTES = HOST_MAP.filter((r) => r.family === "public");

// The kernel's public paths on the public host (the route table above).
// scripts/embed.unit.test.ts checks them against the public router's own
// table (public-routes.ts).
export const PUBLIC_PREFIXES: readonly string[] = PUBLIC_HOST_ROUTES.map((r) => r.path.replace(/\*$/, ""));

const PLAIN = { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" };
export const NOT_FOUND_TEXT = "Not found.\n";
export const ERROR_TEXT = "Something went wrong on our side. Please try again later.\n";
const notFound = () => new Response(NOT_FOUND_TEXT, { status: 404, headers: PLAIN });
const failed = () => new Response(ERROR_TEXT, { status: 500, headers: PLAIN });
const errorText = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));

// ---------------------------------------------------------------------------
// Hosts
// ---------------------------------------------------------------------------

export type Hosts = { app: string | null; public: readonly string[] };

const HOSTNAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

// A bare hostname (no scheme, port, path or trailing dot), lowercased, or null.
export function bareHost(raw: string | undefined): string | null {
  const h = raw?.trim().toLowerCase();
  return h && h.length <= 253 && HOSTNAME.test(h) ? h : null;
}

const isLocal = (host: string) => host === "localhost" || host.endsWith(".localhost");

// The host of OS_PUBLIC_ORIGIN: https: with no path, query or credentials;
// http: only for localhost (docs/embed.md section 4.5). Otherwise null.
export function originHost(raw: string | undefined): string | null {
  const s = raw?.trim();
  if (!s) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.username || u.password || u.search || u.hash || u.pathname !== "/") return null;
  const host = bareHost(u.hostname);
  if (!host) return null;
  return u.protocol === "https:" || (u.protocol === "http:" && isLocal(host)) ? host : null;
}

// The one reader of the two hosts (issue #374), for both modes: the app
// host (a bare host name) and the public host (the host of the public
// origin) plus its aliases. Bad or missing values fail closed (null, []),
// and the app host never shares a host with the public side (section 5.3).
export function hostsOf(v: { appHost?: string; publicOrigin?: string; publicAliases?: string }): Hosts {
  const main = originHost(v.publicOrigin);
  const aliases = main ? (v.publicAliases ?? "").split(",").map((a) => bareHost(a)).filter((a): a is string => a !== null) : [];
  const publicHosts = main ? [main, ...aliases] : [];
  const app = bareHost(v.appHost);
  return { app: app && !publicHosts.includes(app) ? app : null, public: publicHosts };
}

// Embedded: the site's OS_ vars, or the local hosts under astro dev.
export function embedHosts(vars: EmbedVars, local?: LocalHosts | null): Hosts {
  if (local) return hostsOf({ appHost: local.appHost, publicOrigin: local.publicOrigin, publicAliases: vars.OS_PUBLIC_ALIASES });
  return hostsOf({ appHost: vars.OS_APP_HOST, publicOrigin: vars.OS_PUBLIC_ORIGIN, publicAliases: vars.OS_PUBLIC_ALIASES });
}

// "app-dot" is the app host written with a trailing dot (app.example.com.):
// the same name in DNS, but not the admin app's origin, so it serves nothing
// at all, not even the site (issue #139).
export type HostKind = "app" | "app-dot" | "public" | "other";

export function hostKind(url: URL, hosts: Hosts): HostKind {
  const h = url.hostname.toLowerCase();
  if (hosts.app !== null && h === hosts.app) return "app";
  if (hosts.app !== null && h === `${hosts.app}.`) return "app-dot";
  if (hosts.public.includes(h)) return "public";
  return "other";
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

// Under the kernel's reserved prefix, in any spelling a site or the assets
// layer might decode or fold (case, %-escapes, repeated slashes): never
// handed to the site.
//
// Each valid %XX is decoded on its own, so one bad escape elsewhere in the
// path (`%ZZ`, a lone `%E0`) cannot stop `%5F` from folding to `_`, and the
// decoding repeats, so a double-encoded `%255Fos` is reserved too (issue
// #139). Bytes decode one by one, not as UTF-8: only the ASCII of "/_os"
// matters here.
//
// The repeats are capped (issue #142): this runs on every request to every
// host, and a chain like `/%252525...255Fos` peels one level per pass, so an
// uncapped loop costs CPU that grows with the square of the path length. A
// path that still holds a valid %XX after FOLD_PASSES passes is not a
// spelling of anything legitimate: it folds to the reserved prefix (fails
// closed: 404, the site is not called).
export const FOLD_PASSES = 6;
const ESCAPE = /%[0-9a-fA-F]{2}/;
const ESCAPES = /%[0-9a-fA-F]{2}/g;

// `passes` is the number of decoding passes that ran (the tests count them).
export function foldPathCounted(pathname: string): { path: string; passes: number } {
  let p = pathname;
  let passes = 0;
  while (ESCAPE.test(p)) {
    if (passes === FOLD_PASSES) return { path: "/_os", passes };
    p = p.replace(ESCAPES, (e) => String.fromCharCode(parseInt(e.slice(1), 16)));
    passes++;
  }
  return { path: p.toLowerCase().replace(/\/+/g, "/"), passes };
}

export function foldPath(pathname: string): string {
  return foldPathCounted(pathname).path;
}

// The kernel env under astro dev (docs/embed.md section 4.5): the mapped env,
// plus the local public origin as PUBLIC_ORIGIN and the local app host as
// APP_HOST when they pass the same checks as the hosts; otherwise the kernel
// has none (fails closed).
// With no local option the mapper is returned as it is.
export function withLocalOrigin<E, K>(map: (env: E) => K, local: LocalHosts | null | undefined): (env: E) => K {
  if (!local) return map;
  const origin = originHost(local.publicOrigin) ? new URL(local.publicOrigin.trim()).origin : undefined;
  const app = bareHost(local.appHost) ?? undefined;
  return (env) => ({ ...map(env), APP_HOST: app, PUBLIC_ORIGIN: origin });
}

export function isReserved(pathname: string): boolean {
  const p = foldPath(pathname);
  return p === "/_os" || p.startsWith("/_os/");
}

// A shell file path: under /_os/app/, plain file name characters only (the
// shell's built names), so no %-escape or backslash can name a file outside
// it. The URL parser has already removed "." and ".." segments.
const SHELL_PATH = /^\/_os\/app\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]*$/;

// Issue #341: a call to a plugin's inbound endpoint (/_os/h/) keeps its
// Authorization header, which the public router lifts out for the kernel's
// key check (public-site.ts servePublic); every other request loses it.
function stripCredentials(request: Request): Request {
  const headers = new Headers(request.headers);
  headers.delete("cookie");
  if (!new URL(request.url).pathname.startsWith("/_os/h/")) headers.delete("authorization");
  return new Request(request, { headers });
}

// ---------------------------------------------------------------------------
// The dispatcher
// ---------------------------------------------------------------------------

export function createDispatcher<E extends EmbedVars, K>(options: DispatcherOptions<E, K>): {
  fetch(request: Request, env: E, ctx: ExecutionContext): Promise<Response>;
  scheduled(controller: ScheduledController, env: E, ctx: ExecutionContext): Promise<void>;
  admin: Hono<{ Bindings: E }>;
  public: Hono<{ Bindings: E }>;
} {
  const { kernel, kernelEnv } = options;
  const site: Handler<E> = options.site ?? (() => notFound());
  const hostsFor = options.hosts ?? ((env: E) => embedHosts(env, options.local));

  // The public router, its cookies and credentials removed and any
  // Set-Cookie dropped from the answer (docs/public.md section 3).
  const askPublic = async (request: Request, env: E, ctx: ExecutionContext) => {
    const res = await kernel.public(stripCredentials(request), kernelEnv(env), ctx);
    const out = new Response(res.body, res);
    out.headers.delete("set-cookie");
    return out;
  };

  // The admin app: the app host only.
  const admin = new Hono<{ Bindings: E }>();
  type C = Context<{ Bindings: E }>;
  // Hono's own ExecutionContext type lags the Workers one; it is the same object.
  const ctxOf = (c: C) => c.executionCtx as unknown as ExecutionContext;
  const toApi = (c: C) => kernel.api(c.req.raw, kernelEnv(c.env), ctxOf(c));
  const shell = async (request: Request, env: E, path: string): Promise<Response> => {
    if (!SHELL_PATH.test(path)) return notFound();
    if (!env.ASSETS) {
      console.error("opensignoff: no ASSETS binding, so the shell is not served");
      return notFound();
    }
    const headers = new Headers(request.headers);
    headers.delete("cookie");
    headers.delete("authorization");
    const res = await env.ASSETS.fetch(new Request(new URL(path, request.url), { method: request.method, headers }));
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(SHELL_HEADERS)) out.headers.set(k, v);
    out.headers.delete("set-cookie");
    return out;
  };
  // On the raw path: Hono matches a decoded one, and its "/_os/app/*" also
  // matches "/_os/app", which is not a shell path.
  const notAllowed = (c: C) => {
    const raw = new URL(c.req.url).pathname;
    return raw === "/" || SHELL_PATH.test(raw) ? new Response("Method not allowed.\n", { status: 405, headers: { ...PLAIN, allow: "GET, HEAD" } }) : notFound();
  };
  // Each app route of the host map, by what it serves.
  const appHandler = (r: HostRoute): ((c: C) => Response | Promise<Response>) => {
    if (r.path === "/mcp") return (c) => kernel.mcp(c.req.raw, kernelEnv(c.env), ctxOf(c));
    if (r.path.startsWith("/api")) return toApi;
    if (r.method === "ALL") return notAllowed;
    return (c) => shell(c.req.raw, c.env, r.path === "/" ? SHELL_BASE : new URL(c.req.url).pathname);
  };
  for (const r of ADMIN_HOST_ROUTES) {
    if (r.method === "GET") admin.get(r.path, appHandler(r));
    else admin.all(r.path, appHandler(r));
  }
  admin.notFound(() => notFound());
  admin.onError((err) => {
    console.error(`opensignoff admin: ${errorText(err)}`);
    return failed();
  });

  // The public app: the kernel's paths on the public host. Everything else
  // on that host is the site's and never enters this app.
  const pub = new Hono<{ Bindings: E }>();
  const toPublic = (c: C) => {
    // On the raw path: Hono matches a decoded one.
    const raw = new URL(c.req.url).pathname;
    if (!PUBLIC_PREFIXES.some((p) => raw.startsWith(p))) return notFound();
    return askPublic(c.req.raw, c.env, ctxOf(c));
  };
  for (const r of PUBLIC_HOST_ROUTES) pub.all(r.path, toPublic);
  pub.notFound(() => notFound());
  pub.onError((err) => {
    console.error(`opensignoff public: ${errorText(err)}`);
    return failed();
  });

  // The site, then for a 404 on GET or HEAD of a valid page path, the public
  // router. The site's own 404 goes back when the router has no page, and
  // when the router fails: a kernel error never replaces a site answer.
  const siteWithPages = async (request: Request, env: E, ctx: ExecutionContext, pathname: string) => {
    const mine = await site(request, env, ctx);
    if (mine.status !== 404 || (request.method !== "GET" && request.method !== "HEAD") || pagePathProblem(pathname) !== null) return mine;
    let theirs: Response;
    try {
      theirs = await askPublic(request, env, ctx);
    } catch (err) {
      console.error(`opensignoff public: ${errorText(err)}`);
      return mine;
    }
    if (theirs.status === 404 || theirs.status >= 500) {
      await theirs.body?.cancel();
      return mine;
    }
    await mine.body?.cancel();
    return theirs;
  };

  return {
    admin,
    public: pub,
    async fetch(request, env, ctx) {
      const url = new URL(request.url);
      let kind: HostKind = "other";
      try {
        kind = hostKind(url, hostsFor(env));
      } catch (err) {
        console.error(`opensignoff: host check failed, serving the site only: ${errorText(err)}`);
      }
      if (kind === "app") return admin.fetch(request, env, ctx);
      if (kind === "app-dot") return notFound();
      if (isReserved(url.pathname)) return kind === "public" ? pub.fetch(request, env, ctx) : notFound();
      return kind === "public" ? siteWithPages(request, env, ctx, url.pathname) : site(request, env, ctx);
    },
    async scheduled(controller, env, ctx) {
      if (controller.cron === KERNEL_CRON) {
        try {
          await kernel.cron(controller, kernelEnv(env), ctx);
        } catch (err) {
          console.error(`opensignoff cron failed: ${errorText(err)}`);
        }
      }
      if (options.scheduled) await options.scheduled(controller, env, ctx);
    },
  };
}
