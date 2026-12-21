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
//   - in the committed wrangler.jsonc: routes, route, PUBLIC_ORIGIN, a D1
//     database_id, or a name,
//     database name, Workflow names or rate-limit namespace ids other than the
//     default instance's (the domain and a new instance's name live in
//     deploy.local.json, gitignored; docs/public.md section 10);
//   - deploy.local.json tracked by git or not ignored, malformed, an appDomain
//     without a publicDomain or the reverse (issue #374: the app host and the
//     public host, two subdomains), the two the same, a domain that is not a
//     bare host name, the old publicOrigin key, a siteOrigins entry that is
//     not an https origin, a custom appDomain with --workers-dev or a
//     workers.dev one without it, --workers-dev with no appDomain, a
//     malformed instance, the old workerName key, or an instance other than
//     opensignoff without --new-worker (issue #124);
//   - with --account (and in every real deploy of an instance other than
//     opensignoff): a Workflow name of the instance that belongs to another
//     Worker, or a database of the instance's name that exists before the
//     instance was ever deployed. These need a Cloudflare login and read-only
//     `wrangler` calls, so tests never run them; the decision itself is
//     accountClashProblems below;
//   - on the deployed Worker: a secret named like a test-only switch, or a
//     required secret that is not set.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { committedDigest, contractDigest } from "./gen-contract-digest.ts";
import { siteOrigin } from "../worker/kernel/env.ts";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));

// Read only when SPIKE_ROUTES is "1", but none of them belongs in a deploy.
export const TEST_ONLY = ["SPIKE_ROUTES", "FAKE_CORE_ON", "TEST_TIME_SCALE", "TEST_HTTP_ORIGINS", "TEST_EMIT_LIMIT", "TEST_CALL_LIMIT_MS", "TEST_GATEWAY_TIMEOUT_MS", "TEST_FORM_LIMITS", "TEST_INBOUND_LIMITS", "TEST_BACKUP_PART_BYTES", "TEST_APPROVALS_LIST_LIMIT", "TEST_RESTORE_WAIT_MS"] as const;
export const REQUIRED_SECRETS = ["VAULT_KEY", "SETUP_TOKEN"] as const;

export type CheckOptions = { workersDev?: boolean; newWorker?: boolean };

export const WORKER_NAME = "opensignoff";
export const LOCAL_CONFIG = "deploy.local.json";

