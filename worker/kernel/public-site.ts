// The public router (issue #77, docs/public.md sections 2, 3, 5 and 8). It is
// mounted only in the `PublicSite` named entrypoint (worker/index.ts), which
// the business site's Worker reaches through a service binding. The default
// entrypoint (the admin shell, /api, /mcp) never serves these routes, and
// this app has no /api, no /mcp, no shell files and no test routes, whatever
// path the site forwards.
//
// - GET/HEAD <page path>   the published page at exactly that path, or 404
// - GET/HEAD /_os/a/<id>    an uploaded image an approved page or email links
// - POST /_os/f<page path>  a visitor's post on that page (forms.ts)
// - GET/POST /_os/u/<token>  the unsubscribe link (unsubscribe.ts)
// - POST /_os/p/<provider>   signed provider events (suppression.ts)
// - anything else           404, plain text
//
// Requests are classified on the raw URL path, before any database query: a
// page path must be exactly a valid page path (contract pagePathProblem), so
// a different spelling (case, a trailing slash, //, %-escapes, a dot) is never
// mapped onto a page. No cookie or Authorization header is read or logged,
// and no response sets a cookie.
import { Hono } from "hono";
import { pagePathProblem } from "../../contract/v0/validate.ts";
import { errorMessage, type KernelEnv } from "./env.ts";
import { publicAsset, PUBLIC_ASSET_PATH } from "./assets.ts";
import { FORM_PATH, handleFormPost, withTokens, type FormEnv } from "./forms.ts";
import { livePage } from "./pages.ts";
import { schemaRefusal } from "./schema.ts";
import { handleProviderEvents, isProvider } from "./suppression.ts";
import { handleUnsubscribe } from "./unsubscribe.ts";

export type PublicRoute = { method: "GET" | "POST"; path: string; serves: string };

// The route table. HEAD is answered by Hono from the GET handler (same
// status and headers, no body). A test compares this with what Hono
// registered (scripts/public-site.test.ts).
export const PUBLIC_ROUTES: PublicRoute[] = [
  { method: "GET", path: "/_os/a/:assetId", serves: "an uploaded image an approved page or email links" },
  { method: "POST", path: "/_os/f/*", serves: "a visitor's post on the published page at the rest of the path" },
  { method: "GET", path: "/_os/u/:token", serves: "the unsubscribe page (changes nothing)" },
  { method: "POST", path: "/_os/u/:token", serves: "an unsubscribe, also the one-click List-Unsubscribe-Post target" },
  { method: "POST", path: "/_os/p/:provider", serves: "signed events from an email or SMS provider (bounces, complaints, STOP replies)" },
  { method: "GET", path: "/*", serves: "the published page at exactly this path" },
];

const ASSET_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type PublicTarget = { kind: "page"; path: string } | { kind: "asset"; assetId: string } | null;

// What a raw URL path (URL.pathname, never decoded) may serve. Exported for
// a unit test with raw strings: by the time a request reaches the Worker the
// URL parser has already resolved "." and ".." segments, as a browser does.
export function publicTarget(pathname: string): PublicTarget {
  if (pathname.startsWith(PUBLIC_ASSET_PATH)) {
    const id = pathname.slice(PUBLIC_ASSET_PATH.length);
    return ASSET_ID.test(id) ? { kind: "asset", assetId: id } : null;
  }
  // The kernel's reserved prefix. A page path cannot hold "_" anyway.
  if (pathname.startsWith("/_os/") || pathname === "/_os") return null;
  return pagePathProblem(pathname) === null ? { kind: "page", path: pathname } : null;
}

// The public origin, from the deploy's PUBLIC_ORIGIN, never from the
// request's Host. Null when it is unset or not https: (fail closed); http:
// only on localhost.
export function publicOrigin(env: Pick<KernelEnv, "PUBLIC_ORIGIN">): string | null {
  const raw = env.PUBLIC_ORIGIN?.trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    return u.protocol === "https:" || (u.protocol === "http:" && local) ? u.origin : null;
  } catch {
    return null;
  }
}

// A published page is the plugin's own document, scripts included, served
// on the business site only. The headers keep it there: it cannot be framed
// by another site, sends no referrer, and asks for no camera, microphone,
// place or payment.
export function pageHeaders(): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": "base-uri 'self'; frame-ancestors 'self'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
    "cache-control": "no-store",
  };
}

// An uploaded image on the business site.
export function imageHeaders(contentType: string): Record<string, string> {
  return {
    "content-type": contentType,
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "cache-control": "public, max-age=300",
  };
}

