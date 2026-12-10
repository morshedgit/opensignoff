// The route opensignoff/astro injects at /_os/[...rest] (package/astro/index.js):
// a server route, so a static Astro site still gets a Worker from the
// Cloudflare adapter. The dispatcher answers /_os/* first; this is a 404 for
// anything that reaches the site's own handler there.
export const prerender = false;
export const ALL = () => new Response("Not found.", { status: 404 });
