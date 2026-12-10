// The opensignoff CLI: add, sync and check (docs/embed.md sections 4, 7, 8
// and 9). Plain JavaScript with no dependencies. Every outside effect goes
// through `io`, so tests run it with stand-ins for the terminal, git and
// Wrangler:
//   io = { cwd, env, isTTY, out(text), ask(question) -> Promise<string>,
//          run(cmd, args, { input, capture }) -> { status, stdout, stderr },
//          random(bytes) -> Buffer }
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkOutput, readOutputConfig, siteInstance } from "./checks.js";
import { appendEntries, applyInsertions, lineEnding, parseJsonc, parseTree } from "./jsonc.js";
import { adapterDefaultMain, ENTRY, INSTANCE_PATTERN, mergeConfig } from "./merge.js";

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

export const HELP = (version) => `opensignoff ${version}: install opensignoff inside an Astro site on Cloudflare.

Usage: npx github:morshedgit/opensignoff#v${version} <command> [options]

Commands:
  add      set up opensignoff in this site's repo (run once)
  sync     replace the opensignoff/ folder with this version and add any new config
  check    run the build checks on the last build's output (after astro build)

Options for add:
  --app-host <host>        the admin app's hostname, such as app.example.com (required)
  --public-origin <url>    the site's public origin, such as https://example.com
  --instance <name>        the name of the database and Workflows (#124)
  --yes                    accept every suggestion and apply without asking
  --no-create-db           do not run wrangler d1 create
  --no-secrets             do not set the two secrets; print the commands instead
  --declare-secrets        add secrets.required, with the site's own .dev.vars keys

  --help, --version
`;

