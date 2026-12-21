// The public router's route table (public-site.ts mounts exactly these;
// scripts/public-site.test.ts compares them with what Hono registered). It
// lives in its own module, with no imports, so engagement.ts reads the same
// table without importing the router.
//
// Each route is either:
// - "content": it serves something a reader opens (a published page, a
//   file). A link to it in an email is tracked like any other link.
// - "control": it acts (an unsubscribe, a click redirect, the open image, a form post,
//   provider events, a call to a plugin). A link to it is never tracked (issue #335): the
//   kernel's own control links go as written.

export type PublicRoute = { method: "GET" | "POST" | "OPTIONS"; path: string; serves: string; link: "content" | "control" };

// HEAD is answered by Hono from the GET handler (same status and headers,
// no body).
export const PUBLIC_ROUTES: PublicRoute[] = [
  { method: "GET", path: "/_os/m/:fileId/:version/:name", serves: "a file version an approved page or email uses", link: "content" },
  { method: "GET", path: "/_os/s/:token", serves: "a signed link to a file of an approved share item, for 15 minutes or its approved lifetime up to 30 days (issues #350, #461)", link: "control" },
  { method: "POST", path: "/_os/f/*", serves: "a visitor's post on the published page at the rest of the path", link: "control" },
  { method: "GET", path: "/_os/u/:token", serves: "the unsubscribe page (changes nothing)", link: "control" },
  { method: "POST", path: "/_os/u/:token", serves: "an unsubscribe, also the one-click List-Unsubscribe-Post target", link: "control" },
  { method: "GET", path: "/_os/c/:token", serves: "a tracked link in an email: records the click and redirects to the link that was sent", link: "control" },
  { method: "GET", path: "/_os/o/:token", serves: "the open image in an HTML email: records the open and answers a 1x1 transparent image", link: "control" },
  { method: "POST", path: "/_os/p/:provider", serves: "signed events from an email provider (bounces, complaints, deliveries and opens)", link: "control" },
  { method: "GET", path: "/_os/h/*", serves: "a call from outside to a plugin's inbound action (issue #341)", link: "control" },
  { method: "POST", path: "/_os/h/*", serves: "a call from outside to a plugin's inbound action (issue #341)", link: "control" },
  { method: "OPTIONS", path: "/_os/h/*", serves: "the CORS preflight of a call without a key to a plugin's inbound action", link: "control" },
  { method: "GET", path: "/*", serves: "the published page at exactly this path", link: "content" },
];

// The fixed part of each control route's path, up to its first parameter
// or wildcard ("/_os/u/", "/_os/c/", ...).
export const CONTROL_PREFIXES: readonly string[] = [...new Set(PUBLIC_ROUTES.filter((r) => r.link === "control").map((r) => r.path.replace(/[:*].*$/, "")))];

// Whether a URL path (as written, or percent-decoded, since the router may
// match the decoded one) falls under a control route.
export function isControlPath(pathname: string): boolean {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // Not percent-encoded text: the path as written.
  }
  return CONTROL_PREFIXES.some((p) => pathname.startsWith(p) || decoded.startsWith(p));
}
