// Issue #132 (docs/embed.md sections 3 and 13, E5): the package that
// `npm run release` builds. One build in a temporary folder, shared by every
// test here:
//
// - no /spike or /test route, FakeCore or spike class anywhere in the tree,
//   nor in the tarball npm unpacks; the same scan on a bundle of the
//   standalone entry finds them, so the scan is not empty by accident;
// - config/required.json is wrangler.jsonc with OS_ names, instance names and
//   without the test-only entries (checked the other way round, so the two
//   cannot drift);
// - the shell's digest equals the kernel's and the contract's;
// - `npx <tree> --help` and `npx <tarball> --version` run offline with an
//   empty npm cache: nothing to install (design fact 8);
// - a stand-in site that imports the package by name type-checks against its
//   .d.ts files and runs in workerd: setup, an MCP token and a plugin install
//   that compiles the plugin with the bundled wasm;
// - the release commit's tree is exactly the folder, and HEAD, the index and
//   the working tree of the repo are untouched.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, relative, sep } from "node:path";
import { after, before, describe, test } from "node:test";
import { payloadDigest } from "../src/shell/digest.ts";
import { KERNEL_ENV_NAMES } from "../worker/kernel/env.ts";
import { contractDigest } from "./gen-contract-digest.ts";
import { startKernel, TEST_SECRETS } from "./harness.ts";
import { exampleBundle } from "./kit.ts";
import { deployConfig, instanceRateLimitBase, readWranglerConfig } from "./predeploy-check.ts";
import { buildPackage, bundleWorker, commitRelease, files, filesWithCR, ROOT, scanForTestCode, type BuildResult } from "./release.ts";

const work = mkdtempSync(join(tmpdir(), "opensignoff-release-test-"));
const PKG = join(work, "pkg");
let built: BuildResult;

before(async () => {
  built = await buildPackage(PKG);
  console.log(`# package: ${built.files} files, ${(built.bytes / 1048576).toFixed(2)} MiB, built in ${(built.ms / 1000).toFixed(1)} s`);
});

after(() => {
  rmSync(work, { recursive: true, force: true });
});

const rel = (p: string) => relative(PKG, p).split(sep).join("/");
const read = (p: string) => readFileSync(join(PKG, p), "utf8");
const json = (p: string) => JSON.parse(read(p));

