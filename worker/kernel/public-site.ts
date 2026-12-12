// The public router (issue #77, docs/public.md sections 2, 3, 5 and 8). It is
// mounted only in the `PublicSite` named entrypoint (worker/index.ts), which
// the business site's Worker reaches through a service binding. The default
// entrypoint (the admin shell, /api, /mcp) never serves these routes, and
// this app has no /api, no /mcp, no shell files and no test routes, whatever
// path the site forwards.
//
// - GET/HEAD <page path>   the live page at exactly that path, or 404
// - GET/HEAD /_os/a/<id>    an image a live page uses, or 404
// - POST /_os/f/<plugin>/<formId>   a form submission (forms.ts, issue #78)
// - GET/POST /_os/c/<token>  the double opt-in confirmation (forms.ts, issue #157)
// - GET/POST /_os/u/<token>  the unsubscribe link (unsubscribe.ts, issue #162)
// - POST /_os/p/<provider>   signed provider events (suppression.ts, issue #162)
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
import { handleConfirm, handleFormPost, serveForms, type FormEnv } from "./forms.ts";
import { livePage, PUBLIC_IMAGE_TYPES } from "./pages.ts";
import { acceptedOrigin, ASSET_PATH } from "./page-sanitizer.ts";
import { database, schemaRefusal } from "./schema.ts";
import { handlePluginProviderEvents } from "./provider-events.ts";
import { handleProviderEvents, isProvider } from "./suppression.ts";
import { handleUnsubscribe } from "./unsubscribe.ts";

export type PublicRoute = { method: "GET" | "POST"; path: string; serves: string };

// The route table. HEAD is answered by Hono from the GET handler (same
// status and headers, no body). A test compares this with what Hono
// registered (scripts/public-site.test.ts).
export const PUBLIC_ROUTES: PublicRoute[] = [
  { method: "GET", path: "/_os/a/:assetId", serves: "an image used by a live page" },
  { method: "POST", path: "/_os/f/:plugin/:formId", serves: "a submission of a form placed on a live page" },
  { method: "GET", path: "/_os/c/:token", serves: "the double opt-in confirmation page (changes nothing)" },
  { method: "POST", path: "/_os/c/:token", serves: "a double opt-in confirmation" },
  { method: "GET", path: "/_os/u/:token", serves: "the unsubscribe page (changes nothing)" },
  { method: "POST", path: "/_os/u/:token", serves: "an unsubscribe, also the one-click List-Unsubscribe-Post target" },
  { method: "POST", path: "/_os/p/:provider", serves: "signed events from an email or SMS provider (bounces, complaints, STOP replies)" },
  { method: "GET", path: "/*", serves: "the live page at exactly this path" },
];

const ASSET_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// The manifest's patterns for a plugin name and a form id.
const FORM_TARGET = /^\/_os\/f\/([a-z][a-z0-9-]{0,38}[a-z0-9])\/([a-z][a-z0-9-]{0,39})$/;

export type PublicTarget = { kind: "page"; path: string } | { kind: "asset"; assetId: string } | null;

// What a raw URL path (URL.pathname, never decoded) may serve. Exported for
// a unit test with raw strings: by the time a request reaches the Worker the
// URL parser has already resolved "." and ".." segments, as a browser does.
export function publicTarget(pathname: string): PublicTarget {
  if (pathname.startsWith(ASSET_PATH)) {
    const id = pathname.slice(ASSET_PATH.length);
    return ASSET_ID.test(id) ? { kind: "asset", assetId: id } : null;
  }
  // The kernel's reserved prefix. A page path cannot hold "_" anyway.
  if (pathname.startsWith("/_os/") || pathname === "/_os") return null;
  return pagePathProblem(pathname) === null ? { kind: "page", path: pathname } : null;
}

// The public origin for the page CSP, from the deploy's PUBLIC_ORIGIN, never
// from the request's Host. Null when it is unset or not https: (fail closed);
// http: only on localhost (page-sanitizer.ts acceptedOrigin).
export function publicOrigin(env: Pick<KernelEnv, "PUBLIC_ORIGIN">): string | null {
  const raw = env.PUBLIC_ORIGIN?.trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return acceptedOrigin(u) ? u.origin : null;
  } catch {
    return null;
  }
}

// docs/public.md section 8, exactly: no Cross-Origin-Opener-Policy (with the
// CSP sandbox it would make every page fail to load at top level), nothing
// added, nothing missing. scripts/public-site.test.ts pins this set.
export function pageHeaders(origin: string, styleHash: string): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": `default-src 'none'; img-src ${origin}${ASSET_PATH}; style-src ${styleHash}; form-action ${origin}/_os/f/; base-uri 'none'; frame-ancestors 'none'; sandbox allow-forms`,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
    "cache-control": "no-store",
  };
}

