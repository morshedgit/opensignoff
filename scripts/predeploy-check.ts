// Pre-deploy checks (docs/deploy.md). `npm run predeploy:check` runs them on
// wrangler.jsonc and the built shell; `npm run deploy` (scripts/deploy.ts)
// runs them again on the exact config it hands to `wrangler deploy` and on
// the Worker's secrets. Any problem stops the deploy.
//
// What is refused:
//   - a test-only switch (TEST_ONLY below) anywhere in the config: vars,
//     define, an env section, anywhere. They turn on routes that run
//     caller-supplied code, a fake core, scaled time and redirected HTTP;
//   - workers_dev not false, unless the deploy was asked for it with
//     --workers-dev; preview_urls not false;
//   - keep_vars other than false (a var set in the dashboard, such as a
//     test switch, would survive the deploy, and `wrangler secret list`
//     does not show vars); any `env` section; CLOUDFLARE_ENV set in the
//     environment (Wrangler would deploy that env section instead);
//   - secrets.required without VAULT_KEY and SETUP_TOKEN;
//   - contract/digest.ts out of date, dist/ missing, or dist/ built from
//     another contract than the Worker (a stale shell);
//   - in the committed wrangler.jsonc: routes, route, PUBLIC_ORIGIN, or a name
//     other than opensignoff (the domain and a new Worker's name live in
//     deploy.local.json, gitignored; docs/public.md section 10);
//   - deploy.local.json tracked by git or not ignored, malformed, a publicOrigin
//     that is not https: with no path, an appDomain with --workers-dev, or a
//     workerName other than opensignoff without --new-worker;
//   - on the deployed Worker: a secret named like a test-only switch, or a
//     required secret that is not set.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { committedDigest, contractDigest } from "./gen-contract-digest.ts";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));

// Read only when SPIKE_ROUTES is "1", but none of them belongs in a deploy.
export const TEST_ONLY = ["SPIKE_ROUTES", "FAKE_CORE_ON", "TEST_TIME_SCALE", "TEST_HTTP_ORIGINS", "TEST_EMIT_LIMIT", "TEST_CALL_LIMIT_MS", "TEST_GATEWAY_TIMEOUT_MS", "TEST_FORM_LIMITS"] as const;
export const REQUIRED_SECRETS = ["VAULT_KEY", "SETUP_TOKEN"] as const;

export type CheckOptions = { workersDev?: boolean; newWorker?: boolean };

export const WORKER_NAME = "opensignoff";
export const LOCAL_CONFIG = "deploy.local.json";

// deploy.local.json: never committed (docs/public.md section 10).
export type LocalConfig = { appDomain: string; publicOrigin: string; workerName?: string };

// Extra refusals for the committed wrangler.jsonc only: the domain, the
// origin and a new Worker's name must live in deploy.local.json.
// The vars the committed wrangler.jsonc may carry. Today it carries none: a
// var is a place a domain or a switch can hide. A new var is added here on
// purpose, in a reviewed change.
export const COMMITTED_VARS: readonly string[] = [];

export function committedConfigProblems(config: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (config.routes !== undefined || config.route !== undefined) out.push("routes and route must not be committed. Put the app domain in deploy.local.json (docs/deploy.md section 4).");
  if ((config.vars as Record<string, unknown> | undefined)?.PUBLIC_ORIGIN !== undefined || JSON.stringify(config).includes("PUBLIC_ORIGIN")) out.push("PUBLIC_ORIGIN must not be committed. Put publicOrigin in deploy.local.json.");
  const vars = config.vars;
  if (vars !== undefined && (vars === null || typeof vars !== "object" || Array.isArray(vars))) out.push("vars must be an object with only allowlisted names.");
  else for (const k of Object.keys((vars as Record<string, unknown> | undefined) ?? {})) if (!COMMITTED_VARS.includes(k)) out.push(`var ${k} is not on the allowlist for the committed config (COMMITTED_VARS in scripts/predeploy-check.ts). Values such as domains do not belong in wrangler.jsonc.`);
  if (config.name !== WORKER_NAME) out.push(`name must be "${WORKER_NAME}" in the committed config. A new install's Worker name goes in deploy.local.json.`);
  return out;
}

