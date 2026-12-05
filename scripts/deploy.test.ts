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
import { committedConfigProblems, configProblems, deployConfig, digestProblems, environmentProblems, LOCAL_CONFIG, localConfigProblems, localFileGitProblems, readLocalConfig, readWranglerConfig, ROOT, secretProblems, TEST_ONLY } from "./predeploy-check.ts";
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
    ];
    assert.deepEqual(raw.ratelimits, expected);
    assert.deepEqual(deployConfig(raw, {}, { appDomain: "app.example.com", publicOrigin: "https://example.com" }).ratelimits, expected);
    assert.deepEqual(deployConfig(raw, { workersDev: true }).ratelimits, expected);
  });

  test("the test-only list is pinned and matches every test switch in KernelEnv", () => {
    const pinned = ["SPIKE_ROUTES", "FAKE_CORE_ON", "TEST_TIME_SCALE", "TEST_HTTP_ORIGINS", "TEST_EMIT_LIMIT", "TEST_CALL_LIMIT_MS", "TEST_GATEWAY_TIMEOUT_MS", "TEST_FORM_LIMITS"];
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
      mkdirSync(join(repo, "dist", "_astro"), { recursive: true });
      writeFileSync(join(repo, "dist", "index.html"), "<!doctype html>");
      writeFileSync(join(repo, "dist", "_astro", "app.js"), `const d="${OTHER}";`);
      assert.match(digestProblems(repo).join("\n"), /stale shell/);
      writeFileSync(join(repo, "dist", "_astro", "app.js"), `const d="${CONTRACT_DIGEST}";`);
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
    const withFlag = spawnSync(process.execPath, [join(ROOT, "scripts", "predeploy-check.ts"), "--workers-dev"], { cwd: ROOT, encoding: "utf8" });
    assert.equal(withFlag.status, 0, withFlag.stderr);
    const bad = spawnSync(process.execPath, [join(ROOT, "scripts", "predeploy-check.ts"), "--var"], { cwd: ROOT, encoding: "utf8" });
    assert.equal(bad.status, 2);
  });
});

describe("deploy.local.json (docs/public.md section 10)", () => {
  const good = { appDomain: "app.example.com", publicOrigin: "https://example.com" };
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
    assert.deepEqual(localConfigProblems(null, { workersDev: true }), []);
    assert.deepEqual(localConfigProblems(null, {}), []);
  });

  test("an example.com file puts the route and the var in the deploy config and keeps the name", async () => {
    const raw = await readWranglerConfig();
    const { config: local, problems } = read(good);
    assert.deepEqual(problems, []);
    const config = deployConfig(raw, {}, local);
    assert.deepEqual(config.routes, [{ pattern: "app.example.com", custom_domain: true }]);
    assert.deepEqual(config.vars, { PUBLIC_ORIGIN: "https://example.com" });
    assert.equal(config.workers_dev, false);
    assert.equal(config.name, "opensignoff");
    assert.deepEqual(configProblems(config), []);
    assert.deepEqual(committedConfigProblems(raw), [], "nothing of it is in wrangler.jsonc");
    assert.equal("routes" in raw, false);
    assert.equal(JSON.stringify(raw).includes("PUBLIC_ORIGIN"), false);
  });

  test("the Worker name is used only with --new-worker, and only for a name other than opensignoff", async () => {
    const raw = await readWranglerConfig();
    const local = read({ ...good, workerName: "example-signoff" }).config;
    assert.match(localConfigProblems(local, {}).join("\n"), /new, empty Worker.*--new-worker/);
    assert.deepEqual(localConfigProblems(local, { newWorker: true }), []);
    assert.equal(deployConfig(raw, { newWorker: true }, local).name, "example-signoff");
    assert.equal(deployConfig(raw, {}, local).name, "opensignoff");
    assert.match(localConfigProblems(read(good).config, { newWorker: true }).join("\n"), /--new-worker needs a workerName/);
    assert.match(localConfigProblems(read({ ...good, workerName: "opensignoff" }).config, { newWorker: true }).join("\n"), /--new-worker needs a workerName/);
    assert.deepEqual(localConfigProblems(read({ ...good, workerName: "opensignoff" }).config, {}), []);
    assert.deepEqual(parseDeployArgs(["--new-worker"]), { workersDev: false, dryRun: false, skipTests: false, newWorker: true });
  });

  test("an appDomain refuses --workers-dev", () => {
    assert.match(localConfigProblems(read(good).config, { workersDev: true }).join("\n"), /--workers-dev cannot be used/);
    assert.deepEqual(localConfigProblems(read(good).config, {}), []);
  });

  test("the committed wrangler.jsonc may not carry routes, PUBLIC_ORIGIN or another name", async () => {
    const raw = await readWranglerConfig();
    assert.match(committedConfigProblems({ ...raw, routes: [{ pattern: "x", custom_domain: true }] }).join("\n"), /routes and route/);
    assert.match(committedConfigProblems({ ...raw, route: "x/*" }).join("\n"), /routes and route/);
    assert.match(committedConfigProblems({ ...raw, vars: { PUBLIC_ORIGIN: "https://example.com" } }).join("\n"), /PUBLIC_ORIGIN/);
    assert.match(committedConfigProblems({ ...raw, define: { X: "PUBLIC_ORIGIN" } }).join("\n"), /PUBLIC_ORIGIN/);
    assert.match(committedConfigProblems({ ...raw, vars: { SITE: "https://example.com" } }).join("\n"), /var SITE is not on the allowlist/);
    assert.match(committedConfigProblems({ ...raw, vars: ["x"] }).join("\n"), /vars must be an object/);
    assert.deepEqual(committedConfigProblems({ ...raw, vars: {} }), []);
    assert.match(committedConfigProblems({ ...raw, name: "example-signoff" }).join("\n"), /name must be "opensignoff"/);
    const noName = { ...raw };
    delete noName.name;
    assert.match(committedConfigProblems(noName).join("\n"), /name must be/);
  });

  for (const [label, value, pattern] of [
    ["a publicOrigin with http:", { ...good, publicOrigin: "http://example.com" }, /publicOrigin must be https/],
    ["a publicOrigin with a path", { ...good, publicOrigin: "https://example.com/site" }, /publicOrigin must be https/],
    ["a publicOrigin with a trailing slash", { ...good, publicOrigin: "https://example.com/" }, /publicOrigin must be https/],
    ["a publicOrigin that is not a URL", { ...good, publicOrigin: "example.com" }, /publicOrigin must be https/],
    ["no publicOrigin", { appDomain: "app.example.com" }, /publicOrigin must be https/],
    ["an appDomain with a scheme", { ...good, appDomain: "https://app.example.com" }, /appDomain must be a bare/],
    ["an appDomain with a path", { ...good, appDomain: "app.example.com/x" }, /appDomain must be a bare/],
    ["a wildcard appDomain", { ...good, appDomain: "*.example.com" }, /appDomain must be a bare/],
    ["a bad workerName", { ...good, workerName: "Bad Name" }, /workerName must be/],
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
});
