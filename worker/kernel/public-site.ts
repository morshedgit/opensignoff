// The public router (issue #77, docs/public.md sections 2, 3, 5 and 8). It
// answers only on the public host: the host map (host-dispatch.ts, issue
// #374) hands it the public family's routes there, in both modes. The app
// host never reaches it, and this app has no /api, no /mcp, no shell files
// and no test routes, whatever path it is given.
//
// - GET/HEAD <page path>   the published page at exactly that path, or 404
// - GET/HEAD /_os/m/<id>/v<n>/<name>  a file version an approved page or email uses
// - GET/HEAD /_os/s/<token>  a signed link to a file of an approved share
//                           item (share.ts), for 15 minutes or its
//                           approved lifetime, up to 30 days
// - POST /_os/f<page path>  a visitor's post on that page (forms.ts)
// - GET/POST /_os/u/<token>  the unsubscribe link (unsubscribe.ts)
// - GET/HEAD /_os/c/<token>  a tracked link in an email (engagement.ts)
// - GET/HEAD /_os/o/<token>  the open image in an HTML email (engagement.ts)
// - POST /_os/p/<provider>   signed provider events (suppression.ts)
// - GET/POST/OPTIONS /_os/h/<plugin>/<rest>  a call from outside to a
//                           plugin's inbound action (inbound.ts)
// - anything else           404, plain text
//
// Requests are classified on the raw URL path, before any database query: a
// page path must be exactly a valid page path (contract pagePathProblem), so
// a different spelling (case, a trailing slash, //, %-escapes, a dot) is never
// mapped onto a page. No cookie is read or logged, and no response sets a
// cookie. Authorization is read only for /_os/h/, by the kernel's key check.
import { Hono } from "hono";
import { restoreMode } from "./restore-guard.ts";
import { pagePathProblem } from "../../contract/v0/validate.ts";
import { errorMessage, publicOrigin, publicUrl, siteOrigins, type KernelEnv } from "./env.ts";
import { FILE_ID, FILE_NAME, fileHeaders, openPublicFile, PUBLIC_FILE_PATH } from "./media.ts";
import { CLICK_TARGET, handleClick, handleOpen, OPEN_TARGET, openImageResponse } from "./engagement.ts";
import { FORM_PATH, handleFormPost, livePage, withTokens, type FormEnv } from "./forms.ts";
import { schemaRefusal } from "./schema.ts";
import { handleProviderEvents, isProvider } from "./suppression.ts";
import { handleUnsubscribe } from "./unsubscribe.ts";
import { handleInbound, INBOUND_PATH } from "./inbound.ts";
import { serveShare } from "./share.ts";

// Issue #341: the Authorization value of a call to /_os/h/, by the request
// the router gets (servePublic), so it travels beside the request.
const AUTHORIZATION = new WeakMap<Request, string>();

// The route table, each route marked content or control (public-routes.ts,
// issue #335). A test compares it with what Hono registered
// (scripts/public-site.test.ts).
export { PUBLIC_ROUTES, type PublicRoute } from "./public-routes.ts";

export type PublicTarget = { kind: "page"; path: string } | { kind: "file"; fileId: string; version: number; name: string } | null;

// What a raw URL path (URL.pathname, never decoded) may serve. Exported for
// a unit test with raw strings: by the time a request reaches the Worker the
// URL parser has already resolved "." and ".." segments, as a browser does.
export function publicTarget(pathname: string): PublicTarget {
  if (pathname.startsWith(PUBLIC_FILE_PATH)) {
    // Issue #297: /_os/m/<id>/v<version>/<name>, the version always named.
    const [id, v, name, ...rest] = pathname.slice(PUBLIC_FILE_PATH.length).split("/");
    const version = /^v[1-9]\d{0,8}$/.test(v ?? "") ? Number(v.slice(1)) : null;
    return rest.length === 0 && FILE_ID.test(id) && version !== null && name !== undefined && FILE_NAME.test(name) ? { kind: "file", fileId: id, version, name } : null;
  }
  // The kernel's reserved prefix. A page path cannot hold "_" anyway.
  if (pathname.startsWith("/_os/") || pathname === "/_os") return null;
  return pagePathProblem(pathname) === null ? { kind: "page", path: pathname } : null;
}

// The public origin, from the deploy's PUBLIC_ORIGIN, never from the
// request's Host. Null when it is unset or not https: (fail closed); http:
// only on localhost.
export { publicOrigin };

// A published page is the plugin's own document, scripts included, served
// on the business site only. The headers keep it there: it cannot be framed
// by another site, sends no referrer, and asks for no camera, microphone,
// place or payment.
// Issue #374: the main website (SITE_ORIGINS) may frame them too, so a form
// can be embedded there.
export function pageHeaders(env: Pick<KernelEnv, "SITE_ORIGINS"> = {}): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": `base-uri 'self'; frame-ancestors ${["'self'", ...siteOrigins(env)].join(" ")}`,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
    "cache-control": "no-store",
  };
}

