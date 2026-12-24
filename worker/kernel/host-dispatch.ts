// The Worker's dispatcher (issue #374): it decides, per request, which part
// of the kernel answers.
//
// It chooses by hostname first and only then by path:
//   - the app host (APP_HOST): the admin app, a Hono app with the kernel
//     API under /api, the MCP server at /mcp, the OAuth authorization
//     server for MCP clients (issue #406) under /oauth/ and /.well-known/,
//     and the shell's files at / and /_os/app/*. Anything else is a plain
//     404;
//   - the public host (the host of PUBLIC_ORIGIN): the /_os/ prefixes of the
//     host map go to the public router, with Cookie and Authorization
//     deleted first (except Authorization on /_os/h/); any other /_os path is
//     404; GET or HEAD of a valid page path asks the public router for a
//     published page; everything else is 404;
//   - the app host with a trailing dot, and any other host: a plain 404.
//
// The Host header is only ever compared with the configured hosts. Bad or
// missing config fails closed: no admin app without a valid APP_HOST (or
// when it equals the public host), no public routes without a valid
// PUBLIC_ORIGIN.
//
// This file imports no kernel module, so the route table is tested in plain
// Node with stand-ins (scripts/host-dispatch.unit.test.ts). worker/index.ts
// hands it the real kernel.
import { Hono, type Context } from "hono";
import { pagePathProblem } from "../../contract/v0/validate.ts";
import { bareHost, originHost } from "./env.ts";

export type Handler<E> = (request: Request, env: E, ctx: ExecutionContext) => Response | Promise<Response>;

// The binding the dispatcher itself reads: the built shell (wrangler.jsonc
// assets, run_worker_first).
export type DispatchEnv = { ASSETS?: Fetcher };

// What the kernel provides. `api` is the kernel API with its paths under
// /api, `public` the public router (servePublic).
export type KernelHandlers<E> = {
  api: Handler<E>;
  mcp: Handler<E>;
  // Issue #406: the OAuth routes for MCP clients (mcp-oauth.ts serveOAuth).
  oauth: Handler<E>;
  public: Handler<E>;
};

export type DispatcherOptions<E> = {
  // The two hosts from the env (hostsOf).
  hosts: (env: E) => Hosts;
  kernel: KernelHandlers<E>;
};

// The shell's security headers, set in code on every shell answer (issue
// #374): this is the only place they are defined.
export const SHELL_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-src 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
};

// The shell is built with Astro base "/_os/app/" (astro.config.mjs).
export const SHELL_BASE = "/_os/app/";

// The host map (issue #374): every route family the kernel serves, and the
// one host that serves it. "app" is the app host (the shell, sign-in, the
// kernel API and MCP); "public" is the public host (everything a visitor or
// an email reaches). Routing reads this table and nothing else: the
// dispatcher registers exactly these routes on each host (a test compares
// them with what Hono registered), and the other host answers them 404.
// Published pages are the public host's too, straight from the public
// router (GET or HEAD of a valid page path).
//
// The two hosts are two subdomains, such as crm.example.com and
// go.example.com.
export type HostFamily = "app" | "public";
// `handler` names the function that answers the route (issue #381): the
// dispatcher keeps one function per key, so a new route family is one row.
export type HandlerKey = "api" | "mcp" | "oauth" | "shell" | "notAllowed" | "public";
type RouteBase = { method: "ALL" | "GET"; path: string; serves: string };
export type AppRoute = RouteBase & { family: "app"; handler: Exclude<HandlerKey, "public"> };
export type PublicRoute = RouteBase & { family: "public"; handler: "public" };
export type HostRoute = AppRoute | PublicRoute;
export const HOST_MAP: readonly HostRoute[] = [
  { family: "app", method: "ALL", path: "/api", handler: "api", serves: "the kernel API (its own 404 for /api itself)" },
  { family: "app", method: "ALL", path: "/api/*", handler: "api", serves: "the kernel API" },
  { family: "app", method: "ALL", path: "/mcp", handler: "mcp", serves: "the MCP server" },
  { family: "app", method: "ALL", path: "/.well-known/oauth-protected-resource", handler: "oauth", serves: "OAuth for MCP clients: the protected resource metadata (issue #406)" },
  { family: "app", method: "ALL", path: "/.well-known/oauth-protected-resource/mcp", handler: "oauth", serves: "OAuth for MCP clients: the protected resource metadata of /mcp" },
  { family: "app", method: "ALL", path: "/.well-known/oauth-authorization-server", handler: "oauth", serves: "OAuth for MCP clients: the authorization server metadata" },
  { family: "app", method: "ALL", path: "/oauth/authorize", handler: "oauth", serves: "OAuth for MCP clients: the authorize endpoint (hands over to the shell's consent page)" },
  { family: "app", method: "ALL", path: "/oauth/token", handler: "oauth", serves: "OAuth for MCP clients: the token endpoint (codes, refresh, revocation)" },
  { family: "app", method: "ALL", path: "/oauth/register", handler: "oauth", serves: "OAuth for MCP clients: dynamic client registration" },
  { family: "app", method: "GET", path: "/", handler: "shell", serves: "the shell's index.html" },
  { family: "app", method: "GET", path: "/_os/app/*", handler: "shell", serves: "the shell's files" },
  { family: "app", method: "ALL", path: "/", handler: "notAllowed", serves: "405 for any other method" },
  { family: "app", method: "ALL", path: "/_os/app/*", handler: "notAllowed", serves: "405 for any other method" },
  { family: "public", method: "ALL", path: "/_os/m/*", handler: "public", serves: "the public router: a file an approved page or email uses" },
  { family: "public", method: "ALL", path: "/_os/f/*", handler: "public", serves: "the public router: a form post" },
  { family: "public", method: "ALL", path: "/_os/u/*", handler: "public", serves: "the public router: the unsubscribe link and the one-click unsubscribe" },
  { family: "public", method: "ALL", path: "/_os/c/*", handler: "public", serves: "the public router: a tracked link in an email" },
  { family: "public", method: "ALL", path: "/_os/o/*", handler: "public", serves: "the public router: the open image in an HTML email" },
  { family: "public", method: "ALL", path: "/_os/p/*", handler: "public", serves: "the public router: signed provider events" },
  { family: "public", method: "ALL", path: "/_os/h/*", handler: "public", serves: "the public router: a call from outside to a plugin, and its bot-check token (Authorization kept for the key check)" },
  { family: "public", method: "ALL", path: "/_os/s/*", handler: "public", serves: "the public router: a signed link to a file of an approved share item (issue #350)" },
];