const PLAIN = { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" };
export const NOT_FOUND_TEXT = "Not found.\n";
export const ERROR_TEXT = "Something went wrong on our side. Please try again later.\n";
export const notFound = () => new Response(NOT_FOUND_TEXT, { status: 404, headers: PLAIN });

export const publicApp = new Hono<{ Bindings: KernelEnv }>();

publicApp.get("/_os/a/:assetId", async (c) => {
  const t = publicTarget(new URL(c.req.url).pathname);
  if (t?.kind !== "asset") return notFound();
  const img = await publicAsset(c.env, t.assetId);
  return img ? new Response(img.bytes, { headers: imageHeaders(img.contentType) }) : notFound();
});

publicApp.post("/_os/f/*", async (c) => {
  // On the raw path, like every public route: exactly a page path after it.
  const path = new URL(c.req.url).pathname.slice(FORM_PATH.length);
  if (publicTarget(path)?.kind !== "page") return notFound();
  const origin = publicOrigin(c.env);
  if (!origin) {
    console.error("public router: PUBLIC_ORIGIN is not set to an https: origin, so no form is accepted");
    return notFound();
  }
  return handleFormPost(c.req.raw, c.env as FormEnv, path, origin);
});

// Issue #162: the unsubscribe link. GET shows an Unsubscribe button and
// changes nothing; POST withdraws. A forged token gets the same pages.
const UNSUBSCRIBE_TARGET = /^\/_os\/u\/([A-Za-z0-9._-]{1,200})$/;
const unsubscribe = (c: { req: { url: string; raw: Request }; env: KernelEnv }) => {
  const m = UNSUBSCRIBE_TARGET.exec(new URL(c.req.url).pathname);
  if (!m) return notFound();
  const origin = publicOrigin(c.env);
  if (!origin) return notFound();
  return handleUnsubscribe(c.req.raw, c.env, m[1], origin);
};
publicApp.get("/_os/u/:token", (c) => unsubscribe(c));
publicApp.post("/_os/u/:token", (c) => unsubscribe(c));

// Issue #162: provider events, signed with the Owner's per-install secret.
const PROVIDER_TARGET = /^\/_os\/p\/([a-z][a-z0-9-]{0,39})$/;
publicApp.post("/_os/p/:provider", async (c) => {
  const m = PROVIDER_TARGET.exec(new URL(c.req.url).pathname);
  if (!m) return notFound();
  return isProvider(m[1]) ? handleProviderEvents(c.req.raw, c.env, m[1]) : notFound();
});

publicApp.get("/*", async (c) => {
  const t = publicTarget(new URL(c.req.url).pathname);
  if (t?.kind !== "page") return notFound();
  const origin = publicOrigin(c.env);
  if (!origin) {
    console.error("public router: PUBLIC_ORIGIN is not set to an https: origin, so no page is served");
    return notFound();
  }
  const page = await livePage(c.env, t.path);
  if (!page) return notFound();
  // The stored document, exactly as approved, with only the render token
  // added to each form that posts to this page (forms.ts withTokens).
  const url = new URL(c.req.url);
  return new Response(await withTokens(c.env, page.path, page.document, { url: `${origin}${url.pathname}${url.search}`, referrer: c.req.header("referer") ?? null }), { headers: pageHeaders() });
});

publicApp.notFound(() => notFound());

// Not the default Worker's handler, which answers with the error's name and
// message: a fixed page, and the detail in the Worker's own log only.
publicApp.onError((err) => {
  console.error(`public router: ${errorMessage(err)}`);
  return new Response(ERROR_TEXT, { status: 500, headers: PLAIN });
});

// The entrypoint's whole fetch. The business site's cookies and credentials
// are for the business site: they are dropped before the router runs, so no
// handler can read them, and any Set-Cookie is removed from the answer.
export async function servePublic(request: Request, env: KernelEnv, ctx: ExecutionContext): Promise<Response> {
  // A database newer than this code: a plain 503, nothing written (issue #131).
  const ahead = await schemaRefusal(env);
  if (ahead) return ahead;
  const headers = new Headers(request.headers);
  headers.delete("cookie");
  headers.delete("authorization");
  const stripped = new Request(request, { headers });
  let res: Response;
  try {
    res = await publicApp.fetch(stripped, env, ctx);
  } catch (err) {
    console.error(`public router: ${errorMessage(err)}`);
    res = new Response(ERROR_TEXT, { status: 500, headers: PLAIN });
  }
  const out = new Response(res.body, res);
  out.headers.delete("set-cookie");
  return out;
}
