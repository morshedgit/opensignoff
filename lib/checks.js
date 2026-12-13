// The build checks of docs/embed.md section 9, run on the output wrangler.json
// at the end of `astro build` (opensignoff/astro) and by `npx opensignoff
// check`. A problem fails the build; a warning is printed.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fill, instanceFromHost, KERNEL_CRON } from "./merge.js";

const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const SYNC = "Run the sync command of the installed opensignoff version (npx github:morshedgit/opensignoff#v<version> sync).";
const isLocal = (host) => host === "localhost" || host.endsWith(".localhost");

// Every key and string value, with its path, for the test-only name scan.
function* entries(v, path = "") {
  if (typeof v === "string") yield [path, v];
  else if (Array.isArray(v)) for (const [i, x] of v.entries()) yield* entries(x, `${path}[${i}]`);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) yield [`${path}.${k}`, k], yield* entries(x, `${path}.${k}`);
}

// The instance a site installed with: its OS_DB database is "<instance>-db".
export function siteInstance(config, required) {
  const binding = required.d1_databases[0].binding;
  const name = (config.d1_databases ?? []).find((d) => d.binding === binding)?.database_name;
  return typeof name === "string" && name.endsWith("-db") ? name.slice(0, -3) : null;
}

// Issue #147: the account-wide names come from the admin address when add
// runs, and afterwards stay with the recorded instance (sync never derives
// them again, so a changed OS_APP_HOST cannot switch databases). A warning
// when OS_APP_HOST no longer gives the recorded name, else null.
export function recordedNameWarning(config, required) {
  const instance = siteInstance(config, required);
  const app = config.vars?.OS_APP_HOST;
  if (!instance || typeof app !== "string" || !HOST.test(app) || isLocal(app)) return null;
  const derived = instanceFromHost(app);
  if (derived === instance) return null;
  return `The admin address OS_APP_HOST ${app} would give the name ${derived}, but this site's data is recorded under ${instance} (database ${instance}-db). The admin address changed (or the site was set up before names came from it); the data stays with ${instance}, and opensignoff keeps using it.`;
}

// A _headers rule pattern (path only) that matches a shell path.
export function headersRulesForShell(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line || /^\s/.test(line) || line.startsWith("#")) continue;
    const pattern = line.trim();
    const path = pattern.startsWith("/") ? pattern : pattern.replace(/^https?:\/\/[^/]+/, "");
    const re = new RegExp(`^${path.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/:[A-Za-z]\w*/g, "[^/]+")).join(".*")}$`);
    if (["/_os/app/", "/_os/app/index.html", "/_os/app/_astro/x.js"].some((p) => re.test(p))) out.push(pattern);
  }
  return out;
}

// Exports of a kernel class name in the site's entry module other than
// `export * from "opensignoff/worker/classes"`: a local export with the same
// name silently wins over `export *` (docs/embed.md section 4.4).
export function shadowedClasses(entrySource, classes) {
  const src = entrySource.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
  const out = [];
  for (const c of classes) {
    const declared = new RegExp(`\\bexport\\s+(?:default\\s+)?(?:abstract\\s+)?(?:class|const|let|var|function)\\s+${c}\\b`).test(src);
    const listed = [...src.matchAll(/\bexport\s*\{([^}]*)\}/g)].some((m) => m[1].split(",").some((s) => s.trim().split(/\s+as\s+/).pop() === c));
    if (declared || listed) out.push(c);
  }
  return out;
}

