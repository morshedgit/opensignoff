// Issues #133 and #134 (docs/embed.md sections 4, 7, 8 and 9): the package's
// CLI (`add`, `sync`, `check`, package/lib/cli.js) and the build checks
// (package/lib/checks.js, run by opensignoff/astro and `check`).
//
// Each test builds a stand-in site folder: an astro.config.mjs with the
// Cloudflare adapter, an installed @astrojs/cloudflare package.json, a
// package.json and a fixture Wrangler config from scripts/fixtures/embed-cli.
// git and Wrangler are stand-ins (`io.run`) that record their calls; nothing
// touches a Cloudflare account. The package itself is built once (the real
// release build, scripts/release.ts) into a temporary folder.
//
// Fixture outputs are compared byte for byte with the committed *.added.jsonc
// and *.synced.jsonc files. UPDATE_EMBED_FIXTURES=1 rewrites them; review the
// diff before committing.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import opensignoff, { afterBuild, localModulePlugin, VIRTUAL_LOCAL } from "../package/astro/index.js";
import { parseWranglerList as cliParseList } from "../package/lib/account.js";
import { checkOutput, headersRulesForShell, recordedNameWarning, shadowedClasses } from "../package/lib/checks.js";
import { editAstroConfig, parseArgs, runAdd, runCheck, runSync, siteDomains, WORKER_ENTRY } from "../package/lib/cli.js";
import { parseJsonc } from "../package/lib/jsonc.js";
import { INSTANCE_PATTERN, instanceFromHost, instanceRateLimitBase as cliBase, mergeConfig, preserved } from "../package/lib/merge.js";
import { instanceRateLimitBase, parseWranglerList, TEST_ONLY } from "./predeploy-check.ts";
import { buildPackage, outProblem, ROOT } from "./release.ts";

const FIXTURES = fileURLToPath(new URL("./fixtures/embed-cli/", import.meta.url));
const UPDATE = process.env.UPDATE_EMBED_FIXTURES === "1";
const work = mkdtempSync(join(tmpdir(), "opensignoff-cli-test-"));
const PKG = join(work, "pkg");
let required: any;
const built0 = () => JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")).version;

before(async () => {
  // No Astro build here (scripts/release.test.ts builds the real shell): a
  // stand-in shell page with the real digest is enough for these tests.
  await buildPackage(PKG, { shell: false });
  required = JSON.parse(readFileSync(join(PKG, "config/required.json"), "utf8"));
});
after(() => rmSync(work, { recursive: true, force: true }));

// Fixture text with LF line endings, whatever the checkout did.
const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8").replace(/\r\n/g, "\n");
const ASTRO_CONFIG = 'import { defineConfig } from "astro/config";\nimport cloudflare from "@astrojs/cloudflare";\n\nexport default defineConfig({\n  output: "server",\n  adapter: cloudflare(),\n});\n';
const PACKAGE_JSON = '{\n  "name": "shop",\n  "dependencies": {\n    "astro": "7.5.0"\n  }\n}\n';
const FLAGS = { yes: true, subdomain: "app", domain: "example.com" };

let n = 0;
function site(o: { config?: string; configName?: string; adapter?: string | null; astro?: string | null; files?: Record<string, string> } = {}) {
  const dir = join(work, `site-${++n}`);
  mkdirSync(dir);
  if (o.astro !== null) writeFileSync(join(dir, "astro.config.mjs"), o.astro ?? ASTRO_CONFIG);
  if (o.adapter !== null) {
    mkdirSync(join(dir, "node_modules/@astrojs/cloudflare"), { recursive: true });
    writeFileSync(join(dir, "node_modules/@astrojs/cloudflare/package.json"), JSON.stringify({ name: "@astrojs/cloudflare", version: o.adapter ?? "14.4.11" }));
  }
  writeFileSync(join(dir, "package.json"), PACKAGE_JSON);
  if (o.config !== undefined) writeFileSync(join(dir, o.configName ?? "wrangler.jsonc"), o.config);
  for (const [p, t] of Object.entries(o.files ?? {})) {
    mkdirSync(join(dir, p, ".."), { recursive: true });
    writeFileSync(join(dir, p), t);
  }
  return dir;
}

type Call = { cmd: string; args: string[]; input?: string };
type Account = { databases: { name: string }[]; workflows: { name: string; script_name?: string }[] };
// The Worker's custom domains on the stand-in account (issue #151): the
// login's token, its accounts and the API's answer.
type Cf = { token?: string; accounts?: { id: string }[]; domains?: { hostname: string; service: string; environment?: string }[]; status?: number };
const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
function io(cwd: string, o: { tty?: boolean; env?: Record<string, string>; answers?: string[]; git?: { status: number; stdout: string }; fail?: string; account?: Account; cf?: Cf } = {}) {
  const calls: Call[] = [];
  const questions: string[] = [];
  const fetches: { url: string; headers: Record<string, string> }[] = [];
  let text = "";
  const answers = [...(o.answers ?? [])];
  return {
    calls,
    questions,
    fetches,
    get text() {
      return text;
    },
    cwd,
    env: o.env ?? {},
    isTTY: o.tty ?? false,
    out: (t: string) => void (text += t),
    ask: async (q: string) => (questions.push(q), answers.shift() ?? ""),
    run: (cmd: string, args: string[], x: { input?: string } = {}) => {
      calls.push({ cmd, args, input: x.input });
      if (cmd === "git") return { status: o.git?.status ?? 0, stdout: o.git?.stdout ?? "", stderr: "" };
      // The account lookups: no login (empty output) unless an account is given.
      if (args[1] === "d1" && args[2] === "list") return { status: 0, stdout: o.account ? JSON.stringify(o.account.databases) : "", stderr: "" };
      if (args[1] === "workflows" && args[2] === "list") return { status: 0, stdout: o.account ? JSON.stringify(args.at(-1) === "1" ? o.account.workflows : []) : "", stderr: "" };
      if (args[1] === "auth" && args[2] === "token") return o.cf?.token ? { status: 0, stdout: JSON.stringify({ type: "oauth", token: o.cf.token }), stderr: "" } : { status: 1, stdout: "", stderr: "Not logged in." };
      if (args[1] === "whoami") return o.cf ? { status: 0, stdout: JSON.stringify({ loggedIn: true, accounts: o.cf.accounts ?? [{ id: ACCOUNT_ID }] }), stderr: "" } : { status: 1, stdout: "", stderr: "" };
      return { status: o.fail && args.includes(o.fail) ? 1 : 0, stdout: "", stderr: "" };
    },
    random: (bytes: number) => Buffer.alloc(bytes, 7),
    fetch: async (url: string, init: { headers: Record<string, string> }) => {
      fetches.push({ url, headers: init.headers });
      const status = o.cf?.status ?? 200;
      return { ok: status === 200, status, json: async () => ({ success: status === 200, result: o.cf?.domains ?? [], result_info: { page: 1, total_pages: 1 } }) };
    },
  };
}

// Nothing of the original is lost or moved: it is a subsequence of the new
// text (add and sync only insert), the new text parses, and every value the
// site had is still there. The one replacement is main's value when it named
// the adapter's default entry.
function keepsEveryLine(before: string, after: string) {
  const original = before.replace(/("main"\s*:\s*)"@astrojs\/cloudflare[^"]*"/, '$1"./src/worker.ts"');
  let j = 0;
  for (let i = 0; i < original.length; i++) {
    j = after.indexOf(original[i], j);
    assert.ok(j >= 0, `lost or moved: ${JSON.stringify(original.slice(i, i + 40))}`);
    j++;
  }
  assert.ok(preserved(parseJsonc(original), parseJsonc(after)), "every original value is kept");
}

const SITE_CASES = ["empty", "exports", "migrations", "comments", "secrets"];