// Per host, what Hono registered must be exactly this (a test compares).
export const ADMIN_HOST_ROUTES = HOST_MAP.filter((r): r is AppRoute => r.family === "app");
export const PUBLIC_HOST_ROUTES = HOST_MAP.filter((r): r is PublicRoute => r.family === "public");

// The kernel's public paths on the public host (the route table above).
// scripts/host-dispatch.unit.test.ts checks them against the public router's own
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

export type Hosts = { app: string | null; public: string | null };

// The one reader of the two hosts (issue #374): the app host (a bare host
// name) and the public host (the host of the public origin). Bad or missing
// values fail closed (null), and the app host is never the public host.
export function hostsOf(v: { appHost?: string; publicOrigin?: string }): Hosts {
  const pub = originHost(v.publicOrigin);
  const app = bareHost(v.appHost);
  return { app: app && app !== pub ? app : null, public: pub };
}

// "app-dot" is the app host written with a trailing dot (app.example.com.):
// the same name in DNS, but not the admin app's origin, so it serves nothing
// at all (issue #139).
export type HostKind = "app" | "app-dot" | "public" | "other";

export function hostKind(url: URL, hosts: Hosts): HostKind {
  const h = url.hostname.toLowerCase();
  if (hosts.app !== null && h === hosts.app) return "app";
  if (hosts.app !== null && h === `${hosts.app}.`) return "app-dot";
  if (hosts.public !== null && h === hosts.public) return "public";
  return "other";
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

// Under the kernel's reserved prefix, in any spelling the assets layer or
// a browser might decode or fold (case, %-escapes, repeated slashes): only
// the host map's routes answer there.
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
// closed: 404).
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

export function createDispatcher<E extends DispatchEnv>(options: DispatcherOptions<E>): {
  fetch(request: Request, env: E, ctx: ExecutionContext): Promise<Response>;
  admin: Hono<{ Bindings: E }>;
  public: Hono<{ Bindings: E }>;
} {
  const { kernel, hosts: hostsFor } = options;

  // The public router, its cookies and credentials removed and any
  // Set-Cookie dropped from the answer (docs/public.md section 3).
  const askPublic = async (request: Request, env: E, ctx: ExecutionContext) => {
    const res = await kernel.public(stripCredentials(request), env, ctx);
    const out = new Response(res.body, res);
    out.headers.delete("set-cookie");
    return out;
  };

  // The admin app: the app host only.
  const admin = new Hono<{ Bindings: E }>();
  type C = Context<{ Bindings: E }>;
  // Hono's own ExecutionContext type lags the Workers one; it is the same object.
  const ctxOf = (c: C) => c.executionCtx as unknown as ExecutionContext;
  const toApi = (c: C) => kernel.api(c.req.raw, c.env, ctxOf(c));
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
  // One function per handler key; the host map names which one answers each
  // app route (issue #381). "public" rows are served by the public app below.
  const appHandlers: Record<AppRoute["handler"], (c: C, r: AppRoute) => Response | Promise<Response>> = {
    api: toApi,
    mcp: (c) => kernel.mcp(c.req.raw, c.env, ctxOf(c)),
    oauth: (c) => kernel.oauth(c.req.raw, c.env, ctxOf(c)),
    notAllowed,
    shell: (c, r) => shell(c.req.raw, c.env, r.path === "/" ? SHELL_BASE : new URL(c.req.url).pathname),
  };
  for (const r of ADMIN_HOST_ROUTES) {
    const run = (c: C) => appHandlers[r.handler](c, r);
    if (r.method === "GET") admin.get(r.path, run);
    else admin.all(r.path, run);
  }
  admin.notFound(() => notFound());
  admin.onError((err) => {
    console.error(`opensignoff admin: ${errorText(err)}`);
    return failed();
  });

  // The public app: the kernel's /_os/ paths on the public host.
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

  // GET or HEAD of a valid page path asks the public router for a published
  // page. Its 404, a failure or a throw is the plain 404: a kernel error
  // never shows on a page address.
  const pages = async (request: Request, env: E, ctx: ExecutionContext, pathname: string) => {
    if ((request.method !== "GET" && request.method !== "HEAD") || pagePathProblem(pathname) !== null) return notFound();
    let res: Response;
    try {
      res = await askPublic(request, env, ctx);
    } catch (err) {
      console.error(`opensignoff public: ${errorText(err)}`);
      return notFound();
    }
    if (res.status === 404 || res.status >= 500) {
      await res.body?.cancel();
      return notFound();
    }
    return res;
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
        console.error(`opensignoff: host check failed: ${errorText(err)}`);
      }
      if (kind === "app") return admin.fetch(request, env, ctx);
      if (kind !== "public") return notFound();
      if (isReserved(url.pathname)) return pub.fetch(request, env, ctx);
      return pages(request, env, ctx, url.pathname);
    },
  };
}
