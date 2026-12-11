// Pure Node unit test of phone numbers in full international form
// (worker/kernel/phone.ts, issue #183) on the node:sqlite stand-in for D1:
// the normalization rules, the Owner's default country, and that the
// suppression list, the do-not-contact list and the contact lookups agree on
// one number whatever form it is written or stored in. Numbers are from the
// fictional range +1 555 01xx.
import assert from "node:assert/strict";
import { test } from "node:test";
import { findContacts, upsertContact } from "../worker/kernel/crm.ts";
import { listedAt, listStatements } from "../worker/kernel/do-not-contact.ts";
import { defaultCountryCode, normalizeCountryCode, normalizePhone, phoneForms, PhoneSettingsError, phoneSettings, setPhoneSettings } from "../worker/kernel/phone.ts";
import { addSuppression, activeSuppression, listSuppressions } from "../worker/kernel/suppression.ts";
import { fakeD1 } from "./fake-d1.ts";
import { TEST_SECRETS } from "./harness.ts";

const env = () => ({ DB: fakeD1(), VAULT_KEY: TEST_SECRETS.VAULT_KEY }) as any;
const AT = "2026-12-11T12:00:00.000Z";

test("normalization: separators go, 00 becomes +, a national number gets the default code without its trunk 0", () => {
  assert.equal(normalizePhone("+1 (555) 010-0100"), "+15550100100");
  assert.equal(normalizePhone("001 555.010.0100"), "+15550100100");
  assert.equal(normalizePhone("(555) 010-0100", "1"), "+15550100100");
  assert.equal(normalizePhone("0 20 7946 0123", "44"), "+442079460123");
  assert.equal(normalizePhone("20 7946 0123", "44"), "+442079460123");
  assert.equal(normalizePhone("(555) 010-0100"), "5550100100", "no default country: kept as typed, not international");
  assert.equal(normalizePhone("+0555 010 0100"), null, "a country code never starts with 0");
  for (const bad of [null, 5550100100, "", "12345", "+1555", "abc", "+1 555 010 0100 0000 000", "555-010-0100 ext 5"]) assert.equal(normalizePhone(bad, "1"), null, String(bad));
  assert.equal(normalizeCountryCode("+44"), "44");
  assert.equal(normalizeCountryCode(" 1 "), "1");
  for (const bad of ["", "+", "0", "+0", "1234", "us", 1, null]) assert.equal(normalizeCountryCode(bad), null, String(bad));
});

test("forms: the full form first, the national forms only with a default country", () => {
  assert.deepEqual(phoneForms("+1 555 010 0100", "1"), ["+15550100100", "15550100100", "0015550100100", "5550100100", "05550100100"]);
  assert.deepEqual(phoneForms("+1 555 010 0100"), ["+15550100100", "15550100100", "0015550100100"]);
  assert.deepEqual(phoneForms("5550100100"), ["5550100100"]);
  assert.deepEqual(phoneForms("nope", "1"), []);
});

test("the Owner's default country: none until set, validated, readable, clearable", async () => {
  const e = env();
  assert.equal(await defaultCountryCode(e), null);
  assert.deepEqual(await phoneSettings(e), { defaultCountryCode: null, updatedAt: null, updatedBy: null });
  const s = await setPhoneSettings(e, { defaultCountryCode: "+44" }, "owner-1");
  assert.equal(s.defaultCountryCode, "44");
  assert.equal(await defaultCountryCode(e), "44");
  assert.equal((await phoneSettings(e)).updatedBy, "owner-1");
  for (const bad of [null, [], "x", {}, { other: 1 }, { defaultCountryCode: "1234" }, { defaultCountryCode: "+0" }, { defaultCountryCode: 1 }]) {
    await assert.rejects(setPhoneSettings(e, bad, "owner-1"), PhoneSettingsError, JSON.stringify(bad));
  }
  assert.equal((await setPhoneSettings(e, { defaultCountryCode: null }, "owner-1")).defaultCountryCode, null);
  assert.equal(await defaultCountryCode(e), null);
});