describe("add: the config edits, byte for byte", () => {
  for (const name of SITE_CASES) {
    test(`${name}.jsonc`, async () => {
      const input = fixture(`${name}.jsonc`);
      const dir = site({ config: input });
      const t = io(dir);
      assert.equal(await runAdd(FLAGS, t, PKG), 0, t.text);
      const out = readFileSync(join(dir, "wrangler.jsonc"), "utf8");
      if (UPDATE) writeFileSync(join(FIXTURES, `${name}.added.jsonc`), out);
      assert.equal(out, fixture(`${name}.added.jsonc`));
      keepsEveryLine(input, out);
      assert.deepEqual(parseJsonc(out).main, "./src/worker.ts");
      // Issue #156: without --email the binding is left out, and the plan says so.
      assert.match(t.text, /send_email: not added \(needs Email Routing enabled and a verified address; rerun with --email\)/);
      assert.doesNotMatch(t.text, /\+ send_email/);
      assert.equal(parseJsonc(out).send_email, undefined);
    });
  }

  test("wrangler.json gets the same edits as wrangler.jsonc", async () => {
    const dir = site({ config: fixture("empty.jsonc"), configName: "wrangler.json" });
    const t = io(dir);
    assert.equal(await runAdd(FLAGS, t, PKG), 0, t.text);
    assert.equal(readFileSync(join(dir, "wrangler.json"), "utf8"), fixture("empty.added.jsonc"));
    assert.ok(!existsSync(join(dir, "wrangler.jsonc")));
  });

  test("a comment between the last entry and its comma, and a comment after the last entry", () => {
    for (const text of ['{\n  "name": "shop", "compatibility_date": "2026-11-25" /* c */,\n}\n', '{\n  "name": "shop",\n  "compatibility_date": "2026-11-25" // c\n}\n']) {
      const r = mergeConfig(text, required, { mode: "add", instance: "app-example-com", appHost: "app.example.com", publicOrigin: "https://example.com" });
      assert.deepEqual(r.problems, [], text);
      keepsEveryLine(text, r.text);
    }
  });

  test("a CRLF file keeps CRLF, and the edits are the same", async () => {
    const dir = site({ config: fixture("comments.jsonc").replace(/\n/g, "\r\n") });
    const t = io(dir);
    assert.equal(await runAdd(FLAGS, t, PKG), 0, t.text);
    assert.equal(readFileSync(join(dir, "wrangler.jsonc"), "utf8"), fixture("comments.added.jsonc").replace(/\n/g, "\r\n"));
  });

  test("the other files: entry, astro.config.mjs, package.json, .gitignore, local config and secrets, the package folder; git and the database through the stand-ins", async () => {
    const dir = site({ config: fixture("empty.jsonc"), files: { ".gitignore": "node_modules/\n" } });
    const t = io(dir);
    assert.equal(await runAdd(FLAGS, t, PKG), 0, t.text);
    assert.equal(readFileSync(join(dir, "src/worker.ts"), "utf8"), WORKER_ENTRY);
    assert.equal(readFileSync(join(dir, "astro.config.mjs"), "utf8"), 'import { defineConfig } from "astro/config";\nimport cloudflare from "@astrojs/cloudflare";\nimport opensignoff from "opensignoff/astro";\n\nexport default defineConfig({\n  integrations: [opensignoff()],\n  output: "server",\n  adapter: cloudflare(),\n});\n');
    assert.equal(readFileSync(join(dir, "package.json"), "utf8"), '{\n  "name": "shop",\n  "dependencies": {\n    "astro": "7.5.0",\n    "opensignoff": "file:./opensignoff"\n  }\n}\n');
    assert.equal(readFileSync(join(dir, ".gitignore"), "utf8"), "node_modules/\nopensignoff.local.json\n.dev.vars*\n.wrangler/\n");
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "opensignoff.local.json"), "utf8")), { appHost: "app.localhost", publicOrigin: "http://localhost:4321" });
    assert.match(readFileSync(join(dir, ".dev.vars"), "utf8"), /^OS_VAULT_KEY=\S+\nOS_SETUP_TOKEN=\S+\n$/);
    assert.equal(readFileSync(join(dir, "opensignoff/package.json"), "utf8"), readFileSync(join(PKG, "package.json"), "utf8"));
    assert.ok(existsSync(join(dir, "opensignoff/worker/esbuild.wasm")));
    assert.deepEqual(t.calls.map((c) => [c.cmd, ...c.args].join(" ")), ["git status --porcelain", "npx wrangler d1 list --json", "npx wrangler d1 create app-example-com-db"]);
    assert.match(t.text, /Warning: add could not list the D1 databases on the Cloudflare account \(is Wrangler logged in/);
    assert.match(t.text, /Cloudflare names \(from app\.example\.com\): app-example-com-db, app-example-com-approval-ticket, app-example-com-plugin-workflow, app-example-com-event-delivery; rate-limit ids \d+, \d+/);
    // Not a terminal: the secrets are printed as commands, never set or shown.
    assert.match(t.text, /Skipped: the secrets \(not an interactive terminal\)/);
    assert.doesNotMatch(t.text, /BwcH/, "no local or real secret value is printed");
  });

  test("questions in a terminal: suggestions from the site's routes; no to Apply changes nothing", async () => {
    const input = fixture("exports.jsonc");
    const dir = site({ config: input });
    const t = io(dir, { tty: true, answers: ["", "n"] });
    assert.equal(await runAdd({}, t, PKG), 1);
    assert.deepEqual(t.questions, ["Admin subdomain (required; the admin address is <subdomain>.example.com) [app]: ", "Apply? (y/n) "]);
    assert.match(t.text, /Admin address: app\.example\.com; public origin: https:\/\/example\.com/);
    assert.match(t.text, /\+ routes: app\.example\.com \(custom domain\)/);
    assert.match(t.text, /Nothing was changed/);
    assert.equal(readFileSync(join(dir, "wrangler.jsonc"), "utf8"), input);
    assert.ok(!existsSync(join(dir, "opensignoff")));
  });

  test("secrets in a terminal: wrangler secret put with piped values; the setup token is shown once", async () => {
    const dir = site({ config: fixture("empty.jsonc") });
    const t = io(dir, { tty: true });
    assert.equal(await runAdd({ ...FLAGS }, t, PKG), 0, t.text);
    const puts = t.calls.filter((c) => c.args.includes("secret"));
    assert.deepEqual(puts.map((c) => c.args.join(" ")), ["wrangler secret put OS_VAULT_KEY", "wrangler secret put OS_SETUP_TOKEN"]);
    assert.equal(Buffer.from(puts[0].input!, "base64").length, 32);
    assert.equal(Buffer.from(puts[1].input!, "base64url").length, 24);
    assert.equal(t.text.split(puts[1].input!).length - 1, 1, "the setup token appears once");
    assert.ok(!t.text.includes(puts[0].input!), "the vault key is never shown");
  });

  test("run by an agent (CLAUDECODE): no secret is made, set or written, the commands are printed", async () => {
    const dir = site({ config: fixture("empty.jsonc") });
    const t = io(dir, { tty: true, env: { CLAUDECODE: "1" } });
    assert.equal(await runAdd(FLAGS, t, PKG), 0, t.text);
    assert.ok(!t.calls.some((c) => c.args.includes("secret")));
    assert.ok(!existsSync(join(dir, ".dev.vars")));
    assert.match(t.text, /run by an agent/);
    assert.match(t.text, /npx wrangler secret put OS_SETUP_TOKEN/);
  });

  test("--no-create-db and --no-secrets skip both steps", async () => {
    const dir = site({ config: fixture("empty.jsonc") });
    const t = io(dir, { tty: true });
    assert.equal(await runAdd({ ...FLAGS, "no-create-db": true, "no-secrets": true }, t, PKG), 0, t.text);
    assert.deepEqual(t.calls.map((c) => c.cmd), ["git"]);
    assert.match(t.text, /npx wrangler d1 create app-example-com-db/);
  });

  test("--declare-secrets adds secrets.required with the site's own .dev.vars keys", async () => {
    const dir = site({ config: fixture("empty.jsonc"), files: { ".dev.vars": "SITE_KEY=x\n" } });
    const t = io(dir);
    assert.equal(await runAdd({ ...FLAGS, "declare-secrets": true }, t, PKG), 0, t.text);
    assert.deepEqual(parseJsonc(readFileSync(join(dir, "wrangler.jsonc"), "utf8")).secrets, { required: ["OS_VAULT_KEY", "OS_SETUP_TOKEN", "SITE_KEY"] });
  });

  test("a failing wrangler d1 create stops with a plain message after the files are written", async () => {
    const dir = site({ config: fixture("empty.jsonc") });
    const t = io(dir, { fail: "create" });
    assert.equal(await runAdd(FLAGS, t, PKG), 1);
    assert.match(t.text, /wrangler d1 create app-example-com-db failed/);
    assert.ok(!t.calls.some((c) => c.args.includes("secret")));
  });
});

