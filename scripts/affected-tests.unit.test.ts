// Selection logic of scripts/affected-tests.ts (issue #68). No runtime started.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { buildTests, importsOf, isTestFile, loadTests, parseNameStatus, parsePorcelain, select, type Change } from "./affected-tests.ts";

const sources = new Map<string, string>([
  ["worker/kernel/a.ts", `import { b } from "./b.ts";`],
  ["worker/kernel/b.ts", `export const b = 1;`],
  ["worker/kernel/lonely.ts", `export const x = 1;`],
  ["worker/kernel/supervisor.ts", `export const s = 1;`],
  ["scripts/harness.ts", `import { a } from "../worker/kernel/a.ts";`],
  ["scripts/one.test.ts", `import { a } from "../worker/kernel/a.ts";`],
  ["scripts/two.test.ts", `import "./harness.ts"; const f = "../worker/kernel/supervisor.ts";`],
  ["scripts/three.test.ts", `const l = import("../worker/kernel/b.ts");`],
  ["scripts/reader.test.ts", `import "./harness.ts"; path.join(ROOT, "worker", "kernel", "env.ts")`],
  ["scripts/contract.test.ts", `import "../worker/kernel/b.ts";`],
  ["scripts/plugin-tests.test.ts", `import "../worker/kernel/b.ts";`],
  ["scripts/nothing.test.ts", `console.log("no imports");`],
]);
const tests = buildTests(sources, isTestFile);
const pick = (...c: Change[]) => select(c, tests);
const m = (path: string): Change => ({ path, status: "M" });
const names = (s: ReturnType<typeof select>) => [...s.picks.keys()].sort();

describe("selection", () => {
  test("a kernel file picks importers (direct and through other files) and tests that read it as text", () => {
    const s = pick(m("worker/kernel/b.ts"));
    assert.equal(s.all, false);
    assert.deepEqual(names(s), [
      "scripts/contract.test.ts", "scripts/nothing.test.ts", "scripts/one.test.ts",
      "scripts/plugin-tests.test.ts", "scripts/reader.test.ts", "scripts/three.test.ts", "scripts/two.test.ts",
    ]);
    assert.match(s.picks.get("scripts/one.test.ts")!, /imports/);
    const t = pick(m("worker/kernel/supervisor.ts"));
    assert.match(t.picks.get("scripts/two.test.ts")!, /names worker\/kernel\/supervisor.ts in a string/);
    assert.equal(t.picks.has("scripts/one.test.ts"), false);
  });
  test("path.join pieces and a walked directory count as naming the file", () => {
    assert.match(pick(m("worker/kernel/env.ts")).picks.get("scripts/reader.test.ts")!, /string/);
  });
  test("an unrelated file picks only the always-run list", () => {
    assert.deepEqual(names(pick(m("worker/kernel/lonely.ts"))), ["scripts/contract.test.ts", "scripts/nothing.test.ts", "scripts/plugin-tests.test.ts"]);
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
    assert.equal(pick({ path: "worker/kernel/b.ts", status: "R" }).all, true);
    assert.equal(pick({ path: "worker/kernel/b.ts", status: "D" }).all, true);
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
});
