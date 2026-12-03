// Pure Node unit test (no Worker): the test-only TEST_CALL_LIMIT_MS can only
// lower the call time limit, never raise it (issue #48).
import assert from "node:assert/strict";
import { test } from "node:test";
import { CALL_LIMIT_MS, callLimitMs } from "../worker/kernel/call-limit.ts";

test("TEST_CALL_LIMIT_MS lowers the limit but never raises it", () => {
  assert.equal(callLimitMs({ SPIKE_ROUTES: "1", TEST_CALL_LIMIT_MS: "6000" }), 6000);
  assert.equal(callLimitMs({ SPIKE_ROUTES: "1", TEST_CALL_LIMIT_MS: String(CALL_LIMIT_MS * 12) }), CALL_LIMIT_MS);
  assert.equal(callLimitMs({ SPIKE_ROUTES: "1", TEST_CALL_LIMIT_MS: String(CALL_LIMIT_MS) }), CALL_LIMIT_MS);
});

test("the switch is ignored outside test mode and when it is not a positive number", () => {
  assert.equal(callLimitMs({ TEST_CALL_LIMIT_MS: "6000" }), CALL_LIMIT_MS);
  for (const bad of ["0", "-5", "abc", "Infinity", ""]) assert.equal(callLimitMs({ SPIKE_ROUTES: "1", TEST_CALL_LIMIT_MS: bad }), CALL_LIMIT_MS, bad);
});
