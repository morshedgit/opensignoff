// `npm run deploy`: the only deploy path (docs/deploy.md).
//
//   npm run deploy                     tests, checks, deploy; no public URL
//   npm run deploy -- --workers-dev    the same, published on workers.dev
//   npm run deploy -- --dry-run        everything except the upload; needs
//                                      no Cloudflare login
//   npm run deploy -- --skip-tests     build and typecheck instead of npm test
//   npm run deploy -- --new-worker     a separate install only: deploy the
//                                      instance named in deploy.local.json
//                                      (needed on every deploy of it)
//
// Steps:
//   1. `npm test`, which builds the shell (and regenerates
//      contract/digest.ts) before it typechecks and tests. With --skip-tests:
//      the build and both typechecks only.
//   2. Writes wrangler.deploy.json (gitignored) next to wrangler.jsonc: the
//      same config, with workers_dev true only for --workers-dev and, when
//      deploy.local.json exists, its two hosts (issue #374): appDomain and
//      publicDomain as the Worker's only custom domains, with the APP_HOST,
//      PUBLIC_ORIGIN and SITE_ORIGINS vars (the main site is never touched),
//      and, for an instance other than opensignoff, the names
//      derived from it: Worker, database, Workflows, rate-limit ids
//      (issue #124), and with "email": true the Cloudflare Email Service
//      binding EMAIL (issue #398). Wrangler
//      reads it instead of wrangler.jsonc, so if Wrangler writes a provisioned
//      D1 id back into its config, it lands in this file, not in git.
//   3. The pre-deploy checks (scripts/predeploy-check.ts) on wrangler.jsonc,
//      on that file and on dist/.
//   4. For an instance other than opensignoff: read-only `wrangler d1 list`
//      and `wrangler workflows list`, refusing when the instance's names
//      clash with another Worker's (accountClashProblems).
//   5. `wrangler secret list`: refuses when a test-only switch is set as a
//      secret, or VAULT_KEY or SETUP_TOKEN is missing. Then `wrangler kv
//      namespace list` (issue #406): refuses when KV cannot be listed (the
//      token lacks KV permission), and names the instance's OAuth namespace
//      by id in wrangler.deploy.json when it already exists.
//   6. `wrangler deploy --config wrangler.deploy.json`. Nothing else is
//      passed through: no --var, no --keep-vars, no --define. Without
//      --keep-vars Wrangler removes every var that is not in the config.
//
// D1 has no migration step: the kernel applies its own schema on first use
// (worker/kernel/schema.ts, docs/kernel.md section 1).
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accountClashProblems, committedConfigProblems, configProblems, DEFAULT_INSTANCE, deployConfig, digestProblems, environmentProblems, localConfigProblems, localFileGitProblems, oauthKvTitle, readAccountResources, readKvNamespaces, readLocalConfig, readWranglerConfig, ROOT, secretProblems, withOauthKv } from "./predeploy-check.ts";

export const DEPLOY_CONFIG = "wrangler.deploy.json";
const FLAGS = new Set(["--workers-dev", "--dry-run", "--skip-tests", "--new-worker"]);

export type DeployArgs = { workersDev: boolean; dryRun: boolean; skipTests: boolean; newWorker: boolean };

export function parseDeployArgs(argv: readonly string[]): DeployArgs | { error: string } {
  const unknown = argv.filter((a) => !FLAGS.has(a));
  if (unknown.length) return { error: `Unknown argument: ${unknown.join(" ")}. Allowed: ${[...FLAGS].join(", ")}.` };
  return { workersDev: argv.includes("--workers-dev"), dryRun: argv.includes("--dry-run"), skipTests: argv.includes("--skip-tests"), newWorker: argv.includes("--new-worker") };
}

// The exact arguments handed to Wrangler for the deploy.
export function wranglerDeployArgs(args: DeployArgs): string[] {
  return ["deploy", "--config", DEPLOY_CONFIG, ...(args.dryRun ? ["--dry-run"] : [])];
}

const WRANGLER = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");

function run(label: string, cmd: string, argv: string[], opts: SpawnSyncOptions = {}): void {
  console.log(`\n> ${label}`);
  const r = spawnSync(cmd, argv, { cwd: ROOT, stdio: "inherit", ...opts });
  if (r.status !== 0) fail(`${label} failed${r.error ? `: ${r.error.message}` : ""}.`);
}

// npm through the same Node, so it works on Windows without a shell.
function npm(label: string, ...argv: string[]): void {
  const cli = process.env.npm_execpath;
  if (cli && cli.endsWith(".js")) run(label, process.execPath, [cli, ...argv]);
  else run(label, process.platform === "win32" ? "npm.cmd" : "npm", argv, { shell: process.platform === "win32" });
}

function fail(message: string): never {
  console.error(`\nDeploy stopped: ${message}`);
  process.exit(1);
}

function failWith(problems: string[]): void {
  if (!problems.length) return;
  fail(`the pre-deploy check found problems:\n${[...new Set(problems)].map((p) => `  - ${p}`).join("\n")}`);
}

