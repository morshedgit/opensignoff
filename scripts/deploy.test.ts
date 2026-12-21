// Issue #17: the contract digest shared by the shell and the kernel, and the
// deploy path's checks (docs/deploy.md). Part of `npm test`, which builds the
// shell first, so dist/ is current here.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { CONTRACT_DIGEST, CONTRACT_HEADER } from "../contract/digest.ts";
import { ApprovalInbox } from "../src/shell/approvals.ts";
import { httpClient } from "../src/shell/client.ts";
import { contractMismatch } from "../src/shell/contract-check.ts";
import { findAll, textContent, type VNode } from "../src/shell/vdom.ts";
import { createFakeKernel } from "./fixtures/fake-kernel.ts";
import { committedDigest, contractDigest, digestModule, GENERATED } from "./gen-contract-digest.ts";
import { DEPLOY_CONFIG, parseDeployArgs, wranglerDeployArgs } from "./deploy.ts";
import { accountClashProblems, committedConfigProblems, configProblems, DEFAULT_NAMES, deployConfig, detectedSiteOrigins, digestProblems, environmentProblems, instanceNames, instanceRateLimitBase, LOCAL_CONFIG, localConfigProblems, localFileGitProblems, KV_LOOKUP_PROBLEM, oauthKvTitle, parseWranglerList, readLocalConfig, readWranglerConfig, ROOT, secretProblems, TEST_ONLY, withOauthKv, type AccountResources } from "./predeploy-check.ts";
import { startKernel, type Started } from "./harness.ts";

const OTHER = "0".repeat(64);
const buttons = (n: VNode) => findAll(n, (e) => e.tag === "button").map((b) => b.attrs.value);
const cards = (n: VNode) => findAll(n, (e) => e.tag === "article");

// A fake kernel whose answers carry `digest` in the contract header (null:
// no header), counting the decisions that reach it.
async function inboxWithKernelDigest(digest: string | null) {
  const kernel = await createFakeKernel();
  const decisions: string[] = [];
  const client = httpClient("http://kernel.test/api", async (input, init) => {
    if (init?.method === "POST" && input.includes("/decision")) decisions.push(input);
    const res = await kernel.fetch(input, init);
    const headers = new Headers(res.headers);
    if (digest === null) headers.delete(CONTRACT_HEADER);
    else headers.set(CONTRACT_HEADER, digest);
    return new Response(await res.text(), { status: res.status, headers });
  });
  const inbox = new ApprovalInbox({ client, onChange() {} });
  // Each card is built when its line is opened (issue #331): open them all.
  for (const a of findAll(await inbox.render(), (e) => e.tag === "article" && /^approval-/.test(e.attrs.id ?? ""))) inbox.openLine(String(a.attrs.id).slice("approval-".length));
  return { inbox, decisions, view: await inbox.render() };
}