// Issue #124: the instance every account-wide name derives from. The default
// keeps today's names exactly (the live deploy keeps its data); any other
// instance gets its own Worker, database, Workflows and rate-limit ids.
export const DEFAULT_INSTANCE = WORKER_NAME;
// Lower-case letters, digits and hyphens, starting with a letter, not ending
// with a hyphen, at most 40 characters: the longest derived name,
// `<instance>-approval-workflow`, stays inside Cloudflare's 64-character
// Workflow name limit with room to spare.
export const INSTANCE_PATTERN = /^[a-z](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

// The default instance's account-wide names, pinned. committedConfigProblems
// refuses a wrangler.jsonc that changes them.
export const DEFAULT_NAMES = {
  worker: "opensignoff",
  database: "opensignoff",
  // Issue #262: the file store.
  bucket: "opensignoff-files",
  workflows: { APPROVAL: "approval-workflow", TICKETS: "approval-ticket", PLUGIN_WORKFLOWS: "plugin-workflow", EVENT_DELIVERY: "event-delivery" } as Record<string, string>,
  ratelimits: { FORM_CLIENT_GATE: "7801", FORM_GATE: "7802", INBOUND_GATE: "7803", OAUTH_GATE: "7804" } as Record<string, string>,
};

// deploy.local.json: never committed (docs/deploy.md section 4). Every key
// is optional. Issue #374: appDomain (the app host, such as crm.example.com)
// and publicDomain (the public host, such as go.example.com) come together,
// both custom domains of the Worker; the main site is never one of them.
// siteOrigins: the main website's origins, which may frame the public host's
// pages (detected from publicDomain when absent). On workers.dev, appDomain
// alone is the Worker's workers.dev host and there is no public host.
// email (issue #398): true adds the Cloudflare Email Service binding
// (EMAIL_BINDING) to the deploy; wrangler.jsonc is never edited for it.
// backupBucket (issue #428): true adds the built-in backup destination, an R2
// bucket bound as BACKUP_BUCKET (backupBucketName), the same way.
export type LocalConfig = { instance?: string; appDomain?: string; publicDomain?: string; siteOrigins?: string[]; email?: boolean; backupBucket?: boolean };

// The kernel's email channel binding (worker/kernel/email-channel.ts).
export const EMAIL_BINDING = { name: "EMAIL" };

// The built-in backup destination's bucket (worker/kernel/backups.ts):
// <instance>-backups (opensignoff-backups for the default instance), next to
// the files bucket. Wrangler creates it on the deploy when it is missing.
export const BACKUP_BINDING = "BACKUP_BUCKET";
export const backupBucketName = (instance: string = DEFAULT_INSTANCE): string => `${instance}-backups`;

export const WORKERS_DEV = /\.workers\.dev$/;

// Issue #374: the main website's origins detected from the public host: its
// parent domain and that domain's www, such as https://example.com and
// https://www.example.com for go.example.com. None when the parent would be
// a single label.
export function detectedSiteOrigins(publicDomain: string): string[] {
  const parent = publicDomain.split(".").slice(1);
  if (parent.length < 2) return [];
  const p = parent.join(".");
  return [`https://${p}`, `https://www.${p}`];
}

export type InstanceNames = { worker: string; database: string; bucket: string; workflows: Record<string, string>; ratelimits: Record<string, string> };

// FNV-1a, 32-bit: a stable hash with no dependency.
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (const c of new TextEncoder().encode(text)) h = Math.imul(h ^ c, 0x01000193) >>> 0;
  return h;
}

// Rate-limit namespace ids for an instance other than the default: a block
// of ten ids picked by a hash of the instance name, in 100000 to 999999, far
// from the default's 7801 and 7802. Two instances share counters only if
// their names hash to the same block (about 1 in 90,000 for a pair), and the
// account cannot be asked which ids are in use (docs/deploy.md section 4).
export function instanceRateLimitBase(instance: string): number {
  return 100000 + 10 * (fnv1a(instance) % 90000);
}

// Every account-wide name of an instance, from the committed config (parsed).
export function instanceNames(raw: Record<string, unknown>, instance: string = DEFAULT_INSTANCE): InstanceNames {
  const workflows = Object.fromEntries(((raw.workflows as { binding: string; name: string }[] | undefined) ?? []).map((w) => [w.binding, w.name]));
  const limits = (raw.ratelimits as { name: string; namespace_id: string }[] | undefined) ?? [];
  const database = (raw.d1_databases as { database_name: string }[] | undefined)?.[0]?.database_name ?? DEFAULT_NAMES.database;
  const bucket = (raw.r2_buckets as { bucket_name: string }[] | undefined)?.[0]?.bucket_name ?? DEFAULT_NAMES.bucket;
  if (instance === DEFAULT_INSTANCE) return { worker: String(raw.name), database, bucket, workflows, ratelimits: Object.fromEntries(limits.map((l) => [l.name, l.namespace_id])) };
  const base = instanceRateLimitBase(instance);
  return {
    worker: instance,
    database: `${instance}-db`,
    bucket: `${instance}-files`,
    workflows: Object.fromEntries(Object.entries(workflows).map(([b, n]) => [b, `${instance}-${n}`])),
    ratelimits: Object.fromEntries(limits.map((l, i) => [l.name, String(base + i)])),
  };
}

// Extra refusals for the committed wrangler.jsonc only: the domain, the
// origin and a new Worker's name must live in deploy.local.json.
// The vars the committed wrangler.jsonc may carry. Today it carries none: a
// var is a place a domain or a switch can hide. A new var is added here on
// purpose, in a reviewed change.
export const COMMITTED_VARS: readonly string[] = [];