describe("the real bin", () => {
  test("add in a git repository with flags and no terminal writes the same config as the stand-in run", () => {
    const dir = site({ config: fixture("empty.jsonc") });
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" };
    delete env.CLAUDECODE;
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { env, encoding: "utf8" });
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    git("add", "-A");
    git("commit", "-q", "-m", "site");
    const r = spawnSync(process.execPath, [join(PKG, "bin/opensignoff.js"), "add", "--yes", "--subdomain", "app", "--domain", "example.com", "--no-create-db", "--no-secrets"], { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(readFileSync(join(dir, "wrangler.jsonc"), "utf8"), fixture("empty.added.jsonc"));
    assert.match(r.stdout, /Skipped: the secrets/);
    assert.match(git("status", "--porcelain"), /opensignoff\//);
  });
});

describe("add: every refusal of section 4.1 changes nothing", () => {
  const empty = () => fixture("empty.jsonc");
  const cases: [string, () => { dir: string; flags?: Record<string, unknown>; git?: { status: number; stdout: string } }, RegExp][] = [
    ["no astro.config", () => ({ dir: site({ config: empty(), astro: null }) }), /No astro\.config/],
    ["no Cloudflare adapter in astro.config", () => ({ dir: site({ config: empty(), astro: 'import { defineConfig } from "astro/config";\nexport default defineConfig({});\n' }) }), /does not use the @astrojs\/cloudflare adapter/],
    ["adapter not installed", () => ({ dir: site({ config: empty(), adapter: null }) }), /not installed here\. Run npm install/],
    ["adapter 13.x", () => ({ dir: site({ config: empty(), adapter: "13.2.0" }) }), /@astrojs\/cloudflare 13\.2\.0 is installed; opensignoff supports 14\.x/],
    ["adapter 15.x", () => ({ dir: site({ config: empty(), adapter: "15.0.0" }) }), /15\.0\.0 is installed/],
    ["no Wrangler config", () => ({ dir: site({}) }), /No wrangler\.jsonc or wrangler\.json/],
    ["wrangler.toml", () => ({ dir: site({ config: 'name = "shop"\n', configName: "wrangler.toml" }) }), /wrangler\.toml/],
    ["cloudflare.config.ts (Vite plugin v2)", () => ({ dir: site({ config: empty(), files: { "cloudflare.config.ts": "export default {};\n" } }) }), /cloudflare\.config\.ts/],
    ["Pages project", () => ({ dir: site({ config: '{\n  "name": "shop",\n  "pages_build_output_dir": "./dist",\n  "compatibility_date": "2026-11-25"\n}\n' }) }), /Cloudflare Pages.*Move the site to Workers/s],
    ["custom main", () => ({ dir: site({ config: '{\n  "name": "shop",\n  "main": "./src/entry.ts",\n  "compatibility_date": "2026-11-25"\n}\n' }) }), /main is already a custom entry \(\.\/src\/entry\.ts\)[\s\S]*export \* from "opensignoff\/worker\/classes"/],
    ["src/worker.ts exists", () => ({ dir: site({ config: empty(), files: { "src/worker.ts": "export default {};\n" } }) }), /\.\/src\/worker\.ts already exists/],
    ["old compatibility_date", () => ({ dir: site({ config: '{\n  "name": "shop",\n  "compatibility_date": "2025-01-01"\n}\n' }) }), /compatibility_date is 2025-01-01; opensignoff needs 2026-11-25/],
    ["binding name clash", () => ({ dir: site({ config: '{\n  "name": "shop",\n  "compatibility_date": "2026-11-25",\n  "d1_databases": [{ "binding": "OS_DB", "database_name": "x" }]\n}\n' }) }), /already has "OS_DB"/],
    ["secret name clash", () => ({ dir: site({ config: '{\n  "name": "shop",\n  "compatibility_date": "2026-11-25",\n  "secrets": { "required": ["OS_SETUP_TOKEN"] }\n}\n' }) }), /already has "OS_SETUP_TOKEN"/],
    ["var name clash", () => ({ dir: site({ config: '{\n  "name": "shop",\n  "compatibility_date": "2026-11-25",\n  "vars": { "OS_APP_HOST": "x" }\n}\n' }) }), /already has "OS_APP_HOST"/],
    ["class name clash", () => ({ dir: site({ config: '{\n  "name": "shop",\n  "compatibility_date": "2026-11-25",\n  "durable_objects": { "bindings": [{ "name": "Q", "class_name": "ApprovalQueue" }] }\n}\n' }) }), /already has "ApprovalQueue"/],
    ["Workflow name clash", () => ({ dir: site({ config: '{\n  "name": "shop",\n  "compatibility_date": "2026-11-25",\n  "workflows": [{ "name": "app-example-com-event-delivery", "binding": "W", "class_name": "W" }]\n}\n' }) }), /already has "app-example-com-event-delivery"/],
    ["database name clash", () => ({ dir: site({ config: fixture("migrations.jsonc").replace("shop-site-db", "app-example-com-db") }) }), /already has "app-example-com-db"/],
    ["migrations tag clash", () => ({ dir: site({ config: '{\n  "name": "shop",\n  "compatibility_date": "2026-11-25",\n  "migrations": [{ "tag": "opensignoff-1", "new_sqlite_classes": ["X"] }]\n}\n' }) }), /already has "opensignoff-1"/],
    ["admin hostname already routed", () => ({ dir: site({ config: '{\n  "name": "shop",\n  "compatibility_date": "2026-11-25",\n  "routes": [{ "pattern": "app.example.com", "custom_domain": true }]\n}\n' }) }), /already has "app\.example\.com"/],
    ["run_worker_first not true", () => ({ dir: site({ config: '{\n  "name": "shop",\n  "compatibility_date": "2026-11-25",\n  "assets": { "run_worker_first": ["/api/*"] }\n}\n' }) }), /run_worker_first is \["\/api\/\*"\]/],
    ["assets binding with another name", () => ({ dir: site({ config: '{\n  "name": "shop",\n  "compatibility_date": "2026-11-25",\n  "assets": { "binding": "STATIC" }\n}\n' }) }), /assets\.binding is "STATIC"/],
    ["opensignoff/ exists", () => ({ dir: site({ config: empty(), files: { "opensignoff/package.json": "{}" } }) }), /run sync instead/],
    ["uncommitted changes", () => ({ dir: site({ config: empty() }), git: { status: 0, stdout: " M src/pages/index.astro\n" } }), /uncommitted changes/],
    ["not a git repository", () => ({ dir: site({ config: empty() }), git: { status: 128, stdout: "" } }), /not a git repository/],
    ["--yes without --subdomain (no silent default)", () => ({ dir: site({ config: fixture("exports.jsonc") }), flags: { yes: true } }), /admin subdomain is required[\s\S]*pass --subdomain/],
    ["--instance (the name comes from the admin address)", () => ({ dir: site({ config: empty() }), flags: { ...FLAGS, instance: "shop" } }), /--instance is not an option any more: the names of the database and Workflows come from the admin address/],
    ["--app-host (only the subdomain is asked)", () => ({ dir: site({ config: empty() }), flags: { ...FLAGS, "app-host": "app.example.com" } }), /--app-host is not an option any more: pass --subdomain/],
    ["a subdomain with a dot", () => ({ dir: site({ config: empty() }), flags: { ...FLAGS, subdomain: "admin.app" } }), /one DNS label[\s\S]*got "admin\.app"/],
    ["a subdomain with an underscore", () => ({ dir: site({ config: empty() }), flags: { ...FLAGS, subdomain: "my_app" } }), /one DNS label/],
    ["a subdomain ending in a hyphen", () => ({ dir: site({ config: empty() }), flags: { ...FLAGS, subdomain: "app-" } }), /one DNS label/],
    ["no domain in the site and no --domain", () => ({ dir: site({ config: empty() }), flags: { yes: true, subdomain: "app" } }), /name no domain\. Pass --domain[\s\S]*never guesses/],
    ["several domains and no --domain", () => ({ dir: site({ config: '{\n  "name": "shop",\n  "compatibility_date": "2026-11-25",\n  "routes": [{ "pattern": "example.com", "custom_domain": true }, "shop.example.org/*"]\n}\n' }), flags: { yes: true, subdomain: "app" } }), /several domains \(example\.com, shop\.example\.org\)\. Pass --domain/],
    ["a workers.dev domain", () => ({ dir: site({ config: empty() }), flags: { ...FLAGS, domain: "shop.workers.dev" } }), /Cloudflare preview domain/],
    ["admin host equal to the public host", () => ({ dir: site({ config: empty() }), flags: { ...FLAGS, "public-origin": "https://app.example.com" } }), /must differ/],
    ["public origin not https", () => ({ dir: site({ config: empty() }), flags: { ...FLAGS, "public-origin": "http://example.com" } }), /public origin must be https/],
    ["a local domain", () => ({ dir: site({ config: empty() }), flags: { ...FLAGS, domain: "localhost" } }), /domain localhost is a local host[\s\S]*opensignoff\.local\.json/],
    ["127.0.0.1 as the domain", () => ({ dir: site({ config: empty() }), flags: { ...FLAGS, domain: "127.0.0.1" } }), /127\.0\.0\.1 is a local host/],
    ["a local public origin", () => ({ dir: site({ config: empty() }), flags: { ...FLAGS, "public-origin": "http://localhost:4321" } }), /public origin http:\/\/localhost:4321 is a local host/],
    ["a local public origin over https", () => ({ dir: site({ config: empty() }), flags: { ...FLAGS, "public-origin": "https://shop.localhost" } }), /is a local host/],
  ];
  for (const [name, make, re] of cases) {
    test(name, async () => {
      const { dir, flags, git } = make();
      const before = existsSync(join(dir, "wrangler.jsonc")) ? readFileSync(join(dir, "wrangler.jsonc"), "utf8") : null;
      const t = io(dir, { git });
      assert.equal(await runAdd(flags ?? FLAGS, t, PKG), 1, t.text);
      assert.match(t.text, re);
      assert.match(t.text, /^Refused: /m);
      if (before !== null) assert.equal(readFileSync(join(dir, "wrangler.jsonc"), "utf8"), before);
      assert.ok(!existsSync(join(dir, "opensignoff/worker")), "no package folder");
      assert.equal(readFileSync(join(dir, "package.json"), "utf8"), PACKAGE_JSON);
      assert.ok(!t.calls.some((c) => c.cmd !== "git"), "no Wrangler call");
    });
  }

  test("a warning for env sections, and add goes ahead", async () => {
    const dir = site({ config: '{\n  "name": "shop",\n  "compatibility_date": "2026-11-25",\n  "env": { "staging": { "vars": { "X": "1" } } }\n}\n' });
    const t = io(dir);
    assert.equal(await runAdd(FLAGS, t, PKG), 0, t.text);
    assert.match(t.text, /Warning: The environments staging will lack opensignoff/);
  });
});

// Issue #156: the email binding (Cloudflare Email Service) only with --email,
// because Cloudflare needs Email Routing enabled and a verified address on
// the account before a Worker can bind it.
describe("the email binding: only with --email", () => {
  test("add --email adds OS_EMAIL and shows it in the plan", async () => {
    const dir = site({ config: fixture("exports.jsonc") });
    const t = io(dir);
    assert.equal(await runAdd({ ...FLAGS, email: true }, t, PKG), 0, t.text);
    assert.match(t.text, /\+ send_email: OS_EMAIL \(Cloudflare Email Service\)/);
    assert.doesNotMatch(t.text, /send_email: not added/);
    assert.deepEqual(parseJsonc(readFileSync(join(dir, "wrangler.jsonc"), "utf8")).send_email, [{ name: "OS_EMAIL" }]);
  });

  test("sync without --email leaves it out and says so; sync --email adds it, shown in the plan", async () => {
    const dir = site({ config: fixture("exports.jsonc") });
    assert.equal(await runAdd(FLAGS, io(dir), PKG), 0);
    const before = readFileSync(join(dir, "wrangler.jsonc"), "utf8");
    const t = io(dir);
    assert.equal(await runSync({ yes: true }, t, PKG), 0, t.text);
    assert.match(t.text, /send_email: not added \(needs Email Routing enabled and a verified address; rerun with --email\)/);
    assert.equal(readFileSync(join(dir, "wrangler.jsonc"), "utf8"), before, "nothing else to add, so the config is untouched");
    const t2 = io(dir);
    assert.equal(await runSync({ yes: true, email: true }, t2, PKG), 0, t2.text);
    assert.match(t2.text, /\+ send_email: OS_EMAIL \(Cloudflare Email Service\)/);
    assert.deepEqual(parseJsonc(readFileSync(join(dir, "wrangler.jsonc"), "utf8")).send_email, [{ name: "OS_EMAIL" }]);
    const t3 = io(dir);
    assert.equal(await runSync({ yes: true }, t3, PKG), 0, t3.text);
    assert.doesNotMatch(t3.text, /send_email/, "once it is there, sync says nothing about it");
  });

  test("parseArgs takes --email", () => {
    assert.equal(parseArgs(["sync", "--email"]).flags.email, true);
  });
});

// Issue #351: the backup bucket (the built-in backup destination) only with
// --backup-bucket, the same way: backups are optional.
describe("the backup bucket: only with --backup-bucket", () => {
  test("add --backup-bucket adds OS_BACKUP_BUCKET next to the files bucket", async () => {
    const dir = site({ config: fixture("exports.jsonc") });
    const t = io(dir);
    assert.equal(await runAdd({ ...FLAGS, "backup-bucket": true }, t, PKG), 0, t.text);
    assert.match(t.text, /\+ r2_buckets: OS_FILES \([^)]+-files\), OS_BACKUP_BUCKET \([^)]+-backups\)/);
    assert.doesNotMatch(t.text, /backup bucket was not added/);
    const buckets = parseJsonc(readFileSync(join(dir, "wrangler.jsonc"), "utf8")).r2_buckets;
    assert.deepEqual(buckets.map((b: { binding: string }) => b.binding), ["OS_FILES", "OS_BACKUP_BUCKET"]);
    assert.match(buckets[1].bucket_name, /-backups$/);
  });

  test("sync without it leaves it out and says so; sync --backup-bucket adds it; then sync says nothing", async () => {
    const dir = site({ config: fixture("exports.jsonc") });
    assert.equal(await runAdd(FLAGS, io(dir), PKG), 0);
    const before = readFileSync(join(dir, "wrangler.jsonc"), "utf8");
    const t = io(dir);
    assert.equal(await runSync({ yes: true }, t, PKG), 0, t.text);
    assert.match(t.text, /r2_buckets: the backup bucket was not added \(optional; rerun with --backup-bucket to keep backups in R2\)/);
    assert.equal(readFileSync(join(dir, "wrangler.jsonc"), "utf8"), before);
    const t2 = io(dir);
    assert.equal(await runSync({ yes: true, "backup-bucket": true }, t2, PKG), 0, t2.text);
    assert.match(t2.text, /\+ r2_buckets: OS_BACKUP_BUCKET \([^)]+-backups\)/);
    const t3 = io(dir);
    assert.equal(await runSync({ yes: true }, t3, PKG), 0, t3.text);
    assert.doesNotMatch(t3.text, /backup bucket/, "once it is there, sync says nothing about it");
  });

  test("parseArgs takes --backup-bucket", () => {
    assert.equal(parseArgs(["sync", "--backup-bucket"]).flags["backup-bucket"], true);
  });
});