describe("contract digest", () => {
  test("contract/digest.ts is up to date with contract/v0 (run npm run build after changing the contract)", () => {
    assert.equal(committedDigest(), contractDigest());
    assert.equal(CONTRACT_DIGEST, contractDigest());
    assert.equal(readFileSync(join(ROOT, GENERATED), "utf8").replace(/\r\n/g, "\n"), digestModule());
  });

  test("the digest covers consent text and requiresApproval, and ignores line endings", () => {
    const dir = mkdtempSync(join(tmpdir(), "osdigest-"));
    try {
      cpSync(join(ROOT, "contract", "v0"), dir, { recursive: true });
      const base = contractDigest(dir);
      assert.equal(base, contractDigest());
      const scopesPath = join(dir, "scopes.json");
      const scopes = readFileSync(scopesPath, "utf8");
      writeFileSync(scopesPath, scopes.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n"));
      assert.equal(contractDigest(dir), base, "CRLF and LF give the same digest");
      const parsed = JSON.parse(scopes);
      const list = Array.isArray(parsed) ? parsed : parsed.scopes;
      list[0].consent += " ";
      writeFileSync(scopesPath, JSON.stringify(parsed, null, 2));
      const consentChanged = contractDigest(dir);
      assert.notEqual(consentChanged, base);
      const flag = list.find((s: { requiresApproval?: boolean }) => typeof s.requiresApproval === "boolean");
      flag.requiresApproval = !flag.requiresApproval;
      writeFileSync(scopesPath, JSON.stringify(parsed, null, 2));
      assert.notEqual(contractDigest(dir), consentChanged);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the built shell embeds the digest", () => {
    assert.deepEqual(digestProblems(), []);
  });

  test("contractMismatch: equal digests pass; a different or missing one is explained", () => {
    assert.equal(contractMismatch(CONTRACT_DIGEST), null);
    assert.match(contractMismatch(OTHER)!, new RegExp(`different version of the plugin contract \\(${CONTRACT_DIGEST.slice(0, 12)}\\) than the server runs \\(${OTHER.slice(0, 12)}\\)`));
    assert.match(contractMismatch(null)!, /did not say which version of the plugin contract/);
    assert.match(contractMismatch("")!, /did not say/);
  });
});

describe("the shell offers Approve only when the kernel runs the same contract", () => {
  test("same digest: Approve is offered (control)", async () => {
    const { view } = await inboxWithKernelDigest(CONTRACT_DIGEST);
    assert.ok(cards(view).length > 0);
    assert.ok(buttons(view).includes("approve"));
    assert.doesNotMatch(textContent(view), /version of the plugin contract/);
  });

  for (const [label, digest] of [["a different digest", OTHER], ["no digest", null]] as const) {
    test(`${label}: no Approve on any card, the reason is shown, and a forged approve never reaches the kernel`, async () => {
      const { inbox, view, decisions } = await inboxWithKernelDigest(digest);
      const all = cards(view);
      assert.ok(all.length >= 3);
      assert.ok(!buttons(view).includes("approve"), "no Approve button anywhere");
      const reason = digest === null ? /did not say which version of the plugin contract/ : /built for a different version of the plugin contract/;
      for (const card of all) {
        assert.match(textContent(card), /Approve is not offered because:/);
        assert.match(textContent(card), reason);
        assert.deepEqual(buttons(card), ["request_changes", "reject"]);
      }
      assert.match(textContent(findAll(view, (e) => e.attrs.role === "alert")[0]), reason);
      const id = String(all[0].attrs.id).replace(/^approval-/, "");
      await inbox.decide(id, { decision: "approve", comment: "" });
      assert.deepEqual(decisions, [], "the approve was refused in the shell");
      const again = await inbox.render();
      assert.match(textContent(again), reason);
      // Reject still works.
      await inbox.decide(id, { decision: "reject", comment: "" });
      assert.equal(decisions.length, 1);
    });
  }

  test("the client sends its own digest with every request", async () => {
    const seen: (string | null)[] = [];
    const client = httpClient("http://k/api", async (_input, init) => {
      seen.push(new Headers(init?.headers).get(CONTRACT_HEADER));
      return Response.json({ approvals: [] }, { headers: { [CONTRACT_HEADER]: OTHER } });
    });
    await client.listApprovals();
    assert.deepEqual(seen, [CONTRACT_DIGEST]);
    assert.equal(client.kernelContract(), OTHER);
  });
});

describe("the kernel sends its digest and refuses a stale shell's decisions", () => {
  let k: Started;
  before(async () => {
    k = await startKernel({ spikeRoutes: false, fakeCore: false });
  });
  after(async () => {
    await k?.stop();
  });

  const origin = () => new URL(k.url).origin;

  test("every /api answer carries the digest, including refusals", async () => {
    const list = await k.request("GET", "/api/approvals");
    assert.equal(list.status, 401);
    assert.equal(list.headers.get(CONTRACT_HEADER), CONTRACT_DIGEST);
    const csrf = await k.request("POST", "/api/login", { body: {}, headers: { "content-type": "application/json" } });
    assert.equal(csrf.status, 403);
    assert.equal(csrf.headers.get(CONTRACT_HEADER), CONTRACT_DIGEST);
  });

  test("a state-changing request naming another digest is refused with 409 contract.mismatch; the same digest or none passes", async () => {
    const send = (digest?: string) =>
      k.request("POST", "/api/login", {
        body: { email: "nobody@example.test", password: "wrong password here" },
        headers: { "content-type": "application/json", origin: origin(), ...(digest ? { [CONTRACT_HEADER]: digest } : {}) },
      });
    const stale = await send(OTHER);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, "contract.mismatch");
    assert.equal((await send(CONTRACT_DIGEST)).status, 401);
    assert.equal((await send()).status, 401);
  });
});

describe("pre-deploy checks", () => {
  test("wrangler.jsonc passes as committed, and keeps workers_dev and preview_urls false", async () => {
    const raw = await readWranglerConfig();
    assert.deepEqual(configProblems(raw), []);
    assert.equal(raw.workers_dev, false);
    assert.equal(raw.preview_urls, false);
    assert.deepEqual(configProblems(deployConfig(raw, { workersDev: true }), { workersDev: true }), []);
  });

  test("the form endpoint's rate limiting bindings reach the generated deploy config (#78)", async () => {
    const raw = await readWranglerConfig();
    const expected = [
      { name: "FORM_CLIENT_GATE", namespace_id: "7801", simple: { limit: 10, period: 60 } },
      { name: "FORM_GATE", namespace_id: "7802", simple: { limit: 60, period: 60 } },
      { name: "INBOUND_GATE", namespace_id: "7803", simple: { limit: 120, period: 60 } },
      { name: "OAUTH_GATE", namespace_id: "7804", simple: { limit: 30, period: 60 } },
    ];
    assert.deepEqual(raw.ratelimits, expected);
    assert.deepEqual(deployConfig(raw, {}, { appDomain: "crm.example.com", publicDomain: "go.example.com" }).ratelimits, expected);
    assert.deepEqual(deployConfig(raw, { workersDev: true }).ratelimits, expected);
  });

  test("the test-only list is pinned and matches every test switch in KernelEnv", () => {
    const pinned = ["SPIKE_ROUTES", "FAKE_CORE_ON", "TEST_TIME_SCALE", "TEST_HTTP_ORIGINS", "TEST_EMIT_LIMIT", "TEST_CALL_LIMIT_MS", "TEST_GATEWAY_TIMEOUT_MS", "TEST_FORM_LIMITS", "TEST_INBOUND_LIMITS", "TEST_BACKUP_PART_BYTES", "TEST_APPROVALS_LIST_LIMIT", "TEST_RESTORE_WAIT_MS"];
    assert.deepEqual([...TEST_ONLY].sort(), [...pinned].sort());
    const env = readFileSync(join(ROOT, "worker", "kernel", "env.ts"), "utf8");
    const declared = [...env.matchAll(/^\s+(SPIKE_ROUTES|FAKE_CORE_ON|TEST_[A-Z_]+)\?:/gm)].map((m) => m[1]);
    assert.deepEqual([...declared].sort(), [...pinned].sort(), "a test switch in worker/kernel/env.ts is missing from TEST_ONLY");
  });

  test("keep_vars, an env section and CLOUDFLARE_ENV are refused", async () => {
    const raw = await readWranglerConfig();
    assert.match(configProblems({ ...raw, keep_vars: true }).join(" | "), /keep_vars must be absent or false/);
    assert.deepEqual(configProblems({ ...raw, keep_vars: false }), []);
    assert.match(configProblems({ ...raw, env: { staging: { workers_dev: true } } }).join(" | "), /env section/);
    assert.match(configProblems(deployConfig({ ...raw, env: {} }, { workersDev: true }), { workersDev: true }).join(" | "), /env section/);
    assert.match(environmentProblems({ CLOUDFLARE_ENV: "staging" }).join(" | "), /CLOUDFLARE_ENV is set/);
    assert.deepEqual(environmentProblems({}), []);
  });

  for (const name of TEST_ONLY) {
    test(`${name} anywhere in the config is refused`, async () => {
      const raw = await readWranglerConfig();
      for (const bad of [
        { ...raw, vars: { [name]: "1" } },
        { ...raw, define: { [name]: '"1"' } },
        { ...raw, env: { staging: { vars: { [name]: "1" } } } },
        { ...raw, vars: { NOTE: `set ${name} later` } },
      ]) {
        const problems = configProblems(bad);
        assert.ok(problems.some((p) => p.includes(name)), JSON.stringify(problems));
        assert.ok(configProblems(deployConfig(bad, { workersDev: true }), { workersDev: true }).some((p) => p.includes(name)), "also with --workers-dev");
      }
    });
  }

  test("workers_dev on needs the explicit flag; preview_urls must be false; both secrets must be required", async () => {
    const raw = await readWranglerConfig();
    assert.match(configProblems({ ...raw, workers_dev: true }).join("\n"), /workers_dev must be false/);
    const noKey = { ...raw };
    delete noKey.workers_dev;
    assert.match(configProblems(noKey).join("\n"), /workers_dev must be false/);
    assert.match(configProblems({ ...raw, preview_urls: true }).join("\n"), /preview_urls must be false/);
    assert.match(configProblems({ ...raw, preview_urls: undefined }).join("\n"), /preview_urls must be false/);
    assert.match(configProblems({ ...raw, workers_dev: false }, { workersDev: true }).join("\n"), /workers_dev must be true/);
    assert.match(configProblems({ ...raw, secrets: { required: ["VAULT_KEY"] } }).join("\n"), /must list SETUP_TOKEN/);
    assert.match(configProblems({ ...raw, assets: { directory: "./public" } }).join("\n"), /assets.directory/);
    // Issue #374: files served before the Worker would reach the public host.
    assert.match(configProblems({ ...raw, assets: { directory: "./dist" } }).join("\n"), /run_worker_first/);
    assert.match(configProblems({ ...raw, assets: { directory: "./dist", binding: "ASSETS", run_worker_first: false } }).join("\n"), /run_worker_first/);
  });

  test("deployConfig turns workers_dev on only when asked and never preview_urls", async () => {
    const raw = await readWranglerConfig();
    assert.equal(deployConfig(raw).workers_dev, false);
    assert.equal(deployConfig(raw, { workersDev: true }).workers_dev, true);
    assert.equal(deployConfig({ ...raw, preview_urls: true }).preview_urls, false);
    assert.equal(raw.workers_dev, false, "the parsed config is not changed");
  });

  test("the Worker's secrets: a test-only name is refused, and both required secrets must be set", () => {
    assert.deepEqual(secretProblems(["VAULT_KEY", "SETUP_TOKEN"]), []);
    assert.match(secretProblems(["VAULT_KEY", "SETUP_TOKEN", "SPIKE_ROUTES"]).join("\n"), /secret named SPIKE_ROUTES/);
    assert.match(secretProblems(["SETUP_TOKEN"]).join("\n"), /no VAULT_KEY secret/);
    assert.equal(secretProblems([]).length, 2);
  });

  test("a stale or missing shell build and an out-of-date digest file are refused", () => {
    const repo = mkdtempSync(join(tmpdir(), "osrepo-"));
    try {
      cpSync(join(ROOT, "contract"), join(repo, "contract"), { recursive: true });
      assert.match(digestProblems(repo).join("\n"), /dist\/ has no built shell/);
      mkdirSync(join(repo, "dist", "_os", "app", "_astro"), { recursive: true });
      writeFileSync(join(repo, "dist", "_os", "app", "index.html"), "<!doctype html>");
      writeFileSync(join(repo, "dist", "_os", "app", "_astro", "app.js"), `const d="${OTHER}";`);
      assert.match(digestProblems(repo).join("\n"), /stale shell/);
      writeFileSync(join(repo, "dist", "_os", "app", "_astro", "app.js"), `const d="${CONTRACT_DIGEST}";`);
      assert.deepEqual(digestProblems(repo), []);
      // The contract changes but nobody rebuilt: both the digest file and
      // dist/ are out of date.
      const scopes = join(repo, "contract", "v0", "scopes.json");
      writeFileSync(scopes, readFileSync(scopes, "utf8") + "\n");
      const problems = digestProblems(repo).join("\n");
      assert.match(problems, /contract\/digest.ts is out of date/);
      assert.match(problems, /stale shell/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("npm run deploy takes only its own flags and hands Wrangler a fixed argument list", () => {
    assert.deepEqual(parseDeployArgs([]), { workersDev: false, dryRun: false, skipTests: false, newWorker: false });
    assert.deepEqual(parseDeployArgs(["--workers-dev", "--dry-run"]), { workersDev: true, dryRun: true, skipTests: false, newWorker: false });
    for (const bad of [["--var", "SPIKE_ROUTES:1"], ["--keep-vars"], ["--define", "X:1"], ["--config", "other.jsonc"], ["--env", "x"]]) {
      assert.ok("error" in parseDeployArgs(bad), bad.join(" "));
    }
    assert.deepEqual(wranglerDeployArgs({ workersDev: true, dryRun: false, skipTests: false, newWorker: false }), ["deploy", "--config", DEPLOY_CONFIG]);
    assert.deepEqual(wranglerDeployArgs({ workersDev: false, dryRun: true, skipTests: false, newWorker: false }), ["deploy", "--config", DEPLOY_CONFIG, "--dry-run"]);
    assert.match(readFileSync(join(ROOT, ".gitignore"), "utf8"), new RegExp(`^${DEPLOY_CONFIG.replace(".", "\\.")}$`, "m"));
  });

  test("npm run predeploy:check passes on this checkout and fails on an unknown flag", () => {
    const ok = spawnSync(process.execPath, [join(ROOT, "scripts", "predeploy-check.ts")], { cwd: ROOT, encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /Pre-deploy check passed/);
    // Issue #374: without a deploy.local.json there is no workers.dev host
    // for the app to answer on, so --workers-dev is refused.
    const withFlag = spawnSync(process.execPath, [join(ROOT, "scripts", "predeploy-check.ts"), "--workers-dev"], { cwd: ROOT, encoding: "utf8" });
    assert.equal(withFlag.status, 1, withFlag.stdout);
    assert.match(withFlag.stdout + withFlag.stderr, /--workers-dev needs appDomain/);
    const bad = spawnSync(process.execPath, [join(ROOT, "scripts", "predeploy-check.ts"), "--var"], { cwd: ROOT, encoding: "utf8" });
    assert.equal(bad.status, 2);
  });
});

describe("deploy.local.json (docs/public.md section 10)", () => {
  const good = { appDomain: "crm.example.com", publicDomain: "go.example.com" };
  const inTemp = <T>(fn: (dir: string) => T): T => {
    const dir = mkdtempSync(join(tmpdir(), "oslocal-"));
    try {
      return fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const read = (obj: unknown) =>
    inTemp((dir) => {
      writeFileSync(join(dir, LOCAL_CONFIG), typeof obj === "string" ? obj : JSON.stringify(obj));
      return readLocalConfig(join(dir, LOCAL_CONFIG));
    });

  test("with no local file the generated config is exactly what it was before", async () => {
    const raw = await readWranglerConfig();
    for (const workersDev of [false, true]) {
      const config = deployConfig(raw, { workersDev });
      assert.deepEqual(config, { ...raw, workers_dev: workersDev, preview_urls: false });
      assert.deepEqual(deployConfig(raw, { workersDev }, null), config);
      assert.equal(config.name, "opensignoff");
      assert.equal("routes" in config, false);
      assert.equal("vars" in config, false);
    }
    assert.deepEqual(readLocalConfig(join(tmpdir(), "no-such-dir", LOCAL_CONFIG)), { config: null, problems: [] });
    assert.match(localConfigProblems(null, { workersDev: true }).join("\n"), /--workers-dev needs appDomain/);
    assert.deepEqual(localConfigProblems(null, {}), []);
  });

  test('"email": true adds the Cloudflare Email Service binding EMAIL to the deploy config; false or absent adds none, and wrangler.jsonc carries none (#398)', async () => {
    const raw = await readWranglerConfig();
    assert.equal("send_email" in raw, false, "wrangler.jsonc keeps the binding commented");
    const on = read({ ...good, email: true });
    assert.deepEqual(on.problems, []);
    assert.deepEqual(deployConfig(raw, {}, on.config).send_email, [{ name: "EMAIL" }]);
    assert.deepEqual(deployConfig(raw, { workersDev: true }, read({ appDomain: "example-crm.example-sub.workers.dev", instance: "example-crm", email: true }).config).send_email, [{ name: "EMAIL" }]);
    for (const off of [{ ...good, email: false }, good]) assert.equal("send_email" in deployConfig(raw, {}, read(off).config), false);
    assert.match(read({ ...good, email: "yes" }).problems.join("\n"), /email must be true or false/);
  });

  test('"backupBucket": true adds the backup bucket BACKUP_BUCKET next to the files bucket, with its own name for a named instance; the committed config keeps one bucket (#428)', async () => {
    const raw = await readWranglerConfig();
    assert.equal(JSON.stringify(raw.r2_buckets), JSON.stringify([{ binding: "FILES", bucket_name: "opensignoff-files" }]), "wrangler.jsonc carries the files bucket only");
    assert.deepEqual(committedConfigProblems(raw), []);
    const on = read({ ...good, backupBucket: true });
    assert.deepEqual(on.problems, []);
    assert.deepEqual(deployConfig(raw, {}, on.config).r2_buckets, [
      { binding: "FILES", bucket_name: "opensignoff-files" },
      { binding: "BACKUP_BUCKET", bucket_name: "opensignoff-backups" },
    ]);
    const named = read({ ...good, instance: "studio-a", backupBucket: true });
    assert.deepEqual(named.problems, []);
    assert.deepEqual(deployConfig(raw, {}, named.config).r2_buckets, [
      { binding: "FILES", bucket_name: "studio-a-files" },
      { binding: "BACKUP_BUCKET", bucket_name: "studio-a-backups" },
    ]);
    for (const off of [{ ...good, backupBucket: false }, good]) assert.deepEqual(deployConfig(raw, {}, read(off).config).r2_buckets, [{ binding: "FILES", bucket_name: "opensignoff-files" }]);
    assert.match(read({ ...good, backupBucket: "yes" }).problems.join("\n"), /backupBucket must be true or false/);
    // The old way, uncommenting a second bucket in wrangler.jsonc, is refused.
    assert.match(committedConfigProblems({ ...raw, r2_buckets: [...(raw.r2_buckets as unknown[]), { binding: "BACKUP_BUCKET", bucket_name: "opensignoff-backups" }] }).join("\n"), /r2_buckets must hold exactly one bucket/);
  });

  test("an example.com file puts the two hosts and the vars in the deploy config and keeps the name; the main site is not one of them (#374)", async () => {
    const raw = await readWranglerConfig();
    const { config: local, problems } = read(good);
    assert.deepEqual(problems, []);
    const config = deployConfig(raw, {}, local);
    assert.deepEqual(config.routes, [
      { pattern: "crm.example.com", custom_domain: true },
      { pattern: "go.example.com", custom_domain: true },
    ]);
    assert.deepEqual(config.vars, { APP_HOST: "crm.example.com", PUBLIC_ORIGIN: "https://go.example.com", SITE_ORIGINS: "https://example.com,https://www.example.com" });
    assert.ok(!JSON.stringify(config.routes).includes('"example.com"'), "the main site is never a route");
    const own = deployConfig(raw, {}, read({ ...good, siteOrigins: ["https://shop.example.com"] }).config);
    assert.equal((own.vars as Record<string, string>).SITE_ORIGINS, "https://shop.example.com");
    assert.equal((deployConfig(raw, {}, read({ ...good, siteOrigins: [] }).config).vars as Record<string, string>).SITE_ORIGINS, undefined);
    assert.equal(config.workers_dev, false);
    assert.equal(config.name, "opensignoff");
    assert.deepEqual(configProblems(config), []);
    assert.deepEqual(committedConfigProblems(raw), [], "nothing of it is in wrangler.jsonc");
    assert.equal("routes" in raw, false);
    assert.equal(JSON.stringify(raw).includes("PUBLIC_ORIGIN"), false);
  });

  test("an instance other than opensignoff is deployed only with --new-worker, and --new-worker needs one", async () => {
    const raw = await readWranglerConfig();
    const local = read({ ...good, instance: "example-signoff" }).config;
    assert.match(localConfigProblems(local, {}).join("\n"), /own Worker with its own database.*--new-worker/);
    assert.deepEqual(localConfigProblems(local, { newWorker: true }), []);
    assert.equal(deployConfig(raw, { newWorker: true }, local).name, "example-signoff");
    assert.match(localConfigProblems(read(good).config, { newWorker: true }).join("\n"), /--new-worker needs an instance/);
    assert.match(localConfigProblems(null, { newWorker: true }).join("\n"), /--new-worker needs an instance/);
    assert.match(localConfigProblems(read({ ...good, instance: "opensignoff" }).config, { newWorker: true }).join("\n"), /--new-worker needs an instance/);
    assert.deepEqual(localConfigProblems(read({ ...good, instance: "opensignoff" }).config, {}), []);
    assert.deepEqual(parseDeployArgs(["--new-worker"]), { workersDev: false, dryRun: false, skipTests: false, newWorker: true });
  });

  test("the default instance produces exactly today's names (#124)", async () => {
    const raw = await readWranglerConfig();
    const today = {
      worker: "opensignoff",
      database: "opensignoff",
      bucket: "opensignoff-files",
      workflows: { APPROVAL: "approval-workflow", TICKETS: "approval-ticket", PLUGIN_WORKFLOWS: "plugin-workflow", EVENT_DELIVERY: "event-delivery" },
      ratelimits: { FORM_CLIENT_GATE: "7801", FORM_GATE: "7802", INBOUND_GATE: "7803", OAUTH_GATE: "7804" },
    };
    assert.deepEqual(DEFAULT_NAMES, today);
    assert.deepEqual(instanceNames(raw), today);
    assert.deepEqual(instanceNames(raw, "opensignoff"), today);
    assert.deepEqual(committedConfigProblems(raw), []);
    for (const workersDev of [false, true]) {
      const plain = deployConfig(raw, { workersDev });
      assert.deepEqual(deployConfig(raw, { workersDev }, read({ instance: "opensignoff" }).config), plain, "an explicit default instance changes nothing");
      assert.deepEqual(deployConfig(raw, { workersDev }, read({}).config), plain, "an empty file changes nothing");
    }
    const withDomain = deployConfig(raw, {}, read({ ...good, instance: "opensignoff" }).config);
    assert.deepEqual({ ...withDomain, routes: undefined, vars: undefined }, { ...deployConfig(raw), routes: undefined, vars: undefined });
  });

  test("two instances on one account get disjoint names, none of them the default's (#124)", async () => {
    const raw = await readWranglerConfig();
    const a = deployConfig(raw, { newWorker: true, workersDev: true }, read({ instance: "studio-a" }).config);
    const b = deployConfig(raw, { newWorker: true, workersDev: true }, read({ instance: "studio-b" }).config);
    const def = deployConfig(raw, { workersDev: true });
    const names = (c: Record<string, unknown>) => ({
      worker: [c.name as string],
      database: (c.d1_databases as { database_name: string }[]).map((d) => d.database_name),
      bucket: (c.r2_buckets as { bucket_name: string }[]).map((b) => b.bucket_name),
      workflows: (c.workflows as { name: string }[]).map((w) => w.name),
      ratelimits: (c.ratelimits as { namespace_id: string }[]).map((l) => l.namespace_id),
    });
    assert.deepEqual(names(a), {
      worker: ["studio-a"],
      database: ["studio-a-db"],
      bucket: ["studio-a-files"],
      workflows: ["studio-a-approval-workflow", "studio-a-approval-ticket", "studio-a-plugin-workflow", "studio-a-event-delivery"],
      ratelimits: [0, 1, 2, 3].map((i) => String(instanceRateLimitBase("studio-a") + i)),
    });
    for (const key of ["worker", "database", "bucket", "workflows", "ratelimits"] as const) {
      const all = [...names(a)[key], ...names(b)[key], ...names(def)[key]];
      assert.equal(new Set(all).size, all.length, `${key} names are disjoint: ${all.join(", ")}`);
    }
    // Bindings, classes and limits are unchanged; only the names move.
    assert.deepEqual((a.workflows as { binding: string; class_name: string }[]).map((w) => [w.binding, w.class_name]), (raw.workflows as { binding: string; class_name: string }[]).map((w) => [w.binding, w.class_name]));
    assert.deepEqual((a.ratelimits as { simple: unknown }[]).map((l) => l.simple), (raw.ratelimits as { simple: unknown }[]).map((l) => l.simple));
    assert.deepEqual((a.d1_databases as { binding: string }[]).map((d) => d.binding), ["DB"]);
    assert.deepEqual(configProblems(a, { workersDev: true }), []);
    assert.equal(raw.name, "opensignoff", "the parsed config is not changed");
    // The rate-limit block is stable, inside 100000 to 999999, and never the default's.
    for (const i of ["a", "studio-a", "x".repeat(40), "example-signoff"]) {
      const base = instanceRateLimitBase(i);
      assert.equal(base, instanceRateLimitBase(i));
      assert.ok(base >= 100000 && base + 9 <= 999999 && base % 10 === 0, String(base));
    }
  });

  test("a workers.dev file names its host as appDomain: no route, APP_HOST only, no PUBLIC_ORIGIN, --workers-dev required (#124, #374)", async () => {
    const raw = await readWranglerConfig();
    const { config: local, problems } = read({ instance: "example-signoff", appDomain: "example-signoff.example.workers.dev" });
    assert.deepEqual(problems, []);
    assert.deepEqual(localConfigProblems(local, { workersDev: true, newWorker: true }), []);
    assert.match(localConfigProblems(local, { newWorker: true }).join("\n"), /deploy it with --workers-dev/);
    assert.match(localConfigProblems(read({ instance: "example-signoff" }).config, { workersDev: true, newWorker: true }).join("\n"), /--workers-dev needs appDomain/);
    assert.match(read({ appDomain: "x.example.workers.dev", publicDomain: "go.example.com" }).problems.join("\n"), /workers.dev appDomain has no publicDomain/);
    const config = deployConfig(raw, { workersDev: true, newWorker: true }, local);
    assert.equal("routes" in config, false);
    assert.deepEqual(config.vars, { APP_HOST: "example-signoff.example.workers.dev" });
    assert.equal(config.workers_dev, true);
    assert.deepEqual(configProblems(config, { workersDev: true }), []);
    assert.deepEqual(read({}).problems, [], "an empty file is the default instance with no domain");
  });

  test("the instance name's length is capped so every derived Workflow name fits in 64 characters", async () => {
    const raw = await readWranglerConfig();
    const longest = "a" + "b".repeat(39);
    assert.deepEqual(read({ instance: longest }).problems, []);
    for (const name of Object.values(instanceNames(raw, longest).workflows)) assert.ok(name.length <= 64, name);
    assert.match(read({ instance: longest + "c" }).problems.join("\n"), /instance must be 1 to 40/);
    assert.deepEqual(read({ instance: "a" }).problems, []);
  });
  test("a custom appDomain refuses --workers-dev", () => {
    assert.match(localConfigProblems(read(good).config, { workersDev: true }).join("\n"), /--workers-dev cannot be used/);
    assert.deepEqual(localConfigProblems(read(good).config, {}), []);
  });

  test("the committed wrangler.jsonc may not carry routes, PUBLIC_ORIGIN or another name", async () => {
    const raw = await readWranglerConfig();
    assert.match(committedConfigProblems({ ...raw, routes: [{ pattern: "x", custom_domain: true }] }).join("\n"), /routes and route/);
    assert.match(committedConfigProblems({ ...raw, route: "x/*" }).join("\n"), /routes and route/);
    assert.match(committedConfigProblems({ ...raw, vars: { PUBLIC_ORIGIN: "https://example.com" } }).join("\n"), /PUBLIC_ORIGIN/);
    assert.match(committedConfigProblems({ ...raw, define: { X: "PUBLIC_ORIGIN" } }).join("\n"), /PUBLIC_ORIGIN/);
    assert.match(committedConfigProblems({ ...raw, vars: { APP_HOST: "crm.example.com" } }).join("\n"), /APP_HOST must not be committed/);
    assert.match(committedConfigProblems({ ...raw, vars: { SITE_ORIGINS: "https://example.com" } }).join("\n"), /SITE_ORIGINS must not be committed/);
    assert.match(committedConfigProblems({ ...raw, vars: { SITE: "https://example.com" } }).join("\n"), /var SITE is not on the allowlist/);
    assert.match(committedConfigProblems({ ...raw, vars: ["x"] }).join("\n"), /vars must be an object/);
    // Issue #406: the OAuth namespace is found per instance, never by a committed id.
    assert.match(committedConfigProblems({ ...raw, kv_namespaces: [{ binding: "OAUTH_KV", id: "0123456789abcdef" }] }).join("\n"), /kv_namespaces/);
    assert.match(committedConfigProblems({ ...raw, kv_namespaces: [] }).join("\n"), /kv_namespaces/);
    assert.deepEqual(committedConfigProblems({ ...raw, vars: {} }), []);
    assert.match(committedConfigProblems({ ...raw, name: "example-signoff" }).join("\n"), /name must be "opensignoff"/);
    assert.match(committedConfigProblems({ ...raw, d1_databases: [{ binding: "DB", database_name: "other" }] }).join("\n"), /d1_databases must hold exactly one database named "opensignoff"/);
    const withId = committedConfigProblems({ ...raw, d1_databases: [{ binding: "DB", database_name: "opensignoff", database_id: "00000000-0000-0000-0000-000000000000" }] });
    assert.equal(withId.length, 1);
    assert.match(withId[0], /must not carry a database_id/);
    assert.match(committedConfigProblems({ ...raw, workflows: (raw.workflows as { name: string }[]).map((w, i) => (i ? w : { ...w, name: "renamed" })) }).join("\n"), /Workflows in the committed config must keep their names/);
    assert.match(committedConfigProblems({ ...raw, ratelimits: (raw.ratelimits as { namespace_id: string }[]).map((l, i) => (i ? l : { ...l, namespace_id: "1001" })) }).join("\n"), /rate limits in the committed config must keep their namespace ids/);
    const noName = { ...raw };
    delete noName.name;
    assert.match(committedConfigProblems(noName).join("\n"), /name must be/);
  });

  for (const [label, value, pattern] of [
    ["the old publicOrigin key", { appDomain: "crm.example.com", publicOrigin: "https://example.com" }, /publicOrigin was replaced by "publicDomain".*never the main site/],
    ["a publicDomain with a scheme", { ...good, publicDomain: "https://go.example.com" }, /publicDomain must be a bare/],
    ["a publicDomain with a path", { ...good, publicDomain: "go.example.com/x" }, /publicDomain must be a bare/],
    ["a workers.dev publicDomain", { ...good, publicDomain: "go.example.workers.dev" }, /publicDomain must be a bare/],
    ["the same domain twice", { appDomain: "go.example.com", publicDomain: "go.example.com" }, /must differ/],
    ["an appDomain without a publicDomain", { appDomain: "crm.example.com" }, /appDomain and publicDomain go together/],
    ["a publicDomain without an appDomain", { publicDomain: "go.example.com" }, /appDomain and publicDomain go together/],
    ["a siteOrigins entry with a path", { ...good, siteOrigins: ["https://example.com/x"] }, /siteOrigins must be a list of https origins/],
    ["a siteOrigins entry with http:", { ...good, siteOrigins: ["http://example.com"] }, /siteOrigins must be a list of https origins/],
    ["siteOrigins that is not a list", { ...good, siteOrigins: "https://example.com" }, /siteOrigins must be a list/],
    ["a wildcard siteOrigins entry", { ...good, siteOrigins: ["https://*.example.com"] }, /siteOrigins must be a list of https origins/],
    ["a siteOrigins entry with a semicolon", { ...good, siteOrigins: ["https://example.com;"] }, /siteOrigins must be a list of https origins/],
    ["a siteOrigins entry with a port", { ...good, siteOrigins: ["https://example.com:8443"] }, /siteOrigins must be a list of https origins/],
    ["a siteOrigins entry in capitals", { ...good, siteOrigins: ["https://Example.com"] }, /siteOrigins must be a list of https origins/],
    ["a bare-domain publicDomain (the main site)", { appDomain: "crm.example.com", publicDomain: "example.com" }, /publicDomain example\.com is a bare domain/],
    ["a bare-domain appDomain (the main site)", { appDomain: "example.com", publicDomain: "go.example.com" }, /appDomain example\.com is a bare domain/],
    ["a www publicDomain", { appDomain: "crm.example.com", publicDomain: "www.example.com" }, /publicDomain www\.example\.com is a www host/],
    ["a www appDomain", { appDomain: "www.shop.example.com", publicDomain: "go.shop.example.com" }, /appDomain www\.shop\.example\.com is a www host/],
    ["an appDomain that is a given siteOrigins host", { ...good, siteOrigins: ["https://crm.example.com"] }, /appDomain crm\.example\.com is one of the main site's origins/],
    ["a publicDomain that is a given siteOrigins host", { ...good, siteOrigins: ["https://go.example.com"] }, /publicDomain go\.example\.com is one of the main site's origins/],
    ["an appDomain that is a detected siteOrigins host", { appDomain: "shop.example.com", publicDomain: "go.shop.example.com" }, /appDomain shop\.example\.com is one of the main site's origins \(siteOrigins, detected/],
    ["an appDomain with a scheme", { ...good, appDomain: "https://app.example.com" }, /appDomain must be a bare/],
    ["an appDomain with a path", { ...good, appDomain: "app.example.com/x" }, /appDomain must be a bare/],
    ["a wildcard appDomain", { ...good, appDomain: "*.example.com" }, /appDomain must be a bare/],
    ["the old workerName key", { ...good, workerName: "example-signoff" }, /workerName was replaced by "instance"/],
    ["an instance with capitals", { instance: "Example" }, /instance must be/],
    ["an instance with a space", { instance: "example signoff" }, /instance must be/],
    ["an instance starting with a digit", { instance: "1signoff" }, /instance must be/],
    ["an instance ending with a hyphen", { instance: "signoff-" }, /instance must be/],
    ["an instance with a dot", { instance: "example.signoff" }, /instance must be/],
    ["an empty instance", { instance: "" }, /instance must be/],
    ["an instance that is not a string", { instance: 7 }, /instance must be/],
    ["an unknown key", { ...good, routes: [] }, /unknown key routes/],
    ["invalid JSON", "{nope", /not valid JSON/],
    ["a JSON array", "[]", /must be a JSON object/],
  ] as const) {
    test(`${label} is refused`, () => {
      const { config, problems } = read(value);
      assert.equal(config, null);
      assert.match(problems.join("\n"), pattern);
    });
  }

  test("the file must be ignored by git and not tracked", () => {
    const git = (dir: string, ...argv: string[]) => spawnSync("git", argv, { cwd: dir, encoding: "utf8" });
    inTemp((dir) => {
      assert.deepEqual(localFileGitProblems(dir), [], "no file, nothing to check");
      git(dir, "init", "-q");
      writeFileSync(join(dir, LOCAL_CONFIG), JSON.stringify(good));
      assert.match(localFileGitProblems(dir).join("\n"), /not ignored by git/);
      writeFileSync(join(dir, ".gitignore"), `${LOCAL_CONFIG}\n`);
      assert.deepEqual(localFileGitProblems(dir), []);
      git(dir, "add", "-f", LOCAL_CONFIG);
      assert.match(localFileGitProblems(dir).join("\n"), /tracked by git/);
    });
    assert.match(readFileSync(join(ROOT, ".gitignore"), "utf8"), new RegExp(`^${LOCAL_CONFIG.replace(".", "\\.")}$`, "m"));
  });
  test("the OAuth namespace (#406): a failed KV lookup refuses the deploy; one already there is bound by id in the deploy config only", async () => {
    const raw = await readWranglerConfig();
    for (const local of [undefined, read({ instance: "studio-a" }).config]) {
      const config = deployConfig(raw, { workersDev: true, newWorker: true }, local);
      const title = oauthKvTitle(String(config.name));
      assert.equal(title, `${config.name}-oauth-kv`, "the name Wrangler gives the namespace it creates");
      // The lookup failed (no KV permission on the token): refused, naming the permission.
      const failed = withOauthKv(config, null);
      assert.deepEqual(failed.problems, [KV_LOOKUP_PROBLEM]);
      assert.match(KV_LOOKUP_PROBLEM, /Workers KV Storage Edit/);
      // Not there yet: unchanged, Wrangler creates it.
      const fresh = withOauthKv(config, [{ id: "other", title: "someone-else-oauth-kv" }, { id: "x", title: `${title}-old` }]);
      assert.deepEqual(fresh, { config, problems: [] });
      // There already (a first deploy that failed after creating it): bound by id.
      const retry = withOauthKv(config, [{ id: "other", title: "someone-else-oauth-kv" }, { id: "0123abcd", title }]);
      assert.deepEqual(retry.problems, []);
      assert.deepEqual(retry.config.kv_namespaces, [{ binding: "OAUTH_KV", id: "0123abcd" }]);
      assert.deepEqual({ ...retry.config, kv_namespaces: undefined }, { ...config, kv_namespaces: undefined }, "nothing else changes");
      assert.deepEqual(config.kv_namespaces, [{ binding: "OAUTH_KV" }], "the input is not changed");
    }
    assert.deepEqual(raw.kv_namespaces, [{ binding: "OAUTH_KV" }], "wrangler.jsonc never names an id");
  });

});

describe("instance names on the Cloudflare account (#124): the decision, from injected data", () => {
  const configFor = async (instance: string) => deployConfig(await readWranglerConfig(), { newWorker: true }, { instance });
  const own = (instance: string) => ["approval-workflow", "approval-ticket", "plugin-workflow", "event-delivery"].map((n) => ({ name: `${instance}-${n}`, script_name: instance }));
  const unrelated: AccountResources = { databases: [{ name: "opensignoff" }, { name: "something-else" }], workflows: [{ name: "approval-ticket", script_name: "opensignoff" }, { name: "nightly-report", script_name: "reports" }] };

  test("a new instance on an account with only other names passes", async () => {
    assert.deepEqual(accountClashProblems(await configFor("studio-b"), unrelated), []);
    assert.deepEqual(accountClashProblems(await configFor("studio-b"), { databases: [], workflows: [] }), []);
  });

  test("a Workflow name of the instance owned by another Worker is refused", async () => {
    const account = { ...unrelated, workflows: [...unrelated.workflows, { name: "studio-b-plugin-workflow", script_name: "another-app" }] };
    const problems = accountClashProblems(await configFor("studio-b"), account);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /Workflow "studio-b-plugin-workflow" already belongs to the Worker "another-app".*another instance name/);
  });

  test("the instance's database existing before its first deploy is refused, with the way out", async () => {
    const account = { ...unrelated, databases: [...unrelated.databases, { name: "studio-b-db" }] };
    const problems = accountClashProblems(await configFor("studio-b"), account);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /D1 database named "studio-b-db" already exists.*never been deployed.*wrangler d1 delete studio-b-db/);
  });

  test("a redeploy of the same instance passes: its Workflows and database are its own", async () => {
    const account = { databases: [...unrelated.databases, { name: "studio-b-db" }], workflows: [...unrelated.workflows, ...own("studio-b")] };
    assert.deepEqual(accountClashProblems(await configFor("studio-b"), account), []);
  });

  test("another instance's resources never clash with this one's", async () => {
    const account = { databases: [...unrelated.databases, { name: "studio-a-db" }], workflows: [...unrelated.workflows, ...own("studio-a")] };
    assert.deepEqual(accountClashProblems(await configFor("studio-b"), account), []);
  });

  test("the default instance is not checked (the live deploy owns its names)", async () => {
    const raw = await readWranglerConfig();
    assert.deepEqual(accountClashProblems(deployConfig(raw), { databases: [{ name: "opensignoff" }], workflows: [{ name: "approval-ticket", script_name: "someone-else" }] }), []);
  });

  test("wrangler's --json output is read from the first [, and anything else is no answer", () => {
    assert.deepEqual(parseWranglerList('[{"name":"x"}]'), [{ name: "x" }]);
    assert.deepEqual(parseWranglerList('note line\n[\n  {"name":"x","script_name":"y"}\n]\n'), [{ name: "x", script_name: "y" }]);
    assert.equal(parseWranglerList(""), null);
    assert.equal(parseWranglerList("Not logged in."), null);
    assert.equal(parseWranglerList("[nope"), null);
  });
});

describe("the main site's origins detected from the public host (issue #374)", () => {
  test("the parent domain and its www; none for a parent of one label", () => {
    assert.deepEqual(detectedSiteOrigins("go.example.com"), ["https://example.com", "https://www.example.com"]);
    assert.deepEqual(detectedSiteOrigins("go.shop.example.com"), ["https://shop.example.com", "https://www.shop.example.com"]);
    assert.deepEqual(detectedSiteOrigins("go.example.co.uk"), ["https://example.co.uk", "https://www.example.co.uk"]);
    assert.deepEqual(detectedSiteOrigins("example.com"), []);
    assert.deepEqual(detectedSiteOrigins("localhost"), []);
  });
});