// Whether a Wrangler route (a pattern string, or { pattern, custom_domain }
// or { pattern, zone_name }) serves `host`: a custom domain names it exactly;
// a route's host part matches it, with * as a wildcard. The path is not
// looked at.
export function routeCovers(route, host) {
  const p = typeof route === "string" ? route : route?.pattern;
  if (typeof p !== "string") return false;
  const h = p.toLowerCase().replace(/^https?:\/\//, "").split("/")[0].split(":")[0].replace(/\.$/, "");
  if (typeof route === "object" && route.custom_domain === true) return h === host;
  return new RegExp(`^${h.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(host);
}

// o: { config (output wrangler.json, parsed), required (the installed
// package's config/required.json), clientDir (the uploaded assets folder),
// entrySource (the site's Worker entry source, optional), siteHost (the host
// of Astro's `site`, optional), local (true only under astro dev and
// preview) }.
export function checkOutput(o) {
  const { config, required } = o;
  const problems = [];
  const warnings = [];
  const testOnly = required.test_only_names ?? [];
  if (!config.main) {
    problems.push("The build produced no Worker (the output config has no main): the adapter built an assets-only site, so opensignoff is not in it. Is opensignoff() in the Astro integrations, and is the Wrangler main the opensignoff entry (src/worker.ts)?");
    return { problems, warnings };
  }

  for (const [path, word] of entries(config)) {
    for (const t of testOnly) if (word === t || word === `OS_${t}`) problems.push(`The test-only name ${word} is in the config at ${path || "the top"}.`);
  }
  if (config.keep_vars === true) problems.push("keep_vars is true: a var set in the dashboard would survive every deploy. Remove it.");
  if (Array.isArray(config.secrets?.required)) {
    for (const s of required.secrets.required) if (!config.secrets.required.includes(s)) problems.push(`secrets.required lacks ${s}. ${SYNC}`);
  }

  // Everything config/required.json lists, with the right names.
  const instance = siteInstance(config, required);
  const sync = SYNC;
  if (!instance) problems.push(`No ${required.d1_databases[0].binding} database named "<instance>-db". ${sync}`);
  const has = (list, pred) => (list ?? []).some(pred);
  for (const l of required.worker_loaders) if (!has(config.worker_loaders, (x) => x.binding === l.binding)) problems.push(`worker_loaders lacks ${l.binding}. ${sync}`);
  for (const b of required.durable_objects.bindings) if (!has(config.durable_objects?.bindings, (x) => x.name === b.name && x.class_name === b.class_name)) problems.push(`durable_objects lacks ${b.name} (${b.class_name}). ${sync}`);
  const sqlite = new Set([...(config.migrations ?? []).flatMap((m) => m.new_sqlite_classes ?? []), ...Object.entries(config.exports ?? {}).filter(([, e]) => e?.type === "durable-object" && e.storage === "sqlite").map(([c]) => c)]);
  for (const c of Object.keys(required.exports)) if (!sqlite.has(c)) problems.push(`The Durable Object class ${c} is in neither exports nor migrations as SQLite. ${sync}`);
  for (const w of required.workflows) {
    const want = instance ? fill(w.name, instance) : null;
    if (!has(config.workflows, (x) => x.binding === w.binding && x.class_name === w.class_name && (!want || x.name === want))) problems.push(`workflows lacks ${w.binding} (${w.class_name}${want ? `, ${want}` : ""}). ${sync}`);
  }
  for (const l of required.ratelimits) if (!has(config.ratelimits, (x) => x.name === l.name)) problems.push(`ratelimits lacks ${l.name}. ${sync}`);
  // Issue #262: the file store.
  for (const b of required.r2_buckets ?? []) {
    const want = instance ? fill(b.bucket_name, instance) : null;
    if (!has(config.r2_buckets, (x) => x.binding === b.binding && (!want || x.bucket_name === want))) problems.push(`r2_buckets lacks ${b.binding}${want ? ` (${want})` : ""}. ${sync}`);
  }
  // Issue #156: without the email binding the kernel has no email channel
  // and refuses every approved email with a plain reason; a warning, not a
  // problem, so a site may leave email out.
  for (const b of required.send_email ?? []) if (!has(config.send_email, (x) => x.name === b.name)) warnings.push(`send_email lacks ${b.name}, so opensignoff has no email channel and approved emails are not sent. To turn email on, enable Email Routing and verify an address in the Cloudflare account, then run the sync command of the installed version with --email (npx github:morshedgit/opensignoff#v<version> sync --email).`);
  if (!(config.triggers?.crons ?? []).includes(KERNEL_CRON)) problems.push(`triggers.crons lacks "${KERNEL_CRON}", the kernel's cron.`);
  if ((config.compatibility_date ?? "") < required.compatibility_date) problems.push(`compatibility_date is ${config.compatibility_date ?? "not set"}; opensignoff needs ${required.compatibility_date} or later.`);
  if (config.assets?.run_worker_first !== true) problems.push("assets.run_worker_first must be exactly true, or the site's pages and scripts are served on the admin host (docs/embed.md section 6).");
  if (config.assets?.binding !== "ASSETS") problems.push("assets.binding must be ASSETS: the dispatcher serves the shell through it.");

  // The hosts.
  const vars = config.vars ?? {};
  const app = vars.OS_APP_HOST;
  let publicHost = null;
  if (typeof app !== "string" || !HOST.test(app)) problems.push(`OS_APP_HOST must be a bare hostname such as app.example.com (no scheme, port or path); it is ${JSON.stringify(app)}.`);
  else {
    const routes = [...(config.routes ?? []), ...(config.route ? [config.route] : [])];
    if (!routes.some((r) => r && typeof r === "object" && r.pattern === app && r.custom_domain === true)) problems.push(`No custom_domain route for OS_APP_HOST ${app}.`);
  }
  const origin = vars.OS_PUBLIC_ORIGIN;
  try {
    const u = new URL(origin);
    publicHost = u.hostname;
    const local = u.protocol === "http:" && isLocal(u.hostname);
    if ((u.protocol !== "https:" && !local) || u.origin !== origin.replace(/\/$/, "") || (u.pathname !== "/" && u.pathname !== "")) problems.push(`OS_PUBLIC_ORIGIN must be an https origin with no path, such as https://example.com; it is ${origin}.`);
  } catch {
    problems.push(`OS_PUBLIC_ORIGIN must be an https origin such as https://example.com; it is ${JSON.stringify(origin)}.`);
  }
  if (!o.local) {
    const w = recordedNameWarning(config, required);
    if (w) warnings.push(w);
  }
  // Issue #152: routes that leave out the public host. Once routes hold a
  // custom domain, a deploy removes every custom domain of the Worker that is
  // not in them, a dashboard-set one included, and the public site stops
  // resolving. Routes with no custom domain (none at all, or zone routes
  // only) leave the dashboard's custom domains alone, so they pass.
  if (!o.local) {
    const routes = [...(Array.isArray(config.routes) ? config.routes : []), ...(config.route ? [config.route] : [])];
    const usable = (h) => typeof h === "string" && HOST.test(h) && h.includes(".") && !isLocal(h) && h !== "127.0.0.1";
    const want = usable(publicHost) ? publicHost : usable(o.siteHost) ? o.siteHost : null;
    if (routes.some((r) => r && typeof r === "object" && r.custom_domain === true) && want &&!routes.some((r) => routeCovers(r, want))) {
      problems.push(`routes leave out the public host ${want} (${usable(publicHost) ? "OS_PUBLIC_ORIGIN" : "Astro site"}). Once routes hold a custom domain, a deploy removes every custom domain of the Worker that is not in them, so the public site would stop resolving. Add this entry to "routes" in the Wrangler config: { "pattern": "${want}", "custom_domain": true }`);
    }
  }
  if (typeof app === "string" && publicHost === app) problems.push("OS_APP_HOST and the host of OS_PUBLIC_ORIGIN must differ: the admin app needs its own origin (docs/embed.md section 5.3).");
  if (!o.local) {
    for (const [k, v] of Object.entries(vars)) {
      if (!k.startsWith("OS_") || typeof v !== "string") continue;
      const host = (() => {
        try {
          return new URL(v).hostname;
        } catch {
          return v;
        }
      })();
      if (isLocal(host) || host === "127.0.0.1") problems.push(`${k} is a local host (${v}) in a production build. Local hosts belong in opensignoff.local.json.`);
    }
  }

  // The uploaded assets: the shell, its digest, no .dev.vars, _headers rules.
  if (o.clientDir) {
    const shell = join(o.clientDir, "_os", "app");
    if (!existsSync(join(shell, "index.html"))) problems.push("The shell is not in the client output under _os/app/. Is opensignoff() in the Astro integrations?");
    else {
      const digest = existsSync(join(shell, "contract-digest.txt")) ? readFileSync(join(shell, "contract-digest.txt"), "utf8").trim() : null;
      if (digest !== required.contract_digest) problems.push(`The shell in the client output carries contract digest ${digest ?? "(none)"}, not the installed kernel's ${required.contract_digest}: a stale copy. Rebuild after npm install.`);
    }
    const walk = (d) => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
    for (const f of walk(o.clientDir)) if (/(^|[\\/])\.dev\.vars/.test(f.slice(o.clientDir.length))) problems.push(`${f.slice(o.clientDir.length + 1)} is in the uploaded assets: it holds local secrets.`);
    const headers = join(o.clientDir, "_headers");
    if (existsSync(headers)) for (const p of headersRulesForShell(readFileSync(headers, "utf8"))) warnings.push(`The _headers rule ${p} also adds its headers to the shell's answers under /_os/app/ (docs/embed.md section 5.3).`);
  }

  if (o.entrySource !== undefined) {
    for (const c of shadowedClasses(o.entrySource, required.classes)) problems.push(`The Worker entry exports its own ${c}, which silently replaces opensignoff's class of that name. Rename the site's class.`);
  }
  return { problems: [...new Set(problems)], warnings };
}

// The output config the build wrote, through Wrangler's redirect file.
export function readOutputConfig(siteRoot) {
  const redirect = join(siteRoot, ".wrangler", "deploy", "config.json");
  if (!existsSync(redirect)) return null;
  const r = JSON.parse(readFileSync(redirect, "utf8"));
  const path = join(siteRoot, ".wrangler", "deploy", r.configPath);
  const config = JSON.parse(readFileSync(path, "utf8"));
  const clientDir = config.assets?.directory ? join(path, "..", config.assets.directory) : null;
  return { path, config, clientDir };
}
