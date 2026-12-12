// Pure Node unit test of phone numbers on contacts (worker/kernel/phone.ts,
// issue #183) on the node:sqlite stand-in for D1: the normalization rules,
// and that the contact lookups agree on one number whatever form it is
// written or stored in. Numbers are from the fictional range +1 555 01xx.
import assert from "node:assert/strict";
import { test } from "node:test";
import { findContacts, upsertContact } from "../worker/kernel/crm.ts";
import { normalizePhone, phoneForms } from "../worker/kernel/phone.ts";
import { fakeD1 } from "./fake-d1.ts";
import { TEST_SECRETS } from "./harness.ts";

const env = () => ({ DB: fakeD1(), VAULT_KEY: TEST_SECRETS.VAULT_KEY }) as any;

test("normalization: separators go, 00 becomes +, a national number is kept as typed", () => {
  assert.equal(normalizePhone("+1 (555) 010-0100"), "+15550100100");
  assert.equal(normalizePhone("001 555.010.0100"), "+15550100100");
  assert.equal(normalizePhone("(555) 010-0100"), "5550100100");
  assert.equal(normalizePhone("+0555 010 0100"), null, "a country code never starts with 0");
  for (const bad of [null, 5550100100, "", "12345", "+1555", "abc", "+1 555 010 0100 0000 000", "555-010-0100 ext 5"]) assert.equal(normalizePhone(bad), null, String(bad));
});

test("forms: the full form first, then the others it may be stored in", () => {
  assert.deepEqual(phoneForms("+1 555 010 0100"), ["+15550100100", "15550100100", "0015550100100"]);
  assert.deepEqual(phoneForms("5550100100"), ["5550100100"]);
  assert.deepEqual(phoneForms("nope"), []);
});

test("contacts: written in full form, found and matched in any stored form", async () => {
  const e = env();
  const made = await upsertContact(e, "x", { phone: "+1 555 010 0104", name: "Full" });
  assert.equal(made.contact.phone, "+15550100104");
  for (const form of ["+15550100104", "001 555 010 0104", "(+1) 555-010-0104"]) assert.equal((await findContacts(e, { phone: form })).length, 1, form);
  const r = await upsertContact(e, "x", { phone: "0015550100104", tags: ["t"] });
  assert.equal(r.created, false, "the same person, not a second contact");
  // A row stored without its +: found by the full number.
  await e.DB.prepare("UPDATE contacts SET phone = '15550100104' WHERE id = ?").bind(made.contact.id).run();
  assert.equal((await findContacts(e, { phone: "+1 555 010 0104" })).length, 1);
  const local = await upsertContact(e, "x", { phone: "(555) 010-0105" });
  assert.equal(local.contact.phone, "5550100105", "kept as typed");
  await assert.rejects(upsertContact(e, "x", { phone: "12" }), /phone must be 7 to 15 digits/);
});
