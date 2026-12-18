// Issue #384: `npm run setup` (scripts/setup.ts), driven through a fake
// Wrangler, Cloudflare API, terminal and deploy. Nothing here reaches
// Cloudflare: the zone suggestion (never the zone itself or www), the
// deploy.local.json written, and a re-run that asks nothing, keeps the file
// and never sets a secret.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { checkLocalConfig } from "./predeploy-check.ts";
import { checkHosts, missingSecrets, setup, SetupError, suggestHosts, type ApiAnswer, type SetupIo, type WranglerResult } from "./setup.ts";

const dir = mkdtempSync(join(tmpdir(), "opensignoff-setup-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;

type Fake = {
  io: SetupIo;
  calls: string[][];
  inputs: Record<string, string>;
  asked: string[];
  logs: string[];
  deploys: unknown[];
  path: string;
};

// A fake world. `secrets`: the Worker's secret names, or "absent" (no
// Worker yet), or "error" (the list fails some other way).
function fake(o: { file?: unknown; loggedIn?: boolean; zones?: string[]; subdomain?: string | null; secrets?: string[] | "absent" | "error"; answers?: string[]; r2?: ApiAnswer; accounts?: number; inUse?: string[] } = {}): Fake {
  const path = join(dir, `deploy-${n++}.local.json`);
  if (o.file !== undefined) writeFileSync(path, JSON.stringify(o.file));
  const calls: string[][] = [];
  const inputs: Record<string, string> = {};
  const asked: string[] = [];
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
      if (path.endsWith("/workers/subdomain")) return o.subdomain ? { success: true, result: { subdomain: o.subdomain } } : { success: false, errors: [{ code: 10007, message: "not found" }] };
      throw new Error(`unexpected api ${path}`);
    },
    async ask(q) {
      asked.push(q);
      if (q.startsWith("Saved it?")) return "";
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
    env: {},
    localPath: path,
  };
  return { io, calls, inputs, asked, logs, deploys, path };
}

const puts = (f: Fake) => f.calls.filter((c) => c[0] === "secret" && c[1] === "put").map((c) => c[2]);

describe("the suggested hosts", () => {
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
});

describe("npm run setup, first run", () => {
  test("one zone: confirms the suggestion, writes deploy.local.json, sets both secrets through stdin, prints SETUP_TOKEN once, deploys with the build only", async () => {
    const f = fake({ zones: ["example.com"], answers: [""] });
    await setup(f.io);
    assert.equal(f.asked.length, 2);
    assert.match(f.asked[0], /crm\.example\.com.*go\.example\.com/);
    assert.match(f.asked[1], /^Saved it\?/, "a pause to save SETUP_TOKEN before the deploy output");
    assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), { appDomain: "crm.example.com", publicDomain: "go.example.com" });
    assert.deepEqual(puts(f).sort(), ["SETUP_TOKEN", "VAULT_KEY"]);
    assert.equal(Buffer.from(f.inputs.VAULT_KEY, "base64").length, 32);
    assert.ok(f.inputs.SETUP_TOKEN.length >= 32);
    for (const c of f.calls) for (const v of Object.values(f.inputs)) assert.ok(!c.includes(v), "no secret value in argv");
    assert.equal(f.logs.filter((l) => l.includes(f.inputs.SETUP_TOKEN)).length, 1);
    assert.ok(!f.logs.some((l) => l.includes(f.inputs.VAULT_KEY)), "VAULT_KEY is never shown");
    assert.deepEqual(f.deploys, [{ workersDev: false, newWorker: false, dryRun: false, skipTests: true, buildOnly: true }]);
    assert.ok(f.logs.includes("Host checks passed."));
    assert.ok(f.logs.some((l) => l.includes("If you have not created the first Owner yet: https://crm.example.com/#/setup")));
    assert.equal(f.io.env.CLOUDFLARE_ACCOUNT_ID, "acc1");
  });

  test("not logged in: runs wrangler login first", async () => {
    const f = fake({ loggedIn: false, zones: ["example.com"], answers: ["y"] });
    await setup(f.io);
    assert.deepEqual(f.calls.slice(0, 3).map((c) => c.join(" ")), ["whoami --json", "login", "whoami --json"]);
  });

  test("several zones: picks one by number; a declined suggestion takes typed hosts, re-asking until they pass (never the apex or www)", async () => {
    const f = fake({ zones: ["example.org", "example.com"], answers: ["2", "n", "example.com go.example.com", "www.example.com go.example.com", "app.example.com go.example.com"] });
    await setup(f.io);
    assert.match(f.asked[1], /crm\.example\.org/, "sorted: 2 is example.org");
    assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), { appDomain: "app.example.com", publicDomain: "go.example.com" });
    assert.ok(f.logs.some((l) => /bare domain/.test(l)));
    assert.ok(f.logs.some((l) => /www host/.test(l)));
  });

  test("no zone: the Worker's workers.dev host, deployed with --workers-dev; no workers.dev subdomain either stops before anything is set", async () => {
    const f = fake({ zones: [], subdomain: "example-sub" });
    await setup(f.io);
    assert.deepEqual(f.asked.filter((q) => !q.startsWith("Saved it?")), []);
    assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), { appDomain: "opensignoff.example-sub.workers.dev" });
    assert.equal((f.deploys[0] as { workersDev: boolean }).workersDev, true);

    const g = fake({ zones: [], subdomain: null });
    await assert.rejects(setup(g.io), SetupError);
    assert.equal(existsSync(g.path), false);
    assert.deepEqual(puts(g), []);
    assert.deepEqual(g.deploys, []);
  });

  test("a suggested host that already resolves is never offered: it is named, and typed hosts in use are refused too", async () => {
    const f = fake({ zones: ["example.com"], inUse: ["go.example.com", "app.example.com"], answers: ["app.example.com web.example.com", "crm.example.com web.example.com"] });
    await setup(f.io);
    assert.ok(!f.asked.some((q) => /OK\? \[Y\/n\]/.test(q)), "no Y/n for a suggestion in use");
    assert.ok(f.logs.includes("go.example.com already in use; choose other hosts."));
    assert.ok(f.logs.some((l) => l.includes("app.example.com already in use")));
    assert.ok(f.logs.some((l) => l.includes("wildcard DNS record") && l.includes("Ctrl+C")), "a way out when every host resolves");
    assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), { appDomain: "crm.example.com", publicDomain: "web.example.com" });
  });

  test("an instance in deploy.local.json: its own Worker name for the secrets, and --new-worker", async () => {
    const f = fake({ file: { instance: "example-signoff" }, zones: ["example.com"], answers: [""] });
    await setup(f.io);
    assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), { instance: "example-signoff", appDomain: "crm.example.com", publicDomain: "go.example.com" });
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
    const file = { appDomain: "crm.example.com", publicDomain: "go.example.com" };
    const f = fake({ file, secrets: ["SETUP_TOKEN", "VAULT_KEY"] });
    const before = readFileSync(f.path);
    await setup(f.io);
    assert.equal(f.asked.length, 0);
    assert.ok(readFileSync(f.path).equals(before));
    assert.deepEqual(puts(f), []);
    assert.ok(!f.calls.some((c) => c[0] === "login"));
    assert.equal(f.deploys.length, 1);
    assert.ok(f.logs.some((l) => /kept/.test(l)));
    assert.ok(f.logs.some((l) => l.includes("If you have not created the first Owner yet: https://crm.example.com/#/setup")), "the setup link on every run");
  });

  test("only a missing secret is set; the other is never replaced", async () => {
    const f = fake({ file: { appDomain: "crm.example.com", publicDomain: "go.example.com" }, secrets: ["VAULT_KEY"] });
    await setup(f.io);
    assert.deepEqual(puts(f), ["SETUP_TOKEN"]);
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

describe("npm run setup -- --dry-run", () => {
  test("makes no Cloudflare call and needs deploy.local.json", async () => {
    const f = fake({ file: { appDomain: "crm.example.com", publicDomain: "go.example.com" } });
    await setup(f.io, { dryRun: true });
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.deploys, [{ workersDev: false, newWorker: false, dryRun: true, skipTests: true, buildOnly: true }]);
    await assert.rejects(setup(fake().io, { dryRun: true }), /needs deploy\.local\.json/);
  });
});
