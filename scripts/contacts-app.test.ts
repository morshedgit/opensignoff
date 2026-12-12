// Issue #218: a person adds or corrects a contact in the app, and a
// contact's page learns what stands in the way of marketing. Through the
// real kernel in Wrangler's local runtime.
//
// - POST /api/contacts and POST /api/contacts/:id are open to every role and
//   make the same write as the MCP save_contact tool (scripts/
//   mcp-save-contact.test.ts): the phone in full international form, a
//   timeline entry that names who did it (here `via: "app"`), and the
//   address of a contact who asked to stop is changed by an Owner only;
// - GET /api/contacts/:id/consent also answers `stops`: the stop that
//   stands, with how it was made and who recorded it, and the suppression
//   list's entries for the contact's address. An entry's id goes to an Owner
//   only.
//
// The whole way back after an unsubscribe, through the screens, is
// scripts/contact-way-back.test.ts.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let staff: Session;

const one = async (id: string, as: Session = owner) => (await A.get(`/contacts/${id}`, as)).body;
const history = async (id: string) => (await one(id)).history as { kind: string; source: string; summary: { text: string }; data: { value: any } | null }[];
const saved = async (id: string) => (await history(id)).filter((h) => h.kind === "contact.saved");
const consent = async (id: string, as: Session = owner) => (await A.get(`/contacts/${id}/consent`, as)).body;

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  marketer = await A.addUser(owner, "marketer", "marketer@example.com");
  staff = await A.addUser(owner, "staff", "staff@example.com");
});

after(async () => {
  await k?.stop();
});