export function committedConfigProblems(config: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (config.routes !== undefined || config.route !== undefined) out.push("routes and route must not be committed. Put the app domain in deploy.local.json (docs/deploy.md section 4).");
  for (const name of ["APP_HOST", "PUBLIC_ORIGIN", "SITE_ORIGINS"]) if (JSON.stringify(config).includes(name)) out.push(`${name} must not be committed. Put appDomain and publicDomain in deploy.local.json.`);
  const vars = config.vars;
  if (vars !== undefined && (vars === null || typeof vars !== "object" || Array.isArray(vars))) out.push("vars must be an object with only allowlisted names.");
  else for (const k of Object.keys((vars as Record<string, unknown> | undefined) ?? {})) if (!COMMITTED_VARS.includes(k)) out.push(`var ${k} is not on the allowlist for the committed config (COMMITTED_VARS in scripts/predeploy-check.ts). Values such as domains do not belong in wrangler.jsonc.`);
  if (config.name !== WORKER_NAME) out.push(`name must be "${WORKER_NAME}" in the committed config. A new install's name goes in deploy.local.json as "instance".`);
  // The default instance's names are fixed: the live deploy's database,
  // Workflows and form counters are found by them (issue #124).
  const names = instanceNames(config);
  const dbs = (config.d1_databases as unknown[] | undefined) ?? [];
  if (dbs.some((d) => d !== null && typeof d === "object" && "database_id" in d)) out.push("d1_databases must not carry a database_id in the committed config. An id would bind every instance to one database whatever its name; Wrangler finds the database by name (docs/deploy.md section 4).");
  if (dbs.length !== 1 || names.database !== DEFAULT_NAMES.database) out.push(`d1_databases must hold exactly one database named "${DEFAULT_NAMES.database}" in the committed config. Another instance's database name comes from deploy.local.json.`);
  // Issue #406: the OAuth state's namespace, found by the deployed Worker's
  // binding (each instance its own); an id would bind every instance to one.
  const kv = (config.kv_namespaces as unknown[] | undefined) ?? [];
  if (kv.length !== 1 || JSON.stringify(kv[0]) !== JSON.stringify({ binding: "OAUTH_KV" })) out.push('kv_namespaces must hold exactly { "binding": "OAUTH_KV" } in the committed config, with no id: Wrangler creates the namespace for each instance on its first deploy (docs/deploy.md section 5).');
  const buckets = (config.r2_buckets as unknown[] | undefined) ?? [];
  if (buckets.length !== 1 || names.bucket !== DEFAULT_NAMES.bucket) out.push(`r2_buckets must hold exactly one bucket named "${DEFAULT_NAMES.bucket}" in the committed config. Another instance's bucket name comes from deploy.local.json.`);
  if (!sameRecord(names.workflows, DEFAULT_NAMES.workflows)) out.push(`the Workflows in the committed config must keep their names (${Object.values(DEFAULT_NAMES.workflows).join(", ")}). A new Workflow is added to DEFAULT_NAMES in scripts/predeploy-check.ts in a reviewed change.`);
  if (!sameRecord(names.ratelimits, DEFAULT_NAMES.ratelimits)) out.push(`the rate limits in the committed config must keep their namespace ids (${Object.entries(DEFAULT_NAMES.ratelimits).map(([n, id]) => `${n} ${id}`).join(", ")}). A change goes to DEFAULT_NAMES in scripts/predeploy-check.ts in a reviewed change.`);
  return out;
}

function sameRecord(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a).sort();
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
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
  return checkLocalConfig(data);
}

