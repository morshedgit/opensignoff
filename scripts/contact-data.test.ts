// Issue #323: contact data. End to end on a kernel, with real form posts:
// - a phone-only post that matches a contact with a stored address emails
//   nothing: the item it triggers is refused, and the flow it starts skips
//   its email step and still runs its tag step. So does a post whose typed
//   address is not the contact's (it matched by phone). A post with the
//   contact's own address emails it, so the negatives are not just slow;
// - consent stays with the address: a plugin changing a contact's email by
//   id (and the app, as an Owner) leaves the new address "not yet agreed",
//   and a marketing email to it is skipped until consent is recorded for it;
//   a stop still holds after the change;
// - an item's audience needs crm.contacts.read.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { payloadDigest } from "../src/shell/digest.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, askMail, bundle, probeWorker, sendMail, setBusiness, type Session } from "./kit.ts";
import type { Flow } from "../contract/v0/flow.ts";

const ORIGIN = "https://example.com";
let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  k = await startKernel({ vars: { PUBLIC_ORIGIN: ORIGIN } });
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner);
});

after(async () => {
  await k?.stop();
});

async function install(b: Record<string, string>) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
}
async function stub(name: string, binding: string, method: string, args: unknown[] = []) {
  const res = await k.post(`/test/plugins/${name}/actions/call`, { input: { o: { binding, method, args } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.result as { ok: boolean; value?: any; error?: string };
}
async function stubOk(name: string, binding: string, method: string, args: unknown[] = []) {
  const r = await stub(name, binding, method, args);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.value;
}
const caller = (name: string) => (binding: string, method: string, args: unknown[]) => stubOk(name, binding, method, args);
async function approve(id: string) {
  const c = (await A.get(`/approvals/${id}`, owner)).body.approval;
  const r = await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest(c.payload) }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
}
async function notes(name: string): Promise<string[]> {
  const r = await k.post(`/test/plugins/${name}/actions/sql`, { input: { s: "SELECT body FROM notes ORDER BY id" } });
  assert.equal(r.body.result?.ok, true, JSON.stringify(r.body));
  return (r.body.result.value as { body: string }[]).map((x) => x.body);
}
async function until<T>(what: string, fn: () => Promise<T | null>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}
async function pub(path: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  const r = (await k.post("/test/public-loopback", { path, method: o.method ?? "GET", headers: o.headers ?? {}, body: o.body })).body;
  return { status: r.status as number, text: atob(r.body as string) };
}
const outbound = async (name: string) =>
  ((await k.get(`/test/fake-core/log?plugin=${name}`)).body.entries as { binding: string; args: any[] }[]).filter((e) => e.binding === "OUTBOUND").map((e) => e.args[0]);
const consentOf = async (id: string) => (await A.get(`/contacts/${id}/consent`, owner)).body;

// A form.sent handler that sends under each active thanks item and notes
// the post's emailTyped with what the send said.
const AUTOMATE = `let out = "none";
      for (const t of (await ctx.env.STORE.list("auto-b.thanks")).things) {
        const s = await ctx.env.GATE.status(t.id);
        if (s?.state !== "active") continue;
        out = await ctx.env.GATE.send({ under: t.id, to: p.contactId, subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks" }).then((r: any) => r.status, (err: any) => "refused: " + err.message);
      }
      ctx.sql.exec("INSERT INTO notes (body) VALUES (?)", String(p.answers.phone ?? "") + "|" + String(p.answers.email ?? "") + "|" + String(p.emailTyped) + "|" + out);`;
const recorder = (body: string) =>
  probeWorker().replace("export default {\n  actions: {", `export default {\n  events: {\n    async "form.sent"(e: any, ctx: any) {\n      const p = e.payload.value;\n      ${body}\n    },\n  },\n  actions: {`);

describe("a post emails only the address typed in it", () => {
  const tag = process.pid % 1000;
  const JOIN = `/join-${tag}`;
  const ann = { email: `ann${tag}@example.com`, phone: "+15145550111" };
  let annId = "";
  let flowItem = "";
  let token = "";

  before(async () => {
    await install(bundle({ name: "pages-a", scopes: ["gate.publish"] }));
    await install(bundle({ name: "auto-b", scopes: ["gate.send", "events.subscribe", "forms.read", "crm.contacts.read"], automation: true, events: { subscribes: ["form.sent"] }, worker: recorder(AUTOMATE) }));
    await install(bundle({ name: "flow-b", scopes: ["gate.send", "forms.read", "crm.contacts.read", "crm.contacts.write"], flow: true }));
    const html = `<form method="post" action="/_os/f${JOIN}"><input name="email" type="email"><input name="phone"><button>Join</button></form>`;
    await approve((await stubOk("pages-a", "GATE", "publish", [{ path: JOIN, title: "Join", html }])).approvalId);
    // A transactional thank-you on the page, and a marketing flow: an email,
    // then a tag.
    const thanks = (await stubOk("auto-b", "STORE", "save", ["auto-b.thanks", { name: "Thanks", data: { subject: "Thanks", html: "<p>Thanks</p>", text: "Thanks", trigger: JOIN } }])).id;
    await approve((await stubOk("auto-b", "GATE", "ask", [{ item: thanks }])).approvalId);
    const template = (await stubOk("flow-b", "STORE", "save", ["flow-b.template", { name: "hello", data: { subject: "Hello", html: "<p>Hello</p>", text: "Hello" } }])).id;
    const flow: Flow = {
      steps: [
        { id: "hello", send: { template }, next: "mark" },
        { id: "mark", tag: { add: ["joined"] }, next: "done" },
        { id: "done", end: true },
      ],
    };
    flowItem = (await stubOk("flow-b", "STORE", "save", ["flow-b.flow", { name: "Hello", data: { trigger: JOIN, flow } }])).id;
    await approve((await stubOk("flow-b", "GATE", "ask", [{ item: flowItem }])).approvalId);
    // Ann is known by her address and her phone, and agreed to marketing.
    annId = (await A.post("/contacts", { name: "Ann Example", ...ann }, owner)).body.contact.id;
    assert.equal((await k.post("/test/consent", { contactId: annId, channel: "email", basis: "express" })).status, 200);
    const page = await pub(JOIN);
    token = /name="_os_t" value="([^"]+)"/.exec(page.text)![1].replace(/&quot;/g, '"').replace(/&amp;/g, "&");
    await sleep(3100);
  });

  const post = (fields: Record<string, string>) => pub(`/_os/f${JOIN}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }, body: new URLSearchParams({ _os_t: token, ...fields }).toString() });
  const runs = async () => (await k.get(`/test/flow-runs?item=${flowItem}`)).body.runs as { id: string; contact_id: string; state: string }[];
  const settled = (n: number) => until(`${n} finished flow runs`, async () => {
    const rs = await runs();
    return rs.length === n && rs.every((r) => r.state === "done" || r.state === "exited") ? rs : null;
  });
  const sentTo = async (address: string) => [...(await outbound("auto-b")), ...(await outbound("flow-b"))].filter((m) => m.to === address);

  test("a phone-only post matching a contact with an address emails nothing; its flow still tags", async () => {
    assert.ok([200, 303].includes((await post({ phone: "+1 (514) 555-0111" })).status));
    const noted = await until("the handler's note", async () => (await notes("auto-b")).find((n) => n.startsWith("+1 (514) 555-0111|")) ?? null);
    assert.match(noted, /^\+1 \(514\) 555-0111\|\|false\|refused: .*the form was sent without this contact's email address/);
    const [run] = await settled(1);
    assert.equal(run.contact_id, annId);
    assert.equal(run.state, "done", "the run went on past the email it skipped");
    assert.ok((await A.get(`/contacts/${annId}`, owner)).body.contact.tags.includes("joined"), "the tag step ran");
    const timeline = JSON.stringify((await A.get(`/contacts/${annId}`, owner)).body);
    assert.match(timeline, /"emailTyped":false/);
    assert.deepEqual(await sentTo(ann.email), [], "nothing to the stored address");
  });

  test("a post whose typed address is not the contact's (matched by phone) emails nothing either", async () => {
    const other = `someone${tag}@example.com`;
    assert.ok([200, 303].includes((await post({ phone: ann.phone, email: other })).status));
    const noted = await until("the handler's note", async () => (await notes("auto-b")).find((n) => n.includes(`|${other}|`)) ?? null);
    assert.match(noted, /\|false\|refused: .*without this contact's email address/);
    await settled(2);
    assert.deepEqual(await sentTo(ann.email), []);
    assert.deepEqual(await sentTo(other), [], "the typed address is not the contact's and was not added");
  });

  test("a post with the contact's own address emails it (the positive)", async () => {
    assert.ok([200, 303].includes((await post({ email: ann.email })).status));
    const noted = await until("the handler's note", async () => (await notes("auto-b")).find((n) => n.startsWith(`|${ann.email}|`)) ?? null);
    assert.equal(noted, `|${ann.email}|true|sent`);
    await settled(3);
    const got = await until("both emails", async () => {
      const m = await sentTo(ann.email);
      return m.length === 2 ? m : null;
    });
    assert.deepEqual(got.map((m) => m.message.subject).sort(), ["Hello", "Thanks"]);
  });
});

describe("consent stays with the address", () => {
  const tag = process.pid % 1000;
  const MAIL = "mail-c";
  const mailCall = caller(MAIL);
  const EMAIL = { purpose: "marketing" as const, subject: "News", html: "<p>News</p>", text: "News" };

  before(async () => {
    await install(bundle({ name: MAIL, scopes: ["gate.send", "crm.contacts.read"], mail: true }));
    await install(bundle({ name: "editor-d", scopes: ["crm.contacts.write"] }));
  });

  test("an address changed by id gets no marketing until consent is given for it", async () => {
    const id = (await A.post("/contacts", { name: "Cy Example", email: `cy${tag}@example.com` }, owner)).body.contact.id;
    assert.equal((await k.post("/test/consent", { contactId: id, channel: "email", basis: "express" })).status, 200);
    assert.equal((await consentOf(id)).consent.marketing.email.valid, true);
    // Another plugin changes the address by the contact's id.
    const moved = await stubOk("editor-d", "CRM", "upsertContact", [{ id, email: `cy.new${tag}@example.com` }]);
    assert.equal(moved.contact.email, `cy.new${tag}@example.com`);
    const now = (await consentOf(id)).consent.marketing.email;
    assert.equal(now.valid, false);
    assert.equal(now.status, "none", "not yet agreed at the new address");
    // A marketing email to the contact is approved, and skipped at delivery.
    const m = await askMail(mailCall, MAIL, { ...EMAIL, to: [id] });
    await approve(m.approvalId);
    const first = await sendMail(mailCall, m.item, EMAIL);
    assert.equal(first[id].status, "skipped", JSON.stringify(first));
    assert.match(first[id].reason ?? "", /has not consented to marketing email/);
    assert.ok(!(await outbound(MAIL)).some((o) => o.to === `cy.new${tag}@example.com`));
    // Agreement recorded for the new address: the email goes.
    assert.equal((await k.post("/test/consent", { contactId: id, channel: "email", basis: "express" })).status, 200);
    assert.equal((await consentOf(id)).consent.marketing.email.valid, true);
    const again = await sendMail(mailCall, m.item, EMAIL);
    assert.equal(again[id].status, "sent", JSON.stringify(again));
    assert.ok((await outbound(MAIL)).some((o) => o.to === `cy.new${tag}@example.com`));
  });

  test("the same through the app, and a stop still holds after the change", async () => {
    const id = (await A.post("/contacts", { name: "Di Example", email: `di${tag}@example.com` }, owner)).body.contact.id;
    assert.equal((await A.post(`/contacts/${id}/consent`, { channel: "email", basis: "express" }, owner)).status, 200);
    const r = await A.post(`/contacts/${id}`, { email: `di.new${tag}@example.com` }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await consentOf(id)).consent.marketing.email.status, "none");
    // A contact who asked to stop: a plugin changing the address does not
    // lift the stop.
    const ed = (await A.post("/contacts", { name: "Ed Example", email: `ed${tag}@example.com` }, owner)).body.contact.id;
    assert.equal((await A.post(`/contacts/${ed}/consent`, { channel: "email", basis: "withdrawn" }, owner)).status, 200);
    await stubOk("editor-d", "CRM", "upsertContact", [{ id: ed, email: `ed.new${tag}@example.com` }]);
    const c = await consentOf(ed);
    assert.equal(c.consent.marketing.email.status, "withdrawn");
    assert.notEqual(c.stops.email.withdrawal, null);
  });
});

describe("an audience needs crm.contacts.read", () => {
  test("a plugin without it cannot ask for an item with an audience", async () => {
    await install(bundle({ name: "blind-e", scopes: ["gate.send"], mail: true }));
    const id = (await A.post("/contacts", { name: "Flo Example", email: `flo${process.pid % 1000}@example.com` }, owner)).body.contact.id;
    for (const to of [[id], { tags: ["anyone"] }]) {
      const item = await stubOk("blind-e", "STORE", "save", ["blind-e.notice", { name: "Hi", data: { subject: "Hi", html: "<p>Hi</p>", text: "Hi", to } }]);
      const r = await stub("blind-e", "GATE", "ask", [{ item: item.id }]);
      assert.equal(r.ok, false);
      assert.match(r.error!, /an audience needs the scope crm\.contacts\.read, and plugin blind-e does not hold it/);
      assert.equal(await stubOk("blind-e", "GATE", "status", [item.id]), null, "nothing was queued");
    }
  });
});
