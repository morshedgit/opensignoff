// Issue #2: the example plugin's worker.ts compiles with
// @cloudflare/worker-bundler inside workerd, and its type-only import of the
// contract module is erased, so the build needs no package and no network.
// Uses the spike's /spike/compile route (test-only).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { startKernel, type Started } from "./harness.ts";

let k: Started;
const source = readFileSync(new URL("../contract/v0/examples/salon-walkin/worker.ts", import.meta.url), "utf8");

before(async () => {
  k = await startKernel();
});

after(async () => {
  await k?.stop();
});

test("example worker.ts compiles in workerd to one module with no imports", async () => {
  const res = await k.post("/spike/compile", { source });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.deepEqual(res.body.moduleNames, [res.body.mainModule]);
  assert.doesNotMatch(res.body.code, /@opensignoff\/contract/, "type-only import is erased");
  assert.doesNotMatch(res.body.code, /^\s*import\s/m, "compiled module imports nothing");
  assert.match(res.body.code, /checkIn/);
});
