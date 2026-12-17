// The opensignoff CLI: add, sync and check (docs/embed.md sections 4, 7, 8
// and 9). Plain JavaScript with no dependencies. Every outside effect goes
// through `io`, so tests run it with stand-ins for the terminal, git and
// Wrangler:
//   io = { cwd, env, isTTY, out(text), ask(question) -> Promise<string>,
//          run(cmd, args, { input, capture }) -> { status, stdout, stderr },
//          random(bytes) -> Buffer, fetch(url, init) -> Promise<Response> }
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { checkOutput, readOutputConfig, recordedNameWarning, routeCovers, siteInstance } from "./checks.js";
import { appendEntries, applyInsertions, lineEnding, parseJsonc, parseTree } from "./jsonc.js";
import { deleteCommands, existingNames, readAccount, readWorkerDomains } from "./account.js";
import { accountNames, adapterDefaultMain, ENTRY, INSTANCE_PATTERN, instanceFromHost, mergeConfig } from "./merge.js";

export const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
export const ADAPTER_MAJOR = 14;
export const FOLDER = "opensignoff";

export const WORKER_ENTRY = `import { cf, finalize } from "@astrojs/cloudflare/fetch";
import { FetchState, astro } from "astro/fetch";
import { opensignoff } from "opensignoff/worker";
// The local hosts under astro dev, null in every build (docs/embed.md section 4.5).
import local from "virtual:opensignoff/local";
export * from "opensignoff/worker/classes";

// The site. cf() rather than handle(): with run_worker_first, handle()
// serves no public/ files and no Vite client under astro dev.
async function site(request: Request, env: Env, ctx: ExecutionContext) {
  const state = new FetchState(request);
  return (await cf(state, env, ctx)) ?? finalize(state, await astro(state));
}

const os = opensignoff({ site, local });

export default {
  fetch: os.fetch,
  scheduled: os.scheduled,
} satisfies ExportedHandler<Env>;
`;

const GITIGNORE = ["opensignoff.local.json", ".dev.vars*", ".wrangler/"];
const LOCAL_CONFIG = { appHost: "app.localhost", publicOrigin: "http://localhost:4321" };
const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const isLocalHost = (h) => h === "localhost" || h.endsWith(".localhost") || h === "127.0.0.1";

export const HELP = (version) => `opensignoff ${version}: install opensignoff inside an Astro site on Cloudflare.

Usage: npx github:morshedgit/opensignoff#v${version} <command> [options]

Commands:
  add      set up opensignoff in this site's repo (run once)
  sync     replace the opensignoff/ folder with this version and add any new config
  check    run the build checks on the last build's output (after astro build)

Options for add:
  --subdomain <label>      the admin app's subdomain, such as app (required): the
                           admin address is <subdomain>.<domain>, and the names of
                           the database and Workflows come from it
  --domain <domain>        the site's domain, such as example.com, when its routes
                           and astro.config site name none or several
  --public-origin <url>    override the public origin (default https://<domain>)
  --yes                    accept every suggestion and apply without asking
  --no-create-db           do not run wrangler d1 create
  --no-secrets             do not set the two secrets; print the commands instead
  --declare-secrets        add secrets.required, with the site's own .dev.vars keys
  --email                  add the Cloudflare Email Service binding (OS_EMAIL), the
                           kernel's email channel. Needs Email Routing enabled and a
                           verified address on the account first; also for sync
  --backup-bucket          add the backup bucket (OS_BACKUP_BUCKET, <instance>-backups),
                           the built-in backup destination; also for sync

  --help, --version
`;

export function parseArgs(argv) {
  const o = { command: null, flags: {}, errors: [] };
  const valued = ["--subdomain", "--domain", "--public-origin", "--app-host", "--instance"];
  const bool = ["--yes", "--no-create-db", "--no-secrets", "--declare-secrets", "--email", "--backup-bucket", "--help", "-h", "--version", "-v"];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (valued.includes(a)) {
      if (argv[i + 1] === undefined) o.errors.push(`${a} needs a value.`);
      o.flags[a.slice(2)] = argv[++i];
    } else if (a.includes("=") && valued.includes(a.split("=")[0])) o.flags[a.split("=")[0].slice(2)] = a.slice(a.indexOf("=") + 1);
    else if (bool.includes(a)) o.flags[a.replace(/^-+/, "")] = true;
    else if (!a.startsWith("-") && o.command === null) o.command = a;
    else o.errors.push(`Unknown argument: ${a}.`);
  }
  return o;
}

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

// The site's Wrangler config file, or a refusal.
function findConfig(cwd) {
  if (existsSync(join(cwd, "cloudflare.config.ts"))) return { problem: "This site uses cloudflare.config.ts (Cloudflare Vite plugin v2, in beta). opensignoff supports Wrangler config files only for now (docs/embed.md, Q8)." };
  for (const name of ["wrangler.jsonc", "wrangler.json"]) if (existsSync(join(cwd, name))) return { name, path: join(cwd, name) };
  if (existsSync(join(cwd, "wrangler.toml"))) return { problem: "This site has wrangler.toml. add writes only wrangler.jsonc or wrangler.json for now: convert the file to wrangler.jsonc (same keys) and run add again." };
  return { problem: "No wrangler.jsonc or wrangler.json here. Run add in the site's folder, which needs a Wrangler config for the Cloudflare adapter." };
}

