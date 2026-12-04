// `npm run deploy`: the only deploy path (docs/deploy.md).
//
//   npm run deploy                     tests, checks, deploy; no public URL
//   npm run deploy -- --workers-dev    the same, published on workers.dev
//   npm run deploy -- --dry-run        everything except the upload; needs
//                                      no Cloudflare login
//   npm run deploy -- --skip-tests     build and typecheck instead of npm test
//   npm run deploy -- --new-worker     a new install only: deploy under the
//                                      workerName in deploy.local.json
//   npm run deploy -- --new-worker     a new install only: deploy under the
//                                      workerName in deploy.local.json
//
// Steps:
//   1. `npm test`, which builds the shell (and regenerates
//      contract/digest.ts) before it typechecks and tests. With --skip-tests:
//      the build and both typechecks only.
//   2. Writes wrangler.deploy.json (gitignored) next to wrangler.jsonc: the
//      same config, with workers_dev true only for --workers-dev and, when
//      deploy.local.json exists, its route, PUBLIC_ORIGIN var and (with
//      --new-worker) Worker name. Wrangler
//      reads it instead of wrangler.jsonc, so if Wrangler writes a provisioned
//      D1 id back into its config, it lands in this file, not in git.
//   3. The pre-deploy checks (scripts/predeploy-check.ts) on wrangler.jsonc,
//      on that file and on dist/.
//   4. `wrangler secret list`: refuses when a test-only switch is set as a
//      secret, or VAULT_KEY or SETUP_TOKEN is missing.
//   5. `wrangler deploy --config wrangler.deploy.json`. Nothing else is
//      passed through: no --var, no --keep-vars, no --define. Without
//      --keep-vars Wrangler removes every var that is not in the config.
//
// D1 has no migration step: the kernel applies its own schema on first use
// (worker/kernel/schema.ts, docs/kernel.md section 1).
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { committedConfigProblems, configProblems, deployConfig, digestProblems, environmentProblems, localConfigProblems, localFileGitProblems, readLocalConfig, readWranglerConfig, ROOT, secretProblems } from "./predeploy-check.ts";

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

async function main(): Promise<void> {
  const parsed = parseDeployArgs(process.argv.slice(2));
  if ("error" in parsed) fail(parsed.error);
  const args = parsed;

  if (args.skipTests) {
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

  if (args.dryRun) {
    console.log("\n> dry run: the Worker's secrets are not checked (that needs a Cloudflare login)");
  } else {
    console.log("\n> wrangler secret list");
    const r = spawnSync(process.execPath, [WRANGLER, "secret", "list", "--format", "json", "--config", DEPLOY_CONFIG], { cwd: ROOT, encoding: "utf8", stdio: ["inherit", "pipe", "inherit"] });
    const out = r.stdout ?? "";
    const start = out.indexOf("[");
    let names: string[] | null = null;
    try {
      if (r.status === 0 && start >= 0) names = (JSON.parse(out.slice(start)) as { name: string }[]).map((s) => s.name);
    } catch {}
    if (!names) fail("could not list the Worker's secrets. Run npx wrangler login, then set VAULT_KEY and SETUP_TOKEN (docs/deploy.md steps 1 to 3).");
    failWith(secretProblems(names));
    console.log(`  secrets set: ${names.length ? names.join(", ") : "none"}`);
  }

  run(`wrangler ${wranglerDeployArgs(args).join(" ")}`, process.execPath, [WRANGLER, ...wranglerDeployArgs(args)]);
  console.log(args.dryRun ? "\nDry run finished. Nothing was uploaded." : "\nDeployed. Next: docs/deploy.md step 5.");
}

if (process.argv[1]?.endsWith("deploy.ts")) await main();
