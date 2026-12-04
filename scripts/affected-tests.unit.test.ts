// Selection logic of scripts/affected-tests.ts (issue #68). No runtime started.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { buildTests, importsOf, isTestFile, loadTests, parseNameStatus, parsePorcelain, select, type Change } from "./affected-tests.ts";

const sources = new Map<string, string>([
  ["lib/kernel/a.ts", `import { b } from "./b.ts";`],
  ["lib/kernel/b.ts", `export const b = 1;`],
  ["lib/kernel/lonely.ts", `export const x = 1;`],
  ["lib/kernel/supervisor.ts", `export const s = 1;`],
  ["scripts/harness.ts", `import { a } from "../lib/kernel/a.ts";`],
  ["scripts/one.test.ts", `import { a } from "../lib/kernel/a.ts";`],
  ["scripts/two.test.ts", `import "./harness.ts"; const f = "../lib/kernel/supervisor.ts";`],
  ["scripts/three.test.ts", `const l = import("../lib/kernel/b.ts");`],
  ["scripts/reader.test.ts", `import "./harness.ts"; path.join(ROOT, "lib", "kernel", "env.ts")`],
  ["scripts/contract.test.ts", `import "../lib/kernel/b.ts";`],
  ["scripts/plugin-tests.test.ts", `import "../lib/kernel/b.ts";`],
  ["scripts/nothing.test.ts", `console.log("no imports");`],
]);
const tests = buildTests(sources, isTestFile);
const pick = (...c: Change[]) => select(c, tests);
const m = (path: string): Change => ({ path, status: "M" });
const names = (s: ReturnType<typeof select>) => [...s.picks.keys()].sort();

describe("selection", () => {
  test("a kernel file picks importers (direct and through other files) and tests that read it as text", () => {
    const s = pick(m("lib/kernel/b.ts"));
    assert.equal(s.all, false);
    assert.deepEqual(names(s), [
      "scripts/contract.test.ts", "scripts/nothing.test.ts", "scripts/one.test.ts",
      "scripts/plugin-tests.test.ts", "scripts/reader.test.ts", "scripts/three.test.ts", "scripts/two.test.ts",
    ]);
    assert.match(s.picks.get("scripts/one.test.ts")!, /imports/);
    const t = pick(m("lib/kernel/supervisor.ts"));
    assert.match(t.picks.get("scripts/two.test.ts")!, /names lib\/kernel\/supervisor.ts in a string/);
    assert.equal(t.picks.has("scripts/one.test.ts"), false);
  });
  test("path.join pieces and a walked directory count as naming the file", () => {
    assert.match(pick(m("lib/kernel/env.ts")).picks.get("scripts/reader.test.ts")!, /string/);
  });
  test("an unrelated file picks only the always-run list", () => {
    assert.deepEqual(names(pick(m("lib/kernel/lonely.ts"))), ["scripts/contract.test.ts", "scripts/nothing.test.ts", "scripts/plugin-tests.test.ts"]);
  });
  test("no changes picks only the always-run list", () => {
    assert.deepEqual(names(pick()), ["scripts/contract.test.ts", "scripts/nothing.test.ts", "scripts/plugin-tests.test.ts"]);
  });
  test("a changed test file is picked", () => {
    assert.equal(pick(m("scripts/three.test.ts")).picks.get("scripts/three.test.ts"), "changed");
  });
  test("a lockfile, the harness, package.json, wrangler.jsonc, a tsconfig or contract/ picks everything", () => {
    for (const p of ["package-lock.json", "scripts/harness.ts", "scripts/kit.ts", "scripts/plugin-test-kit.ts", "scripts/run-tests.ts", "package.json", "wrangler.jsonc", "tsconfig.shell.json", "contract/v0/scopes.json"]) {
      const s = pick(m(p));
      assert.equal(s.all, true, p);
      assert.equal(s.picks.size, tests.size, p);
    }
  });
  test("a rename or delete picks everything, and so does an unknown file type", () => {
    assert.equal(pick({ path: "lib/kernel/b.ts", status: "R" }).all, true);
    assert.equal(pick({ path: "lib/kernel/b.ts", status: "D" }).all, true);
    assert.equal(pick(m("assets/logo.png")).all, true);
    assert.equal(pick(m(".gitignore")).all, true);
  });
  test("a docs change picks only what names it", () => {
    assert.equal(pick(m("docs/kernel.md")).all, false);
  });
});

