// opensignoff/astro, the Astro integration (docs/embed.md sections 4.2, 4.5
// and 9). No options: hosts and names live in the site's wrangler.jsonc.
//   - astro build: copies the prebuilt shell into the client output under
//     /_os/app/, then runs the build checks on the output wrangler.json; a
//     problem fails the build.
//   - astro dev: resolves virtual:opensignoff/local to the hosts in
//     opensignoff.local.json, and serves the shell from this package at
//     /_os/app/ for the dispatcher's env.ASSETS.fetch.
//   - astro preview: merges the local hosts into dist/server/.dev.vars.
//   - every build: virtual:opensignoff/local is null.
// Plain JavaScript, no dependencies.
import { cpSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { checkOutput, readOutputConfig } from "../lib/checks.js";
import { parseJsonc } from "../lib/jsonc.js";

export const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
export const VIRTUAL_LOCAL = "virtual:opensignoff/local";
const RESOLVED = "\0" + VIRTUAL_LOCAL;
const LOCAL_CONFIG = "opensignoff.local.json";
export const RESERVED_ROUTE = { pattern: "/_os/[...rest]", entrypoint: new URL("./reserved.js", import.meta.url), prerender: false };
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".txt": "text/plain; charset=utf-8", ".svg": "image/svg+xml" };

export function readLocalHosts(root) {
  const p = join(root, LOCAL_CONFIG);
  if (!existsSync(p)) return null;
  const v = JSON.parse(readFileSync(p, "utf8"));
  return typeof v.appHost === "string" && typeof v.publicOrigin === "string" ? { appHost: v.appHost, publicOrigin: v.publicOrigin } : null;
}

// The Vite plugin for the virtual module (null unless `local` is given).
export function localModulePlugin(local) {
  return {
    name: "opensignoff:local",
    resolveId: (id) => (id === VIRTUAL_LOCAL ? RESOLVED : undefined),
    load: (id) => (id === RESOLVED ? `export default ${JSON.stringify(local ?? null)};` : undefined),
  };
}

// The host of Astro's `site` setting, or undefined.
export function siteHostOf(site) {
  try {
    return site ? new URL(String(site)).hostname.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

// Copies the shell into the client output and returns the problems and
// warnings of the build checks for the site at `root`. `siteHost` is the host
// of Astro's `site` setting, if any.
export function afterBuild(root, clientDir, pkgDir = PACKAGE_DIR, siteHost) {
  cpSync(join(pkgDir, "shell"), join(clientDir, "_os", "app"), { recursive: true });
  const required = JSON.parse(readFileSync(join(pkgDir, "config", "required.json"), "utf8"));
  const built = readOutputConfig(root);
  if (!built) return { problems: ["No output Wrangler config (.wrangler/deploy/config.json) after the build: is the @astrojs/cloudflare adapter set?"], warnings: [] };
  let entrySource;
  for (const name of ["wrangler.jsonc", "wrangler.json"]) {
    if (!existsSync(join(root, name))) continue;
    const main = parseJsonc(readFileSync(join(root, name), "utf8")).main;
    if (typeof main === "string" && existsSync(join(root, main))) entrySource = readFileSync(join(root, main), "utf8");
    break;
  }
  return checkOutput({ config: built.config, required, clientDir: built.clientDir ?? clientDir, entrySource, siteHost });
}

export default function opensignoff() {
  let root;
  let siteHost;
  return {
    name: "opensignoff",
    hooks: {
      "astro:config:setup": ({ command, config, updateConfig, injectRoute, logger }) => {
        root = fileURLToPath(config.root);
        siteHost = siteHostOf(config.site);
        // One server route, so a site with output "static" (Astro's default)
        // still gets a Worker from the adapter, with the site's pages kept
        // prerendered. The dispatcher answers /_os/* before the site is asked;
        // this route only makes sure the site's own handler never serves it.
        injectRoute(RESERVED_ROUTE);
        const local = command === "dev" ? readLocalHosts(root) : null;
        const plugins = [localModulePlugin(local)];
        if (command === "dev") {
          plugins.push({
            name: "opensignoff:shell",
            configureServer(server) {
              // After the Cloudflare plugin's pre-middleware: a browser request
              // reaches the Worker first; only env.ASSETS.fetch gets here.
              server.middlewares.use((req, res, next) => {
                let path;
                try {
                  path = decodeURIComponent((req.url ?? "").split("?")[0]);
                } catch {
                  return next();
                }
                if (!path.startsWith("/_os/app/")) return next();
                const rel = normalize(path.slice("/_os/app/".length) || "index.html");
                const file = join(PACKAGE_DIR, "shell", rel);
                if (rel.startsWith("..") || !existsSync(file) || !statSync(file).isFile()) return next();
                res.setHeader("content-type", TYPES[extname(file)] ?? "application/octet-stream");
                res.end(readFileSync(file));
              });
            },
          });
        }
        if (command === "preview") {
          const hosts = readLocalHosts(root);
          const devVars = join(root, "dist", "server", ".dev.vars");
          if (hosts) {
            const old = existsSync(devVars) ? readFileSync(devVars, "utf8").split(/\r?\n/).filter((l) => l && !/^(OS_APP_HOST|OS_PUBLIC_ORIGIN)\s*=/.test(l)) : [];
            writeFileSync(devVars, [...old, `OS_APP_HOST=${hosts.appHost}`, `OS_PUBLIC_ORIGIN=${hosts.publicOrigin}`].join("\n") + "\n");
            logger.info(`local hosts for preview: ${hosts.appHost}, ${hosts.publicOrigin}`);
          }
        }
        updateConfig({ vite: { plugins } });
      },
      "astro:build:done": ({ dir, logger }) => {
        const r = afterBuild(root, fileURLToPath(dir), PACKAGE_DIR, siteHost);
        for (const w of r.warnings) logger.warn(w);
        if (r.problems.length) throw new Error(`opensignoff build checks failed:\n${r.problems.map((p) => `  - ${p}`).join("\n")}`);
        logger.info("shell copied to /_os/app/; build checks passed");
      },
    },
  };
}
