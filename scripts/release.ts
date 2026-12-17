// Issue #132 (docs/embed.md sections 3 and 13, E5): builds the opensignoff
// package, the tree a release tag carries and a site's opensignoff/ folder
// holds.
//
//   npm run release                     build into dist-package/ (gitignored)
//   npm run release -- --out <dir>      build into another folder
//   npm run release -- --commit         build, then commit the folder to the
//                                       local `release` branch and tag it
//                                       v<version>. Never pushes.
//
// The package (section 3):
//   package.json          no dependencies, no scripts, a bin and an exports map
//   bin/opensignoff.js    the CLI: add, sync, check (package/bin and
//   lib/                  package/lib, plain JavaScript, no dependencies)
//   astro/                opensignoff/astro, the integration (package/astro)
//   worker/index.js       opensignoff(): the dispatcher (worker/embed.ts)
//   worker/classes.js     the kernel's classes (worker/embed-classes.ts)
//   worker/shared-*.js    code both entries use, once (esbuild splitting)
//   worker/esbuild.wasm   the plugin compiler's wasm, loaded on demand
//   worker/*.d.ts         types (index.d.ts from package/worker, classes.d.ts
//                         generated from the bundle's exports)
//   shell/                the admin shell built with base /_os/app/, and
//                         contract-digest.txt
//   contract/v0/          the plugin contract, as in this repo
//   catalog/              the plugin catalog (issue #343): proposed plugins, each
//                         with its README; data only, the kernel embeds its own copy
//   config/required.json  what the kernel needs in the site's wrangler.jsonc
//   LICENSE, THIRD-PARTY-LICENSES.txt
//
// Left out at build time, not by a runtime switch: worker/index.ts (the
// standalone entry with the /spike routes, the spike classes and PublicSite),
// the /test routes (kernel/test-routes.ts) and FakeCore (kernel/fake-core.ts
// and kernel/fake-core-access.ts, both
// replaced by a module whose switch is always off). The build fails when
// anything imports one of them.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EMBED_PREFIX } from "../worker/kernel/env.ts";
import { SHELL_BASE } from "../worker/kernel/host-dispatch.ts";
import { CATALOG_DIR, writeCatalogModule } from "./catalog.ts";
import { committedDigest, contractDigest } from "./gen-contract-digest.ts";
import { readWranglerConfig, TEST_ONLY } from "./predeploy-check.ts";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const DEFAULT_OUT = "dist-package";
export const RELEASE_BRANCH = "release";
export const IDENTITY = { name: "morshedgit", email: "morshedgit@users.noreply.github.com" };

// The entries of the package's worker/ folder.
export const ENTRIES = { index: "worker/embed.ts", classes: "worker/embed-classes.ts" };

// wrangler.jsonc entries that exist only for this repo's tests and the issue
// #1 spike. They are not in config/required.json and their classes are not in
// the package.
export const TEST_ONLY_BINDINGS = ["PLUGIN_HOST", "FAKE_CORE", "APPROVAL"];
export const TEST_ONLY_CLASSES = ["PluginHost", "FakeCore", "ApprovalWorkflow"];

// Modules that must never be bundled into the package.
const FORBIDDEN_MODULES = ["worker/index.ts", "worker/kernel/test-routes.ts"];
// FakeCore's modules are replaced: outbound.ts and stubs.ts import its switch
// (fake-core-access.ts holds it, so Node tests can load outbound.ts).
const FAKE_CORE_MODULES = ["worker/kernel/fake-core.ts", "worker/kernel/fake-core-access.ts"];
const FAKE_CORE_RELEASE = `// Release build (scripts/release.ts): FakeCore is test-only and not in the package.
export const fakeCoreOn = (_env: unknown): boolean => false;
export function fakeCore(_env: unknown): never {
  throw new Error("not in this build");
}
`;

