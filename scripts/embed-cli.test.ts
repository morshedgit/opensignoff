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
import { checkOutput, headersRulesForShell, shadowedClasses } from "../package/lib/checks.js";
import { editAstroConfig, parseArgs, runAdd, runCheck, runSync, WORKER_ENTRY } from "../package/lib/cli.js";
import { parseJsonc } from "../package/lib/jsonc.js";
import { instanceRateLimitBase as cliBase, mergeConfig, preserved } from "../package/lib/merge.js";
import { instanceRateLimitBase, TEST_ONLY } from "./predeploy-check.ts";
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
const FLAGS = { yes: true, "app-host": "app.example.com", "public-origin": "https://example.com", instance: "shop" };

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
function io(cwd: string, o: { tty?: boolean; env?: Record<string, string>; answers?: string[]; git?: { status: number; stdout: string }; fail?: string } = {}) {
  const calls: Call[] = [];
  const questions: string[] = [];
  let text = "";
  const answers = [...(o.answers ?? [])];
  return {
    calls,
    questions,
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
      return { status: o.fail && args.includes(o.fail) ? 1 : 0, stdout: "", stderr: "" };
    },
    random: (bytes: number) => Buffer.alloc(bytes, 7),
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
      const r = mergeConfig(text, required, { mode: "add", instance: "shop", appHost: "app.example.com", publicOrigin: "https://example.com" });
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
    assert.deepEqual(t.calls.map((c) => [c.cmd, ...c.args].join(" ")), ["git status --porcelain", "npx wrangler d1 create shop-db"]);
    // Not a terminal: the secrets are printed as commands, never set or shown.
    assert.match(t.text, /Skipped: the secrets \(not an interactive terminal\)/);
    assert.doesNotMatch(t.text, /BwcH/, "no local or real secret value is printed");
  });

  test("questions in a terminal: suggestions from the site's routes; no to Apply changes nothing", async () => {
    const input = fixture("exports.jsonc");
    const dir = site({ config: input });
    const t = io(dir, { tty: true, answers: ["", "", "", "n"] });
    assert.equal(await runAdd({}, t, PKG), 1);
    assert.deepEqual(t.questions, ["Admin hostname (required) [app.example.com]: ", "Public origin [https://example.com]: ", "Instance name for the database and Workflows [shop]: ", "Apply? (y/n) "]);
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
    assert.match(t.text, /npx wrangler d1 create shop-db/);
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
    assert.match(t.text, /wrangler d1 create shop-db failed/);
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
    const r = spawnSync(process.execPath, [join(PKG, "bin/opensignoff.js"), "add", "--yes", "--app-host", "app.example.com", "--public-origin", "https://example.com", "--instance", "shop", "--no-create-db", "--no-secrets"], { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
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
    ["Workflow name clash", () => ({ dir: site({ config: '{\n  "name": "shop",\n  "compatibility_date": "2026-11-25",\n  "workflows": [{ "name": "shop-event-delivery", "binding": "W", "class_name": "W" }]\n}\n' }) }), /already has "shop-event-delivery"/],
    ["database name clash", () => ({ dir: site({ config: fixture("migrations.jsonc").replace("shop-site-db", "shop-db") }) }), /already has "shop-db"/],
    ["migrations tag clash", () => ({ dir: site({ config: '{\n  "name": "shop",\n  "compatibility_date": "2026-11-25",\n  "migrations": [{ "tag": "opensignoff-1", "new_sqlite_classes": ["X"] }]\n}\n' }) }), /already has "opensignoff-1"/],
    ["admin hostname already routed", () => ({ dir: site({ config: '{\n  "name": "shop",\n  "compatibility_date": "2026-11-25",\n  "routes": [{ "pattern": "app.example.com", "custom_domain": true }]\n}\n' }) }), /already has "app\.example\.com"/],
    ["run_worker_first not true", () => ({ dir: site({ config: '{\n  "name": "shop",\n  "compatibility_date": "2026-11-25",\n  "assets": { "run_worker_first": ["/api/*"] }\n}\n' }) }), /run_worker_first is \["\/api\/\*"\]/],
    ["assets binding with another name", () => ({ dir: site({ config: '{\n  "name": "shop",\n  "compatibility_date": "2026-11-25",\n  "assets": { "binding": "STATIC" }\n}\n' }) }), /assets\.binding is "STATIC"/],
    ["opensignoff/ exists", () => ({ dir: site({ config: empty(), files: { "opensignoff/package.json": "{}" } }) }), /run sync instead/],
    ["uncommitted changes", () => ({ dir: site({ config: empty() }), git: { status: 0, stdout: " M src/pages/index.astro\n" } }), /uncommitted changes/],
    ["not a git repository", () => ({ dir: site({ config: empty() }), git: { status: 128, stdout: "" } }), /not a git repository/],
    ["--yes without --app-host (no silent default)", () => ({ dir: site({ config: fixture("exports.jsonc") }), flags: { yes: true } }), /admin hostname must be a bare hostname[\s\S]*Pass --app-host/],
    ["admin host equal to the public host", () => ({ dir: site({ config: empty() }), flags: { ...FLAGS, "app-host": "example.com" } }), /must differ/],
    ["public origin not https", () => ({ dir: site({ config: empty() }), flags: { ...FLAGS, "public-origin": "http://example.com" } }), /public origin must be https/],
    ["a local admin host", () => ({ dir: site({ config: empty() }), flags: { ...FLAGS, "app-host": "app.localhost" } }), /admin hostname app\.localhost is a local host[\s\S]*opensignoff\.local\.json/],
    ["127.0.0.1 as the admin host", () => ({ dir: site({ config: empty() }), flags: { ...FLAGS, "app-host": "127.0.0.1" } }), /127\.0\.0\.1 is a local host/],
    ["a local public origin", () => ({ dir: site({ config: empty() }), flags: { ...FLAGS, "public-origin": "http://localhost:4321" } }), /public origin http:\/\/localhost:4321 is a local host/],
    ["a local public origin over https", () => ({ dir: site({ config: empty() }), flags: { ...FLAGS, "public-origin": "https://shop.localhost" } }), /is a local host/],
    ["bad instance name", () => ({ dir: site({ config: empty() }), flags: { ...FLAGS, instance: "Shop_1" } }), /instance name must be/],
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
    assert.ok(!t.calls.some((c) => c.cmd !== "git"), "no Wrangler step after a failed write");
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
    assert.deepEqual(parseArgs(["add", "--app-host", "app.example.com", "--yes", "--instance=shop"]), { command: "add", flags: { "app-host": "app.example.com", yes: true, instance: "shop" }, errors: [] });
    assert.deepEqual(parseArgs(["add", "--force"]).errors, ["Unknown argument: --force."]);
    assert.deepEqual(parseArgs(["add", "--app-host"]).errors, ["--app-host needs a value."]);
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
  const config = { ...parseJsonc(fixture("empty.added.jsonc")), main: "entry.mjs", assets: { directory: "../client", binding: "ASSETS", run_worker_first: true }, exports: { ...parseJsonc(fixture("empty.added.jsonc")).exports }, migrations: [] };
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
    ["a Workflow of another instance", (c) => (c.workflows[0].name = "other-approval-ticket"), /workflows lacks OS_TICKETS \(TicketWorkflow, shop-approval-ticket\)/],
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