// docs/public.md section 5: an image on a public page.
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

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

// One query, searched by key (issue #97): live_page_assets by its primary
// key, the page still live at that path by its primary key (so a row left
// behind, for instance by an isolate still on older code during a deploy,
// never serves an image of a page taken down), and the asset by its primary
// key. A test pins the query plan (no SCAN).
export const LIVE_IMAGE_SQL =
  "SELECT a.content_type AS content_type, a.bytes AS bytes, l.sha256 AS sha256 FROM live_page_assets l JOIN pages p ON p.path = l.path JOIN assets a ON a.id = l.asset_id WHERE l.asset_id = ? LIMIT 1";

// Issue #234: an image of an approved email campaign (email_assets, by its
// primary key). Searched only when no live page uses the image.
export const EMAIL_IMAGE_SQL = "SELECT a.content_type AS content_type, a.bytes AS bytes, e.sha256 AS sha256 FROM email_assets e JOIN assets a ON a.id = e.asset_id WHERE e.asset_id = ? LIMIT 1";

// The image, if a live page uses it (in its HTML or its CSS: both are in the
// version's assets list, so in live_page_assets) or an approved email
// campaign does (email_assets), it is still a public raster
// type, and its bytes are the ones the approver saw (the SHA-256 recorded at
// publish or at the email's ask). One query, or two for an email image.
async function liveImage(env: KernelEnv, assetId: string): Promise<{ contentType: string; bytes: ArrayBuffer } | null> {
  const db = await database(env);
  type Row = { content_type: string; bytes: ArrayBuffer | number[]; sha256: string };
  const r = (await db.prepare(LIVE_IMAGE_SQL).bind(assetId).first<Row>()) ?? (await db.prepare(EMAIL_IMAGE_SQL).bind(assetId).first<Row>());
  if (!r || !PUBLIC_IMAGE_TYPES.includes(r.content_type)) return null;
  const bytes = r.bytes instanceof ArrayBuffer ? r.bytes : new Uint8Array(r.bytes).buffer;
  if (hex(await crypto.subtle.digest("SHA-256", bytes)) !== r.sha256) {
    console.error(`public router: the bytes of asset ${assetId} differ from the SHA-256 recorded when its page was published or its email asked for; not served`);
    return null;
  }
  return { contentType: r.content_type, bytes };
}

export const publicApp = new Hono<{ Bindings: KernelEnv }>();

publicApp.get("/_os/a/:assetId", async (c) => {
  const t = publicTarget(new URL(c.req.url).pathname);
  if (t?.kind !== "asset") return notFound();
  const img = await liveImage(c.env, t.assetId);
  return img ? new Response(img.bytes, { headers: imageHeaders(img.contentType) }) : notFound();
});

publicApp.post("/_os/f/:plugin/:formId", async (c) => {
  // On the raw path, like every public route: exactly a plugin name and a
  // form id, no other spelling.
  const m = FORM_TARGET.exec(new URL(c.req.url).pathname);
  if (!m) return notFound();
  const origin = publicOrigin(c.env);
  if (!origin) {
    console.error("public router: PUBLIC_ORIGIN is not set to an https: origin, so no form is accepted");
    return notFound();
  }
  return handleFormPost(c.req.raw, c.env as FormEnv, m[1], m[2], origin);
});

// Issue #157: double opt-in. GET shows a Confirm button and changes nothing
// (mail scanners open links); POST confirms.
const CONFIRM_TARGET = /^\/_os\/c\/([A-Za-z0-9._-]{1,200})$/;
const confirm = (c: { req: { url: string; raw: Request }; env: KernelEnv }) => {
  const m = CONFIRM_TARGET.exec(new URL(c.req.url).pathname);
  if (!m) return notFound();
  const origin = publicOrigin(c.env);
  if (!origin) return notFound();
  return handleConfirm(c.req.raw, c.env as FormEnv, m[1], origin);
};
publicApp.get("/_os/c/:token", (c) => confirm(c));
publicApp.post("/_os/c/:token", (c) => confirm(c));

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
  // `generic` is the kernel's own format (issue #162); any other name is a
  // provider plugin's described callbacks (issue #155).
  return isProvider(m[1]) ? handleProviderEvents(c.req.raw, c.env, m[1]) : handlePluginProviderEvents(c.req.raw, c.env, m[1]);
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
  // The stored bytes, exactly as approved (the sign-off digest covers them),
  // with only the per-request render token and UTM fields added inside the
  // kernel's own form markup (forms.ts serveForms).
  const url = new URL(c.req.url);
  const doc = await serveForms(c.env, { document: page.document, plugin: page.plugin, versionId: page.versionId, snapshots: page.formSnapshots, manifest: page.manifest, utm: url.searchParams });
  return new Response(doc, { headers: pageHeaders(origin, page.styleHash) });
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
