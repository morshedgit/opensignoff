// opensignoff site forwarding snippet (docs/public.md section 3, docs/deploy.md
// section 8). One file, no imports, no npm packages: copy it into the repo of
// the business's own site Worker and wrap that Worker's handler.
//
//   import { withSignoff } from "./site-forward.ts";
//   export default withSignoff({ fetch: (request, env, ctx) => myOwnSite(request, env, ctx) });
//
// The site's wrangler config needs one service binding named SIGNOFF that
// points at the opensignoff Worker's PublicSite entrypoint (docs/deploy.md).
//
// Default (fallback) mode:
//   - /_os/* always goes to opensignoff (form posts and page images).
//   - Any other GET or HEAD runs the site first. Only when the site answers
//     404 does the request go to opensignoff; if opensignoff answers 404 too,
//     the visitor gets the site's own 404. The site's own pages always win.
// Prefix mode, for a site that never answers 404 (a single-page app):
//   withSignoff(site, { prefix: "/p/" })
//   forwards every path under the prefix before the site runs, with the path
//   unchanged (a page for /p/holidays is published at /p/holidays).
//
// Always:
//   - Cookie and Authorization are deleted before forwarding: the site's
//     cookies belong to the site. Only a call to a plugin under /_os/h/
//     keeps Authorization: it carries the key opensignoff checks.
//   - Set-Cookie is deleted from whatever comes back: opensignoff never sets a
//     cookie on the business's domain.
//   - A path containing "//" is never forwarded (the local service binding
//     collapses "//" to "/", which would serve a page at a second URL). Under
//     /_os/ or the prefix the snippet answers its own 404; elsewhere the
//     site's own answer stands.

export interface SignoffEnv {
  SIGNOFF: Fetcher;
}

export interface SiteHandler<E extends SignoffEnv> {
  fetch(request: Request, env: E, ctx: ExecutionContext): Response | Promise<Response>;
}

export interface SignoffOptions {
  // A fixed path prefix such as "/p/" (leading and trailing slash). Leave
  // unset for the default fallback mode.
  prefix?: string;
}

const NOT_FOUND = () => new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

async function forward(request: Request, env: SignoffEnv): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.delete("cookie");
  // A call to a plugin (/_os/h/) carries its key in Authorization; only
  // opensignoff's key check reads it.
  if (!new URL(request.url).pathname.startsWith("/_os/h/")) headers.delete("authorization");
  const res = await env.SIGNOFF.fetch(new Request(request, { headers, redirect: "manual" }));
  const out = new Response(res.body, res);
  out.headers.delete("set-cookie");
  return out;
}

export function withSignoff<E extends SignoffEnv>(site: SiteHandler<E>, options: SignoffOptions = {}): ExportedHandler<E> {
  const prefix = options.prefix;
  if (prefix !== undefined && !/^\/[^?#]*\/$/.test(prefix)) throw new Error('withSignoff: prefix must start and end with "/", for example "/p/"');
  return {
    async fetch(request, env, ctx) {
      const path = new URL(request.url).pathname;
      const reserved = path.startsWith("/_os/") || (prefix !== undefined && path.startsWith(prefix));
      if (reserved) return path.includes("//") ? NOT_FOUND() : forward(request, env);
      const mine = await site.fetch(request, env, ctx);
      if (mine.status !== 404 || prefix !== undefined) return mine;
      if ((request.method !== "GET" && request.method !== "HEAD") || path.includes("//")) return mine;
      try {
        const theirs = await forward(request, env);
        return theirs.status === 404 ? mine : theirs;
      } catch {
        return mine;
      }
    },
  };
}
