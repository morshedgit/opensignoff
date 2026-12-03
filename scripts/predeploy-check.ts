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
//   - on the deployed Worker: a secret named like a test-only switch, or a
//     required secret that is not set.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { committedDigest, contractDigest } from "./gen-contract-digest.ts";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));

// Read only when SPIKE_ROUTES is "1", but none of them belongs in a deploy.
export const TEST_ONLY = ["SPIKE_ROUTES", "FAKE_CORE_ON", "TEST_TIME_SCALE", "TEST_HTTP_ORIGINS", "TEST_EMIT_LIMIT", "TEST_CALL_LIMIT_MS", "TEST_GATEWAY_TIMEOUT_MS"] as const;
export const REQUIRED_SECRETS = ["VAULT_KEY", "SETUP_TOKEN"] as const;

export type CheckOptions = { workersDev?: boolean };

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
// with workers_dev turned on only when asked.
export function deployConfig(raw: Record<string, unknown>, opts: CheckOptions = {}): Record<string, unknown> {
  const config = structuredClone(raw);
  config.workers_dev = opts.workersDev === true;
  config.preview_urls = false;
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
  const problems = [
    // The committed config itself must keep workers_dev off.
    ...configProblems(raw).map((p) => `wrangler.jsonc: ${p}`),
    ...configProblems(deployConfig(raw, { workersDev }), { workersDev }).map((p) => `deploy config: ${p}`),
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