describe("parsing", () => {
  test("importsOf resolves static, side-effect and dynamic relative imports and ignores packages", () => {
    assert.deepEqual(importsOf("scripts/x.test.ts", `import a from "../w/a.ts"; import "./b.ts"; export * from "./c.ts"; import("./d.ts"); import e from "node:fs";`),
      ["w/a.ts", "scripts/b.ts", "scripts/c.ts", "scripts/d.ts"]);
  });
  test("git output", () => {
    assert.deepEqual(parseNameStatus("M\ta.ts\nD\tb.ts\nR100\told.ts\tnew.ts\nA\tc.ts\n"),
      [{ path: "a.ts", status: "M" }, { path: "b.ts", status: "D" }, { path: "old.ts", status: "R" }, { path: "new.ts", status: "R" }, { path: "c.ts", status: "A" }]);
    assert.deepEqual(parsePorcelain(" M a.ts\n?? b.ts\n D c.ts\nR  old.ts -> new.ts\n"),
      [{ path: "a.ts", status: "M" }, { path: "b.ts", status: "?" }, { path: "c.ts", status: "D" }, { path: "old.ts", status: "R" }, { path: "new.ts", status: "R" }]);
  });
});

describe("the real repo", () => {
  test("a kernel file is picked up by the tests that read it as text", () => {
    const real = loadTests();
    assert.ok(real.size >= 20);
    const s = select([m("worker/kernel/supervisor.ts")], real);
    assert.equal(s.all, false);
    assert.ok(s.picks.has("scripts/plugin-limits.test.ts"));
    assert.ok(s.picks.has("scripts/contract.test.ts"));
  });
  const real = () => loadTests();
  const need = (changed: string, wanted: string[]) => {
    const s = select([m(changed)], real());
    assert.equal(s.all, false, changed);
    for (const w of wanted) assert.ok(s.picks.has(w), `${changed} should pick ${w}`);
  };
  const integration = ["scripts/demo1.test.ts", "scripts/kernel.test.ts", "scripts/loader.test.ts", "scripts/mcp.test.ts", "scripts/flow.test.ts"];
  test("worker/ files pick every harness-based test", () => {
    for (const f of ["worker/index.ts", "worker/kernel/api.ts", "worker/kernel/install.ts", "worker/kernel/mcp.ts", "worker/kernel/contract-text.ts", "worker/kernel/test-routes.ts"]) {
      need(f, [...integration, "scripts/call-limit.test.ts", "scripts/event-guard.test.ts", "scripts/approved-send.test.ts"]);
    }
  });
  test("plugins/ files pick every harness-based test", () => {
    for (const f of ["plugins/salon-walkin/worker.ts", "plugins/salon-walkin/ui.json", "plugins/salon-walkin/manifest.json", "plugins/salon-walkin/migrations/0001_init.sql", "plugins/probe/worker.ts"]) need(f, integration);
  });
  test("scripts/probes/ files pick plugin-limits", () => {
    need("scripts/probes/limits-probe/worker.ts", ["scripts/plugin-limits.test.ts", ...integration]);
  });
  test("the fake kernel server picks the tests that use the fake kernel", () => {
    need("scripts/fixtures/serve-fake-kernel.ts", ["scripts/shell.test.ts", "scripts/deploy.test.ts"]);
  });
  test("shell sources and the shell build pick shell.test.ts", () => {
    for (const f of ["src/shell/app.ts", "src/pages/index.astro", "src/styles/shell.css", "scripts/build-shell.ts"]) need(f, ["scripts/shell.test.ts"]);
  });
});
