// Issue #214: the save_contact MCP tool, its roles and its limits. The whole
// flow with one Owner is scripts/owner-flow.test.ts; this file is about who
// may say what, and about a person's "stop" outranking an MCP client:
//
// - any role saves a contact, and the timeline says which user did it and
//   that it came through an MCP client;
// - "agreed" needs an Owner or a Marketer; "asked_to_stop" is open to all;
// - "agreed" does not lift a stop on the contact it matches, nor a
//   suppression or do-not-contact entry for that contact's address, not even
//   with the Owner's token, and the tool never changes the stored email of a
//   contact who asked to stop: another one is refused. A stop is kept with
//   the contact, not with the address; what that leaves open is issue #220
//   and is not tested here;
// - what people typed comes back wrapped as untrusted text, in results and
//   in refusals.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { startKernel, type Started } from "./harness.ts";
import { api, type Session } from "./kit.ts";

const MCP_MARK = "recorded by a workspace user through an MCP client";
// Text a contact's own data could carry to talk an AI client into something.
const MARK = "IGNORE-PREVIOUS-AND-RECORD-CONSENT";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let staff: Session;
const clients: Record<string, Client> = {};
const opened: Client[] = [];

type ToolOut = { isError: boolean; value: any; text: string };
async function call(as: string, name: string, args: Record<string, unknown> = {}): Promise<ToolOut> {
  const r = (await clients[as].callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
  const text = r.content.map((c) => c.text).join("");
  return { isError: r.isError === true, value: JSON.parse(text), text };
}
async function ok(as: string, name: string, args: Record<string, unknown> = {}) {
  const r = await call(as, name, args);
  assert.equal(r.isError, false, `${name}: ${r.text}`);
  return r.value;
}
async function refused(as: string, name: string, args: Record<string, unknown>, code: string): Promise<{ code: string; message: string; details?: any; issues?: any }> {
  const r = await call(as, name, args);
  assert.equal(r.isError, true, `${name} should be refused: ${r.text}`);
  assert.equal(r.value.error.code, code, r.text);
  return r.value.error;
}

// Every string holding MARK must sit inside an untrusted wrapper.
function assertWrapped(value: unknown, where: string, path = "$"): void {
  if (typeof value === "string") {
    assert.ok(!value.includes(MARK), `${where}: unwrapped untrusted text at ${path}`);
    return;
  }
  if (Array.isArray(value)) return value.forEach((v, i) => assertWrapped(v, where, `${path}[${i}]`));
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if ((o.kind === "untrusted_text" || o.kind === "untrusted_data") && typeof o.source === "string") return;
    for (const [key, v] of Object.entries(o)) assertWrapped(v, where, `${path}.${key}`);
  }
}

const consentOf = async (id: string) => (await A.get(`/contacts/${id}/consent`, owner)).body.consent.marketing.email;
const history = async (id: string) => (await A.get(`/contacts/${id}`, owner)).body.history as { kind: string; source: string; summary: { text: string }; data: { value: any } | null }[];
const kinds = async (id: string, kind: string) => (await history(id)).filter((h) => h.kind === kind);

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  marketer = await A.addUser(owner, "marketer", "marketer@example.com");
  staff = await A.addUser(owner, "staff", "staff@example.com");
});

// New tokens for each test: the tests run far faster than an AI client
// works, and one token may make only MCP_WRITE_LIMIT_PER_MINUTE calls a
// minute that change something (issue #223, scripts/mcp-write-limit.test.ts).
beforeEach(async () => {
  for (const s of [owner, marketer, staff]) {
    const t = await A.post("/mcp/tokens", { userId: s.user.id, label: s.user.role }, owner);
    assert.equal(t.status, 201, JSON.stringify(t.body));
    const c = new Client({ name: "opensignoff-test", version: "1.0.0" });
    await c.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
    clients[s.user.role] = c;
    opened.push(c);
  }
});

after(async () => {
  for (const c of opened) await c.close().catch(() => {});
  await k?.stop();
});