// The rules for deploy.local.json's content, also used by npm run setup
// (scripts/setup.ts) on the hosts it suggests or is given.
export function checkLocalConfig(data: unknown): { config: LocalConfig | null; problems: string[] } {
  const problems: string[] = [];
  if (data === null || typeof data !== "object" || Array.isArray(data)) return { config: null, problems: [`${LOCAL_CONFIG} must be a JSON object.`] };
  const d = data as Record<string, unknown>;
  for (const k of Object.keys(d)) {
    if (k === "workerName") problems.push(`${LOCAL_CONFIG}: workerName was replaced by "instance" (issue #124), which names the Worker, the database, the Workflows and the rate limits together. Rename the key.`);
    else if (k === "publicOrigin") problems.push(`${LOCAL_CONFIG}: publicOrigin was replaced by "publicDomain" (issue #374): the public host is a subdomain of its own, such as go.example.com, added to this Worker as a custom domain. It is never the main site, which this deploy does not change.`);
    else if (!["instance", "appDomain", "publicDomain", "siteOrigins", "email", "backupBucket"].includes(k)) problems.push(`${LOCAL_CONFIG}: unknown key ${k}.`);
  }
  if (d.email !== undefined && typeof d.email !== "boolean") problems.push(`${LOCAL_CONFIG}: email must be true or false.`);
  if (d.backupBucket !== undefined && typeof d.backupBucket !== "boolean") problems.push(`${LOCAL_CONFIG}: backupBucket must be true or false.`);
  if (d.instance !== undefined && (typeof d.instance !== "string" || !INSTANCE_PATTERN.test(d.instance))) problems.push(`${LOCAL_CONFIG}: instance must be 1 to 40 lower-case letters, digits and hyphens, starting with a letter and not ending with a hyphen, such as "example-signoff".`);
  const host = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
  const onWorkersDev = typeof d.appDomain === "string" && WORKERS_DEV.test(d.appDomain);
  if (d.appDomain !== undefined && (typeof d.appDomain !== "string" || !host.test(d.appDomain))) problems.push(`${LOCAL_CONFIG}: appDomain must be a bare lower-case host name such as crm.example.com (no scheme, path or wildcard).`);
  if (d.publicDomain !== undefined && (typeof d.publicDomain !== "string" || !host.test(d.publicDomain) || WORKERS_DEV.test(d.publicDomain))) problems.push(`${LOCAL_CONFIG}: publicDomain must be a bare lower-case host name of your own domain such as go.example.com (no scheme, path or wildcard).`);
  if (!onWorkersDev && (d.appDomain === undefined) !== (d.publicDomain === undefined)) problems.push(`${LOCAL_CONFIG}: appDomain and publicDomain go together: the app host (such as crm.example.com) and the public host (such as go.example.com), two subdomains this Worker serves. Set both, or neither for a deploy with no domain.`);
  if (onWorkersDev && d.publicDomain !== undefined) problems.push(`${LOCAL_CONFIG}: a workers.dev appDomain has no publicDomain: public pages need your own domain.`);
  if (d.appDomain !== undefined && d.appDomain === d.publicDomain) problems.push(`${LOCAL_CONFIG}: appDomain and publicDomain must differ. The app host holds the sign-in cookie; the public host serves pages and forms, so they are kept apart.`);
  if (d.siteOrigins !== undefined) {
    const list = Array.isArray(d.siteOrigins) ? d.siteOrigins : [null];
    // The same parser the Worker reads SITE_ORIGINS with (env.ts siteOrigin).
    for (const o of list) if (typeof o !== "string" || siteOrigin(o) !== o) problems.push(`${LOCAL_CONFIG}: siteOrigins must be a list of https origins, each https:// and a bare host name with no port, path or wildcard, such as ["https://example.com", "https://www.example.com"].`);
    if (d.publicDomain === undefined) problems.push(`${LOCAL_CONFIG}: siteOrigins needs a publicDomain.`);
  }
  // Never the main site (issue #374): the two hosts are subdomains of their
  // own, never the bare domain, its www, or a host of the main site's origins.
  for (const key of ["appDomain", "publicDomain"] as const) {
    const h = d[key];
    if (typeof h !== "string" || !host.test(h) || WORKERS_DEV.test(h)) continue;
    if (h.split(".").length === 2) problems.push(`${LOCAL_CONFIG}: ${key} ${h} is a bare domain, usually the main website. Use a subdomain of its own, such as ${key === "appDomain" ? "crm" : "go"}.${h}; the deploy never changes the main site.`);
    else if (h.startsWith("www.")) problems.push(`${LOCAL_CONFIG}: ${key} ${h} is a www host, usually the main website. Use a subdomain of its own, such as ${key === "appDomain" ? "crm" : "go"}.${h.slice(4)}; the deploy never changes the main site.`);
  }
  if (typeof d.publicDomain === "string" && host.test(d.publicDomain) && (d.siteOrigins === undefined || Array.isArray(d.siteOrigins))) {
    const site = (Array.isArray(d.siteOrigins) ? d.siteOrigins : detectedSiteOrigins(d.publicDomain)).filter((o): o is string => typeof o === "string");
    for (const key of ["appDomain", "publicDomain"] as const) {
      const h = d[key];
      if (typeof h === "string" && site.includes(`https://${h}`)) problems.push(`${LOCAL_CONFIG}: ${key} ${h} is one of the main site's origins (siteOrigins${d.siteOrigins === undefined ? ", detected" : ""}: ${site.join(", ")}). The two hosts are never the main site.`);
    }
  }
  return { config: problems.length ? null : (d as unknown as LocalConfig), problems };
}

