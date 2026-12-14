// Issue #307: automation flows end to end on a kernel, with real form posts
// and the test time scale (a day is two seconds):
// - the example flow (sign-up, email; after 2 days, if they did not engage,
//   again; day 4, again; day 5, the offer), its emails three template items,
//   is asked for; the card shows every email as frozen from its template,
//   each step and at most 4 emails per person per run; the app offers
//   Approve; editing a template afterwards changes nothing sent;
// - one person who clicks (a real click on the tracked link in the first
//   email, issue #309) gets one email and the run ends; one who does not
//   gets 4, as many as the card says;
// - the same event delivered again starts no second run and sends nothing
//   more;
// - a person who unsubscribes after the first email gets nothing more, and
//   the run says why it stopped;
// - the plugin cannot send under a flow item; a loop without max, or a
//   template that is not one of the plugin's items, is refused at the ask;
//   changing the flow ends the approval. The plugin does not subscribe to
//   form.sent: the kernel runs the flow.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { payloadDigest } from "../src/shell/digest.ts";
import { approvalProblems, headline, itemSendParts } from "../src/shell/approvals.ts";
import { findAll, textContent } from "../src/shell/vdom.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, setBusiness, type Session } from "./kit.ts";
import { COPY, exampleFlow, freeze } from "./fixtures/example-flow.ts";
import type { Flow } from "../contract/v0/flow.ts";

const ORIGIN = "https://example.com";
const SALE = "https://example.com/spring-sale";
// The welcome email has a link, which the kernel tracks (issue #309).
const WELCOME = { ...COPY.welcome, html: `${COPY.welcome.html}<p><a href="${SALE}">The spring sale</a></p>`, text: `${COPY.welcome.text}\nThe spring sale: ${SALE}` };
const USED: typeof COPY = { ...COPY, welcome: WELCOME };
let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  k = await startKernel({ vars: { PUBLIC_ORIGIN: ORIGIN, TEST_TIME_SCALE: "43200" } });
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
const card = async (id: string) => (await A.get(`/approvals/${id}`, owner)).body.approval;
async function approve(id: string) {
  const c = await card(id);
  const r = await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest(c.payload) }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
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
const mails = async (to: string) =>
  ((await k.get("/test/fake-core/log?plugin=flow-b")).body.entries as { binding: string; args: any[] }[]).filter((e) => e.binding === "OUTBOUND" && e.args[0].to === to).map((e) => e.args[0]);
type Run = { id: string; contact_id: string; event_id: string; state: string; step: string | null; reason: string | null };
const runs = async (item: string) => (await k.get(`/test/flow-runs?item=${item}`)).body.runs as Run[];

