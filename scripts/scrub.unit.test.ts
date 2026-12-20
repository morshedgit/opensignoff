// Issue #427 (F-01): a deleted contact's id, email and phone are found in
// stored text as whole values only (worker/kernel/scrub.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { matchers, namesContact, scrubStored, scrubText, type Needles } from "../worker/kernel/scrub.ts";

const M = "[deleted contact]";
const ann: Needles = { id: "6f1c2d3e-0000-4000-8000-000000000001", email: "ann@example.com", phones: ["+15551234567", "15551234567", "0015551234567"] };
const ms = matchers(ann);

test("an email matches only as a whole address, in any case, before a sentence's last period", () => {
  assert.equal(scrubText("Write to ann@example.com.", ms, M), `Write to ${M}.`);
  assert.equal(scrubText("ANN@Example.COM, then", ms, M), `${M}, then`);
  assert.equal(scrubText("<ann@example.com>", ms, M), `<${M}>`);
  for (const other of ["joann@example.com", "jo.ann@example.com", "ann@example.com.au", "ann@example.com-shop.net", "x+ann@example.com"]) assert.equal(scrubText(other, ms, M), other, other);
  // Issue #427: whatever the kernel accepts before the @ (identity.ts), such
  // as an apostrophe, a backtick or a letter outside ASCII, is part of
  // another address.
  for (const other of ["o'ann@example.com", "`ann@example.com", "éann@example.com", "jo-ann@example.com"]) assert.equal(scrubText(other, ms, M), other, other);
  assert.equal(scrubText("(ann@example.com) \"ann@example.com\" to:ann@example.com", ms, M), `(${M}) "${M}" to:${M}`);
});

test("a phone number matches only with no digit on either side, in each of its forms", () => {
  assert.equal(scrubText("call +15551234567 now", ms, M), `call ${M} now`);
  assert.equal(scrubText("call 0015551234567", ms, M), `call ${M}`);
  assert.equal(scrubText("tel:15551234567;", ms, M), `tel:${M};`);
  for (const other of ["155512345678", "215551234567", "+155512345679"]) assert.equal(scrubText(other, ms, M), other, other);
});

test("JSON stays valid: strings, keys and numbers are rewritten one by one", () => {
  const out = scrubStored(JSON.stringify({ who: "ann@example.com", n: 15551234567, other: "joann@example.com", list: ["Met ann@example.com."], "ann@example.com": 1, id: ann.id }), ms, M)!;
  assert.deepEqual(JSON.parse(out), { who: M, n: M, other: "joann@example.com", list: [`Met ${M}.`], [M]: 1, id: M });
  const same = JSON.stringify({ other: "joann@example.com" });
  assert.equal(scrubStored(same, ms, M), same);
  assert.equal(scrubStored("not json ann@example.com", ms, M), `not json ${M}`);
});

test("a request names the contact by its id anywhere, or its address or number as a whole value, never inside longer text", () => {
  assert.equal(namesContact({ to: [ann.id] }, ann), true);
  assert.equal(namesContact({ to: "ann@example.com" }, ann), true);
  assert.equal(namesContact({ phone: "+15551234567" }, ann), true);
  assert.equal(namesContact({ text: "Ask ann@example.com" }, ann), false);
  assert.equal(namesContact({ to: "joann@example.com" }, ann), false);
});
