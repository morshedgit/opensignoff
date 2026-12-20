// `npm run setup` (issue #384): install or update opensignoff on your own
// Cloudflare account with one command (docs/deploy.md section 5).
//
//   npm run setup               log in if needed, ask the hosts, the Worker
//                               name and email (first run only), set the
//                               secrets that are missing, deploy, check
//                               the hosts
//   npm run setup -- --dry-run  no Cloudflare call at all: needs
//                               deploy.local.json; builds and bundles only
//
// Steps:
//   0. A warning when the checkout is not a release tag as tagged
//      (treeWarning, issue #428).
//   1. `wrangler whoami --json`; `wrangler login` when not logged in. One
//      account is used throughout (CLOUDFLARE_ACCOUNT_ID for every child).
//   2. First run only (deploy.local.json has no appDomain): lists the
//      account's zones and suggests crm.<zone> and go.<zone>, never the zone
//      itself or www, and never a host that already resolves (Wrangler
//      replaces an existing record without asking when stdout is not a TTY);
//      with no zone, <instance>.<subdomain>.workers.dev. Then the Worker
//      name (issue #398), suggested from the app host (crm.example.com:
//      example-crm) and never one the account already has, and whether to
//      send email through Cloudflare Email Service. Writes deploy.local.json
//      once (instance, hosts, email). A re-run asks nothing: keys already in
//      the file win, and a file with hosts and no instance stays opensignoff.
//   3. `wrangler secret list`: only the missing secrets are set, piped into
//      `wrangler secret put`. A missing VAULT_KEY is asked for (hidden; paste
//      the old install's key to move, Enter for a new one); SETUP_TOKEN is
//      generated. Each value set is shown once, then a pause to save them
//      (Ctrl+C there does not stop setup). Existing secrets are never
//      replaced. Any answer other than a list or "Worker not found" stops
//      before anything is set.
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
import { checkLocalConfig, DEFAULT_INSTANCE, INSTANCE_PATTERN, LOCAL_CONFIG, readLocalConfig, REQUIRED_SECRETS, ROOT, WORKERS_DEV, type LocalConfig } from "./predeploy-check.ts";

export type WranglerResult = { status: number | null; stdout: string; stderr: string };
export type Auth = { token: string } | { key: string; email: string };
export type ApiAnswer = { success?: boolean; result?: unknown; result_info?: { total_pages?: number }; errors?: { code?: number; message?: string }[] };

// `hidden`: nothing typed is shown (a vault key). `pause`: the wait to save
// the secrets, where Ctrl+C (pressed to copy) must not stop setup.
export type AskOptions = { hidden?: boolean; pause?: boolean };

export type SetupIo = {
  // `capture`: stdout and stderr returned apart, nothing shown. `input`: piped to
  // stdin (secret values; never in argv). Otherwise the terminal is inherited.
  wrangler: (argv: string[], opts?: { capture?: boolean; input?: string }) => WranglerResult;
  api: (path: string, auth: Auth) => Promise<ApiAnswer>;
  ask: (question: string, opts?: AskOptions) => Promise<string>;
  log: (line: string) => void;
  deploy: (args: DeployArgs & { buildOnly: true }) => Promise<void>;
  status: (url: string) => Promise<number>;
  // Whether a host name already resolves (an existing record). Wrangler
  // replaces an existing DNS record without asking when stdout is not a TTY,
  // so a host in use is never suggested or taken.
  hostInUse: (host: string) => Promise<boolean>;
  wait: (ms: number) => Promise<void>;
  // A git command in the repo, captured (issue #428: is this a clean tag?).
  git: (argv: string[]) => WranglerResult;
  env: Record<string, string | undefined>;
  localPath: string;
};

