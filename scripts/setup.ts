// `npm run setup` (issue #384): install or update opensignoff on your own
// Cloudflare account with one command (docs/deploy.md section 5).
//
//   npm run setup               log in if needed, pick the domain (first run
//                               only), set the secrets that are missing,
//                               deploy, check the hosts
//   npm run setup -- --dry-run  no Cloudflare call at all: needs
//                               deploy.local.json; builds and bundles only
//
// Steps:
//   1. `wrangler whoami --json`; `wrangler login` when not logged in. One
//      account is used throughout (CLOUDFLARE_ACCOUNT_ID for every child).
//   2. First run only (deploy.local.json has no appDomain): lists the
//      account's zones and suggests crm.<zone> and go.<zone>, never the zone
//      itself or www, and never a host that already resolves (Wrangler
//      replaces an existing record without asking when stdout is not a TTY);
//      with no zone, <instance>.<subdomain>.workers.dev.
//      Writes deploy.local.json. A re-run asks nothing.
//   3. `wrangler secret list`: VAULT_KEY and SETUP_TOKEN are generated here
//      and piped into `wrangler secret put` only when missing; SETUP_TOKEN is
//      printed once, with a pause to save it. Existing secrets are never replaced. Any answer other
//      than a list or "Worker not found" stops before anything is set.
//   4. scripts/deploy.ts with the shell build only (no test suite): the same
//      checks and `wrangler deploy`. Wrangler creates the D1 database and the
//      R2 bucket by name when they are missing.
//   5. The host checks, then the address to open.
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { deploy, type DeployArgs } from "./deploy.ts";
import { checkLocalConfig, DEFAULT_INSTANCE, LOCAL_CONFIG, readLocalConfig, REQUIRED_SECRETS, ROOT, WORKERS_DEV, type LocalConfig } from "./predeploy-check.ts";

export type WranglerResult = { status: number | null; stdout: string; stderr: string };
export type Auth = { token: string } | { key: string; email: string };
export type ApiAnswer = { success?: boolean; result?: unknown; errors?: { code?: number; message?: string }[] };

export type SetupIo = {
  // `capture`: stdout and stderr returned apart, nothing shown. `input`: piped to
  // stdin (secret values; never in argv). Otherwise the terminal is inherited.
  wrangler: (argv: string[], opts?: { capture?: boolean; input?: string }) => WranglerResult;
  api: (path: string, auth: Auth) => Promise<ApiAnswer>;
  ask: (question: string) => Promise<string>;
  log: (line: string) => void;
  deploy: (args: DeployArgs & { buildOnly: true }) => Promise<void>;
  status: (url: string) => Promise<number>;
  // Whether a host name already resolves (an existing record). Wrangler
  // replaces an existing DNS record without asking when stdout is not a TTY,
  // so a host in use is never suggested or taken.
  hostInUse: (host: string) => Promise<boolean>;
  wait: (ms: number) => Promise<void>;
  env: Record<string, string | undefined>;
  localPath: string;
};

export class SetupError extends Error {}
const stop = (message: string): never => {
  throw new SetupError(message);
};

