// The business site behind scripts/site-snippet.test.ts: its own pages plus
// the real snippet. MODE=prefix switches the snippet to prefix mode, and
// MODE=spa makes the site answer 200 for every unknown path (unused by the tests).
import { withSignoff, type SignoffEnv } from "../../snippets/site-forward.ts";

interface Env extends SignoffEnv {
  MODE?: string;
}

const own = {
  fetch(request: Request, env: Env): Response {
    const url = new URL(request.url);
    if (url.pathname === "/") return new Response("home", { headers: { "set-cookie": "site=1; Path=/" } });
    if (url.pathname === "/about") return new Response("about");
    if (url.pathname === "/shadow") return new Response("the site's own page");
    if (url.pathname === "/teapot") return new Response("tea", { status: 418 });
    if (env.MODE === "spa") return new Response("spa shell");
    return new Response("site 404", { status: 404, headers: { "x-from": "site" } });
  },
};

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return withSignoff<Env>(own, env.MODE === "prefix" ? { prefix: "/p/" } : {}).fetch!(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