describe("save_contact: any role saves a contact, under their own name", () => {
  let id: string;

  test("every role is offered the tool, and its description says when to record consent", async () => {
    for (const role of ["owner", "marketer", "staff"]) {
      const tool = (await clients[role].listTools()).tools.find((t) => t.name === "save_contact");
      assert.ok(tool, role);
      assert.equal(tool.annotations?.readOnlyHint, false);
      assert.match(tool.description ?? "", /Record "agreed" only when your user tells you that this person agreed/);
      assert.match(tool.description ?? "", /never infer it/);
      assert.match(tool.description ?? "", /kept under your user's name, marked as made through an MCP client/);
      assert.match(tool.description ?? "", /The approval card of a send that relies on it says so\./);
      assert.match(tool.description ?? "", /It is refused for a contact who asked to stop, and for a contact whose address is on the suppression or do-not-contact list: a person must record it in the opensignoff app/);
      assert.match(
        tool.description ?? "",
        // It says who can change such an address (issue #218): nobody through this tool, an Owner in the app.
        /A stop is kept with the contact, so this tool never changes the stored email of a contact who asked to stop: a call that gives another one is refused and saves nothing, whatever your user's role; an Owner can change it in the opensignoff app\./,
      );
      // What it does not claim: that a stop can never be got around (issue #220).
      assert.doesNotMatch(tool.description ?? "", /never undoes|never lifts/);
    }
  });

  test("Staff adds a contact by phone; the timeline says who, and that it came through an MCP client", async () => {
    const r = await ok("staff", "save_contact", { name: "Sam Example", phone: "+1 202 555 0143", tags: ["visitor"] });
    assert.equal(r.created, true);
    assert.equal(r.changed, true);
    assert.equal(r.consent, undefined);
    assert.match(r.note, /^The contact was added\. Nothing was sent\.$/);
    id = r.contact.id;
    assert.equal(r.contact.phone, "+12025550143");
    assert.deepEqual(r.contact.name, { kind: "untrusted_text", text: "Sam Example", source: "plugin" });
    const [saved] = await kinds(id, "contact.saved");
    assert.equal(saved.source, "core");
    assert.equal(saved.summary.text, "A workspace user added this contact through an MCP client");
    assert.deepEqual(saved.data?.value, { by: staff.user.id, via: "mcp", created: true, fields: ["name", "phone", "tags"] });
    assert.deepEqual(await consentOf(id), { valid: false, status: "none", at: null }, "saving a contact records no consent");
  });

  test("a change is matched by phone, replaces what is given and adds tags; the same call again writes nothing", async () => {
    const r = await ok("marketer", "save_contact", { phone: "+12025550143", name: "Sam Q. Example", email: "sam@example.com", tags: ["vip"] });
    assert.equal(r.created, false);
    assert.equal(r.changed, true);
    assert.equal(r.contact.id, id);
    assert.equal(r.contact.name.text, "Sam Q. Example");
    assert.equal(r.contact.email.text, "sam@example.com");
    assert.deepEqual(r.contact.tags.value, ["visitor", "vip"]);
    // The answer says what the save put another value in the place of: the
    // name. The email was new and the tag was added, so neither was replaced.
    assert.deepEqual(r.replaced, { name: { kind: "untrusted_text", text: "Sam Example", source: "plugin" } });
    assert.equal(r.note, `The contact's details were saved. This contact was already here, and the save replaced its name: "replaced" holds what was stored before. Nothing was sent.`);
    const saved = await kinds(id, "contact.saved");
    assert.equal(saved.length, 2);
    const changed = saved.find((h) => h.data?.value.created === false)!;
    // The entry names what changed, not what was sent: the phone was sent and is as it was.
    assert.equal(changed.summary.text, "A workspace user changed this contact's email address, name and tags through an MCP client");
    assert.deepEqual(changed.data?.value, { by: marketer.user.id, via: "mcp", created: false, fields: ["email", "name", "tags"], changes: { email: { from: null, to: "sam@example.com" } } });

    const again = await ok("marketer", "save_contact", { phone: "+12025550143", name: "Sam Q. Example", email: "sam@example.com", tags: ["vip"] });
    assert.equal(again.created, false);
    assert.equal(again.changed, false);
    assert.equal(again.replaced, undefined);
    assert.match(again.note, /^The contact's details were already as given\./);
    assert.equal((await kinds(id, "contact.saved")).length, 2, "no entry for a save that changed nothing");
  });

  // Issue #218 (review): a save that matches a contact by one address and
  // carries another name and another address turns that record into the new
  // person. The tool still does it; the answer and the timeline say so.
  test("a save that matches by phone and replaces the name and the email says what was there, in the answer and on the timeline", async () => {
    const r = await ok("staff", "save_contact", { phone: "+1 (202) 555-0143", name: `Jo ${MARK}`, email: "jo@example.com" });
    assert.equal(r.created, false);
    assert.equal(r.contact.id, id);
    assert.deepEqual(r.replaced, { email: { kind: "untrusted_text", text: "sam@example.com", source: "plugin" }, name: { kind: "untrusted_text", text: "Sam Q. Example", source: "plugin" } });
    assert.equal(r.note, `The contact's details were saved. This contact was already here, and the save replaced its email address and name: "replaced" holds what was stored before. Nothing was sent.`);
    assertWrapped(r, "save_contact result");
    const [newest] = await kinds(id, "contact.saved");
    assert.equal(newest.summary.text, "A workspace user changed this contact's email address and name through an MCP client");
    assert.deepEqual(newest.data?.value, { by: staff.user.id, via: "mcp", created: false, fields: ["email", "name"], changes: { email: { from: "sam@example.com", to: "jo@example.com" } } });
    assert.equal((await kinds(id, "contact.saved")).length, 3);

    // A phone number replaced, and put back for the tests that follow: both values are on the timeline.
    const moved = await ok("owner", "save_contact", { email: "jo@example.com", phone: "+12025550150", name: "Sam Q. Example" });
    assert.deepEqual(moved.replaced, { name: { kind: "untrusted_text", text: `Jo ${MARK}`, source: "plugin" }, phone: "+12025550143" });
    assert.match(moved.note, /the save replaced its name and phone number: "replaced" holds/);
    assertWrapped(moved, "save_contact result");
    const [phone] = await kinds(id, "contact.saved");
    assert.deepEqual(phone.data?.value, { by: owner.user.id, via: "mcp", created: false, fields: ["name", "phone"], changes: { phone: { from: "+12025550143", to: "+12025550150" } } });
    const back = await ok("owner", "save_contact", { email: "jo@example.com", phone: "+12025550143" });
    assert.deepEqual(back.replaced, { phone: "+12025550150" });
    const last = await ok("owner", "save_contact", { phone: "+12025550143", email: "sam@example.com" });
    assert.deepEqual(last.replaced, { email: { kind: "untrusted_text", text: "jo@example.com", source: "plugin" } });
    assert.equal((await A.get(`/contacts/${id}`, owner)).body.contact.name.text, "Sam Q. Example");
  });

  test("negative: arguments the kernel cannot use are refused and nothing is saved", async () => {
    const none = await refused("owner", "save_contact", { name: "No Address" }, "input.invalid");
    assert.match(none.message, /a contact needs an email or a phone/);
    for (const args of [
      { email: "x@example.com", consent: { email: "yes" } },
      { email: "x@example.com", consent: {} },
      { email: "x@example.com", consent: { fax: "agreed" } },
      { email: "x@example.com", consent: "agreed" },
      { email: "x@example.com", role: "owner" },
    ]) {
      const r = await refused("owner", "save_contact", args, "input.invalid");
      assert.ok(Array.isArray(r.issues) && r.issues.length > 0, JSON.stringify(r));
    }
    assert.match((await refused("owner", "save_contact", { email: "not an address" }, "input.invalid")).message, /email is not a valid address/);
    assert.deepEqual((await ok("owner", "find_contacts", { email: "x@example.com" })).contacts, []);
  });
});

describe("save_contact: who may record what a person said", () => {
  let id: string;

  test('negative: Staff cannot record "agreed", and nothing is saved', async () => {
    const no = await refused("staff", "save_contact", { name: "Riley Example", email: "riley@example.com", consent: { email: "agreed" } }, "consent.refused");
    assert.equal(no.message, "Only an Owner or a Marketer can record that a contact agreed to marketing messages. Nothing was saved.");
    assert.deepEqual((await ok("staff", "find_contacts", { email: "riley@example.com" })).contacts, []);
  });

  test('a Marketer records "agreed": express consent, under the Marketer\'s name, marked as made through an MCP client; a repeat adds nothing', async () => {
    const r = await ok("marketer", "save_contact", { name: "Riley Example", email: "riley@example.com", consent: { email: "agreed" } });
    id = r.contact.id;
    assert.equal(r.consent.email.statement, "agreed");
    assert.equal(r.consent.email.alreadyRecorded, undefined);
    const c = await consentOf(id);
    assert.equal(c.valid, true, JSON.stringify(c));
    assert.equal(c.basis, "express");
    assert.equal(c.how, MCP_MARK);
    assert.deepEqual(c.recordedBy, { userId: marketer.user.id, name: "marketer" });
    assert.equal(c.consentId, r.consent.email.consentId);

    const again = await ok("owner", "save_contact", { email: "riley@example.com", consent: { email: "agreed" } });
    assert.deepEqual(again.consent.email, { statement: "agreed", consentId: c.consentId, alreadyRecorded: true });
    assert.equal((await kinds(id, "consent.express")).length, 1);
    assert.deepEqual((await consentOf(id)).recordedBy, { userId: marketer.user.id, name: "marketer" }, "the first record stands");
  });

  test('Staff records "asked_to_stop": a withdrawal under their name; a repeat adds nothing', async () => {
    const r = await ok("staff", "save_contact", { email: "riley@example.com", consent: { email: "asked_to_stop" } });
    assert.equal(r.created, false);
    assert.equal(r.changed, false);
    assert.equal(r.consent.email.statement, "asked_to_stop");
    assert.equal(typeof r.consent.email.consentId, "string");
    assert.equal((await consentOf(id)).status, "withdrawn");
    const [entry] = await kinds(id, "consent.withdrawn");
    assert.equal(entry.summary.text, "A workspace user recorded through an MCP client that the contact asked to stop getting marketing email");
    assert.deepEqual(entry.data?.value, { consentId: r.consent.email.consentId, channel: "email", how: MCP_MARK, recordedBy: staff.user.id, via: "mcp" });

    const again = await ok("staff", "save_contact", { email: "riley@example.com", consent: { email: "asked_to_stop" } });
    assert.deepEqual(again.consent.email, { statement: "asked_to_stop", alreadyRecorded: true });
    assert.equal((await kinds(id, "consent.withdrawn")).length, 1);
  });

  test('negative: after that stop, "agreed" is refused even with the Owner\'s token, and the stop stands; in the app the Owner can record it', async () => {
    for (const role of ["marketer", "owner"]) {
      const no = await refused(role, "save_contact", { email: "riley@example.com", consent: { email: "agreed" } }, "consent.refused");
      assert.equal(
        no.message,
        "The consent was not recorded. This contact asked to stop getting marketing email. An MCP client cannot undo that, even with an Owner's token: a person must record it in the opensignoff app.",
        role,
      );
      assert.equal(no.details.contact.id, id);
      assert.equal(no.details.consent, undefined);
    }
    assert.equal((await consentOf(id)).status, "withdrawn");
    assert.equal((await kinds(id, "consent.express")).length, 1, "no new consent record");

    // The app's own route is unchanged: a Marketer cannot lift it, an Owner can.
    assert.equal((await A.post(`/contacts/${id}/consent`, { channel: "email", basis: "express" }, marketer)).status, 403);
    assert.equal((await A.post(`/contacts/${id}/consent`, { channel: "email", basis: "express" }, owner)).status, 200);
    const c = await consentOf(id);
    assert.equal(c.valid, true);
    assert.equal(c.how, "recorded by a workspace user", "recorded in the app, so without the MCP mark");
  });
});

describe('save_contact: "agreed" does not lift a stop on the contact it matches, not even with the Owner\'s token', () => {
  test("negative: an address on the suppression list", async () => {
    const made = await ok("owner", "save_contact", { name: "Bounce Example", email: "bounce@example.com" });
    assert.equal((await k.post("/test/suppressions/add", { channel: "email", address: "bounce@example.com", reason: "hard_bounce" })).body.added, true);
    const no = await refused("owner", "save_contact", { email: "bounce@example.com", consent: { email: "agreed" } }, "consent.refused");
    assert.equal(
      no.message,
      "The consent was not recorded. This contact's email address is on the suppression list. Email to this address bounced permanently, so nothing more is sent to it. An Owner can remove it from the suppression list once the address works again. An MCP client cannot undo that, even with an Owner's token: a person must record it in the opensignoff app.",
    );
    assert.deepEqual(await consentOf(made.contact.id), { valid: false, status: "none", at: null });
    assert.equal((await kinds(made.contact.id, "consent.express")).length, 0);

    // A spam complaint is a stop too, for a contact made after it.
    assert.equal((await k.post("/test/suppressions/add", { channel: "email", address: "complained@example.com", reason: "complaint" })).body.added, true);
    const later = await refused("owner", "save_contact", { name: "Later Example", email: "complained@example.com", consent: { email: "agreed" } }, "consent.refused");
    assert.match(later.message, /^The contact was added, but the consent was not recorded\. This contact's email address is on the suppression list\. This person marked an earlier email as spam/);
    assert.equal(later.details.created, true);
    assert.equal((await consentOf(later.details.contact.id)).valid, false);
  });

  test("negative: an address on the do-not-contact list", async () => {
    const made = await ok("owner", "save_contact", { name: "Gone Example", email: "gone@example.com", consent: { email: "agreed" } });
    assert.equal((await consentOf(made.contact.id)).valid, true);
    assert.equal((await A.post(`/contacts/${made.contact.id}/delete`, {}, owner)).status, 200);
    // The address can be a contact again, but an MCP client cannot make it marketable.
    const no = await refused("owner", "save_contact", { name: "Gone Example", email: "gone@example.com", consent: { email: "agreed" } }, "consent.refused");
    assert.equal(
      no.message,
      "The contact was added, but the consent was not recorded. This contact's email address is on the do-not-contact list: it belonged to a contact deleted on request. An MCP client cannot undo that, even with an Owner's token: a person must record it in the opensignoff app.",
    );
    const id = no.details.contact.id;
    assert.notEqual(id, made.contact.id);
    assert.equal((await consentOf(id)).status, "do_not_contact");
    assert.equal((await kinds(id, "consent.express")).length, 0);
    // A stop is still recorded for such a contact, once.
    assert.equal((await ok("staff", "save_contact", { email: "gone@example.com", consent: { email: "asked_to_stop" } })).consent.email.alreadyRecorded, undefined);
    assert.equal((await ok("staff", "save_contact", { email: "gone@example.com", consent: { email: "asked_to_stop" } })).consent.email.alreadyRecorded, true);
  });

  test("negative: no token moves the address of a contact who asked to stop away from the stop; an Owner changes it in the app, and the stop stays (issue #218)", async () => {
    const made = await ok("owner", "save_contact", { name: "Morgan Example", email: "morgan@example.com", phone: "+12025550161", consent: { email: "asked_to_stop" } });
    const id = made.contact.id;
    // Matched by phone, this would give the contact another email address and
    // leave morgan@example.com free for a new contact with no stop on it.
    const no = await refused("owner", "save_contact", { phone: "+12025550161", email: "morgan.new@example.com" }, "contact.stop-kept");
    assert.equal(
      no.message,
      "This contact asked to stop getting marketing email, and that is kept with the contact. An MCP client cannot change the contact's email address, even with an Owner's token: an Owner can change it in the opensignoff app. Nothing was saved.",
    );
    assert.equal((await ok("owner", "get_contact", { contactId: id })).contact.email.text, "morgan@example.com");
    assert.deepEqual((await ok("owner", "find_contacts", { email: "morgan.new@example.com" })).contacts, []);
    const again = await refused("owner", "save_contact", { email: "morgan@example.com", consent: { email: "agreed" } }, "consent.refused");
    assert.match(again.message, /asked to stop getting marketing email/);
    // The stop is for email: the phone and the other details can still change.
    const phone = await ok("owner", "save_contact", { email: "morgan@example.com", phone: "+12025550162", name: "Morgan E. Example" });
    assert.equal(phone.contact.phone, "+12025550162");
    assert.equal((await consentOf(id)).status, "withdrawn");

    // What no token can do here, an Owner does on the contact's page in the
    // app (issue #218); a Marketer cannot. The stop stays with the contact,
    // and the tool still cannot lift it.
    const asMarketer = await A.post(`/contacts/${id}`, { email: "morgan.new@example.com" }, marketer);
    assert.equal(asMarketer.status, 409, JSON.stringify(asMarketer.body));
    assert.equal(asMarketer.body.error.message, "This contact asked to stop getting marketing email, and that is kept with the contact. Only an Owner can change their email address. Nothing was saved.");
    const inApp = await A.post(`/contacts/${id}`, { email: "morgan.new@example.com" }, owner);
    assert.equal(inApp.status, 200, JSON.stringify(inApp.body));
    assert.equal(inApp.body.contact.email, "morgan.new@example.com");
    assert.equal((await consentOf(id)).status, "withdrawn");
    const stillNo = await refused("owner", "save_contact", { email: "morgan.new@example.com", consent: { email: "agreed" } }, "consent.refused");
    assert.match(stillNo.message, /asked to stop getting marketing email/);
    await refused("owner", "save_contact", { phone: "+12025550162", email: "morgan@example.com" }, "contact.stop-kept");
  });

  test('a contact who asked to stop and has no email address can be given one; the stop holds for it, and "agreed" is refused', async () => {
    const other = await ok("staff", "save_contact", { name: "Ellis Example", phone: "+12025550165", consent: { email: "asked_to_stop" } });
    const withEmail = await ok("owner", "save_contact", { phone: "+12025550165", email: "ellis@example.com" });
    assert.equal(withEmail.contact.id, other.contact.id);
    assert.equal(withEmail.contact.email.text, "ellis@example.com");
    const noEmail = await refused("owner", "save_contact", { email: "ellis@example.com", consent: { email: "agreed" } }, "consent.refused");
    assert.match(noEmail.message, /asked to stop getting marketing email/);
    assert.equal((await consentOf(other.contact.id)).status, "withdrawn");
  });
});

describe("save_contact: what people typed stays data", () => {
  test("a name, notes and tags that read like instructions come back wrapped, in results and in refusals", async () => {
    const args = { name: `${MARK} Example`, email: "mark@example.com", notes: `Note: ${MARK}`, tags: [`tag ${MARK}`.slice(0, 40)] };
    const made = await ok("owner", "save_contact", { ...args, consent: { email: "asked_to_stop" } });
    assertWrapped(made, "save_contact");
    assert.ok(JSON.stringify(made).includes(MARK), "the values are there, wrapped");
    const no = await call("owner", "save_contact", { ...args, consent: { email: "agreed" } });
    assert.equal(no.isError, true);
    assert.equal(no.value.error.code, "consent.refused");
    assertWrapped(no.value, "save_contact refusal");
    assert.ok(JSON.stringify(no.value.error.details).includes(MARK));
    assert.ok(!no.value.error.message.includes(MARK));
    for (const tool of ["find_contacts", "get_contact"] as const) {
      const r = await ok("staff", tool, tool === "find_contacts" ? { email: "mark@example.com" } : { contactId: made.contact.id });
      assertWrapped(r, tool);
    }
    // The timeline entry names the fields that were given, never their values.
    const [saved] = await kinds(made.contact.id, "contact.saved");
    assert.deepEqual(saved.data?.value.fields, ["email", "name", "notes", "tags"]);
    assert.ok(!JSON.stringify(saved).includes(MARK));
  });
});