export function parseArgs(argv) {
  const o = { command: null, flags: {}, errors: [] };
  const valued = ["--app-host", "--public-origin", "--instance"];
  const bool = ["--yes", "--no-create-db", "--no-secrets", "--declare-secrets", "--help", "-h", "--version", "-v"];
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

// Section 4.2: one import and one integration, inserted.
export function editAstroConfig(text) {
  if (text.includes("opensignoff/astro")) return { text, manual: false };
  const nl = lineEnding(text);
  const imports = [...text.matchAll(/^import[^\n]*$/gm)];
  const importAt = imports.length ? imports[imports.length - 1].index + imports[imports.length - 1][0].replace(/\r$/, "").length : 0;
  const importText = imports.length ? `${nl}import opensignoff from "opensignoff/astro";` : `import opensignoff from "opensignoff/astro";${nl}`;
  const list = /\bintegrations\s*:\s*\[/.exec(text);
  let ins;
  if (list) {
    const at = list.index + list[0].length;
    ins = { at, text: /^\s*\]/.test(text.slice(at)) ? "opensignoff()" : "opensignoff(), " };
  } else {
    const def = /defineConfig\(\s*\{/.exec(text);
    if (!def) return { text, manual: true };
    ins = { at: def.index + def[0].length, text: `${nl}  integrations: [opensignoff()],` };
  }
  const edits = [{ at: importAt, text: importText }, ins].sort((a, b) => b.at - a.at);
  let out = text;
  for (const e of edits) out = out.slice(0, e.at) + e.text + out.slice(e.at);
  return { text: out, manual: false };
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

// The domain in the site's routes, for the suggestions.
function siteDomain(cfg) {
  const routes = [...(cfg.routes ?? []), ...(cfg.route ? [cfg.route] : [])];
  for (const r of routes) {
    const p = typeof r === "string" ? r : r?.pattern;
    if (typeof p === "string") {
      const host = p.replace(/^https?:\/\//, "").split("/")[0].replace(/^\*\.?/, "");
      if (HOST.test(host)) return host.replace(/^www\./, "");
    }
  }
  return null;
}

const secretCommands = (names) => [
  `node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))" | npx wrangler secret put ${names[0]}`,
  `T=$(node -e "process.stdout.write(require('crypto').randomBytes(24).toString('base64url'))"); echo "${names[1]}: $T"; printf %s "$T" | npx wrangler secret put ${names[1]}; unset T`,
];

async function confirm(io, flags, question) {
  if (flags.yes) return true;
  if (!io.isTTY) return false;
  return /^y(es)?$/i.test((await io.ask(`${question} (y/n) `)).trim());
}

// Section 4.1: the refusals before anything is asked or written.
export function preconditions(cwd, io) {
  const problems = [];
  const astro = findAstroConfig(cwd);
  if (!astro) problems.push("No astro.config.* here. add sets up opensignoff inside an Astro site; run it in the site's folder.");
  else if (!astro.text.includes("@astrojs/cloudflare")) problems.push(`${astro.name} does not use the @astrojs/cloudflare adapter. opensignoff runs inside the site's Cloudflare Worker, which the adapter builds.`);
  const adapterPkg = join(cwd, "node_modules", "@astrojs", "cloudflare", "package.json");
  if (astro && !existsSync(adapterPkg)) problems.push("@astrojs/cloudflare is not installed here. Run npm install first, then add.");
  else if (astro) {
    const v = readJson(adapterPkg).version;
    if (Number(String(v).split(".")[0]) !== ADAPTER_MAJOR) problems.push(`@astrojs/cloudflare ${v} is installed; opensignoff supports ${ADAPTER_MAJOR}.x, whose custom Worker entry it was tested with (14.4.11). Install a ${ADAPTER_MAJOR}.x version, or wait for an opensignoff release that supports ${v}.`);
  }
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
    if (!adapterDefaultMain(cfg.main)) problems.push(`main is already a custom entry (${cfg.main}). add does not edit the site's own entry code. Add these lines to it, then run add again with main pointing at it:\n${WORKER_ENTRY.split("\n").filter((l) => /^(import|export \*|const os|  fetch|  scheduled)/.test(l)).map((l) => `  ${l}`).join("\n")}`);
    else if (existsSync(join(cwd, ENTRY))) problems.push(`${ENTRY} already exists. add writes the Worker entry there; move the site's file first.`);
  }
  if (existsSync(join(cwd, FOLDER))) problems.push(`${FOLDER}/ already exists. To update opensignoff, run sync instead of add.`);
  const pkgPath = join(cwd, "package.json");
  if (!existsSync(pkgPath)) problems.push("No package.json here.");
  else if (/"opensignoff"\s*:/.test(readFileSync(pkgPath, "utf8"))) problems.push("package.json already names opensignoff. To update it, run sync.");
  const git = io.run("git", ["status", "--porcelain"], { capture: true });
  if (git.status !== 0) problems.push("This folder is not a git repository (or git is not installed). add wants one clear diff to review: run git init and commit first.");
  else if (git.stdout.trim()) problems.push("git shows uncommitted changes. Commit or stash them first, so add's changes are one clear diff.");
  return { problems, config: cfg, text, configFile: found, astro };
}

async function ask(io, flags, key, question, suggestion) {
  if (flags[key] !== undefined) return String(flags[key]).trim();
  if (flags.yes || !io.isTTY) return suggestion ?? "";
  const a = (await io.ask(`${question}${suggestion ? ` [${suggestion}]` : ""}: `)).trim();
  return a || suggestion || "";
}

export async function runAdd(flags, io, pkgDir = PACKAGE_DIR) {
  const out = io.out;
  const required = readJson(join(pkgDir, "config", "required.json"));
  const version = readJson(join(pkgDir, "package.json")).version;
  const pre = preconditions(io.cwd, io);
  if (pre.problems.length) return fail(out, pre.problems);
  const cfg = pre.config;

  // Questions (section 4, step 2).
  const domain = siteDomain(cfg);
  // The admin hostname has no silent default (Q11): --yes does not pick it.
  const appHost = (flags["app-host"] !== undefined || flags.yes || !io.isTTY ? String(flags["app-host"] ?? "").trim() : await ask(io, flags, "app-host", "Admin hostname (required)", domain ? `app.${domain}` : undefined)).toLowerCase();
  const publicOrigin = await ask(io, flags, "public-origin", "Public origin", domain ? `https://${domain}` : undefined);
  const instance = await ask(io, flags, "instance", "Instance name for the database and Workflows", typeof cfg.name === "string" ? cfg.name.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 40) : undefined);
  const problems = [];
  if (!HOST.test(appHost)) problems.push(`The admin hostname must be a bare hostname such as app.example.com; got "${appHost}". Pass --app-host (there is no default, docs/embed.md Q11).`);
  let originHost = null;
  try {
    const u = new URL(publicOrigin);
    originHost = u.hostname;
    if (u.protocol !== "https:" || u.origin !== publicOrigin.replace(/\/$/, "")) throw new Error();
  } catch {
    problems.push(`The public origin must be https with no path, such as https://example.com; got "${publicOrigin}". Pass --public-origin.`);
  }
  if (originHost && originHost === appHost) problems.push("The admin hostname must differ from the public origin's host: the admin app needs its own origin.");
  if (!INSTANCE_PATTERN.test(instance)) problems.push(`The instance name must be 1 to 40 lower-case letters, digits and hyphens, starting with a letter; got "${instance}". Pass --instance.`);
  if (problems.length) return fail(out, problems);

  const merged = mergeConfig(pre.text, required, { mode: "add", instance, appHost, publicOrigin: publicOrigin.replace(/\/$/, ""), declareSecrets: flags["declare-secrets"] === true, devVarsKeys: devVarsKeys(io.cwd) });
  if (merged.problems.length) return fail(out, merged.problems);
  const astroEdit = editAstroConfig(pre.astro.text);

  // The preview (step 3).
  out(`opensignoff ${version} will make these changes in ${io.cwd}:\n`);
  out(`  ${pre.configFile.name}:\n${merged.changes.map((c) => `    + ${c}`).join("\n")}\n`);
  if (adapterDefaultMain(cfg.main)) out(`  ${ENTRY}: new, the Worker entry (docs/embed.md section 4.4)\n`);
  out(astroEdit.manual ? `  ${pre.astro.name}: could not be edited; add the import and integrations: [opensignoff()] by hand\n` : `  ${pre.astro.name}: import opensignoff from "opensignoff/astro" and opensignoff() in integrations\n`);
  out(`  ${FOLDER}/: this package, ${version}\n  package.json: "opensignoff": "file:./${FOLDER}"\n  .gitignore: ${GITIGNORE.join(", ")}\n  opensignoff.local.json: the local hosts for astro dev and preview\n`);
  for (const w of [...merged.warnings, "The site's server code (endpoints, middleware, their dependencies) shares opensignoff's env: it can read OS_VAULT_KEY and query OS_DB. Use embedded mode only for site code you trust as much as opensignoff (docs/embed.md R1)."]) out(`Warning: ${w}\n`);
  if (!Array.isArray(cfg.secrets?.required) && !flags["declare-secrets"]) out("Note: the site does not declare secrets.required, so add does not add it (declaring it would drop the site's other .dev.vars keys in development). Pass --declare-secrets to declare it with the site's own keys.\n");
  if (!(await confirm(io, flags, "Apply?"))) {
    out("Nothing was changed.\n");
    return 1;
  }

  // Writes, in order; a failure stops here.
  writeFileSync(pre.configFile.path, merged.text);
  if (adapterDefaultMain(cfg.main)) {
    mkdirSync(join(io.cwd, "src"), { recursive: true });
    writeFileSync(join(io.cwd, ENTRY), WORKER_ENTRY);
  }
  if (!astroEdit.manual) writeFileSync(pre.astro.path, astroEdit.text);
  copyPackage(pkgDir, join(io.cwd, FOLDER));
  writeFileSync(join(io.cwd, "package.json"), editPackageJson(readFileSync(join(io.cwd, "package.json"), "utf8")));
  appendLines(join(io.cwd, ".gitignore"), GITIGNORE);
  if (!existsSync(join(io.cwd, "opensignoff.local.json"))) writeFileSync(join(io.cwd, "opensignoff.local.json"), JSON.stringify(LOCAL_CONFIG, null, 2) + "\n");
  const agent = Boolean(io.env.CLAUDECODE);
  if (!agent) {
    // Local secrets for astro dev only; neither is printed.
    const have = devVarsKeys(io.cwd);
    const lines = [];
    if (!have.includes("OS_VAULT_KEY")) lines.push(`OS_VAULT_KEY=${io.random(32).toString("base64")}`);
    if (!have.includes("OS_SETUP_TOKEN")) lines.push(`OS_SETUP_TOKEN=${io.random(24).toString("base64url")}`);
    if (lines.length) appendLines(join(io.cwd, ".dev.vars"), lines);
  }
  out("Done: the files above are written.\n");

  // The database (step 4).
  const db = `${instance}-db`;
  if (flags["no-create-db"]) out(`Skipped: the database. Create it with: npx wrangler d1 create ${db}\n`);
  else if (await confirm(io, flags, `Create the D1 database ${db} with your Wrangler login?`)) {
    const r = io.run("npx", ["wrangler", "d1", "create", db], {});
    if (r.status !== 0) return fail(out, [`wrangler d1 create ${db} failed (see above). The files are written; create the database by hand, then continue.`]);
    out(`Created the database ${db}.\n`);
  } else out(`Skipped: the database. Create it with: npx wrangler d1 create ${db}\n`);

  // The secrets (step 5, section 7).
  const names = required.secrets.required;
  const interactive = io.isTTY && !agent && !flags["no-secrets"];
  if (!interactive) {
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

function copyPackage(from, to) {
  rmSync(to, { recursive: true, force: true });
  cpSync(from, to, { recursive: true, filter: (src) => !/[\\/]node_modules([\\/]|$)/.test(src.slice(from.length)) });
}

export async function runSync(flags, io, pkgDir = PACKAGE_DIR) {
  const out = io.out;
  const required = readJson(join(pkgDir, "config", "required.json"));
  const version = readJson(join(pkgDir, "package.json")).version;
  const folder = join(io.cwd, FOLDER);
  if (!existsSync(join(folder, "package.json"))) return fail(out, [`No ${FOLDER}/ here. Run add first.`]);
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
  const merged = mergeConfig(text, required, { mode: "sync", instance });
  if (merged.problems.length) return fail(out, merged.problems);
  const installed = readJson(join(folder, "package.json")).version;
  out(`opensignoff sync: ${FOLDER}/ ${installed} -> ${version}\n`);
  out(merged.changes.length ? `  ${found.name}:\n${merged.changes.map((c) => `    + ${c}`).join("\n")}\n` : `  ${found.name}: nothing to add\n`);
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
  const r = checkOutput({ config: built.config, required, clientDir: built.clientDir, entrySource });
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