// Reads deploy.local.json. Missing file: no config and no problems.
export function readLocalConfig(path: string = join(ROOT, LOCAL_CONFIG)): { config: LocalConfig | null; problems: string[] } {
  if (!existsSync(path)) return { config: null, problems: [] };
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { config: null, problems: [`${LOCAL_CONFIG} is not valid JSON.`] };
  }
  const problems: string[] = [];
  if (data === null || typeof data !== "object" || Array.isArray(data)) return { config: null, problems: [`${LOCAL_CONFIG} must be a JSON object.`] };
  const d = data as Record<string, unknown>;
  for (const k of Object.keys(d)) if (!["appDomain", "publicOrigin", "workerName"].includes(k)) problems.push(`${LOCAL_CONFIG}: unknown key ${k}.`);
  const host = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
  if (typeof d.appDomain !== "string" || !host.test(d.appDomain)) problems.push(`${LOCAL_CONFIG}: appDomain must be a bare lower-case host name such as app.example.com (no scheme, path or wildcard).`);
  const origin = typeof d.publicOrigin === "string" ? d.publicOrigin : "";
  let originOk = false;
  try {
    const u = new URL(origin);
    originOk = u.protocol === "https:" && u.origin === origin && !u.username && !u.password;
  } catch {}
  if (!originOk) problems.push(`${LOCAL_CONFIG}: publicOrigin must be https: with no path, such as https://example.com (no trailing slash).`);
  if (d.workerName !== undefined && (typeof d.workerName !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(d.workerName))) problems.push(`${LOCAL_CONFIG}: workerName must be lower-case letters, digits and hyphens.`);
  return { config: problems.length ? null : (d as unknown as LocalConfig), problems };
}

// Problems with deploy.local.json against the deploy's flags.
export function localConfigProblems(local: LocalConfig | null, opts: CheckOptions = {}): string[] {
  const out: string[] = [];
  if (local && opts.workersDev) out.push(`--workers-dev cannot be used with an appDomain in ${LOCAL_CONFIG}. The app is served on its own domain; remove the flag.`);
  const renamed = local?.workerName !== undefined && local.workerName !== WORKER_NAME;
  if (renamed && !opts.newWorker) out.push(`${LOCAL_CONFIG} names the Worker "${local!.workerName}", not "${WORKER_NAME}". Deploying under another name creates a new, empty Worker: no secrets, no approval queue, no plugin data. For a new install only, pass --new-worker.`);
  if (opts.newWorker && !renamed) out.push(`--new-worker needs a workerName other than "${WORKER_NAME}" in ${LOCAL_CONFIG}.`);
  return out;
}

// deploy.local.json must be ignored by git and not tracked. `root` is the repo.
export function localFileGitProblems(root: string = ROOT): string[] {
  if (!existsSync(join(root, LOCAL_CONFIG))) return [];
  const git = (...argv: string[]) => spawnSync("git", argv, { cwd: root, encoding: "utf8" });
  const tracked = git("ls-files", "--error-unmatch", LOCAL_CONFIG);
  if (tracked.error || tracked.status === null) return [`Could not run git to check that ${LOCAL_CONFIG} is not committed.`];
  const out: string[] = [];
  if (tracked.status === 0) out.push(`${LOCAL_CONFIG} is tracked by git. Run git rm --cached ${LOCAL_CONFIG}; it must never be committed.`);
  if (git("check-ignore", "-q", LOCAL_CONFIG).status !== 0) out.push(`${LOCAL_CONFIG} is not ignored by git. Add it to .gitignore.`);
  return out;
}

// Every place in `value` where a test-only name is a key or appears in a
// string, as a path like `vars.SPIKE_ROUTES` or `env.staging.define`.
function testOnlyMentions(value: unknown, path: string, out: string[]): void {
  if (typeof value === "string") {
    for (const name of TEST_ONLY) if (value.includes(name)) out.push(`${name} appears in ${path || "the config"}`);
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const p = path ? `${path}.${k}` : k;
    for (const name of TEST_ONLY) if (k.includes(name)) out.push(`${name} is set at ${p}`);
    testOnlyMentions(v, p, out);
  }
}

// Problems with a Wrangler config (as parsed, comments removed).
export function configProblems(config: Record<string, unknown>, opts: CheckOptions = {}): string[] {
  const out: string[] = [];
  const mentions: string[] = [];
  testOnlyMentions(config, "", mentions);
  for (const m of mentions) out.push(`${m}. Test-only switches must never reach a deploy.`);
  if (opts.workersDev) {
    if (config.workers_dev !== true) out.push("workers_dev must be true in a --workers-dev deploy.");
  } else if (config.workers_dev !== false) {
    out.push("workers_dev must be false. To publish on workers.dev, say so explicitly: npm run deploy -- --workers-dev.");
  }
  if (config.preview_urls !== false) out.push("preview_urls must be false.");
  if (config.keep_vars !== undefined && config.keep_vars !== false) out.push("keep_vars must be absent or false, so a deploy removes every var that is not in the config.");
  if (config.env !== undefined) out.push("The config has an env section. This deploy path deploys the top level only; remove the env section.");
  const required = (config.secrets as { required?: unknown } | undefined)?.required;
  for (const name of REQUIRED_SECRETS) {
    if (!Array.isArray(required) || !required.includes(name)) out.push(`secrets.required must list ${name}.`);
  }
  const assets = (config.assets as { directory?: unknown } | undefined)?.directory;
  if (assets !== "./dist" && assets !== "dist") out.push('assets.directory must be "./dist" (the built shell).');
  return out;
}

function jsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return jsFiles(p);
    return p.endsWith(".js") ? [p] : [];
  });
}

// Problems with the process environment of the deploy.
export function environmentProblems(env: Record<string, string | undefined> = process.env): string[] {
  return env.CLOUDFLARE_ENV ? [`CLOUDFLARE_ENV is set (${env.CLOUDFLARE_ENV}), which makes Wrangler deploy that env section. Unset it.`] : [];
}

// Problems with the contract digest and the built shell. `root` is the repo.
export function digestProblems(root: string = ROOT): string[] {
  const out: string[] = [];
  const current = contractDigest(join(root, "contract", "v0"));
  if (committedDigest(root) !== current) out.push("contract/digest.ts is out of date with contract/v0. Run npm run build and commit contract/digest.ts.");
  const dist = join(root, "dist");
  if (!existsSync(join(dist, "index.html"))) {
    out.push("dist/ has no built shell. Run npm run build.");
    return out;
  }
  const embedded = jsFiles(dist).some((p) => readFileSync(p, "utf8").includes(current));
  if (!embedded) out.push("dist/ was built from another version of contract/v0 than the Worker would be (a stale shell). Run npm run build.");
  return out;
}

// Problems with the secrets set on the deployed Worker (names only, from
// `wrangler secret list`).
export function secretProblems(names: readonly string[]): string[] {
  const out: string[] = [];
  for (const name of TEST_ONLY) if (names.includes(name)) out.push(`The Worker has a secret named ${name}. Remove it: npx wrangler secret delete ${name}`);
  for (const name of REQUIRED_SECRETS) if (!names.includes(name)) out.push(`The Worker has no ${name} secret. Set it first (docs/deploy.md step 3).`);
  return out;
}

// The config `npm run deploy` hands to Wrangler: wrangler.jsonc as parsed,
// with workers_dev turned on only when asked. With a deploy.local.json: the
// app Custom Domain route, the PUBLIC_ORIGIN var and, for a new install, the
// Worker name. With none, the result is exactly what it always was.
export function deployConfig(raw: Record<string, unknown>, opts: CheckOptions = {}, local: LocalConfig | null = null): Record<string, unknown> {
  const config = structuredClone(raw);
  config.workers_dev = opts.workersDev === true;
  config.preview_urls = false;
  if (local) {
    config.routes = [{ pattern: local.appDomain, custom_domain: true }];
    config.vars = { ...(config.vars as Record<string, unknown> | undefined), PUBLIC_ORIGIN: local.publicOrigin };
    if (local.workerName !== undefined && opts.newWorker) config.name = local.workerName;
  }
  return config;
}

export async function readWranglerConfig(path: string = join(ROOT, "wrangler.jsonc")): Promise<Record<string, unknown>> {
  const { experimental_readRawConfig } = await import("wrangler");
  return experimental_readRawConfig({ config: path }).rawConfig as Record<string, unknown>;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== "--workers-dev");
  if (unknown.length) {
    console.error(`Unknown argument: ${unknown.join(" ")}. Usage: npm run predeploy:check [-- --workers-dev]`);
    process.exit(2);
  }
  const workersDev = args.includes("--workers-dev");
  const raw = await readWranglerConfig();
  const { config: local, problems: localReadProblems } = readLocalConfig();
  const problems = [
    // The committed config itself must keep workers_dev off.
    ...configProblems(raw).map((p) => `wrangler.jsonc: ${p}`),
    ...committedConfigProblems(raw).map((p) => `wrangler.jsonc: ${p}`),
    ...configProblems(deployConfig(raw, { workersDev }, local), { workersDev }).map((p) => `deploy config: ${p}`),
    ...localReadProblems,
    ...localConfigProblems(local, { workersDev }).filter((p) => !p.includes("--new-worker")),
    ...localFileGitProblems(),
    ...digestProblems(),
    ...environmentProblems(),
  ];
  if (problems.length) {
    console.error("Pre-deploy check failed:");
    for (const p of [...new Set(problems)]) console.error(`  - ${p}`);
    process.exit(1);
  }
  console.log(`Pre-deploy check passed (contract digest ${contractDigest().slice(0, 12)}, workers_dev ${workersDev}).`);
}

if (process.argv[1]?.endsWith("predeploy-check.ts")) await main();