// The JSON a Wrangler command printed, read from the first { or [.
export function jsonFrom(out: string): unknown {
  const i = out.search(/[[{]/);
  if (i < 0) return null;
  try {
    return JSON.parse(out.slice(i));
  } catch {
    return null;
  }
}

// The two hosts suggested under a zone: never the zone itself or its www.
export function suggestHosts(zone: string): { appDomain: string; publicDomain: string } {
  return { appDomain: `crm.${zone}`, publicDomain: `go.${zone}` };
}

// Which required secrets the Worker lacks, from `wrangler secret list`.
// "Worker not found" (a first install) means all of them. Anything else is
// no answer: nothing may be set on a guess, or an existing VAULT_KEY would be
// replaced and every stored credential lost.
export function missingSecrets(r: WranglerResult, worker: string): string[] | null {
  const list = r.status === 0 ? jsonFrom(r.stdout) : null;
  if (Array.isArray(list)) {
    const names = list.map((s) => (s as { name?: unknown }).name);
    return REQUIRED_SECRETS.filter((n) => !names.includes(n));
  }
  if (r.status !== 0 && r.stderr.includes(`Worker "${worker}" not found.`)) return [...REQUIRED_SECRETS];
  return null;
}

// Values generated here, never written anywhere but `wrangler secret put`.
export function secretValue(name: string): string {
  return name === "VAULT_KEY" ? randomBytes(32).toString("base64") : randomBytes(24).toString("base64url");
}

async function chooseAccount(io: SetupIo, accounts: { id: string; name: string }[]): Promise<string> {
  if (io.env.CLOUDFLARE_ACCOUNT_ID) return io.env.CLOUDFLARE_ACCOUNT_ID;
  if (accounts.length === 1) return accounts[0].id;
  if (!accounts.length) stop("this Cloudflare login has no account.");
  accounts.forEach((a, i) => io.log(`  ${i + 1}) ${a.name}`));
  for (;;) {
    const n = Number((await io.ask("Which Cloudflare account? [1] ")).trim() || "1");
    if (accounts[n - 1]) return accounts[n - 1].id;
  }
}

// The hosts for a first install, asked once (issue #382's rules: never the
// zone itself or www, the same checks as deploy.local.json).
export async function chooseHosts(io: SetupIo, zones: string[], workersSubdomain: string | null, instance: string): Promise<LocalConfig> {
  if (!zones.length) {
    if (!workersSubdomain) stop("this account has no domain and no workers.dev subdomain yet. Add a domain to Cloudflare, or open Workers & Pages in the dashboard once to pick a workers.dev subdomain, then run npm run setup again.");
    const appDomain = `${instance}.${workersSubdomain}.workers.dev`;
    io.log(`No domain on this account: installing at ${appDomain}. Public pages need a domain of your own; add one to Cloudflare later and put it in ${LOCAL_CONFIG}.`);
    return { appDomain };
  }
  let zone = zones[0];
  if (zones.length > 1) {
    zones.forEach((z, i) => io.log(`  ${i + 1}) ${z}`));
    for (;;) {
      const n = Number((await io.ask("Install under which domain? [1] ")).trim() || "1");
      if (zones[n - 1]) {
        zone = zones[n - 1];
        break;
      }
    }
  }
  const inUse = async (hosts: string[]) => (await Promise.all(hosts.map(async (h) => ((await io.hostInUse(h)) ? [h] : [])))).flat();
  const s = suggestHosts(zone);
  const taken = await inUse([s.appDomain, s.publicDomain]);
  if (taken.length) io.log(`${taken.join(" and ")} already in use; choose other hosts.`);
  else {
    const yes = (await io.ask(`App at ${s.appDomain}, public pages at ${s.publicDomain}. OK? [Y/n] `)).trim().toLowerCase();
    if (yes === "" || yes === "y" || yes === "yes") return s;
  }
  for (;;) {
    const [appDomain, publicDomain, ...rest] = (await io.ask("Your two hosts, app then public (such as crm.example.com go.example.com): ")).trim().toLowerCase().split(/\s+/);
    const { problems } = checkLocalConfig({ appDomain, publicDomain });
    if (!appDomain || !publicDomain || rest.length) problems.push("Type two host names separated by a space.");
    if (!problems.length) {
      const used = await inUse([appDomain, publicDomain]);
      if (!used.length) return { appDomain, publicDomain };
      problems.push(`${used.join(" and ")} already in use; the deploy would replace it. Choose other hosts.`, "If every host shows as in use (a wildcard DNS record), press Ctrl+C and write deploy.local.json by hand (docs/deploy.md section 4).");
    }
    for (const p of problems) io.log(`  ${p}`);
  }
}

// The checks after a deploy: the app host serves the app and its API, the
// public host does not. A new domain's certificate can take a few minutes.
export async function checkHosts(io: SetupIo, local: LocalConfig, tries = 12): Promise<boolean> {
  const checks: [string, number][] = [
    [`https://${local.appDomain}/`, 200],
    [`https://${local.appDomain}/api/me`, 401],
    [`https://${local.appDomain}/spike/compile`, 404],
    ...(local.publicDomain ? [[`https://${local.publicDomain}/api/me`, 404] as [string, number]] : []),
  ];
  let got: number[] = [];
  for (let i = 0; i < tries; i++) {
    if (i) await io.wait(15_000);
    got = await Promise.all(checks.map(([url]) => io.status(url).catch(() => 0)));
    if (got.every((s, j) => s === checks[j][1])) {
      io.log("Host checks passed.");
      return true;
    }
  }
  for (const [j, [url, want]] of checks.entries()) if (got[j] !== want) io.log(`  ${url} answered ${got[j] || "nothing"}, expected ${want}.`);
  io.log("Some host checks failed. A new domain can take a few more minutes; run npm run setup again to check.");
  return false;
}

export async function setup(io: SetupIo, opts: { dryRun?: boolean } = {}): Promise<void> {
  const read = readLocalConfig(io.localPath);
  if (read.problems.length) stop(read.problems.join("\n  "));
  let local: LocalConfig = read.config ?? {};
  const instance = local.instance ?? DEFAULT_INSTANCE;

  if (opts.dryRun) {
    if (!local.appDomain) stop(`--dry-run makes no Cloudflare call, so it needs ${LOCAL_CONFIG} with appDomain (such as { "appDomain": "crm.example.com", "publicDomain": "go.example.com" }).`);
  } else {
    // 1. Login and account.
    const whoami = () => {
      const r = io.wrangler(["whoami", "--json"], { capture: true });
      const who = r.status === 0 ? (jsonFrom(r.stdout) as { accounts?: { id: string; name: string }[] } | null) : null;
      return who?.accounts ? who : null;
    };
    let who = whoami();
    if (!who) {
      if (io.env.CLOUDFLARE_API_TOKEN) stop("CLOUDFLARE_API_TOKEN is set but Cloudflare does not accept it. Unset it to log in with your browser.");
      io.log("Log in to Cloudflare in the browser window that opens.");
      if (io.wrangler(["login"]).status !== 0) stop("the Cloudflare login did not finish.");
      who = whoami() ?? stop("still not logged in to Cloudflare.");
    }
    const accountId = await chooseAccount(io, who.accounts!);
    io.env.CLOUDFLARE_ACCOUNT_ID = accountId;
    const t = io.wrangler(["auth", "token", "--json"], { capture: true });
    const tok = (t.status === 0 ? jsonFrom(t.stdout) : null) as { token?: string; key?: string; email?: string } | null;
    const auth: Auth = tok?.token ? { token: tok.token } : tok?.key && tok.email ? { key: tok.key, email: tok.email } : stop("could not read the Cloudflare login.");

    // R2 must be enabled once per account; the deploy creates the bucket.
    const r2 = await io.api(`/accounts/${accountId}/r2/buckets?per_page=1`, auth);
    if (r2.errors?.some((e) => e.code === 10042 || /enable R2/i.test(e.message ?? ""))) stop("R2 is not enabled on this account. In the Cloudflare dashboard open R2 Object Storage and enable it once, then run npm run setup again.");

    // 2. The hosts, first run only.
    if (!local.appDomain) {
      const z = await io.api(`/zones?account.id=${accountId}&status=active&per_page=50`, auth);
      if (!z.success) stop("could not list the domains on this Cloudflare account.");
      const zones = ((z.result as { name: string }[]) ?? []).map((r) => r.name).sort();
      const sub = zones.length ? null : (((await io.api(`/accounts/${accountId}/workers/subdomain`, auth)).result as { subdomain?: string } | undefined)?.subdomain ?? null);
      const hosts = await chooseHosts(io, zones, sub, instance);
      const next = { ...local, ...hosts };
      const { problems } = checkLocalConfig(next);
      if (problems.length) stop(problems.join("\n  "));
      writeFileSync(io.localPath, JSON.stringify(next, null, 2) + "\n");
      io.log(`Wrote ${LOCAL_CONFIG}.`);
      local = next;
    }
  }

  const workersDev = WORKERS_DEV.test(local.appDomain!);
  const newWorker = instance !== DEFAULT_INSTANCE;
  let setupToken = false; // set on this run

  // 3. Secrets: only the missing ones, never a replacement.
  if (!opts.dryRun) {
    const missing = missingSecrets(io.wrangler(["secret", "list", "--format", "json", "--name", instance], { capture: true }), instance);
    if (!missing) stop(`could not list the secrets of the Worker "${instance}", so none was set. Check the login (npx wrangler whoami) and run npm run setup again.`);
    for (const name of missing) {
      const value = secretValue(name);
      if (io.wrangler(["secret", "put", name, "--name", instance], { input: value }).status !== 0) stop(`could not set ${name}.`);
      if (name === "SETUP_TOKEN") {
        setupToken = true;
        io.log(`\nSETUP_TOKEN: ${value}\nSave it in your password manager now. It creates the first Owner and recovers an Owner's sign-in; it is not shown again.`);
        await io.ask("Saved it? Press Enter to deploy. ");
      }
    }
    if (!missing.length) io.log("Secrets already set; kept.");
  }

  // 4. Deploy.
  await io.deploy({ workersDev, newWorker, dryRun: opts.dryRun === true, skipTests: true, buildOnly: true });
  if (opts.dryRun) return;

  // 5. Checks and the address.
  await checkHosts(io, local);
  io.log(`\nopensignoff is at https://${local.appDomain}/`);
  if (!setupToken) io.log("Updated. Your data and secrets were kept.");
  io.log(`If you have not created the first Owner yet: https://${local.appDomain}/#/setup with your SETUP_TOKEN.`);
}

function realIo(): SetupIo {
  const wranglerJs = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
  return {
    wrangler(argv, opts = {}) {
      const stdio = opts.capture ? "pipe" : opts.input !== undefined ? (["pipe", "inherit", "inherit"] as const) : "inherit";
      const r = spawnSync(process.execPath, [wranglerJs, ...argv], { cwd: ROOT, encoding: "utf8", stdio: stdio as never, input: opts.input });
      return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    },
    async api(path, auth) {
      const headers: Record<string, string> = "token" in auth ? { authorization: `Bearer ${auth.token}` } : { "x-auth-key": auth.key, "x-auth-email": auth.email };
      try {
        return (await (await fetch(`https://api.cloudflare.com/client/v4${path}`, { headers })).json()) as ApiAnswer;
      } catch {
        return { success: false };
      }
    },
    async ask(question) {
      // Closed after each answer, so Wrangler gets the terminal back.
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
    log: (line) => console.log(line),
    deploy,
    async status(url) {
      return (await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) })).status;
    },
    async hostInUse(host) {
      // Any answer but "no such name" counts as in use: a guess never
      // replaces someone's record.
      try {
        await lookup(host);
        return true;
      } catch (e) {
        return (e as { code?: string }).code !== "ENOTFOUND";
      }
    },
    wait: (ms) => new Promise((r) => setTimeout(r, ms)),
    env: process.env,
    localPath: join(ROOT, LOCAL_CONFIG),
  };
}

if (process.argv[1]?.endsWith("setup.ts")) {
  const argv = process.argv.slice(2);
  if (argv.some((a) => a !== "--dry-run")) {
    console.error("Usage: npm run setup [-- --dry-run]");
    process.exit(2);
  }
  try {
    await setup(realIo(), { dryRun: argv.includes("--dry-run") });
  } catch (e) {
    if (!(e instanceof SetupError)) throw e;
    console.error(`\nSetup stopped: ${e.message}`);
    process.exit(1);
  }
}