// npm and npx as a child process (npm.cmd on Windows needs a shell).
function npm(cmd: "npm" | "npx", args: string[], cwd: string) {
  const env = { ...process.env, npm_config_cache: join(cwd, ".npm-cache"), npm_config_update_notifier: "false", npm_config_fund: "false", npm_config_audit: "false" };
  const quoted = args.map((a) => (/[\s"]/.test(a) ? `"${a}"` : a));
  return spawnSync(cmd, quoted, { cwd, env, shell: true, encoding: "utf8", timeout: 120_000 });
}

describe("the package tree", () => {
  test("has the section 3 layout; package.json has no dependencies and no scripts, and every export exists", async () => {
    const tree = files(PKG).map(rel);
    for (const p of ["package.json", "bin/opensignoff.js", "worker/index.js", "worker/index.d.ts", "worker/classes.js", "worker/classes.d.ts", "worker/esbuild.wasm", "shell/index.html", "shell/contract-digest.txt", "contract/v0/scopes.json", "config/required.json", "LICENSE", "THIRD-PARTY-LICENSES.txt"]) {
      assert.ok(tree.includes(p), `${p} is missing; the tree has ${tree.join(", ")}`);
    }
    // Issue #343: the catalog ships as data, without its tests, and the
    // Worker carries it.
    const catalogNames = readdirSync(join(ROOT, "catalog"));
    for (const n of catalogNames) assert.ok(tree.includes(`catalog/${n}/manifest.json`) && tree.includes(`catalog/${n}/README.md`), `catalog/${n} is in the package`);
    assert.ok(!tree.some((p) => /^catalog\/[^/]+\/tests\//.test(p)), "no catalog tests in the package");
    // In index.js or a shared chunk: the approval cards read it too (issue #349).
    assert.ok(tree.filter((p) => /^worker\/[^/]+\.js$/.test(p)).some((p) => read(p).includes("opensignoff catalog")), "the Worker embeds the catalog");
    assert.ok(!tree.some((p) => p.endsWith(".map")), "no source maps");
    for (const p of tree.filter((f) => !f.endsWith(".wasm"))) assert.ok(!read(p).includes(String.fromCharCode(13)), `${p} has CR line endings`);
    assert.deepEqual(filesWithCR(PKG), [], "filesWithCR finds no CR in the package");
    assert.ok(!tree.includes("shell/_headers"), "the dispatcher sets the shell's headers; a _headers file would be served");
    const pkg = json("package.json");
    for (const k of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "scripts"]) assert.equal(pkg[k], undefined, k);
    assert.equal(pkg.name, "opensignoff");
    assert.equal(pkg.version, JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version);
    assert.equal(pkg.license, "AGPL-3.0-only");
    assert.deepEqual(pkg.bin, { opensignoff: "bin/opensignoff.js" });
    for (const target of Object.values<string | Record<string, string>>(pkg.exports).flatMap((t) => (typeof t === "string" ? [t] : Object.values(t)))) {
      if (!target.includes("*")) assert.ok(tree.includes(target.slice(2)), `export target ${target}`);
    }
    assert.equal(read("LICENSE"), readFileSync(join(ROOT, "LICENSE"), "utf8").replace(/\r\n/g, "\n"));
    // The worker files need nothing but each other and the runtime: esbuild
    // bundles them from a folder with no node_modules anywhere above it.
    const { build } = await import("esbuild");
    const r = await build({ entryPoints: [join(PKG, "worker/index.js"), join(PKG, "worker/classes.js")], bundle: true, write: false, outdir: join(work, "rebundle"), format: "esm", platform: "neutral", splitting: true, external: ["cloudflare:*"], loader: { ".wasm": "copy" }, metafile: true, logLevel: "silent" });
    const imports = Object.values(r.metafile.inputs).flatMap((i) => i.imports.filter((x) => x.external).map((x) => x.path));
    assert.deepEqual([...new Set(imports)], ["cloudflare:workers"]);
  });

  test("no /spike or /test route, FakeCore or spike class in any file; the scan finds them in the standalone entry", async () => {
    assert.deepEqual(scanForTestCode(PKG), []);
    // Positive control: the same scan over a bundle of worker/index.ts.
    const control = join(work, "control");
    await bundleWorker({ index: "worker/index.ts" }, control, { release: false });
    const found = scanForTestCode(control).map((f) => f.replace(/^[^:]+: /, ""));
    for (const what of ["the /spike routes", "the /test routes", "FakeCore", "the class PluginHost", "the class ApprovalWorkflow", "the class CoreApi", "the class DenyAllGateway", "the class PublicSite"]) {
      assert.ok(found.includes(what), `the control bundle should show ${what}; found ${found.join(", ")}`);
    }
  });

  test("the release build refuses a module that pulls in the test routes", async () => {
    const dir = join(work, "refuse");
    mkdirSync(dir);
    const entry = join(ROOT, "scripts", `.release-refuse-${process.pid}.ts`);
    writeFileSync(entry, 'export { default } from "../worker/kernel/test-routes.ts";\n');
    try {
      await assert.rejects(bundleWorker({ index: relative(ROOT, entry) }, dir), /test-routes\.ts must not be in the package/);
    } finally {
      rmSync(entry, { force: true });
    }
  });

  test("no home folder, user name or absolute path in any file", () => {
    const needles = [homedir(), homedir().split(sep).join("/"), ROOT, ROOT.split(sep).join("/"), userInfo().username].filter((n) => n.length >= 3);
    for (const p of files(PKG)) {
      if (p.endsWith(".wasm")) continue;
      const text = readFileSync(p, "utf8");
      for (const n of needles) assert.ok(!text.includes(n), `${rel(p)} contains ${n === userInfo().username ? "the user name" : "a local path"}`);
      assert.doesNotMatch(text, /[A-Za-z]:[\\/](?:Users|home)[\\/]|\/(?:Users|home)\/[a-z]/, rel(p));
    }
  });
});

describe("config/required.json", () => {
  test("is wrangler.jsonc with OS_ names and instance names, without the test-only entries", async () => {
    const req = json("config/required.json");
    const raw = await readWranglerConfig();
    // The test-only entries, listed here and not taken from scripts/release.ts.
    const testBindings = ["PLUGIN_HOST", "FAKE_CORE", "APPROVAL"];
    const testClasses = ["PluginHost", "FakeCore", "ApprovalWorkflow"];
    // Back from required.json to wrangler.jsonc's shape for instance "example".
    const instance = "example";
    const base = instanceRateLimitBase(instance);
    const fill = (v: string) => v.replace("{instance}", instance).replace(/^\{ratelimit\+(\d+)\}$/, (_, n) => String(base + Number(n)));
    const plain = (n: string) => {
      assert.match(n, /^OS_/);
      return n.slice(3);
    };
    const want = deployConfig(raw, { newWorker: true }, { instance }) as Record<string, any>;
    assert.deepEqual(
      req.worker_loaders.map((l: any) => ({ binding: plain(l.binding) })),
      want.worker_loaders.filter((l: any) => !testBindings.includes(l.binding)),
    );
    assert.deepEqual(
      req.d1_databases.map((d: any) => ({ binding: plain(d.binding), database_name: fill(d.database_name) })),
      want.d1_databases.filter((d: any) => !testBindings.includes(d.binding)),
    );
    assert.deepEqual(
      req.r2_buckets.map((b: any) => ({ binding: plain(b.binding), bucket_name: fill(b.bucket_name) })),
      want.r2_buckets,
    );
    assert.deepEqual(
      req.durable_objects.bindings.map((b: any) => ({ name: plain(b.name), class_name: b.class_name })),
      want.durable_objects.bindings.filter((b: any) => !testBindings.includes(b.name)),
    );
    assert.deepEqual(
      req.workflows.map((w: any) => ({ name: fill(w.name), binding: plain(w.binding), class_name: w.class_name })),
      want.workflows.filter((w: any) => !testBindings.includes(w.binding)),
    );
    assert.deepEqual(
      req.ratelimits.map((l: any) => ({ name: plain(l.name), namespace_id: fill(l.namespace_id), simple: l.simple })),
      want.ratelimits.filter((l: any) => !testBindings.includes(l.name)),
    );
    assert.deepEqual(req.send_email, [{ name: "OS_EMAIL" }], "the email binding, written by add and sync only with --email");
    assert.deepEqual(req.triggers, raw.triggers);
    assert.deepEqual(req.secrets.required.map(plain), raw.secrets.required);
    assert.equal(req.compatibility_date, raw.compatibility_date);
    // Durable Object lifecycle: the same SQLite classes in both forms.
    const sqlite = (raw.migrations as any[]).flatMap((m) => m.new_sqlite_classes).filter((c: string) => !testClasses.includes(c));
    assert.deepEqual(req.migrations.flatMap((m: any) => m.new_sqlite_classes), sqlite);
    assert.ok(req.migrations.every((m: any) => /^opensignoff-\d+$/.test(m.tag)));
    assert.deepEqual(Object.keys(req.exports), sqlite);
    for (const v of Object.values<any>(req.exports)) assert.deepEqual(v, { type: "durable-object", storage: "sqlite" });
    assert.deepEqual(req.assets, { binding: "ASSETS", run_worker_first: true });
    // Every name the kernel reads in embedded mode (worker/kernel/env.ts),
    // and no other: bindings, secrets and the public origin var.
    const names = [...req.worker_loaders.map((l: any) => l.binding), ...req.d1_databases.map((d: any) => d.binding), ...req.r2_buckets.map((b: any) => b.binding), ...req.durable_objects.bindings.map((b: any) => b.name), ...req.workflows.map((w: any) => w.binding), ...req.ratelimits.map((l: any) => l.name), ...req.send_email.map((b: any) => b.name), ...req.backup_bucket.map((b: any) => b.binding), ...req.secrets.required, "OS_APP_HOST", "OS_PUBLIC_ORIGIN"];
    assert.deepEqual(names.map(plain).sort(), [...KERNEL_ENV_NAMES].sort());
    // Issue #351: the backup bucket is optional, one per instance.
    assert.deepEqual(req.backup_bucket, [{ binding: "OS_BACKUP_BUCKET", bucket_name: "{instance}-backups" }]);
    assert.deepEqual(req.vars, { required: ["OS_APP_HOST", "OS_PUBLIC_ORIGIN"], optional: ["OS_PUBLIC_ALIASES"] });
  });

  test("lists exactly the classes worker/classes.js and classes.d.ts export, with no test-only class", () => {
    const req = json("config/required.json");
    const dts = [...read("worker/classes.d.ts").matchAll(/export declare class (\w+) extends/g)].map((m) => m[1]);
    const js = [...read("worker/classes.js").matchAll(/^export \{([^}]*)\};?$/gm)].slice(-1).flatMap((m) => m[1].split(",").map((s) => s.trim().split(/\s+as\s+/).pop()!)).filter(Boolean);
    assert.deepEqual([...js].sort(), req.classes);
    assert.deepEqual([...dts].sort(), req.classes);
    for (const c of [...req.durable_objects.bindings.map((b: any) => b.class_name), ...req.workflows.map((w: any) => w.class_name)]) assert.ok(req.classes.includes(c), c);
    for (const c of ["PluginHost", "FakeCore", "ApprovalWorkflow", "CoreApi", "DenyAllGateway", "PublicSite"]) assert.ok(!req.classes.includes(c), c);
  });
});

describe("the shell", () => {
  test("its digest equals the kernel's and the shipped contract's", () => {
    const digest = contractDigest(join(PKG, "contract/v0"));
    assert.equal(read("shell/contract-digest.txt"), `${digest}\n`);
    assert.equal(digest, contractDigest(), "the shipped contract is this repo's");
    const hexes = (dir: string) => new Set(files(join(PKG, dir)).filter((p) => p.endsWith(".js")).flatMap((p) => [...readFileSync(p, "utf8").matchAll(/["'`]([0-9a-f]{64})["'`]/g)].map((m) => m[1])));
    assert.deepEqual([...hexes("shell")], [digest], "the shell's JavaScript carries one digest, the contract's");
    assert.ok(hexes("worker").has(digest), "the kernel carries the contract's digest");
  });

  test("is built with base /_os/app/: every link in index.html is under it", () => {
    const html = read("shell/index.html");
    // The active theme's stylesheet comes from the kernel API (issue #259), which the
    // admin host serves at /api in both modes.
    const links = [...html.matchAll(/\b(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((l) => !l.startsWith("#") && l !== "/api/theme.css");
    assert.ok(html.includes('href="/api/theme.css"'), "the theme's stylesheet is linked");
    assert.ok(links.length >= 2, html);
    for (const l of links) assert.ok(l.startsWith("/_os/app/"), l);
    for (const l of links) assert.ok(files(PKG).map(rel).includes(`shell/${l.slice("/_os/app/".length)}`), `${l} is in shell/`);
  });
});

describe("npx runs the CLI with nothing to install (design fact 8)", () => {
  test("npx <tree> --help and --version, offline, from an empty cache", () => {
    const cwd = mkdtempSync(join(work, "npx-"));
    const help = npm("npx", ["--offline", "--yes", PKG, "--help"], cwd);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /^opensignoff \d+\.\d+\.\d+: /);
    assert.match(help.stdout, /--version/);
    const version = npm("npx", ["--offline", "--yes", PKG, "--version"], cwd);
    assert.equal(version.status, 0, version.stderr);
    assert.equal(version.stdout.trim(), built.version);
    // add runs from the tree too: here, outside any site, it refuses plainly.
    const add = npm("npx", ["--offline", "--yes", PKG, "add", "--yes"], cwd);
    assert.equal(add.status, 1, add.stdout + add.stderr);
    assert.match(add.stdout, /^Refused: No astro\.config/m);
  });

  test("the packed tarball unpacks and runs offline; the unpacked tree has no node_modules and no test code", () => {
    const cwd = mkdtempSync(join(work, "tar-"));
    const pack = npm("npm", ["pack", PKG, "--pack-destination", cwd, "--silent"], cwd);
    assert.equal(pack.status, 0, pack.stderr);
    const tarball = readdirSync(cwd).find((f) => f.endsWith(".tgz"));
    assert.ok(tarball, pack.stdout);
    const run = npm("npx", ["--offline", "--yes", `./${tarball}`, "--version"], cwd);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), built.version);
    const npx = join(cwd, ".npm-cache", "_npx");
    const [hash] = readdirSync(npx);
    const unpacked = join(npx, hash, "node_modules", "opensignoff");
    assert.deepEqual(readdirSync(join(npx, hash, "node_modules")).filter((d) => !d.startsWith(".")), ["opensignoff"], "no other package was installed");
    assert.deepEqual(files(unpacked).map((p) => relative(unpacked, p).split(sep).join("/")), files(PKG).map(rel));
    assert.deepEqual(scanForTestCode(unpacked), []);
  });
});

describe("a site that imports the package by name", () => {
  const site = join(work, "site");
  before(() => {
    mkdirSync(join(site, "node_modules"), { recursive: true });
    cpSync(PKG, join(site, "node_modules", "opensignoff"), { recursive: true });
  });

  test("type-checks against worker/index.d.ts and worker/classes.d.ts", () => {
    writeFileSync(
      join(site, "consumer.ts"),
      [
        'import { opensignoff, KERNEL_CRON, SHELL_HEADERS } from "opensignoff/worker";',
        'export * from "opensignoff/worker/classes";',
        'import { PluginSupervisor, TicketWorkflow, CrmStub } from "opensignoff/worker/classes";',
        "type Env = { OS_DB: D1Database; OS_APP_HOST?: string; OS_PUBLIC_ORIGIN?: string; ASSETS?: Fetcher };",
        "const os = opensignoff<Env>({ site: async () => new Response('site'), local: null, scheduled: () => {} });",
        "export default { fetch: os.fetch, scheduled: os.scheduled } satisfies ExportedHandler<Env>;",
        "export const names: string[] = [KERNEL_CRON, ...Object.keys(SHELL_HEADERS), PluginSupervisor.name, TicketWorkflow.name, CrmStub.name];",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(site, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { target: "es2022", module: "esnext", moduleResolution: "bundler", lib: ["es2022"], strict: true, noEmit: true, typeRoots: [join(ROOT, "node_modules", "@cloudflare")], types: ["workers-types"] },
        files: ["consumer.ts"],
      }),
    );
    const r = spawnSync(process.execPath, [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", site], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });

  test("runs in workerd with only OS_ names: setup, an MCP token and a plugin install that compiles with the bundled wasm; no test route", async () => {
    writeFileSync(
      join(site, "entry.js"),
      [
        'import { opensignoff } from "opensignoff/worker";',
        'export * from "opensignoff/worker/classes";',
        "const os = opensignoff({ site: () => new Response('site page') });",
        "export default {",
        "  fetch(request, env, ctx) {",
        "    const target = request.headers.get('x-test-url');",
        "    const headers = new Headers(request.headers);",
        "    headers.delete('x-test-url');",
        "    const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body;",
        "    return os.fetch(new Request(target, { method: request.method, headers, body }), env, ctx);",
        "  },",
        "  scheduled: os.scheduled,",
        "};",
        "",
      ].join("\n"),
    );
    const req = json("config/required.json");
    const instance = "release-test";
    const base = instanceRateLimitBase(instance);
    const fill = (v: string) => v.replace("{instance}", instance).replace(/^\{ratelimit\+(\d+)\}$/, (_, n) => String(base + Number(n)));
    writeFileSync(
      join(site, "wrangler.json"),
      JSON.stringify({
        name: "opensignoff-release-test",
        main: "entry.js",
        compatibility_date: req.compatibility_date,
        workers_dev: false,
        preview_urls: false,
        worker_loaders: req.worker_loaders,
        d1_databases: req.d1_databases.map((d: any) => ({ ...d, database_name: fill(d.database_name) })),
        durable_objects: req.durable_objects,
        migrations: req.migrations,
        workflows: req.workflows.map((w: any) => ({ ...w, name: fill(w.name) })),
        ratelimits: req.ratelimits.map((l: any) => ({ ...l, namespace_id: fill(l.namespace_id) })),
        send_email: req.send_email,
        triggers: req.triggers,
        vars: { OS_APP_HOST: "app.example.com", OS_PUBLIC_ORIGIN: "https://example.com" },
      }),
    );
    // startKernel also sets SPIKE_ROUTES and FAKE_CORE_ON: they must do nothing.
    const k = await startKernel({ config: join(site, "wrangler.json"), secrets: { OS_VAULT_KEY: TEST_SECRETS.VAULT_KEY, OS_SETUP_TOKEN: TEST_SECRETS.SETUP_TOKEN, VAULT_KEY: null, SETUP_TOKEN: null } });
    try {
      const APP = "https://app.example.com";
      const send = async (url: string, o: { body?: unknown; headers?: Record<string, string> } = {}) => {
        const headers: Record<string, string> = { "x-test-url": url, ...o.headers };
        if (o.body !== undefined && typeof o.body !== "string") Object.assign(headers, { "content-type": "application/json", origin: new URL(url).origin }, o.headers);
        return k.request(o.body === undefined ? "GET" : "POST", "/", { body: o.body, headers });
      };
      assert.equal((await send(`${APP}/api/me`)).status, 401);
      for (const path of ["/test/api-routes", "/spike/compile"]) assert.equal((await send(`${APP}${path}`)).status, 404, path);
      assert.equal((await send("https://example.com/about")).body, "site page");

      const setup = await send(`${APP}/api/setup`, { body: { token: TEST_SECRETS.SETUP_TOKEN, email: "owner@example.test", name: "Owner", password: "owner-password-1" } });
      assert.equal(setup.status, 201, JSON.stringify(setup.body));
      const login = await send(`${APP}/api/login`, { body: { email: "owner@example.test", password: "owner-password-1" } });
      const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
      const tok = await send(`${APP}/api/mcp/tokens`, { body: { userId: setup.body.user.id, label: "release" }, headers: { cookie } });
      assert.equal(tok.status, 201, JSON.stringify(tok.body));
      const mcp = await send(`${APP}/mcp`, {
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "request_install", arguments: { bundle: exampleBundle() } } }),
        headers: { authorization: `Bearer ${tok.body.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      });
      assert.equal(mcp.status, 200, String(mcp.body));
      const raw = typeof mcp.body === "string" ? mcp.body : JSON.stringify(mcp.body);
      const msg = JSON.parse(raw.trimStart().startsWith("{") ? raw : (raw.split("\n").find((l: string) => l.startsWith("data:")) ?? "").slice(5));
      const requested = JSON.parse(msg.result.content.map((c: { text: string }) => c.text).join(""));
      assert.equal(requested.status, "pending_approval", JSON.stringify(requested));
      const inbox = await send(`${APP}/api/approvals?state=all`, { headers: { cookie } });
      assert.ok(inbox.body.approvals.some((a: { approvalId: string }) => a.approvalId === requested.approvalId));
      // The list is summaries (issue #331): the card shown is the full ticket.
      const item = (await send(`${APP}/api/approvals/${requested.approvalId}`, { headers: { cookie } })).body.approval;
      const decided = await send(`${APP}/api/approvals/${requested.approvalId}/decision`, { body: { decision: "approve", shownDigest: await payloadDigest(item.payload) }, headers: { cookie } });
      assert.equal(decided.status, 200, JSON.stringify(decided.body));
      const plugins = await send(`${APP}/api/plugins`, { headers: { cookie } });
      assert.equal(plugins.status, 200, JSON.stringify(plugins.body));
      assert.deepEqual(plugins.body.plugins.map((p: { name: string }) => p.name), ["event-checkin"]);
      // The first action loads the plugin: compiled by the bundled esbuild wasm.
      const ck = await send(`${APP}/api/plugins/event-checkin/actions/checkIn`, { body: { input: { name: "Package Person", phone: "+15550001414", session: "demo", interest: "blue" } }, headers: { cookie } });
      assert.equal(ck.status, 200, JSON.stringify(ck.body));
      assert.ok(ck.body.result.contactId, JSON.stringify(ck.body));
    } finally {
      await k.stop();
    }
  });
});

describe("the release commit", () => {
  test("is a commit whose tree is exactly the folder, on the release branch with a tag; HEAD, the index and the working tree are untouched", () => {
    const repo = join(work, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" } }).trim();
    git("init", "-q", "-b", "main");
    git("config", "core.autocrlf", "true");
    writeFileSync(join(repo, "a.txt"), "one\n");
    writeFileSync(join(repo, ".gitignore"), "*.js\nLICENSE\n");
    git("add", ".");
    git("commit", "-q", "-m", "first");
    writeFileSync(join(repo, "a.txt"), "staged\n");
    git("add", "a.txt");
    writeFileSync(join(repo, "a.txt"), "dirty\n");
    writeFileSync(join(repo, "new.txt"), "untracked\n");
    const state = () => ({ head: git("rev-parse", "HEAD"), symbolic: git("symbolic-ref", "HEAD"), status: git("status", "--porcelain"), index: git("ls-files", "--stage"), a: readFileSync(join(repo, "a.txt"), "utf8") });
    const before = state();

    const first = commitRelease({ repo, dir: PKG, version: "1.2.3" });
    assert.deepEqual(state(), before);
    assert.equal(first.parent, null);
    assert.equal(git("rev-parse", "refs/heads/release"), first.commit);
    assert.equal(git("rev-parse", "v1.2.3^{commit}"), first.commit);
    assert.equal(git("rev-parse", `${first.commit}^{tree}`), first.tree);
    assert.equal(git("log", "-1", "--format=%an <%ae>|%cn <%ce>", first.commit), "morshedgit <morshedgit@users.noreply.github.com>|morshedgit <morshedgit@users.noreply.github.com>");

    // The tree holds exactly the folder's files, byte for byte.
    const listed = git("ls-tree", "-r", "--format=%(objectmode) %(objectname) %(path)", first.commit).split("\n").map((l) => l.split(" "));
    assert.deepEqual(listed.map(([, , p]) => p), files(PKG).map(rel));
    for (const [mode, oid, path] of listed) {
      assert.equal(mode, path === "bin/opensignoff.js" ? "100755" : "100644", path);
      assert.ok(Buffer.from(execFileSync("git", ["-C", repo, "cat-file", "blob", oid], { maxBuffer: 64 * 1048576 })).equals(readFileSync(join(PKG, path))), path);
    }

    // A second release sits on the first; an existing tag is refused.
    const second = commitRelease({ repo, dir: PKG, version: "1.2.4" });
    assert.equal(second.parent, first.commit);
    assert.equal(second.tree, first.tree);
    assert.equal(git("rev-parse", "refs/heads/release"), second.commit);
    assert.throws(() => commitRelease({ repo, dir: PKG, version: "1.2.4" }), /tag v1\.2\.4 already exists/);
    assert.equal(git("rev-parse", "refs/heads/release"), second.commit);
    assert.deepEqual(state(), before);
    assert.equal(git("remote"), "", "no remote, nothing pushed");
  });
});
