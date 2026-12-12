// Issue #214: the pure rule an approved automation asks before it sends
// without a sign-off (worker/kernel/consent.ts onlyThroughMcp; the manager's
// working decision of 2026-12-12, which the owner has not reviewed yet), in
// Node with no runtime. Consent that counts only because an MCP client
// recorded it is not covered; a form sign-up, consent recorded in the app
// and a plugin's implied consent each keep a contact covered on their own.
// The whole path is scripts/automation-mcp-consent.test.ts.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { BY_USER, BY_USER_MCP, decide, onlyThroughMcp, type ConsentRow } from "../worker/kernel/consent.ts";

const NOW = Date.parse("2026-12-12T12:00:00Z");
const at = (daysAgo: number) => new Date(NOW - daysAgo * 86_400_000).toISOString();
let n = 0;
const row = (o: Partial<ConsentRow> & Pick<ConsentRow, "basis" | "given_at">): ConsentRow => ({
  id: `c${++n}`,
  contact_id: "contact-1",
  purpose: "marketing",
  channel: "email",
  state: "active",
  reason: null,
  source: "core",
  recorded_by: null,
  expires_at: null,
  confirmed_at: null,
  confirm_sent_at: null,
  created_at: o.given_at,
  ...o,
});
const throughMcp = (daysAgo: number) => row({ basis: "express", reason: BY_USER_MCP, recorded_by: "user-1", given_at: at(daysAgo) });
const inApp = (daysAgo: number) => row({ basis: "express", reason: BY_USER, recorded_by: "user-1", given_at: at(daysAgo) });
const form = (daysAgo: number, o: Partial<ConsentRow> = {}) => row({ basis: "express", reason: "public form", source: "pages", given_at: at(daysAgo), ...o });
const implied = (daysAgo: number, expiresInDays: number) => row({ basis: "implied", reason: "purchase", source: "salon-walkin", given_at: at(daysAgo), expires_at: at(-expiresInDays) });
const withdrawn = (daysAgo: number, reason = "unsubscribe link") => row({ basis: "withdrawn", reason, given_at: at(daysAgo) });

describe("onlyThroughMcp: consent that counts only because an MCP client recorded it", () => {
  test("a record made through an MCP client, and nothing else: only through MCP", () => {
    assert.equal(onlyThroughMcp([throughMcp(1)], NOW), true);
    assert.equal(onlyThroughMcp([throughMcp(3), throughMcp(1)], NOW), true, "two such records are still only that");
  });

  test("consent a person recorded in the app keeps it valid on its own, before or after the MCP record", () => {
    assert.equal(onlyThroughMcp([inApp(5), throughMcp(1)], NOW), false);
    assert.equal(onlyThroughMcp([throughMcp(5), inApp(1)], NOW), false);
    assert.equal(onlyThroughMcp([inApp(1)], NOW), false);
  });

  test("a form sign-up keeps it valid once it is active; one not confirmed yet does not", () => {
    assert.equal(onlyThroughMcp([form(5), throughMcp(1)], NOW), false);
    assert.equal(onlyThroughMcp([form(5, { confirmed_at: at(4) }), throughMcp(1)], NOW), false);
    assert.equal(onlyThroughMcp([form(5, { state: "pending" }), throughMcp(1)], NOW), true, "a pending sign-up is not consent");
  });

  test("a plugin's implied consent keeps it valid until it expires", () => {
    const rows = [implied(10, 30), throughMcp(1)];
    const answer = decide(rows, NOW);
    assert.equal(answer.valid && answer.how, BY_USER_MCP, "the rule's answer is the MCP record: express outranks implied");
    assert.equal(onlyThroughMcp(rows, NOW), false, "but the purchase alone would do");
    assert.equal(onlyThroughMcp([implied(400, -1), throughMcp(1)], NOW), true, "an expired one does not");
    assert.equal(onlyThroughMcp([implied(10, 30)], NOW), false);
  });

  test("no valid consent at all is not consent through MCP", () => {
    assert.equal(onlyThroughMcp([], NOW), false);
    assert.equal(onlyThroughMcp([throughMcp(5), withdrawn(1)], NOW), false, "withdrawn after it");
    assert.equal(onlyThroughMcp([throughMcp(5), withdrawn(1, BY_USER_MCP)], NOW), false, "a withdrawal recorded through an MCP client counts like any other");
  });

  test("after a withdrawal, the consent that counts again is the one a person recorded", () => {
    assert.equal(onlyThroughMcp([throughMcp(9), withdrawn(5), inApp(1)], NOW), false);
    assert.equal(onlyThroughMcp([throughMcp(9), withdrawn(5), form(3, { confirmed_at: at(2) })], NOW), false);
  });
});