// Issue #428: setup deploys whatever is checked out, with no test run, so it
// warns when that is not a release tag as tagged: HEAD on no tag, or a
// tracked file changed (untracked files, such as deploy.local.json, do not
// count). A warning only: a fork or a fix of your own is yours to deploy.
export function treeWarning(io: Pick<SetupIo, "git">): string | null {
  const tag = io.git(["describe", "--tags", "--exact-match", "HEAD"]);
  const changed = io.git(["status", "--porcelain", "--untracked-files=no"]);
  if (changed.status !== 0) return "Warning: could not check the checkout with git. Setup deploys what is here, untested.";
  const why = [...(tag.status !== 0 ? ["is not a release tag"] : []), ...(changed.stdout.trim() ? ["has changed files"] : [])];
  if (!why.length) return null;
  return `Warning: this checkout ${why.join(" and ")}. Setup deploys what is here without running the tests: only a release tag was tested. To update, back up first (Settings, Backups), then: git fetch --tags && git checkout <newer tag> && npm ci && npm run setup.`;
}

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

// Workers asked for per page of the account's list (Cloudflare's maximum).
const WORKERS_PAGE = 100;

// The app host's first label, also the Worker name suggested on workers.dev.
const APP_LABEL = "crm";

// The two hosts suggested under a zone: never the zone itself or its www.
export function suggestHosts(zone: string): { appDomain: string; publicDomain: string } {
  return { appDomain: `${APP_LABEL}.${zone}`, publicDomain: `go.${zone}` };
}

// The Worker name suggested for an app host: its domain's first label, then
// its own (crm.example.com: example-crm), or null when that is no instance
// name (deploy.local.json's rule).
export function suggestInstance(appDomain: string): string | null {
  const [own, domain] = appDomain.split(".");
  const name = `${domain}-${own}`.replace(/[^a-z0-9-]+/g, "-").replace(/^[^a-z]+/, "").slice(0, 40).replace(/-+$/, "");
  return INSTANCE_PATTERN.test(name) ? name : null;
}

// What the kernel accepts as VAULT_KEY (worker/kernel/vault.ts): base64 of
// 32 bytes.
export function isVaultKey(value: string): boolean {
  return /^[A-Za-z0-9+/]{43}=$/.test(value) && Buffer.from(value, "base64").length === 32;
}