describe("an automation flow (issue #307)", () => {
  const tag = process.pid % 1000;
  const JOIN = `/join-${tag}`;
  const people = { clicks: `clicks${tag}@example.com`, quiet: `quiet${tag}@example.com`, stops: `stops${tag}@example.com` };
  const ids: Record<string, string> = {};
  let item = "";
  let approvalId = "";
  let token = "";
  let flow: Flow;
  const templates: Record<string, string> = {};

  before(async () => {
    await install(bundle({ name: "pages-a", scopes: ["gate.publish"] }));
    // No subscription and no handler: the kernel runs the flow. forms.read
    // and crm.contacts.read because the page is another plugin's.
    await install(bundle({ name: "flow-b", scopes: ["gate.send", "forms.read", "crm.contacts.read"], flow: true }));
    // Tags contacts, as any plugin with crm.contacts.write may.
    await install(bundle({ name: "tagger-c", scopes: ["crm.contacts.write"] }));
    for (const [name, copy] of Object.entries(USED)) templates[name] = (await stubOk("flow-b", "STORE", "save", ["flow-b.template", { name, data: copy }])).id;
    flow = exampleFlow(templates as { welcome: string; again: string; offer: string });
    const html = `<form method="post" action="/_os/f${JOIN}"><input name="email" type="email"><button>Join</button></form>`;
    await approve((await stubOk("pages-a", "GATE", "publish", [{ path: JOIN, title: "Join", html }])).approvalId);
    // Three people who agreed to marketing email.
    for (const [who, email] of Object.entries(people)) {
      const r = await A.post("/contacts", { name: `${who} Example`, email }, owner);
      assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
      ids[who] = r.body.contact.id;
      await k.post("/test/consent/seed", { contactId: ids[who] });
    }
    const page = await pub(JOIN);
    token = /name="_os_t" value="([^"]+)"/.exec(page.text)![1].replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  });

  test("negative: a loop without max is refused at the ask, and nothing is queued", async () => {
    const f = structuredClone(flow) as any;
    delete f.steps[4].max;
    const bad = (await stubOk("flow-b", "STORE", "save", ["flow-b.flow", { name: "Unbounded", data: { trigger: JOIN, flow: f } }])).id;
    const r = await stub("flow-b", "GATE", "ask", [{ item: bad }]);
    assert.equal(r.ok, false);
    assert.match(r.error!, /\/steps\/4\/max: every loop needs max/);
    assert.equal(await stubOk("flow-b", "GATE", "status", [bad]), null);
    // A template that is not one of the plugin's own items.
    const g = structuredClone(flow) as any;
    g.steps[0].send.template = "no-such-item";
    const other = (await stubOk("flow-b", "STORE", "save", ["flow-b.flow", { name: "Missing", data: { trigger: JOIN, flow: g } }])).id;
    const r2 = await stub("flow-b", "GATE", "ask", [{ item: other }]);
    assert.equal(r2.ok, false);
    assert.match(r2.error!, /\/steps\/0\/send\/template: no-such-item is not an item of one of plugin flow-b's own kinds/);
    // Too heavy once frozen: 49 send steps of one template of about 20 KB
    // weigh about 1 MB with every copy, over the 900 KiB a run can load in
    // one Workflow step (results are at most 1 MiB). Refused at the ask.
    const big = (await stubOk("flow-b", "STORE", "save", ["flow-b.template", { name: "big", data: { subject: "Big", html: `<p>${"x".repeat(9_990)}</p>`, text: "y".repeat(10_000) } }])).id;
    const heavy: Flow = { steps: [...Array.from({ length: 49 }, (_, i) => ({ id: `s${i}`, send: { template: big }, next: i === 48 ? "end" : `s${i + 1}` })), { id: "end", end: true }] };
    const heavyItem = (await stubOk("flow-b", "STORE", "save", ["flow-b.flow", { name: "Heavy", data: { trigger: JOIN, flow: heavy } }])).id;
    const r3 = await stub("flow-b", "GATE", "ask", [{ item: heavyItem }]);
    assert.equal(r3.ok, false);
    assert.match(r3.error!, /the flow in flow with its emails is \d+ KiB, over the 900 KiB a flow may be with every email in it/);
    assert.equal(await stubOk("flow-b", "GATE", "status", [heavyItem]), null);
    // The same flow with 40 sends fits (about 800 KB) and is asked for.
    const fits: Flow = { steps: [...Array.from({ length: 40 }, (_, i) => ({ id: `s${i}`, send: { template: big }, next: i === 39 ? "end" : `s${i + 1}` })), { id: "end", end: true }] };
    const fitsItem = (await stubOk("flow-b", "STORE", "save", ["flow-b.flow", { name: "Fits", data: { trigger: JOIN, flow: fits } }])).id;
    const asked = await stubOk("flow-b", "GATE", "ask", [{ item: fitsItem }]);
    assert.ok(asked.approvalId);
    await k.post(`/test/approvals/${asked.approvalId}/reject`, { userId: "owner-1" });
  });

  test("the card shows every email, each step in plain words and at most 4 emails per person", async () => {
    item = (await stubOk("flow-b", "STORE", "save", ["flow-b.flow", { name: "Welcome series", data: { trigger: JOIN, flow } }])).id;
    approvalId = (await stubOk("flow-b", "GATE", "ask", [{ item }])).approvalId;
    const c = await card(approvalId);
    assert.equal(c.payload.flow.maxEmails, 4);
    assert.equal(c.payload.flow.maxDays, 5);
    assert.deepEqual(c.payload.flow.flow, freeze(flow, { [templates.welcome]: WELCOME, [templates.again]: COPY.again, [templates.offer]: COPY.offer }), "the whole flow, every email in full as its template was");
    assert.deepEqual(approvalProblems(c), [], "the app offers Approve");
    assert.match(headline(c), /a flow of at most 4 marketing emails to each person per run \(each time the trigger fires\), started each time someone sends the form on \/join-\d+, published by plugin pages-a/);
    const frame = await A.get(`/approvals/${approvalId}/flow/offer`, owner);
    assert.equal(frame.status, 200);
    const csp = frame.headers.get("content-security-policy") ?? "";
    assert.match(csp, /^sandbox;/);
    assert.ok(csp.includes("frame-ancestors 'self'") && csp.includes("media-src * data:"), csp);
    // A card whose maximum does not match its flow is not offered Approve.
    assert.deepEqual(approvalProblems({ ...c, payload: { ...c.payload, flow: { ...c.payload.flow, maxEmails: 3 } } }), ["The most emails one person can get does not match the flow."]);
    // The card as the app draws it: the maximum, every step in words, every
    // email's subject and text, and one sealed frame per email.
    const parts = itemSendParts(approvalId, c.payload);
    const lead = textContent(parts.lead);
    assert.match(lead, /at most 4 emails to each person per run \(each time the trigger fires\)/);
    assert.match(lead, /over at most 5 days/);
    assert.match(lead, /If the person clicked a link in an email \(an email of this flow\) since step welcome last ran \[event email\.clicked\], go to step done; otherwise go to step again\./);
    assert.match(lead, /Go back to step two-days, at most 1 time in one person's run; after that, go to step one-day\./);
    assert.match(lead, /Wait 2 days, then go to step engaged\./);
    for (const s of ["welcome", "a reminder", "the offer"]) assert.ok(lead.includes(`Hi {{first_name|there}}, ${s}`), s);
    assert.match(lead, /stops for good, before its next step, when they unsubscribe or withdraw consent/);
    assert.deepEqual(findAll(parts.lead, (el) => el.tag === "iframe").map((f) => f.attrs.src), ["welcome", "again", "offer"].map((s) => `/api/approvals/${approvalId}/flow/${s}`));
    await approve(approvalId);
    const r = await stub("flow-b", "GATE", "send", [{ under: item, to: ids.quiet, subject: "Extra", html: "<p>Extra</p>", text: "Extra" }]);
    assert.equal(r.ok, false);
    assert.match(r.error!, /this item is a flow/);
    // Editing a template now changes nothing approved: the approval holds,
    // and the frozen copy is what goes out.
    const t = await stubOk("flow-b", "STORE", "get", ["flow-b.template", templates.welcome]);
    await stubOk("flow-b", "STORE", "save", ["flow-b.template", { id: templates.welcome, revision: t.revision, name: "welcome", data: { ...WELCOME, subject: "Edited later" } }]);
    assert.equal((await stubOk("flow-b", "GATE", "status", [item])).state, "active");
  });

  test("one who clicks gets one email; one who does not gets 4; an event delivered twice sends once; a second post while in the flow starts nothing; an unsubscribe stops the run", async () => {
    await sleep(3100);
    const post = (email: string) => pub(`/_os/f${JOIN}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }, body: new URLSearchParams({ _os_t: token, email }).toString() });
    for (const email of Object.values(people)) assert.ok([200, 303].includes((await post(email)).status));
    // As soon as each gets the first email, one clicks a link in it and one
    // unsubscribes (well before the 2-day wait ends).
    const first = (email: string) => until(`the first email to ${email}`, async () => ((await mails(email)).length >= 1 ? true : null));
    await Promise.all([
      // A real click on the tracked link in the email (issue #309).
      first(people.clicks).then(async () => {
        const link = /https:\/\/example\.com(\/_os\/c\/[A-Za-z0-9._-]+)/.exec((await mails(people.clicks))[0].text);
        assert.ok(link, "the welcome email's link is tracked");
        const r = (await k.post("/test/public-loopback", { path: link![1], method: "GET", headers: {} })).body;
        assert.equal(r.status, 302);
      }),
      first(people.stops).then(() => k.post("/test/consent", { contactId: ids.stops, channel: "email", basis: "withdrawn" })),
      first(people.quiet),
    ]);
    // The quiet one sends the form again while in the flow: no second run.
    assert.ok([200, 303].includes((await post(people.quiet)).status));
    // The same form post delivered again starts no second run.
    const quietRun = (await runs(item)).find((r) => r.contact_id === ids.quiet)!;
    assert.deepEqual((await k.post("/test/flows/redeliver", { eventId: quietRun.event_id })).body.started, []);

    const ended = await until("every run ended", async () => {
      const rs = await runs(item);
      return rs.length === 3 && rs.every((r) => r.state === "done" || r.state === "exited") ? rs : null;
    }, 60_000);
    const by = (id: string) => ended.find((r) => r.contact_id === id)!;
    assert.equal(by(ids.quiet).state, "done");
    assert.deepEqual((await mails(people.quiet)).map((m) => m.message.subject), ["welcome", "a reminder", "a reminder", "the offer"], "4 emails, as many as the card says");
    assert.match((await mails(people.quiet))[0].text, /Hi quiet, welcome/, "the placeholder is filled from the contact's name");
    assert.equal(by(ids.clicks).state, "done");
    assert.deepEqual((await mails(people.clicks)).map((m) => m.message.subject), ["welcome"]);
    // The click was recorded against the contact with the email's item and
    // step, and its event names the step.
    const clickSend = ((await k.get(`/test/sends/${approvalId}`)).body.sends as { id: string; contact_id: string }[]).find((s) => s.contact_id === ids.clicks)!;
    const clicked = (await k.get(`/test/engagement/${clickSend.id}`)).body.events as { type: string; payload: { step: string; item: string } }[];
    assert.deepEqual(clicked.map((e) => [e.type, e.payload.item, e.payload.step]), [["email.clicked", item, "welcome#1"]]);
    assert.equal(by(ids.stops).state, "exited");
    assert.equal(by(ids.stops).reason, "the person unsubscribed or withdrew consent");
    assert.equal(by(ids.stops).step, "engaged");
    assert.deepEqual((await mails(people.stops)).map((m) => m.message.subject), ["welcome"]);

    // Delivered again after the end: still one run each, nothing more sent.
    assert.deepEqual((await k.post("/test/flows/redeliver", { eventId: quietRun.event_id })).body.started, []);
    await sleep(1500);
    assert.equal((await mails(people.quiet)).length, 4);
    assert.equal((await runs(item)).length, 3);
    // Each send row is keyed on item, step pass, person and event.
    const sends = (await k.get(`/test/sends/${approvalId}`)).body.sends as { contact_id: string; step: string; once_key: string; status: string }[];
    assert.deepEqual(sends.filter((s) => s.contact_id === ids.quiet).map((s) => s.step).sort(), ["again#1", "again#2", "offer#1", "welcome#1"]);
    assert.ok(sends.every((s) => s.once_key === `${item}|f|${quietRun.event_id}|${ids.quiet}|${s.step}` || s.contact_id !== ids.quiet));
  });

  test("a running row left long ago (a lost run) is stale: a new post starts a run for that person", async () => {
    const email = `stale${tag}@example.com`;
    const contactId = (await A.post("/contacts", { name: "stale Example", email }, owner)).body.contact.id as string;
    await k.post("/test/consent/seed", { contactId });
    // 30 days ago, longer than the flow's 5 days plus the 2-day margin.
    const old = (await k.post("/test/flow-runs/stale", { approvalId, itemId: item, plugin: "flow-b", contactId, daysAgo: 30 })).body.id as string;
    const post = await pub(`/_os/f${JOIN}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }, body: new URLSearchParams({ _os_t: token, email }).toString() });
    assert.ok([200, 303].includes(post.status));
    const fresh = await until("a new run for the person", async () => (await runs(item)).find((r) => r.contact_id === contactId && r.id !== old) ?? null);
    assert.ok(fresh.id.startsWith("f-"));
    const stale = (await runs(item)).find((r) => r.id === old)!;
    assert.equal(stale.state, "exited");
    assert.equal(stale.reason, "the run stopped without finishing (stale)");
    await until("the first email to the person", async () => ((await mails(email)).length >= 1 ? true : null));
  });

  test("a flow started by a tag, with an event condition and a tag condition, on real contact writes", async () => {
    // Started when a contact is given "join"; after a day, if they were
    // given another tag since the first email and have "vip", the offer.
    const tagFlow: Flow = {
      steps: [
        { id: "hello", send: { template: templates.welcome }, next: "pause" },
        { id: "pause", wait: "1 day", next: "tagged" },
        { id: "tagged", if: { event: "crm.contact.tagged", since: "hello" }, then: "vip", else: "done" },
        { id: "vip", if: { tag: "vip" }, then: "offer", else: "done" },
        { id: "offer", send: { template: templates.offer }, next: "done" },
        { id: "done", end: true },
      ],
    };
    const tagItem = (await stubOk("flow-b", "STORE", "save", ["flow-b.tagflow", { name: "Joiners", data: { trigger: "join", flow: tagFlow } }])).id;
    const ask = await stubOk("flow-b", "GATE", "ask", [{ item: tagItem }]);
    assert.match(headline(await card(ask.approvalId)), /at most 2 marketing emails to each person per run \(each time the trigger fires\), started each time the tag "join" is added to a contact/);
    await approve(ask.approvalId);
    await sleep(1100);
    const who = { vip: `vip${tag}@example.com`, plain: `plain${tag}@example.com` };
    const cid: Record<string, string> = {};
    for (const [name, email] of Object.entries(who)) {
      cid[name] = (await A.post("/contacts", { name: `${name} Example`, email }, owner)).body.contact.id;
      await k.post("/test/consent/seed", { contactId: cid[name] });
      // Another plugin's contact write: tagging "join" raises
      // crm.contact.tagged, which starts the run (flow-b does not subscribe).
      await stubOk("tagger-c", "CRM", "upsertContact", [{ email, tags: ["join"] }]);
    }
    await until("the first email to the vip", async () => ((await mails(who.vip)).length >= 1 ? true : null));
    // Given "vip" before the wait ends: recorded against the contact by the
    // kernel's own contact write (crm.ts contactEvents), no test route.
    await stubOk("tagger-c", "CRM", "upsertContact", [{ email: who.vip, tags: ["vip"] }]);
    const ended = await until("both tag runs ended", async () => {
      const rs = await runs(tagItem);
      return rs.length === 2 && rs.every((r) => r.state === "done" || r.state === "exited") ? rs : null;
    }, 30_000);
    assert.ok(ended.every((r) => r.state === "done"), JSON.stringify(ended));
    assert.deepEqual((await mails(who.vip)).map((m) => m.message.subject), ["Edited later", "the offer"], "the template as it was at this ask");
    assert.deepEqual((await mails(who.plain)).map((m) => m.message.subject), ["Edited later"]);
  });

  test("changing the flow ends the approval; it needs a new sign-off", async () => {
    const before = await stubOk("flow-b", "STORE", "get", ["flow-b.flow", item]);
    const f = structuredClone(flow) as any;
    f.steps[1].wait = "1 day";
    await stubOk("flow-b", "STORE", "save", ["flow-b.flow", { id: item, revision: before.revision, name: "Welcome series", data: { trigger: JOIN, flow: f } }]);
    assert.equal((await stubOk("flow-b", "GATE", "status", [item])).state, "changed");
  });
});
