// Issue #416: the values an event carries, without a kernel. The validator's
// checks of a declaration, the value checks the kernel's emit shares, the
// form's values, and the catalogue rows that list them.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { eventDataProblem, formValues, isWebAddress } from "../contract/v0/event-data.ts";
import { triggerEntry, validateBundle, type Manifest } from "../contract/v0/validate.ts";
import { bundle } from "./kit.ts";

const VISIT = { type: "shop.visit", description: "A visit.", payloadSchema: { type: "object", properties: { contactId: { type: "string" } }, required: ["contactId"] }, readScopes: ["crm.contacts.read"], contact: "contactId" };
const codes = (e: Record<string, unknown>) => validateBundle(bundle({ name: "shop", scopes: ["events.emit"], events: { emits: [e] } })).errors.map((x) => `${x.code} ${x.path} ${x.message}`);

describe("the validator: an event's declared values", () => {
  test("names to text, url or number are accepted", () => {
    assert.deepEqual(codes({ ...VISIT, data: { link: "url", code: "text", amount: "number", "order-id": "text", _x: "text" } }), []);
  });

  test("a bad type, a bad name, none or too many are refused", () => {
    assert.ok(codes({ ...VISIT, data: { link: "html" } }).some((c) => c.startsWith("schema.")), "a type outside text, url, number");
    assert.ok(codes({ ...VISIT, data: {} }).some((c) => c.startsWith("schema.")), "an empty declaration");
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`v${i}`, "text"]));
    assert.ok(codes({ ...VISIT, data: many }).some((c) => c.startsWith("schema.")), "21 values");
    assert.ok(codes({ ...VISIT, data: { "1st": "text" } }).some((c) => c.startsWith("manifest.event-data /events/emits/0/data") && /is not a value name/.test(c)));
    assert.ok(codes({ ...VISIT, data: { "a.b": "text" } }).some((c) => c.startsWith("manifest.event-data")));
  });

  test("the payloadSchema may not declare data itself", () => {
    const e = { ...VISIT, payloadSchema: { ...VISIT.payloadSchema, properties: { ...VISIT.payloadSchema.properties, data: { type: "object" } } } };
    assert.ok(codes(e).some((c) => c.startsWith("manifest.event-data /events/emits/0/payloadSchema/properties/data")));
  });

  test("the catalogue row carries the declaration; form.sent carries any name as text", () => {
    const shop = { contractVersion: "0.7", name: "shop", version: "1.0.0", scopes: ["events.emit"], actions: [], events: { emits: [{ ...VISIT, data: { link: "url" } }] } } as unknown as Manifest;
    assert.deepEqual(triggerEntry("shop.visit", [shop])?.data, { link: "url" });
    assert.deepEqual(triggerEntry("form.sent", [])?.data, { "*": "text" });
    assert.equal(triggerEntry("crm.contact.tagged", [])?.data, undefined);
  });
});

describe("the values an event carries", () => {
  const decl = { link: "url", note: "text", count: "number" } as const;

  test("declared values of the right type pass; each may be left out", () => {
    assert.equal(eventDataProblem(decl, { link: "https://example.com/a?b=1&c=2#d", note: "two\nlines\tand a tab", count: 0 }), null);
    assert.equal(eventDataProblem(decl, {}), null);
    assert.equal(eventDataProblem(decl, { link: "http://example.com" }), null);
  });

  test("negative: a link must be an http or https address, with no spaces", () => {
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "ftp://example.com", "https://", "https://exa mple.com", "//example.com", "https://example.com/\"x", "https://example.com/" + "a".repeat(2000)]) {
      assert.match(eventDataProblem(decl, { link: bad }) ?? "", /must be a web address/, bad);
      assert.equal(isWebAddress(bad), false, bad);
    }
  });

  test("negative: wrong types, hidden characters, long text and undeclared names", () => {
    assert.match(eventDataProblem(decl, { count: "2" }) ?? "", /must be a number/);
    assert.match(eventDataProblem(decl, { count: Number.NaN }) ?? "", /must be a number/);
    assert.match(eventDataProblem(decl, { note: 3 }) ?? "", /must be text/);
    assert.match(eventDataProblem(decl, { note: "a​b" }) ?? "", /hidden or control characters/);
    assert.match(eventDataProblem(decl, { note: "a\u0007b" }) ?? "", /hidden or control characters/);
    assert.match(eventDataProblem(decl, { note: "x".repeat(1001) }) ?? "", /longer than 1000/);
    assert.match(eventDataProblem(decl, { coupon: "X" }) ?? "", /not declared/);
    assert.match(eventDataProblem(decl, ["x"]) ?? "", /must be an object/);
  });

  test("form.sent: the answers as text, leaving out what a value cannot hold", () => {
    const v = formValues({ email: "a@example.com", company: "Acme", "bad name": "x", long: "y".repeat(1001), hidden: "a​b", note: "two\nlines" });
    assert.deepEqual(v, { email: "a@example.com", company: "Acme", note: "two\nlines" });
    assert.equal(eventDataProblem({ "*": "text" }, v), null);
    assert.match(eventDataProblem({ "*": "text" }, { "bad name": "x" }) ?? "", /not declared/);
  });
});