test("contacts: written in full form, found and matched in any stored form", async () => {
  const e = env();
  // A row from before the rule, in a local form.
  await upsertContact(e, "x", { phone: "5550100104", name: "Old" });
  assert.equal((await findContacts(e, { phone: "5550100104" })).length, 1);
  assert.equal((await findContacts(e, { phone: "+1 555 010 0104" })).length, 0, "no default country: a local row cannot be matched to the full form");
  await setPhoneSettings(e, { defaultCountryCode: "1" }, "owner-1");
  const found = await findContacts(e, { phone: "+1 (555) 010-0104" });
  assert.equal(found.length, 1);
  const r = await upsertContact(e, "x", { phone: "+15550100104", tags: ["t"] });
  assert.equal(r.created, false, "the same person, not a second contact");
  assert.equal(r.contact.phone, "+15550100104", "rewritten in full form on this write");
  const fresh = await upsertContact(e, "x", { phone: "(555) 010-0105" });
  assert.equal(fresh.contact.phone, "+15550100105");
  await assert.rejects(upsertContact(e, "x", { phone: "12" }), /phone must be 7 to 15 digits/);
});

test("suppression: the E.164 form blocks a contact stored in a local form, and the reverse", async () => {
  const e = env();
  const local = await upsertContact(e, "x", { phone: "5550100106", name: "Local" }); // no country yet: stored as typed
  assert.equal(local.contact.phone, "5550100106");
  // Before a country is set: a STOP from the full form cannot be matched to the local number, and a local number is no SMS address.
  assert.equal(await addSuppression(e, { channel: "sms", address: "+15550100106", reason: "stop", source: "t" }), true);
  assert.equal(await activeSuppression(e, "sms", "5550100106"), null);
  await assert.rejects(addSuppression(e, { channel: "sms", address: "5550100107", reason: "stop", source: "t" }), /does not normalize/);
  // The Owner sets the country: both directions now agree.
  await setPhoneSettings(e, { defaultCountryCode: "1" }, "owner-1");
  assert.equal(await activeSuppression(e, "sms", "5550100106"), "stop", "the entry for the full form blocks the local form");
  assert.equal(await activeSuppression(e, "sms", "(555) 010-0106"), "stop");
  assert.equal(await activeSuppression(e, "sms", "05550100106"), "stop", "trunk 0");
  const other = await upsertContact(e, "x", { phone: "+15550100108", name: "Full" });
  assert.equal(await addSuppression(e, { channel: "sms", address: "(555) 010-0108", reason: "stop", source: "t" }), true, "written in a local form");
  assert.equal(await activeSuppression(e, "sms", other.contact.phone), "stop", "blocks the contact stored in full form");
  assert.equal(await activeSuppression(e, "sms", "+1 555 010 0108"), "stop");
  assert.equal(await activeSuppression(e, "sms", "+15550100109"), null, "another number is not blocked");
  // A STOP now lands on the timeline of a contact stored in the local form.
  const stored = await upsertContact(e, "x", { phone: "5550100113", name: "Stored local" });
  await e.DB.prepare("UPDATE contacts SET phone = '5550100114' WHERE id = ?").bind(stored.contact.id).run();
  await addSuppression(e, { channel: "sms", address: "+15550100114", reason: "stop", source: "t" });
  const history = await e.DB.prepare("SELECT kind FROM timeline WHERE contact_id = ?").bind(stored.contact.id).all();
  assert.ok(history.results.some((h: { kind: string }) => h.kind === "suppression.added"), "the local-form contact was found by its number");
});