// Keys typed with no echo: what was typed so far, read up to Enter or Ctrl+C.
// Backspace removes one character; escape sequences (such as the
// bracketed-paste markers ESC[200~ and ESC[201~) and other control keys are
// ignored.
export function typeKeys(typed: string, chunk: string): { typed: string; enter?: true; ctrlC?: true } {
  for (const ch of chunk.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")) {
    if (ch === "\r" || ch === "\n") return { typed, enter: true };
    if (ch === "\u0003") return { typed, ctrlC: true };
    if (ch === "\b" || ch === "\u007f") typed = typed.slice(0, -1);
    else if (ch >= " ") typed += ch;
  }
  return { typed };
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

// The Worker name for a first install (issue #398): Enter takes the
// suggestion. A name the account already has is refused: the secrets and the
// deploy would take that Worker over.
export async function chooseInstance(io: SetupIo, workers: string[], suggestion: string | null): Promise<string> {
  let offer = suggestion;
  if (offer && workers.includes(offer)) {
    io.log(`A Worker named ${offer} already exists on this account.`);
    offer = null;
  }
  for (;;) {
    const name = (await io.ask(offer ? `Worker name for this install? [${offer}] ` : "Worker name for this install (such as example-crm)? ")).trim().toLowerCase() || offer;
    if (!name) continue;
    if (!INSTANCE_PATTERN.test(name)) io.log("  Use 1 to 40 lower-case letters, digits and hyphens, starting with a letter.");
    else if (workers.includes(name)) io.log(`  A Worker named ${name} already exists on this account; setup would take it over. Choose another name. If that Worker is this install, put "instance": "${name}" in ${LOCAL_CONFIG} and run npm run setup again.`);
    else return name;
  }
}

// A missing VAULT_KEY: an old install's key, pasted to move its workspace
// here (a backup needs the same key), or a new one. A pasted key is never
// printed: the person has it, and it was typed hidden.
async function chooseVaultKey(io: SetupIo): Promise<{ value: string; pasted: boolean }> {
  for (;;) {
    const key = (await io.ask("Moving from another install? Paste its vault key, or press Enter for a new one: ", { hidden: true })).trim();
    if (!key) {
      io.log("  A new vault key was made.");
      return { value: secretValue("VAULT_KEY"), pasted: false };
    }
    if (isVaultKey(key)) {
      io.log("  Using the pasted vault key.");
      return { value: key, pasted: true };
    }
    io.log("  That is not a vault key (base64 of 32 bytes). Paste it again, or press Enter for a new one.");
  }
}

// The hosts for a first install under a zone, asked once (issue #382's
// rules: never the zone itself or www, the same checks as deploy.local.json).
export async function chooseHosts(io: SetupIo, zones: string[]): Promise<LocalConfig> {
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
  const tree = treeWarning(io);
  if (tree) io.log(tree);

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

    // 2. The hosts, the Worker name and email, first run only.
    if (!local.appDomain) {
      const z = await io.api(`/zones?account.id=${accountId}&status=active&per_page=50`, auth);
      if (!z.success) stop("could not list the domains on this Cloudflare account.");
      const zones = ((z.result as { name: string }[]) ?? []).map((r) => r.name).sort();
      const sub = zones.length ? null : (((await io.api(`/accounts/${accountId}/workers/subdomain`, auth)).result as { subdomain?: string } | undefined)?.subdomain ?? null);
      if (!zones.length && !sub) stop("this account has no domain and no workers.dev subdomain yet. Add a domain to Cloudflare, or open Workers & Pages in the dashboard once to pick a workers.dev subdomain, then run npm run setup again.");
      const name = async (suggestion: string | null) => {
        if (local.instance) return local.instance;
        // Every page of the account's Workers (GET .../workers/workers);
        // anything but a list stops, as a name not seen would pass as free.
        const workers: string[] = [];
        // Without total_pages, a full page means there may be another.
        for (let page = 1; ; page++) {
          const w = await io.api(`/accounts/${accountId}/workers/workers?per_page=${WORKERS_PAGE}&page=${page}`, auth);
          if (!w.success || !Array.isArray(w.result)) stop("could not list the Workers on this Cloudflare account, so the name could not be checked.");
          const list = w.result as { name?: string }[];
          workers.push(...list.map((x) => String(x.name)));
          const total = w.result_info?.total_pages;
          if (total !== undefined ? page >= total : list.length < WORKERS_PAGE) break;
        }
        return chooseInstance(io, workers, suggestion);
      };
      let hosts: LocalConfig;
      let instance: string;
      if (zones.length) {
        hosts = await chooseHosts(io, zones);
        instance = await name(suggestInstance(hosts.appDomain!));
      } else {
        instance = await name(APP_LABEL);
        hosts = { appDomain: `${instance}.${sub}.workers.dev` };
        io.log(`No domain on this account: installing at ${hosts.appDomain}. Public pages need a domain of your own; add one to Cloudflare later and put it in ${LOCAL_CONFIG}.`);
      }
      const email = local.email ?? /^y(es)?$/i.test((await io.ask("Send email through Cloudflare Email Service (needs Email Routing on; docs/deploy.md section 5, step 10)? [y/N] ")).trim());
      const next: LocalConfig = { instance, ...hosts, email, ...local };
      const { problems } = checkLocalConfig(next);
      if (problems.length) stop(problems.join("\n  "));
      writeFileSync(io.localPath, JSON.stringify(next, null, 2) + "\n");
      io.log(`Wrote ${LOCAL_CONFIG}.`);
      local = next;
    }
  }

  const instance = local.instance ?? DEFAULT_INSTANCE;
  const workersDev = WORKERS_DEV.test(local.appDomain!);
  const newWorker = instance !== DEFAULT_INSTANCE;
  let setupToken = false; // set on this run

  // 3. Secrets: only the missing ones, never a replacement. Each is shown
  // once as soon as it is set, so a stop after it still leaves it shown.
  if (!opts.dryRun) {
    const missing = missingSecrets(io.wrangler(["secret", "list", "--format", "json", "--name", instance], { capture: true }), instance);
    if (!missing) stop(`could not list the secrets of the Worker "${instance}", so none was set. Check the login (npx wrangler whoami) and run npm run setup again.`);
    const values = new Map<string, { value: string; pasted: boolean }>();
    for (const name of missing) values.set(name, name === "VAULT_KEY" ? await chooseVaultKey(io) : { value: secretValue(name), pasted: false });
    const shown: string[] = [];
    if (missing.length) io.log("");
    for (const [name, { value, pasted }] of values) {
      if (io.wrangler(["secret", "put", name, "--name", instance], { input: value }).status !== 0) stop(`could not set ${name}.`);
      if (!pasted) {
        io.log(`${name}: ${value}`);
        shown.push(name);
      }
      if (name === "SETUP_TOKEN") setupToken = true;
    }
    if (shown.length) {
      const why: Record<string, string> = {
        SETUP_TOKEN: "SETUP_TOKEN creates the first Owner and recovers an Owner's sign-in.",
        VAULT_KEY: "VAULT_KEY moves this workspace to another install: paste it when that install's setup asks.",
      };
      io.log(`Save ${shown.length > 1 ? "these" : "it"} in your password manager now; ${shown.length > 1 ? "they are" : "it is"} not shown again. ${shown.map((n) => why[n]).join(" ")}`);
      io.log("To copy: select the text with the mouse (Git Bash copies what you select), or select it and press Ctrl+Insert. Ctrl+C does not stop setup here.");
      await io.ask("Saved? Press Enter to deploy. ", { pause: true });
    } else if (!missing.length) io.log("Secrets already set; kept.");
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

// One line, the terminal echoing. Closed after each answer, so Wrangler gets
// the terminal back.
async function readLine(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

// A terminal in raw mode: nothing echoed, and Ctrl+C arrives as a key, not
// as a signal (npm would stop setup on the signal). At the pause it says how
// to copy and waits on; anywhere else it stops setup.
function readRaw(question: string, opts: AskOptions): Promise<string> {
  const { stdin, stdout } = process;
  return new Promise((resolve, reject) => {
    let typed = "";
    const end = (then: () => void) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write("\n");
      then();
    };
    const onData = (chunk: Buffer) => {
      const r = typeKeys(typed, chunk.toString("utf8"));
      typed = r.typed;
      if (r.enter) end(() => resolve(typed));
      else if (r.ctrlC && opts.pause) stdout.write(`\nCtrl+C does not stop setup here. To copy, select the text with the mouse or press Ctrl+Insert.\n${question}`);
      else if (r.ctrlC) end(() => reject(new SetupError("you pressed Ctrl+C.")));
    };
    stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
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
    async ask(question, opts = {}) {
      if (!opts.hidden && !opts.pause) return readLine(question);
      if (process.stdin.isTTY) return readRaw(question, opts);
      // A pipe, as in Git Bash's own window (mintty): the terminal behind it
      // echoes and turns Ctrl+C into a signal, so ask it not to (stty on the
      // inherited stdin). npm would stop setup on that signal.
      const flags = opts.hidden ? ["echo"] : ["isig"];
      const stty = (on: boolean) => spawnSync("stty", flags.map((f) => (on ? f : `-${f}`)), { stdio: ["inherit", "ignore", "ignore"] }).status === 0;
      const set = stty(false);
      if (!set) console.log(opts.hidden ? "(This terminal cannot hide what you type: the key shows as you paste it.)" : "(In this terminal Ctrl+C stops setup: copy by selecting instead.)");
      // Echo and Ctrl+C come back however setup ends: an answer, an exit, or
      // a signal (a killed process cannot; docs/deploy.md says stty sane).
      const restore = () => {
        process.off("exit", restore);
        for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(sig, onSignal);
        stty(true);
      };
      const onSignal = (sig: NodeJS.Signals) => {
        restore();
        process.kill(process.pid, sig);
      };
      if (set) {
        process.once("exit", restore);
        for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(sig, onSignal);
      }
      try {
        return await readLine(question);
      } finally {
        if (set) {
          restore();
          if (opts.hidden) console.log("");
        }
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
    git(argv) {
      const r = spawnSync("git", argv, { cwd: ROOT, encoding: "utf8", stdio: "pipe" });
      return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    },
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
