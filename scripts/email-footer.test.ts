// Issue #477, on a kernel: an approved email that places the footer itself
// goes out with the real link, name and address where it put them and no
// kernel footer (click tracking on, so the kernel's link rewriting runs
// first); a transactional one has its {{unsubscribe_url}} left out; a flow's
// card shows the footer with the stand-in; a transactional flow with
// {{unsubscribe_url}}, or a flow email with a misplaced placeholder, is refused
// at the ask. With the link placed, consent, the suppression list and the
// unsubscribe itself work as before (the List-Unsubscribe headers:
// scripts/email-footer.unit.test.ts), and an automation's flow email that
// places it goes out with the real link.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { payloadDigest } from "../src/shell/digest.ts";
import { FOOTER_LINK_STANDIN } from "../contract/v0/footer.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, askMail, bundle, sendMail, setBusiness, type Mail, type Session } from "./kit.ts";

const ORIGIN = "https://example.com";
const P = `footer-${process.pid % 1000}`;
const BLOCK = "border-top:1px solid #ccc";
const TAGGER = `tagger-${process.pid % 1000}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;

// The kit's plugin with its mail and flow kinds, and a transactional flow
// kind started by a tag.
function footerBundle() {
  const b = bundle({ name: P, scopes: ["gate.send", "crm.contacts.read", "crm.contacts.write", "forms.read"], mail: true, flow: true });
  const m = JSON.parse(b["manifest.json"]);
  m.store.kinds.push({
    name: "txflow",
    title: "Transactional flow",
    plural: "Transactional flows",
    fields: [
      { name: "trigger", title: "Trigger", type: "json", required: true },
      { name: "flow", title: "Flow", type: "json", required: true },
    ],
    approval: { purpose: "transactional", card: { fields: ["trigger"] }, on: { event: "crm.contact.tagged", filter: "trigger" }, flow: "flow" },
  });
  return { ...b, "manifest.json": JSON.stringify(m, null, 2) };
}

before(async () => {
  k = await startKernel({ vars: { PUBLIC_ORIGIN: ORIGIN } });
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner);
  const res = await k.post("/test/plugins/install", { bundle: footerBundle() });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
  // Another plugin tags contacts, which starts the tag flows.
  const t = await k.post("/test/plugins/install", { bundle: bundle({ name: TAGGER, scopes: ["crm.contacts.write"] }) });
  assert.equal(t.status, 202, JSON.stringify(t.body));
  assert.equal((await k.post(`/test/approvals/${t.body.ticket.approvalId}/approve`, { userId: "owner-1" })).body.approval.result?.value?.ok, true);
});

after(async () => {
  await k?.stop();
});

async function stub(binding: string, method: string, args: unknown[] = []) {
  const res = await k.post(`/test/plugins/${P}/actions/call`, { input: { o: { binding, method, args } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.result as { ok: boolean; value?: any; error?: string };
}
async function stubOk(binding: string, method: string, args: unknown[] = []) {
  const r = await stub(binding, method, args);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.value;
}
async function approve(id: string) {
  const c = (await A.get(`/approvals/${id}`, owner)).body.approval;
  const r = await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest(c.payload) }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
}
const outbound = async (to: string) =>
  ((await k.get(`/test/fake-core/log?plugin=${P}`)).body.entries as { binding: string; args: any[] }[]).filter((e) => e.binding === "OUTBOUND" && e.args[0].to === to).map((e) => e.args[0]);
let n = 0;
async function person(): Promise<{ id: string; email: string }> {
  const email = `p${process.pid % 1000}-${++n}@example.com`;
  const { contact } = await stubOk("CRM", "upsertContact", [{ email, name: "Ann Example" }]);
  await k.post("/test/consent/seed", { contactId: contact.id });
  return { id: contact.id, email };
}
async function sent(m: Mail, to: { id: string; email: string }) {
  const t = await askMail(stubOk, P, m);
  await approve(t.approvalId);
  const r = await sendMail(stubOk, t.item, m);
  assert.equal(r[to.id].status, "sent", JSON.stringify(r));
  return (await outbound(to.email))[0];
}

const PLACED_HTML = `<html><body><p>News</p><p><a href="${ORIGIN}/sale">Sale</a></p><footer><p>{{business.name}} · {{business.address}}</p><p><a href="{{unsubscribe_url}}">Unsubscribe</a></p></footer></body></html>`;
const PLACED_TEXT = "News\n\n{{business.name}} · {{business.address}}\nUnsubscribe: {{unsubscribe_url}}";

describe("an email that places the footer itself (issue #477)", () => {
  test("marketing: the real link, name and address where the email put them, no kernel footer", async () => {
    const to = await person();
    const out = await sent({ to: [to.id], purpose: "marketing", subject: "News", html: PLACED_HTML, text: PLACED_TEXT }, to);
    const link = /<a href="(https:\/\/example\.com\/_os\/u\/[^"]+)">Unsubscribe<\/a>/.exec(out.html);
    assert.ok(link, out.html);
    assert.ok(link[1].includes(`.email.${to.id}.`), "the personal link of this contact");
    assert.match(out.html, /<p>Example Studio · 1 Main St, Example City<\/p>/);
    assert.ok(!out.html.includes(BLOCK), "no kernel footer block");
    assert.match(out.html, /<a href="https:\/\/example\.com\/_os\/c\//, "the other link is tracked as before");
    assert.ok(out.text.endsWith(`Example Studio · 1 Main St, Example City\nUnsubscribe: ${link[1]}`), out.text);
    assert.ok(!out.text.includes("\n-- \n"), "no kernel footer in the text");
  });

  test("transactional: {{unsubscribe_url}} is left out and the send goes on; the business it places is filled", async () => {
    const to = await person();
    const out = await sent({ to: [to.id], purpose: "transactional", subject: "Receipt", html: PLACED_HTML, text: PLACED_TEXT }, to);
    assert.ok(!out.html.includes("{{") && !out.html.includes("/_os/u/"), out.html);
    assert.match(out.html, /<p>Unsubscribe<\/p><\/footer>/, "the link's text kept, its tags gone");
    assert.ok(!out.html.includes(BLOCK), "it places the name and address, and needs no unsubscribe line");
    assert.ok(out.text.endsWith("Example Studio · 1 Main St, Example City\nUnsubscribe: "), out.text);
  });

  test("an email that places nothing gets today's footer", async () => {
    const to = await person();
    const out = await sent({ to: [to.id], purpose: "marketing", subject: "Plain", html: "<p>Hi</p>", text: "Hi" }, to);
    assert.match(out.html, /<p>Example Studio<br>1 Main St, Example City<\/p><p>You are getting this email because you agreed to hear from Example Studio\. To stop, <a href="https:\/\/example\.com\/_os\/u\/[^"]+">unsubscribe<\/a>\.<\/p><\/div>$/);
    assert.match(out.text, /^Hi\n\n-- \nExample Studio\n1 Main St, Example City\n\nYou are getting this email because you agreed to hear from Example Studio\. To stop, open https:\/\/example\.com\/_os\/u\/\S+\n$/);
  });
});

describe("a flow's emails (issue #477)", () => {
  const flowOf = (template: string) => ({ steps: [{ id: "hello", send: { template }, next: "done" }, { id: "done", end: true }] });
  const template = async (html: string, text: string) => (await stubOk("STORE", "save", [`${P}.template`, { name: "t", data: { subject: "Hello", html, text } }])).id;

  test("the card shows the email with its footer filled from the frozen business and the link as the stand-in", async () => {
    const placed = await template(PLACED_HTML, PLACED_TEXT);
    const item = (await stubOk("STORE", "save", [`${P}.tagflow`, { name: "Placed", data: { trigger: "joined", flow: flowOf(placed) } }])).id;
    const { approvalId } = await stubOk("GATE", "ask", [{ item }]);
    const frame = await A.get(`/approvals/${approvalId}/flow/hello`, owner);
    assert.equal(frame.status, 200);
    const html = String(frame.body);
    assert.ok(html.includes(`<p>Example Studio · 1 Main St, Example City</p><p><a href="">Unsubscribe</a> ${FOOTER_LINK_STANDIN}</p>`), html);
    assert.ok(!html.includes(BLOCK), html);
    const none = await template("<p>Hi</p>", "Hi");
    const item2 = (await stubOk("STORE", "save", [`${P}.tagflow`, { name: "Plain", data: { trigger: "joined2", flow: flowOf(none) } }])).id;
    const t2 = await stubOk("GATE", "ask", [{ item: item2 }]);
    const html2 = String((await A.get(`/approvals/${t2.approvalId}/flow/hello`, owner)).body);
    assert.ok(html2.endsWith(`To stop, <a>unsubscribe</a> ${FOOTER_LINK_STANDIN}.</p></div>`), html2);
  });

  test("a transactional flow with {{unsubscribe_url}} is refused at the ask; one that places only the business is not", async () => {
    const withLink = await template(PLACED_HTML, "Hi {{unsubscribe_url}}");
    const bad = (await stubOk("STORE", "save", [`${P}.txflow`, { name: "Tx", data: { trigger: "paid", flow: flowOf(withLink) } }])).id;
    const r = await stub("GATE", "ask", [{ item: bad }]);
    assert.equal(r.ok, false);
    assert.match(r.error!, /\/html: \{\{unsubscribe_url\}\} is for marketing email only; this flow is transactional/);
    assert.match(r.error!, /\/text: \{\{unsubscribe_url\}\} is for marketing email only/);
    const business = await template("<p>Paid.</p><p>{{business.name}}</p>", "Paid.\n{{business.name}}");
    const good = (await stubOk("STORE", "save", [`${P}.txflow`, { name: "Tx ok", data: { trigger: "paid2", flow: flowOf(business) } }])).id;
    assert.ok((await stubOk("GATE", "ask", [{ item: good }])).approvalId);
  });

  test("a misplaced footer placeholder in a flow's html is refused at the ask", async () => {
    const misplaced = await template(`<p title="{{business.name}}">Hi</p><p>{{unsubscribe_url}}</p>`, "Hi");
    const item = (await stubOk("STORE", "save", [`${P}.tagflow`, { name: "Misplaced", data: { trigger: "joined3", flow: flowOf(misplaced) } }])).id;
    const r = await stub("GATE", "ask", [{ item }]);
    assert.equal(r.ok, false);
    assert.match(r.error!, /\{\{business\.name\}\} is in the attribute title/);
    assert.match(r.error!, /\{\{unsubscribe_url\}\} is in text; it may go only as the whole quoted value of the first href of an <a>/);
  });
});

describe("the guarantees hold when the email places the link (issue #477)", () => {
  async function ask(m: Mail) {
    const t = await askMail(stubOk, P, m);
    await approve(t.approvalId);
    return t.item;
  }
  const once = async (item: string, to: string) => (await stubOk("GATE", "send", [{ under: item, to, subject: "News", html: PLACED_HTML, text: PLACED_TEXT }])) as { status: string; reason?: string };
  async function pub(path: string, method = "GET") {
    const r = (await k.post("/test/public-loopback", { path, method, headers: method === "POST" ? { origin: ORIGIN } : {} })).body;
    return { status: r.status as number, text: Buffer.from(r.body as string, "base64").toString("utf8") };
  }

  test("consent: a person who never agreed to marketing email is skipped, placed link or not", async () => {
    const { contact } = await stubOk("CRM", "upsertContact", [{ email: `noconsent${process.pid % 1000}@example.com`, name: "No Consent" }]);
    const item = await ask({ to: [contact.id], purpose: "marketing", subject: "News", html: PLACED_HTML, text: PLACED_TEXT });
    const r = await once(item, contact.id);
    assert.equal(r.status, "skipped", JSON.stringify(r));
    assert.deepEqual(await outbound(contact.email), []);
  });

  test("suppression: an address on the list is skipped, placed link or not", async () => {
    const to = await person();
    assert.equal((await k.post("/test/suppressions/add", { channel: "email", address: to.email, reason: "complaint" })).body.added, true);
    const item = await ask({ to: [to.id], purpose: "marketing", subject: "News", html: PLACED_HTML, text: PLACED_TEXT });
    assert.equal((await once(item, to.id)).status, "skipped");
    assert.deepEqual(await outbound(to.email), []);
  });

  test("the placed link is the real unsubscribe link: following it records the unsubscribe, and the next marketing email is skipped", async () => {
    const to = await person();
    const out = await sent({ to: [to.id], purpose: "marketing", subject: "News", html: PLACED_HTML, text: PLACED_TEXT }, to);
    const url = /<a href="(https:\/\/example\.com\/_os\/u\/[^"]+)">Unsubscribe<\/a>/.exec(out.html)![1];
    const path = new URL(url).pathname;
    assert.equal((await pub(path)).status, 200);
    assert.equal((await A.get(`/contacts/${to.id}/consent`, owner)).body.consent.marketing.email.status !== "withdrawn", true, "GET changes nothing");
    assert.equal((await pub(path, "POST")).status, 200);
    assert.equal((await A.get(`/contacts/${to.id}/consent`, owner)).body.consent.marketing.email.status, "withdrawn");
    const item = await ask({ to: [to.id], purpose: "marketing", subject: "Again", html: PLACED_HTML, text: PLACED_TEXT });
    const r = await once(item, to.id);
    assert.equal(r.status, "skipped");
    assert.match(r.reason ?? "", /withdrew consent/);
  });
});

describe("an automation's flow email that places the footer goes out with it (issue #477)", () => {
  test("started by a tag: the personal link, name and address where the template put them, and no kernel footer", async () => {
    const tpl = (await stubOk("STORE", "save", [`${P}.template`, { name: "placed", data: { subject: "Welcome", html: PLACED_HTML, text: PLACED_TEXT } }])).id;
    const flow = { steps: [{ id: "hello", send: { template: tpl }, next: "done" }, { id: "done", end: true }] };
    const item = (await stubOk("STORE", "save", [`${P}.tagflow`, { name: "Placed run", data: { trigger: "welcomed", flow } }])).id;
    await approve((await stubOk("GATE", "ask", [{ item }])).approvalId);
    await sleep(1100);
    const to = await person();
    const r = await k.post(`/test/plugins/${TAGGER}/actions/call`, { input: { o: { binding: "CRM", method: "upsertContact", args: [{ email: to.email, tags: ["welcomed"] }] } } });
    assert.equal(r.body.result?.ok, true, JSON.stringify(r.body));
    let mail: any = null;
    for (let i = 0; i < 120 && !mail; i++) {
      mail = (await outbound(to.email))[0] ?? null;
      if (!mail) await sleep(250);
    }
    assert.ok(mail, "the flow email went");
    const link = /<a href="(https:\/\/example\.com\/_os\/u\/[^"]+)">Unsubscribe<\/a>/.exec(mail.html);
    assert.ok(link && link[1].includes(`.email.${to.id}.`), mail.html);
    assert.match(mail.html, /<p>Example Studio · 1 Main St, Example City<\/p>/);
    assert.ok(!mail.html.includes(BLOCK));
    assert.ok(mail.text.endsWith(`Unsubscribe: ${link![1]}`) && !mail.text.includes("\n-- \n"), mail.text);
  });

  // A name like {{business.name}} is already left out as link-like; the
  // unit tests cover every value the kernel fills.
  test("a contact named like the footer's placeholders removes no footer part (review of #478)", async () => {
    const tpl = (await stubOk("STORE", "save", [`${P}.template`, { name: "named", data: { subject: "Hi", html: "<p>Hi {{name}}</p>", text: "Hi {{name}}" } }])).id;
    const flow = { steps: [{ id: "hello", send: { template: tpl }, next: "done" }, { id: "done", end: true }] };
    const item = (await stubOk("STORE", "save", [`${P}.tagflow`, { name: "Named run", data: { trigger: "greeted", flow } }])).id;
    await approve((await stubOk("GATE", "ask", [{ item }])).approvalId);
    await sleep(1100);
    const email = `named${process.pid % 1000}@example.com`;
    const { contact } = await stubOk("CRM", "upsertContact", [{ email, name: "Ann {{unsubscribe_url}}" }]);
    await k.post("/test/consent/seed", { contactId: contact.id });
    const to = { id: contact.id, email };
    const r = await k.post(`/test/plugins/${TAGGER}/actions/call`, { input: { o: { binding: "CRM", method: "upsertContact", args: [{ email, tags: ["greeted"] }] } } });
    assert.equal(r.body.result?.ok, true, JSON.stringify(r.body));
    let mail: any = null;
    for (let i = 0; i < 120 && !mail; i++) {
      mail = (await outbound(to.email))[0] ?? null;
      if (!mail) await sleep(250);
    }
    assert.ok(mail, "the flow email went");
    assert.ok(mail.html.startsWith("<p>Hi Ann &#123;{unsubscribe_url}}</p>"), mail.html);
    assert.ok(mail.html.includes(BLOCK) && /<p>Example Studio<br>1 Main St, Example City<\/p>/.test(mail.html) && /To stop, <a href="https:\/\/example\.com\/_os\/u\/[^"]+">unsubscribe<\/a>\./.test(mail.html), mail.html);
    assert.ok(mail.text.startsWith("Hi Ann { {unsubscribe_url}}"), mail.text);
    assert.match(mail.text, /\n\n-- \nExample Studio\n1 Main St, Example City\n\n.*To stop, open https:\/\/example\.com\/_os\/u\//s);
  });
});