// Problems with deploy.local.json against the deploy's flags.
export function localConfigProblems(local: LocalConfig | null, opts: CheckOptions = {}): string[] {
  const out: string[] = [];
  const onWorkersDev = local?.appDomain !== undefined && WORKERS_DEV.test(local.appDomain);
  if (local?.appDomain !== undefined && !onWorkersDev && opts.workersDev) out.push(`--workers-dev cannot be used with a custom appDomain in ${LOCAL_CONFIG}. The app is served on its own domain; remove the flag.`);
  if (onWorkersDev && !opts.workersDev) out.push(`${LOCAL_CONFIG} names a workers.dev appDomain; deploy it with --workers-dev.`);
  // Issue #374: the app answers only on its own host (fails closed), so a
  // workers.dev deploy must name it.
  if (opts.workersDev && local?.appDomain === undefined) out.push(`--workers-dev needs appDomain in ${LOCAL_CONFIG}: the Worker's workers.dev host, such as ${local?.instance ?? DEFAULT_INSTANCE}.your-subdomain.workers.dev. The app answers only on its own host.`);
  const instance = local?.instance ?? DEFAULT_INSTANCE;
  const other = instance !== DEFAULT_INSTANCE;
  if (other && !opts.newWorker) out.push(`${LOCAL_CONFIG} names the instance "${instance}", not "${DEFAULT_INSTANCE}". It deploys as its own Worker with its own database, Workflows and rate limits, all new and empty: no secrets, no approval queue, no plugin data. For a separate install only, pass --new-worker (on every deploy of that instance).`);
  if (opts.newWorker && !other) out.push(`--new-worker needs an instance other than "${DEFAULT_INSTANCE}" in ${LOCAL_CONFIG}.`);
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
  const assets = config.assets as { directory?: unknown; binding?: unknown; run_worker_first?: unknown } | undefined;
  if (assets?.directory !== "./dist" && assets?.directory !== "dist") out.push('assets.directory must be "./dist" (the built shell).');
  // Issue #374: the host map decides who serves the shell; files served
  // before the Worker would reach the public host too.
  if (assets?.binding !== "ASSETS" || assets?.run_worker_first !== true) out.push('assets must have "binding": "ASSETS" and "run_worker_first": true, so the shell is served on the app host only.');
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
  if (!existsSync(join(dist, "_os", "app", "index.html"))) {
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
  for (const name of REQUIRED_SECRETS) if (!names.includes(name)) out.push(`The Worker has no ${name} secret. Run npm run setup, which sets it (docs/deploy.md section 5).`);
  return out;
}

// The config `npm run deploy` hands to Wrangler: wrangler.jsonc as parsed,
// with workers_dev turned on only when asked. With a deploy.local.json: the
// two hosts (issue #374) as the Worker's only Custom Domains (a deploy
// removes any other), with the APP_HOST, PUBLIC_ORIGIN and SITE_ORIGINS vars;
// a workers.dev appDomain gives APP_HOST only; and every account-wide name
// from its instance (instanceNames); with email true, the email binding;
// with backupBucket true, the backup bucket (never renamed to the files one).
// With no file, or the default instance and no domain, the result is exactly
// what it always was.
export function deployConfig(raw: Record<string, unknown>, opts: CheckOptions = {}, local: LocalConfig | null = null): Record<string, unknown> {
  const config = structuredClone(raw);
  config.workers_dev = opts.workersDev === true;
  config.preview_urls = false;
  if (local?.appDomain !== undefined && local.publicDomain !== undefined) {
    config.routes = [
      { pattern: local.appDomain, custom_domain: true },
      { pattern: local.publicDomain, custom_domain: true },
    ];
    const site = local.siteOrigins ?? detectedSiteOrigins(local.publicDomain);
    config.vars = {
      ...(config.vars as Record<string, unknown> | undefined),
      APP_HOST: local.appDomain,
      PUBLIC_ORIGIN: `https://${local.publicDomain}`,
      ...(site.length ? { SITE_ORIGINS: site.join(",") } : {}),
    };
  } else if (local?.appDomain !== undefined && WORKERS_DEV.test(local.appDomain)) {
    config.vars = { ...(config.vars as Record<string, unknown> | undefined), APP_HOST: local.appDomain };
  }
  if (local?.email === true) config.send_email = [EMAIL_BINDING];
  const instance = local?.instance ?? DEFAULT_INSTANCE;
  if (instance !== DEFAULT_INSTANCE) {
    const names = instanceNames(raw, instance);
    config.name = names.worker;
    config.d1_databases = ((config.d1_databases as Record<string, unknown>[] | undefined) ?? []).map((d) => ({ ...d, database_name: names.database }));
    config.r2_buckets = ((config.r2_buckets as Record<string, unknown>[] | undefined) ?? []).map((b) => ({ ...b, bucket_name: names.bucket }));
    config.workflows = ((config.workflows as { binding: string }[] | undefined) ?? []).map((w) => ({ ...w, name: names.workflows[w.binding] }));
    config.ratelimits = ((config.ratelimits as { name: string }[] | undefined) ?? []).map((l) => ({ ...l, namespace_id: names.ratelimits[l.name] }));
  }
  // After the instance's names, so it keeps its own name.
  if (local?.backupBucket === true) config.r2_buckets = [...((config.r2_buckets as unknown[] | undefined) ?? []), { binding: BACKUP_BINDING, bucket_name: backupBucketName(instance) }];
  return config;
}

// What the account holds, from `wrangler d1 list --json` and every page of
// `wrangler workflows list --json` (readAccountResources).
export type AccountResources = { databases: { name: string }[]; workflows: { name: string; script_name?: string }[] };

// Issue #124: refusals for an instance other than the default, decided from
// the account's resources. `config` is the deploy config (deployConfig).
//   - A Workflow name of this instance that the account has under another
//     Worker: Workflow names are per account, so the deploy would take it
//     over or fail.
//   - The instance's database exists, but no Workflow of the instance does
//     (it was never deployed): Wrangler would bind to that database by name,
//     and it may belong to another project. A new instance lets its first
//     deploy create the database (docs/deploy.md section 5).
// A redeploy of the same instance passes: its Workflows belong to its own
// Worker, so the database is its own.
export function accountClashProblems(config: Record<string, unknown>, account: AccountResources): string[] {
  const worker = String(config.name);
  if (worker === DEFAULT_INSTANCE) return [];
  const out: string[] = [];
  const wanted = ((config.workflows as { name: string }[] | undefined) ?? []).map((w) => w.name);
  const found = account.workflows.filter((w) => wanted.includes(w.name));
  for (const w of found) {
    if (w.script_name !== worker) out.push(`The Workflow "${w.name}" already belongs to the Worker "${w.script_name ?? "unknown"}" on this account. Choose another instance name in ${LOCAL_CONFIG}.`);
  }
  const deployed = found.some((w) => w.script_name === worker);
  const database = (config.d1_databases as { database_name: string }[] | undefined)?.[0]?.database_name;
  if (database && !deployed && account.databases.some((d) => d.name === database)) {
    out.push(`A D1 database named "${database}" already exists, but the instance "${worker}" has never been deployed, so it may belong to another project and the deploy would connect to it. Choose another instance name in ${LOCAL_CONFIG}. If you created it yourself for this instance, or a failed first deploy left it behind, and it is empty, delete it (npx wrangler d1 delete ${database}) and deploy again: the first deploy creates it.`);
  }
  return out;
}

// The JSON a `wrangler ... --json` command printed, or null. Wrangler may
// print a line before it, so the output is read from the first [ on.
export function parseWranglerList(stdout: string): unknown[] | null {
  const start = stdout.indexOf("[");
  if (start < 0) return null;
  try {
    const parsed = JSON.parse(stdout.slice(start));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Read-only lookups on the Cloudflare account (needs `wrangler login`).
// Never called by tests. Returns problems instead when a lookup fails: a
// failed lookup refuses the deploy rather than skipping the check.
export function readAccountResources(root: string = ROOT): { account: AccountResources | null; problems: string[] } {
  const wrangler = join(root, "node_modules", "wrangler", "bin", "wrangler.js");
  const list = (...argv: string[]) => {
    const r = spawnSync(process.execPath, [wrangler, ...argv], { cwd: root, encoding: "utf8", stdio: ["inherit", "pipe", "inherit"] });
    return r.status === 0 ? parseWranglerList(r.stdout ?? "") : null;
  };
  const fail = (what: string) => ({ account: null, problems: [`Could not ${what} on the Cloudflare account, so a clash of instance names cannot be ruled out. Run npx wrangler login and try again.`] });
  const databases = list("d1", "list", "--json");
  if (!databases) return fail("list the D1 databases");
  const workflows: unknown[] = [];
  // Every page until an empty one: the API may cap the page size below what
  // is asked for, so a short page is not taken as the last.
  for (let page = 1; ; page++) {
    if (page > 200) return fail("list every page of the Workflows");
    const rows = list("workflows", "list", "--json", "--per-page", "100", "--page", String(page));
    if (!rows) return fail("list the Workflows");
    if (!rows.length) break;
    workflows.push(...rows);
  }
  return { account: { databases: databases as AccountResources["databases"], workflows: workflows as AccountResources["workflows"] }, problems: [] };
}

// Issue #406: the OAuth state's KV namespace. Wrangler creates
// "<worker>-oauth-kv" on an instance's first deploy and afterwards inherits
// it from the deployed Worker's binding. Two cases it gets wrong, so every
// real deploy looks the namespace up first:
//   - a token without KV permission: Wrangler only warns and may deploy
//     without the binding, so OAuth would be off unnoticed. A failed lookup
//     refuses the deploy instead;
//   - a first deploy that failed after creating the namespace: the retry
//     cannot inherit it (nothing was deployed) and creating the same title
//     again is refused. A namespace already there is named by id in the
//     generated deploy config, never in wrangler.jsonc.
export const oauthKvTitle = (worker: string) => `${worker}-oauth-kv`;
export const KV_LOOKUP_PROBLEM =
  'Could not list the KV namespaces on the Cloudflare account. The OAuth sign-in for MCP clients keeps its state in Workers KV, so the deploy needs a login or API token with the "Workers KV Storage Edit" permission. Run npx wrangler login (or add that permission to the token) and try again.';

export type KvNamespace = { id: string; title: string };

// The deploy config with the instance's OAuth namespace named by id when
// it exists. `namespaces`: the account's (readKvNamespaces), null when the
// lookup failed.
export function withOauthKv(config: Record<string, unknown>, namespaces: readonly KvNamespace[] | null): { config: Record<string, unknown>; problems: string[] } {
  if (namespaces === null) return { config, problems: [KV_LOOKUP_PROBLEM] };
  const found = namespaces.find((n) => n.title === oauthKvTitle(String(config.name)));
  if (!found) return { config, problems: [] };
  const out = structuredClone(config);
  out.kv_namespaces = ((out.kv_namespaces as Record<string, unknown>[] | undefined) ?? []).map((k) => (k.binding === "OAUTH_KV" ? { ...k, id: found.id } : k));
  return { config: out, problems: [] };
}

// `wrangler kv namespace list` (needs a login). Never called by tests.
export function readKvNamespaces(root: string = ROOT): KvNamespace[] | null {
  const wrangler = join(root, "node_modules", "wrangler", "bin", "wrangler.js");
  const r = spawnSync(process.execPath, [wrangler, "kv", "namespace", "list"], { cwd: root, encoding: "utf8", stdio: ["inherit", "pipe", "inherit"] });
  const rows = r.status === 0 ? parseWranglerList(r.stdout ?? "") : null;
  if (!rows) return null;
  return rows.filter((n): n is KvNamespace => typeof (n as KvNamespace)?.id === "string" && typeof (n as KvNamespace)?.title === "string");
}

export async function readWranglerConfig(path: string = join(ROOT, "wrangler.jsonc")): Promise<Record<string, unknown>> {
  const { experimental_readRawConfig } = await import("wrangler");
  return experimental_readRawConfig({ config: path }).rawConfig as Record<string, unknown>;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== "--workers-dev" && a !== "--account");
  if (unknown.length) {
    console.error(`Unknown argument: ${unknown.join(" ")}. Usage: npm run predeploy:check [-- [--workers-dev] [--account]]`);
    process.exit(2);
  }
  const workersDev = args.includes("--workers-dev");
  const raw = await readWranglerConfig();
  const { config: local, problems: localReadProblems } = readLocalConfig();
  const config = deployConfig(raw, { workersDev }, local);
  const problems = [
    // The committed config itself must keep workers_dev off.
    ...configProblems(raw).map((p) => `wrangler.jsonc: ${p}`),
    ...committedConfigProblems(raw).map((p) => `wrangler.jsonc: ${p}`),
    ...configProblems(config, { workersDev }).map((p) => `deploy config: ${p}`),
    ...localReadProblems,
    ...localConfigProblems(local, { workersDev }).filter((p) => !p.includes("--new-worker")),
    ...localFileGitProblems(),
    ...digestProblems(),
    ...environmentProblems(),
  ];
  // --account: the read-only lookups on the Cloudflare account (issue #124).
  // Only an instance other than the default has anything to check.
  if (args.includes("--account") && !localReadProblems.length && config.name !== DEFAULT_INSTANCE) {
    const { account, problems: lookup } = readAccountResources();
    problems.push(...lookup, ...(account ? accountClashProblems(config, account) : []));
  }
  // Issue #406: every instance, the OAuth namespace lookup.
  if (args.includes("--account") && !localReadProblems.length) problems.push(...withOauthKv(config, readKvNamespaces()).problems);
  if (problems.length) {
    console.error("Pre-deploy check failed:");
    for (const p of [...new Set(problems)]) console.error(`  - ${p}`);
    process.exit(1);
  }
  const names = instanceNames(raw, local?.instance);
  console.log(`Pre-deploy check passed (instance ${local?.instance ?? DEFAULT_INSTANCE}: Worker ${names.worker}, database ${names.database}, Workflows ${Object.values(names.workflows).join(", ")}, rate-limit ids ${Object.values(names.ratelimits).join(", ")}; contract digest ${contractDigest().slice(0, 12)}, workers_dev ${workersDev}).`);
}

if (process.argv[1]?.endsWith("predeploy-check.ts")) await main();