// The next release in the tests: one more Durable Object class and binding.
function nextPackage(): string {
  const dir = join(work, "pkg-next");
  if (existsSync(dir)) return dir;
  cpSync(PKG, dir, { recursive: true });
  const req = JSON.parse(readFileSync(join(dir, "config/required.json"), "utf8"));
  req.durable_objects.bindings.push({ name: "OS_REPORTS", class_name: "ReportQueue" });
  req.exports.ReportQueue = { type: "durable-object", storage: "sqlite" };
  req.migrations.push({ tag: "opensignoff-2", new_sqlite_classes: ["ReportQueue"] });
  req.classes = [...req.classes, "ReportQueue"].sort();
  writeFileSync(join(dir, "config/required.json"), JSON.stringify(req, null, 2) + "\n");
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ ...pkg, version: "9.9.9" }, null, 2) + "\n");
  return dir;
}

describe("sync", () => {
  for (const name of ["exports", "migrations"]) {
    test(`adds one new class to an installed site (${name} form), byte for byte, and replaces the folder`, async () => {
      const dir = site({ config: fixture(`${name}.jsonc`) });
      assert.equal(await runAdd(FLAGS, io(dir), PKG), 0);
      writeFileSync(join(dir, "opensignoff", "stale.txt"), "from the old version\n");
      const added = readFileSync(join(dir, "wrangler.jsonc"), "utf8");
      const t = io(dir);
      assert.equal(await runSync({ yes: true }, t, nextPackage()), 0, t.text);
      const out = readFileSync(join(dir, "wrangler.jsonc"), "utf8");
      if (UPDATE) writeFileSync(join(FIXTURES, `${name}.synced.jsonc`), out);
      assert.equal(out, fixture(`${name}.synced.jsonc`));
      keepsEveryLine(added, out);
      assert.match(t.text, /opensignoff\/ 0\.0\.0 -> 9\.9\.9|opensignoff\/ \S+ -> 9\.9\.9/);
      assert.match(t.text, /\+ durable_objects: OS_REPORTS \(ReportQueue\)/);
      assert.equal(JSON.parse(readFileSync(join(dir, "opensignoff/package.json"), "utf8")).version, "9.9.9");
      assert.ok(!existsSync(join(dir, "opensignoff/stale.txt")), "the folder is replaced, not merged");
      assert.deepEqual(t.calls.map((c) => [c.cmd, ...c.args].join(" ")), ["git status --porcelain"], "sync checks git, and runs no Wrangler");
    });
  }

  test("nothing to add: the config is untouched; no to Apply changes nothing; no folder is refused", async () => {
    const dir = site({ config: fixture("empty.jsonc") });
    assert.equal(await runAdd(FLAGS, io(dir), PKG), 0);
    const added = readFileSync(join(dir, "wrangler.jsonc"), "utf8");
    const t = io(dir);
    assert.equal(await runSync({ yes: true }, t, PKG), 0, t.text);
    assert.match(t.text, /nothing to add/);
    assert.equal(readFileSync(join(dir, "wrangler.jsonc"), "utf8"), added);
    const no = io(dir, { tty: true, answers: ["n"] });
    assert.equal(await runSync({}, no, nextPackage()), 1);
    assert.equal(readFileSync(join(dir, "wrangler.jsonc"), "utf8"), added);
    const bare = io(site({ config: fixture("empty.jsonc") }));
    assert.equal(await runSync({ yes: true }, bare, PKG), 1);
    assert.match(bare.text, /Run add first/);
  });
});

