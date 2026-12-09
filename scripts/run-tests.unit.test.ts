// TEST_CONCURRENCY handling in scripts/run-tests.ts (PR #69 review follow-up).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import { concurrency } from "./run-tests.ts";

describe("TEST_CONCURRENCY", () => {
  test("empty or unset is ignored and memory decides", () => {
    assert.equal(concurrency(16000, ""), 3);
    // undefined falls back to the real environment, so the test controls it.
    const saved = process.env.TEST_CONCURRENCY;
    delete process.env.TEST_CONCURRENCY;
    try {
      assert.equal(concurrency(16000, undefined), 3);
    } finally {
      if (saved === undefined) delete process.env.TEST_CONCURRENCY;
      else process.env.TEST_CONCURRENCY = saved;
    }
    assert.equal(concurrency(2000, ""), 1);
    assert.equal(concurrency(2900, ""), 2);
  });
  test("a valid value is used, even above the default maximum", () => {
    assert.equal(concurrency(100, "1"), 1);
    assert.equal(concurrency(100, "5"), 5);
  });
  test("0, 1.5 and abc are rejected", () => {
    for (const bad of ["0", "1.5", "abc", "-1"]) assert.throws(() => concurrency(16000, bad), /whole number of at least 1/, bad);
  });
  test("the script exits 2 on a bad value before running anything", () => {
    for (const bad of ["0", "1.5", "abc"]) {
      const r = spawnSync(process.execPath, ["scripts/run-tests.ts", "scripts/does-not-exist.test.ts"], { env: { ...process.env, TEST_CONCURRENCY: bad }, encoding: "utf8" });
      assert.equal(r.status, 2, bad);
      assert.match(r.stderr, /TEST_CONCURRENCY must be a whole number/);
    }
  });
});
