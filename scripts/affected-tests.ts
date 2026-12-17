// Picks the test files a change can affect and runs them (issue #68).
// For a worker's loop only: the full `npm test` still gates every merge.
//
//   npm run test:affected
//
// Changed files = `git diff --name-status origin/main...HEAD` plus
// `git status --porcelain`. A test is picked when it changed, imports a
// changed file (directly or through other .ts files), or contains a changed
// file's repo path as a string (several tests read source as text). A fixed
// always-run list and every test that imports nothing from the repo are added.
// When unsure (package.json, the lockfile, a tsconfig, wrangler.jsonc, the
// test kits, contract/, a deleted or renamed file, an unknown file type) it
// picks every test. The picked files go to scripts/run-tests.ts as arguments.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, posix } from "node:path";

export type Change = { path: string; status: "A" | "M" | "D" | "R" | "?" };
export type TestInfo = { deps: Set<string>; text: string };
export type Selection = { all: boolean; picks: Map<string, string> };

export const ALWAYS_RUN = ["scripts/contract.test.ts"];
const RUN_ALL_FILES = new Set([
  "package.json", "package-lock.json", "wrangler.jsonc",
  "scripts/harness.ts", "scripts/kit.ts", "scripts/plugin-test-kit.ts", "scripts/run-tests.ts",
]);
const KNOWN_EXT = new Set([".ts", ".json", ".jsonc", ".md", ".sql", ".astro", ".css", ".html"]);

export function runAllReason(c: Change): string | undefined {
  if (c.status === "D" || c.status === "R") return `${c.path} was deleted or renamed`;
  const base = posix.basename(c.path);
  if (RUN_ALL_FILES.has(c.path)) return `${c.path} is shared by every test`;
  if (/^tsconfig.*\.json$/.test(base)) return `${c.path} is a tsconfig`;
  if (c.path.startsWith("contract/")) return `${c.path} is in contract/`;
  if (!KNOWN_EXT.has(posix.extname(base)) || base.startsWith(".")) return `${c.path} is a file type the script does not parse`;
  return undefined;
}

function mentions(text: string, path: string): boolean {
  if (text.includes(path)) return true;
  // path.join(ROOT, "worker", "kernel", "env.ts")
  if (text.includes(path.split("/").map((s) => JSON.stringify(s)).join(", "))) return true;
  // a test that walks a directory such as "scripts/fixtures/event-checkin"
  const parts = path.split("/");
  for (let i = 2; i < parts.length; i++) {
    const dir = parts.slice(0, i).join("/");
    if (new RegExp(`${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/?["'\`]`).test(text)) return true;
  }
  return false;
}

// Tests reach the Worker through wrangler.jsonc, plugins by name and the shell
// through its build, not by imports, so these areas pick every test that uses
// the harness or the kits (directly or through other files).
const KITS = ["scripts/harness.ts", "scripts/kit.ts", "scripts/plugin-test-kit.ts"];
const SHELL_TEST = "scripts/shell.test.ts";
function areaRule(path: string): { why: string; shell: boolean } | undefined {
  // Issue #343: the Worker embeds catalog/ as data (scripts/catalog.ts).
  if (path.startsWith("catalog/") && !path.includes("/tests/")) return { why: `${path} is embedded in the Worker as data, not imported`, shell: false };
  if (path.startsWith("worker/") || path.startsWith("scripts/fixtures/event-checkin/") || path.startsWith("scripts/fixtures/spike-probe/") || path.startsWith("scripts/probes/")) return { why: `${path} is run by the harness, not imported`, shell: false };
  if (path.startsWith("src/") || path === "scripts/build-shell.ts") return { why: `${path} is part of the shell build`, shell: true };
  return undefined;
}

// Files no test imports, but that share their code with a fake the tests use:
// a change to the key picks every test that imports the value.
const SAME_AS: Record<string, string> = {
  "scripts/fixtures/serve-fake-kernel.ts": "scripts/fixtures/fake-kernel.ts",
};

export function select(changes: Change[], tests: Map<string, TestInfo>): Selection {
  const picks = new Map<string, string>();
  for (const c of changes) {
    const why = runAllReason(c);
    if (why) {
      for (const t of tests.keys()) picks.set(t, why);
      return { all: true, picks };
    }
  }
  const add = (t: string, why: string) => { if (!picks.has(t)) picks.set(t, why); };
  for (const t of ALWAYS_RUN) if (tests.has(t)) add(t, "always runs");
  for (const [t, info] of tests) if (info.deps.size === 0) add(t, "imports nothing from the repo, always runs");
  for (const c of changes) {
    if (tests.has(c.path)) add(c.path, "changed");
    const area = areaRule(c.path);
    if (area) {
      for (const [t, info] of tests) if (KITS.some((k) => info.deps.has(k))) add(t, area.why);
      if (area.shell && tests.has(SHELL_TEST)) add(SHELL_TEST, area.why);
    }
    const same = SAME_AS[c.path];
    if (same) for (const [t, info] of tests) if (info.deps.has(same)) add(t, `${c.path} serves the fake kernel that ${same} builds`);
    for (const [t, info] of tests) {
      if (info.deps.has(c.path)) add(t, `imports ${c.path}`);
      else if (mentions(info.text, c.path)) add(t, `names ${c.path} in a string`);
    }
  }
  return { all: false, picks };
}

