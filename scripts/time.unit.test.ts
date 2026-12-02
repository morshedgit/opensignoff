// Pure Node unit tests for worker/kernel/time.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cronMatches, parseDuration } from "../worker/kernel/time.ts";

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