describe("contacts in the app: any role adds and corrects one", () => {
  let id: string;

  test("Staff adds a contact by phone: the number in full international form, and the timeline says who", async () => {
    const r = await A.post("/contacts", { name: "Sam Example", phone: "+1 202 555 0143" }, staff);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.created, true);
    assert.deepEqual(r.body.matched, []);
    assert.deepEqual(Object.keys(r.body).sort(), ["contact", "created", "matched"]);
    id = r.body.contact.id;
    assert.equal(r.body.contact.phone, "+12025550143");
    assert.equal(r.body.contact.email, null);
    assert.deepEqual(r.body.contact.name, { kind: "untrusted_text", text: "Sam Example", source: "plugin" });
    const [entry] = await saved(id);
    assert.equal(entry.source, "core");
    assert.equal(entry.summary.text, "A workspace user added this contact");
    assert.deepEqual(entry.data?.value, { by: staff.user.id, via: "app", created: true, fields: ["name", "phone"] });
    const c = await consent(id);
    assert.deepEqual(c.consent.marketing.sms, { valid: false, status: "none", at: null }, "adding a contact records no consent");
    assert.deepEqual(c.stops, {
      email: { withdrawal: null, suppressions: [], noAddress: "This contact has no email address, so consent to marketing email has nothing to be recorded for." },
      sms: { withdrawal: null, suppressions: [], noAddress: null },
    });
  });

  // Issue #218 (review): Add was match-or-create, so a new name and a new
  // email with an existing contact's phone turned that record into the new
  // person. Add now only adds.
  test("Add never changes a contact that is already there: the answer is that contact, untouched, and what found it (issue #218)", async () => {
    const list = async () => (await A.get("/contacts", owner)).body.contacts as { id: string }[];
    const before = (await list()).length;
    const untouched = async (why: string, contacts = before) => {
      const c = (await one(id)).contact;
      assert.deepEqual([c.name.text, c.email, c.phone], ["Sam Example", null, "+12025550143"], why);
      assert.equal((await saved(id)).length, 1, `${why}: no timeline entry`);
      assert.equal((await list()).length, contacts, `${why}: no contact was added`);
    };
    // Every role: a new name and a new email with this contact's phone, as typed in any form.
    for (const [as, phone] of [
      [staff, "+12025550143"],
      [marketer, "+1 (202) 555-0143"],
      [owner, "0012025550143"],
    ] as const) {
      const r = await A.post("/contacts", { name: "Jo Example", email: "jo@example.com", phone }, as);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(Object.keys(r.body).sort(), ["contact", "created", "matched"]);
      assert.equal(r.body.created, false);
      assert.deepEqual(r.body.matched, ["phone"]);
      assert.equal(r.body.contact.id, id);
      assert.deepEqual([r.body.contact.name.text, r.body.contact.email, r.body.contact.phone], ["Sam Example", null, "+12025550143"], "the answer is the contact as it is");
      await untouched(as.user.role);
    }
    assert.equal((await A.get(`/contacts?text=${encodeURIComponent("jo@example.com")}`, owner)).body.contacts.length, 0);

    // The email is what finds a contact first; both are named when both do.
    const alex = await A.post("/contacts", { name: "Alex Example", email: "alex@example.com", phone: "+12025550144" }, owner);
    assert.equal(alex.status, 201, JSON.stringify(alex.body));
    const byEmail = await A.post("/contacts", { name: "Someone Else", email: "ALEX@example.com" }, staff);
    assert.equal(byEmail.status, 200, JSON.stringify(byEmail.body));
    assert.deepEqual([byEmail.body.created, byEmail.body.matched, byEmail.body.contact.id], [false, ["email"], alex.body.contact.id]);
    const both = await A.post("/contacts", { email: "alex@example.com", phone: "+12025550144" }, staff);
    assert.deepEqual([both.status, both.body.created, both.body.matched, both.body.contact.id], [200, false, ["email", "phone"], alex.body.contact.id]);
    assert.equal((await one(alex.body.contact.id)).contact.name.text, "Alex Example");
    assert.equal((await saved(alex.body.contact.id)).length, 1);

    // One contact's email with another's phone: refused, as before, and nothing is changed.
    const two = await A.post("/contacts", { name: "Two People", email: "alex@example.com", phone: "+12025550143" }, owner);
    assert.equal(two.status, 400, JSON.stringify(two.body));
    assert.equal(two.body.error.message, "the email and the phone belong to two different contacts");
    // Alex Example is the one contact that was added in this test.
    await untouched("two contacts", before + 1);
    assert.equal((await one(alex.body.contact.id)).contact.phone, "+12025550144");
  });

  test("two adds of the same new contact at once make one contact; the other is told it is already there", async () => {
    const answers = await Promise.all([A.post("/contacts", { name: "Race One", email: "race@example.com" }, staff), A.post("/contacts", { name: "Race Two", email: "race@example.com" }, marketer)]);
    assert.deepEqual(answers.map((r) => r.status).sort(), [200, 201], JSON.stringify(answers.map((r) => r.body)));
    const made = answers.find((r) => r.status === 201)!;
    const found = answers.find((r) => r.status === 200)!;
    assert.equal(found.body.contact.id, made.body.contact.id);
    assert.deepEqual([found.body.created, found.body.matched], [false, ["email"]]);
    const c = (await one(made.body.contact.id)).contact;
    assert.equal(c.name.text, made.body.contact.name.text, "the one that was added keeps its own name");
    assert.equal((await saved(made.body.contact.id)).length, 1);
    assert.equal((await A.get(`/contacts?text=${encodeURIComponent("race@example.com")}`, owner)).body.contacts.length, 1);
  });

  test("negative: no address, a bad address and a field the app does not take are refused, and nothing is added", async () => {
    const before = (await A.get("/contacts", owner)).body.contacts.length;
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ name: "No Address" }, /a contact needs an email or a phone/],
      [{ email: "not-an-address" }, /email is not a valid address/],
      [{ phone: "12" }, /phone/],
      [{ email: "tagged@example.com", tags: ["vip"] }, /unknown field tags/],
      [{ email: "noted@example.com", notes: "Call back" }, /unknown field notes/],
      // A value that is not text is refused in words too, never an error page.
      [{ email: 5 }, /email is not a valid address/],
      [{ email: null }, /email is not a valid address/],
      [{ email: ["typed@example.com"] }, /email is not a valid address/],
      [{ phone: {} }, /phone must be 7 to 15 digits/],
      [{ phone: 12025550146 }, /phone must be 7 to 15 digits/],
      [{ name: 5, email: "typed@example.com" }, /name must be a string/],
      [{ name: null, phone: "+12025550146" }, /name must be a string/],
    ];
    for (const [body, message] of cases) {
      const r = await A.post("/contacts", body, owner);
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.equal(r.body.error.code, "input.invalid");
      assert.match(r.body.error.message, message);
    }
    assert.equal((await A.post("/contacts", { email: "nobody@example.com" }, null)).status, 401);
    assert.equal((await A.get("/contacts", owner)).body.contacts.length, before);
  });

  test("a contact is corrected by its id: what is given changes, the rest stays", async () => {
    const r = await A.post(`/contacts/${id}`, { name: "Sam Q. Example", email: "Sam@Example.com" }, staff);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.changed, true);
    assert.equal(r.body.contact.name.text, "Sam Q. Example");
    assert.equal(r.body.contact.email, "sam@example.com");
    assert.equal(r.body.contact.phone, "+12025550143", "a field left out keeps what is stored");
    const entries = await saved(id);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].summary.text, "A workspace user changed this contact's email address and name");
    assert.deepEqual(entries[0].data?.value, { by: staff.user.id, via: "app", created: false, fields: ["email", "name"], changes: { email: { from: null, to: "sam@example.com" } } });

    // The same again, each in another spelling: nothing changed, so nothing is written.
    const same = await A.post(`/contacts/${id}`, { name: "Sam Q. Example", email: "sam@example.com", phone: "+1 202 555 0143" }, staff);
    assert.equal(same.status, 200);
    assert.equal(same.body.changed, false);
    assert.equal((await saved(id)).length, 2, "no entry for a save that changed nothing");

    // A name that is empty or only spaces is a box left empty: the stored
    // name is kept, never blanked.
    for (const name of ["", "   "]) {
      const kept = await A.post(`/contacts/${id}`, { name }, marketer);
      assert.deepEqual([kept.status, kept.body.changed, kept.body.contact.name.text], [200, false, "Sam Q. Example"], JSON.stringify(kept.body));
    }
    assert.equal((await saved(id)).length, 2);
    // On Add it is a contact without a name.
    const nameless = await A.post("/contacts", { name: "  ", email: "nameless@example.com" }, staff);
    assert.deepEqual([nameless.status, nameless.body.contact.name], [201, null], JSON.stringify(nameless.body));
    assert.deepEqual((await saved(nameless.body.contact.id))[0].data?.value.fields, ["email"]);
  });

  // Issue #218 (review): consent and a stop stay with the contact when its
  // address changes, so the entry is the record of the address they were
  // said for.
  test("the timeline entry of a change names the fields that changed, with an email or a phone as it was before and after", async () => {
    const made = await A.post("/contacts", { name: "Casey Example", email: "casey@example.com", phone: "+12025550180" }, owner);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const casey = made.body.contact.id;
    // Everything is sent, as a form does; only the email is different.
    const r = await A.post(`/contacts/${casey}`, { name: "Casey Example", email: "Casey.New@Example.com", phone: "+1 202 555 0180" }, staff);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(Object.keys(r.body).sort(), ["changed", "contact"], "the answer is the contact and whether it changed");
    let [entry] = await saved(casey);
    assert.equal(entry.summary.text, "A workspace user changed this contact's email address");
    assert.deepEqual(entry.data?.value, { by: staff.user.id, via: "app", created: false, fields: ["email"], changes: { email: { from: "casey@example.com", to: "casey.new@example.com" } } });

    // Both addresses and the name at once.
    const all = await A.post(`/contacts/${casey}`, { name: "Casey Q. Example", email: "casey@example.com", phone: "+12025550181" }, marketer);
    assert.equal(all.status, 200, JSON.stringify(all.body));
    [entry] = await saved(casey);
    assert.equal(entry.summary.text, "A workspace user changed this contact's email address, name and phone number");
    assert.deepEqual(entry.data?.value, {
      by: marketer.user.id,
      via: "app",
      created: false,
      fields: ["email", "name", "phone"],
      changes: { email: { from: "casey.new@example.com", to: "casey@example.com" }, phone: { from: "+12025550180", to: "+12025550181" } },
    });

    // A name alone: no address changed, so the entry holds none.
    assert.equal((await A.post(`/contacts/${casey}`, { name: "Casey Example", email: "casey@example.com" }, owner)).status, 200);
    [entry] = await saved(casey);
    assert.deepEqual(entry.data?.value, { by: owner.user.id, via: "app", created: false, fields: ["name"] });
    assert.equal((await saved(casey)).length, 4);
  });

  test("negative: an unknown id, and an address another contact has, are refused; nothing is merged", async () => {
    // Alex Example (alex@example.com, +12025550144) was added above.
    const [other] = (await A.get(`/contacts?text=${encodeURIComponent("alex@example.com")}`, owner)).body.contacts as { id: string }[];
    assert.ok(other, "the other contact is there");
    const none = await A.post("/contacts/no-such-contact", { name: "Nobody" }, owner);
    assert.equal(none.status, 404);
    assert.equal(none.body.error.code, "contact.unknown");
    const refused: [Record<string, unknown>, RegExp][] = [
      [{ email: "alex@example.com" }, /another contact has this email/],
      [{ phone: "+1 (202) 555-0144" }, /another contact has this phone/],
      [{ email: "sam@example.com", tags: ["vip"] }, /unknown field tags/],
      // A value that is not text.
      [{ email: 5 }, /email is not a valid address/],
      [{ phone: {} }, /phone must be 7 to 15 digits/],
      [{ name: 5 }, /name must be a string/],
      [{ name: null, email: "sam@example.com" }, /name must be a string/],
    ];
    for (const [body, message] of refused) {
      const r = await A.post(`/contacts/${id}`, body, owner);
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.equal(r.body.error.code, "input.invalid");
      assert.match(r.body.error.message, message);
    }
    const mine = (await one(id)).contact;
    assert.equal(mine.email, "sam@example.com");
    assert.equal(mine.phone, "+12025550143");
    assert.equal(mine.name.text, "Sam Q. Example");
    assert.equal((await saved(id)).length, 2, "a refused save leaves no timeline entry");
    assert.equal((await one(other.id)).contact.email, "alex@example.com");
  });

  test("with the Owner's default country, a number typed without one is kept in full form too", async () => {
    assert.equal((await A.post("/settings/phone", { defaultCountryCode: "+1" }, owner)).status, 200);
    const r = await A.post("/contacts", { name: "Jordan Example", phone: "(202) 555-0145" }, staff);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.contact.phone, "+12025550145");
  });
});

