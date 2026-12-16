// Pure Node unit tests for worker/kernel/time.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cronMatches, MAX_WAIT_MS, parseDuration, sleepFromMs, sleepFromProblem, testSleepMs } from "../worker/kernel/time.ts";

test("parseDuration reads the manifest's sleep format and nothing else", () => {
  assert.equal(parseDuration("24 hours"), 86_400_000);
  assert.equal(parseDuration("1 second"), 1000);
  assert.equal(parseDuration("17 days"), 17 * 86_400_000);
  assert.equal(parseDuration("2 weeks"), 14 * 86_400_000);
  for (const bad of ["0 days", "1 year", "1day", " 1 day", "-1 day", "10000 days", 5, null]) assert.equal(parseDuration(bad), null, String(bad));
});

test("cronMatches: fields, lists, ranges, steps, Sunday as 0 or 7, and the day-of-month or day-of-week rule", () => {
  const at = new Date("2026-12-06T09:30:00Z"); // a Sunday
  assert.ok(cronMatches("* * * * *", at));
  assert.ok(cronMatches("30 9 * * *", at));
  assert.ok(!cronMatches("31 9 * * *", at));
  assert.ok(cronMatches("*/15 9 * * *", at));
  assert.ok(!cronMatches("*/7 9 * * *", at));
  assert.ok(cronMatches("0-30/10 8-10 * * *", at));
  assert.ok(cronMatches("30 9 * 12 0", at));
  assert.ok(cronMatches("30 9 * * 7", at));
  assert.ok(!cronMatches("30 9 * * 1-5", at));
  assert.ok(cronMatches("30 9 6 * 1", at), "day of month matches although day of week does not");
  assert.ok(cronMatches("30 9 1 * 0", at), "day of week matches although day of month does not");
  assert.ok(!cronMatches("30 9 1 * 1", at));
  for (const bad of ["61 * * * *", "* * * *", "a * * * *", "5-1 * * * *", "*/0 * * * *"]) assert.ok(!cronMatches(bad, at), bad);
});

test("isWaitTimeout accepts the deployed and the local timeout shapes, and nothing else (issue #10)", async () => {
  const { isWaitTimeout } = await import("../worker/kernel/time.ts");
  const named = Object.assign(new Error("Execution timed out after 2000ms"), { name: "WorkflowTimeoutError" });
  assert.ok(isWaitTimeout(named), "deployed: the error's name");
  assert.ok(isWaitTimeout(new Error("WorkflowTimeoutError: Execution timed out after 2000ms")), "local: name Error, message prefix");
  for (const other of [
    new Error("boom"),
    new Error("WorkflowTimeoutError: something else"),
    new Error("prefix WorkflowTimeoutError: Execution timed out after 2000ms"),
    Object.assign(new Error("x"), { name: "TimeoutError" }),
    { name: "WorkflowTimeoutError" },
    "WorkflowTimeoutError: Execution timed out after 2000ms",
    null,
    undefined,
  ]) assert.equal(isWaitTimeout(other), false, String((other as any)?.message ?? other));
});

test("testSleepMs: TEST_TIME_SCALE shortens workflow sleeps only while the test routes are on", () => {
  const day = 86_400_000;
  // Test kernel: a day becomes a second, proportions kept.
  assert.equal(testSleepMs(day, { SPIKE_ROUTES: "1", TEST_TIME_SCALE: "86400" }), 1000);
  assert.equal(testSleepMs(17 * day, { SPIKE_ROUTES: "1", TEST_TIME_SCALE: "86400" }), 17_000);
  // Never below one second.
  assert.equal(testSleepMs(2000, { SPIKE_ROUTES: "1", TEST_TIME_SCALE: "86400" }), 1000);
  // Negative: without SPIKE_ROUTES "1" the scale is ignored, so a deployed
  // kernel always sleeps the manifest's real duration.
  for (const env of [{ TEST_TIME_SCALE: "86400" }, { SPIKE_ROUTES: "0", TEST_TIME_SCALE: "86400" }, { SPIKE_ROUTES: "true", TEST_TIME_SCALE: "86400" }]) {
    assert.equal(testSleepMs(day, env), day, JSON.stringify(env));
  }
  // Negative: a scale that is not a number above 1 is ignored.
  for (const s of ["", "0", "1", "-5", "abc", "Infinity", "NaN"]) assert.equal(testSleepMs(day, { SPIKE_ROUTES: "1", TEST_TIME_SCALE: s }), day, s);
});

// Issue #325: a sleepFrom wait is clamped to 365 days, and an input that is
// neither a duration nor a time is refused when the run starts.
test("sleepFromMs clamps a duration or a time to 1 second .. 365 days, and reads nothing else", () => {
  const now = Date.parse("2026-12-16T12:00:00Z");
  assert.equal(sleepFromMs("2 hours", now), 7_200_000);
  assert.equal(sleepFromMs("9999 weeks", now), MAX_WAIT_MS, "a duration over 365 days is cut");
  assert.equal(sleepFromMs("2026-12-16T13:00:00Z", now), 3_600_000);
  assert.equal(sleepFromMs("2026-12-16T14:00:00+01:00", now), 3_600_000);
  assert.equal(sleepFromMs("2026-12-01T00:00:00Z", now), 1000, "a time already past waits a second");
  assert.equal(sleepFromMs("2099-01-01T00:00:00.000Z", now), MAX_WAIT_MS, "a time years away is cut");
  for (const bad of ["soon", "", "2026-12-24", "2026-12-24T09:00:00Z please", "Dec 24 2026", "2026-13-45T99:99:00Z", "2026-02-30T09:00:00Z", "2026-02-29T09:00:00+01:00", "2026-12-24T24:00:00Z", "2026-12-24T09:60:00Z", 3600, null, undefined]) assert.equal(sleepFromMs(bad, now), null, String(bad));
});

test("sleepFromProblem names the step and the input property a run cannot wait for", () => {
  const steps = [{ call: "mark" }, { sleepFrom: "until" }, { sleep: "1 hour" }, { sleepFrom: "later" }];
  assert.equal(sleepFromProblem(steps, { until: "2 days", later: "2026-12-24T09:00:00Z" }), null);
  assert.match(sleepFromProblem(steps, { until: "2 days" })!, /^step 4 waits for input.later, which must be a duration/);
  assert.match(sleepFromProblem(steps, { until: "tomorrow", later: "1 day" })!, /^step 2 waits for input.until/);
  assert.equal(sleepFromProblem([{ sleep: "1 hour" }], {}), null);
});