describe("sync refusals", () => {
  const installed = async () => {
    const dir = site({ config: fixture("empty.jsonc") });
    assert.equal(await runAdd(FLAGS, io(dir), PKG), 0);
    return dir;
  };

  test("run from the site's own installed copy (npx opensignoff sync after npm install), it refuses and the folder stays", async () => {
    const dir = await installed();
    const before = readdirSync(join(dir, "opensignoff")).sort();
    const t = io(dir);
    assert.equal(await runSync({ yes: true }, t, join(dir, "opensignoff")), 1);
    assert.match(t.text, /npx github:morshedgit\/opensignoff#v<version> sync/);
    assert.deepEqual(readdirSync(join(dir, "opensignoff")).sort(), before);
    assert.ok(existsSync(join(dir, "opensignoff/worker/esbuild.wasm")));
  });

  test("another adapter major or uncommitted changes are refused", async () => {
    const dir = await installed();
    writeFileSync(join(dir, "node_modules/@astrojs/cloudflare/package.json"), JSON.stringify({ version: "15.1.0" }));
    const a = io(dir);
    assert.equal(await runSync({ yes: true }, a, nextPackage()), 1);
    assert.match(a.text, /15\.1\.0 is installed/);
    writeFileSync(join(dir, "node_modules/@astrojs/cloudflare/package.json"), JSON.stringify({ version: "14.5.0" }));
    const g = io(dir, { git: { status: 0, stdout: " M wrangler.jsonc\n" } });
    assert.equal(await runSync({ yes: true }, g, nextPackage()), 1);
    assert.match(g.text, /uncommitted changes/);
    assert.equal(JSON.parse(readFileSync(join(dir, "opensignoff/package.json"), "utf8")).version, built0());
  });
});

describe("pieces", () => {
  test("astro.config: a multi-line last import, integrations in a comment or twice, or no defineConfig are left for a person", () => {
    const manual = [
      'import a from "a";\nimport {\n  b,\n} from "./x.js";\nexport default defineConfig({});\n',
      'import a from "a";\n// integrations: [old()]\nexport default defineConfig({ integrations: [a()] });\n',
      'import a from "a";\nconst x = { integrations: [] };\nexport default defineConfig({ integrations: [a()] });\n',
      'import a from "a";\nexport default defineConfig({ integrations: list });\n',
      "export default {};\n",
    ];
    for (const text of manual) assert.deepEqual(editAstroConfig(text), { text, manual: true }, text);
    // A multi-line import that is not the last one is fine.
    assert.equal(editAstroConfig('import {\n  b,\n} from "./x.js";\nimport a from "a";\nexport default defineConfig({});\n').text, 'import {\n  b,\n} from "./x.js";\nimport a from "a";\nimport opensignoff from "opensignoff/astro";\nexport default defineConfig({\n  integrations: [opensignoff()],});\n');
  });

  test("add leaves an astro.config it cannot edit untouched and prints the two lines", async () => {
    const astro = 'import { defineConfig } from "astro/config";\nimport cloudflare from "@astrojs/cloudflare";\nimport {\n  helper,\n} from "./helper.js";\nexport default defineConfig({ adapter: cloudflare() });\n';
    const dir = site({ config: fixture("empty.jsonc"), astro });
    const t = io(dir);
    assert.equal(await runAdd(FLAGS, t, PKG), 0, t.text);
    assert.equal(readFileSync(join(dir, "astro.config.mjs"), "utf8"), astro);
    assert.match(t.text, /add these two lines by hand:\n {4}import opensignoff from "opensignoff\/astro";\n {4}integrations: \[opensignoff\(\)\],/);
  });

  test("a write that fails half-way says what was written and how to undo it, with no stack trace", async () => {
    const dir = site({ config: fixture("empty.jsonc"), files: { ".gitignore/keep": "" } });
    const t = io(dir);
    assert.equal(await runAdd(FLAGS, t, PKG), 1);
    assert.match(t.text, /^Refused: add stopped while writing \.gitignore: /m);
    assert.match(t.text, /Written before it: wrangler\.jsonc, src\/worker\.ts, astro\.config\.mjs, opensignoff, package\.json\./);
    assert.match(t.text, /To undo everything add wrote: git checkout -- wrangler\.jsonc astro\.config\.mjs package\.json \.gitignore && git clean -fdx -- src\/worker\.ts opensignoff$/m);
    assert.doesNotMatch(t.text, /\n\s+at /, "no stack trace");
    assert.ok(!t.calls.some((c) => c.cmd !== "git" && !c.args.includes("list")), "no Wrangler step after a failed write (only the read-only account lookup before it)");
  });

  test("release --out refuses the repo, a folder above it and a folder of other files", () => {
    assert.match(outProblem(ROOT) ?? "", /this repository or a folder above it/);
    assert.match(outProblem(join(ROOT, "..")) ?? "", /folder above it/);
    const other = join(work, "other");
    mkdirSync(other);
    writeFileSync(join(other, "notes.txt"), "mine\n");
    assert.match(outProblem(other) ?? "", /holds other files/);
    assert.equal(outProblem(join(work, "does-not-exist")), null);
    assert.equal(outProblem(PKG), null, "an earlier package build may be rebuilt");
  });

  test("the integration injects the reserved /_os/ server route, so a static site still gets a Worker; the route file ships", async () => {
    const routes: any[] = [];
    opensignoff().hooks["astro:config:setup"]({ command: "build", config: { root: new URL(`file:///${work.replace(/\\/g, "/")}/`) }, updateConfig() {}, injectRoute: (r: any) => routes.push(r), logger: { info() {} } } as any);
    assert.equal(routes.length, 1);
    assert.equal(routes[0].pattern, "/_os/[...rest]");
    assert.equal(routes[0].prerender, false);
    assert.equal(fileURLToPath(routes[0].entrypoint), fileURLToPath(new URL("../package/astro/reserved.js", import.meta.url)));
    assert.ok(existsSync(join(PKG, "astro/reserved.js")), "the release ships it");
    const mod = await import(new URL("../package/astro/reserved.js", import.meta.url).href);
    assert.equal(mod.prerender, false);
    const r = mod.ALL();
    assert.equal(r.status, 404);
  });

  test("the kernel's public origin: https, or http only on localhost", async () => {
    const { publicOrigin } = await import("../worker/kernel/public-site.ts");
    const cases: [string, string | null][] = [
      ["https://example.com", "https://example.com"],
      ["https://example.com/", "https://example.com"],
      ["http://localhost:4321", "http://localhost:4321"],
      ["http://site.localhost:4321", "http://site.localhost:4321"],
      ["http://example.com", null],
      ["http://127.0.0.1:4321", null],
      ["http://localhost.example.com", null],
      ["ftp://localhost", null],
      ["", null],
    ];
    for (const [raw, want] of cases) assert.equal(publicOrigin({ PUBLIC_ORIGIN: raw }), want, raw);
  });

  test("the dev middleware passes a path it cannot decode on to the next handler", () => {
    let plugins: any[] = [];
    opensignoff().hooks["astro:config:setup"]({ command: "dev", config: { root: new URL(`file:///${work.replace(/\\/g, "/")}/`) }, updateConfig: (c: any) => (plugins = c.vite.plugins), injectRoute() {}, logger: { info() {} } } as any);
    let mw: any;
    plugins.find((p) => p.name === "opensignoff:shell").configureServer({ middlewares: { use: (f: any) => (mw = f) } });
    let next = 0;
    mw({ url: "/_os/app/%E0%A4%A" }, {}, () => next++);
    assert.equal(next, 1);
    // A path outside /_os/app/ is not the middleware's either.
    mw({ url: "/about/" }, {}, () => next++);
    assert.equal(next, 2);
  });

  test("the rate-limit base matches scripts/predeploy-check.ts", () => {
    for (const name of ["shop", "example", "a", "release-test", "x".repeat(40)]) assert.equal(cliBase(name), instanceRateLimitBase(name), name);
  });

  test("astro.config edits: an existing list, an empty one, none, and a file add cannot edit", () => {
    assert.equal(editAstroConfig('import a from "a";\nexport default defineConfig({ integrations: [a()] });\n').text, 'import a from "a";\nimport opensignoff from "opensignoff/astro";\nexport default defineConfig({ integrations: [opensignoff(), a()] });\n');
    assert.equal(editAstroConfig('import a from "a";\nexport default defineConfig({ integrations: [] });\n').text, 'import a from "a";\nimport opensignoff from "opensignoff/astro";\nexport default defineConfig({ integrations: [opensignoff()] });\n');
    assert.equal(editAstroConfig("export default {};\n").manual, true);
    const done = 'import opensignoff from "opensignoff/astro";\n';
    assert.equal(editAstroConfig(done).text, done);
  });

  test("arguments", () => {
    assert.deepEqual(parseArgs(["add", "--subdomain", "app", "--yes", "--domain=example.com"]), { command: "add", flags: { subdomain: "app", yes: true, domain: "example.com" }, errors: [] });
    // --instance and --app-host still take their value, so add can refuse them plainly.
    assert.deepEqual(parseArgs(["add", "--instance", "shop"]), { command: "add", flags: { instance: "shop" }, errors: [] });
    assert.deepEqual(parseArgs(["add", "--force"]).errors, ["Unknown argument: --force."]);
    assert.deepEqual(parseArgs(["add", "--subdomain"]).errors, ["--subdomain needs a value."]);
  });

  test("the virtual module: the local hosts under dev, null otherwise", () => {
    const p = localModulePlugin({ appHost: "app.localhost", publicOrigin: "http://localhost:4321" });
    const id = p.resolveId(VIRTUAL_LOCAL);
    assert.equal(p.load(id), 'export default {"appHost":"app.localhost","publicOrigin":"http://localhost:4321"};');
    assert.equal(localModulePlugin(null).load(id), "export default null;");
    assert.equal(p.resolveId("other"), undefined);
  });

  test("required.json carries the contract digest and the test-only names", () => {
    assert.deepEqual(required.test_only_names, [...TEST_ONLY]);
    assert.equal(required.contract_digest, readFileSync(join(PKG, "shell/contract-digest.txt"), "utf8").trim());
  });
});

// A site after add and astro build: the output config (as the adapter writes
// it, through the redirect file) and the client output with the shell.
function builtSite() {
  const dir = site({ config: fixture("empty.added.jsonc"), files: { "src/worker.ts": WORKER_ENTRY } });
  // A site that also took the email binding (add --email, issue #156).
  const config = { ...parseJsonc(fixture("empty.added.jsonc")), send_email: [{ name: "OS_EMAIL" }], main: "entry.mjs", assets: { directory: "../client", binding: "ASSETS", run_worker_first: true }, exports: { ...parseJsonc(fixture("empty.added.jsonc")).exports }, migrations: [] };
  mkdirSync(join(dir, "dist/server"), { recursive: true });
  mkdirSync(join(dir, "dist/client"), { recursive: true });
  mkdirSync(join(dir, ".wrangler/deploy"), { recursive: true });
  writeFileSync(join(dir, "dist/server/wrangler.json"), JSON.stringify(config, null, 2));
  writeFileSync(join(dir, ".wrangler/deploy/config.json"), JSON.stringify({ configPath: "../../dist/server/wrangler.json" }));
  // What check reads of the installed package.
  mkdirSync(join(dir, "opensignoff/config"), { recursive: true });
  cpSync(join(PKG, "config/required.json"), join(dir, "opensignoff/config/required.json"));
  return { dir, config, client: join(dir, "dist/client") };
}

describe("build checks (section 9)", () => {
  test("the integration copies the shell into the client output, and a good build passes", () => {
    const b = builtSite();
    const r = afterBuild(b.dir, b.client, PKG);
    assert.deepEqual(r, { problems: [], warnings: [] });
    assert.equal(readFileSync(join(b.client, "_os/app/index.html"), "utf8"), readFileSync(join(PKG, "shell/index.html"), "utf8"));
    const t = io(b.dir);
    assert.equal(runCheck({}, t), 0, t.text);
    assert.match(t.text, /passes/);
  });

  const good = () => {
    const b = builtSite();
    cpSync(join(PKG, "shell"), join(b.client, "_os/app"), { recursive: true });
    return b;
  };
  const check = (b: ReturnType<typeof builtSite>, config: any, entrySource?: string) => checkOutput({ config, required, clientDir: b.client, entrySource });
  const mutations: [string, (c: any, b: ReturnType<typeof builtSite>) => void, RegExp][] = [
    ["a test-only var", (c) => (c.vars.SPIKE_ROUTES = "1"), /test-only name SPIKE_ROUTES/],
    ["a test-only var with the prefix", (c) => (c.vars.OS_FAKE_CORE_ON = "1"), /test-only name OS_FAKE_CORE_ON/],
    ["keep_vars", (c) => (c.keep_vars = true), /keep_vars/],
    ["secrets.required without the kernel's", (c) => (c.secrets = { required: ["STRIPE_KEY"] }), /secrets\.required lacks OS_VAULT_KEY/],
    ["a missing binding", (c) => (c.worker_loaders = []), /worker_loaders lacks OS_LOADER/],
    ["a missing Durable Object binding", (c) => c.durable_objects.bindings.pop(), /durable_objects lacks OS_APPROVAL_QUEUE/],
    ["a class in neither exports nor migrations", (c) => delete c.exports.ApprovalQueue, /ApprovalQueue is in neither exports nor migrations/],
    ["a missing Workflow", (c) => c.workflows.pop(), /workflows lacks OS_EVENT_DELIVERY/],
    ["a Workflow of another instance", (c) => (c.workflows[0].name = "other-approval-ticket"), /workflows lacks OS_TICKETS \(TicketWorkflow, app-example-com-approval-ticket\)/],
    ["a missing rate limit", (c) => (c.ratelimits = []), /ratelimits lacks OS_FORM_GATE/],
    ["no kernel cron", (c) => (c.triggers.crons = ["0 * * * *"]), /triggers\.crons lacks/],
    ["an old compatibility_date", (c) => (c.compatibility_date = "2026-01-01"), /compatibility_date is 2026-01-01/],
    ["run_worker_first not true", (c) => (c.assets.run_worker_first = false), /run_worker_first must be exactly true/],
    ["another assets binding", (c) => (c.assets.binding = "STATIC"), /assets\.binding must be ASSETS/],
    ["an app host with a scheme", (c) => (c.vars.OS_APP_HOST = "https://app.example.com"), /OS_APP_HOST must be a bare hostname/],
    ["no custom domain route for the app host", (c) => (c.routes = []), /No custom_domain route for OS_APP_HOST/],
    ["an http public origin", (c) => (c.vars.OS_PUBLIC_ORIGIN = "http://example.com"), /OS_PUBLIC_ORIGIN must be an https origin/],
    ["a public origin with a path", (c) => (c.vars.OS_PUBLIC_ORIGIN = "https://example.com/shop"), /OS_PUBLIC_ORIGIN must be an https origin with no path/],
    ["the same host twice", (c) => ((c.vars.OS_APP_HOST = "example.com"), (c.routes = [{ pattern: "example.com", custom_domain: true }])), /must differ/],
    ["localhost in a production build", (c) => ((c.vars.OS_APP_HOST = "app.localhost"), (c.routes = [{ pattern: "app.localhost", custom_domain: true }])), /OS_APP_HOST is a local host/],
    ["no shell in the client output", (_c, b) => rmSync(join(b.client, "_os"), { recursive: true }), /shell is not in the client output/],
    ["a stale shell digest", (_c, b) => writeFileSync(join(b.client, "_os/app/contract-digest.txt"), `${"0".repeat(64)}\n`), /a stale copy/],
    ["a .dev.vars in the uploaded assets", (_c, b) => writeFileSync(join(b.client, ".dev.vars"), "OS_VAULT_KEY=x\n"), /\.dev\.vars is in the uploaded assets/],
  ];
  for (const [name, mutate, re] of mutations) {
    test(`refuses ${name}`, () => {
      const b = good();
      assert.deepEqual(check(b, b.config).problems, [], "the unchanged build passes");
      const c = structuredClone(b.config);
      mutate(c, b);
      const r = check(b, c);
      assert.ok(r.problems.some((p: string) => re.test(p)), r.problems.join("\n"));
    });
  }

  test("a build without the email binding passes with a warning: no email channel (issue #156)", () => {
    const b = good();
    const c = structuredClone(b.config);
    delete c.send_email;
    const r = check(b, c);
    assert.deepEqual(r.problems, []);
    assert.ok(r.warnings.some((w: string) => /send_email lacks OS_EMAIL/.test(w)), r.warnings.join("\n"));
    assert.ok(!check(b, b.config).warnings.some((w: string) => /send_email/.test(w)));
  });

  test("a shadowed kernel class in the Worker entry fails; export * alone passes", () => {
    const b = good();
    const shadow = `${WORKER_ENTRY}\nexport class ApprovalQueue {}\n`;
    assert.ok(check(b, b.config, shadow).problems.some((p: string) => /exports its own ApprovalQueue/.test(p)));
    assert.deepEqual(shadowedClasses(WORKER_ENTRY, required.classes), []);
    assert.deepEqual(shadowedClasses('export { Mine as CrmStub } from "./mine";\n// export class TicketWorkflow {}\n', required.classes), ["CrmStub"]);
    // Through the integration, from the site's own entry file.
    writeFileSync(join(b.dir, "src/worker.ts"), shadow);
    assert.ok(afterBuild(b.dir, b.client, PKG).problems.some((p: string) => /exports its own ApprovalQueue/.test(p)));
  });

  test("an assets-only build (no main) is named plainly, before any binding problem", () => {
    const b = good();
    const c = structuredClone(b.config);
    delete c.main;
    delete c.assets.binding;
    const r = check(b, c);
    assert.equal(r.problems.length, 1, r.problems.join("\n"));
    assert.match(r.problems[0], /The build produced no Worker/);
  });

  test("a _headers rule that reaches the shell is a warning, not a failure", () => {
    const b = good();
    writeFileSync(join(b.client, "_headers"), "/*\n  X-Site: 1\n/_astro/*\n  Cache-Control: immutable\n");
    const r = check(b, b.config);
    assert.deepEqual(r.problems, []);
    assert.deepEqual(r.warnings.length, 1);
    assert.deepEqual(headersRulesForShell("/*\n  a: b\n/_os/app/*\n  c: d\n/blog/:slug\n  e: f\n"), ["/*", "/_os/app/*"]);
  });

  test("check by hand fails with the problems and exit 1", () => {
    const b = good();
    const c = structuredClone(b.config);
    c.keep_vars = true;
    writeFileSync(join(b.dir, "dist/server/wrangler.json"), JSON.stringify(c));
    const t = io(b.dir);
    assert.equal(runCheck({}, t), 1);
    assert.match(t.text, /Refused: keep_vars/);
  });
});

describe("one name from the admin address (issue #147)", () => {
  test("instanceFromHost: normal, upper case, trailing dot, digit start, punycode, long", () => {
    const cases: [string, string][] = [
      ["app.example.com", "app-example-com"],
      ["APP.Example.COM", "app-example-com"],
      ["app.example.com.", "app-example-com"],
      ["admin.shop.example.co.uk", "admin-shop-example-co-uk"],
      ["1app.example.com", "h-1app-example-com"],
      ["9.example.com", "h-9-example-com"],
      ["app.xn--bcher-kva.example", "app-xn--bcher-kva-example"],
      ["xn--80ak6aa92e.example.com", "xn--80ak6aa92e-example-com"],
    ];
    for (const [host, want] of cases) {
      assert.equal(instanceFromHost(host), want, host);
      assert.match(want, INSTANCE_PATTERN, want);
    }
    const long1 = "admin.a-very-long-business-name-for-testing.example.com";
    const long2 = "admin.a-very-long-business-name-for-testing.example.org";
    const a = instanceFromHost(long1)!;
    const b = instanceFromHost(long2)!;
    assert.ok(a.length <= 40 && b.length <= 40, `${a} ${b}`);
    assert.match(a, INSTANCE_PATTERN);
    assert.match(b, INSTANCE_PATTERN);
    assert.notEqual(a, b, "two long hosts stay apart");
    assert.equal(instanceFromHost(long1), a, "stable");
    assert.ok(a.startsWith("admin-a-very-long-business-name"), a);
    assert.equal(instanceFromHost(`${long1}.`), a, "a trailing dot is the same host");
    // A host of exactly 40 characters is not cut; 41 is.
    assert.equal(instanceFromHost(`a${"b".repeat(35)}.com`), `a${"b".repeat(35)}-com`);
    assert.match(instanceFromHost(`a${"b".repeat(36)}.com`)!, /^ab{31}-[0-9a-z]{7}$/);
    // A cut that lands on a hyphen does not leave two before the hash.
    assert.doesNotMatch(instanceFromHost(`${"a".repeat(31)}.${"b".repeat(20)}.com`)!, /--/);
    // Dots and hyphens give the same name: the account check is the backstop.
    assert.equal(instanceFromHost("a-b.example.com"), instanceFromHost("a.b-example.com"));
    assert.equal(instanceFromHost(""), null);
    assert.equal(instanceFromHost("..."), null);
  });

  test("siteDomains: one, www, several, none, the astro site setting", () => {
    const astroSite = 'import { defineConfig } from "astro/config";\nexport default defineConfig({ site: "https://www.example.net/blog" });\n';
    assert.deepEqual(siteDomains({ routes: [{ pattern: "example.com", custom_domain: true }] }), [{ domain: "example.com", origin: "https://example.com" }]);
    assert.deepEqual(siteDomains({ routes: [{ pattern: "example.com", custom_domain: true }, { pattern: "www.example.com/*", zone_name: "example.com" }] }), [{ domain: "example.com", origin: "https://example.com" }]);
    assert.deepEqual(siteDomains({ routes: ["www.example.com/*"] }), [{ domain: "example.com", origin: "https://www.example.com" }], "only www routed: the origin keeps www");
    assert.deepEqual(siteDomains({ route: "https://*.example.com/*" }), [{ domain: "example.com", origin: "https://example.com" }]);
    assert.deepEqual(siteDomains({ routes: ["example.com/*", "shop.example.org/*"] }).map((d) => d.domain), ["example.com", "shop.example.org"]);
    assert.deepEqual(siteDomains({ routes: ["shop.workers.dev/*", "localhost/*"] }), []);
    assert.deepEqual(siteDomains({}), []);
    assert.deepEqual(siteDomains({}, astroSite), [{ domain: "example.net", origin: "https://www.example.net" }]);
    assert.deepEqual(siteDomains({ routes: ["example.com/*"] }, astroSite).map((d) => d.domain), ["example.com"], "routes win over the astro site");
    assert.deepEqual(siteDomains({}, '// site: "https://example.org"\nexport default defineConfig({});\n'), [], "a commented-out site is not read");
    assert.deepEqual(siteDomains({}, 'export default defineConfig({ site: process.env.SITE });\n'), []);
  });

  test("add takes the domain from the astro site setting when the routes name none", async () => {
    const astro = ASTRO_CONFIG.replace('output: "server",', 'output: "server",\n  site: "https://example.com",');
    const dir = site({ config: fixture("empty.jsonc"), astro });
    const t = io(dir);
    assert.equal(await runAdd({ yes: true, subdomain: "app" }, t, PKG), 0, t.text);
    assert.equal(readFileSync(join(dir, "wrangler.jsonc"), "utf8"), fixture("empty.added.jsonc"));
  });

  test("several domains in a terminal: add asks which one", async () => {
    const dir = site({ config: '{\n  "name": "shop",\n  "compatibility_date": "2026-11-25",\n  "routes": ["example.com/*", "example.org/*"]\n}\n' });
    const t = io(dir, { tty: true, answers: ["example.org", "admin", "n"] });
    assert.equal(await runAdd({}, t, PKG), 1);
    assert.deepEqual(t.questions, ["The site has several domains (example.com, example.org). Which one gets the admin app? ", "Admin subdomain (required; the admin address is <subdomain>.example.org) [app]: ", "Apply? (y/n) "]);
    assert.match(t.text, /Admin address: admin\.example\.org; public origin: https:\/\/example\.org/);
    assert.match(t.text, /Cloudflare names \(from admin\.example\.org\): admin-example-org-db/);
  });

  test("--public-origin overrides the default", async () => {
    const dir = site({ config: fixture("exports.jsonc") });
    const t = io(dir);
    assert.equal(await runAdd({ ...FLAGS, "public-origin": "https://www.example.com" }, t, PKG), 0, t.text);
    assert.equal(parseJsonc(readFileSync(join(dir, "wrangler.jsonc"), "utf8")).vars.OS_PUBLIC_ORIGIN, "https://www.example.com");
  });

  test("the account lookup parses Wrangler's output like scripts/predeploy-check.ts", () => {
    for (const s of ["", "[]", 'Wrangler 4\n[{"name":"a"}]', "[{", "{}", "no list", '[{"name":"a"}]\n']) assert.deepEqual(cliParseList(s), parseWranglerList(s), s);
  });
});

describe("add: the account check before anything is written (issue #147)", () => {
  const untouched = (dir: string) => {
    assert.equal(readFileSync(join(dir, "wrangler.jsonc"), "utf8"), fixture("empty.jsonc"));
    assert.ok(!existsSync(join(dir, "opensignoff")));
  };

  test("names not on the account: add goes ahead and lists every Workflow page", async () => {
    const dir = site({ config: fixture("empty.jsonc") });
    const t = io(dir, { account: { databases: [{ name: "other-db" }], workflows: [{ name: "other-approval-ticket", script_name: "other" }] } });
    assert.equal(await runAdd(FLAGS, t, PKG), 0, t.text);
    assert.deepEqual(t.calls.map((c) => [c.cmd, ...c.args].join(" ")), ["git status --porcelain", "npx wrangler d1 list --json", "npx wrangler workflows list --json --per-page 100 --page 1", "npx wrangler workflows list --json --per-page 100 --page 2", "npx wrangler auth token --json", "npx wrangler d1 create app-example-com-db"]);
    assert.doesNotMatch(t.text, /Warning: add could not/);
  });

  test("a leftover database under --yes: stop, nothing written, the delete command printed", async () => {
    const dir = site({ config: fixture("empty.jsonc") });
    const t = io(dir, { account: { databases: [{ name: "app-example-com-db" }], workflows: [] } });
    assert.equal(await runAdd(FLAGS, t, PKG), 1);
    assert.match(t.text, /An earlier install for app\.example\.com exists on this account \(possibly a leftover\): app-example-com-db/);
    assert.match(t.text, /Refused: Stopped: [\s\S]*deleting the database deletes its data[\s\S]*npx wrangler d1 delete app-example-com-db/);
    assert.doesNotMatch(t.text, /workflows delete/, "only what was found");
    assert.deepEqual(t.questions, [], "--yes never means reuse");
    assert.ok(!t.calls.some((c) => c.args.includes("create")));
    untouched(dir);
  });

  test("an earlier install of this site in a terminal: no stops, yes reuses it and skips d1 create", async () => {
    const account = { databases: [{ name: "app-example-com-db" }], workflows: [{ name: "app-example-com-approval-ticket", script_name: "shop" }] };
    const no = site({ config: fixture("empty.jsonc") });
    const tn = io(no, { tty: true, account, answers: ["n"] });
    assert.equal(await runAdd({ subdomain: "app", domain: "example.com" }, tn, PKG), 1);
    assert.deepEqual(tn.questions, ["Reuse them? (y/n) "]);
    assert.match(tn.text, /npx wrangler d1 delete app-example-com-db\n {2}npx wrangler workflows delete app-example-com-approval-ticket/);
    untouched(no);

    const dir = site({ config: fixture("empty.jsonc") });
    const t = io(dir, { tty: true, account, answers: ["y", "y", "n"] });
    assert.equal(await runAdd({ subdomain: "app", domain: "example.com" }, t, PKG), 0, t.text);
    assert.deepEqual(t.questions, ["Reuse them? (y/n) ", "Apply? (y/n) ", "Set the secrets now? (y/n) "]);
    assert.match(t.text, /Kept: the existing database app-example-com-db, reused/);
    assert.ok(!t.calls.some((c) => c.args.includes("create")));
    assert.equal(readFileSync(join(dir, "wrangler.jsonc"), "utf8"), fixture("empty.added.jsonc"));
  });

  test("a Workflow of the derived name under another Worker: refused, no reuse offered", async () => {
    const dir = site({ config: fixture("empty.jsonc") });
    const t = io(dir, { tty: true, account: { databases: [], workflows: [{ name: "app-example-com-event-delivery", script_name: "old-site" }] } });
    assert.equal(await runAdd({ subdomain: "app", domain: "example.com" }, t, PKG), 1);
    assert.match(t.text, /app-example-com-event-delivery \(Worker old-site\) already exists on this account under another Worker[\s\S]*npx wrangler workflows delete app-example-com-event-delivery/);
    assert.deepEqual(t.questions, []);
    untouched(dir);
  });

  test("run by an agent or with --no-create-db: no lookup, a note instead", async () => {
    for (const [flags, env, why] of [[{ ...FLAGS, "no-create-db": true }, {}, "--no-create-db"], [FLAGS, { CLAUDECODE: "1" }, "run by an agent"]] as const) {
      const dir = site({ config: fixture("empty.jsonc") });
      const t = io(dir, { env, account: { databases: [{ name: "app-example-com-db" }], workflows: [] } });
      assert.equal(await runAdd(flags, t, PKG), 0, t.text);
      assert.ok(!t.calls.some((c) => c.args.includes("list")), why);
      assert.match(t.text, new RegExp(`Note: the Cloudflare account was not checked for app-example-com-db and the Workflows \\(${why}\\)`));
    }
  });
});

describe("sync and check keep the recorded name (issue #147)", () => {
  test("sync keeps the recorded database after OS_APP_HOST changed, and warns", async () => {
    const dir = site({ config: fixture("exports.jsonc") });
    assert.equal(await runAdd(FLAGS, io(dir), PKG), 0);
    const p = join(dir, "wrangler.jsonc");
    writeFileSync(p, readFileSync(p, "utf8").replace('"OS_APP_HOST": "app.example.com"', '"OS_APP_HOST": "admin.example.com"'));
    const t = io(dir);
    assert.equal(await runSync({ yes: true }, t, nextPackage()), 0, t.text);
    const cfg = parseJsonc(readFileSync(p, "utf8"));
    assert.equal(cfg.d1_databases.find((d: any) => d.binding === "OS_DB").database_name, "app-example-com-db");
    assert.deepEqual(cfg.workflows.map((w: any) => w.name), ["app-example-com-approval-ticket", "app-example-com-plugin-workflow", "app-example-com-event-delivery"]);
    assert.match(t.text, /Warning: The admin address OS_APP_HOST admin\.example\.com would give the name admin-example-com, but this site's data is recorded under app-example-com[\s\S]*the data stays with app-example-com/);
    // Unchanged address: no warning.
    const same = site({ config: fixture("exports.jsonc") });
    assert.equal(await runAdd(FLAGS, io(same), PKG), 0);
    const s = io(same);
    assert.equal(await runSync({ yes: true }, s, nextPackage()), 0, s.text);
    assert.doesNotMatch(s.text, /Warning: The admin address/);
  });

  test("a site set up with its own instance name (0.2.0) keeps it on sync", async () => {
    const text = fixture("empty.added.jsonc").replace(/app-example-com/g, "shop");
    const dir = site({ config: text, files: { "opensignoff/package.json": '{ "version": "0.2.0" }\n' } });
    const t = io(dir);
    assert.equal(await runSync({ yes: true }, t, PKG), 0, t.text);
    assert.match(t.text, /nothing to add/);
    assert.equal(readFileSync(join(dir, "wrangler.jsonc"), "utf8"), text);
    assert.match(t.text, /recorded under shop/);
  });

  test("the build check warns (not fails) on a changed admin address, but not under dev", () => {
    const config = parseJsonc(fixture("empty.added.jsonc"));
    assert.equal(recordedNameWarning(config, required), null);
    config.vars.OS_APP_HOST = "admin.example.com";
    config.routes = [{ pattern: "admin.example.com", custom_domain: true }];
    assert.match(recordedNameWarning(config, required)!, /would give the name admin-example-com/);
    const full = { ...config, main: "entry.mjs" };
    const r = checkOutput({ config: full, required });
    assert.ok(r.warnings.some((w: string) => /data stays with app-example-com/.test(w)), r.warnings.join("\n"));
    assert.ok(!r.problems.some((p: string) => /admin address/.test(p)));
    const local = { ...full, vars: { ...full.vars, OS_APP_HOST: "app.localhost", OS_PUBLIC_ORIGIN: "http://localhost:4321" } };
    assert.ok(!checkOutput({ config: local, required, local: true }).warnings.some((w: string) => /admin address/.test(w)));
  });
});

describe("add keeps the site's own domains in routes (issue #151)", () => {
  const LOGIN = { databases: [], workflows: [] };
  const routesOf = (dir: string) => parseJsonc(readFileSync(join(dir, "wrangler.jsonc"), "utf8")).routes;
  const cd = (host: string) => ({ pattern: host, custom_domain: true });

  test("no routes and --domain example.com, no login: both hosts in routes, and the plan names them and why", async () => {
    const dir = site({ config: fixture("empty.jsonc") });
    const t = io(dir);
    assert.equal(await runAdd(FLAGS, t, PKG), 0, t.text);
    assert.deepEqual(routesOf(dir), [cd("example.com"), cd("app.example.com")]);
    assert.match(t.text, /routes after add, so the domains the next deploy keeps: example\.com \(custom domain\), app\.example\.com \(custom domain\)\. A deploy removes any custom domain not in this list\./);
    assert.match(t.text, /Note: add could not read the custom domains the site's Worker has now \(no Wrangler login\)\. If the site serves any domain not listed above/);
    assert.match(t.text, /Warning: The deploy points example\.com at this Worker\. In CI, without a terminal, Wrangler replaces any DNS record or other Worker serving it without asking\. If the public site is served from somewhere else, take it out of routes before deploying\./);
    assert.match(t.text, /"workers_dev": true/, "the workers.dev address the routes turn off is named");
    assert.ok(t.text.indexOf("routes after add") < t.text.indexOf("Done: the files above are written"), "in the plan, before anything is written");
  });

  test("run by an agent: no account read, the public domain is still kept, and the line names every domain kept", async () => {
    const dir = site({ config: fixture("empty.jsonc") });
    const t = io(dir, { env: { CLAUDECODE: "1" }, cf: { token: "tok-secret" } });
    assert.equal(await runAdd(FLAGS, t, PKG), 0, t.text);
    assert.deepEqual(routesOf(dir), [cd("example.com"), cd("app.example.com")]);
    assert.deepEqual(t.fetches, []);
    assert.ok(!t.calls.some((c) => c.args.includes("auth")));
    assert.match(t.text, /could not read the custom domains the site's Worker has now \(run by an agent\)/);
    assert.match(t.text, /Warning: The deploy points example\.com at this Worker\. In CI/);
    assert.match(t.text, /domains the next deploy keeps: example\.com \(custom domain\), app\.example\.com \(custom domain\)\. A deploy removes any custom domain not in this list/);
  });

  test("with a login: the Worker's custom domains are read and kept, the token is never printed", async () => {
    const dir = site({ config: fixture("empty.jsonc") });
    const domains = [{ hostname: "example.com", service: "shop", environment: "production" }, { hostname: "www.example.com", service: "shop" }, { hostname: "other.example.org", service: "another-worker" }];
    const t = io(dir, { account: LOGIN, cf: { token: "tok-secret", domains } });
    assert.equal(await runAdd(FLAGS, t, PKG), 0, t.text);
    assert.deepEqual(routesOf(dir), [cd("example.com"), cd("www.example.com"), cd("app.example.com")]);
    assert.equal(t.fetches.length, 1);
    assert.equal(t.fetches[0].url, `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/domains?service=shop&page=1&per_page=100`);
    assert.equal(t.fetches[0].headers.Authorization, "Bearer tok-secret");
    assert.ok(!t.text.includes("tok-secret"), "the token is never printed");
    assert.match(t.text, /\+ routes: example\.com, www\.example\.com \(the site's custom domains, kept\)/);
    assert.match(t.text, /domains the next deploy keeps: example\.com \(custom domain\), www\.example\.com \(custom domain\), app\.example\.com \(custom domain\)/);
    assert.doesNotMatch(t.text, /could not read/);
    assert.doesNotMatch(t.text, /The deploy points/, "example.com is already this Worker's custom domain");
  });

  test("the config's account_id is used; a public host the Worker does not serve yet is named", async () => {
    const dir = site({ config: '{\n  "name": "shop",\n  "account_id": "fedcba9876543210fedcba9876543210",\n  "compatibility_date": "2026-11-25"\n}\n' });
    const t = io(dir, { account: LOGIN, cf: { token: "tok", accounts: [{ id: ACCOUNT_ID }, { id: "1".repeat(32) }], domains: [] } });
    assert.equal(await runAdd(FLAGS, t, PKG), 0, t.text);
    assert.ok(!t.calls.some((c) => c.args.includes("whoami")), "no account lookup when the config names one");
    assert.match(t.fetches[0].url, /accounts\/fedcba9876543210fedcba9876543210\/workers\/domains/);
    assert.deepEqual(routesOf(dir), [cd("example.com"), cd("app.example.com")]);
    assert.match(t.text, /Warning: The deploy points example\.com at this Worker \(it is not a custom domain of the Worker shop now\)\. In CI, without a terminal, Wrangler replaces any DNS record or other Worker serving it without asking\. If the public site is served from somewhere else, take it out of routes before deploying\./);
  });

  test("a login with several accounts and no account_id, or an API error: the public domain is kept and add says it could not read", async () => {
    for (const [cf, why] of [[{ token: "tok", accounts: [{ id: ACCOUNT_ID }, { id: "1".repeat(32) }] }, /the login has 2 accounts and the config names none/], [{ token: "tok", status: 403 }, /could not list the Worker's custom domains \(HTTP 403\)/]] as const) {
      const dir = site({ config: fixture("empty.jsonc") });
      const t = io(dir, { account: LOGIN, cf });
      assert.equal(await runAdd(FLAGS, t, PKG), 0, t.text);
      assert.deepEqual(routesOf(dir), [cd("example.com"), cd("app.example.com")]);
      assert.match(t.text, why);
      assert.match(t.text, /A deploy removes any custom domain not in this list/);
    }
  });

  test("routes with a custom domain already: kept, only the admin host is added, nothing is read", async () => {
    const dir = site({ config: fixture("exports.jsonc") });
    const t = io(dir, { account: LOGIN, cf: { token: "tok", domains: [{ hostname: "old.example.com", service: "shop" }] } });
    assert.equal(await runAdd(FLAGS, t, PKG), 0, t.text);
    assert.deepEqual(routesOf(dir), [cd("example.com"), cd("app.example.com")]);
    assert.deepEqual(t.fetches, []);
    assert.match(t.text, /domains the next deploy keeps: example\.com \(custom domain\), app\.example\.com \(custom domain\)\. A deploy removes/);
    assert.doesNotMatch(t.text, /Note: add could not read the custom domains/);
  });

  test("only zone routes: a route that serves the public host is not doubled as a custom domain; the Worker's custom domains are kept", async () => {
    const dir = site({ config: '{\n  "name": "shop",\n  "compatibility_date": "2026-11-25",\n  "routes": ["example.com/*"]\n}\n' });
    const t = io(dir, { account: LOGIN, cf: { token: "tok", domains: [{ hostname: "shop.example.com", service: "shop" }] } });
    assert.equal(await runAdd({ yes: true, subdomain: "app" }, t, PKG), 0, t.text);
    assert.deepEqual(routesOf(dir), ["example.com/*", cd("shop.example.com"), cd("app.example.com")]);
    assert.match(t.text, /domains the next deploy keeps: example\.com\/\* \(route\), shop\.example\.com \(custom domain\), app\.example\.com \(custom domain\)/);
    assert.doesNotMatch(t.text, /workers_dev/, "the site had routes, so workers.dev was already its own choice");
  });
});

describe("build check: routes keep the public host (issue #152)", () => {
  const base = () => ({ ...parseJsonc(fixture("empty.added.jsonc")), main: "entry.mjs" });
  const routeProblem = (config: any, o: Record<string, unknown> = {}) => checkOutput({ config, required, ...o }).problems.filter((p: string) => /leave out the public host/.test(p));

  test("routes with only the admin host fail, naming the host and the line to add", () => {
    const c = base();
    c.routes = [{ pattern: "app.example.com", custom_domain: true }];
    const p = routeProblem(c);
    assert.equal(p.length, 1, p.join("\n"));
    assert.match(p[0], /^routes leave out the public host example\.com \(OS_PUBLIC_ORIGIN\)\..*a deploy removes every custom domain of the Worker that is not in them.*Add this entry to "routes" in the Wrangler config: \{ "pattern": "example\.com", "custom_domain": true \}$/);
    // Through the integration too.
    const b = builtSite();
    const out = JSON.parse(readFileSync(join(b.dir, "dist/server/wrangler.json"), "utf8"));
    out.routes = [{ pattern: "app.example.com", custom_domain: true }];
    writeFileSync(join(b.dir, "dist/server/wrangler.json"), JSON.stringify(out));
    assert.ok(afterBuild(b.dir, b.client, PKG).problems.some((x: string) => /leave out the public host example\.com/.test(x)));
  });

  test("both hosts, a zone route that serves the public host, zone routes only, or no routes at all pass", () => {
    for (const routes of [[{ pattern: "example.com", custom_domain: true }, { pattern: "app.example.com", custom_domain: true }], ["example.com/*", { pattern: "app.example.com", custom_domain: true }], [{ pattern: "*example.com/*", zone_name: "example.com" }], ["shop.example.org/*"], undefined, []]) {
      const c = base();
      if (routes === undefined) delete c.routes;
      else c.routes = routes;
      assert.deepEqual(routeProblem(c), [], JSON.stringify(routes));
    }
  });

  test("a custom domain on another host does not count; under dev nothing is checked; Astro site stands in for a missing origin", () => {
    const c = base();
    c.routes = [{ pattern: "www.example.com", custom_domain: true }, { pattern: "app.example.com", custom_domain: true }];
    assert.equal(routeProblem(c).length, 1);
    assert.deepEqual(routeProblem(c, { local: true }), []);
    delete c.vars.OS_PUBLIC_ORIGIN;
    assert.match(routeProblem(c, { siteHost: "shop.example.com" })[0], /public host shop\.example\.com \(Astro site\)/);
  });
});

describe("add: a custom main (issue #150)", () => {
  const customMain = (main: string) => `{\n  "name": "shop",\n  "main": "${main}",\n  "compatibility_date": "2026-11-25"\n}\n`;
  const tsc = (project: string) => spawnSync(process.execPath, [join(ROOT, "node_modules/typescript/bin/tsc"), "-p", project], { encoding: "utf8" });

  test("the printed entry is complete: the one add writes, and it type-checks", async () => {
    const dir = site({ config: customMain("./src/entry.ts") });
    const t = io(dir);
    assert.equal(await runAdd(FLAGS, t, PKG), 1);
    const lines = t.text.split("\n");
    const start = lines.findIndex((l) => l.startsWith("  import "));
    const end = lines.findIndex((l, i) => i > start && l.startsWith("  } satisfies"));
    const snippet = lines.slice(start, end + 1).map((l) => l.replace(/^ {2}/, "")).join("\n") + "\n";
    assert.equal(snippet, WORKER_ENTRY, "the whole entry: site(), export default { ... } and its closing brace");
    // Type-check it against the package's declared opensignoff/worker and
    // stand-ins for the adapter's and Astro's modules.
    const proj = join(work, `entry-check-${++n}`);
    mkdirSync(proj);
    writeFileSync(join(proj, "worker.ts"), snippet);
    writeFileSync(join(proj, "stubs.d.ts"), [
      'declare module "@astrojs/cloudflare/fetch" { export function cf(state: import("astro/fetch").FetchState, env: unknown, ctx: ExecutionContext): Promise<Response | undefined>; export function finalize(state: import("astro/fetch").FetchState, response: Response): Response; }',
      'declare module "astro/fetch" { export class FetchState { constructor(request: Request); } export function astro(state: FetchState): Promise<Response>; }',
      'declare module "virtual:opensignoff/local" { const local: { appHost: string; publicOrigin: string } | null; export default local; }',
      'declare module "opensignoff/worker/classes" {}',
      "interface Env { OS_APP_HOST?: string; OS_PUBLIC_ORIGIN?: string }",
      "",
    ].join("\n"));
    const nm = join(ROOT, "node_modules").replace(/\\/g, "/");
    const paths = { "opensignoff/worker": [join(ROOT, "package/worker/index.d.ts").replace(/\\/g, "/")] };
    writeFileSync(join(proj, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "es2022", module: "esnext", moduleResolution: "bundler", lib: ["es2022"], strict: true, noEmit: true, skipLibCheck: true, typeRoots: [`${nm}/@cloudflare`], types: ["workers-types"], paths }, files: ["worker.ts", "stubs.d.ts"] }));
    const r = tsc(join(proj, "tsconfig.json"));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    // A cut-down entry (no site()) fails, so the check means something.
    writeFileSync(join(proj, "worker.ts"), snippet.replace(/async function site[\s\S]*?\n}\n/, ""));
    assert.notEqual(tsc(join(proj, "tsconfig.json")).status, 0);
  });

  test("another adapter major with its own build output as main: only the adapter refusal", async () => {
    const dir = site({ config: customMain("./dist/_worker.js/index.js"), adapter: "12.6.0" });
    const t = io(dir);
    assert.equal(await runAdd(FLAGS, t, PKG), 1);
    assert.match(t.text, /@astrojs\/cloudflare 12\.6\.0 is installed; opensignoff supports 14\.x/);
    assert.doesNotMatch(t.text, /main is already a custom entry/);
  });

  test("a custom main that is already an opensignoff entry: add goes ahead and keeps it", async () => {
    const dir = site({ config: customMain("./src/entry.ts"), files: { "src/entry.ts": WORKER_ENTRY } });
    const t = io(dir);
    assert.equal(await runAdd(FLAGS, t, PKG), 0, t.text);
    assert.equal(parseJsonc(readFileSync(join(dir, "wrangler.jsonc"), "utf8")).main, "./src/entry.ts");
    assert.ok(!existsSync(join(dir, "src/worker.ts")));
    assert.match(t.text, /main: kept \(\.\/src\/entry\.ts, already an opensignoff entry\)/);
  });
});