// Relative imports of one .ts source text, resolved to repo paths.
export function importsOf(file: string, text: string): string[] {
  const out: string[] = [];
  const re = /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g;
  for (const m of text.matchAll(re)) out.push(posix.normalize(posix.join(posix.dirname(file), m[1])));
  return out;
}

// Direct imports for every file in `sources`, then the closure for each test.
export function buildTests(sources: Map<string, string>, isTest: (p: string) => boolean): Map<string, TestInfo> {
  const direct = new Map<string, string[]>();
  for (const [f, text] of sources) if (f.endsWith(".ts")) direct.set(f, importsOf(f, text));
  const tests = new Map<string, TestInfo>();
  for (const [f, text] of sources) {
    if (!isTest(f)) continue;
    const deps = new Set<string>();
    const stack = [...(direct.get(f) ?? [])];
    while (stack.length) {
      const d = stack.pop()!;
      if (deps.has(d) || d === f) continue;
      deps.add(d);
      for (const n of direct.get(d) ?? []) stack.push(n);
    }
    tests.set(f, { deps, text });
  }
  return tests;
}

// Issue #343: a catalog plugin's own tests sit next to its bundle.
export const isTestFile = (p: string) => /^scripts\/.*\.test\.ts$/.test(p) || /^catalog\/[^/]+\/tests\/[^/]+\.test\.ts$/.test(p);

function git(args: string[]): string {
  const r = spawnSync("git", args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

export function parseNameStatus(out: string): Change[] {
  const res: Change[] = [];
  for (const line of out.split("\n").filter(Boolean)) {
    const [st, ...paths] = line.split("\t");
    const k = st[0] === "R" || st[0] === "C" ? "R" : (st[0] as Change["status"]);
    if (k === "R") for (const p of paths) res.push({ path: p, status: "R" });
    else res.push({ path: paths[0], status: k });
  }
  return res;
}

export function parsePorcelain(out: string): Change[] {
  const res: Change[] = [];
  for (const line of out.split("\n").filter(Boolean)) {
    const xy = line.slice(0, 2);
    const rest = line.slice(3);
    if (rest.startsWith('"')) { res.push({ path: rest, status: "R" }); continue; } // odd path: unsure
    if (xy.includes("R") || xy.includes("C")) {
      for (const p of rest.split(" -> ")) res.push({ path: p, status: "R" });
    } else res.push({ path: rest, status: xy.includes("D") ? "D" : xy === "??" ? "?" : "M" });
  }
  return res;
}

export function changedFiles(): Change[] {
  const committed = parseNameStatus(git(["diff", "--name-status", "-M", "origin/main...HEAD"]));
  const working = parsePorcelain(git(["status", "--porcelain", "-uall"]));
  return [...committed, ...working];
}

export function loadTests(): Map<string, TestInfo> {
  const files = git(["ls-files", "-co", "--exclude-standard", "--", "*.ts"]).split("\n").filter(Boolean);
  const sources = new Map<string, string>();
  for (const f of files) {
    try { sources.set(f, readFileSync(f, "utf8")); } catch { /* deleted but listed */ }
  }
  return buildTests(sources, isTestFile);
}

if (import.meta.main) {
  const changes = changedFiles();
  const tests = loadTests();
  const sel = select(changes, tests);
  if (changes.length === 0) console.log("affected-tests: no changes against origin/main; running only the always-run list");
  else console.log(`affected-tests: ${changes.length} changed file(s)`);
  if (sel.all) console.log(`affected-tests: running every test (${[...sel.picks.values()][0]})`);
  else for (const [t, why] of [...sel.picks].sort()) console.log(`  ${t}  (${why})`);
  console.log(`affected-tests: ${sel.picks.size} of ${tests.size} test file(s)`);
  const args = sel.all ? [] : [...sel.picks.keys()].sort();
  const r = spawnSync(process.execPath, [dirname(import.meta.filename) + "/run-tests.ts", ...args], { stdio: "inherit" });
  process.exit(r.status ?? 1);
}