describe("contacts in the app: a stop stays with the contact, and its page says what stands in the way", () => {
  let id: string;
  const EMAIL = "morgan@example.com";

  // Issue #218 (review): the stop is kept with the contact, and it does not
  // freeze the address for an Owner.
  test("the address of a contact who asked to stop: a Marketer and Staff are refused and told who can; an Owner changes it, and the stop stays with the contact (issue #218)", async () => {
    const made = await A.post("/contacts", { name: "Morgan Example", email: EMAIL, phone: "+12025550161" }, owner);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    id = made.body.contact.id;
    assert.equal((await A.post(`/contacts/${id}/consent`, { channel: "email", basis: "withdrawn" }, staff)).status, 200);

    for (const as of [marketer, staff]) {
      const no = await A.post(`/contacts/${id}`, { name: "Morgan Q. Example", email: "morgan.new@example.com" }, as);
      assert.equal(no.status, 409, JSON.stringify(no.body));
      assert.equal(no.body.error.code, "contact.stop-kept");
      assert.equal(no.body.error.message, "This contact asked to stop getting marketing email, and that is kept with the contact. Only an Owner can change their email address. Nothing was saved.");
    }
    const kept = (await one(id)).contact;
    assert.deepEqual([kept.name.text, kept.email], ["Morgan Example", EMAIL], "a refused save writes nothing, the name included");
    assert.equal((await saved(id)).length, 1, "and leaves no timeline entry");
    // An add with the contact's phone and another email changes nothing either: Add never changes a contact.
    const add = await A.post("/contacts", { phone: "+12025550161", email: "morgan.new@example.com" }, owner);
    assert.deepEqual([add.status, add.body.created, add.body.matched, add.body.contact.id, add.body.contact.email], [200, false, ["phone"], id, EMAIL]);
    assert.equal((await one(id)).contact.email, EMAIL);
    assert.equal((await A.get(`/contacts?text=${encodeURIComponent("morgan.new")}`, owner)).body.contacts.length, 0, "no second contact was made for the new address");

    // The stop is for email: the phone and the name still change, for them too.
    const phone = await A.post(`/contacts/${id}`, { phone: "+12025550162", name: "Morgan Q. Example" }, marketer);
    assert.equal(phone.status, 200, JSON.stringify(phone.body));
    assert.equal(phone.body.contact.phone, "+12025550162");
    assert.equal(phone.body.contact.email, EMAIL);

    // An Owner changes the address. The stop stays with the contact, and the
    // timeline entry is the record of the address it was said for.
    const moved = await A.post(`/contacts/${id}`, { email: "Morgan.New@example.com" }, owner);
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.deepEqual(Object.keys(moved.body).sort(), ["changed", "contact"]);
    assert.deepEqual([moved.body.changed, moved.body.contact.email], [true, "morgan.new@example.com"]);
    const [entry] = await saved(id);
    assert.equal(entry.summary.text, "A workspace user changed this contact's email address");
    assert.deepEqual(entry.data?.value, { by: owner.user.id, via: "app", created: false, fields: ["email"], changes: { email: { from: EMAIL, to: "morgan.new@example.com" } } });
    for (const as of [owner, marketer, staff]) {
      const c = await consent(id, as);
      assert.equal(c.consent.marketing.email.status, "withdrawn", "the stop holds for the new address");
      assert.equal(c.stops.email.withdrawal.recordedBy.userId, staff.user.id);
    }
    // Lifting it is still the Owner's "agreed", not a Marketer's.
    assert.equal((await A.post(`/contacts/${id}/consent`, { channel: "email", basis: "express" }, marketer)).status, 403);
    // The Owner puts the address back, which the tests below use.
    const back = await A.post(`/contacts/${id}`, { email: EMAIL }, owner);
    assert.deepEqual([back.status, back.body.contact.email], [200, EMAIL]);
    assert.equal((await consent(id)).consent.marketing.email.status, "withdrawn");
  });

  // Issue #218 (review): the lookup finds a number in every form it may be
  // stored in, so the same number written another way is not another address.
  test("a contact who asked to stop text messages, whose number is stored without a country code: written another way it is not refused and stays as stored; another number is refused; an Owner writes it in full (issue #218)", async () => {
    // Kept as typed: there is no default country when the contact is added.
    assert.equal((await A.post("/settings/phone", { defaultCountryCode: null }, owner)).status, 200);
    const made = await A.post("/contacts", { name: "Riley Example", phone: "2025550147" }, staff);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const riley = made.body.contact.id as string;
    assert.equal(made.body.contact.phone, "2025550147");
    assert.equal((await A.post(`/contacts/${riley}/consent`, { channel: "sms", basis: "withdrawn" }, staff)).status, 200);
    assert.equal((await A.post("/settings/phone", { defaultCountryCode: "+1" }, owner)).status, 200);

    // In full, exactly as stored, and with spaces and brackets: one number.
    for (const [as, phone] of [
      [marketer, "+12025550147"],
      [staff, "2025550147"],
      [marketer, "(202) 555-0147"],
    ] as const) {
      const r = await A.post(`/contacts/${riley}`, { phone }, as);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual([r.body.changed, r.body.phoneKept, r.body.contact.phone], [false, true, "2025550147"], phone);
    }
    assert.equal((await saved(riley)).length, 1, "nothing was written, so there is no entry");
    // With a name: the name is saved, and the number is not among the fields that changed.
    const named = await A.post(`/contacts/${riley}`, { name: "Riley Q. Example", phone: "+1 202 555 0147" }, marketer);
    assert.deepEqual([named.status, named.body.changed, named.body.phoneKept, named.body.contact.phone, named.body.contact.name.text], [200, true, true, "2025550147", "Riley Q. Example"], JSON.stringify(named.body));
    let [entry] = await saved(riley);
    assert.equal(entry.summary.text, "A workspace user changed this contact's name");
    assert.deepEqual(entry.data?.value, { by: marketer.user.id, via: "app", created: false, fields: ["name"] });

    // Another number: refused, and nothing is saved.
    for (const as of [marketer, staff]) {
      const no = await A.post(`/contacts/${riley}`, { name: "Riley Example", phone: "+12025550148" }, as);
      assert.equal(no.status, 409, JSON.stringify(no.body));
      assert.equal(no.body.error.code, "contact.stop-kept");
      assert.equal(no.body.error.message, "This contact asked to stop getting marketing text messages, and that is kept with the contact. Only an Owner can change their phone number. Nothing was saved.");
    }
    // Add, with the number as a person types it: the contact is found, and nothing is changed.
    const add = await A.post("/contacts", { name: "Someone Else", phone: "(202) 555-0147" }, staff);
    assert.deepEqual([add.status, add.body.created, add.body.matched, add.body.contact.id, add.body.contact.phone, add.body.contact.name.text], [200, false, ["phone"], riley, "2025550147", "Riley Q. Example"], JSON.stringify(add.body));
    assert.equal((await saved(riley)).length, 2);

    // An Owner writes the number in full, then gives the contact another one:
    // each is a change like any other, and the stop stays with the contact.
    const full = await A.post(`/contacts/${riley}`, { phone: "+12025550147" }, owner);
    assert.deepEqual([full.status, full.body.changed, full.body.phoneKept, full.body.contact.phone], [200, true, undefined, "+12025550147"], JSON.stringify(full.body));
    [entry] = await saved(riley);
    assert.deepEqual(entry.data?.value, { by: owner.user.id, via: "app", created: false, fields: ["phone"], changes: { phone: { from: "2025550147", to: "+12025550147" } } });
    const other = await A.post(`/contacts/${riley}`, { phone: "+12025550148" }, owner);
    assert.deepEqual([other.status, other.body.contact.phone], [200, "+12025550148"], JSON.stringify(other.body));
    const c = await consent(riley);
    assert.equal(c.consent.marketing.sms.status, "withdrawn", "the stop holds for the new number");
    assert.equal(c.stops.sms.withdrawal.recordedBy.userId, staff.user.id);
  });

  test("the contact's consent answer names the stop: when, how and who recorded it", async () => {
    for (const as of [owner, marketer, staff]) {
      const c = await consent(id, as);
      assert.equal(c.consent.marketing.email.status, "withdrawn");
      const w = c.stops.email.withdrawal;
      assert.equal(w.at, c.consent.marketing.email.at);
      assert.equal(w.how, "recorded by a workspace user");
      assert.deepEqual(w.recordedBy, { userId: staff.user.id, name: "staff" });
      assert.deepEqual(c.stops.email.suppressions, []);
      assert.deepEqual(c.stops.sms, { withdrawal: null, suppressions: [], noAddress: null });
    }
  });

  test("it lists the suppression entries for the address, in the kernel's words, a bounce first; the entry id goes to an Owner only", async () => {
    assert.equal((await k.post("/test/suppressions/add", { channel: "email", address: EMAIL, reason: "complaint" })).body.added, true);
    assert.equal((await k.post("/test/suppressions/add", { channel: "email", address: EMAIL, reason: "hard_bounce" })).body.added, true);
    for (const as of [marketer, staff]) {
      const s = (await consent(id, as)).stops.email.suppressions as any[];
      assert.deepEqual(s.map((e) => e.reason), ["hard_bounce", "complaint"]);
      assert.ok(s.every((e) => e.id === undefined && typeof e.since === "string"), JSON.stringify(s));
      assert.match(s[0].text, /^Email to this address bounced permanently, so nothing more is sent to it\./);
      assert.match(s[1].text, /^This person marked an earlier email as spam, so no marketing email is sent to this address\.$/);
    }
    const c = await consent(id, owner);
    // The contact had already asked to stop, so that stop is still the record.
    assert.equal(c.stops.email.withdrawal.how, "recorded by a workspace user");
    assert.equal(c.stops.email.withdrawal.recordedBy.userId, staff.user.id);
    const mine = c.stops.email.suppressions as { id: string; reason: string; text: string }[];
    const list = (await A.get(`/suppressions?address=${encodeURIComponent(EMAIL)}`, owner)).body.suppressions as { id: string; reason: string; text: string }[];
    assert.deepEqual(mine.map((e) => e.id).sort(), list.map((e) => e.id).sort(), "the ids are the list's own");
    for (const e of list) assert.equal(e.text, mine.find((m) => m.id === e.id)!.text, "the list gives the same words");

    // Removing them is the Owner's, with those ids; the stop itself stays.
    assert.equal((await A.call("DELETE", `/suppressions/${mine[0].id}`, { session: marketer })).status, 403);
    for (const e of mine) assert.equal((await A.call("DELETE", `/suppressions/${e.id}`, { session: owner })).status, 200);
    const after = await consent(id, owner);
    assert.deepEqual(after.stops.email.suppressions, []);
    assert.equal(after.consent.marketing.email.status, "withdrawn");
  });
});

