// Issues #384 and #398: `npm run setup` (scripts/setup.ts), driven through a
// fake Wrangler, Cloudflare API, terminal and deploy. Nothing here reaches
// Cloudflare: the zone suggestion (never the zone itself or www), the Worker
// name (suggested from the host, never one the account has), the vault key
// (pasted or new, shown once), the email switch, the deploy.local.json
// written, and a re-run that asks nothing, keeps the file and never sets a
// secret.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { checkLocalConfig } from "./predeploy-check.ts";
import { checkHosts, isVaultKey, missingSecrets, setup, SetupError, suggestHosts, suggestInstance, typeKeys, type ApiAnswer, type AskOptions, type SetupIo, type WranglerResult } from "./setup.ts";

const dir = mkdtempSync(join(tmpdir(), "opensignoff-setup-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;

type Fake = {
  io: SetupIo;
  calls: string[][];
  inputs: Record<string, string>;
  asked: string[];
  askedWith: (AskOptions | undefined)[];
  logs: string[];
  deploys: unknown[];
  path: string;
};

// A fake world. `secrets`: the Worker's secret names, or "absent" (no
// Worker yet), or "error" (the list fails some other way). `workers`: the
// account's Worker names, or "error". The pause to save the secrets answers
// itself.
function fake(o: { file?: unknown; loggedIn?: boolean; zones?: string[]; subdomain?: string | null; secrets?: string[] | "absent" | "error"; answers?: string[]; r2?: ApiAnswer; accounts?: number; inUse?: string[]; workers?: string[] | "error"; noTotalPages?: boolean; tree?: { tag?: boolean; changed?: string; broken?: boolean } } = {}): Fake {
  const path = join(dir, `deploy-${n++}.local.json`);
  if (o.file !== undefined) writeFileSync(path, JSON.stringify(o.file));
  const calls: string[][] = [];
  const inputs: Record<string, string> = {};
  const asked: string[] = [];
  const askedWith: (AskOptions | undefined)[] = [];
  const logs: string[] = [];
  const deploys: unknown[] = [];
  const answers = [...(o.answers ?? [])];
  let loggedIn = o.loggedIn ?? true;
  const accounts = Array.from({ length: o.accounts ?? 1 }, (_, i) => ({ id: `acc${i + 1}`, name: `Account ${i + 1}` }));
  const io: SetupIo = {
    wrangler(argv, opts = {}): WranglerResult {
      calls.push(argv);
      const cmd = argv.slice(0, 2).join(" ");
      if (cmd === "whoami --json") return loggedIn ? { status: 0, stdout: JSON.stringify({ loggedIn: true, accounts }), stderr: "" } : { status: 1, stdout: '{"loggedIn":false}', stderr: "" };
      if (argv[0] === "login") {
        loggedIn = true;
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd === "auth token") return { status: 0, stdout: JSON.stringify({ type: "oauth", token: "placeholder" }), stderr: "" };
      if (cmd === "secret list") {
        const s = o.secrets ?? "absent";
        if (s === "absent") return { status: 1, stdout: "", stderr: `X [ERROR] Worker "${argv[argv.indexOf("--name") + 1]}" not found.\n\nIf this is a new Worker, run \`wrangler deploy\` first to create it.` };
        if (s === "error") return { status: 1, stdout: "", stderr: "X [ERROR] A request to the Cloudflare API failed. [code: 10000]" };
        // A warning on stderr after the JSON must not spoil the list.
        return { status: 0, stdout: JSON.stringify(s.map((name) => ({ name, type: "secret_text" }))), stderr: "▲ [WARNING] something {odd}" };
      }
      if (cmd === "secret put") {
        inputs[argv[2]] = opts.input ?? "";
        return { status: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected wrangler ${argv.join(" ")}`);
    },
    async api(path) {
      if (path.includes("/r2/buckets")) return o.r2 ?? { success: true, result: [] };
      if (path.startsWith("/zones?")) return { success: true, result: (o.zones ?? []).map((name) => ({ name })) };
      if (path.includes("/workers/workers?")) {
        // Pages of per_page Workers; total_pages left out when asked.
        if (o.workers === "error") return { success: false, errors: [{ code: 10000, message: "Authentication error" }] };
        const all = o.workers ?? [];
        const q = new URLSearchParams(path.split("?")[1]);
        const [page, per] = [Number(q.get("page")), Number(q.get("per_page"))];
        const result = all.slice((page - 1) * per, page * per).map((name) => ({ id: `id-${name}`, name }));
        return { success: true, result, ...(o.noTotalPages ? {} : { result_info: { total_pages: Math.max(1, Math.ceil(all.length / per)) } }) };
      }
      if (path.endsWith("/workers/subdomain")) return o.subdomain ? { success: true, result: { subdomain: o.subdomain } } : { success: false, errors: [{ code: 10007, message: "not found" }] };
      throw new Error(`unexpected api ${path}`);
    },
    async ask(q, opts) {
      asked.push(q);
      askedWith.push(opts);
      if (opts?.pause) return "";
      const a = answers.shift();
      if (a === undefined) throw new Error(`unexpected question: ${q}`);
      return a;
    },
    log: (l) => logs.push(l),
    async deploy(args) {
      deploys.push(args);
    },
    async status(url) {
      if (url.endsWith("/api/me")) return url.includes("//go.") ? 404 : 401;
      if (url.endsWith("/spike/compile")) return 404;
      return 200;
    },
    hostInUse: async (h) => (o.inUse ?? []).includes(h),
    wait: async () => {},
    // A clean release tag unless `tree` says otherwise.
    git(argv) {
      if (o.tree?.broken) return { status: 128, stdout: "", stderr: "fatal: not a git repository" };
      if (argv[0] === "describe") return o.tree?.tag === false ? { status: 128, stdout: "", stderr: "fatal: no tag exactly matches" } : { status: 0, stdout: "v1.0.0\n", stderr: "" };
      if (argv[0] === "status") return { status: 0, stdout: o.tree?.changed ?? "", stderr: "" };
      throw new Error(`unexpected git ${argv.join(" ")}`);
    },
    env: {},
    localPath: path,
  };
  return { io, calls, inputs, asked, askedWith, logs, deploys, path };
}

// The first run's questions after the hosts: Worker name, email, vault key.
const KEY = Buffer.alloc(32, 7).toString("base64");
// A full first page of the account's Workers (100 a page).
const MANY = Array.from({ length: 100 }, (_, i) => `example-${i}`);
const isName = (q: string) => q.startsWith("Worker name");
const isVault = (q: string) => q.startsWith("Moving from another install?");
const isEmail = (q: string) => q.startsWith("Send email");
const isPause = (q: string) => q.startsWith("Saved?");
const puts = (f: Fake) => f.calls.filter((c) => c[0] === "secret" && c[1] === "put").map((c) => c[2]);

describe("the suggested hosts and Worker name", () => {
  test("are crm. and go. under the zone: never the zone itself or www, and they pass the deploy.local.json checks", () => {
    for (const zone of ["example.com", "example.co.uk", "shop.example.com"]) {
      const s = suggestHosts(zone);
      assert.deepEqual(s, { appDomain: `crm.${zone}`, publicDomain: `go.${zone}` });
      for (const h of Object.values(s)) {
        assert.notEqual(h, zone);
        assert.ok(!h.startsWith("www."));
      }
      assert.deepEqual(checkLocalConfig(s).problems, []);
    }
  });

  test("the name is the domain's first label, then the host's own, and always a valid instance (or none)", () => {
    assert.equal(suggestInstance("crm.example.com"), "example-crm");
    assert.equal(suggestInstance("crm.example.co.uk"), "example-crm");
    assert.equal(suggestInstance("app.shop.example.com"), "shop-app");
    assert.equal(suggestInstance("crm.1example.com"), "example-crm", "never starts with a digit");
    assert.equal(suggestInstance(`crm.${"a".repeat(60)}.com`), "a".repeat(40), "the 40-character cap");
    assert.equal(suggestInstance("1.2.example.com"), null);
    for (const h of ["crm.example.com", "app.shop.example.com"]) assert.deepEqual(checkLocalConfig({ instance: suggestInstance(h) }).problems, []);
  });
});

describe("npm run setup, first run", () => {
  test("one zone: asks hosts, name, email, vault key (hidden), then the pause; writes deploy.local.json once; sets both secrets through stdin and shows each once", async () => {
    const f = fake({ zones: ["example.com"], answers: ["", "", "", ""] });
    await setup(f.io);
    assert.equal(f.asked.length, 5);
    assert.match(f.asked[0], /crm\.example\.com.*go\.example\.com/);
    assert.ok(isName(f.asked[1]) && f.asked[1].includes("[example-crm]"), "the name, suggested from the host; Enter accepts");
    assert.ok(isEmail(f.asked[2]) && f.asked[2].includes("[y/N]"));
    assert.ok(isVault(f.asked[3]) && f.askedWith[3]?.hidden, "the vault key is read hidden");
    assert.ok(isPause(f.asked[4]) && f.askedWith[4]?.pause, "a pause to save the secrets before the deploy output");
    assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), { instance: "example-crm", appDomain: "crm.example.com", publicDomain: "go.example.com", email: false });
    assert.deepEqual(puts(f).sort(), ["SETUP_TOKEN", "VAULT_KEY"]);
    for (const c of f.calls.filter((c) => c[0] === "secret")) assert.equal(c[c.indexOf("--name") + 1], "example-crm", "the secrets go to the new name, never opensignoff");
    assert.ok(isVaultKey(f.inputs.VAULT_KEY), "a new key, base64 of 32 bytes");
    assert.ok(f.logs.includes("  A new vault key was made."), "Enter and a paste that did not land are told apart");
    assert.ok(f.inputs.SETUP_TOKEN.length >= 32);
    for (const c of f.calls) for (const v of Object.values(f.inputs)) assert.ok(!c.includes(v), "no secret value in argv");
    assert.deepEqual(f.logs.filter((l) => l.includes(f.inputs.SETUP_TOKEN)), [`SETUP_TOKEN: ${f.inputs.SETUP_TOKEN}`]);
    assert.deepEqual(f.logs.filter((l) => l.includes(f.inputs.VAULT_KEY)), [`VAULT_KEY: ${f.inputs.VAULT_KEY}`], "the vault key is shown once, to keep for a move");
    assert.ok(f.logs.some((l) => l.includes("Ctrl+Insert") && l.includes("Git Bash")), "says how to copy");
    assert.deepEqual(f.deploys, [{ workersDev: false, newWorker: true, dryRun: false, skipTests: true, buildOnly: true }]);
    assert.ok(f.logs.includes("Host checks passed."));
    assert.ok(f.logs.some((l) => l.includes("If you have not created the first Owner yet: https://crm.example.com/#/setup")));
    assert.equal(f.io.env.CLOUDFLARE_ACCOUNT_ID, "acc1");
  });

  test("a pasted vault key (moving from another install) is set as it is, after a wrong paste is asked again; email y is remembered", async () => {
    const f = fake({ zones: ["example.com"], answers: ["", "", "y", "not-a-key", ` ${KEY} `] });
    await setup(f.io);
    assert.equal(f.inputs.VAULT_KEY, KEY);
    assert.ok(f.logs.includes("  Using the pasted vault key."));
    assert.ok(f.logs.some((l) => l.includes("That is not a vault key")));
    assert.equal(f.asked.filter(isVault).length, 2);
    assert.deepEqual(f.logs.filter((l) => l.includes(KEY)), [], "a pasted key is never printed");
    assert.ok(f.logs.some((l) => l.startsWith("Save it ") && l.includes("SETUP_TOKEN creates") && !l.includes("VAULT_KEY")), "the save note names only what was shown");
    assert.equal(JSON.parse(readFileSync(f.path, "utf8")).email, true);
  });

  test("the name: a Worker the account has is never suggested or taken; an invalid name is asked again; a typed name wins", async () => {
    const f = fake({ zones: ["example.com"], workers: [...MANY, "opensignoff", "example-crm"], answers: ["", "", "Bad_Name", "opensignoff", "example-signoff", "", ""] });
    await setup(f.io);
    assert.ok(f.logs.includes("A Worker named example-crm already exists on this account."));
    assert.ok(!f.asked.some((q) => q.includes("[example-crm]")));
    assert.equal(f.asked.filter(isName).length, 4, "Enter with no suggestion asks again");
    assert.ok(f.logs.some((l) => l.includes("lower-case letters")));
    assert.ok(f.logs.some((l) => l.includes("A Worker named opensignoff already exists") && l.includes('"instance": "opensignoff"')));
    assert.equal(JSON.parse(readFileSync(f.path, "utf8")).instance, "example-signoff");
  });

  test("without total_pages, a full page of Workers means another page is read", async () => {
    const f = fake({ zones: ["example.com"], workers: [...MANY, "example-crm"], noTotalPages: true, answers: ["", "example-other", "", ""] });
    await setup(f.io);
    assert.ok(f.logs.includes("A Worker named example-crm already exists on this account."), "found on page 2");
    assert.equal(JSON.parse(readFileSync(f.path, "utf8")).instance, "example-other");
  });

  test("a Workers list that fails stops before the file is written or anything is set", async () => {
    const f = fake({ zones: ["example.com"], workers: "error", answers: [""] });
    await assert.rejects(setup(f.io), /could not list the Workers/);
    assert.equal(existsSync(f.path), false);
    assert.deepEqual(puts(f), []);
  });

  test("not logged in: runs wrangler login first", async () => {
    const f = fake({ loggedIn: false, zones: ["example.com"], answers: ["y", "", "", ""] });
    await setup(f.io);
    assert.deepEqual(f.calls.slice(0, 3).map((c) => c.join(" ")), ["whoami --json", "login", "whoami --json"]);
  });

  test("several zones: picks one by number; a declined suggestion takes typed hosts, re-asking until they pass (never the apex or www); the name follows the typed host", async () => {
    const f = fake({ zones: ["example.org", "example.com"], answers: ["2", "n", "example.com go.example.com", "www.example.com go.example.com", "app.example.com go.example.com", "", "", ""] });
    await setup(f.io);
    assert.match(f.asked[1], /crm\.example\.org/, "sorted: 2 is example.org");
    assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), { instance: "example-app", appDomain: "app.example.com", publicDomain: "go.example.com", email: false });
    assert.ok(f.logs.some((l) => /bare domain/.test(l)));
    assert.ok(f.logs.some((l) => /www host/.test(l)));
  });

  test("no zone: the name comes first and makes the workers.dev host; no workers.dev subdomain either stops before anything is asked or set", async () => {
    const f = fake({ zones: [], subdomain: "example-sub", answers: ["", "", ""] });
    await setup(f.io);
    assert.ok(isName(f.asked[0]) && f.asked[0].includes("[crm]"));
    assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), { instance: "crm", appDomain: "crm.example-sub.workers.dev", email: false });
    assert.equal((f.deploys[0] as { workersDev: boolean }).workersDev, true);

    const g = fake({ zones: [], subdomain: null });
    await assert.rejects(setup(g.io), SetupError);
    assert.deepEqual(g.asked, []);
    assert.equal(existsSync(g.path), false);
    assert.deepEqual(puts(g), []);
    assert.deepEqual(g.deploys, []);
  });

  test("a suggested host that already resolves is never offered: it is named, and typed hosts in use are refused too", async () => {
    const f = fake({ zones: ["example.com"], inUse: ["go.example.com", "app.example.com"], answers: ["app.example.com web.example.com", "crm.example.com web.example.com", "", "", ""] });
    await setup(f.io);
    assert.ok(!f.asked.some((q) => /OK\? \[Y\/n\]/.test(q)), "no Y/n for a suggestion in use");
    assert.ok(f.logs.includes("go.example.com already in use; choose other hosts."));
    assert.ok(f.logs.some((l) => l.includes("app.example.com already in use")));
    assert.ok(f.logs.some((l) => l.includes("wildcard DNS record") && l.includes("Ctrl+C")), "a way out when every host resolves");
    assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), { instance: "example-crm", appDomain: "crm.example.com", publicDomain: "web.example.com", email: false });
  });

  test("keys already in deploy.local.json win: an instance and email there are not asked; the instance's own Worker name for the secrets, and --new-worker", async () => {
    const f = fake({ file: { instance: "example-signoff", email: true }, zones: ["example.com"], answers: ["", ""] });
    await setup(f.io);
    assert.ok(!f.asked.some((q) => isName(q) || isEmail(q)));
    assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), { instance: "example-signoff", appDomain: "crm.example.com", publicDomain: "go.example.com", email: true });
    for (const c of f.calls.filter((c) => c[0] === "secret")) assert.equal(c[c.indexOf("--name") + 1], "example-signoff");
    assert.equal((f.deploys[0] as { newWorker: boolean }).newWorker, true);
  });

  test("R2 not enabled stops with the way to enable it", async () => {
    const f = fake({ zones: ["example.com"], r2: { success: false, errors: [{ code: 10042, message: "Please enable R2 through the Cloudflare Dashboard." }] } });
    await assert.rejects(setup(f.io), /R2 is not enabled/);
    assert.deepEqual(f.deploys, []);
  });
});

describe("npm run setup, re-run", () => {
  test("asks nothing, leaves deploy.local.json byte for byte, sets no secret and deploys", async () => {
    for (const file of [{ appDomain: "crm.example.com", publicDomain: "go.example.com" }, { instance: "example-crm", appDomain: "crm.example.com", publicDomain: "go.example.com", email: true }]) {
      const f = fake({ file, secrets: ["SETUP_TOKEN", "VAULT_KEY"] });
      const before = readFileSync(f.path);
      await setup(f.io);
      assert.equal(f.asked.length, 0);
      assert.ok(readFileSync(f.path).equals(before));
      assert.deepEqual(puts(f), []);
      assert.ok(!f.calls.some((c) => c[0] === "login"));
      assert.equal(f.deploys.length, 1);
      assert.equal((f.deploys[0] as { newWorker: boolean }).newWorker, "instance" in file, "a file with hosts and no instance stays opensignoff");
      assert.ok(f.logs.some((l) => /kept/.test(l)));
      assert.ok(f.logs.some((l) => l.includes("If you have not created the first Owner yet: https://crm.example.com/#/setup")), "the setup link on every run");
    }
  });

  // Issue #428: setup deploys untested, so a checkout that is not a release
  // tag as tagged gets a warning (and still deploys); a clean tag gets none.
  test("warns when the checkout is not a clean release tag, and says to back up and run npm ci; a clean tag gets no warning", async () => {
    const file = { appDomain: "crm.example.com", publicDomain: "go.example.com" };
    const warned = (f: Fake) => f.logs.filter((l) => l.startsWith("Warning:"));
    const clean = fake({ file, secrets: ["SETUP_TOKEN", "VAULT_KEY"] });
    await setup(clean.io);
    assert.deepEqual(warned(clean), []);
    for (const [tree, words] of [
      [{ tag: false }, /is not a release tag\./],
      [{ changed: " M worker/kernel/api.ts\n" }, /has changed files\./],
      [{ tag: false, changed: " M package.json\n" }, /is not a release tag and has changed files\./],
      [{ broken: true }, /could not check the checkout/],
    ] as const) {
      const f = fake({ file, secrets: ["SETUP_TOKEN", "VAULT_KEY"], tree });
      await setup(f.io);
      const w = warned(f);
      assert.equal(w.length, 1, JSON.stringify(f.logs));
      assert.match(w[0], words);
      if (!("broken" in tree)) assert.match(w[0], /back up first \(Settings, Backups\), then: git fetch --tags && git checkout <newer tag> && npm ci && npm run setup/);
      assert.equal(f.deploys.length, 1, "a warning only");
    }
  });

  test("only a missing secret is set; the other is never replaced", async () => {
    const f = fake({ file: { appDomain: "crm.example.com", publicDomain: "go.example.com" }, secrets: ["VAULT_KEY"] });
    await setup(f.io);
    assert.deepEqual(puts(f), ["SETUP_TOKEN"]);
    assert.ok(!f.asked.some(isVault), "no vault key question when it is set");
  });

  test("a missing VAULT_KEY alone is still asked for, shown once, with the pause", async () => {
    const f = fake({ file: { appDomain: "crm.example.com", publicDomain: "go.example.com" }, secrets: ["SETUP_TOKEN"], answers: [""] });
    await setup(f.io);
    assert.deepEqual(puts(f), ["VAULT_KEY"]);
    assert.ok(isVault(f.asked[0]) && isPause(f.asked[1]));
    assert.equal(f.logs.filter((l) => l.includes(f.inputs.VAULT_KEY)).length, 1);
  });

  test("a secret list that fails for another reason stops before any secret is set or anything is deployed", async () => {
    const f = fake({ file: { appDomain: "crm.example.com", publicDomain: "go.example.com" }, secrets: "error" });
    await assert.rejects(setup(f.io), /could not list the secrets/);
    assert.deepEqual(puts(f), []);
    assert.deepEqual(f.deploys, []);
  });

  test("missingSecrets: a list, Worker not found for this name, anything else is no answer", () => {
    assert.deepEqual(missingSecrets({ status: 0, stdout: '[{"name":"VAULT_KEY"}]', stderr: "▲ [WARNING] a note {x}" }, "opensignoff"), ["SETUP_TOKEN"]);
    assert.deepEqual(missingSecrets({ status: 1, stdout: "", stderr: 'Worker "opensignoff" not found.' }, "opensignoff"), ["VAULT_KEY", "SETUP_TOKEN"]);
    assert.equal(missingSecrets({ status: 1, stdout: "", stderr: 'Worker "other" not found.' }, "opensignoff"), null);
    assert.equal(missingSecrets({ status: 0, stdout: "not json", stderr: "" }, "opensignoff"), null);
    assert.equal(missingSecrets({ status: 1, stdout: "", stderr: "Authentication error [code: 10000]" }, "opensignoff"), null);
  });
});

describe("the host checks", () => {
  test("retry while a certificate is issued, then pass; a host that never answers right is named", async () => {
    const f = fake();
    let calls = 0;
    f.io.status = async (url) => {
      calls++;
      if (calls <= 4) throw new Error("certificate not ready");
      return url.endsWith("/api/me") ? (url.includes("//go.") ? 404 : 401) : url.endsWith("/spike/compile") ? 404 : 200;
    };
    assert.equal(await checkHosts(f.io, { appDomain: "crm.example.com", publicDomain: "go.example.com" }), true);
    assert.equal(calls, 8);

    const g = fake();
    g.io.status = async (url) => (url.includes("//go.") ? 200 : url.endsWith("/api/me") ? 401 : url.endsWith("/spike/compile") ? 404 : 200);
    assert.equal(await checkHosts(g.io, { appDomain: "crm.example.com", publicDomain: "go.example.com" }, 2), false);
    assert.ok(g.logs.some((l) => l.includes("https://go.example.com/api/me answered 200, expected 404")));
  });
});

describe("typing with no echo", () => {
  test("reads up to Enter or Ctrl+C; backspace removes one character; other control keys are ignored", () => {
    assert.deepEqual(typeKeys("", "abc"), { typed: "abc" });
    assert.deepEqual(typeKeys("ab", "c\x7fd\r"), { typed: "abd", enter: true });
    assert.deepEqual(typeKeys("", "x\by\x1b\n"), { typed: "y", enter: true });
    assert.deepEqual(typeKeys("abc", "\x03rest"), { typed: "abc", ctrlC: true });
    assert.deepEqual(typeKeys("", `\x1b[200~${KEY}\x1b[201~\r`), { typed: KEY, enter: true }, "bracketed-paste markers are dropped");
  });

  test("a vault key is base64 of 32 bytes, as the kernel reads it", () => {
    assert.ok(isVaultKey(KEY));
    assert.ok(!isVaultKey(Buffer.alloc(31).toString("base64")));
    assert.ok(!isVaultKey(KEY.slice(0, -1)));
    assert.ok(!isVaultKey("not-a-key"));
  });
});

describe("npm run setup -- --dry-run", () => {
  test("makes no Cloudflare call and needs deploy.local.json", async () => {
    const f = fake({ file: { appDomain: "crm.example.com", publicDomain: "go.example.com" } });
    await setup(f.io, { dryRun: true });
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.deploys, [{ workersDev: false, newWorker: false, dryRun: true, skipTests: true, buildOnly: true }]);
    await assert.rejects(setup(fake().io, { dryRun: true }), /needs deploy\.local\.json/);
  });
});