// The deploy itself. `buildOnly` (npm run setup, scripts/setup.ts): build the
// shell only, no test suite and no typecheck: an install from a release tag
// runs what was tested before the tag.
export async function deploy(args: DeployArgs & { buildOnly?: boolean }): Promise<void> {
  if (args.buildOnly) {
    npm("build the shell", "run", "build");
  } else if (args.skipTests) {
    npm("build the shell", "run", "build");
    npm("typecheck", "run", "typecheck");
  } else {
    npm("npm test (builds the shell first)", "test");
  }

  const raw = await readWranglerConfig();
  const { config: local, problems: localReadProblems } = readLocalConfig();
  // Stop before writing anything when the local file is unusable.
  failWith([...localReadProblems, ...localConfigProblems(local, args), ...localFileGitProblems()]);
  const config = deployConfig(raw, args, local);
  // Issue #374: what the deploy will serve, and which origins may frame the
  // public host's pages (detected from publicDomain unless siteOrigins is set).
  const vars = (config.vars ?? {}) as Record<string, string>;
  if (vars.APP_HOST) console.log(`  app host ${vars.APP_HOST}${vars.PUBLIC_ORIGIN ? `, public host ${vars.PUBLIC_ORIGIN}` : ""}`);
  if (vars.PUBLIC_ORIGIN) console.log(`  SITE_ORIGINS (may frame public pages${local?.siteOrigins === undefined ? ", detected from publicDomain" : ", from siteOrigins"}): ${vars.SITE_ORIGINS || "none"}`);
  const configPath = join(ROOT, DEPLOY_CONFIG);
  writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
  // Removed however the script ends (fail() exits the process).
  process.on("exit", () => rmSync(configPath, { force: true }));
  console.log(`\n> pre-deploy checks (workers_dev ${args.workersDev})`);
  failWith([
    ...configProblems(raw).map((p) => `wrangler.jsonc: ${p}`),
    ...committedConfigProblems(raw).map((p) => `wrangler.jsonc: ${p}`),
    ...configProblems(await readWranglerConfig(configPath), args).map((p) => `${DEPLOY_CONFIG}: ${p}`),
    ...digestProblems(),
    ...environmentProblems(),
  ]);

  console.log(`  instance ${config.name}: database ${(config.d1_databases as { database_name: string }[])[0]?.database_name}, files bucket ${(config.r2_buckets as { bucket_name: string }[] | undefined)?.[0]?.bucket_name}, Workflows ${(config.workflows as { name: string }[]).map((w) => w.name).join(", ")}, rate-limit ids ${(config.ratelimits as { namespace_id: string }[]).map((l) => l.namespace_id).join(", ")}${config.send_email ? ", email binding EMAIL" : ""}`);

  if (args.dryRun) {
    console.log("\n> dry run: the account's names and the Worker's secrets are not checked (that needs a Cloudflare login)");
  } else {
    if (config.name !== DEFAULT_INSTANCE) {
      console.log("\n> wrangler d1 list, wrangler workflows list (instance names)");
      const { account, problems } = readAccountResources();
      failWith([...problems, ...(account ? accountClashProblems(config, account) : [])]);
    }
    console.log("\n> wrangler secret list");
    const r = spawnSync(process.execPath, [WRANGLER, "secret", "list", "--format", "json", "--config", DEPLOY_CONFIG], { cwd: ROOT, encoding: "utf8", stdio: ["inherit", "pipe", "inherit"] });
    const out = r.stdout ?? "";
    const start = out.indexOf("[");
    let names: string[] | null = null;
    try {
      if (r.status === 0 && start >= 0) names = (JSON.parse(out.slice(start)) as { name: string }[]).map((s) => s.name);
    } catch {}
    if (!names) fail("could not list the Worker's secrets. Run npm run setup, which logs in and sets VAULT_KEY and SETUP_TOKEN (docs/deploy.md section 5).");
    failWith(secretProblems(names));
    console.log(`  secrets set: ${names.length ? names.join(", ") : "none"}`);
    // Issue #406: the OAuth namespace, looked up in every real deploy.
    console.log("\n> wrangler kv namespace list (the OAuth namespace)");
    const kv = withOauthKv(config, readKvNamespaces());
    failWith(kv.problems);
    const id = (kv.config.kv_namespaces as { binding: string; id?: string }[] | undefined)?.find((k) => k.binding === "OAUTH_KV")?.id;
    console.log(id ? `  ${oauthKvTitle(String(config.name))} exists: bound by id` : `  ${oauthKvTitle(String(config.name))} is new: Wrangler creates it`);
    writeFileSync(configPath, JSON.stringify(kv.config, null, 2) + "\n");
  }

  run(`wrangler ${wranglerDeployArgs(args).join(" ")}`, process.execPath, [WRANGLER, ...wranglerDeployArgs(args)]);
  console.log(args.dryRun ? "\nDry run finished. Nothing was uploaded." : "\nDeployed.");
}

async function main(): Promise<void> {
  const parsed = parseDeployArgs(process.argv.slice(2));
  if ("error" in parsed) fail(parsed.error);
  await deploy(parsed);
}

if (process.argv[1]?.endsWith("deploy.ts")) await main();