// Issue #218 (review): "agreed" is recorded for an address. A contact with no
// address on the channel, or with a phone number the kernel cannot put in
// full international form, is refused in the app as through the MCP tool,
// with the tool's reasons (consent.ts noAddressFor). The contact's page is
// given the same reason (`stops.<channel>.noAddress`), so it offers no button
// the kernel would refuse.
describe('contacts in the app: "agreed" needs an address a message can go to', () => {
  const NO_PHONE = "This contact has no phone number, so consent to marketing text messages has nothing to be recorded for.";
  const NO_EMAIL = "This contact has no email address, so consent to marketing email has nothing to be recorded for.";
  const NO_COUNTRY = "This contact's phone number is not in full international form, and no default country is set to complete it, so there is no address to record consent to marketing text messages for.";
  const NOT_A_NUMBER = "This contact's phone number cannot be put in full international form, so there is no address to record consent to marketing text messages for.";
  const NONE = { valid: false, status: "none", at: null };
  const setCountry = async (defaultCountryCode: string | null) => assert.equal((await A.post("/settings/phone", { defaultCountryCode }, owner)).status, 200);
  const add = async (fields: { name: string; email?: string; phone?: string }) => {
    const r = await A.post("/contacts", fields, staff);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.contact as { id: string; email: string | null; phone: string | null };
  };
  const agree = (id: string, channel: "email" | "sms", as: Session) => A.post(`/contacts/${id}/consent`, { channel, basis: "express" }, as);
  const refusedFor = async (id: string, channel: "email" | "sms", as: Session, why: string) => {
    const r = await agree(id, channel, as);
    assert.deepEqual([r.status, r.body.error?.code, r.body.error?.message], [403, "consent.refused", why], `${as.user.role} ${JSON.stringify(r.body)}`);
  };
  const kinds = async (id: string) => (await history(id)).map((h) => h.kind);
  // What the MCP tool answers when it is asked to record "agreed" for the same contact.
  const toolSays = async (as: Session, args: Record<string, unknown>) => {
    const t = await A.post("/mcp/tokens", { userId: as.user.id, label: "agreed" }, owner);
    assert.equal(t.status, 201, JSON.stringify(t.body));
    const client = new Client({ name: "opensignoff-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
    try {
      const r = (await client.callTool({ name: "save_contact", arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
      return { isError: r.isError === true, text: r.content.map((c) => c.text).join("") };
    } finally {
      await client.close().catch(() => {});
    }
  };

  test('negative: "agreed" for a channel the contact has no address on is refused for an Owner and a Marketer, with the MCP tool\'s reason; a stop is still recorded (issue #218)', async () => {
    const avery = await add({ name: "Avery Example", email: "avery@example.com" });
    const blake = await add({ name: "Blake Example", phone: "+12025550191" });
    // The page is told why, whatever the reader's role.
    for (const as of [owner, marketer, staff]) {
      assert.deepEqual([(await consent(avery.id, as)).stops.email.noAddress, (await consent(avery.id, as)).stops.sms.noAddress], [null, NO_PHONE], as.user.role);
      assert.deepEqual([(await consent(blake.id, as)).stops.email.noAddress, (await consent(blake.id, as)).stops.sms.noAddress], [NO_EMAIL, null], as.user.role);
    }
    for (const as of [owner, marketer]) {
      await refusedFor(avery.id, "sms", as, NO_PHONE);
      await refusedFor(blake.id, "email", as, NO_EMAIL);
    }
    // Nothing was recorded: no consent, and no entry on the timeline.
    assert.deepEqual((await consent(avery.id)).consent.marketing.sms, NONE);
    assert.deepEqual((await consent(blake.id)).consent.marketing.email, NONE);
    assert.deepEqual(await kinds(avery.id), ["contact.saved"]);
    assert.deepEqual(await kinds(blake.id), ["contact.saved"]);
    // The MCP tool refuses the same statement with the same sentence.
    const tool = await toolSays(marketer, { email: "avery@example.com", consent: { sms: "agreed" } });
    assert.equal(tool.isError, true, tool.text);
    assert.ok(tool.text.includes(NO_PHONE), tool.text);
    // The channel the contact has an address on is recorded as before.
    assert.equal((await agree(avery.id, "email", marketer)).status, 200);
    assert.equal((await consent(avery.id)).consent.marketing.email.valid, true);

    // A stop needs no address: whoever hears "stop" records it.
    assert.equal((await A.post(`/contacts/${avery.id}/consent`, { channel: "sms", basis: "withdrawn" }, staff)).status, 200);
    assert.equal((await consent(avery.id)).consent.marketing.sms.status, "withdrawn");
    // After it a Marketer is told about the stop, and an Owner, who could
    // lift it, that there is no number.
    const m = await agree(avery.id, "sms", marketer);
    assert.deepEqual([m.status, m.body.error.code], [403, "consent.refused"]);
    assert.match(m.body.error.message, /^This contact withdrew consent to marketing text messages\. Only an Owner can record/);
    await refusedFor(avery.id, "sms", owner, NO_PHONE);
    assert.equal((await consent(avery.id)).consent.marketing.sms.status, "withdrawn", "the stop stands");
    assert.equal((await consent(avery.id)).stops.sms.noAddress, NO_PHONE);
  });

  test('negative: a phone number the kernel cannot put in full international form is not an address for "agreed", for any role; once the default country completes it, it is (issue #218)', async () => {
    await setCountry(null);
    try {
      // Kept as typed: there is no default country.
      const devon = await add({ name: "Devon Example", phone: "2025550192" });
      assert.equal(devon.phone, "2025550192");
      for (const as of [owner, marketer, staff]) assert.equal((await consent(devon.id, as)).stops.sms.noAddress, NO_COUNTRY, as.user.role);
      for (const as of [owner, marketer]) await refusedFor(devon.id, "sms", as, NO_COUNTRY);
      assert.deepEqual((await consent(devon.id)).consent.marketing.sms, NONE);
      assert.deepEqual(await kinds(devon.id), ["contact.saved"]);
      // The MCP tool: the same sentence for the same stored number.
      const tool = await toolSays(owner, { phone: "2025550192", consent: { sms: "agreed" } });
      assert.equal(tool.isError, true, tool.text);
      assert.ok(tool.text.includes(NO_COUNTRY), tool.text);

      // The Owner sets the default country: the stored number is now one a
      // message can go to, so "agreed" is recorded and the list opens the channel.
      await setCountry("+1");
      assert.equal((await consent(devon.id, marketer)).stops.sms.noAddress, null);
      const yes = await agree(devon.id, "sms", marketer);
      assert.equal(yes.status, 200, JSON.stringify(yes.body));
      assert.equal((await consent(devon.id)).consent.marketing.sms.valid, true);
      const row = ((await A.get(`/contacts?text=${encodeURIComponent("Devon Example")}&limit=100`, staff)).body.contacts as { id: string; marketing: { channels: string[] } }[]).find((c) => c.id === devon.id)!;
      assert.deepEqual(row.marketing.channels, ["sms"], "the send path reads the number the same way");

      // Fifteen digits and the country code are more than a number can have:
      // the default country cannot complete it.
      const long = await add({ name: "Long Example", phone: "202555019300000" });
      assert.equal(long.phone, "202555019300000");
      assert.equal((await consent(long.id, staff)).stops.sms.noAddress, NOT_A_NUMBER);
      for (const as of [owner, marketer]) await refusedFor(long.id, "sms", as, NOT_A_NUMBER);
      assert.deepEqual((await consent(long.id)).consent.marketing.sms, NONE);
    } finally {
      // As the tests before this one left it.
      await setCountry("+1");
    }
  });
});

// Issue #221: the list answers, for every contact at once, where a marketing
// message may go now and whether the person asked to stop. It is the send
// path's own answer (segments.ts sendability), not a second rule.
describe("contacts in the app: the list says where marketing can go", () => {
  type Marketing = { channels: string[]; withdrawn: boolean };
  const made: Record<string, string> = {};
  const add = async (key: string, fields: { email?: string; phone?: string }) => {
    const r = await A.post("/contacts", { name: `Reach ${key}`, ...fields }, owner);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    made[key] = r.body.contact.id;
  };
  const record = async (key: string, channel: "email" | "sms", basis: "express" | "withdrawn", as: Session = owner) => {
    const r = await A.post(`/contacts/${made[key]}/consent`, { channel, basis }, as);
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };
  const listed = async (as: Session = owner): Promise<Record<string, Marketing>> => {
    const r = await A.get(`/contacts?text=${encodeURIComponent("Reach ")}&limit=100`, as);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const byId = new Map((r.body.contacts as { id: string; marketing: Marketing }[]).map((c) => [c.id, c.marketing]));
    return Object.fromEntries(Object.entries(made).map(([key, id]) => [key, byId.get(id)!]));
  };
  // Implied consent that a plugin records: the one consent that needs no
  // address on the channel ("agreed" does, see the tests above).
  const plugin = `reach-${process.pid % 1000}`;
  before(async () => {
    const res = await k.post("/test/plugins/install", { bundle: bundle({ name: plugin, contractVersion: "0.3", scopes: ["crm.consent.write"] }) });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const approved = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
  });
  const implied = async (key: string, channel: "email" | "sms") => {
    const r = await k.post(`/test/plugins/${plugin}/actions/call`, { input: { o: { binding: "CRM", method: "recordImpliedConsent", args: [{ contactId: made[key], channel, reason: "purchase" }] } } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.result.ok, true, JSON.stringify(r.body));
  };

  test("a channel is listed only when a message could go on it now; a stop is told apart from nothing recorded", async () => {
    await add("both", { email: "reach.both@example.com", phone: "+12025550170" });
    await record("both", "email", "express");
    await record("both", "sms", "express");
    await add("email", { email: "reach.email@example.com" });
    await record("email", "email", "express", marketer);
    await add("stopped", { email: "reach.stopped@example.com" });
    await record("stopped", "email", "express");
    await record("stopped", "email", "withdrawn", staff);
    // A STOP reply: a stop on the contact and an entry on the suppression
    // list. The list is checked first, so the send path says "suppressed".
    await add("stop-reply", { phone: "+12025550171" });
    await record("stop-reply", "sms", "express");
    assert.equal((await k.post("/test/suppressions/add", { channel: "sms", address: "+12025550171", reason: "stop" })).body.added, true);
    // Agreed, then the mailbox bounced: no stop, and no channel either.
    await add("bounced", { email: "reach.bounced@example.com" });
    await record("bounced", "email", "express");
    assert.equal((await k.post("/test/suppressions/add", { channel: "email", address: "reach.bounced@example.com", reason: "hard_bounce" })).body.added, true);
    await add("nothing", { email: "reach.nothing@example.com", phone: "+12025550172" });
    // Asked to stop email, agreed to text messages.
    await add("mixed", { email: "reach.mixed@example.com", phone: "+12025550173" });
    await record("mixed", "email", "withdrawn", staff);
    await record("mixed", "sms", "express");
    // Consent to text messages is on record (a plugin's, from a purchase),
    // but there is no number to send one to.
    await add("no-number", { email: "reach.no.number@example.com" });
    await implied("no-number", "sms");

    const want: Record<string, Marketing> = {
      both: { channels: ["email", "sms"], withdrawn: false },
      email: { channels: ["email"], withdrawn: false },
      stopped: { channels: [], withdrawn: true },
      "stop-reply": { channels: [], withdrawn: true },
      bounced: { channels: [], withdrawn: false },
      nothing: { channels: [], withdrawn: false },
      mixed: { channels: ["sms"], withdrawn: true },
      "no-number": { channels: [], withdrawn: false },
    };
    // Every role is answered the same: each role opens a contact's page,
    // which says the same thing channel by channel.
    for (const as of [owner, marketer, staff]) assert.deepEqual(await listed(as), want);

    // It agrees with each contact's own page: a channel is listed when the
    // contact has an address for it that a message can go to, consent that
    // counts, and no entry on the suppression list.
    for (const [key, m] of Object.entries(want)) {
      const c = await consent(made[key]);
      for (const channel of ["email", "sms"] as const) {
        const open = c.consent.marketing[channel].valid && c.stops[channel].suppressions.length === 0 && c.stops[channel].noAddress === null;
        assert.equal(m.channels.includes(channel), open, `${key} ${channel}`);
      }
      assert.equal(m.withdrawn, ["email", "sms"].some((ch) => c.stops[ch].withdrawal !== null), key);
    }
    // The page of the contact without a number is told both: the consent on
    // record, and that there is nothing to send to.
    const none = await consent(made["no-number"], staff);
    assert.deepEqual([none.consent.marketing.sms.valid, none.consent.marketing.sms.basis, none.consent.marketing.sms.source], [true, "implied", plugin]);
    assert.equal(none.stops.sms.noAddress, "This contact has no phone number, so consent to marketing text messages has nothing to be recorded for.");
  });

  test("an Owner lifts the stop and the channel is listed again; a removed entry alone lists nothing", async () => {
    await record("stopped", "email", "express");
    assert.deepEqual((await listed()).stopped, { channels: ["email"], withdrawn: false });
    // The STOP reply: the entry goes, the stop stays until an Owner records
    // that the person agreed again.
    const entries = (await A.get(`/suppressions?address=${encodeURIComponent("+12025550171")}`, owner)).body.suppressions as { id: string }[];
    assert.equal(entries.length, 1);
    assert.equal((await A.call("DELETE", `/suppressions/${entries[0].id}`, { session: owner })).status, 200);
    assert.deepEqual((await listed())["stop-reply"], { channels: [], withdrawn: true });
    await record("stop-reply", "sms", "express");
    assert.deepEqual((await listed())["stop-reply"], { channels: ["sms"], withdrawn: false });
  });

  test("only the app's list carries it: the MCP find_contacts tool, which reads the same contacts, does not", async () => {
    const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "reach" }, owner);
    assert.equal(t.status, 201, JSON.stringify(t.body));
    const client = new Client({ name: "opensignoff-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
    try {
      const r = (await client.callTool({ name: "find_contacts", arguments: { text: "Reach both" } })) as { isError?: boolean; content: { type: string; text: string }[] };
      const text = r.content.map((c) => c.text).join("");
      assert.notEqual(r.isError, true, text);
      assert.match(text, /reach\.both@example\.com/);
      assert.doesNotMatch(text, /"marketing"|"withdrawn"|"channels"/);
    } finally {
      await client.close().catch(() => {});
    }
  });
});