// What the package's text must never contain (the done-when of issue #132):
// the spike and test route paths, FakeCore and the spike's classes.
export const FORBIDDEN_TEXT: [string, RegExp][] = [
  ["the /spike routes", /["'`]\/spike\//],
  ["the /test routes", /["'`]\/test["'`/]/],
  ["the test routes' paths", /\/fake-core\/|\/api-routes|\/embed["'`]/],
  ["FakeCore", /FakeCore|fake-core|FAKE_CORE\b/],
  ...["PluginHost", "ApprovalWorkflow", "CoreApi", "DenyAllGateway", "PublicSite"].map((c): [string, RegExp] => [`the class ${c}`, new RegExp(`\\b${c}\\b`)]),
];

const toPosix = (p: string) => p.split(sep).join("/");

export function files(dir: string): string[] {
  return readdirSync(dir)
    .flatMap((name) => {
      const p = join(dir, name);
      return statSync(p).isDirectory() ? files(p) : [p];
    })
    .sort();
}

const TEXT = /\.(js|mjs|ts|json|txt|html|css|md|svg)$|LICENSE[^/]*$/;

// Text files in a folder that contain a CR (a Windows line ending). The package
// must be the same bytes on every machine, so release stops on any (issue #216).
// The test uses this too. Binary files (.wasm) are skipped.
export function filesWithCR(dir: string): string[] {
  return files(dir)
    .filter((p) => !p.endsWith(".wasm") && readFileSync(p, "utf8").includes("\r"))
    .map((p) => toPosix(relative(dir, p)));
}

// Every forbidden finding in a folder, as "path: what".
export function scanForTestCode(dir: string): string[] {
  const out: string[] = [];
  for (const p of files(dir)) {
    if (!TEXT.test(p)) continue;
    const text = readFileSync(p, "utf8");
    for (const [what, re] of FORBIDDEN_TEXT) if (re.test(text)) out.push(`${toPosix(relative(dir, p))}: ${what}`);
  }
  return out;
}

type Esbuild = typeof import("esbuild");
const esbuild = (): Promise<Esbuild> => import("esbuild");

// Bundles worker entries the way Wrangler does for workerd (ES modules,
// the workerd/worker/browser conditions, cloudflare:* left to the runtime),
// with the wasm the plugin compiler imports copied next to the code.
// `release: false` is for tests only: the forbidden modules stay in.
export async function bundleWorker(entryPoints: Record<string, string>, outdir: string, opts: { release?: boolean } = {}) {
  const { build } = await esbuild();
  const release = opts.release !== false;
  const forbidden = FORBIDDEN_MODULES.map((m) => resolve(ROOT, m));
  const fakeCore = FAKE_CORE_MODULES.map((m) => resolve(ROOT, m));
  return build({
    absWorkingDir: ROOT,
    entryPoints,
    outdir,
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "neutral",
    target: "es2024",
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["browser", "module", "main"],
    external: ["cloudflare:*"],
    loader: { ".wasm": "copy" },
    assetNames: "[name]",
    chunkNames: "shared-[hash]",
    legalComments: "none",
    metafile: true,
    logLevel: "silent",
    plugins: release
      ? [
          {
            name: "opensignoff-release",
            setup(b) {
              b.onResolve({ filter: /\.ts$/ }, (a) => {
                const p = resolve(a.resolveDir, a.path);
                if (forbidden.includes(p)) return { errors: [{ text: `${toPosix(relative(ROOT, p))} must not be in the package (imported by ${toPosix(relative(ROOT, a.importer))})` }] };
                if (fakeCore.includes(p)) return { path: "no-test-core.ts", namespace: "opensignoff-release" };
                return undefined;
              });
              b.onLoad({ filter: /.*/, namespace: "opensignoff-release" }, () => ({ contents: FAKE_CORE_RELEASE, loader: "ts" }));
            },
          },
        ]
      : [],
  });
}

// The base class each kernel class extends, by its name.
function classKind(name: string): "DurableObject" | "WorkflowEntrypoint" | "WorkerEntrypoint" {
  if (name === "PluginSupervisor" || name === "ApprovalQueue") return "DurableObject";
  if (name.endsWith("Workflow")) return "WorkflowEntrypoint";
  if (name.endsWith("Stub")) return "WorkerEntrypoint";
  throw new Error(`scripts/release.ts: unknown kind of kernel class ${name}; add it to classKind`);
}

export function classesDts(classes: readonly string[]): string {
  const kinds = [...new Set(classes.map(classKind))].sort();
  return [
    "// Generated by scripts/release.ts from the exports of worker/classes.js. Do not edit.",
    "// The kernel's Durable Object, Workflow and WorkerEntrypoint classes; a site's Worker",
    '// entry re-exports them unchanged: export * from "opensignoff/worker/classes";',
    `import { ${kinds.join(", ")} } from "cloudflare:workers";`,
    "",
    ...classes.map((c) => `export declare class ${c} extends ${classKind(c)} {}`),
    "",
  ].join("\n");
}

type Raw = Record<string, any>;

// config/required.json (docs/embed.md sections 3 and 4.3): every binding,
// class, Workflow, cron, secret and var the kernel needs, made from this
// repo's wrangler.jsonc without the test-only entries. In-Worker names carry
// the OS_ prefix; account-wide names are templates on the #124 instance:
// "{instance}" is the instance name, and "{ratelimit+N}" is the instance's
// rate-limit base (instanceRateLimitBase in scripts/predeploy-check.ts) plus N.
export function requiredConfig(raw: Raw, classes: readonly string[], digest: string = contractDigest()): Raw {
  const os = (name: string) => EMBED_PREFIX + name;
  const keep = (binding: string) => !TEST_ONLY_BINDINGS.includes(binding);
  const sqlite = (raw.migrations as Raw[]).map((m) => {
    for (const k of Object.keys(m)) if (k !== "tag" && k !== "new_sqlite_classes") throw new Error(`wrangler.jsonc migration ${m.tag}: ${k} is not supported by scripts/release.ts yet`);
    return (m.new_sqlite_classes as string[]).filter((c) => !TEST_ONLY_CLASSES.includes(c));
  });
  const migrations = sqlite.filter((c) => c.length > 0).map((c, i) => ({ tag: `opensignoff-${i + 1}`, new_sqlite_classes: c }));
  const doClasses = migrations.flatMap((m) => m.new_sqlite_classes);
  return {
    $comment: "Generated by scripts/release.ts from wrangler.jsonc. In-Worker names carry the OS_ prefix. {instance} is the instance name (issue #124); {ratelimit+N} is the instance's rate-limit base plus N. A site uses either exports or migrations for the Durable Object classes, never both (docs/embed.md section 4.3).",
    compatibility_date: raw.compatibility_date,
    assets: { binding: "ASSETS", run_worker_first: true },
    worker_loaders: (raw.worker_loaders as Raw[]).filter((l) => keep(l.binding)).map((l) => ({ binding: os(l.binding) })),
    d1_databases: (raw.d1_databases as Raw[]).filter((d) => keep(d.binding)).map((d) => ({ binding: os(d.binding), database_name: "{instance}-db" })),
    // Issue #262: the file store, one bucket per instance.
    r2_buckets: (raw.r2_buckets as Raw[]).filter((b) => keep(b.binding)).map((b) => ({ binding: os(b.binding), bucket_name: "{instance}-files" })),
    durable_objects: { bindings: (raw.durable_objects.bindings as Raw[]).filter((b) => keep(b.name)).map((b) => ({ name: os(b.name), class_name: b.class_name })) },
    exports: Object.fromEntries(doClasses.map((c) => [c, { type: "durable-object", storage: "sqlite" }])),
    migrations,
    workflows: (raw.workflows as Raw[]).filter((w) => keep(w.binding)).map((w) => ({ name: `{instance}-${w.name}`, binding: os(w.binding), class_name: w.class_name })),
    ratelimits: (raw.ratelimits as Raw[]).flatMap((l, i) => (keep(l.name) ? [{ name: os(l.name), namespace_id: `{ratelimit+${i}}`, simple: l.simple }] : [])),
    // Issue #156: Cloudflare Email Service, unrestricted. Commented out in
    // wrangler.jsonc (it needs Email Routing on the account), so it is named
    // here; add and sync write it only with --email.
    send_email: [{ name: os("EMAIL") }],
    // Issue #351: the built-in backup destination, a second bucket. Commented
    // out in wrangler.jsonc (optional), so it is named here; add and sync
    // write it only with --backup-bucket.
    backup_bucket: [{ binding: os("BACKUP_BUCKET"), bucket_name: "{instance}-backups" }],
    triggers: { crons: raw.triggers.crons },
    secrets: { required: (raw.secrets.required as string[]).map(os) },
    // The dispatcher's vars (worker/kernel/host-dispatch.ts EmbedVars).
    vars: { required: [os("APP_HOST"), os("PUBLIC_ORIGIN")], optional: [os("PUBLIC_ALIASES")] },
    classes,
    // The build check (section 9): the shell in the client output must carry
    // this digest, and no config may name a test-only switch.
    contract_digest: digest,
    test_only_names: [...TEST_ONLY],
  };
}

// Licence texts of the third-party packages bundled into worker/.
function thirdPartyLicenses(inputs: string[]): string {
  const dirs = new Set<string>();
  for (const input of inputs) {
    const m = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input);
    if (m) dirs.add(m[1]);
  }
  const parts = ["Third-party code bundled into worker/ by scripts/release.ts, with each package's licence.", ""];
  for (const dir of [...dirs].sort()) {
    const pkg = JSON.parse(readFileSync(join(ROOT, dir, "package.json"), "utf8"));
    const licence = readdirSync(join(ROOT, dir)).find((f) => /^(licen[cs]e|copying)/i.test(f));
    parts.push("=".repeat(72), `${pkg.name}@${pkg.version} (${pkg.license ?? "see below"})`, "=".repeat(72));
    parts.push(licence ? readFileSync(join(ROOT, dir, licence), "utf8").replace(/\r\n/g, "\n").trimEnd() : "No licence file in the package.", "");
  }
  return parts.join("\n") + "\n";
}

async function buildShell(outDir: string): Promise<void> {
  process.env.ASTRO_TELEMETRY_DISABLED = "1";
  const { build } = await import("astro");
  const cache = mkdtempSync(join(tmpdir(), "opensignoff-release-astro-"));
  try {
    await build({ root: ROOT, base: SHELL_BASE, outDir, cacheDir: cache, logLevel: "error" });
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
  // The dispatcher sets the shell's headers in code (docs/embed.md section
  // 5.3); a _headers file here would be served as a file.
  rmSync(join(outDir, "_headers"), { force: true });
}

export type BuildResult = { out: string; version: string; ms: number; bytes: number; files: number; classes: string[] };

// Copies a text file, or a folder of them, with LF line endings: the release
// tree is the same whatever line endings the checkout has.
function copyText(from: string, to: string): void {
  if (statSync(from).isDirectory()) {
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(from)) copyText(join(from, name), join(to, name));
    return;
  }
  writeFileSync(to, readFileSync(from, "utf8").replace(/\r\n/g, "\n"));
}

// The catalog: text with LF line endings, an icon.png byte for byte, no tests/.
function copyCatalog(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    if (name === "tests") continue;
    const p = join(from, name);
    if (statSync(p).isDirectory()) copyCatalog(p, join(to, name));
    else if (name.endsWith(".png")) copyFileSync(p, join(to, name));
    else copyText(p, join(to, name));
  }
}

// The output folder is emptied first, so it must not be the repo, a folder
// above it, or a folder holding anything but an earlier package build.
export function outProblem(out: string): string | null {
  const o = resolve(out);
  const r = resolve(ROOT);
  if (o === r || (r + sep).startsWith(o.endsWith(sep) ? o : o + sep)) return `--out ${out} is this repository or a folder above it; release empties the output folder.`;
  let names: string[];
  try {
    names = readdirSync(o);
  } catch {
    return null;
  }
  if (!names.length) return null;
  try {
    const pkg = JSON.parse(readFileSync(join(o, "package.json"), "utf8"));
    if (pkg.name === "opensignoff" && pkg.bin?.opensignoff === "bin/opensignoff.js" && !names.includes(".git")) return null;
  } catch {}
  return `--out ${out} is a folder that holds other files; release empties the output folder, so it takes only an empty folder or an earlier package build.`;
}

// Builds the package into `out`, which is emptied first.

export async function buildPackage(out: string = join(ROOT, DEFAULT_OUT), opts: { shell?: boolean } = {}): Promise<BuildResult> {
  const started = Date.now();
  const digest = contractDigest();
  if (committedDigest() !== digest) throw new Error("contract/digest.ts is out of date with contract/v0. Run npm run build, commit, then release.");
  const root = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const why = outProblem(out);
  if (why) throw new Error(why);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });

  // The kernel, with the catalog as data (issue #343, scripts/catalog.ts).
  writeCatalogModule();
  const worker = join(out, "worker");
  const result = await bundleWorker(ENTRIES, worker);
  const outputs = Object.entries(result.metafile!.outputs);
  const classesOut = outputs.find(([, o]) => o.entryPoint === ENTRIES.classes);
  if (!classesOut) throw new Error("no output for the classes entry");
  const classes = [...classesOut[1].exports].sort();
  writeFileSync(join(worker, "classes.d.ts"), classesDts(classes));
  copyText(join(ROOT, "package/worker/index.d.ts"), join(worker, "index.d.ts"));
  writeFileSync(join(out, "THIRD-PARTY-LICENSES.txt"), thirdPartyLicenses(Object.keys(result.metafile!.inputs).map(toPosix)));

  // The shell, then its digest. `shell: false` (tests that need no shell)
  // writes a stand-in page instead of running Astro.
  if (opts.shell === false) {
    mkdirSync(join(out, "shell"));
    writeFileSync(join(out, "shell", "index.html"), "<!doctype html><title>stand-in shell</title>\n");
  } else await buildShell(join(out, "shell"));
  writeFileSync(join(out, "shell", "contract-digest.txt"), `${digest}\n`);

  // The contract, the config, the CLI, the licence.
  copyText(join(ROOT, "contract/v0"), join(out, "contract/v0"));
  mkdirSync(join(out, "config"));
  writeFileSync(join(out, "config/required.json"), JSON.stringify(requiredConfig(await readWranglerConfig(), classes, digest), null, 2) + "\n");
  for (const dir of ["bin", "lib", "astro"]) copyText(join(ROOT, "package", dir), join(out, dir));
  copyText(join(ROOT, "LICENSE"), join(out, "LICENSE"));
  // The catalog's folders as they are in the repository, READMEs included
  // and each plugin's own tests left out; the kernel reads only its copy in
  // worker/. No catalog/ folder: none in the package either.
  if (existsSync(join(ROOT, CATALOG_DIR))) copyCatalog(join(ROOT, CATALOG_DIR), join(out, CATALOG_DIR));

  const pkg = {
    name: "opensignoff",
    version: root.version,
    description: root.description,
    license: root.license,
    // Blocks a registry publish only; npx still installs from a git tag.
    private: true,
    type: "module",
    bin: { opensignoff: "bin/opensignoff.js" },
    exports: {
      "./worker": { types: "./worker/index.d.ts", default: "./worker/index.js" },
      "./worker/classes": { types: "./worker/classes.d.ts", default: "./worker/classes.js" },
      "./astro": { types: "./astro/index.d.ts", default: "./astro/index.js" },
      "./contract/*": "./contract/*",
      "./config/required.json": "./config/required.json",
      "./package.json": "./package.json",
    },
    engines: { node: ">=20" },
  };
  writeFileSync(join(out, "package.json"), JSON.stringify(pkg, null, 2) + "\n");

  const all = files(out);
  return { out, version: root.version, ms: Date.now() - started, bytes: all.reduce((n, p) => n + statSync(p).size, 0), files: all.length, classes };
}

// ---------------------------------------------------------------------------
// The local release commit. Git plumbing only, so HEAD, the index and the
// working tree of `repo` are never touched: blobs are written straight from
// the folder's bytes (no line-ending or ignore rules), trees with mktree, the
// commit with commit-tree on the previous release commit, then the branch ref
// and an annotated tag. Nothing is pushed.
// ---------------------------------------------------------------------------
type Git = (args: string[], input?: string) => string;

function gitIn(repo: string): Git {
  const env = { ...process.env, GIT_AUTHOR_NAME: IDENTITY.name, GIT_AUTHOR_EMAIL: IDENTITY.email, GIT_COMMITTER_NAME: IDENTITY.name, GIT_COMMITTER_EMAIL: IDENTITY.email };
  return (args, input) => execFileSync("git", ["-C", repo, ...args], { env, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

function revParse(git: Git, ref: string): string | null {
  try {
    return git(["rev-parse", "-q", "--verify", `${ref}^{commit}`]);
  } catch {
    return null;
  }
}

// The mode of a file in the release tree: the CLI is executable.
const fileMode = (path: string) => (path === "bin/opensignoff.js" ? "100755" : "100644");

export function writeTree(git: Git, dir: string): string {
  const all = files(dir);
  const hashes = git(["hash-object", "-w", "--no-filters", "--stdin-paths"], all.join("\n") + "\n").split("\n");
  const blob = new Map(all.map((p, i) => [toPosix(relative(dir, p)), hashes[i]]));
  const tree = (sub: string): string => {
    const abs = join(dir, sub);
    const lines = readdirSync(abs).map((name) => {
      const rel = sub ? `${sub}/${name}` : name;
      if (statSync(join(abs, name)).isDirectory()) return `040000 tree ${tree(rel)}\t${name}`;
      return `${fileMode(rel)} blob ${blob.get(rel)}\t${name}`;
    });
    return git(["mktree"], lines.join("\n") + (lines.length ? "\n" : ""));
  };
  return tree("");
}

export type ReleaseCommit = { commit: string; tree: string; tag: string; parent: string | null };

export function commitRelease(o: { repo: string; dir: string; version: string; source?: string }): ReleaseCommit {
  const git = gitIn(o.repo);
  const tag = `v${o.version}`;
  if (!/^\d+\.\d+\.\d+$/.test(o.version)) throw new Error(`version ${o.version} is not X.Y.Z`);
  if (revParse(git, `refs/tags/${tag}`)) throw new Error(`tag ${tag} already exists. Raise the version in package.json first.`);
  const parent = revParse(git, `refs/heads/${RELEASE_BRANCH}`);
  const tree = writeTree(git, o.dir);
  const message = `opensignoff ${tag}${o.source ? `\n\nBuilt by npm run release from ${o.source}.` : ""}\n`;
  const commit = git(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-F", "-"], message);
  // The old value guards against a concurrent change; all zeros means "must not exist".
  git(["update-ref", `refs/heads/${RELEASE_BRANCH}`, commit, parent ?? "0".repeat(40)]);
  git(["tag", "-a", tag, commit, "-m", `opensignoff ${tag}`]);
  return { commit, tree, tag, parent };
}

async function main(argv: string[]): Promise<void> {
  let out = join(ROOT, DEFAULT_OUT);
  let commit = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--commit") commit = true;
    else if (argv[i] === "--out" && argv[i + 1]) out = resolve(argv[++i]);
    else {
      console.error(`Unknown argument: ${argv[i]}. Usage: npm run release [-- [--out <dir>] [--commit]]`);
      process.exit(2);
    }
  }
  const git = gitIn(ROOT);
  if (commit) {
    if (git(["status", "--porcelain"]) !== "") throw new Error("--commit needs a clean working tree, so the release matches a commit.");
    const version = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
    if (version === "0.0.0") throw new Error("package.json version is 0.0.0. Set the release's version first.");
  }
  const r = await buildPackage(out);
  const crlf = filesWithCR(r.out);
  if (crlf.length) throw new Error(`The package has CR line endings in ${crlf.slice(0, 5).join(", ")}${crlf.length > 5 ? `, and ${crlf.length - 5} more` : ""}. Check these files out with LF (see .gitattributes), then build again. Nothing was committed or tagged.`);
  console.log(`Built opensignoff ${r.version} in ${toPosix(relative(ROOT, r.out)) || "."}: ${r.files} files, ${(r.bytes / 1048576).toFixed(2)} MiB, ${(r.ms / 1000).toFixed(1)} s.`);
  if (commit) {
    const c = commitRelease({ repo: ROOT, dir: r.out, version: r.version, source: git(["rev-parse", "HEAD"]) });
    console.log(`Committed ${c.commit} (tree ${c.tree}) on the local ${RELEASE_BRANCH} branch${c.parent ? ` after ${c.parent}` : ""}, tagged ${c.tag}. Nothing was pushed.`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