// The site's astro.config.* text and path.
function findAstroConfig(cwd) {
  for (const name of ["astro.config.mjs", "astro.config.js", "astro.config.ts", "astro.config.mts"]) if (existsSync(join(cwd, name))) return { name, path: join(cwd, name), text: readFileSync(join(cwd, name), "utf8") };
  return null;
}

// The lines add asks a person to add by hand when it cannot edit the file.
export const ASTRO_LINES = ['import opensignoff from "opensignoff/astro";', "integrations: [opensignoff()],"];

// The text with comments blanked out (strings kept), same length, so offsets
// found in it are offsets in the text.
export function codeOnly(text) {
  let out = "";
  for (let i = 0; i < text.length; ) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") {
      const e = text.indexOf("\n", i);
      const end = e < 0 ? text.length : e;
      out += " ".repeat(end - i);
      i = end;
    } else if (c === "/" && text[i + 1] === "*") {
      const e = text.indexOf("*/", i + 2);
      const end = e < 0 ? text.length : e + 2;
      out += text.slice(i, end).replace(/[^\n]/g, " ");
      i = end;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

// Section 4.2: one import and one integration, inserted. Only when the file
// is plain enough to edit safely: the last import must end on its own line,
// and there must be exactly one `integrations: [` outside comments and none
// inside them (or none at all and a `defineConfig({`). Otherwise
// { manual: true } and the file is not touched.
export function editAstroConfig(text) {
  if (text.includes("opensignoff/astro")) return { text, manual: false };
  const nl = lineEnding(text);
  const code = codeOnly(text);
  const manual = { text, manual: true };
  const starts = [...code.matchAll(/^import\b[^\n]*$/gm)];
  let importAt = 0;
  if (starts.length) {
    const last = starts[starts.length - 1];
    const line = last[0].replace(/\r$/, "");
    if (!/^import\s*(?:["'][^"']+["']|[^"'{}]*\bfrom\s*["'][^"']+["']|\{[^}]*\}\s*from\s*["'][^"']+["']|[\w$]+\s*,\s*\{[^}]*\}\s*from\s*["'][^"']+["'])\s*;?\s*$/.test(line)) return manual;
    importAt = last.index + line.length;
  }
  const importText = starts.length ? `${nl}${ASTRO_LINES[0]}` : `${ASTRO_LINES[0]}${nl}`;
  const inCode = [...code.matchAll(/\bintegrations\s*:/g)];
  const inText = [...text.matchAll(/\bintegrations\s*:/g)];
  if (inCode.length !== inText.length || inCode.length > 1) return manual;
  let ins;
  if (inCode.length === 1) {
    const list = /^integrations\s*:\s*\[/.exec(code.slice(inCode[0].index));
    if (!list) return manual;
    const at = inCode[0].index + list[0].length;
    ins = { at, text: /^\s*\]/.test(code.slice(at)) ? "opensignoff()" : "opensignoff(), " };
  } else {
    const defs = [...code.matchAll(/defineConfig\(\s*\{/g)];
    if (defs.length !== 1) return manual;
    ins = { at: defs[0].index + defs[0][0].length, text: `${nl}  integrations: [opensignoff()],` };
  }
  return { text: applyInsertions(text, [{ at: importAt, text: importText }, ins]), manual: false };
}

// package.json: "opensignoff": "file:./opensignoff" in dependencies.
function editPackageJson(text) {
  const root = parseTree(text);
  const deps = root.members.find((m) => m.key === "dependencies")?.value;
  const entry = `"opensignoff": "file:./${FOLDER}"`;
  const ins = deps ? appendEntries(text, deps, [entry], lineEnding(text)) : appendEntries(text, root, [`"dependencies": { ${entry} }`], lineEnding(text));
  return applyInsertions(text, ins);
}

function appendLines(path, lines) {
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  const nl = text ? lineEnding(text) : "\n";
  const have = new Set(text.split(/\r?\n/).map((l) => l.trim()));
  const add = lines.filter((l) => !have.has(l));
  if (!add.length) return [];
  writeFileSync(path, text + (text && !text.endsWith("\n") ? nl : "") + add.join(nl) + nl);
  return add;
}

const devVarsKeys = (cwd) => (existsSync(join(cwd, ".dev.vars")) ? readFileSync(join(cwd, ".dev.vars"), "utf8").split(/\r?\n/).map((l) => /^\s*([A-Za-z_][\w]*)\s*=/.exec(l)?.[1]).filter(Boolean) : []);

// The site's domains (issue #147), from its routes and custom domains, or,
// when they name none, from a single string `site:` in astro.config. Each is
// { domain, origin }: the domain without "www.", and the public origin, the
// bare domain when the site is routed there, else the routed www. host.
// workers.dev, pages.dev and local hosts are not domains.
export function siteDomains(cfg, astroText = "") {
  const usable = (h) => HOST.test(h) && !isLocalHost(h) && !/\.(workers|pages)\.dev$/.test(h);
  let hosts = [];
  for (const r of [...(Array.isArray(cfg.routes) ? cfg.routes : []), ...(cfg.route ? [cfg.route] : [])]) {
    const p = typeof r === "string" ? r : r?.pattern;
    if (typeof p !== "string") continue;
    const host = p.toLowerCase().replace(/^https?:\/\//, "").split("/")[0].split(":")[0].replace(/^\*\.?/, "").replace(/\.$/, "");
    if (usable(host)) hosts.push(host);
  }
  if (!hosts.length && astroText) {
    const code = codeOnly(astroText);
    const sites = [...code.matchAll(/\bsite\s*:\s*(["'`])(https?:\/\/[^"'`\s]+)\1/g)];
    if (sites.length === 1) {
      try {
        const host = new URL(sites[0][2]).hostname.toLowerCase();
        if (usable(host)) hosts.push(host);
      } catch {}
    }
  }
  const domains = [...new Set(hosts.map((h) => h.replace(/^www\./, "")))];
  return domains.map((d) => ({ domain: d, origin: `https://${hosts.includes(d) || !hosts.includes(`www.${d}`) ? d : `www.${d}`}` }));
}

// Node one-liners, so they work the same in bash, Git Bash, PowerShell and
// cmd: each value goes to wrangler's stdin with no trailing newline.
const secretCommands = (names) => [
  `node -e "require('child_process').execSync('npx wrangler secret put ${names[0]}', { input: require('crypto').randomBytes(32).toString('base64'), stdio: ['pipe', 'inherit', 'inherit'] })"`,
  `node -e "const t = require('crypto').randomBytes(24).toString('base64url'); console.log('${names[1]}: ' + t); require('child_process').execSync('npx wrangler secret put ${names[1]}', { input: t, stdio: ['pipe', 'inherit', 'inherit'] })"`,
];

async function confirm(io, flags, question) {
  if (flags.yes) return true;
  if (!io.isTTY) return false;
  return /^y(es)?$/i.test((await io.ask(`${question} (y/n) `)).trim());
}

// The installed adapter must be the major the spikes tested.
function adapterProblem(cwd) {
  const adapterPkg = join(cwd, "node_modules", "@astrojs", "cloudflare", "package.json");
  if (!existsSync(adapterPkg)) return "@astrojs/cloudflare is not installed here. Run npm install first.";
  const v = readJson(adapterPkg).version;
  if (Number(String(v).split(".")[0]) !== ADAPTER_MAJOR) return `@astrojs/cloudflare ${v} is installed; opensignoff supports ${ADAPTER_MAJOR}.x, whose custom Worker entry it was tested with (14.4.11). Install a ${ADAPTER_MAJOR}.x version, or wait for an opensignoff release that supports ${v}.`;
  return null;
}

// One clear diff to review: a git repository with nothing uncommitted.
function gitProblem(io) {
  const git = io.run("git", ["status", "--porcelain"], { capture: true });
  if (git.status !== 0) return "This folder is not a git repository (or git is not installed). opensignoff wants one clear diff to review: run git init and commit first.";
  if (git.stdout.trim()) return "git shows uncommitted changes. Commit or stash them first, so opensignoff's changes are one clear diff.";
  return null;
}

// Issue #150: what add prints when main is already the site's own entry: a
// complete entry, the one add would write (section 4.4), to merge by hand.
export function customMainProblem(main) {
  return `main is already a custom entry (${main}). add does not edit the site's own entry code. Make ${main} a complete opensignoff entry like the one below (docs/embed.md section 4.4): the site's own request handling goes in site(), and a scheduled handler of its own is passed as opensignoff({ site, local, scheduled }). Then run add again; it keeps main as it is.\n${WORKER_ENTRY.trimEnd().split("\n").map((l) => (l ? `  ${l}` : "")).join("\n")}`;
}

// A custom main that is already an opensignoff entry: it imports
// opensignoff/worker and re-exports opensignoff/worker/classes.
function hasOpensignoffEntry(cwd, main) {
  const p = typeof main === "string" ? join(cwd, main) : null;
  if (!p || !existsSync(p)) return false;
  const code = codeOnly(readFileSync(p, "utf8"));
  return /\bfrom\s*["']opensignoff\/worker["']/.test(code) && /\bexport\s*\*\s*from\s*["']opensignoff\/worker\/classes["']/.test(code);
}

// Section 4.1: the refusals before anything is asked or written.
export function preconditions(cwd, io) {
  const problems = [];
  const astro = findAstroConfig(cwd);
  if (!astro) problems.push("No astro.config.* here. add sets up opensignoff inside an Astro site; run it in the site's folder.");
  else if (!astro.text.includes("@astrojs/cloudflare")) problems.push(`${astro.name} does not use the @astrojs/cloudflare adapter. opensignoff runs inside the site's Cloudflare Worker, which the adapter builds.`);
  // Issue #150: with another adapter major, a custom main is most likely that
  // adapter's own build output, so only the adapter refusal is shown.
  const adapter = astro ? adapterProblem(cwd) : null;
  if (adapter) problems.push(adapter);
  const found = findConfig(cwd);
  if (found.problem) problems.push(found.problem);
  let cfg = null;
  let text = null;
  if (found.path) {
    text = readFileSync(found.path, "utf8");
    try {
      cfg = parseJsonc(text);
    } catch (err) {
      problems.push(`${found.name} could not be read: ${err.message}.`);
    }
  }
  if (cfg) {
    if (cfg.pages_build_output_dir !== undefined) problems.push(`${found.name} has pages_build_output_dir: this site deploys to Cloudflare Pages. opensignoff runs inside a Worker (Durable Objects, Workflows, a cron and run_worker_first), which Pages does not offer. Move the site to Workers first (Cloudflare's guide "Migrate from Pages to Workers"), or use opensignoff standalone and forward from the site.`);
    if (!adapterDefaultMain(cfg.main)) {
      if (!adapter && !hasOpensignoffEntry(cwd, cfg.main)) problems.push(customMainProblem(cfg.main));
    } else if (existsSync(join(cwd, ENTRY))) problems.push(`${ENTRY} already exists. add writes the Worker entry there; move the site's file first.`);
  }
  if (existsSync(join(cwd, FOLDER))) problems.push(`${FOLDER}/ already exists. To update opensignoff, run sync instead of add.`);
  const pkgPath = join(cwd, "package.json");
  if (!existsSync(pkgPath)) problems.push("No package.json here.");
  else if (/"opensignoff"\s*:/.test(readFileSync(pkgPath, "utf8"))) problems.push("package.json already names opensignoff. To update it, run sync.");
  const g = gitProblem(io);
  if (g) problems.push(g);
  return { problems, config: cfg, text, configFile: found, astro };
}

export async function runAdd(flags, io, pkgDir = PACKAGE_DIR) {
  const out = io.out;
  const required = readJson(join(pkgDir, "config", "required.json"));
  const version = readJson(join(pkgDir, "package.json")).version;
  // One name (issue #147): the admin address decides every account-wide name.
  const gone = [];
  if (flags.instance !== undefined) gone.push("--instance is not an option any more: the names of the database and Workflows come from the admin address (the subdomain on the site's domain), so the address and the names are one thing. Pass --subdomain, such as --subdomain app.");
  if (flags["app-host"] !== undefined) gone.push("--app-host is not an option any more: pass --subdomain, such as --subdomain app. The domain comes from the site's routes (or --domain).");
  if (gone.length) return fail(out, gone);
  const pre = preconditions(io.cwd, io);
  if (pre.problems.length) return fail(out, pre.problems);
  const cfg = pre.config;

  // Questions (section 4, step 2): only the subdomain, and the domain when
  // the site does not name exactly one (issue #147).
  const interactive = io.isTTY && !flags.yes;
  const found = siteDomains(cfg, pre.astro.text);
  let domain = flags.domain !== undefined ? String(flags.domain) : null;
  if (domain === null && found.length === 1) domain = found[0].domain;
  if (domain === null && interactive) domain = await io.ask(found.length ? `The site has several domains (${found.map((f) => f.domain).join(", ")}). Which one gets the admin app? ` : "The site's domain, such as example.com (its routes and astro.config name none): ");
  if (domain === null) {
    return fail(out, [found.length ? `The site has several domains (${found.map((f) => f.domain).join(", ")}). Pass --domain with the one that gets the admin app.` : "The site's routes and astro.config name no domain. Pass --domain, such as --domain example.com; add never guesses it."]);
  }
  domain = domain.trim().toLowerCase().replace(/\.$/, "");
  let subdomain = flags.subdomain !== undefined ? String(flags.subdomain) : interactive ? (await io.ask(`Admin subdomain (required; the admin address is <subdomain>.${domain}) [app]: `)).trim() || "app" : "";
  subdomain = subdomain.trim().toLowerCase();
  const appHost = `${subdomain}.${domain}`;
  const publicOrigin = flags["public-origin"] !== undefined ? String(flags["public-origin"]).trim() : found.find((f) => f.domain === domain)?.origin ?? `https://${domain}`;
  const problems = [];
  if (!subdomain) problems.push("The admin subdomain is required, such as app: pass --subdomain (there is no default, docs/embed.md Q11).");
  else if (!LABEL.test(subdomain)) problems.push(`The subdomain must be one DNS label, letters, digits and hyphens with no dots, such as app; got "${subdomain}".`);
  else if (isLocalHost(domain)) problems.push(`The domain ${domain} is a local host. The committed hosts are the production ones; local hosts for astro dev and preview go in opensignoff.local.json, which add writes.`);
  else if (!HOST.test(domain) || !HOST.test(appHost)) problems.push(`The domain must be a bare domain such as example.com; got "${domain}". Pass --domain.`);
  else if (/\.(workers|pages)\.dev$/.test(domain)) problems.push(`The domain ${domain} is a Cloudflare preview domain; the admin app needs a subdomain of the site's own domain (docs/embed.md Q11).`);
  let originHost = null;
  try {
    const u = new URL(publicOrigin);
    originHost = u.hostname;
    if (isLocalHost(u.hostname)) {
      problems.push(`The public origin ${publicOrigin} is a local host. The committed hosts are the production ones; local hosts for astro dev and preview go in opensignoff.local.json, which add writes.`);
      originHost = null;
    } else if (u.protocol !== "https:" || u.origin !== publicOrigin.replace(/\/$/, "")) throw new Error();
  } catch {
    problems.push(`The public origin must be https with no path, such as https://example.com; got "${publicOrigin}". Pass --public-origin.`);
  }
  if (originHost && originHost === appHost) problems.push("The admin hostname must differ from the public origin's host: the admin app needs its own origin.");
  const instance = instanceFromHost(appHost);
  if (!problems.length && !INSTANCE_PATTERN.test(instance ?? "")) problems.push(`The admin address ${appHost} gives no usable name for the database and Workflows.`);
  if (problems.length) return fail(out, problems);

  const mergeOptions = { mode: "add", instance, appHost, publicOrigin: publicOrigin.replace(/\/$/, ""), declareSecrets: flags["declare-secrets"] === true, devVarsKeys: devVarsKeys(io.cwd), email: flags.email === true, backupBucket: flags["backup-bucket"] === true };
  let merged = mergeConfig(pre.text, required, mergeOptions);
  if (merged.problems.length) return fail(out, merged.problems);
  const astroEdit = editAstroConfig(pre.astro.text);

  // The account check (section 4.6): before anything is written, whether the
  // derived names already exist on the account. Never a silent suffix.
  const agent = Boolean(io.env.CLAUDECODE);
  const cfNames = accountNames(required, instance);
  let reuseDatabase = false;
  let loggedIn = false;
  if (flags["no-create-db"] || agent) {
    out(`Note: the Cloudflare account was not checked for ${cfNames.database} and the Workflows (${agent ? "run by an agent" : "--no-create-db"}). If an earlier install for ${appHost} left them, the deploy connects to them.\n`);
  } else {
    const account = readAccount(io);
    if (account.problem) out(`Warning: add ${account.problem} on the Cloudflare account (is Wrangler logged in? npx wrangler login), so it could not check that ${cfNames.database} and the Workflows are new. If an earlier install for ${appHost} left them, the deploy connects to them.\n`);
    else {
      loggedIn = true;
      const f = existingNames(account, cfNames, cfg.name);
      const cmds = deleteCommands(f).map((c) => `  ${c}`).join("\n");
      if (f.others.length) {
        return fail(out, [`The Workflow${f.others.length > 1 ? "s" : ""} ${f.others.map((w) => `${w.name} (Worker ${w.worker ?? "unknown"})`).join(", ")} already exist${f.others.length > 1 ? "" : "s"} on this account under another Worker. Their names come from the admin address ${appHost}, so an earlier install for this address, possibly a leftover, still holds them. Nothing was changed. If nothing there is needed, remove the leftovers (deleting the database deletes its data) and run add again:\n${cmds}\nOr pick another subdomain.`]);
      }
      if (f.any) {
        out(`An earlier install for ${appHost} exists on this account (possibly a leftover): ${[f.database, ...f.ours.map((w) => w.name)].filter(Boolean).join(", ")}. The names come from the admin address, so this install would use them, data included.\n`);
        const yes = interactive && /^y(es)?$/i.test((await io.ask("Reuse them? (y/n) ")).trim());
        if (!yes) return fail(out, [`Stopped: ${appHost} already has a database or Workflows on this account. Nothing was changed. To reuse them, run add in a terminal and answer yes. To start fresh, remove the leftovers (deleting the database deletes its data) and run add again:\n${cmds}`]);
        reuseDatabase = Boolean(f.database);
      }
    }
  }

  // The site's own domains (section 4.6, issue #151). Once routes hold a
  // custom domain, a deploy removes every custom domain of the Worker that is
  // not in them, one set in the dashboard included. So when the site's routes
  // hold none yet, the admin host is not written alone: the public host goes
  // in beside it (unless a route of the site already serves it), and so does
  // every custom domain the Worker has now, read with the person's login.
  const siteRoutes = Array.isArray(cfg.routes) ? cfg.routes : [];
  const domainNotes = [];
  const domainWarnings = [];
  if (!siteRoutes.some((r) => r && typeof r === "object" && r.custom_domain === true)) {
    const keep = [];
    if (originHost && !siteRoutes.some((r) => routeCovers(r, originHost))) keep.push(originHost);
    let read = null;
    let why = agent ? "run by an agent" : flags["no-create-db"] ? "--no-create-db" : "no Wrangler login";
    if (loggedIn) {
      const d = await readWorkerDomains(io, cfg.name, cfg.account_id);
      if (d.problem) why = d.problem;
      else read = d.hosts;
    }
    // Without a terminal (CI), Wrangler's custom-domain publish overrides an
    // existing DNS record or another Worker's domain without asking. So a
    // public host written here that is not already this Worker's custom
    // domain (or could not be checked) gets a warning.
    if (keep.includes(originHost) && !read?.includes(originHost)) domainWarnings.push(`The deploy points ${originHost} at this Worker${read ? ` (it is not a custom domain of the Worker ${cfg.name} now)` : ""}. In CI, without a terminal, Wrangler replaces any DNS record or other Worker serving it without asking. If the public site is served from somewhere else, take it out of routes before deploying.`);
    if (read) keep.push(...read);
    else domainNotes.push(`add could not read the custom domains the site's Worker has now (${why}). If the site serves any domain not listed above (a www. host, a second domain), add it to routes before deploying: a deploy removes any custom domain not in this list.`);
    const keepDomains = [...new Set(keep)].filter((h) => h !== appHost);
    if (keepDomains.length) {
      merged = mergeConfig(pre.text, required, { ...mergeOptions, keepDomains });
      if (merged.problems.length) return fail(out, merged.problems);
    }
    if (!siteRoutes.length && cfg.workers_dev === undefined) domainNotes.push(`the site had no routes, so its workers.dev address was on by default. With routes, a deploy turns it off; add "workers_dev": true to ${pre.configFile.name} to keep it.`);
  }
  const routesAfter = (parseJsonc(merged.text).routes ?? []).map((r) => (typeof r === "string" ? `${r} (route)` : `${r.pattern} (${r.custom_domain === true ? "custom domain" : "route"})`));

  // The preview (step 3).
  out(`opensignoff ${version} will make these changes in ${io.cwd}:\n`);
  out(`  Admin address: ${appHost}; public origin: ${publicOrigin.replace(/\/$/, "")}\n  Cloudflare names (from ${appHost}): ${cfNames.database}, ${cfNames.workflows.join(", ")}; rate-limit ids ${cfNames.ratelimits.join(", ")}\n`);
  out(`  ${pre.configFile.name}:\n${merged.changes.map((c) => `    + ${c}`).join("\n")}\n`);
  for (const n of merged.notes ?? []) out(`    ${n}\n`);
  out(`  routes after add, so the domains the next deploy keeps: ${routesAfter.join(", ")}. A deploy removes any custom domain not in this list.\n`);
  for (const w of domainWarnings) out(`  Warning: ${w}\n`);
  for (const n of domainNotes) out(`  Note: ${n}\n`);
  if (adapterDefaultMain(cfg.main)) out(`  ${ENTRY}: new, the Worker entry (docs/embed.md section 4.4)\n`);
  else out(`  main: kept (${cfg.main}, already an opensignoff entry)\n`);
  out(astroEdit.manual ? `  ${pre.astro.name}: not edited (add could not do it safely); add these two lines by hand:\n    ${ASTRO_LINES.join("\n    ")}\n` : `  ${pre.astro.name}: import opensignoff from "opensignoff/astro" and opensignoff() in integrations\n`);
  out(`  ${FOLDER}/: this package, ${version}\n  package.json: "opensignoff": "file:./${FOLDER}"\n  .gitignore: ${GITIGNORE.join(", ")}\n  opensignoff.local.json: the local hosts for astro dev and preview\n`);
  for (const w of [...merged.warnings, "The site's server code (endpoints, middleware, their dependencies) shares opensignoff's env: it can read OS_VAULT_KEY and query OS_DB. Use embedded mode only for site code you trust as much as opensignoff (docs/embed.md R1)."]) out(`Warning: ${w}\n`);
  if (!Array.isArray(cfg.secrets?.required) && !flags["declare-secrets"]) out("Note: the site does not declare secrets.required, so add does not add it (declaring it would drop the site's other .dev.vars keys in development). Pass --declare-secrets to declare it with the site's own keys.\n");
  if (!(await confirm(io, flags, "Apply?"))) {
    out("Nothing was changed.\n");
    return 1;
  }

  // Writes, in order. A failure stops there and says what was written and
  // how to undo it with git.
  const changed = [];
  const created = [];
  const written = [];
  let current = null;
  const step = (rel, write) => {
    current = rel;
    (existsSync(join(io.cwd, rel)) ? changed : created).push(rel);
    write(join(io.cwd, rel));
    written.push(rel);
  };
  try {
    step(pre.configFile.name, (p) => writeFileSync(p, merged.text));
    if (adapterDefaultMain(cfg.main)) step("src/worker.ts", (p) => (mkdirSync(join(io.cwd, "src"), { recursive: true }), writeFileSync(p, WORKER_ENTRY)));
    if (!astroEdit.manual) step(pre.astro.name, (p) => writeFileSync(p, astroEdit.text));
    step(FOLDER, (p) => copyPackage(pkgDir, p));
    step("package.json", (p) => writeFileSync(p, editPackageJson(readFileSync(p, "utf8"))));
    step(".gitignore", (p) => appendLines(p, GITIGNORE));
    if (!existsSync(join(io.cwd, "opensignoff.local.json"))) step("opensignoff.local.json", (p) => writeFileSync(p, JSON.stringify(LOCAL_CONFIG, null, 2) + "\n"));
    if (!agent) {
      // Local secrets for astro dev only; neither is printed.
      const have = devVarsKeys(io.cwd);
      const lines = [];
      if (!have.includes("OS_VAULT_KEY")) lines.push(`OS_VAULT_KEY=${io.random(32).toString("base64")}`);
      if (!have.includes("OS_SETUP_TOKEN")) lines.push(`OS_SETUP_TOKEN=${io.random(24).toString("base64url")}`);
      if (lines.length) step(".dev.vars", (p) => appendLines(p, lines));
    }
  } catch (err) {
    const failed = current;
    const done = written;
    const undo = [changed.length ? `git checkout -- ${changed.join(" ")}` : null, created.length ? `git clean -fdx -- ${created.join(" ")}` : null].filter(Boolean).join(" && ");
    return fail(out, [`add stopped while writing ${failed}: ${err && err.message ? err.message : String(err)}. Written before it: ${done.join(", ") || "nothing"}. To undo everything add wrote: ${undo}`]);
  }
  out("Done: the files above are written.\n");

  // The database (step 4).
  const db = `${instance}-db`;
  if (reuseDatabase) out(`Kept: the existing database ${db}, reused.\n`);
  else if (flags["no-create-db"]) out(`Skipped: the database. Create it with: npx wrangler d1 create ${db}\n`);
  else if (await confirm(io, flags, `Create the D1 database ${db} with your Wrangler login?`)) {
    const r = io.run("npx", ["wrangler", "d1", "create", db], {});
    if (r.status !== 0) return fail(out, [`wrangler d1 create ${db} failed (see above). The files are written; create the database by hand, then continue.`]);
    out(`Created the database ${db}.\n`);
  } else out(`Skipped: the database. Create it with: npx wrangler d1 create ${db}\n`);

  // The secrets (step 5, section 7).
  const names = required.secrets.required;
  const secretsHere = io.isTTY && !agent && !flags["no-secrets"];
  if (!secretsHere) {
    out(`Skipped: the secrets${agent ? " (run by an agent: the setup token is never made in an agent session)" : !io.isTTY ? " (not an interactive terminal)" : ""}. Set them in your own terminal:\n${secretCommands(names).map((c) => `  ${c}`).join("\n")}\n`);
  } else {
    out(`Setting ${names.join(" and ")} with wrangler secret put. When the site's Worker does not exist yet, Wrangler first creates an empty Worker with its name, which the first deploy replaces.\n`);
    if (await confirm(io, flags, "Set the secrets now?")) {
      const vault = io.random(32).toString("base64");
      const token = io.random(24).toString("base64url");
      for (const [name, value] of [[names[0], vault], [names[1], token]]) {
        const r = io.run("npx", ["wrangler", "secret", "put", name], { input: value });
        if (r.status !== 0) return fail(out, [`wrangler secret put ${name} failed (see above). Set it by hand:\n  ${secretCommands(names)[name === names[0] ? 0 : 1]}`]);
      }
      out(`${names[1]} (shown once; you need it to create the first Owner): ${token}\n`);
    } else out(`Skipped: the secrets. Set them with:\n${secretCommands(names).map((c) => `  ${c}`).join("\n")}\n`);
  }

  out(`Next: npm install, commit, push. Then open https://${appHost}/ and create the first Owner with the setup token.\n`);
  return 0;
}

// Copies the package to `to` through a sibling folder, so a failed copy
// leaves the old folder in place; the old one is removed only after the new
// one is complete.
function copyPackage(from, to) {
  const fresh = `${to}.new-${process.pid}`;
  const old = `${to}.old-${process.pid}`;
  rmSync(fresh, { recursive: true, force: true });
  cpSync(from, fresh, { recursive: true, filter: (src) => !/[\\/]node_modules([\\/]|$)/.test(src.slice(from.length)) });
  if (existsSync(to)) renameSync(to, old);
  renameSync(fresh, to);
  rmSync(old, { recursive: true, force: true });
}

export async function runSync(flags, io, pkgDir = PACKAGE_DIR) {
  const out = io.out;
  const required = readJson(join(pkgDir, "config", "required.json"));
  const version = readJson(join(pkgDir, "package.json")).version;
  const folder = join(io.cwd, FOLDER);
  if (!existsSync(join(folder, "package.json"))) return fail(out, [`No ${FOLDER}/ here. Run add first.`]);
  // Run as `npx opensignoff sync` after npm install, this code is the site's
  // own opensignoff/ (through the file: link): it would replace itself.
  const real = (p) => realpathSync(p);
  if (real(pkgDir) === real(folder) || real(pkgDir).startsWith(real(folder) + sep)) {
    return fail(out, [`This is the opensignoff already installed in ${FOLDER}/, so it cannot replace that folder. Run the version you want from GitHub: npx github:morshedgit/opensignoff#v<version> sync`]);
  }
  const again = [adapterProblem(io.cwd), gitProblem(io)].filter(Boolean);
  if (again.length) return fail(out, again);
  const found = findConfig(io.cwd);
  if (found.problem) return fail(out, [found.problem]);
  const text = readFileSync(found.path, "utf8");
  let cfg;
  try {
    cfg = parseJsonc(text);
  } catch (err) {
    return fail(out, [`${found.name} could not be read: ${err.message}.`]);
  }
  const instance = siteInstance(cfg, required);
  if (!instance) return fail(out, [`${found.name} has no ${required.d1_databases[0].binding} database named "<instance>-db", so sync cannot tell the instance. Was add run here?`]);
  const merged = mergeConfig(text, required, { mode: "sync", instance, email: flags.email === true, backupBucket: flags["backup-bucket"] === true });
  if (merged.problems.length) return fail(out, merged.problems);
  const installed = readJson(join(folder, "package.json")).version;
  out(`opensignoff sync: ${FOLDER}/ ${installed} -> ${version}\n`);
  const renamed = recordedNameWarning(cfg, required);
  if (renamed) out(`Warning: ${renamed}
`);
  out(merged.changes.length ? `  ${found.name}:\n${merged.changes.map((c) => `    + ${c}`).join("\n")}\n` : `  ${found.name}: nothing to add\n`);
  for (const n of merged.notes ?? []) out(`    ${n}\n`);
  if (!(await confirm(io, flags, "Apply?"))) {
    out("Nothing was changed.\n");
    return 1;
  }
  copyPackage(pkgDir, folder);
  if (merged.text !== text) writeFileSync(found.path, merged.text);
  out("Done. Next: npm install, commit, push.\n");
  return 0;
}

// `check`: section 9 on the last build's output, by hand.
export function runCheck(flags, io) {
  const out = io.out;
  const pkgDir = [join(io.cwd, FOLDER), join(io.cwd, "node_modules", "opensignoff")].find((d) => existsSync(join(d, "config", "required.json")));
  if (!pkgDir) return fail(out, [`No installed opensignoff here (${FOLDER}/ or node_modules/opensignoff).`]);
  const required = readJson(join(pkgDir, "config", "required.json"));
  const built = readOutputConfig(io.cwd);
  if (!built) return fail(out, ["No build output here (.wrangler/deploy/config.json). Run astro build first."]);
  const found = findConfig(io.cwd);
  let entrySource;
  if (found.path) {
    const main = parseJsonc(readFileSync(found.path, "utf8")).main;
    if (typeof main === "string" && existsSync(join(io.cwd, main))) entrySource = readFileSync(join(io.cwd, main), "utf8");
  }
  const astroSite = findAstroConfig(io.cwd) ? [...codeOnly(findAstroConfig(io.cwd).text).matchAll(/\bsite\s*:\s*(["'`])(https?:\/\/[^"'`\s]+)\1/g)] : [];
  let siteHost;
  try {
    if (astroSite.length === 1) siteHost = new URL(astroSite[0][2]).hostname.toLowerCase();
  } catch {}
  const r = checkOutput({ config: built.config, required, clientDir: built.clientDir, entrySource, siteHost });
  for (const w of r.warnings) out(`Warning: ${w}\n`);
  if (r.problems.length) return fail(out, r.problems);
  out("opensignoff check: the build output passes.\n");
  return 0;
}

function fail(out, problems) {
  out(`${problems.map((p) => `Refused: ${p}`).join("\n")}\n`);
  return 1;
}

export async function main(argv, io) {
  const version = readJson(join(PACKAGE_DIR, "package.json")).version;
  const a = parseArgs(argv);
  if (a.errors.length) return fail(io.out, [...a.errors, "See --help."]);
  if (a.flags.version || a.flags.v) return io.out(`${version}\n`), 0;
  if (a.command === null || a.flags.help || a.flags.h) return io.out(HELP(version)), 0;
  if (a.command === "add") return runAdd(a.flags, io);
  if (a.command === "sync") return runSync(a.flags, io);
  if (a.command === "check") return runCheck(a.flags, io);
  return fail(io.out, [`Unknown command: ${a.command}. See --help.`]);
}

