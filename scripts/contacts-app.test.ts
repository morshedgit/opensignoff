// Issue #218: a person adds or corrects a contact in the app, and a
// contact's page learns what stands in the way of marketing. Through the
// real kernel in Wrangler's local runtime.
//
// - POST /api/contacts and POST /api/contacts/:id are open to every role and
//   make the same write as the MCP save_contact tool (scripts/
//   mcp-save-contact.test.ts): the phone in full international form, a
//   timeline entry that names who did it (here `via: "app"`), and the
//   address of a contact who asked to stop is not replaced;
// - GET /api/contacts/:id/consent also answers `stops`: the stop that
//   stands, with how it was made and who recorded it, and the suppression
//   list's entries for the contact's address. An entry's id goes to an Owner
//   only.
//
// The whole way back after an unsubscribe, through the screens, is
// scripts/contact-way-back.test.ts.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { startKernel, type Started } from "./harness.ts";
import { api, type Session } from "./kit.ts";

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
    assert.equal(r.body.changed, true);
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
    assert.deepEqual(c.stops, { email: { withdrawal: null, suppressions: [] }, sms: { withdrawal: null, suppressions: [] } });
  });

  test("an add that matches a contact changes that one and says so; the same again writes nothing", async () => {
    const r = await A.post("/contacts", { phone: "+12025550143", email: "Sam@Example.com" }, marketer);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.created, false);
    assert.equal(r.body.changed, true);
    assert.equal(r.body.contact.id, id);
    assert.equal(r.body.contact.email, "sam@example.com");
    assert.equal(r.body.contact.name.text, "Sam Example", "a field left out keeps what is stored");
    const entries = await saved(id);
    assert.equal(entries.length, 2);
    const changed = entries.find((h) => h.data?.value.created === false)!;
    assert.equal(changed.summary.text, "A workspace user changed this contact's details");
    assert.deepEqual(changed.data?.value, { by: marketer.user.id, via: "app", created: false, fields: ["email", "phone"] });

    const again = await A.post("/contacts", { phone: "+12025550143", email: "sam@example.com" }, marketer);
    assert.equal(again.status, 200);
    assert.equal(again.body.created, false);
    assert.equal(again.body.changed, false);
    assert.equal((await saved(id)).length, 2, "no entry for a save that changed nothing");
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
    const r = await A.post(`/contacts/${id}`, { name: "Sam Q. Example" }, staff);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.changed, true);
    assert.equal(r.body.contact.name.text, "Sam Q. Example");
    assert.equal(r.body.contact.email, "sam@example.com");
    assert.equal(r.body.contact.phone, "+12025550143");
    const entries = await saved(id);
    assert.equal(entries.length, 3);
    assert.ok(entries.some((h) => JSON.stringify(h.data?.value) === JSON.stringify({ by: staff.user.id, via: "app", created: false, fields: ["name"] })), JSON.stringify(entries));

    const same = await A.post(`/contacts/${id}`, { name: "Sam Q. Example" }, staff);
    assert.equal(same.status, 200);
    assert.equal(same.body.changed, false);
    assert.equal((await saved(id)).length, 3);
  });

  test("negative: an unknown id, and an address another contact has, are refused; nothing is merged", async () => {
    const other = await A.post("/contacts", { name: "Alex Example", email: "alex@example.com", phone: "+12025550144" }, owner);
    assert.equal(other.status, 201, JSON.stringify(other.body));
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
    assert.equal((await saved(id)).length, 3, "a refused save leaves no timeline entry");
    assert.equal((await one(other.body.contact.id)).contact.email, "alex@example.com");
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

  test("negative: the address of a contact who asked to stop is not replaced, by any role; the other channel still changes", async () => {
    const made = await A.post("/contacts", { name: "Morgan Example", email: EMAIL, phone: "+12025550161" }, owner);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    id = made.body.contact.id;
    assert.equal((await A.post(`/contacts/${id}/consent`, { channel: "email", basis: "withdrawn" }, staff)).status, 200);

    for (const [path, body] of [
      [`/contacts/${id}`, { email: "morgan.new@example.com" }],
      // An add that matches the contact by its phone would move the email too.
      ["/contacts", { phone: "+12025550161", email: "morgan.new@example.com" }],
    ] as const) {
      const no = await A.post(path, body, owner);
      assert.equal(no.status, 409, JSON.stringify(no.body));
      assert.equal(no.body.error.code, "contact.stop-kept");
      assert.equal(no.body.error.message, "This contact asked to stop getting marketing email, and that is kept with the contact. Their email address cannot be changed, because the stop would be left behind. Nothing was saved.");
    }
    assert.equal((await one(id)).contact.email, EMAIL);
    assert.equal((await A.get(`/contacts?text=${encodeURIComponent("morgan.new")}`, owner)).body.contacts.length, 0, "no second contact was made for the new address");

    const phone = await A.post(`/contacts/${id}`, { phone: "+12025550162", name: "Morgan Q. Example" }, marketer);
    assert.equal(phone.status, 200, JSON.stringify(phone.body));
    assert.equal(phone.body.contact.phone, "+12025550162");
    assert.equal(phone.body.contact.email, EMAIL);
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
      assert.deepEqual(c.stops.sms, { withdrawal: null, suppressions: [] });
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