test("a country code typed twice without + is still checked as the full number", async () => {
  const e = env();
  await setPhoneSettings(e, { defaultCountryCode: "1" }, "owner-1");
  await addSuppression(e, { channel: "sms", address: "+15550100120", reason: "stop", source: "t" });
  assert.equal(await activeSuppression(e, "sms", "15550100120"), "stop", "1 555 010 0120 read as national would be +1 1555...");
  assert.equal(await activeSuppression(e, "sms", "5550100120"), "stop");
  await e.DB.batch(await listStatements(e.DB, e, [{ channel: "sms", value: "+15550100121" }], AT));
  assert.equal(await listedAt(e, "sms", "15550100121"), AT);
});

test("changing a set default country is refused while a contact phone has no +; setting or clearing it is fine", async () => {
  const e = env();
  await upsertContact(e, "x", { phone: "5550100122", name: "Local" }); // no country: stored as typed
  await setPhoneSettings(e, { defaultCountryCode: "1" }, "owner-1"); // from null: fine
  await assert.rejects(setPhoneSettings(e, { defaultCountryCode: "44" }, "owner-1"), /changing the default country would change which numbers they are/);
  assert.equal(await defaultCountryCode(e), "1");
  await setPhoneSettings(e, { defaultCountryCode: "+1" }, "owner-1"); // the same code: fine
  await setPhoneSettings(e, { defaultCountryCode: null }, "owner-1"); // to null: fine
  await setPhoneSettings(e, { defaultCountryCode: "44" }, "owner-1"); // from null: fine
  const e2 = env();
  await setPhoneSettings(e2, { defaultCountryCode: "1" }, "owner-1");
  await upsertContact(e2, "x", { phone: "(555) 010-0123" }); // stored with +
  assert.equal((await setPhoneSettings(e2, { defaultCountryCode: "44" }, "owner-1")).defaultCountryCode, "44", "every number has a +");
});

test("the suppression list shows the contact of a phone entry stored in a local form", async () => {
  const e = env();
  const c = await upsertContact(e, "x", { phone: "5550100124", name: "Legacy" });
  await setPhoneSettings(e, { defaultCountryCode: "1" }, "owner-1");
  await addSuppression(e, { channel: "sms", address: "+15550100124", reason: "stop", source: "t" });
  const list = await listSuppressions(e);
  assert.equal(list[0]!.contact?.id, c.contact.id);
});

test("do-not-contact: a deletion blocks the number in both forms", async () => {
  const e = env();
  // Deleted in the full form: any local form is blocked once a country is set.
  await e.DB.batch(await listStatements(e.DB, e, [{ channel: "sms", value: "+1 555 010 0110" }], AT));
  assert.equal(await listedAt(e, "sms", "+15550100110"), AT);
  assert.equal(await listedAt(e, "sms", "5550100110"), null, "no country set: a local number is not matched to the full form");
  await setPhoneSettings(e, { defaultCountryCode: "1" }, "owner-1");
  for (const form of ["+15550100110", "(555) 010-0110", "5550100110", "05550100110", "001 555 010 0110"]) assert.equal(await listedAt(e, "sms", form), AT, form);
  assert.equal(await listedAt(e, "sms", "+15550100111"), null);
  // Deleted in a local form before any country was set: found once one is.
  const e2 = env();
  await e2.DB.batch(await listStatements(e2.DB, e2, [{ channel: "sms", value: "5550100112" }], AT));
  assert.equal(await listedAt(e2, "sms", "5550100112"), AT, "the same form is always found");
  assert.equal(await listedAt(e2, "sms", "+15550100112"), null, "the country is not known yet");
  await setPhoneSettings(e2, { defaultCountryCode: "1" }, "owner-1");
  assert.equal(await listedAt(e2, "sms", "+15550100112"), AT, "found in the full form once a country is set");
  assert.equal(await listedAt(e2, "sms", "(555) 010-0112"), AT);
  // Email is unchanged.
  await e2.DB.batch(await listStatements(e2.DB, e2, [{ channel: "email", value: "Gone@Example.com" }], AT));
  assert.equal(await listedAt(e2, "email", "gone@example.com"), AT);
});
