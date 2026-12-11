// Issue #189: an Owner removes an address from the do-not-contact list
// (docs/kernel.md section 20). Done when: an Owner removes an entry and a
// fresh opt-in for that address then allows marketing; every other role and
// path is refused; the removal is logged; no address is stored or listed.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let staff: Session;
const EMAIL = "gone.person@example.com";
const PHONE = "+15550107788";
const PLUGIN = "dnc-keeper";

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  marketer = await A.addUser(owner, "marketer", "marketer@example.test");
  staff = await A.addUser(owner, "staff", "staff@example.test");
  const res = await k.post("/test/plugins/install", { bundle: bundle({ name: PLUGIN, scopes: ["crm.contacts.write"] }) });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
  const res2 = await k.post("/test/plugins/install", { bundle: bundle({ name: CONSENTER, contractVersion: "0.3", scopes: ["crm.contacts.write", "crm.consent.write"] }) });
  assert.equal(res2.status, 202, JSON.stringify(res2.body));
  const ok2 = await k.post(`/test/approvals/${res2.body.ticket.approvalId}/approve`, { userId: owner.user.id });
  assert.equal(ok2.body.approval.result?.value?.ok, true, JSON.stringify(ok2.body));
});

after(async () => {
  await k?.stop();
});

async function crm(method: string, ...args: unknown[]) {
  const r = await k.post(`/test/plugins/${PLUGIN}/actions/call`, { input: { o: { binding: "CRM", method, args } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.result.ok, true, JSON.stringify(r.body));
  return r.body.result.value as any;
}

const CONSENTER = "dnc-consenter";
async function consent(method: string, ...args: unknown[]) {
  const r = await k.post(`/test/plugins/${CONSENTER}/actions/call`, { input: { o: { binding: "CRM", method, args } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.result.ok, true, JSON.stringify(r.body));
  return r.body.result.value as any;
}

describe("removing an address from the do-not-contact list", () => {
  let oldId: string;

  test("a deletion lists the address; every role can be told it is listed only by an Owner", async () => {
    const c = await crm("upsertContact", { email: EMAIL, phone: PHONE, name: "Gone Person" });
    oldId = c.contact.id;
    const del = await A.post(`/contacts/${oldId}/delete`, {}, owner);
    assert.equal(del.status, 200, JSON.stringify(del.body));
    const check = await A.post("/do-not-contact/check", { address: EMAIL.toUpperCase() }, owner);
    assert.equal(check.status, 200, JSON.stringify(check.body));
    assert.deepEqual(check.body.entries.map((e: { channel: string; listed: boolean }) => [e.channel, e.listed]), [["email", true]]);
    const phone = await A.post("/do-not-contact/check", { address: "+1 (555) 010-7788" }, owner);
    assert.deepEqual(phone.body.entries.map((e: { channel: string; listed: boolean }) => [e.channel, e.listed]), [["sms", true]]);
    const other = await A.post("/do-not-contact/check", { address: "someone.else@example.com" }, owner);
    assert.deepEqual(other.body.entries.map((e: { listed: boolean }) => e.listed), [false]);
    const junk = await A.post("/do-not-contact/check", { address: "not an address" }, owner);
    assert.equal(junk.status, 400);
    const none = await A.post("/do-not-contact/check", {}, owner);
    assert.equal(none.status, 400);
  });

  test("every other role is refused, and so is a request with no session", async () => {
    for (const who of [marketer, staff]) {
      for (const [path, body] of [
        ["/do-not-contact/check", { address: EMAIL }],
        ["/do-not-contact/remove", { address: EMAIL }],
      ] as const) {
        const r = await A.post(path, body, who);
        assert.equal(r.status, 403, `${path} for ${who.user.role}`);
      }
      assert.equal((await A.get("/do-not-contact/removals", who)).status, 403);
    }
    const anon = await k.post("/api/do-not-contact/remove", { address: EMAIL });
    assert.ok(anon.status === 401 || anon.status === 403, String(anon.status));
    // Still listed after every refusal.
    const check = await A.post("/do-not-contact/check", { address: EMAIL }, owner);
    assert.equal(check.body.entries[0].listed, true);
  });

  test("while listed, a new contact with the address cannot be given consent", async () => {
    const c = await crm("upsertContact", { email: EMAIL, name: "Back Again" });
    const rec = await A.post(`/contacts/${c.contact.id}/consent`, { channel: "email", basis: "express" }, owner);
    assert.equal(rec.status, 403);
    assert.equal(rec.body.error.code, "consent.refused");
  });

  test("an unlisted address is a 404 and removes nothing", async () => {
    const r = await A.post("/do-not-contact/remove", { address: "never.listed@example.com" }, owner);
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, "do-not-contact.unknown");
    assert.deepEqual((await A.get("/do-not-contact/removals", owner)).body.removals, []);
  });

  test("an Owner removes it: it is logged without the address, and a fresh opt-in then counts", async () => {
    const r = await A.post("/do-not-contact/remove", { address: EMAIL }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.removed.map((e: { channel: string }) => e.channel), ["email"]);
    const check = await A.post("/do-not-contact/check", { address: EMAIL }, owner);
    assert.equal(check.body.entries[0].listed, false);
    // The phone number stays listed: one address, one entry.
    const phone = await A.post("/do-not-contact/check", { address: PHONE }, owner);
    assert.equal(phone.body.entries[0].listed, true);

    const log = (await A.get("/do-not-contact/removals", owner)).body.removals;
    assert.equal(log.length, 1);
    assert.equal(log[0].channel, "email");
    assert.equal(log[0].removedBy, owner.user.id);
    assert.ok(log[0].removedAt && log[0].listedAt);
    assert.ok(!JSON.stringify(log).includes("example.com"), JSON.stringify(log));
    const scan = (await k.post("/test/scan", { needles: [EMAIL, "15550107788"] })).body.hits;
    assert.ok(scan.every((h: { table: string }) => h.table !== "do_not_contact" && h.table !== "do_not_contact_removals"), JSON.stringify(scan));

    // Removing gives no consent.
    const c = (await crm("upsertContact", { email: EMAIL, name: "Back Again" })).contact;
    const before = (await A.get(`/contacts/${c.id}/consent`, owner)).body.consent.marketing;
    assert.equal(before.email.valid, false);
    assert.equal(before.email.status, "withdrawn", "the contact that held the address is withdrawn by the removal");
    // A fresh opt-in does.
    const rec = await A.post(`/contacts/${c.id}/consent`, { channel: "email", basis: "express" }, owner);
    assert.equal(rec.status, 200, JSON.stringify(rec.body));
    const after = (await A.get(`/contacts/${c.id}/consent`, owner)).body.consent.marketing;
    assert.equal(after.email.valid, true);
    // A second removal finds nothing.
    assert.equal((await A.post("/do-not-contact/remove", { address: EMAIL }, owner)).status, 404);
  });

  test("removal grants no consent: old consent the list was masking does not come back", async () => {
    const addr = "masked.person@example.com";
    // A contact held the address and was deleted: it is listed.
    const first = (await crm("upsertContact", { email: addr, name: "First" })).contact.id;
    assert.equal((await A.post(`/contacts/${first}/delete`, {}, owner)).status, 200);
    // The address comes back on a new contact, which gets implied consent
    // recorded while the list masks it.
    const id = (await crm("upsertContact", { email: addr, name: "Masked" })).contact.id;
    await consent("recordImpliedConsent", { contactId: id, channel: "email", reason: "purchase" });
    assert.equal((await A.get(`/contacts/${id}/consent`, owner)).body.consent.marketing.email.status, "do_not_contact");
    assert.equal((await A.post("/do-not-contact/remove", { address: addr }, owner)).status, 200);
    const after = (await A.get(`/contacts/${id}/consent`, owner)).body.consent.marketing.email;
    assert.equal(after.valid, false, "the masked consent does not count again");
    assert.equal(after.status, "withdrawn");
    // Only a fresh opt-in counts.
    assert.equal((await A.post(`/contacts/${id}/consent`, { channel: "email", basis: "express" }, owner)).status, 200);
    assert.equal((await A.get(`/contacts/${id}/consent`, owner)).body.consent.marketing.email.valid, true);
  });

  test("deleting that contact again lists the address again", async () => {
    const c = (await crm("upsertContact", { email: EMAIL })).contact;
    assert.equal((await A.post(`/contacts/${c.id}/delete`, {}, owner)).status, 200);
    const check = await A.post("/do-not-contact/check", { address: EMAIL }, owner);
    assert.equal(check.body.entries[0].listed, true);
    assert.equal((await A.get("/do-not-contact/removals", owner)).body.removals.length, 2);
  });
});