// A public file on the business site (media.ts fileHeaders): a raster image
// in place, anything else (SVG and PDF included) as a download. A version
// never changes under its address (issue #297), so it may be kept a day.
export function publicFileHeaders(f: Parameters<typeof fileHeaders>[0]): Record<string, string> {
  return { ...fileHeaders(f), "cache-control": "public, max-age=86400" };
}

const PLAIN = { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" };
export const NOT_FOUND_TEXT = "Not found.\n";
export const ERROR_TEXT = "Something went wrong on our side. Please try again later.\n";
export const notFound = () => new Response(NOT_FOUND_TEXT, { status: 404, headers: PLAIN });

export const publicApp = new Hono<{ Bindings: KernelEnv }>();

publicApp.get("/_os/m/:fileId/:version/:name", async (c) => {
  const t = publicTarget(new URL(c.req.url).pathname);
  if (t?.kind !== "file") return notFound();
  const f = await openPublicFile(c.env, t.fileId, t.version, t.name);
  return f ? new Response(f.body, { headers: publicFileHeaders(f.file) }) : notFound();
});

// Issue #350: a share link the core signed (share.ts): exactly the approved
// version, only while the item's approval is active. Checked on the raw
// path; anything that is not one token is the plain 404.
const SHARE_TARGET = /^\/_os\/s\/([A-Za-z0-9._-]{1,300})$/;
publicApp.get("/_os/s/:token", async (c) => {
  const m = SHARE_TARGET.exec(new URL(c.req.url).pathname);
  return m ? serveShare(c.env, m[1]) : notFound();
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

// Issue #309: a tracked link. The token is checked before any database
// read; a forged, edited, expired or unknown one is the plain 404. HEAD
// redirects and records nothing.
publicApp.get("/_os/c/:token", async (c) => {
  const m = CLICK_TARGET.exec(new URL(c.req.url).pathname);
  if (!m || !publicOrigin(c.env)) return notFound();
  // Issue #427: while a restore runs, the link still works but records
  // nothing (restore-guard.ts).
  const record = c.req.raw.method === "GET" && !(await restoreMode(c.env).catch(() => false));
  return (await handleClick(c.env, m[1], { record })) ?? notFound();
});

// Issue #335: the open image. The same transparent image whatever the
// token, so a mail app never shows a broken one and a forged token learns
// nothing; only a valid GET records. HEAD records nothing.
publicApp.get("/_os/o/:token", async (c) => {
  const m = OPEN_TARGET.exec(new URL(c.req.url).pathname);
  if (m && c.req.raw.method === "GET" && publicOrigin(c.env) && !(await restoreMode(c.env).catch(() => false))) await handleOpen(c.env, m[1]);
  return openImageResponse();
});

// Issue #162: provider events, signed with the Owner's per-install secret.
const PROVIDER_TARGET = /^\/_os\/p\/([a-z][a-z0-9-]{0,39})$/;
publicApp.post("/_os/p/:provider", async (c) => {
  const m = PROVIDER_TARGET.exec(new URL(c.req.url).pathname);
  if (!m) return notFound();
  return isProvider(m[1]) ? handleProviderEvents(c.req.raw, c.env, m[1]) : notFound();
});

// Issue #341: a call from outside to a plugin's inbound action. The
// Authorization header was lifted out by servePublic before it was dropped,
// and comes in through AUTHORIZATION, never as a header. HEAD (answered from
// the GET handler) is 405 and runs nothing.
const inbound = (c: { req: { raw: Request }; env: KernelEnv }) => handleInbound(c.req.raw, c.env, AUTHORIZATION.get(c.req.raw) ?? null);
publicApp.get("/_os/h/*", (c) => inbound(c));
publicApp.post("/_os/h/*", (c) => inbound(c));
publicApp.options("/_os/h/*", (c) => inbound(c));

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
  return new Response(await withTokens(c.env, page.path, page.document, { url: publicUrl(c.env, `${url.pathname}${url.search}`) ?? "", referrer: c.req.header("referer") ?? null }), { headers: pageHeaders(c.env) });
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
  // Issue #341: only a call to a plugin's inbound endpoint keeps its
  // Authorization value, for the kernel's key check; no handler reads it
  // as a header, and the plugin never sees it.
  const authorization = request.headers.get("authorization");
  if (authorization !== null && new URL(request.url).pathname.startsWith(INBOUND_PATH)) AUTHORIZATION.set(stripped, authorization);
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
